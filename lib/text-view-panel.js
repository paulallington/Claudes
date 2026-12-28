// The text view's DOM: one panel laid over a column's live terminal. It reads and copies; with
// deps.composer it also carries the message box, which is the only part that can lead to a write.
// Everything from a transcript is set as a text node, never as HTML.
//
// The rules (what to show, how to word it, where to land) are in text-view.js and markdown-lite.js.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./text-view'), require('./markdown-lite'), require('./picture-refs'));
  else root.TextViewPanel = factory(root.TextView, root.MarkdownLite, root.PictureRefs);
})(typeof self !== 'undefined' ? self : this, function (TextView, Markdown, Pictures) {
  'use strict';

  var POLL_MS = 1000;
  // Older chunks fetched without being asked, to reach your question or the first unread reply.
  var MAX_AUTO_CHUNKS = 8;
  var AT_BOTTOM_PX = 40;
  var PICKUP_MS = 6000;   // a message is normally taken up well within this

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
   *   cwd: string,                 where a short path starts from
   *   picture: (path: string) => Promise<{ ok: boolean, src?: string }>,
   *   mark: () => number|null,     when you were last in this column, in ms
   *   attended: () => boolean,     you're in this column now, so following new replies is welcome
   *   state: () => { permission: boolean, working: boolean, exited: boolean },
   *   who: string,                 whose replies these are: Claude or Codex
   *   composer: object|null,       the message box (text-composer.js), when typing is switched on
   *   openTerminal: () => void, openLink: (url: string) => void, copy: (text: string) => Promise<any>
   * }} deps
   */
  function create(deps) {
    var who = deps.who;
    var root = el('div', 'text-view');
    root.tabIndex = -1;
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', 'Conversation');
    var scroller = el('div', 'tv-scroll');
    var older = button('tv-older', 'Show earlier', function () { loadOlder(MAX_AUTO_CHUNKS, true); });
    var list = el('div', 'tv-turns');
    var empty = el('div', 'tv-empty');
    var outbox = el('div', 'tv-turns tv-outbox');
    // Under the last message while an answer is on its way, as in the Claude and Codex apps.
    var thinking = el('div', 'tv-turns tv-thinking');
    thinking.setAttribute('role', 'status');
    // Each app's own mark: Claude's star, and the dot Codex puts beside its status.
    var spark = who === 'Codex' ? el('span', 'tv-spark tv-dot', '\u2022') : el('span', 'tv-spark', '\u273b');
    var doing = el('span', 'tv-doing');
    var time = el('span', 'tv-time');
    spark.setAttribute('aria-hidden', 'true');
    time.setAttribute('aria-hidden', 'true');
    thinking.append(spark, doing, time);
    thinking.hidden = true;
    scroller.append(older, list, empty, outbox, thinking);
    var reading = el('div', 'tv-reading');
    var jump = button('tv-jump', '', function () { reveal(jumpTo); });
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
    var fileMark = '';        // what was just before `end`, so a replaced file is noticed
    var loadedFor = null;     // the conversation those belong to
    var problem = '';
    var generation = 0;       // a reply to an older request is dropped
    var busy = false;
    var timer = null;
    var jumpTo = null;
    var follow = true;        // at the bottom, so new words are scrolled into view as they come
    var away = false;         // the first reply since you left is already marked
    var unreadId = null;
    var sent = null;          // { nodes, note, at }: sent from here, not in the transcript yet
    var since = null;         // when this spell of work began, if it began while we were looking
    var wasIdle = false;
    var nodes = Object.create(null);   // id -> { node, signature }, kept so a selection survives an update

    // ---- Markdown data to elements ----

    function codeNode(i) {
      var node = el('code', '', i.text);
      if (i.path) node.title = i.path;
      return node;
    }

    function inline(parent, items) {
      items.forEach(function (i) {
        if (i.type === 'text') parent.append(i.text);
        else if (i.type === 'code') parent.append(codeNode(i));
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

    // ---- Pictures ----

    // Held only while they're in view or close to it: a long chat can have hundreds.
    var held = new Map();   // holder -> what to do when it comes near or goes away
    var near = new IntersectionObserver(function (seen) {
      seen.forEach(function (s) { if (held.has(s.target)) held.get(s.target)(s.isIntersecting); });
    }, { root: scroller, rootMargin: '1200px 0px' });

    // Something changed height by itself: keep what you're reading still, or stay at the bottom.
    function steady(node, change) {
      var above = node.getBoundingClientRect().top < scroller.getBoundingClientRect().top;
      var fromBottom = scroller.scrollHeight - scroller.scrollTop;
      change();
      if (follow) toBottom();
      else if (above) scroller.scrollTop = scroller.scrollHeight - fromBottom;
    }

    var enlarged = null;
    function enlarge(src, name) {
      var dialog = enlarged = el('dialog', 'tv-picture-full');
      var img = el('img');
      img.src = src;
      img.alt = name;
      dialog.append(img);
      dialog.setAttribute('aria-label', name + '. Press Escape to close.');
      dialog.addEventListener('click', function () { dialog.close(); });
      dialog.addEventListener('close', function () { dialog.remove(); enlarged = null; });
      document.body.append(dialog);
      dialog.showModal();
    }

    // One picture. `missing` stands in for one that can't be shown; without it, nothing does.
    function pictureNode(load, name, missing) {
      var holder = el('div', 'tv-picture');
      var close = false;
      var state = '';   // '', 'loading' or 'shown'
      function gone() {
        held.delete(holder);
        near.unobserve(holder);
        steady(holder, function () { if (missing) holder.replaceWith(el('span', 'tv-note', missing)); else holder.remove(); });
      }
      function show() {
        state = 'loading';
        load().then(function (r) {
          if (!r || !r.ok) { gone(); return undefined; }
          var img = el('img');
          img.alt = name;
          img.src = r.src;
          return img.decode().then(function () {
            if (!close) { state = ''; return; }
            state = 'shown';
            var open = button('', '', function () { enlarge(r.src, name); });
            open.title = name;
            open.append(img);
            steady(holder, function () { holder.replaceChildren(open); holder.style.width = holder.style.height = ''; });
          });
        }).catch(gone);
      }
      held.set(holder, function (isClose) {
        close = isClose;
        if (close && !state) show();
        else if (!close && state === 'shown' && holder.offsetHeight) {
          // Let go of it, and keep its place.
          holder.style.width = holder.offsetWidth + 'px';
          holder.style.height = holder.offsetHeight + 'px';
          holder.replaceChildren();
          state = '';
        }
      });
      near.observe(holder);
      return holder;
    }

    function pictureRow(nodesIn) {
      var row = el('div', 'tv-pictures');
      row.append.apply(row, nodesIn);
      return row;
    }

    // ---- Segments ----

    var STATES = { done: 'done', failed: 'failed', declined: 'you declined', background: 'in the background' };

    function segmentNode(s) {
      if (s.type === 'picture') return pictureRow([pictureNode(function () { return deps.picture(s.path); }, Pictures.named(s.path), '')]);
      if (s.type === 'note') return el('div', 'tv-note', s.text);
      if (s.type === 'reply') {
        var node = el('div', 'tv-reply');
        var meta = el('div', 'tv-meta');
        meta.append(el('span', '', who + ' ' + clock(s.ts)), copyButton('Copy reply', function () { return s.text; }));
        node.append(meta);
        var shown = new Set();
        Markdown.parseMarkdown(s.text).forEach(function (b) {
          node.append(block(b));
          var fresh = Pictures.picturesIn(b).filter(function (p) { var key = Pictures.fileKey(p, deps.cwd); return !shown.has(key) && shown.add(key); });
          if (!fresh.length) return;
          node.append(pictureRow(fresh.map(function (p) { return pictureNode(function () { return deps.picture(p); }, Pictures.named(p), ''); })));
        });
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

    // What you sent: the words, which stay in view while you read the answer, then any pictures, which don't.
    function questionNodes(q) {
      var said = Pictures.splitQuestion(q.text);
      var words = q.pictures.length ? said.text.replace(/\[Image #\d+\]\s*/g, '').trim() : said.text;
      var files = q.pictures.filter(function (p) { return !/^data:/.test(p); });
      var pictures = q.pictures.filter(function (p) { return /^data:/.test(p); }).map(function (src) { return pictureNode(function () { return Promise.resolve({ ok: true, src: src }); }, 'Pasted image', "This picture can't be shown."); })
        .concat(said.pictures.concat(files).map(function (p) {
          return pictureNode(function () { return deps.picture(p); }, Pictures.named(p), Pictures.named(p) + ' can\u2019t be shown. It may have been moved or deleted.');
        }));
      var many = pictures.length === 1 ? 'Sent a picture' : 'Sent ' + pictures.length + ' pictures';
      var out = [questionNode({ text: words || many, ts: q.ts })];
      if (pictures.length) out.push(pictureRow(pictures));
      return out;
    }

    function questionNode(q) {
      var node = el('div', 'tv-question');
      node.append(el('span', 'tv-sr', 'You asked: '), el('span', 'tv-question-text', q.text));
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
        var parts = [];
        if (t.question) {
          var made;
          var same = [t.question.text].concat(t.question.pictures.map(function (p) { return p.length + p.slice(-60); })).join('\n');
          var build = function (i) { return function () { made = made || questionNodes(t.question); return made[i] || el('div'); }; };
          parts.push(keep(next, 'q-' + t.id, same, build(0)));
          parts.push(keep(next, 'p-' + t.id, same, build(1)));
        }
        t.segments.forEach(function (s) {
          if (s.id === unreadId) parts.push(divider);
          parts.push(keep(next, s.id, s.type === 'activity' ? JSON.stringify(s.tools) : s.text, function () { return segmentNode(s); }));
        });
        arrange(section, parts);
        return section;
      }));
      nodes = next;
      if (sent && entries.some(function (e) { return e.k === (sent.command === 'compact' ? 'n' : 'q') && e.ts >= sent.at - 1000; })) sent = null;
      arrange(outbox, sent ? sent.nodes : []);
      held.forEach(function (_, holder) { if (!root.contains(holder)) { held.delete(holder); near.unobserve(holder); } });
      older.hidden = !(start > 0);
      empty.hidden = turns.length > 0 || !!sent;
      if (!turns.length) empty.textContent = problem || 'Nothing here yet. ' + who + ' saves the conversation once you send a message.' + (deps.composer ? '' : ' If it\u2019s asking you something first, that\u2019s in Terminal.');
      renderStatus();
    }

    function renderStatus() {
      var s = deps.state();
      var step = TextView.pendingStep(turns);
      var text = deps.composer ? 'Enter sends, Shift+Enter adds a line' : 'Reading only. Type in Terminal.';
      var waiting = false;
      if (s.exited) text = 'This session has ended.';
      else if (s.permission) { text = who === 'Codex' ? 'Codex is waiting for your answer' : 'Claude needs your permission' + (step ? ': ' + step.label : ''); waiting = true; }
      else if (step && step.kind === 'question') { text = 'Claude is asking you a question'; waiting = true; }
      else if (step && step.kind === 'plan') { text = 'Claude has a plan for you to approve'; waiting = true; }
      else if (step && !s.working) { text = 'No result yet, so it may be waiting for you: ' + step.label; waiting = true; }
      if (s.moved) { text = 'Codex may be on another chat in Terminal. Type /resume to pick one here.'; waiting = true; }
      if (problem && turns.length) text = problem;
      if (status.textContent !== text) { status.textContent = text; status.title = text; }
      foot.classList.toggle('waiting', waiting);
      toTerminal.textContent = waiting ? 'Review in Terminal' : 'Open Terminal';
      renderThinking(!s.exited && !waiting && s.working, step, s.exited || s.permission);
    }

    function renderThinking(working, step, stopped) {
      var justSent = !!sent && Date.now() - sent.at < PICKUP_MS;
      if (sent) sent.note.hidden = justSent || (sent.command && working); // a command like /compact is only recorded once it's done
      var on = working || (justSent && !stopped);
      if (on && since === null && (wasIdle || justSent)) since = justSent ? sent.at : Date.now();
      if (!on) since = null;
      wasIdle = !on;
      var text = step && working ? step.doing : who === 'Codex' ? 'Working' : 'Thinking';
      if (doing.textContent !== text) { doing.textContent = text; doing.title = text; }
      var seconds = since === null ? 0 : Math.floor((Date.now() - since) / 1000);
      time.textContent = !seconds ? '' : seconds < 60 ? seconds + 's' : Math.floor(seconds / 60) + 'm ' + String(seconds % 60).padStart(2, '0') + 's';
      if (thinking.hidden === !on) return;
      thinking.hidden = !on;
      if (follow) toBottom();
    }

    // ---- Reading ----

    function take(result) {
      if (!result || !result.ok) {
        problem = result && result.error === 'no_transcript' ? '' : result && result.error === 'not_followed' ? 'Claudes isn\u2019t connected to this Codex chat, so it can only be read in Terminal.' : "Couldn't read this conversation. It's still in Terminal.";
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
      if (loadedFor && loadedFor !== deps.source()) { sent = null; since = null; wasIdle = false; }
      loadedFor = deps.source();
      entries = []; nodes = Object.create(null); start = end = 0; unreadId = null; jumpTo = null; problem = '';
      busy = true;
      return deps.read({}).then(function (r) {
        if (mine !== generation) return;
        if (take(r)) { entries = r.entries; start = r.start; end = r.end; fileMark = r.mark; }
        render();
        return wantsOlder() ? loadOlder(MAX_AUTO_CHUNKS) : undefined;
      }).then(function () {
        if (mine !== generation) return;
        land();
      }).catch(function () {
        if (mine === generation) { problem = "Couldn't read this conversation. It's still in Terminal."; render(); }
      }).then(function () { if (mine === generation) busy = false; });
    }

    function toBottom() { follow = true; scroller.scrollTop = scroller.scrollHeight; }

    // Go to the first unread reply, with your question above it, or to the end if you've read it all.
    function land() {
      var target = TextView.landing(turns, deps.mark());
      unreadId = target && target.unread ? target.id : null;
      render();
      if (unreadId) { follow = false; reveal(unreadId); } else toBottom();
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

    function above(id) { return nodes[id].node.getBoundingClientRect().top < scroller.getBoundingClientRect().top; }

    function showJump(id, up) {
      jumpTo = id;
      jump.hidden = !id;
      jump.classList.toggle('up', !!up);
      jump.textContent = up ? 'New since you left ↑' : 'New reply ↓';
    }

    function poll() {
      if (busy || document.hidden || root.offsetParent === null) return;
      // Another conversation, or nothing was saved when we first looked: start as if just opened.
      if (deps.source() !== loadedFor || !(end > 0)) { load(); return; }
      renderStatus();
      busy = true;
      var mine = generation;
      deps.read({ after: end, mark: fileMark }).then(function (r) {
        if (mine !== generation) return;
        if (r && r.ok && r.reset) { load(); return; }
        var had = problem;
        if (!take(r)) { if (had !== problem) render(); return; }
        end = r.end;
        fileMark = r.mark;
        if (!r.entries.length) { if (had) render(); return; }

        var known = Object.create(null);
        entries.forEach(function (e) { if (e.k === 'r') known[e.id] = true; });
        var fresh = r.entries.find(function (e) { return e.k === 'r' && !known[e.id]; });
        entries = entries.concat(r.entries);
        // While you're elsewhere it still follows, but marks where you got to, one press away.
        var first = fresh && !deps.attended() && !away;
        if (deps.attended()) away = false;
        if (first) { away = true; unreadId = fresh.id; }
        render();
        if (follow) {
          toBottom();
          if (first && above(fresh.id)) showJump(fresh.id, true);
        } else if (fresh && !jumpTo) showJump(fresh.id);
      }).catch(function () { /* the next poll tries again */ }).then(function () { if (mine === generation) busy = false; });
    }

    scroller.addEventListener('scroll', function () {
      if (!scroller.clientHeight) return;
      follow = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < AT_BOTTOM_PX;
      if (jumpTo && nodes[jumpTo] && (jump.classList.contains('up') ? !above(jumpTo) : nodes[jumpTo].node.getBoundingClientRect().top < scroller.getBoundingClientRect().bottom)) showJump(null);
    });
    // The column or the message box changed size.
    var resized = new ResizeObserver(function () { if (follow && scroller.clientHeight) toBottom(); });
    resized.observe(scroller);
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
        near.disconnect();
        if (enlarged) enlarged.close();
        resized.disconnect();
        if (deps.composer) deps.composer.close();
        return entries.reduce(function (latest, e) { return e.k === 'r' && e.ts > latest ? e.ts : latest; }, 0);
      },
      land: land,
      /** Show a message as sent until the transcript has it. `command`: it's one, and 'compact' in Codex leaves only a note there. */
      sent: function (text, pictures, command) {
        var at = Date.now();
        var note = el('div', 'tv-note', 'Sent. ' + who + ' hasn\u2019t picked it up yet.');
        sent = { at: at, note: note, command: command, nodes: questionNodes({ text: text, ts: at, pictures: pictures || [] }).concat(note) };
        render();
        showJump(null);
        toBottom();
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
