# Audit: openclaw-onebot for the M-362 PoC

- Upstream: [`xucheng/openclaw-onebot`](https://github.com/xucheng/openclaw-onebot) (MIT), audited at
  `c926fe62db49f6ba66fe67ff0dba240efa8fc9dd` ("Prepare 1.2.15 release alignment", 2026-06-01).
  This private repo's `main` is that commit, unmodified.
- Target host: OpenClaw **2026.11.11** (`ghcr.io/openclaw/openclaw:2026.11.11-slim@sha256:e95d5738…`).
  2026.11.12 is skipped on purpose: openclaw/openclaw#208686 (sessions stuck in
  `AsyncWorkScopeClosedError` after a scheduled job).
- Scope: every file that ships or runs — `index.ts`, `setup-entry.ts`, `src/*.ts` (1,788 lines),
  `openclaw.plugin.json`, `package.json` / lockfile, `scripts/*`, `.github/workflows/*`.
  Read line by line. Tests (`test/*.ts`) were read for intent, not audited as shipped code.
- Line numbers below refer to the audited upstream commit unless marked "(fork)".

## Why this bridge and not `LSTM-Kirigaya/openclaw-onebot`

Both are MIT. The M-213 shortlist preferred LSTM-Kirigaya (forward + reverse WS). Reading both
against the 2026.11.11 Plugin SDK changed that:

| | `xucheng/openclaw-onebot` (chosen) | `LSTM-Kirigaya/openclaw-onebot` @ `482cf0a` |
|---|---|---|
| Entry point | `defineChannelPluginEntry` from `openclaw/plugin-sdk/core` (still exported) | `api.registerChannel` + `import("openclaw/plugin-sdk")` — the bare `./plugin-sdk` export no longer exists in 2026.11.11, so its history helpers silently turn off |
| Reconnect | backoff loop (needed one fix, see F3) | **none**: one connect at service start, `close` only logs (`src/service.ts:57-59`); reverse mode accepts the first socket only (`src/connection.ts:777-781`) |
| Command auth | denied unless `allowFrom` is configured | `CommandAuthorized: true` for every sender (`src/handlers/process-inbound.ts:349`) |
| Runs code from config | no | yes: `groupIncrease.command` via shell, `cronJobs[].script` and `onReplySessionEnd` loaded with `tsx` |
| Runtime deps | `ws` only | `ws`, `puppeteer-core`, `tsx`, `cron`, `marked`, `highlight.js`, `fuse.js`, optional `satori` / `sharp` |
| Tests / CI | 111 vitest cases, gitleaks | none |
| Connection mode | forward WS + HTTP API only | forward and reverse WS |

Forward-only is fine here: the OneBot stub (and NapCat) can act as the forward-WS server.

## Findings

Severity is for this deployment (one OpenClaw pod in `ai-poc`, OneBot peer = the stub now,
NapCat later). "Fixed" changes are in this PR.

