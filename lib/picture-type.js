const path = require('path');

// Which picture a file is, from its first bytes. Never from its name or what somebody says it is.
function pictureType(bytes) {
  const starts = (at, text) => bytes.length >= at + text.length && [...text].every((c, i) => bytes[at + i] === c.charCodeAt(0));
  if (starts(0, '\x89PNG\r\n\x1a\n')) return 'png';
  if (starts(0, '\xff\xd8\xff')) return 'jpg';
  if (starts(0, 'GIF87a') || starts(0, 'GIF89a')) return 'gif';
  if (starts(0, 'RIFF') && starts(8, 'WEBP')) return 'webp';
  return null;
}

/**
 * Where a picture named in a conversation is, or null if it isn't one to open. A network path never is:
 * just looking at one makes Windows sign in to whoever's computer it names.
 */
function picturePath(named, cwd) {
  if (typeof named !== 'string' || named.length > 1000 || !/\.(png|jpe?g|gif|webp)$/i.test(named) || named.includes('\0')) return null;
  const network = (p) => /^[\\/]{2}/.test(p);
  if (network(named) || (!path.isAbsolute(named) && (!cwd || network(cwd)))) return null;
  const full = path.resolve(cwd && !network(cwd) ? cwd : path.parse(path.resolve(named)).root, named);
  // Windows reads some odd spellings as other places, and "a.txt:b.png" as something hidden in a.txt.
  if (process.platform === 'win32' && !/^[A-Za-z]:\\[^:*?"<>|]*$/.test(full)) return null;
  return network(full) ? null : full;
}

module.exports = { pictureType, picturePath };
