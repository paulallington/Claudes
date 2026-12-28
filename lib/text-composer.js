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
    unlisted: "Not sent. That isn't one of the commands that can run from here, so use Terminal.",
    no_list: "Not sent. Claude's list of commands couldn't be read, so use Terminal.",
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
    function rank(c) {
      var n = c.name.toLowerCase();
      if (n === t) return 0;
      if (n.indexOf(t) === 0) return 1;
      if (n.split(/[:_-]+/).some(function (part) { return part.indexOf(t) === 0; })) return 2;
      return n.indexOf(t) > 0 ? 3 : 4;
    }
    return list.map(function (c) { return { c: c, r: rank(c) }; }).filter(function (x) { return x.r < 4; })
      .sort(function (a, b) { return a.r - b.r; }).map(function (x) { return x.c; });
  }

  var menus = 0;

  /**
   * The list that opens when a message starts with "/".
   * @param {HTMLTextAreaElement} box
   * @param {() => Promise<Array<{ name: string, description: string, hint: string }>|null>} load
   * @param {(name: string) => void} choose
   */
  function commandMenu(box, load, choose) {
    var root = el('div', 'tv-menu');
    var id = 'tv-menu-' + (++menus);
    root.id = id;
    root.hidden = true;
    root.setAttribute('role', 'listbox');
    root.setAttribute('aria-label', 'Commands');
    box.setAttribute('aria-controls', id);
    box.setAttribute('aria-autocomplete', 'list');
    var list = null;      // as last read
    var shown = [];
    var at = 0;
    var typed = null;     // what follows the "/", or null when this isn't open
    var closedOn = null;  // Escape was pressed with this typed

    function close() {
      typed = null;
      root.hidden = true;
      box.removeAttribute('aria-activedescendant');
    }

    function mark(i) {
      if (root.children[at]) root.children[at].setAttribute('aria-selected', 'false');
      at = i;
      var row = root.children[at];
      row.setAttribute('aria-selected', 'true');
      row.scrollIntoView({ block: 'nearest' });
      box.setAttribute('aria-activedescendant', row.id);
    }

    function draw(problem) {
      shown = list ? matchCommands(list, typed) : [];
      root.hidden = false;
      if (!shown.length) {
        box.removeAttribute('aria-activedescendant');
        root.replaceChildren(el('div', 'tv-menu-note', problem || (list ? 'No command here by that name. Ones that open a menu need Terminal.' : "Getting Claude's commands\u2026")));
        return;
      }
      root.replaceChildren.apply(root, shown.map(function (c, i) {
        var row = el('div', 'tv-menu-row');
        row.id = id + '-' + i;
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', 'false');
        var name = el('div', 'tv-menu-name', '/' + c.name);
        if (c.hint) name.append(el('span', 'tv-menu-hint', ' ' + c.hint));
        row.append(name, el('div', 'tv-menu-about', c.description));
        row.title = c.description;
        row.addEventListener('mousedown', function (e) { e.preventDefault(); });   // keep the typing cursor
        row.addEventListener('click', function () { close(); choose(c.name); });
        return row;
      }));
      at = 0;
      mark(0);
    }

    function update() {
      var m = box.readOnly ? null : /^\/([\w:.-]*)$/.exec(box.value);
      if (!m || m[1] === closedOn) { if (!m) closedOn = null; close(); return; }
      closedOn = null;
      var opening = typed === null;
      typed = m[1];
      draw();
      if (!opening) return;
      load().then(function (now) {
        var same = now && list && JSON.stringify(now) === JSON.stringify(list);
        if (now) list = now;
        if (typed !== null && !same) draw(now ? '' : "Claude's commands couldn't be read. They still work in Terminal.");
      });
    }

    return {
      el: root,
      update: update,
      close: close,
      /** True if the key was for the list. Enter on a name typed in full isn't: that sends it. */
      key: function (e) {
        if (typed === null) return false;
        if (e.key === 'Escape') { closedOn = typed; close(); return true; }
        if (!shown.length) return false;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { mark((at + (e.key === 'ArrowDown' ? 1 : shown.length - 1)) % shown.length); return true; }
        if (e.shiftKey || (e.key !== 'Tab' && e.key !== 'Enter')) return false;
        var name = shown[at].name;
        close();
        if (e.key === 'Enter' && box.value === '/' + name) return false;
        choose(name);
        return true;
      }
    };
  }

  function newDraft(text) {
    // busy: '' or 'sending' or 'moving'. left: a message that may still be in the terminal's box. view: the box showing this draft, if one is open.
    return { text: text || '', files: [], busy: '', saving: 0, notice: null, left: '', gone: false, view: null };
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
   *   commands: null | (() => Promise<object[]|null>),        what "/" offers; null offers nothing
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
    var menu = deps.commands && commandMenu(box, deps.commands, function (name) {
      draft.notice = null;
      setText('/' + name + ' ');
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
    });
    if (menu) root.prepend(menu.el);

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

    function chipFor(f) {
      var chip = el('span', 'tv-chip');
      if (f.url) { var img = el('img'); img.src = f.url; img.alt = ''; chip.append(img); }
      var name = el('span', 'tv-chip-name', f.name);
      name.title = f.path;
      var remove = button('tv-chip-remove', '×', function () {
        if (draft.busy) return;
        if (f.url) URL.revokeObjectURL(f.url);
        draft.files.splice(draft.files.indexOf(f), 1);
        refresh();
        box.focus();
      });
      remove.setAttribute('aria-label', 'Remove ' + f.name);
      chip.append(name, remove);
      return chip;
    }

    function show() {
      showNotice();
      strip.hidden = !draft.files.length;
      strip.replaceChildren.apply(strip, draft.files.map(chipFor));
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
        var own = !typed.trim() || typed.trim() === draft.left.trim();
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
      if (menu) menu.close();
      draft.busy = 'sending';
      say('');
      deps.send(draft.text, draft.files.map(function (f) { return f.path; })).catch(function () { return { ok: false, why: 'unsure' }; }).then(function (result) {
        draft.busy = '';
        if (/^(not-landed|stopped|not-sent|unsure)$/.test(result.why)) draft.left = result.message || '';
        if (!result.ok) { refused(result); return; }
        draft.left = '';
        dropFiles(draft);
        setText('');
      });
    });
    box.addEventListener('input', function () { draft.notice = null; setText(box.value); if (menu) menu.update(); });
    box.addEventListener('blur', function () { if (menu) menu.close(); });
    box.addEventListener('keydown', function (e) {
      if (menu && !e.isComposing && !e.ctrlKey && !e.altKey && !e.metaKey && menu.key(e)) { e.preventDefault(); e.stopPropagation(); return; }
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

  return { create: create, newDraft: newDraft, dispose: dispose, matchCommands: matchCommands };
});
