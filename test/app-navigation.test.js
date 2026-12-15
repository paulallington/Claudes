const test = require('node:test');
const assert = require('node:assert/strict');
const { isAppPageUrl } = require('../lib/app-navigation');

const index = '/opt/Claudes/app.asar/index.html';

test('each window can reload its own bundled page with its query or hash', () => {
  for (const page of ['index.html', 'codex-watch.html', 'findings-sticky.html']) {
    const file = '/Applications/Claudes App/' + page;
    const url = 'file:///Applications/Claudes%20App/' + page;
    for (const suffix of ['', '#top', '?theme=dark', '?mode=popout&projectKey=D%3A%5Crepo#top']) {
      assert.equal(isAppPageUrl(url + suffix, file, 'darwin'), true);
    }
  }
});

test('only the exact page matches, including its directory and POSIX case', () => {
  assert.equal(isAppPageUrl('file://' + index, index, 'linux'), true);
  for (const path of ['other.html', 'codex-watch.html', 'Index.html', 'index.html.bak',
    '../index.html', '%2e%2e/index.html', 'sub/index.html', 'index.html%2Fextra']) {
    assert.equal(isAppPageUrl('file:///opt/Claudes/app.asar/' + path, index, 'linux'), false, path);
  }
});

test('Windows drive and path case are insensitive and encoded filename characters survive', () => {
  const file = String.raw`D:\App #1\100%\index.html`;
  const url = 'file:///d:/APP%20%231/100%25/INDEX.html?x=1';
  assert.equal(isAppPageUrl(url, file, 'win32'), true);
  assert.equal(isAppPageUrl(url.replace('d:', 'c:'), file, 'win32'), false);
  assert.equal(isAppPageUrl(url.replace('/INDEX', '%5CINDEX'), file, 'win32'), false);
});

test('reject file authorities and UNC paths even when the path matches', () => {
  for (const host of ['server', 'localhost', '127.0.0.1']) {
    assert.equal(isAppPageUrl('file://' + host + index, index, 'linux'), false);
  }
  assert.equal(isAppPageUrl('file:////server/share/index.html', String.raw`\\server\share\index.html`, 'win32'), false);
});

test('non-file and malformed URLs fail closed', () => {
  for (const url of ['https://example.org' + index, 'data:text/html,x', 'about:blank',
    'file:///opt/Claudes/app.asar/%zz', index, null]) {
    assert.equal(isAppPageUrl(url, index, 'linux'), false);
  }
});
