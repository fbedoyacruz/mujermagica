const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const os = require("node:os");
const { createBackup } = require("./backup");

const html = fs.readFileSync(path.join(__dirname, "../Fuentes/sistema-completo.html"), "utf8");
const script = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(match => match[1]).filter(Boolean).join("\n");
const serviceItem = { tipo: "servicio", serviceId: "service_1", nombre: "Alisado", cantidad: 1, precio: 180000, costo: 30000, observaciones: "Cabello largo" };

test("respaldo diario genera SQL completo una sola vez sin exponer credenciales en argumentos", async context => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pos-backup-test-"));
  context.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
  let dumpCount = 0;
  let credentialsFile;
  const execFile = async (command, args) => {
    if (command === "icacls.exe") return;
    dumpCount++;
    assert.equal(args.some(argument => argument.includes("FakePassword9")), false);
    assert.ok(args.includes("--lock-all-tables"));
    assert.ok(args[0].startsWith("--defaults-file="));
    credentialsFile = args[0].slice("--defaults-file=".length);
    assert.match(await fs.promises.readFile(credentialsFile, "utf8"), /password="FakePassword9"/);
    const target = args.find(argument => argument.startsWith("--result-file=")).slice("--result-file=".length);
    await fs.promises.writeFile(target, "-- MySQL dump\nCREATE TABLE ejemplo (id INT);\n-- Dump completed on 2026-11-02 18:00:00\n");
  };
  const options = { env: { DB_NAME: "test_pos", DB_PASSWORD: "FakePassword9" }, outputDirectory: directory, now: new Date(2026, 10, 2, 18, 0, 0), daily: true, execFile };
  const first = await createBackup(options);
  assert.equal(first.skipped, false);
  assert.ok(first.bytes > 0);
  assert.match(path.basename(first.file), /^test_pos-diario-2026-11-02_180000-.*\.sql$/);
  assert.equal(fs.existsSync(credentialsFile), false);
  const second = await createBackup(options);
  assert.equal(second.skipped, true);
  assert.equal(dumpCount, 1);
  assert.equal((await fs.promises.readdir(directory)).length, 1);
});

test("respaldo fallido o incompleto no publica SQL parcial ni elimina respaldos anteriores", async context => {
  for (const fail of [true, false]) {
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pos-backup-fail-"));
    context.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
    await fs.promises.writeFile(path.join(directory, "anterior.sql"), "Respaldo anterior");
    let credentialsFile;
    await assert.rejects(createBackup({ outputDirectory: directory, execFile: async (command, args) => {
      if (command === "icacls.exe") return;
      credentialsFile = args[0].slice("--defaults-file=".length);
      const target = args.find(argument => argument.startsWith("--result-file=")).slice("--result-file=".length);
      await fs.promises.writeFile(target, "SQL incompleto");
      if (fail) throw new Error("Fallo simulado de mysqldump");
    } }));
    assert.equal(fs.existsSync(credentialsFile), false);
    assert.deepEqual(await fs.promises.readdir(directory), ["anterior.sql"]);
  }
});

function fixture() {
  return {
    products: [{ id: "product_1", nombre: "Shampoo", categoria: "Capilar", stockActual: 10, stockMinimo: 2, precioCompra: 10000, precioVentaDetal: 20000, precioVentaMayorista: 15000 }],
    services: [{ id: "service_1", nombre: "Alisado nuevo", precioSugerido: 200000, costoSugerido: null, activo: true }],
    providers: [], customers: [], purchases: [], movements: [], sales: [], customerCredits: [], customerPayments: []
  };
}

function frontend(state = fixture(), elements = {}) {
  const context = vm.createContext({
    fixture: state, console, Intl, Date,
    window: { tailwind: {} },
    confirm: () => true,
    document: { getElementById: id => elements[id] || (id === "toastHost" ? null : ({ value: id === "metodoSelect" ? "Efectivo" : "", setAttribute: () => {} })) },
    localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout: () => {}, setInterval: () => {}
  });
  new vm.Script(script);
  vm.runInContext(script.slice(0, script.indexOf("    // ==================== EVENTOS")), context);
  vm.runInContext("db = fixture; renderView = () => {}; updateCartBadge = () => {}; cerrarModal = () => {};", context);
  return context;
}

function saleDeletionFrontend(state, code = "AdminTest9") {
  const handlers = {};
  const elements = {
    modalContent: { innerHTML: "" }, modalBackdrop: { classList: { add: () => {} } },
    saleDeletionForm: { addEventListener: (event, handler) => { handlers[event] = handler; } },
    saleDeletionCode: { value: code, disabled: false, focus: () => {} },
    saleDeletionError: { textContent: "" }, confirmSaleDeletion: { disabled: false }, cancelSaleDeletion: { disabled: false }
  };
  return { app: frontend(state, elements), elements, handlers };
}

function creditPaymentFrontend(state) {
  const elements = {
    modalContent: { innerHTML: "", appendChild: element => { elements.receiptMarkup = element.innerHTML; } },
    modalBackdrop: { classList: { add: () => {} } },
    thermalPrintRoot: { innerHTML: "" }
  };
  const app = frontend(state, elements);
  app.document.createElement = () => ({ className: "", innerHTML: "" });
  return { app, elements };
}

function backend(pool, env = {}) {
  const context = vm.createContext({ require: name => name === "./db" ? pool : require(name), process: { env }, module: { exports: {} }, Date, Map });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "state.js"), "utf8"), context);
  return context.module.exports;
}

test("fecha de nacimiento persiste como fecha civil y admite clientes antiguos", async () => {
  const inserts = [];
  const conn = { query: async (sql, values) => { if (sql.startsWith("INSERT INTO customers ")) inserts.push(values); return [[]]; }, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {} };
  const store = backend({
    getConnection: async () => conn,
    query: async sql => {
      if (sql.includes("FROM customers")) {
        assert.match(sql, /DATE_FORMAT\(fecha_nacimiento, '%Y-%m-%d'\) AS fechaNacimiento/);
        return [[{ id: "customer_1", nombre: "Ana", fechaNacimiento: "1990-12-31" }]];
      }
      return [[]];
    }
  });
  const state = fixture();
  state.customers = [{ id: "customer_1", nombre: "Ana", fechaNacimiento: "1990-12-31" }, { id: "customer_2", nombre: "Luisa" }];
  await store.replaceState(state);
  assert.equal(inserts[0][5], "1990-12-31");
  assert.equal(inserts[1][5], null);
  assert.equal((await store.getState()).customers[0].fechaNacimiento, "1990-12-31");
  assert.match(html, /id="customerBirthDate"/);
});

test("migración de nacimiento agrega la columna solo si falta", async () => {
  for (const missing of [true, false]) {
    const queries = [];
    const conn = { query: async sql => { queries.push(sql); return sql.startsWith("SHOW COLUMNS") ? [missing ? [] : [{ Field: "existing" }]] : [[]]; }, release: () => {} };
    const pool = { getConnection: async () => conn };
    const context = vm.createContext({ require: name => name === "./db" ? pool : require(name), module: { exports: {} }, __dirname });
    vm.runInContext(fs.readFileSync(path.join(__dirname, "schema.js"), "utf8"), context);
    await context.module.exports();
    assert.equal(queries.filter(sql => sql === "ALTER TABLE customers ADD COLUMN fecha_nacimiento DATE NULL").length, missing ? 1 : 0);
    assert.equal(queries.filter(sql => sql === "ALTER TABLE products ADD COLUMN codigo_barras VARCHAR(100) NULL").length, missing ? 1 : 0);
    assert.equal(queries.filter(sql => sql === "ALTER TABLE products ADD UNIQUE KEY uq_products_codigo_barras (codigo_barras)").length, 1);
    assert.equal(queries.filter(sql => sql === "ALTER TABLE sales ADD COLUMN comision_porcentaje DECIMAL(5,2) NULL").length, missing ? 1 : 0);
    assert.equal(queries.filter(sql => sql === "ALTER TABLE sales ADD COLUMN comision_valor DECIMAL(12,2) NOT NULL DEFAULT 0").length, missing ? 1 : 0);
    assert.equal(queries.filter(sql => sql === "ALTER TABLE sales ADD COLUMN neto_recibido DECIMAL(12,2) NULL").length, missing ? 1 : 0);
    for (const column of ["saldo_anterior", "saldo_posterior"]) {
      assert.equal(queries.filter(sql => sql === `ALTER TABLE customer_payments ADD COLUMN ${column} DECIMAL(12,2) NULL`).length, missing ? 1 : 0);
    }
    assert.equal(queries.filter(sql => sql === "ALTER TABLE sale_items ADD COLUMN costo_compra DECIMAL(12,2) NULL").length, missing ? 1 : 0);
  }
});

test("editar nacimiento revierte un fallo de guardado y permite reintentar", async () => {
  const state = fixture();
  state.customers = [{ id: "customer_1", nombre: "Ana", documento: "123", fechaNacimiento: null }];
  const handlers = {};
  const elements = {
    modalContent: { appendChild: () => {} }, modalBackdrop: { classList: { add: () => {} } },
    btnCancelCustomer: { addEventListener: () => {} }, customerForm: { addEventListener: (event, handler) => { handlers[event] = handler; } },
    customerName: { value: "Ana" }, customerDoc: { value: "123" }, customerPhone: { value: "" }, customerEmail: { value: "" }, customerBirthDate: { value: "1990-05-10" }
  };
  const app = frontend(state, elements);
  app.document.createElement = () => ({});
  app.showEditCustomerModal("customer_1");
  vm.runInContext("saveDB = async () => false;", app);
  await handlers.submit({ preventDefault: () => {} });
  assert.equal(vm.runInContext("db.customers[0].fechaNacimiento", app), null);
  vm.runInContext("saveDB = async () => true;", app);
  await handlers.submit({ preventDefault: () => {} });
  assert.equal(vm.runInContext("db.customers[0].fechaNacimiento", app), "1990-05-10");
  elements.customerBirthDate.value = "2999-05-10";
  await handlers.submit({ preventDefault: () => {} });
  assert.equal(vm.runInContext("db.customers[0].fechaNacimiento", app), "1990-05-10");
});

test("cumpleaños incluye hoy y siete días, cruza el año e ignora fechas inválidas", () => {
  const app = frontend();
  const customers = [
    { id: "today", nombre: "Ana", fechaNacimiento: "1990-12-29" },
    { id: "nextYear", nombre: "Luisa", fechaNacimiento: "1985-01-05" },
    { id: "outside", nombre: "Fuera", fechaNacimiento: "1985-01-06" },
    { id: "past", nombre: "Pasado", fechaNacimiento: "1985-12-28" },
    { id: "empty", nombre: "Sin fecha" },
    { id: "invalid", nombre: "Inválida", fechaNacimiento: "2000-02-30" },
    { id: "future", nombre: "Futura", fechaNacimiento: "2027-01-01" }
  ];
  const alerts = app.getUpcomingBirthdays(customers, new Date(2026, 11, 29));
  assert.deepEqual(Array.from(alerts, alert => [alert.customerId, alert.daysUntil]), [["today", 0], ["nextYear", 7]]);
  assert.equal(alerts[1].fecha, "2027-01-05");
  const leapCustomer = [{ id: "leap", nombre: "Bisiesto", fechaNacimiento: "2000-02-29" }];
  assert.equal(app.getUpcomingBirthdays(leapCustomer, new Date(2027, 1, 28))[0].daysUntil, 0);
  assert.equal(app.getUpcomingBirthdays(leapCustomer, new Date(2028, 1, 28))[0].daysUntil, 1);
});

test("cumpleaños se revisa una vez al día y no repite aviso al recargar", () => {
  const state = fixture();
  state.customers = [{ id: "birthday_1", nombre: "Ana", fechaNacimiento: "1990-12-31" }];
  const badge = {};
  const writes = [];
  const storage = new Map();
  const app = frontend(state, { birthdayCount: badge });
  app.localStorage = { getItem: key => storage.get(key), setItem: (key, value) => { storage.set(key, value); writes.push(value); } };
  assert.equal(app.revisarCumpleanos(new Date(2026, 11, 29)), true);
  assert.equal(badge.textContent, 1);
  assert.equal(app.revisarCumpleanos(new Date(2026, 11, 29)), false);
  app.revisarCumpleanos(new Date(2026, 11, 29), true);
  assert.equal(writes.length, 1);
  const reloaded = frontend(state);
  reloaded.localStorage = app.localStorage;
  reloaded.revisarCumpleanos(new Date(2026, 11, 29));
  assert.equal(writes.length, 1);
  app.revisarCumpleanos(new Date(2026, 11, 30));
  assert.equal(writes.length, 2);
  assert.match(app.renderBirthdayAlerts(), /openBirthdayCustomer\('birthday_1'\)/);
  assert.match(app.renderClientes(state), /31\/12\/1990/);
  assert.match(app.renderClientes(state), /Cumpleaños de Ana/);
});

test("ventas mixtas separan ingresos y omiten ganancias de servicios sin costo", () => {
  const state = fixture();
  state.sales = [{ total: 250000, items: [
    { productId: "product_1", cantidad: 1, precio: 20000 }, serviceItem,
    { ...serviceItem, serviceId: "service_2", nombre: "Henna", precio: 50000, costo: null }
  ] }];
  const app = frontend(state);
  const metrics = app.calcularMetricasGenerales(state.sales);
  assert.equal(metrics.totalVentas, 250000);
  assert.equal(metrics.ingresosProductos, 20000);
  assert.equal(metrics.ingresosServicios, 230000);
  assert.equal(metrics.totalCostoProductos, 10000);
  assert.equal(metrics.gananciaProductos, 10000);
  assert.equal(metrics.gananciaBruta, 160000);
  assert.equal(metrics.serviciosSinCosto, 1);
  assert.equal(metrics.margenPromedio, 80);
  assert.equal(app.productosMasVendidos(state.sales).length, 1);
  assert.equal(app.ventasPorCategoria(state.sales).length, 1);
  state.sales[0].items[2].costo = 0;
  assert.equal(app.calcularMetricasGenerales(state.sales).gananciaBruta, 210000);
});

test("cobro mixto guarda el precio acordado y solo descuenta productos", async () => {
  const state = fixture();
  const app = frontend(state);
  app.cartFixture = [{ productId: "product_1", cantidad: 2, precio: 20000 }, { ...serviceItem }];
  vm.runInContext("appState.cart = cartFixture; saveDB = async () => true;", app);
  await app.confirmarVenta();
  assert.equal(state.products[0].stockActual, 8);
  assert.equal(state.sales[0].total, 220000);
  assert.equal(state.sales[0].items[1].nombre, "Alisado");
  assert.equal(state.sales[0].items[1].precio, 180000);
  assert.equal(state.sales[0].items[1].observaciones, "Cabello largo");
  assert.equal(vm.runInContext("appState.cart.length", app), 0);
});

