/**
 * Rebrand the DSH web frontend bundle: remove the DeepSeek whale logo and the
 * "DeepSeek" wordmark, and render the "HARNESS" wordmark in their place.
 *
 * The bundle is minified production output on a single line, so the patch is
 * written against exact byte anchors rather than line numbers or formatting.
 * Every step asserts its anchor before touching anything, refuses to run when an
 * anchor is missing or ambiguous, writes only after all replacements succeed,
 * and re-checks the result. Nothing is guessed.
 *
 * Two independent call sites carry the brand mark, exported as `FishLogo` and
 * `BrandWordmark`:
 *
 *   `FishLogo` — the bare whale glyph.
 *   `BrandWordmark` — the full lockup: the word "DeepSeek" as outlined paths,
 *      then the whale, then a rounded badge whose two glyph paths spell "DS"
 *      (drawn with an inverted fill over the badge).
 *
 * Both are replaced. The `FISH_LOGO_PATH` / `FISH_LOGO_VIEWBOX` exports keep
 * their names (other code imports them) but now describe a neutral generic
 * glyph, so no consumer can render the whale.
 *
 * Every minified identifier involved — the JSX runtime, both component names,
 * the two constant locals — is resolved from the bundle at patch time by
 * `bundle-symbols.mjs`, not hardcoded. The build this was originally derived
 * from (`@deepseek-ai/dsh-web-frontend@0.1.5-rc.3`) used `d`, `cC`, `uC`, `Mr`,
 * `$6`; the next one used `l`, `G_`, `K_`, `lo`, `K6`. Anchoring on those names
 * is what made the patch refuse to run after an upgrade, so the names are now
 * discovered and only the brand *geometry* — which is artwork and stable — is
 * pinned.
 *
 * Usage:
 *   node rebrand/lib/patch-web-brand.mjs [--check] [--all] [--dist=DIR]
 *
 * Run `node rebrand/apply-rebrand.mjs` instead to patch the shell files
 * (title, manifest, favicon) in the same pass and verify the result.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import {
  DS_BADGE_PREFIX,
  PATCHED_GLYPH_PATH,
  WHALE_PREFIX,
  WORDMARK_LETTERING_PREFIX,
  count,
  escapeRegExp,
  exportedLocal,
  findClosing,
  isAlreadyPatched,
  resolveBundleSymbols,
  resolvePatchedSymbols,
} from './bundle-symbols.mjs';
import { ensureBackup, frontendInstalls, installAt } from './resolve-frontend.mjs';

const CHECK_ONLY = process.argv.includes('--check');
const ALL = process.argv.includes('--all');
const DIST_ARG = process.argv.find((arg) => arg.startsWith('--dist='));

/**
 * Replace one whole `function NAME(...) {...}` declaration, found by its exact
 * declared parameter list and terminated by brace balancing over the BODY.
 *
 * The parameter list is skipped before balancing starts, because default
 * parameter values are object/array literals (`{size:t=24}`) whose braces would
 * otherwise be mistaken for the function body. Brace balancing is then
 * string-literal aware: the bundle carries `{` and `}` inside SVG path data and
 * quoted text, so a naive depth counter would stop in the wrong place.
 *
 * @param source - the bundle text.
 * @param signature - the exact `function NAME(params)` prefix, including `function `.
 * @param replacement - the replacement declaration.
 * @returns the patched source.
 */
function replaceFunction(source, signature, replacement) {
  const start = source.indexOf(signature);
  if (start === -1) throw new Error(`anchor missing: ${signature.slice(0, 60)}…`);
  if (source.indexOf(signature, start + 1) !== -1) {
    throw new Error(`anchor not unique: ${signature.slice(0, 60)}…`);
  }

  // Skip the parameter list: from the signature's opening paren to its match.
  const paramsOpen = source.indexOf('(', start);
  const paramsClose = findClosing(source, paramsOpen, '(', ')');
  const bodyOpen = source.indexOf('{', paramsClose + 1);
  if (bodyOpen === -1) throw new Error(`anchor missing function body: ${signature.slice(0, 60)}…`);

  const bodyClose = findClosing(source, bodyOpen, '{', '}');
  return source.slice(0, start) + replacement + source.slice(bodyClose + 1);
}

