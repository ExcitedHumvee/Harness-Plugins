/**
 * Apply the rebrand to installed `@deepseek-ai/dsh-web-frontend` copies.
 *
 * This is the library half of the rebrand: it resolves which frontend install to
 * patch, patches the bundle and the shell files, and verifies the bytes it is
 * about to write before writing them. Two callers use it:
 *
 *   - `lib/index.js`, the Cordis host plugin, which runs it on every DSH boot so
 *     the rebrand survives a DSH upgrade without anyone re-running a script;
 *   - `apply-rebrand.mjs`, the manual CLI for `--check`, `--all`, `--dist=DIR`,
 *     and rollback-oriented reporting.
 *
 * Two design rules keep a cosmetic patch from becoming an availability problem:
 *
 * 1. **Nothing throws out of here.** A frontend whose build moved its minified
 *    symbols makes the patcher refuse (`precondition failed: …`) — that refusal
 *    is a *result*, not an exception. It is reported as `failed` with the reason
 *    and the GUI still starts.
 * 2. **An already-rebranded install is not re-verified.** Verification is the
 *    expensive part, and running it on every boot to re-derive a conclusion the
 *    files already state would make the plugin a startup cost for no gain.
 *    Pass `redo` to override that when something may have overwritten the files.
 *
 * @module dsh-rebrand/apply
 */

import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import {
  brandCarries,
  brandIsPatched,
  brandKindOf,
  patchBrandFile,
  patchBrandText,
} from './patch-web-brand.mjs';
import {
  NEUTRAL_MARK_SVG,
  faviconNames,
  neutralIconBytes,
  patchIndexHtml,
  patchManifest,
  patchShell,
  pngIconNames,
} from './patch-web-shell.mjs';
import { brandFilesOf, detectServedInstalls, frontendInstalls, installAt } from './resolve-frontend.mjs';
import { integrityForBrandKind, verifyBrandText, verifyShell } from './verify-web-brand.mjs';

/** The document/app name the rebrand installs. */
export { APP_NAME } from './patch-web-shell.mjs';

/**
 * Read one shell artifact out of an install, or null when it is absent.
 *
 * @param {string} dist - a frontend `dist` directory.
 * @param {string} name - the file name inside it.
 * @returns {string|null} the file's text, or null.
 */
