# Evaluation Tasks

Backlog derived from the full read-only application evaluation (Fable, 2026-07-12) against v1.9.46.
Grouped by severity. Check items off as they land. See the evaluation for verified-strong areas
not listed here (pty-server token auth, Electron sandbox/CSP, path containment, atomic writes).

## High

- [x] **Wire tests into the release pipeline.** Add `npm test` as a required job in
  `.github/workflows/release.yml` and run it in `release.sh` before tagging. *(fix first)*
- [x] **Harden `release.sh`.** Refuse dirty trees instead of blind `git add -A`; push the branch
  before tagging (or delete the tag on failure) so a failed build never leaves an orphan tag.
- [x] **Verify the macOS update chain (sha256 path).** `build-macos` now writes a `<dmg>.sha256`
  sidecar per DMG and ships it as a release artifact, and the darwin updater fetches + verifies it
  (`lib/update-checksum.js`) before setting `downloadedDmgPath`; a mismatch deletes the file and
  surfaces `update:error`, and releases without a sidecar still update (backward-compatible warning).
  Signing/notarization intentionally deferred (out of scope per maintainer) — the "at minimum verify
  a sha256" bar is met, but this is corruption/single-asset-tamper protection over the same TLS path,
  not a substitute for signing against a full release compromise.
- [x] **WS reconnect backoff + status.** Reconnect now backs off exponentially (`lib/reconnect-backoff.js`:
  1s→30s cap + jitter) instead of a fixed 2s, and after ~4 failed attempts surfaces a persistent
  "Terminal server is down — reconnecting…" toast with a Retry action that clears on reconnect
  (`renderer.js` ws.onclose). Live-port re-fetch + column reattach preserved.
- [ ] **Kill leaves the column's transcript tail polling.** `removeColumn` never calls
  `clawdStopTail` (only `disposeColumnLocalOnly` and one other path do), so a killed column in the
  main window keeps a 150 ms to 1 s poller for the rest of the session. A renderer crash or reload
  also keeps a window's tails until the window closes (found in review, 2026-12-15).
- [ ] **Begin decomposing the monolith.** `renderer.js` (~19.9k lines) and `main.js` (~8.6k lines)
  have 0% direct test coverage. Plan a staged extraction of subsystems into testable modules
  (continue the lib/ pattern). Large effort — plan separately.

## Medium

- [ ] **A hidden window can delay fresh Claude and custom command columns.** The Codex parity
  worktree schedules Codex launches and all PTY transfers without waiting for a frame.
  Other fresh columns still use `requestAnimationFrame`, paused in an occluded window.
  Previously, until a docked column's `reattach` was sent, its resizes and keystrokes were
  dropped by pty-server as not-owner.
- [x] **Docking could restore a project twice.** Dock waits for transfer collection before
  broadcasting the change. Tested both Dock and the native close action with a simulated Codex
  service in Electron. Each kept the original terminal without creating a duplicate.

- [ ] **Widened root for attachment IPC.** `attachments:readImage` (`main.js:2971`) and
  `attachments:reveal` (`main.js:2988`) add `<os.tmpdir()>/claude` — outside `listAllowedRoots()` —
  as a readable/revealable root (`lib/attachment-file-guard.js`), since SendUserFile attachments
  live there. Per-user on Windows, world-writable on POSIX. Realpath containment blocks path
  escapes, and the renderer only ever requests paths it observed in a `SendUserFile` hook or
  transcript record, so the residual risk is another local user who owns `/tmp/claude` planting
  readable images there for the app to pick up. Hardening for later: constrain these handlers to
  paths actually seen in a `SendUserFile` record instead of trusting any path under the directory.
- [ ] **Re-triage deferred security items** (open ~2 months): SSRF in `endpoint:fetchModels`
  (`main.js:1584`), plaintext `dbConnectionString` in automations.json (`main.js:5782`), pty
  `cmd`/`cwd` allow-list, per-connection `reattach` ownership (write/resize/kill are owner-only
  since the column-id fix; any authenticated connection can still take a pty by `reattach`),
  `hooks:configure` consent prompt.
- [ ] **Atomic write for endpoint presets.** `writeEndpoints` uses plain `writeFileSync`
  (`main.js:579-582`) — a crash mid-write loses all presets incl. encrypted tokens. Route through
  `atomicWriteJson`.
- [ ] **Fix READY-port race in `startPtyServer`.** Resolve only on `READY:<port>` (not the 5s
  timeout with stale `ptyActualPort`); buffer stdout line-wise (`main.js:982-987`, `:357`).
