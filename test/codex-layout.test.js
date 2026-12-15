'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const CodexSpawn = require('../lib/codex-spawn');
const models = require('../lib/codex-models');
const threadId = '019fb86e-d6c5-7202-bf7c-258981429c4a';

test('a queued project save preserves newer layout changes and deletions by project path', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const layouts = [{ name: 'pair', layout: { rows: [{ columns: [{ kind: 'codex', codexThreadId: threadId }] }] } }];
  const ctx = { readConfig: () => ({ projects: [{ path: 'a', layouts }, { path: 'b', layouts: [] }] }) };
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
