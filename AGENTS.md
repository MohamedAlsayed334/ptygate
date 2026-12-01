# AGENTS.md

Guide for contributors and coding agents working in the `ptygate` repository.

## 1. Project Overview

`ptygate` is a general-purpose, self-hosted Node.js application that runs anywhere Node.js `>=20` is supported (local development machines, Linux/macOS VPS hosts, Docker containers, PaaS platforms, or behind reverse proxies such as Nginx, Caddy, or Cloudflare).

It provides:
- A token-protected web terminal (`/` and `/ws`) powered by `express`, `ws`, `node-pty`, and `@xterm/xterm`.
- A Streamable HTTP Model Context Protocol (MCP) server (`/mcp`) protected by `TERMINAL_TOKEN`.
- A modular app host (`src/modules.js`) that mounts self-contained modules with strict route ownership, WebSocket upgrade delegation, health endpoints, and graceful shutdown cleanup.

Do not assume a specific hosting provider, CPU architecture, RAM cap, or single-container layout. Any runtime directories (such as `$HOME/.ptygate/`) are resolved via `config.homeDir`.

---

## 2. Repository Layout

```
server.js                Entry point: CLI parsing, server wiring, signal shutdown
package.json             ESM package definition and dependencies
.env.example             Documented environment variable template
README.md                User-facing overview and quick start
docs/
  terminal.md            Web terminal usage, auth, and reverse proxy setup
  mcp.md                 MCP server usage, client configs, and tool reference
public/
  index.html             Browser terminal shell page
  terminal.js            Terminal WebSocket client, metrics polling, clipboard UX
  login.html             Token login page
  login.js               Progressive login form handler (supports returnTo)
src/
  config.js              CLI flags, environment variables, .env fallback loader
  auth.js                Session store, constant-time token check, IP lockout
  ip_policy.js           IPv4/IPv6 normalization, CIDR matching, TRUST_PROXY & Origin checks
  metrics.js             Resource metrics (cgroup v2/v1 when present, OS fallback)
  pty.js                 node-pty lifecycle, bounded 256 KiB replay ring buffer
  ws.js                  Terminal /ws upgrade guard, heartbeat, message framing
  modules.js             Express host, helmet baseline, IP allowlist, module registration
  logger.js              stderr logger with buffering while --console is active
  console.js             Optional --console local TTY shell bridge
  terminal/module.js     Terminal HTTP/WS routes, strict terminal CSP, static assets
  mcp/module.js          Streamable HTTP /mcp JSON-RPC endpoint and tool handlers
  core.test.js           Core config, IP policy, auth, and module host unit tests
  mcp/module.test.js     MCP endpoint and tool unit tests
```

---

## 3. Architecture & Security Rules

- **Mandatory port configuration:** Never hardcode a listening port. `loadConfig()` checks `--port`, `PORT`, `SERVER_PORT`, `PTYGATE_PORT` (and `.env` fallback) and fails fast if missing. Default bind host is `0.0.0.0`.
- **Middleware boundaries in `src/modules.js`:**
  - Global Express middleware uses `helmet` with `contentSecurityPolicy: false` so proxied sub-apps mounted by feature modules are not broken.
  - Strict CSP (`script-src 'self'`) is applied on `ptygate`'s own HTML routes (`/`, `/login`) in `src/terminal/module.js`. Keep inline `<script>` tags out of `public/*.html`.
  - Never mount `express.urlencoded()` or `express.json()` globally on `app` — global body parsers drain `req` streams and break reverse-proxied routes. Mount body parsers only on the specific routes that need them (`POST /login`, `POST /mcp`).
- **Reverse-proxy awareness:** Never trust `X-Forwarded-For` or `X-Forwarded-Host` unless `TRUST_PROXY` is explicitly configured. Always resolve client IPs via `getClientIp(req, config)` in both HTTP routes and WebSocket upgrades.
- **Auth & secrets:**
  - Never commit `.env` or secrets.
  - Never leak `wt_session` cookies to proxied child apps or over WebSocket `hello` frames.
  - Use constant-time comparison (`tokenMatches`) for tokens.
- **Child processes & resources:** Any feature module that manages a child process must isolate its work under `path.join(config.homeDir, ".ptygate", ...)`, set `0o600` permissions on secret files, strip `wt_session` cookies from proxied traffic, register `/healthz`, and clean up the child on shutdown.

---

## 4. Development & Verification

```sh
npm install          # Install dependencies (builds native node-pty)
npm start            # Start server (requires PORT and optionally TERMINAL_TOKEN)
npm run dev          # Watch mode for local development
npm test             # Run Node built-in test runner (node --test)
node --check server.js
```

Always run `npm test` and syntax checks (`node --check`) after editing JavaScript files.

---

## 5. Git Commit Format

Follow Conventional Commits: `<type>(<optional scope>): <summary>`

- Types: `feat`, `fix`, `refactor`, `docs`, `test`, `chore`, `perf`, `style`, `build`, `ci`, `revert`
- Imperative mood, lowercase summary, max ~72 characters, no trailing period.
- One logical change per commit; never commit secrets or unrelated files.
