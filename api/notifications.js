// Shared notification center (see api/_lib/notifications.js).
//   { action: 'list', limit?, before_id? }  -> { items, unread_count, last_seen_id }
//   { action: 'mark-seen', up_to_id }       -> { last_seen_id }
import { getDb, readJsonBody, sendJson } from './_lib/db.js';
import { getAuthUser } from './_lib/auth.js';
import { listNotifications, markNotificationsSeen } from './_lib/notifications.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }
  res.setHeader('Cache-Control', 'no-store');

  const db = getDb();
  const user = await getAuthUser(req, db);
  if (!user || !user.isActive || user.role === 'none' || user.role === 'deactivated') {
    return sendJson(res, 401, { error: 'Authentication required.' });
  }

  const body = await readJsonBody(req).catch(() => ({}));
  const action = String(body?.action || 'list').trim();
  try {
    if (action === 'list') {
      return sendJson(res, 200, await listNotifications(db, user, { limit: body?.limit, beforeId: body?.before_id }));
    }
    if (action === 'mark-seen') {
      const id = await markNotificationsSeen(db, user, body?.up_to_id);
      return sendJson(res, 200, { last_seen_id: id });
    }
    return sendJson(res, 400, { error: 'Unknown action.' });
  } catch (err) {
    console.error('Notifications failed:', err);
    return sendJson(res, 500, { error: 'Could not load notifications.' });
  }
}
