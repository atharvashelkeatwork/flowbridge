# FlowBridge production plan

Status: Phase 5 hardening plan. This document is operational guidance for the current v1 system; it does not change the authoritative protocol in `phone-media-control-plan-vFinal.md`.

## 1. Product and scope

- Product name: **FlowBridge**.
- Purpose: control one phone's media playback from a minimal browser page without breaking the user's flow.
- Deployment: Cloudflare Worker `flowbridge-relay` at `https://flowbridge-relay.atharvashelkeatwork.workers.dev`. The previous `media-bridge-relay` Worker remains deployed and unchanged as the rollback URL.
- GitHub repo: `flowbridge`. Android `applicationId` and Durable Object class names are unchanged. The Worker URL was renamed in the approved Phase 6 amendment; fresh Durable Object state on the new Worker means the phone must be re-paired and the APK reinstalled.
- In scope: one phone, one browser token set per phone (max five), HTTPS/WSS only, BLACKPRINT theme, adaptive heartbeat, 30-minute idle auto-stop that never interrupts playback.
- Out of scope: Firebase/FCM, user accounts, multiple phones, track title/artist, custom domain, UI frameworks, extra dependencies beyond `VERSIONS.md`.

## 2. Architecture summary

- `src/index.ts`: route validation, static assets, `/api/pair/claim`, `/api/health`, generic capacity responses and security headers.
- `Directory` Durable Object (`global`): one-time pairing codes, per-IP/global rate limits, read-only health probe.
- `Room` Durable Object (one per `deviceId`): WebSocket sessions, phone token hash, web sessions, playback state, presence and the single housekeeping alarm.
- `public/`: dependency-free website state machine and BLACKPRINT assets.
- Android: `specialUse` foreground service, notification-listener media control, Keystore-backed credentials, OkHttp WebSocket, adaptive heartbeat and idle auto-stop.

No mutable state is kept in Durable Object class fields; durable state is SQLite and per-socket state is in WebSocket attachments.

## 3. Secrets and credentials

| Secret | Location | Rotation |
|---|---|---|
| `REGISTRATION_KEY` | Worker secret; gitignored `relay/.dev.vars` for local dev; injected into the Android build from gitignored `android/local.properties` | Phone-side reset rotates the phone token, not the registration key. Rotate the registration key only with a coordinated Worker secret update plus APK rebuild/reinstall. |
| Phone token | Android Keystore; only `SHA-256` hash stored in Room `meta` | "Reset pairing" mints a new token and invalidates all web sessions. |
| Web session tokens | Browser `localStorage`; only hashes stored in Room `web_sessions` | "Revoke web sessions" or "Reset pairing" invalidates them; "Forget this phone" removes the local copy. |

Never print, log, paste or commit tokens, pairing codes or the registration key. Do not publish the debug APK; it embeds the registration key by design.

Secret rotation procedure:

1. Generate a new secret locally; do not show it in chat, logs or commits.
2. `wrangler secret put REGISTRATION_KEY` in the Worker directory.
3. Update only gitignored `android/local.properties`.
4. Rebuild the APK offline and reinstall on the phone.
5. Reset pairing on the phone and pair a fresh browser token.
6. Verify one toggle and one phone-side playback state change.

## 4. Free-tier quota strategy

Observed behaviour on 2026-11-29 (UTC day):

| Metric | Room | Directory | Total |
|---|---:|---:|---:|
| Requests | 56.98k | 218 | 57.2k |
| Errors | 112 | 0 | 112 |
| Duration | 161 GB-sec | 1.93 GB-sec | 163 GB-sec |
| SQLite size | 3.67 MB | 28.67 kB | — |
| Rows read / written | — | — | 124.49k / 2.57k |

At roughly 57.2k Room requests in one UTC day, the free tier hard-failed `/ws` with `Exceeded allowed volume of requests in Durable Objects free tier`. Treat ~50k requests/day as the practical planning ceiling, not the published limit.

Controls already in place:

- Adaptive ladder from the approved amendment: active 10 s heartbeat / 30 s silence while an authenticated web tab is present; recent 30 s / 75 s for two hours after activity; idle 120 s / 240 s thereafter.
- Website sends `active` only on auth/visible tab; phone sends `active` only on foreground/Resume/reconnect/pair/reset actions. Neither is a keepalive.
- 30-minute Android auto-stop for `paused`/`none`, with notification Resume. Never stops `playing`.
- Strict message schema, 30 messages/10 s per socket, 2 KB frames, 10 s auth timeout, malformed requests rejected before Durable Object access.
- One housekeeping alarm per Room; no alarm storms.
- `/api/health` is called only on WebSocket handshake error, throttled client-side to 30 s.

If usage still approaches the ceiling:

1. Confirm the UTC-day reset (05:30 IST) and stop all nonessential probes.
2. Prefer extending the idle window or reducing web-tab activity reporting over adding features.
3. Consider Cloudflare Paid only with explicit user approval; do not silently change plan.
4. Do not add FCM or extra always-on channels as a workaround.

## 5. Monitoring and alerts

Manual, low-volume checks are sufficient for v1:

