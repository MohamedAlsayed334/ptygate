import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";

import { logger } from "../logger.js";

const PACKAGE_NAME = "@deepseek-ai/dsh";
const DEFAULT_VERSION = "latest";
const REGISTRY_BASE = "https://registry.npmjs.org/@deepseek-ai/dsh";

function readJsonFile(file) {
  return fs.readFile(file, "utf8").then(JSON.parse).catch(() => ({}));
}

function timeoutSignal(ms) {
  return typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(ms) : undefined;
}

export function checkNodeVersion(version = process.versions.node) {
  const [major, minor] = String(version).split(".").map(Number);
  if (major < 24 || (major === 24 && minor < 9)) {
    throw new Error(
      `DeepSeek Harness requires Node.js >=24.9.0; current runtime is ${version}.`,
    );
  }
}

function runCommand(command, args, options, spawnProcess, env) {
  return new Promise((resolve, reject) => {
    const child = spawnProcess(command, args, {
      stdio: "inherit",
      shell: false,
      env,
      ...options,
    });
    child.once("error", (error) => {
      if (error.code === "ENOENT") {
        reject(new Error(`Could not find '${command}' in PATH (${env.PATH}).`));
      } else {
        reject(error);
      }
    });
    child.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`${command} ${args[0]} failed with exit code ${code}`)),
    );
  });
}

/** Resolve an npm dist-tag (default `latest`) to a concrete version. */
export async function resolveLatestVersion(fetchImpl = globalThis.fetch, tag = "latest") {
  const url = `${REGISTRY_BASE}/${encodeURIComponent(tag)}`;
  const response = await fetchImpl(url, {
    headers: { accept: "application/json", "user-agent": "ptygate-dsh-installer" },
    signal: timeoutSignal(15_000),
  });
  if (!response.ok) {
    throw new Error(`Could not fetch ${PACKAGE_NAME} version info (HTTP ${response.status})`);
  }
  const body = await response.json();
  if (!body?.version || typeof body.version !== "string") {
    throw new Error(`npm registry did not return a ${PACKAGE_NAME} version`);
  }
  return body.version;
}

async function readInstalledPackageVersion(installDir) {
  const pkg = await readJsonFile(path.join(installDir, "node_modules", "@deepseek-ai", "dsh", "package.json"));
  return typeof pkg?.version === "string" ? pkg.version : null;
}

/**
 * Install or update @deepseek-ai/dsh under `$HOME/.ptygate/deepseek-harness`.
 * Follows npm `latest` by default unless pinned or DEEPSEEK_HARNESS_SKIP_UPDATE=1.
 */
export async function preparePackage(installDir, options = {}) {
  const {
    env = process.env,
    fetchImpl = globalThis.fetch,
    spawnProcess = spawn,
    log = (...args) => logger.log(...args),
  } = options;

  checkNodeVersion();
  await fs.mkdir(installDir, { recursive: true });

  const tmpDir = path.join(path.dirname(installDir), "tmp");
  await fs.mkdir(tmpDir, { recursive: true }).catch(() => {});

  const npmEnv = {
    ...env,
    PATH: [env.PATH, "/usr/local/bin", "/usr/bin", "/bin"].filter(Boolean).join(path.delimiter),
    TMPDIR: env.TMPDIR || tmpDir,
    npm_config_cache: env.npm_config_cache || path.join(path.dirname(installDir), ".npm"),
    npm_config_audit: "false",
    npm_config_fund: "false",
  };

  const entry = path.join(installDir, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
  const packageJson = path.join(installDir, "package.json");
  const statePath = path.join(installDir, "install.json");

  if (!fsSync.existsSync(packageJson)) {
    await fs.writeFile(
      packageJson,
      `${JSON.stringify({ name: "ptygate-deepseek-harness", private: true, type: "module" }, null, 2)}\n`,
    );
  }

  let state = await readJsonFile(statePath);
  const installed = await fs.stat(entry).then(
    (stat) => stat.isFile(),
    () => false,
  );

  const requested = env.DEEPSEEK_HARNESS_VERSION?.trim() || DEFAULT_VERSION;
  const skipUpdate = env.DEEPSEEK_HARNESS_SKIP_UPDATE === "1";

  if (installed && skipUpdate) {
    const ver = state.version || (await readInstalledPackageVersion(installDir)) || requested;
    return { cwd: installDir, entry, version: ver };
  }

  const isDistTag = /^[a-z][a-z0-9-]*$/i.test(requested);
  let targetVersion = requested;
  let versionCheckFailed = false;
  if (isDistTag) {
    try {
      targetVersion = await resolveLatestVersion(fetchImpl, requested);
    } catch (error) {
      if (!installed) throw new Error(`Could not resolve ${requested} ${PACKAGE_NAME} version: ${error.message}`);
      versionCheckFailed = true;
      targetVersion = state.version || requested;
      log(`[deepseek-harness] version check failed, reusing installed package: ${error.message}`);
    }
  }

  const upToDate =
    installed &&
    (versionCheckFailed || (state.arch === process.arch && state.version === targetVersion));

  if (upToDate) {
    return { cwd: installDir, entry, version: state.version || targetVersion };
  }

  log(`[deepseek-harness] installing ${PACKAGE_NAME}@${targetVersion} into ${installDir}`);
  let reused = false;
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  try {
    await runCommand(
      npmBin,
      ["install", "--prefix", installDir, "--no-save", "--omit=dev", `${PACKAGE_NAME}@${targetVersion}`],
      { cwd: installDir },
      spawnProcess,
      npmEnv,
    );
  } catch (error) {
    if (!installed) throw error;
    reused = true;
    log(`[deepseek-harness] npm install failed, reusing installed package: ${error.message}`);
  }

  await fs.access(entry);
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
  log(`[deepseek-harness] installed ${PACKAGE_NAME}@${installedVersion}`);
  return { cwd: installDir, entry, version: installedVersion };
}
