/**
 * Host-plugin harness: run `rebrand/lib/index.js` `apply()` against a stub
 * context and a pristine frontend, and prove it (a) patches, (b) is idempotent,
 * (c) honours `enabled: false`, and (d) never throws when the frontend is
 * unrecognizable.
 *
 * This exercises the exact function the Cordis Loader calls, without booting a
 * profile. The package declares no dependencies and imports nothing from DSH, so
 * a stub context is an honest stand-in here — the real boot is verified
 * separately by loading the bundle into a profile.
 *
 * Usage:
 *   node scripts/check-rebrand-plugin.mjs <pristine-dist>
 *
 * Get a pristine dist with:
 *   npm pack @deepseek-ai/dsh-web-frontend@<version> && tar -xzf <tarball>
 *   node scripts/check-rebrand-plugin.mjs ./package/dist
 */

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { apply } from '../rebrand/lib/index.js';
import { brandCarries, brandKindOf } from '../rebrand/lib/patch-web-brand.mjs';
import { BRAND_ACCENT_PACKAGES, brandFilesOf, installAt } from '../rebrand/lib/resolve-frontend.mjs';

const source = process.argv[2];
if (source === undefined || !existsSync(source)) {
  console.error('usage: node scripts/check-rebrand-plugin.mjs <pristine-dist>');
  process.exit(2);
}

let failures = 0;
/**
 * Record one check.
 *
 * @param {string} label - what was checked.
 * @param {boolean} condition - the result.
 * @param {string} [detail] - context printed on failure.
 */
function ok(label, condition, detail = '') {
  console.log(`${condition ? '  ok  ' : '  FAIL'} ${label}${detail === '' ? '' : ` — ${detail}`}`);
  if (!condition) failures += 1;
}

/**
 * A stub Cordis context that records what the plugin logged.
 *
 * @returns {{lines: string[], logger: Record<string, (line: string) => undefined>}} the stub.
 */
function stubContext() {
  const lines = [];
  const record = (line) => {
    lines.push(String(line));
    return undefined;
  };
  return { lines, logger: { info: record, warn: record, error: record, debug: () => undefined } };
}

/**
 * Copy the pristine dist into a fresh temp directory, in a fake
 * `node_modules/@deepseek-ai` tree. Since DSH 0.3 the brand components live in
 * the sibling `dsh-client-ui-primitives` package, not the frontend bundle, so
 * the sibling bundle is copied too whenever the source tree has one — a
 * dist-only copy of a 0.3 frontend is (correctly) unrecognizable to the
 * patcher. Older fixtures have no sibling and keep the plain layout's
 * behavior through the same paths.
 *
 * @returns {{root: string, dist: string}} the temp root and its dist/.
 */
function freshDist() {
  const root = mkdtempSync(join(tmpdir(), 'rebrand-plugin-'));
  const dist = join(root, '@deepseek-ai', 'dsh-web-frontend', 'dist');
  mkdirSync(dist, { recursive: true });
  cpSync(source, dist, { recursive: true });
  // source is `<…>/@deepseek-ai/dsh-web-frontend/dist` in a real install, or a
  // bare temp dist in verify.mjs's fixture; only the former has siblings.
  // Copy every brand-carrying client package so the fixture exercises the
  // complete rebrand, not just the primitives package.
  const scope = dirname(dirname(source));
  for (const pkg of ['dsh-client-ui-primitives', ...BRAND_ACCENT_PACKAGES]) {
    const src = join(scope, pkg, 'lib', 'client.js');
    if (!existsSync(src)) continue;
    const dest = join(root, '@deepseek-ai', pkg, 'lib', 'client.js');
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(src, dest);
  }
  return { root, dist };
}

console.log('rebrand host plugin');

