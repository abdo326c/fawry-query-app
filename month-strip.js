// The month strip at the top of the dashboard: one column per day, Fawry above the line and Banque
// Misr below it. Dragging across days sets the dashboard's dates. The figures come from
// rpcGetDashboardDays in api/rpc.js; missing days come from Missing Imports (import-gaps-ui.js).
import { supabase } from './supabase.js';
import { DEFAULT_FOREIGN_BANK } from './foreign-transactions.js';
import { convertUsdToEgp, getEgyptDateTimeParts } from './fx-rates.js';
import { renderIcons } from './app-utils.js';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const BARS_HEIGHT = 130;
const KEEP_MS = 30000;

const byId = id => document.getElementById(id);
const pad = n => String(n).padStart(2, '0');
const daysIn = month => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
const monthName = month => MONTHS[Number(month.slice(5, 7)) - 1];
const egp = value => `EGP ${Math.round(value).toLocaleString('en-US')}`;
const plural = (n, one, many) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** The month to draw: the month of the chosen dates, or the latest one so far when they span several. */
export function stripMonth(dateFrom, dateTo, today) {
    const last = dateTo > today && dateFrom <= today ? today : dateTo;
    return (last < dateFrom ? dateFrom : last).slice(0, 7);
}

export function shiftMonth(month, by) {
    const d = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1 + by, 1));
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
}

/** One entry per day of the month. `data` is the get_dashboard_days answer, `missing` the Missing Imports one. */
export function buildStripDays({ month, data, missing, banks, today, toEgp }) {
    const days = Array.from({ length: daysIn(month) }, (_, i) => {
        const date = `${month}-${pad(i + 1)}`;
        return { n: i + 1, date, future: date > today, fawry: 0, fawryOpen: 0, misr: 0, misrOpen: 0, usd: 0, noRate: false, fawryIds: 0, misrIds: 0, missingFawry: [], missingMisr: false };
    });
    const dayOf = date => days[Number(String(date).slice(8, 10)) - 1];

    for (const r of data?.fawry || []) {
        const d = banks.includes(r.bank) && dayOf(r.day);
        if (!d) continue;
        d.fawry += r.total;
        d.fawryOpen += r.total - r.settled_total;
        d.fawryIds += r.invalid_count;
    }
    const withMisr = banks.includes(DEFAULT_FOREIGN_BANK);
    for (const r of withMisr ? data?.foreign || [] : []) {
        const d = dayOf(r.day);
        if (!d) continue;
        const total = toEgp(r.total_usd, r.day);
        d.usd += r.total_usd;
        d.noRate ||= total === null;
        d.misr += total ?? 0;
        d.misrOpen += total === null ? 0 : toEgp(r.total_usd - r.erp_total_usd, r.day);
        d.misrIds += r.invalid_count;
    }
    for (const r of missing?.fawry || []) {
        if (r.day.slice(0, 7) === month && banks.includes(r.bank)) dayOf(r.day).missingFawry.push(r.bank);
    }
    // 'gap' covers its own days; after a 'late' statement every day so far is still to come.
    for (const r of withMisr ? missing?.bm || [] : []) {
        if (r.kind === 'balance') continue;
        for (const d of days) {
            if (!d.future && (r.kind === 'gap' ? d.date >= r.from && d.date <= r.to : d.date > r.from)) d.missingMisr = true;
        }
    }
    return days;
}

export function sumStripDays(days) {
    const sum = key => days.reduce((total, d) => total + d[key], 0);
    return {
        total: sum('fawry') + sum('misr'),
        fawryOpen: sum('fawryOpen'),
        misrOpen: sum('misrOpen'),
        fawryIds: sum('fawryIds'),
        ids: sum('fawryIds') + sum('misrIds'),
        missing: days.filter(isMissing).length,
        noRate: days.filter(d => d.noRate).length
    };
}

const isMissing = d => d.missingFawry.length > 0 || d.missingMisr;

