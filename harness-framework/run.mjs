#!/usr/bin/env node
/**
 * Boot an isolated harness for a plugin and run its suite.
 *
 * This is the command a maintainer (or an agent) runs after touching a plugin.
 * It creates its own `$DSH_HOME`, profile, port and process, runs the plugin's
 * declared rounds, and tears everything down — the user's own DSH install is
 * never opened, never written, and never on the network path.
 *
 *     node harness-framework/run.mjs live-terminal
 *     node harness-framework/run.mjs live-terminal --only window
 *     node harness-framework/run.mjs prompt-history --headful
 *     node harness-framework/run.mjs --all
 *     node harness-framework/run.mjs --doctor          # can this machine test?
 *
 * Exit codes: 0 all passed (skips allowed), 1 a check failed, 2 the harness
 * itself could not run.
 *
 * @module harness-framework/run
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { REPO_ROOT, describeEnvironment, formatEnvironment, resolveDshBin, resolveChrome } from './lib/env.mjs';
import { findSuite, runSuite } from './lib/suite.mjs';

/** Plugins in this repository: a directory with a manifest and a plugin contract. */
export function discoverPlugins(root = REPO_ROOT) {
  const found = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const dir = join(root, entry.name);
    const manifest = join(dir, 'package.json');
    if (!existsSync(manifest)) continue;
    try {
      const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
      // A plugin declares either half: a bundle layer or a browser half.
      if (pkg.dsh?.bundle === undefined && pkg.dsh?.client === undefined) continue;
      found.push({ dir, name: entry.name, pkg });
    } catch {
      // An unreadable manifest is the package checker's problem, not ours.
    }
  }
  return found;
}

/** Parse arguments without a dependency. */
function parseArgs(argv) {
  const options = { plugins: [], all: false, doctor: false, headful: false, only: null, keep: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--all') options.all = true;
    else if (arg === '--doctor') options.doctor = true;
    else if (arg === '--headful') options.headful = true;
    else if (arg === '--keep') options.keep = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--only') {
      options.only = [];
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith('--')) {
        options.only.push(next);
        index += 1;
      }
      while (argv[index + 1] !== undefined && !argv[index + 1].startsWith('--')) {
        options.only.push(argv[index + 1]);
        index += 1;
      }
    } else if (!arg.startsWith('--')) options.plugins.push(arg);
  }
  return options;
}

const USAGE = `
Run a plugin's test suite in a throwaway DeepSeek Harness instance.

  node harness-framework/run.mjs <plugin>...        run one or more plugins
  node harness-framework/run.mjs --all              every plugin with a suite
  node harness-framework/run.mjs <plugin> --only <round>...
                                                    run named rounds only
  node harness-framework/run.mjs --doctor           report what this machine can do
  node harness-framework/run.mjs <plugin> --headful  watch the browser
  node harness-framework/run.mjs <plugin> --keep     leave the instance directories

Environment:
  DSH_HARNESS_DSH_BIN             path holding lib/bin.js (default: discover)
  DSH_HARNESS_KEY_FILE            0600 file with the provider key (model rounds)
  DSH_HARNESS_PLAYWRIGHT_ROOT     directory whose node_modules has playwright-core
  CHROME_PATH                     Chromium executable (default: Playwright cache)

The instance lives in <plugin>/.harness-runs/<stamp>/ and is deleted afterwards;
its report.json and screenshots are kept.
`;

