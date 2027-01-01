// @vitest-environment jsdom
// The Missing Imports item in the morning checklist, and its window.
import { beforeAll, beforeEach, expect, test, vi } from 'vitest';
import fs from 'fs';
import path from 'path';

const html = fs.readFileSync(path.resolve(__dirname, '../index.html'), 'utf8');
const h = vi.hoisted(() => ({ rpc: null, calls: [], saveResult: null }));

vi.mock('../supabase.js', () => {
    const from = () => {
        const q = {};
        for (const m of ['select', 'eq', 'in', 'neq', 'gt', 'gte', 'lt', 'lte', 'is', 'not', 'ilike', 'like', 'order', 'limit', 'range', 'maybeSingle', 'single', 'or', 'insert', 'update', 'upsert', 'delete']) q[m] = () => q;
        q.then = (ok, bad) => Promise.resolve({ data: [], count: 0, error: null }).then(ok, bad);
        return q;
    };
    return {
        supabase: {
            isTurso: true,
            from,
            rpc: (fn, args) => {
                h.calls.push({ fn, args });
                return h.rpc ? h.rpc(fn, args) : Promise.resolve({ data: null, error: null });
            },
            channel() { const c = { on: () => c, subscribe: () => c }; return c; },
            removeChannel() {},
            auth: { getSession: async () => ({ data: { session: null } }), onAuthStateChange() {}, signOut: async () => {} },
            notifications: { list: async () => ({ data: null, error: null }) },
            bmImports: {
                getContext: async () => ({ data: null }),
                history: async () => ({ data: { imports: [] }, error: null }),
                save: async () => ({ data: { added: 0, updated: 0, same: 0, kept: 0 }, error: null }),
                previewUndo: async () => ({ data: { references: [], delete_count: 1, restore_count: 0, kept: [] }, error: null }),
                undo: async () => ({ data: { delete_count: 0, restore_count: 0, kept: [] }, error: null })
            },
            ar: {
                getPaymentsSummary: async () => ({ data: null }),
                getPostingStatus: async () => ({ data: { available: false } }),
                getStudent360: async () => ({ data: null })
            }
        }
    };
});

const tick = (ms = 30) => new Promise(r => setTimeout(r, ms));
const el = id => document.getElementById(id);
const pill = () => document.querySelector('[data-checklist-action="missing_imports"]');
const shown = () => el('checklist-missing-imports-val').textContent;
const body = () => el('missing-imports-body');
const answer = data => () => Promise.resolve({ data, error: null });
const missing = {
    bm_checked: true,
    fawry: [{ day: '2026-12-14', bank: 'NUADCB136' }, { day: '2026-12-15', bank: 'NUADIB64' }],
    bm: [
        { account: '0999', kind: 'gap', from: '2026-12-06', to: '2026-12-09' },
        { account: '0999', kind: 'late', from: '2026-12-20', to: null }
    ],
    checked: [{ day: '2026-12-11', bank: 'NUADIB64', user_email: '<img src=x>', created_at: '2026-12-13T08:00:00Z' }]
};
const nothing = { bm_checked: true, fawry: [], bm: [], checked: [] };
let App;

beforeAll(async () => {
    document.documentElement.innerHTML = html;
    ({ App } = await import('../app.js'));
}, 30000);

beforeEach(() => {
    document.documentElement.innerHTML = html;
    Object.assign(h, { rpc: null, calls: [] });
    sessionStorage.clear();
    localStorage.clear();
    location.hash = '';
});

async function startApp(role = 'operator') {
    const app = new App();
    await tick();
    app.currentUser = { id: 1, email: `${role}@nu.edu.eg`, role, paymentsRole: role };
    app.userRole = role;
    window.customConfirm = async () => true;
    h.calls = [];
    return app;
}

async function openWindow(data = missing, role = 'operator') {
    const app = await startApp(role);
    h.rpc = answer(data);
    await app.loadMissingImports();
    pill().click();
    return app;
}

