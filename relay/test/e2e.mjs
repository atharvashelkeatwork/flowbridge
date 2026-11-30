// Relay integration tests (spec §3 alternative).
//
// Deployed functional run (Cloudflare provides CF-Connecting-IP):
//   RELAY_URL=https://<worker>.<subdomain>.workers.dev \
//     SIMULATE_IP=0 SKIP_RATE_LIMIT_TESTS=1 npm test
//
// Local rate-limit run (wrangler dev --local honors a simulated CF-Connecting-IP):
//   npm run dev                                  (terminal 1)
//   RELAY_URL=http://127.0.0.1:8787 SIMULATE_IP=1 SKIP_ALARM_TESTS=1 node test/e2e.mjs
//
// wrangler dev --local does not fire Durable Object alarms; alarm acceptance is
// verified against the deployed Worker, so SKIP_ALARM_TESTS=1 is used locally.
//
// SIMULATE_IP defaults to on for localhost and off otherwise. Rate-limit tests
// must be skipped on deployed Workers because Cloudflare rejects client-supplied
// CF-Connecting-IP headers with 403 before the Worker runs.
//
// Nothing here logs tokens, codes or the registration key.

import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, test } from "node:test";
import WebSocket from "ws";

const BASE = process.env.RELAY_URL ?? "http://127.0.0.1:8787";
const WSB = BASE.replace(/^http/, "ws");
const REGISTRATION_KEY = process.env.REGISTRATION_KEY;
if (!REGISTRATION_KEY) throw new Error("REGISTRATION_KEY env var is required");
const SIMULATE_IP =
  process.env.SIMULATE_IP === "1" ||
  (process.env.SIMULATE_IP !== "0" && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(BASE));
const rateTest = process.env.SKIP_RATE_LIMIT_TESTS === "1" ? test.skip : test;
const alarmTest = process.env.SKIP_ALARM_TESTS === "1" ? test.skip : test;

const sockets = new Set();
after(() => {
  for (const ws of sockets) {
    try {
      ws.close();
    } catch {
      // already gone
    }
  }
});

function token() {
  return randomBytes(32).toString("base64url");
}

function openSocket(role, deviceId) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WSB}/ws?role=${role}&deviceId=${deviceId}`);
    ws._log = [];
    ws._seen = 0;
    ws._closeCode = undefined;
    ws.on("close", (code) => {
      ws._closeCode = code;
    });
    ws.on("message", (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      ws._log.push(msg);
    });
    ws.once("open", () => {
      sockets.add(ws);
      resolve(ws);
    });
    ws.once("error", reject);
  });
}

function send(ws, payload) {
  ws.send(JSON.stringify({ v: 1, ...payload }));
}

// Consume matching messages so repeated waits on one socket (e.g. a second
// pair:start) do not reuse an older pair:code from the log.
function takeMessage(ws, predicate) {
  for (let i = ws._seen; i < ws._log.length; i++) {
    if (predicate(ws._log[i])) {
      ws._seen = i + 1;
      return ws._log[i];
    }
  }
  return null;
}

function waitFor(ws, predicate, timeout = 5000) {
  const existing = takeMessage(ws, predicate);
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("timed out waiting for message"));
    }, timeout);
    const handler = () => {
      const message = takeMessage(ws, predicate);
      if (message) {
        cleanup();
        resolve(message);
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.off("message", handler);
    };
    ws.on("message", handler);
  });
}

function expectClose(ws, expectedCode, timeout = 5000) {
  if (ws._closeCode !== undefined) {
    try {
      assert.equal(ws._closeCode, expectedCode);
      return Promise.resolve(ws._closeCode);
    } catch (error) {
      return Promise.reject(error);
    }
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for close ${expectedCode}`));
    }, timeout);
    const handler = (code) => {
      cleanup();
      try {
        assert.equal(code, expectedCode);
        resolve(code);
      } catch (error) {
        reject(error);
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.off("close", handler);
    };
    ws.on("close", handler);
  });
}

async function claim(code, ip = `203.0.113.${Math.floor(Math.random() * 200) + 1}`) {
  const headers = { "Content-Type": "application/json" };
  if (SIMULATE_IP) headers["CF-Connecting-IP"] = ip;
  const response = await fetch(`${BASE}/api/pair/claim`, {
    method: "POST",
    headers,
    body: JSON.stringify({ code }),
  });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
}

