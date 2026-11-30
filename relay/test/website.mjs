// Website state-machine acceptance tests (spec §9 and Phase 2).
//
//   RELAY_URL=https://<worker>.<subdomain>.workers.dev \
//     REGISTRATION_KEY=<key> node test/website.mjs
//
// A scripted phone registers, issues a pairing code and drives real relay
// messages. A minimal DOM shim runs public/app.js without a browser or any
// extra dependency. Nothing here logs tokens, codes or the registration key.

import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import WebSocket from "ws";

const BASE = process.env.RELAY_URL ?? "https://flowbridge-relay.atharvashelkeatwork.workers.dev";
const WS_BASE = BASE.replace(/^http/, "ws");
const REGISTRATION_KEY = process.env.REGISTRATION_KEY;
if (!REGISTRATION_KEY) throw new Error("REGISTRATION_KEY env var is required");

const HOST = new URL(BASE).host;
const APP_SOURCE = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const HTML_SOURCE = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const CSS_SOURCE = readFileSync(new URL("../public/style.css", import.meta.url), "utf8");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label, timeout = 10000, interval = 50) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(interval);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function eventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    fire(type, event = {}) {
      for (const fn of listeners.get(type) ?? []) fn(event);
    },
  };
}

function createElement(id) {
  return {
    id,
    textContent: "",
    hidden: false,
    value: "",
    focused: false,
    dataset: {},
    focus() {
      this.focused = true;
    },
    blur() {
      this.focused = false;
    },
    ...eventTarget(),
  };
}

async function relayFetch(input, init) {
  const url = typeof input === "string" && input.startsWith("/") ? `${BASE}${input}` : input;
  return fetch(url, init);
}

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor(url, registry) {
    this.url = url;
    this.readyState = FakeWebSocket.CONNECTING;
    this.outbox = [];
    if (registry) registry.push(this);
    this._ws = new WebSocket(url);
    this._ws.on("open", () => {
      this.readyState = FakeWebSocket.OPEN;
      this._emit("open", {});
    });
    this._ws.on("message", (data) => this._emit("message", { data: data.toString() }));
    this._ws.on("close", (code) => {
      this.readyState = FakeWebSocket.CLOSED;
      this._emit("close", { code });
    });
    this._ws.on("error", () => this._emit("error", {}));
  }

  addEventListener(type, fn) {
    if (!this._listeners) this._listeners = new Map();
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }

  _emit(type, event) {
    for (const fn of this._listeners?.get(type) ?? []) fn(event);
  }

  send(data) {
    this._ws.send(data);
    try {
      this.outbox.push(JSON.parse(data));
    } catch {
      // The website only sends JSON; ignore anything else.
    }
  }

  close() {
    this._ws.close();
  }

  receive(msg) {
    this._emit("message", { data: JSON.stringify(msg) });
  }
}

class StubWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor(url, registry) {
    this.url = url;
    this.readyState = StubWebSocket.CONNECTING;
    this.outbox = [];
    if (registry) registry.push(this);
  }

  addEventListener(type, fn) {
    if (!this._listeners) this._listeners = new Map();
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }

  _emit(type, event) {
    for (const fn of this._listeners?.get(type) ?? []) fn(event);
  }

  send(data) {
    try {
      this.outbox.push(JSON.parse(data));
    } catch {
      // The website only sends JSON.
    }
  }

  close() {
    this.readyState = StubWebSocket.CLOSED;
    this._emit("close", { code: 1000 });
  }

  receive(msg) {
    this._emit("message", { data: JSON.stringify(msg) });
  }
}

