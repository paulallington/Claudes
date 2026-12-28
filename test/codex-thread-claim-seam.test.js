'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const CodexSpawn = require('../lib/codex-spawn');
const CodexModels = require('../lib/codex-models');
const SessionTarget = require('../lib/session-target');

const root = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
const renderer = fs.readFileSync(path.join(root, 'renderer.js'), 'utf8');

const THREAD = '019fb86e-d6c5-7202-bf7c-258981429c4a';
const OLD_THREAD = '019fb86e-901e-7580-8b4d-a512d317bcab';
const CLAIM = '0123456789abcdef0123456789abcdef';

function functionSource(source, name) {
  const functionAt = source.indexOf(`function ${name}`);
  assert.notEqual(functionAt, -1, `${name} must exist`);
  const start = source.slice(Math.max(0, functionAt - 6), functionAt) === 'async '
    ? functionAt - 6
    : functionAt;
  const open = source.indexOf('{', start);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth++;
    if (ch === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`unterminated function ${name}`);
}

test('main publishes only validated claim identities and authorizes mode-aware tickets', () => {
  const publisher = functionSource(main, 'publishCodexThreadClaimed');
  const sent = [];
  const BrowserWindow = {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: (...args) => sent.push(args) } }]
  };
  const publish = new Function('BrowserWindow', 'isCodexThreadId', `${publisher}; return publishCodexThreadClaimed;`)(
    BrowserWindow,
    CodexSpawn.isCodexThreadId
  );

  publish({ claimId: CLAIM, threadId: THREAD, cwd: 'D:/must-not-leak', token: 'secret' });
  publish({ claimId: CLAIM.toUpperCase(), threadId: THREAD });
  publish({ claimId: CLAIM, threadId: '../../bad' });
  assert.deepStrictEqual(sent, [['codex:threadClaimed', { claimId: CLAIM, threadId: THREAD }]]);
  publish({ claimId: CLAIM, threadId: THREAD, unsure: true });
  assert.deepStrictEqual(sent[1], ['codex:threadClaimed', { claimId: CLAIM, threadId: THREAD, unsure: true }]);

  const prepare = main.slice(
    main.indexOf("ipcMain.handle('codex:prepareThread'"),
    main.indexOf("ipcMain.handle('codex:getThreadState'", main.indexOf("ipcMain.handle('codex:prepareThread'"))
  );
  assert.match(prepare, /mode:\s*prepared\.mode/);
  assert.match(prepare, /prepared\.mode === 'fresh'[\s\S]*claimId:\s*prepared\.claimId/);
  assert.match(prepare, /prepared\.mode === 'resume'[\s\S]*threadId:\s*prepared\.threadId/);
  assert.match(prepare, /codexAppServer !== service \|\| !service\.isPreparationActive\(prepared\)/);
  assert.match(main, /onThreadClaimed:\s*publishCodexThreadClaimed/);

  const expiryPublisher = functionSource(main, 'publishCodexClaimExpired');
  const publishExpiry = new Function('BrowserWindow', `${expiryPublisher}; return publishCodexClaimExpired;`)(BrowserWindow);
  publishExpiry({ claimId: CLAIM, reason: 'timeout', cwd: 'D:/must-not-leak' });
  publishExpiry({ claimId: CLAIM.toUpperCase(), reason: 'timeout' });
  publishExpiry({ claimId: CLAIM, reason: 'other' });
  assert.deepStrictEqual(sent.at(-1), ['codex:claimExpired', { claimId: CLAIM, reason: 'timeout' }]);
  assert.match(main, /onClaimExpired:\s*publishCodexClaimExpired/);
});

