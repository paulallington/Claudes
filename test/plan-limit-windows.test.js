const test = require('node:test');
const assert = require('node:assert/strict');
const { scopedModelWindows } = require('../lib/plan-limit-windows.js');

function scoped(name, extra) {
  return Object.assign({
    kind: 'weekly_scoped', group: 'weekly', percent: 10, percent_precise: 10,
    resets_at: '2026-12-14T00:00:00+00:00',
    scope: { model: { id: null, display_name: name }, surface: null }
  }, extra || {});
}

test('real response yields the Fable window only', () => {
  const data = {
    five_hour: null,
    seven_day: { utilization: 76, resets_at: '2026-12-14T12:00:00.334127+00:00' },
    seven_day_opus: null,
    limits: [
      { kind: 'weekly_all', group: 'weekly', percent: 76, percent_precise: 76, severity: 'warning', resets_at: '2026-12-14T12:00:00.334127+00:00', scope: null, is_active: false },
      { kind: 'weekly_scoped', group: 'weekly', percent: 94, percent_precise: 94, severity: 'critical', resets_at: '2026-12-14T12:00:00.334305+00:00', scope: { model: { id: null, display_name: 'Fable' }, surface: null }, is_active: true }
    ]
  };
  assert.deepEqual(scopedModelWindows(data), [
    { label: 'Fable', slot: { utilization: 94, resets_at: '2026-12-14T12:00:00.334305+00:00' } }
  ]);
});

test('missing or non-array limits returns []', () => {
  assert.deepEqual(scopedModelWindows(null), []);
  assert.deepEqual(scopedModelWindows({}), []);
  assert.deepEqual(scopedModelWindows({ limits: {} }), []);
  assert.deepEqual(scopedModelWindows({ limits: 'x' }), []);
});

test('non-object entries and weekly_all ignored', () => {
  assert.deepEqual(scopedModelWindows({ limits: [null, 5, 'x', { kind: 'weekly_all', percent: 5, scope: null }] }), []);
});

test('entry with surface but no model ignored', () => {
  const e = { kind: 'weekly_scoped', percent: 5, scope: { model: null, surface: 'cowork' } };
  assert.deepEqual(scopedModelWindows({ limits: [e] }), []);
});

test('whitespace display_name ignored', () => {
  assert.deepEqual(scopedModelWindows({ limits: [scoped('   ')] }), []);
});

test('percent fallback when percent_precise absent', () => {
  const e = scoped('Fable', { percent: 42 }); delete e.percent_precise;
  assert.equal(scopedModelWindows({ limits: [e] })[0].slot.utilization, 42);
});

test('non-numeric percent skipped', () => {
  const e = scoped('Fable', { percent: '5', percent_precise: NaN });
  assert.deepEqual(scopedModelWindows({ limits: [e] }), []);
});

test('resets_at null when not a string', () => {
  const e = scoped('Fable', { resets_at: 5 });
  assert.equal(scopedModelWindows({ limits: [e] })[0].slot.resets_at, null);
});

test('label trimmed and capped at 24', () => {
  assert.equal(scopedModelWindows({ limits: [scoped('  Fable 5  ')] })[0].label, 'Fable 5');
  assert.equal(scopedModelWindows({ limits: [scoped('x'.repeat(40))] })[0].label.length, 24);
});

test('opus/sonnet de-duped only when legacy window present', () => {
  const lim = [scoped('Opus'), scoped('Sonnet')];
  assert.equal(scopedModelWindows({ limits: lim }).length, 2);
  assert.deepEqual(scopedModelWindows({ limits: lim, seven_day_opus: null }).map(w => w.label), ['Opus', 'Sonnet']);
  assert.deepEqual(scopedModelWindows({ limits: lim, seven_day_opus: { utilization: 1 } }).map(w => w.label), ['Sonnet']);
  assert.deepEqual(scopedModelWindows({ limits: lim, seven_day_opus: {}, seven_day_sonnet: {} }), []);
});

test('two scoped models give two entries in order', () => {
  assert.deepEqual(scopedModelWindows({ limits: [scoped('Fable'), scoped('Haiku')] }).map(w => w.label), ['Fable', 'Haiku']);
});
