const test = require('node:test');
const assert = require('node:assert');
const { createTextSettings } = require('../lib/text-settings');

function disk(cfg) {
  const d = { cfg, read: () => (d.busy ? Object.assign({ _recovered: true }, d.backup) : JSON.parse(JSON.stringify(d.cfg))), write: (c) => { if (d.broken) throw new Error('full'); d.cfg = JSON.parse(JSON.stringify(c)); } };
  return d;
}

test('one switch changes at a time, and at once', () => {
  const d = disk({ textView: true, textViewTyping: true, sync: { sourcePath: 'x' } });
  const s = createTextSettings(d);
  assert.deepStrictEqual(s.set('textViewTyping', false), { textView: true, textViewTyping: false, findingsHere: false });
  assert.deepStrictEqual(s.set('textView', false), { textView: false, textViewTyping: false, findingsHere: false });
  assert.deepStrictEqual(d.cfg, { sync: { sourcePath: 'x' } });
  assert.strictEqual(s.set('sync', true), null);
});

test('findings opening here is kept the same way', () => {
  const d = disk({ projects: ['new'] });
  const s = createTextSettings(d);
  const old = d.read();
  d.busy = true; d.backup = { projects: [] };
  assert.strictEqual(s.set('findingsHere', true), null);   // the real file was busy, so nothing is saved over it
  d.busy = false;
  assert.strictEqual(s.set('findingsHere', true).findingsHere, true);
  assert.deepStrictEqual(d.cfg, { projects: ['new'], findingsHere: true });
  assert.strictEqual(s.applyTo(old).findingsHere, true);
});

test('an older copy of the settings cannot bring a switch back', () => {
  const d = disk({ textView: true, textViewTyping: true });
  const s = createTextSettings(d);
  const old = d.read();
  s.set('textViewTyping', false);
  assert.deepStrictEqual(s.applyTo(old), { textView: true });
  d.busy = true; d.backup = { textView: true, textViewTyping: true };
  assert.deepStrictEqual(s.applyTo({ textViewTyping: true }), { textView: true });
});

test('a backup cannot turn typing on, or bring back the other switch', () => {
  const d = disk({ textView: true });
  d.busy = true; d.backup = { textView: true, textViewTyping: true };
  const s = createTextSettings(d);
  assert.deepStrictEqual(s.get(), { textView: true, textViewTyping: false, findingsHere: false });
  d.busy = false;
  s.get();
  d.cfg.textViewTyping = true; // something else saved an old copy
  assert.deepStrictEqual(s.set('textView', false), { textView: false, textViewTyping: false, findingsHere: false });
  assert.deepStrictEqual(d.cfg, {});
});

test('a change that could not be saved has not happened', () => {
  const d = disk({ textView: true });
  const s = createTextSettings(d);
  d.busy = true;
  assert.strictEqual(s.set('textView', false), null);
  d.busy = false; d.broken = true;
  assert.strictEqual(s.set('textView', false), null);
  assert.strictEqual(s.get().textView, true);
});
