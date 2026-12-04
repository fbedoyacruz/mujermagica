const { createHash, timingSafeEqual } = require("node:crypto");

// Guardado por cambios: aplica solo las filas nuevas, modificadas o eliminadas que envía el front.
// No vacía ni reescribe tablas; todo ocurre en una transacción que sí puede revertirse.

const COLLECTIONS = [
  "providers", "customers", "products", "services", "legacyDebts", "sales",
  "customerCredits", "customerPayments", "purchases", "movements", "investmentMovements"
];
const MAX_AMOUNT = 9999999999.99;
const ID_PATTERN = /^[A-Za-z0-9_.:\-]{1,50}$/;
const bad = message => Object.assign(new Error(message), { status: 400 });
const date = value => new Date(value);

function normalize(changes) {
  if (!changes || typeof changes !== "object" || Array.isArray(changes)) throw bad("El cuerpo de cambios no es válido.");
  const result = { upserts: {}, deletes: {} };
  for (const [section, kind] of [["upserts", "object"], ["deletes", "id"]]) {
    const source = changes[section] === undefined ? {} : changes[section];
    if (!source || typeof source !== "object" || Array.isArray(source)) throw bad(`"${section}" no es válido.`);
    for (const key of Object.keys(source)) if (!COLLECTIONS.includes(key)) throw bad(`Colección desconocida: ${key}.`);
    for (const key of COLLECTIONS) {
      const list = source[key] === undefined ? [] : source[key];
      if (!Array.isArray(list)) throw bad(`"${section}.${key}" debe ser una lista.`);
      for (const entry of list) {
        const id = kind === "object" ? entry && entry.id : entry;
        if (kind === "object" && (!entry || typeof entry !== "object")) throw bad(`Registro inválido en ${key}.`);
        if (typeof id !== "string" || !ID_PATTERN.test(id)) throw bad(`Identificador inválido en ${key}.`);
      }
      result[section][key] = list;
    }
  }
  return result;
}

function authorizeSaleDeletion(env, authorizationCode) {
  const configuredCode = env.SALE_DELETE_AUTH_CODE;
  if (typeof configuredCode !== "string" || !/^[A-Za-z0-9]{1,128}$/.test(configuredCode)) {
    throw Object.assign(new Error("La eliminación de ventas no tiene un código de autorización configurado en el backend."), { status: 503 });
  }
  const validFormat = typeof authorizationCode === "string" && /^[A-Za-z0-9]{1,128}$/.test(authorizationCode);
  const expectedHash = createHash("sha256").update(configuredCode).digest();
  const suppliedHash = createHash("sha256").update(validFormat ? authorizationCode : "").digest();
  if (!validFormat || !timingSafeEqual(expectedHash, suppliedHash)) {
    throw Object.assign(new Error("Código de autorización incorrecto. No se eliminó la venta."), { status: 403 });
  }
}

async function upsert(conn, table, columns, values) {
  const updates = columns.filter(column => column !== "id").map(column => `${column} = VALUES(${column})`).join(", ");
  await conn.query(
    `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")}) ON DUPLICATE KEY UPDATE ${updates}`,
    values
  );
}

async function removeByIds(conn, table, column, ids) {
  if (ids.length > 0) await conn.query(`DELETE FROM ${table} WHERE ${column} IN (?)`, [ids]);
}

async function applyDeletes(conn, deletes) {
  const saleIds = deletes.sales;
  await removeByIds(conn, "sale_items", "sale_id", saleIds);
  await removeByIds(conn, "sale_service_items", "sale_id", saleIds);
  await removeByIds(conn, "sale_legacy_payments", "sale_id", saleIds);
  await removeByIds(conn, "customer_payments", "id", deletes.customerPayments);
  await removeByIds(conn, "customer_credits", "id", deletes.customerCredits);
  await removeByIds(conn, "sales", "id", saleIds);
  await removeByIds(conn, "purchase_items", "purchase_id", deletes.purchases);
  await removeByIds(conn, "purchases", "id", deletes.purchases);
  await removeByIds(conn, "legacy_debts", "id", deletes.legacyDebts);
  await removeByIds(conn, "movements", "id", deletes.movements);
  await removeByIds(conn, "investment_movements", "id", deletes.investmentMovements);
  await removeByIds(conn, "products", "id", deletes.products);
  await removeByIds(conn, "services", "id", deletes.services);
  await removeByIds(conn, "customers", "id", deletes.customers);
  await removeByIds(conn, "providers", "id", deletes.providers);
}