test('preload claim listener filters payloads and follows the unsubscribe convention', () => {
  const listeners = new Map();
  let exposed;
  const ipcRenderer = {
    invoke() {},
    send() {},
    on(channel, listener) { listeners.set(channel, listener); },
    removeListener(channel, listener) {
      if (listeners.get(channel) === listener) listeners.delete(channel);
    }
  };
  vm.runInNewContext(preload, {
    require: (name) => {
      assert.equal(name, 'electron');
      return { contextBridge: { exposeInMainWorld: (_name, api) => { exposed = api; } }, ipcRenderer };
    }
  });

  const claims = [];
  const unsubscribe = exposed.onCodexThreadClaimed((claim) => claims.push(claim));
  const listener = listeners.get('codex:threadClaimed');
  listener({}, { claimId: CLAIM, threadId: THREAD, cwd: 'D:/must-not-leak' });
  listener({}, { claimId: CLAIM.toUpperCase(), threadId: THREAD });
  listener({}, { claimId: CLAIM, threadId: 'bad' });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(claims)), [{ claimId: CLAIM, threadId: THREAD }]);
  assert.equal(typeof unsubscribe, 'function');
  unsubscribe();
  assert.equal(listeners.has('codex:threadClaimed'), false);

  const expiries = [];
  const unsubscribeExpiry = exposed.onCodexClaimExpired((claim) => expiries.push(claim));
  const expiryListener = listeners.get('codex:claimExpired');
  expiryListener({}, { claimId: CLAIM, reason: 'timeout', cwd: 'D:/must-not-leak' });
  expiryListener({}, { claimId: CLAIM, reason: 'other' });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(expiries)), [{ claimId: CLAIM, reason: 'timeout' }]);
  unsubscribeExpiry();
  assert.equal(listeners.has('codex:claimExpired'), false);
});

test('fresh preparation launches managed remote argv without resuming the stale UUID', async () => {
  const source = functionSource(renderer, 'spawnCodexColumn');
  const persisted = [];
  const columns = new Map();
  let globalColumnId = 0;
  const window = {
    CodexSpawn,
    electronAPI: {
      codexPrepareThread: async () => ({
        ok: true,
        mode: 'fresh',
        claimId: CLAIM,
        cwd: 'D:/project',
        remoteUrl: 'ws://127.0.0.1:4567',
        remoteTokenEnvName: 'CLAUDES_CODEX_BRIDGE_TOKEN',
        spawnTicket: 'a'.repeat(64)
      })
    }
  };
  const addColumn = (args, _row, opts) => {
    globalColumnId++;
    const col = {
      projectKey: 'D:/project', workspaceId: null, cwd: opts.cwd,
      cmdArgs: opts.persistedCmdArgs, codexThreadId: opts.codexThreadId || null,
      codexClaimId: opts.codexClaimId || null, codexManaged: !!opts.codexManaged
    };
    col.spawnArgs = args;
    columns.set(globalColumnId, col);
    columns.set(0, col); // extracted function's private id counter is not incremented by this stub
  };
  const persistSessions = () => {
    const col = columns.get(globalColumnId);
    persisted.push(CodexSpawn.codexPersistShape(col.cmdArgs, col.codexThreadId, col.codexManaged));
  };
  const spawn = new Function(
    'window', 'activeProjectKey', 'allColumns', 'addColumn', 'persistSessions',
    `let globalColumnId = 0; const getActiveState = () => ({pendingCodexSpawns: 0}); ${source}; return spawnCodexColumn;`
  )(window, 'D:/project', columns, addColumn, persistSessions);

  const spec = CodexSpawn.buildCodexRestore({
    kind: 'codex', codexThreadId: OLD_THREAD, codexPreset: 'auto'
  }, 'D:/project');
  const result = await spawn('D:/project', null, spec, { threadId: OLD_THREAD });
  const col = columns.get(1);

  assert.equal(result.managed, true);
  assert.equal(result.threadId, null);
  assert.equal(result.claimId, CLAIM);
  assert.equal(col.codexThreadId, null);
  assert.equal(col.codexClaimId, CLAIM);
  assert.equal(col.codexManaged, true);
  assert.equal(col.spawnArgs.includes('resume'), false);
  assert.equal(col.spawnArgs.includes(OLD_THREAD), false);
  assert.deepStrictEqual(col.spawnArgs.slice(col.spawnArgs.indexOf('-C'), col.spawnArgs.indexOf('-C') + 2), ['-C', 'D:/project']);
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].kind, 'codex');
  assert.equal(persisted[0].codexPreset, 'auto');
  assert.equal('codexThreadId' in persisted[0], false);
  assert.equal('codexClaimId' in persisted[0], false);

  const addStart = renderer.indexOf('function addColumn');
  const addSource = renderer.slice(addStart, renderer.indexOf('function addRow()', addStart));
  const pendingAt = addSource.indexOf("colData.codexManaged && colData.codexClaimId) showCtxMeterPlaceholder(colData, '…')");
  const fallbackAt = addSource.indexOf("markCodexFallback(colData)", pendingAt);
  assert.ok(pendingAt !== -1 && fallbackAt > pendingAt, 'a pending fresh claim must show managed loading state, not direct fallback');
});