- [ ] **Validate cwd on Respawn.** Respawn path (`renderer.js:~4093`) skips the `pathExists` check
  the restore path has (`:3205`) — respawn into a deleted dir fails silently. Add the pre-flight.
- [ ] **Catch config-load / headless-panel IPC rejections.** Add `.catch` on `getProjects`
  (`renderer.js:~1792`), `getStartWithOS` (`:1016`), and headless list/get/run/delete chains
  (`:241-466`) so an IPC failure surfaces instead of silently corrupting the UI.
- [ ] **Voice scraper canary.** `lib/terminal-reply.js:26-31` returns `''` silently on any Claude
  Code TUI restyle. Log once when the parser finds zero blocks in a buffer that clearly has output.
- [x] **Missing-Claude-CLI guidance.** A missing `claude` binary surfaces as `exit code 1`,
  indistinguishable from a crash. Detect and show install guidance. *(Done 2026-12-15: pty-server
  tags the exit `claude-not-found` and re-resolves at each spawn; the column links to the setup page.)*
- [ ] **Restore the e2e suite.** `e2e/merge-surface.spec.ts` references Playwright, which isn't a
  dependency, and no CI job runs it. Add the dep + a CI job, or remove the dead suite.
- [ ] **Test `lib/sync.js`.** The one lib module (315 lines of file mirroring) with no test file.
- [ ] **Move `safeStorage` to the async API before Electron 46.** Electron 45 deprecates
  `safeStorage.isEncryptionAvailable/encryptString/decryptString` (removed in 46); the app logs
  the deprecation at startup. Migrate to `isAsyncEncryptionAvailable/encryptStringAsync/
  decryptStringAsync` (decrypt returns `{ result }`). Touches the ElevenLabs key and endpoint
  tokens, so treat it as a secrets change. Seen 2026-12-13 on the Electron 45 bump.
- [ ] **macOS notifications need a signed build (Electron 42+).** Electron moved macOS
  notifications to `UNNotification`; an unsigned app gets a `failed` event instead of a banner.
  Mac builds are unsigned, so Mac users lose system notifications from v1.9.84. Fix: sign (and
  notarise) the macOS build, or fall back to an in-app toast on `failed`. Unverified on a Mac.
- [ ] **Node `DEP0190` warning at startup.** Something in main spawns a child with `shell: true`
  and an args array ("arguments are not escaped, only concatenated"). Find it (`--trace-deprecation`)
  and pass a single command string or drop `shell`. Seen 2026-12-13.
- [x] **A dev run hijacks the installed app's hooks.** *(Fixed 2026-12-13: dev skips the global hook sync unless `CLAUDES_DEV_HOOKS=1`, which hands them back on quit; `lib/dev-hook-policy.js`.)* On listen, `syncHookPortInSettings`
  (`main.js`, hook-server `listen` callback) rewrites every Claudes hook in `~/.claude/settings.json`
  to its own port and token, and the dev build listens on 53457 (packaged: 53456). Running
  `npm start` beside the installed app therefore points all hooks at the dev instance, and they
  fail once it exits, until the installed app restarts. CLAUDE.md says a dev run leaves the
  installed app alone; it does not. Fix: skip the settings sync when unpackaged (or write a
  separate dev hook set), or re-sync from the packaged app on focus. Seen 2026-12-13.

## Low

- [ ] **Delete duplicate `applyLayoutRatios`.** Defined twice, byte-identical
  (`renderer.js:1648` and `:1717`) — remove one before they diverge.
- [ ] **Reject duplicate pty `create` ids.** `pty-server.js:451` overwrites `ptys.set(id, p)`,
  leaking the old process until quit. Reject an already-existing id.
- [ ] **Tighten `assertInsideAllowedRoots` symlink edge.** Non-existent leaf falls back to a lexical
  containment check (`main.js:434-435`); a symlinked pre-existing parent could escape the roots.
- [ ] **fsync the `.bak` copy + directory** after rename in `lib/config-io.js` (`:10`, `:18`) to
  close the power-loss window on the app's config file.
- [ ] **De-dupe path-key logic** between `lib/voice-transcript-path.js:15` and `lib/sync.js:89`.
- [ ] **Repo cruft.** Remove/relocate `claudes.vbs`, `stats.js`, `screenshot.png`, `banner.png`;
  reconcile the two `before-quit` handlers (`main.js:2493`, `:8535`).
- [ ] **preload listener leaks.** `ipcRenderer.on` wrappers offer no unsubscribe; popout
  re-registration can accumulate listeners.
