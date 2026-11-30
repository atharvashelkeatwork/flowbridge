import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import {
  ACK_TIMEOUT_MS, // kept for documentation of the client-side timeout; not used server-side
  ACTIVE_HEARTBEAT_MS,
  ACTIVE_SILENCE_MS,
  AUTH_TIMEOUT_MS,
  IDLE_HEARTBEAT_MS,
  IDLE_SILENCE_MS,
  MAX_FRAME_BYTES,
  MAX_SOCKET_MESSAGES,
  MAX_WEB_SESSIONS,
  RECENT_HEARTBEAT_MS,
  RECENT_SILENCE_MS,
  RECENT_WINDOW_MS,
  SESSION_MAX_AGE_MS,
  SOCKET_WINDOW_MS,
  WS_CLOSE,
  parseClientMessage,
  send,
  sha256,
  tokenHashHex,
  verifySecret,
  verifyTokenHash,
  type AckResult,
  type AuthReason,
  type ClientMessage,
  type PlaybackStatus,
  type Role,
  type ServerMessage,
} from "./protocol";

void ACK_TIMEOUT_MS; // no app-level ping; the website owns the 3 s ack timeout

interface SocketState {
  role: Role;
  authed: boolean;
  connectedAt: number;
  count: number;
  windowStart: number;
  sessionId?: string;
  closed?: boolean;
}

interface SessionRow {
  id: string;
  token_hash: string;
  created_at: number;
  last_used_at: number;
}

/**
 * One Room per deviceId (spec §8.3).
 * No mutable instance fields: all durable state is in SQLite, all per-socket
 * state is in WebSocket attachments. Hibernation-safe.
 */
