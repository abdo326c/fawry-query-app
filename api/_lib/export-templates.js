/**
 * Per-user (and optional Admin-shared) custom export templates stored in Turso.
 * Covers all tabular export screens so every user can pick exact columns, column order,
 * and file format (XLSX or CSV), then 1-click export with their saved default.
 */
import crypto from 'node:crypto';
import { withDbRetry, withDbWriteRetry } from './db.js';
import { hasMinRole } from './rbac.js';

export const VALID_EXPORT_SCOPES = new Set([
  'transactions',
  'foreign_transactions',
  'students',
  'automatch',
  'mappings',
  'fixes',
  'payment_links'
]);

export const VALID_EXPORT_FORMATS = new Set(['xlsx', 'csv']);

export const MAX_TEMPLATES_PER_USER_SCOPE = 30;
export const MAX_TEMPLATE_COLUMNS = 40;
export const MAX_TEMPLATE_NAME_LEN = 80;

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS export_templates (
    id           TEXT PRIMARY KEY,
    owner_email  TEXT NOT NULL,
    scope        TEXT NOT NULL,
    name         TEXT NOT NULL,
    format       TEXT NOT NULL DEFAULT 'xlsx',
    columns_json TEXT NOT NULL,
    is_shared    INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
  )`,
  'CREATE INDEX IF NOT EXISTS idx_export_templates_owner_scope ON export_templates(owner_email, scope)',
  'CREATE INDEX IF NOT EXISTS idx_export_templates_shared ON export_templates(is_shared, scope)',
  `CREATE TABLE IF NOT EXISTS export_template_defaults (
    user_email  TEXT NOT NULL,
    scope       TEXT NOT NULL,
    template_id TEXT NOT NULL,
    updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    PRIMARY KEY (user_email, scope)
  )`
];

const ensuredDbs = new WeakSet();

/** Idempotently creates the export template tables and indexes on databases created before them. */
export async function ensureExportTemplatesSchema(db) {
  if (!db || ensuredDbs.has(db)) return;
  await withDbWriteRetry(() => db.executeMultiple(SCHEMA_STATEMENTS.join(';\n')));
  ensuredDbs.add(db);
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function normalizeScope(scope) {
  const s = String(scope || '').trim().toLowerCase();
  if (!VALID_EXPORT_SCOPES.has(s)) {
    throw httpError(400, `Unsupported export scope: ${s || '(empty)'}`);
  }
  return s;
}

function normalizeFormat(format) {
  const f = String(format || 'xlsx').trim().toLowerCase();
  if (!VALID_EXPORT_FORMATS.has(f)) {
    throw httpError(400, `Unsupported export format: ${f}`);
  }
  return f;
}

function normalizeName(name) {
  const n = String(name || '').replace(/\s+/g, ' ').trim();
  if (!n) throw httpError(400, 'Template name is required.');
  if (n.length > MAX_TEMPLATE_NAME_LEN) {
    throw httpError(400, `Template name must be at most ${MAX_TEMPLATE_NAME_LEN} characters.`);
  }
  return n;
}

function normalizeColumns(columns) {
  if (!Array.isArray(columns)) {
    throw httpError(400, 'Template columns must be a list.');
  }
  const unique = [];
  const seen = new Set();
  for (const raw of columns) {
    const col = String(raw || '').trim();
    if (!col || col.length > 64 || !/^[a-zA-Z0-9_]+$/.test(col)) continue;
    if (!seen.has(col)) {
      seen.add(col);
      unique.push(col);
    }
  }
  if (unique.length === 0) {
    throw httpError(400, 'Select at least one column.');
  }
  if (unique.length > MAX_TEMPLATE_COLUMNS) {
    throw httpError(400, `A template can include at most ${MAX_TEMPLATE_COLUMNS} columns.`);
  }
  return unique;
}

function userEmailOf(user) {
  return String(user?.email || '').trim().toLowerCase();
}

function formatTemplateRow(row, userEmail, isAdmin) {
  let columns = [];
  try {
    const parsed = JSON.parse(row.columns_json || '[]');
    if (Array.isArray(parsed)) columns = parsed;
  } catch {
    columns = [];
  }
  const owner = String(row.owner_email || '').trim().toLowerCase();
  const isOwner = owner === userEmail;
  const isShared = Boolean(row.is_shared);
  return {
    id: String(row.id),
    owner_email: owner,
    scope: String(row.scope),
    name: String(row.name),
    format: VALID_EXPORT_FORMATS.has(String(row.format)) ? String(row.format) : 'xlsx',
    columns,
    is_shared: isShared,
    is_owner: isOwner,
    can_edit: isOwner || (isAdmin && isShared),
    created_at: row.created_at || null,
    updated_at: row.updated_at || null
  };
}

/**
 * Returns all personal & shared export templates visible to `user` (optionally filtered by scope),
 * plus `user`'s saved default template ID per scope.
 */
export async function listExportTemplates(db, user, scope = null) {
  await ensureExportTemplatesSchema(db);
  const email = userEmailOf(user);
  const isAdmin = hasMinRole(user?.role, 'admin');

  let tplSql = `
    SELECT id, owner_email, scope, name, format, columns_json, is_shared, created_at, updated_at
    FROM export_templates
    WHERE (LOWER(TRIM(owner_email)) = ? OR is_shared = 1)
  `;
  const tplArgs = [email];
  let defSql = 'SELECT scope, template_id FROM export_template_defaults WHERE LOWER(TRIM(user_email)) = ?';
  const defArgs = [email];

  if (scope) {
    const normScope = normalizeScope(scope);
    tplSql += ' AND scope = ?';
    tplArgs.push(normScope);
    defSql += ' AND scope = ?';
    defArgs.push(normScope);
  }
  tplSql += ' ORDER BY is_shared DESC, LOWER(name) ASC';

  const [tplRes, defRes] = await withDbRetry(() => db.batch([
    { sql: tplSql, args: tplArgs },
    { sql: defSql, args: defArgs }
  ], 'read'));

  const defaults = {};
  for (const r of defRes.rows) {
    defaults[String(r.scope)] = String(r.template_id);
  }

  return {
    templates: tplRes.rows.map(r => formatTemplateRow(r, email, isAdmin)),
    defaults
  };
}

/**
 * Creates or updates a saved export template. Only admins may create/modify shared team templates.
 */
export async function saveExportTemplate(db, user, payload = {}) {
  await ensureExportTemplatesSchema(db);
  const email = userEmailOf(user);
  const isAdmin = hasMinRole(user?.role, 'admin');

  const id = payload.p_id || payload.id ? String(payload.p_id || payload.id).trim() : '';
  const scope = normalizeScope(payload.p_scope ?? payload.scope);
  const name = normalizeName(payload.p_name ?? payload.name);
  const format = normalizeFormat(payload.p_format ?? payload.format);
  const columns = normalizeColumns(payload.p_columns ?? payload.columns);
  const requestedShared = Boolean(payload.p_is_shared ?? payload.is_shared);
  const setAsDefault = Boolean(payload.p_set_as_default ?? payload.set_as_default);

  if (requestedShared && !isAdmin) {
    throw httpError(403, 'Only Admins can share export templates with the whole team.');
  }

  const columnsJson = JSON.stringify(columns);
  let savedId = id;
  const stmts = [];

  if (id) {
    const existingRes = await withDbRetry(() => db.execute({
      sql: 'SELECT id, owner_email, scope, is_shared FROM export_templates WHERE id = ? LIMIT 1',
      args: [id]
    }));
    if (existingRes.rows.length === 0) {
      throw httpError(404, 'Export template not found.');
    }
    const existing = existingRes.rows[0];
    const owner = String(existing.owner_email || '').trim().toLowerCase();
    const isOwner = owner === email;
    const isExistingShared = Boolean(existing.is_shared);
    if (!isOwner && !(isAdmin && isExistingShared)) {
      throw httpError(403, 'You can only edit your own export templates.');
    }
    if (isExistingShared && !isAdmin) {
      throw httpError(403, 'Only Admins can edit shared export templates.');
    }
    const nextShared = isAdmin ? (requestedShared ? 1 : 0) : 0;
    stmts.push({
      sql: `UPDATE export_templates
            SET name = ?, format = ?, columns_json = ?, is_shared = ?,
                updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ?`,
      args: [name, format, columnsJson, nextShared, id]
    });
  } else {
    const countRes = await withDbRetry(() => db.execute({
      sql: 'SELECT COUNT(*) AS cnt FROM export_templates WHERE LOWER(TRIM(owner_email)) = ? AND scope = ?',
      args: [email, scope]
    }));
    if (Number(countRes.rows[0]?.cnt || 0) >= MAX_TEMPLATES_PER_USER_SCOPE) {
      throw httpError(400, `You can save up to ${MAX_TEMPLATES_PER_USER_SCOPE} templates for this export.`);
    }
    savedId = crypto.randomUUID();
    stmts.push({
      sql: `INSERT INTO export_templates (id, owner_email, scope, name, format, columns_json, is_shared)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [savedId, email, scope, name, format, columnsJson, requestedShared ? 1 : 0]
    });
  }

  if (setAsDefault) {
    stmts.push({
      sql: `INSERT INTO export_template_defaults (user_email, scope, template_id, updated_at)
            VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
            ON CONFLICT(user_email, scope) DO UPDATE SET
              template_id = excluded.template_id,
              updated_at = excluded.updated_at`,
      args: [email, scope, savedId]
    });
  }

  await withDbWriteRetry(() => db.batch(stmts, 'write'));

  const fetched = await withDbRetry(() => db.execute({
    sql: `SELECT id, owner_email, scope, name, format, columns_json, is_shared, created_at, updated_at
          FROM export_templates WHERE id = ? LIMIT 1`,
    args: [savedId]
  }));
  return {
    template: formatTemplateRow(fetched.rows[0], email, isAdmin),
    default_set: setAsDefault
  };
}

