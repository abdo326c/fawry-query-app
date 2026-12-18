// @vitest-environment node
// Fixes from the December 2026 security review: accounts without a role, the reset link,
// the server-side write log, forged attribution, and user management across the apps.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { describe, test, expect, beforeAll, afterEach } from 'vitest';
import { createClient } from '@libsql/client';
import { setDbClient } from '../api/_lib/db.js';
import { createJwt, hashPassword } from '../api/_lib/auth.js';
import authHandler, { DEFAULT_FAWRY_APP_URL, resolveFawryAppBaseUrl } from '../api/auth.js';
import queryHandler from '../api/query.js';

const schemaSql = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'turso', 'schema.sql'), 'utf8');

async function call(handler, body, token, headers = {}) {
    let out = '';
    const res = { statusCode: 200, headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(c) { out = c || ''; } };
    await handler({ method: 'POST', headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body }, res);
    return { status: res.statusCode, body: JSON.parse(out || '{}') };
}
const auth = (body, token, headers) => call(authHandler, body, token, headers);
const query = (body, token) => call(queryHandler, body, token);

describe('security review fixes', () => {
    let db;
    let owner;
    let operator;
    let viewer;
    const envBackup = { ...process.env };

    const login = async (email, password) => (await auth({ action: 'login', email, password })).body.session?.access_token;
    const create = (fields, token = owner) => auth({ action: 'admin_create_user', password: 'StartPass123!', ...fields }, token);

    beforeAll(async () => {
        db = createClient({ url: ':memory:' });
        setDbClient(db);
        await db.executeMultiple(schemaSql);
        await db.execute({
            sql: 'INSERT INTO app_users (id, email, password_hash) VALUES (?, ?, ?)',
            args: [crypto.randomUUID(), 'ammahmoud@nu.edu.eg', hashPassword('OwnerPass123!')]
        });
        owner = await login('ammahmoud@nu.edu.eg', 'OwnerPass123!');
        await create({ email: 'op@nu.edu.eg', payments_role: 'operator', ar_role: 'none' });
        await create({ email: 'view@nu.edu.eg', payments_role: 'viewer', ar_role: 'none' });
        operator = await login('op@nu.edu.eg', 'StartPass123!');
        viewer = await login('view@nu.edu.eg', 'StartPass123!');
    });

    afterEach(() => {
        for (const k of ['FAWRY_APP_URL', 'RESEND_API_KEY']) {
            if (envBackup[k] === undefined) delete process.env[k];
            else process.env[k] = envBackup[k];
        }
    });

    test('a login without a user_roles row gets no access anywhere', async () => {
        const id = crypto.randomUUID();
        await db.execute({
            sql: 'INSERT INTO app_users (id, email, password_hash) VALUES (?, ?, ?)',
            args: [id, 'gone@nu.edu.eg', hashPassword('GonePass123!')]
        });
        const signIn = await auth({ action: 'login', email: 'gone@nu.edu.eg', password: 'GonePass123!' });
        expect(signIn.status).toBe(403);
        expect(signIn.body.error).toMatch(/assigned role/i);

        // An old session token for that login is useless
        const stale = createJwt({ sub: id, email: 'gone@nu.edu.eg', tv: 0 });
        expect([401, 403]).toContain((await query({ table: 'links', operation: 'select', limit: 1 }, stale)).status);
        expect((await auth({ action: 'session' }, stale)).body.session).toBeNull();

        // ...and so is a handoff from Finance A/R
        const raw = crypto.randomBytes(32).toString('hex');
        await db.execute({
            sql: "INSERT INTO sso_tickets (token_hash, user_id, email, tv, target, expires_at) VALUES (?, ?, 'gone@nu.edu.eg', 0, 'fawry', datetime('now', '+120 seconds'))",
            args: [crypto.createHash('sha256').update(raw).digest('hex'), id]
        });
        expect((await auth({ action: 'sso_exchange', ticket: raw })).status).toBe(403);
    });

    test('offboarding by deleting the role row locks the person out', async () => {
        await create({ email: 'leaver@nu.edu.eg', payments_role: 'viewer', ar_role: 'none' });
        expect(await login('leaver@nu.edu.eg', 'StartPass123!')).toBeTruthy();
        const del = await query({ table: 'user_roles', operation: 'delete', filters: [{ op: 'eq', column: 'email', value: 'leaver@nu.edu.eg' }] }, owner);
        expect(del.status).toBe(200);
        expect((await auth({ action: 'login', email: 'leaver@nu.edu.eg', password: 'StartPass123!' })).status).toBe(403);
    });

    test('the reset link never comes from request headers, and is escaped in the email', async () => {
        delete process.env.FAWRY_APP_URL;
        expect(resolveFawryAppBaseUrl()).toBe(DEFAULT_FAWRY_APP_URL);
        process.env.FAWRY_APP_URL = 'https://evil.tld/"><b>x</b>';
        expect(resolveFawryAppBaseUrl()).toBe(DEFAULT_FAWRY_APP_URL);

        process.env.RESEND_API_KEY = 're_test';
        process.env.FAWRY_APP_URL = 'https://payments.example/app?a=1&b=2';
        const sent = [];
        const origFetch = globalThis.fetch;
        globalThis.fetch = async (_url, init) => {
            sent.push(JSON.parse(init.body));
            return { ok: true, status: 200, async text() { return '{}'; } };
        };
        try {
            await auth({ action: 'forgot_password', email: 'view@nu.edu.eg' }, null, { origin: 'https://evil.tld', host: 'evil.tld' });
        } finally {
            globalThis.fetch = origFetch;
        }
        expect(sent).toHaveLength(1);
        expect(sent[0].html).not.toContain('evil.tld');
        expect(sent[0].html).toContain('href="https://payments.example/app?a=1&amp;b=2/#reset=');
    });

    test('every /api/query write is recorded by the server, and nobody can edit that record', async () => {
        const ins = await query({
            table: 'import_batches', operation: 'insert',
            values: [{ id: 'wl-1', file_name: 'a.csv', status: 'processing', records_processed: 1, records_inserted: 0 }]
        }, operator);
        expect(ins.status).toBe(200);
        await query({
            table: 'import_batches', operation: 'update', values: { status: 'success' },
            filters: [{ op: 'eq', column: 'id', value: 'wl-1' }]
        }, operator);

        const log = (await db.execute("SELECT user_email, user_role, operation, row_count, filters FROM api_write_log WHERE table_name = 'import_batches' ORDER BY id")).rows;
        expect(log.map(r => [r.user_email, r.operation, Number(r.row_count)])).toEqual([
            ['op@nu.edu.eg', 'insert', 1],
            ['op@nu.edu.eg', 'update', 1]
        ]);
        expect(log[1].filters).toContain('wl-1');

        expect((await query({ table: 'api_write_log', operation: 'select' }, viewer)).status).toBe(403);
        expect((await query({ table: 'api_write_log', operation: 'insert', values: [{ user_email: 'x', table_name: 't', operation: 'o' }] }, owner)).status).toBe(403);
        expect((await query({ table: 'api_write_log', operation: 'delete', filters: [{ op: 'gt', column: 'id', value: 0 }] }, owner)).status).toBe(403);
        expect((await query({ table: 'api_write_log', operation: 'select' }, owner)).status).toBe(200);
    });

    test('"who did this" columns always name the signed-in user', async () => {
        await query({
            table: 'settlement_batches', operation: 'insert',
            values: [{ id: 9001, user_email: 'ammahmoud@nu.edu.eg', batch_label: 'Nov' }]
        }, operator);
        await query({
            table: 'settlement_batches', operation: 'update', values: { user_email: 'ammahmoud@nu.edu.eg', batch_label: 'Nov (edited)' },
            filters: [{ op: 'eq', column: 'id', value: 9001 }]
        }, owner);
        const stl = (await db.execute('SELECT user_email, batch_label FROM settlement_batches WHERE id = 9001')).rows[0];
        expect(stl).toMatchObject({ user_email: 'op@nu.edu.eg', batch_label: 'Nov (edited)' });

        await query({
            table: 'exchange_rates', operation: 'upsert',
            values: [{ rate_date: '2026-12-01', currency_pair: 'USD/EGP', rate: 50, source: 'manual', updated_by: 'ammahmoud@nu.edu.eg' }]
        }, operator);
        expect((await db.execute("SELECT updated_by FROM exchange_rates WHERE rate_date = '2026-12-01'")).rows[0].updated_by).toBe('op@nu.edu.eg');
    });

    test('nobody can plant an "Audit Action Reverted" entry', async () => {
        const res = await query({
            table: 'audit_logs', operation: 'insert',
            values: [{ action: 'Audit Action Reverted', affected_references: 'Audit #1', details: {} }]
        }, owner);
        expect(res.status).toBe(403);
    });

    test('user_roles updates change one user at a time', async () => {
        const res = await query({
            table: 'user_roles', operation: 'update', values: { payments_role: 'admin' },
            filters: [{ op: 'in', column: 'email', value: ['op@nu.edu.eg', 'view@nu.edu.eg'] }]
        }, owner);
        expect(res.status).toBe(400);
    });

    describe('an admin of one app cannot hand out or take over access to another', () => {
        let payAdmin;
        let fullAdmin;
        const setRoles = (email, values, token) => query({
            table: 'user_roles', operation: 'update', values,
            filters: [{ op: 'eq', column: 'email', value: email }]
        }, token);

        beforeAll(async () => {
            await create({ email: 'payadmin@nu.edu.eg', payments_role: 'admin', ar_role: 'none' });
            await create({ email: 'fulladmin@nu.edu.eg', payments_role: 'admin', ar_role: 'admin' });
            await create({ email: 'staff@nu.edu.eg', payments_role: 'viewer', pg_role: 'viewer', ug_role: 'none' });
            await create({ email: 'payonly@nu.edu.eg', payments_role: 'viewer', ar_role: 'none' });
            payAdmin = await login('payadmin@nu.edu.eg', 'StartPass123!');
            fullAdmin = await login('fulladmin@nu.edu.eg', 'StartPass123!');
        });

        test('Payments admin: Payments roles yes, A/R roles no', async () => {
            expect((await setRoles('payadmin@nu.edu.eg', { pg_role: 'admin' }, payAdmin)).status).toBe(403);
            expect((await setRoles('staff@nu.edu.eg', { pg_role: 'admin' }, payAdmin)).status).toBe(403);
            expect((await setRoles('staff@nu.edu.eg', { payments_role: 'operator' }, payAdmin)).status).toBe(200);
            expect((await create({ email: 'new1@nu.edu.eg', payments_role: 'viewer', pg_role: 'viewer' }, payAdmin)).status).toBe(403);
            expect((await create({ email: 'new2@nu.edu.eg', payments_role: 'viewer', ar_role: 'none' }, payAdmin)).status).toBe(200);
        });

        test('Payments admin cannot reset, deactivate, overwrite or delete an account with A/R access', async () => {
            expect((await auth({ action: 'admin_reset_password', email: 'staff@nu.edu.eg', newPassword: 'Taken0ver!!' }, payAdmin)).status).toBe(403);
            expect((await setRoles('staff@nu.edu.eg', { is_active: false }, payAdmin)).status).toBe(403);
            expect((await create({ email: 'staff@nu.edu.eg', payments_role: 'viewer' }, payAdmin)).status).toBe(403);
            expect((await query({ table: 'user_roles', operation: 'delete', filters: [{ op: 'eq', column: 'email', value: 'staff@nu.edu.eg' }] }, payAdmin)).status).toBe(403);
            // A Payments-only account is theirs to manage
            expect((await auth({ action: 'admin_reset_password', email: 'payonly@nu.edu.eg', newPassword: 'NewPass123!!' }, payAdmin)).status).toBe(200);
            expect((await setRoles('payonly@nu.edu.eg', { is_active: false }, payAdmin)).status).toBe(200);
        });

        test('an admin of every app (and the primary admin) can do all of it', async () => {
            expect((await setRoles('staff@nu.edu.eg', { pg_role: 'accountant', ug_role: 'viewer' }, fullAdmin)).status).toBe(200);
            expect((await auth({ action: 'admin_reset_password', email: 'staff@nu.edu.eg', newPassword: 'Reset123!!' }, fullAdmin)).status).toBe(200);
            expect((await setRoles('staff@nu.edu.eg', { is_active: false }, owner)).status).toBe(200);
        });
    });
});
