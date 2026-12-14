'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

// Loads pty-server.js into a vm sandbox with a fake node-pty so connections can
// be driven through handleConnection() without spawning anything.
function loadSandbox() {
  const fakeProcess = new EventEmitter();
  fakeProcess.env = { PTY_AUTH_TOKEN: 'tok' };
  fakeProcess.platform = 'linux';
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
  const fakePty = {
    spawn() {
      const p = {
        pid: 1000 + spawned.length,
        dataCbs: [], exitCbs: [], writes: [], resizes: [], kills: 0,
        onData(cb) { p.dataCbs.push(cb); return { dispose() {} }; },
        onExit(cb) { p.exitCbs.push(cb); return { dispose() {} }; },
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
      if (id === 'child_process') return { execFile() {}, execFileSync() { throw new Error('not found'); } };
      throw new Error('unexpected require: ' + id);
    }
  };
  sandbox.testStdin = fakeProcess.stdin;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  // Spy on breadcrumbs (a function declaration, so reassignable in the context).
  sandbox.__crumbs = crumbs;
  vm.runInContext('breadcrumb = function (op, f) { __crumbs.push({ op: op, f: f }); }', sandbox);
  return { sandbox, spawned, timers, crumbs };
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
  assert.deepEqual(b.sent.find((m) => m.type === 'create-refused'), { type: 'create-refused', id: 100003, reason: 'id-in-use' });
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
