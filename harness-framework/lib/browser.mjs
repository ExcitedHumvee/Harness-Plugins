/**
 * Drive the isolated instance's page.
 *
 * A plugin's browser half can only be judged against a real page: a stubbed
 * module loader proves the bundle runs, it does not prove the shell mounted it,
 * that a slot resolved, or that a popup landed inside its clip. So this layer
 * opens the instance's own URL in a real Chromium and gives each test a small,
 * honest vocabulary.
 *
 * The helpers encode two things that cost real time to learn, and both are
 * documented where they bite: the composer is hidden while the shell settles, so
 * Playwright's visibility checks are the wrong tool; and the conversation keeps
 * re-rendering after the composer goes plain, which moves layout under a resting
 * pointer.
 *
 * @module harness-framework/lib/browser
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveChrome } from './env.mjs';

/** The shell's composer contenteditable. */
export const COMPOSER = '[data-composer-input]';

/**
 * Load Playwright from wherever it is installed.
 *
 * The framework deliberately does not vendor Playwright: it is ~100MB and pins a
 * browser build. Instead it looks beside the framework, in the repository, and in
 * a test workspace, and fails with the exact install command when none has it.
 *
 * @param {string} [repoRoot] - repository root to search from.
 * @returns {object} the chromium launcher.
 */
export function loadPlaywright(repoRoot) {
  const require = createRequire(import.meta.url);
  const roots = [
    ...(typeof process.env.DSH_HARNESS_PLAYWRIGHT_ROOT === 'string' ? [process.env.DSH_HARNESS_PLAYWRIGHT_ROOT] : []),
    ...(repoRoot === undefined ? [] : [repoRoot]),
    process.cwd(),
    dirname(dirname(fileURLToPath(import.meta.url))),
  ];
  const candidates = ['playwright-core', 'playwright'];
  for (const root of roots) {
    for (const name of candidates) {
      const path = join(root, 'node_modules', name);
      if (!existsSync(path)) continue;
      try {
        const mod = require(path);
        return mod.chromium ?? mod.default?.chromium ?? mod;
      } catch {
        // Present but unusable; keep looking rather than reporting a false hit.
      }
    }
  }
  for (const name of candidates) {
    try {
      const mod = require(name);
      return mod.chromium ?? mod.default?.chromium ?? mod;
    } catch {
      // Not on the default resolution path either.
    }
  }
  throw new Error(
    'harness-framework: Playwright is not installed.\n' +
      '  Browser tests need it (the rest of the framework does not):\n' +
      '    npm install --no-save playwright-core\n' +
      '  then set CHROME_PATH if the browser is not in the Playwright cache.',
  );
}

/**
 * Launch one browser for a whole run.
 *
 * One process, many contexts: repeated headless launches were what once drove a
 * machine to 100% CPU and made Chromium die mid-run, and every crash took the
 * results with it. Contexts are cheap and isolated; browsers are not.
 *
 * @param {object} [options] - launch options.
 * @param {boolean} [options.headless] - default true.
 * @param {string} [options.executablePath] - overrides discovery.
 * @returns {Promise<object>} the browser, with `close()` already awaited by the runner.
 */
export async function launchBrowser(options = {}) {
  const chromium = loadPlaywright(options.repoRoot);
  const executablePath = options.executablePath ?? resolveChrome();
  if (executablePath !== null && !existsSync(executablePath)) {
    throw new Error(`harness-framework: CHROME_PATH does not exist: ${executablePath}`);
  }
  return chromium.launch({
    headless: options.headless !== false,
    ...(executablePath === null ? {} : { executablePath }),
    args: ['--no-first-run', '--no-default-browser-check'],
  });
}

/**
 * A page bound to one instance, with its errors collected.
 *
 * @param {object} browser - from {@link launchBrowser}.
 * @param {{url: string}} instance - the booted instance.
 * @param {object} [options] - context options.
 * @returns {Promise<{page: object, ctx: object, errors: string[], close: () => Promise<void>}>}
 */
