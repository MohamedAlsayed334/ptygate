# ptygate

A lightweight, token-protected **web terminal**, **MCP server**, and **DeepSeek Harness host** built with Node.js, Express, `ws`, `node-pty`, and `xterm.js`.

Deploy it anywhere Node.js runs (local machine, VPS, Docker, PaaS, or managed hosting panel), behind any reverse proxy (Nginx, Caddy, Cloudflare, etc.), exposing all services on a **single port**.

## What This Branch Includes

- **Web Terminal (`/`)** — Browser shell via `xterm.js` + WebSockets with session resume, multi-tab protection, clipboard helpers, and live resource metrics.
- **MCP Server (`/mcp`)** — Streamable HTTP [Model Context Protocol](https://modelcontextprotocol.io/) endpoint so AI agents can run commands and manage PTY sessions using `TERMINAL_TOKEN`.
- **DeepSeek Harness (`/ai/`)** — Automatically installs/updates the latest `@deepseek-ai/dsh` release from npm under `$HOME/.ptygate/deepseek-harness/`, runs it on loopback, and gates all HTTP & WebSocket access behind `ptygate`'s `/login`. *(Requires Node.js `>= 24.9.0`; if unavailable, `/ai/` degrades to `503` while the terminal and `/mcp` stay up.)*

---

## Quick Start

```sh
git clone <your-repo-url>
cd ptygate
npm install
cp .env.example .env
```

Edit `.env` and set `PORT`, a strong `TERMINAL_TOKEN`, and `DEEPSEEK_HARNESS_TRUSTED_HOSTS`:

```dotenv
PORT=3000
TERMINAL_TOKEN=replace-this-with-a-strong-random-secret
DEEPSEEK_HARNESS_TRUSTED_HOSTS=ai.example.com
```

Start the server:

```sh
npm start
```

Open `https://ai.example.com/ai/` (or `http://localhost:3000/ai/`), sign in with `TERMINAL_TOKEN`, and you are automatically redirected into DeepSeek Harness.

---

## Configuration Summary

### Mandatory

| Variable | Description |
|---|---|
| `PORT` (`SERVER_PORT`, `PTYGATE_PORT`, `--port`) | **Required.** Listening port (`1–65535`). Server exits if unset. |

### Terminal, MCP & `/ai/` Access

| Variable | Default | Description |
|---|---|---|
| `TERMINAL_TOKEN` | Random per run | Login password for `/`, `/ai/`, and `/mcp` Bearer token (`>=16` chars if set). |
| `DEEPSEEK_HARNESS_TRUSTED_HOSTS` | `127.0.0.1` only | Comma-separated public hostnames allowed by Harness (`example.com` or `host:port`). |

### Optional Server & Harness Settings

| Variable | Default | Description |
|---|---|---|
| `HOST` / `PTYGATE_HOST` | `0.0.0.0` | Interface to bind (`127.0.0.1` for local reverse proxy). |
| `COOKIE_SECURE` | `0` | Set to `1` behind HTTPS (sets `Secure` cookies and enables HSTS). |
| `TRUST_PROXY` | `0` | Set behind a reverse proxy (`1`, `loopback`, or IP/CIDR) for real client IP detection. |
| `ALLOW_PRIVATE_ONLY` | `0` | Set to `1` to restrict **all** routes (including `/ai/*` and `/mcp`) to private IPs / `ALLOWED_IPS`. |
| `ALLOWED_IPS` | Empty | Comma-separated IPv4/IPv6 addresses or CIDRs when `ALLOW_PRIVATE_ONLY=1`. |
| `DEEPSEEK_HARNESS_VERSION` | `latest` | Always resolves npm `latest` on startup; set a version (e.g. `0.2.2-rc.5`) to pin. |
| `DEEPSEEK_HARNESS_SKIP_UPDATE` | `0` | Set to `1` to skip npm update checks and reuse the installed package. |
| `DEEPSEEK_HARNESS_PUBLIC_URL` | Derived | Explicit public origin (e.g. `https://ai.example.com`) advertised to Harness. |
| `DEEPSEEK_HARNESS_PORT` | Free port | Fixed loopback port for the Harness child process. |
| `DEEPSEEK_API_KEY` | Unset | Optional DeepSeek API key passed to Harness (or configure inside `/ai/` Settings). |

See [`.env.example`](.env.example) for full descriptions.

---

## Endpoints

| Path | Auth | Purpose |
|---|---|---|
| `GET /`, `/login`, `POST /logout`, `WS /ws` | `TERMINAL_TOKEN` session | Web terminal |
| `POST /mcp`, `GET /mcp/healthz` | `Bearer <TERMINAL_TOKEN>` | MCP server |
| `/ai/*`, `WS /ai/api/remote.mux` | `TERMINAL_TOKEN` session + Harness session | DeepSeek Harness UI & WebSockets |
| `GET /deepseek-harness/healthz`, `GET /healthz` | None | Health checks |

---

## Documentation

- [**Web Terminal & Reverse Proxy Guide (`docs/terminal.md`)**](docs/terminal.md)
- [**MCP Server User & Client Setup Guide (`docs/mcp.md`)**](docs/mcp.md)
- [**DeepSeek Harness Guide (`docs/deepseek-harness.md`)**](docs/deepseek-harness.md)