async function registerPhone(phoneToken = token()) {
  const deviceId = randomUUID();
  const ws = await openSocket("phone", deviceId);
  send(ws, { type: "auth", token: phoneToken, registrationKey: REGISTRATION_KEY });
  await waitFor(ws, (m) => m.type === "auth_ok");
  return { ws, deviceId, phoneToken };
}

async function getCode(phone) {
  send(phone.ws, { type: "pair:start" });
  const msg = await waitFor(phone.ws, (m) => m.type === "pair:code");
  return msg.code;
}

async function pairBrowser(phone) {
  const code = await getCode(phone);
  const result = await claim(code);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  await waitFor(phone.ws, (m) => m.type === "pair:claimed");
  const web = await openSocket("web", phone.deviceId);
  send(web, { type: "auth", token: result.body.webToken });
  await waitFor(web, (m) => m.type === "auth_ok");
  return { web, webToken: result.body.webToken };
}

test("health endpoint gives the website a clear capacity signal", async () => {
  const response = await fetch(`${BASE}/api/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
});

test("registration requires the key and rejects a wrong token afterwards", async () => {
  const deviceId = randomUUID();
  const noKey = await openSocket("phone", deviceId);
  send(noKey, { type: "auth", token: token() });
  await waitFor(noKey, (m) => m.type === "auth_error" && m.reason === "bad_registration");
  await expectClose(noKey, 4401);

  const phone = await registerPhone();
  const wrong = await openSocket("phone", phone.deviceId);
  send(wrong, { type: "auth", token: token() });
  await waitFor(wrong, (m) => m.type === "auth_error" && m.reason === "bad_token");
  await expectClose(wrong, 4401);
});

alarmTest("unauthenticated sockets are closed after 10 s", { timeout: 15000 }, async () => {
  const ws = await openSocket("phone", randomUUID());
  await expectClose(ws, 4401, 13000);
});

test("bad frames are closed with 4400", async () => {
  for (const payload of [
    "not json",
    JSON.stringify({ v: 1, type: "unknown" }),
    JSON.stringify({ v: 2, type: "hb" }),
    "x".repeat(2100),
  ]) {
    const ws = await openSocket("phone", randomUUID());
    ws.send(payload);
    await expectClose(ws, 4400);
  }
  const binary = await openSocket("phone", randomUUID());
  binary.send(Buffer.from([1, 2, 3]));
  await expectClose(binary, 4400);
});

test("a code works once, then fails; bad format is rejected before the DO", async () => {
  const phone = await registerPhone();
  const code = await getCode(phone);
  const first = await claim(code);
  assert.equal(first.status, 200);
  const reused = await claim(code);
  assert.equal(reused.status, 404);
  assert.equal(reused.body.reason, "invalid_or_expired");
  const malformed = await claim("BAD");
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.reason, "bad_format");
});

test("claim fails with 409 when the phone is offline", async () => {
  const phone = await registerPhone();
  const code = await getCode(phone);
  phone.ws.close();
  const result = await claim(code);
  assert.equal(result.status, 409);
  assert.equal(result.body.reason, "phone_offline");
});

test("role permission matrix is enforced", async () => {
  const phone = await registerPhone();
  const browser = await pairBrowser(phone);

  send(browser.web, { type: "state", status: "playing" });
  await expectClose(browser.web, 4400);

  const badPhone = await openSocket("phone", phone.deviceId);
  send(badPhone, { type: "auth", token: phone.phoneToken });
  await waitFor(badPhone, (m) => m.type === "auth_ok");
  send(badPhone, { type: "toggle", id: randomUUID() });
  await expectClose(badPhone, 4400);
});

test("toggle reaches the phone with issuedAt and the ack returns to the web", async () => {
  const phone = await registerPhone();
  const browser = await pairBrowser(phone);
  await waitFor(browser.web, (m) => m.type === "presence" && m.online === true);

  const id = randomUUID();
  send(browser.web, { type: "toggle", id });
  const forwarded = await waitFor(phone.ws, (m) => m.type === "toggle" && m.id === id);
  assert.equal(typeof forwarded.issuedAt, "number");
  send(phone.ws, { type: "ack", id, result: "paused", status: "paused" });
  const ack = await waitFor(browser.web, (m) => m.type === "ack" && m.id === id);
  assert.equal(ack.result, "paused");
  assert.equal(ack.status, "paused");
});

test("active and web presence move the phone through the config ladder", async () => {
  const phone = await registerPhone();
  send(phone.ws, { type: "active" }); // accepted from the phone role too
  const browser = await pairBrowser(phone);

  const active = await waitFor(phone.ws, (m) => m.type === "config" && m.mode === "active", 10000);
  assert.equal(active.hbMs, 10_000);
  assert.equal(active.silenceMs, 30_000);

  browser.web.close();
  const recent = await waitFor(phone.ws, (m) => m.type === "config" && m.mode === "recent", 10000);
  assert.equal(recent.hbMs, 30_000);
  assert.equal(recent.silenceMs, 75_000);
});

test("offline phone gets a direct phone_offline ack", async () => {
  const phone = await registerPhone();
  const browser = await pairBrowser(phone);
  phone.ws.close();
  await waitFor(browser.web, (m) => m.type === "presence" && m.online === false);
  const id = randomUUID();
  send(browser.web, { type: "toggle", id });
  const ack = await waitFor(browser.web, (m) => m.type === "ack" && m.id === id);
  assert.equal(ack.result, "phone_offline");
});

test("presence flips immediately on phone disconnect and no cached state is served", async () => {
  const phone = await registerPhone();
  send(phone.ws, { type: "state", status: "playing" });
  const browser = await pairBrowser(phone);
  await waitFor(browser.web, (m) => m.type === "presence" && m.online === true);
  await waitFor(browser.web, (m) => m.type === "state" && m.status === "playing");

  phone.ws.close();
  await waitFor(browser.web, (m) => m.type === "presence" && m.online === false);

  // A new web socket while offline must not receive cached state.
  const late = await openSocket("web", phone.deviceId);
  send(late, { type: "auth", token: browser.webToken });
  await waitFor(late, (m) => m.type === "auth_ok");
  await waitFor(late, (m) => m.type === "presence" && m.online === false);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(late._log.some((m) => m.type === "state"), false);
});

alarmTest("single alarm handles auth timeout and 75 s phone silence together", { timeout: 100000 }, async () => {
  const phone = await registerPhone();
  const browser = await pairBrowser(phone);
  await waitFor(browser.web, (m) => m.type === "presence" && m.online === true);

  // A second socket that never authenticates must be closed at 10 s.
  const idle = await openSocket("phone", phone.deviceId);
  const started = Date.now();
  await expectClose(idle, 4401, 15000);
  assert.ok(Date.now() - started >= 9000, "auth timeout fired too early");

  // No hb from here: the phone silence deadline must still fire.
  await waitFor(browser.web, (m) => m.type === "presence" && m.online === false, 85000);
});

test("second authenticated phone replaces the first with 4409", async () => {
  const phone = await registerPhone();
  const replacement = await openSocket("phone", phone.deviceId);
  send(replacement, { type: "auth", token: phone.phoneToken });
  await waitFor(replacement, (m) => m.type === "auth_ok");
  await expectClose(phone.ws, 4409);
});

test("rotate and revoke_web invalidate web sessions", async () => {
  const phone = await registerPhone();
  const browser = await pairBrowser(phone);
  const newToken = token();

  send(phone.ws, { type: "rotate", newToken });
  await waitFor(phone.ws, (m) => m.type === "rotate_ok");
  await expectClose(browser.web, 4401);

  const oldWeb = await openSocket("web", phone.deviceId);
  send(oldWeb, { type: "auth", token: browser.webToken });
  await waitFor(oldWeb, (m) => m.type === "auth_error" && m.reason === "bad_token");
  await expectClose(oldWeb, 4401);

  const browser2 = await pairBrowser(phone);
  send(phone.ws, { type: "revoke_web" });
  await waitFor(phone.ws, (m) => m.type === "revoke_web_ok");
  await expectClose(browser2.web, 4401);

  // The rotated phone token still works; the old one does not.
  const reconnected = await openSocket("phone", phone.deviceId);
  send(reconnected, { type: "auth", token: newToken });
  await waitFor(reconnected, (m) => m.type === "auth_ok");
  const stale = await openSocket("phone", phone.deviceId);
  send(stale, { type: "auth", token: phone.phoneToken });
  await waitFor(stale, (m) => m.type === "auth_error" && m.reason === "bad_token");
  await expectClose(stale, 4401);
});

// NOTE: the global-cap test is last because it deliberately blocks all pairing
// for the rest of the hour bucket.
test("a 6th paired browser evicts the oldest and gets bad_token on auth", async () => {
  const phone = await registerPhone();
  const browsers = [];
  for (let i = 0; i < 6; i++) browsers.push(await pairBrowser(phone));
  await expectClose(browsers[0].web, 4401);
  const retry = await openSocket("web", phone.deviceId);
  send(retry, { type: "auth", token: browsers[0].webToken });
  await waitFor(retry, (m) => m.type === "auth_error" && m.reason === "bad_token");
  await expectClose(retry, 4401);
});

test("dropped rotate_ok is recoverable with the old or pending token", async () => {
  const phone = await registerPhone();
  const newToken = token();
  send(phone.ws, { type: "rotate", newToken });
  // Simulate a lost rotate_ok by closing immediately.
  phone.ws.close();

  const oldFirst = await openSocket("phone", phone.deviceId);
  send(oldFirst, { type: "auth", token: phone.phoneToken });
  const oldResult = await waitFor(oldFirst, (m) => m.type === "auth_ok" || m.type === "auth_error");
  if (oldResult.type === "auth_error") {
    await expectClose(oldFirst, 4401);
    const pending = await openSocket("phone", phone.deviceId);
    send(pending, { type: "auth", token: newToken });
    await waitFor(pending, (m) => m.type === "auth_ok");
  } else {
    assert.equal(oldResult.type, "auth_ok");
  }
});

test("state survives a socket loss (no reliance on DO instance fields)", async () => {
  const phone = await registerPhone();
  send(phone.ws, { type: "state", status: "paused" });
  phone.ws.close();

  const replacement = await openSocket("phone", phone.deviceId);
  send(replacement, { type: "auth", token: phone.phoneToken });
  await waitFor(replacement, (m) => m.type === "auth_ok");

  const browser = await pairBrowser({ ...phone, ws: replacement });
  await waitFor(browser.web, (m) => m.type === "presence" && m.online === true);
  const cached = await waitFor(browser.web, (m) => m.type === "state");
  assert.equal(cached.status, "paused");
});

test("a code expires after its 5-minute TTL", { timeout: 330000 }, async () => {
  const phone = await registerPhone();
  const code = await getCode(phone);
  // CODE_TTL_MS is 300_000 in protocol.ts; wait just past it (§5 step 4).
  await new Promise((resolve) => setTimeout(resolve, 301000));
  const expired = await claim(code);
  assert.equal(expired.status, 404);
  assert.equal(expired.body.reason, "invalid_or_expired");
});

rateTest("per-IP lockout returns 429 after 5 consecutive failures", async () => {
  const ip = `192.0.2.${Math.floor(Math.random() * 200) + 1}`;
  for (let i = 0; i < 5; i++) {
    const result = await claim("00000000", ip);
    assert.equal(result.status, 404);
  }
  const blocked = await claim("00000000", ip);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.reason, "rate_limited");
});

rateTest("global failed-claim cap blocks all claims after 100 failures", { timeout: 60000 }, async () => {
  // The singleton Directory keeps its hourly counter across local test runs,
  // so accept either a fresh 100-failure run or an already-active cap.
  let blocked = null;
  for (let i = 0; i < 110; i++) {
    const result = await claim("00000000", `198.51.100.${i + 1}`);
    if (result.status === 429) {
      blocked = result;
      break;
    }
    assert.equal(result.status, 404, `unexpected claim status ${result.status}`);
  }
  assert.ok(blocked, "global cap did not trigger");
  assert.equal(blocked.body.reason, "rate_limited");
  const after = await claim("00000000");
  assert.equal(after.status, 429);
  assert.equal(after.body.reason, "rate_limited");
});
