import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { CODE_TTL_MS, randomPairCode, randomToken, tokenHashHex } from "./protocol";

const HOUR_MS = 3_600_000;
const IP_WINDOW_MS = 5 * 60_000;
const MAX_IP_ATTEMPTS = 10;
const MAX_CONSECUTIVE_FAILS = 5;
const LOCKOUT_MS = 15 * 60_000;
const GLOBAL_MAX_FAILS = 100;

interface AttemptRow {
  ip: string;
  window_start: number;
  count: number;
  consecutive_fail: number;
  locked_until: number;
}

interface CodeRow {
  code: string;
  device_id: string;
  expires_at: number;
  used: number;
}

export type ClaimResult =
  | { ok: true; deviceId: string; webToken: string }
  | { ok: false; reason: "invalid_or_expired" | "phone_offline" | "rate_limited" };

/** Singleton Directory DO: pairing codes, per-IP limits and the global fail cap (§8.5). */
export class Directory extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS pair_codes (
        code TEXT PRIMARY KEY, device_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS claim_attempts (
        ip TEXT PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL,
        consecutive_fail INTEGER NOT NULL, locked_until INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS global_fails (
        hour_bucket INTEGER PRIMARY KEY, count INTEGER NOT NULL
      );
    `);
  }

  private get sql(): SqlStorage {
    return this.ctx.storage.sql;
  }

  /** Read-only DO probe used by /api/health; writes nothing. */
  async health(): Promise<{ ok: true }> {
    this.sql.exec("SELECT 1").toArray();
    return { ok: true };
  }

  private purge(now: number): void {
    this.sql.exec("DELETE FROM pair_codes WHERE expires_at < ?", now - HOUR_MS);
    this.sql.exec("DELETE FROM claim_attempts WHERE window_start < ? AND locked_until <= ?", now - HOUR_MS, now);
    this.sql.exec("DELETE FROM global_fails WHERE hour_bucket < ?", Math.floor(now / HOUR_MS) - 2);
  }

  async createCode(deviceId: string): Promise<{ code: string; expiresInSec: number }> {
    const now = Date.now();
    this.purge(now);
    // One active code per device.
    this.sql.exec("DELETE FROM pair_codes WHERE device_id = ?", deviceId);

    let code = randomPairCode();
    while (this.sql.exec("SELECT 1 FROM pair_codes WHERE code = ?", code).toArray().length > 0) {
      code = randomPairCode();
    }
    this.sql.exec(
      "INSERT INTO pair_codes (code, device_id, expires_at, used) VALUES (?, ?, ?, 0)",
      code,
      deviceId,
      now + CODE_TTL_MS,
    );
    return { code, expiresInSec: CODE_TTL_MS / 1000 };
  }

  async claim(ip: string, code: string): Promise<ClaimResult> {
    const now = Date.now();
    this.purge(now);
    const hourBucket = Math.floor(now / HOUR_MS);

    // Global cap reads/writes only global_fails, never a count from claim_attempts.
    const global = this.sql.exec("SELECT count FROM global_fails WHERE hour_bucket = ?", hourBucket).toArray()[0] as
      | { count: number }
      | undefined;
    if ((global?.count ?? 0) >= GLOBAL_MAX_FAILS) return { ok: false, reason: "rate_limited" };

    let attempt = this.sql.exec("SELECT * FROM claim_attempts WHERE ip = ?", ip).toArray()[0] as unknown as AttemptRow | undefined;
    if (!attempt) {
      this.sql.exec(
        "INSERT INTO claim_attempts (ip, window_start, count, consecutive_fail, locked_until) VALUES (?, ?, 1, 0, 0)",
        ip,
        now,
      );
    } else {
      if (attempt.locked_until > now) return { ok: false, reason: "rate_limited" };
      let windowStart = attempt.window_start;
      let count = attempt.count;
      if (now - windowStart >= IP_WINDOW_MS) {
        windowStart = now;
        count = 0;
      }
      count += 1;
      if (count > MAX_IP_ATTEMPTS) {
        this.sql.exec("UPDATE claim_attempts SET window_start = ?, count = ? WHERE ip = ?", windowStart, count, ip);
        return { ok: false, reason: "rate_limited" };
      }
      this.sql.exec("UPDATE claim_attempts SET window_start = ?, count = ? WHERE ip = ?", windowStart, count, ip);
    }

    const row = this.sql.exec("SELECT * FROM pair_codes WHERE code = ?", code).toArray()[0] as unknown as CodeRow | undefined;
    if (!row || row.used !== 0 || row.expires_at <= now) {
      this.recordFailure(ip, now, hourBucket);
      return { ok: false, reason: "invalid_or_expired" };
    }

    // Mark single-use before minting the session (spec §5 step 5).
    this.sql.exec("UPDATE pair_codes SET used = 1 WHERE code = ? AND used = 0", code);

    const webToken = randomToken();
    const hash = await tokenHashHex(webToken);
    const room = this.env.ROOM.get(this.env.ROOM.idFromName(row.device_id));
    const minted = await room.mintWebSession(hash);
    if (!minted.ok) {
      // The code is consumed; the user must ask the phone for a new one.
      return { ok: false, reason: "phone_offline" };
    }

    this.sql.exec("UPDATE claim_attempts SET consecutive_fail = 0 WHERE ip = ?", ip);
    return { ok: true, deviceId: row.device_id, webToken };
  }

  private recordFailure(ip: string, now: number, hourBucket: number): void {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        "INSERT INTO global_fails (hour_bucket, count) VALUES (?, 1) ON CONFLICT(hour_bucket) DO UPDATE SET count = count + 1",
        hourBucket,
      );
      const row = this.sql.exec("SELECT consecutive_fail FROM claim_attempts WHERE ip = ?", ip).toArray()[0] as
        | { consecutive_fail: number }
        | undefined;
      const failures = (row?.consecutive_fail ?? 0) + 1;
      const lockedUntil = failures >= MAX_CONSECUTIVE_FAILS ? now + LOCKOUT_MS : 0;
      this.sql.exec("UPDATE claim_attempts SET consecutive_fail = ?, locked_until = ? WHERE ip = ?", failures, lockedUntil, ip);
    });
  }
}
