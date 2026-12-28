const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { projectIsQuiet, voiceMenu } = require('../lib/voice-projects');
const { normalizeVoiceSettings, redactVoiceSettings } = require('../lib/voice-settings');
const cut = (text, from, to) => { const s = text.indexOf(from); assert.ok(s >= 0, from); return text.slice(s, text.indexOf(to, s) + to.length); };
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');

test('every project speaks unless it is muted', () => {
  for (const settings of [null, {}, { projects: 'all' }, { projects: 'nonsense' }]) {
    assert.deepEqual([projectIsQuiet({}, settings), projectIsQuiet({ voiceMuted: true }, settings), projectIsQuiet({ voiceOn: true, voiceMuted: true }, settings)], [false, true, true]);
  }
});

test('or only the picked ones do, and one Claudes does not know stays quiet', () => {
  const picked = { projects: 'picked' };
  assert.deepEqual([{}, { voiceOn: true }, { voiceMuted: true }, { voiceOn: 'yes' }, null, undefined].map((p) => projectIsQuiet(p, picked)), [true, false, true, true, true, true]);
  assert.equal(projectIsQuiet(null, { projects: 'all' }), false);
  // Muting belongs to the other choice. Picking a project is enough to hear it.
  assert.equal(projectIsQuiet({ voiceOn: true, voiceMuted: true }, picked), false);
});

test('the menu changes the one that counts', () => {
  assert.deepEqual(voiceMenu({}, { projects: 'all' }), { label: 'Mute voice', field: 'voiceMuted' });
  assert.deepEqual(voiceMenu({ voiceMuted: true }, null), { label: 'Unmute voice', field: 'voiceMuted' });
  assert.deepEqual(voiceMenu({}, { projects: 'picked' }), { label: 'Speak replies aloud', field: 'voiceOn' });
  assert.deepEqual(voiceMenu({ voiceOn: true }, { projects: 'picked' }), { label: 'Stop speaking replies', field: 'voiceOn' });
});

test('the choice is kept, and anything else means every project', () => {
  assert.equal(normalizeVoiceSettings({ projects: 'picked' }).projects, 'picked');
  assert.equal(redactVoiceSettings({ projects: 'picked' }).projects, 'picked');
  for (const bad of [undefined, null, 'some', 1]) assert.equal(normalizeVoiceSettings({ projects: bad }).projects, 'all');
  assert.match(read('main.js'), /\['enabled','mode','projects',/);
  assert.match(read('index.html'), /lib\/voice-projects\.js/);
});

// The real functions from main.js.
test('nothing said on its own leaves for a quiet project, whatever a window believes', async () => {
  let asked = 0;
  const ctx = { projectIsQuiet, normalizeVoiceSettings, String, setTimeout, console, decryptToken: () => 'key', buildSynthesisRequest: () => ({}), buildTtsRequest: () => ({}), voiceFetch: async () => { asked++; throw new Error('stop here'); },
    readConfig: () => ({ voice: { enabled: true, projects: 'picked', voiceId: 'v' }, projects: [{ path: 'C:/on', voiceOn: true }, { path: 'C:/off' }] }) };
  vm.runInNewContext(cut(read('main.js'), 'async function synthesizeVoiceText(', '\n}'), ctx);
  const say = async (speakFor) => { try { return (await ctx.synthesizeVoiceText({ text: 'Hello', voiceId: 'v', auto: true, speakFor })).error; } catch (e) { return e.message; } };
  for (const quiet of ['C:/off', 'C:/gone', null, '']) assert.equal(await say(quiet), 'project_quiet', String(quiet));
  assert.equal(asked, 0);
  assert.notEqual(await say('C:/on'), 'project_quiet');
  assert.notEqual(await say(undefined), 'project_quiet'); // its own play button, or the test in Settings
});

test('a window with an old copy of the projects cannot turn a project back on', () => {
  const ctx = { textSettings: { applyTo: (c) => c }, console, Map, Array, readConfig: () => ({ projects: [{ path: 'a' }, { path: 'b', voiceOn: true, voiceMuted: false }] }) };
  vm.runInNewContext(cut(read('main.js'), 'function preserveManagedSettings(', '\n}'), ctx);
  const saved = ctx.preserveManagedSettings({ projects: [{ path: 'a', voiceOn: true, voiceMuted: true }, { path: 'b' }, { path: 'new', voiceOn: true }] });
  assert.deepEqual(JSON.parse(JSON.stringify(saved.projects)), [{ path: 'a' }, { path: 'b', voiceOn: true, voiceMuted: false }, { path: 'new' }]);
});

test('every reply spoken on its own names its project, and changing a project tells every window', () => {
  const renderer = read('renderer.js');
  const calls = renderer.split('electronAPI.synthesizeVoice(').slice(1).map((c) => c.slice(0, 260)).filter((c) => /auto: true/.test(c));
  assert.equal(calls.length, 4);
  for (const c of calls) assert.match(c, /speakFor: /);
  assert.equal(renderer.split(/playColumnReply\([^)]*voiceSettings\.readingMode \|\| 'auto', true\)/).length, 4); // the three catch-ups
  assert.match(cut(renderer, 'electronAPI.onVoiceProjectChanged(', '\n  });'), /stopAllVoice\(\)/);
  assert.match(cut(read('main.js'), "ipcMain.handle('voice:setProject'", '\n});'), /getAllWindows\(\)[\s\S]*voice:projectChanged/);
});
