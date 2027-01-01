// Banque Misr statement imports: what each import added or changed, so it can be reviewed and undone,
// and each statement's opening / closing balance, so a missing statement is noticed.
// Tables are also in turso/schema.sql; they are created here on first use.
import crypto from 'node:crypto';
import { withDbRetry, withDbWriteRetry } from './db.js';
import { resolveStudentLevelsBatch } from './rbac.js';
import {
  BM_STATEMENT_FIELDS,
  FOREIGN_STUDENT_MATCH_FIELDS,
  bmReviewValues,
  mergeExistingForeignMatch,
  planBmImport,
  planBmUndoRow
} from '../../bm-import-plan.js';

export const MAX_IMPORT_ROWS = 5000;
const CHUNK = 400;

export const BM_IMPORTS_SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS bm_imports (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    import_id     TEXT UNIQUE NOT NULL,
    created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    user_email    TEXT NOT NULL,
    file_names    TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'active',
    added_count   INTEGER NOT NULL DEFAULT 0,
    updated_count INTEGER NOT NULL DEFAULT 0,
    same_count    INTEGER NOT NULL DEFAULT 0,
    kept_count    INTEGER NOT NULL DEFAULT 0,
    undone_at     TEXT,
    undone_by     TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS bm_import_statements (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    import_id       TEXT NOT NULL,
    file_name       TEXT,
    account_number  TEXT,
    currency        TEXT,
    date_from       TEXT,
    date_to         TEXT,
    opening_balance REAL,
    closing_balance REAL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_bm_import_statements_account ON bm_import_statements(account_number, date_from)',
  `CREATE TABLE IF NOT EXISTS bm_import_rows (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    import_id        TEXT NOT NULL,
    reference_number TEXT NOT NULL,
    action           TEXT NOT NULL,
    before_json      TEXT,
    after_json       TEXT,
    unchanged_check  INTEGER NOT NULL DEFAULT 1,
    undo_result      TEXT NOT NULL DEFAULT '',
    UNIQUE (import_id, reference_number)
  )`,
  'CREATE INDEX IF NOT EXISTS idx_bm_import_rows_ref ON bm_import_rows(reference_number)'
];

const ensured = new WeakSet();

export async function ensureBmImportsSchema(db) {
  if (ensured.has(db)) return;
  for (const sql of BM_IMPORTS_SCHEMA_SQL) await withDbRetry(() => db.execute(sql));
  ensured.add(db);
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

const clip = (v, max) => {
  const s = String(v ?? '').trim();
  return s ? s.slice(0, max) : null;
};
const isIsoDate = v => /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(String(v || ''));
const numOrNull = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 100) / 100);

function cleanDeposit(raw) {
  const ref = clip(raw?.reference_number, 64);
  if (!ref) throw httpError(400, 'A deposit has no reference number.');
  const amount = numOrNull(raw.amount);
  if (amount === null || amount <= 0) throw httpError(400, `Deposit ${ref} has no valid amount.`);
  const valueDate = clip(raw.value_date, 10) || clip(raw.transaction_date, 10);
  if (!isIsoDate(valueDate)) throw httpError(400, `Deposit ${ref} has no valid date.`);
  const txDate = clip(raw.transaction_date, 10);
  return {
    reference_number: ref,
    transaction_ref: clip(raw.transaction_ref, 64),
    transaction_code: clip(raw.transaction_code, 20) || 'CHF',
    event: clip(raw.event, 20) || 'INIT',
    value_date: valueDate,
    transaction_date: isIsoDate(txDate) ? txDate : valueDate,
    transaction_datetime: clip(raw.transaction_datetime, 40),
    amount,
    currency: (clip(raw.currency, 3) || 'USD').toUpperCase(),
    account_number: clip(raw.account_number, 40),
    extracted_name: clip(raw.extracted_name, 300),
    handler_name: clip(raw.handler_name, 300),
    deposit_method: clip(raw.deposit_method, 60) || 'Cash Deposit',
    description: clip(raw.description, 2000),
    student_id: clip(raw.student_id, 40),
    student_level: null,
    matched_student_name: clip(raw.matched_student_name, 300),
    id_status: clip(raw.id_status, 120) || 'Missing ID',
    match_source: clip(raw.match_source, 40) || 'unmatched'
  };
}

