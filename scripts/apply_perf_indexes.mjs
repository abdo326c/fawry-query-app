/**
 * Idempotently creates performance covering/partial indexes and O(1) trigger-maintained
 * live counter tables (`transactions_live_stats`, `student_master_stats`), seeds them
 * atomically from current live data, and verifies zero drift against direct SQL totals.
 *
 * Safe to re-run at any time. Does NOT modify any business table rows.
 * Usage: node --env-file=.env scripts/apply_perf_indexes.mjs
 */
import { createClient } from '@libsql/client';
import { withDbWriteRetry } from '../api/_lib/db.js';
import { EXEMPT_MAPPING_SQL } from '../api/rpc.js';

function exemptSql(prefix = '') {
  const tokens = ['dip', 'diploma', 'workshop', 'workshops'];
  const colExpr = (col) => {
    const ref = prefix ? `${prefix}.${col}` : col;
    const v = `LOWER(COALESCE(${ref}, ''))`;
    return tokens.map(t =>
      `${v} = '${t}' OR ${v} GLOB '${t}[^a-z0-9_]*' OR ${v} GLOB '*[^a-z0-9_]${t}' OR ${v} GLOB '*[^a-z0-9_]${t}[^a-z0-9_]*'`
    ).join(' OR ');
  };
  return `(${colExpr('mapping')} OR ${colExpr('second_mapping')})`;
}

const TX_EXEMPT = exemptSql('');
const NEW_EXEMPT = exemptSql('NEW');
const OLD_EXEMPT = exemptSql('OLD');

