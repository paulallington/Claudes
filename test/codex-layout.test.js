'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const CodexSpawn = require('../lib/codex-spawn');
const models = require('../lib/codex-models');
const threadId = '019fb86e-d6c5-7202-bf7c-258981429c4a';

const loadSavedChats = (() => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');
  const take = (name) => { const start = text.indexOf('function ' + name + '('); return text.slice(start, text.indexOf('\n}', start) + 2); };
  return 'var closedInPopout = null;' + take('withoutClosedChats') + take('loadSavedChats') + take('readSavedChatsInTurn') + take('withUnsavedChats') + take('inTurn') + take('savedChatId') + take('legacyRowChats');
})();

test('a queued project save preserves newer layout changes and deletions by project path', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const layouts = [{ name: 'pair', layout: { rows: [{ columns: [{ kind: 'codex', codexThreadId: threadId }] }] } }];
  const ctx = { textSettings: { applyTo: (c) => c }, readConfig: () => ({ projects: [{ path: 'a', layouts }, { path: 'b', layouts: [] }] }) };
  vm.runInNewContext(main.slice(main.indexOf('function preserveManagedSettings('),
    main.indexOf('function scheduleWriteConfig(')), ctx);
  const result = ctx.preserveManagedSettings({ projects: [
    { path: 'b', layouts: ['old'] }, { path: 'a', name: 'edited' }
  ] });
  assert.deepEqual(result.projects, [{ path: 'b', layouts: [] }, { path: 'a', name: 'edited', layouts }]);
});

test('layout restore validates semantic settings and ignores executable data in legacy Codex entries', () => {
  const col = {
    cmd: 'codex', cwd: 'D:/test', customTitle: 'Driver', codexManaged: true, codexThreadId: threadId,
    cmdArgs: [...CodexSpawn.buildCodexSpawn(null, 'read-only', { effort: 'high' }).args, 'private prompt'],
    env: { key: 'private' }, spawnTicket: 'private', codexClaimId: 'private'
  };
  const saved = CodexSpawn.codexLayoutEntry(col);
  assert.equal(JSON.stringify(saved).includes('private'), false);
  assert.equal(saved.codexThreadId, threadId);
  const spec = CodexSpawn.buildCodexLayoutRestore(saved, 'D:/', models);
  assert.deepEqual(spec.args, col.cmdArgs.slice(0, -1));
  assert.equal(spec.opts.codexThreadId, threadId);
  assert.equal(spec.opts.cwd, col.cwd);
  assert.equal(spec.opts.title, col.customTitle);
  const legacy = CodexSpawn.buildCodexLayoutRestore({ cmd: 'codex', cmdArgs: ['-a', 'on-request',
    '-s', 'workspace-write', '--model', 'bad', '--remote', 'bad'], env: col.env }, 'D:/', models);
  assert.deepEqual(legacy.args, CodexSpawn.codexApprovalArgs('auto'));
  assert.equal(legacy.opts.env, undefined);
  assert.equal(legacy.opts.codexThreadId, undefined);
});

test('a layout starts fresh when another workspace owns the thread or keeps it for Retry', () => {
  const entry = { kind: 'codex', codexThreadId: threadId, title: 'Driver', codexPreset: 'read-only' };
  for (const field of ['codexThreadId', 'codexRetryThreadId']) {
    const columns = new Map([[1, {}], [2, { workspaceId: 'other', [field]: threadId }]]);
    const fresh = CodexSpawn.buildCodexLayoutRestore(entry, 'D:/project', models, columns.values());
    assert.equal(fresh.opts.codexThreadId, undefined);
    assert.equal(fresh.opts.title, entry.title);
    assert.deepEqual(fresh.args, CodexSpawn.codexApprovalArgs('read-only'));
    columns.delete(2);
    const resume = CodexSpawn.buildCodexLayoutRestore(entry, 'D:/project', models, columns.values());
    assert.equal(resume.opts.codexThreadId, threadId);
  }
});

