const test = require('node:test');
const assert = require('node:assert/strict');
const { questionFrom, nextQuestions, parseAnswer, keysFor, isAsking, isConfirming } = require('../lib/chat-questions');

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
  assert.deepEqual(keysFor(many, [{ picks: [2, 0] }]), [['1', '3', RIGHT], ['\r']]);
  assert.deepEqual(keysFor(both, [{ picks: [0] }, { picks: [1] }]), [['1'], ['2', RIGHT], ['\r']]);
  assert.deepEqual(keysFor(one, [{ words: 'a\x1b[Ab\u202e\x03' }]), [['4', 'a[Ab', '\r']], 'nothing that is another key');
  for (const no of [null, [], [{}], [{ picks: [3] }], [{ picks: [-1] }], [{ picks: ['1'] }], [{ picks: [0, 1] }], [{ picks: [0], words: 'and' }], [{ words: 'x'.repeat(1001) }], [{ words: '\x1b' }], [{ picks: [0] }, { picks: [0] }]]) assert.equal(keysFor(one, no), null, JSON.stringify(no));
  assert.equal(keysFor(many, [{ words: 'Huge' }]), null, 'own words with several ticks is for the chat itself');
  assert.equal(keysFor(many, [{ picks: [1, 1] }]), null);
});

const screen = (text) => { const lines = text.split('\n'); return { rows: lines.length, buffer: { active: { baseY: 0, getLine: (i) => ({ translateToString: () => lines[i] }) } } }; };
const ASKING = ' Ask  Colour\n Which colour?\n ❯ 1. Red\n      Choose Red\n   2. Green\n      Choose Green\n   3. Blue\n   4. Type something else\n ↑/↓ to navigate · enter to select · esc to cancel';

test('only while that very question is on the screen', () => {
  assert.equal(isAsking(screen(ASKING), one[0]), true);
  assert.equal(isAsking(screen(' Which sizes?\n ❯ 1. [✔] Small\n 2. [ ] Medium\n 3. [ ] Large\n space to toggle · esc to cancel'), many[0]), true);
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
async function give(pages, answers, { col = {}, questions = both } = {}) {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'renderer.js'), 'utf8').replaceAll('\r\n', '\n'), from = source.indexOf('async function answerChat(');
  const typed = [], done = [];
  let clock = 0;
  const terminal = { rows: 20, buffer: { active: { baseY: 0, getLine: (i) => ({ translateToString: () => (pages[Math.min(typed.length, pages.length - 1)].split('\n')[i] || '') }) } } };
  const chat = col === null ? null : { sessionId: 'chat-1', terminal, element: { querySelector: () => null }, ...col };
  const world = { window: { OpenChat: { findChatColumn: () => chat ? 7 : null }, ChatQuestions: require('../lib/chat-questions'), electronAPI: { answerDone: (r) => done.push(r) } },
    allColumns: new Map([[7, chat]]), wsSend: (m) => typed.push(m.data), Date: { now: () => clock }, setTimeout: (go, ms) => { clock += ms; queueMicrotask(go); }, Promise };
  await vm.runInNewContext(source.slice(from, source.indexOf('\n}', from) + 2) + '; answerChat(' + JSON.stringify({ id: 'r', chat: 'chat-1', questions, answers }) + ')', world);
  return [typed, done.map((d) => d.none ? 'none' : d.why)];
}
const SIZES = (a, b) => ` Which sizes?\n ❯ 1. [${a}] Small\n 2. [${b}] Medium\n 3. [ ] Large\n space to toggle · esc to cancel`, CONFIRM = ' ❯ 1. Submit answers\n 2. Cancel\n esc to cancel', GONE = '● Answered\n❯';

test('each key is pressed only while its question is there', async () => {
  const answers = [{ picks: [1] }, { picks: [0, 1] }];
  assert.deepEqual(await give([ASKING, SIZES(' ', ' '), SIZES('✔', ' '), SIZES('✔', '✔'), CONFIRM, GONE], answers), [['2', '1', '2', RIGHT, '\r'], [null]]);
  assert.deepEqual(await give([GONE], answers), [[], ['changed']], 'answered in the chat already');
  assert.deepEqual(await give([ASKING, ' Run this command?\n ❯ 1. Yes\n 2. No\n esc to cancel'], answers), [['2'], ['part']], 'a permission prompt came up, and is left alone');
  assert.deepEqual(await give([ASKING, GONE], [{ picks: [0] }], { questions: one, col: { answering: true } }), [[], ['changed']], 'one answer at a time');
  assert.deepEqual(await give([ASKING], answers, { col: null }), [[], ['none']], 'not in this window');
});
