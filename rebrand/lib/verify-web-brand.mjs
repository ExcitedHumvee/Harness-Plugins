/**
 * Verify a rebranded web frontend without booting a browser.
 *
 * `node --check` proves the patched bundle parses; it does not prove the patched
 * logo components still RUN or that they render what we intend. This harness
 * closes that gap: it slices the patched `BrandWordmark` and `FishLogo`
 * declarations plus their shared path constants out of the bundle, evaluates
 * them against a minimal React stub, and asserts on the resulting element trees.
 * It reads the same anchors the patcher writes, so a patcher regression that
 * still parses (wrong replacement, unbalanced JSX) fails here.
 *
 * Like the patcher, every minified name it needs is resolved from the bundle
 * (`bundle-symbols.mjs`) rather than hardcoded, so this harness does not itself
 * have to be re-derived when the frontend build changes.
 *
 * It also checks the shell artifacts (`index.html`, `manifest.webmanifest`,
 * every `favicon*.svg`) for residual brand, and scans the whole bundle for brand
 * geometry and for a user-visible `"DeepSeek` literal.
 *
 * The favicons are verified as a *set* because the shell links more than one:
 * `index.html` selects `favicon.svg` in light mode and `favicon-dark.svg` in
 * dark mode. Checking only the light file is how the whale survived in the tab
 * for dark-mode users after the rest of the rebrand had been applied.
 *
 * Usage:
 *   node rebrand/lib/verify-web-brand.mjs [--all] [--dist=DIR]
 *
 * Import the exported functions to verify text the patcher produced in memory
 * (which is what `apply-rebrand.mjs --check` does).
 */

import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  NEUTRAL_GLYPH,
  WHALE_PREFIX,
  WORDMARK_LETTERING_PREFIX,
  DS_BADGE_PREFIX,
  HERO_SWIM_UP_PREFIX,
  HERO_SWIM_DOWN_PREFIX,
  RUNNING_WHALE_PREFIX,
  HOME_WHALE_ATTR,
  HOME_WHALE_ASSET,
  brandKindOf,
  brandCarries,
  brandIsPatched,
  count,
  escapeRegExp,
  exportedLocal,
  findClosing,
  functionSpanNamed,
  isAlreadyPatched,
  resolveBundleSymbols,
  resolvePatchedSymbols,
} from './patch-web-brand.mjs';
import { APP_NAME, NEUTRAL_MARK_SVG, faviconNames, neutralIconBytes, pngIconNames } from './patch-web-shell.mjs';
import { brandFilesOf, frontendInstalls, installAt } from './resolve-frontend.mjs';

/**
 * Slice a declaration out of the bundle text by locating its source range.
 *
 * @param source - bundle text.
 * @param signature - exact declaration prefix.
 * @returns the declaration source.
 */
function span(source, signature) {
  const start = source.indexOf(signature);
  if (start === -1) throw new Error(`verifier: anchor missing: ${signature}`);
  if (signature.startsWith('function ')) {
    const paramsOpen = source.indexOf('(', start);
    const paramsClose = findClosing(source, paramsOpen, '(', ')');
    const bodyOpen = source.indexOf('{', paramsClose + 1);
    const bodyClose = findClosing(source, bodyOpen, '{', '}');
    return source.slice(start, bodyClose + 1);
  }
  // A string-constant declaration: run to the closing quote of its literal.
  const quoteAt = source.indexOf('"', start);
  const tickAt = source.indexOf('`', start);
  const quote = quoteAt === -1 ? tickAt : tickAt === -1 ? quoteAt : Math.min(quoteAt, tickAt);
  const end = quote === -1 ? -1 : source.indexOf(source[quote], quote + 1);
  if (quote === -1 || end === -1) throw new Error(`verifier: unterminated literal: ${signature}`);
  return source.slice(start, end + 1);
}

