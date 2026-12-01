import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { AuthManager } from "../auth.js";
import { normalizeIp } from "../ip_policy.js";
import { createModuleHost } from "../modules.js";
import { createMcpModule } from "./module.js";

function createTestConfig() {
  return {
    port: 0,
    host: "127.0.0.1",
    ipMode: "any",
    allowedIps: [],
    trustProxy: false,
    token: "test-token-1234567890",
    sessionTtlMs: 60_000,
    secureCookie: false,
    maxInputBytes: 64 * 1024,
    shell: "/bin/bash",
    homeDir: process.cwd(),
  };
}

function createFakePtyManager(maxPtys = 4) {
  const ptys = new Map();
  let nextPid = 1000;
  return {
    ptys,
    hasCapacity() {
      return ptys.size < maxPtys;
    },
    getPtyForSession(sid) {
      return ptys.get(sid) || null;
    },
    createPty(sid, cols = 80, rows = 24) {
      const inst = {
        sessionId: sid,
        pid: ++nextPid,
        cols: cols || 80,
        rows: rows || 24,
        closed: false,
        buffer: "",
        onExitCallbacks: new Set(),
        clearTimers() {},
        write(data) {
          this.buffer += `> ${data}`;
        },
        resize(c, r) {
          this.cols = c;
          this.rows = r;
        },
        getReplayString() {
          return this.buffer;
        },
        destroy() {
          this.closed = true;
          for (const cb of this.onExitCallbacks) cb(this);
        },
      };
      ptys.set(sid, inst);
      return inst;
    },
    destroySessionPty(sid) {
      const inst = ptys.get(sid);
      if (inst) {
        inst.destroy();
        ptys.delete(sid);
      }
    },
  };
}

async function startTestServer(options = {}) {
  const config = createTestConfig();
  const authManager = new AuthManager(config);
  const ptyManager = createFakePtyManager();
  const host = await createModuleHost(
    config,
    {
      forModule(id) {
        if (id === "mcp") return { authManager, ptyManager, normalizeIp };
        return {};
      },
    },
    process.cwd(),
    [createMcpModule(options)],
  );
  const server = http.createServer(host.app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    config,
    authManager,
    ptyManager,
    async close() {
      await host.close();
      await new Promise((resolve) => server.close(resolve));
      authManager.close();
    },
  };
}

async function postMcp(baseUrl, body, token = "test-token-1234567890", extraHeaders = {}) {
  const headers = { "content-type": "application/json", ...extraHeaders };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    json: text ? JSON.parse(text) : null,
  };
}

test("MCP endpoint enforces Bearer auth, Origin validation, and JSON parse errors", async () => {
  const srv = await startTestServer();
  try {
    const unauth = await postMcp(srv.baseUrl, { jsonrpc: "2.0", id: 1, method: "ping" }, null);
    assert.equal(unauth.status, 401);

    // Unauthenticated malformed JSON must fail with 401 before parsing JSON.
    const unauthBadJson = await postMcp(srv.baseUrl, "{broken", null);
    assert.equal(unauthBadJson.status, 401);

    const wrong = await postMcp(srv.baseUrl, { jsonrpc: "2.0", id: 1, method: "ping" }, "wrong-token-123456");
    assert.equal(wrong.status, 401);

    const crossOrigin = await postMcp(srv.baseUrl, { jsonrpc: "2.0", id: 1, method: "ping" }, "test-token-1234567890", {
      origin: "https://evil.example",
    });
    assert.equal(crossOrigin.status, 403);

    const badJson = await postMcp(srv.baseUrl, "{not-valid-json");
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.error.code, -32700);

    const emptyBatch = await postMcp(srv.baseUrl, []);
    assert.equal(emptyBatch.status, 400);
    assert.equal(emptyBatch.json.error.code, -32600);

    const ok = await postMcp(srv.baseUrl, { jsonrpc: "2.0", id: 1, method: "ping" });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json, { jsonrpc: "2.0", id: 1, result: {} });
  } finally {
    await srv.close();
  }
});