async function doctor() {
  console.log('harness-framework: machine check\n');
  let env;
  try {
    env = describeEnvironment();
    console.log(formatEnvironment(env));
  } catch (error) {
    console.log(`  FAIL ${String(error.message)}`);
    return 2;
  }

  const checks = [];

  // DSH is the one hard requirement: without it nothing can boot.
  checks.push({ label: 'a DeepSeek Harness CLI is installed', ok: true, detail: env.dsh.version });

  // The rest are capability answers, not failures: a plugin with no browser
  // rounds is legitimately testable on a machine with no browser.
  const chrome = resolveChrome();
  checks.push({ label: 'a Chromium binary is available', ok: chrome !== null, soft: true, detail: chrome ?? 'set CHROME_PATH' });

  const playwright = env.playwright === true;
  checks.push({ label: 'Playwright is installed', ok: playwright, soft: true, detail: 'npm install --no-save playwright-core' });

  let keyOk = false;
  try {
    const { readProviderKey } = await import('./lib/env.mjs');
    keyOk = readProviderKey() !== null;
    checks.push({ label: 'a provider key file is designated', ok: keyOk, soft: true, detail: 'set DSH_HARNESS_KEY_FILE' });
  } catch (error) {
    checks.push({ label: 'the provider key file is usable', ok: false, soft: true, detail: String(error.message).split('\n')[0] });
  }

  console.log('');
  for (const check of checks) {
    const mark = check.ok ? 'ok  ' : check.soft ? 'warn' : 'FAIL';
    console.log(`  ${mark} ${check.label}${check.ok ? '' : ` — ${check.detail}`}`);
  }

  // What each plugin can run, from its own declaration.
  console.log('\nplugins:');
  for (const plugin of discoverPlugins()) {
    const suite = findSuite(plugin.dir);
    if (suite === null) {
      console.log(`  ${plugin.name.padEnd(18)} no suite (add harness/suite.mjs)`);
      continue;
    }
    const text = readFileSync(suite, 'utf8');
    const needs = [...new Set([...text.matchAll(/needs:\s*\[([^\]]*)\]/g)].flatMap((match) =>
      match[1].split(',').map((part) => part.trim().replace(/['"]/g, '')).filter(Boolean),
    ))];
    const blocked = needs.filter((need) => (need === 'browser' && (!playwright || chrome === null)) || (need === 'model' && !keyOk));
    console.log(
      `  ${plugin.name.padEnd(18)} ${suite.replace(`${REPO_ROOT}/`, '')}` +
        `${needs.length === 0 ? '' : `  needs ${needs.join(', ')}`}` +
        `${blocked.length === 0 ? '' : `  (${blocked.join(', ')} unavailable)`}`,
    );
  }

  const hardFailures = checks.filter((check) => !check.ok && !check.soft);
  console.log(hardFailures.length === 0 ? '\nthis machine can run the harness' : '\nthis machine cannot run the harness');
  return hardFailures.length === 0 ? 0 : 2;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));

  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  if (options.doctor) return doctor();

  const plugins = discoverPlugins();
  const targets =
    options.all || options.plugins.length === 0
      ? plugins.filter((plugin) => findSuite(plugin.dir) !== null)
      : options.plugins.map((requested) => {
          const match =
            plugins.find((plugin) => plugin.name === requested) ??
            plugins.find((plugin) => join(plugin.dir, 'package.json') === resolve(requested));
          if (match === undefined) {
            throw new Error(
              `harness-framework: no plugin "${requested}" in ${REPO_ROOT}.\n  known: ${plugins
                .map((plugin) => plugin.name)
                .join(', ')}`,
            );
          }
          return match;
        });

  if (targets.length === 0) {
    console.log('harness-framework: no plugin declares a suite (harness/suite.mjs).');
    return 0;
  }

  const withoutSuite = targets.filter((plugin) => findSuite(plugin.dir) === null);
  for (const plugin of withoutSuite) {
    console.log(`\n=== ${plugin.name} ===\n  skip no harness/suite.mjs in ${plugin.name}/`);
  }

  /** @type {Array<{name: string, ok: boolean, counts: object}>} */
  const runs = [];
  let harnessFailure = false;

  for (const plugin of targets) {
    const suiteFile = findSuite(plugin.dir);
    if (suiteFile === null) continue;
    try {
      const result = await runSuite({
        pluginDir: plugin.dir,
        suiteFile,
        headful: options.headful,
        only: options.only,
        keepInstances: options.keep,
      });
      runs.push({ name: plugin.name, ok: result.ok, counts: result.counts });
    } catch (error) {
      harnessFailure = true;
      console.error(`\n=== ${plugin.name} ===\n  harness error: ${String(error?.stack ?? error)}`);
      runs.push({ name: plugin.name, ok: false, counts: { pass: 0, fail: 1, skip: 0, total: 1 } });
    }
  }

  if (runs.length > 1) {
    console.log('\n=== summary ===');
    for (const run of runs) {
      const { pass, fail, skip } = run.counts;
      console.log(`  ${run.ok ? 'ok  ' : 'FAIL'} ${run.name.padEnd(18)} ${pass} passed, ${fail} failed, ${skip} skipped`);
    }
  }

  const failed = runs.filter((run) => !run.ok);
  if (harnessFailure) return 2;
  return failed.length === 0 ? 0 : 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(`\nharness-framework: ${String(error?.message ?? error)}`);
    if (String(error?.stack ?? '').includes('harness-framework/lib')) console.error(String(error.stack));
    process.exitCode = 2;
  });
