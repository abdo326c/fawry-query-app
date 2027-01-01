import { signServerPayload } from './auth.js';
import { ensureStudentLevelColumn } from './student-programs.js';
import { knownProgramLevel, studentLevel } from '../../program-catalog.js';

const ROLE_LEVELS = {
  none: 0,
  deactivated: 0,
  viewer: 1,
  operator: 2,
  accountant: 3,
  admin: 4
};

export const VALID_APP_ROLES = ['none', 'viewer', 'operator', 'accountant', 'admin'];
const LEGACY_ROLE_ORDER = ['viewer', 'operator', 'accountant', 'admin'];

export function normalizeAppRole(raw, fallback = 'none') {
  if (raw === null || raw === undefined || String(raw).trim() === '') return fallback;
  const norm = String(raw).trim().toLowerCase();
  if (norm === 'editor') return 'operator';
  return VALID_APP_ROLES.includes(norm) ? norm : fallback;
}

export function roleLevel(role) {
  return ROLE_LEVELS[String(role || 'none').toLowerCase()] || 0;
}

export function computeLegacyRole(paymentsRole, arRole) {
  const p = normalizeAppRole(paymentsRole, 'none');
  const a = normalizeAppRole(arRole, 'none');
  const best = roleLevel(p) >= roleLevel(a) ? p : a;
  return LEGACY_ROLE_ORDER.includes(best) ? best : 'viewer';
}

export function hasMinRole(userRole, requiredRole) {
  // An unknown/missing required role must never mean "anyone may do this".
  if (!Object.prototype.hasOwnProperty.call(ROLE_LEVELS, String(requiredRole || '').toLowerCase())) {
    return false;
  }
  return roleLevel(userRole) >= roleLevel(requiredRole);
}

/** Operations accepted by /api/query. Anything else is rejected before the permission check. */
export const QUERY_OPERATIONS = new Set(['select', 'insert', 'upsert', 'update', 'delete']);

/** Marker for operations nobody may perform through /api/query (only server-side RPCs may). */
export const NOBODY = 'nobody';

/**
 * Allowed tables and their per-operation minimum role, matching PostgreSQL RLS policies.
 */
export const TABLE_PERMISSIONS = {
  transactions:         { select: 'viewer', insert: 'operator',   update: 'operator',   delete: 'admin' },
  // Append-only: rows are moved in only by the archive RPC (server-side); nobody inserts, edits
  // or deletes them through the API.
  transactions_archive: { select: 'viewer', insert: NOBODY,       update: NOBODY,       delete: NOBODY },
  links:                { select: 'viewer', insert: 'operator',   update: 'operator',   delete: 'admin' },
  item_mappings:        { select: 'viewer', insert: 'accountant', update: 'accountant', delete: 'admin' },
  manual_fixes:         { select: 'viewer', insert: 'accountant', update: 'accountant', delete: 'admin' },
  student_master:       { select: 'viewer', insert: 'operator',   update: 'operator',   delete: 'admin' },
  payment_links:        { select: 'viewer', insert: 'operator',   update: 'operator',   delete: 'admin' },
  import_batches:       { select: 'viewer', insert: 'operator',   update: 'operator',   delete: 'admin' },
  // Append-only: nobody may edit or delete audit history through the API (the revert RPC
  // marks entries itself, server-side).
  audit_logs:           { select: 'viewer', insert: 'operator',   update: NOBODY,       delete: NOBODY },
  foreign_transactions: { select: 'viewer', insert: 'operator',   update: 'operator',   delete: 'admin' },
  exchange_rates:       { select: 'viewer', insert: 'operator',   update: 'operator',   delete: 'admin' },
  settlement_batches:   { select: 'viewer', insert: 'operator',   update: 'accountant', delete: 'admin' },
  // Only the set_accounting_period_lock RPC changes period locks (it requires a reason to unlock
  // and writes the audit entry in the same transaction).
  closed_periods:       { select: 'viewer', insert: NOBODY,       update: NOBODY,       delete: NOBODY },
  // Any signed-in user may read their OWN row; the full staff list needs accountant (query.js).
  user_roles:          { select: 'self_or_viewer', insert: 'admin', update: 'admin',   delete: 'admin' },
  // Written only by the server (api/_lib/write-log.js) after each /api/query write.
  api_write_log:       { select: 'admin',  insert: NOBODY,       update: NOBODY,       delete: NOBODY }
};

