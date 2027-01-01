// Turso + Vercel API client adapter implementing the Supabase JS client interface.
// Keeps all existing frontend queries (.from, .rpc, .auth) working without rewriting every module.

const LEGACY_TOKEN_STORAGE_KEY = 'fawry_turso_token';
const isTestEnv = Boolean(
  typeof globalThis !== 'undefined' &&
  globalThis.process?.env &&
  (globalThis.process.env.VITEST || globalThis.process.env.NODE_ENV === 'test')
);
let _testMemoryToken = null;

// Scrub any previously stored browser JWT so session auth relies strictly on HttpOnly cookies.
try {
  if (typeof localStorage !== 'undefined') {
    localStorage.removeItem(LEGACY_TOKEN_STORAGE_KEY);
  }
} catch {
  /* ignore storage errors */
}

function getApiBase() {
  if (typeof window !== 'undefined' && window.__FAWRY_API_BASE__) {
    return String(window.__FAWRY_API_BASE__).replace(/\/+$/, '');
  }
  return '';
}

function getTestToken() {
  return isTestEnv ? _testMemoryToken : null;
}

function setTestToken(token) {
  if (isTestEnv) {
    _testMemoryToken = token || null;
  }
}

const RETRY_DELAYS_MS = [200, 600, 1400];
const TRANSIENT_HTTP_STATUSES = new Set([429, 502, 503, 504]);
const TRANSIENT_MSG_RE = /locked|busy|timeout|econnreset|fetch failed/i;
// For writes, only retry when the server certainly did NOT apply the request: rate-limited /
// unavailable before running it, or SQLite refused the write because the database was locked.
// A dropped connection, a gateway timeout (502/504) or a "timeout" error may come AFTER the
// write committed, and re-sending it would insert audit rows, settlement runs or payments twice.
const WRITE_SAFE_HTTP_STATUSES = new Set([429, 503]);
const WRITE_SAFE_MSG_RE = /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i;
const READ_ONLY_RPCS = new Set([
  'get_app_bootstrap', 'list_export_templates',
  'get_dashboard_pivot', 'get_dashboard_pivot_by', 'get_dashboard_summary',
  'get_distinct_transaction_values', 'get_keyset_bounds', 'get_unresolved_tx_count',
  'get_student_master_version', 'get_database_storage_stats', 'detect_double_payments',
  'get_operational_checklist', 'get_missing_imports', 'get_dashboard_days', 'get_period_close_readiness', 'detect_fawry_duplicates',
  'preview_program_cleanup'
]);

export function isIdempotentRequest(path, payload) {
  if (String(path).endsWith('/api/query')) return String(payload?.operation || 'select').toLowerCase() === 'select';
  if (String(path).endsWith('/api/rpc')) return READ_ONLY_RPCS.has(payload?.fn);
  if (String(path).endsWith('/api/auth')) return payload?.action === 'session';
  if (String(path).endsWith('/api/ar-student-360')) return true;
  if (String(path).endsWith('/api/bm-imports')) return ['context', 'history', 'undo-preview'].includes(payload?.action);
  if (String(path).endsWith('/api/ar-student-sync')) return payload?.action === 'check' || payload?.action === 'review';
  return false;
}

let onServerError = null;

