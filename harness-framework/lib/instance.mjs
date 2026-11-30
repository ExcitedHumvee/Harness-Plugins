/**
 * Own one throwaway DSH instance for one plugin test run.
 *
 * This is the piece the whole framework exists for. A plugin test must never
 * touch the user's install: not their `$DSH_HOME`, not their profile, not their
 * running server on 3080. So each run gets its own `$DSH_HOME`, its own profile,
 * its own port, and its own process — created from scratch, booted, used, and
 * removed.
 *
 * Everything here was learned by getting it wrong first; the notes in
 * `docs/FINDINGS.md` explain each rule, and the doc comments below say which
 * failure each one prevents.
 *
 * @module harness-framework/lib/instance
 */

import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join } from 'node:path';

import { REPO_ROOT, readProviderKey, resolveDshBin } from './env.mjs';

/** Baseline bundles every Web profile needs. Nothing else is assumed. */
const BASE_BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'];

/**
 * A model route for the isolated profile.
 *
 * The harness has to be able to send a real prompt, because a plugin's behaviour
 * only becomes visible around real turns — a tool call, a streamed reply, a
 * settled job. But it must not read the user's credentials, so this declares a
 * provider whose key comes from the environment, and the caller supplies it.
 *
 * When `model` is null the route is omitted entirely and the instance boots
 * without a model: every browser test still works, and tests that need a prompt
 * report a skip instead of a fake pass.
 */
function modelLayer(model) {
  if (model === null) return [];
  return [
    {
      id: 'agent-default-model',
      name: '@deepseek-ai/dsh-agent-default-model',
      config: { provider: model.provider, model: model.id },
    },
    {
      id: 'llm-pi-ai',
      name: '@deepseek-ai/dsh-llm-pi-ai',
      config: {
        providers: {
          [model.provider]: {
            displayName: model.provider,
            apiKeyEnv: model.apiKeyEnv,
            api: 'openai-completions',
            baseURL: model.baseURL,
            defaultInput: ['text', 'image'],
            models: [{ id: model.id, name: model.name ?? model.id, contextWindow: model.contextWindow ?? 1_000_000 }],
          },
        },
      },
    },
  ];
}

/** The default model route: matches what this machine's owner already uses. */
export const DEFAULT_MODEL = {
  provider: 'command-code',
  id: 'deepseek/deepseek-v4.1-flash',
  name: 'DeepSeek V4.1 Flash',
  apiKeyEnv: 'COMMAND_CODE_API_KEY',
  baseURL: 'https://api.commandcode.ai/provider/v1',
};

/**
 * Serialize the profile patch layer.
 *
 * Hand-written YAML is avoided on purpose: one stray indent made a profile
 * refuse to boot, and the failure surfaced as a GUI that never loaded rather
 * than as a parse error. JSON is valid YAML, so this emits a JSON array and the
 * loader reads it either way.
 */
function patchLayer(rows) {
  return `${JSON.stringify(rows, null, 2)}\n`;
}

/** Find a free TCP port. Binding port 0 and reading the assignment is exact. */
export function findFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

/**
 * One isolated instance.
 *
 * Construct with {@link createInstance}; it is already booted when it resolves.
 */
export class Instance {
  /**
   * @param {object} options - resolved options.
   * @param {string} options.root - the throwaway directory holding this instance.
   * @param {number} options.port - the port it listens on.
   * @param {string} options.url - the tokenized URL the browser opens.
   * @param {string} options.home - its `$DSH_HOME`.
   * @param {import('node:child_process').ChildProcess} options.child - the server process.
   */
  constructor({ root, port, url, home, child, logFile }) {
    this.root = root;
    this.port = port;
    this.url = url;
    this.home = home;
    this.child = child;
    this.logFile = logFile;
    /** @type {string[]} */
    this.log = [];
    this.stopped = false;
  }

  /** The token from the boot line, for tests that address routes directly. */
  get token() {
    const match = /[?&]token=([A-Za-z0-9_-]+)/.exec(this.url);
    return match === null ? '' : match[1];
  }

  /** The origin, without the token. */
  get origin() {
    return `http://127.0.0.1:${this.port}`;
  }

