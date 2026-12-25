// Which projects read their replies aloud. Either every project does unless it's muted, or (Settings > Voice >
// Which projects: "Only the ones I pick") only those picked from the project's menu.

/** @returns {boolean} whether this project's replies must not be spoken, nor sent anywhere to be */
function projectIsQuiet(project, settings) {
  if (settings && settings.projects === 'picked') return !(project && project.voiceOn === true);
  return !!(project && project.voiceMuted);
}

/** The project menu's voice item: its words, and the setting it turns on or off. */
function voiceMenu(project, settings) {
  if (settings && settings.projects === 'picked') return { label: project.voiceOn === true ? 'Stop speaking replies' : 'Speak replies aloud', field: 'voiceOn' };
  return { label: project.voiceMuted ? 'Unmute voice' : 'Mute voice', field: 'voiceMuted' };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { projectIsQuiet, voiceMenu };
}
if (typeof window !== 'undefined') {
  window.VoiceProjects = { projectIsQuiet, voiceMenu };
}
