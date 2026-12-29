/**
 * The student's level column, and the one-off cleanup that renames every recorded program and
 * college to the clean list (program-catalog.js), with undo.
 */
import crypto from 'node:crypto';
import { withDbRetry, withDbWriteRetry } from './db.js';
import { cleanStudentRow, recognizeProgram, studentLevel } from '../../program-catalog.js';

const ensured = new WeakSet();

/** Adds student_master.level to databases created before it existed. */
export async function ensureStudentLevelColumn(db) {
  if (!db || ensured.has(db)) return;
  try {
    await db.execute('ALTER TABLE student_master ADD COLUMN level TEXT');
  } catch (err) {
    const msg = String(err?.message || '').toLowerCase();
    if (msg.includes('no such table')) return;
    if (!msg.includes('duplicate column') && !msg.includes('already exists')) throw err;
  }
  ensured.add(db);
}

/** See studentIdLookupVariants in rbac.js, repeated here to keep the imports one-way. */
function idVariants(studentId) {
  const sid = String(studentId ?? '').trim();
  const norm = sid.replace(/^0+(\d{4,})$/, '$1');
  return [sid, norm, /^\d+$/.test(norm) && norm.length < 9 ? norm.padStart(9, '0') : norm];
}

// A level change skips payments in closed accounting periods, so it neither rewrites closed-month
// UG/PG splits nor trips the period-lock trigger.
const OPEN_PERIOD_TX = 'substr(payment_date, 1, 7) NOT IN (SELECT period_month FROM closed_periods WHERE is_closed = 1)';
const OPEN_PERIOD_FTX = 'substr(COALESCE(value_date, transaction_date), 1, 7) NOT IN (SELECT period_month FROM closed_periods WHERE is_closed = 1)';

/** The statements that carry a student's level to their payments in open periods. */
export function propagateLevelStatements(studentId, level) {
  const args = [level, ...idVariants(studentId), level];
  return [
    { sql: `UPDATE transactions SET student_level = ? WHERE student_id IN (?, ?, ?) AND student_level IS NOT ? AND (payment_date IS NULL OR ${OPEN_PERIOD_TX})`, args },
    { sql: `UPDATE foreign_transactions SET student_level = ? WHERE student_id IN (?, ?, ?) AND student_level IS NOT ? AND (COALESCE(value_date, transaction_date) IS NULL OR ${OPEN_PERIOD_FTX})`, args }
  ];
}

