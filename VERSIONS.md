# Pinned versions and build-time verification notes

Recorded: 2026-11-27. These versions are pinned in the build files. Do not use "latest".

## Tools and runtime

| Item | Pinned version | Where pinned / notes |
|---|---|---|
| Node.js | 26.13.1 LTS "Lithium" | Install from nodejs.org. Wrangler 4.168.0 requires Node >= 22.12.0. |
| npm | bundled with Node 26.13.1 | No separate pin; Node version determines it. |
| Wrangler | 4.168.0 | `relay/package.json`. Above the 4.20.0 minimum for selective `run_worker_first`. |
| TypeScript | 5.9.3 | `relay/package.json`, `relay/tsconfig.json`. |
| Vitest | 4.1.12 | `relay/package.json` (required by the current Workers test integration). |
| `ws` | 8.23.0 | `relay/package.json`; used by the Node integration test script. |
| `@cloudflare/workers-types` | 5.20261127.1 | `relay/package.json`; satisfies Wrangler 4.168.0 peer range. |
| JDK | OpenJDK 21.0.13.0.3 (Ubuntu build 21.0.13.0.3+1-1-24.04.1-Ubuntu) | Installed version recorded 2026-11-29. AGP 9.5 requires JDK >= 17. |
| Gradle | 9.6.0 | `android/gradle/wrapper/gradle-wrapper.properties`; AGP 9.5 minimum/default. |
| Android Gradle Plugin | 9.5.3 | `android/build.gradle.kts`. |
| Kotlin Gradle plugin | 2.4.21 | Declared with `apply false` in `android/build.gradle.kts` to align AGP built-in Kotlin. Do NOT apply `org.jetbrains.kotlin.android` (incompatible with AGP 9). |
| Android SDK platform | 37 (`platforms;android-37.2`) | `compileSdk = 37`, `targetSdk = 36` because pinned `androidx.core` 1.19.1 and OkHttp 5.5.1 require compileSdk 37+. |
| Android SDK Build Tools | 36.0.0 | Install via SDK manager. |
| Android SDK Command-line Tools | 23.0 | Archive `commandlinetools-linux-16111833_latest.zip`, SHA-1 `e025545c62a8e64c7559119566a569fb1dec5f60`; install under `$ANDROID_HOME/cmdline-tools/23.0`. |
| Android SDK Platform Tools | 37.0.3 | Installed for `adb`; version reported by `adb --version`. |
| `minSdk` | 26 | App supports Android 8.0+. |

## Android libraries

| Library | Pinned version |
|---|---|
| `com.squareup.okhttp3:okhttp` | 5.5.1 |
| `androidx.core:core-ktx` | 1.19.1 |
| `androidx.appcompat:appcompat` | 1.8.0 |
| `androidx.lifecycle:lifecycle-runtime-ktx` | 2.11.1 |
| `androidx.media:media` | 1.8.0 |

JSON is handled with the platform `org.json` classes. `androidx.security:security-crypto` is deliberately NOT used; credentials use a direct Android Keystore AES-GCM wrapper (§4.1).

## Verification notes (spec §17)

