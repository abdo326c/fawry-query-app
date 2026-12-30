// @vitest-environment node
// Banque Misr statement imports: what a save changes, statement continuity, undo, and suggestions.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createClient } from '@libsql/client';

vi.mock('../app-utils.js', () => ({
  runConcurrent: vi.fn(),
  ensureXlsx: vi.fn(),
  renderIcons: vi.fn(),
  inlineIcon: vi.fn(),
  formatIdStatusMeta: vi.fn(),
  formatMoney: (n) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
  buildFollowUpMessage: (tx, { type = 'fawry', conflictMessage = '' } = {}) =>
    `Payment Follow-Up (${type === 'bm' ? 'Banque Misr' : 'Fawry'})\nRef #: ${tx.reference_number}\nIssue: ${conflictMessage || tx.id_status}`,
  parseMultiSearchQuery: (raw) => {
    const trimmed = String(raw || '').trim();
    const tokens = trimmed ? trimmed.split(/[\r\n\t,;]+/).map(t => t.trim().toLowerCase()).filter(Boolean) : [];
    return { raw: trimmed, lower: trimmed.toLowerCase(), tokens, isMultiIdList: tokens.length >= 2 && tokens.every(t => /^[a-z0-9_-]{3,40}$/.test(t)), tokenSet: new Set(tokens) };
  },
  setButtonProgress: vi.fn(),
  clearButtonProgress: vi.fn(),
  Toast: { show: vi.fn() },
  withDropdownTaskProgress: vi.fn()
}));
import { setDbClient } from '../api/_lib/db.js';
import { hashPassword } from '../api/_lib/auth.js';
import authHandler from '../api/auth.js';
import importsHandler from '../api/bm-imports.js';
import { BM_IMPORTS_SCHEMA_SQL } from '../api/_lib/bm-imports.js';
import { bmReviewValues, checkStatementContinuity, planBmImport } from '../bm-import-plan.js';
import {
  applyHistoryConsistencyGuard,
  buildHistoricalNameIndex,
  buildPastMatchIndex,
  checkDepositDirectoryNameMatch,
  checkDepositHistoryConsistency,
  suggestFromPastMatches
} from '../bm-suggestions.js';
import { processBankStatementRows } from '../foreign-transactions.js';
import { filterForeignRowsBySearch } from '../foreign-ui.js';

const schemaSql = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'turso', 'schema.sql'), 'utf8');

const dep = (ref, over = {}) => ({
  reference_number: ref, amount: 100, currency: 'USD', value_date: '2026-10-05', description: `Cash Deposit ${ref}`,
  student_id: null, id_status: 'Missing ID', match_source: 'unmatched', ...over
});
const matched = { student_id: '231000001', id_status: 'Valid', match_source: 'statement_id' };
const statement = (over = {}) => ({ file_name: 'oct.xls', account_number: '7700', date_from: '2026-10-01', date_to: '2026-10-31', opening_balance: 10, closing_balance: 210, ...over });

describe('planBmImport', () => {
  test('sorts deposits into new, same, changed, kept and closed', () => {
    const existing = [
      dep('SAME', { description: 'Cash Deposit | SAME' }),              // punctuation is not a change
      dep('AMOUNT', { amount: 90 }),
      dep('POSTED', { amount: 90, erp_batch_number: 'B1' }),
      dep('FILL'),
      dep('MANUAL', { student_id: '231000009', id_status: 'Valid', match_source: 'manual' })
    ];
    const incoming = [dep('SAME'), dep('AMOUNT'), dep('POSTED'), dep('FILL', matched), dep('MANUAL', matched), dep('NEW'), dep('CLOSED', { value_date: '2026-09-05' })];
    const plan = planBmImport(incoming, existing, d => d.startsWith('2026-09'));
    expect(Object.fromEntries(plan.items.map(i => [i.reference_number, i.action]))).toEqual({
      SAME: 'same', AMOUNT: 'changed', POSTED: 'kept', FILL: 'same', MANUAL: 'same', NEW: 'new', CLOSED: 'closed'
    });
    expect(plan.items.find(i => i.reference_number === 'AMOUNT').changes).toEqual([{ field: 'amount', label: 'Amount', before: 90, after: 100 }]);
    expect(plan.counts.fill).toBe(1);
  });

  test('the same reference twice with different amounts is reported', () => {
    expect(planBmImport([dep('R'), dep('R', { amount: 5 })], []).duplicateConflicts).toEqual([{ reference_number: 'R', amounts: [100, 5] }]);
  });
});

