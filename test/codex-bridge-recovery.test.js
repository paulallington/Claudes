'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

test('bridge loss notifies windows and concurrent retries share one fully configured service', async () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const events = [];
  const instances = [];
  let ready;
  const ctx = {
    hasCodex: () => true, getCodexCommand: () => 'codex', CODEX_BRIDGE_TOKEN: 'fake',
    process, app: { getVersion: () => '1' }, spawn() {}, diagLog() {}, isQuitting: false,
    codexAppServer: null, codexStartingService: null, codexBridgeRemoteUrl: '',
    codexBridgeStartPromise: null, codexBridgeDisabled: false,
    publishCodexThreadState() {}, publishCodexThreadClaimed() {}, publishCodexClaimExpired() {},
    BrowserWindow: { getAllWindows: () => [{
      isDestroyed: () => false, webContents: { send: (...args) => events.push(args) }
    }] },
    CodexAppServerService: class {
      constructor(opts) { instances.push(this); this.opts = opts; }
      async ensureStarted() { this.remoteUrl = 'ws://127.0.0.1:4567'; }
      stop() {}
    },
    configurePtyCodexBridge: () => new Promise(resolve => { ready = resolve; })
  };
  vm.runInNewContext(main.slice(main.indexOf('async function startCodexAppServer()'),
    main.indexOf("ipcMain.handle('codex:getCatalog'")), ctx);
  const first = ctx.ensureCodexAppServer();
  await new Promise(setImmediate);
  ready();
  const service = await first;
  service.opts.onUnavailable();
  assert.deepEqual(events, [['codex:bridgeLost']]);
  const retry = ctx.ensureCodexAppServer();
  await new Promise(setImmediate);
  assert.equal(instances.length, 2);
  let early = false;
  const concurrent = ctx.ensureCodexAppServer().then(value => { early = true; return value; });
  await new Promise(setImmediate);
  assert.equal(early, false);
  ready();
  assert.equal(await retry, instances[1]);
  assert.equal(await concurrent, instances[1]);
  assert.equal(instances.length, 2);
  ctx.isQuitting = true;
  instances[1].opts.onUnavailable();
  assert.equal(await ctx.ensureCodexAppServer(), null);
  assert.equal(instances.length, 2);
});

const CodexSpawn = require('../lib/codex-spawn');
const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');
const threadId = '019fb86e-d6c5-7202-bf7c-258981429c4a';

test('the Retry overlay lets the user spawn one direct column and keeps Retry available', () => {
  const launches = [];
  const ctx = {
    window: { CodexSpawn }, codexRestoreModels: () => require('../lib/codex-models'),
    document: { createElement: () => ({
      children: [], appendChild(child) { this.children.push(child); },
      addEventListener(event, fn) { this[event] = fn; }
    }) },
    addColumn: (...args) => launches.push(args), persistSessions() {}
  };
  const start = renderer.indexOf('function createExitOverlay(');
  vm.runInNewContext(renderer.slice(start, renderer.indexOf('\n}', start) + 2), ctx);
  const col = { cmd: 'codex', cmdArgs: [], cwd: 'D:/test', codexRetryThreadId: threadId };
  const [, retry, direct] = ctx.createExitOverlay(1, null, col).children;
  assert.equal(direct.textContent, 'Spawn direct column');
  assert.equal(direct.className, retry.className);
  direct.click();
  direct.click();
  assert.equal(launches.length, 1);
  assert.equal(direct.disabled, true);
  assert.ok(!retry.disabled);
  assert.equal(col.codexRetryThreadId, threadId);
});

test('failed resume parks a retryable column and a wake-up retry uses the same thread exactly once', async () => {
  const allColumns = new Map();
  const requests = [], sent = [], saved = [];
  let ready = false;
  const ctx = {
    allColumns, globalColumnId: 0, activeProjectKey: 'D:/test', outputBatcher: null,
    getActiveState: () => ({ pendingCodexSpawns: 0 }),
    window: { CodexSpawn, SessionTarget: require('../lib/session-target'), electronAPI: {
      async codexPrepareThread(req) {
        requests.push(req.threadId);
        return ready ? { ok: true, mode: 'resume', threadId, remoteUrl: 'ws://127.0.0.1:1234',
          remoteTokenEnvName: 'CLAUDES_CODEX_BRIDGE_TOKEN', spawnTicket: 'f'.repeat(64) } : { ok: false };
      }
    } },
    addColumn(args, row, opts) {
      allColumns.set(1, { ...opts, cmdArgs: opts.persistedCmdArgs, element: { querySelector: () => null },
        projectKey: ctx.activeProjectKey, terminal: { clear() {}, cols: 80, rows: 30 } });
      ctx.globalColumnId = 1;
    },
    persistSessions() { saved.push(CodexSpawn.codexColumnIntent(allColumns.get(1))); },
    fitTerminal() {}, bindColumnBaseUrl() {}, setColumnActivity() {}, startCodexThreadState() {}, replaceProgram() {},
    wsSend: msg => sent.push(msg), gatedWsSend: msg => sent.push(msg),
    showCodexRetry(id, col) { col.codexRetryThreadId = col.codexThreadId || col.codexRetryThreadId; }
  };
  for (const name of ['spawnCodexColumn', 'restartColumn']) {
    const start = renderer.indexOf('async function ' + name + '(');
    vm.runInNewContext(renderer.slice(start, renderer.indexOf('\n}', start) + 2), ctx);
  }
  await ctx.spawnCodexColumn('D:/test', null, CodexSpawn.buildCodexSpawn('D:/test', 'auto'), { threadId });
  const col = allColumns.get(1);
  assert.equal(col.codexRetryThreadId, threadId);
  assert.equal(col.codexManaged, false);
  assert.equal(saved[0].codexThreadId, threadId);
  await ctx.restartColumn(1);
  assert.deepEqual(sent, []);
  ready = true;
  await Promise.all([ctx.restartColumn(1), ctx.restartColumn(1)]);
  assert.deepEqual(requests, [threadId, threadId, threadId]);
  assert.equal(sent.filter(m => m.type === 'create').length, 1);
  assert.equal(sent.at(-1).args.at(-1), threadId);
  assert.equal(col.codexRetryThreadId, null);
  assert.equal(col.codexThreadId, threadId);
  assert.equal(col.codexManaged, true);
});
