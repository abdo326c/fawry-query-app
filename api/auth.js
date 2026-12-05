import crypto from 'node:crypto';
import nodemailer from 'nodemailer';
import { getDb, readJsonBody, sendJson, sendServerError, withDbRetry } from './_lib/db.js';
import {
  buildSessionCookie,
  bumpTokenVersion,
  createJwt,
  ensureAppRoleColumns,
  getAuthUser,
  getLoginAndRoleState,
  getTokenVersion,
  hashPasswordAsync,
  isLegacyBcryptHash,
  PRIMARY_ADMIN_EMAIL,
  resolveEffectiveAppRoles,
  verifyPassword,
  verifySsoTicket
} from './_lib/auth.js';
import { computeLegacyRole, normalizeAppRole, roleLevel, VALID_APP_ROLES } from './_lib/rbac.js';

// Login throttling: failed attempts per email and per client IP in a sliding 15-minute window.
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_MAX_FAILURES_PER_EMAIL = 5;
export const LOGIN_MAX_FAILURES_PER_IP = 20;
export const RESET_MAX_PER_EMAIL = 3;
export const RESET_MAX_PER_IP = 10;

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

function resolveFawryAppBaseUrl(req) {
  const envUrl = String(process.env.FAWRY_APP_URL || '').trim().replace(/\/+$/, '');
  if (envUrl) return envUrl;
  const origin = String(req?.headers?.origin || '').trim().replace(/\/+$/, '');
  if (origin && /^https?:\/\//i.test(origin)) return origin;
  const host = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '').split(',')[0].trim();
  if (host) {
    const proto = String(req?.headers?.['x-forwarded-proto'] || 'https').split(',')[0].trim();
    return `${proto}://${host}`;
  }
  return 'https://fawry-query-app.vercel.app';
}

function isResetEmailConfigured() {
  return Boolean(
    String(process.env.RESEND_API_KEY || '').trim() ||
    String(process.env.SMTP_HOST || '').trim()
  );
}

