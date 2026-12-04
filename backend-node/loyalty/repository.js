// Acceso a datos. Cada función recibe un ejecutor (conexión de transacción o pool).
const { toAccount, toLot, toMovement, toReward, toRedemption } = require("./entities");

const lock = forUpdate => (forUpdate ? " FOR UPDATE" : "");
const first = rows => (rows.length ? rows[0] : null);

async function findCustomer(db, customerId) {
  const [rows] = await db.query("SELECT id, nombre FROM customers WHERE id = ?", [customerId]);
  return first(rows);
}

async function findSale(db, saleId) {
  const [rows] = await db.query("SELECT id, fecha, cliente_id, total, metodo_pago FROM sales WHERE id = ?", [saleId]);
  return first(rows);
}

async function findCreditBySale(db, saleId) {
  const [rows] = await db.query("SELECT id FROM customer_credits WHERE sale_id = ?", [saleId]);
  return first(rows);
}

async function findCreditPayment(db, paymentId) {
  const [rows] = await db.query(
    `SELECT p.id, p.fecha, p.monto, p.monto_cobrado, c.customer_id, c.sale_id
     FROM customer_payments p INNER JOIN customer_credits c ON c.id = p.credit_id WHERE p.id = ?`,
    [paymentId]
  );
  return first(rows);
}

async function findAccountByCustomer(db, customerId, { forUpdate = false } = {}) {
  const [rows] = await db.query(`SELECT * FROM loyalty_accounts WHERE customer_id = ?${lock(forUpdate)}`, [customerId]);
  return toAccount(first(rows));
}

async function insertAccount(db, { id, customerId }) {
  await db.query("INSERT INTO loyalty_accounts (id, customer_id) VALUES (?, ?)", [id, customerId]);
}

async function findLotBySource(db, sourceType, sourceId, { forUpdate = false } = {}) {
  const [rows] = await db.query(`SELECT * FROM loyalty_point_lots WHERE source_type = ? AND source_id = ?${lock(forUpdate)}`, [sourceType, sourceId]);
  return toLot(first(rows));
}

async function findLotById(db, lotId, { forUpdate = false } = {}) {
  const [rows] = await db.query(`SELECT * FROM loyalty_point_lots WHERE id = ?${lock(forUpdate)}`, [lotId]);
  return toLot(first(rows));
}

async function insertLot(db, lot) {
  await db.query(
    `INSERT INTO loyalty_point_lots (id, account_id, source_type, source_id, eligible_amount, excluded_amount, points_earned, points_remaining, earned_at, expires_at, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')`,
    [lot.id, lot.accountId, lot.sourceType, lot.sourceId, lot.eligibleAmount, lot.excludedAmount, lot.points, lot.points, lot.earnedAt, lot.expiresAt]
  );
}

async function updateLotBalance(db, lotId, pointsRemaining, status) {
  await db.query("UPDATE loyalty_point_lots SET points_remaining = ?, status = ? WHERE id = ?", [pointsRemaining, status, lotId]);
}

