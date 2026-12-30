import crypto from 'node:crypto';
import { promisify } from 'node:util';
import bcrypt from 'bcryptjs';

export const PRIMARY_ADMIN_EMAIL = 'ammahmoud@nu.edu.eg';
export const SESSION_COOKIE_NAME = 'fawry_session';
// Short-lived sessions: a stolen token is useful for at most 12 hours,
// and logout / password change / deactivation revoke it immediately via token_version.
export const TOKEN_TTL_SECONDS = 60 * 60 * 12;
export const SSO_PURPOSE = 'nu-finance-sso-handoff';
export const SSO_TTL_SECONDS = 45;
export const VALID_ROLES = ['viewer', 'operator', 'accountant', 'admin'];
export const APP_ROLES = ['none', 'viewer', 'operator', 'accountant', 'admin'];
const ROLE_LEVEL_MAP = { none: 0, deactivated: 0, viewer: 1, operator: 2, accountant: 3, admin: 4 };

export function parseCookies(req) {
  const raw = req?.headers?.cookie || req?.headers?.Cookie || '';
  const out = {};
  if (!raw || typeof raw !== 'string') return out;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

export function buildSessionCookie(token, req, { clear = false } = {}) {
  const proto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const isHttps = proto === 'https' || process.env.VERCEL === '1';
  const value = clear ? '' : encodeURIComponent(String(token || ''));
  const maxAge = clear ? 0 : TOKEN_TTL_SECONDS;
  return `${SESSION_COOKIE_NAME}=${value}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${isHttps ? '; Secure' : ''}`;
}

const scryptAsync = promisify(crypto.scrypt);

const ROLE_CACHE_TTL_MS = 30000;
const _roleCache = new Map();

function canUseRemoteRoleCache() {
  const url = String(process.env.TURSO_DATABASE_URL || '').trim();
  const isRemote = url.startsWith('libsql://') || url.startsWith('https://');
  return isRemote && !process.env.VITEST && process.env.NODE_ENV !== 'test';
}

export function clearRoleCache(email = null) {
  if (!email) {
    _roleCache.clear();
    return;
  }
  _roleCache.delete(String(email).trim().toLowerCase());
}

export function computeLegacyRole(paymentsRole, arRole) {
  const p = String(paymentsRole || 'none').trim().toLowerCase();
  const a = String(arRole || 'none').trim().toLowerCase();
  const pLvl = VALID_ROLES.includes(p) ? (ROLE_LEVEL_MAP[p] || 0) : 0;
  const aLvl = VALID_ROLES.includes(a) ? (ROLE_LEVEL_MAP[a] || 0) : 0;
  if (pLvl === 0 && aLvl === 0) return 'viewer';
  return pLvl >= aLvl ? p : a;
}

export function resolveUserRoles(email, row) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (cleanEmail === PRIMARY_ADMIN_EMAIL) {
    return {
      hasRoleRow: true,
      legacyRole: 'admin',
      paymentsRole: 'admin',
      arRole: 'admin',
      pgRole: 'admin',
      ugRole: 'admin',
      isActive: true
    };
  }
  // No user_roles row (the LEFT JOIN found nothing): no access anywhere. `role_email` comes from
  // the joined row, so it is null exactly when there is no row; without it, every role column
  // being empty means the same.
  const noRow = !row || (Object.prototype.hasOwnProperty.call(row, 'role_email')
    ? (row.role_email === null || row.role_email === undefined)
    : [row.role, row.payments_role, row.ar_role, row.pg_role, row.ug_role, row.is_active]
      .every(v => v === null || v === undefined));
  if (noRow) {
    return {
      hasRoleRow: false,
      legacyRole: 'viewer',
      paymentsRole: 'none',
      arRole: 'none',
      pgRole: 'none',
      ugRole: 'none',
      isActive: false
    };
  }
  const rawRole = String(row.role || '').trim().toLowerCase();
  const legacyRole = VALID_ROLES.includes(rawRole) ? rawRole : 'viewer';
  const rawPay = String(row.payments_role || '').trim().toLowerCase();
  const rawAr = String(row.ar_role || '').trim().toLowerCase();
  const rawPg = String(row.pg_role || '').trim().toLowerCase();
  const rawUg = String(row.ug_role || '').trim().toLowerCase();

  const paymentsRole = APP_ROLES.includes(rawPay) ? rawPay : legacyRole;
  const baseAr = APP_ROLES.includes(rawAr) ? rawAr : legacyRole;
  const pgRole = APP_ROLES.includes(rawPg) ? rawPg : baseAr;
  const ugRole = APP_ROLES.includes(rawUg) ? rawUg : baseAr;
  const arRole = (ROLE_LEVEL_MAP[pgRole] || 0) >= (ROLE_LEVEL_MAP[ugRole] || 0) ? pgRole : ugRole;
  const isActive = row.is_active !== 0 && row.is_active !== false && row.is_active !== '0';

  return {
    hasRoleRow: true,
    legacyRole,
    paymentsRole,
    arRole,
    pgRole,
    ugRole,
    isActive
  };
}

