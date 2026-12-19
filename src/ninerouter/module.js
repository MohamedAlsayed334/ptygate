import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

import { logger } from "../logger.js";
import {
  createHttpProxy,
  createWsUpgradeProxy,
  forwardChildLogs,
  freeLoopbackPort,
  rewriteUpstreamResponseHeaders,
  stopChildProcess,
} from "../proxy.js";
import { prepareChildEnv, prepareInstall, resolveLatestVersion } from "./installer.js";

export { prepareChildEnv, prepareInstall, resolveLatestVersion };

export const PREFIX = "/9router";
const STARTUP_TIMEOUT_MS = 90_000;
const REQUEST_TIMEOUT_MS = 15_000;
const REWRITE_LIMIT = 8 * 1024 * 1024;

const newSecret = () => crypto.randomBytes(32).toString("hex");
const newPassword = () => crypto.randomBytes(18).toString("base64url");

function readJsonFile(file) {
  return fs.readFile(file, "utf8").then(JSON.parse).catch(() => ({}));
}

async function writePrivateFile(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content, { mode: 0o600 });
  await fs.chmod(file, 0o600).catch(() => {});
}

/** 9router derives its CLI token from DATA_DIR/machine-id and DATA_DIR/auth/cli-secret. */
export function computeCliToken(rawMachineId, cliSecret) {
  return crypto
    .createHash("sha256")
    .update(`${rawMachineId}9r-cli-auth${cliSecret}`)
    .digest("hex")
    .substring(0, 16);
}

/**
 * Persist a stable identity for the managed 9router server and return the token
 * ptygate uses for its private /api/* calls.
 */
export async function ensureIdentity(installDir, env = process.env) {
  const file = path.join(installDir, "secrets.json");
  const stored = await readJsonFile(file);
  const dataDir = path.join(installDir, "data");

  const identity = {
    dataDir,
    rawMachineId: env.NINEROUTER_MACHINE_ID || stored.machineId || crypto.randomUUID(),
    cliSecret: env.NINEROUTER_CLI_SECRET || stored.cliSecret || newSecret(),
    dashboardPassword: env.NINEROUTER_INITIAL_PASSWORD || stored.dashboardPassword || newPassword(),
    apiKey: stored.apiKey || "",
  };
  identity.cliToken = computeCliToken(identity.rawMachineId, identity.cliSecret);

  await writePrivateFile(path.join(dataDir, "machine-id"), `${identity.rawMachineId}\n`);
  await writePrivateFile(path.join(dataDir, "auth", "cli-secret"), `${identity.cliSecret}\n`);
  await writePrivateFile(
    file,
    JSON.stringify(
      {
        machineId: identity.rawMachineId,
        cliSecret: identity.cliSecret,
        dashboardPassword: identity.dashboardPassword,
        apiKey: identity.apiKey,
      },
      null,
      2,
    ) + "\n",
  );
  return identity;
}

export async function saveApiKey(installDir, apiKey) {
  const file = path.join(installDir, "secrets.json");
  const stored = await readJsonFile(file);
  stored.apiKey = apiKey;
  await writePrivateFile(file, JSON.stringify(stored, null, 2) + "\n");
}

export async function selectPort(env = process.env) {
  const raw = env.NINEROUTER_PORT;
  if (!raw) return freeLoopbackPort();
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error("NINEROUTER_PORT must be an integer between 1024 and 65535");
  }
  return port;
}

export function waitReady(child, port, timeoutMs = STARTUP_TIMEOUT_MS) {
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
      finish(new Error(`9router exited during startup (code ${code}, signal ${signal})`));
    const spawnFailed = (error) => finish(error);
    child.once("exit", exited);
    child.once("error", spawnFailed);

    const timer = setInterval(() => {
      const request = http.request(
        { host: "127.0.0.1", port, path: "/api/health", method: "GET" },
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
      () => finish(new Error(`9router did not become ready within ${Math.round(timeoutMs / 1000)}s`)),
      timeoutMs,
    );
  });
}

