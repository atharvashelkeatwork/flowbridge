"use strict";

// Website state machine (spec §9). The pair box is the only control until a
// browser token exists; then it is replaced by one button + one status line.
const els = {
  toggle: document.getElementById("toggle"),
  status: document.getElementById("status"),
  pairForm: document.getElementById("pair-form"),
  code: document.getElementById("code"),
  pairError: document.getElementById("pair-error"),
  forget: document.getElementById("forget"),
  presenceDot: document.getElementById("presenceDot"),
  presenceLabel: document.getElementById("presenceLabel"),
  stageLabel: document.getElementById("stageLabel"),
  hero: document.getElementById("hero"),
  switchWrap: document.getElementById("switchWrap"),
  signalBar: document.getElementById("signalBar"),
  shortcut: document.getElementById("shortcut"),
};

const STORAGE_KEY = "media-bridge";
const ACK_TIMEOUT_MS = 3000;
const MAX_BACKOFF_MS = 30000;

let deviceId = null;
let webToken = null;
let socket = null;
let connecting = false;
let backoff = 1000;
let reconnectTimer = null;
let presence = false; // never trust state until presence is true
let playback = "none";
let pending = null; // { id, timer }
let notice = null; // short-lived status text, e.g. "Phone didn't respond"
let authIssue = null; // "rate_limited" | "timeout"
let capacityIssue = false; // relay free-tier capacity exhausted
let capacityCheckAt = 0;
let focusOnReady = false; // keyboard users can take control immediately

function readStored() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (typeof parsed.deviceId === "string" && typeof parsed.webToken === "string") return parsed;
  } catch (_) {
    // Storage unavailable or corrupt: behave as unpaired.
  }
  return null;
}

function storeTokens(nextDeviceId, nextWebToken) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ deviceId: nextDeviceId, webToken: nextWebToken }));
  } catch (_) {
    // Keep working in memory for this tab.
  }
  deviceId = nextDeviceId;
  webToken = nextWebToken;
}

function clearTokens() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch (_) {
    // Nothing to do.
  }
  deviceId = null;
  webToken = null;
  presence = false;
  playback = "none";
  authIssue = null;
  capacityIssue = false;
}

function normalizeCode(raw) {
  return raw.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
}

function render() {
  const paired = Boolean(deviceId && webToken);
  const active = presence && playback === "playing";

  els.pairForm.hidden = paired;
  els.toggle.hidden = !paired;
  els.switchWrap.hidden = !paired;
  els.shortcut.hidden = !paired;
  els.forget.hidden = !paired;

  els.stageLabel.textContent = paired ? "02 / AUDIO ACTUATOR" : "02 / DEVICE PAIRING";
  els.hero.textContent = paired ? "CONTROL ROOM" : "PAIR DEVICE";
  els.presenceLabel.textContent = active ? "PHONE PLAYING" : presence ? "PHONE ONLINE" : "OFFLINE";
  els.presenceDot.className = `presence-dot${active ? " active" : presence ? " online" : ""}`;
  els.toggle.dataset.state = playback === "playing" ? "pause" : "play";
  els.switchWrap.dataset.active = active || Boolean(pending) ? "true" : "false";
  els.signalBar.hidden = !paired || !(active || Boolean(pending));
  if (document.body?.dataset) {
    document.body.dataset.mode = !paired ? "pair" : playback === "playing" ? "pause" : "play";
  }

  let label = "Play";
  let text = "Not paired";
  let enabled = false;

  if (capacityIssue) {
    text = "Relay busy, try again shortly";
  } else if (!paired) {
    text = authIssue === "rate_limited" ? "Too many attempts, try again later" : "Not paired";
  } else if (authIssue === "rate_limited" || authIssue === "timeout") {
    text = "Try again shortly";
  } else if (connecting || socket === null || socket.readyState === WebSocket.CONNECTING) {
    text = "Connecting…";
  } else if (!presence) {
    text = "Phone offline";
  } else if (pending) {
    text = "Sending…";
  } else if (notice) {
    text = notice;
    label = playback === "playing" ? "Pause" : "Play";
    enabled = true;
  } else if (playback === "none") {
    text = "No media playing";
  } else {
    text = "Phone online";
    label = playback === "playing" ? "Pause" : "Play";
    enabled = true;
  }

  // "No media playing" is online and actionable: user can try to resume.
  if (paired && presence && !pending && !notice && !authIssue && playback === "none") enabled = true;

  els.toggle.textContent = label;
  els.toggle.disabled = !enabled;
  els.status.textContent = text;

  if (focusOnReady && !els.toggle.disabled) {
    els.toggle.focus();
    focusOnReady = false;
  }
}

