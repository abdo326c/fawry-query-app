// @vitest-environment jsdom
// Undo of single fixes and mapping rules, the mapping clean-up, save-before-delete,
// refused bulk updates, and the Back button (browser side).
import { beforeAll, beforeEach, expect, test, vi } from 'vitest';
import fs from 'fs';
import path from 'path';

const html = fs.readFileSync(path.resolve(__dirname, '../index.html'), 'utf8');
const h = vi.hoisted(() => ({ writes: [], tables: {}, rpc: null, failOn: null }));

vi.mock('../supabase.js', () => {
    const from = (table) => {
        const q = {};
        let result = null;
        for (const m of ['select', 'neq', 'gt', 'gte', 'lt', 'lte', 'is', 'not', 'ilike', 'like', 'order', 'limit', 'range', 'maybeSingle', 'single', 'or']) q[m] = () => q;
        let write = null;
        for (const m of ['eq', 'in']) q[m] = (column, value) => { if (write) write[m] = [column, value]; return q; };
        for (const op of ['insert', 'update', 'upsert', 'delete']) {
            q[op] = (values) => {
                write = { table, op, values };
                h.writes.push(write);
                result = { data: null, error: h.failOn?.(table, op) ? { message: 'connection lost', status: 0 } : null };
                return q;
            };
        }
        q.then = (ok, bad) => Promise.resolve(result || { data: h.tables[table] || [], count: (h.tables[table] || []).length, error: null }).then(ok, bad);
        return q;
    };
    return {
        supabase: {
            isTurso: true,
            from,
            rpc: (fn, args) => Promise.resolve(h.rpc ? h.rpc(fn, args) : { data: null, error: null }),
            channel() { const c = { on: () => c, subscribe: () => c }; return c; },
            removeChannel() {},
            auth: { getSession: async () => ({ data: { session: null } }), onAuthStateChange() {}, signOut: async () => {} },
            notifications: { list: async () => ({ data: null, error: null }) },
            bmImports: { getContext: async () => ({ data: null }) },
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
const rule = (item_name, adjusted_item_name, mapping, second_mapping = null) => ({ item_name, adjusted_item_name, mapping, second_mapping });
const opsOn = table => h.writes.filter(w => w.table === table && w.op !== 'insert').map(w => w.op);
const auditOf = action => h.writes.find(w => w.table === 'audit_logs' && w.values?.action === action)?.values.details;
let App, rules;

beforeAll(async () => {
    document.documentElement.innerHTML = html;
    ({ App } = await import('../app.js'));
    rules = await import('../rules.js');
}, 30000);

beforeEach(() => {
    document.documentElement.innerHTML = html;
    Object.assign(h, { writes: [], tables: {}, rpc: null, failOn: null });
    sessionStorage.clear();
    localStorage.clear();
    location.hash = '';
});

async function startApp() {
    const app = new App();
    await tick();
    app.currentUser = { id: 1, email: 'admin@nu.edu.eg', role: 'admin', paymentsRole: 'admin' };
    app.userRole = 'admin';
    window.customConfirm = async () => true;
    h.writes = [];
    return app;
}

// ---- The mapping clean-up

const afterMerge = (rows, plan) => rows
    .filter(r => !plan.keysToDelete.has(r.item_name) && !plan.rowsToUpsertMap.has(r.item_name))
    .concat([...plan.rowsToUpsertMap.values()]);
const categoryOf = (rows, itemName) => rules.applyBusinessRules(
    { studentId: '231000123', itemName }, { lookupMapping: rules.buildMappingLookup(rows) }).mapping;

test.each([
    ['one rename onto an item with another category', [rule('Bus Fall', 'Bus', 'Transport Fall'), rule('Bus', null, 'Transport Other')]],
    ['two renames with different categories', [rule('Bus Fall', 'Bus', 'Fall'), rule('Bus Spring', 'Bus', 'Spring'), rule('Bus', null, 'Fall')]],
    ['a chain of renames', [rule('A', 'B', 'X'), rule('B', 'C', 'X')]],
    ['the same item written twice', [rule('Bus', null, 'X'), rule('bus ', null, 'Y')]]
])('the clean-up leaves rules that disagree alone: %s', async (_name, rows) => {
    const app = await startApp();
    const plan = app.planMappingMerge(rows.map(r => ({ ...r })));
    expect([...plan.keysToDelete]).toEqual([]);
    expect(plan.rowsToUpsertMap.size).toBe(0);
    expect(plan.conflicts.length).toBeGreaterThan(0);
});

test('the clean-up still merges rules that agree, and no category changes', async () => {
    const app = await startApp();
    const rows = [rule('Bus Fall', 'Bus', 'Transport'), rule('Bus Spring', 'Bus', 'Transport'), rule('Bus', null, 'Transport'), rule('Lab', null, 'Labs'), rule('lab ', null, null, 'UG')];
    const plan = app.planMappingMerge(rows.map(r => ({ ...r })));
    expect([...plan.keysToDelete].sort()).toEqual(['Bus', 'lab ']);
    const after = afterMerge(rows, plan);
    for (const name of ['Bus Fall', 'Bus Spring', 'Bus']) expect(categoryOf(after, name)).toBe('Transport');
    expect(after.find(r => r.item_name === 'Lab')).toMatchObject({ mapping: 'Labs', second_mapping: 'UG' });
});

test('the clean-up saves before it deletes and can be undone', async () => {
    const app = await startApp();
    h.tables.item_mappings = [rule('Lab', null, 'Labs'), rule('lab ', null, null, 'UG'), rule(' Gym', null, 'Sport')];
    app.reapplyRulesTo = async () => ({ updated: 0 });
    await app.deduplicateItemMappings({ silent: true });
    expect(opsOn('item_mappings')).toEqual(['upsert', 'delete']);
    const undo = auditOf('Item Mappings Deduplicated').revert_data;
    expect(undo).toMatchObject({ table_name: 'item_mappings', operation: 'update', inserted_keys: ['Gym'] });
    expect(undo.previous_rows.map(r => r.item_name).sort()).toEqual([' Gym', 'Lab', 'lab ']);
});

test('a failed save in a clean-up deletes nothing', async () => {
    const app = await startApp();
    h.failOn = (table, op) => op === 'upsert';
    h.tables.item_mappings = [rule('Lab', null, 'Labs'), rule('lab ', null, null, 'UG')];
    h.tables.manual_fixes = [{ reference_number: ' R1', correct_id: '231000123' }];
    await app.deduplicateItemMappings({ silent: true });
    await app.deduplicateManualFixes({ silent: true });
    expect(opsOn('item_mappings')).toEqual(['upsert']);
    expect(opsOn('manual_fixes')).toEqual(['upsert']);
});

// ---- The manual-fix clean-up

const fix = (reference_number, correct_id, mapping = null) => ({ reference_number, correct_id, item_name: null, mapping, second_mapping: null });

test.each([[true], [false]])('the fix clean-up leaves fixes that disagree alone and names them (silent: %s)', async (silent) => {
    const app = await startApp();
    const rows = [fix('R1', '231000111'), fix(' r1', '231000222'), fix('R2', null, 'Bus'), fix('R2 ', null, 'Labs')];
    h.tables.manual_fixes = rows;
    const res = await app.deduplicateManualFixes({ silent });
    expect(h.writes).toEqual([]);
    expect(res.cleanRows).toHaveLength(4);
    expect(res.cleanRows).toEqual(expect.arrayContaining(rows));
    expect(document.body.textContent).toContain('2 reference number(s) have manual fixes that disagree');
    expect(document.body.textContent).not.toContain('All manual fixes are clean');
});

test('the fix clean-up still merges fixes that agree, next to ones that do not, and can be undone', async () => {
    const app = await startApp();
    const agree = [fix('R1', '231000111'), fix('r1 ', null, 'Bus')];
    const untidy = fix(' R3', '231000333');
    const disagree = [fix('R2', '231000111'), fix('r2', '231000222')];
    h.tables.manual_fixes = [...agree, untidy, ...disagree];
    const res = await app.deduplicateManualFixes({ silent: true });
    const [saved, deleted] = h.writes.filter(w => w.table === 'manual_fixes');
    expect(saved).toMatchObject({ op: 'upsert', values: [fix('R1', '231000111', 'Bus'), fix('R3', '231000333')] });
    expect(deleted).toMatchObject({ op: 'delete', in: ['reference_number', ['r1 ', ' R3']] });
    expect(res.cleanRows).toHaveLength(4);
    expect(auditOf('Manual Fixes Deduplicated').revert_data).toEqual({
        table_name: 'manual_fixes', operation: 'update', previous_rows: [...agree, untidy], inserted_keys: ['R3']
    });
});

test('deleting or editing one of two similar fixes leaves the other, and Undo data holds the right one', async () => {
    const app = await startApp();
    const [upper, lower] = [fix('R1', '231000111'), fix('r1', '231000222')];
    app.allFixesData = [lower, upper];
    app.openFixModalForEdit(upper);
    fillFix('R1', '231000123');
    el('btn-save-fix').click();
    await tick(80);
    expect(auditOf('Manual Fix Updated').revert_data).toMatchObject({ previous_rows: [upper], inserted_keys: [] });
    expect(app.allFixesData).toContainEqual(lower);

    app.allFixesData = [lower, upper];
    app.renderFixesPage();
    document.querySelector('[data-delete-fix="R1"]').click();
    await tick(80);
    expect(app.allFixesData).toEqual([lower]);
});

test('the fix written exactly like the payment reference applies, in any order', async () => {
    const app = await startApp();
    const exact = fix('R1', '231000111');
    const similar = [fix('R1 ', '231000222'), fix(' R1', '231000333')];
    const tx = { id: 1, reference_number: 'R1', student_id: '231000999', original_student_id: '231000999', item_name: 'Fees' };
    for (const fixes of [[exact, ...similar], [...similar, exact]]) {
        const [change] = await rules.recomputeTransactions([tx], { fixes, links: [], mappings: [] });
        expect(change.fields.student_id).toBe('231000111');
        const index = rules.indexFixesByRef([fix('r1', '231000444'), ...fixes]);
        expect(index.get('R1')).toBe(exact);
        expect(index.get('r1').correct_id).toBe('231000444');
        expect(index.get('')).toBeUndefined();
        app.allFixesData = fixes;
        expect(app.normalizeForeignTransactionRow({ reference_number: 'R1', amount: 1 }).student_id).toBe('231000111');
    }
});

// ---- Undo data and order of single saves

const fillFix = (ref, id) => { el('fix-ref').value = ref; el('fix-id').value = id; };

test('adding, renaming and deleting a manual fix records an undo the server understands', async () => {
    const app = await startApp();
    const old = { reference_number: 'R1', correct_id: '231000111', item_name: null, mapping: null, second_mapping: null };
    app.allFixesData = [];
    app.resetFixModal('Add Fix');
    fillFix('R9', '231000123');
    el('btn-save-fix').click();
    await tick(80);
    expect(auditOf('Single Manual Fix Added').revert_data).toEqual({ table_name: 'manual_fixes', operation: 'insert', previous_rows: [], inserted_keys: ['R9'] });

    h.writes = [];
    app.allFixesData = [old];
    app.openFixModalForEdit(old);
    fillFix('R2', '231000123');
    el('btn-save-fix').click();
    await tick(80);
    expect(opsOn('manual_fixes')).toEqual(['upsert', 'delete']);
    expect(auditOf('Manual Fix Updated').revert_data).toEqual({ table_name: 'manual_fixes', operation: 'update', previous_rows: [old], inserted_keys: ['R2'] });

    h.writes = [];
    app.allFixesData = [old];
    app.renderFixesPage();
    document.querySelector('[data-delete-fix="R1"]').click();
    await tick(80);
    expect(auditOf('Manual Fix Deleted').revert_data).toMatchObject({ operation: 'update', previous_rows: [old] });
});

test('a fix whose save fails while being renamed is not deleted', async () => {
    const app = await startApp();
    const old = { reference_number: 'R1', correct_id: '231000111' };
    app.allFixesData = [old];
    app.openFixModalForEdit(old);
    fillFix('R2', '231000123');
    h.failOn = (table, op) => table === 'manual_fixes' && op === 'upsert';
    el('btn-save-fix').click();
    await tick(80);
    expect(opsOn('manual_fixes')).toEqual(['upsert']);
});

test('renaming a mapping saves first, then deletes, and records both for undo', async () => {
    const app = await startApp();
    const old = rule('Bus', null, 'Transport');
    app.allMappingsData = [old];
    app.openMappingModalForEdit(old);
    el('map-original').value = 'Coach';
    el('btn-save-mapping').click();
    await tick(80);
    expect(opsOn('item_mappings')).toEqual(['upsert', 'delete']);
    expect(auditOf('Mapping Updated').revert_data).toEqual({ table_name: 'item_mappings', operation: 'update', previous_rows: [old], inserted_keys: ['Coach'] });
});

test('undo re-derives payments from the restored rules, and a refusal is not shown as success', async () => {
    const app = await startApp();
    app.loadMappings = app.loadFixes = app.loadUsersAndRoles = async () => {};
    app.allFixesData = [{ reference_number: 'R1', correct_id: 'WRONG' }];
    app.allMappingsData = [rule('Bus', null, 'WRONG')];
    const calls = [];
    app.fetchTransactionsForItemNames = async names => { calls.push(names); return []; };
    app.reapplyRulesTo = async () => { calls.push([app.allFixesData, app.allMappingsData]); return { updated: 0 }; };
    h.rpc = () => ({ data: { success: true }, error: null });
    app.allAuditLogs = [
        { id: 1, action: 'Mapping Updated', details: { revert_data: { table_name: 'item_mappings', operation: 'update', previous_rows: [rule('Bus', null, 'X')], inserted_keys: ['Coach'] } } },
        { id: 2, action: 'Manual Fix Updated', details: { revert_data: { table_name: 'manual_fixes', operation: 'update', previous_rows: [{ reference_number: 'R1' }] } } }
    ];
    await app.revertAuditLogEntry(1);
    expect(calls).toEqual([['Bus', 'Coach'], [app.allFixesData, null]]);
    calls.length = 0;
    await app.revertAuditLogEntry(2);
    expect(calls).toEqual([[null, null]]);

    calls.length = 0;
    h.rpc = () => ({ data: { success: false, message: 'Cannot undo' }, error: null });
    await app.revertAuditLogEntry(2);
    expect(calls).toEqual([]);
    expect(document.body.textContent).toContain('Cannot undo');
});

// ---- Refused bulk updates

const manyUpdates = Array.from({ length: 9 }, (_, i) => ({ id: i + 1, fields: { student_id: `23100000${i}` } }));

test('a refused bulk update is reported, not retried in pieces', async () => {
    h.writes = [];
    h.rpc = () => ({ data: null, error: { message: 'Accounting period is closed', status: 403 } });
    await expect(rules.updateRuleFields(manyUpdates)).rejects.toMatchObject({ message: 'Accounting period is closed' });
    expect(h.writes).toEqual([]);
});

test('an old server without the bulk action still gets the updates in groups', async () => {
    h.writes = [];
    h.rpc = () => ({ data: null, error: { message: 'Unknown RPC function: bulk_update_rule_fields', status: 400 } });
    expect(await rules.updateRuleFields(manyUpdates)).toBe(9);
    expect(h.writes).toHaveLength(9);
});

// ---- Back button and pasted links

test.each(['dashboard', 'erp-export'])('an address with other dates reloads %s, open or not', async (tab) => {
    // Apps started by earlier tests still listen on this window: call only this one's handler.
    const listen = vi.spyOn(window, 'addEventListener');
    const app = await startApp();
    const onPopState = listen.mock.calls.find(([type]) => type === 'popstate')[1];
    listen.mockRestore();
    const load = tab === 'dashboard' ? 'loadDashboard' : 'loadErpExport';
    const box = tab === 'dashboard' ? 'dashboard-date-from' : 'erp-filter-date-from';
    app._erpPinnedApplied = true;
    const shown = [];
    app[load] = async () => { shown.push(el(box).value); app.markTabLoaded(tab); };
    const go = async hash => { window.history.replaceState(null, '', hash); onPopState(); await tick(5); };
    await go(`#${tab}?from=2026-03-01&to=2026-03-31`);
    await go('#mappings');
    shown.length = 0;
    await go(`#${tab}?from=2026-02-01&to=2026-02-28`);
    expect(shown).toEqual(['2026-02-01']);
    await go(`#${tab}?from=2026-01-01&to=2026-01-31`);
    expect(shown).toEqual(['2026-02-01', '2026-01-01']);
    await go(`#${tab}?from=2026-01-01&to=2026-01-31`);
    expect(shown).toHaveLength(2);
});
