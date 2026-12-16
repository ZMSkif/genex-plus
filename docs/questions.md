# Questions

**Questions** is a room of the sidebar, under Plugins, where the agents of every game leave what
only the person can decide. A question names the task it is about, and that task waits for the
answer; all other work goes on.

## What the person sees

- **The row.** Questions in the sidebar, with the number that waits. A new question is also a row
  of the bell, and a system notification while the app is not in front; opening it shows that
  question. Only its answer settles it, never a reply in the chat.
- **The list.** Under **Waiting for you** the questions of all games, the one waiting longest
  first; under **Answered** the closed ones, up to 200. A game taken off the sidebar takes its
  questions along, and brings them back.
- **One question.** Its game, who asked (the main agent, or the worker by its name), when, **Open
  chat**, the question, and the task that waits.
- **The answer.** Options to pick, one or several as the question says, each with a picture,
  video or sound if the agent gave one; the person's own words, alone or beside the options; and
  marked areas. Pressing a picked option lets it go. **Send answer** sends all of it. **Decide for
  me** leaves the choice to the agent: words and marks go along, a pick does not. What was picked, written and marked is kept until it is
  sent, across a restart too.
- **Pictures and video.** A press opens one over the whole window, as large as it goes; the corner
  button gives it the whole screen. ← and → step through the question's pictures and videos.
  **Compare** puts up to four side by side, and the names in the bar choose which. Sounds play on
  the page.
- **Mark an area.** With it on, a drag over a picture or a video draws an area, and a small field
  asks what about it. A video stops where the drag starts and the mark keeps that moment. Marks
  are numbered, listed above the answer, open where they are, and can be removed.
  Escape drops the comment, then puts the tool down, then closes the viewer.

The answer goes to the chat that asked as the person's own message: the options by name, the
words, and each mark as the file, the moment and the area in percent. When it cannot be sent (the
agents are down, the chat is gone) the page says so, and the agent gets it with its next turn.

## What waits, and how

The host keeps the questions and does two things itself:

- It **starts no worker** on a task an open question holds. A start whose title or task names the
  held task (a shared number such as `#42`, a shared code such as `MENU-7`, or the question's own
  words for the task) is refused, and the refusal tells the agent to go on with other tasks.
- **Every turn** of the game's chat and of a Loop's lead starts with the list of what waits and
  what it holds, so a new, compacted or other engine's session knows too.

The rest is the agent's instruction: not to do the held work itself, not to guess the answer, and
to go on with everything else. The host cannot see which task a running agent's edit belongs to,
so it stops none, a worker already on the task when the question is asked included. A task the question names loosely ("the menu") is held only where a start uses the same
words; the tools ask the agent for its number and code for that reason.

## The agents' tools

Handed to a game's chat, a Loop's lead and its workers, on Claude Code and Codex alike, never to a
session that only reads:

- `question_ask`: `title` and `task`, with `question`, `options` (a line each: label |
  description | file), `multiple` and `media` (a line each: file | label). The same question asked
  again is the one that waits. At most 30 wait in a game.
- `question_list`: what still waits in this game.
- `question_withdraw`: takes back one that needs no answer any more.

A file must be a real one of the session's folder or the game's: png, jpg, webp, gif (40 MB), mp4,
webm (500 MB), mp3, ogg, wav (100 MB). It is copied as the question is asked, so it still shows once
a worker's folder is gone, and nobody can change what the person is asked about.

## Where it lives

- `<profile>/questions/questions.json`, and each question's files under `questions/media/<id>/`.
- Contract: [`shared/questions.ts`](../src/shared/questions.ts) (question, answer, what is held),
  [`shared/questions-tell.ts`](../src/shared/questions-tell.ts) (the answer as a message),
  [`shared/task-names.ts`](../src/shared/task-names.ts) (the names a text calls a task by).
- Host: [`main/core/questions.ts`](../src/main/core/questions.ts) (`core.questions`),
  `question-tools.ts`, `question-tools-prompts.ts` and `question-media.ts` beside it;
  [`main/ipc/questions.ts`](../src/main/ipc/questions.ts) (`studio:questions`,
  `studio:question.answer`, and the `genex-question:` scheme, which serves a kept question's own
  files and nothing else, in parts so a video seeks: `main/file-range.ts`).
- Window: [`renderer/panels/questions/`](../src/renderer/panels/questions/),
  `renderer/state/questions.ts`.
- Controls: `[data-question-row="<id>"]`, `[data-question-option="<n>"]` (`aria-pressed`),
  `[data-question-own]`, `[data-question-send]`, `[data-question-decide]`, `[data-question-chat]`,
  `[data-question-open="<media>"]`, `[data-question-compare-open]`; in the viewer
  `[data-question-mark]`, `[data-question-draw="<media>"]`, `[data-question-mark-text]`,
  `[data-question-mark-add]`, `[data-question-chip="<media>"]`, `[data-question-compare]`,
  `[data-question-full]`.
- Records `question_asked` and `question_closed` in the chat that asked; `questions.changed` tells
  the window.
- Tests: `tests/conformance/questions.test.ts`, `questions-state.test.ts`. The `questions` fixture
  shows one of each kind.
