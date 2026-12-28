const { WebSocketServer } = require('ws');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { execFile, execFileSync } = require('child_process');

// node-pty ships a `spawn-helper` binary under prebuilds/<platform-arch>/ on
// macOS that posix_spawn execs as argv[0]. npm strips the executable bit when
// extracting the tarball, and electron-builder loses it again when packing,
// so by the time the app runs the file is 0644 — every pty.spawn() throws
// "posix_spawnp failed." Self-heal: chmod +x if it exists but isn't
// executable. Runs before `require('node-pty')` so the first spawn works.
if (process.platform !== 'win32') {
  try {
    const dir = path.join(__dirname, 'node_modules', 'node-pty', 'prebuilds', `${process.platform}-${process.arch}`);
    const helper = path.join(dir, 'spawn-helper');
    const st = fs.statSync(helper);
    if (!(st.mode & 0o111)) {
      fs.chmodSync(helper, st.mode | 0o755);
      console.log('[pty-server] chmod +x', helper);
    }
  } catch { /* not present (e.g. running on Linux where node-pty uses a different path) — let node-pty fail loudly if it matters */ }
}

// node-pty 1.1.0's unixTerminal.js does:
//   helperPath = helperPath.replace('app.asar', 'app.asar.unpacked');
// String.replace matches the FIRST occurrence — when the path is already
// `…/app.asar.unpacked/…` (because electron-builder unpacked node-pty via
// asarUnpack), the prefix `app.asar` of `app.asar.unpacked` matches and the
// path becomes `…/app.asar.unpacked.unpacked/…`. spawn-helper isn't there →
// every pty.spawn() throws "posix_spawnp failed." Patch the source so the
// replace is a no-op when the path is already unpacked.
if (process.platform === 'darwin') {
  try {
    const ut = path.join(__dirname, 'node_modules', 'node-pty', 'lib', 'unixTerminal.js');
    const src = fs.readFileSync(ut, 'utf8');
    const buggy = "helperPath = helperPath.replace('app.asar', 'app.asar.unpacked');";
    const fixed = "helperPath = helperPath.includes('app.asar.unpacked') ? helperPath : helperPath.replace('app.asar', 'app.asar.unpacked');";
    if (src.includes(buggy)) {
      fs.writeFileSync(ut, src.replace(buggy, fixed));
      console.log('[pty-server] patched node-pty helperPath');
    }
  } catch (err) {
    console.error('[pty-server] could not patch node-pty:', err && err.message);
  }
}

const pty = require('node-pty');

// Resolve the diagnostics log dir. INLINED (not require('./lib/...')) on
// purpose: pty-server.js runs under system Node from app.asar.unpacked/, and
// lib/ is packed inside app.asar — a require('./lib/...') there throws
// MODULE_NOT_FOUND and crash-loops the whole terminal server. pty-server must
// stay self-contained. Mirrors main.js's diagLogDir + lib/diag-log-dir.js.
function diagLogDir() {
  const home = os.homedir();
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Logs', 'Claudes');
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return path.join(base, 'Claudes', 'Logs');
  }
  const xdgState = process.env.XDG_STATE_HOME || path.join(home, '.local', 'state');
  return path.join(xdgState, 'Claudes', 'logs');
}

// --- Crash breadcrumbs -----------------------------------------------------
// pty-server crashes NATIVELY inside node-pty's Windows ConPTY layer (exit -1,
// no JS stack), so we can't see which pty operation was in flight when it died.
// Log every create/kill/resize/exit SYNCHRONOUSLY to disk — a native crash
// takes down the process before any buffered stream flushes, so appendFileSync
// (not a WriteStream) is what guarantees the last line survives. The tail of
// this file after a crash names the exact op + pty that triggered it.
let OP_LOG_PATH = null;
try {
  const dir = diagLogDir();
  fs.mkdirSync(dir, { recursive: true });
  OP_LOG_PATH = path.join(dir, 'pty-ops.log');
} catch { /* best-effort diagnostics — never block startup */ }
let opSeq = 0;
function breadcrumb(op, fields) {
  if (!OP_LOG_PATH) return;
  opSeq++;
  // Roll at ~2 MB so an uncrashed long-running session can't grow it forever.
  // Checked occasionally rather than every op to keep the hot path cheap.
  if (opSeq % 64 === 0) {
    try {
      const st = fs.statSync(OP_LOG_PATH);
      if (st.size > 2 * 1024 * 1024) { try { fs.unlinkSync(OP_LOG_PATH + '.old'); } catch {} fs.renameSync(OP_LOG_PATH, OP_LOG_PATH + '.old'); }
    } catch { /* not present yet */ }
  }
  const line = new Date().toISOString() + ' #' + opSeq + ' ' + op +
    (fields ? ' ' + JSON.stringify(fields) : '') + '\n';
  try { fs.appendFileSync(OP_LOG_PATH, line); } catch { /* best effort */ }
}
breadcrumb('server-start', { pid: process.pid, port: parseInt(process.env.PTY_PORT || '3456', 10) });

