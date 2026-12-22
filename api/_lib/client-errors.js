// Errors reported by users' browsers: one row per distinct error with a counter, and at most one admin
// notification per error per day. No user is recorded and all text is scrubbed again here.
// (table also in turso/schema.sql; created here on first use)
import crypto from 'node:crypto';
import { withDbRetry, withDbWriteRetry } from './db.js';
import { addNotification } from './notifications.js';
import { cleanErrorReport } from '../../error-scrub.js';

export const CLIENT_ERRORS_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS client_errors (
  fingerprint TEXT PRIMARY KEY,
  type        TEXT NOT NULL,
  message     TEXT NOT NULL,
  location    TEXT,
  view        TEXT,
  count       INTEGER NOT NULL DEFAULT 1,
  first_seen  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  last_seen   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
)`;

const KEEP_DAYS = 90;
export const MAX_NEW_ERRORS_PER_DAY = 100;
const ensured = new WeakSet();

async function ensureSchema(db) {
  if (ensured.has(db)) return;
  await withDbRetry(() => db.execute(CLIENT_ERRORS_SCHEMA_SQL));
  ensured.add(db);
}

export async function recordClientError(db, raw) {
  await ensureSchema(db);
  const report = cleanErrorReport(raw);
  const location = report.frames.join(' < ') || null;
  const fingerprint = crypto.createHash('sha256').update([report.type, report.message, report.frames[0] || ''].join('|')).digest('hex').slice(0, 24);

  const known = await withDbWriteRetry(() => db.execute({
    sql: "UPDATE client_errors SET count = count + 1, last_seen = strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), view = ? WHERE fingerprint = ?",
    args: [report.view || null, fingerprint]
  }));
  if (!known.rowsAffected) {
    // A broken release (or a misbehaving client) must not flood the table or the admins' bell.
    const today = await withDbRetry(() => db.execute("SELECT COUNT(*) AS n FROM client_errors WHERE first_seen >= strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 day')"));
    if (Number(today.rows[0]?.n || 0) >= MAX_NEW_ERRORS_PER_DAY) return { stored: false };
    await withDbWriteRetry(() => db.batch([
      { sql: `DELETE FROM client_errors WHERE last_seen < strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-${KEEP_DAYS} days')`, args: [] },
      {
        sql: `INSERT INTO client_errors (fingerprint, type, message, location, view) VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(fingerprint) DO UPDATE SET count = count + 1`,
        args: [fingerprint, report.type, report.message, location, report.view || null]
      }
    ], 'write'));
  }

  await addNotification(db, {
    source: 'payments',
    category: 'app-error',
    severity: 'error',
    audience: 'admin',
    title: `App error: ${report.type}${report.view ? ` on ${report.view}` : ''}`,
    body: `${report.message}${report.frames[0] ? ` (at ${report.frames[0]})` : ''}`,
    dedupeKey: `client-error:${fingerprint}:${new Date().toISOString().slice(0, 10)}`
  });
  return { stored: true };
}
