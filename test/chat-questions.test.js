const test = require('node:test');
const assert = require('node:assert/strict');
const { questionFrom, nextQuestions, parseAnswer, keysFor, isAsking, isTyped, stillToTick, isConfirming } = require('../lib/chat-questions');

const colour = { question: 'Which colour?', header: 'Colour', multiSelect: false, options: [{ label: 'Red', description: 'Choose Red' }, { label: 'Green', description: 'Choose Green' }, { label: 'Blue' }] };
const sizes = { question: 'Which sizes?', header: 'Sizes', multiSelect: true, options: [{ label: 'Small' }, { label: 'Medium' }, { label: 'Large' }] };
const asks = (questions, more = {}) => ({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', session_id: 'chat-1', tool_use_id: 'toolu_1', tool_input: { questions }, ...more });
const one = questionFrom(asks([colour])).questions, both = questionFrom(asks([colour, sizes])).questions, many = questionFrom(asks([sizes])).questions;
const RIGHT = '\x1b[C';

test('a question is taken whole, or not at all', () => {
  assert.deepEqual(questionFrom(asks([colour])), { chat: 'chat-1', id: 'toolu_1', questions: [{ question: 'Which colour?', header: 'Colour', multiple: false, options: [{ label: 'Red', description: 'Choose Red' }, { label: 'Green', description: 'Choose Green' }, { label: 'Blue', description: '' }] }] });
  for (const no of [null, asks([]), asks(null), asks([{ question: 'No options?' }]), asks([{ ...colour, options: Array(9).fill({ label: 'x' }) }]), asks([colour], { tool_name: 'Bash' }),
    asks([colour], { hook_event_name: 'Stop' }), asks([colour], { agent_id: 'helper' }), asks([colour], { session_id: '../x' }), asks([colour], { session_id: '__proto__' }), asks([colour], { tool_use_id: undefined })]) assert.equal(questionFrom(no), null);
});

test('it is kept while it is being asked, and gone once the chat has moved on', () => {
  const store = nextQuestions(null, asks([colour]), 1000);
  assert.deepEqual(store, { version: 1, chats: { 'chat-1': { id: 'toolu_1', at: 1000, questions: one } } });
  const says = (hook_event_name, more = {}) => ({ hook_event_name, session_id: 'chat-1', ...more });
  // A notification comes while it's still being asked, a helper's work is not the chat's, and another chat is another chat.
  for (const still of [says('Notification'), says('SubagentStop'), says('PreToolUse', { agent_id: 'h', tool_name: 'Bash' }), says('Stop', { session_id: 'chat-2' })]) assert.equal(nextQuestions(store, still, 2000), null);
  for (const over of [says('PreToolUse', { tool_name: 'Bash' }), says('UserPromptSubmit'), says('Stop'), says('SessionEnd')]) assert.deepEqual(nextQuestions(store, over, 2000), { version: 1, chats: {} });
  assert.deepEqual(Object.keys(nextQuestions(store, asks([sizes], { session_id: 'chat-2' }), 1000 + 25 * 3600000).chats), ['chat-2'], 'a day old, so nobody will ever say it is over');
});

test('the answer is the keys a person would press', () => {
  assert.deepEqual(keysFor(one, [{ picks: [1] }]), [['2']]);
  assert.deepEqual(keysFor(one, [{ words: ' Purple\nplease ' }]), [['4', 'Purple please', '\r']]);
  assert.deepEqual(keysFor(many, [{ picks: [2, 0] }]), [[RIGHT], ['\r']]);
  assert.deepEqual(keysFor(both, [{ picks: [0] }, { picks: [1] }]), [['1'], [RIGHT], ['\r']]);
  assert.deepEqual(keysFor(one, [{ words: 'a\x1b[Ab\u202e\x03' }]), [['4', 'a[Ab', '\r']], 'nothing that is another key');
  for (const no of [null, [], [{}], [{ picks: [3] }], [{ picks: [-1] }], [{ picks: ['1'] }], [{ picks: [0, 1] }], [{ picks: [0], words: 'and' }], [{ words: 'x'.repeat(1001) }], [{ words: '\x1b' }], [{ picks: [0] }, { picks: [0] }]]) assert.equal(keysFor(one, no), null, JSON.stringify(no));
  assert.equal(keysFor(many, [{ words: 'Huge' }]), null, 'own words with several ticks is for the chat itself');
  assert.equal(keysFor(many, [{ picks: [1, 1] }]), null);
});

const screen = (text) => { const lines = text.split('\n'); return { rows: lines.length, buffer: { active: { baseY: 0, getLine: (i) => ({ translateToString: () => lines[i] }) } } }; };
const ASKING = ' Ask  Colour\n Which colour?\n ❯ 1. Red\n      Choose Red\n   2. Green\n      Choose Green\n   3. Blue\n   4. Type something else\n ↑/↓ to navigate · enter to select · esc to cancel';

test('only while that very question is on the screen', () => {
  assert.equal(isAsking(screen(ASKING), one[0]), true);
  assert.equal(isAsking(screen(' Which sizes?\n ❯ 1. [✔] Small\n   2. [ ] Medium\n   3. [ ] Large\n space to toggle · esc to cancel'), many[0]), true);
  assert.equal(isAsking(screen(ASKING), many[0]), false);
  assert.equal(isAsking(screen(ASKING + "\n● Answered Claude's questions:\n ⎿ · Which colour? → Green\n❯"), one[0]), false, 'answered, with the old one still above');
  assert.equal(isAsking(screen(' Which colour?\n Do you want to run this command?\n ❯ 1. Yes\n 2. Yes, and don\'t ask again\n 3. No\n esc to cancel'), one[0]), false, 'a permission prompt');
  assert.equal(isAsking(null, one[0]), false);
  assert.equal(isConfirming(screen(' Colour: Green\n ❯ Submit\n enter to confirm · esc to cancel')), true);
  assert.equal(isConfirming(screen(' Sizes ✔   Submit\n Sizes:\n Small, Large\n ❯ 1. Submit\n answers\n 2. Cancel\n esc to cancel')), true, 'after several, in a narrow column');
  assert.deepEqual([isConfirming(screen(ASKING)), isConfirming(screen(' Trust this folder?\n ❯ No, exit\n enter to confirm · esc to cancel'))], [false, false]);
});

test('a request is a plain id', () => {
  const id = '93269c4d-9f15-4a47-ba94-08b76625ae33';
  assert.equal(parseAnswer(['Claudes.exe', '--answer=' + id]), id);
  assert.deepEqual(['--answer=../x', '--answer=', '--new-chat=' + id].map((a) => parseAnswer([a])), [null, null, null]);
  assert.equal(parseAnswer(undefined), null);
});

test('wired up: heard from the hook, refused if it is out of date, and Claudes stays where it is', () => {
  const read = (f) => require('node:fs').readFileSync(require('node:path').join(__dirname, '..', f), 'utf8').replaceAll('\r\n', '\n');
  const main = read('main.js'), renderer = read('renderer.js'), handler = main.slice(main.indexOf("app.on('second-instance'")).slice(0, 2600);
  assert.match(main, /if \(!event\.__claudesBackground\) keepQuestion\(event\);/);
  assert.match(main, /if \(!now \|\| now\.id !== asked\.question\) why = 'changed';\n\s*else if \(keysFor\(now\.questions, asked\.answers\)\)/);
  assert.match(handler, /parseAnswer\(argv\);\n\s*if \(answerId\) \{ answerQuestion\(answerId\); return; \}/);
  assert.ok(handler.indexOf('answerQuestion(') < handler.indexOf('revealWindow(mainWindow)'));
  assert.match(read('preload.js'), /onAnswer: [^\n]*'chat:answer'[\s\S]*answerDone: [^\n]*'chat:answer-done'/);
  assert.match(read('index.html'), /lib\/chat-questions\.js/);
  assert.match(renderer, /onAnswer\(answerChat\)/);
});

const vm = require('node:vm');
/** answerChat from the renderer, with a chat that shows each page in turn as keys arrive. */
async function give(pages, answers, { col = {}, questions = both, then = () => {}, asked = () => true } = {}) {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'renderer.js'), 'utf8').replaceAll('\r\n', '\n'), from = source.indexOf('async function answerChat(');
  const typed = [], done = [];
  let clock = 0;
  const terminal = { rows: 20, buffer: { active: { baseY: 0, getLine: (i) => ({ translateToString: () => (pages[Math.min(typed.length, pages.length - 1)].split('\n')[i] || '') }) } } };
  const chat = col === null ? null : { sessionId: 'chat-1', terminal, element: { querySelector: () => null }, ...col };
  const world = { window: { OpenChat: { findChatColumn: () => chat ? 7 : null }, ChatQuestions: require('../lib/chat-questions'), electronAPI: { answerDone: (r) => done.push(r), stillAsking: async (c, q) => c === 'chat-1' && q === 'q-1' && asked(typed) } },
    allColumns: new Map([[7, chat]]), wsSend: (m) => { typed.push(m.data); then(chat, typed); }, Date: { now: () => clock }, setTimeout: (go, ms) => { clock += ms; queueMicrotask(go); }, Promise };
  await vm.runInNewContext(source.slice(from, source.indexOf('\n}', from) + 2) + '; answerChat(' + JSON.stringify({ id: 'r', chat: 'chat-1', question: 'q-1', questions, answers }) + ')', world);
  return [typed, done.map((d) => d.none ? 'none' : d.why)];
}
const SIZES = (a, b) => ` Which sizes?\n ❯ 1. [${a}] Small\n   2. [${b}] Medium\n   3. [ ] Large\n   4. [ ] Type something else\n space to toggle · esc to cancel`, CONFIRM = ' ❯ 1. Submit answers\n 2. Cancel\n esc to cancel', GONE = '● Answered\n❯';

