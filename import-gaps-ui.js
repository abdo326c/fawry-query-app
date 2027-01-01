// Missing Imports: the morning checklist item and its window. It lists Fawry days without payments
// and Banque Misr statements that were never imported. The rules are in api/_lib/import-gaps.js.
import { supabase } from './supabase.js';
import { renderIcons, Toast } from './app-utils.js';
import { escapeHTML, toDateOnly } from './rules.js';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const byId = id => document.getElementById(id);

/** '2026-12-06' as '6 Dec 2026'. */
function formatDay(day) {
    const [y, m, d] = String(day).split('-').map(Number);
    return `${d} ${MONTHS[m - 1]} ${y}`;
}
const formatWeekday = day => `${WEEKDAYS[new Date(`${day}T00:00:00Z`).getUTCDay()]} ${formatDay(day)}`;

const BM_REASONS = {
    gap: 'The balance changed between two statements, or is unknown',
    balance: 'One statement does not open with the balance the other closed with',
    late: 'No newer statement imported'
};

const section = (title, rows, importKind, importLabel) => `
    <section style="margin-bottom: 1.5rem;">
        <h3 style="margin: 0 0 0.5rem; font-size: 0.95rem;">${title}</h3>
        <div class="table-container" style="margin: 0;">
            <table class="data-table" style="min-width: 100%; margin: 0;"><tbody>${rows.join('')}</tbody></table>
        </div>
        ${importKind ? `<div style="margin-top: 0.6rem; text-align: right;">
            <button type="button" class="btn btn-primary btn-sm" data-missing-import="${importKind}"><i data-lucide="upload" style="width: 14px; height: 14px;"></i> ${importLabel}</button>
        </div>` : ''}
    </section>`;

class ImportGapsUiMixin {
    initMissingImports() {
        byId('missing-imports-body')?.addEventListener('click', (e) => {
            const btn = e.target.closest('button');
            if (!btn) return;
            if (btn.dataset.checkDay) this.setImportDayCheck(...btn.dataset.checkDay.split('|'), true);
            else if (btn.dataset.uncheckDay) this.setImportDayCheck(...btn.dataset.uncheckDay.split('|'), false);
            else if (btn.dataset.missingImport) this.startMissingImport(btn.dataset.missingImport);
            else if ('missingRetry' in btn.dataset) this.loadMissingImports();
        });
    }

    /** Loaded on its own, so a slow or failed check never holds up the rest of the checklist. */
    async loadMissingImports() {
        const askedFor = this.currentUser?.email;
        const request = this._missingImportsRequest = {};
        // null is a failed check, undefined one without an answer yet. An earlier list stays on screen.
        if (!this._missingImports) {
            this._missingImports = undefined;
            this.renderMissingImports();
        }
        let data = null;
        try {
            const res = await supabase.rpc('get_missing_imports');
            if (!res.error && ['fawry', 'bm', 'checked'].every(k => Array.isArray(res.data?.[k]))) data = res.data;
        } catch (_err) { /* shown as not available */ }
        if (request !== this._missingImportsRequest || askedFor !== this.currentUser?.email) return;
        this._missingImports = data;
        this.showMissingImportsCount();
        this.renderMissingImports();
        this.renderMonthStrip?.();
    }

    showMissingImportsCount() {
        const pill = document.querySelector('[data-checklist-action="missing_imports"]');
        if (!pill) return;
        const data = this._missingImports;
        const count = data ? data.fawry.length + data.bm.length : 0;
        pill.classList.remove('is-loading', 'is-ok', 'is-warn');
        let label = 'Not available';
        if (count > 0) {
            label = `${count.toLocaleString()} to check`;
            pill.classList.add('is-warn');
        } else if (data) {
            label = data.bm_checked ? 'None missing ✓' : 'Banque Misr not checked';
            if (data.bm_checked) pill.classList.add('is-ok');
        }
        byId('checklist-missing-imports-val').textContent = label;
        pill.title = data
            ? `${data.fawry.length} Fawry day(s) without payments, ${data.bm.length} missing Banque Misr statement(s)`
            : 'The imports could not be checked';
    }