- Cloudflare dashboard: Worker requests/errors, Durable Object requests/errors/duration, SQLite size, rows read/written. Check daily during the first week, then weekly.
- Useful thresholds: any `capacity_unavailable`, any 500 on `/ws`, Room requests above ~40k in a UTC day, persistent `presence: false` while the phone is online, or repeated "Phone didn't respond" in the browser.
- Avoid `wrangler tail` during normal use; it is a debugging tool, not monitoring.
- Website status strings are the user-facing signal: "Relay busy, try again shortly" means capacity; "Phone offline" means transport/phone; "Phone didn't respond" means no ack within 3 s.

No Firebase, external APM, alerting service or third-party script is added.

## 6. Deployment and rollback

Standard deploy:

```sh
cd relay
npm run typecheck
npm test
npm run deploy
```

Keep Cloudflare operations minimal when the user is actively using the service: deploy once from verified code and run one short smoke check, not repeated probes.

Phase 6 cutover (already applied): `relay/wrangler.toml` names `flowbridge-relay`; the new Worker was deployed once with `REGISTRATION_KEY` supplied through a gitignored temporary `--secrets-file`. It has fresh `Room`/`Directory` namespaces, so browser tokens and phone pairing do not carry over. Update gitignored `android/local.properties` to the new WSS URL, rebuild/reinstall the debug APK, generate a new code on the phone and pair once from the new website. Do not publish the APK. The old `media-bridge-relay` Worker was not changed and is the rollback URL; rolling back requires pointing the app back to the old URL and reinstalling/re-pairing.

Rollback:

1. Identify the last known-good Worker version in the Cloudflare dashboard or deploy history. Known-good pre-debug version: `055415c9-a404-482d-af63-620dcb5ef286`.
2. Roll back/ redeploy that version.
3. Re-run one WebSocket smoke check and one browser toggle.
4. Do not roll back Android unless its build is implicated; the phone token and pairing survive Worker rollback.

Durable Object schema changes require a migration and must not be attempted casually. Phase 5 adds only meta keys (`last_activity_ms`, `activity_mode`) and uses the existing tables.

## 7. Release and versioning

- Pinned tool/library versions are recorded in `VERSIONS.md`; never use "latest".
- Commit phase work only after its acceptance checks pass, per `AGENTS.md`.
- Release identifiers: git commit hash plus the Cloudflare Worker version ID returned by `wrangler deploy`. Record the deployed version ID in `VERSIONS.md`.
- Android `versionCode`/`versionName` live in `android/app/build.gradle.kts`; bump them for user-visible releases.
- Website fonts are self-hosted under `relay/public/fonts/` and served by the same Worker; the CSP remains `default-src 'self'` with no external font CDN. Android fonts are bundled in `android/app/src/main/res/font/`. OFL license files stay with both copies; do not replace them with CDN links.
- Debug APKs are for local installation only; do not publish or share them.

## 8. Domain and TLS

- v1 uses only `https://*.workers.dev` and `wss://`; no custom domain.
- If a custom domain is ever approved, update `wrangler.toml`, the CSP `connect-src` host, website bookmarked URL and documentation together. Do not change the phone's `BuildConfig.RELAY_URL` without reinstalling the app.
- TLS is terminated by Cloudflare; the app must never fall back to `ws://` or `http://` for production.

## 9. Abuse handling

- Registration is gated by `REGISTRATION_KEY` on first phone trust.
- Pairing codes are 8 Crockford characters, five-minute TTL, single use, one active code per device.
- Per-IP: 10 claim attempts per five minutes and a 15-minute lockout after five consecutive failures.
- Global: 100 failed claims per hour.
- Web sessions are capped at five per phone; oldest sessions are evicted and their live sockets closed.
- Unknown/malformed frames close with 4400; auth failures close with 4401; replacement phone closes with 4409; socket abuse closes with 4429.
- Capacity and generic server errors expose only generic reason strings; raw Cloudflare diagnostics stay server-side.

## 10. Support and troubleshooting expectations

| Symptom | First check | Expected resolution |
|---|---|---|
| "Not paired" | Phone app permissions checklist and New code | Complete notifications/access/battery steps, generate a fresh code, pair once |
| "Phone offline" | Phone network, foreground service notification, battery exemption | Toggle Wi-Fi/cellular or wait for reconnect; app reconnect resets backoff |
| "Phone didn't respond" | Phone media app and notification access | Retry; on Samsung/OEM check notification access and autostart |
| Toggle fails only while locked | Media session and wake locks | Service holds partial CPU/Wi-Fi locks; locked-screen transport errors fall back to a media key and state refreshes after the toggle |
| "Relay busy, try again shortly" | Cloudflare Durable Object requests for the UTC day | Wait for quota reset or reduce probes; check `/api/health` once |
| No auto-stop during an audiobook | Playback state | By design: `playing` always postpones the idle check |
| Auto-stop happened while paused | 30 minutes without user/playback activity | Tap Resume in the notification or open the app |

Known limitation: OEM battery managers can still kill the service despite the checklist; record device-specific findings in `VERSIONS.md` rather than adding new dependencies.

Acceptance evidence for Phase 5 is recorded in `VERSIONS.md` after local checks, the single deploy and the single smoke check.
