// Which picture a file is, from its first bytes. Never from its name or what somebody says it is.
function pictureType(bytes) {
  const starts = (at, text) => bytes.length >= at + text.length && [...text].every((c, i) => bytes[at + i] === c.charCodeAt(0));
  if (starts(0, '\x89PNG\r\n\x1a\n')) return 'png';
  if (starts(0, '\xff\xd8\xff')) return 'jpg';
  if (starts(0, 'GIF87a') || starts(0, 'GIF89a')) return 'gif';
  if (starts(0, 'RIFF') && starts(8, 'WEBP')) return 'webp';
  return null;
}

module.exports = { pictureType };
