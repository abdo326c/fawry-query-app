import crypto from 'node:crypto';
import nodemailer from 'nodemailer';
import { getDb, readJsonBody, sendJson, sendServerError, withDbRetry } from './_lib/db.js';
import {
  APP_ROLES,
  appRolesOf,
  buildSessionCookie,
  bumpTokenVersion,
  clearRoleCache,
  computeLegacyRole,
  createJwt,
  ensureAppRoleColumns,
  getAuthUser,
  getLoginAndRoleState,
  getTokenVersion,
  hashPasswordAsync,
  isLegacyBcryptHash,
  PRIMARY_ADMIN_EMAIL,
  resolveEffectiveAppRoles,
  userManagementDenial,
  VALID_ROLES,
  verifyPassword
} from './_lib/auth.js';
import { roleLevel } from './_lib/rbac.js';

// Login throttling in a 15-minute window. Every attempt is counted atomically before the
// password is checked (so a burst of parallel guesses cannot slip through), and a successful
// sign-in gives its slot back. Limits:
//   - one email from one IP: 5 (the usual "wrong password" lock; a stranger elsewhere cannot
//     use it to lock someone out)
//   - one IP across all emails: 20
//   - one email across all IPs: 50 (slows distributed guessing without letting 5 tries lock
//     an admin out)
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_MAX_FAILURES_PER_EMAIL = 5;
export const LOGIN_MAX_FAILURES_PER_IP = 20;
export const LOGIN_MAX_FAILURES_PER_ACCOUNT = 50;
export const RESET_MAX_PER_EMAIL = 3;
export const RESET_MAX_PER_IP = 10;
export const SSO_MAX_PER_IP = 200;

const ssoTableEnsuredDbs = new WeakSet();
const resetTableEnsuredDbs = new WeakSet();

async function ensureSsoTicketsTable(db) {
  if (ssoTableEnsuredDbs.has(db)) return;
  await withDbRetry(() => db.execute(`
    CREATE TABLE IF NOT EXISTS sso_tickets (
      token_hash TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL,
      email      TEXT NOT NULL,
      tv         INTEGER NOT NULL DEFAULT 0,
      target     TEXT NOT NULL,
      expires_at TEXT NOT NULL
    )
  `));
  ssoTableEnsuredDbs.add(db);
}

async function ensurePasswordResetTable(db) {
  if (resetTableEnsuredDbs.has(db)) return;
  await withDbRetry(() => db.execute(`
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      token_hash TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL,
      email      TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `));
  resetTableEnsuredDbs.add(db);
}

export const DEFAULT_FAWRY_APP_URL = 'https://fawry-query-app.vercel.app';

/**
 * Address used in password reset emails. Only server configuration counts: building it from the
 * request (Origin / Host headers) would let anyone send a genuine reset email whose link points
 * at their own site.
 */
export function resolveFawryAppBaseUrl() {
  const envUrl = String(process.env.FAWRY_APP_URL || '').trim().replace(/\/+$/, '');
  if (/^https?:\/\/[^\s"'<>]+$/i.test(envUrl)) return envUrl;
  return DEFAULT_FAWRY_APP_URL;
}

function escapeEmailHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isResetEmailConfigured() {
  return Boolean(
    String(process.env.RESEND_API_KEY || '').trim() ||
    String(process.env.SMTP_HOST || '').trim()
  );
}

async function sendResetEmail({ to, resetUrl }) {
  const safeUrl = escapeEmailHtml(resetUrl);
  const subject = 'Reset your NU Finance password';
  const text = [
    'Hello,',
    '',
    'We received a request to reset your NU Finance password (Student Payments Database & Finance A/R).',
    '',
    `Open this link within 15 minutes to set a new password:\n${resetUrl}`,
    '',
    'If you did not request a password reset, you can safely ignore this email.'
  ].join('\n');
  const html = [
    '<div style="font-family: -apple-system, BlinkMacSystemFont, \'Segoe UI\', Roboto, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; color: #1e293b;">',
    '<h2 style="margin: 0 0 12px; color: #0f172a;">Reset your NU Finance password</h2>',
    '<p style="margin: 0 0 16px; line-height: 1.5;">We received a request to reset your password for your NU Finance account (Student Payments Database &amp; Finance A/R).</p>',
    `<p style="margin: 24px 0;"><a href="${safeUrl}" style="display: inline-block; background: #ea580c; color: #ffffff; text-decoration: none; font-weight: 600; padding: 12px 22px; border-radius: 8px;">Reset Password</a></p>`,
    '<p style="margin: 0 0 10px; font-size: 13px; color: #475569;">This link expires in <strong>15 minutes</strong> and can only be used once. All active sessions will be signed out after resetting.</p>',
    `<p style="margin: 0; font-size: 12px; color: #64748b;">If the button does not work, copy and paste this link into your browser:<br/><span style="word-break: break-all;">${safeUrl}</span></p>`,
    '</div>'
  ].join('');

  const apiKey = String(process.env.RESEND_API_KEY || '').trim();
  if (apiKey) {
    const fromAddr = String(process.env.RESET_EMAIL_FROM || '').trim() || 'NU Finance <onboarding@resend.dev>';
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: fromAddr,
        to: [to],
        subject,
        html,
        text
      })
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`Email delivery failed (${resp.status})${errText ? `: ${errText.slice(0, 120)}` : ''}`);
    }
    return;
  }

  const smtpHost = String(process.env.SMTP_HOST || '').trim();
  if (smtpHost) {
    const smtpPort = Number.parseInt(process.env.SMTP_PORT || '587', 10) || 587;
    const smtpUser = String(process.env.SMTP_USER || '').trim();
    const smtpPass = String(process.env.SMTP_PASS || '').trim();
    const fromAddr = String(process.env.RESET_EMAIL_FROM || '').trim() || smtpUser || 'noreply@nu.edu.eg';
    const transporter = nodemailer.createTransport({
      host: smtpHost,
      port: smtpPort,
      secure: smtpPort === 465,
      auth: smtpUser && smtpPass ? { user: smtpUser, pass: smtpPass } : undefined
    });
    await transporter.sendMail({
      from: fromAddr,
      to,
      subject,
      text,
      html
    });
    return;
  }

  throw new Error('Password reset email provider is not configured');
}

