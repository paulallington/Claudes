const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { readSessionsFile } = require('../lib/session-file');

const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');
const SAVED = { version: 2, sessions: [{ sessionId: 'one' }], rowHeightRatios: [1], workspaces: { w: { sessions: [{ sessionId: 'two' }] } } };
const NOTHING = { sessions: [], workspaces: {} };
const wait = async () => {};
const locked = (code = 'EBUSY') => Object.assign(new Error('locked'), { code });

function folder(t, text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudes-sessions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sessions.json');
  if (text !== undefined) fs.writeFileSync(file, text);
  return { dir, file };
}

test('a saved file is read whole, and a project with none has no saved chats', async (t) => {
  assert.deepEqual(await readSessionsFile(folder(t, JSON.stringify(SAVED)).file, { wait }), SAVED);
  assert.deepEqual(await readSessionsFile(folder(t).file, { wait }), NOTHING);
  assert.deepEqual(await readSessionsFile(path.join(folder(t).dir, '.claudes', 'sessions.json'), { wait }), NOTHING);
  assert.deepEqual(await readSessionsFile(folder(t, '{"workspaces":[],"damagedCopy":"x"}').file, { wait }), NOTHING);
  assert.deepEqual(await readSessionsFile(folder(t, '{"version":2,"rows":[]}').file, { wait }), { version: 2, rows: [], ...NOTHING });
});

test('a project folder that is not there, such as an unplugged drive, is an error', async (t) => {
  await assert.rejects(readSessionsFile(path.join(folder(t).dir, 'gone', '.claudes', 'sessions.json'), { wait }), { code: 'ENOENT' });
});

test('the oldest format, a bare list, keeps its chats', async (t) => {
  assert.deepEqual(await readSessionsFile(folder(t, '["one"]').file, { wait }), { sessions: ['one'], workspaces: {} });
});

test('a file that is locked for a moment is tried again', async (t) => {
  const { file } = folder(t, JSON.stringify(SAVED));
  let tries = 0;
  const read = (f) => { if (++tries < 4) throw locked(); return fs.readFileSync(f, 'utf8'); };
  assert.deepEqual(await readSessionsFile(file, { wait, read }), SAVED);
  assert.equal(tries, 4);
});

test('a file that stays locked is an error, never an empty list', async (t) => {
  const { file, dir } = folder(t, JSON.stringify(SAVED));
  for (const code of ['EBUSY', 'EPERM', 'EACCES', 'EIO']) {
    await assert.rejects(readSessionsFile(file, { wait, read: () => { throw locked(code); } }), { code });
  }
  assert.deepEqual(fs.readdirSync(dir), ['sessions.json']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), SAVED);
});

test('a damaged file is moved aside with everything in it', async (t) => {
  for (const text of ['{"sessions":[{"sess', '', 'null', '7', '<<<<<<< HEAD\n{}']) {
    const { file, dir } = folder(t, text);
    const { damagedCopy, ...rest } = await readSessionsFile(file, { wait });
    assert.deepEqual(rest, NOTHING);
    const left = fs.readdirSync(dir);
    assert.deepEqual(left, [damagedCopy]);
    assert.equal(left.length, 1);
    assert.match(left[0], /^sessions\.corrupt-\d+\.json$/);
    assert.equal(fs.readFileSync(path.join(dir, left[0]), 'utf8'), text);
  }
});

test('a damaged file that cannot be moved aside is an error', async (t) => {
  const { file } = folder(t, '{"sess');
  await assert.rejects(readSessionsFile(file, { wait, rename: () => { throw locked('EPERM'); } }), { code: 'EPERM' });
  assert.equal(fs.readFileSync(file, 'utf8'), '{"sess');
});

test('a damaged file is left alone when .claudes leads out of the project', async (t) => {
  const { dir: outside, file } = folder(t, '{"sess');
  const project = folder(t).dir;
  fs.symlinkSync(outside, path.join(project, '.claudes'), 'junction');
  await assert.rejects(readSessionsFile(path.join(project, '.claudes', 'sessions.json'), { wait }), /outside the project/);
  assert.deepEqual([fs.readdirSync(outside), fs.readFileSync(file, 'utf8')], [['sessions.json'], '{"sess']);
});

test('a file caught half written is read again before it is called damaged', async (t) => {
  const { file, dir } = folder(t, JSON.stringify(SAVED));
  let tries = 0;
  const read = (f) => (++tries === 1 ? '{"sess' : fs.readFileSync(f, 'utf8'));
  assert.deepEqual(await readSessionsFile(file, { wait, read }), SAVED);
  assert.deepEqual(fs.readdirSync(dir), ['sessions.json']);
});

// The real sessions:load from main.js.
test('main.js passes a failed read on, and lets a project added a moment ago load', async () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const start = main.indexOf("ipcMain.handle('sessions:load'");
  let load, written = false, asked = 0;
  vm.runInNewContext(main.slice(start, main.indexOf('\n});', start) + 4), {
    authorizedProjectRoots: new Set([path.resolve('unreadable')]), path, ipcMain: { handle: (name, fn) => { load = fn; } }, flushPendingConfig() { written = true; },
    assertInsideAllowedRoots(p) { if (p === 'new' && written) return p; if (p === 'known') return p; throw Error('not allowed'); },
    readSessionsFile: async (file) => { asked++; if (file.startsWith('known')) throw locked(); return SAVED; }
  });
  await assert.rejects(load({}, 'known'), { code: 'EBUSY' });
  assert.equal(await load({}, 'new'), SAVED);
  assert.deepEqual(JSON.parse(JSON.stringify(await load({}, 'elsewhere'))), NOTHING);
  await assert.rejects(async () => load({}, 'unreadable'), /not allowed/); // allowed, but its config can't be read just now
  assert.equal(asked, 2);
});

