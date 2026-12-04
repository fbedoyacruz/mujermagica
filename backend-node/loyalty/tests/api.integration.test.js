// Integración contra MySQL real, SIEMPRE en una base temporal (nunca mujermagicabd).
process.env.DB_NAME = "mujermagicabd_loyalty_test";
require("dotenv").config();

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const mysql = require("mysql2/promise");

const TEST_DB = process.env.DB_NAME;
assert.ok(TEST_DB.endsWith("_test"), "La prueba solo puede ejecutarse sobre una base *_test");

const pool = require("../../db");
const fs = require("node:fs");
const path = require("node:path");
const { mountLoyalty } = require("../index");
const { createLoyaltyService } = require("../service");
const { runMigrations } = require("../migrate");

let now = new Date(2026, 5, 1, 12, 0, 0);
let server;
let baseUrl;

async function admin(callback) {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || "localhost", port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER || "root", password: process.env.DB_PASSWORD || ""
  });
  try { return await callback(conn); } finally { await conn.end(); }
}

// No se usa ensureSchema(): su sql/schema.sql trae "USE mujermagicabd" y cambiaría la conexión a la base real.
async function applyBaseSchema() {
  const raw = fs.readFileSync(path.join(__dirname, "..", "..", "sql", "schema.sql"), "utf8");
  const statements = raw.split(";")
    .map(s => s.split("\n").filter(line => !line.trim().startsWith("--")).join("\n").trim())
    .filter(s => s && !/^(USE|CREATE DATABASE)\b/i.test(s));
  for (const statement of statements) await pool.query(statement);
}

