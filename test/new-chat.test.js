const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { parseNewChat, readNewChat } = require('../lib/new-chat');

const ID = '93269c4d-9f15-4a47-ba94-08b76625ae33';
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');
const cut = (text, from, to) => { const s = text.indexOf(from); assert.ok(s >= 0, from); return text.slice(s, text.indexOf(to, s) + to.length); };
const PROJECTS = [{ path: 'D:\\Git Repos\\Alpha', name: 'Alpha' }, { path: 'D:/Git Repos/Beta', name: 'Beta', poppedOut: true }];
const ask = (project, message, more) => JSON.stringify({ project, message, ...more });

test('only a plain id is taken from a second launch', () => {
  assert.equal(parseNewChat(['Claudes.exe', '--new-chat=' + ID]), ID);
  for (const bad of [[], null, ['--new-chat='], ['--new-chat=../../x'], ['--new-chat=' + ID + '/x'], ['--open-chat=' + ID]]) assert.equal(parseNewChat(bad), null);
});

test('the project has to be one that is in Claudes, however its path is written', () => {
  for (const p of ['D:\\Git Repos\\Alpha', 'd:/git repos/alpha/']) assert.equal(readNewChat(ask(p, 'Hello'), PROJECTS).project, PROJECTS[0]);
  for (const p of ['Alpha', 'D:/Git Repos', 'D:/Git Repos/Alpha/sub', '', 'D:/Git Repos/Beta/../Alpha']) assert.match(readNewChat(ask(p, 'Hello'), PROJECTS).why, /not in Claudes/);
});

test('nothing but the project and the message is taken from a request', () => {
  assert.deepEqual(Object.keys(readNewChat(ask(PROJECTS[0].path, 'Hello', { args: ['--x'], cwd: 'C:/', model: 'y' }), PROJECTS)), ['project', 'message']);
});

test('a message is refused if it is empty, too long, or a command', () => {
  for (const m of ['', ' \n ', '\u200b', '!del x', '  /clear', '#note', 'a'.repeat(4001)]) assert.ok(readNewChat(ask(PROJECTS[0].path, m), PROJECTS).why, JSON.stringify(m));
  for (const t of ['', '{', 'null', '7', '{"project":1,"message":"x"}']) assert.ok(readNewChat(t, PROJECTS).why, t);
});

test('nothing that cannot be seen reaches the message box', () => {
  assert.equal(readNewChat(ask(PROJECTS[0].path, 'Look\u202e at\u200b "this"\x1b[2J & that\r\n- café £5 \u{e0041}ok'), PROJECTS).message, 'Look at "this"[2J & that\n- café £5 ok');
});

// The real startNewChat from main.js.
async function start(request, setup = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudes-new-chat-'));
  try {
    if (request !== null) fs.writeFileSync(path.join(dir, ID + '.json'), request);
    const did = [];
    const win = (name) => ({ name, isDestroyed: () => false, webContents: { send: (channel, r) => { did.push([name, channel, r.projectPath, r.message]); if (setup.answer !== false) setImmediate(() => ctx.newChatAnswered({ sender: ctx.wins[setup.liar || name].webContents }, { id: r.id, why: setup.answer || null })); } } });
    const ctx = { path, fs, setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 30)), clearTimeout, Promise, Map, Date, JSON, console, readNewChat, REQUESTS_DIR: dir, readConfig: () => ({ projects: PROJECTS }),
      mainWindow: null, popoutWindows: new Map(), revealWindow: (w) => did.push(['reveal', w.name]), wins: {} };
    ctx.mainWindow = ctx.wins.main = win('main');
    ctx.wins.beta = win('beta');
    if (!setup.betaClosed) ctx.popoutWindows.set(PROJECTS[1].path, ctx.wins.beta);
    vm.runInNewContext(cut(read('main.js'), 'const newChatsAsked', '\n// --- End of new chats'), ctx);
    await ctx.startNewChat(ID);
    const left = fs.readdirSync(dir);
    return { did, left, done: left.includes(ID + '.done.json') ? JSON.parse(fs.readFileSync(path.join(dir, ID + '.done.json'), 'utf8')) : null };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('a request goes to the main window, is used up, and is answered', async () => {
  const r = await start(ask(PROJECTS[0].path, 'Hello'));
  assert.deepEqual(r.did, [['reveal', 'main'], ['main', 'chat:new', PROJECTS[0].path, 'Hello']]);
  assert.deepEqual(r.left, [ID + '.done.json']);
  assert.deepEqual(r.done, { ok: true });
});

test('a popped-out project gets it in its own window, and the main one stays where it is', async () => {
  assert.deepEqual((await start(ask(PROJECTS[1].path, 'Hello'))).did, [['reveal', 'beta'], ['beta', 'chat:new', PROJECTS[1].path, 'Hello']]);
  const gone = await start(ask(PROJECTS[1].path, 'Hello'), { betaClosed: true });
  assert.deepEqual([gone.did, gone.done.ok], [[], false]);
});

