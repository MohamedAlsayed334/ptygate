import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { logger } from "../logger.js";

const REPO = "router-for-me/CLIProxyAPI";
const LATEST_API_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
const LATEST_WEB_URL = `https://github.com/${REPO}/releases/latest`;
const BINARY_NAME = "cli-proxy-api";
const USER_AGENT = "ptygate-cliproxyapi-installer";

/** Detect the libc flavour so Alpine selects the portable musl build. */
export function detectLibc() {
  if (fsSync.existsSync("/etc/alpine-release")) return "musl";
  for (const dir of ["/lib", "/usr/lib"]) {
    try {
      if (fsSync.readdirSync(dir).some((name) => name.startsWith("ld-musl-"))) return "musl";
    } catch {
      /* directory missing or unreadable */
    }
  }
  return "glibc";
}

function archToken(arch) {
  if (arch === "arm64") return "aarch64";
  if (arch === "x64") return "amd64";
  throw new Error(`CLIProxyAPI has no Linux build for architecture "${arch}"`);
}

/** Map a Node architecture name and libc to the matching CLIProxyAPI release asset. */
export function selectAsset(release, arch = process.arch, libc = detectLibc()) {
  const target = archToken(arch);
  const suffix = `linux_${target}${libc === "musl" ? "_no-plugin" : ""}.tar.gz`;
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const asset =
    assets.find((item) => item.name?.endsWith(suffix) && !item.name.includes("no-plugin")) ??
    assets.find((item) => item.name?.endsWith(suffix));
  if (!asset) {
    throw new Error(`CLIProxyAPI ${release?.tag_name ?? "latest"} has no ${suffix} asset`);
  }
  return asset;
}

function timeoutSignal(ms) {
  return typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(ms) : undefined;
}

/**
 * Fallback release resolver when GitHub REST API hits an unauthenticated rate limit (403/429).
 * Resolves the latest release tag via redirect and constructs verified download URLs.
 */
async function fetchReleaseViaWebRedirect(fetchImpl, arch, libc) {
  const res = await fetchImpl(LATEST_WEB_URL, {
    redirect: "manual",
    headers: { "user-agent": USER_AGENT },
    signal: timeoutSignal(20_000),
  });

  let finalUrl = res.headers?.get?.("location") || res.url || "";
  if (!finalUrl && res.ok) finalUrl = res.url || "";
  const match = finalUrl.match(/\/releases\/tag\/([^/?#]+)/);
  if (!match) {
    throw new Error(`Could not resolve latest CLIProxyAPI release tag from ${LATEST_WEB_URL}`);
  }

  const tag = decodeURIComponent(match[1]);
  const bareVersion = tag.replace(/^v/i, "");
  const target = archToken(arch);
  const assetName = `CLIProxyAPI_${bareVersion}_linux_${target}${libc === "musl" ? "_no-plugin" : ""}.tar.gz`;
  const baseDownload = `https://github.com/${REPO}/releases/download/${encodeURIComponent(tag)}`;

  return {
    tag_name: tag,
    assets: [
      { name: assetName, browser_download_url: `${baseDownload}/${assetName}` },
      { name: "checksums.txt", browser_download_url: `${baseDownload}/checksums.txt` },
    ],
  };
}

async function fetchRelease({ fetchImpl, version, env, arch, libc }) {
  const pinned = version && version.toLowerCase() !== "latest" ? version : null;
  const url = pinned
    ? `https://api.github.com/repos/${REPO}/releases/tags/${encodeURIComponent(pinned)}`
    : LATEST_API_URL;
  const headers = {
    "user-agent": USER_AGENT,
    accept: "application/vnd.github+json",
  };
  if (env.GITHUB_TOKEN) headers.authorization = `Bearer ${env.GITHUB_TOKEN}`;

  const response = await fetchImpl(url, { headers, signal: timeoutSignal(20_000) });
  if (!response.ok) {
    if (!pinned && (response.status === 403 || response.status === 429)) {
      return fetchReleaseViaWebRedirect(fetchImpl, arch, libc);
    }
    throw new Error(`Could not fetch CLIProxyAPI release info (HTTP ${response.status})`);
  }
  return response.json();
}

async function downloadAsset(asset, destination, fetchImpl) {
  const response = await fetchImpl(asset.browser_download_url, {
    headers: { "user-agent": USER_AGENT },
    signal: timeoutSignal(180_000),
  });
  if (!response.ok || !response.body) {
    throw new Error(`Could not download ${asset.name} (HTTP ${response.status})`);
  }
  await pipeline(Readable.fromWeb(response.body), fsSync.createWriteStream(destination));
}

async function verifyChecksum(asset, release, tarPath, fetchImpl) {
  const checksums = release.assets?.find((item) => item.name === "checksums.txt");
  if (!checksums) throw new Error("Release has no checksums.txt; refusing to install an unverified binary");

  const response = await fetchImpl(checksums.browser_download_url, {
    headers: { "user-agent": USER_AGENT },
    signal: timeoutSignal(20_000),
  });
  if (!response.ok) throw new Error(`Could not fetch checksums.txt (HTTP ${response.status})`);

  const text = await response.text();
  const matchedLine = text
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => {
      const parts = entry.split(/\s+/);
      return parts.length >= 2 && parts[1].replace(/^\*/, "") === asset.name;
    });

  const expected = matchedLine?.split(/\s+/)[0];
  if (!expected || !/^[a-f0-9]{64}$/i.test(expected)) {
    throw new Error(`checksums.txt has no valid entry for ${asset.name}`);
  }

  const hash = crypto.createHash("sha256");
  for await (const chunk of fsSync.createReadStream(tarPath)) hash.update(chunk);
  if (hash.digest("hex").toLowerCase() !== expected.toLowerCase()) {
    throw new Error("CLIProxyAPI checksum mismatch; refusing to install");
  }
}

async function findBinary(dir, depth = 0) {
  if (depth > 4) return null;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name === BINARY_NAME) return path.join(dir, entry.name);
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const found = await findBinary(path.join(dir, entry.name), depth + 1);
      if (found) return found;
    }
  }
  return null;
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