// (0) the pristine fixture must genuinely need patching.
//
// DSH 0.2.1's own frontend already ships a `HARNESS` wordmark span, so every
// shell-level assertion below (the title, the manifest name) holds on an
// *unpatched* build too. Without this guard the harness passed against a build
// whose whale mark the boot had silently left in place. Only the bundle can
// say whether the work is outstanding.
{
  // The brand-carrying file is the frontend bundle through DSH 0.2 and the
  // primitives client bundle from 0.3; either may be the one that needs work.
  const candidates = brandFilesOf(installAt(source));
  const found = candidates.length > 0;
  ok(
    'the fixture has a bundle the patcher reads',
    found,
    candidates.join(', ') || 'no index-*.js and no primitives sibling',
  );
  if (found) {
    let needsPatch = false;
    for (const file of candidates) {
      try {
        if (brandCarries(brandKindOf(file), readFileSync(file, 'utf8'))) needsPatch = true;
      } catch {
        // A brandless sibling (the 0.3 frontend bundle) simply is not it.
      }
    }
    ok(
      'the fixture still needs patching',
      needsPatch,
      needsPatch ? '' : 'the fixture is already rebranded — it cannot test a patch',
    );
  }
}

// (a) it patches a pristine install.
const first = freshDist();
{
  const ctx = stubContext();
  await apply(ctx, { dist: first.dist, detectServed: false });
  const html = readFileSync(join(first.dist, 'index.html'), 'utf8');
  ok('apply() rebrands a pristine install', html.includes('<title>Harness</title>'), /<title>.*<\/title>/.exec(html)?.[0] ?? '');
  ok('apply() reports the work through the logger', ctx.lines.some((line) => line.includes('rebrand:')), ctx.lines.join(' | '));
}

// (b) a second boot writes nothing.
{
  const before = readFileSync(join(first.dist, 'manifest.webmanifest'), 'utf8');
  const ctx = stubContext();
  await apply(ctx, { dist: first.dist, detectServed: false });
  const after = readFileSync(join(first.dist, 'manifest.webmanifest'), 'utf8');
  ok('apply() is idempotent', before === after);
  ok('apply() stays quiet on an already-patched install', ctx.lines.length === 0, ctx.lines.join(' | '));
}

// (c) enabled: false is a no-op.
{
  const second = freshDist();
  const originalHtml = readFileSync(join(second.dist, 'index.html'), 'utf8');
  const ctx = stubContext();
  await apply(ctx, { dist: second.dist, detectServed: false, enabled: false });
  const html = readFileSync(join(second.dist, 'index.html'), 'utf8');
  ok(
    'enabled: false leaves the frontend alone',
    html === originalHtml,
    'index.html is identical to the pristine install',
  );
  ok('enabled: false says why', ctx.lines.some((line) => line.includes('disabled by config')));
  rmSync(second.root, { recursive: true, force: true });
}

// (d) an unrecognizable frontend is reported, never thrown.
{
  const third = freshDist();
  // Damage the bundle that actually carries the brand, not a decoy beside it.
  // Through DSH 0.2 that is the `index-*.js` the shell names in `index.html`
  // (`bundleIn` reads the hash from there); from 0.3 the brand lives in the
  // primitives client bundle and damaging the frontend bundle changes nothing
  // the patcher reads. Picking the file by "patchBundleText can patch it"
  // keeps this fixture correct when a DSH upgrade moves the brand again — a
  // hardcoded name silently stopped testing the failure path the moment the
  // real bundle sorted ahead of it. Every brand file must be damaged: a
  // brandless sibling alone is expected since 0.3, so the build only becomes
  // unrecognizable when nothing recognizable remains.
  const targets = brandFilesOf(installAt(third.dist));
  if (targets.length === 0) {
    ok('the fixture can identify the referenced bundle', false, 'no brand files found');
  } else {
    for (const target of targets) writeFileSync(target, 'export const nothing = 1;\n');
  }
  const ctx = stubContext();
  let threw = null;
  try {
    await apply(ctx, { dist: third.dist, detectServed: false });
  } catch (error) {
    threw = error;
  }
  ok('apply() does not throw on an unrecognizable bundle', threw === null, threw === null ? '' : String(threw));
  ok('apply() warns instead', ctx.lines.some((line) => line.includes('check(s) failed')), ctx.lines.join(' | '));
  rmSync(third.root, { recursive: true, force: true });
}

rmSync(first.root, { recursive: true, force: true });

console.log('');
if (failures > 0) {
  console.log(`${String(failures)} check(s) failed`);
  process.exit(1);
}
console.log('all checks passed');