// The real restoring and saving code from renderer.js, with an object standing in for the disk.
function app(disk) {
  const it = { disk, saves: 0, toasts: [], errors: [], locked: false, failOn: null, states: new Map(), later: [], asked: [], clock: 0, held: {} };
  const newState = () => ({ rows: [], columns: new Map(), minimized: [], containerEl: null });
  it.states.set('project', newState());
  let nextId = 0;
  const show = (state, sessionId) => {
    const col = { sessionId, cmd: null, projectKey: 'project', workspaceId: null, element: { remove() {}, getBoundingClientRect: () => ({ width: 1 }), style: {} } };
    if (!state.rows.length) ctx.addRowToProject(state);
    state.columns.set(++nextId, col); ctx.allColumns.set(nextId, col); state.rows[0].columnIds.push(nextId);
    return nextId;
  };
  const ctx = {
    Map, Promise, isFinite, setTimeout: (fn, ms) => (it.hurry && ms === 50 ? (it.clock += 5000, setImmediate(fn)) : it.later.push(fn)), projectStates: it.states, stateKey: (p, w) => (w == null ? p : p + '::' + w), persistChain: new Map(), unsavedChats: new Map(), allColumns: new Map(),
    // what the real removeColumn touches besides the saved chats
    diffSlotIndex: new Map(), activityTimers: new Map(), pendingEchoAt: {}, codexWatchCounts: new Map(), maximizedColumnId: null, lastFocusedColumnId: null, outputBatcher: null, clearTimeout,
    ...Object.fromEntries(['dismissCodexBadgeDetailsForColumn', 'stopSessionSync', 'stopContextMeterPoll', 'wsSend', 'releaseWebglForColumn', 'setFocusedColumn', 'refitAll', 'saveColumnCounts', 'updateProjectBadges', 'updateSidebarActivity'].map((f) => [f, () => {}])),
    projectsNeedingAttention: new Set(), setActiveWorkspace() {}, saveConfig() {}, renderProjectList() {},
    Date: { now: () => it.clock }, Array, disposeColumnLocalOnly() {}, activeProjectKey: null, popoutMode: false, popoutProjectKey: 'project',
    config: { projects: [{ path: 'project', workspaces: [{ id: 'w' }] }] }, buildSpawnArgs: () => [],
    addColumn(args, row) { if (it.beforeAdd) it.beforeAdd(args); if (args && args === it.failOn) throw new Error('no terminal'); if (row && !it.states.get('project').rows.includes(row)) return; show(it.states.get('project'), args); },
    addRowToProject(s) { const row = { columnIds: [], el: { remove() {}, style: {}, getBoundingClientRect: () => ({ height: 1 }) } }; s.rows.push(row); return row; },
    rewriteArgsForEndpoint: (a) => a, reconcileModelArgForRespawn: (a) => a, applyLayoutRatios() {},
    showToast: (m) => it.toasts.push(m), console: { error: (...a) => it.errors.push(a), warn() {} },
    window: { SessionTarget: { resolveSessionLookupCwd: () => 'project' }, RowLayout: require('../lib/row-layout'), SpawnSession: { ...require('../lib/spawn-session'), planResumeArgs: (o) => o.sessionId }, electronAPI: {
      popOutProject: async () => { it.poppedOut = true; }, popoutSetTransfer: async (p, list) => { it.handed = JSON.parse(JSON.stringify(list)); }, sessionExists: async (p, id) => { it.asked.push(id); await it.held[id]; if (it.gone === 'unknown') throw locked(); return it.gone !== id; },
      loadSessions: async () => { if (it.locked) throw locked(); const seen = JSON.parse(JSON.stringify(it.disk)); if (it.slowRead) { it.slowRead = false; await new Promise((r) => setTimeout(r, 3)); } return seen; },
      saveSessions: async (p, blob) => { if (it.failSaves && it.failSaves.shift()) throw locked(); it.saves++; it.disk = JSON.parse(JSON.stringify(blob)); }
    } }
  };
  ctx.ensureCodexCatalog = async () => {}; ctx.codexRestoreModels = () => []; ctx.window.CodexSpawn = { buildCodexRestore: () => ({ opts: {} }), codexColumnIntent: () => ({ kind: 'codex', codexModel: 'new' }) };
  ctx.spawnCodexColumn = async () => { if (it.stuck) await it.stuck; show(it.states.get('project'), null); return {}; };
  const cut = (from, to) => { const s = renderer.indexOf(from); return renderer.slice(s, renderer.indexOf(to, s)) + '\n'; };   // a piece may end on a comment, which mustn't swallow the next
  vm.runInNewContext(cut('function restoreSessions(', '// Strip args that') + cut('function persistSessions(', '\nfunction killAllInstancesForProject(') + cut('function deleteWorkspace(', '\nfunction buildWorkspaceItem(') + cut('async function prepareAndPopOut(', '\nfunction disposeColumnLocalOnly(') + cut('function handleProjectPoppedIn(', '\nfunction saveConfig(')
    + cut('function removeRowIfEmpty(', '\n}') + '\n}\n'
    + cut('function migrateColumnToWorkspace(', '\nfunction ') + cut('function findRowForColumn(', '\n}') + '\n}', ctx);
  it.move = (n, w) => {
    Object.assign(ctx, { popoutMode: false, refitAll() {}, setupResizeHandle() {}, document: { createElement: () => ({ dataset: {} }) },
      getOrCreateProjectState: (key) => { if (!it.states.has(key)) it.states.set(key, newState()); return it.states.get(key); } });
    ctx.addRowToProject = (s) => { const row = { columnIds: [], el: { appendChild() {}, remove() {}, style: {}, getBoundingClientRect: () => ({ height: 1 }) } }; s.rows.push(row); return row; };
    it.states.forEach((s) => s.rows.forEach((r) => { r.el.appendChild = () => {}; }));
    ctx.allColumns.get(n).element.classList = { add() {}, remove() {}, contains: () => false };
    ctx.migrateColumnToWorkspace(n, w);
  };
  it.col = (n) => ctx.allColumns.get(n);
  // Close this window, a pop-out, and hand what it says to the main one, which opens the project's saved chats.
  it.dockInto = async (main) => {
    ctx.popoutMode = true;
    const list = JSON.parse(JSON.stringify(await ctx.window.collectPopoutTransferForClose()));
    main.states.clear();
    main.disk = it.disk;
    await main.takeIn(list);
    return list;
  };
  it.takeIn = async (list) => {
    ctx.window.electronAPI.popoutTakeTransfer = async () => (list.length ? list : null);
    ctx.setActiveProject = () => { if (!it.states.has('project')) it.states.set('project', newState()); it.opening = it.viewing ? null : ctx.restoreSessions('project', null); };
    ctx.applyTransferredColumns = () => { it.tookColumns = true; };
    ctx.handleProjectPoppedIn('project');
    await settle();
    await it.opening;
  };
  it.ctx = ctx;
  it.applyTransferred = ctx.applyTransferredColumns;
  it.maximised = () => ctx.maximizedColumnId;
  it.closePopout = async () => { ctx.popoutMode = true; return JSON.parse(JSON.stringify(await ctx.window.collectPopoutTransferForClose())); };
  return Object.assign(it, {
    restore: () => ctx.restoreSessions('project', null), persist: (w = null) => ctx.persistSessions('project', w),
    deleteWorkspace: () => ctx.deleteWorkspace(0, 'w'), popOut: () => ctx.prepareAndPopOut('project'), remove: (n) => ctx.removeColumn(n), open: (id, key = 'project') => { if (!it.states.has(key)) it.states.set(key, newState()); return show(it.states.get(key), id); },
    close: (n, key = 'project') => { const s = it.states.get(key); s.columns.delete(n); s.rows[0].columnIds.splice(s.rows[0].columnIds.indexOf(n), 1); },
    saved: (w) => (w ? it.disk.workspaces[w] : it.disk).sessions.map((s) => s.sessionId || s)
  });
}

