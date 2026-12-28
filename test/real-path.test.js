const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isReallyInside, isPlainFolder, realLocalPath } = require('../lib/real-path');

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

test('a link to another computer is found without following it', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'real-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const real = path.join(base, 'pics');
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, 'a.png'), 'x');
  fs.symlinkSync(real, path.join(base, 'linked'), 'junction');
  assert.strictEqual(await realLocalPath(path.join(base, 'linked', 'a.png')), path.join(real, 'a.png'));
  await assert.rejects(realLocalPath(path.join(base, 'linked', 'b.png')), { code: 'ENOENT' });
  // Making a link like this needs rights most accounts don't have.
  const far = path.join(base, 'far');
  const { lstat, readlink } = fs.promises;
  for (const to of ['\\\\192.0.2.1\\share', '\\\\?\\UNC\\192.0.2.1\\share', '\\??\\UNC\\192.0.2.1\\share']) {
    const asked = [];
    fs.promises.lstat = async (p) => { asked.push(p); return p === far ? { isSymbolicLink: () => true } : lstat(p); };
    fs.promises.readlink = async () => to;
    try { assert.strictEqual(await realLocalPath(path.join(far, 'a.png')), null, to); } finally { Object.assign(fs.promises, { lstat, readlink }); }
    assert.strictEqual(asked.pop(), far);
  }
});
