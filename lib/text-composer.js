// The text view's message box: typing, pasted and dropped files, and what happened when you sent it.
// It knows nothing about the terminal; deps.send decides whether a message may go (text-compose.js).
//
// Everything that must outlive the box is in the draft: Text can be closed and opened again while a
// message is going or a picture is being saved, and there is only ever one send per draft.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TextComposer = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var MAX_FILES = 16;
  var WHY = {
    blocked: "Not sent. Claude's input box isn't showing, so it may be waiting for an answer in Terminal.",
    text: 'Not sent. There is already unsent text in Terminal: ',
    command: 'Not sent. Messages starting with / or ! need Terminal for now.',
    unlisted: "Not sent. That isn't a command this list knows. Check the name, or use Terminal.",
    no_list: "Not sent. The list of commands couldn't be read, so use Terminal.",
    unpicked: 'Not sent. Pick from the list that opens after it.',
    busy: 'Not sent. That would stop the work under way. Send it once that has finished.',
    codex_box: "Codex's own box wasn't ready for that, so it wasn't run. Check Terminal, where its name may still be typed.",
    one_line: 'Not sent. That command has to be on one line.',
    box_hidden: "Not sent. Codex's own box isn't showing in Terminal, so close what's open there first.",
    no_switch: "Couldn't change chats. This column is still on the one it had.",
    taken: 'Not sent. That chat is already open in another column.',
    moved: 'Not sent. Codex may be on another chat in Terminal, so your message could go to the wrong one. Type /resume and pick the chat you want.',
    unsent: "Not sent. That would lose what's typed in Terminal. Send or clear it there first.",
    no_files: "Not sent. That command doesn't take files. Remove them first.",
    no_words: "Not sent. That command doesn't take any words after it.",
    narrow: 'Not sent. This column is too narrow for that command. Widen it, or use Terminal.',
    exited: 'Not sent. This session has ended.',
    offline: 'Not sent. Claudes has lost its connection to this terminal.',
    changed: 'Not sent. This chat changed first.',
    stopped: "Stopped before sending. The message may be in Claude's input box in Terminal.",
    unsure: "Couldn't confirm that went. Check Terminal before sending it again.",
    too_long: 'Not sent. That message is too long.',
    bad_path: "Not sent. One of those files has a name that can't be sent.",
    waiting: 'Not sent. Codex is waiting for your answer in Terminal.',
    starting: "Not sent. Codex hasn't started this chat yet. It may be asking something in Terminal.",
    not_connected: "Not sent. Claudes isn't connected to this Codex chat, so type in Terminal.",
    refused: "Not sent. Codex wouldn't take it: ",
    'not-landed': "The message didn't show up in Claude's input box. Check Terminal before sending it again.",
    'not-sent': "The message is in Claude's input box but hasn't gone. Press Enter in Terminal to send it.",
    'not-cleared': "Couldn't clear the text in Terminal. Clear it there, then send."
  };

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(className, text, onClick) {
    var b = el('button', className, text);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  }

  /** Commands for what's been typed after the "/": names that start with it, then ones with a part that does, then any that have it. */
  function matchCommands(list, typed) {
    var t = typed.toLowerCase();
    function part(c) { return c.project ? 0 : c.terminal ? 2 : 1; }
    function rank(c) {
      var n = (c.label || c.name).toLowerCase();
      if (n === t) return 0;
      if (n.indexOf(t) === 0) return 1;
      if (n.split(/[\s:_-]+/).some(function (part) { return part.indexOf(t) === 0; })) return 2;
      return n.indexOf(t) > 0 ? 3 : 4;
    }
    return list.map(function (c) { return { c: c, r: t ? rank(c) : 0 }; }).filter(function (x) { return x.r < 4; })
      .sort(function (a, b) { return a.r - b.r || part(a.c) - part(b.c); }).map(function (x) { return x.c; });
  }

  /**
   * What the list should show for the words in the box, or null for nothing.
   * "/mod" lists commands. "/model " lists what can follow it, if that's a set of choices.
   * @returns {{ before: string, typed: string, from: object[], none?: string }|null}
   */
  function menuFor(text, list) {
    var m = /^\/([\w:.-]*)$/.exec(text);
    if (m) return { before: '/', typed: m[1], from: list };
    m = /^\/([\w:.-]+) (.*)$/.exec(text);
    var at = m && list.find(function (c) { return c.name === m[1]; });
    if (!at || !at.choices) return null;
    var before = '/' + m[1] + ' ';
    var rest = m[2];
    for (;;) {
      var next = at.choices.find(function (c) { return c.choices && rest.indexOf(c.name + ' ') === 0; });
      if (!next) return { before: before, typed: rest, from: at.choices, none: at.none };
      before += next.name + ' ';
      rest = rest.slice(next.name.length + 1);
      at = next;
    }
  }

  var menus = 0;

  /**
   * The list that opens when a message starts with "/".
   * @param {HTMLTextAreaElement} box
   * @param {string} who
   * @param {() => Promise<Array<{ name: string, description: string, hint: string, project: boolean, choices?: object[] }>|null>} load
   * @param {(text: string, done: boolean) => void} choose  what the box should now say; done: the last of its choices was made
   */
  function commandMenu(box, who, load, choose) {
    var root = el('div', 'tv-menu');
    var id = 'tv-menu-' + (++menus);
    root.id = id;
    root.hidden = true;
    root.setAttribute('role', 'listbox');
    root.setAttribute('aria-label', 'Commands');
    box.setAttribute('aria-controls', id);
    box.setAttribute('aria-autocomplete', 'list');
    var list = null;      // as last read
    var now = null;       // what's being listed (menuFor), or null when this isn't open
    var shown = [];
    var rows = [];
    var at = 0;
    var closedOn = null;  // Escape was pressed with this in the box

    function close() {
      now = null;
      root.hidden = true;
      box.removeAttribute('aria-activedescendant');
    }

    function mark(i) {
      if (rows[at]) rows[at].setAttribute('aria-selected', 'false');
      at = i;
      rows[at].setAttribute('aria-selected', 'true');
      rows[at].scrollIntoView({ block: 'nearest' });
      box.setAttribute('aria-activedescendant', rows[at].id);
    }

    function pick(c) {
      var text = now.before + c.name + ' ';
      var done = now.before !== '/' && !c.choices;
      close();
      choose(done ? text.trim() : text, done);
      if (!done) update();
    }

    function rowFor(c, i) {
      var row = el('div', 'tv-menu-row');
      row.id = id + '-' + i;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', 'false');
      var name = el('div', 'tv-menu-name', (now.before === '/' ? '/' : '') + (c.label || c.name));
      if (c.hint) name.append(el('span', 'tv-menu-hint', ' ' + c.hint));
      if (now.typed && (c.project || c.terminal)) name.prepend(el('span', 'tv-menu-tag', c.project ? 'This project' : 'Opens Terminal'));
      row.append(name, el('div', 'tv-menu-about', c.description));
      row.title = c.description;
      row.addEventListener('mousedown', function (e) { e.preventDefault(); });   // keep the typing cursor
      row.addEventListener('click', function () { pick(c); });
      return row;
    }

    function group(title, some) {
      var g = el('div', 'tv-menu-group');
      g.setAttribute('role', 'group');
      g.setAttribute('aria-label', title);
      var heading = el('div', 'tv-menu-title', title);
      heading.setAttribute('aria-hidden', 'true');
      g.append(heading);
      some.forEach(function (row) { g.append(row); });
      return g;
    }

    function draw(problem) {
      shown = list ? matchCommands(now.from, now.typed) : [];
      root.hidden = false;
      if (!shown.length) {
        rows = [];
        box.removeAttribute('aria-activedescendant');
        root.replaceChildren(el('div', 'tv-menu-note', problem || (!list ? 'Getting ' + who + "'s commands\u2026"
          : now.before === '/' ? 'No command by that name.' : (!now.from.length && now.none) || 'Nothing here by that name.')));
        return;
      }
      rows = shown.map(rowFor);
      var own = shown.filter(function (c) { return c.project; }).length;
      var there = shown.filter(function (c) { return !c.project && c.terminal; }).length;
      var groups = [['This project', rows.slice(0, own)], ['Everywhere', rows.slice(own, rows.length - there)], ['Opens Terminal', rows.slice(rows.length - there)]]
        .filter(function (g) { return g[1].length; });
      // Headings are for looking through the lot. Once you're typing, the closest name comes first wherever it runs.
      root.replaceChildren.apply(root, !now.typed && (own || there) ? groups.map(function (g) { return group(g[0], g[1]); }) : rows);
      // A name typed in full is the one meant. Next best is the usual choice, then the top of the list.
      var typed = now.typed.toLowerCase();
      var start = shown.findIndex(function (c) { return c.name.toLowerCase() === typed; });
      if (start < 0 && !typed) start = shown.findIndex(function (c) { return c.usual; });
      root.scrollTop = 0;
      at = 0;
      mark(Math.max(0, start));
    }

    function update() {
      var text = box.readOnly ? '' : box.value;
      var next = menuFor(text, list || []);
      if (text !== closedOn) closedOn = null;
      if (!next || closedOn !== null) { close(); return; }
      var opening = !now;
      now = next;
      draw();
      if (!opening) return;
      load().then(function (got) {
        var same = got && list && JSON.stringify(got) === JSON.stringify(list);
        if (got) list = got;
        if (now && same) return;
        // "/resume " can be typed before there's a list to look it up in.
        now = document.activeElement === box && closedOn === null && !box.readOnly ? menuFor(box.value, list || []) : null;
        if (now) draw(got ? '' : who + "'s commands couldn't be read. They still work in Terminal."); else close();
      });
    }

    return {
      el: root,
      update: update,
      close: close,
      /** True if the key was for the list. Enter on a command typed in full isn't: that sends it. */
      key: function (e) {
        if (!now) return false;
        if (e.key === 'Escape') { closedOn = box.value; close(); return true; }
        if (!shown.length) return false;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { mark((at + (e.key === 'ArrowDown' ? 1 : shown.length - 1)) % shown.length); return true; }
        if (e.shiftKey || (e.key !== 'Tab' && e.key !== 'Enter')) return false;
        if (e.repeat) return true; // still held down from the last choice
        var c = shown[at];
        if (e.key === 'Enter' && !c.choices && box.value === now.before + c.name) { close(); return false; }
        pick(c);
        return true;
      }
    };
  }

  function newDraft(text) {
    // busy: '' or 'sending' or 'moving'. left: a message that may still be in the terminal's box, and leftFrom: the words here it was sent from. use: a Codex model to go with the next message. view: the box showing this draft, if one is open.
    return { text: text || '', files: [], busy: '', saving: 0, notice: null, left: '', leftFrom: '', use: null, gone: false, view: null };
  }

  function dropFiles(draft) {
    draft.files.splice(0).forEach(function (f) { if (f.url) URL.revokeObjectURL(f.url); });
  }

  /** The column has gone. A picture still being saved is then not added. */
  function dispose(draft) {
    draft.gone = true;
    draft.view = null;
    dropFiles(draft);
  }

  /**
   * @param {{
   *   who: string,                                            who the message is for: Claude or Codex
   *   draft: object,                                          from newDraft; kept by the column
   *   changed: () => void,                                    the draft's text changed
   *   commands: () => Promise<object[]|null>,        what "/" offers
   *   send: (text: string, paths: string[]) => Promise<{ ok: boolean, why?: string, input?: object, message?: string }>,   message: what was typed there
   *   moveTyped: (text: string) => Promise<boolean>,          clear the terminal's input box
   *   pathFor: (file: File) => string,                        '' for something that isn't on disk
   *   saveImage: (file: File) => Promise<string>,
   *   openTerminal: () => void
   * }} deps
   */
  function create(deps) {
    var draft = deps.draft;
    var root = el('form', 'tv-composer');
    var notice = el('div', 'tv-notice');
    notice.setAttribute('role', 'alert');
    var strip = el('div', 'tv-files');
    var row = el('div', 'tv-compose-row');
    var box = el('textarea', 'tv-input');
    box.rows = 1;
    box.placeholder = 'Message ' + deps.who;
    box.setAttribute('aria-label', box.placeholder);
    var picker = el('input');
    picker.type = 'file';
    picker.multiple = true;
    picker.hidden = true;
    var attach = button('tv-attach', '+', function () { picker.click(); });
    attach.title = 'Add files';
    attach.setAttribute('aria-label', 'Add files');
    var send = el('button', 'tv-send', 'Send');
    send.type = 'submit';
    row.append(attach, box, send, picker);
    root.append(notice, strip, row);
    var menu = commandMenu(box, deps.who, deps.commands, function (text, done) {
      draft.notice = null;
      setText(text);
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
      if (done) root.requestSubmit();
    });
    root.prepend(menu.el);

    // Whichever box is open for this draft now, which may not be the one that started the work.
    function refresh() { if (draft.view) draft.view(); }

    function say(text, typed, plain) {
      draft.notice = text ? { text: text, typed: typed || '', plain: !!plain } : null;
      refresh();
    }

    function showNotice() {
      var n = draft.notice;
      notice.replaceChildren();
      notice.hidden = !n;
      if (!n) return;
      notice.append(el('span', '', n.text));
      if (n.typed) notice.append(button('', 'Move it here', function () { move(n.typed); }));
      if (!n.plain) notice.append(button('', 'Open Terminal', deps.openTerminal));
    }

    function fit() {
      box.style.height = 'auto';
      box.style.height = Math.min(box.scrollHeight + 2, 180) + 'px';
    }

    function chip(text, title, label, remove) {
      var node = el('span', 'tv-chip');
      var name = el('span', 'tv-chip-name', text);
      name.title = title;
      var x = button('tv-chip-remove', '×', function () {
        if (draft.busy) return;
        remove();
        refresh();
        box.focus();
      });
      x.setAttribute('aria-label', label);
      node.append(name, x);
      return node;
    }

    function chipFor(f) {
      var node = chip(f.name, f.path, 'Remove ' + f.name, function () {
        if (f.url) URL.revokeObjectURL(f.url);
        draft.files.splice(draft.files.indexOf(f), 1);
      });
      if (f.url) { var img = el('img'); img.src = f.url; img.alt = ''; node.prepend(img); }
      return node;
    }

    function useChip() {
      var text = 'From your next message: ' + draft.use.model + ', ' + draft.use.effort;
      var node = chip(text, text, 'Keep the model as it is', function () { draft.use = null; });
      node.classList.add('tv-chip-use');
      return node;
    }

    function show() {
      showNotice();
      strip.hidden = !draft.files.length && !draft.use;
      strip.replaceChildren.apply(strip, (draft.use ? [useChip()] : []).concat(draft.files.map(chipFor)));
      if (box.value !== draft.text) box.value = draft.text;
      fit();
      send.disabled = !!draft.busy || draft.saving > 0 || !(draft.text.trim() || draft.files.length);
      send.textContent = draft.busy === 'sending' ? 'Sending' : 'Send';
      box.readOnly = !!draft.busy;
      attach.disabled = !!draft.busy;
    }

    function setText(text) {
      draft.text = text;
      deps.changed();
      refresh();
    }

    function add(name, path, picture) {
      if (draft.gone || draft.files.some(function (f) { return f.path === path; })) return;
      if (draft.files.length >= MAX_FILES) { say('That is the most files one message can take (' + MAX_FILES + ').', '', true); return; }
      draft.files.push({ name: name, path: path, url: picture ? URL.createObjectURL(picture) : '' });
      refresh();
    }

    function addFiles(files) {
      if (draft.busy) return;
      say('');
      Array.prototype.forEach.call(files, function (file) {
        var image = /^image\/(png|jpeg|gif|webp)$/.test(file.type);
        var path = deps.pathFor(file);
        if (path) { add(file.name, path, image && file); return; }
        if (!image) { say("Couldn't add " + (file.name || 'that') + '. Only images can be pasted; drop other files from a folder.', '', true); return; }
        // Send waits for this, so a picture can't miss its message or join the next one unseen.
        draft.saving++;
        refresh();
        deps.saveImage(file).then(function (saved) { add('Pasted image', saved, file); },
          function () { say("Couldn't save the pasted image.", '', true); })
          .then(function () { draft.saving--; refresh(); });
      });
      box.focus();
    }

    function move(typed) {
      if (draft.busy) return;
      draft.busy = 'moving';
      refresh();
      deps.moveTyped(typed).catch(function () { return false; }).then(function (ok) {
        draft.busy = '';
        if (!ok) { say(WHY['not-cleared']); return; }
        draft.notice = null;
        // A send that stopped part way left its own message there: that's this draft and its files, not more
        // to add to them. If it has been changed since, it's kept as well.
        var own = !typed.trim() || (typed.trim() === draft.left.trim() && draft.text === draft.leftFrom);
        draft.left = '';
        setText(own ? draft.text : typed + (draft.text ? '\n' + draft.text : ''));
        box.focus();
      });
    }

    function refused(result) {
      var typed = result.why === 'text' && result.input ? result.input : null;
      var shown = typed ? '"' + (typed.text.length > 60 ? typed.text.slice(0, 60) + '...' : typed.text) + '"' : result.detail || '';
      say((WHY[result.why] || 'Not sent. Something went wrong, so check Terminal.') + shown,
        typed && typed.movable ? typed.text : '', /^(too_long|bad_path)$/.test(result.why));
    }

    root.addEventListener('submit', function (e) {
      e.preventDefault();
      if (send.disabled || draft.busy) return;
      menu.close();
      draft.busy = 'sending';
      say('');
      deps.send(draft.text, draft.files.map(function (f) { return f.path; })).catch(function () { return { ok: false, why: 'unsure' }; }).then(function (result) {
        draft.busy = '';
        if (/^(not-landed|stopped|not-sent|unsure)$/.test(result.why)) { draft.left = result.message || ''; draft.leftFrom = draft.text; }
        if (!result.ok) { refused(result); return; }
        draft.left = '';
        dropFiles(draft);
        setText('');
      });
    });
    box.addEventListener('input', function () { draft.notice = null; setText(box.value); menu.update(); });
    box.addEventListener('blur', function () { menu.close(); });
    box.addEventListener('keydown', function (e) {
      if (!e.isComposing && !e.ctrlKey && !e.altKey && !e.metaKey && menu.key(e)) { e.preventDefault(); e.stopPropagation(); return; }
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.ctrlKey || e.altKey || e.metaKey) return;
      e.preventDefault();
      if (!e.repeat) root.requestSubmit();
    });
    box.addEventListener('paste', function (e) {
      // Copying cells or a web page puts a picture beside the text; the text is what was meant.
      if (!e.clipboardData.files.length || e.clipboardData.getData('text/plain')) return;
      e.preventDefault();
      addFiles(e.clipboardData.files);
    });
    picker.addEventListener('change', function () { addFiles(picker.files); picker.value = ''; });

    // The same words need more lines in a narrower column.
    var width = 0;
    new ResizeObserver(function () {
      if (root.clientWidth === width) return;
      width = root.clientWidth;
      fit();
    }).observe(root);

    draft.view = show;
    show();

    return {
      el: root,
      addFiles: addFiles,
      addPath: function (path) {
        if (draft.busy) return;
        say('');
        add(path.split(/[\\/]/).pop(), path);
        box.focus();
      },
      focus: function () { box.focus({ preventScroll: true }); },
      shown: fit,
      close: function () { if (draft.view === show) draft.view = null; }
    };
  }

  /** A draft that came from another window. unsure: it was being sent as the column moved. */
  function movedDraft(text, more) {
    var draft = newDraft(text);
    if (!more) return draft;
    draft.files = (more.files || []).map(function (f) { return { name: f.name, path: f.path, url: '' }; });
    draft.use = more.use || null;
    if (more.unsure) draft.notice = { text: WHY.unsure, typed: '', plain: false };
    return draft;
  }

  return { movedDraft: movedDraft, create: create, newDraft: newDraft, dispose: dispose, matchCommands: matchCommands, menuFor: menuFor };
});
