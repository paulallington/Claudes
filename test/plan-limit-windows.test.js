const test = require('node:test');
const assert = require('node:assert/strict');
const { fableWindow } = require('../lib/plan-limit-windows.js');

const K = 'seven_day_overage_included';

test('non-object data returns null', () => {
  assert.equal(fableWindow(null), null);
  assert.equal(fableWindow(undefined), null);
  assert.equal(fableWindow('x'), null);
  assert.equal(fableWindow(5), null);
});

test('missing, null or bad utilization returns null', () => {
  assert.equal(fableWindow({}), null);
  assert.equal(fableWindow({ [K]: null }), null);
  assert.equal(fableWindow({ [K]: { utilization: '5' } }), null);
  assert.equal(fableWindow({ [K]: { utilization: NaN } }), null);
  assert.equal(fableWindow({ [K]: {} }), null);
});

test('utilization 0 is valid, default label Fable', () => {
  const slot = { utilization: 0, resets_at: null };
  const r = fableWindow({ [K]: slot });
  assert.deepEqual(r, { key: K, label: 'Fable', slot });
  assert.equal(r.slot, slot);
});

test('server label used and trimmed', () => {
  assert.equal(fableWindow({ [K]: { utilization: 1, label: '  Fable 5  ' } }).label, 'Fable 5');
});

test('whitespace-only label falls through to next candidate then default', () => {
  assert.equal(fableWindow({ [K]: { utilization: 1, label: '  ', display_name: 'DN' } }).label, 'DN');
  assert.equal(fableWindow({ [K]: { utilization: 1, label: ' ', display_name: '\t' } }).label, 'Fable');
  assert.equal(fableWindow({ [K]: { utilization: 1, model_display_name: 'M', display_name: 'N' } }).label, 'N');
});

test('generic name (may be a model slug) is ignored', () => {
  assert.equal(fableWindow({ [K]: { utilization: 1, name: 'claude-fable-5' } }).label, 'Fable');
});

test('long label capped to 24 chars', () => {
  const l = fableWindow({ [K]: { utilization: 1, label: 'x'.repeat(40) } }).label;
  assert.equal(l.length, 24);
});