// Two windows with the real code between them: what one hands over, the other attaches and saves.
function receiver(disk) {
  const it = app(disk);
  const { ctx } = it;
  it.states.clear();
  it.focused = [];
  const attach = ctx.addColumn;
  Object.assign(ctx, {
    globalColumnId: 0, minimizeColumn(id) { it.minimised = (it.minimised || []).concat(ctx.allColumns.get(id).sessionId); }, activatePopoutProject() {}, setActiveProject() {},
    toggleMaximizeColumn(id) { ctx.maximizedColumnId = ctx.maximizedColumnId === id ? null : id; it.toggles = (it.toggles || 0) + 1; },
    getOrCreateProjectState(key) { if (!it.states.has(key)) it.states.set(key, { rows: [], columns: new Map(), minimized: [], containerEl: null, focusedColumnId: null }); return it.states.get(key); },
    getActiveState: () => it.states.get('project'), setFocusedColumn(id) { it.states.get('project').focusedColumnId = id; it.focused.push(id); },
    addColumn(args, row, opts) { if (row) it.rowsPicked = true; attach(opts.reattachPtyId != null ? opts.sessionId : args, row); const s = it.states.get('project'); s.focusedColumnId = ctx.globalColumnId = Array.from(s.columns.keys()).pop(); },
  });
  it.attach = async (list) => { it.applyTransferred(0, JSON.parse(JSON.stringify(list))); await settle(); };
  it.shown = () => Array.from(it.states.get('project').columns.values()).map((c) => c.sessionId);
  return it;
}
const three = () => ({ version: 2, sessions: [{ sessionId: 'one', rowIdx: 0, widthRatio: 0.5 }, { sessionId: 'slow', rowIdx: 0, widthRatio: 0.5 }, { sessionId: 'three', rowIdx: 1 }], workspaces: {} });
// Moved while 'slow' is still being looked up. `letGo` finishes that lookup afterwards.
async function movedHalfWay() {
  const from = app(three());
  let letGo;
  from.held.slow = new Promise((r) => { letGo = r; });
  from.hurry = true;
  const restoring = from.restore();
  await settle();
  return { from, restoring, letGo };
}

test('chats still opening when a project moves to its own window open there, once, beside the others', async () => {
  const { from, restoring, letGo } = await movedHalfWay();
  await from.popOut();
  assert.deepEqual(from.handed.map((e) => e.sessionId), ['one']);
  const to = receiver(from.disk);
  await to.attach(from.handed);
  assert.deepEqual(to.shown(), ['one', 'slow', 'three']);
  assert.deepEqual([to.states.get('project').rows.length, to.rowsPicked], [1, undefined]); // the one already there kept its row, and no empty ones were added
  assert.equal(to.states.get('project').focusedColumnId, 1); // and the focus
  assert.deepEqual(to.saved(), ['one', 'slow', 'three']);
  assert.equal(to.states.get('project').unopenedChats.length, 0);
  // The project is back here and open again by the time the old lookup answers: it adds nothing to it.
  from.states.set('project', { rows: [], columns: new Map(), minimized: [], containerEl: null });
  letGo(true);
  await restoring;
  await settle();
  assert.equal(from.states.get('project').columns.size, 0);
  assert.equal(from.asked.indexOf('three'), -1);
  assert.equal(from.toasts.length, 0);
});

test('a half opened pop-out that is docked opens and saves nothing more, and the main window opens the rest', async () => {
  const { from, restoring, letGo } = await movedHalfWay();
  const list = await from.closePopout();
  const saves = from.saves;
  letGo(true);
  await restoring;
  await from.persist();
  await settle();
  assert.deepEqual([from.asked.indexOf('three'), from.saves], [-1, saves]);
  const to = receiver(from.disk);
  await to.attach(list);
  assert.deepEqual([to.shown(), to.saved()], [['one', 'slow', 'three'], ['one', 'slow', 'three']]);
});

test('a missing chat that fails again stays saved, and is not tried over and over', async () => {
  const { from } = await movedHalfWay();
  await from.popOut();
  const to = receiver(from.disk);
  to.failOn = 'three';
  await to.attach(from.handed);
  assert.deepEqual([to.shown(), to.saved(), to.toasts.length], [['one', 'slow'], ['one', 'slow', 'three'], 1]);
  to.failOn = null;
  await to.persist();
  await settle();
  assert.deepEqual([to.shown(), to.saved()], [['one', 'slow'], ['one', 'slow', 'three']]);
  assert.equal(to.states.get('project').restoringLayout, false);
});

