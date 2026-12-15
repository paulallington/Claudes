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
