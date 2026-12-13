// @vitest-environment node
// Admin → Student Data Sync: this app only forwards an admin's request to Finance A/R
// with a short-lived bridge token; A/R reads and fixes both databases.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { describe, test, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { createClient } from '@libsql/client';
import { setDbClient } from '../api/_lib/db.js';
import { getSsoSecret, hashPassword } from '../api/_lib/auth.js';
import authHandler from '../api/auth.js';
import syncHandler, { BRIDGE_SYNC_PURPOSE } from '../api/ar-student-sync.js';

const schemaSql = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'turso', 'schema.sql'), 'utf8');

async function call(handler, { method = 'POST', body = null, token = null } = {}) {
  let out = '';
  const res = {
    statusCode: 200,
    setHeader() {},
    end(chunk) { out = chunk || ''; }
  };
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  await handler({ method, url: '/api/ar-student-sync', query: {}, headers, body }, res);
  return { status: res.statusCode, body: JSON.parse(out || '{}') };
}

function verifyBridge(token) {
  const [h, b, sig] = String(token).split('.');
  const expected = crypto.createHmac('sha256', getSsoSecret()).update(`${h}.${b}`).digest('base64url');
  expect(sig).toBe(expected);
  return JSON.parse(Buffer.from(b, 'base64url').toString('utf8'));
}

describe('Student Data Sync proxy to Finance A/R', () => {
  let adminToken;
  let viewerToken;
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
    adminToken = await login('ammahmoud@nu.edu.eg', 'OwnerPass123!');
    await db.batch([
      {
        sql: 'INSERT INTO app_users (id, email, password_hash, token_version) VALUES (?, ?, ?, 0)',
        args: [crypto.randomUUID(), 'viewer@nu.edu.eg', hashPassword('ViewerPass123!')]
      },
      {
        sql: "INSERT INTO user_roles (email, role, ar_role, pg_role, ug_role, payments_role, is_active) VALUES (?, 'viewer', 'admin', 'admin', 'admin', 'viewer', 1)",
        args: ['viewer@nu.edu.eg']
      }
    ], 'write');
    viewerToken = await login('viewer@nu.edu.eg', 'ViewerPass123!');
  });

  beforeEach(() => {
    process.env.AR_API_URL = 'https://ar.example.test';
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  test('requires sign-in, a Payments admin, a known action and a confirmed apply', async () => {
    expect((await call(syncHandler, { body: { action: 'check' } })).status).toBe(401);
    expect((await call(syncHandler, { body: { action: 'check' }, token: viewerToken })).status).toBe(403);
    expect((await call(syncHandler, { body: { action: 'drop' }, token: adminToken })).status).toBe(400);
    expect((await call(syncHandler, { body: { action: 'check', workspace: 'xx' }, token: adminToken })).status).toBe(400);
    expect((await call(syncHandler, { body: { action: 'apply' }, token: adminToken })).status).toBe(400);
    expect((await call(syncHandler, { method: 'GET', token: adminToken })).status).toBe(405);
  });

  test('check is forwarded with a sync-only bridge token', async () => {
    let seen;
    globalThis.fetch = vi.fn(async (url, opts) => {
      seen = { url, opts };
      return new Response(JSON.stringify({ total_rows: 2, rows: [] }), { status: 200 });
    });
    const r = await call(syncHandler, { body: { action: 'check', workspace: 'pg' }, token: adminToken });
    expect(r.status).toBe(200);
    expect(r.body.total_rows).toBe(2);
    expect(seen.url).toBe('https://ar.example.test/api/admin/student-sync/check?workspace=pg');
    expect(seen.opts.method).toBe('GET');
    const claims = verifyBridge(seen.opts.headers['X-Fawry-Bridge-Token']);
    expect(claims.purpose).toBe(BRIDGE_SYNC_PURPOSE);
    expect(claims.email).toBe('ammahmoud@nu.edu.eg');
  });

  test('apply posts the confirmation; review returns the file; A/R errors come through', async () => {
    const calls = [];
    globalThis.fetch = vi.fn(async (url, opts) => {
      calls.push({ url, opts });
      if (String(url).endsWith('/apply')) return new Response(JSON.stringify({ remaining_rows: 1 }), { status: 200 });
      if (String(url).includes('review.xlsx')) return new Response(new Uint8Array([0x50, 0x4b, 3, 4]), { status: 200 });
      return new Response(JSON.stringify({ detail: 'Admin access required' }), { status: 403 });
    });

    const applied = await call(syncHandler, { body: { action: 'apply', workspace: 'all', confirm: true }, token: adminToken });
    expect(applied.status).toBe(200);
    expect(applied.body.remaining_rows).toBe(1);
    expect(calls[0].opts.method).toBe('POST');
    expect(JSON.parse(calls[0].opts.body)).toEqual({ workspace: 'all', confirm: true });

    const review = await call(syncHandler, { body: { action: 'review', workspace: 'ug' }, token: adminToken });
    expect(review.status).toBe(200);
    expect(Buffer.from(review.body.file_base64, 'base64').subarray(0, 2).toString()).toBe('PK');

    const denied = await call(syncHandler, { body: { action: 'check' }, token: adminToken });
    expect(denied.status).toBe(403);
    expect(denied.body.error).toBe('Admin access required');
  });
});
