// What Finance A/R knows about payments in this app, for anyone with A/R access:
//   action "posting-status": for up to 200 Fawry / BM references, is each one posted in A/R
//   action "summary":        per A/R module, payments waiting to be posted and the last daily check
// Forwarded with a short-lived bridge token; A/R decides what the user may see.
import { getDb, readJsonBody, sendJson } from './_lib/db.js';
import { createBridgeToken, getAuthUser } from './_lib/auth.js';
import { getCached, setCached } from './_lib/cache.js';
import { roleLevel } from './_lib/rbac.js';

export const BRIDGE_STATUS_PURPOSE = 'fawry-bridge-status';
export const MAX_STATUS_REFS = 200;
const UPSTREAM_TIMEOUT_MS = 8000;
const AR_SUMMARY_CACHE_TTL_MS = 90000;

function arBaseUrl() {
  return String(process.env.AR_API_URL || process.env.AR_APP_URL || 'https://finance-a-r.vercel.app')
    .trim()
    .replace(/\/+$/, '');
}

function cleanRefs(list) {
  if (!Array.isArray(list)) return [];
  const out = new Set();
  for (const r of list) {
    const ref = String(r ?? '').trim();
    if (ref && ref.length <= 64) out.add(ref);
  }
  return [...out];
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
  if (roleLevel(user.ar_role || user.role) < 1) {
    return sendJson(res, 403, { error: 'Your account does not have Finance A/R access.' });
  }

  const body = await readJsonBody(req).catch(() => ({}));
  const action = String(body?.action || '').trim();
  let request;
  let summaryCacheKey = null;
  if (action === 'posting-status') {
    const fawryRefs = cleanRefs(body?.fawry_refs);
    const bmRefs = cleanRefs(body?.bm_refs);
    if (fawryRefs.length + bmRefs.length === 0) return sendJson(res, 200, { fawry: {}, bm: {}, workspaces: [], workspace_errors: [] });
    if (fawryRefs.length + bmRefs.length > MAX_STATUS_REFS) {
      return sendJson(res, 413, { error: `Ask for at most ${MAX_STATUS_REFS} references at a time.` });
    }
    request = {
      url: `${arBaseUrl()}/api/payments-status/posting-status`,
      method: 'POST',
      body: JSON.stringify({ fawry_refs: fawryRefs, bm_refs: bmRefs })
    };
  } else if (action === 'summary') {
    summaryCacheKey = `ar-summary:${user.email}:${user.ar_role || ''}:${user.pg_role || ''}:${user.ug_role || ''}`;
    const cachedSummary = getCached(summaryCacheKey);
    if (cachedSummary) return sendJson(res, 200, cachedSummary);
    request = { url: `${arBaseUrl()}/api/payments-status/summary`, method: 'GET' };
  } else {
    return sendJson(res, 400, { error: 'Unknown action.' });
  }

  const headers = {
    Accept: 'application/json',
    'X-Fawry-Bridge-Token': createBridgeToken(
      { id: user.id, email: user.email, tokenVersion: user.tokenVersion },
      BRIDGE_STATUS_PURPOSE,
      60
    )
  };
  if (request.body) headers['Content-Type'] = 'application/json';
  const originSecret = String(process.env.AR_ORIGIN_SECRET || '').trim();
  if (originSecret) headers['X-Origin-Secret'] = originSecret;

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
      // 200 with available:false so the page can show "A/R unavailable" without a console error.
      return sendJson(res, upstream.status === 403 ? 403 : 200, {
        available: false,
        error: detail || `Finance A/R returned HTTP ${upstream.status}.`
      });
    }
    const payload = { available: true, ...(await upstream.json()) };
    if (summaryCacheKey) setCached(summaryCacheKey, payload, AR_SUMMARY_CACHE_TTL_MS);
    return sendJson(res, 200, payload);
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    return sendJson(res, 200, {
      available: false,
      error: isAbort ? 'Finance A/R request timed out.' : 'Finance A/R is unavailable.'
    });
  } finally {
    clearTimeout(timeoutId);
  }
}
