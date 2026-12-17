# Changelog

All notable changes to marmonitor are documented here.

## [Unreleased]

### Added
- Claude Code background sessions show their job state. A session whose conversation runs as a background job gets a `bg <job> · done · quiet 3d · <summary>` line in `marmonitor status` and a `background` object in `status --json` (`jobId`, `state`, `detail`, `pending`, `quietSince`, `staleCandidate`), read from `~/.claude/jobs/<id8>/state.json`.
- Close candidates: a background job that is done, owes nothing (no in-flight task such as a `session_cron`, no queued message) and has been quiet for `status.backgroundStaleAfterHours` (default 24, `0` turns it off) is marked `staleCandidate` and counted in the `status` header. marmonitor never closes it.

### Fixed
- A Codex CLI that switches threads inside itself (`/resume`, `/new`) is followed to the thread it now writes, instead of staying on the one it was first bound to for the life of the process. The switch is followed only when no other Codex CLI runs in the same directory, and never onto a thread another live process holds or an exited one last wrote.
- A Codex CLI is no longer bound to `codex exec` or Codex desktop app threads in the same directory; each thread's `originator` must match the kind of process.
- A background job that took over a pre-warmed `--bg-spare` process is counted as a session again, and the renamed `claude bg-pty-host … -- /path/claude …` host is recognised, so the job folds into the pane it continued from.
- A thinking/tool phase left in a background job's jsonl no longer outlives the job reaching `done` after that write.
- Claude Code conversations that moved to a background session are tracked again. A pane whose jsonl ends in a `continued-in` record now shows the session it handed off to (id, tokens, phase, status) with the background process as its worker, instead of the abandoned session.
- `claude daemon run`, `--bg-pty-host` and `--bg-spare` processes are no longer counted as sessions, so background sessions stop collapsing into one `Unmatched` row under the daemon.
- A Claude process launched with `--session-id` binds to that session when it has no pid.json.

## [0.2.7] - 2026-11-28

### Added
- Configurable `display.statuslineLabel` (`auto`, `path`, `tmux`). Auto preserves unique path labels and disambiguates duplicate paths/shortened names with verified tmux coordinates or a PID fallback.
- `marmonitor status --json` reports snapshot health and age, including a successful empty inventory when no AI sessions are running.

### Fixed
- Same-directory Claude sessions are matched without reusing a sibling's session; Claude PID metadata is checked against process start time.
- Codex session identity is derived from the executable's actual arguments. Prompt text and helper processes no longer supply a misleading session ID.
- Running CLI sessions remain visible when CPU or memory measurements are unavailable; missing measurements are not treated as zero or as evidence of a stalled session.
- Pane jumps and terminal-screen checks require verified process-tree or TTY ownership instead of guessing from a matching working directory.
- Inferred Codex activity expires and remains separate from persisted observed activity.
- Daemon snapshots are written atomically and distinguish fresh, stale, missing, invalid, and unreadable states. A fresh empty inventory is shown as `AI:0`.
- `clean --kill` requires explicit `--pid` targets so unmatched live CLI sessions are not treated as stale helpers.

### Changed
- `marmonitor status --json` returns an explicit error object and exit code 1 when a usable fresh snapshot is unavailable. Consumers should check the exit code and `snapshot.health` before reading `agents`.

## [0.2.6] - 2026-05-25

### Added
- **One-keystroke turn copy** via `marmonitor copy-latest-turn`, with agent-specific turn parsing for Claude, Codex, and Gemini.
- **Clipboard support** for latest-turn copy on macOS/Linux (`pbcopy`, `wl-copy`, `xclip`, `xsel` fallback chain).
- **`alerts.tokens` toggle** so token/context alerts can be disabled independently from guard-driven security alerts.
- **Gemini sessionId-aware chat resolution** for safer same-cwd turn-copy routing.

### Fixed
- Codex Desktop / VS Code Codex `app-server` backends are no longer misdetected as real Codex CLI sessions.
- Token/context alerts no longer misfire on cumulative Codex `inputTokens` when `lastInputTokens` is unavailable.
- Claude stale-session override is now more conservative when multiple sessions share the same cwd, preventing sibling misrouting.

## [0.2.5] - 2026-04-12

### Added
- **Active tmux window highlight** in statusline attention pills so the currently focused agent session is visually distinguished.
- **Alert system foundation** with alert types, storage, logging, snapshot support, and token threshold tracking.
- **Alert CLI controls**: `marmonitor alerts`, `marmonitor alerts on|off`, and `marmonitor alerts notify on|off`.
- **Desktop notifications** for critical alerts via `node-notifier`.

### Fixed
- `marmonitor restart` now waits for daemon shutdown more reliably to avoid leaving duplicate daemon processes behind.

