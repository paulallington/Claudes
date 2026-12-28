// The text view's message box: typing, pasted and dropped files, and what happened when you sent it.
// It knows nothing about the terminal; deps.send decides whether a message may go (text-compose.js).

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
    exited: 'Not sent. This session has ended.',
    offline: 'Not sent. Claudes has lost its connection to this terminal.',
    too_long: 'Not sent. That message is too long.',
    bad_path: "Not sent. One of those files has a name Claude can't be given.",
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

  /**
   * @param {{
   *   draft: { text: string, files: { name: string, path: string, url: string }[] },   kept by the column
   *   changed: () => void,                                    the draft's text changed
   *   send: (text: string, paths: string[]) => Promise<{ ok: boolean, why?: string, input?: object }>,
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
    box.placeholder = 'Message Claude';
    box.setAttribute('aria-label', 'Message Claude');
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

    var sending = false;
    var saving = 0;

    function say(text, actions) {
      notice.textContent = '';
      notice.hidden = !text;
      if (!text) return;
      notice.append(el('span', '', text));
      (actions || []).forEach(function (a) { notice.append(button('', a[0], a[1])); });
    }

    function fit() {
      box.style.height = 'auto';
      box.style.height = Math.min(box.scrollHeight + 2, 180) + 'px';
    }

    function update() {
      send.disabled = sending || saving > 0 || !(box.value.trim() || draft.files.length);
      send.textContent = sending ? 'Sending' : 'Send';
      box.readOnly = sending;
      attach.disabled = sending;
    }

    function showFiles() {
      strip.hidden = !draft.files.length;
      strip.replaceChildren.apply(strip, draft.files.map(function (f) {
        var chip = el('span', 'tv-chip');
        if (f.url) { var img = el('img'); img.src = f.url; img.alt = ''; chip.append(img); }
        var name = el('span', 'tv-chip-name', f.name);
        name.title = f.path;
        var remove = button('tv-chip-remove', '×', function () {
          if (sending) return;
          if (f.url) URL.revokeObjectURL(f.url);
          draft.files.splice(draft.files.indexOf(f), 1);
          showFiles();
          box.focus();
        });
        remove.setAttribute('aria-label', 'Remove ' + f.name);
        chip.append(name, remove);
        return chip;
      }));
      update();
    }

    function add(name, path, url) {
      if (draft.files.length >= MAX_FILES) { if (url) URL.revokeObjectURL(url); say('That is the most files one message can take (' + MAX_FILES + ').'); return; }
      if (draft.files.some(function (f) { return f.path === path; })) { if (url) URL.revokeObjectURL(url); return; }
      draft.files.push({ name: name, path: path, url: url });
      showFiles();
    }

    function addFiles(files) {
      if (sending) return;
      say('');
      Array.prototype.forEach.call(files, function (file) {
        var image = /^image\/(png|jpeg|gif|webp)$/.test(file.type);
        var path = deps.pathFor(file);
        if (path) { add(file.name, path, image ? URL.createObjectURL(file) : ''); return; }
        if (!image) { say("Couldn't add " + (file.name || 'that') + ". Only images can be pasted; drop other files from a folder."); return; }
        saving++;
        update();
        deps.saveImage(file).then(function (saved) { add('Pasted image', saved, URL.createObjectURL(file)); },
          function () { say("Couldn't save the pasted image."); })
          .then(function () { saving--; update(); });
      });
      box.focus();
    }

    function refused(result) {
      var typed = result.why === 'text' && result.input;
      var actions = [['Open Terminal', deps.openTerminal]];
      if (typed && typed.movable) {
        actions.unshift(['Move it here', function () {
          deps.moveTyped(typed.text).then(function (ok) {
            if (!ok) { say(WHY['not-cleared'], [['Open Terminal', deps.openTerminal]]); return; }
            box.value = typed.text + (box.value ? '\n' + box.value : '');
            edited();
            box.focus();
          });
        }]);
      }
      if (/^(too_long|bad_path)$/.test(result.why)) actions = [];
      var shown = typed ? '"' + (typed.text.length > 60 ? typed.text.slice(0, 60) + '...' : typed.text) + '"' : '';
      say((WHY[result.why] || "Not sent. Something went wrong, so check Terminal.") + shown, actions);
    }

    function edited() {
      draft.text = box.value;
      deps.changed();
      say('');
      fit();
      update();
    }

    root.addEventListener('submit', function (e) {
      e.preventDefault();
      if (send.disabled) return;
      sending = true;
      say('');
      update();
      deps.send(box.value, draft.files.map(function (f) { return f.path; })).catch(function () { return { ok: false, why: 'error' }; }).then(function (result) {
        sending = false;
        if (result.ok) {
          draft.files.forEach(function (f) { if (f.url) URL.revokeObjectURL(f.url); });
          draft.files.length = 0;
          box.value = '';
          edited();
        } else refused(result);
        showFiles();
      });
    });
    box.addEventListener('input', edited);
    box.addEventListener('keydown', function (e) {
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

    box.value = draft.text;
    say('');
    showFiles();

    return {
      el: root,
      addFiles: addFiles,
      addPath: function (path) { say(''); add(path.split(/[\\/]/).pop(), path, ''); box.focus(); },
      focus: function () { box.focus({ preventScroll: true }); },
      shown: fit
    };
  }

  return { create: create };
});
