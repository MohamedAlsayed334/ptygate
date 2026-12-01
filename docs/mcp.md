# MCP Server Guide (`/mcp`)

`ptygate` includes a built-in **Streamable HTTP [Model Context Protocol (MCP)](https://modelcontextprotocol.io/)** server mounted at `/mcp` on the same port as the web terminal.

It lets any MCP-compatible AI coding assistant or agent inspect your server, run shell commands, and manage interactive terminal sessions remotely — **without needing SSH**.

---

## 1. Before You Connect (2-Minute Setup)

You need two things:

1. **A fixed `TERMINAL_TOKEN`** (at least 16 characters) configured in your server environment or `.env`:
   ```dotenv
   TERMINAL_TOKEN=my-very-strong-random-token-at-least-16-chars
   ```
   > If you leave `TERMINAL_TOKEN` empty, `ptygate` generates a new random token on every restart — which means your MCP clients would stop authenticating after a restart. Always set a fixed `TERMINAL_TOKEN` when using MCP.

2. **Your `ptygate` MCP URL**, depending on how you host it:
   - **Behind HTTPS / custom domain (recommended):** `https://your-domain.example/mcp`
   - **Direct IP & port (no TLS):** `http://203.0.113.10:3000/mcp`
   - **Local machine:** `http://localhost:3000/mcp`

> **Important:** Make sure the URL ends with `/mcp` (no trailing slash needed) and the HTTP header is `Authorization: Bearer <your TERMINAL_TOKEN>`.

---

## 2. Verify It Works (`curl`)

Before configuring your AI client, verify that `/mcp` is reachable and accepts your token.

### Check health (no auth required)

```sh
curl -fsS https://your-domain.example/mcp/healthz
```

Expected response:

```json
{"healthy":true,"sessions":0,"activePtys":0,"app":"mcp"}
```

### List available tools (requires `TERMINAL_TOKEN`)

```sh
curl -fsS -X POST https://your-domain.example/mcp \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_TERMINAL_TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

### Run a test command (`exec`)

```sh
curl -fsS -X POST https://your-domain.example/mcp \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_TERMINAL_TOKEN" \
  -d '{
    "jsonrpc": "2.0",
    "id": 2,
    "method": "tools/call",
    "params": {
      "name": "exec",
      "arguments": { "command": "uname -a && pwd" }
    }
  }'
```

If this succeeds, your MCP endpoint is ready for any AI client below.

---

## 3. Configure Your AI Client

Replace `https://your-domain.example/mcp` with your server URL and `YOUR_TERMINAL_TOKEN` with your `TERMINAL_TOKEN`.

### Antigravity

Edit `~/.gemini/antigravity/mcp_config.json` (or open **MCP Servers → Manage MCP Servers → View raw config** in the UI):

```json
{
  "mcpServers": {
    "ptygate": {
      "serverUrl": "https://your-domain.example/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_TERMINAL_TOKEN"
      }
    }
  }
}
```

### Claude Code

Fastest way via CLI:

```sh
claude mcp add --transport http ptygate https://your-domain.example/mcp \
  --header "Authorization: Bearer YOUR_TERMINAL_TOKEN"
```

Or add `.mcp.json` in your project root:

```json
{
  "mcpServers": {
    "ptygate": {
      "type": "http",
      "url": "https://your-domain.example/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_TERMINAL_TOKEN"
      }
    }
  }
}
```

### Cursor