export class Room extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS web_sessions (
        id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL,
        created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL
      );
    `);
  }

  private get sql(): SqlStorage {
    return this.ctx.storage.sql;
  }

  private getMeta(key: string): string | null {
    const row = this.sql.exec("SELECT value FROM meta WHERE key = ?", key).toArray()[0] as { value: string } | undefined;
    return row?.value ?? null;
  }

  private setMeta(key: string, value: string): void {
    this.sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }

  private activityMode(now = Date.now()): { mode: "active" | "recent" | "idle"; hbMs: number; silenceMs: number } {
    const lastActivity = Number(this.getMeta("last_activity_ms") ?? 0);
    if (this.ctx.getWebSockets("web").some((ws) => {
      const state = ws.deserializeAttachment() as SocketState | null;
      return !!state && state.authed && !state.closed && ws.readyState === 1;
    })) {
      return { mode: "active", hbMs: ACTIVE_HEARTBEAT_MS, silenceMs: ACTIVE_SILENCE_MS };
    }
    if (lastActivity > 0 && now - lastActivity < RECENT_WINDOW_MS) {
      return { mode: "recent", hbMs: RECENT_HEARTBEAT_MS, silenceMs: RECENT_SILENCE_MS };
    }
    return { mode: "idle", hbMs: IDLE_HEARTBEAT_MS, silenceMs: IDLE_SILENCE_MS };
  }

  private sendConfigIfChanged(now = Date.now()): void {
    const cfg = this.activityMode(now);
    const current = this.getMeta("activity_mode");
    if (current === cfg.mode) return;
    this.setMeta("activity_mode", cfg.mode);
    this.sendToPhones({ v: 1, type: "config", hbMs: cfg.hbMs, silenceMs: cfg.silenceMs, mode: cfg.mode });
  }

  private markActivity(now = Date.now()): void {
    this.setMeta("last_activity_ms", String(now));
    this.sendConfigIfChanged(now);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const role = url.searchParams.get("role");
    if (role !== "phone" && role !== "web") return new Response("Bad Request", { status: 400 });

    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [role]);
    const now = Date.now();
    const state: SocketState = { role, authed: false, connectedAt: now, count: 0, windowStart: now };
    server.serializeAttachment(state);
    await this.scheduleNextAlarm();

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string" || new TextEncoder().encode(message).byteLength > MAX_FRAME_BYTES) {
      this.reject(ws, WS_CLOSE.BAD_MESSAGE, "bad frame");
      return;
    }
    const msg = parseClientMessage(message);
    if (!msg) {
      this.reject(ws, WS_CLOSE.BAD_MESSAGE, "bad message");
      return;
    }

    const state = ws.deserializeAttachment() as SocketState | null;
    if (!state || state.closed) {
      this.reject(ws, WS_CLOSE.BAD_MESSAGE, "unknown socket");
      return;
    }

    // Per-socket rate limit: max 30 messages per 10 s (spec §6.1).
    const now = Date.now();
    if (now - state.windowStart >= SOCKET_WINDOW_MS) {
      state.windowStart = now;
      state.count = 0;
    }
    state.count += 1;
    ws.serializeAttachment(state);
    if (state.count > MAX_SOCKET_MESSAGES) {
      this.reject(ws, WS_CLOSE.RATE_LIMITED, "too many messages");
      return;
    }

    if (msg.type === "auth") {
      await this.handleAuth(ws, state, msg.token, msg.registrationKey);
      return;
    }
    if (!state.authed) {
      this.reject(ws, WS_CLOSE.BAD_MESSAGE, "auth required");
      return;
    }

    switch (msg.type) {
      case "pair:start":
        if (state.role !== "phone") return this.reject(ws, WS_CLOSE.BAD_MESSAGE, "wrong role");
        await this.handlePairStart(ws);
        return;
      case "hb":
        if (state.role !== "phone") return this.reject(ws, WS_CLOSE.BAD_MESSAGE, "wrong role");
        this.touchPhone();
        await this.scheduleNextAlarm();
        return;
      case "state":
        if (state.role !== "phone") return this.reject(ws, WS_CLOSE.BAD_MESSAGE, "wrong role");
        this.handleState(msg.status);
        return;
      case "ack":
        if (state.role !== "phone") return this.reject(ws, WS_CLOSE.BAD_MESSAGE, "wrong role");
        this.handleAck(msg.id, msg.result, msg.status);
        return;
      case "rotate":
        if (state.role !== "phone") return this.reject(ws, WS_CLOSE.BAD_MESSAGE, "wrong role");
        await this.handleRotate(ws, msg.newToken);
        return;
      case "revoke_web":
        if (state.role !== "phone") return this.reject(ws, WS_CLOSE.BAD_MESSAGE, "wrong role");
        this.handleRevokeWeb(ws);
        return;
      case "toggle":
        if (state.role !== "web") return this.reject(ws, WS_CLOSE.BAD_MESSAGE, "wrong role");
        this.handleToggle(ws, state, msg.id);
        return;
      case "active":
        // Both roles may report user activity; it is not a keepalive.
        this.markActivity(Date.now());
        await this.scheduleNextAlarm();
        return;
      case "logout":
        if (state.role !== "web") return this.reject(ws, WS_CLOSE.BAD_MESSAGE, "wrong role");
        this.handleLogout(ws, state);
        return;
      default:
        this.reject(ws, WS_CLOSE.BAD_MESSAGE, "unknown type");
    }
  }

  private reject(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      // Socket may already be closing; the close handler removes it either way.
    }
  }

  private async handleAuth(ws: WebSocket, state: SocketState, token: string, registrationKey?: string): Promise<void> {
    const now = Date.now();

    if (state.role === "phone") {
      const stored = this.getMeta("phone_token_hash");
      if (!stored) {
        // Trust-on-first-use, gated by REGISTRATION_KEY (spec §5 step 2).
        if (!registrationKey || !(await verifySecret(registrationKey, this.env.REGISTRATION_KEY))) {
          send(ws, { v: 1, type: "auth_error", reason: "bad_registration" });
          this.reject(ws, WS_CLOSE.AUTH_FAILED, "bad registration");
          return;
        }
        this.setMeta("phone_token_hash", await tokenHashHex(token));
      } else if (!(await verifyTokenHash(token, stored))) {
        this.authError(ws, "bad_token");
        return;
      }

      // A second authenticated phone replaces the older one (4409).
      for (const other of this.ctx.getWebSockets("phone")) {
        if (other === ws || other.readyState !== 1) continue;
        const otherState = other.deserializeAttachment() as SocketState | null;
        if (otherState?.authed && !otherState.closed) this.reject(other, WS_CLOSE.REPLACED, "new phone connection");
      }

      state.authed = true;
      ws.serializeAttachment(state);
      this.setMeta("last_seen_ms", String(now));
      this.markActivity(now);
      send(ws, { v: 1, type: "auth_ok", role: "phone", serverTime: now });
      this.sendConfigIfChanged(now);
      await this.refreshPresence();
      await this.scheduleNextAlarm();
      return;
    }

    // Web role.
    if (!this.getMeta("phone_token_hash")) {
      this.authError(ws, "unknown_device");
      return;
    }
    const hash = await tokenHashHex(token);
    const row = this.sql.exec("SELECT id, last_used_at FROM web_sessions WHERE token_hash = ?", hash).toArray()[0] as
      | { id: string; last_used_at: number }
      | undefined;
    if (!row) {
      this.authError(ws, "bad_token");
      return;
    }
    if (now - row.last_used_at > SESSION_MAX_AGE_MS) {
      this.sql.exec("DELETE FROM web_sessions WHERE id = ?", row.id);
      this.authError(ws, "bad_token");
      return;
    }
    this.sql.exec("UPDATE web_sessions SET last_used_at = ? WHERE id = ?", now, row.id);
    state.authed = true;
    state.sessionId = row.id;
    ws.serializeAttachment(state);

    send(ws, { v: 1, type: "auth_ok", role: "web", serverTime: now });
    send(ws, { v: 1, type: "presence", online: this.phoneOnline() });
    // No stale label while offline: cached state is only sent when the phone is online.
    const status = this.getMeta("last_status");
    if (this.phoneOnline() && status) send(ws, { v: 1, type: "state", status: status as PlaybackStatus });
    this.markActivity(now);
    await this.scheduleNextAlarm();
  }

  private authError(ws: WebSocket, reason: AuthReason): void {
    send(ws, { v: 1, type: "auth_error", reason });
    this.reject(ws, WS_CLOSE.AUTH_FAILED, reason);
  }

  private async handlePairStart(ws: WebSocket): Promise<void> {
    const deviceId = this.ctx.id.name;
    if (!deviceId) {
      send(ws, { v: 1, type: "error", reason: "unknown_device" });
      return;
    }
    const directory = this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("global"));
    const result = await directory.createCode(deviceId);
    send(ws, { v: 1, type: "pair:code", code: result.code, expiresInSec: result.expiresInSec });
  }

  private touchPhone(): void {
    this.setMeta("last_seen_ms", String(Date.now()));
  }

  private handleState(status: PlaybackStatus): void {
    this.setMeta("last_status", status);
    this.touchPhone();
    this.broadcast({ v: 1, type: "state", status });
  }

  private handleAck(id: string, result: AckResult, status?: PlaybackStatus): void {
    const message: ServerMessage = status
      ? { v: 1, type: "ack", id, result, status }
      : { v: 1, type: "ack", id, result };
    this.broadcast(message);
  }

  private async handleRotate(ws: WebSocket, newToken: string): Promise<void> {
    this.setMeta("phone_token_hash", await tokenHashHex(newToken));
    this.clearWebSessions();
    send(ws, { v: 1, type: "rotate_ok" });
  }

  private handleRevokeWeb(ws: WebSocket): void {
    this.clearWebSessions();
    send(ws, { v: 1, type: "revoke_web_ok" });
  }

  private handleToggle(ws: WebSocket, state: SocketState, id: string): void {
    const phones = this.phoneSockets();
    if (phones.length === 0) {
      send(ws, { v: 1, type: "ack", id, result: "phone_offline" });
      return;
    }
    const issuedAt = Date.now();
    this.markActivity(issuedAt);
    for (const phone of phones) send(phone, { v: 1, type: "toggle", id, issuedAt });
    this.touchWebSession(state.sessionId);
  }

  private handleLogout(ws: WebSocket, state: SocketState): void {
    if (state.sessionId) this.sql.exec("DELETE FROM web_sessions WHERE id = ?", state.sessionId);
    this.reject(ws, 1000, "logged out");
  }

  private clearWebSessions(): void {
    this.sql.exec("DELETE FROM web_sessions");
    for (const ws of this.ctx.getWebSockets("web")) {
      const state = ws.deserializeAttachment() as SocketState | null;
      if (!state || state.closed || !state.authed) continue;
      state.authed = false;
      state.closed = true;
      ws.serializeAttachment(state);
      this.reject(ws, WS_CLOSE.AUTH_FAILED, "web session revoked");
    }
    // Revoked sockets are already marked closed, so onSocketGone will not
    // recompute the ladder; do it here.
    this.sendConfigIfChanged();
  }

  private touchWebSession(sessionId?: string): void {
    if (!sessionId) return;
    const row = this.sql.exec("SELECT last_used_at FROM web_sessions WHERE id = ?", sessionId).toArray()[0] as
      | { last_used_at: number }
      | undefined;
    if (row && Date.now() - row.last_used_at >= 60 * 60 * 1000) {
      this.sql.exec("UPDATE web_sessions SET last_used_at = ? WHERE id = ?", Date.now(), sessionId);
    }
  }

  private sendToPhones(message: ServerMessage): void {
    for (const phone of this.phoneSockets()) send(phone, message);
  }

  private broadcast(message: ServerMessage): void {
    for (const ws of this.ctx.getWebSockets("web")) {
      const state = ws.deserializeAttachment() as SocketState | null;
      if (state?.authed && !state.closed) send(ws, message);
    }
  }

  private phoneSockets(): WebSocket[] {
    return this.ctx.getWebSockets("phone").filter((ws) => {
      const state = ws.deserializeAttachment() as SocketState | null;
      return !!state && state.authed && !state.closed && ws.readyState === 1;
    });
  }

  private phoneOnline(): boolean {
    return this.phoneSockets().length > 0;
  }

  /** Called by Directory over DO RPC when a typed code is claimed (spec §8.3). */
  async mintWebSession(tokenHash: string): Promise<{ ok: true } | { ok: false }> {
    if (!this.phoneOnline()) return { ok: false };

    const id = crypto.randomUUID();
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        "INSERT INTO web_sessions (id, token_hash, created_at, last_used_at) VALUES (?, ?, ?, ?)",
        id,
        tokenHash,
        now,
        now,
      );
      // Descending insertion order puts the newest sessions first, so OFFSET 5
      // selects only sessions older than the newest five (spec §5 step 6).
      // rowid breaks same-millisecond created_at ties deterministically.
      const extra = this.sql
        .exec("SELECT id FROM web_sessions ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?", MAX_WEB_SESSIONS)
        .toArray() as { id: string }[];
      for (const row of extra) this.sql.exec("DELETE FROM web_sessions WHERE id = ?", row.id);
    });

    // If a browser was evicted, close its live socket; its next auth gets bad_token.
    const allowed = new Set((this.sql.exec("SELECT id FROM web_sessions").toArray() as { id: string }[]).map((row) => row.id));
    for (const ws of this.ctx.getWebSockets("web")) {
      const state = ws.deserializeAttachment() as SocketState | null;
      if (state?.sessionId && !allowed.has(state.sessionId)) {
        state.authed = false;
        state.closed = true;
        ws.serializeAttachment(state);
        this.reject(ws, WS_CLOSE.AUTH_FAILED, "session evicted");
      }
    }
    // Evicted sockets are already marked closed; recompute the ladder here.
    this.sendConfigIfChanged();
    this.sendToPhones({ v: 1, type: "pair:claimed" });
    return { ok: true };
  }

  private async refreshPresence(): Promise<void> {
    const online = this.phoneOnline();
    const previous = this.getMeta("phone_online") === "1";
    if (online === previous) return;
    this.setMeta("phone_online", online ? "1" : "0");
    this.broadcast({ v: 1, type: "presence", online });
  }

  /** Single housekeeping alarm: earliest of auth timeouts and phone silence deadline (§8.4). */
  private async scheduleNextAlarm(): Promise<void> {
    const now = Date.now();
    let earliest: number | null = null;

    for (const ws of this.ctx.getWebSockets()) {
      const state = ws.deserializeAttachment() as SocketState | null;
      if (!state || state.closed || state.authed) continue;
      const deadline = state.connectedAt + AUTH_TIMEOUT_MS;
      if (earliest === null || deadline < earliest) earliest = deadline;
    }
    if (this.phoneOnline()) {
      const lastSeen = Number(this.getMeta("last_seen_ms") ?? now);
      const { silenceMs } = this.activityMode(now);
      const deadline = lastSeen + silenceMs;
      if (earliest === null || deadline < earliest) earliest = deadline;
    }

    if (earliest === null) {
      await this.ctx.storage.deleteAlarm();
    } else {
      await this.ctx.storage.setAlarm(Math.max(earliest, now + 1));
    }
  }

  async alarm(): Promise<void> {
    const now = Date.now();

    for (const ws of this.ctx.getWebSockets()) {
      const state = ws.deserializeAttachment() as SocketState | null;
      if (!state || state.closed || state.authed) continue;
      if (now - state.connectedAt >= AUTH_TIMEOUT_MS) this.reject(ws, WS_CLOSE.AUTH_FAILED, "auth timeout");
    }

    if (this.phoneOnline()) {
      const lastSeen = Number(this.getMeta("last_seen_ms") ?? 0);
      const { silenceMs } = this.activityMode(now);
      if (now - lastSeen >= silenceMs) {
        for (const ws of this.ctx.getWebSockets("phone")) {
          const state = ws.deserializeAttachment() as SocketState | null;
          if (!state?.authed || state.closed) continue;
          state.authed = false;
          state.closed = true;
          ws.serializeAttachment(state);
          this.reject(ws, WS_CLOSE.AUTH_FAILED, "phone silent");
        }
        await this.refreshPresence();
      }
    }

    await this.scheduleNextAlarm();
  }

  private async onSocketGone(ws: WebSocket): Promise<void> {
    const state = ws.deserializeAttachment() as SocketState | null;
    if (!state || state.closed) return;
    const wasAuthedPhone = state.role === "phone" && state.authed;
    const wasAuthedWeb = state.role === "web" && state.authed;
    state.authed = false;
    state.closed = true;
    ws.serializeAttachment(state);
    if (wasAuthedPhone) await this.refreshPresence();
    if (wasAuthedWeb) this.sendConfigIfChanged();
    await this.scheduleNextAlarm();
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean): Promise<void> {
    await this.onSocketGone(ws);
    try {
      if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) ws.close(code, reason);
      else ws.close();
    } catch {
      // Already closed from our side.
    }
  }

  async webSocketError(ws: WebSocket, _error: Error): Promise<void> {
    await this.onSocketGone(ws);
    try {
      ws.close();
    } catch {
      // Already closed.
    }
  }
}