function readIfPresent(dist, name) {
  const file = join(dist, name);
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

/**
 * Read every favicon a frontend ships, in the patcher's own order.
 *
 * The shell links more than one favicon (`favicon.svg` in light mode,
 * `favicon-dark.svg` in dark mode), so "is this install rebranded" and "what
 * would the patch produce" both have to cover the whole set — reading only
 * `favicon.svg` reports an install as done while the whale is still the dark
 * icon.
 *
 * @param {string} dist - a frontend `dist` directory.
 * @returns {{name: string, text: string|null}[]} one entry per favicon file.
 */
function readFavicons(dist) {
  return faviconNames(dist).map((name) => ({ name, text: readIfPresent(dist, name) }));
}

/**
 * Read every PNG shell icon the HTML/manifest reference.
 *
 * @param {string} dist - a frontend `dist` directory.
 * @param {string|null} html - index.html text.
 * @param {string|null} manifest - manifest text.
 * @returns {{name: string, buffer: Buffer|null}[]} one entry per referenced icon.
 */
function readPngIcons(dist, html, manifest) {
  return pngIconNames(dist, html, manifest).map((name) => {
    const file = join(dist, name);
    return { name, buffer: existsSync(file) ? readFileSync(file) : null };
  });
}

/**
 * Whether an icon's bytes are this rebrand's neutral mark.
 *
 * @param {string} name - icon file name.
 * @param {Buffer|null} buffer - current icon bytes.
 * @returns {boolean} true when the icon is the neutral mark.
 */
function isNeutralIcon(name, buffer) {
  const expected = neutralIconBytes(name);
  return buffer !== null && expected !== null && buffer.equals(expected);
}

/**
 * Preview the post-patch icon set for `--check`: a present non-neutral icon
 * becomes the neutral mark; a missing one stays missing so verification fails.
 *
 * @param {{name: string, buffer: Buffer|null}[]} icons - current icons.
 * @returns {{name: string, buffer: Buffer|null}[]} icons as they would be after patching.
 */
function previewPngIcons(icons) {
  return icons.map(({ name, buffer }) => {
    if (buffer === null) return { name, buffer: null };
    if (isNeutralIcon(name, buffer)) return { name, buffer };
    const expected = neutralIconBytes(name);
    return { name, buffer: expected ?? buffer };
  });
}

/**
 * Whether every artifact in an install already carries this rebrand.
 *
 * Cheap on purpose: it reads the same bytes the patchers would read, but never
 * re-derives the bundle's element tree.
 *
 * @param {{dist: string, bundle: string|null}} install - a discovered install.
 * @returns {boolean} true when nothing is left to do.
 */
export function isAlreadyPatched(install) {
  const files = brandFilesOf(install);
  if (files.length === 0) return false;

  // Every brand file must be settled: the artwork must be gone, and a file
  // that used to carry artwork must carry our neutral replacement. At least
  // one file must actually be patched — an install where everything is
  // brandless and nothing is patched is unrecognizable, not rebranded.
  let sawPatchedBrand = false;
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    const kind = brandKindOf(file);
    if (brandCarries(kind, text)) return false;
    if (brandIsPatched(kind, text)) sawPatchedBrand = true;
  }
  if (!sawPatchedBrand) return false;

  const html = readIfPresent(install.dist, 'index.html');
  const manifest = readIfPresent(install.dist, 'manifest.webmanifest');
  const favicons = readFavicons(install.dist);
  const icons = readPngIcons(install.dist, html, manifest);

  const htmlDone = html === null || !html.includes('DeepSeek');
  const manifestDone = manifest === null || (() => {
    try {
      const parsed = JSON.parse(manifest);
      return parsed.name === 'Harness' && parsed.short_name === 'Harness';
    } catch {
      return false;
    }
  })();
  const faviconDone = favicons.every(({ text }) => text === null || text.includes('harness-mark-bg'));
  const iconsDone = icons.every(({ name, buffer }) => isNeutralIcon(name, buffer));

  return htmlDone && manifestDone && faviconDone && iconsDone;
}

/**
 * Plan one install, turning a refusal into a report instead of an exception.
 *
 * @param {{dist: string, bundle: string|null}} install - a discovered install.
 * @returns {{checks: {label: string, ok: boolean, detail: string}[], status: string, detail: string, alreadyPatched: boolean}} the plan.
 */
export function planInstall(install) {
  // A bundle the patcher cannot even classify is not "already patched"; the
  // guarded block below is what reports why.
  let alreadyPatched = false;
  try {
    alreadyPatched = isAlreadyPatched(install);
  } catch {
    alreadyPatched = false;
  }
  const checks = [];
  let status = alreadyPatched ? 'already-patched' : 'would-patch';
  let detail = '';

  const files = brandFilesOf(install);
  if (files.length === 0) {
    return {
      checks: [{ label: 'bundle found', ok: false, detail: 'no index-*.js in dist/assets' }],
      status: 'unpatchable',
      detail: 'no index-*.js in dist/assets',
      alreadyPatched: false,
    };
  }

  try {
    let sawBrand = false;
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      const kind = brandKindOf(file);
      if (brandCarries(kind, text)) {
        sawBrand = true;
        const result = patchBrandText(kind, text);
        if (result.detail !== undefined && result.detail !== '') detail = result.detail;
        checks.push(...verifyBrandText(kind, result.source, { integrity: integrityForBrandKind(kind) }));
      } else if (brandIsPatched(kind, text)) {
        sawBrand = true;
        checks.push(...verifyBrandText(kind, text, { integrity: integrityForBrandKind(kind) }));
      } else {
        // Brandless in this build: this file's role carries no brand artwork
        // here (the artwork may live in a sibling client package). Fine —
        // provided some brand file is patchable; that is enforced after the loop.
        checks.push({
          label: `${basename(file)} carries no brand geometry`,
          ok: true,
          detail: 'nothing to patch in this file',
        });
      }
    }
    if (!sawBrand) {
      // No file carries the brand and none is patched: this is not a build
      // whose brand moved — it is a build the patcher cannot recognize.
      return {
        checks: [
          ...checks,
          {
            label: 'patch could be derived',
            ok: false,
            detail: 'anchor missing: whale path — this frontend build has no DeepSeek whale lockup to rebrand',
          },
        ],
        status: 'failed',
        detail: 'anchor missing: whale path — this frontend build has no DeepSeek whale lockup to rebrand',
        alreadyPatched: false,
        recognizable: false,
      };
    }

    const html = readIfPresent(install.dist, 'index.html');
    const manifest = readIfPresent(install.dist, 'manifest.webmanifest');
    const favicons = readFavicons(install.dist);
    const icons = readPngIcons(install.dist, html, manifest);
    const shell = patchShell(install, { checkOnly: true });
    if (shell.status === 'would-patch') status = 'would-patch';

    checks.push(
      ...verifyShell({
        html: html === null ? null : patchIndexHtml(html).text,
        manifest: manifest === null ? null : patchManifest(manifest).text,
        // Preview the post-patch state: each unpatched favicon becomes the mark
        // the patcher would write, exactly as the bundle half substitutes its
        // rewritten source above.
        favicons: favicons.map(({ name, text }) => ({
          name,
          text: text !== null && !text.includes('harness-mark-bg') ? NEUTRAL_MARK_SVG : text,
        })),
        icons: previewPngIcons(icons),
      }),
    );
  } catch (error) {
    // An anchor mismatch, an unparseable manifest, a half-written bundle: the
    // patcher refuses rather than corrupting the build. Report the refusal.
    return {
      checks: [...checks, { label: 'patch could be derived', ok: false, detail: error instanceof Error ? error.message : String(error) }],
      status: 'failed',
      detail: error instanceof Error ? error.message : String(error),
      alreadyPatched: false,
      recognizable: false,
    };
  }

  if (checks.some((entry) => !entry.ok)) status = 'failed';
  return { checks, status, detail, alreadyPatched };
}