function focusToggle() {
  focusOnReady = false;
  if (document.visibilityState !== "visible") return;
  if (!deviceId || !webToken || !els.pairForm.hidden) return;
  if (els.toggle.disabled) {
    focusOnReady = true;
    return;
  }
  els.toggle.focus();
}

function setNotice(text) {
  notice = text;
  render();
}

function clearNotice() {
  if (notice === null) return;
  notice = null;
  render();
}

async function checkCapacity() {
  const now = Date.now();
  if (now - capacityCheckAt < 30_000) return;
  capacityCheckAt = now;
  try {
    const response = await fetch("/api/health", { cache: "no-store" });
    const body = await response.json().catch(() => ({}));
    if (!response.ok && body.reason === "capacity_unavailable") {
      capacityIssue = true;
    } else if (response.ok && capacityIssue) {
      capacityIssue = false;
    }
    render();
  } catch (_) {
    // Offline is a different state; keep any existing capacity message.
  }
}

function scheduleReconnect(reset) {
  if (reset) backoff = 1000;
  if (reconnectTimer !== null) return;
  const delay = Math.min(backoff, MAX_BACKOFF_MS) + Math.floor(Math.random() * 400);
  backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

function connect() {
  if (!deviceId || !webToken) return;
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  connecting = true;
  presence = false; // never carry live status across a reconnect
  render();

  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  const url = `${scheme}//${location.host}/ws?role=web&deviceId=${encodeURIComponent(deviceId)}`;
  let ws;
  try {
    ws = new WebSocket(url);
  } catch (_) {
    connecting = false;
    scheduleReconnect(false);
    render();
    return;
  }
  socket = ws;

  ws.addEventListener("open", () => {
    if (socket !== ws) return;
    connecting = false;
    ws.send(JSON.stringify({ v: 1, type: "auth", token: webToken }));
  });

  ws.addEventListener("message", (event) => {
    if (socket !== ws) return;
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch (_) {
      return;
    }
    handleMessage(msg);
  });

  ws.addEventListener("close", () => {
    if (socket !== ws) return;
    socket = null;
    connecting = false;
    presence = false;
    if (pending) {
      clearTimeout(pending.timer);
      pending = null;
    }
    scheduleReconnect(false);
    render();
  });

  ws.addEventListener("error", () => {
    checkCapacity();
    ws.close();
  });
}

function handleMessage(msg) {
  if (!msg || msg.v !== 1 || typeof msg.type !== "string") return;

  switch (msg.type) {
    case "auth_ok":
      authIssue = null;
      capacityIssue = false;
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ v: 1, type: "active" }));
      }
      render();
      return;
    case "auth_error":
      if (msg.reason === "bad_token" || msg.reason === "unknown_device") {
        clearTokens();
        scheduleReconnect(true);
        if (socket) socket.close();
        setNotice(null);
        render();
      } else {
        authIssue = msg.reason === "rate_limited" ? "rate_limited" : "timeout";
        if (socket) socket.close();
        scheduleReconnect(false);
        render();
      }
      return;
    case "presence":
      presence = msg.online === true;
      if (!presence) {
        playback = "none";
        if (pending) {
          clearTimeout(pending.timer);
          pending = null;
        }
      }
      clearNotice();
      render();
      return;
    case "state":
      // Ignore cached or late state while offline so the label never lies.
      if (presence && (msg.status === "playing" || msg.status === "paused" || msg.status === "none")) {
        playback = msg.status;
        clearNotice();
        render();
      }
      return;
    case "ack":
      if (!pending || pending.id !== msg.id) return;
      clearTimeout(pending.timer);
      pending = null;
      if (msg.result === "phone_offline") {
        presence = false;
        playback = "none";
        setNotice(null);
      } else if (msg.result === "no_session") {
        playback = "none";
        setNotice(null);
      } else if (msg.result === "error") {
        setNotice("Couldn't control phone");
      } else if (msg.result === "played" || msg.result === "paused") {
        if (msg.status) playback = msg.status;
        setNotice(null);
      } else {
        // key_sent: keep "Phone online"; wait for the next state.
        setNotice(null);
      }
      render();
      return;
    case "error":
      setNotice("Couldn't control phone");
      return;
  }
}

