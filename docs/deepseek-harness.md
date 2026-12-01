# DeepSeek Harness Guide (`/ai/`)

This guide explains how `ptygate` installs, secures, and proxies **DeepSeek Harness** (`@deepseek-ai/dsh`) under `/ai/`.

---

## 1. Requirements & Auto-Install

- **Node.js `>= 24.9.0`** is required by `@deepseek-ai/dsh`.
- On startup, `ptygate` checks npm for the **latest `@deepseek-ai/dsh` version** (unless `DEEPSEEK_HARNESS_SKIP_UPDATE=1` or `DEEPSEEK_HARNESS_VERSION` is pinned) and installs it into `$HOME/.ptygate/deepseek-harness/`.
- If npm is unreachable and an existing install is present, `ptygate` reuses the installed version.
- If installation or startup fails (for example on older Node versions), `ptygate` keeps the web terminal and `/mcp` running while `/ai/` returns `503` with the reason.

---

## 2. Trusted Hosts & Reverse Proxy Setup

DeepSeek Harness validates browser `Host` and `Origin` headers against `--trusted-host`.

- **Behind HTTPS reverse proxy (e.g. `https://ai.example.com`):**
  ```dotenv
  PORT=3000
  HOST=127.0.0.1
  COOKIE_SECURE=1
  TRUST_PROXY=loopback
  DEEPSEEK_HARNESS_TRUSTED_HOSTS=ai.example.com
  ```
- **Direct HTTP on a custom port (e.g. `http://198.51.100.10:3000`):**
  ```dotenv
  PORT=3000
  COOKIE_SECURE=0
  DEEPSEEK_HARNESS_TRUSTED_HOSTS=198.51.100.10:3000
  ```
- **Multiple hostnames:** Separate with commas:
  ```dotenv
  DEEPSEEK_HARNESS_TRUSTED_HOSTS=ai.example.com,localhost:3000
  ```
- **Explicit public URL override:** Set `DEEPSEEK_HARNESS_PUBLIC_URL=https://ai.example.com` if your external URL differs from the first `DEEPSEEK_HARNESS_TRUSTED_HOSTS` entry.

---

## 3. Authentication & Isolation

1. Every HTTP request under `/ai/*` and every WebSocket connection to `/ai/api/remote.mux` requires a valid `ptygate` login session (`wt_session`).
2. Unauthenticated visitors to `/ai/` are redirected to `/login?returnTo=%2Fai%2F` and automatically returned to `/ai/` after signing in.
3. On first visit to `/ai/`, `ptygate` exchanges Harness's internal launch token transparently so you land directly in the authenticated Harness UI.
4. `ptygate` strips `wt_session` cookies before forwarding requests to Harness and redacts the internal Harness launch token from server logs.

> **Security note:** DeepSeek Harness can execute model-generated shell commands, run plugins, and access files and environment variables visible to the OS user running `ptygate`. Only deploy it for trusted users, use a strong `TERMINAL_TOKEN` over HTTPS, and avoid storing unrelated secrets in the same OS account.

---

## 4. Configuring DeepSeek API Key

Either:
- Set `DEEPSEEK_API_KEY` in `.env` / environment variables before starting `ptygate`, **or**
- Configure your key directly inside the `/ai/` web UI under **Settings → Models**.

---

## 5. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Redirected to `/login` when opening `/ai/` | Not signed into `ptygate` yet | Enter `TERMINAL_TOKEN`; you will be sent back to `/ai/` |
| `503` on `/ai/*` | Node `< 24.9.0`, npm install failed, or Harness exited | Check startup logs and `GET /deepseek-harness/healthz` |
| Host / Origin rejected inside `/ai/` | Public hostname missing from `DEEPSEEK_HARNESS_TRUSTED_HOSTS` | Add exact browser hostname (and `:port` if non-standard) |
| WebSockets fail in `/ai/` | Reverse proxy not forwarding `Upgrade`/`Connection` headers | Enable WebSocket proxying (see [`docs/terminal.md`](terminal.md)) |
