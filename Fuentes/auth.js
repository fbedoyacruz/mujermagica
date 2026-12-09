// Módulo independiente de autenticación, sesión (2 horas) y roles para Mujer Mágica.
// Se carga antes del sistema principal sin mezclar lógica de seguridad en sistema-completo.html.
(function () {
  const API_BASE = "http://localhost:4000/api";
  const STORAGE_KEYS = {
    token: "mm_auth_token",
    user: "mm_auth_user",
    expiresAt: "mm_auth_expires_at"
  };
  const CAJERO_RESTRICTED_ROUTES = new Set(["dashboard", "reportes", "proveedores", "redimibles"]);
  const PUBLIC_AUTH_PATHS = ["/api/auth/setup-status", "/api/auth/setup", "/api/auth/login", "/api/health"];

  const currentScript = document.currentScript;
  const pageMode = currentScript?.dataset?.authPage || detectPageMode();
  const nativeFetch = window.fetch.bind(window);

  let currentUser = null;
  let expiresAtMs = 0;
  let redirectInProgress = false;
  let expiryTimer = null;
  let roleObserver = null;
  let routeWrapped = false;

  function detectPageMode() {
    const file = (window.location.pathname.split("/").pop() || "").toLowerCase();
    if (file === "login.html") return "login";
    if (file === "usuarios.html") return "admin";
    return "app";
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, ch => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[ch]));
  }

  function getStoredToken() {
    try { return sessionStorage.getItem(STORAGE_KEYS.token) || ""; } catch (_) { return ""; }
  }

  function getStoredUser() {
    try {
      const raw = sessionStorage.getItem(STORAGE_KEYS.user);
      return raw ? JSON.parse(raw) : null;
    } catch (_) { return null; }
  }

  function getStoredExpiresAt() {
    try {
      const raw = sessionStorage.getItem(STORAGE_KEYS.expiresAt);
      const ms = raw ? Date.parse(raw) : 0;
      return Number.isFinite(ms) ? ms : 0;
    } catch (_) { return 0; }
  }

  function saveSession({ token, user, expiresAt }) {
    try {
      if (token) sessionStorage.setItem(STORAGE_KEYS.token, token);
      if (user) sessionStorage.setItem(STORAGE_KEYS.user, JSON.stringify(user));
      if (expiresAt) sessionStorage.setItem(STORAGE_KEYS.expiresAt, expiresAt);
    } catch (_) { /* ignore storage errors */ }
    if (user) currentUser = user;
    if (expiresAt) {
      const ms = Date.parse(expiresAt);
      if (Number.isFinite(ms)) expiresAtMs = ms;
    }
    updateSessionCountdown();
  }

  function clearSession() {
    currentUser = null;
    expiresAtMs = 0;
    try {
      sessionStorage.removeItem(STORAGE_KEYS.token);
      sessionStorage.removeItem(STORAGE_KEYS.user);
      sessionStorage.removeItem(STORAGE_KEYS.expiresAt);
    } catch (_) { /* ignore */ }
  }

  function redirectToLogin(reason = "") {
    if (redirectInProgress || pageMode === "login") return;
    redirectInProgress = true;
    clearSession();
    if (expiryTimer) clearInterval(expiryTimer);
    const query = reason ? `?reason=${encodeURIComponent(reason)}` : "";
    window.location.replace(`login.html${query}`);
  }

  function isApiUrl(url) {
    return typeof url === "string" && url.startsWith(API_BASE);
  }

  function isPublicApiUrl(url) {
    return PUBLIC_AUTH_PATHS.some(path => url.startsWith(`http://localhost:4000${path}`));
  }

  // Intercepta llamadas hacia la API para adjuntar el token Bearer y vigilar expiración/401.
  window.fetch = async function patchedFetch(input, init = {}) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    if (!isApiUrl(url) || isPublicApiUrl(url)) {
      return nativeFetch(input, init);
    }
    const token = getStoredToken();
    const headers = new Headers(init.headers || (typeof input !== "string" && input?.headers) || undefined);
    if (token && !headers.has("Authorization")) {
      headers.set("Authorization", `Bearer ${token}`);
    }
    const user = currentUser || getStoredUser();
    if (user?.username && !headers.has("X-Loyalty-Actor")) {
      headers.set("X-Loyalty-Actor", user.username);
    }
    const response = await nativeFetch(input, { ...init, headers });
    const nextExpires = response.headers.get("X-Session-Expires-At");
    if (nextExpires) {
      saveSession({ expiresAt: nextExpires });
    }
    if (response.status === 401 && pageMode !== "login") {
      redirectToLogin("expired");
    }
    return response;
  };

  async function apiRequest(method, path, body) {
    const response = await window.fetch(`${API_BASE}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    let data = null;
    try { data = await response.json(); } catch (_) { /* sin cuerpo */ }
    if (!response.ok) {
      const error = new Error(data?.error || data?.message || `Error ${response.status}`);
      error.status = response.status;
      error.code = data?.code;
      throw error;
    }
    return data;
  }

  async function logout(reason = "logout") {
    const token = getStoredToken();
    if (token) {
      try {
        await nativeFetch(`${API_BASE}/auth/logout`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` }
        });
      } catch (_) { /* cerramos sesión local igualmente */ }
    }
    redirectToLogin(reason);
  }

  function formatRemaining(ms) {
    const totalMins = Math.max(0, Math.ceil(ms / 60000));
    if (totalMins < 60) return `${totalMins} min`;
    const hours = Math.floor(totalMins / 60);
    const mins = totalMins % 60;
    return mins > 0 ? `${hours} h ${mins} min` : `${hours} h`;
  }

  function updateSessionCountdown() {
    const badge = document.getElementById("mmAuthCountdown");
    if (!badge || !expiresAtMs) return;
    const remaining = expiresAtMs - Date.now();
    if (remaining <= 0) {
      badge.textContent = "Sesión expirada";
      return;
    }
    badge.textContent = `Sesión: ${formatRemaining(remaining)}`;
    badge.className = remaining <= 3 * 60 * 1000
      ? "rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-semibold text-amber-900"
      : "rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-semibold text-slate-600";
  }

  function startExpiryWatcher() {
    if (expiryTimer) clearInterval(expiryTimer);
    updateSessionCountdown();
    expiryTimer = setInterval(() => {
      updateSessionCountdown();
      if (expiresAtMs && Date.now() >= expiresAtMs) {
        logout("expired");
      }
    }, 15000);
  }

  function applyRoleRestrictions() {
    if (!currentUser || currentUser.role === "admin") return;

    // Envolver cambiarRuta una sola vez para impedir navegación directa a vistas de administrador.
    if (!routeWrapped && typeof window.cambiarRuta === "function") {
      const originalCambiarRuta = window.cambiarRuta;
      window.cambiarRuta = function guardedCambiarRuta(rutaId) {
        if (CAJERO_RESTRICTED_ROUTES.has(rutaId)) {
          if (typeof window.showToast === "function") {
            window.showToast("Acceso restringido: esta sección es solo para administradores.", "warning");
          }
          return originalCambiarRuta("pos");
        }
        return originalCambiarRuta(rutaId);
      };
      routeWrapped = true;
    }

    // Ocultar enlaces del menú lateral y acciones administrativas para el rol Cajero.
    document.querySelectorAll("[onclick]").forEach(el => {
      const handler = el.getAttribute("onclick") || "";
      for (const route of CAJERO_RESTRICTED_ROUTES) {
        if (handler.includes(`cambiarRuta('${route}')`) || handler.includes(`cambiarRuta("${route}")`)) {
          el.style.display = "none";
          return;
        }
      }
      if (handler.includes("eliminarVenta(")) {
        el.style.display = "none";
      }
    });
  }

  function ensurePasswordModal() {
    let backdrop = document.getElementById("mmAuthPwdModal");
    if (backdrop) return backdrop;
    backdrop = document.createElement("div");
    backdrop.id = "mmAuthPwdModal";
    backdrop.style.cssText = "display:none;position:fixed;inset:0;background:rgba(15,23,42,0.55);z-index:9990;align-items:center;justify-content:center;padding:16px;";
    backdrop.innerHTML = `
      <form id="mmAuthPwdForm" class="w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl space-y-4">
        <div class="flex items-center justify-between border-b pb-3">
          <h3 class="text-lg font-bold text-slate-900">Cambiar mi contraseña</h3>
          <button type="button" id="mmAuthPwdClose" class="text-slate-400 hover:text-slate-700 text-lg font-bold">✕</button>
        </div>
        <div id="mmAuthPwdMsg" class="hidden rounded-lg px-3 py-2 text-xs font-semibold"></div>
        <div>
          <label for="mmCurrentPwd" class="block text-xs font-semibold text-slate-700 mb-1">Contraseña actual</label>
          <input id="mmCurrentPwd" type="password" required autocomplete="current-password" class="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
        </div>
        <div>
          <label for="mmNewPwd" class="block text-xs font-semibold text-slate-700 mb-1">Nueva contraseña (mínimo 6 caracteres)</label>
          <input id="mmNewPwd" type="password" required minlength="6" maxlength="128" autocomplete="new-password" class="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
        </div>
        <div>
          <label for="mmConfirmPwd" class="block text-xs font-semibold text-slate-700 mb-1">Confirmar nueva contraseña</label>
          <input id="mmConfirmPwd" type="password" required minlength="6" maxlength="128" autocomplete="new-password" class="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
        </div>
        <div class="flex gap-2 pt-2">
          <button type="button" id="mmAuthPwdCancel" class="flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50">Cancelar</button>
          <button type="submit" id="mmAuthPwdSubmit" class="flex-1 rounded-lg bg-slate-900 px-3 py-2 text-sm font-semibold text-white hover:bg-slate-800">Guardar contraseña</button>
        </div>
      </form>`;
    document.body.appendChild(backdrop);

    const close = () => {
      backdrop.style.display = "none";
      document.getElementById("mmAuthPwdForm").reset();
      const msg = document.getElementById("mmAuthPwdMsg");
      msg.className = "hidden rounded-lg px-3 py-2 text-xs font-semibold";
      msg.textContent = "";
    };
    backdrop.querySelector("#mmAuthPwdClose").addEventListener("click", close);
    backdrop.querySelector("#mmAuthPwdCancel").addEventListener("click", close);
    backdrop.addEventListener("click", ev => { if (ev.target === backdrop) close(); });

    backdrop.querySelector("#mmAuthPwdForm").addEventListener("submit", async ev => {
      ev.preventDefault();
      const currentPassword = document.getElementById("mmCurrentPwd").value;
      const newPassword = document.getElementById("mmNewPwd").value;
      const confirmPassword = document.getElementById("mmConfirmPwd").value;
      const msg = document.getElementById("mmAuthPwdMsg");
      const btn = document.getElementById("mmAuthPwdSubmit");

      if (newPassword !== confirmPassword) {
        msg.className = "rounded-lg bg-red-50 px-3 py-2 text-xs font-semibold text-red-700";
        msg.textContent = "La confirmación no coincide con la nueva contraseña.";
        return;
      }
      btn.disabled = true;
      btn.textContent = "Guardando…";
      try {
        await apiRequest("POST", "/auth/change-password", { currentPassword, newPassword });
        close();
        if (typeof window.showToast === "function") {
          window.showToast("Contraseña actualizada correctamente", "success");
        } else {
          alert("Contraseña actualizada correctamente.");
        }
      } catch (err) {
        msg.className = "rounded-lg bg-red-50 px-3 py-2 text-xs font-semibold text-red-700";
        msg.textContent = err.message || "No se pudo cambiar la contraseña.";
      } finally {
        btn.disabled = false;
        btn.textContent = "Guardar contraseña";
      }
    });
    return backdrop;
  }

  function openChangePasswordModal() {
    const modal = ensurePasswordModal();
    modal.style.display = "flex";
    const input = document.getElementById("mmCurrentPwd");
    if (input) input.focus();
  }

  function mountAppSessionBar() {
    if (pageMode !== "app" || !currentUser) return;
    const header = document.querySelector("main > header");
    if (!header || document.getElementById("mmAuthBar")) return;

    const isAdmin = currentUser.role === "admin";
    const roleLabel = isAdmin ? "Administrador" : "Cajero";
    const roleClass = isAdmin
      ? "bg-[#161513] text-[#F3D999] border-[#D4A24C]/60"
      : "bg-[#F6EBD2] text-[#6B4A12] border-[#D4A24C]/45";

    const bar = document.createElement("div");
    bar.id = "mmAuthBar";
    bar.className = "mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-[#D4A24C]/30 pb-2.5 text-xs";
    bar.innerHTML = `
      <div class="flex flex-wrap items-center gap-2">
        <span class="font-bold text-[#181613]">👤 ${escapeHtml(currentUser.displayName)}</span>
        <span class="text-slate-500">(@${escapeHtml(currentUser.username)})</span>
        <span class="rounded-full border px-2.5 py-0.5 font-semibold ${roleClass}">${roleLabel}</span>
        <span id="mmAuthCountdown" class="rounded-full bg-[#FAF3E3] px-2.5 py-0.5 font-semibold text-[#7D5817]">Sesión: 2 h</span>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        ${isAdmin ? `<a href="usuarios.html" class="rounded-xl border border-[#D4A24C]/55 bg-[#FAF4E6] px-3 py-1.5 font-semibold text-[#6B4A12] hover:bg-[#F3E5C7]">👥 Usuarios y roles</a>` : ""}
        <button type="button" id="mmAuthOpenPwdBtn" class="rounded-xl border border-[#DFD2B8] bg-white px-3 py-1.5 font-semibold text-slate-700 hover:bg-[#FAF4E8]">🔑 Cambiar clave</button>
        <button type="button" id="mmAuthLogoutBtn" class="btn-obsidian rounded-xl px-3 py-1.5 font-semibold">Cerrar sesión</button>
      </div>`;
    header.insertBefore(bar, header.firstChild);
    bar.querySelector("#mmAuthOpenPwdBtn").addEventListener("click", openChangePasswordModal);
    bar.querySelector("#mmAuthLogoutBtn").addEventListener("click", () => logout("logout"));
    updateSessionCountdown();
  }

  async function bootstrapProtectedPage() {
    const token = getStoredToken();
    const storedExp = getStoredExpiresAt();
    if (!token || (storedExp && Date.now() >= storedExp)) {
      redirectToLogin(token ? "expired" : "");
      return;
    }
    try {
      const response = await nativeFetch(`${API_BASE}/auth/me`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (!response.ok) {
        redirectToLogin("expired");
        return;
      }
      const data = await response.json();
      saveSession({ token, user: data.user, expiresAt: data.expiresAt });

      if (pageMode === "admin" && data.user.role !== "admin") {
        window.location.replace("sistema-completo.html");
        return;
      }

      document.documentElement.style.visibility = "";
      const ready = () => {
        mountAppSessionBar();
        applyRoleRestrictions();
        if (pageMode === "app" && data.user.role !== "admin" && !roleObserver) {
          roleObserver = new MutationObserver(() => applyRoleRestrictions());
          roleObserver.observe(document.body, { childList: true, subtree: true });
        }
        startExpiryWatcher();
        window.dispatchEvent(new CustomEvent("mm:auth-ready", { detail: { user: currentUser, expiresAt: data.expiresAt } }));
      };
      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", ready, { once: true });
      } else {
        ready();
      }
    } catch (_) {
      redirectToLogin("offline");
    }
  }

  // En páginas protegidas, ocultamos de inmediato antes de pintar hasta confirmar la sesión.
  if (pageMode !== "login") {
    document.documentElement.style.visibility = "hidden";
    bootstrapProtectedPage();
  }

  window.AuthSystem = {
    API_BASE,
    getToken: getStoredToken,
    getUser: () => currentUser || getStoredUser(),
    getExpiresAt: () => expiresAtMs || getStoredExpiresAt(),
    saveSession,
    clearSession,
    apiRequest,
    logout,
    openChangePasswordModal,
    isAdmin: () => (currentUser || getStoredUser())?.role === "admin"
  };
})();