export const PERF_DDL_STATEMENTS = [
  `CREATE INDEX IF NOT EXISTS idx_transactions_unmapped_item
     ON transactions(item_name)
     WHERE mapping IS NULL OR TRIM(mapping) = ''`,
  `CREATE INDEX IF NOT EXISTS idx_transactions_dashboard_cover_v2
     ON transactions(payment_date, bank, item_price, mapping, second_mapping, id_status, is_settled, erp_batch_number, student_level)`,
  `CREATE TABLE IF NOT EXISTS transactions_live_stats (
     id                      INTEGER PRIMARY KEY CHECK (id = 1),
     total_count             INTEGER NOT NULL DEFAULT 0,
     total_price_micros      INTEGER NOT NULL DEFAULT 0,
     unresolved_count        INTEGER NOT NULL DEFAULT 0,
     unresolved_price_micros INTEGER NOT NULL DEFAULT 0,
     unmapped_count          INTEGER NOT NULL DEFAULT 0,
     unsettled_count         INTEGER NOT NULL DEFAULT 0,
     unsettled_price_micros  INTEGER NOT NULL DEFAULT 0,
     erp_ready_count         INTEGER NOT NULL DEFAULT 0
   )`,
  `INSERT OR IGNORE INTO transactions_live_stats (id) VALUES (1)`,
  `CREATE TABLE IF NOT EXISTS student_master_stats (
     id        INTEGER PRIMARY KEY CHECK (id = 1),
     row_count INTEGER NOT NULL DEFAULT 0
   )`,
  `INSERT OR IGNORE INTO student_master_stats (id, row_count) VALUES (1, 0)`,
  'DROP TRIGGER IF EXISTS trg_tx_live_stats_ins',
  'DROP TRIGGER IF EXISTS trg_tx_live_stats_del',
  'DROP TRIGGER IF EXISTS trg_tx_live_stats_upd',
  `CREATE TRIGGER IF NOT EXISTS trg_tx_live_stats_ins
   AFTER INSERT ON transactions
   BEGIN
     UPDATE transactions_live_stats SET
       total_count = total_count + 1,
       total_price_micros = total_price_micros + CAST(ROUND(COALESCE(NEW.item_price, 0) * 1000000) AS INTEGER),
       unresolved_count = unresolved_count + CASE WHEN COALESCE(NEW.id_status, '') NOT IN ('Valid', 'Exempt') AND NOT ${NEW_EXEMPT} THEN 1 ELSE 0 END,
       unresolved_price_micros = unresolved_price_micros + CASE WHEN COALESCE(NEW.id_status, '') NOT IN ('Valid', 'Exempt') AND NOT ${NEW_EXEMPT} THEN CAST(ROUND(COALESCE(NEW.item_price, 0) * 1000000) AS INTEGER) ELSE 0 END,
       unmapped_count = unmapped_count + CASE WHEN NEW.mapping IS NULL OR TRIM(NEW.mapping) = '' THEN 1 ELSE 0 END,
       unsettled_count = unsettled_count + CASE WHEN COALESCE(NEW.is_settled, 0) = 0 THEN 1 ELSE 0 END,
       unsettled_price_micros = unsettled_price_micros + CASE WHEN COALESCE(NEW.is_settled, 0) = 0 THEN CAST(ROUND(COALESCE(NEW.item_price, 0) * 1000000) AS INTEGER) ELSE 0 END,
       erp_ready_count = erp_ready_count + CASE WHEN (COALESCE(NEW.id_status, '') IN ('Valid', 'Exempt') OR ${NEW_EXEMPT}) AND (NEW.erp_batch_number IS NULL OR TRIM(NEW.erp_batch_number) = '') THEN 1 ELSE 0 END
     WHERE id = 1;
   END`,
  `CREATE TRIGGER IF NOT EXISTS trg_tx_live_stats_del
   AFTER DELETE ON transactions
   BEGIN
     UPDATE transactions_live_stats SET
       total_count = MAX(0, total_count - 1),
       total_price_micros = total_price_micros - CAST(ROUND(COALESCE(OLD.item_price, 0) * 1000000) AS INTEGER),
       unresolved_count = MAX(0, unresolved_count - CASE WHEN COALESCE(OLD.id_status, '') NOT IN ('Valid', 'Exempt') AND NOT ${OLD_EXEMPT} THEN 1 ELSE 0 END),
       unresolved_price_micros = unresolved_price_micros - CASE WHEN COALESCE(OLD.id_status, '') NOT IN ('Valid', 'Exempt') AND NOT ${OLD_EXEMPT} THEN CAST(ROUND(COALESCE(OLD.item_price, 0) * 1000000) AS INTEGER) ELSE 0 END,
       unmapped_count = MAX(0, unmapped_count - CASE WHEN OLD.mapping IS NULL OR TRIM(OLD.mapping) = '' THEN 1 ELSE 0 END),
       unsettled_count = MAX(0, unsettled_count - CASE WHEN COALESCE(OLD.is_settled, 0) = 0 THEN 1 ELSE 0 END),
       unsettled_price_micros = unsettled_price_micros - CASE WHEN COALESCE(OLD.is_settled, 0) = 0 THEN CAST(ROUND(COALESCE(OLD.item_price, 0) * 1000000) AS INTEGER) ELSE 0 END,
       erp_ready_count = MAX(0, erp_ready_count - CASE WHEN (COALESCE(OLD.id_status, '') IN ('Valid', 'Exempt') OR ${OLD_EXEMPT}) AND (OLD.erp_batch_number IS NULL OR TRIM(OLD.erp_batch_number) = '') THEN 1 ELSE 0 END)
     WHERE id = 1;
   END`,
  `CREATE TRIGGER IF NOT EXISTS trg_tx_live_stats_upd
   AFTER UPDATE OF item_price, id_status, mapping, second_mapping, is_settled, erp_batch_number ON transactions
   BEGIN
     UPDATE transactions_live_stats SET
       total_price_micros = total_price_micros
         - CAST(ROUND(COALESCE(OLD.item_price, 0) * 1000000) AS INTEGER)
         + CAST(ROUND(COALESCE(NEW.item_price, 0) * 1000000) AS INTEGER),
       unresolved_count = MAX(0, unresolved_count
         - CASE WHEN COALESCE(OLD.id_status, '') NOT IN ('Valid', 'Exempt') AND NOT ${OLD_EXEMPT} THEN 1 ELSE 0 END
         + CASE WHEN COALESCE(NEW.id_status, '') NOT IN ('Valid', 'Exempt') AND NOT ${NEW_EXEMPT} THEN 1 ELSE 0 END),
       unresolved_price_micros = unresolved_price_micros
         - CASE WHEN COALESCE(OLD.id_status, '') NOT IN ('Valid', 'Exempt') AND NOT ${OLD_EXEMPT} THEN CAST(ROUND(COALESCE(OLD.item_price, 0) * 1000000) AS INTEGER) ELSE 0 END
         + CASE WHEN COALESCE(NEW.id_status, '') NOT IN ('Valid', 'Exempt') AND NOT ${NEW_EXEMPT} THEN CAST(ROUND(COALESCE(NEW.item_price, 0) * 1000000) AS INTEGER) ELSE 0 END,
       unmapped_count = MAX(0, unmapped_count
         - CASE WHEN OLD.mapping IS NULL OR TRIM(OLD.mapping) = '' THEN 1 ELSE 0 END
         + CASE WHEN NEW.mapping IS NULL OR TRIM(NEW.mapping) = '' THEN 1 ELSE 0 END),
       unsettled_count = MAX(0, unsettled_count
         - CASE WHEN COALESCE(OLD.is_settled, 0) = 0 THEN 1 ELSE 0 END
         + CASE WHEN COALESCE(NEW.is_settled, 0) = 0 THEN 1 ELSE 0 END),
       unsettled_price_micros = unsettled_price_micros
         - CASE WHEN COALESCE(OLD.is_settled, 0) = 0 THEN CAST(ROUND(COALESCE(OLD.item_price, 0) * 1000000) AS INTEGER) ELSE 0 END
         + CASE WHEN COALESCE(NEW.is_settled, 0) = 0 THEN CAST(ROUND(COALESCE(NEW.item_price, 0) * 1000000) AS INTEGER) ELSE 0 END,
       erp_ready_count = MAX(0, erp_ready_count
         - CASE WHEN (COALESCE(OLD.id_status, '') IN ('Valid', 'Exempt') OR ${OLD_EXEMPT}) AND (OLD.erp_batch_number IS NULL OR TRIM(OLD.erp_batch_number) = '') THEN 1 ELSE 0 END
         + CASE WHEN (COALESCE(NEW.id_status, '') IN ('Valid', 'Exempt') OR ${NEW_EXEMPT}) AND (NEW.erp_batch_number IS NULL OR TRIM(NEW.erp_batch_number) = '') THEN 1 ELSE 0 END)
     WHERE id = 1;
   END`,
  'DROP TRIGGER IF EXISTS trg_student_master_stats_ins',
  'DROP TRIGGER IF EXISTS trg_student_master_stats_del',
  `CREATE TRIGGER IF NOT EXISTS trg_student_master_stats_ins
   AFTER INSERT ON student_master
   BEGIN
     UPDATE student_master_stats SET row_count = row_count + 1 WHERE id = 1;
   END`,
  `CREATE TRIGGER IF NOT EXISTS trg_student_master_stats_del
   AFTER DELETE ON student_master
   BEGIN
     UPDATE student_master_stats SET row_count = MAX(0, row_count - 1) WHERE id = 1;
   END`
];

