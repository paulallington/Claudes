// Compare with the absolute path main supplied for this window. Only the
// pathname identifies the file. Popouts carry their initial state in the query.
function isAppPageUrl(url, pagePath, platform) {
  // Require an empty authority before URL parsing can fold localhost away.
  if (typeof url !== 'string' || !/^file:\/\/\/(?![\\/])/i.test(url)) return false;
  try {
    const parsed = new URL(url);
    if (parsed.host || parsed.pathname.startsWith('//') || /%2f|%5c/i.test(parsed.pathname)) return false;
    const pathname = decodeURIComponent(parsed.pathname);
    if (platform === 'win32') {
      const expected = '/' + pagePath.replace(/\\/g, '/');
      return pathname.toLowerCase() === expected.toLowerCase();
    }
    return pathname === pagePath;
  } catch {
    return false;
  }
}

if (typeof module !== 'undefined' && module.exports) module.exports = { isAppPageUrl };
if (typeof window !== 'undefined') window.AppNavigation = { isAppPageUrl };