async function validateInvestment(conn, movements) {
  if (movements.length === 0) return;
  for (const movement of movements) {
    if (!["inicial", "entrada"].includes(movement.tipo) || !Number.isFinite(date(movement.fecha).getTime()) ||
        !Number.isFinite(Number(movement.monto)) || Number(movement.monto) < 0 || Number(movement.monto) > MAX_AMOUNT) {
      throw bad("Los movimientos de inversión no son válidos.");
    }
  }
  const ids = movements.map(movement => movement.id);
  const [[row]] = await conn.query("SELECT COUNT(*) AS total FROM investment_movements WHERE tipo = 'inicial' AND id NOT IN (?)", [ids]);
  const initial = Number(row.total) + movements.filter(movement => movement.tipo === "inicial").length;
  if (initial > 1 || (movements.some(movement => movement.tipo === "entrada") && initial === 0)) {
    throw bad("Los movimientos de inversión no son válidos.");
  }
}

async function findDebt(conn, upserted, id) {
  if (upserted.has(id)) return upserted.get(id);
  const [[row]] = await conn.query("SELECT id, customer_id AS customerId, monto FROM legacy_debts WHERE id = ?", [id]);
  return row || null;
}

async function validateLegacyDebts(conn, up) {
  const debtsById = new Map(up.legacyDebts.map(debt => [debt.id, debt]));
  const customerIds = new Set(up.customers.map(customer => customer.id));
  const seenCustomers = new Set();
  const invalid = () => bad("La cartera antigua tiene un cliente, saldo o abono inválido.");
  for (const debt of up.legacyDebts) {
    const amount = Number(debt.monto);
    if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_AMOUNT || seenCustomers.has(debt.customerId)) throw invalid();
    seenCustomers.add(debt.customerId);
    let customerExists = customerIds.has(debt.customerId);
    if (!customerExists) {
      const [rows] = await conn.query("SELECT id FROM customers WHERE id = ?", [debt.customerId]);
      customerExists = rows.length > 0;
    }
    const [duplicates] = await conn.query("SELECT id FROM legacy_debts WHERE customer_id = ? AND id <> ?", [debt.customerId, debt.id]);
    if (!customerExists || duplicates.length > 0) throw invalid();
  }

  const salePayments = new Map();
  for (const sale of up.sales) {
    const paidDebts = new Set();
    for (const item of (sale.items || []).filter(entry => !["servicio", "cartera_antigua"].includes(entry.tipo))) {
      if (item.costoCompra != null && (!Number.isFinite(Number(item.costoCompra)) || Number(item.costoCompra) < 0)) {
        throw bad("El costo de compra de un producto vendido no es válido.");
      }
      const discountType = item.descuentoTipo ?? "fijo";
      const discountValue = Number(item.descuentoValor ?? 0);
      const maxDiscount = discountType === "porcentaje" ? 100 : Number(item.precio);
      if (!["fijo", "porcentaje"].includes(discountType) || !Number.isFinite(discountValue) || discountValue < 0 || !Number.isFinite(maxDiscount) || maxDiscount < 0 || discountValue > maxDiscount) {
        throw bad("El descuento de un producto no es válido.");
      }
    }
    for (const item of (sale.items || []).filter(entry => entry.tipo === "cartera_antigua")) {
      const debt = await findDebt(conn, debtsById, item.debtId);
      if (!debt || paidDebts.has(item.debtId) || sale.clienteId !== (debt.customerId) || sale.metodoPago === "Credito" || item.cantidad !== 1 ||
          !Number.isFinite(Number(item.precio)) || Number(item.precio) <= 0 || !Number.isFinite(Number(item.saldoAnterior)) ||
          !Number.isFinite(Number(item.saldoPosterior)) || Number(item.saldoPosterior) < 0 ||
          Math.abs(Number(item.saldoAnterior) - Number(item.saldoPosterior) - Number(item.precio)) > 0.001) {
        throw bad("El abono de cartera antigua no es válido.");
      }
      paidDebts.add(item.debtId);
      salePayments.set(item.debtId, (salePayments.get(item.debtId) || 0) + Number(item.precio));
    }
  }

  const affected = new Set([...debtsById.keys(), ...salePayments.keys()]);
  const upsertedSaleIds = up.sales.map(sale => sale.id);
  for (const debtId of affected) {
    const debt = await findDebt(conn, debtsById, debtId);
    const [[row]] = await conn.query(
      `SELECT COALESCE(SUM(precio), 0) AS paid FROM sale_legacy_payments WHERE debt_id = ?${upsertedSaleIds.length ? " AND sale_id NOT IN (?)" : ""}`,
      upsertedSaleIds.length ? [debtId, upsertedSaleIds] : [debtId]
    );
    if (Number(row.paid) + (salePayments.get(debtId) || 0) > Number(debt.monto) + 0.001) throw invalid();
  }
}

