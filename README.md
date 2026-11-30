# FlowBridge

![FlowBridge mark](assets/flowbridge-mark.svg)

Control Android phone media playback (Play/Pause) from a minimal browser button over a Cloudflare Worker relay. Designed for long audiobooks and flow-state work: the phone keeps playing unless you explicitly pause it.

The system has three parts:

- **Android app** (`android/`): foreground service + notification listener/media session control. Generates pairing codes, connects to the relay, executes toggle commands, reports playback state, and auto-stops only after 30 idle minutes when playback is paused/none.
- **Relay** (`relay/`): Cloudflare Worker + Durable Objects. Authenticates phone/web sockets, stores web sessions, routes toggle/ack/state/presence/config/pair-claimed, enforces pairing rate limits, and reports capacity failures clearly.
- **Website** (`relay/public/`): pair-first BLACKPRINT UI. A new browser shows only the pairing-code box; after a successful claim it becomes a single Play/Pause button with one status line. It sends toggle, shows presence/playback state, reconnects on visibility/network changes, and sends `active` on auth/visible tab.

## Current Status

- Product name: **FlowBridge**; GitHub repo: `flowbridge`.
- Deployed Worker: `flowbridge-relay` at `https://flowbridge-relay.atharvashelkeatwork.workers.dev`.
- Previous `media-bridge-relay` Worker remains deployed and unchanged as rollback URL.
- Deployed Phase 6 Worker version: `221c9573-d397-4e28-b2d2-aff216e10693` (BLACKPRINT UI/font asset update 2026-12-01; prior pair-first version `d8dfcdcb-a7b2-4953-ae02-03230d44f330`; initial branded deploy `bf3de0d0-b97f-401c-9797-c80779ea3f24`; Phase 5 version `95cf9c59-0118-4f48-9582-5ef3a5890ec6`).
- Source of truth: `plan/phone-media-control-plan-vFinal.md`; production operations: `plan/phone-media-control-plan-vProduction.md`.
- Pinned versions, verification evidence and deployed version IDs are in `VERSIONS.md`.

## Design System (THE BLACKPRINT)

Both the website and the Android app implement the same flat, Swiss-industrial visual language. This is a visual-only layer: protocol, Durable Object logic, rate limits, pairing flow, DOM IDs/JS hooks and Android view/state bindings are unchanged.

- **Tokens:** `#08080A` obsidian, `#111114` panel, `#26262A` hairline, `#52525B` active line, `#EAE6DF` paper, `#7A7A82` Ash Steel, `#FF4F00` signal orange. Hover tint is `rgba(255,79,0,0.08)`.
- **Type:** **Instrument Serif** for display headings and **JetBrains Mono** for all interface text. The website self-hosts WOFF2 files in `relay/public/fonts/`; Android bundles TTFs in `android/app/src/main/res/font/`. OFL licenses are included in both places.
- **Geometry:** zero rounded corners, shadows, elevation, gradients, blur or emojis. Every control uses a double-layer 45° chamfer with a 1px border. Website controls use clipped polygons; Android uses `ChamferedDrawable`.
- **Website:** full-viewport chassis with a top telemetry rail, main stage and bottom utility rail. A new browser sees the pairing box first; after a successful claim the same stage becomes the single Play/Pause actuator. Static labels stay Ash Steel; orange is limited to small presence/active indicators and stays under 3% of the viewport.
- **Android:** continuous edge-to-edge Swiss stack with system-bar/cutout insets applied to the scroll root. Pairing status and buttons are chamfered; the setup checklist uses vector icons; the footer is a compact telemetry strip. `NEW CODE`, `REVOKE WEB SESSIONS` and `RESET PAIRING` are three separate full-width buttons stacked with uniform 12dp gaps and the identical `PrimaryButton` / `ChamferedDrawable` treatment. The trailing weighted space in the scroll root keeps the footer reachable and unclipped on short screens.

## Repository Layout

```text
android/                  Android app (Kotlin, Gradle)
  app/src/main/java/...   Service, relay client, media observer, UI
  app/src/main/res/...    Layouts, drawables, colors, icon set
relay/                    Cloudflare Worker + static website
  public/                 index.html, app.js, style.css, favicon.svg
  src/                    Worker entry, Room DO, Directory DO, protocol
  test/                   website and android-contract harnesses
plan/                     Authoritative and production plans
assets/                   FlowBridge logo mark
VERSIONS.md               Pinned versions and verification notes
AGENTS.md                 Hard project rules
```

## Security / Secrets

- **Never commit or log** tokens, pairing codes, registration keys, or debug APKs containing embedded keys.
- Secrets live in Worker secret `REGISTRATION_KEY`, gitignored `relay/.dev.vars`, and gitignored `android/local.properties`.
- Debug APK embeds the registration key; do not publish/share.
- All traffic is HTTPS/WSS only.
- Worker errors such as Durable Object quota exhaustion are returned as generic `reason: "capacity_unavailable"`; raw Cloudflare diagnostics are never echoed.

## Prerequisites

Pinned versions are recorded in `VERSIONS.md`. Key tools:

- Node 26.13.1 + npm
- Wrangler 4.168.0
- JDK 21 (OpenJDK 21.x)
- Android SDK command-line tools / platform-tools / build-tools as pinned
- Gradle 9.6.0 via wrapper