test('layout restore waits for the session load and then replaces the restored columns', async () => {
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');
  const state = { rows: [], restoringLayout: true };
  const actions = [];
  let finish;
  state.restorePromise = new Promise(resolve => { finish = resolve; }).then(() => {
    state.rows.push({ columnIds: [1] });
    state.restoringLayout = false;
    state.restorePromise = null;
  });
  const ctx = {
    activeProjectKey: 'project', config: { activeProjectIndex: 0, projects: [{ path: 'project' }] },
    stateKey: k => k, getActiveState: () => state, projectStates: new Map([['project', state]]),
    window: { CodexSpawn }, allColumns: new Map(), codexRestoreModels: () => models,
    removeColumn: id => actions.push(id), addRowToProject() {}, addColumn: () => actions.push('spawn'),
    persistSessions: () => actions.push('save')
  };
  const start = renderer.indexOf('async function restoreLayout(');
  vm.runInNewContext(renderer.slice(start, renderer.indexOf('\n}', start) + 2), ctx);
  const restore = ctx.restoreLayout('project', { rows: [{ columns: [{}] }] });
  assert.deepEqual(actions, []);
  finish();
  await restore;
  assert.deepEqual(actions, [1, 'spawn', 'save']);
});

test('a rejected session load logs the failure and releases both restore guards', async () => {
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');
  const state = {}, errors = [], toasts = [], failure = Error('load failed');
  const ctx = {
    persistChain: new Map(), unsavedChats: new Map(), stateKey: k => k, projectStates: new Map([['project', state]]),
    window: { electronAPI: { loadSessions: async () => { throw failure; } } },
    console: { error: (...args) => errors.push(args) }, showToast: message => toasts.push(message)
  };
  const start = renderer.indexOf('function restoreSessions(');
  vm.runInNewContext(renderer.slice(start, renderer.indexOf('// Strip args that', start)) + loadSavedChats, ctx);
  await ctx.restoreSessions('project', null);
  assert.equal(errors.length, 1);
  assert.ok(errors[0].includes(failure));
  assert.equal(toasts.length, 1);
  assert.equal(state.restoringLayout, false);
  assert.equal(state.restorePromise, null);
});

test('explicit Spawn waits for an unopened workspace to load saved columns without an extra default', async () => {
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');
  const state = { columns: new Map(), rows: [] };
  const loads = [], saves = [], starts = [];
  const ctx = {
    persistChain: new Map(), unsavedChats: new Map(), stateKey: k => k, projectStates: new Map([['project', state]]), config: { projects: [{path:'project'}] },
    window: { CodexSpawn, electronAPI: { loadSessions: () => new Promise(r => loads.push(r)) } },
    buildSpawnArgs: () => [], ensureCodexCatalog() {}, codexRestoreModels: () => models,
    addColumn() { throw Error('unexpected default'); },
    addRowToProject(s) { const row = {}; s.rows.push(row); return row; },
    spawnCodexColumn(cwd, row, spec) { starts.push(spec.opts.codexThreadId); },
    persistSessions() { saves.push(starts.slice()); }, applyLayoutRatios() {}, removeRowIfEmpty() {}
  };
  const start = renderer.indexOf('function restoreSessions(');
  vm.runInNewContext(renderer.slice(start, renderer.indexOf('// Strip args that', start)) + loadSavedChats, ctx);
  const first = ctx.restoreSessions('project', null, true);
  const duplicate = ctx.restoreSessions('project', null, true);
  await null;
  assert.equal(loads.length, 1);
  assert.ok(state.restoringLayout);
  loads.shift()({ sessions: [{ kind: 'codex', codexThreadId: threadId }] });
  await Promise.all([first, duplicate]);
  assert.deepEqual(saves, [[threadId]]);
  assert.equal(state.restoringLayout, false);
  const empty = ctx.restoreSessions('project', null, true);
  await null;
  loads.shift()({sessions: []});
  await empty;
  assert.deepEqual(starts, [threadId]);
});
