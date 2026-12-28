# Text view for Claude columns (experimental)

Approved by Ashley on 28 December 2026 as a local trial. Design and plan in one file, because the
work is one branch built in one session. Background: `Ashley_Payne/reports/claudes-helm-review.md`.

## What it is for

After time away, a long run has filled the terminal and the last reply is hard to find. A
**Text | Terminal** switch in each Claude column shows the conversation as readable text, starting
at the first reply you haven't read, with your question above it.

## Goals

- Off by default behind "Experimental text view" in the toolbar menu (`config.textView`). With it
  off, columns look and work exactly as before, and main refuses the read.
- Text sits over the terminal. The process, its size and anything half typed are untouched.
- Reading and copying only, unless typing is switched on too (below).
- One line per stretch of activity ("Read 2 files, ran 1 command"), expandable. A result is shown
  only when the transcript records one.

## Not in this trial

Presets, pinned conversations, remembering the chosen view
across a restart or pop-out.

## Approaches

1. **Read the transcript and lay it over the live terminal (picked).** Needs no hooks, and
   switching can't disturb the job.
2. **Helm's approach:** stop Claude and resume it in another mode. Interrupts running work.
3. **Clean up the terminal's own output.** Breaks whenever the CLI redraws or changes its look.

## Parts

| File | Responsibility |
|---|---|
| `lib/transcript-tail.js` | Complete lines from the end of a file, before an offset, or after one. Never the whole file: transcripts reach 1 GB |
| `lib/text-view.js` | Transcript lines to slim entries (no tool output), entries to turns, activity wording, unread rules |
| `lib/markdown-lite.js` | Reply text to plain data blocks. Ported from Helm's `markdown.ts` and `links.ts`, plus tables and nested lists |
| `lib/text-view-panel.js` | The DOM. Text nodes only, never HTML from a reply |
| `main.js`, `preload.js` | `textView:read`, gated on the setting, same path checks as the handoff reader |
| `renderer.js` | The switch, the setting, focus, when you left each column |

## Decisions

- The covered terminal is `inert`, so no focus call can put keystrokes into a terminal you can't see.
- Unread means a reply written after you last left the column. A visit under five seconds doesn't
  count as reading it.
- New replies never move the page while you're reading further up. A button offers the jump.
- A step with no result is described as exactly that. Only a permission hook, or a question or plan
  recorded in the transcript, is described as waiting for you.

## Known limits

- With typing on, the words of an unsent message are kept in localStorage until sent or cleared.
- The dev build has no hooks, so it can't confirm a permission prompt. `CLAUDES_DEV_HOOKS=1` covers that, but takes hooks from the
  installed app while it runs.
- Rewound turns still appear, because the transcript keeps them.

## Typing in Text (second round, same day)

Ashley asked for Helm's typing and image support. Its own switch, `config.textViewTyping`, off by
default and only offered while the text view is on.

- **Approach:** paste the message into the live session, as Helm's terminal composer does. Helm's chat
  composer needs Claude restarted in another mode, which would interrupt running work.
- `lib/text-compose.js` holds the rules and `lib/text-composer.js` the box. A message goes only if
  Claude's input box is on screen, the cursor is in it and it is empty. It is pasted, seen to arrive,
  and only then submitted. Any other screen refuses and nothing is written.
- The empty box is recognised by its two rules, its `❯` and the cursor. Helm spotted the greyed-out hint
  by its dim attribute, which Claude Code 2.1.358 doesn't set: it is a colour now. The real screens are in
  `test/fixtures/claude-input-screens.json`. **If a Claude Code update changes the box, Text refuses to
  send.** Capture new screens then.
  Capture with `TERM` and `NO_COLOR` unset too: that is how Windows starts the app, and Claude then draws
  `>` where a terminal that names itself gets `❯`. With `NO_COLOR` set the hint can't be told from typed
  text, so Text refuses.
- Seen on 2.1.358: text pasted while a permission prompt is open goes into an input box Claude opens
  under it, and Enter there queues the message. It didn't answer the prompt.
- Messages starting with `/` or `!` are refused. Enter on a partial command runs whichever command is
  highlighted, and `!` runs in the shell.
- Files go as `@"path"`. A pasted picture is saved to `~/.claudes/text-view-images` first, checked by its
  bytes and named by the app, and removed after 30 days. Other files are used where they are.
