import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import { logger } from "../logger.js";
import { stopChildProcess } from "../proxy.js";
import { buildRuntimeConfig, extractSecrets, redactWireGuardConfig } from "./config.js";
import { ProfileStore } from "./profiles.js";

const MAX_LOG_LINES = 200;
const MAX_RESTART_FAILURES = 5;

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function canConnect(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(timeoutMs, () => done(false));
  });
}

/**
 * Owns one wireproxy child process per profile. wireproxy runs in userspace
 * (no TUN/root), so each profile is just a child process exposing loopback
 * HTTP + SOCKS5 proxies; ptygate manages its lifecycle and log ring.
 */
export class VpnManager {
  constructor({
    store,
    binaryPath = null,
    log = (...args) => logger.log(...args),
    spawnProcess = spawn,
    env = process.env,
    readyTimeoutMs = 15_000,
    restartDelayMs = 2_000,
  } = {}) {
    if (!store) throw new Error("VpnManager requires a ProfileStore");
    this.store = store;
    this.binaryPath = binaryPath;
    this.log = log;
    this.spawnProcess = spawnProcess;
    this.env = env;
    this.readyTimeoutMs = readyTimeoutMs;
    this.restartDelayMs = restartDelayMs;
    /** @type {Map<string, object>} */
    this.runtimes = new Map();
  }

  runtimeFor(id) {
    let runtime = this.runtimes.get(id);
    if (!runtime) {
      runtime = {
        status: "stopped",
        child: null,
        logs: [],
        exitIp: null,
        lastError: null,
        startedAt: null,
        stopping: false,
        failures: 0,
        restartTimer: null,
      };
      this.runtimes.set(id, runtime);
    }
    return runtime;
  }

