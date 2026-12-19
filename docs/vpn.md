# VPN Guide (`/vpn/`)

`ptygate` can run **userspace WireGuard** profiles through
[wireproxy](https://github.com/windtf/wireproxy) and expose each one as a
local HTTP + SOCKS5 proxy. Open **`/vpn`** in the browser (same
`TERMINAL_TOKEN` login as the terminal) to add configs and control them.

Why userspace? wireproxy needs **no root, no `/dev/net/tun`, no
`CAP_NET_ADMIN`, no iptables** — so it works on a normal VPS *and* inside
restricted/unprivileged containers where a kernel WireGuard client cannot
run. Trade-off: it provides a proxy endpoint, not a system-wide tunnel.
Anything that can use an HTTP/SOCKS5 proxy (9router, curl, git, npm, pip)
can go through it.

---

## 1. How it works

On first start `ptygate` downloads a pinned wireproxy release
(`VPN_WIREPROXY_VERSION`, default `1.1.3`) into
`$HOME/.ptygate/vpn/bin/`, verifies its SHA-256 against the release
checksums, and reuses it on later boots (`VPN_SKIP_UPDATE=1`, or point
`VPN_WIREPROXY_BIN` at an existing binary).

Each profile you add:

- stores the raw WireGuard config at `$HOME/.ptygate/vpn/configs/<id>.conf`
  (**mode `0600`**; metadata in `profiles.json` never contains key material),
- gets its own loopback ports (`http://127.0.0.1:<httpPort>` and
  `socks5://127.0.0.1:<socksPort>` — **127.0.0.1 only**, never an open proxy),
- runs as one managed wireproxy child process with a bounded log ring,
  auto-restart on unexpected exit, and graceful stop on shutdown.

Multiple profiles can run at the same time (useful for 9router rotation).

> **Security:** the API never returns `PrivateKey`/`PresharedKey` values.
> Logs and error messages are scrubbed of key material. Treat
> `$HOME/.ptygate/vpn/` like any other secrets directory.

---

## 2. Add a profile

1. Get a WireGuard config from your provider (ProtonVPN, Mullvad,
   self-hosted server, …). It must contain `[Interface]` with
   `PrivateKey` + `Address` and a `[Peer]` with `PublicKey` + `Endpoint`.
   Any `[http]`/`[socks5]` sections in the pasted config are ignored —
   ptygate owns those proxy ports.
2. Open `/vpn`, paste the config, pick options:
   - **Start on boot** — auto-start this profile whenever ptygate starts.
   - **Sync to 9router** — also create/update the 9router proxy pool and
     bind it to the OpenCode provider (see §3).
   - **Start now** — start immediately after adding.
3. Use **Start / Stop / Restart**, **Test exit IP**, **Copy proxy URL**,
   and the per-profile **Logs** view.

Use any proxy manually, for example:

```sh
curl -x http://127.0.0.1:<httpPort> https://api.ipify.org
curl --socks5-hostname 127.0.0.1:<socksPort> https://api.ipify.org
export HTTPS_PROXY=http://127.0.0.1:<httpPort>
```

### API

All behind the usual `wt_session` login cookie:

| Route | Purpose |
|---|---|
| `GET /vpn/api/status` | wireproxy install state + profile counts |
| `POST /vpn/api/install` | (Re)download/verify wireproxy |
| `GET /vpn/api/profiles` | List profiles (secret-free) |
| `POST /vpn/api/profiles` | Create (`name`, `config`, `autoStart?`, `start?`, `sync9router?`, `bindProvider?`, `httpPort?`, `socksPort?`) |
| `PATCH /vpn/api/profiles/:id` | Rename, toggle auto-start, replace `config`, change ports |
| `DELETE /vpn/api/profiles/:id` | Stop + delete profile (and its 9router pool, best effort) |
| `POST /vpn/api/profiles/:id/start` / `stop` / `restart` | Lifecycle |
| `POST /vpn/api/profiles/:id/test` | Probe the exit IP through the proxy |
| `POST /vpn/api/profiles/:id/sync9router` | Push to 9router (`bind`, `providerId`) |
| `GET /vpn/api/profiles/:id/logs` | Recent wireproxy log lines |

---

## 3. 9router integration

With **Sync + bind in 9router** (or `POST …/sync9router`), ptygate calls
9router's internal management API (loopback port published in
`$HOME/.ptygate/ninerouter/port.json`, CLI-token auth from the 9router
identity files — the same mechanism ptygate itself uses):

