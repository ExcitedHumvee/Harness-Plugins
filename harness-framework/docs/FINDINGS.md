# Findings — everything this harness exists to get right

This is the accumulated knowledge from building isolated test harnesses for
these plugins by hand, several times, each time discovering the same traps. Every
entry below is a failure that actually happened; most of them produced a **green
test that proved nothing**, which is worse than a red one.

The framework in `../lib/` implements each rule. This file says *why*, so the next
person can tell whether a rule still applies or whether DSH has moved on.

---

## 1. Isolation

### 1.1 Never test against the user's install

The user runs DSH on `:3080` from `~/.dsh`. A test that mounts a plugin there can
break their session, and worse: it can *pass* because their profile happens to
have a collaborator plugin installed.

**Rule:** every run gets its own `$DSH_HOME`, its own profile directory, its own
port, and its own process. Nothing outside the run's directory is written.

**How the framework enforces it:** `createInstance` creates
`<artifact>/instances/<label>-<random>-<port>/dsh-home`, writes a fresh profile
there, boots with `DSH_HOME` pointed at it, and deletes the directory on
`dispose()`. A `process.once('exit')` hook kills the child even if the test
crashes.

### 1.2 A fresh profile is not optional

Reusing the user's profile means inheriting their bundles, their model route,
their locale, and their plugin order. Two of those actively change what the test
measures — plugin order decides who wins a keyed slot, and their model route may
not exist on a CI machine.

**Rule:** the profile is *built* per run from a known base (`dsh-base` +
`dsh-web-app`) plus exactly the plugin under test.

### 1.3 The port must be found, not guessed

Hard-coded `:3099` collides the second time two runs overlap, or if the user's
own instance happens to use it. The failure looks like "the page never loaded".

**Rule:** bind port 0, read the assignment, close, then pass that port to DSH.
There is a tiny race between closing and DSH rebinding, and it is irrelevant
compared to a guaranteed collision on a fixed port.

### 1.4 pnpm is a real prerequisite

`dsh plugin` is a pnpm forwarder, and the isolated profile needs the same tool to
link its `link:` dependencies. Without it the profile has bundle rows but no
`node_modules`, and — see 2.1 — that state boots fine while mounting nothing.

**Rule:** check for `pnpm` (or `corepack`) before booting and say
`corepack enable pnpm` if it is missing. Do not fall back to copying files.

### 1.5 The provider key comes from a file, not from the user's profile

Scraping `~/.dsh/.credentials.yaml` couples the test to the user's setup and
leaks their key into every test process.

**Rule:** the harness reads `$DSH_HARNESS_KEY_FILE`, refuses a file that is not
mode `0600`, and — critically — **boots without a model** when no key is
designated. Rounds that need one are skipped with a reason.

---

## 2. Mounting

### 2.1 A bundle row that cannot resolve is skipped *silently*

This is the single worst trap in the whole exercise. The profile's `package.json`
lists a bundle. If that package is not a dependency / not in `node_modules`, the
loader does not error — it skips the row. The server boots, the page loads, the
plugin is simply **not there**, and every assertion runs against a harness without
the thing under test.

It happened twice while building this framework, in two different ways:

- the plugin was passed as an **absolute path**, and `join(repoRoot, absolutePath)`
  produced a nonsense path that never matched;
- the profile's `package.json` was written but its dependencies were never
  installed, so there was nothing to resolve.

Both times the instance booted and reported a URL.

**Rule (two parts):**

1. Resolve the plugin to a real directory with a real `package.json`, and **throw**
   when it does not resolve. Never fall through to "no dependency".
2. After boot, **prove** the bundle is composed, by reading the loader's own tree:

   ```
   dsh --profile web --dump-config   # with the instance's DSH_HOME
   ```

   and asserting the package name appears as a mount row. This catches every
   future variant of the same silent skip.

### 2.2 `link:` the checkout, never copy it

A copy is pinned to the file as it was at boot. The whole workflow is "edit the
plugin, run the harness", so a copy tests yesterday's code.

**Rule:** the profile dependency is `link:<absolute path>`, installed with
`pnpm install`. `link:` needs no registry, no network, and no build step.

