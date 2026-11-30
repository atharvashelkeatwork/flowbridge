// Phase 3 Android contract checks (spec §7 and Phase 3 acceptance).
//
//   ./gradlew assembleDebug                         (from android/)
//   RELAY_URL=https://<worker>.<subdomain>.workers.dev \
//     REGISTRATION_KEY=<key> node test/android-contract.mjs
//
// Verifies the built APK and UI/network wiring statically, then drives the
// exact revoke_web / rotate / reconnect frames against the deployed relay.
// Nothing here logs tokens, codes or the registration key.

import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import WebSocket from "ws";

const BASE = process.env.RELAY_URL ?? "https://media-bridge-relay.atharvashelkeatwork.workers.dev";
const WS_BASE = BASE.replace(/^http/, "ws");
const REGISTRATION_KEY = process.env.REGISTRATION_KEY;
if (!REGISTRATION_KEY) throw new Error("REGISTRATION_KEY env var is required");

const android = new URL("../../android/app/src/main/", import.meta.url);
const readSource = (path) => readFileSync(new URL(path, android), "utf8");
const mainActivity = readSource("java/com/example/mediabridge/MainActivity.kt");
const relayClient = readSource("java/com/example/mediabridge/RelayClient.kt");
const service = readSource("java/com/example/mediabridge/MediaBridgeService.kt");
const manifest = readSource("AndroidManifest.xml");
const credentials = readSource("java/com/example/mediabridge/Credentials.kt");
const layout = readSource("res/layout/activity_main.xml");
const styles = readSource("res/values/styles.xml");
const colors = readSource("res/values/colors.xml");
const nightColors = readSource("res/values-night/colors.xml");