function cleanStatement(raw) {
  return {
    file_name: clip(raw?.file_name, 200),
    account_number: clip(raw?.account_number, 40),
    currency: (clip(raw?.currency, 3) || 'USD').toUpperCase(),
    date_from: isIsoDate(raw?.date_from) ? raw.date_from : null,
    date_to: isIsoDate(raw?.date_to) ? raw.date_to : null,
    opening_balance: numOrNull(raw?.opening_balance),
    closing_balance: numOrNull(raw?.closing_balance)
  };
}

async function selectIn(db, sqlFor, values) {
  const rows = [];
  for (let i = 0; i < values.length; i += CHUNK) {
    const chunk = values.slice(i, i + CHUNK);
    const res = await withDbRetry(() => db.execute({ sql: sqlFor(chunk.map(() => '?').join(', ')), args: chunk }));
    rows.push(...res.rows.map(r => ({ ...r })));
  }
  return rows;
}

const loadDeposits = (db, refs) =>
  selectIn(db, marks => `SELECT * FROM foreign_transactions WHERE reference_number IN (${marks})`, refs);

export async function loadClosedMonths(db) {
  const res = await withDbRetry(() => db.execute('SELECT period_month FROM closed_periods WHERE is_closed = 1'));
  return new Set(res.rows.map(r => String(r.period_month)));
}
const closedTest = months => d => months.has(String(d || '').slice(0, 7));

const uniqueText = (list, max) => [...new Set((Array.isArray(list) ? list : []).map(v => clip(v, max)).filter(Boolean))];

/** What the browser needs to build the import preview. */
export async function getBmImportContext(db, { references, accounts }) {
  await ensureBmImportsSchema(db);
  const refs = uniqueText(references, 64);
  if (refs.length > MAX_IMPORT_ROWS) throw httpError(413, `A statement may hold at most ${MAX_IMPORT_ROWS} deposits.`);
  const existing = await loadDeposits(db, refs);
  const months = await loadClosedMonths(db);
  const statements = await selectIn(db, marks => `SELECT s.account_number, s.date_from, s.date_to, s.opening_balance, s.closing_balance
    FROM bm_import_statements s JOIN bm_imports i ON i.import_id = s.import_id
    WHERE i.status = 'active' AND s.account_number IN (${marks})`, uniqueText(accounts, 40).slice(0, 50));
  const historyRes = await withDbRetry(() => db.execute(
    `SELECT reference_number, value_date, student_id, extracted_name, handler_name, matched_student_name, id_status, match_source
     FROM foreign_transactions
     WHERE id_status = 'Valid' AND TRIM(COALESCE(student_id, '')) != ''`
  ));
  const history = historyRes.rows.map(r => ({ ...r }));
  return { existing, closed_months: [...months], statements, history };
}

// NOT NULL columns double as assertions: when the stored row is no longer what was reviewed, the
// CASE yields NULL, the statement fails and the whole batch is rolled back.
function unchangedCheck(stored) {
  return {
    sql: `(CASE WHEN EXISTS (SELECT 1 FROM foreign_transactions WHERE reference_number = ? AND amount IS ? AND value_date IS ?
            AND description IS ? AND student_id IS ? AND match_source IS ? AND COALESCE(TRIM(erp_batch_number), '') = '') THEN 1 END)`,
    args: [stored.reference_number, stored.amount, stored.value_date, stored.description, stored.student_id, stored.match_source]
  };
}

const ALL_FIELDS = [...BM_STATEMENT_FIELDS, ...FOREIGN_STUDENT_MATCH_FIELDS];
const pick = (row, fields) => Object.fromEntries(fields.map(f => [f, row?.[f] ?? null]));
const updateDeposit = (ref, fields, values) => ({
  sql: `UPDATE foreign_transactions SET ${fields.map(f => `${f} = ?`).join(', ')}, updated_at = datetime('now') WHERE reference_number = ?`,
  args: [...fields.map(f => values?.[f] ?? null), ref]
});

