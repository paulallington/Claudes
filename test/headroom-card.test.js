const test = require('node:test');
const assert = require('node:assert/strict');
const { headroomCardMode } = require('../lib/headroom-card.js');

test('not installed + toggle off (probed) -> hidden', () => {
  assert.equal(headroomCardMode({ probed: true, installed: false, useHeadroom: false }), 'hidden');
});
test('installed + toggle off + stopped -> hidden', () => {
  assert.equal(headroomCardMode({ probed: true, installed: true, useHeadroom: false }), 'hidden');
});
test('installed + toggle off + running/busy/stalled -> controls', () => {
  ['running', 'busy', 'stalled'].forEach((k) => {
    var s = { probed: true, installed: true, useHeadroom: false };
    s[k] = true;
    assert.equal(headroomCardMode(s), 'controls', k);
  });
});
test('not installed + toggle on + not probed -> hidden', () => {
  assert.equal(headroomCardMode({ installed: false, useHeadroom: true, probed: false }), 'hidden');
});
test('not installed + toggle on + probed -> install', () => {
  assert.equal(headroomCardMode({ installed: false, useHeadroom: true, probed: true }), 'install');
});
test('installed + toggle on + stopped -> controls', () => {
  assert.equal(headroomCardMode({ probed: true, installed: true, useHeadroom: true }), 'controls');
});
test('empty object -> hidden', () => {
  assert.equal(headroomCardMode({}), 'hidden');
  assert.equal(headroomCardMode(), 'hidden');
});
