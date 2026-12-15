'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { extractPastedImages, extForMediaType, cacheFileName, decodedSize } = require('../lib/pasted-images');

const PNG = Buffer.from('fake-png-bytes').toString('base64');

function userLine(content, extra) {
  return JSON.stringify(Object.assign({
    type: 'user', uuid: 'abc-123', timestamp: '2026-12-15T10:00:00.000Z',
    message: { role: 'user', content },
  }, extra || {}));
}
const img = (mt, data) => ({ type: 'image', source: { type: 'base64', media_type: mt, data: data || PNG } });

test('extracts a pasted image with its prompt as the caption', () => {
  const r = extractPastedImages(userLine([img('image/png'), { type: 'text', text: '[Image #1] why is this button blue?' }], { imagePasteIds: [1] }));
  assert.deepStrictEqual(r, {
    uuid: 'abc-123',
    timestamp: '2026-12-15T10:00:00.000Z',
    caption: 'why is this button blue?',
    images: [{ index: 0, label: 'Image #1', ext: 'png', data: PNG }],
  });
});

test('several images keep their order and paste ids', () => {
  const r = extractPastedImages(userLine([img('image/png'), img('image/jpeg'), { type: 'text', text: 'compare' }], { imagePasteIds: [3, 4] }));
  assert.deepStrictEqual(r.images.map((i) => [i.index, i.label, i.ext]), [[0, 'Image #3', 'png'], [1, 'Image #4', 'jpg']]);
});

test('labels fall back to position without paste ids', () => {
  const r = extractPastedImages(userLine([img('image/gif'), img('image/webp')]));
  assert.deepStrictEqual(r.images.map((i) => i.label), ['Image #1', 'Image #2']);
  assert.strictEqual(r.caption, null);
});

test('ignores images inside tool results', () => {
  const line = userLine([{ type: 'tool_result', tool_use_id: 't1', content: [img('image/png')] }]);
  assert.strictEqual(extractPastedImages(line), null);
});

test('ignores assistant lines, meta lines and string content', () => {
  assert.strictEqual(extractPastedImages(JSON.stringify({ type: 'assistant', uuid: 'a', message: { content: [img('image/png')] } })), null);
  assert.strictEqual(extractPastedImages(userLine([img('image/png')], { isMeta: true })), null);
  assert.strictEqual(extractPastedImages(JSON.stringify({ type: 'user', uuid: 'a', message: { content: 'hi' } })), null);
});

test('skips unsupported media types but keeps the index of later images', () => {
  const r = extractPastedImages(userLine([img('image/svg+xml'), img('image/png')]));
  assert.deepStrictEqual(r.images.map((i) => [i.index, i.label]), [[1, 'Image #2']]);
});

test('rejects unsafe uuids', () => {
  assert.strictEqual(extractPastedImages(userLine([img('image/png')], { uuid: '../../x' })), null);
  assert.strictEqual(extractPastedImages(userLine([img('image/png')], { uuid: 7 })), null);
});

test('bad JSON returns null', () => {
  assert.strictEqual(extractPastedImages('{not json'), null);
  assert.strictEqual(extractPastedImages(null), null);
});

test('long captions are trimmed', () => {
  const r = extractPastedImages(userLine([img('image/png'), { type: 'text', text: 'x'.repeat(500) }]));
  assert.strictEqual(r.caption.length, 200);
  assert.ok(r.caption.endsWith('…'));
});

test('extForMediaType and cacheFileName', () => {
  assert.strictEqual(extForMediaType('image/JPEG'), 'jpg');
  assert.strictEqual(extForMediaType('image/svg+xml'), null);
  assert.strictEqual(extForMediaType(undefined), null);
  assert.strictEqual(cacheFileName('abc-123', 2, 'png'), 'abc-123-2.png');
});

test('decodedSize matches the real decoded length', () => {
  for (const s of ['', 'a', 'ab', 'abc', 'abcd', 'hello world!']) {
    const b64 = Buffer.from(s).toString('base64');
    assert.strictEqual(decodedSize(b64), Buffer.from(b64, 'base64').length, s);
  }
});
