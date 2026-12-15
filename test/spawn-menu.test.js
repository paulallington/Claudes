'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const M = require('../lib/spawn-menu');

test('initialAgent: starts on the project default, Claude when Codex is missing', () => {
  assert.strictEqual(M.initialAgent('codex', true), 'codex');
  assert.strictEqual(M.initialAgent('claude', true), 'claude');
  assert.strictEqual(M.initialAgent('codex', false), 'claude');
  assert.strictEqual(M.initialAgent(undefined, true), 'claude');
});

test('effortKind: local endpoint shows the local effort select', () => {
  assert.strictEqual(M.effortKind(null), 'cloud');
  assert.strictEqual(M.effortKind(''), 'cloud');
  assert.strictEqual(M.effortKind('ep-1'), 'local');
});

test('makeDefaultLabel: only when the switch differs from the default', () => {
  assert.strictEqual(M.makeDefaultLabel('codex', 'claude'), 'Make Codex default');
  assert.strictEqual(M.makeDefaultLabel('claude', 'codex'), 'Make Claude default');
  assert.strictEqual(M.makeDefaultLabel('claude', 'claude'), '');
});

test('footer and button text', () => {
  assert.strictEqual(M.projectDefaultText('codex'), 'Project default \u00b7 Codex');
  assert.strictEqual(M.projectDefaultText('claude'), 'Project default \u00b7 Claude');
  assert.strictEqual(M.spawnLabel('codex'), '+ Spawn Codex');
  assert.strictEqual(M.spawnLabel('claude'), '+ Spawn Claude');
});

test('buttonText: names the agent, tags follow after a middle dot', () => {
  assert.strictEqual(M.buttonText('claude', []), 'Spawn Claude');
  assert.strictEqual(M.buttonText('codex', []), 'Spawn Codex');
  assert.strictEqual(M.buttonText('claude', ['yolo', 'worktree']), 'Spawn Claude \u00b7 yolo \u00b7 worktree');
  assert.strictEqual(M.buttonText('codex', ['full access']), 'Spawn Codex \u00b7 full access');
  assert.strictEqual(M.buttonText('bogus', undefined), 'Spawn Claude');
});

test('codexTags: approval (non-default), model, worktree in that order', () => {
  assert.deepStrictEqual(M.codexTags({ approval: 'auto' }, 'auto'), []);
  assert.deepStrictEqual(M.codexTags({ approval: 'codex-default' }, 'auto'), []);
  assert.deepStrictEqual(M.codexTags({ approval: 'full-access' }, 'auto'), ['full access']);
  assert.deepStrictEqual(M.codexTags({ approval: 'read-only' }, 'auto'), ['read-only']);
  assert.deepStrictEqual(M.codexTags({ approval: 'yolo' }, 'auto'), ['yolo']);
  assert.deepStrictEqual(M.codexTags({ model: 'gpt-5' }, 'auto'), ['gpt-5']);
  assert.deepStrictEqual(M.codexTags({ worktree: '   ' }, 'auto'), []);
  assert.deepStrictEqual(M.codexTags({ approval: 'yolo', model: 'm', worktree: 'wt' }, 'auto'), ['yolo', 'm', 'worktree']);
  assert.deepStrictEqual(M.codexTags(undefined, 'auto'), []);
});
