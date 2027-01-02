import { supabase } from './supabase.js';
import {
    isNonInvalidTransaction,
    fetchAll,
    escapeHTML,
    sanitizeExcelValue,
    toDateOnly,
    writeCompressedExcel
} from './rules.js';
import { DEFAULT_FOREIGN_BANK, DEFAULT_FOREIGN_MAPPING } from './foreign-transactions.js';
import {
    loadFxStore,
    saveFxStore,
    resolveUsdToEgpRate,
    convertUsdToEgp,
    syncMissingFxRates,
    setManualFxRate,
    getEgyptDateTimeParts,
    getMsUntilNextEgyptNoon,
    isRateStaleForEgyptNoon
} from './fx-rates.js';
import { renderIcons, ensureXlsx, formatMoney, SUPABASE_EXEMPT_OR_FILTER, Toast } from './app-utils.js';
import { setAnimatedNumber, animateBankSplitWidths, setStatProgressRing } from './motion-engine.js';
import {
    addCategoryAmount,
    buildPivot,
    buildPivotHead,
    buildSummarySheet,
    countKpiRows,
    deriveInsights,
    deriveKpis,
    emptyKpiCounts,
    formatAmount,
    sumBankTotals
} from './dashboard-pivot.js';

const SUBSET_LABELS = {
    all: 'All Transactions',
    valid: 'Valid Student IDs Only',
    invalid: 'Invalid / Missing IDs Only',
    settled: 'Fawry Settled Only',
    unsettled: 'Unsettled Only',
    erp_recorded: 'ERP Recorded Only',
    erp_unposted: 'ERP Unposted Only'
};

// ---- Small drawing helpers: each one skips an element that is not on the page
const setText = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
};
const showMoney = (id, value, currency = 'EGP') => setAnimatedNumber(id, `${currency} ${formatAmount(value)}`, {
    value, prefix: `${currency} `, format: { minimumFractionDigits: 2, maximumFractionDigits: 2 }
});
const showCount = (id, value) => setAnimatedNumber(id, value.toLocaleString(), { value, format: { maximumFractionDigits: 0 } });
/** `pct` is text such as "98.5", or the number 0 when there is nothing to divide. */
const showPercent = (id, pct, tone) => {
    setAnimatedNumber(id, `${pct}%`, {
        value: Number(pct), suffix: '%', format: { minimumFractionDigits: pct === 0 ? 0 : 1, maximumFractionDigits: 1 }
    });
    setStatProgressRing(id, Number(pct), tone);
};

// ---- Counting queries on Fawry payments
const fawryCountQuery = ({ dateFrom, dateTo, fawryBanks }) => supabase.from('transactions').select('*', { count: 'exact', head: true })
    .gte('payment_date', dateFrom).lte('payment_date', dateTo).in('bank', fawryBanks);

/** Narrows a query to settled / unsettled / ERP recorded / ERP unposted; other subsets are left as they are. */
function applyPostingSubset(q, subset) {
    if (subset === 'settled') return q.eq('is_settled', true);
    if (subset === 'unsettled') return q.or('is_settled.is.null,is_settled.eq.false');
    if (subset === 'erp_recorded') return q.not('erp_batch_number', 'is', null).neq('erp_batch_number', '');
    if (subset === 'erp_unposted') return q.or('erp_batch_number.is.null,erp_batch_number.eq.');
    return q;
}

/** Exempt payments under the chosen subset, like every other KPI. */
const exemptCountQuery = (view) => applyPostingSubset(
    fawryCountQuery(view).neq('id_status', 'Valid').or(SUPABASE_EXEMPT_OR_FILTER), view.statusFilter);

class DashboardMixin {
    initDashboard() {
        this.initDashboardFilters();

        this.initMonthStrip();

        this.initDashboardFxControls();

        this.initDashboardActions();

        this.initDashboardTableClicks();

        this.initDashboardCopyForEmail();
    }

    initDashboardCopyForEmail() {
        // Copy Table for Email (preserves classic 4-column Outlook/Gmail format)
        const btnCopy = document.getElementById('btn-copy-pivot');
        if (btnCopy) {
            btnCopy.addEventListener('click', () => {
                const table = document.getElementById('dashboard-pivot-table');
                if (!table) return;
                
                const clone = table.cloneNode(true);
                // Collapsed daily rows must not end up in the pasted email
                clone.querySelectorAll('tr').forEach(tr => {
                    if (tr.style.display === 'none') tr.remove();
                });
                // Remove UI-only % Share column & drill-down icons so pasted email stays clean
                clone.querySelectorAll('.pivot-share-col, .no-email-copy').forEach(el => el.remove());

                const headerThCount = clone.querySelectorAll('thead tr:last-child th').length;
                const titleTh = clone.querySelector('.pivot-title');
                if (titleTh && headerThCount > 0) {
                    titleTh.setAttribute('colspan', String(headerThCount));
                }

                clone.querySelectorAll('[data-key-click]').forEach(el => ['role', 'tabindex', 'data-key-click', 'aria-expanded'].forEach(a => el.removeAttribute(a)));

                const cells = clone.querySelectorAll('th, td');
                cells.forEach(c => {
                    c.style.border = '1px solid black';
                    c.style.padding = '5px 8px';
                    c.style.color = '#000';
                    if (c.classList.contains('pivot-title')) {
                        c.style.backgroundColor = '#b4c6e7';
                        c.style.borderBottom = '2px solid black';
                        c.style.textAlign = 'center';
                        c.style.fontWeight = 'bold';
                    }
                    if (c.classList.contains('pivot-header')) {
                        c.style.backgroundColor = '#4472c4';
                        c.style.color = '#ffffff';
                        c.style.textAlign = 'center';
                        c.style.fontWeight = 'bold';
                    }
                    if (c.classList.contains('pivot-row-label') || c.classList.contains('pivot-col-label')) {
                        c.style.backgroundColor = '#e9e9e9';
                        c.style.fontWeight = 'bold';
                        if (c.classList.contains('pivot-row-label')) c.style.textAlign = 'left';
                    }
                    if (c.classList.contains('highlight-col') || c.classList.contains('highlight-cell')) {
                        c.style.backgroundColor = '#ffff00';
                    }
                    if (c.parentNode.parentNode.tagName === 'TFOOT') {
                        c.style.fontWeight = 'bold';
                        c.style.borderTop = '2px solid black';
                    }
                    if (c.cellIndex === 0) {
                        c.style.textAlign = 'left';
                    } else {
                        c.style.textAlign = 'right';
                    }
                });

                const htmlStr = `<table style="border-collapse: collapse; font-family: Arial, sans-serif; font-size: 14px; width: 600px; border: 2px solid black;">${clone.innerHTML}</table>`;
                
                const blobHtml = new Blob([htmlStr], { type: "text/html" });
                const blobText = new Blob([clone.innerText], { type: "text/plain" });
                const data = [new ClipboardItem({
                    "text/plain": blobText,
                    "text/html": blobHtml,
                })];

                navigator.clipboard.write(data).then(() => {
                    const orig = btnCopy.innerHTML;
                    btnCopy.classList.add('is-copied');
                    btnCopy.innerHTML = '<i data-lucide="check" class="copy-morph-check"></i> Copied!';
                    renderIcons(btnCopy);
                    setTimeout(() => {
                        btnCopy.classList.remove('is-copied');
                        btnCopy.innerHTML = orig;
                        renderIcons(btnCopy);
                    }, 1800);
                }).catch(err => {
                    Toast.show('Failed to copy: ' + err.message, 'error');
                });
            });
        }
    }

    initDashboardTableClicks() {
        // Add event delegation for expand/collapse month rows and row drill-down
        const pivotBody = document.getElementById('dashboard-pivot-body');
        if (pivotBody) {
            pivotBody.addEventListener('click', (e) => {
                const monthRow = e.target.closest('.month-row');
                if (monthRow) {
                    const monthKey = monthRow.getAttribute('data-month');
                    const toggleContainer = monthRow.querySelector('.month-toggle');
                    const dayRows = pivotBody.querySelectorAll(`.day-row.month-${monthKey}`);
                    
                    if (toggleContainer.classList.contains('expanded')) {
                        toggleContainer.classList.remove('expanded');
                        dayRows.forEach(r => r.style.display = 'none');
                    } else {
                        toggleContainer.classList.add('expanded');
                        dayRows.forEach((r, idx) => {
                            r.style.display = 'table-row';
                            if (idx < 31) {
                                r.classList.remove('is-expanding');
                                void r.offsetWidth;
                                r.classList.add('is-expanding');
                                setTimeout(() => r.classList.remove('is-expanding'), 220);
                            }
                        });
                    }
                    toggleContainer.setAttribute('aria-expanded', String(toggleContainer.classList.contains('expanded')));
                    const allToggles = Array.from(pivotBody.querySelectorAll('.month-toggle'));
                    const anyCollapsed = allToggles.some(t => !t.classList.contains('expanded'));
                    const labelEl = document.getElementById('dashboard-toggle-months-label');
                    if (labelEl) labelEl.textContent = anyCollapsed ? 'Expand All Months' : 'Collapse All Months';
                    return;
                }

                const drillRow = e.target.closest('tr[data-drill-key]');
                if (drillRow) {
                    const groupBy = drillRow.getAttribute('data-drill-group');
                    const key = drillRow.getAttribute('data-drill-key');
                    if (groupBy && key) {
                        this.drillDownFromDashboard({ type: 'row', groupBy, key });
                    }
                }
            });
        }
    }

