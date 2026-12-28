// Read part of a transcript by byte offset: the last whole lines, the ones before an offset, or the
// ones written since. Transcripts can reach 1 GB, so nothing here ever loads a whole file.
//
// Offsets always sit on a line boundary, so one call's `start` is the next call's `before`, and its
// `end` is the next call's `after`.

'use strict';

const fs = require('fs');
const zlib = require('zlib');
const crypto = require('crypto');

const NEWLINE = 10;
const DEFAULT_BYTES = 1024 * 1024;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const MARK_BYTES = 4096;

async function readBytes(handle, from, to) {
  const buf = Buffer.alloc(Math.max(0, to - from));
  let got = 0;
  while (got < buf.length) {
    const { bytesRead } = await handle.read(buf, got, buf.length - got, from + got);
    if (!bytesRead) break; // the file shrank while we read it
    got += bytesRead;
  }
  return buf.subarray(0, got);
}

// The bytes just before an offset. A transcript only ever grows, so if they've changed it's another file.
async function markAt(handle, end) {
  return crypto.createHash('sha1').update(await readBytes(handle, Math.max(0, end - MARK_BYTES), end)).digest('base64');
}

// Codex's older chats are compressed, and can only be unpacked whole (the largest seen is 90 MB). Kept
// for a moment, because "Show earlier" reads the same one again.
const MAX_UNPACKED = 512 * 1024 * 1024;
let unpacked = null;
async function unpack(file) {
  if (!unpacked || unpacked.file !== file) {
    const bytes = await new Promise((resolve, reject) => {
      fs.promises.readFile(file).then((b) => zlib.zstdDecompress(b, { maxOutputLength: MAX_UNPACKED }, (err, r) => (err ? reject(err) : resolve(r))), reject);
    });
    unpacked = { file, bytes };
  }
  const mine = unpacked;
  clearTimeout(mine.timer);
  mine.timer = setTimeout(() => { if (unpacked === mine) unpacked = null; }, 30000);
  mine.timer.unref();
  return {
    read: async (buf, at, length, from) => ({ bytesRead: mine.bytes.copy(buf, at, from, from + length) }),
    stat: async () => ({ size: mine.bytes.length }),
    close: async () => {}
  };
}

async function withFile(file, work) {
  const handle = file.endsWith('.zst') ? await unpack(file) : await fs.promises.open(file, 'r');
  try { return await work(handle, (await handle.stat()).size); } finally { await handle.close(); }
}

/**
 * The last whole lines ending at or before `before` (default: the end of the file).
 * A single line longer than maxLineBytes is stepped over: content is then empty but start still moves back.
 * @param {string} file
 * With withMark, `mark` goes back to readSince so it can tell a replaced file from a longer one.
 * @param {{ before?: number, maxBytes?: number, maxLineBytes?: number, withMark?: boolean }} [options]
 * @returns {Promise<{ content: string, start: number, end: number, size: number }>}
 */
function readTail(file, options) {
  const o = options || {};
  const maxBytes = o.maxBytes > 0 ? o.maxBytes : DEFAULT_BYTES;
  const maxLine = Math.max(maxBytes, o.maxLineBytes > 0 ? o.maxLineBytes : MAX_LINE_BYTES);
  return withFile(file, async (handle, size) => {
    const done = async (r) => (o.withMark ? { ...r, mark: await markAt(handle, r.end) } : r);
    const limit = Number.isFinite(o.before) ? Math.max(0, Math.min(o.before, size)) : size;
    let span = maxBytes;
    for (;;) {
      // One byte extra in front tells us whether the chunk happens to begin on a line.
      const from = Math.max(0, limit - span);
      const lead = from > 0 ? 1 : 0;
      const buf = await readBytes(handle, from - lead, limit);
      const last = buf.lastIndexOf(NEWLINE);
      const first = lead ? buf.indexOf(NEWLINE) + 1 : 0;
      const base = from - lead;
      const found = last >= 0 && (lead ? first > 0 && last >= first : true);
      if (found) return done({ content: buf.toString('utf8', first, last + 1), start: base + first, end: base + last + 1, size });
      if (from === 0) return done({ content: '', start: 0, end: last < 0 ? 0 : last + 1, size });
      // Either one line fills the chunk, or its end is still being written: look further back.
      if (span >= maxLine) {
        // Two long lines meet in here: stop where they do, so each can be read whole from its own side.
        const edge = base + last + 1;
        return done(last >= 0 && edge < limit ? { content: '', start: edge, end: edge, size } : { content: '', start: from, end: limit, size });
      }
      span = Math.min(maxLine, span * 4);
    }
  });
}

/**
 * Whole lines written from `after` on. `reset` means the file is now shorter than that, or isn't the one `mark` came from.
 * @param {string} file
 * @param {number} after
 * @param {{ maxBytes?: number, maxLineBytes?: number, mark?: string, withMark?: boolean }} [options]
 * @returns {Promise<{ content: string, start: number, end: number, size: number, reset?: boolean }>}
 */
function readSince(file, after, options) {
  const o = options || {};
  const maxBytes = o.maxBytes > 0 ? o.maxBytes : DEFAULT_BYTES;
  const maxLine = Math.max(maxBytes, o.maxLineBytes > 0 ? o.maxLineBytes : MAX_LINE_BYTES);
  return withFile(file, async (handle, size) => {
    const done = async (r) => (o.withMark ? { ...r, mark: await markAt(handle, r.end) } : r);
    if (size < after || (o.mark && await markAt(handle, after) !== o.mark)) return { content: '', start: 0, end: 0, size, reset: true };
    let span = maxBytes;
    for (;;) {
      const to = Math.min(size, after + span);
      const buf = await readBytes(handle, after, to);
      const last = buf.lastIndexOf(NEWLINE);
      if (last >= 0) return done({ content: buf.toString('utf8', 0, last + 1), start: after, end: after + last + 1, size });
      if (to === size) return done({ content: '', start: after, end: after, size });
      if (span >= maxLine) return done({ content: '', start: after, end: to, size });
      span = Math.min(maxLine, span * 4);
    }
  });
}

module.exports = { readTail, readSince };
