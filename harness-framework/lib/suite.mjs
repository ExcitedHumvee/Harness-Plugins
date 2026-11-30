/**
 * Discover and run a plugin's test suite.
 *
 * The convention is deliberately boring, because a test framework nobody can
 * guess is a test framework nobody uses:
 *
 *     <plugin>/harness/suite.mjs
 *
 * exporting a default object:
 *
 *     export default {
 *       name: 'live-terminal',
 *       // Rounds run against a fresh instance, so one round cannot leak state
 *       // into the next. `needs` is how a round declares its prerequisites.
 *       rounds: [
 *         { name: 'window', needs: ['browser'], run: async (ctx) => { … } },
 *         { name: 'prompt', needs: ['browser', 'model'],  run: async (ctx) => { … } },
 *       ],
 *     };
 *
 * A round that declares a prerequisite the machine cannot satisfy is **skipped
 * with its reason**, never silently passed over and never faked.
 *
 * @module harness-framework/lib/suite
 */

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { createInstance } from './instance.mjs';
import { Reporter } from './report.mjs';
import { hasSession, launchBrowser, openInstance, screenshot, startSession, waitStable } from './browser.mjs';
import { describeEnvironment, formatEnvironment, readProviderKey, resolveChrome } from './env.mjs';

/**
 * Find a plugin's suite file.
 *
 * Two shapes are accepted so a plugin can keep its suite beside the code it
 * tests, which is where a maintainer actually looks:
 *
 *   - `harness/suite.mjs` (the convention)
 *   - `verify-suite.mjs`   (for a plugin that keeps everything at its root)
 *
 * @param {string} pluginDir - absolute plugin directory.
 * @returns {string | null} the suite file, or null.
 */