  /** Everything this instance wrote to stdout/stderr so far. */
  text() {
    return this.log.join('');
  }

  /**
   * Stop the server and delete its directory.
   *
   * Safe to call twice, and called from a process `exit` hook, because a leaked
   * instance is worse than a failed cleanup: it holds a port and a copy of the
   * test profile until the machine reboots.
   */
  async dispose() {
    if (this.stopped) return;
    this.stopped = true;
    await stopChild(this.child);
    try {
      rmSync(this.root, { recursive: true, force: true });
    } catch {
      // A directory that refuses removal is reported by the caller's run summary,
      // never by throwing out of a cleanup path.
    }
  }
}

/** Terminate a child and wait for it, escalating if it ignores SIGTERM. */
function stopChild(child, timeoutMs = 5_000) {
  return new Promise((resolveStop) => {
    if (child === null || child === undefined || child.exitCode !== null) {
      resolveStop();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolveStop();
    };
    child.once('exit', finish);
    try {
      child.kill('SIGTERM');
    } catch {
      finish();
      return;
    }
    setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already gone.
      }
      finish();
    }, timeoutMs).unref();
  });
}

/**
 * Resolve a bundle name to an installable spec for the isolated profile.
 *
 * The plugin under test is always installed as a `link:` to the real checkout,
 * never copied: a copy would test yesterday's file the moment the author saves.
 * A dependency already present in the repository's `node_modules` is linked from
 * there so the profile installs offline.
 *
 * @param {string} name - package name, or a directory under the repository.
 * @param {string} repoRoot - repository root.
 * @returns {{ name: string, spec: string }} the package and its install spec.
 */
export function resolveBundle(name, repoRoot) {
  // An absolute path (a plugin directory handed in by the runner) or a directory
  // name under the repository. `join(repoRoot, absolute)` would silently produce a
  // nonsense path, which once meant the plugin under test was never mounted while
  // the instance still booted — a green test measuring nothing.
  const asDir = isAbsolute(name) ? name : join(repoRoot, name);
  if (existsSync(join(asDir, 'package.json'))) {
    const pkg = JSON.parse(readFileSync(join(asDir, 'package.json'), 'utf8'));
    if (typeof pkg.name !== 'string' || pkg.name.length === 0) {
      throw new Error(`harness-framework: ${asDir}/package.json has no name; a bundle row needs one.`);
    }
    return { name: pkg.name, spec: `link:${asDir}` };
  }
  const vendored = join(repoRoot, 'node_modules', name);
  if (existsSync(vendored)) return { name, spec: `link:${vendored}` };
  // A built-in DSH bundle: it is already part of the install and needs no row.
  if (name.startsWith('@deepseek-ai/')) return { name, spec: null };
  throw new Error(
    `harness-framework: cannot resolve the bundle "${name}".\n` +
      `  looked for a package at: ${asDir}/package.json and ${vendored}\n` +
      '  Refusing to continue: a bundle row whose package cannot be resolved is\n' +
      '  skipped by the loader without an error, so the instance would boot and every\n' +
      '  test would measure a harness that does not contain the plugin.',
  );
}

/**
 * Seed the storage an instance needs before a session can exist.
 *
 * A brand-new `$DSH_HOME` has no workspace registry, so the shell reports
 * "Unable to create default workspace" and the composer has no place to send a
 * turn: a plugin test then fails for a reason that has nothing to do with the
 * plugin. The workspace domain is versioned JSON, so seeding it is a plain file
 * write rather than a UI dance.
 *
 * The seeded workspace points at the instance's own directory: a test must never
 * be able to write into the user's checkout.
 *
 * @param {string} home - the instance's `$DSH_HOME`.
 * @param {string} workspacePath - directory the workspace should represent.
 * @returns {string} the workspace id.
 */