// Kill a pty AND its descendants. useConptyDll (set on every spawn) makes
// node-pty's own kill() terminate only the directly-spawned process — the
// process-tree cleanup used to live in the console-process-list path that the
// DLL path bypasses. Without this, Killing/Respawning a Run-tab column (dotnet
// run, npm start, a REPL) would orphan the dev server and its children, holding
// the port. taskkill /T walks the tree from pid, so p.kill() has to wait until
// it has finished: ending the process first leaves taskkill answering "process
// not found", and every connector that ignores its input closing (Trello's
// does) runs on for good. p.kill() then covers a taskkill that failed or timed
// out. No-op tree-kill off Windows.
// Messages for an id wait while its old tree goes (about half a second), so a
// respawn never overlaps the chat it replaces. So does a create of the same
// command in the same folder: the Run tab restarts under a new id, and the old
// server has to let go of its port first.
const closingPtys = new Map(); // id -> { cmd, cwd, waiting: functions to run, in order, once it's gone }
function closingFor(msg) {
  const same = closingPtys.get(msg.id);
  if (same || msg.type !== 'create' || !msg.cmd || ptys.has(msg.id)) return same;
  for (const c of closingPtys.values()) {
    if (c.cmd === msg.cmd && c.cwd === msg.cwd) { closingPtys.set(msg.id, c); return c; } // its later messages wait with it
  }
}
function killPtyTree(id, p) {
  if (!p) return;
  const end = () => {
    try { p.kill(); } catch (err) { console.warn('[pty-server] kill on exited pty ignored:', err && err.message); }
  };
  if (process.platform !== 'win32' || !p.pid) { end(); return; }
  // The id may be respawned: nothing the old chat still prints belongs to it.
  if (p._dataDisposable) p._dataDisposable.dispose();
  const closing = { cmd: p._cmd, cwd: p._cwd, waiting: [] };
  closingPtys.set(id, closing);
  const done = () => {
    end();
    for (const [k, c] of closingPtys) if (c === closing) closingPtys.delete(k);
    for (const run of closing.waiting) {
      try { run(); } catch (err) { console.error('[pty-server] a message that waited for a kill failed:', err && err.message); }
    }
  };
  try { execFile('taskkill', ['/PID', String(p.pid), '/T', '/F'], { timeout: 5000, windowsHide: true }, done); } catch { done(); }
}

const PORT = parseInt(process.env.PTY_PORT || '3456', 10);
const AUTH_TOKEN = process.env.PTY_AUTH_TOKEN || '';
const CODEX_BRIDGE_TOKEN_ENV_NAME = 'CLAUDES_CODEX_BRIDGE_TOKEN';
const CODEX_BRIDGE_REMOTE_ENV_NAME = 'CLAUDES_CODEX_BRIDGE_REMOTE_URL';
// A previous version inherited these values at sidecar startup. Strip them even
// if an old launcher supplies them: bridge authorization now arrives only over
// the private parent-owned stdin control channel below.
delete process.env[CODEX_BRIDGE_TOKEN_ENV_NAME];
delete process.env[CODEX_BRIDGE_REMOTE_ENV_NAME];
// Subprotocol the renderer presents on the WebSocket handshake. The token is
// passed via env from the parent Electron process and never logged. If the
// token is missing or wrong, handleProtocols returns false and the WS
// handshake fails — closing the local-RCE drive-by vector where any browser
// page could `new WebSocket('ws://127.0.0.1:<port>')` and spawn processes.
const AUTH_PROTOCOL_PREFIX = 'claudes-auth-';
const ptys = new Map();
const ptyOwners = new Map();         // id -> ws connection that owns the pty (only the owner may write/resize/kill)
const orphanTimers = new Map();      // id -> timeout handle for grace period cleanup
const orphanBuffers = new Map();     // id -> { chunks: string[], bytes: number } buffered while disconnected
const ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000; // 24h — survive long laptop-lid closes
const ORPHAN_BUFFER_MAX_BYTES = 2 * 1024 * 1024; // 2 MB per pty — dropping oldest output on overflow
// Caps to bound DoS exposure even from an authenticated peer.
const MAX_WS_PAYLOAD = 1 * 1024 * 1024;        // 1 MB per message — generous for paste, way under fork-bomb territory
const MAX_PTYS_GLOBAL = 256;                    // hard ceiling across the process
const MAX_PTYS_PER_CONNECTION = 64;             // per renderer
const MAX_WRITE_BYTES = 256 * 1024;             // 256 KB per write — single keystroke / paste batch
const MAX_COLS = 1000;
const MAX_ROWS = 1000;

// Strip env keys that change interpreter loading or process behavior. A
// renderer can set per-spawn env (legit: ANTHROPIC_BASE_URL etc.) but must
// not be able to inject NODE_OPTIONS / LD_PRELOAD / DYLD_INSERT_LIBRARIES /
// PATH override and turn an allow-listed `claude` invocation into RCE.
const ENV_BLOCKLIST = new Set([
  'NODE_OPTIONS', 'NODE_PATH', 'NODE_PRESERVE_SYMLINKS',
  'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'DYLD_FRAMEWORK_PATH', 'DYLD_FALLBACK_LIBRARY_PATH',
  'PYTHONPATH', 'PYTHONSTARTUP', 'PYTHONHOME',
  'PERL5LIB', 'PERL5OPT', 'RUBYLIB', 'RUBYOPT',
  CODEX_BRIDGE_TOKEN_ENV_NAME, CODEX_BRIDGE_REMOTE_ENV_NAME,
  'PATH', 'Path' // PATH is intentionally excluded so a renderer can't shadow `claude` or `node` with an attacker-controlled directory.
]);
function sanitiseEnv(input) {
  if (!input || typeof input !== 'object') return null;
  // Windows env names are case-insensitive, so a renderer could send `node_options`
  // / `path` / `ld_preload` and have the OS treat them as the blocked variable.
  // Canonicalise to uppercase for the check on win32; keep exact case on Unix
  // (names are case-sensitive there) so the Unix behaviour is unchanged.
  const win = process.platform === 'win32';
  const out = {};
  for (const k of Object.keys(input)) {
    if (typeof input[k] !== 'string') continue;
    const key = win ? k.toUpperCase() : k;
    if (ENV_BLOCKLIST.has(key)) continue;
    if (/^LD_/.test(key) || /^DYLD_/.test(key)) continue;
    out[k] = input[k];
  }
  return out;
}