function isLocalDatabaseUrl(url) {
  const u = String(url || '').trim();
  return u === ':memory:' || u.startsWith('file:');
}

export function getJwtSecret() {
  const secret = process.env.JWT_SECRET || process.env.TURSO_JWT_SECRET;
  if (secret) return secret;
  // The well-known dev secret is only acceptable where nobody else can reach the data: tests and
  // a local SQLite file. Anything else (Vercel, a remote Turso URL, a mis-set env) fails closed
  // instead of signing tokens anyone could forge.
  if (process.env.NODE_ENV === 'test' || process.env.VITEST || isLocalDatabaseUrl(process.env.TURSO_DATABASE_URL)) {
    return 'fawry-local-dev-jwt-secret-change-in-prod';
  }
  throw new Error('JWT_SECRET environment variable is required.');
}

export const SSO_KEY_DERIVATION_LABEL = 'nu-finance-sso-handoff-v1';

/** Key for handoff tickets and bridge tokens, derived from `base` (Finance A/R derives it the same way). */
export function deriveSsoSecret(base) {
  return crypto.createHmac('sha256', String(base)).update(SSO_KEY_DERIVATION_LABEL).digest('hex');
}

/**
 * Key shared with Finance A/R for SSO tickets and bridge tokens. Without SSO_HANDOFF_SECRET it is
 * derived from the JWT secret, so it is never the key that signs this app's sessions.
 */
export function getSsoSecret() {
  const ssoSecret = String(process.env.SSO_HANDOFF_SECRET || '').trim();
  return ssoSecret || deriveSsoSecret(getJwtSecret());
}

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(str) {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + pad;
  return Buffer.from(b64, 'base64').toString('utf8');
}

/**
 * Hashes a plaintext password using scrypt with a random 16-byte salt (sync; scripts and tests).
 */
export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

/**
 * Async variant used by the API so hashing does not block the event loop.
 */
export async function hashPasswordAsync(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = (await scryptAsync(String(password), salt, 64)).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

/**
 * Checks whether a stored password hash uses legacy Supabase bcrypt format ($2a$/$2b$/$2y$).
 */
export function isLegacyBcryptHash(storedHash) {
  return typeof storedHash === 'string' && /^\$2[aby]\$\d{2}\$/.test(storedHash);
}

// A valid-format hash of an unknown password: verifying against it costs the same as a real
// verify, so "unknown email" and "wrong password" take about the same time.
const DUMMY_HASH = `scrypt:${crypto.randomBytes(16).toString('hex')}:${crypto.randomBytes(64).toString('hex')}`;

/**
 * Verifies a plaintext password against a stored scrypt or legacy bcrypt hash.
 * A missing storedHash still runs a full (dummy) scrypt verification and returns false.
 */
export async function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') {
    await verifyPassword(password, DUMMY_HASH);
    return false;
  }
  if (isLegacyBcryptHash(storedHash)) {
    const normalized = storedHash.startsWith('$2y$') ? `$2a$${storedHash.slice(4)}` : storedHash;
    try {
      return await bcrypt.compare(String(password), normalized);
    } catch {
      return false;
    }
  }
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  const actualBuf = await scryptAsync(String(password), salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * Signs an HS256 JWT token.
 */
export function createJwt(payload, ttlSeconds = TOKEN_TTL_SECONDS) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(
    JSON.stringify({
      ...payload,
      iat: now,
      exp: now + ttlSeconds
    })
  );
  const signingInput = `${header}.${body}`;
  const sig = base64UrlEncode(
    crypto.createHmac('sha256', getJwtSecret()).update(signingInput).digest()
  );
  return `${signingInput}.${sig}`;
}

/**
 * Verifies an HS256 JWT token and returns its decoded payload, or null if invalid/expired.
 */