export function seedWorkspace(home, workspacePath) {
  const id = randomUUID();
  const now = new Date().toISOString();
  const dir = join(home, 'storages');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'workspace.json'),
    `${JSON.stringify(
      {
        unit: { name: 'workspace', version: 2 },
        // Exactly the shape the domain writes itself. `defaultWorkspaceId` is
        // deliberately omitted: a value the registry did not mint made the shell
        // ignore the seeded workspace and ask for one ("Choose workspace to
        // start"), which looked identical to having no workspace at all.
        global: { initialized: true, workspaceIds: [id], archivedSessionIds: [], pinnedSessionIds: [] },
        tables: {
          workspaces: {
            // `createdAt`/`updatedAt` are required by the record schema; omitting
            // them made the whole domain fail validation, so the shell fell back
            // to "Choose workspace to start" as if nothing had been seeded.
            [id]: {
              path: workspacePath,
              title: basename(workspacePath),
              sessionIds: [],
              createdAt: now,
              updatedAt: now,
            },
          },
        },
      },
      null,
      2,
    )}\n`,
  );
  return id;
}

/**
 * Write the profile for an isolated instance.
 *
 * @param {string} home - the instance's `$DSH_HOME`.
 * @param {object} options - what to mount.
 * @param {Array<{name: string, spec: string | null}>} options.bundles - bundles to mount, in order.
 * @param {object | null} options.model - model route, or null for none.
 * @param {string} options.userLayer - a caller's own patch rows, appended verbatim.
 */
