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
    maximizedColumnId: null, // a renderer global the transfer code reads
    persistChain: new Map(), unsavedChats: new Map(),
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

test('a stuck transfer times out once and parks only pending Codex columns for Retry', { timeout: 2000 }, async () => {
  const managed = { cmd: 'codex', codexManaged: true, codexThreadId: thread };
  const state = { restoringLayout: true, restorePromise: new Promise(() => {}), columns: new Map([
    [1, { ...managed, codexRestarting: true }],
    [2, { cmd: 'codex', codexClaimId: 'pending', codexRetryThreadId: thread }],
    [3, managed]
  ]) };
  let elapsed = 0, warnings = 0;
  const ctx = {
    maximizedColumnId: null, // a renderer global the transfer code reads
    persistChain: new Map(), unsavedChats: new Map(),
    window: { CodexSpawn }, Date: { now: () => elapsed }, console: { warn() { warnings++; } },
    setTimeout(fn, ms) { elapsed += ms; assert.ok(elapsed <= 20100); fn(); }
  };
  const start = renderer.indexOf('async function collectColumnTransfer(');
  vm.runInNewContext(renderer.slice(start, renderer.indexOf('\n}', start) + 2), ctx);
  const list = await ctx.collectColumnTransfer(state, 'project');
  assert.equal(elapsed, 20000);
  assert.equal(warnings, 1);
  for (const entry of list.slice(0, 2)) {
    assert.equal(entry.codexManaged, false);
    assert.equal(entry.codexThreadId, null);
    assert.equal(entry.codexRetryThreadId, thread);
  }
  assert.equal(list[2].codexManaged, true);
  assert.equal(list[2].codexThreadId, thread);
});

test('Pop Out waits for concurrent Codex preparations including a failed one', { timeout: 2000 }, async () => {
  const pending = [], state = { columns: new Map(), pendingCodexSpawns: 0 };
  const ctx = {
    maximizedColumnId: null, // a renderer global the transfer code reads
    persistChain: new Map(), unsavedChats: new Map(),
    projectStates: new Map([['project', state]]), stateKey: key => key,
    window: { CodexSpawn, electronAPI: {
      codexPrepareThread: () => new Promise((resolve, reject) => pending.push({ resolve, reject }))
    } },
    globalColumnId: 0, allColumns: state.columns, persistSessions() {}, setTimeout,
    addColumn(args, row, opts) { state.columns.set(++ctx.globalColumnId, opts); }
  };
  for (const name of ['spawnCodexColumn', 'collectColumnTransfer']) {
    const start = renderer.indexOf('async function ' + name + '(');
    vm.runInNewContext(renderer.slice(start, renderer.indexOf('\n}', start) + 2), ctx);
  }
  const spawn = () => ctx.spawnCodexColumn('project', null, null, { columnOpts: { projectKey: 'project' } });
  const first = spawn(), second = spawn();
  const transfer = ctx.collectColumnTransfer(state, 'project');
  pending[0].reject(Error('unavailable'));
  await first;
  assert.equal(state.pendingCodexSpawns, 1);
  pending[1].resolve({ ok: false });
  await second;
  assert.equal(state.pendingCodexSpawns, 0);
  assert.equal((await transfer).length, 2);
});

