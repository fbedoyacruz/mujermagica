const defaultPool = require("../db");
const { createAuthService } = require("./service");
const { createAuthRouter, createAuthMiddleware } = require("./controller");
const { runMigrations } = require("./migrate");

const ONE_HOUR = 60 * 60 * 1000;

function mountAuth(app, { pool = defaultPool, clock, sessionTtlMs } = {}) {
  const service = createAuthService({ pool, clock, sessionTtlMs });
  const middleware = createAuthMiddleware(service);
  app.use("/api/auth", createAuthRouter(service, middleware));

  let timer = null;
  const runCleanup = () => service.pruneExpiredSessions().catch(err => console.error("Limpieza de sesiones falló:", err));

  return {
    service,
    requireAuth: middleware.requireAuth,
    requireAuthPassive: middleware.requireAuthPassive,
    requireAdmin: middleware.requireAdmin,
    migrate: () => runMigrations(pool),
    startCleanupScheduler() {
      runCleanup();
      timer = setInterval(runCleanup, ONE_HOUR);
      timer.unref();
    },
    stopCleanupScheduler() {
      if (timer) clearInterval(timer);
    }
  };
}

module.exports = { mountAuth };
