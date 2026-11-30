/**
 * Validate every plugin's test suite, statically.
 *
 * `harness-framework/run.mjs` is the real thing, but it needs a DSH install, a
 * browser, and often a model credential. This script is its static half, and it
 * runs on a fresh clone with none of those: it asserts that a suite **loads** and
 * declares rounds the runner can actually execute.
 *
 * The failure it prevents is a suite that was written, committed, and never
 * exercised — its rounds missing a `run`, its `needs` misspelled so a round is
 * silently skipped forever, or its file simply not where discovery looks.
 *
 * It reads no machine state.
 *
 * Usage:
 *   node scripts/check-suites.mjs
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const here = dirname(dirname(fileURLToPath(import.meta.url)));

/** Needs a round may declare. Anything else can only ever be skipped. */
const KNOWN_NEEDS = new Set(['browser', 'model', 'chrome', 'node']);

/** Every plugin directory in this checkout. */
function plugins() {
  const found = [];
  for (const entry of readdirSync(here, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const manifest = join(here, entry.name, 'package.json');
    if (!existsSync(manifest)) continue;
    try {
      const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
      if (pkg.dsh?.bundle === undefined && pkg.dsh?.client === undefined) continue;
      found.push({ name: entry.name, dir: join(here, entry.name) });
    } catch {
      // An unreadable manifest is check-packages' problem, not this script's.
    }
  }
  return found;
}

/** The suite file for a plugin, in discovery order. */
function suiteFile(dir) {
  const candidates = [join(dir, 'harness', 'suite.mjs'), join(dir, 'verify-suite.mjs')];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

let failures = 0;
let checked = 0;

console.log('plugin test suites:');

for (const plugin of plugins()) {
  const file = suiteFile(plugin.dir);
  if (file === null) {
    console.log(`  none ${plugin.name} — no harness/suite.mjs (the harness will skip it)`);
    continue;
  }

  const label = relative(here, file);
  let suite;
  try {
    const mod = await import(pathToFileURL(file).href);
    suite = mod.default ?? mod.suite;
  } catch (error) {
    console.log(`  FAIL ${label} — did not load: ${String(error.message).split('\n')[0]}`);
    failures += 1;
    continue;
  }

  if (suite === undefined || typeof suite !== 'object') {
    console.log(`  FAIL ${label} — must default-export { name, rounds }`);
    failures += 1;
    continue;
  }
  if (!Array.isArray(suite.rounds) || suite.rounds.length === 0) {
    console.log(`  FAIL ${label} — \`rounds\` must be a non-empty array`);
    failures += 1;
    continue;
  }

  const problems = [];
  const seen = new Set();
  for (const round of suite.rounds) {
    if (typeof round.name !== 'string' || round.name.length === 0) {
      problems.push('a round has no name');
      continue;
    }
    if (seen.has(round.name)) problems.push(`round "${round.name}" is declared twice`);
    seen.add(round.name);

    if (typeof round.run !== 'function') problems.push(`round "${round.name}" has no run()`);
    if (round.needs !== undefined) {
      if (!Array.isArray(round.needs)) {
        problems.push(`round "${round.name}" \`needs\` is not an array`);
      } else {
        for (const need of round.needs) {
          if (!KNOWN_NEEDS.has(need)) {
            // Not fatal: the runner skips unknown needs. Worth saying out loud,
            // because that round would be skipped forever and look intentional.
            problems.push(`round "${round.name}" needs unknown capability "${need}" (always skipped)`);
          }
        }
      }
    }
  }

  checked += 1;
  if (problems.length > 0) {
    console.log(`  FAIL ${label}`);
    for (const problem of problems) console.log(`       ${problem}`);
    failures += 1;
    continue;
  }
  const needs = [...new Set(suite.rounds.flatMap((round) => round.needs ?? []))];
  console.log(
    `  ok   ${label}  ${String(suite.rounds.length)} round(s)${needs.length === 0 ? '' : `  needs ${needs.join(', ')}`}`,
  );
}

console.log('');
if (checked === 0) {
  console.log('  note no plugin declares a suite; everything is skipped');
}
console.log(failures === 0 ? `all checks passed (${String(checked)} suite(s))` : `${String(failures)} suite(s) failed`);
process.exit(failures === 0 ? 0 : 1);