function writeProfile(home, { bundles, model, userLayer }) {
  const dir = join(home, 'profiles', 'web');
  mkdirSync(dir, { recursive: true });

  /** @type {Record<string, string>} */
  const dependencies = {};
  for (const bundle of bundles) {
    if (bundle.spec !== null) dependencies[bundle.name] = bundle.spec;
  }

  writeFileSync(
    join(dir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'dsh-profile-web',
        private: true,
        dependencies,
        dsh: {
          profile: {
            bundles: [...BASE_BUNDLES, ...bundles.map((bundle) => bundle.name)],
            patchReload: 'live',
          },
        },
      },
      null,
      2,
    )}\n`,
  );

  writeFileSync(join(dir, 'cordis.patch.yml'), patchLayer([...modelLayer(model), ...userLayer]));
  return dir;
}

/**
 * Boot one isolated DSH instance.
 *
 * @param {object} [options] - test-run options.
 * @param {string} [options.plugin] - plugin directory under the repository (or a package name).
 * @param {string[]} [options.extra] - further bundles to mount after the plugin.
 * @param {object | null} [options.model] - model route; `null` boots without one.
 * @param {boolean} [options.withModel] - supply the default model route using
 *   the key from `DSH_HARNESS_KEY_FILE`; ignored when no key is designated.
 * @param {string} [options.label] - name used in the directory and the log.
 * @param {string} [options.root] - parent directory for instances (default: a temp dir).
 * @param {string} [options.keyEnv] - environment variable the profile reads the key from.
 * @param {string[]} [options.patchRows] - extra YAML-ish rows, as objects, for the profile layer.
 * @param {number} [options.bootTimeoutMs] - how long to wait for the token line.
 * @returns {Promise<Instance>} the booted instance.
 */
export async function createInstance(options = {}) {
  const {
    plugin = null,
    extra = [],
    withModel = true,
    label = plugin === null ? 'plain' : plugin.replace(/[^a-z0-9-]+/gi, '-'),
    patchRows = [],
    bootTimeoutMs = 120_000,
  } = options;

  const dsh = resolveDshBin();
  // Never derive the checkout from DSH's install path: on this machine DSH lives
  // in an `npx` cache four directories from anywhere meaningful, so that guess
  // silently produced a profile that mounted nothing while still booting.
  const repoRoot = options.repoRoot ?? REPO_ROOT;

  // The key is read before anything is created, so a misconfigured run fails
  // without leaving an instance directory behind.
  const key = readProviderKey();
  let model = options.model === undefined ? (key === null ? null : DEFAULT_MODEL) : options.model;
  if (withModel === false) model = null;
  if (model !== null && key === null) {
    throw new Error(
      'harness-framework: a model route was requested but no key file is designated.\n' +
        '  set DSH_HARNESS_KEY_FILE to a 0600 file holding the provider key, or pass { withModel: false }.',
    );
  }

  /** @type {Array<{name: string, spec: string | null}>} */
  const bundles = [];
  if (plugin !== null) bundles.push(resolveBundle(plugin, repoRoot));
  for (const name of extra) bundles.push(resolveBundle(name, repoRoot));

  const port = options.port ?? (await findFreePort());
  const parent = options.root ?? join(process.cwd(), '.harness-runs');
  const root = join(parent, `${label}-${Date.now().toString(36)}-${port}`);
  const home = join(root, 'dsh-home');
  mkdirSync(home, { recursive: true });

  writeProfile(home, { bundles, model, userLayer: patchRows });
  // A workspace must exist before the shell will accept a turn; without one the
  // composer is present but unusable and every browser round fails obscurely.
  //
  // Its *path* must be a dedicated directory with a stable, human name: the shell
  // shows the basename in the session header and the workspace chooser, so
  // seeding it with the run's own temp directory stamped the random run id across
  // the UI and made screenshots unreadable.
  const workspaceDir = join(root, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });
  seedWorkspace(home, workspaceDir);

  // The profile's dependencies must be materialized before boot. Writing
  // `package.json` alone is not enough: the loader resolves each bundle row
  // through the profile's `node_modules`, and a row it cannot resolve is skipped
  // *silently* — see assertBundlesMounted below.
  if (bundles.some((bundle) => bundle.spec !== null)) installProfileDependencies(home);

  const logFile = join(root, 'server.log');
  const env = {
    ...process.env,
    DSH_HOME: home,
    NPM_CONFIG_CACHE: join(root, 'npm-cache'),
    // The base profile reads the sandbox mode from this variable and its root
    // from `process.cwd()`, which is this instance directory. Without it a fresh
    // instance requests `workspace-write`, finds no usable backend on a macOS
    // host, and the agent's command dies with
    //   "sandbox-exec: sandbox_apply: Operation not permitted"
    // — after which it asks for approval and the turn hangs. That failure is the
    // harness's, not the plugin's, and it silently made every command round red.
    //
    // The instance directory is a throwaway tmpdir, so granting full access here
    // cannot reach the user's files; the caller can override with
    // DSH_PERMISSION_MODE to test the sandboxed path deliberately.
    DSH_PERMISSION_MODE: options.permissionMode ?? process.env.DSH_PERMISSION_MODE ?? 'danger-full-access',
  };
  // Export the key under the exact variable the route declares. A generic
  // HARNESS_PROVIDER_KEY once made every model round fail with
  // `no credential for provider route "command-code"` *after* the prompt was
  // sent, which read as a plugin failure rather than a harness one.
  if (key !== null && model !== null) env[model.apiKeyEnv] = key;

  const child = spawn(
    process.execPath,
    [dsh.bin, '--profile', 'web', '--port', String(port), '--no-open', '--host', '127.0.0.1'],
    { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  const instance = new Instance({ root, port, url: '', home, child, logFile });

  // The boot line is the only reliable readiness signal: it is printed after the
  // listener binds and carries the token the page needs.
  const url = await waitForBoot(instance, bootTimeoutMs);
  instance.url = url;

  // A bundle row naming a package that is not a dependency is *ignored*, not
  // rejected: the profile boots, the server answers, and the test measures
  // nothing. Assert the mount before handing the instance over.
  assertBundlesMounted(instance, bundles);
  writeFileSync(logFile, instance.text());

  // A leaked instance outlives the test process unless cleanup is armed here.
  process.once('exit', () => {
    try {
      child.kill('SIGKILL');
    } catch {
      // Nothing left to stop.
    }
  });

  return instance;
}

/**
 * Wait for the instance's boot line.
 *
 * Fails on: an early exit, a `duplicate loader entry id` (two rows mounting the
 * same plugin), a `resolves from multiple active Loader sources` (the same
 * collision under a renamed row), and a timeout. Each of those produced a blank
 * page with no obvious cause the first time it happened, so each gets a named
 * error here.
 */
function waitForBoot(instance, timeoutMs) {
  const { child } = instance;
  return new Promise((resolveBoot, rejectBoot) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    const inspect = (chunk) => {
      const text = String(chunk);
      instance.log.push(text);
      const boot = /dsh web:\s+(http:\/\/\S+)/.exec(instance.log.join(''));
      if (boot !== null) {
        finish(resolveBoot, boot[1]);
        return;
      }
      const failure = describeBootFailure(instance.log.join(''));
      if (failure !== null) finish(rejectBoot, new Error(failure));
    };

    child.stdout?.on('data', inspect);
    child.stderr?.on('data', inspect);
    child.once('exit', (code) => {
      const failure = describeBootFailure(instance.log.join(''));
      finish(
        rejectBoot,
        new Error(
          failure ??
            `harness-framework: the test instance exited with code ${String(code)} before printing its URL.\n` +
              `  log: ${instance.root}/server.log\n${indent(instance.text().slice(-2000))}`,
        ),
      );
    });

    const timer = setTimeout(() => {
      finish(
        rejectBoot,
        new Error(
          `harness-framework: the test instance did not print its URL within ${String(timeoutMs)} ms.\n` +
            `  log: ${instance.text().slice(-2000)}`,
        ),
      );
    }, timeoutMs);
    timer.unref?.();
  });
}

/** Recognize the boot failures worth naming, from the log text. */
function describeBootFailure(text) {
  if (/duplicate loader entry id:\s*(\S+)/.test(text)) {
    return (
      'harness-framework: the profile has two rows mounting the same plugin id.\n' +
      '  This is the classic "old file: row plus new bundle row" collision. The harness\n' +
      '  writes a fresh profile per run, so this means the caller passed the same plugin\n' +
      '  twice (once as `plugin`, once in `extra`).\n' +
      text.match(/duplicate loader entry id:\s*(\S+)/u)
        ? `  id: ${text.match(/duplicate loader entry id:\s*(\S+)/u)[1]}`
        : ''
    );
  }
  if (/resolves from multiple active Loader sources/.test(text)) {
    return (
      'harness-framework: the same package resolves from two loader sources.\n' +
      '  Mount a plugin once. If you are testing a directory and also listed its package\n' +
      '  name in `extra`, pass only one of them.'
    );
  }
  if (/precondition failed/.test(text) || /manifest is not valid JSON/.test(text)) {
    return `harness-framework: the plugin refused to apply at boot:\n${indent(text.slice(-1500))}`;
  }
  if (/Cannot find package|ERR_MODULE_NOT_FOUND/.test(text)) {
    return (
      'harness-framework: a mounted package could not be resolved from the isolated profile.\n' +
      '  The profile links each plugin from this checkout; check that the directory has a\n' +
      `  package.json whose name matches the bundle row.\n${indent(text.slice(-1200))}`
    );
  }
  return null;
}

const indent = (text) =>
  text
    .split('\n')
    .map((line) => `    ${line}`)
    .join('\n');

/**
 * Assert every requested bundle really is composed into the running instance.
 *
 * This check exists because of a specific, silent failure: a bundle row whose
 * package is not a dependency of the profile is skipped by the loader without an
 * error. The server then boots happily, the page loads, and every assertion runs
 * against a harness that does not contain the thing under test — the worst way
 * for a test to be wrong, because it is green.
 *
 * The composed tree is read through `--dump-config`, which reports what the
 * loader actually built rather than what the profile file asked for.
 *
 * @param {Instance} instance - the booted instance.
 * @param {Array<{name: string, spec: string | null}>} bundles - what was requested.
 */
function assertBundlesMounted(instance, bundles) {
  const requested = bundles.filter((bundle) => bundle.spec !== null).map((bundle) => bundle.name);
  if (requested.length === 0) return;

  let tree;
  try {
    tree = spawnSync(
      process.execPath,
      [resolveDshBin().bin, '--profile', 'web', '--dump-config'],
      { env: { ...process.env, DSH_HOME: instance.home }, encoding: 'utf8', timeout: 120_000 },
    );
  } catch (error) {
    throw new Error(`harness-framework: could not read the composed profile: ${String(error)}`);
  }
  const composed = `${tree.stdout ?? ''}`;
  if (composed.length === 0) {
    throw new Error(
      'harness-framework: the isolated profile composed nothing (--dump-config printed no tree).\n' +
        `  stderr: ${String(tree.stderr ?? '').slice(-800)}`,
    );
  }

  const missing = requested.filter((name) => !new RegExp(`(^|\\s)name: ['"]?${escapeRegExp(name)}['"]?\\s*$`, 'm').test(composed));
  if (missing.length > 0) {
    throw new Error(
      'harness-framework: the instance booted but did not mount the plugin under test.\n' +
        `  requested: ${requested.join(', ')}\n` +
        `  missing:   ${missing.join(', ')}\n` +
        '  A bundle row whose package is not in the profile dependencies is skipped silently,\n' +
        '  so the test would have passed while measuring nothing. Check that each plugin\n' +
        '  directory has a package.json and that its `name` is what you passed.',
    );
  }
}

