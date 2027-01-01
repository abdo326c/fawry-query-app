// @vitest-environment node
// Missing imports: which Fawry days and Banque Misr statements were never imported.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { beforeEach, describe, expect, test } from 'vitest';
import { createClient } from '@libsql/client';
import { setDbClient } from '../api/_lib/db.js';
import { hashPassword } from '../api/_lib/auth.js';
import authHandler from '../api/auth.js';
import importsHandler from '../api/bm-imports.js';
import queryHandler from '../api/query.js';
import rpcHandler from '../api/rpc.js';
import { isIdempotentRequest } from '../supabase.js';
import { addDays, egyptDay, findMissingBmStatements, findMissingFawryDays, IMPORT_DAY_CHECKS_SCHEMA_SQL } from '../api/_lib/import-gaps.js';

const schemaSql = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'turso', 'schema.sql'), 'utf8');

describe('date rules', () => {
  const paidDays = (bank, ...days) => days.map(day => ({ day, bank }));
  const fawry = over => findMissingFawryDays({ today: '2026-12-16', paid: [], older: new Set(), checked: [], closedMonths: new Set(), ...over });

  test('egyptDay follows Cairo midnight, winter and summer', () => {
    expect(egyptDay(new Date('2026-12-15T21:59:00Z'))).toBe('2026-12-15');
    expect(egyptDay(new Date('2026-12-15T22:00:00Z'))).toBe('2026-12-16');
    expect(egyptDay(new Date('2026-07-15T21:00:00Z'))).toBe('2026-07-16');
  });

  test('each account is checked on its own, from its first payment, with 2 days of grace', () => {
    const paid = [...paidDays('NUADCB136', '2026-12-11', '2026-12-13'), ...paidDays('NUADIB64', '2026-12-13', '2026-12-14')];
    // Monday 14 shows on Wednesday 16; Tuesday 15 does not yet.
    expect(fawry({ paid })).toEqual([{ day: '2026-12-12', bank: 'NUADCB136' }, { day: '2026-12-14', bank: 'NUADCB136' }]);
  });

  test('an account with no payments at all is not checked', () => expect(fawry({})).toEqual([]));

  test('looks back 90 days when older payments exist', () => {
    const missing = fawry({ older: new Set(['NUADIB64']) });
    expect(missing[0]).toEqual({ day: addDays('2026-12-16', -90), bank: 'NUADIB64' });
    expect(missing.at(-1).day).toBe('2026-12-14');
    expect(missing).toHaveLength(89);
  });

  test('checked days and closed months are left out', () => {
    const missing = fawry({ today: '2026-12-04', paid: paidDays('NUADIB64', '2026-11-28'), checked: [{ day: '2026-12-01', bank: 'NUADIB64' }, { day: '2026-12-02', bank: 'NUADCB136' }], closedMonths: new Set(['2026-11']) });
    expect(missing).toEqual([{ day: '2026-12-02', bank: 'NUADIB64' }]);
  });

  let id = 0;
  const st = (date_from, date_to, opening_balance, closing_balance, over = {}) =>
    ({ id: ++id, account_number: '7700120000000999', date_from, date_to, opening_balance, closing_balance, imported_day: '2026-12-16', ...over });
  const bm = (statements, over = {}) => findMissingBmStatements({ today: '2026-12-16', statements, closedMonths: new Set(), ...over });
  const gap = { account: '0999', kind: 'gap', from: '2026-12-06', to: '2026-12-09' };

  test.each([
    ['a different balance warns', 100, 150, [gap]],
    ['an unknown balance warns', 100, null, [gap]],
    ['an equal balance does not', 100, 100, []]
  ])('gap between two statements: %s', (_n, closing, opening, expected) => {
    expect(bm([st('2026-12-01', '2026-12-05', 0, closing), st('2026-12-10', '2026-12-14', opening, 0)])).toEqual(expected);
  });

  test('days without deposits and overlapping statements never warn', () => {
    expect(bm([st('2026-12-01', '2026-12-14', 5, 5)])).toEqual([]);
    expect(bm([st('2026-12-01', '2026-12-14', 0, 9), st('2026-12-03', '2026-12-05', 1, 2), st('2026-12-10', '2026-12-13', 4, 5)])).toEqual([]);
  });

  test.each([
    ['different balances warn', 1, 9, [{ account: '0999', kind: 'balance', from: '2026-12-05', to: '2026-12-06' }]],
    ['equal balances do not', 9, 9, []],
    ['an unknown balance does not', null, 9, []]
  ])('statements that follow each other directly: %s', (_n, closing, opening, expected) => {
    expect(bm([st('2026-12-01', '2026-12-05', 0, closing), st('2026-12-06', '2026-12-14', opening, 9)])).toEqual(expected);
  });

  test('copies of one statement count as one, with the newest balances that are known', () => {
    const first = () => st('2026-12-01', '2026-12-05', 0, 100);
    expect(bm([first(), st('2026-12-10', '2026-12-14', null, 0), st('2026-12-10', '2026-12-14', 100, 0)])).toEqual([]);
    expect(bm([first(), st('2026-12-01', '2026-12-05', 0, null), st('2026-12-10', '2026-12-14', 100, 0)])).toEqual([]);
    expect(bm([first(), st('2026-12-01', '2026-12-05', 0, 150), st('2026-12-10', '2026-12-14', 100, 0)])).toEqual([gap]);
  });

  test('a balance read before the period ended is not used for the whole period', () => {
    const early = st('2026-12-01', '2026-12-09', 0, 100, { imported_day: '2026-12-05' });
    const full = st('2026-12-01', '2026-12-09', 0, null);
    expect(bm([early, full, st('2026-12-10', '2026-12-14', 300, 0)])).toEqual([]);
    expect(bm([early, full, st('2026-12-11', '2026-12-14', 100, 0)])).toEqual([{ account: '0999', kind: 'gap', from: '2026-12-10', to: '2026-12-10' }]);
  });

  test('no newer statement warns only after more than 3 days', () => {
    expect(bm([st('2026-12-01', '2026-12-13', 0, 1)])).toEqual([]);
    expect(bm([st('2026-12-01', '2026-12-12', 0, 1)])).toEqual([{ account: '0999', kind: 'late', from: '2026-12-12', to: null }]);
  });

  test('a future end date covers days only up to the import', () => {
    const s = st('2026-12-01', '2026-12-31', 0, 1, { imported_day: '2026-12-05' });
    expect(bm([s])).toEqual([{ account: '0999', kind: 'late', from: '2026-12-05', to: null }]);
  });

  test('accounts are separate; an unused old one stays quiet only while another is in use', () => {
    const old = st('2026-08-01', '2026-08-31', 0, 1, { account_number: '1111' });
    expect(bm([old, st('2026-12-01', '2026-12-14', 0, 1)])).toEqual([]);
    expect(bm([old])).toEqual([{ account: '1111', kind: 'late', from: '2026-08-31', to: null }]);
  });

  test('unreadable statements are ignored, and none saved gives no warning', () => {
    expect(bm([st('1/12', '2026-12-05'), st('2026-12-05', '2026-12-01'), st(null, null), st('2026-12-01', '2026-12-02', 0, 1, { account_number: '' })])).toEqual([]);
    expect(bm([])).toEqual([]);
  });

  test('a gap is skipped only when it lies fully inside closed months', () => {
    const pair = [st('2026-11-01', '2026-11-20', 0, 1), st('2026-12-03', '2026-12-14', 7, 7)];
    expect(bm(pair, { closedMonths: new Set(['2026-11']) })).toHaveLength(1);
    expect(bm(pair, { closedMonths: new Set(['2026-11', '2026-12']) })).toEqual([]);
  });
});