const CODEX_THREAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CODEX_CLAIM_ID_RE = /^[0-9a-f]{32}$/;
const CODEX_REMOTE_RE = /^ws:\/\/127\.0\.0\.1:(?:[1-9]\d{0,4})\/?$/;
let codexBridgeConfig = null;
const codexSpawnTickets = new Map();

function normalizeCodexCwd(cwd) {
  if (typeof cwd !== 'string' || !cwd) return null;
  const paths = process.platform === 'win32' ? path.win32 : path.posix;
  const value = paths.normalize(paths.resolve(cwd));
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function isSafeCodexValue(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._][A-Za-z0-9._-]*$/.test(value);
}

function isSafeCodexSemanticArgs(args) {
  let i = 0;
  if (args[i] === '--dangerously-bypass-approvals-and-sandbox') {
    i++;
  } else if (args[i] === '-a') {
    const approval = args[i + 1];
    const sandbox = args[i + 2] === '-s' ? args[i + 3] : null;
    const pair = approval + ':' + sandbox;
    if (pair !== 'on-request:read-only' && pair !== 'on-request:workspace-write' && pair !== 'never:danger-full-access') return false;
    i += 4;
  }
  if (args[i] === '--model') {
    if (!isSafeCodexValue(args[i + 1])) return false;
    i += 2;
  }
  if (args[i] === '-c' && typeof args[i + 1] === 'string' && args[i + 1].indexOf('model_reasoning_effort=') === 0) {
    if (!isSafeCodexValue(args[i + 1].slice('model_reasoning_effort='.length))) return false;
    i += 2;
  }
  if (args[i] === '-c' && typeof args[i + 1] === 'string' && args[i + 1].indexOf('service_tier=') === 0) {
    if (!isSafeCodexValue(args[i + 1].slice('service_tier='.length))) return false;
    i += 2;
  }
  return i === args.length;
}

function isSafeCodexPrompt(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  // Windows may use cmd.exe only as a last-resort executable shim. Refuse its
  // metacharacters so the sole trailing positional can never become syntax.
  return !/[\x00-\x1f\x7f&|<>^%!"()]/.test(value);
}

function isCodexSubcommand(value) {
  return /^(exec|e|review|login|logout|mcp|plugin|mcp-server|app-server|remote-control|app|completion|update|doctor|sandbox|debug|apply|a|resume|archive|delete|unarchive|fork|cloud|exec-server|features|help)$/.test(value);
}

function canonicalCodexCwdArg(value) {
  if (typeof value !== 'string' || !value || /[\x00-\x1f\x7f]/.test(value)) return null;
  const paths = process.platform === 'win32' ? path.win32 : path.posix;
  if (!paths.isAbsolute(value)) return null;
  return normalizeCodexCwd(value);
}

function codexBindingFromArgs(cmd, args) {
  if (cmd !== 'codex' || !Array.isArray(args) || !codexBridgeConfig) return null;
  if (args.filter((value) => value === '--remote').length !== 1) return null;
  if (args.filter((value) => value === '--remote-auth-token-env').length !== 1) return null;
  const mode = args[0] === 'resume' ? 'resume' : 'fresh';
  if (args.slice(mode === 'resume' ? 1 : 0).includes('resume')) return null;
  const remoteIdx = args.indexOf('--remote');
  const envIdx = args.indexOf('--remote-auth-token-env');
  const semanticStart = mode === 'resume' ? 1 : 0;
  let semanticEnd = remoteIdx;
  let freshCwd = null;
  if (mode === 'fresh') {
    if (args.filter((value) => value === '-C').length !== 1 || remoteIdx < 2 || args[remoteIdx - 2] !== '-C') return null;
    freshCwd = canonicalCodexCwdArg(args[remoteIdx - 1]);
    if (!freshCwd) return null;
    semanticEnd -= 2;
  } else if (args.includes('-C')) {
    return null;
  }
  if (remoteIdx < semanticStart || envIdx !== remoteIdx + 2 || !isSafeCodexSemanticArgs(args.slice(semanticStart, semanticEnd))) return null;
  const remoteUrl = args[remoteIdx + 1];
  if (remoteUrl !== codexBridgeConfig.remoteUrl) return null;
  if (args[envIdx + 1] !== CODEX_BRIDGE_TOKEN_ENV_NAME) return null;
  const tail = args.slice(envIdx + 2);
  if (mode === 'resume') {
    if (!CODEX_THREAD_ID_RE.test(tail[0] || '') || tail.length > 2 || (tail.length === 2 && !isSafeCodexPrompt(tail[1]))) return null;
    return { mode, threadId: tail[0], remoteUrl };
  }
  if (tail.length > 1 || (tail.length === 1 && (!isSafeCodexPrompt(tail[0]) || CODEX_THREAD_ID_RE.test(tail[0]) || isCodexSubcommand(tail[0])))) return null;
  return { mode, cwd: freshCwd, remoteUrl };
}

function codexBridgeEnvForSpawn(cmd, args, cwd, ticket) {
  const binding = codexBindingFromArgs(cmd, args);
  if (!binding || typeof ticket !== 'string' || !ticket) return {};
  const stored = codexSpawnTickets.get(ticket);
  // Consume before comparing: a guessed/misrouted ticket can never be retried.
  codexSpawnTickets.delete(ticket);
  if (!stored || stored.expiresAt < Date.now()) return {};
  if (stored.mode !== binding.mode || stored.remoteUrl !== binding.remoteUrl || stored.cwd !== normalizeCodexCwd(cwd)) return {};
  if (binding.mode === 'resume' && stored.threadId !== binding.threadId) return {};
  if (binding.mode === 'fresh' && stored.cwd !== binding.cwd) return {};
  return { [CODEX_BRIDGE_TOKEN_ENV_NAME]: codexBridgeConfig.token };
}

// Parent-only control plane. The Electron main process writes newline-delimited
// JSON to this process's stdin; renderer WebSocket clients cannot reach it.
let codexControlBuffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  codexControlBuffer += chunk;
  let newline;
  while ((newline = codexControlBuffer.indexOf('\n')) !== -1) {
    const line = codexControlBuffer.slice(0, newline);
    codexControlBuffer = codexControlBuffer.slice(newline + 1);
    let message = null;
    try { message = JSON.parse(line); } catch { /* malformed private control message */ }
    if (!message || typeof message.requestId !== 'string') continue;
    let ok = false;
    if (message.type === 'codex-bridge-config') {
      if (CODEX_REMOTE_RE.test(message.remoteUrl) && typeof message.token === 'string' && message.token.length >= 16) {
        codexBridgeConfig = { remoteUrl: message.remoteUrl, token: message.token };
        codexSpawnTickets.clear();
        ok = true;
      }
    } else if (message.type === 'codex-spawn-authorize' && codexBridgeConfig) {
      const cwd = normalizeCodexCwd(message.cwd);
      const resumeIdentity = message.mode === 'resume' && !message.claimId && CODEX_THREAD_ID_RE.test(message.threadId || '');
      const freshIdentity = message.mode === 'fresh' && !message.threadId && CODEX_CLAIM_ID_RE.test(message.claimId || '');
      if (typeof message.ticket === 'string' && /^[0-9a-f]{64}$/i.test(message.ticket) &&
          (resumeIdentity || freshIdentity) && cwd &&
          message.remoteUrl === codexBridgeConfig.remoteUrl && Number.isFinite(message.expiresAt) && message.expiresAt > Date.now()) {
        codexSpawnTickets.set(message.ticket, {
          mode: message.mode,
          ...(resumeIdentity ? { threadId: message.threadId } : { claimId: message.claimId }),
          cwd, remoteUrl: message.remoteUrl, expiresAt: message.expiresAt
        });
        const ticketToExpire = message.ticket;
        const expiryTimer = setTimeout(() => codexSpawnTickets.delete(ticketToExpire), Math.max(1, message.expiresAt - Date.now() + 1));
        if (expiryTimer.unref) expiryTimer.unref();
        ok = true;
      }
    }
    // requestId is random correlation metadata, never the spawn ticket.
    console.log('CONTROL_ACK:' + message.requestId + ':' + (ok ? 'OK' : 'ERR'));
  }
});