// Only the primary admin may set the primary admin's password. Any other admin doing it
// (reset, or "create" over the existing login) could take over the owner account, which the
// app always treats as admin and which cannot be deactivated or deleted.
function refusePrimaryAdminTarget(res, actor, targetEmail) {
  if (targetEmail === PRIMARY_ADMIN_EMAIL && actor.email !== PRIMARY_ADMIN_EMAIL) {
    sendJson(res, 403, { error: 'Only the primary admin can change the primary admin account.' });
    return true;
  }
  return false;
}

/** Client IP: prefer Vercel-injected header, then first hop of x-forwarded-for, else socket. */
export function clientIp(req) {
  const vercelIp = String(req.headers?.['x-vercel-forwarded-for'] || '').split(',')[0].trim();
  if (vercelIp) return vercelIp;
  const xff = req.headers?.['x-forwarded-for'];
  const first = String(Array.isArray(xff) ? xff[0] : (xff || '')).split(',')[0].trim();
  return first || String(req.headers?.['x-real-ip'] || req.socket?.remoteAddress || 'unknown').trim();
}

/** The raw user_roles row for an email (null when there is none). */
async function readUserRoleRow(db, email) {
  try {
    const r = await withDbRetry(() => db.execute({
      sql: `SELECT email, role, ar_role, pg_role, ug_role, payments_role, is_active
            FROM user_roles WHERE LOWER(TRIM(email)) = ? LIMIT 1`,
      args: [email]
    }));
    return r.rows[0] || null;
  } catch (err) {
    if (!isMissingColumnError(err)) throw err;
    const r = await withDbRetry(() => db.execute({
      sql: 'SELECT email, role, is_active FROM user_roles WHERE LOWER(TRIM(email)) = ? LIMIT 1',
      args: [email]
    }));
    return r.rows[0] || null;
  }
}

function isMissingColumnError(err) {
  return /no such column/i.test(String(err?.message || ''));
}

function buildSessionUser(id, email, roleInfo) {
  const payRole = roleInfo.paymentsRole || roleInfo.payments_role || roleInfo.role;
  const arRole = roleInfo.arRole || roleInfo.ar_role || payRole;
  const pgRole = roleInfo.pgRole || roleInfo.pg_role || arRole;
  const ugRole = roleInfo.ugRole || roleInfo.ug_role || arRole;
  return {
    id,
    email,
    role: payRole,
    paymentsRole: payRole,
    arRole,
    payments_role: payRole,
    ar_role: arRole,
    pg_role: pgRole,
    ug_role: ugRole
  };
}

function isMissingTableError(err) {
  return /no such table/i.test(String(err?.message || ''));
}

function attemptKeys(email, ip) {
  return [
    { key: `pair:${email}|${ip}`, max: LOGIN_MAX_FAILURES_PER_EMAIL },
    { key: `ip:${ip}`, max: LOGIN_MAX_FAILURES_PER_IP },
    { key: `email:${email}`, max: LOGIN_MAX_FAILURES_PER_ACCOUNT }
  ];
}