test('chats the other window could not name are worked out by the first save, then opened', async () => {
  const to = receiver(three());
  await to.attach([{ ptyId: 1, sessionId: 'one', chatsUnopened: { except: ['three'], chats: null } }]);
  assert.deepEqual([to.shown(), to.saved()], [['one', 'slow'], ['one', 'slow']]); // 'three' was closed over there
  const stuck = receiver(three());
  stuck.failSaves = [true];
  await stuck.attach([{ ptyId: 1, sessionId: 'one', chatsUnopened: { except: [], chats: null } }]);
  assert.equal(stuck.disk.sessions.length, 3);
});

test('chats closed, or opened another way, while the missing ones open are not opened again', async () => {
  const to = receiver(three());
  let letGo;
  to.held.slow = new Promise((r) => { letGo = r; });
  await to.attach([{ ptyId: 1, sessionId: 'one', chatsUnopened: { except: ['one'], chats: [{ sessionId: 'slow' }, { sessionId: 'three' }] } }]);
  assert.deepEqual(to.disk.sessions.map((s) => s.sessionId), ['one', 'slow', 'three']);
  to.open('three'); // from Recent sessions
  to.remove(1);
  letGo(true);
  await settle();
  assert.deepEqual([to.shown(), to.saved().sort()], [['three', 'slow'], ['slow', 'three']]);
});

test('a missing Codex chat that never had an id is not kept twice', async () => {
  const to = receiver(three());
  to.ctx.spawnCodexColumn = async () => { to.open(null); return { managed: false }; };
  await to.attach([{ ptyId: 1, sessionId: 'one', chatsUnopened: { except: ['one', 'three'], chats: [{ kind: 'codex', codexModel: 'm' }] } }]);
  assert.equal(to.states.get('project').unopenedChats.length, 0);
  assert.equal(to.states.get('project').columns.size, 2);
});

for (const gone of ['slow', 'unknown']) {
  test('a missing chat whose conversation ' + (gone === 'slow' ? 'is not there' : 'cannot be looked up') + ' stays saved, and no new one opens in its place', async () => {
    const to = receiver(three());
    to.gone = gone;
    const chats = [{ sessionId: 'slow', title: 'Slow' }, { sessionId: 'three', minimized: true }];
    await to.attach([{ ptyId: 1, sessionId: 'one', chatsUnopened: { except: ['one'], chats } }]);
    assert.deepEqual(to.shown(), gone === 'slow' ? ['one', 'three'] : ['one']);
    assert.deepEqual(to.saved().sort(), ['one', 'slow', 'three']);
    assert.equal(to.disk.sessions.find((s) => s.sessionId === 'slow').title, 'Slow');
    assert.deepEqual(to.minimised, gone === 'slow' ? ['three'] : undefined);
    await to.persist();
    assert.deepEqual(to.saved().sort(), ['one', 'slow', 'three']);
  });
}

test('an ordinary restore still starts afresh when a conversation is gone', async () => {
  const it = app(three());
  it.gone = 'slow';
  await it.restore();
  assert.equal(it.states.get('project').columns.size, 3);
});

test('chats worked out only by a later save, the file being locked at first, are opened after it, once', async () => {
  const to = receiver(three());
  to.locked = true;
  await to.attach([{ ptyId: 1, sessionId: 'one', chatsUnopened: { except: [], chats: null } }]);
  assert.deepEqual([to.shown(), to.saves, to.later.length], [['one'], 0, 1]);
  to.locked = false;
  to.failOn = 'three';
  to.later.pop()(); // the save's own second go
  await settle();
  assert.deepEqual([to.shown(), to.saved()], [['one', 'slow'], ['one', 'slow', 'three']]);
  to.failOn = null;
  await to.persist();
  await settle();
  assert.deepEqual([to.shown(), to.saved()], [['one', 'slow'], ['one', 'slow', 'three']]);
});

// The real Codex start, with `prepared()` letting the bridge answer.
function withCodex(it) {
  const { ctx } = it, add = ctx.addColumn, start = renderer.indexOf('async function spawnCodexColumn(');
  ctx.globalColumnId = 0; ctx.codexRestoreModels = () => null;
  ctx.window.CodexSpawn = require('../lib/codex-spawn');
  ctx.window.electronAPI.codexPrepareThread = () => new Promise((r) => { it.prepared = async () => { r({ ok: false }); await settle(); }; });
  ctx.addColumn = (args, row, opts) => {
    if (opts.cmd !== 'codex') return add(args, row, opts);
    add(null, row, opts);
    const col = ctx.allColumns.get(ctx.globalColumnId = Array.from(ctx.allColumns.keys()).pop());
    Object.assign(col, { cmd: 'codex', cmdArgs: opts.persistedCmdArgs, codexThreadId: opts.codexRetryThreadId || null });
  };
  vm.runInNewContext(renderer.slice(start, renderer.indexOf('\n}', start) + 2), ctx);
  return it;
}
const THREAD = '019c2d4e-1111-7222-8333-444455556666';