test('reload restores a saved YOLO column to its verified thread without permission overrides', async () => {
  const source = functionSource(renderer, 'spawnCodexColumn');
  const columns = new Map();
  const preparedRequests = [];
  const persisted = [];
  let globalColumnId = 0;
  const window = {
    CodexSpawn,
    electronAPI: {
      codexPrepareThread: async (request) => {
        preparedRequests.push(request);
        return {
          ok: true,
          mode: 'resume',
          threadId: THREAD,
          remoteUrl: 'ws://127.0.0.1:4567',
          remoteTokenEnvName: 'CLAUDES_CODEX_BRIDGE_TOKEN',
          spawnTicket: 'b'.repeat(64)
        };
      }
    }
  };
  const addColumn = (args, _row, opts) => {
    globalColumnId++;
    const col = { projectKey: 'D:/project', workspaceId: null, spawnArgs: args, ...opts };
    columns.set(globalColumnId, col);
    columns.set(0, col);
  };
  const spawn = new Function(
    'window', 'activeProjectKey', 'allColumns', 'addColumn', 'persistSessions',
    `let globalColumnId = 0; const getActiveState = () => ({pendingCodexSpawns: 0}); ${source}; return spawnCodexColumn;`
  )(window, 'D:/project', columns, addColumn, () => {
    const col = columns.get(globalColumnId);
    persisted.push(CodexSpawn.codexPersistShape(col.persistedCmdArgs, col.codexThreadId, col.codexManaged));
  });

  const original = CodexSpawn.buildCodexSpawn('D:/project', 'yolo', {
    model: 'gpt-6-astra', effort: 'xhigh', tier: 'priority'
  });
  const saved = JSON.parse(JSON.stringify(CodexSpawn.codexPersistShape(original.args, THREAD, true)));
  const restored = CodexSpawn.buildCodexRestore(saved, 'D:/project', CodexModels);
  const result = await spawn('D:/project', null, restored, { threadId: saved.codexThreadId });
  const col = columns.get(1);
  assert.deepStrictEqual(preparedRequests, [{ cwd: 'D:/project', threadId: THREAD }]);
  assert.equal(result.managed, true);
  assert.equal(result.threadId, THREAD);
  assert.equal(col.codexThreadId, THREAD);
  assert.equal(col.codexClaimId, undefined);
  assert.equal(col.spawnTicket, 'b'.repeat(64));
  assert.deepStrictEqual(col.spawnArgs, [
    'resume', '--model', 'gpt-6-astra', '-c', 'model_reasoning_effort=xhigh', '-c', 'service_tier=priority',
    '--remote', 'ws://127.0.0.1:4567', '--remote-auth-token-env', 'CLAUDES_CODEX_BRIDGE_TOKEN', THREAD
  ]);
  assert.deepStrictEqual(col.persistedCmdArgs, original.args);
  assert.deepStrictEqual(persisted, [saved]);
});

test('matching claim atomically adopts and persists the real UUID while rejecting replay and ambiguity', async () => {
  const source = functionSource(renderer, 'handleCodexThreadClaimed');
  const allColumns = new Map();
  const persisted = [];
  const started = [];
  const applied = [];
  const first = {
    cmd: 'codex', codexManaged: true, codexClaimId: CLAIM, codexClaimCwd: 'D:/project',
    codexThreadId: null, cwd: 'D:/project', projectKey: 'D:/project', workspaceId: null
  };
  allColumns.set(1, first);
  const window = {
    CodexSpawn,
    electronAPI: { codexGetThreadState: async () => ({ threadId: THREAD, status: 'idle' }) }
  };
  const handle = new Function(
    'allColumns', 'window', 'persistSessions', 'startCodexThreadState', 'applyCodexThreadState',
    `${source}; return handleCodexThreadClaimed;`
  )(
    allColumns, window,
    (projectKey, workspaceId) => persisted.push([projectKey, workspaceId, first.codexThreadId, first.codexClaimId]),
    (id) => started.push(id),
    (col, state) => applied.push([col, state])
  );

  handle({ claimId: CLAIM, threadId: THREAD });
  assert.equal(first.codexThreadId, THREAD);
  assert.equal(first.codexClaimId, null);
  assert.equal(first.codexClaimCwd, null);
  assert.deepStrictEqual(persisted, [['D:/project', null, THREAD, null]]);
  assert.deepStrictEqual(started, [1]);

  handle({ claimId: CLAIM, threadId: OLD_THREAD });
  assert.equal(first.codexThreadId, THREAD);
  assert.equal(persisted.length, 1);

  first.codexThreadId = null;
  first.codexClaimId = CLAIM;
  first.codexClaimCwd = 'D:/other';
  handle({ claimId: CLAIM, threadId: OLD_THREAD });
  assert.equal(first.codexThreadId, null);
  assert.equal(persisted.length, 1);

  const duplicateClaim = { ...first, codexThreadId: null, codexClaimId: CLAIM, codexClaimCwd: 'D:/other', cwd: 'D:/other', projectKey: 'D:/other' };
  first.codexClaimId = CLAIM;
  first.codexClaimCwd = 'D:/project';
  allColumns.set(2, duplicateClaim);
  handle({ claimId: CLAIM, threadId: OLD_THREAD });
  assert.equal(first.codexThreadId, null);
  assert.equal(duplicateClaim.codexThreadId, null);
  assert.equal(persisted.length, 1);
});

