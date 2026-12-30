// Tests for Option A speedup & Turso row-read quota rescue:
//   - transactions_live_stats & student_master_stats triggers (zero drift on INSERT/UPDATE/DELETE)
//   - O(1) RPC paths: get_operational_checklist, get_unresolved_tx_count, get_student_master_version,
//     get_app_bootstrap, and unfiltered api/query.js exact count + sum
//   - get_dashboard_summary merged kpis+levels and derived categories when group_col === 'mapping'
//   - fetchAll skips get_keyset_bounds when queryFn is provided and preserves order with worker pool
import { beforeAll, afterAll, describe, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@libsql/client';
import { setDbClient } from '../api/_lib/db.js';
import { createJwt, hashPassword } from '../api/_lib/auth.js';
import queryHandler from '../api/query.js';
import rpcHandler from '../api/rpc.js';
import { applyPerfIndexesAndCounters } from '../scripts/apply_perf_indexes.mjs';
import { fetchAll } from '../rules.js';
import { supabase } from '../supabase.js';

const rootDir = path.resolve(__dirname, '..');

function makeRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { res.headers[k.toLowerCase()] = v; },
    end(chunk) {
      res.body = chunk ? JSON.parse(String(chunk)) : null;
    }
  };
  return res;
}

async function callApi(handler, body, token) {
  const req = {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    body
  };
  const res = makeRes();
  await handler(req, res);
  return { status: res.statusCode, body: res.body };
}

