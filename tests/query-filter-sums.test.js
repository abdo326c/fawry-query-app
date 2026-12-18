// @vitest-environment node
// The Transactions "Filtered Total" asks /api/query for SUM(item_price) over the whole filter.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { describe, test, expect, beforeAll } from 'vitest';
import { createClient } from '@libsql/client';
import { setDbClient } from '../api/_lib/db.js';
import { hashPassword } from '../api/_lib/auth.js';
import authHandler from '../api/auth.js';
import queryHandler from '../api/query.js';

async function call(handler, body, token) {
    let out = '';
    const res = { statusCode: 200, setHeader() {}, end(c) { out = c || ''; } };
    await handler({ method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {}, body }, res);
    return { status: res.statusCode, body: JSON.parse(out || '{}') };
}

describe('select with sum returns totals over the whole filter', () => {
    let token;

    beforeAll(async () => {
        const db = createClient({ url: ':memory:' });
        setDbClient(db);
        await db.executeMultiple(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'turso', 'schema.sql'), 'utf8'));
        await db.execute({ sql: 'INSERT INTO app_users (id, email, password_hash) VALUES (?, ?, ?)', args: [crypto.randomUUID(), 'ammahmoud@nu.edu.eg', hashPassword('Owner12345!')] });
        token = (await call(authHandler, { action: 'login', email: 'ammahmoud@nu.edu.eg', password: 'Owner12345!' })).body.session.access_token;
        const rows = Array.from({ length: 30 }, (_, i) => ({
            reference_number: String(7000000000 + i), payment_date: i < 20 ? '2026-11-20' : '2026-10-01',
            item_name: 'Tuition', item_price: 100.5, check_column: `${7000000000 + i}-Tuition`, bank: 'NUADIB64'
        }));
        const ins = await call(queryHandler, { table: 'transactions', operation: 'insert', values: rows }, token);
        expect(ins.status).toBe(200);
    });

    test('sum covers every matching row, not only the page', async () => {
        const res = await call(queryHandler, {
            table: 'transactions', operation: 'select', columns: 'id', count: 'exact', sum: ['item_price'],
            filters: [{ op: 'gte', column: 'payment_date', value: '2026-11-01' }], range: { from: 0, to: 4 }
        }, token);
        expect(res.status).toBe(200);
        expect(res.body.data).toHaveLength(5);
        expect(res.body.count).toBe(20);
        expect(res.body.sums).toEqual({ item_price: 2010 });
    });

    test('unknown or injected column names are ignored', async () => {
        const res = await call(queryHandler, {
            table: 'transactions', operation: 'select', columns: 'id', count: 'exact',
            sum: ['nope', 'item_price) FROM app_users --'], range: { from: 0, to: 0 }
        }, token);
        expect(res.status).toBe(200);
        expect(res.body.sums).toBeUndefined();
    });

    test('no sums without an exact count', async () => {
        const res = await call(queryHandler, { table: 'transactions', operation: 'select', columns: 'id', sum: ['item_price'], range: { from: 0, to: 0 } }, token);
        expect(res.status).toBe(200);
        expect(res.body.sums).toBeUndefined();
    });
});
