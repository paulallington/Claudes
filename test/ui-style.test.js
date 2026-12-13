const test = require('node:test');
const assert = require('node:assert/strict');
const { normaliseUiStyle, titleBarOverlayColors, modernTerminalColors } = require('../lib/ui-style');

test('only an explicit modern value turns the experimental style on', () => {
  assert.equal(normaliseUiStyle('modern'), 'modern');
  for (const v of [undefined, null, '', 'classic', 'Modern', true, 1, {}]) {
    assert.equal(normaliseUiStyle(v), 'classic', String(v));
  }
});

test('classic overlay colours are unchanged from the original toolbar colours', () => {
  assert.deepEqual(titleBarOverlayColors('dark', 'classic'), { color: '#16213e', symbolColor: '#e0e0e0' });
  assert.deepEqual(titleBarOverlayColors('light', undefined), { color: '#e8ecf1', symbolColor: '#1f2328' });
});

test('modern overlay colours follow the modern toolbar', () => {
  assert.deepEqual(titleBarOverlayColors('dark', 'modern'), { color: '#13131f', symbolColor: '#e6e6ef' });
  assert.deepEqual(titleBarOverlayColors('light', 'modern'), { color: '#eef0f4', symbolColor: '#1d1f24' });
});

test('modern terminal colours only touch cursor and selection, never the background', () => {
  for (const visual of ['dark', 'light']) {
    const c = modernTerminalColors(visual);
    assert.deepEqual(Object.keys(c).sort(), ['cursor', 'cursorAccent', 'selectionBackground', 'selectionForeground']);
  }
  assert.equal(modernTerminalColors('dark').cursorAccent, '#1a1a2e');
});
