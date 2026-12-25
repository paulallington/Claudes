// How much of the Claude and Codex plan limits is used, for other programs on this PC (a gauge on a
// wallpaper, say). Pure: main.js reads and writes the file, ~/.claudes/plan-limits.json. Percentages,
// reset times and model names only.

const { scopedModelWindows } = require('./plan-limit-windows');

function slot(s) {
  if (!s || typeof s.utilization !== 'number' || !Number.isFinite(s.utilization)) return null;
  const resets = typeof s.resets_at === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]{5,15}(Z|\+00:00)$/.test(s.resets_at) && Number.isFinite(Date.parse(s.resets_at)) ? s.resets_at : null;
  return { used: Math.max(0, Math.min(100, Math.round(s.utilization))), resetsAt: resets };
}

const again = (s) => (s && typeof s === 'object' ? slot({ utilization: s.used, resets_at: s.resetsAt }) : null);

// Claude models with a weekly limit of their own, such as Fable: a few at most, once each, and only what
// looks like a model's name (24 letters or more has been cut short). Left out when there are none.
function models(list) {
  const kept = new Map();
  for (const m of list) {
    if (!m.slot || typeof m.name !== 'string' || !/^[A-Za-z][A-Za-z0-9 .+-]{0,22}$/.test(m.name)) continue;
    const key = m.name.toLowerCase();
    const had = kept.get(key);
    if (had) had.resetsAt = had.resetsAt || m.slot.resetsAt;
    else if (kept.size < 6) kept.set(key, { name: m.name, ...m.slot });
  }
  return kept.size ? { models: [...kept.values()] } : {};
}
// Opus and Sonnet can come in the list, in fields of their own, or both.
const modelsIn = (data) => models([
  ...scopedModelWindows({ limits: data && data.limits }).map((w) => ({ name: w.label, slot: slot(w.slot) })),
  { name: 'Opus', slot: slot(data && data.seven_day_opus) },
  { name: 'Sonnet', slot: slot(data && data.seven_day_sonnet) },
]);
const modelsAgain = (list) => models((Array.isArray(list) ? list : []).map((m) => ({ name: m && m.name, slot: again(m) })));

/**
 * @param {any} store what's in the file now, whatever that is
 * @param {'claude'|'codex'} which
 * @param {{ five_hour?: any, seven_day?: any, seven_day_opus?: any, seven_day_sonnet?: any, limits?: any }} data what the usage endpoint or the Codex rollout said
 * @param {number} at when, in ms
 */
function addPlanLimits(store, which, data, at) {
  const out = { version: 1 };
  for (const name of ['claude', 'codex']) {
    const old = store && store[name];
    const kept = old && Number.isFinite(old.at) ? { at: old.at, session: again(old.session), week: again(old.week), ...(name === 'claude' && modelsAgain(old.models)) } : null;
    // Answers can come back out of order, and an older one never replaces a newer one.
    const fresh = name === which && !(kept && kept.at > at && kept.at - at < 60000);
    if (fresh) out[name] = { at, session: slot(data && data.five_hour), week: slot(data && data.seven_day),
      ...(name === 'claude' && modelsIn(data)) };
    else if (kept) out[name] = kept;
  }
  return out;
}

module.exports = { addPlanLimits };
