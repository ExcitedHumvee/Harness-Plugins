/**
 * Resolve the machine facts the harness needs, and nothing else.
 *
 * Every other module reads the environment through here, so the framework never
 * guesses at a path or a credential twice. The rule this module exists to enforce:
 * a test harness must **find** the machine's DSH, Node, browser, and provider
 * key, or say precisely what is missing — never substitute a default that makes a
 * broken setup look like a passing test.
 *
 * @module harness-framework/lib/env
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repository root (`…/Harness-Plugins`). */
export const REPO_ROOT = resolve(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));

/** How this harness is expected to find a DSH install, in priority order. */
const DSH_BIN_CANDIDATES = [
  'node_modules/@deepseek-ai/dsh/lib/bin.js',
  'node_modules/dsh/lib/bin.js',
];

/**
 * The DSH CLI the harness will boot.
 *
 * Resolution order, and why each exists:
 *
 *   1. `$DSH_HARNESS_DSH_BIN` — an explicit path or the directory holding
 *      `lib/bin.js`. This exists because agents and CI runners often hold DSH in
 *      a `npx` cache rather than a normally installed prefix, and those paths are
 *      version-stamped and therefore unstable.
 *   2. `$DSH_HOME_RUNTIME` / `$DSH_BIN_DIR` — the directory of the running `dsh`
 *      binary, when the caller already knows it.
 *   3. `which dsh` — a normal global install.
 *   4. An explicit, loud failure. A harness that silently picks the wrong DSH
 *      version proves nothing about the plugin under test.
 *
 * @returns {{ bin: string, dir: string, version: string }} the resolved CLI.
 * @throws when DSH cannot be found; the message names every path tried.
 */
