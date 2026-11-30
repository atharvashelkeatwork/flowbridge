# AGENTS.md: hard rules
- Follow phone-media-control-plan-vFinal.md exactly. If something is ambiguous or seems wrong, STOP and ask; do not improvise.
- Build strictly in phase order (§12). Each phase needs its acceptance tests passing and a git commit before the next starts.
- STOP and report to the human after Phase 1 and after Phase 4.
- Out of scope (do NOT add): Firebase/FCM, user accounts, multiple phones, track title/artist, custom domain, UI frameworks, extra dependencies beyond those listed in §3.
- Never log, print, or commit tokens, pairing codes, or the registration key. Secrets live in Worker secrets and in a gitignored `local.properties`.
- Never keep mutable state in Durable Object class fields. State lives in SQLite storage and WebSocket attachments (see §8.3).
- Pin exact tool and library versions; never use "latest". Record them in VERSIONS.md in Phase 0.
- Everything runs over HTTPS/WSS only.