export function verifyJwt(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const signingInput = `${header}.${body}`;
  const expectedSig = base64UrlEncode(
    crypto.createHmac('sha256', getJwtSecret()).update(signingInput).digest()
  );

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const payload = JSON.parse(base64UrlDecode(body));
    // Sessions never carry a purpose; SSO tickets, bridge tokens and anything else signed for
    // one job must never pass as a session.
    if (payload.purpose !== undefined) {
      return null;
    }
    if (!payload.exp || Math.floor(Date.now() / 1000) > payload.exp) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

/**
 * Signs a short-lived server-to-server HS256 bridge token with getSsoSecret()
 * so Payments DB can fetch unified Student 360 snapshots from Finance A/R.
 */
export function createBridgeToken(
  { id, email, tokenVersion = 0 },
  purpose = 'fawry-bridge-360',
  ttlSeconds = 60
) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(
    JSON.stringify({
      purpose: String(purpose || 'fawry-bridge-360'),
      sub: String(id || ''),
      email: String(email || '').trim().toLowerCase(),
      tv: Number(tokenVersion || 0),
      from: 'fawry',
      aud: 'ar-api',
      iat: now,
      exp: now + Math.max(10, Math.min(300, Number(ttlSeconds || 60)))
    })
  );
  const signingInput = `${header}.${body}`;
  const sig = base64UrlEncode(
    crypto.createHmac('sha256', getSsoSecret()).update(signingInput).digest()
  );
  return `${signingInput}.${sig}`;
}

/**
 * HMAC over data the server accepted (audit revert payloads), with a key derived from the JWT
 * secret and a purpose label so it can never be confused with a token signature.
 */
export function signServerPayload(purpose, data) {
  const key = crypto.createHmac('sha256', getJwtSecret()).update(`fawry-server-payload:${purpose}`).digest();
  return crypto.createHmac('sha256', key).update(JSON.stringify(data)).digest('hex');
}

export function verifyServerPayload(purpose, data, signature) {
  if (typeof signature !== 'string' || !/^[0-9a-f]{64}$/.test(signature)) return false;
  const expected = Buffer.from(signServerPayload(purpose, data), 'hex');
  return crypto.timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}

function isMissingColumnError(err) {
  return /no such column/i.test(String(err?.message || ''));
}

const appRoleColsEnsuredDbs = new WeakSet();

export async function ensureAppRoleColumns(db) {
  if (!db || appRoleColsEnsuredDbs.has(db)) return;
  for (const col of ['payments_role', 'ar_role']) {
    try {
      await db.execute(`ALTER TABLE user_roles ADD COLUMN ${col} TEXT`);
    } catch (err) {
      const msg = String(err?.message || '').toLowerCase();
      if (msg.includes('duplicate column') || msg.includes('already exists')) continue;
      if (/no such table/i.test(msg)) return;
      throw err;
    }
  }
  appRoleColsEnsuredDbs.add(db);
}

export function resolveEffectiveAppRoles({ role, paymentsRole, arRole }) {
  const legacy = String(role || 'viewer').trim().toLowerCase() || 'viewer';
  const effPay = (paymentsRole !== null && paymentsRole !== undefined && String(paymentsRole).trim() !== '')
    ? String(paymentsRole).trim().toLowerCase()
    : legacy;
  const effAr = (arRole !== null && arRole !== undefined && String(arRole).trim() !== '')
    ? String(arRole).trim().toLowerCase()
    : legacy;
  return { paymentsRole: effPay, arRole: effAr };
}

/**
 * The login's row id and session version (tv is 0 while the token_version column is not
 * migrated yet), or null if the login does not exist.
 */
export async function getLoginState(db, email) {
  let res;
  try {
    res = await db.execute({
      sql: 'SELECT id, COALESCE(token_version, 0) AS tv FROM app_users WHERE LOWER(TRIM(email)) = ? LIMIT 1',
      args: [email]
    });
  } catch (err) {
    if (!isMissingColumnError(err)) throw err;
    res = await db.execute({
      sql: 'SELECT id, 0 AS tv FROM app_users WHERE LOWER(TRIM(email)) = ? LIMIT 1',
      args: [email]
    });
  }
  if (!res.rows.length) return null;
  return { id: String(res.rows[0].id), tv: Number(res.rows[0].tv || 0) };
}

/** Current session version of a login, or null if the login does not exist. */
export async function getTokenVersion(db, email) {
  const state = await getLoginState(db, email);
  return state ? state.tv : null;
}

/** SQL statement that invalidates every token issued to this login so far. */
export function bumpTokenVersionStmt(email) {
  return {
    sql: 'UPDATE app_users SET token_version = COALESCE(token_version, 0) + 1 WHERE LOWER(TRIM(email)) = ?',
    args: [String(email || '').trim().toLowerCase()]
  };
}

