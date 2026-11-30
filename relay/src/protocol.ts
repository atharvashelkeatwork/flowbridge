// Shared protocol: message shapes, strict validators, crypto helpers.
// Message rules come from spec §6. Credential comparison rules come from §4.1.

export const PROTOCOL_VERSION = 1;
export const MAX_FRAME_BYTES = 2048;
export const AUTH_TIMEOUT_MS = 10_000;
export const SILENCE_TIMEOUT_MS = 75_000;
export const HEARTBEAT_MS = 30_000;
export const ACTIVE_HEARTBEAT_MS = 10_000;
export const ACTIVE_SILENCE_MS = 30_000;
export const RECENT_HEARTBEAT_MS = 30_000;
export const RECENT_SILENCE_MS = 75_000;
export const IDLE_HEARTBEAT_MS = 120_000;
export const IDLE_SILENCE_MS = 240_000;
export const RECENT_WINDOW_MS = 2 * 60 * 60 * 1000;
export const ACK_TIMEOUT_MS = 3_000;
export const SESSION_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;
export const MAX_SOCKET_MESSAGES = 30;
export const SOCKET_WINDOW_MS = 10_000;
export const MAX_WEB_SESSIONS = 5;
export const CODE_TTL_MS = 300_000;

export const WS_CLOSE = {
  BAD_MESSAGE: 4400,
  AUTH_FAILED: 4401,
  REPLACED: 4409,
  RATE_LIMITED: 4429,
} as const;

export type Role = "phone" | "web";
export type PlaybackStatus = "playing" | "paused" | "none";
export type AckResult = "played" | "paused" | "key_sent" | "no_session" | "error" | "phone_offline";
export type AuthReason = "bad_token" | "bad_registration" | "unknown_device" | "timeout" | "rate_limited";

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const CODE_RE = /^[0123456789ABCDEFGHJKMNPQRSTVWXYZ]{8}$/;
const STATUSES: PlaybackStatus[] = ["playing", "paused", "none"];
const RESULTS: AckResult[] = ["played", "paused", "key_sent", "no_session", "error", "phone_offline"];

export type ClientMessage =
  | { type: "auth"; token: string; registrationKey?: string }
  | { type: "pair:start" }
  | { type: "hb" }
  | { type: "state"; status: PlaybackStatus }
  | { type: "ack"; id: string; result: AckResult; status?: PlaybackStatus }
  | { type: "rotate"; newToken: string }
  | { type: "revoke_web" }
  | { type: "toggle"; id: string }
  | { type: "active" }
  | { type: "logout" };

export type ServerMessage =
  | { v: 1; type: "auth_ok"; role: Role; serverTime: number }
  | { v: 1; type: "auth_error"; reason: AuthReason }
  | { v: 1; type: "pair:code"; code: string; expiresInSec: number }
  | { v: 1; type: "pair:claimed" }
  | { v: 1; type: "presence"; online: boolean }
  | { v: 1; type: "state"; status: PlaybackStatus }
  | { v: 1; type: "toggle"; id: string; issuedAt: number }
  | { v: 1; type: "ack"; id: string; result: AckResult; status?: PlaybackStatus }
  | { v: 1; type: "config"; hbMs: number; silenceMs: number; mode: "active" | "recent" | "idle" }
  | { v: 1; type: "rotate_ok" }
  | { v: 1; type: "revoke_web_ok" }
  | { v: 1; type: "error"; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyKeys(obj: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(obj).every((key) => key === "v" || key === "type" || allowed.includes(key));
}

export function isValidDeviceId(value: string): boolean {
  return UUID_RE.test(value);
}

export function normalizeCode(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
}

export function isValidCode(code: string): boolean {
  return CODE_RE.test(code);
}

// Strict schema validation. Anything unexpected is rejected so the caller can close 4400.
export function parseClientMessage(raw: string): ClientMessage | null {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(obj) || obj.v !== PROTOCOL_VERSION || typeof obj.type !== "string") return null;

  switch (obj.type) {
    case "auth": {
      if (!onlyKeys(obj, ["token", "registrationKey"])) return null;
      if (typeof obj.token !== "string" || !TOKEN_RE.test(obj.token)) return null;
      if (obj.registrationKey !== undefined) {
        if (typeof obj.registrationKey !== "string" || obj.registrationKey.length === 0 || obj.registrationKey.length > 256) return null;
        return { type: "auth", token: obj.token, registrationKey: obj.registrationKey };
      }
      return { type: "auth", token: obj.token };
    }
    case "pair:start":
    case "hb":
    case "revoke_web":
    case "active":
    case "logout":
      return onlyKeys(obj, []) ? ({ type: obj.type } as ClientMessage) : null;
    case "state": {
      if (!onlyKeys(obj, ["status"]) || typeof obj.status !== "string" || !STATUSES.includes(obj.status as PlaybackStatus)) return null;
      return { type: "state", status: obj.status as PlaybackStatus };
    }
    case "ack": {
      if (!onlyKeys(obj, ["id", "result", "status"])) return null;
      if (typeof obj.id !== "string" || obj.id.length === 0 || obj.id.length > 128) return null;
      if (typeof obj.result !== "string" || !RESULTS.includes(obj.result as AckResult)) return null;
      if (obj.status !== undefined && (typeof obj.status !== "string" || !STATUSES.includes(obj.status as PlaybackStatus))) return null;
      const msg: ClientMessage = { type: "ack", id: obj.id, result: obj.result as AckResult };
      if (obj.status !== undefined) (msg as { status?: PlaybackStatus }).status = obj.status as PlaybackStatus;
      return msg;
    }
    case "rotate": {
      if (!onlyKeys(obj, ["newToken"]) || typeof obj.newToken !== "string" || !TOKEN_RE.test(obj.newToken)) return null;
      return { type: "rotate", newToken: obj.newToken };
    }
    case "toggle": {
      if (!onlyKeys(obj, ["id"]) || typeof obj.id !== "string" || !UUID_RE.test(obj.id)) return null;
      return { type: "toggle", id: obj.id };
    }
    default:
      return null;
  }
}

export function send(ws: WebSocket, message: ServerMessage): void {
  if (ws.readyState === 1 /* WebSocket.OPEN */) ws.send(JSON.stringify(message));
}

export function sha256(input: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
}

export function hexToBytes(hex: string): ArrayBuffer {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes.buffer;
}

// Only ever call this with fixed 32-byte digests. There is no secret-dependent
// early return: the length check is a guard for programming errors, not a
// comparison of secrets.
export function constantTimeEqual(a: ArrayBuffer, b: ArrayBuffer): boolean {
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual(x: ArrayBuffer, y: ArrayBuffer): boolean };
  if (a.byteLength !== 32 || b.byteLength !== 32) throw new Error("digests must be 32 bytes");
  return subtle.timingSafeEqual(a, b);
}

// Stored value is H = SHA-256(token). Hash the submitted token and compare
// directly against H. Do NOT hash H again.
export async function verifyTokenHash(submittedToken: string, storedHashHex: string): Promise<boolean> {
  return constantTimeEqual(await sha256(submittedToken), hexToBytes(storedHashHex));
}

// For fresh values (REGISTRATION_KEY), hash both sides and compare digests.
export async function verifySecret(submitted: string, expected: string): Promise<boolean> {
  return constantTimeEqual(await sha256(submitted), await sha256(expected));
}

export async function tokenHashHex(token: string): Promise<string> {
  const bytes = new Uint8Array(await sha256(token));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

// 256 is divisible by 32, so byte & 31 is unbiased.
export function randomPairCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (byte) => CODE_ALPHABET[byte & 31]).join("");
}