/**
 * Deletes an export template (owner, or admin for shared templates) and clears defaults pointing to it.
 */
export async function deleteExportTemplate(db, user, id) {
  await ensureExportTemplatesSchema(db);
  const email = userEmailOf(user);
  const isAdmin = hasMinRole(user?.role, 'admin');
  const templateId = String(id || '').trim();
  if (!templateId) throw httpError(400, 'Template id is required.');

  const existingRes = await withDbRetry(() => db.execute({
    sql: 'SELECT id, owner_email, is_shared FROM export_templates WHERE id = ? LIMIT 1',
    args: [templateId]
  }));
  if (existingRes.rows.length === 0) {
    throw httpError(404, 'Export template not found.');
  }
  const existing = existingRes.rows[0];
  const owner = String(existing.owner_email || '').trim().toLowerCase();
  const isOwner = owner === email;
  const isShared = Boolean(existing.is_shared);
  if (!isOwner && !(isAdmin && isShared)) {
    throw httpError(403, 'You can only delete your own export templates.');
  }

  await withDbWriteRetry(() => db.batch([
    { sql: 'DELETE FROM export_template_defaults WHERE template_id = ?', args: [templateId] },
    { sql: 'DELETE FROM export_templates WHERE id = ?', args: [templateId] }
  ], 'write'));

  return { deleted: true, id: templateId };
}

