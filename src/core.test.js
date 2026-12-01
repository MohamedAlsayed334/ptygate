import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AuthManager, parseCookies } from "./auth.js";
import { loadConfig } from "./config.js";
import { cidrMatch, getClientIp, isIpAllowed, parseTrustProxy, validateOrigin } from "./ip_policy.js";
import { createModuleHost } from "./modules.js";
import { createTerminalModule, safeReturnTo } from "./terminal/module.js";

test("loadConfig resolves port without letting empty .env PORT shadow SERVER_PORT", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ptygate-cfg-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, ".env"), "PORT=\n# comment\nPTYGATE_HOST=127.0.0.1\nTRUST_PROXY=loopback\n");

  const env = { SERVER_PORT: "24723" };
  const cfg = loadConfig(["node", "server.js"], env, { cwd: dir });
  assert.equal(cfg.port, 24723);
  assert.equal(cfg.host, "127.0.0.1");
  assert.equal(cfg.trustProxy, "loopback");
  assert.equal(cfg.isGeneratedToken, true);
  assert.ok(cfg.token.length >= 16);

  assert.throws(
    () => loadConfig(["node", "server.js"], {}, { loadEnvFile: false }),
    /No port configured/,
  );
  assert.throws(
    () => loadConfig(["node", "server.js"], { PORT: "3000", TERMINAL_TOKEN: "short" }, { loadEnvFile: false }),
    /at least 16 characters/,
  );
});

test("ip_policy handles IPv4/IPv6 CIDR matching and trusted-proxy IP extraction safely", () => {
  assert.equal(cidrMatch("::ffff:10.1.2.3", "10.0.0.0/8"), true);
  assert.equal(cidrMatch("2001:0db8::1", "2001:db8::/32"), true);
  assert.equal(cidrMatch("2001:0db9::1", "2001:db8::/32"), false);
  assert.equal(isIpAllowed("fd12:3456::1", { ipMode: "allowlist", allowedIps: ["fd00::/8"] }), true);

  // Without TRUST_PROXY, X-Forwarded-For must NEVER be trusted.
  const spoofedReq = {
    socket: { remoteAddress: "198.51.100.10" },
    headers: { "x-forwarded-for": "127.0.0.1", host: "example.com" },
  };
  assert.equal(getClientIp(spoofedReq, { trustProxy: false }), "198.51.100.10");

  // With TRUST_PROXY=loopback, only loopback peers can supply X-Forwarded-For.
  assert.equal(getClientIp(spoofedReq, { trustProxy: "loopback" }), "198.51.100.10");
  const proxiedReq = {
    socket: { remoteAddress: "::ffff:127.0.0.1" },
    headers: { "x-forwarded-for": "203.0.113.9, 127.0.0.1" },
  };
  assert.equal(getClientIp(proxiedReq, { trustProxy: "loopback" }), "203.0.113.9");
  assert.equal(getClientIp(proxiedReq, { trustProxy: parseTrustProxy("1") }), "127.0.0.1");
  assert.equal(getClientIp(proxiedReq, { trustProxy: parseTrustProxy("2") }), "203.0.113.9");

  assert.equal(validateOrigin({ headers: { host: "app.test", origin: "https://app.test" } }).ok, true);
  assert.equal(validateOrigin({ headers: { host: "app.test", origin: "https://evil.test" } }).ok, false);
  assert.equal(validateOrigin({ headers: { host: "app.test", origin: "null" } }).ok, false);
});

test("AuthManager resets expired lockouts cleanly and parseCookies ignores prototype keys", () => {
  const cookies = parseCookies({ headers: { cookie: "wt_session=abc; __proto__=bad" } });
  assert.equal(cookies.wt_session, "abc");
  assert.equal(Object.getPrototypeOf(cookies), null);

  const auth = new AuthManager({ token: "test-token-1234567890", sessionTtlMs: 60_000 });
  auth.lockoutMs = 10;
  try {
    for (let i = 0; i < auth.maxFails; i++) auth.recordFail("198.51.100.2");
    assert.equal(auth.isLockedOut("198.51.100.2"), true);
    auth.loginFails.get("198.51.100.2").until = Date.now() - 1;
    assert.equal(auth.isLockedOut("198.51.100.2"), false);
    auth.recordFail("198.51.100.2");
    assert.equal(auth.isLockedOut("198.51.100.2"), false);
  } finally {
    auth.close();
  }
});

test("safeReturnTo rejects open redirects", () => {
  assert.equal(safeReturnTo("/ai/"), "/ai/");
  assert.equal(safeReturnTo("//evil.test"), "/");
  assert.equal(safeReturnTo("/\\evil.test"), "/");
  assert.equal(safeReturnTo("https://evil.test"), "/");
});

test("module host applies helmet headers, scopes strict CSP to terminal UI, and does not eat sub-app POST bodies", async (t) => {
  const config = loadConfig(["node", "server.js"], { PORT: "3000", TERMINAL_TOKEN: "test-token-1234567890" }, { loadEnvFile: false });
  const authManager = new AuthManager(config);
  const fakePty = { destroySessionPty() {} };

  let subAppRawBody = null;
  const fakeSubApp = {
    id: "subapp",
    prefix: "/sub",
    setup({ http: routes }) {
      routes.route("POST", "/sub/form", (req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          subAppRawBody = Buffer.concat(chunks).toString("utf8");
          res.status(200).send("ok");
        });
      });
    },
  };

  const host = await createModuleHost(
    config,
    {
      registerWebSocket() {},
      activateWebSocket() {},
      forModule(id) {
        if (id === "terminal") {
          return { authManager, ptyManager: fakePty, terminalWebSocket() {} };
        }
        return {};
      },
    },
    process.cwd(),
    [createTerminalModule(), fakeSubApp],
  );
  const server = http.createServer(host.app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await host.close();
    await new Promise((resolve) => server.close(resolve));
    authManager.close();
  });

  const base = `http://127.0.0.1:${server.address().port}`;
  const loginRes = await fetch(`${base}/login`);
  assert.equal(loginRes.status, 200);
  assert.equal(loginRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(loginRes.headers.get("x-frame-options"), "SAMEORIGIN");
  assert.match(loginRes.headers.get("content-security-policy") || "", /script-src 'self'/);

  // Proxied sub-app POST with urlencoded body must not be drained by host middleware or given terminal CSP.
  const subRes = await fetch(`${base}/sub/form`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "a=1&b=2",
  });
  assert.equal(subRes.status, 200);
  assert.equal(subAppRawBody, "a=1&b=2");
  assert.equal(subRes.headers.get("content-security-policy"), null);
  assert.equal(subRes.headers.get("x-content-type-options"), "nosniff");

  // GET /logout should not log out (404), only POST /logout.
  const getLogout = await fetch(`${base}/logout`);
  assert.equal(getLogout.status, 404);
});
