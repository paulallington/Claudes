'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { findImagePaths, resolveImagePath } = require('../lib/image-path-links');

const paths = (t) => findImagePaths(t).map((m) => m.path);

test('finds a Windows absolute path', () => {
  const t = 'Saved screenshot to C:\\Users\\me\\shots\\home.png';
  const m = findImagePaths(t);
  assert.deepStrictEqual(m, [{ start: 20, length: 26, path: 'C:\\Users\\me\\shots\\home.png' }]);
});

test('finds POSIX, relative, dot-relative and home paths', () => {
  assert.deepStrictEqual(paths('/tmp/a.png and out/b.jpg and ./c.webp and ../d.gif and ~/e.jpeg'),
    ['/tmp/a.png', 'out/b.jpg', './c.webp', '../d.gif', '~/e.jpeg']);
});

test('finds a bare file name', () => {
  assert.deepStrictEqual(paths('wrote diagram.png'), ['diagram.png']);
});

test('extension match is case-insensitive', () => {
  assert.deepStrictEqual(paths('IMG_0001.JPG'), ['IMG_0001.JPG']);
});

test('drops trailing punctuation and surrounding quotes or brackets', () => {
  assert.deepStrictEqual(paths('see "a.png", (b.png). [c.png]'), ['a.png', 'b.png', 'c.png']);
});

test('ignores URLs', () => {
  assert.deepStrictEqual(paths('https://example.com/img/a.png'), []);
});

test('ignores longer extensions and backups', () => {
  assert.deepStrictEqual(paths('a.pngx a.png.bak a.png-old'), []);
});

test('leaves file:line references to the file:line handler', () => {
  assert.deepStrictEqual(paths('fixture.png:12'), []);
});

test('ignores non-image extensions and a bare extension', () => {
  assert.deepStrictEqual(paths('notes.txt main.js .png'), []);
});

test('empty and non-string input', () => {
  assert.deepStrictEqual(findImagePaths(''), []);
  assert.deepStrictEqual(findImagePaths(null), []);
});

test('resolveImagePath keeps absolute paths', () => {
  assert.strictEqual(resolveImagePath('C:\\x\\a.png', 'D:\\p'), 'C:\\x\\a.png');
  assert.strictEqual(resolveImagePath('/x/a.png', '/p'), '/x/a.png');
});

test('resolveImagePath joins relative paths onto the cwd with its separator', () => {
  assert.strictEqual(resolveImagePath('out/a.png', 'D:\\Git\\proj\\'), 'D:\\Git\\proj\\out/a.png');
  assert.strictEqual(resolveImagePath('./a.png', '/home/me/proj'), '/home/me/proj/a.png');
  assert.strictEqual(resolveImagePath('a.png', 'D:/Git/proj'), 'D:/Git/proj/a.png');
});

test('resolveImagePath expands ~ and needs a cwd for relative paths', () => {
  assert.strictEqual(resolveImagePath('~/a.png', '/p', '/home/me'), '/home/me/a.png');
  assert.strictEqual(resolveImagePath('~/a.png', '/p', null), null);
  assert.strictEqual(resolveImagePath('a.png', null), null);
});