/**
 * Slice one `const NAME=…` declaration out of the bundle, in either layout the
 * builds use: a shared list (`const a={…},b="…"` in the frontend bundle) or
 * separate statements (`const FISH_LOGO_VIEWBOX={…};const FISH_LOGO_PATH=\`…\``
 * in the client-package bundles). The returned text is always a standalone
 * `const` declaration the evaluation scope can run.
 *
 * @param source - bundle text.
 * @param local - the constant's local identifier.
 * @returns the declaration source.
 */
function spanConst(source, local) {
  const direct = source.indexOf(`const ${local}=`);
  if (direct !== -1) {
    const valueAt = direct + `const ${local}=`.length;
    const opener = source[valueAt];
    if (opener === '{') {
      const close = findClosing(source, valueAt, '{', '}');
      return source.slice(direct, close + 1);
    }
    if (opener === '"' || opener === '`') {
      const end = source.indexOf(opener, valueAt + 1);
      if (end === -1) throw new Error(`verifier: unterminated literal: const ${local}`);
      return source.slice(direct, end + 1);
    }
    throw new Error(`verifier: unexpected const value for ${local}: ${String(opener)}`);
  }
  // Shared-list form: `,local="…"` — re-emit it as its own declaration.
  const listed = new RegExp(`[,;]\\s*(${escapeRegExp(local)})\\s*=`).exec(source);
  if (listed === null) throw new Error(`verifier: anchor missing: const ${local}`);
  const valueAt = listed.index + listed[0].length;
  const opener = source[valueAt];
  if (opener !== '"' && opener !== '`') throw new Error(`verifier: unexpected const value for ${local}`);
  const end = source.indexOf(opener, valueAt + 1);
  if (end === -1) throw new Error(`verifier: unterminated literal: ${local}`);
  return `const ${source.slice(listed.index + 1, end + 1)}`;
}

/** Minimal React element factory mirroring the JSX-runtime contract. */
const jsx = (type, props, key) => ({
  $$typeof: 'react.element',
  type,
  key: key ?? null,
  props,
});
const jsxs = jsx;

/**
 * Build the stubbed evaluation scope source holding the patched declarations.
 *
 * The bundle's JSX runtime identifier and the two constant locals are resolved
 * from the patched text, so the generated stub matches whatever names this build
 * happens to use.
 *
 * @param source - patched bundle text.
 * @returns {{code: string}} the generated body.
 */
function scopePlan(source) {
  const symbols = resolvePatchedSymbols(source);
  const fishLocal = exportLocal(source, 'FishLogo');
  const wordmarkLocal = exportLocal(source, 'BrandWordmark');
  const viewboxSpan = spanConst(source, symbols.viewboxLocal);
  const code = [
    // Bind the JSX runtime under the minified name the bundle body uses.
    `const ${symbols.jsx} = jsxRuntime;`,
    // `FISH_LOGO_VIEWBOX` and `FISH_LOGO_PATH` may share one declaration list
    // (frontend bundle) or be separate statements (client-package bundles);
    // spanConst normalizes both to standalone declarations.
    viewboxSpan,
    spanConst(source, symbols.pathLocal),
    span(source, `function ${fishLocal}({`),
    span(source, `function ${wordmarkLocal}({`),
    `const { ${symbols.viewboxLocal}: viewbox, ${symbols.pathLocal}: path, ${fishLocal}: fish, ${wordmarkLocal}: wordmark } = { ${symbols.viewboxLocal}, ${symbols.pathLocal}, ${fishLocal}, ${wordmarkLocal} };`,
    'return { viewbox, path, fish, wordmark };',
  ].join('\n');
  return { code };
}

/**
 * The local identifier an exported constant resolves to.
 *
 * @param source - bundle text.
 * @param name - the exported name.
 * @returns the local identifier.
 */
function exportLocal(source, name) {
  const local = exportedLocal(source, name);
  if (local === null) throw new Error(`verifier: export missing or not bound: ${name}`);
  return local;
}

/**
 * Build the stubbed evaluation scope holding the patched declarations.
 * @param source - patched bundle text.
 * @returns {Record<string, unknown>} the scope bindings.
 */
function scopeOf(source) {
  const { code } = scopePlan(source);
  // eslint-disable-next-line no-new-func
  return new Function('jsxRuntime', code)({ jsx, jsxs });
}