test('each key is pressed only while its question is there', async () => {
  const answers = [{ picks: [1] }, { picks: [0, 1] }];
  assert.deepEqual(await give([ASKING, SIZES(' ', ' '), SIZES('✔', ' '), SIZES('✔', '✔'), CONFIRM, GONE], answers), [['2', '1', '2', RIGHT, '\r'], [null]]);
  assert.deepEqual(await give([GONE], answers), [[], ['changed']], 'answered in the chat already');
  assert.deepEqual(await give([ASKING, ' Run this command?\n ❯ 1. Yes\n 2. No\n esc to cancel'], answers), [['2'], ['part']], 'a permission prompt came up, and is left alone');
  assert.deepEqual(await give([ASKING, GONE], [{ picks: [0] }], { questions: one, col: { answering: true } }), [[], ['changed']], 'one answer at a time');
  assert.deepEqual(await give([ASKING], answers, { col: null }), [[], ['none']], 'not in this window');
});

test('its own words go only to the question they were for', async () => {
  const words = [{ words: 'Dark purple' }], typedIn = ' Which colour?\n   1. Red\n   2. Green\n   3. Blue\n ❯ 4. Dark purple\n enter to submit · esc to cancel', empty = ASKING, on = { questions: one };
  assert.equal(isTyped(screen(typedIn), one[0], 'Dark purple'), true);
  assert.equal(isTyped(screen(empty), one[0], 'Dark purple'), false);
  assert.equal(isTyped(screen(typedIn), one[0], 'Dark'), false, 'more than was sent is somebody else typing');
  assert.equal(isTyped(screen(typedIn.replace('Dark purple', 'Dark purple or green')), one[0], 'Dark purple'), false);
  for (const more of ['Dark purple enter to submit later', 'Dark purple|', 'Dark purple enter to submit · later']) assert.equal(isTyped(screen(typedIn.replace('Dark purple', more)), one[0], 'Dark purple'), false, more);
  const boxed = (page) => page.split('\n').map((l) => `| ${l.padEnd(90)} |`).join('\n');
  assert.equal(isAsking(screen(boxed(empty)), one[0]), true, 'in a box drawn with plain lines');
  assert.equal(isTyped(screen(boxed(typedIn)), one[0], 'Dark purple'), true);
  assert.equal(isTyped(screen(boxed(typedIn.replace('Dark purple', 'Dark purple|'))), one[0], 'Dark purple'), false, 'the one that was typed still counts');
  // Without a box every one of them was typed, or is in the question, wherever the row happens to wrap.
  assert.equal(isTyped(screen(typedIn.replace('Dark purple', 'Dark\n      |purple|')), one[0], 'Dark purple'), false, 'typed ones are never lost');
  assert.equal(isTyped(screen(typedIn.replace('Dark purple', 'cat a\n      | grep b |\n      wc')), one[0], 'cat a | grep b | wc'), true, 'nor refused for wrapping');
  assert.equal(isAsking(screen(empty.replace(one[0].question, 'Which plan?\n| Plan | Cost |\n| A | 5 |')), { ...one[0], question: 'Which plan?\n| Plan | Cost |\n| A | 5 |' }), true, 'a table in the question');
  assert.equal(isTyped(screen(typedIn.replace('Dark purple', 'Dark\n      purple').replace('esc to', 'esc\n to')), one[0], 'Dark purple'), true, 'in a narrow column');
  assert.deepEqual(await give([ASKING, empty, typedIn, GONE], words, on), [['4', 'Dark purple', '\r'], [null]]);
  const moved = (n) => ({ ...on, then: (chat, typed) => { if (typed.length === n) chat.program = 2; } });
  assert.deepEqual(await give([ASKING, empty, typedIn, GONE], words, moved(1)), [['4'], ['part']], 'the column was put on another chat, which has nothing typed into it');
  assert.deepEqual(await give([ASKING, empty, typedIn, GONE], words, moved(2)), [['4', 'Dark purple'], ['part']]);
  assert.deepEqual(await give([ASKING, empty, empty], words, on), [['4', 'Dark purple'], ['part']], 'no Enter unless the words are there');
  assert.deepEqual(await give([ASKING, ' Run this command?\n ❯ 1. Yes\n 2. No\n esc to cancel'], words, on), [['4'], ['part']]);
});