/**
 * Counts one attempt on every key (atomic increment, window restarts when it has passed) and
 * returns the seconds to wait when any key is over its limit, else 0. Returns null when the
 * login_attempts table is missing (not migrated yet), in which case throttling is skipped.
 */
export async function reserveAttempt(db, entries, now = Date.now()) {
  const nowIso = new Date(now).toISOString();
  const cutoffIso = new Date(now - LOGIN_WINDOW_MS).toISOString();
  let results;
  try {
    results = await withDbRetry(() => db.batch(entries.map(({ key }) => ({
      sql: `INSERT INTO login_attempts (key, count, window_start, locked_until) VALUES (?, 1, ?, NULL)
            ON CONFLICT(key) DO UPDATE SET
              count = CASE WHEN login_attempts.window_start < ? THEN 1 ELSE login_attempts.count + 1 END,
              window_start = CASE WHEN login_attempts.window_start < ? THEN excluded.window_start ELSE login_attempts.window_start END,
              locked_until = NULL
            RETURNING count, window_start`,
      args: [key, nowIso, cutoffIso, cutoffIso]
    })), 'write'));
  } catch (err) {
    // Fail open only while the table has not been migrated yet (deploy ordering).
    if (!isMissingTableError(err)) throw err;
    console.error('[auth] login_attempts table missing; run scripts/turso_setup.mjs to enable login throttling.');
    return null;
  }
  let wait = 0;
  results.forEach((r, i) => {
    const row = r.rows[0];
    if (row && Number(row.count) > entries[i].max) {
      const start = Date.parse(row.window_start);
      const left = Number.isFinite(start) ? Math.ceil((start + LOGIN_WINDOW_MS - now) / 1000) : 1;
      wait = Math.max(wait, left, 1);
    }
  });
  return wait;
}