for (const minimized of [false, true]) {
  const chat = { kind: 'codex', codexPreset: 'auto', codexThreadId: THREAD, ...(minimized && { minimized }) };
  const what = minimized ? 'a minimised Codex chat' : 'a Codex chat';
  const hand = [{ ptyId: 1, sessionId: 'one', chatsUnopened: { except: ['one'], chats: [chat] } }, { ptyId: 2, sessionId: 'other' }];

  test('the focus stays on a column picked while ' + what + ' was getting ready', async () => {
    const to = withCodex(receiver(three())), state = () => to.states.get('project');
    await to.attach(hand);
    assert.equal(state().focusedColumnId, 2);
    state().focusedColumnId = 1; // clicked meanwhile
    await to.prepared();
    assert.deepEqual([state().columns.size, state().focusedColumnId], [3, 1]);
  });

  test(what + ' opened another way while it was getting ready is not opened again', async () => {
    const to = withCodex(receiver(three())), state = to.states;
    await to.attach(hand);
    Object.assign(to.col(to.open(null)), { cmd: 'codex', codexThreadId: THREAD });
    await to.prepared();
    assert.equal(state.get('project').columns.size, 3);
    assert.equal(to.minimised, undefined);
  });

  test(what + ' still getting ready when its project left and came back adds nothing to it', async () => {
    const it = withCodex(app({ version: 2, sessions: [chat], workspaces: {} }));
    const restoring = it.restore();
    await settle();
    it.states.set('project', { rows: [], columns: new Map(), minimized: [], containerEl: null });
    await it.prepared();
    await restoring;
    assert.equal(it.states.get('project').columns.size, 0);
    assert.equal(it.saves, 0);
  });
}

test('a chat is not moved to a workspace while its own project is still opening chats', async () => {
  const it = app(twoChats());
  let letGo;
  it.held.two = new Promise((r) => { letGo = r; });
  const restoring = it.restore();
  await settle();
  it.move(1, 'w');
  await settle();
  letGo();
  await restoring;
  await settle();
  assert.deepEqual([it.saved(), it.saved('w')], [['one', 'two'], ['three']]);
  it.move(1, 'w'); // and it can be once they're open
  await settle();
  assert.deepEqual([it.saved(), it.saved('w')], [['two'], ['one', 'three']]);
});

test('missing chats that open beside a maximised one stay behind it, and minimised ones go to the dock', async () => {
  const to = receiver(three());
  await to.attach([{ ptyId: 1, sessionId: 'one', maximized: true, chatsUnopened: { except: ['one'], chats: [{ sessionId: 'slow' }, { sessionId: 'three', minimized: true }] } }]);
  assert.deepEqual(to.shown(), ['one', 'slow', 'three']);
  assert.deepEqual(to.minimised, ['three']);
  assert.equal(to.maximised(), 1);
  assert.equal(to.toggles, 5); // once to start with, then off and on for each
});

const twoChats = () => ({ version: 2, sessions: [{ sessionId: 'one' }, { sessionId: 'two' }], workspaces: { w: { sessions: [{ sessionId: 'three' }] } } });

test('chats that could not be loaded stay in the file beside new ones', async () => {
  const it = app(twoChats());
  it.locked = true;
  await it.restore();
  assert.equal(it.toasts.length, 1);
  assert.equal(it.saves, 0);
  it.locked = false;
  const n = it.open('new');
  await it.persist();
  assert.deepEqual(it.saved(), ['new', 'one', 'two']);
  assert.deepEqual(it.saved('w'), ['three']);
  it.close(n); // a chat closed since stays closed
  await it.persist();
  assert.deepEqual(it.saved(), ['one', 'two']);
  await it.restore(); // and coming back to the project opens the rest
  assert.equal(it.states.get('project').columns.size, 2);
  assert.deepEqual(it.saved(), ['one', 'two']);
});

test('when only some chats come back the others are kept, once each', async () => {
  const it = app(twoChats());
  it.failOn = 'two';
  await it.restore();
  assert.equal(it.states.get('project').columns.size, 1);
  assert.equal(it.toasts.length, 1);
  await it.persist();
  await it.persist();
  assert.deepEqual(it.saved(), ['one', 'two']);
  const n = it.open('two'); // reopened from the history
  await it.persist();
  assert.deepEqual(it.saved(), ['one', 'two']);
  it.close(n);
  await it.persist();
  assert.deepEqual(it.saved(), ['one']);
});

test('a chat moved into a workspace that was never opened joins the ones saved there', async () => {
  const it = app(twoChats());
  it.open('moved', 'project::w');
  it.states.get('project::w').restoreFailed = true; // as migrateColumnToWorkspace leaves it
  await it.persist('w');
  assert.deepEqual(it.saved('w'), ['moved', 'three']);
  assert.match(renderer, /if \(neverOpened\) targetState\.restoreFailed = true;/);
});

test('a project that is not open in this window is never saved from it', async () => {
  const it = app(twoChats());
  it.states.clear();
  await it.persist();
  assert.equal(it.saves, 0);
});

test('a save is dropped, not made from nothing, when the file cannot be read first', async () => {
  const it = app(twoChats());
  it.open('new');
  it.locked = true;
  await it.persist();
  await it.persist();
  assert.equal(it.saves, 0);
  assert.equal(it.errors.length, 2);
  assert.equal(it.later.length, 1); // and one more go is made later, however many failed
  it.locked = false;
  it.later.pop()();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(it.saved(), ['new']);
});

test('a chat that came back and was closed before the first save stays closed', async () => {
  const it = app(twoChats());
  it.failOn = 'two';
  await it.restore();
  it.close(1);
  await it.persist();
  assert.deepEqual(it.saved(), ['two']);
});

test('one opened again and closed while the file was locked stays closed too', async () => {
  const it = app(twoChats());
  it.failOn = 'one';
  await it.restore();
  it.locked = true;
  const n = it.open('two');
  await it.persist();
  it.close(n);
  it.locked = false;
  await it.persist();
  assert.deepEqual(it.saved(), ['one']);
});

test('chats in the older rows format are kept when they cannot be reopened, and moved to the newer one', async () => {
  const it = app({ version: 2, rows: [{ heightRatio: 1, columns: [{ sessionId: 'one', title: 'First' }] }, { columns: [{ sessionId: 'two' }, {}] }] });
  it.failOn = 'one';
  await it.restore();
  it.open('new');
  await it.persist();
  assert.deepEqual(it.saved(), ['new', 'one', 'two']);
  assert.equal(it.disk.sessions[1].title, 'First');
  assert.equal('rows' in it.disk, false);
});

