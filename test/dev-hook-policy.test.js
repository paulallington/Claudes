const test = require('node:test');
const assert = require('node:assert/strict');
const { devHookPolicy, repointClaudesHooks, connectClaudesHooks, removeClaudesHooks } = require('../lib/dev-hook-policy');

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
const opts = {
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

const cmd = (command) => ({ type: 'command', command });
const EVENTS = ['PreToolUse', 'Stop', 'SessionStart'];
const conn = { sentinel: SENTINEL, removedEvents: ['PostToolUse', 'PreCompact'], events: EVENTS };

test("somebody's own command beside ours in one group is never rewritten or removed", () => {
  const make = () => ({ hooks: {
    Stop: [{ hooks: [cmd(OLD), cmd('my-own-notify.sh')] }],
    PreCompact: [{ matcher: 'manual', hooks: [cmd('save-notes.sh'), cmd(OLD)] }],
    SessionEnd: [{ matcher: SENTINEL, hooks: [cmd('curl http://127.0.0.1:53457/hook'), cmd('bye.sh')] }]
  } });
  const synced = make();
  assert.deepEqual(repointClaudesHooks(synced, NEW, conn), { changed: 2, migrated: 1, removedLegacy: 1 });
  assert.deepEqual(synced.hooks, {
    Stop: [{ hooks: [cmd(NEW), cmd('my-own-notify.sh')] }],
    PreCompact: [{ matcher: 'manual', hooks: [cmd('save-notes.sh')] }],
    SessionEnd: [{ hooks: [cmd(NEW), cmd('bye.sh')] }]
  });
  const gone = make();
  assert.equal(removeClaudesHooks(gone, ['Stop', 'PreCompact', 'SessionEnd'], SENTINEL), 3);
  assert.deepEqual(gone.hooks, { Stop: [{ hooks: [cmd('my-own-notify.sh')] }], PreCompact: [{ matcher: 'manual', hooks: [cmd('save-notes.sh')] }], SessionEnd: [{ hooks: [cmd('bye.sh')] }] });
});

test('a group or event of their own that is empty or odd is left as it was', () => {
  const data = { hooks: { Stop: [{ hooks: [] }, null, { matcher: 'x' }], Notification: 'odd', PostToolUse: [] } };
  const before = JSON.stringify(data);
  repointClaudesHooks(data, NEW, conn);
  removeClaudesHooks(data, ['Stop', 'Notification', 'PostToolUse'], SENTINEL);
  assert.equal(JSON.stringify(data), before);
});

test('Connect puts our command once in each event, without a matcher, and twice changes nothing', () => {
  const data = { hooks: { Stop: [{ matcher: SENTINEL, hooks: [cmd(OLD)] }], PreToolUse: [{ matcher: 'Bash', hooks: [cmd(USER)] }], PreCompact: [{ matcher: SENTINEL, hooks: [cmd(OLD)] }] } };
  assert.deepEqual(connectClaudesHooks(data, NEW, conn), { added: 2, migrated: 1, removed: 1 });
  assert.deepEqual(data.hooks, {
    Stop: [{ hooks: [cmd(NEW)] }],
    PreToolUse: [{ matcher: 'Bash', hooks: [cmd(USER)] }, { hooks: [cmd(NEW)] }],
    SessionStart: [{ hooks: [cmd(NEW)] }]
  });
  assert.deepEqual(connectClaudesHooks(data, NEW, conn), { added: 0, migrated: 0, removed: 0 });
  assert.deepEqual(Object.keys(connectClaudesHooks({}, NEW, conn)), ['added', 'migrated', 'removed'], 'and with no settings at all');
});

test('main.js: PreCompact is never subscribed to, and the other profiles get what start-up changes', () => {
  // After a compaction Claude Code prints the whole command of a PreCompact hook in the chat, access token and all.
  const main = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8');
  const list = (name) => main.match(new RegExp('const ' + name + ' = \\[([^\\]]*)\\]'))[1];
  assert.doesNotMatch(list('HOOK_EVENTS'), /PreCompact/);
  assert.match(list('REMOVED_HOOK_EVENTS'), /PostToolUse[\s\S]*PreCompact/);
  const sync = main.slice(main.indexOf('function syncHookPortInSettings('), main.indexOf('let _installedHooksRestored'));
  assert.match(sync, /writeFileSync\(file[\s\S]*mirrorToProfiles\('settings\.json'\)/);
  assert.doesNotMatch(main, /matcher\s*[:=]\s*CLAUDES_HOOK_SENTINEL/);
});

test("a subagent finishing, or a session outside Claudes, never says a column's turn is over", () => {
  const page = require('fs').readFileSync(require('path').join(__dirname, '..', 'renderer.js'), 'utf8');
  assert.doesNotMatch(page, /evtName === 'Stop' \|\| evtName === 'SubagentStop'/);
  assert.match(page, /var notifType = notifIsOurs \?/);
  assert.equal(page.match(/evtName === 'Notification' && voiceOwnsReply/g).length, 2);
});