### 2.3 Mount the plugin exactly once

Two rows for one plugin id produce:

```
duplicate loader entry id: <id>
```

and the profile does not boot. The same collision with a *renamed* row produces:

```
package <name> resolves from multiple active Loader sources
```

The original cause was an old `file:` row left beside a new bundle row. In a
fresh profile the cause is the caller passing the same plugin twice (as the
plugin *and* in `extra`).

**Rule:** the harness names both failures explicitly, because the raw text does
not say what to do about it.

### 2.4 The profile patch layer must be valid YAML **and** valid JSON

A stray indent made a profile refuse to boot, and the symptom was a GUI that
never loaded — no parse error reached the operator.

**Rule:** emit the patch layer as a **JSON array**. JSON is valid YAML, so the
loader reads it either way, and it cannot be mis-indented.

### 2.5 Booting without a model is a supported state

A model route needs a provider, a key, and a network. A plugin's registration,
layout, popups, and routes need none of those.

**Rule:** the model layer is *optional*. With no key the instance boots and the
browser rounds still run; only rounds that truly need a prompt are skipped.

---

## 3. Driving the page

### 3.1 The composer is hidden while the shell settles

`[data-composer-input]` sits in a seat with `visibility: hidden` during settling.
Playwright's visibility heuristics are wrong in **both** directions here: they
report "not visible" for a usable composer, and they will happily type into a
frozen one.

**Rule:** never use Playwright visibility. Read the shell's own state:

```js
el.closest('[data-composer-seat]')   // must not be visibility:hidden
el.getAttribute('data-phase')        // must be "plain"
```

`waitReady()` in `lib/browser.mjs` does exactly this.

### 3.2 `keyboard.type` cannot produce a newline

A contenteditable draft needs `Shift+Enter` for a line break. A multi-line prompt
typed with a bare `Enter` submits halfway through.

### 3.3 Clicking the composer is unreliable

The overlay anchor intercepts the pointer and the caret lands wherever the click
did. Position with a DOM range instead:

```js
range.selectNodeContents(el); range.collapse(false)
```

### 3.4 The transcript keeps moving after the composer says `plain`

This is the most expensive trap in the browser layer. After a turn ends, the
shell expands the turn that just finished, which grows the conversation by
roughly 90 px. During that window:

- a hover popup closes because the row moved out from under a resting pointer
  (the browser fires a `pointerleave` even though the user never moved);
- `elementFromPoint` and `getBoundingClientRect` read one frame stale;
- a test that passed a moment ago fails, seemingly at random.

**Rule:** `waitStable()` — watch the flow's `scrollHeight`, its element count,
and its height, and require ~1.2 s of no change before measuring. When the suite
forgot this, `verify-updates` went from 11/11 to 9/11 intermittently.

**Corollary for plugins:** a popup that closes on `pointerleave` must re-check
`:hover` on the next frame before hiding, or a layout shift closes it mid-read.
That is a real user-facing bug, fixed in live-terminal 0.2.0.

### 3.5 Scrolling does not re-fire `pointerenter`

Setting `scrollTop` moves the content under the pointer. If the row moves out
from under it, `pointerleave` fires; if it moves *onto* it, nothing fires. So a
test that scrolls and then hovers must move the pointer **away and back**,
otherwise it reads a stale state and calls it a failure.

### 3.6 One browser per run, one context per round

Repeated headless launches once drove a machine to 100% CPU and made Chromium die
mid-run, taking the results with it.

**Rule:** launch once, and give each round (or each page) its own **context**.
Contexts are cheap and isolated; browsers are not.

### 3.7 Both `pageerror` and `console.error` matter

A plugin that throws inside a slot registration is logged by the shell's client
runner as `console.error`, not raised as a `pageerror`. Collect both.

And treat any of them as a **failure**, even when every assertion passed:

> The live-terminal plugin rendered its cards correctly while raising
> `keyed slot "tool.call.toolview" already has an entry for key "bash"` on every
> single page load. A results-only summary called that green.

### 3.8 Page errors belong to the round that produced them