// On macOS, GUI-launched apps inherit a minimal PATH that omits Homebrew,
// nvm, ~/.local/bin, etc. Augment PATH for our `which claude` lookup AND
// for any pty we spawn so the resolved CLAUDE_PATH (and any tools claude
// itself shells out to) can be found.
function augmentedPath() {
  const home = os.homedir();
  const extras = process.platform === 'win32' ? [] : [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    path.join(home, '.local/bin'),
    path.join(home, '.volta/bin'),
    path.join(home, '.fnm'),
    path.join(home, 'bin'),
  ];
  return [process.env.PATH || '', ...extras].filter(Boolean).join(path.delimiter);
}
const AUGMENTED_PATH = augmentedPath();

// Resolve claude executable path. CLAUDE_FOUND records whether a real path was
// found; while it is false the lookup runs again at each spawn, so installing
// Claude Code while Claudes is open works on the next Respawn.
let CLAUDE_FOUND = false;
function findClaude() {
  if (process.env.CLAUDE_PATH) { CLAUDE_FOUND = true; return process.env.CLAUDE_PATH; }
  const isWin = process.platform === 'win32';
  const lookup = isWin ? 'where' : 'which';
  try {
    const out = execFileSync(lookup, ['claude'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: AUGMENTED_PATH },
    }).trim().split(/\r?\n/)[0];
    if (out) { CLAUDE_FOUND = true; return out; }
  } catch { /* fall through to direct probing */ }

  // Direct probing for non-Windows hosts: PATH in order (as `which` would, for
  // systems without it), then common install locations.
  if (!isWin) {
    for (const dir of AUGMENTED_PATH.split(path.delimiter)) {
      if (!dir) continue;
      const c = path.join(dir, 'claude');
      try {
        const st = fs.statSync(c);
        if (st.isFile() && (st.mode & 0o111)) { CLAUDE_FOUND = true; return c; }
      } catch { /* not here */ }
    }
    const home = os.homedir();
    const candidates = [
      path.join(home, '.local/bin/claude'),
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude',
      path.join(home, '.claude/local/claude'),
    ];
    for (const c of candidates) {
      try { if (fs.statSync(c).isFile()) { CLAUDE_FOUND = true; return c; } } catch { /* not present */ }
    }
    return 'claude';
  }
  return 'claude.exe';
}

let CLAUDE_PATH = findClaude();
// A message for Claude Code's box, for the user to read and send (--new-chat), or already sent. Returns null if this
// Claude can't be given one: on Windows a batch file goes through cmd.exe, which would run
// whatever follows an & in the message, so only a real program gets it.
function withPrefill(args, prefill, cmd, exe, sendNow) {
  if (cmd || typeof prefill !== 'string' || !prefill || prefill.length > 4000) return null;
  if (process.platform === 'win32' && !/\.exe$/i.test(exe)) return null;
  return args.concat(sendNow === true ? ['--', prefill] : '--prefill=' + prefill);
}

function claudePath() {
  if (!CLAUDE_FOUND) CLAUDE_PATH = findClaude();
  return CLAUDE_PATH;
}

