# CLIProxyAPI Gateway Guide (`/cpa/`)

This guide explains how `ptygate` runs [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) and how to connect AI tools, SDKs, and management clients to `/cpa/`.

`ptygate` manages `cli-proxy-api` on a local loopback port and reverse-proxies `/cpa/*` (HTTP + WebSockets) on your **single `ptygate` port** — no extra ports or subdomains required.

---

## 1. How Auto-Install & Updates Work

On every startup:
1. `ptygate` checks GitHub for the **latest CLIProxyAPI release** (unless `CLIPROXYAPI_SKIP_UPDATE=1` or `CLIPROXYAPI_VERSION` is pinned).
2. It selects the matching Linux `amd64`/`arm64` build (`glibc` or `musl`), downloads the archive, **verifies its SHA-256 digest** against `checksums.txt`, and installs to `$HOME/.ptygate/cliproxyapi/cli-proxy-api`.
3. If GitHub is temporarily unreachable and a verified binary is already installed, `ptygate` reuses the existing binary.
4. Generated credentials are saved in `$HOME/.ptygate/cliproxyapi/secrets.json` (`0600` permissions) and printed in the startup log.

---

## 2. Credentials You Need

Check your `ptygate` startup log (or `$HOME/.ptygate/cliproxyapi/secrets.json`):

| Credential | Used for |
|---|---|
| **API token** (`CLIPROXYAPI_API_KEY`) | Model requests under `/cpa/v1/...` (`Authorization: Bearer <API token>`) |
| **Management key** (`CLIPROXYAPI_MANAGEMENT_KEY`) | Web panel at `/cpa/management.html` and `/cpa/v8/management/...` |

> The **API token**, **management key**, and **`TERMINAL_TOKEN`** are three separate secrets. Using the wrong one returns `401 Unauthorized`.

---

## 3. Configure Providers & Test

1. Open the management panel in your browser:
   ```
   https://your-domain.example/cpa/management.html
   ```
   Sign in using the **Management key**. `ptygate` automatically points the panel at `/cpa/` so no manual base-URL setup is needed.
   *(Tip: CLIProxyAPI downloads its panel UI on first open, so allow a few seconds on initial load. You can also use the `ptygate` web terminal to run headless provider OAuth logins.)*

2. Verify the API from a terminal:
   ```sh
   export CPA_ORIGIN="https://your-domain.example"
   export CPA_API_TOKEN="<API token from startup log>"

   # Gateway health
   curl -fsS "$CPA_ORIGIN/cpa/healthz"

   # List available models
   curl -fsS -H "Authorization: Bearer $CPA_API_TOKEN" \
     "$CPA_ORIGIN/cpa/v1/models"

   # Test chat completion
   curl -fsS -X POST "$CPA_ORIGIN/cpa/v1/chat/completions" \
     -H "Authorization: Bearer $CPA_API_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"model":"<model-id>","messages":[{"role":"user","content":"hello"}]}'
   ```

---

## 4. Connect Clients & SDKs

### Base URL Rules

- **Always include `/cpa/v1`** in OpenAI-compatible base URLs:
  ```
  https://your-domain.example/cpa/v1
  ```
- If a tool strips the path from the base URL when discovering models (calling `/v1/models` instead of `/cpa/v1/models`), configure its model-discovery path override to `/cpa/v1/models`.

### Environment Variables

```sh
export OPENAI_BASE_URL="https://your-domain.example/cpa/v1"
export OPENAI_API_BASE="https://your-domain.example/cpa/v1"
export OPENAI_API_KEY="<API token>"
```

### OpenAI SDK (Node.js)

```js
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://your-domain.example/cpa/v1",
  apiKey: process.env.CPA_API_TOKEN,
});

const reply = await client.chat.completions.create({
  model: "<model-id>",
  messages: [{ role: "user", content: "Hello" }],
});
console.log(reply.choices[0].message.content);
```

### OpenAI SDK (Python)

```python
import os
from openai import OpenAI

client = OpenAI(
    base_url="https://your-domain.example/cpa/v1",
    api_key=os.environ["CPA_API_TOKEN"],
)

reply = client.chat.completions.create(
    model="<model-id>",
    messages=[{"role": "user", "content": "Hello"}],
)
print(reply.choices[0].message.content)
```

### OpenCode (`opencode.json`)

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-models-discovery@2.2.0"],
  "providers": {
    "cliproxyapi": {
      "name": "CLIProxyAPI",
      "env": ["CPA_API_TOKEN"],
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://your-domain.example/cpa/v1",
        "apiKey": "{env:CPA_API_TOKEN}",
        "modelsDiscovery": {
          "enabled": true,
          "endpoint": "/cpa/v1/models",
          "smartModelName": true,
          "timeoutMs": 15000
        }
      }
    }
  }
}
```

Then run:
```sh
export CPA_API_TOKEN="<API token>"
opencode
```
Inside OpenCode, run `/models-discovery-refresh` and `/models`.

---

## 5. Management API

```sh
curl -fsS -H "Authorization: Bearer <management key>" \
  "https://your-domain.example/cpa/v8/management/config"
```

---

## 6. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `404 Not Found` on `/v1/models` | Base URL missing `/cpa/v1` | Use `https://your-domain.example/cpa/v1` |
| `401 Unauthorized` on `/cpa/v1/*` | Used management key or `TERMINAL_TOKEN` | Use the **API token** from `secrets.json` / startup log |
| `503` on `/cpa/*` | CLIProxyAPI install or startup failed | Check server logs and `GET /cpa/healthz`; terminal & `/mcp` stay up |
| `data: []` in `/cpa/v1/models` | No upstream providers added yet | Add providers/accounts in `/cpa/management.html` |
| `ALLOW_PRIVATE_ONLY=1` blocks clients | IP allowlist applies to all routes including `/cpa/*` | Add client IP to `ALLOWED_IPS` or disable `ALLOW_PRIVATE_ONLY` |
