// A headless session (`claude -p`, or a program using the SDK) can be started in a project's folder by
// something other than Claudes. Its hooks arrive here like anybody else's, and with one column open in
// that project they looked like the column's own chat after a /clear: the column was moved to it, and the
// wrong chat was saved against it. Claude Code writes down how each running session was started, in
// <claude folder>/sessions/<pid>.json, and an entrypoint of "sdk-…" means nobody is at a terminal.
const fs = require('fs');
const path = require('path');

const MOST = 200;

// One that was killed leaves its record behind, and that says nothing about who has the chat open now.
function running(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

/**
 * @param {string[]} roots every Claude folder: ~/.claude and each profile's
 * @param {string} id
 * @returns {boolean|null} null when no running session has that id
 */
function lookUp(roots, id) {
  let found = null;
  for (const root of roots) {
    const folder = path.join(root, 'sessions');
    let names = [];
    try { names = fs.readdirSync(folder); } catch { continue; }
    for (const name of names) {
      if (!/^\d+\.json$/.test(name)) continue;
      try {
        const s = JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8'));
        if (!s || s.sessionId !== id) continue;
        if (!String(s.entrypoint || '').startsWith('sdk')) return false; // somebody has it open in a terminal too
        if (running(parseInt(name, 10))) found = true;
      } catch { /* being written, or just gone */ }
    }
  }
  return found;
}

/**
 * Only a prompt can move a column, so that's when it's looked up, once for each prompt and always afresh: the same chat may have been
 * picked up in a terminal since. Every other event goes by the last answer and reads nothing. A session that isn't written down, or by a
 * Claude Code too old to say how it was started, counts as somebody's own, as it always has.
 *
 * @param {() => string[]} roots
 * @returns {(id: any, afresh?: boolean) => boolean} whether a session is running with nobody at a terminal
 */
function createHeadlessCheck(roots) {
  const known = new Set();
  return (id, afresh) => {
    if (typeof id !== 'string' || !id) return false;
    if (!afresh) return known.has(id);
    known.delete(id);
    if (lookUp(roots(), id) !== true) return false;
    known.add(id);
    if (known.size > MOST) known.delete(known.values().next().value);
    return true;
  };
}

module.exports = { createHeadlessCheck };
