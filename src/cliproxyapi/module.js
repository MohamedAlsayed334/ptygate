import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

import { logger } from "../logger.js";
import {
  createHttpProxy,
  createWsUpgradeProxy,
  forwardChildLogs,
  freeLoopbackPort,
  stopChildProcess,
} from "../proxy.js";
import { detectLibc, prepareInstall, selectAsset } from "./installer.js";

export { detectLibc, prepareInstall, selectAsset };

export const PREFIX = "/cpa";
const STARTUP_TIMEOUT_MS = 90_000;

/** Render the v8 config layout with loopback binding and private keys. */
export function renderConfig({ port, apiKey, managementKey, allowRemote = true }) {
  return [
    "config-version: 8",
    "",
    "server:",
    '  host: "127.0.0.1"',
    `  port: ${port}`,
    "",
    "management:",
    `  allow-remote: ${allowRemote ? "true" : "false"}`,
    `  secret-key: ${JSON.stringify(managementKey)}`,
    "  disable-control-panel: false",
    "",
    "access:",
    "  api-keys:",
    `    - ${JSON.stringify(apiKey)}`,
    "",
  ].join("\n");
}

const newSecret = () => crypto.randomBytes(32).toString("base64url");

/**
 * Store raw keys in secrets.json because CLIProxyAPI hashes `secret-key`
 * in-place inside config.yaml on first boot.
 */
export async function ensureSecrets(installDir, env = process.env) {
  const file = path.join(installDir, "secrets.json");
  let stored = {};
  try {
    stored = JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    /* first run */
  }
  const apiKey = env.CLIPROXYAPI_API_KEY || stored.apiKey || newSecret();
  const managementKey = env.CLIPROXYAPI_MANAGEMENT_KEY || stored.managementKey || newSecret();
  if (stored.apiKey !== apiKey || stored.managementKey !== managementKey) {
    await fs.writeFile(file, JSON.stringify({ apiKey, managementKey }, null, 2), { mode: 0o600 });
  }
  await fs.chmod(file, 0o600).catch(() => {});
  return { apiKey, managementKey };
}

export async function selectPort(env = process.env) {
  const raw = env.CLIPROXYAPI_PORT;
  if (!raw) return freeLoopbackPort();
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error("CLIPROXYAPI_PORT must be an integer between 1024 and 65535");
  }
  return port;
}

export function waitReady(child, port, apiKey, timeoutMs = STARTUP_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (error) => {
      if (done) return;
      done = true;
      clearInterval(timer);
      clearTimeout(timeout);
      child.off("exit", exited);
      child.off("error", spawnFailed);
      error ? reject(error) : resolve();
    };
    const exited = (code, signal) =>
      finish(new Error(`CLIProxyAPI exited during startup (code ${code}, signal ${signal})`));
    const spawnFailed = (error) => finish(error);
    child.once("exit", exited);
    child.once("error", spawnFailed);

    const timer = setInterval(() => {
      const request = http.request(
        {
          host: "127.0.0.1",
          port,
          path: "/v1/models",
          method: "GET",
          headers: { authorization: `Bearer ${apiKey}` },
        },
        (response) => {
          response.resume();
          if ((response.statusCode ?? 500) < 500) finish();
        },
      );
      request.setTimeout(1500, () => request.destroy());
      request.on("error", () => {});
      request.end();
    }, 500);

    const timeout = setTimeout(
      () => finish(new Error(`CLIProxyAPI did not become ready within ${Math.round(timeoutMs / 1000)}s`)),
      timeoutMs,
    );
  });
}

// Seed the management panel's API base with the mounted prefix before its app script runs.
export function rewriteManagementHtml(body, prefix = PREFIX) {
  const text = Buffer.isBuffer(body) ? body.toString("utf8") : String(body);
  const script = `<script>(function(){try{var base=location.origin+${JSON.stringify(prefix)};["cli-proxy-auth","isLoggedIn","managementKey"].forEach(function(k){localStorage.removeItem(k)});localStorage.setItem("apiBase",JSON.stringify(base));localStorage.setItem("apiUrl",JSON.stringify(base));}catch(e){}})();</script>`;
  const patched = /<head[^>]*>/i.test(text) ? text.replace(/<head[^>]*>/i, (tag) => `${tag}${script}`) : `${script}${text}`;
  return Buffer.from(patched, "utf8");
}

