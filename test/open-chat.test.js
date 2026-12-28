const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseOpenChat, parseOpenAutomation, parseOpenRun, parsePutAway, findChatColumn } = require('../lib/open-chat');

const ID = '93269c4d-9f15-4a47-ba94-08b76625ae33';

test('reads the chat id from a second launch', () => {
  assert.equal(parseOpenChat(['C:\\Claudes.exe', '--allow-file-access', '--open-chat=' + ID]), ID);
});

test('an ordinary relaunch asks for no chat', () => {
  assert.equal(parseOpenChat(['C:\\Claudes.exe', '--hidden']), null);
  assert.equal(parseOpenChat([]), null);
  assert.equal(parseOpenChat(null), null);
});

test('anything that is not a plain id is refused', () => {
  for (const bad of ['', '../../x', 'short', ID + '"><img>', ID + ' --x', 'a'.repeat(65)]) {
    assert.equal(parseOpenChat(['--open-chat=' + bad]), null, bad);
  }
});

test('finds the column by Claude session or Codex thread', () => {
  const columns = new Map([
    [1, { sessionId: null }],
    [2, { sessionId: ID }],
    [3, { sessionId: null, codexThreadId: 'thread-abc-123' }]
  ]);
  assert.equal(findChatColumn(columns, ID), 2);
  assert.equal(findChatColumn(columns, 'thread-abc-123'), 3);
  assert.equal(findChatColumn(columns, 'not-open-here'), null);
  assert.equal(findChatColumn(columns, null), null);
});

test('a diff opened from a chat is not the chat, and a disconnected Codex chat still is', () => {
  const columns = new Map([[1, { sessionId: ID, isDiff: true }], [2, { sessionId: ID }], [3, { codexThreadId: null, codexRetryThreadId: 'thread-abc-123' }]]);
  assert.equal(findChatColumn(columns, ID), 2);
  assert.equal(findChatColumn(columns, 'thread-abc-123'), 3);
  columns.delete(2);
  assert.equal(findChatColumn(columns, ID), null);
});

// Runs the real openChatById from renderer.js against stand-ins and returns what it did, in order.
function jump(setup) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');
  const from = source.indexOf('function openChatById(');
  const body = source.slice(from, source.indexOf('\n}', from) + 2);
  const did = [];
  const say = (name) => (...args) => { did.push([name, ...args]); };
  const col = Object.assign({ sessionId: ID, projectKey: 'beta', workspaceId: null, element: { scrollIntoView: () => did.push(['scroll']) } }, setup.col);
  const world = Object.assign({
    window: { OpenChat: { findChatColumn }, electronAPI: { focusPopoutWindow: say('popout') } },
    allColumns: new Map([[7, col]]), popoutMode: false, maximizedColumnId: null,
    config: { activeProjectIndex: 0, projects: [{ path: 'alpha' }, { path: 'beta' }] },
    setActiveWorkspace: say('switch'), closeAutomationPage: say('closePage'), toggleMaximizeColumn: say('unmaximise'),
    restoreMinimizedColumn: say('restore'), setFocusedColumn: say('focus'), pointOutColumn: (el) => did.push(['flash', el === col.element])
  }, setup.world);
  const run = new Function('voiceAttentionColumnId', ...Object.keys(world), body + '; openChatById(' + JSON.stringify(setup.id || ID) + '); return voiceAttentionColumnId;');
  // Whatever happens, no window may go on to read out the chat the user was last in when it comes forward.
  assert.equal(run(9, ...Object.values(world)), null);
  return did;
}

test('jump: switches project, clears whatever hides the column, then focuses it without speaking', () => {
  assert.deepEqual(jump({ col: { minimized: true, workspaceId: 'w' }, world: { maximizedColumnId: 3 } }),
    [['switch', 1, 'w', false], ['unmaximise', 3], ['restore', 7, { persist: false }], ['scroll'], ['focus', 7], ['flash', true]]);
});

test('jump: stays put when that workspace is already showing', () => {
  const config = { activeProjectIndex: 1, projects: [{ path: 'alpha' }, { path: 'beta', activeWorkspaceId: null }] };
  assert.deepEqual(jump({ world: { config, maximizedColumnId: 7 } }), [['closePage'], ['scroll'], ['focus', 7], ['flash', true]]);
});

