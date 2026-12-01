import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import express from "express";
import { parseCookies } from "../auth.js";
import { getClientIp, validateOrigin } from "../ip_policy.js";
import { createMetricsCollector } from "../metrics.js";

const SUPPORTED_PROTOCOL_VERSION = "2025-03-26";
const MAX_EXEC_TIMEOUT_MS = 120_000;
const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
const MAX_EXEC_OUTPUT_BYTES = 128 * 1024;
const MAX_MCP_SESSIONS = 1_000;
const DEFAULT_MAX_INPUT_BYTES = 64 * 1024;

function textResult(data, isError = false) {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  };
}

function jsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id, code, message, data) {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

async function readMetric(file) {
  try {
    return (await fs.readFile(file, "utf8")).trim();
  } catch {
    return null;
  }
}

function killProcessTree(child, signal) {
  try {
    if (process.platform !== "win32" && child.pid) {
      process.kill(-child.pid, signal);
      return;
    }
  } catch {
    /* fallback to direct kill */
  }
  try {
    child.kill(signal);
  } catch {
    /* process already gone */
  }
}

function runCommand(command, { cwd, shell, timeoutMs }) {
  return new Promise((resolve) => {
    const boundedTimeout = Math.max(500, Math.min(MAX_EXEC_TIMEOUT_MS, Number(timeoutMs) || DEFAULT_EXEC_TIMEOUT_MS));
    const child = spawn(shell || "/bin/bash", ["-lc", command], {
      cwd,
      env: { ...process.env, HOME: cwd, TERM: "xterm-256color" },
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let settled = false;
    let forceTimer = null;

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceTimer);
      resolve(payload);
    };

    const collect = (chunks, getBytes, setBytes, setTruncated) => (chunk) => {
      const current = getBytes();
      if (current >= MAX_EXEC_OUTPUT_BYTES) {
        setTruncated(true);
        return;
      }
      const remaining = MAX_EXEC_OUTPUT_BYTES - current;
      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        setBytes(MAX_EXEC_OUTPUT_BYTES);
        setTruncated(true);
      } else {
        chunks.push(chunk);
        setBytes(current + chunk.length);
      }
    };

    child.stdout.on("data", collect(stdoutChunks, () => stdoutBytes, (n) => { stdoutBytes = n; }, (v) => { stdoutTruncated = v; }));
    child.stderr.on("data", collect(stderrChunks, () => stderrBytes, (n) => { stderrBytes = n; }, (v) => { stderrTruncated = v; }));

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, "SIGTERM");
      forceTimer = setTimeout(() => {
        killProcessTree(child, "SIGKILL");
        // Ensure timed-out subprocesses that keep stdio open cannot hang the RPC call.
        finish({
          exitCode: null,
          signal: "SIGKILL",
          timedOut: true,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          truncated: stdoutTruncated || stderrTruncated,
        });
      }, 1500);
      forceTimer.unref?.();
    }, boundedTimeout);
    timer.unref?.();

    child.on("error", (err) => {
      finish({
        exitCode: null,
        signal: null,
        timedOut,
        spawnError: true,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: err.message,
        truncated: stdoutTruncated || stderrTruncated,
      });
    });

    child.on("close", (exitCode, signal) => {
      finish({
        exitCode,
        signal,
        timedOut,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        truncated: stdoutTruncated || stderrTruncated,
      });
    });
  });
}

