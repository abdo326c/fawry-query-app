// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import nodemailer from 'nodemailer';
import { describe, test, expect, beforeAll, vi } from 'vitest';
import { createClient } from '@libsql/client';
import { setDbClient } from '../api/_lib/db.js';
import {
  createBridgeToken,
  deriveSsoSecret,
  getSsoSecret,
  hashPassword,
  SSO_PURPOSE,
  verifyJwt
} from '../api/_lib/auth.js';
import authHandler from '../api/auth.js';
import queryHandler from '../api/query.js';

const schemaSql = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'turso', 'schema.sql'), 'utf8');

async function callAuth(body, token = null) {
  let out = '';
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const res = {
    statusCode: 200,
    setHeader() {},
    end(chunk) { out = chunk || ''; }
  };
  await authHandler({ method: 'POST', headers, body }, res);
  return { status: res.statusCode, body: JSON.parse(out || '{}') };
}

async function callQuery(body, token = null) {
  let out = '';
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const res = {
    statusCode: 200,
    setHeader() {},
    end(chunk) { out = chunk || ''; }
  };
  await queryHandler({ method: 'POST', headers, body }, res);
  return { status: res.statusCode, body: JSON.parse(out || '{}') };
}

function signCustomTicket(payload, secret = getSsoSecret()) {
  const b64u = (str) => Buffer.from(str).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  const h = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const b = b64u(JSON.stringify(payload));
  const sig = b64u(crypto.createHmac('sha256', secret).update(`${h}.${b}`).digest());
  return `${h}.${b}.${sig}`;
}

