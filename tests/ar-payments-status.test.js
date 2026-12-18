// @vitest-environment node
// Posting status and A/R summary: this app forwards with a short-lived bridge token.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { describe, test, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { createClient } from '@libsql/client';
import { setDbClient } from '../api/_lib/db.js';
import { getSsoSecret, hashPassword } from '../api/_lib/auth.js';
import authHandler from '../api/auth.js';
import statusHandler, { BRIDGE_STATUS_PURPOSE } from '../api/ar-payments-status.js';

const schemaSql = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'turso', 'schema.sql'), 'utf8');

async function call(handler, { method = 'POST', body = null, token = null } = {}) {
  let out = '';
  const res = { statusCode: 200, setHeader() {}, end(chunk) { out = chunk || ''; } };
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  await handler({ method, url: '/api/ar-payments-status', query: {}, headers, body }, res);
  return { status: res.statusCode, body: JSON.parse(out || '{}') };
}

function bridgeClaims(token) {
  const [h, b, sig] = String(token).split('.');
  const expected = crypto.createHmac('sha256', getSsoSecret()).update(`${h}.${b}`).digest('base64url');
  expect(sig).toBe(expected);
  return JSON.parse(Buffer.from(b, 'base64url').toString('utf8'));
}

describe('A/R posting status proxy', () => {
  let ownerToken;
  let noArToken;
  const origFetch = globalThis.fetch;

  async function login(email, password) {
    const r = await call(authHandler, { body: { action: 'login', email, password } });
    return r.body.session.access_token;
  }

  beforeAll(async () => {
    const db = createClient({ url: ':memory:' });
    setDbClient(db);
    await db.executeMultiple(schemaSql);
    await db.execute({
      sql: 'INSERT INTO app_users (id, email, password_hash) VALUES (?, ?, ?)',
      args: [crypto.randomUUID(), 'ammahmoud@nu.edu.eg', hashPassword('OwnerPass123!')]
    });
    ownerToken = await login('ammahmoud@nu.edu.eg', 'OwnerPass123!');
    await db.batch([
      {
        sql: 'INSERT INTO app_users (id, email, password_hash, token_version) VALUES (?, ?, ?, 0)',
        args: [crypto.randomUUID(), 'payonly@nu.edu.eg', hashPassword('PayOnlyPass123!')]
      },
      {
        sql: "INSERT INTO user_roles (email, role, ar_role, pg_role, ug_role, payments_role, is_active) VALUES (?, 'operator', 'none', 'none', 'none', 'operator', 1)",
        args: ['payonly@nu.edu.eg']
      }
    ], 'write');
    noArToken = await login('payonly@nu.edu.eg', 'PayOnlyPass123!');
  });

  beforeEach(() => {
    process.env.AR_API_URL = 'https://ar.example.test';
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  test('requires sign-in, A/R access and a known action', async () => {
    expect((await call(statusHandler, { body: { action: 'summary' } })).status).toBe(401);
    expect((await call(statusHandler, { body: { action: 'summary' }, token: noArToken })).status).toBe(403);
    expect((await call(statusHandler, { body: { action: 'drop' }, token: ownerToken })).status).toBe(400);
    const many = Array.from({ length: 201 }, (_, i) => `R${i}`);
    expect((await call(statusHandler, { body: { action: 'posting-status', fawry_refs: many }, token: ownerToken })).status).toBe(413);
  });

  test('forwards cleaned references with a status bridge token', async () => {
    const seen = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({ fawry: { F1: { posted: true, workspace: 'pg', kind: 'linked' } }, bm: {} }), { status: 200 });
    });
    const r = await call(statusHandler, {
      body: { action: 'posting-status', fawry_refs: ['F1', ' F1 ', '', null], bm_refs: [] },
      token: ownerToken
    });
    expect(r.status).toBe(200);
    expect(r.body.available).toBe(true);
    expect(r.body.fawry.F1.posted).toBe(true);
    expect(seen[0].url).toBe('https://ar.example.test/api/payments-status/posting-status');
    expect(JSON.parse(seen[0].init.body)).toEqual({ fawry_refs: ['F1'], bm_refs: [] });
    const claims = bridgeClaims(seen[0].init.headers['X-Fawry-Bridge-Token']);
    expect(claims.purpose).toBe(BRIDGE_STATUS_PURPOSE);
    expect(claims.email).toBe('ammahmoud@nu.edu.eg');
  });

  test('reports A/R being down as available:false, not an error', async () => {
    globalThis.fetch = vi.fn(async () => { throw new TypeError('fetch failed'); });
    const down = await call(statusHandler, { body: { action: 'summary' }, token: ownerToken });
    expect(down.status).toBe(200);
    expect(down.body).toEqual({ available: false, error: 'Finance A/R is unavailable.' });

    globalThis.fetch = vi.fn(async () => new Response('{}', { status: 500 }));
    const broken = await call(statusHandler, { body: { action: 'summary' }, token: ownerToken });
    expect(broken.body.available).toBe(false);
  });
});