Collect per page/context, and attribute them at the end of that round. A global
error buffer attributes the previous round's error to the next one.

---

## 4. Verifying the observation, not just the outcome

### 4.1 Prefer invariants over fixed values

`popup must open upward` is wrong: it depends on where the row happens to be.
The invariant is `popup fits inside its clip, whichever side it chose`. An
assertion that hard-codes the side fails whenever the transcript height changes,
which is on every run.

### 4.2 A skip is not a pass

When a round cannot run — no key, no browser, unreachable element — the honest
outcome is **skipped, with the reason**, in the summary *and* in `report.json`.
Filling in a fake assertion makes the suite green and the plugin untested.

### 4.3 Assert the mount, then the behaviour

Order matters. If the plugin is not mounted (2.1), every behavioural assertion is
measuring the shell. The mount check is cheap and turns a confusing cascade into
one clear failure.

### 4.4 Test with the shell's own data, not fixtures

A plugin that renders a job list is only proven by a **real** `ctx.jobs` entry,
which means a real prompt and a real command. Synthetic DOM fixtures prove the
component renders, not that it renders the thing the host actually produces.

That is also why a model key is worth having: without it, half these questions
cannot be asked at all.

---

## 5. Reporting

### 5.1 Screenshots are part of the evidence

A failed selector says which element was missing. A screenshot says what the user
would have seen. Every round writes one to `<artifact>/`.

### 5.2 Write machine-readable results

`report.json` carries every check, its outcome, its detail, the environment
(DSH version, browser, whether a key was used), and the page errors. A later
agent or a CI job can read it without scraping the terminal.

### 5.3 Report the environment with every run

"Passes on my machine" is unanswerable without the DSH version, the Node version,
which browser, and whether a model was involved. All four are printed at the top
of a run and written into the JSON.

---

## 6. Things that are *not* worth automating

Recorded so nobody rebuilds them:

- **A stubbed `window.__ModuleLoader__` replay** (as `sound-alerts` and
  `prompt-history` do) proves a bundle's pure logic and is worth keeping for
  fast unit-level checks. It cannot prove the shell mounted anything, a slot
  resolved, or a popup landed inside its clip. It is a complement, not a
  substitute, for this framework.
- **Asserting exact pixel positions.** They encode one machine's font metrics.
  Assert containment (`inside the clip`, `clear of the composer`) instead.
- **Testing the shell itself.** If DSH's own layout changes, that is a DSH
  change; the suite should notice it as a failing invariant, not try to pin it.

---

## 7. Traps found while building *this* framework

Recorded separately because these were discovered by running the framework, not
by running it against a plugin. Each one produced a red suite for a reason that
had nothing to do with the plugin under test.

### 7.1 The profile needs a workspace, or the composer is inert

A brand-new `$DSH_HOME` has no workspace registry. The shell then shows
"Unable to create default workspace", the composer reads
`Choose a workspace to start`, and `data-phase` stays `inert`. Every browser
round fails on a page that has nothing to do with the plugin.

The workspace domain is versioned JSON (`storages/workspace.json`) with a fixed
shape. Two fields are easy to get wrong and neither gives a clear error:

- **`createdAt` / `updatedAt` are required** on each workspace record. Omitting
  them fails domain validation, the registry silently falls back to "no
  workspace", and the symptom is identical to not having seeded one at all.
- **`defaultWorkspaceId` must be omitted** unless the registry minted it. A value
  it did not create is ignored, with the same silent fallback.

Also: the workspace **path's basename is displayed in the UI**. Seeding it with
the run's temp directory stamped the random run id across the session header and
every screenshot. Seed a dedicated `<instance>/workspace` directory instead.

The native folder picker is not available headless
(`directoryPickerController is unavailable`), so the UI path cannot create a
workspace either. Seeding is the only option.

### 7.2 The onboarding dialog blocks the composer

With no usable provider, a fresh profile opens a "Get started — sign in or add an
API key" modal over everything. It is not part of the plugin and must be
dismissed, or every selector times out behind it.

The framework dismisses any dialog/notice on open rather than trying to satisfy
it: a plugin's registration and layout do not need a model.