| # | Where | Severity | Finding | Handling |
|---|---|---|---|---|
| F1 | `src/gateway.ts:263` | **Blocker** | Calls `pluginRuntime.channel.reply.formatInboundEnvelope`, which is not on the 2026.11.11 runtime surface (`dist/runtime-channel-*.mjs` only exposes `formatAgentEnvelope`). Every inbound message throws and the user gets `[OpenClaw] Processing failed`. | **Fixed**: use `formatInboundEnvelope` from `openclaw/plugin-sdk/channel-inbound` (lazy import); keep the runtime method on older hosts. Proven by the stub integration test on 2026.11.11. |
| F2 | `src/gateway.ts:443-549` | **High** (cost / behaviour) | No mention gating: every allowed group message triggers a model call and a reply. | **Fixed**: `requireMention` (default **true**). Unmentioned group messages are dropped before dispatch; `WasMentioned` is passed to core. `requireMention: false` restores the old behaviour. Ambient listening (`room_event`) is phase 2 (own channel). |
| F3 | `src/gateway.ts:591`, `:25`, `:154` | **High** (stability) | No reconnect after a clean `1000` close (a restarting NapCat sends exactly that); reconnect gives up silently after 100 attempts (~1.5 h at 60 s). | **Fixed**: reconnect after any close unless aborted, no attempt cap (60 s max delay); late `close` events from a replaced socket are ignored. |
| F4 | `src/voice-convert.ts:18-25,47-49`, `src/env.ts:13` | **High** (if enabled) | Shell `exec` with file paths interpolated into quotes (`pilk.decode('${silkPath}')`, `ffmpeg -i "${amrPath}"`); `uv run --with pilk` downloads a package from PyPI at runtime; PATH prefixed with `/opt/homebrew/bin`. Paths can come from the OneBot peer (`voice-local.ts:3-5`). | **Mitigated**: whole voice pipeline off unless `voiceEnabled: true` (default false); record segments become a `[语音]` placeholder. Code left as is (enabling it needs a rewrite to `execFile` + vendored decoder — not in PoC scope). |
| F5 | `src/voice-download.ts:15`, `src/voice-local.ts:3-5` | **Medium** (if enabled) | Fetches any URL from an inbound `record` segment (SSRF) and reads any existing local path the peer names, then hands it to the model as media. | **Mitigated** by F4's default-off switch. |
| F6 | `src/gateway.ts:417,429,434` | **Medium** | Internal errors (`[OpenClaw] Error: …`, stack-ish strings up to 500 chars) and a 90 s "Request received, processing..." notice are posted into the chat. Leaks internals into a group and breaks the silent / speak accounting. | **Fixed**: only logged unless `replyOnError: true` (default false). |
| F7 | `src/gateway.ts:190-193` | **Medium** | Access token sent as `?access_token=` in the WS URL (ends up in proxy / access logs). | **Fixed**: `Authorization: Bearer` header (OneBot v11 standard; NapCat and the stub accept it). HTTP API calls already used the header. |
| F8 | `src/outbound.ts:136-181`, `src/channel.ts:34-45,157-169` | **Medium** (deferred) | Outbound media accepts any absolute local path the agent supplies and copies it into the NapCat shared dir (`sharedDir`, default `~/napcat/shared`) as a `file://` URI. With a NapCat that mounts the same volume, a prompt-injected agent could send local files (e.g. state / credentials) into a chat. | **Not changed in PoC**: the stub shares no volume and the image has no shared dir. **Must be restricted (allow-listed roots) before a real NapCat with a shared volume is connected.** Tool policy (`deny group:fs`) keeps file *reading* tools away from the agent, but the `message` tool can still name a path. |
| F9 | `src/outbound.ts:58` | **Low** | `fetch` to the OneBot HTTP API has no timeout; a hung backend blocks reply delivery. | **Fixed**: `AbortSignal.timeout(15 s)`. |
| F10 | `src/gateway.ts:98` | **Low** (compat) | `cfg.commands.useAccessGroups` is no longer in the typed config (2026.11.11 `tsc` fails). | **Fixed**: read loosely, same semantics (default on). |
| F11 | `src/gateway.ts:301` | **Info** (compat) | `channel.reply.finalizeInboundContext` is `@deprecated` (prefer `buildChannelInboundEventContext`), still present in 2026.11.11. | Kept to keep the diff small; revisit with the phase-2 channel rewrite. |
| F12 | `src/gateway.ts:464` | **Low** (privacy) | Logs the first 100 characters of every accepted message at `info`. | Kept for PoC debugging; PoC chats are synthetic. Drop to `debug` before real chats. |
| F13 | `src/gateway.ts:453` | **Info** | Empty `allowFrom` accepts every sender (commands stay denied, `:80-107`). | Config: set `allowFrom` to the test group / users. |
| F14 | `src/gateway.ts:274` | **Info** | Inbound images are passed as `[Image: url]` text plus an `imageUrls` field the 2026.11.11 envelope formatter ignores — images are not fetched or shown to the model. | No SSRF via images; image understanding is out of scope for phase 1. |
| F15 | `package.json` | **Info** (supply chain) | Runtime dependency: `ws` only. No `preinstall` / `install` / `postinstall` / `prepare` scripts. `prepack` runs `tsc`. | OK. The image installs production deps with `--ignore-scripts` from the lockfile. |
| F16 | `scripts/sync-openclaw-cli.mjs`, `scripts/install.sh` | **Low** | Opt-in helper patches OpenClaw's own `dist` files in place (`ONEBOT_SYNC_OPENCLAW_CLI=1`); `install.sh` runs `npm ci` and `openclaw plugins install --force`. | Not used and not shipped in the image (only `dist/`, manifest, `package.json`, `LICENSE`, prod `node_modules`). |
| F17 | `.github/workflows/secrets.yml` | **Info** | gitleaks job lacked `pull-requests: read` and failed on PRs in this repo (403). | **Fixed** (fork). |
| F18 | `src/gateway.ts:443-549` | **Info** (feature) | No handling of `notice.notify.poke`. | **Added** (fork): a poke at the bot becomes a synthetic mentioned message (`[戳一戳] 戳了戳你`); pokes at others are ignored. Recall (`group_recall`) is still ignored — not required for OpenClaw phase 1. |

No telemetry, no outbound calls other than the configured OneBot WS / HTTP endpoints (and the
voice URLs when F4 is switched on). No credential is written to disk by the plugin.

## What the tests cover

- **Unit (vitest, `test/`)**: upstream suite adjusted to the new defaults, plus
  `test/gateway.m362.test.ts` (mention gating, `requireMention: false`, private chats ungated,
  poke → reply, poke at others ignored, reconnect after `1000`, errors not posted, voice off,
  config defaults). `tsc` runs against the pinned `openclaw@2026.11.11` types.
- **Integration (`tests/e2e/run.sh`)**: real `openclaw@2026.11.11` gateway, this plugin staged
  like the image (`plugins.load.paths`, `node_modules/openclaw` → host package), a deterministic
  OpenAI-compatible fake model behind `models.providers.litellm`, and the OneBot v11 stub
  (`mouse9527/onebot-stub@640279e`, vendored) as forward-WS server + HTTP API. Scenario
  `tests/scenarios/openclaw-phase1.yaml`: private message, group @, group without @ (×3), poke.
  Pass = every should-reply event answered, every should-stay-silent event silent, nothing
  unattributed or ambiguous.
- **Not covered**: real NapCat / QQ behaviour, reverse WS, media send, recall, ambient
  listening (`room_event`), memory / cron / sub-agent behaviour (M-350 PoC), fault injection
  and long-running stability (M-350 acceptance item (c)).
