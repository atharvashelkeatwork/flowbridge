import { describe, expect, it } from "vitest";
import {
  ACTIVE_HEARTBEAT_MS,
  ACTIVE_SILENCE_MS,
  CODE_RE,
  IDLE_HEARTBEAT_MS,
  IDLE_SILENCE_MS,
  RECENT_HEARTBEAT_MS,
  RECENT_SILENCE_MS,
  RECENT_WINDOW_MS,
  constantTimeEqual,
  isValidCode,
  isValidDeviceId,
  normalizeCode,
  parseClientMessage,
  randomPairCode,
  randomToken,
  sha256,
  tokenHashHex,
  verifySecret,
  verifyTokenHash,
} from "../src/protocol";

const TOKEN = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const DEVICE_ID = "123e4567-e89b-42d3-a456-426614174000";

describe("protocol validation (§6.1)", () => {
  it("accepts every documented client message", () => {
    expect(parseClientMessage(JSON.stringify({ v: 1, type: "auth", token: TOKEN }))).toEqual({ type: "auth", token: TOKEN });
    expect(parseClientMessage(JSON.stringify({ v: 1, type: "auth", token: TOKEN, registrationKey: "k" }))).toEqual({
      type: "auth", token: TOKEN, registrationKey: "k",
    });
    expect(parseClientMessage(JSON.stringify({ v: 1, type: "pair:start" }))).toEqual({ type: "pair:start" });
    expect(parseClientMessage(JSON.stringify({ v: 1, type: "hb" }))).toEqual({ type: "hb" });
    expect(parseClientMessage(JSON.stringify({ v: 1, type: "active" }))).toEqual({ type: "active" });
    expect(parseClientMessage(JSON.stringify({ v: 1, type: "state", status: "playing" }))).toEqual({ type: "state", status: "playing" });
    expect(parseClientMessage(JSON.stringify({ v: 1, type: "ack", id: DEVICE_ID, result: "paused", status: "paused" }))).toEqual({
      type: "ack", id: DEVICE_ID, result: "paused", status: "paused",
    });
    expect(parseClientMessage(JSON.stringify({ v: 1, type: "rotate", newToken: TOKEN }))).toEqual({ type: "rotate", newToken: TOKEN });
    expect(parseClientMessage(JSON.stringify({ v: 1, type: "revoke_web" }))).toEqual({ type: "revoke_web" });
    expect(parseClientMessage(JSON.stringify({ v: 1, type: "toggle", id: DEVICE_ID }))).toEqual({ type: "toggle", id: DEVICE_ID });
    expect(parseClientMessage(JSON.stringify({ v: 1, type: "logout" }))).toEqual({ type: "logout" });
  });

  it("rejects bad JSON, wrong version, unknown types and schema violations", () => {
    expect(parseClientMessage("not json")).toBeNull();
    expect(parseClientMessage(JSON.stringify({ v: 2, type: "hb" }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ v: 1, type: "ping" }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ v: 1, type: "state", status: "buffering" }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ v: 1, type: "hb", extra: 1 }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ v: 1, type: "toggle", id: "nope" }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ v: 1, type: "auth", token: "short" }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ v: 1, type: "ack", id: DEVICE_ID, result: "ok" }))).toBeNull();
  });
});

describe("adaptive relay timing (approved amendment)", () => {
  it("uses the approved active/recent/idle ladder", () => {
    expect([ACTIVE_HEARTBEAT_MS, ACTIVE_SILENCE_MS]).toEqual([10_000, 30_000]);
    expect([RECENT_HEARTBEAT_MS, RECENT_SILENCE_MS]).toEqual([30_000, 75_000]);
    expect([IDLE_HEARTBEAT_MS, IDLE_SILENCE_MS, RECENT_WINDOW_MS]).toEqual([120_000, 240_000, 2 * 60 * 60 * 1000]);
  });
});

describe("device ids and codes", () => {
  it("validates UUIDs", () => {
    expect(isValidDeviceId(DEVICE_ID)).toBe(true);
    expect(isValidDeviceId("not-a-uuid")).toBe(false);
  });

  it("normalizes typed codes exactly as specified", () => {
    expect(normalizeCode(" k7m2-q9x4 ")).toBe("K7M2Q9X4");
    expect(normalizeCode("O0Il1")).toBe("00111");
    expect(isValidCode("K7M2Q9X4")).toBe(true);
    expect(isValidCode("K7M2Q9XU")).toBe(false);
  });

  it("generates 8-char codes from the Crockford alphabet", () => {
    for (let i = 0; i < 200; i++) {
      expect(CODE_RE.test(randomPairCode())).toBe(true);
    }
  });
});

describe("credential comparison (§4.1)", () => {
  it("generates 43-char base64url tokens", () => {
    for (let i = 0; i < 20; i++) expect(randomToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("verifies a submitted token against a stored hash without double hashing", async () => {
    const token = randomToken();
    const stored = await tokenHashHex(token);
    expect(await verifyTokenHash(token, stored)).toBe(true);
    expect(await verifyTokenHash(randomToken(), stored)).toBe(false);
  });

  it("compares fresh secrets by hashing both sides", async () => {
    expect(await verifySecret("key-abc", "key-abc")).toBe(true);
    expect(await verifySecret("key-abc", "key-abd")).toBe(false);
  });

  it("uses fixed 32-byte digests", async () => {
    const a = await sha256("a");
    const b = await sha256("b");
    expect(constantTimeEqual(a, a)).toBe(true);
    expect(constantTimeEqual(a, b)).toBe(false);
    expect(() => constantTimeEqual(new ArrayBuffer(4), a)).toThrow("digests must be 32 bytes");
  });
});