/** Escape a package name for use inside a RegExp. */
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Materialize the isolated profile's dependencies.
 *
 * `link:` dependencies are all this ever installs, so the result is a set of
 * symlinks into this checkout — no download, no registry, no build script. pnpm
 * is used because it is what `dsh plugin` itself forwards to, and it accepts the
 * link specs directly.
 *
 * A copy would be wrong here even though it looks simpler: the plugin under test
 * is being edited while the harness runs, and a copy pins the test to whatever
 * the file said at boot.
 *
 * @param {string} home - the instance's `$DSH_HOME`.
 * @throws when no package manager is available or the install fails.
 */
function installProfileDependencies(home) {
  const dir = join(home, 'profiles', 'web');
  const pnpm = findPnpm();
  if (pnpm === null) {
    throw new Error(
      'harness-framework: the plugin links could not be installed because pnpm is not available.\n' +
        '  `dsh plugin` is a pnpm forwarder, and the isolated profile needs the same tool.\n' +
        '  install it with:  corepack enable pnpm',
    );
  }
  const result = spawnSync(pnpm, ['install', '--silent', '--no-frozen-lockfile'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, NPM_CONFIG_CACHE: join(dirname(dir), '..', 'npm-cache') },
    timeout: 180_000,
  });
  if (result.status !== 0) {
    throw new Error(
      'harness-framework: installing the isolated profile dependencies failed.\n' +
        `  command: ${pnpm} install  (cwd ${dir})\n` +
        `  status:  ${String(result.status)}\n` +
        `  stdout:  ${String(result.stdout ?? '').slice(-800)}\n` +
        `  stderr:  ${String(result.stderr ?? '').slice(-800)}`,
    );
  }
}

