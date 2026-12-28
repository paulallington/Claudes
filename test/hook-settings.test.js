const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHookSettings } = require('../lib/hook-settings');

const SENTINEL = '__claudes_inspector__', EVENTS = ['Stop', 'SessionStart'];
const at = (port, token = 'a') => 'curl -s --max-time 2 -X POST http://127.0.0.1:' + port + '/hook -d @- -H "Content-Type: application/json" -H "X-Auth-Token: ' + token.repeat(64) + '" || exit 0';
const cmd = (command) => ({ type: 'command', command });
const on = (port, more = {}) => Object.assign({ Stop: [{ hooks: [cmd(at(port))] }], SessionStart: [{ hooks: [cmd(at(port))] }] }, more);
const MINE = { Notification: [{ hooks: [cmd('ping.sh')] }] };

// Runs `work` with a home each for the profiles given: an object is its settings, text is put as it is, null is no file.
function within(profiles, work) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-'));
  const names = Object.keys(profiles), file = (n) => path.join(home, n, 'settings.json');
  const put = (n, x) => { fs.mkdirSync(path.join(home, n), { recursive: true }); fs.writeFileSync(file(n), typeof x === 'string' ? x : JSON.stringify(x)); };
  const lock = (n) => { fs.rmSync(file(n), { force: true }); fs.mkdirSync(file(n), { recursive: true }); }; // a folder where the file should be can't be read or written
  const unlock = (n, x) => { fs.rmdirSync(file(n)); if (x) put(n, x); };
  try {
    names.forEach((n) => { if (profiles[n]) put(n, profiles[n]); });
    const make = () => createHookSettings({ homes: () => names.map((n) => ({ name: n, file: file(n) })), events: EVENTS, removedEvents: ['PreCompact'], sentinel: SENTINEL });
    work({ make, put, lock, unlock, get: (n) => JSON.parse(fs.readFileSync(file(n), 'utf8')), raw: (n) => fs.readFileSync(file(n), 'utf8'), has: (n) => fs.existsSync(file(n)) });
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

test('Connect and Disconnect change only our commands in each profile, and copy nothing over', () => {
  within({ Primary: { theme: 'dark' }, Work: { theme: 'light', hooks: MINE }, New: null }, ({ make, get }) => {
    const s = make();
    assert.deepEqual(s.connect(at(1)), { added: 2, migrated: 0, removed: 0, failed: [] });
    assert.deepEqual(get('Work'), { theme: 'light', hooks: { ...MINE, ...on(1) } });
    assert.deepEqual(get('New'), { hooks: on(1) });
    assert.deepEqual(s.disconnect(), { removed: 2, failed: [] });
    assert.deepEqual([get('Primary'), get('Work'), get('New')], [{ theme: 'dark' }, { theme: 'light', hooks: MINE }, {}]);
  });
});

test('Primary that cannot be changed stops it there, with the others untouched', () => {
  within({ Primary: '{ not json', Work: { hooks: on(1) } }, ({ make, get, raw }) => {
    assert.throws(() => make().connect(at(2)));
    assert.throws(() => make().disconnect());
    assert.deepEqual([raw('Primary'), get('Work')], ['{ not json', { hooks: on(1) }]);
  });
});

test('a profile that missed a Connect or a Disconnect is put right at the next start', () => {
  within({ Primary: {}, Work: {} }, ({ make, get, lock, unlock }) => {
    lock('Work');
    assert.deepEqual(make().connect(at(1)).failed, ['Work']);
    unlock('Work', { hooks: MINE });
    assert.deepEqual(make().sync(at(2)).failed, []);
    assert.deepEqual([get('Primary').hooks, get('Work').hooks], [on(2), { ...MINE, ...on(2) }]);
    lock('Work');
    assert.deepEqual(make().disconnect().failed, ['Work']);
    unlock('Work', { hooks: { ...MINE, ...on(2) } });
    make().sync(at(3));
    assert.deepEqual(get('Work').hooks, MINE);
  });
});

test('start-up only puts the address right when Primary cannot be read, is not there, or is half set up', () => {
  for (const primary of ['{ not json', null, { hooks: { Stop: [{ hooks: [cmd(at(1))] }] } }]) {
    const half = { Stop: [{ hooks: [cmd(at(1))] }] };
    within({ Primary: primary, Work: { hooks: half }, None: null, Broken: '{ no' }, ({ make, get, has, raw }) => {
      make().sync(at(2));
      assert.deepEqual(get('Work').hooks, { Stop: [{ hooks: [cmd(at(2))] }] });
      assert.equal(has('None'), false);
      assert.equal(raw('Broken'), '{ no');
    });
  }
});

test('a dev run hands each profile back what it had, and only where the hooks are still its own', () => {
  within({ Primary: '{ not json', Work: { hooks: on(50001) }, Moved: { hooks: on(50001) }, Left: { hooks: on(53457) } }, ({ make, get, put }) => {
    const s = make();
    s.sync(at(9000, 'd'));
    put('Moved', { hooks: on(7777) });
    const r = s.handBack(9000, 53457, at(53456, 'b'));
    assert.deepEqual([r.restored, r.failed], [2, ['Primary']]);
    assert.deepEqual(get('Work').hooks, on(50001), 'the port the installed app really had');
    assert.deepEqual(get('Moved').hooks, on(7777), 'connected to something else since');
    assert.equal(get('Left').hooks.Stop[0].hooks[0].command, at(53456, 'b'), "a dead dev run's address is not worth having back");
  });
});

test('being cut off while saving leaves the settings as they were', () => {
  within({ Primary: { theme: 'dark' } }, ({ make, raw }) => {
    const before = raw('Primary'), full = () => { throw Object.assign(new Error('no space left'), { code: 'ENOSPC' }); };
    for (const step of ['writeFileSync', 'fsyncSync', 'renameSync']) {
      const real = fs[step];
      // Half of it gets there, then the disk is full.
      fs[step] = step === 'writeFileSync' ? (to, text, ...rest) => { real(to, String(text).slice(0, 5), ...rest); full(); } : full;
      try { assert.throws(() => make().connect(at(1)), /no space left/); } finally { fs[step] = real; }
      assert.equal(raw('Primary'), before, step);
    }
    make().connect(at(1));
  });
});

test('a settings file that is a link stays one, and keeps who can read it', { skip: process.platform === 'win32' && 'links need rights on Windows' }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-')), real = path.join(home, 'dotfiles.json'), link = path.join(home, 'settings.json');
  try {
    fs.writeFileSync(real, '{"theme":"dark"}', { mode: 0o600 });
    fs.symlinkSync(real, link);
    createHookSettings({ homes: () => [{ name: 'Primary', file: link }], events: EVENTS, removedEvents: [], sentinel: SENTINEL }).connect(at(1));
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    assert.equal(JSON.parse(fs.readFileSync(real, 'utf8')).theme, 'dark');
    assert.equal(fs.statSync(real).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(home).sort(), ['dotfiles.json', 'settings.json']);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
