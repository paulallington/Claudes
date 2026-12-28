const test = require('node:test');
const assert = require('node:assert/strict');
const { devHookPolicy, repointClaudesHooks, connectClaudesHooks, removeClaudesHooks, claudesCommands, portOf } = require('../lib/dev-hook-policy');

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
// The three forms Claudes has ever written, oldest first.
const FIRST = 'curl -s -X POST http://127.0.0.1:53457/hook -d @- -H "Content-Type: application/json"';
const OLD = FIRST + ' -H "X-Auth-Token: ' + 'a'.repeat(64) + '"';
const at = (port, token) => 'curl -s --max-time 2 -X POST http://127.0.0.1:' + port + '/hook -d @- -H "Content-Type: application/json" -H "X-Auth-Token: ' + token.repeat(64) + '" || exit 0';
const NEW = at(53456, 'b');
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

const cmd = (command) => ({ type: 'command', command });
const EVENTS = ['PreToolUse', 'Stop', 'SessionStart'];
const conn = { sentinel: SENTINEL, removedEvents: ['PostToolUse', 'PreCompact'], events: EVENTS };

test("somebody's own command beside ours in one group is never rewritten or removed", () => {
  const make = () => ({ hooks: {
    Stop: [{ hooks: [cmd(OLD), cmd('my-own-notify.sh')] }],
    PreCompact: [{ matcher: 'manual', hooks: [cmd('save-notes.sh'), cmd(OLD)] }],
    SessionEnd: [{ matcher: SENTINEL, hooks: [cmd(FIRST), cmd('bye.sh')] }]
  } });
  const synced = make();
  assert.deepEqual(repointClaudesHooks(synced, NEW, conn), { changed: 2, migrated: 1, removedLegacy: 1 });
  assert.deepEqual(repointClaudesHooks(synced, NEW, conn), { changed: 0, migrated: 0, removedLegacy: 0 }, 'once is enough');
  assert.deepEqual(synced.hooks, {
    Stop: [{ hooks: [cmd(NEW), cmd('my-own-notify.sh')] }],
    PreCompact: [{ matcher: 'manual', hooks: [cmd('save-notes.sh')] }],
    SessionEnd: [{ matcher: SENTINEL, hooks: [cmd('bye.sh')] }, { hooks: [cmd(NEW)] }] // theirs is as it was, and ours can run
  });
  const gone = make();
  assert.equal(removeClaudesHooks(gone, ['Stop', 'PreCompact', 'SessionEnd'], SENTINEL), 3);
  assert.deepEqual(gone.hooks, { Stop: [{ hooks: [cmd('my-own-notify.sh')] }], PreCompact: [{ matcher: 'manual', hooks: [cmd('save-notes.sh')] }], SessionEnd: [{ matcher: SENTINEL, hooks: [cmd('bye.sh')] }] });
});

test('only the forms Claudes has written are ours, whatever port or token another service has', () => {
  const theirs = ['curl http://127.0.0.1:9000/hook?channel=work -H "X-Auth-Token: mine"', 'curl http://127.0.0.1:9000/hooks/notify -H "X-Auth-Token: mine"', FIRST, NEW + ' ; my-own.sh', NEW.replace('/hook ', '/hook?x=1 '),
    'curl -s -X POST http://127.0.0.1:9000/hook -d @- -H "X-Auth-Token: mine"', OLD.replace('a'.repeat(64), 'mine')];
  theirs.forEach((c) => {
    const data = { hooks: { Stop: [{ hooks: [cmd(c)] }], PreCompact: [{ hooks: [cmd(c)] }] } }, before = JSON.stringify(data);
    repointClaudesHooks(data, at(1, 'c'), conn);
    removeClaudesHooks(data, ['Stop', 'PreCompact'], SENTINEL);
    assert.equal(JSON.stringify(data), before, c);
    assert.deepEqual(claudesCommands(data, SENTINEL), []);
  });
  assert.deepEqual([OLD, NEW, FIRST].map(portOf), [53457, 53456, 53457]);
  const main = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8');
  const code = main.slice(main.indexOf('function buildHookCommand('), main.indexOf('function readClaudeSettings('));
  const built = require('vm').runInNewContext(code + "\nbuildHookCommand(4321, 'd'.repeat(64));", {});
  assert.equal(portOf(built), 4321, 'what main.js writes is known as ours');
});

test('Connect changes nothing when the settings are in a shape it does not know', () => {
  for (const data of [{ hooks: { Stop: { hooks: [cmd(USER)] } } }, { hooks: [1] }, { hooks: 'x' }, { hooks: false }, { hooks: 0 }, { hooks: '' }, [], null]) {
    const before = JSON.stringify(data);
    assert.throws(() => connectClaudesHooks(data, NEW, conn), /form Claudes/);
    assert.equal(JSON.stringify(data), before);
  }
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
  assert.match(main, /const port = hookServerPort \|\| hookServerListenPort;/, 'Connect uses the port we really have');
  assert.doesNotMatch(main, /matcher\s*[:=]\s*CLAUDES_HOOK_SENTINEL/);
});

test("a subagent finishing, or a session outside Claudes, never says a column's turn is over", () => {
  const page = require('fs').readFileSync(require('path').join(__dirname, '..', 'renderer.js'), 'utf8');
  assert.doesNotMatch(page, /evtName === 'Stop' \|\| evtName === 'SubagentStop'/);
  assert.match(page, /var notifType = sidMatchesColumn \?/);
  assert.equal(page.match(/evtName === 'Notification' && sidMatchesColumn/g).length, 2);
});

test('an alert from another terminal in the folder never marks a column as hearing from its own hooks', () => {
  const page = require('fs').readFileSync(require('path').join(__dirname, '..', 'renderer.js'), 'utf8');
  assert.match(page, /if \(col && \(evtName !== 'Notification' \|\| sidMatchesColumn\)\) \{ col\.lastHookAt = Date\.now\(\); col\.hookEverSeen = true; \}/);
});