function auditStatement(user, action, refs, details) {
  const shown = refs.slice(0, 50).join(', ') + (refs.length > 50 ? ` … (+${refs.length - 50})` : '');
  return {
    sql: 'INSERT INTO audit_logs (user_email, action, affected_references, details) VALUES (?, ?, ?, ?)',
    args: [user.email, action, shown, JSON.stringify(details)]
  };
}

async function runBatch(db, stmts) {
  try {
    await withDbWriteRetry(() => db.batch(stmts, 'write'));
  } catch (err) {
    const msg = String(err?.message || '');
    if (/period is closed/i.test(msg)) {
      throw httpError(403, 'An accounting period of these deposits is closed. Reopen it in Admin first. Nothing was changed.');
    }
    if (/UNIQUE constraint|NOT NULL constraint/i.test(msg)) {
      throw httpError(409, 'These deposits were changed by someone else in the meantime. Nothing was changed. Open the statement or import again to see the current values.');
    }
    throw err;
  }
}

/**
 * Saves a reviewed statement in one transaction.
 * confirmed: [{ reference_number, before }]: the changed deposits the user agreed to overwrite, with
 * the stored values they were shown. Any other changed deposit is left as it is.
 */
export async function saveBmImport(db, user, { deposits, statements, confirmed }) {
  await ensureBmImportsSchema(db);
  if (!Array.isArray(deposits)) throw httpError(400, 'There are no deposits to save.');
  if (deposits.length > MAX_IMPORT_ROWS) throw httpError(413, `A statement may hold at most ${MAX_IMPORT_ROWS} deposits.`);
  const rows = deposits.map(cleanDeposit);
  const files = (Array.isArray(statements) ? statements : []).slice(0, 50).map(cleanStatement);
  // A month without deposits is still worth recording: its balances prove nothing is missing.
  if (rows.length === 0 && !files.some(f => f.account_number && f.date_from && f.date_to)) throw httpError(400, 'There are no deposits to save.');

  const levels = await resolveStudentLevelsBatch(db, rows.map(r => r.student_id));
  for (const r of rows) r.student_level = levels.get(String(r.student_id || '')) ?? null;

  const existing = await loadDeposits(db, [...new Set(rows.map(r => r.reference_number))]);
  const plan = planBmImport(rows, existing, closedTest(await loadClosedMonths(db)));
  const closed = plan.items.filter(i => i.action === 'closed');
  if (closed.length > 0) {
    throw httpError(403, `${closed.length} new deposit(s) fall in a closed accounting period (first: ${closed[0].reference_number}). Reopen the period in Admin first. Nothing was saved.`);
  }

  const confirmedByRef = new Map((Array.isArray(confirmed) ? confirmed : []).map(c => [String(c?.reference_number || ''), c?.before]));
  const importId = crypto.randomUUID();
  const stmts = [];
  const counts = { added: 0, updated: 0, same: 0, kept: 0 };
  const touched = [];

  for (const item of plan.items) {
    const { reference_number: ref, incoming, existing: stored } = item;
    if (item.action === 'new') {
      const cols = ['reference_number', ...ALL_FIELDS];
      stmts.push({
        sql: `INSERT INTO foreign_transactions (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
        args: cols.map(c => incoming[c] ?? null)
      }, {
        sql: "INSERT INTO bm_import_rows (import_id, reference_number, action, after_json) VALUES (?, ?, 'new', ?)",
        args: [importId, ref, JSON.stringify(pick(incoming, ALL_FIELDS))]
      });
      counts.added++;
      touched.push(ref);
      continue;
    }

    const apply = item.action === 'changed' && confirmedByRef.has(ref);
    if (apply && JSON.stringify(bmReviewValues(stored)) !== JSON.stringify(bmReviewValues(confirmedByRef.get(ref)))) {
      throw httpError(409, `Deposit ${ref} was changed by someone else since you opened this statement. Nothing was saved. Load the statement again to see the current values.`);
    }
    if (!apply && !item.fill) {
      stmts.push({ sql: "INSERT INTO bm_import_rows (import_id, reference_number, action) VALUES (?, ?, 'same')", args: [importId, ref] });
      if (item.action === 'same') counts.same++;
      else counts.kept++;
      continue;
    }

    // Confirmed: take the statement's values. Not confirmed: only fill in the missing student.
    const values = apply ? mergeExistingForeignMatch(incoming, stored) : incoming;
    const fields = apply ? ALL_FIELDS : FOREIGN_STUDENT_MATCH_FIELDS;
    const check = unchangedCheck(stored);
    stmts.push({
      sql: `INSERT INTO bm_import_rows (import_id, reference_number, action, before_json, after_json, unchanged_check)
            VALUES (?, ?, 'updated', ?, ?, ${check.sql})`,
      args: [importId, ref, JSON.stringify(pick(stored, ALL_FIELDS)), JSON.stringify({ ...pick(stored, ALL_FIELDS), ...pick(values, fields) }), ...check.args]
    }, updateDeposit(ref, fields, values));
    counts.updated++;
    touched.push(ref);
  }

  const fileNames = files.map(f => f.file_name).filter(Boolean).join(', ').slice(0, 1000) || 'statement';
  stmts.unshift({
    sql: 'INSERT INTO bm_imports (import_id, user_email, file_names, added_count, updated_count, same_count, kept_count) VALUES (?, ?, ?, ?, ?, ?, ?)',
    args: [importId, user.email, fileNames, counts.added, counts.updated, counts.same, counts.kept]
  });
  for (const f of files) {
    stmts.push({
      sql: `INSERT INTO bm_import_statements (import_id, file_name, account_number, currency, date_from, date_to, opening_balance, closing_balance)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [importId, f.file_name, f.account_number, f.currency, f.date_from, f.date_to, f.opening_balance, f.closing_balance]
    });
  }
  stmts.push(auditStatement(user, 'BM Statement Imported', touched, { import_id: importId, files: fileNames, ...counts }));
  await runBatch(db, stmts);
  return { import_id: importId, ...counts };
}

/** Latest imports, newest first, each with its statements. */
export async function listBmImports(db, { limit } = {}) {
  await ensureBmImportsSchema(db);
  const lim = Math.max(1, Math.min(200, Math.floor(Number(limit)) || 50));
  const res = await withDbRetry(() => db.execute({ sql: 'SELECT * FROM bm_imports ORDER BY id DESC LIMIT ?', args: [lim] }));
  const imports = res.rows.map(r => ({ ...r }));
  const statements = await selectIn(db, marks => `SELECT * FROM bm_import_statements WHERE import_id IN (${marks}) ORDER BY date_from`, imports.map(i => i.import_id));
  return { imports: imports.map(i => ({ ...i, statements: statements.filter(s => s.import_id === i.import_id) })) };
}

async function buildUndo(db, rawId, arPostedRefs) {
  await ensureBmImportsSchema(db);
  const importId = clip(rawId, 64);
  const impRes = await withDbRetry(() => db.execute({ sql: 'SELECT * FROM bm_imports WHERE import_id = ?', args: [importId] }));
  const imp = impRes.rows[0];
  if (!imp) throw httpError(404, 'This import was not found.');
  if (imp.status !== 'active') throw httpError(409, 'This import was already undone.');

  const rowsRes = await withDbRetry(() => db.execute({ sql: 'SELECT * FROM bm_import_rows WHERE import_id = ?', args: [importId] }));
  const entries = rowsRes.rows.map(r => ({
    ...r,
    before: r.before_json ? JSON.parse(r.before_json) : null,
    after: r.after_json ? JSON.parse(r.after_json) : null
  }));
  const current = new Map((await loadDeposits(db, entries.map(e => e.reference_number))).map(r => [r.reference_number, r]));
  const isClosed = closedTest(await loadClosedMonths(db));
  const laterRes = await withDbRetry(() => db.execute({
    sql: `SELECT r.id, r.reference_number FROM bm_import_rows r JOIN bm_imports i ON i.import_id = r.import_id
          WHERE i.status = 'active' AND i.id > ? AND r.reference_number IN (SELECT reference_number FROM bm_import_rows WHERE import_id = ?)
          ORDER BY i.id DESC`,
    args: [imp.id, importId]
  }));
  // Newest first, so the value left in the map is the earliest later import.
  const later = new Map(laterRes.rows.map(r => [r.reference_number, r.id]));
  const arPosted = new Set((Array.isArray(arPostedRefs) ? arPostedRefs : []).map(String));
  const items = entries.map(entry => {
    const ref = entry.reference_number;
    const stored = current.get(ref) || null;
    return {
      entry,
      stored,
      laterRowId: later.get(ref) ?? null,
      ...planBmUndoRow(entry, stored, { isClosed, laterImport: later.has(ref), postedInAr: arPosted.has(ref) })
    };
  });
  const of = action => items.filter(i => i.action === action);
  const summary = {
    delete_count: of('delete').length,
    restore_count: of('restore').length,
    kept: of('keep').map(i => ({ reference_number: i.entry.reference_number, reason: i.reason }))
  };
  return { imp, items, summary };
}

/** What undoing would do now, without changing anything. */
export async function previewBmUndo(db, { import_id: importId, ar_posted: arPosted }) {
  const { items, summary } = await buildUndo(db, importId, arPosted);
  return {
    ...summary,
    references: items.filter(i => i.action === 'delete' || i.action === 'restore').map(i => i.entry.reference_number)
  };
}

export async function undoBmImport(db, user, { import_id: importId, ar_posted: arPosted }) {
  const { imp, items, summary } = await buildUndo(db, importId, arPosted);
  if (summary.delete_count + summary.restore_count === 0) {
    throw httpError(409, 'Nothing can be undone: this import changed nothing, or its deposits are posted, in a closed period, edited since, or part of a later import.');
  }
  const stmts = [{
    // status is NOT NULL: a second undo at the same moment fails here and rolls back.
    sql: "UPDATE bm_imports SET status = CASE WHEN status = 'active' THEN 'undone' END, undone_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), undone_by = ? WHERE id = ?",
    args: [user.email, imp.id]
  }];
  const touched = [];
  for (const { entry, stored, action, reason, laterRowId } of items) {
    const ref = entry.reference_number;
    if (action === 'delete' || action === 'restore') {
      const check = unchangedCheck(stored);
      stmts.push({
        sql: `UPDATE bm_import_rows SET unchanged_check = ${check.sql}, undo_result = ? WHERE id = ?`,
        args: [...check.args, action === 'delete' ? 'deleted' : 'restored', entry.id]
      });
      touched.push(ref);
    }
    if (action === 'delete') {
      stmts.push({ sql: 'DELETE FROM foreign_transactions WHERE reference_number = ?', args: [ref] });
    } else if (action === 'restore') {
      // The student stays when someone matched the deposit after the import.
      const sameStudent = String(stored.student_id || '') === String(entry.after?.student_id || '')
        && String(stored.match_source || '') === String(entry.after?.match_source || '');
      stmts.push(updateDeposit(ref, sameStudent ? ALL_FIELDS : BM_STATEMENT_FIELDS, entry.before));
    } else if (action === 'keep') {
      stmts.push({ sql: 'UPDATE bm_import_rows SET undo_result = ? WHERE id = ?', args: [`kept: ${reason}`, entry.id] });
      if (reason === 'also in a later import') {
        // Hand the origin over, so undoing that later import also reverses this one's part.
        stmts.push({
          sql: 'UPDATE bm_import_rows SET action = ?, before_json = ?, after_json = COALESCE(after_json, ?) WHERE id = ?',
          args: [entry.action, entry.before_json, entry.after_json, laterRowId]
        });
      }
    }
  }
  stmts.push(auditStatement(user, 'BM Statement Import Undone', touched, {
    import_id: imp.import_id, files: imp.file_names, imported_by: imp.user_email,
    deleted: summary.delete_count, restored: summary.restore_count, kept: summary.kept.length
  }));
  await runBatch(db, stmts);
  return summary;
}
