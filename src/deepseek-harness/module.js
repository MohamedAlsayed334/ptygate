import { spawn } from "node:child_process";
import net from "node:net";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";

import { parseCookies as fallbackParseCookies } from "../auth.js";
import { logger } from "../logger.js";
import {
  createHttpProxy,
  createWsUpgradeProxy,
  freeLoopbackPort,
  stopChildProcess,
} from "../proxy.js";
import { preparePackage, resolveLatestVersion } from "./installer.js";

export { preparePackage, resolveLatestVersion };

export const PREFIX = "/ai";
const UPSTREAM_WS = "/api/remote.mux";
const STARTUP_TIMEOUT_MS = 90_000;

function rejectSocket(socket, status, message) {
  socket.end(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  return true;
}

export async function selectPortNumber(env = process.env) {
  const raw = env.DEEPSEEK_HARNESS_PORT;
  if (!raw) return freeLoopbackPort();
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error("DEEPSEEK_HARNESS_PORT must be an integer between 1024 and 65535");
  }
  return port;
}

export function waitReady(child, url, timeoutMs = STARTUP_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (error) => {
      if (done) return;
      done = true;
      clearInterval(timer);
      clearTimeout(timeout);
      child.off("exit", exited);
      child.off("error", onError);
      error ? reject(error) : resolve();
    };
    const exited = (code, signal) =>
      finish(new Error(`DeepSeek Harness exited during startup (code ${code}, signal ${signal})`));
    const onError = (error) => finish(error);
    child.once("exit", exited);
    child.once("error", onError);
    const timer = setInterval(() => {
      const request = http.get(url, (response) => {
        response.resume();
        if (response.statusCode >= 200 && response.statusCode < 400) finish();
      });
      request.setTimeout(1500, () => request.destroy());
      request.on("error", () => {});
    }, 500);
    const timeout = setTimeout(
      () => finish(new Error(`DeepSeek Harness did not become ready within ${Math.round(timeoutMs / 1000)}s`)),
      timeoutMs,
    );
  });
}

export function waitPortReady(child, port, timeoutMs = STARTUP_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (error) => {
      if (done) return;
      done = true;
      clearInterval(timer);
      clearTimeout(timeout);
      child.off("exit", exited);
      child.off("error", onError);
      error ? reject(error) : resolve();
    };
    const exited = (code, signal) =>
      finish(new Error(`DeepSeek Harness exited during startup (code ${code}, signal ${signal})`));
    const onError = (error) => finish(error);
    child.once("exit", exited);
    child.once("error", onError);
    const timer = setInterval(() => {
      const socket = net.connect(port, "127.0.0.1", () => {
        socket.destroy();
        finish();
      });
      socket.setTimeout(1000, () => socket.destroy());
      socket.on("error", () => {});
    }, 250);
    const timeout = setTimeout(
      () => finish(new Error(`DeepSeek Harness did not become ready within ${Math.round(timeoutMs / 1000)}s`)),
      timeoutMs,
    );
  });
}

function captureLaunchUrl(child, log) {
  let output = "";
  let launchUrl = null;
  const pending = new Map();

  const redactLaunchLine = (line) => {
    let text = line.replace(/(dsh web:\s*https?:\/\/)[^\s]+/gi, "$1[redacted]");
    const token = launchUrl?.searchParams?.get("token");
    if (token) text = text.split(token).join("[redacted]");
    return text;
  };

  const inspect = (chunk) => {
    output = (output + chunk.toString()).slice(-16_384);
    const match = output.match(/dsh web:\s*(https?:\/\/[^\s]+)/i);
    if (match) {
      try {
        const parsed = new URL(match[1]);
        if (parsed.searchParams.has("token")) launchUrl = parsed;
      } catch {
        /* ignore malformed url */
      }
    }
  };

  const forward = (stream) => {
    if (!stream) return;
    pending.set(stream, "");
    stream.on("data", (chunk) => {
      inspect(chunk);
      let text = pending.get(stream) + chunk.toString();
      const lines = text.split(/(?<=\n)/);
      text = lines.pop() || "";
      if (text.length > 16_384 && !/dsh web:\s*https?:\/\/[^\s]*token=/i.test(text)) {
        log(`[deepseek-harness] ${redactLaunchLine(text.slice(0, -1024))}`);
        text = text.slice(-1024);
      }
      pending.set(stream, text);
      for (const line of lines) {
        log(`[deepseek-harness] ${redactLaunchLine(line.replace(/\r?\n$/, ""))}`);
      }
    });
    stream.on("end", () => {
      const text = pending.get(stream) || "";
      if (text) log(`[deepseek-harness] ${redactLaunchLine(text)}`);
      pending.delete(stream);
    });
  };

  forward(child.stdout);
  forward(child.stderr);
  return () => launchUrl;
}

function buildSpawnArgs(entry, port, config, env) {
  const trustedHosts = (env.DEEPSEEK_HARNESS_TRUSTED_HOSTS || "")
    .split(",")
    .map((host) => host.trim())
    .filter(Boolean);

  let explicitPublicUrl = env.DEEPSEEK_HARNESS_PUBLIC_URL?.trim();
  if (explicitPublicUrl) {
    explicitPublicUrl = explicitPublicUrl.replace(/\/+$/, "");
    try {
      const parsed = new URL(explicitPublicUrl);
      if (!trustedHosts.includes(parsed.host)) trustedHosts.unshift(parsed.host);
    } catch {
      explicitPublicUrl = null;
    }
  }

  const args = [
    entry,
    "web",
    "--no-open",
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--trusted-host",
    "127.0.0.1",
  ];
  for (const host of trustedHosts) args.push("--trusted-host", host);

  if (explicitPublicUrl) {
    args.push("--public-url", `${explicitPublicUrl}${PREFIX}/`);
  } else if (trustedHosts.length) {
    // Behind HTTPS (COOKIE_SECURE=1) proxies normally terminate 443, so omit internal config.port unless specified.
    const primary = trustedHosts[0];
    const authority =
      primary.includes(":") || config.secureCookie || !config.port
        ? primary
        : `${primary}:${config.port}`;
    args.push("--public-url", `${config.secureCookie ? "https" : "http"}://${authority}${PREFIX}/`);
  }

  return args;
}

