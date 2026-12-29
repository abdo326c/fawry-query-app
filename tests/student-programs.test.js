// @vitest-environment node
// Old program and college names become the clean ones, and the level follows the program.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClient } from '@libsql/client';
import { CATALOG, cleanCollege, cleanStudentRow, collegeCode, programCollege, recognizeProgram, studentLevel } from '../program-catalog.js';
import { applyProgramCleanup, previewProgramCleanup, undoProgramCleanup } from '../api/_lib/student-programs.js';
import { setDbClient } from '../api/_lib/db.js';
import { createJwt } from '../api/_lib/auth.js';
import queryHandler from '../api/query.js';
import rpcHandler from '../api/rpc.js';

const CASES = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'program-catalog-cases.json'), 'utf8'));
const sorted = v => (Array.isArray(v) ? v.map(sorted)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted(v[k])])) : v);

describe('program catalog', () => {
  it('is the same list as Finance A/R (backend/program_catalog.json)', () => {
    const sha = crypto.createHash('sha256').update(JSON.stringify(sorted(CATALOG))).digest('hex');
    expect(sha).toBe('d43d360b30c857e70c5c01c2612541c4daadb8c262df56d6c76082d4ffaa8819');
  });

  it('recognises every name recorded before the cleanup', () => {
    for (const [raw, program, level] of CASES) expect({ raw, ...recognizeProgram(raw) }).toMatchObject({ raw, program, level, known: true });
  });

  it('is stable: a clean name stays as it is', () => {
    for (const p of CATALOG.programs) expect(recognizeProgram(p.name)).toMatchObject({ program: p.name, level: p.level, known: true });
  });

  it('recognises later curriculum versions and names cut short', () => {
    expect(recognizeProgram('Undergraduate / Bachelor of Science / Computer_Science-27').program).toBe('Computer Science');
    expect(recognizeProgram('Undergraduate / Bachelor of Science / Artificial Intelligence-2030').program).toBe('Artificial Intelligence');
    expect(recognizeProgram('Graduate / DIPLOMA / Big Data and Data Science Professional Diploma').program).toBe('Professional Diploma in Big Data & Data Science');
    expect(recognizeProgram('Undergraduate / Bachelor of Science / ECE-Electronics&CommunicationEngineering26').program).toBe('Electronics & Communication Engineering');
  });

  it('keeps an unknown name, without its level tag', () => {
    expect(recognizeProgram('(UG) Undergraduate / Bachelor of Science / Robotics-26'))
      .toMatchObject({ program: 'Undergraduate / Bachelor of Science / Robotics-26', level: 'UG', known: false });
    // Master or PhD? The name alone does not say.
    expect(recognizeProgram('(PG) Informatics')).toMatchObject({ program: 'Informatics', level: 'PG', known: false });
    expect(recognizeProgram('(PG)')).toMatchObject({ program: null, level: null });
    expect(recognizeProgram(null).program).toBeNull();
  });

  it('fills the level from the program, else keeps the chosen one', () => {
    expect(cleanStudentRow({ program: 'Executive MBA', level: 'UG' }).level).toBe('PG');
    expect(cleanStudentRow({ program: 'Robotics', level: 'UG' })).toEqual({ program: 'Robotics', level: 'UG' });
    expect(cleanStudentRow({ mobile: '010' })).toEqual({ mobile: '010' });
    expect(studentLevel({ student_id: '9123456' })).toBe('PG');
    expect(studentLevel({ student_id: '261099901', level: 'PG' })).toBe('PG');
  });

  it('names colleges and keeps the tuition code of the old name', () => {
    expect(cleanCollege('Information Technology and Computer Scie')).toBe('Information Technology and Computer Science');
    expect(cleanCollege('Computer_Science-25')).toBe('Information Technology and Computer Science');
    expect(cleanCollege('ENG')).toBe('Engineering and Applied Sciences');
    expect(cleanCollege('School of Law')).toBe('School of Law');
    for (const [alias, code] of Object.entries(CATALOG.collegeAliases)) expect(collegeCode(cleanCollege(alias))).toBe(code);
    expect(programCollege('(PG) PHD / PhD / Ph.D:Informatics')).toBe('Information Technology and Computer Science');
  });
});

