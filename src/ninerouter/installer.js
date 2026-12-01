import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

import { logger } from "../logger.js";

const DEFAULT_VERSION = "latest";
const REGISTRY_BASE = "https://registry.npmjs.org/9router";
const WREQ_JS_VERSION = "^3.2.0";

function readJsonFile(file) {
  return fs.readFile(file, "utf8").then(JSON.parse).catch(() => ({}));
}

function timeoutSignal(ms) {
  return typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(ms) : undefined;
}

function runCommand(command, args, options, spawnProcess) {
  return new Promise((resolve, reject) => {
    const child = spawnProcess(command, args, { stdio: "inherit", shell: false, ...options });
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`${command} exited with code ${code}`)),
    );
  });
}

/** Resolve an npm dist-tag (default `latest`) to a concrete version. */
export async function resolveLatestVersion(fetchImpl = globalThis.fetch, tag = "latest") {
  const url = `${REGISTRY_BASE}/${encodeURIComponent(tag)}`;
  const response = await fetchImpl(url, {
    headers: { accept: "application/json", "user-agent": "ptygate-ninerouter-installer" },
    signal: timeoutSignal(15_000),
  });
  if (!response.ok) throw new Error(`Could not fetch 9router version info (HTTP ${response.status})`);
  const body = await response.json();
  if (!body?.version || typeof body.version !== "string") {
    throw new Error("npm registry did not return a 9router version");
  }
  return body.version;
}

async function readInstalledPackageVersion(installDir) {
  const pkg = await readJsonFile(path.join(installDir, "node_modules", "9router", "package.json"));
  return typeof pkg?.version === "string" ? pkg.version : null;
}

/**
 * 9router loads wreq-js on demand from <DATA_DIR>/runtime for opencode requests.
 * Preinstall it so the first model request never triggers a nested npm install.
 */
async function ensureWreqJs(installDir, npmEnv, spawnProcess, log) {
  const runtimeDir = path.join(installDir, "data", "runtime");
  const packagePath = path.join(runtimeDir, "package.json");
  const modulePath = path.join(runtimeDir, "node_modules", "wreq-js", "package.json");
  if (fsSync.existsSync(modulePath)) return;

  await fs.mkdir(runtimeDir, { recursive: true });
  if (!fsSync.existsSync(packagePath)) {
    await fs.writeFile(
      packagePath,
      `${JSON.stringify({ name: "9router-runtime", private: true }, null, 2)}\n`,
    );
  }
  log(`[9router] installing wreq-js into ${runtimeDir}`);
  try {
    await runCommand(
      process.platform === "win32" ? "npm.cmd" : "npm",
      ["install", "--global=false", "--no-audit", "--no-fund", "--prefer-online", `wreq-js@${WREQ_JS_VERSION}`],
      { cwd: runtimeDir, env: npmEnv, stdio: "ignore" },
      spawnProcess,
    );
    log("[9router] wreq-js ready");
  } catch (error) {
    // Other providers work without it; do not take the whole gateway down.
    log(`[9router] could not preinstall wreq-js: ${error.message}`);
  }
}

/**
 * Install the published npm package into `$HOME/.ptygate/ninerouter` so ptygate
 * never requires root or a global npm prefix. Follows npm `latest` by default.
 */