test('one that another terminal in the folder may have started is looked at before anything is sent to it', () => {
  const run = (threadId) => {
    const col = { cmd: 'codex', codexManaged: true, codexClaimId: null, codexThreadId: THREAD, cwd: 'D:/project' }, other = { ...col, codexThreadId: OLD_THREAD };
    new Function('allColumns', 'window', `${functionSource(renderer, 'handleCodexThreadClaimed')}; return handleCodexThreadClaimed;`)(new Map([[1, col], [2, other]]), { CodexSpawn })({ claimId: CLAIM, threadId, unsure: true });
    return [!!col.codexMoved, !!other.codexMoved, col.codexThreadId];
  };
  assert.deepStrictEqual([run(THREAD), run('019fb86e-0000-7580-8b4d-a512d317bcab')], [[true, false, THREAD], [false, false, THREAD]]);
});

test('and the word of it gets all the way from the service to the column, through the real bridge', async () => {
  const { EventEmitter } = require('node:events');
  const { CodexAppServerService } = require('../lib/codex-app-server');
  let exposed, toWindow, n = 0;
  vm.runInNewContext(preload, { require: () => ({ contextBridge: { exposeInMainWorld: (_name, api) => { exposed = api; } }, ipcRenderer: { invoke() {}, send() {}, removeListener() {}, on: (channel, go) => { if (channel === 'codex:threadClaimed') toWindow = go; } } }) });
  const publish = new Function('BrowserWindow', 'isCodexThreadId', `${functionSource(main, 'publishCodexThreadClaimed')}; return publishCodexThreadClaimed;`)(
    { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: (_channel, claim) => toWindow({}, structuredClone(claim)) } }] }, CodexSpawn.isCodexThreadId);
  const service = new CodexAppServerService({ token: 'a-main-owned-capability-token', platform: 'win32', spawnProcess: () => new EventEmitter(), createSocket: () => new EventEmitter(), randomBytes: (size) => Buffer.alloc(size, ++n), setTimeout: () => ({ unref() {} }), clearTimeout: () => {}, onThreadClaimed: publish });
  service.client = { request: () => Promise.reject(new Error('unused')) };
  service.remoteUrl = 'ws://127.0.0.1:4567';
  const { claimId } = await service.prepareThread({ cwd: 'D:/project' });
  const col = { cmd: 'codex', codexManaged: true, codexClaimId: claimId, codexClaimCwd: 'D:/project', codexThreadId: null, cwd: 'D:/project' };
  exposed.onCodexThreadClaimed(new Function('allColumns', 'window', 'persistSessions', 'startCodexThreadState', `${functionSource(renderer, 'handleCodexThreadClaimed')}; return handleCodexThreadClaimed;`)(new Map([[1, col]]), { CodexSpawn }, () => {}, () => {}));
  const starts = (id) => service.handleNotification({ method: 'thread/started', params: { thread: { id, cwd: 'd:/Project', status: { type: 'idle' } } } });
  starts(OLD_THREAD);
  assert.deepStrictEqual([col.codexThreadId, !!col.codexMoved], [OLD_THREAD, false]);
  starts(THREAD);
  assert.equal(col.codexMoved, true, 'nothing more is sent to it');
});