test('shows the number to check', async () => {
    const app = await startApp();
    h.rpc = answer(missing);
    await app.loadMissingImports();
    expect(shown()).toBe('4 to check');
    expect(pill().classList.contains('is-warn')).toBe(true);
    h.rpc = answer(nothing);
    await app.loadMissingImports();
    expect(shown()).toBe('None missing ✓');
    expect(pill().classList.contains('is-ok')).toBe(true);
    expect(pill().classList.contains('is-warn')).toBe(false);
});

test.each([
    ['an error', () => Promise.resolve({ data: null, error: { message: 'down' } })],
    ['a lost connection', () => Promise.reject(new Error('offline'))],
    ['an answer without the lists', answer({ unmapped_fawry_count: 1 })]
])('a failed check never says none missing: %s', async (_name, rpc) => {
    const app = await startApp();
    h.rpc = answer(nothing);
    await app.loadMissingImports();
    h.rpc = rpc;
    await app.loadMissingImports();
    expect(shown()).toBe('Not available');
    expect(pill().classList.contains('is-ok')).toBe(false);
    expect(pill().classList.contains('is-loading')).toBe(false);
    pill().click();
    expect(body().textContent).toContain('The imports could not be checked.');
    h.rpc = answer(missing);
    body().querySelector('[data-missing-retry]').click();
    await tick();
    expect(body().textContent).toContain('Mon 14 Dec 2026');
});

test('says it is checking until the answer arrives, also when trying again', async () => {
    const app = await startApp();
    const waiting = [];
    h.rpc = () => new Promise(resolve => waiting.push(resolve));
    const first = app.loadMissingImports();
    pill().click();
    expect(body().textContent).toContain('Checking…');
    expect(body().textContent).not.toContain('could not be checked');
    waiting[0]({ data: null, error: { message: 'down' } });
    await first;
    expect(body().textContent).toContain('The imports could not be checked.');

    body().querySelector('[data-missing-retry]').click();
    expect(body().textContent).toContain('Checking…');
    waiting[1]({ data: missing, error: null });
    await tick();
    expect(body().textContent).toContain('Mon 14 Dec 2026');

    void app.loadMissingImports();
    expect(body().textContent).toContain('Mon 14 Dec 2026');
});

test('a slow check does not hold up the other items', async () => {
    const app = await startApp();
    h.rpc = fn => (fn === 'get_missing_imports' ? new Promise(() => {}) : Promise.resolve({ data: { erp_ready_count: 9 }, error: null }));
    await app.loadMorningChecklist();
    expect(h.calls.map(c => c.fn)).toContain('get_missing_imports');
    expect(el('checklist-erp-val').textContent).toBe('9 ready');
});

test('old answers are dropped', async () => {
    const app = await startApp();
    const waiting = [];
    h.rpc = () => new Promise(resolve => waiting.push(data => resolve({ data, error: null })));
    const loads = [app.loadMissingImports(), app.loadMissingImports()];
    waiting[1](missing);
    waiting[0](nothing);
    await Promise.all(loads);
    expect(shown()).toBe('4 to check');

    const late = app.loadMissingImports();
    app.currentUser = { id: 2, email: 'other@nu.edu.eg', role: 'viewer' };
    waiting[2](nothing);
    await late;
    expect(shown()).not.toBe('None missing ✓');
});

test('the window lists everything, with text from the server escaped', async () => {
    await openWindow();
    expect(el('modal-missing-imports').classList.contains('hidden')).toBe(false);
    const text = body().textContent.replace(/\s+/g, ' ');
    for (const part of [
        'Missing Fawry days', 'Mon 14 Dec 2026', 'NUADCB136', 'No payments, checked', 'Import Fawry file',
        'Marked as checked (last 90 days)', 'Fri 11 Dec 2026', 'by <img src=x>, 13 Dec 2026', 'Undo',
        'Missing Banque Misr statements', 'Account …0999', '6 Dec 2026 to 9 Dec 2026',
        'The balance changed between two statements, or is unknown', 'since 20 Dec 2026', 'No newer statement imported', 'Import statement'
    ]) expect(text).toContain(part);
    expect(body().querySelector('img')).toBeNull();
});

