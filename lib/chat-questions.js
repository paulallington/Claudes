// The question a chat is asking with Claude's own question box, for other programs on this PC (someone's in-tray, say), and the
// answer they send back. main.js hears each question from the PreToolUse hook and keeps ~/.claudes/questions.json. An answer comes as
// "Claudes.exe --answer=<id>", with ~/.claudes/requests/<id>.json as { chat, question, answers }. It's given by pressing the same keys
// a person would, and only while that very question is on the chat's screen. A permission prompt is never one of these.

const PLAIN_ID = /^[A-Za-z0-9][\w-]{0,100}$/;
const LONGEST_ASKED_MS = 24 * 60 * 60 * 1000; // one that never said it was over
const LONGEST_WORDS = 1000;
const text = (s, most) => typeof s === 'string' ? s.replace(/\r/g, '').trim().slice(0, most) : '';

/**
 * @param {any} event what a hook sent
 * @returns {{ chat: string, id: string, questions: any[] } | null} null when it isn't a chat's own question, or isn't one we can show whole
 */
function questionFrom(event) {
  if (!event || event.hook_event_name !== 'PreToolUse' || event.tool_name !== 'AskUserQuestion' || event.agent_id) return null;
  if (!PLAIN_ID.test(event.session_id || '') || !PLAIN_ID.test(event.tool_use_id || '')) return null;
  const asked = event.tool_input && event.tool_input.questions;
  if (!Array.isArray(asked) || !asked.length || asked.length > 8) return null;
  const questions = asked.map((q) => ({
    question: text(q && q.question, 2000),
    header: text(q && q.header, 60),
    multiple: !!(q && q.multiSelect),
    options: (q && Array.isArray(q.options) ? q.options : []).map((o) => ({ label: text(o && o.label, 300), description: text(o && o.description, 1000) })),
  }));
  // One key picks each option, so nine is as many as there can be with "Type something else" after them.
  if (questions.some((q) => !q.question || !q.options.length || q.options.length > 8 || q.options.some((o) => !o.label))) return null;
  return { chat: event.session_id, id: event.tool_use_id, questions };
}

/** Whether that chat has moved on, so whatever it was asking has been answered. A notification comes while it's still asking. */
function movedOn(event) {
  return !!event && !event.agent_id && PLAIN_ID.test(event.session_id || '')
    && ['PreToolUse', 'UserPromptSubmit', 'Stop', 'SessionStart', 'SessionEnd'].includes(event.hook_event_name);
}

/**
 * @param {any} store what's kept now
 * @param {any} event what a hook sent
 * @param {number} now in ms
 * @returns {{ version: 1, chats: Record<string, any> } | null} what to write, or null to leave the file alone
 */
function nextQuestions(store, event, now) {
  if (!movedOn(event)) return null;
  const old = store && store.chats || {}, asked = questionFrom(event);
  if (!asked && !Object.hasOwn(old, event.session_id)) return null;
  const chats = Object.fromEntries(Object.entries(old).filter(([k, q]) => k !== event.session_id && now - q.at < LONGEST_ASKED_MS));
  if (asked) chats[asked.chat] = { id: asked.id, at: now, questions: asked.questions };
  return { version: 1, chats };
}

/** The same store without that chat's, or null if it isn't in it. A chat that's been killed can't say it's over. */
function withoutChat(store, chat) {
  if (!store || typeof chat !== 'string' || !Object.hasOwn(store.chats, chat)) return null;
  return { version: 1, chats: Object.fromEntries(Object.entries(store.chats).filter(([k]) => k !== chat)) };
}

/** @param {string[]|null|undefined} argv */
function parseAnswer(argv) {
  const prefix = '--answer=', arg = (argv || []).find((a) => typeof a === 'string' && a.startsWith(prefix));
  const id = arg ? arg.slice(prefix.length) : '';
  return /^[a-f0-9-]{36}$/.test(id) ? id : null;
}

/**
 * The keys that give those answers, one lot for each question, or null if they don't fit it.
 * @param {any[]} questions
 * @param {any} answers one for each question: { picks: number[], words: string }. Words are only for a question with one answer
 * @returns {string[][] | null}
 */