- [ ] **Document the system-Node requirement** for end users — the app is broken without Node and
  only says so at first terminal spawn. *(2026-12-15: the app now shows a "Node.js not found"
  dialog at launch, with a per-platform install hint. The README still does not mention it.)*
- [ ] **Validate `projectPath` in the project-scoped automation IPCs.** `automations:deleteAllForProject`
  (`main.js:7340`), `:setAllEnabled` (`:7388`), `:export` (`:7671`) and `:import` (`:7817`) call
  `projectPath.replace(...)` on whatever the renderer sends: no type check, and no check that it is a known
  project. A non-string throws; an unknown path matches nothing, but `deleteAllForProject` also removes the
  matched automations' clones and run history, so the check should come first. Pre-existing.

---

# Codex deep audit (GPT-5.6 Sol, max effort, 2026-07-12 against v1.9.49)

Independent read-only pass over first-party JS (`main.js`, `pty-server.js`, `preload.js`,
`lib/*.js`, high-risk `renderer.js` paths). Verdict: **BLOCKED**. Threat model for the security
items is a **compromised/malicious renderer** (XSS/RCE past the sandbox+CSP) — these are the
escalation paths if the first line fails, i.e. defense-in-depth, not drive-by RCE. Findings that
overlapped the tracked backlog above were excluded. The two Criticals were code-verified by Claude;
spot-check the rest against current line numbers before fixing (main.js/renderer.js drift).

## Progress (Codex-verified, tested, shipped)

**v1.9.50** — Critical 1 *same-session* closed (main-owned `authorizedProjectRoots`, seeded pre-renderer, extended only by the native dialog); Critical 2 handler-path clonePath/id + run-dir `../` traversal + symlink escape + `child===parent` + the direct `fs:writeFile` config-write vector closed (sanitiseIsolation/Manager, bounded deletes, `assertInsideParent` realpath, id-preservation, managed-config denylist).

