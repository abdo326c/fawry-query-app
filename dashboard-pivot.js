// Dashboard arithmetic and table building: bank totals, the pivot table, KPI counts and the rows of
// the Excel report. Pure functions only: no DOM, no database. dashboard.js fetches and draws.
//
// `view` is what readDashboardFilters() in dashboard.js returns (dates, grouping, banks, options).
import { escapeHTML, getEffectiveIdStatus, toDateOnly } from './rules.js';
import { DEFAULT_FOREIGN_BANK, DEFAULT_FOREIGN_MAPPING } from './foreign-transactions.js';

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const formatAmount = (num) => Number(num || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const round2 = (num) => Number((num || 0).toFixed(2));
const hasText = (v) => Boolean(v) && String(v).trim() !== '';

const monthLabelOf = (monthKey) => {
    const [year, month] = monthKey.split('-');
    return `${MONTH_NAMES[parseInt(month) - 1]} ${year}`;
};
const dayLabelOf = (dateStr) => {
    const [year, month, day] = dateStr.split('-');
    return `${parseInt(day)}-${MONTH_NAMES[parseInt(month) - 1]}-${year}`;
};

export function groupLabelOf(groupBy) {
    if (groupBy === 'date') return 'Date';
    if (groupBy === 'mapping') return 'Mapping';
    return groupBy === 'second_mapping' ? '2nd Mapping' : 'Item Name';
}

/** Totals per bank (EGP), the USD total, the active days and each bank's share. */
export function sumBankTotals(rows, selectedBanks) {
    const bankTotals = { Total: 0, _misrUsd: 0 };
    ['NUADCB136', 'NUADIB64', DEFAULT_FOREIGN_BANK, ...selectedBanks].forEach(b => { bankTotals[b] = 0; });
    const activeDays = new Set();
    rows.forEach(tx => {
        if (!selectedBanks.includes(tx.bank)) return;
        const price = parseFloat(tx.item_price) || 0;
        bankTotals[tx.bank] += price;
        bankTotals.Total += price;
        if (tx.bank === DEFAULT_FOREIGN_BANK) bankTotals._misrUsd += parseFloat(tx.raw_usd) || 0;
        const pDate = toDateOnly(tx.payment_date);
        if (pDate) activeDays.add(pDate);
    });

    const cb136 = bankTotals.NUADCB136 || 0;
    const ib64 = bankTotals.NUADIB64 || 0;
    const misrEgp = bankTotals[DEFAULT_FOREIGN_BANK] || 0;
    const combined = cb136 + ib64 + misrEgp;
    const pctOf = (v) => (combined > 0 ? (v / combined) * 100 : 0);
    return {
        bankTotals,
        activeDayCount: activeDays.size,
        split: {
            cb136, ib64, misrEgp, combined,
            misrUsd: bankTotals._misrUsd,
            cb136Pct: pctOf(cb136), ib64Pct: pctOf(ib64), misrPct: pctOf(misrEgp)
        }
    };
}

/** Cell, Excel-row and report-row builders that share the chosen banks and the grand total. */
function createRowBuilders({ selectedBanks, showShare }, bankTotals) {
    const shareText = (amount) => (bankTotals.Total > 0 ? `${((amount / bankTotals.Total) * 100).toFixed(1)}%` : '0.0%');

    // NuMisrUsd5 has two numeric columns (USD and EGP Eq.) so the page, email copy and Excel hold pure numbers.
    const bankCells = (row) => selectedBanks.map(b => {
        const highlight = b === 'NUADIB64' ? 'highlight-cell' : '';
        const egpCell = `<td class="${highlight}">${formatAmount(row[b] || 0)}</td>`;
        return b === DEFAULT_FOREIGN_BANK ? `<td style="color: var(--success);">${formatAmount(row._misrUsd || 0)}</td>${egpCell}` : egpCell;
    }).join('');

    const shareCell = (amount) => {
        if (!showShare) return '';
        const pct = bankTotals.Total > 0 ? ((amount / bankTotals.Total) * 100) : 0;
        const widthPct = Math.min(100, Math.max(0, pct));
        return `<td class="pivot-share-col" style="min-width: 110px;">
                    <div style="display: flex; align-items: center; justify-content: flex-end; gap: 0.45rem;">
                        <div style="width: 44px; height: 5px; background: rgba(255,255,255,0.07); border-radius: 999px; overflow: hidden;">
                            <div style="width: ${widthPct.toFixed(1)}%; height: 100%; background: var(--primary);"></div>
                        </div>
                        <span style="font-size: 0.79rem; color: var(--text-muted); min-width: 40px; text-align: right;">${pct.toFixed(1)}%</span>
                    </div>
                </td>`;
    };

    return {
        bankCells,
        /** Everything after the first cell of a table row. */
        amountCells: (row) => `${bankCells(row)}<td>${formatAmount(row.Total)}</td>${shareCell(row.Total)}`,
        exportRow: (label, key, row, share = shareText(row.Total)) => {
            const out = { [label]: key };
            selectedBanks.forEach(b => {
                if (b === DEFAULT_FOREIGN_BANK) {
                    out['NuMisrUsd5 (USD)'] = round2(row._misrUsd);
                    out['NuMisrUsd5 (EGP Eq.)'] = round2(row[b]);
                } else {
                    out[`${b} (EGP)`] = round2(row[b]);
                }
            });
            out['Grand Total (EGP)'] = round2(row.Total);
            if (showShare) out['% Share'] = share;
            return out;
        },
        reportRow: (label, row, share = shareText(row.Total)) => {
            const out = [label];
            selectedBanks.forEach(b => {
                if (b === DEFAULT_FOREIGN_BANK) out.push(round2(row._misrUsd));
                out.push(round2(row[b]));
            });
            out.push(round2(row.Total));
            if (showShare) out.push(share);
            return out;
        }
    };
}

const emptyRow = (selectedBanks) => {
    const row = { Total: 0, _misrUsd: 0 };
    selectedBanks.forEach(b => { row[b] = 0; });
    return row;
};
const addToRow = (row, tx) => {
    const price = parseFloat(tx.item_price) || 0;
    row[tx.bank] += price;
    row.Total += price;
    if (tx.bank === DEFAULT_FOREIGN_BANK) row._misrUsd += parseFloat(tx.raw_usd) || 0;
};

/** { 'YYYY-MM': { ...totals, days: { 'YYYY-MM-DD': totals } } } */
function groupByMonthAndDay(rows, selectedBanks) {
    const months = {};
    rows.forEach(tx => {
        if (!selectedBanks.includes(tx.bank)) return;
        const pDate = toDateOnly(tx.payment_date);
        if (!pDate) return;
        const monthKey = pDate.substring(0, 7);
        const month = (months[monthKey] ??= { ...emptyRow(selectedBanks), days: {} });
        const day = (month.days[pDate] ??= emptyRow(selectedBanks));
        addToRow(day, tx);
        addToRow(month, tx);
    });
    return months;
}

function buildDatePivot(rows, view, build) {
    const { selectedBanks, sortBy } = view;
    const byMonth = groupByMonthAndDay(rows, selectedBanks);
    const months = Object.keys(byMonth).sort();
    const multiMonth = months.length > 1 && sortBy === 'default';
    const result = { html: '', exportRows: [], dailyRows: [], monthlyRows: [], groupedRows: [], multiMonth };

    const addDay = (d, row, className, style) => {
        const label = dayLabelOf(d);
        result.html += `<tr class="${className}" data-drill-group="date" data-drill-key="${d}" style="${style}" title="Click to view transactions for ${label}">
                            <td><span role="button" tabindex="0" data-key-click>${label}</span></td>${build.amountCells(row)}</tr>`;
        result.exportRows.push(build.exportRow('Date', d, row)); // Excel exports use yyyy-mm-dd
        result.dailyRows.push(build.reportRow(d, row));
    };

    months.forEach(m => result.monthlyRows.push(build.reportRow(monthLabelOf(m), byMonth[m])));

    if (sortBy !== 'default') {
        // Sorted by Grand Total: one flat list of days.
        months.flatMap(m => Object.entries(byMonth[m].days))
            .sort(([, a], [, b]) => (sortBy === 'total_desc' ? b.Total - a.Total : a.Total - b.Total))
            .forEach(([d, row]) => addDay(d, row, 'day-row', 'cursor: pointer;'));
        return result;
    }

    months.forEach(m => {
        if (multiMonth) {
            result.html += `<tr class="month-row" data-month="${m}">
                                <td><div class="month-toggle" role="button" tabindex="0" data-key-click aria-expanded="false"><i data-lucide="chevron-right"></i><span>${monthLabelOf(m)}</span></div></td>${build.amountCells(byMonth[m])}</tr>`;
        }
        Object.keys(byMonth[m].days).sort().forEach(d =>
            addDay(d, byMonth[m].days[d], `day-row month-${m}`, `${multiMonth ? 'display: none;' : ''} cursor: pointer;`));
    });
    return result;
}

function groupKeyOf(tx, groupBy) {
    if (groupBy === 'mapping') return tx.mapping || 'Unmapped';
    if (groupBy === 'second_mapping') return tx.second_mapping || 'Unmapped';
    return groupBy === 'item_name' ? (tx.item_name || 'Unknown Item') : 'Unknown';
}

/** Grouped by Mapping, 2nd Mapping or Item Name. */
function buildGroupPivot(rows, view, build) {
    const { selectedBanks, sortBy, groupBy } = view;
    const groups = {};
    rows.forEach(tx => {
        if (!selectedBanks.includes(tx.bank)) return;
        addToRow(groups[groupKeyOf(tx, groupBy)] ??= emptyRow(selectedBanks), tx);
    });

    const keys = Object.keys(groups);
    if (sortBy === 'total_desc') keys.sort((a, b) => groups[b].Total - groups[a].Total);
    else if (sortBy === 'total_asc') keys.sort((a, b) => groups[a].Total - groups[b].Total);
    else keys.sort();

    const result = { html: '', exportRows: [], dailyRows: [], monthlyRows: [], groupedRows: [], multiMonth: false };
    keys.forEach(k => {
        const key = escapeHTML(k);
        result.html += `<tr data-drill-group="${groupBy}" data-drill-key="${key}" style="cursor: pointer;" title="Click to view transactions for ${key}">
                        <td><span role="button" tabindex="0" data-key-click>${key}</span></td>${build.amountCells(groups[k])}</tr>`;
        result.exportRows.push(build.exportRow(groupLabelOf(groupBy), k, groups[k]));
        result.groupedRows.push(build.reportRow(k, groups[k]));
    });
    return result;
}

/** The whole pivot: table HTML plus the rows used by the Excel exports. */
export function buildPivot(rows, view, bankTotals) {
    const build = createRowBuilders(view, bankTotals);
    const pivot = (view.groupBy === 'date' ? buildDatePivot : buildGroupPivot)(rows, view, build);
    if (!pivot.html) {
        pivot.html = `<tr><td colspan="${view.totalColSpan}" style="text-align: center;">No data for selected period</td></tr>`;
    }
    if (pivot.exportRows.length > 0) {
        pivot.exportRows.push(build.exportRow(groupLabelOf(view.groupBy), 'Grand Total', bankTotals, '100.0%'));
    }
    pivot.footHtml = `<tr><td>Grand Total</td>${build.bankCells(bankTotals)}<td>${formatAmount(bankTotals.Total)}</td>${view.showShare ? '<td class="pivot-share-col">100.0%</td>' : ''}</tr>`;
    pivot.grandTotalRow = build.reportRow('Grand Total', bankTotals, '100.0%');
    return pivot;
}

/** Column names for the Excel report, and the table head. */
export function buildPivotHead({ groupBy, selectedBanks, showShare, totalColSpan }) {
    const label = groupLabelOf(groupBy);
    const colHeaders = [
        label,
        ...selectedBanks.flatMap(b => (b === DEFAULT_FOREIGN_BANK ? ['NuMisrUsd5 (USD)', 'NuMisrUsd5 (EGP Eq.)'] : [`${b} (EGP)`])),
        'Grand Total (EGP)',
        ...(showShare ? ['% Share'] : [])
    ];
    const headHtml = `
                    <tr><th colspan="${totalColSpan}" class="pivot-title">Total Collection (EGP Equivalent)</th></tr>
                    <tr>
                        <th class="pivot-row-label">${label}</th>
                        ${selectedBanks.map(b => b === DEFAULT_FOREIGN_BANK
                            ? `<th class="pivot-col-label" style="color: var(--success);">NuMisrUsd5 (USD)</th><th class="pivot-col-label">NuMisrUsd5 (EGP Eq.)</th>`
                            : `<th class="pivot-col-label ${b === 'NUADIB64' ? 'highlight-col' : ''}">${b} (EGP)</th>`
                        ).join('')}
                        <th class="pivot-col-label">Grand Total (EGP)</th>
                        ${showShare ? '<th class="pivot-col-label pivot-share-col">% Share</th>' : ''}
                    </tr>
                `;
    return { colHeaders, headHtml };
}

export const emptyKpiCounts = () => ({ total: 0, valid: 0, exempt: 0, settled: 0, erp: 0, unmapped: 0, categories: {} });

export function addCategoryAmount(counts, category, amount) {
    counts.categories[category] = (counts.categories[category] || 0) + (parseFloat(amount) || 0);
}

/** Adds loaded rows to the KPI counts. `defaultMapping` names the category of rows without a mapping. */
export function countKpiRows(counts, rows, defaultMapping = DEFAULT_FOREIGN_MAPPING) {
    rows.forEach(tx => {
        const status = getEffectiveIdStatus(tx);
        if (status === 'Valid') counts.valid++;
        else if (status === 'Exempt') counts.exempt++;
        if (tx.is_settled) counts.settled++;
        if (hasText(tx.erp_batch_number)) counts.erp++;
        if (!hasText(tx.mapping)) counts.unmapped++;
        addCategoryAmount(counts, tx.mapping || defaultMapping, tx.item_price);
    });
}

/** The numbers on the KPI cards, derived from the counts. Percentages are text, or 0 when there is nothing to divide. */
export function deriveKpis(counts, totalCollections) {
    const { total, valid, exempt, settled, erp, unmapped } = counts;
    const checkable = Math.max(0, total - exempt);
    return {
        total, valid, exempt, settled, erp, unmapped, totalCollections,
        avg: total > 0 ? totalCollections / total : 0,
        validPct: checkable > 0 ? ((valid / checkable) * 100).toFixed(1) : (total > 0 ? '100.0' : 0),
        errors: Math.max(0, total - valid - exempt),
        settledPct: total > 0 ? ((settled / total) * 100).toFixed(1) : 0,
        unsettled: Math.max(0, total - settled),
        erpPct: total > 0 ? ((erp / total) * 100).toFixed(1) : 0,
        unposted: Math.max(0, total - erp),
        categories: Object.entries(counts.categories).filter(([, amt]) => amt > 0).sort((a, b) => b[1] - a[1])
    };
}

/** UG/PG mix and change against the prior period, or null for each part the server did not send. */
export function deriveInsights(summary, split) {
    let levels = null;
    const lvl = summary?.levels;
    const ug = Number(lvl?.ug_total || 0);
    const pg = Number(lvl?.pg_total || 0);
    if (lvl && (ug > 0 || pg > 0)) {
        const sum = ug + pg;
        const pctOf = (v) => (sum > 0 ? ((v / sum) * 100).toFixed(0) : '0');
        levels = { ug, pg, ugPct: pctOf(ug), pgPct: pctOf(pg), ugCount: Number(lvl.ug_count || 0), pgCount: Number(lvl.pg_count || 0) };
    }
    let change = null;
    const prev = summary?.prev_period;
    if (prev && Number(prev.total_egp || 0) > 0) {
        const previous = Number(prev.total_egp);
        const current = split.cb136 + split.ib64;
        change = { current, previous, pct: ((current - previous) / previous) * 100, from: prev.start_date, to: prev.end_date };
    }
    return { levels, change };
}

/** Rows of the "Summary" sheet in the Excel report. */
export function buildSummarySheet({ view, split, kpis, activeDayCount, fx, insights }) {
    const { dateFrom, dateTo, statusFilter } = view;
    const { totalCollections } = kpis;
    const rows = [
        ['Executive Collection Summary & KPIs', '', '', '', ''],
        ['Period', `${dateFrom} to ${dateTo}`, 'Subset Filter', statusFilter, ''],
        ['USD/EGP Exchange Rate Used', Number((fx.rate || 0).toFixed(4)), 'Rate Date / Source', `${fx.rateDate || dateTo} (${fx.source})`, ''],
        [],
        ['Bank Split Breakdown', 'Native Currency', 'Native Amount', 'EGP Equivalent', '% Share of Total'],
        ['NUADCB136', 'EGP', round2(split.cb136), round2(split.cb136), `${split.cb136Pct.toFixed(1)}%`],
        ['NUADIB64', 'EGP', round2(split.ib64), round2(split.ib64), `${split.ib64Pct.toFixed(1)}%`],
        [DEFAULT_FOREIGN_BANK, 'USD', round2(split.misrUsd), round2(split.misrEgp), `${split.misrPct.toFixed(1)}%`],
        ['Combined Total (Selected Banks)', 'EGP', '', round2(totalCollections), '100.0%'],
        [],
        ['Operational KPI Metric', 'Value', 'Details', '', ''],
        ['Total Collections (EGP Eq.)', round2(totalCollections), `Avg EGP ${formatAmount(kpis.avg)} / tx`, '', ''],
        ['Total Transactions', kpis.total, `${activeDayCount} active payment day(s)`, '', ''],
        ['Valid Student IDs', kpis.valid, `${kpis.validPct}% valid (${kpis.errors} invalid/missing)`, '', ''],
        ['Bank Settlement Coverage', kpis.settled, `${kpis.settledPct}% settled (${kpis.unsettled} unsettled)`, '', ''],
        ['ERP Posting Coverage', kpis.erp, `${kpis.erpPct}% posted (${kpis.unposted} unposted)`, '', ''],
        ['Unmapped Transactions', kpis.unmapped, '', '', '']
    ];
    if (kpis.categories.length > 0) {
        rows.push([], ['Category Breakdown (Mapping)', 'Total (EGP Eq.)', '% Share', '', '']);
        kpis.categories.forEach(([cat, amt]) => {
            rows.push([cat, round2(amt), totalCollections > 0 ? `${((amt / totalCollections) * 100).toFixed(1)}%` : '0.0%', '', '']);
        });
    }
    const { levels, change } = insights;
    if (levels) {
        rows.push(
            [],
            ['Student Level Mix (Fawry)', 'Transactions', 'Total (EGP)', '% Share', ''],
            ['Undergraduate (UG)', levels.ugCount, round2(levels.ug), `${levels.ugPct}%`, ''],
            ['Postgraduate (PG)', levels.pgCount, round2(levels.pg), `${levels.pgPct}%`, '']
        );
    }
    if (change) {
        rows.push(
            [],
            ['Period-over-Period Comparison', 'Current Period (EGP)', 'Prior Period (EGP)', 'Change (%)', 'Prior Window'],
            ['Fawry Collections', round2(change.current), round2(change.previous), `${change.pct >= 0 ? '+' : ''}${change.pct.toFixed(1)}%`, `${change.from} to ${change.to}`]
        );
    }
    return rows;
}