test('jump: a popped-out project comes forward in its own window', () => {
  assert.deepEqual(jump({ world: { popoutMode: true } }), [['popout', 'beta'], ['scroll'], ['focus', 7], ['flash', true]]);
});

test('jump: the column flashes for a few seconds, from the start if asked again, and stops as soon as it is used', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');
  const from = source.indexOf('function pointOutColumn('), body = source.slice(from, source.indexOf('\n}', from) + 2);
  const timers = new Map(), on = new Map(), classes = new Set();
  let n = 0;
  const point = new Function('POINT_OUT_MS', 'setTimeout', 'clearTimeout', body + '; return pointOutColumn;')(6000, (f, ms) => { timers.set(++n, [f, ms]); return n; }, (id) => timers.delete(id));
  const el = { classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) }, addEventListener: (k, f) => on.set(k, f), removeEventListener: (k, f) => { if (on.get(k) === f) on.delete(k); } };
  const left = () => [classes.size, timers.size, on.size];
  point(el); point(el);
  assert.deepEqual([left(), [...classes]], [[1, 1, 2], ['pointed-out']]);
  on.get('keydown')();
  assert.deepEqual(left(), [0, 0, 0]);
  point(el); [...timers.values()][0][0]();
  assert.deepEqual([classes.size, on.size], [0, 0]);
  assert.match(source, /if \(opened\) pointOutColumn\(opened/, 'and a new chat asked for from outside');
});

test('jump: every window hears about the chat before the main one comes forward, or it could speak first', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const handler = main.slice(main.indexOf("app.on('second-instance'")).slice(0, 2200);
  assert.ok(handler.indexOf("send('chat:open'") > 0);
  assert.ok(handler.indexOf("send('chat:open'") < handler.indexOf('revealWindow(mainWindow)'));
});

test('jump: a restore it asks for is not saved', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');
  const from = source.indexOf('function restoreMinimizedColumn(');
  const body = source.slice(from, from + source.slice(from).search(/\r?\n}/));
  assert.match(body, /if \(!opts \|\| opts\.persist !== false\) persistSessions\(/);
});

test('put away: a plain id only, into the dock and nothing more', () => {
  assert.equal(parsePutAway(['C:\\Claudes.exe', '--put-away=' + ID]), ID);
  assert.deepEqual(['--put-away=../../x', '--put-away=', '--open-chat=' + ID].map((a) => parsePutAway([a])), [null, null, null]);
  assert.equal(parseOpenChat(['--put-away=' + ID]), null);
  const source = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8').replaceAll('\r\n', '\n'), from = source.indexOf('function putChatAway(');
  const away = (col, more = {}) => {
    const did = [], world = { window: { OpenChat: { findChatColumn } }, allColumns: new Map([[7, col]]), minimizeColumn: (id) => did.push(id), maximizedColumnId: null, stateKey: (p, w) => p + '|' + w, toggleMaximizeColumn: (id) => did.push('big ' + id), ...more };
    vm.runInNewContext(source.slice(from, source.indexOf('\n}', from) + 2) + '; putChatAway(' + JSON.stringify(ID) + ')', world);
    return [did, world.allColumns.size];
  };
  assert.deepEqual([away({ sessionId: ID }), away({ codexThreadId: ID }), away({ sessionId: ID, minimized: true }), away({ sessionId: 'another-chat' })], [[[7], 1], [[7], 1], [[], 1], [[], 1]]);
  // The rows are measured on the way, which can't be done behind one that fills the project.
  const both = (project) => new Map([[7, { sessionId: ID, projectKey: 'a' }], [8, { projectKey: project }]]);
  assert.deepEqual([away(null, { allColumns: both('a'), maximizedColumnId: 8 }), away(null, { allColumns: both('b'), maximizedColumnId: 8 }), away(null, { allColumns: both('a'), maximizedColumnId: 7 })], [[['big 8', 7, 'big 8'], 2], [[7], 2], [[7], 2]]);
});

test('put away: whoever is typing somewhere else is left there', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8').replaceAll('\r\n', '\n'), cut = (from) => source.slice(source.indexOf(from), source.indexOf('\n}', source.indexOf(from)) + 2);
  const did = [], allColumns = new Map([[7, { sessionId: ID, projectKey: 'a' }], [8, { projectKey: 'a' }]]);
  const world = { window: { OpenChat: { findChatColumn } }, allColumns, maximizedColumnId: 8, stateKey: (p) => p, did, projectStates: { get: () => { did.push('focused'); return null; } } };
  world.minimizeColumn = () => world.setFocusedColumn(8);
  world.toggleMaximizeColumn = () => world.setFocusedColumn(8);
  vm.runInNewContext('var focusStays = false;' + cut('function setFocusedColumn(') + cut('function putChatAway(') + ';putChatAway(' + JSON.stringify(ID) + ')', world);
  assert.deepEqual(did, []);
  world.setFocusedColumn(8);
  assert.deepEqual(did, ['focused'], 'and a click works again afterwards');
});