/** What one can look for in the month. `action` names the button that opens the matching screen. */
const WORK = {
    missing: { has: isMissing, count: s => s.missing, label: s => `${plural(s.missing, 'day', 'days')} not imported`, action: 'Open Missing Imports' },
    ids: { has: d => d.fawryIds + d.misrIds > 0, count: s => s.ids, label: s => `${plural(s.ids, 'payment needs', 'payments need')} a student ID`, action: 'Fix student IDs' },
    unsettled: { has: d => Math.round(d.fawryOpen) > 0, count: s => Math.round(s.fawryOpen), label: s => `${egp(s.fawryOpen)} not settled`, action: 'Open unsettled payments' },
    misr: { has: d => Math.round(d.misrOpen) > 0, count: s => Math.round(s.misrOpen), label: s => `${egp(s.misrOpen)} of Banque Misr not in ERP`, action: 'Open ERP Export' }
};

/** What is left to do on these days, in words. */
export function describeWork(s) {
    const parts = Object.values(WORK).filter(w => w.count(s) > 0).map(w => w.label(s));
    if (s.noRate > 0) parts.push(`${plural(s.noRate, 'day', 'days')} without a USD rate left out`);
    return parts.join(', ');
}

const rangeName = (month, a, b) => (a === b ? `${a} ${monthName(month)}` : `${a} to ${b} ${monthName(month)}`);

/** One day in words, for the line above the strip and for screen readers. */
export function describeDay(d) {
    const name = `${WEEKDAYS[new Date(`${d.date}T00:00:00Z`).getUTCDay()]} ${d.n} ${monthName(d.date)}`;
    if (d.future) return `${name}: still to come`;
    const parts = [];
    if (d.fawry > 0) parts.push(`Fawry ${egp(d.fawry)}${Math.round(d.fawryOpen) > 0 ? ` (${egp(d.fawryOpen)} not settled)` : ''}`);
    if (d.usd > 0) parts.push(`Banque Misr USD ${Math.round(d.usd).toLocaleString('en-US')}${d.noRate ? ' (no USD rate)' : ` (${egp(d.misr)})`}`);
    if (d.fawryIds + d.misrIds > 0) parts.push(`${plural(d.fawryIds + d.misrIds, 'payment needs', 'payments need')} a student ID`);
    if (d.missingFawry.length) parts.push(`nothing imported for ${d.missingFawry.join(' and ')}`);
    if (d.missingMisr) parts.push('Banque Misr statement missing');
    return `${name}: ${parts.join(', ') || 'no payments'}`;
}

/** Both halves share one scale, so equal heights are equal money. */
function stripScale(days) {
    const up = Math.max(0, ...days.map(d => d.fawry));
    const down = Math.max(0, ...days.map(d => d.misr));
    const hasGapAbove = days.some(d => d.missingFawry.length);
    const upHeight = Math.min(BARS_HEIGHT - (down > 0 ? 24 : 12), Math.max(hasGapAbove ? 40 : 24, up + down > 0 ? BARS_HEIGHT * up / (up + down) : BARS_HEIGHT * 0.7));
    const downHeight = BARS_HEIGHT - upHeight;
    const scale = Math.min(up > 0 ? (upHeight - 12) / up : Infinity, down > 0 ? downHeight / down : Infinity);
    return { upHeight, downHeight, px: value => (value > 0 ? Math.max(2, value * scale) : 0) };
}

function barsHtml(kind, total, open, px) {
    const height = px(total);
    if (!height) return '';
    const openHeight = total > 0 ? height * Math.min(1, open / total) : 0;
    const bar = (h, state) => (h >= 0.5 ? `<span class="strip-bar is-${kind}${state}" style="height: ${h.toFixed(1)}px"></span>` : '');
    const done = bar(height - openHeight, '');
    const rest = bar(openHeight, ' is-open');
    return kind === 'fawry' ? rest + done : done + rest; // finished money sits on the line
}

