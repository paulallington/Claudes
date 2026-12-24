// Reading a project's saved chats (<project>/.claudes/sessions.json).
//
// Every save reads this file first and writes it back with one workspace's part changed, so
// mistaking a file we failed to read for an empty one wipes everybody else's chats. "Empty" is
// therefore only ever returned when there is no file, or once a damaged one is safely set aside.
const fs = require('fs');
const path = require('path');

// Antivirus, backup and sync tools hold files for moments at a time: about 1.5 seconds in all.
const RETRY_MS = [50, 100, 200, 400, 750];

const isMissing = (err) => err.code === 'ENOENT' || err.code === 'ENOTDIR';

/**
 * @param {string} file
 * @param {{ read?: Function, rename?: Function, wait?: Function }} [deps] stand-ins for tests
 * @returns {Promise<{ sessions: any[], workspaces: object, damagedCopy?: string }>} plus whatever
 *   else the file holds. damagedCopy names the file a damaged one was moved to. Rejects if the
 *   project folder is missing, or the file can't be read, or is damaged and can't be moved aside.
 */
async function readSessionsFile(file, deps = {}) {
  const read = deps.read || ((f) => fs.readFileSync(f, 'utf8'));
  const rename = deps.rename || fs.renameSync;
  const wait = deps.wait || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  let failure = null;
  let damaged = false;
  for (let attempt = 0; attempt <= RETRY_MS.length; attempt++) {
    if (attempt) await wait(RETRY_MS[attempt - 1]);
    let text;
    try {
      text = read(file);
    } catch (err) {
      if (isMissing(err)) {
        // An unplugged drive looks just like a project that has never been saved.
        if (!fs.existsSync(path.dirname(path.dirname(file)))) throw err;
        return { sessions: [], workspaces: {} };
      }
      failure = err;
      damaged = false;
      continue;
    }
    try {
      const data = JSON.parse(text);
      if (Array.isArray(data)) return { sessions: data, workspaces: {} }; // the oldest format
      if (!data || typeof data !== 'object') throw new Error('sessions.json does not hold saved chats');
      const { damagedCopy, ...saved } = data; // ours to set, never the file's
      return {
        ...saved,
        sessions: Array.isArray(data.sessions) ? data.sessions : [],
        workspaces: (data.workspaces && typeof data.workspaces === 'object' && !Array.isArray(data.workspaces)) ? data.workspaces : {}
      };
    } catch (err) {
      failure = err; // perhaps caught half written, so look again before believing it
      damaged = true;
    }
  }

  if (!damaged) throw failure;
  // A project from somebody else could point .claudes at any folder, and this one renames a file in it.
  const project = fs.realpathSync(path.dirname(path.dirname(file)));
  const inside = path.relative(project, fs.realpathSync(path.dirname(file)));
  if (inside.startsWith('..') || path.isAbsolute(inside)) throw new Error('The damaged sessions.json is outside the project, so it was left alone.');
  const aside = path.join(path.dirname(file), 'sessions.corrupt-' + Date.now() + '.json');
  rename(file, aside);
  console.error('[sessions] damaged file moved to', aside, '-', failure.message);
  return { sessions: [], workspaces: {}, damagedCopy: path.basename(aside) };
}

module.exports = { readSessionsFile };