test('put away: asked of a Claudes that is not running, it does not open', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8').replaceAll('\r\n', '\n');
  assert.match(main, /else if \(answerNobodyHas \|\| parsePutAway\(process\.argv\)\) \{[\s\S]{0,700}app\.exit\(0\);\n\} else \{/);
});

test('put away: wired up, in every window, and Claudes stays where it is', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const main = read('main.js'), handler = main.slice(main.indexOf("app.on('second-instance'")).slice(0, 2600);
  assert.match(handler, /parsePutAway\(argv\)[\s\S]*?getAllWindows\(\)[\s\S]*?send\('chat:put-away'[\s\S]*?return;/);
  assert.ok(handler.indexOf("'chat:put-away'") < handler.indexOf('revealWindow(mainWindow)'));
  assert.match(read('preload.js'), /onPutAway: \(cb\) => ipcRenderer\.on\('chat:put-away'/);
  assert.match(read('renderer.js'), /onPutAway\(putChatAway\)/);
});

test('jump: nothing happens for a chat that is not here', () => {
  assert.deepEqual(jump({ id: 'not-open-here' }), []);
});

test('wired up: second launch reveals the window, every window is asked, and the page can load it', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const main = read('main.js');
  const at = main.indexOf("app.on('second-instance'");
  const handler = main.slice(at, at + 2200);
  assert.match(handler, /parseOpenChat\(argv\)[\s\S]*'chat:open'[\s\S]*revealWindow\(mainWindow\)/);
  assert.match(read('preload.js'), /onOpenChat: \(cb\) => ipcRenderer\.on\('chat:open'/);
  assert.match(read('renderer.js'), /onOpenChat\(openChatById\)/);
  assert.match(read('index.html'), /lib\/open-chat\.js/);
});

test('reads the automation id from a second launch, and only a plain one', () => {
  assert.equal(parseOpenAutomation(['C:\\Claudes.exe', '--open-automation=auto_mw9clmff_ob9uf']), 'auto_mw9clmff_ob9uf');
  assert.equal(parseOpenAutomation(['--open-chat=' + ID]), null);
  for (const bad of ['', '../../x', 'short', 'auto_1"><img>', 'a'.repeat(65)]) assert.equal(parseOpenAutomation(['--open-automation=' + bad]), null, bad);
  assert.equal(parseOpenChat(['--open-automation=auto_mw9clmff_ob9uf']), null);
});

test('wired up: an automation asked for from outside opens its page in the main window', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const main = read('main.js');
  const at = main.indexOf("app.on('second-instance'");
  assert.match(main.slice(at, at + 1800), /parseOpenAutomation\(argv\)[\s\S]*mainWindow\.webContents\.send\('automation:open'/);
  assert.match(read('preload.js'), /onOpenAutomation: \(cb\) => ipcRenderer\.on\('automation:open'/);
  assert.match(read('renderer.js'), /openAutomationPageById\(id, Object\.assign\(\{\}, at, \{ openProject: true \}\)\)/); // the project it's in is opened if it isn't
  assert.match(read('preload.js'), /onOpenAutomation: \(cb\) => ipcRenderer\.on\('automation:open', \(_[a-z]*, id, at\) => cb\(id, at\)\)/); // which run has to get through as well
  const page = read('renderer.js');
  assert.equal(page.match(/^\s+if \(opts && opts\.runKey\) askForAutomationPageRun\(/gm).length, 2, 'whether its page is up already or not');
  assert.match(page.slice(page.indexOf('function loadAutomationPageRuns(')).slice(0, 4000), /pickWantedAutomationRun\(st\)/);
  assert.match(main.slice(at, at + 2200), /parseOpenRun\(argv\)[\s\S]*send\('automation:open', run\.automationId, \{ agentKey: run\.agentId, runKey: run\.startedAt \}\)/);
});

test('an automation in a project that is not open yet opens it with its saved chats, and starts no new one', async () => {
  const code = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8').replaceAll('\r\n', '\n'), from = code.indexOf('function openAutomationPageById(');
  const go = async (project, states) => {
    const did = [];
    const ctx = { popoutMode: false, showToast: (m) => did.push(m), config: { projects: [project] }, projectStates: new Map(states), stateKey: (p) => p,
      setActiveProject: (i, startup, intent) => { did.push('project ' + i + ' ' + intent); return Promise.resolve(); }, showProjectEmptyHint: () => did.push('hint'),
      openAutomationPage: () => { did.push('opened'); return true; },
      window: { AutomationSidebarView: { projectPathKey: (p) => p }, electronAPI: { getAutomations: async () => ({ automations: [{ id: 'auto_1', projectPath: 'p' }] }) } } };
    vm.runInNewContext(code.slice(from, code.indexOf('\n}', from) + 2), ctx);
    await ctx.openAutomationPageById('auto_1', { openProject: true });
    await new Promise(setImmediate);
    return did;
  };
  const p = { path: 'p', name: 'Acme' }, live = [['p', { columns: new Map([[1, {}]]) }]], says = ['This automation is in Acme, which is open in its own window. Bring it back here to see it.'];
  assert.deepEqual(await go(p, live), ['opened']);
  // 'spawn' puts the saved chats back and adds none of its own (restoreSessions' skipDefault), so what was saved is never lost.
  assert.deepEqual(await go(p, [['p', { columns: new Map() }]]), ['project 0 spawn', 'opened', 'hint']);
  assert.deepEqual(await go(p, [['p', { columns: new Map(), suppressAutoSpawn: true }]]), ['opened']);
  assert.deepEqual(await go(p, []), ['project 0 spawn', 'opened']);
  assert.deepEqual(await go({ ...p, poppedOut: true }, live), says);
});

test('one run of one agent can be asked for', () => {
  const at = '2026-12-25T09:05:00.123Z';
  assert.deepEqual(parseOpenRun(['Claudes.exe', '--open-run=auto_mw9clmff_ob9uf.agent_1.' + Date.parse(at)]), { automationId: 'auto_mw9clmff_ob9uf', agentId: 'agent_1', startedAt: at });
  for (const bad of ['', 'auto_mw9clmff_ob9uf', 'auto_mw9clmff_ob9uf.agent_1', 'auto_mw9clmff_ob9uf.agent_1.x', '../../xxxxxx.agent_1.1766653500123', 'auto_mw9clmff_ob9uf.a/b.1766653500123', 'auto_mw9clmff_ob9uf.agent_1.1766653500123 --x']) assert.equal(parseOpenRun(['--open-run=' + bad]), null, bad);
  assert.equal(parseOpenRun(null), null);
  assert.equal(parseOpenAutomation(['--open-run=auto_mw9clmff_ob9uf.agent_1.1766653500123']), null);
});

test('the run asked for is the one picked, for the right agent, and a missing one is said', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');
  const cut = (name) => { const from = source.indexOf('function ' + name + '('); return source.slice(from, source.indexOf('\n}', from) + 2); };
  const said = [];
  const world = { automationPageState: { agentKey: 'b', runKey: 'new', runsSeq: 0, runItems: [{ key: 'new' }, { key: 'old' }] }, AUTOMATION_PAGE_HISTORY_MAX: 50, showToast: (t) => said.push(t) };
  vm.runInNewContext(cut('askForAutomationPageRun') + cut('pickWantedAutomationRun'), world);
  const st = world.automationPageState;
  world.askForAutomationPageRun('a', 'old');
  world.pickWantedAutomationRun(st);
  assert.deepEqual([st.runKey, st.historyLimit, st.runsSeq, said.length], ['new', 50, 1, 1], "another agent's run is never shown for it");
  st.agentKey = 'a';
  world.askForAutomationPageRun('a', 'old');
  world.pickWantedAutomationRun(st);
  assert.deepEqual([st.runKey, st.wantedRun, said.length], ['old', null, 1]);
  st.runKey = 'new';
  world.pickWantedAutomationRun(st);
  assert.equal(st.runKey, 'new', 'only the once');
  world.askForAutomationPageRun('a', 'gone');
  world.pickWantedAutomationRun(st);
  assert.deepEqual([st.runKey, said.length], ['new', 2]);
});