test('only a validated retry ID prevents PTY reattachment', async () => {
  const start = renderer.indexOf('  scheduleAttach(async function');
  const attach = renderer.slice(start, renderer.indexOf('  terminal.onData(', start));
  for (const raw of ['invalid', thread]) {
    const sent = [];
    const colData = { codexRetryThreadId: CodexSpawn.isCodexThreadId(raw) ? raw : null };
    const ctx = {
      colData, id: 8, cmd: 'codex', allColumns: new Map([[8, colData]]),
      opts: { reattachPtyId: 8, codexRetryThreadId: raw }, scheduleAttach: run => run(),
      fitTerminal() {}, fitAddon: {}, terminal: { write() {} }, wsSend: msg => sent.push(msg.type)
    };
    await vm.runInNewContext(attach, ctx);
    assert.deepEqual(sent, raw === thread ? [] : ['reattach']);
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
  let update, reloads = 0;
  const ctx = {
    popoutMode: true, popoutProjectKey: 'driver', config: { projects: [] }, activeProjectNameEl: {},
    document: {}, window: { electronAPI: { onConfigUpdated: fn => { update = fn; } } },
    loadSpawnOptions() { reloads++; }
  };
  vm.runInNewContext(renderer.slice(renderer.indexOf('if (window.electronAPI && window.electronAPI.onConfigUpdated)'),
    renderer.indexOf('async function prepareAndPopOut(')), ctx);
  update({ activeProjectIndex: 0, projects: [{path:'other'}, {path:'driver', activeWorkspaceId:'sub',
    spawnOptions: { defaultAgent: 'codex', bare: true } }] });
  assert.equal(ctx.config.activeProjectIndex, 1);
  assert.equal(ctx.config.projects[1].activeWorkspaceId, null);
  assert.equal(reloads, 1);
  update({ projects: [{path:'driver', name:'Renamed', spawnOptions: { bare: true, defaultAgent: 'codex' }},
    {path:'other', spawnOptions: { bare: false }}] });
  assert.equal(reloads, 1);
  update({ projects: [{path:'driver', spawnOptions: { bare: false, defaultAgent: 'codex' }}] });
  assert.equal(reloads, 2);
  update({ projects: [{path:'driver'}] });
  assert.equal(reloads, 3);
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

test('popout keeps minimised columns in dock order and the maximised column', async () => {
  const project = 'D:/project';
  const cols = new Map([
    [1, { cwd: project }],
    [2, { cwd: project, minimized: true }],
    [3, { cwd: project }],
    [4, { cwd: project, minimized: true }],
  ]);
  const state = { columns: cols, minimized: [4, 2] };
  let sent;
  const minimised = [], maximised = [];
  const ctx = {
    maximizedColumnId: 3,
    persistChain: new Map(), unsavedChats: new Map(),
    window: { CodexSpawn, electronAPI: { saveSessions() {}, popOutProject() {},
      async popoutSetTransfer(_, transfer) { sent = transfer; } } },
    projectStates: new Map([[project, state]]), activeProjectKey: project,
    popoutMode: true, popoutProjectKey: project, config: { projects: [{ path: project }] },
    disposeColumnLocalOnly() {}, persistSessions() {}, activatePopoutProject() {}, setActiveProject() {},
    getOrCreateProjectState() { return state; }, addColumn() {},
    allColumns: { has: (id) => cols.has(id) },
    minimizeColumn(id) { minimised.push(id); },
    toggleMaximizeColumn(id) { maximised.push(id); },
  };
  vm.runInNewContext(renderer.slice(renderer.indexOf('async function prepareAndPopOut('),
    renderer.indexOf('function disposeColumnLocalOnly(')), ctx);
  await ctx.prepareAndPopOut(project);
  assert.deepEqual(Array.from(sent, (e) => [e.ptyId, e.minimizedIndex, e.maximized]),
    [[1, -1, false], [2, 1, false], [3, -1, true], [4, 0, false]]);
  ctx.maximizedColumnId = null; // the receiving window has nothing maximised
  ctx.applyTransferredColumns(0, sent);
  assert.deepEqual(minimised, [4, 2]);
  assert.deepEqual(maximised, [3]);
});

test('docking does not take over a column already maximised in the receiving window', () => {
  const project = 'D:/project';
  const maximised = [];
  const ctx = {
    maximizedColumnId: 99, activeProjectKey: null,
    window: { CodexSpawn }, config: { projects: [{ path: project }] }, popoutMode: false,
    getOrCreateProjectState() { return { columns: new Map() }; }, addColumn() {},
    setActiveProject() {}, persistSessions() {}, minimizeColumn() {},
    allColumns: { has: () => true },
    toggleMaximizeColumn(id) { maximised.push(id); },
  };
  const start = renderer.indexOf('function applyTransferredColumns(');
  vm.runInNewContext(renderer.slice(start, renderer.indexOf('function disposeColumnLocalOnly(')), ctx);
  ctx.applyTransferredColumns(0, [{ ptyId: 5, minimizedIndex: -1, maximized: true }]);
  assert.deepEqual(maximised, []);
});

test('a project whose saved chats did not all open says so to the window it moves to', async () => {
  const project = 'D:/project';
  const cut = (from, to) => { const s = renderer.indexOf(from); return renderer.slice(s, renderer.indexOf(to, s)); };
  const order = [];
  for (const [flags, expected] of [[{ restoreFailed: true, restoredChats: ['a'] }, true], [{ unopenedChats: ['x'] }, false], [{ restoringLayout: true }, true], [{ unopenedChats: [] }, undefined], [{}, undefined]]) {
    const chain = new Map();
    chain.set(project, Promise.resolve().then(() => { chain.set(project, new Promise((r) => setTimeout(r, 15)).then(() => order.push('saved'))); })); // another save joins the queue
    let clock = 0;
    const ctx = { maximizedColumnId: null, persistChain: chain, window: { CodexSpawn }, console: { warn() {} }, Date: { now: () => clock }, setTimeout(fn, ms) { if (ms === 5000) return; clock += 5000; fn(); } };
    vm.runInNewContext(cut('async function collectColumnTransfer(', '\nfunction applyTransferredColumns('), ctx);
    const list = await ctx.collectColumnTransfer({ columns: new Map([[1, { cmd: 'claude' }]]), ...flags }, project);
    order.push('moved');
    const there = { columns: new Map() };
    const other = { maximizedColumnId: null, activeProjectKey: null, popoutMode: false, window: { CodexSpawn },
      config: { projects: [{ path: project }] }, getOrCreateProjectState: () => there, addColumn() {}, setActiveProject() {},
      persistSessions() { order.push('there ' + !!there.restoreFailed); }, allColumns: { has: () => false }, minimizeColumn() {}, toggleMaximizeColumn() {} };
    vm.runInNewContext(cut('function applyTransferredColumns(', 'function disposeColumnLocalOnly('), other);
    other.applyTransferredColumns(0, JSON.parse(JSON.stringify(list)));
    assert.equal(there.restoreFailed, expected);
    if (expected !== undefined) assert.deepEqual(Array.from(there.unopenedChats), flags.unopenedChats || []); // known ones go across with it
    if (flags.restoredChats) assert.deepEqual(Array.from(there.restoredChats), ['a']);
  }
  assert.deepEqual(order.slice(0, 3), ['saved', 'moved', 'there true']); // the flag is set before the first save
});

test('a file that stays locked cannot hold up a move to another window for long', { timeout: 2000 }, async () => {
  const chain = new Map(), limits = [];
  let stop = false;
  const again = () => stop || chain.set('project', new Promise((r) => setImmediate(r)).then(again)); // another save always joins
  again();
  const ctx = { maximizedColumnId: null, persistChain: chain, window: { CodexSpawn }, Date, console,
    setTimeout(fn, ms) { limits.push(ms); setTimeout(fn, 20); } };
  const start = renderer.indexOf('async function collectColumnTransfer(');
  vm.runInNewContext(renderer.slice(start, renderer.indexOf('\n}', start) + 2), ctx);
  const list = await ctx.collectColumnTransfer({ columns: new Map([[1, { sessionId: 'one' }]]), restoringLayout: false, closedChats: [] }, 'project');
  assert.equal(list.length, 1);
  assert.deepEqual(limits, [5000]);
  stop = true;
});

test('a project does not move to its own window while a chat moved between workspaces is half saved', async () => {
  const waiting = new Map([[null, {}], ['w', {}]]), told = [];
  const state = { columns: new Map([[1, { sessionId: 'one' }]]) };
  const states = new Map([['project', state]]);
  const ctx = { maximizedColumnId: null, persistChain: new Map(), unsavedChats: new Map([['project', waiting]]), console, Date, setTimeout, showToast: (m) => told.push(m),
    disposeColumnLocalOnly() { assert.fail('its columns were closed'); }, projectStates: states,
    window: { CodexSpawn, electronAPI: { popOutProject() { assert.fail('it moved'); }, popoutSetTransfer() { assert.fail('it was handed over'); } } } };
  const cut = (from, to) => { const s = renderer.indexOf(from); return renderer.slice(s, renderer.indexOf(to, s)); };
  vm.runInNewContext(cut('async function prepareAndPopOut(', 'window.collectPopoutTransferForClose'), ctx);
  await ctx.prepareAndPopOut('project');
  assert.equal(told.length, 1);
  assert.equal(states.get('project'), state);
  assert.equal(waiting.size, 2);
});

test('once a project has moved to its own window, a save still waiting here is not written', async () => {
  const unsaved = new Map([['project', new Map([[null, {}]])]]);
  const state = { columns: new Map([[1, {}]]) };
  const ctx = { maximizedColumnId: null, persistChain: new Map(), unsavedChats: unsaved, console, Date, setTimeout, activeProjectKey: null, disposeColumnLocalOnly() {},
    projectStates: new Map([['project', state]]), window: { CodexSpawn, electronAPI: { popOutProject() {}, async popoutSetTransfer() {} } } };
  const cut = (from, to) => { const s = renderer.indexOf(from); return renderer.slice(s, renderer.indexOf(to, s)); };
  vm.runInNewContext(cut('async function prepareAndPopOut(', 'window.collectPopoutTransferForClose'), ctx);
  await ctx.prepareAndPopOut('project');
  assert.equal(unsaved.get('project').size, 0);
});

// Closes a popped-out project's window with `state` in it, then docks it in the main window. Returns what happened there.
async function closeAndDock(state, waiting) {
  const cut = (from, to) => { const s = renderer.indexOf(from); return renderer.slice(s, renderer.indexOf(to, s)); };
  const project = 'D:/project';
  const there = { maximizedColumnId: null, persistChain: new Map(), unsavedChats: new Map([[project, new Map(waiting ? [[null, { state }]] : [])]]),
    popoutMode: true, popoutProjectKey: project, projectStates: new Map([[project, state]]), window: { CodexSpawn }, console, Date, setTimeout };
  vm.runInNewContext(cut('async function collectColumnTransfer(', '\nfunction applyTransferredColumns('), there);
  const list = JSON.parse(JSON.stringify(await there.window.collectPopoutTransferForClose()));
  if (!list.length) return { list };
  const did = [], here = { columns: new Map() };
  const main = { maximizedColumnId: null, activeProjectKey: null, popoutMode: false, window: { CodexSpawn }, config: { projects: [{ path: project }] },
    getOrCreateProjectState: () => here, addColumn: (a, r, o) => { did.push('add ' + o.sessionId); }, setActiveProject: () => did.push('open, spawning ' + !here.suppressAutoSpawn),
    persistSessions: () => did.push('save'), allColumns: { has: () => false }, minimizeColumn() {}, toggleMaximizeColumn() {} };
  vm.runInNewContext(cut('function applyTransferredColumns(', 'function disposeColumnLocalOnly('), main);
  main.applyTransferredColumns(0, list);
  return { list, did, here };
}

test('the last chat closed in a popped-out project stays closed when its save had not got through', async () => {
  const { did, here } = await closeAndDock({ columns: new Map() }, true);
  assert.deepEqual(did, ['open, spawning false', 'save']); // not reopened from the old file, and the main window saves that nothing is open
  assert.equal(here.restoreFailed, false);
  assert.deepEqual(here.unopenedChats, []);
});

test('and chats that were saved but never opened there are still kept', async () => {
  const known = await closeAndDock({ columns: new Map(), unopenedChats: [{ sessionId: 'x' }], restoredChats: ['closed'] }, true);
  assert.deepEqual([known.here.restoreFailed, known.here.unopenedChats, known.here.restoredChats], [false, [{ sessionId: 'x' }], ['closed']]);
  const unknown = await closeAndDock({ columns: new Map(), restoreFailed: true, restoredChats: ['closed'] }, true);
  assert.deepEqual([unknown.here.restoreFailed, unknown.here.restoredChats], [true, ['closed']]); // worked out from the file by the first save
});

test('with nothing waiting to be saved, an empty project is opened from its file as before', async () => {
  assert.deepEqual((await closeAndDock({ columns: new Map() }, false)).list, []);
});

test('with a chat still open, the move is the same as before', async () => {
  const { list, did } = await closeAndDock({ columns: new Map([[1, { sessionId: 'one' }]]) }, true);
  assert.equal(list.length, 1);
  assert.deepEqual(did, ['add one', 'open, spawning true', 'save']);
});
