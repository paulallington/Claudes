const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { projectIsQuiet, voiceMenu } = require('../lib/voice-projects');
const { normalizeVoiceSettings, redactVoiceSettings } = require('../lib/voice-settings');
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
