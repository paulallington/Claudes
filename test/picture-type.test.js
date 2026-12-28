const test = require('node:test');
const assert = require('node:assert');
const { pictureType } = require('../lib/picture-type');

const bytes = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));

test('the four picture types Claude can open are recognised by their bytes', () => {
  assert.strictEqual(pictureType(bytes('\x89PNG\r\n\x1a\nrest')), 'png');
  assert.strictEqual(pictureType(bytes('\xff\xd8\xff\xe0rest')), 'jpg');
  assert.strictEqual(pictureType(bytes('GIF89a..')), 'gif');
  assert.strictEqual(pictureType(bytes('RIFF\x01\x02\x03\x04WEBPVP8 ')), 'webp');
});

test('anything else is refused, short files included', () => {
  for (const s of ['', '\x89PN', 'MZ\x90', '<svg onload=x>', 'RIFF\x01\x02\x03\x04WAVE', 'RIFF']) assert.strictEqual(pictureType(bytes(s)), null, s);
});
