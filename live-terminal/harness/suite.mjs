/**
 * Behavioural suite for the live-terminal plugin.
 *
 * Run with:
 *
 *     node harness-framework/run.mjs live-terminal
 *
 * What this suite is for, in order of how much it earns:
 *
 *   1. **It boots a real harness.** A stubbed module loader can prove the bundle
 *      runs; only a real boot proves the shell *mounted* it, that the keyed slot
 *      resolved in this plugin's favour, and that nothing threw on the way.
 *   2. **It checks the plugin's own invariants**, not just "it rendered". Every
 *      assertion below exists because that exact thing has been broken here
 *      before — see `harness-framework/docs/FINDINGS.md` for the history.
 *   3. **It skips honestly.** Rounds that need a model say so and are reported as
 *      skipped with a reason, never as a pass on absent data.
 *
 * Rounds each get a fresh instance, so a round cannot inherit the previous one's
 * jobs, session, or preferences.
 */

/** Read the docked window's state, as the DOM reports it. */
async function windowState(page) {
  return page.evaluate(() => {
    const root = document.querySelector('.dsh-lt');
    if (root === null) return { present: false };
    return {
      present: true,
      status: root.getAttribute('data-status'),
      command: root.querySelector('.dsh-lt__cmd')?.textContent ?? null,
      statusLabel: root.querySelector('.dsh-lt__status')?.textContent ?? null,
      clock: root.querySelector('.dsh-lt__clock')?.textContent ?? null,
      hasBody: root.querySelector('.dsh-lt__body') !== null,
      bodyText: root.querySelector('.dsh-lt__out')?.textContent ?? null,
    };
  });
}

/** Every per-run card in the transcript. */
async function runCards(page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('.dsh-lt-run')).map((el) => ({
      running: el.getAttribute('data-running'),
      label: el.querySelector('.dsh-lt-run__cmd')?.textContent ?? null,
      hasClock: el.querySelector('.dsh-lt-run__clock') !== null,
      hasOutput: el.querySelector('.dsh-lt-run__out') !== null,
    })),
  );
}

/** The shell's own bash row — what the plugin's card is supposed to replace. */
async function shellBashRows(page) {
  return page.evaluate(() => document.querySelectorAll('[data-sample="bash"]').length);
}

