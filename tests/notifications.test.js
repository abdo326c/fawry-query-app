// @vitest-environment node
// Shared notification center: list / unread / mark-seen, who sees what, and the
// events that add notifications (imports by trigger, period lock).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { describe, test, expect, beforeAll } from 'vitest';
import { createClient } from '@libsql/client';
import { setDbClient } from '../api/_lib/db.js';
import { hashPassword } from '../api/_lib/auth.js';
import { addNotification, audiencesFor } from '../api/_lib/notifications.js';
import authHandler from '../api/auth.js';
import queryHandler from '../api/query.js';
import rpcHandler from '../api/rpc.js';
import notificationsHandler from '../api/notifications.js';

const schemaSql = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'turso', 'schema.sql'), 'utf8');

async function call(handler, body, token) {
    let out = '';
    const res = { statusCode: 200, setHeader() {}, end(c) { out = c || ''; } };
    await handler({ method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {}, body }, res);
    return { status: res.statusCode, body: JSON.parse(out || '{}') };
}

describe('notification center', () => {
    let db;
    let owner;
    let payOnly;

    const login = async (email, password) =>
        (await call(authHandler, { action: 'login', email, password })).body.session.access_token;

    beforeAll(async () => {
        db = createClient({ url: ':memory:' });
        setDbClient(db);
        await db.executeMultiple(schemaSql);
        await db.execute({
            sql: 'INSERT INTO app_users (id, email, password_hash) VALUES (?, ?, ?)',
            args: [crypto.randomUUID(), 'ammahmoud@nu.edu.eg', hashPassword('OwnerPass123!')]
        });
        await db.batch([
            { sql: 'INSERT INTO app_users (id, email, password_hash, token_version) VALUES (?, ?, ?, 0)', args: [crypto.randomUUID(), 'pay@nu.edu.eg', hashPassword('PayPass123!')] },
            { sql: "INSERT INTO user_roles (email, role, ar_role, pg_role, ug_role, payments_role, is_active) VALUES ('pay@nu.edu.eg', 'operator', 'none', 'none', 'none', 'operator', 1)", args: [] }
        ], 'write');
        owner = await login('ammahmoud@nu.edu.eg', 'OwnerPass123!');
        payOnly = await login('pay@nu.edu.eg', 'PayPass123!');
    });

    test('audiences follow roles in both apps', () => {
        expect(audiencesFor({ payments_role: 'viewer', ar_role: 'none' })).toEqual(['all', 'payments']);
        expect(audiencesFor({ payments_role: 'none', pg_role: 'accountant' })).toEqual(['all', 'ar']);
        expect(audiencesFor({ payments_role: 'admin', ar_role: 'viewer' })).toEqual(['all', 'payments', 'ar', 'admin']);
    });

    test('lists newest first, filters by audience, counts unread and marks seen', async () => {
        expect((await call(notificationsHandler, { action: 'list' })).status).toBe(401);
        await addNotification(db, { title: 'For everyone', audience: 'all' });
        await addNotification(db, { title: 'For A/R', audience: 'ar' });
        await addNotification(db, { title: 'For admins', audience: 'admin', severity: 'error' });
        await addNotification(db, { title: 'Once a day', dedupeKey: 'x:1' });
        await addNotification(db, { title: 'Once a day (again)', dedupeKey: 'x:1' });

        const mine = (await call(notificationsHandler, { action: 'list' }, owner)).body;
        expect(mine.items.map(i => i.title)).toEqual(['Once a day', 'For admins', 'For A/R', 'For everyone']);
        expect(mine.unread_count).toBe(4);

        const theirs = (await call(notificationsHandler, { action: 'list' }, payOnly)).body;
        expect(theirs.items.map(i => i.title)).toEqual(['Once a day', 'For everyone']);

        await call(notificationsHandler, { action: 'mark-seen', up_to_id: mine.items[1].id }, owner);
        const after = (await call(notificationsHandler, { action: 'list' }, owner)).body;
        expect(after.unread_count).toBe(1);
        expect(after.items[0].unread).toBe(true);
        expect(after.items[1].unread).toBe(false);
        // Never goes backwards
        await call(notificationsHandler, { action: 'mark-seen', up_to_id: 1 }, owner);
        expect((await call(notificationsHandler, { action: 'list' }, owner)).body.unread_count).toBe(1);
        // Someone else's read state is their own
        expect((await call(notificationsHandler, { action: 'list' }, payOnly)).body.unread_count).toBe(2);
    });

    test('finished transaction imports and failed imports become notifications; others do not', async () => {
        const ins = (row) => call(queryHandler, { table: 'import_batches', operation: 'insert', values: [row], returning: 'id' }, owner);
        await ins({ id: 'b-links-ok', user_email: 'a@nu.edu.eg', file_name: 'links.xlsx', status: 'success', records_processed: 5, records_inserted: 5, details: { type: 'links' } });
        await ins({ id: 'b-links-bad', user_email: 'a@nu.edu.eg', file_name: 'bad.xlsx', status: 'failed', records_processed: 5, records_inserted: 0, details: { type: 'links' } });
        await ins({ id: 'b-tx', user_email: 'a@nu.edu.eg', file_name: 'orders.csv', status: 'processing', records_processed: 10, records_inserted: 0, details: { type: 'transactions' } });
        const upd = await call(queryHandler, {
            table: 'import_batches', operation: 'update', values: { status: 'success', records_inserted: 10 },
            filters: [{ op: 'eq', column: 'id', value: 'b-tx' }]
        }, owner);
        expect(upd.status).toBe(200);

        const titles = (await call(notificationsHandler, { action: 'list' }, owner)).body.items.map(i => i.title);
        expect(titles).toContain('Import failed: bad.xlsx');
        expect(titles).toContain('New Fawry import: orders.csv');
        expect(titles).not.toContain('New Fawry import: links.xlsx');
        const item = (await call(notificationsHandler, { action: 'list' }, owner)).body.items.find(i => i.title === 'New Fawry import: orders.csv');
        expect(item.body).toBe('10 of 10 record(s) saved.');
        expect(item.link_path).toBe('#import-history');
    });

    test('closing and reopening a period notifies everyone', async () => {
        const close = await call(rpcHandler, { fn: 'set_accounting_period_lock', args: { p_period_month: '2026-10', p_is_closed: true } }, owner);
        expect(close.status).toBe(200);
        const reopen = await call(rpcHandler, { fn: 'set_accounting_period_lock', args: { p_period_month: '2026-10', p_is_closed: false, p_notes: 'Late bank file' } }, owner);
        expect(reopen.status).toBe(200);
        const items = (await call(notificationsHandler, { action: 'list' }, payOnly)).body.items;
        expect(items[0]).toMatchObject({ title: 'Accounting period 2026-10 reopened', severity: 'warning', body: 'Reason: Late bank file' });
        expect(items[1].title).toBe('Accounting period 2026-10 closed');
    });
});