**v1.9.51** — run-history read id validation (traversal); `git:diff` untracked fallback contained; Windows env blocklist case-fold (High #3); atomic snippet writes (Medium #1); sticky-notes/launch:getConfigs/workspace:scrubArtifacts contained to allowed roots (High #7, partial).

### Remaining actions (triaged 2026-07-13 — paused; maintainer prefers NO migrations / breaking changes)

**🟢 Safe — no migration, no breaking change (verify-then-fix when resumed):**
- Medium #4 **tail-IPC interval leak** — stop the per-column 150ms polling interval on `webContents` `destroyed` (+ a generous cap). Pure cleanup. `main.js:3791,3818`, `preload.js:248`.
- High #4 **`file:` navigation lockdown** — block post-load nav to arbitrary local HTML (or exact-match packaged `index.html`). Zero-break *iff* no legit post-load `file:` nav — verify first. `main.js` `will-navigate`.
- High #7 remainder — **headless spawn-dir containment**: add `assertInsideAllowedRoots` to the headless spawn dir. Zero-break *iff* the dir is always an authorized project — verify first.
- Low **interruption-detection gate** — move the resumed-session detection outside the `col.hasUserInput` condition. `renderer.js:646`. Eyeball in UI.

**🔴 Requires a migration or a breaking change (parked per maintainer):**
- Critical 1 *cross-restart* — persisted authorized-roots file + **first-run migration** (config:saveProjects persists + startup seed re-trusts).
- Critical 2 — `agentReposBaseDir` is renderer-settable, so setupAgentClone/manager deletes are unbounded; only closable by **pinning the clone location** (loses "clones anywhere").
- High #1 endpoint tokens to renderer — needs an opaque-id **refactor** of the endpoint-edit flow.
- High #5 external-editor exec — editor allowlist would **reject existing custom editor configs**.
- High #6 sync destination — picker-binding **changes existing sync setups**.
- High #7 remainder — `launch:readEnvFile` / `scanCsproj` are **browse-bound** (restricting breaks "browse anywhere").

**🟡 No migration, but a behavior change needing runtime/feature testing (grey zone):**
- High #8 config-write races — serialize config mutations through one queue (subtle timing change).
- Medium #2 manager-config dropped on create — bug fix that *enables* a dropped feature; touches the clone-setup flow.
- Medium #3 concurrency races — reserve run slots before async prep (changes scheduling behavior).

_Residual security exposure across all parked items is defense-in-depth — it requires a renderer compromise (XSS past sandbox+CSP) to reach. Parking is a reasonable risk posture._

## Codex — Critical

- [x] **Renderer can self-authorize arbitrary FS roots.** *(Same-session fix shipped in v1.9.50; the cross-restart part needs a migration and is parked, see Remaining actions.)* `listAllowedRoots()` trusts every
  persisted `projects[].path`, and `config:saveProjects` accepts the renderer's whole project array
  without proving new paths came from the native picker — add `/` or `C:\`, let it persist, then
  fs/git IPC spans the account. *(Claude-verified: `main.js:407` pushes `p.path` unconditionally.)*
  `main.js:407`, `main.js:1295`, `preload.js:5`. **Fix:** main-owned root authorization; accept new
  roots only via a dedicated native-dialog flow; ignore renderer attempts to add path capabilities.
- [x] **Automation updates reintroduce arbitrary recursive dir deletion.** *(Handler paths fixed in v1.9.50; renderer-settable `agentReposBaseDir` is parked, see Remaining actions.)* `updateAgent`'s
  `safeFields` includes `isolation` (so the renderer sets `clonePath`), which `removeAgent` later
  passes to `rmSync`; manager updates reach `deleteAllForProject` the same way. `addAgent` does
  `Object.assign({id: generateAgentId(), …}, agentConfig)` so `agentConfig.id` **overrides** the
  generated id → `../` traversal in run-history deletion. *(Claude-verified at `main.js:5849,5865`.)*
  `main.js:5837,5849,5865,5896,5944`. **Fix:** generate IDs only in main; never accept `clonePath`
  from the renderer; realpath-check every recursive delete against the clone base immediately before.

## Codex — High

- [ ] **Endpoint secrets leave main, then get stored/logged in plaintext.** `endpoint:get` /
  `endpoint:getEnv` return decrypted creds to the renderer; saved layouts capture the resulting env
  into `projects.json`; endpoint save logs the plaintext form. `main.js:1471,1581,2048`,
  `renderer.js:1166,11890`. **Fix:** keep tokens main-owned, spawn/edit by opaque endpoint ID,
  persist only ID/model in layouts, keep a blank token on edit, drop credential logging.
- [ ] **`git:diff` arbitrary-file-read fallback.** When Git rejects `../../.ssh/id_rsa`, the catch
  path reads `path.join(projectPath, filePath)` uncontained and returns it as an "untracked diff."
  `main.js:2778`. **Fix:** realpath-check the fallback strictly beneath the validated repo root.
- [ ] **Env blocklist is case-sensitive on Windows.** Windows env names are case-insensitive but the
  filter rejects only exact spellings (`NODE_OPTIONS`, `PATH`, `LD_`/`DYLD_`), so `node_options`
  slips through to the spawned CLI. `pty-server.js:139,147,415`. **Fix:** uppercase-canonicalize keys
  before filtering; merge/dedupe env case-insensitively on win32.
- [ ] **`will-navigate` permits any local `file:` URL.** Blocks non-file schemes but allows nav to
  arbitrary local HTML, which keeps the preload bridge but loses the app CSP. `main.js:1014`.
  **Fix:** block all post-load navigation, or exact-match the packaged `index.html` URL + allowed query.
- [ ] **External-editor feature → command execution.** Renderer can set the editor command to e.g.
  `/bin/sh` and invoke it with a renderer-writable project file as arg1; Windows uses `shell:true`.
  `main.js:4917,4947,4984`. **Fix:** store only a main-validated editor exe from a trusted flow,
  reject shells/interpreters, never `shell:true`.
- [ ] **Sync settings = arbitrary transcript exfiltration.** `sync:setSettings` accepts any
  `sourcePath` (incl. UNC/network share); `sync:setProjectExport` copies project JSONLs there without
  tying to a picker selection. `main.js:1374,1398`, `lib/sync.js:143`. **Fix:** main-owned sync-root
  selection, reject UNC/network unless confirmed, accept only the persisted trusted root later.
- [ ] **Several FS/process IPC paths bypass `assertInsideAllowedRoots`.** Sticky-note load/save uses
  `projectPath` directly; `launch:getConfigs` reads under any supplied dir; headless handlers accept
  any existing dir as spawn/write location. `main.js:1939,1980,3280,6676,7194`. **Fix:** validate
  every supplied project path against an exact configured project capability before deriving children.
- [ ] **Debounced vs immediate config writers clobber each other.** Project saves hold a stale
  whole-config snapshot 400ms while sync/editor/update setters read-modify-write the file
  independently; a later flush erases the new setting (or a crash keeps stale projects).
  `main.js:479,494,1319,1374,4984`. **Fix:** serialize all config mutations through one main update
  queue that merges against latest pending state before a single atomic write.

## Codex — Medium

- [ ] **Snippet persistence non-atomic, no recovery.** A crash during `writeFileSync` truncates the
  snippet library; the reader treats it as empty and the next save cements the loss.
  `main.js:691,6709`. **Fix:** `atomicWriteJson` + `readJsonWithRecovery`.
- [ ] **Manager config silently dropped on automation create.** Renderer submits `managerConfig` but
  `automations:create` builds the object without a `manager` field; manager mode survives only later
  edits. `renderer.js:16883,16936`, `main.js:5822`. **Fix:** validate + persist a sanitized manager
  config at creation.
- [ ] **Concurrency/interactive-serialization races across isolated agents.** Slots are checked
  before `await preRunPull` but reserved only after pull+spawn, so concurrent runs all see spare
  capacity / a clear lock. `main.js:7672,7681,7705,7865,7923`. **Fix:** atomically reserve global +
  interactive slots before any async prep; release on every failure path.
- [ ] **Tail IPC can create unbounded 150ms intervals.** Each unique renderer `columnId` starts an
  interval with no per-sender/global cap and no cleanup when its `webContents` dies.
  `main.js:3791,3818`, `preload.js:248`. **Fix:** validate IDs, cap tails per-sender + globally, stop
  sender-owned tails on `destroyed`.

## Codex — Low

- [ ] **Interruption detection wrongly gated on prior input.** Outer condition includes
  `col.hasUserInput`, so the resumed-session-before-keystroke correction the comment promises never
  runs. `renderer.js:646`. **Fix:** move interruption detection outside the `hasUserInput` gate.

---

# Multi-subscription profiles (2026-07-27) — findings from implementation

- [ ] **macOS secondary profiles are guarded, not verified.** `profile:create` refuses on `darwin`
  and the Subscriptions panel disables "Add subscription" there, on the assumption (unproven) that
  the CLI's macOS keychain service `Claude Code-credentials` is not scoped per `CLAUDE_CONFIG_DIR`.
  The experiment (two accounts, two `CLAUDE_CONFIG_DIR`s, inspect the keychain entry) still needs
  running on a Mac. See `docs/superpowers/specs/2026-07-27-multi-subscription-profiles-design.md`
  for the three possible outcomes and what each implies. *(this task)*
- [ ] **Usage modal has no per-profile breakdown.** The sidebar mini usage bar polls and shows every
  profile's usage, but the full Usage modal's detailed breakdown is still Primary-only. Deliberate
  scope cut for this feature, tracked here as a real follow-up rather than silently dropped.
- [ ] **`lib/voice-background.js:19` and `lib/stale-hooks.js:21` throw in the sandboxed renderer.**
  Both do an unconditional `module.exports = {...}` before their `if (typeof window !== 'undefined')`
  block; in the renderer's sandbox (no `require`/`module`) the `module.exports` line throws first, so
  the `window.*` export is never reached and the whole module silently fails to load. Same bug class
  fixed for `lib/profile-resolve.js` in commit `74d3e26` (guard `module.exports` behind
  `typeof module !== 'undefined' && module.exports`, mirroring the existing `typeof window` guard).
  The `node:vm`-sandboxed regression test in `test/profile-resolve.test.js` (loads the file with no
  `module`/`require` in scope and asserts `window.*` is still populated) is the template for a test
  on these two.
- [ ] **`window.alert()` hangs the whole Electron process tree in this renderer.** A blocking
  `alert()`/`confirm()` freezes not just the window but every column's pty I/O behind it, because
  they share the renderer's event loop. A non-blocking `alertDialog()` (and `confirmDialog()`) now
  exists in `renderer.js` for exactly this reason — used by the new Subscriptions panel and profile
  delete flow — but roughly 9 other `alert()` call sites elsewhere in `renderer.js` still use the
  blocking form and remain to be migrated.

---

# Saved chats (2026-12-25), from an independent review

- [x] **A chat still reopening when its project is popped out stays unopened.** If a restore takes longer than the
  20-second hand-over limit, the chat is kept in `sessions.json` and carried as `unopenedChats`, but neither window tries it
  again while another chat is open (`setActiveWorkspace` and the pop-out path skip `restoreSessions`). Nothing is lost: it
  opens on the next restart. **Fix:** retry `unopenedChats` once the transferred columns are attached. Done 2026-12-25: they get one
  more go, and the window handed over from stops opening them.