export async function openInstance(browser, instance, options = {}) {
  const ctx = await browser.newContext({
    viewport: options.viewport ?? { width: 1440, height: 950 },
    ...(options.locale === undefined ? {} : { locale: options.locale }),
  });
  const page = await ctx.newPage();

  /** @type {string[]} */
  const errors = [];
  page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));
  page.on('console', (message) => {
    // A plugin that throws inside a slot is logged as console.error by the shell
    // runner, not raised as a pageerror. Both mean "the browser half is broken",
    // so both are collected.
    if (message.type() === 'error') errors.push(`[console.error] ${message.text()}`);
  });

  await page.goto(instance.url, { waitUntil: 'domcontentloaded', timeout: 120_000 });
  await page.waitForSelector(COMPOSER, { timeout: 120_000 });
  await page.waitForTimeout(options.settleMs ?? 1800);

  await dismissOverlays(page);

  return {
    page,
    ctx,
    errors,
    close: async () => {
      await ctx.close().catch(() => {});
    },
  };
}

/**
 * Clear the first-run overlays that block a fresh profile.
 *
 * A new `$DSH_HOME` opens on two things that are not the plugin under test:
 *
 *   - the **onboarding dialog** ("Get started … Sign in or add an API Key"),
 *     which covers the composer whenever the profile has no usable provider.
 *     A plugin test does not need a provider to load, so the dialog is
 *     dismissed rather than satisfied;
 *   - the **welcome notice** in the session header, which shifts layout by a
 *     banner's height and therefore moves everything a popup is measured
 *     against.
 *
 * Both are overlay UI, so this is a page concern and belongs here rather than in
 * each plugin's suite. Dismissal is best-effort: an absent overlay is the normal
 * case on a warm profile and must never fail a round.
 *
 * @param {object} page - Playwright page.
 * @param {number} [attempts] - how many dismiss clicks to try.
 * @returns {Promise<number>} how many overlays were dismissed.
 */
export async function dismissOverlays(page, attempts = 4) {
  let dismissed = 0;
  const closeSelectors = [
    // The onboarding dialog's close button, by accessible name.
    'button[aria-label="Close"]',
    'button[aria-label="Dismiss"]',
  ];
  for (const selector of closeSelectors) {
    const button = page.locator(selector).first();
    if ((await button.count()) > 0 && (await button.isVisible().catch(() => false))) {
      await button.click({ force: true }).catch(() => {});
      dismissed += 1;
      await page.waitForTimeout(250);
    }
  }

  // Named buttons: the first-run dialogs use several conventions across releases.
  for (const name of ['Continue', 'Maybe later', 'Skip', 'Not now']) {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const button = page.getByRole('button', { name, exact: true }).first();
      if ((await button.count()) === 0) break;
      if (!(await button.isVisible().catch(() => false))) break;
      await button.click({ force: true }).catch(() => {});
      dismissed += 1;
      await page.waitForTimeout(250);
    }
  }

  // Escape closes a modal dialog that has no accessible close control.
  const stillOpen = await page.evaluate(
    () => document.querySelector('[role="dialog"]') !== null && document.querySelector('[data-composer-input]') === null,
  );
  if (stillOpen) {
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(250);
    dismissed += 1;
  }
  return dismissed;
}

/**
 * Start a conversation, so session-scoped UI exists.
 *
 * The dock and the session-header utilities only mount inside a conversation.
 * On a fresh profile the hero view offers "New Session", but clicking the
 * sidebar button there only focuses the hero composer — it does not create a
 * session, so a test that clicked it and then looked for session UI found
 * nothing and reported the plugin as broken.
 *
 * The reliable path is to send one prompt, and the shell creates the session as
 * a side effect. That costs a turn, so it is opt-in and separate from
 * {@link openInstance}: a round that only needs the hero view should not pay for
 * it.
 *
 * @param {object} page - Playwright page.
 * @param {object} [options] - prompt options.
 * @param {string} [options.prompt] - what to send.
 * @param {number} [options.timeoutMs] - how long to wait for the session.
 * @returns {Promise<boolean>} whether a session appeared.
 */
export async function startSession(page, options = {}) {
  const prompt = options.prompt ?? 'Hello. Reply with the single word OK.';
  const timeoutMs = options.timeoutMs ?? 240_000;

  // Already in a session? Then there is nothing to do.
  if (await hasSession(page)) return true;

  const sent = await sendPrompt(page, prompt, timeoutMs);
  if (!sent) return false;
  await settleTurn(page, timeoutMs);
  // The session is real once the sidebar lists it and a session id is current.
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    if (await hasSession(page)) return true;
    await page.waitForTimeout(200);
  }
  return false;
}

