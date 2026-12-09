const {
  hashPassword,
  verifyPassword,
  generateSessionToken,
  hashToken,
  generateUserId
} = require("./crypto");

const DEFAULT_SESSION_TTL_MINUTES = 120;
const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_MS = 5 * 60 * 1000;
const VALID_ROLES = new Set(["admin", "cajero"]);
const USERNAME_PATTERN = /^[a-z0-9._-]{3,50}$/;
const MIN_PASSWORD_LENGTH = 6;
const MAX_PASSWORD_LENGTH = 128;

// Hash de relleno válido para evitar diferencias de tiempo cuando el usuario no existe.
const DUMMY_PASSWORD_HASH = "scrypt$00000000000000000000000000000000$" + "00".repeat(64);

class AuthError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "AuthError";
    this.status = status;
    this.code = code;
  }
}

function normalizeUsername(value) {
  return String(value ?? "").trim().toLowerCase();
}

function normalizeDisplayName(value) {
  return String(value ?? "").trim().replace(/\s+/g, " ");
}

function validateUsername(value) {
  const username = normalizeUsername(value);
  if (!USERNAME_PATTERN.test(username)) {
    throw new AuthError(400, "INVALID_USERNAME", "El usuario debe tener entre 3 y 50 caracteres (letras, números, punto, guion o guion bajo).");
  }
  return username;
}

function validateDisplayName(value) {
  const displayName = normalizeDisplayName(value);
  if (displayName.length < 2 || displayName.length > 120) {
    throw new AuthError(400, "INVALID_DISPLAY_NAME", "El nombre completo debe tener entre 2 y 120 caracteres.");
  }
  return displayName;
}

function validatePassword(value, label = "La contraseña") {
  const password = String(value ?? "");
  if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
    throw new AuthError(400, "INVALID_PASSWORD", `${label} debe tener entre ${MIN_PASSWORD_LENGTH} y ${MAX_PASSWORD_LENGTH} caracteres.`);
  }
  return password;
}

function validateRole(value) {
  const role = String(value ?? "").trim().toLowerCase();
  if (!VALID_ROLES.has(role)) {
    throw new AuthError(400, "INVALID_ROLE", "El rol debe ser 'admin' o 'cajero'.");
  }
  return role;
}

function publicUser(row) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    active: Boolean(row.active),
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    lastLoginAt: row.last_login_at ? new Date(row.last_login_at).toISOString() : null,
    ...(row.active_sessions !== undefined ? { activeSessions: Number(row.active_sessions) || 0 } : {})
  };
}