describe('checkStatementContinuity', () => {
  const sep = statement({ date_from: '2026-09-01', date_to: '2026-09-30', opening_balance: 0, closing_balance: 10 });
  test('matching balances pass, a gap names the missing days', () => {
    expect(checkStatementContinuity([statement()], [sep])).toMatchObject({ warnings: [], passed: [expect.stringContaining('continues')] });
    const nov = statement({ date_from: '2026-11-01', date_to: '2026-11-30', opening_balance: 500 });
    expect(checkStatementContinuity([nov], [sep]).warnings).toEqual([expect.stringMatching(/closed at 10\.00.*opens at 500\.00.*missing/)]);
    expect(checkStatementContinuity([statement({ opening_balance: 11 })], [sep]).warnings[0]).toMatch(/incomplete or was changed/);
  });
  test('the later neighbour is checked too, other accounts and unknown balances are not', () => {
    expect(checkStatementContinuity([sep], [statement({ opening_balance: 99 })]).warnings).toHaveLength(1);
    expect(checkStatementContinuity([statement()], [{ ...sep, account_number: '1', closing_balance: 99 }]).warnings).toEqual([]);
    expect(checkStatementContinuity([statement({ opening_balance: null })], [sep])).toEqual({ warnings: [], passed: [] });
  });
  test('the parser exposes the closing balance', () => {
    const row = (credit, debit, balance_after) => ({ credit, debit, balance_after, value_date: '2026-10-02', description: 'Cash Deposit A', external_ref: `F${balance_after}`, event: 'INIT' });
    expect(processBankStatementRows([row(5, 0, 15), row(0, 3, 12)], { openingBalance: 10 }).metadata.closingBalance).toBe(12);
    expect(processBankStatementRows([], { openingBalance: 10 }).metadata.closingBalance).toBe(10);
    expect(processBankStatementRows([row(5, 0, '')], { openingBalance: 10 }).metadata.closingBalance).toBeNull();
  });
});

describe('suggestions from past manual matches', () => {
  const past = [
    { reference_number: 'A', extracted_name: 'Test Student One', handler_name: 'Parent Of Two', student_id: '231000001', matched_student_name: 'One', id_status: 'Valid', match_source: 'manual' },
    { reference_number: 'B', extracted_name: 'Test Student Two', handler_name: 'Parent Of Two', student_id: '231000002', matched_student_name: 'Two', id_status: 'Valid', match_source: 'manual' },
    { reference_number: 'C', extracted_name: 'Automatic Match', student_id: '231000003', id_status: 'Valid', match_source: 'name_match' },
    { reference_number: 'D', extracted_name: 'Single', student_id: '231000004', id_status: 'Valid', match_source: 'manual' }
  ];
  const index = buildPastMatchIndex(past);
  const ask = row => suggestFromPastMatches({ reference_number: 'X', id_status: 'Missing ID', ...row }, index).map(s => s.student_id);
  test('student name first, then every student the depositor paid for', () => {
    expect(ask({ extracted_name: 'test student two', handler_name: 'Parent Of Two' })).toEqual(['231000002', '231000001']);
    expect(ask({ handler_name: 'Parent Of Two' })).toHaveLength(2);
  });
  test('only manual matches, full names and deposits without a valid ID', () => {
    expect(ask({ extracted_name: 'Automatic Match' })).toEqual([]);
    expect(ask({ extracted_name: 'Single' })).toEqual([]);
    expect(ask({ extracted_name: 'Test Student One', id_status: 'Valid' })).toEqual([]);
    expect(ask({ reference_number: 'A', extracted_name: 'Test Student One' })).toEqual([]);
  });
});

