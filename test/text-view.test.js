const test = require('node:test');
const assert = require('node:assert');
const TV = require('../lib/text-view');

let n = 0;
const line = (o) => JSON.stringify(Object.assign({ uuid: 'u' + (++n), timestamp: '2026-12-28T10:00:00.000Z' }, o)) + '\n';
const ask = (t, extra) => line(Object.assign({ type: 'user', message: { content: t } }, extra));
const say = (t, extra) => line(Object.assign({ type: 'assistant', message: { content: [{ type: 'text', text: t }] } }, extra));
const tool = (id, name, input) => line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
const result = (id, extra, rec) => line(Object.assign({ type: 'user', message: { content: [Object.assign({ type: 'tool_result', tool_use_id: id, content: 'SECRET OUTPUT' }, extra)] } }, rec));
const turns = (s) => TV.buildTurns(TV.slimEntries(s));

test('a turn is a question, what ran, and the reply', () => {
  const t = turns(ask('Why 24?') + tool('a', 'Read', { file_path: 'C:/x/export.sql' }) + result('a') + tool('b', 'Bash', { command: 'npm test', description: 'Run tests' }) + result('b', { is_error: true }) + say('Because.'));
  assert.strictEqual(t.length, 1);
  assert.strictEqual(t[0].question.text, 'Why 24?');
  assert.deepStrictEqual(t[0].segments.map((s) => s.type), ['activity', 'reply']);
  assert.deepStrictEqual(t[0].segments[0].tools.map((x) => x.state), ['done', 'failed']);
  assert.strictEqual(TV.activitySummary(t[0].segments[0].tools), 'Read 1 file, ran 1 command (1 failed)');
});

test('tool output never leaves the reader', () => {
  const s = TV.slimEntries(ask('q') + tool('a', 'Write', { file_path: 'a.txt', content: 'FILE BODY' }) + result('a'));
  assert.ok(!/SECRET OUTPUT|FILE BODY/.test(JSON.stringify(s)));
});

test('helpers, meta records, reminders, thinking and half-written lines stay out', () => {
  const t = turns(ask('q') + say('helper', { isSidechain: true }) + ask('meta', { isMeta: true }) +
    line({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'hmm' }] } }) +
    ask('<system-reminder>x</system-reminder>') + say('real') + '{"type":"assist');
  assert.strictEqual(t.length, 1);
  assert.deepStrictEqual(t[0].segments.map((s) => s.text), ['real']);
});

test('a background task finishing or a helper writing is a note, not your question', () => {
  const t = turns(ask('q') + say('a') + ask('<task-notification>done</task-notification>', { origin: { kind: 'task-notification' } }) + say('b') + ask('hello', { origin: { kind: 'peer' } }));
  assert.strictEqual(t.length, 1);
  assert.deepStrictEqual(t[0].segments.map((s) => s.type), ['reply', 'note', 'reply', 'note']);
});

test('a message typed while Claude was working starts its own turn', () => {
  const q = (kind, mode) => line({ type: 'attachment', attachment: { type: 'queued_command', prompt: 'also this', commandMode: mode, origin: { kind } } });
  const t = turns(ask('q') + q('human', 'prompt') + q('task-notification', 'task-notification') + say('ok'));
  assert.deepStrictEqual(t.map((x) => x.question.text), ['q', 'also this']);
});

test('slash commands show as typed, compaction and interruptions as notes', () => {
  const t = turns(ask('<command-message>commit</command-message>\n<command-name>/commit</command-name>\n<command-args>now</command-args>') +
    say('done') + ask('[Request interrupted by user]') + ask('long summary', { isCompactSummary: true }));
  assert.strictEqual(t.length, 1);
  assert.strictEqual(t[0].question.text, '/commit now');
  assert.deepStrictEqual(t[0].segments.map((s) => s.type), ['reply', 'note', 'note']);
});

test('the tags Claude puts round a long paste are not shown', () => {
  assert.strictEqual(turns(ask('<pasted_content id="e448">\nlong\n</pasted_content id="e448">'))[0].question.text, 'long');
});

test('an image on its own still counts as a question', () => {
  assert.strictEqual(turns(line({ type: 'user', message: { content: [{ type: 'image', source: {} }] } }))[0].question.text, '[Image]');
  const pasted = turns(line({ type: 'user', message: { content: [{ type: 'text', text: '[Image #1] hm' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }, { type: 'image', source: { type: 'base64', media_type: 'image/svg+xml', data: 'AAAA' } }] } }))[0].question;
  assert.deepStrictEqual(pasted.pictures, ['data:image/png;base64,AAAA']);
});

test('the same record twice appears once', () => {
  const s = ask('q') + say('a');
  assert.strictEqual(turns(s + s)[0].segments.length, 1);
});

