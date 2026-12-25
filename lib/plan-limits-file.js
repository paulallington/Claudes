// How much of the Claude and Codex plan limits is used, for other programs on this PC (a gauge on a
// wallpaper, say). Pure: main.js reads and writes the file, ~/.claudes/plan-limits.json. Percentages
// and reset times only.

function slot(s) {
  if (!s || typeof s.utilization !== 'number' || !Number.isFinite(s.utilization)) return null;
  const resets = typeof s.resets_at === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]{5,15}(Z|\+00:00)$/.test(s.resets_at) ? s.resets_at : null;
  return { used: Math.max(0, Math.min(100, Math.round(s.utilization))), resetsAt: resets };
}

const again = (s) => (s && typeof s === 'object' ? slot({ utilization: s.used, resets_at: s.resetsAt }) : null);

/**
 * @param {any} store what's in the file now, whatever that is
 * @param {'claude'|'codex'} which
 * @param {{ five_hour?: any, seven_day?: any }} data what the usage endpoint or the Codex rollout said
 * @param {number} at when, in ms
 */
function addPlanLimits(store, which, data, at) {
  const out = { version: 1 };
  for (const name of ['claude', 'codex']) {
    const old = store && store[name];
    const kept = old && Number.isFinite(old.at) ? { at: old.at, session: again(old.session), week: again(old.week) } : null;
    // Answers can come back out of order, and an older one never replaces a newer one.
    const fresh = name === which && !(kept && kept.at > at && kept.at - at < 60000);
    if (fresh) out[name] = { at, session: slot(data && data.five_hour), week: slot(data && data.seven_day) };
    else if (kept) out[name] = kept;
  }
  return out;
}

module.exports = { addPlanLimits };
