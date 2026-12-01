# ptygate

A lightweight, token-protected **web terminal**, **MCP server**, and **CLIProxyAPI model gateway** built with Node.js, Express, `ws`, `node-pty`, and `xterm.js`.

Deploy it anywhere Node.js `>=20` runs (local machine, VPS, Docker, PaaS, or managed hosting panel), behind any reverse proxy (Nginx, Caddy, Cloudflare, etc.), exposing every app on a **single port**.

## What This Branch Includes

- **Web Terminal (`/`)** — Browser shell via `xterm.js` + WebSockets with session resume, multi-tab protection, clipboard helpers, and live resource metrics.
- **MCP Server (`/mcp`)** — Streamable HTTP [Model Context Protocol](https://modelcontextprotocol.io/) endpoint so AI agents can run commands and manage PTY sessions using `TERMINAL_TOKEN`.
- **CLIProxyAPI Gateway (`/cpa/`)** — Automatically downloads/updates the latest SHA-256-verified [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) release into `$HOME/.ptygate/cliproxyapi/`, runs it on loopback, and proxies `/cpa/*` (HTTP + WebSockets + `/cpa/management.html`).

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

On startup, `ptygate` downloads the latest CLIProxyAPI binary (unless already up to date), generates a **CLIProxyAPI API token** and **Management key** in `$HOME/.ptygate/cliproxyapi/secrets.json` (`0600`), and prints the URLs and keys in the server log.

If CLIProxyAPI fails to download or start, the web terminal and `/mcp` remain online and `/cpa/*` responds with `503` and the error reason.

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
| `ALLOW_PRIVATE_ONLY` | `0` | Set to `1` to restrict **all** routes (including `/cpa/*` and `/mcp`) to private IPs / `ALLOWED_IPS`. |
| `ALLOWED_IPS` | Empty | Comma-separated IPv4/IPv6 addresses or CIDRs when `ALLOW_PRIVATE_ONLY=1`. |
| `CLIPROXYAPI_VERSION` | `latest` | Always installs latest GitHub release; set a tag (e.g. `v8.0.80`) to pin. |
| `CLIPROXYAPI_SKIP_UPDATE` | `0` | Set to `1` to skip GitHub update checks and reuse the installed binary. |
| `CLIPROXYAPI_API_KEY` | Auto-generated | Custom Bearer token for `/cpa/v1/...`. |
| `CLIPROXYAPI_MANAGEMENT_KEY` | Auto-generated | Custom management key for `/cpa/management.html`. |
| `CLIPROXYAPI_PORT` | Free port | Fixed loopback port for the CLIProxyAPI child process. |
| `CLIPROXYAPI_PUBLIC_URL` | Derived | Optional public origin printed in startup log hints. |
| `GITHUB_TOKEN` | Unset | Optional token to avoid GitHub REST API rate limits. |

See [`.env.example`](.env.example) for full descriptions.

---

## Endpoints

| Path | Auth | Purpose |
|---|---|---|
| `GET /`, `/login`, `POST /logout`, `WS /ws` | `TERMINAL_TOKEN` session | Web terminal |
| `POST /mcp`, `GET /mcp/healthz` | `Bearer <TERMINAL_TOKEN>` | MCP server |
| `/cpa/v1/*` | `Bearer <CLIPROXYAPI_API_KEY>` | OpenAI/Anthropic/Gemini-compatible AI endpoints |
| `/cpa/management.html`, `/cpa/v8/management/*` | CLIProxyAPI management key | Web panel & management API |
| `GET /cpa/healthz`, `GET /healthz` | None | Health checks |

---

## Documentation

- [**Web Terminal & Reverse Proxy Guide (`docs/terminal.md`)**](docs/terminal.md)
- [**MCP Server User & Client Setup Guide (`docs/mcp.md`)**](docs/mcp.md)
- [**CLIProxyAPI Gateway & Client Setup (`docs/cliproxyapi.md`)**](docs/cliproxyapi.md)