const BACKUP_SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS student_program_backup (
  run_id      TEXT NOT NULL,
  student_id  TEXT NOT NULL,
  old_program TEXT,
  old_level   TEXT,
  old_college TEXT,
  new_program TEXT,
  new_level   TEXT,
  new_college TEXT,
  user_email  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  undone_at   TEXT,
  PRIMARY KEY (run_id, student_id)
)`
];

async function ensureCleanupSchema(db) {
  await ensureStudentLevelColumn(db);
  for (const sql of BACKUP_SCHEMA_SQL) await withDbRetry(() => db.execute(sql));
}

async function lastRun(db) {
  const res = await withDbRetry(() => db.execute(
    `SELECT run_id, MIN(user_email) AS user_email, MIN(created_at) AS created_at, COUNT(*) AS students
       FROM student_program_backup WHERE undone_at IS NULL
      GROUP BY run_id ORDER BY MIN(created_at) DESC LIMIT 1`));
  const row = res.rows[0];
  return row ? { run_id: row.run_id, user_email: row.user_email, created_at: row.created_at, students: Number(row.students) } : null;
}

/** What the cleanup would change right now. Reads only. */
export async function previewProgramCleanup(db) {
  await ensureCleanupSchema(db);
  const res = await withDbRetry(() => db.execute(
    'SELECT program, level, college, COUNT(*) AS students FROM student_master GROUP BY program, level, college'));
  const groups = [];
  const levelGroups = [];
  let total = 0;
  for (const r of res.rows) {
    const row = { program: r.program ?? null, level: r.level ?? null, college: r.college ?? null };
    const students = Number(r.students);
    total += students;
    const next = cleanStudentRow(row);
    const known = recognizeProgram(row.program).known;
    if (next.program !== row.program || next.level !== row.level || next.college !== row.college) {
      groups.push({ ...row, new_program: next.program, new_level: next.level, new_college: next.college, students, known });
    }
    if (known && studentLevel(row) !== next.level) levelGroups.push({ row, level: next.level });
  }

  // Students whose UG/PG really changes. Without a stated level the student ID decided until now.
  const levelChanges = [];
  for (const g of levelGroups) {
    const st = await withDbRetry(() => db.execute({
      sql: 'SELECT student_id FROM student_master WHERE program IS ? AND level IS ? AND college IS ?',
      args: [g.row.program, g.row.level, g.row.college]
    }));
    for (const s of st.rows) {
      const from = studentLevel({ ...g.row, student_id: s.student_id });
      if (from !== g.level) {
        levelChanges.push({ student_id: String(s.student_id), program: recognizeProgram(g.row.program).program, from, to: g.level });
      }
    }
  }
  groups.sort((a, b) => b.students - a.students);
  return {
    total_students: total,
    students_to_change: groups.reduce((n, g) => n + g.students, 0),
    programs_now: new Set(res.rows.map(r => r.program).filter(Boolean)).size,
    programs_after: new Set(res.rows.map(r => recognizeProgram(r.program).program).filter(Boolean)).size,
    colleges_now: new Set(res.rows.map(r => r.college).filter(Boolean)).size,
    colleges_after: new Set(res.rows.map(r => cleanStudentRow({ college: r.college }).college).filter(Boolean)).size,
    groups,
    unknown_programs: [...new Set(res.rows.filter(r => r.program && !recognizeProgram(r.program).known).map(r => recognizeProgram(r.program).program).filter(Boolean))].sort(),
    level_changes: levelChanges,
    last_run: await lastRun(db)
  };
}

const auditStatement = (user, action, runId, details) => ({
  sql: 'INSERT INTO audit_logs (user_email, action, affected_references, details) VALUES (?, ?, ?, ?)',
  args: [user.email, action, runId, JSON.stringify(details)]
});

/** Saves the original values, then renames. One transaction: everything is saved, or nothing is. */
export async function applyProgramCleanup(db, user) {
  const plan = await previewProgramCleanup(db);
  if (plan.groups.length === 0) return { run_id: null, changed: 0, level_changes: 0 };
  const runId = crypto.randomUUID();
  const now = new Date().toISOString();
  const stmts = plan.groups.map(g => ({
    sql: `INSERT INTO student_program_backup
            (run_id, student_id, old_program, old_level, old_college, new_program, new_level, new_college, user_email, created_at)
          SELECT ?, student_id, program, level, college, ?, ?, ?, ?, ? FROM student_master
           WHERE program IS ? AND level IS ? AND college IS ?`,
    args: [runId, g.new_program, g.new_level, g.new_college, user.email, now, g.program, g.level, g.college]
  }));
  const updateIndex = stmts.length;
  stmts.push({
    sql: `UPDATE student_master SET program = b.new_program, level = b.new_level, college = b.new_college, updated_at = ?
            FROM student_program_backup AS b
           WHERE b.run_id = ? AND b.student_id = student_master.student_id`,
    args: [now, runId]
  });
  for (const c of plan.level_changes) stmts.push(...propagateLevelStatements(c.student_id, c.to));
  stmts.push(auditStatement(user, 'Student Programs Cleaned', runId, {
    students: plan.students_to_change, programs_before: plan.programs_now, programs_after: plan.programs_after,
    level_changes: plan.level_changes
  }));
  const results = await withDbWriteRetry(() => db.batch(stmts, 'write'));
  return { run_id: runId, changed: Number(results[updateIndex].rowsAffected || 0), level_changes: plan.level_changes.length };
}

/** Puts back the last cleanup. A student edited since keeps the edit. */
export async function undoProgramCleanup(db, user) {
  await ensureCleanupSchema(db);
  const run = await lastRun(db);
  if (!run) {
    const err = new Error('There is no program cleanup to undo.');
    err.status = 400;
    throw err;
  }
  const now = new Date().toISOString();
  const unchanged = `b.run_id = ? AND b.student_id = student_master.student_id
             AND student_master.program IS b.new_program AND student_master.level IS b.new_level AND student_master.college IS b.new_college`;
  const rows = await withDbRetry(() => db.execute({
    sql: `SELECT b.student_id, b.old_program, b.old_level, b.new_program, b.new_level
            FROM student_program_backup AS b JOIN student_master ON ${unchanged}`,
    args: [run.run_id]
  }));
  const levels = rows.rows
    .map(r => ({
      student_id: r.student_id,
      from: studentLevel({ student_id: r.student_id, program: r.new_program, level: r.new_level }),
      to: studentLevel({ student_id: r.student_id, program: r.old_program, level: r.old_level })
    }))
    .filter(l => l.from !== l.to);
  const results = await withDbWriteRetry(() => db.batch([
    {
      sql: `UPDATE student_master SET program = b.old_program, level = b.old_level, college = b.old_college, updated_at = ?
              FROM student_program_backup AS b WHERE ${unchanged}`,
      args: [now, run.run_id]
    },
    { sql: 'UPDATE student_program_backup SET undone_at = ? WHERE run_id = ?', args: [now, run.run_id] },
    ...levels.flatMap(l => propagateLevelStatements(l.student_id, l.to)),
    auditStatement(user, 'Student Programs Cleanup Undone', run.run_id, { students: rows.rows.length })
  ], 'write'));
  const restored = Number(results[0].rowsAffected || 0);
  return { run_id: run.run_id, restored, kept: run.students - restored };
}