function createAuthService({ pool, clock = () => new Date(), sessionTtlMs } = {}) {
  const envMinutes = Number(process.env.AUTH_SESSION_TTL_MINUTES);
  const ttlMs = Number.isFinite(sessionTtlMs) && sessionTtlMs > 0
    ? sessionTtlMs
    : (Number.isFinite(envMinutes) && envMinutes > 0 ? envMinutes : DEFAULT_SESSION_TTL_MINUTES) * 60 * 1000;
  const ttlMinutes = Math.round(ttlMs / 60000);
  const failedAttempts = new Map();

  function getRateKey(username, ip) {
    return `${normalizeUsername(username)}|${String(ip || "local")}`;
  }

  function checkRateLimit(key) {
    const nowMs = clock().getTime();
    const record = failedAttempts.get(key);
    if (!record) return;
    if (record.lockedUntil && nowMs < record.lockedUntil) {
      const remainingMin = Math.max(1, Math.ceil((record.lockedUntil - nowMs) / 60000));
      throw new AuthError(429, "TOO_MANY_ATTEMPTS", `Demasiados intentos fallidos. Intenta nuevamente en ${remainingMin} minuto(s).`);
    }
    if (record.lockedUntil && nowMs >= record.lockedUntil) {
      failedAttempts.delete(key);
    }
  }

  function recordFailure(key) {
    const nowMs = clock().getTime();
    const record = failedAttempts.get(key) || { count: 0, lockedUntil: null };
    record.count += 1;
    if (record.count >= MAX_LOGIN_ATTEMPTS) {
      record.lockedUntil = nowMs + LOCKOUT_MS;
    }
    failedAttempts.set(key, record);
  }

  async function createSession(conn, userId, userAgent = "") {
    const now = clock();
    const expiresAt = new Date(now.getTime() + ttlMs);
    const token = generateSessionToken();
    const tokenHash = hashToken(token);
    await conn.query(
      "INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at, last_seen_at, user_agent) VALUES (?, ?, ?, ?, ?, ?)",
      [tokenHash, userId, now, expiresAt, now, String(userAgent || "").slice(0, 255) || null]
    );
    await conn.query("UPDATE auth_users SET last_login_at = ? WHERE id = ?", [now, userId]);
    await conn.query("DELETE FROM auth_sessions WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)", [
      new Date(now.getTime() - 24 * 60 * 60 * 1000),
      new Date(now.getTime() - 24 * 60 * 60 * 1000)
    ]);
    return { token, expiresAt: expiresAt.toISOString(), ttlMinutes };
  }

  async function getSetupStatus() {
    const [[row]] = await pool.query("SELECT COUNT(*) AS total FROM auth_users");
    return { needsSetup: Number(row.total) === 0, ttlMinutes };
  }

  async function setupInitialAdmin({ username, displayName, password, userAgent } = {}) {
    const cleanUsername = validateUsername(username);
    const cleanDisplayName = validateDisplayName(displayName);
    const cleanPassword = validatePassword(password);
    const passwordHash = await hashPassword(cleanPassword);

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [[row]] = await conn.query("SELECT COUNT(*) AS total FROM auth_users FOR UPDATE");
      if (Number(row.total) > 0) {
        throw new AuthError(409, "ALREADY_INITIALIZED", "El sistema ya cuenta con un administrador configurado.");
      }
      const userId = generateUserId();
      const now = clock();
      await conn.query(
        "INSERT INTO auth_users (id, username, display_name, password_hash, role, active, created_at, updated_at) VALUES (?, ?, ?, ?, 'admin', 1, ?, ?)",
        [userId, cleanUsername, cleanDisplayName, passwordHash, now, now]
      );
      const session = await createSession(conn, userId, userAgent);
      const [[created]] = await conn.query("SELECT * FROM auth_users WHERE id = ?", [userId]);
      await conn.commit();
      return { ...session, user: publicUser(created) };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  async function login({ username, password, userAgent, ip } = {}) {
    const cleanUsername = normalizeUsername(username);
    const suppliedPassword = String(password ?? "");
    if (!cleanUsername || !suppliedPassword) {
      throw new AuthError(400, "MISSING_CREDENTIALS", "Ingresa tu usuario y contraseña.");
    }
    const rateKey = getRateKey(cleanUsername, ip);
    checkRateLimit(rateKey);

    const [rows] = await pool.query("SELECT * FROM auth_users WHERE username = ? LIMIT 1", [cleanUsername]);
    const user = rows[0] || null;
    const validPassword = await verifyPassword(suppliedPassword, user ? user.password_hash : DUMMY_PASSWORD_HASH);

    if (!user || !validPassword || !user.active) {
      recordFailure(rateKey);
      throw new AuthError(401, "INVALID_CREDENTIALS", "Usuario o contraseña incorrectos.");
    }

    failedAttempts.delete(rateKey);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const session = await createSession(conn, user.id, userAgent);
      const [[freshUser]] = await conn.query("SELECT * FROM auth_users WHERE id = ?", [user.id]);
      await conn.commit();
      return { ...session, user: publicUser(freshUser) };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  async function authenticateToken(token, { touch = true } = {}) {
    const raw = String(token || "").trim();
    if (!raw || raw.length < 32) {
      throw new AuthError(401, "UNAUTHORIZED", "Sesión requerida. Inicia sesión para continuar.");
    }
    const tokenHash = hashToken(raw);
    const [rows] = await pool.query(
      `SELECT s.token_hash, s.expires_at, s.revoked_at,
              u.id, u.username, u.display_name, u.role, u.active, u.created_at, u.last_login_at
         FROM auth_sessions s
         JOIN auth_users u ON u.id = s.user_id
        WHERE s.token_hash = ?
        LIMIT 1`,
      [tokenHash]
    );
    const row = rows[0];
    const now = clock();
    if (!row || row.revoked_at) {
      throw new AuthError(401, "SESSION_INVALID", "Tu sesión no es válida o ya fue cerrada.");
    }
    if (!row.active) {
      throw new AuthError(401, "USER_INACTIVE", "Tu cuenta fue desactivada. Contacta al administrador.");
    }
    const currentExpires = new Date(row.expires_at);
    if (currentExpires.getTime() <= now.getTime()) {
      const durationLabel = ttlMinutes % 60 === 0
        ? `${ttlMinutes / 60} ${ttlMinutes / 60 === 1 ? "hora" : "horas"}`
        : `${ttlMinutes} minutos`;
      throw new AuthError(401, "SESSION_EXPIRED", `Tu sesión expiró por inactividad (${durationLabel}). Inicia sesión nuevamente.`);
    }

    let expiresAt = currentExpires;
    if (touch) {
      expiresAt = new Date(now.getTime() + ttlMs);
      await pool.query(
        "UPDATE auth_sessions SET last_seen_at = ?, expires_at = ? WHERE token_hash = ?",
        [now, expiresAt, tokenHash]
      );
    }

    return {
      token: raw,
      tokenHash,
      expiresAt: expiresAt.toISOString(),
      ttlMinutes,
      user: publicUser(row)
    };
  }

  async function logout(token) {
    const raw = String(token || "").trim();
    if (!raw) return { ok: true };
    const now = clock();
    await pool.query(
      "UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE token_hash = ?",
      [now, hashToken(raw)]
    );
    return { ok: true };
  }

  async function changeOwnPassword(userId, currentToken, { currentPassword, newPassword } = {}) {
    const cleanNew = validatePassword(newPassword, "La nueva contraseña");
    if (!currentPassword) {
      throw new AuthError(400, "CURRENT_PASSWORD_REQUIRED", "Ingresa tu contraseña actual.");
    }
    const [[user]] = await pool.query("SELECT * FROM auth_users WHERE id = ?", [userId]);
    if (!user) throw new AuthError(404, "USER_NOT_FOUND", "Usuario no encontrado.");
    const ok = await verifyPassword(currentPassword, user.password_hash);
    if (!ok) {
      throw new AuthError(401, "INVALID_CURRENT_PASSWORD", "La contraseña actual no es correcta.");
    }
    const newHash = await hashPassword(cleanNew);
    const now = clock();
    const currentHash = hashToken(currentToken);
    await pool.query("UPDATE auth_users SET password_hash = ?, updated_at = ? WHERE id = ?", [newHash, now, userId]);
    await pool.query(
      "UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ? AND token_hash <> ?",
      [now, userId, currentHash]
    );
    return { ok: true };
  }

  async function listUsers() {
    const now = clock();
    const [rows] = await pool.query(
      `SELECT u.id, u.username, u.display_name, u.role, u.active, u.created_at, u.last_login_at,
              COUNT(s.token_hash) AS active_sessions
         FROM auth_users u
         LEFT JOIN auth_sessions s
           ON s.user_id = u.id AND s.revoked_at IS NULL AND s.expires_at > ?
        GROUP BY u.id
        ORDER BY (u.role = 'admin') DESC, u.active DESC, u.display_name ASC`,
      [now]
    );
    return rows.map(publicUser);
  }

  async function createUser({ username, displayName, password, role = "cajero" } = {}) {
    const cleanUsername = validateUsername(username);
    const cleanDisplayName = validateDisplayName(displayName);
    const cleanPassword = validatePassword(password);
    const cleanRole = validateRole(role);
    const passwordHash = await hashPassword(cleanPassword);
    const userId = generateUserId();
    const now = clock();

    try {
      await pool.query(
        "INSERT INTO auth_users (id, username, display_name, password_hash, role, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
        [userId, cleanUsername, cleanDisplayName, passwordHash, cleanRole, now, now]
      );
    } catch (err) {
      if (err && err.code === "ER_DUP_ENTRY") {
        throw new AuthError(409, "USERNAME_TAKEN", `El usuario "${cleanUsername}" ya existe.`);
      }
      throw err;
    }
    const [[created]] = await pool.query("SELECT * FROM auth_users WHERE id = ?", [userId]);
    return publicUser({ ...created, active_sessions: 0 });
  }

  async function updateUser(targetUserId, actorUserId, { displayName, role, active } = {}) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [[existing]] = await conn.query("SELECT * FROM auth_users WHERE id = ? FOR UPDATE", [targetUserId]);
      if (!existing) throw new AuthError(404, "USER_NOT_FOUND", "Usuario no encontrado.");

      const nextDisplayName = displayName !== undefined ? validateDisplayName(displayName) : existing.display_name;
      const nextRole = role !== undefined ? validateRole(role) : existing.role;
      const nextActive = active !== undefined ? (active ? 1 : 0) : existing.active;

      if (targetUserId === actorUserId && !nextActive) {
        throw new AuthError(400, "CANNOT_DEACTIVATE_SELF", "No puedes desactivar tu propia cuenta mientras tienes sesión abierta.");
      }

      const wasActiveAdmin = existing.role === "admin" && Boolean(existing.active);
      const willBeActiveAdmin = nextRole === "admin" && Boolean(nextActive);
      if (wasActiveAdmin && !willBeActiveAdmin) {
        const [[countRow]] = await conn.query(
          "SELECT COUNT(*) AS total FROM auth_users WHERE role = 'admin' AND active = 1 AND id <> ?",
          [targetUserId]
        );
        if (Number(countRow.total) === 0) {
          throw new AuthError(400, "LAST_ADMIN_REQUIRED", "Debe quedar al menos un administrador activo en el sistema.");
        }
      }

      const now = clock();
      await conn.query(
        "UPDATE auth_users SET display_name = ?, role = ?, active = ?, updated_at = ? WHERE id = ?",
        [nextDisplayName, nextRole, nextActive, now, targetUserId]
      );

      // Si se desactiva o cambia de rol, cerramos sus sesiones activas para aplicar los permisos al instante.
      if (!nextActive || nextRole !== existing.role) {
        await conn.query(
          "UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ?",
          [now, targetUserId]
        );
      }

      const [[updated]] = await conn.query("SELECT * FROM auth_users WHERE id = ?", [targetUserId]);
      const [[sessRow]] = await conn.query(
        "SELECT COUNT(*) AS active_sessions FROM auth_sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?",
        [targetUserId, now]
      );
      await conn.commit();
      return publicUser({ ...updated, active_sessions: sessRow.active_sessions });
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  async function resetUserPassword(targetUserId, { newPassword } = {}) {
    const cleanPassword = validatePassword(newPassword, "La nueva contraseña");
    const [[existing]] = await pool.query("SELECT id FROM auth_users WHERE id = ?", [targetUserId]);
    if (!existing) throw new AuthError(404, "USER_NOT_FOUND", "Usuario no encontrado.");

    const passwordHash = await hashPassword(cleanPassword);
    const now = clock();
    await pool.query("UPDATE auth_users SET password_hash = ?, updated_at = ? WHERE id = ?", [passwordHash, now, targetUserId]);
    await pool.query(
      "UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ?",
      [now, targetUserId]
    );
    return { ok: true };
  }

  async function revokeUserSessions(targetUserId) {
    const [[existing]] = await pool.query("SELECT id FROM auth_users WHERE id = ?", [targetUserId]);
    if (!existing) throw new AuthError(404, "USER_NOT_FOUND", "Usuario no encontrado.");
    const now = clock();
    await pool.query(
      "UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ?",
      [now, targetUserId]
    );
    return { ok: true };
  }

  async function pruneExpiredSessions() {
    const cutoff = new Date(clock().getTime() - 24 * 60 * 60 * 1000);
    await pool.query(
      "DELETE FROM auth_sessions WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)",
      [cutoff, cutoff]
    );
  }

  return {
    ttlMinutes,
    getSetupStatus,
    setupInitialAdmin,
    login,
    authenticateToken,
    logout,
    changeOwnPassword,
    listUsers,
    createUser,
    updateUser,
    resetUserPassword,
    revokeUserSessions,
    pruneExpiredSessions
  };
}

module.exports = { createAuthService, AuthError, DEFAULT_SESSION_TTL_MINUTES };
