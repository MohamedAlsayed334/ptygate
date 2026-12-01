# 9router Gateway Guide (`/9router/`)

This guide explains how `ptygate` manages [9router](https://github.com/decolua/9router) and how to connect AI clients, SDKs, and the web dashboard under `/9router/`.

`ptygate` runs `9router` on a local loopback port and reverse-proxies `/9router/*` (API + Next.js dashboard + WebSockets) through your **single `ptygate` port**.

---

## 1. How Auto-Install & Updates Work

On every startup:
1. `ptygate` queries npm for the **latest `9router` version** (unless `NINEROUTER_SKIP_UPDATE=1` or `NINEROUTER_VERSION` is pinned).
2. If newer than `$HOME/.ptygate/ninerouter/install.json`, it installs into `$HOME/.ptygate/ninerouter/` (no global npm prefix or root required), preinstalls `wreq-js`, and prepares the SQLite WASM runtime.
3. If npm is temporarily unreachable and an installation already exists, `ptygate` reuses the existing package.
4. Generated credentials are saved in `$HOME/.ptygate/ninerouter/secrets.json` (`0600` permissions) and printed in the startup log.

---

## 2. Credentials You Need

Check your `ptygate` startup log (or `$HOME/.ptygate/ninerouter/secrets.json`):

| Credential | Used for |
|---|---|
| **API token** (`Bearer ...`) | Model requests under `/9router/v1/...` |
| **Dashboard password** | Signing in at `/9router/dashboard` |

> The **9router API token**, **dashboard password**, and **`TERMINAL_TOKEN`** are separate secrets.

---

## 3. Configure Providers & Test

1. Open the dashboard in your browser:
   ```
   https://your-domain.example/9router/dashboard
   ```
   Sign in with the **Dashboard password** from the startup log and add your upstream providers/accounts.

2. Verify the API from a terminal:
   ```sh
   export N9_ORIGIN="https://your-domain.example"
   export N9_API_TOKEN="<9router API token from startup log>"

   # Gateway health
   curl -fsS "$N9_ORIGIN/9router/healthz"

   # List available models
   curl -fsS -H "Authorization: Bearer $N9_API_TOKEN" \
     "$N9_ORIGIN/9router/v1/models"

   # Test chat completion
   curl -fsS -X POST "$N9_ORIGIN/9router/v1/chat/completions" \
     -H "Authorization: Bearer $N9_API_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"model":"<model-id>","messages":[{"role":"user","content":"hello"}]}'
   ```

---

## 4. Connect Clients & SDKs

### Base URL Rules

- **Always include `/9router/v1`** in OpenAI-compatible base URLs:
  ```
  https://your-domain.example/9router/v1
  ```
- If a tool ignores path prefixes when listing models (calling `/v1/models` at the origin), override its discovery endpoint to `/9router/v1/models`.

### Environment Variables

```sh
export OPENAI_BASE_URL="https://your-domain.example/9router/v1"
export OPENAI_API_BASE="https://your-domain.example/9router/v1"
export OPENAI_API_KEY="<9router API token>"
```

### OpenAI SDK (Node.js)

```js
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://your-domain.example/9router/v1",
  apiKey: process.env.N9_API_TOKEN,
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
    base_url="https://your-domain.example/9router/v1",
    api_key=os.environ["N9_API_TOKEN"],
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
    "ninerouter": {
      "name": "9router",
      "env": ["N9_API_TOKEN"],
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://your-domain.example/9router/v1",
        "apiKey": "{env:N9_API_TOKEN}",
        "modelsDiscovery": {
          "enabled": true,
          "endpoint": "/9router/v1/models",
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
export N9_API_TOKEN="<9router API token>"
opencode
```
Inside OpenCode, run `/models-discovery-refresh` and `/models`.

---

## 5. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `404 Not Found` on `/v1/models` | Base URL missing `/9router/v1` | Use `https://your-domain.example/9router/v1` |
| `401 Unauthorized` on `/9router/v1/*` | Used dashboard password or `TERMINAL_TOKEN` | Use the **9router API token** from `secrets.json` / startup log |
| `503` on `/9router/*` | 9router install or startup failed | Check server logs and `GET /9router/healthz`; terminal & `/mcp` stay up |
| `data: []` in `/9router/v1/models` | No upstream providers configured yet | Sign in at `/9router/dashboard` and add providers/keys |
| `ALLOW_PRIVATE_ONLY=1` blocks clients | IP allowlist applies to all routes including `/9router/*` | Add client IP to `ALLOWED_IPS` or disable `ALLOW_PRIVATE_ONLY` |
