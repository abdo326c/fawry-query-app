// Deletes Fawry transactions whose item_price is 0 from the Turso database.
//
// Why: the Fawry dashboard export can list two item lines for one reference number, a 0.00
// placeholder and the line with the amount actually paid. Imports now skip the 0.00 line
// (csv-processor.js); this script removes the ones imported before that fix.
//
// Safe by default: without --confirm it only prints what WOULD be deleted (dry run).
// Before deleting it always saves a JSON backup of those rows to backups/ (git-ignored).
//
// By default only zero rows whose reference ALSO has a non-zero (paid) row are deleted.
// Zero rows with no paid sibling are listed, and deleted only with --include-orphans.
//
// Usage (PowerShell):
//   $env:TURSO_DATABASE_URL = "libsql://..."
//   $env:TURSO_AUTH_TOKEN   = "..."
//   node scripts/delete_zero_price_transactions.mjs                     # dry run + backup
//   node scripts/delete_zero_price_transactions.mjs --confirm           # delete (open periods only)
//   node scripts/delete_zero_price_transactions.mjs --confirm --include-orphans
//   node scripts/delete_zero_price_transactions.mjs --confirm --include-closed-periods
//
// Rows in a CLOSED accounting period are protected by the period-lock triggers. If any are
// selected, the delete stops unless --include-closed-periods is given; that switches the lock
// off for this one delete only (set and cleared inside the same transaction), and the audit
// log records it. The whole delete is one transaction: every selected row goes, or none does.
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@libsql/client';
import { withDbRetry, withDbWriteRetry } from '../api/_lib/db.js';

const args = new Set(process.argv.slice(2));
const CONFIRM = args.has('--confirm');
const INCLUDE_ORPHANS = args.has('--include-orphans');
const INCLUDE_CLOSED = args.has('--include-closed-periods');
const ACTOR = (process.env.DELETE_ACTOR || 'maintenance script').trim();

const url = process.env.TURSO_DATABASE_URL;
if (!url) {
  console.error('Error: set TURSO_DATABASE_URL (and TURSO_AUTH_TOKEN) first.');
  process.exit(1);
}
const db = createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN || undefined });

// ---------------------------------------------------------------- 1. find zero rows
const res = await withDbRetry(() => db.execute(`
  SELECT t.*,
         EXISTS (SELECT 1 FROM transactions p
                  WHERE TRIM(p.reference_number) = TRIM(t.reference_number)
                    AND COALESCE(p.item_price, 0) <> 0) AS has_paid_sibling,
         EXISTS (SELECT 1 FROM closed_periods c
                  WHERE c.is_closed = 1 AND c.period_month = substr(t.payment_date, 1, 7)) AS in_closed_period
    FROM transactions t
   WHERE COALESCE(t.item_price, 0) = 0
   ORDER BY t.payment_date, t.id`));

const rows = res.rows;
console.log(`Database: ${url.replace(/\/\/([^.]+)\..*/, '//$1…')}`);
console.log(`Transactions with item price 0: ${rows.length}`);
if (rows.length === 0) {
  console.log('Nothing to delete.');
  process.exit(0);
}

const withSibling = rows.filter(r => Number(r.has_paid_sibling) === 1);
const orphans = rows.filter(r => Number(r.has_paid_sibling) !== 1);
const selected = INCLUDE_ORPHANS ? rows : withSibling;

const show = (r) => console.log(
  `  ${String(r.reference_number).padEnd(12)} ${String(r.payment_date || '(no date)').padEnd(11)} ` +
  `${String(r.student_id || '').padEnd(12)} ${String(r.item_name || '').slice(0, 30).padEnd(31)}` +
  `${Number(r.is_settled) ? ' settled' : ''}${String(r.erp_batch_number || '').trim() ? ' ERP:' + r.erp_batch_number : ''}` +
  `${Number(r.in_closed_period) ? ' [closed period]' : ''}`
);
console.log(`\n${withSibling.length} have a paid line for the same reference (duplicate placeholders):`);
withSibling.forEach(show);
console.log(`\n${orphans.length} have NO paid line for the same reference${INCLUDE_ORPHANS ? ' (included: --include-orphans)' : ' (kept; add --include-orphans to delete them too)'}:`);
orphans.forEach(show);

const closedCount = selected.filter(r => Number(r.in_closed_period) === 1).length;
const erpPosted = selected.filter(r => String(r.erp_batch_number || '').trim()).length;
if (erpPosted > 0) console.log(`\n⚠ ${erpPosted} selected row(s) have an ERP batch number.`);
if (closedCount > 0) console.log(`⚠ ${closedCount} selected row(s) are in CLOSED accounting periods.`);

// ---------------------------------------------------------------- 2. backup (always)
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backupDir = path.resolve(import.meta.dirname, '..', 'backups');
fs.mkdirSync(backupDir, { recursive: true });
const backupFile = path.join(backupDir, `zero_price_transactions_${stamp}.json`);
fs.writeFileSync(backupFile, JSON.stringify(rows, null, 1));
console.log(`\nBackup saved: ${backupFile} (${rows.length} rows)`);

// ---------------------------------------------------------------- 3. delete
if (selected.length === 0) {
  console.log('\nNo rows selected for deletion.');
  process.exit(0);
}
if (!CONFIRM) {
  console.log(`\nDry run only. ${selected.length} row(s) would be deleted. Re-run with --confirm to delete.`);
  process.exit(0);
}
if (closedCount > 0 && !INCLUDE_CLOSED) {
  console.error(`\nStopped: ${closedCount} row(s) are in closed accounting periods. Reopen those months in Admin,`);
  console.error('or re-run with --include-closed-periods to delete them anyway (recorded in the audit log).');
  process.exit(1);
}

const ids = selected.map(r => Number(r.id));
const statements = [];
if (INCLUDE_CLOSED) statements.push({ sql: 'INSERT OR IGNORE INTO period_lock_bypass (id) VALUES (1)', args: [] });
statements.push({
  sql: `DELETE FROM transactions WHERE COALESCE(item_price, 0) = 0 AND id IN (${ids.map(() => '?').join(',')})`,
  args: ids
});
if (INCLUDE_CLOSED) statements.push({ sql: 'DELETE FROM period_lock_bypass', args: [] });
statements.push({
  sql: 'INSERT INTO audit_logs (user_email, action, affected_references, details) VALUES (?, ?, ?, ?)',
  args: [
    ACTOR,
    'Zero-Price Transactions Deleted (script)',
    selected.map(r => r.reference_number).join(', ').slice(0, 4000),
    JSON.stringify({
      deleted_count: selected.length,
      orphans_included: INCLUDE_ORPHANS,
      erp_posted_count: erpPosted,
      closed_period_count: closedCount,
      closed_periods_bypassed: INCLUDE_CLOSED && closedCount > 0,
      backup_file: path.basename(backupFile),
      deleted_at: new Date().toISOString()
    })
  ]
});

const results = await withDbWriteRetry(() => db.batch(statements, 'write'));
const deleted = results[INCLUDE_CLOSED ? 1 : 0].rowsAffected;
const left = Number((await db.execute('SELECT COUNT(*) AS n FROM transactions WHERE COALESCE(item_price, 0) = 0')).rows[0].n);
console.log(`\nDeleted ${deleted} row(s). Zero-price rows remaining: ${left}.`);
console.log('Recorded in the audit log as "Zero-Price Transactions Deleted (script)".');