async function api(method, path, body, headers = {}) {
  const response = await fetch(`${baseUrl}/api/loyalty${path}`, {
    method, headers: { "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

const accrue = (sourceType, sourceId, extra = {}) => api("POST", "/accruals", { sourceType, sourceId, ...extra });
const count = async (table, where = "1=1") => Number((await pool.query(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`))[0][0].n);

async function seed() {
  await pool.query("INSERT INTO customers (id, nombre) VALUES ('cus_1', 'Ana'), ('cus_2', 'Beatriz'), ('cus_3', 'Carla')");
  const sale = (id, customer, total, method = "Efectivo", fecha = "2026-01-15 10:00:00") =>
    pool.query("INSERT INTO sales (id, fecha, cliente_id, subtotal, iva, total, metodo_pago) VALUES (?, ?, ?, ?, 0, ?, ?)", [id, fecha, customer, total, total, method]);
  await sale("sale_cash", "cus_1", 25500);
  await sale("sale_mixed", "cus_1", 50000, "Tarjeta", "2026-02-10 09:00:00");
  await sale("sale_small", "cus_1", 900);
  await sale("sale_guest", null, 90000);
  await sale("sale_credit", "cus_2", 100000, "Credito", "2026-03-01 09:00:00");
  await sale("sale_rev", "cus_3", 10000);
  await sale("sale_old", "cus_3", 7000, "Efectivo", "2025-03-31 09:00:00");
  await pool.query("INSERT INTO customer_credits (id, sale_id, customer_id, monto, fecha) VALUES ('credit_1', 'sale_credit', 'cus_2', 100000, '2026-03-01 09:00:00')");
  await pool.query("INSERT INTO customer_payments (id, credit_id, monto, fecha, metodo_pago, monto_cobrado) VALUES ('pay_1', 'credit_1', 40000, '2026-03-01 09:05:00', 'Efectivo', NULL), ('pay_2', 'credit_1', 30000, '2026-04-01 09:00:00', 'Tarjeta', 31500)");
}

test.before(async () => {
  await admin(async conn => {
    await conn.query(`DROP DATABASE IF EXISTS \`${TEST_DB}\``);
    await conn.query(`CREATE DATABASE \`${TEST_DB}\` CHARACTER SET utf8mb4`);
  });
  await applyBaseSchema();
  const [[current]] = await pool.query("SELECT DATABASE() AS db");
  assert.equal(current.db, TEST_DB, "la conexión debe apuntar a la base de prueba");
  const applied = await runMigrations(pool);
  assert.deepEqual(applied, ["001_loyalty_core.sql", "002_loyalty_rewards.sql"]);
  assert.deepEqual(await runMigrations(pool), [], "la migración debe ser idempotente");
  await seed();
  const app = express();
  app.use(express.json());
  mountLoyalty(app, { pool, clock: () => now });
  await new Promise(resolve => { server = app.listen(0, resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await pool.end();
  await admin(conn => conn.query(`DROP DATABASE IF EXISTS \`${TEST_DB}\``));
});

test("crea la cuenta de fidelización una sola vez y valida el cliente", async () => {
  const first = await api("POST", "/accounts", { customerId: "cus_1" });
  assert.equal(first.status, 201);
  const second = await api("POST", "/accounts", { customerId: "cus_1" });
  assert.equal(second.status, 200);
  assert.equal(second.body.account.id, first.body.account.id);
  assert.equal((await api("POST", "/accounts", { customerId: "nadie" })).status, 422);
  assert.equal((await api("POST", "/accounts", {})).body.code, "VALIDATION_ERROR");
  assert.equal((await api("GET", "/accounts/cus_x")).status, 404);
  assert.equal(await count("loyalty_accounts", "customer_id = 'cus_1'"), 1);
});

test("acumula 1 punto por cada $1.000 pagados, crea el lote con vigencia de 12 meses y registra el movimiento", async () => {
  const result = await accrue("SALE", "sale_cash");
  assert.equal(result.status, 201);
  assert.equal(result.body.pointsAwarded, 25);
  assert.equal(result.body.lot.pointsRemaining, 25);
  assert.equal(new Date(result.body.lot.expiresAt).getTime(), new Date(2027, 0, 15, 10, 0, 0).getTime());
  assert.equal(result.body.movement.type, "ACCRUAL");
  const balance = await api("GET", "/accounts/cus_1/balance");
  assert.equal(balance.body.availablePoints, 25);
  assert.equal(balance.body.nextExpiration.points, 25);
  const movements = await api("GET", "/accounts/cus_1/movements");
  assert.equal(movements.body.total, 1);
  assert.equal(movements.body.items[0].points, 25);
  assert.equal((await api("GET", "/accounts/cus_1/lots")).body.items.length, 1);
});

test("repetir o ejecutar en paralelo la misma acumulación no duplica puntos", async () => {
  const again = await accrue("SALE", "sale_cash");
  assert.equal(again.status, 200);
  assert.equal(again.body.status, "REPLAYED");
  assert.equal(again.body.availablePoints, 25);
  const parallel = await Promise.all(Array.from({ length: 6 }, () => accrue("SALE", "sale_mixed", { excludedAmount: 20000, excludedReason: "Premio gratuito" })));
  assert.ok(parallel.every(r => r.status === 200 || r.status === 201), JSON.stringify(parallel.map(r => r.body)));
  assert.equal(parallel.filter(r => r.status === 201).length, 1);
  assert.equal(await count("loyalty_movements", "source_id = 'sale_mixed'"), 1);
  assert.equal(await count("loyalty_accounts", "customer_id = 'cus_1'"), 1);
});

test("no genera puntos sobre premios gratuitos ni valores pagados con puntos", async () => {
  const lot = (await api("GET", "/accounts/cus_1/lots")).body.items.find(item => item.sourceId === "sale_mixed");
  assert.equal(lot.pointsEarned, 30);
  assert.equal(lot.excludedAmount, 20000);
  const conflict = await accrue("SALE", "sale_mixed", { excludedAmount: 0 });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, "IDEMPOTENCY_CONFLICT");
  const tooMuch = await accrue("SALE", "sale_rev", { excludedAmount: 10000.01, excludedReason: "x" });
  assert.equal(tooMuch.body.code, "EXCLUDED_AMOUNT_EXCEEDS_PAID");
  assert.equal((await accrue("SALE", "sale_rev", { excludedAmount: 5000 })).body.code, "VALIDATION_ERROR");
});

test("ventas bajo $1.000, sin cliente o inexistentes no acumulan", async () => {
  const small = await accrue("SALE", "sale_small");
  assert.equal(small.body.status, "SKIPPED");
  assert.equal(small.body.reason, "BELOW_MINIMUM");
  assert.equal((await accrue("SALE", "sale_guest")).body.code, "CUSTOMER_REQUIRED");
  assert.equal((await accrue("SALE", "no_existe")).status, 404);
  assert.equal((await accrue("CREDIT_PAYMENT", "no_existe")).status, 404);
  assert.equal(await count("loyalty_point_lots", "source_id IN ('sale_small', 'sale_guest')"), 0);
});

test("la venta a crédito no acumula; cada abono acumula sobre el dinero efectivamente cobrado", async () => {
  const sale = await accrue("SALE", "sale_credit");
  assert.equal(sale.body.status, "SKIPPED");
  assert.equal(sale.body.reason, "CREDIT_SALE_ACCRUES_ON_PAYMENTS");
  assert.equal((await accrue("CREDIT_PAYMENT", "pay_1")).body.pointsAwarded, 40);
  assert.equal((await accrue("CREDIT_PAYMENT", "pay_2")).body.pointsAwarded, 31);
  assert.equal((await accrue("CREDIT_PAYMENT", "pay_2")).body.status, "REPLAYED");
  assert.equal((await api("GET", "/accounts/cus_2/balance")).body.availablePoints, 71);
});

test("revierte una acumulación con un movimiento nuevo, sin editar el original, y es idempotente", async () => {
  await accrue("SALE", "sale_rev");
  assert.equal((await api("POST", "/reversals", { sourceType: "SALE", sourceId: "sale_rev" })).body.code, "VALIDATION_ERROR");
  const reversal = await api("POST", "/reversals", { sourceType: "SALE", sourceId: "sale_rev", reason: "Venta anulada" });
  assert.equal(reversal.status, 201);
  assert.equal(reversal.body.pointsReversed, 10);
  assert.equal(reversal.body.movement.points, -10);
  assert.equal(reversal.body.lot.status, "REVERSED");
  const replay = await api("POST", "/reversals", { sourceType: "SALE", sourceId: "sale_rev", reason: "Venta anulada" });
  assert.equal(replay.body.status, "REPLAYED");
  assert.equal(await count("loyalty_movements", "source_id = 'sale_rev'"), 2);
  assert.equal((await api("GET", "/accounts/cus_3/balance")).body.availablePoints, 0);
  const afterReversal = await accrue("SALE", "sale_rev");
  assert.equal(afterReversal.body.status, "REPLAYED");
  assert.equal(afterReversal.body.availablePoints, 0);
  assert.equal((await api("POST", "/reversals", { sourceType: "SALE", sourceId: "nunca", reason: "x" })).status, 404);
});

test("los movimientos y la auditoría son inmutables en la base de datos", async () => {
  await assert.rejects(pool.query("UPDATE loyalty_movements SET points = 999"), /inmutable/);
  await assert.rejects(pool.query("DELETE FROM loyalty_movements"), /inmutable/);
  await assert.rejects(pool.query("UPDATE loyalty_audit_log SET actor = 'x'"), /inmutable/);
  await assert.rejects(pool.query("DELETE FROM loyalty_audit_log"), /inmutable/);
  await assert.rejects(pool.query("DELETE FROM loyalty_point_lots"), /no admite borrado/);
  await assert.rejects(pool.query("UPDATE loyalty_point_lots SET points_earned = 999"), /Solo points_remaining/);
  await assert.rejects(pool.query("INSERT INTO loyalty_movements (account_id, lot_id, type, points, source_type, source_id, idempotency_key) SELECT account_id, id, 'ACCRUAL', -5, source_type, source_id, 'manual-1' FROM loyalty_point_lots LIMIT 1"), /chk_loyalty_movements_type/);
});

test("registra auditoría con el actor de cada operación", async () => {
  await accrue("SALE", "sale_old");
  const response = await api("POST", "/accruals", { sourceType: "CREDIT_PAYMENT", sourceId: "pay_1" }, { "X-Loyalty-Actor": "caja-1" });
  assert.equal(response.body.status, "REPLAYED");
  const [rows] = await pool.query("SELECT event_type, entity_type, actor FROM loyalty_audit_log WHERE event_type IN ('ACCOUNT_CREATED', 'POINTS_ACCRUED', 'POINTS_REVERSED')");
  const types = new Set(rows.map(row => row.event_type));
  assert.deepEqual([...types].sort(), ["ACCOUNT_CREATED", "POINTS_ACCRUED", "POINTS_REVERSED"]);
  assert.ok(rows.every(row => row.actor === "pos-local"));
});

test("vence los lotes cumplidos una sola vez y excluye vencidos del saldo aun antes del proceso", async () => {
  assert.equal((await api("GET", "/accounts/cus_3/lots")).body.items.find(l => l.sourceId === "sale_old").pointsRemaining, 7);
  // sale_old (2025-03-31) vence el 2026-03-31, antes de la fecha simulada 2026-06-01.
  assert.equal((await api("GET", "/accounts/cus_3/balance")).body.availablePoints, 0);
  const first = await api("POST", "/expirations/process");
  assert.equal(first.body.processedLots, 1);
  assert.equal(first.body.expiredPoints, 7);
  const second = await api("POST", "/expirations/process");
  assert.deepEqual([second.body.processedLots, second.body.expiredPoints], [0, 0]);
  const expiration = (await api("GET", "/accounts/cus_3/movements?type=EXPIRATION")).body;
  assert.equal(expiration.total, 1);
  assert.equal(expiration.items[0].points, -7);

  now = new Date(2028, 0, 1);
  const later = await api("POST", "/expirations/process");
  assert.equal(later.body.processedLots, 4);
  assert.equal((await api("GET", "/accounts/cus_1/balance")).body.availablePoints, 0);
  now = new Date(2026, 5, 1, 12, 0, 0);
});

test("si falla cualquier paso la transacción se revierte completa", async () => {
  await pool.query("INSERT INTO customers (id, nombre) VALUES ('cus_tx', 'Tx')");
  await pool.query("INSERT INTO sales (id, fecha, cliente_id, subtotal, iva, total, metodo_pago) VALUES ('sale_tx', '2026-05-01 10:00:00', 'cus_tx', 5000, 0, 5000, 'Efectivo')");
  const failing = {
    query: (...args) => pool.query(...args),
    getConnection: async () => {
      const conn = await pool.getConnection();
      return new Proxy(conn, {
        get(target, prop) {
          if (prop === "query") return (sql, ...rest) => (/INSERT INTO loyalty_audit_log/.test(sql) && /POINTS_ACCRUED/.test(JSON.stringify(rest)) ? Promise.reject(new Error("fallo simulado")) : target.query(sql, ...rest));
          const value = target[prop];
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
    }
  };
  const service = createLoyaltyService({ pool: failing, clock: () => now });
  await assert.rejects(service.accrue({ sourceType: "SALE", sourceId: "sale_tx" }, { actor: "t" }), /fallo simulado/);
  assert.equal(await count("loyalty_point_lots", "source_id = 'sale_tx'"), 0);
  assert.equal(await count("loyalty_movements", "source_id = 'sale_tx'"), 0);
  assert.equal(await count("loyalty_accounts", "customer_id = 'cus_tx'"), 0);
  assert.equal((await accrue("SALE", "sale_tx")).body.pointsAwarded, 5);
});

test("el guardado por reemplazo (TRUNCATE de customers y sales) no destruye cuentas, lotes ni movimientos", async () => {
  const before = (await api("GET", "/accounts/cus_2/balance")).body.availablePoints;
  const movementsBefore = await count("loyalty_movements");
  const conn = await pool.getConnection();
  try {
    await conn.query("SET FOREIGN_KEY_CHECKS = 0");
    for (const table of ["sale_items", "sales", "customers"]) await conn.query(`TRUNCATE TABLE ${table}`);
    await conn.query("SET FOREIGN_KEY_CHECKS = 1");
  } finally { conn.release(); }
  await pool.query("INSERT INTO customers (id, nombre) VALUES ('cus_2', 'Beatriz')");
  assert.equal((await api("GET", "/accounts/cus_2/balance")).body.availablePoints, before);
  assert.equal(await count("loyalty_movements"), movementsBefore);
});
