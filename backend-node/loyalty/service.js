const crypto = require("node:crypto");
const repo = require("./repository");
const { LoyaltyError } = require("./errors");
const {
  SOURCE_TYPES, MOVEMENT_TYPES, LOT_STATUS, calculateEligibleAmount, calculatePoints, calculateExpiration, allocateFefo
} = require("./rules");
const {
  validateId, validateAccountRequest, validateAccrualRequest, validateReversalRequest, validateMovementQuery,
  validateRewardRequest, validateRedemptionRequest, validateRedemptionReversalRequest
} = require("./validators");

const MAX_ATTEMPTS = 3;
const EXPIRATION_BATCH = 500;
const RETRYABLE = new Set(["ER_DUP_ENTRY", "ER_LOCK_DEADLOCK"]);

function createLoyaltyService({ pool, clock = () => new Date() }) {
  const newId = prefix => `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;

  async function inTransaction(work) {
    for (let attempt = 1; ; attempt++) {
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        const result = await work(conn);
        await conn.commit();
        return result;
      } catch (err) {
        try { await conn.rollback(); } catch (_) { /* la conexión ya falló */ }
        if (RETRYABLE.has(err.code) && attempt < MAX_ATTEMPTS) continue;
        throw err;
      } finally {
        conn.release();
      }
    }
  }

  async function requireCustomer(db, customerId) {
    if (!customerId) throw new LoyaltyError(422, "CUSTOMER_REQUIRED", "La operación no tiene un cliente identificado; solo se acumulan puntos a clientes registrados");
    if (!(await repo.findCustomer(db, customerId))) throw new LoyaltyError(422, "CUSTOMER_NOT_FOUND", "El cliente no existe");
  }

  // Devuelve la cuenta bloqueada para la transacción; la crea si no existe.
  async function lockOrCreateAccount(db, customerId, actor) {
    let account = await repo.findAccountByCustomer(db, customerId, { forUpdate: true });
    if (account) return { account, created: false };
    const id = newId("lacc");
    await repo.insertAccount(db, { id, customerId });
    await repo.insertAudit(db, { eventType: "ACCOUNT_CREATED", entityType: "ACCOUNT", entityId: id, actor, details: { customerId } });
    account = await repo.findAccountByCustomer(db, customerId, { forUpdate: true });
    return { account, created: true };
  }

  async function createAccount(body, { actor }) {
    const { customerId } = validateAccountRequest(body);
    return inTransaction(async db => {
      await requireCustomer(db, customerId);
      const { account, created } = await lockOrCreateAccount(db, customerId, actor);
      return { account, created };
    });
  }

  async function requireAccount(customerId) {
    validateId(customerId, "customerId");
    const account = await repo.findAccountByCustomer(pool, customerId);
    if (!account) throw new LoyaltyError(404, "ACCOUNT_NOT_FOUND", "El cliente no tiene cuenta de fidelización");
    return account;
  }

  async function getAccount(customerId) {
    return requireAccount(customerId);
  }

  async function getBalance(customerId) {
    const account = await requireAccount(customerId);
    const now = clock();
    const [availablePoints, nextExpiration] = await Promise.all([
      repo.sumAvailablePoints(pool, account.id, now),
      repo.findNextExpiration(pool, account.id, now)
    ]);
    return { customerId: account.customerId, accountId: account.id, availablePoints, nextExpiration, asOf: now.toISOString() };
  }

  async function listBalances() {
    return { items: await repo.listBalances(pool, clock()) };
  }

  async function listLots(customerId) {
    const account = await requireAccount(customerId);
    return repo.listLots(pool, account.id);
  }

  async function listMovements(customerId, query) {
    const account = await requireAccount(customerId);
    const filters = validateMovementQuery(query);
    const { items, total } = await repo.listMovements(pool, account.id, filters);
    return { items, total, limit: filters.limit, offset: filters.offset };
  }

  // Lee de la base la venta o el abono: el monto pagado nunca lo informa el cliente HTTP.
  async function resolveSource(db, sourceType, sourceId) {
    if (sourceType === SOURCE_TYPES.SALE) {
      const sale = await repo.findSale(db, sourceId);
      if (!sale) throw new LoyaltyError(404, "SOURCE_NOT_FOUND", "La venta no existe");
      const credit = await repo.findCreditBySale(db, sourceId);
      if (credit || sale.metodo_pago === "Credito") return { skip: "CREDIT_SALE_ACCRUES_ON_PAYMENTS" };
      return { customerId: sale.cliente_id, paidAmount: Number(sale.total), earnedAt: new Date(sale.fecha) };
    }
    const payment = await repo.findCreditPayment(db, sourceId);
    if (!payment) throw new LoyaltyError(404, "SOURCE_NOT_FOUND", "El abono no existe");
    const paid = payment.monto_cobrado === null ? payment.monto : payment.monto_cobrado;
    return { customerId: payment.customer_id, paidAmount: Number(paid), earnedAt: new Date(payment.fecha) };
  }

  async function currentBalance(db, accountId) {
    return repo.sumAvailablePoints(db, accountId, clock());
  }

  async function replayAccrual(db, lot, request) {
    if (lot.excludedAmount !== request.excludedAmount) {
      throw new LoyaltyError(409, "IDEMPOTENCY_CONFLICT", "La fuente ya fue acumulada con un monto excluido distinto", { existingExcludedAmount: lot.excludedAmount });
    }
    const movement = await repo.findMovementByKey(db, accrualKey(lot.sourceType, lot.sourceId));
    return { status: "REPLAYED", pointsAwarded: 0, lot, movement, availablePoints: await currentBalance(db, lot.accountId) };
  }

  const accrualKey = (type, id) => `ACCRUAL:${type}:${id}`;

  async function accrue(body, { actor }) {
    const request = validateAccrualRequest(body);
    return inTransaction(async db => {
      const existing = await repo.findLotBySource(db, request.sourceType, request.sourceId);
      if (existing) return replayAccrual(db, existing, request);

      const source = await resolveSource(db, request.sourceType, request.sourceId);
      if (source.skip) return { status: "SKIPPED", reason: source.skip, pointsAwarded: 0 };
      await requireCustomer(db, source.customerId);

      let eligibleAmount;
      try {
        eligibleAmount = calculateEligibleAmount(source.paidAmount, request.excludedAmount);
      } catch (_) {
        throw new LoyaltyError(422, "EXCLUDED_AMOUNT_EXCEEDS_PAID", "El monto excluido supera el monto pagado", { paidAmount: source.paidAmount });
      }
      const points = calculatePoints(eligibleAmount);
      if (points === 0) return { status: "SKIPPED", reason: "BELOW_MINIMUM", pointsAwarded: 0, eligibleAmount };

      const { account } = await lockOrCreateAccount(db, source.customerId, actor);
      const raced = await repo.findLotBySource(db, request.sourceType, request.sourceId);
      if (raced) return replayAccrual(db, raced, request);

      const lot = {
        id: newId("llot"), accountId: account.id, sourceType: request.sourceType, sourceId: request.sourceId,
        eligibleAmount, excludedAmount: request.excludedAmount, points,
        earnedAt: source.earnedAt, expiresAt: calculateExpiration(source.earnedAt)
      };
      await repo.insertLot(db, lot);
      const movementId = await repo.insertMovement(db, {
        accountId: account.id, lotId: lot.id, type: MOVEMENT_TYPES.ACCRUAL, points,
        sourceType: request.sourceType, sourceId: request.sourceId,
        idempotencyKey: accrualKey(request.sourceType, request.sourceId), reason: request.excludedReason
      });
      await repo.insertAudit(db, {
        eventType: "POINTS_ACCRUED", entityType: "LOT", entityId: lot.id, actor,
        details: { customerId: source.customerId, sourceType: request.sourceType, sourceId: request.sourceId, points, eligibleAmount, excludedAmount: request.excludedAmount, excludedReason: request.excludedReason, expiresAt: lot.expiresAt.toISOString() }
      });
      return {
        status: "CREATED", pointsAwarded: points,
        lot: await repo.findLotById(db, lot.id), movement: await repo.findMovementById(db, movementId),
        availablePoints: await currentBalance(db, account.id)
      };
    });
  }

  async function reverse(body, { actor }) {
    const request = validateReversalRequest(body);
    return inTransaction(async db => {
      const lot = await repo.findLotBySource(db, request.sourceType, request.sourceId, { forUpdate: true });
      if (!lot) throw new LoyaltyError(404, "ACCRUAL_NOT_FOUND", "La fuente no tiene una acumulación para revertir");
      const key = `REVERSAL:${lot.id}`;
      if (lot.status === LOT_STATUS.REVERSED) {
        const movement = await repo.findMovementByKey(db, key);
        return { status: "REPLAYED", pointsReversed: 0, lot, movement, availablePoints: await currentBalance(db, lot.accountId) };
      }
      const accrual = await repo.findMovementByKey(db, accrualKey(lot.sourceType, lot.sourceId));
      // Solo se revierten los puntos que aún están en el lote; los vencidos ya fueron descontados.
      const pointsReversed = lot.pointsRemaining;
      const movementId = await repo.insertMovement(db, {
        accountId: lot.accountId, lotId: lot.id, type: MOVEMENT_TYPES.REVERSAL, points: -pointsReversed,
        sourceType: lot.sourceType, sourceId: lot.sourceId, reversesMovementId: accrual.id, idempotencyKey: key, reason: request.reason
      });
      await repo.updateLotBalance(db, lot.id, 0, LOT_STATUS.REVERSED);
      await repo.insertAudit(db, {
        eventType: "POINTS_REVERSED", entityType: "LOT", entityId: lot.id, actor,
        details: { sourceType: lot.sourceType, sourceId: lot.sourceId, pointsReversed, reason: request.reason }
      });
      return {
        status: "REVERSED", pointsReversed,
        lot: await repo.findLotById(db, lot.id), movement: await repo.findMovementById(db, movementId),
        availablePoints: await currentBalance(db, lot.accountId)
      };
    });
  }

  async function expireLot(lotId, now, actor) {
    return inTransaction(async db => {
      const lot = await repo.findLotById(db, lotId, { forUpdate: true });
      if (!lot || lot.status !== LOT_STATUS.ACTIVE || lot.pointsRemaining <= 0 || new Date(lot.expiresAt) > now) return 0;
      await repo.insertMovement(db, {
        accountId: lot.accountId, lotId: lot.id, type: MOVEMENT_TYPES.EXPIRATION, points: -lot.pointsRemaining,
        sourceType: lot.sourceType, sourceId: lot.sourceId, idempotencyKey: `EXPIRATION:${lot.id}`, reason: "Vigencia de 12 meses cumplida"
      });
      await repo.updateLotBalance(db, lot.id, 0, LOT_STATUS.EXPIRED);
      await repo.insertAudit(db, {
        eventType: "POINTS_EXPIRED", entityType: "LOT", entityId: lot.id, actor,
        details: { points: lot.pointsRemaining, expiresAt: lot.expiresAt }
      });
      return lot.pointsRemaining;
    });
  }

  // Procesa todos los lotes vencidos; es seguro ejecutarlo varias veces o en paralelo.
  async function processExpirations({ actor = "sistema-vencimientos", now = clock() } = {}) {
    let processedLots = 0;
    let expiredPoints = 0;
    for (;;) {
      const ids = await repo.findExpirableLotIds(pool, now, EXPIRATION_BATCH);
      if (!ids.length) break;
      let progress = 0;
      for (const id of ids) {
        const points = await expireLot(id, now, actor);
        if (points > 0) { processedLots++; expiredPoints += points; progress++; }
      }
      if (progress === 0) break;
    }
    return { processedLots, expiredPoints, processedAt: now.toISOString() };
  }

  const redemptionKeyOf = (redemptionId, lotId) => `REDEMPTION:${redemptionId}:${lotId}`;

  async function listRewards({ activeOnly = false } = {}) {
    return repo.listRewards(pool, { activeOnly });
  }

  async function saveReward(body, { actor }) {
    const request = validateRewardRequest(body);
    return inTransaction(async db => {
      const product = await repo.findProduct(db, request.productId);
      if (!product) throw new LoyaltyError(422, "PRODUCT_NOT_FOUND", "El producto no existe en el inventario");
      const existing = await repo.findRewardByProduct(db, request.productId, { forUpdate: true });
      if (existing) {
        await repo.updateReward(db, existing.id, request);
        await repo.insertAudit(db, {
          eventType: "REWARD_UPDATED", entityType: "REWARD", entityId: existing.id, actor,
          details: { productId: request.productId, before: { pointsCost: existing.pointsCost, active: existing.active }, after: { pointsCost: request.pointsCost, active: request.active } }
        });
        return { reward: await repo.findRewardById(db, existing.id), created: false };
      }
      const id = newId("lrew");
      await repo.insertReward(db, { id, ...request });
      await repo.insertAudit(db, { eventType: "REWARD_CREATED", entityType: "REWARD", entityId: id, actor, details: request });
      return { reward: await repo.findRewardById(db, id), created: true };
    });
  }

  async function replayRedemption(db, existing, request) {
    if (existing.customerId !== request.customerId || existing.rewardId !== request.rewardId) {
      throw new LoyaltyError(409, "IDEMPOTENCY_CONFLICT", "La clave de idempotencia ya se usó con otro cliente o premio");
    }
    return { status: "REPLAYED", pointsSpent: 0, redemption: existing, availablePoints: await currentBalance(db, existing.accountId) };
  }

  // El saldo se descuenta por FEFO: primero los lotes que vencen antes. Un premio se paga siempre completo con puntos.
  async function redeem(body, { actor }) {
    const request = validateRedemptionRequest(body);
    return inTransaction(async db => {
      const existing = await repo.findRedemptionByKey(db, request.idempotencyKey);
      if (existing) return replayRedemption(db, existing, request);
      await requireCustomer(db, request.customerId);

      const reward = await repo.findRewardById(db, request.rewardId);
      if (!reward) throw new LoyaltyError(404, "REWARD_NOT_FOUND", "El premio no existe");
      if (!reward.active) throw new LoyaltyError(422, "REWARD_INACTIVE", "El premio no está disponible para redimir");
      const product = await repo.findProduct(db, reward.productId);
      if (!product || !product.activo) throw new LoyaltyError(422, "PRODUCT_UNAVAILABLE", "El producto del premio no está disponible");
      if (Number(product.stock_actual) < 1) throw new LoyaltyError(422, "OUT_OF_STOCK", "El producto del premio no tiene stock", { stock: Number(product.stock_actual) });

      const account = await repo.findAccountByCustomer(db, request.customerId, { forUpdate: true });
      if (!account) throw new LoyaltyError(422, "INSUFFICIENT_POINTS", "El cliente no tiene puntos suficientes", { required: reward.pointsCost, available: 0 });
      const raced = await repo.findRedemptionByKey(db, request.idempotencyKey);
      if (raced) return replayRedemption(db, raced, request);

      const now = clock();
      const lots = await repo.findSpendableLots(db, account.id, now);
      const allocation = allocateFefo(lots, reward.pointsCost);
      if (!allocation) {
        const available = lots.reduce((sum, lot) => sum + lot.pointsRemaining, 0);
        throw new LoyaltyError(422, "INSUFFICIENT_POINTS", "El cliente no tiene puntos suficientes", { required: reward.pointsCost, available });
      }

      const redemption = {
        id: newId("lred"), accountId: account.id, customerId: request.customerId, rewardId: reward.id, productId: reward.productId,
        productName: reward.productName, pointsCost: reward.pointsCost, saleId: request.saleId, idempotencyKey: request.idempotencyKey
      };
      await repo.insertRedemption(db, redemption);
      for (const { lot, points } of allocation) {
        await repo.insertMovement(db, {
          accountId: account.id, lotId: lot.id, type: MOVEMENT_TYPES.REDEMPTION, points: -points,
          sourceType: "REDEMPTION", sourceId: redemption.id, idempotencyKey: redemptionKeyOf(redemption.id, lot.id), reason: `Premio: ${reward.productName}`
        });
        await repo.updateLotBalance(db, lot.id, lot.pointsRemaining - points, LOT_STATUS.ACTIVE);
      }
      await repo.insertAudit(db, {
        eventType: "POINTS_REDEEMED", entityType: "REDEMPTION", entityId: redemption.id, actor,
        details: { customerId: request.customerId, rewardId: reward.id, productId: reward.productId, pointsCost: reward.pointsCost, saleId: request.saleId, lots: allocation.map(item => ({ lotId: item.lot.id, points: item.points })) }
      });
      return {
        status: "CREATED", pointsSpent: reward.pointsCost, redemption: await repo.findRedemptionById(db, redemption.id),
        availablePoints: await currentBalance(db, account.id)
      };
    });
  }

  // Devuelve los puntos a sus lotes de origen (misma fecha de vencimiento). Un lote ya vencido o revertido no se reactiva.
  async function reverseRedemption(body, { actor }) {
    const request = validateRedemptionReversalRequest(body);
    return inTransaction(async db => {
      const redemption = await repo.findRedemptionById(db, request.redemptionId, { forUpdate: true });
      if (!redemption) throw new LoyaltyError(404, "REDEMPTION_NOT_FOUND", "La redención no existe");
      if (redemption.status === "REVERSED") {
        return { status: "REPLAYED", pointsRestored: 0, pointsLost: 0, redemption, availablePoints: await currentBalance(db, redemption.accountId) };
      }
      const now = clock();
      const spent = await repo.listMovementsBySource(db, "REDEMPTION", redemption.id, MOVEMENT_TYPES.REDEMPTION);
      let pointsRestored = 0;
      let pointsLost = 0;
      for (const movement of spent) {
        const lot = await repo.findLotById(db, movement.lotId, { forUpdate: true });
        const points = -movement.points;
        if (lot.status === LOT_STATUS.ACTIVE && new Date(lot.expiresAt) > now) {
          await repo.updateLotBalance(db, lot.id, lot.pointsRemaining + points, LOT_STATUS.ACTIVE);
          await repo.insertMovement(db, {
            accountId: lot.accountId, lotId: lot.id, type: MOVEMENT_TYPES.REDEMPTION_REVERSAL, points,
            sourceType: "REDEMPTION", sourceId: redemption.id, reversesMovementId: movement.id,
            idempotencyKey: `REDEMPTION_REVERSAL:${movement.id}`, reason: request.reason
          });
          pointsRestored += points;
        } else {
          pointsLost += points;
        }
      }
      await repo.markRedemptionReversed(db, redemption.id, request.reason);
      await repo.insertAudit(db, {
        eventType: "REDEMPTION_REVERSED", entityType: "REDEMPTION", entityId: redemption.id, actor,
        details: { reason: request.reason, pointsRestored, pointsLost }
      });
      return {
        status: "REVERSED", pointsRestored, pointsLost, redemption: await repo.findRedemptionById(db, redemption.id),
        availablePoints: await currentBalance(db, redemption.accountId)
      };
    });
  }

  async function listRedemptions(customerId, query = {}) {
    const account = await requireAccount(customerId);
    const { limit, offset } = validateMovementQuery({ limit: query.limit, offset: query.offset });
    const { items, total } = await repo.listRedemptions(pool, account.id, { limit, offset });
    return { items, total, limit, offset };
  }

  // Resumen de puntos de una venta para la factura: lo ganado y los premios canjeados en ella.
  async function getSaleSummary(saleId) {
    validateId(saleId, "saleId");
    const [lot, redemptions] = await Promise.all([repo.findLotBySource(pool, SOURCE_TYPES.SALE, saleId), repo.listRedemptionsBySale(pool, saleId)]);
    return {
      saleId, pointsEarned: lot && lot.status !== LOT_STATUS.REVERSED ? lot.pointsEarned : 0,
      redemptions: redemptions.filter(item => item.status === "COMPLETED")
    };
  }

  // "Actualizar información del cliente": acumula lo que falte de sus compras desde RECONCILE_FROM. Idempotente.
  const RECONCILE_FROM = "2026-07-01 00:00:00";
  async function reconcileCustomer(customerId, actorContext) {
    validateId(customerId, "customerId");
    await requireCustomer(pool, customerId);
    const [sales] = await pool.query("SELECT id FROM sales WHERE cliente_id = ? AND fecha >= ? ORDER BY fecha, id", [customerId, RECONCILE_FROM]);
    const [payments] = await pool.query(
      `SELECT p.id FROM customer_payments p INNER JOIN customer_credits c ON c.id = p.credit_id
       WHERE c.customer_id = ? AND p.fecha >= ? ORDER BY p.fecha, p.id`, [customerId, RECONCILE_FROM]);
    const result = { customerId, since: RECONCILE_FROM.slice(0, 10), salesReviewed: sales.length, paymentsReviewed: payments.length, created: 0, alreadyAccrued: 0, skipped: 0, pointsAwarded: 0 };
    const sources = [...sales.map(r => [SOURCE_TYPES.SALE, r.id]), ...payments.map(r => [SOURCE_TYPES.CREDIT_PAYMENT, r.id])];
    for (const [sourceType, sourceId] of sources) {
      const outcome = await accrue({ sourceType, sourceId }, actorContext);
      if (outcome.status === "CREATED") { result.created += 1; result.pointsAwarded += outcome.pointsAwarded; }
      else if (outcome.status === "REPLAYED") result.alreadyAccrued += 1;
      else result.skipped += 1;
    }
    const balance = await getBalance(customerId).catch(() => null);
    return { ...result, availablePoints: balance ? balance.availablePoints : 0 };
  }

  return {
    createAccount, getAccount, getBalance, listBalances, listLots, listMovements, accrue, reverse, processExpirations,
    listRewards, saveReward, redeem, reverseRedemption, listRedemptions, getSaleSummary, reconcileCustomer
  };
}

module.exports = { createLoyaltyService };
