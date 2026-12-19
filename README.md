# ptygate

A lightweight, token-protected **web terminal**, **MCP server**, and **modular app host** built with Node.js, Express, `ws`, `node-pty`, and `xterm.js`.

Deploy it anywhere Node.js runs — your local machine, a Linux/macOS VPS, Docker, a PaaS, or a managed hosting panel — and optionally put it behind any reverse proxy (Nginx, Caddy, Cloudflare, etc.).

## Features

- **Web Terminal (`/`)** — Browser shell via `xterm.js` + WebSockets with session resume, multi-tab protection, copy/paste controls, and live CPU/memory/disk metrics.
- **MCP Server (`/mcp`)** — Streamable HTTP [Model Context Protocol](https://modelcontextprotocol.io/) endpoint allowing AI agents (Antigravity, Claude Code, Cursor, VS Code, Windsurf, OpenCode, etc.) to run shell commands and manage PTY sessions using `TERMINAL_TOKEN`.
- **Hardened Express Host** — `helmet` security headers, strict Content Security Policy on terminal UI pages, brute-force IP lockout, optional CIDR allowlisting (`IPv4` and `IPv6`), and configurable `TRUST_PROXY` support.
- **Modular Architecture** — Cleanly hosts additional mounted applications under dedicated URL prefixes on the same HTTP/WebSocket port.

---

## Branches

`main` provides the clean base server (Web Terminal + MCP Server). Feature branches mount extra self-hosted apps on the same single port:

| Branch | App(s) Mounted | What It Adds |
|---|---|---|
| [`main`](https://github.com/MohamedAlsayed334/ptygate/tree/main) | Web Terminal (`/`) + MCP (`/mcp`) | Core token-protected browser terminal, live metrics, and remote MCP server. |
| [`feature/cliproxyapi-gateway`](https://github.com/MohamedAlsayed334/ptygate/tree/feature/cliproxyapi-gateway) | + **CLIProxyAPI** (`/cpa/`) | Auto-downloads/updates the latest SHA-256-verified CLIProxyAPI binary, exposes OpenAI/Anthropic/Gemini-compatible `/cpa/v1/*` endpoints, and mounts `/cpa/management.html`. |
| [`feature/9router-gateway`](https://github.com/MohamedAlsayed334/ptygate/tree/feature/9router-gateway) | + **9router** (`/9router/`) | Auto-installs/updates the latest `9router` npm package, configures SQLite + `wreq-js`, exposes `/9router/v1/*` model routes, and proxies the `/9router/dashboard` Next.js UI. |
| [`feature/9router-vpn`](https://github.com/MohamedAlsayed334/ptygate/tree/feature/9router-vpn) | + **9router** (`/9router/`) & **VPN** (`/vpn/`) | Everything in `feature/9router-gateway`, plus userspace WireGuard VPN profiles via a checksum-verified `wireproxy` binary: add WireGuard configs and start/stop/restart/test them at `/vpn`, and sync them into 9router as strict proxy pools bound to a provider (e.g. OpenCode Free) — no root or TUN device required. |
| [`feature/model-gateway-endpoints`](https://github.com/MohamedAlsayed334/ptygate/tree/feature/model-gateway-endpoints) | + **CLIProxyAPI** (`/cpa/`) & **9router** (`/9router/`) | Dual gateway setup running both CLIProxyAPI and 9router side by side on the same `ptygate` port. |
| [`feature/deepseek-harness`](https://github.com/MohamedAlsayed334/ptygate/tree/feature/deepseek-harness) | + **DeepSeek Harness** (`/ai/`) | Auto-installs/updates the latest `@deepseek-ai/dsh` release (requires Node.js `>=24.9`) and gates its UI and WebSockets behind `ptygate`'s login session. |

Switch to or clone a specific branch:

```sh
git clone -b <branch-name> https://github.com/MohamedAlsayed334/ptygate.git
# or inside an existing clone:
git checkout <branch-name>
```

---

## Quick Start

### Prerequisites

- **Node.js `>= 20`**
- Build tools for native `node-pty` compilation (`python3`, `make`, `gcc`/`g++` on Linux, or Xcode Command Line Tools on macOS)

### Install & Run

```sh
git clone <your-repo-url>
cd ptygate
npm install
cp .env.example .env
```

Edit `.env` and set at least `PORT` and `TERMINAL_TOKEN`:

```dotenv
PORT=3000
TERMINAL_TOKEN=replace-this-with-a-strong-random-secret
```

Start the server:

```sh
npm start
```

Open `http://localhost:3000` (or your server URL), sign in with `TERMINAL_TOKEN`, and you're in.

> `ptygate` gives shell access as the OS user running the Node.js process. It does not require root and does not bypass OS permissions.

---

## Configuration

Settings can be passed as CLI flags, environment variables, or in `.env` (process environment variables and CLI flags override `.env`).

### Mandatory

| Variable | Description |
|---|---|
| `PORT` (or `SERVER_PORT`, `PTYGATE_PORT`, `--port`) | **Required.** Listening port (`1–65535`). The server **exits immediately with an error** if none of these is set. |

### Authentication

| Variable | Default | Description |
|---|---|---|
| `TERMINAL_TOKEN` (or `--token`) | Random per run | Login secret for `/` and Bearer token for `/mcp`. Must be **at least 16 characters** if set (server exits if shorter). If unset, a random token is generated on every start and printed in the logs. |

### Optional

| Variable | Default | Description |
|---|---|---|
| `HOST` / `PTYGATE_HOST` | `0.0.0.0` | Interface to bind (`127.0.0.1` for proxy-only access, `0.0.0.0` for public/Docker). |
| `COOKIE_SECURE` | `0` | Set to `1` when served over HTTPS (marks cookies `Secure` and enables HSTS). |
| `TRUST_PROXY` | `0` | Set when behind a reverse proxy (`1`, `loopback`, or proxy IP/CIDR) so lockouts and allowlists see real client IPs. |
| `ALLOW_PRIVATE_ONLY` | `0` | Set to `1` to restrict **all** routes to private IPs or `ALLOWED_IPS`. |
| `ALLOWED_IPS` | Empty | Comma-separated IPv4/IPv6 addresses or CIDRs when `ALLOW_PRIVATE_ONLY=1`. |
| `SHELL_BIN` | `$SHELL` or `/bin/bash` | Shell executable for terminal and MCP sessions. |
| `RESUME_GRACE_MS` | `300000` | Milliseconds a disconnected browser PTY stays alive before cleanup. |

See [`.env.example`](.env.example) for a complete, ready-to-copy template.

---

## Reverse Proxy & HTTPS

When exposing `ptygate` behind Nginx, Caddy, Traefik, or Cloudflare:

1. Forward both HTTP requests and WebSocket upgrade headers (`Upgrade`, `Connection`).
2. Set `COOKIE_SECURE=1` in `ptygate` if external users connect over `https://`.
3. Set `TRUST_PROXY=1` (or `TRUST_PROXY=loopback` if the proxy runs on the same host) so failed login lockouts apply per client IP instead of locking out the proxy.

Ready-to-use Nginx and Caddy configs are included in [`docs/terminal.md`](docs/terminal.md).

---

## Endpoints

| Path | Auth | Purpose |
|---|---|---|
| `GET /` | Session cookie | Web terminal UI |
| `GET /login`, `POST /login` | None | Token login form |
| `POST /logout` | Session cookie | Ends session and terminates its browser PTY |
| `WS /ws` | Session cookie + `ptygate.v1` | Terminal WebSocket stream |
| `GET /api/terminal/metrics` | Session cookie | Live CPU, memory, and disk usage JSON |
| `POST /mcp`, `DELETE /mcp` | Bearer `TERMINAL_TOKEN` or session cookie | Streamable HTTP MCP endpoint |
| `GET /mcp/healthz` | None | MCP module health status |
| `GET /healthz` | None | Host availability check (`ok`) |

---

## npm Scripts

- `npm start` — Run the server (`node server.js`).
- `npm run dev` — Run with file watching (`node --watch server.js`).
- `npm test` — Run unit tests (`node --test`).

---

## Documentation

- [**Web Terminal & Deployment Guide (`docs/terminal.md`)**](docs/terminal.md) — Authentication, reverse proxy examples (Nginx/Caddy), IP allowlisting, metrics, and WebSocket protocol.
- [**MCP Server User & Client Setup Guide (`docs/mcp.md`)**](docs/mcp.md) — How to configure AI clients (Antigravity, Claude Code, Cursor, VS Code, Windsurf, OpenCode, `mcp-remote`) and full MCP tool reference.