function keysFor(questions, answers) {
  if (!Array.isArray(answers) || answers.length !== questions.length) return null;
  const all = [];
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i], a = answers[i] || {}, picks = a.picks || [];
    if (!Array.isArray(picks) || picks.some((n) => !Number.isInteger(n) || n < 0 || n >= q.options.length) || new Set(picks).size !== picks.length) return null;
    // Nothing that could be another key: no line breaks, and nothing that can't be seen.
    const words = String(a.words || '').replace(/\s+/g, ' ').replace(/[\p{C}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu, '').trim();
    if (words.length > LONGEST_WORDS || (words ? q.multiple || picks.length : !picks.length || !q.multiple && picks.length > 1)) return null;
    if (words) all.push([String(q.options.length + 1), words, '\r']);
    // Several ticks go by what's ticked already (stillToTick), and Right is then the only key that's always pressed.
    else all.push(q.multiple ? ['\x1b[C'] : [String(picks[0] + 1)]);
  }
  // One question with one answer is given as soon as it's picked. Anything more ends on a page that asks to confirm.
  if (questions.length > 1 || questions[0].multiple) all.push(['\r']);
  return all;
}

const tight = (s) => s.replace(/[\s│┃]+/g, '');
/** The lines on the terminal's screen now, wherever it has been scrolled to. */
function linesOf(terminal) {
  const buf = terminal && terminal.buffer && terminal.buffer.active, all = [];
  for (let i = 0; buf && i < terminal.rows; i++) {
    const line = buf.getLine(buf.baseY + i);
    if (line) all.push(line.translateToString(true));
  }
  return all;
}
/** All of it with the gaps taken out, as a narrow column wraps anywhere. */
const onScreen = (terminal) => tight(linesOf(terminal).join(''));

/**
 * Which of its options are ticked, and the last line of the list, for an answer of its own, or null if that question isn't what's on the screen.
 * Every option starts a line, all as far in as each other. Whatever a description says is further in, so it's never taken for one.
 */
function asOnScreen(terminal, question) {
  let screen = '';
  const starts = [];
  const rows = linesOf(terminal);
  // In a box drawn with plain lines, only the outer two are the box. Any other was typed, and without a box they all were.
  const boxed = rows.some((row) => /^\s*\|[\s❯]*1\.\s.*\|\s*$/.test(row));
  for (const row of rows) {
    const line = boxed ? row.replace(/^(\s*)\|(.*)\|\s*$/, '$1 $2') : row;
    const number = /^([\s│┃|❯]*)\d\.\s/.exec(line);
    if (number) starts.push({ at: screen.length, in: number[1].length });
    screen += tight(line);
  }
  const asked = tight(question.question), from = screen.lastIndexOf(asked) + asked.length;
  if (from < asked.length || !screen.includes('esctocancel', from)) return null;
  const after = starts.filter((l) => l.at >= from), list = after.filter((l) => l.in === after[0].in).map((l) => screen.slice(l.at).replace(/^❯/, ''));
  const ticks = [];
  for (let n = 0; n < question.options.length; n++) {
    const is = (box) => !!list[n] && list[n].startsWith(n + 1 + box + tight(question.options[n].label));
    if (!is('.') && !is('.[]') && !is('.[✔]')) return null;
    ticks.push(is('.[✔]'));
  }
  return { ticks, own: list[question.options.length] || '' };
}

/** Whether that question is what's on the chat's screen now. */
function isAsking(terminal, question) { return !!asOnScreen(terminal, question); }

/** Whether it is, with those words, and only those, typed as its answer. */
function isTyped(terminal, question, words) {
  const now = asOnScreen(terminal, question), mine = question.options.length + 1 + '.' + tight(words);
  // What comes after them is only the line that says which keys do what, once.
  return !!now && now.own.startsWith(mine) && /^entertosubmit·(?!.*entertosubmit).*esctocancel/.test(now.own.slice(mine.length));
}

/**
 * Which of its options still have to be pressed for only those to be ticked: somebody may have started on it. Null if it isn't on the
 * screen, or has words of its own ticked as well.
 * @returns {number[] | null}
 */
function stillToTick(terminal, question, picks) {
  const now = asOnScreen(terminal, question);
  if (!now || now.own.startsWith(question.options.length + 1 + '.[✔]')) return null;
  return now.ticks.flatMap((on, n) => on === picks.includes(n) ? [] : [n]);
}

/** The page after several questions, or one with several answers, that asks to confirm them. Enter does, on either. */
function isConfirming(terminal) {
  return /❯(?:1\.Submitanswers.*|Submit.*entertoconfirm.*)esctocancel/.test(onScreen(terminal));
}

const ChatQuestions = { questionFrom, nextQuestions, withoutChat, parseAnswer, keysFor, isAsking, isTyped, stillToTick, isConfirming };
if (typeof module !== 'undefined' && module.exports) module.exports = ChatQuestions;
if (typeof window !== 'undefined') window.ChatQuestions = ChatQuestions;