describe('O(1) Live Stats Triggers, Fast RPCs, Bootstrap & Dashboard Merge', () => {
  let db;
  let adminToken;
  let viewerToken;

  beforeAll(async () => {
    db = createClient({ url: ':memory:' });
    setDbClient(db);
    await db.executeMultiple(fs.readFileSync(path.join(rootDir, 'turso/schema.sql'), 'utf8'));

    await db.batch([
      {
        sql: 'INSERT INTO app_users (id, email, password_hash) VALUES (?, ?, ?)',
        args: ['u-admin', 'ammahmoud@nu.edu.eg', hashPassword('Pass1234!')]
      },
      {
        sql: 'INSERT INTO app_users (id, email, password_hash) VALUES (?, ?, ?)',
        args: ['u-viewer', 'viewer@nu.edu.eg', hashPassword('Pass1234!')]
      },
      {
        sql: "INSERT INTO user_roles (email, role, payments_role, ar_role, is_active) VALUES ('viewer@nu.edu.eg', 'viewer', 'viewer', 'none', 1)",
        args: []
      },
      {
        sql: "INSERT INTO closed_periods (period_month, is_closed, closed_by) VALUES ('2026-01', 1, 'ammahmoud@nu.edu.eg')",
        args: []
      },
      {
        sql: "INSERT INTO item_mappings (item_name, adjusted_item_name, mapping, second_mapping) VALUES ('Spring Tuition', 'Spring Tuition', 'Tuition', 'Reg'), ('AI Workshop', 'AI Workshop', 'Workshop', NULL)",
        args: []
      },
      {
        sql: "INSERT INTO student_master (student_id, full_name, program, level, updated_at) VALUES ('231000001', 'Ali One', 'Engineering', 'UG', '2026-10-01T00:00:00Z'), ('231000002', 'Sara Two', 'MBA', 'PG', '2026-10-02T00:00:00Z')",
        args: []
      }
    ], 'write');

    // Re-seed stats after initial inserts (schema triggers already ran too)
    const verify = await applyPerfIndexesAndCounters(db);
    expect(verify.diffs).toEqual([]);

    adminToken = createJwt({ sub: 'u-admin', email: 'ammahmoud@nu.edu.eg', tv: 0 });
    viewerToken = createJwt({ sub: 'u-viewer', email: 'viewer@nu.edu.eg', tv: 0 });
  });

  afterAll(() => {
    setDbClient(null);
    db?.close();
  });

  async function assertStatsExact() {
    const [statsRes, actualRes, smStatsRes, smActualRes] = await db.batch([
      { sql: 'SELECT * FROM transactions_live_stats WHERE id = 1', args: [] },
      {
        sql: `SELECT
                COUNT(*) AS total_count,
                COALESCE(SUM(CAST(ROUND(COALESCE(item_price, 0) * 1000000) AS INTEGER)), 0) AS total_price_micros,
                SUM(CASE WHEN COALESCE(id_status, '') NOT IN ('Valid', 'Exempt') AND NOT (
                  LOWER(COALESCE(mapping,'')) IN ('dip','diploma','workshop','workshops')
                  OR LOWER(COALESCE(second_mapping,'')) IN ('dip','diploma','workshop','workshops')
                  OR LOWER(COALESCE(mapping,'')) LIKE '%workshop%'
                ) THEN 1 ELSE 0 END) AS unresolved_count,
                SUM(CASE WHEN mapping IS NULL OR TRIM(mapping) = '' THEN 1 ELSE 0 END) AS unmapped_count,
                SUM(CASE WHEN COALESCE(is_settled, 0) = 0 THEN 1 ELSE 0 END) AS unsettled_count
              FROM transactions`,
        args: []
      },
      { sql: 'SELECT row_count FROM student_master_stats WHERE id = 1', args: [] },
      { sql: 'SELECT COUNT(*) AS row_count FROM student_master', args: [] }
    ], 'read');
    const s = statsRes.rows[0];
    const a = actualRes.rows[0];
    expect(Number(s.total_count)).toBe(Number(a.total_count));
    expect(Number(s.total_price_micros)).toBe(Number(a.total_price_micros));
    expect(Number(s.unresolved_count)).toBe(Number(a.unresolved_count));
    expect(Number(s.unmapped_count)).toBe(Number(a.unmapped_count));
    expect(Number(s.unsettled_count)).toBe(Number(a.unsettled_count));
    expect(Number(smStatsRes.rows[0].row_count)).toBe(Number(smActualRes.rows[0].row_count));
  }

  test('transactions_live_stats & student_master_stats stay exact across INSERT, UPDATE (fractional price, exempt, settled, ERP), and DELETE', async () => {
    await db.execute(`INSERT INTO transactions (reference_number, payment_date, student_id, item_name, item_price, mapping, second_mapping, bank, check_column, id_status, is_settled, erp_batch_number, student_level) VALUES
      ('T1', '2026-12-01', '231000001', 'Spring Tuition', 100.005, 'Tuition', 'Reg', 'NUADCB136', 'c1', 'Valid', 1, 'ERP-1', 'UG'),
      ('T2', '2026-12-02', 'BadID', 'Spring Tuition', 250.25, 'Tuition', NULL, 'NUADIB64', 'c2', 'Error: bad', 0, NULL, NULL),
      ('T3', '2026-12-03', 'NoID', 'AI Workshop', 500.00, 'PG Workshop', NULL, 'NUADCB136', 'c3', 'Missing ID', 0, NULL, 'PG'),
      ('T4', '2026-12-04', '231000002', 'Mystery Fee', 75.50, NULL, NULL, 'NUADIB64', 'c4', 'Valid', 0, NULL, 'PG')`);
    await assertStatsExact();

    // Verify exempt workshop row T3 is NOT counted as unresolved and IS counted as erp_ready
    const check1 = await callApi(rpcHandler, { fn: 'get_operational_checklist', args: {} }, viewerToken);
    expect(check1.status).toBe(200);
    expect(check1.body.data).toMatchObject({
      unresolved_fawry_count: 1,
      unresolved_fawry_egp: 250.25,
      unmapped_fawry_count: 1,
      unmapped_distinct_items: 1,
      unsettled_fawry_count: 3,
      unsettled_fawry_egp: 825.75,
      erp_ready_fawry_count: 2
    });

    // Update T2 to Valid + settled + ERP posted, update T4 mapping to non-empty, change T1 price
    await db.execute("UPDATE transactions SET id_status = 'Valid', is_settled = 1, erp_batch_number = 'ERP-2' WHERE reference_number = 'T2'");
    await db.execute("UPDATE transactions SET mapping = 'Other Fees' WHERE reference_number = 'T4'");
    await db.execute("UPDATE transactions SET item_price = 125.125 WHERE reference_number = 'T1'");
    await assertStatsExact();

    const check2 = await callApi(rpcHandler, { fn: 'get_operational_checklist', args: {} }, viewerToken);
    expect(check2.body.data).toMatchObject({
      unresolved_fawry_count: 0,
      unmapped_fawry_count: 0,
      unmapped_distinct_items: 0,
      unsettled_fawry_count: 2,
      erp_ready_fawry_count: 2
    });

    // Unfiltered api/query.js exact count + sum fast path
    const qRes = await callApi(queryHandler, {
      table: 'transactions',
      operation: 'select',
      columns: 'id, reference_number',
      filters: [],
      orders: [{ column: 'id', ascending: true }],
      count: 'exact',
      sum: ['item_price'],
      limit: 10
    }, viewerToken);
    expect(qRes.status).toBe(200);
    expect(qRes.body.count).toBe(4);
    expect(qRes.body.sums.item_price).toBeCloseTo(125.125 + 250.25 + 500 + 75.5, 4);

    // get_unresolved_tx_count fast path
    const unres = await callApi(rpcHandler, { fn: 'get_unresolved_tx_count', args: {} }, viewerToken);
    expect(unres.status).toBe(200);
    expect(unres.body.data).toBe(0);

    // DELETE T4 updates counters cleanly
    await db.execute("DELETE FROM transactions WHERE reference_number = 'T4'");
    await assertStatsExact();

    // student_master_stats tracks INSERT & DELETE
    await db.execute("INSERT INTO student_master (student_id, full_name, program, level, updated_at) VALUES ('231000003', 'New Student', 'CS', 'UG', '2026-12-10T00:00:00Z')");
    let ver = await callApi(rpcHandler, { fn: 'get_student_master_version', args: {} }, viewerToken);
    expect(ver.status).toBe(200);
    expect(ver.body.data.row_count).toBe(3);
    expect(ver.body.data.max_student_id).toBe('231000003');
    expect(ver.body.data.max_updated_at).toBe('2026-12-10T00:00:00Z');

    await db.execute("DELETE FROM student_master WHERE student_id = '231000003'");
    ver = await callApi(rpcHandler, { fn: 'get_student_master_version', args: {} }, viewerToken);
    expect(ver.body.data.row_count).toBe(2);
    await assertStatsExact();
  });

  test('get_dashboard_summary merges kpis+levels and derives categories when group_col is mapping', async () => {
    const byDate = await callApi(rpcHandler, {
      fn: 'get_dashboard_summary',
      args: { start_date: '2026-12-01', end_date: '2026-12-31', group_col: 'date', banks: ['NUADCB136', 'NUADIB64'] }
    }, viewerToken);
    expect(byDate.status).toBe(200);
    expect(byDate.body.data.kpis.total_count).toBe(3);
    expect(byDate.body.data.levels.ug_count).toBe(1);
    expect(byDate.body.data.levels.pg_count).toBe(1);
    expect(byDate.body.data.levels.unknown_count).toBe(1);
    expect(byDate.body.data.categories.length).toBeGreaterThanOrEqual(2);

    const byMap = await callApi(rpcHandler, {
      fn: 'get_dashboard_summary',
      args: { start_date: '2026-12-01', end_date: '2026-12-31', group_col: 'mapping', banks: ['NUADCB136', 'NUADIB64'] }
    }, viewerToken);
    expect(byMap.status).toBe(200);
    expect(byMap.body.data.categories).toEqual([
      { group_key: 'PG Workshop', total_amount: 500 },
      { group_key: 'Tuition', total_amount: 375.38 }
    ]);
  });

  test('get_app_bootstrap requires auth and returns closed periods, unique filters, badge, archive count, and templates', async () => {
    const unauth = await callApi(rpcHandler, { fn: 'get_app_bootstrap', args: {} }, null);
    expect(unauth.status).toBe(401);

    const res = await callApi(rpcHandler, { fn: 'get_app_bootstrap', args: {} }, adminToken);
    expect(res.status).toBe(200);
    expect(res.body.data.closed_periods).toHaveLength(1);
    expect(res.body.data.closed_periods[0].period_month).toBe('2026-01');
    expect(res.body.data.closed_periods[0].is_closed).toBe(true);
    expect(res.body.data.unique_filters.mapping).toEqual(['Tuition', 'Workshop']);
    expect(res.body.data.unique_filters.item_name).toEqual(['AI Workshop', 'Spring Tuition']);
    expect(res.body.data.unresolved_tx_count).toBe(0);
    expect(res.body.data.archive_count).toBe(0);
    expect(res.body.data.export_templates).toBeTruthy();
  });
});

