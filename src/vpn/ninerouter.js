import fs from "node:fs/promises";
import path from "node:path";
import { computeCliToken } from "../ninerouter/module.js";

function unavailable(message) {
  const error = new Error(message);
  error.status = 503;
  return error;
}

async function readTrimmed(file) {
  return (await fs.readFile(file, "utf8")).trim();
}

/**
 * Locate the managed 9router child and build its CLI-token client.
 * Port comes from $NINEROUTER_PORT or the `port.json` the 9router module
 * drops next to its install dir; identity files mirror ensureIdentity().
 */
export async function loadNinerouterClient({ homeDir, env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const installDir = path.join(homeDir, ".ptygate", "ninerouter");
  let port = Number(env.NINEROUTER_PORT) || null;
  if (!port) {
    try {
      const recorded = JSON.parse(await fs.readFile(path.join(installDir, "port.json"), "utf8"));
      port = Number(recorded?.port) || null;
    } catch { /* 9router has not published a port yet */ }
  }
  if (!port || !Number.isInteger(port)) {
    throw unavailable("9router port unknown yet (is the 9router gateway running?).");
  }

  let cliToken;
  try {
    const rawMachineId = await readTrimmed(path.join(installDir, "data", "machine-id"));
    const cliSecret = await readTrimmed(path.join(installDir, "data", "auth", "cli-secret"));
    cliToken = computeCliToken(rawMachineId, cliSecret);
  } catch {
    throw unavailable("9router identity files not found (is the 9router gateway installed?).");
  }

  async function requestJson(method, requestPath, body) {
    const signal = typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(15_000) : undefined;
    const response = await fetchImpl(`http://127.0.0.1:${port}${requestPath}`, {
      method,
      headers: {
        "x-9r-cli-token": cliToken,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal ? { signal } : {}),
    });
    const text = typeof response.text === "function" ? await response.text() : "";
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { /* keep raw text */ }
    if (!response.ok) {
      throw unavailable(`9router ${method} ${requestPath} failed (HTTP ${response.status}): ${parsed?.error || text.slice(0, 160)}`);
    }
    return parsed;
  }

  return { port, requestJson };
}

/**
 * Create/update the 9router proxy pool for one VPN profile and, when
 * `bind` is set, point `providerStrategies[providerId].proxyPoolId` at it
 * (e.g. the OpenCode Free `opencode` provider, which has no connection row).
 * Returns `{ poolId, boundProvider }`.
 */
export async function syncProfileTo9router({ homeDir, env, fetchImpl, profile, providerId = "opencode", bind = false } = {}) {
  const { requestJson } = await loadNinerouterClient({ homeDir, env, fetchImpl });
  const poolName = `ptygate-vpn-${profile.name}`;
  const proxyUrl = `http://127.0.0.1:${profile.httpPort}`;
  const poolBody = {
    name: poolName,
    proxyUrl,
    noProxy: "127.0.0.1,localhost",
    isActive: true,
    strictProxy: true,
    type: "http",
  };

  const listed = await requestJson("GET", "/api/proxy-pools?includeUsage=false");
  const pools = Array.isArray(listed?.proxyPools) ? listed.proxyPools : [];
  const existing = pools.find((p) => p.id === profile.proxyPoolId)
    || pools.find((p) => p.proxyUrl === proxyUrl)
    || pools.find((p) => p.name === poolName);

  let poolId = existing?.id || null;
  if (existing) {
    const updated = await requestJson("PUT", `/api/proxy-pools/${encodeURIComponent(existing.id)}`, poolBody);
    poolId = updated?.proxyPool?.id || existing.id;
  } else {
    const created = await requestJson("POST", "/api/proxy-pools", poolBody);
    poolId = created?.proxyPool?.id || null;
  }
  if (!poolId) throw unavailable("9router did not return a proxy pool id.");

  let boundProvider = null;
  if (bind) {
    const provider = String(providerId || "opencode").trim() || "opencode";
    const settings = await requestJson("GET", "/api/settings");
    const strategies = { ...(settings?.providerStrategies || {}) };
    strategies[provider] = { ...(strategies[provider] || {}), proxyPoolId: poolId };
    await requestJson("PATCH", "/api/settings", { providerStrategies: strategies });
    boundProvider = provider;
  }
  return { poolId, boundProvider: boundProvider || profile.boundProvider || null };
}

/** Best-effort removal of a profile's 9router pool (409 when still bound). */
export async function removeProfileFrom9router({ homeDir, env, fetchImpl, profile } = {}) {
  if (!profile?.proxyPoolId) return false;
  try {
    const { requestJson } = await loadNinerouterClient({ homeDir, env, fetchImpl });
    await requestJson("DELETE", `/api/proxy-pools/${encodeURIComponent(profile.proxyPoolId)}`);
    return true;
  } catch {
    return false;
  }
}
