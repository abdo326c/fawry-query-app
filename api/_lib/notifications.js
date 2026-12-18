// Shared notification center for Student Payments and Finance A/R.
//
// Both apps keep their logins in this database, so the notifications live here too:
// this app and Finance A/R write rows, and each shows the same list behind a bell.
// Finance A/R has its own copy of the table definition and audience rule
// (backend/notifications.py); keep the two in step.
import { withDbRetry, withDbWriteRetry } from './db.js';
import { roleLevel } from './rbac.js';

export const NOTIFICATION_SEVERITIES = ['info', 'success', 'warning', 'error'];
// 'ar' is every Finance A/R user; 'ar:pg' / 'ar:ug' only users of that module, for
// anything that names a module's students, batches or gaps.
export const NOTIFICATION_AUDIENCES = ['all', 'payments', 'ar', 'ar:pg', 'ar:ug', 'admin'];
export const MAX_NOTIFICATIONS_LIST = 50;

const ensuredDbs = new WeakSet();

// Import history rows become notifications by trigger, so every import path
// (browser, scripts) is covered: transaction imports that finish, and any
// import that fails or only partly succeeds.
export const NOTIFICATIONS_SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS notifications (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    source      TEXT NOT NULL,
    category    TEXT NOT NULL,
    severity    TEXT NOT NULL DEFAULT 'info',
    audience    TEXT NOT NULL DEFAULT 'all',
    title       TEXT NOT NULL,
    body        TEXT,
    link_app    TEXT,
    link_path   TEXT,
    actor       TEXT,
    dedupe_key  TEXT UNIQUE
  )`,
  'CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(id DESC)',
  `CREATE TABLE IF NOT EXISTS notification_reads (
    email         TEXT PRIMARY KEY,
    last_seen_id  INTEGER NOT NULL DEFAULT 0,
    updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  // The first version of these triggers did not cap the file name; replace it where it was installed.
  'DROP TRIGGER IF EXISTS trg_import_batches_notify_ins',
  'DROP TRIGGER IF EXISTS trg_import_batches_notify_upd',
  `CREATE TRIGGER IF NOT EXISTS trg_import_batches_notify_v2_ins
   AFTER INSERT ON import_batches
   WHEN NEW.status IN ('success', 'partial', 'failed')
   BEGIN
     INSERT OR IGNORE INTO notifications (source, category, severity, audience, title, body, link_app, link_path, actor, dedupe_key)
     SELECT 'payments', 'import',
            CASE NEW.status WHEN 'failed' THEN 'error' WHEN 'partial' THEN 'warning' ELSE 'info' END,
            'all',
            CASE NEW.status WHEN 'failed' THEN 'Import failed: ' WHEN 'partial' THEN 'Import partly saved: ' ELSE 'New Fawry import: ' END
              || COALESCE(substr(NEW.file_name, 1, 120), 'file'),
            COALESCE(NEW.records_inserted, 0) || ' of ' || COALESCE(NEW.records_processed, 0) || ' record(s) saved.',
            'payments', '#import-history', NEW.user_email, 'import:' || NEW.id
     WHERE NEW.status <> 'success' OR (CASE WHEN json_valid(NEW.details) THEN json_extract(NEW.details, '$.type') END) = 'transactions';
   END`,
  `CREATE TRIGGER IF NOT EXISTS trg_import_batches_notify_v2_upd
   AFTER UPDATE OF status ON import_batches
   WHEN NEW.status IN ('success', 'partial', 'failed') AND COALESCE(OLD.status, '') <> NEW.status
   BEGIN
     INSERT OR IGNORE INTO notifications (source, category, severity, audience, title, body, link_app, link_path, actor, dedupe_key)
     SELECT 'payments', 'import',
            CASE NEW.status WHEN 'failed' THEN 'error' WHEN 'partial' THEN 'warning' ELSE 'info' END,
            'all',
            CASE NEW.status WHEN 'failed' THEN 'Import failed: ' WHEN 'partial' THEN 'Import partly saved: ' ELSE 'New Fawry import: ' END
              || COALESCE(substr(NEW.file_name, 1, 120), 'file'),
            COALESCE(NEW.records_inserted, 0) || ' of ' || COALESCE(NEW.records_processed, 0) || ' record(s) saved.',
            'payments', '#import-history', NEW.user_email, 'import:' || NEW.id
     WHERE NEW.status <> 'success' OR (CASE WHEN json_valid(NEW.details) THEN json_extract(NEW.details, '$.type') END) = 'transactions';
   END`
];

export async function ensureNotificationsSchema(db) {
  if (ensuredDbs.has(db)) return;
  for (const sql of NOTIFICATIONS_SCHEMA_SQL) {
    await withDbRetry(() => db.execute(sql));
  }
  ensuredDbs.add(db);
}

