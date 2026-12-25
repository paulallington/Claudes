const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { addPlanLimits } = require('../lib/plan-limits-file');

const AT = 1_800_000_000_000;
const claude = { five_hour: { utilization: 41.6, resets_at: '2027-01-15T10:00:00Z' }, seven_day: { utilization: 80, resets_at: null }, seven_day_opus: { utilization: 5 }, account: 'SECRET' };

test('keeps how much is used and when it starts again, and nothing else', () => {
  assert.deepEqual(addPlanLimits(null, 'claude', claude, AT), { version: 1, claude: { at: AT,
    session: { used: 42, resetsAt: '2027-01-15T10:00:00Z' }, week: { used: 80, resetsAt: null }, models: [{ name: 'Opus', used: 5, resetsAt: null }] } });
});

test('Claude and Codex are kept side by side, and either can be missing a window', () => {
  const both = addPlanLimits(addPlanLimits(null, 'claude', claude, AT), 'codex', { five_hour: null, seven_day: { utilization: 7, resets_at: 'x'.repeat(99) } }, AT + 5);
  assert.deepEqual(both.codex, { at: AT + 5, session: null, week: { used: 7, resetsAt: null } });
  assert.equal(both.claude.at, AT);
});

test('a model with a weekly limit of its own, such as Fable, is kept beside the general one', () => {
  const fable = { kind: 'weekly_scoped', percent: 60, percent_precise: 61.4, resets_at: '2027-01-15T10:00:00Z', scope: { model: { display_name: 'Fable' } }, secret: 1 };
  const got = addPlanLimits(null, 'claude', { ...claude, limits: [fable, { kind: 'weekly_all', percent: 80 }] }, AT);
  assert.deepEqual(got.claude.models, [{ name: 'Fable', used: 61, resetsAt: '2027-01-15T10:00:00Z' }, { name: 'Opus', used: 5, resetsAt: null }]);
  assert.deepEqual(addPlanLimits(got, 'codex', {}, AT).claude, got.claude);
  const odd = { claude: { at: AT, models: ['x', null, { name: 5, used: 1 }, { name: 'Fable', used: 'x' }, { name: 'Fable', used: 7, secret: 1 }] } };
  assert.deepEqual(addPlanLimits(odd, 'codex', {}, AT).claude.models, [{ name: 'Fable', used: 7, resetsAt: null }]);
  assert.deepEqual(addPlanLimits({ claude: { at: AT, models: 'x' } }, 'codex', {}, AT).claude, { at: AT, session: null, week: null });
});

const own = (name, percent) => ({ kind: 'weekly_scoped', percent, scope: { model: { display_name: name } } });
const names = (store) => (store.claude.models || []).map((m) => m.name + ' ' + m.used);

test('Opus and Sonnet are there however the answer gives them, and once each', () => {
  const say = (data) => names(addPlanLimits(null, 'claude', data, AT));
  assert.deepEqual(say({ seven_day_opus: {}, limits: [own('Opus', 9)] }), ['Opus 9']);
  assert.deepEqual(say({ seven_day_opus: { utilization: 9 }, seven_day_sonnet: { utilization: 3 }, limits: [own('Opus', 9)] }), ['Opus 9', 'Sonnet 3']);
  assert.deepEqual(say(null), []);
});

test('a reset time that no clock could show is left out', () => {
  const say = (resets_at) => addPlanLimits(null, 'claude', { five_hour: { utilization: 1, resets_at } }, AT).claude.session.resetsAt;
  for (const bad of ['2027-01-15T25:99:00Z', '2027-13-01T10:00:00Z', '2027-01-15T10:00:61Z', '2027-01-15T::::::Z']) assert.equal(say(bad), null, bad);
  for (const good of ['2027-01-15T10:00:00Z', '2027-01-15T10:00:00.123456+00:00']) assert.equal(say(good), good);
});

test('a model given twice keeps whichever reset time there is', () => {
  const resets_at = '2027-01-15T10:00:00Z';
  const say = (data) => addPlanLimits(null, 'claude', data, AT).claude.models;
  assert.deepEqual(say({ seven_day_opus: { utilization: 9, resets_at }, limits: [own('Opus', 9)] }), [{ name: 'Opus', used: 9, resetsAt: resets_at }]);
  assert.deepEqual(say({ seven_day_opus: { utilization: 9 }, limits: [{ ...own('Opus', 9), resets_at }] }), [{ name: 'Opus', used: 9, resetsAt: resets_at }]);
});

test('only something that looks like a model name gets in, only for Claude, and only a few', () => {
  const many = [own('someone@example.com', 1), own('someone.with.a.long.name@example.com', 1), own('<b>x</b>', 1), own('Fable', 2), own('fable', 3), ...Array.from({ length: 50 }, (_, i) => own('Model ' + i, i))];
  const got = addPlanLimits(null, 'claude', { limits: many }, AT);
  assert.deepEqual(names(got), ['Fable 2', 'Model 0 0', 'Model 1 1', 'Model 2 2', 'Model 3 3', 'Model 4 4']);
  assert.equal(addPlanLimits(null, 'codex', { limits: many }, AT).codex.models, undefined);
  const edited = { claude: { at: AT, models: [{ name: 'someone@example.com', used: 1 }] }, codex: { at: AT, models: [{ name: 'Fable', used: 1 }] } };
  assert.equal(addPlanLimits(edited, 'codex', {}, AT - 1).claude.models, undefined);
  assert.equal(addPlanLimits(edited, 'claude', {}, AT + 1).codex.models, undefined);
});

test('a damaged file or a strange answer does no harm', () => {
  for (const store of [undefined, 'x', [], { claude: 'x', other: 1 }]) assert.deepEqual(Object.keys(addPlanLimits(store, 'codex', {}, AT)), ['version', 'codex']);
  assert.equal(addPlanLimits(null, 'claude', { five_hour: { utilization: 'NaN' }, seven_day: { utilization: 250 } }, AT).claude.week.used, 100);
});

test('only our own fields are carried over, and a late older answer changes nothing', () => {
  const store = { claude: { at: AT, secret: 1, session: { used: 900, resetsAt: 'soon', secret: 1 }, week: [] } };
  assert.deepEqual(addPlanLimits(store, 'codex', {}, AT).claude, { at: AT, session: { used: 100, resetsAt: null }, week: null });
  const newer = addPlanLimits(null, 'claude', claude, AT + 500);
  assert.deepEqual(addPlanLimits(newer, 'claude', { five_hour: { utilization: 1 } }, AT), newer);
  assert.equal(addPlanLimits(newer, 'claude', claude, AT - 3600000).claude.at, AT - 3600000); // the clock was put right
});

test('wired up: written after each fresh answer, for the main subscription only, and never in the way', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /if \(profile\.isPrimary\) savePlanLimits\('claude', data, now\);/);
  assert.match(main, /savePlanLimits\('codex', data, now\);/);
  assert.match(main, /function savePlanLimits\([\s\S]{0,120}try \{/);
});