export function resolveDshBin() {
  /** @type {string[]} */
  const tried = [];

  const fromEnv = [
    process.env.DSH_HARNESS_DSH_BIN,
    process.env.DSH_HOME_RUNTIME,
    process.env.DSH_BIN_DIR,
  ].filter((value) => typeof value === 'string' && value.length > 0);

  for (const raw of fromEnv) {
    const base = resolve(raw);
    const candidates = [
      join(base, 'lib', 'bin.js'),
      join(base, 'bin.js'),
      ...DSH_BIN_CANDIDATES.map((rel) => join(base, rel)),
    ];
    for (const candidate of candidates) {
      tried.push(candidate);
      if (existsSync(candidate)) return describe(candidate);
    }
    // A directory that *contains* the dsh package itself.
    for (const rel of DSH_BIN_CANDIDATES) {
      const candidate = join(base, rel);
      tried.push(candidate);
      if (existsSync(candidate)) return describe(candidate);
    }
  }

  try {
    const which = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['dsh'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    for (const link of which) {
      // A global shim resolves the package through a `node_modules` beside it.
      const real = resolveLink(link);
      for (const base of [dirname(real), join(dirname(dirname(real)), 'lib'), dirname(dirname(dirname(real)))]) {
        for (const rel of DSH_BIN_CANDIDATES) {
          const candidate = join(base, rel);
          tried.push(candidate);
          if (existsSync(candidate)) return describe(candidate);
        }
      }
      // The shim itself may be the entry.
      if (/\.m?js$/.test(real) && existsSync(real)) return describe(real);
    }
  } catch {
    // `which` failing is not itself the error; the empty result is.
  }

  throw new Error(
    'harness-framework: could not locate a DeepSeek Harness CLI.\n' +
      `  tried:\n${tried.map((p) => `    ${p}`).join('\n')}\n` +
      '  set DSH_HARNESS_DSH_BIN to the checkout holding lib/bin.js, e.g.\n' +
      '    DSH_HARNESS_DSH_BIN=/path/to/node_modules/@deepseek-ai/dsh',
  );
}

/** Follow a symlink chain far enough for a shim to name its real entry. */
function resolveLink(path) {
  try {
    return execFileSync('readlink', ['-f', path], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || path;
  } catch {
    return path;
  }
}

/** Package a resolved entry, with the DSH version read from beside it. */
function describe(bin) {
  let version = 'unknown';
  const root = dirname(dirname(bin)); // …/@deepseek-ai/dsh
  for (const candidate of [join(root, 'package.json'), join(dirname(bin), '..', 'package.json')]) {
    try {
      const pkg = JSON.parse(readFileSync(candidate, 'utf8'));
      if (typeof pkg.version === 'string') {
        version = pkg.version;
        break;
      }
    } catch {
      // Keep looking; an unknown version is reported, never invented.
    }
  }
  return { bin: resolve(bin), dir: dirname(dirname(bin)), version };
}

/**
 * The provider credential, read from the file the caller designates.
 *
 * A harness must never scrape a live profile's credentials: that both leaks them
 * into test processes and couples the test to the user's own setup. Instead the
 * caller names a file, and this returns its trimmed contents.
 *
 * @param {string} [path] - defaults to `$DSH_HARNESS_KEY_FILE`.
 * @returns {string | null} the key, or null when no file was designated.
 * @throws when a path was designated but is unreadable or has loose permissions.
 */
export function readProviderKey(path = process.env.DSH_HARNESS_KEY_FILE) {
  if (typeof path !== 'string' || path.length === 0) return null;
  const file = resolve(path);
  if (!existsSync(file)) {
    throw new Error(
      `harness-framework: DSH_HARNESS_KEY_FILE points at ${file}, which does not exist.\n` +
        '  write the provider key to a 0600 file first:\n' +
        '    install -m 600 /dev/null .harness/key && printf %s "$KEY" > .harness/key',
    );
  }
  if (process.platform !== 'win32') {
    const mode = statSync(file).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      throw new Error(
        `harness-framework: ${file} is mode 0${mode.toString(8)}; it holds a provider key and must be 0600.\n` +
          `  chmod 600 '${file}'`,
      );
    }
  }
  const key = readFileSync(file, 'utf8').trim();
  return key.length === 0 ? null : key;
}

/**
 * The Chromium binary for browser tests.
 *
 * Playwright's cache layout is version-stamped, so the directory is discovered
 * rather than hard-coded. An explicit `$CHROME_PATH` always wins.
 *
 * @returns {string | null} the executable, or null when no browser was found.
 */
export function resolveChrome() {
  if (typeof process.env.CHROME_PATH === 'string' && process.env.CHROME_PATH.length > 0) {
    return existsSync(process.env.CHROME_PATH) ? process.env.CHROME_PATH : null;
  }
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    process.env.HOME === undefined ? null : join(process.env.HOME, 'Library', 'Caches', 'ms-playwright'),
    process.env.HOME === undefined ? null : join(process.env.HOME, '.cache', 'ms-playwright'),
    process.env.LOCALAPPDATA === undefined ? null : join(process.env.LOCALAPPDATA, 'ms-playwright'),
  ].filter((value) => typeof value === 'string' && value.length > 0);

  const suffixes = [
    ['chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
    ['chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
    ['chrome-linux', 'chrome'],
    ['chrome-win', 'chrome.exe'],
  ];

  for (const root of roots) {
    if (!existsSync(root)) continue;
    // Newest build directory first: `chromium-1234`, `chromium_headless_shell-1234`.
    let entries;
    try {
      entries = execFileSync('ls', ['-1', root], { encoding: 'utf8' }).split('\n');
    } catch {
      continue;
    }
    const builds = entries
      .filter((name) => /^chromium-\d+$/.test(name))
      .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
    for (const build of builds) {
      for (const suffix of suffixes) {
        const candidate = join(root, build, ...suffix);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

/**
 * Whether Playwright resolves from anywhere the browser layer will look.
 *
 * Lives here rather than in the browser layer so the capability question and the
 * launch question can never disagree — the doctor once said "not installed"
 * while the launch path found it perfectly well, because the two searched
 * different roots.
 *
 * @param {string} [repoRoot] - repository root.
 * @returns {boolean} true when a browser test could launch.
 */
export function isPlaywrightInstalled(repoRoot = REPO_ROOT) {
  const roots = [
    process.env.DSH_HARNESS_PLAYWRIGHT_ROOT,
    repoRoot,
    process.cwd(),
    join(repoRoot, 'harness-framework'),
  ].filter((value) => typeof value === 'string' && value.length > 0);

  for (const root of roots) {
    if (existsSync(join(root, 'node_modules', 'playwright-core'))) return true;
    if (existsSync(join(root, 'node_modules', 'playwright'))) return true;
  }
  try {
    createRequire(import.meta.url).resolve('playwright-core');
    return true;
  } catch {
    return false;
  }
}

/** Everything the harness needs, gathered once and reported as one object. */
export function describeEnvironment() {
  const dsh = resolveDshBin();
  return {
    repoRoot: REPO_ROOT,
    dsh,
    node: process.version,
    chrome: resolveChrome(),
    playwright: isPlaywrightInstalled(REPO_ROOT),
    keyFile: process.env.DSH_HARNESS_KEY_FILE ?? null,
    pathSeparator: delimiter,
  };
}

/** Render the environment for a human reading a failed test run. */
export function formatEnvironment(env) {
  const lines = [
    `dsh      ${env.dsh.version}  (${env.dsh.bin})`,
    `node     ${env.node}`,
    `browser  ${env.chrome ?? 'not found (set CHROME_PATH)'}`,
    `driver   ${env.playwright === true ? 'playwright' : 'missing (npm install --no-save playwright-core)'}`,
    `key file ${env.keyFile ?? 'not set (tests that call a model will skip)'}`,
  ];
  return lines.join('\n');
}