function tap() {
  if (!socket || socket.readyState !== WebSocket.OPEN || !presence || pending || authIssue) return;
  const id = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
  socket.send(JSON.stringify({ v: 1, type: "toggle", id }));
  pending = {
    id,
    timer: setTimeout(() => {
      pending = null;
      setNotice("Phone didn't respond");
    }, ACK_TIMEOUT_MS),
  };
  if (document.visibilityState === "visible") focusOnReady = true;
  render();
}

async function claimCode(raw) {
  const code = normalizeCode(raw);
  els.pairError.hidden = true;
  try {
    const response = await fetch("/api/pair/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    });
    const body = await response.json().catch(() => ({}));
    if (response.ok && body.deviceId && body.webToken) {
      storeTokens(body.deviceId, body.webToken);
      els.code.value = "";
      authIssue = null;
      scheduleReconnect(true);
      connect();
      focusToggle();
      render();
      return;
    }
    const messages = {
      bad_format: "Enter the 8-character code",
      invalid_or_expired: "Code invalid or expired",
      phone_offline: "Phone is offline",
      rate_limited: "Too many attempts. Wait 15 minutes before trying a new code.",
      capacity_unavailable: "Relay busy, try again in a few minutes",
    };
    if (body.reason === "rate_limited") authIssue = "rate_limited";
    if (body.reason === "capacity_unavailable") capacityIssue = true;
    els.pairError.textContent = messages[body.reason] || "Couldn't pair";
    els.pairError.hidden = false;
    render();
  } catch (_) {
    els.pairError.textContent = "Couldn't reach the relay";
    els.pairError.hidden = false;
  }
}

function forgetPhone() {
  if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ v: 1, type: "logout" }));
  if (socket) socket.close();
  socket = null;
  clearTokens();
  setNotice(null);
  scheduleReconnect(true);
  render();
}

function formatCodeInput() {
  const cleaned = els.code.value
    .toUpperCase()
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1")
    .replace(/[^0-9A-Z]/g, "")
    .slice(0, 8);
  els.code.value = cleaned.length > 4 ? `${cleaned.slice(0, 4)}-${cleaned.slice(4)}` : cleaned;
  els.pairError.hidden = true;
}

els.toggle.addEventListener("click", tap);
els.code.addEventListener("input", formatCodeInput);
els.pairForm.addEventListener("submit", (event) => {
  event.preventDefault();
  claimCode(els.code.value);
});
els.forget.addEventListener("click", forgetPhone);
function resumeConnection() {
  backoff = 1000;
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (!socket || (socket.readyState !== WebSocket.OPEN && socket.readyState !== WebSocket.CONNECTING)) connect();
  else if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ v: 1, type: "active" }));
  focusToggle();
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") resumeConnection();
});
window.addEventListener("online", resumeConnection);

const stored = readStored();
if (stored) {
  deviceId = stored.deviceId;
  webToken = stored.webToken;
}
render();
if (deviceId && webToken) {
  focusToggle();
  connect();
}
