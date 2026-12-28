const { app, BrowserWindow, ipcMain, dialog, clipboard, nativeTheme, shell, Tray, Menu, nativeImage, Notification, powerMonitor, safeStorage, screen } = require('electron');
// Allow programmatic audio playback (voice feature) without a user gesture.
// Chromium's default autoplay policy blocks Audio.play() invoked from hook
// events, silently rejecting the play() promise. Must run at require-time,
// before app is ready.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// Avoid GPU shader disk cache, which can corrupt/lock and blank the window after
// an abrupt restart (we hit exactly that). Keeps hardware acceleration on.
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { detectCrossings: detectPlanLimitCrossings } = require('./lib/plan-limit-thresholds');
const { isValidHookToken } = require('./lib/hook-token');
const { fromPopout } = require('./lib/project-groups');
const { devHookPolicy, hasClaudesCommand } = require('./lib/dev-hook-policy');
const { createHookSettings } = require('./lib/hook-settings');
const { nextPollDelay } = require('./lib/poll-backoff');
const { isRelevantRootEvent } = require('./lib/fs-watch-filter');
const { sanitizeRendererLag, formatMainLag, formatRendererLag, MAIN_LAG_RESOLUTION_MS } = require('./lib/perf-line');
const { monitorEventLoopDelay } = require('perf_hooks');
const os = require('os');
const { spawn, execFile, execFileSync } = require('child_process');
const http = require('http');
const { resolveWorktreeCandidates, pathIsDirectory } = require('./lib/path-utils');
const { detectActiveWorktree } = require('./lib/worktree-detect');
const { revealWindow } = require('./lib/window-reveal');
const { parseOpenChat, parseOpenAutomation, parseOpenRun, parsePutAway } = require('./lib/open-chat');
const { parseNewChat, readNewChat } = require('./lib/new-chat');
const { nextQuestions, withoutChat, parseAnswer, keysFor } = require('./lib/chat-questions');
const { findingsApp } = require('./lib/findings-elsewhere');
const { addDesktopResult } = require('./lib/desktop-results');
const { addPlanLimits } = require('./lib/plan-limits-file');
const { costOf, addRunCost } = require('./lib/automation-costs');
const { nextCompacting } = require('./lib/compacting');
const { readSessionsFile } = require('./lib/session-file');
const { isAppPageUrl } = require('./lib/app-navigation');
const { planPtyServerRestart, WINDOW_MS: PTY_RESTART_WINDOW_MS } = require('./lib/pty-restart-policy');
const WorkspaceScrub = require('./lib/workspace-scrub');
const { createColumnIdAllocator } = require('./lib/column-id-allocator');
const { buildTtsRequest, buildVoicesRequest } = require('./lib/voice-request');
const { normalizeVoiceSettings, redactVoiceSettings } = require('./lib/voice-settings');
const { extractSpeakableText, lastAssistantUuid, splitSentences } = require('./lib/voice-text');
const { buildHeadroomProxyArgs } = require('./lib/headroom-env');
const { chooseInstallCommand, FALLBACK_INSTALL_COMMAND } = require('./lib/headroom-install-hint');
const { planHeadroomWatchdog } = require('./lib/headroom-watchdog');
const { columnTranscriptPath, resolveTranscriptPath, isUnderProjectsRoot } = require('./lib/voice-transcript-path');
const { readTail, readSince } = require('./lib/transcript-tail');
const { slimEntries, clearedFrom } = require('./lib/text-view');
const { slimCodex, codexTranscriptPath } = require('./lib/codex-transcript');
const { pictureType, picturePath } = require('./lib/picture-type');
const { isReallyInside, isPlainFolder, realLocalPath } = require('./lib/real-path');
const { upsertPersonalityBlock, extractPersonalityBlock } = require('./lib/voice-personality');
const { atomicWriteJson, readJsonWithRecovery, readJsonOrThrow } = require('./lib/config-io');
const { buildExploreAgentFile, EXPLORE_AGENT_REL } = require('./lib/explore-agent');
const { tagBackgroundEvent } = require('./lib/voice-background');
const { createHeadlessCheck } = require('./lib/outside-headless');
const { projectIsQuiet } = require('./lib/voice-projects');
const { resolveProjectMcpSpawn, matchesProjectScope } = require('./lib/mcp-project');
const { parseMcpListOutput, buildMcpAllowlist, mergeSettingsKey, isConnectorName, connectorLabels, cleanConnectorLabel } = require('./lib/mcp-connectors');
const WebSocket = require('ws');
const {
  buildInteractiveArgs,
  interactiveSuffix,
  stripAnsi: stripAnsiTui,
  denoiseInteractive,
  capTail,
  resolveMcpSelection,
  filterMcpDefs
} = require('./lib/interactive-scheduled');
const { appendWithRotation } = require('./lib/voice-debug-log');
const { codexLookupCommand, parseWhichOutput, isCodexThreadId } = require('./lib/codex-spawn');
const { parseCodexRateLimits, pickLatestRolloutPath } = require('./lib/codex-limits');
const { parseChecksumFile, checksumsMatch } = require('./lib/update-checksum');
const { resolveProfile, profileClaudeRoot, PRIMARY_ID } = require('./lib/profile-resolve');
const { extractSeedClaudeJson } = require('./lib/profile-seed');
const CodexWatchJobs = require('./lib/codex-watch-jobs');
const CodexWatchLog = require('./lib/codex-watch-log');
const CodexWatchTail = require('./lib/codex-watch-tail');
const { CodexAppServerService, REMOTE_TOKEN_ENV_NAME } = require('./lib/codex-app-server');
const { codexInput } = require('./lib/text-compose');
const { listCommands, isTrusted } = require('./lib/claude-commands');
const { createSpawnTicketStore } = require('./lib/codex-spawn-ticket');
const { checkAttachmentPath, checkAttachmentOpenPath, checkAttachmentContainment } = require('./lib/attachment-file-guard');
const FindingsStore = require('./lib/findings-store');
const AutomationSidebarView = require('./lib/automation-sidebar-view');
const { isFresh: statIsFresh } = require('./lib/stat-cache');
const { promptBlocks, claimAnswers, tooLongForCommandLine } = require('./lib/findings-resolution-injection');
const https = require('https');

// GUI launches don't inherit the user's shell PATH, so tools installed to
// user-local dirs are invisible to every spawn/execFile. On macOS
// (Dock/Finder) launchd hands us a minimal `/usr/bin:/bin:/usr/sbin:/sbin`
// that omits Homebrew, ~/.local/bin, nvm, etc. On Windows a Start-menu /
// installed launch likewise lacks `~/.local/bin` (where pip/pipx/uv drop
// console scripts like headroom.exe). Either way `which claude`/`headroom`
// returns nothing and the spawn ENOENTs (e.g. headless runs produce "no
// output"). Fix it once at process start so EVERY subsequent spawn/execFile
// inherits a real PATH.
{
  const extras = process.platform === 'win32'
    ? [
        path.join(os.homedir(), '.local', 'bin'),                    // pip --user / uv tool / modern pipx (headroom.exe lives here)
        path.join(os.homedir(), '.claude', 'bin'),
        process.env.APPDATA && path.join(process.env.APPDATA, 'Python', 'Scripts'), // pip --user (roaming) on some setups
        path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Scripts'),
        process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'), // winget shims
      ].filter(Boolean)
    : [
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/usr/bin',
        '/bin',
        path.join(os.homedir(), '.local/bin'),
        path.join(os.homedir(), '.volta/bin'),
        path.join(os.homedir(), '.fnm'),
        path.join(os.homedir(), 'bin'),
        path.join(os.homedir(), '.claude/bin'),
      ];
  if (process.platform !== 'win32') {
    // python.org / Xcode `pip install --user` drops console scripts into
    // ~/Library/Python/<ver>/bin (framework Python), not ~/.local/bin — so
    // Headroom can be missed on macOS too. Enumerate the version dirs like
    // findSystemNode() does for nvm.
    try {
      const pyBase = path.join(os.homedir(), 'Library', 'Python');
      for (const v of fs.readdirSync(pyBase)) {
        extras.push(path.join(pyBase, v, 'bin'));   // e.g. ~/Library/Python/3.12/bin
      }
    } catch { /* not macOS / no framework-python user installs */ }
  }
  const have = new Set((process.env.PATH || '').split(path.delimiter).filter(Boolean));
  const missing = extras.filter((p) => !have.has(p));
  if (missing.length) {
    process.env.PATH = [process.env.PATH || '', ...missing].filter(Boolean).join(path.delimiter);
  }
}

// Cross-platform persistent diagnostic logger. Writes lifecycle/quit/crash
// events to a per-OS app-log path so we can investigate intermittent freezes
// (the user can force-quit and the trail still survives).
//
//   macOS:   ~/Library/Logs/Claudes/claudes.log
//   Windows: %LOCALAPPDATA%\Claudes\Logs\claudes.log
//   Linux:   ~/.local/state/Claudes/logs/claudes.log
//
// app.getPath('logs') would resolve these for us but isn't safe to call before
// 'ready'; we want logging during early startup, so we hand-roll the path.
function diagLogDir() {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Logs', 'Claudes');
  }
  if (process.platform === 'win32') {
    // %LOCALAPPDATA% is set on every supported Windows; fall back to the
    // standard path if it isn't, so packaged installs without that env still
    // get a usable directory.
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'Claudes', 'Logs');
  }
  // Linux / others: XDG state dir, with a sensible fallback.
  const xdgState = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(xdgState, 'Claudes', 'logs');
}
let diagLogStream = null;
let diagLogFilePath = null;
function diagLogInit() {
  try {
    const dir = diagLogDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'claudes.log');
    // Roll if >5MB so the file doesn't grow forever.
    try {
      const st = fs.statSync(file);
      if (st.size > 5 * 1024 * 1024) {
        try { fs.unlinkSync(file + '.old'); } catch {}
        fs.renameSync(file, file + '.old');
      }
    } catch {}
    diagLogStream = fs.createWriteStream(file, { flags: 'a' });
    diagLogFilePath = file;
    diagLogStream.write(`\n=== ${new Date().toISOString()} Claudes launch pid=${process.pid} platform=${process.platform} ===\n`);
  } catch (e) {
    // Logging is best-effort — never let it break startup.
    console.error('[diagLog] init failed:', e && e.message);
  }
}
function diagLog(...args) {
  const line = args.map((a) => (typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(' ');
  console.log(line);
  if (diagLogStream) {
    try { diagLogStream.write(new Date().toISOString() + ' ' + line + '\n'); } catch {}
  }
}
diagLogInit();

// Headroom CLI detection. We probe the `headroom` binary once at startup and
// cache the result so the renderer can offer the "spawn with Headroom" option
// only when it's actually installed. PATH is normalized above, so a
// ~/.local/bin/headroom resolves here.
let headroomStatus = { installed: false, version: null };
// Push the resolved status to every open window. The renderer reads status once
// at boot, but the probe below is async (Python startup is ~0.5-3s), so the
// renderer usually reads {installed:false} before it finishes. Broadcasting on
// resolve lets late-arriving results re-render the "Use Headroom" checkbox.
function broadcastHeadroomStatus() {
  BrowserWindow.getAllWindows().forEach((w) => {
    try { if (!w.isDestroyed()) w.webContents.send('headroom:status-changed', headroomStatus); } catch { /* ignore */ }
  });
}
let _headroomProbeTimer = null;
let _headroomProbeTries = 0;
function markHeadroomInstalled(version, viaBinary) {
  const wasInstalled = headroomStatus.installed;
  headroomStatus = { installed: true, version: version || headroomStatus.version || null };
  broadcastHeadroomStatus();
  if (_headroomProbeTimer) { clearTimeout(_headroomProbeTimer); _headroomProbeTimer = null; }
  if (!wasInstalled) {
    if (viaBinary) maybeAutoUpdateHeadroom(); // update needs a resolvable binary
    maybeAutoStartHeadroom();                 // no-op unless opted in / already up
    startHeadroomWatchdog();                  // supervise a frozen ("up but silent") proxy
  }
}
// If the first probe misses, retry a few times — the binary may become
// resolvable, or (more usefully) the user may start their proxy after launch,
// at which point the /health fallback below will detect it.
function scheduleHeadroomReprobe() {
  if (headroomStatus.installed || _headroomProbeTimer || _headroomProbeTries >= 6) return;
  _headroomProbeTimer = setTimeout(() => { _headroomProbeTimer = null; probeHeadroom(); }, 20000);
}
function probeHeadroom() {
  _headroomProbeTries++;
  diagLog('[headroom] probing #' + _headroomProbeTries + ' (PATH has .local: ' + String((process.env.PATH || '').toLowerCase().includes('.local')) + ')');
  try {
    // shell:true on Windows so PATHEXT resolves .cmd/.bat shims (pipx/uv put a
    // headroom.exe, but some setups use script shims). Longer timeout because a
    // cold `headroom --version` can pull in heavy imports before printing.
    execFile('headroom', ['--version'], { timeout: 8000, windowsHide: true, shell: process.platform === 'win32' }, async (err, stdout) => {
      if (!err) {
        const out = (stdout || '').trim();
        // stdout looks like "headroom, version 0.29.0" — pull out the version.
        const m = out.match(/version\s+([0-9][\w.\-]*)/i);
        diagLog('[headroom] probe ok: version=' + (m ? m[1] : (out || '?')));
        markHeadroomInstalled(m ? m[1] : (out || null), true);
        return;
      }
      diagLog('[headroom] version probe failed:', err && (err.code || err.message));
      // Fallback: if the proxy is answering on /health, headroom is unambiguously
      // installed — even when the binary isn't resolvable on the app's PATH. This
      // fixes the "not installed" while a proxy is clearly running case.
      let healthy = false;
      try { healthy = await probeHeadroomHealth(); } catch { /* ignore */ }
      if (healthy) { diagLog('[headroom] detected via /health fallback'); markHeadroomInstalled(null, false); return; }
      broadcastHeadroomStatus(); // confirm not-installed to the renderer
      scheduleHeadroomReprobe();  // …but keep trying, in case it appears later
    });
  } catch {
    // Never let a probe failure block startup.
    scheduleHeadroomReprobe();
  }
}

// Silent, once-per-launch Headroom auto-update. Only runs when the binary is
// installed (chained from probeHeadroom's success path) AND the user's global
// `useHeadroom` toggle is on. `headroom update -y` checks PyPI and exits in
// ~1-2s when already current, only reinstalling on a newer release, so it's
// cheap to run on every launch. Fully non-blocking — never delays startup.
function maybeAutoUpdateHeadroom() {
  try {
    const cfg = readConfig();
    // Only bother users who actually opted into Headroom.
    if (!cfg || !cfg.useHeadroom) return;
    execFile('headroom', ['update', '-y'], { timeout: 300000 }, (err, stdout, stderr) => {
      // ENOENT / network failure / refused install type / timeout — never crash.
      if (err) {
        console.warn('[headroom] auto-update failed:', err.message);
        return;
      }
      console.log('[headroom] auto-update:', ((stdout || '').trim().split('\n').pop() || '').trim());
      // Re-probe so headroomStatus.version reflects any upgrade we just applied.
      execFile('headroom', ['--version'], { timeout: 4000 }, (verErr, verOut) => {
        if (verErr) return;
        const out = (verOut || '').trim();
        const m = out.match(/version\s+([0-9][\w.\-]*)/i);
        headroomStatus = { installed: true, version: m ? m[1] : (out || null) };
        // Push the (possibly bumped) version so the UI reflects the upgrade.
        broadcastHeadroomStatus();
      });
    });
  } catch {
    // Never let auto-update block or crash startup.
  }
}

// Lightweight perf instrumentation. Every PERF_SAMPLE_MS we ask Electron
// for per-process CPU/memory and log a single line. Hook traffic is
// counted between samples so we can see throughput.
//
// To read each [perf] line: "tails=N hooks=H ... mainLag=a/b/c | rLag=...
// | Browser cpu=X% mem=YMB; Renderer cpu=X% mem=YMB; …". Sustained high CPU
// on one process points at where to look (Browser = Electron main;
// Renderer = the window's UI).
//   mainLag=p50/p99/max   main-process event-loop delay in ms over the window,
//                         beyond the 20ms sampling tick (perf_hooks histogram).
//                         Windows timer granularity (~15.6ms) still adds
//                         baseline noise, so p99/max are the useful figures.
//   rLag=p50/p99/max      renderer event-loop lag in ms, sent by the renderer
//   lt=<n>/<ms>ms         renderer long tasks: count / total duration
//   echo=p50/p99/max(n=)  keystroke-to-terminal-echo latency in ms, n samples
//   termKB                terminal output bytes written in the window
// The rLag segment only appears when a renderer snapshot arrived since the
// previous sample (the renderer sends one every 15 s via perf:rendererLag).
const PERF_SAMPLE_MS = 15_000;
const mainLagHist = monitorEventLoopDelay({ resolution: MAIN_LAG_RESOLUTION_MS });
let perfRendererLag = null;  // latest sanitized snapshot, cleared once logged
let perfHookCount = 0;
let perfFsEvents = 0;        // raw fs.watch callbacks
let perfCtxReads = 0;        // session:contextTokens IPC handler calls (cache + miss)
function incrPerfHook() { perfHookCount++; }
function incrPerfFsEvent() { perfFsEvents++; }
function incrPerfCtxRead() { perfCtxReads++; }
function perfSample() {
  try {
    const metrics = (typeof app !== 'undefined' && app.getAppMetrics) ? app.getAppMetrics() : [];
    const procs = metrics.map((m) => {
      const cpu = m.cpu && typeof m.cpu.percentCPUUsage === 'number' ? m.cpu.percentCPUUsage.toFixed(1) : '?';
      const memMB = m.memory && m.memory.workingSetSize ? Math.round(m.memory.workingSetSize / 1024) : '?';
      // type values: Browser, Renderer, GPU, Utility, Tab, Zygote
      const label = m.type + (m.name ? ('/' + m.name.replace(/\s+/g, '')) : '');
      return label + ' cpu=' + cpu + '% mem=' + memMB + 'MB';
    });
    const cols = (typeof clawdTails !== 'undefined' && clawdTails.size) || 0;
    const ctxStats = (typeof sampleAndResetReadStats === 'function') ? sampleAndResetReadStats() : { fullReads: 0, bytesRead: 0 };
    const ctxMB = ctxStats.bytesRead >= 1024 * 1024
      ? (ctxStats.bytesRead / (1024 * 1024)).toFixed(1) + 'MB'
      : Math.round(ctxStats.bytesRead / 1024) + 'KB';
    diagLog('[perf] tails=' + cols
      + ' hooks=' + perfHookCount
      + ' fsEvents=' + perfFsEvents
      + ' ctxReads=' + perfCtxReads + '/' + ctxStats.fullReads + 'full(' + ctxMB + ')'
      + formatMainLag(mainLagHist, MAIN_LAG_RESOLUTION_MS)
      + formatRendererLag(perfRendererLag)
      + ' | ' + procs.join('; '));
  } catch (err) {
    diagLog('[perf] sample failed:', err && err.message);
  }
  mainLagHist.reset();
  perfRendererLag = null;
  perfHookCount = 0;
  perfFsEvents = 0;
  perfCtxReads = 0;
}
// Schedule once app is ready so getAppMetrics has the full process tree.
if (typeof app !== 'undefined') {
  ipcMain.on('perf:rendererLag', (event, snap) => {
    // Popouts load index.html and report too; only the main window's snapshot
    // belongs in the [perf] line.
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
    // Untrusted renderer payload: keep only known, clamped numeric fields.
    const clean = sanitizeRendererLag(snap);
    if (clean) perfRendererLag = clean;
  });
  app.whenReady().then(() => {
    mainLagHist.enable();
    setInterval(perfSample, PERF_SAMPLE_MS).unref();
    // First sample after 5s — lets startup quiesce before we baseline.
    setTimeout(perfSample, 5000).unref();
  });
}

// Surface uncaught failures so silent crashes leave a trail on disk.
process.on('uncaughtException', (err) => {
  diagLog('[crash] uncaughtException:', err && (err.stack || err.message || String(err)));
});
process.on('unhandledRejection', (reason) => {
  diagLog('[crash] unhandledRejection:', reason && (reason.stack || reason.message || String(reason)));
});

// Per-launch auth token for the local pty-server WebSocket. Generated fresh
// each time Electron starts, passed to pty-server via env, and handed to the
// renderer via IPC. The renderer presents it as a Sec-WebSocket-Protocol on
// connect; pty-server rejects the handshake if it doesn't match. Without
// this, any local process (including any web page in any browser) could
// connect to 127.0.0.1:<ptyPort> and spawn arbitrary commands as the user.
const PTY_AUTH_TOKEN = crypto.randomBytes(32).toString('hex');
// Main owns the Codex app-server capability. It is passed only to the trusted
// PTY sidecar, which injects it for an exact managed Codex resume command.
// The renderer receives the env variable name, never this value.
const CODEX_BRIDGE_TOKEN = crypto.randomBytes(32).toString('hex');

// Per-launch token gating the local hook HTTP server (POST /hook). Without this,
// any local process — including a JS payload running in any browser tab — could
// fabricate a hook event that gets forwarded into the renderer over IPC, which
// is exactly the cross-process attack surface Electron CSP doesn't cover.
// Token is included in the curl command we write into the user's settings.json,
// re-synced on every launch (same flow as the port). Re-syncs cost one file
// write at startup, which is negligible.
//
// Persisted across launches: a per-launch-random token would be rotated on every
// restart/auto-update, which silently breaks the hooks of every ALREADY-RUNNING
// claude session (they cached the old token and Claude Code never re-reads it),
// stopping voice/activity until respawn. Persist it so a restart keeps the same
// token and running sessions keep working. Dev and packaged builds use separate
// files (they run separate hook servers on separate ports).
const HOOK_AUTH_TOKEN = (function loadOrCreateHookToken() {
  const dir = path.join(os.homedir(), '.claudes');
  const file = path.join(dir, app.isPackaged ? 'hook-token' : 'hook-token-dev');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (isValidHookToken(existing)) return existing;
  } catch (e) { /* missing/unreadable — fall through to generate */ }
  const token = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, token, { mode: 0o600 });
  } catch (e) { /* best-effort persist; token still works for this launch */ }
  return token;
})();

// Set appUserModelId early so Windows uses a consistent taskbar icon across restarts
app.setAppUserModelId('com.thecodeguy.claudes');

let mainWindow;
let tray;
let isQuitting = false;
let hookServer;
let hookServerPort;
let lastBoundHookPort; // survives hookServerPort being reset at shutdown
const ptyPort = app.isPackaged ? 3456 : 3457;     // preferred pty port
let ptyActualPort = ptyPort;                       // updated from the pty-server's READY:<port> line, which may differ if it fell back to an OS-assigned port
let ptyRestartTimestamps = [];                     // rolling record of crash-recovery restarts (see lib/pty-restart-policy)
const PACKAGED_HOOK_PORT = 53456;
const hookServerListenPort = app.isPackaged ? PACKAGED_HOOK_PORT : 53457;
// Whether this instance may write the user's global ~/.claude/settings.json hooks
// (dev builds must not re-point the installed app's hooks unless opted in).
const HOOK_POLICY = devHookPolicy({ isPackaged: app.isPackaged, env: process.env });
const DEV_HOOKS_REFUSAL = "The dev build doesn't change your Claude hooks. Start it with CLAUDES_DEV_HOOKS=1 to test hooks.";
let ptyServerProcess;
let codexAppServer = null;
let codexStartingService = null;
let codexBridgeRemoteUrl = '';
let codexBridgeStartPromise = null;
const codexSpawnTicketStore = createSpawnTicketStore();
const ptyControlAcks = new Map();

const CONFIG_DIR = path.join(os.homedir(), '.claudes');
// Dev builds use a separate projects file so running dev alongside an
// installed production instance doesn't let the two fight over the same
// config (last-write-wins → surprising "deleted project came back" bugs).
const CONFIG_FILE = path.join(CONFIG_DIR, app.isPackaged ? 'projects.json' : 'projects-dev.json');
const LOOPS_FILE = path.join(CONFIG_DIR, app.isPackaged ? 'loops.json' : 'loops-dev.json');
const LOOPS_RUNS_DIR = path.join(CONFIG_DIR, app.isPackaged ? 'loop-runs' : 'loop-runs-dev');
const AUTOMATIONS_FILE = path.join(CONFIG_DIR, app.isPackaged ? 'automations.json' : 'automations-dev.json');
const AUTOMATIONS_RUNS_DIR = path.join(CONFIG_DIR, app.isPackaged ? 'automation-runs' : 'automation-runs-dev');
const FINDINGS_FILE = path.join(CONFIG_DIR, app.isPackaged ? 'findings.json' : 'findings-dev.json');
const AUTOMATION_COSTS_FILE = path.join(CONFIG_DIR, app.isPackaged ? 'automation-costs.json' : 'automation-costs-dev.json');
const DESKTOP_RESULTS_FILE = path.join(CONFIG_DIR, app.isPackaged ? 'desktop-results.json' : 'desktop-results-dev.json');
const AGENTS_DIR_DEFAULT = path.join(CONFIG_DIR, app.isPackaged ? 'agents' : 'agents-dev');
const ENDPOINTS_FILE = path.join(CONFIG_DIR, app.isPackaged ? 'endpoints.json' : 'endpoints-dev.json');
const PROFILES_FILE = path.join(CONFIG_DIR, app.isPackaged ? 'profiles.json' : 'profiles-dev.json');
const PROFILES_DIR = path.join(CONFIG_DIR, app.isPackaged ? 'profiles' : 'profiles-dev');
const SNIPPETS_FILE = path.join(CONFIG_DIR, app.isPackaged ? 'snippets.json' : 'snippets-dev.json');
const MCP_CONNECTORS_FILE = path.join(CONFIG_DIR, app.isPackaged ? 'mcp-connectors.json' : 'mcp-connectors-dev.json');
const VOICE_DEBUG_LOG = path.join(CONFIG_DIR, app.isPackaged ? 'voice-debug.log' : 'voice-debug-dev.log');

// Per-spawn scoped MCP config files are short-lived (written just before a
// column spawns, read once by the Claude CLI via --mcp-config). Stale files
// can accumulate if the app crashes mid-spawn; sweep anything older than an
// hour at boot so MCP_TMP_DIR doesn't grow unbounded.
const MCP_TMP_DIR = path.join(CONFIG_DIR, app.isPackaged ? 'mcp-tmp' : 'mcp-tmp-dev');

function sweepMcpTmp() {
  try {
    if (!fs.existsSync(MCP_TMP_DIR)) return;
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const name of fs.readdirSync(MCP_TMP_DIR)) {
      const p = path.join(MCP_TMP_DIR, name);
      try {
        if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
      } catch (_) { /* ignore individual file errors */ }
    }
  } catch (_) { /* ignore */ }
}

// --- Path containment ---
//
// Many IPC handlers accept renderer-supplied paths. Without containment, any
// renderer compromise (XSS, malicious paste, future bug) can read or write
// any file the desktop user can — ssh keys, browser cookies, system files.
// `assertInsideAllowedRoots` resolves the input and verifies it sits within
// one of:
//   - any project root the user has explicitly added (config.projects[].path)
//   - ~/.claudes/                 (this app's config)
//   - ~/.claude/                  (Claude CLI's data — sessions, history)
// Symlink escapes are blocked via realpath when the target exists.
// Filesystem roots the user has authorized for fs/git IPC access. A path is
// authorized only if it was already on disk at startup (a pre-existing project,
// seeded once below BEFORE the renderer loads) or the user picked it through the
// native directory dialog this session. `config:saveProjects` persists whatever
// project array the renderer sends, so WITHOUT this gate a compromised renderer
// could add `/` (or `C:\`) as a project and then use the fs/git IPC to read every
// file the user can. Membership here — not mere presence in config.projects —
// is what grants access; unauthorized persisted paths are ignored.
const authorizedProjectRoots = new Set();
let authorizedRootsSeeded = false;
function seedAuthorizedProjectRoots() {
  if (authorizedRootsSeeded) return;
  authorizedRootsSeeded = true;
  try {
    const cfg = readConfig();
    if (cfg && Array.isArray(cfg.projects)) {
      for (const p of cfg.projects) {
        if (p && typeof p.path === 'string' && p.path) authorizedProjectRoots.add(path.resolve(p.path));
      }
    }
  } catch { /* ignore — only the built-in roots stay authorized */ }
}
function authorizeProjectRoot(dir) {
  if (typeof dir === 'string' && dir) authorizedProjectRoots.add(path.resolve(dir));
}
function listAllowedRoots() {
  const roots = [path.resolve(CONFIG_DIR), path.resolve(path.join(os.homedir(), '.claude'))];
  try {
    const cfg = readConfig();
    if (Array.isArray(cfg.projects)) {
      for (const p of cfg.projects) {
        if (p && typeof p.path === 'string' && p.path) {
          const resolved = path.resolve(p.path);
          if (authorizedProjectRoots.has(resolved)) roots.push(resolved);
        }
      }
    }
  } catch { /* fall through with built-in roots */ }
  return roots;
}
function isInsideRoot(target, root) {
  // Case-insensitive containment check on win32 to match the FS contract.
  const tNorm = process.platform === 'win32' ? target.toLowerCase() : target;
  const rNorm = process.platform === 'win32' ? root.toLowerCase() : root;
  if (tNorm === rNorm) return true;
  const sep = rNorm.endsWith(path.sep) ? '' : path.sep;
  return tNorm.startsWith(rNorm + sep);
}
function assertInsideAllowedRoots(input) {
  if (typeof input !== 'string' || !input) throw new Error('refused: empty path');
  // Reject UNC paths outright — they are network locations and a renderer
  // should never need to push the app at one.
  if (/^\\\\/.test(input) || /^\/\//.test(input)) throw new Error('refused: UNC path');
  let resolved = path.resolve(input);
  // If the path exists and is a symlink (or under one), realpath will reveal
  // the true target so we can check containment against the real FS location.
  try { resolved = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved); }
  catch { /* doesn't exist yet (e.g. write-then-create) — that's ok */ }
  const roots = listAllowedRoots();
  for (const r of roots) {
    if (isInsideRoot(resolved, r)) return resolved;
  }
  throw new Error('refused: path outside allowed roots');
}

// --- Config ---

function ensureConfigDir() {
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
  }
}

function readConfig() {
  ensureConfigDir();
  const { data, recovered } = readJsonWithRecovery(CONFIG_FILE);
  const cfg = (data && typeof data === 'object') ? data : { projects: [], activeProjectIndex: -1 };
  // Drop any corrupt null entries (can appear from a failed drag-reorder splice).
  if (Array.isArray(cfg.projects)) {
    cfg.projects = cfg.projects.filter((p) => p && typeof p === 'object');
  } else {
    cfg.projects = [];
  }
  if (recovered) cfg._recovered = true;
  return cfg;
}

function writeConfig(config) {
  ensureConfigDir();
  if (config && config._recovered) { try { delete config._recovered; } catch (e) {} } // never persist the transient flag
  atomicWriteJson(CONFIG_FILE, textSettings.applyTo(config));
}

// The renderer calls saveProjects on every drag/resize/tab tweak, which previously
// hit fs.writeFileSync on every event. Debounce so we coalesce bursts into a single
// write, and flush synchronously on quit so nothing is lost.
const CONFIG_WRITE_DEBOUNCE_MS = 400;
let pendingConfig = null;
let pendingConfigTimer = null;

const textSettings = require('./lib/text-settings').createTextSettings({ read: readConfig, write: writeConfig });

// voice + terminal are written immediately by their own IPC handlers; the renderer's
// projects config holds a stale copy, so a debounced projects/layout save would clobber
// them. Re-read the authoritative on-disk values just before persisting.
function preserveManagedSettings(cfg) {
  if (!cfg) return cfg;
  try {
    const onDisk = readConfig();
    if (onDisk) {
      if (onDisk.voice !== undefined) cfg.voice = onDisk.voice;
      if (onDisk.terminal !== undefined) cfg.terminal = onDisk.terminal;
      // layouts:save/delete write immediately, even during a queued resize.
      const projects = new Map(onDisk.projects.map(p => [p.path, p]));
      for (const project of cfg.projects || []) {
        const saved = project && projects.get(project.path);
        if (saved && Array.isArray(saved.layouts)) project.layouts = saved.layouts;
        // Only voice:setProject changes these, so a window with an old copy can't turn a project's voice back on.
        for (const field of project ? ['voiceOn', 'voiceMuted', 'passOn'] : []) {
          if (saved && saved[field] !== undefined) project[field] = saved[field];
          else delete project[field];
        }
      }
    }
  } catch (e) {}
  return cfg;
}

function scheduleWriteConfig(config) {
  // Once quit has begun, late writes (e.g. a popout's debounced bounds-save
  // firing after flushPendingConfig) must not strip the cleanShutdown marker
  // and must go to disk immediately — the event loop may not get another tick.
  if (isQuitting) {
    if (config) config.cleanShutdown = true;
    try { writeConfig(preserveManagedSettings(config)); } catch (err) { console.error('writeConfig (quitting) failed:', err); }
    return;
  }
  pendingConfig = config;
  if (pendingConfigTimer) return;
  pendingConfigTimer = setTimeout(() => {
    pendingConfigTimer = null;
    const cfg = pendingConfig;
    pendingConfig = null;
    if (cfg) {
      try { writeConfig(preserveManagedSettings(cfg)); } catch (err) { console.error('writeConfig failed:', err); }
    }
  }, CONFIG_WRITE_DEBOUNCE_MS);
}

function flushPendingConfig() {
  if (pendingConfigTimer) { clearTimeout(pendingConfigTimer); pendingConfigTimer = null; }
  if (pendingConfig) {
    const cfg = pendingConfig;
    pendingConfig = null;
    try { writeConfig(preserveManagedSettings(cfg)); } catch (err) { console.error('writeConfig failed:', err); }
  }
}

// --- Endpoint Presets ---
//
// Each preset is one of:
//   { id, name, baseUrl, authToken: { encrypted: <b64> }, model }     // normal case
//   { id, name, baseUrl, authToken: { plain: <string> }, model }      // safeStorage unavailable
// The "Anthropic (cloud)" default is synthetic — never persisted.
//
// Endpoints live in their own file (ENDPOINTS_FILE), not projects.json. The
// renderer round-trips projects.json wholesale on every project edit; if we
// stored endpoints there too, those writes would clobber any preset added
// outside the renderer's view.

function encryptToken(plain) {
  if (!plain) return { plain: '' };
  if (safeStorage.isEncryptionAvailable()) {
    return { encrypted: safeStorage.encryptString(plain).toString('base64') };
  }
  return { plain };
}

// Exposed to the renderer so the endpoint-presets UI can warn the user when
// tokens will be stored plaintext (typical on Linux without a keyring, or in
// headless WSL). Backed by Electron's safeStorage — DPAPI on win32, Keychain
// on darwin, libsecret on Linux when present.
ipcMain.handle('security:isTokenStorageEncrypted', () => {
  try { return safeStorage.isEncryptionAvailable(); }
  catch { return false; }
});

function decryptToken(stored) {
  if (!stored) return '';
  if (typeof stored === 'string') return stored;
  if (stored.plain != null) return stored.plain;
  if (stored.encrypted) {
    try {
      return safeStorage.decryptString(Buffer.from(stored.encrypted, 'base64'));
    } catch {
      return '';
    }
  }
  return '';
}

function readEndpoints() {
  ensureConfigDir();
  try {
    const raw = fs.readFileSync(ENDPOINTS_FILE, 'utf8');
    const data = JSON.parse(raw);
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.endpoints)) return data.endpoints;
    return [];
  } catch {
    return [];
  }
}

function writeEndpoints(list) {
  ensureConfigDir();
  fs.writeFileSync(ENDPOINTS_FILE, JSON.stringify({ endpoints: list }, null, 2), 'utf8');
}

function getEndpointById(id) {
  if (!id) return null;
  const list = readEndpoints();
  return list.find((e) => e && e.id === id) || null;
}

function buildEndpointEnv(endpointId, modelOverride) {
  const preset = getEndpointById(endpointId);
  if (!preset) return null;
  const token = decryptToken(preset.authToken);
  // Per-project model override (set by the endpoint model dropdown in the
  // spawn options) takes precedence over the preset's default model.
  const model = (modelOverride && String(modelOverride).trim()) || preset.model || '';
  // ANTHROPIC_AUTH_TOKEN must be set to *something* — if it's empty or missing
  // the Claude CLI falls back to the user's real Anthropic credentials and
  // sends them to whatever local server we've pointed it at. A dummy value
  // keeps it honest. LM Studio (and other local servers without auth) will
  // accept any string.
  const authToken = token || 'no-auth';
  // URL-embedded creds (e.g. https://user:pass@ngrok-tunnel/) must be lifted
  // out: undici (used by Claude CLI's internal fetch) refuses URLs with
  // userinfo. Forward them as a Basic auth header via ANTHROPIC_CUSTOM_HEADERS.
  //
  // Auth header conflict: ANTHROPIC_AUTH_TOKEN makes Claude emit
  // `Authorization: Bearer ...`. If we also set Basic via custom headers, the
  // proxy sees two Authorization values and 401s. Switch the upstream auth to
  // ANTHROPIC_API_KEY (sent as `x-api-key`, not `Authorization`) when URL
  // creds are present so the Basic header is the only Authorization header
  // reaching the proxy. LM Studio and similar local servers ignore x-api-key.
  const { url: cleanBaseUrl, basicAuth } = extractUrlCredentials(preset.baseUrl || '');
  const env = {
    ANTHROPIC_BASE_URL: cleanBaseUrl,
    ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    CLAUDE_CODE_SUBAGENT_MODEL: model,
    DISABLE_PROMPT_CACHING: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_NON_ESSENTIAL_MODEL_CALLS: '1',
    // Local-model context discipline — without these, a single large bash or
    // MCP tool result can blow past the model's context window in one turn.
    // Conservative caps that won't hurt typical workflows but stop runaway
    // file dumps from triggering autocompact thrash.
    BASH_MAX_OUTPUT_LENGTH: '8000',
    MAX_MCP_OUTPUT_TOKENS: '10000',
    MAX_THINKING_TOKENS: '2000'
  };
  if (basicAuth) {
    env.ANTHROPIC_CUSTOM_HEADERS = 'Authorization: Basic ' + basicAuth;
    env.ANTHROPIC_API_KEY = authToken;
  } else {
    env.ANTHROPIC_AUTH_TOKEN = authToken;
  }
  return env;
}

// Look up a project by its filesystem path and return the env block for its
// configured endpoint preset, or null if the project has no preset selected.
// Used by background spawn paths (headless runs, automation agents, automation
// managers) which only know the project path, not the renderer's cached state.
function getProjectEndpointEnvByPath(projectPath) {
  if (!projectPath) return null;
  const cfg = readConfig();
  const project = (cfg.projects || []).find((p) => p && p.path === projectPath);
  if (!project) return null;
  const id = project.spawnOptions && project.spawnOptions.endpointId;
  if (!id) return null;
  const modelOverride = project.spawnOptions && project.spawnOptions.endpointModel;
  return buildEndpointEnv(id, modelOverride);
}

// Look up a project by its filesystem path and return its assigned profile id
// (or null if unset), the same pattern as getProjectEndpointEnvByPath above.
// Background spawn paths only know the project path, so this is how they feed
// resolveProfileFor's projectProfileId without the renderer's cached state.
function getProjectProfileIdByPath(projectPath) {
  if (!projectPath) return null;
  const cfg = readConfig();
  const project = (cfg.projects || []).find((p) => p && p.path === projectPath);
  return (project && project.profileId) || null;
}

// --- Profile (multi-subscription) store ---
//
// Profiles live in their own file, not projects.json, for the same reason
// endpoints do (see the ENDPOINTS_FILE note): the renderer round-trips
// projects.json wholesale and would clobber anything written outside its view.
const DEFAULT_PRIMARY = { id: PRIMARY_ID, name: 'Primary', configDir: null, colour: '#d97757' };

// readProfiles is on the hot path of every re-rooted IPC call (session:contextTokens
// on every live column, the 15-attempt detectSession loop, …) and used to do a fresh
// ensureConfigDir + readFileSync + JSON.parse on every single call. Cache the parsed
// store behind an mtime check so a burst of calls between actual writes costs one
// stat, not one full read+parse; writeProfiles also clears it directly so a write
// from THIS process is picked up immediately without waiting on mtime resolution
// (some filesystems only have 1-2s mtime granularity).
let profilesCache = null; // { mtimeMs, store } — mtimeMs is null when the file is absent (also cacheable)
function readProfiles() {
  ensureConfigDir();
  let stat = null;
  try { stat = fs.statSync(PROFILES_FILE); } catch { stat = null; }
  const statMtime = stat ? stat.mtimeMs : null;
  if (profilesCache && statMtime === profilesCache.mtimeMs) return profilesCache.store;

  let data = null;
  // Single-Primary users never call writeProfiles, so the file legitimately
  // doesn't exist yet — that's not an error, just an empty store to cache.
  if (stat) {
    try { data = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8')); } catch { data = null; }
  }
  const list = (data && Array.isArray(data.profiles)) ? data.profiles.filter((p) => p && p.id) : [];
  // Primary is synthetic when absent: a missing/corrupt profiles.json must
  // still yield a working single-subscription app.
  if (!list.find((p) => p.id === PRIMARY_ID)) list.unshift({ ...DEFAULT_PRIMARY });
  const defaultProfileId = (data && typeof data.defaultProfileId === 'string' && list.find((p) => p.id === data.defaultProfileId))
    ? data.defaultProfileId
    : PRIMARY_ID;
  const store = { profiles: list, defaultProfileId };
  profilesCache = { mtimeMs: stat ? stat.mtimeMs : null, store };
  // Callers (profile:create/update/setDefault/delete) mutate the returned
  // object in place, then call writeProfiles to persist + invalidate the
  // cache. Clone here so an early return between mutation and write can
  // never leave profilesCache diverged from disk with no mtime change to
  // ever correct it.
  return structuredClone(store);
}

function writeProfiles(store) {
  ensureConfigDir();
  atomicWriteJson(PROFILES_FILE, {
    defaultProfileId: store.defaultProfileId || PRIMARY_ID,
    profiles: store.profiles || []
  });
  profilesCache = null;
  BrowserWindow.getAllWindows().forEach((w) => {
    try { w.webContents.send('profiles:updated'); } catch { /* ignore */ }
  });
}

// The single resolution entry point for main. Every re-rooted handler goes
// through this, never through its own homedir join.
function resolveProfileFor(sel) {
  const store = readProfiles();
  const r = resolveProfile({
    profiles: store.profiles,
    defaultProfileId: store.defaultProfileId,
    columnProfileId: sel && sel.columnProfileId,
    workspaceProfileId: sel && sel.workspaceProfileId,
    projectProfileId: sel && sel.projectProfileId
  });
  if (r.warning) console.warn('[profiles]', r.warning, '- falling back to Primary');
  return r;
}

// Root that stands in for ~/.claude for a given profile id.
// NOTE: profileId is overloaded elsewhere - undefined/null means "inherit the
// cascade" (falls through to defaultProfileId) in resolveProfileFor's normal
// callers, but a persisted column's profileId: null means "Primary,
// explicitly". Coalesce to PRIMARY_ID here so a non-Primary default profile
// can't get substituted in for columns that are actually on Primary.
function claudeRootFor(profileId) {
  return profileClaudeRoot(resolveProfileFor({ columnProfileId: profileId || PRIMARY_ID }), os.homedir());
}

// Primary (~/.claude) is authoritative for app-managed config. After a
// successful write there, copy the file into every secondary profile so a hook
// or permission the user just enabled is live on every subscription. Profiles
// are clones that differ only in credentials and transcripts.
//
// A failure here MUST surface. Silently diverging profiles is precisely the
// "why isn't my hook running on that column" bug this design exists to avoid.
function mirrorToProfiles(relPath) {
  const src = path.join(os.homedir(), '.claude', relPath);
  const failed = [];
  if (!fs.existsSync(src)) return { ok: true, failed };
  for (const p of readProfiles().profiles) {
    if (!p.configDir) continue;   // Primary is the source
    try {
      const dest = path.join(p.configDir, relPath);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
    } catch (e) {
      console.warn('[profiles] mirror failed', p.name, relPath, e.message);
      failed.push(p.name);
    }
  }
  return { ok: failed.length === 0, failed };
}

// Broadcast a mirror failure to every window so the renderer can toast it.
// A silent divergence between profiles is the exact bug mirrorToProfiles
// exists to prevent, so a failed copy must never fail quietly.
function notifyMirrorFailed(file, failedProfiles) {
  BrowserWindow.getAllWindows().forEach((w) => {
    try { w.webContents.send('profiles:mirrorFailed', { file, profiles: failedProfiles }); }
    catch { /* ignore */ }
  });
}

// The stored configDir is app-written, but a hand-edited profiles.json must
// not be able to aim this recursive, forced delete at an arbitrary directory. A
// textual startsWith() is not enough: "<PROFILES_DIR>\..\..\x" satisfies it and
// then resolves out of the fence inside rmSync, and a junction planted at
// <PROFILES_DIR>\pf_x would satisfy it too. Canonicalise the same way
// assertInsideAllowedRoots does, and additionally require the directory to be
// exactly the one the app would have allocated for this id.
function profileDirToRemove(p) {
  if (!p || typeof p.configDir !== 'string' || !p.configDir) return null;
  if (!/^pf_[A-Za-z0-9_]+$/.test(String(p.id || ''))) return null;
  const real = (q) => {
    try { return fs.realpathSync.native ? fs.realpathSync.native(q) : fs.realpathSync(q); }
    catch { return null; }
  };
  const target = real(path.resolve(p.configDir));
  const expected = real(path.resolve(path.join(PROFILES_DIR, p.id)));
  const root = real(path.resolve(PROFILES_DIR));
  if (!target || !expected || !root) return null;
  const same = process.platform === 'win32'
    ? target.toLowerCase() === expected.toLowerCase()
    : target === expected;
  if (!same || !isInsideRoot(target, root)) return null;
  return target;
}

// profile:list is polled on every loadPlanLimits tick, project switch, and
// picker render — the macOS branch below forks a synchronous /usr/bin/security
// child on EVERY call, blocking the main process. Cache the signedIn probe
// behind a short TTL (consistent with planUsageCache's pattern) and invalidate
// it explicitly whenever a profile's credentials could plausibly have changed.
const PROFILE_CREDS_CACHE_TTL_MS = 30 * 1000;
const profileCredsCache = new Map(); // id -> { signedIn, fetchedAt }
function invalidateProfileCredsCache(id) {
  if (id) profileCredsCache.delete(id);
  else profileCredsCache.clear();
}
function profileHasCredentials(p) {
  const cached = profileCredsCache.get(p.id);
  const now = Date.now();
  if (cached && (now - cached.fetchedAt) < PROFILE_CREDS_CACHE_TTL_MS) return cached.signedIn;
  const signedIn = probeProfileCredentials(p);
  profileCredsCache.set(p.id, { signedIn, fetchedAt: now });
  return signedIn;
}
function probeProfileCredentials(p) {
  const root = profileClaudeRoot(p, os.homedir());
  try {
    if (fs.existsSync(path.join(root, '.credentials.json'))) return true;
  } catch { /* fall through */ }
  // Primary on macOS keeps credentials in the login keychain, not a file.
  if (process.platform === 'darwin' && !p.configDir) {
    try {
      execFileSync('/usr/bin/security', ['find-generic-password', '-s', 'Claude Code-credentials',
        '-a', os.userInfo().username, '-w'], { encoding: 'utf8' });
      return true;
    } catch { return false; }
  }
  return false;
}

// Copy the parts of the primary setup that make a profile behave like the app
// the user already has: settings (hooks, permissions), global memory, agents,
// and the folder-trust map. Never credentials.
function seedProfileDir(configDir) {
  const primaryRoot = path.join(os.homedir(), '.claude');
  for (const rel of ['settings.json', 'CLAUDE.md']) {
    try {
      const src = path.join(primaryRoot, rel);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(configDir, rel));
    } catch (e) { console.warn('[profiles] seed skipped', rel, e.message); }
  }
  try {
    const agentsSrc = path.join(primaryRoot, 'agents');
    if (fs.existsSync(agentsSrc)) fs.cpSync(agentsSrc, path.join(configDir, 'agents'), { recursive: true });
  } catch (e) { console.warn('[profiles] seed skipped agents', e.message); }

  try {
    const primaryJson = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8'));
    atomicWriteJson(path.join(configDir, '.claude.json'), extractSeedClaudeJson(primaryJson));
  } catch (e) { console.warn('[profiles] seed skipped trust map', e.message); }
}

// Strip a deleted profile's id out of projects.json (project + workspace) and
// automations.json. Returns a list of what was reassigned so the UI can tell
// the user. Column-level profileId in each project's sessions.json is
// deliberately NOT rewritten here: those files live under project directories
// that may not exist, and the unknown-id fallback in resolveProfile already
// handles them safely.
function clearProfileReferences(id) {
  const reassigned = [];
  try {
    const cfg = readConfig();
    let dirty = false;
    for (const proj of (cfg.projects || [])) {
      if (proj.profileId === id) { proj.profileId = null; dirty = true; reassigned.push('project: ' + proj.name); }
      for (const ws of (proj.workspaces || [])) {
        if (ws.profileId === id) { ws.profileId = null; dirty = true; reassigned.push('workspace: ' + ws.name); }
      }
    }
    if (dirty) writeConfig(cfg);
  } catch (e) { console.warn('[profiles] projects cleanup failed', e.message); }

  try {
    const data = readAutomations();
    let dirty = false;
    for (const a of (data.automations || [])) {
      if (a && a.profileId === id) { a.profileId = null; dirty = true; reassigned.push('automation: ' + (a.name || a.id)); }
    }
    if (dirty) writeAutomations(data);
  } catch (e) { console.warn('[profiles] automations cleanup failed', e.message); }

  return reassigned;
}

// --- Loops Persistence ---

function readLoops() {
  ensureConfigDir();
  try {
    return JSON.parse(fs.readFileSync(LOOPS_FILE, 'utf8'));
  } catch {
    return { globalEnabled: true, maxConcurrentRuns: 3, loops: [] };
  }
}

// --- Automations Persistence ---

function readAutomations() {
  ensureConfigDir();
  const defaults = { globalEnabled: true, maxConcurrentRuns: 3, agentReposBaseDir: AGENTS_DIR_DEFAULT, automations: [], projectMcpDefaults: {} };
  const { data, recovered } = readJsonWithRecovery(AUTOMATIONS_FILE);
  const result = (data && typeof data === 'object') ? data : defaults;
  if (!Array.isArray(result.automations)) result.automations = [];
  if (!result.projectMcpDefaults || typeof result.projectMcpDefaults !== 'object') result.projectMcpDefaults = {};
  if (recovered) result._recovered = true;
  return result;
}

function writeAutomations(data) {
  ensureConfigDir();
  if (data && data._recovered) { try { delete data._recovered; } catch (e) {} } // never persist the transient flag
  atomicWriteJson(AUTOMATIONS_FILE, data);
}

// --- Findings Persistence ---
// Durable cross-automation store of `attentionItems` emitted by agent runs
// (see finalizeAgentRun's findings write hook). Same recovery/atomic-write
// convention as automations.json.
// The store is megabytes on a long-lived install and the sidebar asks for
// counts on every project switch and agent event, so the parsed store is kept
// in memory and only re-read when findings.json's mtime/size change. Callers
// treat the returned store as read-only (every FindingsStore function returns
// a new store), so it is shared rather than copied. A recovered read is never
// cached: it carries the transient _recovered flag and is not authoritative.
let findingsCache = null; // { mtimeMs, size, data }

function statFindings() {
  try { const st = fs.statSync(FINDINGS_FILE); return { mtimeMs: st.mtimeMs, size: st.size }; } catch (e) { return null; }
}

function readFindings() {
  ensureConfigDir();
  const stat = statFindings();
  if (findingsCache && statIsFresh(findingsCache, stat)) return findingsCache.data;
  findingsCache = null;
  const defaults = { version: 1, findings: [] };
  const { data, recovered } = readJsonOrThrow(FINDINGS_FILE);
  const result = (data && typeof data === 'object') ? data : defaults;
  if (!Array.isArray(result.findings)) result.findings = [];
  if (typeof result.version !== 'number') result.version = 1;
  if (recovered) result._recovered = true;
  else if (stat) findingsCache = { mtimeMs: stat.mtimeMs, size: stat.size, data: result };
  return result;
}

function writeFindings(data) {
  ensureConfigDir();
  if (data && data._recovered) { try { delete data._recovered; } catch (e) {} } // never persist the transient flag
  findingsCache = null;
  atomicWriteJson(FINDINGS_FILE, data);
  const stat = statFindings();
  if (stat && data && typeof data === 'object') findingsCache = { mtimeMs: stat.mtimeMs, size: stat.size, data };
}

// Caps passed to FindingsStore.pruneFindings after every write, so the store
// can't grow unbounded across a long-lived install.
const FINDINGS_CAPS = { perAutomation: 100, global: 500, ackMaxAgeDays: 30 };

// Broadcasts the current unacknowledged count to both findings surfaces —
// the inbox in mainWindow and the always-on-top sticky note — from a single
// place, so the two never drift out of sync. `store` is the *already
// persisted* store to recount from; `newFindings` defaults to [] for the ack
// paths (acknowledging never creates a finding). Same payload shape as the
// existing send in finalizeAgentRun's findings write hook.
function broadcastFindingsUpdated(store, newFindings) {
  const count = FindingsStore.listFindings(store, { unacknowledgedOnly: true }).length;
  const payload = { count, newFindings: newFindings || [] };
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('findings:updated', payload);
  if (findingsStickyWindow && !findingsStickyWindow.isDestroyed()) {
    findingsStickyWindow.webContents.send('findings:updated', payload);
  }
}

// Coalesces OS notifications per automation so a multi-agent pipeline (several
// agents each reporting findings within moments of each other) fires ONE
// notification, not one per agent. Keyed by automationId; findings:updated
// (broadcastFindingsUpdated, above) stays immediate on every write — only the
// OS notification is debounced here.
const FINDINGS_NOTIFY_DEBOUNCE_MS = 5000;
const pendingFindingsNotifications = new Map(); // automationId -> { timer, automation, findings }

function queueFindingsNotification(automation, newFindings) {
  if (!automation || !automation.id || !newFindings || !newFindings.length) return;
  const key = automation.id;
  let entry = pendingFindingsNotifications.get(key);
  if (!entry) {
    entry = { timer: null, automation, findings: [] };
    pendingFindingsNotifications.set(key, entry);
  } else {
    entry.automation = automation; // keep the freshest name/settings
    clearTimeout(entry.timer);
  }
  entry.findings = entry.findings.concat(newFindings);
  entry.timer = setTimeout(() => {
    pendingFindingsNotifications.delete(key);
    // Focus check happens here, at fire time, not when queued — the window's
    // focus state can flip either way in the debounce window above.
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isFocused()) {
      sendFindingsNotification(entry.automation, entry.findings);
    }
  }, FINDINGS_NOTIFY_DEBOUNCE_MS);
}

// Prompt snippet library — persists to ~/.claudes/snippets.json. Each snippet
// has { id, trigger, label, body }. Triggered in the renderer by typing
// "\trigger" in a column terminal.
function readSnippets() {
  ensureConfigDir();
  // Atomic read with .bak recovery / corrupt-file quarantine (same as config +
  // automations) so a crash mid-write can't truncate the whole snippet library
  // and have the next save cement the loss.
  const { data } = readJsonWithRecovery(SNIPPETS_FILE);
  const result = (data && typeof data === 'object') ? data : { snippets: [] };
  if (!Array.isArray(result.snippets)) result.snippets = [];
  return result;
}
function writeSnippets(data) {
  ensureConfigDir();
  atomicWriteJson(SNIPPETS_FILE, data);
}

// "Share results with my desktop" (see lib/desktop-results.js). Never stops a run from finishing.
function shareResult(automation, run) {
  if (automation.shareResults !== true) return;
  try {
    ensureConfigDir();
    atomicWriteJson(DESKTOP_RESULTS_FILE, addDesktopResult(readJsonWithRecovery(DESKTOP_RESULTS_FILE).data,
      Object.assign({ automationId: automation.id, automation: automation.name, projectPath: automation.projectPath }, run)));
  } catch (err) { console.error('[desktop-results]', err && err.message); }
}

// For other programs on this PC (see lib/automation-costs.js). Never stops a run from finishing.
const unsavedRunCosts = []; // finished while the file couldn't be read or written: they go in with the next one
function noteRunCost(automation, costUsd) {
  if (!automation) return;
  unsavedRunCosts.push({ automationId: automation.id, automation: automation.name, projectPath: automation.projectPath, day: new Date().toLocaleDateString('sv-SE'), costUsd });
  try {
    ensureConfigDir();
    // Throws when the file is there and can't be read just now: starting again would save one run over all the others.
    atomicWriteJson(AUTOMATION_COSTS_FILE, unsavedRunCosts.reduce(addRunCost, readJsonOrThrow(AUTOMATION_COSTS_FILE).data));
    unsavedRunCosts.length = 0;
  } catch (err) { console.error('[automation-costs]', err && err.message); }
}

function shareManagerResult(automation, parsed) {
  if (!automation || !automation.manager) return;
  const failed = automation.manager.lastRunStatus === 'error'; // the rest are 'resolved', 'acted' and 'escalated'
  shareResult(automation, { agent: 'Manager', status: failed ? 'error' : 'completed', summary: parsed.summary, needsYou: parsed.needsHuman,
    items: parsed.needsHuman && parsed.humanContext ? [parsed.humanContext] : [], error: 'Manager stopped early', finishedAt: new Date().toISOString() });
}

function ensureAgentRunsDir(automationId, agentId) {
  const dir = path.join(AUTOMATIONS_RUNS_DIR, automationId, agentId);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function saveAgentRun(automationId, agentId, runData) {
  const dir = ensureAgentRunsDir(automationId, agentId);
  const filename = new Date(runData.startedAt).toISOString().replace(/[:.]/g, '-') + '.json';
  if (runData.output && runData.output.length > 50000) {
    runData.output = runData.output.substring(0, 50000) + '\n...[truncated]';
  }
  fs.writeFileSync(path.join(dir, filename), JSON.stringify(runData, null, 2), 'utf8');
  pruneAgentRuns(dir);
}

function pruneAgentRuns(dir) {
  try {
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort();
    while (files.length > 50) {
      fs.unlinkSync(path.join(dir, files.shift()));
    }
  } catch { /* ignore */ }
}

// Run-history ids arrive straight from IPC. Reject anything that isn't a safe
// token so automationId/agentId can't traverse out of AUTOMATIONS_RUNS_DIR into an
// arbitrary directory read. Every legit id is auto_/agent_/temp_/_manager.
function isSafeRunSegment(s) {
  return typeof s === 'string' && /^[A-Za-z0-9_-]+$/.test(s);
}
function getAgentHistory(automationId, agentId, count) {
  if (!isSafeRunSegment(automationId) || !isSafeRunSegment(agentId)) return [];
  const dir = path.join(AUTOMATIONS_RUNS_DIR, automationId, agentId);
  try {
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort().reverse();
    const results = [];
    for (let i = 0; i < Math.min(count || 5, files.length); i++) {
      const data = JSON.parse(fs.readFileSync(path.join(dir, files[i]), 'utf8'));
      results.push({
        startedAt: data.startedAt,
        completedAt: data.completedAt,
        durationMs: data.durationMs,
        status: data.status,
        summary: data.summary,
        attentionItems: data.attentionItems || [],
        costUsd: data.costUsd,
        exitCode: data.exitCode
      });
    }
    return results;
  } catch {
    return [];
  }
}

function migrateLoopsToAutomations() {
  // Only migrate if loops.json exists and automations.json does not
  if (!fs.existsSync(LOOPS_FILE) || fs.existsSync(AUTOMATIONS_FILE)) return;

  console.log('[Migration] Migrating loops.json to automations.json...');

  // Backup loops.json
  const backupPath = path.join(CONFIG_DIR, 'loops.backup.json');
  fs.copyFileSync(LOOPS_FILE, backupPath);
  console.log('[Migration] Backed up loops.json to loops.backup.json');

  const loopData = JSON.parse(fs.readFileSync(LOOPS_FILE, 'utf8'));

  const automationsData = {
    globalEnabled: loopData.globalEnabled !== undefined ? loopData.globalEnabled : true,
    maxConcurrentRuns: loopData.maxConcurrentRuns || 3,
    agentReposBaseDir: AGENTS_DIR_DEFAULT,
    automations: []
  };

  // Transform each loop into an automation with a single agent
  (loopData.loops || []).forEach(loop => {
    const automationId = generateAutomationId();
    const agentId = generateAgentId();

    const agent = {
      id: agentId,
      name: loop.name,
      prompt: loop.prompt,
      schedule: loop.schedule,
      runMode: 'independent',
      runAfter: [],
      runOnUpstreamFailure: false,
      passUpstreamContext: false,
      isolation: { enabled: false, clonePath: null },
      enabled: loop.enabled !== undefined ? loop.enabled : true,
      skipPermissions: loop.skipPermissions || false,
      firstStartOnly: loop.firstStartOnly || false,
      dbConnectionString: loop.dbConnectionString || null,
      dbReadOnly: loop.dbReadOnly !== false,
      lastRunAt: loop.lastRunAt || null,
      lastRunStatus: loop.lastRunStatus || null,
      lastError: loop.lastError || null,
      lastSummary: loop.lastSummary || null,
      lastAttentionItems: loop.lastAttentionItems || null,
      currentRunStartedAt: loop.currentRunStartedAt || null
    };

    const automation = {
      id: automationId,
      name: loop.name,
      projectPath: loop.projectPath,
      agents: [agent],
      enabled: loop.enabled !== undefined ? loop.enabled : true,
      createdAt: loop.createdAt || new Date().toISOString()
    };

    automationsData.automations.push(automation);

    // Migrate run history: loop-runs/{loopId}/ -> automation-runs/{automationId}/{agentId}/
    const oldRunDir = path.join(LOOPS_RUNS_DIR, loop.id);
    if (fs.existsSync(oldRunDir)) {
      const newRunDir = path.join(AUTOMATIONS_RUNS_DIR, automationId, agentId);
      fs.mkdirSync(newRunDir, { recursive: true });
      const runFiles = fs.readdirSync(oldRunDir).filter(f => f.endsWith('.json'));
      runFiles.forEach(file => {
        fs.copyFileSync(path.join(oldRunDir, file), path.join(newRunDir, file));
      });
      console.log('[Migration] Migrated ' + runFiles.length + ' run files for loop "' + loop.name + '"');
    }
  });

  writeAutomations(automationsData);
  console.log('[Migration] Created automations.json with ' + automationsData.automations.length + ' automations');
}

function generateAutomationId() {
  return 'auto_' + Date.now().toString(36) + '_' + Math.random().toString(36).substring(2, 7);
}

function generateAgentId() {
  return 'agent_' + Date.now().toString(36) + '_' + Math.random().toString(36).substring(2, 7);
}

// --- Pty Server ---

function findSystemNode() {
  // macOS GUI apps launched from Finder/Dock inherit a minimal PATH that
  // omits Homebrew and nvm, so plain `which node` fails and a bare `node`
  // spawn ENOENTs. Augment PATH with the usual install dirs before probing,
  // and fall back to scanning known locations directly.
  const extraDirs = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    path.join(os.homedir(), '.volta/bin'),
    path.join(os.homedir(), '.fnm'),
    path.join(os.homedir(), 'n/bin'),
  ];
  const augmentedPath = [process.env.PATH || '', ...extraDirs]
    .filter(Boolean)
    .join(path.delimiter);

  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const result = execFileSync(cmd, ['node'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: augmentedPath },
    });
    const found = result.trim().split(/\r?\n/)[0];
    if (found) return found;
  } catch { /* fall through to direct probing */ }

  const candidates = [
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
    '/usr/bin/node',
  ];

  try {
    const nvmDir = path.join(os.homedir(), '.nvm/versions/node');
    const versions = fs.readdirSync(nvmDir)
      .filter((v) => v.startsWith('v'))
      .sort()
      .reverse();
    for (const v of versions) {
      candidates.push(path.join(nvmDir, v, 'bin/node'));
    }
  } catch { /* no nvm install */ }

  for (const p of candidates) {
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch { /* not present */ }
  }

  return 'node';
}

function getPtyServerScript() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'app.asar.unpacked', 'pty-server.js');
  }
  return path.join(__dirname, 'pty-server.js');
}

function sendPtyControl(message, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (!ptyServerProcess || !ptyServerProcess.stdin || ptyServerProcess.killed) return reject(new Error('terminal sidecar unavailable'));
    const requestId = crypto.randomBytes(12).toString('hex');
    const timer = setTimeout(() => {
      ptyControlAcks.delete(requestId);
      reject(new Error('terminal sidecar control timed out'));
    }, timeoutMs || 3000);
    if (timer.unref) timer.unref();
    ptyControlAcks.set(requestId, {
      resolve: () => { clearTimeout(timer); resolve(); },
      reject: (error) => { clearTimeout(timer); reject(error); }
    });
    try { ptyServerProcess.stdin.write(JSON.stringify({ ...message, requestId }) + '\n'); }
    catch (error) { ptyControlAcks.delete(requestId); clearTimeout(timer); reject(error); }
  });
}

async function configurePtyCodexBridge() {
  if (!codexAppServer || !codexBridgeRemoteUrl) throw new Error('Codex bridge unavailable');
  await sendPtyControl({ type: 'codex-bridge-config', remoteUrl: codexBridgeRemoteUrl, token: CODEX_BRIDGE_TOKEN });
  codexSpawnTicketStore.configure(codexBridgeRemoteUrl, CODEX_BRIDGE_TOKEN);
}

function startPtyServer() {
  return new Promise((resolve, reject) => {
    const nodePath = findSystemNode();
    const serverScript = getPtyServerScript();
    let resolved = false;
    let controlOutputBuffer = '';

    // Opt-in: pty-server runs `claude update` on every startup if this env
    // is '1'. Off by default to avoid running whichever `claude` binary is
    // first on PATH unprompted. See Settings → Updates.
    const autoUpdateClaude = readConfig().autoUpdateClaude === true ? '1' : '0';
    const ptyEnv = { ...process.env, PTY_PORT: String(ptyPort), PTY_AUTH_TOKEN, CLAUDES_AUTO_UPDATE_CLAUDE: autoUpdateClaude };
    delete ptyEnv[REMOTE_TOKEN_ENV_NAME];
    delete ptyEnv.CLAUDES_CODEX_BRIDGE_REMOTE_URL;
    ptyServerProcess = spawn(nodePath, [serverScript], {
      stdio: ['pipe', 'pipe', 'pipe'],
      // Hide the console window Windows would otherwise pop up (and minimise)
      // each time we spawn system Node from this GUI app — most visibly on every
      // crash-recovery restart. No effect on non-Windows.
      windowsHide: true,
      env: ptyEnv
    });

    ptyServerProcess.on('error', (err) => {
      if (err && err.code === 'ENOENT') {
        dialog.showErrorBox(
          'Node.js not found',
          `Claudes needs Node.js to run its terminal server, but couldn't find a "node" binary.\n\n` +
          `Tried: ${nodePath}\n\n` +
          (process.platform === 'darwin'
            ? `Install Node.js (for example with Homebrew: "brew install node") and relaunch Claudes.`
            : `Install Node.js from https://nodejs.org and relaunch Claudes.`)
        );
      } else {
        dialog.showErrorBox('Failed to start terminal server', String(err && err.message || err));
      }
      if (!resolved) {
        resolved = true;
        reject(err);
      }
    });

    ptyServerProcess.stderr.on('data', (data) => {
      const s = data.toString();
      console.error('[pty-server]', s);
      if (diagLogStream) { try { diagLogStream.write(new Date().toISOString() + ' [pty-server:stderr] ' + s.trimEnd() + '\n'); } catch {} }
    });

    ptyServerProcess.on('exit', (code, signal) => {
      diagLog('[pty-server] exited with code', code, 'signal', signal || '(none)');
      // pty-server is the only path between the renderer's terminals and
      // node-pty; when it dies every column freezes. On Windows it crashes
      // natively inside ConPTY (exit -1, no JS stack) with no warning. Resurrect
      // it so the renderer's existing reconnect → reattach → resume chain fires,
      // instead of leaving the user with a dead app they must quit and relaunch.
      ptyServerProcess = null;
      for (const pending of ptyControlAcks.values()) pending.reject(new Error('terminal sidecar exited'));
      ptyControlAcks.clear();
      const plan = planPtyServerRestart(ptyRestartTimestamps, { isQuitting, signal, code, now: Date.now() });
      ptyRestartTimestamps = plan.timestamps;
      if (plan.giveUp) {
        diagLog('[pty-server] crash-loop: too many restarts within', PTY_RESTART_WINDOW_MS / 1000 + 's — giving up; relaunch the app to recover terminals');
        return;
      }
      if (!plan.restart) return; // clean shutdown or our own SIGTERM/SIGKILL
      diagLog('[pty-server] scheduling crash-recovery restart in', plan.delayMs + 'ms (restart #' + plan.recentCount + ')');
      setTimeout(() => {
        if (isQuitting) return;
        startPtyServer()
          .then(async () => {
            if (codexAppServer && codexBridgeRemoteUrl) {
              try { await configurePtyCodexBridge(); }
              catch (error) { diagLog('[codex-bridge] sidecar reconfigure failed:', error && error.message); }
            }
            diagLog('[pty-server] restarted after crash — renderer will reconnect and resume sessions');
          })
          .catch((e) => diagLog('[pty-server] crash-recovery restart failed:', (e && e.message) || String(e)));
      }, plan.delayMs).unref();
    });

    ptyServerProcess.stdout.on('data', (data) => {
      const output = data.toString();
      controlOutputBuffer += output;
      let newline;
      while ((newline = controlOutputBuffer.indexOf('\n')) !== -1) {
        const line = controlOutputBuffer.slice(0, newline).replace(/\r$/, '');
        controlOutputBuffer = controlOutputBuffer.slice(newline + 1);
        const ack = /^CONTROL_ACK:([0-9a-f]+):(OK|ERR)$/.exec(line);
        if (!ack) continue;
        const pending = ptyControlAcks.get(ack[1]);
        if (!pending) continue;
        ptyControlAcks.delete(ack[1]);
        if (ack[2] === 'OK') pending.resolve();
        else pending.reject(new Error('terminal sidecar refused Codex authorization'));
      }
      if (controlOutputBuffer.length > 8192) controlOutputBuffer = controlOutputBuffer.slice(-8192);
      // The pty-server announces the port it actually bound — which differs
      // from ptyPort if the preferred port was unavailable and it fell back to
      // an OS-assigned one. Capture it so pty:getPort hands the renderer the
      // real port to open its WebSocket against.
      const m = output.match(/READY:(\d+)/);
      if (m) {
        ptyActualPort = parseInt(m[1], 10);
        if (ptyActualPort !== ptyPort) {
          diagLog('[pty-server] bound fallback port', ptyActualPort, '— preferred', ptyPort, 'was unavailable');
        }
      }
      if (!resolved && output.includes('READY:')) {
        resolved = true;
        resolve();
      }
      console.log('[pty-server]', output.trim());
    });

    setTimeout(() => {
      if (!resolved) {
        resolved = true;
        resolve(); // proceed anyway after timeout
      }
    }, 5000);
  });
}

// --- Window ---

function wasLaunchedAtLogin() {
  if (process.platform === 'darwin') {
    return app.getLoginItemSettings().wasOpenedAtLogin;
  }
  return process.argv.includes('--hidden');
}

// Bind each window to the same bundled page it loads, including on reload.
// shell.openExternal is the only sanctioned way to escape the app.
function lockdownWebContents(wc, page) {
  const pagePath = path.join(__dirname, page);
  wc.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:') {
        shell.openExternal(parsed.toString()).catch(() => {});
      }
    } catch { /* ignore unparseable URLs */ }
    return { action: 'deny' };
  });
  wc.on('will-navigate', (event, url) => {
    if (isAppPageUrl(url, pagePath, process.platform)) return;
    event.preventDefault();
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:') {
        shell.openExternal(parsed.toString()).catch(() => {});
      }
    } catch { /* ignore unparseable URLs */ }
  });
  // Refuse webview tag attachment outright — there are none today, but if a
  // future template snuck one in we don't want it inheriting privileges.
  wc.on('will-attach-webview', (event /*, webPreferences, params*/) => {
    event.preventDefault();
  });
}

function createWindow() {
  const config = readConfig();
  const isLight = config.theme === 'auto' ? !nativeTheme.shouldUseDarkColors : config.theme === 'light';
  const startHidden = wasLaunchedAtLogin();

  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 600,
    minHeight: 400,
    show: !startHidden,
    title: 'Claudes',
    icon: path.join(__dirname, process.platform === 'win32' ? 'icon-tray.ico' : 'icon.png'),
    backgroundColor: isLight ? '#ffffff' : '#1a1a2e',
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: isLight ? '#e8ecf1' : '#16213e',
      symbolColor: isLight ? '#1f2328' : '#e0e0e0',
      height: 40
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // Defence-in-depth: run the renderer in the OS sandbox. The preload only
      // talks to main via contextBridge + ipcRenderer.invoke, both of which are
      // sandbox-compatible, so this is a free upgrade.
      sandbox: true,
      // Off: we don't need Google's spell-check service phoning home, and
      // we don't use <webview> at all.
      spellcheck: false,
      webviewTag: false
    }
  });

  // xterm captures these at the renderer; intercept here so F11/Esc still work.
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (input.alt || input.control || input.meta || input.shift) return;
    if (input.key === 'F11') {
      mainWindow.setFullScreen(!mainWindow.isFullScreen());
      event.preventDefault();
    } else if (input.key === 'Escape' && mainWindow.isFullScreen()) {
      mainWindow.setFullScreen(false);
      event.preventDefault();
    }
  });

  lockdownWebContents(mainWindow.webContents, 'index.html');
  mainWindow.loadFile('index.html');

  if (startHidden && process.platform === 'darwin') {
    app.dock.hide();
  }

  if (HOOK_POLICY.restoreOnQuit && process.platform === 'win32') {
    mainWindow.on('session-end', restoreInstalledHooksOnQuit); // logoff/shutdown backstop (win32 only)
  }

  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      if (process.platform === 'darwin') {
        mainWindow.hide();
        app.dock.hide();
      } else {
        // On Windows: minimize instead of hide so the taskbar button still works
        mainWindow.minimize();
      }
    }
  });

  nativeTheme.on('updated', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('theme:osChanged', nativeTheme.shouldUseDarkColors);
    }
    for (const win of popoutWindows.values()) {
      if (!win.isDestroyed()) win.webContents.send('theme:osChanged', nativeTheme.shouldUseDarkColors);
    }
  });
}

// Registry of open popout windows keyed by project path.
const popoutWindows = new Map();

// Short-lived store of column-transfer data between main and popout windows.
// The sending side writes here before requesting the pop-out (or before close);
// the receiving side reads and deletes here on startup / pop-in.
const pendingPopoutTransfers = new Map();

function createProjectWindow(projectKey) {
  if (popoutWindows.has(projectKey)) {
    const existing = popoutWindows.get(projectKey);
    if (!existing.isDestroyed()) {
      existing.show();
      existing.focus();
      return existing;
    }
    popoutWindows.delete(projectKey);
  }

  const config = readConfig();
  const project = config.projects.find((p) => p.path === projectKey);
  if (!project) return null;

  const isLight = config.theme === 'auto' ? !nativeTheme.shouldUseDarkColors : config.theme === 'light';
  const bounds = project.popoutBounds || {};

  const win = new BrowserWindow({
    width: bounds.width || 1200,
    height: bounds.height || 800,
    x: typeof bounds.x === 'number' ? bounds.x : undefined,
    y: typeof bounds.y === 'number' ? bounds.y : undefined,
    minWidth: 600,
    minHeight: 400,
    title: 'Claudes \u2013 ' + (project.name || projectKey),
    icon: path.join(__dirname, process.platform === 'win32' ? 'icon-tray.ico' : 'icon.png'),
    backgroundColor: isLight ? '#ffffff' : '#1a1a2e',
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: isLight ? '#e8ecf1' : '#16213e',
      symbolColor: isLight ? '#1f2328' : '#e0e0e0',
      height: 40
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // Defence-in-depth: run the renderer in the OS sandbox. The preload only
      // talks to main via contextBridge + ipcRenderer.invoke, both of which are
      // sandbox-compatible, so this is a free upgrade.
      sandbox: true,
      // Off: we don't need Google's spell-check service phoning home, and
      // we don't use <webview> at all.
      spellcheck: false,
      webviewTag: false
    }
  });

  // xterm captures these at the renderer; intercept here so F11/Esc still work.
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (input.alt || input.control || input.meta || input.shift) return;
    if (input.key === 'F11') {
      win.setFullScreen(!win.isFullScreen());
      event.preventDefault();
    } else if (input.key === 'Escape' && win.isFullScreen()) {
      win.setFullScreen(false);
      event.preventDefault();
    }
  });

  lockdownWebContents(win.webContents, 'index.html');
  win.loadFile('index.html', {
    query: { mode: 'popout', projectKey: projectKey }
  });

  const saveBoundsDebounced = debouncePopoutBounds(projectKey, win);
  win.on('move', saveBoundsDebounced);
  win.on('resize', saveBoundsDebounced);

  win.on('close', (event) => {
    if (win.isDestroyed()) return;
    if (win._skipCloseBookkeeping) return;

    // First pass: pause the close, collect transfer data from the popout so
    // main can reattach to its ptys, persist it, then allow the close to
    // proceed on the second entry into this handler.
    if (!win._transferCollected && !isQuitting) {
      event.preventDefault();
      if (win._collectingTransfer) return;
      win._collectingTransfer = true;
      const collectJs = 'typeof collectPopoutTransferForClose === "function" ? collectPopoutTransferForClose() : []';
      win.webContents.executeJavaScript(collectJs, true).then((transfer) => {
        if (transfer && transfer.length > 0) {
          pendingPopoutTransfers.set(projectKey, transfer);
        }
      }).catch(() => {}).finally(() => {
        win._transferCollected = true;
        if (!win.isDestroyed()) win.close();
      });
      return;
    }

    try {
      const b = win.getBounds();
      flushPendingConfig();
      const cfg = readConfig();
      const p = cfg.projects.find((x) => x.path === projectKey);
      if (p) {
        p.popoutBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
        if (!isQuitting) {
          p.poppedOut = false;
        }
        scheduleWriteConfig(cfg);
        broadcastConfigUpdated(cfg);
      }
    } catch (err) {
      console.error('popout close bookkeeping failed:', err);
    }
  });

  win.on('closed', () => {
    popoutWindows.delete(projectKey);
  });

  popoutWindows.set(projectKey, win);
  return win;
}

// Per-window debounce for bounds persistence so drag events don't flood writeConfig.
const POPOUT_BOUNDS_DEBOUNCE_MS = 300;
function debouncePopoutBounds(projectKey, win) {
  let timer = null;
  return function () {
    if (win.isDestroyed()) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (win.isDestroyed()) return;
      const b = win.getBounds();
      const cfg = readConfig();
      const p = cfg.projects.find((x) => x.path === projectKey);
      if (!p) return;
      p.popoutBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
      scheduleWriteConfig(cfg);
      // Intentionally no broadcastConfigUpdated here — bounds changes are
      // internal to the popout. Broadcasting would race with pending renderer
      // edits (like project removal) and overwrite them with readConfig()'s
      // pre-debounce disk state.
    }, POPOUT_BOUNDS_DEBOUNCE_MS);
  };
}

// Registry of open codex watcher windows keyed by columnId.
const codexWatchOpenWindows = new Map();

// Last visual theme ('light' | 'dark') reported by the main renderer's
// applyVisualTheme. Remembered so a watcher window opened without an
// explicit opts.theme (e.g. a stale renderer) still gets the right value.
let codexWatchLastTheme = 'dark';

function createCodexWatchWindow(opts) {
  const columnId = opts && opts.columnId;
  if (codexWatchOpenWindows.has(columnId)) {
    const existing = codexWatchOpenWindows.get(columnId);
    if (!existing.isDestroyed()) {
      const entry = codexWatchWindows.get(existing);
      const sameSession = entry && entry.sel && entry.sel.sessionId === opts.sessionId;
      if (sameSession) {
        existing.show();
        existing.focus();
        return existing;
      }
      // restartColumn keeps the columnId but can null-and-reacquire
      // sessionId, so a registered window can be stale for the session it
      // now needs to show. Patching `sel` alone would leave the page's own
      // state.selection pointed at the dead job, so recreate outright.
      existing.destroy();
      codexWatchOpenWindows.delete(columnId);
      codexWatchWindows.delete(existing);
    } else {
      codexWatchOpenWindows.delete(columnId);
    }
  }

  const config = readConfig();
  const bounds = config.codexWatchBounds || {};
  const index = codexWatchOpenWindows.size;
  const cascade = index * 24;

  const theme = opts.theme === 'light' || opts.theme === 'dark' ? opts.theme : codexWatchLastTheme;
  codexWatchLastTheme = theme; // renderer-supplied theme is authoritative when present, so the did-finish-load re-send can't diverge from it

  const win = new BrowserWindow({
    width: bounds.width || 900,
    height: bounds.height || 700,
    x: typeof bounds.x === 'number' ? bounds.x + cascade : undefined,
    y: typeof bounds.y === 'number' ? bounds.y + cascade : undefined,
    minWidth: 400,
    minHeight: 300,
    title: 'Codex · ' + (opts.title || 'Watcher'),
    icon: path.join(__dirname, process.platform === 'win32' ? 'icon-tray.ico' : 'icon.png'),
    // Match the resolved theme so light-mode watchers don't flash dark before first paint.
    backgroundColor: theme === 'light' ? '#ffffff' : '#1a1a2e',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      webviewTag: false
    }
  });

  lockdownWebContents(win.webContents, 'codex-watch.html');
  win.loadFile('codex-watch.html', {
    query: { sessionId: opts.sessionId, title: opts.title || '', theme }
  });

  // A codexwatch:themeChanged broadcast arriving between loadFile and the
  // page's DOMContentLoaded would be dropped (onCodexWatchTheme isn't
  // registered yet), leaving the window stuck on its query-param theme until
  // the next toggle. Re-send the current theme once the page is ready to
  // close that race; the query param remains the first-paint value.
  win.webContents.on('did-finish-load', () => {
    if (!win.isDestroyed()) win.webContents.send('codexwatch:theme', codexWatchLastTheme);
  });

  const saveBoundsDebounced = debounceCodexWatchBounds(win);
  win.on('move', saveBoundsDebounced);
  win.on('resize', saveBoundsDebounced);

  codexWatchRegisterWindow(win, { sessionId: opts.sessionId, columnProfileId: opts.columnProfileId });

  win.on('closed', () => {
    codexWatchOpenWindows.delete(columnId);
    codexWatchUnregisterWindow(win);
  });

  codexWatchOpenWindows.set(columnId, win);
  return win;
}

// Debounce so drag events don't flood writeConfig. Bounds are shared across
// all watcher windows (a single top-level codexWatchBounds key), same
// debounce constant as popoutBounds.
function debounceCodexWatchBounds(win) {
  let timer = null;
  return function () {
    if (win.isDestroyed()) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (win.isDestroyed()) return;
      const b = win.getBounds();
      const cfg = readConfig();
      cfg.codexWatchBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
      scheduleWriteConfig(cfg);
      // Intentionally no broadcastConfigUpdated here — same reasoning as
      // debouncePopoutBounds: this is internal bookkeeping, not something the
      // renderer needs to react to.
    }, POPOUT_BOUNDS_DEBOUNCE_MS);
  };
}

// --- Findings sticky window ------------------------------------------------
// Always-on-top "sticky note" showing unacknowledged findings (see the
// findings inbox IPC below). Single instance, frameless, never steals focus.

let findingsStickyWindow = null;
// Mirrors codexWatchLastTheme's role: the theme this window last painted, so
// a re-open without a fresh 'codexwatch:themeChanged' broadcast (main window
// theme resolved before this window ever opened) still gets it right.
let findingsStickyLastTheme = 'dark';

const FINDINGS_STICKY_DEFAULT_WIDTH = 320;
const FINDINGS_STICKY_DEFAULT_HEIGHT = 420;

// A frameless, skipTaskbar window has no title bar to drag back on-screen and
// no taskbar entry to reset from, so a saved position that's no longer on any
// display (monitor unplugged, resolution changed) must never be trusted as-is
// — fall back to centring on the primary display instead.
// Matches the BrowserWindow's own minWidth/minHeight (see createFindingsStickyWindow).
const FINDINGS_STICKY_MIN_WIDTH = 240;
const FINDINGS_STICKY_MIN_HEIGHT = 160;

function clampFindingsStickyBounds(saved) {
  let width = (saved && typeof saved.width === 'number' && saved.width > 0) ? saved.width : FINDINGS_STICKY_DEFAULT_WIDTH;
  let height = (saved && typeof saved.height === 'number' && saved.height > 0) ? saved.height : FINDINGS_STICKY_DEFAULT_HEIGHT;
  const hasOrigin = saved && typeof saved.x === 'number' && typeof saved.y === 'number';
  if (hasOrigin) {
    const onDisplay = screen.getAllDisplays().find((d) => {
      const a = d.workArea;
      return saved.x >= a.x && saved.y >= a.y && saved.x < a.x + a.width && saved.y < a.y + a.height;
    });
    if (onDisplay) {
      // Position is on a live display, but the saved size may not be — e.g.
      // it was sized on a large monitor that's since been unplugged. Clamp
      // to that display's work area too, not just the origin.
      const a = onDisplay.workArea;
      width = Math.max(FINDINGS_STICKY_MIN_WIDTH, Math.min(width, a.width));
      height = Math.max(FINDINGS_STICKY_MIN_HEIGHT, Math.min(height, a.height));
      return { x: saved.x, y: saved.y, width, height };
    }
  }
  const primary = screen.getPrimaryDisplay().workArea;
  width = Math.max(FINDINGS_STICKY_MIN_WIDTH, Math.min(width, primary.width));
  height = Math.max(FINDINGS_STICKY_MIN_HEIGHT, Math.min(height, primary.height));
  return {
    x: primary.x + Math.round((primary.width - width) / 2),
    y: primary.y + Math.round((primary.height - height) / 2),
    width,
    height
  };
}

function createFindingsStickyWindow() {
  if (findingsStickyWindow && !findingsStickyWindow.isDestroyed()) {
    findingsStickyWindow.showInactive();
    return findingsStickyWindow;
  }

  const config = readConfig();
  const bounds = clampFindingsStickyBounds(config.findingsStickyBounds || null);
  const isLight = config.theme === 'auto' ? !nativeTheme.shouldUseDarkColors : config.theme === 'light';
  const theme = isLight ? 'light' : 'dark';
  findingsStickyLastTheme = theme;

  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: 240,
    minHeight: 160,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false, // never steal focus on arrival — revealed via showInactive() once ready
    backgroundColor: theme === 'light' ? '#ffffff' : '#1a1a2e',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      webviewTag: false
    }
  });

  // 'floating' (not the bare default level) so it stays above full-screen
  // apps too; findings-sticky.js exposes a pin/unpin toggle over this.
  win.setAlwaysOnTop(true, 'floating');

  lockdownWebContents(win.webContents, 'findings-sticky.html');
  win.loadFile('findings-sticky.html', { query: { theme } });

  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) win.showInactive();
  });

  // Same did-finish-load race as the codex watcher: a theme broadcast landing
  // between loadFile and the page registering its listener would be dropped.
  win.webContents.on('did-finish-load', () => {
    if (!win.isDestroyed()) win.webContents.send('findingssticky:theme', findingsStickyLastTheme);
  });

  const saveBoundsDebounced = debounceFindingsStickyBounds(win);
  win.on('move', saveBoundsDebounced);
  win.on('resize', saveBoundsDebounced);

  // Close destroys outright — no close-to-tray hide here. A hidden
  // always-on-top window with no taskbar entry and no reopen affordance
  // (tray menu recreates it fresh) would be a ghost process.
  win.on('closed', () => {
    findingsStickyWindow = null;
  });

  findingsStickyWindow = win;
  return win;
}

function debounceFindingsStickyBounds(win) {
  let timer = null;
  return function () {
    if (win.isDestroyed()) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (win.isDestroyed()) return;
      const b = win.getBounds();
      const cfg = readConfig();
      cfg.findingsStickyBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
      scheduleWriteConfig(cfg);
    }, POPOUT_BOUNDS_DEBOUNCE_MS);
  };
}

function broadcastConfigUpdated(config) {
  textSettings.applyTo(config);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('config:updated', config);
  }
  for (const win of popoutWindows.values()) {
    if (!win.isDestroyed()) {
      win.webContents.send('config:updated', config);
    }
  }
}

// --- IPC Handlers ---

ipcMain.handle('dialog:openDirectory', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory']
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  // The user picked this directory through the native dialog — authorize it as a
  // project root so fs/git IPC works once the renderer persists it (see
  // listAllowedRoots). Paths the renderer injects without this dialog stay
  // unauthorized and are ignored by assertInsideAllowedRoots.
  authorizeProjectRoot(result.filePaths[0]);
  return result.filePaths[0];
});

ipcMain.handle('config:getProjects', () => {
  // The renderer must never receive the ElevenLabs API key. Redact voice before
  // returning (clone shallowly so the on-disk cfg is untouched). This is safe to
  // round-trip: config:saveProjects -> scheduleWriteConfig -> preserveManagedSettings
  // re-reads the authoritative `voice` from disk before writing, so the keyless
  // object the renderer sends back never clobbers the stored key.
  const cfg = textSettings.applyTo(readConfig());
  return (cfg && cfg.voice)
    ? Object.assign({}, cfg, { voice: redactVoiceSettings(cfg.voice) })
    : cfg;
});

ipcMain.handle('config:saveProjects', (event, config) => {
  // Data-loss guard: never let an empty projects list overwrite a non-empty
  // on-disk one. This is the exact failure that wiped every project once —
  // a renderer that saved before loadProjects() ran (e.g. pty-server was
  // crash-looping so ws.onopen never fired) persisted its empty default over
  // real data, cascading through the .bak too. Refusing the clobber costs only
  // the rare legitimate "removed my last project" (it reappears next launch);
  // that's a fair trade against silent total loss.
  try {
    const incoming = config && Array.isArray(config.projects) ? config.projects.length : 0;
    if (incoming === 0) {
      const disk = readConfig();
      if (disk && Array.isArray(disk.projects) && disk.projects.length > 0) {
        console.error('[config] refused empty projects save over', disk.projects.length, 'on-disk projects (data-loss guard)');
        return;
      }
    }
  } catch (err) { /* if the guard check itself fails, fall through to normal save */ }

  // A pop-out's copy of the project list may be older than the main window's.
  for (const [path, win] of popoutWindows) {
    if (!win.isDestroyed() && win.webContents === event.sender) config = fromPopout(pendingConfig || readConfig(), config, path);
  }

  // The renderer doesn't manage sync state — those fields are written via
  // the dedicated sync:* IPC handlers. If we accept the renderer's payload
  // verbatim every column close/resize would clobber sync.sourcePath and
  // per-project syncExport/syncImports. Merge the on-disk authoritative
  // sync state back on top before persisting.
  try {
    const onDisk = readConfig();
    if (onDisk && onDisk.sync) config.sync = onDisk.sync;
    const onDiskByPath = new Map();
    for (const p of (onDisk.projects || [])) {
      if (p && p.path) onDiskByPath.set(p.path, p);
    }
    for (const p of (config.projects || [])) {
      if (!p || !p.path) continue;
      const auth = onDiskByPath.get(p.path);
      if (auth) {
        if ('syncExport' in auth) p.syncExport = auth.syncExport;
        if ('syncImports' in auth) p.syncImports = auth.syncImports;
      }
    }
  } catch (err) { console.error('sync-preserve merge failed:', err); }

  scheduleWriteConfig(config);
  // A project's sync flags may have just changed — re-apply watchers so the
  // change takes effect without an app restart. Cheap when nothing relevant
  // moved; lib/sync stops + restarts per-project watchers atomically.
  try { reapplySyncFromConfig(config); } catch (err) { console.error('sync re-apply failed:', err); }
});

// --- Cross-device session sync ---
//
// Glues lib/sync.js to the IPC layer. Global settings (sync source path,
// device name) live on the root of projects.json alongside `projects`.
// Per-project state lives on each project entry as { syncExport, syncImports }.

const sessionSync = require('./lib/sync');

function syncLog(line) { console.log(line); }

function reapplySyncFromConfig(cfg) {
  const c = cfg || readConfig();
  const settings = (c && c.sync) || {};
  sessionSync.applyAllProjects({
    homedir: os.homedir(),
    projects: c.projects || [],
    syncSource: settings.sourcePath || null,
    deviceName: settings.deviceName || null,
    log: syncLog
  });
}

ipcMain.handle('sync:getSettings', () => {
  const cfg = readConfig();
  const s = (cfg && cfg.sync) || {};
  return {
    sourcePath: s.sourcePath || '',
    deviceName: s.deviceName || os.hostname() || ''
  };
});

ipcMain.handle('sync:setSettings', (_event, settings) => {
  if (!settings || typeof settings !== 'object') return { error: 'invalid settings' };
  const cfg = readConfig();
  cfg.sync = {
    sourcePath: typeof settings.sourcePath === 'string' ? settings.sourcePath : '',
    deviceName: typeof settings.deviceName === 'string' && settings.deviceName.trim()
      ? settings.deviceName.trim()
      : (os.hostname() || 'device')
  };
  writeConfig(cfg);
  reapplySyncFromConfig(cfg);
  return cfg.sync;
});

ipcMain.handle('sync:browseFolder', async (_event, opts) => {
  const defaultPath = (opts && opts.defaultPath) || os.homedir();
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'createDirectory'],
    defaultPath
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

ipcMain.handle('sync:setProjectExport', (_event, projectPath, enabled) => {
  const cfg = readConfig();
  const project = (cfg.projects || []).find((p) => p && p.path === projectPath);
  if (!project) return { error: 'project not found' };
  project.syncExport = !!enabled;
  writeConfig(cfg);
  reapplySyncFromConfig(cfg);
  return { ok: true };
});

ipcMain.handle('sync:addProjectImport', (_event, projectPath, importFolder) => {
  if (!importFolder) return { error: 'no folder' };
  const cfg = readConfig();
  const project = (cfg.projects || []).find((p) => p && p.path === projectPath);
  if (!project) return { error: 'project not found' };
  if (!Array.isArray(project.syncImports)) project.syncImports = [];
  if (!project.syncImports.includes(importFolder)) {
    project.syncImports.push(importFolder);
  }
  writeConfig(cfg);
  reapplySyncFromConfig(cfg);
  return { ok: true, imports: project.syncImports };
});

ipcMain.handle('sync:removeProjectImport', (_event, projectPath, importFolder) => {
  const cfg = readConfig();
  const project = (cfg.projects || []).find((p) => p && p.path === projectPath);
  if (!project) return { error: 'project not found' };
  project.syncImports = (project.syncImports || []).filter((p) => p !== importFolder);
  writeConfig(cfg);
  reapplySyncFromConfig(cfg);
  return { ok: true, imports: project.syncImports };
});

ipcMain.handle('sync:getProjectStatus', (_event, projectPath) => {
  const cfg = readConfig();
  const project = (cfg.projects || []).find((p) => p && p.path === projectPath);
  const settings = (cfg && cfg.sync) || {};
  if (!project) return { syncExport: false, syncImports: [], exportFolder: null };
  return {
    syncExport: !!project.syncExport,
    syncImports: project.syncImports || [],
    exportFolder: sessionSync.resolveExportFolder(
      settings.sourcePath || '',
      settings.deviceName || os.hostname() || '',
      project.name || path.basename(project.path)
    )
  };
});

ipcMain.handle('sync:forceProject', async (_event, projectPath) => {
  return sessionSync.forceSyncProject(projectPath, { log: syncLog });
});

// --- Endpoint preset IPC handlers ---
//
// Renderer sees plaintext tokens through these handlers. Encrypted blobs
// never leave main; the spawn flow asks for the env block via endpoint:getEnv
// rather than handing the token to the renderer when it can be avoided.

ipcMain.handle('endpoint:list', () => {
  const list = readEndpoints();
  return list.map((e) => ({
    id: e.id,
    name: e.name || '',
    baseUrl: e.baseUrl || '',
    model: e.model || '',
    hasToken: !!decryptToken(e.authToken),
    fallbackId: e.fallbackId || null,
    contextWindow: e.contextWindow || null
  }));
});

ipcMain.handle('endpoint:get', (event, id) => {
  const e = getEndpointById(id);
  if (!e) return null;
  return {
    id: e.id,
    name: e.name || '',
    baseUrl: e.baseUrl || '',
    model: e.model || '',
    authToken: decryptToken(e.authToken),
    fallbackId: e.fallbackId || null,
    contextWindow: e.contextWindow || null
  };
});

// Claude Code internally appends `/v1/messages` etc. to ANTHROPIC_BASE_URL,
// so the stored base URL must be the host root WITHOUT a trailing `/v1`.
// LM Studio's OpenAI-compat router is rooted at `/v1/*`, so users tend to
// paste `http://host:port/v1` thinking that's the API root — strip it.
function normalizeBaseUrl(input) {
  let url = String(input || '').trim();
  url = url.replace(/\/+$/, '');         // trailing slashes
  url = url.replace(/\/v1\/?$/i, '');    // trailing /v1 (case insensitive)
  return url;
}

// Extract user:pass@ credentials from a URL so callers can send Basic auth
// explicitly. Required because:
//   1. Node's undici fetch (Node 18+) refuses URLs with embedded userinfo —
//      "Request cannot be constructed from a URL that includes credentials".
//   2. The Claude CLI's internal fetch hits the same restriction when
//      ANTHROPIC_BASE_URL contains creds.
// Common shape: ngrok tunnel basic-auth, e.g. https://user:pass@host/...
// Returns { url: <stripped>, basicAuth: <base64('user:pass')> | null }.
function extractUrlCredentials(rawUrl) {
  const input = String(rawUrl || '');
  if (!input) return { url: '', basicAuth: null };
  try {
    const u = new URL(input);
    if (!u.username && !u.password) return { url: input, basicAuth: null };
    const user = decodeURIComponent(u.username || '');
    const pass = decodeURIComponent(u.password || '');
    u.username = '';
    u.password = '';
    // URL.toString() normalizes trailing slash on origin-only URLs — strip it
    // so the result round-trips cleanly through normalizeBaseUrl.
    let clean = u.toString();
    if (!u.pathname || u.pathname === '/') clean = clean.replace(/\/$/, '');
    return { url: clean, basicAuth: Buffer.from(user + ':' + pass).toString('base64') };
  } catch {
    return { url: input, basicAuth: null };
  }
}

ipcMain.handle('endpoint:save', (event, preset) => {
  if (!preset || typeof preset !== 'object') {
    throw new Error('endpoint:save requires a preset object');
  }
  const list = readEndpoints();
  const id = preset.id || ('ep_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8));

  // Optional fallbackId: must reference another existing preset, never self.
  // Empty string / undefined / null all mean "no fallback".
  let fallbackId = null;
  if (preset.fallbackId) {
    if (preset.fallbackId === id) {
      return { ok: false, error: 'Fallback cannot be the same preset.' };
    }
    if (!list.find((e) => e && e.id === preset.fallbackId)) {
      return { ok: false, error: 'Fallback endpoint does not exist.' };
    }
    fallbackId = String(preset.fallbackId);
  }

  // Optional context window — used by the column ctx meter as denominator.
  // Falsy/invalid values are stored as null so renderer treats it as "unset".
  let contextWindow = null;
  if (preset.contextWindow != null) {
    const n = typeof preset.contextWindow === 'string' ? parseInt(preset.contextWindow, 10) : preset.contextWindow;
    if (Number.isFinite(n) && n > 0) contextWindow = n;
  }

  const stored = {
    id,
    name: String(preset.name || '').trim(),
    baseUrl: normalizeBaseUrl(preset.baseUrl),
    model: String(preset.model || '').trim(),
    authToken: encryptToken(String(preset.authToken || '')),
    fallbackId,
    contextWindow
  };
  const idx = list.findIndex((e) => e && e.id === id);
  if (idx >= 0) list[idx] = stored;
  else list.push(stored);
  writeEndpoints(list);
  // Push to all windows so other open instances reload their dropdown.
  BrowserWindow.getAllWindows().forEach((w) => {
    try { w.webContents.send('endpoints:updated'); } catch { /* ignore */ }
  });
  return { id, ok: true };
});

ipcMain.handle('endpoint:delete', (event, id) => {
  const list = readEndpoints().filter((e) => e && e.id !== id);
  writeEndpoints(list);
  BrowserWindow.getAllWindows().forEach((w) => {
    try { w.webContents.send('endpoints:updated'); } catch { /* ignore */ }
  });
  return { ok: true };
});

ipcMain.handle('endpoint:getEnv', (event, id, modelOverride) => {
  return buildEndpointEnv(id, modelOverride);
});

ipcMain.handle('endpoint:fetchModels', async (event, args) => {
  // Accept either `http://host:port` or `http://host:port/v1`; we store the
  // bare host but tolerate either form on the way in.
  const baseUrl = normalizeBaseUrl((args && args.baseUrl) || '');
  const authToken = String((args && args.authToken) || '');
  if (!baseUrl) return { ok: false, error: 'Base URL is required' };
  // URL-embedded creds (ngrok-style basic auth) must be stripped before fetch
  // — undici refuses URLs with userinfo. Promote them to a Basic auth header.
  // If both URL creds and an explicit token exist, URL creds win because the
  // proxy layer is what's gating the request.
  const { url: cleanBase, basicAuth } = extractUrlCredentials(baseUrl);
  const url = cleanBase + '/v1/models';
  const headers = {};
  if (basicAuth) headers['Authorization'] = 'Basic ' + basicAuth;
  else if (authToken) headers['Authorization'] = 'Bearer ' + authToken;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    let res;
    try {
      res = await fetch(url, {
        method: 'GET',
        headers,
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) return { ok: false, error: 'HTTP ' + res.status + ' ' + res.statusText };
    const data = await res.json();
    const arr = Array.isArray(data && data.data) ? data.data : (Array.isArray(data) ? data : []);
    const models = arr.map((m) => (m && (m.id || m.model || m.name)) || '').filter(Boolean);
    // Best-effort context-length probe. LM Studio surfaces these on /v1/models;
    // vLLM uses max_model_len; some servers use context_length or n_ctx.
    function pickCtx(m) {
      if (!m || typeof m !== 'object') return null;
      const candidates = [
        m.loaded_context_length, m.max_context_length, m.context_length,
        m.max_model_len, m.n_ctx, m.context_window
      ];
      for (const v of candidates) {
        const n = typeof v === 'string' ? parseInt(v, 10) : v;
        if (Number.isFinite(n) && n > 0) return n;
      }
      return null;
    }
    const modelInfo = arr
      .map((m) => ({ id: (m && (m.id || m.model || m.name)) || '', context: pickCtx(m) }))
      .filter((m) => m.id);
    return { ok: true, models, modelInfo };
  } catch (err) {
    const msg = err && err.name === 'AbortError' ? 'Request timed out' : (err && err.message) || 'Fetch failed';
    return { ok: false, error: msg };
  }
});

// --- Profile (multi-subscription) IPC handlers ---

ipcMain.handle('profile:list', () => {
  const store = readProfiles();
  return {
    defaultProfileId: store.defaultProfileId,
    profiles: store.profiles.map((p) => ({
      id: p.id,
      name: p.name || '',
      colour: p.colour || DEFAULT_PRIMARY.colour,
      isPrimary: !p.configDir,
      // Sign-in status, so the Subscriptions panel can say "needs /login"
      // without the renderer ever seeing a token.
      signedIn: profileHasCredentials(p)
    }))
  };
});

ipcMain.handle('profile:create', (event, input) => {
  // Unverified whether the macOS keychain service "Claude Code-credentials"
  // (see usage:getPlanLimits above) is scoped per CLAUDE_CONFIG_DIR — if it
  // isn't, two accounts fight over one keychain slot. Refuse until that's
  // proven safe rather than create a profile that can never sign in.
  if (process.platform === 'darwin') {
    return {
      ok: false, error: 'unsupported-platform',
      message: 'Multiple subscriptions are not supported on macOS yet — the Claude CLI may store all credentials in a single keychain entry. This is unverified; see docs/superpowers/specs/2026-07-27-multi-subscription-profiles-design.md.'
    };
  }
  const name = String((input && input.name) || '').trim();
  if (!name) return { ok: false, error: 'Name is required.' };
  const store = readProfiles();
  if (store.profiles.length >= 8) return { ok: false, error: 'Profile limit reached (8).' };

  const id = 'pf_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  // The app allocates the directory. A user-supplied path is never accepted —
  // that is what keeps assertInsideAllowedRoots correct without a new root.
  const configDir = path.join(PROFILES_DIR, id);
  try {
    fs.mkdirSync(configDir, { recursive: true });
    seedProfileDir(configDir);
  } catch (e) {
    return { ok: false, error: 'Could not create profile directory: ' + e.message };
  }

  store.profiles.push({
    id, name,
    configDir,
    colour: String((input && input.colour) || '#5b8def')
  });
  writeProfiles(store);
  invalidateProfileCredsCache(id);
  return { ok: true, id, configDir };
});

ipcMain.handle('profile:reseed', (event, id) => {
  const p = readProfiles().profiles.find((x) => x && x.id === id);
  if (!p || !p.configDir) return { ok: false, error: 'Cannot re-seed Primary.' };
  try { seedProfileDir(p.configDir); invalidateProfileCredsCache(id); return { ok: true }; }
  catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('profile:update', (event, input) => {
  const id = input && input.id;
  const store = readProfiles();
  const p = store.profiles.find((x) => x && x.id === id);
  if (!p) return { ok: false, error: 'No such profile.' };
  if (input.name != null) p.name = String(input.name).trim() || p.name;
  if (input.colour != null) p.colour = String(input.colour);
  // configDir is app-owned and never accepted from the renderer.
  writeProfiles(store);
  return { ok: true };
});

ipcMain.handle('profile:setDefault', (event, id) => {
  const store = readProfiles();
  if (!store.profiles.find((p) => p && p.id === id)) return { ok: false, error: 'No such profile.' };
  store.defaultProfileId = id;
  writeProfiles(store);
  return { ok: true };
});

ipcMain.handle('profile:delete', (event, id) => {
  if (id === PRIMARY_ID) return { ok: false, error: 'Primary cannot be deleted.' };
  const store = readProfiles();
  const p = store.profiles.find((x) => x && x.id === id);
  if (!p) return { ok: false, error: 'No such profile.' };

  // Clear dangling references BEFORE removing the profile so nothing ever
  // resolves through the unknown-id path in normal operation.
  const reassigned = clearProfileReferences(id);

  // The profile is de-registered from profiles.json regardless of what
  // happens below — a tampered entry must be clearable without granting it
  // a delete.
  const dir = profileDirToRemove(p);
  if (dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); }
    catch (e) { console.warn('[profiles] could not remove dir', e.message); }
  } else {
    console.warn('[profiles] refusing to remove configDir outside the profiles root:', p.configDir);
  }

  store.profiles = store.profiles.filter((x) => x.id !== id);
  if (store.defaultProfileId === id) store.defaultProfileId = PRIMARY_ID;
  writeProfiles(store);
  invalidateProfileCredsCache(id);
  return { ok: true, reassigned };
});

ipcMain.handle('profile:resolve', (event, sel) => {
  const r = resolveProfileFor(sel || {});
  return { id: r.id, name: r.name, colour: r.colour, isPrimary: r.isPrimary, env: r.env };
});

ipcMain.handle('popout:setTransfer', (event, projectKey, transferList) => {
  if (transferList && transferList.length > 0) {
    pendingPopoutTransfers.set(projectKey, transferList);
  } else {
    pendingPopoutTransfers.delete(projectKey);
  }
});

ipcMain.handle('popout:takeTransfer', (event, projectKey) => {
  const list = pendingPopoutTransfers.get(projectKey);
  pendingPopoutTransfers.delete(projectKey);
  return list || null;
});

ipcMain.handle('project:popOut', (event, projectKey) => {
  // A choice made immediately before moving the column may still be queued.
  flushPendingConfig();
  const cfg = readConfig();
  const project = cfg.projects.find((p) => p.path === projectKey);
  if (!project) return false;
  project.poppedOut = true;
  scheduleWriteConfig(cfg);
  // The receiving window reads projects from disk as soon as it opens.
  flushPendingConfig();
  broadcastConfigUpdated(cfg);
  createProjectWindow(projectKey);
  return true;
});

ipcMain.handle('project:popIn', (event, projectKey) => {
  // The close handler broadcasts after collecting the live PTYs. An earlier
  // broadcast races it and starts a second set from sessions.json.
  const win = popoutWindows.get(projectKey);
  if (win && !win.isDestroyed()) {
    win.close();
    return true;
  }
  const cfg = readConfig();
  const project = cfg.projects.find((p) => p.path === projectKey);
  if (!project) return false;
  project.poppedOut = false;
  scheduleWriteConfig(cfg);
  broadcastConfigUpdated(cfg);
  return true;
});

ipcMain.handle('project:focusPopoutWindow', (event, projectKey) => {
  const win = popoutWindows.get(projectKey);
  if (!win || win.isDestroyed()) return false;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  return true;
});

ipcMain.handle('project:closePopoutWindow', (event, projectKey) => {
  const win = popoutWindows.get(projectKey);
  if (win && !win.isDestroyed()) {
    // Sentinel so the close handler skips its config bookkeeping.
    win._skipCloseBookkeeping = true;
    win.close();
  }
  return true;
});

ipcMain.handle('app:getStartWithOS', () => {
  // In dev (`npm start`), process.execPath is the bundled electron.exe with no
  // app-path arg, so any registration would launch Electron's default welcome
  // screen on boot. Pretend the setting is off so the UI stays consistent with
  // setStartWithOS being a no-op.
  if (!app.isPackaged) return false;
  // On Windows, getLoginItemSettings only reports openAtLogin: true when the
  // stored registry entry's args exactly match what we query with. Since the
  // setter writes ['--hidden'], the getter must query with ['--hidden'] too —
  // querying with the default [] silently returned false even when the
  // registry entry was present, so the checkbox un-ticked itself on every
  // re-open of the Settings modal. macOS ignores `args`, so this is a no-op
  // there.
  const lookup = process.platform === 'darwin' ? {} : { args: ['--hidden'] };
  return app.getLoginItemSettings(lookup).openAtLogin;
});

ipcMain.handle('app:setStartWithOS', (event, enabled) => {
  // Refuse to register a startup item from dev — process.execPath points at
  // node_modules\electron\dist\electron.exe and Windows would launch the
  // default Electron welcome screen on boot.
  if (!app.isPackaged) return;
  if (process.platform === 'darwin') {
    app.setLoginItemSettings({
      openAtLogin: enabled
    });
  } else {
    app.setLoginItemSettings({
      openAtLogin: enabled,
      args: enabled ? ['--hidden'] : []
    });
  }
});

ipcMain.handle('theme:setTitleBarOverlay', (event, colors) => {
  const apply = (win) => {
    if (!win || win.isDestroyed()) return;
    win.setTitleBarOverlay({
      color: colors.color,
      symbolColor: colors.symbolColor,
      height: 40
    });
    win.setBackgroundColor(colors.color);
  };
  apply(mainWindow);
  for (const win of popoutWindows.values()) apply(win);
});

// --- Session Management ---

// Convert a project path to Claude's project key format.
// Claude CLI encodes every non-alphanumeric character (colons, slashes,
// backslashes, spaces, dots, underscores, …) as a single '-'. Consecutive
// non-alphanumerics each become their own '-' (no collapsing). Leading '-'s
// are stripped so unix paths starting with '/' don't begin with a separator.
// Examples:
//   D:\Git Repos\Claudes  → D--Git-Repos-Claudes
//   /Users/devel          → Users-devel
//   D:\foo\.bar           → D--foo--bar
function projectPathToClaudeKey(projectPath) {
  // Claude CLI uses the raw substitution, keeping any leading dashes — so
  // /Users/ashleypayne/Repos/Claudes becomes -Users-ashleypayne-Repos-Claudes
  // on macOS/Linux. The earlier `.replace(/^-+/, '')` stripped that leading
  // dash, making session discovery silently miss every directory on Unix
  // hosts (Windows paths start with a drive letter so they weren't affected).
  return projectPath.replace(/[^a-zA-Z0-9]/g, '-');
}

// Get recent session IDs for a project by scanning Claude's data directory
ipcMain.handle('sessions:getRecent', (event, projectPath, profileId) => {
  const claudeKey = projectPathToClaudeKey(projectPath);
  const claudeProjectDir = path.join(claudeRootFor(profileId), 'projects', claudeKey);

  try {
    if (!fs.existsSync(claudeProjectDir)) return [];

    const files = fs.readdirSync(claudeProjectDir)
      .filter(f => f.endsWith('.jsonl'))
      .map(f => {
        const filePath = path.join(claudeProjectDir, f);
        const stat = fs.statSync(filePath);
        let size = 0;
        try { size = stat.size; } catch { size = 0; }
        return {
          sessionId: f.replace('.jsonl', ''),
          modified: stat.mtimeMs,
          size
        };
      })
      .sort((a, b) => b.modified - a.modified);

    return files;
  } catch {
    return [];
  }
});

// Does a session's transcript actually exist on disk? Used before a respawn so
// we never `--resume` a phantom session id (Claude errors "No conversation
// found"). Validates the id charset to keep it strictly a filename.
ipcMain.handle('sessions:exists', (event, projectPath, sessionId, profileId) => {
  if (!projectPath || typeof sessionId !== 'string' || !/^[A-Za-z0-9-]+$/.test(sessionId)) return false;
  try {
    const claudeKey = projectPathToClaudeKey(projectPath);
    const f = path.join(claudeRootFor(profileId), 'projects', claudeKey, sessionId + '.jsonl');
    return fs.existsSync(f) && fs.statSync(f).size > 0;
  } catch (e) { return false; }
});

// Live automation/headless/manager session ids — interactive columns must never
// adopt one as their own sessionId. Renderer fetches this once on startup and
// then keeps in sync via the 'sessions:backgroundIds' broadcast.
ipcMain.handle('sessions:getBackgroundIds', () => Array.from(backgroundSessionIds, ([id, profileId]) => ({ id, profileId })));

// Get the title (first user message) from a Claude session JSONL file
ipcMain.handle('sessions:getTitle', (event, projectPath, sessionId, profileId) => {
  const claudeKey = projectPathToClaudeKey(projectPath);
  const jsonlPath = path.join(claudeRootFor(profileId), 'projects', claudeKey, sessionId + '.jsonl');
  try {
    // Read only first 32KB — the first user message is always near the top
    const fd = fs.openSync(jsonlPath, 'r');
    const buf = Buffer.alloc(32768);
    const bytesRead = fs.readSync(fd, buf, 0, 32768, 0);
    fs.closeSync(fd);
    const content = buf.toString('utf8', 0, bytesRead);
    const lines = content.split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.type === 'user' && msg.message && msg.message.content) {
        let text = typeof msg.message.content === 'string'
          ? msg.message.content
          : msg.message.content.filter(b => b.type === 'text').map(b => b.text).join(' ');
        // Strip XML/HTML delimiters (from skill invocations etc.)
        text = text.replace(/[<>]/g, '').trim();
        if (!text) continue;
        const firstLine = text.split('\n')[0].trim();
        if (!firstLine) continue;
        return firstLine.length > 40 ? firstLine.substring(0, 37) + '...' : firstLine;
      }
    }
    return null;
  } catch {
    return null;
  }
});

const { extractSendUserFileRecords } = require('./lib/user-file-attachments');
const SCAN_SESSION_MAX_ATTACHMENTS = 24;

// Restoring N columns fires N of these at once; without a limit, N concurrent
// streams over tens-of-MB transcripts stall the main process. A single-flight
// queue runs them one at a time — later requests wait rather than reject.
const SCAN_SESSION_TIMEOUT_MS = 30000;
let scanSessionQueueTail = Promise.resolve();
function queueScanSession(run) {
  // A stream that never emits 'close' or 'error' (a FIFO, a hung network
  // mount) would otherwise wedge the tail forever — every attachment
  // backfill for the rest of the app's lifetime would silently never
  // resolve. Race against a timeout so the chain always advances; the
  // orphaned scan is left to finish (or not) on its own.
  const withTimeout = () => Promise.race([
    run(),
    new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: 'timeout' }), SCAN_SESSION_TIMEOUT_MS)),
  ]);
  const result = scanSessionQueueTail.then(withTimeout, withTimeout);
  scanSessionQueueTail = result.then(() => {}, () => {});
  return result;
}

function scanSessionForAttachments(projectPath, sessionId, profileId) {
  const claudeKey = projectPathToClaudeKey(projectPath);
  const jsonlPath = path.join(claudeRootFor(profileId), 'projects', claudeKey, sessionId + '.jsonl');
  return new Promise((resolve) => {
    let stream;
    try {
      stream = fs.createReadStream(jsonlPath, { encoding: 'utf8' });
    } catch {
      resolve({ ok: false, error: 'read failed' });
      return;
    }
    stream.on('error', () => resolve({ ok: false, error: 'read failed' }));
    const readline = require('readline');
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    // Cap as we go rather than accumulating the whole file then slicing at
    // close — a pathological transcript would otherwise buffer every match
    // in memory before we ever get to trim it down.
    const records = [];
    rl.on('line', (line) => {
      if (line.indexOf('SendUserFile') === -1) return;
      const found = extractSendUserFileRecords(line);
      for (const rec of found) {
        records.push(rec);
        if (records.length > SCAN_SESSION_MAX_ATTACHMENTS) records.shift();
      }
    });
    rl.on('close', () => {
      resolve({ ok: true, records });
    });
  });
}

// Backfill a restored/resumed column's attachment strip with SendUserFile
// records already sitting in the transcript — the live PreToolUse hook only
// fires for NEW events, so anything Claude sent earlier in the session has
// to be recovered from disk. Streams the transcript line by line and
// cheap-rejects lines that don't mention SendUserFile before JSON.parse:
// these files can be tens of MB, most of it unrelated base64 in tool
// results, so parsing every line would stall the main process.
ipcMain.handle('attachments:scanSession', (event, projectPath, sessionId, profileId) => {
  if (!projectPath || typeof sessionId !== 'string' || !/^[A-Za-z0-9-]+$/.test(sessionId)) {
    return Promise.resolve({ ok: false, error: 'invalid session' });
  }
  return queueScanSession(() => scanSessionForAttachments(projectPath, sessionId, profileId));
});

// Images the user pasted or dropped into a Claude prompt exist only as base64
// inside the transcript. Copy each one to ~/.claudes/pasted-images/<session>/
// so the attachment strip can show it like any other image file. CONFIG_DIR is
// already an allowed root, so attachments:readImage reads these without any
// change to its guard.
const PastedImages = require('./lib/pasted-images');
const PASTED_IMAGES_DIR = path.join(CONFIG_DIR, 'pasted-images');
const PASTED_SCAN_CHUNK = 1024 * 1024;
const PASTED_MAX_LINE = 64 * 1024 * 1024;
const PASTED_KEEP_DAYS = 30;
const USER_LINE_MARK = Buffer.from('"type":"user"');
const IMAGE_BLOCK_MARK = Buffer.from('"type":"image"');

// Reads the transcript from `fromOffset` to its current end and returns the
// pasted images found as strip records, plus the offset just past the last
// complete line, so the next call reads only what was appended. A shorter
// file than the offset means it was replaced: start again from 0.
async function scanPastedImages(projectPath, sessionId, profileId, fromOffset) {
  const jsonlPath = path.join(claudeRootFor(profileId), 'projects', projectPathToClaudeKey(projectPath), sessionId + '.jsonl');
  let fh;
  try { fh = await fs.promises.open(jsonlPath, 'r'); } catch { return { ok: false, error: 'read failed' }; }
  const records = [];
  let start = 0;
  let consumed = 0;
  try {
    const size = (await fh.stat()).size;
    start = (Number.isInteger(fromOffset) && fromOffset >= 0 && fromOffset <= size) ? fromOffset : 0;
    const outDir = path.join(PASTED_IMAGES_DIR, sessionId);
    let pending = [];
    let pendingLen = 0;
    let skipping = false; // inside a line longer than PASTED_MAX_LINE
    let pos = start;
    const handleLine = async (buf) => {
      if (buf.indexOf(USER_LINE_MARK) === -1 || buf.indexOf(IMAGE_BLOCK_MARK) === -1) return;
      const found = PastedImages.extractPastedImages(buf.toString('utf8'));
      if (!found) return;
      const files = [];
      for (const im of found.images) {
        if (PastedImages.decodedSize(im.data) > 8 * 1024 * 1024) continue; // over the readImage cap
        const filePath = path.join(outDir, PastedImages.cacheFileName(found.uuid, im.index, im.ext));
        try {
          await fs.promises.mkdir(outDir, { recursive: true });
          await fs.promises.writeFile(filePath, Buffer.from(im.data, 'base64'), { flag: 'wx' });
        } catch (err) {
          if (!err || err.code !== 'EEXIST') continue;
        }
        files.push({ path: filePath, name: im.label, ext: im.ext, kind: 'image' });
      }
      if (!files.length) return;
      // Keeps the folder's age current for prunePastedImages while it is in use.
      try { const now = new Date(); await fs.promises.utimes(outDir, now, now); } catch { /* ignore */ }
      records.push({ toolUseId: null, caption: found.caption, timestamp: found.timestamp, source: 'pasted', files });
      if (records.length > SCAN_SESSION_MAX_ATTACHMENTS) records.shift();
    };
    while (pos < size) {
      const len = Math.min(PASTED_SCAN_CHUNK, size - pos);
      const chunk = Buffer.alloc(len);
      const { bytesRead } = await fh.read(chunk, 0, len, pos);
      if (!bytesRead) break;
      let from = 0;
      let nl;
      while ((nl = chunk.indexOf(0x0a, from)) !== -1 && nl < bytesRead) {
        if (!skipping) {
          pending.push(chunk.subarray(from, nl));
          await handleLine(pending.length === 1 ? pending[0] : Buffer.concat(pending));
        }
        pending = []; pendingLen = 0; skipping = false;
        consumed = pos + nl + 1 - start;
        from = nl + 1;
      }
      if (from < bytesRead && !skipping) {
        pending.push(chunk.subarray(from, bytesRead));
        pendingLen += bytesRead - from;
        if (pendingLen > PASTED_MAX_LINE) { pending = []; pendingLen = 0; skipping = true; }
      }
      pos += bytesRead;
    }
  } catch {
    return { ok: false, error: 'read failed' };
  } finally {
    try { await fh.close(); } catch { /* ignore */ }
  }
  return { ok: true, records, nextOffset: start + consumed };
}

ipcMain.handle('attachments:scanPastedImages', (event, projectPath, sessionId, profileId, fromOffset) => {
  if (!projectPath || typeof projectPath !== 'string' || typeof sessionId !== 'string' || !/^[A-Za-z0-9-]+$/.test(sessionId)) {
    return Promise.resolve({ ok: false, error: 'invalid session' });
  }
  return queueScanSession(() => scanPastedImages(projectPath, sessionId, profileId, fromOffset));
});

// The images are copies of what is in the transcript, and a later scan writes
// them again if needed, so session folders untouched for 30 days are removed.
function prunePastedImages() {
  let names;
  try { names = fs.readdirSync(PASTED_IMAGES_DIR); } catch { return; }
  const cutoff = Date.now() - PASTED_KEEP_DAYS * 24 * 60 * 60 * 1000;
  for (const name of names) {
    if (!/^[A-Za-z0-9-]+$/.test(name)) continue;
    const dir = path.join(PASTED_IMAGES_DIR, name);
    try {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || st.mtimeMs > cutoff) continue;
      assertInsideParent(dir, PASTED_IMAGES_DIR);
      fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* leave it */ }
  }
}

// Phase 3: detect which worktree the session is actively working in by
// scanning the JSONL tail for `cd <path>` commands and `"file_path":"..."`
// entries. The Claude CLI's recorded gitBranch reflects ITS own cwd (project
// root) — useless for sessions that do their work via Bash `cd worktree && ...`.
ipcMain.handle('git:detectSessionWorktree', async (event, projectPath, sessionId, profileId) => {
  if (!projectPath || !sessionId) return null;
  try {
    const claudeKey = projectPathToClaudeKey(projectPath);
    const jsonlPath = path.join(claudeRootFor(profileId), 'projects', claudeKey, sessionId + '.jsonl');
    const stat = fs.statSync(jsonlPath);
    const tailSize = Math.min(stat.size, 512 * 1024);
    if (tailSize === 0) return null;
    const fd = fs.openSync(jsonlPath, 'r');
    let content;
    try {
      const buf = Buffer.alloc(tailSize);
      fs.readSync(fd, buf, 0, tailSize, stat.size - tailSize);
      content = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    const worktrees = await listGitWorktrees(projectPath);
    return detectActiveWorktree(content, worktrees);
  } catch {
    return null;
  }
});

// Save/load session state per project.
//
// Disk shape (synthesized v2): { version: 2, sessions: [...], rowHeightRatios: [...],
//   workspaces: { "<ws-id>": { sessions: [...], rowHeightRatios: [...] } } }
// Each session entry: { sessionId, title, rowIdx, widthRatio }
// Legacy shapes:
//   - HEAD-only v2 (pre-workspaces): { version: 2, rows: [{ heightRatio, columns: [...] }] }
//   - personal/main flat: { sessions: [...], workspaces: { id: { sessions: [...] } } }
//   - very old: bare array
// Renderer's persistSessions/restoreSessions handle promotion; main.js just persists the blob atomically
// (tmp+rename so a partial write can't corrupt multi-workspace state).
ipcMain.handle('sessions:save', (event, projectPath, blob) => {
  const safeBase = assertInsideAllowedRoots(projectPath);
  const claudesDir = path.join(safeBase, '.claudes');
  if (!fs.existsSync(claudesDir)) {
    fs.mkdirSync(claudesDir, { recursive: true });
  }
  const target = path.join(claudesDir, 'sessions.json');
  const tmp = target + '.tmp';
  // Accept either the new blob shape or a bare array (legacy callers).
  // Spread the input first so top-level fields like `version` and `rowHeightRatios`
  // round-trip; then overwrite `sessions` and `workspaces` with defensive defaults.
  const payload = Array.isArray(blob)
    ? { sessions: blob, workspaces: {} }
    : {
        ...((blob && typeof blob === 'object') ? blob : {}),
        sessions: Array.isArray(blob && blob.sessions) ? blob.sessions : [],
        workspaces: (blob && blob.workspaces && typeof blob.workspaces === 'object') ? blob.workspaces : {}
      };
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmp, target);
});

// Rejects when the file is there but can't be read. Never turn that into an empty list here: the
// renderer saves by loading, changing its own part and writing the lot back.
ipcMain.handle('sessions:load', (event, projectPath) => {
  let safeBase;
  try {
    try {
      safeBase = assertInsideAllowedRoots(projectPath);
    } catch {
      flushPendingConfig(); // a project added a moment ago is only allowed once the config is written
      safeBase = assertInsideAllowedRoots(projectPath);
    }
  } catch (err) {
    // A project we do allow, so the config couldn't be read just now and may be by the next save.
    if (authorizedProjectRoots.has(path.resolve(projectPath))) throw err;
    return { sessions: [], workspaces: {} }; // sessions:save refuses this folder for the whole run
  }
  return readSessionsFile(path.join(safeBase, '.claudes', 'sessions.json'));
});

// --- Sticky Notes Persistence ---
// Primary: <project>/.claudes/sticky-notes.json (back-compat with pre-workspaces users).
// Sub-workspace: <project>/.claudes/sticky-notes-<workspaceId>.json — one overlay per workspace.
// Writes are debounced per-(project, workspace), atomic (tmp + rename), and flushed on quit.
// Malformed JSON on load is quarantined to sticky-notes.corrupt-<ts>.json so user content isn't silently overwritten.

const STICKY_NOTES_WRITE_DEBOUNCE_MS = 400;
const pendingStickyNotes = new Map(); // stickyKey -> { projectPath, workspaceId, timer, notes }

function stickyKey(projectPath, workspaceId) {
  return (workspaceId == null) ? projectPath : (projectPath + '::' + workspaceId);
}

function stickyNotesFile(projectPath, workspaceId) {
  const dir = path.join(projectPath, '.claudes');
  if (workspaceId == null) return path.join(dir, 'sticky-notes.json');
  // workspaceId lands in the filename — strip anything that isn't a safe id token
  // so it can't traverse out of .claudes. Legit ids are UUIDs ([0-9a-f-]), unchanged.
  const wid = String(workspaceId).replace(/[^A-Za-z0-9_-]/g, '');
  return path.join(dir, 'sticky-notes-' + wid + '.json');
}

function writeStickyNotesAtomic(projectPath, workspaceId, notes) {
  const claudesDir = path.join(projectPath, '.claudes');
  if (!fs.existsSync(claudesDir)) {
    fs.mkdirSync(claudesDir, { recursive: true });
  }
  const target = stickyNotesFile(projectPath, workspaceId);
  const tmp = target + '.tmp';
  const payload = JSON.stringify({ notes: Array.isArray(notes) ? notes : [] }, null, 2);
  fs.writeFileSync(tmp, payload, 'utf8');
  fs.renameSync(tmp, target);
}

function scheduleWriteStickyNotes(projectPath, workspaceId, notes) {
  const key = stickyKey(projectPath, workspaceId);
  const existing = pendingStickyNotes.get(key);
  if (existing && existing.timer) {
    clearTimeout(existing.timer);
  }
  const entry = { projectPath, workspaceId, notes, timer: null };
  entry.timer = setTimeout(() => {
    pendingStickyNotes.delete(key);
    try { writeStickyNotesAtomic(projectPath, workspaceId, entry.notes); } catch (err) { console.error('writeStickyNotes failed:', err); }
  }, STICKY_NOTES_WRITE_DEBOUNCE_MS);
  pendingStickyNotes.set(key, entry);
}

function flushPendingStickyNotes() {
  for (const [, entry] of pendingStickyNotes.entries()) {
    if (entry.timer) clearTimeout(entry.timer);
    try { writeStickyNotesAtomic(entry.projectPath, entry.workspaceId, entry.notes); } catch (err) { console.error('writeStickyNotes failed:', err); }
  }
  pendingStickyNotes.clear();
}

ipcMain.handle('sticky-notes:load', (event, projectPath, workspaceId) => {
  try { assertInsideAllowedRoots(projectPath); } catch { return []; }
  const notesFile = stickyNotesFile(projectPath, workspaceId);
  if (!fs.existsSync(notesFile)) return [];
  let raw;
  try {
    raw = fs.readFileSync(notesFile, 'utf8');
  } catch {
    return [];
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    try {
      const corrupt = path.join(projectPath, '.claudes',
        'sticky-notes' + (workspaceId == null ? '' : '-' + workspaceId) + '.corrupt-' + Date.now() + '.json');
      fs.renameSync(notesFile, corrupt);
    } catch (err) {
      console.error('sticky-notes quarantine failed:', err);
    }
    return [];
  }
  const notes = Array.isArray(data && data.notes) ? data.notes : [];
  // Forward-compat defaults for v1 files that lack new keys.
  return notes.map((n) => {
    const out = {
      id: n.id,
      content: typeof n.content === 'string' ? n.content : '',
      x: typeof n.x === 'number' ? n.x : 20,
      y: typeof n.y === 'number' ? n.y : 20,
      width: typeof n.width === 'number' ? n.width : 240,
      height: typeof n.height === 'number' ? n.height : 180,
      color: typeof n.color === 'string' ? n.color : 'yellow',
      fontSize: typeof n.fontSize === 'number' ? n.fontSize : 15
    };
    if (n.anchor && typeof n.anchor === 'object') out.anchor = n.anchor;
    return out;
  });
});

ipcMain.handle('sticky-notes:save', (event, projectPath, workspaceId, notes) => {
  try { assertInsideAllowedRoots(projectPath); } catch { return; }
  scheduleWriteStickyNotes(projectPath, workspaceId, notes);
});

// Scrub all sticky-notes-<wsId>* and review-comments-<wsId>-* artifacts for a workspace.
// Implementation lives in lib/workspace-scrub.js so it's testable without booting Electron.
ipcMain.handle('workspace:scrubArtifacts', (event, projectPath, wsId) => {
  try {
    assertInsideAllowedRoots(projectPath); // scrub deletes under projectPath/.claudes — contain it
    return WorkspaceScrub.scrubArtifactsImpl(projectPath, wsId);
  } catch (err) {
    console.error('workspace:scrubArtifacts failed:', err);
    return { removed: 0 };
  }
});

// --- Named layouts (per project, persisted in projects.json) ---
//
// A layout snapshot is the user's chosen arrangement of rows / columns for a
// project: how many columns, what each spawns (claude vs custom cmd), the env
// it carries (endpoint preset, model), and any column title. Restoring a
// layout re-spawns those columns in the same shape — useful for "investigate
// bug X" vs "review PRs" workflows.

function listLayouts(projectPath) {
  const cfg = readConfig();
  const proj = (cfg.projects || []).find(p => p && p.path === projectPath);
  return (proj && Array.isArray(proj.layouts)) ? proj.layouts : [];
}
function saveLayouts(projectPath, layouts) {
  const cfg = readConfig();
  const proj = (cfg.projects || []).find(p => p && p.path === projectPath);
  if (!proj) return false;
  proj.layouts = Array.isArray(layouts) ? layouts : [];
  writeConfig(cfg);
  return true;
}

ipcMain.handle('layouts:list', (event, projectPath) => listLayouts(projectPath));
ipcMain.handle('layouts:save', (event, projectPath, name, layout) => {
  if (typeof name !== 'string' || !name.trim()) return { ok: false, error: 'name required' };
  if (!layout || typeof layout !== 'object') return { ok: false, error: 'layout required' };
  const existing = listLayouts(projectPath);
  const next = existing.filter(l => l.name !== name);
  next.push({ name: name.trim(), savedAt: Date.now(), layout });
  return { ok: saveLayouts(projectPath, next) };
});
ipcMain.handle('layouts:delete', (event, projectPath, name) => {
  const existing = listLayouts(projectPath);
  return { ok: saveLayouts(projectPath, existing.filter(l => l.name !== name)) };
});

// --- MCP server config (.mcp.json) ---
//
// .mcp.json lives at the project root and follows the Claude Code schema:
//   { "mcpServers": { "name": { "command", "args", "env", "transport" } } }
// We expose read/write IPCs so the renderer can offer a CRUD UI without
// users editing JSON by hand.
ipcMain.handle('mcp:read', (event, projectPath) => {
  try {
    const safeBase = assertInsideAllowedRoots(projectPath);
    const filePath = path.join(safeBase, '.mcp.json');
    if (!fs.existsSync(filePath)) return { exists: false, mcpServers: {} };
    const raw = fs.readFileSync(filePath, 'utf8');
    const data = JSON.parse(raw);
    return { exists: true, mcpServers: (data && data.mcpServers) || {} };
  } catch (err) {
    return { exists: false, mcpServers: {}, error: err && err.message };
  }
});

ipcMain.handle('mcp:write', (event, projectPath, mcpServers) => {
  try {
    const safeBase = assertInsideAllowedRoots(projectPath);
    if (!mcpServers || typeof mcpServers !== 'object') return { ok: false, error: 'mcpServers must be an object' };
    // Re-read existing file to preserve top-level keys we don't manage (e.g. some
    // forks store additional settings here). Fall back to a fresh object when absent.
    const filePath = path.join(safeBase, '.mcp.json');
    let existing = {};
    try { existing = JSON.parse(fs.readFileSync(filePath, 'utf8')); }
    catch { /* missing or malformed — overwrite from scratch */ }
    const out = Object.assign({}, existing, { mcpServers });
    fs.writeFileSync(filePath, JSON.stringify(out, null, 2), 'utf8');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.message };
  }
});

// --- Claude Code extensions discovery ---
// Lists files under .claude/{agents,skills,commands} both project-local and
// global (~/.claude). The renderer uses this to surface a unified manager UI
// without each request scanning each scope separately.
ipcMain.handle('extensions:list', (event, projectPath) => {
  const out = { agents: [], skills: [], commands: [] };

  function scanScope(baseDir, scope) {
    function scanCategory(category) {
      const dir = path.join(baseDir, category);
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch { return; }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          // skills/<name>/SKILL.md style
          const skillFile = path.join(full, 'SKILL.md');
          if (fs.existsSync(skillFile)) {
            out[category].push({ name: e.name, path: skillFile, scope });
            continue;
          }
          // commands can also be nested directories (subdirs of namespaced commands)
          try {
            const inner = fs.readdirSync(full, { withFileTypes: true });
            for (const i of inner) {
              if (i.isFile() && (i.name.endsWith('.md') || i.name.endsWith('.json'))) {
                out[category].push({ name: e.name + '/' + i.name.replace(/\.(md|json)$/, ''), path: path.join(full, i.name), scope });
              }
            }
          } catch { /* unreadable */ }
        } else if (e.isFile() && (e.name.endsWith('.md') || e.name.endsWith('.json'))) {
          out[category].push({ name: e.name.replace(/\.(md|json)$/, ''), path: full, scope });
        }
      }
    }
    scanCategory('agents');
    scanCategory('skills');
    scanCategory('commands');
  }

  // Global first so project entries shadow global ones with the same name in
  // the renderer's grouping. .claude is always an allowed root.
  scanScope(path.join(os.homedir(), '.claude'), 'global');
  try {
    if (projectPath) {
      const safe = assertInsideAllowedRoots(projectPath);
      scanScope(path.join(safe, '.claude'), 'project');
    }
  } catch { /* project scope unavailable */ }
  return out;
});

// Create a new extension file from a tiny template so the manager UI can
// produce something the user can immediately edit.
ipcMain.handle('extensions:create', (event, projectPath, category, name, scope) => {
  if (!['agents', 'skills', 'commands'].includes(category)) return { ok: false, error: 'bad category' };
  if (typeof name !== 'string' || !/^[A-Za-z0-9_.\-]+$/.test(name)) {
    return { ok: false, error: 'invalid name' };
  }
  let baseDir;
  if (scope === 'global') baseDir = path.join(os.homedir(), '.claude');
  else {
    try { baseDir = path.join(assertInsideAllowedRoots(projectPath), '.claude'); }
    catch { return { ok: false, error: 'project path not allowed' }; }
  }
  const dir = path.join(baseDir, category);
  let filePath;
  let content;
  if (category === 'skills') {
    filePath = path.join(dir, name, 'SKILL.md');
    content = '---\nname: ' + name + '\ndescription: A short summary of when to use this skill.\n---\n\n# ' + name + '\n\nReplace this with the skill body.\n';
    try { fs.mkdirSync(path.dirname(filePath), { recursive: true }); }
    catch { /* exists */ }
  } else {
    filePath = path.join(dir, name + '.md');
    content = category === 'agents'
      ? '---\nname: ' + name + '\ndescription: Triggered when the user wants…\nmodel: sonnet\n---\n\nYou are a focused sub-agent that…\n'
      : '# /' + name + '\n\nReplace this with the slash-command body. The user invokes it as `/' + name + '` from the chat.\n';
    try { fs.mkdirSync(dir, { recursive: true }); }
    catch { /* exists */ }
  }
  if (fs.existsSync(filePath)) return { ok: false, error: 'already exists', path: filePath };
  try { fs.writeFileSync(filePath, content, 'utf8'); }
  catch (err) { return { ok: false, error: err && err.message }; }
  return { ok: true, path: filePath };
});

ipcMain.handle('extensions:delete', (event, targetPath) => {
  let safe;
  try { safe = assertInsideAllowedRoots(targetPath); }
  catch { return { ok: false, error: 'forbidden' }; }
  // Only allow under a .claude/ directory — extra guard so a compromised
  // renderer can't ask us to delete arbitrary files via this IPC.
  if (!/[\\/]\.claude[\\/]/.test(safe)) return { ok: false, error: 'not inside .claude' };
  try {
    const st = fs.statSync(safe);
    if (st.isDirectory()) fs.rmSync(safe, { recursive: true, force: true });
    else fs.unlinkSync(safe);
  } catch (err) {
    return { ok: false, error: err && err.message };
  }
  return { ok: true };
});

// --- CLAUDE.md Management ---

// Sentinel passed by the renderer when it wants to edit the global
// ~/.claude/CLAUDE.md (a Claude CLI feature: instructions that apply to every
// project). Resolved here so we never expose the home path directly to the
// renderer and so assertInsideAllowedRoots still gates writes.
const GLOBAL_CLAUDEMD_SENTINEL = '__GLOBAL__';
function resolveClaudeMdRoot(arg) {
  if (arg === GLOBAL_CLAUDEMD_SENTINEL) {
    return path.join(os.homedir(), '.claude');
  }
  return arg;
}

ipcMain.handle('claudemd:read', (event, projectPath) => {
  try {
    const safeBase = assertInsideAllowedRoots(resolveClaudeMdRoot(projectPath));
    const filePath = path.join(safeBase, 'CLAUDE.md');
    if (!fs.existsSync(filePath)) return { exists: false, content: '' };
    return { exists: true, content: fs.readFileSync(filePath, 'utf8') };
  } catch {
    return { exists: false, content: '' };
  }
});

ipcMain.handle('claudemd:save', (event, projectPath, content) => {
  try {
    const safeBase = assertInsideAllowedRoots(resolveClaudeMdRoot(projectPath));
    const filePath = path.join(safeBase, 'CLAUDE.md');
    if (typeof content !== 'string') return { success: false, error: 'content must be a string' };
    if (Buffer.byteLength(content, 'utf8') > FS_WRITE_MAX_BYTES) {
      return { success: false, error: 'content exceeds write size cap (5MB)' };
    }
    fs.writeFileSync(filePath, content, 'utf8');
    // Only the GLOBAL CLAUDE.md is app-managed across profiles — a per-project
    // CLAUDE.md lives under the project directory, not under ~/.claude, and
    // has nothing to do with which subscription a column runs on.
    if (projectPath === GLOBAL_CLAUDEMD_SENTINEL) {
      const mirror = mirrorToProfiles('CLAUDE.md');
      if (!mirror.ok) notifyMirrorFailed('CLAUDE.md', mirror.failed);
    }
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('agents:setExplore', (event, projectPath, enabled) => {
  try {
    if (typeof projectPath !== 'string' || !projectPath) {
      return { success: false, error: 'projectPath must be a non-empty string' };
    }
    const safeBase = assertInsideAllowedRoots(projectPath);
    const filePath = path.join(safeBase, EXPLORE_AGENT_REL);
    if (enabled) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, buildExploreAgentFile(), 'utf8');
    } else if (fs.existsSync(filePath)) {
      fs.rmSync(filePath);
    }
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// --- Explorer Panel IPC ---

const FS_WRITE_MAX_BYTES = 5 * 1024 * 1024;  // 5 MB cap on writes — well above any text file the editor handles

ipcMain.handle('fs:readFile', (event, filePath) => {
  try {
    const safe = assertInsideAllowedRoots(filePath);
    const stats = fs.statSync(safe);
    if (stats.size > 2 * 1024 * 1024) {
      return { error: 'File is too large to edit (>2MB)' };
    }
    const buf = fs.readFileSync(safe);
    // Check for binary content (null bytes in first 8KB)
    const sample = buf.slice(0, 8192);
    for (let i = 0; i < sample.length; i++) {
      if (sample[i] === 0) return { error: 'Cannot edit binary files' };
    }
    return { content: buf.toString('utf8') };
  } catch (err) {
    return { error: err.message };
  }
});

// Shared inputs for the attachment guard's containment policy — attachments
// live OUTSIDE the normal allowed roots (under <os.tmpdir()>/claude/), so
// both attachments:readImage and attachments:reveal widen listAllowedRoots()
// with just that one extra directory rather than using assertInsideAllowedRoots.
function attachmentGuardRoots() {
  return listAllowedRoots().concat([path.join(os.tmpdir(), 'claude')]);
}
function attachmentGuardDeps() {
  return {
    realpath: (p) => (fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p)),
    stat: (p) => fs.statSync(p),
  };
}

// Reads an image Claude handed to the user via SendUserFile and returns it as
// a data: URI so the renderer can display it despite the page CSP forbidding
// file: URIs. These attachments live OUTSIDE the normal allowed roots (under
// <os.tmpdir()>/claude/), so this is deliberately narrower than
// assertInsideAllowedRoots in every other respect — see lib/attachment-file-guard.js.
ipcMain.handle('attachments:readImage', (event, filePath) => {
  try {
    const result = checkAttachmentPath(filePath, attachmentGuardRoots(), process.platform, attachmentGuardDeps());
    if (!result.ok) return { ok: false, error: result.error };
    const buf = fs.readFileSync(result.path);
    const dataUri = `data:${result.mediaType};base64,${buf.toString('base64')}`;
    return { ok: true, dataUri, mediaType: result.mediaType, size: result.size };
  } catch (err) {
    return { ok: false, error: 'read failed' };
  }
});

// Reveals an attachment in the OS file manager. Same containment policy as
// attachments:readImage (checkAttachmentContainment — the same guard minus
// the image-extension allowlist, since this reveals whatever file it is, not
// just images) via lib/attachment-file-guard.js. Never throws across the IPC
// boundary; refusals are short and path-free.
ipcMain.handle('attachments:reveal', (event, filePath) => {
  try {
    const result = checkAttachmentContainment(filePath, attachmentGuardRoots(), process.platform, attachmentGuardDeps());
    if (!result.ok) return { ok: false, error: result.error };
    shell.showItemInFolder(result.path);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: 'reveal failed' };
  }
});

// Launches an attachment with its OS default handler. Unlike the general
// shell:openPath (extension blocklist only, no containment), attachments
// live OUTSIDE the normal allowed roots (under <os.tmpdir()>/claude/) and can
// originate from a prompt-injected tool call or a crafted transcript, so this
// applies the same containment policy as attachments:reveal PLUS an
// allowlist of openable document/image types (checkAttachmentOpenPath) — an
// attacker who could plant an executable under an attachment root must not
// be able to get it launched. Never throws across the IPC boundary; refusals
// are short and path-free.
ipcMain.handle('attachments:openPath', async (event, filePath) => {
  try {
    const result = checkAttachmentOpenPath(filePath, attachmentGuardRoots(), process.platform, attachmentGuardDeps());
    if (!result.ok) return { ok: false, error: result.error };
    // shell.openPath() resolves '' on success or a non-empty error message
    // on failure (e.g. no handler registered for the extension) — it does
    // NOT reject, so the result must be awaited and checked or a failed
    // launch (no app for .md, etc.) silently reports ok: true.
    const openErr = await shell.openPath(result.path);
    if (openErr) return { ok: false, error: 'no handler' };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: 'open failed' };
  }
});

// Config files the renderer must never write directly — they drive privileged
// behaviour (allowed FS roots via projects.json; automation clone/delete targets
// via automations.json; encrypted endpoint tokens via endpoints.json) and are
// mutated only through their dedicated, validated IPC handlers. fs:writeFile is a
// project-file editor primitive (the file editor in renderer.js is its only
// caller) with no legitimate reason to touch these, so refusing them changes no
// real behaviour while removing a direct config-injection/tamper vector.
const PROTECTED_CONFIG_BASENAMES = new Set([
  'projects.json', 'projects-dev.json',
  'automations.json', 'automations-dev.json',
  'endpoints.json', 'endpoints-dev.json',
  'snippets.json', 'snippets-dev.json',
  'loops.json', 'loops-dev.json'
]);
let CONFIG_DIR_REAL = path.resolve(CONFIG_DIR);
try { CONFIG_DIR_REAL = fs.realpathSync(CONFIG_DIR); } catch { /* created lazily; lexical form is fine */ }
function isProtectedConfigFile(targetPath) {
  const forms = new Set([path.resolve(targetPath)]);
  try { forms.add(fs.realpathSync(path.resolve(targetPath))); } catch { /* may not exist yet */ }
  for (const f of forms) {
    const dir = path.dirname(f);
    if ((dir === path.resolve(CONFIG_DIR) || dir === CONFIG_DIR_REAL) && PROTECTED_CONFIG_BASENAMES.has(path.basename(f))) {
      return true;
    }
  }
  return false;
}

ipcMain.handle('fs:writeFile', (event, filePath, content) => {
  try {
    const safe = assertInsideAllowedRoots(filePath);
    if (isProtectedConfigFile(safe)) {
      return { success: false, error: 'refused: managed app config is not directly writable' };
    }
    if (typeof content !== 'string') return { success: false, error: 'content must be a string' };
    if (Buffer.byteLength(content, 'utf8') > FS_WRITE_MAX_BYTES) {
      return { success: false, error: 'content exceeds write size cap (5MB)' };
    }
    // Create the parent dir (e.g. a project's .claudes/) if it doesn't exist yet —
    // a no-op when it already does. Still inside the assertInsideAllowedRoots gate above.
    try { fs.mkdirSync(path.dirname(safe), { recursive: true }); } catch { /* exists */ }
    // Re-assert containment AFTER creating the parent. assertInsideAllowedRoots
    // falls back to a plain string-prefix check when the path does not exist yet
    // (it cannot realpath a missing file), so a symlinked directory inside an
    // allowed root would pass the first check and only resolve outside once
    // mkdir materialised it. Now the parent exists, realpath is meaningful.
    assertInsideAllowedRoots(safe);
    fs.writeFileSync(safe, content, 'utf8');
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Minimal .gitignore matcher. Implements the common subset:
//   - blank / # comments skipped
//   - trailing /  : matches directories only
//   - leading /   : anchored to the gitignore root
//   - bare name   : matches by basename anywhere in the tree
//   - patterns with / (not leading): anchored relative to gitignore root
//   - * wildcards inside a segment (no cross-segment ** support here)
//   - ! negation is honoured (later rule wins)
// Always implicitly ignores .git and node_modules so even repos without a
// .gitignore don't flood the explorer.
const GITIGNORE_CACHE = new Map(); // rootDir -> { mtime, rules }
const ALWAYS_IGNORED_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.next', '.nuxt', 'dist', '.cache', 'coverage', '.venv', 'venv', 'target']);

function compileGitignorePattern(line) {
  let neg = false;
  if (line.startsWith('!')) { neg = true; line = line.slice(1); }
  let dirOnly = false;
  if (line.endsWith('/')) { dirOnly = true; line = line.slice(0, -1); }
  let anchored = false;
  if (line.startsWith('/')) { anchored = true; line = line.slice(1); }
  // If the pattern contains a slash (and isn't bare), it's anchored from root.
  if (!anchored && line.includes('/')) anchored = true;
  // Escape regex metachars except `*` and `?`, then translate globs.
  const re = line.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
  let pattern;
  if (anchored) {
    // Match against the relative path from gitignore root.
    pattern = '^' + re + '(/.*)?$';
  } else {
    // Match against any path segment by basename, OR by trailing path component.
    pattern = '(^|/)' + re + '(/.*)?$';
  }
  return { neg, dirOnly, re: new RegExp(pattern) };
}

function loadGitignoreRules(root) {
  const file = path.join(root, '.gitignore');
  let stat;
  try { stat = fs.statSync(file); }
  catch { GITIGNORE_CACHE.set(root, { mtime: 0, rules: [] }); return []; }
  const cached = GITIGNORE_CACHE.get(root);
  if (cached && cached.mtime === stat.mtimeMs) return cached.rules;
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { /* race condition — proceed empty */ }
  const rules = raw.split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'))
    .map(l => {
      try { return compileGitignorePattern(l); }
      catch { return null; }
    })
    .filter(Boolean);
  GITIGNORE_CACHE.set(root, { mtime: stat.mtimeMs, rules });
  return rules;
}

function isIgnoredByGitignore(rules, relPath, isDir) {
  // Normalise to forward slashes (gitignore patterns use /).
  const p = relPath.split(path.sep).join('/');
  let ignored = false;
  for (const r of rules) {
    if (r.dirOnly && !isDir) continue;
    if (r.re.test(p)) ignored = !r.neg;
  }
  return ignored;
}

ipcMain.handle('fs:readDir', (event, dirPath) => {
  try {
    const safe = assertInsideAllowedRoots(dirPath);
    const entries = fs.readdirSync(safe, { withFileTypes: true });
    // Walk up to find a gitignore root: the nearest configured project that
    // contains `safe`. Falls back to `safe` itself if it's a project root.
    let gitRoot = safe;
    try {
      const cfg = readConfig();
      if (Array.isArray(cfg.projects)) {
        for (const p of cfg.projects) {
          if (p && typeof p.path === 'string' && isInsideRoot(safe, path.resolve(p.path))) {
            gitRoot = path.resolve(p.path);
            break;
          }
        }
      }
    } catch { /* fall through */ }
    const rules = loadGitignoreRules(gitRoot);
    return entries
      .filter(e => !ALWAYS_IGNORED_DIRS.has(e.name))
      .filter(e => {
        const full = path.join(safe, e.name);
        const rel = path.relative(gitRoot, full);
        return !isIgnoredByGitignore(rules, rel, e.isDirectory());
      })
      .map(e => ({
        name: e.name,
        path: path.join(safe, e.name),
        isDirectory: e.isDirectory()
      }))
      .sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  } catch {
    return [];
  }
});

ipcMain.handle('fs:searchFiles', (event, rootDir, query) => {
  let safeRoot;
  try { safeRoot = assertInsideAllowedRoots(rootDir); } catch { return []; }
  const rules = loadGitignoreRules(safeRoot);
  const results = [];
  const lowerQuery = String(query || '').toLowerCase();
  const MAX_RESULTS = 100;

  function walk(dir) {
    if (results.length >= MAX_RESULTS) return;
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const e of entries) {
        if (results.length >= MAX_RESULTS) return;
        if (ALWAYS_IGNORED_DIRS.has(e.name)) continue;
        const fullPath = path.join(dir, e.name);
        const relativePath = path.relative(safeRoot, fullPath);
        if (isIgnoredByGitignore(rules, relativePath, e.isDirectory())) continue;
        if (e.name.toLowerCase().includes(lowerQuery)) {
          results.push({ name: e.name, path: fullPath, relativePath, isDirectory: e.isDirectory() });
        }
        if (e.isDirectory()) walk(fullPath);
      }
    } catch { /* skip inaccessible dirs */ }
  }

  walk(safeRoot);
  return results;
});

// fs.watch wiring for the active project root so the Explorer can refresh
// itself when files appear, disappear, or get renamed. One watcher per
// project root; events are coalesced to avoid spamming the renderer.
const FS_WATCHERS = new Map(); // root -> { watcher, timer }
const FS_WATCH_DEBOUNCE_MS = 250;

function emitFsChanged(root) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try { mainWindow.webContents.send('fs:changed', root); } catch { /* window closing */ }
}

ipcMain.handle('fs:startWatch', (event, projectPath) => {
  let safe;
  try { safe = assertInsideAllowedRoots(projectPath); } catch { return { ok: false, error: 'forbidden' }; }
  if (FS_WATCHERS.has(safe)) return { ok: true, alreadyWatching: true };
  try {
    // Non-recursive on purpose. The only consumer of fs:changed is the
    // Explorer's refreshFileTree(), which rebuilds just the root level
    // (subfolders load lazily and collapse on refresh), so deep changes
    // triggered work with no visible effect. A recursive watch over a home or
    // OneDrive root produced thousands of events per 15 s.
    let watcher;
    function onFsEvent(eventType, filename) {
      incrPerfFsEvent();
      if (!isRelevantRootEvent(filename, ALWAYS_IGNORED_DIRS)) return;
      scheduleEmit();
    }
    watcher = fs.watch(safe, onFsEvent);
    let timer = null;
    function scheduleEmit() {
      if (timer) return;
      timer = setTimeout(() => { timer = null; emitFsChanged(safe); }, FS_WATCH_DEBOUNCE_MS);
    }
    watcher.on('error', (err) => {
      console.warn('[fs:watch] error on', safe, '-', err && err.message);
    });
    FS_WATCHERS.set(safe, { watcher, timer: null });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.message };
  }
});

ipcMain.handle('fs:stopWatch', (event, projectPath) => {
  let safe;
  try { safe = assertInsideAllowedRoots(projectPath); } catch { return { ok: false }; }
  const entry = FS_WATCHERS.get(safe);
  if (!entry) return { ok: true };
  try { entry.watcher.close(); } catch { /* ignore */ }
  FS_WATCHERS.delete(safe);
  return { ok: true };
});

app.on('before-quit', () => {
  // Make sure native watcher handles are released even if the renderer hasn't
  // explicitly unwatched.
  for (const [root, entry] of FS_WATCHERS) {
    try { entry.watcher.close(); } catch { /* */ }
  }
  FS_WATCHERS.clear();
});

// Project-wide content grep. Plain substring (case-insensitive) match across
// files under projectRoot, respecting .gitignore. Cheap enough for ~50k files
// without a worker on modern SSDs; capped at 300 hits + 5 MB per file to keep
// the renderer responsive on huge repos.
ipcMain.handle('fs:searchContent', (event, projectRoot, query) => {
  let safeRoot;
  try { safeRoot = assertInsideAllowedRoots(projectRoot); } catch { return []; }
  const q = String(query || '');
  if (q.length < 2) return [];
  const needle = q.toLowerCase();
  const rules = loadGitignoreRules(safeRoot);
  const hits = [];
  const MAX_HITS = 300;
  const MAX_FILE_BYTES = 5 * 1024 * 1024;
  // Skip binary-looking extensions outright; reading their content is wasteful.
  const BINARY_EXTS = new Set(['.png','.jpg','.jpeg','.gif','.webp','.bmp','.ico','.tif','.tiff','.psd','.svg','.mp3','.mp4','.mov','.avi','.webm','.wav','.flac','.ogg','.zip','.gz','.tar','.7z','.rar','.pdf','.doc','.docx','.xls','.xlsx','.ppt','.pptx','.bin','.dat','.dll','.so','.dylib','.exe','.class','.jar','.wasm','.lock','.svg']);

  function scanFile(filePath) {
    if (hits.length >= MAX_HITS) return;
    const ext = path.extname(filePath).toLowerCase();
    if (BINARY_EXTS.has(ext)) return;
    let st;
    try { st = fs.statSync(filePath); } catch { return; }
    if (st.size > MAX_FILE_BYTES) return;
    let content;
    try { content = fs.readFileSync(filePath, 'utf8'); } catch { return; }
    // Quick reject — most files don't contain the needle.
    const lower = content.toLowerCase();
    let idx = lower.indexOf(needle);
    if (idx === -1) return;
    // Compute line/snippet for the first 3 matches in this file.
    let matchCount = 0;
    while (idx !== -1 && matchCount < 3 && hits.length < MAX_HITS) {
      const lineStart = content.lastIndexOf('\n', idx - 1) + 1;
      const lineEnd = (content.indexOf('\n', idx) === -1) ? content.length : content.indexOf('\n', idx);
      const line = content.slice(lineStart, lineEnd);
      // 1-based line number (count newlines before idx).
      let lineNo = 1;
      for (let i = 0; i < lineStart; i++) if (content.charCodeAt(i) === 10) lineNo++;
      hits.push({
        path: filePath,
        relativePath: path.relative(safeRoot, filePath),
        line: lineNo,
        snippet: line.length > 240 ? line.slice(0, 240) + '…' : line
      });
      matchCount++;
      idx = lower.indexOf(needle, idx + needle.length);
    }
  }

  function walk(dir) {
    if (hits.length >= MAX_HITS) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (hits.length >= MAX_HITS) return;
      if (ALWAYS_IGNORED_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      const rel = path.relative(safeRoot, full);
      if (isIgnoredByGitignore(rules, rel, e.isDirectory())) continue;
      if (e.isDirectory()) walk(full);
      else scanFile(full);
    }
  }
  walk(safeRoot);
  return hits;
});

// Async git runner — never block the Electron main thread.
// execFile() preserves stderr/stdout on error like execFileSync does.
//
// cwd is constrained to the configured allowed roots so a compromised renderer
// can't aim destructive git ops (checkout/discardFile/pull/push/stashPop) at an
// arbitrary directory on disk. Read-only ops are also restricted so we don't
// leak the contents of arbitrary repos.
function runGit(cwd, args, timeout) {
  return new Promise((resolve, reject) => {
    let safeCwd;
    try { safeCwd = assertInsideAllowedRoots(cwd); }
    catch (e) {
      const err = new Error('refused: cwd outside allowed roots');
      err.stderr = e && e.message ? e.message : 'forbidden';
      return reject(err);
    }
    execFile('git', args, { cwd: safeCwd, encoding: 'utf8', timeout: timeout || 5000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = err.stderr || stderr;
        err.stdout = err.stdout || stdout;
        return reject(err);
      }
      resolve(stdout);
    });
  });
}

// Accepts a 4-64 hex commit hash and rejects anything that could be parsed by
// git as an option (leading `-`) or that contains shell-ish chars. Used by the
// commit/diff handlers that take an arbitrary ref from the renderer.
function isSafeGitHash(hash) {
  return typeof hash === 'string' && /^[0-9a-fA-F]{4,64}$/.test(hash);
}

ipcMain.handle('git:status', async (event, projectPath, branch) => {
  // Branch override: working/staged status is only meaningful for the
  // currently checked-out branch, so report empty for any other branch.
  if (branch) return [];
  try {
    const output = await runGit(projectPath, ['status', '--porcelain'], 5000);
    return output.replace(/\s+$/, '').split('\n').filter(Boolean).map(line => ({
      status: line.substring(0, 2),
      file: line.substring(3)
    }));
  } catch {
    return [];
  }
});

ipcMain.handle('git:branch', async (event, projectPath, branch) => {
  if (branch) return branch;
  try {
    return (await runGit(projectPath, ['branch', '--show-current'], 5000)).trim();
  } catch {
    return '';
  }
});

ipcMain.handle('git:stageFile', async (event, projectPath, filePath) => {
  try {
    await runGit(projectPath, ['add', '--', filePath], 5000);
    return { success: true };
  } catch (err) {
    return { success: false, error: (err.stderr || err.message).toString().trim() };
  }
});

ipcMain.handle('git:unstageFile', async (event, projectPath, filePath) => {
  try {
    await runGit(projectPath, ['reset', 'HEAD', '--', filePath], 5000);
    return { success: true };
  } catch (err) {
    return { success: false, error: (err.stderr || err.message).toString().trim() };
  }
});

ipcMain.handle('git:stageAll', async (event, projectPath) => {
  try {
    await runGit(projectPath, ['add', '-A'], 5000);
    return { success: true };
  } catch (err) {
    return { success: false, error: (err.stderr || err.message).toString().trim() };
  }
});

ipcMain.handle('git:unstageAll', async (event, projectPath) => {
  try {
    await runGit(projectPath, ['reset', 'HEAD'], 10000);
    return { success: true };
  } catch (err) {
    return { success: false, error: (err.stderr || err.message).toString().trim() };
  }
});

ipcMain.handle('git:commit', async (event, projectPath, message, amend) => {
  try {
    const args = amend ? ['commit', '--amend', '-m', message] : ['commit', '-m', message];
    await runGit(projectPath, args, 10000);
    return { success: true };
  } catch (err) {
    return { success: false, error: (err.stderr || err.message).toString().trim() };
  }
});

ipcMain.handle('git:pull', async (event, projectPath) => {
  try {
    const output = await runGit(projectPath, ['pull'], 30000);
    return { success: true, output: output.trim() || 'Pull complete' };
  } catch (err) {
    return { success: false, error: (err.stderr || err.message).toString().trim() };
  }
});

ipcMain.handle('git:push', async (event, projectPath) => {
  try {
    await runGit(projectPath, ['push'], 30000);
    return { success: true, output: 'Push complete' };
  } catch (err) {
    return { success: false, error: (err.stderr || err.message).toString().trim() };
  }
});

ipcMain.handle('git:discardFile', async (event, projectPath, filePath) => {
  try {
    await runGit(projectPath, ['checkout', '--', filePath], 5000);
    return { success: true };
  } catch (err) {
    return { success: false, error: (err.stderr || err.message).toString().trim() };
  }
});

ipcMain.handle('git:branches', async (event, projectPath) => {
  try {
    const output = await runGit(projectPath, ['branch', '--list', '--no-color'], 5000);
    return output.trim().split('\n').filter(Boolean).map(line => ({
      name: line.replace(/^\*?\s+/, ''),
      isCurrent: line.startsWith('*')
    }));
  } catch {
    return [];
  }
});

// Reject branch names that look like option flags or that contain shell-ish
// metacharacters. Without this, `git checkout --orphan` and similar are
// reachable from the renderer. Pattern conforms to the safe subset of
// git-check-ref-format(1).
function isSafeGitRefName(name) {
  if (typeof name !== 'string' || !name) return false;
  if (name.startsWith('-')) return false;
  if (name.length > 200) return false;
  if (!/^[A-Za-z0-9._/+-]+$/.test(name)) return false;
  if (name.includes('..')) return false;
  if (name.endsWith('.lock')) return false;
  return true;
}

ipcMain.handle('git:checkout', async (event, projectPath, branchName) => {
  if (!isSafeGitRefName(branchName)) {
    return { success: false, error: 'refused: invalid branch name' };
  }
  try {
    // Trailing `--` ensures git treats branchName as a ref, not an option.
    await runGit(projectPath, ['checkout', branchName, '--'], 10000);
    return { success: true };
  } catch (err) {
    return { success: false, error: (err.stderr || err.message).toString().trim() };
  }
});

ipcMain.handle('git:createBranch', async (event, projectPath, branchName) => {
  if (!isSafeGitRefName(branchName)) {
    return { success: false, error: 'refused: invalid branch name' };
  }
  try {
    await runGit(projectPath, ['checkout', '-b', branchName, '--'], 10000);
    return { success: true };
  } catch (err) {
    return { success: false, error: (err.stderr || err.message).toString().trim() };
  }
});

ipcMain.handle('git:aheadBehind', async (event, projectPath, branch) => {
  if (branch) {
    try {
      // ahead = local-only, behind = upstream-only, matching the shape
      // returned by the no-branch path. left = upstream, right = branch.
      const output = await runGit(
        projectPath,
        ['rev-list', '--left-right', '--count', 'refs/remotes/origin/' + branch + '...refs/heads/' + branch],
        5000
      );
      const parts = output.trim().split(/\s+/);
      return { ahead: parseInt(parts[1]) || 0, behind: parseInt(parts[0]) || 0 };
    } catch {
      return { ahead: 0, behind: 0 };
    }
  }
  try {
    const output = await runGit(projectPath, ['rev-list', '--count', '--left-right', 'HEAD...@{upstream}'], 5000);
    const parts = output.trim().split(/\s+/);
    return { ahead: parseInt(parts[0]) || 0, behind: parseInt(parts[1]) || 0 };
  } catch {
    return { ahead: 0, behind: 0 };
  }
});

ipcMain.handle('git:diff', async (event, projectPath, filePath, staged) => {
  try {
    const args = staged ? ['diff', '--cached', '--', filePath] : ['diff', '--', filePath];
    return await runGit(projectPath, args, 5000);
  } catch {
    // For untracked files, show full content as additions — but contain the read
    // to an allowed root. git rejected the path above; without this an untracked
    // fallback with a `../../.ssh/id_rsa` filePath would read an arbitrary file and
    // return it as a "diff". assertInsideAllowedRoots throws for an escape → ''.
    try {
      const safe = assertInsideAllowedRoots(path.join(projectPath, filePath));
      const content = await fs.promises.readFile(safe, 'utf8');
      return content.split('\n').map(line => '+' + line).join('\n');
    } catch {
      return '';
    }
  }
});

ipcMain.handle('git:graphLog', async (event, projectPath, count, branch) => {
  try {
    const args = ['log', '--format=%H|%h|%P|%s|%an|%ar|%D', '-' + (count || 50), '--no-color'];
    if (branch) args.push('refs/heads/' + branch);
    const output = await runGit(projectPath, args, 10000);
    return output.trim().split('\n').filter(Boolean).map(line => {
      const parts = line.split('|');
      return {
        hash: parts[0],
        abbrev: parts[1],
        parents: parts[2] ? parts[2].split(' ').filter(Boolean) : [],
        message: parts[3],
        author: parts[4],
        relativeDate: parts[5],
        refs: parts[6] ? parts[6].split(',').map(r => r.trim()).filter(Boolean) : []
      };
    });
  } catch {
    return [];
  }
});

ipcMain.handle('git:stashList', async (event, projectPath) => {
  try {
    const output = await runGit(projectPath, ['stash', 'list', '--no-color'], 5000);
    return output.trim().split('\n').filter(Boolean).map((line, i) => {
      const match = line.match(/^stash@\{(\d+)\}:\s*(.*)$/);
      return match ? { index: parseInt(match[1]), message: match[2] } : { index: i, message: line };
    });
  } catch {
    return [];
  }
});

ipcMain.handle('git:stashPush', async (event, projectPath, message) => {
  try {
    const args = message ? ['stash', 'push', '-m', message] : ['stash', 'push'];
    await runGit(projectPath, args, 10000);
    return { success: true };
  } catch (err) {
    return { success: false, error: (err.stderr || err.message).toString().trim() };
  }
});

ipcMain.handle('git:stashPop', async (event, projectPath) => {
  try {
    await runGit(projectPath, ['stash', 'pop'], 10000);
    return { success: true };
  } catch (err) {
    return { success: false, error: (err.stderr || err.message).toString().trim() };
  }
});

ipcMain.handle('git:commitDetail', async (event, projectPath, hash) => {
  if (!isSafeGitHash(hash)) {
    return { hash: '', message: '', author: '', date: '', files: [], error: 'refused: invalid commit hash' };
  }
  try {
    const [metaOutput, statOutput] = await Promise.all([
      runGit(projectPath, ['show', '--format=%H|%s|%an|%aI', '-s', hash, '--no-color', '--'], 10000),
      runGit(projectPath, ['show', '--numstat', '--format=', hash, '--no-color', '--'], 10000)
    ]);
    const meta = metaOutput.trim().split('|');
    const files = [];
    const statLines = statOutput.trim().split('\n').filter(Boolean);
    for (let i = 0; i < statLines.length; i++) {
      const parts = statLines[i].split('\t');
      if (parts.length >= 3) {
        files.push({
          file: parts[2],
          insertions: parts[0] === '-' ? 0 : parseInt(parts[0]) || 0,
          deletions: parts[1] === '-' ? 0 : parseInt(parts[1]) || 0
        });
      }
    }
    return { hash: meta[0], message: meta[1], author: meta[2], date: meta[3], files: files };
  } catch (err) {
    return { hash: hash, message: '', author: '', date: '', files: [], error: (err.stderr || err.message).toString().trim() };
  }
});

ipcMain.handle('git:diffCommit', async (event, projectPath, hash, filePath) => {
  if (!isSafeGitHash(hash)) return '';
  try {
    const args = filePath
      ? ['show', '--pretty=format:', '-p', hash, '--', filePath]
      : ['show', '--pretty=format:', '-p', hash, '--'];
    const output = await runGit(projectPath, args, 10000);
    return output.replace(/^\n+/, '');
  } catch {
    return '';
  }
});

ipcMain.handle('git:diffStat', async (event, projectPath, staged, branch) => {
  // Branch override: working/staged diffs only mean something for the
  // currently checked-out branch. For a non-checked-out branch the renderer
  // should call git:diffStatVsBase instead.
  if (branch) return [];
  try {
    const args = staged ? ['diff', '--numstat', '--cached'] : ['diff', '--numstat'];
    const output = await runGit(projectPath, args, 5000);
    return output.trim().split('\n').filter(Boolean).map(line => {
      const parts = line.split('\t');
      return {
        insertions: parts[0] === '-' ? 0 : parseInt(parts[0]) || 0,
        deletions: parts[1] === '-' ? 0 : parseInt(parts[1]) || 0,
        file: parts[2]
      };
    });
  } catch {
    return [];
  }
});

// Branch-vs-base diff: file-level numstat for `<base>...<branch>`.
// baseRef defaults to origin/main, falling back to origin/master, then HEAD.
ipcMain.handle('git:diffStatVsBase', async (event, projectPath, branch, baseRef) => {
  if (!projectPath || !branch) return [];
  const tryBases = baseRef ? [baseRef] : ['origin/main', 'origin/master', 'HEAD'];
  for (const base of tryBases) {
    try {
      const output = await runGit(
        projectPath,
        ['diff', '--numstat', base + '...refs/heads/' + branch],
        10000
      );
      return output.trim().split('\n').filter(Boolean).map(line => {
        const parts = line.split('\t');
        return {
          insertions: parts[0] === '-' ? 0 : parseInt(parts[0]) || 0,
          deletions: parts[1] === '-' ? 0 : parseInt(parts[1]) || 0,
          file: parts[2]
        };
      });
    } catch {
      // try next base
    }
  }
  return [];
});

async function listGitWorktrees(projectPath) {
  if (!projectPath) return [];
  try {
    const out = await runGit(projectPath, ['worktree', 'list', '--porcelain'], 5000);
    const entries = [];
    let cur = {};
    for (const rawLine of out.split(/\r?\n/)) {
      const line = rawLine.trimEnd();
      if (line.startsWith('worktree ')) {
        if (cur.path) entries.push(cur);
        cur = { path: line.slice('worktree '.length).trim() };
      } else if (line.startsWith('branch ')) {
        cur.branch = line.slice('branch '.length).trim();
      } else if (line === '') {
        if (cur.path) { entries.push(cur); cur = {}; }
      }
    }
    if (cur.path) entries.push(cur);
    return entries;
  } catch {
    return [];
  }
}

ipcMain.handle('paths:resolveWorktree', (event, projectPath, value) =>
  resolveWorktreeCandidates(projectPath, value, fs.promises.stat, listGitWorktrees));

ipcMain.handle('paths:exists', (event, p) =>
  pathIsDirectory(p, fs.promises.stat));

ipcMain.handle('git:isInsideWorkTree', async (event, cwd) => {
  if (!cwd) return false;
  try {
    const out = await runGit(cwd, ['rev-parse', '--is-inside-work-tree'], 5000);
    return out.trim() === 'true';
  } catch {
    return false;
  }
});

// --- Git: merge / rebase / conflict / tag / cherry-pick / file history ---

ipcMain.handle('git:merge', async (event, projectPath, branchName) => {
  if (!isSafeGitRefName(branchName)) return { success: false, error: 'refused: invalid branch name' };
  try {
    await runGit(projectPath, ['merge', branchName, '--no-edit'], 30000);
    return { success: true };
  } catch (err) {
    return { success: false, error: (err.stderr || err.message).toString().trim() };
  }
});

ipcMain.handle('git:rebase', async (event, projectPath, branchName) => {
  if (!isSafeGitRefName(branchName)) return { success: false, error: 'refused: invalid branch name' };
  try {
    await runGit(projectPath, ['rebase', branchName], 30000);
    return { success: true };
  } catch (err) {
    return { success: false, error: (err.stderr || err.message).toString().trim() };
  }
});

ipcMain.handle('git:mergeAbort', async (event, projectPath) => {
  try { await runGit(projectPath, ['merge', '--abort'], 5000); return { success: true }; }
  catch (err) { return { success: false, error: (err.stderr || err.message).toString().trim() }; }
});
ipcMain.handle('git:rebaseAbort', async (event, projectPath) => {
  try { await runGit(projectPath, ['rebase', '--abort'], 5000); return { success: true }; }
  catch (err) { return { success: false, error: (err.stderr || err.message).toString().trim() }; }
});
ipcMain.handle('git:rebaseContinue', async (event, projectPath) => {
  try { await runGit(projectPath, ['rebase', '--continue'], 10000); return { success: true }; }
  catch (err) { return { success: false, error: (err.stderr || err.message).toString().trim() }; }
});
ipcMain.handle('git:mergeContinue', async (event, projectPath) => {
  // Modern git: `git merge --continue` finalises a conflicted merge once
  // everything is staged.
  try { await runGit(projectPath, ['commit', '--no-edit'], 10000); return { success: true }; }
  catch (err) { return { success: false, error: (err.stderr || err.message).toString().trim() }; }
});

// Conflict resolution helpers. After checkout --ours / --theirs the file must
// still be staged via git add to mark the conflict resolved.
ipcMain.handle('git:resolveOurs', async (event, projectPath, filePath) => {
  try {
    await runGit(projectPath, ['checkout', '--ours', '--', filePath], 5000);
    await runGit(projectPath, ['add', '--', filePath], 5000);
    return { success: true };
  } catch (err) { return { success: false, error: (err.stderr || err.message).toString().trim() }; }
});
ipcMain.handle('git:resolveTheirs', async (event, projectPath, filePath) => {
  try {
    await runGit(projectPath, ['checkout', '--theirs', '--', filePath], 5000);
    await runGit(projectPath, ['add', '--', filePath], 5000);
    return { success: true };
  } catch (err) { return { success: false, error: (err.stderr || err.message).toString().trim() }; }
});

// Reports the current "operation" state so the renderer can show a banner.
// Walks the .git directory for MERGE_HEAD / REBASE_HEAD / CHERRY_PICK_HEAD
// markers — cheaper and more reliable than parsing `git status --porcelain`
// for the same info.
ipcMain.handle('git:opState', async (event, projectPath) => {
  try {
    const gitDir = (await runGit(projectPath, ['rev-parse', '--git-dir'], 5000)).trim();
    const gd = path.isAbsolute(gitDir) ? gitDir : path.join(projectPath, gitDir);
    const state = { merging: false, rebasing: false, cherryPicking: false, conflictFiles: [] };
    if (fs.existsSync(path.join(gd, 'MERGE_HEAD'))) state.merging = true;
    if (fs.existsSync(path.join(gd, 'rebase-merge')) || fs.existsSync(path.join(gd, 'rebase-apply'))) state.rebasing = true;
    if (fs.existsSync(path.join(gd, 'CHERRY_PICK_HEAD'))) state.cherryPicking = true;
    // Conflict file list from porcelain — entries with U / DD / AA / etc.
    if (state.merging || state.rebasing || state.cherryPicking) {
      try {
        const out = await runGit(projectPath, ['status', '--porcelain'], 5000);
        out.split('\n').forEach(line => {
          if (!line) return;
          const code = line.substring(0, 2);
          if (code.includes('U') || code === 'DD' || code === 'AA') {
            state.conflictFiles.push(line.substring(3));
          }
        });
      } catch { /* swallow */ }
    }
    return state;
  } catch {
    return { merging: false, rebasing: false, cherryPicking: false, conflictFiles: [] };
  }
});

// Tag list / create / delete.
ipcMain.handle('git:tags', async (event, projectPath) => {
  try {
    const out = await runGit(projectPath, ['for-each-ref', '--format=%(refname:short)|%(objectname:short)|%(subject)', 'refs/tags', '--sort=-creatordate'], 10000);
    return out.split('\n').filter(Boolean).map(line => {
      const parts = line.split('|');
      return { name: parts[0], hash: parts[1], subject: parts.slice(2).join('|') };
    });
  } catch { return []; }
});
ipcMain.handle('git:tagCreate', async (event, projectPath, tagName, hash) => {
  if (!isSafeGitRefName(tagName)) return { success: false, error: 'refused: invalid tag name' };
  if (hash && !isSafeGitHash(hash)) return { success: false, error: 'refused: invalid hash' };
  try {
    const args = hash ? ['tag', tagName, hash] : ['tag', tagName];
    await runGit(projectPath, args, 5000);
    return { success: true };
  } catch (err) { return { success: false, error: (err.stderr || err.message).toString().trim() }; }
});
ipcMain.handle('git:tagDelete', async (event, projectPath, tagName) => {
  if (!isSafeGitRefName(tagName)) return { success: false, error: 'refused: invalid tag name' };
  try {
    await runGit(projectPath, ['tag', '-d', tagName], 5000);
    return { success: true };
  } catch (err) { return { success: false, error: (err.stderr || err.message).toString().trim() }; }
});

// Cherry-pick onto current branch.
ipcMain.handle('git:cherryPick', async (event, projectPath, hash) => {
  if (!isSafeGitHash(hash)) return { success: false, error: 'refused: invalid hash' };
  try { await runGit(projectPath, ['cherry-pick', hash], 30000); return { success: true }; }
  catch (err) { return { success: false, error: (err.stderr || err.message).toString().trim() }; }
});

// File history: git log for a single path. Returns up to `limit` commits with
// hash / subject / author / date.
ipcMain.handle('git:fileHistory', async (event, projectPath, filePath, limit) => {
  try {
    const n = Math.max(1, Math.min(500, parseInt(limit) || 50));
    const out = await runGit(projectPath, ['log', '-n', String(n), '--format=%h|%s|%an|%aI', '--no-color', '--', filePath], 15000);
    return out.split('\n').filter(Boolean).map(line => {
      const parts = line.split('|');
      return { hash: parts[0], message: parts[1], author: parts[2], date: parts[3] };
    });
  } catch { return []; }
});

// Blame for a single file: line -> { hash, author, time, content }
ipcMain.handle('git:blame', async (event, projectPath, filePath) => {
  try {
    const out = await runGit(projectPath, ['blame', '--line-porcelain', '--', filePath], 15000);
    const lines = out.split('\n');
    const result = [];
    let current = null;
    for (const line of lines) {
      if (/^[0-9a-f]{40,}\s/.test(line)) {
        if (current) result.push(current);
        const parts = line.split(' ');
        current = { hash: parts[0].slice(0, 8), author: '', time: 0, content: '' };
      } else if (line.startsWith('author ')) {
        if (current) current.author = line.slice(7);
      } else if (line.startsWith('author-time ')) {
        if (current) current.time = parseInt(line.slice(12)) * 1000;
      } else if (line.startsWith('\t')) {
        if (current) { current.content = line.slice(1); result.push(current); current = null; }
      }
    }
    if (current) result.push(current);
    return result;
  } catch { return []; }
});

function stripJsoncComments(text) {
  // Match strings first (preserve them), then strip // and /* */ comments
  return text.replace(/"(?:[^"\\]|\\.)*"|\/\/.*$|\/\*[\s\S]*?\*\//gm, function (match) {
    if (match.startsWith('"')) return match;
    return '';
  });
}

function parseJsonc(filePath) {
  let content = fs.readFileSync(filePath, 'utf8');
  content = stripJsoncComments(content);
  content = content.replace(/,\s*([\]}])/g, '$1');
  return JSON.parse(content);
}

function findLaunchSettingsConfigs(projectPath) {
  const configs = [];
  function scanDir(dir) {
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'bin' || entry.name === 'obj') continue;
        const subDir = path.join(dir, entry.name);
        const lsPath = path.join(subDir, 'Properties', 'launchSettings.json');
        try {
          const data = JSON.parse(fs.readFileSync(lsPath, 'utf8'));
          if (!data.profiles) continue;
          // Scan for .csproj files in this directory
          const csprojFiles = [];
          try {
            const dirEntries = fs.readdirSync(subDir);
            for (const f of dirEntries) {
              if (f.endsWith('.csproj')) csprojFiles.push(f);
            }
          } catch { /* can't read dir */ }
          // If no .csproj found, fall back to directory name
          if (csprojFiles.length === 0) csprojFiles.push(null);
          for (const [profileName, profile] of Object.entries(data.profiles)) {
            if (profile.commandName === 'IISExpress') continue;
            for (const csproj of csprojFiles) {
              const name = csprojFiles.length > 1 && csproj
                ? profileName + ' (' + csproj + ')'
                : profileName;
              configs.push({
                name: name,
                type: 'dotnet-run',
                project: csproj ? path.join(subDir, csproj) : null,
                cwd: subDir,
                env: profile.environmentVariables || {},
                applicationUrl: profile.applicationUrl || '',
                commandLineArgs: profile.commandLineArgs || '',
                _source: 'launchSettings',
                _readonly: true
              });
            }
          }
        } catch { /* no launchSettings here, scan children */ }
        if (dir === projectPath) scanDir(subDir);
      }
    } catch { /* can't read dir */ }
  }
  scanDir(projectPath);
  return configs;
}

function detectNpmScripts(projectPath) {
  const out = [];
  try {
    const data = JSON.parse(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf8'));
    if (data && data.scripts && typeof data.scripts === 'object') {
      for (const [name, body] of Object.entries(data.scripts)) {
        out.push({
          name: 'npm: ' + name,
          type: 'custom',
          command: 'npm',
          args: ['run', name],
          cwd: projectPath,
          _source: 'package.json',
          _readonly: true,
          _hint: typeof body === 'string' ? body : ''
        });
      }
    }
  } catch { /* no package.json or invalid */ }
  return out;
}

function detectMakefileTargets(projectPath) {
  const out = [];
  try {
    const content = fs.readFileSync(path.join(projectPath, 'Makefile'), 'utf8');
    // Lines like "target: deps" — ignore special targets and pattern rules.
    const seen = new Set();
    const re = /^([A-Za-z0-9_.\-\/]+)\s*:\s*(?!=)/gm;
    let m;
    while ((m = re.exec(content)) !== null) {
      const t = m[1];
      if (t.startsWith('.') || t.includes('%')) continue;
      if (seen.has(t)) continue;
      seen.add(t);
      out.push({ name: 'make: ' + t, type: 'custom', command: 'make', args: [t], cwd: projectPath, _source: 'Makefile', _readonly: true });
      if (out.length >= 40) break;
    }
  } catch { /* no Makefile */ }
  return out;
}

function detectCargoBinaries(projectPath) {
  const out = [];
  try {
    const txt = fs.readFileSync(path.join(projectPath, 'Cargo.toml'), 'utf8');
    // Crude TOML parse — we don't depend on a TOML lib in main. Pull the
    // package name and any [[bin]] entries; covers the common case.
    const pkgNameMatch = /\[package\][\s\S]*?name\s*=\s*"([^"]+)"/.exec(txt);
    if (pkgNameMatch) {
      out.push({ name: 'cargo run', type: 'custom', command: 'cargo', args: ['run'], cwd: projectPath, _source: 'Cargo.toml', _readonly: true });
      out.push({ name: 'cargo test', type: 'custom', command: 'cargo', args: ['test'], cwd: projectPath, _source: 'Cargo.toml', _readonly: true });
    }
    const binRe = /\[\[bin\]\][\s\S]*?name\s*=\s*"([^"]+)"/g;
    let m;
    while ((m = binRe.exec(txt)) !== null) {
      out.push({ name: 'cargo run --bin ' + m[1], type: 'custom', command: 'cargo', args: ['run', '--bin', m[1]], cwd: projectPath, _source: 'Cargo.toml', _readonly: true });
    }
  } catch { /* no Cargo.toml */ }
  return out;
}

function detectPyProjectScripts(projectPath) {
  const out = [];
  try {
    const txt = fs.readFileSync(path.join(projectPath, 'pyproject.toml'), 'utf8');
    // Same caveat as Cargo — minimal TOML parser. Pull [project.scripts] entries.
    const block = /\[project\.scripts\]([\s\S]*?)(?:\n\[|$)/.exec(txt);
    if (block) {
      const lineRe = /^([A-Za-z0-9_.\-]+)\s*=\s*"([^"]+)"/gm;
      let m;
      while ((m = lineRe.exec(block[1])) !== null) {
        out.push({ name: 'pip: ' + m[1], type: 'custom', command: m[1], args: [], cwd: projectPath, _source: 'pyproject.toml', _readonly: true });
      }
    }
  } catch { /* no pyproject.toml */ }
  return out;
}

ipcMain.handle('launch:getConfigs', (event, projectPath) => {
  try { assertInsideAllowedRoots(projectPath); } catch { return []; }
  let configs = [];
  // VS Code launch.json
  const launchPath = path.join(projectPath, '.vscode', 'launch.json');
  try {
    const data = parseJsonc(launchPath);
    const vsConfigs = (data.configurations || []).map(c => Object.assign({}, c, { _source: 'launch.json', _readonly: true }));
    configs = configs.concat(vsConfigs);
  } catch { /* no launch.json or parse error */ }
  // .NET launchSettings.json
  configs = configs.concat(findLaunchSettingsConfigs(projectPath));
  // Auto-detected from common build/runner manifests
  configs = configs.concat(detectNpmScripts(projectPath));
  configs = configs.concat(detectMakefileTargets(projectPath));
  configs = configs.concat(detectCargoBinaries(projectPath));
  configs = configs.concat(detectPyProjectScripts(projectPath));
  // Custom configs from .claudes/launch.json
  const customPath = path.join(projectPath, '.claudes', 'launch.json');
  try {
    const customData = JSON.parse(fs.readFileSync(customPath, 'utf8'));
    const customConfigs = (customData.configurations || []).map(c => Object.assign({}, c, { _source: 'custom', _readonly: false }));
    configs = configs.concat(customConfigs);
  } catch { /* no custom config or parse error */ }
  // Env profiles from .claudes/env-profiles.json
  let envProfiles = {};
  const profilesPath = path.join(projectPath, '.claudes', 'env-profiles.json');
  try {
    envProfiles = JSON.parse(fs.readFileSync(profilesPath, 'utf8'));
  } catch { /* no profiles or parse error */ }
  // Recent launches
  let recentLaunches = [];
  const recentPath = path.join(projectPath, '.claudes', 'recent-launches.json');
  try {
    recentLaunches = JSON.parse(fs.readFileSync(recentPath, 'utf8'));
  } catch { /* no recent launches */ }
  return { configs, envProfiles, recentLaunches };
});

ipcMain.handle('launch:saveRecentLaunches', (event, projectPath, recentLaunches) => {
  try {
    const safeBase = assertInsideAllowedRoots(projectPath);
    const dirPath = path.join(safeBase, '.claudes');
    try { fs.mkdirSync(dirPath, { recursive: true }); } catch { /* exists */ }
    fs.writeFileSync(path.join(dirPath, 'recent-launches.json'), JSON.stringify(recentLaunches, null, 2), 'utf8');
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('launch:saveConfigs', (event, projectPath, configurations) => {
  try {
    const safeBase = assertInsideAllowedRoots(projectPath);
    const dirPath = path.join(safeBase, '.claudes');
    try { fs.mkdirSync(dirPath, { recursive: true }); } catch { /* exists */ }
    fs.writeFileSync(path.join(dirPath, 'launch.json'), JSON.stringify({ configurations }, null, 2), 'utf8');
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('launch:saveEnvProfiles', (event, projectPath, profiles) => {
  try {
    const safeBase = assertInsideAllowedRoots(projectPath);
    const dirPath = path.join(safeBase, '.claudes');
    try { fs.mkdirSync(dirPath, { recursive: true }); } catch { /* exists */ }
    fs.writeFileSync(path.join(dirPath, 'env-profiles.json'), JSON.stringify(profiles, null, 2), 'utf8');
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('launch:scanCsproj', (event, dirPath) => {
  try {
    const safe = assertInsideAllowedRoots(dirPath);
    return fs.readdirSync(safe).filter(f => f.endsWith('.csproj'));
  } catch { return []; }
});

ipcMain.handle('launch:browseFile', async (event, filters) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile'],
    filters: filters || []
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

ipcMain.handle('launch:readEnvFile', (event, filePath) => {
  try {
    const safe = assertInsideAllowedRoots(filePath);
    const content = fs.readFileSync(safe, 'utf8');
    const env = {};
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) continue;
      const key = trimmed.substring(0, eqIdx).trim();
      let val = trimmed.substring(eqIdx + 1).trim();
      // Strip surrounding quotes
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      env[key] = val;
    }
    return env;
  } catch { return {}; }
});

// --- Usage ---

const readline = require('readline');
const USAGE_CACHE_FILE = path.join(CONFIG_DIR, 'usage-cache.json');
const USAGE_PARSE_CONCURRENCY = 8;

function readUsageCache() {
  try {
    return JSON.parse(fs.readFileSync(USAGE_CACHE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeUsageCache(cache) {
  try {
    ensureConfigDir();
    fs.writeFileSync(USAGE_CACHE_FILE, JSON.stringify(cache), 'utf8');
  } catch { /* ignore */ }
}

// Parse a single jsonl session file, streaming line by line and cheap-rejecting
// lines that don't carry usage/timestamp data before JSON.parse. Returns the
// per-session digest or null if the file has no assistant usage events.
function parseSessionFile(filePath) {
  return new Promise((resolve) => {
    let inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheCreationTokens = 0;
    let model = '';
    let firstTimestamp = null, lastTimestamp = null;
    let messageCount = 0;
    let lastTurn = null; // { input, output, cacheRead, cacheCreation, total }

    let stream;
    try {
      stream = fs.createReadStream(filePath, { encoding: 'utf8' });
    } catch {
      resolve(null);
      return;
    }
    stream.on('error', () => resolve(null));

    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    rl.on('line', (line) => {
      // Most lines are tool calls / user prompts we don't aggregate from.
      // Skip the JSON.parse cost unless the line is plausibly relevant.
      const hasUsage = line.indexOf('"usage"') !== -1;
      const hasTimestamp = line.indexOf('"timestamp"') !== -1;
      if (!hasUsage && !hasTimestamp) return;

      let entry;
      try { entry = JSON.parse(line); } catch { return; }

      if (entry.type === 'assistant' && entry.message && entry.message.usage) {
        const u = entry.message.usage;
        const i = u.input_tokens || 0;
        const o = u.output_tokens || 0;
        const cr = u.cache_read_input_tokens || 0;
        const cc = u.cache_creation_input_tokens || 0;
        inputTokens += i;
        outputTokens += o;
        cacheReadTokens += cr;
        cacheCreationTokens += cc;
        if (!model && entry.message.model) model = entry.message.model;
        messageCount++;
        // Overwrite each turn — final value is the last assistant message's usage.
        lastTurn = {
          input: i,
          output: o,
          cacheRead: cr,
          cacheCreation: cc,
          total: i + o + cr + cc
        };
      }

      if (entry.timestamp) {
        const ts = typeof entry.timestamp === 'number' ? entry.timestamp : new Date(entry.timestamp).getTime();
        if (!firstTimestamp || ts < firstTimestamp) firstTimestamp = ts;
        if (!lastTimestamp || ts > lastTimestamp) lastTimestamp = ts;
      }
    });
    rl.on('close', () => {
      if (messageCount === 0) {
        resolve(null);
        return;
      }
      resolve({
        inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens,
        model, firstTimestamp, lastTimestamp, messageCount, lastTurn
      });
    });
    rl.on('error', () => resolve(null));
  });
}

// Run an async function with limited concurrency over an input array.
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  }
  const workers = [];
  for (let w = 0; w < Math.min(limit, items.length); w++) workers.push(worker());
  await Promise.all(workers);
  return out;
}

// Plan-usage limits (Max/Pro plan: 5h session, 7d weekly, etc.). Calls the
// undocumented OAuth-authed endpoint that Claude Code's /usage uses, reading
// the bearer token from the CLI's credentials file. Cached briefly because the
// server-side data updates on its own cadence and we don't want to hammer it.
const PLAN_USAGE_CACHE_MS = 30_000;
// Keyed by profile id. One account being rate-limited must never blank
// another's bars, which is exactly what a pair of module-level scalars would
// do — so cache and cooldown are per-profile maps, not a single shared state.
const planUsageCache = new Map();     // id -> { data, fetchedAt }
const planUsageRetryAt = new Map();   // id -> ms timestamp

// For other programs on this PC (see lib/plan-limits-file.js). Never stops the bars from updating.
const PLAN_LIMITS_FILE = path.join(CONFIG_DIR, app.isPackaged ? 'plan-limits.json' : 'plan-limits-dev.json');
function savePlanLimits(which, data, at) {
  try {
    atomicWriteJson(PLAN_LIMITS_FILE, addPlanLimits(readJsonWithRecovery(PLAN_LIMITS_FILE).data, which, data, at));
  } catch (err) { console.error('[plan-limits]', err && err.message); }
}

ipcMain.handle('usage:getPlanLimits', async (_event, force, profileId) => {
  const profile = resolveProfileFor({ columnProfileId: profileId });
  const pid = profile.id;
  const now = Date.now();

  const cached = planUsageCache.get(pid);
  if (!force && cached && cached.data && (now - cached.fetchedAt) < PLAN_USAGE_CACHE_MS) {
    return { ok: true, data: cached.data, fetchedAt: cached.fetchedAt, cached: true, profileId: pid };
  }

  // Honour server cooldown regardless of `force` — the user clicking refresh
  // can't get fresh data when the API has told us to wait, and bypassing this
  // would just push the unlock further out.
  const retryAtMs = planUsageRetryAt.get(pid) || 0;
  if (retryAtMs > now) {
    const remainSec = Math.round((retryAtMs - now) / 1000);
    return {
      ok: false,
      error: 'rate-limited',
      retryAtMs,
      profileId: pid,
      message: 'Usage endpoint rate-limited — retry in ' + (remainSec >= 60 ? Math.round(remainSec / 60) + ' min' : remainSec + 's') + '.'
    };
  }

  const root = profileClaudeRoot(profile, os.homedir());
  const credsPath = path.join(root, '.credentials.json');
  let token;
  try {
    const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
    token = creds?.claudeAiOauth?.accessToken;
  } catch {
    // macOS: Claude CLI stores credentials in the login keychain under
    // service "Claude Code-credentials" instead of the plaintext file — but
    // that keychain entry is Primary's account. The fallback applies to
    // PRIMARY ONLY: falling through for a secondary profile would report
    // Primary's usage under the other profile's name, a wrong number that
    // looks right, which is worse than a blank bar.
    if (process.platform === 'darwin' && profile.isPrimary) {
      try {
        const raw = execFileSync('/usr/bin/security', [
          'find-generic-password',
          '-s', 'Claude Code-credentials',
          '-a', os.userInfo().username,
          '-w'
        ], { encoding: 'utf8' }).trim();
        const creds = JSON.parse(raw);
        token = creds?.claudeAiOauth?.accessToken;
      } catch {
        return { ok: false, error: 'no-creds', profileId: pid, message: 'Could not read Claude credentials from the macOS keychain — is Claude Code logged in?' };
      }
    } else if (process.platform === 'darwin') {
      return { ok: false, error: 'no-creds-macos', profileId: pid, message: 'Secondary profiles are not supported on macOS yet.' };
    } else {
      return { ok: false, error: 'no-creds', profileId: pid, message: 'Could not read ' + credsPath + ' — Claude Code not logged in?' };
    }
  }
  if (!token) {
    return { ok: false, error: 'no-oauth', profileId: pid, message: 'No OAuth token found (API-key users do not have plan limits).' };
  }

  try {
    const res = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: {
        'Authorization': 'Bearer ' + token,
        'anthropic-beta': 'oauth-2025-04-20'
      }
    });
    if (res.status === 401) {
      return { ok: false, error: 'unauthorized', profileId: pid, message: 'OAuth token expired. Run any Claude Code command to refresh.' };
    }
    if (res.status === 429) {
      // Clamp Retry-After to [60s, 1h] so a server bug can't pin the bar
      // dead forever, and a missing/zero header still produces a real cooldown.
      const raw = parseInt(res.headers.get('retry-after') || '', 10);
      const retryAfterSec = Math.max(60, Math.min(Number.isFinite(raw) && raw > 0 ? raw : 60, 3600));
      const nextRetryAtMs = now + retryAfterSec * 1000;
      planUsageRetryAt.set(pid, nextRetryAtMs);
      return {
        ok: false,
        error: 'rate-limited',
        retryAtMs: nextRetryAtMs,
        profileId: pid,
        message: 'Usage endpoint rate-limited (HTTP 429) — retry in ' + (retryAfterSec >= 60 ? Math.round(retryAfterSec / 60) + ' min' : retryAfterSec + 's') + '.'
      };
    }
    if (!res.ok) {
      return { ok: false, error: 'http-' + res.status, profileId: pid, message: 'Usage endpoint returned HTTP ' + res.status };
    }
    const data = await res.json();
    planUsageCache.set(pid, { data, fetchedAt: now });
    planUsageRetryAt.set(pid, 0);
    if (profile.isPrimary) savePlanLimits('claude', data, now);
    return { ok: true, data, fetchedAt: now, cached: false, profileId: pid };
  } catch (e) {
    return { ok: false, error: 'fetch-failed', profileId: pid, message: e.message };
  }
});

ipcMain.handle('usage:detectThresholdCrossings', (_event, prev, next) => {
  try { return detectPlanLimitCrossings(prev, next); } catch { return []; }
});

// Codex plan usage. Codex (ChatGPT auth) has no OAuth /usage endpoint like
// Claude's — instead it stamps a `rate_limits` block into every token_count
// event of its session rollout JSONL. We locate the most-recently-touched
// rollout, tail it, and scrape the newest rate-limit event. Usage windows
// reset/refresh, so the freshest reading is authoritative — we do not merge
// across rollouts or resurrect a stale window from an older file; a reading
// with no five_hour window (e.g. Pro Lite accounts, which often have none)
// correctly hides the session bar rather than showing a stale percentage.
// Shaped identically to getPlanLimits so the sidebar mini-bar renderer is
// shared.
const CODEX_USAGE_CACHE_MS = 30_000;
let codexUsageCache = { data: null, fetchedAt: 0 };
// Only the tail of a rollout carries the latest rate_limits; rollouts can grow
// large, so read the last chunk rather than the whole file.
const CODEX_ROLLOUT_TAIL_BYTES = 128 * 1024;

function listCodexRollouts(dir) {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...listCodexRollouts(full));
    } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
      try { out.push({ path: full, mtimeMs: fs.statSync(full).mtimeMs }); } catch { /* vanished mid-scan */ }
    }
  }
  return out;
}

function readFileTail(file, maxBytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = size > maxBytes ? size - maxBytes : 0;
    const len = size - start;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

ipcMain.handle('usage:getCodexLimits', async (_event, force) => {
  const now = Date.now();
  if (!force && codexUsageCache.data && (now - codexUsageCache.fetchedAt) < CODEX_USAGE_CACHE_MS) {
    return { ok: true, data: codexUsageCache.data, fetchedAt: codexUsageCache.fetchedAt, cached: true };
  }
  if (!hasCodex()) {
    return { ok: false, error: 'not-installed', message: 'Codex CLI not found on PATH.' };
  }
  const sessionsDir = path.join(os.homedir(), '.codex', 'sessions');
  const latest = pickLatestRolloutPath(listCodexRollouts(sessionsDir));
  if (!latest) {
    return { ok: false, error: 'no-sessions', message: 'No Codex session rollouts found yet.' };
  }
  try {
    const data = parseCodexRateLimits(readFileTail(latest, CODEX_ROLLOUT_TAIL_BYTES));
    if (!data) {
      return { ok: false, error: 'no-usage', message: 'No rate-limit data in the latest Codex session yet.' };
    }
    codexUsageCache = { data, fetchedAt: now };
    savePlanLimits('codex', data, now);
    return { ok: true, data, fetchedAt: now, cached: false };
  } catch (e) {
    return { ok: false, error: 'read-failed', message: e.message };
  }
});

const { fuzzyRank } = require('./lib/fuzzy-rank');
ipcMain.handle('palette:rank', (_event, items, query) => fuzzyRank(items, query, x => x.label));

const { lastAssistantUsage, modelContextLimit, sampleAndResetReadStats } = require('./lib/session-context-tokens');

// One-shot read of the live context-token count for a session.
// Renderer calls this every ~10s while a Claude column is live.
ipcMain.handle('session:contextTokens', (_event, projectPath, sessionId, sinceMs, profileId) => {
  if (!projectPath || !sessionId) return null;
  // projectPath is the renderer's projectKey, which is the raw filesystem path
  // (e.g. "D:\\Git Repos\\Claudes"). Claude stores sessions under the encoded
  // form (e.g. "D--Git-Repos-Claudes"), so we must encode before joining.
  const claudeKey = projectPathToClaudeKey(projectPath);
  const filePath = path.join(claudeRootFor(profileId), 'projects', claudeKey, sessionId + '.jsonl');
  // Perf instrumentation — count every IPC call. Actual fs.readFileSync
  // invocations and bytes read are tracked inside the lib and sampled by
  // perfSample below, so we can see cache effectiveness in the perf line.
  incrPerfCtxRead();
  return lastAssistantUsage(filePath, sinceMs);
});

ipcMain.handle('session:modelContextLimit', (_event, model) => modelContextLimit(model));

// ---------- Clawd: per-column session-state machine over JSONL ----------
// Watches each column's session JSONL and maintains a small per-tail state
// machine modelled on clawd-tank/host/clawd_tank_daemon/daemon.py:
//
//   state: 'idle' | 'working' | 'thinking' | 'sleeping'
//   tool:  string (only meaningful when state === 'working')
//
// Transitions (derived from JSONL line shape, since we don't have direct
// hook visibility here):
//
//   assistant message with tool_use   → state='working', tool=<last tool_use.name>
//   assistant message with thinking-only (no tool_use, no text) → state='thinking'
//   assistant message with text-only (no tool_use)              → state='idle'
//   user message with text (not tool_result)                    → state='thinking'
//   user message with only tool_result                          → no state change
//
// Events are only emitted to the renderer when the *resolved state* changes.
// That avoids the constant cross-fade flicker when Claude alternates tools
// (Read → Edit → Read) — the widget only flips when the tool category does.
const { createTailRegistry } = require('./lib/clawd-tails');
const MAX_TAILS_PER_WINDOW = 256; // Allow even the entire global PTY allocation in one window.
const clawdTails = createTailRegistry(MAX_TAILS_PER_WINDOW, t => clearTimeout(t.timer));
const CLAWD_POLL_BACKOFF = { min: 150, max: 1000 };

function _clawdLineToTransition(line) {
  let entry;
  try { entry = JSON.parse(line); } catch { return null; }
  if (!entry || typeof entry !== 'object') return null;

  if (entry.type === 'assistant' && entry.message && Array.isArray(entry.message.content)) {
    let lastTool = null;
    let hasThinking = false;
    let hasText = false;
    for (const part of entry.message.content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'tool_use' && typeof part.name === 'string') lastTool = part.name;
      else if (part.type === 'thinking') hasThinking = true;
      else if (part.type === 'text') hasText = true;
    }
    if (lastTool) return { kind: 'working', tool: lastTool };
    if (hasText) return { kind: 'idle' };
    if (hasThinking) return { kind: 'thinking' };
    return null;
  }

  if (entry.type === 'user' && entry.message && Array.isArray(entry.message.content)) {
    // A real user prompt (any non-tool_result content) means Claude is now
    // processing — mirror clawd-tank's dismiss+UserPromptSubmit → 'thinking'.
    for (const part of entry.message.content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type !== 'tool_result') return { kind: 'thinking' };
    }
    return null;
  }
  return null;
}

function _clawdStatesEqual(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'working') return (a.tool || '') === (b.tool || '');
  return true;
}

function _clawdEmitIfChanged(columnId, t, initial) {
  if (_clawdStatesEqual(t.state, t.lastEmitted)) return;
  t.lastEmitted = { kind: t.state.kind, tool: t.state.tool || '' };
  if (!t.sender || t.sender.isDestroyed()) return;
  const payload = { columnId, kind: t.state.kind };
  if (t.state.kind === 'working') payload.tool = t.state.tool || '';
  if (initial) payload.initial = true;
  try { t.sender.send('clawd:event', payload); } catch {}
}

function _clawdReplayBuffer(t, text, opts) {
  const combined = t.buf + text;
  const lines = combined.split('\n');
  t.buf = opts && opts.flush ? '' : (lines.pop() || '');
  for (const line of lines) {
    if (!line.trim()) continue;
    const next = _clawdLineToTransition(line);
    if (!next) continue;
    t.state = next;
  }
}

// Returns true when the file size differed from the last poll, so the caller
// can reset its backoff.
function clawdPollTail(columnId, t) {
  let stat;
  try { stat = fs.statSync(t.filePath); } catch { return false; }
  if (stat.size === t.offset) return false;
  if (stat.size < t.offset) { t.offset = 0; t.buf = ''; }
  let chunk = '';
  try {
    const fd = fs.openSync(t.filePath, 'r');
    const buf = Buffer.alloc(stat.size - t.offset);
    fs.readSync(fd, buf, 0, buf.length, t.offset);
    fs.closeSync(fd);
    chunk = buf.toString('utf8');
  } catch { return false; }  // persistent read error: let the backoff apply, not 150 ms spin
  t.offset = stat.size;
  _clawdReplayBuffer(t, chunk, { flush: false });
  _clawdEmitIfChanged(columnId, t, false);
  return true;
}

// Self-rescheduling poll: 150ms while the session is active, backing off to
// 1s when idle. Skips rescheduling once the tail was stopped or replaced.
function clawdScheduleTail(columnId, t) {
  t.timer = setTimeout(() => {
    if (clawdTails.get(t.sender, columnId) !== t) return;
    const changed = clawdPollTail(columnId, t);
    if (clawdTails.get(t.sender, columnId) !== t) return;
    t.delay = nextPollDelay(t.delay, changed, CLAWD_POLL_BACKOFF);
    clawdScheduleTail(columnId, t);
  }, t.delay);
}

function createClawdTail(projectPath, sessionId, sender, profileId) {
  const claudeKey = projectPathToClaudeKey(projectPath);
  const filePath = path.join(claudeRootFor(profileId), 'projects', claudeKey, sessionId + '.jsonl');
  let offset = 0;
  try { offset = fs.statSync(filePath).size; } catch {}
  return {
    filePath, offset, buf: '', sender, sessionId,
    state: { kind: 'idle' },
    lastEmitted: null,
    delay: CLAWD_POLL_BACKOFF.min,
  };
}

ipcMain.handle('clawd:startTail', (event, args) => {
  if (!args) return false;
  const { columnId, projectPath, sessionId, profileId } = args;
  if (!Number.isSafeInteger(columnId) || columnId <= 0 ||
      typeof projectPath !== 'string' || !projectPath ||
      typeof sessionId !== 'string' || !sessionId) return false;
  const sender = event.sender;
  const t = clawdTails.start(sender, columnId, () => createClawdTail(projectPath, sessionId, sender, profileId));
  if (!t) return false;
  clawdScheduleTail(columnId, t);
  // Deliberately no initial emit. Resurrecting the last turn's state from
  // the JSONL was misleading (a brand-new column would inherit yesterday's
  // tool_use as its "current" state). The widget defaults to idle and the
  // first real transition — from a hook or a fresh JSONL line — drives it.
});
ipcMain.handle('clawd:stopTail', (event, args) => {
  if (!args) return;
  clawdTails.stop(event.sender, args.columnId);
});

ipcMain.handle('notify:show', (_event, opts) => {
  try {
    if (!opts || typeof opts !== 'object') return false;
    if (!Notification.isSupported()) return false;
    const notif = new Notification({ title: opts.title || 'Claudes', body: opts.body || '' });
    notif.show();
    return true;
  } catch { return false; }
});

ipcMain.handle('usage:getAll', async () => {
  // Union across every profile, not just Primary — each has its own
  // ~/.claude(s)/…/projects dir. Every result is tagged with its profile so a
  // future per-profile breakdown can group on it.
  const roots = readProfiles().profiles.map((p) => ({
    profileId: p.id,
    profileName: p.name,
    dir: path.join(profileClaudeRoot(p, os.homedir()), 'projects')
  }));
  const results = [];
  const cache = readUsageCache();
  const nextCache = {};

  // Enumerate all jsonl files up front, across all profiles, so we can parse
  // in parallel.
  const jobs = [];
  for (const root of roots) {
    let projectDirs;
    try { projectDirs = await fs.promises.readdir(root.dir); } catch { continue; }

    for (const dir of projectDirs) {
      const projectDir = path.join(root.dir, dir);
      let dirStat;
      try { dirStat = await fs.promises.stat(projectDir); } catch { continue; }
      if (!dirStat.isDirectory()) continue;

      let entries;
      try { entries = await fs.promises.readdir(projectDir); } catch { continue; }

      for (const file of entries) {
        if (!file.endsWith('.jsonl')) continue;
        const filePath = path.join(projectDir, file);
        let fileStat;
        try { fileStat = await fs.promises.stat(filePath); } catch { continue; }
        const sessionId = file.replace('.jsonl', '');
        jobs.push({
          // Two profiles can hold a session file with the same name for the
          // same project key — the profile id MUST be in the cache key, or a
          // shared key would serve one profile's digest for the other's file.
          cacheKey: root.profileId + '/' + dir + '/' + sessionId,
          profileId: root.profileId,
          profileName: root.profileName,
          projectKey: dir,
          sessionId,
          filePath,
          size: fileStat.size,
          mtimeMs: fileStat.mtimeMs
        });
      }
    }
  }

  const parsed = await mapLimit(jobs, USAGE_PARSE_CONCURRENCY, async (job) => {
    const cached = cache[job.cacheKey];
    if (cached && cached.mtimeMs === job.mtimeMs && cached.size === job.size) {
      return { job, digest: cached };
    }
    const digest = await parseSessionFile(job.filePath);
    if (!digest) return { job, digest: null };
    return {
      job,
      digest: Object.assign({ mtimeMs: job.mtimeMs, size: job.size }, digest)
    };
  });

  for (const { job, digest } of parsed) {
    if (!digest) continue;
    nextCache[job.cacheKey] = digest;
    results.push({
      profileId: job.profileId,
      profileName: job.profileName,
      projectKey: job.projectKey,
      sessionId: job.sessionId,
      model: digest.model,
      inputTokens: digest.inputTokens,
      outputTokens: digest.outputTokens,
      cacheReadTokens: digest.cacheReadTokens,
      cacheCreationTokens: digest.cacheCreationTokens,
      messageCount: digest.messageCount,
      firstTimestamp: digest.firstTimestamp,
      lastTimestamp: digest.lastTimestamp,
      lastTurn: digest.lastTurn,
      fileSize: digest.size,
      modified: digest.mtimeMs
    });
  }

  writeUsageCache(nextCache);
  global.__lastUsageDigest = results;
  return results;
});

const { sessionCost: calcSessionCost } = require('./lib/cost-calc');
const ClaudeModels = require('./lib/claude-models');

// Roll up per-session costs into totals by model, project, and day.
// Uses the digest cached by usage:getAll (call usage:getAll first; otherwise
// returns zeros). Costs are computed from each session's single `model` plus
// its aggregate token counts — see plan note about multi-model sessions.
function rollupCosts(digests, sinceMs) {
  const byModel = { fable: 0, opus: 0, sonnet: 0, haiku: 0, unknown: 0 };
  const byProject = {};
  const byDay = {};
  // Per-bucket breakdown so the user can see *where* the cost is coming from
  // (cache reads on long sessions are usually the dominant chunk).
  const byBucket = { input: 0, cacheRead: 0, cacheCreation: 0, output: 0 };
  let total = 0;
  if (!Array.isArray(digests)) return { total, byModel, byProject, byDay, byBucket };
  for (const d of digests) {
    if (!d) continue;
    if (sinceMs && d.lastTimestamp && d.lastTimestamp < sinceMs) continue;
    const inp = d.inputTokens || 0;
    const cc = d.cacheCreationTokens || 0;
    const cr = d.cacheReadTokens || 0;
    const out = d.outputTokens || 0;
    const c = calcSessionCost({ model: d.model || '', input: inp, cacheCreation: cc, cacheRead: cr, output: out });
    if (!c) continue;
    // Per-bucket breakdown reuses the same calc (zero out the others) so the
    // pieces always add up to the total — no risk of drift from a separate
    // pricing path.
    byBucket.input         += calcSessionCost({ model: d.model || '', input: inp });
    byBucket.cacheCreation += calcSessionCost({ model: d.model || '', cacheCreation: cc });
    byBucket.cacheRead     += calcSessionCost({ model: d.model || '', cacheRead: cr });
    byBucket.output        += calcSessionCost({ model: d.model || '', output: out });
    total += c;
    // Reuse the catalogue's family classifier (checked fable-first) rather
    // than a fourth copy of the substring ladder.
    const family = ClaudeModels.familyOf(d.model || '');
    if (family && byModel[family] !== undefined) byModel[family] += c;
    else byModel.unknown += c;
    if (d.projectKey) byProject[d.projectKey] = (byProject[d.projectKey] || 0) + c;
    if (d.lastTimestamp) {
      const day = new Date(d.lastTimestamp).toISOString().slice(0, 10);
      byDay[day] = (byDay[day] || 0) + c;
    }
  }
  return { total, byModel, byProject, byDay, byBucket };
}

ipcMain.handle('usage:getCosts', async (_event, filter) => {
  const now = Date.now();
  let sinceMs = null;
  if (filter === 'today') {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    sinceMs = start.getTime();
  } else if (filter === '7d') {
    sinceMs = now - 7 * 24 * 60 * 60 * 1000;
  } else if (filter === '30d') {
    sinceMs = now - 30 * 24 * 60 * 60 * 1000;
  }
  return rollupCosts(global.__lastUsageDigest || [], sinceMs);
});

// Full-text search across all session JSONLs. Streaming-style: returns first
// `limit` hits with surrounding context. Case-insensitive substring match
// (no regex for V1).
ipcMain.handle('sessions:search', async (_event, query, limit, projectPath) => {
  if (!query || typeof query !== 'string' || query.length < 2) return [];
  const max = Math.max(1, Math.min(200, limit || 50));
  const needle = query.toLowerCase();
  const root = path.join(os.homedir(), '.claude', 'projects');
  let projectDirs;
  if (projectPath && typeof projectPath === 'string') {
    // Scope: current project only — restrict the scan to a single dir.
    const onlyDir = projectPathToClaudeKey(projectPath);
    try {
      const stat = await fs.promises.stat(path.join(root, onlyDir));
      if (!stat.isDirectory()) return [];
    } catch { return []; }
    projectDirs = [onlyDir];
  } else {
    try { projectDirs = await fs.promises.readdir(root); } catch { return []; }
  }

  // Extract the user/assistant message text from a parsed JSONL entry, or null
  // if the entry isn't a content-bearing message (tool calls, system events,
  // file metadata, etc.). We only want hits that match real conversation text,
  // not tool inputs or paths.
  function extractMessageText(obj) {
    if (!obj || !obj.message || !obj.message.content) return null;
    if (obj.type !== 'user' && obj.type !== 'assistant') return null;
    const c = obj.message.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) {
      // Assistant messages may interleave text + tool_use parts; we only want text.
      return c.map(p => (p && typeof p.text === 'string') ? p.text : '').join(' ');
    }
    return null;
  }

  const hits = [];
  outer:
  for (const dir of projectDirs) {
    const projDir = path.join(root, dir);
    let entries;
    try { entries = await fs.promises.readdir(projDir); } catch { continue; }
    for (const file of entries) {
      if (!file.endsWith('.jsonl')) continue;
      const filePath = path.join(projDir, file);
      let content;
      try { content = await fs.promises.readFile(filePath, 'utf8'); } catch { continue; }
      // Cheap pre-filter: skip files where the needle doesn't appear at all.
      if (content.toLowerCase().indexOf(needle) === -1) continue;

      // Walk lines; first line whose extracted message-text contains the needle is the hit.
      const lines = content.split('\n');
      let matched = null;
      for (let li = 0; li < lines.length; li++) {
        const line = lines[li];
        if (!line || line[0] !== '{') continue;
        if (line.toLowerCase().indexOf(needle) === -1) continue;
        let obj;
        try { obj = JSON.parse(line); } catch { continue; }
        const text = extractMessageText(obj);
        if (!text) continue;
        if (text.toLowerCase().indexOf(needle) === -1) continue;
        matched = { text, lineIndex: li };
        break;
      }
      if (!matched) continue;  // matches were only in tool inputs / metadata — skip the file

      // Trim to ~200 chars around the needle for display
      const text = matched.text;
      const matchInText = text.toLowerCase().indexOf(needle);
      const start = Math.max(0, matchInText - 80);
      const end = Math.min(text.length, matchInText + 120);
      const trimmed = (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');

      hits.push({
        projectKey: dir,
        sessionId: file.replace('.jsonl', ''),
        snippet: trimmed,
        matchedAt: matched.lineIndex
      });
      if (hits.length >= max) break outer;
    }
  }
  return hits;
});

// Prompt-history search, unioned across every profile's history.jsonl and
// sorted by timestamp (most recent first). Distinct from sessions:search —
// that one searches assistant transcripts; this one searches user prompts.
ipcMain.handle('history:search', async (_event, query, limit, projectPath) => {
  if (!query || typeof query !== 'string' || query.length < 2) return [];
  const max = Math.max(1, Math.min(200, limit || 100));
  const needle = query.toLowerCase();
  // history.jsonl stores `entry.project` as the raw filesystem path. Compare
  // raw-to-raw to keep the path-shape contract identical to what the entry
  // already uses, avoiding any double-encoding mismatch.
  const scopedProject = (projectPath && typeof projectPath === 'string') ? projectPath : null;

  const roots = readProfiles().profiles.map((p) => ({
    profileId: p.id,
    profileName: p.name,
    file: path.join(profileClaudeRoot(p, os.homedir()), 'history.jsonl')
  }));

  const hits = [];
  for (const root of roots) {
    let content;
    try { content = await fs.promises.readFile(root.file, 'utf8'); } catch { continue; }
    const lines = content.split('\n');
    // Lines are newest-last on disk, so iterating in reverse yields this file's
    // entries newest-first; once we've collected `max` hits from THIS file,
    // every remaining line in it is strictly older than what we already have,
    // so it's safe to stop early rather than scanning the rest of a keystroke
    // search across every line of every profile's history. Each file's list is
    // still capped independently, and the final sort+slice below picks the
    // true top `max` across all profiles.
    let fileHits = 0;
    for (let i = lines.length - 1; i >= 0 && fileHits < max; i--) {
      const line = lines[i];
      if (!line || line[0] !== '{') continue;
      if (line.toLowerCase().indexOf(needle) === -1) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (scopedProject && (entry.project || '') !== scopedProject) continue;
      const text = entry.display || '';
      if (!text) continue;
      if (text.toLowerCase().indexOf(needle) === -1) continue;
      // Trim to ~200 chars around the needle
      const matchIdx = text.toLowerCase().indexOf(needle);
      const start = Math.max(0, matchIdx - 80);
      const end = Math.min(text.length, matchIdx + 120);
      const snippet = (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
      hits.push({
        text,
        snippet,
        project: entry.project || '',
        ts: entry.timestamp || null,
        profileId: root.profileId,
        profileName: root.profileName
      });
      fileHits++;
    }
  }
  // ts is a numeric epoch-ms in every history.jsonl observed, but parse
  // defensively (Number falls through to Date.parse) in case an older/foreign
  // entry ever carries an ISO string instead.
  const tsNum = (v) => Number(v) || Date.parse(v) || 0;
  hits.sort((a, b) => tsNum(b.ts) - tsNum(a.ts));
  return hits.slice(0, max);
});

// --- Auto Updater ---
//
// electron-updater on macOS is backed by Squirrel.Mac, which refuses to apply
// an update unless both the running app and the new bundle have matching
// valid Developer ID signatures. We don't sign the macOS build, so on darwin
// we replace the Squirrel flow with a custom GitHub-polling updater that
// downloads the DMG to ~/Downloads and opens it in Finder — the user drags
// the new Claudes.app over the old one. The renderer-side IPC contract
// (`update:available`, `update:progress`, `update:downloaded`, `update:error`,
// and the `update:install` handler) is identical on both code paths, so the
// existing update banner in renderer.js works unchanged.

autoUpdater.autoDownload = true;
autoUpdater.autoInstallOnAppQuit = true;

function setupAutoUpdater() {
  if (process.platform === 'darwin') {
    setupDarwinUpdater();
    return;
  }

  autoUpdater.on('update-available', (info) => {
    mainWindow?.webContents.send('update:available', {
      version: info.version,
      releaseNotes: info.releaseNotes || ''
    });
  });

  autoUpdater.on('update-downloaded', (info) => {
    mainWindow?.webContents.send('update:downloaded', {
      version: info.version,
      releaseNotes: info.releaseNotes || ''
    });
  });

  autoUpdater.on('download-progress', (progress) => {
    mainWindow?.webContents.send('update:progress', { percent: progress.percent });
  });

  autoUpdater.on('error', (err) => {
    console.error('[auto-updater]', err.message);
    mainWindow?.webContents.send('update:error', { message: err.message });
  });

  autoUpdater.checkForUpdatesAndNotify();

  ipcMain.handle('update:install', () => {
    autoUpdater.quitAndInstall();
  });
}

// Manual "Check for updates" trigger from the toolbar. On darwin it pokes
// our custom GitHub-polling updater; elsewhere it asks electron-updater to
// re-check (which the auto flow only does once at startup).
ipcMain.handle('update:checkNow', async () => {
  if (process.platform === 'darwin') {
    if (typeof darwinCheckForUpdates !== 'function') return { error: 'updater not initialised' };
    return darwinCheckForUpdates({ manual: true });
  }
  try {
    const result = await autoUpdater.checkForUpdatesAndNotify();
    const latest = result && result.updateInfo && result.updateInfo.version;
    if (!latest || !isNewerVersion(latest, app.getVersion())) {
      mainWindow?.webContents.send('update:none', { version: app.getVersion() });
      return { available: false };
    }
    return { available: true, version: latest };
  } catch (err) {
    mainWindow?.webContents.send('update:error', { message: err.message });
    return { error: err.message };
  }
});

// --- macOS custom updater ---

// Integer-triplet comparison sufficient for our X.Y.Z release scheme — avoids
// pulling in a real semver dep.
function isNewerVersion(latestTag, current) {
  const norm = (v) => String(v || '').replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const [la, lb, lc] = norm(latestTag);
  const [ca, cb, cc] = norm(current);
  if (la !== ca) return la > ca;
  if (lb !== cb) return lb > cb;
  return lc > cc;
}

// Manual-trigger entry point — populated by setupDarwinUpdater so the
// toolbar "Check for updates" item can poke the same check function the
// hourly timer uses.
let darwinCheckForUpdates = null;

function setupDarwinUpdater() {
  const REPO = 'paulallington/Claudes';
  const ARCH = process.arch === 'arm64' ? 'arm64' : 'x64';
  const CHECK_INTERVAL_MS = 60 * 60 * 1000; // 1h
  const INITIAL_DELAY_MS = 30 * 1000;       // give the window a moment to render

  let downloadedDmgPath = null;
  let downloading = false;
  let notifiedVersion = null;

  function fetchJson(url) {
    return new Promise((resolve, reject) => {
      const u = new URL(url);
      const req = https.request({
        method: 'GET',
        hostname: u.hostname,
        path: u.pathname + u.search,
        headers: {
          'Accept': 'application/vnd.github+json',
          'User-Agent': 'Claudes-Updater'
        }
      }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error('HTTP ' + res.statusCode));
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          try { resolve(JSON.parse(body)); }
          catch (err) { reject(err); }
        });
      });
      req.on('error', reject);
      req.setTimeout(15000, () => req.destroy(new Error('timeout')));
      req.end();
    });
  }

  function downloadFile(url, targetPath, onProgress) {
    return new Promise((resolve, reject) => {
      const sink = fs.createWriteStream(targetPath);
      sink.on('error', reject);

      function get(href, redirects) {
        const u = new URL(href);
        const req = https.request({
          method: 'GET',
          hostname: u.hostname,
          path: u.pathname + u.search,
          headers: { 'User-Agent': 'Claudes-Updater' }
        }, (res) => {
          if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
            res.resume();
            if (redirects > 5) return reject(new Error('too many redirects'));
            // GitHub release asset URLs redirect to S3 with a presigned URL.
            return get(res.headers.location, redirects + 1);
          }
          if (res.statusCode !== 200) {
            res.resume();
            return reject(new Error('HTTP ' + res.statusCode));
          }
          const total = parseInt(res.headers['content-length'] || '0', 10);
          let received = 0;
          res.on('data', (chunk) => {
            received += chunk.length;
            sink.write(chunk);
            if (total && onProgress) onProgress((received / total) * 100);
          });
          res.on('end', () => { sink.end(resolve); });
          res.on('error', reject);
        });
        req.on('error', reject);
        req.setTimeout(60000, () => req.destroy(new Error('timeout')));
        req.end();
      }
      get(url, 0);
    });
  }

  // Fetches a small text asset (the sha256 sidecar), following redirects the
  // same way downloadFile does — GitHub release asset URLs 302 to S3.
  function fetchAssetText(url) {
    return new Promise((resolve, reject) => {
      function get(href, redirects) {
        const u = new URL(href);
        const req = https.request({
          method: 'GET',
          hostname: u.hostname,
          path: u.pathname + u.search,
          headers: { 'User-Agent': 'Claudes-Updater' }
        }, (res) => {
          if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
            res.resume();
            if (redirects > 5) return reject(new Error('too many redirects'));
            return get(res.headers.location, redirects + 1);
          }
          if (res.statusCode !== 200) {
            res.resume();
            return reject(new Error('HTTP ' + res.statusCode));
          }
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => { body += chunk; });
          res.on('end', () => resolve(body));
          res.on('error', reject);
        });
        req.on('error', reject);
        req.setTimeout(15000, () => req.destroy(new Error('timeout')));
        req.end();
      }
      get(url, 0);
    });
  }

  // sha256 hex digest of a downloaded file, streamed (DMGs can be large).
  function computeFileSha256(filePath) {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(filePath);
      stream.on('error', reject);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('end', () => resolve(hash.digest('hex')));
    });
  }

  async function checkForUpdates(opts) {
    const manual = !!(opts && opts.manual);
    try {
      const release = await fetchJson(`https://api.github.com/repos/${REPO}/releases/latest`);
      const tag = release && release.tag_name;
      if (!tag || !isNewerVersion(tag, app.getVersion())) {
        // Manual check needs to tell the user nothing's there so they don't
        // wonder if it silently failed.
        if (manual) mainWindow?.webContents.send('update:none', { version: app.getVersion() });
        return { available: false };
      }
      const version = tag.replace(/^v/, '');

      // Only re-notify when a *different* newer version appears (otherwise
      // every hourly check would re-fire the banner and spam the user).
      // Manual checks always re-notify so the user gets visible feedback.
      if (notifiedVersion !== version || manual) {
        notifiedVersion = version;
        mainWindow?.webContents.send('update:available', {
          version,
          releaseNotes: release.body || ''
        });
      }

      if (downloading || downloadedDmgPath) return { available: true, version };

      const asset = (release.assets || []).find((a) => a.name && a.name.endsWith(`-mac-${ARCH}.dmg`));
      if (!asset) {
        console.error('[darwin-updater] no DMG asset for arch', ARCH, 'in', tag);
        return { available: true, version, error: 'no-asset' };
      }

      downloading = true;
      const target = path.join(app.getPath('temp'), asset.name);
      try {
        await downloadFile(asset.browser_download_url, target, (pct) => {
          mainWindow?.webContents.send('update:progress', { percent: pct });
        });

        // Integrity check: verify the downloaded DMG against the CI-published
        // sha256 sidecar before trusting it. Unsigned builds have no other
        // tamper/corruption detection on this path.
        const sidecar = (release.assets || []).find((a) => a.name === asset.name + '.sha256');
        if (sidecar) {
          const sidecarText = await fetchAssetText(sidecar.browser_download_url);
          const expected = parseChecksumFile(sidecarText, asset.name);
          const actual = await computeFileSha256(target);
          if (!expected || !checksumsMatch(expected, actual)) {
            try { fs.unlinkSync(target); } catch (_) { /* best-effort cleanup */ }
            console.error('[darwin-updater] checksum mismatch for', asset.name, { expected, actual });
            mainWindow?.webContents.send('update:error', {
              message: 'Update failed integrity check (sha256 mismatch)'
            });
            return { error: 'checksum-mismatch' };
          }
          console.log('[darwin-updater] checksum verified for', asset.name);
        } else {
          console.warn('[darwin-updater] no sha256 sidecar for', asset.name, '— skipping integrity check');
        }

        downloadedDmgPath = target;
        mainWindow?.webContents.send('update:downloaded', {
          version,
          releaseNotes: release.body || ''
        });
      } finally {
        downloading = false;
      }
      return { available: true, version };
    } catch (err) {
      console.error('[darwin-updater]', err.message);
      mainWindow?.webContents.send('update:error', { message: err.message });
      return { error: err.message };
    }
  }
  darwinCheckForUpdates = checkForUpdates;

  ipcMain.handle('update:install', async () => {
    if (!downloadedDmgPath) return;
    // Tell Finder to mount + open the DMG before we quit, so the user lands
    // on the drag-to-Applications window with no app left to block the
    // replace.
    await shell.openPath(downloadedDmgPath);
    setTimeout(() => app.quit(), 1500);
  });

  setTimeout(checkForUpdates, INITIAL_DELAY_MS);
  setInterval(checkForUpdates, CHECK_INTERVAL_MS);
}

ipcMain.handle('app:getVersion', () => {
  return app.getVersion();
});

ipcMain.handle('clipboard:readText', () => {
  return clipboard.readText();
});

ipcMain.handle('clipboard:writeText', (event, text) => {
  // Electron 44+: clipboard methods return Promises; return it so rejections reach the renderer.
  return clipboard.writeText(typeof text === 'string' ? text : String(text ?? ''));
});

ipcMain.handle('theme:getOsDark', () => {
  return nativeTheme.shouldUseDarkColors;
});

ipcMain.handle('claude:getConfigPath', () => {
  return path.join(os.homedir(), '.claude', 'settings.json');
});

// --- Hook Server ---

// Supervision state. The hook server is the local listener Claude Code's curl
// hooks POST to (see buildHookCommand). If it stops listening while the app is
// running — an unexpected close, an unhandled listen error, or a port held by a
// stale instance — every subsequent hook fires into a dead port, and the only
// historical recovery was the user manually disconnecting + reconnecting hooks.
// We now supervise it: restart on unexpected close, retry transient listen
// errors with a short backoff, and run a slow heartbeat that re-listens if the
// socket is ever found down (also the EADDRINUSE recovery path — see below).
let hookServerQuitting = false;     // true once shutdown begins — suppresses respawn
let hookServerRestartTimer = null;  // pending backoff restart, if any
let hookServerHeartbeat = null;     // periodic liveness-check interval
const HOOK_SERVER_RESTART_DELAY_MS = 2000;
const HOOK_SERVER_HEARTBEAT_MS = 15000;

// Every Claude folder there is: the main one and each profile's.
const startedElsewhere = createHeadlessCheck(() => {
  const ids = [PRIMARY_ID, ...(readProfiles().profiles || []).map((p) => p && p.id).filter(Boolean)];
  return [...new Set(ids.map((id) => claudeRootFor(id)))];
});

function handleHookRequest(req, res) {
  // DNS-rebinding mitigation: only accept Host headers that name the loopback
  // address with the right port. A browser tab that has a DNS name resolving
  // to 127.0.0.1 would otherwise be able to POST here from a different origin.
  const host = (req.headers.host || '').toLowerCase();
  // Validate against the actual bound port (hookServerPort), not the preferred
  // constant — we may have fallen back to an OS-assigned port (see bindHookServer).
  const expectedA = '127.0.0.1:' + hookServerPort;
  const expectedB = 'localhost:' + hookServerPort;
  if (host !== expectedA && host !== expectedB) {
    res.writeHead(403);
    res.end();
    return;
  }
  if (req.method === 'POST' && req.url === '/hook') {
    // Reject unauthenticated callers. The curl command we write into
    // settings.json carries the token; anything else POST'ing here is hostile.
    const token = req.headers['x-auth-token'];
    let tokenOk = false;
    if (typeof token === 'string' && token.length === HOOK_AUTH_TOKEN.length) {
      try {
        tokenOk = crypto.timingSafeEqual(Buffer.from(token), Buffer.from(HOOK_AUTH_TOKEN));
      } catch { tokenOk = false; }
    }
    if (!tokenOk) {
      res.writeHead(401);
      res.end();
      return;
    }
    let body = '';
    let aborted = false;
    // Bound the body — a hook event payload is normally a few KB; cap at 1 MB
    // so a malicious local process can't pin memory by streaming forever.
    req.on('data', chunk => {
      if (aborted) return;
      body += chunk;
      if (body.length > 1024 * 1024) {
        aborted = true;
        res.writeHead(413);
        res.end();
        req.destroy();
      }
    });
    req.on('end', () => {
      if (aborted) return;
      try {
        const event = JSON.parse(body);
        tagBackgroundEvent(event, backgroundSessionIds, startedElsewhere);
        incrPerfHook();
        if (!event.__claudesBackground) keepQuestion(event);
        mainWindow?.webContents.send('hook:event', event);
        // Also broadcast to every window (incl. popouts) on a dedicated channel
        // so popped-out columns can drive voice playback locally.
        BrowserWindow.getAllWindows().forEach(w => { try { w.webContents.send('voice:hookEvent', event); } catch {} });
      } catch {}
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end();        // Claude Code adds whatever a prompt hook prints to the conversation
    });
  } else {
    res.writeHead(404);
    res.end();
  }
}

function scheduleHookServerRestart(reason) {
  if (hookServerQuitting) return;
  if (hookServerRestartTimer) return;  // a restart is already pending
  console.error('[hook-server] scheduling restart:', reason);
  hookServerRestartTimer = setTimeout(() => {
    hookServerRestartTimer = null;
    startHookServer();
  }, HOOK_SERVER_RESTART_DELAY_MS);
  if (typeof hookServerRestartTimer.unref === 'function') hookServerRestartTimer.unref();
}

function startHookServerHeartbeat() {
  if (hookServerHeartbeat) return;  // already running
  // Slow liveness check: if the socket is ever found not listening (died without
  // a 'close' we caught, or never bound because of EADDRINUSE), kick a restart.
  // This is also how we take over the port if a stale instance that owned it
  // exits. Cheap — it only inspects local server state.
  hookServerHeartbeat = setInterval(() => {
    if (hookServerQuitting) return;
    if (!hookServer || !hookServer.listening) {
      scheduleHookServerRestart('heartbeat: listener down');
    }
  }, HOOK_SERVER_HEARTBEAT_MS);
  if (typeof hookServerHeartbeat.unref === 'function') hookServerHeartbeat.unref();
}

function startHookServer() {
  if (hookServerQuitting) return;
  // Tear down any prior instance before re-creating so a respawn can't leak a
  // half-open server or fire a stale 'close'/'error' handler at us.
  if (hookServer) {
    try { hookServer.removeAllListeners(); } catch {}
    try { hookServer.close(); } catch {}
    hookServer = null;
  }
  hookServerPort = undefined;
  bindHookServer(hookServerListenPort);
}

// Bind on `port`. If the *preferred* port can't be bound — EACCES because it has
// drifted into a Windows reserved-port range (`netsh int ipv4 show
// excludedportrange`, which shifts across reboots and silently killed the
// listener), or EADDRINUSE from a stale instance — fall back to an OS-assigned
// ephemeral port (listen 0), which is always bindable. Whatever port we land on
// is written into settings.json so the curl hooks follow it; the port is no
// longer assumed fixed. handleHookRequest validates Host against hookServerPort,
// and the renderer reads the live port over IPC (hooks:getPort), so a dynamic
// port is transparent to both.
function bindHookServer(port) {
  if (hookServerQuitting) return;
  const isPreferred = port === hookServerListenPort;
  hookServer = http.createServer(handleHookRequest);

  hookServer.on('error', (err) => {
    console.error('[hook-server] listen error on port', port, ':', err && err.message);
    hookServerPort = undefined;
    const recoverable = err && (err.code === 'EACCES' || err.code === 'EADDRINUSE');
    if (recoverable && isPreferred) {
      // Don't fast-loop on a port the OS won't give us — drop straight to an
      // ephemeral port (a single fallback, not a retry storm).
      try { hookServer.removeAllListeners(); } catch {}
      hookServer = null;
      bindHookServer(0);
    } else {
      // Ephemeral bind failed, or some other error: let the slow heartbeat
      // re-attempt rather than hammer.
      startHookServerHeartbeat();
    }
  });

  // An unexpected 'close' (i.e. not during shutdown) means we lost the listener;
  // bring it back so hooks stop failing without a manual reconnect.
  hookServer.on('close', () => {
    if (hookServerQuitting) return;
    scheduleHookServerRestart('server closed unexpectedly');
  });

  hookServer.listen(port, '127.0.0.1', () => {
    const addr = hookServer.address();
    hookServerPort = (addr && addr.port) || port;
    lastBoundHookPort = hookServerPort;
    diagLog('[hook-server] listening on port', hookServerPort, isPreferred ? '(preferred)' : '(fallback)');
    // Self-heal: rewrite the user's sentinel hook entries to the current
    // command (port + auth token), so a port change or token rotation never
    // requires a manual disconnect+reconnect.
    if (HOOK_POLICY.syncOnListen) {
      try { syncHookPortInSettings(hookServerPort); } catch (err) {
        console.error('[hook-server] failed to sync port in settings.json:', err && err.message);
      }
    } else {
      diagLog('[hook-server] dev build: leaving ~/.claude/settings.json hooks alone (set CLAUDES_DEV_HOOKS=1 to route hooks to this dev instance)');
    }
    startHookServerHeartbeat();
  });
}

// Every subscription profile has a settings.json of its own, with our hooks in it. Each is changed by itself
// (lib/hook-settings.js), and a profile that couldn't be written is put right at the next start.
function hookHomes() {
  return [{ name: 'Primary', file: path.join(os.homedir(), '.claude', 'settings.json') }]
    .concat(readProfiles().profiles.filter((p) => p.configDir).map((p) => ({ name: p.name, file: path.join(p.configDir, 'settings.json') })));
}
let _hookSettings = null;
function hookSettings() {
  return _hookSettings || (_hookSettings = createHookSettings({
    homes: hookHomes, events: HOOK_EVENTS, removedEvents: REMOVED_HOOK_EVENTS, sentinel: CLAUDES_HOOK_SENTINEL,
    log: (line) => diagLog('[hook-server]', line)
  }));
}
function syncHookPortInSettings(port) {
  const { failed } = hookSettings().sync(buildHookCommand(port));
  if (failed.length) notifyMirrorFailed('settings.json', failed);
}

// Dev build + CLAUDES_DEV_HOOKS=1: the dev instance took over the installed
// app's hooks, so hand them back to the packaged instance on quit. Runs once,
// synchronously, and never throws out of shutdown.
let _installedHooksRestored = false;
function restoreInstalledHooksOnQuit() {
  if (_installedHooksRestored || !HOOK_POLICY.restoreOnQuit) return;
  try {
    // Only where a profile's hooks still point at this instance: another dev instance or a manual
    // reconnect may have re-pointed them since.
    let token;
    try { token = fs.readFileSync(path.join(CONFIG_DIR, 'hook-token'), 'utf8').trim(); } catch { token = ''; }
    const fallback = isValidHookToken(token) ? buildHookCommand(PACKAGED_HOOK_PORT, token) : '';
    const { restored, failed } = hookSettings().handBack(lastBoundHookPort, hookServerListenPort, fallback);
    if (!failed.length) _installedHooksRestored = true; // a profile that failed can be tried again by the next backstop
    diagLog('[hook-server] dev quit: hooks handed back in', restored, 'profile(s)');
  } catch (err) {
    diagLog('[hook-server] dev quit: hook restore failed:', err && err.message);
  }
}

// Backstops so Ctrl+C, logoff or a throwing shutdown step don't skip the restore.
// Only registered for the dev opt-in; the function is latched to run once.
if (HOOK_POLICY.restoreOnQuit) {
  process.on('exit', restoreInstalledHooksOnQuit);
  let _quitSignals = 0;
  ['SIGINT', 'SIGTERM', 'SIGHUP'].forEach((sig) => {
    process.on(sig, () => {
      restoreInstalledHooksOnQuit();
      if (++_quitSignals > 1) app.exit(130); else app.quit();
    });
  });
  app.on('will-quit', restoreInstalledHooksOnQuit);
}

ipcMain.handle('hooks:getPort', () => hookServerPort);

// Events we actively listen to. PostToolUse was previously included but its
// curl-per-call cost was significant on busy turns (every tool call = 1 fork)
// and the Clawd state machine doesn't use it for anything — PreToolUse +
// Stop are enough. Listed here as REMOVED_HOOK_EVENTS so existing installs
// get cleaned up on next configure/sync.
const HOOK_EVENTS = [
  'PreToolUse', 'UserPromptSubmit',
  'Stop', 'SubagentStop', 'Notification',
  'SessionStart', 'SessionEnd'
];
// PreCompact must stay out: nothing here uses it, and after a compaction Claude Code prints the whole
// command of each one that ran in the chat, access token and all.
const REMOVED_HOOK_EVENTS = ['PostToolUse', 'PreCompact'];

// Legacy sentinel matcher we *used* to write into `matcher` to identify our
// own hook entries. Problem: Claude Code filters on `matcher`: the tool name for
// PreToolUse/PostToolUse, and the kind of event for SessionStart, SessionEnd,
// Notification, SubagentStop and PreCompact. The sentinel matched none of them,
// so those hooks never fired. New entries have no `matcher` at all. The sentinel
// is still recognised, so older entries are found and put right.
const CLAUDES_HOOK_SENTINEL = '__claudes_inspector__';

// Is there a command of ours in this group? Other people's can be beside it (lib/dev-hook-policy.js).
const isClaudesHookGroup = (g) => hasClaudesCommand(g, CLAUDES_HOOK_SENTINEL);

function buildHookCommand(port, token) {
  if (token === undefined) token = HOOK_AUTH_TOKEN;
  // Cross-platform curl invocation. curl ships with Windows 10+, macOS, and
  // every Linux distro this app runs on. -d @- reads stdin. The double-quoted
  // header values are parsed identically by cmd.exe and POSIX shells. The
  // auth-token header gates the local /hook endpoint — see HOOK_AUTH_TOKEN.
  //
  // --max-time bounds a wedged/slow server so it can never stall prompt
  // submission. `|| exit 0` swallows a non-zero curl exit (notably exit 7,
  // connection-refused, when the inspector server is offline because the app
  // is closed, still starting, or its listener died) so Claude Code never
  // surfaces it as a hook error. `exit 0` is used rather than `true` because it
  // returns 0 in cmd.exe, PowerShell, and POSIX shells alike — `true` is not a
  // cmd.exe builtin and would itself fail there.
  return 'curl -s --max-time 2 -X POST http://127.0.0.1:' + port + '/hook -d @-' +
    ' -H "Content-Type: application/json"' +
    ' -H "X-Auth-Token: ' + token + '"' +
    ' || exit 0';
}

function readClaudeSettings() {
  const file = path.join(os.homedir(), '.claude', 'settings.json');
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return { file, data: JSON.parse(raw) };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { file, data: {} };
    throw err;
  }
}

// "Configured" means EVERY event in HOOK_EVENTS has the Claudes sentinel.
// Previously this returned true on first match, which meant a partial install
// (e.g. only PostToolUse — common after older versions of this code) hid the
// Connect button and stranded the user without a way to top up the missing
// events. Now Connect stays visible until coverage is complete; configure() is
// idempotent so clicking it on a partial install just fills in the gaps.
ipcMain.handle('hooks:isConfigured', () => {
  try {
    const { data } = readClaudeSettings();
    if (!data || !data.hooks) return false;
    for (const ev of HOOK_EVENTS) {
      const groups = data.hooks[ev];
      if (!Array.isArray(groups)) return false;
      if (!groups.some(isClaudesHookGroup)) return false;
    }
    return true;
  } catch { return false; }
});

// Per-event hook coverage report — used by the Clawd settings pane so the
// user can see exactly which events are wired up vs missing.
ipcMain.handle('hooks:status', () => {
  try {
    const { data } = readClaudeSettings();
    const hooks = (data && data.hooks) || {};
    const wired = [];
    const missing = [];
    for (const ev of HOOK_EVENTS) {
      const groups = Array.isArray(hooks[ev]) ? hooks[ev] : [];
      (groups.some(isClaudesHookGroup) ? wired : missing).push(ev);
    }
    return { wired, missing, total: HOOK_EVENTS.length };
  } catch (e) {
    return { wired: [], missing: HOOK_EVENTS.slice(), total: HOOK_EVENTS.length, error: String(e && e.message || e) };
  }
});

ipcMain.handle('hooks:configure', () => {
  if (!HOOK_POLICY.allowWrite) return { ok: false, error: DEV_HOOKS_REFUSAL };
  try {
    // Back up each file first. Best effort.
    const stamp = Date.now();
    hookHomes().forEach(({ file }) => {
      try { if (fs.existsSync(file)) fs.copyFileSync(file, file + '.claudes-bak.' + stamp); } catch { /* best effort */ }
    });
    // Where we're really listening, which isn't the usual port if something else had it.
    const port = hookServerPort || hookServerListenPort;
    const { added, migrated, removed, failed } = hookSettings().connect(buildHookCommand(port));
    if (failed.length) notifyMirrorFailed('settings.json', failed);
    return { ok: true, added, migrated, removed, port };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
});

ipcMain.handle('hooks:disconnect', () => {
  if (!HOOK_POLICY.allowWrite) return { ok: false, error: DEV_HOOKS_REFUSAL };
  try {
    const { removed, failed } = hookSettings().disconnect();
    if (failed.length) notifyMirrorFailed('settings.json', failed);
    return { ok: true, removed };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
});
// One id counter for every window: they share the pty-server, so per-window
// counters collided. Sync so addColumn can use the id immediately.
const columnIdAllocator = createColumnIdAllocator();
// Which chats are compacting, for other programs on this PC. See lib/compacting.js.
const COMPACTING_FILE = path.join(CONFIG_DIR, app.isPackaged ? 'compacting.json' : 'compacting-dev.json');
const compactingIn = new Map(); // session id -> the window it's in. One that has moved is no longer the old window's to end.
let compactingStore = null;     // only this process writes the file, so it's never read back: last run's entries are over
ipcMain.on('column:compacting', (event, sessionId, on) => {
  if (on) compactingIn.set(sessionId, event.sender.id);
  else if (compactingIn.get(sessionId) !== event.sender.id) return;
  else compactingIn.delete(sessionId);
  try {
    const next = nextCompacting(compactingStore, sessionId, on, Date.now());
    if (!next) return;
    compactingStore = next;
    atomicWriteJson(COMPACTING_FILE, next);
  } catch (err) { console.error('[compacting]', err && err.message); }
});
// What each chat is asking with Claude's question box, for other programs on this PC. See lib/chat-questions.js.
const QUESTIONS_FILE = path.join(CONFIG_DIR, app.isPackaged ? 'questions.json' : 'questions-dev.json');
let questionsStore = null;      // the same: only this process writes it
function keepQuestion(event) {
  try {
    const next = nextQuestions(questionsStore, event, Date.now());
    if (next) saveQuestions(next);
  } catch (err) { console.error('[questions]', err && err.message); }
}
function saveQuestions(next) {
  questionsStore = next;
  atomicWriteJson(QUESTIONS_FILE, next, true);
}
function questionOver(chat) {
  try {
    const next = withoutChat(questionsStore, chat);
    if (next) saveQuestions(next);
  } catch (err) { console.error('[questions]', err && err.message); }
}
/** At the start and the end: nobody's asking anything while Claudes isn't running. */
function noQuestions() {
  try { if (fs.existsSync(QUESTIONS_FILE)) saveQuestions({ version: 1, chats: {} }); } catch (err) { console.error('[questions]', err && err.message); }
}
ipcMain.on('chat:over', (_event, chat) => questionOver(chat));
ipcMain.on('column:allocateId', (event) => { event.returnValue = columnIdAllocator.next(); });
ipcMain.handle('pty:getPort', () => ptyActualPort);
ipcMain.handle('pty:getAuthToken', () => PTY_AUTH_TOKEN);

ipcMain.handle('window:flashFrame', () => {
  if (mainWindow && !mainWindow.isFocused()) {
    mainWindow.flashFrame(true);
  }
});

ipcMain.handle('window:stopFlashFrame', () => {
  if (mainWindow && mainWindow.isFocused()) {
    mainWindow.flashFrame(false);
  }
});

// Allow only navigable web schemes through openExternal. Without this filter
// a renderer compromise (XSS, malicious markdown, etc.) could trigger
// file://, vscode://, ms-msdt:, and similar handlers that lead to local
// code execution (Follina-class).
const SAFE_EXTERNAL_SCHEMES = new Set(['http:', 'https:', 'mailto:']);
ipcMain.handle('shell:openExternal', (event, url) => {
  try {
    const parsed = new URL(String(url));
    if (!SAFE_EXTERNAL_SCHEMES.has(parsed.protocol)) {
      console.warn('[shell:openExternal] refused scheme:', parsed.protocol);
      return Promise.reject(new Error('refused: unsupported URL scheme'));
    }
    return shell.openExternal(parsed.toString());
  } catch (err) {
    console.warn('[shell:openExternal] invalid URL:', err.message);
    return Promise.reject(new Error('refused: invalid URL'));
  }
});

ipcMain.handle('shell:showItemInFolder', (event, fullPath) => {
  // Same containment rule as shell:openPath — reveal-in-folder is a low-impact
  // API but a compromised renderer should not get to navigate Explorer to
  // arbitrary paths on disk.
  try {
    const safe = assertInsideAllowedRoots(fullPath);
    shell.showItemInFolder(safe);
  } catch { /* refused */ }
});

// Refuse the OS handler-launch surface for executable file types and UNC
// paths. shell.openPath happily runs .bat / .lnk / .scr / .hta etc. with the
// user's privileges; combined with any renderer XSS that becomes RCE.
const UNSAFE_OPENPATH_EXTS = new Set([
  '.exe', '.bat', '.cmd', '.com', '.scr', '.hta', '.pif', '.msi', '.msp',
  '.lnk', '.url', '.vbs', '.vbe', '.js', '.jse', '.ws', '.wsf', '.wsh',
  '.ps1', '.psm1', '.cpl', '.reg', '.jar', '.dll', '.app'
]);
ipcMain.handle('shell:openPath', (event, fullPath) => {
  const p = String(fullPath || '');
  if (!p) return Promise.resolve('refused: empty path');
  // Block UNC paths — they can trigger DLL search-order hijacks and cross
  // a network trust boundary in a way the user never asked for.
  if (/^\\\\/.test(p) || /^\/\//.test(p)) {
    console.warn('[shell:openPath] refused UNC:', p);
    return Promise.resolve('refused: UNC path');
  }
  const ext = path.extname(p).toLowerCase();
  if (UNSAFE_OPENPATH_EXTS.has(ext)) {
    console.warn('[shell:openPath] refused exec extension:', ext);
    return Promise.resolve('refused: executable extension');
  }
  return shell.openPath(p);
});

// Launch the user's configured external editor (default: `code` on PATH).
// Accepts either a single path (string) or [projectPath, filePath]. For the
// two-arg form we invoke `<editor> <folder> -g <file>` so VS Code opens the
// folder as a workspace AND focuses the file. Paths with spaces are quoted
// explicitly because shell:true on Windows lets cmd.exe re-tokenize the line
// and silently splits "D:\Git Repos\Foo" into two arguments.
// Falls back to shell.openPath when the command isn't found.
ipcMain.handle('editor:openExternal', async (event, targetPath) => {
  const rawArgs = Array.isArray(targetPath) ? targetPath : [targetPath];
  const safeArgs = [];
  for (const p of rawArgs) {
    if (!p || typeof p !== 'string') continue;
    try { safeArgs.push(assertInsideAllowedRoots(p)); }
    catch { return { ok: false, error: 'refused: path outside allowed roots' }; }
  }
  if (safeArgs.length === 0) return { ok: false, error: 'no target path' };
  const cfg = readConfig();
  const cmd = (cfg && typeof cfg.externalEditorCommand === 'string' && cfg.externalEditorCommand.trim())
    || (process.platform === 'win32' ? 'code.cmd' : 'code');

  // For the two-arg [folder, file] form, use `code <folder> -g <file>` so the
  // workspace is opened and the file is focused. Single-arg form passes
  // through unchanged (folder OR file).
  let invocationArgs;
  if (safeArgs.length >= 2) {
    invocationArgs = [safeArgs[0], '-g', safeArgs[1]];
  } else {
    invocationArgs = safeArgs;
  }

  function quoteForWin(s) {
    // cmd.exe doesn't honour backslash-escape; wrap any arg with whitespace,
    // & ; | < > ^ in double quotes. Embedded double quotes are doubled.
    if (!/[\s&;|<>^"]/.test(s)) return s;
    return '"' + s.replace(/"/g, '""') + '"';
  }

  return new Promise((resolve) => {
    let child;
    if (process.platform === 'win32') {
      // Run through cmd.exe so the .cmd shim resolves, but we build the
      // command line ourselves (with explicit quoting) instead of letting
      // shell:true do it — Node's auto-quoting doesn't cover arg arrays
      // when shell is on, and spaces get split.
      const cmdLine = quoteForWin(cmd) + ' ' + invocationArgs.map(quoteForWin).join(' ');
      child = spawn(cmdLine, [], { detached: true, stdio: 'ignore', shell: true });
    } else {
      child = spawn(cmd, invocationArgs, { detached: true, stdio: 'ignore' });
    }

    let settled = false;
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      // Fall back to OS handler on the last arg (file > folder), better than
      // silently doing nothing.
      shell.openPath(safeArgs[safeArgs.length - 1]).then((msg) => {
        resolve({ ok: !msg, error: err && err.message, fallback: 'openPath', openPathMessage: msg });
      });
    });
    child.on('spawn', () => {
      if (settled) return;
      settled = true;
      try { child.unref(); } catch {}
      resolve({ ok: true });
    });
  });
});

ipcMain.handle('editor:getExternalCommand', () => {
  const cfg = readConfig();
  return (cfg && typeof cfg.externalEditorCommand === 'string') ? cfg.externalEditorCommand : '';
});

ipcMain.handle('editor:setExternalCommand', (event, cmd) => {
  const cfg = readConfig();
  cfg.externalEditorCommand = typeof cmd === 'string' ? cmd.trim() : '';
  writeConfig(cfg);
  return { ok: true };
});

ipcMain.handle('config:getAutoUpdateClaude', () => {
  return readConfig().autoUpdateClaude === true;
});
ipcMain.handle('config:setAutoUpdateClaude', (event, enabled) => {
  const cfg = readConfig();
  cfg.autoUpdateClaude = !!enabled;
  writeConfig(cfg);
  return { ok: true };
});

// Whether the Findings button opens them in another program when one offers (lib/findings-elsewhere.js), and which one is there now.
ipcMain.handle('config:getFindingsElsewhere', () => ({ on: !textSettings.get().findingsHere, name: findingsProgram() }));
ipcMain.handle('config:setFindingsElsewhere', (event, enabled) => ({ ok: !!textSettings.set('findingsHere', !enabled) }));

// Persisted terminal settings (font / scrollback / cursor / background colour).
// Read by the renderer when constructing each Terminal so user prefs apply
// to every spawn.
ipcMain.handle('config:getTerminalSettings', () => {
  const cfg = readConfig();
  return cfg.terminal || {};
});
ipcMain.handle('config:setTerminalSettings', (event, settings) => {
  const cfg = readConfig();
  cfg.terminal = Object.assign({}, cfg.terminal || {}, settings && typeof settings === 'object' ? settings : {});
  writeConfig(cfg);
  return { ok: true, settings: cfg.terminal };
});
// Headroom proxy lifecycle — the app owns ONE persistent, detached proxy so
// wrapped columns launch with --no-proxy and just reuse it. A `headroom wrap`
// process OWNS any proxy it starts (the proxy dies with that process), and the
// per-column detect-or-start path also races on cold boot — owning the proxy
// here fixes both. One shared ensurer keeps the in-flight race guard across the
// concurrent ensure() calls that restored columns fire.
function headroomPort() {
  const p = parseInt(process.env.HEADROOM_PORT, 10);
  return p >= 1 && p <= 65535 ? p : 8787;
}
function probeHeadroomHealth() {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const req = http.get({ host: '127.0.0.1', port: headroomPort(), path: '/health', timeout: 2000 }, (res) => {
        res.resume();
        finish(res.statusCode === 200);
      });
      req.on('timeout', () => { try { req.destroy(); } catch { /* ignore */ } finish(false); });
      req.on('error', () => finish(false));
    } catch { finish(false); }
  });
}
// Headroom persistent service. The app no longer spawns the proxy itself — that
// was unreliable from the Electron/pty-server environment. Instead it drives
// Headroom's own supervised deployment via `headroom install`, which auto-starts
// on boot and survives reboots; columns bind to it by ANTHROPIC_BASE_URL.
// The proxy is managed as an ordinary child process (`headroom proxy`), NOT an
// OS service. `install --preset persistent-service` shells out to sc.exe, which
// needs Administrator on Windows and fails in a non-elevated app; a plain child
// needs no privileges, and — since columns now bind by ANTHROPIC_BASE_URL — the
// proxy only has to be *up*, it does not have to survive reboots. We capture its
// output so the user gets the startup feedback the old detached/ignored spawn hid.
let headroomProxyChild = null;
// The proxy logs to stdout with ANSI colour codes and, once up, keeps emitting
// routine INFO lines (RapidOCR, request logs…). Strip the escape sequences so
// the sidebar log doesn't show raw `[32m` garbage.
function stripAnsi(s) {
  return String(s).replace(/\x1B\[[0-9;]*[A-Za-z]/g, '').replace(/\x1B\][^\x07]*(?:\x07|\x1B\\)/g, '');
}
function broadcastServiceLog(line) {
  const clean = stripAnsi(line);
  try {
    BrowserWindow.getAllWindows().forEach((w) => { try { w.webContents.send('headroom:serviceLog', clean); } catch { /* ignore */ } });
  } catch { /* ignore */ }
}
// Only forward the proxy's own noisy stdout to the sidebar during the startup
// window — after it's ready, the log should hold our clean status line, not a
// live tail of INFO spam. Our own broadcastServiceLog calls are never gated.
let _streamingHeadroomStartup = false;
function stopHeadroomProxyProcess() {
  const child = headroomProxyChild;
  headroomProxyChild = null;
  if (!child) return false;
  try { child.kill(); } catch { /* ignore */ }
  return true;
}
function startHeadroomProxyProcess(onLine) {
  return new Promise((resolve) => {
    let cfg = null; try { cfg = readConfig(); } catch { /* ignore */ }
    const args = buildHeadroomProxyArgs(cfg, headroomPort());
    let child;
    try {
      // Spawn with an explicit writable cwd. A packaged macOS app launches with
      // cwd = "/", and `headroom --memory` creates its DB at `Path.cwd()/.headroom`
      // → "/.headroom" on a read-only volume, which crashes the proxy on startup.
      // Anchoring to the home dir puts the memory DB at ~/.headroom instead.
      child = spawn('headroom', args, { windowsHide: true, cwd: os.homedir() });
    } catch (e) {
      resolve({ ok: false, error: String((e && e.message) || e) });
      return;
    }
    headroomProxyChild = child;
    let settled = false;
    // Persist the full proxy output to its own log so a hang ("started but not
    // answering") can be diagnosed after the fact — the sidebar only shows the
    // last line, and we stop tailing once ready.
    let proxyLog = null;
    try {
      proxyLog = fs.createWriteStream(path.join(diagLogDir(), 'headroom-proxy.log'), { flags: 'a' });
      proxyLog.write('\n===== proxy start ' + new Date().toISOString() + ' args=' + JSON.stringify(args) + ' =====\n');
    } catch { /* logging is best-effort */ }
    const onData = (buf) => {
      const s = buf.toString();
      if (proxyLog) { try { proxyLog.write(s); } catch { /* ignore */ } }
      if (onLine) s.split(/\r?\n/).forEach((ln) => { if (ln.trim()) onLine(ln); });
    };
    if (child.stdout) child.stdout.on('data', onData);
    if (child.stderr) child.stderr.on('data', onData);
    child.on('close', () => { if (proxyLog) { try { proxyLog.end(); } catch { /* ignore */ } proxyLog = null; } });
    child.on('error', (e) => {
      if (headroomProxyChild === child) headroomProxyChild = null;
      if (!settled) { settled = true; resolve({ ok: false, error: String((e && e.message) || e) }); }
    });
    child.on('close', (code) => {
      if (headroomProxyChild === child) headroomProxyChild = null;
      if (!settled) { settled = true; resolve({ ok: false, error: 'proxy exited (' + code + ')' }); }
    });
    // The process stays alive on success, so don't wait for close — hand back
    // once it's spawned and let the caller poll /health for readiness.
    setTimeout(() => { if (!settled) { settled = true; resolve({ ok: true, spawned: true }); } }, 300);
  });
}
ipcMain.handle('headroom:serviceStatus', async () => {
  if (!headroomStatus.installed) return { ok: false, installed: false, running: false, healthy: false, port: headroomPort(), error: 'headroom not installed' };
  const healthy = await probeHeadroomHealth();
  if (healthy) applyPersistedShaperState();
  return {
    ok: true,
    installed: true,
    running: healthy,
    healthy: healthy,
    managed: !!headroomProxyChild,
    port: headroomPort(),
  };
});
// Shared start path for both the Start button and the launch auto-start. Spawns
// the app-managed proxy (unless one is already answering) and polls to ready.
let _headroomStartInflight = null;
async function startHeadroomManagedProxy() {
  if (!headroomStatus.installed) return { ok: false, error: 'headroom not installed' };
  if (await probeHeadroomHealth()) { applyPersistedShaperState(); return { ok: true, running: true, alreadyRunning: true }; }
  // Share one start across concurrent callers (several columns gating at once on
  // launch, plus the auto-start) so we never spawn two proxies on the same port.
  if (_headroomStartInflight) return _headroomStartInflight;
  _headroomStartInflight = (async () => { return await _startHeadroomManagedProxyInner(); })();
  try { return await _headroomStartInflight; } finally { _headroomStartInflight = null; }
}
async function _startHeadroomManagedProxyInner() {
  broadcastServiceLog('Starting Headroom proxy on port ' + headroomPort() + '…');
  _streamingHeadroomStartup = true;
  // Forward the proxy's raw stdout only while starting; broadcastServiceLog
  // strips ANSI. Our own status lines below are emitted directly (never gated).
  const res = await startHeadroomProxyProcess((ln) => { if (_streamingHeadroomStartup) broadcastServiceLog(ln); });
  if (!res.ok) { _streamingHeadroomStartup = false; broadcastServiceLog('Failed to start Headroom: ' + (res.error || 'unknown error')); return { ok: false, running: false, error: res.error }; }
  // A freshly started proxy has a clean runtime-env, so re-arm the shaper apply.
  _shaperStateApplied = false;
  // Poll for readiness — a cold start indexes the code graph, which can take a
  // while; that's exactly why we stream progress rather than fail silently.
  let healthy = false;
  const POLL_SECS = 180; // cold start loads ONNX models + indexes the code graph
  for (let i = 0; i < POLL_SECS; i++) {
    if (!headroomProxyChild) { diagLog('[headroom] proxy process exited during startup at ' + i + 's'); break; }
    if (await probeHeadroomHealth()) { healthy = true; diagLog('[headroom] proxy healthy after ' + i + 's'); break; }
    if (i && i % 15 === 0) { diagLog('[headroom] still waiting for proxy health (' + i + 's)…'); broadcastServiceLog('Still starting Headroom… (' + i + 's; indexing on first run)'); }
    await new Promise((r) => setTimeout(r, 1000));
  }
  _streamingHeadroomStartup = false; // stop tailing the proxy's INFO spam
  if (healthy) { applyPersistedShaperState(); broadcastServiceLog('Headroom proxy ready on port ' + headroomPort() + '.'); }
  else { diagLog('[headroom] proxy not healthy after ' + POLL_SECS + 's — see headroom-proxy.log'); broadcastServiceLog('Headroom didn’t answer after ' + POLL_SECS + 's — use Restart (details in headroom-proxy.log).'); }
  return { ok: healthy, installed: true, running: healthy, healthy: healthy, error: healthy ? undefined : 'not ready' };
}
// Once-per-launch: if the user opted into "Run on startup", bring the proxy up
// as soon as the binary probe confirms it's installed. Fire-and-forget — never
// let it block startup; the sidebar control reflects progress via serviceLog.
let _headroomAutoStarted = false;
function maybeAutoStartHeadroom() {
  if (_headroomAutoStarted || !headroomStatus.installed) return;
  let cfg; try { cfg = readConfig(); } catch { return; }
  if (!cfg || !cfg.headroomAutoStart) return;
  _headroomAutoStarted = true;
  startHeadroomManagedProxy().catch(() => { /* logged via serviceLog */ });
}
ipcMain.handle('headroom:serviceStart', async () => startHeadroomManagedProxy());
ipcMain.handle('headroom:serviceStop', async () => {
  if (!headroomStatus.installed) return { ok: false, error: 'headroom not installed' };
  const wasManaged = stopHeadroomProxyProcess();
  broadcastServiceLog(wasManaged ? 'Stopped Headroom proxy.' : 'No app-managed Headroom proxy to stop (it may be running from another terminal).');
  return { ok: true, running: false, managed: wasManaged };
});
// Force-restart: the escape hatch for a stuck "started but not answering" proxy.
// Kill our child, drop any in-flight start, wait for the port to free, start fresh.
// Shared by the manual Restart button and the health watchdog below. Holds the
// watchdog "busy" flag for its whole duration (including the optional backoff and
// the port-release wait) so a poll can't probe a mid-restart proxy and trip a
// second restart.
let _headroomWatchdogBusy = false;
let _headroomShuttingDown = false; // set on quit so an in-flight restart can't respawn the proxy we're killing
// opts.delayMs: backoff before acting (watchdog). opts.guard: re-checked AFTER the
// delay, immediately before we kill+respawn — lets a watchdog restart abort if the
// world changed during its wait (user hit Stop so the child is gone, disabled
// Headroom, or we started quitting). Manual restart passes neither and always runs.
async function restartHeadroomProxy(reason, opts) {
  opts = opts || {};
  _headroomWatchdogBusy = true;
  try {
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs)); // watchdog backoff
    if (_headroomShuttingDown) { diagLog('[headroom] restart skipped (' + reason + '): shutting down'); return { ok: false, aborted: true }; }
    if (opts.guard && !opts.guard()) { diagLog('[headroom] restart aborted (' + reason + '): precondition no longer holds'); return { ok: false, aborted: true }; }
    diagLog('[headroom] restart (' + reason + ')');
    broadcastServiceLog('Restarting Headroom proxy…');
    stopHeadroomProxyProcess();
    _headroomStartInflight = null;
    _shaperStateApplied = false;
    await new Promise((r) => setTimeout(r, 1200)); // let the port release
    if (_headroomShuttingDown) { diagLog('[headroom] restart abandoned (' + reason + '): shutting down'); return { ok: false, aborted: true }; }
    return await startHeadroomManagedProxy();
  } finally {
    _headroomWatchdogBusy = false;
  }
}
ipcMain.handle('headroom:serviceRestart', async () => {
  if (!headroomStatus.installed) return { ok: false, error: 'headroom not installed' };
  return restartHeadroomProxy('manual');
});
// Health watchdog — nothing else notices a proxy that goes "up but silent"
// (the process stays alive but stops answering /health), so the only recovery
// used to be the manual Restart above. Poll /health while the user has Headroom
// on AND we own a live proxy child; planHeadroomWatchdog trips an auto-restart
// after a few consecutive misses, backed off and capped so a proxy that can't
// stay up doesn't restart-loop. Gating on our own live child is deliberate: a
// proxy the user manually Stopped, chose not to auto-start, or runs externally
// must NOT be resurrected or fought over.
const HEADROOM_WATCHDOG_POLL_MS = 30 * 1000;
let _headroomWatchdogTimer = null;
let _headroomWatchdogState = { consecutiveFailures: 0, restartTimestamps: [] };
let _headroomGaveUpLogged = false; // one-shot the give-up notice per outage
async function headroomWatchdogTick() {
  // Don't probe while a start/restart is in flight — a mid-boot proxy reads as
  // unhealthy and would trip a needless second restart.
  if (_headroomWatchdogBusy || _headroomStartInflight) return;
  let cfg = null; try { cfg = readConfig(); } catch { /* ignore */ }
  const enabled = !!(cfg && cfg.useHeadroom);
  const installed = !!headroomStatus.installed;
  const managed = !!headroomProxyChild; // only supervise a proxy WE spawned and is alive
  let healthy = false;
  if (enabled && installed && managed) { try { healthy = await probeHeadroomHealth(); } catch { healthy = false; } }
  const d = planHeadroomWatchdog(_headroomWatchdogState, { enabled, installed, managed, healthy, now: Date.now() });
  _headroomWatchdogState = { consecutiveFailures: d.consecutiveFailures, restartTimestamps: d.restartTimestamps };
  if (d.action !== 'giveUp') _headroomGaveUpLogged = false;
  if (d.action === 'restart') {
    diagLog('[headroom] watchdog: proxy unresponsive — auto-restarting (delay ' + d.delayMs + 'ms)');
    broadcastServiceLog('Headroom proxy stopped responding — restarting automatically…');
    try {
      await restartHeadroomProxy('watchdog: unresponsive', {
        delayMs: d.delayMs,
        // Re-checked after the backoff, just before we act: bail if the user
        // stopped the proxy (child gone) or turned Headroom off during the wait.
        guard: () => {
          if (!headroomProxyChild) return false;
          let g = null; try { g = readConfig(); } catch { /* ignore */ }
          return !!(g && g.useHeadroom);
        },
      });
    } catch (e) {
      diagLog('[headroom] watchdog restart failed:', (e && e.message) || String(e));
    }
  } else if (d.action === 'giveUp' && !_headroomGaveUpLogged) {
    _headroomGaveUpLogged = true;
    diagLog('[headroom] watchdog: giving up after repeated restarts — manual intervention needed');
    broadcastServiceLog('Headroom proxy keeps failing after several restarts — use Restart, or see headroom-proxy.log.');
  }
}
function startHeadroomWatchdog() {
  if (_headroomWatchdogTimer) return;
  _headroomWatchdogTimer = setInterval(() => { headroomWatchdogTick().catch(() => { /* never throw from a timer */ }); }, HEADROOM_WATCHDOG_POLL_MS);
  if (_headroomWatchdogTimer.unref) _headroomWatchdogTimer.unref();
}
function stopHeadroomWatchdog() {
  if (_headroomWatchdogTimer) { clearInterval(_headroomWatchdogTimer); _headroomWatchdogTimer = null; }
}
// Output shaper — proxy-wide, but hot-togglable with no restart via the proxy's
// /admin/runtime-env channel. `_postShaperEnv(on)` flips the live override.
function _postShaperEnv(on) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ HEADROOM_OUTPUT_SHAPER: on ? '1' : '0' });
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const req = http.request({
        host: '127.0.0.1', port: headroomPort(), path: '/admin/runtime-env', method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }, timeout: 4000,
      }, (res) => {
        res.resume();
        finish({ ok: res.statusCode >= 200 && res.statusCode < 300, error: res.statusCode >= 300 ? ('HTTP ' + res.statusCode) : undefined });
      });
      req.on('timeout', () => { try { req.destroy(); } catch { /* ignore */ } finish({ ok: false, error: 'timeout' }); });
      req.on('error', (e) => finish({ ok: false, error: e.message }));
      req.write(body); req.end();
    } catch (e) { finish({ ok: false, error: String((e && e.message) || e) }); }
  });
}
// Apply the persisted output-shaper state to the running proxy once per session
// (called after the proxy is confirmed ready in headroom:ensureProxy). Enables the
// live override without re-running the slow learn step — the learned verbosity
// from a prior toggle persists in verbosity.json. Without this, a persisted
// "on" state does nothing until the user manually toggles the checkbox again.
let _shaperStateApplied = false;
function applyPersistedShaperState() {
  if (_shaperStateApplied) return;
  let cfg; try { cfg = readConfig(); } catch { return; }
  if (cfg && cfg.useHeadroomOutputShaper) {
    _shaperStateApplied = true;
    _postShaperEnv(true).then((r) => { if (!r || !r.ok) _shaperStateApplied = false; }, () => { _shaperStateApplied = false; });
  }
}
// Enabling additionally runs `headroom learn --verbosity --apply` to learn the
// user's verbosity level (the override is inert without a learned level).
ipcMain.handle('headroom:setOutputShaper', async (_e, on) => {
  if (!headroomStatus.installed) return { ok: false, error: 'headroom not installed' };
  if (on) {
    return await new Promise((resolve) => {
      execFile('headroom', ['learn', '--verbosity', '--apply'], { timeout: 120000 }, (err) => {
        if (err) { resolve({ ok: false, error: (err.message || 'learn failed') }); return; }
        _shaperStateApplied = true;
        resolve({ ok: true });
      });
    });
  }
  _shaperStateApplied = false;
  return await _postShaperEnv(false);
});
ipcMain.handle('headroom:status', () => headroomStatus);
// Which install command (uv vs pipx) matches this machine's Python tooling.
// main does not cache the result (concurrent callers share one in-flight
// probe), but the renderer fetches only once per session, so installing uv
// while the panel is open is NOT picked up until the panel re-renders after
// a failed fetch or the app restarts.
function probeBinaryVersion(bin) {
  return new Promise((resolve) => {
    try {
      // Match probeHeadroom()'s platform handling: shell:true on Windows so
      // PATHEXT resolves .cmd/.bat shims, or real installs get missed.
      // 8000ms (not 5000): matches probeHeadroom()'s timeout at main.js:208 —
      // a cold Python-backed `--version` (pipx is exactly this shape) can be
      // slow to print, and a shorter timeout risks a false "not installed".
      execFile(bin, ['--version'], { timeout: 8000, windowsHide: true, shell: process.platform === 'win32' }, (err) => {
        resolve(!err);
      });
    } catch {
      resolve(false);
    }
  });
}
let _headroomInstallHintInflight = null;
async function getHeadroomInstallHint() {
  if (_headroomInstallHintInflight) return _headroomInstallHintInflight;
  _headroomInstallHintInflight = (async () => {
    try {
      const [hasUv, hasPipx] = await Promise.all([probeBinaryVersion('uv'), probeBinaryVersion('pipx')]);
      return chooseInstallCommand({ hasUv, hasPipx });
    } catch {
      // Never let a probe failure block the install panel.
      return { installer: null, command: FALLBACK_INSTALL_COMMAND };
    }
  })();
  try { return await _headroomInstallHintInflight; } finally { _headroomInstallHintInflight = null; }
}
ipcMain.handle('headroom:installHint', async () => getHeadroomInstallHint());

// --- Voice / TTS IPC Handlers ---
//
// Voice config is a global top-level `cfg.voice` object (like cfg.terminal).
// The ElevenLabs API key is stored encrypted via safeStorage and NEVER returned
// to the renderer — getSettings hands back redacted public fields + hasApiKey.
// Outbound network calls are proxied through main so the key stays in-process.


// Opt-in voice debug log: mirrors the renderer's voice decision pipeline to a
// rotating file under ~/.claudes so users can dogfood and send us a diagnostic
// file. Default OFF — nothing is written unless the user enables it, which
// gates the renderer-side `voice:log` sends. The API key is never logged.
function appendVoiceDebugLog(line) {
  try {
    ensureConfigDir();
    appendWithRotation(VOICE_DEBUG_LOG, new Date().toISOString() + ' ' + line, 10 * 1024 * 1024);
  } catch (e) { /* never break on logging */ }
}
ipcMain.on('voice:log', (_e, line) => { if (typeof line === 'string' && line.length < 8000) appendVoiceDebugLog(line); });
ipcMain.handle('voice:revealLog', async () => {
  try {
    ensureConfigDir();
    if (!fs.existsSync(VOICE_DEBUG_LOG)) fs.writeFileSync(VOICE_DEBUG_LOG, '');
    shell.showItemInFolder(VOICE_DEBUG_LOG);
    return { ok: true, path: VOICE_DEBUG_LOG };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('voice:getSettings', () => {
  const cfg = readConfig();
  const redacted = redactVoiceSettings(cfg.voice || {});
  let encryptionAvailable = false;
  try { encryptionAvailable = safeStorage.isEncryptionAvailable(); } catch { encryptionAvailable = false; }
  return Object.assign({}, redacted, { encryptionAvailable });
});

ipcMain.handle('voice:setSettings', (event, incoming) => {
  const cfg = readConfig();
  const existing = cfg.voice || {};
  const inc = incoming || {};
  // Start from the existing normalized public values, then override ONLY the
  // keys the renderer actually sent. Prevents partial saves (e.g. Apply
  // personality) from resetting enabled/mode/readingMode/etc. to defaults.
  const merged = Object.assign({}, normalizeVoiceSettings(existing));
  ['enabled','mode','projects','voiceId','voiceName','modelId','readingMode','maxChars','focusCatchUp','debugLog','personality','personalityPreset','stability','style','speed','similarityBoost','speakerBoost']
    .forEach((k) => { if (Object.prototype.hasOwnProperty.call(inc, k)) merged[k] = inc[k]; });
  const next = normalizeVoiceSettings(merged);
  // API key: set when a non-empty string is sent, clear on explicit clearApiKey, else preserve.
  if (typeof inc.apiKey === 'string' && inc.apiKey.length > 0) next.apiKey = encryptToken(String(inc.apiKey));
  else if (inc.apiKey === '' && inc.clearApiKey === true) { /* drop stored key */ }
  else if (existing.apiKey != null) next.apiKey = existing.apiKey;
  cfg.voice = next;
  writeConfig(cfg);
  // Broadcast to every window (incl. popouts) so each refreshes its cached
  // voice settings — otherwise non-saving windows keep speaking with stale
  // mode/voice or after a disable.
  try { BrowserWindow.getAllWindows().forEach(w => { try { w.webContents.send('voice:settingsChanged'); } catch {} }); } catch {}
  return redactVoiceSettings(cfg.voice);
});

// fetch() with an 8s abort timeout — a hung ElevenLabs connection must not
// leave the IPC promise pending forever. Mirrors the AbortController pattern
// used elsewhere in this file.
async function voiceFetch(url, options) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 8000);
  try {
    return await fetch(url, Object.assign({}, options, { signal: ac.signal }));
  } finally {
    clearTimeout(t);
  }
}

// Turn a project's voice on or off (see lib/voice-projects.js): saved at once, and every window is told.
ipcMain.handle('voice:setProject', (event, change) => {
  const { path: projectPath, field, on } = change || {};
  if (field !== 'voiceOn' && field !== 'voiceMuted' && field !== 'passOn') return { ok: false };
  flushPendingConfig();
  const cfg = readConfig();
  const project = cfg.projects.find((p) => p.path === projectPath);
  if (!project) return { ok: false };
  project[field] = on === true;
  writeConfig(cfg);
  BrowserWindow.getAllWindows().forEach((w) => { try { w.webContents.send('voice:projectChanged', { path: projectPath, field, on: on === true }); } catch { /* closing */ } });
  return { ok: true };
});

ipcMain.handle('voice:listVoices', async (event, opts) => {
  try {
    const cfg = readConfig();
    const o = opts || {};
    const apiKey = (typeof o.apiKeyOverride === 'string' && o.apiKeyOverride.length > 0)
      ? o.apiKeyOverride
      : decryptToken(cfg.voice && cfg.voice.apiKey || {});
    if (!apiKey) return { ok: false, error: 'no_api_key' };
    const req = buildVoicesRequest({ apiKey });
    let res;
    try {
      res = await voiceFetch(req.url, { method: req.method, headers: req.headers });
    } catch (fetchErr) {
      return { ok: false, error: (fetchErr && fetchErr.name === 'AbortError') ? 'timeout' : 'network' };
    }
    if (!res.ok) {
      let body = '';
      try { body = (await res.text()).slice(0, 300); } catch { body = ''; }
      return { ok: false, status: res.status, error: body || ('HTTP ' + res.status) };
    }
    const data = await res.json();
    const voices = Array.isArray(data.voices)
      ? data.voices.map((v) => ({ id: v.voice_id, name: v.name, category: v.category }))
      : [];
    return { ok: true, voices };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

// Synthesize the given text to MP3 via the ElevenLabs proxy. Resolves the API
// key from the override or the encrypted store; the key never leaves main.
// `speakFor` is the project whose reply is being spoken without the user asking: checked here, against what's saved, just
// before anything is sent.
async function synthesizeVoiceText({ text, voiceId, modelId, apiKeyOverride, auto, speakFor, previousText, nextText }) {
  // Bound the text before the paid ElevenLabs call: reject non-string/empty and
  // clamp to the voice-settings max-chars ceiling (5000) so a huge payload can't
  // run up cost or stall the request.
  text = String(text || '').slice(0, 5000);
  if (!text.trim()) return { ok: false, error: 'no_text' };
  const cfg = readConfig();
  if (auto && !(cfg.voice && cfg.voice.enabled)) return { ok: false, error: 'voice_disabled' };
  if (speakFor !== undefined) {
    const project = cfg.projects.find((p) => p.path === speakFor);
    if (!project || projectIsQuiet(project, cfg.voice)) return { ok: false, error: 'project_quiet' };
  }
  const apiKey = (typeof apiKeyOverride === 'string' && apiKeyOverride.length > 0)
    ? apiKeyOverride
    : decryptToken(cfg.voice && cfg.voice.apiKey || {});
  if (!apiKey) return { ok: false, error: 'no_api_key' };
  const v = normalizeVoiceSettings(cfg.voice || {});
  const voiceSettings = { stability: v.stability, style: v.style, speed: v.speed, similarityBoost: v.similarityBoost, speakerBoost: v.speakerBoost };
  // Surrounding-chunk context for smoother prosody continuity across the
  // separate per-sentence ElevenLabs calls. Only forward strings, and cap each
  // so an oversized request can't be built from a malformed caller.
  const prevText = (typeof previousText === 'string' && previousText.length > 0) ? previousText.slice(0, 5000) : undefined;
  const nxtText = (typeof nextText === 'string' && nextText.length > 0) ? nextText.slice(0, 5000) : undefined;
  let req;
  try {
    req = buildTtsRequest({ apiKey, voiceId, modelId, text, voiceSettings, previousText: prevText, nextText: nxtText });
  } catch (buildErr) {
    return { ok: false, error: String(buildErr.message || buildErr) };
  }
  let res;
  try {
    res = await voiceFetch(req.url, { method: req.method, headers: req.headers, body: req.body });
  } catch (fetchErr) {
    return { ok: false, error: (fetchErr && fetchErr.name === 'AbortError') ? 'timeout' : 'network' };
  }
  if (!res.ok) {
    let body = '';
    try { body = (await res.text()).slice(0, 300); } catch { body = ''; }
    return { ok: false, status: res.status, error: body || ('HTTP ' + res.status) };
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return { ok: true, mime: 'audio/mpeg', base64: buf.toString('base64') };
}

ipcMain.handle('voice:synthesize', async (event, args) => {
  try {
    const a = args || {};
    return await synthesizeVoiceText({ text: a.text, voiceId: a.voiceId, modelId: a.modelId, apiKeyOverride: a.apiKeyOverride, auto: a.auto, speakFor: a.speakFor, previousText: a.previousText, nextText: a.nextText });
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

ipcMain.handle('voice:synthesizeFromTranscript', async (event, args) => {
  try {
    const a = args || {};
    if (!a.transcriptPath) {
      return { ok: false, error: 'no_transcript' };
    }
    let content;
    try {
      content = await readVoiceTranscript(a.transcriptPath);
    } catch {
      return { ok: false, error: 'no_transcript' };
    }
    const text = extractSpeakableText(content, { maxChars: a.maxChars || 600, readingMode: a.readingMode });
    if (!text) return { ok: false, error: 'no_text' };
    const r = await synthesizeVoiceText({ text, voiceId: a.voiceId, modelId: a.modelId, apiKeyOverride: a.apiKeyOverride, speakFor: a.speakFor });
    if (r && r.ok) r.uuid = lastAssistantUuid(content);
    return r;
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

ipcMain.handle('voice:synthesizeColumn', async (event, args) => {
  const a = args || {};
  try {
    const thePath = resolveColumnTranscriptPath(a);
    if (!thePath) {
      return { ok: false, error: 'no_transcript', diag: buildVoiceDiag(a, { resolvedPath: null }) };
    }
    let content;
    try {
      content = await readVoiceTranscript(thePath);
    } catch {
      return { ok: false, error: 'no_transcript', diag: buildVoiceDiag(a, { resolvedPath: thePath }) };
    }
    const text = extractSpeakableText(content, { maxChars: a.maxChars || 600, readingMode: a.readingMode });
    if (!text) return { ok: false, error: 'no_text', diag: buildVoiceDiag(a, { resolvedPath: thePath, contentLen: content.length, textLen: 0 }) };
    const r = await synthesizeVoiceText({ text, voiceId: a.voiceId, modelId: a.modelId, apiKeyOverride: a.apiKeyOverride, speakFor: a.speakFor });
    if (r && r.ok) r.uuid = lastAssistantUuid(content);
    r.diag = buildVoiceDiag(a, { resolvedPath: thePath, contentLen: content.length, textLen: text.length });
    return r;
  } catch (err) {
    return { ok: false, error: String(err), diag: buildVoiceDiag(a, {}) };
  }
});

// Resolve a column's transcript path: prefer the given path when it exists,
// then try the path derived from the column's ACTUAL cwd (the Claude CLI keys
// its transcript dir by the cwd it ran in, which may be a project subdirectory
// whose sanitized key differs from the project root), then fall back to the
// project-key path. Returns null if none resolves to an existing file.
function resolveColumnTranscriptPath(a) {
  const { resolvedPath } = resolveTranscriptPath({
    claudeRoot: claudeRootFor(a.profileId),
    transcriptPath: a.transcriptPath,
    cwd: a.cwd,
    projectKey: a.projectKey,
    sessionId: a.sessionId,
    exists: fs.existsSync,
  });
  return resolvedPath;
}

// Build a self-diagnosing object attached to EVERY voice handler return so each
// Play press logs exactly which file was looked for and why it failed. All fs
// calls are guarded; `content`/`text` are optional (filled by handlers that read
// the transcript and extract speakable text).
function buildVoiceDiag(a, opts) {
  const o = opts || {};
  let resolvedPath = null, triedCwdPath = null, triedProjectPath = null;
  const claudeRoot = claudeRootFor(a.profileId);
  try {
    const r = resolveTranscriptPath({
      claudeRoot,
      transcriptPath: a.transcriptPath,
      cwd: a.cwd,
      projectKey: a.projectKey,
      sessionId: a.sessionId,
      exists: fs.existsSync,
    });
    resolvedPath = r.resolvedPath;
    triedCwdPath = r.triedCwdPath;
    triedProjectPath = r.triedProjectPath;
  } catch (e) {}
  // Caller may override the resolved path (e.g. it polled / already read it).
  const usedPath = (o.resolvedPath !== undefined) ? o.resolvedPath : resolvedPath;
  let resolvedExists = false, resolvedSize = -1;
  try {
    // Defense-in-depth: only stat a path that is contained under the projects
    // root, so this diag oracle can never report on an out-of-root file even if
    // an unsanitized path ever reached here.
    if (usedPath && isUnderProjectsRoot(claudeRoot, usedPath) && fs.existsSync(usedPath)) {
      resolvedExists = true;
      resolvedSize = fs.statSync(usedPath).size;
    }
  } catch (e) {}
  return {
    sessionId: a.sessionId || null,
    projectKey: a.projectKey || null,
    cwd: a.cwd || null,
    transcriptPathArg: a.transcriptPath || null,
    triedCwdPath: triedCwdPath || null,
    triedProjectPath: triedProjectPath || null,
    resolvedPath: usedPath || null,
    resolvedExists,
    resolvedSize,
    contentLen: typeof o.contentLen === 'number' ? o.contentLen : 0,
    textLen: typeof o.textLen === 'number' ? o.textLen : 0,
  };
}

// Read a transcript for voice: keep a generous tail but drop the partial leading
// line so the NEWEST (possibly large) JSONL record is never cut mid-parse.
async function readVoiceTranscript(p) {
  let content = await fs.promises.readFile(p, 'utf8');
  if (content.length > 1048576) {
    content = content.slice(-1048576);
    const nl = content.indexOf('\n');
    if (nl > 0) content = content.slice(nl + 1); // drop the partial first line
  }
  return content;
}

// Read a column's full Claude Code transcript for a Claude -> Codex handoff.
// Reuses the same path resolution as voice (transcriptPath -> cwd-keyed ->
// projectKey-keyed), but does NOT reuse fs:readFile — that handler is gated by
// assertInsideAllowedRoots, which does not (and must not) cover ~/.claude/projects.
// isUnderProjectsRoot is checked explicitly here too, in addition to inside
// resolveColumnTranscriptPath, as defense-in-depth against a future refactor of
// either path silently loosening it.
ipcMain.handle('handoff:readTranscript', async (event, args) => {
  const a = args || {};
  try {
    const thePath = resolveColumnTranscriptPath(a);
    if (!thePath || !isUnderProjectsRoot(claudeRootFor(a.profileId), thePath)) {
      return { ok: false, error: 'no_transcript' };
    }
    const content = await fs.promises.readFile(thePath, 'utf8');
    return { ok: true, content };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

// The text view (experimental, config.textView): one stretch of a column's transcript, reduced to
// questions, replies and which tools ran. Tool output stays here. Same path checks as the handoff.
//   {} the latest lines, { before } the ones ahead of an offset, { after } the ones written since
ipcMain.handle('textView:read', async (event, args) => {
  const a = args || {};
  try {
    if (!textSettings.get().textView) return { ok: false, error: 'off' };
    const codex = a.codexThreadId !== undefined;
    const root = codex ? path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions') : path.join(claudeRootFor(a.profileId), 'projects');
    const thePath = codex ? await codexTranscriptPath(root, a.codexThreadId) : resolveColumnTranscriptPath(a);
    if (!thePath || (!codex && !isUnderProjectsRoot(claudeRootFor(a.profileId), thePath))) return { ok: false, error: 'no_transcript' };
    if (!await isReallyInside(thePath, root)) return { ok: false, error: 'no_transcript' };
    const offset = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
    // A compressed chat is finished. If it's resumed, Codex writes a plain file again and this carries on from there.
    if (offset(a.after) !== null && thePath.endsWith('.zst')) return { ok: true, entries: [], start: a.after, end: a.after, mark: typeof a.mark === 'string' ? a.mark : '', reset: false };
    const r = offset(a.after) !== null
      ? await readSince(thePath, a.after, { withMark: true, mark: typeof a.mark === 'string' ? a.mark : '' })
      : await readTail(thePath, offset(a.before) !== null ? { before: a.before } : { withMark: true });
    return { ok: true, entries: (codex ? slimCodex : slimEntries)(r.content), start: r.start, end: r.end, mark: r.mark || '', reset: !!r.reset, clearedFrom: codex || r.start ? '' : clearedFrom(r.content) };
  } catch (err) {
    return { ok: false, error: String((err && err.code) || 'read_failed') };
  }
});

// Either of the text view's switches (lib/text-settings.js). Every window hears about it at once.
ipcMain.handle('textView:set', (event, change) => {
  const now = textSettings.set(change && change.key, !!(change && change.on));
  if (!now) return false;
  for (const win of [mainWindow, ...popoutWindows.values()]) {
    if (win && !win.isDestroyed()) win.webContents.send('textView:settings', now);
  }
  return true;
});

// A picture somebody named in the conversation, to show in the text view. It's read as it is now, and
// only if the file really is a picture on this computer.
ipcMain.handle('textView:picture', async (event, args) => {
  if (!textSettings.get().textView) return { ok: false, error: 'off' };
  const named = picturePath(args && args.path, args && typeof args.cwd === 'string' ? args.cwd : '');
  if (!named) return { ok: false, error: 'not_a_picture' };
  try {
    const file = await realLocalPath(named);
    if (!file) return { ok: false, error: 'not_a_picture' };
    const st = await fs.promises.stat(file);
    if (!st.isFile() || st.size > 20 * 1024 * 1024) return { ok: false, error: 'not_a_picture' };
    const bytes = await fs.promises.readFile(file);
    const type = pictureType(bytes);
    if (!type) return { ok: false, error: 'not_a_picture' };
    return { ok: true, src: 'data:image/' + (type === 'jpg' ? 'jpeg' : type) + ';base64,' + bytes.toString('base64') };
  } catch (err) {
    return { ok: false, error: String((err && err.code) || 'read_failed') };
  }
});

// A picture pasted into the text view's message box has no file for Claude to open, so it gets one.
// The renderer chooses neither the name nor the place, and only real pictures are written.
const TEXT_VIEW_IMAGES_DIR = path.join(CONFIG_DIR, 'text-view-images');
ipcMain.handle('textView:saveImage', async (event, bytes) => {
  const on = textSettings.get();
  if (!on.textView || !on.textViewTyping) return { ok: false, error: 'off' };
  const ext = bytes instanceof Uint8Array && bytes.length <= 20 * 1024 * 1024 ? pictureType(bytes) : null;
  if (!ext) return { ok: false, error: 'not_a_picture' };
  try {
    await fs.promises.mkdir(TEXT_VIEW_IMAGES_DIR, { recursive: true });
    if (!isPlainFolder(TEXT_VIEW_IMAGES_DIR)) return { ok: false, error: 'linked_folder' };
    const file = path.join(TEXT_VIEW_IMAGES_DIR, 'image-' + crypto.randomUUID() + '.' + ext);
    await fs.promises.writeFile(file, bytes, { flag: 'wx' });
    return { ok: true, path: file };
  } catch (err) {
    return { ok: false, error: String((err && err.code) || 'write_failed') };
  }
});

// The / commands the message box offers, for one folder and subscription. Asked for when somebody types a "/".
const COMMANDS_KEEP_MS = 2 * 60 * 1000;
const commandLists = new Map(); // folder and profile -> { at, list: Promise }
ipcMain.handle('textView:commands', async (event, { cwd, profileId } = {}) => {
  const on = textSettings.get();
  if (!on.textView || !on.textViewTyping) return null;
  try {
    const folder = assertInsideAllowedRoots(cwd);
    const profile = resolveProfileFor({ columnProfileId: profileId || PRIMARY_ID });
    const env = Object.assign({}, process.env, (profile && profile.env) || {});
    let trusted = false;
    try { trusted = isTrusted(folder, JSON.parse(await fs.promises.readFile(path.join(env.CLAUDE_CONFIG_DIR || os.homedir(), '.claude.json'), 'utf8'))); } catch { /* not known to be */ }
    const key = JSON.stringify([folder, profileId || '', trusted]);
    const kept = commandLists.get(key);
    if (kept && Date.now() - kept.at < COMMANDS_KEEP_MS) return await kept.list;
    const list = listCommands({
      trusted,
      start: (args) => spawn(getClaudePath(), args, { cwd: folder, windowsHide: true, stdio: 'pipe', env }),
      stop: (child) => {
        if (process.platform === 'win32' && child.pid) execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => { /* already gone */ });
        else child.kill();
      }
    });
    for (const [other, old] of commandLists) if (Date.now() - old.at >= COMMANDS_KEEP_MS) commandLists.delete(other);
    commandLists.set(key, { at: Date.now(), list });
    const got = await list;
    if (!got) commandLists.delete(key); // ask again next time
    return got;
  } catch {
    return null;
  }
});

// Claude reads a picture when the message is sent, so these are only kept as long as pasted ones.
function pruneTextViewImages() {
  if (!isPlainFolder(TEXT_VIEW_IMAGES_DIR)) return; // never tidy a folder that's really somewhere else
  let names;
  try { names = fs.readdirSync(TEXT_VIEW_IMAGES_DIR); } catch { return; }
  const cutoff = Date.now() - PASTED_KEEP_DAYS * 24 * 60 * 60 * 1000;
  for (const name of names) {
    if (!/^image-[0-9a-f-]{36}\.(png|jpg|gif|webp)$/.test(name)) continue;
    const file = path.join(TEXT_VIEW_IMAGES_DIR, name);
    try {
      const st = fs.lstatSync(file);
      if (st.isFile() && st.mtimeMs < cutoff) fs.unlinkSync(file);
    } catch { /* leave it */ }
  }
}

// Cheap peek: report the last assistant message uuid and whether there is any
// speakable text, without synthesizing. Lets the renderer record a baseline
// uuid before a turn starts so it can poll for a newer message afterwards.
ipcMain.handle('voice:peekColumn', async (event, args) => {
  const a = args || {};
  try {
    const thePath = resolveColumnTranscriptPath(a);
    if (!thePath) return { ok: false, diag: buildVoiceDiag(a, { resolvedPath: null }) };
    let content = await readVoiceTranscript(thePath);
    const text = extractSpeakableText(content, { maxChars: 600 });
    return {
      ok: true,
      uuid: lastAssistantUuid(content),
      hasText: !!text,
      diag: buildVoiceDiag(a, { resolvedPath: thePath, contentLen: content.length, textLen: text ? text.length : 0 }),
    };
  } catch (err) {
    return { ok: false, diag: buildVoiceDiag(a, {}) };
  }
});

// Poll the transcript until a NEWER assistant message than baselineUuid appears
// (auto-play fires at Stop before the just-finished message is flushed to the
// JSONL, causing a one-message lag), then synthesize it. Returns the spoken
// message's uuid so the renderer can avoid re-speaking it.
ipcMain.handle('voice:synthesizeFreshFromColumn', async (event, args) => {
  const a = args || {};
  try {
    const thePath = resolveColumnTranscriptPath(a);
    if (!thePath) return { ok: false, error: 'no_transcript', diag: buildVoiceDiag(a, { resolvedPath: null }) };
    let content = '';
    let uuid = null;
    let fresh = false;
    for (let i = 0; i < 30; i++) {
      try {
        content = await readVoiceTranscript(thePath);
        uuid = lastAssistantUuid(content);
        if (uuid && uuid !== a.baselineUuid) { fresh = true; break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!fresh) return { ok: false, error: 'no_fresh', diag: buildVoiceDiag(a, { resolvedPath: thePath, contentLen: content.length }) };
    const text = extractSpeakableText(content, { maxChars: a.maxChars || 600, readingMode: a.readingMode });
    if (!text) return { ok: false, error: 'no_text', diag: buildVoiceDiag(a, { resolvedPath: thePath, contentLen: content.length, textLen: 0 }) };
    const r = await synthesizeVoiceText({ text, voiceId: a.voiceId, modelId: a.modelId, apiKeyOverride: a.apiKeyOverride, speakFor: a.speakFor });
    if (r && r.ok) r.uuid = uuid;
    r.diag = buildVoiceDiag(a, { resolvedPath: thePath, contentLen: content.length, textLen: text.length });
    return r;
  } catch (err) {
    return { ok: false, error: String(err), diag: buildVoiceDiag(a, {}) };
  }
});

// Same poll-for-fresh logic as voice:synthesizeFreshFromColumn, but returns the
// sentence chunks instead of synthesizing — lets the renderer drive streaming
// playback and record which message it spoke.
ipcMain.handle('voice:extractColumnSentences', async (event, args) => {
  const a = args || {};
  try {
    if (!(readConfig().voice && readConfig().voice.enabled)) return { ok: false, error: 'voice_disabled', diag: buildVoiceDiag(a, {}) };
    const thePath = resolveColumnTranscriptPath(a);
    if (!thePath) return { ok: false, error: 'no_transcript', diag: buildVoiceDiag(a, { resolvedPath: null }) };
    let content = '';
    let uuid = null;
    let fresh = false;
    for (let i = 0; i < 30; i++) {
      try {
        content = await readVoiceTranscript(thePath);
        uuid = lastAssistantUuid(content);
        if (uuid && uuid !== a.baselineUuid) { fresh = true; break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!fresh) return { ok: false, error: 'no_fresh', diag: buildVoiceDiag(a, { resolvedPath: thePath, contentLen: content.length }) };
    const text = extractSpeakableText(content, { maxChars: a.maxChars || 600, readingMode: a.readingMode });
    if (!text) return { ok: false, error: 'no_text', diag: buildVoiceDiag(a, { resolvedPath: thePath, contentLen: content.length, textLen: 0 }) };
    const sentences = splitSentences(text);
    return { ok: true, sentences, uuid, diag: buildVoiceDiag(a, { resolvedPath: thePath, contentLen: content.length, textLen: text.length }) };
  } catch (err) {
    return { ok: false, error: String(err), diag: buildVoiceDiag(a, {}) };
  }
});

ipcMain.handle('voice:getPersonality', () => {
  try {
    const p = path.join(os.homedir(), '.claude', 'CLAUDE.md');
    if (!fs.existsSync(p)) {
      return { ok: true, personality: '' };
    }
    const content = fs.readFileSync(p, 'utf8');
    return { ok: true, personality: extractPersonalityBlock(content) };
  } catch (err) {
    return { ok: false, error: String(err), personality: '' };
  }
});

ipcMain.handle('voice:setPersonality', (event, personaArg) => {
  try {
    const persona = String(personaArg == null ? '' : personaArg);
    const dir = path.join(os.homedir(), '.claude');
    const p = path.join(dir, 'CLAUDE.md');
    const existing = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    const next = upsertPersonalityBlock(existing, persona);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = p + '.tmp';
    fs.writeFileSync(tmp, next, 'utf8');
    fs.renameSync(tmp, p);
    const mirror = mirrorToProfiles('CLAUDE.md');
    if (!mirror.ok) notifyMirrorFailed('CLAUDE.md', mirror.failed);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

// --- Automations IPC Handlers ---

ipcMain.handle('automations:getAll', () => {
  return readAutomations();
});

ipcMain.handle('automations:getForProject', (event, projectPath) => {
  const data = readAutomations();
  const normalized = projectPath.replace(/\\/g, '/');
  return data.automations.filter(a => a.projectPath.replace(/\\/g, '/') === normalized);
});

// --- claude.ai connectors (Granola, Wispr Flow, ...) ---
// Remote MCP servers attached to the user's claude.ai account. They are not in
// any settings file; the only way to enumerate them is `claude mcp list`, which
// health-checks every server (~40s). So the result is cached per profile
// (each subscription has its own account/connectors) and refreshed in the
// background. Cache shape: { byProfile: { [profileId]: { fetchedAt, connectors: [{name,url}] } },
// labels: { [profileId]: { [name]: what the user calls it } } }
const CONNECTOR_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const CONNECTOR_REFRESH_TIMEOUT_MS = 120000;
const CONNECTOR_AUTO_RETRY_MS = 5 * 60 * 1000;
const connectorRefreshes = new Map();     // profileId -> in-flight Promise
const connectorRefreshAttempts = new Map(); // profileId -> last start ms (throttles auto-refresh after failures)

function readConnectorCache() {
  const { data } = readJsonOrThrow(MCP_CONNECTORS_FILE); // the user's own labels can't be fetched again
  if (data && typeof data === 'object' && data.byProfile && typeof data.byProfile === 'object') return data;
  return { byProfile: {} };
}

function connectorUrlMap() {
  const out = {};
  let cache;
  try { cache = readConnectorCache(); } catch (e) { console.warn('[mcp] connector cache not readable:', e && e.message); return out; }
  for (const pid of Object.keys(cache.byProfile)) {
    const entry = cache.byProfile[pid];
    for (const c of ((entry && Array.isArray(entry.connectors)) ? entry.connectors : [])) {
      if (!c || !c.name || !c.url) continue;
      // Union across profiles: the same connector can live on several accounts
      // with different URLs, and any of them may be the one a spawn runs under.
      const urls = out[c.name] || (out[c.name] = []);
      if (urls.indexOf(c.url) === -1) urls.push(c.url);
    }
  }
  return out;
}

function refreshClaudeAiConnectors(profile) {
  const pid = (profile && profile.id) || PRIMARY_ID;
  if (connectorRefreshes.has(pid)) return connectorRefreshes.get(pid);
  connectorRefreshAttempts.set(pid, Date.now());
  const p = new Promise((resolve) => {
    let out = '';
    let settled = false;
    let timer = null;
    let child = null;
    const finish = (exitCode, error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      let connectors = [];
      try { connectors = parseMcpListOutput(out); } catch { connectors = []; }
      let fetchedAt = null;
      // Only a clean exit may write the cache: a zero-exit run with no connectors
      // is legitimate (API-key-only user), but a timed-out/failed run — even one
      // that parsed a partial list — must never overwrite a good cache.
      if (exitCode === 0) {
        try {
          fetchedAt = new Date().toISOString();
          const cache = readConnectorCache();
          cache.byProfile[pid] = { fetchedAt, connectors };
          ensureConfigDir();
          atomicWriteJson(MCP_CONNECTORS_FILE, cache);
          BrowserWindow.getAllWindows().forEach((w) => {
            try { w.webContents.send('mcp:connectorsUpdated', { profileId: pid }); } catch { /* ignore */ }
          });
        } catch (e) {
          fetchedAt = null;
          error = error || (e && e.message) || String(e);
        }
      }
      // names only: the renderer never receives connector URLs
      resolve({ names: connectors.map((c) => c.name), fetchedAt, error: error || null });
    };
    try {
      child = spawn(getClaudePath(), ['mcp', 'list'], {
        cwd: os.homedir(),
        env: Object.assign({}, process.env, (profile && profile.env) || {}),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (e) {
      finish(null, (e && e.message) || String(e));
      return;
    }
    child.stdout.on('data', (chunk) => { out += chunk.toString(); });
    child.stderr.on('data', () => { /* drained, not parsed */ });
    child.on('error', (e) => finish(null, (e && e.message) || String(e)));
    child.on('close', (code) => finish(code, code === 0 ? null : 'claude mcp list exited with code ' + code));
    timer = setTimeout(() => {
      // `claude mcp list` spawns stdio servers; on Windows child.kill() leaves them orphaned.
      try {
        if (process.platform === 'win32' && child.pid) {
          execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => { /* ignore errors */ });
        } else {
          child.kill();
        }
      } catch { /* already gone */ }
      finish(null, 'claude mcp list timed out');
    }, CONNECTOR_REFRESH_TIMEOUT_MS);
  }).then((r) => { connectorRefreshes.delete(pid); return r; });
  connectorRefreshes.set(pid, p);
  return p;
}

function profileForProjectPath(projectPath) {
  return resolveProfileFor({ projectProfileId: getProjectProfileIdByPath(projectPath) });
}

// A selected connector with no cached URL can't be allow-listed, so it silently
// won't load. Warn, and refresh in the background (unless one is in flight) so a
// cold cache self-heals for the next spawn.
function noteMissingConnectors(missing, profile) {
  if (!Array.isArray(missing) || missing.length === 0) return;
  console.warn('[mcp] selected claude.ai connectors have no cached URL and will not load this spawn:', missing.join(', '));
  const pid = (profile && profile.id) || PRIMARY_ID;
  // Same throttle as discoverMcpServers: a connector disconnected in claude.ai
  // stays missing after a clean refresh, so don't relaunch `claude mcp list` per spawn.
  const lastTry = connectorRefreshAttempts.get(pid) || 0;
  if (!connectorRefreshes.has(pid) && Date.now() - lastTry > CONNECTOR_AUTO_RETRY_MS) refreshClaudeAiConnectors(profile);
}

// List the MCP servers available to a project (merged user + project scope),
// for the automation editor's MCP-allowlist checkboxes. Also returns the
// project's saved default selection (if any) so the editor can pre-check it.
// claude.ai connectors (from the per-profile cache) are appended with
// scope 'claude.ai'; a stale/missing cache kicks off a background refresh.
ipcMain.handle('automations:discoverMcpServers', (event, projectPath) => {
  const discovered = discoverProjectMcpServers(projectPath);
  const servers = Object.keys(discovered).sort().map(name => ({ name, scope: discovered[name].scope }));
  let connectors = { fetchedAt: null, refreshing: false };
  try {
    const profile = profileForProjectPath(projectPath);
    const cache = readConnectorCache();
    const entry = cache.byProfile[profile.id];
    if (entry && Array.isArray(entry.connectors)) {
      const names = entry.connectors.filter((c) => c && c.name).map((c) => c.name);
      const labels = connectorLabels(names, (cache.labels || {})[profile.id]);
      names.forEach((name) => servers.push({ name, scope: 'claude.ai', label: labels[name] }));
    }
    const fetchedAt = entry && entry.fetchedAt ? entry.fetchedAt : null;
    const age = fetchedAt ? Date.now() - Date.parse(fetchedAt) : Infinity;
    const stale = !(age < CONNECTOR_CACHE_TTL_MS);
    const lastTry = connectorRefreshAttempts.get(profile.id) || 0;
    if (stale && !connectorRefreshes.has(profile.id) && Date.now() - lastTry > CONNECTOR_AUTO_RETRY_MS) {
      refreshClaudeAiConnectors(profile);
    }
    connectors = { fetchedAt, refreshing: connectorRefreshes.has(profile.id) };
  } catch (err) {
    console.warn('[mcp] connector discovery failed:', err && err.message);
  }
  const data = readAutomations();
  const norm = projectPath ? String(projectPath).replace(/\\/g, '/') : '';
  const projectDefault = (data.projectMcpDefaults && data.projectMcpDefaults[norm]) || null;
  return { servers, projectDefault, connectors };
});

// What the user calls a connector. Only the label on screen: its real name is still what's saved and matched.
// An empty label goes back to claude.ai's. Kept per subscription: the same name can be another account on another one.
ipcMain.handle('mcp:renameConnector', (event, projectPath, name, label) => {
  try {
    if (!isConnectorName(name) || name.length > 200) return { ok: false, error: 'invalid connector' };
    const cache = readConnectorCache();
    const pid = profileForProjectPath(projectPath).id;
    const all = cache.labels && typeof cache.labels === 'object' ? cache.labels : {};
    const labels = new Map(Object.entries(all[pid] || {}));
    const clean = cleanConnectorLabel(label);
    if (clean) labels.set(name, clean); else labels.delete(name);
    cache.labels = Object.assign({}, all, { [pid]: Object.fromEntries(labels) });
    ensureConfigDir();
    atomicWriteJson(MCP_CONNECTORS_FILE, cache);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

// Force a connector refresh for a project's profile and wait for it.
ipcMain.handle('mcp:refreshConnectors', (event, projectPath) => {
  return refreshClaudeAiConnectors(profileForProjectPath(projectPath));
});

// Persist a per-project default MCP allowlist (array of server names, or null to
// clear). Agents without their own mcpServers selection inherit this.
ipcMain.handle('automations:setProjectMcpDefault', (event, projectPath, serverNames) => {
  const data = readAutomations();
  if (!data.projectMcpDefaults || typeof data.projectMcpDefaults !== 'object') data.projectMcpDefaults = {};
  const norm = String(projectPath).replace(/\\/g, '/');
  if (Array.isArray(serverNames)) data.projectMcpDefaults[norm] = serverNames;
  else delete data.projectMcpDefaults[norm];
  writeAutomations(data);
  return data.projectMcpDefaults[norm] || null;
});

// Build a scoped MCP config file for an interactive column spawned under a
// project. Secrets (server defs) never leave main — the renderer only gets
// a file path. Returns { inherit: true } (no scoping needed) or
// { mcpConfigPath, strict }. Fails open on any error so a spawn is never
// blocked by MCP config materialization.
ipcMain.handle('mcp:buildProjectConfig', (event, projectPath) => {
  try {
    if (!projectPath) return { inherit: true };
    const data = readAutomations();
    const norm = String(projectPath).replace(/\\/g, '/');
    const projectDefault = (data.projectMcpDefaults && data.projectMcpDefaults[norm]) || null;
    const discovered = discoverProjectMcpServers(projectPath);
    const res = resolveProjectMcpSpawn(projectDefault, discovered);
    if (res.inherit) return { inherit: true, hasMcp: !!res.hasMcp };
    fs.mkdirSync(MCP_TMP_DIR, { recursive: true, mode: 0o700 });
    const file = path.join(MCP_TMP_DIR, `col_${process.pid}_${Date.now()}_${Math.floor(Math.random() * 1e6)}.json`);
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(res.config), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    // Selected claude.ai connectors can't ride in --mcp-config and are dropped by
    // --strict-mcp-config, so switch the renderer to allowlist mode (non-strict
    // + --settings allowedMcpServers) — only when one is actually selected.
    const allow = buildMcpAllowlist(projectDefault, discovered, connectorUrlMap());
    try {
      noteMissingConnectors(allow.missingConnectors, profileForProjectPath(projectPath));
    } catch (e) {
      console.warn('[mcp] noteMissingConnectors failed:', e && e.message);
    }
    if (allow.hasConnectors) {
      return { mcpConfigPath: file, strict: true, hasMcp: true, allowedMcpServers: allow.entries };
    }
    return { mcpConfigPath: file, strict: true, hasMcp: !!res.hasMcp };
  } catch (err) {
    console.warn('[mcp] buildProjectConfig failed, falling back to inherit-all:', err && err.message);
    return { inherit: true, hasMcp: false };
  }
});

ipcMain.handle('automations:create', (event, config) => {
  const data = readAutomations();
  const automationId = generateAutomationId();

  // First pass: generate real IDs and build a mapping from temp IDs
  const idMap = {};
  const agents = (config.agents || []).map((agentConfig, idx) => {
    const newId = generateAgentId();
    // Map temp_N references to the real ID
    idMap['temp_' + idx] = newId;
    if (agentConfig.id) idMap[agentConfig.id] = newId;
    return Object.assign({
      id: newId,
      runMode: 'independent',
      runAfter: [],
      runOnUpstreamFailure: false,
      passUpstreamContext: false,
      isolation: { enabled: false, clonePath: null },
      enabled: true,
      skipPermissions: false,
      firstStartOnly: false,
      sessionMode: 'headless',
      mcpServers: null,
      maxDurationMs: null,
      dbConnectionString: null,
      dbReadOnly: true,
      lastRunAt: null,
      lastRunStatus: null,
      lastError: null,
      lastSummary: null,
      lastAttentionItems: null,
      currentRunStartedAt: null
    }, agentConfig, { id: newId });
  });

  // Second pass: remap runAfter references from temp IDs to real IDs, and strip
  // any renderer-supplied isolation.clonePath (main-owned; set by setupAgentClone).
  agents.forEach(agent => {
    if (agent.runAfter && agent.runAfter.length > 0) {
      agent.runAfter = agent.runAfter.map(ref => idMap[ref] || ref);
    }
    agent.isolation = sanitiseIsolation(agent.isolation, null);
  });

  const automation = {
    id: automationId,
    name: config.name,
    projectPath: config.projectPath,
    agents: agents,
    enabled: true,
    createdAt: new Date().toISOString(),
    runWindow: config.runWindow || null,
    profileId: config.profileId || null,
    alertOnFindings: config.alertOnFindings !== false,
    shareResults: config.shareResults === true
  };

  data.automations.push(automation);
  writeAutomations(data);
  return automation;
});

// --- Automation isolation/clone safety (Codex audit Critical 2) ---
// clonePath is MAIN-owned: only setupAgentClone computes it (sanitised, under the
// agent-repos base). The renderer must never set it or it becomes an arbitrary
// rmSync target. sanitiseIsolation drops any renderer-supplied clonePath and keeps
// the existing main-set one; sanitiseManager does the same for a manager config.
function sanitiseIsolation(incoming, existing) {
  const inc = incoming && typeof incoming === 'object' ? incoming : {};
  return {
    enabled: !!inc.enabled,
    clonePath: (existing && typeof existing.clonePath === 'string') ? existing.clonePath : null
  };
}
function sanitiseManager(incoming, existing) {
  if (!incoming || typeof incoming !== 'object') return incoming;
  const out = Object.assign({}, incoming);
  if (out.isolation || (existing && existing.isolation)) {
    out.isolation = sanitiseIsolation(out.isolation, existing && existing.isolation);
  }
  return out;
}
// Recursive deletes are bounded to their base dir before running, so a clonePath/id
// persisted by an older exploit (or any future input gap) can't escape and delete
// arbitrary directories. clonePath must sit under the agent-repos base; run dirs
// under AUTOMATIONS_RUNS_DIR.
function safeRemoveClone(clonePath, baseDir) {
  if (!clonePath || typeof clonePath !== 'string') return;
  try { assertInsideParent(clonePath, baseDir || AGENTS_DIR_DEFAULT); }
  catch { console.error('[automations] refused clone delete outside base:', clonePath); return; }
  try { fs.rmSync(clonePath, { recursive: true, force: true }); } catch { /* ignore */ }
}
function safeRemoveRunDir(runDir) {
  try { assertInsideParent(runDir, AUTOMATIONS_RUNS_DIR); }
  catch { console.error('[automations] refused run-dir delete outside base:', runDir); return; }
  try { fs.rmSync(runDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

ipcMain.handle('automations:update', (event, automationId, updates) => {
  const data = readAutomations();
  const automation = data.automations.find(a => a.id === automationId);
  if (!automation) return null;
  const safeFields = ['name', 'enabled', 'runWindow', 'profileId', 'alertOnFindings', 'shareResults'];
  safeFields.forEach(field => {
    if (updates[field] !== undefined) automation[field] = updates[field];
  });
  // manager can carry an isolation.clonePath — sanitise it (main-owned clonePath).
  if (updates.manager !== undefined) automation.manager = sanitiseManager(updates.manager, automation.manager);
  writeAutomations(data);
  return automation;
});

ipcMain.handle('automations:updateAgent', (event, automationId, agentId, updates) => {
  const data = readAutomations();
  const automation = data.automations.find(a => a.id === automationId);
  if (!automation) return null;
  const agent = automation.agents.find(ag => ag.id === agentId);
  if (!agent) return null;
  const safeFields = ['name', 'prompt', 'schedule', 'runMode', 'runAfter', 'runOnUpstreamFailure',
    'passUpstreamContext', 'enabled', 'skipPermissions', 'firstStartOnly', 'dbConnectionString', 'dbReadOnly',
    'endpointId', 'endpointModel', 'sessionMode', 'mcpServers', 'maxDurationMs'];
  safeFields.forEach(field => {
    if (updates[field] !== undefined) agent[field] = updates[field];
  });
  // isolation carries clonePath (main-owned rmSync target) — sanitise, never take raw.
  if (updates.isolation !== undefined) agent.isolation = sanitiseIsolation(updates.isolation, agent.isolation);
  writeAutomations(data);
  return agent;
});

ipcMain.handle('automations:addAgent', (event, automationId, agentConfig) => {
  const data = readAutomations();
  const automation = data.automations.find(a => a.id === automationId);
  if (!automation) return null;
  const agent = Object.assign({
    id: generateAgentId(),
    runMode: 'independent',
    runAfter: [],
    runOnUpstreamFailure: false,
    passUpstreamContext: false,
    isolation: { enabled: false, clonePath: null },
    enabled: true,
    skipPermissions: false,
    firstStartOnly: false,
    sessionMode: 'headless',
    mcpServers: null,
    maxDurationMs: null,
    dbConnectionString: null,
    dbReadOnly: true,
    lastRunAt: null,
    lastRunStatus: null,
    lastError: null,
    lastSummary: null,
    lastAttentionItems: null,
    currentRunStartedAt: null
  }, agentConfig);
  // clonePath is MAIN-owned — never take it from the renderer (it became an
  // arbitrary rmSync target). The id is kept ONLY if it's a safe token: the edit
  // flow persists new agents with their `temp_`/`agent_` id and other agents'
  // runAfter links reference it, so we must preserve legit ids — but reject any id
  // carrying path separators / `..` that could traverse the run-history path.
  if (!(typeof agent.id === 'string' && /^[A-Za-z0-9_-]+$/.test(agent.id))) {
    agent.id = generateAgentId();
  }
  agent.isolation = sanitiseIsolation(agent.isolation, null);
  automation.agents.push(agent);
  writeAutomations(data);
  return agent;
});

ipcMain.handle('automations:removeAgent', (event, automationId, agentId) => {
  const data = readAutomations();
  const automation = data.automations.find(a => a.id === automationId);
  if (!automation) return null;
  const agent = automation.agents.find(ag => ag.id === agentId);
  if (!agent) return { removed: false };

  // Clean up clone directory if isolated (bounded to the agent-repos base)
  if (agent.isolation && agent.isolation.enabled) {
    safeRemoveClone(agent.isolation.clonePath, data.agentReposBaseDir);
  }

  // Clean up run history (bounded to the runs base)
  const runDir = path.join(AUTOMATIONS_RUNS_DIR, automationId, agentId);
  safeRemoveRunDir(runDir);

  // Remove references from other agents' runAfter arrays
  automation.agents.forEach(ag => {
    if (ag.runAfter) {
      ag.runAfter = ag.runAfter.filter(id => id !== agentId);
      if (ag.runAfter.length === 0 && ag.runMode === 'run_after') {
        ag.runMode = 'independent';
      }
    }
  });

  automation.agents = automation.agents.filter(ag => ag.id !== agentId);
  writeAutomations(data);
  return { removed: true };
});

ipcMain.handle('automations:delete', (event, automationId) => {
  const data = readAutomations();
  const automation = data.automations.find(a => a.id === automationId);
  if (automation) {
    automation.agents.forEach(agent => {
      if (agent.isolation && agent.isolation.enabled) {
        safeRemoveClone(agent.isolation.clonePath, data.agentReposBaseDir);
      }
    });
  }
  data.automations = data.automations.filter(a => a.id !== automationId);
  writeAutomations(data);
  const runDir = path.join(AUTOMATIONS_RUNS_DIR, automationId);
  safeRemoveRunDir(runDir);
  return true;
});

ipcMain.handle('automations:deleteAllForProject', (event, projectPath) => {
  const data = readAutomations();
  const normalized = projectPath.replace(/\\/g, '/');
  const toDelete = data.automations.filter(a => a.projectPath.replace(/\\/g, '/') === normalized);

  // Clean up clone directories and run history
  toDelete.forEach(automation => {
    automation.agents.forEach(agent => {
      if (agent.isolation && agent.isolation.enabled) {
        safeRemoveClone(agent.isolation.clonePath, data.agentReposBaseDir);
      }
    });
    if (automation.manager && automation.manager.isolation && automation.manager.isolation.enabled) {
      safeRemoveClone(automation.manager.isolation.clonePath, data.agentReposBaseDir);
    }
    const runDir = path.join(AUTOMATIONS_RUNS_DIR, automation.id);
    safeRemoveRunDir(runDir);
  });

  data.automations = data.automations.filter(a => a.projectPath.replace(/\\/g, '/') !== normalized);
  writeAutomations(data);
  return { deleted: toDelete.length };
});

ipcMain.handle('automations:toggle', (event, automationId) => {
  const data = readAutomations();
  const automation = data.automations.find(a => a.id === automationId);
  if (!automation) return null;
  automation.enabled = !automation.enabled;
  if (automation.enabled) {
    automation.agents.forEach(ag => { ag.lastError = null; });
  }
  writeAutomations(data);
  return automation;
});

ipcMain.handle('automations:toggleAgent', (event, automationId, agentId) => {
  const data = readAutomations();
  const automation = data.automations.find(a => a.id === automationId);
  if (!automation) return null;
  const agent = automation.agents.find(ag => ag.id === agentId);
  if (!agent) return null;
  agent.enabled = !agent.enabled;
  if (agent.enabled) agent.lastError = null;
  writeAutomations(data);
  return agent;
});

ipcMain.handle('automations:setAllEnabled', (event, projectPath, enabled) => {
  const data = readAutomations();
  const normalized = projectPath.replace(/\\/g, '/');
  let count = 0;
  data.automations.forEach(a => {
    if (a.projectPath.replace(/\\/g, '/') === normalized) {
      a.enabled = enabled;
      if (enabled) a.agents.forEach(ag => { ag.lastError = null; });
      count++;
    }
  });
  writeAutomations(data);
  return { count };
});

ipcMain.handle('automations:toggleGlobal', () => {
  const data = readAutomations();
  data.globalEnabled = !data.globalEnabled;
  writeAutomations(data);
  return data.globalEnabled;
});

// Pause only the automations effectively running on ONE subscription (the
// crossing profile from the 90% weekly-limit prompt) rather than every
// automation across every subscription. Resolves each automation's effective
// profile the same way runAgent does (automation.profileId ->
// project's assigned profile -> global default) so an automation that
// inherits the profile is paused too, not just one with it set explicitly.
ipcMain.handle('automations:pauseForProfile', (event, profileId) => {
  const data = readAutomations();
  const targetId = profileId || PRIMARY_ID;
  let pausedCount = 0;
  data.automations.forEach((automation) => {
    if (!automation.enabled) return;
    const resolved = resolveProfileFor({
      columnProfileId: automation.profileId,
      projectProfileId: getProjectProfileIdByPath(automation.projectPath)
    });
    if (resolved.id === targetId) {
      automation.enabled = false;
      pausedCount++;
    }
  });
  if (pausedCount) writeAutomations(data);
  return { ok: true, pausedCount };
});

ipcMain.handle('automations:getAgentHistory', (event, automationId, agentId, count) => {
  return getAgentHistory(automationId, agentId, count);
});

ipcMain.handle('automations:getAgentRunDetail', (event, automationId, agentId, startedAt) => {
  if (!isSafeRunSegment(automationId) || !isSafeRunSegment(agentId)) return null;
  const dir = path.join(AUTOMATIONS_RUNS_DIR, automationId, agentId);
  try {
    const filename = new Date(startedAt).toISOString().replace(/[:.]/g, '-') + '.json';
    const filePath = path.join(dir, filename);
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
    // Fallback: search by startedAt field
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
    for (const f of files) {
      const data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (data.startedAt === startedAt) return data;
    }
  } catch { /* ignore */ }
  return null;
});

ipcMain.handle('automations:getAgentLiveOutput', (event, automationId, agentId) => {
  const key = automationId + ':' + agentId;
  const liveChunks = agentLiveOutputBuffers.get(key);
  if (liveChunks) return liveChunks.join('');
  return null;
});

ipcMain.handle('automations:runAgentNow', async (event, automationId, agentId) => {
  try {
    await runAgent(automationId, agentId);
  } catch (err) {
    // Ensure currentRunStartedAt is cleared if runAgent threw unexpectedly
    try {
      const data = readAutomations();
      const auto = data.automations.find(a => a.id === automationId);
      if (auto) {
        const ag = auto.agents.find(a => a.id === agentId);
        if (ag && ag.currentRunStartedAt) {
          ag.currentRunStartedAt = null;
          ag.lastRunStatus = 'error';
          ag.lastError = err.message || 'Unexpected error starting agent';
          writeAutomations(data);
        }
      }
    } catch { /* avoid double-fault */ }
    const key = automationId + ':' + agentId;
    runningAgents.delete(key);
    if (mainWindow) mainWindow.webContents.send('automations:agent-completed', {
      automationId, agentId, status: 'error', error: err.message || 'Unexpected error starting agent'
    });
  }
  return true;
});

ipcMain.handle('automations:runAutomationNow', async (event, automationId) => {
  const data = readAutomations();
  const automation = data.automations.find(a => a.id === automationId);
  if (!automation) return false;
  // Run all independent agents — dependents will cascade
  const promises = [];
  automation.agents.forEach(agent => {
    if (agent.enabled && agent.runMode === 'independent') {
      promises.push(runAgent(automation.id, agent.id).catch(() => {}));
    }
  });
  await Promise.all(promises);
  return true;
});

// Sanitise a single path segment so it cannot escape its parent directory
// (no '..', no separators) and is safe on Windows (no reserved chars). Used
// where renderer-supplied automation/project metadata flows into a path.
function sanitiseDirSegment(name) {
  return String(name || '').replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^-+|-+$/g, '') || 'unnamed';
}

// Verify that a constructed path resolves to a location strictly inside the
// expected parent directory. Combined with sanitiseDirSegment, this catches
// any future regression where a segment leaks past the sanitiser.
function assertInsideParent(child, parent) {
  const p = path.resolve(parent);
  const c = path.resolve(child);
  const contains = (par, ch) => {
    if (ch === par) return false; // strictly inside — never the parent itself (would delete the base)
    const sep = par.endsWith(path.sep) ? '' : path.sep;
    return process.platform === 'win32'
      ? ch.toLowerCase().startsWith((par + sep).toLowerCase())
      : ch.startsWith(par + sep);
  };
  if (!contains(p, c)) throw new Error('refused: child path escapes parent');
  // If the child already exists (the deletion case), re-check against realpaths so
  // a symlinked component can't point a "contained" path outside the parent. Skip
  // when the child doesn't exist yet (e.g. a clone target being created) to avoid a
  // false negative when the home dir itself sits behind a symlink (macOS /Users).
  try {
    const rc = fs.realpathSync(c);
    const rp = fs.realpathSync(p);
    if (!contains(rp, rc)) throw new Error('refused: child path escapes parent (symlink)');
  } catch (e) {
    if (e && /escapes parent/.test(e.message)) throw e;
    /* child or parent not resolvable yet — the lexical check above stands */
  }
  return c;
}

function safeRemoveDir(dirPath) {
  // Use fs.rmSync on every platform (Node 16+ handles Windows locked files
  // and long paths via maxRetries/retryDelay). Previously this branched to
  // `cmd /c rmdir /s /q <dirPath>` on Windows; cmd re-parses its tail, so
  // metacharacters (& | ^ %) in dirPath could result in command injection
  // if the path ever flowed from renderer-controlled data.
  try {
    fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch { /* ignore — directory may be partially removed or locked */ }
}

ipcMain.handle('automations:setupAgentClone', async (event, automationId, agentId) => {
  const data = readAutomations();
  const automation = data.automations.find(a => a.id === automationId);
  if (!automation) return { error: 'Automation not found' };
  const agent = automation.agents.find(ag => ag.id === agentId);
  if (!agent) return { error: 'Agent not found' };
  if (!agent.isolation || !agent.isolation.enabled) return { error: 'Agent does not have isolation enabled' };

  // Determine clone path. Both segments are sanitised — `automation.projectPath`
  // can be persisted with `..` or odd characters and would otherwise let
  // safeRemoveDir delete arbitrary directories outside agentReposBaseDir.
  const baseDir = data.agentReposBaseDir || AGENTS_DIR_DEFAULT;
  const projectName = sanitiseDirSegment((automation.projectPath || '').split(/[/\\]/).pop());
  const agentDirName = sanitiseDirSegment(agent.name).toLowerCase();
  const clonePath = path.join(baseDir, projectName, agentDirName);
  try { assertInsideParent(clonePath, baseDir); }
  catch (err) { return { error: err.message }; }

  // Check if clone already exists with correct remote
  if (fs.existsSync(clonePath)) {
    try {
      const existingRemote = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: clonePath, encoding: 'utf8' }).trim();
      let sourceRemote = '';
      try {
        sourceRemote = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: automation.projectPath, encoding: 'utf8' }).trim();
      } catch { /* no remote */ }
      if (existingRemote === sourceRemote || existingRemote === automation.projectPath) {
        agent.isolation.clonePath = clonePath;
        writeAutomations(data);
        return { clonePath, status: 'reused' };
      }
      // Different remote — clean up and re-clone
      safeRemoveDir(clonePath);
    } catch {
      // Not a valid git repo — clean up and re-clone
      safeRemoveDir(clonePath);
    }
  }

  // Get remote URL from project
  let remoteUrl = '';
  try {
    remoteUrl = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: automation.projectPath, encoding: 'utf8' }).trim();
  } catch {
    remoteUrl = automation.projectPath;
    if (mainWindow) mainWindow.webContents.send('automations:clone-progress', {
      automationId, agentId, line: 'WARNING: No git remote configured. Cloning from local path.\n'
    });
  }

  // Ensure parent directory exists
  fs.mkdirSync(path.dirname(clonePath), { recursive: true });

  // Clone
  return new Promise((resolve) => {
    // Trailing `--` between flags and positional args defends against the
    // "remote URL begins with --upload-pack=..." class of git CVEs where a
    // repo's saved remote URL is parsed as a git option.
    const child = spawn('git', ['clone', '--', remoteUrl, clonePath], {
      stdio: ['ignore', 'pipe', 'pipe']
    });

    child.stdout.on('data', (chunk) => {
      if (mainWindow) mainWindow.webContents.send('automations:clone-progress', {
        automationId, agentId, line: chunk.toString()
      });
    });
    child.stderr.on('data', (chunk) => {
      if (mainWindow) mainWindow.webContents.send('automations:clone-progress', {
        automationId, agentId, line: chunk.toString()
      });
    });

    child.on('close', (exitCode) => {
      if (exitCode === 0) {
        const freshData = readAutomations();
        const freshAuto = freshData.automations.find(a => a.id === automationId);
        if (freshAuto) {
          const freshAgent = freshAuto.agents.find(ag => ag.id === agentId);
          if (freshAgent) {
            freshAgent.isolation.clonePath = clonePath;
            writeAutomations(freshData);
          }
        }
        resolve({ clonePath, status: 'cloned' });
      } else {
        resolve({ error: 'git clone failed with exit code ' + exitCode });
      }
    });

    child.on('error', (err) => {
      resolve({ error: 'git clone error: ' + err.message });
    });
  });
});

ipcMain.handle('automations:getCloneStatus', (event, automationId) => {
  const data = readAutomations();
  const automation = data.automations.find(a => a.id === automationId);
  if (!automation) return {};
  const status = {};
  automation.agents.forEach(agent => {
    if (agent.isolation && agent.isolation.enabled) {
      if (agent.isolation.clonePath && fs.existsSync(agent.isolation.clonePath)) {
        status[agent.id] = 'ready';
      } else if (agent.isolation.clonePath) {
        status[agent.id] = 'missing';
      } else {
        status[agent.id] = 'pending';
      }
    } else {
      status[agent.id] = 'not-isolated';
    }
  });
  return status;
});

ipcMain.handle('automations:export', (event, projectPath) => {
  const data = readAutomations();
  const normalized = projectPath.replace(/\\/g, '/');
  const automations = data.automations
    .filter(a => a.projectPath.replace(/\\/g, '/') === normalized)
    .map(a => {
      const exported = {
        name: a.name,
        agents: a.agents.map(ag => {
          // Convert runAfter IDs to agent names for portability
          const runAfterNames = (ag.runAfter || []).map(id => {
            const upstream = a.agents.find(other => other.id === id);
            return upstream ? upstream.name : id;
          });
          return {
            name: ag.name, prompt: ag.prompt, schedule: ag.schedule,
            runMode: ag.runMode, runAfter: runAfterNames, runOnUpstreamFailure: ag.runOnUpstreamFailure,
            passUpstreamContext: ag.passUpstreamContext || false,
            isolation: { enabled: ag.isolation ? ag.isolation.enabled : false },
            skipPermissions: ag.skipPermissions || false, firstStartOnly: ag.firstStartOnly || false,
            dbConnectionString: ag.dbConnectionString || null, dbReadOnly: ag.dbReadOnly !== false
          };
        })
      };
      if (a.manager && a.manager.enabled) {
        exported.manager = {
          enabled: true,
          prompt: a.manager.prompt || '',
          triggerOn: a.manager.triggerOn || 'failure',
          includeFullOutput: a.manager.includeFullOutput || false,
          skipPermissions: a.manager.skipPermissions || false,
          dbConnectionString: a.manager.dbConnectionString || null,
          dbReadOnly: a.manager.dbReadOnly !== false,
          isolation: { enabled: a.manager.isolation ? a.manager.isolation.enabled : false },
          maxRetries: a.manager.maxRetries || 1
        };
      }
      return exported;
    });
  if (automations.length === 0) return { cancelled: true };
  const result = dialog.showSaveDialogSync(mainWindow, {
    title: 'Export Automations',
    defaultPath: 'automations-export.json',
    filters: [{ name: 'JSON', extensions: ['json'] }]
  });
  if (!result) return { cancelled: true };
  const payload = { exportedAt: new Date().toISOString(), source: projectPath, automations };
  fs.writeFileSync(result, JSON.stringify(payload, null, 2), 'utf8');
  return { path: result, count: automations.length };
});

ipcMain.handle('automations:exportOne', (event, automationId) => {
  const data = readAutomations();
  const automation = data.automations.find(a => a.id === automationId);
  if (!automation) return { cancelled: true };
  const exported = {
    name: automation.name,
    agents: automation.agents.map(ag => {
      const runAfterNames = (ag.runAfter || []).map(id => {
        const upstream = automation.agents.find(other => other.id === id);
        return upstream ? upstream.name : id;
      });
      return {
        name: ag.name, prompt: ag.prompt, schedule: ag.schedule,
        runMode: ag.runMode, runAfter: runAfterNames, runOnUpstreamFailure: ag.runOnUpstreamFailure,
        passUpstreamContext: ag.passUpstreamContext || false,
        isolation: { enabled: ag.isolation ? ag.isolation.enabled : false },
        skipPermissions: ag.skipPermissions || false, firstStartOnly: ag.firstStartOnly || false,
        dbConnectionString: ag.dbConnectionString || null, dbReadOnly: ag.dbReadOnly !== false
      };
    })
  };
  if (automation.manager && automation.manager.enabled) {
    exported.manager = {
      enabled: true,
      prompt: automation.manager.prompt || '',
      triggerOn: automation.manager.triggerOn || 'failure',
      includeFullOutput: automation.manager.includeFullOutput || false,
      skipPermissions: automation.manager.skipPermissions || false,
      dbConnectionString: automation.manager.dbConnectionString || null,
      dbReadOnly: automation.manager.dbReadOnly !== false,
      isolation: { enabled: automation.manager.isolation ? automation.manager.isolation.enabled : false },
      maxRetries: automation.manager.maxRetries || 1
    };
  }
  const safeName = automation.name.replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
  const result = dialog.showSaveDialogSync(mainWindow, {
    title: 'Export Automation',
    defaultPath: 'automation-' + safeName + '.json',
    filters: [{ name: 'JSON', extensions: ['json'] }]
  });
  if (!result) return { cancelled: true };
  const payload = { exportedAt: new Date().toISOString(), automations: [exported] };
  fs.writeFileSync(result, JSON.stringify(payload, null, 2), 'utf8');
  return { path: result, count: 1 };
});

ipcMain.handle('automations:previewImport', (event) => {
  const result = dialog.showOpenDialogSync(mainWindow, {
    title: 'Select Automations File',
    filters: [{ name: 'JSON', extensions: ['json'] }],
    properties: ['openFile']
  });
  if (!result || result.length === 0) return { cancelled: true };
  try {
    const raw = JSON.parse(fs.readFileSync(result[0], 'utf8'));
    let automations = raw.automations || [];
    if (automations.length === 0 && raw.loops) {
      automations = raw.loops.map(l => ({ name: l.name, agents: [{ name: l.name }] }));
    }
    if (automations.length === 0 && raw.name && raw.agents) automations = [raw];
    if (automations.length === 0 && raw.name && raw.prompt) automations = [{ name: raw.name, agents: [{ name: raw.name }] }];
    if (automations.length === 0) return { error: 'No automations found in file' };

    const summary = automations.map(a => {
      const agentNames = (a.agents || []).map(ag => ag.name || 'unnamed');
      const hasManager = a.manager && a.manager.enabled;
      const isolatedCount = (a.agents || []).filter(ag => ag.isolation && ag.isolation.enabled).length;
      const managerIsolated = hasManager && a.manager.isolation && a.manager.isolation.enabled;
      return {
        name: a.name,
        agentCount: agentNames.length,
        agentNames: agentNames,
        hasManager: hasManager,
        isolatedCount: isolatedCount + (managerIsolated ? 1 : 0),
        hasChaining: (a.agents || []).some(ag => ag.runMode === 'run_after')
      };
    });

    const totalAgents = summary.reduce((s, a) => s + a.agentCount, 0);
    const totalManagers = summary.filter(a => a.hasManager).length;
    const totalIsolated = summary.reduce((s, a) => s + a.isolatedCount, 0);

    return {
      filePath: result[0],
      automationCount: automations.length,
      totalAgents: totalAgents,
      totalManagers: totalManagers,
      totalIsolated: totalIsolated,
      automations: summary
    };
  } catch (err) {
    return { error: 'Failed to parse file: ' + err.message };
  }
});

ipcMain.handle('automations:import', (event, projectPath, filePath) => {
  let result;
  if (filePath) {
    // Use provided file path (from preview flow)
    result = [filePath];
  } else {
    result = dialog.showOpenDialogSync(mainWindow, {
      title: 'Import Automations',
      filters: [{ name: 'JSON', extensions: ['json'] }],
      properties: ['openFile']
    });
  }
  if (!result || result.length === 0) return { cancelled: true };
  try {
    const raw = JSON.parse(fs.readFileSync(result[0], 'utf8'));

    // Support both old loops format and new automations format
    let automations = raw.automations || [];
    if (automations.length === 0 && raw.loops) {
      automations = raw.loops.map(l => ({
        name: l.name,
        agents: [{
          name: l.name, prompt: l.prompt, schedule: l.schedule,
          skipPermissions: l.skipPermissions || false, firstStartOnly: l.firstStartOnly || false,
          dbConnectionString: l.dbConnectionString || null, dbReadOnly: l.dbReadOnly !== false
        }]
      }));
    }
    if (automations.length === 0 && raw.name && raw.agents) {
      automations = [raw];
    }
    if (automations.length === 0 && raw.name && raw.prompt) {
      automations = [{
        name: raw.name,
        agents: [{
          name: raw.name, prompt: raw.prompt, schedule: raw.schedule,
          skipPermissions: raw.skipPermissions || false, firstStartOnly: raw.firstStartOnly || false,
          dbConnectionString: raw.dbConnectionString || null, dbReadOnly: raw.dbReadOnly !== false
        }]
      }];
    }
    if (automations.length === 0) return { error: 'No automations found in file' };

    const data = readAutomations();
    let count = 0;
    const importedIds = [];

    automations.forEach(imported => {
      const automationId = generateAutomationId();
      // First pass: generate IDs and build mapping
      const importIdMap = {};
      const agents = (imported.agents || []).map((ag, idx) => {
        const newId = generateAgentId();
        if (ag.id) importIdMap[ag.id] = newId;
        importIdMap['temp_' + idx] = newId;
        return Object.assign({
          id: newId,
          runMode: 'independent',
          runAfter: [],
          runOnUpstreamFailure: false,
          passUpstreamContext: false,
          isolation: { enabled: false, clonePath: null },
          enabled: true,
          skipPermissions: false,
          firstStartOnly: false,
          dbConnectionString: null,
          dbReadOnly: true,
          lastRunAt: null,
          lastRunStatus: null,
          lastError: null,
          lastSummary: null,
          lastAttentionItems: null,
          currentRunStartedAt: null
        }, ag, { id: newId, isolation: { enabled: ag.isolation ? ag.isolation.enabled : false, clonePath: null } });
      });
      // Build name-to-id map for name-based runAfter references
      const nameToIdMap = {};
      agents.forEach(ag => { nameToIdMap[ag.name] = ag.id; });

      // Second pass: remap runAfter references (supports both IDs and agent names)
      agents.forEach(agent => {
        if (agent.runAfter && agent.runAfter.length > 0) {
          agent.runAfter = agent.runAfter.map(ref => importIdMap[ref] || nameToIdMap[ref] || ref);
        }
      });

      // Import manager config if present
      let managerConfig = { enabled: false };
      if (imported.manager && imported.manager.enabled) {
        managerConfig = Object.assign({
          enabled: true,
          prompt: '',
          triggerOn: 'failure',
          includeFullOutput: false,
          skipPermissions: false,
          dbConnectionString: null,
          dbReadOnly: true,
          isolation: { enabled: false, clonePath: null },
          maxRetries: 1,
          lastRunAt: null,
          lastRunStatus: null,
          lastSummary: null,
          needsHuman: false,
          humanContext: null
        }, imported.manager, {
          isolation: { enabled: imported.manager.isolation ? imported.manager.isolation.enabled : false, clonePath: null }
        });
      }

      const hasIsolation = agents.some(ag => ag.isolation && ag.isolation.enabled) ||
        (managerConfig.enabled && managerConfig.isolation && managerConfig.isolation.enabled);

      data.automations.push({
        id: automationId,
        name: imported.name,
        projectPath: projectPath,
        agents: agents,
        manager: managerConfig,
        enabled: false,
        createdAt: new Date().toISOString()
      });
      importedIds.push({ id: automationId, name: imported.name, needsClone: hasIsolation });
      count++;
    });

    writeAutomations(data);
    return { count, importedIds };
  } catch (err) {
    return { error: 'Failed to import: ' + err.message };
  }
});

ipcMain.handle('automations:validateDependencies', (event, agents) => {
  if (hasCyclicDependencies(agents)) {
    return { valid: false, error: 'Circular dependency detected in agent run-after chain' };
  }
  return { valid: true };
});

ipcMain.handle('automations:getSettings', () => {
  const data = readAutomations();
  return {
    globalEnabled: data.globalEnabled !== undefined ? data.globalEnabled : true,
    agentReposBaseDir: data.agentReposBaseDir || AGENTS_DIR_DEFAULT,
    runWindow: data.runWindow || null
  };
});

ipcMain.handle('automations:updateSettings', (event, settings) => {
  const data = readAutomations();
  if (settings.agentReposBaseDir !== undefined) {
    data.agentReposBaseDir = settings.agentReposBaseDir;
  }
  if (settings.runWindow !== undefined) {
    // null clears the window; object replaces it
    data.runWindow = settings.runWindow;
  }
  writeAutomations(data);
  return true;
});

ipcMain.handle('automations:runManager', (event, automationId) => {
  managerRetryCounters.delete(automationId); // Reset retries for manual trigger
  runManager(automationId);
  return true;
});

ipcMain.handle('automations:dismissManager', (event, automationId) => {
  const data = readAutomations();
  const automation = data.automations.find(a => a.id === automationId);
  if (!automation || !automation.manager) return false;
  automation.manager.needsHuman = false;
  automation.manager.humanContext = null;
  writeAutomations(data);
  if (mainWindow) mainWindow.webContents.send('automations:manager-completed', {
    automationId, status: 'dismissed', needsHuman: false
  });
  return true;
});

ipcMain.handle('automations:getManagerStatus', (event, automationId) => {
  const data = readAutomations();
  const automation = data.automations.find(a => a.id === automationId);
  if (!automation || !automation.manager) return { enabled: false };
  return {
    enabled: automation.manager.enabled,
    lastRunStatus: automation.manager.lastRunStatus,
    lastSummary: automation.manager.lastSummary,
    needsHuman: automation.manager.needsHuman,
    humanContext: automation.manager.humanContext,
    running: runningManagers.has(automationId)
  };
});

ipcMain.handle('automations:getManagerHistory', (event, automationId, count) => {
  if (!isSafeRunSegment(automationId)) return [];
  const dir = path.join(AUTOMATIONS_RUNS_DIR, automationId, '_manager');
  try {
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort().reverse();
    const results = [];
    for (let i = 0; i < Math.min(count || 5, files.length); i++) {
      const data = JSON.parse(fs.readFileSync(path.join(dir, files[i]), 'utf8'));
      results.push({
        startedAt: data.startedAt,
        completedAt: data.completedAt,
        durationMs: data.durationMs,
        status: data.status,
        summary: data.summary,
        needsHuman: data.needsHuman,
        actions: data.actions,
        output: data.output
      });
    }
    return results;
  } catch {
    return [];
  }
});

ipcMain.handle('automations:getManagerLiveOutput', (event, automationId) => {
  const chunks = managerLiveOutputBuffers.get(automationId);
  if (chunks) return chunks.join('');
  return null;
});

ipcMain.handle('automations:setupManagerClone', async (event, automationId) => {
  const data = readAutomations();
  const automation = data.automations.find(a => a.id === automationId);
  if (!automation || !automation.manager) return { error: 'Automation or manager not found' };
  if (!automation.manager.isolation || !automation.manager.isolation.enabled) return { error: 'Manager isolation not enabled' };

  const baseDir = data.agentReposBaseDir || AGENTS_DIR_DEFAULT;
  const projectName = sanitiseDirSegment((automation.projectPath || '').split(/[/\\]/).pop());
  const automationDirName = sanitiseDirSegment(automation.name).toLowerCase();
  const clonePath = path.join(baseDir, projectName, '_manager-' + automationDirName);
  try { assertInsideParent(clonePath, baseDir); }
  catch (err) { return { error: err.message }; }

  if (fs.existsSync(clonePath)) {
    try {
      const existingRemote = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: clonePath, encoding: 'utf8' }).trim();
      let sourceRemote = '';
      try {
        sourceRemote = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: automation.projectPath, encoding: 'utf8' }).trim();
      } catch { /* no remote */ }
      if (existingRemote === sourceRemote || existingRemote === automation.projectPath) {
        const freshData = readAutomations();
        const freshAuto = freshData.automations.find(a => a.id === automationId);
        if (freshAuto && freshAuto.manager) {
          freshAuto.manager.isolation.clonePath = clonePath;
          writeAutomations(freshData);
        }
        return { clonePath, status: 'reused' };
      }
      // Different remote — clean up and re-clone
      safeRemoveDir(clonePath);
    } catch {
      // Not a valid git repo — clean up and re-clone
      safeRemoveDir(clonePath);
    }
  }

  let remoteUrl = '';
  try {
    remoteUrl = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: automation.projectPath, encoding: 'utf8' }).trim();
  } catch {
    remoteUrl = automation.projectPath;
  }

  fs.mkdirSync(path.dirname(clonePath), { recursive: true });

  return new Promise((resolve) => {
    const child = spawn('git', ['clone', '--', remoteUrl, clonePath], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (chunk) => {
      if (mainWindow) mainWindow.webContents.send('automations:clone-progress', { automationId, agentId: '_manager', line: chunk.toString() });
    });
    child.stderr.on('data', (chunk) => {
      if (mainWindow) mainWindow.webContents.send('automations:clone-progress', { automationId, agentId: '_manager', line: chunk.toString() });
    });
    child.on('close', (exitCode) => {
      if (exitCode === 0) {
        const freshData = readAutomations();
        const freshAuto = freshData.automations.find(a => a.id === automationId);
        if (freshAuto && freshAuto.manager) {
          freshAuto.manager.isolation.clonePath = clonePath;
          writeAutomations(freshData);
        }
        resolve({ clonePath, status: 'cloned' });
      } else {
        resolve({ error: 'git clone failed with exit code ' + exitCode });
      }
    });
    child.on('error', (err) => { resolve({ error: 'git clone error: ' + err.message }); });
  });
});

ipcMain.handle('headless:run', (_event, projectPath, prompt) => {
  try {
    const { runId, entry } = runHeadless(projectPath, prompt);
    return { runId, entry };
  } catch (err) {
    return { error: err.message };
  }
});

ipcMain.handle('headless:list', (_event, projectPath) => {
  if (!projectPath) return { runs: [] };
  return readHeadlessIndex(projectPath);
});

ipcMain.handle('headless:get', (_event, projectPath, runId) => {
  const index = readHeadlessIndex(projectPath);
  const entry = index.runs.find(r => r.runId === runId);
  if (!entry) return { error: 'Not found' };
  let output = '';
  try { output = fs.readFileSync(headlessOutputPath(projectPath, runId), 'utf8'); } catch { /* absent */ }
  return { entry, output };
});

ipcMain.handle('headless:cancel', (_event, runId) => {
  return { cancelled: cancelHeadless(runId) };
});

ipcMain.handle('headless:delete', (_event, projectPath, runId) => {
  return { deleted: deleteHeadless(projectPath, runId) };
});

ipcMain.handle('snippets:list', () => readSnippets().snippets || []);

ipcMain.handle('snippets:save', (_event, snippet) => {
  if (!snippet || typeof snippet !== 'object') return null;
  const data = readSnippets();
  if (!Array.isArray(data.snippets)) data.snippets = [];
  if (snippet.id) {
    const i = data.snippets.findIndex(s => s.id === snippet.id);
    if (i >= 0) data.snippets[i] = snippet; else data.snippets.push(snippet);
  } else {
    snippet.id = 'snip_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    data.snippets.push(snippet);
  }
  writeSnippets(data);
  return snippet;
});

ipcMain.handle('snippets:delete', (_event, id) => {
  if (!id) return false;
  const data = readSnippets();
  data.snippets = (data.snippets || []).filter(s => s.id !== id);
  writeSnippets(data);
  return true;
});

// --- Automations Scheduler & Execution ---

const agentLiveOutputBuffers = new Map(); // 'automationId:agentId' -> string[] chunks
const runningAgents = new Map(); // 'automationId:agentId' -> child process
const agentQueue = []; // {automationId, agentId} objects waiting for a slot
const runningManagers = new Map(); // automationId -> child process
const managerRetryCounters = new Map(); // automationId -> number of retries this cycle
const managerLiveOutputBuffers = new Map(); // automationId -> string[] chunks

// AGENT_PROMPT_SUFFIX — appended to every automation agent's prompt. Documents
// the reporting contract for lib/findings-store.js's `attentionItems`:
// - `key` (optional): a stable slug so a recurring condition (e.g.
//   "cert-expiry-api.example.com") collapses into one finding instead of a
//   fresh row every run.
// - `decision` (optional): { prompt, options: [{id, label, hint?}], freeText? }
//   — turns an attentionItem into a question the user can answer from the
//   inbox/sticky window instead of just acknowledging. `key` is REQUIRED
//   whenever `decision` is present (findings-store.js drops a keyless
//   decision rather than risk orphaning the answer on a reworded summary).
//   `recommended` (optional) is the id of the option the agent would pick; the
//   user can accept all of those at once, so the prompt keeps it to safe ones.
// - `recommendations` (optional, beside attentionItems): { key: optionId } for
//   questions from earlier runs, listed by buildOpenQuestionsBlock.
// - Resolutions from a *previous* run are injected above this suffix (see
//   lib/findings-resolution-injection.js, called from runAgent) as:
//     --- RESOLUTIONS SINCE YOUR LAST RUN ---
//     key: choiceId — "free text answer"
//     --- END RESOLUTIONS ---
//   Only present when this automation has resolved decisions to report.
const AGENT_PROMPT_SUFFIX = '\n\nEnd your response with a JSON block wrapped in :::loop-result markers like this:\n:::loop-result\n{"summary": "Brief one-line summary", "attentionItems": [{"summary": "Short description", "detail": "Full context", "key": "optional-stable-slug", "decision": {"prompt": "How should I handle this?", "options": [{"id": "chase", "label": "Chase them", "hint": "optional detail"}], "freeText": true}}]}\n:::loop-result\nIf there are no issues, use an empty attentionItems array. Include "key" on an attentionItem when the same underlying condition may recur across runs (e.g. "cert-expiry-api.example.com"), so it tracks as one finding instead of duplicates. Add "decision" (optional) when you want the user to choose between options rather than just acknowledge — "key" is REQUIRED whenever "decision" is present. In a decision, set "recommended" to the id of the option you would choose, so the user can accept your recommendations together. Leave "recommended" out when you are unsure, or when that option would spend money, send or publish anything, permanently delete anything, change security or access, or be hard to undo. If a "--- RESOLUTIONS SINCE YOUR LAST RUN ---" block appears above, it lists answers the user already gave to decisions you asked in a previous run.';

const MANAGER_PROMPT_TEMPLATE = `You are the Automation Manager for "{name}".

A pipeline run has just completed. Your job is to:
1. Review all agent results below
2. Identify any failures or issues
3. Investigate root causes using the codebase and database
4. Take corrective action if possible (re-running agents, etc.)
5. Escalate to the human ONLY if you cannot resolve the issue

{pipelineReport}

RULES:
- If an agent failed due to a transient error (timeout, network issue), re-run it
- If an agent failed due to a code or data issue, investigate the root cause
- Do NOT re-run an agent more than {maxRetries} time(s) — you have used {retriesUsed} retries so far
- If you cannot resolve the issue, set needsHuman to true and provide clear context for the human
- Always explain what you found and what you did

{customPrompt}

End your response with a JSON block wrapped in :::manager-result markers like this:
:::manager-result
{"summary": "Brief description", "attentionItems": [{"summary": "...", "detail": "..."}], "actions": [{"type": "rerun_agent", "agentId": "agent_id_here"} or {"type": "rerun_all"} or {"type": "report"}], "needsHuman": false, "humanContext": "Only if needsHuman is true"}
:::manager-result`;

// --- Headless Persistence ---

const HEADLESS_INDEX_CAP = 100;
const { deriveHeadlessTitle, evictOldHeadlessRuns } = require('./lib/headless-helpers');

function headlessDir(projectPath) {
  return path.join(projectPath, '.claudes', 'headless-runs');
}

function headlessIndexPath(projectPath) {
  return path.join(projectPath, '.claudes', 'headless-runs.json');
}

function ensureHeadlessDirs(projectPath) {
  fs.mkdirSync(headlessDir(projectPath), { recursive: true });
}

function readHeadlessIndex(projectPath) {
  try {
    const raw = fs.readFileSync(headlessIndexPath(projectPath), 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed.runs)) return parsed;
    return { runs: [] };
  } catch {
    return { runs: [] };
  }
}

function writeHeadlessIndex(projectPath, index) {
  ensureHeadlessDirs(projectPath);
  fs.writeFileSync(headlessIndexPath(projectPath), JSON.stringify(index, null, 2), 'utf8');
}

function headlessOutputPath(projectPath, runId) {
  return path.join(headlessDir(projectPath), runId + '.txt');
}

function deleteHeadlessOutputFile(projectPath, runId) {
  try { fs.unlinkSync(headlessOutputPath(projectPath, runId)); } catch { /* ignore */ }
}

function applyHeadlessEviction(projectPath, index) {
  const { kept, evicted } = evictOldHeadlessRuns(index.runs, HEADLESS_INDEX_CAP);
  if (evicted.length === 0) return index;
  for (const entry of evicted) deleteHeadlessOutputFile(projectPath, entry.runId);
  return { ...index, runs: kept };
}

function reconcileInterruptedHeadlessRuns() {
  try {
    const cfg = readConfig();
    if (!Array.isArray(cfg.projects)) return;
    for (const project of cfg.projects) {
      if (!project || !project.path) continue;
      if (!fs.existsSync(headlessIndexPath(project.path))) continue;
      const index = readHeadlessIndex(project.path);
      let changed = false;
      for (const entry of index.runs) {
        if (entry.status === 'running') {
          entry.status = 'interrupted';
          entry.completedAt = new Date().toISOString();
          if (entry.startedAt) {
            entry.durationMs = new Date(entry.completedAt).getTime() - new Date(entry.startedAt).getTime();
          }
          changed = true;
        }
      }
      if (changed) {
        try { writeHeadlessIndex(project.path, index); }
        catch (err) { console.error('headless reconcile write failed:', err); }
      }
    }
  } catch (err) {
    console.error('reconcileInterruptedHeadlessRuns failed:', err);
  }
}

function findClaudePath() {
  const lookup = process.platform === 'win32' ? 'where' : 'which';
  try {
    const result = execFileSync(lookup, ['claude'], { encoding: 'utf8' });
    return result.trim().split(/\r?\n/)[0];
  } catch {
    return 'claude';
  }
}

let claudePath = null;

function getClaudePath() {
  if (!claudePath) claudePath = findClaudePath();
  return claudePath;
}

// Detect whether the `codex` CLI is on PATH. Cached for the session (the result
// won't change while the app runs). Mirrors findClaudePath(); a missing binary
// simply means the "Spawn Codex" affordance is never offered.
let codexAvailable = null;
let codexCommand = null;
function hasCodex() {
  if (codexAvailable !== null) return codexAvailable;
  try {
    const out = execFileSync(codexLookupCommand(process.platform), ['codex'], { encoding: 'utf8' });
    codexAvailable = !!parseWhichOutput(out);
  } catch {
    codexAvailable = false;
  }
  return codexAvailable;
}

ipcMain.handle('config:hasCodex', () => hasCodex());

function getCodexCommand() {
  if (codexCommand) return codexCommand;
  const out = execFileSync(codexLookupCommand(process.platform), ['codex'], { encoding: 'utf8' });
  const found = out.trim().split(/\r?\n/).filter(Boolean);
  if (!found.length) throw new Error('Codex CLI not found');
  // `where codex` commonly returns a POSIX shim first and codex.cmd second.
  // Node can spawn the latter reliably through the Windows shell.
  codexCommand = process.platform === 'win32'
    ? (found.find((value) => /\.(cmd|exe)$/i.test(value)) || found[0])
    : found[0];
  return codexCommand;
}

function publishCodexThreadState(state) {
  if (!state) return;
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('codex:threadState', state);
  }
}

function publishCodexThreadClaimed(claim) {
  if (!claim || typeof claim.claimId !== 'string' || !/^[0-9a-f]{32}$/.test(claim.claimId)) return;
  if (!isCodexThreadId(claim.threadId)) return;
  const sanitized = { claimId: claim.claimId, threadId: claim.threadId };
  if (claim.unsure === true) sanitized.unsure = true;
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('codex:threadClaimed', sanitized);
  }
}

function publishCodexClaimExpired(claim) {
  if (!claim || typeof claim.claimId !== 'string' || !/^[0-9a-f]{32}$/.test(claim.claimId)) return;
  if (claim.reason !== 'timeout' && claim.reason !== 'unavailable') return;
  const sanitized = { claimId: claim.claimId, reason: claim.reason };
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('codex:claimExpired', sanitized);
  }
}

async function startCodexAppServer() {
  if (!hasCodex()) return false;
  let service = null;
  try {
    service = new CodexAppServerService({
      command: getCodexCommand(),
      token: CODEX_BRIDGE_TOKEN,
      version: app.getVersion(),
      platform: process.platform,
      spawnProcess: spawn,
      createSocket: (url, options) => new WebSocket(url, options),
      onState: publishCodexThreadState,
      onThreadClaimed: publishCodexThreadClaimed,
      onClaimExpired: publishCodexClaimExpired,
      onUnavailable: () => {
        if (codexAppServer === service) {
          codexAppServer = null;
          codexBridgeRemoteUrl = '';
          diagLog('[codex-bridge] app-server exited; retry on next request');
          if (!isQuitting) {
            for (const win of BrowserWindow.getAllWindows()) {
              if (!win.isDestroyed()) win.webContents.send('codex:bridgeLost');
            }
          }
        }
      }
    });
    codexStartingService = service;
    await service.ensureStarted();
    if (isQuitting || service.unavailable) {
      service.stop();
      codexStartingService = null;
      return false;
    }
    codexAppServer = service;
    codexStartingService = null;
    codexBridgeRemoteUrl = service.remoteUrl;
    await configurePtyCodexBridge();
    return !isQuitting && codexAppServer === service;
  } catch (err) {
    if (service) service.stop();
    if (codexStartingService === service) codexStartingService = null;
    codexAppServer = null;
    codexBridgeRemoteUrl = '';
    diagLog('[codex-bridge] unavailable; retry on next request:', err && err.message);
    return false;
  }
}

function ensureCodexAppServer() {
  if (isQuitting) return Promise.resolve(null);
  // The service exists before the PTY has acknowledged its bridge credentials.
  if (codexBridgeStartPromise) return codexBridgeStartPromise;
  if (codexAppServer) return Promise.resolve(codexAppServer);
  codexBridgeStartPromise = startCodexAppServer()
    .then((ok) => ok ? codexAppServer : null)
    .finally(() => { codexBridgeStartPromise = null; });
  return codexBridgeStartPromise;
}

ipcMain.handle('codex:getCatalog', async () => {
  const service = await ensureCodexAppServer();
  if (!service) return { ok: false, error: 'Codex bridge unavailable' };
  try {
    return { ok: true, models: await service.getCatalog() };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
});

ipcMain.handle('codex:prepareThread', async (event, opts) => {
  const service = await ensureCodexAppServer();
  if (!service) return { ok: false, error: 'Codex bridge unavailable' };
  try {
    const safeCwd = assertInsideAllowedRoots(opts && opts.cwd);
    const prepared = await service.prepareThread({
      cwd: safeCwd,
      threadId: opts && opts.threadId,
      mustExist: !!(opts && opts.mustExist)
    });
    const identity = prepared.mode === 'fresh'
      ? { claimId: prepared.claimId }
      : prepared.mode === 'resume'
        ? { threadId: prepared.threadId }
        : null;
    if (!identity) throw new Error('invalid Codex thread preparation mode');
    const binding = {
      mode: prepared.mode,
      ...identity,
      cwd: safeCwd,
      remoteUrl: prepared.remoteUrl
    };
    const issued = codexSpawnTicketStore.issue(binding, process.platform);
    try {
      await sendPtyControl({
        type: 'codex-spawn-authorize',
        ticket: issued.ticket,
        ...binding,
        expiresAt: issued.expiresAt
      });
    } finally {
      codexSpawnTicketStore.discard(issued.ticket);
    }
    if (codexAppServer !== service || !service.isPreparationActive(prepared)) {
      throw new Error('Codex bridge became unavailable before terminal attach');
    }
    diagLog('[codex-bridge] prepared', prepared.mode, 'terminal attach');
    return { ok: true, ...prepared, cwd: safeCwd, spawnTicket: issued.ticket };
  } catch (err) {
    diagLog('[codex-bridge] prepare failed:', err && err.message);
    return { ok: false, error: String(err && err.message || err) };
  }
});

ipcMain.handle('codex:releaseClaim', (event, claimId) => { if (codexAppServer) codexAppServer.releaseFreshClaim(claimId); });

// A message typed in the text view, for the Codex conversation that column is on.
// `command` is a "/" command's name, with `text` the words after it. `use` is a model picked for this message on.
ipcMain.handle('codex:sendMessage', async (event, { threadId, text, paths, command, cwd, use } = {}) => {
  const on = textSettings.get();
  if (!on.textView || !on.textViewTyping) return { ok: false, why: 'off' };
  if (!codexAppServer) return { ok: false, why: 'offline' };
  if (typeof text !== 'string') return { ok: false, why: 'refused' };
  const files = Array.isArray(paths) ? paths : [];
  const picked = use && [use.model, use.effort].every((v) => /^[\w.-]{1,120}$/.test(v)) ? use : null;
  let input;
  try {
    if (!command) input = codexInput(text, files);
    else if (command === 'compact' || command === 'review') {
      if (files.length) return { ok: false, why: 'no_files' };
      const words = String(text || '').trim();
      if (command === 'compact' && words) return { ok: false, why: 'no_words' };
      return await codexAppServer.runCommand(threadId, command, words && codexInput(words, [], true)[0].text);
    } else {
      const skill = ((await codexAppServer.listCommands(assertInsideAllowedRoots(cwd))) || []).find((c) => c.name === command && c.path);
      if (!skill) return { ok: false, why: 'unlisted' };
      input = codexInput(('$' + command + ' ' + text).trim(), files).concat({ type: 'skill', name: skill.name, path: skill.path });
    }
  } catch (err) { return { ok: false, why: err.message }; }
  return codexAppServer.sendMessage(threadId, input, picked);
});

ipcMain.handle('codex:listThreads', async (event, cwd) => {
  if (!codexAppServer || !textSettings.get().textViewTyping) return [];
  try { return await codexAppServer.listThreads(assertInsideAllowedRoots(cwd)); } catch { return []; }
});

ipcMain.handle('codex:listCommands', async (event, cwd) => {
  const on = textSettings.get();
  if (!on.textView || !on.textViewTyping || !codexAppServer) return null;
  try { return await codexAppServer.listCommands(assertInsideAllowedRoots(cwd)); } catch { return null; }
});

ipcMain.handle('codex:getThreadState', (event, threadId) => {
  return codexAppServer ? codexAppServer.getThreadState(threadId) : null;
});

// --- Findings inbox --------------------------------------------------------
// Read/ack surface over the durable findings store (see readFindings/
// writeFindings + finalizeAgentRun's write hook). main never spawns a column
// from here — findings:openConversation only returns the lookup info the
// renderer needs so IT drives the spawn, same division as everywhere else in
// this file. `id` is always used as an opaque lookup key, never a path.

ipcMain.handle('findings:list', (event, opts) => {
  try {
    const store = readFindings();
    const unacknowledgedOnly = !!(opts && opts.unacknowledgedOnly);
    const openOnly = !!(opts && opts.openOnly);
    const automationId = opts && typeof opts.automationId === 'string' ? opts.automationId : undefined;
    return { ok: true, findings: FindingsStore.listFindings(store, { unacknowledgedOnly, openOnly, automationId }) };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

// Counts only ({ [automationId]: openCount }) so the sidebar badges don't ship
// the whole store over IPC on every refresh. Takes no renderer input.
ipcMain.handle('findings:openCounts', () => {
  try {
    const store = readFindings();
    // readFindings guarantees an array, and counting needs no ordering.
    return { ok: true, counts: AutomationSidebarView.openItemCounts(store.findings) };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

ipcMain.handle('findings:acknowledge',(event, id) => {
  try {
    if (typeof id !== 'string' || !id) return { ok: false, error: 'invalid id' };
    const store = readFindings();
    const updated = FindingsStore.acknowledgeFinding(store, id, new Date().toISOString());
    writeFindings(updated);
    // Reconcile both surfaces — without this, acknowledging in the inbox
    // never clears the row on the always-on-top sticky (it only refreshes on
    // a findings:updated push), and the reverse leaves the tab badge stale.
    broadcastFindingsUpdated(updated);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

// `asked` is the finding as it was on the card: an answer to one that has been replaced or answered since is refused.
ipcMain.handle('findings:resolve', (event, { id, choiceId, text, asked } = {}) => {
  try {
    if (typeof id !== 'string' || !id) return { ok: false, error: 'invalid id' };
    const store = readFindings();
    if (!FindingsStore.canAnswer(store, id, { choiceId, text }, asked)) return { ok: false, changed: true };
    const updated = FindingsStore.resolveFinding(store, id, { choiceId, text }, new Date().toISOString());
    writeFindings(updated);
    // Same reconciliation as findings:acknowledge — an answer given in one
    // surface (inbox or sticky) must clear/update the question in the other.
    broadcastFindingsUpdated(updated);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

// Accept many recommendations at once: [{ id, choiceId, seenAt }] exactly as the user was shown them. Any that has been
// answered, changed or reported again since is left alone (see FindingsStore.resolveRecommended).
ipcMain.handle('findings:resolveRecommended', (event, answers) => {
  try {
    if (!Array.isArray(answers) || answers.length > 20000) return { ok: false, error: 'invalid answers' };
    const { store: updated, ids } = FindingsStore.resolveRecommended(readFindings(), answers, new Date().toISOString());
    if (ids.length) {
      writeFindings(updated);
      broadcastFindingsUpdated(updated);
    }
    return { ok: true, answered: ids.length };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

// Clear many at once: [{ id, seenAt }] exactly as the user was shown them (see FindingsStore.clearFindings).
ipcMain.handle('findings:clear', (event, shown) => {
  try {
    if (!Array.isArray(shown) || shown.length > 20000) return { ok: false, error: 'invalid list' };
    const { store: updated, ids } = FindingsStore.clearFindings(readFindings(), shown, new Date().toISOString());
    if (ids.length) {
      writeFindings(updated);
      broadcastFindingsUpdated(updated);
    }
    return { ok: true, cleared: ids.length };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

ipcMain.handle('findings:acknowledgeAll', (event, filter) => {
  try {
    const safeFilter = (filter && typeof filter === 'object' && typeof filter.automationId === 'string')
      ? { automationId: filter.automationId }
      : null;
    const store = readFindings();
    const updated = FindingsStore.acknowledgeAll(store, safeFilter, new Date().toISOString());
    writeFindings(updated);
    broadcastFindingsUpdated(updated);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

ipcMain.handle('findings:openConversation', (event, id) => {
  try {
    if (typeof id !== 'string' || !id) return { ok: false, error: 'invalid id' };
    const store = readFindings();
    const finding = FindingsStore.listFindings(store, {}).find(f => f.id === id);
    if (!finding) return { ok: false, error: 'finding not found' };
    return {
      ok: true,
      sessionId: finding.sessionId || null,
      cwd: finding.cwd || null,
      profileId: finding.profileId || null,
      agentName: finding.agentName || null
    };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

// findings-sticky.html/js — the always-on-top sticky note over the same
// findings store. Its own window lifecycle lives with the other
// window-creation functions above (createFindingsStickyWindow); these three
// handlers are the surface findings-sticky.js drives it through.
function findingsProgram() {
  try { return findingsApp(JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, 'findings-app.json'), 'utf8')), Date.now()); } catch { return null; }
}
async function openFindingsElsewhere() {
  if (textSettings.get().findingsHere || !findingsProgram()) return false;
  const file = path.join(CONFIG_DIR, 'findings-open.json');
  atomicWriteJson(file, { at: Date.now() });
  for (let t = 0; t < 20; t++) {
    await new Promise((r) => setTimeout(r, 100));
    if (!fs.existsSync(file)) return true;
  }
  fs.rmSync(file, { force: true });
  return false;
}
ipcMain.handle('findings:openSticky', async () => {
  try {
    if (await openFindingsElsewhere().catch(() => false)) return { ok: true };
    createFindingsStickyWindow();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

ipcMain.handle('findings:closeSticky', () => {
  try {
    if (findingsStickyWindow && !findingsStickyWindow.isDestroyed()) findingsStickyWindow.close();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

// Toggle is server-authoritative (reads the window's actual alwaysOnTop
// state rather than trusting a renderer-tracked boolean) so it can't drift.
ipcMain.handle('findings:stickyTogglePin', (event) => {
  try {
    // Only the sticky window itself may toggle its own pin — otherwise any
    // window (including mainWindow) could pin itself always-on-top with no
    // way back through the UI.
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed() || win !== findingsStickyWindow) return { ok: false, error: 'window unavailable' };
    const next = !win.isAlwaysOnTop();
    win.setAlwaysOnTop(next, 'floating');
    return { ok: true, pinned: next };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

// --- Codex watcher -------------------------------------------------------
//
// The codex plugin resolves its state root from CLAUDE_PLUGIN_DATA, which
// Claude Code derives from the session's config dir. A column running under a
// secondary subscription profile therefore writes its job logs under that
// profile's directory, NOT ~/.claude. Resolve per column, never hardcode.

const CODEX_PLUGIN_DATA_SUBPATH = path.join('plugins', 'data', 'codex-openai-codex', 'state');

// Reuse claudeRootFor() rather than reading profile.env.CLAUDE_CONFIG_DIR
// directly: it already coalesces a persisted column's `profileId: null` to
// PRIMARY_ID, which means "Primary, explicitly" for a column and must NOT fall
// through the cascade to a non-Primary default. The column's Codex logs live
// wherever the column actually spawned, so this must match spawn resolution.
function codexWatchStateRoot(sel) {
  return path.join(claudeRootFor(sel && sel.columnProfileId), CODEX_PLUGIN_DATA_SUBPATH);
}

// Scan failures (EACCES, a state.json that never stops being malformed) are
// otherwise indistinguishable from "no jobs yet" — codexWatchTick calls this
// every tick, so log each faulting path once rather than spamming the log.
// A missing file/dir (ENOENT) is the normal "not used yet" case and is not
// logged at all.
const codexWatchLoggedFailures = new Set();
function codexWatchLogScanFault(key, err) {
  if (err && err.code === 'ENOENT') return;
  if (codexWatchLoggedFailures.has(key)) return;
  codexWatchLoggedFailures.add(key);
  console.error('[codex-watch] scan fault for ' + key + ':', String((err && err.message) || err));
}

// Enumerate <root>/*/state.json. A torn read is expected - the companion does
// not write these atomically - so a bad file is skipped for this tick rather
// than failing the whole scan.
//
// Memoized behind a short TTL, keyed by root: with N columns each poll tick
// (and each openStream/resolve call) independently triggers a synchronous
// readdirSync + readFileSync/JSON.parse per state.json, on the process
// driving every window. Windows sharing a profile (the common case) then
// collapse onto one scan per TTL window instead of one each.
const CODEX_WATCH_SCAN_TTL_MS = 500;
const codexWatchScanCache = new Map(); // root -> { at, scans }

function codexWatchScanUncached(root) {
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); }
  catch (err) { codexWatchLogScanFault(root, err); return []; }

  const scans = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const statePath = path.join(root, entry.name, 'state.json');
    try {
      const raw = fs.readFileSync(statePath, 'utf8');
      const parsed = JSON.parse(raw);
      scans.push({ workspaceKey: entry.name, jobs: Array.isArray(parsed.jobs) ? parsed.jobs : [] });
    } catch (err) { codexWatchLogScanFault(statePath, err); }
  }
  return scans;
}

function codexWatchScan(root) {
  const cached = codexWatchScanCache.get(root);
  const now = Date.now();
  if (cached && (now - cached.at) < CODEX_WATCH_SCAN_TTL_MS) return cached.scans;

  const scans = codexWatchScanUncached(root);
  codexWatchScanCache.set(root, { at: now, scans });
  return scans;
}

// Resolve a log path from renderer-supplied ids. workspaceKey is accepted ONLY
// if it exactly matches a directory main itself enumerated, so traversal is
// structurally impossible rather than filtered. '.'/'..' are rejected
// explicitly even though the character class already excludes path
// separators — defence in depth against a jobId of exactly '.' or '..'.
function codexWatchResolveLogPath(sel, workspaceKey, jobId) {
  if (typeof workspaceKey !== 'string' || typeof jobId !== 'string') return null;
  if (!/^[A-Za-z0-9._-]+$/.test(jobId)) return null;
  if (jobId === '.' || jobId === '..') return null;

  const root = codexWatchStateRoot(sel);
  const known = codexWatchScan(root).some((s) => s.workspaceKey === workspaceKey);
  if (!known) return null;

  return CodexWatchTail.logPathFor(path, root, workspaceKey, jobId);
}

ipcMain.handle('codexwatch:open', (event, opts) => {
  try {
    createCodexWatchWindow(opts || {});
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

// Fire-and-forget notification from the main window's applyVisualTheme so
// any already-open watcher windows follow a live light/dark toggle instead
// of staying stuck at whatever theme they were opened with.
// Also the findings sticky window's only source of live theme changes — it
// has no theme selector of its own (same as the codex watcher), and adding a
// second renderer.js -> main send just for it would duplicate this one.
ipcMain.on('codexwatch:themeChanged', (event, theme) => {
  if (theme !== 'light' && theme !== 'dark') return;
  codexWatchLastTheme = theme;
  for (const win of codexWatchWindows.keys()) {
    if (!win.isDestroyed()) win.webContents.send('codexwatch:theme', theme);
  }
  findingsStickyLastTheme = theme;
  if (findingsStickyWindow && !findingsStickyWindow.isDestroyed()) {
    findingsStickyWindow.webContents.send('findingssticky:theme', theme);
  }
});

ipcMain.handle('codexwatch:listJobs', (event, sel) => {
  // A registered watcher window's own sel (columnProfileId + sessionId) is
  // authoritative — trusting the renderer's copy would resolve the wrong
  // profile's state root for a fraction of a second on load (the page has no
  // way to know its own columnProfileId until main tells it), so ignore
  // whatever the caller sent whenever we already know better.
  const win = BrowserWindow.fromWebContents(event.sender);
  const entry = win && codexWatchWindows.get(win);
  const opts = (entry && entry.sel) || sel || {};
  if (!opts.sessionId) return { ok: true, jobs: [] };
  try {
    const scans = codexWatchScan(codexWatchStateRoot(opts));
    return { ok: true, jobs: CodexWatchJobs.selectSessionJobs(scans, opts.sessionId, Date.now()) };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

const CODEX_WATCH_FAST_MS = 1000;
const CODEX_WATCH_SLOW_MS = 3000;

// win -> { sel, streams: Map<streamKey, { workspaceKey, jobId, offset, carry }> }
const codexWatchWindows = new Map();
let codexWatchTimer = null;

// '::' is a safe separator: the plugin's dir slug and job ids are both
// [A-Za-z0-9._-], so neither can contain a colon and the key is unambiguous.
function streamKey(workspaceKey, jobId) { return workspaceKey + '::' + jobId; }

// The io the pure tail module reaches the filesystem through — real fs here,
// a fake in lib/codex-watch-tail's own tests.
const codexWatchTailIo = { statSync: fs.statSync, openSync: fs.openSync, readSync: fs.readSync, closeSync: fs.closeSync };

function codexWatchReadDelta(logPath, state) {
  const delta = CodexWatchTail.readDelta(codexWatchTailIo, logPath, state);
  if (!delta) return null;

  const parsed = CodexWatchLog.parseLogChunk(state.carry, delta.chunk);
  state.carry = parsed.carry;
  return { events: parsed.events, preview: CodexWatchLog.previewEvent(state.carry) };
}

function codexWatchTick() {
  try {
    for (const [win, entry] of codexWatchWindows) {
      if (win.isDestroyed()) { codexWatchWindows.delete(win); continue; }

      // A window/webContents can be torn down at any point during this
      // iteration (between the isDestroyed() check above and a send below) —
      // any throw here must not escape the loop, or a later window's streams
      // go unpolled and (more importantly) codexWatchSchedule() below never
      // runs, permanently killing the poll for every remaining window too.
      try {
        let scans = [];
        try {
          scans = codexWatchScan(codexWatchStateRoot(entry.sel));
          const jobs = CodexWatchJobs.selectSessionJobs(scans, entry.sel.sessionId, Date.now());
          win.webContents.send('codexwatch:jobs', { sessionId: entry.sel.sessionId, jobs });
        } catch { /* transient scan failure — codexWatchScan already logs faults once; try again next tick */ }

        // Reuse this tick's scan to validate each open stream's workspaceKey
        // rather than calling codexWatchResolveLogPath (which re-scans the
        // directory) once per stream per tick.
        const knownWorkspaceKeys = new Set(scans.map((s) => s.workspaceKey));
        const root = codexWatchStateRoot(entry.sel);

        for (const state of entry.streams.values()) {
          if (!knownWorkspaceKeys.has(state.workspaceKey)) continue;
          const logPath = CodexWatchTail.logPathFor(path, root, state.workspaceKey, state.jobId);
          let delta = null;
          try { delta = codexWatchReadDelta(logPath, state); }
          catch { continue; }
          if (!delta) continue;
          win.webContents.send('codexwatch:delta', {
            workspaceKey: state.workspaceKey,
            jobId: state.jobId,
            events: delta.events,
            preview: delta.preview
          });
        }
      } catch { /* window destroyed mid-tick — skip it this tick, isDestroyed() cleans it up next time */ }
    }
  } finally {
    codexWatchSchedule();
  }
}

function codexWatchSchedule() {
  if (codexWatchTimer) { clearTimeout(codexWatchTimer); codexWatchTimer = null; }
  if (!codexWatchWindows.size) return;
  let anyStream = false;
  for (const entry of codexWatchWindows.values()) if (entry.streams.size) anyStream = true;
  codexWatchTimer = setTimeout(codexWatchTick, anyStream ? CODEX_WATCH_FAST_MS : CODEX_WATCH_SLOW_MS);
}

function codexWatchRegisterWindow(win, sel) {
  codexWatchWindows.set(win, { sel: sel, streams: new Map() });
  codexWatchSchedule();
}

function codexWatchUnregisterWindow(win) {
  codexWatchWindows.delete(win);
  codexWatchSchedule();
}

ipcMain.handle('codexwatch:openStream', (event, opts) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const entry = win && codexWatchWindows.get(win);
  if (!entry) return { ok: false, error: 'not a watcher window' };

  const logPath = codexWatchResolveLogPath(entry.sel, opts && opts.workspaceKey, opts && opts.jobId);
  if (!logPath) return { ok: false, error: 'unknown job' };

  const state = { workspaceKey: opts.workspaceKey, jobId: opts.jobId, offset: 0, carry: '' };
  entry.streams.set(streamKey(opts.workspaceKey, opts.jobId), state);
  codexWatchSchedule();

  let delta = null;
  try { delta = codexWatchReadDelta(logPath, state); }
  catch (err) { return { ok: false, error: String((err && err.message) || err) }; }

  return { ok: true, events: (delta && delta.events) || [], preview: (delta && delta.preview) || null };
});

ipcMain.handle('codexwatch:closeStream', (event, opts) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const entry = win && codexWatchWindows.get(win);
  if (entry && opts) entry.streams.delete(streamKey(opts.workspaceKey, opts.jobId));
  codexWatchSchedule();
  return { ok: true };
});

function parseAgentResult(output) {
  const result = { summary: '', attentionItems: [], recommendations: null };
  // Try structured :::loop-result block first
  const match = output.match(/:::loop-result\s*\n([\s\S]*?)\n\s*:::loop-result/);
  if (match) {
    try {
      const parsed = JSON.parse(match[1]);
      result.summary = parsed.summary || '';
      result.attentionItems = parsed.attentionItems || [];
      result.recommendations = parsed.recommendations || null;
      return result;
    } catch { /* fall through to heuristic */ }
  }
  // Heuristic fallback: extract last paragraph as summary
  const lines = output.trim().split('\n');
  result.summary = lines[lines.length - 1].substring(0, 200);
  // Look for attention patterns
  const patterns = [/ACTION NEEDED:\s*(.+)/gi, /WARNING:\s*(.+)/gi, /FAILING:\s*(.+)/gi, /ERROR:\s*(.+)/gi];
  patterns.forEach((pat) => {
    let m;
    while ((m = pat.exec(output)) !== null) {
      result.attentionItems.push({ summary: m[1].substring(0, 200), detail: '' });
    }
  });
  return result;
}

function parseManagerResult(output) {
  const result = { summary: '', attentionItems: [], actions: [], needsHuman: false, humanContext: null };
  const match = output.match(/:::manager-result\s*\n([\s\S]*?)\n\s*:::manager-result/);
  if (match) {
    try {
      const parsed = JSON.parse(match[1]);
      result.summary = parsed.summary || '';
      result.attentionItems = parsed.attentionItems || [];
      result.actions = parsed.actions || [];
      result.needsHuman = !!parsed.needsHuman;
      result.humanContext = parsed.humanContext || null;
      return result;
    } catch { /* fall through */ }
  }
  // Fallback: treat entire output as summary, assume needs human
  const lines = output.trim().split('\n');
  result.summary = lines[lines.length - 1].substring(0, 200);
  result.needsHuman = true;
  result.humanContext = 'Manager did not produce structured output. Please review the raw output.';
  return result;
}

function buildPipelineReport(automation, includeFullOutput) {
  let report = 'PIPELINE STRUCTURE:\n';
  automation.agents.forEach((ag, i) => {
    const mode = ag.runMode === 'run_after' ? 'runs after ' + (ag.runAfter || []).map(id => {
      const up = automation.agents.find(a => a.id === id);
      return up ? up.name : id;
    }).join(', ') : 'independent';
    report += '- Agent ' + (i + 1) + ': "' + ag.name + '" (' + mode + (ag.isolation && ag.isolation.enabled ? ', isolated' : '') + ')\n';
  });
  report += '\nAGENT RESULTS:\n';
  automation.agents.forEach(ag => {
    report += '\n--- ' + ag.name + ' — ' + (ag.lastRunStatus || 'not run').toUpperCase() + ' ---\n';
    if (ag.lastSummary) report += 'Summary: ' + ag.lastSummary + '\n';
    if (ag.lastError) report += 'Error: ' + ag.lastError + '\n';
    if (ag.lastAttentionItems && ag.lastAttentionItems.length > 0) {
      report += 'Attention items:\n';
      ag.lastAttentionItems.forEach(item => {
        report += '  - ' + item.summary + (item.detail ? ': ' + item.detail : '') + '\n';
      });
    }
    if (includeFullOutput) {
      const history = getAgentHistory(automation.id, ag.id, 1);
      if (history.length > 0) {
        const dir = path.join(AUTOMATIONS_RUNS_DIR, automation.id, ag.id);
        try {
          const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort().reverse();
          if (files.length > 0) {
            const runData = JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8'));
            if (runData.output) report += 'Full output:\n' + runData.output.substring(0, 10000) + '\n';
          }
        } catch { /* ignore */ }
      }
    }
  });
  const completed = automation.agents.filter(ag => ag.lastRunStatus === 'completed').length;
  const errored = automation.agents.filter(ag => ag.lastRunStatus === 'error').length;
  const skipped = automation.agents.filter(ag => ag.lastRunStatus === 'skipped').length;
  report += '\nOVERALL STATUS: ' + completed + ' completed, ' + errored + ' error, ' + skipped + ' skipped\n';
  return report;
}

function sendManagerNotification(automation, summary) {
  if (mainWindow && mainWindow.isFocused()) return;
  const notif = new Notification({
    title: 'Automation Manager — ' + automation.name,
    body: (summary || '').substring(0, 100),
    icon: path.join(__dirname, 'icon.png')
  });
  notif.on('click', () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
      mainWindow.webContents.send('automations:focus-manager', { automationId: automation.id });
    }
  });
  notif.show();
}

// One OS notification per run (not per finding) — called only when
// upsertFindings reported at least one genuinely new finding, so a recurring
// finding that merely bumps `occurrences` stays silent. Clicking focuses the
// window and tells the renderer which finding to jump to.
function sendFindingsNotification(automation, newFindings) {
  try {
    if (!Notification.isSupported() || !newFindings || !newFindings.length) return;
    const first = newFindings[0];
    const title = automation.name + ' — ' + newFindings.length + ' finding' + (newFindings.length === 1 ? '' : 's');
    const body = (first.summary || (first.item && first.item.summary) || '').substring(0, 150);
    const notif = new Notification({ title, body, icon: path.join(__dirname, 'icon.png') });
    notif.on('click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
        mainWindow.webContents.send('findings:focus', { id: first.id, automationId: automation.id });
      }
    });
    notif.show();
  } catch (err) { console.error('[findings] notification failed:', err && err.message); }
}

// Returns true if `now` falls within the configured run window.
// window: { enabled, startHour, startMinute, endHour, endMinute, days[] } or null/undefined
// A null/undefined window, or one with enabled=false, imposes no restriction.
// Overnight windows (end <= start) wrap past midnight; `days` identifies the
// day the window OPENS.
function isWithinRunWindow(window, now) {
  if (!window || !window.enabled) return true;
  if (!Array.isArray(window.days) || window.days.length === 0) return false;

  var nowDate = (now instanceof Date) ? now : new Date(now);
  var dayNames = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  var todayKey = dayNames[nowDate.getDay()];
  var yesterdayKey = dayNames[(nowDate.getDay() + 6) % 7];

  var nowMinutes = nowDate.getHours() * 60 + nowDate.getMinutes();
  var startMinutes = window.startHour * 60 + (window.startMinute || 0);
  var endMinutes = window.endHour * 60 + (window.endMinute || 0);

  if (endMinutes > startMinutes) {
    // Same-day window
    if (window.days.indexOf(todayKey) === -1) return false;
    return nowMinutes >= startMinutes && nowMinutes < endMinutes;
  }

  // Overnight window (end <= start): wraps past midnight
  if (window.days.indexOf(todayKey) !== -1 && nowMinutes >= startMinutes) return true;
  if (window.days.indexOf(yesterdayKey) !== -1 && nowMinutes < endMinutes) return true;
  return false;
}

function shouldRunAgent(data, automation, agent, now) {
  if (!isWithinRunWindow(data.runWindow, now)) return false;
  if (!isWithinRunWindow(automation.runWindow, now)) return false;
  if (!agent.enabled) return false;
  if (agent.currentRunStartedAt) return false;
  if (agent.runMode === 'run_after') return false; // Only triggered by upstream completion
  if (agent.schedule.type === 'app_startup') return false;
  if (agent.schedule.type === 'manual') return false;

  if (agent.schedule.type === 'interval') {
    if (!agent.lastRunAt) return true;
    const elapsed = now - new Date(agent.lastRunAt).getTime();
    return elapsed >= agent.schedule.minutes * 60000;
  }

  if (agent.schedule.type === 'time_of_day') {
    const date = new Date(now);
    const dayNames = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
    const today = dayNames[date.getDay()];
    if (agent.schedule.days && agent.schedule.days.indexOf(today) === -1) return false;
    const nowMinutes = date.getHours() * 60 + date.getMinutes();
    const times = agent.schedule.times || [{ hour: agent.schedule.hour, minute: agent.schedule.minute || 0 }];
    const lastRun = agent.lastRunAt ? new Date(agent.lastRunAt) : null;

    for (const t of times) {
      const schedMinutes = t.hour * 60 + (t.minute || 0);
      if (nowMinutes < schedMinutes) continue;
      if (lastRun && lastRun.toDateString() === date.toDateString()) {
        const lastRunMinutes = lastRun.getHours() * 60 + lastRun.getMinutes();
        if (lastRunMinutes >= schedMinutes) continue;
      }
      return true;
    }
    return false;
  }
  return false;
}


function preRunPull(clonePath) {
  return new Promise((resolve) => {
    let branch = 'master';
    try {
      execFileSync('git', ['checkout', 'master'], { cwd: clonePath, encoding: 'utf8', stdio: 'pipe' });
    } catch {
      try {
        execFileSync('git', ['checkout', 'main'], { cwd: clonePath, encoding: 'utf8', stdio: 'pipe' });
        branch = 'main';
      } catch (e) {
        resolve({ error: 'Failed to checkout master/main: ' + e.message });
        return;
      }
    }
    try {
      execFileSync('git', ['pull', 'origin', branch], { cwd: clonePath, encoding: 'utf8', stdio: 'pipe', timeout: 60000 });
      resolve({ ok: true });
    } catch (e) {
      resolve({ error: 'git pull failed: ' + e.message });
    }
  });
}

/**
 * Spawn `claude --print` and stream-parse stdout, emitting text chunks as they arrive.
 *
 * Returns: { child, cleanup }
 *   - child: the ChildProcess (caller tracks lifecycle + handles 'close'/'error').
 *   - cleanup(): removes any temp MCP config file created during spawn.
 *
 * Callbacks:
 *   - onText(chunk): called with each extracted text fragment.
 *   - onRaw(chunk): called with each raw stdout chunk (for saving to disk).
 */
function spawnHeadlessClaude(prompt, cwd, opts) {
  opts = opts || {};
  const byStdin = tooLongForCommandLine(prompt);
  const args = (byStdin ? ['--print'] : ['--print', prompt]).concat('--output-format', 'stream-json', '--verbose');
  if (opts.skipPermissions) args.push('--dangerously-skip-permissions');
  if (opts.bare) args.push('--bare');
  if (opts.model) args.push('--model', opts.model);
  const extraArgs = Array.isArray(opts.extraArgs) ? opts.extraArgs : [];
  // An automation's own extraArgs may already carry --resume or --session-id
  // (e.g. resuming a specific prior conversation) — the CLI treats
  // --session-id + --resume as mutually exclusive, so a working automation
  // must not have our app-minted --session-id pushed alongside it. When
  // skipped, the run simply has no app-minted id (findings get
  // sessionId: null and the UI degrades to "Discuss finding").
  const hasConflictingSessionFlag = extraArgs.includes('--resume') || extraArgs.includes('--session-id');
  if (opts.sessionId && !hasConflictingSessionFlag) args.push('--session-id', opts.sessionId);
  for (const a of extraArgs) args.push(a);

  let mcpConfigPath = null;
  if (opts.mcpConfig) {
    mcpConfigPath = opts.mcpConfigPath;
    fs.mkdirSync(path.dirname(mcpConfigPath), { recursive: true });
    fs.writeFileSync(mcpConfigPath, JSON.stringify(opts.mcpConfig), 'utf8');
    args.push('--mcp-config', mcpConfigPath);
    if (Array.isArray(opts.allowedMcpServers)) {
      // Connector-aware scope: --strict-mcp-config would drop every claude.ai
      // connector, so stay non-strict and restrict via settings allowedMcpServers.
      const merged = mergeSettingsKey(args, 'allowedMcpServers', opts.allowedMcpServers);
      if (merged) {
        args.length = 0;
        merged.forEach((a) => args.push(a));
      } else {
        // The agent's own --settings is a file we can't merge into: fall back
        // to strict (connectors dropped) rather than leaving the scope unenforced.
        console.warn('[mcp] cannot merge allowedMcpServers into a --settings file; using strict scope (claude.ai connectors dropped)');
        args.push('--strict-mcp-config');
      }
    } else if (opts.strictMcp) {
      // Scoped MCP allowlist: --strict-mcp-config makes the CLI ignore every other
      // (user- and project-scoped) MCP server and load ONLY those in mcpConfig.
      args.push('--strict-mcp-config');
    }
    if (Array.isArray(opts.allowedTools) && opts.allowedTools.length > 0) {
      args.push('--allowedTools', opts.allowedTools.join(','));
    }
  }

  const child = spawn(getClaudePath(), args, {
    cwd: cwd,
    stdio: [byStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    env: opts.env ? Object.assign({}, process.env, opts.env) : Object.assign({}, process.env)
  });
  if (byStdin) {
    child.stdin.on('error', () => { /* it went before reading it all: 'close' or 'error' says so */ });
    child.stdin.end(prompt);
  }

  let streamBuffer = '';
  child.stdout.on('data', (chunk) => {
    const raw = chunk.toString();
    if (typeof opts.onRaw === 'function') opts.onRaw(raw);
    streamBuffer += raw;
    const lines = streamBuffer.split('\n');
    streamBuffer = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const evt = JSON.parse(line);
        if (evt && evt.session_id) rememberBackgroundSession(evt.session_id, child, opts.profileId);
        const cost = costOf(evt);
        if (cost !== null) child.__costUsd = cost;
        let text = '';
        if (evt.type === 'assistant' && evt.message && evt.message.content) {
          evt.message.content.forEach(block => {
            if (block.type === 'text') text += block.text;
          });
        } else if (evt.type === 'content_block_delta' && evt.delta) {
          if (evt.delta.type === 'text_delta') text = evt.delta.text;
        } else if (evt.type === 'result' && evt.result) {
          if (typeof evt.result === 'string') {
            text = evt.result;
          } else if (Array.isArray(evt.result)) {
            evt.result.forEach(block => {
              if (block.type === 'text') text += block.text;
            });
          }
        }
        if (text && typeof opts.onText === 'function') opts.onText(text);
      } catch { /* skip non-JSON lines */ }
    }
  });

  child.stderr.on('data', (chunk) => {
    const text = chunk.toString();
    if (typeof opts.onText === 'function') opts.onText(text);
  });

  const cleanup = () => {
    if (mcpConfigPath) {
      try { fs.unlinkSync(mcpConfigPath); } catch { /* ignore */ }
    }
  };

  return { child, cleanup };
}

// --- Headless Runner ---

const runningHeadless = new Map(); // runId -> { child, cleanup, projectPath, cancelled? }

// Session-ids of invisible background runs (headless, automation agents, managers),
// mapped to the profile they ran under. Their Stop hooks share the project cwd with
// interactive columns, so we tag their broadcast events to keep them from arming
// voice catch-up on a real column. Keyed by id -> profileId (not a bare Set) because
// an automation's transcript lands under ITS profile's projects/ dir — an interactive
// column must only treat a background id as claimed when it shares that profile,
// otherwise a same-named session under a different root could (in principle) block
// a column on another subscription from ever detecting its own new session.
const backgroundSessionIds = new Map();
function broadcastBackgroundSessionIds() {
  try {
    const entries = Array.from(backgroundSessionIds, ([id, profileId]) => ({ id, profileId }));
    BrowserWindow.getAllWindows().forEach((w) => { try { w.webContents.send('sessions:backgroundIds', entries); } catch {} });
  } catch (e) {}
}
function rememberBackgroundSession(id, child, profileId) {
  if (!id) return;
  backgroundSessionIds.set(id, profileId || PRIMARY_ID);
  if (child) child.__bgSessionId = id;
  if (backgroundSessionIds.size > 200) { // defensive bound; session-ids are never reused
    const oldest = backgroundSessionIds.keys().next().value;
    backgroundSessionIds.delete(oldest);
  }
  broadcastBackgroundSessionIds();
}
function forgetBackgroundSession(child) {
  if (child && child.__bgSessionId) backgroundSessionIds.delete(child.__bgSessionId);
  broadcastBackgroundSessionIds();
}

function runHeadless(projectPath, prompt) {
  if (!projectPath || typeof prompt !== 'string') {
    throw new Error('runHeadless requires projectPath and prompt');
  }
  if (!fs.existsSync(projectPath)) {
    throw new Error('Working directory not found: ' + projectPath);
  }

  const cfg = readConfig();
  const project = (cfg.projects || []).find(p => p && p.path === projectPath);
  const spawnOptions = (project && project.spawnOptions) || {};

  const runId = require('crypto').randomUUID();
  const startedAt = new Date().toISOString();
  const title = deriveHeadlessTitle(prompt);

  ensureHeadlessDirs(projectPath);
  const outputFile = headlessOutputPath(projectPath, runId);
  fs.writeFileSync(outputFile, '', 'utf8');

  // Resolve the connection name for the dock chip.
  let connectionName = 'Cloud';
  if (spawnOptions.endpointId) {
    const preset = getEndpointById(spawnOptions.endpointId);
    if (preset) connectionName = preset.name || 'local';
  }

  // Prepend the new run, then evict oldest beyond cap.
  let index = readHeadlessIndex(projectPath);
  const entry = {
    runId,
    title,
    prompt,
    status: 'running',
    startedAt,
    completedAt: null,
    durationMs: 0,
    exitCode: null,
    connectionName
  };
  index = { ...index, runs: [entry, ...(index.runs || [])] };
  index = applyHeadlessEviction(projectPath, index);
  writeHeadlessIndex(projectPath, index);

  if (mainWindow) {
    mainWindow.webContents.send('headless:started', { projectPath, runId, entry });
  }

  let outputStream;
  try {
    outputStream = fs.createWriteStream(outputFile, { flags: 'a' });
  } catch (err) {
    finalizeHeadlessRun(projectPath, runId, 'error', null, 'Failed to open output file: ' + err.message);
    throw err;
  }

  const endpointEnv = getProjectEndpointEnvByPath(projectPath);
  // Headless runs must inherit the project's assigned profile the same way
  // interactive columns do — otherwise a headless run silently bills Primary's
  // subscription (and its background session gets keyed to PRIMARY_ID for
  // voice catch-up, see rememberBackgroundSession) while the project is
  // actually assigned to a secondary.
  const profile = resolveProfileFor({ projectProfileId: getProjectProfileIdByPath(projectPath) });
  const spawned = spawnHeadlessClaude(prompt, projectPath, {
    skipPermissions: !!spawnOptions.skipPermissions,
    bare: !!spawnOptions.bare,
    model: endpointEnv ? null : (spawnOptions.model || null),
    env: Object.assign({}, endpointEnv, profile.env),
    profileId: profile.id,
    onText: (text) => {
      try { outputStream.write(text); } catch { /* ignore */ }
      if (mainWindow) mainWindow.webContents.send('headless:output', { projectPath, runId, chunk: text });
    }
  });

  runningHeadless.set(runId, { child: spawned.child, cleanup: spawned.cleanup, projectPath });

  spawned.child.on('close', (exitCode) => {
    const state = runningHeadless.get(runId);
    const cancelled = state && state.cancelled;
    runningHeadless.delete(runId);
    forgetBackgroundSession(spawned.child);
    spawned.cleanup();
    try { outputStream.end(); } catch { /* ignore */ }
    const status = cancelled ? 'cancelled' : (exitCode === 0 ? 'completed' : 'error');
    finalizeHeadlessRun(projectPath, runId, status, exitCode, null);
  });

  spawned.child.on('error', (err) => {
    runningHeadless.delete(runId);
    forgetBackgroundSession(spawned.child);
    spawned.cleanup();
    try { outputStream.end(); } catch { /* ignore */ }
    finalizeHeadlessRun(projectPath, runId, 'error', null, err.message);
  });

  return { runId, entry };
}

function finalizeHeadlessRun(projectPath, runId, status, exitCode, errorMessage) {
  const completedAt = new Date().toISOString();
  try {
    const index = readHeadlessIndex(projectPath);
    const entry = index.runs.find(r => r.runId === runId);
    if (entry) {
      entry.status = status;
      entry.completedAt = completedAt;
      entry.exitCode = exitCode;
      if (entry.startedAt) {
        entry.durationMs = new Date(completedAt).getTime() - new Date(entry.startedAt).getTime();
      }
      if (errorMessage) entry.error = errorMessage;
      writeHeadlessIndex(projectPath, index);
    }
    // OS notification
    try {
      if (Notification.isSupported()) {
        const titleText = entry ? entry.title : runId;
        let notifTitle = 'Headless run completed';
        if (status === 'error') notifTitle = 'Headless run failed';
        else if (status === 'cancelled') notifTitle = 'Headless run cancelled';
        const notif = new Notification({ title: notifTitle, body: titleText });
        notif.on('click', () => {
          if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.show();
            mainWindow.focus();
            mainWindow.webContents.send('headless:focus-run', { projectPath, runId });
          }
        });
        notif.show();
      }
    } catch (err) { console.error('headless notification failed:', err); }
    if (mainWindow) {
      mainWindow.webContents.send('headless:completed', {
        projectPath, runId, status, exitCode, completedAt,
        durationMs: entry ? entry.durationMs : 0,
        title: entry ? entry.title : ''
      });
    }
  } catch (err) {
    console.error('finalizeHeadlessRun failed:', err);
  }
}

function cancelHeadless(runId) {
  const entry = runningHeadless.get(runId);
  if (!entry) return false;
  entry.cancelled = true;
  try { entry.child.kill(); } catch { /* ignore */ }
  return true;
}

function deleteHeadless(projectPath, runId) {
  const index = readHeadlessIndex(projectPath);
  const before = index.runs.length;
  index.runs = index.runs.filter(r => r.runId !== runId);
  if (index.runs.length === before) return false;
  writeHeadlessIndex(projectPath, index);
  deleteHeadlessOutputFile(projectPath, runId);
  return true;
}

// Resolve the env block for an agent. Agents created or edited with the
// per-agent connection picker have an explicit `endpointId` field (null = cloud,
// string = preset id). Legacy agents that pre-date the picker have no field
// at all — they fall back to the project's configured endpoint so we don't
// silently switch a user's existing automations to cloud.
function getAgentEndpointEnv(agent, projectPath) {
  if (agent && Object.prototype.hasOwnProperty.call(agent, 'endpointId')) {
    if (!agent.endpointId) return null;
    return buildEndpointEnv(agent.endpointId, agent.endpointModel || null);
  }
  return getProjectEndpointEnvByPath(projectPath);
}

// Discover the MCP servers available to an automation's project: the merged set
// of user-scoped (~/.claude.json → mcpServers), project-scoped
// (~/.claude.json → projects[projectPath].mcpServers) and project-root
// .mcp.json servers. Returns { name: { def, scope } }; later scopes win on a
// name clash (project overrides user), matching Claude Code's own precedence.
function discoverProjectMcpServers(projectPath) {
  const servers = {};
  const addAll = (map, scope) => {
    if (!map || typeof map !== 'object') return;
    for (const [name, def] of Object.entries(map)) {
      servers[name] = { def, scope };
    }
  };
  // User + project scope from ~/.claude.json
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8'));
    addAll(cfg.mcpServers, 'user');
    if (cfg.projects && projectPath) {
      for (const [p, pcfg] of Object.entries(cfg.projects)) {
        if (matchesProjectScope(p, projectPath) && pcfg && pcfg.mcpServers) {
          addAll(pcfg.mcpServers, 'project');
        }
      }
    }
  } catch { /* no ~/.claude.json or unreadable — fine */ }
  // Project-root .mcp.json
  try {
    if (projectPath) {
      const j = JSON.parse(fs.readFileSync(path.join(projectPath, '.mcp.json'), 'utf8'));
      addAll(j.mcpServers, 'project-file');
    }
  } catch { /* no project .mcp.json — fine */ }
  return servers;
}

// Shared run finalizer for BOTH headless and interactive agent runs: write the
// run record, clear currentRunStartedAt / update last* state, fan out to
// dependents, notify the renderer, and drain the queue. Idempotent-ish: callers
// must have already released any mode-specific resources (headless child, WS).
function finalizeAgentRun(automationId, agentId, key, o) {
  o = o || {};
  const ran = runningAgents.has(key) && !o.neverStarted; // one that never started cost nothing, and one that fails to is finished twice
  const costUsd = typeof o.costUsd === 'number' ? o.costUsd : null;
  runningAgents.delete(key);
  agentLiveOutputBuffers.delete(key);
  if (o.sessionMode === 'interactive') interactiveRunActive = false;

  const completedAt = o.completedAt || new Date().toISOString();
  const runStatus = o.status || 'completed';
  const displayOutput = o.output || '';
  let parsed = o.parsed && typeof o.parsed === 'object'
    ? { summary: o.parsed.summary || '', attentionItems: o.parsed.attentionItems || [], recommendations: o.parsed.recommendations || null }
    : parseAgentResult(displayOutput);

  try {
    saveAgentRun(automationId, agentId, {
      automationId, agentId,
      startedAt: o.startedAt, completedAt,
      durationMs: new Date(completedAt).getTime() - new Date(o.startedAt).getTime(),
      exitCode: (o.exitCode === undefined ? null : o.exitCode),
      status: runStatus,
      summary: parsed.summary,
      output: displayOutput,
      attentionItems: parsed.attentionItems,
      costUsd,
      cwd: o.cwd || null,
      profileId: o.profileId || null,
      sessionId: o.sessionId || null
    });
  } catch { /* don't let save failure prevent state cleanup below */ }

  try {
    const freshData = readAutomations();
    const freshAuto = freshData.automations.find(a => a.id === automationId);
    if (ran) noteRunCost(freshAuto, costUsd);
    if (freshAuto) {
      const freshAgent = freshAuto.agents.find(ag => ag.id === agentId);
      if (freshAgent) {
        freshAgent.currentRunStartedAt = null;
        freshAgent.lastRunAt = completedAt;
        freshAgent.lastRunStatus = runStatus;
        freshAgent.lastError = (o.lastError !== undefined)
          ? o.lastError
          : (runStatus === 'completed' ? null : (o.exitCode != null ? 'Exit code: ' + o.exitCode : runStatus));
        freshAgent.lastSummary = parsed.summary || null;
        freshAgent.lastAttentionItems = parsed.attentionItems || [];
        writeAutomations(freshData);
        shareResult(freshAuto, { agent: freshAgent.name, agentId: agentId, startedAt: o.startedAt, sessionId: o.sessionId, status: runStatus, summary: parsed.summary, items: parsed.attentionItems, error: freshAgent.lastError, finishedAt: completedAt });
      }
      triggerDependentAgents(automationId, agentId, runStatus, freshData);
      checkPipelineComplete(automationId);

      // Findings write hook — own try/catch so a store failure can never skip
      // the dependent-agent fan-out / pipeline check above (which already ran
      // by this point). Reuses freshAuto/freshAgent rather than re-reading
      // automations.json. Findings are always recorded regardless of
      // alertOnFindings — that toggle only gates the OS notification below
      // (queueFindingsNotification), not whether the inbox/badge reflect
      // reality.
      try {
        // Before this run's own findings: they are for the questions as they stood when it began.
        if (parsed.recommendations) {
          const recommended = FindingsStore.applyRecommendations(readFindings(), automationId, agentId, parsed.recommendations);
          writeFindings(recommended);
          broadcastFindingsUpdated(recommended);
        }
        if (parsed.attentionItems && parsed.attentionItems.length) {
          const runAgentName = (freshAuto.agents.find(ag => ag.id === agentId) || {}).name || agentId;
          // parseAgentResult doesn't validate attentionItems' shape — a
          // model can drift to a string-shaped item ("Certificate
          // expiring") instead of { summary }, and any item can carry a
          // missing/blank summary. Coerce/filter here so that never
          // collapses distinct findings into one blank inbox row (see
          // FindingsStore.upsertFindings' matching empty-summary guard).
          const entries = parsed.attentionItems
            .map(item => (typeof item === 'string' ? { summary: item } : item))
            .filter(item => item && typeof item === 'object' && typeof item.summary === 'string' && item.summary.trim() !== '')
            .map(item => ({
              automationId,
              automationName: freshAuto.name,
              agentId,
              agentName: runAgentName,
              item,
              runStartedAt: o.startedAt,
              sessionId: o.sessionId || null,
              cwd: o.cwd || null,
              profileId: o.profileId || null
            }));
          if (entries.length) {
            const findingsData = readFindings();
            const upserted = FindingsStore.upsertFindings(findingsData, entries, completedAt);
            const pruned = FindingsStore.pruneFindings(upserted.store, completedAt, FINDINGS_CAPS);
            writeFindings(pruned);
            broadcastFindingsUpdated(pruned, upserted.newFindings); // a finding seen before may say something new
            if (upserted.newFindings.length) {
              // alertOnFindings !== false means undefined defaults ON. The
              // focus check happens at fire time (see queueFindingsNotification's
              // debounce timer), not here — the notification fires 5s after
              // this point and focus can change in the meantime.
              if (freshAuto.alertOnFindings !== false) {
                queueFindingsNotification(freshAuto, upserted.newFindings);
              }
            }
          }
        }
      } catch (findingsErr) { console.error('[findings] write hook failed:', findingsErr && findingsErr.message); }
    }
  } catch { /* avoid crashing the finalizer */ }

  if (mainWindow) {
    mainWindow.webContents.send('automations:agent-completed', {
      automationId, agentId,
      status: runStatus,
      summary: parsed.summary,
      attentionItems: parsed.attentionItems,
      exitCode: (o.exitCode === undefined ? null : o.exitCode)
    });
    if (parsed.attentionItems.length > 0) mainWindow.flashFrame(true);
  }

  if (agentQueue.length > 0) {
    const next = agentQueue.shift();
    runAgent(next.automationId, next.agentId);
  }
}

// Only one interactive scheduled run at a time: they drive the user's single
// paired Chrome, so two would collide. Interactive runs still count toward
// maxConcurrentRuns AND hold this global lock.
let interactiveRunActive = false;

// Spawn a scheduled INTERACTIVE claude session by opening our own authenticated
// WebSocket client to the local pty-server (the same server the renderer's
// columns use). Unlike spawnHeadlessClaude (child_process + --print), this gives
// a real interactive TUI session, so interactive-only integrations — notably the
// paired Chrome extension (Claude-in-Chrome) — are available.
//
// opts: { sessionId, skipPermissions, model, env, mcpConfig, mcpConfigPath,
//   strictMcp, extraArgs, sentinelPath, maxDurationMs, minBootMs, onText, onComplete }
// Returns a handle { kill() } compatible with runningAgents (stopAutomationScheduler
// calls .kill()).
function spawnInteractiveScheduled(prompt, cwd, opts) {
  opts = opts || {};
  const ptyId = 'sched_' + crypto.randomBytes(8).toString('hex');
  const args = buildInteractiveArgs({
    sessionId: opts.sessionId,
    skipPermissions: opts.skipPermissions,
    model: opts.model,
    hasEndpoint: !!(opts.env && opts.env.ANTHROPIC_BASE_URL),
    mcpConfigPath: opts.mcpConfigPath,
    strictMcp: opts.strictMcp,
    allowedMcpServers: opts.allowedMcpServers,
    extraArgs: opts.extraArgs
  });
  // Unlike spawnHeadlessClaude (which only learns session_id from stdout),
  // an interactive-scheduled run's sessionId is chosen by the caller up
  // front — register it against its profile right away (after args build
  // so a throw there can't leak an id into rememberBackgroundSession) so
  // voice catch-up (sessions:getBackgroundIds) resolves this background
  // run's transcript under the right subscription's root, not Primary's.
  if (opts.sessionId) rememberBackgroundSession(opts.sessionId, opts, opts.profileId);

  // Write the scoped MCP config (if any) — the pty-spawned claude reads it by path.
  if (opts.mcpConfig && opts.mcpConfigPath) {
    try {
      fs.mkdirSync(path.dirname(opts.mcpConfigPath), { recursive: true });
      fs.writeFileSync(opts.mcpConfigPath, JSON.stringify(opts.mcpConfig), 'utf8');
    } catch { /* best effort; claude will error visibly if missing */ }
  }

  let ws = null;
  let buffer = '';
  let done = false;
  let injected = false;
  let bootAt = 0;
  let lastDataAt = 0;
  let markerSeenAt = 0;
  let watchdog = null;
  let pollTimer = null;
  let injectTimer = null;

  const MIN_BOOT_MS = opts.minBootMs || 6000;   // let the TUI + MCP servers boot
  const QUIET_MS = 1500;                          // inject on first calm gap after boot
  const HARD_INJECT_MS = opts.hardInjectMs || 20000; // inject regardless by this point
  const MARKER_GRACE_MS = 8000;                   // fallback: complete N ms after marker if no sentinel
  const maxMs = opts.maxDurationMs || 600000;     // watchdog hard cap (10 min default)

  const cleanupFiles = () => {
    if (opts.mcpConfigPath) { try { fs.unlinkSync(opts.mcpConfigPath); } catch { /* ignore */ } }
    if (opts.sentinelPath) { try { fs.unlinkSync(opts.sentinelPath); } catch { /* ignore */ } }
  };

  const finish = (result) => {
    if (done) return;
    done = true;
    if (watchdog) { clearTimeout(watchdog); watchdog = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (injectTimer) { clearInterval(injectTimer); injectTimer = null; }
    forgetBackgroundSession(opts);
    try {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'kill', id: ptyId }));
    } catch { /* ignore */ }
    // Give the kill a beat to reach the pty-server, then close + cleanup temp files.
    setTimeout(() => {
      try { if (ws) ws.close(); } catch { /* ignore */ }
      cleanupFiles();
    }, 1000).unref();
    if (typeof opts.onComplete === 'function') opts.onComplete(Object.assign({ neverStarted: !buffer }, result)); // nothing ever came from it
  };

  const doInject = () => {
    if (injected || done) return;
    injected = true;
    try {
      // Injecting a long prompt into the TUI needs BOTH fixes, learned by
      // observation:
      //  1) Wrap in BRACKETED PASTE (ESC[200~ … ESC[201~) so the whole prompt
      //     lands — sending it raw drops all but the tail.
      //  2) FLATTEN to a single line first — with newlines still present a
      //     following Enter inserts a newline instead of submitting, so the
      //     pasted prompt just sits in the input box forever (→ watchdog).
      // Flattened + bracketed + a separate \r submits reliably. Collapsing
      // newlines to spaces doesn't change how the model reads the instructions.
      const line = String(prompt).replace(/\r?\n/g, ' ').replace(/[ \t]{2,}/g, ' ').trim();
      const BRACKET_START = '\x1b[200~';
      const BRACKET_END = '\x1b[201~';
      ws.send(JSON.stringify({ type: 'write', id: ptyId, data: BRACKET_START + line + BRACKET_END }));
      // Submit after the paste has been processed by the TUI.
      setTimeout(() => {
        try { if (!done && ws && ws.readyState === WebSocket.OPEN) { ws.send(JSON.stringify({ type: 'write', id: ptyId, data: '\r' })); if (typeof opts.onPromptSent === 'function') opts.onPromptSent(); } } catch { /* ignore */ }
      }, 700);
    } catch { /* ignore */ }
  };

  try {
    ws = new WebSocket('ws://127.0.0.1:' + ptyActualPort, ['claudes-auth-' + PTY_AUTH_TOKEN]);
  } catch (e) {
    // Defer so the caller can register the returned handle before onComplete fires.
    setImmediate(() => finish({ status: 'error', output: '', lastError: 'pty-server connect failed: ' + ((e && e.message) || e) }));
    return { kill: () => finish({ status: 'interrupted', output: capTail(denoiseInteractive(buffer), 8000), lastError: 'Killed' }) };
  }

  ws.on('open', () => {
    const createMsg = { type: 'create', id: ptyId, cols: 200, rows: 50, cwd, args };
    if (opts.env) createMsg.env = opts.env;
    try { ws.send(JSON.stringify(createMsg)); }
    catch (e) { finish({ status: 'error', output: '', lastError: (e && e.message) || String(e) }); return; }
    bootAt = Date.now();
    lastDataAt = Date.now();
  });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.id && msg.id !== ptyId) return;
    if (msg.type === 'data') {
      buffer += msg.data;
      lastDataAt = Date.now();
      if (typeof opts.onText === 'function') opts.onText(msg.data);
      if (!injected) maybeInject();
      // Fallback: note when a closing :::loop-result marker first appears in the
      // scraped output; if the sentinel file never lands, complete off this.
      if (injected && !markerSeenAt) {
        const clean = stripAnsiTui(buffer);
        if (/:::loop-result\s*\n[\s\S]*?\n\s*:::loop-result/.test(clean)) markerSeenAt = Date.now();
      }
    } else if (msg.type === 'create-refused') {
      finish({ status: 'error', output: '', lastError: 'pty-server refused the session id' });
    } else if (msg.type === 'exit') {
      // Interactive sessions shouldn't self-exit, but if it does, capture + finish.
      finish({ status: 'completed', output: capTail(denoiseInteractive(buffer), 8000), parsed: parseAgentResult(stripAnsiTui(buffer)) });
    }
  });

  ws.on('error', (err) => { finish({ status: 'error', output: capTail(denoiseInteractive(buffer), 8000), lastError: (err && err.message) || String(err) }); });
  ws.on('close', () => { if (!done) finish({ status: 'error', output: capTail(denoiseInteractive(buffer), 8000), lastError: 'pty-server connection closed' }); });

  function maybeInject() {
    if (injected || done) return;
    const now = Date.now();
    if (now - bootAt < MIN_BOOT_MS) return;
    if (now - lastDataAt < QUIET_MS) return;
    doInject();
  }

  // Timer catches the calm gap even when no further data arrives to drive
  // maybeInject; a hard deadline guarantees injection even if the TUI never goes
  // quiet (e.g. a blinking cursor / spinner keeps emitting output).
  injectTimer = setInterval(() => {
    if (injected || done) return;
    const now = Date.now();
    if (!bootAt || !ws || ws.readyState !== WebSocket.OPEN) return;
    const calm = now - bootAt >= MIN_BOOT_MS && now - lastDataAt >= QUIET_MS;
    const deadline = now - bootAt >= HARD_INJECT_MS;
    if (calm || deadline) {
      doInject();
    }
  }, 500);
  injectTimer.unref();

  // Completion poll: sentinel file first (clean JSON), marker-grace as fallback.
  pollTimer = setInterval(() => {
    if (done || !injected) return;
    if (opts.sentinelPath) {
      try {
        if (fs.existsSync(opts.sentinelPath)) {
          const content = fs.readFileSync(opts.sentinelPath, 'utf8');
          let parsed;
          try {
            const j = JSON.parse(content);
            parsed = { summary: j.summary || '', attentionItems: j.attentionItems || [], recommendations: j.recommendations || null };
          } catch { parsed = parseAgentResult(content); }
          finish({ status: 'completed', output: capTail(denoiseInteractive(buffer), 8000), parsed });
          return;
        }
      } catch { /* keep polling */ }
    }
    if (markerSeenAt && Date.now() - markerSeenAt >= MARKER_GRACE_MS) {
      finish({ status: 'completed', output: capTail(denoiseInteractive(buffer), 8000), parsed: parseAgentResult(stripAnsiTui(buffer)) });
    }
  }, 1000);
  pollTimer.unref();

  watchdog = setTimeout(() => {
    finish({ status: 'interrupted', output: capTail(denoiseInteractive(buffer), 8000), lastError: 'Watchdog timeout after ' + maxMs + 'ms' });
  }, maxMs);
  watchdog.unref();

  return { kill: () => finish({ status: 'interrupted', output: capTail(denoiseInteractive(buffer), 8000), lastError: 'Killed' }) };
}

const answersClaimed = new Set(); // finding ids whose answers are with a run that is still starting

async function runAgent(automationId, agentId, opts) {
  opts = opts || {};
  let data = readAutomations();
  const automation = data.automations.find(a => a.id === automationId);
  if (!automation) return;
  const agent = automation.agents.find(ag => ag.id === agentId);
  if (!agent) return;

  const key = automationId + ':' + agentId;
  if (runningAgents.has(key)) return;

  // Check concurrency limit (shared across loops and agents)
  const totalRunning = runningAgents.size;
  if (totalRunning >= (data.maxConcurrentRuns || 3)) {
    if (!agentQueue.some(q => q.automationId === automationId && q.agentId === agentId)) {
      agentQueue.push({ automationId, agentId });
    }
    return;
  }

  // Interactive runs are serialised: only one at a time. They drive the user's
  // single paired Chrome, so two concurrent interactive runs would collide.
  if (agent.sessionMode === 'interactive' && interactiveRunActive) {
    if (!agentQueue.some(q => q.automationId === automationId && q.agentId === agentId)) {
      agentQueue.push({ automationId, agentId });
    }
    return;
  }

  // Determine working directory
  let cwd = automation.projectPath;
  if (agent.isolation && agent.isolation.enabled) {
    if (!agent.isolation.clonePath || !fs.existsSync(agent.isolation.clonePath)) {
      agent.lastRunStatus = 'error';
      agent.lastError = 'Working directory not found — run setup again';
      writeAutomations(data);
      if (mainWindow) mainWindow.webContents.send('automations:agent-completed', {
        automationId, agentId, status: 'error', error: agent.lastError
      });
      return;
    }
    cwd = agent.isolation.clonePath;

    // Pre-run pull
    const pullResult = await preRunPull(cwd);
    if (pullResult.error) {
      agent.lastRunStatus = 'error';
      agent.lastError = pullResult.error;
      writeAutomations(data);
      if (mainWindow) mainWindow.webContents.send('automations:agent-completed', {
        automationId, agentId, status: 'error', error: agent.lastError
      });
      return;
    }
    // Re-read data after async pull
    data = readAutomations();
  }

  // Validate working directory
  if (!fs.existsSync(cwd)) {
    agent.lastRunStatus = 'error';
    agent.lastError = 'Working directory not found: ' + cwd;
    agent.enabled = false;
    writeAutomations(data);
    if (mainWindow) mainWindow.webContents.send('automations:agent-completed', {
      automationId, agentId, status: 'error', error: agent.lastError
    });
    return;
  }

  // Capacity gate: skip the run if any configured usage window is too full.
  // Each gate is per-agent; absent / null means no gate for that window.
  const sessionGate = agent.usageGate && typeof agent.usageGate.sessionMaxPct === 'number'
    ? agent.usageGate.sessionMaxPct
    : null;
  const weeklyGate = agent.usageGate && typeof agent.usageGate.weeklyMaxPct === 'number'
    ? agent.usageGate.weeklyMaxPct
    : null;
  if ((sessionGate != null || weeklyGate != null) && planUsageCache && planUsageCache.data) {
    const planData = planUsageCache.data;
    let skipReason = null;
    if (sessionGate != null && planData.five_hour && typeof planData.five_hour.utilization === 'number') {
      const util = planData.five_hour.utilization;
      if (util > sessionGate) {
        skipReason = 'Skipped: session usage ' + util.toFixed(1) + '% > gate ' + sessionGate + '%';
      }
    }
    if (!skipReason && weeklyGate != null && planData.seven_day && typeof planData.seven_day.utilization === 'number') {
      const util = planData.seven_day.utilization;
      if (util > weeklyGate) {
        skipReason = 'Skipped: weekly usage ' + util.toFixed(1) + '% > gate ' + weeklyGate + '%';
      }
    }
    if (skipReason) {
      const skipData = readAutomations();
      const skipAuto = skipData.automations.find(a => a.id === automationId);
      if (skipAuto) {
        const skipAgent = skipAuto.agents.find(ag => ag.id === agentId);
        if (skipAgent) {
          skipAgent.lastRunStatus = 'skipped';
          skipAgent.lastRunAt = new Date().toISOString();
          skipAgent.lastError = skipReason;
          writeAutomations(skipData);
        }
      }
      if (mainWindow) mainWindow.webContents.send('automations:agent-completed', {
        automationId, agentId, status: 'skipped', error: skipReason
      });
      return;
    }
  }

  // Mark as running
  const freshData1 = readAutomations();
  const freshAuto1 = freshData1.automations.find(a => a.id === automationId);
  if (freshAuto1) {
    const freshAgent1 = freshAuto1.agents.find(ag => ag.id === agentId);
    if (freshAgent1) {
      freshAgent1.currentRunStartedAt = new Date().toISOString();
      writeAutomations(freshData1);
    }
  }

  if (mainWindow) mainWindow.webContents.send('automations:agent-started', { automationId, agentId });

  const startedAt = new Date().toISOString();
  const outputChunks = [];
  const textChunks = [];

  let promptPrefix = '';
  if (agent.dbConnectionString && agent.dbReadOnly !== false) {
    promptPrefix = 'CRITICAL CONSTRAINT: This agent has READ-ONLY database access. You MUST NOT attempt to write, update, insert, delete, drop, rename, or modify any data in the database. This includes using $merge, $out, or any write stages in aggregation pipelines. Do NOT attempt to bypass this restriction by using shell commands (mongosh, mongo, etc.) or any other method. If the task requires writing to the database, report it as an attention item explaining what write would be needed, but do not perform it.\n\n';
  }
  let fullPrompt = promptPrefix + agent.prompt + AGENT_PROMPT_SUFFIX;

  // If passUpstreamContext is enabled, prepend upstream agents' summaries
  if (agent.passUpstreamContext && agent.runMode === 'run_after' && agent.runAfter && agent.runAfter.length > 0) {
    const upstreamParts = [];
    agent.runAfter.forEach(upstreamId => {
      const upstreamAgent = automation.agents.find(ag => ag.id === upstreamId);
      if (upstreamAgent) {
        let info = '';
        if (upstreamAgent.lastSummary) info = upstreamAgent.lastSummary;
        if (upstreamAgent.lastAttentionItems && upstreamAgent.lastAttentionItems.length > 0) {
          info += '\nAttention items: ' + upstreamAgent.lastAttentionItems.map(i => i.summary).join('; ');
        }
        if (info) upstreamParts.push('--- Output from "' + upstreamAgent.name + '" ---\n' + info);
      }
    });
    if (upstreamParts.length > 0) {
      fullPrompt = 'CONTEXT FROM UPSTREAM AGENTS:\n' + upstreamParts.join('\n\n') + '\n\n---\n\nYOUR TASK:\n' + fullPrompt;
    }
  }

  // --- MCP server selection (applies to both headless and interactive) ---
  // Resolve the effective allowlist: per-agent override, else per-project
  // default, else null = inherit ALL merged servers (today's behaviour).
  const projMcpDefault = (data.projectMcpDefaults && automation.projectPath)
    ? data.projectMcpDefaults[String(automation.projectPath).replace(/\\/g, '/')]
    : null;
  const mcpSelection = resolveMcpSelection(agent.mcpServers, projMcpDefault);

  // Derived MongoDB server + its read-only tool allowlist (unchanged shape).
  let mongoServer = null;
  let mongoAllowed = null;
  if (agent.dbConnectionString) {
    const mcpArgs = ['-y', 'mongodb-mcp-server@latest'];
    if (agent.dbReadOnly !== false) mcpArgs.push('--readOnly');
    mongoServer = {
      mongodb: { command: 'npx', args: mcpArgs, env: { MDB_MCP_CONNECTION_STRING: agent.dbConnectionString } }
    };
    if (agent.dbReadOnly !== false) {
      mongoAllowed = [
        'mcp__mongodb__find', 'mcp__mongodb__count', 'mcp__mongodb__collection-indexes',
        'mcp__mongodb__collection-schema', 'mcp__mongodb__collection-storage-size',
        'mcp__mongodb__db-stats', 'mcp__mongodb__explain', 'mcp__mongodb__export',
        'mcp__mongodb__list-collections', 'mcp__mongodb__list-databases',
        'mcp__mongodb__mongodb-logs', 'mcp__mongodb__list-knowledge-sources',
        'mcp__mongodb__search-knowledge',
        'Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch'
      ];
    }
  }

  // Per-run token keeps concurrent runs of the same agent from colliding on the
  // temp mcp-config / sentinel filenames.
  const runToken = Date.now() + '_' + crypto.randomBytes(4).toString('hex');
  let mcpOpts = null;
  let mcpConnectorsMissing = []; // warned/refreshed once the profile is resolved, below
  if (mcpSelection !== null) {
    // Scoped allowlist: strict config with ONLY the selected servers (+ mongo).
    const available = discoverProjectMcpServers(automation.projectPath);
    const scoped = filterMcpDefs(available, mcpSelection, mongoServer || null);
    const mcpConfigPath = path.join(AUTOMATIONS_RUNS_DIR, automationId + '_' + agentId + '_' + runToken + '_mcp.json');
    mcpOpts = { mcpConfig: scoped, mcpConfigPath, allowedTools: mongoAllowed, strictMcp: true };
    // Any selected claude.ai connector switches this run to allowlist mode
    // (non-strict + settings allowedMcpServers); otherwise stay strict as before.
    const allow = buildMcpAllowlist(mcpSelection, available, connectorUrlMap(), mongoServer || null);
    if (allow.hasConnectors) mcpOpts.allowedMcpServers = allow.entries;
    mcpConnectorsMissing = allow.missingConnectors || [];
  } else if (mongoServer) {
    // No allowlist: legacy additive mongo-only config (no --strict-mcp-config).
    const mcpConfigPath = path.join(AUTOMATIONS_RUNS_DIR, automationId + '_' + agentId + '_' + runToken + '_mcp.json');
    mcpOpts = { mcpConfig: { mcpServers: mongoServer }, mcpConfigPath, allowedTools: mongoAllowed, strictMcp: false };
  }

  // A manager rerunning one of its own agents passes its already-resolved
  // profile id explicitly, so the worker never re-resolves independently and
  // potentially lands on a different subscription than the manager that
  // triggered it (see runManager's rerun_agent/rerun_all action handling).
  const profile = opts.forcedProfileId
    ? resolveProfileFor({ columnProfileId: opts.forcedProfileId })
    : resolveProfileFor({ columnProfileId: automation.profileId, projectProfileId: getProjectProfileIdByPath(automation.projectPath) });
  const agentEnv = Object.assign({}, getAgentEndpointEnv(agent, automation.projectPath), profile.env);
  try {
    noteMissingConnectors(mcpConnectorsMissing, profile);
  } catch (e) {
    console.warn('[mcp] noteMissingConnectors failed:', e && e.message);
  }

  // Minted up front (not scraped from the event stream) so the run's
  // conversation is resumable even if it dies before emitting any event, and
  // so it's already in scope for finalizeAgentRun regardless of which branch
  // runs or how it terminates.
  const runSessionId = crypto.randomUUID();
  // Mirrors the guard inside spawnHeadlessClaude / buildInteractiveArgs: when
  // the agent's own extraArgs already carry --resume or --session-id, neither
  // spawn path actually pushes our minted id onto the CLI invocation (the
  // flags are mutually exclusive), so the run never happens under
  // runSessionId. Computed once here so every finalizeAgentRun call below
  // records the id that was actually used — never a phantom id that would
  // render a dead "Open conversation" button in the findings inbox.
  const agentExtraArgs = Array.isArray(agent.extraArgs) ? agent.extraArgs : [];
  const hasConflictingSessionFlag = agentExtraArgs.includes('--resume') || agentExtraArgs.includes('--session-id');
  const finalizedSessionId = hasConflictingSessionFlag ? null : runSessionId;

  // Answers to decisions this agent asked in a previous run, and its questions
  // that still wait for one — see lib/findings-resolution-injection.js. They
  // are stamped once the agent has them, so the same answer is never replayed
  // on a later run: the block's own header promises "since your last run", and
  // an automation handed a two-month-old answer as if it were new will
  // re-action it. A run that never starts leaves them for the next, and until
  // it is known which, no other run is given them. Best-effort: a
  // findings.json read/write failure must never block the run itself.
  let answersCollected = () => {};
  try {
    const pending = { version: 1, findings: readFindings().findings.filter(f => !answersClaimed.has(f.id)) };
    const { text, answerIds, questionIds } = promptBlocks(pending, automationId, agentId, automation.agents.map(ag => ag.id));
    if (text) {
      fullPrompt += text;
      answersCollected = claimAnswers(answersClaimed, answerIds, () => {
        try {
          writeFindings(FindingsStore.markQuestionsAsked(FindingsStore.markResolutionsDelivered(readFindings(), answerIds, new Date().toISOString()), questionIds));
        } catch (err) { console.error('[automations] failed to stamp delivered answers:', err); }
      });
    }
  } catch (err) {
    console.error('[automations] failed to build resolutions block:', err);
  }

  // --- Interactive scheduled run (opt-in) ---
  if (agent.sessionMode === 'interactive') {
    interactiveRunActive = true;
    const sentinelPath = path.join(AUTOMATIONS_RUNS_DIR, automationId + '_' + agentId + '_' + runToken + '.result.json');
    try { fs.unlinkSync(sentinelPath); } catch { /* not there yet — fine */ }
    const interactivePrompt = fullPrompt + interactiveSuffix(sentinelPath);
    const handle = spawnInteractiveScheduled(interactivePrompt, cwd, {
      sessionId: runSessionId,
      skipPermissions: !!agent.skipPermissions,
      model: agent.endpointModel || null,
      env: agentEnv,
      profileId: profile.id,
      mcpConfig: mcpOpts ? mcpOpts.mcpConfig : null,
      mcpConfigPath: mcpOpts ? mcpOpts.mcpConfigPath : null,
      strictMcp: mcpOpts ? mcpOpts.strictMcp : false,
      allowedMcpServers: mcpOpts ? mcpOpts.allowedMcpServers : undefined,
      extraArgs: Array.isArray(agent.extraArgs) ? agent.extraArgs : null,
      sentinelPath,
      maxDurationMs: (typeof agent.maxDurationMs === 'number' && agent.maxDurationMs > 0) ? agent.maxDurationMs : 600000,
      onText: (text) => {
        // De-noise per frame so the live buffer stays small and readable: a pure
        // TUI redraw / spinner frame collapses to '' and is dropped; only real
        // narration is kept and streamed to the UI.
        const clean = denoiseInteractive(text);
        if (!clean) return;
        textChunks.push(clean);
        if (mainWindow) mainWindow.webContents.send('automations:agent-output', { automationId, agentId, chunk: clean });
      },
      onPromptSent: () => answersCollected(true),
      onComplete: (result) => {
        answersCollected(false);
        finalizeAgentRun(automationId, agentId, key, {
          sessionMode: 'interactive',
          neverStarted: result.neverStarted,
          status: result.status || 'completed',
          exitCode: null,
          output: result.output || capTail(denoiseInteractive(textChunks.join('\n')), 8000),
          parsed: result.parsed || null,
          startedAt,
          lastError: result.lastError,
          cwd,
          profileId: profile.id,
          sessionId: finalizedSessionId
        });
      }
    });
    runningAgents.set(key, handle);
    agentLiveOutputBuffers.set(key, textChunks);
    return;
  }

  // --- Headless run (default, unchanged) ---
  let spawned;
  try {
    spawned = spawnHeadlessClaude(fullPrompt, cwd, {
      skipPermissions: !!agent.skipPermissions,
      mcpConfig: mcpOpts ? mcpOpts.mcpConfig : null,
      mcpConfigPath: mcpOpts ? mcpOpts.mcpConfigPath : null,
      allowedTools: mcpOpts ? mcpOpts.allowedTools : null,
      strictMcp: mcpOpts ? mcpOpts.strictMcp : false,
      allowedMcpServers: mcpOpts ? mcpOpts.allowedMcpServers : undefined,
      extraArgs: Array.isArray(agent.extraArgs) ? agent.extraArgs : null,
      env: agentEnv,
      profileId: profile.id,
      sessionId: runSessionId,
      onRaw: (raw) => { outputChunks.push(raw); },
      onText: (text) => {
        textChunks.push(text);
        if (mainWindow) mainWindow.webContents.send('automations:agent-output', { automationId, agentId, chunk: text });
      }
    });
  } catch (err) { // too long a prompt for a command line, say: without this the agent would count as running for ever
    answersCollected(false);
    finalizeAgentRun(automationId, agentId, key, { status: 'error', exitCode: null, output: '', startedAt, cwd, profileId: profile.id, sessionId: null, lastError: err.message });
    return;
  }
  const child = spawned.child;
  child.once('spawn', () => answersCollected(true));

  runningAgents.set(key, child);
  agentLiveOutputBuffers.set(key, textChunks);

  child.on('close', (exitCode) => {
    forgetBackgroundSession(child);
    spawned.cleanup();
    finalizeAgentRun(automationId, agentId, key, {
      status: exitCode === 0 ? 'completed' : 'error',
      exitCode,
      output: textChunks.join(''),
      costUsd: child.__costUsd,
      startedAt,
      cwd,
      profileId: profile.id,
      sessionId: finalizedSessionId
    });
  });

  child.on('error', (err) => {
    answersCollected(false);
    forgetBackgroundSession(child);
    spawned.cleanup();
    finalizeAgentRun(automationId, agentId, key, {
      status: 'error',
      exitCode: null,
      output: textChunks.join(''),
      startedAt,
      cwd,
      profileId: profile.id,
      sessionId: finalizedSessionId,
      neverStarted: !child.pid,
      lastError: err.message
    });
  });
}

function triggerDependentAgents(automationId, completedAgentId, completedStatus, data) {
  const automation = data ? data.automations.find(a => a.id === automationId) : null;
  if (!automation) return;

  automation.agents.forEach(agent => {
    if (agent.runMode !== 'run_after') return;
    if (!agent.enabled) return;
    if (!agent.runAfter || !agent.runAfter.includes(completedAgentId)) return;

    // Check if ALL upstream agents have completed
    const allUpstreamDone = agent.runAfter.every(upstreamId => {
      const upstream = automation.agents.find(ag => ag.id === upstreamId);
      if (!upstream) return true; // Missing upstream treated as complete
      return upstream.lastRunStatus && !upstream.currentRunStartedAt;
    });

    if (!allUpstreamDone) return;

    // Check if any upstream failed
    const anyFailed = agent.runAfter.some(upstreamId => {
      const upstream = automation.agents.find(ag => ag.id === upstreamId);
      return upstream && (upstream.lastRunStatus === 'error' || upstream.lastRunStatus === 'skipped');
    });

    if (anyFailed && !agent.runOnUpstreamFailure) {
      // Skip this agent and cascade the skip
      const freshData = readAutomations();
      const freshAuto = freshData.automations.find(a => a.id === automationId);
      if (freshAuto) {
        const freshAgent = freshAuto.agents.find(ag => ag.id === agent.id);
        if (freshAgent) {
          freshAgent.lastRunStatus = 'skipped';
          freshAgent.lastError = 'Upstream agent failed or was skipped';
          writeAutomations(freshData);
        }
        // Cascade skip to agents depending on this one
        triggerDependentAgents(automationId, agent.id, 'skipped', freshData);
      }
      if (mainWindow) mainWindow.webContents.send('automations:agent-completed', {
        automationId, agentId: agent.id, status: 'skipped'
      });
      return;
    }

    // All upstream done and either all succeeded or runOnUpstreamFailure is true
    runAgent(automationId, agent.id);
  });
}

async function runManager(automationId) {
  let data = readAutomations();
  const automation = data.automations.find(a => a.id === automationId);
  if (!automation) return;
  if (!automation.manager || !automation.manager.enabled) return;
  if (runningManagers.has(automationId)) return;

  const manager = automation.manager;
  let cwd = automation.projectPath;

  // Use isolated clone if configured
  if (manager.isolation && manager.isolation.enabled) {
    if (!manager.isolation.clonePath || !fs.existsSync(manager.isolation.clonePath)) {
      // Auto-setup clone for manager
      const baseDir = data.agentReposBaseDir || AGENTS_DIR_DEFAULT;
      const projectName = sanitiseDirSegment((automation.projectPath || '').split(/[/\\]/).pop());
      const automationDirName = sanitiseDirSegment(automation.name).toLowerCase();
      const clonePath = path.join(baseDir, projectName, '_manager-' + automationDirName);
      try { assertInsideParent(clonePath, baseDir); }
      catch (err) { console.error('[Manager] Refused clone path:', err.message); return; }

      if (!fs.existsSync(clonePath)) {
        // Clone the repo
        let remoteUrl = '';
        try {
          remoteUrl = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: automation.projectPath, encoding: 'utf8' }).trim();
        } catch {
          remoteUrl = automation.projectPath;
        }
        fs.mkdirSync(path.dirname(clonePath), { recursive: true });
        try {
          execFileSync('git', ['clone', '--', remoteUrl, clonePath], { encoding: 'utf8', stdio: 'pipe', timeout: 120000 });
        } catch (e) {
          console.error('[Manager] Clone failed:', e.message);
          // Fall back to project path
          cwd = automation.projectPath;
        }
      }

      if (fs.existsSync(clonePath)) {
        // Update the stored clone path
        const freshCloneData = readAutomations();
        const freshCloneAuto = freshCloneData.automations.find(a => a.id === automationId);
        if (freshCloneAuto && freshCloneAuto.manager) {
          freshCloneAuto.manager.isolation.clonePath = clonePath;
          writeAutomations(freshCloneData);
        }
        cwd = clonePath;
      }
    } else {
      cwd = manager.isolation.clonePath;
    }

    // Pre-run pull if using isolated clone
    if (cwd !== automation.projectPath) {
      const pullResult = await preRunPull(cwd);
      if (pullResult.error) {
        console.error('[Manager] Pre-run pull failed:', pullResult.error);
        // Continue anyway — stale code is better than no investigation
      }
      data = readAutomations(); // Re-read after async
    }
  }

  if (!fs.existsSync(cwd)) return;

  // Build the prompt
  const pipelineReport = buildPipelineReport(automation, manager.includeFullOutput);
  const retriesUsed = managerRetryCounters.get(automationId) || 0;
  let prompt = MANAGER_PROMPT_TEMPLATE
    .replace('{name}', automation.name)
    .replace('{pipelineReport}', pipelineReport)
    .replace('{maxRetries}', String(manager.maxRetries || 1))
    .replace('{retriesUsed}', String(retriesUsed))
    .replace('{customPrompt}', manager.prompt || '');

  // Update state
  const freshData = readAutomations();
  const freshAuto = freshData.automations.find(a => a.id === automationId);
  if (freshAuto && freshAuto.manager) {
    freshAuto.manager.lastRunAt = new Date().toISOString();
    freshAuto.manager.lastRunStatus = 'running';
    freshAuto.manager.needsHuman = false;
    freshAuto.manager.humanContext = null;
    writeAutomations(freshData);
  }

  if (mainWindow) mainWindow.webContents.send('automations:manager-started', { automationId });

  const startedAt = new Date().toISOString();
  const textChunks = [];

  const args = ['--print', prompt, '--output-format', 'stream-json', '--verbose'];
  if (manager.skipPermissions) args.push('--dangerously-skip-permissions');

  // Database MCP config (same pattern as agents)
  let mcpConfigPath = null;
  if (manager.dbConnectionString) {
    const mcpArgs = ['-y', 'mongodb-mcp-server@latest'];
    if (manager.dbReadOnly !== false) mcpArgs.push('--readOnly');
    const mcpConfig = {
      mcpServers: {
        mongodb: {
          command: 'npx',
          args: mcpArgs,
          env: { MDB_MCP_CONNECTION_STRING: manager.dbConnectionString }
        }
      }
    };
    mcpConfigPath = path.join(AUTOMATIONS_RUNS_DIR, automationId + '_manager_mcp.json');
    fs.mkdirSync(path.dirname(mcpConfigPath), { recursive: true });
    fs.writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig), 'utf8');
    args.push('--mcp-config', mcpConfigPath);

    if (manager.dbReadOnly !== false) {
      const allowedTools = [
        'mcp__mongodb__find', 'mcp__mongodb__count', 'mcp__mongodb__collection-indexes',
        'mcp__mongodb__collection-schema', 'mcp__mongodb__collection-storage-size',
        'mcp__mongodb__db-stats', 'mcp__mongodb__explain', 'mcp__mongodb__export',
        'mcp__mongodb__list-collections', 'mcp__mongodb__list-databases',
        'mcp__mongodb__mongodb-logs', 'mcp__mongodb__list-knowledge-sources',
        'mcp__mongodb__search-knowledge',
        'Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch'
      ];
      args.push('--allowedTools', allowedTools.join(','));
    }
  }

  // Resolved once, up front, so every worker this manager re-triggers below can
  // be pinned to the SAME profile via forcedProfileId — an unset worker would
  // otherwise re-resolve independently and could land on a different
  // subscription than the manager that's driving it, burning two at once.
  const managerProfile = resolveProfileFor({ columnProfileId: automation.profileId, projectProfileId: getProjectProfileIdByPath(automation.projectPath) });
  const managerEndpointEnv = Object.assign({}, getProjectEndpointEnvByPath(automation.projectPath), managerProfile.env);
  const child = spawn(getClaudePath(), args, {
    cwd: cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, managerEndpointEnv)
  });

  runningManagers.set(automationId, child);
  managerLiveOutputBuffers.set(automationId, textChunks);

  let streamBuffer = '';
  child.stdout.on('data', (chunk) => {
    const raw = chunk.toString();
    streamBuffer += raw;
    const lines = streamBuffer.split('\n');
    streamBuffer = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const evt = JSON.parse(line);
        if (evt && evt.session_id) rememberBackgroundSession(evt.session_id, child, managerProfile.id);
        const cost = costOf(evt);
        if (cost !== null) child.__costUsd = cost;
        let text = '';
        if (evt.type === 'assistant' && evt.message && evt.message.content) {
          evt.message.content.forEach(block => { if (block.type === 'text') text += block.text; });
        } else if (evt.type === 'content_block_delta' && evt.delta && evt.delta.type === 'text_delta') {
          text = evt.delta.text;
        } else if (evt.type === 'result' && evt.result) {
          if (typeof evt.result === 'string') text = evt.result;
          else if (Array.isArray(evt.result)) evt.result.forEach(block => { if (block.type === 'text') text += block.text; });
        }
        if (text) {
          textChunks.push(text);
          if (mainWindow) mainWindow.webContents.send('automations:manager-output', { automationId, chunk: text });
        }
      } catch { /* skip */ }
    }
  });

  child.stderr.on('data', (chunk) => {
    textChunks.push(chunk.toString());
    if (mainWindow) mainWindow.webContents.send('automations:manager-output', { automationId, chunk: chunk.toString() });
  });

  let startFailed = false; // 'close' comes after 'error' too
  child.on('close', (exitCode) => {
    runningManagers.delete(automationId);
    managerLiveOutputBuffers.delete(automationId);
    forgetBackgroundSession(child);
    if (mcpConfigPath) try { fs.unlinkSync(mcpConfigPath); } catch { /* ignore */ }

    const completedAt = new Date().toISOString();
    const displayOutput = textChunks.join('');
    const parsed = parseManagerResult(displayOutput);

    // Save manager run history
    const managerRunDir = path.join(AUTOMATIONS_RUNS_DIR, automationId, '_manager');
    if (!fs.existsSync(managerRunDir)) fs.mkdirSync(managerRunDir, { recursive: true });
    const runFilename = new Date(startedAt).toISOString().replace(/[:.]/g, '-') + '.json';
    const runData = {
      startedAt, completedAt,
      durationMs: new Date(completedAt).getTime() - new Date(startedAt).getTime(),
      exitCode, status: exitCode === 0 ? 'completed' : 'error',
      summary: parsed.summary, output: displayOutput.substring(0, 50000),
      attentionItems: parsed.attentionItems, actions: parsed.actions,
      needsHuman: parsed.needsHuman, humanContext: parsed.humanContext,
      costUsd: typeof child.__costUsd === 'number' ? child.__costUsd : null
    };
    try { fs.writeFileSync(path.join(managerRunDir, runFilename), JSON.stringify(runData, null, 2), 'utf8'); } catch { /* ignore */ }

    // Execute actions
    let actionsExecuted = false;
    if (parsed.actions && parsed.actions.length > 0 && !parsed.needsHuman) {
      const currentRetries = managerRetryCounters.get(automationId) || 0;
      const maxRetries = (automation.manager && automation.manager.maxRetries) || 1;

      parsed.actions.forEach(action => {
        if (action.type === 'rerun_agent' && action.agentId) {
          if (currentRetries < maxRetries) {
            managerRetryCounters.set(automationId, currentRetries + 1);
            runAgent(automationId, action.agentId, { forcedProfileId: managerProfile.id });
            actionsExecuted = true;
          } else {
            // Exceeded retries — escalate
            parsed.needsHuman = true;
            parsed.humanContext = (parsed.humanContext || '') + '\nMax retries (' + maxRetries + ') reached for agent re-runs. Manual intervention needed.';
          }
        } else if (action.type === 'rerun_all') {
          if (currentRetries < maxRetries) {
            managerRetryCounters.set(automationId, currentRetries + 1);
            const freshD = readAutomations();
            const freshA = freshD.automations.find(a => a.id === automationId);
            if (freshA) {
              freshA.agents.forEach(ag => {
                if (ag.enabled && ag.runMode === 'independent') runAgent(automationId, ag.id, { forcedProfileId: managerProfile.id });
              });
            }
            actionsExecuted = true;
          } else {
            parsed.needsHuman = true;
            parsed.humanContext = (parsed.humanContext || '') + '\nMax retries (' + maxRetries + ') reached. Manual intervention needed.';
          }
        }
      });
    }

    // Update manager state
    const finalData = readAutomations();
    const finalAuto = finalData.automations.find(a => a.id === automationId);
    if (finalAuto && finalAuto.manager) {
      finalAuto.manager.lastRunAt = completedAt;
      finalAuto.manager.lastSummary = parsed.summary || null;

      if (exitCode !== 0) {
        finalAuto.manager.lastRunStatus = 'error';
        finalAuto.manager.needsHuman = true;
        finalAuto.manager.humanContext = 'Manager process exited with code ' + exitCode;
      } else if (parsed.needsHuman) {
        finalAuto.manager.lastRunStatus = 'escalated';
        finalAuto.manager.needsHuman = true;
        finalAuto.manager.humanContext = parsed.humanContext;
      } else if (actionsExecuted) {
        finalAuto.manager.lastRunStatus = 'acted';
        // Don't clear retry counter — it resets on next fresh pipeline trigger
      } else {
        finalAuto.manager.lastRunStatus = 'resolved';
        managerRetryCounters.delete(automationId);
      }
      writeAutomations(finalData);
    }

    if (!startFailed) shareManagerResult(finalAuto, parsed);
    if (!startFailed) noteRunCost(finalAuto, typeof child.__costUsd === 'number' ? child.__costUsd : null);

    // Notify renderer
    if (mainWindow) {
      mainWindow.webContents.send('automations:manager-completed', {
        automationId,
        status: finalAuto ? finalAuto.manager.lastRunStatus : 'error',
        summary: parsed.summary,
        needsHuman: parsed.needsHuman,
        humanContext: parsed.humanContext,
        actions: parsed.actions
      });

      // Windows notification + flash if needs human
      if (parsed.needsHuman) {
        mainWindow.flashFrame(true);
        sendManagerNotification(automation, parsed.summary);
      }
    }
  });

  child.on('error', (err) => {
    startFailed = true;
    runningManagers.delete(automationId);
    forgetBackgroundSession(child);
    if (mcpConfigPath) try { fs.unlinkSync(mcpConfigPath); } catch { /* ignore */ }
    const errData = readAutomations();
    const errAuto = errData.automations.find(a => a.id === automationId);
    if (errAuto && errAuto.manager) {
      errAuto.manager.lastRunStatus = 'error';
      errAuto.manager.needsHuman = true;
      errAuto.manager.humanContext = 'Manager failed to start: ' + err.message;
      writeAutomations(errData);
      shareResult(errAuto, { agent: 'Manager', status: 'error', error: err.message, finishedAt: new Date().toISOString() });
    }
    if (mainWindow) {
      mainWindow.webContents.send('automations:manager-completed', {
        automationId, status: 'error', needsHuman: true, summary: err.message
      });
      mainWindow.flashFrame(true);
      sendManagerNotification(automation, 'Manager failed: ' + err.message);
    }
  });
}

const pipelineCompleteTimers = {};

function checkPipelineComplete(automationId) {
  clearTimeout(pipelineCompleteTimers[automationId]);
  pipelineCompleteTimers[automationId] = setTimeout(() => {
    const data = readAutomations();
    const automation = data.automations.find(a => a.id === automationId);
    if (!automation) return;
    if (!automation.manager || !automation.manager.enabled) return;
    if (runningManagers.has(automationId)) return;

    // Check all agents are in terminal state
    const allDone = automation.agents.every(ag => !ag.currentRunStartedAt);
    const anyRan = automation.agents.some(ag => ag.lastRunStatus);
    if (!allDone || !anyRan) return;

    const anyFailed = automation.agents.some(ag =>
      ag.lastRunStatus === 'error' || ag.lastRunStatus === 'skipped'
    );

    if (automation.manager.triggerOn === 'always' ||
        (automation.manager.triggerOn === 'failure' && anyFailed)) {
      runManager(automationId);
    }
  }, 2000);
}

function hasCyclicDependencies(agents) {
  const visited = new Set();
  const inStack = new Set();

  function dfs(agentId) {
    if (inStack.has(agentId)) return true; // Cycle found
    if (visited.has(agentId)) return false;
    visited.add(agentId);
    inStack.add(agentId);

    const agent = agents.find(ag => ag.id === agentId);
    if (agent && agent.runAfter) {
      for (const upstreamId of agent.runAfter) {
        if (dfs(upstreamId)) return true;
      }
    }

    inStack.delete(agentId);
    return false;
  }

  for (const agent of agents) {
    if (dfs(agent.id)) return true;
  }
  return false;
}

let schedulerTimer = null;

function startAutomationScheduler() {
  // Startup recovery: clear stale "running" states in automations
  const data = readAutomations();
  let changed = false;
  data.automations.forEach(automation => {
    automation.agents.forEach(agent => {
      if (agent.currentRunStartedAt) {
        agent.currentRunStartedAt = null;
        agent.lastRunStatus = 'interrupted';
        agent.lastError = 'App closed during run';
        changed = true;
      }
    });
  });
  if (changed) writeAutomations(data);

  // Also clean up legacy loop states
  if (fs.existsSync(LOOPS_FILE)) {
    try {
      const loopData = JSON.parse(fs.readFileSync(LOOPS_FILE, 'utf8'));
      let loopChanged = false;
      (loopData.loops || []).forEach(loop => {
        if (loop.currentRunStartedAt) {
          loop.currentRunStartedAt = null;
          loop.lastRunStatus = 'interrupted';
          loopChanged = true;
        }
      });
      if (loopChanged) fs.writeFileSync(LOOPS_FILE, JSON.stringify(loopData, null, 2), 'utf8');
    } catch { /* ignore */ }
  }

  // Run agents scheduled as app_startup
  setTimeout(() => {
    const startupData = readAutomations();
    if (!startupData.globalEnabled) return;
    const now = new Date();
    if (!isWithinRunWindow(startupData.runWindow, now)) return;
    const todayStr = now.toDateString();
    startupData.automations.forEach(automation => {
      if (!automation.enabled) return;
      if (!isWithinRunWindow(automation.runWindow, now)) return;
      automation.agents.forEach(agent => {
        if (!agent.enabled) return;
        if (agent.runMode === 'run_after') return;
        if (!agent.schedule || agent.schedule.type !== 'app_startup') return;

        if (agent.firstStartOnly && agent.lastRunAt) {
          const lastRunDate = new Date(agent.lastRunAt).toDateString();
          if (lastRunDate === todayStr) return;
        }
        runAgent(automation.id, agent.id);
      });
    });
  }, 5000);

  // Check every 30 seconds
  schedulerTimer = setInterval(() => {
    const autoData = readAutomations();
    if (!autoData.globalEnabled) return;
    const now = Date.now();
    autoData.automations.forEach(automation => {
      if (!automation.enabled) return;
      automation.agents.forEach(agent => {
        if (shouldRunAgent(autoData, automation, agent, now)) {
          runAgent(automation.id, agent.id);
        }
      });
    });
  }, 30000);
}

function stopAutomationScheduler() {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }

  // Kill running agents
  runningAgents.forEach((child) => {
    try { child.kill(); } catch { /* ignore */ }
  });
  runningAgents.clear();

  // Kill running managers
  runningManagers.forEach((child) => {
    try { child.kill(); } catch { /* ignore */ }
  });
  runningManagers.clear();

  // Mark all running agents as interrupted
  const data = readAutomations();
  let changed = false;
  data.automations.forEach(automation => {
    automation.agents.forEach(agent => {
      if (agent.currentRunStartedAt) {
        agent.currentRunStartedAt = null;
        agent.lastRunStatus = 'interrupted';
        agent.lastError = 'App closed during run';
        changed = true;
      }
    });
  });
  if (changed) writeAutomations(data);
}

// --- Tray ---

function createTray() {
  const iconFile = process.platform === 'win32' ? 'icon-tray.ico' : 'icon-tray.png';
  const iconPath = app.isPackaged
    ? path.join(process.resourcesPath, 'app.asar.unpacked', iconFile)
    : path.join(__dirname, iconFile);
  const trayIcon = nativeImage.createFromPath(iconPath);
  // Per-platform sizing: macOS menu bar wants 18x18 templates; KDE / GNOME
  // legacy tray prefers 22x22; Windows scales the .ico automatically. Picking
  // a sane Linux default avoids a giant icon on KDE Plasma.
  let sized = trayIcon;
  if (process.platform === 'darwin') sized = trayIcon.resize({ width: 18, height: 18 });
  else if (process.platform === 'linux') sized = trayIcon.resize({ width: 22, height: 22 });
  tray = new Tray(sized);
  tray.setToolTip('Claudes');

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Show Claudes',
      click: () => {
        if (mainWindow) {
          revealWindow(mainWindow);
        }
      }
    },
    {
      label: 'Open Findings',
      click: () => {
        createFindingsStickyWindow();
      }
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);

  tray.setContextMenu(contextMenu);
  tray.on('double-click', () => {
    if (mainWindow) {
      revealWindow(mainWindow);
    }
  });
}

// --- New chats asked for from outside (see lib/new-chat.js) ---

const REQUESTS_DIR = path.join(CONFIG_DIR, 'requests');
const newChatsAsked = new Map(); // id -> { sender, answer }, until the window says how it went

async function startNewChat(id) {
  if (newChatsAsked.has(id) || fs.existsSync(path.join(REQUESTS_DIR, id + '.done.json'))) return; // on its way, or answered
  const file = path.join(REQUESTS_DIR, id + '.json');
  let why;
  try {
    const size = fs.statSync(file).size;
    const text = size > 65536 ? '' : fs.readFileSync(file, 'utf8');
    fs.unlinkSync(file); // used once
    const asked = readNewChat(text, readConfig().projects);
    why = asked.why;
    if (!why) {
      // Its own window if it's popped out: the main window doesn't have its chats.
      const win = asked.project.poppedOut ? popoutWindows.get(asked.project.path) : mainWindow;
      if (newChatsAsked.size) why = 'Claudes is still opening the last chat.';
      else if (!win || win.isDestroyed()) why = "That project's window is not open.";
      else {
        why = await new Promise((resolve) => {
          const contents = win.webContents;
          const closed = () => answer('The window was closed before the chat opened.');
          const answer = (w) => { clearTimeout(late); contents.removeListener('destroyed', closed); resolve(w); };
          const late = setTimeout(() => answer('Claudes took too long to open the chat. It may still appear.'), 60000);
          contents.once('destroyed', closed);
          newChatsAsked.set(id, { sender: contents, answer });
          revealWindow(win);
          contents.send('chat:new', { id, projectPath: asked.project.path, message: asked.message, send: asked.send === true });
        });
      }
    }
  } catch (err) {
    console.error('[new-chat]', err && err.message);
    why = 'The request could not be read.';
  }
  newChatsAsked.delete(id);
  try { fs.writeFileSync(path.join(REQUESTS_DIR, id + '.done.json'), JSON.stringify(why ? { ok: false, why } : { ok: true })); } catch { /* nobody to tell */ }
}

function newChatAnswered(event, result) {
  const asked = result && newChatsAsked.get(result.id);
  if (asked && asked.sender === event.sender) asked.answer(typeof result.why === 'string' ? result.why : null);
}
// --- End of new chats ---

ipcMain.on('chat:new-done', newChatAnswered);

// "Pass this on": the same new chat, asked for from inside, so it has the same checks and limits. Typed in, never sent.
ipcMain.handle('chat:passOn', async (event, asked) => {
  const id = crypto.randomUUID();
  try {
    fs.mkdirSync(REQUESTS_DIR, { recursive: true });
    fs.writeFileSync(path.join(REQUESTS_DIR, id + '.json'), JSON.stringify({ project: asked && asked.project, message: asked && asked.message }));
  } catch { return 'The chat could not be started.'; }
  await startNewChat(id);
  const done = path.join(REQUESTS_DIR, id + '.done.json');
  try { const r = JSON.parse(fs.readFileSync(done, 'utf8')); fs.rmSync(done, { force: true }); return r.ok ? null : r.why; } catch { return 'The chat could not be started.'; }
});

// --answer=<id>: the answer to a question a chat is asking, given in another program (lib/chat-questions.js). The window that has the
// chat presses the keys. What came of it goes in <id>.done.json: { ok } or why not, "changed", "part", "closed" or "unreadable".
const answersGiven = new Set();
ipcMain.handle('chat:still-asking', (_event, chat, question) => !!questionsStore && Object.hasOwn(questionsStore.chats, String(chat)) && questionsStore.chats[chat].id === question);
async function answerQuestion(id) {
  if (answersGiven.has(id)) return;
  answersGiven.add(id);
  const file = path.join(REQUESTS_DIR, id + '.json');
  let why = 'unreadable';
  try {
    const text = fs.statSync(file).size > 65536 ? '' : fs.readFileSync(file, 'utf8');
    fs.unlinkSync(file); // used once
    const asked = JSON.parse(text), chats = questionsStore ? questionsStore.chats : {};
    const now = asked && typeof asked.chat === 'string' && Object.hasOwn(chats, asked.chat) ? chats[asked.chat] : null;
    if (!now || now.id !== asked.question) why = 'changed';
    else if (keysFor(now.questions, asked.answers)) {
      // Only these have chats. One that closes before it has said it hasn't got this one may have had it.
      const windows = [mainWindow, ...popoutWindows.values()].filter((w) => w && !w.isDestroyed());
      why = await new Promise((resolve) => {
        let without = 0;
        const shut = () => end('part');
        const answered = (_event, r) => {
          if (!r || r.id !== id) return;
          if (!r.none) end(typeof r.why === 'string' ? r.why : null);
          else if (++without === windows.length) end('closed');
        };
        const late = setTimeout(() => end('part'), 45000);
        const end = (w) => { clearTimeout(late); ipcMain.removeListener('chat:answer-done', answered); windows.forEach((one) => { try { one.removeListener('closed', shut); } catch { /* gone */ } }); resolve(w); };
        ipcMain.on('chat:answer-done', answered);
        windows.forEach((w) => { try { w.once('closed', shut); w.webContents.send('chat:answer', { id, chat: asked.chat, question: now.id, questions: now.questions, answers: asked.answers }); } catch { without++; } });
        if (without === windows.length) end('closed');
      });
      if ((!why || why === 'closed') && questionsStore.chats[asked.chat] === now) questionOver(asked.chat);
    }
  } catch (err) { console.error('[answer]', err && err.message); }
  try { fs.writeFileSync(path.join(REQUESTS_DIR, id + '.done.json'), JSON.stringify(why ? { ok: false, why } : { ok: true })); } catch { /* nobody to tell */ }
}

// --- App Lifecycle ---

// In dev mode (not packaged), skip single-instance lock so dev can run alongside production
const isDev = !app.isPackaged;
const gotLock = isDev || app.requestSingleInstanceLock();
const answerNobodyHas = gotLock && parseAnswer(process.argv);
if (!gotLock) {
  app.quit();
} else if (answerNobodyHas || parsePutAway(process.argv)) {
  // Asked of a Claudes that isn't running, so there's no such chat to answer or put away, and no reason to open.
  if (answerNobodyHas) {
    try { fs.rmSync(path.join(REQUESTS_DIR, answerNobodyHas + '.json'), { force: true }); fs.writeFileSync(path.join(REQUESTS_DIR, answerNobodyHas + '.done.json'), JSON.stringify({ ok: false, why: 'closed' })); } catch { /* nobody to tell */ }
  }
  app.exit(0);
} else {
  if (!isDev) {
    app.on('second-instance', (_event, argv) => {
      const newChatId = parseNewChat(argv);
      if (newChatId) { startNewChat(newChatId); return; }
      const answerId = parseAnswer(argv);
      if (answerId) { answerQuestion(answerId); return; } // and nothing comes forward
      // --put-away=<id>: whoever asked is somewhere else, so nothing comes forward.
      const doneWith = parsePutAway(argv);
      if (doneWith) {
        BrowserWindow.getAllWindows().forEach((w) => { try { w.webContents.send('chat:put-away', doneWith); } catch { /* closing */ } });
        return;
      }
      // --open-chat=<id>: every window is asked, because a popped-out project's columns live in
      // its own window. The one that has the chat brings it forward. Asked before the main window
      // comes forward, as its focus would otherwise read out a reply nobody clicked on.
      const chatId = parseOpenChat(argv);
      if (chatId) {
        BrowserWindow.getAllWindows().forEach((w) => { try { w.webContents.send('chat:open', chatId); } catch { /* closing */ } });
      }
      // --open-automation=<id>: its page, which only the main window has.
      const automationId = parseOpenAutomation(argv);
      if (automationId && mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('automation:open', automationId);
      // --open-run=...: the same page, at one run of one agent.
      const run = parseOpenRun(argv);
      if (run && mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('automation:open', run.automationId, { agentKey: run.agentId, runKey: run.startedAt });
      if (mainWindow) {
        revealWindow(mainWindow);
      }
    });
  }

  app.whenReady().then(async () => {
    seedAuthorizedProjectRoots(); // authorize pre-existing project roots BEFORE the renderer can persist new ones
    reconcileInterruptedHeadlessRuns();
    noQuestions();
    setTimeout(prunePastedImages, 60 * 1000).unref();
    setTimeout(pruneTextViewImages, 60 * 1000).unref();
    await startPtyServer();
    startHookServer();
    createTray();
    createWindow();
    // Codex is a progressive enhancement. Bring up the terminal/window first;
    // the bounded app-server connection and private sidecar configuration run
    // in the background and prepare/catalog IPC awaits this same promise.
    ensureCodexAppServer().catch((error) => diagLog('[codex-bridge] async startup failed:', error && error.message));
    setupAutoUpdater();
    migrateLoopsToAutomations();
    sweepMcpTmp();
    startAutomationScheduler();
    probeHeadroom(); // one-shot: cache whether the `headroom` CLI is available

    const cfg = readConfig();
    // Zombie-popout guard: `poppedOut: true` is intentionally preserved across
    // a clean quit so popouts re-open on next launch. But if the previous run
    // ended dirty (crash, taskkill, Windows shutdown without before-quit), the
    // flags stay set forever and we'd resurrect popouts the user never had —
    // appearing as duplicate windows. We mark cleanShutdown=true in before-quit;
    // if it isn't true here, treat any popped-out flags as stale and clear them.
    if (cfg.cleanShutdown !== true) {
      let cleared = 0;
      for (const p of cfg.projects) {
        if (p && p.poppedOut) { p.poppedOut = false; cleared++; }
      }
      if (cleared > 0) console.log('[startup] dirty shutdown detected — cleared', cleared, 'stale poppedOut flag(s)');
    }
    cfg.cleanShutdown = false; // re-arm; before-quit flips it back to true
    if (!cfg._recovered) {
      try { writeConfig(cfg); } catch (err) { console.error('writeConfig (shutdown marker) failed:', err); }
    } else {
      console.error('[config] skipping startup rewrite — config was recovered/defaulted this boot');
    }
    // Spin up sync watchers for any project that already has sync enabled
    // from a previous session.
    try { reapplySyncFromConfig(cfg); } catch (err) { console.error('sync boot failed:', err); }
    for (const p of cfg.projects) {
      if (p && p.poppedOut) {
        createProjectWindow(p.path);
      }
    }

    // 'shutdown' is linux/darwin only; win32 uses the window 'session-end' event.
    if (HOOK_POLICY.restoreOnQuit && process.platform !== 'win32') {
      powerMonitor.on('shutdown', restoreInstalledHooksOnQuit);
    }

    powerMonitor.on('resume', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('power:resume');
      }
      for (const win of popoutWindows.values()) {
        if (!win.isDestroyed()) win.webContents.send('power:resume');
      }
    });
  });

  app.on('activate', () => {
    if (mainWindow) {
      revealWindow(mainWindow);
      if (process.platform === 'darwin') {
        app.dock.show();
      }
    }
  });
}

// SIGTERM → 2s → SIGKILL. node-pty children of the pty-server can occasionally
// ignore a polite SIGTERM (e.g. a Claude CLI mid-write to a foreign PTY).
// Without escalation the parent Electron process waits forever on quit.
function killPtyServer() {
  if (!ptyServerProcess || ptyServerProcess.killed) return;
  const child = ptyServerProcess;
  const pid = child.pid;
  diagLog('[quit] killPtyServer: SIGTERM ->', pid);
  try { child.kill('SIGTERM'); } catch (e) { diagLog('[quit] SIGTERM threw:', e && e.message); }
  setTimeout(() => {
    if (child.killed) {
      diagLog('[quit] pty-server', pid, 'already gone, SIGKILL not needed');
      return;
    }
    diagLog('[quit] pty-server', pid, 'still alive after 2s — SIGKILL');
    try { child.kill('SIGKILL'); } catch (e) { diagLog('[quit] SIGKILL threw:', e && e.message); }
  }, 2000).unref();
}

app.on('window-all-closed', () => {
  // On close-to-tray, windows are hidden not closed, so this only fires on actual quit
  if (process.platform !== 'darwin') {
    stopAutomationScheduler();
    killPtyServer();
    app.quit();
  }
});

app.on('before-quit', () => {
  const t0 = Date.now();
  const step = (label) => diagLog('[quit] +' + (Date.now() - t0) + 'ms ' + label);
  step('before-quit: start');
  isQuitting = true;
  step('popouts close: ' + popoutWindows.size);
  for (const win of popoutWindows.values()) {
    if (!win.isDestroyed()) {
      try { win.close(); } catch {}
    }
  }
  step('flushPendingConfig');
  flushPendingConfig();
  // Mark this as a clean shutdown so startup doesn't treat poppedOut flags as
  // stale. Must happen AFTER flushPendingConfig so we don't clobber pending
  // config writes; we read the freshly-flushed copy and write the flag.
  try {
    const finalCfg = readConfig();
    if (!finalCfg._recovered) {
      finalCfg.cleanShutdown = true;
      writeConfig(finalCfg);
      step('cleanShutdown marker set');
    } else {
      step('cleanShutdown marker skipped — config was recovered/defaulted');
    }
  } catch (err) {
    diagLog('[quit] cleanShutdown marker write failed:', err && err.message);
  }
  step('flushPendingStickyNotes');
  flushPendingStickyNotes();
  step('stopAutomationScheduler');
  stopAutomationScheduler();
  step('clawdTails clear: ' + clawdTails.size);
  clawdTails.clear();
  step('stopHeadroomProxyProcess');
  _headroomShuttingDown = true;    // block any in-flight watchdog restart from respawning the proxy
  stopHeadroomWatchdog();          // stop supervising before we intentionally kill the proxy
  stopHeadroomProxyProcess();
  step('codexAppServer.stop');
  if (codexAppServer) {
    codexAppServer.stop();
    codexAppServer = null;
    codexBridgeRemoteUrl = '';
  }
  if (codexStartingService) {
    codexStartingService.stop();
    codexStartingService = null;
  }
  step('killPtyServer');
  killPtyServer();
  // The hook server's listening socket keeps the event loop alive; close it
  // so Electron can actually exit instead of hanging in 'will-quit'. Flip the
  // quitting flag and clear the supervisor timers first so the 'close' below
  // doesn't trigger a respawn and no heartbeat/restart keeps the loop alive.
  hookServerQuitting = true;
  if (hookServerRestartTimer) { try { clearTimeout(hookServerRestartTimer); } catch {} hookServerRestartTimer = null; }
  if (hookServerHeartbeat) { try { clearInterval(hookServerHeartbeat); } catch {} hookServerHeartbeat = null; }
  if (hookServer) {
    step('hookServer.closeAllConnections + close');
    try { if (typeof hookServer.closeAllConnections === 'function') hookServer.closeAllConnections(); } catch (e) { diagLog('[quit] closeAllConnections threw:', e && e.message); }
    try { hookServer.close(() => step('hookServer: close callback')); } catch (e) { diagLog('[quit] hookServer.close threw:', e && e.message); }
    hookServer = null;
  }
  step('restoreInstalledHooks');
  restoreInstalledHooksOnQuit();
  step('FS_WATCHERS close: ' + FS_WATCHERS.size);
  step('before-quit: done');
});

app.on('will-quit', () => { diagLog('[quit] will-quit fired'); if (gotLock) noQuestions(); });
app.on('quit', () => { diagLog('[quit] quit fired'); });

// Renderer/child-process death and blocked-unload capture — classic culprits
// behind "Cmd+Q (or Alt+F4) hangs and I have to Force Quit". Cross-platform.
app.on('render-process-gone', (_event, _wc, details) => {
  diagLog('[crash] render-process-gone:', JSON.stringify(details));
});
app.on('child-process-gone', (_event, details) => {
  diagLog('[crash] child-process-gone:', JSON.stringify(details));
});
app.on('web-contents-created', (_event, wc) => {
  wc.on('will-prevent-unload', () => {
    // A beforeunload handler returning falsy will block quit. Log it,
    // don't override — we want to know if it's happening.
    diagLog('[quit] will-prevent-unload fired on wc id=' + wc.id + ' url=' + wc.getURL());
  });
  wc.on('unresponsive', () => {
    diagLog('[crash] webContents unresponsive: id=' + wc.id + ' url=' + wc.getURL());
  });
  wc.on('responsive', () => {
    diagLog('[crash] webContents responsive again: id=' + wc.id);
  });
});
