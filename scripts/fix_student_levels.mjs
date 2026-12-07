/**
 * Student level (UG/PG) audit & repair for transactions and foreign_transactions.
 *
 * Every transaction stores its own student_level. It goes stale when:
 *   - the transaction's student_id is in a different form from student_master
 *     (ERP 9-digit "018270055" vs "18270055"), so the lookup missed the student and the
 *     9-digit fallback labelled them UG (fixed in api/_lib/rbac.js, but old rows keep the label);
 *   - the student's program was changed later and propagation did not reach the row.
 *
 * This script recomputes the level for every row from student_master (same resolver as the
 * API) and reports each row whose stored level differs.
 *
 * Usage:
 *   node scripts/fix_student_levels.mjs            report only (writes a CSV, changes nothing)
 *   node scripts/fix_student_levels.mjs --fix      also corrects rows in OPEN accounting periods
 *   npm run levels:check / npm run levels:fix
 *
 * Rows in closed periods are reported but never changed: reopen the period in Admin first if
 * the closed month's UG/PG split should be restated, then run --fix again.
 */

import fs from 'fs';
import path from 'path';
import { createClient } from '@libsql/client';
import { withDbRetry, withDbWriteRetry } from '../api/_lib/db.js';
import { resolveStudentLevelsBatch } from '../api/_lib/rbac.js';

const TABLES = [
  { name: 'transactions', ref: 'reference_number', dateExpr: 'payment_date', amount: 'item_price' },
  { name: 'foreign_transactions', ref: 'reference_number', dateExpr: 'COALESCE(value_date, transaction_date)', amount: 'amount' }
];

function getTursoClient() {
  const url = process.env.TURSO_DATABASE_URL || '';
  if (!url) throw new Error('TURSO_DATABASE_URL is not set (see .env.example).');
  return createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN || undefined });
}

const csvCell = (v) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export async function auditStudentLevels(db, { applyFixes = false } = {}) {
  const closedRes = await withDbRetry(() => db.execute('SELECT period_month FROM closed_periods WHERE is_closed = 1'));
  const closed = new Set(closedRes.rows.map(r => String(r.period_month)));

  const mismatches = [];
  for (const t of TABLES) {
    const res = await withDbRetry(() => db.execute(
      `SELECT id, ${t.ref} AS ref, ${t.dateExpr} AS d, ${t.amount} AS amount, student_id, student_level
         FROM ${t.name}
        WHERE TRIM(COALESCE(student_id, '')) NOT IN ('', 'Empty', 'Missing', 'Missing ID')`
    ));
    const levels = await resolveStudentLevelsBatch(db, res.rows.map(r => r.student_id));
    for (const r of res.rows) {
      const sid = String(r.student_id).trim();
      const expected = levels.get(sid) ?? null;
      const stored = r.student_level ? String(r.student_level).trim().toUpperCase() : null;
      if (!expected || expected === stored) continue; // never blank out a level we cannot resolve
      const month = r.d ? String(r.d).slice(0, 7) : null;
      mismatches.push({
        table: t.name, id: r.id, ref: r.ref, date: r.d, amount: r.amount, student_id: sid,
        stored, expected, closed: month ? closed.has(month) : false
      });
    }
  }

  let fixed = 0;
  if (applyFixes) {
    const open = mismatches.filter(m => !m.closed);
    const stmts = open.map(m => ({
      sql: `UPDATE ${m.table} SET student_level = ? WHERE id = ?`,
      args: [m.expected, m.id]
    }));
    for (let i = 0; i < stmts.length; i += 200) {
      const slice = stmts.slice(i, i + 200);
      await withDbWriteRetry(() => db.batch(slice, 'write'));
      fixed += slice.length;
    }
    if (fixed > 0) {
      await withDbWriteRetry(() => db.execute({
        sql: 'INSERT INTO audit_logs (user_email, action, affected_references, details) VALUES (?, ?, ?, ?)',
        args: [
          'system@nu.edu.eg',
          'Student Level Recompute',
          `ROWS:${fixed}`,
          JSON.stringify({
            fixed,
            skipped_closed: mismatches.length - fixed,
            changes: open.slice(0, 500).map(m => ({ t: m.table, ref: m.ref, sid: m.student_id, from: m.stored, to: m.expected }))
          })
        ]
      }));
    }
  }
  return { mismatches, fixed };
}

async function main() {
  const applyFixes = process.argv.includes('--fix');
  const db = getTursoClient();
  const { mismatches, fixed } = await auditStudentLevels(db, { applyFixes });

  const students = new Set(mismatches.map(m => m.student_id));
  const sum = (arr) => arr.reduce((a, m) => a + (Number(m.amount) || 0), 0);
  const byDir = {};
  for (const m of mismatches) {
    const k = `${m.stored ?? 'blank'} -> ${m.expected}`;
    byDir[k] = byDir[k] || { rows: 0, amount: 0 };
    byDir[k].rows++;
    byDir[k].amount += Number(m.amount) || 0;
  }
  const closedRows = mismatches.filter(m => m.closed);

  console.log('='.repeat(60));
  console.log(`Student level audit  (${applyFixes ? 'FIX' : 'report only'})`);
  console.log('='.repeat(60));
  console.log(`Mismatched rows:     ${mismatches.length}  (EGP ${sum(mismatches).toFixed(2)})`);
  console.log(`Distinct students:   ${students.size}`);
  for (const [k, v] of Object.entries(byDir)) console.log(`  ${k.padEnd(14)} ${String(v.rows).padStart(6)} rows   EGP ${v.amount.toFixed(2)}`);
  console.log(`In closed periods:   ${closedRows.length}  (not changed: reopen the period first)`);
  if (applyFixes) console.log(`Fixed now:           ${fixed}`);

  if (mismatches.length > 0) {
    const out = path.resolve(`student_level_mismatches_${new Date().toISOString().slice(0, 10)}.csv`);
    const header = 'table,reference_number,date,amount,student_id,stored_level,correct_level,closed_period';
    const lines = mismatches.map(m => [m.table, m.ref, m.date, m.amount, m.student_id, m.stored, m.expected, m.closed ? 'yes' : 'no'].map(csvCell).join(','));
    fs.writeFileSync(out, [header, ...lines].join('\n'), 'utf8');
    console.log(`Details: ${out}`);
  }
}

if (process.argv[1] && process.argv[1].endsWith('fix_student_levels.mjs')) {
  main().catch(err => { console.error(err.message || err); process.exit(1); });
}
