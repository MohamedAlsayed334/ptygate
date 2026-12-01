import net from "node:net";

/**
 * IP policy, normalization, IPv4/IPv6 CIDR matching, and trusted-proxy IP extraction.
 */

export function normalizeIp(raw) {
  if (!raw || typeof raw !== "string") return "";
  let ip = raw.trim();
  const zoneIndex = ip.indexOf("%");
  if (zoneIndex !== -1) ip = ip.slice(0, zoneIndex);
  if (ip.toLowerCase().startsWith("::ffff:")) {
    const mapped = ip.slice(7);
    if (net.isIPv4(mapped)) return mapped;
  }
  return ip.toLowerCase();
}

export function ipv4ToInt(ip) {
  if (!net.isIPv4(ip)) return null;
  const parts = ip.split(".");
  let n = 0;
  for (const p of parts) {
    n = (n << 8) | Number(p);
  }
  return n >>> 0;
}

/** Parse any valid IPv6 address (including compressed `::` or IPv4-embedded) into a 128-bit BigInt. */
export function ipv6ToBigInt(raw) {
  const ip = normalizeIp(raw);
  if (!net.isIPv6(ip)) return null;

  let work = ip;
  const lastColon = work.lastIndexOf(":");
  const tail = work.slice(lastColon + 1);
  if (net.isIPv4(tail)) {
    const v4 = ipv4ToInt(tail);
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = work.split("::");
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;

  const groups = [...left, ...Array(missing).fill("0"), ...right];
  let result = 0n;
  for (const g of groups) {
    result = (result << 16n) | BigInt(parseInt(g, 16));
  }
  return result;
}

export function cidrMatch(rawIp, cidr) {
  const ip = normalizeIp(rawIp);
  const slash = cidr.indexOf("/");
  const base = normalizeIp(slash === -1 ? cidr : cidr.slice(0, slash));

  if (net.isIPv4(ip) && net.isIPv4(base)) {
    const bits = slash === -1 ? 32 : Number(cidr.slice(slash + 1));
    if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
    const a = ipv4ToInt(ip);
    const b = ipv4ToInt(base);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (a & mask) === (b & mask);
  }

  if (net.isIPv6(ip) && net.isIPv6(base)) {
    const bits = slash === -1 ? 128 : Number(cidr.slice(slash + 1));
    if (!Number.isInteger(bits) || bits < 0 || bits > 128) return false;
    const a = ipv6ToBigInt(ip);
    const b = ipv6ToBigInt(base);
    if (a === null || b === null) return false;
    if (bits === 0) return true;
    const shift = BigInt(128 - bits);
    return (a >> shift) === (b >> shift);
  }

  return false;
}

export const PRIVATE_V4 = [
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "127.0.0.0/8",
  "169.254.0.0/16", // link-local
  "100.64.0.0/10", // CGNAT (also Tailscale)
];

export const PRIVATE_V6 = [
  "::1/128",
  "fc00::/7", // unique local
  "fe80::/10", // link-local
];

export function isLoopbackIp(raw) {
  const ip = normalizeIp(raw);
  if (!ip) return false;
  return cidrMatch(ip, "127.0.0.0/8") || cidrMatch(ip, "::1/128");
}

export function isPrivateIp(raw) {
  const ip = normalizeIp(raw);
  if (!ip) return false;
  if (ip === "0.0.0.0" || ip === "::") return true;
  if (net.isIPv6(ip)) {
    return PRIVATE_V6.some((c) => cidrMatch(ip, c));
  }
  return PRIVATE_V4.some((c) => cidrMatch(ip, c));
}

function entryMatchesIp(ip, entry) {
  if (entry.includes("/")) return cidrMatch(ip, entry);
  const normEntry = normalizeIp(entry);
  if (net.isIPv6(ip) && net.isIPv6(normEntry)) {
    return ipv6ToBigInt(ip) === ipv6ToBigInt(normEntry);
  }
  return normEntry === ip;
}

/**
 * Parse TRUST_PROXY config value into an Express-compatible setting and normalized policy.
 * Supports: "", "0", "false" (off), "1"/"true" (1 proxy hop), positive integer N,
 * "loopback", "uniquelocal", or comma-separated proxy IPs/CIDRs.
 */
export function parseTrustProxy(raw) {
  if (raw === undefined || raw === null) return false;
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed === "0" || trimmed.toLowerCase() === "false") return false;
  if (trimmed.toLowerCase() === "true") return 1;
  if (/^\d+$/.test(trimmed)) {
    const hops = Number(trimmed);
    return hops > 0 ? hops : false;
  }
  if (trimmed.includes(",")) {
    return trimmed.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return trimmed;
}

function isTrustedProxyPeer(peerIp, trustProxy) {
  if (!trustProxy || !peerIp) return false;
  if (typeof trustProxy === "number") return true;
  if (trustProxy === "loopback") return isLoopbackIp(peerIp);
  if (trustProxy === "uniquelocal") return isPrivateIp(peerIp);
  if (typeof trustProxy === "string") return entryMatchesIp(peerIp, trustProxy);
  if (Array.isArray(trustProxy)) return trustProxy.some((entry) => entryMatchesIp(peerIp, entry));
  return false;
}

/**
 * Resolve the effective client IP for HTTP requests and raw WebSocket upgrades.
 * Never trusts X-Forwarded-For unless TRUST_PROXY is explicitly enabled.
 */
export function getClientIp(req, config = {}) {
  const peerIp = normalizeIp(req?.socket?.remoteAddress);
  const trustProxy = config.trustProxy ?? false;
  if (!trustProxy || !isTrustedProxyPeer(peerIp, trustProxy)) {
    return peerIp;
  }

  const forwarded = req?.headers?.["x-forwarded-for"];
  if (typeof forwarded !== "string" || !forwarded.trim()) {
    return peerIp;
  }

  const chain = forwarded
    .split(",")
    .map((part) => normalizeIp(part))
    .filter((part) => net.isIP(part) !== 0);

  if (!chain.length) return peerIp;

  if (typeof trustProxy === "number") {
    const idx = Math.max(0, chain.length - trustProxy);
    return chain[idx];
  }

  // For named/CIDR proxy trust, walk from right to left past trusted proxy hops.
  for (let i = chain.length - 1; i >= 0; i--) {
    if (!isTrustedProxyPeer(chain[i], trustProxy)) {
      return chain[i];
    }
  }
  return chain[0];
}

/**
 * Resolve the effective Host authority for Origin checks.
 */
export function getRequestHost(req, config = {}) {
  const trustProxy = config.trustProxy ?? false;
  const peerIp = normalizeIp(req?.socket?.remoteAddress);
  if (trustProxy && isTrustedProxyPeer(peerIp, trustProxy)) {
    const xfHost = req?.headers?.["x-forwarded-host"];
    if (typeof xfHost === "string" && xfHost.trim()) {
      return xfHost.split(",")[0].trim();
    }
  }
  return req?.headers?.host || "";
}

/**
 * Validate browser Origin header against the effective Host header.
 * Requests without an Origin header (e.g. curl, CLI clients) are permitted.
 */
export function validateOrigin(req, config = {}) {
  const origin = req?.headers?.origin;
  if (!origin) return { ok: true };
  if (origin === "null") return { ok: false, reason: "Invalid Origin" };
  const host = getRequestHost(req, config);
  if (!host) return { ok: false, reason: "Missing Host header" };
  try {
    const originUrl = new URL(origin);
    if (originUrl.host.toLowerCase() !== host.toLowerCase()) {
      return { ok: false, reason: "Origin Mismatch" };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: "Invalid Origin" };
  }
}

/**
 * Checks whether an incoming client IP is permitted according to config policy.
 * @param {string} rawIp
 * @param {object} config
 * @returns {boolean}
 */
export function isIpAllowed(rawIp, config) {
  const ip = normalizeIp(rawIp);
  if (!ip) return false;

  if (config.ipMode === "any") {
    return true;
  }

  if (config.allowedIps && config.allowedIps.length > 0) {
    return config.allowedIps.some((entry) => entryMatchesIp(ip, entry));
  }

  return isPrivateIp(ip);
}