test("venta sin cliente asigna el cliente Default a la factura", async () => {
  const state = fixture();
  const elements = {
    clienteSelect: { value: "" }, metodoSelect: { value: "Efectivo" },
    modalContent: { innerHTML: "", appendChild: element => { elements.invoiceMarkup = element.innerHTML; } },
    modalBackdrop: { classList: { add: () => {} } }, thermalPrintRoot: { innerHTML: "" }
  };
  const app = frontend(state, elements);
  app.document.createElement = () => ({ className: "", innerHTML: "" });
  app.cartFixture = [{ productId: "product_1", cantidad: 1, precio: 20000 }];
  vm.runInContext("appState.cart = cartFixture; saveDB = async () => true;", app);

  await app.confirmarVenta();

  assert.equal(state.sales[0].clienteId, "22222222");
  app.verFactura(state.sales[0].id);
  assert.match(elements.invoiceMarkup, /CLIENTE: Default/);
  assert.match(elements.thermalPrintRoot.innerHTML, /Default/);
});

test("POS usa tarifas por modalidad y separa el mismo producto por precio", () => {
  const state = fixture();
  const app = frontend(state);
  vm.runInContext('setPosTab("productos")', app);
  assert.equal(vm.runInContext("getPosPriceMode()", app), "detal");
  assert.equal(vm.runInContext("getProductSalePrice(fixture.products[0])", app), 20000);

  vm.runInContext(`
    appState.cart = [];
    addToCartQty("product_1", "Shampoo", 20000);
    setPosTab("mayorista");
    addToCartQty("product_1", "Shampoo", 15000);
  `, app);

  const cart = JSON.parse(vm.runInContext("JSON.stringify(appState.cart)", app));
  assert.deepEqual(cart.map(item => [item.precio, item.tipoPrecio]), [[20000, "detal"], [15000, "mayorista"]]);
  assert.equal(vm.runInContext("getProductSalePrice(fixture.products[0])", app), 15000);

  state.products[0].precioVentaMayorista = null;
  const missingWholesalePrice = vm.runInContext("getProductSalePrice(fixture.products[0])", app);
  vm.runInContext(`addToCartQty("product_1", "Shampoo", ${Number(missingWholesalePrice)})`, app);
  assert.equal(vm.runInContext("appState.cart.length", app), 2);
});

test("POS bloquea productos sin stock al agregar, cambiar cantidad y facturar", async () => {
  const state = fixture();
  state.products[0].codigoBarras = "165840";
  state.products[0].stockActual = 1;
  const messages = [];
  const elements = {
    "qty-product_1": { value: "1" },
    "cart-qty-0": { value: "1" },
    toastHost: { appendChild: element => messages.push(element.textContent) }
  };
  const app = frontend(state, elements);
  app.document.createElement = () => ({ className: "", textContent: "", remove: () => {} });

  app.addToCartQty("product_1", "Shampoo", 20000, "detal");
  assert.equal(vm.runInContext("appState.cart.length", app), 1);
  app.addToCartQty("product_1", "Shampoo", 20000, "detal");
  assert.equal(vm.runInContext("appState.cart[0].cantidad", app), 1);

  app.setPosTab("mayorista");
  app.procesarCodigoBarras("165840");
  assert.equal(vm.runInContext("appState.cart.length", app), 1);
  app.updateCartQuantity(0, 2);
  assert.equal(vm.runInContext("appState.cart[0].cantidad", app), 1);
  assert.equal(elements["cart-qty-0"].value, 1);

  state.products[0].stockActual = 0;
  await app.confirmarVenta();
  assert.equal(state.sales.length, 0);
  assert.equal(vm.runInContext("appState.cart.length", app), 1);
  assert.ok(messages.some(message => message.includes("no hay stock disponible")));
  assert.ok(messages.some(message => message.includes("Disponible: 1")));
  assert.ok(messages.some(message => message.includes("Revisa el carrito antes de facturar")));
});