## [0.2.4] - 2026-04-08

### Added
- **Git branch context** in status and attention views for enriched sessions.
- **Current pane context** on the right side of the tmux statusline.
- **Status table model column** with abbreviated Claude model names and improved worker row alignment.
- **Activity CLI improvements**: default descending order, `--order`, `--lines`, and better `--pid` guidance when no entries exist.
- **Block badge styles**: `block` and `block-mono` badge themes without Powerline glyph separators for terminals/fonts that render Nerd Font arrows poorly.

### Fixed
- Claude Desktop Electron helper processes on Linux are no longer misdetected as Claude Code CLI sessions.
- Claude Code activity logging now resolves the correct session file path.

## [0.2.3] - 2026-04-04

### Added
- **Codex PID-to-thread binding registry** for more stable long-lived session mapping.
- **Session activity log** and CLI views for tool usage and token tracking.

### Fixed
- Codex binding key mismatch between foreground and daemon paths.
- Session continuity and activity freshness stabilization across scans.

## [0.2.2] - 2026-04-03

### Added
- **Session activity log** (`marmonitor activity`): Track tool usage (Edit, Bash, Read, Grep, etc.) and token consumption per session. Daily JSONL files with 7-day auto-cleanup.
- **Codex binding registry**: Stable PID-to-thread mapping for long-lived same-cwd Codex sessions. Prevents session flickering.
- **Codex SQLite enrichment optimization**: Limit enrichment scope to active sessions only, avoiding performance regression in high-density environments.
- **Codex grace period**: Keep Codex sessions Active for 60s after CPU drops to 0% (burst recovery).
- **`debug-phase` binding diagnostics**: Show Codex binding confidence, threadId, and rolloutPath.

### Fixed
- Codex binding key mismatch between foreground and daemon paths (#088)
- Session registry now tracks JSONL paths for continuity (#090)
- Activity log date boundary cleanup uses start-of-day cutoff (#089)

## [0.2.0] - 2026-04-01

### Added
- **Daemon architecture** (`marmonitor start/stop/restart`): Background scan daemon replaces one-shot scanning. All consumers read daemon snapshot (~1ms).
- **Badge theme system**: 4 styles — `basic`, `basic-mono`, `text`, `text-mono`. Configurable via `integration.tmux.badgeStyle` in settings.json.
- **Jump-back** (`marmonitor jump-back`, Option+\`): Return to the tmux pane you were in before jumping. ↩ indicator in statusline.
- **Popup pagination**: Navigate attention items with arrow keys (n/p) in interactive mode.
- **tmux click actions**: Click numbered attention items in statusline to jump directly.
- **Stale attention aging**: Old thinking/tool sessions drop from top attention slots.
- **`update-integration`**: Diagnose tmux plugin state and show update guidance.
- **`daemonIntervalSec`**: Configure light scan interval (1-30, default 2) in settings.json.
- **Codex SQLite indexing**: Replace 7-day directory scan with SQLite `threads` table query. All active sessions indexed regardless of age.
- **Cold session JSONL mtime check**: Detect phase changes in cold sessions within 2s (was 30s).
- **Session registry**: Track sessionId ↔ PID ↔ token mapping with 30-day pruning.
- **MARMONITOR_PERF=1**: Performance instrumentation for scan timing.
- **Differential enrichment**: hot/warm/cold session tiers with different enrichment frequency.

### Changed
- **Breaking**: `marmonitor start` required before use. One-shot scan path removed.
- **Breaking**: `marmonitor daemon start/stop` replaced by `marmonitor start/stop/restart`.
- npm publish switched to OIDC Trusted Publisher (no NPM_TOKEN needed).
- Publish workflow upgraded to Node 24 for npm provenance support.

### Fixed
- Codex sessions created 7+ days ago no longer become Unmatched (#12)
- fd leak prevention in JSONL reader (try/finally)
- Orphaned test file for deleted enrichment-file-cache.ts

### Removed
- `snapshot-lock.ts` — daemon is single writer, lock unnecessary
- `enrichment-file-cache.ts` — dead code, never imported

### Performance
- statusline: 117ms → 47ms (2.5x faster)
- status: 480ms → 73ms (6.5x faster)
- Worst case spike: 468ms → eliminated
- Codex sessions indexed: 2/49 → 49/49

## [0.1.7] - 2026-03-29

### Added
- tmux plugin setup (`marmonitor setup tmux`)
- Direct jump (Option+1..5)
- Attention interactive popup
- Dock mode
- Claude hook guard
- npm global install with postinstall/preuninstall scripts

## [0.1.0] - 2026-03-24

### Added
- Initial release
- Claude Code, Codex, Gemini session detection
- Token usage tracking
- Phase detection (permission, thinking, tool, done)
- tmux statusline integration