function checkAndroidSource() {
  const apk = new URL("../../android/app/build/outputs/apk/debug/app-debug.apk", import.meta.url);
  assert.ok(existsSync(apk), "app-debug.apk exists (./gradlew assembleDebug)");

  assert.match(mainActivity, /onPairCode\(code: String, expiresInSec: Int\)/);
  assert.match(mainActivity, /expiresInSec\s*\*\s*1000L/, "countdown derives from expiresInSec");
  assert.match(mainActivity, /code\.chunked\(4\)/, "code displayed as K7M2-Q9X4");
  assert.match(mainActivity, /codeView\.text\s*=\s*"Expired"/);
  assert.match(mainActivity, /sendRevokeWeb\(\)/, "Revoke web sessions button");
  assert.match(mainActivity, /sendRotate\(/, "Reset pairing button");
  assert.match(mainActivity, /Credentials\.exists\(\)/, "setup checklist");

  assert.match(mainActivity, /notificationPermissionButton\.visibility = if \(notifications\) View\.GONE else View\.VISIBLE/, "granted permission button hidden");
  assert.match(mainActivity, /pairingSection\.visibility = if \(notifications && access && battery\) View\.VISIBLE else View\.GONE/, "pairing gated on setup");
  assert.match(mainActivity, /fun onPairClaimed\(\)/, "pair claimed callback");
  assert.match(mainActivity, /Browser paired successfully/, "pair claimed UI");
  assert.match(layout, /android:id="@\+id\/pairingSection"/, "pairing section id");
  assert.match(styles, /@drawable\/section_card/, "console-style section cards");
  assert.match(layout, /@drawable\/top_accent/, "console-style top accent");
  assert.match(styles, /name="SectionCard"/, "section card style");
  assert.match(colors, /#08080A/, "BLACKPRINT obsidian");
  assert.match(colors, /#FF4F00/, "BLACKPRINT accent");
  assert.match(layout, /style="@style\/SectionLabel"/, "section labels");
  assert.match(layout, /style="@style\/PrimaryButton"/, "large minimum-height buttons");
  assert.match(styles, /15sp/, "readable checklist text");
  assert.match(layout, /@drawable\/code_background/, "pairing code panel");
  assert.match(styles, /56dp/, "56dp button height");
  assert.match(styles, /@drawable\/button_outline/, "console-style button contrast");
  assert.match(colors, /<color name="code_background">/, "light-mode code panel color");
  assert.match(nightColors, /<color name="code_background">/, "dark-mode code panel color");
  assert.match(colors, /<color name="panel">/, "light-mode card color");
  assert.match(nightColors, /<color name="panel">/, "dark-mode card color");

  assert.match(credentials, /Cipher\.getInstance\("AES\/GCM\/NoPadding"\)/, "valid AES-GCM transformation");
  assert.doesNotMatch(credentials, /AES\/\$\{KeyProperties\.KEY_ALGORITHM_AES\}/, "no double-AES transformation");
  assert.match(credentials, /setRandomizedEncryptionRequired\(false\)/, "Keystore key accepts explicit GCM IV");

  assert.match(relayClient, /pingInterval\(intervalMs\.milliseconds\)/, "dynamic ping interval");
  assert.match(relayClient, /startHeartbeat\(10_000L\)/, "phone starts in active ladder mode");
  assert.match(relayClient, /"config" ->/, "relay config updates heartbeat");
  assert.match(relayClient, /fun sendActivity\(\) = send\("active"\)/, "phone reports foreground activity");
  assert.match(relayClient, /send\("hb"\)/, "adaptive heartbeat");
  assert.match(relayClient, /backoffMs\s*=\s*minOf\(backoffMs\s*\*\s*2,\s*60_000L\)/);
  assert.match(relayClient, /code == 4409/, "replacement phone waits before reconnecting");
  assert.match(relayClient, /preferPending/, "lost rotate_ok recovery");

  assert.match(service, /IDLE_TIMEOUT_MS = 30L \* 60 \* 1000/, "30-minute idle timer");
  assert.match(service, /observer\.currentStatus\(\) == "playing"/, "never auto-stop while playing");
  assert.match(service, /addAction\(.*"Resume"/, "idle notification has Resume");
  assert.match(service, /ACTION_RESUME/, "Resume restarts the service");
  assert.match(service, /registerNetworkCallback\(/);
  assert.match(service, /onAvailable\(network: Network\) = relay\.reconnectNow\(\)/);
  assert.match(service, /onLost\(network: Network\) = relay\.reconnectNow\(\)/);
  assert.match(service, /onLinkPropertiesChanged/, "network changes trigger reconnect");
  assert.match(service, /FOREGROUND_SERVICE_TYPE_SPECIAL_USE/);

  assert.match(manifest, /android:allowBackup="false"/);
  assert.match(manifest, /BIND_NOTIFICATION_LISTENER_SERVICE/);
  assert.match(manifest, /foregroundServiceType="specialUse"/);
  assert.match(manifest, /android:icon="@mipmap\/ic_launcher"/, "adaptive launcher icon");
  assert.match(readSource("res/values/strings.xml"), /FlowBridge/, "app display name");
  assert.match(readSource("res/drawable/ic_launcher_foreground.xml"), /#FF4F00/, "FlowBridge mark");
}

function openSocket(role, deviceId) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}/ws?role=${role}&deviceId=${deviceId}`);
    const state = { ws, log: [], seen: 0, closeCode: undefined };
    ws.on("message", (data) => {
      try {
        state.log.push(JSON.parse(data.toString()));
      } catch {
        // Ignore non-JSON frames.
      }
    });
    ws.on("close", (code) => {
      state.closeCode = code;
    });
    ws.once("open", () => resolve(state));
    ws.once("error", reject);
  });
}

function send(state, payload) {
  state.ws.send(JSON.stringify({ v: 1, ...payload }));
}

async function waitFor(state, predicate, label, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (let i = state.seen; i < state.log.length; i++) {
      if (predicate(state.log[i])) {
        state.seen = i + 1;
        return state.log[i];
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function expectClose(state, expected, label) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (state.closeCode !== undefined) {
      assert.equal(state.closeCode, expected, `${label} close code`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${label} close`);
}

async function registerPhone() {
  const deviceId = randomUUID();
  const token = randomBytes(32).toString("base64url");
  const state = await openSocket("phone", deviceId);
  send(state, { type: "auth", token, registrationKey: REGISTRATION_KEY });
  const auth = await waitFor(state, (m) => m.type === "auth_ok", "phone auth_ok");
  assert.equal(auth.role, "phone");
  return { deviceId, token, state };
}

async function requestCode(phone) {
  send(phone.state, { type: "pair:start" });
  const msg = await waitFor(phone.state, (m) => m.type === "pair:code", "pair:code");
  assert.equal(msg.expiresInSec, 300, "countdown source value");
  return msg.code;
}

async function pairBrowser(phone, token = phone.token) {
  const code = await requestCode(phone);
  const response = await fetch(`${BASE}/api/pair/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });
  assert.equal(response.status, 200, "pair claim");
  await waitFor(phone.state, (m) => m.type === "pair:claimed", "phone sees pair:claimed");
  const { webToken } = await response.json();
  const web = await openSocket("web", phone.deviceId);
  send(web, { type: "auth", token: webToken });
  await waitFor(web, (m) => m.type === "auth_ok", "web auth_ok");
  await waitFor(web, (m) => m.type === "presence" && m.online === true, "web presence online");
  await waitFor(phone.state, (m) => m.type === "config" && m.mode === "active", "active config after web auth");
  return { web, webToken };
}

async function checkRelayActions() {
  const phone = await registerPhone();
  let browser = await pairBrowser(phone);

  // "Revoke web sessions": relay acknowledges and invalidates the web token.
  send(phone.state, { type: "revoke_web" });
  await waitFor(phone.state, (m) => m.type === "revoke_web_ok", "revoke_web_ok");
  await expectClose(browser.web, 4401, "revoked web socket");
  const stale = await openSocket("web", phone.deviceId);
  send(stale, { type: "auth", token: browser.webToken });
  await waitFor(stale, (m) => m.type === "auth_error" && m.reason === "bad_token", "revoked token rejected");
  await expectClose(stale, 4401, "revoked token socket");
  stale.ws.close();

  // "Reset pairing": rotate the phone token, invalidate the old one and all web sessions.
  browser = await pairBrowser(phone);
  const newToken = randomBytes(32).toString("base64url");
  send(phone.state, { type: "rotate", newToken });
  await waitFor(phone.state, (m) => m.type === "rotate_ok", "rotate_ok");
  await expectClose(browser.web, 4401, "rotated web socket");

  const oldPhone = await openSocket("phone", phone.deviceId);
  send(oldPhone, { type: "auth", token: phone.token });
  await waitFor(oldPhone, (m) => m.type === "auth_error" && m.reason === "bad_token", "old phone token rejected");
  await expectClose(oldPhone, 4401, "old phone socket");
  oldPhone.ws.close();

  phone.token = newToken;
  phone.state.ws.close();
  const replacement = await openSocket("phone", phone.deviceId);
  send(replacement, { type: "auth", token: newToken });
  await waitFor(replacement, (m) => m.type === "auth_ok", "new phone token accepted");

  // Network-change reconnect: drop the socket and reconnect immediately with the same token.
  browser = await pairBrowser({ deviceId: phone.deviceId, state: replacement, token: newToken });
  replacement.ws.close();
  await waitFor(browser.web, (m) => m.type === "presence" && m.online === false, "presence offline on drop");
  const reconnected = await openSocket("phone", phone.deviceId);
  send(reconnected, { type: "auth", token: newToken });
  await waitFor(reconnected, (m) => m.type === "auth_ok", "reconnect auth_ok");
  await waitFor(browser.web, (m) => m.type === "presence" && m.online === true, "presence online after reconnect");

  reconnected.ws.close();
  browser.web.ws.close();
}

async function run() {
  checkAndroidSource();
  await checkRelayActions();
  console.log("android contract checks passed: APK + UI wiring + revoke/rotate/reconnect against deployed relay");
}

try {
  await run();
  process.exit(0);
} catch (error) {
  console.error(error);
  process.exit(1);
}
