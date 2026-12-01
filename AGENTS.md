# AGENTS.md

Guide for contributors and coding agents working in the `ptygate` repository (`feature/model-gateway-endpoints` branch).

## 1. Project Overview

`ptygate` is a general-purpose, self-hosted Node.js application that runs anywhere Node.js `>=20` is supported (local machines, Linux/macOS VPS hosts, Docker containers, PaaS platforms, or behind reverse proxies).

This branch mounts:
- **Web Terminal (`/`, `/ws`)** — `xterm.js` + `node-pty` browser shell
- **MCP Server (`/mcp`)** — Streamable HTTP remote agent control endpoint
- **CLIProxyAPI Gateway (`/cpa/`)** — Managed `cli-proxy-api` binary (latest SHA-256 verified GitHub release)
- **9router Gateway (`/9router/`)** — Managed `9router` npm package (latest npm release)

---

## 2. Repository Layout

```
server.js                      Entry point: CLI flags, wiring, HTTP/WS server, shutdown
package.json                   ESM dependencies and npm scripts
.env.example                   Documented environment variable template
README.md                      User-facing overview and quick start
docs/
  terminal.md                  Web terminal usage, auth, and reverse proxy setup
  mcp.md                       MCP server usage, client configs, and tool reference
  cliproxyapi.md               CLIProxyAPI gateway usage, SDKs, OpenCode, and management API
  9router.md                   9router gateway usage, SDKs, OpenCode, and dashboard
public/
  index.html, terminal.js      Browser terminal UI and WebSocket client
  login.html, login.js         Token login page
src/
  config.js                    CLI flags, env vars, .env fallback loader
  auth.js                      Session store, constant-time token verify, IP lockout
  ip_policy.js                 IPv4/IPv6 CIDR matching, TRUST_PROXY, Origin checks
  metrics.js                   Resource metrics (cgroup v2/v1 + host OS fallback)
  pty.js                       node-pty lifecycle and 256 KiB replay ring buffer
  ws.js                        Terminal /ws upgrade guard and heartbeat
  proxy.js                     Shared loopback HTTP/WS reverse proxy and child process helpers
  modules.js                   Express host, helmet baseline, IP allowlist, module registry
  logger.js                    stderr logger with --console buffering
  console.js                   Optional --console local TTY shell bridge
  terminal/module.js           Terminal routes, strict terminal CSP, static assets
  mcp/module.js                Streamable HTTP /mcp JSON-RPC endpoint
  cliproxyapi/                 CLIProxyAPI installer & /cpa proxy module
  ninerouter/                  9router installer, SQLite runtime prep, & /9router proxy module
  core.test.js                 Core host, config, auth, and IP policy tests
  mcp/module.test.js           MCP endpoint tests
  cliproxyapi/module.test.js   CLIProxyAPI tests
  ninerouter/module.test.js    9router tests
```

---

## 3. Architecture & Security Rules

- **Mandatory port configuration:** Never hardcode a listening port. `loadConfig()` checks `--port`, `PORT`, `SERVER_PORT`, `PTYGATE_PORT` (and `.env`) and fails fast if missing.
- **Middleware boundaries in `src/modules.js`:**
  - Global `helmet` leaves `contentSecurityPolicy: false` so `/cpa/management.html` and `/9router/dashboard` are not broken. Strict CSP (`script-src 'self'`) is applied on terminal HTML routes in `src/terminal/module.js`.
  - Never mount `express.urlencoded()` or `express.json()` globally on `app`, or it will drain POST bodies intended for `/cpa/*` or `/9router/*`.
- **Header & cookie isolation:** `src/proxy.js` strips `wt_session` cookies and hop-by-hop headers; `ninerouter` additionally strips `x-9r-*` headers on both HTTP and WebSocket upgrades.
- **Fault isolation:** Each gateway registers routes before starting its child process; if one gateway fails to install or boot, the terminal, `/mcp`, and the other gateway keep running while the failed gateway returns `503`.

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
