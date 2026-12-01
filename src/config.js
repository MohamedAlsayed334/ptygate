import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { parseTrustProxy } from "./ip_policy.js";

/**
 * Detect current user safely.
 * Returns null if numeric UID has no /etc/passwd entry.
 */
export function getCurrentUser() {
  try {
    return os.userInfo();
  } catch {
    return null;
  }
}

/**
 * Resolve a writable, valid HOME directory.
 * Falls back to process.cwd() if os.homedir() throws or doesn't exist.
 */
export function getHomeDir() {
  let home;
  try {
    home = os.homedir();
  } catch {
    home = null;
  }
  if (!home || !fs.existsSync(home)) {
    home = process.cwd();
  }
  return home;
}

function firstNonEmpty(...values) {
  for (const val of values) {
    if (val !== undefined && val !== null && String(val).trim() !== "") {
      return String(val).trim();
    }
  }
  return undefined;
}

function parseBool(value) {
  if (typeof value !== "string") return Boolean(value);
  const norm = value.trim().toLowerCase();
  return norm === "1" || norm === "true" || norm === "yes";
}

function parseEnvValue(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const quote = trimmed[0];
  if ((quote === '"' || quote === "'") && trimmed.length >= 2) {
    const endIdx = trimmed.indexOf(quote, 1);
    if (endIdx !== -1 && /^\s*(?:#.*)?$/.test(trimmed.slice(endIdx + 1))) {
      return trimmed.slice(1, endIdx);
    }
  }
  return trimmed.replace(/\s+#.*$/, "").trim();
}

export function loadDotEnv(env, cwd = process.cwd()) {
  const file = path.resolve(cwd, ".env");
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    const key = match[1];
    // Existing non-empty process/panel environment variables always take precedence.
    if (Object.hasOwn(env, key) && String(env[key] ?? "").trim() !== "") continue;
    const parsed = parseEnvValue(match[2]);
    if (parsed !== "") {
      env[key] = parsed;
    }
  }
}

function parseCliFlags(argv) {
  const flags = {};
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--console") {
      flags.console = true;
    } else if (arg === "--help" || arg === "-h") {
      flags.help = true;
    } else if (arg === "--port" && i + 1 < argv.length) {
      flags.port = argv[++i];
    } else if (arg.startsWith("--port=")) {
      flags.port = arg.slice("--port=".length);
    } else if (arg === "--host" && i + 1 < argv.length) {
      flags.host = argv[++i];
    } else if (arg.startsWith("--host=")) {
      flags.host = arg.slice("--host=".length);
    } else if (arg === "--token" && i + 1 < argv.length) {
      flags.token = argv[++i];
    } else if (arg.startsWith("--token=")) {
      flags.token = arg.slice("--token=".length);
    } else if (arg === "--ip-mode" && i + 1 < argv.length) {
      flags.ipMode = argv[++i];
    } else if (arg.startsWith("--ip-mode=")) {
      flags.ipMode = arg.slice("--ip-mode=".length);
    } else if (arg === "--allowed-ips" && i + 1 < argv.length) {
      flags.allowedIps = argv[++i];
    } else if (arg.startsWith("--allowed-ips=")) {
      flags.allowedIps = arg.slice("--allowed-ips=".length);
    } else if (arg === "--trust-proxy" && i + 1 < argv.length) {
      flags.trustProxy = argv[++i];
    } else if (arg.startsWith("--trust-proxy=")) {
      flags.trustProxy = arg.slice("--trust-proxy=".length);
    } else if (arg === "--log-level" && i + 1 < argv.length) {
      flags.logLevel = argv[++i];
    } else if (arg.startsWith("--log-level=")) {
      flags.logLevel = arg.slice("--log-level=".length);
    }
  }
  return flags;
}

/**
 * Resolve runtime configuration from CLI flags, environment variables, and .env fallback.
 */
export function loadConfig(argv = process.argv, env = process.env, options = {}) {
  if (options.loadEnvFile !== false) {
    loadDotEnv(env, options.cwd);
  }

  const flags = parseCliFlags(argv);

  // Port is mandatory: CLI flag > PORT > SERVER_PORT > PTYGATE_PORT
  const rawPort = firstNonEmpty(flags.port, env.PORT, env.SERVER_PORT, env.PTYGATE_PORT);
  if (!rawPort) {
    throw new Error(
      "No port configured. Set PORT (or SERVER_PORT / PTYGATE_PORT) in your environment or .env, or pass --port <num>.",
    );
  }
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid port: "${rawPort}". Must be an integer between 1 and 65535.`);
  }

  const host = firstNonEmpty(flags.host, env.HOST, env.PTYGATE_HOST) ?? "0.0.0.0";
  const localConsole = Boolean(flags.console || parseBool(env.LOCAL_CONSOLE));

  let ipMode = firstNonEmpty(flags.ipMode);
  if (!ipMode) {
    ipMode = parseBool(env.ALLOW_PRIVATE_ONLY) ? "allowlist" : "any";
  }
  if (ipMode !== "allowlist" && ipMode !== "any") {
    throw new Error(`Invalid ip-mode: "${ipMode}". Must be "allowlist" or "any".`);
  }

  const rawAllowedIps = firstNonEmpty(flags.allowedIps, env.ALLOWED_IPS) ?? "";
  const allowedIps = rawAllowedIps
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const trustProxy = parseTrustProxy(firstNonEmpty(flags.trustProxy, env.TRUST_PROXY));

  // Token: CLI --token > TERMINAL_TOKEN > random one-time token for this run
  const tokenEnv = firstNonEmpty(flags.token, env.TERMINAL_TOKEN);
  let token = tokenEnv;
  let isGeneratedToken = false;
  if (!token) {
    token = crypto.randomBytes(24).toString("base64url");
    isGeneratedToken = true;
  } else if (token.length < 16) {
    throw new Error("TERMINAL_TOKEN must be at least 16 characters. Refusing to start.");
  }

  const shell = firstNonEmpty(env.SHELL_BIN, env.SHELL) ?? "/bin/bash";
  const secureCookie = parseBool(env.COOKIE_SECURE);
  const logLevel = firstNonEmpty(flags.logLevel) ?? "info";

  const parsedGrace = Number(firstNonEmpty(env.RESUME_GRACE_MS));
  const resumeGraceMs = Number.isFinite(parsedGrace) && parsedGrace >= 0 ? parsedGrace : 300_000;

  return {
    flags,
    port,
    host,
    localConsole,
    ipMode,
    allowPrivateOnly: ipMode === "allowlist",
    allowedIps,
    trustProxy,
    token,
    isGeneratedToken,
    shell,
    secureCookie,
    logLevel,
    sessionTtlMs: 12 * 60 * 60 * 1000, // 12h
    resumeGraceMs,
    maxPtysTotal: 8,
    maxPtysPerSession: 4,
    maxInputBytes: 64 * 1024, // 64 KiB
    maxReplayBytes: 262_144, // 256 KiB ring buffer
    homeDir: getHomeDir(),
    currentUser: getCurrentUser(),
  };
}
