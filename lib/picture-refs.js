// Which pictures a message is about. Text only: whether a file is there, and really is a picture, is
// for the main process to say.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PictureRefs = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var MAX = 12;
  var PICTURE = /\.(?:png|jpe?g|gif|webp)$/i;
  // A whole path on this computer, wherever it is in a sentence.
  var FULL = /(?<![\w/\\])[A-Za-z]:[\\/][^\n"'<>|*?`]*?\.(?:png|jpe?g|gif|webp)(?![\w.-])/gi;
  var EMBED = /!\[[^\]\n]*\]\(([^)\n]+)\)/g;
  var MENTION = /(^|\s)@(?:"([^"\n]+)"|(\S+))/g;

  function named(path) {
    var name = path.split(/[\\/]/).pop();
    return /^image-[0-9a-f-]{36}\./.test(name) ? 'Pasted image' : name;
  }

  /** What you sent, as words and pictures: other files stay in the words, by name. */
  function splitQuestion(text) {
    var pictures = [];
    var words = String(text).replace(MENTION, function (whole, before, quoted, plain) {
      var path = quoted || plain;
      if (PICTURE.test(path) && pictures.length < MAX) { if (pictures.indexOf(path) < 0) pictures.push(path); return before; }
      return quoted ? before + '[' + named(path) + ']' : whole;
    });
    return { text: words.trim(), pictures: pictures };
  }

  /** The picture files named in one block of a reply (markdown-lite.js), in order. */
  function picturesIn(block) {
    var found = [];
    function add(path) {
      var p = path.trim();
      if (p && p.length < 1000 && PICTURE.test(p) && !/^[a-z][a-z0-9+.-]+:/i.test(p) && found.indexOf(p) < 0 && found.length < MAX) found.push(p);
    }
    function words(text) {
      for (var m of text.matchAll(EMBED)) add(m[1]);
      (text.replace(EMBED, ' ').match(FULL) || []).forEach(add);
    }
    function inline(items) {
      items.forEach(function (i) {
        if (i.type === 'code') { if (/^[^*{}]+$/.test(i.text)) add(i.text); }
        else if (i.type === 'text') words(i.text);
        else if (i.children) inline(i.children);
      });
    }
    function list(l) { l.items.forEach(function (item) { inline(item.children); item.lists.forEach(list); }); }
    if (block.type === 'code') { block.text.split('\n').forEach(function (l) { if (/^\s*(?:[A-Za-z]:)?[^:*?"<>|{}$=]+\s*$/.test(l)) add(l); }); }
    else if (block.type === 'list') list(block);
    else if (block.type === 'table') [block.head].concat(block.rows).forEach(function (r) { r.forEach(inline); });
    else if (block.lines) block.lines.forEach(inline);
    else if (block.children) inline(block.children);
    return found;
  }

  /** Whether two ways of writing a path look like the same file: "out/a.png" and "C:\\x\\out\\a.png". */
  function sameFile(a, b) {
    var x = '/' + a.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    var y = '/' + b.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    return x.endsWith(y) || y.endsWith(x);
  }

  return { splitQuestion: splitQuestion, picturesIn: picturesIn, sameFile: sameFile, named: named };
});
