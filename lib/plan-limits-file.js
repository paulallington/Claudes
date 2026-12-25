// How much of the Claude and Codex plan limits is used, for other programs on this PC (a gauge on a
// wallpaper, say). Pure: main.js reads and writes the file, ~/.claudes/plan-limits.json. Percentages
// and reset times only.

function slot(s) {
  if (!s || typeof s.utilization !== 'number' || !Number.isFinite(s.utilization)) return null;
  const resets = typeof s.resets_at === 'string' && s.resets_at.length <= 40 ? s.resets_at : null;
  return { used: Math.max(0, Math.min(100, Math.round(s.utilization))), resetsAt: resets };
}

/**
 * @param {any} store what's in the file now, whatever that is
 * @param {'claude'|'codex'} which
 * @param {{ five_hour?: any, seven_day?: any }} data what the usage endpoint or the Codex rollout said
 * @param {number} at when, in ms
 */
function addPlanLimits(store, which, data, at) {
  const out = { version: 1 };
  for (const name of ['claude', 'codex']) {
    if (name === which) out[name] = { at, session: slot(data && data.five_hour), week: slot(data && data.seven_day) };
    else if (store && store[name] && typeof store[name] === 'object') out[name] = store[name];
  }
  return out;
}

module.exports = { addPlanLimits };
