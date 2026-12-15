'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');
const threadId = '0198f064-8ec4-7a21-82db-0cc0f67c9612';

function fixture() {
  const alerts = [], animations = [], dots = [];
  const col = {
    cmd: 'codex', codexManaged: true, codexThreadId: threadId, hasUserInput: false,
    terminal: { write() {} }, projectKey: 'test', workspaceId: null
  };
  const ctx = {
    allColumns: new Map([[1, col]]), activityTimers: new Map(), resizeSuppressed: new Set(),
    window: {
      CodexSpawn: require('../lib/codex-spawn'),
      CodexThreadState: require('../lib/codex-thread-state'),
      Clawd: { setColumnAnimation: (_, anim) => animations.push(anim) },
      electronAPI: { flashFrame: () => alerts.push(col.activityState) }
    },
    ACTIVITY_IDLE_MS: 3000, setTimeout: fn => fn, clearTimeout() {},
    document: { hasFocus: () => false }, notifSettings: { taskbar: true },
    updateSidebarActivity() {}, updateActivityIndicator() { dots.push(col.activityState); },
    clearColumnFlash() {}, showCtxMeterPlaceholder() {}
  };
  for (const name of ['handleColumnData', 'setColumnActivity', 'notifyAttentionNeeded',
    'applyCodexThreadState', 'handleCodexThreadState', 'startCodexThreadState', 'updateColumnDeltaFromTokens']) {
    const start = renderer.indexOf('function ' + name + '(');
    assert.notEqual(start, -1);
    vm.runInNewContext(renderer.slice(start, renderer.indexOf('\n}', start) + 2), ctx);
  }
  const push = (status, extra) => ctx.handleCodexThreadState({ threadId, status, ...extra });
  return { col, ctx, push, alerts, animations, dots };
}

test('managed activity ignores terminal guesses and alerts once per native transition without keystrokes', async () => {
  const { col, ctx, push, alerts, animations, dots } = fixture();
  col.codexManaged = false;
  ctx.setColumnActivity(1, 'working');
  assert.ok(ctx.activityTimers.has(1));
  col.codexManaged = true;
  push('idle');
  assert.deepEqual(alerts, []);
  ctx.window.electronAPI.codexGetThreadState = async () => ({ threadId, status: 'idle' });
  ctx.startCodexThreadState(1);
  push('running');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(col.activityState, 'working');
  assert.equal(ctx.activityTimers.size, 0);
  push('idle');
  push('idle');
  assert.deepEqual(alerts, ['waiting']);
  col.hasUserInput = true;
  push('running');
  ctx.handleColumnData(1, 'Do you want to proceed');
  assert.equal(col.activityState, 'working');
  push('needs-input');
  ctx.handleColumnData(1, 'A lengthy screen redraw');
  push('needs-input');
  push('running');
  push('error');
  push('error');
  assert.deepEqual(alerts, ['waiting', 'attention', 'attention']);
  assert.deepEqual(dots, ['working', 'waiting', 'working', 'waiting', 'working', 'attention', 'working', 'attention']);
  assert.deepEqual(animations, ['idle', 'thinking', 'idle', 'thinking', 'notification', 'thinking', 'confused']);
  ctx.setColumnActivity(1, 'exited');
  push('running');
  assert.equal(col.activityState, 'exited');
  col.codexManaged = false;
  col.activityState = 'idle';
  push('needs-input');
  ctx.handleColumnData(1, 'A lengthy screen redraw');
  assert.equal(col.activityState, 'working');
  assert.ok(ctx.activityTimers.has(1));
});

test('Codex context growth uses the first token sample and rebases after compaction', () => {
  const { col, push } = fixture();
  col.deltaSessionEl = { removeAttribute() {}, setAttribute() {} };
  const tokens = usedTokens => ({ context: { usedTokens } });
  push('running', tokens(100));
  push('running', tokens(600));
  assert.equal(col.deltaSessionEl.textContent, '\u0394 500');
  push('running', { ...tokens(600), compactedAt: 220 });
  push('running', { ...tokens(300), compactedAt: 220 });
  push('running', { ...tokens(350), compactedAt: 220 });
  assert.equal(col.deltaSessionEl.textContent, '\u0394 50');
});

test('Claude hooks cannot select a Codex column on a shared project', () => {
  const ctx = { allColumns: new Map([[1, { cmd: 'codex', projectKey: 'sample', sessionId: 'stale' }]]) };
  const start = renderer.indexOf('function clawdResolveHookColumnEx(');
  vm.runInNewContext(renderer.slice(start, renderer.indexOf('\n}', start) + 2), ctx);
  assert.equal(ctx.clawdResolveHookColumnEx({ cwd: 'sample', session_id: 'stale' }).colId, null);
  ctx.allColumns.set(2, { projectKey: 'sample' });
  assert.equal(ctx.clawdResolveHookColumnEx({ cwd: 'sample' }).colId, 2);
});

test('hook filters load in the sandboxed renderer without a CommonJS module', () => {
  const ctx = { window: {} };
  for (const name of ['voice-background', 'stale-hooks']) {
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'lib', name + '.js'), 'utf8'), ctx);
  }
  assert.equal(typeof ctx.window.VoiceBackground.shouldDropBackgroundEvent, 'function');
  assert.equal(typeof ctx.window.StaleHooks.shouldFlagStaleHooks, 'function');
});
