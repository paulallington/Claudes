# Codex columns

A Codex column runs the normal Codex TUI while Electron main owns a loopback `codex app-server`
used for native thread state.
Code: `lib/codex-app-server.js`, `lib/codex-thread-state.js`, `lib/codex-spawn-ticket.js`,
`lib/codex-spawn.js`, `lib/codex-limits.js`, the `codex:` handlers and the spawn path.
Design: `docs/superpowers/specs/2026-07-12-spawn-codex-design.md` and
`2026-07-12-codex-approval-preset-design.md`.

## Fresh columns

- A fresh managed column attaches as `codex -C <project> --remote ...` and lets the TUI create its
  thread. `-C` is required: a remote app-server otherwise creates the thread under the wrapper's
  cwd, and the cwd-bound claim cannot safely adopt it.
- On Windows the managed TUI runs through the installed Codex Node entrypoint, not `cmd.exe`, so
  shell-active characters that are legal in a project path stay literal.
- Do not pre-create an empty app-server thread and launch `codex resume`: no rollout exists yet.
- A matching fresh `thread/started` must be claimed directly. Do not call `thread/resume` for that
  already-live thread: its rollout does not exist yet, and a transient `no rollout found` response
  must never disable the whole bridge.
- Main registers a short-lived cwd-bound claim, serialises fresh launches for the same normalised
  cwd, adopts the UUID from the broadcast `thread/started` event, and persists it as resume intent.
- Claim timeout or bridge loss is pushed to the renderer and must leave the loading state with an
  explicit retryable warning.

## Resumed columns

- Persisted threads verify that `thread/read` belongs to the expected cwd before attaching with
  `resume`.
- A stale empty UUID that reports `thread not loaded` or `no rollout found` becomes a fresh
  claimed attach.

## Activity and continuity

- A managed column follows native thread status. Running stays active through terminal silence.
  Idle after running signals completion. Input requests and errors signal attention. Repeated
  snapshots do not trigger another alert. Direct terminals still use terminal activity.
- The first usage sample sets the context growth baseline. After compaction the next changed
  sample sets a new baseline.
- Popout and Dock transfer the live terminal ID, managed thread identity and baseline. Losing the
  terminal on wake starts managed preparation again. Named layouts store validated Codex options,
  the working directory and a resumable ID when known. Older layouts recover recognised settings.
- On bridge loss, the column keeps a separate retry ID. Retry verifies the directory again and
  reconnects on demand. Opening a new direct column keeps the retry column intact.
- The project default in Spawn options applies across the project's workspaces. Claude remains
  the default when the setting is absent. Both agents can receive Broadcast.

## Header data and fallback

- Token usage, context-window size, thread status, settings, compaction events and the live
  model/effort/service-tier catalogue stream into the session header.
- Fresh starts can fall back to a direct CLI and the static catalogue. The badge identifies direct
  terminals. A failed resume with an existing thread ID offers Retry first.
- Read Only uses `-a on-request -s read-only`. CLI 0.177.4 rejects the former `untrusted` value.
  Older layouts using that value still resolve to the Read Only preset.
- Approval presets map to Codex flags (`-a` approval, `-s` sandbox, plus a bypass flag).
- Account rate-limit usage is scraped from `rate_limits` in the `~/.codex/sessions` rollout JSONL.

## Headroom

Codex always runs direct, never through Headroom. ChatGPT-subscription Codex ignores
`OPENAI_BASE_URL`, so Headroom is Claude-only.

## Security

- The app-server WebSocket is bound to 127.0.0.1 and bearer-authenticated.
- The raw bearer stays in main. Each PTY receives it over its private stdin control channel, only
  after consuming a short-lived, single-use spawn ticket bound to either the fresh claim or the
  exact resumed thread UUID, plus the normalised cwd and bridge endpoint.
- Never expose or persist the bearer or the fresh claim in renderer, preload or session state.