test('the step in progress is known only by having no result', () => {
  const base = ask('q') + tool('a', 'Edit', { file_path: 'C:\\x\\export.sql' });
  assert.deepStrictEqual(TV.pendingStep(turns(base)), { kind: 'step', label: 'Edit export.sql', doing: 'Editing export.sql' });
  assert.strictEqual(TV.pendingStep(turns(base + result('a'))), null);
  assert.strictEqual(TV.pendingStep(turns(ask('q') + tool('b', 'AskUserQuestion', {}))).kind, 'question');
  assert.strictEqual(TV.pendingStep(turns(ask('q') + tool('c', 'ExitPlanMode', {}))).kind, 'plan');
  assert.strictEqual(TV.pendingStep([]), null);
});

test('declined and background steps say so', () => {
  const t = turns(ask('q') + tool('a', 'Bash', { command: 'x' }) + result('a', { is_error: true, content: "The user doesn't want to proceed with this tool use." }) +
    tool('b', 'Bash', { command: 'y', run_in_background: true }) + result('b'));
  assert.deepStrictEqual(t[0].segments[0].tools.map((x) => x.state), ['declined', 'background']);
});

test('activity wording groups by kind and counts a file once', () => {
  const s = (name, target) => ({ name, target, state: 'done' });
  assert.strictEqual(TV.activitySummary([s('Read', 'a'), s('Read', 'a'), s('Read', 'b')]), 'Read 2 files');
  assert.strictEqual(TV.activitySummary([s('Edit', 'a'), s('Agent', ''), s('mcp__gmail__search', ''), s('WebSearch', 'z')]), 'Edited 1 file, ran 1 helper, used gmail, searched the web');
  assert.strictEqual(TV.activitySummary([s('Brand New', '')]), 'Used Brand New');
});

test('activity never claims a step that has no result, or that you declined', () => {
  const s = (name, target, state) => ({ name, target, state });
  assert.strictEqual(TV.activitySummary([s('Write', 'a', null)]), '1 step with no result yet');
  assert.strictEqual(TV.activitySummary([s('Read', 'a', 'done'), s('Write', 'b', null), s('Bash', 'c', null)]), 'Read 1 file, 2 steps with no result yet');
  assert.strictEqual(TV.activitySummary([s('Write', 'a', 'declined')]), '1 step you declined');
  assert.strictEqual(TV.activitySummary([s('Bash', 'x', 'failed'), s('Edit', 'a', 'declined')]), 'Ran 1 command (1 failed), 1 step you declined');
});

test('unread is the first reply after you left; otherwise the latest', () => {
  const at = (m) => ({ timestamp: '2026-12-28T10:0' + m + ':00.000Z' });
  const t = turns(ask('q', at(0)) + say('one', at(1)) + say('two', at(2)) + say('three', at(3)));
  const mark = Date.parse('2026-12-28T10:01:30.000Z');
  assert.deepStrictEqual([TV.landing(t, mark).unread, t[0].segments[1].id === TV.landing(t, mark).id], [true, true]);
  assert.deepStrictEqual([TV.landing(t, null).unread, t[0].segments[2].id === TV.landing(t, null).id], [false, true]);
  assert.strictEqual(TV.landing(t, Date.parse('2026-12-28T11:00:00Z')).unread, false);
  assert.strictEqual(TV.landing([], null), null);
});

test('a glance at a column on the way elsewhere does not count as reading it', () => {
  const c = {};
  TV.attend(c, 0); TV.leave(c, 60000);
  assert.strictEqual(c.textLeftAt, 60000);
  TV.attend(c, 900000); TV.attend(c, 903000); TV.leave(c, 904000);
  assert.strictEqual(c.textLeftAt, 60000);
  TV.attend(c, 1000000); TV.attend(c, 1004000); TV.leave(c, 1006000);
  assert.strictEqual(c.textLeftAt, 1006000);
  TV.leave(c, 2000000);
  assert.strictEqual(c.textLeftAt, 1006000, 'leaving twice keeps the first');
});

test('a chat says which one it was cleared from', () => {
  const { clearedFrom } = require('../lib/text-view');
  const from = (sessions) => JSON.stringify({ type: 'derived-from', sessions });
  assert.strictEqual(clearedFrom('{"type":"mode"}\n' + from([{ id: 'a', via: 'subprocess' }]) + '\n' + from([{ id: 'b', via: 'clear' }])), 'b');
  assert.strictEqual(clearedFrom(from([{ id: 'a', via: 'subprocess' }])), '');
  assert.strictEqual(clearedFrom(from([null, { via: 'clear' }]) + '\n"derived-from" {half'), '');
});
