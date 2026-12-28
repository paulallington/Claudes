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

  var MAX_TEXT = 100000;
  var RULE = /^─{8,}(.*─)?$/;   // the box's top rule can carry a session name
  var LOOK_EVERY_MS = 60;
  var LOOKS = 60;

  /**
   * The live screen of an xterm terminal, wherever it is scrolled to. style is one value per
   * character: 'd' for the default colour, something else otherwise.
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
        var s = (cell.isDim() ? 'dim ' : '') + (cell.isFgDefault() ? 'd' : cell.getFgColorMode() + ':' + cell.getFgColor());
        text += chars;
        for (var i = 0; i < chars.length; i++) style.push(s);
      }
      rows.push({ text: text.trimEnd(), style: style });
    }
    return { rows: rows, cursorX: buffer.cursorX, cursorY: buffer.cursorY };
  }

  // Claude's greyed-out suggestion: all one colour that isn't the typing colour, cursor still at the start.
  function isHint(row, screen, top) {
    if (screen.cursorY !== top + 1 || screen.cursorX !== 2 || /^[/!@#[]/.test(row.text.slice(2))) return false;
    var first = row.style[2];
    if (first === 'd') return false;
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
    var text = lines.join('\n').trim();
    if (!text || (lines.length === 1 && isHint(rows[top + 1], screen, top))) return { kind: 'empty' };
    // Rows on screen can't be told from wrapped lines, and "[Pasted text #1]" stands for something longer.
    return { kind: 'text', text: text, movable: lines.length === 1 && !/\[(Pasted|Image)/.test(text) };
  }

  // "/..." can run a different command from a list you can't see here, and "!..." runs in the shell.
  // Characters nobody can see don't count as being in front of it.
  var COMMAND = /^[\s\p{C}\p{Default_Ignorable_Code_Point}]*[/!]/u;

  /** One message as it goes into the box. Control characters go, so it can't end the paste or press a key. */
  function frameMessage(text, paths) {
    var body = String(text).replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
    if (body.length > MAX_TEXT) throw new Error('too_long');
    if (!paths.length && COMMAND.test(body)) throw new Error('command');   // checked on what is really sent
    var files = paths.map(function (p) {
      if (typeof p !== 'string' || !p || /["\x00-\x1f\x7f-\x9f]/.test(p)) throw new Error('bad_path');
      return '@"' + p + '"';
    });
    var out = files.concat(body ? [body] : []).join(' ');
    return !body || /(^|\s)@\S*$/.test(body) ? out + ' ' : out;
  }

  /** The files frameMessage put at the front of a message, by name. */
  function showMentions(text) {
    var out = '';
    var rest = String(text);
    for (var m; (m = /^@"([^"\n]+)"\s*/.exec(rest)); rest = rest.slice(m[0].length)) {
      var name = m[1].split(/[\\/]/).pop();
      out += '[' + (/^image-[0-9a-f-]{36}\./.test(name) ? 'Pasted image' : name) + '] ';
    }
    return (out + rest).trim();
  }

  /**
   * @param {{ read: () => object, paste: (text: string) => void, enter: () => void, wait: (ms: number) => Promise<void> }} io
   * @returns {Promise<{ ok: boolean, why?: string, input?: object }>} why: 'blocked' and 'text' wrote nothing;
   *   'not-landed' pasted but never saw it arrive; 'not-sent' pressed Enter but the text is still there
   */
  async function sendMessage(io, message) {
    var found = io.read();
    if (found.kind !== 'empty') return { ok: false, why: found.kind, input: found };
    async function until(test) {
      for (var i = 0; i < LOOKS; i++) {
        await io.wait(LOOK_EVERY_MS);
        if (test(io.read().kind)) return true;
      }
      return false;
    }
    io.paste(message);
    if (!await until(function (kind) { return kind === 'text'; })) return { ok: false, why: 'not-landed' };
    io.enter();
    if (!await until(function (kind) { return kind !== 'text'; })) return { ok: false, why: 'not-sent' };
    return { ok: true };
  }

  return { readScreen: readScreen, readInput: readInput, frameMessage: frameMessage, showMentions: showMentions, sendMessage: sendMessage };
});