export const TABLE_BOOLEAN_COLS = {
  transactions: new Set(['is_settled']),
  transactions_archive: new Set(['is_settled']),
  user_roles: new Set(['is_active']),
  closed_periods: new Set(['is_closed'])
};

export const TABLE_JSON_COLS = {
  import_batches: new Set(['details']),
  audit_logs: new Set(['details']),
  settlement_batches: new Set(['summary_data'])
};

export const TABLE_DEFAULT_CONFLICT = {
  transactions: ['reference_number', 'item_price', 'check_column'],
  transactions_archive: ['reference_number', 'item_price', 'check_column'],
  links: ['payment_reference_number'],
  item_mappings: ['item_name'],
  manual_fixes: ['reference_number'],
  student_master: ['student_id'],
  payment_links: ['invoice_number'],
  import_batches: ['id'],
  audit_logs: ['id'],
  foreign_transactions: ['reference_number'],
  exchange_rates: ['rate_date', 'currency_pair'],
  settlement_batches: ['id'],
  closed_periods: ['period_month'],
  user_roles: ['email']
};

export const TABLE_COLUMNS = {
  transactions: new Set([
    'id', 'reference_number', 'payment_date', 'student_id', 'original_student_id',
    'raw_student_id', 'customer_mobile', 'customer_email', 'customer_national_id', 'total_amount', 'net_amount', 'fawry_fees',
    'payment_status', 'item_name', 'item_price', 'mapping', 'second_mapping',
    'merchant_name', 'bank', 'check_column', 'file_name', 'id_status', 'batch_id',
    'erp_batch_number', 'erp_voucher', 'is_settled', 'settlement_batch',
    'student_level', 'import_date'
  ]),
  transactions_archive: new Set([
    'id', 'reference_number', 'payment_date', 'student_id', 'original_student_id',
    'raw_student_id', 'customer_mobile', 'customer_email', 'customer_national_id', 'total_amount', 'net_amount', 'fawry_fees',
    'payment_status', 'item_name', 'item_price', 'mapping', 'second_mapping',
    'merchant_name', 'bank', 'check_column', 'file_name', 'id_status', 'batch_id',
    'erp_batch_number', 'erp_voucher', 'is_settled', 'settlement_batch',
    'student_level', 'import_date', 'archived_at', 'archived_by'
  ]),
  links: new Set([
    'id', 'invoice_number', 'customer_name', 'customer_mobile', 'customer_email',
    'payment_status', 'paid_amount', 'payment_reference_number',
    'customer_national_id', 'custom_input_value'
  ]),
  item_mappings: new Set([
    'id', 'item_name', 'adjusted_item_name', 'mapping', 'second_mapping', 'created_at'
  ]),
  manual_fixes: new Set([
    'id', 'reference_number', 'correct_id', 'item_name', 'mapping',
    'second_mapping', 'created_at'
  ]),
  student_master: new Set([
    'student_id', 'full_name', 'arabic_name', 'national_id', 'email',
    'personal_email', 'mobile', 'guardian_name', 'guardian_mobile',
    'college', 'program', 'level', 'source', 'updated_at'
  ]),
  payment_links: new Set([
    'id', 'name', 'amount', 'invoice_number', 'creation_date',
    'expiry_date', 'invoice_link', 'created_at'
  ]),
  import_batches: new Set([
    'id', 'user_email', 'file_name', 'status', 'records_processed',
    'records_inserted', 'details', 'created_at'
  ]),
  audit_logs: new Set([
    'id', 'user_email', 'action', 'affected_references', 'details', 'created_at'
  ]),
  foreign_transactions: new Set([
    'id', 'reference_number', 'transaction_ref', 'transaction_code', 'event',
    'value_date', 'transaction_date', 'transaction_datetime', 'amount', 'currency',
    'account_number', 'student_id', 'student_level', 'extracted_name',
    'matched_student_name', 'handler_name', 'deposit_method', 'description',
    'id_status', 'match_source', 'erp_batch_number', 'erp_voucher',
    'created_at', 'updated_at'
  ]),
  exchange_rates: new Set([
    'rate_date', 'currency_pair', 'rate', 'source', 'updated_by', 'updated_at'
  ]),
  settlement_batches: new Set([
    'id', 'created_at', 'user_email', 'batch_label', 'files_count',
    'total_stl_amount', 'total_sys_amount', 'net_variance', 'matched_count',
    'mismatch_count', 'missing_sys_count', 'missing_stl_count', 'summary_data'
  ]),
  closed_periods: new Set([
    'period_month', 'is_closed', 'closed_by', 'closed_at',
    'reopened_by', 'reopened_at', 'notes', 'updated_at'
  ]),
  user_roles: new Set([
    'email', 'role', 'ar_role', 'pg_role', 'ug_role', 'payments_role',
    'is_active', 'updated_by', 'updated_at'
  ]),
  api_write_log: new Set([
    'id', 'created_at', 'user_email', 'user_role', 'table_name', 'operation', 'row_count', 'filters', 'ip'
  ])
};

