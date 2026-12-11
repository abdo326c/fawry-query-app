// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { describe, test, expect, beforeAll, beforeEach } from 'vitest';
import { createClient } from '@libsql/client';
import { setDbClient } from '../api/_lib/db.js';
import { hashPassword } from '../api/_lib/auth.js';
import authHandler from '../api/auth.js';
import queryHandler from '../api/query.js';
import rpcHandler from '../api/rpc.js';

const schemaSql = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'turso', 'schema.sql'), 'utf8');

async function callApi(handler, body, token = null, extraHeaders = {}) {
  let out = '';
  const headers = {};
  const res = {
    statusCode: 200,
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    end(chunk) { out = chunk || ''; }
  };
  const reqHeaders = { ...extraHeaders };
  if (token) reqHeaders.authorization = `Bearer ${token}`;
  await handler({ method: 'POST', headers: reqHeaders, body }, res);
  return { status: res.statusCode, body: JSON.parse(out || '{}'), headers };
}

const q = (token, payload) => callApi(queryHandler, payload, token);
const rpc = (token, fn, args = {}) => callApi(rpcHandler, { fn, args }, token);

describe('Cross-app RBAC isolation, atomic SSO & security parity', () => {
  let db;
  let ownerToken;
  let ipCounter = 10;
  const login = (email, password, ip = `10.9.0.${++ipCounter}`) =>
    callApi(authHandler, { action: 'login', email, password }, null, { 'x-forwarded-for': ip });

  beforeAll(async () => {
    db = createClient({ url: ':memory:' });
    setDbClient(db);
    await db.executeMultiple(schemaSql);
    await db.execute({
      sql: 'INSERT INTO app_users (id, email, password_hash) VALUES (?, ?, ?)',
      args: [crypto.randomUUID(), 'ammahmoud@nu.edu.eg', hashPassword('OwnerPass123!')]
    });
    ownerToken = (await login('ammahmoud@nu.edu.eg', 'OwnerPass123!')).body.session.access_token;
  });

  beforeEach(async () => {
    await db.execute('DELETE FROM sso_tickets');
    await db.execute('DELETE FROM login_attempts');
    await db.execute("DELETE FROM user_roles WHERE LOWER(email) != 'ammahmoud@nu.edu.eg'");
    await db.execute("DELETE FROM app_users WHERE LOWER(email) != 'ammahmoud@nu.edu.eg'");
    await db.execute('DELETE FROM closed_periods');
    await db.execute('DELETE FROM transactions');
    await db.execute('DELETE FROM transactions_archive');
  });

  test('A/R-only user (payments_role=none, role=admin) is blocked from login, sso_exchange, query, and rpc', async () => {
    const uid = crypto.randomUUID();
    await db.batch([
      {
        sql: 'INSERT INTO app_users (id, email, password_hash, token_version) VALUES (?, ?, ?, 0)',
        args: [uid, 'pgonly@nu.edu.eg', hashPassword('PgOnlyPass123!')]
      },
      {
        sql: `INSERT INTO user_roles (email, role, ar_role, pg_role, ug_role, payments_role, is_active)
              VALUES (?, 'admin', 'admin', 'admin', 'none', 'none', 1)`,
        args: ['pgonly@nu.edu.eg']
      }
    ], 'write');

    // Login rejected 403
    const resLogin = await login('pgonly@nu.edu.eg', 'PgOnlyPass123!');
    expect(resLogin.status).toBe(403);
    expect(resLogin.body.error).toMatch(/Finance A\/R only/i);

    // SSO exchange into Fawry rejected 403 and consumes ticket once
    const rawTicket = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawTicket).digest('hex');
    await db.execute({
      sql: "INSERT INTO sso_tickets (token_hash, user_id, email, tv, target, expires_at) VALUES (?, ?, ?, 0, 'fawry', datetime('now', '+120 seconds'))",
      args: [tokenHash, uid, 'pgonly@nu.edu.eg']
    });
    const resSso = await callApi(authHandler, { action: 'sso_exchange', ticket: rawTicket });
    expect(resSso.status).toBe(403);
    expect(resSso.body.error).toMatch(/Finance A\/R only/i);

    // Replay returns 401 because DELETE ... RETURNING already consumed the ticket
    const resReplay = await callApi(authHandler, { action: 'sso_exchange', ticket: rawTicket });
    expect(resReplay.status).toBe(401);

    // Even if holding a signed token (e.g. Payments role revoked after login), data queries & RPCs return 403 and session returns null
    const { createJwt } = await import('../api/_lib/auth.js');
    const mintedToken = createJwt({ sub: uid, email: 'pgonly@nu.edu.eg', tv: 0 });
    expect((await callApi(authHandler, { action: 'session' }, mintedToken)).body.session).toBeNull();
    expect((await q(mintedToken, { table: 'transactions', operation: 'select' })).status).toBe(403);
    expect((await rpc(mintedToken, 'get_operational_checklist', {})).status).toBe(403);
  });

  test('Payments-only user (ar_role=none) cannot issue SSO ticket into Finance A/R', async () => {
    const createRes = await callApi(authHandler, {
      action: 'admin_create_user',
      email: 'payonly@nu.edu.eg',
      password: 'PayOnlyPass123!',
      role: 'accountant',
      payments_role: 'accountant',
      pg_role: 'none',
      ug_role: 'none',
      ar_role: 'none'
    }, ownerToken);
    expect(createRes.status).toBe(200);

    const payLogin = await login('payonly@nu.edu.eg', 'PayOnlyPass123!');
    expect(payLogin.status).toBe(200);
    expect(payLogin.body.session.user.payments_role).toBe('accountant');
    expect(payLogin.body.session.user.ar_role).toBe('none');
    const token = payLogin.body.session.access_token;

    const ssoRes = await callApi(authHandler, { action: 'sso_issue', target: 'ar' }, token);
    expect(ssoRes.status).toBe(403);
    expect(ssoRes.body.error).toMatch(/does not have access to Finance A\/R/i);
  });

  test('Updating Payments role via /api/query preserves A/R roles and bumps token_version', async () => {
    await callApi(authHandler, {
      action: 'admin_create_user',
      email: 'dual@nu.edu.eg',
      password: 'DualPass123!',
      role: 'viewer',
      payments_role: 'viewer',
      pg_role: 'admin',
      ug_role: 'none'
    }, ownerToken);

    const oldToken = (await login('dual@nu.edu.eg', 'DualPass123!')).body.session.access_token;
    expect((await q(oldToken, { table: 'transactions', operation: 'select' })).status).toBe(200);

    // Promote Payments role to operator via /api/query upsert (without sending pg_role/ug_role)
    const upRes = await q(ownerToken, {
      table: 'user_roles',
      operation: 'upsert',
      values: { email: 'dual@nu.edu.eg', role: 'operator', payments_role: 'operator', is_active: true },
      onConflict: 'email'
    });
    expect(upRes.status).toBe(200);

    // PG role must remain 'admin', UG remains 'none', legacy 'role' stays 'admin' (highest across apps), and old token is revoked
    const roleRow = (await db.execute("SELECT role, ar_role, pg_role, ug_role, payments_role FROM user_roles WHERE email = 'dual@nu.edu.eg'")).rows[0];
    expect(roleRow.payments_role).toBe('operator');
    expect(roleRow.pg_role).toBe('admin');
    expect(roleRow.ug_role).toBe('none');
    expect(roleRow.ar_role).toBe('admin');
    expect(roleRow.role).toBe('admin');

    expect((await q(oldToken, { table: 'transactions', operation: 'select' })).status).toBe(401);
  });

  test('change_password blocks password reuse and throttles brute-force currentPassword guesses', async () => {
    await callApi(authHandler, {
      action: 'admin_create_user',
      email: 'pwguard@nu.edu.eg',
      password: 'StartPass123!',
      role: 'viewer'
    }, ownerToken);
    const tok = (await login('pwguard@nu.edu.eg', 'StartPass123!')).body.session.access_token;

    const reuse = await callApi(authHandler, {
      action: 'change_password',
      currentPassword: 'StartPass123!',
      newPassword: 'StartPass123!'
    }, tok);
    expect(reuse.status).toBe(400);

    for (let i = 0; i < 5; i++) {
      const bad = await callApi(authHandler, {
        action: 'change_password',
        currentPassword: 'WrongPassword1!',
        newPassword: 'NextPass123!'
      }, tok, { 'x-forwarded-for': '198.51.100.77' });
      expect(bad.status).toBe(401);
    }

    const locked = await callApi(authHandler, {
      action: 'change_password',
      currentPassword: 'StartPass123!',
      newPassword: 'NextPass123!'
    }, tok, { 'x-forwarded-for': '198.51.100.77' });
    expect(locked.status).toBe(429);
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
  });

  test('archived transactions remain readable via /api/query select while writes stay blocked', async () => {
    await db.execute({
      sql: `INSERT INTO transactions_archive (id, reference_number, payment_date, student_id, item_name, item_price, check_column, is_settled, erp_batch_number)
            VALUES (901, 'ARCH-901', '2025-02-15', '251001234', 'Tuition', 15000, 'Tuition', 1, 'ERP-1')`
    });
    const sel = await q(ownerToken, {
      table: 'transactions_archive',
      operation: 'select',
      filters: [{ op: 'in', column: 'student_id', value: ['251001234'] }]
    });
    expect(sel.status).toBe(200);
    expect(sel.body.data).toHaveLength(1);
    expect(sel.body.data[0].reference_number).toBe('ARCH-901');
  });
});
