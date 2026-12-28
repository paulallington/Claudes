// The text view's rules: what a transcript shows, how a stretch of tool calls is worded, and where
// to land. main.js runs slimEntries, so tool output and file contents never reach the window.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./codex-handoff'));
  else root.TextView = factory(root.CodexHandoff);
})(typeof self !== 'undefined' ? self : this, function (handoff) {
  'use strict';

  var MAX_QUESTION = 20000;
  var MAX_TARGET = 200;
  // How long you have to be back in a column before leaving it counts as having read it.
  var READ_AFTER_MS = 5000;

  // The first of these a call has says what it acted on. Never the payload.
  var TARGETS = ['command', 'file_path', 'path', 'notebook_path', 'pattern', 'url', 'query', 'skill', 'subject', 'description'];

  function target(input) {
    if (!input || typeof input !== 'object') return '';
    for (var i = 0; i < TARGETS.length; i++) {
      var v = input[TARGETS[i]];
      if (typeof v === 'string' && v.trim()) {
        var s = v.trim().replace(/\s+/g, ' ');
        return s.length > MAX_TARGET ? s.slice(0, MAX_TARGET - 3) + '...' : s;
      }
    }
    return '';
  }

  function resultText(block) {
    if (typeof block.content === 'string') return block.content;
    if (!Array.isArray(block.content)) return '';
    return block.content.map(function (b) { return b && typeof b.text === 'string' ? b.text : ''; }).join('\n');
  }

  function resultState(block, record) {
    if (block.is_error) {
      return /user doesn't want to (proceed|take this action)|tool use was rejected/i.test(resultText(block).slice(0, 500)) ? 'declined' : 'failed';
    }
    var r = record.toolUseResult;
    return r && typeof r === 'object' && (r.backgroundTaskId || r.isAsync) ? 'background' : 'done';
  }

  // A typed message as you'd recognise it: "/commit now" rather than the tags around it.
  function questionText(content) {
    var raw = typeof content === 'string' ? content : '';
    var command = /<command-name>\s*([^<]+?)\s*<\/command-name>/.exec(raw);
    if (command) {
      var args = /<command-args>\s*([\s\S]*?)\s*<\/command-args>/.exec(raw);
      return (command[1] + ' ' + (args ? args[1] : '')).trim();
    }
    var text = handoff.contentText(content).replace(/<\/?pasted_content(?: [^>\n]*)?>/g, '').trim();
    return text.length > MAX_QUESTION ? text.slice(0, MAX_QUESTION) + '...' : text;
  }

  // Pictures pasted into the terminal have no file; the transcript carries them.
  function pastedPictures(content) {
    return (Array.isArray(content) ? content : []).map(function (b) {
      var s = b && b.type === 'image' && b.source;
      return s && s.type === 'base64' && /^image\/(png|jpeg|gif|webp)$/.test(s.media_type) && typeof s.data === 'string' ? 'data:' + s.media_type + ';base64,' + s.data : '';
    }).filter(Boolean);
  }

  function userEntry(id, ts, content, record) {
    var origin = record.origin && record.origin.kind;
    var text = questionText(content);
    var pictures = pastedPictures(content);
    if (record.isCompactSummary) return { k: 'n', id: id, ts: ts, text: 'Earlier conversation compacted' };
    if (origin === 'peer') return { k: 'n', id: id, ts: ts, text: 'A message arrived from another agent' };
    if (origin === 'task-notification' || /^\s*<task-notification/.test(text)) return { k: 'n', id: id, ts: ts, text: 'A background task reported back' };
    if (/^\[Request interrupted by user/.test(text)) return { k: 'n', id: id, ts: ts, text: 'You interrupted Claude' };
    // Other harness-made messages carry an origin that isn't a person.
    if (!text && !pictures.length && Array.isArray(content) && content.some(function (b) { return b && b.type === 'image'; })) text = '[Image]';
    if ((!text && !pictures.length) || (origin && origin !== 'human')) return null;
    var entry = { k: 'q', id: id, ts: ts, text: text };
    if (pictures.length) entry.pictures = pictures;
    return entry;
  }

  /**
   * Transcript lines to the few things the view shows. A half-written last line is ignored.
   *   { k: 'q' | 'r' | 'n', id, ts, text }   a question, a reply, a note; a question may have `pictures`, as data URLs
   *   { k: 'i', id, ts, path }               a picture that was made
   *   { k: 't', id, ts, name, target, bg }   a tool call
   *   { k: 'x', id, state }                  its result: done, failed, declined or background
   */
  function slimEntries(jsonl) {
    var out = [];
    String(jsonl || '').split('\n').forEach(function (line) {
      if (!line.trim()) return;
      var rec;
      try { rec = JSON.parse(line); } catch (e) { return; }
      if (!rec || rec.isSidechain || rec.isMeta) return;
      var ts = Date.parse(rec.timestamp) || 0;
      var id = String(rec.uuid || 'at' + ts + '-' + out.length);
      var entry;

      if (rec.type === 'attachment') {
        var a = rec.attachment;
        // Typed while Claude was working, and handed over mid-turn.
        if (a && a.type === 'queued_command' && (!a.commandMode || a.commandMode === 'prompt') && (entry = userEntry(id, ts, a.prompt, a))) out.push(entry);
        return;
      }
      if ((rec.type !== 'user' && rec.type !== 'assistant') || !rec.message) return;
      var content = rec.message.content;

      if (rec.type === 'user') {
        var results = Array.isArray(content) ? content.filter(function (b) { return b && b.type === 'tool_result'; }) : [];
        results.forEach(function (b) { out.push({ k: 'x', id: String(b.tool_use_id), state: resultState(b, rec) }); });
        if (!results.length && (entry = userEntry(id, ts, content, rec))) out.push(entry);
        return;
      }
      (Array.isArray(content) ? content : [{ type: 'text', text: content }]).forEach(function (b, i) {
        if (!b) return;
        if (b.type === 'text') {
          var text = handoff.contentText([b]);
          if (text) out.push({ k: 'r', id: id + ':' + i, ts: ts, text: text });
        } else if (b.type === 'tool_use' && b.name) {
          out.push({ k: 't', id: String(b.id), ts: ts, name: String(b.name), target: target(b.input), bg: !!(b.input && b.input.run_in_background) });
        }
      });
    });
    return out;
  }

  /**
   * Entries, oldest first, to turns: { id, question: { text, ts } | null, segments }, where a segment is
   * { type: 'reply' | 'note', id, ts, text }, { type: 'picture', id, path } or { type: 'activity', id, tools: [{ id, name, target, state }] }.
   * A tool's state is null until the transcript records its result.
   */
  /** The chat this one was cleared from, which Claude notes near the top of the new one. '' if it wasn't, or doesn't say. */
  function clearedFrom(jsonl) {
    for (var line of String(jsonl).split('\n')) {
      if (line.indexOf('"derived-from"') < 0) continue;
      try {
        var record = JSON.parse(line);
        if (record.type !== 'derived-from') continue;
        var from = (record.sessions || []).find(function (s) { return s && s.via === 'clear' && typeof s.id === 'string'; });
        if (from) return from.id;
      } catch (e) { /* half-written */ }
    }
    return '';
  }

  function buildTurns(entries) {
    var turns = [];
    var seen = Object.create(null);
    var tools = Object.create(null);
    function current(id) {
      if (!turns.length) turns.push({ id: 'before-' + id, question: null, segments: [] });
      return turns[turns.length - 1];
    }
    var reviewing = false; // Codex puts a review in its own words next, as if you'd typed them
    (entries || []).forEach(function (e) {
      if (e.k === 'v') { reviewing = false; return; }
      if (e.k === 'x') {
        var tool = tools[e.id];
        if (tool) tool.state = tool.bg && e.state === 'done' ? 'background' : e.state;
        return;
      }
      if (seen[e.id]) return;
      seen[e.id] = true;
      if (e.k === 'q' && reviewing) { reviewing = false; return; }
      if (e.review) reviewing = true;
      if (e.k === 'q') { turns.push({ id: e.id, question: { text: e.text, ts: e.ts, pictures: e.pictures || [] }, segments: [] }); return; }
      var segments = current(e.id).segments;
      if (e.k === 'i') { segments.push({ type: 'picture', id: e.id, path: e.path }); return; }
      if (e.k !== 't') { segments.push({ type: e.k === 'r' ? 'reply' : 'note', id: e.id, ts: e.ts, text: e.text }); return; }
      var last = segments[segments.length - 1];
      if (!last || last.type !== 'activity') segments.push(last = { type: 'activity', id: 'ran-' + e.id, tools: [] });
      tools[e.id] = { id: e.id, name: e.name, target: e.target, bg: e.bg, state: null };
      last.tools.push(tools[e.id]);
    });
    return turns;
  }

  // Tool name to [verb, thing, things]. Files are counted once however often they were touched.
  var KINDS = {
    Read: ['read', 'file', 'files'], Edit: ['edited', 'file', 'files'], MultiEdit: ['edited', 'file', 'files'],
    Write: ['wrote', 'file', 'files'], NotebookEdit: ['edited', 'file', 'files'],
    Bash: ['ran', 'command', 'commands'], PowerShell: ['ran', 'command', 'commands'],
    Image: ['made', 'picture', 'pictures'],
    Agent: ['ran', 'helper', 'helpers'], Task: ['ran', 'helper', 'helpers'],
    Grep: ['searched the files'], Glob: ['searched the files'],
    WebSearch: ['searched the web'], WebFetch: ['read', 'web page', 'web pages'],
    TodoWrite: ['updated the plan'], TaskCreate: ['updated the plan'], TaskUpdate: ['updated the plan'], TaskList: ['updated the plan'],
    AskUserQuestion: ['asked you a question'], ExitPlanMode: ['put a plan to you']
  };
  var PER_FILE = { Read: true, Edit: true, MultiEdit: true, Write: true, NotebookEdit: true };

  function toolKind(name) {
    if (Object.prototype.hasOwnProperty.call(KINDS, name)) return KINDS[name];
    var mcp = /^mcp__(.+?)__/.exec(name);
    return ['used ' + (mcp ? mcp[1].replace(/_/g, ' ') : name)];
  }

  /** "Read 2 files, ran 1 command (1 failed)". A step only counts as done once its result is recorded. */
  function activitySummary(list) {
    var groups = [];
    var byKey = Object.create(null);
    var failed = 0;
    var open = 0;
    var declined = 0;
    list.forEach(function (t) {
      if (t.state === null) { open++; return; }
      if (t.state === 'declined') { declined++; return; }
      if (t.state === 'failed') failed++;
      var kind = toolKind(t.name);
      var key = kind.join('|');
      var g = byKey[key];
      if (!g) groups.push(g = byKey[key] = { kind: kind, count: 0, files: Object.create(null) });
      if (PER_FILE[t.name] && t.target) {
        if (g.files[t.target]) return;
        g.files[t.target] = true;
      }
      g.count++;
    });
    var text = groups.map(function (g) {
      return g.kind.length === 1 ? g.kind[0] : g.kind[0] + ' ' + g.count + ' ' + (g.count === 1 ? g.kind[1] : g.kind[2]);
    }).join(', ');
    function steps(n, what) { return n + (n === 1 ? ' step ' : ' steps ') + what; }
    return [
      text && text.charAt(0).toUpperCase() + text.slice(1) + (failed ? ' (' + failed + ' failed)' : ''),
      declined && steps(declined, 'you declined'),
      open && steps(open, 'with no result yet')
    ].filter(Boolean).join(', ');
  }

  /** "Edit export.sql": the tool, and the file's name rather than its whole path. */
  function toolLabel(tool) {
    var mcp = /^mcp__(.+?)__(.+)$/.exec(tool.name);
    var name = (mcp ? mcp[1] + ' ' + mcp[2] : tool.name).replace(/_/g, ' ');
    var what = PER_FILE[tool.name] ? tool.target.split(/[\\/]/).pop() : tool.target;
    return what ? name + ' ' + what : name;
  }

  var DOING = {
    Bash: 'Running', PowerShell: 'Running', Read: 'Reading', Write: 'Writing', Edit: 'Editing', MultiEdit: 'Editing', NotebookEdit: 'Editing',
    Grep: 'Searching for', Glob: 'Searching for', WebSearch: 'Searching the web for', WebFetch: 'Reading'
  };

  /** "Editing export.sql": a step as it happens. */
  function doing(tool) {
    var label = toolLabel(tool);
    return DOING[tool.name] && label !== tool.name ? DOING[tool.name] + label.slice(tool.name.length) : 'Using ' + label;
  }

  /**
   * The newest step with no recorded result, or null. That means running OR waiting for you: the
   * transcript can't tell which, except for a question or a plan, which only ever wait for you.
   * @returns {{ kind: 'step'|'question'|'plan', label: string, doing: string }|null}
   */
  function pendingStep(turns) {
    var turn = turns[turns.length - 1];
    var last = turn && turn.segments[turn.segments.length - 1];
    if (!last || last.type !== 'activity') return null;
    for (var i = last.tools.length - 1; i >= 0; i--) {
      var t = last.tools[i];
      if (t.state === null) return { kind: t.name === 'AskUserQuestion' ? 'question' : t.name === 'ExitPlanMode' ? 'plan' : 'step', label: toolLabel(t), doing: doing(t) };
    }
    return null;
  }

  /**
   * Where to open: the first reply written after `mark` (ms), or the latest one if none was.
   * @returns {{ id: string, unread: boolean }|null}
   */
  function landing(turns, mark) {
    var latest = null;
    for (var i = 0; i < turns.length; i++) {
      for (var j = 0; j < turns[i].segments.length; j++) {
        var s = turns[i].segments[j];
        if (s.type !== 'reply') continue;
        if (mark && s.ts > mark) return { id: s.id, unread: true };
        latest = s.id;
      }
    }
    return latest === null ? null : { id: latest, unread: false };
  }

  // When you were last in a column, kept on the column itself as textLeftAt.
  function attend(col, now) {
    if (col.textBackAt == null) col.textBackAt = now;
  }
  function leave(col, now) {
    if (col.textBackAt == null) return;
    if (col.textLeftAt == null || now - col.textBackAt >= READ_AFTER_MS) col.textLeftAt = now;
    col.textBackAt = null;
  }

  return {
    slimEntries: slimEntries, clearedFrom: clearedFrom, target: target, buildTurns: buildTurns, activitySummary: activitySummary, toolLabel: toolLabel,
    pendingStep: pendingStep, landing: landing, attend: attend, leave: leave
  };
});
