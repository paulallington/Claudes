// A small, safe markdown reader for the text view. It returns plain data that text-view-panel.js
// turns into elements: text is only ever a text node, raw HTML is shown as written, and a link
// exists only for a plain http(s) URL. A reply that is still being written reads the same way (an
// open fence runs to the end). Ported from CC Helm (client/src/ui/markdown.ts and links.ts), with
// tables and nested lists added.
//
// A link to a file on this computer becomes code, with where it points in `path`.
//
// Inline: { type: 'text'|'code', text, path? } | { type: 'strong'|'em', children } | { type: 'link', text, url }
// Block:  { type: 'paragraph'|'quote', lines } | { type: 'heading', level, children }
//       | { type: 'code', language, text } | { type: 'list', ordered, start, items: [{ children, lists }] }
//       | { type: 'table', head, rows } | { type: 'rule' }

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MarkdownLite = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var MAX_LINK_LENGTH = 2048;
  var MAX_LIST_DEPTH = 8;
  // Replies can hold anything, so no pattern here may have two ways to match the same run of characters: on a
  // long line that freezes the window.
  var FENCE = /^(\s*)(`{3,}(?!`)|~{3,}(?!~))([^`]*)$/;
  var HEADING = /^ {0,3}(#{1,6})\s([^]*)$/;
  var ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
  var QUOTE = /^ {0,3}>\s?(.*)$/;
  var RULE = /^ {0,3}([-*_])(\s*\1){2,}\s*$/;

  /** The URL when it is a plain http(s) link without credentials; otherwise null. */
  function safeLink(raw) {
    if (typeof raw !== 'string' || !raw || raw.length > MAX_LINK_LENGTH) return null;
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x20\x7f-\x9f]/.test(raw)) return null;
    var url;
    try { url = new URL(raw); } catch (e) { return null; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    // user:password@ can disguise the real host.
    if (url.username || url.password || !url.hostname) return null;
    return url;
  }

  /** The file a link points at, without any line number, or null if it isn't one on this computer. */
  function localFile(raw) {
    var p = raw.replace(/^<(.*)>$/, '$1');
    if (/^file:\/\/\//i.test(p)) p = p.slice(7);
    p = p.replace(/^\/(?=[A-Za-z]:[\\/])/, '').replace(/(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/, '');
    if (/%[0-9a-f]{2}/i.test(p)) { try { p = decodeURIComponent(p); } catch (e) { /* a real percent sign */ } }
    // eslint-disable-next-line no-control-regex
    if (!p || /^[\\/]{2}|[\x00-\x1f]/.test(p) || /^[a-z][a-z0-9+.-]+:/i.test(p)) return null;
    return /[\\/]|\.\w{1,8}$/.test(p) ? p : null;
  }

  // `code`, **strong**, *em* or _em_, [text](url) and bare http(s) URLs. The spans are length-capped
  // so a long run of unmatched markers stays cheap.
  var INLINE = /(?<!`)(`{1,8})(?!`)([^\n]{0,2000}?[^`\n])\1(?!`)|\*\*(?=\S)([^\n]{0,2000}?\S)\*\*|(?<![\w*])\*(?=\S)([^*\n]{0,2000}?\S)\*(?![\w*])|(?<!\w)_(?=\S)([^_\n]{0,2000}?\S)_(?!\w)|!?\[([^\]\n]{0,500})\]\((<[^<>\n]{1,2048}>|[^)\s]{1,2048})\)|(https?:\/\/[^\s"'<>`{}|\\^[\]]+)/g;

  function parseInline(text, depth) {
    var level = depth || 0;
    var out = [];
    var last = 0;
    function push(item) {
      var prev = out[out.length - 1];
      if (item.type === 'text' && prev && prev.type === 'text') prev.text += item.text; else out.push(item);
    }
    function nest(type, inner, whole) {
      push(level < 4 ? { type: type, children: parseInline(inner, level + 1) } : { type: 'text', text: whole });
    }
    for (var m of String(text).matchAll(INLINE)) {
      if (m.index > last) push({ type: 'text', text: text.slice(last, m.index) });
      if (m[2] !== undefined) push({ type: 'code', text: m[2].trim() || m[2] });
      else if (m[3] !== undefined) nest('strong', m[3], m[0]);
      else if (m[4] !== undefined || m[5] !== undefined) nest('em', m[4] !== undefined ? m[4] : m[5], m[0]);
      else if (m[6] !== undefined) {
        var named = safeLink(m[7]);
        var file = named ? null : localFile(m[7]);
        if (named && m[6]) push({ type: 'link', text: m[6] + (namesAnotherSite(m[6], named) ? ' (' + named.hostname + ')' : ''), url: named.href });
        else push(file ? { type: 'code', text: m[6] || file.split(/[\\/]/).pop(), path: file } : { type: 'text', text: m[0] });
      } else {
        // Trailing punctuation usually ends the sentence, not the URL.
        var trimmed = trimFrom(m[8], '.,;:!?)*');
        var bare = safeLink(trimmed);
        push(bare ? { type: 'link', text: trimmed, url: bare.href } : { type: 'text', text: trimmed });
        if (trimmed.length < m[8].length) push({ type: 'text', text: m[8].slice(trimmed.length) });
      }
      last = m.index + m[0].length;
    }
    if (last < text.length) push({ type: 'text', text: text.slice(last) });
    return out;
  }

  // Cells of one table row. "\|" is a literal pipe.
  function cells(line) {
    var s = line.trim();
    if (s[0] === '|') s = s.slice(1);
    if (s[s.length - 1] === '|' && s[s.length - 2] !== '\\') s = s.slice(0, -1);
    return s.split(/(?<!\\)\|/).map(function (c) { return c.trim().replace(/\\\|/g, '|'); });
  }

  function isDivider(line) {
    return line !== undefined && line.indexOf('|') >= 0 && line.length < 20000 &&
      cells(line).every(function (c) { return /^:?-+:?$/.test(c); });
  }

  function trimFrom(text, chars) {
    var end = text.length;
    while (end && chars.indexOf(text[end - 1]) >= 0) end--;
    return text.slice(0, end);
  }

  // "# Title ##" is "Title", but "# C#" is "C#".
  function headingText(text) {
    var t = text.trim();
    var bare = trimFrom(t, '#');
    return !bare || /\s$/.test(bare.slice(-1)) ? bare.trim() : t;
  }

  // Text that is itself an address, for somewhere other than where the link goes.
  function namesAnotherSite(text, url) {
    var m = /^\s*(?:https?:\/\/|(?=www\.)|(?=[\w.-]{1,200}\.(?:com|org|net|gov|edu|co|io|ai|app|dev|uk)(?:[/:\s]|$)))([^/\s:?#]{1,253})/i.exec(text);
    function site(host) { return host.toLowerCase().replace(/^www\./, ''); }
    return !!m && site(m[1]) !== site(url.hostname);
  }

  function width(indent) { return indent.replace(/\t/g, '    ').length; }

  // One list starting at `at`, with anything indented further held in its items.
  function parseList(lines, at, depth) {
    var first = ITEM.exec(lines[at]);
    var indent = width(first[1]);
    var ordered = /\d/.test(first[2]);
    var list = { type: 'list', ordered: ordered, start: ordered ? parseInt(first[2], 10) : 1, items: [] };
    var words = null;
    function close() {
      if (words) list.items[list.items.length - 1].children = parseInline(words.join(' '));
      words = null;
    }
    while (at < lines.length) {
      var line = lines[at];
      if (!line.trim()) {
        // A blank line ends the list unless another item of it follows.
        var next = at + 1;
        while (next < lines.length && !lines[next].trim()) next++;
        var after = next < lines.length && !RULE.test(lines[next]) && ITEM.exec(lines[next]);
        if (!after || width(after[1]) < indent) break;
        if (width(after[1]) < indent + 2 && /\d/.test(after[2]) !== ordered) break;
        at = next;
        continue;
      }
      if (FENCE.test(line) || RULE.test(line)) break;
      var item = ITEM.exec(line);
      if (item) {
        var w = width(item[1]);
        if (w >= indent + 2 && list.items.length && depth < MAX_LIST_DEPTH) {
          close();
          var inner = parseList(lines, at, depth + 1);
          list.items[list.items.length - 1].lists.push(inner.list);
          at = inner.at;
          continue;
        }
        if (w < indent || /\d/.test(item[2]) !== ordered) break;
        close();
        list.items.push({ children: [], lists: [] });
        words = [item[3]];
        at++;
        continue;
      }
      // An indented line carries the item on; anything else ends the list.
      if (!/^\s{2,}/.test(line) || !words) break;
      words.push(line.trim());
      at++;
    }
    close();
    return { list: list, at: at };
  }

  function parseMarkdown(source) {
    var lines = String(source == null ? '' : source).replace(/\r\n?/g, '\n').split('\n');
    var blocks = [];
    var paragraph = [];
    function flush() {
      if (paragraph.length) blocks.push({ type: 'paragraph', lines: paragraph.map(function (l) { return parseInline(l); }) });
      paragraph = [];
    }
    var at = 0;
    while (at < lines.length) {
      var line = lines[at];
      if (!line.trim()) { flush(); at++; continue; }

      var fence = FENCE.exec(line);
      if (fence) {
        flush();
        var body = [];
        var strip = new RegExp('^\\s{0,' + Math.min(fence[1].length, 100) + '}');
        var end = new RegExp('^\\s*' + fence[2][0] + '{' + Math.min(fence[2].length, 100) + ',}\\s*$');
        for (at++; at < lines.length && !end.test(lines[at]); at++) body.push(lines[at].replace(strip, ''));
        blocks.push({ type: 'code', language: /^[\w+#.-]*/.exec(fence[3].trim())[0], text: body.join('\n') });
        at++;
        continue;
      }

      var heading = HEADING.exec(line);
      if (heading) { flush(); blocks.push({ type: 'heading', level: heading[1].length, children: parseInline(headingText(heading[2])) }); at++; continue; }
      if (RULE.test(line)) { flush(); blocks.push({ type: 'rule' }); at++; continue; }

      if (ITEM.test(line)) {
        flush();
        var parsed = parseList(lines, at, 0);
        blocks.push(parsed.list);
        at = parsed.at;
        continue;
      }

      if (QUOTE.test(line)) {
        flush();
        var quoted = [];
        for (var q; at < lines.length && (q = QUOTE.exec(lines[at])); at++) quoted.push(parseInline(q[1]));
        blocks.push({ type: 'quote', lines: quoted });
        continue;
      }

      if (line.indexOf('|') >= 0 && isDivider(lines[at + 1])) {
        var head = cells(line);
        if (head.length === cells(lines[at + 1]).length) {
          flush();
          var rows = [];
          for (at += 2; at < lines.length && lines[at].trim() && lines[at].indexOf('|') >= 0; at++) {
            var row = cells(lines[at]);
            rows.push(head.map(function (_, i) { return row[i] ? parseInline(row[i]) : []; }));
          }
          blocks.push({ type: 'table', head: head.map(function (c) { return parseInline(c); }), rows: rows });
          continue;
        }
      }
      paragraph.push(line);
      at++;
    }
    flush();
    return blocks;
  }

  return { parseMarkdown: parseMarkdown, parseInline: parseInline, safeLink: safeLink };
});
