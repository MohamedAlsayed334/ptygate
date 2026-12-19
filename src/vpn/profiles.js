import crypto from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { freeLoopbackPort } from "../proxy.js";
import { parseWireGuardConfig, validatePort, VpnConfigError } from "./config.js";

const MAX_PROFILES = 32;

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

export function validateProfileName(name) {
  if (typeof name !== "string") throw new VpnConfigError("Profile name is required.");
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 64 || /[\r\n\0]/.test(trimmed)) {
    throw new VpnConfigError("Profile name must be 1-64 characters without line breaks.");
  }
  return trimmed;
}

async function readJsonArray(file) {
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * On-disk VPN profile store under `$HOME/.ptygate/vpn/`:
 * `profiles.json` holds metadata only (never key material), the raw
 * WireGuard config per profile lives in `configs/<id>.conf` at mode 0600.
 */
export class ProfileStore {
  constructor(vpnDir) {
    this.dir = vpnDir;
    this.file = path.join(vpnDir, "profiles.json");
    this.confDir = path.join(vpnDir, "configs");
    this.runtimeDir = path.join(vpnDir, "runtime");
  }

  async init() {
    await fs.mkdir(this.confDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(this.runtimeDir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.dir, 0o700).catch(() => {});
    await fs.chmod(this.confDir, 0o700).catch(() => {});
  }

  confPath(id) {
    return path.join(this.confDir, `${id}.conf`);
  }

  runtimeConfPath(id) {
    return path.join(this.runtimeDir, `${id}.conf`);
  }

  async list() {
    return readJsonArray(this.file);
  }

  async get(id) {
    const profiles = await this.list();
    return profiles.find((p) => p.id === id) || null;
  }

  async readConfigText(id) {
    return fs.readFile(this.confPath(id), "utf8");
  }

  async #save(profiles) {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify(profiles, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(tmp, this.file);
    await fs.chmod(this.file, 0o600).catch(() => {});
  }

  async #allocatePorts(existing, requestedHttp, requestedSocks) {
    const used = new Set();
    for (const p of existing) {
      used.add(p.httpPort);
      used.add(p.socksPort);
    }
    let httpPort = requestedHttp === undefined || requestedHttp === null || requestedHttp === ""
      ? await freeLoopbackPort()
      : validatePort(requestedHttp, "HTTP port");
    let socksPort = requestedSocks === undefined || requestedSocks === null || requestedSocks === ""
      ? await freeLoopbackPort()
      : validatePort(requestedSocks, "SOCKS5 port");
    let guard = 0;
    while ((used.has(httpPort) || used.has(socksPort) || httpPort === socksPort) && guard++ < 50) {
      if (requestedHttp) throw new VpnConfigError(`HTTP port ${httpPort} is already used by another profile.`);
      if (requestedSocks) throw new VpnConfigError(`SOCKS5 port ${socksPort} is already used by another profile.`);
      httpPort = await freeLoopbackPort();
      socksPort = await freeLoopbackPort();
    }
    if (httpPort === socksPort) throw new VpnConfigError("HTTP and SOCKS5 ports must differ.");
    return { httpPort, socksPort };
  }

  async create({ name, configText, autoStart = false, httpPort, socksPort } = {}) {
    const profiles = await this.list();
    if (profiles.length >= MAX_PROFILES) {
      throw httpError(400, `At most ${MAX_PROFILES} VPN profiles are supported.`);
    }
    const cleanName = validateProfileName(name);
    if (profiles.some((p) => p.name.toLowerCase() === cleanName.toLowerCase())) {
      throw new VpnConfigError(`A profile named "${cleanName}" already exists.`);
    }
    const parsed = parseWireGuardConfig(configText);
    const ports = await this.#allocatePorts(profiles, httpPort, socksPort);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const profile = {
      id,
      name: cleanName,
      endpoint: parsed.endpoint,
      publicKey: parsed.publicKey,
      autoStart: Boolean(autoStart),
      httpPort: ports.httpPort,
      socksPort: ports.socksPort,
      proxyPoolId: null,
      boundProvider: null,
      lastExitIp: null,
      createdAt: now,
      updatedAt: now,
    };
    await fs.mkdir(this.confDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(this.confPath(id), `${String(configText).trim()}\n`, { mode: 0o600 });
    await fs.chmod(this.confPath(id), 0o600).catch(() => {});
    profiles.push(profile);
    await this.#save(profiles);
    return profile;
  }

  /** Patch metadata fields (name/autoStart/ports/pool binding). Config handled separately. */
  async patch(id, updates = {}) {
    const profiles = await this.list();
    const profile = profiles.find((p) => p.id === id);
    if (!profile) throw httpError(404, "VPN profile not found.");
    if (updates.name !== undefined) {
      const cleanName = validateProfileName(updates.name);
      if (profiles.some((p) => p.id !== id && p.name.toLowerCase() === cleanName.toLowerCase())) {
        throw new VpnConfigError(`A profile named "${cleanName}" already exists.`);
      }
      profile.name = cleanName;
    }
    if (updates.autoStart !== undefined) profile.autoStart = Boolean(updates.autoStart);
    if (updates.httpPort !== undefined) profile.httpPort = validatePort(updates.httpPort, "HTTP port");
    if (updates.socksPort !== undefined) profile.socksPort = validatePort(updates.socksPort, "SOCKS5 port");
    if (profile.httpPort === profile.socksPort) {
      throw new VpnConfigError("HTTP and SOCKS5 ports must differ.");
    }
    const clash = profiles.find(
      (p) => p.id !== id && (p.httpPort === profile.httpPort || p.socksPort === profile.socksPort ||
        p.httpPort === profile.socksPort || p.socksPort === profile.httpPort),
    );
    if (clash) throw new VpnConfigError(`Ports clash with profile "${clash.name}".`);
    if (updates.proxyPoolId !== undefined) profile.proxyPoolId = updates.proxyPoolId || null;
    if (updates.boundProvider !== undefined) profile.boundProvider = updates.boundProvider || null;
    if (updates.lastExitIp !== undefined) profile.lastExitIp = updates.lastExitIp || null;
    profile.updatedAt = new Date().toISOString();
    await this.#save(profiles);
    return profile;
  }

  /** Replace the stored WireGuard config; returns refreshed endpoint metadata. */
  async replaceConfig(id, configText) {
    const profile = await this.get(id);
    if (!profile) throw httpError(404, "VPN profile not found.");
    const parsed = parseWireGuardConfig(configText);
    await fs.writeFile(this.confPath(id), `${String(configText).trim()}\n`, { mode: 0o600 });
    await fs.chmod(this.confPath(id), 0o600).catch(() => {});
    return this.patch(id, {});
  }

  async remove(id) {
    const profiles = await this.list();
    const next = profiles.filter((p) => p.id !== id);
    if (next.length === profiles.length) throw httpError(404, "VPN profile not found.");
    await this.#save(next);
    await fs.rm(this.confPath(id), { force: true }).catch(() => {});
    await fs.rm(this.runtimeConfPath(id), { force: true }).catch(() => {});
    if (!fsSync.existsSync(this.confPath(id))) return true;
    return true;
  }

  /** Public, secret-free view of a profile (safe to send to the browser). */
  static toPublic(profile, runtime = {}) {
    return {
      id: profile.id,
      name: profile.name,
      endpoint: profile.endpoint,
      publicKey: profile.publicKey,
      autoStart: Boolean(profile.autoStart),
      httpPort: profile.httpPort,
      socksPort: profile.socksPort,
      proxyHttp: `http://127.0.0.1:${profile.httpPort}`,
      proxySocks5: `socks5://127.0.0.1:${profile.socksPort}`,
      proxyPoolId: profile.proxyPoolId || null,
      boundProvider: profile.boundProvider || null,
      lastExitIp: profile.lastExitIp || runtime.exitIp || null,
      status: runtime.status || "stopped",
      running: runtime.status === "running",
      startedAt: runtime.startedAt || null,
      lastError: runtime.lastError || null,
      hasConfig: true,
      createdAt: profile.createdAt,
      updatedAt: profile.updatedAt,
    };
  }
}
