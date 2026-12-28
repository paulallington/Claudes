# Project config and session files

## `~/.claudes/projects.json`

Dev runs (unpackaged) use `projects-dev.json`. Each project entry carries:

- `name`, `path`, `columnCount`, `poppedOut`, `popoutBounds`
- `workspaces: []`: array of `{ id, name, createdAt }` sub-workspaces (peers to Primary, rendered
  as indented sub-rows under the project card)
- `activeWorkspaceId: null | "<ws id>"`: the workspace the project last routed to; `null` means
  Primary

`config:saveProjects` has an empty-over-nonempty data-loss guard, and merges on-disk `voice`,
`terminal` and sync state back before persisting (`preserveManagedSettings`). Do not regress
either, or it clobbers settings the user just changed.

## `<project>/.claudes/sessions.json`

```json
{ "sessions": [ ... ], "workspaces": { "<ws id>": { "sessions": [ ... ] } } }
```

- Primary's columns live in the top-level `sessions` array. Each sub-workspace's columns live
  under `workspaces.<id>.sessions`.
- A file with only `{ "sessions": [...] }` is read as Primary with an implicit empty
  `workspaces: {}`. The first save writes the full shape.
- Writes are atomic (same-dir `.tmp`, then rename). Every save loads the file, replaces one
  workspace's part and writes it all back, so **a failed read must never look like an empty file**.
  `lib/session-file.js` retries a locked file for about 1.5 seconds and then rejects; a damaged
  one is moved to `sessions.corrupt-<ts>.json`. A missing project folder rejects too, since an
  unplugged drive looks just like a project that was never saved.
- All changes go through `updateSavedChats` in the renderer, one at a time per project. A save writes
  every workspace waiting in `unsavedChats`, not only its own, so a chat moved between workspaces is
  never missing from both. What a failed save held stays waiting and is tried again after 20 seconds.
  Until then the file is out of date, so `restoreSessions` reads it in turn with the saves
  (`readSavedChatsInTurn`) and adds what's waiting (`withUnsavedChats`), and a
  project with a half-saved move can't be popped out.
- If a restore fails before the layout is complete, the renderer sets `restoreFailed` on that
  workspace, and works out which saved chats aren't open (`state.unopenedChats`) from what it read, or
  on the next save if it couldn't read the file;
  every later save writes them back after the open ones, until they are opened or the project is
  restored in full. The flag travels with a popped-out or docked project (`chatsUnopened` on each
  transferred column), and is set on a workspace that gains a moved column without being opened.

Per-column optional fields:

- `cwd`: the directory the column was spawned in. Omitted when equal to the project root. On
  restore, a value missing on disk falls back to the project root with a console warning
  (checked first with `electronAPI.pathExists`).
- `targetBranch`: detected by the Git tab from the last `gitBranch` value in the Claude CLI
  session JSONL. When set, the Git tab shows branch-relative read-only data (commits,
  ahead/behind, diff vs base) for `targetBranch` instead of the project root's checked-out branch.
  Stage, commit and push are disabled until the user checks out that branch. It is only a hint:
  `autoBindColumnTarget` re-derives it on focus.

## Claude sessions

Detected by scanning `~/.claude/projects/<path-key>/` for `.jsonl` files.

## Files for other programs on this PC

- `--open-chat=<id>` shows a chat that's open (`lib/open-chat.js`). It only moves focus. `--open-automation=<id>`
  opens that automation's page the same way, without running it. If its project isn't open yet it's opened as it is
  from the sidebar, so its saved chats come back too.
  `--open-run=<automation>.<agent>.<when it started, in milliseconds>` opens it at one run. All three need
  Claudes to be running: they're ignored by the launch that starts it.
- `--new-chat=<id>` opens a Claude chat in a project with a message typed in and **never sent**
  (`lib/new-chat.js`, `startNewChat` in main.js, `openNewChat` in renderer.js). The request is
  `~/.claudes/requests/<id>.json`, `{ project, message }`; it's used once and answered in
  `<id>.done.json`. It can't choose a model, folder, permission mode or flag, and characters that
  can't be seen are taken out. A popped-out project gets it in its own window. The message goes to
  pty-server.js as `prefill`, never as an argument: `withPrefill` refuses it on Windows unless Claude is an
  `.exe`, because a batch file goes through cmd.exe, which runs whatever follows an `&`. The answer
  waits until Claude has started with it. The one exception to "never sent": `send: true` with a single line of up to
  200 characters goes to Claude straight away (as `-- <message>`), for a button that says what it will ask.
- `desktop-results.json` holds the last 50 results of automations with "Share results with my
  desktop" ticked (`shareResults`, off by default; `lib/desktop-results.js`). Each says which run it came from
  (`agentId`, `startedAt`, `sessionId`), or null for a manager's. Older ones don't have the three at all.
- `automation-costs.json` holds what automations cost, by day (`lib/automation-costs.js`): each one's runs, the list price
  Claude gave for them, and how many didn't say. A hundred days are kept. Nobody on a subscription is billed for it.
- `plan-limits.json` holds how much of the Claude and Codex limits is used, and when they reset
  (`lib/plan-limits-file.js`), written whenever Claudes looks. The main subscription only.
