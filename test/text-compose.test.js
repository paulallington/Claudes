const test = require('node:test');
const assert = require('node:assert');
const { readInput, isWorking, parseCommand, frameMessage, codexInput, holdsMessage, sendMessage } = require('../lib/text-compose');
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

// What the box holds, without how it's laid out.
const seen = (s) => { const { box, ...rest } = readInput(s); return rest; };

test('an empty input box is empty, with or without its greyed-out hint', () => {
  for (const name of ['empty', 'working', 'declined']) assert.deepStrictEqual(seen(screen(name)), { kind: 'empty' }, name);
});

test('anything typed is text, wherever the cursor is in it', () => {
  assert.deepStrictEqual(seen(screen('typed')), { kind: 'text', text: 'half typed', movable: true });
  assert.deepStrictEqual(seen(screen('cursor-home')), { kind: 'text', text: 'half typed', movable: true });
  assert.deepStrictEqual(seen(screen('working-typed')), { kind: 'text', text: 'queued half', movable: true });
  assert.strictEqual(readInput(screen('slash')).kind, 'text');
});

test('several rows, or a stand-in for a paste, are never offered to move: the screen has not got the real text', () => {
  assert.deepStrictEqual(seen(screen('multiline')), { kind: 'text', text: 'line one\nline two', movable: false });
  const s = screen('typed');
  s.rows[s.cursorY] = { text: '❯ [Pasted text #1 +3 lines]', style: Array(27).fill('d') };
  assert.strictEqual(readInput(s).movable, false);
});

test('spaces nobody can see are not an empty box, and a row that spills over is kept whole', () => {
  const s = screen('empty');
  s.cursorX = 4;
  s.rows[s.cursorY] = { text: '❯', style: ['d'] };
  assert.strictEqual(readInput(s).kind, 'text');
  const w = screen('multiline');
  const at = w.rows.findIndex((r) => /line two/.test(r.text));
  w.rows[at] = { text: 'XYZ', style: ['d', 'd', 'd'] };
  assert.strictEqual(readInput(w).text, 'line one\nXYZ');
});

test('a permission prompt, history search and shell mode are not an input box', () => {
  for (const name of ['permission', 'history-search', 'bash']) assert.deepStrictEqual(seen(screen(name)), { kind: 'blocked' }, name);
  assert.deepStrictEqual(readInput({ cursorX: 0, cursorY: 0, rows: [] }), { kind: 'blocked' });
});

test("started the ordinary Windows way, Claude draws '>' where a terminal that names itself gets '❯'", () => {
  for (const name of ['plain empty', 'plain declined']) assert.deepStrictEqual(seen(screen(name)), { kind: 'empty' }, name);
  for (const name of ['plain typed', 'plain cursor-home']) assert.deepStrictEqual(seen(screen(name)), { kind: 'text', text: 'half typed', movable: true }, name);
});

