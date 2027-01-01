/**
 * Missing imports: Fawry days and Banque Misr statements that were never imported.
 * Fawry is checked by days without payments. Banque Misr is checked by the dates each statement
 * covers, because a day there may simply have no deposits.
 */
import { withDbRetry, withDbWriteRetry } from './db.js';
import { ensureBmImportsSchema, loadClosedMonths } from './bm-imports.js';

export const FAWRY_BANKS = ['NUADCB136', 'NUADIB64'];
const FAWRY_GRACE_DAYS = 2;
const LOOK_BACK_DAYS = 90;
const BM_LATE_AFTER_DAYS = 3;

const egyptFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' });

/** The calendar day in Egypt, YYYY-MM-DD. */
export function egyptDay(date = new Date()) {
  const parts = Object.fromEntries(egyptFormat.formatToParts(date).map(p => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function addDays(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** True for a real calendar date written as YYYY-MM-DD. */
export function isDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export const dayKey = (day, bank) => `${day}|${bank}`;
export const windowStart = today => addDays(today, -LOOK_BACK_DAYS);

/**
 * Days on which a Fawry account has no payment, from its first payment or 90 days back.
 * `paid`: the account's days with payments inside the window; `older`: accounts with payments before it.
 */
export function findMissingFawryDays({ today, paid, older, checked, closedMonths }) {
  const start = windowStart(today);
  const last = addDays(today, -FAWRY_GRACE_DAYS);
  const done = new Set([...paid, ...checked].map(r => dayKey(r.day, r.bank)));
  const firstDay = new Map();
  for (const bank of FAWRY_BANKS) {
    const days = paid.filter(r => r.bank === bank).map(r => r.day).sort();
    if (older.has(bank)) firstDay.set(bank, start);
    else if (days.length > 0) firstDay.set(bank, days[0]);
  }
  const missing = [];
  for (let day = start; day <= last; day = addDays(day, 1)) {
    if (closedMonths.has(day.slice(0, 7))) continue;
    for (const [bank, from] of firstDay) {
      if (day >= from && !done.has(dayKey(day, bank))) missing.push({ day, bank });
    }
  }
  return missing;
}

const isKnown = v => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
const toCents = v => Math.round(Number(v) * 100);

/** 'same', 'different', or 'unknown' when either balance was not read. */
function compareBalances(closing, opening) {
  if (!isKnown(closing) || !isKnown(opening)) return 'unknown';
  return toCents(closing) === toCents(opening) ? 'same' : 'different';
}

/** One statement from two copies of it: the newer copy, filled in with balances only the older one has. */
function mergeCopies(older, newer) {
  const end = newer.end > older.end ? newer.end : older.end;
  // A closing balance belongs to the day its copy ended, so a shorter copy cannot give or replace it.
  const closing = [newer, older].find(s => s.end === end && isKnown(s.closing_balance));
  return {
    ...newer,
    end,
    opening_balance: isKnown(newer.opening_balance) ? newer.opening_balance : older.opening_balance,
    closing_balance: closing ? closing.closing_balance : null
  };
}

function isInsideClosedMonths(from, to, closedMonths) {
  for (let day = from; day <= to; day = addDays(`${day.slice(0, 7)}-28`, 4).slice(0, 7) + '-01') {
    if (!closedMonths.has(day.slice(0, 7))) return false;
  }
  return true;
}

/** Usable statements per account, oldest first. Each ends at the latest on the day it was imported. */
function statementsByAccount(statements) {
  const byAccount = new Map();
  for (const s of [...statements].sort((a, b) => Number(a.id) - Number(b.id))) {
    const account = String(s.account_number ?? '').trim();
    if (!account || !isDay(s.date_from) || !isDay(s.date_to)) continue;
    const end = isDay(s.imported_day) && s.imported_day < s.date_to ? s.imported_day : s.date_to;
    if (end < s.date_from) continue;
    if (!byAccount.has(account)) byAccount.set(account, new Map());
    const copies = byAccount.get(account);
    const period = `${s.date_from}|${s.date_to}`;
    const copy = { ...s, end };
    copies.set(period, copies.has(period) ? mergeCopies(copies.get(period), copy) : copy);
  }
  return new Map([...byAccount].map(([account, copies]) => [account, [...copies.values()].sort((a, b) =>
    a.date_from.localeCompare(b.date_from) || a.end.localeCompare(b.end) || Number(a.id) - Number(b.id))]));
}

/** False when no saved statement has an account and readable dates, so nothing can be said about Banque Misr. */
export const canCheckBm = statements => statementsByAccount(statements).size > 0;

/**
 * What looks missing per account:
 *   gap      days between two statements, unless equal balances prove that nothing moved
 *   balance  two statements that follow each other directly, but with different balances
 *   late     no newer statement
 */
export function findMissingBmStatements({ today, statements, closedMonths }) {
  const missing = [];
  const newest = [];
  for (const [number, list] of statementsByAccount(statements)) {
    const account = number.slice(-4);
    let latest = list[0];
    for (const next of list.slice(1)) {
      const from = addDays(latest.end, 1);
      const to = addDays(next.date_from, -1);
      const balances = compareBalances(latest.closing_balance, next.opening_balance);
      if (from <= to) {
        if (balances !== 'same' && !isInsideClosedMonths(from, to, closedMonths)) missing.push({ account, kind: 'gap', from, to });
      } else if (next.date_from === from && balances === 'different' && !isInsideClosedMonths(latest.end, from, closedMonths)) {
        missing.push({ account, kind: 'balance', from: latest.end, to: from });
      }
      if (next.end >= latest.end) latest = next;
    }
    newest.push({ account, end: latest.end });
  }
  const anyInUse = newest.some(a => a.end >= windowStart(today));
  for (const { account, end } of newest) {
    const noLongerUsed = anyInUse && end < windowStart(today);
    if (end < addDays(today, -BM_LATE_AFTER_DAYS) && !noLongerUsed) missing.push({ account, kind: 'late', from: end, to: null });
  }
  return missing.sort((a, b) => a.from.localeCompare(b.from));
}

// ---- Database

export const IMPORT_DAY_CHECKS_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS import_day_checks (
  day        TEXT NOT NULL,
  bank       TEXT NOT NULL,
  user_email TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  PRIMARY KEY (day, bank)
)`;
const PAYMENT_TABLES = ['transactions', 'transactions_archive'];

const ensured = new WeakSet();

async function ensureImportDayChecksSchema(db) {
  if (ensured.has(db)) return;
  await withDbWriteRetry(() => db.execute(IMPORT_DAY_CHECKS_SCHEMA_SQL));
  ensured.add(db);
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/** What is missing now, and the days marked as checked: { fawry, bm, bm_checked, checked }. */
export async function getMissingImports(db, { now = new Date() } = {}) {
  await ensureBmImportsSchema(db);
  await ensureImportDayChecksSchema(db);
  const today = egyptDay(now);
  const start = windowStart(today);
  const banks = FAWRY_BANKS.map(() => '?').join(', ');
  const closedMonths = await loadClosedMonths(db);

  const [statementRes, checkedRes, ...paymentRes] = await withDbRetry(() => db.batch([
    `SELECT s.id, s.account_number, s.date_from, s.date_to, s.opening_balance, s.closing_balance, i.created_at
     FROM bm_import_statements s JOIN bm_imports i ON i.import_id = s.import_id
     WHERE i.status = 'active'`,
    { sql: 'SELECT day, bank, user_email, created_at FROM import_day_checks WHERE day >= ? ORDER BY day DESC, bank', args: [start] },
    ...PAYMENT_TABLES.map(table => ({
      sql: `SELECT DISTINCT bank, substr(payment_date, 1, 10) AS day FROM ${table} WHERE payment_date >= ? AND bank IN (${banks})`,
      args: [start, ...FAWRY_BANKS]
    })),
    // One row per account is enough to know it was in use before the window.
    ...PAYMENT_TABLES.flatMap(table => FAWRY_BANKS.map(bank => ({
      sql: `SELECT bank FROM ${table} WHERE payment_date < ? AND payment_date != '' AND bank = ? LIMIT 1`,
      args: [start, bank]
    })))
  ], 'read'));

  const paid = paymentRes.slice(0, PAYMENT_TABLES.length).flatMap(r => r.rows).map(r => ({ day: r.day, bank: r.bank }));
  const older = new Set(paymentRes.slice(PAYMENT_TABLES.length).flatMap(r => r.rows).map(r => r.bank));
  const paidKeys = new Set(paid.map(r => dayKey(r.day, r.bank)));
  const checked = checkedRes.rows
    .map(({ day, bank, user_email, created_at }) => ({ day, bank, user_email, created_at }))
    .filter(r => !paidKeys.has(dayKey(r.day, r.bank)));
  const statements = statementRes.rows.map(r => ({ ...r, imported_day: egyptDay(new Date(r.created_at)) }));
  return {
    fawry: findMissingFawryDays({ today, paid, older, checked, closedMonths }),
    bm: findMissingBmStatements({ today, statements, closedMonths }),
    bm_checked: canCheckBm(statements),
    checked
  };
}

/** Marks a day without Fawry payments as checked, or undoes it. Repeating it changes nothing. */
export async function setImportDayCheck(db, user, { day, bank, checked }, { now = new Date() } = {}) {
  if (!FAWRY_BANKS.includes(bank)) throw httpError(400, 'Unknown Fawry account.');
  if (!isDay(day) || day > egyptDay(now)) throw httpError(400, 'Choose a valid day that is not in the future.');
  if (typeof checked !== 'boolean') throw httpError(400, 'Say whether the day is checked or not.');
  await ensureImportDayChecksSchema(db);

  if (checked) {
    const found = await withDbRetry(() => db.batch(PAYMENT_TABLES.map(table => ({
      sql: `SELECT 1 FROM ${table} WHERE payment_date >= ? AND payment_date < ? AND bank = ? LIMIT 1`,
      args: [day, addDays(day, 1), bank]
    })), 'read'));
    if (found.some(r => r.rows.length > 0)) throw httpError(409, 'Payments were already imported for this day. Refresh the list.');
  }
  const change = checked
    ? { sql: 'INSERT OR IGNORE INTO import_day_checks (day, bank, user_email) VALUES (?, ?, ?)', args: [day, bank, user.email] }
    : { sql: 'DELETE FROM import_day_checks WHERE day = ? AND bank = ?', args: [day, bank] };
  // The audit entry is written only when the row above really changed.
  const audit = {
    sql: 'INSERT INTO audit_logs (user_email, action, affected_references, details) SELECT ?, ?, ?, ? WHERE changes() > 0',
    args: [user.email, checked ? 'Fawry Day Marked Checked' : 'Fawry Day Check Undone', `${day} ${bank}`, JSON.stringify({ day, bank })]
  };
  const [res] = await withDbWriteRetry(() => db.batch([change, audit], 'write'));
  return { changed: res.rowsAffected > 0 };
}