async function extractBinary(tarPath, installDir, spawnProcess) {
  const staging = path.join(installDir, `.stage-${crypto.randomBytes(4).toString("hex")}`);
  await fs.mkdir(staging, { recursive: true });
  try {
    await runCommand("tar", ["-xzf", tarPath, "-C", staging], {}, spawnProcess);
    const source = await findBinary(staging);
    if (!source) throw new Error(`Archive did not contain ${BINARY_NAME}`);

    const target = path.join(installDir, BINARY_NAME);
    const tempTarget = path.join(installDir, `.${BINARY_NAME}.tmp-${crypto.randomBytes(4).toString("hex")}`);
    await fs.copyFile(source, tempTarget);
    await fs.chmod(tempTarget, 0o755);
    await fs.rename(tempTarget, target);
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
    await fs.rm(tarPath, { force: true });
  }
}

/**
 * Download and SHA-256 verify the latest (or pinned) CLIProxyAPI Linux binary.
 * Existing verified binaries are reused if GitHub is temporarily unreachable.
 */
export async function prepareInstall(installDir, options = {}) {
  const {
    env = process.env,
    fetchImpl = globalThis.fetch,
    spawnProcess = spawn,
    log = (...args) => logger.log(...args),
  } = options;

  await fs.mkdir(installDir, { recursive: true });
  const binary = path.join(installDir, BINARY_NAME);
  const statePath = path.join(installDir, "install.json");
  let state = {};
  try {
    state = JSON.parse(await fs.readFile(statePath, "utf8"));
  } catch {
    /* first install */
  }

  const installed = await fs.stat(binary).then(
    (stat) => stat.isFile() && (stat.mode & 0o111) !== 0,
    () => false,
  );

  const rawVersion = env.CLIPROXYAPI_VERSION?.trim();
  const pinned = rawVersion && rawVersion.toLowerCase() !== "latest" ? rawVersion : null;
  const skipUpdate = env.CLIPROXYAPI_SKIP_UPDATE === "1";
  const libc = detectLibc();

  let release = null;
  let releaseCheckFailed = false;
  if (!installed || !skipUpdate || pinned) {
    try {
      release = await fetchRelease({ fetchImpl, version: pinned, env, arch: process.arch, libc });
    } catch (error) {
      if (!installed) throw error;
      releaseCheckFailed = true;
      log(`[cliproxyapi] release check failed, using installed binary: ${error.message}`);
    }
  }

  const targetTag = release?.tag_name ?? state.version ?? null;
  const upToDate =
    installed &&
    (releaseCheckFailed ||
      (skipUpdate && !pinned) ||
      (state.arch === process.arch && (!targetTag || state.version === targetTag)));

  if (!upToDate) {
    if (!release) throw new Error("Cannot determine which CLIProxyAPI build to install");
    const asset = selectAsset(release, process.arch, libc);
    const tarPath = path.join(installDir, `download-${crypto.randomBytes(4).toString("hex")}.tar.gz`);
    log(`[cliproxyapi] installing ${release.tag_name} (${asset.name})`);
    try {
      await downloadAsset(asset, tarPath, fetchImpl);
      await verifyChecksum(asset, release, tarPath, fetchImpl);
      await extractBinary(tarPath, installDir, spawnProcess);
    } finally {
      await fs.rm(tarPath, { force: true });
    }
    await fs.writeFile(
      statePath,
      JSON.stringify(
        { version: release.tag_name, asset: asset.name, arch: process.arch, installedAt: new Date().toISOString() },
        null,
        2,
      ),
    );
    log(`[cliproxyapi] installed ${release.tag_name} at ${binary}`);
  }

  await fs.access(binary);
  return { cwd: installDir, binary, version: release?.tag_name ?? state.version ?? "installed" };
}