function createWebsite({ stored = null, WebSocketClass = FakeWebSocket, fetchImpl = relayFetch, timers = null, visibilityState = "visible" } = {}) {
  const els = {
    toggle: createElement("toggle"),
    status: createElement("status"),
    pairForm: createElement("pair-form"),
    code: createElement("code"),
    pairError: createElement("pair-error"),
    forget: createElement("forget"),
    presenceDot: createElement("presenceDot"),
    presenceLabel: createElement("presenceLabel"),
    stageLabel: createElement("stageLabel"),
    hero: createElement("hero"),
    switchWrap: createElement("switchWrap"),
    signalBar: createElement("signalBar"),
    shortcut: createElement("shortcut"),
  };
  const byId = Object.fromEntries(
    Object.entries(els).map(([key, element]) => [key === "pairForm" ? "pair-form" : key === "pairError" ? "pair-error" : key, element]),
  );
  const doc = eventTarget();
  doc.visibilityState = visibilityState;
  doc.body = { dataset: {} };
  doc.getElementById = (id) => byId[id] ?? null;
  const win = eventTarget();

  const storage = new Map();
  if (stored) storage.set("media-bridge", JSON.stringify(stored));
  const localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  };

  const sockets = [];
  const BoundWebSocket = class extends WebSocketClass {
    constructor(url) {
      super(url, sockets);
    }
  };

  let fetcher = fetchImpl;
  const context = vm.createContext({
    document: doc,
    window: win,
    location: { protocol: new URL(BASE).protocol, host: HOST },
    localStorage,
    WebSocket: BoundWebSocket,
    fetch: (...args) => fetcher(...args),
    crypto: { randomUUID },
    setTimeout: timers?.setTimeout ?? setTimeout,
    clearTimeout: timers?.clearTimeout ?? clearTimeout,
    console,
  });
  vm.runInContext(APP_SOURCE, context, { filename: "public/app.js" });

  return {
    els,
    doc,
    win,
    storage,
    sockets,
    context,
    setFetch: (fn) => {
      fetcher = fn;
    },
  };
}

function assertRow(site, status, label, enabled) {
  assert.equal(site.els.status.textContent, status, `status text for "${status}"`);
  if (label !== undefined) assert.equal(site.els.toggle.textContent, label, `button label for "${status}"`);
  assert.equal(site.els.toggle.disabled, !enabled, `button enabled state for "${status}"`);
}

function phoneLog(ws) {
  const log = [];
  ws.on("message", (data) => {
    try {
      log.push(JSON.parse(data.toString()));
    } catch {
      // Ignore non-JSON frames from the relay.
    }
  });
  return log;
}

async function registerPhone() {
  const deviceId = randomUUID();
  const token = randomBytes(32).toString("base64url");
  const ws = new WebSocket(`${WS_BASE}/ws?role=phone&deviceId=${deviceId}`);
  const log = phoneLog(ws);
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  ws.send(JSON.stringify({ v: 1, type: "auth", token, registrationKey: REGISTRATION_KEY }));
  await waitFor(() => log.find((m) => m.type === "auth_ok"), "phone auth_ok");
  return { deviceId, token, ws, log };
}

async function getCode(phone) {
  phone.ws.send(JSON.stringify({ v: 1, type: "pair:start" }));
  const msg = await waitFor(() => phone.log.find((m) => m.type === "pair:code"), "pair:code");
  return msg.code;
}

