// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { describe, test, expect, beforeAll } from 'vitest';
import { createClient } from '@libsql/client';
import { setDbClient } from '../api/_lib/db.js';
import {
  createSsoTicket,
  getSsoSecret,
  hashPassword,
  SSO_PURPOSE,
  verifyJwt,
  verifySsoTicket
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

  test('legacy HS256 JWT fallback still works and rejects expired, wrong-target, and revoked tv', async () => {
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
    expect((await callAuth({ action: 'sso_exchange', ticket: validJwt })).status).toBe(200);

    const wrongTarget = createSsoTicket({ id: accountantId, email: 'acct@nu.edu.eg', tokenVersion: 0 }, 'ar');
    expect(verifySsoTicket(wrongTarget, 'fawry')).toBeNull();
    expect((await callAuth({ action: 'sso_exchange', ticket: wrongTarget })).status).toBe(401);

    await callAuth({ action: 'logout' }, accountantToken);
    const staleTv = signCustomTicket({
      purpose: SSO_PURPOSE,
      sub: accountantId,
      email: 'acct@nu.edu.eg',
      tv: 0,
      from: 'ar',
      to: 'fawry',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 45
    });
    expect((await callAuth({ action: 'sso_exchange', ticket: staleTv })).status).toBe(401);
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
});
