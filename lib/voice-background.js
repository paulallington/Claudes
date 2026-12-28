// Mark hook events that belong to invisible background runs (headless,
// automation agents, managers) so the renderer can drop them before they
// drive/arm voice on a real column. Mutates+returns the event for convenience.
// `startedElsewhere(id, afresh)` says whether something other than Claudes started it (lib/outside-headless.js).
function tagBackgroundEvent(event, backgroundSessionIds, startedElsewhere) {
  if (!event || !event.session_id) return event;
  const ours = !!backgroundSessionIds && typeof backgroundSessionIds.has === 'function' && backgroundSessionIds.has(event.session_id);
  if (ours || (startedElsewhere && startedElsewhere(event.session_id, /^(UserPromptSubmit|SessionStart)$/.test(event.hook_event_name || event.event || '')))) event.__claudesBackground = true;
  return event;
}
// Decide whether a hook event that resolved to a column (via cwd fallback)
// belongs to an invisible background run and should be dropped. Only drop when
// the event is background-tagged AND its session id does NOT match the column's
// own session — a sid match means the column genuinely owns this turn.
function shouldDropBackgroundEvent(event, sidMatchesColumn) {
  return !!(event && event.__claudesBackground && !sidMatchesColumn);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { tagBackgroundEvent, shouldDropBackgroundEvent };
}

if (typeof window !== 'undefined') {
  window.VoiceBackground = { tagBackgroundEvent, shouldDropBackgroundEvent };
}
