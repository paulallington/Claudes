'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

// Loads pty-server.js into a vm sandbox with a fake node-pty so connections can
// be driven through handleConnection() without spawning anything.
function loadSandbox({ platform = 'linux' } = {}) {
  const fakeProcess = new EventEmitter();
  fakeProcess.env = { PTY_AUTH_TOKEN: 'tok' };
  fakeProcess.platform = platform;
  fakeProcess.arch = 'x64';
  fakeProcess.pid = 1;
  fakeProcess.cwd = () => '/repo';
  fakeProcess.exit = () => {};
  fakeProcess.stdin = new EventEmitter();
  fakeProcess.stdin.setEncoding = () => {};

  class FakeWebSocketServer extends EventEmitter {
    address() { return { port: 3456 }; }
    close() {}
  }

  const spawned = [];
  const timers = [];
  const crumbs = [];
  const taskkills = [];   // Windows only: call done() to say the tree kill has finished
  const fakePty = {
    spawn() {
      const p = {
        pid: 1000 + spawned.length,
        dataCbs: [], exitCbs: [], writes: [], resizes: [], kills: 0,
        onData(cb) { p.dataCbs.push(cb); return { dispose() { p.dataCbs = p.dataCbs.filter((c) => c !== cb); } }; },
        onExit(cb) { p.exitCbs.push(cb); return { dispose() { p.exitCbs = p.exitCbs.filter((c) => c !== cb); } }; },
        write(d) { p.writes.push(d); },
        resize(c, r) { p.resizes.push([c, r]); },
        kill() { p.kills++; }
      };
      spawned.push(p);
      return p;
    }
  };

  const source = fs.readFileSync(path.join(__dirname, '..', 'pty-server.js'), 'utf8');
  const sandbox = {
    Buffer, Date, JSON, Map, Set,
    console: { log() {}, error() {}, warn() {} },
    process: fakeProcess,
    __dirname: path.join(__dirname, '..'),
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false, unref() {} }; timers.push(t); return t; },
    clearTimeout(t) { if (t) t.cleared = true; },
    require(id) {
      if (id === 'ws') return { WebSocketServer: FakeWebSocketServer };
      if (id === 'node-pty') return fakePty;
      if (id === 'path') return path;
      if (id === 'os') return { homedir: () => '/home/test' };
      if (id === 'fs') {
        return {
          mkdirSync() { throw new Error('disabled in test'); },
          statSync() { throw new Error('not found'); },
          appendFileSync() {},
          readFileSync() { throw new Error('not found'); },
          chmodSync() {},
          writeFileSync() {}
        };
      }
      if (id === 'child_process') return { execFile(file, args, opts, done) { if (file === 'taskkill') taskkills.push({ args, opts, done }); }, execFileSync() { throw new Error('not found'); } };
      throw new Error('unexpected require: ' + id);
    }
  };
  sandbox.testStdin = fakeProcess.stdin;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  // Spy on breadcrumbs (a function declaration, so reassignable in the context).
  sandbox.__crumbs = crumbs;
  vm.runInContext('breadcrumb = function (op, f) { __crumbs.push({ op: op, f: f }); }', sandbox);
  return { sandbox, spawned, timers, crumbs, taskkills };
}

function connect(sandbox) {
  const ws = new EventEmitter();
  ws.protocol = 'claudes-auth-tok';
  ws.readyState = 1;
  ws.sent = [];
  ws.send = (s) => { ws.sent.push(JSON.parse(s)); };
  ws.close = () => {};
  sandbox.handleConnection(ws);
  ws.msg = (o) => ws.emit('message', JSON.stringify(o));
  return ws;
}

test('create for a live pty id is refused and leaves the existing pty untouched', () => {
  const { sandbox, spawned, crumbs } = loadSandbox();
  const a = connect(sandbox);
  const b = connect(sandbox);
  a.msg({ type: 'create', id: 100003, cmd: 'x' });
  assert.equal(spawned.length, 1);

  b.msg({ type: 'create', id: 100003, cmd: 'y' });
  assert.equal(spawned.length, 1, 'no second spawn');
  assert.equal(spawned[0].kills, 0);
  assert.deepEqual(b.sent.find((m) => m.type === 'create-refused'), { type: 'create-refused', id: 100003, reason: 'id-in-use', sameOwner: false });
  assert.ok(crumbs.some((c) => c.op === 'create-refused' && c.f.id === 100003));
});