// Resolving a bare command name (e.g. 'codex') to a full executable path.
// INLINED (not require('./lib/...')) on purpose: pty-server.js runs under
// system Node from app.asar.unpacked/, and lib/ is packed inside app.asar —
// a require('./lib/...') there throws MODULE_NOT_FOUND and crash-loops the
// whole terminal server. Mirrors diagLogDir's inlining above. Keep this in
// step with lib/spawn-resolve.js, the unit-tested mirror (same convention as
// lib/diag-log-dir.js mirroring diagLogDir).
function needsResolution(cmd) {
  if (!cmd || typeof cmd !== 'string') return false;
  if (cmd.indexOf('/') !== -1 || cmd.indexOf('\\') !== -1) return false;
  if (/^[A-Za-z]:/.test(cmd)) return false;
  return true;
}

function pickExecutable(whichOutput, platform) {
  const lines = String(whichOutput || '').split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return null;

  if (platform === 'win32') {
    for (const line of lines) {
      if (/\.(com|exe|bat|cmd)$/i.test(line)) return line;
    }
    return lines[0];
  }

  return lines[0];
}

// A renderer-supplied `cmd` is a bare name (e.g. 'codex'). On Windows node-pty's
// CreateProcess can't resolve a bare name via PATHEXT and the first `where` hit is
// often a non-executable shell shim, so pty.spawn throws "error code: 2". Resolve
// to the full .cmd/.exe path up front (same mechanism as CLAUDE_PATH) so the direct
// spawn succeeds and we avoid the fragile cmd.exe wrapper. Bare names only; absolute
// or path-qualified cmds are used as-is. On any failure, return the original cmd so
// behaviour is never worse than before.
function resolveSpawnCommand(cmd) {
  if (!cmd || !needsResolution(cmd)) return cmd;
  const lookup = process.platform === 'win32' ? 'where' : 'which';
  try {
    const out = execFileSync(lookup, [cmd], { encoding: 'utf8', env: { ...process.env, PATH: AUGMENTED_PATH } });
    return pickExecutable(out, process.platform) || cmd;
  } catch {
    return cmd;
  }
}

