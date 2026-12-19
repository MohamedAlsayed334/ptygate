import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import net from "node:net";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildRuntimeConfig,
  parseWireGuardConfig,
  redactWireGuardConfig,
} from "./config.js";
import { assetFor, prepareInstall } from "./installer.js";
import { createVpnModule } from "./module.js";
import { syncProfileTo9router } from "./ninerouter.js";
import { ProfileStore } from "./profiles.js";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PRIVATE_KEY = Buffer.alloc(32, 7).toString("base64");
const PUBLIC_KEY = Buffer.alloc(32, 9).toString("base64");

const SAMPLE_CONFIG = `[Interface]
Address = 10.2.0.2/32
PrivateKey = ${PRIVATE_KEY}
DNS = 10.2.0.1

[Peer]
PublicKey = ${PUBLIC_KEY}
AllowedIPs = 0.0.0.0/0, ::/0
Endpoint = 149.22.84.129:51820
PersistentKeepalive = 25
`;

test("parseWireGuardConfig accepts a Proton-style config and rejects broken ones", () => {
  const parsed = parseWireGuardConfig(SAMPLE_CONFIG);
  assert.equal(parsed.endpoint, "149.22.84.129:51820");
  assert.equal(parsed.publicKey, PUBLIC_KEY);
  assert.throws(() => parseWireGuardConfig(""), /empty/i);
  assert.throws(
    () => parseWireGuardConfig(SAMPLE_CONFIG.replace(PRIVATE_KEY, "not-a-key")),
    /PrivateKey/,
  );
  assert.throws(
    () => parseWireGuardConfig(SAMPLE_CONFIG.replace("149.22.84.129:51820", "no-port")),
    /Endpoint/,
  );
  assert.throws(() => parseWireGuardConfig("[Interface]\nAddress = 10.0.0.2/32\n"), /PrivateKey/);
});

test("redactWireGuardConfig never leaks key material", () => {
  const redacted = redactWireGuardConfig(SAMPLE_CONFIG);
  assert.doesNotMatch(redacted, new RegExp(PRIVATE_KEY.replace(/\+/g, "\\+")));
  assert.match(redacted, /PrivateKey = <redacted>/);
});

test("buildRuntimeConfig strips user proxy sections and appends ptygate listeners", () => {
  const withProxy = `${SAMPLE_CONFIG}\n[http]\nBindAddress = 0.0.0.0:9999\n\n[socks5]\nBindAddress = 0.0.0.0:9998\n`;
  const runtime = buildRuntimeConfig(withProxy, { httpPort: 25344, socksPort: 25345 });
  assert.match(runtime, /\[http\]\nBindAddress = 127\.0\.0\.1:25344/);
  assert.match(runtime, /\[socks5\]\nBindAddress = 127\.0\.0\.1:25345/);
  assert.doesNotMatch(runtime, /0\.0\.0\.0:9999/);
  assert.equal((runtime.match(/\[http\]/g) || []).length, 1);
});

test("ProfileStore persists metadata separately from the 0600 config file", async (t) => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "vpn-store-"));
  t.after(() => fs.rm(homeDir, { recursive: true, force: true }));
  const store = new ProfileStore(path.join(homeDir, ".ptygate", "vpn"));
  await store.init();

  const profile = await store.create({ name: "Test NL", configText: SAMPLE_CONFIG, autoStart: true });
  assert.equal(profile.endpoint, "149.22.84.129:51820");
  assert.ok(Number.isInteger(profile.httpPort) && Number.isInteger(profile.socksPort));

  const onDisk = JSON.parse(await fs.readFile(store.file, "utf8"));
  assert.doesNotMatch(JSON.stringify(onDisk), new RegExp(PRIVATE_KEY.replace(/\+/g, "\\+")));
  const confMode = (await fs.stat(store.confPath(profile.id))).mode & 0o777;
  if (process.platform !== "win32") assert.equal(confMode, 0o600);
  assert.match(await store.readConfigText(profile.id), /PrivateKey/);

  const second = await store.create({ name: "Second", configText: SAMPLE_CONFIG });
  assert.notEqual(second.httpPort, profile.httpPort);
  assert.notEqual(second.socksPort, profile.socksPort);
  await assert.rejects(() => store.create({ name: "Test NL", configText: SAMPLE_CONFIG }), /already exists/);

  await store.remove(profile.id);
  assert.equal((await store.list()).length, 1);
});