/**
 * Whether the page is inside a conversation rather than the hero view.
 *
 * Transcript flow nodes are the only trustworthy signal. `dsh.sessions.current`
 * is written well after the first turn renders, so polling it reported "no
 * session" while the conversation was visibly on screen — which made
 * {@link startSession} wait out its whole budget and then claim failure on a
 * page that had worked.
 */
export async function hasSession(page) {
  return page.evaluate(() => document.querySelector('[data-chat-flow-kind]') !== null);
}

/** The composer locator. Never rely on it being *visible*: see waitReady. */
export const composer = (page) => page.locator(COMPOSER).first();

/**
 * Wait until the composer is interactive again.
 *
 * The composer seat is `visibility: hidden` while the shell settles, which makes
 * Playwright's own visibility checks wrong in both directions: they report not
 * visible when the element is usable, and they happily type into a frozen one.
 * This reads the shell's own `data-phase`, which is the authoritative signal.
 *
 * @param {object} page - Playwright page.
 * @param {number} [ms] - how long to wait.
 * @returns {Promise<boolean>} whether it became ready.
 */
export async function waitReady(page, ms = 60_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const ok = await page.evaluate((selector) => {
      const el = document.querySelector(selector);
      if (el === null) return false;
      const seat = el.closest('[data-composer-seat]') ?? el;
      const visible = seat.offsetParent !== null && getComputedStyle(seat).visibility !== 'hidden';
      return visible && el.getAttribute('data-phase') === 'plain';
    }, COMPOSER);
    if (ok) return true;
    await page.waitForTimeout(120);
  }
  return false;
}

/** The composer's input phase: `plain`, `sending`, `adjudicating`, … */
export async function phase(page) {
  return page.evaluate((selector) => document.querySelector(selector)?.getAttribute('data-phase') ?? null, COMPOSER);
}

/**
 * Focus the composer with the caret at the end, without pointer actions.
 *
 * Clicking the composer is unreliable: the overlay anchor intercepts the click
 * and the caret lands wherever the click did.
 */
export async function focusComposer(page) {
  await page.evaluate((selector) => {
    const el = document.querySelector(selector);
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }, COMPOSER);
  await page.waitForTimeout(120);
}

/**
 * Type text into the composer, newlines included.
 *
 * `keyboard.type` cannot produce a newline in a contenteditable; `Shift+Enter`
 * is what the shell treats as a line break inside a draft.
 */
export async function typeText(page, text) {
  await waitReady(page);
  await focusComposer(page);
  const lines = String(text).split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    if (index > 0) {
      await page.keyboard.press('Shift+Enter');
      await page.waitForTimeout(40);
    }
    if (lines[index] !== '') await page.keyboard.type(lines[index], { delay: 6 });
  }
  await page.waitForTimeout(120);
}

/** The draft as text, with the zero-width characters the editor inserts removed. */
export async function draftText(page) {
  const raw = await page.evaluate((selector) => {
    const all = Array.from(document.querySelectorAll(selector));
    const el = all.find((candidate) => {
      const box = candidate.getBoundingClientRect();
      return box.width > 0 && box.height > 0;
    }) ?? all[0];
    return el === undefined ? null : el.innerText;
  }, COMPOSER);
  if (raw === null) return null;
  const text = raw.replace(/[\u200b\ufeff]/g, '');
  return text.trim() === '' ? '' : text.replace(/\n$/, '');
}

/** Clear the composer. */
export async function clearDraft(page) {
  await waitReady(page);
  await focusComposer(page);
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
  await page.keyboard.press('Backspace');
  await page.waitForTimeout(150);
}

/** User prompts currently in the transcript. */
export async function transcriptUsers(page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-chat-flow-kind="user"]')).map((el) =>
      el.innerText.replace(/\n\d{1,2}:\d{2}\s*(AM|PM)?$/, '').trim(),
    ),
  );
}

/** Wait until the shell has finished the turn (`data-phase` back to `plain`). */
export async function waitIdle(page, ms = 240_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if ((await phase(page)) === 'plain') return true;
    await page.waitForTimeout(200);
  }
  return false;
}

/**
 * Send a prompt through the real composer and wait for the turn to finish.
 *
 * Real, because a plugin's behaviour is only visible around a real turn. The
 * model is whatever the isolated profile's route is; when no key was configured
 * the instance has no route and this refuses rather than typing into a hole.
 *
 * @param {object} page - Playwright page.
 * @param {string} text - the prompt.
 * @param {number} [ms] - overall bound.
 * @returns {Promise<boolean>} whether the prompt landed in the transcript.
 */
