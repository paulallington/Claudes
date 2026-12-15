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
