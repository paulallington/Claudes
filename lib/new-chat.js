// "Claudes.exe --new-chat=<id>" from another program (Ashley's assistant) opens a new Claude chat in
// a project, with a message typed in but not sent. The request is in ~/.claudes/requests/<id>.json as
// { project, message }. It can't choose a model, folder, permission mode or any other flag: the chat
// starts exactly as the Spawn button would start it. Nothing runs until somebody presses Enter.

const LONGEST_MESSAGE = 4000; // Windows allows about 32,000 characters for a whole command line

/**
 * @param {string[]|null|undefined} argv
 * @returns {string|null} the request's id, or null when none was given or it isn't a plain id
 */
function parseNewChat(argv) {
  const prefix = '--new-chat=';
  const arg = (argv || []).find((a) => typeof a === 'string' && a.startsWith(prefix));
  const id = arg ? arg.slice(prefix.length) : '';
  return /^[a-f0-9-]{36}$/.test(id) ? id : null;
}

/**
 * What the message box will hold. Characters that can't be seen are taken out, because a person has
 * to be able to read everything before they send it.
 */
function visibleText(message) {
  return message.replace(/\r\n?/g, '\n').replace(/\t/g, '  ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|[\u{e0000}-\u{e0fff}]/gu, '')
    .trim();
}

/**
 * @param {string} text the request file
 * @param {{ path: string, name?: string }[]} projects the projects in Claudes
 * @returns {{ project?: any, message?: string, why?: string }} why is a reason to refuse it
 */
function readNewChat(text, projects) {
  let asked;
  try { asked = JSON.parse(text); } catch { return { why: 'The request could not be read.' }; }
  if (!asked || typeof asked.project !== 'string' || typeof asked.message !== 'string') return { why: 'The request needs a project and a message.' };
  const message = visibleText(asked.message);
  if (!message) return { why: 'The message is empty.' };
  if (message.length > LONGEST_MESSAGE) return { why: 'The message is longer than ' + LONGEST_MESSAGE + ' characters.' };
  if (/^[!/#]/.test(message)) return { why: 'The message starts with ' + message[0] + ', which Claude Code would treat as a command.' };
  const tidy = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const matches = (projects || []).filter((p) => p && p.path && tidy(p.path) === tidy(asked.project));
  if (matches.length !== 1) return { why: 'That project is not in Claudes.' };
  return { project: matches[0], message };
}

module.exports = { parseNewChat, readNewChat, LONGEST_MESSAGE };