- `run_worker_first = ["/ws", "/api/*"]` is valid Wrangler TOML syntax. Selective `run_worker_first` requires Wrangler >= 4.20.0; 4.168.0 is pinned.
- Verified with `wrangler dev` on 2026-11-29 using Node 26.13.1: `GET /` serves `public/index.html`, `GET /ws` without an upgrade reaches the Worker with 426, and `POST /api/pair/claim` reaches the Worker with 400 for a malformed code.
- SQLite-backed Durable Object classes must be exported from `src/index.ts`; Wrangler 4.168.0 rejects `wrangler dev` otherwise. Fixed by re-exporting `Room` and `Directory`.
- Unknown GET paths are served by the Worker fallback and return 404, as §8.1 requires. Earlier they produced 500 because the assets fetch exception was caught by the generic handler; fixed with a dedicated asset fallback.
- `public/_headers` is honored by the current static-assets implementation: static files carry `nosniff`, `no-referrer`, and a `Content-Security-Policy`. Worker-generated responses additionally use the runtime host in `connect-src`.
- `ctx.getWebSockets()` can return sockets that are closing. The `authed: false` + `readyState === OPEN` presence check is kept unconditionally.
- `crypto.subtle.timingSafeEqual` is a Workers extension and is confirmed available; no runtime check is needed.
- Free-plan limits in spec §3.1 were verified at review time; re-verify at deploy time.
- Device-test the media-key fallback early in Phase 4; OEM builds are the likeliest place for differences.
- Human prerequisites (Cloudflare login + secret, JDK/SDK install, phone debugging and permissions) are the human's responsibility per spec §11.
- Android build verified 2026-11-29: `./gradlew assembleDebug` succeeds with the pinned Gradle 9.6.0 wrapper, JDK 21, SDK platform 36 + build-tools 36.0.0 + platform-tools 37.0.3, and compile platform 37.2.
- `androidx.core:core(-ktx):1.19.1` and `okhttp-android:5.5.1` require compileSdk 37; `targetSdk` remains 36.
- OkHttp 5.5.1 `pingInterval` takes `kotlin.time.Duration`; the phone heartbeat uses `30.seconds` (spec §7.6).
- Media callbacks use framework `android.media.session.MediaController.Callback` per spec §7.4/§7.5; Keystore uses `KeyProperties.KEY_ALGORITHM_AES` and `javax.crypto.SecretKey`.
- POSIX `android/gradlew` was added from the pinned Gradle 9.6.0 distribution and made executable; `Chat With OpenCode` is ignored.
- Git repository initialized on `main` with origin `git@github.com:atharvashelkeatwork/phone-media-control.git`; Phase 0 committed after verification. No push without a separate request.
- Relay deployed 2026-11-29 to `https://media-bridge-relay.atharvashelkeatwork.workers.dev` with Wrangler 4.168.0. Initial version ID `b1753622-4566-429e-8c42-522c8c1ddcac`; final Phase 1 version ID `ade5756b-9dff-4f64-b632-5e0d847a1c34` after the web-session eviction fix.
- `workers.dev` was enabled by default because it is not explicit in `wrangler.toml`; no custom domain is used.
- Cloudflare rejects client-supplied `CF-Connecting-IP` with 403 before the Worker runs. The e2e harness therefore runs functional tests against the deployed Worker with Cloudflare's real client IP, and per-IP/global rate-limit tests against `wrangler dev --local` with `SIMULATE_IP=1`.
- The production per-IP cap of 10 claims per 5 minutes is enforced on the deployed Worker. Deployed functional tests are split into two batches separated by more than 5 minutes so the cap is not mistaken for a failure; all functional tests pass across those batches. Per-IP lockout and the 100-failure global cap pass locally with fresh Durable Object state.
- The e2e `waitFor()` helper consumes matched messages with a per-socket cursor. Without this, repeated `pair:start` on one phone socket reused the first `pair:code` from the log and produced false `invalid_or_expired` failures.
- Web-session eviction orders by `created_at DESC, rowid DESC` before `OFFSET 5`. Ascending order evicted the just-created sixth session when timestamps collided, causing a false `bad_token` on the newest browser.
- Durable Object alarms fire correctly on the deployed Worker. `wrangler dev --local` did not fire the 10 s/75 s alarms during a local full-suite run, so alarm acceptance is verified against the deployed Worker.
- The 5-minute pairing-code TTL is verified by an e2e test that waits just past `CODE_TTL_MS` and then expects `invalid_or_expired`.
- The global cap lives in `global_fails`; `purge()` deletes only old `claim_attempts` rows, so the cap is independent of that purge (verified by code review).
- Final Phase 1 verification (2026-11-29): unit 9/9; deployed functional 12/12 + 3/3; local 5-minute expiry 1/1; local per-IP lockout 1/1; local global cap 1/1.
- Phase 2 website deployed 2026-11-29 as Worker version `905955db-d79b-498d-b6b5-8d55d7b39287` (asset update to `app.js`).
- `visibilitychange` and `online` now clear any pending backoff timer and reconnect immediately when the socket is not open/connecting; previously they only reset the backoff value.
- Website acceptance via `npm run test:website`: assets/CSP, all 15 §9 status rows, toggle with UUID + ack matching, 3 s ack timeout, and visibilitychange reconnect pass on both `wrangler dev --local` and the deployed Worker.
- Phase 3 verified 2026-11-29: `./gradlew assembleDebug` succeeds and produces `android/app/build/outputs/apk/debug/app-debug.apk` with JDK 21 / Gradle 9.6.0.
- Android contract via `npm run test:phone`: APK presence, countdown/code UI wiring, revoke/reset buttons, network-callback wiring, specialUse FGS/manifest flags, plus live `revoke_web`, `rotate` and reconnect frames against the deployed relay all pass.
- No device or emulator was connected during Phase 3; real-device UI and media-control checks are deferred to Phase 4 as the spec requires human device steps.
- Fixed a launch crash found during Phase 4 handoff: `Cipher.getInstance()` used `AES/AES/GCM/NoPadding`; both encrypt and decrypt now use `AES/GCM/NoPadding`. The Android contract test now rejects the double-AES transformation.
- APK rebuilt after the Keystore fix; `./gradlew assembleDebug` and `npm run test:phone` pass again.
- Second launch crash found on a real Samsung device via wireless ADB: `InvalidAlgorithmParameterException: Caller-provided IV not permitted` in `Credentials.write()`. The Keystore key now uses `setRandomizedEncryptionRequired(false)` so the explicit 12-byte GCM IV in `credentials.bin` is accepted.
- Rebuilt APK installed over wireless ADB after uninstalling the old package, launched successfully, remained alive, and showed the Media Bridge checklist/pairing/debug UI. `npm run test:phone` also passes after this fix.
- Phase 4 real-device pairing succeeded. Remaining Phase 4 checks were not yet completed when the device became unreachable over wireless ADB.
- Website UX approved by the human: on page load and on `visibilitychange`, focus is queued for the Play/Pause button until it is enabled, so Space/Enter works immediately on return to the tab. Pair-claim `429` now keeps the required status text but adds clearer guidance: wait 15 minutes before trying a new code; security limits are unchanged.
- Website redeployed 2026-11-29 as Worker version `e5646911-e5c7-49db-887c-19c1d2fd2e52` (asset update to `app.js`). `npm run test:website` passes on `wrangler dev --local` and the deployed Worker, including keyboard focus and clearer rate-limit guidance.
- Android UI polished without new dependencies: section labels, larger 17sp checklist text, 56dp buttons, paired-code panel, day/night colors, spacing, and contrast. `./gradlew assembleDebug` and `npm run test:phone` pass. The rebuilt APK is ready at `android/app/build/outputs/apk/debug/app-debug.apk`; installation of this UI build is pending because the phone was unreachable over wireless ADB.
- Human-approved Phase 4 UX follow-up. The Play/Pause button now refocuses after every ack/timeout so repeated Space presses keep working. Pairing input uppercases, maps O/I/L to 0/1, inserts a dash after four characters, caps at eight code characters, and uses a monospace font with slashed zero.
- Both website and APK now use console-style cards, section headers, accent bars, and clearer status/color treatment without new dependencies. APK permission buttons hide once granted, and the pairing section stays hidden until notifications, notification access, and battery optimization are satisfied.
- Website redeployed 2026-11-29 as Worker version `0b12a912-2977-43d4-85eb-07b3c79e6d09` (index.html, style.css, app.js). `npm run test:website` passes locally and deployed; `./gradlew assembleDebug` and `npm run test:phone` pass.
