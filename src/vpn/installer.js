import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { logger } from "../logger.js";

export const WIREPROXY_VERSION = "1.1.3";
const RELEASES_BASE = "https://github.com/windtf/wireproxy/releases/download";

// Pinned sha256 for the v1.1.3 release tarballs (from its checksums.txt).
const PINNED_SHA256 = {
  "wireproxy_darwin_amd64.tar.gz": "5d89742a0f381d9508d3ad828a0d300dceee24fa49015427eaff42a23f7a50bd",
  "wireproxy_darwin_arm64.tar.gz": "28d34342c48c309b628d9c06ab4efc05b82fba49821f360605c02139c02547a5",
  "wireproxy_linux_386.tar.gz": "e24340318d5e9ea5f9e5746ec80370736d8712c76c5fa9868d449d69d2373244",
  "wireproxy_linux_amd64.tar.gz": "e88c1d090740373fc606c1bafd81d9a5eadc642cce5667616e20e9d7a444f51c",
  "wireproxy_linux_arm.tar.gz": "19bbc5571f8f7a00e35f6f0d653201f25de2ce1a25659e4a45fb9e00929c954c",
  "wireproxy_linux_arm64.tar.gz": "370e00bd2167960d1ecd1c3c1439715bbaa94a0a110a2040468670c9af6021b6",
  "wireproxy_windows_386.tar.gz": "512bd0b724ef50125f00b6d7e978009caa359066ab7f777ae473f734278f326e",
  "wireproxy_windows_amd64.tar.gz": "bce041ea9fe0f8a3351301dcbe29cdf6a523bb25cf9c62f17ebb5699a8051d0f",
};

const ARCH_MAP = { x64: "amd64", arm64: "arm64", arm: "arm", ia32: "386" };

/**
 * Resolve the release asset for this platform/arch, e.g.
 * `wireproxy_linux_amd64.tar.gz`. Returns null on unsupported platforms.
 */
export function assetFor(platform = process.platform, arch = process.arch) {
  const os = platform === "win32" ? "windows" : platform;
  if (os !== "linux" && os !== "darwin" && os !== "windows") return null;
  const mapped = ARCH_MAP[arch];
  if (!mapped) return null;
  return `wireproxy_${os}_${mapped}.tar.gz`;
}

export function binaryName(platform = process.platform) {
  return platform === "win32" ? "wireproxy.exe" : "wireproxy";
}

function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

async function fetchBuffer(fetchImpl, url) {
  const response = await fetchImpl(url, {
    headers: { "user-agent": "ptygate-vpn-installer" },
    redirect: "follow",
  });
  if (!response || response.ok === false) {
    throw new Error(`Download failed for ${url} (HTTP ${response?.status ?? "network error"})`);
  }
  if (typeof response.arrayBuffer === "function") return Buffer.from(await response.arrayBuffer());
  return Buffer.from(await response.text(), "utf8");
}

/**
 * Fallback downloader via the system `curl`. Node's fetch ignores
 * HTTP(S)_PROXY/ALL_PROXY env vars and some hosts fail direct fetch, while
 * curl honours the proxy environment — so proxied/container setups still
 * install. Never used when a custom fetchImpl is injected (tests).
 */
async function fetchBufferViaCurl(url) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ptygate-vpn-dl-"));
  const dest = path.join(tmpDir, "download");
  try {
    await new Promise((resolve, reject) => {
      const child = spawn("curl", ["-fsSL", "--max-time", "180", "-o", dest, url], {
        stdio: "ignore",
        shell: false,
      });
      child.once("error", reject);
      child.once("exit", (code) =>
        code === 0 ? resolve() : reject(new Error(`curl exited with code ${code}`)),
      );
    });
    return await fs.readFile(dest);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function downloadBuffer(url, { fetchImpl, allowCurlFallback = false, log } = {}) {
  try {
    return await fetchBuffer(fetchImpl, url);
  } catch (error) {
    if (!allowCurlFallback) throw error;
    log?.(`[vpn] fetch failed for ${url} (${error.message}); retrying with curl`);
    try {
      return await fetchBufferViaCurl(url);
    } catch (curlError) {
      throw new Error(`Download failed for ${url}: ${error.message}; curl fallback also failed (${curlError.message})`);
    }
  }
}

async function resolveChecksum({ version, asset, fetchImpl, allowCurlFallback, log }) {
  if (version === WIREPROXY_VERSION && PINNED_SHA256[asset]) return PINNED_SHA256[asset];
  const text = (await downloadBuffer(`${RELEASES_BASE}/v${version}/checksums.txt`, { fetchImpl, allowCurlFallback, log })).toString("utf8");
  for (const line of text.split(/\r?\n/)) {
    const match = /^([a-f0-9]{64})\s+(.+)$/.exec(line.trim());
    if (match && match[2].trim() === asset) return match[1];
  }
  throw new Error(`No checksum published for ${asset} (v${version}); refusing unverified download.`);
}

function defaultExtractTar(archivePath, destDir) {
  return new Promise((resolve, reject) => {
    const child = spawn("tar", ["-xzf", archivePath, "-C", destDir], { stdio: "inherit", shell: false });
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`tar exited with code ${code}`)),
    );
  });
}

