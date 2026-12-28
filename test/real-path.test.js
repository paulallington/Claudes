const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isReallyInside, isPlainFolder } = require('../lib/real-path');

test('a file reached through a linked folder is outside, and the link is not a plain folder', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'real-'));
  const link = path.join(base, 'projects', 'linked');
  t.after(() => { fs.rmSync(link, { force: true, recursive: false }); fs.rmSync(base, { recursive: true, force: true }); });
  for (const d of ['projects/own', 'elsewhere']) fs.mkdirSync(path.join(base, d), { recursive: true });
  for (const f of ['projects/own/a.jsonl', 'elsewhere/b.jsonl']) fs.writeFileSync(path.join(base, f), 'x');
  fs.symlinkSync(path.join(base, 'elsewhere'), link, 'junction');
  const root = path.join(base, 'projects');
  assert.strictEqual(await isReallyInside(path.join(root, 'own', 'a.jsonl'), root), true);
  assert.strictEqual(await isReallyInside(path.join(link, 'b.jsonl'), root), false);
  assert.strictEqual(await isReallyInside(path.join(root, 'missing.jsonl'), root), false);
  assert.strictEqual(await isReallyInside(path.join(base, 'elsewhere', 'b.jsonl'), root), false);
  assert.strictEqual(isPlainFolder(path.join(root, 'own')), true);
  assert.strictEqual(isPlainFolder(link), false);
  assert.strictEqual(isPlainFolder(path.join(base, 'missing')), false);
});
