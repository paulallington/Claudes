// The latest results of automations whose "Share results with my desktop" box is ticked, for other
// programs on this PC (Ashley's assistant, for one). Pure: main.js reads and writes the file,
// ~/.claudes/desktop-results.json. Newest first.

const MOST_KEPT = 50;
const clip = (text, length) => { const t = typeof text === 'string' ? text.trim() : ''; return t.length > length ? t.slice(0, length - 1) + '…' : t; };

/**
 * @param {any} store what's in the file now, whatever that is
 * @param {{ automationId: string, automation: string, agent?: string, projectPath?: string, status: string, summary?: string,
 *   agentId?: string, startedAt?: string, sessionId?: string|null, items?: any[], needsYou?: boolean, error?: string|null, finishedAt: string }} run
 */
function addDesktopResult(store, run) {
  const before = store && Array.isArray(store.results) ? store.results : [];
  const items = (Array.isArray(run.items) ? run.items : [])
    .map((i) => clip(typeof i === 'string' ? i : i && i.summary, 300)).filter(Boolean).slice(0, 20);
  const failed = run.status !== 'completed';
  return { version: 1, results: [{
    automationId: run.automationId, automation: clip(run.automation, 120), agent: clip(run.agent, 120), projectPath: run.projectPath || null,
    agentId: run.agentId || null, startedAt: run.startedAt || null, sessionId: run.sessionId || null, // which run it was, for --open-run
    status: run.status, finishedAt: run.finishedAt, summary: clip(run.summary, 2000), items, error: failed ? clip(run.error, 300) || null : null,
    needsYou: failed || !!run.needsYou || items.length > 0
  }].concat(before).slice(0, MOST_KEPT) };
}

module.exports = { addDesktopResult };
