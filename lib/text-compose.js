// Sending from the text view into a live Claude terminal. The rules only, no DOM.
//
// A message is pasted into Claude's own input box and then submitted, so the box has to be on screen,
// with the cursor in it, and empty. Anything else (a permission prompt, a menu, half-typed text, a
// screen this doesn't recognise) refuses, and nothing is written.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TextCompose = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // pty-server drops a write over 256 KB without a word.
  var MAX_BYTES = 200000;
  var RULE = /^─{8,}(.*─)?$/;   // the box's top rule can carry a session name
  var LOOK_EVERY_MS = 60;
  var LOOKS = 60;
  var REDRAW_LOOKS = 6;

  /**
   * The live screen of an xterm terminal, wherever it is scrolled to. style is one value per
   * character: 'd' for the default colour, '#rrggbb', or 'p' and a palette number.
   */
  function readScreen(terminal) {
    var buffer = terminal.buffer.active;
    var rows = [];
    for (var y = buffer.baseY; y < buffer.baseY + terminal.rows; y++) {
      var line = buffer.getLine(y);
      var text = '';
      var style = [];
      for (var x = 0; line && x < line.length; x++) {
        var cell = line.getCell(x);
        if (!cell || cell.getWidth() === 0) continue;
        var chars = cell.getChars() || ' ';
        var s = (cell.isDim() ? 'dim ' : '') + (cell.isFgDefault() ? 'd' : cell.isFgRGB() ? '#' + cell.getFgColor().toString(16).padStart(6, '0') : 'p' + cell.getFgColor());
        text += chars;
        for (var i = 0; i < chars.length; i++) style.push(s);
      }
      rows.push({ text: text.trimEnd(), style: style });
    }
    return { rows: rows, cursorX: buffer.cursorX, cursorY: buffer.cursorY };
  }

  // A grey, as '#rrggbb' or from the 16 or 256 colour palettes.
  function isGrey(style) {
    var s = style.replace('dim ', '');
    if (/^#(..)\1\1$/.test(s)) return true;
    var n = s[0] === 'p' ? Number(s.slice(1)) : -1;
    return n === 8 || n >= 232 || n === 59 || n === 102 || n === 145;
  }

  // Claude's greyed-out suggestion: all in the grey its footer uses, with the cursor still at the start.
  function isHint(row, screen, top, footer) {
    if (screen.cursorY !== top + 1 || screen.cursorX !== 2 || /^[/!@#[]/.test(row.text.slice(2))) return false;
    var first = row.style[2];
    if (!isGrey(first) || !footer.some(function (r) { return r.style.slice(0, r.text.length).indexOf(first) >= 0; })) return false;
    for (var i = 2; i < row.text.length; i++) if (row.text[i] !== ' ' && row.style[i] !== first) return false;
    return true;
  }

  /**
   * What Claude's input box holds: { kind: 'empty' }, { kind: 'text', text, movable } or
   * { kind: 'blocked' }, which is any screen where typing wouldn't go into an ordinary message.
   */
  function readInput(screen) {
    var rows = screen.rows;
    var rules = [];
    rows.forEach(function (r, i) { if (RULE.test(r.text)) rules.push(i); });
    var top = rules[rules.length - 2];
    var bottom = rules[rules.length - 1];
    if (rules.length < 2 || !/^[❯>](\s|$)/.test(rows[top + 1].text)) return { kind: 'blocked' };
    if (screen.cursorY <= top || screen.cursorY >= bottom) return { kind: 'blocked' };
    if (rows.slice(bottom + 1).some(function (r) { return /-- NORMAL --/.test(r.text); })) return { kind: 'blocked' };
    var lines = rows.slice(top + 1, bottom).map(function (r) { return r.text.slice(2); });
    var text = lines.join('\n').trimEnd();
    if (!text.trim() || (lines.length === 1 && isHint(rows[top + 1], screen, top, rows.slice(bottom + 1)))) return { kind: 'empty' };
    // Rows on screen can't be told from wrapped lines, and "[Pasted text #1]" stands for something longer.
    return { kind: 'text', text: text, movable: lines.length === 1 && !/\[(Pasted|Image)/.test(text) };
  }

  // "/..." can run a different command from a list you can't see here, and "!..." runs in the shell.
  // Characters nobody can see don't count as being in front of it.
  var COMMAND = /^[\s\p{C}\p{Default_Ignorable_Code_Point}]*[/!]/u;

  /** One message as it goes into the box. Control characters go, so it can't end the paste or press a key. */
  function frameMessage(text, paths) {
    var body = String(text).replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
    if (!paths.length && COMMAND.test(body)) throw new Error('command');   // checked on what is really sent
    var files = paths.map(function (p) {
      if (typeof p !== 'string' || !p || /["\x00-\x1f\x7f-\x9f]/.test(p)) throw new Error('bad_path');
      return '@"' + p + '"';
    });
    var out = files.concat(body ? [body] : []).join(' ');
    if (!body || /(^|\s)@\S*$/.test(body)) out += ' ';
    if (new TextEncoder().encode(out).length > MAX_BYTES) throw new Error('too_long');
    return out;
  }

  var SPACE = /^\s/;
  var UNSEEN = /^[\p{C}\p{Default_Ignorable_Code_Point}]/u;

  // One entry per character as a person counts them, by its base: a terminal drops skin tones and joined
  // emoji, and may keep an accent apart from its letter.
  function characters(text) {
    var out = [];
    for (var part of new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(text.trim())) {
      var first = String.fromCodePoint(part.segment.normalize('NFD').codePointAt(0));
      if (SPACE.test(first) || !UNSEEN.test(first)) out.push(first);
    }
    return out;
  }

  // The same characters in the same order. The box may break a line at a space or in the middle of a word.
  function sameWords(shown, message) {
    var a = characters(shown);
    var b = characters(message);
    var i = 0;
    var j = 0;
    while (i < a.length && j < b.length) {
      if (SPACE.test(b[j])) {
        if (!SPACE.test(a[i])) return false;
        while (i < a.length && SPACE.test(a[i])) i++;
        while (j < b.length && SPACE.test(b[j])) j++;
      } else if (a[i] === b[j]) { i++; j++; } else if (a[i] === '\n') i++;
      else return false;
    }
    return i === a.length && j === b.length;
  }

  /** Whether the box holds this message, or Claude's "[Pasted text #1 +3 lines]" for a long one with as many lines. */
  function holdsMessage(input, message) {
    if (input.kind !== 'text') return false;
    var pasted = /^\[Pasted text #\d+(?: \+(\d+) lines?)?\]$/.exec(input.text.trim());
    var breaks = message.split('\n').length - 1;
    if (pasted && (breaks > 1 || message.length > 500)) return Number(pasted[1] || 0) === breaks;
    return message.length < 20000 && sameWords(input.text, message);
  }

  /**
   * Enter is pressed in the same breath as seeing this exact message in the box, and never otherwise.
   * @param {{ read: () => Promise<object>, still: () => boolean, alive: () => boolean, paste: (text: string) => void, enter: () => void, wait: (ms: number) => Promise<void> }} io
   *   read waits for output already received to be drawn; still is false once the chat, the view or the connection isn't the one this began in;
   *   alive is the same but for the view, which no longer matters once Enter has gone
   * @returns {Promise<{ ok: boolean, why?: string, input?: object }>} why:
   *   'blocked', 'text', 'changed'   nothing was written
   *   'not-landed', 'stopped'        pasted, but Enter wasn't pressed
   *   'not-sent'                     Enter was pressed and the message is still in the box
   *   'unsure'                       Enter was pressed, and what happened couldn't be seen
   */
  async function sendMessage(io, message) {
    var found = await io.read();
    // Claude redraws in pieces, so one look can catch the box half drawn.
    for (var again = 0; found.kind === 'blocked' && again < REDRAW_LOOKS && io.still(); again++) {
      await io.wait(LOOK_EVERY_MS);
      found = await io.read();
    }
    if (!io.still()) return { ok: false, why: 'changed' };
    if (found.kind !== 'empty') return { ok: false, why: found.kind, input: found };
    io.paste(message);
    var input;
    for (var i = 0, landed = false; !landed; i++) {
      if (i === LOOKS) return { ok: false, why: 'not-landed' };
      await io.wait(LOOK_EVERY_MS);
      input = await io.read();
      if (!io.still()) return { ok: false, why: 'stopped' };
      landed = holdsMessage(input, message);
    }
    io.enter();
    for (i = 0; i < LOOKS; i++) {
      await io.wait(LOOK_EVERY_MS);
      input = await io.read();
      if (!io.alive()) return { ok: false, why: 'unsure' };
      if (input.kind === 'empty') return { ok: true };
    }
    return { ok: false, why: holdsMessage(input, message) ? 'not-sent' : 'unsure' };
  }

  return { readScreen: readScreen, readInput: readInput, frameMessage: frameMessage, holdsMessage: holdsMessage, sendMessage: sendMessage };
});