export function createDeepSeekHarnessModule({
  spawnProcess = spawn,
  fetchImpl = globalThis.fetch,
  prepare = (installDir, options) => preparePackage(installDir, { spawnProcess, fetchImpl, ...options }),
  selectPort = selectPortNumber,
  log = (...args) => logger.log(...args),
  env = process.env,
} = {}) {
  return {
    id: "deepseek-harness",
    prefix: PREFIX,
    async setup({ http: routes, websocket, health, config, services }) {
      const { authManager } = services;
      const parseCookies = services.parseCookies || fallbackParseCookies;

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

      const authenticated = (req, res) => {
        const sid = parseCookies(req).wt_session;
        if (authManager.getSession(sid)) return true;
        res.setHeader("Cache-Control", "no-store");
        res.writeHead(302, {
          Location: `/login?returnTo=${encodeURIComponent(req.originalUrl || req.url || `${PREFIX}/`)}`,
        });
        res.end();
        return false;
      };

      const dispatch = (req, res) => {
        if (!authenticated(req, res)) return;
        if (active) return active.proxy(req, res);
        res.writeHead(503, { "content-type": "text/plain" })
          .end(`DeepSeek Harness unavailable: ${startupError?.message || "starting"}\n`);
      };

      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]) {
        routes.route(method, PREFIX, dispatch);
        routes.route(method, `${PREFIX}/*path`, dispatch);
      }

      websocket.onUpgrade(createWsUpgradeProxy({
        prefix: PREFIX,
        getPort: () => active?.port ?? null,
        matchPath: (pathname) => pathname === `${PREFIX}${UPSTREAM_WS}`,
        authorize: (req, socket) => {
          const sid = parseCookies(req).wt_session;
          if (!authManager.getSession(sid)) {
            rejectSocket(socket, 401, "Unauthorized");
            return false;
          }
          return true;
        },
      }));

      try {
        const installDir = path.join(config.homeDir, ".ptygate", "deepseek-harness");
        await fs.mkdir(config.homeDir, { recursive: true });
        const harness = await prepare(installDir, { env, fetchImpl, log });
        const port = await selectPort(env);
        if (!Number.isInteger(port) || port < 1024 || port > 65535) {
          throw new Error("DEEPSEEK_HARNESS_PORT must be an integer between 1024 and 65535");
        }

        const tmpDir = path.join(config.homeDir, "tmp");
        await fs.mkdir(tmpDir, { recursive: true }).catch(() => {});
        const args = buildSpawnArgs(harness.entry, port, config, env);

        child = spawnProcess(process.execPath, args, {
          cwd: harness.cwd,
          env: { ...env, TMPDIR: env.TMPDIR || tmpDir },
          stdio: ["ignore", "pipe", "pipe"],
          shell: false,
        });

        const getLaunchUrl = captureLaunchUrl(child, log);
        let childStartupError;
        child.once("error", (error) => {
          childStartupError = error;
        });
        child.stdout?.resume();
        child.stderr?.resume();

        const deadline = Date.now() + STARTUP_TIMEOUT_MS;
        let launchUrl;
        while (!(launchUrl = getLaunchUrl()) && Date.now() < deadline) {
          if (childStartupError) throw childStartupError;
          if (child.exitCode !== null || child.signalCode !== null) {
            throw new Error(
              `DeepSeek Harness exited during startup (code ${child.exitCode}, signal ${child.signalCode})`,
            );
          }
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        if (!launchUrl) {
          throw new Error("DeepSeek Harness did not print its launch URL within 90 seconds");
        }
        await waitPortReady(child, port, Math.max(1, deadline - Date.now()));

        const proxy = createHttpProxy({
          origin: `http://127.0.0.1:${port}`,
          prefix: PREFIX,
          secure: config.secureCookie,
          unavailableMessage: "DeepSeek Harness unavailable\n",
          resolveTarget: (req, parsedUrl, defaultTarget) => {
            const hasHarnessSession = Object.keys(parseCookies(req)).some((name) =>
              name.startsWith("dsh-auth-"),
            );
            if (
              parsedUrl.pathname === `${PREFIX}/` &&
              !hasHarnessSession &&
              !parsedUrl.searchParams.has("token")
            ) {
              const currentLaunch = getLaunchUrl();
              return currentLaunch ? `/${currentLaunch.search}` : defaultTarget;
            }
            return defaultTarget;
          },
        });

        // Wrap proxy slightly to handle unavailable launchUrl cleanly if needed
        active = { port, child, version: harness.version || "installed", proxy };

        child.once("exit", (code, signal) => {
          if (!shuttingDown && active?.child === child) {
            startupError = new Error(`DeepSeek Harness exited unexpectedly (code ${code}, signal ${signal})`);
            active = null;
            log(`[deepseek-harness] ${startupError.message}`);
          }
        });

        log(`[deepseek-harness] ${active.version} ready on 127.0.0.1:${port}`);
      } catch (error) {
        startupError = error;
        if (child && !active) await stopChildProcess(child);
        log(`[deepseek-harness] unavailable: ${error.message}`);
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
