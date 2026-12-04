const defaultPool = require("../db");
const { createLoyaltyService } = require("./service");
const { createLoyaltyRouter } = require("./controller");
const { runMigrations } = require("./migrate");

const SIX_HOURS = 6 * 60 * 60 * 1000;

// Punto único de integración con server.js: monta /api/loyalty y expone migración y vencimientos.
function mountLoyalty(app, { pool = defaultPool, clock } = {}) {
  const service = createLoyaltyService({ pool, clock });
  app.use("/api/loyalty", createLoyaltyRouter(service));

  let timer = null;
  const runExpirations = () => service.processExpirations().catch(err => console.error("Vencimiento de puntos falló:", err));

  return {
    service,
    migrate: () => runMigrations(pool),
    startExpirationScheduler() {
      runExpirations();
      timer = setInterval(runExpirations, SIX_HOURS);
      timer.unref();
    },
    stopExpirationScheduler() {
      if (timer) clearInterval(timer);
    }
  };
}

module.exports = { mountLoyalty };