test("prepareInstall verifies the published checksum before extracting", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vpn-install-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const installDir = path.join(root, "vpn");
  const tarball = Buffer.from("fake-tarball-bytes");
  const asset = assetFor();
  const digest = crypto.createHash("sha256").update(tarball).digest("hex");

  const result = await prepareInstall(installDir, {
    env: { VPN_WIREPROXY_VERSION: "9.9.9" },
    fetchImpl: async (url) => {
      if (String(url).endsWith("checksums.txt")) {
        return { ok: true, text: async () => `${digest}  ${asset}\n` };
      }
      return { ok: true, arrayBuffer: async () => tarball.buffer.slice(tarball.byteOffset, tarball.byteOffset + tarball.byteLength) };
    },
    extractTar: async (_archive, destDir) => {
      await fs.writeFile(path.join(destDir, "wireproxy"), "#!/bin/sh\n");
    },
    log() {},
  });
  assert.equal(result.version, "9.9.9");

  // Same flow with a lying checksum must refuse to install.
  const badDir = path.join(root, "vpn-bad");
  await assert.rejects(
    () => prepareInstall(badDir, {
      env: { VPN_WIREPROXY_VERSION: "9.9.9" },
      fetchImpl: async (url) => {
        if (String(url).endsWith("checksums.txt")) {
          return { ok: true, text: async () => `${"0".repeat(64)}  ${asset}\n` };
        }
        return { ok: true, arrayBuffer: async () => tarball.buffer.slice(tarball.byteOffset, tarball.byteOffset + tarball.byteLength) };
      },
      extractTar: async () => { throw new Error("must not extract"); },
      log() {},
    }),
    /checksum mismatch/i,
  );
});

test("syncProfileTo9router creates a strict pool and binds the provider strategy", async (t) => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "vpn-sync-"));
  t.after(() => fs.rm(homeDir, { recursive: true, force: true }));
  const installDir = path.join(homeDir, ".ptygate", "ninerouter");
  await fs.mkdir(path.join(installDir, "data", "auth"), { recursive: true });
  await fs.writeFile(path.join(installDir, "data", "machine-id"), "machine-1\n");
  await fs.writeFile(path.join(installDir, "data", "auth", "cli-secret"), "secret-1\n");
  await fs.writeFile(path.join(installDir, "port.json"), JSON.stringify({ port: 8317 }));

  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(String(url));
    calls.push({ path: parsed.pathname, method: options.method, headers: options.headers, body: options.body ? JSON.parse(options.body) : null });
    const json = (obj, status = 200) => ({
      ok: status < 300,
      status,
      text: async () => JSON.stringify(obj),
    });
    if (parsed.pathname.endsWith("/api/proxy-pools") && options.method === "GET") return json({ proxyPools: [] });
    if (parsed.pathname.endsWith("/api/proxy-pools") && options.method === "POST") return json({ proxyPool: { id: "pool-1" } }, 201);
    if (parsed.pathname.endsWith("/api/settings") && options.method === "GET") {
      return json({ providerStrategies: { other: { proxyPoolId: "keep-me" } } });
    }
    if (parsed.pathname.endsWith("/api/settings") && options.method === "PATCH") return json({});
    return json({ error: "unexpected" }, 500);
  };

  const result = await syncProfileTo9router({
    homeDir,
    env: {},
    fetchImpl,
    profile: { name: "Test NL", httpPort: 25344, proxyPoolId: null, boundProvider: null },
    providerId: "opencode",
    bind: true,
  });
  assert.equal(result.poolId, "pool-1");
  assert.equal(result.boundProvider, "opencode");
  assert.equal(calls[0].headers["x-9r-cli-token"].length, 16);

  const create = calls.find((c) => c.method === "POST");
  assert.equal(create.body.proxyUrl, "http://127.0.0.1:25344");
  assert.equal(create.body.strictProxy, true);

  const patch = calls.find((c) => c.method === "PATCH");
  assert.equal(patch.body.providerStrategies.opencode.proxyPoolId, "pool-1");
  assert.equal(patch.body.providerStrategies.other.proxyPoolId, "keep-me");
});

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    jsonData: null,
    file: null,
    redirectTo: null,
    status(code) { this.statusCode = code; return this; },
    json(data) { this.jsonData = data; return this; },
    setHeader(key, value) { this.headers[key] = value; return this; },
    redirect(code, url) { this.statusCode = code; this.redirectTo = url; return this; },
    sendFile(file) { this.file = file; return this; },
    type() { return this; },
    send(body) { this.body = body; return this; },
  };
}

