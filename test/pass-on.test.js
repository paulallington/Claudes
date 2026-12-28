const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { passOnTargets, passOnMessage } = require('../lib/pass-on');
const { readNewChat } = require('../lib/new-chat');
const { findingsApp } = require('../lib/findings-elsewhere');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replaceAll('\r\n', '\n');

test('only the projects somebody offered, and never the one it is in', () => {
  const all = [{ path: 'C:/a', passOn: true }, { path: 'C:/b', passOn: true }, { path: 'C:/c' }, { path: 'C:/d', passOn: 'yes' }, null];
  assert.deepEqual(passOnTargets(all, 'C:/a').map((p) => p.path), ['C:/b']);
  assert.deepEqual(passOnTargets(undefined, 'C:/a'), []);
});

test('it carries what Claude last said, and says where it is from', () => {
  const turns = [{ role: 'assistant', text: 'First.' }, { role: 'user', text: 'My private question' }, { role: 'assistant', text: 'The shed roof is done.' }, { role: 'assistant', text: '  ' }];
  const words = passOnMessage(turns, 'Shed\nroof', 'Garden');
  assert.equal(words, 'Passed on from the chat "Shed roof" in Garden. Where it has got to:\n\nThe shed roof is done.\n\nWhat I need from you:');
  assert.ok(passOnMessage(turns, '', '').startsWith('Passed on from a chat in another project.'));
  assert.equal(passOnMessage([{ role: 'user', text: 'Hello' }], 'x', 'y'), '');
  assert.equal(passOnMessage(null), '');
});

test('a long one is cut at the end of a sentence, and always short enough for a new chat', () => {
  for (const text of ['A sentence of words. '.repeat(400), 'x'.repeat(9000), '# Title\n' + 'line\n'.repeat(3000)]) {
    const words = passOnMessage([{ role: 'assistant', text }], 'n'.repeat(500), 'p'.repeat(500)), asked = readNewChat(JSON.stringify({ project: 'C:/b', message: words, send: true }), [{ path: 'C:/b' }]);
    assert.ok(words.includes('\n(There was more.)\n'));
    assert.deepEqual([asked.why, asked.send], [undefined, undefined], 'accepted, and never sent');
  }
  assert.match(passOnMessage([{ role: 'assistant', text: 'A sentence of words. '.repeat(400) }]), /words\.\n\(There was more/);
});

test('another program is only believed while it keeps saying so', () => {
  const now = 1e12;
  assert.equal(findingsApp({ name: 'Team Mail', at: now - 60000 }, now), 'Team Mail');
  assert.equal(findingsApp({ name: '<b>Team</b>\u202e Mail', at: now }, now), 'bTeamb Mail');
  for (const no of [null, [], { name: 'Team Mail' }, { name: 'Team Mail', at: now - 180000 }, { name: 'Team Mail', at: now + 180000 }, { name: 7, at: now }, { name: '<>', at: now }]) assert.equal(findingsApp(no, now), null);
});

test('wired up: nothing is run for it, and Claudes has its own window to fall back on', () => {
  const main = read('main.js'), renderer = read('renderer.js');
  const from = main.indexOf('async function openFindingsElsewhere()'), part = main.slice(from, main.indexOf("ipcMain.handle('findings:closeSticky'", from));
  assert.doesNotMatch(part, /spawn|exec|openExternal|openPath/);
  assert.match(part, /if \(await openFindingsElsewhere\(\)\.catch\(\(\) => false\)\) return \{ ok: true \};\n\s*createFindingsStickyWindow\(\);/);
  const pass = main.slice(main.indexOf("ipcMain.handle('chat:passOn'"));
  assert.doesNotMatch(pass.slice(0, pass.indexOf('\n});')), /send:/);
  assert.match(renderer, /config\.projects\[projIndex\]\.passOn = !config\.projects\[projIndex\]\.passOn;\n\s*window\.electronAPI\.saveProjects\(config\);/);
  assert.match(read('index.html'), /lib\/pass-on\.js/);
});
