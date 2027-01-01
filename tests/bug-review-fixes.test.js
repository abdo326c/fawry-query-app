// @vitest-environment jsdom
// Regression tests for the January 2027 code review: link IDs, password reset, Banque Misr fixes
// and Auto-Match, dashboard freshness, sign-out, pinned views, search and exports.
import { beforeAll, beforeEach, expect, test, vi } from 'vitest';
import fs from 'fs';
import path from 'path';

const html = fs.readFileSync(path.resolve(__dirname, '../index.html'), 'utf8');

const h = vi.hoisted(() => ({
    auth: [], or: [], writes: [], tables: {}, rpc: null, session: null, ar: null, arCalls: 0, exported: [], upsertError: null
}));

vi.mock('../supabase.js', () => {
    const from = (table) => {
        const q = {};
        let result = null;
        for (const m of ['select', 'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'is', 'not', 'ilike', 'like', 'order', 'limit', 'range', 'maybeSingle', 'single']) q[m] = () => q;
        q.or = (expr) => { h.or.push([table, expr]); return q; };
        for (const op of ['insert', 'update', 'upsert', 'delete']) {
            q[op] = (values) => {
                h.writes.push({ table, op, values });
                result = { data: null, error: op === 'upsert' ? h.upsertError : null };
                return q;
            };
        }
        q.then = (ok, bad) => Promise.resolve(result || { data: h.tables[table] || [], count: (h.tables[table] || []).length, sums: { item_price: 0 }, error: null }).then(ok, bad);
        return q;
    };
    return {
        supabase: {
            isTurso: true,
            from,
            rpc: (fn, args) => Promise.resolve(h.rpc ? h.rpc(fn, args) : { data: null, error: null }),
            channel() { const c = { on: () => c, subscribe: () => c }; return c; },
            removeChannel() {},
            auth: {
                getSession: async () => ({ data: { session: h.session } }),
                onAuthStateChange: cb => { h.auth.push(cb); },
                signOut: async () => { h.auth.forEach(cb => cb('SIGNED_OUT', null)); },
                confirmPasswordReset: vi.fn(async () => ({ data: {}, error: null }))
            },
            notifications: { list: async () => ({ data: null, error: null }) },
            bmImports: { getContext: async () => ({ data: null }) },
            ar: {
                getPaymentsSummary: async () => { h.arCalls++; return { data: h.ar }; },
                getPostingStatus: async () => ({ data: { available: false } }),
                getStudent360: async () => ({ data: null })
            }
        }
    };
});

const tick = (ms = 30) => new Promise(r => setTimeout(r, ms));
const el = id => document.getElementById(id);
const user = (id, role) => ({ id, email: `${role}@nu.edu.eg`, role, paymentsRole: role, arRole: role, ar_role: role });
let App, rules, utils, matcher, supabase;

beforeAll(async () => {
    document.documentElement.innerHTML = html;
    ({ App } = await import('../app.js'));
    rules = await import('../rules.js');
    utils = await import('../app-utils.js');
    matcher = await import('../foreign-transactions.js');
    ({ supabase } = await import('../supabase.js'));
}, 30000);

beforeEach(() => {
    document.documentElement.innerHTML = html;
    Object.assign(h, { auth: [], or: [], writes: [], tables: {}, rpc: null, session: null, ar: null, arCalls: 0, upsertError: null });
    supabase.auth.confirmPasswordReset.mockClear();
    sessionStorage.clear();
    localStorage.clear();
    location.hash = '';
});

async function startApp(role = 'admin') {
    const app = new App();
    await tick();
    app.currentUser = user(1, role);
    app.userRole = role;
    return app;
}

const setDashboardDates = (from, to) => {
    el('dashboard-date-from').value = from;
    el('dashboard-date-to').value = to;
    document.querySelector('#dashboard-bank-filters input[value="NuMisrUsd5"]').checked = false;
};
const summary = amount => ({
    data: {
        kpis: { valid_count: 1, total_count: 1, settled_count: 0, erp_count: 0, unmapped_count: 0, exempt_count: 0 },
        pivot: [{ group_key: '2026-12-01', bank: 'NUADCB136', total_amount: amount }],
        categories: []
    },
    error: null
});
const shownTotal = () => el('stat-total-collections').textContent;

// ---- 1. Student IDs from payment links

test.each([
    '221000111 222000456', '221000111/222000456', '221000111, 222000456', '0223456789', '02 23456789', 'brother of 221000111'
])('a valid original ID survives the link value "%s"', (value) => {
    const res = rules.applyBusinessRules({ studentId: '231000123', itemName: 'Fees' }, { link: { custom_input_value: value }, lookupMapping: () => undefined });
    expect(res).toMatchObject({ studentId: '231000123', idStatus: 'Valid' });
});

test('a link still corrects the ID when its value is an ID, and never guesses between two', () => {
    const apply = (studentId, value) => rules.applyBusinessRules({ studentId, itemName: 'Fees' }, { link: { custom_input_value: value }, lookupMapping: () => undefined });
    expect(apply('231000123', '2210 00111').studentId).toBe('221000111');
    expect(apply('Omar', 'ID: 221000111').studentId).toBe('221000111');
    expect(apply('Omar', '221000111/222000456').idStatus).not.toBe('Valid');
    expect(apply(null, '0223456789').idStatus).not.toBe('Valid');
});

// ---- 2. Password reset links

test('a password reset link submits the new password', async () => {
    location.hash = '#reset=abc';
    h.session = { user: user(9, 'viewer') };
    const app = new App();
    await tick();
    expect(app.currentUser).toBeFalsy();
    el('reset-new-password').value = el('reset-confirm-password').value = 'longpass1';
    const submit = new Event('submit', { cancelable: true, bubbles: true });
    el('reset-password-form').dispatchEvent(submit);
    await tick();
    expect(submit.defaultPrevented).toBe(true);
    expect(supabase.auth.confirmPasswordReset).toHaveBeenCalledWith({ token: 'abc', newPassword: 'longpass1' });
});

// ---- 3-5, 12, 13. Banque Misr

const deposit = (ref, over = {}) => ({
    reference_number: ref, value_date: '2026-12-10', amount: 100, currency: 'USD', description: `Deposit ${ref}`,
    student_id: '', id_status: 'Missing ID', match_source: 'unmatched', student_level: null, ...over
});

test('BM Auto-Match saves open deposits when another is in a closed month', async () => {
    const app = await startApp();
    app.closedPeriodSet = new Set(['2026-01']);
    h.tables.foreign_transactions = [
        deposit('CLOSED', { value_date: '2026-01-10', extracted_name: 'Sara Ali Hassan' }),
        deposit('OPEN', { extracted_name: 'Sara Ali Hassan' })
    ];
    app.foreignTransactions = [...h.tables.foreign_transactions];
    app.ensureStudentsLoadedForForeign = async () => [{ student_id: '241009999', full_name: 'Sara Ali Hassan' }];
    await app.runForeignAutoMatchNames();
    const saved = h.writes.filter(w => w.table === 'foreign_transactions' && w.op === 'upsert').flatMap(w => w.values);
    expect(saved.map(r => [r.reference_number, r.student_id])).toEqual([['OPEN', '241009999']]);
    expect(app.foreignTransactions.find(r => r.reference_number === 'CLOSED').student_id).toBe('');
});

test('BM Auto-Match reports a failed save and does not keep the matches on screen', async () => {
    const app = await startApp();
    h.tables.foreign_transactions = [deposit('OPEN', { extracted_name: 'Sara Ali Hassan' })];
    app.foreignTransactions = [...h.tables.foreign_transactions];
    app.ensureStudentsLoadedForForeign = async () => [{ student_id: '241009999', full_name: 'Sara Ali Hassan' }];
    h.upsertError = { message: 'database is down' };
    await app.runForeignAutoMatchNames();
    expect(app.foreignTransactions[0].student_id).toBe('');
    expect(el('toast-container').textContent).toContain('matches were not saved');
    expect(el('toast-container').textContent).not.toContain('Auto-Match complete');
});

async function saveFix(app, ref, id, opts) {
    el('foreign-fix-ref').value = ref;
    el('foreign-fix-student-id').value = id;
    await app.saveForeignTransactionFix(opts);
}

test('fixing a BM student ID keeps the saved mapping and description', async () => {
    const app = await startApp();
    app.foreignTransactions = [deposit('R1')];
    h.tables.manual_fixes = [{ reference_number: 'R1', correct_id: '221000222', item_name: 'Custom', mapping: 'Diploma', second_mapping: 'IT' }];
    await saveFix(app, 'R1', '231000123');
    expect(h.writes.find(w => w.table === 'manual_fixes').values).toEqual([
        { reference_number: 'R1', correct_id: '231000123', item_name: 'Custom', mapping: 'Diploma', second_mapping: 'IT' }
    ]);
});

test('clearing a BM student ID also clears it in the saved fix', async () => {
    const app = await startApp();
    const fix = { reference_number: 'R1', correct_id: '221000222', item_name: null, mapping: 'Tuition', second_mapping: null };
    app.foreignTransactions = [deposit('R1', { student_id: '221000222', id_status: 'Valid', match_source: 'manual' })];
    app.allFixesData = [fix];
    h.tables.manual_fixes = [fix];
    await saveFix(app, 'R1', '');
    expect(h.writes.find(w => w.table === 'manual_fixes').values[0].correct_id).toBeNull();
    expect(app.normalizeForeignTransactionRow(deposit('R1')).student_id).toBe('');
});

test('BM Save & Next visits every open deposit once, then stops', async () => {
    const app = await startApp();
    app.foreignTransactions = ['A', 'B', 'C'].map(ref => deposit(ref));
    const opened = [];
    const open = app.openForeignFixModal;
    app.openForeignFixModal = function (row, opts) { opened.push(row.reference_number); return open.call(this, row, opts); };
    await app.openForeignFixModal(app.foreignTransactions[1]);
    for (let i = 0; i < 3; i++) await saveFix(app, el('foreign-fix-ref').value, '', { advanceToNext: true });
    expect(opened).toEqual(['B', 'C', 'A']);
    expect(el('toast-container').textContent).toContain('3 still need attention');
});

test('matching again keeps a name guess labelled as a name guess', () => {
    const students = [{ student_id: '241009999', full_name: 'Sara Ali Hassan' }];
    const first = matcher.matchForeignDepositsToStudents([deposit('R1', { extracted_name: 'Sara Ali Hassan' })], students);
    expect(first[0].match_source).toBe('name_match');
    expect(matcher.matchForeignDepositsToStudents(first, students)[0].match_source).toBe('name_match');
});

// ---- 6, 8, 9. Dashboard freshness

test('a slow older dashboard request never overwrites the newer one', async () => {
    const app = await startApp();
    h.rpc = (fn, args) => {
        if (fn !== 'get_dashboard_summary') return { data: null, error: null };
        const old = args.start_date === '2026-01-01';
        return new Promise(r => setTimeout(() => r(summary(old ? 111 : 222)), old ? 120 : 5));
    };
    setDashboardDates('2026-01-01', '2026-01-31');
    const older = app.loadDashboard();
    setDashboardDates('2026-12-01', '2026-12-31');
    await app.loadDashboard();
    await older;
    expect(shownTotal()).toContain('222');
});

test('a dashboard drill-down reloads Transactions and wins over a pinned view', async () => {
    const app = await startApp();
    await app.loadTransactions();
    app._txPinnedApplied = false;
    const load = vi.spyOn(app, 'loadTransactions');
    setDashboardDates('2026-12-01', '2026-12-31');
    app.drillDownFromDashboard({ type: 'row', groupBy: 'mapping', key: 'Tuition' });
    await tick();
    expect(load).toHaveBeenCalledTimes(1);
    expect(app._txPinnedApplied).toBe(true);
});

test('reverting an import refreshes the dashboard totals', async () => {
    const app = await startApp();
    let amount = 500;
    h.rpc = fn => (fn === 'get_dashboard_summary' ? summary(amount) : { data: null, error: null });
    h.tables.import_batches = [{ id: 7, file_name: 'f.csv', status: 'success', details: { type: 'transactions' }, created_at: '2026-12-01' }];
    setDashboardDates('2026-12-01', '2026-12-31');
    await app.loadDashboard();
    expect(shownTotal()).toContain('500');
    await app.loadHistory();
    window.customConfirm = async () => true;
    amount = 0;
    document.querySelector('.btn-revert-batch').click();
    await tick(80);
    expect(shownTotal()).not.toContain('500');
});

test('a change to transactions marks every screen that shows them for reload', async () => {
    const app = await startApp();
    ['dashboard', 'transactions', 'erp-export'].forEach(t => app.markTabLoaded(t));
    app.markTransactionsChanged();
    ['dashboard', 'transactions', 'erp-export'].forEach(t => expect(app.shouldReloadTab(t)).toBe(true));
});

test('every path that changes transactions uses that refresh', () => {
    const count = (file) => (fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8').match(/markTransactionsChanged\??\.?\(\)/g) || []).length;
    expect(count('settlement.js')).toBe(2);
    expect(count('auto-matcher.js')).toBe(1);
    expect(count('tx-bulk-history-ui.js')).toBe(3);
    expect(count('mappings-fixes-ui.js')).toBe(2);
    expect(count('admin-audit.js')).toBe(1);
});

// ---- 10, 11. Signing out and in as someone else

test('the next user sees none of the previous user\'s data or screens', async () => {
    h.session = { user: user(1, 'admin') };
    h.ar = { available: true, modules: { pg: { workspace: 'pg', unposted_fawry_count: 42, unposted_bm_count: 0, unposted_fawry_amount_egp: 9 } } };
    const app = new App();
    await tick(50);
    await app.loadArChecklist();
    document.querySelector('.nav-link[data-tab="users"]').click();
    await tick();
    expect(document.querySelector('.view.active').id).toBe('view-users');
    el('user-roles-table-body').innerHTML = '<tr><td>secret</td></tr>';
    app.selectedTransactionsMap.set('1', { id: 1, item_price: 10 });

    el('btn-logout').click();
    await tick();
    expect(el('user-roles-table-body').textContent).not.toContain('secret');
    expect(app.selectedTransactionsMap.size).toBe(0);

    const before = h.arCalls;
    h.auth.forEach(cb => cb('SIGNED_IN', { user: user(2, 'viewer') }));
    await tick(50);
    expect(document.querySelector('.view.active').id).toBe('view-transactions');
    await app.loadArChecklist();
    expect(h.arCalls).toBeGreaterThan(before);
});

// ---- 7, 17. ERP views

test('the ERP-ready pill wins over a pinned ERP view', async () => {
    const app = await startApp();
    app.erpFilterPresets = [{ id: 'p1', name: 'Jan', state: { dateFrom: '2026-01-01', dateTo: '2026-01-31', statusFilter: 'exported' } }];
    utils.setPinnedPresetId(app._erpPresetStorageKey, app.currentUser.email, 'p1');
    app._erpPinnedApplied = false;
    app.handleChecklistAction('erp_ready');
    await tick(60);
    expect(app.erpStatusFilter).toBe('ready');
});

test('an ERP view saved with all batches clears the batch picked before', async () => {
    const app = await startApp();
    app.loadErpExport = async () => {};
    el('erp-filter-batch').innerHTML = '<option value=""></option><option value="B1">B1</option>';
    el('erp-filter-batch').value = 'B1';
    await app.applyErpFilterPreset({ id: 'p', state: {} });
    expect(el('erp-filter-batch').value).toBe('');
});

// ---- 14-16, 18. Search and exports

test('number search finds partial references and mobiles however they are typed', async () => {
    const app = await startApp();
    for (const typed of ['1012345678', '01012345678', '201012345678']) {
        h.or = [];
        el('search-input').value = typed;
        app.applyTransactionFiltersToQuery(supabase.from('transactions'));
        expect(h.or[0][1]).toContain('customer_mobile.ilike.%1012345678%');
        expect(h.or[0][1]).toContain(`reference_number.ilike.%${typed}%`);
    }
});

test('global search always asks the archive', async () => {
    const app = await startApp();
    app._archiveCount = 0;
    h.or = [];
    const input = el('global-search-input');
    input.value = '12345678';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick(600);
    expect(h.or.map(o => o[0])).toContain('transactions_archive');
});

test('payment link search reads "1,500" as one amount', async () => {
    const app = await startApp();
    h.tables.payment_links = [
        { id: 1, name: 'Match', amount: 1500, invoice_number: 'X' },
        { id: 2, name: 'Other', amount: 210, invoice_number: 'Y' }
    ];
    app.allPaymentLinks = h.tables.payment_links;
    app.paymentLinksSearch = '1,500';
    await app.loadPaymentLinks();
    expect(app.filteredPaymentLinks.map(l => l.id)).toEqual([1]);
});

test('exporting an empty filtered list exports nothing', async () => {
    const app = await startApp();
    app.foreignTransactions = [deposit('R1')];
    app.filteredForeignTransactions = [];
    await app.exportForeignTransactionsExcel({ format: 'csv', columns: ['reference_number'] });
    app.allPaymentLinks = [{ id: 1, name: 'A', amount: 5 }];
    app.filteredPaymentLinks = [];
    await app.exportPaymentLinksList({ format: 'csv', columns: ['name'] });
    const toasts = el('toast-container').textContent;
    expect(toasts).toContain('No BM transactions match the current filters');
    expect(toasts).toContain('No payment links match the current filters');
    expect(toasts).not.toContain('Exported');
});

// ---- ERP Export address

const erpParams = () => new URLSearchParams(window.location.hash.split('?')[1] || '');
const openTab = tab => document.querySelectorAll('.nav-link[data-tab]').forEach(l => l.classList.toggle('active', l.dataset.tab === tab));
const pinErpView = (app, state) => {
    app.erpFilterPresets = [{ id: 'p1', name: 'Jan', state }];
    utils.setPinnedPresetId(app._erpPresetStorageKey, app.currentUser.email, 'p1');
    app._erpPinnedApplied = false;
};

test('the address follows the ERP dates and status, and only while ERP Export is open', async () => {
    const app = await startApp();
    app._erpPinnedApplied = true;
    openTab('erp-export');
    window.history.replaceState(null, '', '#erp-export?from=2020-01-01&to=2020-01-31');
    document.querySelector('.erp-date-preset[data-preset="last_month"]').click();
    expect(erpParams().get('from')).toBe(el('erp-filter-date-from').value);
    expect(erpParams().get('from')).not.toBe('2020-01-01');
    document.querySelector('[data-erp-filter="unposted"]').click();
    expect(erpParams().get('status')).toBe('unposted');
    expect(erpParams().has('view')).toBe(false);

    openTab('transactions');
    window.history.replaceState(null, '', '#transactions?q=231000123');
    await app.loadErpExport();
    expect(window.location.hash).toBe('#transactions?q=231000123');
});

test('refreshing ERP Export restores the pinned view, or the filters chosen after it', async () => {
    const app = await startApp();
    const pinned = { dateFrom: '2026-01-01', dateTo: '2026-01-31', statusFilter: 'exported', search: 'bus' };
    pinErpView(app, pinned);
    openTab('erp-export');
    await app.loadErpExport();
    expect(erpParams().get('view')).toBe('p1');

    // Refresh: the page starts again with this address.
    const refresh = async () => {
        const { params } = app.parseHashRoute();
        app._erpPinnedApplied = false;
        app.erpStatusFilter = 'all';
        app.erpSearchQuery = '';
        el('erp-search').value = '';
        app.applyRouteParams('erp-export', params);
        await app.loadErpExport();
    };
    await refresh();
    expect(app.erpStatusFilter).toBe('exported');
    expect(el('erp-search').value).toBe('bus');

    document.querySelector('.erp-date-preset[data-preset="last_month"]').click();
    const chosen = el('erp-filter-date-from').value;
    expect(erpParams().has('view')).toBe(false);
    await refresh();
    expect(el('erp-filter-date-from').value).toBe(chosen);
});

test("someone else's pinned-view link opens its dates, not your own pinned view", async () => {
    const app = await startApp();
    pinErpView(app, { dateFrom: '2026-01-01', dateTo: '2026-01-31' });
    app.applyRouteParams('erp-export', new URLSearchParams('from=2026-03-01&to=2026-03-31&view=other'));
    await app.loadErpExport();
    expect(el('erp-filter-date-from').value).toBe('2026-03-01');
});
