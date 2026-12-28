// The / commands offered in the text view. Claude lists its own, with descriptions, when a host says hello to
// it: no message is sent, so it costs nothing and leaves no conversation behind.

'use strict';

const path = require('path');

// Most built-in commands open something in the terminal or answer only there. These just run, as skills do.
const RUNS = new Set(['compact', 'clear', 'init', 'security-review']);
// Skills in all but one way: these want the terminal too.
const NEEDS_TERMINAL = new Set(['doctor']);
// Not for people: started by other programs, for debugging, or only there to say they've gone.
const HIDDEN = new Set(['workflow-launch-exec', 'heapdump', 'extra-usage', 'agents']);
// Claude leaves these out of its list because they only work in its terminal. All recognised by 2.1.358; one that
// a later version drops isn't run, because Claude's box says it doesn't know it.
const TERMINAL_ONLY = {
  permissions: 'Choose what Claude can do without asking', status: 'Show the version, model, account and connections', help: 'Show help and every command',
  memory: 'Edit the memory files', hooks: 'See the hooks that are set up', plugin: 'Manage plugins', skills: 'See the skills available', rewind: 'Go back to an earlier point in this chat',
  plan: 'Switch to plan mode', tasks: 'See what is running in the background', diff: 'See uncommitted changes', branch: 'Branch this chat from here', 'add-dir': 'Let Claude use another folder',
  cd: 'Change folder', btw: 'Ask a side question', export: 'Export this chat', copy: "Copy Claude's last reply", stats: 'See your usage over time', theme: 'Change the theme',
  statusline: 'Set up the status line', keybindings: 'Change keyboard shortcuts', ide: 'Connect to an editor', voice: 'Turn voice typing on or off', sandbox: 'Set up the sandbox',
  chrome: 'Set up Claude in Chrome', mobile: 'Get the phone app', desktop: 'Carry on in the desktop app', 'remote-control': 'Control this chat from another device',
  'privacy-settings': 'See your privacy settings', 'terminal-setup': 'Set up terminal keys', 'release-notes': 'See what is new', feedback: 'Send feedback', login: 'Sign in', logout: 'Sign out'
};

const text = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** Claude's own list and the ones it leaves out: [{ name, description, hint, project, terminal }]. terminal: it has to be run there. */
function pickCommands(all) {
  const seen = new Set();
  const out = [];
  for (const c of Array.isArray(all) ? all : []) {
    if (!c || typeof c.name !== 'string' || !/^[\w:.-]{1,100}$/.test(c.name) || seen.has(c.name) || HIDDEN.has(c.name) || c.name.startsWith('_')) continue;
    // A built-in with its own menu wording is a skill that ships with Claude.
    const terminal = NEEDS_TERMINAL.has(c.name) || (!!c.builtin && !c.menuDescription && !RUNS.has(c.name));
    seen.add(c.name);
    const ending = typeof c.descriptionEnding === 'string' ? c.descriptionEnding : '';
    let description = c.menuDescription || c.description || '';
    if (ending && String(description).endsWith(ending)) description = description.slice(0, -ending.length);
    out.push({ name: c.name, description: text(description, 300), hint: text(c.argumentHint, 120), project: c.source === 'project', terminal });
  }
  if (out.length) {
    for (const name of Object.keys(TERMINAL_ONLY)) if (!seen.has(name)) out.push({ name, description: TERMINAL_ONLY[name], hint: '', project: false, terminal: true });
  }
  return out;
}

const ARGS = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--strict-mcp-config', '--no-session-persistence', '--settings', '{"disableAllHooks":true}'];

/**
 * Whether you've told Claude you trust this folder, or one it's in.
 * @param {string} folder
 * @param {object} config  that subscription's .claude.json
 */
function isTrusted(folder, config, platform = process.platform) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const plain = (p) => { const q = paths.resolve(p).replace(/\\/g, platform === 'win32' ? '/' : '\\'); return platform === 'win32' ? q.toLowerCase() : q; };
  const projects = (config && typeof config.projects === 'object' && config.projects) || {};
  const trusted = new Set(Object.keys(projects).filter((k) => projects[k] && projects[k].hasTrustDialogAccepted === true && paths.isAbsolute(k)).map(plain));
  for (let at = paths.resolve(folder); ; at = paths.dirname(at)) {
    if (trusted.has(plain(at))) return true;
    if (paths.dirname(at) === at) return false;
  }
}

/**
 * Ask Claude for its commands in a folder. Its hooks and tool servers aren't started.
 * Asked this way, Claude doesn't put its "do you trust this folder?" question, and a folder's settings can name
 * programs to run. So unless it's trusted, none of the folder's own settings or commands are read.
 * @param {{ trusted: boolean, start: (args: string[]) => import('child_process').ChildProcess, stop: (child: object) => void, timeoutMs?: number }} deps
 * @returns {Promise<Array<{ name: string, description: string, hint: string }>|null>} null if it couldn't say
 */
function listCommands({ trusted, start, stop, timeoutMs = 15000 }) {
  return new Promise((resolve) => {
    let child;
    let timer = null;
    let out = '';
    let done = false;
    const finish = (list) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child) stop(child);
      resolve(list);
    };
    try { child = start(trusted === true ? ARGS : [...ARGS, '--setting-sources', 'user']); } catch { finish(null); return; }
    timer = setTimeout(() => finish(null), timeoutMs);
    child.on('error', () => finish(null));
    child.on('close', () => finish(null));
    child.stdin.on('error', () => { /* 'close' says so */ });
    child.stderr.on('data', () => { /* drained */ });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
      const lines = out.split('\n');
      out = lines.pop();
      for (const line of lines) {
        if (!line.includes('"control_response"')) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const reply = msg && msg.response;
        if (!reply || reply.request_id !== 'commands') continue;
        finish(reply.response && Array.isArray(reply.response.commands) ? pickCommands(reply.response.commands) : null);
        return;
      }
    });
    child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'commands', request: { subtype: 'initialize' } }) + '\n');
  });
}

module.exports = { pickCommands, isTrusted, listCommands };