export function requestJson({ port, path: requestPath, method = "GET", headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const request = http.request(
      {
        host: "127.0.0.1",
        port,
        path: requestPath,
        method,
        headers: {
          ...headers,
          ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
        },
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed = null;
          try { parsed = text ? JSON.parse(text) : null; } catch { /* keep raw text below */ }
          resolve({ statusCode: response.statusCode ?? 500, headers: response.headers, body: parsed, text });
        });
      },
    );
    request.setTimeout(REQUEST_TIMEOUT_MS, () => request.destroy(new Error("9router management request timed out")));
    request.on("error", reject);
    if (payload) request.write(payload);
    request.end();
  });
}

export function rewriteHeaders(headers, prefix = PREFIX, secure = false) {
  return rewriteUpstreamResponseHeaders(headers, { prefix, secure });
}

/** Rewrite root-relative dashboard/API paths emitted by Next.js into the mount prefix. */
export function rewriteBody(body, prefix = PREFIX) {
  const text = Buffer.isBuffer(body) ? body.toString("utf8") : String(body);
  return text.replace(
    /(["'`(])\/(?!9router(?:\/|["'`)]))(?=(?:_next|api|dashboard|login|v1|v1beta|codex|responses|images|favicon|assets|static)(?:[\/"'?#]))/g,
    (_match, lead) => `${lead}${prefix}/`,
  );
}

function isRewriteable(contentType) {
  return /text\/html|javascript|ecmascript|text\/css/i.test(String(contentType || ""));
}

export function createProxy({ origin, prefix = PREFIX, secure = false }) {
  return createHttpProxy({
    origin,
    prefix,
    secure,
    stripHeaders: ["x-forwarded-for", "x-real-ip"],
    stripPrefixes: ["x-9r-"],
    forceIdentityEncoding: true,
    shouldTransform: (_url, _req, upstream, responseHeaders) =>
      Boolean(upstream && responseHeaders && isRewriteable(responseHeaders["content-type"])),
    transformBody: (raw, p) => rewriteBody(raw, p),
    maxTransformBytes: REWRITE_LIMIT,
    unavailableMessage: "9router gateway unavailable\n",
  });
}

async function ensureApiKey(installDir, identity, port, env, log) {
  const authHeaders = { "x-9r-cli-token": identity.cliToken };
  const listed = await requestJson({ port, path: "/api/keys", headers: authHeaders });
  if (listed.statusCode !== 200 || !Array.isArray(listed.body?.keys)) {
    throw new Error(`Could not list 9router API keys (HTTP ${listed.statusCode})`);
  }
  const keys = listed.body.keys;
  const requested = env.NINEROUTER_API_KEY;
  let apiKey = requested && keys.some((key) => key.key === requested && key.isActive !== false)
    ? requested
    : null;
  if (requested && !apiKey) {
    log("[9router] NINEROUTER_API_KEY was not found in 9router database; falling back to managed key");
  }
  if (!apiKey) {
    apiKey = keys.find((key) => key.name === "ptygate" && key.isActive !== false)?.key ||
      keys.find((key) => key.isActive !== false)?.key;
  }
  if (!apiKey) {
    const created = await requestJson({
      port,
      path: "/api/keys",
      method: "POST",
      headers: authHeaders,
      body: { name: "ptygate" },
    });
    if (created.statusCode >= 300 || !created.body?.key) {
      throw new Error(`Could not create 9router API key (HTTP ${created.statusCode})`);
    }
    apiKey = created.body.key;
    log("[9router] created a new API key");
  }
  if (apiKey !== identity.apiKey) {
    await saveApiKey(installDir, apiKey);
  }
  return apiKey;
}

function chooseMaxOldSpaceMb(env) {
  const configured = Number(env.NINEROUTER_MAX_OLD_SPACE_MB);
  if (Number.isInteger(configured) && configured >= 128) return configured;
  try {
    const raw = fsSync.readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim();
    if (raw && raw !== "max") {
      const mb = Math.floor(Number(raw) / (1024 * 1024));
      if (Number.isFinite(mb) && mb > 0 && mb <= 768) return 384;
    }
  } catch {
    /* not cgroup-capped */
  }
  return 512;
}

export function createNinerouterModule({
  spawnProcess = spawn,
  fetchImpl = globalThis.fetch,
  prepare = (installDir, options) => prepareInstall(installDir, { spawnProcess, fetchImpl, ...options }),
  selectPortNumber = selectPort,
  log = (...args) => logger.log(...args),
  env = process.env,
} = {}) {
  return {
    id: "ninerouter",
    prefix: PREFIX,
    async setup({ http: routes, websocket, health, config }) {
      let active = null;
      let startupError = null;
      let child = null;
      let shuttingDown = false;
      let stopping = null;
      let secrets = null;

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
          .end(`9router gateway unavailable: ${startupError?.message || "starting"}\n`);
      };
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]) {
        routes.route(method, PREFIX, dispatch);
        routes.route(method, `${PREFIX}/*path`, dispatch);
      }

      websocket.onUpgrade(createWsUpgradeProxy({
        prefix: PREFIX,
        getPort: () => active?.port ?? null,
        stripHeaders: ["x-forwarded-for", "x-real-ip"],
        stripPrefixes: ["x-9r-"],
      }));

      try {
        const installDir = path.join(config.homeDir, ".ptygate", "ninerouter");
        await fs.mkdir(installDir, { recursive: true });
        const prepared = await prepare(installDir, { env, log });
        secrets = await ensureIdentity(installDir, env);
        const port = await selectPortNumber(env);
        if (!Number.isInteger(port) || port < 1024 || port > 65535) {
          throw new Error("9router loopback port must be between 1024 and 65535");
        }

        const runtimeEnv = await prepareChildEnv({
          serverPath: prepared.serverPath,
          dataDir: secrets.dataDir,
          env,
          log,
        });
        const tmpDir = path.join(config.homeDir, "tmp");
        await fs.mkdir(tmpDir, { recursive: true }).catch(() => {});
        const heapMb = chooseMaxOldSpaceMb(env);

        child = spawnProcess(process.execPath, [`--max-old-space-size=${heapMb}`, prepared.serverPath], {
          cwd: prepared.cwd,
          env: {
            ...runtimeEnv,
            PORT: String(port),
            HOSTNAME: "127.0.0.1",
            DATA_DIR: secrets.dataDir,
            INITIAL_PASSWORD: secrets.dashboardPassword,
            NODE_ENV: "production",
            TMPDIR: env.TMPDIR || tmpDir,
          },
          stdio: ["ignore", "pipe", "pipe"],
          shell: false,
        });

        const redact = (text) => {
          let redacted = text;
          for (const secret of [secrets.apiKey, secrets.dashboardPassword, secrets.cliToken]) {
            if (secret) redacted = redacted.split(secret).join("[redacted]");
          }
          return redacted;
        };
        forwardChildLogs(child, "9router", { redact, log });

        await waitReady(child, port);
        secrets.apiKey = await ensureApiKey(installDir, secrets, port, env, log);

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

        // Publish the loopback port so sibling modules (e.g. /vpn 9router sync)
        // can reach the managed gateway without guessing a free port.
        await writePrivateFile(
          path.join(installDir, "port.json"),
          `${JSON.stringify({ port, updatedAt: new Date().toISOString() }, null, 2)}\n`,
        ).catch(() => {});

        child.once("exit", (code, signal) => {
          if (!shuttingDown && active?.child === child) {
            startupError = new Error(`9router exited unexpectedly (code ${code}, signal ${signal})`);
            active = null;
            log(`[9router] ${startupError.message}`);
          }
        });

        const publicOrigin =
          env.NINEROUTER_PUBLIC_URL?.replace(/\/+$/, "") ||
          `${config.secureCookie ? "https" : "http"}://localhost:${config.port}`;
        log(`[9router] ${prepared.version} ready on 127.0.0.1:${port}`);
        log(`[9router] API base URL: ${publicOrigin}${PREFIX}/v1`);
        log(`[9router] API token (Authorization: Bearer ...): ${secrets.apiKey}`);
        log(`[9router] Dashboard: ${publicOrigin}${PREFIX}/dashboard`);
        log(`[9router] Dashboard password: ${secrets.dashboardPassword}`);
      } catch (error) {
        startupError = error;
        if (child && !active) await stopChildProcess(child);
        log(`[9router] gateway unavailable: ${error.message}`);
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