test('a refusal, a window that says no and one that never answers are all reported', async () => {
  const refused = await start(ask('D:/elsewhere', 'Hello'));
  assert.deepEqual([refused.did, refused.done], [[], { ok: false, why: 'That project is not in Claudes.' }]);
  assert.deepEqual((await start(ask(PROJECTS[0].path, 'Hello'), { answer: 'Busy.' })).done, { ok: false, why: 'Busy.' });
  assert.equal((await start(ask(PROJECTS[0].path, 'Hello'), { answer: false })).done.ok, false);
  assert.equal((await start(ask(PROJECTS[0].path, 'Hello'), { liar: 'beta' })).done.ok, false); // only the window that was asked can answer
  const missing = await start(null);
  assert.deepEqual([missing.did, missing.done.ok], [[], false]);
  assert.equal((await start(ask(PROJECTS[0].path, 'a'.repeat(70000)))).done.ok, false);
});

// The real openNewChat from renderer.js.
async function open(setup = {}) {
  const did = [], answers = [];
  const state = { columns: new Map(), restorePromise: setup.restore || null };
  const ctx = { config: { activeProjectIndex: setup.at || 0, projects: PROJECTS }, popoutMode: !!setup.popout, popoutProjectKey: setup.popout, activeProjectKey: PROJECTS[setup.at || 0].path, maximizedColumnId: setup.max || null, voiceAttentionColumnId: 4, console: { error() {} },
    setActiveProject: async (i, startup, intent) => { did.push(['switch', i, intent]); if (!setup.stuck) ctx.activeProjectKey = PROJECTS[i].path; },
    getActiveState: () => state, toggleMaximizeColumn: (n) => did.push(['unmaximise', n]),
    spawnFromOptions: async (row, agent, restore, message) => { did.push(['spawn', agent, message]); if (!setup.fails) state.columns.set(1, {}); },
    window: { electronAPI: { newChatDone: (r) => answers.push(r) } } };
  vm.runInNewContext(cut(read('renderer.js'), 'async function openNewChat(', '\n}'), ctx);
  await ctx.openNewChat({ id: ID, projectPath: setup.path || PROJECTS[1].path, message: 'Hello' });
  assert.equal(answers.length, 1);
  assert.equal(ctx.voiceAttentionColumnId, null);
  return { did, why: answers[0].why };
}

test('it switches to the project without a spare chat, then spawns Claude with the message', async () => {
  assert.deepEqual(await open({ max: 9 }), { did: [['switch', 1, 'spawn'], ['unmaximise', 9], ['spawn', 'claude', 'Hello']], why: null });
  assert.deepEqual((await open({ at: 1 })).did, [['spawn', 'claude', 'Hello']]);
  assert.deepEqual((await open({ popout: PROJECTS[1].path, at: 1 })).did, [['spawn', 'claude', 'Hello']]);
});

test('it never opens in a different project from the one asked for', async () => {
  for (const setup of [{ stuck: true }, { path: 'D:/gone' }, { popout: PROJECTS[0].path }, { fails: true }]) {
    const r = await open(setup);
    assert.ok(r.why, JSON.stringify(setup));
    if (!setup.fails) assert.equal(r.did.some((d) => d[0] === 'spawn'), false);
  }
});

test('the message goes to Claude Code as text to review, and is never kept, logged or sent again', () => {
  const renderer = read('renderer.js');
  const wire = "if (opts.prefill && !cmd) sendMsg.args = sendMsg.args.concat('--prefill=' + opts.prefill);";
  const at = renderer.indexOf(wire);
  assert.ok(at > renderer.indexOf("vlog('spawn', { colId: id, cwd: cwd"));
  assert.ok(renderer.slice(at + wire.length).trimStart().startsWith('gatedWsSend(sendMsg);'));
  assert.equal(renderer.split('--prefill').length, 2); // nothing else uses it, so a respawn can't repeat it
  assert.match(cut(renderer, 'async function spawnFromOptions(', '\n}'), /if \(message\) extra\.prefill = message;/);
});

test('wired up: a second launch asks for it before anything else happens, and windows hear and answer', () => {
  const handler = cut(read('main.js'), "app.on('second-instance'", '\n    });');
  assert.match(handler, /parseNewChat\(argv\)[\s\S]*startNewChat\([\s\S]*return;[\s\S]*parseOpenChat/);
  assert.match(read('main.js'), /ipcMain\.on\('chat:new-done', newChatAnswered\)/);
  assert.match(read('preload.js'), /onNewChat: \(cb\) => ipcRenderer\.on\('chat:new'/);
  assert.match(read('preload.js'), /newChatDone: \(r\) => ipcRenderer\.send\('chat:new-done', r\)/);
  assert.match(read('renderer.js'), /onNewChat\(openNewChat\)/);
});