describe('fetchAll filtered keyset skip & sliding worker pool', () => {
  test('skips get_keyset_bounds when queryFn is provided (avoids full-table scan on filtered exports)', async () => {
    const rpcSpy = vi.spyOn(supabase, 'rpc');
    const origFrom = supabase.from;
    const all = Array.from({ length: 250 }, (_, i) => ({ id: i + 1, bank: 'NUADCB136' }));

    supabase.from = () => {
      let lo = -Infinity;
      let rangeStart = 0;
      let rangeEnd = 1000;
      const b = {
        select: () => b,
        eq: () => b,
        gt: (_c, v) => { lo = v; return b; },
        gte: (_c, v) => { lo = v - 1; return b; },
        lte: () => b,
        order: () => b,
        range: (s, e) => {
          rangeStart = s;
          rangeEnd = e;
          const filtered = all.filter(r => r.id > lo);
          return Promise.resolve({ data: filtered.slice(rangeStart, rangeEnd + 1), error: null });
        }
      };
      return b;
    };

    try {
      const rows = await fetchAll('transactions', 'id,bank', q => q.eq('bank', 'NUADCB136'), 'id', { pageSize: 100 });
      expect(rows).toHaveLength(250);
      expect(rpcSpy).not.toHaveBeenCalledWith('get_keyset_bounds', expect.anything());
    } finally {
      supabase.from = origFrom;
      rpcSpy.mockRestore();
    }
  });

  test('sliding worker pool fetches unfiltered buckets out of order and returns exact ordered rows with zero duplicates', async () => {
    const origRpc = supabase.rpc;
    const origFrom = supabase.from;
    const rows = Array.from({ length: 350 }, (_, i) => ({ id: i + 1 }));

    supabase.rpc = async (fn) => {
      if (fn === 'get_keyset_bounds') {
        return {
          data: [
            { chunk_idx: 0, min_val: '101', max_val: '200' },
            { chunk_idx: 1, min_val: '201', max_val: '300' },
            { chunk_idx: 2, min_val: '301', max_val: '350' }
          ],
          error: null
        };
      }
      return { data: null, error: null };
    };
    supabase.from = () => {
      let lo = 0;
      let hi = Infinity;
      const b = {
        select: () => b,
        gt: (_c, v) => { lo = Number(v); return b; },
        gte: (_c, v) => { lo = Number(v) - 1; return b; },
        lte: (_c, v) => { hi = Number(v); return b; },
        order: () => b,
        range: async (s, e) => {
          // Make earlier bucket slower to prove slot ordering stays exact
          if (lo === 100) await new Promise(r => setTimeout(r, 25));
          return { data: rows.filter(r => r.id > lo && r.id <= hi).slice(s, e + 1), error: null };
        }
      };
      return b;
    };

    try {
      const out = await fetchAll('transactions', 'id', null, 'id', { pageSize: 100 });
      expect(out.map(r => r.id)).toEqual(rows.map(r => r.id));
    } finally {
      supabase.rpc = origRpc;
      supabase.from = origFrom;
    }
  });
});
