const test = require('node:test');
const assert = require('node:assert/strict');
const { devHookPolicy, repointClaudesHooks } = require('../lib/dev-hook-policy');

test('devHookPolicy: packaged is unchanged', () => {
  assert.deepEqual(devHookPolicy({ isPackaged: true, env: {} }),
    { syncOnListen: true, allowWrite: true, restoreOnQuit: false });
  assert.deepEqual(devHookPolicy({ isPackaged: true, env: { CLAUDES_DEV_HOOKS: '1' } }),
    { syncOnListen: true, allowWrite: true, restoreOnQuit: false });
});

test('devHookPolicy: unpackaged opted in with exactly "1"', () => {
  assert.deepEqual(devHookPolicy({ isPackaged: false, env: { CLAUDES_DEV_HOOKS: '1' } }),
    { syncOnListen: true, allowWrite: true, restoreOnQuit: true });
});

test('devHookPolicy: unpackaged not opted in', () => {
  const off = { syncOnListen: false, allowWrite: false, restoreOnQuit: false };
  assert.deepEqual(devHookPolicy({ isPackaged: false, env: { CLAUDES_DEV_HOOKS: 'true' } }), off);
  assert.deepEqual(devHookPolicy({ isPackaged: false, env: { CLAUDES_DEV_HOOKS: '0' } }), off);
  assert.deepEqual(devHookPolicy({ isPackaged: false, env: {} }), off);
  assert.deepEqual(devHookPolicy({ isPackaged: false }), off);
  assert.deepEqual(devHookPolicy(), off);
});

const SENTINEL = '__claudes_inspector__';
const isClaudesHookGroup = (g) => !!g && (g.matcher === SENTINEL ||
  (Array.isArray(g.hooks) && g.hooks.some((h) => /127\.0\.0\.1:\d+\/hook/.test(h.command || '') && /X-Auth-Token:/i.test(h.command || ''))));
const opts = {
  isClaudesHookGroup,
  removedEvents: ['PostToolUse'],
  sentinel: SENTINEL
};
const OLD = 'curl http://127.0.0.1:53457/hook -H "X-Auth-Token: dev"';
const NEW = 'curl http://127.0.0.1:53456/hook -H "X-Auth-Token: prod"';
const USER = 'echo mine';

test('repointClaudesHooks rewrites only Claudes-owned groups and counts them', () => {
  const data = { hooks: {
    Stop: [{ hooks: [{ type: 'command', command: OLD }] }, { hooks: [{ type: 'command', command: USER }] }],
    SessionEnd: [{ matcher: SENTINEL, hooks: [{ type: 'command', command: OLD }] }]
  } };
  const r = repointClaudesHooks(data, NEW, opts);
  assert.deepEqual(r, { changed: 2, migrated: 1, removedLegacy: 0 });
  assert.equal(data.hooks.Stop[0].hooks[0].command, NEW);
  assert.equal(data.hooks.Stop[1].hooks[0].command, USER);
  assert.equal(data.hooks.SessionEnd[0].hooks[0].command, NEW);
});

test('repointClaudesHooks removes Claudes groups from removed events, keeps user ones', () => {
  const data = { hooks: {
    PostToolUse: [{ hooks: [{ type: 'command', command: OLD }] }, { hooks: [{ type: 'command', command: USER }] }]
  } };
  const r = repointClaudesHooks(data, NEW, opts);
  assert.equal(r.removedLegacy, 1);
  assert.equal(data.hooks.PostToolUse.length, 1);
  assert.equal(data.hooks.PostToolUse[0].hooks[0].command, USER);
  const only = { hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: OLD }] }] } };
  repointClaudesHooks(only, NEW, opts);
  assert.equal('PostToolUse' in only.hooks, false);
});

test('repointClaudesHooks takes the sentinel matcher off every event, because Claude Code filters on it', () => {
  // Tried for real with Claude Code 2.1.358: SessionStart and SessionEnd never ran with it, and did without it.
  const user = { matcher: 'resume', hooks: [{ type: 'command', command: USER }] };
  const data = { hooks: {
    PreToolUse: [{ matcher: SENTINEL, hooks: [{ type: 'command', command: NEW }] }],
    SessionStart: [{ matcher: SENTINEL, hooks: [{ type: 'command', command: NEW }] }, user]
  } };
  const r = repointClaudesHooks(data, NEW, opts);
  assert.deepEqual(r, { changed: 0, migrated: 2, removedLegacy: 0 });
  assert.equal('matcher' in data.hooks.PreToolUse[0], false);
  assert.equal('matcher' in data.hooks.SessionStart[0], false);
  assert.equal(data.hooks.SessionStart[1].matcher, 'resume', "nobody else's is touched");
  assert.deepEqual(repointClaudesHooks(data, NEW, opts), { changed: 0, migrated: 0, removedLegacy: 0 }, 'once is enough');
});

test('repointClaudesHooks is a no-op when commands already match', () => {
  const data = { hooks: { Stop: [{ hooks: [{ type: 'command', command: NEW }] }] } };
  const before = JSON.stringify(data);
  assert.deepEqual(repointClaudesHooks(data, NEW, opts), { changed: 0, migrated: 0, removedLegacy: 0 });
  assert.equal(JSON.stringify(data), before);
});

test('hooksPointAtPort: true when a Claudes group targets that port', () => {
  const { hooksPointAtPort } = require('../lib/dev-hook-policy');
  const data = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'curl http://127.0.0.1:9001/hook' }] }] } };
  assert.equal(hooksPointAtPort(data, 9001, () => true), true);
  assert.equal(hooksPointAtPort(data, '9001', () => true), true);
});

test('hooksPointAtPort: port 9001 does not match a command targeting 19001', () => {
  const { hooksPointAtPort } = require('../lib/dev-hook-policy');
  const data = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'curl http://127.0.0.1:19001/hook' }] }] } };
  assert.equal(hooksPointAtPort(data, 9001, () => true), false);
});

test('hooksPointAtPort: tolerates non-object groups and non-string commands', () => {
  const { hooksPointAtPort } = require('../lib/dev-hook-policy');
  const bad = [null, 'x', 5, { hooks: [null, { command: 42 }, { type: 'command' }] }];
  assert.equal(hooksPointAtPort({ hooks: { Stop: bad } }, 9001, () => true), false);
  const good = bad.concat([{ hooks: [{ command: 'curl http://127.0.0.1:9001/hook' }] }]);
  assert.equal(hooksPointAtPort({ hooks: { Stop: good } }, 9001, () => true), true);
});

test('hooksPointAtPort: false for another port, non-Claudes hook, or bad data', () => {
  const { hooksPointAtPort } = require('../lib/dev-hook-policy');
  const data = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'curl http://127.0.0.1:9002/hook' }] }] } };
  assert.equal(hooksPointAtPort(data, 9001, () => true), false);
  assert.equal(hooksPointAtPort(data, 9002, () => false), false);
  assert.equal(hooksPointAtPort(data, 18002, () => true), false);
  assert.equal(hooksPointAtPort(null, 9001, () => true), false);
  assert.equal(hooksPointAtPort({}, 9001, () => true), false);
  assert.equal(hooksPointAtPort({ hooks: { Stop: 'x' } }, 9001, () => true), false);
  assert.equal(hooksPointAtPort(data, undefined, () => true), false);
});

test('Connect never writes the sentinel matcher', () => {
  const main = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8');
  assert.doesNotMatch(main, /\.matcher = CLAUDES_HOOK_SENTINEL/);
  assert.doesNotMatch(main, /TOOL_NAME_MATCHER_EVENTS/, 'and takes it off every event, not only the tool ones');
});