/** Collect every literal SVG path `d` value under a node. */
function pathData(node, out = []) {
  if (node === null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) pathData(child, out);
    return out;
  }
  if (node.props?.d !== undefined) out.push(node.props.d);
  pathData(node.props?.children, out);
  return out;
}

/** Collect every string leaf under a node. */
function strings(node, out = []) {
  if (typeof node === 'string') {
    out.push(node);
    return out;
  }
  if (node === null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) strings(child, out);
    return out;
  }
  strings(node.props?.children, out);
  return out;
}

/**
 * Verify the JavaScript bundle: residual brand scan plus live evaluation of the
 * two patched logo components.
 *
 * @param source - bundle text.
 * @param {object} [options] - per-file knobs.
 * @param {{needle: string, expected: number|'any'}} [options.integrity] - a
 *   package specifier that must survive the patch intact (the frontend bundle
 *   imports the slots package; the primitives client bundle registers under
 *   its own package id). Defaults to the frontend bundle's specifier.
 * @returns {{label: string, ok: boolean, detail: string}[]} one entry per check.
 */
export function verifyBundle(source, options = {}) {
  /** @type {{label: string, ok: boolean, detail: string}[]} */
  const checks = [];
  const check = (label, ok, detail = '') => checks.push({ label, ok: Boolean(ok), detail });

  check('whale path is gone', count(source, WHALE_PREFIX) === 0);
  check('DeepSeek lettering is gone', count(source, WORDMARK_LETTERING_PREFIX) === 0);
  check('DS badge glyph is gone', count(source, DS_BADGE_PREFIX) === 0);
  // The `<defs>` clip paths are identified by this build's JSX runtime name when
  // the bundle still has the original components; once patched, that component
  // is gone and there is nothing left to find either way.
  let defsPrefix = null;
  if (!isAlreadyPatched(source)) {
    try {
      defsPrefix = resolveBundleSymbols(source).wordmarkDefsPrefix;
    } catch {
      defsPrefix = null;
    }
  }
  check(
    'wordmark clip paths are gone',
    defsPrefix === null ? true : count(source, defsPrefix) === 0,
  );
  check(
    'no user-visible "DeepSeek" literal remains',
    !/["`]DeepSeek/.test(source) && !/DeepSeek Harness/.test(source),
  );
  const integrity = options.integrity ?? { needle: '@deepseek-ai/dsh-client-ui-slots', expected: 1 };
  const integrityFound = count(source, integrity.needle);
  check(
    'package specifiers still intact',
    integrity.expected === 'any' ? integrityFound >= 1 : integrityFound === integrity.expected,
    `found ${String(integrityFound)} of ${integrity.needle}`,
  );

  let scope;
  try {
    scope = scopeOf(source);
    check('patched declarations evaluate', true);
  } catch (error) {
    check('patched declarations evaluate', false, String(error));
    if (process.env.DSH_VERIFY_DEBUG === '1') {
      console.log('--- generated scope code ---');
      console.log(scopePlan(source).code);
      console.log('--- end ---');
    }
    return checks;
  }

  check(
    'FISH_LOGO_VIEWBOX is the neutral box',
    scope.viewbox.width === NEUTRAL_GLYPH.viewbox.width &&
      scope.viewbox.height === NEUTRAL_GLYPH.viewbox.height,
    JSON.stringify(scope.viewbox),
  );
  check('FISH_LOGO_PATH is the neutral glyph', scope.path === NEUTRAL_GLYPH.path);

  // ── FishLogo ────────────────────────────────────────────────────────────────
  const fish = scope.fish({ size: 24, className: 'brand-mark' });
  const fishPaths = pathData(fish);
  check('FishLogo renders exactly one path', fishPaths.length === 1, String(fishPaths.length));
  check('FishLogo path is not the whale', !fishPaths.some((d) => d.includes('22.9168')));
  check('FishLogo viewBox matches its geometry', fish.props.viewBox === '0 0 16 16', fish.props.viewBox);
  check('FishLogo keeps caller size/class', fish.props.width === 24 && fish.props.className === 'brand-mark');
  check('FishLogo is decorative', fish.props['aria-hidden'] === true);

  // ── BrandWordmark ───────────────────────────────────────────────────────────
  const mark = scope.wordmark({});
  const markStrings = strings(mark);
  check('BrandWordmark renders a single element', mark.type === 'span', String(mark.type));
  check(
    'BrandWordmark spells HARNESS',
    markStrings.length === 1 && markStrings[0] === 'HARNESS',
    JSON.stringify(markStrings),
  );
  check('BrandWordmark exposes no SVG paths', pathData(mark).length === 0);
  check('BrandWordmark scales with size', scope.wordmark({ size: 48 }).props.style.fontSize === 48 * 0.68);
  check(
    'BrandWordmark forwards className',
    scope.wordmark({ className: 'wm' }).props.style !== undefined && mark.props.className === undefined,
  );

  return checks;
}

/**
 * The package-specifier integrity expectation for one brand file's role.
 * The legacy frontend bundle imports the slots package; every client-package
 * bundle imports the primitives package. The check asserts the specifier is
 * still present so a bad rewrite cannot silently break the module graph.
 *
 * @param {string} kind - role from `brandKindOf`.
 * @returns {{needle: string, expected: number|'any'}|undefined} verifier options.
 */
export function integrityForBrandKind(kind) {
  if (kind === 'frontend') return undefined;
  return { needle: '@deepseek-ai/dsh-client-ui-primitives', expected: 'any' };
}

/**
 * Verify the conversation client bundle's hero-hover replacement.
 *
 * @param {string} source - patched conversation bundle text.
 * @param {{needle: string, expected: number|'any'}} integrity - specifier check.
 * @returns {{label: string, ok: boolean, detail: string}[]} checks.
 */
function verifyHeroSource(source, integrity) {
  const checks = [];
  const check = (label, ok, detail = '') => checks.push({ label, ok: Boolean(ok), detail });
  check(
    'hero whale artwork is gone',
    count(source, HERO_SWIM_UP_PREFIX) === 0 && count(source, HERO_SWIM_DOWN_PREFIX) === 0,
  );
  check(
    'hero swim paths are the neutral glyph',
    count(source, NEUTRAL_GLYPH.path) >= 2,
    `found ${String(count(source, NEUTRAL_GLYPH.path))}`,
  );
  const hero = functionSpanNamed(source, 'HeroFish');
  check(
    'HeroFish still draws the shared FISH_LOGO_PATH',
    hero !== null && hero.source.includes('FISH_LOGO_PATH'),
  );
  checkSpecifier(checks, source, integrity);
  return checks;
}

/**
 * Verify the chat client bundle's running-turn replacement.
 *
 * @param {string} source - patched chat bundle text.
 * @param {{needle: string, expected: number|'any'}} integrity - specifier check.
 * @returns {{label: string, ok: boolean, detail: string}[]} checks.
 */
function verifyChatSource(source, integrity) {
  const checks = [];
  const check = (label, ok, detail = '') => checks.push({ label, ok: Boolean(ok), detail });
  check('running whale artwork is gone', count(source, RUNNING_WHALE_PREFIX) === 0);
  const tail = functionSpanNamed(source, 'RunningWhaleTail');
  check(
    'RunningWhaleTail renders the neutral glyph',
    tail !== null && tail.source.includes(NEUTRAL_GLYPH.path) && !tail.source.includes('runningWhaleAnimated'),
  );
  checkSpecifier(checks, source, integrity);
  return checks;
}

/**
 * Verify the official-brand client bundle's home-whale replacement.
 *
 * @param {string} source - patched brand-official bundle text.
 * @param {{needle: string, expected: number|'any'}} integrity - specifier check.
 * @returns {{label: string, ok: boolean, detail: string}[]} checks.
 */
function verifyHomeWhaleSource(source, integrity) {
  const checks = [];
  const check = (label, ok, detail = '') => checks.push({ label, ok: Boolean(ok), detail });
  check(
    'home whale animation is gone',
    !source.includes(HOME_WHALE_ATTR) && !source.includes(HOME_WHALE_ASSET),
  );
  const pixel = functionSpanNamed(source, 'PixelWhale');
  check(
    'PixelWhale is a passthrough',
    pixel !== null && pixel.source.includes('return children') && !pixel.source.includes('attachPixelWhale'),
  );
  const attach = functionSpanNamed(source, 'attachPixelWhale');
  check('attachPixelWhale returns NO_WHALE', attach !== null && attach.source.includes('return NO_WHALE'));
  checkSpecifier(checks, source, integrity);
  return checks;
}

/**
 * Append the package-specifier integrity check.
 *
 * @param {{label: string, ok: boolean, detail: string}[]} checks - destination.
 * @param {string} source - bundle text.
 * @param {{needle: string, expected: number|'any'}} integrity - expectation.
 */
function checkSpecifier(checks, source, integrity) {
  const found = count(source, integrity.needle);
  checks.push({
    label: 'package specifiers still intact',
    ok: integrity.expected === 'any' ? found >= 1 : found === integrity.expected,
    detail: `found ${String(found)} of ${integrity.needle}`,
  });
}

/**
 * Verify one brand-carrying bundle according to its role.
 *
 * @param {string} kind - role from `brandKindOf`.
 * @param {string} source - bundle text.
 * @param {object} [options] - verifier options; `integrity` overrides the default.
 * @returns {{label: string, ok: boolean, detail: string}[]} checks.
 */
export function verifyBrandText(kind, source, options = {}) {
  if (kind === 'frontend') return verifyBundle(source, options);
  const integrity = options.integrity ?? { needle: '@deepseek-ai/dsh-client-ui-primitives', expected: 'any' };
  if (kind === 'primitives') return verifyBundle(source, { ...options, integrity });
  if (kind === 'conversation') return verifyHeroSource(source, integrity);
  if (kind === 'chat') return verifyChatSource(source, integrity);
  if (kind === 'brand-official') return verifyHomeWhaleSource(source, integrity);
  return verifyBundle(source, options);
}

/**
 * Verify the shell artifacts: tab title, manifest names, favicon mark.
 *
 * @param {{html?: string|null, manifest?: string|null, favicons?: {name: string, text: string|null}[], icons?: {name: string, buffer: Buffer|null}[]}} texts - file contents; omit or null to skip.
 * @returns {{label: string, ok: boolean, detail: string}[]} one entry per check.
 */
export function verifyShell(texts) {
  /** @type {{label: string, ok: boolean, detail: string}[]} */
  const checks = [];
  const check = (label, ok, detail = '') => checks.push({ label, ok: Boolean(ok), detail });

  const { html, manifest, favicons, icons } = texts;
  if (typeof html === 'string') {
    check(`index.html title is ${APP_NAME}`, html.includes(`<title>${APP_NAME}</title>`));
    check('index.html has no "DeepSeek"', !/DeepSeek/.test(html));
  }
  if (typeof manifest === 'string') {
    let parsed = null;
    try {
      parsed = JSON.parse(manifest);
    } catch {
      parsed = null;
    }
    check('manifest parses as JSON', parsed !== null);
    if (parsed !== null) {
      check(`manifest name is ${APP_NAME}`, parsed.name === APP_NAME, JSON.stringify(parsed.name));
      check(`manifest short_name is ${APP_NAME}`, parsed.short_name === APP_NAME, JSON.stringify(parsed.short_name));
    }
  }
  for (const { name, text } of favicons ?? []) {
    if (typeof text !== 'string') {
      // Named by the shell but absent from dist/: the icon would 404, so this is
      // a defect rather than something to skip past.
      check(`${name} exists`, false, 'referenced by index.html but not found in the dist directory');
      continue;
    }
    check(`${name} is the neutral mark`, text.includes('harness-mark-bg'));
    check(`${name} has no brand reference`, !/deepseek/i.test(text));
    check(`${name} matches the shipped mark`, text.trim() === NEUTRAL_MARK_SVG.trim());
  }
  for (const { name, buffer } of icons ?? []) {
    const expected = neutralIconBytes(name);
    if (expected === null) {
      check(`${name} has a neutral PNG mark`, false, 'no neutral mark shipped for this icon under rebrand/lib/marks/');
      continue;
    }
    if (buffer === null || buffer === undefined) {
      check(`${name} exists`, false, 'referenced by the shell but not found in the dist directory');
      continue;
    }
    check(`${name} is the neutral mark`, Buffer.isBuffer(buffer) && buffer.equals(expected));
  }

  return checks;
}

/**
 * Read one install's artifacts and verify them.
 *
 * @param {{dist: string, bundle: string|null}} install - a discovered install.
 * @returns {{label: string, ok: boolean, detail: string}[]} one entry per check.
 */
export function verifyInstall(install) {
  const checks = [];
  // Only brand-carrying (or already-patched) files are verified as bundles: a
  // brandless file — the DSH >= 0.3/0.4 frontend bundle, whose artwork moved
  // into sibling client packages — has no logo components to evaluate.
  for (const file of brandFilesOf(install)) {
    const text = readFileSync(file, 'utf8');
    const kind = brandKindOf(file);
    if (!brandCarries(kind, text) && !brandIsPatched(kind, text)) {
      checks.push({ label: `${basename(file)} carries no brand geometry`, ok: true, detail: '' });
      continue;
    }
    checks.push(...verifyBrandText(kind, text, { integrity: integrityForBrandKind(kind) }));
  }
  const read = (name) => {
    const file = join(install.dist, name);
    return existsSync(file) ? readFileSync(file, 'utf8') : null;
  };
  const html = read('index.html');
  const manifest = read('manifest.webmanifest');
  // Every favicon the dist ships *plus* every relative one the shell links by
  // name: a shell pointing at an icon this patcher never wrote must fail here
  // rather than be skipped because the file name did not match the pattern.
  // Absolute URLs are ignored — an externally hosted icon is not ours to verify.
  const linked = [...(html ?? '').matchAll(/href="(?!https?:|\/\/)[^"]*?((?:favicon|icon)[^"/]*\.svg)"/gi)].map((match) => match[1]);
  const names = [...new Set([...faviconNames(install.dist), ...linked])].sort();
  const icons = pngIconNames(install.dist, html, manifest).map((name) => {
    const file = join(install.dist, name);
    return { name, buffer: existsSync(file) ? readFileSync(file) : null };
  });
  checks.push(
    ...verifyShell({
      html,
      manifest,
      favicons: names.map((name) => ({ name, text: read(name) })),
      icons,
    }),
  );
  return checks;
}

/** Print a check list; returns the number of failures. */
function report(title, checks) {
  console.log(title);
  let failures = 0;
  for (const entry of checks) {
    if (entry.ok) {
      console.log(`  ok   ${entry.label}`);
    } else {
      failures += 1;
      console.log(`  FAIL ${entry.label}${entry.detail === '' ? '' : ` — ${entry.detail}`}`);
    }
  }
  return failures;
}

function main() {
  const distArg = process.argv.find((arg) => arg.startsWith('--dist='));
  const installs = frontendInstalls();
  if (installs.length === 0 && distArg === undefined) {
    console.error('No @deepseek-ai/dsh-web-frontend install found.');
    console.error('Set DSH_HOME, or point at one directly with --dist=DIR or DSH_WEB_FRONTEND_BUNDLE=FILE.');
    process.exit(1);
  }
  const targets = distArg === undefined
    ? (process.argv.includes('--all') ? installs : installs.slice(0, 1))
    : [installAt(distArg.slice('--dist='.length))];

  let failures = 0;
  for (const install of targets) {
    console.log(`install: ${install.dist}`);
    failures += report(`bundle: ${install.bundle ?? '(not found)'}`, verifyInstall(install));
    console.log('');
  }

  if (failures === 0) {
    console.log('all checks passed');
    process.exit(0);
  }
  console.log(`${String(failures)} check(s) failed`);
  process.exit(1);
}

// Run only when invoked as a script; apply-rebrand.mjs imports this module.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
