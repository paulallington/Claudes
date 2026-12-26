// Which chats are compacting their conversation right now, for other programs on this PC (someone tidying papers on a
// wallpaper, say). The renderer looks for Claude Code's own line on the screen, and main.js keeps ~/.claudes/compacting.json:
// session ids and start times only. A PreCompact hook would do it too, but Claude Code prints the whole hook command in the
// chat afterwards, access token and all.

const LONGEST_MS = 10 * 60 * 1000; // one that never said it had finished

// "✻ Compacting conversation… (4s · ↓ 278 tokens)", and nothing before the spinner.
const LINE = /^\s*\S Compacting conversation(?:…|\.\.\.)(?:\s*\(\d.*)?\s*$/;

/** @param {any} terminal an xterm: what's on its screen now, wherever it has been scrolled to */
function isCompacting(terminal) {
  const buf = terminal && terminal.buffer && terminal.buffer.active;
  if (!buf) return false;
  for (let i = buf.baseY + terminal.rows - 1; i >= buf.baseY; i--) {
    const line = buf.getLine(i);
    if (line && LINE.test(line.translateToString(true))) return true;
  }
  return false;
}

/**
 * @param {any} store what's in the file now, whatever that is
 * @param {any} id a session id
 * @param {any} on
 * @param {number} now in ms
 * @returns {{ version: 1, chats: Record<string, number> } | null} what to write, or null to leave the file alone
 */
function nextCompacting(store, id, on, now) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(id)) return null;
  const old = store && store.chats && typeof store.chats === 'object' && !Array.isArray(store.chats) ? store.chats : {};
  if (!on && !Object.hasOwn(old, id)) return null;
  const chats = Object.fromEntries(Object.entries(old).filter(([k, at]) => k !== id && Number.isFinite(at) && now - at < LONGEST_MS));
  if (on) chats[id] = Object.hasOwn(old, id) && now - old[id] < LONGEST_MS ? old[id] : now; // the same one, in another window
  return { version: 1, chats };
}

if (typeof module !== 'undefined' && module.exports) module.exports = { isCompacting, nextCompacting };
if (typeof window !== 'undefined') window.Compacting = { isCompacting };
