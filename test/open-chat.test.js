const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseOpenChat, findChatColumn } = require('../lib/open-chat');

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
  new Function(...Object.keys(world), body + '; openChatById(' + JSON.stringify(setup.id || ID) + ');')(...Object.values(world));
  return did;
}

test('jump: switches project, clears whatever hides the column, then focuses it without speaking', () => {
  assert.deepEqual(jump({ col: { minimized: true, workspaceId: 'w' }, world: { maximizedColumnId: 3 } }),
    [['switch', 1, 'w', false], ['unmaximise', 3], ['restore', 7], ['scroll'], ['focus', 7]]);
});

test('jump: stays put when that workspace is already showing', () => {
  const config = { activeProjectIndex: 1, projects: [{ path: 'alpha' }, { path: 'beta', activeWorkspaceId: null }] };
  assert.deepEqual(jump({ world: { config, maximizedColumnId: 7 } }), [['closePage'], ['scroll'], ['focus', 7]]);
});

test('jump: a popped-out project comes forward in its own window', () => {
  assert.deepEqual(jump({ world: { popoutMode: true } }), [['popout', 'beta'], ['scroll'], ['focus', 7]]);
});

test('jump: nothing happens for a chat that is not here', () => {
  assert.deepEqual(jump({ id: 'not-open-here' }), []);
});

test('wired up: second launch reveals the window, every window is asked, and the page can load it', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const main = read('main.js');
  const at = main.indexOf("app.on('second-instance'");
  const handler = main.slice(at, at + 900);
  assert.match(handler, /revealWindow\(mainWindow\)[\s\S]*parseOpenChat\(argv\)[\s\S]*'chat:open'/);
  assert.match(read('preload.js'), /onOpenChat: \(cb\) => ipcRenderer\.on\('chat:open'/);
  assert.match(read('renderer.js'), /onOpenChat\(openChatById\)/);
  assert.match(read('index.html'), /lib\/open-chat\.js/);
});
