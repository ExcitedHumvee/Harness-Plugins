/**
 * Collect results and report them honestly.
 *
 * Two rules shape this module, both learned from runs that lied:
 *
 *   1. **A test can be skipped, and a skip is not a pass.** When a round needs a
 *      model credential the machine does not have, the honest outcome is
 *      "skipped, here is why" — not a green check that proves nothing.
 *   2. **The summary is machine-readable too.** Findings have to survive the
 *      terminal, so the same run writes JSON that a later agent or a CI job can
 *      read without scraping colored text.
 *
 * @module harness-framework/lib/report
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Outcomes a check can have. */
export const OUTCOME = {
  PASS: 'pass',
  FAIL: 'fail',
  SKIP: 'skip',
};

/**
 * One run's results.
 *
 * Deliberately tiny and synchronous: a check is recorded the moment it is
 * evaluated, so a test that crashes halfway still reports what it had established
 * instead of losing everything.
 */
export class Reporter {
  /**
   * @param {object} options - run identity.
   * @param {string} options.plugin - plugin under test.
   * @param {string} options.dsh - DSH version.
   * @param {string} [options.artifactDir] - where screenshots and the JSON report go.
   */
  constructor({ plugin, dsh, artifactDir, environment }) {
    this.plugin = plugin;
    this.dsh = dsh;
    this.artifactDir = artifactDir;
    this.environment = environment ?? {};
    /** @type {Array<{group: string, label: string, outcome: string, detail: string}>} */
    this.results = [];
    /** @type {string[]} */
    this.pageErrors = [];
    this.startedAt = new Date().toISOString();
    this.group = 'run';
  }

  /** Name the group subsequent checks belong to. */
  enter(group) {
    this.group = group;
    console.log(`\n  ${group}`);
  }

  /**
   * Record one check.
   *
   * @param {string} label - what is being asserted, phrased as the property.
   * @param {boolean} ok - the result.
   * @param {string} [detail] - evidence shown only when it fails.
   * @returns {boolean} the result, so callers can branch on it.
   */
  check(label, ok, detail = '') {
    this.results.push({
      group: this.group,
      label,
      outcome: ok ? OUTCOME.PASS : OUTCOME.FAIL,
      detail: ok ? '' : detail,
    });
    console.log(`    ${ok ? 'ok  ' : 'FAIL'} ${label}${ok || detail === '' ? '' : ` — ${detail}`}`);
    return Boolean(ok);
  }

  /**
   * Record a check that could not run.
   *
   * A skip carries its reason into the summary. Tests downstream of a skip must
   * be skipped too, never asserted as passing against absent data.
   */
  skip(label, reason) {
    this.results.push({ group: this.group, label, outcome: OUTCOME.SKIP, detail: reason });
    console.log(`    skip ${label} — ${reason}`);
    return false;
  }

  /** Record a note that is not a check (evidence, a screenshot path). */
  note(line) {
    console.log(`    ·    ${line}`);
  }

  /** Merge the page's collected errors, once, at the end of the browser phase. */
  addPageErrors(errors) {
    this.pageErrors.push(...errors);
  }

  /** Counts, for the summary line and the JSON. */
  tally() {
    const count = (outcome) => this.results.filter((entry) => entry.outcome === outcome).length;
    return {
      pass: count(OUTCOME.PASS),
      fail: count(OUTCOME.FAIL),
      skip: count(OUTCOME.SKIP),
      total: this.results.length,
    };
  }

  /**
   * Print the summary and write the JSON report.
   *
   * A page error is a failure in its own right: a plugin that throws in a slot is
   * broken even if every assertion about the rest of the page passed. That rule
   * came from a plugin whose cards rendered while it raised on every load, which
   * a results-only summary happily called green.
   *
   * @returns {{ok: boolean, counts: object, reportPath: string | null}} the outcome.
   */
  finish() {
    if (this.pageErrors.length > 0) {
      const unique = [...new Set(this.pageErrors)];
      this.results.push({
        group: 'browser',
        label: 'the page raised no errors',
        outcome: OUTCOME.FAIL,
        detail: unique.slice(0, 5).join(' | '),
      });
      console.log('\n  browser errors:');
      for (const error of unique.slice(0, 10)) console.log(`    ! ${error}`);
    } else if (this.artifactDir !== null && this.hasBrowserChecks()) {
      this.results.push({
        group: 'browser',
        label: 'the page raised no errors',
        outcome: OUTCOME.PASS,
        detail: '',
      });
      console.log('\n  ok   the page raised no errors');
    }

    const counts = this.tally();
    const failed = counts.fail > 0;

    console.log('');
    console.log(`  ${counts.pass} passed, ${counts.fail} failed, ${counts.skip} skipped`);
    if (failed) {
      console.log('\n  failures:');
      for (const entry of this.results.filter((result) => result.outcome === OUTCOME.FAIL)) {
        console.log(`    - [${entry.group}] ${entry.label}${entry.detail === '' ? '' : ` — ${entry.detail}`}`);
      }
    }
    if (counts.skip > 0) {
      console.log('\n  skipped:');
      for (const entry of this.results.filter((result) => result.outcome === OUTCOME.SKIP)) {
        console.log(`    - [${entry.group}] ${entry.label} — ${entry.detail}`);
      }
    }

    let reportPath = null;
    if (this.artifactDir !== null) {
      mkdirSync(this.artifactDir, { recursive: true });
      reportPath = join(this.artifactDir, 'report.json');
      writeFileSync(
        reportPath,
        `${JSON.stringify(
          {
            plugin: this.plugin,
            dsh: this.dsh,
            startedAt: this.startedAt,
            finishedAt: new Date().toISOString(),
            environment: this.environment,
            counts,
            pageErrors: [...new Set(this.pageErrors)],
            results: this.results,
          },
          null,
          2,
        )}\n`,
      );
      console.log(`\n  artifacts: ${this.artifactDir}`);
    }

    return { ok: !failed, counts, reportPath };
  }

  /** Whether any check came from a browser phase (so the page-error rule applies). */
  hasBrowserChecks() {
    return this.results.some((entry) => entry.group === 'browser' || entry.group.startsWith('browser'));
  }
}

/**
 * A tiny assertion helper with a consistent message shape.
 *
 * Kept separate from {@link Reporter#check} because most checks compare values
 * rather than booleans, and the useful part of a failure is the two values.
 *
 * @param {Reporter} reporter - where to record.
 * @param {string} label - the property being asserted.
 * @param {unknown} actual - what was observed.
 * @param {unknown} expected - what was required.
 * @returns {boolean} whether they matched.
 */
export function expectEqual(reporter, label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  return reporter.check(ok ? label : `${label} (got ${JSON.stringify(actual)}, wanted ${JSON.stringify(expected)})`, ok);
}