describe('historical name/ID consistency check', () => {
  const histDep = (ref, name, studentId, over = {}) => ({
    reference_number: ref,
    extracted_name: name,
    student_id: studentId,
    matched_student_name: over.matched_student_name || name,
    value_date: over.value_date || '2026-10-01',
    id_status: 'Valid',
    match_source: over.match_source || 'statement_id',
    ...over
  });

  test('first-time student name passes cleanly with no warning', () => {
    const history = [histDep('H1', 'لوجين طارق بركات', '241002692')];
    const incoming = [histDep('N1', 'فرح جاسم محمد المحمدي', '261002579')];
    const res = applyHistoryConsistencyGuard(incoming, history);
    expect(res.summary).toEqual({ consistentCount: 0, firstTimeCount: 1, conflictCount: 0, heldBackCount: 0, directoryMismatchCount: 0 });
    expect(res.warnings).toEqual([]);
    expect(res.byRef.get('N1').status).toBe('first_time');
    expect(res.rows[0].student_id).toBe('261002579');
  });

  test('repeat name with same ID (exact normalized Arabic and omitted middle name subset) is consistent', () => {
    const history = [histDep('H1', 'عبدالسلام عماد عبدالسلام زقزوق', '222000008')];
    const incoming = [
      histDep('N1', 'عبد السلام عماد عبد السلام زقزوق', '222000008'),
      histDep('N2', 'عبد السلام عماد الزقزوق', '222000008')
    ];
    const res = applyHistoryConsistencyGuard(incoming, history);
    expect(res.summary).toEqual({ consistentCount: 2, firstTimeCount: 0, conflictCount: 0, heldBackCount: 0, directoryMismatchCount: 0 });
    expect(res.warnings).toEqual([]);
    expect(res.passed[0]).toMatch(/Historical name\/ID check passed: 2 matched prior BM deposit\(s\)/);
  });

  test('siblings sharing first/father/family tokens are NOT falsely flagged as conflicts', () => {
    const history = [
      histDep('H1', 'حنين محمد جعفر وائل', '231000403'),
      histDep('H2', 'ﻋﺎرف واﺋﻞ ﺣﻨﻴﻦ ﻣﺤﻤﺪ ﺟﻌﻔﺮ واﺋﻞ ﻣﻨﺎوﻟﺔ', '231000403')
    ];
    const incoming = [
      histDep('N1', 'حمزة محمد جعفر وائل', '251002949'),
      histDep('N2', 'ﻋﺎرف واﺋﻞ ﺣﻤﺰة ﻣﺤﻤﺪ ﺟﻌﻔﺮ واﺋﻞ ﻣﻨﺎوﻟﺔ', '251002949')
    ];
    const res = applyHistoryConsistencyGuard(incoming, history);
    expect(res.summary.conflictCount).toBe(0);
    expect(res.summary.heldBackCount).toBe(0);
    expect(res.summary.firstTimeCount).toBe(2);
    expect(res.warnings).toEqual([]);
  });

  test('conflicting automatic name_match is held back to Missing ID with warning', () => {
    const history = [histDep('H1', 'رزينة خالد علي صالح', '231002395', { value_date: '2026-11-29' })];
    const incoming = [histDep('N1', 'رزينه خالد علي صالح', '261002871', { match_source: 'name_match' })];
    const res = applyHistoryConsistencyGuard(incoming, history);
    expect(res.summary).toEqual({ consistentCount: 0, firstTimeCount: 0, conflictCount: 0, heldBackCount: 1, directoryMismatchCount: 0 });
    expect(res.rows[0]).toMatchObject({
      student_id: '',
      student_level: null,
      matched_student_name: '',
      id_status: 'Missing ID',
      match_source: 'unmatched'
    });
    expect(res.byRef.get('N1')).toMatchObject({
      status: 'conflict',
      heldBack: true,
      heldBackCandidateId: '261002871'
    });
    expect(res.warnings[0]).toMatch(/261002871.*231002395.*H1/);
  });

  test('conflicting statement_id keeps its ID and emits a prominent warning naming prior ref(s)', () => {
    const history = [
      histDep('H1', 'رزينه خالد علي صالح', '261002871', { match_source: 'manual' }),
      histDep('H2', 'رزينه خالد علي صالح', '261002871', { match_source: 'manual' })
    ];
    const incoming = [histDep('N1', 'رزينة خالد علي صالح', '231002395', { match_source: 'statement_id' })];
    const res = applyHistoryConsistencyGuard(incoming, history);
    expect(res.summary).toEqual({ consistentCount: 0, firstTimeCount: 0, conflictCount: 1, heldBackCount: 0, directoryMismatchCount: 0 });
    expect(res.rows[0].student_id).toBe('231002395');
    expect(res.warnings[0]).toMatch(/History conflict.*231002395.*261002871 \(2×\).*H1, H2/);
  });

  test('teller typo check catches bank-slip ID belonging to a different student in the directory', () => {
    const razina = { student_id: '231002395', full_name: 'Razina khaled ali', arabic_name: 'رزينة خالد علي صالح', guardian_name: 'khaled ali saleh' };
    const other = { student_id: '261002871', full_name: 'AYA KHALED ALI', arabic_name: 'اية خالد علي السناني', guardian_name: 'HUDA SALEH' };

    expect(checkDepositDirectoryNameMatch(histDep('T1', 'رزينه خالد علي صالح', '231002395'), razina).status).toBe('match');
    expect(checkDepositDirectoryNameMatch(histDep('T2', 'ABEER MAZEN محمد ابوالعلا', '241002241'), { full_name: 'Abeer Mazen Aladimi', arabic_name: 'عبير مازن الاديمي' }).status).toBe('match');
    expect(checkDepositDirectoryNameMatch(histDep('T3', 'ABDULSALAM EMAD', '222000008'), { full_name: 'ABDALSALAM E ALZAQZOUQ', arabic_name: '' }).status).toBe('match');
    expect(checkDepositDirectoryNameMatch(histDep('T4', 'EF Language Learning Solutions AG', '222000008', { deposit_method: 'SWIFT Transfer' }), other).status).toBe('unchecked');
    expect(checkDepositDirectoryNameMatch(histDep('T5', 'AELGAWADPLASTICS LTD', '231002099'), other).status).toBe('unchecked');

    const mismatch = checkDepositDirectoryNameMatch(histDep('T6', 'لوجين طارق بركات', '261002871'), other);
    expect(mismatch.status).toBe('mismatch');
    expect(mismatch.message).toMatch(/Teller typo check: ID 261002871.*AYA KHALED ALI.*لوجين طارق بركات/);

    const dirMap = new Map([['261002871', other]]);
    const guarded = applyHistoryConsistencyGuard([histDep('T6', 'لوجين طارق بركات', '261002871')], [], dirMap);
    expect(guarded.summary.directoryMismatchCount).toBe(1);
    expect(guarded.byRef.get('T6').status).toBe('conflict');
    expect(guarded.warnings[0]).toMatch(/Teller typo check/);
  });

  test('intra-statement conflict catches the same name appearing twice with different IDs in one batch', () => {
    const batch = [
      histDep('B1', 'لوجين طارق بركات', '241002692'),
      histDep('B2', 'لوجين طارق بركات', '241002999')
    ];
    const res = applyHistoryConsistencyGuard(batch, []);
    expect(res.summary.conflictCount).toBe(2);
    expect(res.warnings).toHaveLength(2);
    expect(res.warnings[0]).toMatch(/B1:.*241002999.*B2/);
    expect(res.warnings[1]).toMatch(/B2:.*241002692.*B1/);
    const idx = buildHistoricalNameIndex([]);
    expect(checkDepositHistoryConsistency(batch[0], idx, batch).status).toBe('conflict');
  });
});