/**
 * Invalidates every token issued to this login so far (logout, password change, deactivation).
 * Only logs (does not fail) while the token_version column is not migrated yet.
 */
export async function bumpTokenVersion(db, email) {
  try {
    await db.execute(bumpTokenVersionStmt(email));
  } catch (err) {
    if (!isMissingColumnError(err)) throw err;
    console.error('[auth] app_users.token_version is missing; run scripts/turso_setup.mjs to enable session revocation.');
  }
}

/**
 * Single-query lookup for login id, session version, and RBAC role/active state (across Payments & A/R).
 */
export async function getLoginAndRoleState(db, email) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) return null;

  const useCache = canUseRemoteRoleCache();
  if (useCache) {
    const cached = _roleCache.get(cleanEmail);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
  }

  let res;
  const queries = [
    `SELECT u.id, COALESCE(u.token_version, 0) AS tv,
            r.role AS role, r.ar_role AS ar_role, r.pg_role AS pg_role, r.ug_role AS ug_role,
            r.payments_role AS payments_role, r.is_active AS is_active
            , r.email AS role_email
     FROM app_users u
     LEFT JOIN user_roles r ON LOWER(TRIM(r.email)) = LOWER(TRIM(u.email))
     WHERE LOWER(TRIM(u.email)) = ?
     LIMIT 1`,
    `SELECT u.id, 0 AS tv,
            r.role AS role, r.ar_role AS ar_role, r.pg_role AS pg_role, r.ug_role AS ug_role,
            r.payments_role AS payments_role, r.is_active AS is_active
            , r.email AS role_email
     FROM app_users u
     LEFT JOIN user_roles r ON LOWER(TRIM(r.email)) = LOWER(TRIM(u.email))
     WHERE LOWER(TRIM(u.email)) = ?
     LIMIT 1`,
    `SELECT u.id, COALESCE(u.token_version, 0) AS tv,
            r.role AS role, r.is_active AS is_active
            , r.email AS role_email
     FROM app_users u
     LEFT JOIN user_roles r ON LOWER(TRIM(r.email)) = LOWER(TRIM(u.email))
     WHERE LOWER(TRIM(u.email)) = ?
     LIMIT 1`,
    `SELECT u.id, 0 AS tv,
            r.role AS role, r.is_active AS is_active
            , r.email AS role_email
     FROM app_users u
     LEFT JOIN user_roles r ON LOWER(TRIM(r.email)) = LOWER(TRIM(u.email))
     WHERE LOWER(TRIM(u.email)) = ?
     LIMIT 1`
  ];
  let lastErr = null;
  for (const sql of queries) {
    try {
      res = await db.execute({ sql, args: [cleanEmail] });
      lastErr = null;
      break;
    } catch (err) {
      if (!isMissingColumnError(err)) throw err;
      lastErr = err;
    }
  }
  if (lastErr) throw lastErr;
  if (!res || !res.rows.length) return null;

  const row = res.rows[0];
  const resolved = resolveUserRoles(cleanEmail, row);
  const state = {
    id: String(row.id),
    tv: Number(row.tv || 0),
    hasRoleRow: resolved.hasRoleRow,
    role: resolved.hasRoleRow ? resolved.paymentsRole : null,
    legacyRole: resolved.legacyRole,
    paymentsRole: resolved.paymentsRole,
    arRole: resolved.arRole,
    pgRole: resolved.pgRole,
    ugRole: resolved.ugRole,
    rawIsActive: row.is_active,
    isActive: resolved.isActive
  };

  if (useCache) {
    _roleCache.set(cleanEmail, { value: state, expiresAt: Date.now() + ROLE_CACHE_TTL_MS });
  }
  return state;
}

/**
 * Resolves the authenticated user and their current RBAC role from the request.
 * Accepts either Authorization: Bearer <jwt> (API/tests) or HttpOnly session cookie
 * (browser requests, which must also carry X-Fawry-Client: 1 as a CSRF guard).
 * Rejects tokens whose `tv` claim no longer matches app_users.token_version (revoked sessions)
 * and tokens of deleted/re-created logins (`sub` must be the current row id).
 */
