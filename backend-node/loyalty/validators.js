const { LoyaltyError } = require("./errors");
const { SOURCE_TYPES, MOVEMENT_TYPES } = require("./rules");

const ID_PATTERN = /^[A-Za-z0-9_.:\-]{1,50}$/;
const MAX_LIMIT = 200;

function fail(message, field) {
  throw new LoyaltyError(422, "VALIDATION_ERROR", message, field ? { field } : undefined);
}

function requireObject(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) fail("El cuerpo de la solicitud debe ser un objeto JSON");
  return body;
}

function validateId(value, field) {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) fail(`${field} es obligatorio y debe ser un identificador válido (máx. 50 caracteres)`, field);
  return value;
}

function validateSourceType(value) {
  if (!Object.values(SOURCE_TYPES).includes(value)) fail(`sourceType debe ser uno de: ${Object.values(SOURCE_TYPES).join(", ")}`, "sourceType");
  return value;
}

function validateAccountRequest(body) {
  requireObject(body);
  return { customerId: validateId(body.customerId, "customerId") };
}

function validateExcludedAmount(value) {
  if (value === undefined || value === null || value === "") return 0;
  const number = typeof value === "string" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isFinite(number) || number < 0) fail("excludedAmount debe ser un número mayor o igual a cero", "excludedAmount");
  if (Math.abs(number * 100 - Math.round(number * 100)) > 1e-6) fail("excludedAmount admite máximo 2 decimales", "excludedAmount");
  if (number > 9999999999.99) fail("excludedAmount excede el máximo permitido", "excludedAmount");
  return number;
}

function validateReason(value, field, required) {
  if (value === undefined || value === null || value === "") {
    if (required) fail(`${field} es obligatorio`, field);
    return null;
  }
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 200) fail(`${field} debe ser un texto de máximo 200 caracteres`, field);
  return value.trim();
}

function validateAccrualRequest(body) {
  requireObject(body);
  const excludedAmount = validateExcludedAmount(body.excludedAmount);
  return {
    sourceType: validateSourceType(body.sourceType),
    sourceId: validateId(body.sourceId, "sourceId"),
    excludedAmount,
    excludedReason: validateReason(body.excludedReason, "excludedReason", excludedAmount > 0)
  };
}

function validateReversalRequest(body) {
  requireObject(body);
  return {
    sourceType: validateSourceType(body.sourceType),
    sourceId: validateId(body.sourceId, "sourceId"),
    reason: validateReason(body.reason, "reason", true)
  };
}

function validateMovementQuery(query = {}) {
  const limit = query.limit === undefined ? 50 : Number(query.limit);
  const offset = query.offset === undefined ? 0 : Number(query.offset);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) fail(`limit debe ser un entero entre 1 y ${MAX_LIMIT}`, "limit");
  if (!Number.isInteger(offset) || offset < 0) fail("offset debe ser un entero mayor o igual a 0", "offset");
  const type = query.type === undefined ? null : String(query.type).toUpperCase();
  if (type !== null && !Object.values(MOVEMENT_TYPES).includes(type)) fail(`type debe ser uno de: ${Object.values(MOVEMENT_TYPES).join(", ")}`, "type");
  return { limit, offset, type };
}

function validatePointsCost(value) {
  if (!Number.isInteger(value) || value < 1 || value > 1000000) fail("pointsCost debe ser un entero entre 1 y 1.000.000", "pointsCost");
  return value;
}

function validateRewardRequest(body) {
  requireObject(body);
  if (body.active !== undefined && typeof body.active !== "boolean") fail("active debe ser verdadero o falso", "active");
  return { productId: validateId(body.productId, "productId"), pointsCost: validatePointsCost(body.pointsCost), active: body.active !== false };
}

function validateIdempotencyKey(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.:\-]{1,120}$/.test(value)) fail("idempotencyKey es obligatorio (máx. 120 caracteres: letras, números y _ . : -)", "idempotencyKey");
  return value;
}

function validateRedemptionRequest(body) {
  requireObject(body);
  return {
    customerId: validateId(body.customerId, "customerId"),
    rewardId: validateId(body.rewardId, "rewardId"),
    idempotencyKey: validateIdempotencyKey(body.idempotencyKey),
    saleId: body.saleId === undefined || body.saleId === null ? null : validateId(body.saleId, "saleId")
  };
}

function validateRedemptionReversalRequest(body) {
  requireObject(body);
  return { redemptionId: validateId(body.redemptionId, "redemptionId"), reason: validateReason(body.reason, "reason", true) };
}

function sanitizeActor(value) {
  const actor = typeof value === "string" ? value.replace(/[^\w .@\-]/g, "").trim().slice(0, 60) : "";
  return actor || "pos-local";
}

module.exports = {
  validateId, validateAccountRequest, validateAccrualRequest, validateReversalRequest, validateMovementQuery, sanitizeActor,
  validateRewardRequest, validateRedemptionRequest, validateRedemptionReversalRequest
};