describe('server actions', () => {
  let db;
  let admin;
  let operator;
  let viewer;
  const today = egyptDay();
  const ago = n => addDays(today, -n);

  async function call(handler, body, token) {
    let out = '';
    const res = { statusCode: 200, setHeader() {}, end(c) { out = c || ''; } };
    await handler({ method: 'POST', headers: { authorization: `Bearer ${token}` }, body }, res);
    return { status: res.statusCode, body: JSON.parse(out || '{}') };
  }
  const rpc = (fn, args = {}, token = operator) => call(rpcHandler, { fn, args }, token);
  const list = async () => (await rpc('get_missing_imports', {}, viewer)).body.data;
  const mark = (p_day, p_checked = true, p_bank = 'NUADIB64', token = operator) => rpc('set_import_day_check', { p_day, p_bank, p_checked }, token);
  let ref = 0;
  const pay = (day, bank = 'NUADIB64', table = 'transactions') => db.execute({
    sql: `INSERT INTO ${table} (${table === 'transactions' ? '' : 'id, '}reference_number, payment_date, item_name, item_price, check_column, bank) VALUES (${table === 'transactions' ? '' : '900, '}?, ?, 'Fees', 1, ?, ?)`,
    args: [`R${++ref}`, day, `R${ref}-Fees`, bank]
  });
  const statement = async (date_to, status = 'active') => {
    const importId = crypto.randomUUID();
    await db.execute({ sql: "INSERT INTO bm_imports (import_id, user_email, file_names, status) VALUES (?, 'x', '[]', ?)", args: [importId, status] });
    await db.execute({
      sql: 'INSERT INTO bm_import_statements (import_id, account_number, date_from, date_to, opening_balance, closing_balance) VALUES (?, ?, ?, ?, 1, 2)',
      args: [importId, '7700120000000999', ago(20), date_to]
    });
  };
  const audits = async action => (await db.execute({ sql: 'SELECT * FROM audit_logs WHERE action = ?', args: [action] })).rows;

  beforeEach(async () => {
    db = createClient({ url: ':memory:' });
    setDbClient(db);
    await db.executeMultiple(schemaSql);
    const login = async (role) => {
      const email = `${role}@nu.edu.eg`;
      await db.execute({ sql: 'INSERT INTO app_users (id, email, password_hash) VALUES (?, ?, ?)', args: [crypto.randomUUID(), email, hashPassword('TestPass123!')] });
      await db.execute({ sql: "INSERT INTO user_roles (email, role, payments_role, ar_role, is_active) VALUES (?, ?, ?, 'none', 1)", args: [email, role, role] });
      return (await call(authHandler, { action: 'login', email, password: 'TestPass123!' })).body.session.access_token;
    };
    admin = await login('admin');
    operator = await login('operator');
    viewer = await login('viewer');
  });

  test('schema.sql and the self-created table are the same', async () => {
    const norm = s => s.replace(/\s+/g, ' ').replace(/;$/, '').trim();
    expect(norm(schemaSql)).toContain(norm(IMPORT_DAY_CHECKS_SCHEMA_SQL));
    await db.execute('DROP TABLE import_day_checks');
    setDbClient(db);
    expect((await rpc('get_missing_imports')).status).toBe(200);
  });

  test('reads live and archived payments', async () => {
    await pay(ago(6));
    await pay(ago(3));
    await pay(ago(5), 'NUADIB64', 'transactions_archive');
    expect((await list()).fawry).toEqual([{ day: ago(4), bank: 'NUADIB64' }, { day: ago(2), bank: 'NUADIB64' }]);
  });

  test.each(['transactions', 'transactions_archive'])('an old payment in %s starts the check at the 90-day limit', async (table) => {
    await pay(ago(200), 'NUADIB64', table);
    expect((await list()).fawry).toHaveLength(89);
  });

  test('closed months are skipped', async () => {
    await pay(ago(200));
    await db.execute({ sql: "INSERT INTO closed_periods (period_month, is_closed, closed_by) VALUES (?, 1, 'admin')", args: [ago(40).slice(0, 7)] });
    const days = (await list()).fawry.map(r => r.day);
    expect(days.length).toBeGreaterThan(0);
    expect(days.some(d => d.startsWith(ago(40).slice(0, 7)))).toBe(false);
  });

  test('says whether Banque Misr could be checked', async () => {
    expect((await list()).bm_checked).toBe(false);
    await statement(ago(1), 'undone');
    await statement('not a date');
    expect((await list()).bm_checked).toBe(false);
    await statement(ago(1));
    expect((await list()).bm_checked).toBe(true);
  });

  test('ignores undone statement imports', async () => {
    await statement(ago(5));
    await statement(ago(1), 'undone');
    expect((await list()).bm).toEqual([{ account: '0999', kind: 'late', from: ago(5), to: null }]);
    await statement(ago(1));
    expect((await list()).bm).toEqual([]);
  });

  test('a saved statement without deposits counts', async () => {
    await statement(ago(5));
    const res = await call(importsHandler, {
      action: 'save', deposits: [],
      statements: [{ file_name: 'a.xls', account_number: '7700120000000999', currency: 'USD', date_from: ago(4), date_to: ago(1), opening_balance: 2, closing_balance: 2 }]
    }, operator);
    expect(res.status).toBe(200);
    expect((await list()).bm).toEqual([]);
  });

  test('marking a day as checked', async () => {
    await pay(ago(4));
    await pay(ago(2));
    expect((await mark(ago(3), true, 'NUADIB64', viewer)).status).toBe(403);
    expect((await mark(ago(3))).body.data).toEqual({ changed: true });
    const after = await list();
    expect(after.fawry).toEqual([]);
    expect(after.checked).toMatchObject([{ day: ago(3), bank: 'NUADIB64', user_email: 'operator@nu.edu.eg' }]);
    expect((await mark(ago(3))).body.data).toEqual({ changed: false });
    const entries = await audits('Fawry Day Marked Checked');
    expect(entries).toHaveLength(1);
    expect(entries[0].user_email).toBe('operator@nu.edu.eg');
  });

  test('undoing a mark', async () => {
    await pay(ago(4));
    await pay(ago(2));
    await mark(ago(3));
    expect((await mark(ago(3), false, 'NUADIB64', viewer)).status).toBe(403);
    expect((await mark(ago(3), false)).body.data).toEqual({ changed: true });
    expect((await list()).fawry).toEqual([{ day: ago(3), bank: 'NUADIB64' }]);
    expect((await mark(ago(3), false)).body.data).toEqual({ changed: false });
    expect(await audits('Fawry Day Check Undone')).toHaveLength(1);
  });

  test('a payment imported later makes the mark irrelevant', async () => {
    await pay(ago(4));
    await mark(ago(3));
    await pay(ago(3));
    expect((await list()).checked).toEqual([]);
  });

  test('refuses bad marks', async () => {
    expect((await mark(ago(3), true, 'NuMisrUsd5')).status).toBe(400);
    expect((await mark('2026-02-30')).status).toBe(400);
    expect((await mark(addDays(today, 1))).status).toBe(400);
    expect((await mark(ago(3), 'false')).status).toBe(400);
    await pay(ago(3));
    await pay(ago(5), 'NUADIB64', 'transactions_archive');
    for (const day of [ago(3), ago(5)]) {
      const res = await mark(day);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('Payments were already imported for this day. Refresh the list.');
    }
  });

  test('browsers cannot forge the audit entries', async () => {
    for (const action of ['Fawry Day Marked Checked', 'Fawry Day Check Undone']) {
      const res = await call(queryHandler, { table: 'audit_logs', operation: 'insert', values: { action, affected_references: 'x', details: {} } }, admin);
      expect(res.status).toBe(403);
    }
  });

  test('only the read is repeated after a lost connection', () => {
    expect(isIdempotentRequest('/api/rpc', { fn: 'get_missing_imports' })).toBe(true);
    expect(isIdempotentRequest('/api/rpc', { fn: 'set_import_day_check' })).toBe(false);
  });
});
