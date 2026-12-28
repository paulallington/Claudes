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
// The ones it's worth naming here; the rest that Claude leaves out follow them.
const PICKED = [
  { name: 'commit', description: 'Smart Git Commit', hint: '', project: false, terminal: false },
  { name: 'compact', description: 'Free up context', hint: '<instructions>', project: false, terminal: false },
  { name: 'verify', description: 'Try your change', hint: '', project: false, terminal: false },
  { name: 'model', description: 'Set the model', hint: '<model>', project: false, terminal: true },
  { name: 'clear', description: 'Start again', hint: '', project: false, terminal: false },
  { name: 'doctor', description: 'Health-check', hint: '', project: false, terminal: true },
];

test('every command is offered, with the ones that need the terminal marked', () => {
  const all = pickCommands([...ALL, { name: '__remote-workflow', builtin: true }, { name: 'heapdump', builtin: true }, { name: 'help', description: 'My own help', source: 'user' }]);
  assert.deepStrictEqual(all.slice(0, 6), PICKED);
  assert.deepStrictEqual(all[6], { name: 'help', description: 'My own help', hint: '', project: false, terminal: false });
  assert.ok(all.slice(7).every((c) => c.terminal && c.description && !c.project));
  assert.ok(all.some((c) => c.name === 'permissions'));
  assert.strictEqual(new Set(all.map((c) => c.name)).size, all.length);
  assert.ok(!all.some((c) => /^_|heapdump/.test(c.name)));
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
  assert.deepStrictEqual(await ask((c, hello) => { assert.strictEqual(hello.request.subtype, 'initialize'); const t = whole(hello); c.stdout.emit('data', t.slice(0, 90)); c.stdout.emit('data', t.slice(90)); }).then((l) => l.slice(0, 6)), PICKED);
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

test("a project's own commands come first, but not ahead of a closer match", () => {
  const list = [{ name: 'release-gate' }, { name: 'rel' }, { name: 'pre-release', project: true }, { name: 'release', project: true }];
  assert.deepStrictEqual(matchCommands(list, 'rel').map((c) => c.name), ['rel', 'release', 'release-gate', 'pre-release']);
  assert.deepStrictEqual(matchCommands(list, '').map((c) => c.name), ['pre-release', 'release', 'release-gate', 'rel']);
});

test('the list follows a command into its choices, and stops at anything else', () => {
  const efforts = [{ name: 'low' }, { name: 'high' }];
  const models = [{ name: 'gpt-6.3-astra', choices: efforts }];
  const list = [{ name: 'model', choices: models, none: 'none' }, { name: 'review' }];
  assert.deepStrictEqual(menuFor('/', list), { before: '/', typed: '', from: list });
  assert.deepStrictEqual(menuFor('/model gpt', list), { before: '/model ', typed: 'gpt', from: models, none: 'none' });
  assert.deepStrictEqual(menuFor('/model gpt-6.3-astra hi', list), { before: '/model gpt-6.3-astra ', typed: 'hi', from: efforts, none: undefined });
  for (const text of ['', 'hi', '/review this', '/model\ngpt', '/model gpt\nand', 'see /model']) assert.strictEqual(menuFor(text, list), null, text);
});

test('chats are found by any word of their title, and commands for the terminal come last', () => {
  const chats = [{ name: 'id-1', label: 'Fix the invoice total' }, { name: 'id-2', label: 'Invoice page' }];
  assert.deepStrictEqual(matchCommands(chats, 'inv').map((c) => c.name), ['id-2', 'id-1']);
  assert.deepStrictEqual(matchCommands(chats, 'the invoice').map((c) => c.name), ['id-1']);
  assert.deepStrictEqual(matchCommands([{ name: 're', terminal: true }, { name: 'pre' }, { name: 'more', project: true }], 're').map((c) => c.name), ['re', 'more', 'pre']);
  assert.deepStrictEqual(matchCommands([{ name: 're', terminal: true }, { name: 'pre' }, { name: 'more', project: true }], '').map((c) => c.name), ['more', 'pre', 're']);
});