test("MCP initialize, tools/list, and healthz work", async () => {
  const srv = await startTestServer();
  try {
    const init = await postMcp(srv.baseUrl, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    assert.equal(init.status, 200);
    assert.ok(init.headers.get("mcp-session-id"));
    assert.equal(init.json.result.serverInfo.name, "ptygate-mcp");

    const notif = await postMcp(srv.baseUrl, { jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(notif.status, 202);

    const list = await postMcp(srv.baseUrl, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(list.status, 200);
    const names = list.json.result.tools.map((t) => t.name);
    assert.deepEqual(names, ["exec", "pty_open", "pty_write", "pty_read", "pty_resize", "pty_close", "pty_list", "container_info"]);

    const health = await fetch(`${srv.baseUrl}/mcp/healthz`);
    assert.equal(health.status, 200);
    const healthBody = await health.json();
    assert.equal(healthBody.app, "mcp");
    assert.equal(healthBody.healthy, true);
  } finally {
    await srv.close();
  }
});

test("MCP exec, PTY lifecycle, ownership isolation, and container_info tools work", async () => {
  const srv = await startTestServer({
    execImpl: async (command, opts) => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: `ran:${command}@${opts.cwd}`,
      stderr: "",
      truncated: false,
    }),
  });
  try {
    // Non-MCP browser PTY must not be controllable by MCP pty_* tools.
    srv.ptyManager.createPty("browser-session-id", 80, 24);
    const foreignRead = await postMcp(srv.baseUrl, {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "pty_read", arguments: { sessionId: "browser-session-id" } },
    });
    assert.equal(foreignRead.json.result.isError, true);

    const execRes = await postMcp(srv.baseUrl, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "exec", arguments: { command: "pwd" } },
    });
    const execParsed = JSON.parse(execRes.json.result.content[0].text);
    assert.equal(execParsed.exitCode, 0);
    assert.match(execParsed.stdout, /^ran:pwd@/);

    const openRes = await postMcp(srv.baseUrl, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "pty_open", arguments: { cols: 100, rows: 30 } },
    });
    const { sessionId } = JSON.parse(openRes.json.result.content[0].text);
    assert.match(sessionId, /^mcp-/);

    await postMcp(srv.baseUrl, {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "pty_write", arguments: { sessionId, data: "ls\n" } },
    });

    const readRes = await postMcp(srv.baseUrl, {
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "pty_read", arguments: { sessionId } },
    });
    assert.equal(JSON.parse(readRes.json.result.content[0].text).output, "> ls\n");

    await postMcp(srv.baseUrl, {
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: { name: "pty_resize", arguments: { sessionId, cols: 120, rows: 40 } },
    });
    assert.equal(srv.ptyManager.getPtyForSession(sessionId).cols, 120);

    const listRes = await postMcp(srv.baseUrl, {
      jsonrpc: "2.0",
      id: 15,
      method: "tools/call",
      params: { name: "pty_list", arguments: {} },
    });
    assert.equal(JSON.parse(listRes.json.result.content[0].text).count, 1);

    const closeRes = await postMcp(srv.baseUrl, {
      jsonrpc: "2.0",
      id: 16,
      method: "tools/call",
      params: { name: "pty_close", arguments: { sessionId } },
    });
    assert.equal(JSON.parse(closeRes.json.result.content[0].text).ok, true);
    assert.equal(srv.ptyManager.getPtyForSession(sessionId), null);

    const infoRes = await postMcp(srv.baseUrl, {
      jsonrpc: "2.0",
      id: 17,
      method: "tools/call",
      params: { name: "container_info", arguments: {} },
    });
    const info = JSON.parse(infoRes.json.result.content[0].text);
    assert.equal(info.homeDir, process.cwd());
    assert.equal(info.nodeVersion, process.version);
  } finally {
    await srv.close();
  }
});
