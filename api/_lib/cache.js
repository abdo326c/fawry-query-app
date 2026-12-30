/**
 * Lightweight bounded in-memory TTL cache for warm Vercel serverless lambdas.
 * Automatically disabled in tests and local SQLite databases so tests always
 * hit the database directly and never observe stale cross-test state.
 */
const MAX_CACHE_ENTRIES = 64;
const _store = new Map();

export function isRemoteTursoCacheEnabled() {
  const url = String(process.env.TURSO_DATABASE_URL || '').trim();
  const isRemote = url.startsWith('libsql://') || url.startsWith('https://');
  return isRemote && !process.env.VITEST && process.env.NODE_ENV !== 'test';
}

export function getCached(key) {
  if (!isRemoteTursoCacheEnabled()) return null;
  const entry = _store.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    _store.delete(key);
    return null;
  }
  // Refresh insertion order for simple LRU eviction
  _store.delete(key);
  _store.set(key, entry);
  return entry.value;
}

export function setCached(key, value, ttlMs) {
  if (!isRemoteTursoCacheEnabled()) return;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) return;
  if (_store.has(key)) _store.delete(key);
  if (_store.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = _store.keys().next().value;
    if (oldestKey !== undefined) _store.delete(oldestKey);
  }
  _store.set(key, { value, expiresAt: Date.now() + ttlMs });
}

export function invalidateReadCache(prefix = null) {
  if (!prefix) {
    _store.clear();
    return;
  }
  for (const key of _store.keys()) {
    if (String(key).startsWith(prefix)) _store.delete(key);
  }
}
