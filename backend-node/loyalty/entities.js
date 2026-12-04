// Entidades del dominio: traducen filas MySQL (snake_case) a objetos camelCase.
const iso = value => (value instanceof Date ? value.toISOString() : value);
const money = value => (value === null || value === undefined ? value : Number(value));

function toAccount(row) {
  return row && { id: row.id, customerId: row.customer_id, createdAt: iso(row.created_at) };
}

function toLot(row) {
  return row && {
    id: row.id,
    accountId: row.account_id,
    sourceType: row.source_type,
    sourceId: row.source_id,
    eligibleAmount: money(row.eligible_amount),
    excludedAmount: money(row.excluded_amount),
    pointsEarned: row.points_earned,
    pointsRemaining: row.points_remaining,
    earnedAt: iso(row.earned_at),
    expiresAt: iso(row.expires_at),
    status: row.status
  };
}

function toMovement(row) {
  return row && {
    id: row.id,
    accountId: row.account_id,
    lotId: row.lot_id,
    type: row.type,
    points: row.points,
    sourceType: row.source_type,
    sourceId: row.source_id,
    reversesMovementId: row.reverses_movement_id,
    reason: row.reason,
    createdAt: iso(row.created_at)
  };
}

function toReward(row) {
  return row && {
    id: row.id,
    productId: row.product_id,
    productName: row.product_name ?? null,
    pointsCost: row.points_cost,
    active: Boolean(row.active),
    stock: row.stock_actual === undefined || row.stock_actual === null ? null : Number(row.stock_actual),
    salePrice: row.precio_venta_detal === undefined || row.precio_venta_detal === null ? null : Number(row.precio_venta_detal)
  };
}

function toRedemption(row) {
  return row && {
    id: row.id,
    accountId: row.account_id,
    customerId: row.customer_id,
    rewardId: row.reward_id,
    productId: row.product_id,
    productName: row.product_name,
    pointsCost: row.points_cost,
    saleId: row.sale_id,
    status: row.status,
    reversalReason: row.reversal_reason,
    createdAt: iso(row.created_at),
    reversedAt: iso(row.reversed_at)
  };
}

module.exports = { toAccount, toLot, toMovement, toReward, toRedemption };
