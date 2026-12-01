import http from "node:http";
import net from "node:net";
import { once } from "node:events";

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** Allocate a free ephemeral port on 127.0.0.1. */
export async function freeLoopbackPort() {
  const probe = net.createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close((err) => (err ? reject(err) : resolve())));
  return port;
}

/** Terminate a managed child process cleanly (SIGTERM, then SIGKILL after graceMs). */
export async function stopChildProcess(child, graceMs = 5000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit").catch(() => {});
  const grace = new Promise((resolve) => setTimeout(resolve, graceMs));
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  await Promise.race([exited, grace]);
  if (child.exitCode === null && child.signalCode === null) {
    const killed = once(child, "exit").catch(() => {});
    try {
      child.kill("SIGKILL");
    } catch {
      return;
    }
    await killed;
  }
}

/** Forward child stdout/stderr line-by-line with redaction and bounded buffering. */
export function forwardChildLogs(child, label, { redact = (s) => s, log } = {}) {
  const forward = (stream) => {
    if (!stream) return;
    let pending = "";
    stream.on("data", (chunk) => {
      pending += chunk.toString();
      let idx;
      while ((idx = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, idx);
        pending = pending.slice(idx + 1);
        log?.(`[${label}] ${redact(line)}`);
      }
      if (pending.length > 8192) {
        log?.(`[${label}] ${redact(pending)}`);
        pending = "";
      }
    });
    stream.on("end", () => {
      if (pending) log?.(`[${label}] ${redact(pending)}`);
      pending = "";
    });
  };
  forward(child.stdout);
  forward(child.stderr);
}

/**
 * Copy request headers for loopback proxying while removing hop-by-hop headers,
 * ptygate's own wt_session cookie, and any caller-specified internal headers.
 */
export function sanitizeForwardHeaders(req, options = {}) {
  const {
    stripHeaders = [],
    stripPrefixes = [],
    forceIdentityEncoding = false,
  } = options;
  const stripSet = new Set(stripHeaders.map((h) => h.toLowerCase()));
  const prefixList = stripPrefixes.map((p) => p.toLowerCase());
  const headers = {};

  for (const [key, value] of Object.entries(req.headers || {})) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    if (stripSet.has(lower) || prefixList.some((p) => lower.startsWith(p))) continue;

    if (lower === "cookie") {
      const cookies = String(value)
        .split(";")
        .map((part) => part.trim())
        .filter((part) => part && !/^wt_session=/i.test(part));
      if (cookies.length) headers.cookie = cookies.join("; ");
      continue;
    }

    headers[key] = value;
  }

  if (forceIdentityEncoding) {
    headers["accept-encoding"] = "identity";
  }
  return headers;
}

/**
 * Rewrite upstream Location redirects and Set-Cookie paths under the mounted prefix.
 */