function clip(value, max) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s ? s.slice(0, max) : null;
}

/** The statement that adds one notification (for use inside a db.batch). */
export function notificationStatement({
  source = 'payments', category, severity = 'info', audience = 'all',
  title, body = null, linkApp = null, linkPath = null, actor = null, dedupeKey = null
}) {
  return {
    sql: `INSERT OR IGNORE INTO notifications (source, category, severity, audience, title, body, link_app, link_path, actor, dedupe_key)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      clip(source, 20) || 'payments',
      clip(category, 40) || 'general',
      NOTIFICATION_SEVERITIES.includes(severity) ? severity : 'info',
      NOTIFICATION_AUDIENCES.includes(audience) ? audience : 'admin', // unknown → narrowest
      clip(title, 200) || 'Notification',
      clip(body, 1000),
      linkApp === 'ar' || linkApp === 'payments' ? linkApp : null,
      clip(linkPath, 300),
      clip(actor, 200),
      clip(dedupeKey, 200)
    ]
  };
}

/** Add a notification. Never throws: a notification must not break the action it reports. */
export async function addNotification(db, fields) {
  try {
    await ensureNotificationsSchema(db);
    await withDbWriteRetry(() => db.execute(notificationStatement(fields)));
    return true;
  } catch (err) {
    console.warn('Could not add notification:', err?.message || err);
    return false;
  }
}

/** Audiences this user may see. Same rule in Finance A/R. */
export function audiencesFor(user) {
  const out = ['all'];
  const pay = roleLevel(user?.payments_role ?? user?.role);
  const ar = Math.max(roleLevel(user?.ar_role), roleLevel(user?.pg_role), roleLevel(user?.ug_role));
  if (pay > 0) out.push('payments');
  if (ar > 0) out.push('ar');
  // Module notices follow A/R's own rule: an A/R login and a role in that module.
  const arLogin = roleLevel(user?.ar_role) > 0;
  if (arLogin && roleLevel(user?.pg_role) > 0) out.push('ar:pg');
  if (arLogin && roleLevel(user?.ug_role) > 0) out.push('ar:ug');
  if (pay >= roleLevel('admin') || ar >= roleLevel('admin')) out.push('admin');
  return out;
}

export async function listNotifications(db, user, { limit = 30, beforeId = null } = {}) {
  await ensureNotificationsSchema(db);
  const email = String(user?.email || '').trim().toLowerCase();
  const auds = audiencesFor(user);
  const marks = auds.map(() => '?').join(', ');
  const lim = Math.max(1, Math.min(MAX_NOTIFICATIONS_LIST, Number(limit) || 30));
  const before = Number.isInteger(Number(beforeId)) && Number(beforeId) > 0 ? Number(beforeId) : null;

  const [itemsRes, seenRes] = await withDbRetry(() => db.batch([
    {
      sql: `SELECT id, created_at, source, category, severity, audience, title, body, link_app, link_path, actor
            FROM notifications WHERE audience IN (${marks}) ${before ? 'AND id < ?' : ''}
            ORDER BY id DESC LIMIT ?`,
      args: [...auds, ...(before ? [before] : []), lim]
    },
    { sql: 'SELECT last_seen_id FROM notification_reads WHERE email = ?', args: [email] }
  ], 'read'));
  const lastSeenId = Number(seenRes.rows[0]?.last_seen_id || 0);
  const unreadRes = await withDbRetry(() => db.execute({
    sql: `SELECT COUNT(*) AS n FROM notifications WHERE audience IN (${marks}) AND id > ?`,
    args: [...auds, lastSeenId]
  }));
  const items = itemsRes.rows.map(r => ({
    id: Number(r.id),
    created_at: r.created_at,
    source: r.source,
    category: r.category,
    severity: r.severity,
    audience: r.audience,
    title: r.title,
    body: r.body ?? null,
    link_app: r.link_app ?? null,
    link_path: r.link_path ?? null,
    actor: r.actor ?? null,
    unread: Number(r.id) > lastSeenId
  }));
  return { items, unread_count: Number(unreadRes.rows[0]?.n || 0), last_seen_id: lastSeenId };
}

export async function markNotificationsSeen(db, user, upToId) {
  await ensureNotificationsSchema(db);
  const email = String(user?.email || '').trim().toLowerCase();
  const id = Math.max(0, Math.floor(Number(upToId) || 0));
  if (!email || !id) return 0;
  await withDbWriteRetry(() => db.execute({
    sql: `INSERT INTO notification_reads (email, last_seen_id, updated_at) VALUES (?, ?, datetime('now'))
          ON CONFLICT(email) DO UPDATE SET last_seen_id = MAX(notification_reads.last_seen_id, excluded.last_seen_id),
                                           updated_at = datetime('now')`,
    args: [email, id]
  }));
  return id;
}
