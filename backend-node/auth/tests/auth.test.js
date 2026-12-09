// Integración contra MySQL real, SIEMPRE en una base temporal (nunca mujermagicabd).
process.env.DB_NAME = "mujermagicabd_auth_test";
require("dotenv").config();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const express = require("express");
const mysql = require("mysql2/promise");

const TEST_DB = process.env.DB_NAME;
assert.ok(TEST_DB.endsWith("_test"), "La prueba solo puede ejecutarse sobre una base *_test");

const pool = require("../../db");
const { mountAuth } = require("../index");
const { hashPassword, verifyPassword } = require("../crypto");

let now = new Date("2026-06-01T12:00:00.000Z");
let server;
let baseUrl;

async function adminConn(callback) {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || "localhost",
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD || ""
  });
  try { return await callback(conn); } finally { await conn.end(); }
}

async function api(method, route, body, token = "") {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return {
    status: response.status,
    headers: response.headers,
    body: await response.json().catch(() => ({}))
  };
}

test.before(async () => {
  await adminConn(async conn => {
    await conn.query(`DROP DATABASE IF EXISTS \`${TEST_DB}\``);
    await conn.query(`CREATE DATABASE \`${TEST_DB}\``);
  });

  const app = express();
  app.use(express.json());
  const auth = mountAuth(app, { pool, clock: () => new Date(now.getTime()) });
  await auth.migrate();

  app.get("/api/protected", auth.requireAuth, (req, res) => res.json({ ok: true, user: req.auth.user }));
  app.get("/api/admin-only", auth.requireAuth, auth.requireAdmin, (req, res) => res.json({ ok: true }));

  await new Promise(resolve => { server = app.listen(0, resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await pool.end();
  await adminConn(conn => conn.query(`DROP DATABASE IF EXISTS \`${TEST_DB}\``));
});

test.beforeEach(async () => {
  now = new Date("2026-06-01T12:00:00.000Z");
  await pool.query("DELETE FROM auth_sessions");
  await pool.query("DELETE FROM auth_users");
});

test("hashPassword usa scrypt con salt único y verifica correctamente", async () => {
  const h1 = await hashPassword("ClaveSegura123");
  const h2 = await hashPassword("ClaveSegura123");
  assert.match(h1, /^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/);
  assert.notEqual(h1, h2);
  assert.equal(await verifyPassword("ClaveSegura123", h1), true);
  assert.equal(await verifyPassword("OtraClave", h1), false);
});

test("setup inicial crea el primer administrador una sola vez y protege rutas sin token", async () => {
  const status1 = await api("GET", "/api/auth/setup-status");
  assert.equal(status1.status, 200);
  assert.equal(status1.body.needsSetup, true);
  assert.equal(status1.body.ttlMinutes, 120);

  const unauth = await api("GET", "/api/protected");
  assert.equal(unauth.status, 401);

  const setup = await api("POST", "/api/auth/setup", {
    displayName: "Andrea Gómez",
    username: "Admin",
    password: "Password123"
  });
  assert.equal(setup.status, 201);
  assert.equal(setup.body.user.username, "admin");
  assert.equal(setup.body.user.role, "admin");
  assert.equal(setup.body.ttlMinutes, 120);
  assert.ok(setup.body.token);

  const status2 = await api("GET", "/api/auth/setup-status");
  assert.equal(status2.body.needsSetup, false);

  const secondSetup = await api("POST", "/api/auth/setup", {
    displayName: "Intruso",
    username: "intruso",
    password: "Password123"
  });
  assert.equal(secondSetup.status, 409);
  assert.equal(secondSetup.body.code, "ALREADY_INITIALIZED");

  const okProtected = await api("GET", "/api/protected", undefined, setup.body.token);
  assert.equal(okProtected.status, 200);
  assert.equal(okProtected.body.user.username, "admin");
});

test("la sesión expira estrictamente a las 2 horas de inactividad y /me no la extiende", async () => {
  const setup = await api("POST", "/api/auth/setup", {
    displayName: "Andrea",
    username: "andrea",
    password: "Password123"
  });
  const token = setup.body.token;

  // Al minuto 119 sigue activa; /me no debe extender la fecha de vencimiento.
  now = new Date(now.getTime() + 119 * 60 * 1000);
  const me119 = await api("GET", "/api/auth/me", undefined, token);
  assert.equal(me119.status, 200);
  assert.equal(me119.body.expiresAt, setup.body.expiresAt);

  // A las 2 horas + 1 segundo sin actividad operativa, expira.
  now = new Date(now.getTime() + 61 * 1000);
  const expired = await api("GET", "/api/protected", undefined, token);
  assert.equal(expired.status, 401);
  assert.equal(expired.body.code, "SESSION_EXPIRED");

  // Un nuevo login con actividad al minuto 60 extiende 2 horas más (hasta minuto 180).
  const login = await api("POST", "/api/auth/login", { username: "andrea", password: "Password123" });
  assert.equal(login.status, 200);
  const token2 = login.body.token;

  now = new Date(now.getTime() + 60 * 60 * 1000);
  const active = await api("GET", "/api/protected", undefined, token2);
  assert.equal(active.status, 200);
  assert.ok(active.headers.get("x-session-expires-at"));

  now = new Date(now.getTime() + 115 * 60 * 1000);
  const stillActive = await api("GET", "/api/auth/me", undefined, token2);
  assert.equal(stillActive.status, 200);

  now = new Date(now.getTime() + 6 * 60 * 1000);
  const expiredAfterSlide = await api("GET", "/api/auth/me", undefined, token2);
  assert.equal(expiredAfterSlide.status, 401);
});

test("logout revoca inmediatamente el token y bloquea accesos posteriores", async () => {
  const setup = await api("POST", "/api/auth/setup", {
    displayName: "Andrea",
    username: "andrea",
    password: "Password123"
  });
  const token = setup.body.token;

  const out = await api("POST", "/api/auth/logout", {}, token);
  assert.equal(out.status, 200);

  const after = await api("GET", "/api/protected", undefined, token);
  assert.equal(after.status, 401);
  assert.equal(after.body.code, "SESSION_INVALID");
});

test("gestión de usuarios y roles: cajero queda restringido, último admin está protegido y desactivar cierra sesiones", async () => {
  const setup = await api("POST", "/api/auth/setup", {
    displayName: "Andrea Admin",
    username: "admin",
    password: "Password123"
  });
  const adminToken = setup.body.token;
  const adminId = setup.body.user.id;

  // No se puede desactivar a sí mismo ni degradar al último administrador.
  const selfDeactivate = await api("PATCH", `/api/auth/users/${adminId}`, { active: false }, adminToken);
  assert.equal(selfDeactivate.status, 400);
  assert.equal(selfDeactivate.body.code, "CANNOT_DEACTIVATE_SELF");

  const demoteLast = await api("PATCH", `/api/auth/users/${adminId}`, { role: "cajero" }, adminToken);
  assert.equal(demoteLast.status, 400);
  assert.equal(demoteLast.body.code, "LAST_ADMIN_REQUIRED");

  // Crear usuario Cajero.
  const created = await api("POST", "/api/auth/users", {
    displayName: "Laura Caja",
    username: "laura",
    password: "CajaPassword1",
    role: "cajero"
  }, adminToken);
  assert.equal(created.status, 201);
  const cajeroId = created.body.user.id;

  // Login de Cajero: accede a rutas operativas pero no a rutas de administrador.
  const cajeroLogin = await api("POST", "/api/auth/login", { username: "laura", password: "CajaPassword1" });
  assert.equal(cajeroLogin.status, 200);
  const cajeroToken = cajeroLogin.body.token;

  assert.equal((await api("GET", "/api/protected", undefined, cajeroToken)).status, 200);
  assert.equal((await api("GET", "/api/admin-only", undefined, cajeroToken)).status, 403);
  assert.equal((await api("GET", "/api/auth/users", undefined, cajeroToken)).status, 403);

  // Desactivar al Cajero cierra su sesión inmediatamente y bloquea nuevos logins.
  const deactivated = await api("PATCH", `/api/auth/users/${cajeroId}`, { active: false }, adminToken);
  assert.equal(deactivated.status, 200);
  assert.equal(deactivated.body.user.active, false);

  assert.equal((await api("GET", "/api/protected", undefined, cajeroToken)).status, 401);
  assert.equal((await api("POST", "/api/auth/login", { username: "laura", password: "CajaPassword1" })).status, 401);

  // Reactivar y restablecer contraseña.
  await api("PATCH", `/api/auth/users/${cajeroId}`, { active: true }, adminToken);
  const reset = await api("POST", `/api/auth/users/${cajeroId}/reset-password`, { newPassword: "NuevaClave99" }, adminToken);
  assert.equal(reset.status, 200);
  assert.equal((await api("POST", "/api/auth/login", { username: "laura", password: "CajaPassword1" })).status, 401);
  assert.equal((await api("POST", "/api/auth/login", { username: "laura", password: "NuevaClave99" })).status, 200);
});

test("múltiples intentos fallidos activan bloqueo temporal y cambio de contraseña cierra otras sesiones", async () => {
  const setup = await api("POST", "/api/auth/setup", {
    displayName: "Andrea",
    username: "andrea",
    password: "Password123"
  });
  const tokenA = setup.body.token;
  const loginB = await api("POST", "/api/auth/login", { username: "andrea", password: "Password123" });
  const tokenB = loginB.body.token;

  // Cambio de contraseña desde sesión A revoca sesión B.
  const changed = await api("POST", "/api/auth/change-password", {
    currentPassword: "Password123",
    newPassword: "Password456"
  }, tokenA);
  assert.equal(changed.status, 200);
  assert.equal((await api("GET", "/api/protected", undefined, tokenA)).status, 200);
  assert.equal((await api("GET", "/api/protected", undefined, tokenB)).status, 401);

  // 5 intentos fallidos bloquean temporalmente el 6to intento.
  for (let i = 0; i < 5; i++) {
    const fail = await api("POST", "/api/auth/login", { username: "andrea", password: "incorrecta" });
    assert.equal(fail.status, 401);
  }
  const locked = await api("POST", "/api/auth/login", { username: "andrea", password: "Password456" });
  assert.equal(locked.status, 429);
  assert.equal(locked.body.code, "TOO_MANY_ATTEMPTS");

  // Tras 5 minutos el bloqueo se levanta.
  now = new Date(now.getTime() + 6 * 60 * 1000);
  const unlocked = await api("POST", "/api/auth/login", { username: "andrea", password: "Password456" });
  assert.equal(unlocked.status, 200);
});

test("auth.js redirige a login.html sin sesión y adjunta Bearer token en llamadas a la API", async () => {
  const authScript = fs.readFileSync(path.join(__dirname, "..", "..", "..", "Fuentes", "auth.js"), "utf8");

  // 1) Sin token: oculta documento y redirige a login.html
  const redirects1 = [];
  const store1 = new Map();
  const ctx1 = vm.createContext({
    Headers,
    CustomEvent: class { constructor(type, detail) { this.type = type; this.detail = detail; } },
    sessionStorage: {
      getItem: k => store1.get(k) ?? null,
      setItem: (k, v) => store1.set(k, String(v)),
      removeItem: k => store1.delete(k)
    },
    document: {
      currentScript: { dataset: { authPage: "app" } },
      documentElement: { style: {} },
      readyState: "complete",
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null
    },
    location: { pathname: "/sistema-completo.html", replace: url => redirects1.push(url) },
    fetch: async () => ({ ok: false, status: 401, headers: new Headers(), json: async () => ({}) }),
    setInterval: () => 1,
    clearInterval: () => {},
    dispatchEvent: () => {}
  });
  ctx1.window = ctx1;
  vm.runInContext(authScript, ctx1);
  assert.equal(ctx1.document.documentElement.style.visibility, "hidden");
  assert.deepEqual(redirects1, ["login.html"]);

  // 2) Con token: intercepta fetch y envía Authorization Bearer + maneja 401
  const redirects2 = [];
  const seenCalls = [];
  const store2 = new Map([
    ["mm_auth_token", "a".repeat(64)],
    ["mm_auth_user", JSON.stringify({ id: "u1", username: "andrea", displayName: "Andrea", role: "admin" })],
    ["mm_auth_expires_at", new Date(Date.now() + 30 * 60 * 1000).toISOString()]
  ]);
  const ctx2 = vm.createContext({
    Headers,
    CustomEvent: class { constructor(type, detail) { this.type = type; this.detail = detail; } },
    sessionStorage: {
      getItem: k => store2.get(k) ?? null,
      setItem: (k, v) => store2.set(k, String(v)),
      removeItem: k => store2.delete(k)
    },
    document: {
      currentScript: { dataset: { authPage: "app" } },
      documentElement: { style: {} },
      body: {},
      readyState: "complete",
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null
    },
    location: { pathname: "/sistema-completo.html", replace: url => redirects2.push(url) },
    fetch: async (url, init = {}) => {
      seenCalls.push({ url, auth: new Headers(init.headers).get("Authorization"), actor: new Headers(init.headers).get("X-Loyalty-Actor") });
      if (url.endsWith("/auth/me")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ user: { id: "u1", username: "andrea", displayName: "Andrea", role: "admin" }, expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString() })
        };
      }
      if (url.endsWith("/state")) {
        return { ok: true, status: 200, headers: new Headers(), json: async () => ({ ok: true }) };
      }
      return { ok: false, status: 401, headers: new Headers(), json: async () => ({ error: "Expired" }) };
    },
    setInterval: () => 1,
    clearInterval: () => {},
    dispatchEvent: () => {}
  });
  ctx2.window = ctx2;
  vm.runInContext(authScript, ctx2);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(ctx2.document.documentElement.style.visibility, "");

  await ctx2.fetch("http://localhost:4000/api/state");
  const stateCall = seenCalls.find(c => c.url.endsWith("/state"));
  assert.equal(stateCall.auth, `Bearer ${"a".repeat(64)}`);
  assert.equal(stateCall.actor, "andrea");

  await ctx2.fetch("http://localhost:4000/api/expired-check");
  assert.deepEqual(redirects2, ["login.html?reason=expired"]);
});
