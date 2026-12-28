// "Pass this on" in a Claude chat's ... menu: a new chat in another project, with where this one has got to typed in and not sent.
// Which projects are offered is up to the user: right-click a project, "Offer in Pass this on".
// Loaded two ways (UMD, same as the sibling libs); the renderer cannot require().
'use strict';

const MOST = 2400; // characters of the last reply. lib/new-chat.js allows 4,000 for the whole message

/** The projects a chat in `from` can be passed on to. */
function passOnTargets(projects, from) {
  return (projects || []).filter((p) => p && p.path && p.passOn === true && p.path !== from);
}

/**
 * @param {{ role: string, text: string }[]} turns the conversation (codex-handoff.js extractTurns)
 * @param {string} title what the chat is called, if anything
 * @param {string} project the name of the project it's in
 * @returns {string} the words for the new chat, or '' when Claude hasn't said anything yet
 */
function passOnMessage(turns, title, project) {
  const last = (turns || []).filter((t) => t && t.role === 'assistant' && String(t.text || '').trim()).pop();
  if (!last) return '';
  const line = (s, most) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, most);
  let said = String(last.text).trim();
  if (said.length > MOST) {
    const end = Math.max(said.lastIndexOf('\n', MOST), said.lastIndexOf('. ', MOST) + 1);
    said = said.slice(0, end > MOST / 2 ? end : MOST).trimEnd() + '\n(There was more.)';
  }
  const name = line(title, 120);
  return 'Passed on from ' + (name ? 'the chat "' + name + '" in ' : 'a chat in ') + (line(project, 80) || 'another project') + '. Where it has got to:\n\n' + said + '\n\nWhat I need from you:';
}

const PassOn = { passOnTargets, passOnMessage };
if (typeof module !== 'undefined' && module.exports) module.exports = PassOn;
if (typeof window !== 'undefined') window.PassOn = PassOn;
