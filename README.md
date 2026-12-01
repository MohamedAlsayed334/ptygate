# ptygate

A lightweight, token-protected **web terminal**, **MCP server**, and **dual AI model gateway host** (**CLIProxyAPI** + **9router**) built with Node.js, Express, `ws`, `node-pty`, and `xterm.js`.

Deploy it anywhere Node.js `>=20` runs (local machine, VPS, Docker, PaaS, or managed hosting panel), behind any reverse proxy (Nginx, Caddy, Cloudflare, etc.), exposing all services on a **single port**.

## What This Branch Includes

- **Web Terminal (`/`)** — Browser shell via `xterm.js` + WebSockets with session resume, multi-tab protection, clipboard helpers, and live resource metrics.
- **MCP Server (`/mcp`)** — Streamable HTTP [Model Context Protocol](https://modelcontextprotocol.io/) endpoint so AI agents can run commands and manage PTY sessions using `TERMINAL_TOKEN`.
- **CLIProxyAPI Gateway (`/cpa/`)** — Automatically installs/updates the latest SHA-256-verified [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) binary under `$HOME/.ptygate/cliproxyapi/` and proxies `/cpa/*`.
- **9router Gateway (`/9router/`)** — Automatically installs/updates the latest [9router](https://github.com/decolua/9router) package from npm under `$HOME/.ptygate/ninerouter/` and proxies `/9router/*`.

If either gateway fails to install or start, the rest of `ptygate` stays up and the failing prefix responds with `503` and the error reason.

---

## Quick Start

```sh
git clone <your-repo-url>
cd ptygate
npm install
cp .env.example .env
```

Edit `.env` and set `PORT` and a strong `TERMINAL_TOKEN`:

```dotenv
PORT=3000
TERMINAL_TOKEN=replace-this-with-a-strong-random-secret
```

Start the server:

```sh
npm start
```

Startup prints the separate API base URLs, API tokens, and management credentials for both `/cpa/` and `/9router/` (also persisted under `$HOME/.ptygate/<app>/secrets.json` with `0600` permissions).

---

## Configuration Summary

### Mandatory

| Variable | Description |
|---|---|
| `PORT` (`SERVER_PORT`, `PTYGATE_PORT`, `--port`) | **Required.** Listening port (`1–65535`). Server exits if unset. |

### Terminal & MCP Auth

| Variable | Default | Description |
|---|---|---|
| `TERMINAL_TOKEN` | Random per run | Login password and `/mcp` Bearer token (`>=16` chars if set). |

### Optional Server & Gateway Settings

| Variable | Default | Description |
|---|---|---|
| `HOST` / `PTYGATE_HOST` | `0.0.0.0` | Interface to bind (`127.0.0.1` for local reverse proxy). |
| `COOKIE_SECURE` | `0` | Set to `1` behind HTTPS (sets `Secure` cookies and enables HSTS). |
| `TRUST_PROXY` | `0` | Set behind a reverse proxy (`1`, `loopback`, or IP/CIDR) for real client IP detection. |
| `ALLOW_PRIVATE_ONLY` | `0` | Set to `1` to restrict **all** routes to private IPs / `ALLOWED_IPS`. |
| `ALLOWED_IPS` | Empty | Comma-separated IPv4/IPv6 addresses or CIDRs when `ALLOW_PRIVATE_ONLY=1`. |
| `CLIPROXYAPI_VERSION` / `_SKIP_UPDATE` | `latest` / `0` | Auto-updates CLIProxyAPI to latest GitHub release unless pinned or skipped. |
| `CLIPROXYAPI_API_KEY` / `_MANAGEMENT_KEY` | Auto-generated | Custom API token and management key for `/cpa/`. |
| `CLIPROXYAPI_PORT` / `_PUBLIC_URL` | Free port / derived | Loopback port override and log hint origin. |
| `GITHUB_TOKEN` | Unset | Optional token to avoid GitHub API rate limits on CLIProxyAPI checks. |
| `NINEROUTER_VERSION` / `_SKIP_UPDATE` | `latest` / `0` | Auto-updates 9router to npm `latest` unless pinned or skipped. |
| `NINEROUTER_API_KEY` / `_INITIAL_PASSWORD` | Auto-created | Existing 9router DB key and initial dashboard password. |
| `NINEROUTER_PORT` / `_PUBLIC_URL` / `_MAX_OLD_SPACE_MB` | Free port / derived / auto | Loopback port, log hint origin, and child V8 heap limit. |

See [`.env.example`](.env.example) for full descriptions.

---

## Endpoints

| Path | Auth | Purpose |
|---|---|---|
| `GET /`, `/login`, `POST /logout`, `WS /ws` | `TERMINAL_TOKEN` session | Web terminal |
| `POST /mcp`, `GET /mcp/healthz` | `Bearer <TERMINAL_TOKEN>` | MCP server |
| `/cpa/v1/*`, `/cpa/management.html` | CLIProxyAPI token / management key | CLIProxyAPI gateway & panel |
| `/9router/v1/*`, `/9router/dashboard` | 9router API token / dashboard password | 9router gateway & dashboard |
| `GET /healthz`, `/cpa/healthz`, `/9router/healthz` | None | Health checks |

---

## Documentation

- [**Web Terminal & Reverse Proxy Guide (`docs/terminal.md`)**](docs/terminal.md)
- [**MCP Server User & Client Setup Guide (`docs/mcp.md`)**](docs/mcp.md)
- [**CLIProxyAPI Gateway Guide (`docs/cliproxyapi.md`)**](docs/cliproxyapi.md)
- [**9router Gateway Guide (`docs/9router.md`)**](docs/9router.md)