    initDashboardActions() {
        // Expand / Collapse All Months button
        document.getElementById('btn-dashboard-toggle-months')?.addEventListener('click', () => {
            const pivotBody = document.getElementById('dashboard-pivot-body');
            if (!pivotBody) return;
            const toggles = Array.from(pivotBody.querySelectorAll('.month-toggle'));
            const dayRows = Array.from(pivotBody.querySelectorAll('.day-row'));
            if (toggles.length === 0) return;

            const anyCollapsed = toggles.some(t => !t.classList.contains('expanded'));
            toggles.forEach(t => {
                t.classList.toggle('expanded', anyCollapsed);
                t.setAttribute('aria-expanded', String(anyCollapsed));
            });
            dayRows.forEach((r, idx) => {
                r.style.display = anyCollapsed ? 'table-row' : 'none';
                if (anyCollapsed && idx < 24) {
                    r.classList.remove('is-expanding');
                    void r.offsetWidth;
                    r.classList.add('is-expanding');
                    setTimeout(() => r.classList.remove('is-expanding'), 220);
                }
            });

            const labelEl = document.getElementById('dashboard-toggle-months-label');
            if (labelEl) {
                labelEl.textContent = anyCollapsed ? 'Collapse All Months' : 'Expand All Months';
            }
        });

        // Export Pivot to Excel
        document.getElementById('btn-export-pivot')?.addEventListener('click', () => {
            this.exportDashboardPivotExcel();
        });

        // KPI Stat Cards Drill-Down
        document.getElementById('dashboard-stats-row')?.addEventListener('click', (e) => {
            const card = e.target.closest('[data-dash-drill]');
            if (!card) return;
            const drillType = card.getAttribute('data-dash-drill');
            this.drillDownFromDashboard({ type: drillType });
        });

        // Top Categories Bar Drill-Down
        document.getElementById('dashboard-top-categories')?.addEventListener('click', (e) => {
            const badge = e.target.closest('[data-dash-category]');
            if (!badge) return;
            const cat = badge.getAttribute('data-dash-category');
            if (cat) {
                this.drillDownFromDashboard({ type: 'row', groupBy: 'mapping', key: cat });
            }
        });

        // Morning Checklist Action Pills
        document.getElementById('dashboard-morning-checklist')?.addEventListener('click', (e) => {
            const pill = e.target.closest('[data-checklist-action]');
            if (!pill) return;
            this.handleChecklistAction(pill.getAttribute('data-checklist-action'));
        });
    }

    initDashboardFxControls() {
        // USD -> EGP Daily Exchange Rate Controls
        this.fxStore = loadFxStore();
        this.fxDbLoaded = false;
        this.fxNoonTimer = null;
        this.scheduleDailyFxNoonSync();

        const fxModeEl = document.getElementById('dashboard-fx-mode');
        const fxRateInput = document.getElementById('dashboard-fx-rate-input');
        const btnSyncFx = document.getElementById('btn-dash-sync-fx');
        const btnApplyFx = document.getElementById('btn-dash-apply-fx');

        if (fxModeEl) {
            fxModeEl.value = this.fxStore.mode || 'historical';
            fxModeEl.addEventListener('change', () => {
                this.fxStore.mode = fxModeEl.value || 'historical';
                saveFxStore(this.fxStore);
                this.updateDashboardFxUI();
                this.loadDashboard();
            });
        }

        if (btnSyncFx) {
            btnSyncFx.addEventListener('click', async () => {
                const origHtml = btnSyncFx.innerHTML;
                btnSyncFx.disabled = true;
                btnSyncFx.innerHTML = '<i data-lucide="loader" class="spin" style="width:12px;height:12px;"></i> Syncing';
                try {
                    const foreignDates = (this.foreignTransactions || [])
                        .map(r => toDateOnly(r.value_date || r.payment_date || r.transaction_date))
                        .filter(Boolean);
                    const res = await this.syncDashboardFxRates({ dates: foreignDates, forceLatest: true });
                    this.updateDashboardFxUI();
                    await this.loadDashboard();
                    const active = resolveUsdToEgpRate(toDateOnly(new Date()), this.fxStore);
                    if (active.rate > 0) {
                        Toast.show(`FX synced (${res.updatedCount} rate(s) updated) · 1 USD = ${active.rate.toFixed(4)} EGP`, 'success');
                    } else {
                        Toast.show('Could not fetch online FX rate right now — enter a Manual Rate Override instead.', 'warning');
                    }
                } finally {
                    btnSyncFx.disabled = false;
                    btnSyncFx.innerHTML = origHtml;
                    if (window.lucide) lucide.createIcons({ root: document.getElementById('dashboard-fx-card') });
                }
            });
        }

        if (btnApplyFx && fxRateInput) {
            btnApplyFx.addEventListener('click', async () => {
                const val = parseFloat(fxRateInput.value);
                if (!val || val <= 0) {
                    Toast.show('Enter a valid positive USD → EGP rate (e.g. 49.50)', 'warning');
                    fxRateInput.focus();
                    return;
                }
                const todayStr = getEgyptDateTimeParts().dateStr;
                this.fxStore = setManualFxRate(this.fxStore, {
                    dateStr: todayStr,
                    rate: val,
                    applyAsLatest: true,
                    customMode: true
                });
                saveFxStore(this.fxStore);
                if (fxModeEl) fxModeEl.value = 'custom';
                try {
                    await supabase.from('exchange_rates').upsert([{
                        rate_date: todayStr,
                        currency_pair: 'USD_EGP',
                        rate: val,
                        source: 'manual',
                        updated_by: this.currentUser?.email || 'manual'
                    }], { onConflict: 'rate_date,currency_pair' });
                } catch (_e) {
                    // localStorage already persisted
                }
                this.updateDashboardFxUI();
                await this.loadDashboard();
                Toast.show(`Applied custom USD → EGP rate: ${val.toFixed(4)} EGP`, 'success');
            });
        }

        this.updateDashboardFxUI();
    }

    initDashboardFilters() {
        const now = new Date();
        const dateFrom = document.getElementById('dashboard-date-from');
        const dateTo = document.getElementById('dashboard-date-to');
        const fmtLocal = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

        if (dateFrom && dateTo) {
            dateFrom.value = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
            const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
            dateTo.value = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
            
            dateFrom.addEventListener('change', () => this.loadDashboard());
            dateTo.addEventListener('change', () => this.loadDashboard());
        }

        // Date Range Presets
        document.querySelectorAll('[data-dash-preset]').forEach(btn => {
            btn.addEventListener('click', () => {
                const preset = btn.getAttribute('data-dash-preset');
                const today = new Date();
                let start = new Date(today);
                let end = new Date(today);

                if (preset === 'today') {
                    // today to today
                } else if (preset === 'yesterday') {
                    start.setDate(today.getDate() - 1);
                    end.setDate(today.getDate() - 1);
                } else if (preset === '7d') {
                    start.setDate(today.getDate() - 6);
                } else if (preset === 'this_month') {
                    start = new Date(today.getFullYear(), today.getMonth(), 1);
                    end = new Date(today.getFullYear(), today.getMonth() + 1, 0);
                } else if (preset === 'last_month') {
                    start = new Date(today.getFullYear(), today.getMonth() - 1, 1);
                    end = new Date(today.getFullYear(), today.getMonth(), 0);
                } else if (preset === 'this_year') {
                    start = new Date(today.getFullYear(), 0, 1);
                    end = new Date(today.getFullYear(), 11, 31);
                } else if (preset === 'all_time') {
                    start = new Date(2020, 0, 1);
                    end = new Date(today.getFullYear() + 1, 11, 31);
                }

                if (dateFrom && dateTo) {
                    dateFrom.value = fmtLocal(start);
                    dateTo.value = fmtLocal(end);
                    this.loadDashboard();
                }
            });
        });

        ['dashboard-group-by', 'dashboard-sort-by', 'dashboard-status-filter', 'dashboard-show-share'].forEach(id => {
            document.getElementById(id)?.addEventListener('change', () => this.loadDashboard());
        });

        const checkboxes = document.querySelectorAll('#dashboard-bank-filters input[type="checkbox"]');
        checkboxes.forEach(cb => {
            cb.addEventListener('change', () => this.loadDashboard());
        });

        document.getElementById('btn-refresh-dashboard')?.addEventListener('click', () => this.loadDashboard({ force: true }));
    }

