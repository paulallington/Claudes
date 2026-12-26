const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isCompacting, nextCompacting } = require('../lib/compacting');

const screen = (lines, back = []) => ({ rows: lines.length, buffer: { active: { baseY: back.length, getLine: (i) => ({ translateToString: () => [...back, ...lines][i] }) } } });

test("Claude Code's own line, in every form it was recorded in", () => {
  for (const line of ['✢ Compacting conversation… (0s)', '· Compacting conversation… (1s · ↓ 1 tokens)', '✽ Compacting conversation… (4s · ↓ 340 tokens)', '* Compacting conversation…']) {
    assert.equal(isCompacting(screen(['❯ /compact', '', line, '────', '❯ '])), true, line);
  }
});

test('not when it is over, scrolled away, or only being talked about', () => {
  assert.equal(isCompacting(screen(['∷ Conversation compacted (ctrl+o to see the summary)', '❯ /compact', '  ⎿  Compacted (ctrl+o to see full summary)'])), false);
  assert.equal(isCompacting(screen(['❯ '], ['✻ Compacting conversation… (3s)'])), false);
  assert.equal(isCompacting(screen(['● It says "Compacting conversation…" while it does it.', '  ⎿  9097 ✢ Compacting conversation… (0s)', '● Compacting conversation is slow'])), false);
  for (const none of [null, {}, { buffer: {} }]) assert.equal(isCompacting(none), false);
});

test('a chat is listed until it has finished, and there is nothing to write twice', () => {
  const on = nextCompacting(null, 'a', true, 1000);
  assert.deepEqual(on, { version: 1, chats: { a: 1000 } });
  const both = nextCompacting(on, 'b', true, 2000);
  assert.deepEqual(both.chats, { a: 1000, b: 2000 });
  assert.deepEqual(nextCompacting(both, 'a', true, 3000).chats, { a: 1000, b: 2000 }, 'moved to another window');
  assert.deepEqual(nextCompacting(both, 'a', false, 3000).chats, { b: 2000 });
  assert.equal(nextCompacting(on, 'other', false, 2000), null);
  for (const bad of [null, '', '../etc', '__proto__', 7, {}]) assert.equal(nextCompacting(null, bad, true, 1), null);
});

test('one that never finished is dropped, and a damaged file is started again', () => {
  assert.deepEqual(nextCompacting({ version: 1, chats: { old: 0, a: 900000 } }, 'b', true, 1000000).chats, { a: 900000, b: 1000000 });
  for (const junk of ['junk', { chats: ['x'] }, { chats: null }]) assert.deepEqual(nextCompacting(junk, 'b', true, 5).chats, { b: 5 });
});