async function writeUpserts(conn, up) {
  for (const p of up.providers) {
    await upsert(conn, "providers", ["id", "nombre", "contacto", "telefono", "email", "activo"],
      [p.id, p.nombre, p.contacto || null, p.telefono || null, p.email || null, p.activo !== false]);
  }
  for (const c of up.customers) {
    await upsert(conn, "customers", ["id", "nombre", "documento", "telefono", "correo", "fecha_nacimiento"],
      [c.id, c.nombre, c.documento || null, c.telefono || null, c.correo || null, c.fechaNacimiento || null]);
  }
  for (const p of up.products) {
    await upsert(conn, "products",
      ["id", "nombre", "categoria", "marca", "precio_venta_detal", "precio_venta_mayorista", "precio_compra", "stock_actual", "stock_minimo", "proveedor_id", "imagen", "activo", "codigo_barras"],
      [p.id, p.nombre, p.categoria || null, p.marca || null, p.precioVentaDetal || 0, p.precioVentaMayorista ?? null, p.precioCompra || 0, p.stockActual || 0, p.stockMinimo || 0, p.proveedor || null, p.imagen || null, p.activo !== false, p.codigoBarras?.trim() || null]);
  }
  for (const s of up.services) {
    await upsert(conn, "services", ["id", "nombre", "precio_sugerido", "costo_sugerido", "activo"],
      [s.id, s.nombre, s.precioSugerido ?? null, s.costoSugerido ?? null, s.activo !== false]);
  }
  for (const d of up.legacyDebts) {
    await upsert(conn, "legacy_debts", ["id", "customer_id", "monto", "fecha"], [d.id, d.customerId, d.monto, date(d.fecha)]);
  }

  const saleIds = up.sales.map(sale => sale.id);
  await removeByIds(conn, "sale_items", "sale_id", saleIds);
  await removeByIds(conn, "sale_service_items", "sale_id", saleIds);
  await removeByIds(conn, "sale_legacy_payments", "sale_id", saleIds);
  for (const s of up.sales) {
    await upsert(conn, "sales",
      ["id", "fecha", "cliente_id", "subtotal", "iva", "total", "metodo_pago", "comision_porcentaje", "comision_valor", "neto_recibido", "comision_entidad_porcentaje", "comision_entidad_valor"],
      [s.id, date(s.fecha), s.clienteId || null, s.subtotal || 0, s.iva || 0, s.total || 0, s.metodoPago || null, s.comisionPorcentaje ?? null, s.comisionValor || 0, s.netoRecibido ?? s.total ?? 0,
        s.comisionEntidadPorcentaje ?? (s.metodoPago === "QR" ? s.comisionPorcentaje ?? null : null), s.comisionEntidadValor ?? (s.metodoPago === "QR" ? s.comisionValor || 0 : 0)]);
    for (const item of s.items || []) {
      if (item.tipo === "cartera_antigua") {
        await conn.query("INSERT INTO sale_legacy_payments (sale_id, debt_id, precio, saldo_anterior, saldo_posterior, observaciones) VALUES (?, ?, ?, ?, ?, ?)",
          [s.id, item.debtId, item.precio, item.saldoAnterior, item.saldoPosterior, item.observaciones || null]);
      } else if (item.tipo === "servicio") {
        await conn.query("INSERT INTO sale_service_items (sale_id, service_id, nombre, cantidad, precio, costo, observaciones) VALUES (?, ?, ?, ?, ?, ?, ?)",
          [s.id, item.serviceId, item.nombre, item.cantidad, item.precio, item.costo ?? null, item.observaciones || null]);
      } else {
        await conn.query("INSERT INTO sale_items (sale_id, product_id, cantidad, precio, stock_descontado, descuento_tipo, descuento_valor, costo_compra) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          [s.id, item.productId, item.cantidad, item.precio, item.stockDescontado !== false, item.descuentoTipo ?? "fijo", item.descuentoValor ?? 0, item.costoCompra ?? null]);
      }
    }
  }

  for (const c of up.customerCredits) {
    await upsert(conn, "customer_credits", ["id", "sale_id", "customer_id", "monto", "fecha"], [c.id, c.saleId, c.customerId, c.monto, date(c.fecha)]);
  }
  for (const p of up.customerPayments) {
    await upsert(conn, "customer_payments",
      ["id", "credit_id", "monto", "fecha", "metodo_pago", "observaciones", "comision_porcentaje", "comision_valor", "comision_entidad_porcentaje", "comision_entidad_valor", "monto_cobrado", "neto_recibido", "saldo_anterior", "saldo_posterior"],
      [p.id, p.creditId, p.monto, date(p.fecha), p.metodoPago, p.observaciones || null, p.comisionPorcentaje ?? null, p.comisionValor || 0, p.comisionEntidadPorcentaje ?? null, p.comisionEntidadValor || 0, p.montoCobrado ?? p.monto, p.netoRecibido ?? p.monto, p.saldoAnterior ?? null, p.saldoPosterior ?? null]);
  }

  const purchaseIds = up.purchases.map(purchase => purchase.id);
  await removeByIds(conn, "purchase_items", "purchase_id", purchaseIds);
  for (const p of up.purchases) {
    await upsert(conn, "purchases", ["id", "fecha", "proveedor_id", "iva", "total", "observaciones"],
      [p.id, date(p.fecha), p.proveedorId || null, p.iva || 0, p.total || 0, p.observaciones || null]);
    for (const item of p.items || []) {
      await conn.query("INSERT INTO purchase_items (purchase_id, product_id, cantidad, costo) VALUES (?, ?, ?, ?)", [p.id, item.productId, item.cantidad, item.costo]);
    }
  }
  for (const m of up.movements) {
    await upsert(conn, "movements", ["id", "fecha", "usuario", "tipo_movimiento", "cantidad", "producto_id", "proveedor_id", "cliente_id", "documento"],
      [m.id, date(m.fecha), m.usuario || null, m.tipoMovimiento || null, m.cantidad || 0, m.productoId || null, m.proveedorId || null, m.clienteId || null, m.documento || null]);
  }
  for (const m of up.investmentMovements) {
    await upsert(conn, "investment_movements", ["id", "fecha", "tipo", "monto", "product_id"], [m.id, date(m.fecha), m.tipo, m.monto, m.productId || null]);
  }
}

async function applyChanges(pool, changes, authorizationCode, env = process.env) {
  const { upserts, deletes } = normalize(changes);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    if (deletes.sales.length > 0) authorizeSaleDeletion(env, authorizationCode);
    await conn.query("SET FOREIGN_KEY_CHECKS = 0");
    await applyDeletes(conn, deletes);
    await validateInvestment(conn, upserts.investmentMovements);
    await validateLegacyDebts(conn, upserts);
    await writeUpserts(conn, upserts);
    await conn.query("SET FOREIGN_KEY_CHECKS = 1");
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    await conn.query("SET FOREIGN_KEY_CHECKS = 1").catch(() => {});
    conn.release();
  }
}

module.exports = { applyChanges, COLLECTIONS };
