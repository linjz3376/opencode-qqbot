# OpenCode QQ Bot

[English](README.md) | [简体中文](README.zh-CN.md)

<img src="docs/assets/banner-en.svg" alt="OpenCode QQ Bot: the OpenCode coding assistant in QQ" width="100%">

Talk to [OpenCode](https://opencode.ai) — the open-source AI coding agent — through QQ. Monitor desktop sessions from your phone, launch tasks remotely, approve permission requests and answer form prompts right in QQ, with two-way images and voice, and long tasks that never lose their answers.

Built for production, not just message bridging: a self-healing watchdog, an auditable kill log, dead-turn auto-continuation, official-quota-aligned rate governance, and multi-bot single-process isolation.

[![npm version](https://img.shields.io/npm/v/@linjz/opencode-qqbot)](https://www.npmjs.com/package/@linjz/opencode-qqbot)
[![License](https://img.shields.io/badge/license-MIT-green)](./LICENSE)
[![QQ Bot](https://img.shields.io/badge/QQ_Bot-API_v2-red)](https://bot.q.qq.com/wiki/)
[![Bun](https://img.shields.io/badge/Bun->=1.0-fbf0df)](https://bun.sh)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6)](https://www.typescriptlang.org/)

> Target users: Chinese-speaking QQ users. OpenCode V2 (desktop background service) + an official QQ open-platform bot (C2C private chat / group @mention).

## Features

| Capability | What it does |
|---|---|
| Two-way chat | QQ messages reach the OpenCode session; AI replies are pushed back to QQ (markdown rendering, long answers auto-split with table atoms intact and code-fence repair) |
| Desktop session mirror | 📋 Digest card: the latest Q&A round of a desktop session is mirrored to QQ in real time (full text by default) |
| Status cockpit | `/status` is the single dashboard — server/session/model/agent/observation/mirror/queue/logs in one view; `/status watch on|off` and `/status mirror on|off` are the only switches (tool-call milestones 🔧 + desktop digest mirror) |
| **Permission approval** | OpenCode permission requests arrive as 🔐 official-style three-button cards (✅ allow once / ⭐ always allow / ❌ reject, one row). The tapped button shows a check mark, the others grey out and cannot be tapped again; text replies (allow / always / reject) also work, and the card states exactly which rule "always allow" will save |
| **Form prompt bridge** | OpenCode Forms (single-choice / multi-choice / boolean / text) render as 📝 QQ cards — answer by tapping buttons or replying with a letter (A/B/C). Requests and forms from desktop-side turns are pushed as well (always-on watcher, 12s poll) |
| Remote commands | `/new /stop /status /sessions /history /models /agents /rename /progress /queue /ledger /send /undo /amend /goal /compact /redo /btw /review /init /automation` |
| Busy-time choice | A text message arriving while a turn is running pops a choice card first: merge into the running task, or queue it after the turn ends (the default). Turns started by engine commands (such as `/review`) or from the desktop count as busy too. `QQ_BUSY_DEFAULT=steer` restores auto-merge, `queue` queues directly; attachment messages skip the card and queue |
| Goal mode | `/goal <objective>` passes through to the engine's goal mode with status-change notifications and kickoff attribution; `/goal` shows status, `pause|resume|clear` to control |
| Rich media | Receive images (native attachments go to the AI for vision); **receive voice** (QQ's built-in ASR transcribes to text into the prompt for free); **receive text/PDF/Office documents** (txt/md/code inject directly, docx/xlsx/pptx extract text locally, PDF passes through; legacy doc/xls/ppt gets explicit conversion guidance); **send images/files** — the AI calls the native `qq_send_file` tool (path allowlist + idempotent dedupe + precise errors; `QQ_SEND_FILE:` marker retained as fallback) or you run `/send <path>`; 20MB limit |
| Quote context | Long-press quote a message and ask — the AI sees the quoted content (our own replies are indexed too) |
| Long tasks never lost | 30-min foreground timeout falls back to a background wait (SSE + polling, up to 24h); a 30-min stall triggers a proactive notice with status (stalled / unknown / finished-but-lost), the latest tool action, and how long there's been no progress |
| Duplicate-proof delivery | Two-layer dedup: cross-process atomic msgId claim + same-content in-flight fingerprint; long identical replies deduped outbound for 24h; "received" ack bubble off by default (`QQ_ACK_RECEIPT=1` to enable) |
| Restart recovery | Gateway session/seq persisted — restart prefers RESUME (server only backfills the disconnect window, no backlog replay); the in-flight ledger reconciles on startup: answered→re-delivered, running→re-attached, queued→notified (never mis-dispatched) |
| Rendering fidelity | Ordered lists auto-convert `1.` → `1、` (QQ's renderer renumbers `N.` across paragraphs; `N、` is faithful), code blocks untouched, idempotent |
| Self-healing | Startup race backoff, port-drift auto-discovery with hot base-swap, patrol alerts (QQ proactive messages), a production watchdog (OTP-style restart intensity, dual-signal liveness, 10s post-spawn re-spawn), zombie fencing (a process that still survives TERM/KILL — in practice one started from an elevated context, which the supervisor may not terminate — is fenced on the second patrol round: its locks are released, a replacement starts, and it exits by itself), single-instance lock with heartbeat + 60s self-check |
| Auditability | Every watchdog kill decision lands in a dedicated JSONL audit log (`~/.openqq/kills.log`): the rationale (health snapshot), the action (pid + TERM/KILL escalation), and the consequence (new pid + restart counter) |
| Security | fail-closed allowlist admission (non-listed users always rejected), download-domain allowlist, secret masking in logs, push content redaction, dangerous-command approval driven by OpenCode's permission rules (three-button cards) |

### Highlights

<img src="docs/assets/card-approval.svg" alt="Approval card: one row, three buttons; the tapped one shows a check, the rest grey out" width="49%"> <img src="docs/assets/card-busy-choice.svg" alt="Busy choice card: a new message arrives while a task runs, merge or queue" width="49%">

<img src="docs/assets/models-effort.svg" alt="Reasoning effort: /models lists the variants, one command switches" width="72%">

- **Official SDK by default** — sending and receiving go through Tencent's official `@tencent-connect/qqbot-nodejs`; session resume and reconnect backoff are the SDK's job. The handwritten transport stays as a fallback (`QQ_TRANSPORT`), and both implementations share one set of policies.
- **Approve and answer with a tap** — permission requests arrive as QQ official-style approval cards (one row, three buttons; the tapped one shows a check, the rest grey out); form questions become cards, one question per card with buttons.
- **Never lose a message while busy** — a text message that arrives during a running task pops a choice card first: merge into the task or queue it for later. Turns started by engine commands or from the desktop count as busy too; an untapped card is released as queued when the task ends.
- **Switch reasoning effort in one command** — `/models` lists each model's effort variants; `/models <provider/model#effort>` or a bare reply of `<n>#<effort>` switches.
- **Long tasks and restarts** — a foreground turn that times out moves to the background (up to 24 hours); gateway RESUME and an inflight ledger reconciled on restart: answered replies re-delivered, running turns re-attached, queued messages kept; reminders are persisted and re-armed.
- **Exactly one bot** — single-instance lock, watchdog, zombie fencing and patrol self-heal; `/status` shows it all in one screen.
- **Quotes and recall** — quote a message with an image or file and ask about it; the attachments reach the model. The AI can recall the text, cards and images it sent (within 2 minutes).

### What's new in v0.3.33

- **Approval reliability** — a QQ turn waiting on approval is released within seconds when the desktop handles it first (or polling sees the request gone), instead of stalling until the sweeper; decisions whose reply POST fails are retried without re-pushing the card.
- **Approval cards hardened** — exact short text verdicts only (questions and everyday words no longer approve/reject by accident); card + text send failures retry with backoff; pending approvals no longer block other sessions or stack duplicate cards; stale card taps get an explicit notice; single-chat cards solved elsewhere within 2 minutes are recalled (with the original receipt as fallback).
- **Session & busy fixes** — replying with a bare number after `/sessions` switches sessions again (fixes a v0.3.32 regression); reasoning-effort switches are validated against the engine catalog; external turns count as busy and register for idle-aware restarts; switching sessions mid-turn releases held messages.
- **Clearer summaries** — turns triggered by background-task completion notifications are labeled "🤖 后台任务结果" instead of "🎯 目标续跑摘要".
- **Local plugin deploy** keeps the package version so `/status` and the watchdog read it correctly. Verified by `bun run verify`.

## Quick start

### Prerequisites

1. **QQ bot credentials**: create a bot on the [QQ Open Platform](https://q.qq.com) and get the **AppID** and **AppSecret** (for sandbox debugging, configure sandbox accounts in the admin console first; production requires a server public-IP allowlist).
2. **OpenCode V2** running on the same machine (the bot connects to its background service API).
3. **Runtime**: bun or node, either one (bun recommended; node ≥ 20 also works via the bundled runtime build).

### Installation flavor (default = plugin)

**This project IS an OpenCode plugin by design**: the default install is the plugin. The standalone flavor is an explicit opt-in for headless servers (no desktop OpenCode) or self-managed daemons — not an equal alternative. Coexistence is arbitrated at runtime: an explicitly registered service channel wins keep-alive and the plugin channel yields; remove the service autostart to return to the plugin default (and to make plugin upgrades actually take effect).

| | Plugin flavor (default) | Standalone flavor (explicit opt-in) |
|---|---|---|
| Best for | The default: use it whenever OpenCode is present | Only when explicitly needed: headless servers / self-managed daemons |
| Install | `opencode plugin add @linjz/opencode-qqbot` (or add `"@linjz/opencode-qqbot"` to the plugins array) | `npm i -g @linjz/opencode-qqbot` (or `github:linjz3376/opencode-qqbot`) |
| Keep-alive | The plugin auto-launches the bot and recovers when the OpenCode service restarts | Self-managed: `openqq` in foreground / systemd / Task Scheduler |
| Config entry | `openqq-setup` (QR scan + registers plugin by default) or hand-write `~/.openqq/.env` | `openqq-setup --standalone` (QR scan + standalone guidance) |

Developers installing from source: `bun run deploy:plugin` (full package unpacked into the global plugin directory — byte-identical to what npm users get).

> **Is my install "the plugin"?** Check two layers: where the code lives (OpenCode plugin system vs global npm directory) and who keeps the bot alive (plugin patrol vs OS autostart — the current winner is the `channel` in `~/.openqq/supervisor-lease.json`). Both answers on the plugin side = full plugin form; either answer on the standalone side = standalone deployment — manage it per the right column above.

### Configuration (`~/.openqq/.env`, single point of secrets)

Bind by scanning a QR code with your phone (writes credentials + **registers the plugin form by default**, equivalent to `opencode plugin add`; the connector installs on demand):

```bash
npx -p @linjz/opencode-qqbot openqq-setup
# explicit standalone flavor: openqq-setup --standalone (same flag via npx)
```

Or create it manually:

```ini
QQ_APP_ID=your AppID
QQ_APP_SECRET=your AppSecret
ALLOWED_USERS=your QQ openid   # fail-closed: required; users not on the list are always rejected
OPENCODE_BASE_URL=http://127.0.0.1:<port>/api   # OpenCode desktop service address (2.1.x ports are dynamic; the bot auto-discovers on connect failure)
OPENCODE_PASSWORD=opencode service password (Basic auth password from the desktop service config)
QQ_SANDBOX=false
```

### Start

- **Plugin flavor**: nothing to start manually — once the plugin is installed and credentials are set, the plugin's patrol launches the bot; it also recovers when the OpenCode service restarts. The patrol only exists while OpenCode keeps the project's location services loaded (idle locations are evicted after about an hour): a healthy bot keeps re-booting the location through its own engine calls, a hung or dead bot cannot — on always-on machines also register the independent watchdog task (`openqq service install`).
- **Standalone flavor**: run `openqq` in the foreground; for daemon mode pick your OS (Windows: Task Scheduler via `openqq service install`; Linux: `systemd --user`; macOS: launchd or `nohup`).

### Stop and uninstall (to avoid confusion)

- **Stop the bot**: `openqq stop` (waits for in-flight turns by default, then performs a supervised graceful stop without spawning a replacement; supervisors will not revive it until `openqq restart` clears the hold).
- **Remove autostart only**: `openqq service uninstall` (the bot may keep running).
- **Full shutdown**: `openqq service uninstall --stop-bot` (remove autostart, then stop the bot through the same supervised path).
- **Plugin removal boundary**: `opencode plugin remove @linjz/opencode-qqbot` removes only the in-host bootstrap and patrol; it **does not stop an already independent bot process**. Run `openqq service uninstall --stop-bot` for a complete shutdown.
- **Orphan retirement**: a supervisor-spawned bot retires itself when every guardian (plugin patrol / scheduled task) has been gone beyond `QQ_ORPHAN_GRACE_MS` (default 30 min, 0 disables) without a lease renewal — no more silent wild processes; a manually run foreground `openqq` is not armed. The plugin side also self-retires: if its cache directory is removed or drifts, the patrol stops and never spawns again.
- **Patrol coverage**: the plugin patrol is bound to OpenCode's location lifecycle (evicted after about an hour idle, back when the location boots again), so a hung or dead bot — which cannot re-boot the location — has no supervisor until something else does. `/status` shows the current supervisor line (`巡检：…在值` or `无人值守`), and the unified log records `[plugin] 巡检就绪` / `[plugin] 巡检卸任` so a silent period is explainable. The scheduled watchdog task is independent of that lifecycle and takes priority over the plugin patrol through the supervisor lease; on plugin load an already-registered task whose target went missing or stale is re-registered automatically (repair only — the plugin never installs the task for you).
- **Zombie fencing**: a bot process that still survives TERM→KILL is first recorded and reported (the kill's error code is kept in `kills.log`, so "no right to terminate" and "will not die" are distinguishable); if the same pid survives the next patrol round as well, the watchdog fences it — writes `~/.openqq/fence.json`, releases every instance lock held by that pid and starts a replacement. In the field the cause was a bot started from an elevated context (for example `openqq restart` run from an administrator terminal or over WinRM): Windows does not let the medium-integrity OpenCode server terminate a high-integrity process (`kill 报错 TERM:EPERM`), so run `openqq restart` from a non-elevated terminal. The rarer textbook cause is a thread stuck in kernel I/O. The fenced process is only allowed to exist, not to act: a 5-second fence check plus the outbound choke points (QQ REST requests, gateway connect) make it exit before it can talk to anyone (a frozen process exits once it thaws), and a pid that merely got reused later is never affected. `openqq stop` fences on the first failed round and leaves the hold in place.
- **Do not patch the plugin cache**: copies under `~/.cache/opencode/npm/...` are replaced by a new timestamped directory on `plugin update`, silently dropping local patches; unpinned `@latest` also auto-updates every 24h — pin an exact version or expect to re-apply (the bot warns at startup when multiple cache generations coexist).
- **Migrate standalone back to the plugin**: `openqq service uninstall` (remove autostart) → `openqq restart` (idle; the plugin patrol takes over keep-alive) → optionally `npm uninstall -g @linjz/opencode-qqbot` (the next launch runs the plugin copy). Registering the plugin alone does NOT convert the machine — the service channel still wins the election until the autostart is removed; `openqq-setup` auto-detects this and prints the guidance after default registration.

<details>
<summary>Linux: systemd --user unit (copy-paste ready)</summary>

`~/.config/systemd/user/openqq.service`:

```ini
[Unit]
Description=OpenCode QQ Bot
After=network.target

[Service]
Type=simple
ExecStart=openqq
Restart=on-failure
RestartSec=30
Environment=HOME=%h

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now openqq
# keep running without login: loginctl enable-linger $USER
```
</details>

<details>
<summary>macOS: launchd plist (copy-paste ready)</summary>

`~/Library/LaunchAgents/net.opencode-qqbot.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>net.opencode-qqbot</string>
  <key>ProgramArguments</key>
  <array><string>/usr/local/bin/openqq</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/tmp/openqq.out.log</string>
  <key>StandardErrorPath</key><string>/tmp/openqq.err.log</string>
</dict></plist>
```

```bash
launchctl load ~/Library/LaunchAgents/net.opencode-qqbot.plist
```
</details>

> **Single instance**: the bot holds a file lock on startup (`~/.openqq/openqq-<appId>.lock`, 10s heartbeat, 30s zombie takeover) — a second instance waits in standby and takes over when the host exits, preventing QQ gateway mutual-kick between twins. `QQ_INSTANCE_LOCK=false` disables it.

> **Cross-platform**: the bot body has zero OS branches (pure TS, same shape as the official QQ SDK); bun preferred, node ≥ 20 falls back automatically. Port auto-discovery works on all three OSes (Linux `ss -tln`, macOS `netstat -an -p tcp`, Windows `netstat -ano -p tcp`).

## Commands

| Command | What it does |
|---|---|
| `/new` | Start a new session |
| `/stop` | Stop the running task and revert that turn (conversation and files return to before it; clears the busy queue; `/redo` restores). Turns started from the desktop, or an idle session, are stopped without a revert |
| `/status` | Cockpit: server / auth / session / model / agent / watch / mirror / queue / log; `watch` / `mirror` + `on`/`off` are the only switch entries |
| `/sessions` | List sessions and switch by number |
| `/history [N]` | Last N rounds (default 3, max 10; newlines / code blocks / tables preserved) |
| `/models` | View or switch the model (session-level). The list shows each model's reasoning-effort variants; `/models <provider/model#variant>` or `/models <provider/model variant>` sets the effort, and after a listing a bare reply of `<n>#<variant>` (e.g. `3#high`) works too. Variant ids come from the model catalog; an unknown one is refused with the valid list |
| `/agents` | View or switch the agent |
| `/rename <name>` | Rename the current session (local title only) |
| `/progress` | Manual progress query: tool/failure stats and in-flight status (local event source, zero model calls) |
| `/notify` | Background notification preference (default pushes messages with no quiet hours): view current mode, or set `quiet` (manual mute: results & approvals only) / `normal` / `verbose` / `reset` to global default |
| `/queue` | Busy queue: view / `clear` / `drop <n>` / `<text>` explicit enqueue (busy text messages pop a choice card first: merge into the running task or queue) |
| `/ledger` | Ledger view: snapshot / `check` reconcile / `settle <suffix> confirm` manual settle (orphans and in-flight traceable) |
| `/send <path>` | Send a file/image from an allowlisted directory to QQ |
| `/undo` | Official staged model: revert the last turn and restore files (a running turn is interrupted first); staged, `/redo` restores, next prompt auto-commits; receipt carries the reverted prompt |
| `/amend <text>` | Steer a busy turn with supplementary instructions (official steer semantics); or `/queue <text>` to explicitly enqueue |
| `/goal <objective>` | Official goal mode (engine built-in, v2.2.1+): the session drives itself until done or blocked; `/goal` for status, `pause`/`resume`/`clear` to control |
| `/compact` `/redo` `/btw` | Official engine endpoints: compact session / discard a staged undo / side question (not written into session context) |
| `/review` `/init` `/automation` | Official engine registry commands passed through (same names as the TUI): review code changes / guided AGENTS.md setup / this project's automations; results arrive through the digest mirror (`/status mirror on` required; refused with a hint while the mirror is off) |

> Renames & retirements (since v0.3.28): `/cancel` retired → use `/stop` to abort (no abort slash in the TUI; aligned with the official QQ plugin); `/watch` `/mirror` retired → use `/status watch|mirror on|off`. Old names still get a migration hint, never a silent failure.

## Environment variables (optional tuning)

| Variable | Default | Meaning |
|---|---|---|
| `QQ_ACTIVE_DAILY_LIMIT` | 100 | Proactive message daily quota (official QQ limit is 1000/day/relation; headroom kept) |
| `QQ_PASSIVE_RIDE_WINDOW_MS` | c2c 1800000 / group 300000 | How long to "ride" a passive reply window before falling back to proactive; when set it applies to both scopes (0 disables). Defaults follow official dsh-qqbot (c2c 30 min, group 5 min); a real-device check showed a c2c message 187 minutes old still accepting passive replies |
| `QQ_STT_BASE_URL` + `QQ_STT_API_KEY` (`QQ_STT_MODEL`, default whisper-1) | unset | External STT fallback when QQ's built-in ASR gives no transcript (an OpenAI-compatible `/audio/transcriptions` endpoint); `QQ_STT_FALLBACK_BASE_URL` and `QQ_STT_FALLBACK_API_KEY` (`QQ_STT_FALLBACK_MODEL`) add a second level tried when the first fails; a wav rendition of the voice (`voice_wav_url`) is preferred over the raw silk/amr audio |
| `QQ_STREAM_STAGGER_MS` | 300 | Stagger between split-reply chunks (0 = send all at once) |
| `QQ_SESSION_IDLE_HOURS` | 6 | Idle session eviction threshold |
| `QQ_INTERACTION_WATCH_SECONDS` | 12 | Always-on interaction watcher poll interval (0 = off) |
| `QQ_INBOUND_DEDUPE_HOURS` | 24 | Replay guard window: a message the platform delivers again (RESUME catch-up, retries) is processed once within the window; a handler that fails releases its claim (0 = off) |
| `QQ_BUTTON_GROUP` | form | Question and approval cards put their buttons in one group, so QQ grays out the rest after a tap; `0` turns grouping off for both |
| `QQ_TRANSPORT` | unset | Unset or `sdk-full`: REST calls and the WebSocket gateway (connect, heartbeat, reconnect, session resume) go through the official SDK (`@tencent-connect/qqbot-nodejs`); this is the default. `sdk`: REST through the SDK, gateway on the hand-written layer. Anything else (`handwritten`, `off`): the hand-written layer for both, i.e. the rollback switch |
| `QQ_BUSY_DEFAULT` | `ask` | Busy-time delivery, default: pop a choice card first ("merge into the running task" / "queue it"); the tapped button shows a check, the other greys out. `steer` merges into the running turn (official TUI Enter=steer); `queue` queues directly. Attachment messages skip the card and queue |
| `QQ_REDISPATCH_MAX_AGE_MS` | 7200000 | Startup-reconcile auto-redispatch window for lost messages (0 = notify only; capped by the 24h ledger trim) |
| `QQ_ACK_RECEIPT` | off | "Received, working on it" ack bubble (set `true`/`on`/`1` for debugging) |
| `QQ_GATEWAY_STATE_MAX_HOURS` | 6 | Gateway session persistence window (older / RESUME-rejected falls back to IDENTIFY) |
| `QQ_EVENT_PROBE` | off | Plugin-side event probe (`true` dumps all event types to `~/.openqq/opencode-events.jsonl`, for diagnosis) |
| `OPENCODE_TURN_TIMEOUT_MINUTES` | 30 | Foreground turn timeout (falls back to background wait) |
| `QQ_DIGEST_ANSWER_MAX_CHARS` | 0 (full text) | Digest card answer truncation limit |
| `QQ_HISTORY_USER_CLIP` / `QQ_HISTORY_TEXT_CLIP` | 500 / 1200 | /history user/AI line truncation |
| `QQ_SEND_EXTRA_ROOTS` | — | Extra allowed directories for `/send` (comma-separated); default whitelist = QQ image cache + bot cwd + data dir `~/.openqq` (bot cwd drifts with plugin updates; the data dir is stable across forms) |
| `QQ_ORPHAN_MS` | 90000 | Orphan threshold (accepted but silent beyond this; valid 5s–60min, invalid falls back) |
| `QQ_WATCHDOG_INTERVAL_MS` | 300000 | Plugin bootstrap patrol interval (5min; the service-side autostart default is 10min) |
| `QQ_PERM_DEFER_MS` | 500 | Approval card deferral window (0–10s): if the request is resolved elsewhere within the window, no QQ card — aligns with desktop silent handling |
| `QQ_PERM_SEND_GRACE_MS` | 1000 | Cancellable grace window before the QQ API call for approval cards (0–10s, 0 disables): if the request is resolved inside the window, the card is abandoned to prevent "resolved notice first, dead card later"; totals 1500ms with the defer window |
| `QQ_QUEUE_RECEIPTS` | off | Queue-completion receipt "queue #N done" (off by default to prevent batch spam) |
| `QQ_LOG_FILE` | `~/.openqq/openqq.log` (unified log, bot + watchdog in one file) | In-process file log path; 20MB × 4 generations, 100MB total budget (`QQ_LOG_MAX_MB`/`QQ_LOG_KEEP`/`QQ_LOG_TOTAL_MB` tunable) |
| `QQBOT_DEFAULT_CWD` | bot process cwd | Default project directory for new sessions |
| `QQ_SANDBOX` | false | QQ sandbox environment (REST domain switches to sandbox) |
| `QQ_INSTANCE_LOCK` | on | Single-instance file lock (`false` to disable; only for multi-instance debugging) |
| `QQ_BOTS` | — | Multi-role JSON table (multiple QQ bots in one process, data bucketed per role; absent = single-role legacy) |
| `QQ_LANE_SCOPE` | `per-session-peer` | Session isolation granularity: `per-session-peer` (official per-peer refined per-session) or `per-peer` |

**Internal knobs (troubleshooting/tests only — safe to ignore day to day)**

| Variable | Default | Meaning |
|---|---|---|
| `QQ_ACTIVE_MINUTE_LIMIT` | 20 | Proactive message per-minute rolling window (official 20/min aligned) |
| `QQ_API_CALL_TIMEOUT_MS` | 30000 | Per-call engine API timeout (P11 req-layer defense) |
| `QQ_SSE_SILENCE_MS` | 120000 | SSE silence kill threshold (P8: zero-byte proactive reconnect) |
| `QQ_BG_RESUME_MAX` | 3 | Dead-turn auto-continuation cap (0 = off; valid 0–5) |
| `QQ_BG_STREAM_DEAD_MS` | 15min | Background stream-liveness dead threshold (valid 1–60min) |
| `QQ_BG_TOOL_GRACE_MS` | 60min | Bounded tool-execution grace window before dead judgment |
| `QQ_NOTIFICATION_PROFILE` | `normal` | Background notification mode: `normal` (push by default: long-tool briefs + scheduled heartbeats even when idle-silent, no quiet hours), `quiet` (manual opt-in: results & approvals only), `verbose` (denser); can be set via `config.json` |
| `QQ_NOTIFICATION_QUIET_HOURS` | `off` | Quiet-hours range (local hours `start-end`, e.g. `23-8`) for routine progress notices in `normal` mode; disabled by default (`off` = push always); results and approval prompts are never suppressed |
| `QQ_NOTIFY_CARD_BUTTONS` | on | Inline buttons on background notifications (`progress` query / mute toggle); set `0` or `off` to send plain text only |
| `QQ_PROGRESS_PATTERN` | empty | Optional regex (named groups `cur`/`total` or groups 1/2) extracting progress ratios from tool outputs; unset = tool-count metrics only |
| `QQ_REAPER_MIN_AGE_MS` | 40min | Zombie reaper age gate |
| `QQ_REAPER_SILENCE_MS` | 30min | Zombie reaper silence gate |
| `QQ_REAPER_SCAN_SECONDS` | 60 | Zombie/orphan patrol interval (same tick) |
| `QQ_ORPHAN_SCAN_SECONDS` | 60 | Orphan ledger patrol interval |
| `QQ_DISPATCH_STALL_MS` | 120000 | Dispatch-stall sentinel threshold (valid 30s–60min) |
| `QQ_NOTIFY_MAX_ATTEMPTS` | 8 | `openqq notify` delivery attempt cap |
| `QQ_NOTIFY_TTL_HOURS` | 24 | notify outbox queue retention |
| `QQ_ORPHAN_GRACE_MS` | 1800000 | Orphan retirement grace: a supervisor-spawned bot retires after this long without a valid supervisor lease (0 disables) |
| `QQ_DATA_DIR` | `~/.openqq` | Runtime data root (ledgers/logs/locks; whole directory is portable) |
| `QQ_INFLIGHT_FILE` | `<data dir>/inflight.json` | In-flight ledger file path |
| `QQ_OUTBOX_FILE` | `<data dir>/outbox.json` | notify outbox file path; multi-role default `roles/<appId>/outbox.json` — the CLI routes by recipient's role (`--bot <name\|appId>` to override); setting this makes CLI and bot share the file |
| `QQ_FORM_JOURNAL_FILE` | `<data dir>/forms.json` | Form-bridge persistence file |
| `QQ_DELIVERY_DEDUPE_FILE` | `<data dir>/delivery-dedupe.json` | Outbound dedupe state file |

> All variables go into `~/.openqq/.env` (one `KEY=value` per line). Secrets discipline: the file is read by the bot only; no tool or session may echo its contents.

### Behavior config (`~/.openqq/config.json`, optional)

Mirrors the official OpenCode layering ("json = behavior, env = secrets"): behavior knobs can move to `config.json` (flat JSON, **same key names as the env vars**), leaving `.env` for secrets only. Precedence, high to low:

```
inherited env  >  ~/.openqq/.env  >  ~/.openqq/config.json  >  built-in defaults
```

```json
{
  "QQ_BUSY_DEFAULT": "queue",
  "QQ_STREAM_STAGGER_MS": 500
}
```

`QQ_CONFIG_FILE` overrides the config path (tests/multi-instance). Keep secrets (QQ_APP_SECRET, OPENCODE_PASSWORD, …) out of config.json — behavior keys only.

## Architecture

Four layers (every file carries an `@input/@output/@pos` header):

```
src/qq/        QQ transport (QQTransport seam: the official SDK implementation by default, the handwritten one as a fallback; gateway / REST / sender / media)
src/opencode/  OpenCode V2 client (REST + SSE event stream / sessions / history rendering)
src/core/      Business domains (approval/cards/form-bridge/delivery/mirror/link-watch/port-discovery/reply-limiter/context-buffer/send-media, plus inbound-dedupe, gateway-state, inflight-journal, instance-lock, zombie-reaper, watchdog, notices, external-turns, request-queue, busy-choice, cron-reminders)
src/bridge.ts  Orchestration facade + commands.ts + entry index.ts
```

<img src="docs/assets/architecture-en.svg" alt="Architecture: QQ, official SDK, message pipeline, OpenCode server, with a guard and persistence base" width="100%">

## Tests

```bash
npm run verify        # tsc + all unit suites, auto-discovered as test/*-cases.ts (admission idempotency, gateway persistence, turn attribution, rendering adaptation, ledger recovery, watchdog decisions, kill-audit, notices, ...)
npm run test:e2e      # five e2e suites (requires a running OpenCode service)
```

## Operations (all TypeScript, cross-platform, shipped with the package)

```bash
openqq restart                            # wait for idle → stop → start (replaces the old safe-restart.ps1)
openqq restart --force                    # skip idle wait (maintenance window)
openqq watchdog --once                    # single patrol (autostart / systemd timer / launchd)
openqq watchdog --loop --interval-min 10  # resident loop
openqq service install [--interval-min N]|uninstall|status   # watchdog task: win32=schtasks / linux=systemd user / darwin=launchd
openqq gateway-drop [--wait-sec 30]       # gateway drop drill: drop all of the bot's gateway connections once; the gateway reconnects on its own and every connection is checked back in the unified log
```

Liveness = lock-file pid + `process.kill(pid, 0)` + heartbeat freshness (>5min stale triggers restart, 60s grace during startup). A process that cannot be terminated is fenced on the second patrol round (see Zombie fencing).
Idle = no QQ-dispatched turn in flight and no turn running on a bound session that was started by a background notification or from the desktop; the latter is recorded by the digest mirror in `roles/<appId>/mirror-inflight.json` (cleared when the turn ends, expires after 30 minutes if no end event arrives).
`~/.openqq/` holds **runtime data only** (`.env`, ledgers, unified log `openqq.log`, `heartbeat`); the kill-decision audit line lives in `kills.log`.

## Troubleshooting

| Symptom | Check first |
|---|---|
| QQ not responding | Unified log `~/.openqq/openqq.log` (bot output and watchdog audits in one file, 20MB × 4 generations, 100MB budget) |
| Process suspected frozen | `openqq watchdog --once` — judges and self-heals in one pass (kill residue, then relaunch); a process that cannot be killed is fenced on the second round: the replacement starts and the fenced process exits by itself once it unfreezes (`kills.log` shows `unterminated` entries) |
| `kills.log` shows `unterminated` with `kill 报错 TERM:EPERM` | The bot was started from an elevated context and the supervisor (medium integrity) may not terminate it — run `openqq restart` from a non-elevated terminal so the bot returns to the supervisor's integrity level; from build 0.3.31 the patrol also fences it on the second round |
| `/status` shows `巡检：⚠️ 无人值守` | No supervisor is on duty — the plugin patrol retires with the location eviction; on an always-on machine register the watchdog task (`openqq service install`) |
| `service status` reports a broken task | The registered task points to a pruned plugin cache generation or a missing runtime — run `openqq service install` again (the plugin also repairs it on its next load) |
| ECONNREFUSED | Desktop service port drift — restarting the bot auto-discovers the new port (`~/.openqq/last-discovered.json` trail) |
| Desktop popup blocking a task | The background wait sends stall notices with recent actions; `/stop` aborts |
| Log shows "instance standing by" | Single-instance lock active — another instance holds the lock (the 60s self-check converges twins on lock changes; normally nothing to do) |

## Platform notes

Hard-won findings from real deployments (Windows 11 / OpenCode v2.2.2) — the plugin can't fix these, but they keep tripping users:

**QQ platform**

1. The token endpoint `POST https://bots.qq.com/app/getAppAccessToken` takes **`clientSecret`** (older docs say `appSecret`); the `100016 invalid appid or secret` error is misleading — check the field name before resetting your secret.
2. Tokens are environment-independent and always use the production domain `bots.qq.com`; **the sandbox domain `sandbox.api.sgroup.qq.com` has no token endpoint** (it returns `11001 unsupported call`).
3. Sandbox bots have a separate gateway: `GET https://sandbox.api.sgroup.qq.com/gateway` → `wss://sandbox.api.sgroup.qq.com/websocket`; a sandbox bot connecting to the production gateway is rejected with 4914.

**OpenCode side**

4. `opencode plugin add` occasionally hangs silently (>3min); retrying usually works.
5. `opencode reload` **only adds, never removes**: entries removed from the plugins array stay loaded in server memory (old plugin timers keep running); a full service restart is required.
6. The global plugin-directory scanner only recognizes root-level entrypoints (a package.json `exports` pointing at a `./dist` subpath gets skipped) — **directory-flavor installs only**; the npm package flavor has no such limit.
7. `opencode plugin update` needs the fully scoped name (`@linjz/opencode-qqbot`); the bare short name errors with `Plugin is not configured`.
8. npm plugin cache lives in `~/.cache/opencode/npm/<pkg>@<tag>/<timestamp>/` — `update` creates a new timestamp directory, so local patches on cached copies silently stop applying. Never patch cache copies.

## Alignment matrix with the OpenCode desktop

The QQ bridge is an adapter from "OpenCode interaction events" to "QQ interaction primitives". Every blocking interaction the desktop TUI can handle should have a counterpart on the QQ side (bridged or explicitly degraded):

| Desktop interaction | QQ side today | Gap |
|---|---|---|
| Permission requests | ✅ Official-style three-button cards (✅ allow once / ⭐ always allow / ❌ reject; tapped → check, others grey) + text replies + desktop-pending requests pushed too (always-on watcher, 12s) | None |
| Single-field Form (choice/multi/bool/text) | ✅ Letter-button cards + text parsing + 30min TTL + form-journal persistence | None |
| **Multi-field Form (Questions)** | ⚠️ Falls back to "please complete on desktop" (explicit degradation) | Per-field wizard is a candidate enhancement (not implemented) |
| Future OpenCode interaction types | ⚠️ No alignment mechanism; patched one by one after the fact | Matrix acceptance: bridge with the version or register as "explicit degradation" — undefined states are not allowed |

Principle: unsupported types always get explicit copy + desktop guidance, never silent drops; enhancements like the per-field wizard land with minimal intrusion.

## Compliance, trademarks, and data responsibility

- **Independent project**: this is an independent open-source project, not an official product of Tencent, QQ, or OpenCode. It is not sponsored, certified, or endorsed by them. References to official APIs, SDKs, semantics, or quota alignment describe platform documentation or behavioral alignment only.
- **Platform rules**: deployers and users must review and comply with the applicable QQ Open Platform and OpenCode agreements, API terms, bot rules, content-safety requirements, and laws. Do not bypass authentication, access controls, quotas, permission approvals, content review, or sandbox and production restrictions. Feature availability depends on current platform rules and account permissions.
- **Trademarks**: QQ, Tencent, OpenCode, and related marks belong to their respective owners. They are used only to identify compatibility and interoperability, not to imply official status, sponsorship, or endorsement. Do not use official logos or certification imagery without authorization.
- **Data and AI output**: deployers must inform affected users how messages, voice, images, files, sessions, and logs are collected, transmitted, processed, and retained, and must obtain any required authorization or have another lawful basis. Avoid unnecessary sensitive personal information, credentials, or confidential content. AI output may be incorrect and must be reviewed, especially for approvals, dangerous actions, and professional matters. See [PRIVACY.md](./PRIVACY.md).
- **License and liability**: this project is provided under the MIT License; the license and disclaimer in [LICENSE](./LICENSE) govern. Deployers remain responsible for their configuration, data processing, content, and use. Nothing in this section limits the rights granted by the MIT License or excludes liability that cannot be excluded by applicable law.
- **Third-party notices**: upstream and bundled third-party attributions are preserved in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md), including the derived reply-limiter implementation, QQ upstream projects, and bundled `ws` code.

## License

MIT — see [LICENSE](./LICENSE) for the complete license and disclaimer.
