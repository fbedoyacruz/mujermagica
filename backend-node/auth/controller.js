const express = require("express");
const { AuthError } = require("./service");

function extractBearerToken(req) {
  const header = req.get("Authorization") || "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : "";
}

function sendAuthError(res, err) {
  if (err instanceof AuthError) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  console.error("Error en autenticación:", err);
  return res.status(500).json({ error: "No se pudo procesar la operación de autenticación", code: "INTERNAL_ERROR" });
}

function createAuthMiddleware(service) {
  async function requireAuth(req, res, next) {
    try {
      const token = extractBearerToken(req);
      const auth = await service.authenticateToken(token, { touch: true });
      req.auth = auth;
      res.set("X-Session-Expires-At", auth.expiresAt);
      next();
    } catch (err) {
      sendAuthError(res, err);
    }
  }

  async function requireAuthPassive(req, res, next) {
    try {
      const token = extractBearerToken(req);
      const auth = await service.authenticateToken(token, { touch: false });
      req.auth = auth;
      res.set("X-Session-Expires-At", auth.expiresAt);
      next();
    } catch (err) {
      sendAuthError(res, err);
    }
  }

  function requireAdmin(req, res, next) {
    if (!req.auth?.user || req.auth.user.role !== "admin") {
      return res.status(403).json({
        error: "Esta acción requiere rol de Administrador.",
        code: "FORBIDDEN"
      });
    }
    return next();
  }

  return { requireAuth, requireAuthPassive, requireAdmin };
}

function createAuthRouter(service, { requireAuth, requireAuthPassive, requireAdmin }) {
  const router = express.Router();

  const handle = (status, work) => async (req, res) => {
    try {
      const body = await work(req);
      res.status(status).json(body);
    } catch (err) {
      sendAuthError(res, err);
    }
  };

  router.get("/setup-status", handle(200, () => service.getSetupStatus()));
  router.post("/setup", handle(201, req => service.setupInitialAdmin({
    ...req.body,
    userAgent: req.get("User-Agent")
  })));
  router.post("/login", handle(200, req => service.login({
    ...req.body,
    userAgent: req.get("User-Agent"),
    ip: req.ip || req.socket?.remoteAddress || "local"
  })));

  router.get("/me", requireAuthPassive, handle(200, req => ({
    user: req.auth.user,
    expiresAt: req.auth.expiresAt,
    ttlMinutes: req.auth.ttlMinutes
  })));
  router.post("/logout", requireAuthPassive, handle(200, req => service.logout(req.auth.token)));
  router.post("/change-password", requireAuth, handle(200, req => service.changeOwnPassword(req.auth.user.id, req.auth.token, req.body)));

  router.get("/users", requireAuth, requireAdmin, handle(200, async () => ({ items: await service.listUsers() })));
  router.post("/users", requireAuth, requireAdmin, handle(201, async req => ({ user: await service.createUser(req.body) })));
  router.patch("/users/:id", requireAuth, requireAdmin, handle(200, async req => ({ user: await service.updateUser(req.params.id, req.auth.user.id, req.body) })));
  router.post("/users/:id/reset-password", requireAuth, requireAdmin, handle(200, req => service.resetUserPassword(req.params.id, req.body)));
  router.post("/users/:id/revoke-sessions", requireAuth, requireAdmin, handle(200, req => service.revokeUserSessions(req.params.id)));

  return router;
}

module.exports = { createAuthRouter, createAuthMiddleware, extractBearerToken };
