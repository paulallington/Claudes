const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const TV = require('../lib/text-view');
const { slimCodex, codexTranscriptPath } = require('../lib/codex-transcript');
const { readTail } = require('../lib/transcript-tail');

let n = 0;
const event = (payload) => JSON.stringify({ timestamp: '2026-12-28T10:00:00.000Z', type: 'event_msg', payload }) + '\n';
const item = (o) => event({ type: 'item_completed', item: Object.assign({ id: 'i' + (++n) }, o) });
const ask = (...content) => item({ type: 'UserMessage', content });
const say = (text) => item({ type: 'AgentMessage', content: [{ type: 'Text', text }], phase: 'commentary' });
const run = (command, extra) => item(Object.assign({ type: 'CommandExecution', command: ['powershell.exe', '-Command', command], parsed_cmd: [{ type: 'unknown', cmd: command }], status: 'completed', aggregated_output: 'SECRET OUTPUT' }, extra));
const turns = (s) => TV.buildTurns(slimCodex(s));

test('a Codex turn reads like a Claude one', () => {
  const t = turns(ask({ type: 'text', text: 'Fix it' }) + say('Looking.') + run('npm test', { status: 'failed' }) +
    run('Get-Content a.js', { parsed_cmd: [{ type: 'read', cmd: 'Get-Content a.js', name: 'a.js', path: 'src/a.js' }] }) +
    item({ type: 'FileChange', status: 'completed', changes: { 'C:\\x\\a.js': { type: 'update', content: 'SECRET BODY' }, 'C:\\x\\b.js': { type: 'add' } } }) +
    item({ type: 'McpToolCall', server: 'office', tool: 'set_state', arguments: {}, status: 'completed' }) +
    item({ type: 'Extension', kind: 'web.search', query: 'q' }) + item({ type: 'Extension', kind: 'clock.sleep' }) + item({ type: 'Reasoning' }) + say('Done.'));
  assert.strictEqual(t.length, 1);
  assert.strictEqual(t[0].question.text, 'Fix it');
  assert.deepStrictEqual(t[0].segments.map((s) => s.type), ['reply', 'activity', 'reply']);
  assert.strictEqual(TV.activitySummary(t[0].segments[1].tools), 'Ran 1 command, read 1 file, edited 1 file, wrote 1 file, used office, searched the web (1 failed)');
  assert.strictEqual(t[0].segments[1].tools[0].target, 'npm test');
});

test('output and file contents never leave the reader', () => {
  const s = JSON.stringify(slimCodex(run('x') + item({ type: 'FileChange', status: 'completed', changes: { a: { type: 'add', content: 'SECRET BODY' } } })));
  assert.ok(!/SECRET/.test(s));
});

test('pictures sent and made are kept, and only as pictures', () => {
  const t = turns(ask({ type: 'text', text: '[Image #1] hm' }, { type: 'local_image', path: 'C:\\p\\a.png' }, { type: 'image', image_url: 'data:image/png;base64,AAAA' }, { type: 'image', image_url: 'https://x.com/a.png' }) +
    item({ type: 'Extension', kind: 'image_gen.generation', status: 'completed', savedPath: 'C:\\p\\made.png', result: 'BASE64' }));
  assert.deepStrictEqual(t[0].question.pictures, ['C:\\p\\a.png', 'data:image/png;base64,AAAA']);
  assert.deepStrictEqual(t[0].segments.map((s) => s.type), ['activity', 'picture']);
  assert.strictEqual(t[0].segments[1].path, 'C:\\p\\made.png');
  assert.strictEqual(TV.activitySummary(t[0].segments[0].tools), 'Made 1 picture');
});

test('stopping and compacting are noted, and half-written or odd lines are skipped', () => {
  const t = turns(ask({ type: 'text', text: 'q' }) + event({ type: 'turn_aborted', turn_id: 't', reason: 'interrupted' }) + item({ type: 'ContextCompaction' }) + event({ type: 'token_count' }) + 'null\n{"type":"event_msg"}\n{"type":"event_msg","pay');
  assert.deepStrictEqual(t[0].segments.map((s) => s.text), ['You interrupted Codex', 'Earlier conversation compacted']);
});

test('a chat is found from its id alone, plain before compressed, and read either way', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const id = '01a2bc68-2969-7f61-88a6-179b20725f8b';
  const day = path.join(dir, '2026', '12', '28');
  fs.mkdirSync(day, { recursive: true });
  assert.strictEqual(await codexTranscriptPath(dir, id), null);
  const file = path.join(day, 'rollout-2026-12-28T11-27-52-' + id + '.jsonl');
  const body = Array.from({ length: 50 }, (_, i) => say('reply ' + i)).join('');
  fs.writeFileSync(file + '.zst', zlib.zstdCompressSync(Buffer.from(body)));
  assert.strictEqual(await codexTranscriptPath(dir, id), file + '.zst');
  const last = await readTail(file + '.zst', { maxBytes: 1000, withMark: true });
  assert.strictEqual(last.size, Buffer.byteLength(body));
  assert.ok(last.content.includes('reply 49') && last.mark);
  fs.writeFileSync(file, body);
  assert.strictEqual(await codexTranscriptPath(dir, id), file);
  for (const bad of ['', null, '..', id + '/../x', '../' + id]) assert.strictEqual(await codexTranscriptPath(dir, bad), null);
});

test('a review shows as what was asked for', () => {
  const asked = (target, hint) => turns(item({ type: 'EnteredReviewMode', target, user_facing_hint: hint }))[0].question.text;
  assert.strictEqual(asked({ type: 'uncommittedChanges' }, 'current changes'), '/review');
  assert.strictEqual(asked({ type: 'custom', instructions: 'the parser' }, 'the parser'), '/review the parser');
  assert.strictEqual(asked({ type: 'baseBranch', branch: 'main' }, "changes against 'main'"), "/review changes against 'main'");
  const enter = item({ type: 'EnteredReviewMode', target: { type: 'uncommittedChanges' } });
  const words = (jsonl) => turns(jsonl).map((t) => t.question.text);
  assert.deepStrictEqual(words(enter + ask({ type: 'text', text: 'Review the current code changes' }) + say('fine') + item({ type: 'ExitedReviewMode' }) + ask({ type: 'text', text: 'thanks' })), ['/review', 'thanks']);
  assert.deepStrictEqual(words(enter + item({ type: 'ExitedReviewMode' }) + ask({ type: 'text', text: 'never mind' })), ['/review', 'never mind']);
  const { slimCodex } = require('../lib/codex-transcript'), { buildTurns } = require('../lib/text-view');
  const inTwo = slimCodex(enter).concat(slimCodex(ask({ type: 'text', text: 'Review the current code changes' })));
  assert.deepStrictEqual(buildTurns(inTwo).map((t) => t.question.text), ['/review']);
});

test('a message Codex could not answer says why', () => {
  const t = turns(ask({ type: 'text', text: 'q' }) + event({ type: 'task_complete', turn_id: 't', error: { message: 'No such\n model.' } }) + ask({ type: 'text', text: 'r' }) + event({ type: 'task_complete', turn_id: 'u', error: null }) + event({ type: 'task_complete', turn_id: 'v', error: {} }));
  assert.deepStrictEqual(t.map((x) => x.segments.map((s) => s.text)), [["Codex couldn't answer: No such model."], ["Codex couldn't answer"]]);
});