describe('filterForeignRowsBySearch', () => {
  const sampleRows = [
    {
      reference_number: 'FJB2626358954477',
      transaction_ref: 'TXN1',
      student_id: '261002871',
      extracted_name: 'رزينه خالد علي صالح',
      matched_student_name: 'Razina khaled ali',
      description: 'Cash Deposit رزينه خالد علي صالح',
      mapping: 'Tuition',
      bank: 'NuMisrUsd5'
    },
    {
      reference_number: 'FJB2626358958317',
      transaction_ref: 'TXN2',
      student_id: '261002871',
      extracted_name: 'رزينه خالد علي صالح',
      matched_student_name: 'Razina khaled ali',
      description: 'Cash Deposit رزينه خالد علي صالح',
      mapping: 'Tuition',
      bank: 'NuMisrUsd5'
    },
    {
      reference_number: 'FJB2633368060880',
      transaction_ref: 'TXN3',
      student_id: '231002395',
      extracted_name: 'رزينة خالد علي صالح',
      matched_student_name: 'Razina khaled ali',
      description: 'Cash Deposit | رزينه خالد علي صالح - 231002395',
      mapping: 'Tuition',
      bank: 'NuMisrUsd5'
    },
    {
      reference_number: 'FJB2636171446266',
      transaction_ref: 'TXN4',
      student_id: '241002692',
      extracted_name: 'لوجين طارق بركات',
      matched_student_name: 'Lujain Tarek Barakat',
      description: 'Cash Deposit لوجين طارق بركات',
      mapping: 'Other Fees',
      bank: 'NuMisrUsd5'
    }
  ];

  test('matches comma-separated reference numbers', () => {
    const res = filterForeignRowsBySearch(sampleRows, 'FJB2626358954477,FJB2626358958317,FJB2633368060880');
    expect(res.map(r => r.reference_number)).toEqual([
      'FJB2626358954477',
      'FJB2626358958317',
      'FJB2633368060880'
    ]);
  });

  test('matches newline/tab/semicolon-separated mix of student IDs and reference numbers', () => {
    const res = filterForeignRowsBySearch(sampleRows, '231002395\nFJB2636171446266\t;TXN1');
    expect(res.map(r => r.reference_number)).toEqual([
      'FJB2626358954477',
      'FJB2633368060880',
      'FJB2636171446266'
    ]);
  });

  test('matches comma-separated Arabic names with Arabic normalization', () => {
    const res = filterForeignRowsBySearch(sampleRows, 'رزينة خالد, لوجين');
    expect(res).toHaveLength(4);
  });

  test('single partial search still matches description, mapping, bank, name, ID, and ref', () => {
    expect(filterForeignRowsBySearch(sampleRows, 'Other Fees').map(r => r.reference_number)).toEqual(['FJB2636171446266']);
    expect(filterForeignRowsBySearch(sampleRows, 'numisrusd5')).toHaveLength(4);
    expect(filterForeignRowsBySearch(sampleRows, 'لوجين').map(r => r.student_id)).toEqual(['241002692']);
    expect(filterForeignRowsBySearch(sampleRows, '231002395').map(r => r.reference_number)).toEqual(['FJB2633368060880']);
    expect(filterForeignRowsBySearch(sampleRows, 'FJB2633368').map(r => r.reference_number)).toEqual(['FJB2633368060880']);
  });
});