let codexNodeEntrypoint;
function resolveCodexNodeEntrypoint() {
  if (codexNodeEntrypoint !== undefined) return codexNodeEntrypoint;
  codexNodeEntrypoint = null;
  if (process.platform !== 'win32') return null;
  const shim = resolveSpawnCommand('codex');
  if (typeof shim !== 'string' || !/\.cmd$/i.test(shim)) return null;
  const candidate = path.join(path.dirname(shim), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  try {
    if (fs.statSync(candidate).isFile()) codexNodeEntrypoint = candidate;
  } catch { /* managed Windows spawns fail closed below if the trusted entrypoint is unavailable */ }
  return codexNodeEntrypoint;
}

// Run claude update at startup (non-blocking). Off by default — the resolved
// CLAUDE_PATH is whatever `which`/`where` returns first, so a malicious
// `claude.cmd` shim earlier on PATH would execute here unprompted. Users can
// opt in via Settings → Updates ("Auto-run `claude update` on launch").
if (process.env.CLAUDES_AUTO_UPDATE_CLAUDE === '1') {
  try {
    const { execFile } = require('child_process');
    execFile(CLAUDE_PATH, ['update'], { timeout: 30000 }, (err, stdout, stderr) => {
      if (err) {
        console.error('claude update failed:', err.message);
      } else {
        const output = (stdout || '').trim();
        if (output) console.log('claude update:', output);
      }
    });
  } catch (err) {
    console.error('claude update failed:', err.message);
  }
}

let wss;

// Bring the WebSocket server up on `port`. If the preferred port can't be
// bound — EADDRINUSE (a stale/older instance still holds it) or EACCES (the
// port drifted into a Windows reserved range, à la the hook server) — fall
// back ONCE to an OS-assigned ephemeral port (port 0), which is always
// bindable, and announce whatever port we actually got via READY:<port>. The
// parent parses that line and hands the real port to the renderer
// (pty:getPort), so a fallback is transparent end-to-end. Previously a bind
// failure surfaced as an unhandled 'error' event and crashed the whole pty
// subsystem — the empty-window symptom — taking every terminal with it.
function createWss(port, isFallback) {
  const server = new WebSocketServer({
    port,
    host: '127.0.0.1',
    maxPayload: MAX_WS_PAYLOAD,
    // Reject the WS handshake unless the renderer presents the per-launch
    // token as a Sec-WebSocket-Protocol entry. A drive-by browser page won't
    // know the token and is refused before any message is processed.
    handleProtocols: (protocols /*, req*/) => {
      if (!AUTH_TOKEN) return false; // misconfigured launch — fail closed
      const wanted = AUTH_PROTOCOL_PREFIX + AUTH_TOKEN;
      for (const p of protocols) if (p === wanted) return p;
      return false;
    }
  }, () => {
    // Signal readiness to parent process with the ACTUAL bound port.
    const addr = server.address();
    const actual = (addr && typeof addr === 'object' && addr.port) || port;
    console.log('READY:' + actual);
  });

  server.on('connection', handleConnection);

  server.on('error', (err) => {
    const code = err && err.code;
    if ((code === 'EADDRINUSE' || code === 'EACCES') && !isFallback) {
      console.error('[pty-server] port ' + port + ' unavailable (' + code + '); falling back to an OS-assigned port');
      try { server.close(); } catch { /* ignore */ }
      wss = createWss(0, true);
    } else {
      // Already on the fallback, or an unrecoverable error. Log and exit
      // non-zero instead of dying on an unhandled 'error' event, so the
      // parent's exit handler can surface it cleanly.
      console.error('[pty-server] WebSocket server error:', err && err.message);
      process.exit(1);
    }
  });

  return server;
}

function handleConnection(ws, req) {
  // Belt-and-braces: if for any reason a connection lands here without the
  // authenticated subprotocol selected, drop it.
  if (!ws.protocol || ws.protocol !== AUTH_PROTOCOL_PREFIX + AUTH_TOKEN) {
    try { ws.close(1008, 'unauthorized'); } catch { /* ignore */ }
    return;
  }
  const connectionPtys = new Set();
  ws._claudesPtys = connectionPtys; // reattach prunes a transferred id from the previous owner's set

  // A per-socket error (e.g. an inbound frame exceeding maxPayload —
  // WS_ERR_UNSUPPORTED_MESSAGE_LENGTH — or a mid-stream TCP reset) emits an
  // 'error' event on the ws. Without a listener, ws re-emits it as an
  // *unhandled* 'error' and the whole pty-server process crashes, freezing
  // EVERY terminal, not just this one. Handle it: log and close this socket.
  // The 'close' handler below then orphans this connection's ptys with the
  // usual grace period, so the renderer reconnects and reattaches to them.
  ws.on('error', (err) => {
    console.error('[pty-server] websocket error (closing this socket):', (err && err.message) || err);
    try { ws.close(); } catch { /* already closing/closed */ }
  });

  // Wire up a pty's data/exit events to this WebSocket
  function attachPty(id, p) {
    connectionPtys.add(id);

    p._dataHandler = (data) => {
      // Trigger hunt: the native crash strikes while the server is otherwise
      // idle, so the suspect is Claude EMITTING output after a long quiet spell
      // (its own ~15-min wall-clock activity), not a keystroke. Breadcrumb the
      // first data after >30s of silence — cheap (one Date.now() per chunk),
      // and if the crash follows, its cause is named on disk. Belt-and-braces
      // in case useConptyDll doesn't fully eliminate it.
      const now = Date.now();
      if (p._lastDataAt && now - p._lastDataAt > 30000) {
        breadcrumb('data-after-idle', { id, idleMs: now - p._lastDataAt, bytes: Buffer.byteLength(data, 'utf8'), head: p._prefilled ? undefined : String(data).replace(/[\x00-\x1f\x7f]/g, '.').slice(0, 24) });
      }
      p._lastDataAt = now;
      if (ws.readyState === 1 /* OPEN */) {
        try {
          ws.send(JSON.stringify({ type: 'data', id, data }));
        } catch { /* ws closed */ }
      } else {
        // Buffer output while disconnected, capped at ORPHAN_BUFFER_MAX_BYTES.
        // Otherwise a chatty Claude session can leak GBs of RAM during a 24h
        // orphan grace window.
        let buf = orphanBuffers.get(id);
        if (!buf) { buf = { chunks: [], bytes: 0 }; orphanBuffers.set(id, buf); }
        const size = Buffer.byteLength(data, 'utf8');
        buf.chunks.push(data);
        buf.bytes += size;
        while (buf.bytes > ORPHAN_BUFFER_MAX_BYTES && buf.chunks.length > 1) {
          const dropped = buf.chunks.shift();
          buf.bytes -= Buffer.byteLength(dropped, 'utf8');
        }
      }
    };

    p._exitHandler = ({ exitCode }) => {
      breadcrumb('pty-exit', { id, exitCode });
      if (ptys.get(id) === p) {
        ptys.delete(id);
        ptyOwners.delete(id);
        connectionPtys.delete(id);
        clearOrphanTimer(id);
        orphanBuffers.delete(id);
        setTimeout(() => {
          try {
            const exitMsg = { type: 'exit', id, exitCode, lifetime_ms: p._createdAt ? (Date.now() - p._createdAt) : null };
            if (p._claudeMissing) exitMsg.reason = 'claude-not-found';
            ws.send(JSON.stringify(exitMsg));
          } catch { /* ws closed */ }
        }, 200);
      }
    };

    // node-pty disposables
    p._dataDisposable = p.onData(p._dataHandler);
    p._exitDisposable = p.onExit(p._exitHandler);
  }

  function clearOrphanTimer(id) {
    const timer = orphanTimers.get(id);
    if (timer) { clearTimeout(timer); orphanTimers.delete(id); }
  }

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    const closing = msg && closingFor(msg);
    if (closing) {
      closing.waiting.push(() => { if (ws.readyState === 1 /* OPEN */) ws.emit('message', raw); });
      return;
    }

    switch (msg.type) {
      case 'create': {
        const { id, cols, rows, cwd, args, cmd, env, spawnTicket, prefill, sendNow } = msg;

        // Window-local id counters can collide across windows. Replacing a live
        // pty would cross-wire write/kill into another window's session, so refuse.
        if (ptys.has(id)) {
          breadcrumb('create-refused', { id });
          try { ws.send(JSON.stringify({ type: 'create-refused', id, reason: 'id-in-use', sameOwner: ptyOwners.get(id) === ws })); } catch { /* ws closed */ }
          break;
        }

        // Reject if global or per-connection caps would be exceeded. Without
        // these, an authenticated peer can fork-bomb the host by looping
        // 'create' messages.
        if (ptys.size + closingPtys.size >= MAX_PTYS_GLOBAL || connectionPtys.size >= MAX_PTYS_PER_CONNECTION) {
          try { ws.send(JSON.stringify({ type: 'exit', id, exitCode: 1 })); } catch { /* ws closed */ }
          break;
        }

        const safeCols = Math.max(1, Math.min(MAX_COLS, parseInt(cols, 10) || 120));
        const safeRows = Math.max(1, Math.min(MAX_ROWS, parseInt(rows, 10) || 30));
        const codexBridgeEnv = codexBridgeEnvForSpawn(
          cmd, Array.isArray(args) ? args : [], cwd || process.cwd(), spawnTicket
        );
        const authorizedManagedCodex = typeof codexBridgeEnv[CODEX_BRIDGE_TOKEN_ENV_NAME] === 'string';

        // Spawn directly so the child process owns the conpty: this matters
        // for interactive long-running run-tab launches (dotnet run, blazor,
        // npm start, python REPL) — under a cmd.exe /c wrapper the inner
        // process saw a piped stdout and switched to buffered/non-interactive
        // mode, hiding streaming output and breaking stdin/Ctrl+C delivery.
        // The 200ms exit-delay below covers the "flush before exit" case for
        // short-lived commands, so the wrapper is no longer needed.
        const ptyOpts = {
          name: 'xterm-256color',
          cols: safeCols,
          rows: safeRows,
          cwd: cwd || process.cwd(),
          // Use node-pty's BUNDLED ConPTY (Microsoft OpenConsole
          // 1.23.251008001, shipped under node-pty/third_party/conpty) instead
          // of the OS's built-in conhost. Windows 11's in-box ConPTY is older
          // and crashes natively (exit -1, no JS stack) on a ~15-min cadence,
          // killing the whole terminal server. The bundled DLL is what VS Code
          // uses for stability, and this path also skips the AttachConsole
          // console-list agent (another crash source). No-op off Windows.
          useConptyDll: true,
          // Filter the renderer-supplied env so it cannot inject NODE_OPTIONS,
          // LD_PRELOAD, PATH overrides, etc. The parent process env is still
          // inherited (so legitimate vars like USERPROFILE, HOME, locale set
          // by Electron flow through), only the per-spawn additions are
          // blocklist-checked. PATH is overridden with AUGMENTED_PATH so
          // GUI-launched macOS instances (which inherit a minimal PATH from
          // launchd) can still find Homebrew/nvm/~/.local/bin tools.
          env: {
            ...process.env,
            ...(sanitiseEnv(env) || {}),
            ...codexBridgeEnv,
            PATH: AUGMENTED_PATH
          }
        };
        // A non-interactive launcher can export TERM=dumb. The column
        // itself has an xterm, so Codex need not pause for confirmation.
        if (cmd === 'codex' && ptyOpts.env.TERM === 'dumb') ptyOpts.env.TERM = ptyOpts.name;

        let p;
        // Capture the resume/session target so crash-recovery respawns are
        // attributable: after a crash the tail of pty-ops.log shows which
        // session each column resumed into, pinpointing wrong-conversation
        // mis-attribution (renderer sent the wrong id vs. Claude resumed wrong).
        const argList = Array.isArray(args) ? args : [];
        const resumeIdx = argList.indexOf('--resume');
        const sessIdx = argList.indexOf('--session-id');
        const resumeTarget = resumeIdx !== -1 ? argList[resumeIdx + 1] : (sessIdx !== -1 ? '(new:' + argList[sessIdx + 1] + ')' : null);
        breadcrumb('create', { id, cols: safeCols, rows: safeRows, cmd: cmd ? String(cmd).slice(0, 60) : 'claude', resume: resumeTarget });
        let spawnCmd = cmd ? resolveSpawnCommand(cmd) : claudePath();
        // Tells the column why a Claude spawn failed when no claude binary was found.
        const claudeMissing = !cmd && !CLAUDE_FOUND;
        let spawnArgs = args || [];
        if (authorizedManagedCodex && process.platform === 'win32') {
          const entrypoint = resolveCodexNodeEntrypoint();
          if (!entrypoint) {
            console.error('Failed to spawn managed Codex: trusted Node entrypoint not found');
            try { ws.send(JSON.stringify({ type: 'exit', id, exitCode: 1 })); } catch { /* ws closed */ }
            break;
          }
          spawnCmd = process.execPath;
          spawnArgs = [entrypoint, ...spawnArgs];
        }
        const prefilled = prefill ? withPrefill(argList, prefill, cmd, spawnCmd, sendNow) : null;
        if (prefilled) spawnArgs = prefilled;
        try {
          p = pty.spawn(spawnCmd, spawnArgs, ptyOpts);
        } catch (err) {
          // Direct spawn failed — usually because the bare name didn't
          // resolve via PATHEXT (e.g. .cmd shims like npm.cmd, yarn.cmd).
          // Fall back to cmd.exe /c on Windows so the shell does the
          // resolution. Output streaming for the inner process won't be
          // as good under the wrapper, but at least it'll launch.
          if (cmd && process.platform === 'win32' && !authorizedManagedCodex) {
            try {
              p = pty.spawn('cmd.exe', ['/c', cmd, ...(args || [])], ptyOpts);
            } catch (err2) {
              console.error('Failed to spawn pty (direct + cmd.exe fallback):', err.message, '/', err2.message);
              try { ws.send(JSON.stringify({ type: 'exit', id, exitCode: 1 })); } catch { /* ws closed */ }
              break;
            }
          } else {
            console.error('Failed to spawn pty:', err.message);
            try {
              ws.send(JSON.stringify(claudeMissing
                ? { type: 'exit', id, exitCode: 1, lifetime_ms: 0, reason: 'claude-not-found' }
                : { type: 'exit', id, exitCode: 1 }));
            } catch { /* ws closed */ }
            break;
          }
        }

        p._claudeMissing = claudeMissing;
        ptys.set(id, p);
        ptyOwners.set(id, ws);
        p._createdAt = Date.now();
        p._cmd = cmd;
        p._cwd = cwd;
        breadcrumb('spawned', { id, pid: p.pid });
        p._prefilled = !!prefilled;
        attachPty(id, p);
        if (prefill) { try { ws.send(JSON.stringify({ type: 'prefill', id, ok: !!prefilled })); } catch { /* ws closed */ } }
        break;
      }

      case 'reattach': {
        // Re-wire an existing pty to this new WebSocket connection
        const { id, cols, rows } = msg;
        const p = ptys.get(id);
        if (p) {
          // Cancel the orphan kill timer
          clearOrphanTimer(id);

          // Detach old listeners
          if (p._dataDisposable) p._dataDisposable.dispose();
          if (p._exitDisposable) p._exitDisposable.dispose();

          // A transferred pty stops counting toward the previous owner's per-connection cap.
          const prev = ptyOwners.get(id);
          if (prev && prev !== ws && prev._claudesPtys) prev._claudesPtys.delete(id);

          // Re-attach to the new ws
          attachPty(id, p);
          ptyOwners.set(id, ws);

          // Resize to current terminal dimensions
          if (cols && rows) {
            const safeCols = Math.max(1, Math.min(MAX_COLS, parseInt(cols, 10) || 120));
            const safeRows = Math.max(1, Math.min(MAX_ROWS, parseInt(rows, 10) || 30));
            try { p.resize(safeCols, safeRows); } catch { /* ignore */ }
          }

          // Flush any buffered output
          const buf = orphanBuffers.get(id);
          if (buf) {
            for (const data of buf.chunks) {
              try {
                ws.send(JSON.stringify({ type: 'data', id, data }));
              } catch { break; }
            }
            orphanBuffers.delete(id);
          }

          ws.send(JSON.stringify({ type: 'reattached', id }));
        } else {
          // Pty is gone (exited or was killed during sleep)
          ws.send(JSON.stringify({ type: 'reattach-failed', id }));
        }
        break;
      }

      case 'write': {
        const p = ptys.get(msg.id);
        if (!p) break;
        if (ptyOwners.get(msg.id) !== ws) break; // hot path: drop silently
        const data = typeof msg.data === 'string' ? msg.data : '';
        if (Buffer.byteLength(data, 'utf8') > MAX_WRITE_BYTES) break;
        try { p.write(data); } catch (err) { console.warn('[pty-server] write on exited pty ignored:', err && err.message); }
        break;
      }

      case 'resize': {
        const p = ptys.get(msg.id);
        if (!p) break;
        if (ptyOwners.get(msg.id) !== ws) { breadcrumb('not-owner', { id: msg.id, op: 'resize' }); break; }
        const safeCols = Math.max(1, Math.min(MAX_COLS, parseInt(msg.cols, 10) || 0));
        const safeRows = Math.max(1, Math.min(MAX_ROWS, parseInt(msg.rows, 10) || 0));
        if (safeCols && safeRows) {
          breadcrumb('resize', { id: msg.id, cols: safeCols, rows: safeRows });
          try { p.resize(safeCols, safeRows); } catch (err) { console.warn('[pty-server] resize on exited pty ignored:', err && err.message); }
        }
        break;
      }

      case 'kill': {
        const p = ptys.get(msg.id);
        if (p && ptyOwners.get(msg.id) !== ws) {
          breadcrumb('not-owner', { id: msg.id, op: 'kill' });
        } else if (p) {
          breadcrumb('kill', { id: msg.id });
          killPtyTree(msg.id, p);
          ptys.delete(msg.id);
          ptyOwners.delete(msg.id);
          connectionPtys.delete(msg.id);
          clearOrphanTimer(msg.id);
          orphanBuffers.delete(msg.id);
        }
        break;
      }
    }
  });

  ws.on('close', () => {
    // Don't kill ptys — orphan them with a grace period so the renderer can reattach
    for (const id of connectionPtys) {
      // A pty transferred to another connection (reattach) is no longer ours to
      // orphan; starting its grace timer would kill the new owner's pty later.
      if (ptyOwners.get(id) !== ws) continue;
      const p = ptys.get(id);
      if (p) {
        // Start buffering output (don't overwrite if handler already started buffering)
        if (!orphanBuffers.has(id)) orphanBuffers.set(id, { chunks: [], bytes: 0 });

        // Set a grace timer — if no reattach within the window, kill the pty
        orphanTimers.set(id, setTimeout(() => {
          const pty = ptys.get(id);
          if (pty) {
            console.log(`Orphan grace expired for pty ${id}, killing`);
            breadcrumb('orphan-kill', { id });
            killPtyTree(id, pty);
            ptys.delete(id);
            ptyOwners.delete(id);
          }
          orphanTimers.delete(id);
          orphanBuffers.delete(id);
        }, ORPHAN_GRACE_MS));
      }
    }
    connectionPtys.clear();
  });
}

wss = createWss(PORT, false);

// Last-resort guards. A recoverable throw anywhere in an async callback (a
// node-pty disposable firing after teardown, a JSON edge case, an ECONNRESET on
// a socket without its own handler) would otherwise take the whole process down
// and freeze every terminal. Surviving is strictly better than crashing here —
// the offending pty/socket is already lost, but the rest keep working. Native
// ConPTY crashes bypass JS entirely and still exit the process; the parent's
// crash-recovery restart (lib/pty-restart-policy) covers those.
process.on('uncaughtException', (err) => {
  breadcrumb('uncaughtException', { msg: (err && err.message) || String(err) });
  console.error('[pty-server] uncaughtException (surviving):', (err && err.stack) || err);
});
process.on('unhandledRejection', (reason) => {
  breadcrumb('unhandledRejection', { msg: (reason && reason.message) || String(reason) });
  console.error('[pty-server] unhandledRejection (surviving):', (reason && reason.stack) || reason);
});

process.on('SIGINT', () => {
  for (const [id, p] of ptys) killPtyTree(id, p);
  process.exit();
});

process.on('SIGTERM', () => {
  for (const [id, p] of ptys) killPtyTree(id, p);
  process.exit();
});
