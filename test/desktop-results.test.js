const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { addDesktopResult } = require('../lib/desktop-results');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');
const cut = (text, from, to) => { const s = text.indexOf(from); assert.ok(s >= 0, from); return text.slice(s, text.indexOf(to, s) + to.length); };
const run = (more) => ({ automationId: 'a', automation: 'Daily check', agent: 'Checker', status: 'completed', summary: 'All fine', finishedAt: '2026-12-24T09:00:00.000Z', ...more });

test('the newest comes first, fifty are kept, and a damaged file starts again', () => {
  let store = null;
  for (let i = 0; i < 60; i++) store = addDesktopResult(store, run({ summary: 'run ' + i }));
  assert.equal(store.results.length, 50);
  assert.equal(store.results[0].summary, 'run 59');
  for (const bad of [undefined, null, [], 7, { results: 'x' }]) assert.equal(addDesktopResult(bad, run()).results.length, 1);
});

test('it says when a run needs a person: something found, a failure, or a manager asking', () => {
  const needs = (more) => addDesktopResult(null, run(more)).results[0];
  assert.equal(needs().needsYou, false);
  assert.equal(needs({ needsYou: true }).needsYou, true);
  assert.deepEqual([needs({ status: 'error', error: 'Exit code: 1' }).needsYou, needs({ status: 'error', error: 'Exit code: 1' }).error], [true, 'Exit code: 1']);
  assert.deepEqual(needs({ items: ['Plain', { summary: 'Object', detail: 'not shared' }, { summary: ' ' }, null, 7] }).items, ['Plain', 'Object']);
  assert.equal(needs({ items: [{}, null] }).needsYou, false);
});

test('what a manager did well is not a failure', () => {
  const written = (status, more) => share({ id: 'a', name: 'x', shareResults: true, manager: { lastRunStatus: status } }, false, 'Manager', more)[0].results[0];
  for (const ok of ['resolved', 'acted']) assert.deepEqual([written(ok).needsYou, written(ok).status, written(ok).error], [false, 'completed', null], ok);
  assert.deepEqual([written('escalated', { needsHuman: true, humanContext: 'Look at this' }).needsYou, [...written('escalated', { needsHuman: true, humanContext: 'Look at this' }).items]], [true, ['Look at this']]);
  assert.deepEqual([written('error').needsYou, written('error').status, written('error').error], [true, 'error', 'Manager stopped early']);
  assert.equal(share({ id: 'a', name: 'x', shareResults: true }, false, 'Manager').length, 0);
  const run = cut(read('main.js'), 'async function runManager(', '\nconst pipelineCompleteTimers');
  assert.match(run, /child\.on\('close'[\s\S]*if \(!startFailed\) shareManagerResult\(finalAuto, parsed\);/);
  assert.match(run, /child\.on\('error'[^\n]*\n\s*startFailed = true;/); // 'close' comes after it
});

test('a result says which run it came from', () => {
  const r = addDesktopResult(null, run({ agentId: 'agent_1', startedAt: '2026-12-25T09:05:00.123Z', sessionId: 's' })).results[0];
  assert.deepEqual([r.agentId, r.startedAt, r.sessionId], ['agent_1', '2026-12-25T09:05:00.123Z', 's']);
  assert.deepEqual([addDesktopResult(null, run()).results[0].agentId], [null]);
  assert.match(cut(read('main.js'), 'function finalizeAgentRun(', '\n}'), /shareResult\(freshAuto, \{[^}]*agentId: agentId, startedAt: o\.startedAt, sessionId: o\.sessionId/);
});

test('long text is cut short', () => {
  const r = addDesktopResult(null, run({ summary: 'x'.repeat(9000), items: Array(40).fill('y'.repeat(900)) })).results[0];
  assert.deepEqual([r.summary.length, r.items.length, r.items[0].length], [2000, 20, 300]);
});

// The real shareResult from main.js.
function share(automation, broken, manager, more) {
  const written = [];
  const ctx = { addDesktopResult, DESKTOP_RESULTS_FILE: 'file', console: { error() {} }, ensureConfigDir() {},
    readJsonWithRecovery: () => { if (broken) throw Error('locked'); return { data: null }; }, atomicWriteJson: (f, d) => written.push(d) };
  vm.runInNewContext(cut(read('main.js'), 'function shareResult(', '\n}'), ctx);
  vm.runInNewContext(cut(read('main.js'), 'function shareManagerResult(', '\n}'), ctx);
  if (manager) ctx.shareManagerResult(automation, { summary: 'Done', ...more });
  else ctx.shareResult(automation, { agent: 'Checker', status: 'completed', finishedAt: 'now', items: [] });
  return written;
}

test('only a ticked automation is shared, and a problem with the file never stops a run finishing', () => {
  assert.equal(share({ id: 'a', name: 'Daily check', shareResults: true, projectPath: 'D:/x' })[0].results[0].automation, 'Daily check');
  for (const off of [undefined, false, null, 'true']) assert.equal(share({ id: 'a', name: 'x', shareResults: off }).length, 0);
  assert.equal(share({ id: 'a', name: 'x', shareResults: true }, true).length, 0);
});

test('the box is off unless ticked, is saved for new and existing automations, and both kinds of run use it', () => {
  const main = read('main.js'), renderer = read('renderer.js');
  assert.match(main, /shareResults: config\.shareResults === true/);
  assert.match(cut(main, "ipcMain.handle('automations:update'", '\n});'), /safeFields = \[[^\]]*'shareResults'/);
  assert.match(read('index.html'), /<input type="checkbox" id="automation-share-results">/);
  assert.match(renderer, /getElementById\('automation-share-results'\)\.checked = !!existingAutomation && existingAutomation\.shareResults === true;/);
  assert.equal(renderer.split('shareResults: automationShareResults').length, 3);
  assert.match(cut(main, 'function finalizeAgentRun(', '\n}'), /shareResult\(freshAuto, /);
  assert.equal(main.split(/shareResult\(/).length - 1, 4); // itself, an agent's run, a manager's, and a manager that couldn't start
});