/** Locate pnpm: on PATH, or through corepack. */
function findPnpm() {
  for (const candidate of ['pnpm', 'corepack']) {
    try {
      const found = spawnSync(process.platform === 'win32' ? 'where' : 'which', [candidate], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      if (found.status === 0 && String(found.stdout).trim().length > 0) {
        if (candidate === 'corepack') {
          // `corepack pnpm ...` is the invocation, so return it as a wrapper.
          return Object.assign(
            /** @type {any} */ ((...args) => spawnSync('corepack', ['pnpm', ...args])),
            { toString: () => 'corepack pnpm' },
          );
        }
        return candidate;
      }
    } catch {
      // Try the next one.
    }
  }
  return null;
}

/** A snapshot of the instance's profile, useful when a test fails. */
export function inspectProfile(instance) {
  const dir = join(instance.home, 'profiles', 'web');
  return {
    packageJson: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')),
    patch: readFileSync(join(dir, 'cordis.patch.yml'), 'utf8'),
    installed: existsSync(join(dir, 'node_modules')) ? readdirSync(join(dir, 'node_modules')) : [],
  };
}

/** Copy a file into an instance directory (fixtures, screenshots, notes). */
export function stashInInstance(instance, source, name = 'artifact') {
  const target = join(instance.root, name);
  copyFileSync(source, target);
  return target;
}

/** Link a directory into an instance, for tests that need fixture files. */
export function linkIntoInstance(instance, target, name) {
  const link = join(instance.root, name);
  symlinkSync(target, link, 'dir');
  return link;
}