test('another question with the same words is not the one that was answered', async () => {
  assert.deepEqual(await give([ASKING, GONE], [{ picks: [0] }], { questions: one, asked: () => false }), [[], ['changed']]);
  assert.deepEqual(await give([ASKING, SIZES(' ', ' ')], [{ picks: [0] }, { picks: [0] }], { asked: (typed) => !typed.length }), [['1'], ['part']]);
});

test('what was ticked already is taken into account, and only what was asked for is confirmed', async () => {
  const pick = (...picks) => [{ picks }], on = { questions: many };
  assert.deepEqual([stillToTick(screen(SIZES('✔', ' ')), many[0], [1]), stillToTick(screen(SIZES('✔', '✔')), many[0], [0, 1]), stillToTick(screen(ASKING), many[0], [1])], [[0, 1], [], null]);
  assert.equal(stillToTick(screen(' Which sizes?\n   1. [ ] Small\n   2. [ ] Medium\n   3. [ ] Large\n ❯ 4. [✔] Huge\n esc to cancel'), many[0], [1]), null, 'and words of its own');
  assert.deepEqual(await give([SIZES('✔', ' '), SIZES(' ', ' '), SIZES(' ', '✔'), CONFIRM, GONE], pick(1), on), [['1', '2', RIGHT, '\r'], [null]]);
  assert.deepEqual(await give([SIZES('✔', ' '), CONFIRM, GONE], pick(0), on), [[RIGHT, '\r'], [null]], 'not pressed twice, which would take it off');
  assert.deepEqual(await give([SIZES(' ', ' '), SIZES('✔', ' ')], pick(1), on), [['2'], ['part']], 'the wrong one came on, so nothing is confirmed');
});