// A chat moved from the workspace to the project itself, as migrateColumnToWorkspace does it.
for (const [fails, when] of [[[], 'nothing fails'], [[true], 'the first save fails'], [[false, true], 'the second save fails'], [[true, true], 'both fail']]) {
  test('a moved chat is always in exactly one place in the file: ' + when, async () => {
    const it = app(twoChats());
    await it.restore();
    it.open('stays', 'project::w');
    const n = it.open('moved', 'project::w');
    await it.persist('w');
    const everywhere = () => it.saved().concat(it.saved('w')).filter((c) => c === 'moved').length;
    assert.equal(everywhere(), 1);
    it.close(n, 'project::w');
    it.open('moved');
    it.failSaves = fails.slice();
    const both = [it.persist(null), it.persist('w')];
    await both[0];
    assert.equal(everywhere(), 1);
    await both[1];
    assert.equal(everywhere(), 1);
    if (fails[0] && fails[1]) { assert.equal(it.later.length, 1); it.later[0](); await new Promise((r) => setTimeout(r, 5)); } // one retry for the project
    assert.deepEqual([it.saved(), it.saved('w')], [['one', 'two', 'moved'], ['stays']]);
  });
}

// A was moved into a workspace nobody had opened, then switched to a chat that was already saved there.
for (const [end, saved] of [['moved back', [['two', 'three'], []]], ['closed', [['two'], []]], ['left there', [['two'], ['three']]]]) {
  test('a column switched to a chat from its workspace, then ' + end + ', leaves that chat in one place', async () => {
    const it = app(twoChats());
    await it.restore();
    it.move(1, 'w');
    await settle();
    assert.deepEqual([it.saved(), it.saved('w')], [['two'], ['one', 'three']]);
    it.col(1).sessionId = 'three'; // what the Recent sessions menu does
    if (end === 'moved back') it.move(1, null);
    if (end === 'closed') it.remove(1);
    await it.persist('w');
    await settle();
    assert.deepEqual([it.saved(), it.saved('w')], saved);
  });
}

test('switching a column to another chat is saved straight away', () => {
  const start = renderer.indexOf('function openChatInColumn(');
  assert.match(renderer.slice(start, renderer.indexOf('\n}', start)), /restartColumn\(colId\);\s*persistSessions\(col\.projectKey, col\.workspaceId\);/);
});

test('moving to another window part way through a restore takes exactly the chats that are not open yet', async () => {
  const codex = { kind: 'codex', codexModel: 'a' }, retry = { kind: 'codex', codexModel: 'b' };
  const it = app({ version: 2, sessions: [codex, { sessionId: 'one' }, { sessionId: 'closed' }, codex, retry, { sessionId: 'two' }], workspaces: {} });

  it.beforeAdd = (args) => { if (args === 'closed') it.stuck = new Promise(() => {}); };
  it.restore();
  await settle();
  it.remove(3);
  const state = it.states.get('project');
  assert.equal(state.restoringLayout, true);
  let clock = 0;
  const there = { maximizedColumnId: null, persistChain: new Map(), console: { warn() {} }, Date: { now: () => clock }, setTimeout(fn) { clock += 5000; fn(); }, window: { CodexSpawn: { codexTransferState: () => ({}) } } };
  const cut = (from, to) => { const s = renderer.indexOf(from); return renderer.slice(s, renderer.indexOf(to, s)) + '\n'; };   // a piece may end on a comment, which mustn't swallow the next
  vm.runInNewContext(cut('async function collectColumnTransfer(', '\nwindow.collectPopoutTransferForClose') + cut('function savedChatId(', '\n// Rejects when'), there);
  const list = await there.collectColumnTransfer(state, 'project');
  assert.deepEqual(JSON.parse(JSON.stringify(list[0].chatsUnopened.chats)), [codex, retry, { sessionId: 'two' }]); // the first Codex chat came back, its twin didn't
});

const settle = () => new Promise((r) => setTimeout(r, 5));

for (const moved of [true, false]) {
  test('a chat ' + (moved ? 'moved' : 'closed') + ' after a failed restore stays gone when the next restore fails too', async () => {
    const it = app(twoChats());
    it.failOn = 'two';
    await it.restore();
    it.close(1);
    it.open('three', 'project::w');
    if (moved) it.open('one', 'project::w');
    it.failSaves = [true, true];
    await Promise.all([it.persist('w'), it.persist()]);
    await it.restore();
    it.open('new');
    await it.persist();
    await settle();
    assert.deepEqual([it.saved(), it.saved('w')], [['new', 'two'], moved ? ['three', 'one'] : ['three']]);
  });
}

test('a chat moved while the file is locked stays moved when the first project is looked at again', async () => {
  const it = app({ version: 2, sessions: [{ sessionId: 'one' }], workspaces: { w: { sessions: [{ sessionId: 'three' }] } } });
  await it.restore();
  it.open('three', 'project::w');
  it.close(1);
  it.open('one', 'project::w');
  it.failSaves = [true, true];
  await Promise.all([it.persist('w'), it.persist()]);
  for (const again of [1, 2]) { it.locked = again; await it.restore(); }
  it.locked = false;
  it.open('new');
  await it.persist();
  await settle();
  assert.deepEqual([it.saved(), it.saved('w')], [['new'], ['three', 'one']]);
});

test('deleting a workspace while a move out of it is still unsaved keeps the chat', async () => {
  const it = app({ version: 2, sessions: [], workspaces: { w: { sessions: [{ sessionId: 'moved' }] } } });
  await it.restore();
  const n = it.open('moved', 'project::w');
  it.close(n, 'project::w');
  it.open('moved');
  it.failSaves = [true, true];
  await Promise.all([it.persist('w'), it.persist()]);
  it.deleteWorkspace(); // and Claudes is closed before the retry
  await settle();
  assert.deepEqual([it.saved(), it.disk.workspaces], [['moved'], {}]);
});