export function rewriteUpstreamResponseHeaders(headers, { prefix, secure = false }) {
  const out = { ...headers };
  delete out.connection;
  delete out["keep-alive"];
  delete out["transfer-encoding"];
  delete out.upgrade;

  const escaped = prefix.slice(1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (typeof out.location === "string") {
    const locPattern = new RegExp(`^\\/(?!${escaped}(?:\\/|$))`, "i");
    out.location = out.location.replace(locPattern, `${prefix}/`);
  }

  const cookies = out["set-cookie"];
  if (cookies) {
    const pathPattern = new RegExp(`;\\s*Path=\\/(?!${escaped}(?:\\/|$))`, "i");
    out["set-cookie"] = (Array.isArray(cookies) ? cookies : [cookies]).map((cookie) => {
      let value = cookie.replace(pathPattern, `; Path=${prefix}/`);
      if (secure && !/(?:^|;)\s*Secure(?:;|$)/i.test(value)) value += "; Secure";
      return value;
    });
  }

  return out;
}

/**
 * Create a reverse HTTP proxy mounted under `prefix` forwarding to `origin`.
 */
export function createHttpProxy({
  origin,
  prefix,
  secure = false,
  stripHeaders = [],
  stripPrefixes = [],
  forceIdentityEncoding = false,
  shouldTransform = null,
  transformBody = null,
  maxTransformBytes = 16 * 1024 * 1024,
  unavailableMessage = "Service unavailable\n",
  resolveTarget = null,
}) {
  return (req, res) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || "/", "http://localhost");
    } catch {
      res.writeHead(400, { "content-type": "text/plain" }).end("Bad Request\n");
      return;
    }

    if (parsedUrl.pathname === prefix) {
      res.writeHead(308, { location: `${prefix}/${parsedUrl.search}` }).end();
      return;
    }

    const defaultTarget = `${parsedUrl.pathname.slice(prefix.length) || "/"}${parsedUrl.search}`;
    const target = resolveTarget ? resolveTarget(req, parsedUrl, defaultTarget) : defaultTarget;
    if (!target) return;

    const needsTransform = typeof shouldTransform === "function" && typeof transformBody === "function";
    const wantsBuffer = needsTransform ? shouldTransform(parsedUrl, req) : false;
    const headers = sanitizeForwardHeaders(req, {
      stripHeaders,
      stripPrefixes,
      forceIdentityEncoding: forceIdentityEncoding || wantsBuffer,
    });

    const client = http.request(
      `${origin}${target}`,
      { method: req.method, headers },
      (upstream) => {
        const responseHeaders = rewriteUpstreamResponseHeaders(upstream.headers, { prefix, secure });
        const applyBodyTransform =
          typeof shouldTransform === "function" &&
          typeof transformBody === "function" &&
          shouldTransform(parsedUrl, req, upstream, responseHeaders);

        if (!applyBodyTransform || (upstream.statusCode ?? 500) >= 400) {
          res.writeHead(upstream.statusCode || 502, responseHeaders);
          upstream.pipe(res);
          return;
        }

        const declared = Number(responseHeaders["content-length"]);
        if (Number.isSafeInteger(declared) && declared > maxTransformBytes) {
          res.writeHead(upstream.statusCode || 502, responseHeaders);
          upstream.pipe(res);
          return;
        }

        const chunks = [];
        let size = 0;
        let overflowed = false;

        upstream.on("data", (chunk) => {
          size += chunk.length;
          if (size > maxTransformBytes) {
            if (!overflowed) {
              overflowed = true;
              res.writeHead(upstream.statusCode || 502, responseHeaders);
              for (const prior of chunks) res.write(prior);
              chunks.length = 0;
            }
            res.write(chunk);
          } else {
            chunks.push(chunk);
          }
        });

        upstream.on("error", () => {
          if (!res.headersSent) res.writeHead(502);
          res.end();
        });

        upstream.on("end", () => {
          if (overflowed) {
            res.end();
            return;
          }
          const raw = Buffer.concat(chunks);
          const transformed = transformBody(raw, prefix);
          const body = Buffer.isBuffer(transformed) ? transformed : Buffer.from(transformed, "utf8");
          delete responseHeaders["content-encoding"];
          responseHeaders["content-length"] = String(body.length);
          res.writeHead(upstream.statusCode || 200, responseHeaders);
          res.end(body);
        });
      },
    );

    client.on("error", () => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end(unavailableMessage);
    });

    // Abort upstream request if client cancels early (prevents leaked SSE/streaming connections).
    res.on("close", () => {
      if (!res.writableEnded) client.destroy();
    });

    req.pipe(client);
  };
}

/**
 * Create a WebSocket upgrade tunnel handler for a prefix-mounted loopback child app.
 */
export function createWsUpgradeProxy({
  prefix,
  getPort,
  matchPath = (pathname) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  stripHeaders = [],
  stripPrefixes = [],
  authorize = null,
}) {
  const stripSet = new Set(["host", "connection", "upgrade", "sec-websocket-accept", ...stripHeaders.map((h) => h.toLowerCase())]);
  const prefixList = stripPrefixes.map((p) => p.toLowerCase());

  return (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);
    } catch {
      return false;
    }

    if (!matchPath(url.pathname)) return false;

    if (authorize && !authorize(req, socket, url)) {
      return true;
    }

    const port = getPort();
    if (!port) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return true;
    }

    const target = `${url.pathname.slice(prefix.length) || "/"}${url.search}`.replace(/[\r\n]/g, "");
    const upstream = net.connect(port, "127.0.0.1", () => {
      const safeHost = String(req.headers.host || "127.0.0.1").replace(/[\r\n]/g, "");
      const lines = [
        `GET ${target} HTTP/1.1`,
        `Host: ${safeHost}`,
        "Connection: Upgrade",
        "Upgrade: websocket",
      ];

      for (const [key, value] of Object.entries(req.headers || {})) {
        if (value === undefined) continue;
        const lower = key.toLowerCase();
        if (stripSet.has(lower) || prefixList.some((p) => lower.startsWith(p))) continue;
        if (lower === "cookie") {
          const cookies = String(value)
            .split(";")
            .map((part) => part.trim())
            .filter((part) => part && !/^wt_session=/i.test(part));
          if (cookies.length) lines.push(`Cookie: ${cookies.join("; ").replace(/[\r\n]/g, "")}`);
          continue;
        }
        const sanitized = (Array.isArray(value) ? value.join(", ") : String(value)).replace(/[\r\n]/g, "");
        lines.push(`${key}: ${sanitized}`);
      }

      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head?.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });

    upstream.on("error", () => {
      if (!socket.destroyed) {
        socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      }
    });
    socket.on("error", () => upstream.destroy());
    socket.once("close", () => upstream.destroy());
    upstream.once("close", () => socket.destroy());
    return true;
  };
}