test('expired fresh claims leave the loading state and persist an explicit untracked state', () => {
  const source = functionSource(renderer, 'handleCodexClaimExpired');
  const col = {
    cmd: 'codex', codexManaged: true, codexClaimId: CLAIM, codexClaimCwd: 'D:/project',
    codexThreadId: null, cwd: 'D:/project', projectKey: 'D:/project', workspaceId: null
  };
  const allColumns = new Map([[1, col]]);
  const persisted = [];
  const marked = [];
  const activity = [];
  const handle = new Function(
    'window', 'allColumns', 'persistSessions', 'markCodexClaimExpired', 'setColumnActivity',
    `${source}; return handleCodexClaimExpired;`
  )({ CodexSpawn }, allColumns, (...args) => persisted.push(args), (...args) => marked.push(args),
    (...args) => activity.push(args));

  handle({ claimId: CLAIM, reason: 'timeout' });
  assert.equal(col.codexManaged, false);
  assert.equal(col.codexClaimId, null);
  assert.equal(col.codexClaimCwd, null);
  assert.deepStrictEqual(persisted, [['D:/project', null]]);
  assert.deepStrictEqual(marked, [[col, 'timeout']]);
  assert.deepStrictEqual(activity, [[1, 'waiting']]);
});

test('restart uses the mode-aware attach builder and stores a pending fresh claim', () => {
  const restart = functionSource(renderer, 'restartColumn');
  assert.match(restart, /buildCodexRemoteAttach\(col\.cmdArgs \|\| \[\], preparedThread\)/);
  assert.match(restart, /preparedThread\.mode === 'fresh'[\s\S]*col\.codexThreadId = null/);
  assert.match(restart, /col\.codexClaimId = preparedThread\.claimId/);
  assert.match(restart, /persistSessions\(col\.projectKey, col\.workspaceId\)/);
});

test('respawn reattaches the YOLO conversation without changing its persisted permissions', async () => {
  const semanticArgs = CodexSpawn.buildCodexSpawn('D:/project/worktree', 'yolo').args;
  const col = {
    cmd: 'codex', cmdArgs: semanticArgs.slice(), codexThreadId: THREAD, codexManaged: true,
    cwd: 'D:/project/worktree', projectKey: 'D:/project', workspaceId: 'workspace-1',
    element: { querySelector: () => null },
    terminal: { clear() {}, cols: 100, rows: 30 }
  };
  const sent = [];
  const persisted = [];
  const watched = [];
  const preparedRequests = [];
  const context = {
    allColumns: new Map([[1, col]]),
    outputBatcher: null,
    window: {
      CodexSpawn, SessionTarget,
      electronAPI: {
        codexPrepareThread: async (request) => {
          preparedRequests.push(request);
          return {
            ok: true, mode: 'resume', threadId: THREAD,
            remoteUrl: 'ws://127.0.0.1:4567', remoteTokenEnvName: 'CLAUDES_CODEX_BRIDGE_TOKEN',
            spawnTicket: 'c'.repeat(64)
          };
        }
      }
    },
    fitTerminal() {}, bindColumnBaseUrl() {}, replaceProgram() {}, setColumnActivity(id, state) { col.activityState = state; },
    startCodexThreadState: (id) => watched.push(id),
    persistSessions: (projectKey, workspaceId) => persisted.push({
      projectKey, workspaceId,
      session: CodexSpawn.codexPersistShape(col.cmdArgs, col.codexThreadId, col.codexManaged)
    }),
    wsSend: (message) => sent.push(message),
    gatedWsSend: (message) => sent.push(message)
  };
  vm.runInNewContext(functionSource(renderer, 'restartColumn'), context);
  await context.restartColumn(1);

  assert.deepStrictEqual(JSON.parse(JSON.stringify(preparedRequests)), [{ cwd: col.cwd, threadId: THREAD, mustExist: false }]);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(sent)), [
    { type: 'kill', id: 1 },
    {
      type: 'create', id: 1, cols: 100, rows: 30, cwd: col.cwd, cmd: 'codex',
      args: ['resume', '--remote', 'ws://127.0.0.1:4567', '--remote-auth-token-env', 'CLAUDES_CODEX_BRIDGE_TOKEN', THREAD],
      spawnTicket: 'c'.repeat(64)
    }
  ]);
  assert.deepStrictEqual(watched, [1]);
  assert.equal(col.activityState, 'waiting');
  assert.equal(col.codexThreadId, THREAD);
  assert.equal(col.codexManaged, true);
  assert.equal(col.codexClaimId, null);
  assert.deepStrictEqual(col.cmdArgs, semanticArgs);
  assert.deepStrictEqual(persisted, [{
    projectKey: col.projectKey, workspaceId: col.workspaceId,
    session: CodexSpawn.codexPersistShape(semanticArgs, THREAD, true)
  }]);
});

