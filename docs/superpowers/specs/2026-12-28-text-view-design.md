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
- Reading and copying only. Nothing in Text can write to the terminal.
- One line per stretch of activity ("Read 2 files, ran 1 command"), expandable. A result is shown
  only when the transcript records one.

## Not in this trial

Codex columns, a message box, sending, presets, pinned conversations, remembering the chosen view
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

- The dev build has no hooks, so it can't confirm a permission prompt, and after `/clear` Text stays
  on the previous conversation. `CLAUDES_DEV_HOOKS=1` covers both, but takes hooks from the
  installed app while it runs.
- Rewound turns still appear, because the transcript keeps them.

## Before merging to master

Independent review of the file reader and the IPC handler (Astra), and Ashley's verdict on the trial.
