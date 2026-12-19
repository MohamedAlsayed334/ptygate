const KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
const SECRET_KEYS = ["privatekey", "presharedkey"];

export class VpnConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "VpnConfigError";
    this.status = 400;
  }
}

function isValidKey(value) {
  return typeof value === "string" && KEY_RE.test(value) && Buffer.from(value, "base64").length === 32;
}

function parseEndpoint(value) {
  const match = /^(?:\[([^\]]+)\]|([\w.-]+)):(\d{1,5})$/.exec(String(value || "").trim());
  if (!match) return null;
  const port = Number(match[3]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host: match[1] || match[2], port };
}

/**
 * Parse and validate a WireGuard `[Interface]`/`[Peer]` config.
 * Returns metadata only — callers must never expose PrivateKey/PresharedKey.
 */
export function parseWireGuardConfig(text) {
  if (typeof text !== "string" || !text.trim()) {
    throw new VpnConfigError("WireGuard config is empty. Paste a full [Interface] / [Peer] config.");
  }
  if (text.length > 32 * 1024) {
    throw new VpnConfigError("WireGuard config is too large (max 32 KiB).");
  }

  let section = null;
  const iface = {};
  const peers = [];
  let currentPeer = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch) {
      section = sectionMatch[1].trim().toLowerCase();
      if (section === "peer") {
        currentPeer = {};
        peers.push(currentPeer);
      }
      continue;
    }
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (section === "interface") iface[key.toLowerCase()] = value;
    else if (section === "peer" && currentPeer) currentPeer[key.toLowerCase()] = value;
  }

  if (!iface.privatekey) throw new VpnConfigError("Missing Interface PrivateKey.");
  if (!isValidKey(iface.privatekey)) throw new VpnConfigError("Interface PrivateKey is not a valid WireGuard key.");
  if (!iface.address) throw new VpnConfigError("Missing Interface Address (e.g. 10.2.0.2/32).");

  if (!peers.length) throw new VpnConfigError("Missing [Peer] section.");
  const peer = peers[0];
  if (!peer.publickey) throw new VpnConfigError("Missing Peer PublicKey.");
  if (!isValidKey(peer.publickey)) throw new VpnConfigError("Peer PublicKey is not a valid WireGuard key.");
  if (!peer.endpoint || !parseEndpoint(peer.endpoint)) {
    throw new VpnConfigError("Missing or invalid Peer Endpoint (expected host:port).");
  }

  return {
    address: iface.address,
    dns: iface.dns || "",
    endpoint: peer.endpoint,
    publicKey: peer.publickey,
    peerCount: peers.length,
  };
}

/** Remove every PrivateKey/PresharedKey value so a config is safe to show/log. */
export function redactWireGuardConfig(text) {
  return String(text || "").replace(
    /^(\s*(?:PrivateKey|PresharedKey)\s*=).*$/gim,
    "$1 <redacted>",
  );
}

/** Collect secret values from a config so logs/errors can be scrubbed. */
export function extractSecrets(text) {
  const secrets = [];
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const match = /^\s*([A-Za-z]+)\s*=\s*(.+?)\s*$/.exec(rawLine);
    if (match && SECRET_KEYS.includes(match[1].toLowerCase()) && match[2]) {
      secrets.push(match[2]);
    }
  }
  return secrets;
}

/** Strip user-supplied `[http]` / `[socks5]` sections (ptygate owns those ports). */
export function stripProxySections(text) {
  const kept = [];
  let inProxySection = false;
  for (const line of String(text || "").split(/\r?\n/)) {
    const sectionMatch = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (sectionMatch) {
      const name = sectionMatch[1].trim().toLowerCase();
      inProxySection = name === "http" || name === "socks5";
      if (inProxySection) continue;
    }
    if (!inProxySection) kept.push(line);
  }
  return kept.join("\n").trim();
}

export function validatePort(value, label) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new VpnConfigError(`${label} must be an integer between 1024 and 65535.`);
  }
  return port;
}

/**
 * Build the runtime config handed to wireproxy: the user's WireGuard config
 * (validated) plus ptygate-owned loopback HTTP/SOCKS5 listeners.
 */
export function buildRuntimeConfig(text, { httpPort, socksPort, bindAddress = "127.0.0.1" } = {}) {
  parseWireGuardConfig(text);
  const body = stripProxySections(text);
  return [
    body,
    "",
    "[http]",
    `BindAddress = ${bindAddress}:${validatePort(httpPort, "HTTP port")}`,
    "",
    "[socks5]",
    `BindAddress = ${bindAddress}:${validatePort(socksPort, "SOCKS5 port")}`,
    "",
  ].join("\n");
}