/**
 * "Who did this" columns. The server sets them to the signed-in user on every insert/upsert
 * (and, for "last changed by" columns, on update); a client can never name someone else.
 */
export const ATTRIBUTION_COLUMNS = {
  import_batches: { column: 'user_email', onUpdate: 'keep' },
  settlement_batches: { column: 'user_email', onUpdate: 'keep' },
  exchange_rates: { column: 'updated_by', onUpdate: 'set' },
  user_roles: { column: 'updated_by', onUpdate: 'set' }
};

export function assertValidTable(table) {
  if (!Object.prototype.hasOwnProperty.call(TABLE_PERMISSIONS, table)) {
    const err = new Error(`Table "${table}" is not accessible.`);
    err.status = 400;
    throw err;
  }
}

export function assertValidColumn(table, col) {
  const allowed = TABLE_COLUMNS[table];
  if (!allowed || !allowed.has(col)) {
    const err = new Error(`Invalid column "${col}" on table "${table}".`);
    err.status = 400;
    throw err;
  }
}

export function assertTableAccess(user, table, operation) {
  assertValidTable(table);
  if (!user) {
    const err = new Error('Authentication required.');
    err.status = 401;
    throw err;
  }
  if (!QUERY_OPERATIONS.has(operation)) {
    const err = new Error(`Unsupported operation: ${operation}`);
    err.status = 400;
    throw err;
  }
  const perms = TABLE_PERMISSIONS[table];
  // An upsert can both insert and overwrite rows, so it needs BOTH roles.
  const required = operation === 'upsert' ? [perms.insert, perms.update] : [perms[operation]];

  if (operation === 'select' && required[0] === 'self_or_viewer') {
    // Allowed for any authenticated user to read their own row (filtered in query.js if role < viewer)
    return;
  }
  if (!user.isActive || operation !== 'select' && roleLevel(user.role) === 0) {
    const err = new Error('Your account is not active.');
    err.status = 403;
    throw err;
  }
  for (const reqRole of required) {
    if (!reqRole || reqRole === NOBODY || !hasMinRole(user.role, reqRole)) {
      const err = new Error(reqRole === NOBODY
        ? `Access denied: ${operation} on ${table} is not allowed.`
        : `Access denied: requires ${reqRole || 'unknown'} role for ${operation} on ${table}.`);
      err.status = 403;
      throw err;
    }
  }
}

/**
 * Checks if any of the given YYYY-MM-DD dates fall in a closed accounting period.
 */
export async function assertPeriodsUnlocked(db, dates) {
  const months = new Set();
  for (const d of dates) {
    if (!d) continue;
    const m = String(d).trim().slice(0, 7);
    if (/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) {
      months.add(m);
    }
  }
  if (months.size === 0) return;

  const placeholders = [...months].map(() => '?').join(', ');
  const res = await db.execute({
    sql: `SELECT period_month FROM closed_periods WHERE is_closed = 1 AND period_month IN (${placeholders})`,
    args: [...months]
  });

  if (res.rows.length > 0) {
    const locked = res.rows.map(r => r.period_month).join(', ');
    const err = new Error(`Accounting period ${locked} is closed. Reopen the period in Admin before modifying these records.`);
    err.status = 403;
    throw err;
  }
}

