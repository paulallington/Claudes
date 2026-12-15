# Codex column parity

What a Claude column gets in Claudes that a Codex column does not, ranked by impact on using Codex
as the main driving agent in a column. Written 14 Dec 2026 from a read-only Codex investigation
(GPT-6.3 Astra) of commit `c3ca30f`; the items marked **verified** were also checked by Claude
against the code. Line numbers refer to that commit and will drift: search for the named function.

`R` is `renderer.js`, `M` is `main.js`. "Managed" means a Codex column connected to the app's Codex
app-server bridge; "direct" means Codex running as a plain terminal command (the fallback when the
bridge is unavailable).

## Worktree evaluation, 15 December 2026

The first build covers priorities 1 and 2, Broadcast, a project default and existing worktree
paths. The numbered sections below describe the original gaps. See [Codex columns](codex-columns.md)
for the updated behaviour. Keep the evaluation branch separate from master.

### Try the build on Windows

Run `npm.cmd test`, then `npm.cmd start` from the worktree. Use a disposable project the installed
app does not have open. Both builds write the project's `.claudes/sessions.json`. The development
build uses its own project list but can use your real Codex account. Sending prompts uses your plan.

| Check | Expected result |
| --- | --- |
| Choose Codex under Spawn options, Project default. Try Spawn, Add Row, Ctrl+Shift+T and Ctrl+K followed by Spawn in the project. | Each opens a Codex column. Spawning from the Spawn menu makes that agent the project default, so the main button, Ctrl+Shift+T and Add Row then follow it. Another project still defaults to Claude. |
| Use a managed column for a turn with a quiet period longer than three seconds. | The dot, project count and Clawd show work until Codex changes state. Context growth starts at the first sample and resets on compaction. |
| Leave the app unfocused for an approval request. | With notifications enabled, the column header, sidebar and taskbar alert once. The next running turn clears the previous flash. |
| Send a harmless Broadcast with Press Enter off. | Only selected agent columns receive the text. Commands, diffs and exited columns are unavailable. |
| After a completed turn, note the thread ID in the test project's session file. Pop out, dock, repeat using the window close button, save and restore a layout, then quit and reopen. | The same ID survives every step. Each window transfer reuses the terminal. No duplicate column appears. A pre-existing layout without an ID starts fresh. |
| Use an existing worktree directory inside the project. | The Codex terminal opens there. A sibling directory must already be an authorised project for managed attach. |
| If the bridge disconnects, choose Retry. | The original thread resumes. Opening a separate direct column leaves the disconnected column available for another retry. |

### Verification boundary

The automated Electron exercise used real PTYs and temporary projects with a simulated Codex
service. It drove status and token events, Broadcast, both docking routes, layout restore, a lost
PTY, bridge loss and Retry, Add Row, relaunch, toolbar Spawn, Ctrl+Shift+T and palette Spawn.
The installed CLI was checked separately in a signed-out profile for catalogue and terminal startup.
A signed-in approval, operating-system sleep and the Windows taskbar flash still need live evaluation.

The remaining work starts with Codex-specific palette commands and mid-session effort. Confirm
MCP isolation before enabling project server selection. Keep the history plugin separate.
Evaluate limits and reporting independently of automation, then add the engine choice to the shared
scheduler and run history last.

## Already in place

These need no work and are the base to build on:

- Model catalogue from the running Codex service with per-model reasoning levels and service tiers
  (`lib/codex-models.js`, `lib/codex-app-server.js`).
- Approval presets: Read Only, Auto (workspace-write, approval on request), Full Access, Yolo and
  Codex default (`lib/codex-spawn.js`).
- Restart and session restore for managed columns: the thread id, approval preset, model, effort
  and service tier are persisted, the thread's working directory is checked, and resume uses native
  `thread/resume` (`lib/codex-spawn.js:171-202`, `lib/codex-app-server.js:411-436`).
- Native thread state: `running`, `idle`, `needs-input` and `error`, plus approval and input
  requests (`lib/codex-thread-state.js:42-49`).
- The real context window and token usage, reported by Codex as events, and explicit compaction
  events (`lib/codex-thread-state.js:87-107`). Claude columns have to infer the window from the
  model id.
- Typing, paste, snippets, file drops, terminal search and scrollback share the Claude path.

## Priority 1: drive the activity UI from Codex's own state

The app receives Codex's thread state but only shows it in the header details. Activity dots,
sidebar counts, attention notifications (header, sidebar and taskbar flash) and the Clawd widget
still use the terminal heuristics written for Claude (`R:1194-1224`, `R:1606-1648`,
`R:1819-1843`, `R:16594-16621`).

