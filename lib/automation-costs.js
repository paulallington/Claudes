// What automations cost, a day at a time, for other programs on this PC. Only the last fifty runs of each are kept, which can be
// about a day's worth, so the sums are kept here as they finish. It's what the tokens come to at list price, as Claude says at the
// end of a run: on a subscription nobody is billed for it. Pure: main.js reads and writes ~/.claudes/automation-costs.json.

const DAYS_KEPT = 100;

/**
 * @param {any} evt one event of a run's stream
 * @returns {number|null} US dollars for the whole run, only on the event that ends it
 */
function costOf(evt) {
  const usd = evt && evt.type === 'result' ? evt.total_cost_usd : null;
  return typeof usd === 'number' && Number.isFinite(usd) && usd >= 0 ? usd : null;
}

/**
 * @param {any} store what's in the file now, whatever that is
 * @param {{ automationId: string, automation: string, projectPath?: string, day: string, costUsd: number|null }} run `day` is the day it finished here, like 2027-01-31
 * @returns {{ version: 1, days: Record<string, Array<{ automationId: string, automation: string, projectPath: string|null, runs: number, unknown: number, costUsd: number }>> }}
 *   `unknown` is how many of the runs didn't say what they cost: stopped, open in a column, or not Claude. One that never started isn't a run
 */
function addRunCost(store, run) {
  const days = store && store.days && typeof store.days === 'object' && !Array.isArray(store.days) ? store.days : {};
  const list = Array.isArray(days[run.day]) ? days[run.day] : [];
  const was = list.find((a) => a && a.automationId === run.automationId) || { runs: 0, unknown: 0, costUsd: 0 };
  const now = { automationId: run.automationId, automation: String(run.automation || '').slice(0, 120), projectPath: run.projectPath || null,
    runs: (was.runs || 0) + 1, unknown: (was.unknown || 0) + (run.costUsd === null ? 1 : 0),
    costUsd: Math.round(((was.costUsd || 0) + (run.costUsd || 0)) * 1e6) / 1e6 };
  const all = Object.assign({}, days, { [run.day]: list.filter((a) => a && a.automationId !== run.automationId).concat(now) });
  return { version: 1, days: Object.fromEntries(Object.keys(all).filter((d) => /^\d{4}-\d\d-\d\d$/.test(d)).sort().slice(-DAYS_KEPT).map((d) => [d, all[d]])) };
}

module.exports = { costOf, addRunCost };