  #pushLog(id, profileName, line) {
    const runtime = this.runtimeFor(id);
    const clean = String(line).replace(/\r$/, "");
    if (!clean) return;
    runtime.logs.push(clean);
    if (runtime.logs.length > MAX_LOG_LINES) runtime.logs.splice(0, runtime.logs.length - MAX_LOG_LINES);
    this.log(`[vpn:${profileName}] ${clean}`);
  }

  async toPublic(profile) {
    return ProfileStore.toPublic(profile, this.runtimeFor(profile.id));
  }

  async listPublic() {
    const profiles = await this.store.list();
    return Promise.all(profiles.map((p) => this.toPublic(p)));
  }

  async getPublic(id) {
    const profile = await this.store.get(id);
    if (!profile) throw httpError(404, "VPN profile not found.");
    return this.toPublic(profile);
  }

  async start(id) {
    const profile = await this.store.get(id);
    if (!profile) throw httpError(404, "VPN profile not found.");
    if (!this.binaryPath) {
      throw httpError(503, "wireproxy is not installed yet. Open /vpn and use “Install / retry”, or set VPN_WIREPROXY_BIN.");
    }
    const runtime = this.runtimeFor(id);
    if (runtime.status === "running" && runtime.child) return this.toPublic(profile);

    if (runtime.restartTimer) {
      clearTimeout(runtime.restartTimer);
      runtime.restartTimer = null;
    }
    runtime.stopping = false;
    runtime.lastError = null;

    const configText = await this.store.readConfigText(id).catch(() => {
      throw httpError(404, "Stored WireGuard config for this profile is missing.");
    });
    const runtimeConf = this.store.runtimeConfPath(id);
    await fs.mkdir(path.dirname(runtimeConf), { recursive: true, mode: 0o700 });
    const rendered = buildRuntimeConfig(configText, { httpPort: profile.httpPort, socksPort: profile.socksPort });
    await fs.writeFile(runtimeConf, rendered, { mode: 0o600 });
    await fs.chmod(runtimeConf, 0o600).catch(() => {});

    const secrets = extractSecrets(configText);
    const redact = (text) => {
      let out = redactWireGuardConfig(text);
      for (const secret of secrets) if (secret) out = out.split(secret).join("<redacted>");
      return out;
    };

    runtime.status = "starting";
    const child = this.spawnProcess(this.binaryPath, ["-c", runtimeConf], {
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      env: { ...this.env },
    });
    runtime.child = child;

    const forward = (stream) => {
      if (!stream) return;
      let pending = "";
      stream.on("data", (chunk) => {
        pending += chunk.toString();
        let idx;
        while ((idx = pending.indexOf("\n")) >= 0) {
          this.#pushLog(id, profile.name, redact(pending.slice(0, idx)));
          pending = pending.slice(idx + 1);
        }
        if (pending.length > 8192) {
          this.#pushLog(id, profile.name, redact(pending));
          pending = "";
        }
      });
      stream.on("end", () => {
        if (pending) this.#pushLog(id, profile.name, redact(pending));
        pending = "";
      });
    };
    forward(child.stdout);
    forward(child.stderr);

    child.once("exit", (code, signal) => {
      if (runtime.child === child) runtime.child = null;
      const expected = runtime.stopping;
      runtime.status = "stopped";
      runtime.startedAt = null;
      if (expected) return;
      const message = `wireproxy exited unexpectedly (code ${code}, signal ${signal}).`;
      runtime.lastError = message;
      this.log(`[vpn:${profile.name}] ${message}`);
      runtime.failures += 1;
      if (runtime.failures <= MAX_RESTART_FAILURES) {
        runtime.restartTimer = setTimeout(() => {
          runtime.restartTimer = null;
          this.start(id).catch((error) => {
            runtime.lastError = error.message;
          });
        }, this.restartDelayMs * Math.min(runtime.failures, 4));
        runtime.restartTimer.unref?.();
      } else {
        this.log(`[vpn:${profile.name}] giving up auto-restart after ${MAX_RESTART_FAILURES} failures`);
      }
    });
    child.once("error", (error) => {
      runtime.lastError = redact(error.message);
    });

    try {
      await this.#waitReady(runtime, child, profile);
    } catch (error) {
      runtime.status = "error";
      runtime.lastError = redact(String(error.message || error));
      runtime.stopping = true;
      await stopChildProcess(child).catch(() => {});
      const tail = runtime.logs.slice(-3).join(" | ");
      throw httpError(502, `${runtime.lastError}${tail ? ` — ${tail}` : ""}`);
    }

    runtime.status = "running";
    runtime.startedAt = new Date().toISOString();
    runtime.failures = 0;
    this.log(`[vpn:${profile.name}] running: HTTP http://127.0.0.1:${profile.httpPort} SOCKS5 socks5://127.0.0.1:${profile.socksPort} (endpoint ${profile.endpoint})`);
    return this.toPublic(profile);
  }

  async #waitReady(runtime, child, profile) {
    const deadline = Date.now() + this.readyTimeoutMs;
    let lastExit = null;
    const onExit = (code, signal) => { lastExit = `wireproxy exited during startup (code ${code}, signal ${signal})`; };
    child.once("exit", onExit);
    try {
      while (Date.now() < deadline) {
        if (lastExit) throw new Error(lastExit);
        if (await canConnect(profile.httpPort)) {
          if (await canConnect(profile.socksPort)) {
            runtime.exitIp = null;
            return;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      throw new Error(`wireproxy did not open its proxy ports within ${Math.round(this.readyTimeoutMs / 1000)}s`);
    } finally {
      child.off?.("exit", onExit);
    }
  }

  async stop(id) {
    const profile = await this.store.get(id);
    const runtime = this.runtimeFor(id);
    runtime.stopping = true;
    if (runtime.restartTimer) {
      clearTimeout(runtime.restartTimer);
      runtime.restartTimer = null;
    }
    if (runtime.child) await stopChildProcess(runtime.child);
    runtime.child = null;
    runtime.status = "stopped";
    runtime.startedAt = null;
    if (profile) return this.toPublic(profile);
    return { id, status: "stopped", running: false };
  }

  async restart(id) {
    await this.stop(id);
    return this.start(id);
  }

  async remove(id) {
    await this.stop(id);
    this.runtimes.delete(id);
    await this.store.remove(id);
  }

  /** Probe the exit IP through the profile's HTTP proxy (plain HTTP proxy GET). */
  async test(id) {
    const profile = await this.store.get(id);
    if (!profile) throw httpError(404, "VPN profile not found.");
    const runtime = this.runtimeFor(id);
    if (runtime.status !== "running") {
      throw httpError(409, "Profile is not running. Start it before testing.");
    }
    const exitIp = await proxyGetText(profile.httpPort, "api.ipify.org", "/", 12_000);
    const ip = exitIp.trim();
    if (!/^[0-9a-fA-F:.]+$/.test(ip) || ip.length > 45) {
      throw httpError(502, `Unexpected exit-IP response: ${ip.slice(0, 80)}`);
    }
    runtime.exitIp = ip;
    await this.store.patch(id, { lastExitIp: ip }).catch(() => {});
    return { profile: await this.getPublic(id), exitIp: ip };
  }

  async startAuto() {
    const profiles = await this.store.list();
    for (const profile of profiles) {
      if (!profile.autoStart) continue;
      try {
        await this.start(profile.id);
      } catch (error) {
        this.log(`[vpn:${profile.name}] auto-start failed: ${error.message}`);
      }
    }
  }

  async stopAll() {
    await Promise.allSettled([...this.runtimes.keys()].map((id) => this.stop(id)));
  }

  logsFor(id) {
    return [...this.runtimeFor(id).logs];
  }

  isRunning(id) {
    const runtime = this.runtimes.get(id);
    return Boolean(runtime && runtime.status === "running" && runtime.child);
  }
}

/** Minimal HTTP-proxy client: `GET http://<host>/` sent to a loopback proxy. */
function proxyGetText(proxyPort, host, requestPath, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, "127.0.0.1", () => {
      socket.write(
        `GET http://${host}${requestPath} HTTP/1.1\r\nHost: ${host}\r\nAccept: text/plain\r\nConnection: close\r\n\r\n`,
      );
    });
    const chunks = [];
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error("exit-IP probe timed out")));
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const split = raw.indexOf("\r\n\r\n");
      const head = split === -1 ? "" : raw.slice(0, split);
      const body = split === -1 ? raw : raw.slice(split + 4);
      if (!/^HTTP\/\d(?:\.\d)? 2\d\d/.test(head) && head) {
        reject(new Error(`proxy returned: ${head.split("\r\n")[0]}`));
        return;
      }
      resolve(body.trim());
    });
    socket.on("error", reject);
  });
}