- Approving a permission and answering Claude's questions stay in Terminal.

Not yet: `@` file suggestions, a `/` command list, recalling sent messages.

### After Astra's review (20261228-1104-4a4dab, 19 findings)

- Enter is pressed only when the box holds this exact message, or Claude's `[Pasted text #1 +3 lines]` for one
  as long. Only an empty box counts as sent; anything else says it couldn't be confirmed and keeps the draft.
- Before every look, output already received is drawn first (the batcher and xterm's queue).
- One send per draft. It stops, without Enter, if the chat, the connection, the switch or the view changes.
- A draft belongs to its conversation, not to the column or the open box.
- Messages over 200,000 bytes are refused: pty-server drops a write over 256 KB without saying so.
- The two settings are written only by `textView:set`, so a pop-out with an old copy can't turn typing on.
- Transcripts and the picture folder are checked by where they really are, so a link can't lead outside.

## Pictures (third round, same day)

- Pictures you send show under your question, and pictures a reply names show under the paragraph naming
  them. Click for full size. `lib/picture-refs.js` finds them; `textView:picture` reads them.
- Only PNG, JPEG, GIF and WebP, by their bytes, up to 20 MB, on this computer. **Never a network path:**
  looking at one makes Windows sign in to whoever's computer it names.
- They're read as they are now, so an old message shows a changed file's new picture. A missing file says so
  under a question and shows nothing in a reply. A picture the reply doesn't name isn't shown.

## Codex and following the newest words (fourth round, same day)

- Codex columns have the switch too, for reading. Typing came later (see the end).
- `lib/codex-transcript.js` turns a Codex rollout file into the same entries Claude's reader makes, so there is one panel.
  Command output and file contents are dropped before anything reaches the window. Codex compresses chats after about ten
  days; those are unpacked in memory (512 MB at most).
- A column that never learned its Codex thread says it isn't connected. The usual cause is a trust question at the start.
- Text stays at the newest words, whether or not the column has focus, until you scroll up. Then it stays put and offers
  "New reply". If replies arrived while you were away, "New since you left" goes to the first of them.

### After Astra's second review (20261228-1134-545c04, 26 findings, BLOCKED)

- The box has to hold the same characters in the same order, emoji included, before Enter. "[Pasted text]" counts only for a long message.
- A draft belongs to its column until you choose another chat for it. Restarting, switching chat, or closing Text stops a send
  before Enter; closing Text after Enter doesn't.
- The screen is read only when no output is waiting, and a box caught half drawn is looked at again for about a third of a second.
- The two switches live in `lib/text-settings.js`. An older copy of the settings can't bring one back.
- Pictures are held only near where you're reading, and a chat replaced by another starts clean.
- Not changed: skipping an over-long record can start the next read mid-character. The leftover is never valid JSON, so it is ignored.
- Two columns on one chat each keep their own draft; after a restart the last one typed is the one kept.

### After Astra's third review (20261228-1208-1ad90f, 25 findings, BLOCKED)

- A send belongs to the program running in the column. Restarting, failing over to another endpoint or picking another chat
  ends it, none can start until the next program has been asked for, and only the last of several waiting restarts goes ahead.
- Anything else typed into the column during a send stops it before Enter: a snippet, a broadcast, a voice reply.
- The box is compared space for space. A new row has to be a line break, a wrap at a space, or a word too long to fit.
  Unseen spaces count as text. A message ending in a space needs that space there, or Enter would pick from a file list.
- Drafts belong to their column as well as their chat. They follow a chat that gets its id late, a pop-out and docking, and
  a chat that never sent anything and so starts afresh after a restart.
- A column arriving in another window says which chat it is on; its old arguments no longer decide.
- Arabic and Hebrew are refused: Claude draws them right to left, so the box can't be matched. Nothing is sent.

Astra declined the hostile-content half, so Claude tested that alone. Long odd lines could freeze the window (fixed, with a
timed test). A picture path that is a link to another computer is refused without following it, as are odd Windows path
forms. Link text that names one site and goes to another shows the real one. A picture that would unpack to gigabytes is
refused by the browser.

Found on the way, in the released app and not part of this work: findings 12, 22, 23, 24 and 25 (failover drops the
profile; settings saves that can undo each other). Not fixed here.

These fixes have not had an independent review.

## Before merging to master

Independent review of the file reader, the two IPC handlers and the sending rules (Astra), and Ashley's verdict on the trial.

## Typing in Codex columns (fifth round, same day)

- Nothing is typed into Codex's terminal. Claudes already runs Codex's own server for these columns, and its `turn/start` takes a
  message for one conversation by id, so the message can't land in another chat, and half-typed text in Terminal doesn't matter.
- The message names only the chat and the words. Model, effort and permissions are whatever the chat has, including a change just
  made in Terminal. Sent while Codex is working, it joins that work.
- Pictures go as pictures; other files are named, in quotes, ahead of the words. `/` and `!` still need Terminal.
- It refuses while Codex is waiting for an answer. Only an error from Codex counts as "not sent"; no answer is "check Terminal".
- A column that isn't connected to its chat (direct fallback, or a trust question at the start) can't send, and says so.

## While it works

- A "Thinking" line sits under the last message from the moment you send until the answer is done, with the time so far and, for Claude,
  the step it's on. Codex only records a step once it's finished, so its line says "Thinking" throughout.
- Codex's server says when it's working. For Claude it's the status line on its own screen (`isWorking`): the column's activity light is
  guessed from output and stays on about four seconds too long.
- It isn't shown while an answer is needed in Terminal. Opening Text part way through shows it without a time.

## The / list (Claude columns)

- Typing `/` lists Claude's own commands, skills and plugin commands for that folder and subscription. `lib/claude-commands.js` starts
  Claude in the background, says hello and reads the list from its answer. No message is sent, and hooks and tool servers stay off. Kept two minutes.
- Asked that way, Claude skips its trust question, and a folder's settings can name a program to run. So a folder Claude hasn't recorded as
  trusted has none of its own settings or commands read; yours still show.
- Offered: everything Claude lists, plus the ones it leaves out because they only work in its terminal (`TERMINAL_ONLY`, kept by hand).
- Commands that need Claude's own menu are under "Opens Terminal". Sending one runs it and switches the column to Terminal.
- `/resume` lists the folder's recent chats by title and swaps the column to the one picked, the way the header's own chat picker does. Chats
  open in another column aren't offered. It restarts Claude, so it's refused while Claude is working.
- `/clear` gives Claude a new chat file. Text finds it by its `derived-from` record, which names the chat it was cleared from.
- The name is pasted first and the rest after it. As one paste, a long command becomes "[Pasted text]" and reaches Claude as plain words.
- Enter is pressed only if Claude's box has the whole name, nothing but its own grey hint after it, and no list of its own open. A
  partial name with that list open would run whatever is highlighted.
- A name that wouldn't fit on one row of the column is refused before anything is typed.
- A project's own commands come first, under "This project". The rest are under "Everywhere". Once you're typing, the closest name comes first instead,
  with a label if it's the project's or opens Terminal.

## The / list (Codex columns)

- The list comes from Codex's own server: the folder's skills, plus `/compact`, `/review` and `/model`.
- `/resume` and `/new` (or `/clear`) restart the column on that chat. The rest open Terminal, from a list kept by hand (`TERMINAL_ONLY`).
- Codex's terminal is only sent Enter once its own list shows that command and its box holds nothing else.
- Changing chat restarts the program, so it's refused while there's work under way, a question waiting or words typed there, and
  checked again once the new chat is ready. If that chat can't be opened, nothing changes.
- Codex says when a chat starts, but not in which terminal. So Text watches what's typed in Codex's terminal, and after anything that could
  change its chat (`/new`, `/resume`, `/fork`, the left arrow for its agents) it sends nothing until you pick a chat with `/resume`.
  Commands known to stay put are in `STAYS`; one that's missing only costs you that extra step.
- A new column's chat is never a fork, a helper's chat or the hidden one Codex uses to write titles.
- A skill goes as `$name` with the skill attached, which is how Codex's terminal sends one.
- `/compact` and `/review` are refused while Codex is working: the server would stop that work to start them.
- `/review` with nothing after it reviews uncommitted changes. Words after it say what to review.
- `/model` lists the models, then how hard each can think. The server takes a model only along with a message, so the choice waits
  above the box and goes with the next one. Codex keeps it after that, and its terminal shows the same model.
