// Banque Misr statement imports (see api/_lib/bm-imports.js).
//   { action: 'context', references, accounts }                 operator: stored values for the preview
//   { action: 'save', deposits, statements, confirmed }         operator: saves a reviewed statement
//   { action: 'history', limit? }                               viewer:   past imports
//   { action: 'undo-preview' | 'undo', import_id, ar_posted? }  admin
import { getDb, readJsonBody, sendJson, sendServerError } from './_lib/db.js';
import { getAuthUser } from './_lib/auth.js';
import { invalidateReadCache } from './_lib/cache.js';
import { hasMinRole } from './_lib/rbac.js';
import { recordApiWrite } from './_lib/write-log.js';
import { getBmImportContext, listBmImports, previewBmUndo, saveBmImport, undoBmImport } from './_lib/bm-imports.js';

const ACTION_ROLES = new Map([
  ['context', 'operator'], ['save', 'operator'], ['history', 'viewer'], ['undo-preview', 'admin'], ['undo', 'admin']
]);

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }
  try {
    const db = getDb();
    const user = await getAuthUser(req, db);
    if (!user || !user.isActive) return sendJson(res, 401, { error: 'Authentication required.' });

    const body = await readJsonBody(req);
    const action = String(body?.action || '');
    const required = ACTION_ROLES.get(action);
    if (!required) return sendJson(res, 400, { error: 'Unknown action.' });
    if (!hasMinRole(user.role, required)) return sendJson(res, 403, { error: `Access denied: requires ${required} role.` });

    if (action === 'context') return sendJson(res, 200, await getBmImportContext(db, body));
    if (action === 'history') return sendJson(res, 200, await listBmImports(db, body));
    if (action === 'undo-preview') return sendJson(res, 200, await previewBmUndo(db, body));

    const log = (operation, rowCount, importId) =>
      recordApiWrite(db, req, user, { table: 'foreign_transactions', operation, rowCount, filters: { import_id: importId } });
    if (action === 'save') {
      const out = await saveBmImport(db, user, body);
      invalidateReadCache();
      await log('bm_import', out.added + out.updated, out.import_id);
      return sendJson(res, 200, out);
    }
    const out = await undoBmImport(db, user, body);
    invalidateReadCache();
    await log('bm_import_undo', out.delete_count + out.restore_count, String(body.import_id));
    return sendJson(res, 200, out);
  } catch (err) {
    if (err?.status && err.status < 500) return sendJson(res, err.status, { error: err.message });
    return sendServerError(res, err, 'api/bm-imports');
  }
}