### 7.3 A fresh instance's sandbox backend is unusable on macOS

The base profile reads the sandbox mode from `DSH_PERMISSION_MODE` (default
`workspace-write`) and its root from `process.cwd()`. In a throwaway directory on
a macOS host there is no usable `sandbox-exec`, so every command the agent runs
dies with:

```
sandbox-exec: sandbox_apply: Operation not permitted
```

The agent then **retries with wider permissions and blocks on an approval
prompt** — which, in a headless run, means the turn never finishes. The suite
reports "no window appeared" and the plugin looks broken.

The harness therefore sets `DSH_PERMISSION_MODE=danger-full-access` for the
instance. This is safe *because* the instance directory is a throwaway: the
granted access cannot reach the user's files. Override with the same variable to
test the sandboxed path deliberately.

### 7.4 `startSession` cannot be done from the UI

Clicking "New Session" on the hero view only focuses the hero composer. It does
not create a session. The reliable way to get session-scoped UI (the dock, the
header utilities) is to **send one prompt** and let the shell create the session
as a side effect.

That costs a model turn, so a plugin whose session UI can only be checked this
way genuinely needs `needs: ['model']`. Reporting that as a **skip** without a
key is correct; reporting it as a pass is not.

### 7.5 `dsh.sessions.current` is written late

Polling it to decide "do we have a session yet" returns false long after the
conversation is visible, because the id is persisted well after the first turn
renders. Poll the transcript (`[data-chat-flow-kind]`) instead.

### 7.6 The composer returns to `plain` *during* a turn

Between the send and the first assistant chunk the composer is briefly `plain`
again. A `waitIdle`-style poll therefore returns while the turn is still starting
— giving a screenshot of a running turn and a suite that concludes the plugin
rendered nothing.

A turn is finished only when **all three** hold: the composer is `plain`, the
transcript has stopped growing, and the shell's in-flight narration
("Deep diving for 3s…") is gone.

### 7.7 The chat card is not always hit-testable

The transcript virtualizes its flow: a card can be painted, visible, and inside
the viewport while its flow item has zero height, so `elementFromPoint` over the
row returns the column instead. Hovering it is then impossible and every popup
probe reports "not reachable".

The docked **window's** title bar uses the same placement code and is never
virtualized, so the suite falls back to it rather than skipping the invariant
entirely. Skips are for missing prerequisites; a silently unverified invariant is
the exact failure this framework exists to prevent.

### 7.8 The model route must export its key under its own variable

Exporting the provider key as a generic `HARNESS_PROVIDER_KEY` made every model
turn fail with

```
llm-pi-ai: no credential for provider route "command-code"
```

*after* the prompt was sent, which reads like a plugin failure. The key must be
exported under exactly the `apiKeyEnv` the route declares.

### 7.9 A named Web route is admitted by the carrier **before** the handler (DSH 0.4)

`live-terminal`'s snapshot route returned `401` for every authenticated poll on
DSH 0.4.0-alpha.3, so the docked window never rendered while every other part
of the plugin demonstrably worked (boot entry present, slots registered, gear
opening its panel). The 401 body gave it away: `dsh web authentication
required` is the *plugin's* refusal text, not the carrier's `unauthorized` —
requests passed the carrier's admission and were refused by the handler's own
re-check.

The handler re-asked the Connection service via `connection.admit(req)`. From
the plugin's inject context that call touches the inject-gated
`connection:authentication` subservice and throws `cannot get property
"connection:authentication" without inject`; the fail-closed catch converted
the throw into a permanent 401, and the client's poll treats any non-200 as
"keep the last snapshot" — which, from a cold start, is no snapshot and no
window, with nothing in the console.

Since 0.4 the carrier authorizes named routes first (`auth: 'required'` by
default, `webserver/authorize` → Connection) and passes the admitted Peer as
the handler's third argument. A route handler must trust that Peer (live,
unaborted) instead of re-admitting with the raw request; the manual `admit`
survives only as a fallback for carriers that dispatch without admitting.
Detecting this class of failure needs the response *body*, not just the
status: the suite's `route` round asserts status only, and both refusals are
401.