/**
 * Choose which installs to patch.
 *
 * The order matters on a machine with several copies: the profile's copy is
 * scanned first, and when a server answers, only the copies whose bundle bytes
 * match what it serves are targeted. Patching a copy nobody serves would look
 * like a rebrand that silently did nothing.
 *
 * @param {{all?: boolean, dist?: string|null, detectServed?: boolean, log?: (line: string) => void}} [options] - selection options.
 * @returns {Promise<{targets: {dist: string, bundle: string|null}[], installs: {dist: string}[]}>} the targets and everything found.
 */
export async function resolveTargets(options = {}) {
  const { all = false, dist = null, detectServed = true, log = () => {} } = options;
  const installs = frontendInstalls();

  if (dist !== null) return { targets: [installAt(dist)], installs };
  if (installs.length === 0) return { targets: [], installs };
  if (all) return { targets: installs, installs };

  if (detectServed) {
    const served = await detectServedInstalls(installs);
    if (served !== null) {
      const targets = installs.filter((install) => served.dists.includes(install.dist));
      log(`served over HTTP (${served.servedUrl}): ${String(targets.length)} matching install(s)`);
      for (const install of targets) log(`  ${install.dist}`);
      return { targets, installs };
    }
  }

  // Boot-time fallback: the probe runs before this very server is listening,
  // so at boot it normally finds nothing to match. Picking the first
  // discovered install would then re-target the profile's old copy — already
  // rebranded, quietly skipped — and leave a freshly upgraded install (the
  // common case that brought us here) unpatched until someone ran the CLI.
  // Prefer the first install that still needs the work; when every install
  // is already rebranded, the first discovered is the quiet no-op it was.
  const pending = installs.find((install) => {
    try {
      return !isAlreadyPatched(install);
    } catch {
      return true; // unclassifiable counts as pending: planInstall will report it
    }
  });
  const target = pending ?? installs[0];
  log(
    `could not match a running server; using ${pending === undefined ? 'the first discovered' : 'the first not-yet-rebranded'} install: ${target.dist}`,
  );
  return { targets: [target], installs };
}

/**
 * Apply the rebrand to the selected installs.
 *
 * @param {{all?: boolean, dist?: string|null, check?: boolean, redo?: boolean, detectServed?: boolean, log?: (line: string) => void}} [options] - apply options; `redo` re-applies even when the install already looks rebranded, `check` reports without writing.
 * @returns {Promise<{status: string, failures: number, results: {dist: string, status: string, detail: string}[], untouched: {dist: string}[]}>} the outcome.
 */
