import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "./src/config.js";
import { logger } from "./src/logger.js";
import { AuthManager } from "./src/auth.js";
import { PtyManager } from "./src/pty.js";
import { LocalConsole } from "./src/console.js";
import { setupWebSocket } from "./src/ws.js";
import { createModuleHost } from "./src/modules.js";
import { normalizeIp } from "./src/ip_policy.js";
import { parseCookies } from "./src/auth.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  process.stdout.write(
    `ptygate - web terminal, MCP server, and modular app host\n\n` +
      `Usage: node server.js [options]\n\n` +
      `Options:\n` +
      `  --port <num>            Port to listen on (or set PORT / SERVER_PORT / PTYGATE_PORT)\n` +
      `  --host <addr>           Host address to bind to (default: 0.0.0.0)\n` +
      `  --token <token>         Authentication token (min 16 chars)\n` +
      `  --ip-mode <mode>        IP mode: allowlist or any (default: any)\n` +
      `  --allowed-ips <list>    Optional comma-separated IP/CIDR allowlist\n` +
      `  --trust-proxy <val>     Trusted proxy policy (e.g. 1, loopback, or proxy IP/CIDR)\n` +
      `  --console               Bridge local terminal to shell\n` +
      `  --help, -h              Show this help message and exit\n`,
  );
  process.exit(0);
}

let config;
try {
  config = loadConfig(process.argv, process.env);
} catch (err) {
  process.stderr.write(`${err.message}\n`);
  process.exit(1);
}

const authManager = new AuthManager(config);
const ptyManager = new PtyManager(config);
const localConsole = new LocalConsole(config);

const server = http.createServer();
const wsHandler = setupWebSocket(server, config, authManager, ptyManager);
const services = {
  registerWebSocket: (route, handler, owner) => wsHandler.register(route, handler, owner),
  activateWebSocket: (route) => wsHandler.activate(route),
  forModule(id) {
    if (id === "terminal") {
      return {
        authManager,
        ptyManager,
        normalizeIp,
        terminalWebSocket: (req, socket, head) => wsHandler.terminalHandler(req, socket, head),
      };
    }
    if (id === "deepseek-harness") {
      return { authManager, parseCookies };
    }
    if (id === "mcp") {
      return {
        authManager,
        ptyManager,
        normalizeIp,
      };
    }
    return {};
  },
};

const host = await createModuleHost(config, services, __dirname);
const app = host.app;
server.on("request", app);
server.on("upgrade", (req, socket, head) => {
  if (socket.destroyed || wsHandler.didHandle(socket)) return;
  if (host.handleUpgrade(req, socket, head)) return;
  if (!socket.destroyed) {
    socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  }
});

server.listen(config.port, config.host, () => {
  logger.log(`ptygate listening on ${config.host}:${config.port}`);
  logger.log(`Access token: ${config.token}${config.isGeneratedToken ? " (generated for this run)" : ""}`);
  logger.log(`Shell: ${config.shell}`);
  logger.log("");

  if (config.localConsole) {
    localConsole.start();
  }
});

process.on("uncaughtException", (err) => {
  logger.log(`[fatal] uncaught exception: ${err?.stack || err}`);
});

process.on("unhandledRejection", (reason) => {
  logger.log(`[fatal] unhandled rejection: ${reason?.stack || reason}`);
});

let shuttingDown = false;
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.flushLogBuffer();
    process.stderr.write("\nshutting down\n");
    localConsole.stop();
    wsHandler.close();
    await host.close().catch((err) => logger.log(`[shutdown] module cleanup failed: ${err?.message || err}`));
    ptyManager.destroyAll();
    authManager.close();
    server.closeIdleConnections?.();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
