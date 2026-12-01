import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDeepSeekHarnessModule, preparePackage, waitPortReady, waitReady } from "./module.js";

test("Harness trusts only configured browser authorities and remains loopback-bound", async () => {
  let prepared;
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.exitCode = null; child.signalCode = null;
  let spawnArgs;
  const previousHosts = process.env.DEEPSEEK_HARNESS_TRUSTED_HOSTS;
  process.env.DEEPSEEK_HARNESS_TRUSTED_HOSTS = "ai.example.test,ai.example.test:24723";
  const routes = new Map();
  let upgrade;
  const upstream = createServer((_req, res) => res.writeHead(204).end());
  let upstreamListening;
  try {
    const cleanup = await createDeepSeekHarnessModule({ prepare: async (dir) => { prepared = dir; return { cwd: dir, entry: "/fake/dsh.js" }; }, spawnProcess: (_cmd, args) => {
      spawnArgs = args;
      const port = Number(args[args.indexOf("--port") + 1]);
      upstreamListening = new Promise((resolve) => upstream.listen(port, "127.0.0.1", resolve));
      upstreamListening.then(() => {
        child.stdout.write(`dsh web: http://127.0.0.1:${port}/?token=test-secret\n`);
        child.kill = (signal) => { child.exitCode = 0; child.signalCode = signal; upstream.close(() => child.emit("exit", null, signal)); };
      });
      return child;
    } }).setup({ config: { homeDir: process.cwd(), port: 24723, secureCookie: false }, services: { authManager: { getSession: () => null }, parseCookies: () => ({}) }, http: { route: (_m, r, h) => routes.set(r, h) }, websocket: { onUpgrade: (h) => { upgrade = h; } }, health: { register() {} } });
    await upstreamListening;
    assert.equal(prepared, `${process.cwd()}/.ptygate/deepseek-harness`);
    assert.ok(spawnArgs.includes("127.0.0.1"));
    assert.ok(spawnArgs.includes("ai.example.test"));
    assert.ok(spawnArgs.includes("ai.example.test:24723"));
    assert.equal(spawnArgs[spawnArgs.indexOf("--host") + 1], "127.0.0.1");
    assert.equal(spawnArgs[spawnArgs.indexOf("--public-url") + 1], "http://ai.example.test:24723/ai/");
    assert.ok(routes.has("/ai/*path"));
    assert.equal(typeof upgrade, "function");
    await cleanup();
  } finally {
    if (previousHosts === undefined) delete process.env.DEEPSEEK_HARNESS_TRUSTED_HOSTS;
    else process.env.DEEPSEEK_HARNESS_TRUSTED_HOSTS = previousHosts;
    if (upstream.listening) upstream.close();
  }
});

test("launch URL capture accepts the advertised public URL and token", async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  const routes = new Map();
  const upstream = createServer((_req, res) => res.writeHead(204).end());
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  let cleanup;
  try {
    cleanup = await createDeepSeekHarnessModule({
      prepare: async () => ({ cwd: process.cwd(), entry: "/fake/dsh.js" }),
      selectPort: async () => upstream.address().port,
      spawnProcess: () => {
        setTimeout(() => child.stdout.write("dsh web: http://ai.example.test:24723/ai/?token=secret-value\n"), 0);
        child.kill = (signal) => { child.exitCode = 0; child.signalCode = signal; upstream.close(() => child.emit("exit", null, signal)); };
        return child;
      },
    }).setup({
      config: { homeDir: process.cwd(), port: 24723, secureCookie: false },
      services: { authManager: { getSession: () => null }, parseCookies: () => ({}) },
      http: { route: (_method, route, handler) => routes.set(route, handler) },
      websocket: { onUpgrade() {} },
      health: { register() {} },
    });
    assert.ok(routes.has("/ai/*path"));
  } finally {
    await cleanup?.();
    if (upstream.listening) await new Promise((resolve) => upstream.close(resolve));
  }
});