test('write, resize and kill from a non-owner are ignored', () => {
  const { sandbox, spawned, crumbs } = loadSandbox();
  const a = connect(sandbox);
  const b = connect(sandbox);
  a.msg({ type: 'create', id: 7, cmd: 'x' });

  b.msg({ type: 'write', id: 7, data: 'rm -rf' });
  b.msg({ type: 'resize', id: 7, cols: 50, rows: 20 });
  b.msg({ type: 'kill', id: 7 });
  assert.deepEqual(spawned[0].writes, []);
  assert.deepEqual(spawned[0].resizes, []);
  assert.equal(spawned[0].kills, 0);
  assert.ok(crumbs.some((c) => c.op === 'not-owner' && c.f.id === 7 && c.f.op === 'kill'));
  assert.ok(crumbs.some((c) => c.op === 'not-owner' && c.f.id === 7 && c.f.op === 'resize'));
  assert.ok(!crumbs.some((c) => c.op === 'not-owner' && c.f.op === 'write'), 'write drops silently');

  // The owner still works.
  a.msg({ type: 'write', id: 7, data: 'ls' });
  a.msg({ type: 'resize', id: 7, cols: 50, rows: 20 });
  assert.deepEqual(spawned[0].writes, ['ls']);
  assert.deepEqual(spawned[0].resizes, [[50, 20]]);
  a.msg({ type: 'kill', id: 7 });
  assert.ok(spawned[0].kills > 0 || crumbs.some((c) => c.op === 'kill'));
});

test('reattach transfers ownership, and the old connection closing does not orphan the pty', () => {
  const { sandbox, spawned, timers } = loadSandbox();
  const a = connect(sandbox);
  const b = connect(sandbox);
  a.msg({ type: 'create', id: 9, cmd: 'x' });
  b.msg({ type: 'reattach', id: 9 });
  assert.ok(b.sent.some((m) => m.type === 'reattached'));

  a.msg({ type: 'write', id: 9, data: 'old' });
  b.msg({ type: 'write', id: 9, data: 'new' });
  assert.deepEqual(spawned[0].writes, ['new']);

  const before = timers.length;
  a.emit('close');
  assert.equal(timers.length, before, 'no orphan grace timer started');
  assert.equal(vm.runInContext('orphanBuffers.has(9) || orphanTimers.has(9)', sandbox), false);

  // Owner closing still orphans it.
  b.emit('close');
  assert.equal(vm.runInContext('orphanTimers.has(9)', sandbox), true);
});

test('create-refused says sameOwner when the requester already owns the id', () => {
  const { sandbox, spawned } = loadSandbox();
  const a = connect(sandbox);
  a.msg({ type: 'create', id: 5, cmd: 'x' });
  a.msg({ type: 'create', id: 5, cmd: 'x' });
  assert.equal(spawned.length, 1);
  assert.deepEqual(a.sent.find((m) => m.type === 'create-refused'), { type: 'create-refused', id: 5, reason: 'id-in-use', sameOwner: true });
});

test('a transferred pty leaves the previous connection per-connection count', () => {
  const { sandbox, spawned } = loadSandbox();
  const a = connect(sandbox);
  const b = connect(sandbox);
  const cap = vm.runInContext('MAX_PTYS_PER_CONNECTION', sandbox);
  for (let i = 1; i <= cap; i++) a.msg({ type: 'create', id: i, cmd: 'x' });
  assert.equal(spawned.length, cap);
  a.msg({ type: 'create', id: 9999, cmd: 'x' });
  assert.equal(spawned.length, cap, 'A is at its cap');

  b.msg({ type: 'reattach', id: 1 });
  a.msg({ type: 'create', id: 9999, cmd: 'x' });
  assert.equal(spawned.length, cap + 1, 'A can create again after transferring one');
});

test('after reattach, pty output goes only to the new owner', () => {
  const { sandbox, spawned } = loadSandbox();
  const a = connect(sandbox);
  const b = connect(sandbox);
  a.msg({ type: 'create', id: 3, cmd: 'x' });
  b.msg({ type: 'reattach', id: 3 });
  a.sent.length = 0; b.sent.length = 0;
  spawned[0].dataCbs.forEach((cb) => cb('hello'));
  assert.deepEqual(b.sent.filter((m) => m.type === 'data'), [{ type: 'data', id: 3, data: 'hello' }]);
  assert.deepEqual(a.sent.filter((m) => m.type === 'data'), []);
});

test('exit after reattach goes to the new owner and frees the id', () => {
  const { sandbox, spawned, timers } = loadSandbox();
  const a = connect(sandbox);
  const b = connect(sandbox);
  const c = connect(sandbox);
  a.msg({ type: 'create', id: 4, cmd: 'x' });
  b.msg({ type: 'reattach', id: 4 });
  a.sent.length = 0; b.sent.length = 0;
  spawned[0].exitCbs.forEach((cb) => cb({ exitCode: 0 }));
  timers.filter((t) => t.ms === 200 && !t.cleared).forEach((t) => t.fn());
  assert.equal(b.sent.filter((m) => m.type === 'exit').length, 1);
  assert.equal(a.sent.filter((m) => m.type === 'exit').length, 0);
  assert.equal(vm.runInContext('ptyOwners.has(4)', sandbox), false);

  c.msg({ type: 'create', id: 4, cmd: 'y' });
  assert.equal(spawned.length, 2, 'id is reusable after exit');
});

// Killing the chat before taskkill has walked its tree leaves taskkill nothing to walk from ("process not
// found"), and every connector that ignores its input closing runs on for good.
test('on Windows the chat is ended only after taskkill has ended its tree', () => {
  const { sandbox, spawned, taskkills } = loadSandbox({ platform: 'win32' });
  const ws = connect(sandbox);
  ws.msg({ type: 'create', id: 1, cmd: 'x', cwd: 'C:/repo' });
  ws.msg({ type: 'kill', id: 1 });
  assert.deepEqual([...taskkills[0].args], ['/PID', '1000', '/T', '/F']);
  assert.ok(taskkills[0].opts.timeout > 0, 'a stuck taskkill must not keep the chat open');
  assert.equal(spawned[0].kills, 0);
  taskkills[0].done(new Error('not found'));
  assert.equal(spawned[0].kills, 1);
});

