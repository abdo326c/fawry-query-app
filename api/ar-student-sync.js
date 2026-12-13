// Admin → Student Data Sync, from Student Payments.
// Finance A/R runs the check and the fixes (it has both databases' connections);
// this endpoint only forwards an admin's request with a short-lived bridge token,
// so nobody needs database tokens on their own computer.
import { getDb, readJsonBody, sendJson } from './_lib/db.js';
import { createBridgeToken, getAuthUser } from './_lib/auth.js';
import { roleLevel } from './_lib/rbac.js';

export const BRIDGE_SYNC_PURPOSE = 'fawry-bridge-student-sync';
const WORKSPACES = new Set(['all', 'pg', 'ug']);
const ACTIONS = new Set(['check', 'review', 'apply']);
const UPSTREAM_TIMEOUT_MS = 55000;

function arBaseUrl() {
  return String(process.env.AR_API_URL || process.env.AR_APP_URL || 'https://finance-a-r.vercel.app')
    .trim()
    .replace(/\/+$/, '');
}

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
  // Admin here; Finance A/R also requires the same person to be an A/R admin.
  if (roleLevel(user.role) < 4) {
    return sendJson(res, 403, { error: 'Admin access required.' });
  }

  const body = await readJsonBody(req).catch(() => ({}));
  const action = String(body?.action || '').trim();
  const workspace = String(body?.workspace || 'all').trim().toLowerCase();
  if (!ACTIONS.has(action)) return sendJson(res, 400, { error: 'Unknown action.' });
  if (!WORKSPACES.has(workspace)) return sendJson(res, 400, { error: 'Unknown module.' });
  if (action === 'apply' && body?.confirm !== true) {
    return sendJson(res, 400, { error: 'Confirm the changes first.' });
  }

  const headers = {
    Accept: action === 'review' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'application/json',
    'X-Fawry-Bridge-Token': createBridgeToken(
      { id: user.id, email: user.email, tokenVersion: user.tokenVersion },
      BRIDGE_SYNC_PURPOSE,
      120
    )
  };
  const originSecret = String(process.env.AR_ORIGIN_SECRET || '').trim();
  if (originSecret) headers['X-Origin-Secret'] = originSecret;

  const base = `${arBaseUrl()}/api/admin/student-sync`;
  const qs = `workspace=${encodeURIComponent(workspace)}`;
  const request = action === 'apply'
    ? { url: `${base}/apply`, method: 'POST', body: JSON.stringify({ workspace, confirm: true }) }
    : { url: `${base}/${action === 'review' ? 'review.xlsx' : 'check'}?${qs}`, method: 'GET' };
  if (request.body) headers['Content-Type'] = 'application/json';

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const upstream = await fetch(request.url, { method: request.method, headers, body: request.body, signal: controller.signal });
    if (!upstream.ok) {
      let detail = '';
      try {
        const err = await upstream.json();
        detail = typeof err?.detail === 'string' ? err.detail : '';
      } catch { /* not JSON */ }
      return sendJson(res, upstream.status === 403 ? 403 : 502, {
        error: detail || `Finance A/R returned HTTP ${upstream.status}.`
      });
    }
    if (action === 'review') {
      const buf = Buffer.from(await upstream.arrayBuffer());
      return sendJson(res, 200, {
        filename: `student_master_sync_${workspace}.xlsx`,
        file_base64: buf.toString('base64')
      });
    }
    return sendJson(res, 200, await upstream.json());
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    return sendJson(res, 504, { error: isAbort ? 'Finance A/R took too long to answer.' : 'Finance A/R is unavailable.' });
  } finally {
    clearTimeout(timeoutId);
  }
}
