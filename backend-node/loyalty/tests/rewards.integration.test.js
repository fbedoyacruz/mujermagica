// Integración contra MySQL real, SIEMPRE en una base temporal propia (nunca mujermagicabd).
process.env.DB_NAME = "mujermagicabd_loyalty_rewards_test";
require("dotenv").config();

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const mysql = require("mysql2/promise");
const fs = require("node:fs");
const path = require("node:path");

const TEST_DB = process.env.DB_NAME;
assert.ok(TEST_DB.endsWith("_test"), "La prueba solo puede ejecutarse sobre una base *_test");

const pool = require("../../db");
const { mountLoyalty } = require("../index");
const { runMigrations } = require("../migrate");
const { allocateFefo } = require("../rules");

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

async function applyBaseSchema() {
  const raw = fs.readFileSync(path.join(__dirname, "..", "..", "sql", "schema.sql"), "utf8");
  const statements = raw.split(";")
    .map(s => s.split("\n").filter(line => !line.trim().startsWith("--")).join("\n").trim())
    .filter(s => s && !/^(USE|CREATE DATABASE)\b/i.test(s));
  for (const statement of statements) await pool.query(statement);
}

async function api(method, route, body) {
  const response = await fetch(`${baseUrl}/api/loyalty${route}`, {
    method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

const accrue = sourceId => api("POST", "/accruals", { sourceType: "SALE", sourceId });
const balanceOf = async customerId => (await api("GET", `/accounts/${customerId}/balance`)).body.availablePoints;
const redeem = (customerId, rewardId, key) => api("POST", "/redemptions", { customerId, rewardId, idempotencyKey: key });
const scalar = async sql => Object.values((await pool.query(sql))[0][0])[0];

test.before(async () => {
  await admin(async conn => {
    await conn.query(`DROP DATABASE IF EXISTS \`${TEST_DB}\``);
    await conn.query(`CREATE DATABASE \`${TEST_DB}\` CHARACTER SET utf8mb4`);
  });
  await applyBaseSchema();
  const [[current]] = await pool.query("SELECT DATABASE() AS db");
  assert.equal(current.db, TEST_DB);
  await runMigrations(pool);
  await pool.query("INSERT INTO customers (id, nombre) VALUES ('cus_1', 'Ana'), ('cus_2', 'Beatriz')");
  await pool.query("INSERT INTO products (id, nombre, precio_venta_detal, precio_compra, stock_actual, activo) VALUES ('prod_a', 'Shampoo', 30000, 15000, 5, 1), ('prod_b', 'Crema', 50000, 20000, 0, 1)");
  const sale = (id, customer, total, fecha) =>
    pool.query("INSERT INTO sales (id, fecha, cliente_id, subtotal, iva, total, metodo_pago) VALUES (?, ?, ?, ?, 0, ?, 'Efectivo')", [id, fecha, customer, total, total]);
  await sale("sale_old", "cus_1", 30000, "2026-01-10 10:00:00");
  await sale("sale_new", "cus_1", 50000, "2026-03-10 10:00:00");
  await sale("sale_c2", "cus_2", 5000, "2026-05-01 10:00:00");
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

test("allocateFefo consume primero el lote que vence antes y falla si no alcanza", () => {
  const lots = [{ id: "a", pointsRemaining: 10 }, { id: "b", pointsRemaining: 50 }];
  assert.deepEqual(allocateFefo(lots, 15).map(x => [x.lot.id, x.points]), [["a", 10], ["b", 5]]);
  assert.equal(allocateFefo(lots, 61), null);
});

test("parametriza premios: solo productos existentes, un premio por producto, costo entero positivo", async () => {
  const created = await api("PUT", "/rewards", { productId: "prod_a", pointsCost: 40 });
  assert.equal(created.status, 201);
  assert.equal(created.body.reward.productName, "Shampoo");
  assert.equal(created.body.reward.stock, 5);
  const updated = await api("PUT", "/rewards", { productId: "prod_a", pointsCost: 50, active: true });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.reward.id, created.body.reward.id);
  assert.equal((await api("PUT", "/rewards", { productId: "nada", pointsCost: 10 })).body.code, "PRODUCT_NOT_FOUND");
  assert.equal((await api("PUT", "/rewards", { productId: "prod_a", pointsCost: 0 })).status, 422);
  assert.equal((await api("PUT", "/rewards", { productId: "prod_a", pointsCost: 1.5 })).status, 422);
  assert.equal(await scalar("SELECT COUNT(*) FROM loyalty_rewards"), 1);
  assert.equal((await api("PUT", "/rewards", { productId: "prod_b", pointsCost: 10 })).status, 201);
  assert.equal((await api("GET", "/rewards")).body.items.length, 2);
});

test("no se puede redimir sin puntos suficientes ni sin cuenta", async () => {
  const reward = (await api("GET", "/rewards?active=true")).body.items.find(r => r.productId === "prod_a");
  const noAccount = await redeem("cus_1", reward.id, "k-noacc");
  assert.equal(noAccount.body.code, "INSUFFICIENT_POINTS");
  await accrue("sale_c2");
  const short = await redeem("cus_2", reward.id, "k-short");
  assert.equal(short.status, 422);
  assert.deepEqual([short.body.details.required, short.body.details.available], [50, 5]);
  assert.equal(await scalar("SELECT COUNT(*) FROM loyalty_redemptions"), 0);
});

test("redime por FEFO, es idempotente y no deja puntos negativos", async () => {
  await accrue("sale_old");
  await accrue("sale_new");
  assert.equal(await balanceOf("cus_1"), 80);
  const reward = (await api("GET", "/rewards")).body.items.find(r => r.productId === "prod_a");
  const first = await redeem("cus_1", reward.id, "sale1:reward");
  assert.equal(first.status, 201);
  assert.equal(first.body.pointsSpent, 50);
  assert.equal(first.body.availablePoints, 30);
  const lots = (await api("GET", "/accounts/cus_1/lots")).body.items;
  assert.equal(lots.find(l => l.sourceId === "sale_old").pointsRemaining, 0);
  assert.equal(lots.find(l => l.sourceId === "sale_new").pointsRemaining, 30);
  const movements = (await api("GET", "/accounts/cus_1/movements?type=REDEMPTION")).body.items;
  assert.deepEqual(movements.map(m => m.points).sort((a, b) => a - b), [-30, -20]);

  const again = await redeem("cus_1", reward.id, "sale1:reward");
  assert.equal(again.status, 200);
  assert.equal(again.body.status, "REPLAYED");
  assert.equal(again.body.redemption.id, first.body.redemption.id);
  assert.equal(await balanceOf("cus_1"), 30);
  assert.equal((await redeem("cus_2", reward.id, "sale1:reward")).body.code, "IDEMPOTENCY_CONFLICT");

  const parallel = await Promise.all(Array.from({ length: 5 }, () => redeem("cus_1", reward.id, "sale2:reward")));
  assert.ok(parallel.every(r => r.status === 422 || r.status === 200), JSON.stringify(parallel.map(r => r.body)));
  assert.equal(await balanceOf("cus_1"), 30);
  assert.equal(await scalar("SELECT COUNT(*) FROM loyalty_redemptions WHERE customer_id = 'cus_1'"), 1);
});

test("rechaza premios inactivos o sin stock", async () => {
  const rewards = (await api("GET", "/rewards")).body.items;
  const noStock = rewards.find(r => r.productId === "prod_b");
  assert.equal((await redeem("cus_1", noStock.id, "k-stock")).body.code, "OUT_OF_STOCK");
  const reward = rewards.find(r => r.productId === "prod_a");
  await api("PUT", "/rewards", { productId: "prod_a", pointsCost: 50, active: false });
  assert.equal((await redeem("cus_1", reward.id, "k-inactive")).body.code, "REWARD_INACTIVE");
  assert.equal((await api("GET", "/rewards?active=true")).body.items.some(r => r.productId === "prod_a"), false);
  await api("PUT", "/rewards", { productId: "prod_a", pointsCost: 50, active: true });
});

test("revertir una redención devuelve los puntos a sus lotes originales, una sola vez", async () => {
  const redemptionId = (await api("GET", "/accounts/cus_1/redemptions")).body.items[0].id;
  const reversed = await api("POST", "/redemptions/reversals", { redemptionId, reason: "Venta anulada" });
  assert.equal(reversed.status, 201);
  assert.equal(reversed.body.pointsRestored, 50);
  assert.equal(reversed.body.availablePoints, 80);
  const lots = (await api("GET", "/accounts/cus_1/lots")).body.items;
  assert.equal(lots.find(l => l.sourceId === "sale_old").pointsRemaining, 30);
  assert.equal(new Date(lots.find(l => l.sourceId === "sale_old").expiresAt).getFullYear(), 2027);
  const replay = await api("POST", "/redemptions/reversals", { redemptionId, reason: "otra vez" });
  assert.equal(replay.body.status, "REPLAYED");
  assert.equal(await balanceOf("cus_1"), 80);
  assert.equal(await scalar("SELECT COUNT(*) FROM loyalty_movements WHERE type = 'REDEMPTION_REVERSAL'"), 2);
  assert.equal((await api("POST", "/redemptions/reversals", { redemptionId: "nada", reason: "x" })).status, 404);
  assert.equal((await api("POST", "/redemptions/reversals", { redemptionId })).status, 422);
});

test("los movimientos de redención son inmutables y quedan auditados", async () => {
  await assert.rejects(pool.query("UPDATE loyalty_movements SET points = -1 WHERE type = 'REDEMPTION'"), /inmutable/);
  await assert.rejects(pool.query("DELETE FROM loyalty_movements WHERE type = 'REDEMPTION_REVERSAL'"), /inmutable/);
  const events = (await pool.query("SELECT DISTINCT event_type FROM loyalty_audit_log"))[0].map(r => r.event_type);
  for (const type of ["REWARD_CREATED", "REWARD_UPDATED", "POINTS_REDEEMED", "REDEMPTION_REVERSED"]) assert.ok(events.includes(type), type);
});

test("si el lote ya venció, la reversión no revive esos puntos", async () => {
  const reward = (await api("GET", "/rewards")).body.items.find(r => r.productId === "prod_a");
  const red = await redeem("cus_1", reward.id, "sale3:reward");
  assert.equal(red.status, 201);
  now = new Date(2027, 1, 20, 12, 0, 0);
  await api("POST", "/expirations/process");
  const reversed = await api("POST", "/redemptions/reversals", { redemptionId: red.body.redemption.id, reason: "Venta anulada" });
  assert.equal(reversed.body.pointsLost, 30);
  assert.equal(reversed.body.pointsRestored, 20);
  assert.equal(await balanceOf("cus_1"), 50);
});

test("resumen de venta: puntos ganados y premios canjeados", async () => {
  const summary = (await api("GET", "/sales/sale_new/summary")).body;
  assert.equal(summary.pointsEarned, 50);
  assert.deepEqual(summary.redemptions, []);
});

test("actualizar cliente: acumula solo compras desde 2026-07-01 y es idempotente", async () => {
  await pool.query("INSERT INTO customers (id, nombre) VALUES ('cus_3', 'Carla')");
  const sale = (id, total, fecha) => pool.query("INSERT INTO sales (id, fecha, cliente_id, subtotal, iva, total, metodo_pago) VALUES (?, ?, 'cus_3', ?, 0, ?, 'Efectivo')", [id, fecha, total, total]);
  await sale("rec_antes", 90000, "2026-06-30 23:00:00");
  await sale("rec_julio", 40000, "2026-07-01 08:00:00");
  await sale("rec_agosto", 25500, "2026-08-15 08:00:00");
  const first = await api("POST", "/accounts/cus_3/reconcile");
  assert.equal(first.status, 200);
  assert.deepEqual([first.body.salesReviewed, first.body.created, first.body.pointsAwarded, first.body.availablePoints], [2, 2, 65, 65]);
  const second = await api("POST", "/accounts/cus_3/reconcile");
  assert.deepEqual([second.body.created, second.body.alreadyAccrued, second.body.availablePoints], [0, 2, 65]);
  assert.equal((await api("POST", "/accounts/cus_999/reconcile")).status, 422);
});
