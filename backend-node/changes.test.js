const test = require("node:test");
const assert = require("node:assert/strict");
const { applyChanges } = require("./changes");

function fakePool({ failOn } = {}) {
  const log = [];
  const conn = {
    async query(sql, params) {
      const text = String(sql).trim();
      log.push(text);
      if (failOn && failOn.test(text)) throw new Error("fallo simulado");
      if (/^SELECT/i.test(text)) return [[{ total: 0, paid: 0 }], []];
      return [{ affectedRows: 1 }, []];
    },
    release() { log.push("RELEASE"); }
  };
  conn.beginTransaction = async () => log.push("BEGIN");
  conn.commit = async () => log.push("COMMIT");
  conn.rollback = async () => log.push("ROLLBACK");
  return { log, pool: { getConnection: async () => conn } };
}

const env = { SALE_DELETE_AUTH_CODE: "secreto" };
const never = log => assert.ok(!log.some(l => /TRUNCATE|DELETE FROM \w+\s*$/i.test(l)), "no debe haber borrado masivo");

test("un upsert simple no trunca ni borra tablas completas", async () => {
  const { pool, log } = fakePool();
  await applyChanges(pool, { upserts: { providers: [{ id: "p1", nombre: "Proveedor" }] } }, "", env);
  never(log);
  assert.ok(log.includes("COMMIT"));
  assert.ok(log.some(l => /ON DUPLICATE KEY UPDATE/i.test(l)));
});

test("borrar clientes usa DELETE puntual por id", async () => {
  const { pool, log } = fakePool();
  await applyChanges(pool, { deletes: { customers: ["c1"] } }, "", env);
  never(log);
  assert.ok(log.some(l => /DELETE FROM customers WHERE .* IN \(\?\)/i.test(l)));
});

test("borrar ventas exige código de autorización", async () => {
  const { pool } = fakePool();
  await assert.rejects(applyChanges(pool, { deletes: { sales: ["s1"] } }, "mal", env), { status: 403 });
  await assert.rejects(applyChanges(pool, { deletes: { sales: ["s1"] } }, "", {}), { status: 503 });
  const ok = fakePool();
  await applyChanges(ok.pool, { deletes: { sales: ["s1"] } }, "secreto", env);
  assert.ok(ok.log.includes("COMMIT"));
});

test("rechaza colecciones e identificadores inválidos", async () => {
  const { pool } = fakePool();
  await assert.rejects(applyChanges(pool, { upserts: { users: [{ id: "x" }] } }, "", env), { status: 400 });
  await assert.rejects(applyChanges(pool, { deletes: { customers: ["a'; DROP TABLE x"] } }, "", env), { status: 400 });
  await assert.rejects(applyChanges(pool, null, "", env), { status: 400 });
});

test("ante un error hace rollback y restablece FOREIGN_KEY_CHECKS", async () => {
  const { pool, log } = fakePool({ failOn: /INSERT INTO providers/i });
  await assert.rejects(applyChanges(pool, { upserts: { providers: [{ id: "p1", nombre: "X" }] } }, "", env));
  assert.ok(log.includes("ROLLBACK"));
  assert.ok(!log.includes("COMMIT"));
  assert.ok(log.filter(l => /FOREIGN_KEY_CHECKS = 1/.test(l)).length >= 1);
  assert.equal(log[log.length - 1], "RELEASE");
});