test("a menu's '>' is never taken for the input box", () => {
  for (const name of ['plain bash', 'plain permission', 'plain permission, second option', 'plain file permission', 'plain question', 'plain plan approval', 'plain model picker']) assert.deepStrictEqual(seen(screen(name)), { kind: 'blocked' }, name);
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
  assert.deepStrictEqual(seen(s), { kind: 'text', text: 'half typed', movable: true });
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
  const holds = (text, message, width = 200, spaceAfter = true) => holdsMessage({ kind: 'text', text, box: { width, spaceAfter, ends: text.split('\n').map((l) => l.length + 2) } }, message);
  assert.ok(holds('wrapped at the\nedge of the box', 'wrapped at the edge of the box'));
  assert.ok(holds('Hi 👋 café 👨 ok    tab', 'Hi 👋🏽 cafe\u0301 👨‍👩‍👧 ok\ttab'));
  assert.ok(holds('[Pasted text #5 +4 lines]', '1\n2\n3\n4\n5'));
  assert.ok(holds('[Pasted text #6 +1 line]', 'x'.repeat(900) + '\ny'));
  assert.ok(holds('[Pasted text #1]', 'x'.repeat(1500)));
  assert.ok(!holds('/', 'a / b'));
  assert.ok(holds('one two\nthree', 'one two three'));
  assert.ok(holds('a@x.co\nm b', 'a@x.com b', 10));
  assert.ok(holds('one  two\n three', 'one  two   three'));
  assert.ok(holds('a\n\n- b\n    c', 'a\n\n- b\n    c'));
  assert.ok(holds('하나 둘 셋', '하나 둘 셋'.normalize('NFD')));
  assert.ok(holds('1️⃣  ✔️  a 👍 b', '1️⃣ ✔️ a 👍 b'));
  assert.ok(!holds('👍   b', '👍 b'));
  // Differences that used to pass.
  for (const [shown, message] of [['고', '가'], ['🇬🇷', '🇬🇧'], ['cafe', 'café'], ['a b.png', 'a  b.png'], ['a\nb', 'ab'], ['  review this', 'review this'], ['aXYZ', 'aZ'], ['a\nXYb', 'a b']]) assert.ok(!holds(shown, message, 20), message);
  // Without the space after it, Enter would choose from the list of files.
  assert.ok(!holds('see @src/ma', 'see @src/ma ', 200, false));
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

test('Codex is given pictures as pictures, other files by name, and the words as they are', () => {
  assert.deepStrictEqual(codexInput('look\r\nمرحبا\x1b', ['C:\\a b\\one.PNG', 'C:\\a b\\notes.txt']), [
    { type: 'text', text: '"C:\\a b\\notes.txt" look\nمرحبا', text_elements: [] },
    { type: 'localImage', path: 'C:\\a b\\one.PNG' },
  ]);
  assert.deepStrictEqual(codexInput(' ', ['C:\\one.png']), [{ type: 'localImage', path: 'C:\\one.png' }]);
});

test('Codex is held to the same limits: no commands, no odd file names, nothing too long', () => {
  for (const text of ['/compact', ' \u200b!dir']) assert.throws(() => codexInput(text, []), /command/);
  assert.throws(() => codexInput('hi', ['C:\\a"b.png']), /bad_path/);
  assert.throws(() => codexInput('é'.repeat(100001), []), /too_long/);
});

test('Claude is working while its status line is there, typed over or not, and never otherwise', () => {
  const terminal = (rows) => ({ rows: rows.length, buffer: { active: { baseY: 0, getLine: (y) => ({ translateToString: () => rows[y] }) } } });
  for (const name of Object.keys(SCREENS)) assert.strictEqual(isWorking(terminal(screen(name).rows.map((r) => r.text))), /^working/.test(name), name);
  for (const row of ['✻ Osmosing…', '* Osmosing… (running Stop']) assert.strictEqual(isWorking(terminal([row, '❯'])), true, row);
  for (const row of ['✻ Sautéed for 16s · done 6:27 PM', '  * and so on… (more)', '● Reading… (1)']) assert.strictEqual(isWorking(terminal([row, '❯'])), false, row);
});

// Claude's box as it is after "/name " is pasted: the name in colour, then its hint in grey past the cursor.
function commandBox(text, { cursorX = text.length + 2, hint = '', more = [], below = '  ⏵⏵ auto mode on (shift+tab to cycle)' } = {}) {
  const rule = { text: '─'.repeat(60), style: Array(60).fill('#5f5f5f'), end: 60 };
  const row = (t, from) => ({ text: t.trimEnd(), end: t.trimEnd().length, style: [...t].map((_, x) => (x >= from ? '#5f5f5f' : x > 1 ? '#4c4cee' : 'd')) });
  const first = '> ' + text + (hint && ' ' + hint);
  return { cursorX, cursorY: 1, rows: [rule, row(first, 2 + text.length), ...more.map((t) => row('  ' + t, 999)), rule, { text: below, style: [] }] };
}

function run(screens, message, command) {
  const did = [];
  let n = 0;
  const io = { read: async () => readInput(screens[Math.min(n, screens.length - 1)]), still: () => true, alive: () => true, wait: async () => {},
    paste: (t) => { did.push(t); n++; }, enter: () => { did.push('ENTER'); n++; } };
  return sendMessage(io, message, command).then((r) => ({ ...r, did }));
}

test('a / command is its whole name, then its words', () => {
  assert.deepStrictEqual(parseCommand('/commit'), { name: 'commit', rest: '' });
  assert.deepStrictEqual(parseCommand(' /codex:review  --base main\nplease '), { name: 'codex:review', rest: '--base main\nplease' });
  for (const text of ['/usr/bin is broken', '!dir', 'see /commit', '/', '\u200b/commit']) assert.strictEqual(parseCommand(text), null, text);
  assert.strictEqual(frameMessage('', [], true), '');
  assert.strictEqual(frameMessage('/src', ['C:\\a.txt'], true), '@"C:\\a.txt" /src');
});

test("Enter is pressed on a command only when its name stands alone, with nothing but Claude's grey hint after it", async () => {
  const empty = commandBox('');
  const sent = { ok: true, did: ['/compact ', 'ENTER'] };
  assert.deepStrictEqual(await run([empty, commandBox('/compact '), empty], '', '/compact '), sent);
  assert.deepStrictEqual(await run([empty, commandBox('/compact ', { hint: '<optional instructions>' }), empty], '', '/compact '), sent);
  for (const [name, screen] of Object.entries({
    'Claude is offering a list': commandBox('/compact ', { below: '    /compact-more   something else' }),
    'Claude does not know it': commandBox('/compact ', { below: '  No commands match "/compact "' }),
    'something else follows': commandBox('/compact now', { cursorX: 11 }),
    'the name is different': commandBox('/compacts '),
  })) assert.deepStrictEqual(await run([empty, screen], '', '/compact '), { ok: false, why: 'not-landed', did: ['/compact '] }, name);
});

test('the words of a command go in after its name, long ones too', async () => {
  const empty = commandBox('');
  const lines = 'one\ntwo\nthree';
  for (const box of [commandBox('/docs one', { more: ['two', 'three'] }), commandBox('/docs [Pasted text #1 +2 lines]')]) {
    assert.deepStrictEqual(await run([empty, commandBox('/docs '), box, empty], lines, '/docs '), { ok: true, did: ['/docs ', lines, 'ENTER'] });
  }
  const long = 'x'.repeat(55);
  assert.strictEqual((await run([empty, commandBox('/docs '), commandBox('/docs', { more: [long] }), empty], long, '/docs ')).ok, true);
  assert.strictEqual((await run([empty, commandBox('/docs '), commandBox('/docs one two')], 'one', '/docs ')).why, 'not-landed');
});

test("a command is run in Codex's terminal only when its box holds just that and its list has it", () => {
  const { codexHolds, codexReady } = require('../lib/text-compose');
  const screen = (cursorX, ...rows) => ({ cursorX, cursorY: rows.length - 1, rows: rows.map((text) => ({ text, style: [...text].map((c, i) => (i > 1 && /Ask/.test(text) ? 'dim d' : 'd')) })) });
  const listed = '› /status      show the settings';
  assert.strictEqual(codexHolds(screen(9, listed, '  /statusline  choose', '› /status'), 'status', ''), true);
  assert.strictEqual(codexHolds(screen(9, '› /statusline  choose', '› /status'), 'status', ''), false);
  assert.strictEqual(codexHolds(screen(9, '› /status'), 'status', ''), false);
  assert.strictEqual(codexHolds(screen(14, listed, '› half /status'), 'status', ''), false);
  assert.strictEqual(codexHolds(screen(14, '› /mcp verbose'), 'mcp', 'verbose'), true);
  assert.strictEqual(codexHolds(screen(14, '› /mcp verbosely'), 'mcp', 'verbose'), false);
  assert.strictEqual(codexReady(screen(2, '› Ask Codex to do anything')), true);
  assert.strictEqual(codexHolds(screen(9, listed, '  /statusline  choose', '', '› /status'), 'status', ''), true);
  assert.strictEqual(codexHolds(screen(9, listed, '', '• Worked for 1s', '', '› /status'), 'status', ''), false); // said earlier
  assert.strictEqual(codexReady(screen(6, '› half')), false);
  assert.strictEqual(codexReady(screen(2, '› half')), false);   // the cursor moved back to the start
  assert.strictEqual(codexReady({ ...screen(2, '›', '  more'), cursorY: 0 }), false);
  assert.strictEqual(codexReady(screen(2, '  1. Yes')), false);
});

test("Codex's terminal going to another chat is noticed, and ordinary typing isn't", () => {
  const { codexMayMove } = require('../lib/text-compose');
  const box = (text, dim) => ({ cursorX: dim ? 2 : text.length, cursorY: 0, rows: [{ text, style: [...text].map((c, i) => (dim && i > 1 ? 'dim d' : 'd')) }] });
  const enter = (typed, shown) => codexMayMove(box('› ' + (shown === undefined ? typed : shown)), '\r', typed);
  for (const typed of ['/new', '/clear', '/resume', '/re', '/fork', '/agents', '/', '/somethingnew now']) assert.strictEqual(enter(typed), true, typed);
  for (const typed of ['/status', '/model', '/mcp verbose', '/prompts:mine', 'hello', '/home/me is full', 'use /new later']) assert.strictEqual(enter(typed), false, typed);
  assert.strictEqual(enter('', '/new'), true);          // brought back with the up arrow
  assert.strictEqual(codexMayMove(box('› x'), '/new\r', '/new\r'), true); // pasted or spoken in one go
  assert.strictEqual(codexMayMove(box('› /new'), 'x', '/newx'), false);
  assert.strictEqual(codexMayMove(box('› Ask Codex to do anything', true), '\x1b[D', ''), true);
  assert.strictEqual(codexMayMove(box('› half'), '\x1b[D', 'half'), false);
});

test('a line break is not a space, and a file list still open is not closed', () => {
  const box = (text, more) => ({ kind: 'text', text, box: { width: 60, ends: [text.length + 2], spaceAfter: true, ...more } });
  assert.strictEqual(holdsMessage(box('go home'), 'go home'), true);
  assert.strictEqual(holdsMessage(box('go home'), 'go\nhome'), false);
  assert.strictEqual(holdsMessage(box('see @"a.js"'), 'see @"a.js" '), true);
  assert.strictEqual(holdsMessage(box('see @"a.js"', { offers: true }), 'see @"a.js" '), false);
});