test('a move that was read but not written stays a move when the next read fails', async () => {
  const it = app({ version: 2, sessions: [{ sessionId: 'one' }], workspaces: { w: { sessions: [{ sessionId: 'three' }] } } });
  it.locked = true;
  await it.restore();
  const n = it.open('one');
  await it.persist();
  it.locked = false;
  it.open('three', 'project::w');
  it.close(n);
  it.open('one', 'project::w');
  it.failSaves = [true, true];
  await Promise.all([it.persist('w'), it.persist()]);
  it.locked = true;
  await it.restore();
  it.locked = false;
  it.open('new');
  await it.persist();
  await settle();
  assert.deepEqual([it.saved(), it.saved('w')], [['new'], ['three', 'one']]);
});

test('a saved Codex chat with no thread yet is kept with the rest, once', async () => {
  const codex = { kind: 'codex', codexModel: 'm' };
  const it = app({ version: 2, sessions: [codex, { sessionId: 'two' }, { ...codex, codexModel: 'n' }], workspaces: { w: { sessions: [codex] } } });
  const kept = (w) => (w ? it.disk.workspaces[w] : it.disk).sessions.filter((s) => s.kind === 'codex').map((s) => s.codexModel);
  it.open('moved', 'project::w');
  it.states.get('project::w').restoreFailed = true; // what a move into a workspace that isn't open does
  await it.persist('w');
  const n = it.open(null, 'project::w'); // a new one, with no id either, doesn't push it out
  it.states.get('project::w').columns.get(n).cmd = 'codex';
  await it.persist('w');
  assert.deepEqual([it.saved('w').length, kept('w')], [3, ['new', 'm']]);
  it.failOn = 'two'; // the first Codex chat comes back, the second never gets its turn
  await it.restore();
  await it.persist();
  assert.deepEqual(kept(), ['n']);
});

test('a project whose last chat was closed is not popped out until that is saved', async () => {
  const it = app({ version: 2, sessions: [{ sessionId: 'one' }], workspaces: {} });
  await it.restore();
  it.failSaves = [true];
  it.close(1);
  await it.persist();
  await it.popOut();
  assert.deepEqual([it.poppedOut, it.toasts.length], [undefined, 1]);
  it.later.forEach((again) => again());
  await settle();
  await it.popOut();
  assert.deepEqual([it.poppedOut, it.saved()], [true, []]);
});

test('a restore waits its turn, so a save finishing meanwhile cannot leave it with old chats', async () => {
  const it = app({ version: 2, sessions: [{ sessionId: 'moved' }], workspaces: { w: { sessions: [{ sessionId: 'three' }] } } });
  await it.restore();
  it.open('three', 'project::w');
  it.close(1);
  it.open('moved', 'project::w');
  it.failSaves = [true, true];
  await Promise.all([it.persist('w'), it.persist()]);
  it.slowRead = true; // the restore's read is answered after the retry has been and gone
  it.later.forEach((again) => again());
  await it.restore();
  await settle();
  assert.equal([...it.states.get('project').columns.values()].some((c) => c.sessionId === 'moved'), false);
  assert.deepEqual([it.saved().includes('moved'), it.saved('w')], [false, ['three', 'moved']]);
});

test('going back to a workspace whose last chat moved away does not open it a second time', async () => {
  const it = app({ version: 2, sessions: [{ sessionId: 'moved' }], workspaces: { w: { sessions: [{ sessionId: 'three' }] } } });
  await it.restore();
  it.open('three', 'project::w');
  it.close(1);
  it.open('moved', 'project::w');
  it.failSaves = [true, true];
  await Promise.all([it.persist('w'), it.persist()]);
  await it.restore(); // before the retry
  assert.equal([...it.states.get('project').columns.values()].some((c) => c.sessionId === 'moved'), false);
  it.later.forEach((again) => again());
  await settle();
  assert.deepEqual([it.saved().includes('moved'), it.saved('w')], [false, ['three', 'moved']]);
});

test('a chat closed while others fail to reopen is saved as closed straight away', async () => {
  const it = app(twoChats());
  it.failOn = 'two';
  it.beforeAdd = (args) => { if (args === 'two') it.remove(1); };
  await it.restore();
  await settle();
  assert.deepEqual(it.saved(), ['two']);
});

test('a kept chat opened and closed again before its save is written stays closed', async () => {
  const it = app(twoChats());
  it.failOn = 'two';
  await it.restore();
  await it.persist();
  const n = it.open('two');
  const opened = it.persist();
  it.close(n);
  await Promise.all([opened, it.persist()]);
  assert.deepEqual(it.saved(), ['one']);
});

test('a save still waiting when the chats are opened again cannot lose the ones that were kept', async () => {
  const it = app(twoChats());
  it.failOn = 'two';
  await it.restore();
  it.close(1);
  it.failSaves = [true];
  await it.persist();
  it.beforeAdd = () => it.later.pop()(); // the retry comes in the middle
  await it.restore();
  await settle();
  assert.deepEqual(it.saved(), ['two']);
});

test('moving a column asks for both saves at once, so they go in one write', () => {
  const start = renderer.indexOf('function migrateColumnToWorkspace(');
  assert.match(renderer.slice(start, renderer.indexOf('\n}', start)), /persistSessions\(col\.projectKey, targetWsId\);\s*persistSessions\(col\.projectKey, sourceWsId\);/);
});

test('a chat closed while the rest are still opening stays closed if one of those fails', async () => {
  const it = app(twoChats());
  it.failOn = 'two';
  it.beforeAdd = (args) => { if (args === 'two') it.remove(1); };
  await it.restore();
  it.open('new');
  await it.persist();
  assert.deepEqual(it.saved(), ['new', 'two']);
});

test('it says when a damaged file was set aside, and does not save that note', async () => {
  const it = app({ sessions: [], workspaces: {}, damagedCopy: 'sessions.corrupt-1.json' });
  it.open('new');
  await it.persist();
  assert.match(it.toasts[0], /sessions\.corrupt-1\.json/);
  assert.equal('damagedCopy' in it.disk, false);
});

// Closing the last chat in a popped-out project while its save is failing, then docking it.
const noSaves = () => Array(50).fill(true);
async function closedInAPopout(disk, close, failOn) {
  const pop = app(disk);
  pop.failOn = failOn || null;
  await pop.restore();
  pop.failSaves = noSaves();
  close.forEach((n) => pop.remove(n));
  await settle();
  return pop;
}

