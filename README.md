# ptygate

A lightweight, token-protected **web terminal**, **MCP server**, and **9router AI model gateway** built with Node.js, Express, `ws`, `node-pty`, and `xterm.js`.

Deploy it anywhere Node.js `>=20` runs (local machine, VPS, Docker, PaaS, or managed hosting panel), behind any reverse proxy (Nginx, Caddy, Cloudflare, etc.), exposing every app on a **single port**.

## What This Branch Includes

- **Web Terminal (`/`)** — Browser shell via `xterm.js` + WebSockets with session resume, multi-tab protection, clipboard helpers, and live resource metrics.
- **MCP Server (`/mcp`)** — Streamable HTTP [Model Context Protocol](https://modelcontextprotocol.io/) endpoint so AI agents can run commands and manage PTY sessions using `TERMINAL_TOKEN`.
- **9router Gateway (`/9router/`)** — Automatically installs/updates the latest [9router](https://github.com/decolua/9router) package from npm into `$HOME/.ptygate/ninerouter/`, runs it on loopback, and proxies `/9router/*` (API + dashboard + WebSockets).
- **VPN (`/vpn/`)** — Userspace WireGuard profiles via [wireproxy](https://github.com/windtf/wireproxy): paste a WireGuard config, start/stop/restart it from the web UI, and optionally sync it into 9router as a strict proxy pool bound to a provider (e.g. OpenCode Free). No root, no TUN device, works in restricted containers.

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

On first start, `ptygate` installs `9router` from npm (plus `wreq-js` and SQLite WASM runtime), creates a dashboard password and API token in `$HOME/.ptygate/ninerouter/secrets.json` (`0600`), and prints the URLs and credentials in the log.

If 9router fails to install or start, the web terminal and `/mcp` remain online and `/9router/*` responds with `503` and the error reason.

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
| `ALLOW_PRIVATE_ONLY` | `0` | Set to `1` to restrict **all** routes (including `/9router/*` and `/mcp`) to private IPs / `ALLOWED_IPS`. |
| `ALLOWED_IPS` | Empty | Comma-separated IPv4/IPv6 addresses or CIDRs when `ALLOW_PRIVATE_ONLY=1`. |
| `NINEROUTER_VERSION` | `latest` | Always resolves npm `latest` on startup; set a version (e.g. `0.5.123`) to pin. |
| `NINEROUTER_SKIP_UPDATE` | `0` | Set to `1` to skip npm update checks and reuse the installed package. |
| `NINEROUTER_PORT` | Free port | Fixed loopback port for the 9router child process. |
| `NINEROUTER_API_KEY` | Auto-created | Reuse an existing API key already stored in 9router's database. |
| `NINEROUTER_INITIAL_PASSWORD` | Auto-generated | Dashboard password used on first 9router startup. |
| `NINEROUTER_PUBLIC_URL` | Derived | Optional public origin printed in startup log hints. |
| `NINEROUTER_MAX_OLD_SPACE_MB` | `384` (small container) / `512` | Optional V8 heap cap in MB for the 9router child process. |
| `VPN_WIREPROXY_BIN` | Auto-installed | Existing wireproxy binary to use instead of downloading one. |
| `VPN_WIREPROXY_VERSION` | `1.1.3` | Pinned wireproxy release (checksum-verified before install). |
| `VPN_SKIP_UPDATE` | `0` | Set to `1` to reuse the installed wireproxy binary as-is. |

See [`.env.example`](.env.example) for full descriptions.

---

## Endpoints

| Path | Auth | Purpose |
|---|---|---|
| `GET /`, `/login`, `POST /logout`, `WS /ws` | `TERMINAL_TOKEN` session | Web terminal |
| `POST /mcp`, `GET /mcp/healthz` | `Bearer <TERMINAL_TOKEN>` | MCP server |
| `/9router/v1/*` | `Bearer <9router API token>` | OpenAI/Anthropic/Gemini-compatible AI endpoints |
| `/9router/dashboard` | 9router dashboard password | Web management dashboard |
| `/vpn`, `GET /vpn/api/profiles`, `POST /vpn/api/profiles/:id/start|stop|restart|test|sync9router` | `TERMINAL_TOKEN` session | VPN profile management (WireGuard via wireproxy) |
| `GET /vpn/healthz`, `GET /9router/healthz`, `GET /healthz` | None | Health checks |

---

## Documentation

- [**Web Terminal & Reverse Proxy Guide (`docs/terminal.md`)**](docs/terminal.md)
- [**MCP Server User & Client Setup Guide (`docs/mcp.md`)**](docs/mcp.md)
- [**9router Gateway & Client Setup (`docs/9router.md`)**](docs/9router.md)
- [**VPN (`/vpn/`) — WireGuard profiles via wireproxy and 9router sync (`docs/vpn.md`)**](docs/vpn.md)