describe('SSO handoff tickets', () => {
  let db;
  let adminToken;
  let adminId;
  let accountantId;
  let accountantToken;

  beforeAll(async () => {
    process.env.SSO_HANDOFF_SECRET = 'shared-test-sso-secret';
    process.env.AR_APP_URL = 'https://finance-a-r.vercel.app';
    db = createClient({ url: ':memory:' });
    setDbClient(db);
    await db.executeMultiple(schemaSql);

    adminId = crypto.randomUUID();
    await db.execute({
      sql: 'INSERT INTO app_users (id, email, password_hash) VALUES (?, ?, ?)',
      args: [adminId, 'ammahmoud@nu.edu.eg', hashPassword('OwnerPass123!')]
    });
    const adminLogin = await callAuth({ action: 'login', email: 'ammahmoud@nu.edu.eg', password: 'OwnerPass123!' });
    adminToken = adminLogin.body.session.access_token;

    await callAuth({ action: 'admin_create_user', email: 'acct@nu.edu.eg', password: 'AcctPass123!', role: 'accountant' }, adminToken);
    const acctLogin = await callAuth({ action: 'login', email: 'acct@nu.edu.eg', password: 'AcctPass123!' });
    accountantToken = acctLogin.body.session.access_token;
    accountantId = acctLogin.body.session.user.id;
  });

  test('sso_issue stores a one-time hashed ticket in sso_tickets and rejects use as session JWT', async () => {
    const unauth = await callAuth({ action: 'sso_issue', target: 'ar' });
    expect(unauth.status).toBe(401);

    const issued = await callAuth({ action: 'sso_issue', target: 'ar' }, accountantToken);
    expect(issued.status).toBe(200);
    expect(issued.body.target_url).toBe('https://finance-a-r.vercel.app');
    expect(issued.body.ticket).toMatch(/^[a-f0-9]{64}$/);

    const tokenHash = crypto.createHash('sha256').update(issued.body.ticket).digest('hex');
    const stored = await db.execute({ sql: 'SELECT email, target FROM sso_tickets WHERE token_hash = ?', args: [tokenHash] });
    expect(stored.rows.length).toBe(1);
    expect(stored.rows[0].email).toBe('acct@nu.edu.eg');
    expect(stored.rows[0].target).toBe('ar');

    // Ticket cannot be used as a session JWT
    expect(verifyJwt(issued.body.ticket)).toBeNull();
    const abuseAsSession = await callAuth({ action: 'session' }, issued.body.ticket);
    expect(abuseAsSession.status).toBe(200);
    expect(abuseAsSession.body.session).toBeNull();
  });

  test('sso_exchange consumes DB-backed ticket once and rejects replay, wrong target, and expired rows', async () => {
    const rawTicket = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawTicket).digest('hex');
    await db.execute({
      sql: "INSERT INTO sso_tickets (token_hash, user_id, email, tv, target, expires_at) VALUES (?, ?, ?, 0, 'fawry', datetime('now', '+120 seconds'))",
      args: [tokenHash, accountantId, 'acct@nu.edu.eg']
    });

    const exch = await callAuth({ action: 'sso_exchange', ticket: rawTicket });
    expect(exch.status).toBe(200);
    expect(exch.body.session.user.email).toBe('acct@nu.edu.eg');
    expect(exch.body.session.user.role).toBe('accountant');

    // Replay must fail (one-time use)
    const replay = await callAuth({ action: 'sso_exchange', ticket: rawTicket });
    expect(replay.status).toBe(401);

    // Wrong target ('ar') must fail
    const wrongTarget = await callAuth({ action: 'sso_issue', target: 'ar' }, accountantToken);
    expect((await callAuth({ action: 'sso_exchange', ticket: wrongTarget.body.ticket })).status).toBe(401);

    // Expired DB ticket must fail
    const expTicket = crypto.randomBytes(32).toString('hex');
    const expHash = crypto.createHash('sha256').update(expTicket).digest('hex');
    await db.execute({
      sql: "INSERT INTO sso_tickets (token_hash, user_id, email, tv, target, expires_at) VALUES (?, ?, ?, 0, 'fawry', datetime('now', '-10 seconds'))",
      args: [expHash, accountantId, 'acct@nu.edu.eg']
    });
    expect((await callAuth({ action: 'sso_exchange', ticket: expTicket })).status).toBe(401);
  });

  test('signed JWT tickets are no longer accepted (only one-time DB tickets are)', async () => {
    const validJwt = signCustomTicket({
      purpose: SSO_PURPOSE,
      sub: accountantId,
      email: 'acct@nu.edu.eg',
      tv: 0,
      from: 'ar',
      to: 'fawry',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 45
    });
    expect((await callAuth({ action: 'sso_exchange', ticket: validJwt })).status).toBe(401);
  });

  test('a DB ticket issued before a logout (old token version) is refused', async () => {
    const login = await callAuth({ action: 'login', email: 'acct@nu.edu.eg', password: 'AcctPass123!' });
    const tv = Number(JSON.parse(Buffer.from(login.body.session.access_token.split('.')[1], 'base64url')).tv);
    const raw = crypto.randomBytes(32).toString('hex');
    await db.execute({
      sql: "INSERT INTO sso_tickets (token_hash, user_id, email, tv, target, expires_at) VALUES (?, ?, 'acct@nu.edu.eg', ?, 'fawry', datetime('now', '+120 seconds'))",
      args: [crypto.createHash('sha256').update(raw).digest('hex'), accountantId, tv]
    });
    await callAuth({ action: 'logout' }, login.body.session.access_token);
    expect((await callAuth({ action: 'sso_exchange', ticket: raw })).status).toBe(401);
    accountantToken = (await callAuth({ action: 'login', email: 'acct@nu.edu.eg', password: 'AcctPass123!' })).body.session.access_token;
  });

  test('sso_issue only hands off to Finance A/R', async () => {
    const res = await callAuth({ action: 'sso_issue', target: 'evil' }, accountantToken);
    expect(res.status).toBe(400);
  });

  test('sso_peek names the ticket owner without using the ticket up', async () => {
    const raw = crypto.randomBytes(32).toString('hex');
    await db.execute({
      sql: "INSERT INTO sso_tickets (token_hash, user_id, email, tv, target, expires_at) VALUES (?, ?, 'acct@nu.edu.eg', 0, 'fawry', datetime('now', '+120 seconds'))",
      args: [crypto.createHash('sha256').update(raw).digest('hex'), accountantId]
    });
    const peek = await callAuth({ action: 'sso_peek', ticket: raw });
    expect(peek).toEqual({ status: 200, body: { email: 'acct@nu.edu.eg' } });
    expect((await callAuth({ action: 'sso_peek', ticket: raw })).status).toBe(200);
    expect((await callAuth({ action: 'sso_peek', ticket: 'nope' })).status).toBe(401);
    // A ticket meant for Finance A/R is not visible here
    const forAr = await callAuth({ action: 'sso_issue', target: 'ar' }, accountantToken);
    expect((await callAuth({ action: 'sso_peek', ticket: forAr.body.ticket })).status).toBe(401);
  });

  test('tokens signed for a purpose (bridge tokens) never pass as a session', async () => {
    const bridge = createBridgeToken({ id: accountantId, email: 'acct@nu.edu.eg', tokenVersion: 0 }, 'fawry-bridge-360', 60);
    expect(JSON.parse(Buffer.from(bridge.split('.')[1], 'base64url')).aud).toBe('ar-api');
    expect(verifyJwt(bridge)).toBeNull();
    // Even when signed with the session key
    const sameKey = signCustomTicket({ purpose: 'fawry-bridge-360', sub: accountantId, email: 'acct@nu.edu.eg', tv: 0,
      exp: Math.floor(Date.now() / 1000) + 60 }, process.env.JWT_SECRET || 'fawry-local-dev-jwt-secret-change-in-prod');
    expect(verifyJwt(sameKey)).toBeNull();
    expect((await callAuth({ action: 'session' }, sameKey)).body.session).toBeNull();
  });

  test('the handoff key is derived from the JWT secret when SSO_HANDOFF_SECRET is unset (same vector as Finance A/R)', () => {
    expect(deriveSsoSecret('test-secret')).toBe('3c236ec745d4afaabfe9af4300c5cfc917a2886eca62c7b96c039815283ea60d');
    const saved = process.env.SSO_HANDOFF_SECRET;
    delete process.env.SSO_HANDOFF_SECRET;
    try {
      const jwtSecret = process.env.JWT_SECRET || 'fawry-local-dev-jwt-secret-change-in-prod';
      expect(getSsoSecret()).toBe(deriveSsoSecret(jwtSecret));
      expect(getSsoSecret()).not.toBe(jwtSecret);
    } finally {
      process.env.SSO_HANDOFF_SECRET = saved;
    }
  });

  test('per-app dissected roles enforce isolation between Payments and Finance A/R', async () => {
    // 1. Finance A/R-only accountant (payments_role='none', ar_role='accountant')
    const createArOnly = await callAuth({
      action: 'admin_create_user',
      email: 'aronly@nu.edu.eg',
      password: 'ArOnlyPass123!',
      payments_role: 'none',
      ar_role: 'accountant'
    }, adminToken);
    expect(createArOnly.status).toBe(200);

    // Blocked from Fawry login & SSO exchange
    const arLogin = await callAuth({ action: 'login', email: 'aronly@nu.edu.eg', password: 'ArOnlyPass123!' });
    expect(arLogin.status).toBe(403);
    expect(String(arLogin.body.error || '').toLowerCase()).toContain('finance a/r only');

    const arRow = await db.execute({ sql: "SELECT id FROM app_users WHERE email = 'aronly@nu.edu.eg'", args: [] });
    const ticketFawry = crypto.randomBytes(32).toString('hex');
    const hashFawry = crypto.createHash('sha256').update(ticketFawry).digest('hex');
    await db.execute({
      sql: "INSERT INTO sso_tickets (token_hash, user_id, email, tv, target, expires_at) VALUES (?, ?, 'aronly@nu.edu.eg', 0, 'fawry', datetime('now', '+120 seconds'))",
      args: [hashFawry, String(arRow.rows[0].id)]
    });
    expect((await callAuth({ action: 'sso_exchange', ticket: ticketFawry })).status).toBe(403);

    // 2. Payments-only accountant (payments_role='accountant', ar_role='none')
    const createPayOnly = await callAuth({
      action: 'admin_create_user',
      email: 'payonly@nu.edu.eg',
      password: 'PayOnlyPass123!',
      payments_role: 'accountant',
      ar_role: 'none'
    }, adminToken);
    expect(createPayOnly.status).toBe(200);

    const payLogin = await callAuth({ action: 'login', email: 'payonly@nu.edu.eg', password: 'PayOnlyPass123!' });
    expect(payLogin.status).toBe(200);
    expect(payLogin.body.session.user.role).toBe('accountant');
    expect(payLogin.body.session.user.paymentsRole).toBe('accountant');
    expect(payLogin.body.session.user.arRole).toBe('none');

    // Cannot issue SSO ticket to Finance A/R
    const ssoDenied = await callAuth({ action: 'sso_issue', target: 'ar' }, payLogin.body.session.access_token);
    expect(ssoDenied.status).toBe(403);

    // 3. Split-role user (payments_role='viewer', ar_role='accountant')
    const createSplit = await callAuth({
      action: 'admin_create_user',
      email: 'split@nu.edu.eg',
      password: 'SplitPass123!',
      payments_role: 'viewer',
      ar_role: 'accountant'
    }, adminToken);
    expect(createSplit.status).toBe(200);

    const splitLogin = await callAuth({ action: 'login', email: 'split@nu.edu.eg', password: 'SplitPass123!' });
    expect(splitLogin.status).toBe(200);
    expect(splitLogin.body.session.user.role).toBe('viewer');
    expect(splitLogin.body.session.user.paymentsRole).toBe('viewer');
    expect(splitLogin.body.session.user.arRole).toBe('accountant');
    const splitTok = splitLogin.body.session.access_token;

    // Can issue SSO ticket to A/R, but rejected on operator write in Fawry Query
    expect((await callAuth({ action: 'sso_issue', target: 'ar' }, splitTok)).status).toBe(200);
    const writeBlocked = await callQuery({
      table: 'student_master',
      operation: 'insert',
      values: { student_id: '2026999', full_name: 'Blocked' }
    }, splitTok);
    expect(writeBlocked.status).toBe(403);

    // 4. Legacy row with NULL per-app columns inherits `role` cleanly
    const legId = crypto.randomUUID();
    await db.execute({
      sql: 'INSERT INTO app_users (id, email, password_hash) VALUES (?, ?, ?)',
      args: [legId, 'legacy@nu.edu.eg', hashPassword('LegacyPass123!')]
    });
    await db.execute({
      sql: "INSERT INTO user_roles (email, role, is_active) VALUES ('legacy@nu.edu.eg', 'operator', 1)"
    });
    const legLogin = await callAuth({ action: 'login', email: 'legacy@nu.edu.eg', password: 'LegacyPass123!' });
    expect(legLogin.status).toBe(200);
    expect(legLogin.body.session.user.role).toBe('operator');
    expect(legLogin.body.session.user.paymentsRole).toBe('operator');
    expect(legLogin.body.session.user.arRole).toBe('operator');

    // 5. Updating user_roles via /api/query revokes split user's token immediately
    const qUpd = await callQuery({
      table: 'user_roles',
      operation: 'upsert',
      onConflict: 'email',
      values: { email: 'split@nu.edu.eg', payments_role: 'none', ar_role: 'accountant', is_active: true }
    }, adminToken);
    expect(qUpd.status).toBe(200);
    const afterRevoke = await callQuery({ table: 'transactions', operation: 'select', limit: 1 }, splitTok);
    expect(afterRevoke.status).toBe(401);
  });

  test('self-service email password reset works via Resend, revokes sessions, and rejects replay', async () => {
    const prevKey = process.env.RESEND_API_KEY;
    const prevSmtpHost = process.env.SMTP_HOST;
    const prevUrl = process.env.FAWRY_APP_URL;
    const origFetch = globalThis.fetch;

    try {
      delete process.env.RESEND_API_KEY;
      delete process.env.SMTP_HOST;
      const unconf = await callAuth({ action: 'forgot_password', email: 'acct@nu.edu.eg' });
      expect(unconf.status).toBe(503);

      // Re-login acct@nu.edu.eg cleanly
      const acctSignIn = await callAuth({ action: 'login', email: 'acct@nu.edu.eg', password: 'AcctPass123!' });
      expect(acctSignIn.status).toBe(200);
      const oldTok = acctSignIn.body.session.access_token;

      process.env.RESEND_API_KEY = 're_test_fawry_123';
      process.env.FAWRY_APP_URL = 'https://fawry-query-app.vercel.app';
      const sent = [];
      globalThis.fetch = async (url, init) => {
        sent.push({ url, body: JSON.parse(init?.body || '{}') });
        return { ok: true, status: 200, async text() { return '{"id":"email_1"}'; } };
      };

      // Unknown email returns 200 with zero emails sent
      const unk = await callAuth({ action: 'forgot_password', email: 'missing@nu.edu.eg' });
      expect(unk.status).toBe(200);
      expect(sent.length).toBe(0);

      // Active account receives #reset=<64hex> email
      const okReq = await callAuth({ action: 'forgot_password', email: 'acct@nu.edu.eg' });
      expect(okReq.status).toBe(200);
      expect(sent.length).toBe(1);
      expect(sent[0].url).toBe('https://api.resend.com/emails');
      expect(sent[0].body.to).toEqual(['acct@nu.edu.eg']);
      const match = String(sent[0].body.text || '').match(/#reset=([a-f0-9]{64})/);
      expect(match).not.toBeNull();
      const rawToken = match[1];

      // Confirm reset updates password, revokes prior session, and blocks replay
      const badLen = await callAuth({ action: 'reset_password', token: rawToken, newPassword: 'short' });
      expect(badLen.status).toBe(400);

      const resetRes = await callAuth({ action: 'reset_password', token: rawToken, newPassword: 'AcctResetPass99!' });
      expect(resetRes.status).toBe(200);

      expect((await callQuery({ table: 'transactions', operation: 'select', limit: 1 }, oldTok)).status).toBe(401);
      expect((await callAuth({ action: 'login', email: 'acct@nu.edu.eg', password: 'AcctPass123!' })).status).toBe(401);
      expect((await callAuth({ action: 'login', email: 'acct@nu.edu.eg', password: 'AcctResetPass99!' })).status).toBe(200);
      expect((await callAuth({ action: 'reset_password', token: rawToken, newPassword: 'ReplayPass99!' })).status).toBe(400);
    } finally {
      globalThis.fetch = origFetch;
      if (prevKey === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = prevKey;
      if (prevSmtpHost === undefined) delete process.env.SMTP_HOST;
      else process.env.SMTP_HOST = prevSmtpHost;
      if (prevUrl === undefined) delete process.env.FAWRY_APP_URL;
      else process.env.FAWRY_APP_URL = prevUrl;
    }
  });

  test('self-service email password reset works via Gmail SMTP fallback', async () => {
    const prevKey = process.env.RESEND_API_KEY;
    const prevHost = process.env.SMTP_HOST;
    const prevPort = process.env.SMTP_PORT;
    const prevUser = process.env.SMTP_USER;
    const prevPass = process.env.SMTP_PASS;
    const prevFrom = process.env.RESET_EMAIL_FROM;
    const prevUrl = process.env.FAWRY_APP_URL;

    const sent = [];
    const transportSpy = vi.spyOn(nodemailer, 'createTransport').mockImplementation(() => ({
      async sendMail(mail) {
        sent.push(mail);
        return { messageId: 'smtp-test-1' };
      }
    }));

    try {
      delete process.env.RESEND_API_KEY;
      process.env.SMTP_HOST = 'smtp.gmail.com';
      process.env.SMTP_PORT = '587';
      process.env.SMTP_USER = 'financenoreply9@gmail.com';
      process.env.SMTP_PASS = 'test-app-password';
      process.env.RESET_EMAIL_FROM = 'NU Finance <financenoreply9@gmail.com>';
      process.env.FAWRY_APP_URL = 'https://fawry-query-app.vercel.app';

      const res = await callAuth({ action: 'forgot_password', email: 'legacy@nu.edu.eg' });
      expect(res.status).toBe(200);
      expect(transportSpy).toHaveBeenCalledWith({
        host: 'smtp.gmail.com',
        port: 587,
        secure: false,
        auth: { user: 'financenoreply9@gmail.com', pass: 'test-app-password' }
      });
      expect(sent.length).toBe(1);
      expect(sent[0].from).toBe('NU Finance <financenoreply9@gmail.com>');
      expect(sent[0].to).toBe('legacy@nu.edu.eg');
      const match = String(sent[0].text || '').match(/#reset=([a-f0-9]{64})/);
      expect(match).not.toBeNull();
    } finally {
      transportSpy.mockRestore();
      if (prevKey === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = prevKey;
      if (prevHost === undefined) delete process.env.SMTP_HOST;
      else process.env.SMTP_HOST = prevHost;
      if (prevPort === undefined) delete process.env.SMTP_PORT;
      else process.env.SMTP_PORT = prevPort;
      if (prevUser === undefined) delete process.env.SMTP_USER;
      else process.env.SMTP_USER = prevUser;
      if (prevPass === undefined) delete process.env.SMTP_PASS;
      else process.env.SMTP_PASS = prevPass;
      if (prevFrom === undefined) delete process.env.RESET_EMAIL_FROM;
      else process.env.RESET_EMAIL_FROM = prevFrom;
      if (prevUrl === undefined) delete process.env.FAWRY_APP_URL;
      else process.env.FAWRY_APP_URL = prevUrl;
    }
  });
});