export async function applyPerfIndexesAndCounters(db) {
  for (const sql of PERF_DDL_STATEMENTS) {
    await withDbWriteRetry(() => db.execute(sql));
  }

  // Atomically seed both stats tables from live data in a single write batch
  await withDbWriteRetry(() => db.batch([
    {
      sql: `UPDATE transactions_live_stats SET
              total_count = COALESCE((SELECT COUNT(*) FROM transactions), 0),
              total_price_micros = COALESCE((SELECT SUM(CAST(ROUND(COALESCE(item_price, 0) * 1000000) AS INTEGER)) FROM transactions), 0),
              unresolved_count = COALESCE((SELECT COUNT(*) FROM transactions WHERE COALESCE(id_status, '') NOT IN ('Valid', 'Exempt') AND NOT ${TX_EXEMPT}), 0),
              unresolved_price_micros = COALESCE((SELECT SUM(CAST(ROUND(COALESCE(item_price, 0) * 1000000) AS INTEGER)) FROM transactions WHERE COALESCE(id_status, '') NOT IN ('Valid', 'Exempt') AND NOT ${TX_EXEMPT}), 0),
              unmapped_count = COALESCE((SELECT COUNT(*) FROM transactions WHERE mapping IS NULL OR TRIM(mapping) = ''), 0),
              unsettled_count = COALESCE((SELECT COUNT(*) FROM transactions WHERE COALESCE(is_settled, 0) = 0), 0),
              unsettled_price_micros = COALESCE((SELECT SUM(CAST(ROUND(COALESCE(item_price, 0) * 1000000) AS INTEGER)) FROM transactions WHERE COALESCE(is_settled, 0) = 0), 0),
              erp_ready_count = COALESCE((SELECT COUNT(*) FROM transactions WHERE (COALESCE(id_status, '') IN ('Valid', 'Exempt') OR ${TX_EXEMPT}) AND (erp_batch_number IS NULL OR TRIM(erp_batch_number) = '')), 0)
            WHERE id = 1`,
      args: []
    },
    {
      sql: `UPDATE student_master_stats SET
              row_count = COALESCE((SELECT COUNT(*) FROM student_master), 0)
            WHERE id = 1`,
      args: []
    }
  ], 'write'));

  // Verify exact agreement against direct SQL aggregates
  const [txStatsRes, txCheckRes, smStatsRes, smCheckRes] = await db.batch([
    { sql: 'SELECT * FROM transactions_live_stats WHERE id = 1', args: [] },
    {
      sql: `SELECT
              COUNT(*) AS total_count,
              COALESCE(SUM(CAST(ROUND(COALESCE(item_price, 0) * 1000000) AS INTEGER)), 0) AS total_price_micros,
              SUM(CASE WHEN COALESCE(id_status, '') NOT IN ('Valid', 'Exempt') AND NOT (${EXEMPT_MAPPING_SQL}) THEN 1 ELSE 0 END) AS unresolved_count,
              COALESCE(SUM(CASE WHEN COALESCE(id_status, '') NOT IN ('Valid', 'Exempt') AND NOT (${EXEMPT_MAPPING_SQL}) THEN CAST(ROUND(COALESCE(item_price, 0) * 1000000) AS INTEGER) ELSE 0 END), 0) AS unresolved_price_micros,
              SUM(CASE WHEN mapping IS NULL OR TRIM(mapping) = '' THEN 1 ELSE 0 END) AS unmapped_count,
              SUM(CASE WHEN COALESCE(is_settled, 0) = 0 THEN 1 ELSE 0 END) AS unsettled_count,
              COALESCE(SUM(CASE WHEN COALESCE(is_settled, 0) = 0 THEN CAST(ROUND(COALESCE(item_price, 0) * 1000000) AS INTEGER) ELSE 0 END), 0) AS unsettled_price_micros,
              SUM(CASE WHEN (COALESCE(id_status, '') IN ('Valid', 'Exempt') OR (${EXEMPT_MAPPING_SQL})) AND (erp_batch_number IS NULL OR TRIM(erp_batch_number) = '') THEN 1 ELSE 0 END) AS erp_ready_count
            FROM transactions`,
      args: []
    },
    { sql: 'SELECT row_count FROM student_master_stats WHERE id = 1', args: [] },
    { sql: 'SELECT COUNT(*) AS row_count FROM student_master', args: [] }
  ], 'read');

  const seeded = txStatsRes.rows[0] || {};
  const actual = txCheckRes.rows[0] || {};
  const keys = [
    'total_count', 'total_price_micros', 'unresolved_count', 'unresolved_price_micros',
    'unmapped_count', 'unsettled_count', 'unsettled_price_micros', 'erp_ready_count'
  ];
  const diffs = [];
  for (const k of keys) {
    if (Number(seeded[k] || 0) !== Number(actual[k] || 0)) {
      diffs.push(`${k}: seeded=${seeded[k]} actual=${actual[k]}`);
    }
  }
  const smSeeded = Number(smStatsRes.rows[0]?.row_count || 0);
  const smActual = Number(smCheckRes.rows[0]?.row_count || 0);
  if (smSeeded !== smActual) diffs.push(`student_master.row_count: seeded=${smSeeded} actual=${smActual}`);

  return { seeded, actual, smSeeded, smActual, diffs };
}

