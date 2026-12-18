// @vitest-environment jsdom
// Finance A/R status inside this app: the Transactions "A/R" column and the
// morning checklist's A/R pills.
import { expect, test, vi, beforeAll, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';

const html = fs.readFileSync(path.resolve(__dirname, '../index.html'), 'utf8');

const ar = vi.hoisted(() => ({
    getPostingStatus: vi.fn(),
    getPaymentsSummary: vi.fn(),
    getStudent360: vi.fn().mockResolvedValue({ data: { available: false }, error: null })
}));

vi.mock('../supabase.js', () => ({
    supabase: {
        auth: {
            getSession: vi.fn().mockResolvedValue({ data: { session: null } }),
            onAuthStateChange: vi.fn(),
            signOut: vi.fn()
        },
        rpc: vi.fn().mockResolvedValue({ data: [], error: null }),
        from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockResolvedValue({ data: [], error: null }),
            maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
            range: vi.fn().mockResolvedValue({ data: [], count: 0, error: null })
        })),
        ar
    }
}));

let app;

beforeAll(async () => {
    document.documentElement.innerHTML = html.toString();
    await import('../app.js');
    document.dispatchEvent(new Event('DOMContentLoaded'));
    app = window.app;
});

beforeEach(() => {
    document.documentElement.innerHTML = html.toString();
    app.currentUser = { email: 'tester@nu.edu.eg', ar_role: 'viewer' };
    app.userRole = 'viewer';
    app._arPostCache = new Map();
    ar.getPostingStatus.mockReset();
    ar.getPaymentsSummary.mockReset();
});

const tuition = { reference_number: 'F1', mapping: 'Tuition', is_settled: true };

test('posting chips: posted opens A/R, unposted, not tuition, unsettled, unknown', () => {
    const posted = app.renderArPostingChipHtml(
        { posted: true, workspace: 'pg', kind: 'linked', statement_path: '/statement?sid=1&workspace=pg' }, tuition);
    expect(posted).toContain('PG ✓');
    expect(posted).toContain('data-ar-open="/statement?sid=1&amp;workspace=pg"');
    expect(app.renderArPostingChipHtml({ posted: false }, tuition)).toContain('Not posted');
    expect(app.renderArPostingChipHtml({ posted: false }, { ...tuition, mapping: 'Other Fees' })).toContain('—');
    expect(app.renderArPostingChipHtml({ posted: false }, { ...tuition, is_settled: false })).toContain('Unsettled');
    expect(app.renderArPostingChipHtml({ unavailable: true }, tuition)).toContain('?');
    expect(app.renderArPostingChipHtml(null, tuition)).toContain('is-pending');
});

test('table rows get their A/R status in one request and reuse the cache', async () => {
    ar.getPostingStatus.mockResolvedValue({
        data: { available: true, fawry: { F1: { posted: true, workspace: 'ug', kind: 'linked', statement_path: '/s' }, F2: { posted: false } }, workspace_errors: [] },
        error: null
    });
    const tbody = document.getElementById('transactions-body');
    tbody.innerHTML = '<tr><td class="tx-ar-col" data-ar-post-ref="F1"></td></tr><tr><td class="tx-ar-col" data-ar-post-ref="F2"></td></tr>';
    app.txRequestId = 7;
    const rows = [tuition, { reference_number: 'F2', mapping: 'Tuition', is_settled: true }];
    await app.loadArPostingForRows(rows, 7);
    expect(ar.getPostingStatus).toHaveBeenCalledTimes(1);
    expect(ar.getPostingStatus.mock.calls[0][0]).toEqual(['F1', 'F2']);
    expect(tbody.querySelector('[data-ar-post-ref="F1"]').textContent).toContain('UG ✓');
    expect(tbody.querySelector('[data-ar-post-ref="F2"]').textContent).toContain('Not posted');

    await app.loadArPostingForRows(rows, 7);
    expect(ar.getPostingStatus).toHaveBeenCalledTimes(1);
});

test('A/R being down shows "?" rather than "Not posted"', async () => {
    ar.getPostingStatus.mockResolvedValue({ data: { available: false, error: 'down' }, error: null });
    const tbody = document.getElementById('transactions-body');
    tbody.innerHTML = '<tr><td data-ar-post-ref="F9"></td></tr>';
    app.txRequestId = 1;
    await app.loadArPostingForRows([{ reference_number: 'F9', mapping: 'Tuition', is_settled: true }], 1);
    expect(tbody.querySelector('[data-ar-post-ref="F9"]').textContent.trim()).toBe('?');
});

test('morning checklist shows A/R unposted counts and the daily check gaps', async () => {
    ar.getPaymentsSummary.mockResolvedValue({
        data: {
            available: true,
            modules: {
                pg: {
                    workspace: 'pg', unposted_fawry_count: 3, unposted_fawry_amount_egp: 1500, unposted_bm_count: 1,
                    daily_check: { run_at: new Date().toISOString(), ok: false, unposted_count: 2, bm_unposted_count: 0, unposted_day_count: 1 }
                },
                ug: { workspace: 'ug', unposted_fawry_count: 0, unposted_bm_count: 0, daily_check: null }
            }
        },
        error: null
    });
    await app.loadArChecklist();
    const unposted = document.querySelector('[data-checklist-action="ar_unposted"]');
    const check = document.querySelector('[data-checklist-action="ar_daily_check"]');
    expect(unposted.classList.contains('hidden')).toBe(false);
    expect(unposted.classList.contains('is-warn')).toBe(true);
    expect(document.getElementById('checklist-ar-unposted-val').textContent).toContain('4 to post');
    expect(check.classList.contains('is-alert')).toBe(true);
    expect(document.getElementById('checklist-ar-check-val').textContent).toBe('2 gap(s)');
});

test('morning checklist A/R pills say offline when A/R cannot be reached, and hide without A/R access', async () => {
    ar.getPaymentsSummary.mockResolvedValue({ data: { available: false, error: 'Finance A/R is unavailable.' }, error: null });
    await app.loadArChecklist();
    expect(document.getElementById('checklist-ar-unposted-val').textContent).toBe('A/R offline');

    app.currentUser = { email: 'x@nu.edu.eg', ar_role: 'none' };
    await app.loadArChecklist();
    expect(document.querySelector('[data-checklist-action="ar_unposted"]').classList.contains('hidden')).toBe(true);
});
