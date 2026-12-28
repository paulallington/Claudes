// A headless session (`claude -p`, or a program using the SDK) can be started in a project's folder by
// something other than Claudes. Its hooks arrive here like anybody else's, and with one column open in
// that project they looked like the column's own chat after a /clear: the column was moved to it, and the
// wrong chat was saved against it. Claude Code writes down how each running session was started, in
// <claude folder>/sessions/<pid>.json, and an entrypoint of "sdk-…" means nobody is at a terminal.
const fs = require('fs');
const path = require('path');

const GOOD_FOR_MS = 5000; // the same chat can be picked up again in a terminal
const MOST = 200;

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
        found = true;
      } catch { /* being written, or just gone */ }
    }
  }
  return found;
}

/**
 * @param {() => string[]} roots
 * @param {() => number} [now]
 * @returns {(id: any) => boolean} whether a session is running with nobody at a terminal
 */
function createHeadlessCheck(roots, now = Date.now) {
  const known = new Map(); // id -> { headless, at }
  return (id) => {
    if (typeof id !== 'string' || !id) return false;
    const before = known.get(id);
    if (before && now() - before.at < GOOD_FOR_MS) return before.headless;
    const found = lookUp(roots(), id);
    // Its last hooks can arrive once its file has gone, so what was known still stands.
    if (found === null) return before ? before.headless : false;
    known.delete(id);
    known.set(id, { headless: found, at: now() });
    if (known.size > MOST) known.delete(known.keys().next().value);
    return found;
  };
}

module.exports = { createHeadlessCheck };