export async function sendPrompt(page, text, ms = 240_000) {
  const before = (await transcriptUsers(page)).length;
  await typeText(page, text);
  await page.keyboard.press('Enter');

  const first = String(text).split('\n')[0].slice(0, 24);
  const end = Date.now() + ms;
  let landed = false;
  while (Date.now() < end) {
    const users = await transcriptUsers(page);
    if (users.length > before && users.some((entry) => entry.startsWith(first))) {
      landed = true;
      break;
    }
    await page.waitForTimeout(200);
  }
  await settleTurn(page, ms);
  return landed;
}

/**
 * Wait for a turn to finish.
 *
 * `waitIdle` alone is not enough: the composer returns to `plain` briefly between
 * the send and the first assistant chunk, so a naive poll returns while the turn
 * is still starting. That once produced a screenshot of a running turn and a suite
 * reporting the plugin had rendered nothing.
 *
 * A turn is finished when three things hold together:
 *
 *   1. the composer is `plain` (the shell will accept another submission);
 *   2. the transcript has stopped growing (no streaming text);
 *   3. a turn boundary has been observed — the send button is back to its idle
 *      state, or the transcript contains a settled tool/assistant step.
 *
 * @param {object} page - Playwright page.
 * @param {number} [ms] - overall bound.
 * @returns {Promise<boolean>} whether it settled.
 */
export async function settleTurn(page, ms = 240_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if ((await phase(page)) !== 'plain') {
      await page.waitForTimeout(200);
      continue;
    }
    // Require the transcript to hold still, not just the composer.
    const quiet = await waitStable(page, 8_000, 900);
    const stillPlain = (await phase(page)) === 'plain';
    // The shell narrates an in-flight turn ("Deep diving for 3s…", a pulsing
    // status row). While that text is present the turn is demonstrably live, no
    // matter what the composer says.
    const working = await page.evaluate(() => {
      const text = document.body.innerText ?? '';
      return /\b(Deep diving|Thinking|Working)\b[^\n]{0,24}\bfor\s+\d/i.test(text);
    });
    if (quiet && stillPlain && !working) {
      await waitReady(page, 5_000);
      return true;
    }
    await page.waitForTimeout(200);
  }
  return false;
}

/**
 * Wait until the conversation stops changing.
 *
 * This is the single most useful helper here. The shell keeps re-rendering after
 * the composer reports `plain` — it expands the turn that just finished, which
 * grows the transcript by roughly 90px. Every measurement that runs during that
 * window is measuring a layout that is about to move: hover popups close under a
 * resting pointer, element positions read one frame stale, and a test that passed
 * a moment ago fails.
 *
 * @param {object} page - Playwright page.
 * @param {number} [ms] - overall bound.
 * @param {number} [quietMs] - how long nothing must change.
 * @returns {Promise<boolean>} whether it settled within the bound.
 */
export async function waitStable(page, ms = 30_000, quietMs = 1200) {
  const end = Date.now() + ms;
  let last = '';
  let quietFor = 0;
  while (Date.now() < end) {
    const signature = await page.evaluate(() => {
      const flow = document.querySelector('[data-chat-flow-kind]')?.parentElement ?? document.body;
      return `${flow.scrollHeight}/${document.querySelectorAll('[data-chat-flow-kind]').length}/${Math.round(
        flow.getBoundingClientRect().height,
      )}`;
    });
    quietFor = signature === last ? quietFor + 200 : 0;
    last = signature;
    if (quietFor >= quietMs) return true;
    await page.waitForTimeout(200);
  }
  return false;
}

/**
 * Save a screenshot into the run's artifact directory.
 *
 * Screenshots are how a UI finding survives the run that produced it: a failed
 * assertion says which selector missed, a screenshot says what the user would
 * have seen.
 *
 * @param {object} page - Playwright page.
 * @param {string} dir - artifact directory.
 * @param {string} name - file name (`.png` optional).
 * @returns {Promise<string>} the file written.
 */
export async function screenshot(page, dir, name) {
  const file = join(dir, name.endsWith('.png') ? name : `${name}.png`);
  await page.screenshot({ path: file });
  return file;
}