async function checkAssets() {
  assert.match(CSS_SOURCE, /color-scheme:\s*dark/, "BLACKPRINT dark theme");
  for (const token of ["#08080A", "#111114", "#26262A", "#52525B", "#EAE6DF", "#7A7A82", "#FF4F00"]) {
    assert.ok(CSS_SOURCE.toUpperCase().includes(token), `BLACKPRINT token ${token}`);
  }
  assert.match(CSS_SOURCE, /rgba\(255,\s*79,\s*0,\s*0\.08\)/, "hover tint token");
  assert.match(CSS_SOURCE, /@font-face[\s\S]*?"Instrument Serif"/, "display font loaded");
  assert.match(CSS_SOURCE, /@font-face[\s\S]*?"JetBrains Mono"/, "UI font loaded");
  assert.match(CSS_SOURCE, /instrument-serif-latin-400-normal\.woff2/, "self-hosted display font file");
  assert.match(CSS_SOURCE, /jetbrains-mono-latin-wght-normal\.woff2/, "self-hosted UI font file");
  assert.match(CSS_SOURCE, /font-feature-settings:\s*"zero" 1/, "code input enables slashed zero");
  assert.doesNotMatch(CSS_SOURCE, /data:image/, "icons avoid CSP-blocked data URLs");
  assert.match(CSS_SOURCE, /min-height:\s*100dvh/, "full-viewport chassis");
  assert.match(CSS_SOURCE, /clip-path:\s*polygon\(0 0, calc\(100% - var\(--cut\)\) 0/, "45-degree chamfer");
  assert.match(CSS_SOURCE, /\.chamfer\s*\{[\s\S]*?padding:\s*1px/, "double-layer chamfer border");
  assert.match(CSS_SOURCE, /\.micro-label[\s\S]*?color:\s*var\(--muted\)/, "static labels use Ash Steel");
  assert.doesNotMatch(CSS_SOURCE, /border-radius|box-shadow|text-shadow|gradient|blur/i, "flat BLACKPRINT geometry");
  assert.match(CSS_SOURCE, /\[hidden\]\s*\{\s*display:\s*none/, "hidden elements stay out of layout");
  assert.ok(
    HTML_SOURCE.indexOf('id="pair-form"') < HTML_SOURCE.indexOf('id="toggle"'),
    "pair box comes before the Play button",
  );
  for (const id of ["presenceDot", "presenceLabel", "stageLabel", "hero", "schematic", "switchWrap", "signalBar", "shortcut", "status", "forget"]) {
    assert.ok(HTML_SOURCE.includes(`id="${id}"`), `preserved/added UI hook ${id}`);
  }
  assert.match(HTML_SOURCE, /<title>FlowBridge/, "FlowBridge title");
  assert.match(HTML_SOURCE, /rel="icon" href="\/favicon\.svg"/, "FlowBridge favicon");
  assert.match(HTML_SOURCE, /autocapitalize="characters"/, "code input autocapitalizes");
  assert.doesNotMatch(HTML_SOURCE, /<script(?![^>]*\bsrc=)[^>]*>/i, "no inline scripts");
  assert.match(readFileSync(new URL("../public/app.js", import.meta.url), "utf8"), /\/api\/health/, "clear capacity state");

  for (const [path, needle] of [
    ["/", 'id="toggle"'],
    ["/app.js", "visibilitychange"],
    ["/style.css", "#08080A"],
    ["/favicon.svg", "#FF4F00"],
  ]) {
    const response = await fetch(new URL(path, BASE));
    assert.equal(response.status, 200, `GET ${path}`);
    assert.match(response.headers.get("content-security-policy") ?? "", /default-src 'self'/);
    assert.ok((await response.text()).includes(needle), `GET ${path} content`);
  }
  for (const path of [
    "/fonts/instrument-serif-latin-400-normal.woff2",
    "/fonts/jetbrains-mono-latin-wght-normal.woff2",
  ]) {
    const response = await fetch(new URL(path, BASE));
    assert.equal(response.status, 200, `GET ${path}`);
    assert.match(response.headers.get("content-type") ?? "", /font/);
  }
}

async function checkStatusRows(phone, code) {
  const site = createWebsite();
  assertRow(site, "Not paired", "Play", false);
  assert.equal(site.els.pairForm.hidden, false);
  assert.equal(site.els.toggle.hidden, true, "Play button hidden before pairing");
  assert.equal(site.els.switchWrap.hidden, true, "chamfered switch hidden before pairing");
  assert.equal(site.els.shortcut.hidden, true, "shortcut hidden before pairing");
  assert.equal(site.els.stageLabel.textContent, "02 / DEVICE PAIRING");
  assert.equal(site.els.hero.textContent, "PAIR DEVICE");
  assert.equal(site.els.presenceLabel.textContent, "OFFLINE");
  assert.equal(site.els.presenceDot.className, "presence-dot");
  assert.equal(site.doc.body.dataset.mode, "pair");
  assert.equal(site.els.forget.hidden, true);

  // Code entry uppercases, resolves ambiguous characters and inserts the dash.
  site.els.code.value = "k7m2o9i4x";
  site.els.code.fire("input");
  assert.equal(site.els.code.value, "K7M2-0914", "code input formatting and 8-character cap");

  // Pair claim 429 keeps the stored tokens (none here) and shows the rate message.
  site.setFetch(async () => ({ ok: false, status: 429, json: async () => ({ reason: "rate_limited" }) }));
  site.els.code.value = "00000000";
  site.els.pairForm.fire("submit", { preventDefault() {} });
  await waitFor(() => site.els.status.textContent === "Too many attempts, try again later", "pair claim 429 row");
  assert.equal(site.els.pairError.hidden, false);
  assert.match(site.els.pairError.textContent, /Wait 15 minutes before trying a new code/, "clearer rate-limit guidance");
  site.setFetch(relayFetch);

  // Pair with a lowercase, hyphenated code to exercise normalization.
  site.els.code.value = `${code.slice(0, 4).toLowerCase()}-${code.slice(4).toLowerCase()}`;
  site.els.pairForm.fire("submit", { preventDefault() {} });
  await waitFor(() => site.els.pairForm.hidden, "pair form hidden after claim");
  assert.equal(site.els.toggle.hidden, false, "Play button shown after pairing");
  assert.equal(site.els.switchWrap.hidden, false, "chamfered switch shown after pairing");
  assert.equal(site.els.shortcut.hidden, false, "shortcut shown after pairing");
  assert.equal(site.els.stageLabel.textContent, "02 / AUDIO ACTUATOR");
  assert.equal(site.els.hero.textContent, "CONTROL ROOM");
  assert.equal(site.doc.body.dataset.mode, "play");
  assert.equal(site.els.forget.hidden, false);
  const siteSocket = await waitFor(
    () => site.sockets.find((s) => s.outbox.some((m) => m.type === "auth")),
    "website auth frame",
  );
  await waitFor(() => siteSocket.outbox.some((m) => m.type === "active"), "website active frame after auth_ok");
  await waitFor(() => site.els.status.textContent === "No media playing", "online/none row");
  await waitFor(() => site.els.presenceLabel.textContent === "PHONE ONLINE", "online presence readout");
  assert.equal(site.els.presenceDot.className, "presence-dot online");
  assertRow(site, "No media playing", "Play", true);

  // Returning to a visible tab gives keyboard users immediate control.
  site.els.toggle.blur();
  site.doc.visibilityState = "visible";
  site.doc.fire("visibilitychange");
  assert.equal(site.els.toggle.focused, true, "toggle focused on visible tab");

  // Online playing/paused rows come from real phone state messages.
  phone.ws.send(JSON.stringify({ v: 1, type: "state", status: "playing" }));
  await waitFor(() => site.els.toggle.textContent === "Pause", "playing label");
  assertRow(site, "Phone online", "Pause", true);
  assert.equal(site.els.presenceLabel.textContent, "PHONE PLAYING");
  assert.equal(site.els.presenceDot.className, "presence-dot active");
  assert.equal(site.els.toggle.dataset.state, "pause");
  assert.equal(site.els.switchWrap.dataset.active, "true");
  assert.equal(site.els.signalBar.hidden, false);
  assert.equal(site.doc.body.dataset.mode, "pause");
  phone.ws.send(JSON.stringify({ v: 1, type: "state", status: "paused" }));
  await waitFor(() => site.els.toggle.textContent === "Play", "paused label");
  assertRow(site, "Phone online", "Play", true);
  assert.equal(site.els.presenceDot.className, "presence-dot online");
  assert.equal(site.els.toggle.dataset.state, "play");
  assert.equal(site.doc.body.dataset.mode, "play");

  async function tap() {
    const label = site.els.toggle.textContent;
    site.els.toggle.focus();
    site.els.toggle.fire("click");
    assert.equal(site.els.status.textContent, "Sending…", "pending status after tap");
    assert.equal(site.els.toggle.disabled, true, "button disabled while pending");
    const toggle = await waitFor(
      () => siteSocket.outbox.filter((m) => m.type === "toggle").at(-1),
      "toggle frame",
    );
    assert.match(toggle.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    await waitFor(() => phone.log.find((m) => m.type === "toggle" && m.id === toggle.id), "relay forwarded toggle");
    return { id: toggle.id, label };
  }

  function ack(id, result, status) {
    phone.ws.send(JSON.stringify({ v: 1, type: "ack", id, result, ...(status ? { status } : {}) }));
  }

  let sent = await tap();
  ack(sent.id, "played", "playing");
  await waitFor(() => site.els.toggle.textContent === "Pause", "played ack label");
  assertRow(site, "Phone online", "Pause", true);
  assert.equal(site.els.toggle.focused, true, "toggle refocused after ack for repeated Space presses");

  sent = await tap();
  ack(sent.id, "key_sent");
  await waitFor(() => site.els.status.textContent === "Phone online", "key_sent row");
  assertRow(site, "Phone online", sent.label, true);

  sent = await tap();
  ack(sent.id, "no_session");
  await waitFor(() => site.els.status.textContent === "No media playing", "no_session row");
  assertRow(site, "No media playing", "Play", true);

  sent = await tap();
  ack(sent.id, "error");
  await waitFor(() => site.els.status.textContent === "Couldn't control phone", "ack error row");
  assertRow(site, "Couldn't control phone", "Play", true);

  sent = await tap();
  ack(sent.id, "phone_offline");
  await waitFor(() => site.els.status.textContent === "Phone offline", "ack phone_offline row");
  assertRow(site, "Phone offline", "Play", false);
  siteSocket.receive({ v: 1, type: "presence", online: true });
  assertRow(site, "No media playing", "Play", true);

  // No ack within 3 s re-enables the button with the timeout message.
  await tap();
  await waitFor(() => site.els.status.textContent === "Phone didn't respond", "ack timeout row", 5000);
  assertRow(site, "Phone didn't respond", "Play", true);
  phone.ws.send(JSON.stringify({ v: 1, type: "state", status: "playing" }));
  await waitFor(() => site.els.status.textContent === "Phone online", "state clears notice");
  assertRow(site, "Phone online", "Pause", true);

  // Presence off disables the button and clears the live label.
  phone.ws.close();
  await waitFor(() => site.els.status.textContent === "Phone offline", "presence offline row");
  assertRow(site, "Phone offline", "Play", false);

  // A visible tab keeps the focus request until the button becomes usable.
  site.els.toggle.blur();
  site.doc.fire("visibilitychange");
  assert.equal(site.els.toggle.focused, false, "disabled button is not focused yet");
  siteSocket.receive({ v: 1, type: "presence", online: true });
  assert.equal(site.els.toggle.focused, true, "toggle focused when re-enabled");

  // visibilitychange must reconnect immediately, not wait for backoff.
  siteSocket.close();
  await waitFor(() => siteSocket.readyState === FakeWebSocket.CLOSED, "website socket closed");
  site.doc.visibilityState = "visible";
  site.doc.fire("visibilitychange");
  const replacement = await waitFor(() => site.sockets.find((s) => s !== siteSocket), "visibilitychange reconnect", 1000);
  await waitFor(() => replacement.outbox.some((m) => m.type === "auth"), "reconnect auth frame");

  return site;
}

function checkAuthErrorRows(stored) {
  const noTimers = { setTimeout: () => 0, clearTimeout: () => {} };
  const connecting = createWebsite({ stored, WebSocketClass: StubWebSocket, timers: noTimers });
  assertRow(connecting, "Connecting…", "Play", false);

  for (const [reason, status] of [
    ["rate_limited", "Try again shortly"],
    ["timeout", "Try again shortly"],
    ["bad_token", "Not paired"],
    ["unknown_device", "Not paired"],
  ]) {
    const site = createWebsite({ stored, WebSocketClass: StubWebSocket, timers: noTimers });
    site.sockets[0].receive({ v: 1, type: "auth_error", reason });
    assertRow(site, status, "Play", false);
    if (reason === "bad_token" || reason === "unknown_device") {
      assert.equal(site.els.pairForm.hidden, false);
      assert.equal(site.els.toggle.hidden, true, "Play button hidden after token rejection");
      assert.equal(site.storage.has("media-bridge"), false);
    } else {
      assert.equal(site.els.pairForm.hidden, true);
      assert.equal(site.els.toggle.hidden, false, "Play button kept for retryable auth errors");
      assert.equal(site.storage.has("media-bridge"), true);
    }
  }
}

async function checkCapacityRow(stored) {
  const noTimers = { setTimeout: () => 0, clearTimeout: () => {} };
  const site = createWebsite({ stored, WebSocketClass: StubWebSocket, timers: noTimers });
  site.setFetch(async () => ({ ok: false, status: 503, json: async () => ({ reason: "capacity_unavailable" }) }));
  site.sockets[0]._emit("error", {});
  await waitFor(() => site.els.status.textContent === "Relay busy, try again shortly", "capacity row");
  assertRow(site, "Relay busy, try again shortly", "Play", false);
}

async function run() {
  await checkAssets();
  const phone = await registerPhone();
  let site;
  try {
    const code = await getCode(phone);
    site = await checkStatusRows(phone, code);
    const stored = JSON.parse(site.storage.get("media-bridge"));
    checkAuthErrorRows(stored);
    await checkCapacityRow(stored);
  } finally {
    phone.ws.close();
    for (const ws of site?.sockets ?? []) {
      try {
        ws.close();
      } catch {
        // Already closed.
      }
    }
  }
  console.log("website checks passed: assets + 15 status-table rows + toggle flow + keyboard focus + visibilitychange reconnect");
}

try {
  await run();
  process.exit(0);
} catch (error) {
  console.error(error);
  process.exit(1);
}
