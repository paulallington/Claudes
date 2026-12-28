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

module.exports = { isReallyInside, isPlainFolder };
