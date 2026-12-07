// @vitest-environment node
// UG/PG must not depend on whether the transaction stores the ERP 9-digit ID ("018270055")
// while student_master has "18270055" (that student was labelled UG by the 9-digit fallback).
import fs from 'node:fs';
import path from 'node:path';
import { describe, test, expect, beforeEach } from 'vitest';
import { createClient } from '@libsql/client';
import { setDbClient } from '../api/_lib/db.js';
import { resolveStudentLevelsBatch, studentIdLookupVariants } from '../api/_lib/rbac.js';
import { auditStudentLevels } from '../scripts/fix_student_levels.mjs';

const schemaSql = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'turso', 'schema.sql'), 'utf8');

describe('student level vs ID format', () => {
  let db;
  beforeEach(async () => {
    db = createClient({ url: ':memory:' });
    setDbClient(db);
    await db.executeMultiple(schemaSql);
    await db.execute("INSERT INTO student_master (student_id, program) VALUES ('18270055', '(PG) Graduate / Master / Informatics')");
  });

  test('lookup variants cover padded and unpadded forms', () => {
    expect(studentIdLookupVariants('018270055')).toEqual(['018270055', '18270055', '018270055']);
    expect(studentIdLookupVariants('18270055')).toEqual(['18270055', '18270055', '018270055']);
    expect(studentIdLookupVariants('DIP-12')).toEqual(['DIP-12', 'DIP-12', 'DIP-12']);
  });

  test('resolver finds the student under the padded ID', async () => {
    const m = await resolveStudentLevelsBatch(db, ['018270055', '18270055', '231000123']);
    expect(m.get('018270055')).toBe('PG');
    expect(m.get('18270055')).toBe('PG');
    expect(m.get('231000123')).toBe('UG'); // not in master: 9-digit fallback still applies
  });

  test('audit reports stale rows and --fix corrects only open periods', async () => {
    await db.execute(`INSERT INTO transactions (reference_number, payment_date, item_price, check_column, student_id, student_level) VALUES
      ('A', '2026-12-02', 33000, 'a', '018270055', 'UG'),
      ('B', '2026-09-10', 1000, 'b', '018270055', 'UG'),
      ('C', '2026-12-02', 50, 'c', '231000123', 'UG')`);
    await db.execute("INSERT INTO closed_periods (period_month, is_closed) VALUES ('2026-09', 1)");

    const report = await auditStudentLevels(db);
    expect(report.mismatches.map(m => [m.ref, m.expected, m.closed])).toEqual([['A', 'PG', false], ['B', 'PG', true]]);
    expect(report.fixed).toBe(0);

    const res = await auditStudentLevels(db, { applyFixes: true });
    expect(res.fixed).toBe(1);
    const rows = (await db.execute('SELECT reference_number, student_level FROM transactions ORDER BY reference_number')).rows;
    expect(rows.map(r => r.student_level)).toEqual(['PG', 'UG', 'UG']);
    const audit = (await db.execute("SELECT action FROM audit_logs WHERE action = 'Student Level Recompute'")).rows;
    expect(audit.length).toBe(1);
  });
});