- Map the states in `applyCodexThreadState()` onto `setColumnActivity()`: running to `working`,
  idle to `waiting`, needs-input and approval requests to `attention` with
  `notifyAttentionNeeded()`, error to `attention`.
- While native state is flowing, stop the terminal idle timer (`ACTIVITY_IDLE_MS`) from flipping
  a long-thinking Codex column to attention.
- Notify on transitions, including turns started by a seeded prompt rather than keystrokes.
- Feed the context-growth delta (`updateColumnDeltaFromTokens`) from the Codex token events; the
  total works today, the delta does not (`R:16741-16749`, `R:16848-16865`).

## Priority 2: keep the Codex thread through every lifecycle move

Today several moves quietly drop the thread id, so the next resume starts a new conversation.

- **Popout transfer, both directions (verified).** `collectPopoutTransferForClose` and
  `applyTransferredColumns` carry `sessionId` but not `codexThreadId` or `codexManaged`
  (`R:2790-2876`). The receiving window loses live state and native resume.
- **Failed reattach after sleep or a pty-server restart (verified).** The `reattach-failed`
  handler only respawns columns with no `cmd` and a `sessionId` (`R:1327-1353`); a Codex column
  goes straight to the exit overlay even with a valid thread id. Route it through the managed
  restart (`restartColumn` for codex).
- **Named layouts.** Restoring a saved layout calls `addColumn` with the saved command and skips
  the managed Codex preparation (`R:1921-1939`, `R:2054-2070`). Route Codex entries through
  `spawnCodexColumn()`.
- **Bridge failure.** When the app-server bridge fails, managed spawning stays off until the app
  restarts, and the direct fallback clears the thread id and persists that (`M:8428-8462`,
  `R:7775-7782`, `R:8583-8588`). Keep the last resumable thread id separately and offer a retry
  before replacing the conversation.

## Priority 3: history and two-way handoff (covered outside this app)

Recent sessions, transcript search and handoff from Codex back to Claude are Claude-only here
(`R:8338-8408`, `R:8705-8773`, `M:5086-5185`). The owner reports this is covered by a plugin on
the Codex side, so it is not planned in Claudes.

## Priority 4: project settings and steering

- **Broadcast (verified).** The broadcast target list skips every column with a `cmd`, which
  includes Codex (`R:22226`).
- **Default agent per project or workspace**, used by empty projects, Add Row, Ctrl+Shift+T and
  palette Spawn (`R:4441-4443`, `R:6505-6509`, `R:9193-9198`).
- **Command palette** sends Claude's slash commands to Codex columns unchanged (`R:22466-22498`).
- **Mid-session effort change** through managed restart, matching the Claude header dropdown
  (`R:5209-5254`). Compact has no Codex header button (`R:5181`).
- **Worktree-aware spawn.** Spawn Codex starts at the project root; worktree detection needs a
  Claude `sessionId` (`R:9690-9707`, `R:13292-13343`, `M:2777-2795`).
- **Project MCP selection** is bypassed for Codex, as is Strip MCPs (`R:6061-6073`,
  `lib/codex-spawn.js:209-215`). Needs a Codex-specific config path; verify Codex's MCP
  configuration and isolation behaviour first.
- Smaller: subscription profiles, endpoint presets and failover, session titles, voice
  read-aloud, the attachment strip, and Clawd tool animations have no Codex source
  (`lib/profile-resolve.js`, `R:5689-5695`, `R:13126-13221`).

## Priority 5: automations that can run Codex

Scheduled automations, scheduled interactive sessions, the headless dock and the automation
manager all run Claude (`M:9140-9186`, `M:9620-9632`, `M:10065-10124`, `M:10301-10348`).
Findings' Open Conversation and Discuss Finding only target Claude sessions (`M:9537-9573`,
`R:21325-21380`).

- Add an engine field to automation agents, managers and headless runs; keep scheduling, cloning,
  run history, findings and notifications shared, with one adapter per engine returning output,
  status and conversation id.
- For Codex, extend the app-server client to start turns and consume completion events, and store
  the thread id so Open Conversation resumes it in a managed column.

## Usage and limits

- Plan-limit alerts at 70% and 90%, and the weekly prompt to pause automations, exist only for
  Claude profiles; Codex usage is displayed but never crosses a threshold check
  (`R:16454-16542`, `M:4712-4730`).
- Usage and cost reports aggregate Claude transcripts only (`M:4933-5080`).

## Related

- Column internals: `docs/claude/codex-columns.md`. Watcher popout: `docs/claude/codex-watcher.md`.
- Fixed alongside this note: the Claude hook handler called an undefined `setActivity()` for
  idle and permission prompts (`R:12543`), so those hooks threw and skipped the rest of the
  handler. Do not copy that call when wiring Codex notifications.
