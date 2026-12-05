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

  test('sso_issue requires auth and returns a short-lived ticket not accepted as a session JWT', async () => {
    const unauth = await callAuth({ action: 'sso_issue', target: 'ar' });
    expect(unauth.status).toBe(401);

    const issued = await callAuth({ action: 'sso_issue', target: 'ar' }, accountantToken);
    expect(issued.status).toBe(200);
    expect(issued.body.target_url).toBe('https://finance-a-r.vercel.app');
    expect(typeof issued.body.ticket).toBe('string');

    // Ticket verifies for target 'ar', NOT 'fawry', and is rejected by regular verifyJwt
    const decoded = verifySsoTicket(issued.body.ticket, 'ar');
    expect(decoded.email).toBe('acct@nu.edu.eg');
    expect(verifySsoTicket(issued.body.ticket, 'fawry')).toBeNull();
    expect(verifyJwt(issued.body.ticket)).toBeNull();

    const abuseAsSession = await callAuth({ action: 'session' }, issued.body.ticket);
    expect(abuseAsSession.status).toBe(200);
    expect(abuseAsSession.body.session).toBeNull();
  });

  test('sso_exchange accepts a valid Finance A/R -> Fawry ticket and sets a real session', async () => {
    const incomingTicket = signCustomTicket({
      purpose: SSO_PURPOSE,
      sub: accountantId,
      email: 'acct@nu.edu.eg',
      tv: 0,
      from: 'ar',
      to: 'fawry',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 45
    });

    const exch = await callAuth({ action: 'sso_exchange', ticket: incomingTicket });
    expect(exch.status).toBe(200);
    expect(exch.body.session.user.email).toBe('acct@nu.edu.eg');
    expect(exch.body.session.user.role).toBe('accountant');
    expect(typeof exch.body.session.access_token).toBe('string');
  });

  test('sso_exchange rejects expired tickets, wrong target, and revoked token_version', async () => {
    const expired = signCustomTicket({
      purpose: SSO_PURPOSE,
      sub: accountantId,
      email: 'acct@nu.edu.eg',
      tv: 0,
      from: 'ar',
      to: 'fawry',
      iat: Math.floor(Date.now() / 1000) - 120,
      exp: Math.floor(Date.now() / 1000) - 10
    });
    expect((await callAuth({ action: 'sso_exchange', ticket: expired })).status).toBe(401);

    const wrongTarget = createSsoTicket({ id: accountantId, email: 'acct@nu.edu.eg', tokenVersion: 0 }, 'ar');
    expect((await callAuth({ action: 'sso_exchange', ticket: wrongTarget })).status).toBe(401);

    // Logout bumps token_version -> old ticket must fail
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
});
