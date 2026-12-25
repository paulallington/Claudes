// "Claudes.exe --new-chat=<id>" from another program (Ashley's assistant) opens a new Claude chat in
// a project, with a message typed in but not sent. The request is in ~/.claudes/requests/<id>.json as
// { project, message }. It can't choose a model, folder, permission mode or any other flag: the chat
// starts exactly as the Spawn button would start it. Nothing runs until somebody presses Enter, unless
// the request has `send: true` and one short line, for a button that says what it will ask.

const LONGEST_SENT = 200;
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
 * What the message box will hold. Characters that can't be seen are taken out, and long gaps closed
 * up, because a person has to be able to read everything before they send it.
 */
function visibleText(message) {
  // Gaps at the start of a line are left longer: code needs its indents.
  return message.replace(/\r\n?/g, '\n').replace(/\t/g, '  ')
    .replace(/[^\P{C}\n]|\p{Default_Ignorable_Code_Point}|[\u2028\u2029]/gu, '')
    .replace(/[\p{Zs}\u2800]/gu, ' ').replace(/ +\n/g, '\n')
    .replace(/(?<=\S) {9,}/g, ' '.repeat(8)).replace(/^ {41,}/gm, ' '.repeat(40)).replace(/\n{3,}/g, '\n\n')
    .replace(/^(?: *\n)+/, '').trimEnd();
}

/**
 * @param {string} text the request file
 * @param {{ path: string, name?: string }[]} projects the projects in Claudes
 * @returns {{ project?: any, message?: string, send?: true, why?: string }} why is a reason to refuse it
 */
function readNewChat(text, projects) {
  let asked;
  try { asked = JSON.parse(text); } catch { return { why: 'The request could not be read.' }; }
  if (!asked || typeof asked.project !== 'string' || typeof asked.message !== 'string') return { why: 'The request needs a project and a message.' };
  const message = visibleText(asked.message);
  if (!message) return { why: 'The message is empty.' };
  if (message.length > LONGEST_MESSAGE) return { why: 'The message is longer than ' + LONGEST_MESSAGE + ' characters.' };
  if (/^\s*[!/#]/.test(message)) return { why: 'The message starts with ' + message.trim()[0] + ', which Claude Code would treat as a command.' };
  const tidy = (p) => {
    const plain = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
    // On Linux, names that differ only in capitals are different folders.
    return process.platform === 'win32' || process.platform === 'darwin' ? plain.toLowerCase() : plain;
  };
  const matches = (projects || []).filter((p) => p && p.path && tidy(p.path) === tidy(asked.project));
  if (matches.length !== 1) return { why: 'That project is not in Claudes.' };
  const sent = asked.send === true && message === asked.message && message.length <= LONGEST_SENT && !message.includes('\n');
  return { project: matches[0], message, ...(sent ? { send: true } : {}) };
}

module.exports = { parseNewChat, readNewChat, LONGEST_MESSAGE };
