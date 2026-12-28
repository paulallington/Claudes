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
  for (const p of ['D:\\Git Repos\\Alpha', 'D:/Git Repos/Alpha/']) assert.equal(readNewChat(ask(p, 'Hello'), PROJECTS).project, PROJECTS[0]);
  for (const p of ['Alpha', 'D:/Git Repos', 'D:/Git Repos/Alpha/sub', '', 'D:/Git Repos/Beta/../Alpha']) assert.match(readNewChat(ask(p, 'Hello'), PROJECTS).why, /not in Claudes/);
});

test('two folders whose names differ only in capitals are different projects on Linux', (t) => {
  const real = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', real));
  for (const [platform, refused] of [['linux', true], ['darwin', false], ['win32', false]]) {
    Object.defineProperty(process, 'platform', { value: platform });
    assert.equal(!!readNewChat(ask('/work/Alpha', 'Hello'), [{ path: '/work/alpha' }]).why, refused, platform);
    assert.ok(readNewChat(ask('/work/alpha', 'Hello'), [{ path: '/work/alpha' }]).project, platform);
  }
});

test('nothing but the project and the message is taken from a request', () => {
  assert.deepEqual(Object.keys(readNewChat(ask(PROJECTS[0].path, 'Hello', { args: ['--x'], cwd: 'C:/', model: 'y' }), PROJECTS)), ['project', 'message']);
});

test('a message is only sent for the user when one short line asks for exactly that', () => {
  const send = (message, more) => readNewChat(ask(PROJECTS[0].path, message, more), PROJECTS).send;
  assert.equal(send('What needs me?', { send: true }), true);
  for (const more of [{}, { send: false }, { send: 'true' }, { send: 1 }]) assert.equal(send('What needs me?', more), undefined);
  // The words as they came, not as they are after tidying up.
  for (const message of ['one\ntwo', 'one\u2028two', 'a'.repeat(201), 'a'.repeat(190) + ' '.repeat(12) + 'b', 'Hi\u200b', 'Hi \n']) assert.equal(send(message, { send: true }), undefined);
  for (const message of ['/clear', '!dir']) assert.ok(readNewChat(ask(PROJECTS[0].path, message, { send: true }), PROJECTS).why);
});

test('a message is refused if it is empty, too long, or a command', () => {
  for (const m of ['', ' \n ', '\u200b', '!del x', '  /clear', '\n\n   !del x', '#note', 'a'.repeat(4001)]) assert.ok(readNewChat(ask(PROJECTS[0].path, m), PROJECTS).why, JSON.stringify(m));
  for (const t of ['', '{', 'null', '7', '{"project":1,"message":"x"}']) assert.ok(readNewChat(t, PROJECTS).why, t);
});

test('nothing that cannot be seen reaches the message box', () => {
  assert.equal(readNewChat(ask(PROJECTS[0].path, 'Look\u202e at\u200b "this"\x1b[2J & that\r\n- café £5 \u{e0041}ok'), PROJECTS).message, 'Look at "this"[2J & that\n- café £5 ok');
  const message = (m) => readNewChat(ask(PROJECTS[0].path, m), PROJECTS);
  for (const m of ['\u034f', '\u3164', '\u2800', '\ufe00\ufe01', '\u{1d173}', '\ud800']) {
    assert.match(message(m).why || '', /empty/, escape(m));
    assert.equal(message('a' + m + 'b').message.replace(' ', ''), 'ab', escape(m));
  }
  // Nor can it be pushed out of sight by a gap.
  assert.equal(message('top' + '\n'.repeat(500) + 'x' + '\u00a0 '.repeat(500) + 'y\n \n \n \nz').message, 'top\n\nx' + ' '.repeat(8) + 'y\n\nz');
  const code = 'def a():\n    if b:\n        for c in d:\n            e = 1';
  assert.equal(message(code).message, code);
  assert.equal(message('\n \n    x = 1\n    y = 2\n  \n').message, '    x = 1\n    y = 2'); // the first line's too
  assert.ok(message('a\n' + ' '.repeat(3000) + 'b').message.length < 60);
});

