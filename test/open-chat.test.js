const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseOpenChat, parseOpenAutomation, findChatColumn } = require('../lib/open-chat');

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
    restoreMinimizedColumn: say('restore'), setFocusedColumn: say('focus')
  }, setup.world);
  const run = new Function('voiceAttentionColumnId', ...Object.keys(world), body + '; openChatById(' + JSON.stringify(setup.id || ID) + '); return voiceAttentionColumnId;');
  // Whatever happens, no window may go on to read out the chat the user was last in when it comes forward.
  assert.equal(run(9, ...Object.values(world)), null);
  return did;
}

test('jump: switches project, clears whatever hides the column, then focuses it without speaking', () => {
  assert.deepEqual(jump({ col: { minimized: true, workspaceId: 'w' }, world: { maximizedColumnId: 3 } }),
    [['switch', 1, 'w', false], ['unmaximise', 3], ['restore', 7, { persist: false }], ['scroll'], ['focus', 7]]);
});

test('jump: stays put when that workspace is already showing', () => {
  const config = { activeProjectIndex: 1, projects: [{ path: 'alpha' }, { path: 'beta', activeWorkspaceId: null }] };
  assert.deepEqual(jump({ world: { config, maximizedColumnId: 7 } }), [['closePage'], ['scroll'], ['focus', 7]]);
});

test('jump: a popped-out project comes forward in its own window', () => {
  assert.deepEqual(jump({ world: { popoutMode: true } }), [['popout', 'beta'], ['scroll'], ['focus', 7]]);
});

test('jump: every window hears about the chat before the main one comes forward, or it could speak first', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const handler = main.slice(main.indexOf("app.on('second-instance'")).slice(0, 1100);
  assert.ok(handler.indexOf("send('chat:open'") > 0);
  assert.ok(handler.indexOf("send('chat:open'") < handler.indexOf('revealWindow(mainWindow)'));
});

test('jump: a restore it asks for is not saved', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');
  const from = source.indexOf('function restoreMinimizedColumn(');
  const body = source.slice(from, from + source.slice(from).search(/\r?\n}/));
  assert.match(body, /if \(!opts \|\| opts\.persist !== false\) persistSessions\(/);
});

test('jump: nothing happens for a chat that is not here', () => {
  assert.deepEqual(jump({ id: 'not-open-here' }), []);
});

test('wired up: second launch reveals the window, every window is asked, and the page can load it', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const main = read('main.js');
  const at = main.indexOf("app.on('second-instance'");
  const handler = main.slice(at, at + 1100);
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
  assert.match(read('renderer.js'), /openAutomationPageById\(id, \{ onlyIfOpen: true \}\)/);
});

test('an automation in a project that is not open here says where it is, and starts nothing', async () => {
  const code = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8').replaceAll('\r\n', '\n'), from = code.indexOf('function openAutomationPageById(');
  const go = async (project, states) => {
    const did = [];
    const ctx = { popoutMode: false, showToast: (m) => did.push(m), config: { projects: [project] }, projectStates: new Map(states), stateKey: (p) => p,
      openAutomationPage: () => did.push('opened'),
      window: { AutomationSidebarView: { projectPathKey: (p) => p }, electronAPI: { getAutomations: async () => ({ automations: [{ id: 'auto_1', projectPath: 'p' }] }) } } };
    vm.runInNewContext(code.slice(from, code.indexOf('\n}', from) + 2), ctx);
    await ctx.openAutomationPageById('auto_1', { onlyIfOpen: true });
    return did;
  };
  const p = { path: 'p', name: 'Acme' }, live = [['p', { columns: new Map([[1, {}]]) }]], says = ['This automation is in Acme. Open that project here to see it.'];
  assert.deepEqual(await go(p, live), ['opened']);
  assert.deepEqual(await go(p, []), says);
  assert.deepEqual(await go(p, [['p', { columns: new Map() }]]), says);
  assert.deepEqual(await go({ ...p, poppedOut: true }, live), says);
});
