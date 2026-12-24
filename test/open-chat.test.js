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
