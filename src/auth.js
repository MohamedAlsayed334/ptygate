import crypto from "node:crypto";
import { normalizeIp } from "./ip_policy.js";

const MAX_SESSIONS = 1_000;
const MAX_TRACKED_FAIL_IPS = 10_000;

/**
 * Decode percent-encoded components safely without throwing URIError.
 */
export function safeDecodeComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Parse Cookie header safely into a null-prototype map.
 */
export function parseCookies(req) {
  const out = Object.create(null);
  const header = req?.headers?.cookie;
  if (!header) return out;

  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i === -1) continue;
    const name = part.slice(0, i).trim();
    if (!name || name === "__proto__" || name === "constructor" || name === "prototype") continue;
    const val = part.slice(i + 1).trim();
    out[name] = safeDecodeComponent(val);
  }
  return out;
}

/**
 * Constant-time comparison between given token and target token.
 */
export function tokenMatches(given, targetToken) {
  const a = Buffer.from(String(given ?? ""));
  const b = Buffer.from(String(targetToken ?? ""));

  if (a.length !== b.length) {
    crypto.timingSafeEqual(b, b);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/**
 * Generate Set-Cookie header value for wt_session.
 */
export function formatSessionCookie(sid, maxAgeMs, secure = false) {
  const maxAgeSec = Math.max(0, Math.floor(maxAgeMs / 1000));
  const bits = [
    `wt_session=${sid}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAgeSec}`,
  ];
  if (secure) {
    bits.push("Secure");
  }
  return bits.join("; ");
}

/**
 * Format Set-Cookie header value that immediately clears wt_session.
 */
export function formatClearSessionCookie(secure = false) {
  return `wt_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`;
}

/**
 * In-memory Session Store and Brute-force Lockout Manager.
 */
export class AuthManager {
  constructor(config) {
    this.config = config;
    /** @type {Map<string, {created: number, seen: number}>} */
    this.sessions = new Map();
    /** @type {Map<string, {count: number, until: number}>} */
    this.loginFails = new Map();

    this.maxFails = 10;
    this.lockoutMs = 15 * 60 * 1000; // 15 mins

    this.cleanupTimer = setInterval(() => {
      this.purgeExpiredSessions();
    }, 10 * 60 * 1000);
    this.cleanupTimer.unref?.();
  }

  purgeExpiredSessions() {
    const now = Date.now();
    for (const [sid, s] of this.sessions) {
      if (now - s.seen > this.config.sessionTtlMs) {
        this.sessions.delete(sid);
      }
    }
    for (const [ip, entry] of this.loginFails) {
      if (entry.until && entry.until <= now) {
        this.loginFails.delete(ip);
      }
    }
  }

  createSession() {
    if (this.sessions.size >= MAX_SESSIONS) {
      this.purgeExpiredSessions();
      if (this.sessions.size >= MAX_SESSIONS) {
        const oldest = this.sessions.keys().next().value;
        if (oldest) this.sessions.delete(oldest);
      }
    }
    const sid = crypto.randomBytes(32).toString("hex");
    const now = Date.now();
    this.sessions.set(sid, { created: now, seen: now });
    return sid;
  }

  getSession(sid) {
    if (!sid) return null;
    const s = this.sessions.get(sid);
    if (!s) return null;
    const now = Date.now();
    if (now - s.seen > this.config.sessionTtlMs) {
      this.sessions.delete(sid);
      return null;
    }
    s.seen = now;
    return s;
  }

  deleteSession(sid) {
    if (sid) {
      this.sessions.delete(sid);
    }
  }

  isLockedOut(rawIp) {
    const ip = normalizeIp(rawIp) || "unknown";
    const entry = this.loginFails.get(ip);
    if (!entry) return false;
    const now = Date.now();
    if (entry.until && entry.until > now) return true;
    if (entry.until && entry.until <= now) {
      this.loginFails.delete(ip);
    }
    return false;
  }

  recordFail(rawIp) {
    const ip = normalizeIp(rawIp) || "unknown";
    const now = Date.now();
    let entry = this.loginFails.get(ip);
    if (entry && entry.until && entry.until <= now) {
      this.loginFails.delete(ip);
      entry = null;
    }
    if (!entry) {
      if (this.loginFails.size >= MAX_TRACKED_FAIL_IPS) {
        const oldest = this.loginFails.keys().next().value;
        if (oldest) this.loginFails.delete(oldest);
      }
      entry = { count: 0, until: 0 };
    }
    entry.count += 1;
    if (entry.count >= this.maxFails) {
      entry.until = now + this.lockoutMs;
    }
    this.loginFails.set(ip, entry);
  }

  recordSuccess(rawIp) {
    const ip = normalizeIp(rawIp) || "unknown";
    this.loginFails.delete(ip);
  }

  verifyToken(given) {
    return tokenMatches(given, this.config.token);
  }

  close() {
    clearInterval(this.cleanupTimer);
  }
}