// The real startNewChat from main.js.
async function start(request, setup = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudes-new-chat-'));
  try {
    if (request !== null) fs.writeFileSync(path.join(dir, ID + '.json'), request);
    const did = [];
    const win = (name) => ({ name, isDestroyed: () => false, webContents: { once: (e, f) => { ctx.gone = f; }, removeListener: () => { ctx.gone = null; }, send: (channel, r) => { did.push([name, channel, r.projectPath, r.message].concat(r.send ? ['send'] : [])); if (setup.answer !== false) setImmediate(() => ctx.newChatAnswered({ sender: ctx.wins[setup.liar || name].webContents }, { id: r.id, why: setup.answer || null })); } } });
    const ctx = { path, fs, setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 30)), clearTimeout, Promise, Map, Date, JSON, console, readNewChat, REQUESTS_DIR: dir, readConfig: () => ({ projects: PROJECTS }),
      mainWindow: null, popoutWindows: new Map(), revealWindow: (w) => did.push(['reveal', w.name]), wins: {} };
    ctx.mainWindow = ctx.wins.main = win('main');
    ctx.wins.beta = win('beta');
    if (!setup.betaClosed) ctx.popoutWindows.set(PROJECTS[1].path, ctx.wins.beta);
    vm.runInNewContext(cut(read('main.js'), 'const newChatsAsked', '\n// --- End of new chats'), ctx);
    const started = ctx.startNewChat(ID);
    if (setup.meanwhile) await setup.meanwhile(ctx);
    await started;
    if (setup.afterwards) await setup.afterwards(ctx);
    const left = fs.readdirSync(dir);
    return { did, left, done: left.includes(ID + '.done.json') ? JSON.parse(fs.readFileSync(path.join(dir, ID + '.done.json'), 'utf8')) : null };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('a request goes to the main window, is used up, and is answered', async () => {
  const r = await start(ask(PROJECTS[0].path, 'Hello'));
  assert.deepEqual(r.did, [['reveal', 'main'], ['main', 'chat:new', PROJECTS[0].path, 'Hello']]);
  assert.deepEqual(r.left, [ID + '.done.json']);
  assert.deepEqual(r.done, { ok: true });
  assert.equal((await start(ask(PROJECTS[0].path, 'Hello', { send: true }))).did[1][4], 'send');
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

test('asking twice for the same chat does not lose the answer to the first', async () => {
  const r = await start(ask(PROJECTS[0].path, 'Hello'), { meanwhile: (ctx) => ctx.startNewChat(ID) });
  assert.deepEqual([r.done, r.did.length], [{ ok: true }, 2]);
  let after;
  const late = await start(ask(PROJECTS[0].path, 'Hello'), { afterwards: (ctx) => { after = true; return ctx.startNewChat(ID); } });
  assert.deepEqual([after, late.done], [true, { ok: true }]);
});

test('a window that closes before answering is reported at once', async () => {
  let took;
  const r = await start(ask(PROJECTS[1].path, 'Hello'), { answer: false, meanwhile: (ctx) => { took = Date.now(); ctx.gone(); } });
  assert.match(r.done.why, /closed/);
  assert.ok(Date.now() - took < 25);
});

// The real openNewChat from renderer.js.
async function open(setup = {}) {
  const did = [], answers = [], flashed = [];
  const state = { columns: new Map([[7, {}]]), restorePromise: setup.leaves ? Promise.resolve().then(() => { ctx.left = true; }) : null };
  const ctx = { config: { activeProjectIndex: setup.at || 0, projects: PROJECTS }, popoutMode: !!setup.popout, popoutProjectKey: setup.popout, activeProjectKey: PROJECTS[setup.at || 0].path, maximizedColumnId: setup.max || null, voiceAttentionColumnId: 4, console: { error() {} },
    setActiveProject: async (i, startup, intent) => { did.push(['switch', i, intent]); if (!setup.stuck) ctx.activeProjectKey = PROJECTS[i].path; if (setup.elsewhere) ctx.config.projects = PROJECTS.map((p) => ({ ...p, activeWorkspaceId: 'w' })); },
    getActiveState: () => (setup.leaves && ctx.left ? { columns: new Map() } : state), toggleMaximizeColumn: (n) => did.push(['unmaximise', n]),
    spawnFromOptions: async (row, agent, restore, message, sendNow) => { did.push(['spawn', agent, message].concat(sendNow === false ? [] : [sendNow])); if (!setup.fails) state.columns.set(8, {}); },
    allColumns: { get: (id) => ({ element: id }) }, pointOutColumn: (el) => { flashed.push(el); },
    prefilled: async (id) => { did.push(['wait', id]); return setup.typed || null; },
    window: { electronAPI: { newChatDone: (r) => answers.push(r) } } };
  vm.runInNewContext(cut(read('renderer.js'), 'async function openNewChat(', '\n}'), ctx);
  await ctx.openNewChat({ id: ID, projectPath: setup.path || PROJECTS[1].path, message: 'Hello', send: setup.send });
  assert.equal(answers.length, 1);
  assert.equal(ctx.voiceAttentionColumnId, setup.send && !setup.fails ? 8 : null); // the user is waiting to hear that one
  assert.deepEqual(flashed, did.some((d) => d[0] === 'wait') ? [8] : []); // the new one flashes, so it's plain which it is
  return { did, why: answers[0].why };
}

test('it switches to the project without a spare chat, then spawns Claude with the message', async () => {
  assert.deepEqual(await open({ max: 9 }), { did: [['switch', 1, 'spawn'], ['unmaximise', 9], ['spawn', 'claude', 'Hello'], ['wait', 8]], why: null });
  assert.deepEqual((await open({ at: 1 })).did, [['spawn', 'claude', 'Hello'], ['wait', 8]]);
  assert.deepEqual((await open({ at: 1, send: true })).did, [['spawn', 'claude', 'Hello', true], ['wait', 8]]);
  assert.equal((await open({ typed: 'Claude did not start.' })).why, 'Claude did not start.');
  assert.deepEqual((await open({ popout: PROJECTS[1].path, at: 1 })).did, [['spawn', 'claude', 'Hello'], ['wait', 8]]);
});

test('it never opens in a different project from the one asked for', async () => {
  for (const setup of [{ stuck: true }, { elsewhere: true }, { leaves: true }, { leaves: true, at: 1 }, { path: 'D:/gone' }, { popout: PROJECTS[0].path }, { fails: true }]) {
    const r = await open(setup);
    assert.ok(r.why, JSON.stringify(setup));
    if (!setup.fails) assert.equal(r.did.some((d) => d[0] === 'spawn'), false);
  }
});

test('the message goes to Claude Code as text to review, and is never kept, logged or sent again', () => {
  const renderer = read('renderer.js');
  const wire = 'if (opts.prefill && !cmd) sendMsg.prefill = opts.prefill;';
  const at = renderer.indexOf(wire);
  assert.ok(at > renderer.indexOf("vlog('spawn', { colId: id, cwd: cwd"));
  assert.ok(renderer.slice(at + wire.length).trimStart().startsWith('gatedWsSend(sendMsg);'));
  assert.equal(renderer.split(/[pP]refill = /).length, 3); // set on the way in and on the wire: a respawn can't repeat it
  assert.equal(renderer.includes('--prefill'), false); // only the terminal server makes it an argument
  assert.match(cut(renderer, 'async function spawnFromOptions(', '\n}'), /if \(message\) extra\.prefill = message;/);
});

// The real withPrefill from pty-server.js.
test('Windows never gets the message through a batch file, which would run what follows an &', () => {
  const ctx = { process: { platform: 'win32' } };
  const server = read('pty-server.js');
  vm.runInNewContext(cut(server, 'function withPrefill(', '\n}'), ctx);
  const args = (exe, prefill, cmd, sendNow) => { const r = ctx.withPrefill(['--x'], prefill, cmd, exe, sendNow); return r && Array.from(r); };
  assert.deepEqual(args('C:/bin/claude.EXE', 'R&D'), ['--x', '--prefill=R&D']);
  for (const exe of ['C:/npm/claude.cmd', 'C:/npm/claude.bat', 'C:/npm/claude', 'claude', 'C:/x.exe/claude.cmd', '']) assert.equal(args(exe, 'R&D'), null, exe);
  for (const bad of ['', null, undefined, 7, ['x'], 'a'.repeat(4001)]) assert.equal(args('C:/bin/claude.exe', bad), null);
  assert.equal(args('C:/bin/claude.exe', 'R&D', 'codex'), null);
  assert.deepEqual(args('C:/bin/claude.exe', '--x R&D', undefined, true), ['--x', '--', '--x R&D']); // sent, and never read as an option
  for (const not of ['true', 1]) assert.deepEqual(args('C:/bin/claude.exe', 'Hi', undefined, not), ['--x', '--prefill=Hi']);
  assert.equal(args('C:/npm/claude.cmd', 'R&D', undefined, true), null);
  ctx.process.platform = 'linux';
  assert.deepEqual(args('/usr/bin/claude', 'R&D'), ['--x', '--prefill=R&D']);
  // Said either way, and what's on that screen stays out of the log.
  assert.match(server, /type: 'prefill', id, ok: /);
  assert.match(server, /head: p\._prefilled \? undefined : /);
});

// The real prefilled and prefillAnswer from renderer.js.
test('a chat counts as open only once Claude has started with the message', async () => {
  const ctx = { setTimeout: (f, ms) => setTimeout(f, ms / 1000), clearTimeout, Promise, Map };
  vm.runInNewContext(cut(read('renderer.js'), 'var prefillsAsked', '\n// --- End of prefills'), ctx);
  const ask = (id, ...said) => { const p = ctx.prefilled(id); said.forEach((s) => ctx.prefillAnswer(...s)); return p; };
  assert.equal(await ask(1, [2, false], [1, true]), null);
  assert.match(await ask(1, [1, false]), /typed in/);
  assert.match(await ask(1, [1, true], [1, null]), /did not start/); // it started, and stopped straight away
  assert.match(await ask(1, [1, null]), /did not start/);
  assert.match(await ask(1), /did not start/);
  assert.match(read('renderer.js'), /msg\.type === 'exit'\) \{\n\s*prefillAnswer\(msg\.id, null\);/);
});

test('wired up: a second launch asks for it before anything else happens, and windows hear and answer', () => {
  const handler = cut(read('main.js'), "app.on('second-instance'", '\n    });');
  assert.match(handler, /parseNewChat\(argv\)[\s\S]*startNewChat\([\s\S]*return;[\s\S]*parseOpenChat/);
  assert.match(read('main.js'), /ipcMain\.on\('chat:new-done', newChatAnswered\)/);
  assert.match(read('preload.js'), /onNewChat: \(cb\) => ipcRenderer\.on\('chat:new'/);
  assert.match(read('preload.js'), /newChatDone: \(r\) => ipcRenderer\.send\('chat:new-done', r\)/);
  assert.match(read('renderer.js'), /onNewChat\(openNewChat\)/);
});
