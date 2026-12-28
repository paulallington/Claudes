const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHeadlessCheck } = require('../lib/outside-headless');
const { tagBackgroundEvent, shouldDropBackgroundEvent } = require('../lib/voice-background');

function setUp(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'headless-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const roots = [path.join(home, 'one'), path.join(home, 'two')];
  roots.forEach((r) => fs.mkdirSync(path.join(r, 'sessions'), { recursive: true }));
  let reads = 0;
  // 1 and 2 are programs that are running (this test, and whatever started it). 9 isn't.
  const pids = { 1: process.pid, 2: process.ppid, 9: 2 ** 31 - 9 };
  const file = (root, pid) => path.join(roots[root], 'sessions', pids[pid] + '.json');
  return {
    file,
    put: (root, pid, sessionId, entrypoint) => fs.writeFileSync(file(root, pid), JSON.stringify({ pid, sessionId, entrypoint })),
    reads: () => reads,
    check: createHeadlessCheck(() => { reads++; return roots.concat(path.join(home, 'gone')); }),
  };
}

test('a session a program started is headless, in any profile, and one in a terminal is not', (t) => {
  const pc = setUp(t);
  pc.put(0, 1, 'typed', 'cli');
  pc.put(0, 2, 'print', 'sdk-cli');
  pc.put(1, 1, 'other-profile', 'sdk-ts');
  assert.deepEqual(['typed', 'print', 'other-profile', 'nobody', '', null].map((id) => pc.check(id, true)), [false, true, true, false, false, false]);
});

test('a half-written file, and one that is not a session, are passed over', (t) => {
  const pc = setUp(t);
  fs.writeFileSync(pc.file(0, 1), '{"sessionId":"a","entry');
  fs.writeFileSync(path.join(path.dirname(pc.file(0, 1)), '2.abc.key'), 'x');
  assert.equal(pc.check('a', true), false);
  pc.put(0, 1, 'a', 'sdk-cli'); // not being found is never remembered
  assert.equal(pc.check('a', true), true);
});

test('a record left behind by one that was killed says nothing about who has the chat open now', (t) => {
  const pc = setUp(t);
  pc.put(0, 9, 'a', 'sdk-cli');
  fs.writeFileSync(pc.file(0, 1), '{"sessionId":"a","entry'); // the terminal's own record, still being written
  assert.equal(pc.check('a', true), false);
});

test('its last hooks still count after it has ended', (t) => {
  const pc = setUp(t);
  pc.put(0, 1, 'a', 'sdk-cli');
  assert.equal(pc.check('a', true), true);
  fs.unlinkSync(pc.file(0, 1));
  assert.equal(pc.check('a'), true);
});

test('only a prompt or a start reads anything', (t) => {
  const pc = setUp(t);
  pc.put(0, 1, 'a', 'sdk-cli');
  assert.equal(pc.check('a'), false);
  assert.equal(pc.reads(), 0);
  const asked = [];
  for (const hook_event_name of ['PostToolUse', 'UserPromptSubmit', 'Stop', 'SessionStart']) tagBackgroundEvent({ session_id: 'a', hook_event_name }, null, (id, afresh) => { asked.push(afresh); return false; });
  assert.deepEqual(asked, [false, true, false, true]);
});

test('one picked up again in a terminal stops counting', (t) => {
  const pc = setUp(t);
  pc.put(0, 1, 'a', 'sdk-cli');
  assert.equal(pc.check('a', true), true);
  pc.put(0, 2, 'a', 'cli'); // both at once: a person has it open
  assert.equal(pc.check('a', true), false);
});

test('one picked up in a terminal after it ended counts as a person straight away, written down or not', (t) => {
  const pc = setUp(t);
  pc.put(0, 1, 'a', 'sdk-cli');
  assert.equal(pc.check('a', true), true);
  fs.unlinkSync(pc.file(0, 1));
  assert.equal(pc.check('a', true), false);
  assert.equal(pc.check('a'), false);
});

test('its events are dropped before they can move a column, unless the column holds that very chat', () => {
  const event = tagBackgroundEvent({ session_id: 'a', hook_event_name: 'UserPromptSubmit' }, new Map(), (id) => id === 'a');
  assert.equal(shouldDropBackgroundEvent(event, false), true);
  assert.equal(shouldDropBackgroundEvent(event, true), false);
  assert.equal(shouldDropBackgroundEvent(tagBackgroundEvent({ session_id: 'b' }, new Map(), (id) => id === 'a'), false), false);
});