test('a chat that has been killed is not asking any more', () => {
  const { withoutChat } = require('../lib/chat-questions');
  const store = { version: 1, chats: { a: { id: 1 }, b: { id: 2 } } };
  assert.deepEqual(withoutChat(store, 'a'), { version: 1, chats: { b: { id: 2 } } });
  assert.deepEqual([withoutChat(store, 'c'), withoutChat(null, 'a'), withoutChat(store, 'toString'), withoutChat(store, null)], [null, null, null, null]);
});

test('questions: nobody is asking at the start or the end, or in a chat that is over', () => {
  const read = (f) => require('fs').readFileSync(require('path').join(__dirname, '..', f), 'utf8').replaceAll('\r\n', '\n');
  const main = read('main.js'), page = read('renderer.js');
  assert.match(main, /reconcileInterruptedHeadlessRuns\(\);\n\s+noQuestions\(\);/);
  assert.match(main, /'will-quit'[^\n]*noQuestions\(\)/);
  assert.match(page, /function removeColumn\(id\) \{[\s\S]{0,1400}chatOver\(col\);/);
  assert.match(page, /msg\.type === 'exit'[\s\S]{0,160}chatOver\(col2\);/);
});

test('an answer is only asked of windows with chats, and one that closes on the way ends it at once', async () => {
  const main = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8').replaceAll('\r\n', '\n');
  const from = main.indexOf('async function answerQuestion('), EventEmitter = require('events');
  const give = async (act) => {
    const wrote = {}, ipcMain = new EventEmitter(), now = { id: 'q', questions: [] }, over = [];
    const win = () => Object.assign(new EventEmitter(), { isDestroyed: () => false, webContents: { send: () => {} } });
    const mainWindow = win(), popout = win();
    const world = { answersGiven: new Set(), fs: { statSync: () => ({ size: 9 }), readFileSync: () => JSON.stringify({ chat: 'c', question: 'q', answers: [] }), unlinkSync: () => {}, writeFileSync: (f, t) => { wrote.done = JSON.parse(t); } }, path: require('path'), REQUESTS_DIR: 'r', questionsStore: { chats: { c: now } }, keysFor: () => [], mainWindow, popoutWindows: new Map([['p', popout]]), ipcMain, questionOver: (c) => over.push(c), setTimeout, clearTimeout, console };
    require('vm').runInNewContext(main.slice(from, main.indexOf('\n}', from) + 2) + '; this.done = answerQuestion("x")', world);
    act({ ipcMain, mainWindow, popout });
    await world.done;
    return [wrote.done, over, popout.listenerCount('closed') + ipcMain.listenerCount('chat:answer-done')];
  };
  const none = (w) => w.ipcMain.emit('chat:answer-done', {}, { id: 'x', none: true });
  assert.deepEqual(await give((w) => { none(w); none(w); }), [{ ok: false, why: 'closed' }, ['c'], 0]);
  assert.deepEqual(await give((w) => { none(w); w.popout.emit('closed'); }), [{ ok: false, why: 'part' }, [], 0]);
  assert.deepEqual(await give((w) => w.ipcMain.emit('chat:answer-done', {}, { id: 'x' })), [{ ok: true }, ['c'], 0]);
});

test("what a description says is never taken for an option", () => {
  const steps = questionFrom(asks([{ question: 'Which steps?', header: 'Steps', multiSelect: true, options: [{ label: 'Build', description: 'Required for step 2. Test runs after this.' }, { label: 'Test' }] }])).questions[0];
  const at = (a, b, wrapped) => screen(` Which steps?\n ❯ 1. [${a}] Build\n          Required for step${wrapped ? '\n          ' : ' '}2. Test runs after this.\n   2. [${b}] Test\n   3. [ ] Type something else\n space to toggle · esc to cancel`);
  for (const wrapped of [false, true]) assert.deepEqual([stillToTick(at('✔', '✔', wrapped), steps, [0]), stillToTick(at('✔', ' ', wrapped), steps, [0]), stillToTick(at(' ', '✔', wrapped), steps, [0])], [[1], [], [0, 1]]);
});