describe('api/bm-imports', () => {
  let db;
  let admin;
  let operator;
  let viewer;

  async function call(handler, body, token) {
    let out = '';
    const res = { statusCode: 200, setHeader() {}, end(c) { out = c || ''; } };
    await handler({ method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {}, body }, res);
    return { status: res.statusCode, body: JSON.parse(out || '{}') };
  }
  const save = (deposits, over = {}, token = operator) => call(importsHandler, { action: 'save', deposits, statements: [statement()], ...over }, token);
  const undo = (import_id, over = {}) => call(importsHandler, { action: 'undo', import_id, ...over }, admin);
  const row = async ref => (await db.execute({ sql: 'SELECT * FROM foreign_transactions WHERE reference_number = ?', args: [ref] })).rows[0];
  const closeMonth = m => db.execute({ sql: "INSERT INTO closed_periods (period_month, is_closed, closed_by) VALUES (?, 1, 'admin')", args: [m] });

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

  test('schema.sql and the self-created tables are the same', () => {
    const norm = s => s.replace(/\s+/g, ' ').replace(/;$/, '');
    for (const sql of BM_IMPORTS_SCHEMA_SQL) expect(norm(schemaSql)).toContain(norm(sql));
  });

  test('roles: viewers read history, operators save, only admins undo', async () => {
    expect((await call(importsHandler, { action: 'history' })).status).toBe(401);
    expect((await call(importsHandler, { action: 'history' }, viewer)).status).toBe(200);
    expect((await save([dep('R1')], {}, viewer)).status).toBe(403);
    const { body } = await save([dep('R1')]);
    expect((await call(importsHandler, { action: 'undo', import_id: body.import_id }, operator)).status).toBe(403);
    expect((await call(importsHandler, { action: 'constructor' }, admin)).status).toBe(400);
  });

  test('importing twice adds nothing; a changed amount needs confirmation', async () => {
    expect((await save([dep('R1'), dep('R2')])).body).toMatchObject({ added: 2, updated: 0 });
    expect((await save([dep('R1'), dep('R2')])).body).toMatchObject({ added: 0, updated: 0, same: 2 });

    expect((await save([dep('R1', { amount: 150 })])).body).toMatchObject({ kept: 1, updated: 0 });
    expect((await row('R1')).amount).toBe(100);

    const before = bmReviewValues(await row('R1'));
    expect((await save([dep('R1', { amount: 150 })], { confirmed: [{ reference_number: 'R1', before }] })).body).toMatchObject({ updated: 1 });
    expect((await row('R1')).amount).toBe(150);
    // The reviewer saw 100, but it is 150 by now.
    const stale = await save([dep('R1', { amount: 170 }), dep('R9')], { confirmed: [{ reference_number: 'R1', before }] });
    expect(stale.status).toBe(409);
    expect(await row('R9')).toBeUndefined();
  });

  test('manual matches and ERP postings survive a confirmed update; a missing student is filled in', async () => {
    await save([dep('MAN'), dep('ERP'), dep('FILL')]);
    await db.execute("UPDATE foreign_transactions SET student_id = '231000009', id_status = 'Valid', match_source = 'manual' WHERE reference_number = 'MAN'");
    await db.execute("UPDATE foreign_transactions SET erp_batch_number = 'B1' WHERE reference_number = 'ERP'");
    const confirmed = await Promise.all(['MAN', 'ERP'].map(async r => ({ reference_number: r, before: bmReviewValues(await row(r)) })));
    const res = await save([dep('MAN', { amount: 120, ...matched }), dep('ERP', { amount: 120 }), dep('FILL', matched)], { confirmed });
    expect(res.body).toMatchObject({ updated: 2, kept: 1 });
    expect(await row('MAN')).toMatchObject({ amount: 120, student_id: '231000009', match_source: 'manual' });
    expect(await row('ERP')).toMatchObject({ amount: 100, erp_batch_number: 'B1' });
    expect(await row('FILL')).toMatchObject({ student_id: '231000001', id_status: 'Valid' });
  });

  test('closed months block new deposits but not a statement that only repeats them', async () => {
    await save([dep('R1')]);
    await closeMonth('2026-10');
    expect((await save([dep('R1'), dep('R2')])).status).toBe(403);
    expect((await save([dep('R1')])).body).toMatchObject({ same: 1 });
  });

  test('bad input is refused and nothing is saved', async () => {
    expect((await save([dep('R1'), dep('R2', { amount: 'x' })])).status).toBe(400);
    expect((await save([dep('R1', { value_date: '05/10/2026' })])).status).toBe(400);
    expect((await save([], { statements: [] })).status).toBe(400);
    expect(await row('R1')).toBeUndefined();
    // a month without deposits still records its balances
    expect((await save([])).status).toBe(200);
  });

  test('context returns stored rows, closed months, balances of active imports, and valid history', async () => {
    const { body } = await save([dep('R1', { ...matched, extracted_name: 'Test History Student' })]);
    await closeMonth('2026-08');
    const ctx = () => call(importsHandler, { action: 'context', references: ['R1', 'NOPE'], accounts: ['7700'] }, operator);
    const res = (await ctx()).body;
    expect(res.existing.map(r => r.reference_number)).toEqual(['R1']);
    expect(res.closed_months).toEqual(['2026-08']);
    expect(res.statements).toEqual([expect.objectContaining({ opening_balance: 10, closing_balance: 210 })]);
    expect(res.history).toEqual([expect.objectContaining({
      reference_number: 'R1',
      student_id: '231000001',
      extracted_name: 'Test History Student',
      id_status: 'Valid'
    })]);
    await undo(body.import_id);
    expect((await ctx()).body.statements).toEqual([]);
  });

  test('undo deletes what was added and restores what was changed', async () => {
    await save([dep('OLD')]);
    const before = bmReviewValues(await row('OLD'));
    const { body } = await save([dep('OLD', { amount: 150 }), dep('NEW')], { confirmed: [{ reference_number: 'OLD', before }] });
    const res = await undo(body.import_id);
    expect(res.body).toMatchObject({ delete_count: 1, restore_count: 1, kept: [] });
    expect(await row('NEW')).toBeUndefined();
    expect((await row('OLD')).amount).toBe(100);
    expect((await undo(body.import_id)).status).toBe(409);
    const audit = await db.execute("SELECT user_email FROM audit_logs WHERE action = 'BM Statement Import Undone'");
    expect(audit.rows.map(r => r.user_email)).toEqual(['admin@nu.edu.eg']);
  });

  test('undo keeps deposits posted to the ERP or A/R and those in closed months', async () => {
    const { body } = await save([dep('ERP'), dep('AR'), dep('CLOSED', { value_date: '2026-11-02' }), dep('FREE')]);
    await db.execute("UPDATE foreign_transactions SET erp_batch_number = 'B1' WHERE reference_number = 'ERP'");
    await closeMonth('2026-11');
    const res = await undo(body.import_id, { ar_posted: ['AR'] });
    expect(res.body.delete_count).toBe(1);
    expect(res.body.kept.map(k => k.reference_number).sort()).toEqual(['AR', 'CLOSED', 'ERP']);
    expect(await row('FREE')).toBeUndefined();
    for (const ref of ['ERP', 'AR', 'CLOSED']) expect(await row(ref)).toBeDefined();
  });

  test('a deposit in a later import stays until that import is undone too', async () => {
    const first = (await save([dep('R1'), dep('R2')])).body;
    const second = (await save([dep('R1')])).body;
    expect((await undo(first.import_id)).body).toMatchObject({ delete_count: 1, kept: [{ reference_number: 'R1', reason: 'also in a later import' }] });
    expect(await row('R1')).toBeDefined();
    expect((await undo(second.import_id)).body.delete_count).toBe(1);
    expect(await row('R1')).toBeUndefined();
  });

  test('undo restores the bank values but keeps a student matched afterwards', async () => {
    await save([dep('R1')]);
    const before = bmReviewValues(await row('R1'));
    const { body } = await save([dep('R1', { amount: 150 })], { confirmed: [{ reference_number: 'R1', before }] });
    await db.execute("UPDATE foreign_transactions SET student_id = '231000009', id_status = 'Valid', match_source = 'manual' WHERE reference_number = 'R1'");
    expect((await undo(body.import_id)).body.restore_count).toBe(1);
    expect(await row('R1')).toMatchObject({ amount: 100, student_id: '231000009', match_source: 'manual' });
  });
});