    openMissingImports() {
        this.renderMissingImports();
        byId('modal-missing-imports')?.classList.remove('hidden');
    }

    renderMissingImports() {
        const body = byId('missing-imports-body');
        if (!body) return;
        const data = this._missingImports;
        if (data === undefined) {
            body.innerHTML = '<p>Checking…</p>';
            return;
        }
        if (!data) {
            body.innerHTML = `<p>The imports could not be checked.</p>
                <button type="button" class="btn btn-outline btn-sm" data-missing-retry>Try again</button>`;
            return;
        }
        const canEdit = this.hasRole('operator');
        const button = (attr, r, label) => (canEdit
            ? `<button type="button" class="btn btn-outline btn-sm" ${attr}="${escapeHTML(`${r.day}|${r.bank}`)}">${label}</button>` : '');
        const row = cells => `<tr>${cells.map((c, i) => `<td${i === cells.length - 1 ? ' style="text-align: right;"' : ''}>${c}</td>`).join('')}</tr>`;

        const fawry = data.fawry.map(r => row([formatWeekday(r.day), escapeHTML(r.bank), button('data-check-day', r, 'No payments, checked')]));
        const checked = data.checked.map(r => row([
            formatWeekday(r.day), escapeHTML(r.bank),
            `by ${escapeHTML(r.user_email)}, ${formatDay(toDateOnly(r.created_at))}`, button('data-uncheck-day', r, 'Undo')
        ]));
        const bm = data.bm.map(r => row([
            `Account …${escapeHTML(r.account)}`,
            r.to ? `${formatDay(r.from)} to ${formatDay(r.to)}` : `since ${formatDay(r.from)}`,
            BM_REASONS[r.kind]
        ]));
        body.innerHTML = [
            fawry.length + bm.length === 0 && data.bm_checked ? '<p>Nothing is missing.</p>' : '',
            data.bm_checked ? '' : '<p>Banque Misr is not checked yet, because no statement was saved with its dates.</p>',
            fawry.length ? section('Missing Fawry days', fawry, canEdit && 'fawry', 'Import Fawry file') : '',
            bm.length ? section('Missing Banque Misr statements', bm, canEdit && 'bm', 'Import statement') : '',
            checked.length ? section('Marked as checked (last 90 days)', checked) : ''
        ].join('');
        renderIcons(body);
    }

    async setImportDayCheck(day, bank, checked) {
        if (this._savingImportDayCheck || !this.requireRole('operator', 'mark a Fawry day as checked')) return;
        this._savingImportDayCheck = true;
        const buttons = [...byId('missing-imports-body').querySelectorAll('button')];
        buttons.forEach(b => { b.disabled = true; });
        try {
            const { error } = await supabase.rpc('set_import_day_check', { p_day: day, p_bank: bank, p_checked: checked });
            if (error) throw error;
            await this.loadMissingImports();
        } catch (err) {
            Toast.show(`Not saved: ${err.message}`, 'error');
        } finally {
            this._savingImportDayCheck = false;
            buttons.forEach(b => { b.disabled = false; });
        }
    }

    startMissingImport(kind) {
        const [tab, buttonId] = kind === 'bm' ? ['foreign-transactions', 'btn-show-foreign-import'] : ['transactions', 'btn-show-import'];
        byId('modal-missing-imports')?.classList.add('hidden');
        this.findNavLinkForTab(tab)?.click();
        byId(buttonId)?.click();
    }
}

export function applyImportGapsUiMixin(AppClass) {
    for (const name of Object.getOwnPropertyNames(ImportGapsUiMixin.prototype)) {
        if (name !== 'constructor') {
            Object.defineProperty(AppClass.prototype, name, Object.getOwnPropertyDescriptor(ImportGapsUiMixin.prototype, name));
        }
    }
}