async function sendResetEmail({ to, resetUrl }) {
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
    `<p style="margin: 24px 0;"><a href="${resetUrl}" style="display: inline-block; background: #ea580c; color: #ffffff; text-decoration: none; font-weight: 600; padding: 12px 22px; border-radius: 8px;">Reset Password</a></p>`,
    '<p style="margin: 0 0 10px; font-size: 13px; color: #475569;">This link expires in <strong>15 minutes</strong> and can only be used once. All active sessions will be signed out after resetting.</p>',
    `<p style="margin: 0; font-size: 12px; color: #64748b;">If the button does not work, copy and paste this link into your browser:<br/><span style="word-break: break-all;">${resetUrl}</span></p>`,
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

/** Client IP: first hop of x-forwarded-for (set by the Vercel edge), else the socket address. */
export function clientIp(req) {
  const xff = req.headers?.['x-forwarded-for'];
  const first = String(Array.isArray(xff) ? xff[0] : (xff || '')).split(',')[0].trim();
  return first || String(req.headers?.['x-real-ip'] || req.socket?.remoteAddress || 'unknown').trim();
}

function isMissingTableError(err) {
  return /no such table/i.test(String(err?.message || ''));
}

/** Returns seconds until the key may try again, or 0 if it is not locked. */
function lockSecondsLeft(row, max, now) {
  if (!row) return 0;
  const lockedUntil = row.locked_until ? Date.parse(row.locked_until) : NaN;
  if (Number.isFinite(lockedUntil) && lockedUntil > now) return Math.ceil((lockedUntil - now) / 1000);
  const windowStart = Date.parse(row.window_start);
  if (Number.isFinite(windowStart) && now - windowStart < LOGIN_WINDOW_MS && Number(row.count) >= max) {
    return Math.ceil((windowStart + LOGIN_WINDOW_MS - now) / 1000);
  }
  return 0;
}

async function readAttempts(db, keys) {
  const res = await withDbRetry(() => db.execute({
    sql: `SELECT key, count, window_start, locked_until FROM login_attempts WHERE key IN (${keys.map(() => '?').join(', ')})`,
    args: keys
  }));
  return new Map(res.rows.map(r => [r.key, r]));
}

async function recordFailure(db, entries, now) {
  const stmts = entries.map(({ key, max, row }) => {
    const windowStart = row ? Date.parse(row.window_start) : NaN;
    const inWindow = Number.isFinite(windowStart) && now - windowStart < LOGIN_WINDOW_MS;
    const start = inWindow ? windowStart : now;
    const count = inWindow ? Number(row.count || 0) + 1 : 1;
    const lockedUntil = count >= max ? new Date(start + LOGIN_WINDOW_MS).toISOString() : null;
    return {
      sql: `INSERT INTO login_attempts (key, count, window_start, locked_until) VALUES (?, ?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET count = excluded.count, window_start = excluded.window_start, locked_until = excluded.locked_until`,
      args: [key, count, new Date(start).toISOString(), lockedUntil]
    };
  });
  await withDbRetry(() => db.batch(stmts, 'write'));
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
      if (!user || !user.isActive || user.role === 'none') {
        return sendJson(res, 200, { session: null });
      }
      if (cookieOnly) {
        return sendJson(res, 200, {
          session: {
            cookie_auth: true,
            user: {
              id: user.id,
              email: user.email,
              role: user.role,
              paymentsRole: user.paymentsRole,
              arRole: user.arRole
            }
          }
        });
      }
      const authHeader = req.headers?.authorization || req.headers?.Authorization || '';
      const token = String(authHeader).replace(/^Bearer\s+/i, '').trim();
      return sendJson(res, 200, {
        session: {
          access_token: token,
          user: {
            id: user.id,
            email: user.email,
            role: user.role,
            paymentsRole: user.paymentsRole,
            arRole: user.arRole
          }
        }
      });
    }

    if (action === 'logout') {
      // Revokes every outstanding token of this login (all devices), not just this one.
      const user = await getAuthUser(req, db);
      if (user) await bumpTokenVersion(db, user.email);
      res.setHeader('Set-Cookie', buildSessionCookie('', req, { clear: true }));
      return sendJson(res, 200, { ok: true });
    }

    if (action === 'login') {
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!email || !password) {
        return sendJson(res, 400, { error: 'Email and password are required.' });
      }

      const now = Date.now();
      const emailKey = `email:${email}`;
      const ipKey = `ip:${clientIp(req)}`;
      let attempts = null;
      try {
        attempts = await readAttempts(db, [emailKey, ipKey]);
      } catch (err) {
        // Fail open only while the table has not been migrated yet (deploy ordering).
        if (!isMissingTableError(err)) throw err;
        console.error('[auth] login_attempts table missing; run scripts/turso_setup.mjs to enable login throttling.');
      }
      if (attempts) {
        const wait = Math.max(
          lockSecondsLeft(attempts.get(emailKey), LOGIN_MAX_FAILURES_PER_EMAIL, now),
          lockSecondsLeft(attempts.get(ipKey), LOGIN_MAX_FAILURES_PER_IP, now)
        );
        if (wait > 0) {
          res.setHeader('Retry-After', String(wait));
          return sendJson(res, 429, { error: 'Too many failed sign-in attempts. Try again later.' });
        }
      }

      const userRes = await withDbRetry(() => db.execute({
        sql: 'SELECT id, email, password_hash FROM app_users WHERE LOWER(TRIM(email)) = ? LIMIT 1',
        args: [email]
      }));

      // Unknown email still runs a full (dummy) scrypt verify so timing does not reveal accounts.
      const passwordOk = await verifyPassword(password, userRes.rows[0]?.password_hash || null);
      if (!userRes.rows.length || !passwordOk) {
        if (attempts) {
          await recordFailure(db, [
            { key: emailKey, max: LOGIN_MAX_FAILURES_PER_EMAIL, row: attempts.get(emailKey) },
            { key: ipKey, max: LOGIN_MAX_FAILURES_PER_IP, row: attempts.get(ipKey) }
          ], now);
        }
        return sendJson(res, 401, { error: 'Invalid login credentials.' });
      }
      if (attempts && attempts.has(emailKey)) {
        // Only the email counter resets: one valid account must not let an IP clear its own
        // counter between guesses at other accounts.
        await withDbRetry(() => db.execute({ sql: 'DELETE FROM login_attempts WHERE key = ?', args: [emailKey] })).catch(() => {});
      }

      const dbUser = userRes.rows[0];
      let role = 'none';
      let paymentsRole = 'none';
      let arRole = 'none';
      let isActive = false;

      if (email === PRIMARY_ADMIN_EMAIL) {
        role = 'admin';
        paymentsRole = 'admin';
        arRole = 'admin';
        isActive = true;
      } else {
        let roleRes;
        try {
          roleRes = await withDbRetry(() => db.execute({
            sql: 'SELECT role, payments_role, ar_role, is_active FROM user_roles WHERE LOWER(TRIM(email)) = ? LIMIT 1',
            args: [email]
          }));
        } catch (roleErr) {
          if (!/no such column/i.test(String(roleErr?.message || ''))) throw roleErr;
          roleRes = await withDbRetry(() => db.execute({
            sql: 'SELECT role, is_active FROM user_roles WHERE LOWER(TRIM(email)) = ? LIMIT 1',
            args: [email]
          }));
        }
        if (roleRes.rows.length) {
          const rr = roleRes.rows[0];
          isActive = rr.is_active !== 0 && rr.is_active !== false;
          if (!isActive) {
            role = 'deactivated';
            paymentsRole = 'deactivated';
            arRole = 'deactivated';
          } else {
            const eff = resolveEffectiveAppRoles({
              role: rr.role,
              paymentsRole: rr.payments_role,
              arRole: rr.ar_role
            });
            paymentsRole = eff.paymentsRole;
            arRole = eff.arRole;
            role = paymentsRole;
          }
        }
      }

      if (!isActive || role === 'deactivated') {
        return sendJson(res, 403, { error: 'Your account has been deactivated. Contact an administrator.' });
      }
      if (roleLevel(paymentsRole) === 0) {
        const msg = roleLevel(arRole) > 0
          ? 'Your account has access to Finance A/R only and does not have access to Student Payments Database. Contact an administrator.'
          : 'Your account does not have an assigned role yet. Contact an administrator.';
        return sendJson(res, 403, { error: msg });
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

      const tv = await withDbRetry(() => getTokenVersion(db, email));
      const token = createJwt({ sub: dbUser.id, email, tv: tv || 0 });
      res.setHeader('Set-Cookie', buildSessionCookie(token, req));
      return sendJson(res, 200, {
        session: cookieOnly
          ? { cookie_auth: true, user: { id: dbUser.id, email, role, paymentsRole, arRole } }
          : { access_token: token, user: { id: dbUser.id, email, role, paymentsRole, arRole } }
      });
    }

    if (action === 'sso_issue') {
      const user = await getAuthUser(req, db);
      if (!user || !user.isActive || user.role === 'none' || user.role === 'deactivated') {
        return sendJson(res, 401, { error: 'Authentication required.' });
      }
      const target = String(body.target || 'ar').trim().toLowerCase() || 'ar';
      if (target === 'ar' && roleLevel(user.arRole) === 0) {
        return sendJson(res, 403, { error: 'Your account does not have access to Finance A/R. Contact an administrator.' });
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

    if (action === 'sso_exchange') {
      const rawTicket = String(body.ticket || '').trim();
      if (!rawTicket) {
        return sendJson(res, 401, { error: 'Invalid or expired SSO handoff ticket.' });
      }

      let payload = null;
      await ensureSsoTicketsTable(db);
      const tokenHash = crypto.createHash('sha256').update(rawTicket).digest('hex');
      const ticketRes = await withDbRetry(() => db.execute({
        sql: `SELECT user_id, email, tv, target
              FROM sso_tickets
              WHERE token_hash = ? AND target = 'fawry' AND expires_at >= datetime('now')
              LIMIT 1`,
        args: [tokenHash]
      }));
      if (ticketRes.rows.length > 0) {
        const delRes = await withDbRetry(() => db.execute({
          sql: 'DELETE FROM sso_tickets WHERE token_hash = ?',
          args: [tokenHash]
        }));
        if ((delRes.rowsAffected ?? 1) > 0) {
          const row = ticketRes.rows[0];
          payload = {
            sub: String(row.user_id),
            email: String(row.email).trim().toLowerCase(),
            tv: Number(row.tv || 0)
          };
        }
      } else if (rawTicket.split('.').length === 3) {
        // Backward-compatible HS256 JWT fallback during rolling deploys
        payload = verifySsoTicket(rawTicket, 'fawry');
      }

      if (!payload) {
        return sendJson(res, 401, { error: 'Invalid or expired SSO handoff ticket.' });
      }
      const email = String(payload.email || '').trim().toLowerCase();
      const login = await withDbRetry(() => getLoginAndRoleState(db, email));
      if (!login || login.id !== String(payload.sub || '') || Number(login.tv || 0) !== Number(payload.tv || 0)) {
        return sendJson(res, 401, { error: 'SSO session is no longer valid.' });
      }

      let role = 'none';
      let paymentsRole = 'none';
      let arRole = 'none';
      let isActive = false;
      if (email === PRIMARY_ADMIN_EMAIL) {
        role = 'admin';
        paymentsRole = 'admin';
        arRole = 'admin';
        isActive = true;
      } else if (login.hasRoleRow) {
        isActive = login.isActive !== 0 && login.isActive !== false;
        if (!isActive) {
          role = 'deactivated';
          paymentsRole = 'deactivated';
          arRole = 'deactivated';
        } else {
          const eff = resolveEffectiveAppRoles(login);
          paymentsRole = eff.paymentsRole;
          arRole = eff.arRole;
          role = paymentsRole;
        }
      }

      if (!isActive || role === 'deactivated') {
        return sendJson(res, 403, { error: 'Your account has been deactivated. Contact an administrator.' });
      }
      if (roleLevel(paymentsRole) === 0) {
        const msg = roleLevel(arRole) > 0
          ? 'Your account has access to Finance A/R only and does not have access to Student Payments Database. Contact an administrator.'
          : 'Your account does not have an assigned role yet. Contact an administrator.';
        return sendJson(res, 403, { error: msg });
      }

      await withDbRetry(() => db.execute({
        sql: "UPDATE app_users SET last_sign_in_at = datetime('now') WHERE id = ?",
        args: [login.id]
      })).catch(() => {});

      const token = createJwt({ sub: login.id, email, tv: login.tv || 0 });
      res.setHeader('Set-Cookie', buildSessionCookie(token, req));
      return sendJson(res, 200, {
        session: cookieOnly
          ? { cookie_auth: true, user: { id: login.id, email, role, paymentsRole, arRole } }
          : { access_token: token, user: { id: login.id, email, role, paymentsRole, arRole } }
      });
    }

    if (action === 'change_password') {
      const user = await getAuthUser(req, db);
      if (!user || !user.isActive) {
        return sendJson(res, 401, { error: 'Authentication required.' });
      }
      const currentPassword = String(body.currentPassword || '');
      const newPassword = String(body.newPassword || '');
      if (newPassword.length < 8) {
        return sendJson(res, 400, { error: 'New password must be at least 8 characters.' });
      }

      const userRes = await withDbRetry(() => db.execute({
        sql: 'SELECT id, password_hash FROM app_users WHERE LOWER(TRIM(email)) = ? LIMIT 1',
        args: [user.email]
      }));
      if (!userRes.rows.length || !(await verifyPassword(currentPassword, userRes.rows[0].password_hash))) {
        return sendJson(res, 401, { error: 'Current password is incorrect.' });
      }

      const newHash = await hashPasswordAsync(newPassword);
      await withDbRetry(() => db.execute({
        sql: 'UPDATE app_users SET password_hash = ? WHERE id = ?',
        args: [newHash, userRes.rows[0].id]
      }));
      // Sign out every other session, then hand this one a fresh token.
      await bumpTokenVersion(db, user.email);
      const tv = await getTokenVersion(db, user.email);
      const token = createJwt({ sub: userRes.rows[0].id, email: user.email, tv: tv || 0 });
      res.setHeader('Set-Cookie', buildSessionCookie(token, req));
      return sendJson(res, 200, {
        ok: true,
        session: cookieOnly
          ? {
              cookie_auth: true,
              user: { id: userRes.rows[0].id, email: user.email, role: user.role, paymentsRole: user.paymentsRole, arRole: user.arRole }
            }
          : {
              access_token: token,
              user: { id: userRes.rows[0].id, email: user.email, role: user.role, paymentsRole: user.paymentsRole, arRole: user.arRole }
            }
      });
    }

    if (action === 'admin_create_user') {
      const actor = await getAuthUser(req, db);
      if (!actor || !actor.isActive || actor.role !== 'admin') {
        return sendJson(res, 403, { error: 'Access denied: admin role required.' });
      }
      const targetEmail = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      const fallbackRole = normalizeAppRole(body.role ?? 'viewer', '');
      const rawPay = body.payments_role !== undefined ? body.payments_role : fallbackRole;
      const rawAr = body.ar_role !== undefined ? body.ar_role : fallbackRole;
      const paymentsRole = normalizeAppRole(rawPay, '');
      const arRole = normalizeAppRole(rawAr, '');
      if (!targetEmail || !targetEmail.includes('@')) {
        return sendJson(res, 400, { error: 'Valid email is required.' });
      }
      if (password.length < 8) {
        return sendJson(res, 400, { error: 'Password must be at least 8 characters.' });
      }
      if (!VALID_APP_ROLES.includes(paymentsRole) || !VALID_APP_ROLES.includes(arRole)) {
        return sendJson(res, 400, { error: 'Invalid role.' });
      }
      if (paymentsRole === 'none' && arRole === 'none') {
        return sendJson(res, 400, { error: 'Assign at least one app role (Payments or Finance A/R).' });
      }
      if (refusePrimaryAdminTarget(res, actor, targetEmail)) return;

      await ensureAppRoleColumns(db);
      const legacyRole = computeLegacyRole(paymentsRole, arRole);
      const id = crypto.randomUUID();
      const hash = await hashPasswordAsync(password);
      const existing = await getTokenVersion(db, targetEmail);
      const stmts = [
        {
          sql: `INSERT INTO app_users (id, email, password_hash)
                VALUES (?, ?, ?)
                ON CONFLICT(email) DO UPDATE SET password_hash = excluded.password_hash`,
          args: [id, targetEmail, hash]
        },
        {
          sql: `INSERT INTO user_roles (email, role, payments_role, ar_role, is_active, updated_by, updated_at)
                VALUES (?, ?, ?, ?, 1, ?, datetime('now'))
                ON CONFLICT(email) DO UPDATE SET
                    role = excluded.role,
                    payments_role = excluded.payments_role,
                    ar_role = excluded.ar_role,
                    is_active = 1,
                    updated_by = excluded.updated_by,
                    updated_at = datetime('now')`,
          args: [targetEmail, legacyRole, paymentsRole, arRole, actor.email]
        }
      ];
      await withDbRetry(() => db.batch(stmts, 'write'));
      // Overwriting an existing login's password: its old sessions must not survive.
      if (existing !== null) await bumpTokenVersion(db, targetEmail);
      return sendJson(res, 200, {
        ok: true,
        email: targetEmail,
        role: paymentsRole,
        payments_role: paymentsRole,
        ar_role: arRole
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
      const now = Date.now();
      const emailKey = `reset_email:${email}`;
      const ipKey = `reset_ip:${clientIp(req)}`;
      let attempts = null;
      try {
        attempts = await readAttempts(db, [emailKey, ipKey]);
      } catch (err) {
        if (!isMissingTableError(err)) throw err;
      }
      if (attempts) {
        const ipWait = lockSecondsLeft(attempts.get(ipKey), RESET_MAX_PER_IP, now);
        if (ipWait > 0) {
          res.setHeader('Retry-After', String(ipWait));
          return sendJson(res, 429, { error: 'Too many password reset requests. Try again later.' });
        }
        const emailWait = lockSecondsLeft(attempts.get(emailKey), RESET_MAX_PER_EMAIL, now);
        if (emailWait > 0) {
          return sendJson(res, 200, { ok: true, message: genericMsg });
        }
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

        const baseUrl = resolveFawryAppBaseUrl(req);
        const resetUrl = `${baseUrl}/#reset=${rawToken}`;
        try {
          await sendResetEmail({ to: email, resetUrl });
        } catch (sendErr) {
          console.error('[api/auth] forgot_password send failed:', sendErr?.message || sendErr);
          return sendJson(res, 502, {
            error: 'Failed to send password reset email. Please try again later or contact an administrator.'
          });
        }

        if (attempts) {
          await recordFailure(db, [
            { key: emailKey, max: RESET_MAX_PER_EMAIL, row: attempts.get(emailKey) },
            { key: ipKey, max: RESET_MAX_PER_IP, row: attempts.get(ipKey) }
          ], now).catch(() => {});
        }
      } else if (attempts) {
        await recordFailure(db, [
          { key: ipKey, max: RESET_MAX_PER_IP, row: attempts.get(ipKey) }
        ], now).catch(() => {});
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

