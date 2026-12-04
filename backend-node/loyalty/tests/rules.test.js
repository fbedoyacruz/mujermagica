const test = require("node:test");
const assert = require("node:assert/strict");
const { calculatePoints, calculateEligibleAmount, addMonths, calculateExpiration } = require("../rules");
const { validateAccrualRequest, validateReversalRequest, validateMovementQuery, validateAccountRequest, sanitizeActor } = require("../validators");
const { splitStatements } = require("../migrate");

test("1 punto por cada $1.000 y se descartan las fracciones", () => {
  const cases = [[0, 0], [999, 0], [999.99, 0], [1000, 1], [1999.99, 1], [2000, 2], [25500, 25], [1000000, 1000], ["12000.00", 12]];
  for (const [amount, points] of cases) assert.equal(calculatePoints(amount), points, `monto ${amount}`);
});

test("el monto elegible excluye premios gratuitos y valores pagados con puntos", () => {
  assert.equal(calculateEligibleAmount(50000, 20000), 30000);
  assert.equal(calculatePoints(calculateEligibleAmount(50000, 20000)), 30);
  assert.equal(calculateEligibleAmount("50000.00"), 50000);
  assert.throws(() => calculateEligibleAmount(1000, 1000.01), RangeError);
  assert.throws(() => calculatePoints(-1), RangeError);
  assert.throws(() => calculatePoints("abc"), TypeError);
});

test("la vigencia es de 12 meses de calendario con ajuste de fin de mes", () => {
  const iso = date => `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
  assert.equal(iso(calculateExpiration(new Date(2026, 0, 15, 10, 30))), "2027-1-15");
  assert.equal(iso(calculateExpiration(new Date(2024, 1, 29))), "2025-2-28");
  assert.equal(iso(addMonths(new Date(2026, 0, 31), 1)), "2026-2-28");
  assert.equal(calculateExpiration(new Date(2026, 5, 1, 10, 30)).getHours(), 10);
});

test("validadores rechazan entradas inválidas y normalizan las válidas", () => {
  assert.deepEqual(validateAccrualRequest({ sourceType: "SALE", sourceId: "sale_1" }), { sourceType: "SALE", sourceId: "sale_1", excludedAmount: 0, excludedReason: null });
  assert.equal(validateAccrualRequest({ sourceType: "SALE", sourceId: "s", excludedAmount: "5000", excludedReason: " Premio " }).excludedReason, "Premio");
  const invalid = [
    {}, null, [], { sourceType: "MANUAL", sourceId: "x" }, { sourceType: "SALE", sourceId: "" }, { sourceType: "SALE", sourceId: "a b" },
    { sourceType: "SALE", sourceId: "x", excludedAmount: -1 }, { sourceType: "SALE", sourceId: "x", excludedAmount: 10.123 },
    { sourceType: "SALE", sourceId: "x", excludedAmount: 1000 }
  ];
  for (const body of invalid) assert.throws(() => validateAccrualRequest(body), { code: "VALIDATION_ERROR" });
  assert.throws(() => validateReversalRequest({ sourceType: "SALE", sourceId: "x" }), { code: "VALIDATION_ERROR" });
  assert.throws(() => validateAccountRequest({ customerId: 5 }), { code: "VALIDATION_ERROR" });
  assert.deepEqual(validateMovementQuery({}), { limit: 50, offset: 0, type: null });
  assert.equal(validateMovementQuery({ type: "expiration" }).type, "EXPIRATION");
  for (const query of [{ limit: "0" }, { limit: "201" }, { offset: "-1" }, { type: "MANUAL" }]) {
    assert.throws(() => validateMovementQuery(query), { code: "VALIDATION_ERROR" });
  }
  assert.equal(sanitizeActor("  <script>ana  "), "scriptana");
  assert.equal(sanitizeActor(undefined), "pos-local");
});

test("no existe un tipo de fuente ni movimiento manual", () => {
  assert.throws(() => validateAccrualRequest({ sourceType: "MANUAL", sourceId: "x" }), { code: "VALIDATION_ERROR" });
  assert.throws(() => validateMovementQuery({ type: "ADJUSTMENT" }), { code: "VALIDATION_ERROR" });
});

test("el separador de migraciones conserva triggers con punto y coma interno", () => {
  const statements = splitStatements("-- comentario\nCREATE TABLE a (id INT)\n-- @@\nCREATE TRIGGER t\nIF 1 THEN SELECT 1; END IF\n-- @@\n");
  assert.equal(statements.length, 2);
  assert.match(statements[1], /END IF$/);
});