test('the window says when nothing is missing', async () => {
    await openWindow(nothing);
    expect(body().textContent).toContain('Nothing is missing.');
});

test('never says none missing when Banque Misr could not be checked', async () => {
    await openWindow({ ...nothing, bm_checked: false });
    expect(shown()).toBe('Banque Misr not checked');
    expect(pill().classList.contains('is-ok')).toBe(false);
    expect(body().textContent).toContain('Banque Misr is not checked yet, because no statement was saved with its dates.');
    expect(body().textContent).not.toContain('Nothing is missing.');
});

test('shows two statements whose balances do not match', async () => {
    await openWindow({ ...nothing, bm: [{ account: '0999', kind: 'balance', from: '2026-12-15', to: '2026-12-16' }] });
    expect(shown()).toBe('1 to check');
    expect(body().textContent).toContain('15 Dec 2026 to 16 Dec 2026');
    expect(body().textContent).toContain('One statement does not open with the balance the other closed with');
});

test('marking and undoing send one request each and load the list again', async () => {
    await openWindow();
    for (const [selector, p_day, p_bank, p_checked] of [
        ['[data-check-day="2026-12-14|NUADCB136"]', '2026-12-14', 'NUADCB136', true],
        ['[data-uncheck-day="2026-12-11|NUADIB64"]', '2026-12-11', 'NUADIB64', false]
    ]) {
        h.calls = [];
        const btn = body().querySelector(selector);
        btn.click();
        btn.click();
        await tick();
        expect(h.calls).toEqual([{ fn: 'set_import_day_check', args: { p_day, p_bank, p_checked } }, { fn: 'get_missing_imports', args: undefined }]);
    }
});

test('a refused mark shows why, and the button works again', async () => {
    await openWindow();
    h.rpc = fn => Promise.resolve(fn === 'set_import_day_check' ? { data: null, error: { message: 'Payments were already imported for this day.' } } : { data: missing, error: null });
    body().querySelector('[data-check-day]').click();
    await tick();
    expect(el('toast-container').textContent).toContain('Payments were already imported for this day.');
    expect(body().querySelector('[data-check-day]').disabled).toBe(false);
});

test('viewers see the list but no buttons', async () => {
    await openWindow(missing, 'viewer');
    expect(body().textContent).toContain('Mon 14 Dec 2026');
    expect(body().querySelector('[data-check-day], [data-uncheck-day], [data-missing-import]')).toBeNull();
});

test.each([['fawry', 'transactions', 'modal-import'], ['bm', 'foreign-transactions', 'modal-foreign-import']])('the %s import button opens its import window', async (kind, tab, modal) => {
    await openWindow();
    body().querySelector(`[data-missing-import="${kind}"]`).click();
    await tick();
    expect(el('modal-missing-imports').classList.contains('hidden')).toBe(true);
    expect(document.querySelector(`.nav-link[data-tab="${tab}"]`).classList.contains('active')).toBe(true);
    expect(el(modal).classList.contains('hidden')).toBe(false);
});

test('the Dashboard reloads after a statement import and after its undo', async () => {
    const app = await startApp('admin');
    app.loadForeignTransactions = async () => {};
    app._renderBmHistory = () => {};
    app.markTabLoaded('dashboard');
    expect(app.shouldReloadTab('dashboard')).toBe(false);
    app.pendingForeignExtraction = { checks: { errors: [] }, plan: { items: [] }, statements: [], confirmed: new Set() };
    await app.savePendingForeignDeposits();
    expect(app.shouldReloadTab('dashboard')).toBe(true);
    app.markTabLoaded('dashboard');
    await app.undoBmImport('x');
    expect(app.shouldReloadTab('dashboard')).toBe(true);
});
