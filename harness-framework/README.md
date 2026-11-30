# harness-framework — test a plugin in its own harness

Every plugin in this repository gets tested by **booting a throwaway DeepSeek
Harness instance, mounting only that plugin, and driving it for real** — its own
`$DSH_HOME`, its own profile, its own port, its own process. The user's install is
never opened, never written, and never on the network path.

```sh
node harness-framework/run.mjs --doctor          # can this machine test?
node harness-framework/run.mjs live-terminal     # run one plugin
node harness-framework/run.mjs --all             # every plugin with a suite
```

Exit codes: `0` everything passed (skips allowed), `1` a check failed, `2` the
harness itself could not run.

---

## Why this exists

A plugin can look installed and working while being completely absent. Two of the
failures that motivated this framework were **silent**:

- A bundle row that cannot be resolved is skipped by the loader without an error.
  The server boots, the page loads, the plugin is not there, and every assertion
  runs against the shell. Green, and meaningless.
- A keyed-slot registration at the wrong priority is refused at boot. The plugin's
  cards still rendered in most sessions, so a results-only summary called it
  healthy while the page raised an error on every single load.

Both are caught here, because the framework **proves the mount before it measures
anything**, and treats a page error as a failure even when every assertion passes.

The accumulated detail — every trap, what it looked like, and the rule that
prevents it — is in [`docs/FINDINGS.md`](./docs/FINDINGS.md). Read it before
changing anything in `lib/`; most of it is there because the obvious version is
wrong.

---

## What a run does

For each round, a fresh instance is created and destroyed:

```
<plugin>/.harness-runs/<stamp>/
  report.json            machine-readable results
  <round>-<name>.png     screenshots
  instances/<round>-….…/ throwaway $DSH_HOME, deleted on dispose
    server.log
```

1. **Resolve the machine** — DSH CLI, Node, Chromium, Playwright, provider key.
2. **Build a profile from scratch** — `dsh-base` + `dsh-web-app` + the plugin, all
   as `link:` into this checkout, then `pnpm install` so the rows resolve.
3. **Seed what the shell needs before it will accept a turn** — a workspace
   registry, a model route when a key was designated.
4. **Boot and prove the mount** — read the loader's own composed tree
   (`--dump-config`) and assert the plugin is in it.
5. **Run the round** in a real Chromium context.
6. **Report** — pass / fail / skip, page errors, screenshots, JSON.
7. **Tear down** — kill the process, delete the instance directory.

---

## Writing a suite

Add `harness/suite.mjs` to your plugin:

```js
export default {
  name: 'my-plugin',
  rounds: [
    {
      name: 'mount',
      needs: ['browser', 'model'],        // skipped with a reason when unsatisfied
      async run({ reporter, openPage, waitStable, startSession, screenshot }) {
        const session = await openPage();
        await startSession(session.page);   // session-scoped UI only exists after a turn
        await waitStable(session.page);

        reporter.check('the header control is present',
          (await session.page.locator('.my-plugin-gear').count()) >= 1);

        reporter.addPageErrors(session.errors);   // a page error fails the round
        await screenshot(session.page, 'mount');
        await session.close();
      },
    },
  ],
};
```

### What `run` receives

| Member | Purpose |
|---|---|
| `reporter` | `check(label, ok, detail)`, `skip(label, reason)`, `note(line)`, `addPageErrors(list)` |
| `instance` | the booted instance: `origin`, `url`, `token`, `home` |
| `openPage(options?)` | fresh browser context on this instance → `{ page, errors, close }` |
| `startSession(page)` | create a conversation (costs one model turn) |
| `waitStable(page, ms?)` | wait until the transcript stops moving — **use before measuring** |
| `screenshot(page, name)` | save into the run's artifact directory |
| `request` (via `fetch`) | plain HTTP against `instance.origin` for route contracts |

### `needs`

- `'browser'` — Chromium *and* Playwright are available.
- `'model'` — a provider key was designated.

A round whose `needs` cannot be met is reported **skipped with the reason**, in the
console and in `report.json`. It is never counted as passing.

### Rules that keep a suite honest

- **Assert the mount first.** If the plugin is not composed, every later check is
  measuring the shell.
- **Assert invariants, not values.** "The popup fits inside its clip" survives a
  layout change; "the popup opens upward" does not.
- **Wait for stability before measuring.** The shell keeps expanding the turn it
  just finished for ~90 px after the composer returns to `plain`.
- **Skip honestly.** If the thing cannot be tested on this machine, say so.
- **Report page errors.** They are failures.

---

## Environment

Nothing is hard-coded to a machine. Resolution order, and the failure when nothing
matches:

| Variable | Meaning | Default |
|---|---|---|
| `DSH_HARNESS_DSH_BIN` | directory holding `lib/bin.js` | discover via `which dsh` |
| `DSH_HARNESS_KEY_FILE` | `0600` file holding the provider key | none → model rounds skip |
| `DSH_HARNESS_PLAYWRIGHT_ROOT` | directory whose `node_modules` has `playwright-core` | repo, cwd, framework |
| `CHROME_PATH` | Chromium executable | Playwright's browser cache |
| `DSH_PERMISSION_MODE` | sandbox mode for the instance | `danger-full-access` (throwaway dir) |

`--doctor` reports all of these and what each plugin's suite would be able to run
on this machine.

### One-time setup

```sh
# Playwright (the framework does not vendor it: ~100 MB and a pinned browser)
cd harness-framework && npm install --save-dev playwright-core

# the provider key, outside git
mkdir -p .harness && printf %s "$YOUR_KEY" > .harness/key && chmod 600 .harness/key
export DSH_HARNESS_KEY_FILE="$PWD/.harness/key"
```

---

## Files

| File | Role |
|---|---|
| `run.mjs` | CLI: `--doctor`, plugin targets, `--only`, `--all`, `--headful`, `--keep` |
| `lib/env.mjs` | find DSH / Chromium / Playwright / key; report them with every run |
| `lib/instance.mjs` | build a profile, seed a workspace, install links, boot, prove the mount, dispose |
| `lib/browser.mjs` | one browser per run; open a page, dismiss overlays, send a prompt, wait for a real settle |
| `lib/suite.mjs` | load a plugin's `harness/suite.mjs`, run its rounds in fresh instances |
| `lib/report.mjs` | record pass/fail/skip, collect page errors, write `report.json` |
| `docs/FINDINGS.md` | every trap this framework encodes, and why |
| `docs/ADDING-A-PLUGIN.md` | step-by-step for a new plugin |

---

## Relationship to `verify.mjs`

They answer different questions and both should pass:

- **`verify.mjs`** — static and fast: do the scripts parse, does every package
  satisfy the bundle contract, is the plugin installed in the user's profile.
  Runs on a fresh clone with no DSH, no browser, no key.
- **`harness-framework`** — dynamic: does the plugin actually mount and behave in
  a real running harness.

`verify.mjs` passed while a plugin raised an error on every page load; that is
exactly the gap this framework closes.
