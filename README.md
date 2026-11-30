# Media Bridge

Control Android phone media playback (Play/Pause) from a browser button over a Cloudflare Worker relay.

The system has three parts:

- **Android app** (`android/`): foreground service + notification listener/media session control. Generates pairing codes, connects to relay, executes toggle commands, reports playback state.
- **Relay** (`relay/`): Cloudflare Worker + Durable Objects. Authenticates phone/web sockets, stores web sessions, routes toggle/ack/state/presence, enforces pairing rate limits.
- **Website** (`relay/public/`): single-button UI. Pairs by code, sends toggle, shows presence/playback state, reconnects on visibility/network changes.

## Current Status

- **Latest pushed commits:** through `f93e14a Refine pairing keyboard flow and console-style UI`.
- **Deployed Worker (rolled back, known good):** `055415c9-a404-482d-af63-620dcb5ef286` at `https://media-bridge-relay.atharvashelkeatwork.workers.dev`.
- **Deployment blocker:** Durable Objects free-tier quota exceeded; `/ws` returns 500 until daily reset. Daily reset is **00:00 UTC = 05:30 IST (Mumbai)**. As of 2026-11-29 19:16 IST, next reset is **2026-11-30 05:30 IST**.
- **Local WIP stash:** `wip-phase5-theme` contains uncommitted Phase 4 fix + Phase 5 draft work (adaptive timing, pair-claimed signal, BLACKPRINT theme, test updates). Inspect with `git stash show -p stash@{0}` before applying.

## Repository Layout

```text
android/                  Android app (Kotlin, Gradle)
  app/src/main/java/...   Service, relay client, media observer, UI
  app/src/main/res/...    Layouts, drawables, colors, styles
relay/                    Cloudflare Worker + static website
  public/                 index.html, app.js, style.css
  src/                    Worker entry, Room DO, Directory DO, protocol
  test/                   website and android-contract harnesses
plan/                     Authoritative implementation plan
VERSIONS.md               Pinned versions and verification notes
AGENTS.md                 Hard project rules
```

## Security / Secrets

- **Never commit or log** tokens, pairing codes, registration keys, or debug APKs containing embedded keys.
- Secrets live in Worker secret `REGISTRATION_KEY`, gitignored `relay/.dev.vars`, and gitignored `android/local.properties`.
- Debug APK embeds registration key; do not publish/share.
- All traffic is HTTPS/WSS only.

## Prerequisites

Pinned versions are recorded in `VERSIONS.md`. Key tools:

- Node 26.13.1 + npm
- Wrangler 4.168.0
- JDK 21 (OpenJDK 21.x)
- Android SDK command-line tools / platform-tools / build-tools as pinned
- Gradle 9.6.0 via wrapper

## Local Setup

### Relay

```bash
cd relay
source ~/.nvm/nvm.sh && nvm use 26.13.1
npm ci
```

Create `relay/.dev.vars` (gitignored):

```text
REGISTRATION_KEY=<your-registration-key>
```

Run locally:

```bash
npm run dev
# or: npx wrangler dev --local --ip 127.0.0.1 --port 8787
```

### Android

Create `android/local.properties` (gitignored) with SDK path and keys as required by the project:

```properties
sdk.dir=/home/atharva/Android/Sdk
RELAY_URL=wss://media-bridge-relay.atharvashelkeatwork.workers.dev/ws
REGISTRATION_KEY=<same-registration-key>
```

Build debug APK:

```bash
cd android
./gradlew assembleDebug
```

APK output: `android/app/build/outputs/apk/debug/app-debug.apk`.

## Deploy

```bash
cd relay
source ~/.nvm/nvm.sh && nvm use 26.13.1
npx wrangler secret put REGISTRATION_KEY   # once/manual
npm run deploy
```

Deploy updates static assets and worker code. Durable Object migrations are defined in `wrangler.toml`; do not rename/remove DO classes casually.

## Tests

### Relay typecheck

```bash
cd relay
source ~/.nvm/nvm.sh && nvm use 26.13.1
npm run typecheck
```

### Website harness

Runs against `RELAY_URL` and needs `REGISTRATION_KEY` in env. Can target local or deployed worker.