function fakeWireproxySpawn() {
  return (binary, args, _options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    const servers = [];
    const confPath = args[args.indexOf("-c") + 1];
    const ports = [...fsSync.readFileSync(confPath, "utf8").matchAll(/BindAddress = 127\.0\.0\.1:(\d+)/g)].map((m) => Number(m[1]));
    let ready = 0;
    for (const port of ports) {
      const server = net.createServer((socket) => {
        socket.on("data", (chunk) => {
          if (String(chunk).includes("api.ipify.org")) {
            socket.end("HTTP/1.1 200 OK\r\nContent-Length: 12\r\nConnection: close\r\n\r\n203.0.113.7");
          }
        });
      });
      servers.push(server);
      server.listen(port, "127.0.0.1", () => {
        ready += 1;
        if (ready === ports.length) child.stderr.write("wireproxy fake ready\n");
      });
    }
    child.kill = (signal) => {
      child.signalCode = signal;
      for (const server of servers) server.close();
      setImmediate(() => { child.exitCode = 0; child.emit("exit", 0, signal); });
      return true;
    };
    child.args = args;
    child.binary = binary;
    return child;
  };
}

test("vpn module: auth guard, create/start/test/stop/delete lifecycle with fake wireproxy", async (t) => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "vpn-module-"));
  t.after(() => fs.rm(homeDir, { recursive: true, force: true }));

  const routes = new Map();
  let healthHandler;
  const logs = [];
  const cleanup = await createVpnModule({
    prepare: async () => ({ binaryPath: "/fake/wireproxy", version: "1.1.3" }),
    spawnProcess: fakeWireproxySpawn(),
    log: (line) => logs.push(line),
    env: {},
    syncTo9router: async () => { throw new Error("9router offline in test"); },
  }).setup({
    config: { homeDir, port: 3000, secureCookie: false },
    services: { authManager: { getSession: (sid) => (sid === "ok" ? {} : null) } },
    rootDir,
    http: { route: (method, route, ...handlers) => routes.set(`${method} ${route}`, handlers) },
    websocket: { onUpgrade() {} },
    health: { register: (handler) => { healthHandler = handler; } },
  });
  t.after(async () => { await cleanup?.(); });

  const call = async (key, req) => {
    const handlers = routes.get(key);
    assert.ok(handlers, `route registered: ${key}`);
    const res = mockRes();
    await handlers[handlers.length - 1]({ headers: {}, params: {}, query: {}, ...req }, res);
    return res;
  };
  const authed = { headers: { cookie: "wt_session=ok" } };

  // Unauthenticated API access is rejected.
  const denied = await call("GET /vpn/api/profiles", { headers: {} });
  // Direct last-handler invocation skips the guard middleware, so exercise the guard explicitly:
  const guard = routes.get("GET /vpn/api/profiles")[0];
  const guardRes = mockRes();
  await guard({ headers: {} }, guardRes, () => { throw new Error("must not continue"); });
  assert.equal(guardRes.statusCode, 401);
  void denied;

  const page = await call("GET /vpn", { headers: {} });
  assert.match(page.redirectTo || "", /^\/login\?returnTo=%2Fvpn/);

  // Create without starting; response must not leak the private key.
  const created = await call("POST /vpn/api/profiles", {
    ...authed,
    body: { name: "Test NL", config: SAMPLE_CONFIG, autoStart: false, start: false, sync9router: false },
  });
  assert.equal(created.statusCode, 201);
  assert.equal(created.jsonData.profile.running, false);
  assert.doesNotMatch(JSON.stringify(created.jsonData), new RegExp(PRIVATE_KEY.replace(/\+/g, "\\+")));
  const id = created.jsonData.profile.id;

  const started = await call("POST /vpn/api/profiles/:id/start", { ...authed, params: { id } });
  assert.equal(started.jsonData.profile.running, true);
  assert.equal(started.jsonData.profile.status, "running");

  const tested = await call("POST /vpn/api/profiles/:id/test", { ...authed, params: { id } });
  assert.equal(tested.jsonData.exitIp, "203.0.113.7");

  const listed = await call("GET /vpn/api/profiles", authed);
  assert.equal(listed.jsonData.profiles[0].lastExitIp, "203.0.113.7");

  const status = await call("GET /vpn/api/status", authed);
  assert.equal(status.jsonData.wireproxy.installed, true);
  assert.equal(status.jsonData.profiles.running, 1);

  const health = await healthHandler();
  assert.equal(health.wireproxyInstalled, true);
  assert.equal(health.runningProfiles, 1);

  const stopped = await call("POST /vpn/api/profiles/:id/stop", { ...authed, params: { id } });
  assert.equal(stopped.jsonData.profile.running, false);

  const removed = await call("DELETE /vpn/api/profiles/:id", { ...authed, params: { id } });
  assert.equal(removed.jsonData.ok, true);
  const after = await call("GET /vpn/api/profiles", authed);
  assert.equal(after.jsonData.profiles.length, 0);
});