test("readiness ignores unsuccessful responses until successful status", async (t) => {
  let count = 0;
  const server = createServer((_req, res) => res.writeHead(++count === 1 ? 503 : 204).end());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const child = { exitCode: null, signalCode: null, on() {}, once() {}, off() {} };
  await waitReady(child, `http://127.0.0.1:${server.address().port}/`, 2000);
  assert.ok(count >= 2);
});

test("readiness rejects immediately when child emits spawn error", async () => {
  const child = new EventEmitter();
  const ready = waitReady(child, "http://127.0.0.1:1/", 10_000);
  child.emit("error", new Error("spawn failed"));
  await assert.rejects(ready, /spawn failed/);
});

test("port readiness works when the web entry requires a launch token", async (t) => {
  const server = createServer((_req, res) => res.end());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  await waitPortReady(child, server.address().port, 2000);
});

test("proxy strips prefix, rewrites redirects/cookies, and gates HTTP and WebSocket by session", async (t) => {
  let proxyRequestSeen = false;
  let entryTarget;
  let forwardedCookie;
  const harnessCookies = [];
  const upstream = createServer((req, res) => {
    if (req.url.startsWith("/?token=")) {
      entryTarget = req.url;
      return res.writeHead(303, { location: "./", "set-cookie": ["dsh-auth-test=session; Path=/; HttpOnly"] }).end();
    }
    if (req.url === "/") { entryTarget = req.url; forwardedCookie = req.headers.cookie; return res.writeHead(200).end("Harness UI"); }
    proxyRequestSeen = true;
    assert.equal(req.url, "/thing?q=1");
    assert.equal(req.headers.host, "public.example");
    forwardedCookie = req.headers.cookie;
    res.writeHead(302, { location: "/next", "set-cookie": ["sid=x; Path=/; HttpOnly"] }).end("ok");
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => upstream.close());
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.exitCode = null; child.signalCode = null;
  child.kill = (signal) => { child.exitCode = 0; child.signalCode = signal; child.emit("exit", null, signal); };
  const routes = new Map();
  let upgradeHandler;
  let sessionValid = true;
  try {
    const cleanup = await createDeepSeekHarnessModule({ prepare: async () => ({ cwd: process.cwd(), entry: "/fake/dsh.js" }), selectPort: async () => upstream.address().port, spawnProcess: (_command, args) => {
      const port = Number(args[args.indexOf("--port") + 1]);
      setTimeout(() => {
        child.stdout.write(`dsh web: http://127.0.0.1:${port}/?token=test-secret\n`);
        const readiness = request({ host: "127.0.0.1", port: upstream.address().port, path: "/?token=test-secret" }, (response) => response.resume());
        readiness.on("error", () => {}); readiness.end();
      }, 0);
      return child;
    } }).setup({
      config: { homeDir: process.cwd(), secureCookie: false },
      services: { authManager: { getSession: () => sessionValid ? ({}) : null }, parseCookies: (req) => Object.fromEntries((req.headers.cookie || "").split("; ").filter(Boolean).map((part) => part.split("="))) },
      http: { route: (_method, route, handler) => routes.set(route, handler) },
      websocket: { onUpgrade: (handler) => { upgradeHandler = handler; } },
      health: { register() {} },
    });
    const proxy = routes.get("/ai/*path");
    const result = await new Promise((resolve, reject) => {
      const res = createServer();
      res.on("request", (req, response) => proxy(req, response));
      res.listen(0, "127.0.0.1", () => request({ host: "127.0.0.1", port: res.address().port, path: "/ai/thing?q=1", headers: { host: "public.example", cookie: "wt_session=ptygate-secret; dsh-auth-test=harness-session" } }, (response) => {
        response.resume(); response.on("end", () => { resolve(response); res.close(); });
      }).on("error", reject).end());
    });
    assert.equal(result.statusCode, 302);
    assert.equal(proxyRequestSeen, true);
    assert.equal(result.headers.location, "/ai/next");
    assert.match(result.headers["set-cookie"][0], /Path=\/ai\//);
    assert.equal(forwardedCookie, "dsh-auth-test=harness-session");
    assert.equal(typeof upgradeHandler, "function");
    sessionValid = false;
    const unauthorizedProxyResponse = await new Promise((resolve, reject) => {
      const proxyServer = createServer((req, res) => proxy(req, res));
      proxyServer.listen(0, "127.0.0.1", () => request({ host: "127.0.0.1", port: proxyServer.address().port, path: "/ai/" }, (response) => {
        response.resume(); response.on("end", () => { resolve(response); proxyServer.close(); });
      }).on("error", reject).end());
    });
    assert.equal(unauthorizedProxyResponse.statusCode, 302);
    assert.match(unauthorizedProxyResponse.headers.location, /^\/login\?returnTo=/);
    sessionValid = true;
    const entryResponse = await new Promise((resolve, reject) => {
      const proxyServer = createServer((req, res) => proxy(req, res));
      proxyServer.listen(0, "127.0.0.1", () => request({ host: "127.0.0.1", port: proxyServer.address().port, path: "/ai/", headers: { cookie: "wt_session=sid" } }, (response) => {
        harnessCookies.push(...(response.headers["set-cookie"] || []));
        response.resume(); response.on("end", () => { resolve(response); proxyServer.close(); });
      }).on("error", reject).end());
    });
    assert.equal(entryResponse.statusCode, 303);
    assert.equal(entryTarget, "/?token=test-secret");
    const postExchangeResponse = await new Promise((resolve, reject) => {
      const proxyServer = createServer((req, res) => proxy(req, res));
      proxyServer.listen(0, "127.0.0.1", () => request({ host: "127.0.0.1", port: proxyServer.address().port, path: "/ai/", headers: { cookie: `wt_session=sid; ${harnessCookies[0].split(";")[0]}` } }, (response) => {
        response.resume(); response.on("end", () => { resolve(response); proxyServer.close(); });
      }).on("error", reject).end());
    });
    assert.equal(postExchangeResponse.statusCode, 200);
    assert.equal(entryTarget, "/");
    assert.equal(forwardedCookie, harnessCookies[0].split(";")[0]);
    const denied = new PassThrough();
    const upgradeReq = { url: "/ai/api/remote.mux", headers: { host: "example.test" } };
    sessionValid = false;
    assert.equal(upgradeHandler(upgradeReq, denied, Buffer.alloc(0)), true);
    assert.match(denied.read().toString(), /401 Unauthorized/);
    await cleanup();
  } finally { await new Promise((resolve) => upstream.close(resolve)); }
});

test("preparePackage resolves npm latest by default, upgrades on new releases, and honors SKIP_UPDATE", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dsh-install-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const installDir = path.join(root, "install");
  const entryPath = path.join(installDir, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
  const pkgPath = path.join(installDir, "node_modules", "@deepseek-ai", "dsh", "package.json");

  let latestVersion = "0.2.2-rc.5";
  let npmRuns = 0;
  let registryChecks = 0;
  const fetchImpl = async (url) => {
    registryChecks += 1;
    assert.match(url, /registry\.npmjs\.org\/@deepseek-ai\/dsh\/latest$/);
    return { ok: true, json: async () => ({ version: latestVersion }) };
  };
  const spawnProcess = (_cmd, args) => {
    npmRuns += 1;
    const child = new EventEmitter();
    setImmediate(async () => {
      await fs.mkdir(path.dirname(entryPath), { recursive: true });
      await fs.writeFile(entryPath, "// dsh\n");
      const ver = args.find((a) => a.startsWith("@deepseek-ai/dsh@"))?.split("@").pop() || latestVersion;
      await fs.writeFile(pkgPath, JSON.stringify({ name: "@deepseek-ai/dsh", version: ver }));
      child.emit("exit", 0);
    });
    return child;
  };

  const first = await preparePackage(installDir, { env: {}, fetchImpl, spawnProcess, log() {} });
  assert.equal(first.version, "0.2.2-rc.5");
  assert.equal(npmRuns, 1);

  const reused = await preparePackage(installDir, { env: {}, fetchImpl, spawnProcess, log() {} });
  assert.equal(reused.version, "0.2.2-rc.5");
  assert.equal(npmRuns, 1);

  const checksBeforeSkip = registryChecks;
  const skipped = await preparePackage(installDir, { env: { DEEPSEEK_HARNESS_SKIP_UPDATE: "1" }, fetchImpl, spawnProcess, log() {} });
  assert.equal(skipped.version, "0.2.2-rc.5");
  assert.equal(registryChecks, checksBeforeSkip);

  latestVersion = "0.3.0";
  const upgraded = await preparePackage(installDir, { env: {}, fetchImpl, spawnProcess, log() {} });
  assert.equal(upgraded.version, "0.3.0");
  assert.equal(npmRuns, 2);
});

test("HTTPS reverse proxy omits internal port in --public-url and startup failure returns 503", async (t) => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "dsh-https-"));
  t.after(() => fs.rm(homeDir, { recursive: true, force: true }));
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  let spawnArgs;
  const upstream = createServer((_req, res) => res.writeHead(204).end());
  let upstreamListening;
  const cleanup = await createDeepSeekHarnessModule({
    env: { DEEPSEEK_HARNESS_TRUSTED_HOSTS: "ai.example.com" },
    prepare: async (dir) => ({ cwd: dir, entry: "/fake/dsh.js", version: "0.2.2-rc.5" }),
    spawnProcess: (_cmd, args) => {
      spawnArgs = args;
      const port = Number(args[args.indexOf("--port") + 1]);
      upstreamListening = new Promise((resolve) => upstream.listen(port, "127.0.0.1", resolve));
      upstreamListening.then(() => {
        child.stdout.write(`dsh web: http://127.0.0.1:${port}/?token=test-secret\n`);
        child.kill = (signal) => { child.exitCode = 0; child.signalCode = signal; upstream.close(() => child.emit("exit", null, signal)); };
      });
      return child;
    },
    log() {},
  }).setup({
    config: { homeDir, port: 3000, secureCookie: true },
    services: { authManager: { getSession: () => null }, parseCookies: () => ({}) },
    http: { route() {} },
    websocket: { onUpgrade() {} },
    health: { register() {} },
  });
  await upstreamListening;
  assert.equal(spawnArgs[spawnArgs.indexOf("--public-url") + 1], "https://ai.example.com/ai/");
  await cleanup();

  const failRoutes = new Map();
  let healthHandler;
  const failCleanup = await createDeepSeekHarnessModule({
    prepare: async () => { throw new Error("npm offline"); },
    log() {},
  }).setup({
    config: { homeDir, port: 3000, secureCookie: false },
    services: { authManager: { getSession: () => ({}) }, parseCookies: () => ({ wt_session: "ok" }) },
    http: { route: (method, route, handler) => failRoutes.set(`${method} ${route}`, handler) },
    websocket: { onUpgrade() {} },
    health: { register: (handler) => { healthHandler = handler; } },
  });
  assert.equal((await healthHandler()).healthy, false);
  const proxy = failRoutes.get("GET /ai/*path");
  const server = createServer((req, res) => proxy(req, res));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const status = await new Promise((resolve, reject) => {
    const client = request({ host: "127.0.0.1", port: server.address().port, path: "/ai/", headers: { cookie: "wt_session=ok" } }, (response) => {
      response.resume();
      response.on("end", () => { resolve(response.statusCode); server.close(); });
    });
    client.on("error", reject);
    client.end();
  });
  assert.equal(status, 503);
  await failCleanup();
});