export async function applyRebrand(options = {}) {
  const { check = false, redo = false, log = () => {} } = options;
  const { targets, installs } = await resolveTargets(options);

  if (targets.length === 0) {
    return { status: 'no-frontend', failures: 0, results: [], untouched: [] };
  }

  const results = [];
  let failures = 0;

  for (const install of targets) {
    const plan = planInstall(install);

    if (check) {
      const failed = plan.checks.filter((entry) => !entry.ok);
      failures += failed.length;
      log(`install: ${install.dist}`);
      log(`  status: ${plan.status}`);
      if (plan.detail !== '' && plan.status === 'failed') log(`  reason: ${plan.detail}`);
      for (const entry of plan.checks) {
        log(entry.ok ? `  ok   ${entry.label}` : `  FAIL ${entry.label}${entry.detail === '' ? '' : ` — ${entry.detail}`}`);
      }
      results.push({ dist: install.dist, status: plan.status, detail: plan.detail });
      continue;
    }

    // Nothing to do: skip quietly, without re-reading the bundle's element tree.
    if (plan.alreadyPatched && !redo) {
      results.push({ dist: install.dist, status: 'already-patched', detail: 'already rebranded' });
      continue;
    }

    if (plan.status === 'unpatchable') {
      failures += 1;
      log(`install: ${install.dist}`);
      log('  FAIL no patchable bundle was found');
      results.push({ dist: install.dist, status: 'unpatchable', detail: plan.detail });
      continue;
    }

    if (plan.recognizable === false) {
      // The patch could not even be derived for this build: patching would
      // mean guessing, so refuse — loudly — and leave the install untouched.
      failures += 1;
      log(`install: ${install.dist}`);
      log(`  FAIL ${plan.detail}`);
      results.push({ dist: install.dist, status: 'failed', detail: plan.detail });
      continue;
    }

    log(`install: ${install.dist}`);
    try {
      const brandResults = [];
      for (const file of brandFilesOf(install)) {
        const text = readFileSync(file, 'utf8');
        const kind = brandKindOf(file);
        if (brandCarries(kind, text)) {
          brandResults.push(patchBrandFile(file));
        } else if (brandIsPatched(kind, text)) {
          brandResults.push({ path: file, status: 'already-patched', detail: 'nothing to do' });
        } else {
          brandResults.push({ path: file, status: 'skipped', detail: 'no brand geometry in this build' });
        }
      }
      const shell = patchShell(install);
      for (const brand of brandResults) {
        log(`  brand: ${brand.status} — ${brand.path}: ${brand.detail}`);
      }
      log(`  shell: ${shell.status} — ${shell.detail}`);

      const checks = [];
      for (const file of brandFilesOf(install)) {
        const text = readFileSync(file, 'utf8');
        const kind = brandKindOf(file);
        if (brandCarries(kind, text) || brandIsPatched(kind, text)) {
          // Still carrying brand after patching: the writes above did not
          // stick (or this file was never patched) — verify and report.
          checks.push(...verifyBrandText(kind, text, { integrity: integrityForBrandKind(kind) }));
        }
      }
      const html = readIfPresent(install.dist, 'index.html');
      const manifest = readIfPresent(install.dist, 'manifest.webmanifest');
      checks.push(
        ...verifyShell({
          html,
          manifest,
          favicons: readFavicons(install.dist),
          icons: readPngIcons(install.dist, html, manifest),
        }),
      );
      for (const entry of checks) {
        if (!entry.ok) failures += 1;
        log(entry.ok ? `  ok   ${entry.label}` : `  FAIL ${entry.label}${entry.detail === '' ? '' : ` — ${entry.detail}`}`);
      }

      const brandDetail = brandResults.map((brand) => `${basename(brand.path)}: ${brand.detail}`).join('; ');
      results.push({ dist: install.dist, status: 'patched', detail: `${brandDetail}; ${shell.detail}` });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      failures += 1;
      log(`  FAIL ${reason}`);
      results.push({ dist: install.dist, status: 'failed', detail: reason });
    }
  }

  const untouched = installs.filter((install) => !targets.includes(install));
  return { status: failures > 0 ? 'failed' : check ? 'checked' : 'applied', failures, results, untouched };
}
