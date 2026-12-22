// Receives error reports from signed-in users' browsers (see api/_lib/client-errors.js).
import { getDb, readJsonBody, sendJson } from './_lib/db.js';
import { getAuthUser } from './_lib/auth.js';
import { hasMinRole } from './_lib/rbac.js';
import { recordClientError } from './_lib/client-errors.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }
  try {
    const db = getDb();
    const user = await getAuthUser(req, db);
    if (!user || !user.isActive || !hasMinRole(user.role, 'viewer')) return sendJson(res, 401, { error: 'Authentication required.' });
    return sendJson(res, 200, await recordClientError(db, await readJsonBody(req)));
  } catch (err) {
    console.error('[api/client-errors]', err);
    return sendJson(res, err?.status === 400 ? 400 : 500, { error: 'The error report could not be saved.' });
  }
}
