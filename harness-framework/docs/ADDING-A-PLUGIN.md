# Adding a plugin to the harness

From "I wrote a plugin" to "it is tested in a real harness", in order.

---

## 1. Check the machine can test it

```sh
node harness-framework/run.mjs --doctor
```

You need:

- **A DSH CLI.** Discovered through `which dsh` or `DSH_HARNESS_DSH_BIN`.
- **Chromium + Playwright**, only if your suite has `browser` rounds:

  ```sh
  cd harness-framework && npm install --save-dev playwright-core
  ```

- **A provider key**, only if your suite has `model` rounds:

  ```sh
  mkdir -p .harness && printf %s "$YOUR_KEY" > .harness/key && chmod 600 .harness/key
  export DSH_HARNESS_KEY_FILE="$PWD/.harness/key"
  ```

Without a key the harness still runs: rounds declaring `model` are **skipped with
the reason**, never faked. A plugin with no model needs (pure host half, routes,
registration) is fully testable with no credential at all.

---

## 2. Decide what your plugin can break

Before writing a round, answer: *what could be silently wrong?* The suite should
fail on each answer. For the existing plugins those were:

| Question | Round |
|---|---|
| Does the browser half compose and register without a slot collision? | `mount` |
| Does the user-facing thing appear, update, and settle? | `lifecycle` |
| Do popups/overlays stay inside their clip at every edge? | `popup` |
| Are the plugin's routes authenticated and validated? | `route` |

One round per question, named after it. A round that asserts three unrelated
things hides which one broke.

---

## 3. Write `harness/suite.mjs`

```js
export default {
  name: 'my-plugin',
  rounds: [
    {
      name: 'mount',
      needs: ['browser', 'model'],
      async run({ reporter, openPage, waitStable, startSession, screenshot }) {
        const session = await openPage();
        const { page } = session;

        // A session only exists after a turn: session-scoped UI cannot appear
        // before that, and a check that runs on the hero view proves nothing.
        if (!(await startSession(page))) {
          reporter.skip('the header control is present', 'no session could be created');
          reporter.addPageErrors(session.errors);
          await session.close();
          return;
        }
        await waitStable(page);

        reporter.check('the header control is present',
          (await page.locator('.my-plugin-gear').count()) >= 1);

        reporter.addPageErrors(session.errors);
        await screenshot(page, 'mount');
        await session.close();
      },
    },
  ],
};
```

Two accepted locations: `harness/suite.mjs` (conventional) or
`verify-suite.mjs` (root, for a plugin that keeps everything together).

### No model needed? Say so

```js
{ name: 'route', needs: [], async run({ reporter, instance }) {
    const response = await fetch(`${instance.origin}/my-plugin/snapshot`);
    reporter.check('the route refuses an anonymous caller', response.status === 401, `status ${String(response.status)}`);
} },
```

`needs: []` means it runs everywhere, including a machine with no browser and no
credential — so put your authentication and contract checks there.

---

## 4. Run it

```sh
node harness-framework/run.mjs my-plugin
node harness-framework/run.mjs my-plugin --only mount      # one round
node harness-framework/run.mjs my-plugin --headful         # watch it
node harness-framework/run.mjs my-plugin --keep            # keep instance dirs
```

Artifacts land in `my-plugin/.harness-runs/<stamp>/` (git-ignored):
`report.json` plus one screenshot per round.

---

## 5. Before you commit

```sh
node --check my-plugin/harness/suite.mjs
node verify.mjs                       # static contract still holds
node harness-framework/run.mjs my-plugin
```

All three green. If a round is skipped, read the reason: a skip because the
machine lacks a credential is fine and should be in the PR description; a skip
because *the test could not reach the element* is usually a bug in the test.

---

## Common mistakes

**The suite passes but tests nothing.**
The framework proves the mount for you, so this now fails loudly. If you bypass
it (raw `fetch` against a port you found yourself), you are on your own.

**`skip` used to silence a real failure.**
Skipping is for *prerequisites missing*, not for *did not pass*. If the element is
there and wrong, `check` it.

**Measuring during the shell's post-turn expansion.**
`waitStable(page)` before any `getBoundingClientRect` or hover. Otherwise the row
moves under you and the result is arbitrary.

**Hard-coding a port, a path, or a browser build.**
The harness resolves all three. Hard-code a provider name or a selector — those
belong to the plugin.

**Asserting an exact number of cards in the transcript.**
The session-creation turn leaves its own artifacts. Assert the newest card, or
filter by the command you sent.
