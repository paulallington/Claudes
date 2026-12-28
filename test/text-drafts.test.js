// What's typed in the text view, and which program a send goes to, taken from renderer.js.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8').replace(/\r\n/g, '\n');
const between = (from, to) => { const at = renderer.indexOf(from); return renderer.slice(at, renderer.indexOf(to, at)); };

function app() {
  const store = new Map();
  const sent = [];
  const ready = [];
  const ctx = {
    allColumns: new Map(), WebSocket: { OPEN: 1 }, ws: { readyState: 1, send: (m) => sent.push(JSON.parse(m)) },
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) },
    window: { TextComposer: { newDraft: (text) => ({ text: text || '', files: [] }), dispose: (d) => { d.gone = true; } } },
    headroomServicePort: 1, ensureHeadroomReady: () => new Promise((r) => ready.push(r)), setTimeout: () => 0, clearTimeout() {},
  };
  vm.runInNewContext(between('var TERMINAL_REPORT', '\n// A Headroom-bound column') + between('function gatedWsSend(', '\n// ====') +
    between('function replaceProgram(', '\nasync function restartColumn') + between('var TEXT_DRAFT_KEY', '\nfunction redrawTextView'), ctx);
  ctx.column = (id, sessionId, more) => { const col = { sessionId, terminal: { write() {} }, ...more }; ctx.allColumns.set(id, col); return col; };
  ctx.type = (id, text) => { const d = ctx.textDraftFor(id, ctx.allColumns.get(id)); d.text = text; ctx.storeTextDraft(d, text); return d; };
  return Object.assign(ctx, { store, sent, ready });
}

test('two columns on one chat keep their own words when either goes to another chat and back', () => {
  const a = app();
  const one = a.column(1, 'A');
  const two = a.column(2, 'A');
  a.type(1, 'first');
  a.type(2, 'second');
  for (const col of [one, two]) { a.putTextDraftAside(col); col.sessionId = 'B'; }
  assert.strictEqual(a.textDraftFor(1, one).text, '');
  for (const col of [one, two]) { a.putTextDraftAside(col); col.sessionId = 'A'; }
  assert.strictEqual(a.textDraftFor(1, one).text, 'first');
  assert.strictEqual(a.textDraftFor(2, two).text, 'second');
});

test('words typed before a chat has its id, or before /clear gives it a new one, are saved under that id', () => {
  const a = app();
  const col = a.column(1, null, { profileId: 'pf' });
  a.type(1, 'early');
  assert.strictEqual(a.store.size, 0);
  col.sessionId = 'S';
  a.textDraftFor(1, col);
  assert.deepStrictEqual([...a.store], [['claudes.textDraft.pf.S', 'early']]);
  col.sessionId = 'T';
  a.textDraftFor(1, col);
  assert.deepStrictEqual([...a.store], [['claudes.textDraft.pf.T', 'early']]);
});