Add to `~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (per project):

```json
{
  "mcpServers": {
    "ptygate": {
      "url": "https://your-domain.example/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_TERMINAL_TOKEN"
      }
    }
  }
}
```

### VS Code / GitHub Copilot

Add to `.vscode/mcp.json` in your workspace (or user settings):

```json
{
  "servers": {
    "ptygate": {
      "type": "http",
      "url": "https://your-domain.example/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_TERMINAL_TOKEN"
      }
    }
  }
}
```

### Windsurf

Add to `~/.codeium/windsurf/mcp_config.json`:

```json
{
  "mcpServers": {
    "ptygate": {
      "serverUrl": "https://your-domain.example/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_TERMINAL_TOKEN"
      }
    }
  }
}
```

### OpenCode

Add to `opencode.json` (project) or `~/.config/opencode/opencode.json` (global):

```json
{
  "mcp": {
    "ptygate": {
      "type": "remote",
      "url": "https://your-domain.example/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_TERMINAL_TOKEN"
      }
    }
  }
}
```

### Claude Desktop or Other `stdio`-Only Clients

If your MCP client only supports local `stdio` commands (not remote HTTP URLs), bridge it with [`mcp-remote`](https://www.npmjs.com/package/mcp-remote):

```json
{
  "mcpServers": {
    "ptygate": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://your-domain.example/mcp",
        "--header",
        "Authorization: Bearer YOUR_TERMINAL_TOKEN"
      ]
    }
  }
}
```

---

## 4. Available Tools & How to Use Them

`ptygate` exposes **8 tools**. Use `exec` for normal one-off commands, and `pty_*` tools when you need an interactive or stateful session.

### Quick Comparison

| Need | Best tool |
|---|---|
| Run a script, check files, run `git`, `npm`, `curl`, etc. | `exec` |
| Keep working directory / env vars across multiple steps or interact with a REPL/TUI (`python`, `vim`, prompts) | `pty_open` → `pty_write` → `pty_read` → `pty_close` |
| Check OS, architecture, memory, disk, or port | `container_info` |

### Tool Reference

#### `exec`
Run a non-interactive command via `<shell> -lc "<command>"` and wait for completion.

- **Arguments:**
  - `command` *(string, required)*: Shell command to run.
  - `cwd` *(string, optional)*: Working directory (relative paths resolve from `$HOME`; defaults to `$HOME`).
  - `timeoutMs` *(number, optional)*: Timeout in milliseconds (`500`–`120000`, default `30000`).
- **Returns:** `{ exitCode, signal, timedOut, stdout, stderr, truncated }` (output capped at 128 KiB per stream).

#### `pty_open`
Open a new persistent interactive PTY shell session.

- **Arguments:**
  - `cols` *(number, optional)*: Columns (`20`–`500`, default `80`).
  - `rows` *(number, optional)*: Rows (`5`–`200`, default `24`).
- **Returns:** `{ sessionId, pid, cols, rows }`.

#### `pty_write`
Send input (commands, answers, or control keys) to an open MCP PTY session.

- **Arguments:**
  - `sessionId` *(string, required)*: ID from `pty_open`.
  - `data` *(string, required)*: Raw text or control sequences (e.g. `"ls -la\n"`, `"\u0003"` for Ctrl+C).
- **Returns:** `{ ok, sessionId, bytesWritten }`.

#### `pty_read`
Read buffered output (up to the 256 KiB replay ring buffer) from an MCP PTY session.

- **Arguments:**
  - `sessionId` *(string, required)*: ID from `pty_open`.
- **Returns:** `{ sessionId, pid, closed, output }`.

#### `pty_resize`
Resize an open MCP PTY session.

- **Arguments:**
  - `sessionId` *(string, required)*: ID from `pty_open`.
  - `cols` *(number, required)*: New column count (`20`–`500`).
  - `rows` *(number, required)*: New row count (`5`–`200`).

#### `pty_close`
Terminate and remove an MCP PTY session. Always close sessions when finished so you don't hit the global PTY capacity limit (`8` active PTYs).

- **Arguments:**
  - `sessionId` *(string, required)*: ID from `pty_open`.

#### `pty_list`
List currently active PTY sessions created through MCP. (Browser terminal PTYs are isolated and not listed or controllable from MCP.)

#### `container_info`
Return host/container environment details: `homeDir`, `shell`, `port`, `pid`, `nodeVersion`, `platform`, `arch`, `cpus`, `uptimeSec`, `cpuPercent`, `memory`, `memorySource`, and `filesystem`.

---

## 5. Security & Troubleshooting

### Security Best Practices

- **Use HTTPS in production.** Without TLS, `Authorization: Bearer <TERMINAL_TOKEN>` travels in cleartext.
- **Full shell access:** Anyone with `TERMINAL_TOKEN` can run commands as the OS user running `ptygate`. Store it securely and never commit config files containing your token to Git.
- **Keep `TRUST_PROXY` accurate behind proxies:** If you deploy behind Nginx/Caddy/Cloudflare, set `TRUST_PROXY=1` (or `TRUST_PROXY=loopback`). Otherwise all traffic appears from `127.0.0.1`, and 10 failed auth attempts from anywhere would lock out every client for 15 minutes.
- **Optional IP restriction:** Combine `ALLOW_PRIVATE_ONLY=1` and `ALLOWED_IPS=...` (or VPN/Tailscale) if only specific machines should reach `/mcp`.

### Common Errors

| Status / Symptom | Cause | Fix |
|---|---|---|
| `401 Unauthorized` | Missing or wrong `Authorization: Bearer` token, or token changed after restart | Check `TERMINAL_TOKEN` is fixed (`>= 16` chars) and matches `Bearer <token>` |
| `403 Forbidden` (IP allowlist) | `ALLOW_PRIVATE_ONLY=1` blocked your client IP | Add your IP/CIDR to `ALLOWED_IPS`, set `TRUST_PROXY` behind a proxy, or set `ALLOW_PRIVATE_ONLY=0` |
| `403 Forbidden` (Origin mismatch) | Browser request sent a cross-origin `Origin` header | Use an MCP client directly, or verify `Host` / `X-Forwarded-Host` with `TRUST_PROXY` |
| `429 Too Many Failed Attempts` | 10 wrong tokens from the same client IP within 15 minutes | Wait 15 minutes or restart `ptygate`; set `TRUST_PROXY` if behind a proxy |
| `405 Method Not Allowed` on `GET /mcp` | Client tried SSE stream on `GET /mcp` | `ptygate` uses request/response `POST /mcp` (Streamable HTTP); ensure your client uses HTTP/Streamable HTTP transport |
| `PTY capacity limit reached` | 8 concurrent PTYs are open | Close unused sessions with `pty_close` or use `exec` instead of `pty_open` |
