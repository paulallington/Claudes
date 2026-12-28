const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { pickCommands, isTrusted, listCommands } = require('../lib/claude-commands');
const { matchCommands, menuFor } = require('../lib/text-composer');

const ALL = [
  { name: 'commit', description: 'Smart\n Git Commit (user)', argumentHint: '', source: 'user', descriptionEnding: ' (user)' },
  { name: 'compact', description: 'Free up context', argumentHint: '<instructions>', builtin: true },
  { name: 'verify', description: 'Long words for Claude', menuDescription: 'Try your change', argumentHint: '', builtin: true },
  { name: 'model', description: 'Set the model', argumentHint: '<model>', builtin: true },
  { name: 'clear', description: 'Start again', builtin: true },
  { name: 'doctor', description: 'x', menuDescription: 'Health-check', builtin: true },
  { name: 'commit', description: 'twice' }, { name: 'bad name' }, { name: 'a/b' }, null,
];
const PICKED = [
  { name: 'commit', description: 'Smart Git Commit', hint: '', project: false },
  { name: 'compact', description: 'Free up context', hint: '<instructions>', project: false },
  { name: 'verify', description: 'Try your change', hint: '', project: false },
];

test('skills and commands that just run are offered, and built-ins that need the terminal are not', () => {
  assert.deepStrictEqual(pickCommands(ALL), PICKED);
  assert.deepStrictEqual(pickCommands(undefined), []);
  assert.strictEqual(pickCommands([{ name: 'release', description: 'Ship it (project)', descriptionEnding: ' (project)', source: 'project' }])[0].project, true);
});

function claude(answer) {
  const child = new EventEmitter();
  child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
  child.stderr = new EventEmitter();
  child.stdin = Object.assign(new EventEmitter(), { write: (line) => setImmediate(() => answer(child, JSON.parse(line))) });
  return child;
}

test('the list comes from hello, in however many pieces, and Claude is always stopped after', async () => {
  let stopped = 0;
  const ask = (answer, more) => listCommands({ start: () => claude(answer), stop: () => stopped++, ...more });
  const whole = (hello) => '{"type":"system"}\n' + JSON.stringify({ type: 'control_response', response: { request_id: hello.request_id, response: { commands: ALL } } }) + '\n';
  assert.deepStrictEqual(await ask((c, hello) => { assert.strictEqual(hello.request.subtype, 'initialize'); const t = whole(hello); c.stdout.emit('data', t.slice(0, 90)); c.stdout.emit('data', t.slice(90)); }), PICKED);
  assert.strictEqual(await ask((c) => c.emit('close', 1)), null);
  assert.strictEqual(await ask(() => {}, { timeoutMs: 5 }), null);
  assert.strictEqual(stopped, 3);
  assert.strictEqual(await listCommands({ start: () => { throw new Error('ENOENT'); }, stop() {} }), null);
});

test("a folder's own settings are read only if it, or one it's in, is trusted", async () => {
  const config = { projects: { 'D:/Work/App': { hasTrustDialogAccepted: true }, 'D:/Work/Other': { hasTrustDialogAccepted: false }, 'D:/Work/Odd': null } };
  for (const f of ['D:\\Work\\App', 'd:\\work\\app\\', 'D:\\Work\\App\\src\\deep']) assert.strictEqual(isTrusted(f, config, 'win32'), true, f);
  for (const f of ['D:\\Work', 'D:\\Work\\Application', 'D:\\Work\\App\\..\\Other', 'D:\\Work\\Odd', 'E:\\Work\\App']) assert.strictEqual(isTrusted(f, config, 'win32'), false, f);
  assert.strictEqual(isTrusted('/work/App', { projects: { '/work/app': { hasTrustDialogAccepted: true } } }, 'linux'), false);
  for (const c of [null, {}, { projects: [] }]) assert.strictEqual(isTrusted('D:\\Work\\App', c, 'win32'), false);
  const asked = async (trusted) => { let args; await listCommands({ trusted, start: (a) => { args = a; throw new Error('enough'); }, stop() {} }); return args.join(' ').includes('--setting-sources user'); };
  assert.deepStrictEqual([await asked(true), await asked(false), await asked(undefined)], [false, true, true]);
});

test('typing finds a name by how it starts first, then by one of its parts, then anywhere', () => {
  const list = ['codex:review', 'full-codex-review', 'review', 'preview', 'commit'].map((name) => ({ name }));
  const found = (typed) => matchCommands(list, typed).map((c) => c.name);
  assert.deepStrictEqual(found('review'), ['review', 'codex:review', 'full-codex-review', 'preview']);
  assert.deepStrictEqual(found('CODEX'), ['codex:review', 'full-codex-review']);
  assert.strictEqual(found('').length, 5);
  assert.deepStrictEqual(found('nothing'), []);
});

test("a project's own commands come first, however well another matches", () => {
  const list = [{ name: 'release-gate' }, { name: 'rel' }, { name: 'pre-release', project: true }, { name: 'release', project: true }];
  assert.deepStrictEqual(matchCommands(list, 'rel').map((c) => c.name), ['release', 'pre-release', 'rel', 'release-gate']);
});

test('the list follows a command into its choices, and stops at anything else', () => {
  const efforts = [{ name: 'low' }, { name: 'high' }];
  const models = [{ name: 'gpt-6.3-astra', choices: efforts }];
  const list = [{ name: 'model', choices: models }, { name: 'review' }];
  assert.deepStrictEqual(menuFor('/', list), { before: '/', typed: '', from: list });
  assert.deepStrictEqual(menuFor('/model gpt', list), { before: '/model ', typed: 'gpt', from: models });
  assert.deepStrictEqual(menuFor('/model gpt-6.3-astra hi', list), { before: '/model gpt-6.3-astra ', typed: 'hi', from: efforts });
  for (const text of ['', 'hi', '/review this', '/model nope ', '/model gpt-6.3-astra high now', '/model\ngpt', 'see /model']) assert.strictEqual(menuFor(text, list), null, text);
});
