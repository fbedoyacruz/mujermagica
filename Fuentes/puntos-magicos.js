// Puntos Mágicos: cliente del módulo de fidelización (backend-node/loyalty, /api/loyalty).
// Se carga antes del script principal; usa sus globales (db, API_BASE, escapeHtml, ...) solo en tiempo de ejecución.
window.PuntosMagicos = (() => {
  const base = () => `${API_BASE}/loyalty`;
  // Textos PROVISIONALES de la factura: pendientes de definición por el negocio.
  const TEXTS = {
    available: "Puntos Mágicos disponibles",
    earned: "Puntos ganados en esta compra",
    redeemed: "Premio canjeado",
    reminder: (points, date) => `Tienes disponibles ${points} puntos, recuerda redimirlos por productos en Andre CG Mujer Mágica.${date ? ` Los próximos vencen el ${date}.` : ""}`
  };
  let rewardsCache = [];
  let rewardsLoaded = false;
  let selectedPosCustomerId = "";
  const balanceCache = new Map();

  async function request(method, path, body) {
    const response = await fetch(`${base()}${path}`, {
      method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body)
    });
    let data = null;
    try { data = await response.json(); } catch (_) { /* respuesta sin cuerpo */ }
    if (!response.ok) {
      const error = new Error(data?.message || `Error ${response.status}`);
      error.status = response.status;
      error.code = data?.code;
      throw error;
    }
    return data;
  }

  async function getBalance(customerId, force = false) {
    if (!force && balanceCache.has(customerId)) return balanceCache.get(customerId);
    try {
      const data = await request("GET", `/accounts/${encodeURIComponent(customerId)}/balance`);
      balanceCache.set(customerId, data);
      return data;
    } catch (error) {
      if (error.status === 404) {
        const empty = { availablePoints: 0, nextExpiration: null };
        balanceCache.set(customerId, empty);
        return empty;
      }
      throw error;
    }
  }

  function invalidateBalance(customerId) {
    if (customerId) balanceCache.delete(customerId);
    else balanceCache.clear();
  }

  async function loadRewards(activeOnly = false) {
    rewardsCache = (await request("GET", `/rewards${activeOnly ? "?active=true" : ""}`)).items;
    rewardsLoaded = true;
    return rewardsCache;
  }

  // ---------- Pestaña "Productos redimibles" ----------
  function renderRedimibles(st) {
    setTimeout(refreshRewardsTable, 0);
    const options = st.products.filter(p => p.activo !== false && p.activo !== 0)
      .map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.nombre)} (stock ${p.stockActual})</option>`).join("");
    return `<div class="space-y-4">
      <div class="rounded-lg border bg-white p-4">
        <h3 class="font-bold">Parametrizar premio</h3>
        <p class="mb-3 text-xs text-slate-600">Elige un producto del inventario y define cuántos Puntos Mágicos cuesta. Los puntos solo se ganan por compras; no se pueden agregar manualmente.</p>
        <div class="grid grid-cols-1 gap-3 md:grid-cols-[2fr_1fr_auto]">
          <select id="pmRewardProduct" class="rounded-lg border px-3 py-2 text-sm"><option value="">Selecciona un producto</option>${options}</select>
          <input id="pmRewardCost" type="number" min="1" step="1" placeholder="Costo en puntos" class="rounded-lg border px-3 py-2 text-sm" />
          <button type="button" onclick="PuntosMagicos.saveRewardFromForm()" class="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white">Guardar</button>
        </div>
      </div>
      <div class="overflow-x-auto rounded-lg border bg-white">
        <table class="w-full text-sm"><thead class="bg-slate-900 text-white"><tr><th class="px-3 py-2 text-left">Producto</th><th class="px-3 py-2 text-right">Costo (puntos)</th><th class="px-3 py-2 text-right">Stock</th><th class="px-3 py-2 text-center">Estado</th><th class="px-3 py-2 text-center">Acciones</th></tr></thead>
        <tbody id="pmRewardsBody"><tr><td colspan="5" class="px-3 py-4 text-center text-slate-500">Cargando…</td></tr></tbody></table>
      </div>
    </div>`;
  }

  async function refreshRewardsTable() {
    const body = document.getElementById("pmRewardsBody");
    if (!body) return;
    try {
      const rewards = await loadRewards();
      body.innerHTML = rewards.length ? rewards.map(r => `<tr class="border-b">
        <td class="px-3 py-2 font-semibold">${escapeHtml(r.productName)}</td>
        <td class="px-3 py-2 text-right">${r.pointsCost}</td>
        <td class="px-3 py-2 text-right">${r.stock}</td>
        <td class="px-3 py-2 text-center">${r.active ? "Activo" : "Inactivo"}</td>
        <td class="px-3 py-2 text-center"><button type="button" class="rounded border px-2 py-1 text-xs" onclick="PuntosMagicos.editReward('${escapeHtml(r.productId)}', ${r.pointsCost})">Editar costo</button>
        <button type="button" class="rounded border px-2 py-1 text-xs" onclick="PuntosMagicos.toggleReward('${escapeHtml(r.productId)}', ${r.pointsCost}, ${!r.active})">${r.active ? "Desactivar" : "Activar"}</button></td></tr>`).join("")
        : `<tr><td colspan="5" class="px-3 py-4 text-center text-slate-500">Aún no hay premios parametrizados.</td></tr>`;
    } catch (error) {
      body.innerHTML = `<tr><td colspan="5" class="px-3 py-4 text-center text-red-700">No se pudo cargar: ${escapeHtml(error.message)}</td></tr>`;
    }
  }

  async function saveReward(productId, pointsCost, active) {
    try {
      await request("PUT", "/rewards", { productId, pointsCost, active });
      rewardsLoaded = false;
      showToast("Premio guardado", "success");
      await refreshRewardsTable();
    } catch (error) {
      showToast(error.message, "warning");
    }
  }

  function saveRewardFromForm() {
    const productId = document.getElementById("pmRewardProduct").value;
    const pointsCost = Number(document.getElementById("pmRewardCost").value);
    if (!productId || !Number.isInteger(pointsCost) || pointsCost < 1) return showToast("Selecciona un producto y un costo entero mayor que cero", "warning");
    return saveReward(productId, pointsCost, true);
  }
  function editReward(productId, current) {
    const value = Number(window.prompt("Nuevo costo en puntos", current));
    if (Number.isInteger(value) && value > 0) saveReward(productId, value, true);
  }
  const toggleReward = (productId, pointsCost, active) => saveReward(productId, pointsCost, active);

  // ---------- Pestaña "Canjear puntos" en el POS ----------
  function getCartLockedCustomerId() {
    return appState.cart.find(item => item.tipo === "premio_puntos" || item.tipo === "cartera_antigua")?.customerId || "";
  }

  function getCartPointsTotal(customerId) {
    return appState.cart
      .filter(item => item.tipo === "premio_puntos" && (!customerId || item.customerId === customerId))
      .reduce((sum, item) => sum + Number(item.pointsCost || 0) * (Number(item.cantidad) || 1), 0);
  }

  function getProductInCart(productId) {
    return appState.cart
      .filter(item => item.tipo !== "servicio" && item.tipo !== "cartera_antigua" && item.productId === productId)
      .reduce((sum, item) => sum + (Number(item.cantidad) || 0), 0);
  }

  function renderPosBalanceHtml(customerId, balance, lockedCustomerId) {
    if (!customerId) {
      return `<div class="rounded-lg border border-dashed border-slate-300 bg-slate-50 p-3 text-sm text-slate-600">Selecciona un cliente registrado para consultar su saldo de Puntos Mágicos y los premios disponibles.</div>`;
    }
    const available = Number(balance?.availablePoints || 0);
    const inCart = getCartPointsTotal(customerId);
    const remaining = Math.max(0, available - inCart);
    const nextExp = balance?.nextExpiration ? ` · Próximos vencen el ${formatDate(balance.nextExpiration.date)}` : "";
    const conflictCustomer = lockedCustomerId && lockedCustomerId !== customerId
      ? db.customers.find(c => c.id === lockedCustomerId)
      : null;
    return `
      <div class="rounded-lg border border-amber-200 bg-amber-50 p-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p class="text-xs font-semibold uppercase tracking-wide text-amber-800">Puntos Mágicos del cliente</p>
            <p class="text-lg font-bold text-slate-900">${available.toLocaleString("es-CO")} puntos disponibles</p>
            ${nextExp ? `<p class="text-xs text-amber-900">${escapeHtml(nextExp.slice(3))}</p>` : ""}
          </div>
          ${inCart > 0 ? `<div class="rounded-lg bg-white px-3 py-2 text-right text-xs border border-amber-200">
            <p class="text-slate-600">En carrito: <strong class="text-amber-800">-${inCart.toLocaleString("es-CO")} pts</strong></p>
            <p class="text-slate-800">Restante: <strong>${remaining.toLocaleString("es-CO")} pts</strong></p>
          </div>` : ""}
        </div>
        ${conflictCustomer ? `<p class="mt-2 rounded bg-red-50 px-2 py-1 text-xs font-semibold text-red-700">El carrito ya tiene conceptos asignados a ${escapeHtml(conflictCustomer.nombre)}. Retíralos o selecciona ese mismo cliente para canjear.</p>` : ""}
      </div>`;
  }

  function renderPosRewardsGridHtml(rewards, customerId, balance, search = "", lockedCustomerId = "") {
    const activeRewards = (rewards || []).filter(r => r.active !== false);
    if (!activeRewards.length) {
      return `<div class="rounded-lg border border-dashed p-4 text-center text-sm text-slate-500">Aún no hay premios activos parametrizados. Configúralos en <strong>Productos redimibles</strong>.</div>`;
    }
    const criteria = (search || "").trim().toLowerCase();
    const filtered = activeRewards.filter(r => {
      const product = db.products.find(p => p.id === r.productId);
      const name = (product?.nombre || r.productName || "").toLowerCase();
      const brand = (product?.marca || "").toLowerCase();
      return !criteria || name.includes(criteria) || brand.includes(criteria);
    });
    if (!filtered.length) {
      return `<div class="rounded-lg border border-dashed p-4 text-center text-sm text-slate-500">No hay premios disponibles con ese criterio de búsqueda.</div>`;
    }
    const availablePoints = Number(balance?.availablePoints || 0);
    const remainingPoints = customerId ? Math.max(0, availablePoints - getCartPointsTotal(customerId)) : 0;
    const hasCustomerConflict = Boolean(lockedCustomerId && customerId && lockedCustomerId !== customerId);

    return `<div class="grid grid-cols-2 md:grid-cols-3 gap-3">${filtered.map(r => {
      const product = db.products.find(p => p.id === r.productId);
      const rawStock = Number(product ? product.stockActual : r.stock) || 0;
      const availableStock = Math.max(0, rawStock - getProductInCart(r.productId));
      const productActive = product ? product.activo !== false && product.activo !== 0 : true;
      const missingPoints = Math.max(0, Number(r.pointsCost) - remainingPoints);
      const canAdd = Boolean(customerId) && !hasCustomerConflict && productActive && availableStock >= 1 && remainingPoints >= Number(r.pointsCost);
      const buttonLabel = !customerId ? "Selecciona un cliente"
        : hasCustomerConflict ? "Otro cliente en carrito"
        : !productActive || availableStock < 1 ? "Sin stock disponible"
        : missingPoints > 0 ? `Faltan ${missingPoints.toLocaleString("es-CO")} pts`
        : "Agregar premio al carrito";
      const stockClass = availableStock > 5 ? "bg-emerald-100 text-emerald-700" : availableStock > 0 ? "bg-amber-100 text-amber-700" : "bg-red-100 text-red-700";
      return `<div class="product-card border rounded-lg p-3 flex flex-col h-full ${canAdd ? "border-amber-200" : "opacity-80"}">
        ${product?.imagen ? `<img src="${product.imagen}" alt="${escapeHtml(r.productName)}" class="w-full h-28 object-cover rounded-lg mb-2" />` : `<div class="w-full h-28 rounded-lg mb-2 bg-amber-50 flex items-center justify-center text-3xl">🎁</div>`}
        <h4 class="font-semibold text-sm">${escapeHtml(product?.nombre || r.productName)}</h4>
        ${product?.marca ? `<p class="text-xs text-slate-500">${escapeHtml(product.marca)}</p>` : ""}
        <div class="mt-2 flex flex-wrap items-center justify-center gap-1">
          <span class="rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-bold text-amber-900">🎁 ${Number(r.pointsCost).toLocaleString("es-CO")} pts</span>
          <span class="stock-badge ${stockClass} text-xs">Stock: ${availableStock}</span>
        </div>
        ${product ? `<p class="mt-1 text-xs text-slate-400 line-through">Valor normal: ${formatCurrency(product.precioVentaDetal)}</p>` : ""}
        <div class="mt-auto pt-3">
          <button type="button" onclick="PuntosMagicos.addRewardToCart('${escapeHtml(r.id)}')" ${canAdd ? "" : "disabled"} class="w-full rounded px-2 py-2 text-sm font-semibold ${canAdd ? "bg-amber-600 text-white hover:bg-amber-700" : "bg-slate-200 text-slate-500 cursor-not-allowed"}">${escapeHtml(buttonLabel)}</button>
        </div>
      </div>`;
    }).join("")}</div>`;
  }

  function renderPosTab(st, search = "") {
    const lockedCustomerId = getCartLockedCustomerId();
    const rewardCustomerId = appState.cart.find(item => item.tipo === "premio_puntos")?.customerId || "";
    if (rewardCustomerId && !selectedPosCustomerId) selectedPosCustomerId = rewardCustomerId;
    if (selectedPosCustomerId && !st.customers.some(c => c.id === selectedPosCustomerId)) selectedPosCustomerId = "";
    const customerId = selectedPosCustomerId;
    const hasRewardsInCart = Boolean(rewardCustomerId);
    const cachedBalance = customerId && balanceCache.has(customerId) ? balanceCache.get(customerId) : null;
    setTimeout(() => refreshPosTab(search), 0);
    return `
      <div class="space-y-4">
        <div class="flex flex-wrap justify-between items-center gap-3">
          <div>
            <h3 class="text-lg font-bold">🎁 Canjear Puntos Mágicos</h3>
            <p class="text-sm text-slate-500">Elige un cliente y agrega sus premios al carrito. Puedes canjearlos solos o junto con otros productos.</p>
          </div>
          <button type="button" onclick="cambiarRuta('redimibles')" class="text-sm font-semibold text-teal-700">Administrar premios</button>
        </div>
        <div>
          <label for="pmPosCustomer" class="block text-sm font-semibold mb-1">Cliente</label>
          <div class="flex gap-2">
            <select id="pmPosCustomer" onchange="PuntosMagicos.selectPosCustomer(this.value)" class="min-w-0 flex-1 rounded-lg border px-3 py-2 text-sm bg-white">
              <option value="">Selecciona un cliente registrado</option>
              ${st.customers.map(c => `<option value="${escapeHtml(c.id)}" ${c.id === customerId ? "selected" : ""}>${escapeHtml(c.nombre)}${c.documento ? ` - ${escapeHtml(c.documento)}` : ""}</option>`).join("")}
            </select>
            <button type="button" id="pmPosClearCustomer" onclick="PuntosMagicos.clearPosCustomer()" ${customerId || hasRewardsInCart ? "" : "disabled"} class="shrink-0 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40" title="Limpiar cliente seleccionado y retirar premios pendientes del carrito">Limpiar cliente</button>
          </div>
        </div>
        <div id="pmPosBalanceBox">${customerId && !cachedBalance ? `<div class="rounded-lg border bg-amber-50 p-3 text-sm text-slate-600">Consultando saldo de puntos…</div>` : renderPosBalanceHtml(customerId, cachedBalance, lockedCustomerId)}</div>
        <div id="pmPosRewardsGrid">${rewardsLoaded ? renderPosRewardsGridHtml(rewardsCache, customerId, cachedBalance, search, lockedCustomerId) : `<div class="rounded-lg border bg-slate-50 p-4 text-center text-sm text-slate-500">Cargando premios disponibles…</div>`}</div>
      </div>`;
  }

  async function refreshPosTab(search = "") {
    const balanceBox = document.getElementById("pmPosBalanceBox");
    const grid = document.getElementById("pmPosRewardsGrid");
    if (!balanceBox || !grid) return;
    const customerId = selectedPosCustomerId;
    const lockedCustomerId = getCartLockedCustomerId();
    try {
      const [rewards, balance] = await Promise.all([
        loadRewards(true),
        customerId ? getBalance(customerId, true) : Promise.resolve(null)
      ]);
      if (selectedPosCustomerId !== customerId || !document.getElementById("pmPosRewardsGrid")) return;
      balanceBox.innerHTML = renderPosBalanceHtml(customerId, balance, lockedCustomerId);
      grid.innerHTML = renderPosRewardsGridHtml(rewards, customerId, balance, search, lockedCustomerId);
    } catch (error) {
      if (!document.getElementById("pmPosRewardsGrid")) return;
      balanceBox.innerHTML = `<div class="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">No se pudo consultar Puntos Mágicos: ${escapeHtml(error.message)}</div>`;
      grid.innerHTML = "";
    }
  }

  function selectPosCustomer(customerId) {
    selectedPosCustomerId = customerId || "";
    renderView();
  }

  function clearPosCustomer(options = {}) {
    const hadRewards = appState.cart.some(item => item.tipo === "premio_puntos");
    const hadCustomer = Boolean(selectedPosCustomerId);
    selectedPosCustomerId = "";
    if (hadRewards) {
      appState.cart = appState.cart.filter(item => item.tipo !== "premio_puntos");
      updateCartBadge();
    }
    invalidateBalance();
    if (!options.silent) {
      if (hadRewards) showToast("Cliente limpiado y premios retirados del carrito", "success");
      else if (hadCustomer) showToast("Cliente limpiado", "success");
      renderView();
    }
  }

  function resetPosCustomerIfIdle() {
    if (!appState.cart.some(item => item.tipo === "premio_puntos")) {
      selectedPosCustomerId = "";
    }
  }

  function addRewardToCart(rewardId) {
    const customer = db.customers.find(c => c.id === selectedPosCustomerId);
    if (!customer) return showToast("Selecciona un cliente registrado para canjear premios.", "warning");
    const lockedCustomerId = getCartLockedCustomerId();
    if (lockedCustomerId && lockedCustomerId !== customer.id) {
      return showToast("El carrito ya tiene conceptos asignados a otro cliente. Retíralos o usa el mismo cliente.", "warning");
    }
    const reward = rewardsCache.find(r => r.id === rewardId && r.active !== false);
    const product = reward && db.products.find(p => p.id === reward.productId);
    if (!reward || !product || product.activo === false || product.activo === 0) {
      return showToast("Este premio no está disponible actualmente.", "warning");
    }
    const balance = balanceCache.get(customer.id);
    const remainingPoints = Number(balance?.availablePoints || 0) - getCartPointsTotal(customer.id);
    if (remainingPoints < Number(reward.pointsCost)) {
      return showToast("El cliente no tiene puntos suficientes para agregar este premio.", "warning");
    }
    if (!ensureProductStock(product.id, 1)) return;
    appState.cart.push({
      tipo: "premio_puntos",
      rewardId: reward.id,
      customerId: customer.id,
      customerName: customer.nombre,
      pointsCost: Number(reward.pointsCost),
      productId: product.id,
      nombre: product.nombre,
      precio: Number(product.precioVentaDetal) || 0,
      cantidad: 1,
      descuentoTipo: "porcentaje",
      descuentoValor: 100
    });
    showToast(`Premio ${product.nombre} agregado al carrito (-${reward.pointsCost} pts)`, "success");
    updateCartBadge();
    renderView();
  }

  async function redeemItems(customerId, rewardItems, saleId) {
    const createdIds = [];
    for (let index = 0; index < rewardItems.length; index++) {
      const item = rewardItems[index];
      try {
        const res = await request("POST", "/redemptions", {
          customerId,
          rewardId: item.rewardId,
          saleId,
          idempotencyKey: `${saleId}:reward:${index}`
        });
        if (res?.redemption?.id) createdIds.push(res.redemption.id);
      } catch (error) {
        if (createdIds.length) await undoRedemptions(createdIds, "Canje parcial cancelado por error en otro premio");
        showToast(error.code === "INSUFFICIENT_POINTS" ? "Puntos insuficientes para canjear el premio" : `No se pudo canjear: ${error.message}`, "warning");
        invalidateBalance(customerId);
        return { ok: false, redemptionIds: [] };
      }
    }
    invalidateBalance(customerId);
    return { ok: true, redemptionIds: createdIds };
  }

  async function undoRedemptions(redemptionIds, reason = "La venta no se pudo guardar") {
    let failed = false;
    for (const redemptionId of redemptionIds || []) {
      try {
        await request("POST", "/redemptions/reversals", { redemptionId, reason });
      } catch (_) {
        failed = true;
      }
    }
    invalidateBalance();
    if (failed) showToast("Revisa los puntos del cliente: algún canje no pudo revertirse automáticamente", "danger");
  }

  // ---------- Acumulación automática (no bloqueante) ----------
  async function accrue(sourceType, sourceId) {
    try { return await request("POST", "/accruals", { sourceType, sourceId }); }
    catch (_) { return null; }
  }
  const afterSale = async (sale, selectedCustomer, initialPayment) => {
    selectedPosCustomerId = "";
    if (!selectedCustomer) return null;
    const result = sale.metodoPago === "Credito"
      ? (initialPayment ? await accrue("CREDIT_PAYMENT", initialPayment.id) : null)
      : await accrue("SALE", sale.id);
    invalidateBalance(sale.clienteId);
    return result;
  };
  const afterCreditPayment = async payment => {
    const result = await accrue("CREDIT_PAYMENT", payment.id);
    invalidateBalance();
    return result;
  };

  // ---------- Factura ----------
  const invoicePlaceholder = target => `<div id="${target === "receipt" ? "pmReceiptBlock" : "pmInvoiceBlock"}"></div>`;

  async function decorateInvoice(sale) {
    const modalBox = document.getElementById("pmInvoiceBlock");
    const receiptBox = document.getElementById("pmReceiptBlock");
    if (!sale.clienteId || sale.clienteId === DEFAULT_CUSTOMER_ID || (!modalBox && !receiptBox)) return;
    try {
      const [balance, summary] = await Promise.all([getBalance(sale.clienteId, true), request("GET", `/sales/${encodeURIComponent(sale.id)}/summary`)]);
      const date = balance.nextExpiration ? formatDate(balance.nextExpiration.date) : null;
      const reminder = balance.availablePoints > 0 ? TEXTS.reminder(balance.availablePoints, date) : "";
      const redeemedRows = (summary.redemptions || []).map(r => [`${TEXTS.redeemed}: ${r.productName}`, `-${r.pointsCost}`]);
      const rows = [
        [TEXTS.earned, summary.pointsEarned],
        ...redeemedRows,
        [TEXTS.available, balance.availablePoints]
      ];
      if (modalBox) modalBox.innerHTML = `<div class="mt-3 rounded-lg border-2 border-amber-400 bg-amber-50 p-2 text-sm space-y-1">${rows.map(([l, v]) => `<div class="flex justify-between"><span>${escapeHtml(l)}</span><span class="font-semibold">${escapeHtml(v)}</span></div>`).join("")}${reminder ? `<p class="text-xs font-semibold text-amber-800">${escapeHtml(reminder)}</p>` : ""}</div>`;
      if (receiptBox) receiptBox.innerHTML = `<div class="receipt-separator"></div>${rows.map(([l, v]) => `<div class="receipt-detail"><span>${escapeHtml(l)}</span><span class="receipt-amount">${escapeHtml(v)}</span></div>`).join("")}${reminder ? `<p class="receipt-small">${escapeHtml(reminder)}</p>` : ""}`;
    } catch (_) { /* sin módulo de puntos: la factura se muestra igual */ }
  }

  // ---------- Puntos en la tabla de clientes ----------
  const pointsCell = id => `<span data-pm-points="${escapeHtml(id)}" class="text-slate-400">…</span>`;
  let fillTimer = null;
  async function fillPoints() {
    const cells = [...document.querySelectorAll("[data-pm-points]:not([data-pm-filled])")];
    if (!cells.length) return;
    try {
      const { items } = await request("GET", "/balances");
      const byCustomer = new Map(items.map(item => [item.customerId, item.availablePoints]));
      document.querySelectorAll("[data-pm-points]").forEach(cell => {
        const points = byCustomer.get(cell.dataset.pmPoints) || 0;
        cell.textContent = points.toLocaleString("es-CO");
        cell.className = points > 0 ? "font-semibold text-amber-700" : "text-slate-400";
        cell.dataset.pmFilled = "1";
      });
    } catch (_) { cells.forEach(cell => { cell.textContent = "--"; cell.dataset.pmFilled = "1"; }); }
  }
  new MutationObserver(() => { clearTimeout(fillTimer); fillTimer = setTimeout(fillPoints, 50); }).observe(document.documentElement, { childList: true, subtree: true });

  // ---------- Actualizar información del cliente ----------
  const reconcileButton = (id, name) => `<button type="button" aria-label="Actualizar puntos de ${escapeHtml(name)}" title="Actualizar información del cliente (puntos)" onclick="PuntosMagicos.reconcile('${escapeHtml(id)}')" class="inline-flex h-8 w-8 items-center justify-center rounded-md text-sm text-amber-700 hover:bg-amber-50">🔄</button>`;

  async function reconcile(customerId) {
    try {
      const r = await request("POST", `/accounts/${encodeURIComponent(customerId)}/reconcile`);
      invalidateBalance(customerId);
      document.querySelectorAll("[data-pm-filled]").forEach(cell => cell.removeAttribute("data-pm-filled"));
      fillPoints();
      showToast(r.created ? `Se asignaron ${r.pointsAwarded} puntos (${r.created} compras). Saldo: ${r.availablePoints}` : `Sin puntos pendientes desde ${r.since}. Saldo: ${r.availablePoints}`, "success");
    } catch (error) {
      showToast(`No se pudo actualizar: ${error.message}`, "warning");
    }
  }

  return { renderRedimibles, saveRewardFromForm, editReward, toggleReward, renderPosTab, selectPosCustomer, clearPosCustomer, resetPosCustomerIfIdle, addRewardToCart, redeemItems, undoRedemptions, invalidateBalance, afterSale, afterCreditPayment, invoicePlaceholder, decorateInvoice, reconcileButton, reconcile, pointsCell };
})();
