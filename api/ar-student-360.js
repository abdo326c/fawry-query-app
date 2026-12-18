import { getDb, readJsonBody, sendJson } from './_lib/db.js';
import { createBridgeToken, getAuthUser } from './_lib/auth.js';
import { roleLevel } from './_lib/rbac.js';

function resolveStudentIdFromReq(req, body) {
  const fromQuery =
    req?.query?.student_id ??
    (() => {
      try {
        return new URL(String(req?.url || ''), 'http://localhost').searchParams.get('student_id');
      } catch {
        return null;
      }
    })();
  const raw = fromQuery ?? body?.student_id ?? '';
  return String(raw).trim();
}

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  res.setHeader('Cache-Control', 'no-store');

  const db = getDb();
  const user = await getAuthUser(req, db);
  if (!user || !user.isActive || user.role === 'none' || user.role === 'deactivated') {
    return sendJson(res, 401, { error: 'Authentication required.' });
  }

  if (roleLevel(user.ar_role || user.role) < 1) {
    return sendJson(res, 403, {
      error: 'Your account does not have Finance A/R access.'
    });
  }

  const body = req.method === 'POST' ? await readJsonBody(req).catch(() => ({})) : {};
  const sid = resolveStudentIdFromReq(req, body);
  if (!/^\d{1,12}$/.test(sid)) {
    return sendJson(res, 400, { error: 'Valid numeric student_id is required.' });
  }

  const arBaseUrl = String(
    process.env.AR_API_URL || process.env.AR_APP_URL || 'https://finance-a-r.vercel.app'
  )
    .trim()
    .replace(/\/+$/, '');

  const bridgeToken = createBridgeToken({
    id: user.id,
    email: user.email,
    tokenVersion: user.tokenVersion
  });

  const headers = {
    Accept: 'application/json',
    'X-Fawry-Bridge-Token': bridgeToken
  };
  const originSecret = String(process.env.AR_ORIGIN_SECRET || '').trim();
  if (originSecret) {
    headers['X-Origin-Secret'] = originSecret;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);
  try {
    const upstream = await fetch(`${arBaseUrl}/api/explorer/student-360/${encodeURIComponent(sid)}`, {
      method: 'GET',
      headers,
      signal: controller.signal
    });
    if (!upstream.ok) {
      return sendJson(res, 200, {
        available: false,
        student_id: Number(sid),
        status: upstream.status,
        error: `Finance A/R returned HTTP ${upstream.status}`
      });
    }
    const payload = await upstream.json();
    if (!payload || typeof payload !== 'object') {
      return sendJson(res, 200, {
        available: false,
        student_id: Number(sid),
        error: 'Invalid Finance A/R response.'
      });
    }
    return sendJson(res, 200, {
      available: true,
      ...payload
    });
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    // Driver / network messages can name internal hosts: log them, show a fixed message.
    if (!isAbort) console.error('[ar-student-360] Finance A/R request failed:', err?.message || err);
    return sendJson(res, 200, {
      available: false,
      student_id: Number(sid),
      error: isAbort ? 'Finance A/R request timed out.' : 'Finance A/R unavailable.'
    });
  } finally {
    clearTimeout(timeoutId);
  }
}