const TOOL_DEFINITIONS = [
  {
    name: "exec",
    description: "Run a non-interactive shell command on the host and return stdout, stderr, and exitCode.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to execute via shell -lc." },
        cwd: { type: "string", description: "Working directory (defaults to HOME)." },
        timeoutMs: { type: "number", description: "Timeout in milliseconds (default 30000, max 120000)." },
      },
      required: ["command"],
    },
  },
  {
    name: "pty_open",
    description: "Open a persistent interactive PTY terminal session and return its sessionId.",
    inputSchema: {
      type: "object",
      properties: {
        cols: { type: "number", description: "Terminal width in columns (default 80)." },
        rows: { type: "number", description: "Terminal height in rows (default 24)." },
      },
    },
  },
  {
    name: "pty_write",
    description: "Write input (commands, text, or control characters like \\n or \\u0003) to an open PTY session.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "PTY sessionId returned by pty_open." },
        data: { type: "string", description: "Raw text or escape sequence to write to the PTY." },
      },
      required: ["sessionId", "data"],
    },
  },
  {
    name: "pty_read",
    description: "Read buffered terminal output from an open PTY session.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "PTY sessionId returned by pty_open." },
      },
      required: ["sessionId"],
    },
  },
  {
    name: "pty_resize",
    description: "Resize an open PTY session.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "PTY sessionId returned by pty_open." },
        cols: { type: "number", description: "New column count." },
        rows: { type: "number", description: "New row count." },
      },
      required: ["sessionId", "cols", "rows"],
    },
  },
  {
    name: "pty_close",
    description: "Terminate and remove an open PTY session.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "PTY sessionId returned by pty_open." },
      },
      required: ["sessionId"],
    },
  },
  {
    name: "pty_list",
    description: "List active PTY sessions created through MCP.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "container_info",
    description: "Return environment facts (HOME, port, OS/arch, Node version, CPU/RAM/disk usage).",
    inputSchema: { type: "object", properties: {} },
  },
];

/**
 * Create the Streamable HTTP MCP module mounted at /mcp.
 * Exposes terminal and host-control tools protected by TERMINAL_TOKEN.
 */
