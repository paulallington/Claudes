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
   * character: 'd' for the default colour, '#rrggbb', or 'p' and a palette number. end is the column after the last one used.
   */
  function readScreen(terminal) {
    var buffer = terminal.buffer.active;
    var rows = [];
    for (var y = buffer.baseY; y < buffer.baseY + terminal.rows; y++) {
      var line = buffer.getLine(y);
      var text = '';
      var style = [];
      var end = 0;
      for (var x = 0; line && x < line.length; x++) {
        var cell = line.getCell(x);
        if (!cell || cell.getWidth() === 0) continue;
        var chars = cell.getChars() || ' ';
        var s = (cell.isDim() ? 'dim ' : '') + (cell.isFgDefault() ? 'd' : cell.isFgRGB() ? '#' + cell.getFgColor().toString(16).padStart(6, '0') : 'p' + cell.getFgColor());
        text += chars;
        if (chars !== ' ') end = x + cell.getWidth();
        for (var i = 0; i < chars.length; i++) style.push(s);
      }
      rows.push({ text: text.trimEnd(), style: style, end: end });
    }
    return { rows: rows, cursorX: buffer.cursorX, cursorY: buffer.cursorY };
  }

  // Claude keeps a line like "✻ Osmosing… (12s · thinking)" at the left edge while it works, and replaces it when it's
  // done. Everything else it writes there starts with something else or is set in.
  /**
   * Codex's terminal, just after "/name" was pasted: is that all its box holds, and does its own list have that command?
   * With `rest`, what follows the name has been pasted too.
   */
  function codexHolds(screen, name, rest) {
    var line = screen.rows[screen.cursorY];
    if (!line || line.text !== '\u203a /' + name + (rest ? ' ' + rest : '')) return false;
    if (rest) return true;
    // Its list is the block of rows nearest the box. Further off is what was said before.
    function listed(step) {
      var y = screen.cursorY + step;
      while (screen.rows[y] && !screen.rows[y].text) y += step;
      for (; screen.rows[y] && screen.rows[y].text; y += step) if (screen.rows[y].text.indexOf('\u203a /' + name + ' ') === 0) return true;
      return false;
    }
    return listed(-1) || listed(1);
  }

  /** Codex's box is showing and empty, which is when it has its dim "Ask Codex to do anything" in it. */
  function codexReady(screen) {
    var line = screen.rows[screen.cursorY];
    return !!line && screen.cursorX === 2 && /^\u203a \S/.test(line.text) && line.style.slice(2, line.text.length).every(function (s) { return /^dim /.test(s); });
  }

  // Codex commands that stay on the chat they're typed in.
  var STAYS = /^(status|permissions|plan|goal|diff|init|mcp|plugins|skills|hooks|side|rename|copy|export|mention|ps|stop|usage|memories|config|experimental|theme|statusline|title|keymap|ide|voice|feedback|model|review|compact|vim|raw|pwd|approve|prompts:.*)$/;

  /**
   * Codex doesn't say when its own terminal goes to another chat. True if what's being typed there could do that:
   * a / command that isn't known to stay, or the left arrow that opens its list of agents.
   * @param {string} typed  what was typed since the last Enter
   */
  function codexMayMove(screen, data, typed) {
    if (/^\x1b[[O]D$/.test(data)) return codexReady(screen);
    if (data.indexOf('\r') < 0) return false;
    var line = screen.rows[screen.cursorY];
    return [typed, line && /^\u203a /.test(line.text) ? line.text.slice(2) : ''].some(function (text) {
      var m = /^\s*\/([\w:.-]*)(\s|$)/.exec(text);
      return !!m && !STAYS.test(m[1]);
    });
  }

  function isWorking(terminal) {
    var buffer = terminal.buffer.active;
    for (var y = buffer.baseY + terminal.rows - 1; y >= buffer.baseY; y--) {
      var line = buffer.getLine(y);
      if (line && /^[·✢✳✶✻✽*] \S.*…( \(|$)/.test(line.translateToString(true))) return true;
    }
    return false;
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
   * { kind: 'blocked' }, which is any screen where typing wouldn't go into an ordinary message. `box` says how the
   * text sits in it: how wide it is, where each row ends, and whether there's a space before the cursor.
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
    // Claude starts every row two in. A row that doesn't is something else, so all of it is kept.
    var inside = rows.slice(top + 1, bottom);
    var lines = inside.map(function (r, i) { return !i || /^( {2}|$)/.test(r.text) ? r.text.slice(2) : r.text; });
    var text = lines.join('\n').trimEnd();
    // Spaces can't be seen, but the cursor is after them.
    if (!text && (screen.cursorY !== top + 1 || screen.cursorX > 2)) return { kind: 'text', text: ' ', movable: lines.length === 1 };
    if (!text || (lines.length === 1 && isHint(rows[top + 1], screen, top, rows.slice(bottom + 1)))) return { kind: 'empty' };
    // Rows on screen can't be told from wrapped lines, and "[Pasted text #1]" stands for something longer.
    var ends = inside.map(function (r) { return r.end === undefined ? r.text.length : r.end; });
    // What's in front of the cursor on the first row, if everything after it is Claude's grey hint and it isn't offering a list.
    var offers = rows.slice(bottom + 1).some(function (r) { return /^ {2,6}(\/|…|[+◇*] |No commands match)/.test(r.text); });
    var hintAfter = inside.every(function (r, i) {
      for (var x = i ? 0 : screen.cursorX; x < r.text.length; x++) if (r.text[x] !== ' ' && !isGrey(r.style[x] || 'd')) return false;
      return true;
    });
    var command = !offers && hintAfter && screen.cursorY === top + 1 ? inside[0].text.slice(2, screen.cursorX).padEnd(screen.cursorX - 2) : '';
    var last = text.split('\n').length - 1;
    return {
      kind: 'text', text: text, movable: lines.length === 1 && !/\[(Pasted|Image)/.test(text),
      box: { command: command, offers: offers, width: rows[top].text.length, ends: ends, spaceAfter: screen.cursorY > top + 1 + last || screen.cursorX > ends[last] || ends[last] > rows[top].text.length - 4 }
    };
  }

  // "/..." can run a different command from a list you can't see here, and "!..." runs in the shell.
  // Characters nobody can see don't count as being in front of it.
  var COMMAND = /^[\s\p{C}\p{Default_Ignorable_Code_Point}]*[/!]/u;

  // The words without control characters, and each file in quotes.
  function clean(text, paths, args) {
    var body = String(text).replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
    if (!paths.length && !args && COMMAND.test(body)) throw new Error('command');   // checked on what is really sent
    return { body: body, files: paths.map(function (p) {
      if (typeof p !== 'string' || !p || /["\x00-\x1f\x7f-\x9f]/.test(p)) throw new Error('bad_path');
      return '"' + p + '"';
    }) };
  }

  function fits(message) {
    if (new TextEncoder().encode(message).length > MAX_BYTES) throw new Error('too_long');
    return message;
  }

  /** "/commit now" as { name: 'commit', rest: 'now' }, or null for anything that isn't a / command. */
  function parseCommand(text) {
    var m = /^\s*\/([\w:.-]+)(?:\s+([\s\S]*))?$/.exec(String(text));
    return m && { name: m[1], rest: (m[2] || '').trim() };
  }

  /** One message as it goes into the box. Control characters go, so it can't end the paste or press a key. `args`: it follows a command. */
  function frameMessage(text, paths, args) {
    var said = clean(text, paths, args);
    if (args && !said.body && !paths.length) return '';
    var out = said.files.map(function (f) { return '@' + f; }).concat(said.body ? [said.body] : []).join(' ');
    if (!said.body || /(^|\s)@\S*$/.test(said.body)) out += ' ';
    return fits(out);
  }

  /** One message as Codex's own server takes it: pictures as pictures, other files named ahead of the words. `args`: it follows a command. */
  function codexInput(text, paths, args) {
    var said = clean(text, paths, args);
    var isPicture = function (p) { return /\.(png|jpe?g|gif|webp)$/i.test(p); };
    var words = fits(said.files.filter(function (f, i) { return !isPicture(paths[i]); }).concat(said.body.trim() ? [said.body] : []).join(' '));
    return (words ? [{ type: 'text', text: words, text_elements: [] }] : [])
      .concat(paths.filter(isPicture).map(function (p) { return { type: 'localImage', path: p }; }));
  }

  // Characters as a person counts them. Ones nobody can see are left out.
  function characters(text) {
    var out = [];
    for (var part of new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(text.normalize('NFC'))) {
      if (part.segment === '\n' || !/^[\p{C}\p{Default_Ignorable_Code_Point}]+$/u.test(part.segment) || part.segment === '\t') out.push(part.segment);
    }
    return out;
  }

  // A terminal draws an emoji its own way: without its skin tone, or only the first of a joined group.
  function sameCharacter(shown, sent) {
    if (shown === sent || (/^[^\S\n]$/.test(sent) && shown === ' ')) return true;
    function plain(c) { return c.replace(/[\p{Default_Ignorable_Code_Point}\p{Emoji_Modifier}\u20e3]/gu, ''); }
    var a = plain(shown);
    var b = plain(sent);
    return a === b || (/^\p{Extended_Pictographic}/u.test(b) && a.codePointAt(0) === b.codePointAt(0));
  }

  // The same characters in the same order. A new row stands for a line break, the spaces a line was
  // wrapped at, or a word too long for the space that was left.
  function sameWords(input, message) {
    var sent = characters(message);
    var j = 0;
    function gap(c) { return c === ' ' || c === '\t'; }
    function spaces(list, at) { var n = at; while (list[n] === ' ') n++; return n - at; }
    function restOfWord() {
      var n = 0;
      for (var k = j; k < sent.length && !gap(sent[k]) && sent[k] !== '\n'; k++) n += sent[k] < '\u1100' ? 1 : 2;
      return n;
    }
    var rows = input.text.split('\n');
    for (var r = 0; r < rows.length; r++) {
      var shown = characters(rows[r]);
      var i = 0;
      if (r) {
        var from = j;
        while (gap(sent[j])) j++;
        if (sent[j] === '\n') j++;
        else {
          if (j === from && !(input.box && input.box.ends[r - 1] + restOfWord() > input.box.width - 4)) return false;
          while (j > from && gap(shown[i])) i++;
        }
      }
      for (; i < shown.length; i++, j++) {
        if (sent[j] === '\t' && shown[i] === ' ') { while (shown[i + 1] === ' ') i++; } else if (j >= sent.length || !sameCharacter(shown[i], sent[j])) return false;
        // Some emoji are given two columns and drawn in one, which leaves a gap that isn't a space.
        else if (/[\p{Extended_Pictographic}\u20e3]/u.test(sent[j]) && spaces(shown, i + 1) === spaces(sent, j + 1) + 1) i++;
      }
    }
    // A space at the end is there to close a list of files. Without it Enter would pick one instead.
    if (gap(sent[sent.length - 1]) && input.box && (!input.box.spaceAfter || input.box.offers)) return false;
    return !sent.slice(j).join('').trim();
  }

  /** Whether the box holds this message, or Claude's "[Pasted text #1 +3 lines]" for a long one with as many lines. */
  function holdsMessage(input, message) {
    if (input.kind !== 'text') return false;
    var pasted = /^\[Pasted text #\d+(?: \+(\d+) lines?)?\]$/.exec(input.text.trim());
    var breaks = message.split('\n').length - 1;
    if (pasted && (breaks > 1 || message.length > 500)) return Number(pasted[1] || 0) === breaks;
    return message.length < 20000 && sameWords(input, message);
  }

  // The box holds "/name " and whatever goes with it. Pasted as one, a long command would be taken for plain words.
  function holdsCommand(input, command, rest) {
    if (input.kind !== 'text' || !input.box || input.box.offers) return false;
    if (!rest) return input.box.command === command;
    var head = input.text.slice(0, command.length);
    if (head.trimEnd() !== command.trimEnd()) return false;
    // The words can start on the next row, if the first of them didn't fit.
    return holdsMessage(Object.assign({}, input, { text: input.text.slice(head.trimEnd().length + (/\n$/.test(head) ? 0 : 1)) }), rest);
  }

  /**
   * Enter is pressed in the same breath as seeing this exact message in the box, and never otherwise.
   * @param {{ read: () => Promise<object>, still: () => boolean, alive: () => boolean, paste: (text: string) => void, enter: () => void, wait: (ms: number) => Promise<void> }} io
   *   read waits for output already received to be drawn; still is false once the chat, the view or the connection isn't the one this began in,
   *   or anything else has been typed there;
   *   alive is the same but for the view, which no longer matters once Enter has gone
   * @param {string} message
   * @param {string} [command]  "/name ", when the message goes with a command; it can then be empty
   * @returns {Promise<{ ok: boolean, why?: string, input?: object }>} why:
   *   'blocked', 'text', 'changed'   nothing was written
   *   'not-landed', 'stopped'        pasted, but Enter wasn't pressed
   *   'not-sent'                     Enter was pressed and the message is still in the box
   *   'unsure'                       Enter was pressed, and what happened couldn't be seen
   */
  async function sendMessage(io, message, command) {
    var found = await io.read();
    // Claude redraws in pieces, so one look can catch the box half drawn.
    for (var again = 0; found.kind === 'blocked' && again < REDRAW_LOOKS && io.still(); again++) {
      await io.wait(LOOK_EVERY_MS);
      found = await io.read();
    }
    if (!io.still()) return { ok: false, why: 'changed' };
    // The box is empty and nothing else has written to it, so whatever is in it next is this.
    if (found.kind !== 'empty') return { ok: false, why: found.kind, input: found };
    var input;
    var holds = function () { return command ? holdsCommand(input, command, message) : holdsMessage(input, message); };
    async function put(text, landed) {
      io.paste(text);
      for (var i = 0; i < LOOKS; i++) {
        await io.wait(LOOK_EVERY_MS);
        input = await io.read();
        if (!io.still()) return 'stopped';
        if (landed()) return '';
      }
      return 'not-landed';
    }
    var why = command ? await put(command, function () { return holdsCommand(input, command, ''); }) : '';
    if (!why && message) why = await put(message, holds);
    if (why) return { ok: false, why: why };
    io.enter();
    for (var i = 0; i < LOOKS; i++) {
      await io.wait(LOOK_EVERY_MS);
      input = await io.read();
      if (!io.alive()) return { ok: false, why: 'unsure' };
      // A command that opens a menu: that takes the box's place.
      if (input.kind === 'empty' || (io.menu && input.kind === 'blocked')) return { ok: true };
    }
    return { ok: false, why: holds() ? 'not-sent' : 'unsure' };
  }

  return { readScreen: readScreen, isWorking: isWorking, codexHolds: codexHolds, codexReady: codexReady, codexMayMove: codexMayMove, readInput: readInput, parseCommand: parseCommand, frameMessage: frameMessage, codexInput: codexInput, holdsMessage: holdsMessage, sendMessage: sendMessage };
});
