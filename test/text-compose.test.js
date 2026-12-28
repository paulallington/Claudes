const test = require('node:test');
const assert = require('node:assert');
const { readInput, frameMessage, showMentions, sendMessage } = require('../lib/text-compose');
// Captured from Claude Code 2.1.358 through ConPTY on 28 December 2026.
const SCREENS = require('./fixtures/claude-input-screens.json');

function screen(name) {
  const s = SCREENS[name];
  return {
    cursorX: s.cursor[0], cursorY: s.cursor[1],
    rows: s.rows.map((r) => {
      if (!r) return { text: '', style: [] };
      const style = [];
      r[1].forEach(([from, value], i) => { const to = i + 1 < r[1].length ? r[1][i + 1][0] : r[0].length; for (let x = from; x < to; x++) style[x] = value; });
      return { text: r[0], style };
    }),
  };
}

test('an empty input box is empty, with or without its greyed-out hint', () => {
  for (const name of ['empty', 'working', 'declined']) assert.deepStrictEqual(readInput(screen(name)), { kind: 'empty' }, name);
});

test('anything typed is text, wherever the cursor is in it', () => {
  assert.deepStrictEqual(readInput(screen('typed')), { kind: 'text', text: 'half typed', movable: true });
  assert.deepStrictEqual(readInput(screen('cursor-home')), { kind: 'text', text: 'half typed', movable: true });
  assert.deepStrictEqual(readInput(screen('working-typed')), { kind: 'text', text: 'queued half', movable: true });
  assert.strictEqual(readInput(screen('slash')).kind, 'text');
});

test('several rows, or a stand-in for a paste, are never offered to move: the screen has not got the real text', () => {
  assert.deepStrictEqual(readInput(screen('multiline')), { kind: 'text', text: 'line one\nline two', movable: false });
  const s = screen('typed');
  s.rows[s.cursorY] = { text: '❯ [Pasted text #1 +3 lines]', style: Array(27).fill('d') };
  assert.strictEqual(readInput(s).movable, false);
});

test('a permission prompt, history search and shell mode are not an input box', () => {
  for (const name of ['permission', 'history-search', 'bash']) assert.deepStrictEqual(readInput(screen(name)), { kind: 'blocked' }, name);
  assert.deepStrictEqual(readInput({ cursorX: 0, cursorY: 0, rows: [] }), { kind: 'blocked' });
});

test("started the ordinary Windows way, Claude draws '>' where a terminal that names itself gets '❯'", () => {
  for (const name of ['plain empty', 'plain declined']) assert.deepStrictEqual(readInput(screen(name)), { kind: 'empty' }, name);
  for (const name of ['plain typed', 'plain cursor-home']) assert.deepStrictEqual(readInput(screen(name)), { kind: 'text', text: 'half typed', movable: true }, name);
});

test("a menu's '>' is never taken for the input box", () => {
  for (const name of ['plain bash', 'plain permission', 'plain permission, second option', 'plain file permission', 'plain question', 'plain plan approval', 'plain model picker']) assert.deepStrictEqual(readInput(screen(name)), { kind: 'blocked' }, name);
});

test('a coloured slash command with the cursor at its start is not taken for the hint', () => {
  const s = screen('empty');
  s.rows[s.cursorY] = { text: '❯ /compact', style: ['d', 'd', ...Array(8).fill('#4c4cee')] };
  assert.strictEqual(readInput(s).kind, 'text');
});

test('vim normal mode is refused: a paste there is read as commands', () => {
  const s = screen('declined');
  s.rows[s.cursorY + 2] = { text: '  -- NORMAL --', style: Array(14).fill('d') };
  assert.strictEqual(readInput(s).kind, 'blocked');
});

test('commands and shell lines are refused, ordinary text is not', () => {
  for (const t of ['/clear', '  /model', '!dir', '\n!dir']) assert.throws(() => frameMessage(t, []), /^Error: command$/, t);
  for (const t of ['hello', 'a / b', '& so', '# note']) assert.strictEqual(frameMessage(t, []), t);
  // With a file in front it can't be either.
  assert.strictEqual(frameMessage('/clear', ['/x.png']), '@"/x.png" /clear');
});

test('a hidden character in front does not get a command past the check', () => {
  for (const t of ['\x01!dir', '\x1b/clear', ' \x7f\x00!dir', '\u200b!dir', '\ufeff/clear', '\u202e !dir']) assert.throws(() => frameMessage(t, []), /^Error: command$/, JSON.stringify(t));
});

test('files go first, as quoted mentions, then the text', () => {
  assert.strictEqual(frameMessage('What is this?\nSecond line.', ['C:\\a b\\x.png']), '@"C:\\a b\\x.png" What is this?\nSecond line.');
  assert.strictEqual(frameMessage('', ['C:\\x.png', 'C:\\y.png']), '@"C:\\x.png" @"C:\\y.png" ');
});

test('nothing in a message can end the paste early or press a key', () => {
  assert.strictEqual(frameMessage('a\x1b[201~\rb\x03c\td', []), 'a[201~\nbc\td');
  assert.throws(() => frameMessage('x', ['C:\\a"b.png']));
  assert.throws(() => frameMessage('x', ['C:\\a\nb.png']));
});

test('a message that ends in a mention gets a space, so Enter sends it and does not pick a suggestion', () => {
  assert.strictEqual(frameMessage('look at @src/ma', []), 'look at @src/ma ');
  assert.strictEqual(frameMessage('mail me@example.com', []), 'mail me@example.com');
});

test('a sent message is shown with file names, not paths', () => {
  assert.strictEqual(showMentions('@"C:\\a b\\x.png" @"/tmp/y.png" What is this?'), '[x.png] [y.png] What is this?');
  assert.strictEqual(showMentions('@"C:\\i\\image-f4c1a1a9-fe15-4aac-918b-95a00931d8ea.png" Hm'), '[Pasted image] Hm');
  assert.strictEqual(showMentions('see @"C:\\x.png"'), 'see @"C:\\x.png"');
});

// A pretend terminal: `states` is what the box shows on each look, the last one repeating.
function fake(states) {
  const did = [];
  let i = 0;
  return { did, read: () => { const s = states[Math.min(i++, states.length - 1)]; return typeof s === 'string' ? { kind: s } : s; }, paste: (t) => did.push('paste ' + t), enter: () => did.push('enter'), wait: async () => {} };
}

test('sending: paste, see it arrive, then Enter, then see it leave', async () => {
  const io = fake(['empty', 'empty', 'text', 'text', 'empty']);
  assert.deepStrictEqual(await sendMessage(io, 'hi'), { ok: true });
  assert.deepStrictEqual(io.did, ['paste hi', 'enter']);
});

test('sending: nothing is written unless the box is there and empty', async () => {
  for (const kind of ['blocked', 'text']) {
    const io = fake([{ kind, text: 'x' }]);
    const r = await sendMessage(io, 'hi');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.why, kind);
    assert.deepStrictEqual(io.did, []);
  }
});

test('sending: Enter is never pressed unless the text is seen in the box', async () => {
  for (const after of ['empty', 'blocked']) {
    const io = fake(['empty', after]);
    assert.deepStrictEqual(await sendMessage(io, 'hi'), { ok: false, why: 'not-landed' });
    assert.deepStrictEqual(io.did, ['paste hi']);
  }
});

test('sending: text still in the box after Enter is reported, and Enter is pressed once', async () => {
  const io = fake(['empty', 'text']);
  assert.deepStrictEqual(await sendMessage(io, 'hi'), { ok: false, why: 'not-sent' });
  assert.deepStrictEqual(io.did, ['paste hi', 'enter']);
});
