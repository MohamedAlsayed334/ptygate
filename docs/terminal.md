# Web Terminal & Deployment Guide

This document covers how the `ptygate` browser terminal works, how to deploy it safely behind a reverse proxy, and how IP policies and authentication behave.

---

## 1. Authentication & Sessions

- Sign in at `/login` using `TERMINAL_TOKEN`.
- On success, `ptygate` sets an `HttpOnly`, `SameSite=Strict` cookie (`wt_session`, 12-hour idle TTL).
- If `COOKIE_SECURE=1` is set, the cookie is marked `Secure` (only sent over `https://`).
  - **Rule of thumb:** Set `COOKIE_SECURE=1` when accessing `ptygate` via `https://` (behind Nginx, Caddy, Cloudflare, etc.). Keep `COOKIE_SECURE=0` when visiting via plain `http://`.
- Clicking **Log out** sends `POST /logout`, deletes the server session, clears the cookie, and immediately terminates that session's PTY shell.
- After **10 failed login/MCP token attempts** from the same IP, that IP is locked out for **15 minutes** (`429`).

---

## 2. Reverse Proxy Setup

Always forward WebSocket upgrade headers (`Upgrade` and `Connection`) so `/ws` works.

### Caddy (`Caddyfile`)

```caddyfile
terminal.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

With Caddy on the same machine, set in `.env`:

```dotenv
PORT=3000
HOST=127.0.0.1
COOKIE_SECURE=1
TRUST_PROXY=loopback
```

### Nginx

```nginx
server {
    listen 443 ssl http2;
    server_name terminal.example.com;

    # ssl_certificate ...
    # ssl_certificate_key ...

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;

        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";

        proxy_read_timeout 86400s;
    }
}
```

With Nginx on the same machine, set `HOST=127.0.0.1`, `COOKIE_SECURE=1`, and `TRUST_PROXY=loopback`.

---

## 3. IP Allowlisting (`ALLOW_PRIVATE_ONLY` & `ALLOWED_IPS`)

By default (`ALLOW_PRIVATE_ONLY=0`), any IP can reach `/login` and `/mcp` (authentication is still required everywhere except `/healthz` and `*/healthz`).

To restrict network access at the IP layer:

```dotenv
# Allow only private/loopback/VPN (RFC1918, loopback, CGNAT/Tailscale, IPv6 ULA)
ALLOW_PRIVATE_ONLY=1
```

Or specify explicit IPv4/IPv6 addresses and CIDRs:

```dotenv
ALLOW_PRIVATE_ONLY=1
ALLOWED_IPS=203.0.113.5,10.0.0.0/8,fd00::/8
```

When `ALLOW_PRIVATE_ONLY=1`, **every** HTTP and WebSocket route (including `/healthz` and `/mcp`) enforces the allowlist.

---

## 4. Terminal Behavior & CLI Flags

- **Session resume:** If your browser refreshes or temporarily disconnects, the PTY stays alive for `RESUME_GRACE_MS` (default 5 minutes) with a 256 KiB scrollback replay buffer.
- **Multi-tab handling:** Opening the same session in a second browser tab attaches the new tab and cleanly detaches the previous tab (`4000`) instead of fighting over the socket.
- **Metrics bar:** Reads cgroup v2/v1 CPU and memory limits when running inside a resource-capped container, and falls back to host CPU and memory on regular Linux/macOS machines.
- **CLI options:**
  ```sh
  node server.js --port 3000 --host 0.0.0.0 --token "at-least-16-chars"
  node server.js --help
  ```
  Run `--console` in an interactive local terminal to also bridge local stdin/stdout to a shell alongside the web server.
