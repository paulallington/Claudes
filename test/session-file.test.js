const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { readSessionsFile } = require('../lib/session-file');

const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');
const SAVED = { version: 2, sessions: [{ sessionId: 'one' }], rowHeightRatios: [1], workspaces: { w: { sessions: [{ sessionId: 'two' }] } } };
const NOTHING = { sessions: [], workspaces: {} };
const wait = async () => {};
const locked = (code = 'EBUSY') => Object.assign(new Error('locked'), { code });

function folder(t, text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudes-sessions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sessions.json');
  if (text !== undefined) fs.writeFileSync(file, text);
  return { dir, file };
}

test('a saved file is read whole, and a project with none has no saved chats', async (t) => {
  assert.deepEqual(await readSessionsFile(folder(t, JSON.stringify(SAVED)).file, { wait }), SAVED);
  assert.deepEqual(await readSessionsFile(folder(t).file, { wait }), NOTHING);
  assert.deepEqual(await readSessionsFile(path.join(folder(t).dir, 'not', 'here.json'), { wait }), NOTHING);
  assert.deepEqual(await readSessionsFile(folder(t, '{"version":2,"rows":[]}').file, { wait }), { version: 2, rows: [], ...NOTHING });
});

test('the oldest format, a bare list, keeps its chats', async (t) => {
  assert.deepEqual(await readSessionsFile(folder(t, '["one"]').file, { wait }), { sessions: ['one'], workspaces: {} });
});

test('a file that is locked for a moment is tried again', async (t) => {
  const { file } = folder(t, JSON.stringify(SAVED));
  let tries = 0;
  const read = (f) => { if (++tries < 4) throw locked(); return fs.readFileSync(f, 'utf8'); };
  assert.deepEqual(await readSessionsFile(file, { wait, read }), SAVED);
  assert.equal(tries, 4);
});

test('a file that stays locked is an error, never an empty list', async (t) => {
  const { file, dir } = folder(t, JSON.stringify(SAVED));
  for (const code of ['EBUSY', 'EPERM', 'EACCES', 'EIO']) {
    await assert.rejects(readSessionsFile(file, { wait, read: () => { throw locked(code); } }), { code });
  }
  assert.deepEqual(fs.readdirSync(dir), ['sessions.json']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), SAVED);
});

test('a damaged file is moved aside with everything in it', async (t) => {
  for (const text of ['{"sessions":[{"sess', '', 'null', '7', '<<<<<<< HEAD\n{}']) {
    const { file, dir } = folder(t, text);
    assert.deepEqual(await readSessionsFile(file, { wait }), NOTHING);
    const left = fs.readdirSync(dir);
    assert.equal(left.length, 1);
    assert.match(left[0], /^sessions\.corrupt-\d+\.json$/);
    assert.equal(fs.readFileSync(path.join(dir, left[0]), 'utf8'), text);
  }
});

test('a damaged file that cannot be moved aside is an error', async (t) => {
  const { file } = folder(t, '{"sess');
  await assert.rejects(readSessionsFile(file, { wait, rename: () => { throw locked('EPERM'); } }), { code: 'EPERM' });
  assert.equal(fs.readFileSync(file, 'utf8'), '{"sess');
});

test('a file caught half written is read again before it is called damaged', async (t) => {
  const { file, dir } = folder(t, JSON.stringify(SAVED));
  let tries = 0;
  const read = (f) => (++tries === 1 ? '{"sess' : fs.readFileSync(f, 'utf8'));
  assert.deepEqual(await readSessionsFile(file, { wait, read }), SAVED);
  assert.deepEqual(fs.readdirSync(dir), ['sessions.json']);
});

// The real persistSessions and restoreSessions from renderer.js, with a file standing in for the disk.
function app(load) {
  const state = { rows: [], columns: new Map(), minimized: [], containerEl: null };
  const it = { state, saves: [], toasts: [], errors: [], spawned: 0 };
  const ctx = {
    Map, Promise, isFinite, projectStates: new Map([['project', state]]), stateKey: (k) => k, persistChain: new Map(),
    config: { projects: [{ path: 'project' }] }, buildSpawnArgs: () => [],
    addColumn(args) {
      if (it.failOn && args === it.failOn) throw new Error('no terminal');
      it.spawned++; state.columns.set(it.spawned, {});
    },
    addRowToProject(s) { const row = { columnIds: [], el: { getBoundingClientRect: () => ({ height: 1 }) } }; s.rows.push(row); return row; },
    rewriteArgsForEndpoint: (a) => a, reconcileModelArgForRespawn: (a) => a,
    showToast: (m, o) => it.toasts.push([m, o]), console: { error: (...a) => it.errors.push(a), warn() {} },
    window: { SpawnSession: { planResumeArgs: (o) => o.sessionId }, electronAPI: { loadSessions: load, saveSessions: async (p, blob) => { it.saves.push(blob); } } }
  };
  const cut = (from, to) => { const s = renderer.indexOf(from); return renderer.slice(s, renderer.indexOf(to, s)); };
  vm.runInNewContext(cut('function restoreSessions(', '// Strip args that') + cut('function persistSessions(', '\nfunction removeColumn('), ctx);
  return Object.assign(it, { restore: () => ctx.restoreSessions('project', null), persist: () => ctx.persistSessions('project', null) });
}

test('chats that could not be loaded are never saved over, and it says so once', async () => {
  let ok = false;
  const it = app(async () => { if (!ok) throw locked(); return JSON.parse(JSON.stringify(NOTHING)); });
  await it.restore();
  assert.equal(it.spawned, 0);
  assert.equal(it.toasts.length, 1);
  ok = true; // readable again, but what is on screen still isn't what was saved
  await it.persist();
  assert.deepEqual(it.saves, []);
  await it.restore(); // coming back to the project tries again, and saves once it's through
  assert.equal(it.saves.length, 1);
  assert.equal(it.toasts.length, 1);
});

test('chats that only half came back are not saved over either', async () => {
  const it = app(async () => ({ sessions: [{ sessionId: 'one' }, { sessionId: 'two' }], workspaces: {} }));
  it.failOn = 'two';
  await it.restore();
  assert.equal(it.spawned, 1);
  assert.equal(it.toasts.length, 1);
  await it.persist();
  assert.deepEqual(it.saves, []);
  it.toasts[0][1].action.onClick(); // a chat that can never reopen must not stop saving for good
  await it.persist();
  assert.ok(it.saves.length > 0);
});

test('a save is dropped, not made from nothing, when the file cannot be read first', async () => {
  const it = app(async () => { throw locked(); });
  await it.persist();
  assert.deepEqual(it.saves, []);
  assert.equal(it.errors.length, 1);
});