async function insertMovement(db, movement) {
  const [result] = await db.query(
    `INSERT INTO loyalty_movements (account_id, lot_id, type, points, source_type, source_id, reverses_movement_id, idempotency_key, reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [movement.accountId, movement.lotId, movement.type, movement.points, movement.sourceType, movement.sourceId,
      movement.reversesMovementId || null, movement.idempotencyKey, movement.reason || null]
  );
  return result.insertId;
}

async function findMovementById(db, id) {
  const [rows] = await db.query("SELECT * FROM loyalty_movements WHERE id = ?", [id]);
  return toMovement(first(rows));
}

async function findMovementByKey(db, key) {
  const [rows] = await db.query("SELECT * FROM loyalty_movements WHERE idempotency_key = ?", [key]);
  return toMovement(first(rows));
}

async function listMovements(db, accountId, { type, limit, offset }) {
  const filter = type ? " AND type = ?" : "";
  const params = type ? [accountId, type] : [accountId];
  const [rows] = await db.query(`SELECT * FROM loyalty_movements WHERE account_id = ?${filter} ORDER BY id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  const [[count]] = await db.query(`SELECT COUNT(*) AS total FROM loyalty_movements WHERE account_id = ?${filter}`, params);
  return { items: rows.map(toMovement), total: Number(count.total) };
}

async function listLots(db, accountId) {
  const [rows] = await db.query("SELECT * FROM loyalty_point_lots WHERE account_id = ? ORDER BY earned_at DESC, id", [accountId]);
  return rows.map(toLot);
}

async function sumAvailablePoints(db, accountId, now) {
  const [[row]] = await db.query(
    "SELECT COALESCE(SUM(points_remaining), 0) AS points FROM loyalty_point_lots WHERE account_id = ? AND status = 'ACTIVE' AND expires_at > ?",
    [accountId, now]
  );
  return Number(row.points);
}

async function listBalances(db, now) {
  const [rows] = await db.query(
    `SELECT a.customer_id, COALESCE(SUM(l.points_remaining), 0) AS points
     FROM loyalty_accounts a LEFT JOIN loyalty_point_lots l ON l.account_id = a.id AND l.status = 'ACTIVE' AND l.expires_at > ?
     GROUP BY a.customer_id`,
    [now]
  );
  return rows.map(row => ({ customerId: row.customer_id, availablePoints: Number(row.points) }));
}

async function findNextExpiration(db, accountId, now) {
  const [rows] = await db.query(
    `SELECT expires_at, SUM(points_remaining) AS points FROM loyalty_point_lots
     WHERE account_id = ? AND status = 'ACTIVE' AND points_remaining > 0 AND expires_at > ?
     GROUP BY expires_at ORDER BY expires_at LIMIT 1`,
    [accountId, now]
  );
  const row = first(rows);
  return row && { date: row.expires_at.toISOString(), points: Number(row.points) };
}

async function findExpirableLotIds(db, now, limit) {
  const [rows] = await db.query(
    "SELECT id FROM loyalty_point_lots WHERE status = 'ACTIVE' AND points_remaining > 0 AND expires_at <= ? ORDER BY expires_at, id LIMIT ?",
    [now, limit]
  );
  return rows.map(row => row.id);
}

async function insertAudit(db, { eventType, entityType, entityId, actor, details }) {
  await db.query(
    "INSERT INTO loyalty_audit_log (event_type, entity_type, entity_id, actor, details) VALUES (?, ?, ?, ?, ?)",
    [eventType, entityType, entityId, actor, details ? JSON.stringify(details) : null]
  );
}

const REWARD_SELECT = `SELECT r.id, r.product_id, r.points_cost, r.active, p.nombre AS product_name, p.stock_actual, p.precio_venta_detal
  FROM loyalty_rewards r LEFT JOIN products p ON p.id = r.product_id`;

async function findProduct(db, productId) {
  const [rows] = await db.query("SELECT id, nombre, stock_actual, activo FROM products WHERE id = ?", [productId]);
  return first(rows);
}

async function listRewards(db, { activeOnly }) {
  const [rows] = await db.query(`${REWARD_SELECT}${activeOnly ? " WHERE r.active = 1" : ""} ORDER BY r.points_cost, p.nombre`);
  return rows.map(toReward);
}

async function findRewardById(db, id, { forUpdate = false } = {}) {
  const [rows] = await db.query(`${REWARD_SELECT} WHERE r.id = ?${lock(forUpdate)}`, [id]);
  return toReward(first(rows));
}

async function findRewardByProduct(db, productId, { forUpdate = false } = {}) {
  const [rows] = await db.query(`${REWARD_SELECT} WHERE r.product_id = ?${lock(forUpdate)}`, [productId]);
  return toReward(first(rows));
}

async function insertReward(db, { id, productId, pointsCost, active }) {
  await db.query("INSERT INTO loyalty_rewards (id, product_id, points_cost, active) VALUES (?, ?, ?, ?)", [id, productId, pointsCost, active ? 1 : 0]);
}

async function updateReward(db, id, { pointsCost, active }) {
  await db.query("UPDATE loyalty_rewards SET points_cost = ?, active = ? WHERE id = ?", [pointsCost, active ? 1 : 0, id]);
}

// Lotes con saldo que aún no vencen, del que vence primero al último (FEFO).
async function findSpendableLots(db, accountId, now) {
  const [rows] = await db.query(
    `SELECT * FROM loyalty_point_lots WHERE account_id = ? AND status = 'ACTIVE' AND points_remaining > 0 AND expires_at > ?
     ORDER BY expires_at, earned_at, id FOR UPDATE`,
    [accountId, now]
  );
  return rows.map(toLot);
}

async function insertRedemption(db, redemption) {
  await db.query(
    `INSERT INTO loyalty_redemptions (id, account_id, customer_id, reward_id, product_id, product_name, points_cost, sale_id, status, idempotency_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'COMPLETED', ?)`,
    [redemption.id, redemption.accountId, redemption.customerId, redemption.rewardId, redemption.productId, redemption.productName,
      redemption.pointsCost, redemption.saleId, redemption.idempotencyKey]
  );
}

async function findRedemptionByKey(db, key) {
  const [rows] = await db.query("SELECT * FROM loyalty_redemptions WHERE idempotency_key = ?", [key]);
  return toRedemption(first(rows));
}

async function findRedemptionById(db, id, { forUpdate = false } = {}) {
  const [rows] = await db.query(`SELECT * FROM loyalty_redemptions WHERE id = ?${lock(forUpdate)}`, [id]);
  return toRedemption(first(rows));
}

async function markRedemptionReversed(db, id, reason) {
  await db.query("UPDATE loyalty_redemptions SET status = 'REVERSED', reversal_reason = ?, reversed_at = CURRENT_TIMESTAMP(3) WHERE id = ?", [reason, id]);
}

async function listRedemptions(db, accountId, { limit, offset }) {
  const [rows] = await db.query("SELECT * FROM loyalty_redemptions WHERE account_id = ? ORDER BY created_at DESC, id LIMIT ? OFFSET ?", [accountId, limit, offset]);
  const [[count]] = await db.query("SELECT COUNT(*) AS total FROM loyalty_redemptions WHERE account_id = ?", [accountId]);
  return { items: rows.map(toRedemption), total: Number(count.total) };
}

async function listRedemptionsBySale(db, saleId) {
  const [rows] = await db.query("SELECT * FROM loyalty_redemptions WHERE sale_id = ? ORDER BY created_at", [saleId]);
  return rows.map(toRedemption);
}

async function listMovementsBySource(db, sourceType, sourceId, type) {
  const [rows] = await db.query("SELECT * FROM loyalty_movements WHERE source_type = ? AND source_id = ? AND type = ? ORDER BY id", [sourceType, sourceId, type]);
  return rows.map(toMovement);
}

module.exports = {
  findProduct, listRewards, findRewardById, findRewardByProduct, insertReward, updateReward, findSpendableLots,
  insertRedemption, findRedemptionByKey, findRedemptionById, markRedemptionReversed, listRedemptions, listRedemptionsBySale,
  listMovementsBySource,
  findCustomer, findSale, findCreditBySale, findCreditPayment, findAccountByCustomer, insertAccount,
  findLotBySource, findLotById, insertLot, updateLotBalance, insertMovement, findMovementById, findMovementByKey,
  listMovements, listLots, sumAvailablePoints, listBalances, findNextExpiration, findExpirableLotIds, insertAudit
};