export function findSuite(pluginDir) {
  const candidates = [join(pluginDir, 'harness', 'suite.mjs'), join(pluginDir, 'verify-suite.mjs')];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

/**
 * Load a suite, validating its shape early.
 *
 * A malformed suite must fail as a configuration error, not as an obscure
 * runtime throw inside the third round.
 *
 * @param {string} file - absolute path to the suite module.
 * @returns {Promise<object>} the normalized suite.
 */
export async function loadSuite(file) {
  const mod = await import(`${pathToFileURL(resolve(file)).href}?v=${String(Date.now())}`);
  const suite = mod.default ?? mod.suite;
  if (suite === undefined || typeof suite !== 'object') {
    throw new Error(`${file} must default-export a suite object with { name, rounds }.`);
  }
  if (!Array.isArray(suite.rounds) || suite.rounds.length === 0) {
    throw new Error(`${file}: \`rounds\` must be a non-empty array.`);
  }
  for (const round of suite.rounds) {
    if (typeof round.name !== 'string' || typeof round.run !== 'function') {
      throw new Error(`${file}: every round needs { name: string, run: async function }.`);
    }
    if (round.needs !== undefined && !Array.isArray(round.needs)) {
      throw new Error(`${file}: round "${round.name}" has \`needs\` that is not an array.`);
    }
  }
  return suite;
}

/**
 * Run one plugin's suite in isolated instances.
 *
 * Each round gets a **fresh instance**: its own `$DSH_HOME`, profile, port and
 * process. That is the whole point of the framework — a round cannot be poisoned
 * by the previous round's jobs, session, or leftover window, and the user's own
 * install is never in the picture.
 *
 * One browser is launched per run and reused across rounds as separate contexts,
 * because repeated headless launches are what previously drove a machine to
 * saturate and made Chromium die mid-run.
 *
 * @param {object} options - what to run.
 * @param {string} options.pluginDir - absolute plugin directory.
 * @param {string} options.suiteFile - absolute suite file.
 * @param {string} [options.artifactRoot] - where to put run artifacts.
 * @param {boolean} [options.headful] - show the browser.
 * @param {string[]} [options.only] - run only rounds whose name matches.
 * @param {boolean} [options.keepInstances] - leave instance directories for inspection.
 * @returns {Promise<{ok: boolean, counts: object, reportPath: string | null, artifactDir: string}>}
 */
export async function runSuite(options) {
  const { pluginDir, suiteFile, headful = false, only = null, keepInstances = false } = options;
  const env = describeEnvironment();
  const suite = await loadSuite(suiteFile);
  const plugin = suite.name ?? pluginDir.split(/[\\/]/).pop();

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const artifactDir = join(options.artifactRoot ?? join(pluginDir, '.harness-runs'), stamp);
  const reporter = new Reporter({ plugin, dsh: env.dsh.version, artifactDir, environment: env });

  console.log(`\n=== ${plugin} ===`);
  console.log(formatEnvironment(env));
  console.log(`suite   ${suiteFile}`);
  console.log(`rounds  ${suite.rounds.map((round) => round.name).join(', ')}`);

  // What the machine can actually do, resolved once so every round agrees.
  const capabilities = resolveCapabilities(env);

  const rounds = only === null ? suite.rounds : suite.rounds.filter((round) => only.includes(round.name));
  if (rounds.length === 0) {
    throw new Error(`harness-framework: no round matched --only ${JSON.stringify(only)}.`);
  }

  let browser = null;
  /** @type {import('./instance.mjs').Instance[]} */
  const instances = [];

  // A hard stop must still report what was established, so the summary runs on
  // the way out rather than only on the happy path.
  const cleanup = async () => {
    for (const instance of instances) {
      if (keepInstances) {
        console.log(`    ·    kept instance: ${instance.root}`);
        await instance.dispose().catch(() => {});
      } else {
        await instance.dispose().catch(() => {});
      }
    }
    if (browser !== null) await browser.close().catch(() => {});
  };

  try {
    for (const round of rounds) {
      reporter.enter(round.name);

      const missing = (round.needs ?? []).filter((need) => capabilities[need] !== true);
      if (missing.length > 0) {
        reporter.skip(round.name, `machine cannot satisfy: ${missing.join(', ')}`);
        continue;
      }

      if ((round.needs ?? []).includes('browser') && browser === null) {
        browser = await launchBrowser({ headless: !headful, repoRoot: env.repoRoot });
      }

      // Fresh instance per round: no shared jobs, sessions, or prefs.
      const instance = await createInstance({
        plugin: pluginDir,
        extra: round.extraBundles ?? [],
        withModel: (round.needs ?? []).includes('model'),
        label: `${plugin}-${round.name}`.replace(/[^a-z0-9-]+/gi, '-'),
        root: join(artifactDir, 'instances'),
      });
      instances.push(instance);
      reporter.note(`instance ${instance.origin} (dsh ${env.dsh.version})`);

      const ctx = {
        instance,
        origin: instance.origin,
        token: instance.token,
        reporter,
        artifactDir,
        pluginDir,
        env,
        capabilities,
        /** Fresh page bound to this round's instance. */
        openPage: async (pageOptions) => {
          if (browser === null) browser = await launchBrowser({ headless: !headful, repoRoot: env.repoRoot });
          const session = await openInstance(browser, instance, pageOptions);
          return session;
        },
        waitStable: (page, ms) => waitStable(page, ms),
        startSession: (page, sessionOptions) => startSession(page, sessionOptions),
        hasSession: (page) => hasSession(page),
        screenshot: (page, name) => screenshot(page, artifactDir, `${round.name}-${name}`),
      };

      try {
        await round.run(ctx);
      } catch (error) {
        reporter.check(`${round.name} completed without throwing`, false, String(error?.stack ?? error).slice(0, 1200));
      }
    }
  } finally {
    await cleanup();
  }

  const summary = reporter.finish();
  return { ...summary, artifactDir };
}

/**
 * Decide what this machine can do, before any round asks.
 *
 * Resolved once and shared, so a run gives consistent answers and the reason a
 * round was skipped is the same reason in the summary and the JSON. A missing
 * capability produces a *skip with a reason*, never a silent pass.
 *
 * @param {object} env - from describeEnvironment.
 * @returns {Record<string, boolean>} capability flags.
 */
export function resolveCapabilities(env) {
  let hasKey = false;
  try {
    hasKey = readProviderKey() !== null;
  } catch {
    // A badly permissioned key file is a configuration error the instance layer
    // reports with its own message; here it simply means "no model".
    hasKey = false;
  }
  return {
    browser: env.chrome !== null && env.playwright === true,
    model: hasKey,
    chrome: env.chrome !== null,
    node: true,
  };
}
