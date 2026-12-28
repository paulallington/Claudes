// "Claudes.exe --open-chat=<id>" from another program (or a second launch) jumps to that chat's
// column. The id is a Claude session id or a Codex thread id. It only ever moves focus: a chat
// that has no open column is not started or resumed.

// "--put-away=<id>" minimises that chat's column into its project's dock, as its minimise button does.
// The chat isn't ended, whatever it's doing, and --open-chat brings it back.

// "--open-automation=<id>" opens that automation's page instead. The automation isn't run. If its
// project isn't open yet, the project opens as it does from the sidebar, saved chats and all.
// "--open-run=<automation>.<agent>.<when it started, in milliseconds>" opens its page at just that run.

/**
 * @param {string[]|null|undefined} argv
 * @returns {string|null} the id, or null when none was given or it isn't a plain id
 */
function parseOpenChat(argv) { return idAfter('--open-chat=', argv); }
/** @param {string[]|null|undefined} argv */
function parsePutAway(argv) { return idAfter('--put-away=', argv); }
/** @param {string[]|null|undefined} argv */
function parseOpenAutomation(argv) { return idAfter('--open-automation=', argv); }

/**
 * @param {string[]|null|undefined} argv
 * @returns {{ automationId: string, agentId: string, startedAt: string }|null} startedAt as it is in the run's own record
 */
function parseOpenRun(argv) {
  var arg = (argv || []).find(function (a) { return typeof a === 'string' && a.indexOf('--open-run=') === 0; });
  var m = arg ? /^--open-run=([A-Za-z0-9_-]{8,64})\.([A-Za-z0-9_-]{1,64})\.(\d{12,14})$/.exec(arg) : null;
  return m ? { automationId: m[1], agentId: m[2], startedAt: new Date(Number(m[3])).toISOString() } : null;
}

function idAfter(prefix, argv) {
  var arg = (argv || []).find(function (a) { return typeof a === 'string' && a.indexOf(prefix) === 0; });
  var id = arg ? arg.slice(prefix.length) : '';
  return /^[A-Za-z0-9_-]{8,64}$/.test(id) ? id : null;
}

/**
 * @param {Map<any, { sessionId?: string|null, codexThreadId?: string|null, codexRetryThreadId?: string|null, isDiff?: boolean }>} columns
 * @param {string|null} id
 * @returns {any} the column's key, or null
 */
function findChatColumn(columns, id) {
  var found = null;
  if (id) {
    columns.forEach(function (col, key) {
      // A diff keeps the id of the chat it was opened from, and a disconnected Codex column keeps
      // its thread under codexRetryThreadId.
      if (found !== null || col.isDiff) return;
      if (col.sessionId === id || col.codexThreadId === id || col.codexRetryThreadId === id) found = key;
    });
  }
  return found;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { parseOpenChat: parseOpenChat, parseOpenAutomation: parseOpenAutomation, parseOpenRun: parseOpenRun, parsePutAway: parsePutAway, findChatColumn: findChatColumn };
}
if (typeof window !== 'undefined') {
  window.OpenChat = { parseOpenChat: parseOpenChat, findChatColumn: findChatColumn };
}
