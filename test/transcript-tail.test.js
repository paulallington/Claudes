const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readTail, readSince } = require('../lib/transcript-tail');

function file(t, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const p = path.join(dir, 'a.jsonl');
  fs.writeFileSync(p, content);
  return p;
}

test('a small file comes back whole, without a half-written last line', async (t) => {
  const p = file(t, 'one\ntwo\nthr');
  assert.deepStrictEqual(await readTail(p, {}), { content: 'one\ntwo\n', start: 0, end: 8, size: 11 });
});

test('a tail starts on a whole line and older lines can be fetched before it', async (t) => {
  const p = file(t, 'aaaa\nbbbb\ncccc\n');
  const last = await readTail(p, { maxBytes: 7 });
  assert.deepStrictEqual([last.content, last.start, last.end], ['cccc\n', 10, 15]);
  const older = await readTail(p, { maxBytes: 7, before: last.start });
  assert.deepStrictEqual([older.content, older.start, older.end], ['bbbb\n', 5, 10]);
  const oldest = await readTail(p, { maxBytes: 7, before: older.start });
  assert.deepStrictEqual([oldest.content, oldest.start], ['aaaa\n', 0]);
});

test('a chunk that starts exactly on a line keeps that line', async (t) => {
  const p = file(t, 'aaaa\nbbbb\n');
  assert.strictEqual((await readTail(p, { maxBytes: 5 })).content, 'bbbb\n');
});

test('a line longer than the chunk is still read whole', async (t) => {
  const long = 'x'.repeat(5000);
  const p = file(t, 'a\n' + long + '\n');
  const r = await readTail(p, { maxBytes: 100 });
  assert.ok(r.content.endsWith(long + '\n'));
});

test('a line past the ceiling is skipped, and reading still moves on', async (t) => {
  const p = file(t, 'a\n' + 'x'.repeat(5000) + '\nz\n');
  const last = await readTail(p, { maxBytes: 100, maxLineBytes: 1000 });
  assert.strictEqual(last.content, 'z\n');
  let before = last.start;
  const seen = [];
  for (let i = 0; i < 20 && before > 0; i++) {
    const r = await readTail(p, { maxBytes: 100, maxLineBytes: 1000, before });
    assert.ok(r.start < before, 'always moves back');
    seen.push(r.content);
    before = r.start;
  }
  assert.strictEqual(before, 0);
  assert.ok(seen.includes('a\n'));
});

test('multi-byte text is never cut in half', async (t) => {
  const p = file(t, '££££\n€€€€\n');
  for (let max = 1; max < 24; max++) {
    const r = await readTail(p, { maxBytes: max });
    assert.ok(!r.content.includes('\uFFFD'), 'chunk of ' + max);
  }
});

test('reading on returns only new whole lines', async (t) => {
  const p = file(t, 'one\n');
  assert.deepStrictEqual(await readSince(p, 4, {}), { content: '', start: 4, end: 4, size: 4 });
  fs.appendFileSync(p, 'two\nthr');
  assert.deepStrictEqual(await readSince(p, 4, {}), { content: 'two\n', start: 4, end: 8, size: 11 });
  fs.appendFileSync(p, 'ee\n');
  assert.strictEqual((await readSince(p, 8, {})).content, 'three\n');
});

test('two long lines side by side can both be reached, from either direction', async (t) => {
  const a = 'a'.repeat(900) + '\n';
  const b = 'b'.repeat(900);
  const p = file(t, a + b);
  const opts = { maxBytes: 100, maxLineBytes: 1000 };
  const first = await readTail(p, opts);
  assert.strictEqual((await readTail(p, { ...opts, before: first.start })).content, a);
  fs.appendFileSync(p, '\n');
  assert.strictEqual((await readSince(p, first.end, opts)).content, b + '\n');
});

test('a file replaced by another, as long or longer, asks for a fresh start', async (t) => {
  const p = file(t, 'one\ntwo\n');
  const { end, mark } = await readTail(p, { withMark: true });
  assert.strictEqual((await readSince(p, end, { mark })).reset, undefined);
  fs.appendFileSync(p, 'three\n');
  const more = await readSince(p, end, { mark, withMark: true });
  assert.strictEqual(more.content, 'three\n');
  assert.strictEqual((await readSince(p, more.end, { mark: more.mark })).reset, undefined);
  for (const other of ['uno\ndos\ntres!\n', 'red\ntwo\nthree\nand on\n', 'something much longer than before\nand more\n']) {
    fs.writeFileSync(p, other);
    assert.strictEqual((await readSince(p, more.end, { mark: more.mark })).reset, true);
  }
});

test('a file that shrank asks for a fresh start', async (t) => {
  const p = file(t, 'one\n');
  assert.strictEqual((await readSince(p, 99, {})).reset, true);
});

test('a new line longer than one read is still returned whole', async (t) => {
  const long = 'y'.repeat(900);
  const p = file(t, long + '\nb\n');
  const r = await readSince(p, 0, { maxBytes: 100 });
  assert.ok(r.content.startsWith(long + '\n'));
});
