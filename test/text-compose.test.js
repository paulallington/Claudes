const test = require('node:test');
const assert = require('node:assert');
const { readInput, frameMessage, holdsMessage, sendMessage } = require('../lib/text-compose');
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

test('an existing draft in one colour is not taken for the hint unless the footer is that grey too', () => {
  const s = screen('cursor-home');
  s.rows[s.cursorY].style = s.rows[s.cursorY].style.map(() => 'p7');
  assert.deepStrictEqual(readInput(s), { kind: 'text', text: 'half typed', movable: true });
});

test('typed text in another colour of the footer is not the hint either', () => {
  for (const colour of ['#804c00', 'p3']) {
    const s = screen('cursor-home');
    s.rows[s.cursorY].style = s.rows[s.cursorY].style.map(() => colour);
    s.rows[s.cursorY + 2].style[2] = colour;
    assert.strictEqual(readInput(s).kind, 'text', colour);
  }
});

test('indentation survives a move', () => {
  const s = screen('typed');
  s.rows[s.cursorY] = { text: '❯     return value', style: Array(18).fill('d') };
  assert.strictEqual(readInput(s).text, '    return value');
});

test('the box holds this message, or a stand-in for one with as many lines', () => {
  const holds = (text, message) => holdsMessage({ kind: 'text', text }, message);
  assert.ok(holds('wrapped at the\nedge of the box', 'wrapped at the edge of the box'));
  assert.ok(holds('Hi 👋 café 👨 ok    tab', 'Hi 👋🏽 cafe\u0301 👨‍👩‍👧 ok\ttab'));
  assert.ok(holds('[Pasted text #5 +4 lines]', '1\n2\n3\n4\n5'));
  assert.ok(holds('[Pasted text #6 +1 line]', 'x'.repeat(900) + '\ny'));
  assert.ok(holds('[Pasted text #1]', 'x'.repeat(1500)));
  assert.ok(!holds('/', 'a / b'));
  assert.ok(holds('one two\nthree', 'one two three'));
  assert.ok(holds('a@x.co\nm b', 'a@x.com b'));
  for (const [shown, message] of [['go 👎', 'go 👍'], ['nowhere', 'now here'], ['now here', 'nowhere'], ['@"C:\\ab.png"', '@"C:\\a b.png"'], ['[Pasted text #4]', 'hi'], ['cafe', 'cafes'], ['go', 'go 👍'], ['', 'hi']]) assert.ok(!holds(shown, message), message);
  assert.ok(!holds('half', 'half of this message'));
  assert.ok(!holds('[Pasted text #1 +3 lines]', '1\n2\n3\n4\n5'));
  assert.ok(!holdsMessage({ kind: 'blocked' }, ''));
});

test('a message bigger than one terminal write is refused, counted in bytes', () => {
  assert.throws(() => frameMessage('日'.repeat(90000), []), /too_long/);
  assert.ok(frameMessage('日'.repeat(60000), []));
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

// A pretend terminal: `looks` is what the box shows each time it is read, the last one repeating.
function fake(looks, stop, gone = stop) {
  const did = [];
  let i = 0;
  return {
    did,
    read: async () => { const s = looks[Math.min(i++, looks.length - 1)]; return s === 'empty' || s === 'blocked' ? { kind: s } : { kind: 'text', text: s }; },
    paste: (t) => did.push('paste ' + t), enter: () => did.push('enter'), wait: async () => {},
    still: () => !(stop && stop(did, i)), alive: () => !(gone && gone(did, i)),
  };
}

test('sending: paste, see it arrive, then Enter, then see it leave', async () => {
  const io = fake(['empty', 'empty', 'hi', 'hi', 'empty']);
  assert.deepStrictEqual(await sendMessage(io, 'hi'), { ok: true });
  assert.deepStrictEqual(io.did, ['paste hi', 'enter']);
});

test('sending: nothing is written unless the box is there and empty', async () => {
  for (const [look, why] of [['blocked', 'blocked'], ['other', 'text']]) {
    const io = fake([look]);
    assert.strictEqual((await sendMessage(io, 'hi')).why, why);
    assert.deepStrictEqual(io.did, []);
  }
});

test('sending: a box caught half drawn is looked at again before refusing', async () => {
  const io = fake(['blocked', 'blocked', 'empty', 'hi', 'empty']);
  assert.deepStrictEqual(await sendMessage(io, 'hi'), { ok: true });
  assert.deepStrictEqual(io.did, ['paste hi', 'enter']);
});

test('sending: Enter is never pressed on anything but this message', async () => {
  for (const after of ['empty', 'blocked', '/', 'something else']) {
    const io = fake(['empty', after]);
    assert.deepStrictEqual(await sendMessage(io, 'hi'), { ok: false, why: 'not-landed' }, after);
    assert.deepStrictEqual(io.did, ['paste hi'], after);
  }
});

test('sending: text still in the box after Enter is reported, and Enter is pressed once', async () => {
  const io = fake(['empty', 'hi']);
  assert.deepStrictEqual(await sendMessage(io, 'hi'), { ok: false, why: 'not-sent' });
  assert.deepStrictEqual(io.did, ['paste hi', 'enter']);
});

test('sending: only an empty box counts as sent; anything else is said to be unsure', async () => {
  for (const after of ['blocked', 'half a redraw']) {
    assert.deepStrictEqual(await sendMessage(fake(['empty', 'hi', after]), 'hi'), { ok: false, why: 'unsure' }, after);
  }
});

test('sending: stops without Enter when the chat, view or connection changes', async () => {
  let io = fake(['empty'], () => true);
  assert.deepStrictEqual(await sendMessage(io, 'hi'), { ok: false, why: 'changed' });
  assert.deepStrictEqual(io.did, []);
  io = fake(['empty', 'hi'], (did) => did.length === 1);
  assert.deepStrictEqual(await sendMessage(io, 'hi'), { ok: false, why: 'stopped' });
  assert.deepStrictEqual(io.did, ['paste hi']);
  io = fake(['empty', 'hi', 'empty'], (did) => did.length === 2);
  assert.deepStrictEqual(await sendMessage(io, 'hi'), { ok: false, why: 'unsure' });
  // Only the view was closed, after Enter: it still sees the message go.
  io = fake(['empty', 'hi', 'empty'], (did) => did.length === 2, () => false);
  assert.deepStrictEqual(await sendMessage(io, 'hi'), { ok: true });
});
