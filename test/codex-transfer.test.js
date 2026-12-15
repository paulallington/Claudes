'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const CodexSpawn = require('../lib/codex-spawn');
const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');
const thread = '019fb86e-d6c5-7202-bf7c-258981429c4a';

test('popout and docking reattach the same managed PTY without transient credentials', async () => {
  const project = 'D:/project';
  const col = { cmd: 'codex', cwd: project, codexManaged: true, codexThreadId: thread, spawnTicket: 'private',
    cmdArgs: ['-a', 'untrusted', '-s', 'read-only'], spawnSessionTokens: 200 };
  const state = { columns: new Map([[8, col]]) };
  let sent, received;
  const ctx = {
    window: { CodexSpawn, electronAPI: { saveSessions() {}, popOutProject() {},
      async popoutSetTransfer(_, transfer) { sent = transfer; } } },
    projectStates: new Map([[project, state]]), activeProjectKey: project,
    popoutMode: true, popoutProjectKey: project, config: { projects: [{ path: project }] },
    disposeColumnLocalOnly() {}, persistSessions() {}, activatePopoutProject() {}, setActiveProject() {},
    getOrCreateProjectState() { return state; }, addColumn(args, row, opts) { received = opts; }
  };
  vm.runInNewContext(renderer.slice(renderer.indexOf('async function prepareAndPopOut('),
    renderer.indexOf('function disposeColumnLocalOnly(')), ctx);
  await ctx.prepareAndPopOut(project);
  ctx.projectStates.set(project, state);
  for (const list of [sent, await ctx.window.collectPopoutTransferForClose()]) {
    assert.equal(JSON.stringify(list).includes('private'), false);
    ctx.applyTransferredColumns(0, list);
    assert.equal(received.reattachPtyId, 8);
    assert.equal(received.codexThreadId, thread);
    assert.equal(received.codexManaged, true);
    assert.equal(received.spawnSessionTokens, 200);
    assert.equal(received.workspaceId, null);
  }
});

test('Dock waits for the popout close handler to deliver the transfer before broadcasting', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const calls = [];
  let dock;
  const ctx = {
    ipcMain: { handle: (name, fn) => { dock = fn; } },
    readConfig: () => ({ projects: [{path:'project'}] }), scheduleWriteConfig() {},
    broadcastConfigUpdated() { calls.push('broadcast'); },
    popoutWindows: new Map([['project', { isDestroyed: () => false, close: () => calls.push('close') }]])
  };
  vm.runInNewContext(main.slice(main.indexOf("ipcMain.handle('project:popIn'"),
    main.indexOf("ipcMain.handle('project:focusPopoutWindow'")), ctx);
  dock({}, 'project');
  assert.deepEqual(calls, ['close']);
});

test('a config broadcast keeps a popout on its own primary workspace and spawn settings', () => {
  let update;
  const ctx = {
    popoutMode: true, popoutProjectKey: 'driver', config: { projects: [] }, activeProjectNameEl: {},
    document: {}, window: { electronAPI: { onConfigUpdated: fn => { update = fn; } } },
    loadSpawnOptions() {}
  };
  vm.runInNewContext(renderer.slice(renderer.indexOf('if (window.electronAPI && window.electronAPI.onConfigUpdated)'),
    renderer.indexOf('async function prepareAndPopOut(')), ctx);
  update({ activeProjectIndex: 0, projects: [{path:'other'}, {path:'driver', activeWorkspaceId:'sub'}] });
  assert.equal(ctx.config.activeProjectIndex, 1);
  assert.equal(ctx.config.projects[1].activeWorkspaceId, null);
});

test('the popout can read the latest project default and popout flag on first load', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  let popOut, observed;
  let disk = { projects: [{path:'project'}] };
  let pending = { projects: [{ path:'project', spawnOptions:{defaultAgent:'codex'} }] };
  const ctx = {
    ipcMain: { handle: (name, fn) => { popOut = fn; } },
    readConfig: () => structuredClone(disk),
    scheduleWriteConfig(cfg) { pending = cfg; },
    flushPendingConfig() { if (pending) disk = pending; pending = null; },
    broadcastConfigUpdated() {}, createProjectWindow() { observed = disk.projects[0]; }
  };
  vm.runInNewContext(main.slice(main.indexOf("ipcMain.handle('project:popOut'"),
    main.indexOf("ipcMain.handle('project:popIn'")), ctx);
  popOut({}, 'project');
  assert.equal(observed.poppedOut, true);
  assert.equal(observed.spawnOptions.defaultAgent, 'codex');
});
