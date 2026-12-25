// How much of the Claude and Codex plan limits is used, for other programs on this PC (a gauge on a
// wallpaper, say). Pure: main.js reads and writes the file, ~/.claudes/plan-limits.json. Percentages
// and reset times only.

const { scopedModelWindows } = require('./plan-limit-windows');

function slot(s) {
  if (!s || typeof s.utilization !== 'number' || !Number.isFinite(s.utilization)) return null;
  const resets = typeof s.resets_at === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]{5,15}(Z|\+00:00)$/.test(s.resets_at) ? s.resets_at : null;
  return { used: Math.max(0, Math.min(100, Math.round(s.utilization))), resetsAt: resets };
}

const again = (s) => (s && typeof s === 'object' ? slot({ utilization: s.used, resets_at: s.resetsAt }) : null);

// Models with a weekly limit of their own, such as Fable. Left out when there are none.
function models(list) {
  const kept = list.filter((m) => m.slot && typeof m.name === 'string').map((m) => ({ name: m.name.slice(0, 24), ...m.slot }));
  return kept.length ? { models: kept } : {};
}
const modelsAgain = (list) => models((Array.isArray(list) ? list : []).map((m) => ({ name: m && m.name, slot: again(m) })));

/**
 * @param {any} store what's in the file now, whatever that is
 * @param {'claude'|'codex'} which
 * @param {{ five_hour?: any, seven_day?: any, limits?: any }} data what the usage endpoint or the Codex rollout said
 * @param {number} at when, in ms
 */
function addPlanLimits(store, which, data, at) {
  const out = { version: 1 };
  for (const name of ['claude', 'codex']) {
    const old = store && store[name];
    const kept = old && Number.isFinite(old.at) ? { at: old.at, session: again(old.session), week: again(old.week), ...modelsAgain(old.models) } : null;
    // Answers can come back out of order, and an older one never replaces a newer one.
    const fresh = name === which && !(kept && kept.at > at && kept.at - at < 60000);
    if (fresh) out[name] = { at, session: slot(data && data.five_hour), week: slot(data && data.seven_day),
      ...models(scopedModelWindows(data).map((w) => ({ name: w.label, slot: slot(w.slot) }))) };
    else if (kept) out[name] = kept;
  }
  return out;
}

module.exports = { addPlanLimits };
