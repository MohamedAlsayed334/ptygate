# AGENTS.md

Guide for contributors and coding agents working in the `ptygate` repository (`feature/9router-vpn` branch).

## 1. Project Overview

`ptygate` is a general-purpose, self-hosted Node.js application that runs anywhere Node.js `>=20` is supported (local machines, Linux/macOS VPS hosts, Docker containers, PaaS platforms, or behind reverse proxies).

This branch mounts:
- **Web Terminal (`/`, `/ws`)** — `xterm.js` + `node-pty` browser shell
- **MCP Server (`/mcp`)** — Streamable HTTP remote agent control endpoint
- **9router Gateway (`/9router/`)** — Managed `9router` npm package installed into `$HOME/.ptygate/ninerouter/`, following `latest` by default
- **VPN (`/vpn/`)** — Userspace WireGuard profiles via checksum-verified `wireproxy` binary in `$HOME/.ptygate/vpn/`, with 9router proxy-pool sync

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
  9router.md                   9router gateway usage, SDKs, OpenCode, and dashboard
  vpn.md                       WireGuard/wireproxy profiles, proxy usage, 9router sync, troubleshooting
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
  ninerouter/
    installer.js               npm latest resolver, wreq-js preinstall, SQLite runtime env prep
    module.js                  9router identity, child lifecycle, HTML/CSS/JS prefix rewrite, proxy
  vpn/
    config.js                  WireGuard config parse/validate/redact, runtime config builder
    installer.js               Pinned, checksum-verified wireproxy binary download into ~/.ptygate/vpn/bin
    profiles.js                Profile store: secret-free metadata + 0600 config files
    manager.js                 One wireproxy child process per profile (start/stop/restart/test, log ring)
    ninerouter.js              9router proxy-pool sync + providerStrategies binding (CLI-token client)
    module.js                  /vpn page + authenticated API routes
  core.test.js                 Core host, config, auth, and IP policy tests
  mcp/module.test.js           MCP endpoint tests
  ninerouter/module.test.js    9router installer, SQLite env, proxy, and lifecycle tests
  vpn/module.test.js           VPN config/store/installer/sync tests and fake-wireproxy lifecycle test
```

---

## 3. Architecture & Security Rules

- **Mandatory port configuration:** Never hardcode a listening port. `loadConfig()` checks `--port`, `PORT`, `SERVER_PORT`, `PTYGATE_PORT` (and `.env`) and fails fast if missing.
- **Middleware boundaries in `src/modules.js`:**
  - Global `helmet` leaves `contentSecurityPolicy: false` so `/9router/dashboard` Next.js hydration scripts are not broken. Strict CSP (`script-src 'self'`) is applied on terminal HTML routes in `src/terminal/module.js`.
  - Never mount `express.urlencoded()` or `express.json()` globally on `app`, or it will drain POST bodies intended for `/9router/*`.
- **Header & cookie isolation:** `src/ninerouter/module.js` strips `wt_session`, `x-forwarded-for`, `x-real-ip`, and `x-9r-*` headers on **both** HTTP requests and WebSocket upgrades so external clients cannot spoof internal CLI auth.
- **SQLite runtime fix:** `prepareChildEnv()` invokes 9router's `sqliteRuntime` hook cleanly without leaking `DATA_DIR` into `ptygate`'s own `process.env`.
- **VPN secrets:** WireGuard `PrivateKey`/`PresharedKey` material lives only in `0600` config files under `$HOME/.ptygate/vpn/configs/`; the `/vpn` API returns endpoint/public-key metadata only, and logs/errors are scrubbed via `redactWireGuardConfig()`. wireproxy children are spawned with arg arrays (no shell) and own no TUN/root privileges.
- **VPN ↔ 9router sync:** `src/vpn/ninerouter.js` reaches the managed 9router child on its loopback port (published to `$HOME/.ptygate/ninerouter/port.json` by the 9router module, or `NINEROUTER_PORT`) using the derived `x-9r-cli-token`; sync creates a `strictProxy: true` pool and merges `providerStrategies` without clobbering other providers.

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