1. `POST/PUT /api/proxy-pools` — creates/updates pool
   `ptygate-vpn-<profile name>` pointing at
   `http://127.0.0.1:<httpPort>` with **`strictProxy: true`**.
2. `PATCH /api/settings` — sets
   `providerStrategies.<providerId>.proxyPoolId` to that pool
   (default provider: `opencode`, i.e. OpenCode Free models).

`strictProxy: true` means 9router **refuses to fall back** to a direct
connection when the VPN proxy is down — requests fail loudly instead of
leaking your real IP/identity to the upstream provider. Verified
end-to-end: VPN up → `oc/<model>` returns 200 through the tunnel; VPN
killed → 9router returns 502 `Proxy required but failed (strictProxy=true)`.

Notes:

- Sync is best-effort: if 9router is not running yet, the profile is still
  created/started and the UI shows the sync warning. Re-run sync any time.
- Changing a profile's ports re-syncs its pool URL automatically.
- Deleting a profile deletes its pool when 9router allows it (409 while a
  provider connection still references it is ignored).

---

## 4. Configuration

| Variable | Default | Description |
|---|---|---|
| `VPN_WIREPROXY_BIN` | Auto-installed | Existing wireproxy binary to use instead of downloading. |
| `VPN_WIREPROXY_VERSION` | `1.1.3` | Pinned release; verified against `checksums.txt`. |
| `VPN_SKIP_UPDATE` | `0` | Reuse the installed binary without downloading. |

Unsupported platform/arch (no prebuilt wireproxy tarball): set
`VPN_WIREPROXY_BIN` to a binary you built, or the `/vpn` page will report
the install error while the terminal/9router stay up.

---

## 5. VPS deployment

`ptygate` itself is still just `npm start` — there is no extra daemon, no
systemd unit for the VPN, and no root requirement. For a VPS:

```sh
git clone <your-repo-url> && cd ptygate
npm install
cp .env.example .env   # set PORT + TERMINAL_TOKEN (+ COOKIE_SECURE=1 behind HTTPS)
npm start              # wireproxy + 9router auto-install on first boot
```

Then open `https://your-domain/vpn`, add your WireGuard config, tick
**Start on boot** + **Sync to 9router**, and you're done. wireproxy
profiles are started/stopped by ptygate itself, so keeping ptygate under
your existing process manager (systemd/pm2/Docker) is all you need.

---

## 6. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| “wireproxy is not installed yet” | Download/checksum failed at boot | Check logs/network, then **Install / retry** on `/vpn`, or set `VPN_WIREPROXY_BIN` |
| Start fails immediately | Invalid config or ports taken | Open the profile **Logs**; fix the config (`PrivateKey`/`Endpoint`) or pick different ports |
| "Test exit IP" fails but profile is running | Handshake to the WireGuard server failing (expired key, blocked UDP 51820 egress) | Check logs; regenerate the provider config; ensure outbound UDP to the endpoint is allowed |
| 9router sync warning | 9router gateway not up yet | Wait for `/9router/healthz`, then **Sync + bind in 9router** again |
| Provider requests 502 with `strictProxy=true` | VPN profile stopped/crashed | Start the profile; check its logs/auto-start setting |
| Exit IP unchanged | Client not actually using the proxy | Use the shown `http://127.0.0.1:<port>` URL (see §2 examples) |