export async function getAuthUser(req, db) {
  let rawToken = null;
  const authHeader = req.headers?.authorization || req.headers?.Authorization || '';
  const match = String(authHeader).match(/^Bearer\s+(.+)$/i);
  if (match) {
    rawToken = match[1].trim();
  } else {
    const cookies = parseCookies(req);
    const cookieToken = cookies[SESSION_COOKIE_NAME];
    if (cookieToken) {
      // CSRF defense-in-depth: cross-site form posts or simple requests cannot attach custom headers.
      const clientHdr = String(req.headers?.['x-fawry-client'] || req.headers?.['X-Fawry-Client'] || '');
      if (clientHdr !== '1') return null;
      rawToken = cookieToken.trim();
    }
  }
  if (!rawToken) return null;

  const payload = verifyJwt(rawToken);
  if (!payload || !payload.email) return null;

  const email = String(payload.email).trim().toLowerCase();
  const login = await getLoginAndRoleState(db, email);
  // Deleted login, a different (re-created) login with the same email, or a revoked session.
  if (!login || String(payload.sub || '') !== login.id || Number(payload.tv || 0) !== login.tv) return null;
  const currentTv = login.tv;

  if (email === PRIMARY_ADMIN_EMAIL) {
    return {
      id: payload.sub || email,
      email,
      role: 'admin',
      paymentsRole: 'admin',
      arRole: 'admin',
      payments_role: 'admin',
      ar_role: 'admin',
      pg_role: 'admin',
      ug_role: 'admin',
      isActive: true,
      tokenVersion: currentTv
    };
  }

  if (!login.hasRoleRow) {
    return {
      id: payload.sub || email,
      email,
      role: 'none',
      paymentsRole: 'none',
      arRole: 'none',
      payments_role: 'none',
      ar_role: 'none',
      pg_role: 'none',
      ug_role: 'none',
      isActive: false,
      tokenVersion: currentTv
    };
  }

  const isActive = Boolean(login.isActive);
  const resolvedRole = isActive ? (login.paymentsRole || 'none') : 'deactivated';
  return {
    id: payload.sub || email,
    email,
    role: resolvedRole,
    paymentsRole: isActive ? login.paymentsRole : 'deactivated',
    arRole: isActive ? login.arRole : 'deactivated',
    payments_role: isActive ? login.paymentsRole : 'deactivated',
    ar_role: isActive ? login.arRole : 'deactivated',
    pg_role: isActive ? login.pgRole : 'deactivated',
    ug_role: isActive ? login.ugRole : 'deactivated',
    isActive,
    tokenVersion: currentTv
  };
}

// --- User management across the apps -------------------------------------------------------
// An admin of one app must not be able to hand out (or take away) access to another app, nor
// take over an account that has access to an app they do not administer. Finance A/R applies
// the same rule to its own user screens.
const MANAGED_APPS = [
  { key: 'payments', label: 'Student Payments' },
  { key: 'pg', label: 'PG A/R' },
  { key: 'ug', label: 'UG A/R' }
];

/** Effective role per app for a user_roles row (or none when there is no row). */
export function appRolesOf(email, row) {
  if (!row) return { payments: 'none', pg: 'none', ug: 'none' };
  const r = resolveUserRoles(email, row);
  if (!r.hasRoleRow) return { payments: 'none', pg: 'none', ug: 'none' };
  return { payments: r.paymentsRole, pg: r.pgRole, ug: r.ugRole };
}

/** Apps the signed-in user administers. */
export function adminAppsOf(actor) {
  const email = String(actor?.email || '').trim().toLowerCase();
  if (email === PRIMARY_ADMIN_EMAIL) return { payments: true, pg: true, ug: true };
  const isAdmin = (v) => (ROLE_LEVEL_MAP[String(v || '').trim().toLowerCase()] || 0) >= ROLE_LEVEL_MAP.admin;
  return {
    payments: isAdmin(actor?.payments_role ?? actor?.paymentsRole),
    pg: isAdmin(actor?.pg_role ?? actor?.pgRole),
    ug: isAdmin(actor?.ug_role ?? actor?.ugRole)
  };
}

/**
 * Why `actor` may not make this change, or null when they may. `before`/`after` are appRolesOf()
 * results; `credentials` is true when the change also sets a password or (de)activates the user.
 */
export function userManagementDenial(actor, before, after, { credentials = false } = {}) {
  const admin = adminAppsOf(actor);
  const lvl = (v) => ROLE_LEVEL_MAP[String(v || 'none').toLowerCase()] || 0;
  for (const app of MANAGED_APPS) {
    if (admin[app.key]) continue;
    const b = String(before?.[app.key] || 'none');
    const a = String(after?.[app.key] || 'none');
    if (b !== a) return `Only a ${app.label} admin can change ${app.label} access.`;
    if (credentials && (lvl(b) > 0 || lvl(a) > 0)) {
      return `This account has ${app.label} access, so only a ${app.label} admin can change its password or deactivate it.`;
    }
  }
  return null;
}