    /** Opens the screen behind a figure. `from`, `to` and `banks` replace the dashboard's own choice. */
    drillDownFromDashboard({ type, groupBy, key, from, to, banks } = {}) {
        const dateFrom = from || document.getElementById('dashboard-date-from')?.value || '';
        const dateTo = to || document.getElementById('dashboard-date-to')?.value || '';
        const checkboxes = document.querySelectorAll('#dashboard-bank-filters input[type="checkbox"]:checked');
        const selectedBanks = banks || Array.from(checkboxes).map(cb => cb.value);

        if (type === 'erp_export') {
            this._erpPinnedApplied = true; // what was clicked wins over the pinned view
            const erpFrom = document.getElementById('erp-filter-date-from');
            const erpTo = document.getElementById('erp-filter-date-to');
            if (erpFrom && dateFrom) erpFrom.value = dateFrom;
            if (erpTo && dateTo) erpTo.value = dateTo;
            document.querySelector('.nav-link[data-tab="erp-export"]')?.click();
            this.loadErpExport({ refresh: true });
            return;
        }

        if (selectedBanks.length === 1 && selectedBanks[0] === DEFAULT_FOREIGN_BANK) {
            const fxFrom = document.getElementById('foreign-date-from');
            const fxTo = document.getElementById('foreign-date-to');
            if (type === 'row' && groupBy === 'date' && key) {
                if (fxFrom) fxFrom.value = key;
                if (fxTo) fxTo.value = key;
            } else {
                if (fxFrom) fxFrom.value = dateFrom;
                if (fxTo) fxTo.value = dateTo;
            }
            this.foreignQuickFilter = type === 'invalid_tx' ? 'needs_id' : 'all';
            document.querySelector('.nav-link[data-tab="foreign-transactions"]')?.click();
            this.loadForeignTransactions();
            return;
        }

        if (type === 'invalid_tx') {
            const amFrom = document.getElementById('automatcher-date-from');
            const amTo = document.getElementById('automatcher-date-to');
            if (amFrom && dateFrom) amFrom.value = dateFrom;
            if (amTo && dateTo) amTo.value = dateTo;
            document.querySelector('.nav-link[data-tab="automatcher"]')?.click();
            this.runAutoMatcher();
            return;
        }

        // Otherwise drill down into Orders Transactions
        const txFrom = document.getElementById('filter-date-from');
        const txTo = document.getElementById('filter-date-to');
        const txSearch = document.getElementById('search-input');

        this._txPinnedApplied = true; // what was clicked wins over the pinned view
        if (txSearch) txSearch.value = '';
        this.headerFilters.transactions = {};
        if (selectedBanks.length === 1) {
            this.headerFilters.transactions.bank = [...selectedBanks];
        }

        if (type === 'row' && groupBy === 'date' && key) {
            if (txFrom) txFrom.value = key;
            if (txTo) txTo.value = key;
            this.txQuickFilter = 'all';
        } else {
            if (txFrom) txFrom.value = dateFrom;
            if (txTo) txTo.value = dateTo;
            this.txQuickFilter = 'all';

            if (type === 'valid_tx') {
                this.headerFilters.transactions.id_status = ['Valid'];
            } else if (type === 'unsettled_tx') {
                this.txQuickFilter = 'unsettled';
            } else if (type === 'row' && groupBy && key) {
                if (groupBy === 'mapping' || groupBy === 'second_mapping') {
                    this.headerFilters.transactions[groupBy] = [key === 'Unmapped' ? '(Empty / Unmapped)' : key];
                } else if (groupBy === 'item_name') {
                    this.headerFilters.transactions.item_name = [key];
                }
            }
        }

        // Sync Quick Filter buttons UI on Transactions view
        document.querySelectorAll('[data-tx-quick-filter]').forEach(b => {
            const isMatch = b.getAttribute('data-tx-quick-filter') === (this.txQuickFilter || 'all');
            b.classList.toggle('btn-primary', isMatch);
            b.classList.toggle('btn-outline', !isMatch);
        });
        document.querySelectorAll('[data-table="transactions"] .header-filter-icon').forEach(icon => {
            const col = icon.closest('.th-filter-wrapper')?.dataset.column;
            const hasActive = Boolean(col && this.headerFilters.transactions[col] && this.headerFilters.transactions[col].length > 0);
            icon.classList.toggle('active', hasActive);
        });

        this.currentPage = 1;
        this.invalidateTabs('transactions'); // the rows loaded before belong to the previous filters
        document.querySelector('.nav-link[data-tab="transactions"]')?.click();
    }

