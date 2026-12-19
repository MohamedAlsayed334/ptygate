import path from "node:path";
import express from "express";
import helmet from "helmet";

import { parseCookies } from "../auth.js";
import { logger } from "../logger.js";
import { safeReturnTo } from "../terminal/module.js";
import { prepareInstall } from "./installer.js";
import { VpnManager } from "./manager.js";
import { removeProfileFrom9router, syncProfileTo9router } from "./ninerouter.js";
import { ProfileStore } from "./profiles.js";
import { redactWireGuardConfig } from "./config.js";

export const PREFIX = "/vpn";
export { prepareInstall };

const VPN_CSP = helmet.contentSecurityPolicy({
  useDefaults: false,
  directives: {
    "default-src": ["'self'"],
    "script-src": ["'self'"],
    "style-src": ["'self'", "'unsafe-inline'"],
    "img-src": ["'self'", "data:"],
    "connect-src": ["'self'"],
    "font-src": ["'self'", "data:"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
    "frame-ancestors": ["'self'"],
  },
});

function scrub(message) {
  return redactWireGuardConfig(String(message || "error"));
}

function sendError(res, error) {
  const status = Number.isInteger(error?.status) ? error.status : 500;
  if (status >= 500) logger.log(`[vpn] ${scrub(error?.stack || error?.message || error)}`);
  return res.status(status).json({ error: scrub(error?.message || "Internal error") });
}

/**
 * VPN module (`/vpn`): manages userspace WireGuard profiles via wireproxy.
 * Every route requires the ptygate `wt_session` login; PrivateKey material
 * is never returned by the API (profiles expose endpoint/public key only).
 */
export function createVpnModule({
  prepare = (installDir, options) => prepareInstall(installDir, options),
  managerFactory = (deps) => new VpnManager(deps),
  spawnProcess,
  fetchImpl = globalThis.fetch,
  log = (...args) => logger.log(...args),
  env = process.env,
  syncTo9router = syncProfileTo9router,
  removeFrom9router = removeProfileFrom9router,
} = {}) {
  return {
    id: "vpn",
    prefix: PREFIX,
    async setup({ http: routes, health, config, services, rootDir }) {
      const { authManager } = services;
      const vpnDir = path.join(config.homeDir, ".ptygate", "vpn");
      const store = new ProfileStore(vpnDir);
      await store.init().catch((error) => log(`[vpn] profile store unavailable: ${error.message}`));

      let install = null;
      let installError = null;
      const runInstall = async () => {
        install = await prepare(vpnDir, { env, fetchImpl, log, spawnProcess });
        installError = null;
        return install;
      };
      try {
        await runInstall();
      } catch (error) {
        installError = error;
        log(`[vpn] wireproxy unavailable: ${error.message} (VPN page still available)`);
      }

      const manager = managerFactory({
        store,
        binaryPath: install?.binaryPath || env.VPN_WIREPROXY_BIN || null,
        log,
        spawnProcess,
        env,
      });

      health.register(async () => {
        const profiles = await manager.listPublic().catch(() => []);
        return {
          healthy: true,
          wireproxyInstalled: Boolean(manager.binaryPath),
          wireproxyVersion: install?.version || null,
          wireproxyError: installError ? scrub(installError.message) : null,
          runningProfiles: profiles.filter((p) => p.running).length,
          totalProfiles: profiles.length,
        };
      });

      const isAuthed = (req) => Boolean(authManager?.getSession?.(parseCookies(req).wt_session));
      const requireAuth = (req, res, next) => {
        if (!isAuthed(req)) return res.status(401).json({ error: "unauthorized" });
        return next();
      };
      const jsonParser = express.json({ limit: "32kb" });
      const api = `${PREFIX}/api`;
      const wrap = (fn) => async (req, res) => {
        try {
          await fn(req, res);
        } catch (error) {
          sendError(res, error);
        }
      };

      routes.route("GET", PREFIX, VPN_CSP, (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        if (!isAuthed(req)) {
          return res.redirect(302, `/login?returnTo=${encodeURIComponent(safeReturnTo(PREFIX))}`);
        }
        return res.sendFile(path.join(rootDir, "public", "vpn.html"));
      });

      routes.route("GET", `${PREFIX}/assets/vpn.js`, requireAuth, (_req, res) => {
        res.setHeader("Cache-Control", "no-store");
        res.sendFile(path.join(rootDir, "public", "vpn.js"));
      });

      routes.route("GET", `${api}/status`, requireAuth, wrap(async (_req, res) => {
        const profiles = await manager.listPublic();
        res.json({
          wireproxy: {
            installed: Boolean(manager.binaryPath),
            binaryPath: manager.binaryPath || null,
            version: install?.version || null,
            error: installError ? scrub(installError.message) : null,
          },
          profiles: {
            total: profiles.length,
            running: profiles.filter((p) => p.running).length,
          },
        });
      }));

      routes.route("POST", `${api}/install`, requireAuth, jsonParser, wrap(async (_req, res) => {
        try {
          await runInstall();
          manager.binaryPath = install.binaryPath;
        } catch (error) {
          installError = error;
          return res.status(503).json({ error: scrub(error.message) });
        }
        return res.json({ wireproxy: { installed: true, version: install.version, binaryPath: install.binaryPath } });
      }));

      routes.route("GET", `${api}/profiles`, requireAuth, wrap(async (_req, res) => {
        res.json({ profiles: await manager.listPublic() });
      }));

      routes.route("POST", `${api}/profiles`, requireAuth, jsonParser, wrap(async (req, res) => {
        const body = req.body || {};
        const profile = await store.create({
          name: body.name,
          configText: body.config,
          autoStart: body.autoStart === true,
          httpPort: body.httpPort,
          socksPort: body.socksPort,
        });
        const warnings = [];
        let current = await manager.toPublic(profile);

        if (body.sync9router === true) {
          try {
            const synced = await syncTo9router({
              homeDir: config.homeDir,
              env,
              fetchImpl,
              profile,
              providerId: body.providerId || "opencode",
              bind: body.bindProvider !== false,
            });
            const patched = await store.patch(profile.id, {
              proxyPoolId: synced.poolId,
              boundProvider: synced.boundProvider,
            });
            current = await manager.toPublic(patched);
          } catch (error) {
            warnings.push(`9router sync failed: ${scrub(error.message)}`);
          }
        }

        if (body.start !== false) {
          try {
            current = await manager.start(profile.id);
          } catch (error) {
            warnings.push(`Start failed: ${scrub(error.message)}`);
            current = await manager.getPublic(profile.id).catch(() => current);
          }
        }
        return res.status(201).json({ profile: current, ...(warnings.length ? { warnings } : {}) });
      }));

      routes.route("PATCH", `${api}/profiles/:id`, requireAuth, jsonParser, wrap(async (req, res) => {
        const { id } = req.params;
        const body = req.body || {};
        const wasRunning = manager.isRunning(id);
        const before = await store.get(id);
        if (!before) return res.status(404).json({ error: "VPN profile not found." });

        if (body.config !== undefined && String(body.config).trim() !== "") {
          await store.replaceConfig(id, body.config);
        }
        let profile = await store.patch(id, {
          name: body.name,
          autoStart: body.autoStart,
          httpPort: body.httpPort,
          socksPort: body.socksPort,
        });

        const portsChanged = body.httpPort !== undefined || body.socksPort !== undefined;
        if (wasRunning && (body.config || portsChanged)) {
          profile = await store.get(id);
          await manager.restart(id);
        }
        if (portsChanged && profile.proxyPoolId) {
          try {
            const synced = await syncTo9router({
              homeDir: config.homeDir,
              env,
              fetchImpl,
              profile,
              providerId: profile.boundProvider || "opencode",
              bind: Boolean(profile.boundProvider),
            });
            profile = await store.patch(id, { proxyPoolId: synced.poolId, boundProvider: synced.boundProvider });
          } catch {
            /* best effort: pool URL refresh is retried on next explicit sync */
          }
        }
        return res.json({ profile: await manager.getPublic(id) });
      }));

      routes.route("DELETE", `${api}/profiles/:id`, requireAuth, wrap(async (req, res) => {
        const { id } = req.params;
        const profile = await store.get(id);
        if (!profile) return res.status(404).json({ error: "VPN profile not found." });
        await removeFrom9router({ homeDir: config.homeDir, env, fetchImpl, profile }).catch(() => false);
        await manager.remove(id);
        return res.json({ ok: true });
      }));

      for (const action of ["start", "stop", "restart"]) {
        routes.route("POST", `${api}/profiles/:id/${action}`, requireAuth, jsonParser, wrap(async (req, res) => {
          const profile = await manager[action](req.params.id);
          return res.json({ profile });
        }));
      }

      routes.route("POST", `${api}/profiles/:id/test`, requireAuth, jsonParser, wrap(async (req, res) => {
        const result = await manager.test(req.params.id);
        return res.json(result);
      }));

      routes.route("POST", `${api}/profiles/:id/sync9router`, requireAuth, jsonParser, wrap(async (req, res) => {
        const body = req.body || {};
        const profile = await store.get(req.params.id);
        if (!profile) return res.status(404).json({ error: "VPN profile not found." });
        const synced = await syncTo9router({
          homeDir: config.homeDir,
          env,
          fetchImpl,
          profile,
          providerId: body.providerId || profile.boundProvider || "opencode",
          bind: body.bind !== false,
        });
        const patched = await store.patch(profile.id, {
          proxyPoolId: synced.poolId,
          boundProvider: synced.boundProvider,
        });
        return res.json({ profile: await manager.toPublic(patched), poolId: synced.poolId });
      }));

      routes.route("GET", `${api}/profiles/:id/logs`, requireAuth, wrap(async (req, res) => {
        const profile = await store.get(req.params.id);
        if (!profile) return res.status(404).json({ error: "VPN profile not found." });
        return res.json({ logs: manager.logsFor(req.params.id) });
      }));

      // Auto-start enabled profiles without blocking the terminal/MCP boot.
      void manager.startAuto().catch((error) => log(`[vpn] auto-start failed: ${error.message}`));

      return async () => {
        await manager.stopAll();
      };
    },
  };
}
