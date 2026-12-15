'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');
const CodexSpawn = require('../lib/codex-spawn');

test('plain Spawn uses project defaults, keeps the chosen workspace and isolates Codex from Claude settings', async () => {
  const launches = [];
  const project = { path: 'D:/project', activeWorkspaceId: 'ws', spawnOptions: {
    defaultAgent: 'codex', codexApprovalMode: 'read-only', codexEffort: 'high', worktree: 'fix'
  }};
  const ctx = {
    activeProjectKey: project.path, config: { projects: [project], activeProjectIndex: 0 },
    optWorktree: { value: 'fix' }, optModel: { value: 'opus' }, codexPresent: true,
    window: { CodexSpawn, electronAPI: { resolveWorktree: async () => ({ kind: 'cwd', path: 'D:/project/fix' }) } },
    ensureCodexCatalog: async () => {}, codexRestoreModels: () => require('../lib/codex-models'),
    spawnCodexColumn(...args) { launches.push(args); }, addColumn(...args) { launches.push(args); },
    spawnOpts: opts => ({ ...opts, profileId: 'claude' }), buildSpawnArgs: () => ['--model','opus'],
    getActiveState: () => project
  };
  vm.runInNewContext(renderer.slice(renderer.indexOf('async function spawnFromOptions('),
    renderer.indexOf("btnAdd.addEventListener('click'", renderer.indexOf('async function spawnFromOptions('))), ctx);
  await ctx.spawnFromOptions(() => 'row');
  const [cwd, row, spec, opts] = launches[0];
  assert.equal(cwd, 'D:/project/fix');
  assert.equal(row, 'row');
  assert.deepEqual(spec.args, CodexSpawn.buildCodexSpawn(cwd, 'read-only', { effort: 'high' }).args);
  assert.equal(opts.columnOpts.workspaceId, 'ws');
  assert.equal(opts.columnOpts.profileId, undefined);
  await ctx.spawnFromOptions(null, 'claude');
  assert.equal(launches[1][2].profileId, 'claude');
  delete project.spawnOptions.defaultAgent;
  await ctx.spawnFromOptions(null);
  assert.equal(launches[2][2].profileId, 'claude');
});

test('Codex starts in the project folder when a worktree name has yet to be created', async () => {
  const project = { path: 'D:/project', spawnOptions: { defaultAgent: 'codex', worktree: 'future' } };
  const messages = [], launches = [];
  const ctx = {
    activeProjectKey: project.path, config: { projects: [project], activeProjectIndex: 0 },
    getActiveState: () => project, optWorktree: { value: 'future' }, codexPresent: true,
    window: { CodexSpawn, electronAPI: { resolveWorktree: async () => ({ kind: 'flag', name: 'future' }) } },
    ensureCodexCatalog() {}, codexRestoreModels: () => require('../lib/codex-models'),
    showToast: message => messages.push(message), spawnCodexColumn: cwd => launches.push(cwd)
  };
  const start = renderer.indexOf('async function spawnFromOptions(');
  vm.runInNewContext(renderer.slice(start, renderer.indexOf("btnAdd.addEventListener('click'", start)), ctx);
  await ctx.spawnFromOptions(null);
  await ctx.spawnFromOptions(null, 'codex', { project });
  assert.deepEqual(launches, [project.path, project.path]);
  assert.equal(messages.length, 2);
  assert.match(messages[0], /worktree.*project folder/i);
});

test('shortcut and palette use plain Claude options unless the project defaults to Codex', async () => {
  const project = { path: 'p', spawnOptions: { worktree: 'future', bare: true } };
  const calls = [];
  const ctx = {
    activeProjectKey: 'p', config: { projects: [project], activeProjectIndex: 0 },
    getActiveState: () => project, spawnOpts: () => ({ profileId: 'chosen' }),
    addColumn: (...args) => calls.push(args), spawnFromOptions: (...args) => calls.push(args)
  };
  const start = renderer.indexOf('async function spawnProjectDefault(');
  assert.notEqual(start, -1);
  vm.runInNewContext(renderer.slice(start, renderer.indexOf('\n}', start) + 2), ctx);
  await ctx.spawnProjectDefault();
  project.spawnOptions.defaultAgent = 'codex';
  await ctx.spawnProjectDefault();
  assert.deepEqual(calls, [[null, null, { profileId: 'chosen' }], [null, 'codex']]);
});

test('remembering a background column clears the previous focus without taking window focus', () => {
  const classes = new Set(['focused']);
  const ctx = { allColumns: new Map([[1, { element: { classList: { remove: name => classes.delete(name) } } }]]),
    lastFocusedColumnId: 3 };
  const state = { focusedColumnId: 1 };
  const start = renderer.indexOf('function rememberFocusedColumn(');
  vm.runInNewContext(renderer.slice(start, renderer.indexOf('\n}', start) + 2), ctx);
  ctx.rememberFocusedColumn(state, 2);
  assert.equal(classes.size, 0);
  assert.equal(state.focusedColumnId, 2);
  assert.equal(ctx.lastFocusedColumnId, 3);
});

test('the Project default picker keeps mouse events inside the Spawn dropdown', () => {
  const listeners = {};
  const ctx = { optDefaultAgent: { addEventListener(type, handler) { listeners[type] = handler; } },
    onSpawnOptionChanged() {} };
  const start = renderer.indexOf('optDefaultAgent.addEventListener(');
  vm.runInNewContext(renderer.slice(start, renderer.indexOf('optPermissionMode.addEventListener(', start)), ctx);
  for (const type of ['mousedown', 'click']) {
    let stopped = false;
    listeners[type]({ stopPropagation() { stopped = true; } });
    assert.equal(stopped, true);
  }
});

test('Broadcast includes live Claude and Codex columns but skips commands, diffs, disconnected and exited agents', () => {
  const start = renderer.indexOf('function broadcastAgent(');
  const ctx = {};
  assert.notEqual(start, -1);
  vm.runInNewContext(renderer.slice(start, renderer.indexOf('\n}', start) + 2), ctx);
  assert.equal(ctx.broadcastAgent({}), 'Claude');
  assert.equal(ctx.broadcastAgent({ cmd: 'codex' }), 'Codex');
  for (const col of [{ cmd: 'shell' }, { isDiff: true }, { cmd: 'codex', codexRetryThreadId: 'saved' },
      { cmd: 'codex', activityState: 'exited' }, { activityState: 'exited' }, null]) {
    assert.equal(ctx.broadcastAgent(col), null);
  }
});
