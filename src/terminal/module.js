import path from "node:path";
import express from "express";
import helmet from "helmet";
import { parseCookies, formatSessionCookie, formatClearSessionCookie } from "../auth.js";
import { getClientIp } from "../ip_policy.js";
import { createMetricsCollector } from "../metrics.js";

const TERMINAL_CSP = helmet.contentSecurityPolicy({
  useDefaults: false,
  directives: {
    "default-src": ["'self'"],
    "script-src": ["'self'"],
    "style-src": ["'self'", "'unsafe-inline'"],
    "img-src": ["'self'", "data:"],
    "connect-src": ["'self'", "ws:", "wss:"],
    "font-src": ["'self'", "data:"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
    "frame-ancestors": ["'self'"],
  },
});

/** Allow only safe same-origin relative redirect paths (blocks `//evil.com` and `/\evil.com`). */
export function safeReturnTo(raw) {
  if (typeof raw !== "string") return "/";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
    return "/";
  }
  try {
    const parsed = new URL(trimmed, "http://localhost");
    if (parsed.origin !== "http://localhost") return "/";
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return "/";
  }
}

export function createTerminalModule() {
  return {
    id: "terminal",
    prefix: "/",
    setup({ http, websocket, config, services, rootDir }) {
      const { authManager, ptyManager } = services;
      const metrics = createMetricsCollector(config.homeDir);
      const loginFormParser = express.urlencoded({ extended: false, limit: "8kb" });

      http.route("GET", "/login", TERMINAL_CSP, (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        if (authManager.getSession(parseCookies(req).wt_session)) {
          return res.redirect(302, safeReturnTo(req.query?.returnTo));
        }
        res.sendFile(path.join(rootDir, "public", "login.html"));
      });

      http.route("POST", "/login", loginFormParser, (req, res) => {
        const ip = getClientIp(req, config) || "unknown";
        const wantsJson = req.headers.accept?.includes("application/json");
        const target = safeReturnTo(req.body?.returnTo ?? req.query?.returnTo);

        if (authManager.isLockedOut(ip)) {
          if (wantsJson) return res.status(429).json({ error: "Too many attempts. Try again later." });
          return res.status(429).type("text/plain").send("Too many attempts. Try again later.");
        }

        const tokenInput = req.body?.token;
        if (typeof tokenInput !== "string" || !authManager.verifyToken(tokenInput)) {
          authManager.recordFail(ip);
          if (wantsJson) return res.status(401).json({ error: "Invalid token." });
          return res.status(401).type("text/plain").send("Unauthorized: Invalid token.\n");
        }

        authManager.recordSuccess(ip);
        res.setHeader(
          "Set-Cookie",
          formatSessionCookie(
            authManager.createSession(),
            config.sessionTtlMs,
            config.secureCookie,
          ),
        );
        if (wantsJson) return res.json({ ok: true, redirectTo: target });
        return res.redirect(303, target);
      });

      http.route("POST", "/logout", (req, res) => {
        const sid = parseCookies(req).wt_session;
        if (sid) {
          authManager.deleteSession(sid);
          ptyManager.destroySessionPty(sid);
        }
        res.setHeader("Set-Cookie", formatClearSessionCookie(config.secureCookie));
        res.redirect(303, "/login");
      });

      const staticAssets = {
        "/assets/xterm.css": "node_modules/@xterm/xterm/css/xterm.css",
        "/assets/xterm.js": "node_modules/@xterm/xterm/lib/xterm.js",
        "/assets/addon-fit.js": "node_modules/@xterm/addon-fit/lib/addon-fit.js",
        "/assets/terminal.js": "public/terminal.js",
        "/assets/login.js": "public/login.js",
      };
      for (const [route, file] of Object.entries(staticAssets)) {
        http.route("GET", route, (_req, res) => res.sendFile(path.join(rootDir, file)));
      }

      http.route("GET", "/", TERMINAL_CSP, (req, res) => {
        if (!authManager.getSession(parseCookies(req).wt_session)) {
          return res.redirect(302, "/login");
        }
        res.setHeader("Cache-Control", "no-store");
        res.sendFile(path.join(rootDir, "public", "index.html"));
      });

      http.route("GET", "/api/terminal/metrics", async (req, res) => {
        if (!authManager.getSession(parseCookies(req).wt_session)) {
          return res.status(401).json({ error: "unauthorized" });
        }
        res.setHeader("Cache-Control", "no-store");
        res.json(await metrics.getMetrics());
      });

      websocket.route("/ws", services.terminalWebSocket);
    },
  };
}