async function apiFetch(path, payload) {
  const idempotent = isIdempotentRequest(path, payload);
  const headers = {
    'Content-Type': 'application/json',
    'X-Fawry-Client': '1'
  };
  if (isTestEnv) {
    const token = getTestToken();
    if (token) headers.Authorization = `Bearer ${token}`;
  } else {
    headers['X-Fawry-Cookie-Auth'] = '1';
  }

  const url = `${getApiBase()}${path}`;
  const body = JSON.stringify(payload || {});
  const fetchOpts = isTestEnv
    ? { method: 'POST', headers, body }
    : { method: 'POST', headers, body, credentials: 'same-origin' };
  const maxAttempts = 1 + RETRY_DELAYS_MS.length;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let res;
    try {
      res = await fetch(url, fetchOpts);
    } catch (networkErr) {
      if (idempotent && attempt < RETRY_DELAYS_MS.length) {
        const jitter = Math.floor(Math.random() * 80);
        await new Promise(r => setTimeout(r, RETRY_DELAYS_MS[attempt] + jitter));
        continue;
      }
      return { data: null, count: null, error: { message: networkErr?.message || 'Network request failed', status: 0 } };
    }

    let json = {};
    try {
      json = await res.json();
    } catch {
      json = { error: `HTTP ${res.status}` };
    }

    if (res.ok) {
      return { data: json.data ?? null, count: json.count ?? null, error: null, _raw: json };
    }

    const errMsg = json.error || `HTTP ${res.status}`;
    // A 429 from /api/auth is the login lockout (minutes, not milliseconds): never auto-retry it.
    const isAuthLockout = res.status === 429 && String(path).endsWith('/api/auth');
    const shouldRetry = !isAuthLockout && attempt < RETRY_DELAYS_MS.length && (idempotent
      ? (TRANSIENT_HTTP_STATUSES.has(res.status) || (res.status === 500 && TRANSIENT_MSG_RE.test(errMsg)))
      : (WRITE_SAFE_HTTP_STATUSES.has(res.status) || (res.status === 500 && WRITE_SAFE_MSG_RE.test(errMsg))));
    if (shouldRetry) {
      const jitter = Math.floor(Math.random() * 80);
      await new Promise(r => setTimeout(r, RETRY_DELAYS_MS[attempt] + jitter));
      continue;
    }

    // 503 is "busy, try again", not a fault.
    if (res.status >= 500 && res.status !== 503) onServerError?.({ path, what: payload?.fn || payload?.table || payload?.action || '', status: res.status });
    return { data: null, count: null, error: { message: errMsg, status: res.status } };
  }

  return { data: null, count: null, error: { message: 'Request failed after retries', status: 500 } };
}

class TursoQueryBuilder {
  constructor(table) {
    this._payload = {
      table,
      operation: 'select',
      columns: '*',
      filters: [],
      orders: [],
      limit: null,
      range: null,
      count: null,
      head: false,
      single: false,
      maybeSingle: false,
      returning: null,
      values: null,
      onConflict: null,
      ignoreDuplicates: false
    };
  }

  select(columns = '*', opts = {}) {
    if (this._payload.operation === 'select') {
      this._payload.columns = columns || '*';
      if (opts?.count) this._payload.count = opts.count;
      if (opts?.head) this._payload.head = true;
      // Totals over the whole filter, returned as `sums` (needs count: 'exact').
      if (Array.isArray(opts?.sum) && opts.sum.length > 0) this._payload.sum = opts.sum;
    } else {
      // Chained .select() after insert/upsert/update/delete
      this._payload.returning = columns || '*';
    }
    return this;
  }

  insert(values) {
    this._payload.operation = 'insert';
    this._payload.values = values;
    return this;
  }

  upsert(values, opts = {}) {
    this._payload.operation = 'upsert';
    this._payload.values = values;
    if (opts?.onConflict) this._payload.onConflict = opts.onConflict;
    if (opts?.ignoreDuplicates) this._payload.ignoreDuplicates = true;
    return this;
  }

  update(values) {
    this._payload.operation = 'update';
    this._payload.values = values;
    return this;
  }

  delete() {
    this._payload.operation = 'delete';
    return this;
  }

  eq(column, value) { this._payload.filters.push({ op: 'eq', column, value }); return this; }
  neq(column, value) { this._payload.filters.push({ op: 'neq', column, value }); return this; }
  gt(column, value) { this._payload.filters.push({ op: 'gt', column, value }); return this; }
  gte(column, value) { this._payload.filters.push({ op: 'gte', column, value }); return this; }
  lt(column, value) { this._payload.filters.push({ op: 'lt', column, value }); return this; }
  lte(column, value) { this._payload.filters.push({ op: 'lte', column, value }); return this; }
  like(column, value) { this._payload.filters.push({ op: 'like', column, value }); return this; }
  ilike(column, value) { this._payload.filters.push({ op: 'ilike', column, value }); return this; }
  is(column, value) { this._payload.filters.push({ op: 'is', column, value }); return this; }
  in(column, value) { this._payload.filters.push({ op: 'in', column, value }); return this; }
  not(column, innerOp, value) { this._payload.filters.push({ op: 'not', column, innerOp, value }); return this; }
  or(expr) { this._payload.filters.push({ op: 'or', value: expr }); return this; }