async function readJsonFile(file) {
  return fs.readFile(file, "utf8").then(JSON.parse).catch(() => ({}));
}

/**
 * Install (or reuse) the wireproxy binary under `$HOME/.ptygate/vpn/bin`,
 * mirroring the 9router installer: no root, version-pinned, checksum-verified.
 * `VPN_WIREPROXY_BIN` overrides everything (existing system binary),
 * `VPN_WIREPROXY_VERSION` pins a release, `VPN_SKIP_UPDATE=1` reuses disk.
 */
export async function prepareInstall(installDir, options = {}) {
  const {
    env = process.env,
    fetchImpl = globalThis.fetch,
    extractTar = defaultExtractTar,
    log = (...args) => logger.log(...args),
  } = options;
  // Curl fallback only for the real global fetch (never injected test doubles).
  const allowCurlFallback = options.fetchImpl === undefined || options.fetchImpl === globalThis.fetch;

  const binDir = path.join(installDir, "bin");
  const binaryPath = path.join(binDir, binaryName());
  const statePath = path.join(binDir, "version.json");

  const override = env.VPN_WIREPROXY_BIN?.trim();
  if (override) {
    if (!fsSync.existsSync(override)) {
      throw new Error(`VPN_WIREPROXY_BIN is set but not found: ${override}`);
    }
    return { binaryPath: override, version: env.VPN_WIREPROXY_VERSION?.trim() || "external", external: true };
  }

  const requested = (env.VPN_WIREPROXY_VERSION?.trim() || WIREPROXY_VERSION).replace(/^v/, "");
  const skipUpdate = env.VPN_SKIP_UPDATE === "1";
  const state = await readJsonFile(statePath);
  const installed = fsSync.existsSync(binaryPath);

  if (installed && (skipUpdate || state.version === requested)) {
    return { binaryPath, version: state.version || requested, external: false };
  }

  const asset = assetFor();
  if (!asset) {
    throw new Error(`wireproxy has no prebuilt binary for ${process.platform}/${process.arch}. Set VPN_WIREPROXY_BIN.`);
  }

  const url = `${RELEASES_BASE}/v${requested}/${asset}`;
  log(`[vpn] downloading wireproxy v${requested} from ${url}`);
  const archive = await downloadBuffer(url, { fetchImpl, allowCurlFallback, log });
  const expected = await resolveChecksum({ version: requested, asset, fetchImpl, allowCurlFallback, log });
  const actual = sha256Hex(archive);
  if (actual !== expected) {
    throw new Error(`wireproxy checksum mismatch for ${asset} (expected ${expected}, got ${actual}); refusing to install.`);
  }

  await fs.mkdir(binDir, { recursive: true });
  const archivePath = path.join(binDir, `.download-${asset}`);
  await fs.writeFile(archivePath, archive);
  try {
    await extractTar(archivePath, binDir);
  } finally {
    await fs.rm(archivePath, { force: true }).catch(() => {});
  }
  if (!fsSync.existsSync(binaryPath)) {
    throw new Error(`wireproxy archive did not contain ${binaryName()}.`);
  }
  await fs.chmod(binaryPath, 0o755).catch(() => {});
  await fs.writeFile(
    statePath,
    `${JSON.stringify({ version: requested, asset, sha256: actual, installedAt: new Date().toISOString() }, null, 2)}\n`,
  );
  log(`[vpn] installed wireproxy v${requested} (sha256 verified)`);
  return { binaryPath, version: requested, external: false };
}

/** Quick synchronous check used by tests/status to see if an override binary exists. */
export function existingBinary(installDir, env = process.env) {
  const override = env.VPN_WIREPROXY_BIN?.trim();
  if (override) return fsSync.existsSync(override) ? override : null;
  const candidate = path.join(installDir, "bin", binaryName());
  return fsSync.existsSync(candidate) ? candidate : null;
}
