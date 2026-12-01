# AGENTS.md

Guide for contributors and coding agents working in the `ptygate` repository (`feature/deepseek-harness` branch).

## 1. Project Overview

`ptygate` is a general-purpose, self-hosted Node.js application that runs anywhere Node.js is supported (local machines, Linux/macOS VPS hosts, Docker containers, PaaS platforms, or behind reverse proxies).

This branch mounts:
- **Web Terminal (`/`, `/ws`)** — `xterm.js` + `node-pty` browser shell (Node `>=20`)
- **MCP Server (`/mcp`)** — Streamable HTTP remote agent control endpoint
- **DeepSeek Harness (`/ai/`)** — Managed `@deepseek-ai/dsh` web app installed into `$HOME/.ptygate/deepseek-harness/` (requires Node.js `>=24.9.0`; degrades `/ai/` to `503` if unavailable so terminal & `/mcp` stay online)

---

## 2. Repository Layout

```
server.js                           Entry point: CLI flags, wiring, HTTP/WS server, shutdown
package.json                        ESM dependencies and npm scripts
.env.example                        Documented environment variable template
README.md                           User-facing overview and quick start
docs/
  terminal.md                       Web terminal usage, auth, and reverse proxy setup
  mcp.md                            MCP server usage, client configs, and tool reference
  deepseek-harness.md               DeepSeek Harness setup, trusted hosts, and security notes
public/
  index.html, terminal.js           Browser terminal UI and WebSocket client
  login.html, login.js              Token login page (supports returnTo redirects)
src/
  config.js                         CLI flags, env vars, .env fallback loader
  auth.js                           Session store, constant-time token verify, IP lockout
  ip_policy.js                      IPv4/IPv6 CIDR matching, TRUST_PROXY, Origin checks
  metrics.js                        Resource metrics (cgroup v2/v1 + host OS fallback)
  pty.js                            node-pty lifecycle and 256 KiB replay ring buffer
  ws.js                             Terminal /ws upgrade guard and heartbeat
  proxy.js                          Shared loopback HTTP/WS reverse proxy and child process helpers
  modules.js                        Express host, helmet baseline, IP allowlist, module registry
  logger.js                         stderr logger with --console buffering
  console.js                        Optional --console local TTY shell bridge
  terminal/module.js                Terminal routes, strict terminal CSP, static assets
  mcp/module.js                     Streamable HTTP /mcp JSON-RPC endpoint
  deepseek-harness/
    installer.js                    Node >=24.9 check, npm latest resolver & local installer
    module.js                       Launch token capture, log redaction, auth gate, /ai proxy
  core.test.js                      Core host, config, auth, and IP policy tests
  mcp/module.test.js                MCP endpoint tests
  deepseek-harness/module.test.js   DeepSeek Harness installer, proxy, and auth gate tests
```

---

## 3. Architecture & Security Rules

- **Mandatory port configuration:** Never hardcode a listening port. `loadConfig()` checks `--port`, `PORT`, `SERVER_PORT`, `PTYGATE_PORT` (and `.env`) and fails fast if missing.
- **Middleware boundaries in `src/modules.js`:**
  - Global `helmet` leaves `contentSecurityPolicy: false` so the `/ai/` UI is not broken. Strict CSP (`script-src 'self'`) is applied on terminal HTML routes in `src/terminal/module.js`.
  - Never mount `express.urlencoded()` or `express.json()` globally on `app`, or it will drain POST bodies intended for `/ai/*`.
- **Auth & cookie isolation:** All `/ai/*` HTTP and `/ai/api/remote.mux` WebSocket upgrades require a valid `wt_session` (`ptygate` login). `src/proxy.js` strips `wt_session` cookies so Harness never sees `ptygate`'s session token, and `captureLaunchUrl` redacts the Harness launch token from logs.
- **Open-redirect safety:** `/login` uses `safeReturnTo()` so `?returnTo=/ai/` works after login without permitting cross-origin redirects.

---

## 4. Development & Verification

```sh
npm install
npm start
npm run dev
npm test
node --check server.js
```

---

## 5. Git Commit Format

Follow Conventional Commits: `<type>(<optional scope>): <summary>` in imperative mood, lowercase, max ~72 chars, no trailing period.
