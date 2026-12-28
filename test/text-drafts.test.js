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
  const ctx = { window: { TextCompose: require('../lib/text-compose'), electronAPI: { codexSendMessage: async (m) => { went.push(m); return { ok: true }; } } } };
  vm.runInNewContext(between('async function sendToCodex(', '\nfunction createTextComposer'), ctx);
  const why = async (col) => (await ctx.sendToCodex({ textDraft: {}, ...col }, 'hi', [])).why;
  assert.strictEqual(await why({ codexThreadId: 'X', activityState: 'exited' }), 'exited');
  assert.strictEqual(await why({ codexManaged: true }), 'starting');
  assert.strictEqual(await why({}), 'not_connected');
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
  const ctx = { window: { TextCompose: require('../lib/text-compose'), electronAPI: { codexSendMessage: async (m) => { went.push(m); return answer; } } } };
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
    const col = { codexThreadState: { status: 'idle' }, terminal: { paste: (t) => { typed.push(t); box += t; if (on.pasted) on.pasted(col, typed); }, input: (t) => typed.push(t) } };
    const ctx = { window: { TextCompose: compose } };
    vm.runInNewContext(between('async function runInCodexTerminal(', '\n// /clear gives'), ctx);
    const result = await ctx.runInCodexTerminal(col, { name: 'mcp', rest }, {
      wait: async () => {},
      settled: async () => (on.undrawn ? null : { cursorX: box ? 9 : 2, cursorY: 1, rows: [{ text: '\u203a /mcp  list tools' }, { text: '\u203a ' + box }] }),
      holdStill: () => ({ still: () => still && !(on.moved && typed.length), type: (write) => write() }),
    });
    return [result.ok || result.why, typed];
  }
  assert.deepStrictEqual(await run(''), [true, ['/mcp', '\r']]);
  assert.deepStrictEqual(await run('verb\x1b[201~\rose'.replace('\r', '')), [true, ['/mcp', ' verb[201~ose', '\r']]);
  assert.deepStrictEqual(await run('a\nb'), ['one_line', []]);
  assert.deepStrictEqual(await run('', { still: false }), ['codex_box', []]);
  assert.deepStrictEqual(await run('', { undrawn: true }), ['codex_box', []]);
  assert.deepStrictEqual(await run('', { moved: true }), ['codex_box', ['/mcp']]);
  const ask = (col) => { col.codexThreadState.status = 'needs-input'; };
  assert.deepStrictEqual(await run('', { pasted: ask }), ['codex_box', ['/mcp']]);
  assert.deepStrictEqual(await run('verbose', { pasted: (col, typed) => typed.length === 2 && ask(col) }), ['codex_box', ['/mcp', ' verbose']]);
});