/**
 * Classifies a student program string as 'PG' or 'UG', or null when the program text does not
 * say (callers then fall back to the student-ID pattern: 9xxxxxx = PG, 9 digits = UG).
 * Same keyword rule as rules.js classifyProgramLevelKeywords() -- keep the two in sync
 * (tests/money-erp-dashboard.test.js checks they agree). An unknown program is NOT guessed:
 * the old code silently called every unrecognised program UG while the UI called it PG.
 */
export function classifyProgramStudentLevel(program) {
  const prog = String(program ?? '').trim();
  if (!prog) return null;
  if (prog === 'UG' || prog === '(UG)' || /^\(UG\)(?![a-z0-9_])/i.test(prog)) return 'UG';
  if (prog === 'PG' || prog === '(PG)' || /^\(PG\)(?![a-z0-9_])/i.test(prog)) return 'PG';
  const known = knownProgramLevel(prog);
  if (known) return known;
  const cleanProg = prog.replace(/^\((?:UG|PG)\)\s*/i, '');
  const primarySegment = cleanProg.split('/')[0].trim();
  if (/^(graduate|postgraduate|post\s*grad|diploma|phd|doctorate|master|msc|mba|pg)\b/i.test(primarySegment)) return 'PG';
  if (/^(undergraduate|undergrad|bachelor|ug)\b/i.test(primarySegment)) return 'UG';
  if (/\b(undergraduate|undergrad|bachelor|ug)\b/i.test(cleanProg)) return 'UG';
  if (/\b(postgraduate|post\s*grad|graduate|masters?|msc|mba|phd|doctorate|diploma|pg)\b/i.test(cleanProg)) return 'PG';
  return null;
}

/**
 * The forms one student ID may be stored under, exact form first: as given, without leading
 * zeros ("018270055" -> "18270055"), and zero-padded to the ERP 9 digits ("18270055" ->
 * "018270055"). Always 3 entries (repeats allowed) so SQL can bind "IN (?, ?, ?)".
 * Mirrors the Postgres resolve_student_level() and the students screen's lookup.
 */
export function studentIdLookupVariants(studentId) {
  const sid = String(studentId ?? '').trim();
  const norm = sid.replace(/^0+(\d{4,})$/, '$1');
  const padded = /^\d+$/.test(norm) && norm.length < 9 ? norm.padStart(9, '0') : norm;
  return [sid, norm, padded];
}

/**
 * Resolves student_level ('UG' or 'PG') for a batch of student IDs in minimal queries.
 */
export async function resolveStudentLevelsBatch(db, studentIds) {
  const uniqueIds = [...new Set((studentIds || []).map(id => String(id || '').trim()).filter(Boolean))];
  const resultMap = new Map();
  if (uniqueIds.length === 0) return resultMap;

  // Transactions often carry the ERP 9-digit form ("018270055") while student_master has
  // "18270055" (or the reverse). Look every form up, or the student is "not found" and the
  // 9-digit fallback wrongly labels a PG student UG.
  const lookupIds = [...new Set(uniqueIds.flatMap(studentIdLookupVariants))];
  await ensureStudentLevelColumn(db);
  const rowMap = new Map();
  const CHUNK_SIZE = 400;
  for (let i = 0; i < lookupIds.length; i += CHUNK_SIZE) {
    const chunk = lookupIds.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const res = await db.execute({
      sql: `SELECT student_id, program, level FROM student_master WHERE student_id IN (${placeholders})`,
      args: chunk
    });
    for (const row of res.rows) {
      rowMap.set(String(row.student_id).trim(), row);
    }
  }

  for (const sid of uniqueIds) {
    const hit = studentIdLookupVariants(sid).find(v => rowMap.has(v));
    resultMap.set(sid, studentLevel({ program: rowMap.get(hit)?.program, level: rowMap.get(hit)?.level, student_id: sid }));
  }
  return resultMap;
}

/**
 * Resolves student_level ('UG' or 'PG') from student_master or student_id prefix.
 */
export async function resolveStudentLevel(db, studentId) {
  const sid = String(studentId || '').trim();
  if (!sid) return null;
  const map = await resolveStudentLevelsBatch(db, [sid]);
  return map.get(sid) ?? null;
}

