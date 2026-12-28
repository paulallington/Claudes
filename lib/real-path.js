// Where things really are on disk, once links are followed.
const fs = require('fs');
const path = require('path');

/** Whether a file that exists is really inside dir, however it is linked. */
async function isReallyInside(file, dir) {
  try {
    let [f, d] = await Promise.all([fs.promises.realpath(file), fs.promises.realpath(dir)]);
    if (process.platform === 'win32') { f = f.toLowerCase(); d = d.toLowerCase(); }
    return f.startsWith(d.endsWith(path.sep) ? d : d + path.sep);
  } catch { return false; }
}

/** Whether dir is a folder itself, and not a link or junction to one. */
function isPlainFolder(dir) {
  try { const st = fs.lstatSync(dir); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; }
}

/**
 * Where a file on this computer really is, or null if a link on the way there leads to a network path.
 * Each link is read and not followed, because just following one makes Windows sign in to that computer.
 */
async function realLocalPath(file) {
  let rest = path.resolve(file).slice(path.parse(path.resolve(file)).root.length).split(path.sep).filter(Boolean);
  let at = path.parse(path.resolve(file)).root;
  for (let links = 0; rest.length;) {
    const next = path.join(at, rest.shift());
    if (!(await fs.promises.lstat(next)).isSymbolicLink()) { at = next; continue; }
    const to = (await fs.promises.readlink(next)).replace(/^[\\/][\\/?][?.][\\/](?=[A-Za-z]:)/, '');
    if (++links > 40 || /^[\\/]([\\/]|\?)/.test(to)) return null;
    const full = path.resolve(at, to);
    at = path.parse(full).root;
    if (/^[\\/]{2}/.test(at)) return null;
    rest = full.slice(at.length).split(path.sep).filter(Boolean).concat(rest);
  }
  return at;
}

module.exports = { isReallyInside, isPlainFolder, realLocalPath };