/**
 * Neutral generic glyph used wherever the whale used to be: a four-point spark.
 * Deliberately not brand-like, so no consumer renders DeepSeek artwork.
 */
export const NEUTRAL_GLYPH = {
  viewbox: { width: 16, height: 16 },
  path:
    'M8 0.5 9.85 6.15 15.5 8 9.85 9.85 8 15.5 6.15 9.85 0.5 8 6.15 6.15Z',
};

/**
 * Whale artwork that lives outside the main `FishLogo`/`BrandWordmark`
 * definitions in DSH >= 0.3. Each marker is brand geometry (or a structural
 * attribute tied to it), not a minified identifier, so the anchors survive a
 * rebuild that only renames symbols.
 */
export const HERO_SWIM_UP_PREFIX = 'M22.403 0.567';
export const HERO_SWIM_DOWN_PREFIX = 'M23.271 2.216';
export const RUNNING_WHALE_PREFIX = 'M8.844 13.742C8.967 12.328';
export const HOME_WHALE_ATTR = 'data-home-whale';
export const HOME_WHALE_ASSET = 'breach-atlas';

/**
 * The brand-artwork role of one file, from its client package name. Anything
 * else (the legacy frontend bundle) is handled by the original primary patch.
 *
 * @param {string} file - path of the bundle.
 * @returns {'frontend'|'primitives'|'conversation'|'chat'|'brand-official'} the role.
 */
export function brandKindOf(file) {
  const segments = String(file).replaceAll('\\', '/').split('/');
  const names = [
    ['dsh-client-ui-primitives', 'primitives'],
    ['dsh-client-ui-conversation', 'conversation'],
    ['dsh-client-ui-chat', 'chat'],
    ['dsh-client-ui-brand-official', 'brand-official'],
  ];
  for (const [packageName, kind] of names) {
    if (segments.includes(packageName)) return /** @type {any} */ (kind);
  }
  return 'frontend';
}

/**
 * Whether a bundle still carries the DeepSeek whale/wordmark artwork its role
 * owns. A brandless file is a legitimate no-op (the brand may have moved to
 * another sibling package in a newer DSH build).
 *
 * @param {string} kind - the role from `brandKindOf`.
 * @param {string} text - the bundle text.
 * @returns {boolean} true when this file still needs patching.
 */