test('a respawn waits for the old tree to go, in order, and never shows the old chat output', () => {
  const { sandbox, spawned, taskkills } = loadSandbox({ platform: 'win32' });
  const ws = connect(sandbox);
  ws.msg({ type: 'create', id: 1, cmd: 'x', cwd: 'C:/repo' });
  ws.msg({ type: 'kill', id: 1 });
  ws.msg({ type: 'create', id: 1, cmd: 'x', cwd: 'C:/repo' });
  ws.msg({ type: 'resize', id: 1, cols: 90, rows: 20 });
  ws.msg({ type: 'create', id: 2, cmd: 'x', cwd: 'C:/other' });
  assert.equal(spawned.length, 2, 'another column is not held up');
  spawned[0].dataCbs.forEach((cb) => cb('old'));
  assert.equal(ws.sent.filter((m) => m.type === 'data').length, 0);
  taskkills[0].done(null);
  assert.equal(spawned.length, 3);
  assert.deepEqual(spawned[2].resizes, [[90, 20]]);
  spawned[2].dataCbs.forEach((cb) => cb('new'));
  assert.deepEqual(ws.sent.filter((m) => m.type === 'data').map((m) => m.data), ['new']);
});

test('a respawn whose window has gone while it waited is dropped', () => {
  const { sandbox, spawned, taskkills } = loadSandbox({ platform: 'win32' });
  const ws = connect(sandbox);
  ws.msg({ type: 'create', id: 1, cmd: 'x', cwd: 'C:/repo' });
  ws.msg({ type: 'kill', id: 1 });
  ws.msg({ type: 'create', id: 1, cmd: 'x', cwd: 'C:/repo' });
  ws.readyState = 3;
  ws.emit('close');
  taskkills[0].done(null);
  assert.equal(spawned.length, 1);
});

test('off Windows a kill is immediate and needs no taskkill', () => {
  const { sandbox, spawned, taskkills } = loadSandbox();
  const ws = connect(sandbox);
  ws.msg({ type: 'create', id: 1, cmd: 'x', cwd: '/repo' });
  ws.msg({ type: 'kill', id: 1 });
  assert.equal(spawned[0].kills, 1);
  assert.equal(taskkills.length, 0);
});

// The Run tab restarts under a new column id, and the old server must have let go of its port first.
test('the same command in the same folder waits too, under any id, and its own messages wait with it', () => {
  const { sandbox, spawned, taskkills } = loadSandbox({ platform: 'win32' });
  const ws = connect(sandbox);
  ws.msg({ type: 'create', id: 1, cmd: 'npm', cwd: 'C:/repo' });
  ws.msg({ type: 'kill', id: 1 });
  ws.msg({ type: 'create', id: 2, cmd: 'npm', cwd: 'C:/repo' });
  ws.msg({ type: 'resize', id: 2, cols: 90, rows: 20 });
  ws.msg({ type: 'create', id: 3, cmd: 'npm', cwd: 'C:/other' });
  ws.msg({ type: 'create', id: 4, cwd: 'C:/repo' });
  assert.equal(spawned.length, 3, 'another folder, and a Claude chat, are not held up');
  taskkills[0].done(null);
  assert.equal(spawned.length, 4);
  assert.deepEqual(spawned[3].resizes, [[90, 20]]);
  ws.msg({ type: 'write', id: 2, data: 'x' });
  assert.deepEqual(spawned[3].writes, ['x'], 'nothing waits once it is done');
});

test('one waiting message that throws does not lose the next', () => {
  const { sandbox, spawned, taskkills } = loadSandbox({ platform: 'win32' });
  const ws = connect(sandbox);
  ws.msg({ type: 'create', id: 1, cmd: 'x', cwd: 'C:/repo' });
  ws.msg({ type: 'kill', id: 1 });
  ws.msg({ type: 'reattach', id: 1 });
  ws.msg({ type: 'create', id: 1, cmd: 'x', cwd: 'C:/repo' });
  const send = ws.send;
  ws.send = (m) => { if (m.includes('reattach-failed')) throw new Error('closing'); send(m); };
  taskkills[0].done(null);
  assert.equal(spawned.length, 2);
});

test('a chat left behind by a closed window ends its tree when its time is up', () => {
  const { sandbox, spawned, timers, taskkills } = loadSandbox({ platform: 'win32' });
  const ws = connect(sandbox);
  ws.msg({ type: 'create', id: 1, cmd: 'x', cwd: 'C:/repo' });
  ws.emit('close');
  timers.filter((t) => !t.cleared && t.ms > 60000).forEach((t) => t.fn());
  assert.equal(taskkills.length, 1);
  taskkills[0].done(null);
  assert.equal(spawned[0].kills, 1);
});