class MonthStripMixin {
    initMonthStrip() {
        const days = byId('month-strip-days');
        if (!days) return;
        let anchor = null;
        let last = null;
        const numberAt = (e) => {
            const box = days.getBoundingClientRect();
            const count = this._strip.days.length;
            return Math.max(1, Math.min(count, Math.ceil((e.clientX - box.left) / box.width * count)));
        };
        days.addEventListener('pointerdown', (e) => {
            if (e.button !== 0 || !this._strip) return;
            anchor = last = numberAt(e);
            days.setPointerCapture?.(e.pointerId);
            this.previewStripDays(anchor, last);
        });
        days.addEventListener('pointermove', (e) => {
            if (!this._strip) return;
            const n = numberAt(e);
            if (anchor === null) {
                byId('month-strip-readout').textContent = describeDay(this._strip.days[n - 1]);
            } else if (n !== last) {
                last = n;
                this.previewStripDays(anchor, last);
            }
        });
        days.addEventListener('pointerup', () => {
            if (anchor === null) return;
            const [from, to] = [anchor, last];
            anchor = null;
            this.chooseStripDays(from, to);
        });
        days.addEventListener('pointercancel', () => { anchor = null; this.renderMonthStrip(); });
        days.addEventListener('pointerleave', () => { if (anchor === null) this.renderStripReadout(); });
        // A click without a pointer comes from assistive technology.
        days.addEventListener('click', (e) => {
            const day = e.detail === 0 && e.target.closest('[data-day]');
            if (day) this.chooseStripDays(Number(day.dataset.day), Number(day.dataset.day));
        });
        days.addEventListener('keydown', e => this.handleStripKey(e));

        byId('month-strip-prev')?.addEventListener('click', () => this.showStripMonth(shiftMonth(this._stripMonth, -1)));
        byId('month-strip-next')?.addEventListener('click', () => this.showStripMonth(shiftMonth(this._stripMonth, 1)));
        byId('month-strip-reset')?.addEventListener('click', () => this.showStripMonth(this._stripMonth));
        byId('month-strip-work')?.addEventListener('click', (e) => {
            const btn = e.target.closest('button');
            if (!btn) return;
            if (btn.dataset.stripOpen) this.openStripWork(btn.dataset.stripOpen);
            else this.focusStripWork(btn.dataset.stripWork);
        });
    }

