// A Codex conversation file as the text view's entries (see slimEntries in text-view.js). Codex writes
// each finished message and step as an "item_completed" event. As with Claude, a step is only its name,
// what it acted on and how it ended: output and file contents never leave here.

'use strict';

const fs = require('fs');
const path = require('path');
const { target } = require('./text-view');

const THREAD = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ENDED = { completed: 'done', failed: 'failed', declined: 'declined' };

// A command as it was asked for, without the shell it ran in. Codex also says when one only reads or searches.
function commandStep(item) {
  const parsed = Array.isArray(item.parsed_cmd) ? item.parsed_cmd : [];
  const all = (type) => parsed.length > 0 && parsed.every((p) => p && p.type === type);
  if (all('read') && parsed.length === 1) return ['Read', { path: parsed[0].path || parsed[0].name }];
  if (all('search') || all('list_files')) return ['Grep', { command: parsed[0].cmd }];
  const words = Array.isArray(item.command) ? item.command : [String(item.command || '')];
  return ['Bash', { command: words.length > 2 && /^-(l?c|command)$/i.test(words[words.length - 2]) ? words[words.length - 1] : words.join(' ') }];
}

/** Each step an item stands for, as [name, input]. */
function stepsOf(item) {
  switch (item.type) {
    case 'CommandExecution': return [commandStep(item)];
    case 'FileChange': return Object.entries(item.changes || {}).map(([file, change]) => [change && change.type === 'add' ? 'Write' : 'Edit', { file_path: file }]);
    case 'McpToolCall': return [['mcp__' + (item.appName || item.server) + '__' + (item.actionName || item.tool), item.arguments]];
    case 'ImageView': return [['Read', { path: item.path }]];
    case 'SubAgentActivity': return item.kind === 'started' ? [['Agent', { path: item.agent_path }]] : [];
    case 'Extension':
      if (item.kind === 'web.search') return [['WebSearch', { query: item.query }]];
      if (item.kind === 'image_gen.generation') return [['Image', {}]];
      return item.kind === 'clock.sleep' ? [] : [[String(item.kind), {}]];
    default: return [];
  }
}

function asked(id, ts, content) {
  const parts = Array.isArray(content) ? content : [];
  const pictures = parts.map((c) => {
    if (c && c.type === 'local_image' && typeof c.path === 'string') return c.path;
    return c && c.type === 'image' && typeof c.image_url === 'string' && /^data:image\/(png|jpeg|gif|webp);base64,/.test(c.image_url) ? c.image_url : '';
  }).filter(Boolean);
  const text = parts.map((c) => (c && c.type === 'text' && typeof c.text === 'string' ? c.text : '')).join('\n').trim();
  if (!text && !pictures.length) return null;
  const entry = { k: 'q', id, ts, text: text.length > 20000 ? text.slice(0, 20000) + '...' : text };
  if (pictures.length) entry.pictures = pictures;
  return entry;
}

function slimCodex(jsonl) {
  const out = [];
  let reviewing = false;   // a review has just been asked for
  for (const line of String(jsonl || '').split('\n')) {
    if (!line.includes('"event_msg"')) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const event = rec && rec.type === 'event_msg' && rec.payload;
    if (!event) continue;
    const ts = Date.parse(rec.timestamp) || 0;
    if (event.type === 'turn_aborted') { out.push({ k: 'n', id: 'stop-' + event.turn_id, ts, text: event.reason === 'interrupted' ? 'You interrupted Codex' : 'Codex stopped early' }); continue; }
    if (event.type === 'task_complete' && event.error) {
      const why = typeof event.error.message === 'string' ? event.error.message.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
      out.push({ k: 'n', id: 'failed-' + event.turn_id, ts, text: "Codex couldn't answer" + (why ? ': ' + why : '') });
      continue;
    }
    const item = event.type === 'item_completed' && event.item;
    if (!item) continue;
    const id = String(item.id || 'at' + ts + '-' + out.length);
    if (item.type === 'UserMessage' && reviewing) { reviewing = false; continue; }   // Codex's own wording of it
    if (item.type === 'UserMessage') { const q = asked(id, ts, item.content); if (q) out.push(q); continue; }
    if (item.type === 'AgentMessage') {
      const text = (item.content || []).map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('\n').trim();
      if (text) out.push({ k: 'r', id, ts, text });
      continue;
    }
    if (item.type === 'EnteredReviewMode') {
      const t = item.target || {};
      reviewing = true;
      const about = t.type === 'custom' ? t.instructions : t.type === 'uncommittedChanges' ? '' : item.user_facing_hint;
      out.push({ k: 'q', id, ts, text: ('/review ' + (typeof about === 'string' ? about.slice(0, 20000) : '')).trim() });
      continue;
    }
    if (item.type === 'ExitedReviewMode') { reviewing = false; continue; }
    if (item.type === 'ContextCompaction') { out.push({ k: 'n', id, ts, text: 'Earlier conversation compacted' }); continue; }
    stepsOf(item).forEach(([name, input], i) => {
      out.push({ k: 't', id: id + ':' + i, ts, name, target: target(input), bg: false });
      out.push({ k: 'x', id: id + ':' + i, state: ENDED[item.status] || 'done' });
    });
    if (item.kind === 'image_gen.generation' && typeof item.savedPath === 'string') out.push({ k: 'i', id: id + ':picture', ts, path: item.savedPath });
  }
  return out;
}

/**
 * Where a Codex conversation is saved, or null. The id says when it began, and that names the folder.
 * Codex compresses a chat (.zst) once it's a week or so old, and goes back to a plain file if it's resumed.
 */
async function codexTranscriptPath(sessionsDir, threadId) {
  if (typeof threadId !== 'string' || !THREAD.test(threadId)) return null;
  const id = threadId.toLowerCase();
  const began = parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
  for (const day of [0, -1, 1]) { // the clock may have changed zone since
    const d = new Date(began + day * 86400000);
    const dir = path.join(sessionsDir, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    const names = await fs.promises.readdir(dir).catch(() => []);
    const name = names.find((n) => n.endsWith('-' + id + '.jsonl')) || names.find((n) => n.endsWith('-' + id + '.jsonl.zst'));
    if (name) return path.join(dir, name);
  }
  return null;
}

module.exports = { slimCodex, codexTranscriptPath };
