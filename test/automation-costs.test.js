const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { costOf, addRunCost } = require('../lib/automation-costs');

const run = (more) => ({ automationId: 'a', automation: 'Daily check', projectPath: 'D:/x', day: '2027-01-31', costUsd: 0.25, ...more });

test('only the end of a run says what it cost', () => {
  assert.equal(costOf({ type: 'result', total_cost_usd: 0.1234 }), 0.1234);
  assert.equal(costOf({ type: 'result', total_cost_usd: 0 }), 0);
  for (const evt of [null, {}, { type: 'assistant', total_cost_usd: 1 }, { type: 'result' }, { type: 'result', total_cost_usd: '1' }, { type: 'result', total_cost_usd: -1 }, { type: 'result', total_cost_usd: NaN }]) assert.equal(costOf(evt), null);
});

test('a day adds up, and a run that did not say is counted as unknown and never as free', () => {
  let s = null;
  for (const costUsd of [0.1, 0.2, null, 0]) s = addRunCost(s, run({ costUsd }));
  s = addRunCost(s, run({ automationId: 'b', automation: 'Other', costUsd: 1 }));
  assert.deepEqual(s.days['2027-01-31'], [
    { automationId: 'a', automation: 'Daily check', projectPath: 'D:/x', runs: 4, unknown: 1, costUsd: 0.3 },
    { automationId: 'b', automation: 'Other', projectPath: 'D:/x', runs: 1, unknown: 0, costUsd: 1 }]);
});

test('a hundred days are kept, and a damaged file starts again', () => {
  let s = null;
  for (let i = 0; i < 120; i++) s = addRunCost(s, run({ day: new Date(Date.UTC(2027, 0, 1 + i)).toISOString().slice(0, 10) }));
  assert.equal(Object.keys(s.days).length, 100);
  assert.equal(Object.keys(s.days)[0], '2027-01-21');
  for (const bad of [undefined, null, 7, [], { days: [] }, { days: 'x' }, { days: { '2027-01-31': 'x', junk: [] } }]) assert.deepEqual(Object.keys(addRunCost(bad, run()).days), ['2027-01-31']);
});

test('wired up: a run is counted once, whatever it cost is kept with it, and a manager counts too', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(main.match(/if \(cost !== null\) child\.__costUsd = cost;/g).length, 2, 'agents and managers both listen for it');
  const done = main.slice(main.indexOf('function finalizeAgentRun('), main.indexOf('function finalizeAgentRun(') + 2600);
  assert.ok(done.indexOf('runningAgents.has(key)') < done.indexOf('runningAgents.delete(key)'), 'asked before it is forgotten');
  assert.match(done, /if \(ran\) noteRunCost\(freshAuto, costUsd\);/);
  assert.match(done, /\n {6}costUsd,\n/);
  assert.match(main, /costUsd: child\.__costUsd,/);
  assert.match(main, /if \(!startFailed\) noteRunCost\(finalAuto, /);
});

test('several left over go in together, each on its own day', () => {
  const s = [run(), run({ day: '2027-02-01', costUsd: 1 }), run({ costUsd: null })].reduce(addRunCost, null);
  assert.deepEqual([s.days['2027-01-31'][0].runs, s.days['2027-01-31'][0].unknown, s.days['2027-02-01'][0].costUsd], [2, 1, 1]);
});

test('wired up: a file that cannot be read is never written over, and nothing is counted that never started', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
  const note = main.slice(main.indexOf('function noteRunCost('), main.indexOf('function shareManagerResult('));
  assert.match(note, /readJsonOrThrow\(AUTOMATION_COSTS_FILE\)/);
  assert.doesNotMatch(note, /readJsonWithRecovery/);
  assert.ok(note.indexOf('atomicWriteJson') < note.indexOf('unsavedRunCosts.length = 0'), 'only forgotten once saved');
  assert.match(main, /runningAgents\.has\(key\) && !o\.neverStarted;/);
  assert.match(main, /neverStarted: !child\.pid,/);
  assert.match(main, /onComplete\(Object\.assign\(\{ neverStarted: !buffer \}, result\)\)/);
  assert.match(main, /neverStarted: result\.neverStarted,/);
  assert.match(main, /humanContext: parsed\.humanContext,\n\s+costUsd: /);
});