test("lector de barras agrega por código, conserva ceros iniciales y respeta stock/modalidad", () => {
  const state = fixture();
  state.products[0].codigoBarras = "165840";
  state.products[0].stockActual = 2;
  const scanner = { value: "165840" };
  const app = frontend(state, { barcodeScannerInput: scanner });
  const pos = app.renderPOS(state);
  const catalog = app.renderProductos(state);
  assert.match(pos, /id="barcodeScannerInput"/);
  assert.match(pos, /handleBarcodeScanner\(event\)/);
  assert.match(catalog, /Código de barras/);
  assert.match(html, /id="productBarcode"/);

  let prevented = false;
  app.handleBarcodeScanner({ key: "Enter", preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(scanner.value, "");
  assert.equal(state.products[0].codigoBarras, "165840");
  assert.equal(vm.runInContext("appState.cart[0].productId", app), "product_1");
  assert.equal(vm.runInContext("appState.cart[0].cantidad", app), 1);

  app.procesarCodigoBarras("165840");
  assert.equal(vm.runInContext("appState.cart[0].cantidad", app), 2);
  app.procesarCodigoBarras("165840");
  assert.equal(vm.runInContext("appState.cart[0].cantidad", app), 2);

  const wholesaleState = fixture();
  wholesaleState.products[0].codigoBarras = "165840";
  wholesaleState.products[0].precioVentaMayorista = null;
  const wholesaleApp = frontend(wholesaleState);
  wholesaleApp.setPosTab("mayorista");
  wholesaleApp.procesarCodigoBarras("165840");
  assert.equal(vm.runInContext("appState.cart.length", wholesaleApp), 0);
});

test("métodos de pago conservan los valores existentes e incluyen opciones adicionales", () => {
  const app = frontend();
  const methods = JSON.parse(vm.runInContext("JSON.stringify(paymentMethods)", app));
  assert.deepEqual(methods.map(method => method.value), [
    "Efectivo", "Tarjeta", "Tarjeta débito", "Transferencia", "Nequi Andrea", "Nequi Emmanuel", "Bancolombia", "Daviplata", "QR", "SisteCredito", "Addi", "Otro", "Credito"
  ]);
  for (const method of ["Nequi Andrea", "Nequi Emmanuel", "Bancolombia"]) {
    assert.equal(vm.runInContext(`commissionPaymentMethods.has("${method}")`, app), false);
    assert.deepEqual(JSON.parse(vm.runInContext(`JSON.stringify(calcularComisionEntidad("${method}", 20000, 3, 600))`, app)), { porcentaje: null, valor: 0 });
  }
});

test("selector de comisión se requiere para tarjetas, QR, SisteCrédito y Addi", () => {
  assert.match(script, /id="metodoSelect" onchange="actualizarCampoComision\(\); actualizarCamposCredito\(\); actualizarAbonoInicial\(true\)"/);
  const commissionGroup = { hidden: true, classList: { toggle: (className, hidden) => { commissionGroup.hidden = hidden; } } };
  const commissionSelect = { required: false, value: "" };
  const commissionAmountRow = { dataset: { base: "20000" }, hidden: true, classList: { toggle: (className, hidden) => { commissionAmountRow.hidden = hidden; } } };
  const entityFeeRow = { hidden: true, classList: { toggle: (className, hidden) => { entityFeeRow.hidden = hidden; } } };
  const netReceivedRow = { hidden: true, classList: { toggle: (className, hidden) => { netReceivedRow.hidden = hidden; } } };
  const methodSelect = { value: "Tarjeta" };
  const elements = {
    metodoSelect: methodSelect,
    commissionGroup,
    commissionSelect,
    commissionAmountRow,
    entityFeeRow,
    netReceivedRow,
    commissionAmountLabel: { textContent: "" },
    commissionAmountValue: { textContent: "" },
    entityFeeLabel: { textContent: "" },
    entityFeeValue: { textContent: "" },
    checkoutTotal: { textContent: "" },
    netReceivedValue: { textContent: "" }
  };
  const app = frontend(fixture(), elements);

  app.actualizarCampoComision();
  assert.equal(commissionGroup.hidden, false);
  assert.equal(commissionSelect.required, true);
  assert.deepEqual(JSON.parse(vm.runInContext("JSON.stringify(commissionRates)", app)), [1.5, 2, 3, 4, 5]);

  for (const method of ["Tarjeta débito", "QR", "SisteCredito", "Addi"]) {
    methodSelect.value = method;
    app.actualizarCampoComision();
    assert.equal(commissionGroup.hidden, false);
    assert.equal(commissionSelect.required, true);
  }
  methodSelect.value = "Tarjeta";
  commissionSelect.value = "3";
  app.actualizarResumenComision();
  assert.equal(commissionAmountRow.hidden, false);
  assert.equal(elements.checkoutTotal.textContent, vm.runInContext("formatCurrency(20600)", app));
  assert.equal(elements.commissionAmountValue.textContent, vm.runInContext("formatCurrency(600)", app));
  assert.equal(netReceivedRow.hidden, false);
  assert.equal(entityFeeRow.hidden, false);
  assert.equal(elements.entityFeeValue.textContent, vm.runInContext("formatCurrency(850)", app));
  assert.equal(elements.entityFeeLabel.textContent, `Retención bancaria (2,67% + ${vm.runInContext("formatCurrency(300)", app)}):`);
  assert.equal(elements.netReceivedValue.textContent, vm.runInContext("formatCurrency(19750)", app));
  methodSelect.value = "SisteCredito";
  commissionSelect.value = "3";
  app.actualizarResumenComision();
  assert.equal(entityFeeRow.hidden, false);
  assert.equal(elements.entityFeeLabel.textContent, "Retención SisteCrédito (2%):");
  assert.equal(elements.entityFeeValue.textContent, vm.runInContext("formatCurrency(412)", app));
  assert.equal(netReceivedRow.hidden, false);
  assert.equal(elements.netReceivedValue.textContent, vm.runInContext("formatCurrency(20188)", app));
  methodSelect.value = "Efectivo";
  commissionSelect.value = "3";
  app.actualizarCampoComision();
  assert.equal(commissionGroup.hidden, true);
  assert.equal(commissionSelect.required, false);
  assert.equal(commissionSelect.value, "");
  assert.equal(entityFeeRow.hidden, true);
  assert.equal(netReceivedRow.hidden, true);
});

test("abono inicial muestra comisión del método y calcula monto cobrado y neto", () => {
  const elements = {
    metodoSelect: { value: "Credito" },
    creditInitialPaymentGroup: { hidden: true, classList: { toggle: (className, hidden) => { elements.creditInitialPaymentGroup.hidden = hidden; } } },
    commissionAmountRow: { dataset: { base: "20000" } },
    creditInitialPaymentAmount: { value: "50000" },
    creditInitialPaymentMethod: { value: "Tarjeta", required: false },
    creditInitialCommissionRate: { value: "", required: false },
    creditInitialCommissionGroup: { hidden: true, classList: { toggle: (className, hidden) => { elements.creditInitialCommissionGroup.hidden = hidden; } } },
    creditInitialCommissionSummary: { hidden: true, classList: { toggle: (className, hidden) => { elements.creditInitialCommissionSummary.hidden = hidden; } } },
    creditInitialEntityFeeRow: { hidden: true, classList: { toggle: (className, hidden) => { elements.creditInitialEntityFeeRow.hidden = hidden; } } },
    creditInitialCommissionValue: { textContent: "" },
    creditInitialEntityFeeLabel: { textContent: "" },
    creditInitialEntityFeeValue: { textContent: "" },
    creditInitialChargedValue: { textContent: "" },
    creditInitialNetValue: { textContent: "" }
  };
  const app = frontend(fixture(), elements);
  app.actualizarCamposCredito();
  app.actualizarAbonoInicial(true);
  assert.equal(elements.creditInitialPaymentGroup.hidden, false);
  assert.equal(elements.creditInitialCommissionGroup.hidden, false);
  assert.equal(elements.creditInitialPaymentMethod.required, true);
  assert.equal(elements.creditInitialCommissionRate.required, true);

  elements.creditInitialCommissionRate.value = "3";
  app.actualizarAbonoInicial();
  assert.equal(elements.creditInitialCommissionSummary.hidden, false);
  assert.equal(elements.creditInitialCommissionValue.textContent, `Adicional al abono: ${vm.runInContext("formatCurrency(1500)", app)}`);
  assert.equal(elements.creditInitialEntityFeeValue.textContent, vm.runInContext("formatCurrency(1675)", app));
  assert.equal(elements.creditInitialChargedValue.textContent, vm.runInContext("formatCurrency(51500)", app));
  assert.equal(elements.creditInitialNetValue.textContent, vm.runInContext("formatCurrency(49825)", app));

  const qrDetails = JSON.parse(vm.runInContext("JSON.stringify(calcularDetallesAbono(50000, 'QR', 1.5))", app));
  assert.equal(qrDetails.montoCobrado, 50000);
  assert.equal(qrDetails.comisionValor, 750);
  assert.equal(qrDetails.netoRecibido, 49250);
});

test("SisteCrédito y Addi cobran comisión al cliente y retienen 2% del total facturado", async () => {
  for (const metodoPago of ["SisteCredito", "Addi"]) {
    const state = fixture();
    const elements = {
      clienteSelect: { value: "" }, metodoSelect: { value: metodoPago }, commissionSelect: { value: "3" },
      modalContent: { innerHTML: "", appendChild: element => { elements.invoiceMarkup = element.innerHTML; } },
      modalBackdrop: { classList: { add: () => {} } }, thermalPrintRoot: { innerHTML: "" }
    };
    const app = frontend(state, elements);
    app.document.createElement = () => ({ className: "", innerHTML: "" });
    app.cartFixture = [{ productId: "product_1", nombre: "Shampoo", cantidad: 1, precio: 100000 }];
    vm.runInContext("appState.cart = cartFixture; saveDB = async () => true;", app);

    await app.confirmarVenta();

    assert.equal(state.sales[0].metodoPago, metodoPago);
    assert.equal(state.sales[0].comisionValor, 3000);
    assert.equal(state.sales[0].total, 103000);
    assert.equal(state.sales[0].comisionEntidadPorcentaje, 2);
    assert.equal(state.sales[0].comisionEntidadValor, 2060);
    assert.equal(state.sales[0].netoRecibido, 100940);
    app.verFactura(state.sales[0].id);
    assert.match(elements.invoiceMarkup, /Comisión \(3%\)/);
    assert.doesNotMatch(elements.invoiceMarkup, /Retención|2%/);
    assert.doesNotMatch(elements.thermalPrintRoot.innerHTML, /Retención|2%/);
  }
});

test("QR preselecciona 1.5 por ciento y calcula el importe sobre el subtotal", () => {
  const commissionGroup = { hidden: true, classList: { toggle: (className, hidden) => { commissionGroup.hidden = hidden; } } };
  const commissionSelect = { required: false, value: "" };
  const commissionAmountRow = { dataset: { base: "20000" }, hidden: true, classList: { toggle: (className, hidden) => { commissionAmountRow.hidden = hidden; } } };
  const entityFeeRow = { hidden: true, classList: { toggle: (className, hidden) => { entityFeeRow.hidden = hidden; } } };
  const netReceivedRow = { hidden: true, classList: { toggle: (className, hidden) => { netReceivedRow.hidden = hidden; } } };
  const elements = {
    metodoSelect: { value: "QR" }, commissionGroup, commissionSelect, commissionAmountRow, entityFeeRow, netReceivedRow,
    commissionAmountLabel: { textContent: "" }, commissionAmountValue: { textContent: "" }, entityFeeLabel: { textContent: "" }, entityFeeValue: { textContent: "" }, checkoutTotal: { textContent: "" }, netReceivedValue: { textContent: "" }
  };
  const app = frontend(fixture(), elements);
  app.actualizarCampoComision();
  assert.equal(commissionSelect.value, "1.5");
  assert.equal(elements.commissionAmountLabel.textContent, "Comisión bancaria QR (1.5%):");
  assert.equal(elements.commissionAmountValue.textContent, vm.runInContext("formatCurrency(300)", app));
  assert.equal(elements.checkoutTotal.textContent, vm.runInContext("formatCurrency(20000)", app));
  assert.equal(entityFeeRow.hidden, true);
  assert.equal(elements.netReceivedRow.hidden, false);
  assert.equal(elements.netReceivedValue.textContent, vm.runInContext("formatCurrency(19700)", app));
});

test("venta suma comisión calculada al total, la discrimina y exige selección", async () => {
  const state = fixture();
  const elements = { clienteSelect: { value: "" }, metodoSelect: { value: "Tarjeta" }, commissionSelect: { value: "3" } };
  const app = frontend(state, elements);
  app.cartFixture = [{ productId: "product_1", nombre: "Shampoo", cantidad: 1, precio: 20000 }];
  vm.runInContext("appState.cart = cartFixture; saveDB = async () => true;", app);

  await app.confirmarVenta();
  assert.equal(state.sales[0].metodoPago, "Tarjeta");
  assert.equal(state.sales[0].comisionPorcentaje, 3);
  assert.equal(state.sales[0].comisionValor, 600);
  assert.equal(state.sales[0].subtotal, 20000);
  assert.equal(state.sales[0].total, 20600);
  assert.equal(state.sales[0].comisionEntidadPorcentaje, 2.67);
  assert.equal(state.sales[0].comisionEntidadValor, 850);
  assert.equal(state.sales[0].netoRecibido, 19750);

  const missingCommissionState = fixture();
  const missingCommissionApp = frontend(missingCommissionState, { clienteSelect: { value: "" }, metodoSelect: { value: "QR" }, commissionSelect: { value: "" } });
  missingCommissionApp.cartFixture = [{ productId: "product_1", nombre: "Shampoo", cantidad: 1, precio: 20000 }];
  vm.runInContext("appState.cart = cartFixture; saveDB = async () => true;", missingCommissionApp);
  await missingCommissionApp.confirmarVenta();
  assert.equal(missingCommissionState.sales.length, 0);
});

test("descuentos fijos y porcentuales por producto se aplican al total y aparecen en la factura", async () => {
  const state = fixture();
  const elements = {
    clienteSelect: { value: "" }, metodoSelect: { value: "Efectivo" }, commissionSelect: { value: "" },
    modalContent: { innerHTML: "", appendChild: element => { elements.invoiceMarkup = element.innerHTML; } },
    modalBackdrop: { classList: { add: () => {} } }, thermalPrintRoot: { innerHTML: "" }
  };
  const app = frontend(state, elements);
  app.document.createElement = () => ({ className: "", innerHTML: "" });
  app.cartFixture = [
    { productId: "product_1", nombre: "Shampoo", cantidad: 2, precio: 20000, descuentoTipo: "porcentaje", descuentoValor: 10 },
    { productId: "product_1", nombre: "Shampoo", cantidad: 1, precio: 20000, descuentoTipo: "fijo", descuentoValor: 1500 }
  ];
  vm.runInContext("appState.cart = cartFixture; saveDB = async () => true;", app);

  const cartMarkup = app.renderPOS(state);
  assert.match(cartMarkup, /cart-items-list bg-slate-50 p-3/);
  assert.match(cartMarkup, /max-h-\[calc\(100vh-2rem\)\].*xl:sticky xl:top-4/);
  assert.match(cartMarkup, /min-h-0 flex-1 max-h-\[34rem\] overflow-y-auto/);
  assert.match(cartMarkup, /Procesar venta/);
  assert.match(cartMarkup, /flex flex-wrap items-center justify-between gap-2/);
  assert.match(cartMarkup, /id="cart-qty-0"/);
  assert.match(cartMarkup, /Descuento \(%\)/);
  assert.match(cartMarkup, /Descuento \(COP\)/);
  assert.ok(cartMarkup.includes(vm.runInContext("formatCurrency(60000)", app)));
  assert.ok(cartMarkup.includes(vm.runInContext("formatCurrency(5500)", app)));
  assert.ok(cartMarkup.includes(vm.runInContext("formatCurrency(54500)", app)));
  await app.confirmarVenta();

  const sale = state.sales[0];
  assert.equal(sale.subtotal, 60000);
  assert.equal(sale.total, 54500);
  assert.equal(sale.items[0].descuentoTipo, "porcentaje");
  assert.equal(sale.items[0].descuentoValor, 10);
  assert.equal(sale.items[1].descuentoTipo, "fijo");
  assert.equal(sale.items[1].descuentoValor, 1500);
  assert.equal(vm.runInContext("getSaleDiscountTotal(db.sales[0])", app), 5500);

  app.verFactura(sale.id);
  assert.match(elements.invoiceMarkup, /Desc\./);
  assert.ok(elements.invoiceMarkup.includes(vm.runInContext("formatCurrency(5500)", app)));
  assert.ok(elements.invoiceMarkup.includes(vm.runInContext("formatCurrency(54500)", app)));
  assert.ok(elements.thermalPrintRoot.innerHTML.includes(vm.runInContext("formatCurrency(5500)", app)));
  assert.ok(elements.thermalPrintRoot.innerHTML.includes(vm.runInContext("formatCurrency(54500)", app)));
  assert.equal(vm.runInContext("calcularMetricasGenerales(db.sales).ingresosProductos", app), 54500);
});

test("tarjetas crédito y débito retienen 2.67% del total más 300 sin imprimir el descuento bancario", async () => {
  for (const metodoPago of ["Tarjeta", "Tarjeta débito"]) {
    const state = fixture();
    const elements = {
      clienteSelect: { value: "" }, metodoSelect: { value: metodoPago }, commissionSelect: { value: "5" },
      modalContent: { innerHTML: "", appendChild: element => { elements.invoiceMarkup = element.innerHTML; } },
      modalBackdrop: { classList: { add: () => {} } }, thermalPrintRoot: { innerHTML: "" }
    };
    const app = frontend(state, elements);
    app.document.createElement = () => ({ className: "", innerHTML: "" });
    app.cartFixture = [{ productId: "product_1", nombre: "Shampoo", cantidad: 1, precio: 100000 }];
    vm.runInContext("appState.cart = cartFixture; saveDB = async () => true;", app);
    await app.confirmarVenta();
    const sale = state.sales[0];
    assert.equal(sale.comisionValor, 5000);
    assert.equal(sale.total, 105000);
    assert.equal(sale.comisionEntidadPorcentaje, 2.67);
    assert.equal(sale.comisionEntidadValor, 3104);
    assert.equal(sale.netoRecibido, 101896);
    app.verFactura(sale.id);
    for (const markup of [elements.invoiceMarkup, elements.thermalPrintRoot.innerHTML]) {
      assert.match(markup, /Comisión \(5%\)/);
      assert.ok(markup.includes(vm.runInContext("formatCurrency(105000)", app)));
      assert.doesNotMatch(markup, /Retención|2[.,]67|3\.104|101\.896/);
    }
    vm.runInContext(`appState.historyMode = "date"; appState.historyDate = getLocalDateInputValue("${sale.fecha}");`, app);
    const dailyHistory = app.renderVentas(state);
    assert.match(dailyHistory, /\$\s?3\.104/);
    assert.match(dailyHistory, /\$\s?101\.896/);
  }
});

test("QR conserva factura bruta, descuenta comisión solo del neto de caja y no la imprime", async () => {
  const state = fixture();
  const elements = {
    clienteSelect: { value: "" }, metodoSelect: { value: "QR" }, commissionSelect: { value: "1.5" },
    modalContent: { innerHTML: "", appendChild: element => { elements.invoiceMarkup = element.innerHTML; } },
    modalBackdrop: { classList: { add: () => {} } }, thermalPrintRoot: { innerHTML: "" }
  };
  const app = frontend(state, elements);
  app.document.createElement = () => ({ className: "", innerHTML: "" });
  app.cartFixture = [{ productId: "product_1", nombre: "Shampoo", cantidad: 5, precio: 20000 }];
  vm.runInContext("appState.cart = cartFixture; saveDB = async () => true;", app);

  await app.confirmarVenta();
  const sale = state.sales[0];
  assert.equal(sale.subtotal, 100000);
  assert.equal(sale.comisionPorcentaje, 1.5);
  assert.equal(sale.comisionValor, 1500);
  assert.equal(sale.comisionEntidadPorcentaje, 1.5);
  assert.equal(sale.comisionEntidadValor, 1500);
  assert.equal(sale.total, 100000);
  assert.equal(sale.netoRecibido, 98500);

  app.verFactura(sale.id);
  const formattedGrossTotal = vm.runInContext("formatCurrency(100000)", app);
  assert.ok(elements.invoiceMarkup.includes(formattedGrossTotal));
  assert.doesNotMatch(elements.invoiceMarkup, /Comisión \(1\.5%\)/);
  assert.ok(elements.thermalPrintRoot.innerHTML.includes(formattedGrossTotal));
  assert.doesNotMatch(elements.thermalPrintRoot.innerHTML, /Comisión \(1\.5%\)/);

  vm.runInContext(`appState.historyMode = "date"; appState.historyDate = getLocalDateInputValue("${sale.fecha}");`, app);
  const dailyHistory = app.renderVentas(state);
  assert.match(dailyHistory, /Total facturado/);
  assert.match(dailyHistory, /Comisiones bancarias \/ plataforma/);
  assert.match(dailyHistory, /Neto recibido para caja/);
  assert.match(dailyHistory, /\$\s?98\.500/);
});

test("venta a crédito exige cliente, descuenta stock y crea el saldo pendiente", async () => {
  const state = fixture();
  state.customers = [{ id: "customer_1", nombre: "Pepito", documento: "123" }];
  const app = frontend(state, { clienteSelect: { value: "customer_1" }, metodoSelect: { value: "Credito" } });
  app.cartFixture = [{ productId: "product_1", nombre: "Shampoo", cantidad: 2, precio: 20000 }];
  vm.runInContext("appState.cart = cartFixture; saveDB = async () => true", app);

  await app.confirmarVenta();

  assert.equal(state.sales[0].metodoPago, "Credito");
  assert.equal(state.products[0].stockActual, 8);
  assert.equal(state.customerCredits.length, 1);
  assert.equal(state.customerCredits[0].customerId, "customer_1");
  assert.equal(state.customerCredits[0].monto, 40000);

  const noCustomerState = fixture();
  const noCustomerApp = frontend(noCustomerState, { clienteSelect: { value: "" }, metodoSelect: { value: "Credito" } });
  noCustomerApp.cartFixture = [{ productId: "product_1", nombre: "Shampoo", cantidad: 1, precio: 20000 }];
  vm.runInContext("appState.cart = cartFixture; saveDB = async () => true", noCustomerApp);
  await noCustomerApp.confirmarVenta();
  assert.equal(noCustomerState.sales.length, 0);
  assert.equal(noCustomerState.products[0].stockActual, 10);
});

test("venta a crédito registra abono inicial en la misma factura y calcula el saldo", async () => {
  const state = fixture();
  state.customers = [{ id: "customer_1", nombre: "Pepito", documento: "123" }];
  const elements = {
    clienteSelect: { value: "customer_1" }, metodoSelect: { value: "Credito" },
    creditInitialPaymentAmount: { value: "12000" }, creditInitialPaymentMethod: { value: "Tarjeta" }, creditInitialCommissionRate: { value: "3" },
    modalContent: { innerHTML: "", appendChild: element => { elements.invoiceMarkup = element.innerHTML; } },
    modalBackdrop: { classList: { add: () => {} } }, thermalPrintRoot: { innerHTML: "" }
  };
  const app = frontend(state, elements);
  app.document.createElement = () => ({ className: "", innerHTML: "" });
  app.cartFixture = [{ productId: "product_1", nombre: "Shampoo", cantidad: 2, precio: 20000 }];
  vm.runInContext("appState.cart = cartFixture; saveDB = async () => true;", app);

  await app.confirmarVenta();

  assert.equal(state.sales[0].total, 40000);
  assert.equal(state.customerCredits[0].monto, 40000);
  assert.equal(state.customerPayments.length, 1);
  assert.equal(state.customerPayments[0].creditId, state.customerCredits[0].id);
  assert.equal(state.customerPayments[0].monto, 12000);
  assert.equal(state.customerPayments[0].metodoPago, "Tarjeta");
  assert.equal(state.customerPayments[0].comisionPorcentaje, 3);
  assert.equal(state.customerPayments[0].comisionValor, 360);
  assert.equal(state.customerPayments[0].comisionEntidadValor, 630);
  assert.equal(state.customerPayments[0].montoCobrado, 12360);
  assert.equal(state.customerPayments[0].netoRecibido, 11730);
  assert.equal(app.getCreditBalance(state.customerCredits[0]), 28000);

  app.verFactura(state.sales[0].id);
  assert.match(elements.invoiceMarkup, /Comisiones de abonos/);
  assert.ok(elements.invoiceMarkup.includes(vm.runInContext("formatCurrency(360)", app)));
  assert.doesNotMatch(elements.thermalPrintRoot.innerHTML, /Comisiones de abonos/);
  assert.ok(!elements.thermalPrintRoot.innerHTML.includes(vm.runInContext("formatCurrency(360)", app)));
  for (const markup of [elements.invoiceMarkup, elements.thermalPrintRoot.innerHTML]) {
    assert.ok(markup.includes("Abonos aplicados al crédito"));
    assert.ok(markup.includes("Saldo pendiente"));
    assert.doesNotMatch(markup, /Retenciones de abonos|Neto recibido por abonos|IVA/);
    assert.ok(markup.includes(vm.runInContext("formatCurrency(12000)", app)));
    assert.ok(markup.includes(vm.runInContext("formatCurrency(12360)", app)));
    assert.ok(markup.includes(vm.runInContext("formatCurrency(28000)", app)));
  }

  const failedState = fixture();
  failedState.customers = state.customers;
  const failedApp = frontend(failedState, {
    clienteSelect: { value: "customer_1" }, metodoSelect: { value: "Credito" },
    creditInitialPaymentAmount: { value: "5000" }, creditInitialPaymentMethod: { value: "Efectivo" }
  });
  failedApp.cartFixture = [{ productId: "product_1", cantidad: 1, precio: 20000 }];
  vm.runInContext("appState.cart = cartFixture; saveDB = async () => false;", failedApp);
  await failedApp.confirmarVenta();
  assert.equal(failedState.customerCredits.length, 0);
  assert.equal(failedState.customerPayments.length, 0);
  assert.equal(failedState.products[0].stockActual, 10);
});

test("resumen antes de generar la factura conserva IVA y detalles de abonos", () => {
  const elements = {
    modalContent: { innerHTML: "", appendChild: element => { elements.checkoutMarkup = element.innerHTML; } },
    modalBackdrop: { classList: { add: () => {} } }
  };
  const app = frontend(fixture(), elements);
  app.document.createElement = () => ({ className: "", innerHTML: "" });
  app.document.getElementById = id => elements[id] || ({
    value: id === "metodoSelect" ? "Credito" : "0",
    required: false,
    dataset: id === "commissionAmountRow" ? { base: "20000" } : {},
    classList: { toggle: () => {} },
    addEventListener: () => {},
    setAttribute: () => {},
    textContent: ""
  });

  app.cartFixture = [{ productId: "product_1", nombre: "Shampoo", cantidad: 1, precio: 20000 }];
  vm.runInContext("appState.cart = cartFixture;", app);
  app.procesarVenta();

  assert.match(elements.checkoutMarkup, /IVA:/);
  assert.match(elements.checkoutMarkup, /Retención de entidad:/);
  assert.match(elements.checkoutMarkup, /Neto para caja:/);
  assert.match(elements.checkoutMarkup, /Neto recibido:/);
});

test("abono reduce el saldo del crédito y no permite excederlo", async () => {
  const state = fixture();
  state.customerCredits = [{ id: "credit_1", saleId: "sale_1", customerId: "customer_1", monto: 500000, fecha: "2026-10-28T12:00:00Z" }];
  const { app, elements } = creditPaymentFrontend(state);
  vm.runInContext("saveDB = async () => true", app);

  assert.equal(await app.registrarAbono("credit_1", 150000, "Nequi", "Primer abono"), true);
  assert.equal(app.getCreditBalance(state.customerCredits[0]), 350000);
  assert.equal(state.customerPayments[0].metodoPago, "Nequi");
  assert.equal(state.customerPayments[0].saldoAnterior, 500000);
  assert.equal(state.customerPayments[0].saldoPosterior, 350000);
  assert.match(elements.receiptMarkup, /Comprobante de abono/);
  assert.equal(await app.registrarAbono("credit_1", 400000, "Efectivo"), false);
  assert.equal(state.customerPayments.length, 1);
});

test("cada abono genera un comprobante independiente y reimprime sus saldos originales", async () => {
  const state = fixture();
  state.customers = [{ id: "customer_1", nombre: "Ana <cliente>", documento: "123" }];
  state.customerCredits = [{ id: "credit_1", saleId: "sale_1", customerId: "customer_1", monto: 35000 }];
  const { app, elements } = creditPaymentFrontend(state);
  vm.runInContext("saveDB = async () => true", app);
  assert.equal(await app.registrarAbono("credit_1", 10000, "Efectivo", "<nota>"), true);
  const firstPaymentId = state.customerPayments[0].id;
  const firstReceipt = elements.thermalPrintRoot.innerHTML;
  for (const markup of [elements.receiptMarkup, firstReceipt]) {
    assert.match(markup, /Deuda antes del abono/);
    assert.match(markup, /Valor abonado/);
    assert.match(markup, /Saldo pendiente/);
    assert.match(markup, /Ana &lt;cliente&gt;/);
    assert.match(markup, /&lt;nota&gt;/);
    for (const amount of [35000, 10000, 25000]) {
      assert.ok(markup.includes(vm.runInContext(`formatCurrency(${amount})`, app)));
    }
    assert.doesNotMatch(markup, /IVA|Retenci[oó]n|Neto recibido|<nota>|<cliente>/);
  }
  assert.equal(await app.registrarAbono("credit_1", 25000, "Tarjeta"), true);
  assert.notEqual(state.customerPayments[1].id, firstPaymentId);
  assert.equal(state.customerPayments[1].saldoAnterior, 25000);
  assert.equal(state.customerPayments[1].saldoPosterior, 0);
  assert.equal(state.sales.length, 0);
  assert.equal(state.products[0].stockActual, 10);
  const reloaded = creditPaymentFrontend(JSON.parse(JSON.stringify(state)));
  reloaded.app.verComprobanteAbono(firstPaymentId);
  assert.equal(reloaded.elements.thermalPrintRoot.innerHTML, firstReceipt);
  let printed = 0;
  reloaded.app.window = { print: () => { printed++; } };
  reloaded.app.imprimirFactura();
  assert.equal(printed, 1);
});

test("abono fallido o repetido durante el guardado no emite comprobante ni duplica el pago", async () => {
  const state = fixture();
  state.customerCredits = [{ id: "credit_1", saleId: "sale_1", customerId: "customer_1", monto: 50000 }];
  const { app, elements } = creditPaymentFrontend(state);
  vm.runInContext("saveDB = async () => false", app);
  assert.equal(await app.registrarAbono("credit_1", 10000, "Efectivo"), false);
  assert.equal(state.customerPayments.length, 0);
  assert.equal(elements.thermalPrintRoot.innerHTML, "");
  let completeSave;
  app.pendingSave = new Promise(resolve => { completeSave = resolve; });
  vm.runInContext("saveDB = () => pendingSave", app);
  const firstSave = app.registrarAbono("credit_1", 10000, "Efectivo");
  assert.equal(await app.registrarAbono("credit_1", 10000, "Efectivo"), false);
  completeSave(true);
  assert.equal(await firstSave, true);
  assert.equal(state.customerPayments.length, 1);
});

test("guardar desde el formulario de Cartera abre el comprobante en lugar de cerrarlo", async () => {
  const state = fixture();
  state.customers = [{ id: "customer_1", nombre: "Ana" }];
  state.customerCredits = [{ id: "credit_1", saleId: "sale_1", customerId: "customer_1", monto: 35000 }];
  const { app, elements } = creditPaymentFrontend(state);
  let submit;
  elements.creditPaymentForm = { addEventListener: (event, handler) => { if (event === "submit") submit = handler; } };
  elements.creditPaymentAmount = { value: "10000" };
  elements.creditPaymentMethod = { value: "Efectivo" };
  elements.creditPaymentNotes = { value: "Abono de hoy" };
  vm.runInContext("saveDB = async () => true; cerrarModal = () => { throw new Error('No debe cerrar el comprobante'); };", app);
  app.showCreditPaymentModal("credit_1");
  assert.match(elements.receiptMarkup, /Registrar abono/);
  let prevented = false;
  await submit({ preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(state.customerPayments.length, 1);
  assert.match(elements.receiptMarkup, /Comprobante de abono/);
  assert.match(elements.thermalPrintRoot.innerHTML, /COMPROBANTE DE ABONO/);
  assert.ok(elements.thermalPrintRoot.innerHTML.includes(vm.runInContext("formatCurrency(25000)", app)));
});

test("comprobante de un abono anterior sin saldos guardados usa su historial, no el saldo actual", () => {
  const state = fixture();
  state.customerCredits = [{ id: "credit_1", saleId: "sale_1", customerId: "customer_1", monto: 50000 }];
  state.customerPayments = [
    { id: "payment_2", creditId: "credit_1", monto: 5000, fecha: "2026-11-02T12:00:00Z", metodoPago: "Efectivo" },
    { id: "payment_1", creditId: "credit_1", monto: 10000, fecha: "2026-11-01T12:00:00Z", metodoPago: "Efectivo" },
    { id: "payment_3", creditId: "otro_credito", monto: 30000, fecha: "2026-10-01T12:00:00Z" }
  ];
  const { app, elements } = creditPaymentFrontend(state);
  app.verComprobanteAbono("payment_1");
  for (const amount of [50000, 10000, 40000]) {
    assert.ok(elements.thermalPrintRoot.innerHTML.includes(vm.runInContext(`formatCurrency(${amount})`, app)));
  }
  assert.doesNotMatch(elements.thermalPrintRoot.innerHTML, /35[.,]000/);
});

test("Cartera presenta saldo por cliente, factura y movimientos de abono", () => {
  const state = fixture();
  state.customers = [{ id: "customer_1", nombre: "Pepito", documento: "123" }];
  state.sales = [{ id: "sale_1", clienteId: "customer_1", fecha: "2026-10-28T12:00:00Z", total: 500000, items: [] }];
  state.customerCredits = [{ id: "credit_1", saleId: "sale_1", customerId: "customer_1", monto: 500000, fecha: "2026-10-28T12:00:00Z" }];
  state.customerPayments = [{ id: "payment_1", creditId: "credit_1", monto: 150000, fecha: "2026-10-29T12:00:00Z", metodoPago: "Nequi", observaciones: "Abono inicial" }];
  const app = frontend(state);

  const cartera = app.renderCartera(state);
  assert.ok(cartera.includes("Cartera de clientes"));
  assert.ok(cartera.includes("Pepito"));
  assert.ok(cartera.includes("sale_1"));
  assert.ok(cartera.includes(vm.runInContext("formatCurrency(350000)", app)));
  assert.ok(cartera.includes("Nequi"));
  assert.ok(vm.runInContext('flatRoutes().some(route => route.id === "cartera")', app));
  const paymentHistory = cartera.slice(cartera.indexOf("Historial de abonos"));
  assert.match(paymentHistory, /<button[^>]*data-sale-id="sale_1"[^>]*onclick="verFactura\(this\.dataset\.saleId\)"/);
  assert.match(paymentHistory, /data-payment-id="payment_1"[^>]*onclick="verComprobanteAbono\(this\.dataset\.paymentId\)"/);
  state.sales = [];
  const missingInvoiceHistory = app.renderCartera(state).split("Historial de abonos")[1];
  assert.doesNotMatch(missingInvoiceHistory, /data-sale-id=/);
  assert.match(missingInvoiceHistory, /sale_1/);
});

test("no se puede eliminar una venta a crédito que ya recibió abonos", async () => {
  const state = fixture();
  state.products[0].stockActual = 9;
  state.sales = [{ id: "sale_1", total: 20000, items: [{ productId: "product_1", cantidad: 1, precio: 20000, stockDescontado: true }] }];
  state.customerCredits = [{ id: "credit_1", saleId: "sale_1", customerId: "customer_1", monto: 20000, fecha: "2026-10-28T12:00:00Z" }];
  state.customerPayments = [{ id: "payment_1", creditId: "credit_1", monto: 5000, fecha: "2026-10-28T13:00:00Z", metodoPago: "Efectivo" }];
  const app = frontend(state);
  vm.runInContext("saveDB = async () => true", app);

  await app.eliminarVenta("sale_1");

  assert.equal(state.sales.length, 1);
  assert.equal(state.products[0].stockActual, 9);
});

test("eliminar venta restaura solo el stock descontado y revierte si falla el guardado", async () => {
  const state = fixture();
  state.products[0].stockActual = 8;
  state.sales = [{ id: "sale_1", total: 40000, items: [
    { productId: "product_1", cantidad: 2, precio: 20000, stockDescontado: true },
    { productId: "product_1", cantidad: 1, precio: 0, stockDescontado: false },
    { ...serviceItem }
  ] }];
  const { app, elements } = saleDeletionFrontend(state);
  vm.runInContext("saveDB = async () => true", app);
  await app.eliminarVenta("sale_1");
  assert.equal(state.sales.length, 1);
  assert.equal(state.products[0].stockActual, 8);
  assert.match(elements.modalContent.innerHTML, /Código de autorización/);
  assert.match(elements.modalContent.innerHTML, /type="password"/);
  await app.confirmarEliminarVenta("sale_1");
  assert.equal(state.sales.length, 0);
  assert.equal(state.products[0].stockActual, 10);
  assert.equal(elements.saleDeletionCode.value, "");

  state.products[0].stockActual = 8;
  state.sales = [{ id: "sale_2", total: 40000, items: [{ productId: "product_1", cantidad: 2, precio: 20000, stockDescontado: true }] }];
  const { app: failedSaveApp, elements: failedElements } = saleDeletionFrontend(state);
  vm.runInContext("saveDB = async () => false", failedSaveApp);
  await failedSaveApp.eliminarVenta("sale_2");
  await failedSaveApp.confirmarEliminarVenta("sale_2");
  assert.equal(state.sales.length, 1);
  assert.equal(state.products[0].stockActual, 8);
  assert.equal(failedElements.saleDeletionCode.value, "");
  assert.match(failedElements.saleDeletionError.textContent, /No se eliminó/);
  failedElements.saleDeletionCode.value = "NuevoIntento9";
  vm.runInContext("saveDB = async () => true", failedSaveApp);
  await failedSaveApp.confirmarEliminarVenta("sale_2");
  assert.equal(state.sales.length, 0);
  assert.equal(state.products[0].stockActual, 10);
});

test("modal de eliminación rechaza códigos vacíos o no alfanuméricos sin guardar", async () => {
  for (const code of ["", " ", "codigo-con-guion", "A".repeat(129)]) {
    const state = fixture();
    state.sales = [{ id: "sale_1", total: 0, items: [] }];
    const { app, elements } = saleDeletionFrontend(state, code);
    vm.runInContext("saveDB = async () => { throw new Error('No debe guardar'); };", app);
    await app.eliminarVenta("sale_1");
    await app.confirmarEliminarVenta("sale_1");
    assert.equal(state.sales.length, 1);
    assert.match(elements.saleDeletionError.textContent, /alfanumérico/);
  }
});

test("autorización viaja solo en la cabecera y un rechazo del backend conserva venta y stock", async () => {
  const state = fixture();
  state.products[0].stockActual = 8;
  state.sales = [{ id: "sale_1", total: 40000, items: [{ productId: "product_1", cantidad: 2, precio: 20000 }] }];
  const { app, elements } = saleDeletionFrontend(state);
  let requests = 0;
  let finishRequest;
  app.fetch = async (url, options) => {
    requests++;
    assert.match(url, /\/api\/state$/);
    assert.equal(options.headers["X-Sale-Delete-Code"], "AdminTest9");
    assert.equal(options.body.includes("AdminTest9"), false);
    return new Promise(resolve => {
      finishRequest = () => resolve({ ok: false, status: 403, json: async () => ({ error: "Código incorrecto" }) });
    });
  };
  await app.eliminarVenta("sale_1");
  assert.equal(requests, 0);
  const pending = app.confirmarEliminarVenta("sale_1");
  assert.equal(elements.confirmSaleDeletion.disabled, true);
  assert.equal(elements.cancelSaleDeletion.disabled, true);
  await app.confirmarEliminarVenta("sale_1");
  assert.equal(requests, 1);
  finishRequest();
  await pending;
  assert.equal(elements.confirmSaleDeletion.disabled, false);
  assert.equal(elements.cancelSaleDeletion.disabled, false);
  assert.equal(state.sales.length, 1);
  assert.equal(state.products[0].stockActual, 8);
  assert.equal(elements.saleDeletionCode.value, "");
});

test("desactivar oculta el producto del POS y borrar protege productos con historial", async () => {
  const state = fixture();
  const app = frontend(state);
  vm.runInContext("saveDB = async () => true", app);
  await app.setProductActive("product_1", false);
  assert.equal(state.products[0].activo, false);
  assert.doesNotMatch(app.renderPOS(state), /Shampoo/);

  state.sales = [{ id: "sale_1", items: [{ productId: "product_1", cantidad: 1 }] }];
  await app.eliminarProducto("product_1");
  assert.equal(state.products.length, 1);

  state.sales = [];
  await app.eliminarProducto("product_1");
  assert.equal(state.products.length, 0);
});

test("catálogo limita el ancho de Producto y permite envolver nombres largos", () => {
  const app = frontend();
  const catalog = app.renderProductos(fixture());
  assert.ok(catalog.includes('class="w-full min-w-[1100px] table-fixed text-sm"'));
  assert.ok(catalog.includes('class="w-[20%] px-3 py-2 text-left">Producto'));
  assert.ok(catalog.includes('>Código de barras</th>'));
  assert.ok(catalog.includes('class="break-words px-3 py-2 font-semibold"'));
  assert.ok(catalog.includes(`class="px-3 py-2 text-right">${vm.runInContext("formatCurrency(20000)", app)}</td>`));
  assert.ok(catalog.includes(`class="px-3 py-2 text-right">${vm.runInContext("formatCurrency(10000)", app)}</td>`));
  assert.ok(catalog.includes('class="w-[10%] px-3 py-2 text-left">Estado'));
});

test("clientes se pueden editar y eliminar solo si no tienen ventas", async () => {
  const state = fixture();
  state.customers = [{ id: "customer_1", nombre: "María", documento: "123" }];
  const app = frontend(state);
  const customerList = app.renderClientes(state);
  assert.match(customerList, /showEditCustomerModal\('customer_1'\)/);
  assert.match(customerList, /eliminarCliente\('customer_1'\)/);

  state.sales = [{ id: "sale_1", clienteId: "customer_1", items: [] }];
  vm.runInContext("saveDB = async () => true", app);
  await app.eliminarCliente("customer_1");
  assert.equal(state.customers.length, 1);

  state.sales = [];
  await app.eliminarCliente("customer_1");
  assert.equal(state.customers.length, 0);
});

test("historial conserva todas las ventas y permite filtrar por fecha con total diario", () => {
  const state = fixture();
  state.sales = Array.from({ length: 22 }, (_, index) => ({
    id: `sale_${index + 1}`,
    fecha: index < 2 ? "2026-10-27T12:00:00Z" : "2026-10-28T12:00:00Z",
    clienteId: null,
    total: 1000,
    items: []
  }));
  const app = frontend(state);

  const allHistory = vm.runInContext("renderVentas(fixture)", app);
  assert.equal((allHistory.match(/<tr class=\"border-b text-sm\">/g) || []).length, 22);

  vm.runInContext('appState.historyMode = "date"; appState.historyDate = "2026-10-27";', app);
  const dailyHistory = vm.runInContext("renderVentas(fixture)", app);
  assert.match(dailyHistory, /sale_1/);
  assert.match(dailyHistory, /sale_2/);
  assert.doesNotMatch(dailyHistory, /sale_3/);
  assert.match(dailyHistory, /Ventas del día/);
  assert.match(dailyHistory, /\$\s?2\.000/);
});

test("cobro de servicios no altera existencias y un fallo conserva el carrito", async () => {
  const state = fixture();
  const app = frontend(state);
  app.cartFixture = [{ ...serviceItem }];
  vm.runInContext("appState.cart = cartFixture; saveDB = async () => true;", app);
  await app.confirmarVenta();
  assert.equal(state.products[0].stockActual, 10);
  app.cartFixture = [{ productId: "product_1", cantidad: 2, precio: 20000 }, { ...serviceItem }];
  vm.runInContext("appState.cart = cartFixture; saveDB = async () => false;", app);
  await app.confirmarVenta();
  assert.equal(state.products[0].stockActual, 10);
  assert.equal(vm.runInContext("db.sales.length", app), 1);
  assert.equal(vm.runInContext("appState.cart.length", app), 2);
});

test("guardar ventas usa tablas separadas y conserva costo nulo y cero", async () => {
  const queries = [];
  const conn = { query: async (sql, values) => { queries.push({ sql, values }); return [[]]; }, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {} };
  const store = backend({ getConnection: async () => conn });
  const state = fixture();
  state.sales = [{ id: "sale_1", fecha: "2026-10-13T12:00:00Z", subtotal: 230000, iva: 0, total: 236900, metodoPago: "SisteCredito", comisionPorcentaje: 3, comisionValor: 6900, netoRecibido: 232162, comisionEntidadPorcentaje: 2, comisionEntidadValor: 4738, items: [
    { productId: "product_1", cantidad: 1, precio: 20000, descuentoTipo: "porcentaje", descuentoValor: 10 }, { ...serviceItem, costo: null }, { ...serviceItem, costo: 0 }
  ] }];
  state.customers = [{ id: "customer_1", nombre: "Pepito" }];
  state.customerCredits = [{ id: "credit_1", saleId: "sale_1", customerId: "customer_1", monto: 20000, fecha: "2026-10-13T12:00:00Z" }];
  state.customerPayments = [{ id: "payment_1", creditId: "credit_1", monto: 5000, fecha: "2026-10-14T12:00:00Z", metodoPago: "Tarjeta", observaciones: "Abono inicial", comisionPorcentaje: 3, comisionValor: 150, comisionEntidadPorcentaje: 2.67, comisionEntidadValor: 437, montoCobrado: 5150, netoRecibido: 4713, saldoAnterior: 20000, saldoPosterior: 15000 }];
  state.products[0].activo = false;
  state.products[0].codigoBarras = "00165840";
  state.providers = [{ id: "provider_1", nombre: "Proveedor", activo: false }];
  state.sales[0].comisionValor = 6900;
  state.sales[0].items[0].stockDescontado = false;
  await store.replaceState(state);
  const providerInsert = queries.find(query => query.sql.startsWith("INSERT INTO providers "));
  assert.equal(providerInsert.values[5], false);
  const productInsert = queries.find(query => query.sql.startsWith("INSERT INTO products "));
  assert.equal(productInsert.values[5], 15000);
  assert.equal(productInsert.values[11], false);
  assert.equal(productInsert.values[12], "00165840");
  const saleInsert = queries.find(query => query.sql.startsWith("INSERT INTO sales "));
  assert.equal(saleInsert.values[7], 3);
  assert.equal(saleInsert.values[8], 6900);
  assert.equal(saleInsert.values[9], 232162);
  assert.equal(saleInsert.values[10], 2);
  assert.equal(saleInsert.values[11], 4738);
  assert.equal(queries.filter(query => query.sql.startsWith("INSERT INTO sale_items ")).length, 1);
  const productSaleItem = queries.find(query => query.sql.startsWith("INSERT INTO sale_items "));
  assert.equal(productSaleItem.values[4], false);
  assert.equal(productSaleItem.values[5], "porcentaje");
  assert.equal(productSaleItem.values[6], 10);
  assert.equal(queries.find(query => query.sql.startsWith("INSERT INTO customer_credits ")).values[2], "customer_1");
  assert.equal(queries.find(query => query.sql.startsWith("INSERT INTO customer_credits ")).values[3], 20000);
  assert.equal(queries.find(query => query.sql.startsWith("INSERT INTO customer_payments ")).values[2], 5000);
  assert.equal(queries.find(query => query.sql.startsWith("INSERT INTO customer_payments ")).values[4], "Tarjeta");
  const customerPaymentInsert = queries.find(query => query.sql.startsWith("INSERT INTO customer_payments "));
  assert.deepEqual([...customerPaymentInsert.values.slice(6)], [3, 150, 2.67, 437, 5150, 4713, 20000, 15000]);
  const services = queries.filter(query => query.sql.startsWith("INSERT INTO sale_service_items "));
  assert.equal(services.length, 2);
  assert.equal(services[0].values[2], "Alisado");
  assert.equal(services[0].values[4], 180000);
  assert.equal(services[0].values[5], null);
  assert.equal(services[1].values[5], 0);
  assert.equal(services[0].values[6], "Cabello largo");
  assert.equal(queries.find(query => query.sql.startsWith("INSERT INTO services ")).values[3], null);
});

test("backend exige autorización antes de borrar ventas desde cualquier reemplazo de estado", async () => {
  for (const [configuredCode, suppliedCode, expectedStatus] of [
    [undefined, "AdminTest9", 503], ["", "AdminTest9", 503],
    ["AdminTest9", undefined, 403], ["AdminTest9", "OtroCodigo", 403],
    ["AdminTest9", "admintest9", 403], ["AdminTest9", "", 403],
    ["AdminTest9", "AdminTest9", null]
  ]) {
    const queries = [];
    let rolledBack = false;
    let released = false;
    const conn = {
      query: async sql => { queries.push(sql); return sql.startsWith("SELECT id FROM sales") ? [[{ id: "sale_1" }]] : [[]]; },
      beginTransaction: async () => {}, commit: async () => {},
      rollback: async () => { rolledBack = true; }, release: () => { released = true; }
    };
    const store = backend({ getConnection: async () => conn }, { SALE_DELETE_AUTH_CODE: configuredCode });
    if (expectedStatus) {
      await assert.rejects(store.replaceState(fixture(), suppliedCode), error => error.status === expectedStatus);
      assert.equal(queries.some(sql => /^(DELETE|TRUNCATE|INSERT)/.test(sql)), false);
      assert.equal(rolledBack, true);
    } else {
      await store.replaceState(fixture(), suppliedCode);
      assert.equal(queries.includes("DELETE FROM sales"), true);
      assert.equal(queries.some(sql => /TRUNCATE/.test(sql)), false);
    }
    assert.equal(released, true);
  }
});

test("guardar sin quitar ventas no exige un código de autorización", async () => {
  const conn = {
    query: async sql => sql.startsWith("SELECT id FROM sales") ? [[{ id: "sale_1" }]] : [[]],
    beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {}
  };
  const state = fixture();
  state.sales = [{ id: "sale_1", fecha: "2026-10-30T12:00:00Z", total: 0, items: [] }];
  await backend({ getConnection: async () => conn }).replaceState(state);
});

test("POS agrega cartera antigua de clientes registrados al carrito sin alterar deuda ni stock", () => {
  const state = fixture();
  state.customers = [{ id: "customer_1", nombre: "Ana", documento: "123" }];
  const elements = { posLegacyCustomer: { value: "customer_1" }, posLegacyBalance: { value: "100000" }, posLegacyPayment: { value: "20000" }, posLegacyNotes: { value: "Abono de noviembre" } };
  const app = frontend(state, elements);
  app.setPosTab("cartera_antigua");
  app.selectLegacyCustomer("customer_1");
  assert.match(app.renderPOS(state), /Agregar cartera antigua/);
  assert.match(app.renderPOS(state), /Ana - 123/);
  app.addLegacyPaymentToCart();
  assert.equal(vm.runInContext("appState.cart[0].precio", app), 20000);
  assert.equal(vm.runInContext("appState.cart[0].saldoPosterior", app), 80000);
  assert.equal(state.products[0].stockActual, 10);
  assert.equal((state.legacyDebts || []).length, 0);
  app.updateCartQuantity(0, 3);
  app.changeCartQuantity(0, 1);
  assert.equal(vm.runInContext("appState.cart[0].cantidad", app), 1);
  app.addLegacyPaymentToCart();
  assert.equal(vm.runInContext("appState.cart.length", app), 1);
  app.removeFromCart(0);
  elements.posLegacyPayment.value = "100001";
  app.addLegacyPaymentToCart();
  assert.equal(vm.runInContext("appState.cart.length", app), 0);
  elements.posLegacyPayment.value = "20000";
  elements.posLegacyCustomer.value = "missing";
  app.addLegacyPaymentToCart();
  assert.equal(vm.runInContext("appState.cart.length", app), 0);
});

test("cobro de cartera antigua conserva saldo por cliente, genera factura e ingresos sin tocar inventario", async () => {
  const state = fixture();
  state.customers = [{ id: "customer_1", nombre: "Ana" }];
  const elements = {
    posLegacyCustomer: { value: "customer_1" }, posLegacyBalance: { value: "100000" }, posLegacyPayment: { value: "20000" }, posLegacyNotes: { value: "Deuda anterior" },
    clienteSelect: { value: "customer_1" }, metodoSelect: { value: "Efectivo" },
    modalContent: { innerHTML: "", appendChild: element => { elements.invoiceMarkup = element.innerHTML; } }, modalBackdrop: { classList: { add: () => {} } }, thermalPrintRoot: { innerHTML: "" }
  };
  const app = frontend(state, elements);
  app.document.createElement = () => ({ innerHTML: "", className: "" });
  vm.runInContext("saveDB = async () => true;", app);
  app.addLegacyPaymentToCart();
  await app.confirmarVenta();
  assert.equal(state.legacyDebts.length, 1);
  assert.equal(state.legacyDebts[0].monto, 100000);
  assert.equal(app.getLegacyDebtBalance(state.legacyDebts[0]), 80000);
  assert.equal(state.sales[0].total, 20000);
  assert.equal(state.products[0].stockActual, 10);
  app.verFactura(state.sales[0].id);
  for (const markup of [elements.invoiceMarkup, elements.thermalPrintRoot.innerHTML]) {
    assert.match(markup, /Ana/);
    assert.match(markup, /Saldo anterior:/);
    assert.match(markup, /Saldo restante:/);
    assert.match(markup, /80\.000/);
    assert.match(markup, /Deuda anterior/);
  }
  elements.posLegacyBalance.value = "999";
  elements.posLegacyPayment.value = "30000";
  app.addLegacyPaymentToCart();
  await app.confirmarVenta();
  assert.equal(state.legacyDebts.length, 1);
  assert.equal(app.getLegacyDebtBalance(state.legacyDebts[0]), 50000);
  assert.equal(state.sales[1].items[0].saldoAnterior, 80000);
  const reloadedState = JSON.parse(JSON.stringify(state));
  const reloaded = frontend(reloadedState);
  reloaded.selectLegacyCustomer("customer_1");
  assert.match(reloaded.renderLegacyDebtForm(reloadedState), /value="50000" readonly/);
  const metrics = app.calcularMetricasGenerales(state.sales);
  assert.equal(metrics.totalVentas, 50000);
  assert.equal(metrics.ingresosCarteraAntigua, 50000);
  assert.equal(metrics.ingresosProductos, 0);
  assert.equal(metrics.gananciaBruta, 0);
  assert.equal(app.ventasPorDia(state.sales)[0].total, 50000);
  const saleDate = new Date(state.sales[0].fecha);
  const month = `${saleDate.getFullYear()}-${String(saleDate.getMonth() + 1).padStart(2, "0")}`;
  assert.equal(app.filterSalesByPeriod(state.sales, month).length, 2);
  assert.equal(app.productosMasVendidos(state.sales).length, 0);
  assert.equal(app.ventasPorCategoria(state.sales).length, 0);
  assert.match(app.renderCartera(state), /Cartera antigua/);
  assert.match(app.renderCartera(state), /Abonar en POS/);
  assert.match(app.renderCartera(state), /50\.000/);
  const { app: deleteApp } = saleDeletionFrontend(state);
  vm.runInContext("saveDB = async () => true;", deleteApp);
  await deleteApp.eliminarVenta(state.sales[1].id);
  await deleteApp.confirmarEliminarVenta(state.sales[1].id);
  assert.equal(deleteApp.getLegacyDebtBalance(state.legacyDebts[0]), 80000);
  assert.equal(state.products[0].stockActual, 10);
});

test("abono antiguo puede cobrarse con productos y servicios descontando solo productos", async () => {
  const state = fixture();
  state.customers = [{ id: "customer_1", nombre: "Ana" }];
  const elements = { posLegacyCustomer: { value: "customer_1" }, posLegacyBalance: { value: "100000" }, posLegacyPayment: { value: "20000" }, posLegacyNotes: { value: "" }, clienteSelect: { value: "customer_1" }, metodoSelect: { value: "Efectivo" } };
  const app = frontend(state, elements);
  app.addLegacyPaymentToCart();
  app.cartFixture = [{ productId: "product_1", cantidad: 1, precio: 20000 }, { ...serviceItem }];
  vm.runInContext("appState.cart.push(...cartFixture); saveDB = async () => true;", app);
  await app.confirmarVenta();
  assert.equal(state.products[0].stockActual, 9);
  assert.equal(state.sales[0].total, 220000);
  assert.equal(app.getLegacyDebtBalance(state.legacyDebts[0]), 80000);
  assert.equal(app.calcularMetricasGenerales(state.sales).gananciaBruta, 160000);
});

test("abono antiguo no admite crédito u otro cliente y un fallo no crea deuda ni reduce saldo", async () => {
  const state = fixture();
  state.customers = [{ id: "customer_1", nombre: "Ana" }, { id: "customer_2", nombre: "Luz" }];
  const elements = { posLegacyCustomer: { value: "customer_1" }, posLegacyBalance: { value: "100000" }, posLegacyPayment: { value: "20000" }, posLegacyNotes: { value: "" }, clienteSelect: { value: "customer_2" }, metodoSelect: { value: "Efectivo" } };
  const app = frontend(state, elements);
  app.addLegacyPaymentToCart();
  vm.runInContext("saveDB = async () => false;", app);
  await app.confirmarVenta();
  assert.equal(state.sales.length, 0);
  elements.clienteSelect.value = "customer_1";
  elements.metodoSelect.value = "Credito";
  await app.confirmarVenta();
  assert.equal(state.sales.length, 0);
  elements.metodoSelect.value = "Efectivo";
  await app.confirmarVenta();
  assert.equal((state.legacyDebts || []).length, 0);
  assert.equal(vm.runInContext("db.sales.length", app), 0);
  assert.equal(vm.runInContext("appState.cart.length", app), 1);
  assert.equal(state.products[0].stockActual, 10);
  vm.runInContext("saveDB = async () => true;", app);
  await app.confirmarVenta();
  assert.equal(app.getLegacyDebtBalance(state.legacyDebts[0]), 80000);
});

test("cartera antigua persiste por cliente sin guardar abonos como productos", async () => {
  const state = fixture();
  state.customers = [{ id: "customer_1", nombre: "Ana" }];
  state.legacyDebts = [{ id: "legacy_1", customerId: "customer_1", monto: 100000, fecha: "2026-11-02T12:00:00Z" }];
  state.sales = [{ id: "sale_legacy", clienteId: "customer_1", metodoPago: "Efectivo", fecha: "2026-11-02T12:00:00Z", total: 20000, items: [{ tipo: "cartera_antigua", debtId: "legacy_1", cantidad: 1, precio: 20000, saldoAnterior: 100000, saldoPosterior: 80000, observaciones: "Abono anterior al sistema" }] }];
  const queries = [];
  const conn = { query: async (sql, values) => { queries.push({ sql, values }); return [[]]; }, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {} };
  const tables = {
    customers: state.customers,
    sales: state.sales.map(sale => ({ ...sale, items: undefined })),
    legacy_debts: state.legacyDebts.map(debt => ({ ...debt, monto: "100000.00" })),
    sale_legacy_payments: [{ saleId: "sale_legacy", debtId: "legacy_1", precio: "20000.00", saldoAnterior: "100000.00", saldoPosterior: "80000.00", observaciones: "Abono anterior al sistema" }]
  };
  const store = backend({ getConnection: async () => conn, query: async sql => [tables[/FROM (\w+)/.exec(sql)[1]] || []] });
  await store.replaceState(state);
  assert.equal(queries.filter(query => query.sql.startsWith("INSERT INTO sale_items ")).length, 0);
  assert.deepEqual(Array.from(queries.find(query => query.sql.startsWith("INSERT INTO sale_legacy_payments ")).values), ["sale_legacy", "legacy_1", 20000, 100000, 80000, "Abono anterior al sistema"]);
  const reloaded = await store.getState();
  assert.equal(reloaded.legacyDebts[0].monto, 100000);
  assert.equal(reloaded.sales[0].items[0].tipo, "cartera_antigua");
  assert.equal(reloaded.sales[0].items[0].saldoPosterior, 80000);
  assert.equal(reloaded.sales[0].items[0].customerId, "customer_1");
  state.sales[0].items[0].precio = 120000;
  await assert.rejects(store.replaceState(state), error => error.status === 400);
});

test("esquema de cartera y comisiones evita incompatibilidades con tablas antiguas", () => {
  const schema = fs.readFileSync(path.join(__dirname, "sql/schema.sql"), "utf8");
  const creditsTable = /CREATE TABLE IF NOT EXISTS customer_credits \(([\s\S]*?)\) ENGINE=InnoDB/.exec(schema)?.[1] || "";
  const salesTable = /CREATE TABLE IF NOT EXISTS sales \(([\s\S]*?)\) ENGINE=InnoDB/.exec(schema)?.[1] || "";
  assert.ok(creditsTable.includes("sale_id VARCHAR(50) NOT NULL UNIQUE"));
  assert.ok(creditsTable.includes("customer_id VARCHAR(50) NOT NULL"));
  assert.doesNotMatch(creditsTable, /FOREIGN KEY/i);
  assert.match(salesTable, /comision_porcentaje DECIMAL\(5,2\) NULL/);
  assert.match(salesTable, /comision_valor DECIMAL\(12,2\) NOT NULL DEFAULT 0/);
  assert.match(salesTable, /neto_recibido DECIMAL\(12,2\) NULL/);
  assert.match(salesTable, /comision_entidad_porcentaje DECIMAL\(5,2\) NULL/);
  assert.match(salesTable, /comision_entidad_valor DECIMAL\(12,2\) NOT NULL DEFAULT 0/);
  const saleItemsTable = /CREATE TABLE IF NOT EXISTS sale_items \(([\s\S]*?)\) ENGINE=InnoDB/.exec(schema)?.[1] || "";
  assert.match(saleItemsTable, /descuento_tipo VARCHAR\(20\) NOT NULL DEFAULT 'fijo'/);
  assert.match(saleItemsTable, /descuento_valor DECIMAL\(12,2\) NOT NULL DEFAULT 0/);
  assert.match(schema, /FOREIGN KEY \(credit_id\) REFERENCES customer_credits\(id\) ON DELETE CASCADE/);
  const customerPaymentsTable = /CREATE TABLE IF NOT EXISTS customer_payments \(([\s\S]*?)\) ENGINE=InnoDB/.exec(schema)?.[1] || "";
  assert.match(customerPaymentsTable, /comision_porcentaje DECIMAL\(5,2\) NULL/);
  assert.match(customerPaymentsTable, /monto_cobrado DECIMAL\(12,2\) NULL/);
  assert.match(customerPaymentsTable, /neto_recibido DECIMAL\(12,2\) NULL/);
});

test("lectura conserva el nombre historico aunque cambie el catalogo", async () => {
  const tables = {
    providers: [{ id: "provider_1", nombre: "Proveedor", activo: 0 }],
    products: [{ id: "product_1", nombre: "Shampoo", precioVentaDetal: "20000.00", precioCompra: "10000.00", codigoBarras: "00165840", activo: 1 }],
    services: [{ id: "service_1", nombre: "Nuevo nombre", precioSugerido: "200000.00", costoSugerido: null, activo: 0 }],
    sales: [{ id: "sale_1", subtotal: "180000.00", total: "185400.00", iva: "0.00", metodoPago: "Addi", comisionPorcentaje: "3.00", comisionValor: "5400.00", netoRecibido: "181692.00", comisionEntidadPorcentaje: "2.00", comisionEntidadValor: "3708.00" }, { id: "sale_2", subtotal: "20000.00", total: "18000.00", iva: "0.00", metodoPago: "Efectivo" }],
    sale_items: [{ saleId: "sale_2", productId: "product_1", cantidad: 1, precio: "20000.00", stockDescontado: 1, descuentoTipo: "porcentaje", descuentoValor: "10.00" }],
    customer_credits: [{ id: "credit_1", saleId: "sale_1", customerId: "customer_1", monto: "500000.00", fecha: "2026-10-15T12:00:00Z" }],
    customer_payments: [{ id: "payment_1", creditId: "credit_1", monto: "150000.00", fecha: "2026-10-16T12:00:00Z", metodoPago: "Nequi", observaciones: "Abono", comisionPorcentaje: "3.00", comisionValor: "4500.00", comisionEntidadPorcentaje: "2.67", comisionEntidadValor: "4300.00", montoCobrado: "154500.00", netoRecibido: "150200.00", saldoAnterior: "500000.00", saldoPosterior: "350000.00" }],
    sale_service_items: [{ saleId: "sale_1", serviceId: "service_1", nombre: "Alisado", cantidad: 1, precio: "180000.00", costo: "0.00", observaciones: "Cabello largo" }]
  };
  const store = backend({ query: async sql => [tables[/FROM (\w+)/.exec(sql)[1]] || []] });
  const state = await store.getState();
  assert.equal(state.providers[0].activo, false);
  assert.equal(state.products[0].codigoBarras, "00165840");
  assert.equal(state.services[0].activo, false);
  assert.equal(state.services[0].costoSugerido, null);
  assert.equal(state.sales[0].items[0].nombre, "Alisado");
  assert.equal(state.sales[0].items[0].precio, 180000);
  assert.equal(state.sales[0].items[0].costo, 0);
  assert.equal(state.sales[0].items[0].tipo, "servicio");
  assert.equal(state.sales[0].comisionPorcentaje, 3);
  assert.equal(state.sales[0].comisionValor, 5400);
  assert.equal(state.sales[0].netoRecibido, 181692);
  assert.equal(state.sales[0].comisionEntidadPorcentaje, 2);
  assert.equal(state.sales[0].comisionEntidadValor, 3708);
  assert.equal(state.sales[1].items[0].descuentoTipo, "porcentaje");
  assert.equal(state.sales[1].items[0].descuentoValor, 10);
  assert.equal(state.customerCredits[0].monto, 500000);
  assert.equal(state.customerPayments[0].monto, 150000);
  assert.equal(state.customerPayments[0].metodoPago, "Nequi");
  assert.equal(state.customerPayments[0].comisionValor, 4500);
  assert.equal(state.customerPayments[0].montoCobrado, 154500);
  assert.equal(state.customerPayments[0].netoRecibido, 150200);
  assert.equal(state.customerPayments[0].saldoAnterior, 500000);
  assert.equal(state.customerPayments[0].saldoPosterior, 350000);
});

test("inversion mensual resta costo vendido, no precio de venta ni descuentos", () => {
  const state = fixture();
  state.investmentMovements = [
    { id: "opening", tipo: "inicial", monto: 10000000, fecha: "2026-10-10T12:00:00" },
    { id: "entry", tipo: "entrada", monto: 4000000, fecha: "2026-10-20T12:00:00" }
  ];
  state.sales = [
    { fecha: "2026-10-09T12:00:00", items: [{ productId: "product_1", cantidad: 1, precio: 9000000 }] },
    { fecha: "2026-10-15T12:00:00", items: [
      { productId: "product_1", cantidad: 1, precio: 6000000, costoCompra: 5000000, descuentoTipo: "fijo", descuentoValor: 1000000 },
      { ...serviceItem }, { tipo: "cartera_antigua", precio: 999999, cantidad: 1 }
    ] },
    { fecha: "2026-11-05T12:00:00", items: [{ productId: "product_1", cantidad: 1, precio: 3000000, costoCompra: 2000000 }] }
  ];
  const app = frontend(state);
  const october = app.calcularInversionMensual(state, "2026-10");
  assert.equal(october.saldoInicial, 10000000);
  assert.equal(october.ventas, 5000000);
  assert.equal(october.entradas, 4000000);
  assert.equal(october.saldo, 9000000);
  const november = app.calcularInversionMensual(state, "2026-11");
  assert.equal(november.saldoInicial, 9000000);
  assert.equal(november.saldo, 7000000);
  assert.equal(app.calcularInversionMensual(state, "2026-09"), null);
  state.sales.push({ fecha: "2026-11-06T12:00:00", items: [{ productId: "product_1", cantidad: 1, precio: 9000000, costoCompra: 8000000 }] });
  assert.equal(app.calcularInversionMensual(state, "2026-11").saldo, -1000000);
});

test("shampoo vendido en 40000 descuenta 28000 de inversion y conserva el costo al recargar", async () => {
  const state = fixture();
  state.products[0].precioCompra = 28000;
  state.investmentMovements = [{ id: "opening", tipo: "inicial", monto: 42851755, fecha: "2026-01-01T00:00:00Z" }];
  const app = frontend(state);
  app.cartFixture = [{ productId: "product_1", nombre: "Shampoo", cantidad: 1, precio: 40000 }];
  vm.runInContext("appState.cart = cartFixture; saveDB = async () => true;", app);
  await app.confirmarVenta();
  assert.equal(state.sales[0].total, 40000);
  assert.equal(state.sales[0].items[0].costoCompra, 28000);
  const date = new Date(state.sales[0].fecha);
  const period = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
  let summary = app.calcularInversionMensual(state, period);
  assert.equal(summary.ventas, 28000);
  assert.equal(summary.saldo, 42823755);
  state.products[0].precioCompra = 35000;
  const inserts = [];
  const conn = { query: async (sql, values) => { if (sql.startsWith("INSERT INTO sale_items ")) inserts.push(values); return [[]]; }, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {} };
  await backend({ getConnection: async () => conn }).replaceState(state);
  assert.equal(inserts[0][7], 28000);
  const store = backend({ query: async sql => {
    if (sql.includes("FROM sale_items")) return [[{ saleId: state.sales[0].id, productId: "product_1", cantidad: 1, precio: "40000.00", costoCompra: "28000.00", stockDescontado: 1 }]];
    if (sql.includes("FROM sales")) return [[{ ...state.sales[0], items: undefined }]];
    if (sql.includes("FROM investment_movements")) return [state.investmentMovements];
    if (sql.includes("FROM products")) return [state.products];
    return [[]];
  } });
  const reloaded = await store.getState();
  summary = app.calcularInversionMensual(reloaded, period);
  assert.equal(summary.ventas, 28000);
  assert.equal(summary.saldo, 42823755);
  assert.equal(summary.costosEstimados, false);
  reloaded.sales[0].items[0].costoCompra = 0;
  assert.equal(app.calcularInversionMensual(reloaded, period).ventas, 0);
});

test("ventas anteriores usan costo actual con aviso y excluyen productos sin salida de stock", () => {
  const state = fixture();
  state.products[0].precioCompra = 28000;
  state.investmentMovements = [{ id: "opening", tipo: "inicial", monto: 42851755, fecha: "2026-10-01T00:00:00" }];
  state.sales = [{ fecha: "2026-10-15T12:00:00", items: [
    { productId: "product_1", cantidad: 1, precio: 40000 },
    { productId: "product_1", cantidad: 1, precio: 40000, stockDescontado: false },
    { ...serviceItem }, { tipo: "cartera_antigua", cantidad: 1, precio: 10000 }
  ] }];
  const app = frontend(state);
  const summary = app.calcularInversionMensual(state, "2026-10");
  assert.equal(summary.ventas, 28000);
  assert.equal(summary.saldo, 42823755);
  assert.equal(summary.costosEstimados, true);
  app.setInvestmentPeriod("2026-10");
  const markup = app.renderInvestmentSummary(state);
  assert.match(markup, /Costo de productos vendidos/);
  assert.match(markup, /ventas anteriores sin costo guardado/);
});

test("primera activacion usa inventario disponible a costo y conserva el saldo al recargar", async () => {
  const state = fixture();
  const app = frontend(state);
  let prompt;
  app.confirm = message => { prompt = message; return true; };
  vm.runInContext("saveDB = async () => true;", app);
  assert.match(app.renderInvestmentSummary(state), /Iniciar control con este saldo/);
  assert.equal(app.getInventoryCost(state), 100000);
  await app.iniciarInversionMensual();
  assert.ok(prompt.includes(vm.runInContext("formatCurrency(100000)", app)));
  assert.equal(state.investmentMovements[0].monto, 100000);
  const originalDate = state.investmentMovements[0].fecha;
  state.products[0].stockActual = 1;
  await app.iniciarInversionMensual();
  assert.equal(state.investmentMovements.length, 1);
  assert.equal(state.investmentMovements[0].fecha, originalDate);
  const reloaded = JSON.parse(JSON.stringify(state));
  const restored = frontend(reloaded);
  const date = new Date(originalDate);
  const period = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
  assert.equal(restored.calcularInversionMensual(reloaded, period).saldoInicial, 100000);
  assert.equal(restored.getInventoryCost(reloaded), 10000);
});

test("activar inversion puede cancelarse o fallar sin conservar un saldo inicial falso", async () => {
  const state = fixture();
  const app = frontend(state);
  app.confirm = () => false;
  await app.iniciarInversionMensual();
  assert.equal(state.investmentMovements, undefined);
  app.confirm = () => true;
  vm.runInContext("saveDB = async () => false;", app);
  await app.iniciarInversionMensual();
  assert.equal(state.investmentMovements, undefined);
  assert.equal(app.calcularInversionMensual(state, "2026-11"), null);
});

test("entradas valorizan solo unidades agregadas al costo del momento sin revalorizar el historial", () => {
  const state = fixture();
  const app = frontend(state);
  app.registrarEntradaInversion(state.products[0], 0);
  assert.equal(state.investmentMovements, undefined);
  state.investmentMovements = [{ id: "opening", tipo: "inicial", monto: 100000, fecha: "2026-11-01T12:00:00" }];
  app.registrarEntradaInversion(state.products[0], 8);
  assert.equal(state.investmentMovements[1].monto, 20000);
  assert.equal(state.investmentMovements[1].productId, "product_1");
  state.products[0].precioCompra = 15000;
  app.registrarEntradaInversion(state.products[0], 10);
  app.registrarEntradaInversion(state.products[0], 12);
  assert.equal(state.investmentMovements.length, 2);
  app.registrarEntradaInversion(state.products[0], 9);
  assert.equal(state.investmentMovements[2].monto, 15000);
  assert.equal(state.investmentMovements[1].monto, 20000);
});

test("selector de inversion es independiente y los meses sin control no muestran saldos inventados", () => {
  const state = fixture();
  state.investmentMovements = [{ id: "opening", tipo: "inicial", monto: 500000, fecha: "2026-10-10T12:00:00" }];
  const app = frontend(state);
  const salesPeriod = vm.runInContext("appState.periodo", app);
  app.setInvestmentPeriod("2026-10");
  assert.equal(vm.runInContext("appState.periodo", app), salesPeriod);
  assert.match(app.renderInvestmentSummary(state), /id="investmentMonth".*value="2026-10"/);
  assert.match(app.renderInvestmentSummary(state), /Saldo de inversión al cierre/);
  app.setInvestmentPeriod("2026-09");
  assert.match(app.renderInvestmentSummary(state), /Sin datos/);
  app.setInvestmentPeriod("invalid");
  assert.equal(vm.runInContext("appState.investmentPeriod", app), "2026-09");
});

test("formulario de productos registra entradas al guardar y revierte producto y entrada si falla", async () => {
  for (const isNew of [false, true]) {
    const state = fixture();
    state.investmentMovements = [{ id: "opening", tipo: "inicial", monto: 100000, fecha: "2026-11-01T12:00:00Z" }];
    let submit;
    const elements = {
      modalContent: { innerHTML: "", appendChild: () => {} },
      modalBackdrop: { classList: { add: () => {}, remove: () => {} } },
      btnCancelProduct: { addEventListener: () => {} },
      productImageUpload: { addEventListener: () => {} },
      productForm: { addEventListener: (event, handler) => { if (event === "submit") submit = handler; } },
      productName: { value: "Shampoo" }, productCategory: { value: "Capilar" }, productBrand: { value: "Marca" },
      productBarcode: { value: "" }, productPriceBuy: { value: "12000" }, productPriceSell: { value: "20000" },
      productPriceWholesale: { value: "" }, productStock: { value: isNew ? "2" : "12" },
      productMinStock: { value: "2" }, productProvider: { value: "" }, productImage: { value: "" }
    };
    const app = frontend(state, elements);
    app.document.createElement = () => ({ innerHTML: "", className: "" });
    app.showEditProductModal(isNew ? undefined : "product_1");
    vm.runInContext("saveDB = async () => false;", app);
    await submit({ preventDefault: () => {} });
    assert.equal(state.products.length, 1);
    assert.equal(state.products[0].stockActual, 10);
    assert.equal(state.products[0].precioCompra, 10000);
    assert.equal(state.investmentMovements.length, 1);
    vm.runInContext("saveDB = async () => true;", app);
    await submit({ preventDefault: () => {} });
    assert.equal(state.products.length, isNew ? 2 : 1);
    assert.equal(state.investmentMovements.length, 2);
    assert.equal(state.investmentMovements[1].monto, 24000);
    if (!isNew) {
      await submit({ preventDefault: () => {} });
      assert.equal(state.investmentMovements.length, 2);
    }
  }
});

test("inversion persiste en MySQL y los respaldos antiguos no borran el registro", async () => {
  const queries = [];
  const conn = { query: async (sql, values) => { queries.push({ sql, values }); return [[]]; }, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {} };
  const state = fixture();
  state.investmentMovements = [
    { id: "opening", tipo: "inicial", monto: 500000, fecha: "2026-10-10T12:00:00Z" },
    { id: "entry", tipo: "entrada", monto: 50000, fecha: "2026-10-11T12:00:00Z", productId: "product_1" }
  ];
  const store = backend({ getConnection: async () => conn, query: async sql => sql.includes("FROM investment_movements") ?
    [[{ id: "opening", tipo: "inicial", monto: "500000.00", fecha: "2026-10-10T12:00:00Z" }]] : [[]] });
  await store.replaceState(state);
  const inserts = queries.filter(query => query.sql.startsWith("INSERT INTO investment_movements "));
  assert.equal(inserts.length, 2);
  assert.equal(inserts[0].values[3], 500000);
  assert.equal(inserts[1].values[3], 50000);
  assert.equal(inserts[1].values[4], "product_1");
  assert.equal((await store.getState()).investmentMovements[0].monto, 500000);
  queries.length = 0;
  await store.replaceState(fixture());
  assert.equal(queries.some(query => query.sql === "DELETE FROM investment_movements"), false);
  for (const invalid of [
    [{ id: "entry", tipo: "entrada", monto: 1, fecha: "2026-10-10" }],
    [{ id: "opening", tipo: "inicial", monto: -1, fecha: "2026-10-10" }],
    [{ id: "opening", tipo: "inicial", monto: 1, fecha: "invalid" }]
  ]) {
    await assert.rejects(store.replaceState({ ...fixture(), investmentMovements: invalid }), error => error.status === 400);
  }
});

test("dashboard muestra todos los productos con stock bajo sin limitar la lista a seis", () => {
  const state = fixture();
  state.products = Array.from({ length: 51 }, (_, index) => ({
    ...fixture().products[0], id: `low_${index}`, nombre: `Alerta producto ${index}`, stockActual: index % 2, stockMinimo: 2
  }));
  state.products.push({ ...fixture().products[0], nombre: "Producto con stock suficiente", stockActual: 2, stockMinimo: 2 });
  const app = frontend(state);
  vm.runInContext("calcularAlertas = () => {};", app);

  const dashboard = app.renderDashboard(state);
  assert.equal((dashboard.match(/class="status-card /g) || []).length, 51);
  assert.match(dashboard, /text-amber-700">51<\/p>/);
  for (const product of state.products.slice(0, 51)) {
    assert.ok(dashboard.includes(`<p class="font-semibold text-sm">${product.nombre}</p>`));
  }
  assert.doesNotMatch(dashboard, /Producto con stock suficiente/);

  state.products.push({ ...state.products[0], id: "extra", nombre: "Alerta adicional" });
  assert.equal((app.renderDashboard(state).match(/class="status-card /g) || []).length, 52);
  state.products = [];
  assert.match(app.renderDashboard(state), /Sin alertas/);
});

test("dashboard separa ventas de productos y servicios sin mostrar el aviso de costo faltante", () => {
  const state = fixture();
  state.sales = [{ fecha: "2026-10-15T12:00:00Z", total: 250000, items: [
    { productId: "product_1", cantidad: 1, precio: 20000 }, serviceItem,
    { ...serviceItem, serviceId: "service_2", nombre: "Henna", precio: 50000, costo: null }
  ] }];
  const app = frontend(state);
  vm.runInContext("appState.periodo = 'todo'; calcularAlertas = () => {};", app);

  const dashboard = app.renderDashboard(state);
  assert.match(dashboard, /Total vendido en productos/);
  assert.match(dashboard, /Total vendido en servicios/);
  assert.ok(dashboard.includes(vm.runInContext("formatCurrency(20000)", app)));
  assert.ok(dashboard.includes(vm.runInContext("formatCurrency(230000)", app)));
  const profitCard = dashboard.match(/<div class="kpi-card"><p class="text-xs uppercase text-slate-500">Ganancia de productos<\/p><p class="mt-2 text-2xl font-bold metric-up">.*?<\/p><\/div>/)?.[0];
  assert.ok(profitCard);
  assert.ok(profitCard.includes(vm.runInContext("formatCurrency(10000)", app)));
  assert.ok(!profitCard.includes(vm.runInContext("formatCurrency(160000)", app)));
  assert.doesNotMatch(dashboard, /servicios sin costo registrado/);
});

test("servicios se filtran por mes sin entrar en inversion ni stock bajo", () => {
  const state = fixture();
  state.sales = [
    { fecha: "2026-09-30T12:00:00", total: 180000, items: [{ ...serviceItem }] },
    { fecha: "2026-10-01T12:00:00", total: 180000, items: [{ ...serviceItem }] }
  ];
  const app = frontend(state);
  vm.runInContext("appState.periodo = '2026-10'; calcularAlertas = () => {};", app);
  assert.equal(app.filterSalesByPeriod(state.sales, "2026-10").length, 1);
  const dashboard = app.renderDashboard(state);
  assert.match(dashboard, /100[.\s]000/);
  assert.match(app.renderReportes(state), /Alisado/);
  assert.equal(app.productosMasVendidos(state.sales).length, 0);
  assert.equal(app.ventasPorCategoria(state.sales).length, 0);
});

test("catalogo inicial contiene los cinco procedimientos con precios variables", () => {
  const app = frontend();
  const services = vm.runInContext("defaultServices", app);
  assert.deepEqual(Array.from(services, service => service.nombre), ["Alisado", "Terapia capilar", "Hidratación", "Henna", "Lifting de pestañas"]);
  assert.ok(services.every(service => service.precioSugerido === null && service.costoSugerido === null && service.activo));
  const schema = fs.readFileSync(path.join(__dirname, "sql/schema.sql"), "utf8");
  for (const id of ["svc_alisado", "svc_terapia_capilar", "svc_hidratacion", "svc_henna", "svc_lifting_pestanas"]) assert.match(schema, new RegExp(id));
  assert.match(schema, /WHERE NOT EXISTS \(SELECT 1 FROM services WHERE nombre = 'Alisado'\)/);
  assert.match(schema, /SET nombre = 'Lifting de pestañas'[\s\S]*litfing pestañas/);
});

test("POS agrega el servicio elegido del catalogo con valor y observaciones acordados", () => {
  const state = fixture();
  const elements = {
    posServicePrice: { value: "" },
    posServiceCost: { value: "" },
    posServiceNotes: { value: "Cabello largo" }
  };
  const app = frontend(state, elements);
  vm.runInContext("appState.posTab = 'servicios';", app);
  const markup = app.renderPOS(state);
  assert.match(markup, /id="posServiceSelect"/);
  assert.match(markup, /id="posServicePrice"/);
  assert.doesNotMatch(markup, /Agregar servicio<\/button>/);
  app.onPosServiceSelected("service_1");
  assert.equal(elements.posServicePrice.value, 200000);
  elements.posServicePrice.value = "180000";
  elements.posServiceCost.value = "30000";
  app.addSelectedServiceToCart();
  const cart = vm.runInContext("appState.cart", app);
  assert.equal(cart[0].serviceId, "service_1");
  assert.equal(cart[0].precio, 180000);
  assert.equal(cart[0].costo, 30000);
  assert.equal(cart[0].observaciones, "Cabello largo");
  assert.equal(state.products[0].stockActual, 10);
});

test("historial lista cada procedimiento cobrado y permite abrir su factura", () => {
  const state = fixture();
  state.customers = [{ id: "customer_1", nombre: "María" }];
  state.sales = [{ id: "sale_1", fecha: "2026-10-15T12:00:00Z", clienteId: "customer_1", metodoPago: "Tarjeta", total: 230000, items: [
    { productId: "product_1", cantidad: 1, precio: 50000 },
    { ...serviceItem, nombre: "Terapia capilar", precio: 180000, observaciones: "Cabello largo" },
    { ...serviceItem, nombre: "Henna", precio: 50000, costo: null, observaciones: "Castaño" }
  ] }];
  const app = frontend(state);
  vm.runInContext("appState.servicesTab = 'historial';", app);
  const history = app.renderServicios(state);
  assert.match(history, /Historial de realizados <span class="ml-1 text-xs">2<\/span>/);
  assert.match(history, /Terapia capilar/);
  assert.match(history, /Henna/);
  assert.match(history, /María/);
  assert.match(history, /Tarjeta/);
  assert.match(history, /verFactura\(this.dataset.saleId\)/);
  assert.doesNotMatch(history, /Shampoo/);
  assert.doesNotMatch(app.renderServicios(state, "Castaño"), /Terapia capilar/);
});

test("recibo para impresora térmica de 58 mm incluye datos y detalle sin imprimir la aplicación", () => {
  const state = fixture();
  state.customers = [{ id: "customer_1", nombre: "María López", documento: "12345" }];
  state.sales = [{ id: "sale_thermal_1", fecha: "2026-10-29T12:00:00Z", clienteId: "customer_1", metodoPago: "Efectivo", subtotal: 230000, iva: 0, total: 230000, items: [
    { productId: "product_1", cantidad: 2, precio: 25000 },
    { ...serviceItem, nombre: "Terapia capilar", precio: 180000, observaciones: "Cabello largo" }
  ] }];
  let invoiceMarkup = "";
  const printRoot = { innerHTML: "" };
  let printCalls = 0;
  const app = frontend(state, {
    modalContent: { innerHTML: "", appendChild: element => { invoiceMarkup = element.innerHTML; } },
    modalBackdrop: { classList: { add: () => {}, remove: () => {} } },
    thermalPrintRoot: printRoot
  });
  app.document.createElement = () => ({ className: "", innerHTML: "" });
  app.window = { print: () => { printCalls += 1; } };
  app.verFactura("sale_thermal_1");
  assert.match(printRoot.innerHTML, /id="thermalReceipt"/);
  assert.match(printRoot.innerHTML, /ANDRE CG/);
  assert.match(printRoot.innerHTML, /María López/);
  assert.match(printRoot.innerHTML, /12345/);
  assert.match(printRoot.innerHTML, /Terapia capilar/);
  assert.match(printRoot.innerHTML, /Cabello largo/);
  assert.doesNotMatch(printRoot.innerHTML, /IVA/);
  assert.match(printRoot.innerHTML, /RECIBO DE VENTA/);
  assert.match(printRoot.innerHTML, /src="Logo_AndreCG_thermal\.png"/);
  assert.match(printRoot.innerHTML, /ANDRE CG/);
  assert.match(printRoot.innerHTML, /Mujer Mágica - Tienda de belleza/);
  assert.match(printRoot.innerHTML, /Centro comercial Feria de los Plátanos, local 3 - Armenia/);
  assert.match(printRoot.innerHTML, /Tel: 3175769914/);
  assert.doesNotMatch(printRoot.innerHTML, /900\.123\.456-7/);
  assert.ok(fs.existsSync(path.join(__dirname, "../Fuentes/Logo_AndreCG.jpg")));
  assert.ok(fs.existsSync(path.join(__dirname, "../Fuentes/Logo_AndreCG_thermal.png")));
  assert.match(html, /@page \{ margin: 0; \}/);
  assert.match(html, /width: 48mm !important/);
  assert.match(html, /body > :not\(#thermalPrintRoot\) \{ display: none !important/);
  assert.doesNotMatch(html, /#thermalReceipt \{ position: fixed/);
  app.imprimirFactura();
  assert.equal(printCalls, 1);
});

test("catalogo prioriza el servicio activo sobre una copia inicial inactiva", () => {
  const state = fixture();
  state.services = [
    { id: "service_existing", nombre: "Alisado", precioSugerido: 250000, costoSugerido: null, activo: true },
    { id: "svc_alisado", nombre: "Alisado", precioSugerido: null, costoSugerido: null, activo: false }
  ];
  const catalog = frontend(state).renderServicios(state);
  assert.equal((catalog.match(/>Alisado<\/td>/g) || []).length, 1);
  assert.match(catalog, /250[.\s]000/);
  assert.doesNotMatch(catalog, /Inactivo/);
});

test("proveedores se muestran en tabla y protegen historial al eliminar", async () => {
  const state = fixture();
  state.providers = [{ id: "provider_1", nombre: "Proveedor Uno", contacto: "Ana", telefono: "123", email: "ana@example.com", activo: false }];
  const app = frontend(state);
  const table = vm.runInContext("renderProveedores(fixture)", app);
  assert.match(table, /<table/);
  assert.match(table, /Proveedor Uno/);
  assert.match(table, /Inactivo/);
  assert.match(table, /setProviderActive\('provider_1', true\)/);
  assert.match(table, /eliminarProveedor\('provider_1'\)/);

  state.products[0].proveedor = "provider_1";
  await app.eliminarProveedor("provider_1");
  assert.equal(state.providers.length, 1);
});

test("proveedor inactivo conserva su estado al guardar y puede reactivarse", async () => {
  const state = fixture();
  const provider = { id: "provider_1", nombre: "Proveedor Uno", activo: false };
  state.providers.push(provider);
  const app = frontend(state);
  vm.runInContext("saveDB = async () => true;", app);
  await app.setProviderActive("provider_1", true);
  assert.equal(provider.activo, true);
});

const puntosMagicosScript = fs.readFileSync(path.join(__dirname, "../Fuentes/puntos-magicos.js"), "utf8");

function loyaltyFrontend(state, { balance = 120, rewards = [], fetchHandler } = {}) {
  const elements = {
    modalContent: { innerHTML: "", appendChild(el) { this.markup = el.innerHTML; } },
    modalBackdrop: { classList: { add: () => {}, remove: () => {} } },
    commissionSelect: { value: "", addEventListener: () => {} },
    creditInitialPaymentAmount: { value: "0", addEventListener: () => {} },
    pmPosBalanceBox: { innerHTML: "" },
    pmPosRewardsGrid: { innerHTML: "" }
  };
  const timers = [];
  const redeemedCalls = [];
  const reversedCalls = [];
  const context = vm.createContext({
    fixture: state, console, Intl, Date,
    confirm: () => true,
    MutationObserver: class { observe() {} },
    document: {
      documentElement: {},
      createElement: () => ({ className: "", innerHTML: "" }),
      querySelector: () => ({ textContent: "" }),
      querySelectorAll: () => [],
      getElementById: id => elements[id] || (id === "toastHost" ? null : ({ value: id === "metodoSelect" ? "Efectivo" : "", dataset: { base: "0" }, classList: { toggle: () => {}, add: () => {}, remove: () => {} }, setAttribute: () => {} }))
    },
    localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout: fn => { timers.push(fn); },
    clearTimeout: () => {},
    setInterval: () => {},
    fetch: async (url, init = {}) => {
      if (fetchHandler) return fetchHandler(url, init);
      const method = init.method || "GET";
      if (url.includes("/loyalty/rewards")) {
        return { ok: true, status: 200, json: async () => ({ items: rewards }) };
      }
      if (url.includes("/loyalty/accounts/") && url.endsWith("/balance")) {
        return { ok: true, status: 200, json: async () => ({ availablePoints: balance, nextExpiration: null }) };
      }
      if (method === "POST" && url.endsWith("/loyalty/redemptions")) {
        const body = JSON.parse(init.body);
        const id = `lred_${redeemedCalls.length + 1}`;
        redeemedCalls.push({ id, ...body });
        return { ok: true, status: 201, json: async () => ({ status: "CREATED", redemption: { id } }) };
      }
      if (method === "POST" && url.endsWith("/loyalty/redemptions/reversals")) {
        reversedCalls.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({ status: "REVERSED" }) };
      }
      return { ok: true, status: 200, json: async () => ({ status: "SKIPPED", pointsAwarded: 0 }) };
    }
  });
  context.window = context;
  context.tailwind = {};
  vm.runInContext(puntosMagicosScript, context);
  vm.runInContext(script.slice(0, script.indexOf("    // ==================== EVENTOS")), context);
  vm.runInContext("db = fixture; renderView = () => {}; updateCartBadge = () => {}; cerrarModal = () => {};", context);
  const getCart = () => vm.runInContext("appState.cart", context);
  return { app: context, elements, timers, redeemedCalls, reversedCalls, getCart };
}

test("canje de puntos vive en la pestaña POS 'Canjear puntos' y no en el modal Procesar venta", async () => {
  const state = fixture();
  state.customers = [{ id: "cust_1", nombre: "Camila", documento: "1010" }];
  const rewards = [{ id: "lrew_1", productId: "product_1", productName: "Shampoo", pointsCost: 50, stock: 10, active: true }];
  const { app, elements, timers, getCart } = loyaltyFrontend(state, { balance: 120, rewards });

  app.setPosTab("canje_puntos");
  const posMarkup = app.renderPOS(state);
  assert.match(posMarkup, /Canjear puntos/);
  assert.match(posMarkup, /Canjear Puntos Mágicos/);
  assert.doesNotMatch(posMarkup, /barcodeScannerInput/);

  app.PuntosMagicos.selectPosCustomer("cust_1");
  app.renderPOS(state);
  while (timers.length) await timers.shift()();
  assert.match(elements.pmPosBalanceBox.innerHTML, /120 puntos disponibles/);
  assert.match(elements.pmPosRewardsGrid.innerHTML, /Agregar premio al carrito/);

  app.PuntosMagicos.addRewardToCart("lrew_1");
  assert.equal(getCart().length, 1);
  assert.equal(getCart()[0].tipo, "premio_puntos");
  assert.equal(getCart()[0].pointsCost, 50);

  const posWithCart = app.renderPOS(state);
  assert.match(posWithCart, /Premio Puntos Mágicos/);
  assert.match(posWithCart, /Puntos a canjear:/);

  app.procesarVenta();
  assert.doesNotMatch(elements.modalContent.markup, /pmRewardBox/);
  assert.doesNotMatch(elements.modalContent.markup, /pmRewardSelect/);
  assert.match(elements.modalContent.markup, /Confirmar canje de puntos/);
  assert.match(elements.modalContent.markup, /Puntos Mágicos \(canje\)/);
});

test("canje puro de premio en carrito cierra en $0 sin exigir otro producto y descuenta stock", async () => {
  const state = fixture();
  state.customers = [{ id: "cust_1", nombre: "Camila", documento: "1010" }];
  state.products[0].stockActual = 2;
  const rewards = [{ id: "lrew_1", productId: "product_1", productName: "Shampoo", pointsCost: 50, stock: 2, active: true }];
  const { app, elements, timers, redeemedCalls, getCart } = loyaltyFrontend(state, { balance: 120, rewards });

  app.setPosTab("canje_puntos");
  app.PuntosMagicos.selectPosCustomer("cust_1");
  app.renderPOS(state);
  while (timers.length) await timers.shift()();

  // Agrega 1 unidad como premio y 1 como venta normal: stock total es 2, una tercera unidad debe bloquearse.
  app.PuntosMagicos.addRewardToCart("lrew_1");
  app.setPosTab("productos");
  app.addToCart("product_1", "Shampoo", 20000);
  app.addToCart("product_1", "Shampoo", 20000);
  assert.equal(getCart().length, 2);
  assert.equal(getCart()[1].cantidad, 1);

  // Quitamos el producto pago para probar el canje puro en $0.
  app.removeFromCart(1);
  elements.clienteSelect = { value: "cust_1" };
  elements.metodoSelect = { value: "Puntos Mágicos" };
  vm.runInContext("saveDB = async () => true;", app);
  await app.confirmarVenta();

  assert.equal(redeemedCalls.length, 1);
  assert.equal(redeemedCalls[0].customerId, "cust_1");
  assert.equal(redeemedCalls[0].rewardId, "lrew_1");
  assert.equal(state.sales.length, 1);
  assert.equal(state.sales[0].total, 0);
  assert.equal(state.sales[0].metodoPago, "Puntos Mágicos");
  assert.equal(state.products[0].stockActual, 1);
  assert.equal(getCart().length, 0);
});

test("si falla saveDB tras canjear premios del carrito, se revierten las redenciones y el stock", async () => {
  const state = fixture();
  state.customers = [{ id: "cust_1", nombre: "Camila", documento: "1010" }];
  state.products[0].stockActual = 5;
  const rewards = [{ id: "lrew_1", productId: "product_1", productName: "Shampoo", pointsCost: 40, stock: 5, active: true }];
  const { app, elements, timers, redeemedCalls, reversedCalls, getCart } = loyaltyFrontend(state, { balance: 100, rewards });

  app.setPosTab("canje_puntos");
  app.PuntosMagicos.selectPosCustomer("cust_1");
  app.renderPOS(state);
  while (timers.length) await timers.shift()();

  app.PuntosMagicos.addRewardToCart("lrew_1");
  app.PuntosMagicos.addRewardToCart("lrew_1");
  assert.equal(getCart().length, 2);

  elements.clienteSelect = { value: "cust_1" };
  elements.metodoSelect = { value: "Puntos Mágicos" };
  vm.runInContext("saveDB = async () => false;", app);
  await app.confirmarVenta();

  assert.equal(redeemedCalls.length, 2);
  assert.equal(reversedCalls.length, 2);
  assert.deepEqual(reversedCalls.map(r => r.redemptionId), ["lred_1", "lred_2"]);
  assert.equal(state.sales.length, 0);
  assert.equal(state.products[0].stockActual, 5);
  assert.equal(getCart().length, 2);
});

test("limpiar cliente y cambio de pestaña evitan que quede un cliente previo seleccionado en Canjear puntos", async () => {
  const state = fixture();
  state.customers = [
    { id: "cust_y", nombre: "Cliente Y", documento: "2020" },
    { id: "cust_x", nombre: "Cliente X", documento: "3030" }
  ];
  state.products[0].stockActual = 5;
  const rewards = [{ id: "lrew_1", productId: "product_1", productName: "Shampoo", pointsCost: 40, stock: 5, active: true }];
  const { app, elements, timers, getCart } = loyaltyFrontend(state, { balance: 100, rewards });

  // Sin cliente seleccionado, el botón Limpiar cliente existe y está deshabilitado.
  app.setPosTab("canje_puntos");
  const initialMarkup = app.renderPOS(state);
  assert.match(initialMarkup, /id="pmPosClearCustomer"[^>]*disabled/);

  // Se consulta Cliente Y sin agregar premios y se vuelve a Productos: al volver a Canjear puntos no debe quedar Y seleccionado.
  app.PuntosMagicos.selectPosCustomer("cust_y");
  assert.match(app.renderPOS(state), /value="cust_y" selected/);
  app.setPosTab("productos");
  app.setPosTab("canje_puntos");
  assert.doesNotMatch(app.renderPOS(state), /value="cust_y" selected/);

  // Se agrega un producto normal + un premio de Cliente Y, y luego se pulsa Limpiar cliente:
  // se retira el premio de Y, se conserva el producto normal y Procesar venta queda libre (no bloqueado a Y).
  app.PuntosMagicos.selectPosCustomer("cust_y");
  app.renderPOS(state);
  while (timers.length) await timers.shift()();
  app.PuntosMagicos.addRewardToCart("lrew_1");
  app.setPosTab("productos");
  app.addToCart("product_1", "Shampoo", 20000);
  assert.equal(getCart().length, 2);

  app.setPosTab("canje_puntos");
  assert.match(app.renderPOS(state), /value="cust_y" selected/);
  app.PuntosMagicos.clearPosCustomer();
  assert.equal(getCart().length, 1);
  assert.equal(getCart()[0].tipo, undefined);
  assert.doesNotMatch(app.renderPOS(state), /value="cust_y" selected/);

  app.procesarVenta();
  assert.doesNotMatch(elements.modalContent.markup, /id="clienteSelect" disabled/);
  assert.doesNotMatch(elements.modalContent.markup, /value="cust_y" selected/);
});