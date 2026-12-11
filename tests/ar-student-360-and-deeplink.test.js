// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { describe, test, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { createClient } from '@libsql/client';
import { setDbClient } from '../api/_lib/db.js';
import { createBridgeToken, getSsoSecret, hashPassword } from '../api/_lib/auth.js';
import authHandler from '../api/auth.js';
import student360Handler from '../api/ar-student-360.js';

const schemaSql = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'turso', 'schema.sql'), 'utf8');

async function callJsonApi(handler, { method = 'POST', url = '/api/ar-student-360', body = null, token = null, query = {} } = {}) {
  let out = '';
  const headers = {};
  const res = {
    statusCode: 200,
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    end(chunk) { out = chunk || ''; }
  };
  const reqHeaders = {};
  if (token) reqHeaders.authorization = `Bearer ${token}`;
  await handler({ method, url, query, headers: reqHeaders, body }, res);
  return { status: res.statusCode, body: JSON.parse(out || '{}'), headers };
}

describe('Unified Student 360 proxy & cross-app receipt deep-link', () => {
  let db;
  let adminToken;
  let payOnlyToken;
  const origFetch = globalThis.fetch;

  beforeAll(async () => {
    db = createClient({ url: ':memory:' });
    setDbClient(db);
    await db.executeMultiple(schemaSql);
    await db.execute({
      sql: 'INSERT INTO app_users (id, email, password_hash) VALUES (?, ?, ?)',
      args: [crypto.randomUUID(), 'ammahmoud@nu.edu.eg', hashPassword('OwnerPass123!')]
    });
    const loginRes = await callJsonApi(authHandler, {
      method: 'POST',
      url: '/api/auth',
      body: { action: 'login', email: 'ammahmoud@nu.edu.eg', password: 'OwnerPass123!' }
    });
    adminToken = loginRes.body.session.access_token;

    const payOnlyId = crypto.randomUUID();
    await db.batch([
      {
        sql: 'INSERT INTO app_users (id, email, password_hash, token_version) VALUES (?, ?, ?, 0)',
        args: [payOnlyId, 'payonly@nu.edu.eg', hashPassword('PayOnlyPass123!')]
      },
      {
        sql: "INSERT INTO user_roles (email, role, ar_role, pg_role, ug_role, payments_role, is_active) VALUES (?, 'viewer', 'none', 'none', 'none', 'viewer', 1)",
        args: ['payonly@nu.edu.eg']
      }
    ], 'write');
    const payRes = await callJsonApi(authHandler, {
      method: 'POST',
      url: '/api/auth',
      body: { action: 'login', email: 'payonly@nu.edu.eg', password: 'PayOnlyPass123!' }
    });
    payOnlyToken = payRes.body.session.access_token;
  });

  beforeEach(() => {
    process.env.AR_API_URL = 'https://ar.example.test';
    process.env.AR_ORIGIN_SECRET = 'origin-test-secret';
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
    delete process.env.AR_ORIGIN_SECRET;
  });

  test('enforces auth (401), ar_role (403), and numeric student_id (400)', async () => {
    const r401 = await callJsonApi(student360Handler, { method: 'GET', url: '/api/ar-student-360?student_id=261002969' });
    expect(r401.status).toBe(401);

    const r403 = await callJsonApi(student360Handler, {
      method: 'GET',
      url: '/api/ar-student-360?student_id=261002969',
      token: payOnlyToken
    });
    expect(r403.status).toBe(403);

    const r400 = await callJsonApi(student360Handler, {
      method: 'POST',
      body: { student_id: 'abc-invalid' },
      token: adminToken
    });
    expect(r400.status).toBe(400);
  });

  test('signs X-Fawry-Bridge-Token, proxies Student 360 payload, and degrades gracefully on failure', async () => {
    let seenUrl = '';
    let seenHeaders = {};
    globalThis.fetch = vi.fn(async (url, opts) => {
      seenUrl = String(url);
      seenHeaders = opts?.headers || {};
      return new Response(JSON.stringify({
        found_in_ar: true,
        student_id: 261002969,
        workspace: 'pg',
        module_level: 'PG',
        academic_status: 'Registered',
        financial_status: 'Financial Hold',
        is_financial_hold: true,
        balances: [{ currency: 'EGP', balance: 15000 }]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const ok = await callJsonApi(student360Handler, {
      method: 'POST',
      body: { student_id: '261002969' },
      token: adminToken
    });
    expect(ok.status).toBe(200);
    expect(ok.body.available).toBe(true);
    expect(ok.body.workspace).toBe('pg');
    expect(ok.body.is_financial_hold).toBe(true);
    expect(seenUrl).toBe('https://ar.example.test/api/explorer/student-360/261002969');
    expect(seenHeaders['X-Origin-Secret']).toBe('origin-test-secret');

    // Verify signed HS256 bridge token with getSsoSecret()
    const token = seenHeaders['X-Fawry-Bridge-Token'];
    expect(typeof token).toBe('string');
    const [hdrB64, bodyB64, sig] = token.split('.');
    const expectedSig = crypto
      .createHmac('sha256', getSsoSecret())
      .update(`${hdrB64}.${bodyB64}`)
      .digest('base64')
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');
    expect(sig).toBe(expectedSig);
    const claims = JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf8'));
    expect(claims.purpose).toBe('fawry-bridge-360');
    expect(claims.email).toBe('ammahmoud@nu.edu.eg');

    // Also validate createBridgeToken directly
    const minted = createBridgeToken({ id: 'u1', email: 'User@NU.edu.eg', tokenVersion: 3 });
    const mintedClaims = JSON.parse(Buffer.from(minted.split('.')[1], 'base64url').toString('utf8'));
    expect(mintedClaims.email).toBe('user@nu.edu.eg');
    expect(mintedClaims.tv).toBe(3);

    // Graceful degradation when A/R is unreachable
    globalThis.fetch = vi.fn(async () => {
      throw new Error('Upstream down');
    });
    const degraded = await callJsonApi(student360Handler, {
      method: 'GET',
      url: '/api/ar-student-360?student_id=261002969',
      token: adminToken
    });
    expect(degraded.status).toBe(200);
    expect(degraded.body.available).toBe(false);
  });

  test('app.js handles ?ref= deep-link on #transactions and #foreign-transactions', () => {
    const appSrc = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'app.js'), 'utf8');
    expect(appSrc).toContain("if (params.has('ref'))");
    expect(appSrc).toContain("} else if (tabId === 'foreign-transactions') {");
    expect(appSrc).toContain('this.openTransactionDetailsModal?.(ref)');
    expect(appSrc).toContain('tx._isArchived');
  });
});