export function createProxy({ origin, prefix = PREFIX, secure = false }) {
  return createHttpProxy({
    origin,
    prefix,
    secure,
    shouldTransform: (parsedUrl) => parsedUrl.pathname.slice(prefix.length) === "/management.html",
    transformBody: (raw, p) => rewriteManagementHtml(raw, p),
    unavailableMessage: "CLIProxyAPI gateway unavailable\n",
  });
}

export function createCliproxyApiModule({
  spawnProcess = spawn,
  prepare = (installDir, options) => prepareInstall(installDir, { spawnProcess, ...options }),
  selectPortNumber = selectPort,
  fetchImpl = globalThis.fetch,
  log = (...args) => logger.log(...args),
  env = process.env,
} = {}) {
  return {
    id: "cliproxyapi",
    prefix: PREFIX,
    async setup({ http: routes, websocket, health, config }) {
      let active = null;
      let startupError = null;
      let child = null;
      let shuttingDown = false;
      let stopping = null;

      health.register(async () => {
        if (!active) return { healthy: false, error: startupError?.message || "not started" };
        return {
          healthy: active.child.exitCode === null && active.child.signalCode === null,
          version: active.version,
        };
      });

      const dispatch = (req, res) => {
        if (active) return active.proxy(req, res);
        res.writeHead(503, { "content-type": "text/plain" })
          .end(`CLIProxyAPI gateway unavailable: ${startupError?.message || "starting"}\n`);
      };
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]) {
        routes.route(method, PREFIX, dispatch);
        routes.route(method, `${PREFIX}/*path`, dispatch);
      }

      websocket.onUpgrade(createWsUpgradeProxy({
        prefix: PREFIX,
        getPort: () => active?.port ?? null,
      }));

      try {
        const installDir = path.join(config.homeDir, ".ptygate", "cliproxyapi");
        await fs.mkdir(installDir, { recursive: true });
        const prepared = await prepare(installDir, { env, fetchImpl, log });
        const secrets = await ensureSecrets(installDir, env);
        const port = await selectPortNumber(env);
        if (!Number.isInteger(port) || port < 1024 || port > 65535) {
          throw new Error("CLIProxyAPI loopback port must be between 1024 and 65535");
        }

        const configPath = path.join(installDir, "config.yaml");
        const rendered = renderConfig({ port, ...secrets });
        const previous = await fs.readFile(configPath, "utf8").catch(() => null);
        if (previous !== rendered) await fs.writeFile(configPath, rendered, { mode: 0o600 });
        await fs.chmod(configPath, 0o600).catch(() => {});

        const tmpDir = path.join(config.homeDir, "tmp");
        await fs.mkdir(tmpDir, { recursive: true }).catch(() => {});
        child = spawnProcess(prepared.binary, ["--config", configPath], {
          cwd: prepared.cwd,
          env: { ...env, TMPDIR: env.TMPDIR || tmpDir },
          stdio: ["ignore", "pipe", "pipe"],
          shell: false,
        });

        const redact = (text) =>
          text.split(secrets.apiKey).join("[redacted]").split(secrets.managementKey).join("[redacted]");
        forwardChildLogs(child, "cliproxyapi", { redact, log });

        await waitReady(child, port, secrets.apiKey);

        active = {
          port,
          child,
          version: prepared.version,
          proxy: createProxy({
            origin: `http://127.0.0.1:${port}`,
            prefix: PREFIX,
            secure: config.secureCookie,
          }),
        };

        child.once("exit", (code, signal) => {
          if (!shuttingDown && active?.child === child) {
            startupError = new Error(`CLIProxyAPI exited unexpectedly (code ${code}, signal ${signal})`);
            active = null;
            log(`[cliproxyapi] ${startupError.message}`);
          }
        });

        const publicOrigin =
          env.CLIPROXYAPI_PUBLIC_URL?.replace(/\/+$/, "") ||
          `${config.secureCookie ? "https" : "http"}://localhost:${config.port}`;
        log(`[cliproxyapi] ${prepared.version} ready on 127.0.0.1:${port}`);
        log(`[cliproxyapi] API base URL: ${publicOrigin}${PREFIX}/v1`);
        log(`[cliproxyapi] API token (Authorization: Bearer ...): ${secrets.apiKey}`);
        log(`[cliproxyapi] Management key: ${secrets.managementKey}`);
      } catch (error) {
        startupError = error;
        if (child && !active) await stopChildProcess(child);
        log(`[cliproxyapi] gateway unavailable: ${error.message}`);
      }

      return async () => {
        if (stopping) return stopping;
        shuttingDown = true;
        stopping = child ? stopChildProcess(child) : Promise.resolve();
        return stopping;
      };
    },
  };
}
