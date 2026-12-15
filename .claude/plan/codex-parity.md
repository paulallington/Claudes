# Codex parity evaluation

The first evaluation covers the daily use of Codex as the agent in charge of a column. It follows docs/claude/codex-parity.md in priority order. Keep the worktree unmerged.

## Acceptance checks and files

1. In lib/codex-thread-state.js and renderer.js, native transitions own activity while a managed thread reports status. A quiet running turn stays working past the idle timeout, including seeded prompts. Input requests and errors alert once, completion returns to waiting, and idle snapshots are silent. Context growth follows the first token sample and compaction. Keep terminal detection for direct CLI and Claude.
2. In renderer.js and lib/codex-spawn.js, send validated thread intent through popout and docking, resume after a failed reattach, and restore named layouts through managed preparation. Old layouts with no thread ID start fresh. Save only semantic Codex options. Test with different workspaces and working directories.
3. In main.js, preload.js and renderer.js, allow bridge recovery. Keep the last resumable identity on failure, separate from a live subscription. Offer Retry before a user chooses to start a separate direct session. Preserve the existing missing-rollout path and all cwd, ticket and token checks.
4. In index.html and renderer.js, offer a project default for ordinary Spawn, Add Row, shortcuts, palette and empty projects. Preserve explicit choices and Claude defaults. Broadcast lists live Claude and Codex agents only.
5. Add focused node:test cases in test/ alongside each change and exercise the running Electron app with an isolated test project. Run npm test and review the branch against master.

Follow CLAUDE.md and the AIDP workflow. Keep logic in testable lib/ helpers. Do not touch account settings, client data, global hooks or databases. No merge, push or release. History stays with the plugin. Further steering, integrations, usage and automation work remain in the roadmap.