export async function prepareInstall(installDir, options = {}) {
  const {
    env = process.env,
    fetchImpl = globalThis.fetch,
    spawnProcess = spawn,
    log = (...args) => logger.log(...args),
  } = options;

  const requested = env.NINEROUTER_VERSION?.trim() || DEFAULT_VERSION;
  const skipUpdate = env.NINEROUTER_SKIP_UPDATE === "1";
  const serverPath = path.join(installDir, "node_modules", "9router", "app", "custom-server.js");
  const statePath = path.join(installDir, "install.json");

  await fs.mkdir(installDir, { recursive: true });
  const tmpDir = path.join(path.dirname(installDir), "tmp");
  await fs.mkdir(tmpDir, { recursive: true }).catch(() => {});

  const npmEnv = {
    ...env,
    DATA_DIR: path.join(installDir, "data"),
    TMPDIR: env.TMPDIR || tmpDir,
    npm_config_cache: env.npm_config_cache || path.join(path.dirname(installDir), ".npm"),
    npm_config_audit: "false",
    npm_config_fund: "false",
  };

  const finish = async (result) => {
    await ensureWreqJs(installDir, npmEnv, spawnProcess, log);
    return result;
  };

  const packagePath = path.join(installDir, "package.json");
  if (!fsSync.existsSync(packagePath)) {
    await fs.writeFile(
      packagePath,
      `${JSON.stringify({ name: "ptygate-ninerouter", private: true, version: "1.0.0" }, null, 2)}\n`,
    );
  }

  let state = await readJsonFile(statePath);
  const installed = await fs.stat(serverPath).then(
    (stat) => stat.isFile(),
    () => false,
  );
  if (installed && skipUpdate) {
    return finish({ cwd: path.dirname(serverPath), serverPath, version: state.version || requested });
  }

  const isDistTag = /^[a-z][a-z0-9-]*$/i.test(requested);
  let targetVersion = requested;
  let versionCheckFailed = false;
  if (isDistTag) {
    try {
      targetVersion = await resolveLatestVersion(fetchImpl, requested);
    } catch (error) {
      if (!installed) throw new Error(`Could not resolve ${requested} 9router version: ${error.message}`);
      versionCheckFailed = true;
      targetVersion = state.version || requested;
      log(`[9router] version check failed, reusing installed package: ${error.message}`);
    }
  }

  const upToDate =
    installed &&
    (versionCheckFailed || (state.arch === process.arch && state.version === targetVersion));

  if (upToDate) {
    return finish({ cwd: path.dirname(serverPath), serverPath, version: state.version || targetVersion });
  }

  log(`[9router] installing 9router@${targetVersion} into ${installDir}`);
  let reused = false;
  try {
    await runCommand(
      process.platform === "win32" ? "npm.cmd" : "npm",
      ["install", "--prefix", installDir, "--no-save", "--omit=dev", `9router@${targetVersion}`],
      { cwd: installDir, env: npmEnv },
      spawnProcess,
    );
  } catch (error) {
    if (!installed) throw error;
    reused = true;
    log(`[9router] npm install failed, reusing installed package: ${error.message}`);
  }

  await fs.access(serverPath);
  const actualVersion = await readInstalledPackageVersion(installDir);
  const installedVersion = reused
    ? state.version || actualVersion || targetVersion
    : actualVersion || targetVersion;

  state = {
    version: installedVersion,
    arch: process.arch,
    installedAt: new Date().toISOString(),
  };
  await fs.writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`);
  log(`[9router] installed 9router@${installedVersion}`);
  return finish({ cwd: path.dirname(serverPath), serverPath, version: installedVersion });
}

/**
 * 9router's published tarball omits sql.js' wasm from its bundled app, and its
 * own CLI repairs that at startup via hooks/sqliteRuntime.js before spawning
 * custom-server.js with an extended NODE_PATH. Mirror that here so SQLite routes work.
 */
export async function prepareChildEnv({ serverPath, dataDir, env = process.env, log = () => {} }) {
  const packageRoot = path.dirname(path.dirname(serverPath));
  const hookPath = path.join(packageRoot, "hooks", "sqliteRuntime.js");
  const childEnv = { ...env, DATA_DIR: dataDir };
  if (!fsSync.existsSync(hookPath)) return childEnv;

  let hooks;
  try {
    hooks = createRequire(path.join(packageRoot, "package.json"))(hookPath);
  } catch (error) {
    log(`[9router] could not load SQLite runtime hook: ${error.message}`);
    return childEnv;
  }

  const previousDataDir = process.env.DATA_DIR;
  let runtimeEnv = childEnv;
  try {
    process.env.DATA_DIR = dataDir;
    try {
      hooks.ensureSqliteRuntime?.({ silent: true });
    } catch (error) {
      log(`[9router] SQLite runtime self-check failed: ${error.message}`);
    }
    try {
      if (hooks.buildEnvWithRuntime) runtimeEnv = hooks.buildEnvWithRuntime(childEnv);
    } catch (error) {
      log(`[9router] could not extend NODE_PATH: ${error.message}`);
    }
  } finally {
    if (previousDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previousDataDir;
  }

  const bundledWasm = path.join(packageRoot, "app", "node_modules", "sql.js", "dist", "sql-wasm.wasm");
  if (!fsSync.existsSync(bundledWasm)) {
    const runtimeWasm = path.join(dataDir, "runtime", "node_modules", "sql.js", "dist", "sql-wasm.wasm");
    if (fsSync.existsSync(runtimeWasm)) {
      try {
        await fs.mkdir(path.dirname(bundledWasm), { recursive: true });
        await fs.copyFile(runtimeWasm, bundledWasm);
      } catch (error) {
        log(`[9router] could not restore sql.js wasm: ${error.message}`);
      }
    }
  }
  return runtimeEnv;
}