  order(column, opts = {}) {
    this._payload.orders.push({
      column,
      ascending: opts?.ascending !== false,
      nullsFirst: opts?.nullsFirst
    });
    return this;
  }

  limit(n) { this._payload.limit = n; return this; }
  range(from, to) { this._payload.range = { from, to }; return this; }
  single() { this._payload.single = true; return this; }
  maybeSingle() { this._payload.maybeSingle = true; return this; }

  async _exec() {
    const res = await apiFetch('/api/query', this._payload);
    return { data: res.data, count: res.count, sums: res._raw?.sums ?? null, error: res.error };
  }

  then(resolve, reject) {
    return this._exec().then(resolve, reject);
  }
}

const authListeners = new Set();

function notifyAuth(event, session) {
  for (const cb of authListeners) {
    try {
      cb(event, session);
    } catch {
      /* ignore listener errors */
    }
  }
}

export const supabase = {
  isTurso: true,

  from(table) {
    return new TursoQueryBuilder(table);
  },

  async rpc(fn, args = {}) {
    const res = await apiFetch('/api/rpc', { fn, args });
    return { data: res.data, error: res.error };
  },

  auth: {
    async getSession() {
      if (isTestEnv && !getTestToken()) return { data: { session: null }, error: null };
      const res = await apiFetch('/api/auth', { action: 'session' });
      if (res.error) {
        return { data: { session: null }, error: res.error };
      }
      const session = res._raw?.session || null;
      if (!session) setTestToken(null);
      return { data: { session }, error: null };
    },

    async signInWithPassword({ email, password }) {
      const res = await apiFetch('/api/auth', { action: 'login', email, password });
      if (res.error) {
        return { data: { session: null, user: null }, error: res.error };
      }
      const session = res._raw?.session || null;
      if (session?.access_token) {
        setTestToken(session.access_token);
      }
      if (session) {
        notifyAuth('SIGNED_IN', session);
      }
      return { data: { session, user: session?.user || null }, error: null };
    },

    async signOut() {
      // Tell the server first so it bumps token_version and clears the HttpOnly cookie.
      // Local sign-out completes even if the request fails.
      try {
        if (!isTestEnv || getTestToken()) {
          await apiFetch('/api/auth', { action: 'logout' });
        }
      } catch {
        /* ignore network errors: the session is dropped locally below */
      }
      setTestToken(null);
      notifyAuth('SIGNED_OUT', null);
      return { error: null };
    },

    async adminCreateUser({ email, password, role, payments_role, pg_role, ug_role, ar_role }) {
      const payload = { action: 'admin_create_user', email, password, role };
      if (payments_role !== undefined && payments_role !== null) payload.payments_role = payments_role;
      if (pg_role !== undefined && pg_role !== null) payload.pg_role = pg_role;
      if (ug_role !== undefined && ug_role !== null) payload.ug_role = ug_role;
      if (ar_role !== undefined && ar_role !== null) payload.ar_role = ar_role;
      const res = await apiFetch('/api/auth', payload);
      return { data: res._raw || null, error: res.error };
    },

    async adminResetPassword({ email, newPassword }) {
      const res = await apiFetch('/api/auth', { action: 'admin_reset_password', email, newPassword });
      return { data: res._raw || null, error: res.error };
    },

    async changePassword({ currentPassword, newPassword }) {
      const res = await apiFetch('/api/auth', { action: 'change_password', currentPassword, newPassword });
      // Changing the password revokes every existing token; the server sets a new HttpOnly cookie.
      const newToken = res._raw?.session?.access_token;
      if (!res.error && newToken) setTestToken(newToken);
      return { data: res._raw || null, error: res.error };
    },

    async requestPasswordReset(email) {
      const res = await apiFetch('/api/auth', { action: 'forgot_password', email });
      return { data: res._raw || null, error: res.error };
    },

    async confirmPasswordReset({ token, newPassword }) {
      const res = await apiFetch('/api/auth', { action: 'reset_password', token, newPassword });
      return { data: res._raw || null, error: res.error };
    },

    async issueSsoTicket(target = 'ar') {
      const res = await apiFetch('/api/auth', { action: 'sso_issue', target });
      return { data: res._raw || null, error: res.error };
    },

    /** Whose handoff ticket this is, without using it up (see app.js: ask before switching accounts). */
    async peekSsoTicket(ticket) {
      const res = await apiFetch('/api/auth', { action: 'sso_peek', ticket });
      if (res.error) return { data: null, error: res.error };
      return { data: { email: res._raw?.email || null }, error: null };
    },

    async exchangeSsoTicket(ticket) {
      const res = await apiFetch('/api/auth', { action: 'sso_exchange', ticket });
      if (res.error) {
        return { data: { session: null, user: null }, error: res.error };
      }
      const session = res._raw?.session || null;
      if (session?.access_token) {
        setTestToken(session.access_token);
      }
      if (session) {
        notifyAuth('SIGNED_IN', session);
      }
      return { data: { session, user: session?.user || null }, error: null };
    },

    onAuthStateChange(callback) {
      if (typeof callback === 'function') authListeners.add(callback);
      return {
        data: {
          subscription: {
            unsubscribe() {
              authListeners.delete(callback);
            }
          }
        }
      };
    }
  },

  // Lightweight stub for realtime channel (Turso uses request/response HTTP)
  channel() {
    const ch = {
      on() { return ch; },
      subscribe() { return ch; }
    };
    return ch;
  },

  removeChannel() {
    return Promise.resolve('ok');
  },

  /** Banque Misr statement imports: preview data, save, history and undo (api/bm-imports.js). */
  bmImports: Object.fromEntries(Object.entries({
    getContext: 'context', save: 'save', history: 'history', previewUndo: 'undo-preview', undo: 'undo'
  }).map(([name, action]) => [name, async (args = {}) => {
    const res = await apiFetch('/api/bm-imports', { ...args, action });
    return { data: res.error ? null : res._raw, error: res.error };
  }])),

  /** listener({ path, what, status }) is told about every request the server failed on. */
  setServerErrorListener(listener) {
    onServerError = listener;
  },

  /** One scrubbed error report (error-reports.js). A failure here is ignored. */
  async reportClientError(report) {
    await fetch(`${getApiBase()}/api/client-errors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fawry-Client': '1' },
      body: JSON.stringify(report),
      credentials: 'same-origin',
      keepalive: true
    }).catch(() => {});
  },

  /** Shared notification center (also shown in Finance A/R). */
  notifications: {
    async list({ limit = 20, beforeId = null } = {}) {
      const res = await apiFetch('/api/notifications', { action: 'list', limit, before_id: beforeId });
      if (res.error) return { data: null, error: res.error };
      return { data: res._raw || null, error: null };
    },
    async markSeen(upToId) {
      const res = await apiFetch('/api/notifications', { action: 'mark-seen', up_to_id: upToId });
      return { data: res._raw || null, error: res.error };
    }
  },

  ar: {
    async getStudent360(studentId) {
      const sid = String(studentId || '').trim();
      if (!/^\d{1,12}$/.test(sid)) {
        return { data: { available: false, error: 'Non-numeric student ID' }, error: null };
      }
      const res = await apiFetch('/api/ar-student-360', { student_id: sid });
      if (res.error) {
        return { data: { available: false, error: res.error.message }, error: res.error };
      }
      return { data: res._raw || { available: false }, error: null };
    },

    /** Is each Fawry (and BM) reference posted in Finance A/R? Up to 200 at a time. */
    async getPostingStatus(fawryRefs = [], bmRefs = []) {
      const res = await apiFetch('/api/ar-payments-status', { action: 'posting-status', fawry_refs: fawryRefs, bm_refs: bmRefs });
      if (res.error) return { data: { available: false, error: res.error.message }, error: res.error };
      return { data: res._raw || { available: false }, error: null };
    },

    /** Per A/R module: payments waiting to be posted and the last automatic daily check. */
    async getPaymentsSummary() {
      const res = await apiFetch('/api/ar-payments-status', { action: 'summary' });
      if (res.error) return { data: { available: false, error: res.error.message }, error: res.error };
      return { data: res._raw || { available: false }, error: null };
    },

    /** Admin Student Data Sync, run by Finance A/R: action is 'check', 'review' or 'apply'. */
    async studentSync(action, workspace = 'all', confirm = false) {
      const res = await apiFetch('/api/ar-student-sync', { action, workspace, confirm: confirm === true });
      if (res.error) return { data: null, error: res.error };
      return { data: res._raw || null, error: null };
    }
  }
};