async function main() {
  const url = process.env.TURSO_DATABASE_URL || '';
  if (!url) throw new Error('TURSO_DATABASE_URL is not set.');
  const db = createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN || undefined });
  const { seeded, smSeeded, diffs } = await applyPerfIndexesAndCounters(db);
  console.log('Seeded transactions_live_stats:', {
    total_count: Number(seeded.total_count || 0),
    total_egp: (Number(seeded.total_price_micros || 0) / 1e6).toFixed(2),
    unresolved_count: Number(seeded.unresolved_count || 0),
    unresolved_egp: (Number(seeded.unresolved_price_micros || 0) / 1e6).toFixed(2),
    unmapped_count: Number(seeded.unmapped_count || 0),
    unsettled_count: Number(seeded.unsettled_count || 0),
    unsettled_egp: (Number(seeded.unsettled_price_micros || 0) / 1e6).toFixed(2),
    erp_ready_count: Number(seeded.erp_ready_count || 0)
  });
  console.log('Seeded student_master_stats.row_count:', smSeeded);
  if (diffs.length > 0) {
    console.error('DRIFT DETECTED:', diffs);
    process.exit(1);
  }
  console.log('VERIFIED: 0 drift between live counters and direct SQL aggregates.');
  process.exit(0);
}

if (process.argv[1] && process.argv[1].endsWith('apply_perf_indexes.mjs')) {
  main().catch(err => { console.error(err); process.exit(1); });
}
