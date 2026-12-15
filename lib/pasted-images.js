/**
 * Find the images a user pasted or dropped into a Claude Code prompt.
 * Claude Code keeps them only inside the session transcript (JSONL), as
 * base64 image blocks at the top level of a user message. main.js writes
 * each one out to a cache file so the attachment strip can show it like any
 * other image. Image blocks nested inside a tool_result (a Read of a .png,
 * a browser screenshot) are tool output, not pastes, and are ignored.
 * Pure: no fs, no Electron.
 */
(function () {
'use strict';

var EXT_FOR_MEDIA = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

var CAPTION_MAX = 200;
var ID_RE = /^[A-Za-z0-9-]{1,80}$/;

function extForMediaType(mediaType) {
  return (typeof mediaType === 'string' && EXT_FOR_MEDIA[mediaType.toLowerCase()]) || null;
}

// The prompt text sent with the image, minus Claude Code's "[Image #1]"
// placeholders, so the lightbox shows what the image was pasted for.
function captionFrom(content) {
  var parts = [];
  for (var i = 0; i < content.length; i++) {
    var b = content[i];
    if (b && b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
  }
  var text = parts.join(' ').replace(/\[Image #\d+\]/g, ' ').replace(/\s+/g, ' ').trim();
  if (text.length > CAPTION_MAX) text = text.slice(0, CAPTION_MAX - 1).trimEnd() + '…';
  return text || null;
}

/**
 * @param {string|object} line - one transcript JSONL line, or its parsed object
 * @returns {null|{uuid: string, timestamp: string|null, caption: string|null,
 *   images: Array<{index: number, label: string, ext: string, data: string}>}}
 */
function extractPastedImages(line) {
  var entry;
  if (typeof line === 'string') {
    try { entry = JSON.parse(line); } catch (e) { return null; }
  } else {
    entry = line;
  }
  if (!entry || typeof entry !== 'object' || entry.type !== 'user' || entry.isMeta) return null;
  if (typeof entry.uuid !== 'string' || !ID_RE.test(entry.uuid)) return null;
  var msg = entry.message;
  if (!msg || !Array.isArray(msg.content)) return null;
  var pasteIds = Array.isArray(entry.imagePasteIds) ? entry.imagePasteIds : [];
  var images = [];
  var seen = 0;
  for (var i = 0; i < msg.content.length; i++) {
    var b = msg.content[i];
    if (!b || b.type !== 'image' || !b.source || b.source.type !== 'base64') continue;
    var n = seen++;
    var ext = extForMediaType(b.source.media_type);
    if (!ext || typeof b.source.data !== 'string' || !b.source.data) continue;
    var pid = pasteIds[n];
    var label = 'Image #' + ((typeof pid === 'number' && pid > 0) ? pid : n + 1);
    images.push({ index: n, label: label, ext: ext, data: b.source.data });
  }
  if (!images.length) return null;
  return {
    uuid: entry.uuid,
    timestamp: typeof entry.timestamp === 'string' ? entry.timestamp : null,
    caption: captionFrom(msg.content),
    images: images,
  };
}

function cacheFileName(uuid, index, ext) {
  return uuid + '-' + index + '.' + ext;
}

// Bytes a base64 string decodes to, without decoding it.
function decodedSize(b64) {
  if (typeof b64 !== 'string') return 0;
  var pad = b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0);
  return Math.floor(b64.length * 3 / 4) - pad;
}

var api = {
  extractPastedImages: extractPastedImages,
  extForMediaType: extForMediaType,
  cacheFileName: cacheFileName,
  decodedSize: decodedSize,
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = api;
}
if (typeof window !== 'undefined') {
  window.PastedImages = api;
}

})();