export function createMcpModule(options = {}) {
  const execImpl = options.execImpl || runCommand;

  return {
    id: "mcp",
    prefix: "/mcp",
    setup({ http, health, config, services }) {
      const { authManager, ptyManager } = services;
      const metricsCollector = createMetricsCollector(config.homeDir);
      const mcpSessions = new Map();
      const mcpPtys = new Set();
      const sessionTtlMs = config.sessionTtlMs || 12 * 60 * 60 * 1000;
      const maxInputBytes = config.maxInputBytes || DEFAULT_MAX_INPUT_BYTES;

      const pruneSessions = () => {
        const now = Date.now();
        for (const [sid, info] of mcpSessions) {
          if (now - info.lastSeen > sessionTtlMs) mcpSessions.delete(sid);
        }
        while (mcpSessions.size >= MAX_MCP_SESSIONS) {
          const oldest = mcpSessions.keys().next().value;
          if (!oldest) break;
          mcpSessions.delete(oldest);
        }
      };

      const resolveCwd = (requested) => {
        if (!requested || typeof requested !== "string") return config.homeDir;
        return path.isAbsolute(requested) ? requested : path.resolve(config.homeDir, requested);
      };

      const authorize = (req, res, next) => {
        const originCheck = validateOrigin(req, config);
        if (!originCheck.ok) {
          return res.status(403).json(jsonRpcError(null, -32001, `Forbidden: ${originCheck.reason}.`));
        }

        const ip = getClientIp(req, config) || "unknown";
        if (authManager.isLockedOut(ip)) {
          return res.status(429).json(jsonRpcError(null, -32001, "Too many failed attempts. Try again later."));
        }

        const authHeader = req.headers.authorization || "";
        const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
        if (bearerMatch) {
          if (authManager.verifyToken(bearerMatch[1].trim())) {
            authManager.recordSuccess(ip);
            return next();
          }
          authManager.recordFail(ip);
          res.setHeader("WWW-Authenticate", 'Bearer realm="ptygate-mcp"');
          return res.status(401).json(jsonRpcError(null, -32001, "Unauthorized: invalid Bearer token."));
        }

        const sid = parseCookies(req).wt_session;
        if (sid && authManager.getSession(sid)) {
          return next();
        }

        res.setHeader("WWW-Authenticate", 'Bearer realm="ptygate-mcp"');
        return res.status(401).json(jsonRpcError(null, -32001, "Unauthorized: provide Authorization: Bearer <TERMINAL_TOKEN>."));
      };

      const getOwnedPty = (sessionId) => {
        if (typeof sessionId !== "string" || !mcpPtys.has(sessionId)) return null;
        return ptyManager.getPtyForSession(sessionId);
      };

      const toolHandlers = {
        async exec(args) {
          if (typeof args.command !== "string" || !args.command.trim()) {
            return textResult("Missing required string parameter: command", true);
          }
          const result = await execImpl(args.command, {
            cwd: resolveCwd(args.cwd),
            shell: config.shell,
            timeoutMs: args.timeoutMs,
          });
          return textResult(result, Boolean(result.timedOut || result.spawnError));
        },

        pty_open(args) {
          if (!ptyManager.hasCapacity()) {
            return textResult("PTY capacity limit reached; close an existing session first.", true);
          }
          const sessionId = `mcp-${crypto.randomBytes(8).toString("hex")}`;
          const inst = ptyManager.createPty(sessionId, args.cols, args.rows);
          if (!inst) return textResult("Failed to allocate PTY session.", true);
          mcpPtys.add(sessionId);
          inst.onExitCallbacks.add(() => mcpPtys.delete(sessionId));
          return textResult({ sessionId, pid: inst.pid, cols: inst.cols, rows: inst.rows });
        },

        pty_write(args) {
          if (typeof args.sessionId !== "string" || typeof args.data !== "string") {
            return textResult("Missing required parameters: sessionId, data", true);
          }
          const bytes = Buffer.byteLength(args.data, "utf8");
          if (bytes > maxInputBytes) {
            return textResult(`Input exceeds maxInputBytes (${maxInputBytes} bytes).`, true);
          }
          const inst = getOwnedPty(args.sessionId);
          if (!inst || inst.closed) return textResult(`PTY session not found or closed: ${args.sessionId}`, true);
          inst.clearTimers();
          inst.write(args.data);
          return textResult({ ok: true, sessionId: args.sessionId, bytesWritten: bytes });
        },

        pty_read(args) {
          if (typeof args.sessionId !== "string") {
            return textResult("Missing required parameter: sessionId", true);
          }
          const inst = getOwnedPty(args.sessionId);
          if (!inst) return textResult(`PTY session not found: ${args.sessionId}`, true);
          return textResult({
            sessionId: args.sessionId,
            pid: inst.pid,
            closed: inst.closed,
            output: inst.getReplayString(),
          });
        },

        pty_resize(args) {
          if (typeof args.sessionId !== "string") {
            return textResult("Missing required parameter: sessionId", true);
          }
          const inst = getOwnedPty(args.sessionId);
          if (!inst || inst.closed) return textResult(`PTY session not found or closed: ${args.sessionId}`, true);
          inst.resize(args.cols, args.rows);
          return textResult({ ok: true, sessionId: args.sessionId, cols: inst.cols, rows: inst.rows });
        },

        pty_close(args) {
          if (typeof args.sessionId !== "string") {
            return textResult("Missing required parameter: sessionId", true);
          }
          const existed = mcpPtys.has(args.sessionId) && Boolean(ptyManager.getPtyForSession(args.sessionId));
          if (mcpPtys.has(args.sessionId)) {
            ptyManager.destroySessionPty(args.sessionId);
            mcpPtys.delete(args.sessionId);
          }
          return textResult({ ok: existed, sessionId: args.sessionId });
        },

        pty_list() {
          const sessions = [];
          for (const sid of mcpPtys) {
            const inst = ptyManager.getPtyForSession(sid);
            if (inst) sessions.push({ sessionId: sid, pid: inst.pid, cols: inst.cols, rows: inst.rows, closed: inst.closed });
          }
          return textResult({ count: sessions.length, sessions });
        },

        async container_info() {
          const [snapshot, cpuMax] = await Promise.all([
            metricsCollector.getMetrics(),
            readMetric("/sys/fs/cgroup/cpu.max"),
          ]);
          return textResult({
            homeDir: config.homeDir,
            shell: config.shell || "/bin/bash",
            port: config.port,
            pid: process.pid,
            nodeVersion: process.version,
            platform: process.platform,
            arch: process.arch,
            cpus: os.cpus()?.length || null,
            uptimeSec: Math.floor(process.uptime()),
            cpuMax,
            cpuPercent: snapshot.cpuPercent,
            memory: snapshot.memory,
            memorySource: snapshot.memorySource,
            filesystem: snapshot.filesystem,
          });
        },
      };

      const handleRpcMessage = async (msg, req, res) => {
        if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
          return { status: 400, body: jsonRpcError(msg?.id ?? null, -32600, "Invalid Request") };
        }

        const headerSid = req.headers["mcp-session-id"];
        if (typeof headerSid === "string" && mcpSessions.has(headerSid)) {
          mcpSessions.get(headerSid).lastSeen = Date.now();
        }

        if (msg.method === "notifications/initialized" || msg.id === undefined) {
          return { status: 202, body: null };
        }

        if (msg.method === "initialize") {
          pruneSessions();
          const sessionId = crypto.randomBytes(16).toString("hex");
          const now = Date.now();
          mcpSessions.set(sessionId, { createdAt: now, lastSeen: now });
          res.setHeader("Mcp-Session-Id", sessionId);
          return {
            status: 200,
            body: jsonRpcResult(msg.id, {
              protocolVersion: SUPPORTED_PROTOCOL_VERSION,
              capabilities: { tools: {} },
              serverInfo: { name: "ptygate-mcp", version: "0.1.0" },
            }),
          };
        }

        if (msg.method === "ping") {
          return { status: 200, body: jsonRpcResult(msg.id, {}) };
        }

        if (msg.method === "tools/list") {
          return { status: 200, body: jsonRpcResult(msg.id, { tools: TOOL_DEFINITIONS }) };
        }

        if (msg.method === "tools/call") {
          const toolName = msg.params?.name;
          if (typeof toolName !== "string") {
            return { status: 200, body: jsonRpcError(msg.id, -32602, "Invalid params: missing tool name") };
          }
          const handler = Object.hasOwn(toolHandlers, toolName) ? toolHandlers[toolName] : null;
          const result = handler
            ? await handler(msg.params?.arguments ?? {})
            : textResult(`Unknown tool: ${toolName}`, true);
          return { status: 200, body: jsonRpcResult(msg.id, result) };
        }

        return { status: 200, body: jsonRpcError(msg.id, -32601, `Method not found: ${msg.method}`) };
      };

      const rawJsonParser = express.json({ limit: "256kb" });
      const jsonParser = (req, res, next) => {
        rawJsonParser(req, res, (err) => {
          if (!err) return next();
          if (err.type === "entity.too.large" || err.status === 413) {
            return res.status(413).json(jsonRpcError(null, -32000, "Payload too large"));
          }
          return res.status(400).json(jsonRpcError(null, -32700, "Parse error: invalid JSON payload"));
        });
      };

      http.route("POST", "/mcp", authorize, jsonParser, async (req, res) => {
        const payload = req.body;
        if (Array.isArray(payload)) {
          if (!payload.length) {
            return res.status(400).json(jsonRpcError(null, -32600, "Invalid Request: empty batch"));
          }
          const responses = [];
          for (const item of payload) {
            const outcome = await handleRpcMessage(item, req, res);
            if (outcome.body !== null) responses.push(outcome.body);
          }
          if (!responses.length) return res.status(202).end();
          return res.status(200).json(responses);
        }
        const outcome = await handleRpcMessage(payload, req, res);
        if (outcome.body === null) return res.status(outcome.status).end();
        return res.status(outcome.status).json(outcome.body);
      });

      http.route("GET", "/mcp", authorize, (_req, res) => {
        res.status(405).setHeader("Allow", "POST, DELETE").type("text/plain").send("Use POST /mcp for JSON-RPC requests.");
      });

      http.route("DELETE", "/mcp", authorize, (req, res) => {
        const sid = req.headers["mcp-session-id"];
        if (typeof sid === "string") mcpSessions.delete(sid);
        res.status(204).end();
      });

      health.register(() => ({
        healthy: true,
        sessions: mcpSessions.size,
        activePtys: mcpPtys.size,
      }));

      return () => {
        for (const sid of [...mcpPtys]) {
          ptyManager.destroySessionPty(sid);
        }
        mcpPtys.clear();
        mcpSessions.clear();
      };
    },
  };
}
