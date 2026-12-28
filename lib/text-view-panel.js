// The text view's DOM: one panel laid over a column's live terminal. It reads and copies; with
// deps.composer it also carries the message box, which is the only part that can lead to a write.
// Everything from a transcript is set as a text node, never as HTML.
//
// The rules (what to show, how to word it, where to land) are in text-view.js and markdown-lite.js.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./text-view'), require('./markdown-lite'), require('./text-compose'));
  else root.TextViewPanel = factory(root.TextView, root.MarkdownLite, root.TextCompose);
})(typeof self !== 'undefined' ? self : this, function (TextView, Markdown, Compose) {
  'use strict';

  var POLL_MS = 1000;
  // Older chunks fetched without being asked, to reach your question or the first unread reply.
  var MAX_AUTO_CHUNKS = 8;
  var AT_BOTTOM_PX = 40;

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

  function clock(ts) {
    if (!ts) return '';
    var d = new Date(ts);
    var time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === new Date().toDateString() ? time : d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' ' + time;
  }

  /**
   * @param {{
   *   read: (range: { before?: number, after?: number }) => Promise<object>,
   *   source: () => string,        which conversation the column is on; a change starts the panel again
   *   mark: () => number|null,     when you were last in this column, in ms
   *   attended: () => boolean,     you're in this column now, so following new replies is welcome
   *   state: () => { permission: boolean, working: boolean, exited: boolean },
   *   composer: object|null,       the message box (text-composer.js), when typing is switched on
   *   openTerminal: () => void, openLink: (url: string) => void, copy: (text: string) => Promise<any>
   * }} deps
   */
  function create(deps) {
    var root = el('div', 'text-view');
    root.tabIndex = -1;
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', 'Conversation');
    var scroller = el('div', 'tv-scroll');
    var older = button('tv-older', 'Show earlier', function () { loadOlder(MAX_AUTO_CHUNKS, true); });
    var list = el('div', 'tv-turns');
    var empty = el('div', 'tv-empty');
    var outbox = el('div', 'tv-turns tv-outbox');
    scroller.append(older, list, empty, outbox);
    var reading = el('div', 'tv-reading');
    var jump = button('tv-jump', 'New reply ↓', function () { reveal(jumpTo); });
    var foot = el('div', 'tv-foot');
    var status = el('span', 'tv-status');
    status.setAttribute('role', 'status');
    var toTerminal = button('tv-terminal', 'Open Terminal', function () { deps.openTerminal(); });
    foot.append(status, toTerminal);
    reading.append(scroller, jump);
    root.append(reading, foot);
    if (deps.composer) root.append(deps.composer.el);

    var entries = [];
    var turns = [];
    var start = 0;            // file offsets of what's loaded
    var end = 0;
    var loadedFor = null;     // the conversation those belong to
    var problem = '';
    var generation = 0;       // a reply to an older request is dropped
    var busy = false;
    var timer = null;
    var jumpTo = null;
    var unreadId = null;
    var sent = null;          // { text, at }: sent from here, not in the transcript yet
    var nodes = Object.create(null);   // id -> { node, signature }, kept so a selection survives an update

    // ---- Markdown data to elements ----

    function inline(parent, items) {
      items.forEach(function (i) {
        if (i.type === 'text') parent.append(i.text);
        else if (i.type === 'code') parent.append(el('code', '', i.text));
        else if (i.type === 'link') {
          var a = el('a', '', i.text);
          a.href = i.url;
          a.title = i.url;
          a.addEventListener('click', function (e) { e.preventDefault(); deps.openLink(i.url); });
          parent.append(a);
        } else inline(parent.appendChild(el(i.type)), i.children);
      });
      return parent;
    }

    function lines(parent, all) {
      all.forEach(function (l, i) { if (i) parent.append(el('br')); inline(parent, l); });
      return parent;
    }

    function listNode(l) {
      var node = el(l.ordered ? 'ol' : 'ul');
      if (l.ordered && l.start !== 1) node.start = l.start;
      l.items.forEach(function (item) {
        var li = inline(el('li'), item.children);
        item.lists.forEach(function (inner) { li.append(listNode(inner)); });
        node.append(li);
      });
      return node;
    }

    function block(b) {
      switch (b.type) {
        case 'heading': return inline(el('h' + Math.min(6, b.level + 2), 'tv-h' + Math.min(4, b.level)), b.children);
        case 'code': {
          var wrap = el('div', 'tv-code');
          var pre = el('pre');
          pre.append(el('code', '', b.text));
          wrap.append(pre, copyButton('Copy code', function () { return b.text; }));
          return wrap;
        }
        case 'list': return listNode(b);
        case 'quote': return lines(el('blockquote'), b.lines);
        case 'rule': return el('hr');
        case 'table': {
          var box = el('div', 'tv-table');
          var table = el('table');
          var headRow = table.createTHead().insertRow();
          b.head.forEach(function (c) { headRow.append(inline(el('th'), c)); });
          var body = table.createTBody();
          b.rows.forEach(function (r) { var tr = body.insertRow(); r.forEach(function (c) { tr.append(inline(el('td'), c)); }); });
          box.append(table);
          return box;
        }
        default: return lines(el('p'), b.lines);
      }
    }

    function copyButton(label, text) {
      var b = button('tv-copy', 'Copy', function () {
        Promise.resolve(deps.copy(text())).then(function () { b.textContent = 'Copied'; }, function () { b.textContent = "Couldn't copy"; })
          .then(function () { setTimeout(function () { b.textContent = 'Copy'; }, 1500); });
      });
      b.setAttribute('aria-label', label);
      return b;
    }

    // ---- Segments ----

    var STATES = { done: 'done', failed: 'failed', declined: 'you declined', background: 'in the background' };

    function segmentNode(s) {
      if (s.type === 'note') return el('div', 'tv-note', s.text);
      if (s.type === 'reply') {
        var node = el('div', 'tv-reply');
        var meta = el('div', 'tv-meta');
        meta.append(el('span', '', 'Claude ' + clock(s.ts)), copyButton('Copy reply', function () { return s.text; }));
        node.append(meta);
        Markdown.parseMarkdown(s.text).forEach(function (b) { node.append(block(b)); });
        return node;
      }
      var details = el('details', 'tv-activity');
      details.append(el('summary', '', TextView.activitySummary(s.tools)));
      var ul = el('ul');
      s.tools.forEach(function (t) {
        var li = el('li', t.state === 'failed' ? 'tv-failed' : '');
        li.append(el('span', 'tv-tool', TextView.toolLabel(t)));
        li.append(el('span', 'tv-state', STATES[t.state] || 'no result yet'));
        if (t.target) li.title = t.target;
        ul.append(li);
      });
      details.append(ul);
      return details;
    }

    function questionNode(q) {
      var node = el('div', 'tv-question');
      node.append(el('span', 'tv-sr', 'You asked: '), el('span', 'tv-question-text', Compose.showMentions(q.text)));
      node.title = 'You, ' + clock(q.ts) + '. Click to show it all.';
      node.addEventListener('click', function () {
        // Selecting text in a question isn't a request to fold it.
        if (String(window.getSelection())) return;
        node.classList.toggle('open');
      });
      return node;
    }

    // Reuse a node whose content hasn't changed; build it again otherwise, keeping an opened list open.
    function keep(next, id, signature, build) {
      var old = nodes[id];
      if (old && old.signature === signature) return (next[id] = old).node;
      var node = build();
      if (old && old.node.open) node.open = true;
      next[id] = { node: node, signature: signature };
      return node;
    }

    // Put `wanted` in `parent` in order, touching only what moved.
    function arrange(parent, wanted) {
      wanted.forEach(function (node, i) {
        if (parent.childNodes[i] !== node) parent.insertBefore(node, parent.childNodes[i] || null);
      });
      while (parent.childNodes.length > wanted.length) parent.lastChild.remove();
    }

    function render() {
      turns = TextView.buildTurns(entries);
      var next = Object.create(null);
      var divider = nodes['new-divider'] ? nodes['new-divider'].node : el('div', 'tv-new', 'New since you left');
      next['new-divider'] = { node: divider, signature: '' };
      arrange(list, turns.map(function (t) {
        var section = keep(next, 'turn-' + t.id, '', function () { return el('section', 'tv-turn'); });
        var parts = t.question ? [keep(next, 'q-' + t.id, t.question.text, function () { return questionNode(t.question); })] : [];
        t.segments.forEach(function (s) {
          if (s.id === unreadId) parts.push(divider);
          parts.push(keep(next, s.id, s.type === 'activity' ? JSON.stringify(s.tools) : s.text, function () { return segmentNode(s); }));
        });
        arrange(section, parts);
        return section;
      }));
      nodes = next;
      if (sent && entries.some(function (e) { return e.k === 'q' && e.ts >= sent.at - 1000; })) sent = null;
      outbox.replaceChildren();
      if (sent) outbox.append(questionNode({ text: sent.text, ts: sent.at }), el('div', 'tv-note', 'Sent. Claude hasn\u2019t picked it up yet.'));
      older.hidden = !(start > 0);
      empty.hidden = turns.length > 0 || !!sent;
      if (!turns.length) empty.textContent = problem || 'Nothing here yet. Claude saves the conversation once you send a message.';
      renderStatus();
    }

    function renderStatus() {
      var s = deps.state();
      var step = TextView.pendingStep(turns);
      var text = deps.composer ? 'Enter sends, Shift+Enter adds a line' : 'Reading only. Type in Terminal.';
      var waiting = false;
      if (s.exited) text = 'This session has ended.';
      else if (s.permission) { text = 'Claude needs your permission' + (step ? ': ' + step.label : ''); waiting = true; }
      else if (step && step.kind === 'question') { text = 'Claude is asking you a question'; waiting = true; }
      else if (step && step.kind === 'plan') { text = 'Claude has a plan for you to approve'; waiting = true; }
      else if (step && s.working) text = 'Working: ' + step.label;
      else if (step) { text = 'No result yet, so it may be waiting for you: ' + step.label; waiting = true; }
      else if (s.working) text = 'Claude is working';
      if (problem && turns.length) text = problem;
      if (status.textContent !== text) { status.textContent = text; status.title = text; }
      foot.classList.toggle('waiting', waiting);
      toTerminal.textContent = waiting ? 'Review in Terminal' : 'Open Terminal';
    }

    // ---- Reading ----

    function take(result) {
      if (!result || !result.ok) {
        problem = result && result.error === 'no_transcript' ? '' : "Couldn't read this conversation. It's still in Terminal.";
        return false;
      }
      problem = '';
      return true;
    }

    // Fetch older chunks until wantsOlder is satisfied or, when asked for, until something appears.
    function loadOlder(chunks, asked) {
      if (!(start > 0) || chunks < 1) return Promise.resolve();
      var mine = generation;
      return deps.read({ before: start }).then(function (r) {
        if (mine !== generation) return;
        if (!take(r)) { render(); return; }
        entries = r.entries.concat(entries);
        start = r.start;
        // Keep the words you were reading where they are.
        var fromBottom = scroller.scrollHeight - scroller.scrollTop;
        render();
        scroller.scrollTop = scroller.scrollHeight - fromBottom;
        return (asked ? !r.entries.length : wantsOlder()) ? loadOlder(chunks - 1, asked) : undefined;
      });
    }

    // The last question isn't loaded yet, or everything loaded is newer than when you left.
    function wantsOlder() {
      if (!(start > 0)) return false;
      if (!turns.some(function (t) { return t.question; })) return true;
      var mark = deps.mark();
      var first = entries.find(function (e) { return e.ts; });
      return !!(mark && first && first.ts > mark);
    }

    function load() {
      var mine = ++generation;
      // A new chat has no file, and may have no id, until its first message lands: still the same chat.
      if (loadedFor && loadedFor !== deps.source()) sent = null;
      loadedFor = deps.source();
      entries = []; start = end = 0; unreadId = null; jumpTo = null; problem = '';
      busy = true;
      return deps.read({}).then(function (r) {
        if (mine !== generation) return;
        if (take(r)) { entries = r.entries; start = r.start; end = r.end; }
        render();
        return wantsOlder() ? loadOlder(MAX_AUTO_CHUNKS) : undefined;
      }).then(function () {
        if (mine !== generation) return;
        land();
      }).catch(function () {
        if (mine === generation) { problem = "Couldn't read this conversation. It's still in Terminal."; render(); }
      }).then(function () { if (mine === generation) busy = false; });
    }

    function latestReplyId() { var l = TextView.landing(turns, null); return l && l.id; }

    // Go to the first unread reply, or the latest one, with your question above it.
    function land() {
      var target = TextView.landing(turns, deps.mark());
      unreadId = target && target.unread ? target.id : null;
      render();
      if (target) reveal(target.id); else scroller.scrollTop = scroller.scrollHeight;
    }

    function reveal(id) {
      showJump(null);
      var found = id && nodes[id];
      if (!found) return;
      var section = found.node.parentNode;
      var question = section.querySelector('.tv-question');
      var from = id === unreadId ? nodes['new-divider'].node : found.node;
      // The question sticks to the top of the panel, so leave room for it.
      var y = from.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      scroller.scrollTop = Math.max(0, y - (question ? question.offsetHeight : 0) - 8);
    }

    function showJump(id) {
      jumpTo = id;
      jump.hidden = !id;
    }

    function poll() {
      if (busy || document.hidden || root.offsetParent === null) return;
      // Another conversation, or nothing was saved when we first looked: start as if just opened.
      if (deps.source() !== loadedFor || !(end > 0)) { load(); return; }
      renderStatus();
      busy = true;
      var mine = generation;
      deps.read({ after: end }).then(function (r) {
        if (mine !== generation) return;
        if (r && r.ok && r.reset) { load(); return; }
        var had = problem;
        if (!take(r)) { if (had !== problem) render(); return; }
        end = r.end;
        if (!r.entries.length) { if (had) render(); return; }

        var before = latestReplyId();
        var known = Object.create(null);
        entries.forEach(function (e) { if (e.k === 'r') known[e.id] = true; });
        var fresh = r.entries.find(function (e) { return e.k === 'r' && !known[e.id]; });
        var atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < AT_BOTTOM_PX;
        entries = entries.concat(r.entries);
        render();
        if (!before && fresh) reveal(fresh.id);
        else if (atBottom && deps.attended()) {
          // Follow, but stop at the top of a long new reply so it can be read from its first line.
          scroller.scrollTop = scroller.scrollHeight;
          if (fresh && nodes[fresh.id].node.offsetHeight > scroller.clientHeight) reveal(fresh.id);
        } else if (fresh && !jumpTo) showJump(fresh.id);
      }).catch(function () { /* the next poll tries again */ }).then(function () { if (mine === generation) busy = false; });
    }

    scroller.addEventListener('scroll', function () {
      if (jumpTo && nodes[jumpTo] && nodes[jumpTo].node.getBoundingClientRect().top < scroller.getBoundingClientRect().bottom) showJump(null);
    });
    // The panel sits inside the terminal's wrapper, whose menu and drops type into the terminal.
    ['contextmenu', 'dragover', 'drop', 'dblclick'].forEach(function (type) {
      root.addEventListener(type, function (e) {
        e.stopPropagation();
        if (!deps.composer || !e.dataTransfer) return;
        var types = Array.from(e.dataTransfer.types);
        // A file from the explorer panel, or files from outside the app.
        if (types.indexOf('application/x-claudes-file') < 0 && types.indexOf('Files') < 0) return;
        e.preventDefault();
        if (type === 'dragover') { e.dataTransfer.dropEffect = 'copy'; return; }
        var inside = e.dataTransfer.getData('application/x-claudes-file');
        if (inside) deps.composer.addPath(inside); else deps.composer.addFiles(e.dataTransfer.files);
      });
    });
    root.addEventListener('keydown', function (e) {
      if (e.ctrlKey || e.metaKey || e.altKey || e.target.closest('button, summary, a, textarea')) return;
      var page = scroller.clientHeight * 0.9;
      var by = { PageDown: page, ' ': e.shiftKey ? -page : page, PageUp: -page, ArrowDown: 48, ArrowUp: -48, Home: -scroller.scrollHeight, End: scroller.scrollHeight }[e.key];
      if (!by) return;
      e.preventDefault();
      scroller.scrollTop += by;
    });
    jump.hidden = true;
    older.hidden = true;

    return {
      el: root,
      open: function () {
        clearInterval(timer);
        timer = setInterval(poll, POLL_MS);
        if (deps.composer) deps.composer.shown();
        return load();
      },
      /** Stops reading. Returns when the last reply shown was written, so it won't count as unread. */
      close: function () {
        clearInterval(timer);
        timer = null;
        generation++;
        busy = false;
        return entries.reduce(function (latest, e) { return e.k === 'r' && e.ts > latest ? e.ts : latest; }, 0);
      },
      land: land,
      /** Show a message as sent until the transcript has it. */
      sent: function (text) {
        sent = { text: text, at: Date.now() };
        render();
        scroller.scrollTop = scroller.scrollHeight;
        poll();
      },
      focus: function () {
        if (root.contains(document.activeElement)) return;
        if (deps.composer) deps.composer.focus(); else root.focus({ preventScroll: true });
      }
    };
  }

  return { create: create };
});