## Clone

```bash
git clone git@github.com:atharvashelkeatwork/flowbridge.git
cd flowbridge
```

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
RELAY_URL=wss://flowbridge-relay.atharvashelkeatwork.workers.dev/ws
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

Deploy updates static assets and worker code. `wrangler.toml` deploys the branded `flowbridge-relay` Worker; the old `media-bridge-relay` Worker is retained only for rollback. The new Worker has fresh Durable Object state, so reinstall the APK and re-pair after cutover. Keep Cloudflare operations minimal when the service is in use: verify locally, deploy once, then run one short smoke check. Durable Object migrations are defined in `wrangler.toml`; do not rename/remove DO classes casually.

## Tests

### Relay typecheck and unit tests

```bash
cd relay
source ~/.nvm/nvm.sh && nvm use 26.13.1
npm run typecheck
npx vitest run
```

The website and Android contract harnesses also assert the BLACKPRINT visual contract: exact tokens, self-hosted/bundled fonts, chamfer geometry, muted section labels, no rounded corners/shadows, edge-to-edge insets and preserved interface IDs. Functional assertions remain in place.

### Local end-to-end and website harnesses

Start `npm run dev` in one terminal, then:

```bash
cd relay
export REGISTRATION_KEY="$(node -e 'const m=require("fs").readFileSync(".dev.vars","utf8").match(/^REGISTRATION_KEY=(.*)$/m); process.stdout.write(m[1]);')"
export RELAY_URL=http://127.0.0.1:8787
node test/e2e.mjs
npm run test:website
npm run test:phone
```

### Android build

```bash
cd android
./gradlew assembleDebug
```

### Manual device checks (Phase 4/5; repeat after Phase 6 cutover)

- Install the rebuilt APK pointing at `flowbridge-relay`, then pair via typed code; phone countdown clears on `pair:claimed`.
- Toggle Spotify/YouTube Music from website; Space/Enter works after tab focus.
- Pause on phone updates website within ~2s.
- Nothing playing: first toggle may send media key / show no-session behavior; second may resume depending on player.
- Airplane mode (Wi-Fi off): expect "Phone didn't respond" then "Phone offline" after relay silence deadline; pending toggle clears.
- Wi-Fi/cellular switch reconnects; background/return browser tab recovers.
- Toggle works with the screen locked; the service holds partial CPU/Wi-Fi locks and falls back to a media key if transport controls reject the command.
- An audiobook left `playing` is never auto-stopped. A paused/none phone auto-stops after 30 idle minutes and can Resume from the notification.

## Pairing Flow

1. Phone app registers/authenticates as `role=phone` with device token and registration key on first use.
2. Phone requests `pair:start`; Room asks Directory for one-time 5-minute code.
3. User enters code on website; website calls `/api/pair/claim`.
4. Directory validates format/rate limits/code expiry/use; on success mints web session through Room.
5. Phone receives `pair:claimed` and clears the countdown; website stores `deviceId + webToken` in localStorage and connects as `role=web`.
6. Website sends `active` on auth and visible-tab return; phone sends `active` on foreground/Resume/reconnect/pair/reset. Relay sends `config` when the heartbeat mode changes.

Rate limits are intentional and unchanged:

- 10 claim attempts / 5 minutes / IP.
- 15-minute lockout after 5 consecutive failed claims.
- 100 failed claims/hour global cap.
- 30 messages / 10 s / socket; 2 KB max frame.

## Adaptive Timing and Capacity

| Mode | Trigger | Phone heartbeat | Relay silence |
|---|---|---:|---:|
| active | authenticated/visible web socket | 10 s | 30 s |
| recent | within 2 h of last activity | 30 s | 75 s |
| idle | after 2 h without activity | 120 s | 240 s |

Free-tier planning ceiling: roughly 50k Room requests/day. The observed hard-failure point was ~57.2k requests on 2026-11-29. When capacity is exhausted, the website says "Relay busy, try again shortly"; daily reset is 00:00 UTC = 05:30 IST.

## Troubleshooting

- **Website says "Relay busy, try again shortly":** check Cloudflare Durable Object requests for the UTC day; wait for reset or reduce probes. Use `/api/health` once; avoid `wrangler tail` during normal use.
- **`wrangler deploy` auth fails:** run `npx wrangler whoami` / login again.
- **Website says "Too many attempts":** wait 15 minutes; do not bypass limits.
- **Website says "Phone offline":** verify phone network, foreground service notification, battery exemption, and Wi-Fi/cellular reconnect.
- **"Phone didn't respond":** retry; on Samsung/OEM check notification access and autostart.
- **Auto-stop while paused:** expected after 30 idle minutes; tap Resume in the notification or open the app.
- **Wireless ADB drops:** re-enable wireless debugging; do not share pairing codes; share only connection IP:port.
- **Debug APK install issues:** uninstall old package if signature/conflict; reinstall with `adb install -r`.

## Development Rules

Follow `AGENTS.md`. Key rules:

- Build in phase order; phase acceptance tests + commit before next phase.
- Stop/report after Phase 1 and Phase 4.
- No out-of-scope features/dependencies.
- No mutable DO instance state; use SQLite storage + socket attachments.
- Pin exact versions; record in `VERSIONS.md`.
- HTTPS/WSS only.
