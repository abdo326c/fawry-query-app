import { getDb, readJsonBody, sendJson, sendServerError, withDbRetry, withDbWriteRetry } from './_lib/db.js';
import {
  bumpTokenVersion,
  clearRoleCache,
  ensureAppRoleColumns,
  getAuthUser,
  PRIMARY_ADMIN_EMAIL,
  verifyServerPayload
} from './_lib/auth.js';
import { getCached, invalidateReadCache, setCached } from './_lib/cache.js';
import {
  assertPeriodsUnlocked,
  AUDIT_REVERT_SIG_PURPOSE,
  auditRevertSigInput,
  ensureTransactionContactColumns,
  hasMinRole,
  resolveStudentLevelsBatch,
  roleLevel
} from './_lib/rbac.js';
import { ensureNotificationsSchema, notificationStatement } from './_lib/notifications.js';
import { applyProgramCleanup, previewProgramCleanup, undoProgramCleanup } from './_lib/student-programs.js';
import {
  deleteExportTemplate,
  listExportTemplates,
  saveExportTemplate,
  setDefaultExportTemplate
} from './_lib/export-templates.js';

/** Most elements any array argument of an RPC may have (413 above). */
export const MAX_RPC_ARRAY = 5000;
const SYSTEM_AUDIT_EMAIL = 'system@nu.edu.eg';

/** True for a real calendar date written as YYYY-MM-DD. */
function isIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

// Same rule as rules.js isIdValidationExempt(): the label contains the WORD dip / diploma /
// workshop / workshops (JS /\b(dip|diploma|workshops?)\b/). SQLite has no regex, so the word
// boundary is expressed with GLOB character classes: the token must be preceded and followed by
// the string edge or a non-word character ([^a-z0-9_], which -- like JS \b -- also treats
// non-ASCII characters as non-word). Kept in sync with app-utils.js SUPABASE_EXEMPT_OR_FILTER
// by tests/money-erp-dashboard.test.js.
const EXEMPT_LABEL_TOKENS = ['dip', 'diploma', 'workshop', 'workshops'];
function exemptWordMatchSql(col) {
  const v = `LOWER(COALESCE(${col}, ''))`;
  const nw = '[^a-z0-9_]';
  return EXEMPT_LABEL_TOKENS.map(t =>
    `${v} = '${t}' OR ${v} GLOB '${t}${nw}*' OR ${v} GLOB '*${nw}${t}' OR ${v} GLOB '*${nw}${t}${nw}*'`
  ).join('\n  OR ');
}
export const EXEMPT_MAPPING_SQL = `(
  ${exemptWordMatchSql('mapping')}
  OR ${exemptWordMatchSql('second_mapping')}
)`;

/**
 * Statements that undo an "ERP References Recorded" audit entry. Only the ids / references the
 * entry recorded are cleared (new entries: revert_data.stamped_ids / stamped_refs; older entries:
 * previous_rows), and -- when the entry names its batch -- only while they still carry that batch,
 * so rows another recording stamped with the same batch number are left alone.
 * countIndices are the statements whose rowsAffected make up the restored count.
 */
export function buildErpRevertStatements(tbl, revertData = {}) {
  const table = tbl === 'foreign_transactions_erp' ? 'foreign_transactions' : 'transactions';
  const batchNum = String(revertData.batch_number || '').trim();
  const stmts = [];
  const countIndices = [];
  const guard = batchNum ? ' AND erp_batch_number = ?' : '';
  const guardArgs = batchNum ? [batchNum] : [];
  const pushInChunks = (column, keys, setSql, setArgs) => {
    for (let i = 0; i < keys.length; i += 400) {
      const slice = keys.slice(i, i + 400);
      countIndices.push(stmts.length);
      stmts.push({
        sql: `UPDATE ${table} SET ${setSql} WHERE ${column} IN (${slice.map(() => '?').join(', ')})${guard}`,
        args: [...setArgs, ...slice, ...guardArgs]
      });
    }
  };

  const stampedIds = Array.isArray(revertData.stamped_ids) ? revertData.stamped_ids : null;
  const stampedRefs = Array.isArray(revertData.stamped_refs) ? revertData.stamped_refs : null;
  if (stampedIds && table === 'transactions') {
    const ids = stampedIds.map(Number).filter(Number.isFinite);
    pushInChunks('id', ids, 'erp_batch_number = NULL, erp_voucher = NULL', []);
    return { stmts, countIndices };
  }
  if (stampedRefs || (stampedIds && table === 'foreign_transactions')) {
    const refs = (stampedRefs || stampedIds).map(r => String(r ?? '').trim()).filter(Boolean);
    pushInChunks('reference_number', refs, 'erp_batch_number = NULL, erp_voucher = NULL', []);
    return { stmts, countIndices };
  }

  // Legacy entries: restore each recorded row to its previous values.
  for (const prev of (revertData.previous_rows || [])) {
    const batchVal = prev.erp_batch_number ? String(prev.erp_batch_number) : null;
    const voucherVal = prev.erp_voucher ? String(prev.erp_voucher) : null;
    if (table === 'transactions' && prev.id !== undefined && prev.id !== null) {
      countIndices.push(stmts.length);
      stmts.push({
        sql: `UPDATE transactions SET erp_batch_number = ?, erp_voucher = ? WHERE id = ?${guard}`,
        args: [batchVal, voucherVal, Number(prev.id), ...guardArgs]
      });
    } else if (prev.reference_number) {
      countIndices.push(stmts.length);
      stmts.push({
        sql: `UPDATE ${table} SET erp_batch_number = ?, erp_voucher = ? WHERE reference_number = ?${guard}`,
        args: [batchVal, voucherVal, prev.reference_number, ...guardArgs]
      });
    }
  }
  return { stmts, countIndices };
}

/**
 * Splits one student/item/price group into clusters of payments whose CONSECUTIVE payment
 * dates are at most `daysWindow` days apart (rows sorted by date ascending).
 */
export function clusterDoublePaymentRows(rows, daysWindow) {
  const dayMs = 86400000;
  const toDay = d => Math.floor(new Date(String(d).slice(0, 10) + 'T00:00:00Z').getTime() / dayMs);
  const sorted = [...rows].sort((a, b) => String(a.payment_date).localeCompare(String(b.payment_date)));
  const clusters = [];
  let current = [];
  let prevDay = null;
  for (const r of sorted) {
    const day = toDay(r.payment_date);
    if (current.length > 0 && (!Number.isFinite(day) || !Number.isFinite(prevDay) || day - prevDay > daysWindow)) {
      clusters.push(current);
      current = [];
    }
    current.push(r);
    prevDay = day;
  }
  if (current.length > 0) clusters.push(current);
  return clusters;
}

/**
 * The period of equal length immediately before [startDate, endDate] (inclusive, YYYY-MM-DD),
 * or null when the dates are not valid.
 */
export function previousPeriodRange(startDate, endDate) {
  const parse = d => {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d || ''));
    if (!m) return null;
    const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return Number.isFinite(t) ? t : null;
  };
  const s = parse(startDate);
  const e = parse(endDate);
  if (s === null || e === null || e < s) return null;
  const dayMs = 86400000;
  const lengthDays = Math.round((e - s) / dayMs) + 1;
  const prevEnd = s - dayMs;
  const prevStart = prevEnd - (lengthDays - 1) * dayMs;
  const fmt = t => new Date(t).toISOString().slice(0, 10);
  return { start_date: fmt(prevStart), end_date: fmt(prevEnd) };
}

function requireRole(user, minRole, actionDesc) {
  if (!user) {
    const err = new Error('Authentication required.');
    err.status = 401;
    throw err;
  }
  if (!hasMinRole(user.role, minRole)) {
    const err = new Error(`Access denied: ${minRole} role required to ${actionDesc}`);
    err.status = 403;
    throw err;
  }
}

