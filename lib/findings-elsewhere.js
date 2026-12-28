// Another program on this PC can show the findings instead of Claudes' own window (Ashley's office does, in its Team Mail). It says so by
// keeping ~/.claudes/findings-app.json fresh: { name, at }. The Findings button then writes findings-open.json, { at }, and the program
// deletes that as it opens. If nothing takes it, Claudes opens its own window. Nothing here is ever run or loaded.
'use strict';

const FRESH_MS = 2 * 60000;

/** What the program is called, or null when there isn't one there now. */
function findingsApp(store, now) {
  if (!store || typeof store.name !== 'string' || !Number.isFinite(store.at) || Math.abs(now - store.at) > FRESH_MS) return null;
  return store.name.replace(/[^\p{L}\p{N} '&-]/gu, '').trim().slice(0, 40) || null;
}

module.exports = { findingsApp, FRESH_MS };
