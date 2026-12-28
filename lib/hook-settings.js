'use strict';
// Reads and writes Claudes' own hooks in each profile's settings.json. Every profile's file is changed by itself: only our commands in it
// are touched, and nothing is copied over from another profile. What a command of ours is, is decided in lib/dev-hook-policy.js.
const fs = require('fs');
const path = require('path');
const policy = require('./dev-hook-policy');

// Writes over what's there, in the same file, so links to it, its owner and who can read it stay as they were, and no copy with our token
// in it is ever left about. The room is claimed first: with the disk full nothing has been written over yet. If it still goes wrong part
// of the way through, what was there goes back.
function replace(file, text) {
  let fd;
  try { fd = fs.openSync(file, 'r+'); }
  catch (err) { if (err.code !== 'ENOENT') throw err; fs.writeFileSync(file, text, { encoding: 'utf8', mode: 0o600 }); return; }
  const put = (bytes) => { for (let at = 0; at < bytes.length;) at += fs.writeSync(fd, bytes, at, bytes.length - at, at); };
  try {
    const was = fs.readFileSync(fd), now = Buffer.from(text, 'utf8');
    try {
      if (now.length > was.length) put(Buffer.concat([was, Buffer.alloc(now.length - was.length, ' ')])); // still the same JSON to anybody reading it
      put(Buffer.concat([now, Buffer.alloc(Math.max(0, was.length - now.length), ' ')]));
      fs.ftruncateSync(fd, now.length);
      fs.fsyncSync(fd);
    } catch (err) { put(was); fs.ftruncateSync(fd, was.length); throw err; }
  } finally { fs.closeSync(fd); }
}

// homes() gives [{ name, file }], Primary first, afresh each time because profiles come and go.
function createHookSettings({ homes, events, removedEvents, sentinel, log = () => {} }) {
  const opts = { events, removedEvents, sentinel };
  const before = new Map(); // file -> the command that was there when this run took the hooks over

  // undefined when there's no file. Throws when it can't be read or isn't JSON.
  function read(file) {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); }
    catch (err) { if (err && err.code === 'ENOENT') return undefined; throw err; }
    return JSON.parse(raw);
  }
  // Runs `change` on one file and writes it only if something in it is different.
  function edit(file, change, create) {
    let data = read(file);
    if (data === undefined) { if (!create) return undefined; data = {}; }
    const was = JSON.stringify(data);
    const result = change(data);
    if (JSON.stringify(data) !== was) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      replace(file, JSON.stringify(data, null, 2));
    }
    return result;
  }
  // The same change in each of `list`, whatever happens to the others. Returns the names it failed for.
  function each(list, change, create) {
    const failed = [];
    list.forEach((h) => {
      try { edit(h.file, change, create); }
      catch (err) { log('could not change hooks for ' + h.name + ': ' + (err && err.message)); failed.push(h.name); }
    });
    return failed;
  }
  function take(data) {
    const removed = policy.removeClaudesHooks(data, events.concat(removedEvents), sentinel);
    if (removed && data.hooks && Object.keys(data.hooks).length === 0) delete data.hooks;
    return removed;
  }

  // Primary decides, so a failure there is thrown and no other profile is touched.
  function connect(wanted) {
    const [primary, ...rest] = homes();
    const r = edit(primary.file, (d) => policy.connectClaudesHooks(d, wanted, opts), true);
    return Object.assign({}, r, { failed: each(rest, (d) => policy.connectClaudesHooks(d, wanted, opts), true) });
  }
  function disconnect() {
    const [primary, ...rest] = homes();
    const removed = edit(primary.file, take) || 0;
    return { removed, failed: each(rest, take) };
  }

  // At start-up: every command of ours points at `wanted`. A profile that missed a Connect or a Disconnect is brought into line with
  // Primary here. When Primary can't be read nothing is known, so the others only have their address put right.
  function sync(wanted) {
    const [primary, ...rest] = homes();
    const repoint = (file) => (d) => {
      const was = policy.claudesCommands(d, sentinel)[0];
      if (was && was !== wanted && !before.has(file)) before.set(file, was);
      return policy.repointClaudesHooks(d, wanted, opts);
    };
    const failed = [];
    let state = 'unknown';
    try {
      const done = edit(primary.file, (d) => {
        const r = repoint(primary.file)(d);
        const has = (ev) => !!d && !!d.hooks && Array.isArray(d.hooks[ev]) && d.hooks[ev].some((g) => policy.hasClaudesCommand(g, sentinel));
        state = events.every(has) ? 'on' : policy.claudesCommands(d, sentinel).length ? 'part' : 'off';
        return r;
      });
      if (done) log('sync: ' + JSON.stringify(done));
    } catch (err) {
      log('could not sync hooks for ' + primary.name + ': ' + (err && err.message));
      if (!(err instanceof SyntaxError)) failed.push(primary.name); // a file that isn't JSON is left alone, as it always was
    }
    rest.forEach((h) => {
      failed.push(...each([h], (d) => {
        repoint(h.file)(d);
        if (state === 'on') policy.connectClaudesHooks(d, wanted, opts);
        else if (state === 'off') take(d);
      }, state === 'on'));
    });
    return { failed };
  }

  // A dev run hands back what it took over, one profile at a time and only where our port is still in it. What was there before goes back,
  // unless that was a dev run's own address left behind by a crash, or nothing was: then it's `fallback`.
  function handBack(port, devPort, fallback) {
    const failed = [];
    let restored = 0;
    homes().forEach((h) => {
      failed.push(...each([h], (d) => {
        const mine = policy.claudesCommands(d, sentinel);
        if (!mine.length || !mine.every((c) => policy.portOf(c) === port)) return;
        const was = before.get(h.file);
        const back = was && policy.portOf(was) !== devPort && policy.portOf(was) !== port ? was : fallback;
        if (!back) return;
        policy.repointClaudesHooks(d, back, opts);
        restored++;
      }));
    });
    return { restored, failed };
  }

  return { connect, disconnect, sync, handBack };
}

module.exports = { createHookSettings };