export default {
  name: 'live-terminal',

  rounds: [
    /**
     * Mount and registration.
     *
     * No prompt, so this runs on a machine with no model credential. It answers
     * the two questions that a bundle can fail silently: did the browser half
     * compose, and did it register its slot without colliding?
     */
    {
      name: 'mount',
      needs: ['browser', 'model'],
      async run({ reporter, openPage, screenshot, waitStable, startSession }) {
        const session = await openPage();
        const { page } = session;
        await waitStable(page, 10_000);

        // The composer is the shell's own element, but its presence plus a plain
        // phase proves the page reached a usable state — without which every later
        // assertion would be measuring a half-loaded shell.
        const composerReady = await page.evaluate(
          () => document.querySelector('[data-composer-input]')?.getAttribute('data-phase') === 'plain',
        );
        reporter.check('the page reached a usable composer', composerReady);

        // Both the window and the gear live in the *session* header/dock, so they
        // cannot appear on the hero view. This round therefore needs a session —
        // and creating one honestly costs one model turn (see startSession: the
        // hero's "New Session" button does not create a session, and the native
        // folder picker is unavailable headless). Without a model this round is
        // skipped rather than reported green on a page where nothing could mount.
        const inSession = await startSession(page);
        if (!inSession) {
          reporter.skip('the settings control appears in the session header', 'no session could be created without a model');
          reporter.addPageErrors(session.errors);
          await screenshot(page, 'mount');
          await session.close();
          return;
        }
        await waitStable(page, 10_000);

        const gear = await page.evaluate(() => document.querySelectorAll('.dsh-lt-gear__trigger').length);
        reporter.check('the settings control appears in the session header', gear >= 1, `found ${gear}`);

        // The gear is the escape hatch: without it a hidden window is unrecoverable.
        if (gear >= 1) {
          await page.locator('.dsh-lt-gear__trigger').first().click({ force: true });
          await page.waitForTimeout(400);
          const switches = await page.evaluate(
            () => document.querySelectorAll('.dsh-lt-set input[type=checkbox]').length,
          );
          reporter.check('the settings panel opens with its switches', switches >= 4, `found ${switches}`);
          await page.keyboard.press('Escape');
        }

        // The old failure: a keyed toolview registered at the same priority the
        // shell already used, which the slot registry refuses on every load.
        const collision = session.errors.find((error) => error.includes('already has an entry for key'));
        reporter.check(
          'no keyed-slot collision with the shell',
          collision === undefined,
          collision ?? '',
        );

        reporter.addPageErrors(session.errors);
        await screenshot(page, 'mount');
        await session.close();
      },
    },

    /**
     * The live lifecycle: a command runs, streams, and settles.
     *
     * This is the round that needs a model, because only a real turn produces a
     * real `ctx.jobs` entry. It asserts the properties the plugin promises at
     * each stage rather than sampling one convenient frame.
     */
    {
      name: 'lifecycle',
      needs: ['browser', 'model'],
      async run({ reporter, openPage, screenshot, waitStable }) {
        const session = await openPage();
        const { page } = session;

        const before = await windowState(page);
        reporter.check('the window is absent before any command', before.present === false);

        await waitStable(page, 20_000);
        const send = (prompt) => import('../../harness-framework/lib/browser.mjs').then((m) => m.sendPrompt(page, prompt));
        await send(
          'Run exactly one bash command and nothing else: ' +
            '`echo tick-1; echo tick-2; echo tick-3`. Then reply DONE.',
        );
        await waitStable(page, 30_000);

        const settled = await windowState(page);
        reporter.check('the window appears once a command has run', settled.present === true);
        reporter.check(
          'the window keeps the command after it settles',
          typeof settled.command === 'string' && settled.command.includes('tick-'),
          `command=${JSON.stringify(settled.command)}`,
        );
        reporter.check(
          'the settled window reports a terminal status',
          settled.status === 'finished' || settled.status === 'failed',
          `status=${String(settled.status)}`,
        );
        reporter.check(
          'the window streamed the command output',
          typeof settled.bodyText === 'string' && settled.bodyText.includes('tick-'),
          `output=${JSON.stringify((settled.bodyText ?? '').slice(0, 80))}`,
        );

        // One record per run, which is the fix for the old stacked-result design.
        // The transcript may hold cards from the session-creation turn too, so the
        // assertion is that this turn contributed exactly one.
        const cards = await runCards(page);
        const forThisCommand = cards.filter((card) => (card.label ?? '').includes('tick-1'));
        reporter.check('one card for this command', forThisCommand.length === 1, `found ${forThisCommand.length} of ${cards.length}`);
        if (cards.length > 0) {
          reporter.check(
            'the card carries the command text',
            typeof cards[0].label === 'string' && cards[0].label.length > 0,
            `label=${JSON.stringify(cards[0].label)}`,
          );
          // Two clocks for one command was the "two boxes" complaint.
          reporter.check('the settled card shows no stopwatch', cards[0].hasClock === false);
        }

        // The plugin's card is meant to replace the shell's generic row, not sit
        // beside it. Both rendering is the visible symptom of the slot collision.
        const shellRows = await shellBashRows(page);
        reporter.check('the shell\u2019s own bash row is replaced, not duplicated', shellRows === 0, `found ${shellRows}`);

        reporter.addPageErrors(session.errors);
        await screenshot(page, 'lifecycle');
        await session.close();
      },
    },

    /**
     * The chat cards toggle: on → off → on must not break the plugin.
     *
     * This round exists because of a real regression: `useRef` and the popup
     * hook were declared *below* the `chatCards` early return, so switching the
     * setting off changed the component's hook count. React threw error #300,
     * the `tool.call.toolview` slot entry crashed, and the cards never came back
     * — even after turning the setting on again.
     *
     * Nothing else in the suite exercised the setting, so the plugin looked
     * healthy while a documented control silently bricked its main feature. The
     * assertions are deliberately about *recovery*: a toggle that turns a
     * feature off is easy; one that turns it back on is the thing users need.
     */
    {
      name: 'cards',
      needs: ['browser', 'model'],
      async run({ reporter, openPage, screenshot, waitStable, startSession }) {
        const session = await openPage({ viewport: { width: 1280, height: 900 } });
        const { page } = session;

        if (!(await startSession(page))) {
          reporter.skip('the chat-cards toggle', 'no session could be created');
          reporter.addPageErrors(session.errors);
          await session.close();
          return;
        }
        await waitStable(page);

        const { sendPrompt, settleTurn } = await import('../../harness-framework/lib/browser.mjs');
        const cards = () => page.locator('.dsh-lt-run').count();
        /**
         * How many cards are actually *painted*.
         *
         * `count()` is not enough: a card can sit in the DOM with a correct rect
         * inside a zero-height container — that is precisely the bug this round
         * was written for. Walk the ancestor chain for a collapsed box.
         */
        const paintedCards = () =>
          page.evaluate(() =>
            [...document.querySelectorAll('.dsh-lt-run')].filter((el) => {
              let node = el;
              while (node !== null && node !== document.body) {
                const style = getComputedStyle(node);
                if (style.display !== 'contents' && node.getBoundingClientRect().height < 1) return false;
                node = node.parentElement;
              }
              return true;
            }).length,
          );
        const openPanel = async () => {
          await page.locator('.dsh-lt-gear__trigger').first().click({ force: true });
          await page.waitForTimeout(400);
        };

        // A command whose card the toggles act on.
        await sendPrompt(page, 'Run exactly one bash command and nothing else: `echo toggle-probe`. Reply DONE.');
        await settleTurn(page);
        await waitStable(page, 20_000);
        for (let attempt = 0; attempt < 40; attempt += 1) {
          if ((await cards()) > 0) break;
          await page.waitForTimeout(250);
        }
        // The shell's default `detailed` view collapses finished turns, which
        // used to leave the card in the DOM but never painted. Option A keeps the
        // transcript in a view where it is visible; assert the pixels, not the
        // node count.
        reporter.check('a chat card renders by default', (await cards()) >= 1, `found ${await cards()}`);
        reporter.check(
          'the default view actually paints the card',
          (await paintedCards()) >= 1,
          `${await paintedCards()} of ${await cards()} painted`,
        );

        await openPanel();
        const toggle = page.locator('#dsh-lt-chat');
        if ((await toggle.count()) === 0) {
          reporter.skip('the chat-cards toggle', 'the settings panel has no chat-cards switch');
          await page.keyboard.press('Escape');
          await session.close();
          return;
        }

        // off
        await toggle.click({ force: true });
        await page.waitForTimeout(600);
        reporter.check('turning cards off hides them', (await paintedCards()) === 0, `found ${await paintedCards()} painted`);
        await screenshot(page, 'cards-off');

        // back on — the step that used to stay broken
        await toggle.click({ force: true });
        await page.waitForTimeout(800);
        const afterOn = await paintedCards();
        reporter.check('turning cards back on restores them', afterOn >= 1, `found ${afterOn} painted`);
        await screenshot(page, 'cards-on-again');

        // The crash surfaced as a slot error, not a pageerror, so assert both.
        const hookError = session.errors.find(
          (error) => error.includes('Minified React error #300') || error.includes('Rendered more hooks'),
        );
        reporter.check('toggling does not crash the toolview slot', hookError === undefined, hookError ?? '');
        const slotError = session.errors.find((error) => error.includes('slot entry crashed'));
        reporter.check('toggling does not crash a slot entry', slotError === undefined, slotError ?? '');

        reporter.addPageErrors(session.errors);
        await session.close();
      },
    },

    /**
     * Hover popups stay inside their clip.
     *
     * The popup opens from the command row and used to always open downward,
     * where the transcript's scroll clip cut it off. This round parks the card at
     * both extremes of the transcript and asserts the invariant that matters:
     * whichever side it chooses, it is fully inside the clip and painted.
     */
    {
      name: 'popup',
      needs: ['browser', 'model'],
      async run({ reporter, openPage, screenshot, waitStable, startSession }) {
        const session = await openPage({ viewport: { width: 1280, height: 760 } });
        const { page } = session;

        const { sendPrompt, settleTurn } = await import('../../harness-framework/lib/browser.mjs');
        // This round needs a session like every other browser round, and a session
        // only exists after a turn. Doing this first is what made the difference
        // between "the popup was clipped" and "there was no card to hover".
        const inSession = await startSession(page);
        if (!inSession) {
          reporter.skip('hover popup placement', 'no session could be created without a model');
          reporter.addPageErrors(session.errors);
          await session.close();
          return;
        }

        // Pad the conversation so the transcript scrolls, then run a command long
        // enough that its popup wraps.
        await sendPrompt(page, 'Reply with 40 short lines, each "pad line N". No tools.');
        await settleTurn(page);
        await sendPrompt(
          page,
          'Run exactly one bash command: `bash -c "echo ' + 'P'.repeat(80) + '; sleep 1"`. Reply DONE.',
        );

        // The card mounts a beat after the turn's tool result lands, and the
        // transcript keeps growing after that (the shell expands the finished
        // turn). Measuring before both have finished pointed every probe at the
        // wrong row position and reported "not reachable".
        for (let attempt = 0; attempt < 60; attempt += 1) {
          if ((await page.locator('.dsh-lt-run').count()) > 0) break;
          await page.waitForTimeout(250);
        }
        await waitStable(page, 30_000);

        /**
         * Hover the newest card's command row at a transcript extreme and report
         * what the popup did.
         *
         * The pointer is always moved away and back: scrolling can move the row
         * out from under a resting pointer, which closes the popup without any
         * new entry event, and reading that state would measure a transition
         * rather than the result.
         */
        const probe = async (where) => {
          await page.mouse.move(2, 2);
          await page.waitForTimeout(150);
          await page.evaluate((position) => {
            const card = [...document.querySelectorAll('.dsh-lt-run')].at(-1);
            const scroller = card.closest('.wSkVaW_scrollBody') ?? card.closest('[class*="scrollBody"]');
            scroller.scrollTop =
              position === 'bottom' ? scroller.scrollHeight - scroller.clientHeight : 0;
          }, where);
          await waitStable(page, 15_000, 600);
          await page.waitForTimeout(250);

          const point = await page.evaluate(() => {
            const card = [...document.querySelectorAll('.dsh-lt-run')].at(-1);
            const row = card.querySelector('.dsh-lt-run__cmdWrap');
            const box = row.getBoundingClientRect();
            const hit = document.elementFromPoint(Math.round(box.x + 30), Math.round(box.y + box.height / 2));
            return {
              x: Math.round(box.x + 30),
              y: Math.round(box.y + box.height / 2),
              reachable: hit === row || row.contains(hit),
            };
          });
          if (!point.reachable) return { reachable: false };

          await page.mouse.move(2, 2);
          await page.waitForTimeout(120);
          await page.mouse.move(point.x, point.y);
          await page.waitForTimeout(450);

          return {
            reachable: true,
            ...(await page.evaluate(() => {
              const card = [...document.querySelectorAll('.dsh-lt-run')].at(-1);
              const popup = card.querySelector('.dsh-lt-run__cmdTip');
              const style = getComputedStyle(popup);
              const box = popup.getBoundingClientRect();
              const clip = card.closest('.wSkVaW_scrollBody')?.getBoundingClientRect();
              const composer = document.querySelector('[data-composer-card]')?.getBoundingClientRect();
              return {
                placed: popup.getAttribute('data-placed'),
                visible: style.visibility === 'visible' && style.opacity === '1',
                selectable: style.pointerEvents === 'auto',
                outsideClip:
                  clip === undefined
                    ? 0
                    : Math.round(Math.max(0, clip.top - box.top) + Math.max(0, box.bottom - clip.bottom)),
                underComposer:
                  composer === undefined ? 0 : Math.round(Math.max(0, box.bottom - composer.top)),
                insideViewport: box.top >= 0 && box.bottom <= window.innerHeight,
              };
            })),
          };
        };

        // The chat card is the harder target and the one users actually hover, so
        // it is tried first. When the transcript's virtualized flow leaves the row
        // unhittable at an edge, the *same* placement code is still exercised
        // through the docked window's title bar, which is never virtualized. A
        // round that skipped both would leave the popup invariant unverified while
        // reporting green — the failure mode this framework exists to avoid.
        let verified = 0;
        for (const where of ['bottom', 'top']) {
          const result = await probe(where);
          if (!result.reachable) continue;
          verified += 1;
          reporter.check(`popup visible at the transcript ${where}`, result.visible, JSON.stringify(result));
          reporter.check(`popup opens on a side that fits (${where})`, result.placed === 'above' || result.placed === 'below', String(result.placed));
          reporter.check(`popup stays inside the transcript clip (${where})`, result.outsideClip === 0, `${result.outsideClip}px outside`);
          reporter.check(`popup clears the composer overlay (${where})`, result.underComposer === 0, `${result.underComposer}px under`);
          reporter.check(`popup stays inside the viewport (${where})`, result.insideViewport === true);
          reporter.check(`popup text is selectable (${where})`, result.selectable === true);
          await screenshot(page, `popup-${where}`);
        }
        if (verified === 0) {
          reporter.note('the transcript row was not hittable at either edge; checking the docked window instead');
        }

        // The docked window's bar: same `placePopup`, no virtualization, and it
        // sits directly above the composer where a downward popup has no room.
        await waitStable(page, 15_000);
        const bar = await page.evaluate(() => {
          const wrap = document.querySelector('.dsh-lt__cmdWrap');
          if (wrap === null) return null;
          const box = wrap.getBoundingClientRect();
          const hit = document.elementFromPoint(Math.round(box.x + 30), Math.round(box.y + box.height / 2));
          return {
            x: Math.round(box.x + 30),
            y: Math.round(box.y + box.height / 2),
            reachable: hit === wrap || wrap.contains(hit),
          };
        });
        if (bar === null || !bar.reachable) {
          reporter.skip('popup placement on the docked window', 'the window title bar was not reachable');
        } else {
          await page.mouse.move(2, 2);
          await page.waitForTimeout(150);
          await page.mouse.move(bar.x, bar.y);
          await page.waitForTimeout(500);
          const win = await page.evaluate(() => {
            const popup = document.querySelector('.dsh-lt__cmdTip');
            if (popup === null) return null;
            const style = getComputedStyle(popup);
            const box = popup.getBoundingClientRect();
            const composer = document.querySelector('[data-composer-card]')?.getBoundingClientRect();
            return {
              placed: popup.getAttribute('data-placed'),
              visible: style.visibility === 'visible' && style.opacity === '1',
              selectable: style.pointerEvents === 'auto',
              insideViewport: box.top >= 0 && box.bottom <= window.innerHeight,
              underComposer: composer === undefined ? 0 : Math.round(Math.max(0, box.bottom - composer.top)),
            };
          });
          if (win === null) {
            reporter.skip('popup placement on the docked window', 'the window has no command yet');
          } else {
            reporter.check('the docked window popup is visible on hover', win.visible, JSON.stringify(win));
            reporter.check('the docked window popup opens on a fitting side', win.placed === 'above' || win.placed === 'below', String(win.placed));
            reporter.check('the docked window popup stays in the viewport', win.insideViewport === true);
            reporter.check('the docked window popup clears the composer', win.underComposer === 0, `${win.underComposer}px under`);
            reporter.check('the docked window popup text is selectable', win.selectable === true);
            await screenshot(page, 'popup-window');
          }
        }

        reporter.addPageErrors(session.errors);
        await session.close();
      },
    },

    /**
     * The snapshot route is not open to unauthenticated callers.
     *
     * No browser and no prompt: this is an HTTP contract, so it checks with plain
     * requests against the round's own instance. The route returns command text
     * and its output, which is exactly the kind of data that must not be served
     * without the cookie every other route demands.
     */
    {
      name: 'route',
      needs: [],
      async run({ reporter, instance }) {
        const origin = instance.origin;
        const wellFormed = 'session-00000000-0000-0000-0000-000000000000';

        const anonymous = await fetch(`${origin}/dsh-live-terminal?sessionId=${wellFormed}`);
        reporter.check(
          'an unauthenticated request is refused',
          anonymous.status === 401,
          `status ${String(anonymous.status)}`,
        );

        // A token-bearing page load mints the browser cookie; reuse its jar.
        const mint = await fetch(`${instance.url}`, { redirect: 'manual' });
        const cookie = (mint.headers.getSetCookie?.() ?? [])
          .map((entry) => String(entry).split(';')[0])
          .join('; ');
        if (cookie.length === 0) {
          reporter.skip('the snapshot route with a valid cookie', 'no cookie was minted by the page load');
          return;
        }

        const authorized = await fetch(`${origin}/dsh-live-terminal?sessionId=${wellFormed}`, {
          headers: { cookie },
        });
        reporter.check(
          'an authenticated request is served',
          authorized.status === 200,
          `status ${String(authorized.status)}`,
        );

        const malformed = await fetch(`${origin}/dsh-live-terminal?sessionId=not-a-session`, {
          headers: { cookie },
        });
        reporter.check(
          'a malformed session id is rejected',
          malformed.status === 400,
          `status ${String(malformed.status)}`,
        );
      },
    },
  ],
};