    handleStripKey(e) {
        const day = e.target.closest('[data-day]');
        if (!day || !this._strip) return;
        const n = Number(day.dataset.day);
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            const from = e.shiftKey && this._stripAnchor ? this._stripAnchor : n;
            this._stripAnchor = from;
            this.chooseStripDays(from, n);
            return;
        }
        if (e.key === 'Escape' && !byId('month-strip-reset').classList.contains('hidden')) {
            e.preventDefault();
            this.showStripMonth(this._stripMonth);
            return;
        }
        const step = { ArrowRight: 1, ArrowLeft: -1, Home: -n + 1, End: this._strip.days.length - n }[e.key];
        if (step === undefined) return;
        e.preventDefault();
        const to = Math.max(1, Math.min(this._strip.days.length, n + step));
        this.focusStripDay(to);
        if (e.shiftKey) {
            this._stripAnchor ||= n;
            this.previewStripDays(this._stripAnchor, to);
        } else {
            this._stripAnchor = null;
            byId('month-strip-readout').textContent = describeDay(this._strip.days[to - 1]);
        }
    }

    focusStripDay(n) {
        byId('month-strip-days').querySelectorAll('[data-day]').forEach(el => { el.tabIndex = Number(el.dataset.day) === n ? 0 : -1; });
        byId('month-strip-days').querySelector(`[data-day="${n}"]`)?.focus();
    }

    /** Loads the month of the chosen dates and draws it. On its own, so it never holds up the report. */
    async loadMonthStrip({ dateFrom, dateTo, selectedBanks }, { force = false } = {}) {
        if (!byId('month-strip')) return;
        const month = stripMonth(dateFrom, dateTo, getEgyptDateTimeParts().dateStr);
        const isNewMonth = month !== this._stripMonth;
        this._stripMonth = month;
        this._stripView = { dateFrom, dateTo, selectedBanks };
        if (isNewMonth) {
            this._stripFocus = null;
            this._stripAnchor = null;
        }
        const request = this._stripRequest = {};
        const changedAt = this._lastLocalTxMutationAt;
        const kept = this._stripData;
        if (!force && kept?.month === month && kept.changedAt === changedAt && Date.now() - kept.ts < KEEP_MS) {
            this.renderMonthStrip();
            return;
        }
        if (isNewMonth) this._stripData = null;
        this.renderMonthStrip();
        let answer = null;
        try {
            const { data, error } = await supabase.rpc('get_dashboard_days', { start_date: `${month}-01`, end_date: `${month}-${pad(daysIn(month))}` });
            if (!error && Array.isArray(data?.fawry) && Array.isArray(data?.foreign)) answer = data;
        } catch (_err) { /* shown as not available */ }
        if (request !== this._stripRequest) return;
        this._stripData = { month, changedAt, ts: answer ? Date.now() : 0, data: answer };
        this.renderMonthStrip({ rise: isNewMonth });
    }

    /** Draws what is known now. Also called when the USD rates or the missing days arrive. */
    renderMonthStrip({ rise = false } = {}) {
        const box = byId('month-strip-days');
        if (!box || !this._stripView) return;
        const month = this._stripMonth;
        const today = getEgyptDateTimeParts().dateStr;
        byId('month-strip-title').textContent = `${monthName(month)} ${month.slice(0, 4)}`;
        byId('month-strip-next').disabled = month >= today.slice(0, 7);

        const loaded = this._stripData?.month === month ? this._stripData.data : undefined;
        if (!loaded) {
            this._strip = null;
            box.replaceChildren();
            byId('month-strip-work').replaceChildren();
            byId('month-strip-reset').classList.add('hidden');
            byId('month-strip-readout').textContent = loaded === null ? 'The days could not be loaded. Press Refresh to try again.' : 'Loading days…';
            return;
        }
        const toEgp = (usd, day) => {
            const fx = convertUsdToEgp(usd, day, this.fxStore);
            return fx.rate > 0 ? fx.egpAmount : null;
        };
        const days = buildStripDays({ month, data: loaded, missing: this._missingImports, banks: this._stripView.selectedBanks, today, toEgp });
        // Until the report has asked for the USD rates, a missing one only means "not loaded yet".
        if (!this._stripRatesKnown) days.forEach(d => { d.noRate = false; });
        this._strip = { days };
        const { upHeight, downHeight, px } = stripScale(days);
        const focused = Number(document.activeElement?.closest?.('#month-strip-days [data-day]')?.dataset.day) || 0;
        box.classList.toggle('is-rising', rise);
        box.style.gridTemplateColumns = `repeat(${days.length}, minmax(0, 1fr))`;
        box.innerHTML = days.map(d => `
            <button type="button" class="strip-day${d.date === today ? ' is-today' : ''}${d.future ? ' is-future' : ''}" data-day="${d.n}" tabindex="${d.n === (focused || 1) ? 0 : -1}" aria-label="${describeDay(d)}">
                <span class="strip-up" style="height: ${upHeight.toFixed(1)}px">${d.fawryIds + d.misrIds > 0 ? '<span class="strip-pin"></span>' : ''}${d.missingFawry.length ? '<span class="strip-gap"></span>' : ''}${barsHtml('fawry', d.fawry, d.fawryOpen, px)}</span>
                <span class="strip-number">${d.n}</span>
                <span class="strip-down" style="height: ${downHeight.toFixed(1)}px">${barsHtml('misr', d.misr, d.misrOpen, px)}${d.missingMisr ? '<span class="strip-gap is-thin"></span>' : ''}</span>
            </button>`).join('');
        if (focused) box.querySelector(`[data-day="${focused}"]`)?.focus();
        this.renderStripWork();
        this.markStripDays();
    }

    /** First and last chosen day inside the month shown. */
    chosenStripDays() {
        const { dateFrom, dateTo } = this._stripView;
        const count = this._strip.days.length;
        return {
            from: dateFrom.slice(0, 7) < this._stripMonth ? 1 : Number(dateFrom.slice(8, 10)),
            to: dateTo.slice(0, 7) > this._stripMonth ? count : Math.min(count, Number(dateTo.slice(8, 10)))
        };
    }

    /** Lights the chosen days, or the days with the work being looked for. */
    markStripDays(range = this.chosenStripDays()) {
        const focus = WORK[this._stripFocus];
        const whole = range.from === 1 && range.to === this._strip.days.length;
        byId('month-strip-days').querySelectorAll('[data-day]').forEach((el, i) => {
            const inRange = i + 1 >= range.from && i + 1 <= range.to;
            el.classList.toggle('is-dim', focus ? !focus.has(this._strip.days[i]) : !inRange);
            el.classList.toggle('is-chosen', inRange && !whole && !focus);
            el.setAttribute('aria-pressed', String(inRange && !whole));
        });
        byId('month-strip-reset').classList.toggle('hidden', whole);
        this.renderStripReadout(range);
    }

    renderStripReadout(range) {
        if (!this._strip) return;
        const { days } = this._strip;
        const focus = WORK[this._stripFocus];
        const { from, to } = range || this.chosenStripDays();
        const shown = focus ? days.filter(focus.has) : days.slice(from - 1, to);
        const s = sumStripDays(shown);
        const name = focus ? plural(shown.length, 'day', 'days') : rangeName(this._stripMonth, from, to);
        const readout = byId('month-strip-readout');
        if (s.total === 0 && s.missing === 0) readout.textContent = `${name}: no payments yet`;
        // The whole month is already described by the total above and the buttons below.
        else if (!focus && from === 1 && to === days.length) readout.textContent = s.noRate > 0 ? describeWork(s) : 'Drag across days to see part of the month.';
        else readout.textContent = `${name}: ${egp(s.total)}. ${describeWork(s) || 'Nothing left to do'}`;
    }

    renderStripWork() {
        const s = sumStripDays(this._strip.days);
        if (this._stripFocus && WORK[this._stripFocus].count(s) === 0) this._stripFocus = null;
        byId('month-strip-work').innerHTML = Object.entries(WORK).filter(([, w]) => w.count(s) > 0).map(([key, w]) => {
            const on = key === this._stripFocus;
            return `<button type="button" class="strip-work" data-strip-work="${key}" aria-pressed="${on}">${w.label(s)}</button>${on
                ? `<button type="button" class="btn btn-primary btn-sm" data-strip-open="${key}">${w.action}</button>` : ''}`;
        }).join('');
        renderIcons(byId('month-strip'));
    }

    focusStripWork(key) {
        this._stripFocus = this._stripFocus === key ? null : key;
        this.renderStripWork();
        this.markStripDays();
        byId('month-strip-work').querySelector(`[data-strip-work="${key}"]`)?.focus();
    }

    openStripWork(key) {
        if (key === 'missing') {
            this.openMissingImports();
            return;
        }
        const from = `${this._stripMonth}-01`;
        const to = `${this._stripMonth}-${pad(this._strip.days.length)}`;
        if (key === 'misr') {
            this.drillDownFromDashboard({ type: 'erp_export', from, to });
            return;
        }
        // Auto Matcher knows Fawry only; when just Banque Misr is left, open that list instead.
        const onlyMisr = key === 'ids' && sumStripDays(this._strip.days).fawryIds === 0;
        this.drillDownFromDashboard({
            type: key === 'ids' ? 'invalid_tx' : 'unsettled_tx',
            from,
            to,
            banks: onlyMisr ? [DEFAULT_FOREIGN_BANK] : this._stripView.selectedBanks.filter(b => b !== DEFAULT_FOREIGN_BANK)
        });
    }

    previewStripDays(a, b) {
        this._stripFocus = null;
        this.renderStripWork();
        this.markStripDays({ from: Math.min(a, b), to: Math.max(a, b) });
    }

    /** Sets the dashboard's dates. Choosing the one day that is already chosen goes back to the month. */
    chooseStripDays(a, b) {
        const from = Math.min(a, b);
        const to = Math.max(a, b);
        const now = this.chosenStripDays();
        if (from === to && now.from === from && now.to === to) {
            this.showStripMonth(this._stripMonth);
            return;
        }
        this._stripFocus = null;
        this.setDashboardDates(`${this._stripMonth}-${pad(from)}`, `${this._stripMonth}-${pad(to)}`);
    }

    showStripMonth(month) {
        this._stripFocus = null;
        this._stripAnchor = null;
        this.setDashboardDates(`${month}-01`, `${month}-${pad(daysIn(month))}`);
    }

    setDashboardDates(from, to) {
        byId('dashboard-date-from').value = from;
        byId('dashboard-date-to').value = to;
        this.loadDashboard();
    }
}

export function applyMonthStripMixin(AppClass) {
    for (const name of Object.getOwnPropertyNames(MonthStripMixin.prototype)) {
        if (name !== 'constructor') {
            Object.defineProperty(AppClass.prototype, name, Object.getOwnPropertyDescriptor(MonthStripMixin.prototype, name));
        }
    }
}