test('only the last of two restarts waiting for the proxy starts a program', async () => {
  const a = app();
  const col = a.column(1, 'B');
  for (const chat of ['B', 'C']) { a.replaceProgram(col); a.gatedWsSend({ type: 'create', id: 1, chat, env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' } }); }
  assert.strictEqual(col.replacingProgram, true);
  a.ready.forEach((r) => r(true));
  await new Promise(setImmediate);
  assert.deepStrictEqual(a.sent.map((m) => m.chat), ['C']);
  assert.strictEqual(col.replacingProgram, false);
});

test('anything typed into a column is noticed, and what its terminal says by itself is not', () => {
  const a = app();
  const col = a.column(1, 'A');
  for (const data of ['\x1b[I', '\x1b[O', '\x1b[12;3R', '\x1b[?1;2c', '\x1b[>0;276;0c']) a.wsSend({ type: 'write', id: 1, data });
  assert.strictEqual(col.typedInto, undefined);
  for (const data of ['x', '\r', '\x1b[A']) a.wsSend({ type: 'write', id: 1, data });
  assert.strictEqual(col.typedInto, 3);
});

test("a Codex column's words are kept under its Codex chat", () => {
  const a = app();
  const col = a.column(1, null, { cmd: 'codex' });
  a.type(1, 'early');
  col.codexThreadId = 'X';
  a.textDraftFor(1, col);
  assert.deepStrictEqual([...a.store], [['claudes.textDraft.X', 'early']]);
});

test('a Codex message goes to the chat the column is on, and nowhere without one', async () => {
  const went = [];
  const ctx = { window: { TextCompose: require('../lib/text-compose'), SessionTarget: require('../lib/session-target'), electronAPI: { codexSendMessage: async (m) => { went.push(m); return { ok: true }; } } } };
  vm.runInNewContext(between('async function sendToCodex(', '\nfunction createTextComposer'), ctx);
  const why = async (col) => (await ctx.sendToCodex({ textDraft: {}, ...col }, 'hi', [])).why;
  assert.strictEqual(await why({ codexThreadId: 'X', activityState: 'exited' }), 'exited');
  assert.strictEqual(await why({ codexManaged: true }), 'starting');
  assert.strictEqual(await why({}), 'not_connected');
  assert.strictEqual(await why({ codexThreadId: 'X', codexMoved: true }), 'moved');
  assert.strictEqual(went.length, 0);
  const shown = [];
  const result = await ctx.sendToCodex({ codexThreadId: 'X', cwd: 'C:\\w', textDraft: { use: null }, textView: { sent: (...a) => shown.push(JSON.stringify(a)) } }, 'hi', ['C:\\p.png']);
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(went)), [{ threadId: 'X', text: 'hi', paths: ['C:\\p.png'], command: '', cwd: 'C:\\w', use: null }]);
  assert.deepStrictEqual(shown, ['["hi",["C:\\\\p.png"]]']);
});

test('/model in a Codex column waits for the next message, and only what is listed is sent', async () => {
  const went = [];
  let answer = { ok: true };
  const ctx = { window: { TextCompose: require('../lib/text-compose'), SessionTarget: require('../lib/session-target'), electronAPI: { codexSendMessage: async (m) => { went.push(m); return answer; } } } };
  vm.runInNewContext(between('async function sendToCodex(', '\nfunction createTextComposer'), ctx);
  const list = [{ name: 'compact' }, { name: 'docs', path: 'p' }, { name: 'model', choices: [{ name: 'm1', choices: [{ name: 'low' }] }] }];
  const shown = [];
  const col = { codexThreadId: 'X', textDraft: { use: null }, textView: { sent: (...a) => shown.push(JSON.stringify(a)) } };
  const send = (text, paths = [], commands = list) => ctx.sendToCodex(col, text, paths, async () => commands);
  for (const text of ['/model', '/model m1', '/model m1 high', '/model m2 low', '/model m1 low now']) assert.strictEqual((await send(text)).why, 'unpicked', text);
  assert.strictEqual((await send('/nope')).why, 'unlisted');
  assert.strictEqual((await send('/docs', [], null)).why, 'no_list');
  assert.strictEqual((await send('/model m1 low')).ok, true);
  const use = JSON.stringify({ model: 'm1', effort: 'low' });
  assert.strictEqual(went.length, 0);
  assert.strictEqual(JSON.stringify(col.textDraft.use), use);
  await send('/compact');                             // takes no model, so it's kept for a message
  assert.strictEqual(JSON.stringify(col.textDraft.use), use);
  answer = { ok: false, why: 'waiting' };
  await send('/docs do it');
  assert.strictEqual(JSON.stringify(col.textDraft.use), use);
  answer = { ok: true };
  await send('/docs do it');
  assert.strictEqual(col.textDraft.use, null);
  assert.deepStrictEqual([went[2].command, went[2].text, JSON.stringify(went[2].use)], ['docs', 'do it', use]);
  assert.deepStrictEqual(shown, ['["/compact",[],"compact"]', '["$docs do it",[]]']);
});

test("a command is never entered in Codex's terminal over an approval question, or typed without paste mode", async () => {
  const compose = require('../lib/text-compose');
  async function run(rest, on = {}) {
    const typed = [];
    let box = '', still = on.still !== false;
    const col = { codexMoved: !!on.changed, codexThreadState: { status: 'idle' }, terminal: { paste: (t) => { typed.push(t); box += t; if (on.pasted) on.pasted(col, typed); }, input: (t) => typed.push(t) } };
    const ctx = { window: { TextCompose: compose } };
    vm.runInNewContext(between('async function runInCodexTerminal(', '\n// /clear gives'), ctx);
    const result = await ctx.runInCodexTerminal(col, { name: 'mcp', rest }, {
      wait: async () => {},
      settled: async () => (on.undrawn ? null : { cursorX: box ? 9 : 2, cursorY: 1, rows: [{ text: '\u203a /mcp  list tools' }, { text: '\u203a ' + (box || 'Ask'), style: ['d', 'd', 'dim d', 'dim d', 'dim d'] }] }),
      holdStill: () => ({ still: () => still && !(on.moved && typed.length), type: (write) => write() }),
    });
    return [result.ok || result.why, typed];
  }
  assert.deepStrictEqual(await run(''), [true, ['/mcp', '\r']]);
  assert.deepStrictEqual(await run('verb\x1b[201~\rose'.replace('\r', '')), [true, ['/mcp', ' verb[201~ose', '\r']]);
  assert.deepStrictEqual(await run('a\nb'), ['one_line', []]);
  assert.deepStrictEqual(await run('', { changed: true }), ['moved', []]);     // the terminal has gone to another chat
  assert.deepStrictEqual(await run('', { pasted: (col) => { col.codexMoved = true; } }), ['moved', ['/mcp']]);
  assert.deepStrictEqual(await run('verbose', { pasted: (col) => { col.codexMoved = true; } }), ['moved', ['/mcp']], 'and none of its words go in either');
  assert.deepStrictEqual(await run('', { still: false }), ['changed', []]);
  assert.deepStrictEqual(await run('', { undrawn: true }), ['codex_box', []]);
  assert.deepStrictEqual(await run('', { moved: true }), ['codex_box', ['/mcp']]);
  const ask = (col) => { col.codexThreadState.status = 'needs-input'; };
  assert.deepStrictEqual(await run('', { pasted: ask }), ['codex_box', ['/mcp']]);
  assert.deepStrictEqual(await run('verbose', { pasted: (col, typed) => typed.length === 2 && ask(col) }), ['codex_box', ['/mcp', ' verbose']]);
});

test('what /clear leads to is only followed while the same program is running', async () => {
  async function run(change) {
    let clock = 0;
    const col = { sessionId: 'A', projectKey: 'P', program: 1 }, ctx = { allColumns: new Map([[1, col]]), window: { SessionTarget: { resolveSessionLookupCwd: () => 'P' }, electronAPI: {
      getRecentSessions: async () => { if (change) change(col); return [{ sessionId: 'A2' }]; }, readTextView: async () => ({ ok: true, entries: [{ k: 'q', text: '/clear' }] }) } },
      getClaimedSessionIds: () => ({}), persistSessions() {}, ensureClawdTail() {}, codexWatchMaybeStart() {}, textDraftFor() {}, Date: { now: () => clock }, setTimeout: (go, ms) => { clock += ms; queueMicrotask(go); }, Promise };
    vm.runInNewContext(between('async function followClear(', '\nfunction createTextComposer('), ctx);
    await ctx.followClear(1, col, { A: true });
    return [col.sessionId, col.clears];
  }
  assert.deepStrictEqual(await run(), ['A2', 0]);
  assert.deepStrictEqual(await run((col) => { col.sessionId = 'B'; col.program = 2; }), ['B', 0]);
});

test('/resume and /new are refused rather than lose anything, or open one chat twice', async () => {
  const TextCompose = require('../lib/text-compose');
  const codexBox = (text, dim) => ({ cursorX: 2, cursorY: 0, rows: [{ text: '\u203a ' + text, style: [...('\u203a ' + text)].map((c, i) => (dim && i > 1 ? 'dim d' : 'd')) }] });
  const empty = codexBox('Ask Codex', true);
  async function run(text, more = {}, on = {}) {
    const col = { cmd: 'codex', codexManaged: true, codexThreadId: 'A', codexThreadState: { status: 'idle' }, terminal: {}, ...more };
    const went = [];
    const ctx = { window: { TextCompose }, WebSocket: { OPEN: 1 }, ws: { readyState: 1 }, allColumns: new Map([[1, col], ...(on.other ? [[2, on.other]] : [])]), getClaimedSessionIds: () => ({}), redrawTextView() {}, putTextDraftAside: () => went.push('aside'),
      restartColumn: async (id, missing, into) => { if (on.during) on.during(col, ctx); if (!into.fine()) return; went.push(into.threadId); return true; } };
    vm.runInNewContext(between('function chatIsOpen(', '\n// The chats /resume offers') + between('async function runTextCommand(', '\n// Codex\u2019s'.replace('\u2019', "'") + ' terminal: nothing is run'), ctx);
    const list = [{ name: 'resume', choices: [{ name: 'B' }] }, { name: 'new' }];
    const result = await ctx.runTextCommand(1, col, TextCompose.parseCommand(text), list, { holdStill: () => ({ still: () => !on.closed }), settled: async () => on.screen || empty });
    return result.ok ? went : result.why;
  }
  assert.deepStrictEqual(await run('/resume B'), ['aside', 'B']);
  assert.deepStrictEqual(await run('/new'), ['aside', null]);
  assert.strictEqual(await run('/resume'), 'unpicked');
  assert.strictEqual(await run('/resume C'), 'unpicked');
  assert.strictEqual(await run('/new now'), 'no_words');
  assert.strictEqual(await run('/new', { codexThreadState: { status: 'running' } }), 'busy');
  assert.strictEqual(await run('/new', { codexThreadState: { status: 'needs-input' } }), 'waiting');
  assert.strictEqual(await run('/new', { codexManaged: false, codexThreadId: null, codexThreadState: null }), 'not_connected');
  assert.strictEqual(await run('/new', {}, { closed: true }), 'changed');
  assert.strictEqual(await run('/new', {}, { screen: codexBox('half typed') }), 'unsent');
  assert.strictEqual(await run('/new', {}, { screen: { cursorX: 0, cursorY: 0, rows: [{ text: 'Agents', style: [] }] } }), 'box_hidden');
  assert.strictEqual(await run('/resume B', {}, { other: { cmd: 'codex', codexThreadId: 'B' } }), 'taken');
  // While the new chat is being got ready:
  assert.strictEqual(await run('/new', {}, { during: (col) => { col.codexThreadState = { status: 'needs-input' }; } }), 'waiting');
  assert.strictEqual(await run('/new', {}, { during: (col, ctx) => { ctx.ws.readyState = 3; } }), 'no_switch');
  assert.strictEqual(await run('/new', {}, { during: (col) => { col.typedInto = 1; } }), 'no_switch');
  assert.strictEqual(await run('/resume B', {}, { during: (col, ctx) => ctx.allColumns.set(2, { cmd: 'codex', codexRetryThreadId: 'B' }) }), 'taken');
});
