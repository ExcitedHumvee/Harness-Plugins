# Live Terminal

A terminal window docked above the message composer. Every time the agent runs
a command through its shell tool, the window opens with:

- **the command** on a one-line bar, with `$` as the prompt;
- **a live stream of its stdout/stderr**, updating as the command produces it;
- **a stopwatch** counting how long that command has been running, which freezes
  at the final duration when it exits;
- a status dot — pulsing while running, then green for success, amber for a
  cancelled command, red for a failure — plus the exit code.

It is a **bundle with both halves**: a Host half that reads the harness's own
job registry, and a browser half that renders the window.

![The live terminal mid-command, with every component labelled](docs/images/fig-01-overview.png)

*Mid-command. The window streams at the bottom, its run card sits in the
transcript, and the gear in the session header is always there.*

## Components

Every screenshot below was taken in a throwaway harness instance and annotated
from the live DOM, so the boxes describe the pixels they sit on.

### The docked window

![Anatomy of the docked window](docs/images/fig-02-window.png)

One bar, four controls, one body. The bar carries the status dot, the command,
the status word and the stopwatch; the body is the streamed output. The
stopwatch is the **only** clock for that command.

### A run card in the transcript

![Anatomy of a run card](docs/images/fig-03-card.png)

Each `bash` call also renders where it happened in the conversation, with the
same bar chrome. Cards are the durable record: they keep their command and
output after the run settles, and they carry no clock of their own.

### Reading a command that does not fit

![The full-command popup](docs/images/fig-05-popup.png)

Hover or keyboard-focus the command row. The popup opens on whichever side has
room — above or below — stays inside the transcript's scroll box and the
viewport, and its text is selectable.

### Settings

![The settings panel](docs/images/fig-04-panel.png)

One always-reachable panel, opened from the gear. It is the escape hatch: a
window dismissed with `×` is restored here, without a reload.

### Running, then finished

![While the command runs](docs/images/fig-06-running.png)

![Once it settles](docs/images/fig-07-finished.png)

While a command runs the dot pulses, the status reads *Running* and the
stopwatch counts up. When it exits the dot turns green, the status reads
*Finished*, the clock freezes, and the card appears in the transcript. While it
is still running the shell shows its own step row instead — the card is the
settled record.

### A conversation with several runs

![Several finished runs](docs/images/fig-08-history.png)

Every finished command keeps its own card in the turn that ran it, while the
docked window always shows the newest one. The session rail on the left lists
workspaces and sessions; its toggle collapses it.

### Where it sits in the chat

![Conversation anatomy](docs/images/fig-09-conversation.png)

The plugin does not take over the conversation: your prompt, the shell's step
rows and reasoning summaries, this plugin's cards, and the composer all keep
their normal places. The docked window is the only thing added at the bottom.

## How it works

The harness already registers every terminal command it runs as a job in
`ctx.jobs`, carrying the owning session, the command text, the start time, the
status, and a bounded output ring that can be read incrementally. The Host half
subscribes to that registry, folds each command's ring into one record per
session, and serves the records over a read-only route:

```
GET /dsh-live-terminal?sessionId=session-<uuid>
  →   { sessionId, active, recent, serverTime }
```

The route is registered with the Web carrier's authenticated policy
(`auth: 'required'`), so the carrier itself refuses unauthenticated callers
before the handler runs and passes the admitted Peer to it — the same trust
question (trusted authority, live and unexpired browser cookie) the app's own
routes ask. The handler additionally accepts a manual Connection `admit` as a
fallback for carriers that dispatch without admitting first, and refuses with
`401` rather than serving command text unauthenticated when neither admits.
A `sessionId` that is not `session-<uuid>` is answered `400`.

The browser half polls that route — fast (≈350 ms) while a command runs, slowly
(≈1.2 s) when idle — and renders the newest command. Because the stopwatch is
computed from the Host's `startedAt` on every tick (corrected by the snapshot's
`serverTime`), it stays accurate across a throttled background tab, a reload, or
a browser whose clock differs from the Host's.

Nothing is written to the session log, no credential is read, and no new session
event type is introduced. The plugin only displays state the harness already
keeps.

## Using it

- **Hover or focus the command** in either the window or a chat card to read it
  in full. The popup opens on whichever side has room, so it stays inside the
  transcript's scroll box and the viewport, and its text is selectable.
- **Collapse** (`▾`) hides the output but keeps the command, status, and clock.
- **Hide when idle** (`○`/`◉`) hides the whole window once nothing is running;
  the next command brings it back.
- **Copy** (`⧉`) copies the retained output.
- **×** dismisses the window; the *Show last command* pill brings it back.

Each run also appears as its own card in the chat transcript. While a command
runs, the docked window is the running view and owns the stopwatch — the card
deliberately shows no clock of its own, so one command never counts twice.

The gear's **Terminal cards in the chat** switch controls those cards.

Cards are the shell's own `bash` tool row, and the shell's default transcript view
(`detailed`) collapses every finished turn's tool rows into a zero-height
container — the card is in the DOM with a measured rectangle and is never
painted. So "cards on" looked broken while nothing appeared. While the cards are
enabled the plugin therefore holds the transcript in its expanded view; turn the
cards off and the folding comes back.

Two earlier builds had real defects here, both pinned by the `cards` round of the
suite: declaring a hook below the `chatCards` early return (React error #300, the
slot crashed and the cards never returned), and reading the transcript setting
once before the host form registered, so enabling cards silently did nothing.

Collapse and idle-visibility choices persist in this browser's local storage.

Up to 6 commands are retained per session, and 120,000 characters of output per
command (older output is dropped from the front and marked as truncated).

## Install

From this repository:

```sh
dsh plugin --profile web add "github:ExcitedHumvee/Harness-Plugins#path:/live-terminal"
```

Restart DSH afterwards — a bundle contributes a configuration layer composed at
boot, so `patchReload: live` does not cover it. For a local checkout, run
`node install.mjs` from the repository root instead.

## Files

| File | Role |
|---|---|
| `index.js` | Host half: job subscription, per-session records, snapshot route |
| `client.js` | Browser half: the docked window, polling, and stopwatch |
| `cordis.patch.yml` | The bundle layer that mounts the Host row |
| `locale/en.json`, `locale/zh.json` | Plugin Manager title and description |
| `icon.svg` | Original artwork for the plugin row |

## Limitations

- The window shows **shell commands run through the harness's shell tools**
  (`bash`, `pwsh`, `terminal`). Commands you type into a separate interactive
  terminal panel are not shell-tool calls and do not appear.
- Output is a best-effort live view: the job ring is pumped at a bounded cadence,
  so bytes two streams produced in the same window may appear in drain order.
- A command that produces output faster than the ring retains shows its tail,
  with a truncation marker.