// Runs restartColumn with stand-ins. `during` happens while the new chat, or a check on the disk, is being waited for.
async function restartWith(more, into, answer, during = () => {}) {
  const col = { cmdArgs: [], cwd: 'D:/p', projectKey: 'D:/p', program: 0, element: { querySelector: () => null }, terminal: { clear() {}, cols: 100, rows: 30 }, ...more };
  const sent = [], released = [], asked = [];
  const context = {
    allColumns: new Map([[1, col]]), outputBatcher: null, codexWatchCounts: new Map(), updateCodexWatchBadge() {}, buildResumeArgs: (c) => (c.sessionId ? ['--resume', c.sessionId] : []),
    window: { CodexSpawn, SessionTarget, McpProject: { appendProjectMcpArgs: (a) => a }, electronAPI: {
      codexPrepareThread: async (r) => { asked.push(JSON.parse(JSON.stringify(r))); during(col, context); return answer; }, codexReleaseClaim: (id) => released.push(id),
      sessionExists: async (cwd, id) => { during(col, context); return id !== 'missing'; }, buildProjectMcpConfig: async () => { during(col, context); return null; },
    } },
    fitTerminal() {}, bindColumnBaseUrl() {}, replaceProgram(c) { c.program++; }, setColumnActivity() {}, startCodexThreadState() {}, showCtxMeterPlaceholder() {}, persistSessions() {}, showToast() {},
    wsSend: (m) => sent.push(m), gatedWsSend: (m) => sent.push(m),
  };
  vm.runInNewContext(functionSource(renderer, 'restartColumn'), context);
  const went = await context.restartColumn(1, false, into);
  return { went, col, sent: sent.map((m) => m.type), args: sent.filter((m) => m.type === 'create').map((m) => m.args.join(' ')), released, asked, again: () => context.restartColumn(1) };
}

test('changing chat happens in full, or leaves the terminal and its chat alone', async () => {
  const codex = { cmd: 'codex', codexManaged: true, codexThreadId: OLD_THREAD, codexMoved: true };
  const found = { ok: true, mode: 'resume', threadId: THREAD, remoteUrl: 'ws://127.0.0.1:1', remoteTokenEnvName: 'CLAUDES_CODEX_BRIDGE_TOKEN', spawnTicket: 'c'.repeat(64) };
  const fresh = { ...found, mode: 'fresh', threadId: undefined, claimId: CLAIM };
  const done = await restartWith(codex, { threadId: THREAD, fine: () => true }, found);
  assert.deepStrictEqual([done.went, done.sent, done.col.codexThreadId, done.col.codexMoved, done.asked[0].mustExist], [true, ['kill', 'create'], THREAD, false, true]);
  const missing = await restartWith(codex, { threadId: THREAD, fine: () => true }, { ok: false });
  assert.deepStrictEqual([missing.went, missing.sent, missing.col.codexThreadId, missing.col.codexMoved], [undefined, [], OLD_THREAD, true]);
  let asking = false; // an approval question arrives while the new chat is got ready
  const late = await restartWith(codex, { threadId: null, fine: () => !asking }, fresh, () => { asking = true; });
  assert.deepStrictEqual([late.went, late.sent, late.col.codexThreadId, late.released], [undefined, [], OLD_THREAD, [CLAIM]]);
});

test('a Claude restart that has been overtaken, or whose column has closed, starts nothing', async () => {
  const closed = await restartWith({ sessionId: 'B' }, undefined, null, (col, app) => app.allColumns.clear());
  assert.deepStrictEqual(closed.sent, []);
  const overtaken = await restartWith({ sessionId: 'missing' }, undefined, null, (col) => { col.sessionId = 'C'; col.program++; });
  assert.deepStrictEqual([overtaken.sent, overtaken.col.sessionId], [[], 'C']);
  assert.deepStrictEqual((await restartWith({ sessionId: 'B' })).args, ['--resume B']);
});