/** After a successful sign-in: clear this email's counters and give the IP its slot back. */
async function releaseAttempt(db, entries) {
  const stmts = entries.map(({ key }) => (key.startsWith('ip:')
    ? { sql: 'UPDATE login_attempts SET count = MAX(count - 1, 0) WHERE key = ?', args: [key] }
    : { sql: 'DELETE FROM login_attempts WHERE key = ?', args: [key] }));
  await withDbRetry(() => db.batch(stmts, 'write')).catch(() => {});
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed' });
  }

  try {
    const db = getDb();
    const body = await readJsonBody(req);
    const action = String(body.action || '').trim().toLowerCase();
    const cookieOnly = String(req.headers?.['x-fawry-cookie-auth'] || req.headers?.['X-Fawry-Cookie-Auth'] || '') === '1';

    if (action === 'session') {
      const user = await getAuthUser(req, db);
      if (!user || !user.isActive || user.role === 'none' || user.role === 'deactivated') {
        return sendJson(res, 200, { session: null });
      }
      const userObj = buildSessionUser(user.id, user.email, user);
      if (cookieOnly) {
        return sendJson(res, 200, {
          session: {
            cookie_auth: true,
            user: userObj
          }
        });
      }
      const authHeader = req.headers?.authorization || req.headers?.Authorization || '';
      const token = String(authHeader).replace(/^Bearer\s+/i, '').trim();
      return sendJson(res, 200, {
        session: {
          access_token: token,
          user: userObj
        }
      });
    }

    if (action === 'logout') {
      // Revokes every outstanding token of this login (all devices), not just this one.
      const user = await getAuthUser(req, db);
      if (user) {
        await bumpTokenVersion(db, user.email);
        clearRoleCache(user.email);
      }
      res.setHeader('Set-Cookie', buildSessionCookie('', req, { clear: true }));
      return sendJson(res, 200, { ok: true });
    }

    if (action === 'login') {
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!email || !password) {
        return sendJson(res, 400, { error: 'Email and password are required.' });
      }

      const throttleKeys = attemptKeys(email, clientIp(req));
      const wait = await reserveAttempt(db, throttleKeys);
      if (wait > 0) {
        res.setHeader('Retry-After', String(wait));
        return sendJson(res, 429, { error: 'Too many failed sign-in attempts. Try again later.' });
      }

      const userRes = await withDbRetry(() => db.execute({
        sql: 'SELECT id, email, password_hash FROM app_users WHERE LOWER(TRIM(email)) = ? LIMIT 1',
        args: [email]
      }));

      // Unknown email still runs a full (dummy) scrypt verify so timing does not reveal accounts.
      const passwordOk = await verifyPassword(password, userRes.rows[0]?.password_hash || null);
      if (!userRes.rows.length || !passwordOk) {
        return sendJson(res, 401, { error: 'Invalid login credentials.' });
      }
      if (wait !== null) await releaseAttempt(db, throttleKeys);

      const dbUser = userRes.rows[0];
      clearRoleCache(email);
      const loginState = await withDbRetry(() => getLoginAndRoleState(db, email));
      const isPrimary = email === PRIMARY_ADMIN_EMAIL;
      const isActive = isPrimary ? true : Boolean(loginState?.hasRoleRow && loginState?.isActive);
      const paymentsRole = isPrimary ? 'admin' : (loginState?.hasRoleRow ? (loginState.paymentsRole || 'none') : 'none');

      if (loginState?.hasRoleRow && !isActive) {
        return sendJson(res, 403, { error: 'Your account has been deactivated. Contact an administrator.' });
      }
      if (!loginState?.hasRoleRow && !isPrimary) {
        return sendJson(res, 403, { error: 'Your account does not have an assigned role yet. Contact an administrator.' });
      }
      if (paymentsRole === 'none') {
        return sendJson(res, 403, {
          error: 'Your account has access to Finance A/R only and does not have access to Student Payments Database. Contact an administrator.'
        });
      }

      if (isLegacyBcryptHash(dbUser.password_hash)) {
        const upgraded = await hashPasswordAsync(password);
        await withDbRetry(() => db.execute({
          sql: "UPDATE app_users SET password_hash = ?, last_sign_in_at = datetime('now') WHERE id = ?",
          args: [upgraded, dbUser.id]
        })).catch(() => {});
      } else {
        await withDbRetry(() => db.execute({
          sql: "UPDATE app_users SET last_sign_in_at = datetime('now') WHERE id = ?",
          args: [dbUser.id]
        })).catch(() => {});
      }

      const tv = loginState?.tv ?? (await withDbRetry(() => getTokenVersion(db, email))) ?? 0;
      const token = createJwt({ sub: dbUser.id, email, tv });
      const userObj = buildSessionUser(dbUser.id, email, {
        paymentsRole,
        arRole: loginState?.arRole || paymentsRole,
        pgRole: loginState?.pgRole || paymentsRole,
        ugRole: loginState?.ugRole || paymentsRole
      });
      res.setHeader('Set-Cookie', buildSessionCookie(token, req));
      return sendJson(res, 200, {
        session: cookieOnly
          ? { cookie_auth: true, user: userObj }
          : { access_token: token, user: userObj }
      });
    }

    if (action === 'sso_issue') {
      const user = await getAuthUser(req, db);
      if (!user || !user.isActive || user.role === 'none' || user.role === 'deactivated') {
        return sendJson(res, 401, { error: 'Authentication required.' });
      }
      const target = String(body.target || 'ar').trim().toLowerCase() || 'ar';
      // This app only hands sessions to Finance A/R.
      if (target !== 'ar') {
        return sendJson(res, 400, { error: 'Unknown handoff target.' });
      }
      if (roleLevel(user.arRole || user.ar_role || user.role) < 1) {
        return sendJson(res, 403, {
          error: 'Your account does not have access to Finance A/R. Contact an administrator.'
        });
      }
      await ensureSsoTicketsTable(db);
      const rawTicket = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(rawTicket).digest('hex');
      await withDbRetry(() => db.batch([
        { sql: "DELETE FROM sso_tickets WHERE expires_at < datetime('now')", args: [] },
        {
          sql: `INSERT INTO sso_tickets (token_hash, user_id, email, tv, target, expires_at)
                VALUES (?, ?, ?, ?, ?, datetime('now', '+120 seconds'))`,
          args: [tokenHash, String(user.id), user.email, Number(user.tokenVersion || 0), target]
        }
      ], 'write'));
      const targetUrl = String(process.env.AR_APP_URL || 'https://finance-a-r.vercel.app')
        .trim()
        .replace(/\/+$/, '');
      return sendJson(res, 200, { ticket: rawTicket, target_url: targetUrl });
    }

    if (action === 'sso_peek' || action === 'sso_exchange') {
      // Tickets are 256-bit random values, so this only keeps a client from hammering the table.
      const ipWait = await reserveAttempt(db, [{ key: `sso_ip:${clientIp(req)}`, max: SSO_MAX_PER_IP }]);
      if (ipWait > 0) {
        res.setHeader('Retry-After', String(ipWait));
        return sendJson(res, 429, { error: 'Too many sign-in handoffs. Try again later.' });
      }
    }

    if (action === 'sso_peek') {
      // Says whose ticket this is without using it up, so a browser that is already signed in
      // as someone else can ask before switching accounts (a handoff link from another person
      // must not silently replace the session).
      const rawTicket = String(body.ticket || '').trim();
      if (!rawTicket) {
        return sendJson(res, 401, { error: 'Invalid or expired SSO handoff ticket.' });
      }
      await ensureSsoTicketsTable(db);
      const tokenHash = crypto.createHash('sha256').update(rawTicket).digest('hex');
      const peekRes = await withDbRetry(() => db.execute({
        sql: `SELECT email FROM sso_tickets
              WHERE token_hash = ? AND target = 'fawry' AND expires_at >= datetime('now') LIMIT 1`,
        args: [tokenHash]
      }));
      if (!peekRes.rows.length) {
        return sendJson(res, 401, { error: 'Invalid or expired SSO handoff ticket.' });
      }
      return sendJson(res, 200, { email: String(peekRes.rows[0].email).trim().toLowerCase() });
    }

    if (action === 'sso_exchange') {
      const rawTicket = String(body.ticket || '').trim();
      if (!rawTicket) {
        return sendJson(res, 401, { error: 'Invalid or expired SSO handoff ticket.' });
      }

      let payload = null;
      await ensureSsoTicketsTable(db);
      const tokenHash = crypto.createHash('sha256').update(rawTicket).digest('hex');
      const ticketRes = await withDbRetry(() => db.execute({
        sql: `DELETE FROM sso_tickets
              WHERE token_hash = ? AND target = 'fawry' AND expires_at >= datetime('now')
              RETURNING user_id, email, tv, target`,
        args: [tokenHash]
      }));
      if (ticketRes.rows.length > 0) {
        const row = ticketRes.rows[0];
        payload = {
          sub: String(row.user_id),
          email: String(row.email).trim().toLowerCase(),
          tv: Number(row.tv || 0)
        };
      }

      if (!payload) {
        return sendJson(res, 401, { error: 'Invalid or expired SSO handoff ticket.' });
      }
      const email = String(payload.email || '').trim().toLowerCase();
      clearRoleCache(email);
      const login = await withDbRetry(() => getLoginAndRoleState(db, email));
      if (!login || login.id !== String(payload.sub || '') || Number(login.tv || 0) !== Number(payload.tv || 0)) {
        return sendJson(res, 401, { error: 'SSO session is no longer valid.' });
      }

      const isPrimary = email === PRIMARY_ADMIN_EMAIL;
      const isActive = isPrimary ? true : Boolean(login.hasRoleRow && login.isActive);
      const paymentsRole = isPrimary ? 'admin' : (login.hasRoleRow ? (login.paymentsRole || 'none') : 'none');

      if (login.hasRoleRow && !isActive) {
        return sendJson(res, 403, { error: 'Your account has been deactivated. Contact an administrator.' });
      }
      if (!login.hasRoleRow && !isPrimary) {
        return sendJson(res, 403, { error: 'Your account does not have an assigned role yet. Contact an administrator.' });
      }
      if (paymentsRole === 'none') {
        return sendJson(res, 403, {
          error: 'Your account has access to Finance A/R only and does not have access to Student Payments Database. Contact an administrator.'
        });
      }

      await withDbRetry(() => db.execute({
        sql: "UPDATE app_users SET last_sign_in_at = datetime('now') WHERE id = ?",
        args: [login.id]
      })).catch(() => {});

      const token = createJwt({ sub: login.id, email, tv: login.tv || 0 });
      const userObj = buildSessionUser(login.id, email, {
        paymentsRole,
        arRole: login.arRole || paymentsRole,
        pgRole: login.pgRole || paymentsRole,
        ugRole: login.ugRole || paymentsRole
      });
      res.setHeader('Set-Cookie', buildSessionCookie(token, req));
      return sendJson(res, 200, {
        session: cookieOnly
          ? { cookie_auth: true, user: userObj }
          : { access_token: token, user: userObj }
      });
    }

    if (action === 'change_password') {
      const user = await getAuthUser(req, db);
      if (!user || !user.isActive || user.role === 'none' || user.role === 'deactivated') {
        return sendJson(res, 401, { error: 'Authentication required.' });
      }
      const currentPassword = String(body.currentPassword || '');
      const newPassword = String(body.newPassword || '');
      if (newPassword.length < 8) {
        return sendJson(res, 400, { error: 'New password must be at least 8 characters.' });
      }
      if (newPassword === currentPassword) {
        return sendJson(res, 400, { error: 'New password must be different from your current password.' });
      }

      const throttleKeys = attemptKeys(user.email, clientIp(req));
      const wait = await reserveAttempt(db, throttleKeys);
      if (wait > 0) {
        res.setHeader('Retry-After', String(wait));
        return sendJson(res, 429, { error: 'Too many failed password attempts. Try again later.' });
      }

      const userRes = await withDbRetry(() => db.execute({
        sql: 'SELECT id, password_hash FROM app_users WHERE LOWER(TRIM(email)) = ? LIMIT 1',
        args: [user.email]
      }));
      if (!userRes.rows.length || !(await verifyPassword(currentPassword, userRes.rows[0].password_hash))) {
        return sendJson(res, 401, { error: 'Current password is incorrect.' });
      }
      if (wait !== null) await releaseAttempt(db, throttleKeys);

      const newHash = await hashPasswordAsync(newPassword);
      await withDbRetry(() => db.execute({
        sql: 'UPDATE app_users SET password_hash = ? WHERE id = ?',
        args: [newHash, userRes.rows[0].id]
      }));
      // Sign out every other session, then hand this one a fresh token.
      await bumpTokenVersion(db, user.email);
      clearRoleCache(user.email);
      const tv = await getTokenVersion(db, user.email);
      const token = createJwt({ sub: userRes.rows[0].id, email: user.email, tv: tv || 0 });
      const userObj = buildSessionUser(userRes.rows[0].id, user.email, user);
      res.setHeader('Set-Cookie', buildSessionCookie(token, req));
      return sendJson(res, 200, {
        ok: true,
        session: cookieOnly
          ? { cookie_auth: true, user: userObj }
          : { access_token: token, user: userObj }
      });
    }

    if (action === 'admin_create_user') {
      const actor = await getAuthUser(req, db);
      if (!actor || !actor.isActive || actor.role !== 'admin') {
        return sendJson(res, 403, { error: 'Access denied: admin role required.' });
      }
      const targetEmail = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      const hasExplicitPay = body.payments_role !== undefined && body.payments_role !== null;
      const paymentsRole = String(hasExplicitPay ? body.payments_role : (body.role || 'viewer')).trim().toLowerCase();
      const rawPg = body.pg_role !== undefined && body.pg_role !== null && String(body.pg_role).trim() !== ''
        ? String(body.pg_role).trim().toLowerCase()
        : null;
      const rawUg = body.ug_role !== undefined && body.ug_role !== null && String(body.ug_role).trim() !== ''
        ? String(body.ug_role).trim().toLowerCase()
        : null;
      const rawAr = body.ar_role !== undefined && body.ar_role !== null && String(body.ar_role).trim() !== ''
        ? String(body.ar_role).trim().toLowerCase()
        : null;

      if (!targetEmail || !targetEmail.includes('@')) {
        return sendJson(res, 400, { error: 'Valid email is required.' });
      }
      if (password.length < 8) {
        return sendJson(res, 400, { error: 'Password must be at least 8 characters.' });
      }
      if (!APP_ROLES.includes(paymentsRole)) {
        return sendJson(res, 400, { error: 'Invalid role.' });
      }
      for (const optRole of [rawPg, rawUg, rawAr]) {
        if (optRole !== null && !APP_ROLES.includes(optRole)) {
          return sendJson(res, 400, { error: 'Invalid A/R role.' });
        }
      }
      if (refusePrimaryAdminTarget(res, actor, targetEmail)) return;

      // Preserve existing cross-app A/R roles when not explicitly provided
      const existingRoleRow = await withDbRetry(() => getLoginAndRoleState(db, targetEmail)).catch(() => null);
      const arDefault = rawAr ?? (paymentsRole === 'none' ? 'none' : paymentsRole);
      const effPg = rawPg ?? (rawAr !== null ? rawAr : (existingRoleRow?.pgRole ?? arDefault));
      const effUg = rawUg ?? (rawAr !== null ? rawAr : (existingRoleRow?.ugRole ?? arDefault));
      const effAr = rawAr ?? (roleLevel(effPg) >= roleLevel(effUg) ? effPg : effUg);

      if (paymentsRole === 'none' && effAr === 'none') {
        return sendJson(res, 400, { error: 'Assign at least one app role (Payments, PG A/R, or UG A/R).' });
      }
      const legacyRole = computeLegacyRole(paymentsRole, effAr);

      const existing = await getTokenVersion(db, targetEmail);
      // "Create" over an existing login also sets its password and reactivates it.
      const rawRoleRow = await readUserRoleRow(db, targetEmail);
      const denial = userManagementDenial(
        actor,
        appRolesOf(targetEmail, rawRoleRow),
        { payments: paymentsRole, pg: effPg, ug: effUg },
        { credentials: existing !== null || Boolean(rawRoleRow) }
      );
      if (denial) return sendJson(res, 403, { error: denial });

      const id = crypto.randomUUID();
      const hash = await hashPasswordAsync(password);
      const userStmt = {
        sql: `INSERT INTO app_users (id, email, password_hash)
              VALUES (?, ?, ?)
              ON CONFLICT(email) DO UPDATE SET password_hash = excluded.password_hash`,
        args: [id, targetEmail, hash]
      };
      try {
        await withDbRetry(() => db.batch([
          userStmt,
          {
            sql: `INSERT INTO user_roles (email, role, ar_role, pg_role, ug_role, payments_role, is_active, updated_by, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?, 1, ?, datetime('now'))
                  ON CONFLICT(email) DO UPDATE SET
                    role = excluded.role,
                    ar_role = COALESCE(?, user_roles.ar_role, excluded.ar_role),
                    pg_role = COALESCE(?, user_roles.pg_role, excluded.pg_role),
                    ug_role = COALESCE(?, user_roles.ug_role, excluded.ug_role),
                    payments_role = excluded.payments_role,
                    is_active = 1,
                    updated_by = excluded.updated_by,
                    updated_at = datetime('now')`,
            args: [
              targetEmail, legacyRole, effAr, effPg, effUg, paymentsRole, actor.email,
              rawAr ?? (rawPg !== null || rawUg !== null ? effAr : null),
              rawPg,
              rawUg
            ]
          }
        ], 'write'));
      } catch (err) {
        if (!isMissingColumnError(err)) throw err;
        await withDbRetry(() => db.batch([
          userStmt,
          {
            sql: `INSERT INTO user_roles (email, role, is_active, updated_by, updated_at)
                  VALUES (?, ?, 1, ?, datetime('now'))
                  ON CONFLICT(email) DO UPDATE SET role = excluded.role, is_active = 1, updated_by = excluded.updated_by, updated_at = datetime('now')`,
            args: [targetEmail, VALID_ROLES.includes(legacyRole) ? legacyRole : 'viewer', actor.email]
          }
        ], 'write'));
      }
      // Overwriting an existing login's password: its old sessions must not survive.
      if (existing !== null) await bumpTokenVersion(db, targetEmail);
      clearRoleCache(targetEmail);
      return sendJson(res, 200, {
        ok: true,
        email: targetEmail,
        role: paymentsRole,
        payments_role: paymentsRole,
        ar_role: effAr,
        pg_role: effPg,
        ug_role: effUg
      });
    }

    if (action === 'admin_reset_password') {
      const actor = await getAuthUser(req, db);
      if (!actor || !actor.isActive || actor.role !== 'admin') {
        return sendJson(res, 403, { error: 'Access denied: admin role required.' });
      }
      const targetEmail = String(body.email || '').trim().toLowerCase();
      const newPassword = String(body.newPassword || '');
      if (!targetEmail || newPassword.length < 8) {
        return sendJson(res, 400, { error: 'Valid email and password (8+ chars) are required.' });
      }
      if (refusePrimaryAdminTarget(res, actor, targetEmail)) return;
      const targetRoles = appRolesOf(targetEmail, await readUserRoleRow(db, targetEmail));
      const denial = userManagementDenial(actor, targetRoles, targetRoles, { credentials: true });
      if (denial) return sendJson(res, 403, { error: denial });
      const hash = await hashPasswordAsync(newPassword);
      const resUpd = await withDbRetry(() => db.execute({
        sql: 'UPDATE app_users SET password_hash = ? WHERE LOWER(TRIM(email)) = ?',
        args: [hash, targetEmail]
      }));
      if (resUpd.rowsAffected === 0) {
        await withDbRetry(() => db.execute({
          sql: 'INSERT INTO app_users (id, email, password_hash) VALUES (?, ?, ?)',
          args: [crypto.randomUUID(), targetEmail, hash]
        }));
      } else {
        await bumpTokenVersion(db, targetEmail);
      }
      clearRoleCache(targetEmail);
      return sendJson(res, 200, { ok: true });
    }

    if (action === 'forgot_password') {
      const email = String(body.email || '').trim().toLowerCase();
      if (!email || !email.includes('@')) {
        return sendJson(res, 400, { error: 'Please enter a valid email address.' });
      }
      if (!isResetEmailConfigured()) {
        return sendJson(res, 503, {
          error: 'Password reset email is not configured yet. Please contact your administrator to reset your password.'
        });
      }

      const genericMsg = 'If an active account exists for that email, a password reset link has been sent. Please check your inbox.';
      // Every request counts (atomically) per IP; per email, requests beyond the limit get the
      // same generic answer without another email being sent.
      const ipWait = await reserveAttempt(db, [{ key: `reset_ip:${clientIp(req)}`, max: RESET_MAX_PER_IP }]);
      if (ipWait > 0) {
        res.setHeader('Retry-After', String(ipWait));
        return sendJson(res, 429, { error: 'Too many password reset requests. Try again later.' });
      }
      const emailWait = await reserveAttempt(db, [{ key: `reset_email:${email}`, max: RESET_MAX_PER_EMAIL }]);
      if (emailWait > 0) {
        return sendJson(res, 200, { ok: true, message: genericMsg });
      }

      const login = await withDbRetry(() => getLoginAndRoleState(db, email));
      let shouldSend = false;
      if (login) {
        if (email === PRIMARY_ADMIN_EMAIL) {
          shouldSend = true;
        } else if (login.hasRoleRow && login.isActive !== 0 && login.isActive !== false) {
          const eff = resolveEffectiveAppRoles(login);
          shouldSend = roleLevel(eff.paymentsRole) > 0 || roleLevel(eff.arRole) > 0;
        }
      }

      if (shouldSend) {
        await ensurePasswordResetTable(db);
        const rawToken = crypto.randomBytes(32).toString('hex');
        const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
        await withDbRetry(() => db.batch([
          { sql: "DELETE FROM password_reset_tokens WHERE expires_at < datetime('now')", args: [] },
          { sql: 'DELETE FROM password_reset_tokens WHERE LOWER(TRIM(email)) = ?', args: [email] },
          {
            sql: `INSERT INTO password_reset_tokens (token_hash, user_id, email, expires_at)
                  VALUES (?, ?, ?, datetime('now', '+15 minutes'))`,
            args: [tokenHash, String(login.id), email]
          }
        ], 'write'));

        const baseUrl = resolveFawryAppBaseUrl();
        const resetUrl = `${baseUrl}/#reset=${rawToken}`;
        try {
          await sendResetEmail({ to: email, resetUrl });
        } catch (sendErr) {
          console.error('[api/auth] forgot_password send failed:', sendErr?.message || sendErr);
          return sendJson(res, 502, {
            error: 'Failed to send password reset email. Please try again later or contact an administrator.'
          });
        }
      }

      return sendJson(res, 200, { ok: true, message: genericMsg });
    }

    if (action === 'reset_password') {
      const rawToken = String(body.token || '').trim();
      const newPassword = String(body.newPassword || '');
      if (!rawToken) {
        return sendJson(res, 400, { error: 'This password reset link is invalid or has expired. Please request a new one.' });
      }
      if (newPassword.length < 8) {
        return sendJson(res, 400, { error: 'New password must be at least 8 characters.' });
      }

      await ensurePasswordResetTable(db);
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      const tokenRes = await withDbRetry(() => db.execute({
        sql: `SELECT user_id, email
              FROM password_reset_tokens
              WHERE token_hash = ? AND expires_at >= datetime('now')
              LIMIT 1`,
        args: [tokenHash]
      }));
      if (!tokenRes.rows.length) {
        return sendJson(res, 400, { error: 'This password reset link is invalid or has expired. Please request a new one.' });
      }

      const row = tokenRes.rows[0];
      const delRes = await withDbRetry(() => db.execute({
        sql: 'DELETE FROM password_reset_tokens WHERE token_hash = ?',
        args: [tokenHash]
      }));
      if ((delRes.rowsAffected ?? 1) === 0) {
        return sendJson(res, 400, { error: 'This password reset link is invalid or has expired. Please request a new one.' });
      }

      const email = String(row.email || '').trim().toLowerCase();
      const login = await withDbRetry(() => getLoginAndRoleState(db, email));
      if (!login || login.id !== String(row.user_id || '')) {
        return sendJson(res, 400, { error: 'This password reset link is invalid or has expired. Please request a new one.' });
      }

      const active = email === PRIMARY_ADMIN_EMAIL || (login.hasRoleRow && login.isActive !== 0 && login.isActive !== false);
      if (!active) {
        return sendJson(res, 403, { error: 'Your account has been deactivated. Contact an administrator.' });
      }

      const newHash = await hashPasswordAsync(newPassword);
      await withDbRetry(() => db.execute({
        sql: 'UPDATE app_users SET password_hash = ? WHERE id = ?',
        args: [newHash, login.id]
      }));
      await bumpTokenVersion(db, email);
      clearRoleCache(email);

      return sendJson(res, 200, {
        ok: true,
        message: 'Your password has been reset. You can now sign in with your new password.'
      });
    }

    return sendJson(res, 400, { error: 'Unknown auth action.' });
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) {
      return sendServerError(res, err, 'api/auth');
    }
    return sendJson(res, status, { error: err.message || 'Authentication error' });
  }
}

