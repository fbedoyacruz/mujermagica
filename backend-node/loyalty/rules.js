// Reglas de negocio puras (sin acceso a base de datos).
const COP_PER_POINT = 1000;
const EXPIRATION_MONTHS = 12;

const SOURCE_TYPES = Object.freeze({ SALE: "SALE", CREDIT_PAYMENT: "CREDIT_PAYMENT" });
const MOVEMENT_TYPES = Object.freeze({
  ACCRUAL: "ACCRUAL", REVERSAL: "REVERSAL", EXPIRATION: "EXPIRATION",
  REDEMPTION: "REDEMPTION", REDEMPTION_REVERSAL: "REDEMPTION_REVERSAL"
});
const LOT_STATUS = Object.freeze({ ACTIVE: "ACTIVE", EXPIRED: "EXPIRED", REVERSED: "REVERSED" });

function toCents(value) {
  const number = typeof value === "string" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isFinite(number)) throw new TypeError("Monto inválido");
  return Math.round(number * 100);
}

function calculateEligibleAmount(paidAmount, excludedAmount = 0) {
  const cents = toCents(paidAmount) - toCents(excludedAmount);
  if (cents < 0) throw new RangeError("El monto excluido supera el monto pagado");
  return cents / 100;
}

// 1 punto por cada $1.000 COP elegibles; las fracciones se descartan.
function calculatePoints(eligibleAmount) {
  const cents = toCents(eligibleAmount);
  if (cents < 0) throw new RangeError("El monto elegible no puede ser negativo");
  return Math.floor(cents / (COP_PER_POINT * 100));
}

// Suma meses de calendario; si el día no existe en el mes destino usa el último día (29-feb + 12 meses = 28-feb).
function addMonths(date, months) {
  const result = new Date(date.getTime());
  const day = result.getDate();
  result.setDate(1);
  result.setMonth(result.getMonth() + months);
  const lastDay = new Date(result.getFullYear(), result.getMonth() + 1, 0).getDate();
  result.setDate(Math.min(day, lastDay));
  return result;
}

function calculateExpiration(earnedAt) {
  return addMonths(earnedAt, EXPIRATION_MONTHS);
}

// Reparte el costo del premio entre los lotes que vencen primero (FEFO). Devuelve [{lot, points}] o null si no alcanza.
function allocateFefo(lots, pointsNeeded) {
  const allocation = [];
  let left = pointsNeeded;
  for (const lot of lots) {
    if (left <= 0) break;
    const take = Math.min(lot.pointsRemaining, left);
    if (take > 0) { allocation.push({ lot, points: take }); left -= take; }
  }
  return left > 0 ? null : allocation;
}

module.exports = {
  allocateFefo, COP_PER_POINT, EXPIRATION_MONTHS, SOURCE_TYPES, MOVEMENT_TYPES, LOT_STATUS,
  calculateEligibleAmount, calculatePoints, addMonths, calculateExpiration
};
