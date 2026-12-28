// The text view's two switches, and whether findings always open here. They're saved the moment they change and kept here, because every window
// (and every delayed settings save) carries a copy of the settings that may be older.

'use strict';

const KEYS = ['textView', 'textViewTyping', 'findingsHere'];

/** @param {{ read: () => object, write: (config: object) => void }} disk  read marks a backup copy with _recovered */
function createTextSettings(disk) {
  let known = null;

  function get() {
    if (known) return known;
    const cfg = disk.read() || {};
    // A backup can be older than the last change, so it isn't enough to switch typing on.
    const now = { textView: cfg.textView === true, textViewTyping: cfg.textViewTyping === true && !cfg._recovered, findingsHere: cfg.findingsHere === true };
    if (!cfg._recovered) known = now;
    return now;
  }

  /** Put the real switches into settings about to be saved or sent to a window. */
  function applyTo(cfg) {
    const now = get();
    if (cfg) for (const key of KEYS) { if (now[key]) cfg[key] = true; else delete cfg[key]; }
    return cfg;
  }

  /** Change one switch. Returns them all, or null if it couldn't be saved, when nothing has changed. */
  function set(key, on) {
    if (!KEYS.includes(key)) return null;
    const cfg = disk.read();
    if (!cfg || cfg._recovered) return null; // the real file was busy: don't save over it
    const before = get();
    known = { ...before, [key]: on === true };
    try { disk.write(applyTo(cfg)); } catch { known = before; return null; }
    return known;
  }

  return { get, set, applyTo };
}

module.exports = { createTextSettings };
