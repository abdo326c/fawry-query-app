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
import { addNotification, audiencesFor, ensureNotificationsSchema } from '../api/_lib/notifications.js';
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
        expect(audiencesFor({ payments_role: 'none', ar_role: 'viewer', ug_role: 'viewer' })).toEqual(['all', 'ar', 'ar:ug']);
        // A module role without an A/R login is not enough (A/R would not let them in)
        expect(audiencesFor({ payments_role: 'none', ar_role: 'none', pg_role: 'viewer' })).not.toContain('ar:pg');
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

    test('module notices stay in their module; unknown audiences go to admins only', async () => {
        await addNotification(db, { title: 'PG dispute', audience: 'ar:pg' });
        await addNotification(db, { title: 'Typo audience', audience: 'everyone' });
        const owner_ = (await call(notificationsHandler, { action: 'list' }, owner)).body.items.map(i => i.title);
        expect(owner_.slice(0, 2)).toEqual(['Typo audience', 'PG dispute']);
        const pay = (await call(notificationsHandler, { action: 'list' }, payOnly)).body.items.map(i => i.title);
        expect(pay).not.toContain('PG dispute');
        expect(pay).not.toContain('Typo audience');
    });

    test('an import row always names the signed-in uploader, and long file names are cut', async () => {
        const res = await call(queryHandler, {
            table: 'import_batches', operation: 'insert', returning: 'id',
            values: [{ id: 'b-forged', user_email: 'ammahmoud@nu.edu.eg', file_name: 'x'.repeat(500), status: 'failed',
                       records_processed: 1, records_inserted: 0, details: { type: 'links' } }]
        }, payOnly);
        expect(res.status).toBe(200);
        const row = (await db.execute("SELECT user_email FROM import_batches WHERE id = 'b-forged'")).rows[0];
        expect(row.user_email).toBe('pay@nu.edu.eg');
        // ...and an update cannot rewrite it
        await call(queryHandler, {
            table: 'import_batches', operation: 'update', values: { user_email: 'ammahmoud@nu.edu.eg', status: 'failed' },
            filters: [{ op: 'eq', column: 'id', value: 'b-forged' }]
        }, payOnly);
        expect((await db.execute("SELECT user_email FROM import_batches WHERE id = 'b-forged'")).rows[0].user_email).toBe('pay@nu.edu.eg');

        const n = (await db.execute("SELECT title, actor FROM notifications WHERE dedupe_key = 'import:b-forged'")).rows[0];
        expect(n.actor).toBe('pay@nu.edu.eg');
        expect(n.title).toBe('Import failed: ' + 'x'.repeat(120));
    });

    test('the first trigger version is replaced where it was installed', async () => {
        const old = createClient({ url: ':memory:' });
        await old.executeMultiple(`
            CREATE TABLE import_batches (id TEXT PRIMARY KEY, status TEXT, file_name TEXT, user_email TEXT,
                records_processed INTEGER, records_inserted INTEGER, details TEXT);
            CREATE TRIGGER trg_import_batches_notify_ins AFTER INSERT ON import_batches BEGIN SELECT 1; END;
            CREATE TRIGGER trg_import_batches_notify_upd AFTER UPDATE ON import_batches BEGIN SELECT 1; END;`);
        await ensureNotificationsSchema(old);
        const names = (await old.execute("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_import_batches_notify%' ORDER BY name")).rows.map(r => r.name);
        expect(names).toEqual(['trg_import_batches_notify_v2_ins', 'trg_import_batches_notify_v2_upd']);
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
