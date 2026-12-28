const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { splitQuestion, picturesIn, fileKey } = require('../lib/picture-refs');
const { parseMarkdown } = require('../lib/markdown-lite');
const { picturePath } = require('../lib/picture-type');

const found = (s) => parseMarkdown(s).flatMap(picturesIn);

test('a sent picture leaves the words, and other files stay in them by name', () => {
  assert.deepStrictEqual(splitQuestion('@"C:\\a b\\x.png" @"C:\\n\\notes.txt" What is this?'), { text: '[notes.txt] What is this?', pictures: ['C:\\a b\\x.png'] });
  assert.deepStrictEqual(splitQuestion('see @img/y.jpg and mail me@x.png'), { text: 'see  and mail me@x.png', pictures: ['img/y.jpg'] });
  assert.deepStrictEqual(splitQuestion('@"/tmp/y.webp"'), { text: '', pictures: ['/tmp/y.webp'] });
});

test('pictures a reply names are found wherever they are written', () => {
  assert.deepStrictEqual(found('Made it:\n\n`C:\\t v\\test-image.png`\n\n- one: `out/a.jpg`\n- **C:/b c/d.webp**, done.'), ['C:\\t v\\test-image.png', 'out/a.jpg', 'C:/b c/d.webp']);
  assert.deepStrictEqual(found('![chart](out/chart.png)'), ['out/chart.png']);
  assert.deepStrictEqual(found('![Logo](<D:/a b/v3.png>) and [it](</D:/c/d.webp>)'), ['D:/a b/v3.png', 'D:/c/d.webp']);
  assert.deepStrictEqual(found('```\nC:\\x\\y.png\ncp a.png $b/c.png\n```'), ['C:\\x\\y.png']);
  assert.deepStrictEqual(found('| File |\n|---|\n| `t.gif` |'), ['t.gif']);
});

test('web addresses, patterns and other files are not pictures to show', () => {
  assert.deepStrictEqual(found('`*.png` `https://x.com/a.png` ![a](https://x.com/a.png) https://x.com/b.png `a.svg` `.png.txt` file.png'), []);
});

test('one file written two ways is one picture, and two files are two', () => {
  const key = (p) => fileKey(p, 'C:\\x');
  assert.strictEqual(key('C:\\x\\out\\a.png'), key('./out/A.png'));
  assert.strictEqual(key('C:/x/a.png'), key('a.png'));
  assert.notStrictEqual(key('icons/logo.png'), key('logo.png'));
});

test('paths in a sentence end where they should', () => {
  assert.deepStrictEqual(found('See C:\\p\\plot.png.'), ['C:\\p\\plot.png']);
  assert.deepStrictEqual(found('First C:\\p\\a.png. Next C:\\p\\b c.png, from C:\\p\\d.txt and C:\\p\\e.png'), ['C:\\p\\a.png', 'C:\\p\\b c.png', 'C:\\p\\e.png']);
});

test('only a path on this computer is ever opened', () => {
  const cwd = path.resolve('/work');
  assert.strictEqual(picturePath('out/a.png', cwd), path.join(cwd, 'out', 'a.png'));
  assert.strictEqual(picturePath(path.join(cwd, 'b.JPG'), ''), path.join(cwd, 'b.JPG'));
  for (const p of ['\\\\host\\share\\a.png', '//host/share/a.png', '\\/host/share/a.png', '\\\\?\\C:\\a.png', '\\\\.\\pipe\\a.png', 'a.txt', '', null, 'a\0.png', 'x'.repeat(2000) + '.png']) {
    assert.strictEqual(picturePath(p, cwd), null, String(p).slice(0, 30));
  }
  assert.strictEqual(picturePath('a.png', '\\\\host\\share'), null);
  assert.strictEqual(picturePath('a.png', ''), null);
});