export function brandCarries(kind, text) {
  if (kind === 'conversation') {
    return text.includes(HERO_SWIM_UP_PREFIX) || text.includes(HERO_SWIM_DOWN_PREFIX);
  }
  if (kind === 'chat') return text.includes(RUNNING_WHALE_PREFIX);
  if (kind === 'brand-official') {
    return text.includes(HOME_WHALE_ATTR) || /attachPixelWhale\s*\(canvas/.test(text);
  }
  return (
    text.includes(WHALE_PREFIX) ||
    text.includes(WORDMARK_LETTERING_PREFIX) ||
    text.includes(DS_BADGE_PREFIX)
  );
}

/**
 * Find one named `function NAME(...) { ... }` declaration by brace balancing.
 *
 * @param {string} source - bundle text.
 * @param {number} start - index of the `function` keyword.
 * @returns {{source: string, start: number, end: number}} the declaration span.
 */
function functionSpanAt(source, start) {
  const paramsOpen = source.indexOf('(', start);
  const paramsClose = findClosing(source, paramsOpen, '(', ')');
  const bodyOpen = source.indexOf('{', paramsClose + 1);
  const bodyClose = findClosing(source, bodyOpen, '{', '}');
  return { source: source.slice(start, bodyClose + 1), start, end: bodyClose + 1 };
}

/**
 * Find a named function declaration. The client-package bundles preserve the
 * component names (`RunningWhaleTail`, `PixelWhale`, `attachPixelWhale`), so
 * the name is the anchor; the returned span includes its source so callers can
 * require the expected body before rewriting it.
 *
 * @param {string} source - bundle text.
 * @param {string} name - function name.
 * @returns {{source: string, start: number, end: number}|null} the span or null.
 */
export function functionSpanNamed(source, name) {
  const start = source.search(new RegExp(`function\\s+${escapeRegExp(name)}\\s*\\(`));
  if (start === -1) return null;
  return functionSpanAt(source, start);
}

/**
 * Whether a bundle already carries this rebrand's replacement for its role.
 * A brandless file is not "patched" — callers need the distinction to tell an
 * already-rebranded build from a build the patch cannot recognize.
 *
 * @param {string} kind - the role from `brandKindOf`.
 * @param {string} text - the bundle text.
 * @returns {boolean} true when this file has been patched by this tooling.
 */
export function brandIsPatched(kind, text) {
  if (kind === 'conversation') {
    return !brandCarries(kind, text) && count(text, NEUTRAL_GLYPH.path) >= 2;
  }
  if (kind === 'chat') {
    if (brandCarries(kind, text)) return false;
    const span = functionSpanNamed(text, 'RunningWhaleTail');
    return (
      span !== null &&
      span.source.includes(NEUTRAL_GLYPH.path) &&
      !span.source.includes('runningWhaleAnimated')
    );
  }
  if (kind === 'brand-official') {
    if (brandCarries(kind, text) || text.includes(HOME_WHALE_ASSET)) return false;
    const pixel = functionSpanNamed(text, 'PixelWhale');
    const attach = functionSpanNamed(text, 'attachPixelWhale');
    return (
      pixel !== null &&
      pixel.source.includes('return children') &&
      !pixel.source.includes('attachPixelWhale') &&
      attach !== null &&
      attach.source.includes('return NO_WHALE')
    );
  }
  return isAlreadyPatched(text);
}

/**
 * Replace the two hero-hover whale morph targets with the neutral glyph so
 * the hover animation stays static instead of flashing DeepSeek artwork.
 *
 * @param {string} original - conversation client bundle text.
 * @returns {{status: 'already-patched'|'patched', source: string, before: number, after: number}} the result.
 */
function patchHeroText(original) {
  if (brandIsPatched('conversation', original)) {
    return { status: 'already-patched', source: original, before: original.length, after: original.length };
  }
  if (!brandCarries('conversation', original)) {
    throw new Error('anchor missing: hero whale morph paths — this build has no DeepSeek hero whale to rebrand');
  }
  let source = original;
  for (const [label, prefix] of [
    ['hero swim up', HERO_SWIM_UP_PREFIX],
    ['hero swim down', HERO_SWIM_DOWN_PREFIX],
  ]) {
    const found = count(source, prefix);
    if (found !== 1) {
      throw new Error(
        `precondition failed: ${label} path expected 1 occurrence(s), found ${String(found)} — ` +
          'this frontend build is not the one the patch was written against; see rebrand/README.md',
      );
    }
    const binding = new RegExp('([A-Za-z_$][\\w$]*)\\s*=\\s*(["\'`])' + escapeRegExp(prefix)).exec(source);
    if (binding === null) throw new Error(`anchor missing: the literal assigned to the ${label} path`);
    const quote = binding[2];
    const literalStart = binding.index + binding[0].length - prefix.length;
    const literalEnd = source.indexOf(quote, literalStart);
    if (literalEnd === -1) throw new Error(`anchor missing: end of the ${label} literal`);
    source = source.slice(0, literalStart) + NEUTRAL_GLYPH.path + source.slice(literalEnd);
  }
  if (brandCarries('conversation', source)) throw new Error('postcondition failed: hero whale path still present');
  if (count(source, NEUTRAL_GLYPH.path) < 2) {
    throw new Error('postcondition failed: hero swim paths were not replaced with the neutral glyph');
  }
  return { status: 'patched', source, before: original.length, after: source.length };
}

/**
 * Replace the running-turn whale tail (animated PNG mask + static SVG) with
 * the neutral glyph, and neutralize its static fallback path constant.
 *
 * @param {string} original - chat client bundle text.
 * @returns {{status: 'already-patched'|'patched', source: string, before: number, after: number}} the result.
 */
function patchChatText(original) {
  if (brandIsPatched('chat', original)) {
    return { status: 'already-patched', source: original, before: original.length, after: original.length };
  }
  if (!brandCarries('chat', original)) {
    throw new Error('anchor missing: running whale artwork — this build has no DeepSeek running whale to rebrand');
  }
  if (count(original, RUNNING_WHALE_PREFIX) !== 1) {
    throw new Error(
      `precondition failed: running whale path expected 1 occurrence(s), found ${String(count(original, RUNNING_WHALE_PREFIX))} — ` +
        'this frontend build is not the one the patch was written against; see rebrand/README.md',
    );
  }
  const binding = new RegExp('([A-Za-z_$][\\w$]*)\\s*=\\s*(["\'`])' + escapeRegExp(RUNNING_WHALE_PREFIX)).exec(original);
  if (binding === null) throw new Error('anchor missing: the literal assigned to the running whale path');
  const quote = binding[2];
  const literalStart = binding.index + binding[0].length - RUNNING_WHALE_PREFIX.length;
  const literalEnd = original.indexOf(quote, literalStart);
  if (literalEnd === -1) throw new Error('anchor missing: end of the running whale literal');
  let source = original.slice(0, literalStart) + NEUTRAL_GLYPH.path + original.slice(literalEnd);

  const span = functionSpanNamed(source, 'RunningWhaleTail');
  if (span === null) throw new Error('anchor missing: RunningWhaleTail component');
  const fnSource = span.source;
  const runtimeMatch =
    /\(0,([A-Za-z_$][\w$]*)\.jsxs?\)\(/.exec(fnSource) ??
    /([A-Za-z_$][\w$]*)\.jsxs?\(/.exec(fnSource);
  if (runtimeMatch === null) throw new Error('anchor missing: JSX runtime call inside RunningWhaleTail');
  const runtime = runtimeMatch[1];
  const call = fnSource.includes(`(0,${runtime}.jsx`) ? `(0,${runtime}.jsx)` : `${runtime}.jsx`;
  const classMatch = /className:([A-Za-z_$][\w$]*\.runningIcon)\b/.exec(fnSource);
  if (classMatch === null || !fnSource.includes('runningWhaleAnimated')) {
    throw new Error('anchor mismatch: RunningWhaleTail no longer renders the running whale mask');
  }
  const replacement =
    `function RunningWhaleTail(){return ${call}(\`span\`,{className:${classMatch[1]},"aria-hidden":\`true\`,children:` +
    `${call}(\`svg\`,{width:\`100%\`,height:\`100%\`,viewBox:\`0 0 16 16\`,fill:\`none\`,children:` +
    `${call}(\`path\`,{d:\`${NEUTRAL_GLYPH.path}\`,fill:\`currentColor\`})})})}`;
  source = source.slice(0, span.start) + replacement + source.slice(span.end);
  if (brandCarries('chat', source) || !brandIsPatched('chat', source)) {
    throw new Error('postcondition failed: running whale component was not replaced');
  }
  return { status: 'patched', source, before: original.length, after: source.length };
}

/**
 * Disable the DSH 0.4 home pixel-whale animation: make `PixelWhale` a
 * passthrough of its children, make `attachPixelWhale` return the existing
 * `NO_WHALE` stub, and drop the whale frame-atlas asset URL. CSS and the dead
 * drawing code may remain; nothing renders the whale or loads the atlas.
 *
 * @param {string} original - brand-official client bundle text.
 * @returns {{status: 'already-patched'|'patched', source: string, before: number, after: number}} the result.
 */
function patchHomeWhaleText(original) {
  if (brandIsPatched('brand-official', original)) {
    return { status: 'already-patched', source: original, before: original.length, after: original.length };
  }
  if (!brandCarries('brand-official', original)) {
    throw new Error('anchor missing: home whale artwork — this build has no DeepSeek home whale to rebrand');
  }
  let source = original;
  const pixel = functionSpanNamed(source, 'PixelWhale');
  if (
    pixel === null ||
    !pixel.source.includes(HOME_WHALE_ATTR) ||
    !pixel.source.includes('attachPixelWhale')
  ) {
    throw new Error('anchor missing: the PixelWhale component with data-home-whale');
  }
  source = source.slice(0, pixel.start) + 'function PixelWhale({children}){return children}' + source.slice(pixel.end);

  const attach = functionSpanNamed(source, 'attachPixelWhale');
  if (attach === null || !attach.source.includes('NO_WHALE')) {
    throw new Error('anchor missing: attachPixelWhale / NO_WHALE');
  }
  source = source.slice(0, attach.start) + 'function attachPixelWhale(){return NO_WHALE}' + source.slice(attach.end);

  if (count(source, HOME_WHALE_ASSET) !== 1) {
    throw new Error(
      `precondition failed: home whale atlas reference expected 1 occurrence(s), found ${String(count(source, HOME_WHALE_ASSET))} — ` +
        'this frontend build is not the one the patch was written against; see rebrand/README.md',
    );
  }
  const assetPattern = /require\.asset\(\s*([`"'])[^`"'\n]*breach-atlas[^`"'\n]*\1\s*\)/g;
  const assetMatches = source.match(assetPattern);
  if (assetMatches === null || assetMatches.length !== 1) {
    throw new Error('precondition failed: home whale atlas asset import not uniquely anchored');
  }
  source = source.replace(assetPattern, '""');
  if (brandCarries('brand-official', source) || !brandIsPatched('brand-official', source)) {
    throw new Error('postcondition failed: home whale animation was not disabled');
  }
  return { status: 'patched', source, before: original.length, after: source.length };
}

/**
 * Patch one brand-carrying bundle of any role.
 *
 * @param {string} kind - role from `brandKindOf`.
 * @param {string} original - bundle source.
 * @returns {{status: 'already-patched'|'patched', source: string, before: number, after: number}} the result.
 */
export function patchBrandText(kind, original) {
  if (kind === 'conversation') return patchHeroText(original);
  if (kind === 'chat') return patchChatText(original);
  if (kind === 'brand-official') return patchHomeWhaleText(original);
  return patchBundleText(original);
}

/** The wordmark rendered in place of the DeepSeek lockup: just the word HARNESS. */
function harnessWordmarkReplacement(symbols) {
  return (
    `function ${symbols.wordmarkName}({size:t=24,className:r}){return ${symbols.jsx}.jsx("span",` +
    '{className:r,style:{fontSize:t*0.68,fontWeight:600,letterSpacing:"0.14em",lineHeight:1,whiteSpace:"nowrap"},children:"HARNESS"})}'
  );
}

/** The bare-logo component, rendering the neutral glyph instead of the whale. */
function fishLogoReplacement(symbols) {
  return (
    `function ${symbols.fishLogoName}({size:t=24,className:r}){return ${symbols.jsx}.jsx("svg",` +
    `{width:t,height:t,className:r,viewBox:"0 0 16 16",fill:"none","aria-hidden":true,children:${symbols.jsx}.jsx("path",{d:"` +
    NEUTRAL_GLYPH.path +
    '",fill:"currentColor"})})}'
  );
}

/**
 * Patch one bundle's text.
 *
 * Pure: it never touches the disk, so callers can patch and verify in memory
 * before deciding whether to write. Throws when a precondition fails, which is
 * the loud outcome a genuinely unrecognizable build is supposed to produce.
 *
 * @param original - the bundle source.
 * @returns {{status: 'already-patched'|'patched', source: string, before: number, after: number}} the result.
 */
export function patchBundleText(original) {
  let source = original;

  // ── preconditions ─────────────────────────────────────────────────────────
  if (isAlreadyPatched(source)) {
    return { status: 'already-patched', source, before: original.length, after: original.length };
  }

  // Every minified name this build uses, discovered rather than assumed.
  const symbols = resolveBundleSymbols(source);

  const preconditions = [
    ['whale path', symbols.whalePrefix, 1],
    ['wordmark lettering', symbols.letteringPrefix, 1],
    ['DS badge glyph', symbols.badgePrefix, 1],
  ];
  // A build whose wordmark carries no <defs> clip paths has no defs anchor to
  // assert; the resolver reports null for exactly that case.
  if (symbols.wordmarkDefsPrefix !== null) {
    preconditions.push(['wordmark defs', symbols.wordmarkDefsPrefix, 1]);
  }
  for (const [label, needle, expected] of preconditions) {
    const found = count(source, needle);
    if (found !== expected) {
      throw new Error(
        `precondition failed: ${label} expected ${String(expected)} occurrence(s), found ${String(found)} — ` +
          'this frontend build is not the one the patch was written against; see rebrand/README.md',
      );
    }
  }
  // The wordmark lockup's first element is the lettering's D. Anchoring on the
  // surrounding `X.jsx("path",{d:"` prefix avoids matching an `M68.416` that
  // occurs inside the whale path's own data.
  if (count(source, symbols.wordmarkLetteringAnchor) !== 1) {
    throw new Error('precondition failed: wordmark lettering first path not uniquely anchored');
  }

  // ── 1. FISH_LOGO_VIEWBOX: keep the export name, drop the mark geometry ────
  // Anchored on the resolved local: the client-package bundles are megabytes
  // of code with other `{width,height}` objects in them.
  const viewboxPattern = new RegExp(
    `const (${escapeRegExp(symbols.viewboxLocal)})=\\{width:\\d+(?:\\.\\d+)?,height:\\d+(?:\\.\\d+)?\\}`,
  );
  const viewboxMatch = viewboxPattern.exec(source);
  if (viewboxMatch === null) throw new Error('anchor missing: FISH_LOGO_VIEWBOX declaration');
  source =
    source.slice(0, viewboxMatch.index) +
    `const ${symbols.viewboxLocal}={width:${String(NEUTRAL_GLYPH.viewbox.width)},height:${String(NEUTRAL_GLYPH.viewbox.height)}}` +
    source.slice(viewboxMatch.index + viewboxMatch[0].length);

  // ── 2. FISH_LOGO_PATH: keep the export name, drop the whale path ──────────
  // The quote character is the one this build used (`"` in the frontend
  // bundle, backtick in the client-package bundles), preserved so the rewrite
  // stays in the build's own idiom.
  const quote = symbols.pathQuote ?? '"';
  const pathPrefix = `${symbols.pathLocal}=${quote}`;
  const whaleStart = source.indexOf(pathPrefix + symbols.whalePrefix);
  if (whaleStart === -1) throw new Error(`anchor missing: ${symbols.pathLocal} FISH_LOGO_PATH assignment`);
  // The literal runs to the closing quote of the declaration it starts.
  const whalePathEnd = source.indexOf(quote, whaleStart + pathPrefix.length);
  if (whalePathEnd === -1) throw new Error('anchor missing: end of FISH_LOGO_PATH literal');
  source =
    source.slice(0, whaleStart) +
    pathPrefix +
    NEUTRAL_GLYPH.path +
    quote +
    source.slice(whalePathEnd + 1); // +1 skips the closing quote

  // ── 3. FishLogo component: render the neutral glyph ───────────────────────
  source = replaceFunction(source, symbols.fishSignature, fishLogoReplacement(symbols));

  // ── 4. BrandWordmark: render the word only ────────────────────────────────
  source = replaceFunction(source, symbols.wordmarkSignature, harnessWordmarkReplacement(symbols));

  // ── postconditions ────────────────────────────────────────────────────────
  if (source.includes(WHALE_PREFIX)) throw new Error('postcondition failed: whale path still present');
  if (source.includes(WORDMARK_LETTERING_PREFIX)) {
    throw new Error('postcondition failed: DeepSeek lettering still present');
  }
  if (source.includes(DS_BADGE_PREFIX)) throw new Error('postcondition failed: DS badge still present');
  if (symbols.wordmarkDefsPrefix !== null && source.includes(symbols.wordmarkDefsPrefix)) {
    throw new Error('postcondition failed: wordmark clip paths still present');
  }
  if (!source.includes(PATCHED_GLYPH_PATH)) throw new Error('postcondition failed: the neutral glyph is missing');
  if (count(source, `const ${symbols.viewboxLocal}={width:16,height:16}`) !== 1) {
    throw new Error('postcondition failed: FISH_LOGO_VIEWBOX not rewritten');
  }

  return { status: 'patched', source, before: original.length, after: source.length };
}

/**
 * Patch one discovered install: read the bundle, patch it in memory, and write
 * only when something changed.
 *
 * @param {{dist: string, bundle: string|null}} install - a discovered install.
 * @param {{checkOnly?: boolean}} [options] - report without writing.
 * @returns {{path: string, status: string, detail: string}} a one-line result.
 */
export function patchInstall(install, options = {}) {
  const bundle = install.bundle;
  if (bundle === null || bundle === undefined) {
    return {
      path: install.dist,
      status: 'skipped',
      detail: 'no index-*.js bundle found in dist/assets (pass DSH_WEB_FRONTEND_BUNDLE)',
    };
  }
  return patchBrandFile(bundle, options);
}

/**
 * Patch one brand-carrying file: a frontend `index-*.js` bundle, or — since
 * DSH 0.3 moved the brand components into a client package — a
 * `dsh-client-ui-primitives/lib/client.js`. Same contract as `patchInstall`:
 * patch in memory, back up, write only when something changed.
 *
 * @param {string} file - the file to patch.
 * @param {{checkOnly?: boolean}} [options] - report without writing.
 * @returns {{path: string, status: string, detail: string}} a one-line result.
 */
export function patchBrandFile(file, options = {}) {
  const checkOnly = options.checkOnly ?? false;
  const result = patchBrandText(brandKindOf(file), readFileSync(file, 'utf8'));
  if (result.status === 'already-patched') {
    return { path: file, status: 'already-patched', detail: 'nothing to do' };
  }
  const delta = result.before - result.after;
  if (checkOnly) {
    return {
      path: file,
      status: 'would-patch',
      detail: `${String(result.before)} -> ${String(result.after)} bytes (-${String(delta)})`,
    };
  }
  const backup = ensureBackup(file);
  writeFileSync(file, result.source);
  return {
    path: file,
    status: 'patched',
    detail: `${String(result.before)} -> ${String(result.after)} bytes (-${String(delta)}); backup ${backup}`,
  };
}

function main() {
  const distArg = DIST_ARG === undefined ? null : DIST_ARG.slice('--dist='.length);
  const installs = frontendInstalls();
  if (installs.length === 0 && distArg === null) {
    console.error('No @deepseek-ai/dsh-web-frontend install found.');
    console.error('Set DSH_HOME, or point at one directly with --dist=DIR or DSH_WEB_FRONTEND_BUNDLE=FILE.');
    process.exit(1);
  }

  const targets = distArg === null
    ? (ALL ? installs : installs.slice(0, 1))
    : [installAt(distArg)];

  if (targets.length === 0) {
    console.error(`--dist=… did not match a discovered install. Discovered: ${installs.map((i) => i.dist).join(', ')}`);
    process.exit(1);
  }

  let failed = false;
  for (const install of targets) {
    try {
      const result = patchInstall(install, { checkOnly: CHECK_ONLY });
      console.log(`${result.status.padEnd(16)} ${result.path}`);
      console.log(`${' '.repeat(16)} ${result.detail}`);
    } catch (error) {
      failed = true;
      console.error(`failed           ${install.bundle ?? install.dist}`);
      console.error(`${' '.repeat(16)} ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const untouched = installs.filter((install) => !targets.includes(install));
  if (!CHECK_ONLY && untouched.length > 0) {
    console.log('');
    console.log(`note: ${String(untouched.length)} other install(s) left untouched:`);
    for (const install of untouched) console.log(`  ${install.dist}`);
    console.log('      re-run with --all to patch every copy, or --dist=DIR to pick one.');
  }
  process.exit(failed ? 1 : 0);
}

// Run only when invoked as a script; the verifier imports this module.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}

export {
  WHALE_PREFIX,
  WORDMARK_LETTERING_PREFIX,
  DS_BADGE_PREFIX,
  PATCHED_GLYPH_PATH,
  count,
  escapeRegExp,
  exportedLocal,
  findClosing,
  isAlreadyPatched,
  resolveBundleSymbols,
  resolvePatchedSymbols,
  replaceFunction,
};