    exportDashboardPivotExcel() {
        const table = document.getElementById('dashboard-pivot-table');
        if (!table) return;

        const tbody = table.querySelector('tbody');
        const visibleBodyRows = Array.from(tbody ? tbody.querySelectorAll('tr') : []).filter(tr => {
            if (tr.style.display === 'none') return false;
            const tds = tr.querySelectorAll('td');
            if (tds.length <= 1) return false; // Skip "Loading..." or "No data" placeholder row
            return true;
        });

        const report = this.lastDashboardReport;
        if (visibleBodyRows.length === 0 && (!report || (!report.dailyRows?.length && !report.groupedRows?.length))) {
            Toast.show('No pivot data available to export.', 'warning');
            return;
        }

        const dateFrom = document.getElementById('dashboard-date-from')?.value || 'Start';
        const dateTo = document.getElementById('dashboard-date-to')?.value || 'End';
        const groupBy = document.getElementById('dashboard-group-by')?.value || 'date';

        if (typeof XLSX === 'undefined' || !XLSX.utils || typeof XLSX.writeFile !== 'function') {
            ensureXlsx()
                .then(() => {
                    if (typeof XLSX !== 'undefined' && XLSX.utils) {
                        this.exportDashboardPivotExcel();
                    } else {
                        Toast.show('Excel library not loaded.', 'error');
                    }
                })
                .catch(() => Toast.show('Excel library not loaded.', 'error'));
            return;
        }

        const wb = XLSX.utils.book_new();

        const buildStyledPivotSheet = (titleText, colHeaders, dataRows, totalRow) => {
            const numCols = colHeaders.length || 4;
            const aoa = [];
            const titleRow = new Array(numCols).fill('');
            titleRow[0] = titleText;
            aoa.push(titleRow);
            aoa.push(colHeaders.map(h => sanitizeExcelValue(h)));

            dataRows.forEach(r => {
                aoa.push(r.map((val, idx) => (idx === 0 || typeof val === 'string') ? sanitizeExcelValue(val) : val));
            });

            if (totalRow && totalRow.length > 0) {
                aoa.push(totalRow.map((val, idx) => (idx === 0 || typeof val === 'string') ? sanitizeExcelValue(val) : val));
            }

            const ws = XLSX.utils.aoa_to_sheet(aoa);
            if (numCols > 1) {
                ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: numCols - 1 } }];
            }
            for (let r = 2; r < aoa.length; r++) {
                for (let c = 1; c < numCols; c++) {
                    const cellRef = XLSX.utils.encode_cell({ r, c });
                    if (ws[cellRef] && typeof ws[cellRef].v === 'number') {
                        ws[cellRef].z = '#,##0.00';
                    }
                }
            }
            ws['!cols'] = colHeaders.map((h, idx) => ({ wch: idx === 0 ? 28 : Math.max(18, String(h).length + 4) }));
            return ws;
        };

        if (report && Array.isArray(report.colHeaders) && report.colHeaders.length > 0) {
            if (report.groupBy === 'date') {
                // Sheet 1: Daily Pivot (no double-counting with monthly rows)
                const dailyWs = buildStyledPivotSheet(
                    `${report.titleText || 'Total Collection Report'} - Daily Breakdown`,
                    report.colHeaders,
                    report.dailyRows || [],
                    report.grandTotalRow || []
                );
                XLSX.utils.book_append_sheet(wb, dailyWs, 'Daily Pivot');

                // Sheet 2: Monthly Summary
                if (Array.isArray(report.monthlyRows) && report.monthlyRows.length > 0) {
                    const monthlyHeaders = [...report.colHeaders];
                    monthlyHeaders[0] = 'Month';
                    const monthlyWs = buildStyledPivotSheet(
                        `${report.titleText || 'Total Collection Report'} - Monthly Summary`,
                        monthlyHeaders,
                        report.monthlyRows,
                        report.grandTotalRow || []
                    );
                    XLSX.utils.book_append_sheet(wb, monthlyWs, 'Monthly Summary');
                }
            } else {
                // Category / Bank / Status Pivot
                const groupedWs = buildStyledPivotSheet(
                    report.titleText || 'Total Collection Report',
                    report.colHeaders,
                    report.groupedRows || [],
                    report.grandTotalRow || []
                );
                XLSX.utils.book_append_sheet(wb, groupedWs, 'Category Pivot');
            }

            // Sheet 3: Executive Summary & KPIs
            if (Array.isArray(report.summaryAoa) && report.summaryAoa.length > 0) {
                const summaryWs = XLSX.utils.aoa_to_sheet(report.summaryAoa);
                for (let r = 0; r < report.summaryAoa.length; r++) {
                    for (let c = 1; c < (report.summaryAoa[r]?.length || 0); c++) {
                        const cellRef = XLSX.utils.encode_cell({ r, c });
                        if (summaryWs[cellRef] && typeof summaryWs[cellRef].v === 'number') {
                            summaryWs[cellRef].z = '#,##0.00';
                        }
                    }
                }
                summaryWs['!cols'] = [{ wch: 32 }, { wch: 22 }, { wch: 22 }, { wch: 20 }, { wch: 24 }];
                XLSX.utils.book_append_sheet(wb, summaryWs, 'Executive Summary');
            }
        } else {
            // Fallback DOM scrape if report state wasn't populated
            const headerRows = table.querySelectorAll('thead tr');
            const titleText = (headerRows[0]?.textContent || 'Total Collection Report').trim();
            const colHeaderCells = Array.from((headerRows[1] || headerRows[0])?.querySelectorAll('th') || []);
            const colHeaders = colHeaderCells.map(th => th.textContent.trim());

            const parseCellVal = (td, colIdx) => {
                const raw = (td.textContent || '').trim();
                if (colIdx === 0) return sanitizeExcelValue(raw);
                if (td.classList.contains('pivot-share-col') || raw.endsWith('%')) return sanitizeExcelValue(raw);
                const cleaned = raw.replace(/,/g, '');
                const num = Number(cleaned);
                return (!isNaN(num) && cleaned !== '') ? num : sanitizeExcelValue(raw);
            };

            const bodyRows = visibleBodyRows.map(tr => Array.from(tr.querySelectorAll('td')).map((td, idx) => parseCellVal(td, idx)));
            const tfootTr = table.querySelector('tfoot tr');
            const totalRow = tfootTr ? Array.from(tfootTr.querySelectorAll('td')).map((td, idx) => parseCellVal(td, idx)) : [];
            const ws = buildStyledPivotSheet(titleText, colHeaders, bodyRows, totalRow);
            XLSX.utils.book_append_sheet(wb, ws, 'Total Fawry Collection');
        }

        writeCompressedExcel(wb, `Collection_Report_${groupBy}_${dateFrom}_to_${dateTo}.xlsx`);
        Toast.show('Dashboard report exported to Excel!', 'success');
    }

    updateDashboardFxUI() {
        if (!this.fxStore) this.fxStore = loadFxStore();
        const modeEl = document.getElementById('dashboard-fx-mode');
        const inputEl = document.getElementById('dashboard-fx-rate-input');
        const badgeEl = document.getElementById('dashboard-fx-badge');
        const statusEl = document.getElementById('dashboard-fx-status');

        const mode = this.fxStore.mode || 'historical';
        if (modeEl && modeEl.value !== mode) modeEl.value = mode;

        const todayStr = getEgyptDateTimeParts().dateStr;
        const resolved = resolveUsdToEgpRate(todayStr, this.fxStore);

        if (badgeEl) {
            badgeEl.textContent = resolved.rate > 0
                ? `1 USD = ${resolved.rate.toFixed(4)} EGP`
                : 'Not synced';
            badgeEl.style.color = resolved.rate > 0 ? 'var(--success)' : 'var(--text-muted)';
        }

        if (inputEl && document.activeElement !== inputEl) {
            if (mode === 'custom' && this.fxStore.customRate > 0) {
                inputEl.value = String(this.fxStore.customRate);
            } else if (!inputEl.value && resolved.rate > 0) {
                inputEl.placeholder = resolved.rate.toFixed(4);
            }
        }

        if (statusEl) {
            const count = Object.keys(this.fxStore.ratesByDate || {}).length;
            if (mode === 'custom' && this.fxStore.customRate > 0) {
                statusEl.textContent = `Custom manual override active (${this.fxStore.customRate.toFixed(4)} EGP/USD across all foreign deposits).`;
            } else if (mode === 'latest') {
                statusEl.textContent = resolved.rate > 0
                    ? `Latest daily rate (${resolved.rateDate || todayStr}, ${resolved.source}) · auto-updates daily 12:00 PM Egypt.`
                    : `Click Sync or enter a Manual Rate Override to convert USD → EGP.`;
            } else {
                statusEl.textContent = count > 0
                    ? `Per-Tx Value Date active (${count} cached rate${count === 1 ? '' : 's'}) · auto-updates daily 12:00 PM Egypt.`
                    : `Per-Tx Value Date active · auto-updates daily at 12:00 PM Egypt.`;
            }
        }
    }

    scheduleDailyFxNoonSync() {
        if (this.fxNoonTimer) {
            clearTimeout(this.fxNoonTimer);
            this.fxNoonTimer = null;
        }
        const runNoonSyncIfDue = async () => {
            try {
                if (!this.fxStore) this.fxStore = loadFxStore();
                if (isRateStaleForEgyptNoon(this.fxStore.latest)) {
                    await this.syncDashboardFxRates();
                    if (typeof document !== 'undefined' && document.getElementById('dashboard-view')?.classList.contains('active')) {
                        await this.loadDashboard?.();
                    }
                }
            } catch (_e) {
                // Keep UI resilient if offline at noon; next visibilitychange or Dashboard load retries
            }
        };

        const delayMs = getMsUntilNextEgyptNoon();
        const safeDelayMs = Math.min(Math.max(1000, delayMs), 2147483647);
        this.fxNoonTimer = setTimeout(async () => {
            await runNoonSyncIfDue();
            this.scheduleDailyFxNoonSync();
        }, safeDelayMs);
        if (typeof this.fxNoonTimer?.unref === 'function') {
            this.fxNoonTimer.unref();
        }

        if (typeof document !== 'undefined' && !this._fxVisibilityBound) {
            this._fxVisibilityBound = true;
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'visible') {
                    runNoonSyncIfDue();
                }
            });
        }
    }

    async syncDashboardFxRates({ dates = [], forceLatest = false } = {}) {
        if (!this.fxStore) this.fxStore = loadFxStore();

        const shouldCheckDb = !this.fxDbLoaded || forceLatest || isRateStaleForEgyptNoon(this.fxStore.latest);
        if (shouldCheckDb) {
            this.fxDbLoaded = true;
            try {
                const { data, error } = await supabase
                    .from('exchange_rates')
                    .select('rate_date, rate, source, updated_at')
                    .eq('currency_pair', 'USD_EGP')
                    .order('rate_date', { ascending: false });
                if (!error && Array.isArray(data)) {
                    for (const row of data) {
                        const d = toDateOnly(row.rate_date);
                        const r = Number(row.rate);
                        if (!d || !(r > 0)) continue;
                        const existing = this.fxStore.ratesByDate[d];
                        const incomingMs = row.updated_at ? Date.parse(row.updated_at) : NaN;
                        const existingMs = existing?.updatedAt ? Date.parse(existing.updatedAt) : NaN;
                        const incomingIsNewerAuto = existing
                            && existing.source !== 'manual'
                            && (row.source || 'auto') !== 'manual'
                            && Number.isFinite(incomingMs)
                            && (!Number.isFinite(existingMs) || incomingMs > existingMs);
                        // Prefer manual override or fresher server timestamp
                        if (!existing || (row.source === 'manual' && existing.source !== 'manual') || incomingIsNewerAuto) {
                            this.fxStore.ratesByDate[d] = {
                                rate: r,
                                source: row.source || 'auto',
                                provider: 'supabase',
                                updatedAt: row.updated_at || ''
                            };
                        }
                    }
                    const sortedDates = Object.keys(this.fxStore.ratesByDate).sort();
                    const newest = sortedDates[sortedDates.length - 1];
                    const newestEntry = newest ? this.fxStore.ratesByDate[newest] : null;
                    const latestMs = this.fxStore.latest?.updatedAt ? Date.parse(this.fxStore.latest.updatedAt) : NaN;
                    const newestMs = newestEntry?.updatedAt ? Date.parse(newestEntry.updatedAt) : NaN;
                    const sameDateFresher = this.fxStore.latest?.date === newest
                        && this.fxStore.latest?.source !== 'manual'
                        && (newestEntry?.source === 'manual' || (Number.isFinite(newestMs) && (!Number.isFinite(latestMs) || newestMs > latestMs)));
                    if (newest && (!this.fxStore.latest || this.fxStore.latest.date < newest || sameDateFresher)) {
                        this.fxStore.latest = {
                            date: newest,
                            rate: newestEntry.rate,
                            source: newestEntry.source,
                            updatedAt: newestEntry.updatedAt
                        };
                    }
                    saveFxStore(this.fxStore);
                }
            } catch (_e) {
                // Table may not exist yet; continue smoothly with localStorage cache + live API
            }
        }

        const res = await syncMissingFxRates(dates, this.fxStore, { forceLatest });
        if (res.updatedRecords.length > 0 || res.latestUpdated) {
            saveFxStore(this.fxStore);
            try {
                if (res.updatedRecords.length > 0) {
                    const dbPayload = res.updatedRecords.map(rec => ({
                        rate_date: rec.rate_date,
                        currency_pair: 'USD_EGP',
                        rate: rec.rate,
                        source: rec.source || 'auto',
                        updated_at: rec.updatedAt || new Date().toISOString()
                    }));
                    await supabase.from('exchange_rates').upsert(dbPayload, { onConflict: 'rate_date,currency_pair' });
                }
            } catch (_e) {
                // Ignore if DB table not migrated yet
            }
        }
        this.updateDashboardFxUI();
        return res;
    }

    /** What the user chose on the dashboard, or null when a date is missing. */
    readDashboardFilters() {
        const valueOf = (id) => document.getElementById(id)?.value;
        const dateFrom = valueOf('dashboard-date-from');
        const dateTo = valueOf('dashboard-date-to');
        if (!dateFrom || !dateTo) return null;

        const shareBox = document.getElementById('dashboard-show-share');
        const showShare = shareBox ? shareBox.checked : true;
        const selectedBanks = Array.from(document.querySelectorAll('#dashboard-bank-filters input[type="checkbox"]:checked')).map(cb => cb.value);
        const fawryBanks = selectedBanks.filter(b => b !== DEFAULT_FOREIGN_BANK);
        const includeForeign = selectedBanks.includes(DEFAULT_FOREIGN_BANK);
        return {
            dateFrom,
            dateTo,
            groupBy: valueOf('dashboard-group-by') || 'date',
            sortBy: valueOf('dashboard-sort-by') || 'default',
            statusFilter: valueOf('dashboard-status-filter') || 'all',
            showShare,
            selectedBanks,
            fawryBanks,
            includeForeign,
            totalColSpan: fawryBanks.length + (includeForeign ? 2 : 0) + 2 + (showShare ? 1 : 0)
        };
    }

    /** Loads and draws the dashboard: filters → rows → totals → table → KPI cards. */
    async loadDashboard({ force = false } = {}) {
        const view = this.readDashboardFilters();
        if (!view) return;

        // Keep the address on the dates and filters shown, so a refresh or a copied link matches them.
        if (document.querySelector('.nav-link.active[data-tab="dashboard"]')) this.syncRouteToUrl?.();

        // Only the newest request may draw: a slow older one must not overwrite it.
        const requestId = (this._dashboardRequestId = (this._dashboardRequestId || 0) + 1);
        const isStale = () => requestId !== this._dashboardRequestId;

        setText('dashboard-period-subtitle', `Period: ${view.dateFrom} to ${view.dateTo}, ${SUBSET_LABELS[view.statusFilter] || 'All Transactions'}`);

        this.loadMonthStrip(view, { force });
        // The figures on screen belong to the previous choice until the new ones are drawn.
        const figures = document.getElementById('dashboard-stats-row');
        figures?.classList.add('is-updating');

        const tbody = document.getElementById('dashboard-pivot-body');
        const tfoot = document.getElementById('dashboard-pivot-foot');
        if (!tbody || !tfoot) return;
        if (view.selectedBanks.length === 0) {
            this.renderDashboardWithoutBanks(tbody, tfoot);
            figures?.classList.remove('is-updating');
            return;
        }
        tbody.innerHTML = `<tr><td colspan="${view.totalColSpan}" style="text-align: center;">Loading...</td></tr>`;
        tfoot.replaceChildren();

        try {
            const fawry = await this.fetchFawryDashboardRows(view, { force, isStale });
            if (isStale()) return;
            const foreign = await this.fetchForeignDashboardRows(view);
            if (isStale()) return;
            this._stripRatesKnown = true;
            this.renderMonthStrip();

            const rows = [...fawry.rows, ...foreign.rows];
            const totals = sumBankTotals(rows, view.selectedBanks);
            this.renderDashboardBankSplit(view, totals, foreign.fxMissingCount);

            const pivot = buildPivot(rows, view, totals.bankTotals);
            const colHeaders = this.renderDashboardPivot(view, pivot, tbody, tfoot);

            const counts = await this.countDashboardKpis(view, fawry, foreign.rows, isStale);
            if (!counts) return;
            const kpis = deriveKpis(counts, totals.bankTotals.Total || 0);
            const insights = deriveInsights(fawry.summary, totals.split);
            this.renderDashboardKpis(kpis, totals.activeDayCount);
            figures?.classList.remove('is-updating');
            this.renderDashboardTopCategories(kpis);
            this.renderDashboardInsights(insights);

            this.lastDashboardReport = {
                titleText: 'Total Collection (EGP Equivalent)',
                groupBy: view.groupBy,
                dateFrom: view.dateFrom,
                dateTo: view.dateTo,
                colHeaders,
                dailyRows: pivot.dailyRows,
                monthlyRows: pivot.monthlyRows,
                groupedRows: pivot.groupedRows,
                grandTotalRow: pivot.grandTotalRow,
                summaryAoa: buildSummarySheet({
                    view, kpis, insights,
                    split: totals.split,
                    activeDayCount: totals.activeDayCount,
                    fx: resolveUsdToEgpRate(view.dateTo, this.fxStore)
                })
            };

            this.updateSidebarBadges();
            this.loadMorningChecklist({ force });
            this.markTabLoaded('dashboard');
            renderIcons(document.getElementById('view-dashboard'));
        } catch (err) {
            if (isStale()) return;
            figures?.classList.remove('is-updating');
            tbody.innerHTML = `<tr><td colspan="${view.totalColSpan}" style="color: var(--danger);">Error: ${escapeHTML(err.message)}</td></tr>`;
        }
    }

    renderDashboardWithoutBanks(tbody, tfoot) {
        this.lastDashboardExportRows = [];
        this.lastDashboardReport = null;
        tbody.innerHTML = '<tr><td colspan="2" style="text-align: center;">No bank selected</td></tr>';
        tfoot.innerHTML = '<tr><td>Grand Total</td><td>0.00</td></tr>';
        showMoney('stat-total-collections', 0);
        showCount('stat-total-transactions', 0);
        showPercent('stat-valid-pct', 0, 'success');
        showCount('stat-errors', 0);
        setText('stat-avg-tx', 'Avg: EGP 0.00 / tx');
        setText('stat-active-days', '0 active days');
        setText('stat-valid-count', '0 valid tx');
        setText('stat-unmapped-count', '0 unmapped item(s)');
        showPercent('stat-settled-pct', 0, 'info');
        setText('stat-settled-sub', '0 settled • 0 unsettled');
        showPercent('stat-erp-pct', 0, 'primary');
        setText('stat-erp-sub', '0 posted • 0 unposted');
        ['NUADCB136', 'NUADIB64', DEFAULT_FOREIGN_BANK].forEach(b => setText(`dash-bank-badge-${b}`, '0.00'));
        showMoney('dashboard-split-cb136-val', 0);
        showMoney('dashboard-split-ib64-val', 0);
        showMoney('dashboard-split-misrusd5-val', 0, 'USD');
        setText('dashboard-split-misrusd5-egp', '(≈ EGP 0.00)');
        ['cb136', 'ib64', 'misrusd5'].forEach(key => setText(`dashboard-split-${key}-pct`, '0%'));
        const topCat = document.getElementById('dashboard-top-categories');
        if (topCat) topCat.innerHTML = '<span style="color: var(--text-muted);">No bank selected</span>';
    }

    /**
     * Fawry rows for the pivot: server totals when available, otherwise every matching payment.
     * `fullRows` says which of the two; `summary` is the get_dashboard_summary answer, if there was one.
     */
    async fetchFawryDashboardRows(view, { force, isStale }) {
        const { dateFrom, dateTo, groupBy, statusFilter, fawryBanks } = view;
        const result = { rows: [], summary: null, fullRows: false };
        if (fawryBanks.length === 0) return result;

        const ofChosenBanks = (rows) => rows.filter(row => fawryBanks.includes(row.bank));
        const toPivotRows = (rows) => ofChosenBanks(rows).map(row => ({
            payment_date: groupBy === 'date' ? row.group_key : null,
            mapping: groupBy === 'mapping' ? row.group_key : null,
            second_mapping: groupBy === 'second_mapping' ? row.group_key : null,
            item_name: groupBy === 'item_name' ? row.group_key : null,
            bank: row.bank,
            item_price: row.total_amount
        }));

        const summary = await this.fetchDashboardSummary(view, { force, isStale });
        if (isStale()) return result;
        if (summary) return { ...result, summary, rows: toPivotRows(summary.pivot) };

        // Older RPCs, kept as fallbacks. They know no subset filter.
        if (statusFilter === 'all') {
            const byGroup = await supabase.rpc('get_dashboard_pivot_by', { start_date: dateFrom, end_date: dateTo, group_col: groupBy });
            if (!byGroup.error && Array.isArray(byGroup.data)) return { ...result, rows: toPivotRows(byGroup.data) };
            if (groupBy === 'date') {
                const byDate = await supabase.rpc('get_dashboard_pivot', { start_date: dateFrom, end_date: dateTo });
                if (!byDate.error && Array.isArray(byDate.data)) {
                    return {
                        ...result,
                        rows: ofChosenBanks(byDate.data).map(row => ({ payment_date: row.payment_date, bank: row.bank, item_price: row.daily_total }))
                    };
                }
            }
        }

        let rows = await fetchAll(
            'transactions',
            'id, payment_date, bank, item_price, mapping, second_mapping, item_name, id_status, is_settled, erp_batch_number',
            q => {
                q = q.gte('payment_date', dateFrom).lte('payment_date', dateTo).in('bank', fawryBanks);
                // "Valid" = not invalid: Valid OR Exempt (Dip / Workshop), same as get_dashboard_summary.
                if (statusFilter === 'valid') return q.or(`id_status.eq.Valid,${SUPABASE_EXEMPT_OR_FILTER}`);
                if (statusFilter === 'invalid') return q.neq('id_status', 'Valid').neq('id_status', 'Exempt');
                return applyPostingSubset(q, statusFilter);
            },
            'id'
        );
        if (statusFilter === 'invalid') rows = rows.filter(tx => !isNonInvalidTransaction(tx));
        return { ...result, rows, fullRows: true };
    }

    /** The get_dashboard_summary answer (kept for 30 seconds), or null when the server cannot give one. */
    async fetchDashboardSummary({ dateFrom, dateTo, groupBy, statusFilter, fawryBanks }, { force, isStale }) {
        const args = { start_date: dateFrom, end_date: dateTo, group_col: groupBy, banks: fawryBanks };
        if (statusFilter !== 'all') args.status_filter = statusFilter;
        const isUsable = (s) => Boolean(s && s.kpis && Array.isArray(s.pivot));

        const key = JSON.stringify(args);
        if (force) this._dashSummaryCache?.delete(key);
        const cached = force ? null : this._dashSummaryCache?.get(key);
        if (cached && (Date.now() - cached.ts) < 30000) return cached.data;

        const mutationAt = this._lastLocalTxMutationAt;
        const { data, error } = await supabase.rpc('get_dashboard_summary', args);
        if (isStale() || error || !isUsable(data)) return null;
        // Figures read before a change made meanwhile are not kept for later.
        if (mutationAt === this._lastLocalTxMutationAt) {
            const cache = (this._dashSummaryCache ??= new Map());
            if (cache.size > 16) cache.delete(cache.keys().next().value);
            cache.set(key, { ts: Date.now(), data });
        }
        return data;
    }

    /** Banque Misr deposits of the period, converted to EGP. Also refreshes the FX panel. */
    async fetchForeignDashboardRows({ dateFrom, dateTo, statusFilter, includeForeign }) {
        if (!includeForeign) {
            this.updateDashboardFxUI();
            return { rows: [], fxMissingCount: 0 };
        }
        let source;
        try {
            source = await this.fetchForeignRowsForErp(dateFrom, dateTo);
        } catch (_) {
            source = (this.foreignTransactions || []).map((r, i) => this.normalizeForeignTransactionRow(r, i));
        }

        const dateOf = (r) => toDateOnly(r.value_date || r.payment_date || r.transaction_date);
        const isSettled = (r) => (r.is_settled !== undefined ? Boolean(r.is_settled) : true);
        const inSubset = {
            valid: isNonInvalidTransaction,
            invalid: (r) => !isNonInvalidTransaction(r),
            settled: isSettled,
            unsettled: (r) => !isSettled(r),
            erp_recorded: (r) => Boolean(r.erp_batch_number),
            erp_unposted: (r) => !r.erp_batch_number
        }[statusFilter] || (() => true);
        const deposits = source
            .map((r, i) => this.normalizeForeignTransactionRow(r, i))
            .filter(r => {
                const pDate = dateOf(r);
                return pDate && pDate >= dateFrom && pDate <= dateTo && inSubset(r);
            });

        if (deposits.length > 0) await this.syncDashboardFxRates({ dates: deposits.map(dateOf) });
        else this.updateDashboardFxUI();

        let fxMissingCount = 0;
        const rows = deposits.map(r => {
            const pDate = dateOf(r);
            const usd = Number(r.amount ?? r.item_price) || 0;
            const fx = convertUsdToEgp(usd, pDate, this.fxStore);
            const fxMissing = !(fx.rate > 0);
            if (fxMissing && usd) fxMissingCount++;
            return {
                payment_date: pDate,
                bank: DEFAULT_FOREIGN_BANK,
                raw_usd: usd,
                // No FX rate: leave the deposit out of EGP totals (never add USD as if it were EGP);
                // the bank split label warns how many deposits could not be converted.
                item_price: fxMissing ? 0 : fx.egpAmount,
                mapping: r.mapping || DEFAULT_FOREIGN_MAPPING,
                second_mapping: r.second_mapping || '',
                item_name: r.description || r.item_name || '',
                id_status: r.id_status,
                is_settled: isSettled(r),
                erp_batch_number: r.erp_batch_number || null
            };
        });
        return { rows, fxMissingCount };
    }

    /** Bank badges, the split bar and its labels. All amounts are compared in EGP. */
    renderDashboardBankSplit({ dateTo }, { bankTotals, split }, fxMissingCount) {
        ['NUADCB136', 'NUADIB64', DEFAULT_FOREIGN_BANK].forEach(b => setText(`dash-bank-badge-${b}`, formatAmount(bankTotals[b] || 0)));
        setText('dashboard-split-cb136-pct', `${split.cb136Pct.toFixed(1)}%`);
        setText('dashboard-split-ib64-pct', `${split.ib64Pct.toFixed(1)}%`);
        setText('dashboard-split-misrusd5-pct', `${split.misrPct.toFixed(1)}%`);

        const bar136 = document.getElementById('dashboard-bar-cb136');
        const bar64 = document.getElementById('dashboard-bar-ib64');
        const barMisr = document.getElementById('dashboard-bar-misrusd5');
        if (bar136 && bar64) {
            const hasMoney = split.combined > 0;
            animateBankSplitWidths([
                { el: bar136, pct: hasMoney ? split.cb136Pct : 34 },
                { el: bar64, pct: hasMoney ? split.ib64Pct : 33 },
                ...(barMisr ? [{ el: barMisr, pct: hasMoney ? split.misrPct : 33 }] : [])
            ]);
        }
        showMoney('dashboard-split-cb136-val', split.cb136);
        showMoney('dashboard-split-ib64-val', split.ib64);
        showMoney('dashboard-split-misrusd5-val', split.misrUsd, 'USD');

        const egp = `≈ EGP ${formatAmount(split.misrEgp)}`;
        let note = `(${egp})`;
        if (!(resolveUsdToEgpRate(dateTo, this.fxStore).rate > 0)) {
            note = fxMissingCount > 0
                ? `(No FX rate synced — ${fxMissingCount} USD deposit(s) not included in EGP totals)`
                : '(No FX rate synced)';
        } else if (fxMissingCount > 0) {
            note = `(${egp}; ${fxMissingCount} deposit(s) without FX rate not included)`;
        }
        setText('dashboard-split-misrusd5-egp', note);
    }

    /** Draws the pivot table and keeps its rows for export. Returns the column names. */
    renderDashboardPivot(view, pivot, tbody, tfoot) {
        this.lastDashboardExportRows = pivot.exportRows;
        document.getElementById('btn-dashboard-toggle-months')?.classList.toggle('hidden', !pivot.multiMonth);
        if (view.groupBy === 'date') setText('dashboard-toggle-months-label', 'Expand All Months');

        tbody.innerHTML = pivot.html;
        tfoot.innerHTML = pivot.footHtml;
        const { colHeaders, headHtml } = buildPivotHead(view);
        const thead = document.querySelector('#dashboard-pivot-table thead');
        if (thead) thead.innerHTML = headHtml;
        return colHeaders;
    }

    /** KPI counts and category totals, or null when a newer request has started. */
    async countDashboardKpis(view, fawry, foreignRows, isStale) {
        const counts = emptyKpiCounts();
        if (fawry.fullRows) {
            countKpiRows(counts, [...fawry.rows, ...foreignRows], 'Unmapped');
            counts.total = fawry.rows.length + foreignRows.length;
            return counts;
        }
        if (fawry.summary) await this.addSummaryKpis(counts, view, fawry.summary);
        else if (view.fawryBanks.length > 0 && !(await this.addQueriedKpis(counts, view, fawry.rows, isStale))) return null;

        counts.total += foreignRows.length;
        countKpiRows(counts, foreignRows);
        return counts;
    }

    /** KPI counts out of the get_dashboard_summary answer. */
    async addSummaryKpis(counts, view, { kpis, categories }) {
        counts.valid = Number(kpis.valid_count) || 0;
        counts.total = Number(kpis.total_count) || 0;
        counts.settled = Number(kpis.settled_count) || 0;
        counts.erp = Number(kpis.erp_count) || 0;
        counts.unmapped = Number(kpis.unmapped_count) || 0;
        if (kpis.exempt_count !== undefined) {
            // Computed by the RPC under the same filters (incl. the subset filter).
            counts.exempt = Number(kpis.exempt_count) || 0;
        } else if (view.statusFilter !== 'invalid') {
            try {
                const { count, error } = await exemptCountQuery(view);
                if (!error) counts.exempt = Number(count) || 0;
            } catch (_) { /* the card then shows no exempt payments */ }
        }
        if (Array.isArray(categories)) categories.forEach(r => addCategoryAmount(counts, r.group_key || 'Unmapped', r.total_amount));
    }

    /** KPI counts by separate queries, for a server without get_dashboard_summary. False when outdated. */
    async addQueriedKpis(counts, view, fawryRows, isStale) {
        const { dateFrom, dateTo, groupBy, fawryBanks } = view;
        const [valid, total, settled, erp, unmapped, exempt, byMapping] = await Promise.all([
            fawryCountQuery(view).eq('id_status', 'Valid'),
            fawryCountQuery(view),
            applyPostingSubset(fawryCountQuery(view), 'settled'),
            applyPostingSubset(fawryCountQuery(view), 'erp_recorded'),
            fawryCountQuery(view).or('mapping.is.null,mapping.eq.'),
            exemptCountQuery(view),
            groupBy === 'mapping'
                ? Promise.resolve({ data: null })
                : supabase.rpc('get_dashboard_pivot_by', { start_date: dateFrom, end_date: dateTo, group_col: 'mapping' })
        ]);
        if (isStale()) return false;
        if (valid.error) throw valid.error;
        if (total.error) throw total.error;
        counts.valid = valid.count || 0;
        counts.total = total.count || 0;
        counts.settled = settled.count || 0;
        counts.erp = erp.count || 0;
        counts.unmapped = unmapped.count || 0;
        counts.exempt = exempt.count || 0;

        const ofChosenBanks = (r) => fawryBanks.includes(r.bank);
        if (groupBy === 'mapping') {
            fawryRows.filter(ofChosenBanks).forEach(tx => addCategoryAmount(counts, tx.mapping || 'Unmapped', tx.item_price));
        } else if (Array.isArray(byMapping?.data)) {
            byMapping.data.filter(ofChosenBanks).forEach(r => addCategoryAmount(counts, r.group_key || 'Unmapped', r.total_amount));
        }
        return true;
    }

    renderDashboardKpis(kpis, activeDayCount) {
        const n = (v) => v.toLocaleString();
        showMoney('stat-total-collections', kpis.totalCollections);
        showCount('stat-total-transactions', kpis.total);
        setText('stat-avg-tx', `Avg: EGP ${formatAmount(kpis.avg)} / tx`);
        setText('stat-active-days', activeDayCount > 0 ? `${activeDayCount} active payment day(s)` : `${n(kpis.total)} matching record(s)`);
        showPercent('stat-valid-pct', kpis.validPct, 'success');
        showCount('stat-errors', kpis.errors);
        setText('stat-valid-count', `${n(kpis.valid)} valid tx${kpis.exempt > 0 ? ` • ${n(kpis.exempt)} exempt` : ''}`);
        setText('stat-unmapped-count', `${n(kpis.unmapped)} unmapped item(s)`);
        showPercent('stat-settled-pct', kpis.settledPct, 'info');
        setText('stat-settled-sub', `${n(kpis.settled)} settled • ${n(kpis.unsettled)} unsettled`);
        showPercent('stat-erp-pct', kpis.erpPct, 'primary');
        setText('stat-erp-sub', `${n(kpis.erp)} posted • ${n(kpis.unposted)} unposted`);
    }

    renderDashboardTopCategories({ categories, totalCollections }) {
        const container = document.getElementById('dashboard-top-categories');
        if (!container) return;
        if (categories.length === 0) {
            container.innerHTML = '<span style="color: var(--text-muted);">No category breakdown for this period</span>';
            return;
        }
        container.innerHTML = categories.slice(0, 4).map(([cat, amt]) => {
            const pct = totalCollections > 0 ? ((amt / totalCollections) * 100).toFixed(1) : '0.0';
            return `<button type="button" class="btn btn-outline btn-sm" data-dash-category="${escapeHTML(cat)}" style="padding: 0.2rem 0.6rem; font-size: 0.79rem; border-radius: 999px; display: inline-flex; align-items: center; gap: 0.35rem;" title="Click to view ${escapeHTML(cat)} transactions">
                            <strong style="color: var(--text-main);">${escapeHTML(cat)}</strong>
                            <span style="color: var(--primary);">EGP ${formatAmount(amt)}</span>
                            <span style="color: var(--text-muted); font-size: 0.79rem;">(${pct}%)</span>
                        </button>`;
        }).join('');
    }

    /** UG vs PG split and the change against the prior period. */
    renderDashboardInsights({ levels, change }) {
        const container = document.getElementById('dashboard-exec-insights');
        if (!container) return;
        const pill = (bg, color, border, title, text) =>
            `<span class="badge" style="background: var(${bg}); color: var(${color}); border: 1px solid var(${border}); padding: 0.22rem 0.6rem; font-size: 0.79rem; font-family: var(--font-mono);" title="${title}">${text}</span>`;
        const pills = [];
        if (levels) {
            pills.push(pill('--primary-soft', '--text-main', '--primary-border',
                'Undergraduate vs Postgraduate Fawry collections in this period',
                `UG ${levels.ugPct}% (EGP ${formatAmount(levels.ug)}) • PG ${levels.pgPct}% (EGP ${formatAmount(levels.pg)})`));
        }
        if (change) {
            const tone = change.pct >= 0 ? '--success' : '--danger';
            pills.push(pill(`${tone}-bg`, tone, `${tone}-border`,
                `Compared to prior period (${escapeHTML(change.from)} to ${escapeHTML(change.to)}: EGP ${formatAmount(change.previous)})`,
                `${change.pct >= 0 ? '▲' : '▼'} ${Math.abs(change.pct).toFixed(1)}% vs prior period`));
        }
        container.innerHTML = pills.join('');
    }

    async loadMorningChecklist({ force = false } = {}) {
        const container = document.getElementById('dashboard-morning-checklist');
        if (!container || typeof supabase.rpc !== 'function') return null;
        void this.loadArChecklist({ force });
        void this.loadMissingImports();
        try {
            const { data, error } = await supabase.rpc('get_operational_checklist');
            if (error || !data || typeof data !== 'object' || Array.isArray(data)) return null;

            const fawryBad = Number(data.unresolved_fawry_count || 0);
            const fxBad = Number(data.unresolved_foreign_count || 0);
            const totalBadIds = fawryBad + fxBad;
            const unmapped = Number(data.unmapped_fawry_count || 0);
            const unmappedDistinct = Number(data.unmapped_distinct_items || 0);
            const unsettled = Number(data.unsettled_fawry_count || 0);
            const unsettledEgp = Number(data.unsettled_fawry_egp || 0);
            const erpReady = Number(data.erp_ready_count || 0);

            this._lastChecklistData = data;
            const setPill = (action, stateClass, valueText, titleText) => {
                const pill = container.querySelector(`[data-checklist-action="${action}"]`);
                if (!pill) return;
                pill.classList.remove('is-loading', 'is-ok', 'is-warn', 'is-alert', 'is-ready');
                pill.classList.add(stateClass);
                if (titleText) pill.title = titleText;
                const valEl = pill.querySelector('.checklist-value');
                if (valEl) valEl.textContent = valueText;
            };

            setPill(
                'invalid_ids',
                totalBadIds > 0 ? 'is-alert' : 'is-ok',
                totalBadIds > 0 ? `${totalBadIds.toLocaleString()} need fix` : 'All valid ✓',
                fxBad > 0 ? `${fawryBad} Fawry + ${fxBad} BM USD unresolved` : `${fawryBad} Fawry unresolved`
            );
            setPill(
                'unmapped_items',
                unmapped > 0 ? 'is-warn' : 'is-ok',
                unmapped > 0 ? `${unmappedDistinct || unmapped} item(s)` : 'All mapped ✓',
                `${unmapped.toLocaleString()} transaction(s) missing a Mapping category`
            );
            setPill(
                'unsettled_tx',
                unsettled > 0 ? 'is-warn' : 'is-ok',
                unsettled > 0 ? `${unsettled.toLocaleString()} (EGP ${formatMoney(unsettledEgp)})` : 'All settled ✓',
                `${unsettled.toLocaleString()} unsettled Fawry transaction(s)`
            );
            setPill(
                'erp_ready',
                erpReady > 0 ? 'is-ready' : 'is-ok',
                erpReady > 0 ? `${erpReady.toLocaleString()} ready` : 'Up to date ✓',
                `${erpReady.toLocaleString()} valid transaction(s) ready to export to Dynamics 365`
            );
            return data;
        } catch (_e) {
            return null;
        }
    }

    /**
     * Finance A/R pills: payments still to post (all A/R modules the user can see)
     * and the last automatic daily check. Loaded on their own, so a slow A/R never
     * holds up the rest of the checklist.
     */
    async loadArChecklist({ force = false } = {}) {
        const container = document.getElementById('dashboard-morning-checklist');
        const pills = ['ar_unposted', 'ar_daily_check']
            .map(a => container?.querySelector(`[data-checklist-action="${a}"]`))
            .filter(Boolean);
        const hasAr = typeof this.hasArAccess === 'function' && this.hasArAccess();
        pills.forEach(p => p.classList.toggle('hidden', !hasAr));
        if (!hasAr || pills.length === 0) return null;

        const setPill = (action, stateClass, valueText, titleText) => {
            const pill = container.querySelector(`[data-checklist-action="${action}"]`);
            if (!pill) return;
            pill.classList.remove('is-loading', 'is-ok', 'is-warn', 'is-alert', 'is-ready');
            if (stateClass) pill.classList.add(stateClass);
            if (titleText) pill.title = titleText;
            const valEl = pill.querySelector('.checklist-value');
            if (valEl) valEl.textContent = valueText;
        };

        let data;
        const cachedAr = !force ? this._arSummaryCache : null;
        if (cachedAr && (Date.now() - cachedAr.ts) < 180000) {
            data = cachedAr.data;
        } else {
            const askedFor = this.currentUser?.email;
            try {
                ({ data } = await supabase.ar.getPaymentsSummary());
                if (askedFor !== this.currentUser?.email) return null; // the user changed meanwhile
                if (data?.available && data.modules) {
                    this._arSummaryCache = { ts: Date.now(), data };
                }
            } catch (_e) {
                data = null;
            }
        }
        if (!data?.available || !data.modules) {
            const why = data?.error || 'Finance A/R could not be reached.';
            setPill('ar_unposted', null, 'A/R offline', why);
            setPill('ar_daily_check', null, 'A/R offline', why);
            this._lastArChecklist = null;
            return null;
        }
        this._lastArChecklist = data;

        const modules = Object.values(data.modules);
        let fawry = 0;
        let bm = 0;
        let fawryEgp = 0;
        const parts = [];
        let worstWs = null;
        let worstCount = -1;
        for (const m of modules) {
            if (m.error) {
                parts.push(`${String(m.workspace).toUpperCase()}: could not be read`);
                continue;
            }
            const f = Number(m.unposted_fawry_count || 0);
            const b = Number(m.unposted_bm_count || 0);
            fawry += f;
            bm += b;
            fawryEgp += Number(m.unposted_fawry_amount_egp || 0);
            parts.push(`${String(m.workspace).toUpperCase()}: ${f} Fawry, ${b} BM`);
            if (f + b > worstCount) { worstCount = f + b; worstWs = m.workspace; }
        }
        this._arChecklistWs = worstWs;
        const total = fawry + bm;
        const anyError = modules.some(m => m.error);
        setPill(
            'ar_unposted',
            total > 0 ? 'is-warn' : (anyError ? null : 'is-ok'),
            total > 0 ? `${total.toLocaleString()} to post${fawryEgp > 0 ? ` (EGP ${formatMoney(fawryEgp)})` : ''}` : (anyError ? 'Partly unknown' : 'All posted ✓'),
            `Not yet posted in Finance A/R. ${parts.join(' · ')}. Click to open A/R Fawry Live Sync.`
        );

        // Daily check: the worst result across modules; a check that could not run counts as worst.
        const runs = modules.map(m => ({ ws: m.workspace, run: m.daily_check })).filter(x => x.run);
        if (runs.length === 0) {
            setPill('ar_daily_check', null, 'Not run yet', 'No automatic Fawry vs A/R check has been recorded.');
            return data;
        }
        const failed = runs.find(x => x.run.error);
        const gaps = runs.filter(x => !x.run.error && !x.run.ok);
        const newest = runs.map(x => x.run.run_at).sort().pop();
        const when = newest ? new Date(newest) : null;
        const whenText = when && !Number.isNaN(when.getTime())
            ? when.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
            : '';
        const staleMs = when ? Date.now() - when.getTime() : 0;
        const stale = staleMs > 36 * 3600 * 1000;
        if (failed) {
            this._arCheckWs = failed.ws;
            setPill('ar_daily_check', 'is-alert', 'Could not run', `The last automatic check (${whenText}) could not run. Click to open A/R Reconciliation.`);
        } else if (gaps.length) {
            this._arCheckWs = gaps[0].ws;
            const n = gaps.reduce((s, x) => s + Number(x.run.unposted_count || 0) + Number(x.run.bm_unposted_count || 0), 0);
            const days = gaps.reduce((s, x) => s + Number(x.run.unposted_day_count || 0), 0);
            setPill('ar_daily_check', 'is-alert', n > 0 ? `${n} gap(s)` : 'Needs attention',
                `Last automatic check (${whenText}): ${n} payment(s) not posted on ${days} day(s). Click to open A/R Reconciliation.`);
        } else {
            this._arCheckWs = runs[0].ws;
            setPill('ar_daily_check', stale ? 'is-warn' : 'is-ok', stale ? 'Out of date' : 'Clean ✓',
                stale ? `The last automatic check ran ${whenText}; it should run every morning.` : `Last automatic check (${whenText}): everything posted.`);
        }
        return data;
    }

    handleChecklistAction(action) {
        if (action === 'missing_imports') {
            this.openMissingImports();
            return;
        }
        if (action === 'ar_unposted') {
            const ws = this._arChecklistWs ? `&workspace=${encodeURIComponent(this._arChecklistWs)}` : '';
            this.switchToArApp(`/bulk?tab=fawry-sync${ws}`);
            return;
        }
        if (action === 'ar_daily_check') {
            const ws = this._arCheckWs ? `?workspace=${encodeURIComponent(this._arCheckWs)}` : '';
            this.switchToArApp(`/reconciliation${ws}`);
            return;
        }
        if (action === 'invalid_ids') {
            const d = this._lastChecklistData || {};
            if (Number(d.unresolved_fawry_count || 0) === 0 && Number(d.unresolved_foreign_count || 0) > 0) {
                document.querySelector('.nav-link[data-tab="foreign-transactions"]')?.click();
            } else {
                document.querySelector('.nav-link[data-tab="automatcher"]')?.click();
            }
            return;
        }
        if (action === 'unmapped_items') {
            this._txPinnedApplied = true;
            this.txQuickFilter = 'unmapped';
            document.querySelectorAll('[data-tx-quick-filter]').forEach(btn => {
                const active = btn.getAttribute('data-tx-quick-filter') === 'unmapped';
                btn.classList.toggle('btn-primary', active);
                btn.classList.toggle('btn-outline', !active);
            });
            this.currentPage = 1;
            this.invalidateTabs('transactions');
            document.querySelector('.nav-link[data-tab="transactions"]')?.click();
            return;
        }
        if (action === 'unsettled_tx') {
            document.querySelector('.nav-link[data-tab="settlement"]')?.click();
            return;
        }
        if (action === 'erp_ready') {
            this._erpPinnedApplied = true;
            this.erpStatusFilter = 'ready';
            document.querySelectorAll('[data-erp-filter]').forEach(b => {
                b.classList.toggle('active', b.getAttribute('data-erp-filter') === 'ready');
            });
            this.invalidateTabs('erp-export');
            document.querySelector('.nav-link[data-tab="erp-export"]')?.click();
        }
    }
}

export function applyDashboardMixin(AppClass) {
    for (const name of Object.getOwnPropertyNames(DashboardMixin.prototype)) {
        if (name !== 'constructor') {
            Object.defineProperty(AppClass.prototype, name, Object.getOwnPropertyDescriptor(DashboardMixin.prototype, name));
        }
    }
}