```bash
cd relay
source ~/.nvm/nvm.sh && nvm use 26.13.1
export REGISTRATION_KEY="$(node -e 'const m=require(\"fs\").readFileSync(\".dev.vars\",\"utf8\").match(/^REGISTRATION_KEY=(.*)$/m); process.stdout.write(m[1]);')"
export RELAY_URL=http://127.0.0.1:8787   # or deployed URL
npm run test:website
```

### Android contract harness

Builds/checks Android wiring and exercises deployed relay behavior.

```bash
cd relay
source ~/.nvm/nvm.sh && nvm use 26.13.1
export REGISTRATION_KEY=...
export RELAY_URL=https://media-bridge-relay.atharvashelkeatwork.workers.dev
npm run test:phone
```

### Manual device checks (Phase 4)

- Pair via typed code.
- Toggle Spotify/YouTube Music from website; Space/Enter works after tab focus.
- Pause on phone updates website within ~2s.
- Nothing playing: first toggle may send media key / show no-session behavior; second may resume depending on player.
- Airplane mode (Wi‑Fi off): expect "Phone didn't respond" then "Phone offline" after relay silence deadline.
- Wi‑Fi/cellular switch reconnects.
- Background/return browser tab recovers.

## Pairing Flow

1. Phone app registers/authenticates as `role=phone` with device token and registration key on first use.
2. Phone requests `pair:start`; Room asks Directory for one-time 5-minute code.
3. User enters code on website; website calls `/api/pair/claim`.
4. Directory validates format/rate limits/code expiry/use; on success mints web session through Room.
5. Website stores `deviceId + webToken` in localStorage, connects websocket as `role=web`, authenticates.
6. Phone receives `pair:claimed` (WIP/Phase 5 item) and clears countdown.

Rate limits are intentional and unchanged:

- 10 claim attempts / 5 minutes / IP.
- 15-minute lockout after 5 consecutive failed claims.
- 100 failed claims/hour global cap.

## Known Issues / Backlog

### Deployment blocker

- **DO free-tier quota exceeded** causes `/ws` 500. Reset: **00:00 UTC daily = 05:30 IST**. Next reset from current context: **2026-11-30 05:30 IST**.
- Do not redeploy experimental builds while diagnosing; rollback to known-good version if needed.

### WIP stash (`wip-phase5-theme`)

Not deployed/committed. Contains:

- Website presence-offline clears pending toggle (Phase 4 airplane-mode bug fix).
- `pair:claimed` message to clear phone countdown after successful claim.
- Adaptive heartbeat/silence ladder (approved plan amendment): active 10s/30s, recent 30s/75s for 2h, idle 120s/240s after 2h; web `active` signal; relay `config` message.
- BLACKPRINT visual theme across website and Android app.
- Updated tests and plan amendments.

Before using stash:

```bash
git stash show --stat stash@{0}
git stash pop
```

Then re-run typecheck, local tests, Android build, deploy after quota reset, and real-device Phase 4/5 verification.

### Phase 4 status

Most real-device checks passed (pairing, toggle, status sync, reconnect, tab return). Airplane-mode Wi‑Fi-off presence behavior needs re-verification after fix deployment.

## Troubleshooting

- **`/ws` returns 500 on deployed worker:** check `wrangler tail`; if DO quota exceeded, wait for 00:00 UTC reset or upgrade plan.
- **`wrangler deploy` auth fails:** run `npx wrangler whoami` / login again.
- **Website says "Too many attempts":** wait 15 minutes; do not bypass limits.
- **Phone shows connecting but no web control:** verify notification access, battery optimization exemption, network, and relay URL/registration key.
- **Wireless ADB drops:** re-enable wireless debugging; do not share pairing code; share only connection IP:port.
- **Debug APK install issues:** uninstall old package if signature/conflict; reinstall with `adb install -r`.

## Development Rules

Follow `AGENTS.md` and `plan/phone-media-control-plan-vFinal.md`. Key rules:

- Build in phase order; phase acceptance tests + commit before next phase.
- Stop/report after Phase 1 and Phase 4.
- No out-of-scope features/dependencies.
- No mutable DO instance state; use SQLite storage + socket attachments.
- Pin exact versions; record in `VERSIONS.md`.
- HTTPS/WSS only.