/**
 * Sets (or clears) the current user's default 1-click export template for a screen scope.
 */
export async function setDefaultExportTemplate(db, user, { scope, template_id } = {}) {
  await ensureExportTemplatesSchema(db);
  const email = userEmailOf(user);
  const normScope = normalizeScope(scope);
  const tplId = template_id === null || template_id === undefined ? '' : String(template_id).trim();

  if (!tplId) {
    await withDbWriteRetry(() => db.execute({
      sql: 'DELETE FROM export_template_defaults WHERE LOWER(TRIM(user_email)) = ? AND scope = ?',
      args: [email, normScope]
    }));
    return { scope: normScope, template_id: null };
  }

  if (tplId.startsWith('builtin:')) {
    const pattern = new RegExp(`^builtin:${normScope}:[a-z0-9_-]+$`);
    if (!pattern.test(tplId)) {
      throw httpError(400, 'Invalid built-in template id for this export.');
    }
  } else {
    const res = await withDbRetry(() => db.execute({
      sql: `SELECT id FROM export_templates
            WHERE id = ? AND scope = ? AND (LOWER(TRIM(owner_email)) = ? OR is_shared = 1)
            LIMIT 1`,
      args: [tplId, normScope, email]
    }));
    if (res.rows.length === 0) {
      throw httpError(404, 'Export template not found or not accessible.');
    }
  }

  await withDbWriteRetry(() => db.execute({
    sql: `INSERT INTO export_template_defaults (user_email, scope, template_id, updated_at)
          VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
          ON CONFLICT(user_email, scope) DO UPDATE SET
            template_id = excluded.template_id,
            updated_at = excluded.updated_at`,
    args: [email, normScope, tplId]
  }));

  return { scope: normScope, template_id: tplId };
}