/** Purpose label of the HMAC that marks a revert payload as accepted by the server. */
export const AUDIT_REVERT_SIG_PURPOSE = 'audit-revert-data-v1';

/** What the revert signature covers: the payload bound to its (immutable) author and action. */
export function auditRevertSigInput(userEmail, action, revertData) {
  return {
    u: String(userEmail || '').trim().toLowerCase(),
    a: action ?? null,
    d: revertData
  };
}

// Keys only the server may put in audit details: revert_snapshot is written only by the hygiene
// RPC/script, drive_folder_url only by the backup scripts, revert_sig only by this function.
const SERVER_ONLY_DETAIL_KEYS = ['revert_data', 'revert_snapshot', 'drive_folder_url', 'revert_sig'];

// Actions only server-side RPCs write; a forged one (even by an admin) would look like a real
// period lock / hygiene run in the audit trail.
const SERVER_ONLY_ACTIONS = new Set([
  'Audit Action Reverted',
  'Database Hygiene Audit',
  'Database Hygiene Rollback',
  'Accounting Period Closed',
  'Accounting Period Unlocked',
  'BM Statement Imported',
  'BM Statement Import Undone',
  'Student Programs Cleaned',
  'Student Programs Cleanup Undone',
  'Fawry Day Marked Checked',
  'Fawry Day Check Undone'
]);

const txContactColumnsEnsured = new WeakSet();

/** Adds customer_email and customer_national_id to transactions and transactions_archive on older DBs. */
export async function ensureTransactionContactColumns(db) {
  if (!db || txContactColumnsEnsured.has(db)) return;
  const alts = [
    'ALTER TABLE transactions ADD COLUMN customer_email TEXT',
    'ALTER TABLE transactions ADD COLUMN customer_national_id TEXT',
    'ALTER TABLE transactions_archive ADD COLUMN customer_email TEXT',
    'ALTER TABLE transactions_archive ADD COLUMN customer_national_id TEXT'
  ];
  for (const sql of alts) {
    try {
      await db.execute(sql);
    } catch (err) {
      const msg = String(err?.message || '').toLowerCase();
      if (msg.includes('no such table') || msg.includes('duplicate column') || msg.includes('already exists')) {
        continue;
      }
      throw err;
    }
  }
  txContactColumnsEnsured.add(db);
}

/**
 * Sanitizes an audit_logs insert coming through /api/query.
 *
 * Revert instructions (details.revert_data) are replayed by an admin's "Undo" with the admin's
 * privileges, so they must never be planted. Every server-only key is stripped from every insert;
 * then, only for accountant+ (the roles whose screens legitimately record undo data: mappings,
 * fixes, ERP export), the client's revert_data is put back together with an HMAC (revert_sig)
 * over {author, action, revert_data}. revert_audit_log_entry replays only payloads whose
 * signature verifies, so nothing written any other way (string-encoded details, direct DB edits,
 * payloads copied onto other entries, lower roles) can be replayed.
 */
export function sanitizeAuditLogRow(user, row) {
  if (SERVER_ONLY_ACTIONS.has(row.action)) {
    const err = new Error(`Access denied: "${row.action}" entries are written by the server only.`);
    err.status = 403;
    throw err;
  }

  const out = { ...row, user_email: user.email };
  // The server assigns the id and timestamp: no overwriting existing entries, no backdating.
  delete out.id;
  delete out.created_at;

  let details = out.details;
  if (typeof details === 'string') {
    try {
      details = JSON.parse(details);
    } catch {
      return out; // free text: nothing a revert could ever read from it
    }
  }
  if (!details || typeof details !== 'object' || Array.isArray(details)) {
    return out;
  }

  const cloned = { ...details };
  const revertData = cloned.revert_data;
  for (const key of SERVER_ONLY_DETAIL_KEYS) delete cloned[key];
  if (hasMinRole(user.role, 'accountant') && revertData && typeof revertData === 'object' && !Array.isArray(revertData)) {
    cloned.revert_data = revertData;
    cloned.revert_sig = signServerPayload(
      AUDIT_REVERT_SIG_PURPOSE,
      auditRevertSigInput(user.email, out.action, revertData)
    );
  }
  out.details = cloned;
  return out;
}