describe('student programs in the database', () => {
  let db;
  const admin = { email: 'admin@nu.edu.eg', role: 'admin' };
  const row = async id => (await db.execute({ sql: 'SELECT program, level, college, mobile FROM student_master WHERE student_id = ?', args: [id] })).rows[0];
  const txLevel = async ref => (await db.execute({ sql: 'SELECT student_level FROM transactions WHERE reference_number = ?', args: [ref] })).rows[0].student_level;
  const call = async (handler, body, role = 'admin') => {
    let out = '';
    const res = { statusCode: 200, setHeader() {}, end(c) { out = c || ''; } };
    const token = createJwt({ sub: role, email: `${role}@nu.edu.eg` });
    await handler({ method: 'POST', headers: { authorization: `Bearer ${token}` }, body }, res);
    return { status: res.statusCode, body: JSON.parse(out || '{}') };
  };

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'student-programs-test-secret-0123456789';
    db = createClient({ url: ':memory:' });
    setDbClient(db);
    const schema = fs.readFileSync(path.join(import.meta.dirname, '..', 'turso', 'schema.sql'), 'utf8');
    await db.executeMultiple(schema);
    // A database from before the level column.
    await db.execute('ALTER TABLE student_master DROP COLUMN level');
    for (const role of ['admin', 'operator']) {
      await db.execute({ sql: "INSERT INTO app_users (id, email, password_hash) VALUES (?, ?, 'x')", args: [role, `${role}@nu.edu.eg`] });
      await db.execute({ sql: 'INSERT INTO user_roles (email, role, is_active) VALUES (?, ?, 1)', args: [`${role}@nu.edu.eg`, role] });
    }
    const students = [
      ['241000001', '(UG) Undergraduate / Bachelor of Science / Computer_Science-25', 'Computer_Science-25'],
      ['241000002', '(UG) Undergraduate / Bachelor of Science / Computer Science', 'Information Technology and Computer Scie'],
      ['202099901', '(UG) Undergraduate / Bachelor of Arts / Exec Master of Business Administration', 'Business Administration'],
      ['241000004', '(UG) Undergraduate / Bachelor of Science / Robotics-26', 'Engineering and Applied Sciences'],
      ['241000005', null, null]
    ];
    for (const [id, program, college] of students) {
      await db.execute({ sql: "INSERT INTO student_master (student_id, full_name, program, college) VALUES (?, 'Test', ?, ?)", args: [id, program, college] });
    }
    await db.execute("INSERT INTO closed_periods (period_month, is_closed) VALUES ('2026-01', 1)");
    await db.execute("INSERT INTO period_lock_bypass (id) SELECT 1 WHERE 0").catch(() => {});
    await db.execute("INSERT INTO transactions (reference_number, item_name, item_price, payment_date, student_id, student_level) VALUES ('OPEN1', 'Tuition', 10, '2026-03-05', '202099901', 'UG')");
  });
  afterAll(() => setDbClient(null));

  it('previews, applies and undoes the cleanup', async () => {
    const plan = await previewProgramCleanup(db);
    expect(plan).toMatchObject({ total_students: 5, students_to_change: 4, programs_after: 3, last_run: null });
    expect(plan.level_changes).toEqual([{ student_id: '202099901', program: 'Executive MBA', from: 'UG', to: 'PG' }]);
    expect(plan.unknown_programs).toEqual(['Undergraduate / Bachelor of Science / Robotics-26']);
    expect((await row('241000001')).program).toContain('Computer_Science-25'); // nothing changed yet

    expect(await applyProgramCleanup(db, admin)).toMatchObject({ changed: 4, level_changes: 1 });
    expect(await row('241000001')).toMatchObject({ program: 'Computer Science', level: 'UG', college: 'Information Technology and Computer Science' });
    expect(await row('202099901')).toMatchObject({ program: 'Executive MBA', level: 'PG' });
    expect(await row('241000004')).toMatchObject({ program: 'Undergraduate / Bachelor of Science / Robotics-26', level: 'UG' });
    expect(await row('241000005')).toMatchObject({ program: null, level: null });
    expect(await txLevel('OPEN1')).toBe('PG');
    expect(await previewProgramCleanup(db)).toMatchObject({ students_to_change: 0, level_changes: [], last_run: { students: 4 } });
    expect(await applyProgramCleanup(db, admin)).toMatchObject({ changed: 0 });

    await db.execute("UPDATE student_master SET program = 'Cyber Security' WHERE student_id = '241000002'"); // edited since
    expect(await undoProgramCleanup(db, admin)).toMatchObject({ restored: 3, kept: 1 });
    expect(await row('241000001')).toMatchObject({ program: '(UG) Undergraduate / Bachelor of Science / Computer_Science-25', level: null, college: 'Computer_Science-25' });
    expect((await row('241000002')).program).toBe('Cyber Security');
    expect(await txLevel('OPEN1')).toBe('UG');
    await expect(undoProgramCleanup(db, admin)).rejects.toThrow('no program cleanup');
  });

  it('is for admins only', async () => {
    for (const fn of ['preview_program_cleanup', 'apply_program_cleanup', 'undo_program_cleanup']) {
      expect((await call(rpcHandler, { fn, args: {} }, 'operator')).status).toBe(403);
    }
    expect((await call(rpcHandler, { fn: 'preview_program_cleanup', args: {} })).body.data.total_students).toBe(5);
  });

  it('cleans old names in every upload and carries the level to the payments', async () => {
    const up = await call(queryHandler, {
      table: 'student_master', operation: 'upsert', onConflict: 'student_id',
      values: [{ student_id: '261000009', full_name: 'New', program: 'Undergraduate / Bachelor of Science / Artificial_Intelligence-27', college: 'Artificial_Intelligence-25' }]
    }, 'operator');
    expect(up.status).toBe(200);
    expect(await row('261000009')).toMatchObject({ program: 'Artificial Intelligence', level: 'UG', college: 'Information Technology and Computer Science' });

    await call(queryHandler, { table: 'student_master', operation: 'upsert', onConflict: 'student_id', values: [{ student_id: '202099901', full_name: 'Test', program: 'Executive MBA', level: 'UG' }] }, 'operator');
    expect((await row('202099901')).level).toBe('PG');
    expect(await txLevel('OPEN1')).toBe('PG');
  });

  it('editing only a mobile does not touch the level of the payments', async () => {
    const res = await call(queryHandler, { table: 'student_master', operation: 'upsert', onConflict: 'student_id', values: [{ student_id: '202099901', full_name: 'Test', mobile: '01000000000' }] }, 'operator');
    expect(res.status).toBe(200);
    expect(await row('202099901')).toMatchObject({ program: 'Executive MBA', level: 'PG', mobile: '01000000000' });
    expect(await txLevel('OPEN1')).toBe('PG');
  });
});