test('a chat closed in a pop-out stays closed when it is docked before that is saved', async () => {
  const pop = await closedInAPopout(twoChats(), [1, 2]);
  assert.deepEqual(pop.saved(), ['one', 'two']);
  const main = app(twoChats());
  const list = await pop.dockInto(main);
  assert.deepEqual(list, [{ closedChats: ['one', 'two'] }]);
  assert.deepEqual(Array.from(main.states.get('project').columns.values()).map((c) => typeof c.sessionId), ['object']); // a new empty chat, as for any project with none
  assert.deepEqual([main.saved(), main.saved('w')], [[], ['three']]);
});

test('docking brings back a chat that never opened in the pop-out, and only that one', async () => {
  const pop = await closedInAPopout(twoChats(), [1], 'two');
  const main = app(twoChats());
  await pop.dockInto(main);
  assert.equal(main.states.get('project').columns.size, 1);
  assert.deepEqual([main.saved(), main.saved('w')], [['two'], ['three']]);
});

test('a chat added to the file since is not lost with the closed ones', async () => {
  const pop = await closedInAPopout(twoChats(), [1, 2]);
  pop.disk.sessions.push({ sessionId: 'later' });
  const main = app(twoChats());
  await pop.dockInto(main);
  assert.deepEqual([main.saved(), main.saved('w')], [['later'], ['three']]);
});

test('nothing is lost when the main window cannot read the file either', async () => {
  const pop = await closedInAPopout(twoChats(), [1], 'two');
  const main = app(twoChats());
  main.locked = true;
  await pop.dockInto(main);
  assert.deepEqual([main.saved(), main.saved('w')], [['one', 'two'], ['three']]);
  main.locked = false;
  await main.restore(); // coming back later goes by the file: the closed one may return, and nothing is left out
  assert.deepEqual([main.saved(), main.saved('w')], [['one', 'two'], ['three']]);
});

test('a chat moved into the project before its own have opened does not cost it any', async () => {
  const pop = await closedInAPopout(twoChats(), [1], 'two');
  const main = app(twoChats());
  const list = JSON.parse(JSON.stringify(await (async () => { main.locked = true; return pop.dockInto(main); })()));
  assert.equal(list.length, 1);
  main.states.clear();
  main.locked = false;
  const n = main.open('moved', 'project::w');
  main.states.get('project::w').restoreFailed = true;
  main.col(n).workspaceId = 'w';
  main.move(n, null);
  await settle();
  assert.deepEqual(main.saved().slice().sort(), ['moved', 'one', 'two']);
  assert.deepEqual(main.saved('w'), ['three']);
});

test('chats closed and saved as usual leave nothing to hand over that matters', async () => {
  const pop = app(twoChats());
  await pop.restore();
  pop.remove(1); pop.remove(2);
  await settle();
  const main = app(twoChats());
  assert.deepEqual(await pop.dockInto(main), []);
  assert.deepEqual([main.saved(), main.saved('w')], [[], ['three']]);
});

test('the older rows format leaves out only the closed chat', async () => {
  const pop = await closedInAPopout({ version: 2, rows: [{ heightRatio: 1, columns: [{ sessionId: 'one' }, { sessionId: 'two' }] }] }, [1], 'two');
  pop.disk = { version: 2, rows: [{ heightRatio: 1, columns: [{ sessionId: 'one' }, { sessionId: 'two' }] }] };
  const main = app(twoChats());
  await pop.dockInto(main);
  assert.deepEqual(main.saved(), ['two']);
});

test('a chat closed in one pop-out and reopened in the next is not left out by the first', async () => {
  const pop = await closedInAPopout(twoChats(), [1], 'two');
  const main = app(twoChats());
  main.locked = true;
  await pop.dockInto(main); // the main window can't read the file, so it opens nothing
  main.locked = false;
  main.states.clear(); // popped out again, where both chats open and are saved
  main.disk = twoChats();
  main.states.set('project', { rows: [], columns: new Map(), minimized: [], containerEl: null });
  await main.restore(); // and the main window goes to that project
  assert.deepEqual(main.saved(), ['one', 'two']);
});

test('chats closed in a pop-out say nothing about a project whose workspace is the one in view', async () => {
  const pop = await closedInAPopout(twoChats(), [1, 2]);
  const main = app(twoChats());
  main.viewing = 'w';
  await pop.dockInto(main);
  main.viewing = null;
  await main.restore();
  assert.deepEqual([main.saved(), main.saved('w')], [['one', 'two'], ['three']]);
});

test('a pop-out hands over only the chats closed in it, not ones the main window had closed', async () => {
  const pop = await closedInAPopout(twoChats(), [2]);
  pop.states.get('project').restoredChats.push('one'); // what came across with the columns
  pop.states.get('project').columns.clear();
  const main = app(twoChats());
  assert.deepEqual(await pop.dockInto(main), [{ closedChats: ['two'] }]);
  assert.deepEqual(main.saved(), ['one']);
});

test('closing the only chat on screen while the next one is opening does not lose the next', async () => {
  const it = app(twoChats());
  it.beforeAdd = (args) => { if (args === 'two') it.remove(1); };
  await it.restore();
  assert.deepEqual(Array.from(it.states.get('project').columns.values()).map((c) => c.sessionId), ['two']);
  assert.deepEqual(it.saved(), ['two']);
});

test('a row left empty by closing its chat during a restore is gone once that ends', async () => {
  const it = app({ version: 2, sessions: [{ sessionId: 'one', rowIdx: 0 }, { sessionId: 'two', rowIdx: 1 }], workspaces: {} });
  it.beforeAdd = (args) => { if (args === 'two') { it.remove(1); throw new Error('no terminal'); } };
  await it.restore();
  assert.equal(it.states.get('project').rows.length, 0);
  assert.deepEqual(it.saved(), ['two']);
});
