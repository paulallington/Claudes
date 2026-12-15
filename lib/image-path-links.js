/**
 * Find image file paths in a line of terminal output, so the terminal can
 * preview them on hover and open them on click. Windows and POSIX, absolute
 * or relative. URLs are left to the web-link handler, and `file.png:12` is
 * left to the file:line handler. Pure: no fs, no DOM.
 */
(function () {
'use strict';

var IMAGE_EXT = '(?:png|jpe?g|gif|webp|bmp)';
// Optional root (C:\, \, /, ./, ../, ~/), then path segments without spaces.
var PATH_RE = new RegExp(
  '(?:[A-Za-z]:[\\\\/]|\\.{1,2}[\\\\/]|~[\\\\/]|[\\\\/])?' +
  '(?:[\\w.+@-]+[\\\\/])*' +
  '[\\w.+@-]*\\.' + IMAGE_EXT,
  'gi'
);

/**
 * @param {string} text
 * @returns {Array<{start: number, length: number, path: string}>} start is 0-based
 */
function findImagePaths(text) {
  var out = [];
  if (typeof text !== 'string' || !text) return out;
  PATH_RE.lastIndex = 0;
  var m;
  while ((m = PATH_RE.exec(text)) !== null) {
    var p = m[0];
    var start = m.index;
    var end = start + p.length;
    if (!p.length) { PATH_RE.lastIndex++; continue; }
    var before = start > 0 ? text[start - 1] : '';
    var after = end < text.length ? text[end] : '';
    // Part of a longer token: a URL (https://x/a.png), a longer extension
    // (a.png.bak, a.pngx) or a word run into the path.
    if (before && /[\w:\/\\.@+-]/.test(before)) continue;
    if (after && /[\w\/\\-]/.test(after)) continue;
    if (after === '.' && /[\w]/.test(text[end + 1] || '')) continue;
    // file.png:12 is a file:line link.
    if (after === ':' && /\d/.test(text[end + 1] || '')) continue;
    // Needs a file name before the extension (".png" alone is not a file).
    var name = p.split(/[\\/]/).pop();
    if (!name || !name.replace(/\.[^.]+$/, '')) continue;
    if (p.length > 260) continue;
    out.push({ start: start, length: p.length, path: p });
  }
  return out;
}

function isAbsolutePath(p) {
  return /^(?:[A-Za-z]:[\\/]|[\\/])/.test(p || '');
}

/**
 * Resolve a matched path against the column's working directory. `~` is
 * expanded with `home`. Returns null when a relative path has no cwd.
 */
function resolveImagePath(p, cwd, home) {
  if (!p) return null;
  if (/^~[\\/]/.test(p)) return home ? home.replace(/[\\/]+$/, '') + p.slice(1) : null;
  if (isAbsolutePath(p)) return p;
  if (!cwd) return null;
  var sep = cwd.indexOf('\\') !== -1 && cwd.indexOf('/') === -1 ? '\\' : '/';
  var rel = p.replace(/^\.[\\/]/, '');
  return cwd.replace(/[\\/]+$/, '') + sep + rel;
}

var api = { findImagePaths: findImagePaths, resolveImagePath: resolveImagePath };

if (typeof module !== 'undefined' && module.exports) {
  module.exports = api;
}
if (typeof window !== 'undefined') {
  window.ImagePathLinks = api;
}

})();
