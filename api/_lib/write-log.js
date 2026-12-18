// Server-side record of every write that goes through /api/query.
//
// The audit trail (audit_logs) is written by the browser, so someone calling /api/query directly
// could change data without leaving an entry there. This log is written by the server after each
// successful insert / upsert / update / delete, whatever the client does. Nobody can change or
// delete it through the API; admins can read it.
import { withDbRetry, withDbWriteRetry } from './db.js';

export const WRITE_LOG_SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS api_write_log (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    user_email  TEXT NOT NULL,
    user_role   TEXT,
    table_name  TEXT NOT NULL,
    operation   TEXT NOT NULL,
    row_count   INTEGER,
    filters     TEXT,
    ip          TEXT
  )`,
  'CREATE INDEX IF NOT EXISTS idx_api_write_log_created ON api_write_log(created_at)'
];

const ensured = new WeakSet();

export async function ensureWriteLogSchema(db) {
  if (!db || ensured.has(db)) return;
  for (const sql of WRITE_LOG_SCHEMA_SQL) {
    await withDbRetry(() => db.execute(sql));
  }
  ensured.add(db);
}

function requestIp(req) {
  const vercelIp = String(req?.headers?.['x-vercel-forwarded-for'] || '').split(',')[0].trim();
  if (vercelIp) return vercelIp;
  const xff = req?.headers?.['x-forwarded-for'];
  const first = String(Array.isArray(xff) ? xff[0] : (xff || '')).split(',')[0].trim();
  return first || String(req?.headers?.['x-real-ip'] || req?.socket?.remoteAddress || '').trim() || null;
}

const MAX_FILTER_TEXT = 2000;

/**
 * Records one write. Never throws: the data change already happened, and failing the request
 * now would only make the client retry it. A failure is logged for the operators instead.
 */
export async function recordApiWrite(db, req, user, { table, operation, rowCount = null, filters = null }) {
  try {
    await ensureWriteLogSchema(db);
    let filterText = null;
    if (filters !== null && filters !== undefined) {
      filterText = JSON.stringify(filters);
      if (filterText.length > MAX_FILTER_TEXT) filterText = `${filterText.slice(0, MAX_FILTER_TEXT)}…`;
    }
    await withDbWriteRetry(() => db.execute({
      sql: `INSERT INTO api_write_log (user_email, user_role, table_name, operation, row_count, filters, ip)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [
        String(user?.email || 'unknown'),
        user?.role ? String(user.role) : null,
        String(table),
        String(operation),
        Number.isFinite(Number(rowCount)) ? Number(rowCount) : null,
        filterText,
        requestIp(req)
      ]
    }));
  } catch (err) {
    console.error('[write-log] could not record a write:', err?.message || err);
  }
}