function parseDetailsJson(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function executeHygieneRollback(db, user, auditId) {
  const logRes = await withDbRetry(() => db.execute({
    sql: 'SELECT id, user_email, action, details FROM audit_logs WHERE id = ? LIMIT 1',
    args: [auditId]
  }));
  if (!logRes.rows.length) {
    const err = new Error(`Audit log record ${auditId} not found`);
    err.status = 404;
    throw err;
  }

  // Only a real hygiene run may be rolled back, and only from a snapshot the server wrote:
  // /api/query strips revert_snapshot from every insert and audit entries cannot be edited
  // through the API, so a snapshot can only come from run_database_hygiene_audit (an admin) or
  // scripts/database_hygiene.js (system@). The author check also rejects any legacy entry
  // inserted through the API by a non-admin before that stripping existed.
  const logRow = logRes.rows[0];
  if (logRow.action !== 'Database Hygiene Audit') {
    const err = new Error(`Audit log record ${auditId} is not a Database Hygiene Audit run`);
    err.status = 400;
    throw err;
  }
  const author = String(logRow.user_email || '').trim().toLowerCase();
  if (author !== SYSTEM_AUDIT_EMAIL && author !== PRIMARY_ADMIN_EMAIL) {
    let authorRole = null;
    try {
      const authorRes = await withDbRetry(() => db.execute({
        sql: "SELECT COALESCE(NULLIF(TRIM(payments_role), ''), role) AS eff_role, is_active FROM user_roles WHERE LOWER(TRIM(email)) = ? LIMIT 1",
        args: [author]
      }));
      const r = authorRes.rows[0];
      authorRole = r && r.is_active !== 0 && r.is_active !== false ? r.eff_role : 'none';
    } catch (err) {
      if (!/no such column/i.test(String(err?.message || ''))) throw err;
      const authorRes = await withDbRetry(() => db.execute({
        sql: 'SELECT role FROM user_roles WHERE LOWER(TRIM(email)) = ? LIMIT 1',
        args: [author]
      }));
      authorRole = authorRes.rows[0]?.role;
    }
    if (authorRole !== 'admin') {
      const err = new Error(`Security block: hygiene snapshot of audit #${auditId} was not written by the server`);
      err.status = 403;
      throw err;
    }
  }

  const details = parseDetailsJson(logRow.details);
  if (details.is_reverted === true) {
    const err = new Error(`Audit run ${auditId} has already been reverted`);
    err.status = 400;
    throw err;
  }

  const snapshot = details.revert_snapshot;
  if (!snapshot || typeof snapshot !== 'object') {
    return { success: false, message: 'No snapshot found for this audit run.' };
  }

  const deletedMappings = snapshot.deleted_mappings || [];
  const deletedFixes = snapshot.deleted_fixes || [];
  const restoredM = deletedMappings.length;
  const restoredF = deletedFixes.length;

  const stmts = [];
  for (const m of deletedMappings) {
    stmts.push({
      sql: `INSERT OR IGNORE INTO item_mappings (item_name, adjusted_item_name, mapping, second_mapping)
            VALUES (?, ?, ?, ?)`,
      args: [m.item_name ?? null, m.adjusted_item_name ?? null, m.mapping ?? null, m.second_mapping ?? null]
    });
  }
  for (const f of deletedFixes) {
    stmts.push({
      sql: `INSERT OR IGNORE INTO manual_fixes (reference_number, correct_id, item_name, mapping, second_mapping)
            VALUES (?, ?, ?, ?, ?)`,
      args: [f.reference_number ?? null, f.correct_id ?? null, f.item_name ?? null, f.mapping ?? null, f.second_mapping ?? null]
    });
  }

  const updatedDetails = { ...details, is_reverted: true };
  stmts.push({
    sql: 'UPDATE audit_logs SET details = ? WHERE id = ?',
    args: [JSON.stringify(updatedDetails), auditId]
  });
  stmts.push({
    sql: 'INSERT INTO audit_logs (user_email, action, affected_references, details) VALUES (?, ?, ?, ?)',
    args: [
      user.email,
      'Database Hygiene Rollback',
      `Audit #${auditId}`,
      JSON.stringify({
        target_audit_id: auditId,
        restored_mappings: restoredM,
        restored_fixes: restoredF,
        reverted_at: new Date().toISOString()
      })
    ]
  });

  await withDbWriteRetry(() => db.batch(stmts, 'write'));

  return {
    success: true,
    audit_id: auditId,
    restored_mappings: restoredM,
    restored_fixes: restoredF,
    message: `Successfully restored ${restoredM} mapping rules and ${restoredF} manual fixes.`
  };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed' });
  }

  try {
    const db = getDb();
    const user = await getAuthUser(req, db);
    const body = await readJsonBody(req);
    const fn = String(body.fn || '').trim();
    const args = body.args && typeof body.args === 'object' ? body.args : {};
    for (const [key, value] of Object.entries(args)) {
      if (Array.isArray(value) && value.length > MAX_RPC_ARRAY) {
        return sendJson(res, 413, { error: `Too many items in ${key} (max ${MAX_RPC_ARRAY}). Send them in smaller chunks.` });
      }
    }

    switch (fn) {
      case 'get_dashboard_pivot': {
        requireRole(user, 'viewer', 'view dashboard pivot');
        const { start_date, end_date } = args;
        const result = await withDbRetry(() => db.execute({
          sql: `SELECT payment_date, bank, ROUND(COALESCE(SUM(item_price), 0), 2) AS daily_total
                FROM transactions
                WHERE payment_date >= ? AND payment_date <= ?
                GROUP BY payment_date, bank
                ORDER BY payment_date, bank`,
          args: [start_date, end_date]
        }));
        return sendJson(res, 200, { data: result.rows });
      }

      case 'get_dashboard_pivot_by': {
        requireRole(user, 'viewer', 'view dashboard pivot');
        const { start_date, end_date, group_col } = args;
        let groupExpr;
        if (group_col === 'date') groupExpr = 'payment_date';
        else if (group_col === 'mapping') groupExpr = "COALESCE(NULLIF(mapping, ''), 'Unmapped')";
        else if (group_col === 'second_mapping') groupExpr = "COALESCE(NULLIF(second_mapping, ''), 'Unmapped')";
        else if (group_col === 'item_name') groupExpr = "COALESCE(NULLIF(item_name, ''), 'Unknown Item')";
        else {
          return sendJson(res, 400, { error: `Invalid group_col for dashboard pivot: ${group_col}` });
        }

        const result = await withDbRetry(() => db.execute({
          sql: `SELECT ${groupExpr} AS group_key, bank, ROUND(COALESCE(SUM(item_price), 0), 2) AS total_amount
                FROM transactions
                WHERE payment_date >= ? AND payment_date <= ?
                GROUP BY 1, bank
                ORDER BY 1, bank`,
          args: [start_date, end_date]
        }));
        return sendJson(res, 200, { data: result.rows });
      }

      case 'get_dashboard_summary': {
        requireRole(user, 'viewer', 'view dashboard summary');
        const startDate = args.start_date;
        const endDate = args.end_date;
        const groupCol = String(args.group_col || 'date').trim().toLowerCase();
        const banks = Array.isArray(args.banks) && args.banks.length > 0 ? args.banks : null;
        const statusFilter = String(args.status_filter || 'all').trim().toLowerCase();

        let groupExpr;
        if (groupCol === 'date') groupExpr = 'payment_date';
        else if (groupCol === 'mapping') groupExpr = "COALESCE(NULLIF(mapping, ''), 'Unmapped')";
        else if (groupCol === 'second_mapping') groupExpr = "COALESCE(NULLIF(second_mapping, ''), 'Unmapped')";
        else if (groupCol === 'item_name') groupExpr = "COALESCE(NULLIF(item_name, ''), 'Unknown Item')";
        else {
          return sendJson(res, 400, { error: `Invalid group_col for dashboard summary: ${groupCol}` });
        }

        // Filters other than the date range, shared by the current and the prior period.
        const filterClauses = [];
        const filterArgs = [];
        if (banks) {
          filterClauses.push(`bank IN (${banks.map(() => '?').join(', ')})`);
          filterArgs.push(...banks);
        }
        if (statusFilter === 'valid') {
          filterClauses.push(`(id_status IN ('Valid', 'Exempt') OR ${EXEMPT_MAPPING_SQL})`);
        } else if (statusFilter === 'invalid') {
          filterClauses.push(`(COALESCE(id_status, '') NOT IN ('Valid', 'Exempt') AND NOT (${EXEMPT_MAPPING_SQL}))`);
        } else if (statusFilter === 'settled') {
          filterClauses.push('COALESCE(is_settled, 0) = 1');
        } else if (statusFilter === 'unsettled') {
          filterClauses.push('COALESCE(is_settled, 0) = 0');
        } else if (statusFilter === 'erp_recorded') {
          filterClauses.push("TRIM(COALESCE(erp_batch_number, '')) != ''");
        } else if (statusFilter === 'erp_unposted') {
          filterClauses.push("TRIM(COALESCE(erp_batch_number, '')) = ''");
        }
        const buildWhere = (from, to) => ({
          sql: `WHERE ${['payment_date >= ?', 'payment_date <= ?', ...filterClauses].join(' AND ')}`,
          args: [from, to, ...filterArgs]
        });
        const cur = buildWhere(startDate, endDate);
        const whereSql = cur.sql;
        const whereArgs = cur.args;
        const prevRange = previousPeriodRange(startDate, endDate);

        const dashCacheKey = `dash:${JSON.stringify({ startDate, endDate, groupCol, banks, statusFilter })}`;
        const cachedDash = getCached(dashCacheKey);
        if (cachedDash) {
          return sendJson(res, 200, { data: cachedDash });
        }

        const stmts = [
          {
            // Merged KPI + UG/PG level aggregate in ONE covering pass over idx_transactions_dashboard_cover_v2
            // (same precedence as rules.js getEffectiveIdStatus: Valid wins).
            sql: `SELECT
                    COUNT(*) AS total_count,
                    SUM(CASE WHEN id_status = 'Valid' THEN 1 ELSE 0 END) AS valid_count,
                    SUM(CASE WHEN COALESCE(id_status, '') != 'Valid' AND (id_status = 'Exempt' OR ${EXEMPT_MAPPING_SQL}) THEN 1 ELSE 0 END) AS exempt_count,
                    SUM(CASE WHEN COALESCE(is_settled, 0) = 1 THEN 1 ELSE 0 END) AS settled_count,
                    SUM(CASE WHEN TRIM(COALESCE(erp_batch_number, '')) != '' THEN 1 ELSE 0 END) AS erp_count,
                    SUM(CASE WHEN TRIM(COALESCE(mapping, '')) = '' THEN 1 ELSE 0 END) AS unmapped_count,
                    SUM(CASE WHEN student_level = 'UG' THEN 1 ELSE 0 END) AS ug_count,
                    ROUND(COALESCE(SUM(CASE WHEN student_level = 'UG' THEN item_price END), 0), 2) AS ug_total,
                    SUM(CASE WHEN student_level = 'PG' THEN 1 ELSE 0 END) AS pg_count,
                    ROUND(COALESCE(SUM(CASE WHEN student_level = 'PG' THEN item_price END), 0), 2) AS pg_total,
                    SUM(CASE WHEN COALESCE(student_level, '') NOT IN ('UG', 'PG') THEN 1 ELSE 0 END) AS unknown_count,
                    ROUND(COALESCE(SUM(CASE WHEN COALESCE(student_level, '') NOT IN ('UG', 'PG') THEN item_price END), 0), 2) AS unknown_total
                  FROM transactions ${whereSql}`,
            args: whereArgs
          },
          {
            sql: `SELECT ${groupExpr} AS group_key, bank, ROUND(COALESCE(SUM(item_price), 0), 2) AS total_amount
                  FROM transactions ${whereSql}
                  GROUP BY 1, bank
                  ORDER BY 1, bank`,
            args: whereArgs
          }
        ];
        const needSeparateCats = groupCol !== 'mapping';
        if (needSeparateCats) {
          stmts.push({
            sql: `SELECT COALESCE(NULLIF(TRIM(mapping), ''), 'Unmapped') AS group_key, ROUND(COALESCE(SUM(item_price), 0), 2) AS total_amount
                  FROM transactions ${whereSql}
                  GROUP BY 1
                  ORDER BY 2 DESC`,
            args: whereArgs
          });
        }
        if (prevRange) {
          const prev = buildWhere(prevRange.start_date, prevRange.end_date);
          stmts.push({
            sql: `SELECT COUNT(*) AS total_count, ROUND(COALESCE(SUM(item_price), 0), 2) AS total_egp
                  FROM transactions ${prev.sql}`,
            args: prev.args
          });
        }
        const batchResults = await withDbRetry(() => db.batch(stmts, 'read'));
        let rIdx = 0;
        const kpiRes = batchResults[rIdx++];
        const pivotRes = batchResults[rIdx++];
        const catRes = needSeparateCats ? batchResults[rIdx++] : null;
        const prevRes = prevRange ? batchResults[rIdx++] : null;

        const kpiRow = kpiRes.rows[0] || {};
        const prevRow = prevRes?.rows?.[0] || null;
        const pivotRows = pivotRes.rows.map(r => ({
          group_key: String(r.group_key ?? ''),
          bank: r.bank,
          total_amount: Number(r.total_amount || 0)
        }));
        let categories;
        if (catRes) {
          categories = catRes.rows.map(r => ({
            group_key: String(r.group_key ?? 'Unmapped'),
            total_amount: Number(r.total_amount || 0)
          }));
        } else {
          const catMap = new Map();
          for (const row of pivotRows) {
            const k = row.group_key.trim() || 'Unmapped';
            catMap.set(k, (catMap.get(k) || 0) + row.total_amount);
          }
          categories = [...catMap.entries()]
            .map(([group_key, total_amount]) => ({ group_key, total_amount: Math.round(total_amount * 100) / 100 }))
            .sort((a, b) => b.total_amount - a.total_amount);
        }
        const dashPayload = {
          kpis: {
            total_count: Number(kpiRow.total_count || 0),
            valid_count: Number(kpiRow.valid_count || 0),
            exempt_count: Number(kpiRow.exempt_count || 0),
            settled_count: Number(kpiRow.settled_count || 0),
            erp_count: Number(kpiRow.erp_count || 0),
            unmapped_count: Number(kpiRow.unmapped_count || 0)
          },
          pivot: pivotRows,
          categories,
          levels: {
            ug_count: Number(kpiRow.ug_count || 0),
            ug_total: Number(kpiRow.ug_total || 0),
            pg_count: Number(kpiRow.pg_count || 0),
            pg_total: Number(kpiRow.pg_total || 0),
            unknown_count: Number(kpiRow.unknown_count || 0),
            unknown_total: Number(kpiRow.unknown_total || 0)
          },
          prev_period: prevRange && prevRow ? {
            start_date: prevRange.start_date,
            end_date: prevRange.end_date,
            total_count: Number(prevRow.total_count || 0),
            total_egp: Number(prevRow.total_egp || 0)
          } : null
        };
        setCached(dashCacheKey, dashPayload, 45000);
        return sendJson(res, 200, { data: dashPayload });
      }

      case 'get_distinct_transaction_values': {
        requireRole(user, 'viewer', 'view transaction filters');
        const colName = String(args.col_name || '');
        if (!['mapping', 'item_name', 'second_mapping', 'bank', 'id_status'].includes(colName)) {
          return sendJson(res, 400, { error: `Invalid column name for distinct lookup: ${colName}` });
        }
        const distinctKey = `distinct:${colName}`;
        const cachedDistinct = getCached(distinctKey);
        if (cachedDistinct) return sendJson(res, 200, { data: cachedDistinct });
        const result = await withDbRetry(() => db.execute({
          sql: `SELECT DISTINCT "${colName}" AS val FROM transactions WHERE "${colName}" IS NOT NULL AND "${colName}" != '' ORDER BY 1`
        }));
        setCached(distinctKey, result.rows, 300000);
        return sendJson(res, 200, { data: result.rows });
      }

      case 'get_keyset_bounds': {
        requireRole(user, 'viewer', 'paginate table');
        const pTable = String(args.p_table || '');
        const pCol = String(args.p_col || '');
        const pChunk = Math.max(100, Math.min(Number(args.p_chunk_size || 1000), 5000));
        const pAfter = args.p_after ?? null;

        const allowedTargets = {
          transactions: new Set(['id']),
          student_master: new Set(['student_id']),
          links: new Set(['payment_reference_number', 'id']),
          manual_fixes: new Set(['reference_number', 'id']),
          item_mappings: new Set(['item_name', 'id']),
          payment_links: new Set(['id']),
          foreign_transactions: new Set(['id'])
        };
        if (!allowedTargets[pTable] || !allowedTargets[pTable].has(pCol)) {
          return sendJson(res, 400, { error: `Invalid keyset target: ${pTable}.${pCol}` });
        }

        const isNumericId = pCol === 'id' && pTable !== 'payment_links';
        let whereClause = '';
        const qArgs = [pChunk];
        if (pAfter !== null && pAfter !== undefined && String(pAfter) !== '') {
          let coercedAfter = String(pAfter);
          if (isNumericId) {
            const num = Number(pAfter);
            if (!Number.isFinite(num)) {
              return sendJson(res, 400, { error: `Invalid numeric p_after cursor: ${pAfter}` });
            }
            coercedAfter = num;
          }
          whereClause = `WHERE "${pCol}" > ?`;
          qArgs.push(coercedAfter);
        }

        const sql = `
          SELECT
            CAST(((rn - 1) / ?) AS INTEGER) AS chunk_idx,
            CAST(MIN(k) AS TEXT) AS min_val,
            CAST(MAX(k) AS TEXT) AS max_val
          FROM (
            SELECT "${pCol}" AS k, ROW_NUMBER() OVER (ORDER BY "${pCol}" ASC) AS rn
            FROM "${pTable}"
            ${whereClause}
          ) s
          GROUP BY chunk_idx
          ORDER BY chunk_idx ASC
        `;
        const boundsRes = await withDbRetry(() => db.execute({ sql, args: qArgs }));
        return sendJson(res, 200, {
          data: boundsRes.rows.map(r => ({
            chunk_idx: Number(r.chunk_idx),
            min_val: String(r.min_val),
            max_val: String(r.max_val)
          }))
        });
      }

      case 'get_unresolved_tx_count': {
        requireRole(user, 'viewer', 'count unresolved transactions');
        try {
          const fastRes = await withDbRetry(() => db.execute({
            sql: 'SELECT unresolved_count FROM transactions_live_stats WHERE id = 1'
          }));
          if (fastRes.rows.length > 0) {
            return sendJson(res, 200, { data: Number(fastRes.rows[0]?.unresolved_count || 0) });
          }
        } catch (err) {
          if (!/no such table/i.test(String(err?.message || ''))) throw err;
        }
        const cntRes = await withDbRetry(() => db.execute({
          sql: `SELECT COUNT(*) AS cnt FROM transactions
                WHERE COALESCE(id_status, '') NOT IN ('Valid', 'Exempt')
                  AND NOT (${EXEMPT_MAPPING_SQL})`
        }));
        return sendJson(res, 200, { data: Number(cntRes.rows[0]?.cnt || 0) });
      }

      case 'get_student_master_version': {
        requireRole(user, 'viewer', 'check student master version');
        try {
          const fastRes = await withDbRetry(() => db.execute({
            sql: `SELECT
                    (SELECT row_count FROM student_master_stats WHERE id = 1) AS row_count,
                    COALESCE((SELECT MAX(student_id) FROM student_master), '') AS max_student_id,
                    (SELECT MAX(updated_at) FROM student_master) AS max_updated_at`
          }));
          const row = fastRes.rows[0];
          if (row && row.row_count !== null && row.row_count !== undefined) {
            return sendJson(res, 200, {
              data: {
                row_count: Number(row.row_count || 0),
                max_student_id: String(row.max_student_id || ''),
                max_updated_at: row.max_updated_at ?? null
              }
            });
          }
        } catch (err) {
          if (!/no such table/i.test(String(err?.message || ''))) throw err;
        }
        const result = await withDbRetry(() => db.execute({
          sql: `SELECT COUNT(*) AS row_count, COALESCE(MAX(student_id), '') AS max_student_id, MAX(updated_at) AS max_updated_at
                FROM student_master`
        }));
        return sendJson(res, 200, { data: result.rows[0] });
      }

      case 'get_app_bootstrap': {
        requireRole(user, 'viewer', 'load application startup data');
        let closedPeriods = [];
        let mappingsRows = [];
        let unresolvedCount = 0;
        let archiveCount = 0;
        try {
          const [cpRes, mapRes, statsRes, archRes] = await withDbRetry(() => db.batch([
            {
              sql: 'SELECT period_month, is_closed, closed_by, closed_at, reopened_by, reopened_at, notes, updated_at FROM closed_periods ORDER BY period_month DESC',
              args: []
            },
            { sql: 'SELECT mapping, item_name FROM item_mappings', args: [] },
            { sql: 'SELECT unresolved_count FROM transactions_live_stats WHERE id = 1', args: [] },
            { sql: 'SELECT COUNT(*) AS cnt FROM transactions_archive', args: [] }
          ], 'read'));
          closedPeriods = cpRes.rows.map(r => ({
            ...r,
            is_closed: Boolean(r.is_closed)
          }));
          mappingsRows = mapRes.rows;
          unresolvedCount = Number(statsRes.rows[0]?.unresolved_count || 0);
          archiveCount = Number(archRes.rows[0]?.cnt || 0);
        } catch (err) {
          if (!/no such table/i.test(String(err?.message || ''))) throw err;
          // Graceful fallback on legacy test schemas missing transactions_live_stats or transactions_archive
          const [cpRes, mapRes, cntRes] = await withDbRetry(() => db.batch([
            {
              sql: 'SELECT period_month, is_closed, closed_by, closed_at, reopened_by, reopened_at, notes, updated_at FROM closed_periods ORDER BY period_month DESC',
              args: []
            },
            { sql: 'SELECT mapping, item_name FROM item_mappings', args: [] },
            {
              sql: `SELECT COUNT(*) AS cnt FROM transactions
                    WHERE COALESCE(id_status, '') NOT IN ('Valid', 'Exempt')
                      AND NOT (${EXEMPT_MAPPING_SQL})`,
              args: []
            }
          ], 'read'));
          closedPeriods = cpRes.rows.map(r => ({ ...r, is_closed: Boolean(r.is_closed) }));
          mappingsRows = mapRes.rows;
          unresolvedCount = Number(cntRes.rows[0]?.cnt || 0);
          try {
            const aRes = await withDbRetry(() => db.execute('SELECT COUNT(*) AS cnt FROM transactions_archive'));
            archiveCount = Number(aRes.rows[0]?.cnt || 0);
          } catch {
            archiveCount = 0;
          }
        }
        const uniqueMappings = [...new Set(mappingsRows.map(d => d.mapping).filter(Boolean))].sort();
        const uniqueItems = [...new Set(mappingsRows.map(d => d.item_name).filter(Boolean))].sort();
        let exportTemplatesData = { templates: [], defaults: {} };
        try {
          exportTemplatesData = await listExportTemplates(db, user, null);
        } catch {
          // Optional feature table
        }
        return sendJson(res, 200, {
          data: {
            closed_periods: closedPeriods,
            unique_filters: {
              mapping: uniqueMappings,
              item_name: uniqueItems
            },
            unresolved_tx_count: unresolvedCount,
            archive_count: archiveCount,
            export_templates: exportTemplatesData
          }
        });
      }

      case 'get_database_storage_stats': {
        requireRole(user, 'admin', 'view database storage stats');
        const limitMb = 5120; // Turso Free Tier: 5 GB
        const tableNames = [
          'transactions', 'transactions_archive', 'student_master', 'links',
          'audit_logs', 'foreign_transactions', 'payment_links', 'manual_fixes',
          'item_mappings', 'settlement_batches', 'import_batches', 'user_roles'
        ];

        const batchResults = await withDbRetry(() => db.batch([
          { sql: 'PRAGMA page_count', args: [] },
          { sql: 'PRAGMA page_size', args: [] },
          ...tableNames.map(t => ({ sql: `SELECT COUNT(*) AS cnt FROM "${t}"`, args: [] }))
        ], 'read'));

        const pageCount = Number(batchResults[0]?.rows[0]?.page_count || 0);
        const pageSize = Number(batchResults[1]?.rows[0]?.page_size || 4096);
        const totalBytes = pageCount * pageSize;

        const tables = tableNames.map((t, idx) => ({
          table_name: t,
          est_rows: Number(batchResults[idx + 2]?.rows[0]?.cnt || 0),
          table_mb: 0,
          indexes_mb: 0,
          total_mb: 0
        }));
        tables.sort((a, b) => b.est_rows - a.est_rows);

        return sendJson(res, 200, {
          data: {
            total_bytes: totalBytes,
            used_mb: Math.round((totalBytes / (1024 * 1024)) * 10) / 10,
            limit_mb: limitMb,
            pct_used: Math.round((totalBytes / (limitMb * 1024 * 1024)) * 1000) / 10,
            tables: tables.slice(0, 8)
          }
        });
      }

      case 'bulk_update_rule_fields': {
        requireRole(user, 'operator', 'bulk update rule fields');
        const updates = Array.isArray(args.p_updates) ? args.p_updates : [];
        if (updates.length === 0) return sendJson(res, 200, { data: 0 });

        const studentIds = updates.map(u => u?.student_id).filter(Boolean);
        const levelMap = await resolveStudentLevelsBatch(db, studentIds);

        const stmts = [];
        for (const item of updates) {
          if (!item || item.id === undefined || item.id === null) continue;
          const sid = item.student_id ? String(item.student_id).trim() : '';
          const lvl = sid ? (levelMap.get(sid) ?? null) : null;
          // Same student: keep the stored level if the new lookup finds none. A DIFFERENT
          // student: take the new student's level, or NULL -- never the previous student's level.
          stmts.push({
            sql: `UPDATE transactions
                  SET student_id = ?, item_name = ?, mapping = ?, second_mapping = ?, id_status = ?,
                      student_level = CASE WHEN TRIM(COALESCE(student_id, '')) = ? THEN COALESCE(?, student_level) ELSE ? END
                  WHERE id = ?`,
            args: [
              item.student_id ?? null,
              item.item_name ?? null,
              item.mapping ?? null,
              item.second_mapping ?? null,
              item.id_status ?? null,
              sid,
              lvl,
              lvl,
              Number(item.id)
            ]
          });
        }

        // Closed accounting periods: refuse up front with a clear message (the DB trigger is the backstop).
        const ids = stmts.map(s => s.args[s.args.length - 1]);
        for (let i = 0; i < ids.length; i += 500) {
          const slice = ids.slice(i, i + 500);
          const datesRes = await withDbRetry(() => db.execute({
            sql: `SELECT DISTINCT payment_date FROM transactions WHERE id IN (${slice.map(() => '?').join(', ')})`,
            args: slice
          }));
          await assertPeriodsUnlocked(db, datesRes.rows.map(r => r.payment_date));
        }

        // One batch = one transaction: either every row is updated or none is.
        let updatedCount = 0;
        if (stmts.length > 0) {
          const results = await withDbWriteRetry(() => db.batch(stmts, 'write'));
          for (const r of results) {
            updatedCount += r.rowsAffected || 0;
          }
          invalidateReadCache();
        }
        return sendJson(res, 200, { data: updatedCount });
      }

      case 'sync_transaction_contacts_from_links': {
        requireRole(user, 'operator', 'sync transaction contacts from links');
        await ensureTransactionContactColumns(db);
        const refs = [...new Set((Array.isArray(args.p_references) ? args.p_references : [])
          .map(r => String(r ?? '').trim())
          .filter(Boolean))];
        if (refs.length === 0) return sendJson(res, 200, { data: 0 });
        if (refs.length > MAX_RPC_ARRAY) {
          return sendJson(res, 413, { error: `Too many references (max ${MAX_RPC_ARRAY}).` });
        }

        const stmts = [];
        for (let i = 0; i < refs.length; i += 400) {
          const slice = refs.slice(i, i + 400);
          const ph = slice.map(() => '?').join(', ');
          stmts.push({
            sql: `UPDATE transactions
                  SET customer_email = COALESCE(
                        NULLIF(TRIM(customer_email), ''),
                        (SELECT NULLIF(TRIM(l.customer_email), '') FROM links l WHERE l.payment_reference_number = transactions.reference_number)
                      ),
                      customer_national_id = COALESCE(
                        NULLIF(TRIM(customer_national_id), ''),
                        (SELECT NULLIF(TRIM(l.customer_national_id), '') FROM links l WHERE l.payment_reference_number = transactions.reference_number)
                      ),
                      customer_mobile = COALESCE(
                        NULLIF(TRIM(customer_mobile), ''),
                        (SELECT NULLIF(TRIM(l.customer_mobile), '') FROM links l WHERE l.payment_reference_number = transactions.reference_number)
                      )
                  WHERE reference_number IN (${ph})
                    AND (payment_date IS NULL OR substr(payment_date, 1, 7) NOT IN (SELECT period_month FROM closed_periods WHERE is_closed = 1))
                    AND EXISTS (
                      SELECT 1 FROM links l
                      WHERE l.payment_reference_number = transactions.reference_number
                        AND (
                          (NULLIF(TRIM(transactions.customer_email), '') IS NULL AND NULLIF(TRIM(l.customer_email), '') IS NOT NULL)
                          OR (NULLIF(TRIM(transactions.customer_national_id), '') IS NULL AND NULLIF(TRIM(l.customer_national_id), '') IS NOT NULL)
                          OR (NULLIF(TRIM(transactions.customer_mobile), '') IS NULL AND NULLIF(TRIM(l.customer_mobile), '') IS NOT NULL)
                        )
                    )`,
            args: slice
          });
        }

        let updatedCount = 0;
        const results = await withDbWriteRetry(() => db.batch(stmts, 'write'));
        for (const r of results) {
          updatedCount += r.rowsAffected || 0;
        }
        invalidateReadCache();
        return sendJson(res, 200, { data: updatedCount });
      }

      case 'sync_auth_users': {
        requireRole(user, 'admin', 'sync users');
        await ensureAppRoleColumns(db);
        const authRes = await withDbRetry(() => db.execute({
          sql: "SELECT email FROM app_users WHERE email IS NOT NULL AND TRIM(email) != ''"
        }));

        const stmts = [];
        for (const u of authRes.rows) {
          const email = String(u.email).trim().toLowerCase();
          const role = email === PRIMARY_ADMIN_EMAIL ? 'admin' : 'viewer';
          const isActive = (email === PRIMARY_ADMIN_EMAIL || email.endsWith('@nu.edu.eg')) ? 1 : 0;
          stmts.push({
            sql: `INSERT INTO user_roles (email, role, payments_role, ar_role, is_active, updated_by, updated_at)
                  VALUES (?, ?, ?, ?, ?, 'auth.users sync', datetime('now'))
                  ON CONFLICT(email) DO NOTHING`,
            args: [email, role, role, role, isActive]
          });
        }
        stmts.push({
          sql: `UPDATE user_roles
                SET role = 'admin', payments_role = 'admin', ar_role = 'admin', is_active = 1, updated_at = datetime('now')
                WHERE LOWER(TRIM(email)) = ?`,
          args: [PRIMARY_ADMIN_EMAIL]
        });

        const batchResults = await withDbWriteRetry(() => db.batch(stmts, 'write'));
        let inserted = 0;
        for (let i = 0; i < authRes.rows.length; i++) {
          inserted += batchResults[i]?.rowsAffected || 0;
        }

        const totalRes = await withDbRetry(() => db.execute({ sql: 'SELECT COUNT(*) AS cnt FROM user_roles' }));
        const total = Number(totalRes.rows[0]?.cnt || 0);
        clearRoleCache();
        return sendJson(res, 200, { data: { inserted, total } });
      }

      case 'admin_set_user_active': {
        requireRole(user, 'admin', 'change user active status');
        const targetEmail = String(args.target_email || '').trim().toLowerCase();
        const active = args.active ? 1 : 0;
        if (!targetEmail || !targetEmail.includes('@')) {
          return sendJson(res, 400, { error: 'Valid target email is required' });
        }
        if (targetEmail === PRIMARY_ADMIN_EMAIL && active === 0) {
          return sendJson(res, 400, { error: 'Primary Admin account cannot be deactivated' });
        }
        if (targetEmail === user.email && active === 0) {
          return sendJson(res, 400, { error: 'You cannot deactivate your own active Admin account' });
        }

        await ensureAppRoleColumns(db);
        const roleForInsert = targetEmail === PRIMARY_ADMIN_EMAIL ? 'admin' : 'viewer';
        await withDbWriteRetry(() => db.execute({
          sql: `INSERT INTO user_roles (email, role, payments_role, ar_role, is_active, updated_by, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
                ON CONFLICT(email) DO UPDATE SET
                  is_active = excluded.is_active,
                  updated_by = excluded.updated_by,
                  updated_at = datetime('now')`,
          args: [targetEmail, roleForInsert, roleForInsert, roleForInsert, active, user.email]
        }));
        // A deactivated user's outstanding tokens die now, not when they expire.
        if (active === 0) await bumpTokenVersion(db, targetEmail);
        clearRoleCache(targetEmail);

        const appRes = await withDbRetry(() => db.execute({
          sql: 'SELECT id FROM app_users WHERE LOWER(TRIM(email)) = ? LIMIT 1',
          args: [targetEmail]
        }));
        return sendJson(res, 200, {
          data: {
            email: targetEmail,
            is_active: Boolean(active),
            auth_user_found: appRes.rows.length > 0
          }
        });
      }

      case 'admin_delete_user': {
        requireRole(user, 'admin', 'delete user');
        const targetEmail = String(args.target_email || '').trim().toLowerCase();
        if (!targetEmail || !targetEmail.includes('@')) {
          return sendJson(res, 400, { error: 'Valid target email is required' });
        }
        if (targetEmail === PRIMARY_ADMIN_EMAIL) {
          return sendJson(res, 400, { error: 'Primary Admin account cannot be deleted' });
        }
        if (targetEmail === user.email) {
          return sendJson(res, 400, { error: 'You cannot delete your own active Admin account' });
        }
        // Deleting the app_users row revokes every token of this login: getAuthUser rejects tokens
        // whose login no longer exists, and tokens whose `sub` is not the current row id (so a
        // re-created account with the same email does not revive old tokens).
        const [, delAuth] = await withDbWriteRetry(() => db.batch([
          { sql: 'DELETE FROM user_roles WHERE LOWER(TRIM(email)) = ?', args: [targetEmail] },
          { sql: 'DELETE FROM app_users WHERE LOWER(TRIM(email)) = ?', args: [targetEmail] }
        ], 'write'));
        clearRoleCache(targetEmail);
        return sendJson(res, 200, {
          data: {
            email: targetEmail,
            deleted_auth_users: delAuth?.rowsAffected || 0
          }
        });
      }

      case 'set_accounting_period_lock': {
        requireRole(user, 'admin', 'lock or unlock accounting periods');
        const periodMonth = String(args.p_period_month || '').trim();
        const isClosed = args.p_is_closed ? 1 : 0;
        const notesText = args.p_notes === null || args.p_notes === undefined ? '' : String(args.p_notes).trim();
        const notes = notesText ? notesText.slice(0, 1000) : null;
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(periodMonth)) {
          return sendJson(res, 400, { error: 'Invalid period_month format. Expected YYYY-MM.' });
        }
        if (!isClosed && !notes) {
          return sendJson(res, 400, { error: 'An audit reason is required to unlock an accounting period.' });
        }

        const prevRes = await withDbRetry(() => db.execute({
          sql: 'SELECT is_closed, closed_by, closed_at, reopened_by, reopened_at, notes FROM closed_periods WHERE period_month = ? LIMIT 1',
          args: [periodMonth]
        }));
        const prev = prevRes.rows[0];
        const previousState = prev
          ? {
            is_closed: Boolean(prev.is_closed),
            closed_by: prev.closed_by ?? null,
            closed_at: prev.closed_at ?? null,
            reopened_by: prev.reopened_by ?? null,
            reopened_at: prev.reopened_at ?? null,
            notes: prev.notes ?? null
          }
          : null;

        await ensureNotificationsSchema(db);
        await withDbWriteRetry(() => db.batch([
          notificationStatement({
            source: 'payments',
            category: 'period',
            severity: isClosed ? 'info' : 'warning',
            audience: 'all',
            title: isClosed ? `Accounting period ${periodMonth} closed` : `Accounting period ${periodMonth} reopened`,
            body: isClosed
              ? `Payments dated in ${periodMonth} can no longer be changed.${notes ? ` Note: ${notes}` : ''}`
              : `Reason: ${notes}`,
            linkApp: 'payments',
            linkPath: '#users',
            actor: user.email
          }),
          {
            sql: `INSERT INTO closed_periods (period_month, is_closed, closed_by, closed_at, reopened_by, reopened_at, notes, updated_at)
                  VALUES (?, ?, CASE WHEN ? = 1 THEN ? ELSE NULL END, CASE WHEN ? = 1 THEN datetime('now') ELSE NULL END,
                          CASE WHEN ? = 0 THEN ? ELSE NULL END, CASE WHEN ? = 0 THEN datetime('now') ELSE NULL END, ?, datetime('now'))
                  ON CONFLICT(period_month) DO UPDATE SET
                    is_closed = excluded.is_closed,
                    closed_by = CASE WHEN excluded.is_closed = 1 THEN ? ELSE closed_periods.closed_by END,
                    closed_at = CASE WHEN excluded.is_closed = 1 THEN datetime('now') ELSE closed_periods.closed_at END,
                    reopened_by = CASE WHEN excluded.is_closed = 0 THEN ? ELSE closed_periods.reopened_by END,
                    reopened_at = CASE WHEN excluded.is_closed = 0 THEN datetime('now') ELSE closed_periods.reopened_at END,
                    notes = COALESCE(?, closed_periods.notes),
                    updated_at = datetime('now')`,
            args: [
              periodMonth, isClosed,
              isClosed, user.email, isClosed,
              isClosed, user.email, isClosed,
              notes,
              user.email, user.email, notes
            ]
          },
          {
            sql: 'INSERT INTO audit_logs (user_email, action, affected_references, details) VALUES (?, ?, ?, ?)',
            args: [
              user.email,
              isClosed ? 'Accounting Period Closed' : 'Accounting Period Unlocked',
              periodMonth,
              JSON.stringify({ period_month: periodMonth, is_closed: Boolean(isClosed), notes, previous_state: previousState })
            ]
          }
        ], 'write'));

        invalidateReadCache();
        return sendJson(res, 200, {
          data: { period_month: periodMonth, is_closed: Boolean(isClosed), notes }
        });
      }

      case 'archive_settled_transactions': {
        requireRole(user, 'admin', 'archive transactions');
        const beforeDate = String(args.p_before_date || '').trim();
        const dryRun = args.p_dry_run !== false;
        const cutoff = new Date();
        cutoff.setUTCDate(cutoff.getUTCDate() - 90);
        const minAllowed = cutoff.toISOString().slice(0, 10);

        // String comparison against minAllowed is only meaningful for a real YYYY-MM-DD date
        // ("2" or "0000-99-99" compared lower and passed the guard).
        if (!isIsoDate(beforeDate)) {
          return sendJson(res, 400, { error: 'p_before_date must be a date in YYYY-MM-DD format.' });
        }
        if (beforeDate > minAllowed) {
          return sendJson(res, 400, { error: 'Safety guard: cutoff date must be at least 90 days in the past' });
        }

        const eligRes = await withDbRetry(() => db.execute({
          sql: `SELECT COUNT(*) AS cnt, COALESCE(SUM(item_price), 0) AS amt
                FROM transactions
                WHERE payment_date < ? AND COALESCE(is_settled, 0) = 1
                  AND TRIM(COALESCE(erp_batch_number, '')) != ''`,
          args: [beforeDate]
        }));
        const eligibleCount = Number(eligRes.rows[0]?.cnt || 0);
        const eligibleAmount = Number(eligRes.rows[0]?.amt || 0);

        if (dryRun) {
          return sendJson(res, 200, {
            data: {
              dry_run: true,
              before_date: beforeDate,
              eligible_count: eligibleCount,
              eligible_amount_egp: eligibleAmount
            }
          });
        }

        await ensureTransactionContactColumns(db);
        // One atomic batch. The period-lock bypass row is set and cleared inside it (archiving
        // old, closed months is the point), so no other request ever sees it.
        const [, insRes] = await withDbWriteRetry(() => db.batch([
          { sql: 'INSERT OR IGNORE INTO period_lock_bypass (id) VALUES (1)', args: [] },
          {
            sql: `INSERT OR IGNORE INTO transactions_archive (
                    id, reference_number, payment_date, student_id, original_student_id,
                    raw_student_id, customer_mobile, customer_email, customer_national_id, total_amount, net_amount, fawry_fees,
                    payment_status, item_name, item_price, mapping, second_mapping,
                    merchant_name, bank, check_column, file_name, id_status, batch_id,
                    erp_batch_number, erp_voucher, is_settled, settlement_batch,
                    student_level, import_date, archived_at, archived_by
                  )
                  SELECT
                    id, reference_number, payment_date, student_id, original_student_id,
                    raw_student_id, customer_mobile, customer_email, customer_national_id, total_amount, net_amount, fawry_fees,
                    payment_status, item_name, item_price, mapping, second_mapping,
                    merchant_name, bank, check_column, file_name, id_status, batch_id,
                    erp_batch_number, erp_voucher, is_settled, settlement_batch,
                    student_level, import_date, datetime('now'), ?
                  FROM transactions
                  WHERE payment_date < ? AND COALESCE(is_settled, 0) = 1
                    AND TRIM(COALESCE(erp_batch_number, '')) != ''`,
            args: [user.email, beforeDate]
          },
          {
            // Only delete rows that really are in the archive now (a key collision in the
            // archive used to make INSERT OR IGNORE skip a row that was then deleted anyway).
            sql: `DELETE FROM transactions
                  WHERE payment_date < ? AND COALESCE(is_settled, 0) = 1
                    AND TRIM(COALESCE(erp_batch_number, '')) != ''
                    AND id IN (SELECT id FROM transactions_archive)`,
            args: [beforeDate]
          },
          { sql: 'DELETE FROM period_lock_bypass', args: [] },
          {
            sql: 'INSERT INTO audit_logs (user_email, action, affected_references, details) VALUES (?, ?, ?, ?)',
            args: [
              user.email,
              'Cold-Storage Archive Completed',
              `Before ${beforeDate} (${eligibleCount} rows)`,
              JSON.stringify({ before_date: beforeDate, archived_count: eligibleCount, archived_amount_egp: eligibleAmount })
            ]
          }
        ], 'write'));
        const archivedCount = insRes?.rowsAffected || 0;
        invalidateReadCache();

        return sendJson(res, 200, {
          data: {
            dry_run: false,
            before_date: beforeDate,
            archived_count: archivedCount,
            archived_amount_egp: eligibleAmount
          }
        });
      }

      case 'detect_double_payments': {
        requireRole(user, 'viewer', 'detect double payments');
        // NaN / Infinity / negative used to disable or break the filter: clamp to 0..365 days.
        const rawWindow = Number(args.p_days_window ?? 3);
        const daysWindow = Number.isFinite(rawWindow) ? Math.min(365, Math.max(0, Math.floor(rawWindow))) : 3;
        const rowsRes = await withDbRetry(() => db.execute({
          sql: `SELECT
                  t.id, t.student_id, t.item_name, t.mapping, t.item_price,
                  t.payment_date, t.reference_number, t.bank, COALESCE(t.is_settled, 0) AS is_settled,
                  COALESCE(sm.full_name, sm.arabic_name, '-') AS student_name,
                  COALESCE(sm.college, '-') AS faculty
                FROM transactions t
                LEFT JOIN student_master sm ON sm.student_id = t.student_id
                WHERE t.id_status = 'Valid'
                  AND TRIM(COALESCE(t.student_id, '')) != ''
                  AND COALESCE(t.item_price, 0) > 0
                  AND t.payment_date IS NOT NULL
                  AND LOWER(TRIM(COALESCE(t.mapping, ''))) = 'tuition'
                ORDER BY t.payment_date DESC, t.id DESC`
        }));

        const groups = new Map();
        for (const r of rowsRes.rows) {
          const itemName = String(r.item_name || '').trim() || 'Unknown';
          const mapping = String(r.mapping || '').trim() || 'Tuition';
          const price = Number(r.item_price || 0);
          const key = `${r.student_id}\0${itemName}\0${mapping}\0${price}`;
          if (!groups.has(key)) {
            groups.set(key, {
              student_id: r.student_id,
              student_name: r.student_name || '-',
              faculty: r.faculty || '-',
              item_name: itemName,
              mapping,
              item_price: price,
              rows: []
            });
          }
          groups.get(key).rows.push(r);
        }

        const results = [];
        for (const g of groups.values()) {
          if (new Set(g.rows.map(r => r.reference_number)).size <= 1) continue;
          // Compare CONSECUTIVE payment dates: a group spanning longer than the window (e.g. a
          // student paying the same fee every term) can still contain a real double payment
          // made a day apart, and payments far apart must not be chained into one cluster.
          for (const cluster of clusterDoublePaymentRows(g.rows, daysWindow)) {
            const distinctRefs = new Set(cluster.map(r => r.reference_number));
            if (distinctRefs.size <= 1) continue;
            const totalAmount = cluster.reduce((sum, r) => sum + Number(r.item_price || 0), 0);
            results.push({
              student_id: g.student_id,
              student_name: g.student_name,
              faculty: g.faculty,
              item_name: g.item_name,
              mapping: g.mapping,
              item_price: g.item_price,
              occurrences: distinctRefs.size,
              total_amount: Math.round(totalAmount * 100) / 100,
              first_date: String(cluster[0].payment_date),
              last_date: String(cluster[cluster.length - 1].payment_date),
              // Newest first, as before
              reference_numbers: [...cluster].reverse().map(r => String(r.reference_number)),
              banks: [...cluster].reverse().map(r => String(r.bank || '')),
              settled_flags: [...cluster].reverse().map(r => Boolean(r.is_settled))
            });
          }
        }

        results.sort((a, b) => b.last_date.localeCompare(a.last_date) || b.total_amount - a.total_amount);
        return sendJson(res, 200, { data: results.slice(0, 500) });
      }

      case 'run_database_hygiene_audit': {
        requireRole(user, 'admin', 'run database hygiene audit');
        const clean = Boolean(args.p_clean);

        const [totRes, setRes, unmRes, invRes, idupRes, mapsRes, fixesRes] = await withDbRetry(() => db.batch([
          { sql: 'SELECT COUNT(*) AS cnt FROM transactions', args: [] },
          { sql: 'SELECT COUNT(*) AS cnt FROM transactions WHERE is_settled = 1', args: [] },
          { sql: "SELECT COUNT(*) AS cnt FROM transactions WHERE mapping IS NULL OR mapping = '' OR mapping = 'Unmapped'", args: [] },
          { sql: "SELECT COUNT(*) AS cnt FROM transactions WHERE id_status IS NOT NULL AND id_status != 'Valid'", args: [] },
          {
            sql: `SELECT COALESCE(SUM(c - 1), 0) AS cnt FROM (
                    SELECT COUNT(*) AS c FROM transactions
                    GROUP BY reference_number, item_name, item_price, payment_date
                    HAVING COUNT(*) > 1
                  )`,
            args: []
          },
          { sql: 'SELECT id, item_name, adjusted_item_name, mapping, second_mapping FROM item_mappings ORDER BY id ASC', args: [] },
          { sql: 'SELECT id, reference_number, correct_id, item_name, mapping, second_mapping FROM manual_fixes ORDER BY id ASC', args: [] }
        ], 'read'));

        const totalTx = Number(totRes.rows[0]?.cnt || 0);
        const settledTx = Number(setRes.rows[0]?.cnt || 0);
        const unmappedTx = Number(unmRes.rows[0]?.cnt || 0);
        const invalidIdTx = Number(invRes.rows[0]?.cnt || 0);
        const identicalDups = Number(idupRes.rows[0]?.cnt || 0);

        const seenMappingsExact = new Set();
        const dupMappingIds = [];
        const deletedMappings = [];
        const mappingsByLower = new Map();

        for (const m of mapsRes.rows) {
          const lowerName = String(m.item_name || '').trim().toLowerCase();
          const tupleKey = `${m.adjusted_item_name || ''}\0${m.mapping || ''}\0${m.second_mapping || ''}`;
          if (!mappingsByLower.has(lowerName)) mappingsByLower.set(lowerName, new Set());
          mappingsByLower.get(lowerName).add(tupleKey);

          const exactKey = `${lowerName}\0${tupleKey}`;
          if (seenMappingsExact.has(exactKey)) {
            dupMappingIds.push(m.id);
            deletedMappings.push({
              item_name: m.item_name,
              adjusted_item_name: m.adjusted_item_name,
              mapping: m.mapping,
              second_mapping: m.second_mapping
            });
          } else {
            seenMappingsExact.add(exactKey);
          }
        }

        let conflictingMappings = 0;
        for (const tuples of mappingsByLower.values()) {
          if (tuples.size > 1) conflictingMappings++;
        }

        const seenFixes = new Set();
        const dupFixIds = [];
        const deletedFixes = [];
        for (const f of fixesRes.rows) {
          if (seenFixes.has(f.reference_number)) {
            dupFixIds.push(f.id);
            deletedFixes.push({
              reference_number: f.reference_number,
              correct_id: f.correct_id,
              item_name: f.item_name,
              mapping: f.mapping,
              second_mapping: f.second_mapping
            });
          } else {
            seenFixes.add(f.reference_number);
          }
        }

        const dupMappingsCount = dupMappingIds.length;
        const dupFixesCount = dupFixIds.length;
        let cleanedMappings = 0;
        let cleanedFixes = 0;

        if (clean && (dupMappingIds.length > 0 || dupFixIds.length > 0)) {
          const delStmts = [];
          let mapIdx = -1;
          let fixIdx = -1;
          if (dupMappingIds.length > 0) {
            const ph = dupMappingIds.map(() => '?').join(', ');
            mapIdx = delStmts.length;
            delStmts.push({ sql: `DELETE FROM item_mappings WHERE id IN (${ph})`, args: dupMappingIds });
          }
          if (dupFixIds.length > 0) {
            const ph = dupFixIds.map(() => '?').join(', ');
            fixIdx = delStmts.length;
            delStmts.push({ sql: `DELETE FROM manual_fixes WHERE id IN (${ph})`, args: dupFixIds });
          }
          const delRes = await withDbWriteRetry(() => db.batch(delStmts, 'write'));
          if (mapIdx >= 0) cleanedMappings = delRes[mapIdx]?.rowsAffected || 0;
          if (fixIdx >= 0) cleanedFixes = delRes[fixIdx]?.rowsAffected || 0;
          invalidateReadCache();
        }

        const healthScore = totalTx === 0
          ? 100.0
          : Math.round(Math.max(0, (1 - (invalidIdTx + unmappedTx + identicalDups + dupMappingsCount + dupFixesCount) / (totalTx * 2))) * 1000) / 10;

        const auditDetails = {
          health_score: `${healthScore}%`,
          total_transactions: totalTx,
          settled_transactions: settledTx,
          invalid_ids: invalidIdTx,
          unmapped_items: unmappedTx,
          identical_tx_duplicates: identicalDups,
          duplicate_mappings: dupMappingsCount,
          conflicting_case_mappings: conflictingMappings,
          duplicate_fixes: dupFixesCount,
          cleaned_mappings: cleanedMappings,
          cleaned_fixes: cleanedFixes,
          auto_cleaned: clean,
          is_reverted: false,
          revert_snapshot: {
            deleted_mappings: clean ? deletedMappings : [],
            deleted_fixes: clean ? deletedFixes : []
          }
        };

        const insAudit = await withDbWriteRetry(() => db.execute({
          sql: 'INSERT INTO audit_logs (user_email, action, affected_references, details) VALUES (?, ?, ?, ?) RETURNING id, created_at',
          args: [
            user.email,
            'Database Hygiene Audit',
            `TX:${totalTx}|INVALID:${invalidIdTx}`,
            JSON.stringify(auditDetails)
          ]
        }));

        return sendJson(res, 200, {
          data: {
            audit_id: Number(insAudit.rows[0]?.id),
            created_at: insAudit.rows[0]?.created_at,
            health_score: healthScore,
            total_transactions: totalTx,
            settled_transactions: settledTx,
            invalid_ids: invalidIdTx,
            unmapped_items: unmappedTx,
            identical_tx_duplicates: identicalDups,
            duplicate_mappings: dupMappingsCount,
            conflicting_case_mappings: conflictingMappings,
            duplicate_fixes: dupFixesCount,
            cleaned_mappings: cleanedMappings,
            cleaned_fixes: cleanedFixes,
            auto_cleaned: clean
          }
        });
      }

      case 'preview_program_cleanup': {
        requireRole(user, 'admin', 'check student programs');
        return sendJson(res, 200, { data: await previewProgramCleanup(db) });
      }

      case 'apply_program_cleanup': {
        requireRole(user, 'admin', 'clean student programs');
        const out = await applyProgramCleanup(db, user);
        invalidateReadCache();
        return sendJson(res, 200, { data: out });
      }

      case 'undo_program_cleanup': {
        requireRole(user, 'admin', 'undo the student program cleanup');
        const out = await undoProgramCleanup(db, user);
        invalidateReadCache();
        return sendJson(res, 200, { data: out });
      }

      case 'rollback_database_hygiene_audit': {
        requireRole(user, 'admin', 'rollback database hygiene audit');
        const result = await executeHygieneRollback(db, user, Number(args.p_audit_id));
        invalidateReadCache();
        return sendJson(res, 200, { data: result });
      }

      case 'revert_audit_log_entry': {
        requireRole(user, 'admin', 'revert audit log entry');
        const auditId = Number(args.p_audit_id);
        const logRes = await withDbRetry(() => db.execute({
          sql: 'SELECT id, user_email, action, details FROM audit_logs WHERE id = ? LIMIT 1',
          args: [auditId]
        }));
        if (!logRes.rows.length) {
          return sendJson(res, 404, { error: `Audit log entry #${auditId} not found` });
        }

        const auditRow = logRes.rows[0];
        const details = parseDetailsJson(auditRow.details);
        if (details.is_reverted === true) {
          return sendJson(res, 400, { error: `Audit log entry #${auditId} has already been reverted` });
        }

        if (auditRow.action === 'Database Hygiene Audit') {
          const result = await executeHygieneRollback(db, user, auditId);
          return sendJson(res, 200, { data: result });
        }

        // Only replay revert instructions the server accepted when the entry was written:
        // sanitizeAuditLogRow signs revert_data (bound to author + action) for accountant+ and
        // strips it for everyone else. Unsigned payloads (planted via string details, direct DB
        // edits, entries written before signing existed) or payloads copied to another entry
        // fail here.
        if (details.revert_data !== undefined && details.revert_data !== null) {
          const sigOk = verifyServerPayload(
            AUDIT_REVERT_SIG_PURPOSE,
            auditRevertSigInput(auditRow.user_email, auditRow.action, details.revert_data),
            details.revert_sig
          );
          if (!sigOk) {
            return sendJson(res, 403, {
              error: `Security block: the revert data of audit entry #${auditId} was not recorded by the server (unsigned or altered), so it cannot be replayed automatically.`
            });
          }
        }

        const authorEmail = String(auditRow.user_email || '').trim().toLowerCase();
        if (authorEmail && authorEmail !== 'system@nu.edu.eg' && authorEmail !== PRIMARY_ADMIN_EMAIL) {
          let authorRole = 'viewer';
          try {
            const authorRes = await withDbRetry(() => db.execute({
              sql: "SELECT COALESCE(NULLIF(TRIM(payments_role), ''), role) AS eff_role FROM user_roles WHERE LOWER(TRIM(email)) = ? LIMIT 1",
              args: [authorEmail]
            }));
            authorRole = authorRes.rows[0]?.eff_role || 'viewer';
          } catch (err) {
            if (!/no such column/i.test(String(err?.message || ''))) throw err;
            const authorRes = await withDbRetry(() => db.execute({
              sql: 'SELECT role FROM user_roles WHERE LOWER(TRIM(email)) = ? LIMIT 1',
              args: [authorEmail]
            }));
            authorRole = authorRes.rows[0]?.role || 'viewer';
          }
          if (roleLevel(authorRole) < roleLevel('accountant')) {
            return sendJson(res, 403, { error: `Security block: cannot execute revert_data authored by non-accountant user (${auditRow.user_email})` });
          }
        }

        const revertData = details.revert_data;
        if (!revertData || !revertData.table_name) {
          return sendJson(res, 200, {
            data: {
              success: false,
              message: 'No point-in-time revert snapshot is attached to this audit log entry.'
            }
          });
        }

        const tbl = String(revertData.table_name || '');
        const op = String(revertData.operation || '');
        let restored = 0;
        const stmts = [];
        const batchClearIndices = [];

        if (tbl === 'item_mappings') {
          if (op === 'delete' || op === 'update') {
            for (const r of (revertData.previous_rows || [])) {
              stmts.push({ sql: 'DELETE FROM item_mappings WHERE item_name = ?', args: [r.item_name] });
              stmts.push({
                sql: 'INSERT INTO item_mappings (item_name, adjusted_item_name, mapping, second_mapping) VALUES (?, ?, ?, ?)',
                args: [r.item_name ?? null, r.adjusted_item_name ?? null, r.mapping ?? null, r.second_mapping ?? null]
              });
              restored++;
            }
          } else if (op === 'insert') {
            for (const key of (revertData.inserted_keys || [])) {
              stmts.push({ sql: 'DELETE FROM item_mappings WHERE item_name = ?', args: [key] });
              restored++;
            }
          }
        } else if (tbl === 'manual_fixes') {
          if (op === 'delete' || op === 'update') {
            for (const r of (revertData.previous_rows || [])) {
              stmts.push({ sql: 'DELETE FROM manual_fixes WHERE reference_number = ?', args: [r.reference_number] });
              stmts.push({
                sql: 'INSERT INTO manual_fixes (reference_number, correct_id, item_name, mapping, second_mapping) VALUES (?, ?, ?, ?, ?)',
                args: [r.reference_number ?? null, r.correct_id ?? null, r.item_name ?? null, r.mapping ?? null, r.second_mapping ?? null]
              });
              restored++;
            }
          }
          // 'insert' entries, and bulk 'update' entries that also created new fixes, list those keys
          if (op === 'insert' || op === 'update') {
            for (const key of (revertData.inserted_keys || [])) {
              stmts.push({ sql: 'DELETE FROM manual_fixes WHERE reference_number = ?', args: [key] });
              restored++;
            }
          }
        } else if (tbl === 'transactions_erp' || tbl === 'foreign_transactions_erp') {
          // Revert ONLY the rows this audit entry stamped (never every row carrying the batch
          // number: another recording may share it), and only while they still carry this batch.
          const built = buildErpRevertStatements(tbl, revertData);
          stmts.push(...built.stmts);
          batchClearIndices.push(...built.countIndices);
        } else {
          return sendJson(res, 200, {
            data: {
              success: false,
              message: `Unsupported revert table: ${tbl}`
            }
          });
        }

        const updatedDetails = { ...details, is_reverted: true };
        stmts.push({
          sql: 'UPDATE audit_logs SET details = ? WHERE id = ?',
          args: [JSON.stringify(updatedDetails), auditId]
        });

        const batchResults = await withDbWriteRetry(() => db.batch(stmts, 'write'));
        for (const idx of batchClearIndices) {
          restored += batchResults[idx]?.rowsAffected || 0;
        }

        await withDbWriteRetry(() => db.execute({
          sql: 'INSERT INTO audit_logs (user_email, action, affected_references, details) VALUES (?, ?, ?, ?)',
          args: [
            user.email,
            'Audit Action Reverted',
            `Audit #${auditId}`,
            JSON.stringify({
              reverted_audit_id: auditId,
              reverted_action: auditRow.action,
              table_name: tbl,
              operation: op,
              restored_count: restored,
              reverted_at: new Date().toISOString()
            })
          ]
        }));
        invalidateReadCache();

        return sendJson(res, 200, {
          data: {
            success: true,
            audit_id: auditId,
            restored_count: restored,
            message: `Successfully reverted Audit #${auditId} (${restored} record(s) restored).`
          }
        });
      }

      case 'get_operational_checklist': {
        requireRole(user, 'viewer', 'view operational checklist');
        let fawryUnresolvedCnt = 0;
        let fawryUnresolvedEgp = 0;
        let unmappedCnt = 0;
        let unmappedDistinct = 0;
        let unsettledCnt = 0;
        let unsettledEgp = 0;
        let erpFawry = 0;
        let foreignRow = {};

        try {
          const [statsRes, foreignRes] = await withDbRetry(() => db.batch([
            { sql: 'SELECT * FROM transactions_live_stats WHERE id = 1', args: [] },
            {
              sql: `SELECT
                      SUM(CASE WHEN COALESCE(id_status, '') NOT IN ('Valid', 'Exempt') THEN 1 ELSE 0 END) AS unresolved_cnt,
                      COALESCE(SUM(CASE WHEN COALESCE(id_status, '') NOT IN ('Valid', 'Exempt') THEN amount ELSE 0 END), 0) AS unresolved_total,
                      SUM(CASE WHEN COALESCE(id_status, '') IN ('Valid', 'Exempt') AND (erp_batch_number IS NULL OR TRIM(erp_batch_number) = '') THEN 1 ELSE 0 END) AS erp_ready_cnt
                    FROM foreign_transactions`,
              args: []
            }
          ], 'read'));
          if (statsRes.rows.length > 0) {
            const s = statsRes.rows[0];
            fawryUnresolvedCnt = Number(s.unresolved_count || 0);
            fawryUnresolvedEgp = Number(s.unresolved_price_micros || 0) / 1e6;
            unmappedCnt = Number(s.unmapped_count || 0);
            unsettledCnt = Number(s.unsettled_count || 0);
            unsettledEgp = Number(s.unsettled_price_micros || 0) / 1e6;
            erpFawry = Number(s.erp_ready_count || 0);
            foreignRow = foreignRes.rows[0] || {};
            if (unmappedCnt > 0) {
              const distRes = await withDbRetry(() => db.execute({
                sql: "SELECT COUNT(DISTINCT NULLIF(TRIM(item_name), '')) AS distinct_cnt FROM transactions WHERE mapping IS NULL OR TRIM(mapping) = ''"
              }));
              unmappedDistinct = Number(distRes.rows[0]?.distinct_cnt || 0);
            }
          } else {
            throw Object.assign(new Error('no such table: transactions_live_stats'), { _fallback: true });
          }
        } catch (err) {
          if (!err?._fallback && !/no such table/i.test(String(err?.message || ''))) throw err;
          // Single-pass fallback when transactions_live_stats has not been created yet
          const [fawryAggRes, unmappedDistRes, foreignRes] = await withDbRetry(() => db.batch([
            {
              sql: `SELECT
                      SUM(CASE WHEN COALESCE(id_status, '') NOT IN ('Valid', 'Exempt') AND NOT (${EXEMPT_MAPPING_SQL}) THEN 1 ELSE 0 END) AS unresolved_cnt,
                      COALESCE(SUM(CASE WHEN COALESCE(id_status, '') NOT IN ('Valid', 'Exempt') AND NOT (${EXEMPT_MAPPING_SQL}) THEN item_price ELSE 0 END), 0) AS unresolved_total,
                      SUM(CASE WHEN mapping IS NULL OR TRIM(mapping) = '' THEN 1 ELSE 0 END) AS unmapped_cnt,
                      SUM(CASE WHEN COALESCE(is_settled, 0) = 0 THEN 1 ELSE 0 END) AS unsettled_cnt,
                      COALESCE(SUM(CASE WHEN COALESCE(is_settled, 0) = 0 THEN item_price ELSE 0 END), 0) AS unsettled_total,
                      SUM(CASE WHEN (COALESCE(id_status, '') IN ('Valid', 'Exempt') OR ${EXEMPT_MAPPING_SQL}) AND (erp_batch_number IS NULL OR TRIM(erp_batch_number) = '') THEN 1 ELSE 0 END) AS erp_ready_cnt
                    FROM transactions`,
              args: []
            },
            {
              sql: "SELECT COUNT(DISTINCT NULLIF(TRIM(item_name), '')) AS distinct_cnt FROM transactions WHERE mapping IS NULL OR TRIM(mapping) = ''",
              args: []
            },
            {
              sql: `SELECT
                      SUM(CASE WHEN COALESCE(id_status, '') NOT IN ('Valid', 'Exempt') THEN 1 ELSE 0 END) AS unresolved_cnt,
                      COALESCE(SUM(CASE WHEN COALESCE(id_status, '') NOT IN ('Valid', 'Exempt') THEN amount ELSE 0 END), 0) AS unresolved_total,
                      SUM(CASE WHEN COALESCE(id_status, '') IN ('Valid', 'Exempt') AND (erp_batch_number IS NULL OR TRIM(erp_batch_number) = '') THEN 1 ELSE 0 END) AS erp_ready_cnt
                    FROM foreign_transactions`,
              args: []
            }
          ], 'read'));
          const fa = fawryAggRes.rows[0] || {};
          fawryUnresolvedCnt = Number(fa.unresolved_cnt || 0);
          fawryUnresolvedEgp = Number(fa.unresolved_total || 0);
          unmappedCnt = Number(fa.unmapped_cnt || 0);
          unmappedDistinct = Number(unmappedDistRes.rows[0]?.distinct_cnt || 0);
          unsettledCnt = Number(fa.unsettled_cnt || 0);
          unsettledEgp = Number(fa.unsettled_total || 0);
          erpFawry = Number(fa.erp_ready_cnt || 0);
          foreignRow = foreignRes.rows[0] || {};
        }

        const erpForeign = Number(foreignRow.erp_ready_cnt || 0);
        return sendJson(res, 200, {
          data: {
            unresolved_fawry_count: fawryUnresolvedCnt,
            unresolved_fawry_egp: Math.round(fawryUnresolvedEgp * 100) / 100,
            unresolved_foreign_count: Number(foreignRow.unresolved_cnt || 0),
            unresolved_foreign_usd: Math.round(Number(foreignRow.unresolved_total || 0) * 100) / 100,
            unmapped_fawry_count: unmappedCnt,
            unmapped_distinct_items: unmappedDistinct,
            unsettled_fawry_count: unsettledCnt,
            unsettled_fawry_egp: Math.round(unsettledEgp * 100) / 100,
            erp_ready_count: erpFawry + erpForeign,
            erp_ready_fawry_count: erpFawry,
            erp_ready_foreign_count: erpForeign
          }
        });
      }

      case 'get_period_close_readiness': {
        requireRole(user, 'viewer', 'check period close readiness');
        const periodMonth = String(args.p_period_month || '').trim();
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(periodMonth)) {
          return sendJson(res, 400, { error: 'Valid p_period_month (YYYY-MM) is required.' });
        }
        const startDate = `${periodMonth}-01`;
        const endDate = `${periodMonth}-31`;

        const [fawryRes, foreignRes, lockRes] = await withDbRetry(() => db.batch([
          {
            sql: `SELECT
                    COUNT(*) AS total_count,
                    COALESCE(SUM(item_price), 0) AS total_egp,
                    SUM(CASE WHEN COALESCE(id_status, '') NOT IN ('Valid', 'Exempt') AND NOT (${EXEMPT_MAPPING_SQL}) THEN 1 ELSE 0 END) AS invalid_count,
                    SUM(CASE WHEN mapping IS NULL OR TRIM(mapping) = '' THEN 1 ELSE 0 END) AS unmapped_count,
                    SUM(CASE WHEN COALESCE(is_settled, 0) = 0 THEN 1 ELSE 0 END) AS unsettled_count,
                    SUM(CASE WHEN erp_batch_number IS NULL OR TRIM(erp_batch_number) = '' THEN 1 ELSE 0 END) AS unposted_count
                  FROM transactions
                  WHERE payment_date >= ? AND payment_date <= ?`,
            args: [startDate, endDate]
          },
          {
            sql: `SELECT
                    COUNT(*) AS total_count,
                    COALESCE(SUM(amount), 0) AS total_usd,
                    SUM(CASE WHEN COALESCE(id_status, '') NOT IN ('Valid', 'Exempt') THEN 1 ELSE 0 END) AS invalid_count,
                    SUM(CASE WHEN erp_batch_number IS NULL OR TRIM(erp_batch_number) = '' THEN 1 ELSE 0 END) AS unposted_count
                  FROM foreign_transactions
                  WHERE COALESCE(value_date, transaction_date) >= ? AND COALESCE(value_date, transaction_date) <= ?`,
            args: [startDate, endDate]
          },
          {
            sql: `SELECT is_closed, closed_by, closed_at FROM closed_periods WHERE period_month = ? LIMIT 1`,
            args: [periodMonth]
          }
        ], 'read'));

        const f = fawryRes.rows[0] || {};
        const fx = foreignRes.rows[0] || {};
        const lockRow = lockRes.rows[0] || null;
        const fawrySummary = {
          total_count: Number(f.total_count || 0),
          total_egp: Math.round(Number(f.total_egp || 0) * 100) / 100,
          invalid_count: Number(f.invalid_count || 0),
          unmapped_count: Number(f.unmapped_count || 0),
          unsettled_count: Number(f.unsettled_count || 0),
          unposted_count: Number(f.unposted_count || 0)
        };
        const foreignSummary = {
          total_count: Number(fx.total_count || 0),
          total_usd: Math.round(Number(fx.total_usd || 0) * 100) / 100,
          invalid_count: Number(fx.invalid_count || 0),
          unposted_count: Number(fx.unposted_count || 0)
        };
        const readyToClose = (
          fawrySummary.invalid_count === 0 &&
          fawrySummary.unmapped_count === 0 &&
          fawrySummary.unsettled_count === 0 &&
          fawrySummary.unposted_count === 0 &&
          foreignSummary.invalid_count === 0 &&
          foreignSummary.unposted_count === 0
        );

        return sendJson(res, 200, {
          data: {
            period_month: periodMonth,
            is_closed: lockRow ? Boolean(lockRow.is_closed) : false,
            closed_by: lockRow?.closed_by || null,
            closed_at: lockRow?.closed_at || null,
            fawry: fawrySummary,
            foreign: foreignSummary,
            ready_to_close: readyToClose
          }
        });
      }

      case 'detect_fawry_duplicates': {
        requireRole(user, 'viewer', 'detect duplicate transactions');
        const dupRes = await withDbRetry(() => db.execute({
          sql: `WITH norm_tx AS (
                  SELECT
                    id,
                    reference_number,
                    item_price,
                    item_name,
                    check_column,
                    erp_batch_number,
                    is_settled,
                    ROUND(COALESCE(item_price, 0), 2) AS norm_price,
                    TRIM(COALESCE(check_column, reference_number || '-' || TRIM(COALESCE(item_name, '')))) AS norm_check
                  FROM transactions
                  WHERE reference_number IS NOT NULL AND TRIM(reference_number) != ''
                ),
                dup_groups AS (
                  SELECT reference_number, norm_price, norm_check
                  FROM norm_tx
                  GROUP BY reference_number, norm_price, norm_check
                  HAVING COUNT(*) > 1
                )
                SELECT t.id, t.reference_number, t.item_price, t.item_name, t.check_column, t.erp_batch_number, t.is_settled
                FROM norm_tx t
                INNER JOIN dup_groups d
                  ON t.reference_number = d.reference_number
                 AND t.norm_price = d.norm_price
                 AND t.norm_check = d.norm_check
                ORDER BY t.reference_number ASC, t.id ASC
                LIMIT 5000`,
          args: []
        }));

        return sendJson(res, 200, {
          data: dupRes.rows.map(r => ({
            id: Number(r.id),
            reference_number: r.reference_number,
            item_price: Number(r.item_price || 0),
            item_name: r.item_name,
            check_column: r.check_column,
            erp_batch_number: r.erp_batch_number || null,
            is_settled: Boolean(r.is_settled)
          }))
        });
      }

      case 'list_export_templates': {
        requireRole(user, 'viewer', 'list export templates');
        return sendJson(res, 200, { data: await listExportTemplates(db, user, args.p_scope || null) });
      }

      case 'save_export_template': {
        requireRole(user, 'viewer', 'save export template');
        const out = await saveExportTemplate(db, user, args);
        invalidateReadCache();
        return sendJson(res, 200, { data: out });
      }

      case 'delete_export_template': {
        requireRole(user, 'viewer', 'delete export template');
        const out = await deleteExportTemplate(db, user, args.p_id);
        invalidateReadCache();
        return sendJson(res, 200, { data: out });
      }

      case 'set_default_export_template': {
        requireRole(user, 'viewer', 'set default export template');
        const out = await setDefaultExportTemplate(db, user, {
          scope: args.p_scope,
          template_id: args.p_template_id
        });
        invalidateReadCache();
        return sendJson(res, 200, { data: out });
      }

      default:
        return sendJson(res, 400, { error: `Unknown RPC function: ${fn}` });
    }
  } catch (err) {
    const guardHit = /Accounting period is closed|cannot be (deleted|changed)/i.test(String(err?.message || ''));
    const status = err.status || (guardHit ? 403 : 500);
    if (status >= 500) {
      // Raw driver/SQL errors can reveal schema and query text: log them, return a generic message.
      return sendServerError(res, err, 'api/rpc');
    }
    return sendJson(res, status, { error: err.message || 'RPC execution error' });
  }
}
