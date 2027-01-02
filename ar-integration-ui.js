/**
 * Finance A/R integration UI mixin: Student A/R 360 live snapshot banner/chip,
 * Fawry payment posting status chips, and SSO app switching.
 */
import { supabase } from './supabase.js';
import { escapeHTML } from './rules.js';
import { formatMoney, Toast } from './app-utils.js';

const arIntegrationUiMethods = {
    hasArAccess() {
        const effRole = String(this.currentUser?.ar_role || this.userRole || 'viewer').trim().toLowerCase();
        return Boolean(this.currentUser) && effRole !== 'none' && effRole !== 'deactivated';
    },

    async fetchStudentAr360(studentId, { force = false } = {}) {
        const sid = String(studentId || '').trim();
        if (!/^\d{1,12}$/.test(sid) || !this.hasArAccess()) return null;
        if (!this._ar360Cache) this._ar360Cache = new Map();

        const cached = this._ar360Cache.get(sid);
        if (!force && cached && (Date.now() - cached.ts) < 60000) {
            return cached.data;
        }
        try {
            const { data } = await supabase.ar.getStudent360(sid);
            if (!data) return null;
            // Never cache an outage: the next view (or Retry) should ask A/R again.
            if (!data.available) {
                this._ar360Cache.delete(sid);
                return data;
            }
            if (this._ar360Cache.size > 200) {
                const oldestKey = this._ar360Cache.keys().next().value;
                if (oldestKey) this._ar360Cache.delete(oldestKey);
            }
            this._ar360Cache.set(sid, { ts: Date.now(), data });
            return data;
        } catch (_err) {
            return { available: false, student_id: Number(sid), error: 'Could not reach Finance A/R.' };
        }
    },

    renderStudentAr360UnavailableHtml(data, { compact = false } = {}) {
        const reason = String(data?.error || '').trim();
        const timedOut = /timed out/i.test(reason);
        const msg = timedOut
            ? 'Finance A/R is taking too long to respond.'
            : 'Finance A/R is unavailable right now.';
        const cls = compact ? 'student-ar-360-chip is-unavailable' : 'student-ar-360-banner is-empty is-unavailable';
        return `
            <div class="${cls}" role="status">
                <div class="ar360-left">
                    <span class="ar360-badge is-warning"><i data-lucide="cloud-off" style="width: 12px; height: 12px;"></i> A/R offline</span>
                    <span class="ar360-muted" title="${escapeHTML(reason)}">${escapeHTML(msg)} Balances and holds could not be loaded.</span>
                </div>
                <button type="button" class="btn btn-outline btn-sm btn-retry-ar-360">
                    <i data-lucide="refresh-cw" style="width: 13px; height: 13px;"></i> Retry
                </button>
            </div>
        `;
    },

    /**
     * Load the live A/R snapshot into a slot element. Shows a loading state,
     * the banner (or compact chip), or an "A/R offline" state with Retry.
     * The slot's dataset.ar360Sid guards against a stale response landing
     * after the user has moved to another student.
     */
    mountStudentAr360(slotId, sid, { compact = false, force = false } = {}) {
        const cleanSid = String(sid || '').trim();
        const slot = document.getElementById(slotId);
        if (!slot || !/^\d{1,12}$/.test(cleanSid) || !this.hasArAccess()) return;
        slot.dataset.ar360Sid = cleanSid;
        if (!compact) {
            slot.innerHTML = `<div class="student-ar-360-banner is-loading"><span class="ar360-muted"><i data-lucide="loader" class="spin" style="width: 13px; height: 13px;"></i> Loading live Finance A/R snapshot...</span></div>`;
            if (window.lucide) lucide.createIcons({ root: slot });
        }
        void this.fetchStudentAr360(cleanSid, { force }).then((snap) => {
            const live = document.getElementById(slotId);
            if (!live || live.dataset.ar360Sid !== cleanSid) return;
            if (!snap) {
                live.replaceChildren();
                return;
            }
            if (!snap.available) {
                live.innerHTML = this.renderStudentAr360UnavailableHtml(snap, { compact });
                live.querySelector('.btn-retry-ar-360')?.addEventListener('click', () => {
                    this.mountStudentAr360(slotId, cleanSid, { compact, force: true });
                });
            } else {
                live.innerHTML = compact
                    ? this.renderStudentAr360CompactChipHtml(snap, cleanSid)
                    : this.renderStudentAr360BannerHtml(snap, cleanSid);
                live.querySelector('.btn-open-ar-360')?.addEventListener('click', (ev) => {
                    const path = ev.currentTarget?.getAttribute('data-ar-path');
                    this.switchToArApp(path || `/statement?sid=${encodeURIComponent(cleanSid)}`);
                });
            }
            if (window.lucide) lucide.createIcons({ root: live });
        });
    },

    // ---- Finance A/R posting status (is a Fawry payment posted in A/R?) ----

    getCachedArPosting(ref) {
        const hit = this._arPostCache?.get(String(ref || ''));
        if (!hit) return null;
        if (Date.now() - hit.ts > 60000) return null;
        return hit.info;
    },

    /** Ask A/R about refs not cached in the last minute. Resolves to false when A/R is unavailable. */
    async fetchArPostingStatus(refs) {
        if (!this.hasArAccess()) return false;
        if (!this._arPostCache) this._arPostCache = new Map();
        const missing = [...new Set((refs || []).map(r => String(r || '').trim()).filter(Boolean))]
            .filter(r => this.getCachedArPosting(r) === null)
            .slice(0, 200);
        if (missing.length === 0) return true;
        const { data } = await supabase.ar.getPostingStatus(missing);
        const now = Date.now();
        if (!data?.available) {
            // Remember the outage briefly so a page of rows shows "?" instead of retrying per row.
            missing.forEach(r => this._arPostCache.set(r, { ts: now - 45000, info: { unavailable: true } }));
            return false;
        }
        const uncertain = new Set(data.workspace_errors || []);
        for (const r of missing) {
            const info = data.fawry?.[r] || { posted: false };
            this._arPostCache.set(r, { ts: now, info: (!info.posted && uncertain.size) ? { ...info, uncertain: true } : info });
        }
        if (this._arPostCache.size > 3000) {
            const drop = this._arPostCache.size - 2000;
            let i = 0;
            for (const k of this._arPostCache.keys()) { if (i++ >= drop) break; this._arPostCache.delete(k); }
        }
        return true;
    },

    /** Only settled Tuition payments are posted to A/R; anything else is "not applicable". */
    isArPostable(tx) {
        return String(tx?.mapping || '').trim().toLowerCase() === 'tuition';
    },

    renderArPostingChipHtml(info, tx, { long = false } = {}) {
        if (!info) {
            return `<span class="ar-post-chip is-pending" title="Checking Finance A/R…">…</span>`;
        }
        if (info.unavailable) {
            return `<span class="ar-post-chip is-unknown" title="Finance A/R could not be reached">${long ? 'Unknown (A/R unavailable)' : '?'}</span>`;
        }
        if (info.posted) {
            const ws = String(info.workspace || '').toUpperCase();
            const how = info.kind === 'migrated' ? 'migrated history' : info.kind === 'copied' ? 'copied receipt' : 'Live Sync';
            const label = long ? `Posted in ${ws} A/R (${how})` : `${ws} ✓`;
            const title = `Posted in ${ws} A/R as ${how}${info.statement_path ? '. Click to open the A/R statement.' : ''}`;
            return info.statement_path
                ? `<button type="button" class="ar-post-chip is-posted" data-ar-open="${escapeHTML(info.statement_path)}" title="${escapeHTML(title)}">${escapeHTML(label)}</button>`
                : `<span class="ar-post-chip is-posted" title="${escapeHTML(title)}">${escapeHTML(label)}</span>`;
        }
        if (tx && !this.isArPostable(tx)) {
            return `<span class="ar-post-chip is-na" title="Only Tuition payments are posted to Finance A/R">${long ? 'Not applicable (not Tuition)' : '—'}</span>`;
        }
        if (tx && !tx.is_settled) {
            return `<span class="ar-post-chip is-na" title="Posted to A/R after Fawry settles it">${long ? 'Not posted (waiting for settlement)' : 'Unsettled'}</span>`;
        }
        const note = info.uncertain ? ' (one A/R module could not be checked)' : '';
        return `<span class="ar-post-chip is-unposted" title="Not posted in Finance A/R yet${escapeHTML(note)}. Post it from A/R → Bulk Operations → Fawry Live Sync.">${long ? `Not posted yet${escapeHTML(note)}` : 'Not posted'}</span>`;
    },

    formatAr360BalanceLabel(entry) {
        const cur = String(entry?.currency || 'EGP').toUpperCase();
        const bal = Number(entry?.balance || 0);
        const abs = formatMoney(Math.abs(bal));
        if (bal > 0.01) return { tone: 'due', text: `${cur} ${abs} Due` };
        if (bal < -0.01) return { tone: 'credit', text: `${cur} ${abs} Credit` };
        return { tone: 'settled', text: `${cur} 0.00 Settled` };
    },

    renderStudentAr360BannerHtml(data, sid) {
        if (!data || !data.available) return '';
        const ws = String(data.workspace || 'pg').toLowerCase();
        const modLabel = String(data.module_level || ws.toUpperCase()).toUpperCase();
        const stmtPath = escapeHTML(data.statement_path || `/statement?sid=${encodeURIComponent(String(sid))}&workspace=${encodeURIComponent(ws)}`);

        if (!data.found_in_ar) {
            return `
                <div class="student-ar-360-banner is-empty">
                    <div class="ar360-left">
                        <span class="ar360-badge is-ws-${escapeHTML(ws)}">${escapeHTML(modLabel)} A/R</span>
                        <span class="ar360-muted">No Finance A/R ledger activity recorded for this student yet.</span>
                    </div>
                    <button type="button" class="btn btn-outline btn-sm btn-open-ar-360" data-ar-path="${stmtPath}">
                        <i data-lucide="external-link" style="width: 13px; height: 13px;"></i> Open A/R Statement
                    </button>
                </div>
            `;
        }

        const holdPill = data.is_financial_hold
            ? `<span class="ar360-badge is-danger" title="${escapeHTML(data.hold_reason || 'Financial Hold Active')}"><i data-lucide="shield-alert" style="width: 12px; height: 12px;"></i> Financial Hold</span>`
            : `<span class="ar360-badge is-success">${escapeHTML(data.financial_status || 'Good Standing')}</span>`;

        const acadPill = data.academic_status
            ? `<span class="ar360-badge is-neutral">${escapeHTML(data.academic_status)}</span>`
            : '';

        const sponsorPill = data.is_sponsored
            ? `<span class="ar360-badge is-info"><i data-lucide="building-2" style="width: 12px; height: 12px;"></i> Sponsored${data.sponsor_name ? `: ${escapeHTML(data.sponsor_name)}` : ''}</span>`
            : '';

        const balances = Array.isArray(data.balances) ? data.balances : [];
        const balanceHtml = balances.map(b => {
            const info = this.formatAr360BalanceLabel(b);
            return `<span class="ar360-balance-pill is-${info.tone}">${escapeHTML(info.text)}</span>`;
        }).join('');

        let instHtml = '';
        const ni = data.next_installment;
        if (ni) {
            const st = String(ni.status || '').toLowerCase();
            const tone = st === 'overdue' ? 'danger' : (st === 'grace' ? 'warning' : (st === 'paid' ? 'success' : 'neutral'));
            const txt = st === 'paid'
                ? `${ni.term} ${ni.academic_year}: Payment Plan Settled`
                : `Next Installment (${ni.installment_label}): ${ni.currency} ${formatMoney(ni.remaining)} due ${ni.due_date}${st === 'overdue' ? ' (Overdue)' : ''}`;
            instHtml = `<span class="ar360-inst-chip is-${tone}"><i data-lucide="calendar-clock" style="width: 12px; height: 12px;"></i> ${escapeHTML(txt)}</span>`;
        }

        return `
            <div class="student-ar-360-banner">
                <div class="ar360-left">
                    <span class="ar360-title"><i data-lucide="landmark" style="width: 14px; height: 14px;"></i> Live Finance A/R 360</span>
                    <span class="ar360-badge is-ws-${escapeHTML(ws)}">${escapeHTML(modLabel)}</span>
                    ${acadPill}
                    ${holdPill}
                    ${sponsorPill}
                    <div class="ar360-balances">${balanceHtml}</div>
                    ${instHtml}
                </div>
                <button type="button" class="btn btn-outline btn-sm btn-open-ar-360" data-ar-path="${stmtPath}">
                    <i data-lucide="external-link" style="width: 13px; height: 13px;"></i> Open A/R Statement
                </button>
            </div>
        `;
    },

    renderStudentAr360CompactChipHtml(data, sid) {
        if (!data || !data.available || !data.found_in_ar) return '';
        const ws = String(data.workspace || 'pg').toLowerCase();
        const modLabel = String(data.module_level || ws.toUpperCase()).toUpperCase();
        const stmtPath = escapeHTML(data.statement_path || `/statement?sid=${encodeURIComponent(String(sid))}&workspace=${encodeURIComponent(ws)}`);
        const balances = (Array.isArray(data.balances) ? data.balances : [])
            .map(b => {
                const info = this.formatAr360BalanceLabel(b);
                return `<span class="ar360-balance-pill is-${info.tone}">${escapeHTML(info.text)}</span>`;
            })
            .join('');
        const holdBadge = data.is_financial_hold
            ? `<span class="ar360-badge is-danger">Financial Hold</span>`
            : `<span class="ar360-badge is-success">${escapeHTML(data.financial_status || 'Good Standing')}</span>`;

        return `
            <div class="student-ar-360-chip">
                <div class="ar360-chip-meta">
                    <span class="ar360-badge is-ws-${escapeHTML(ws)}">${escapeHTML(modLabel)} A/R</span>
                    ${holdBadge}
                    ${balances}
                </div>
                <button type="button" class="btn btn-outline btn-sm btn-open-ar-360" data-ar-path="${stmtPath}" style="padding: 0.14rem 0.5rem; font-size: 0.79rem;">
                    <i data-lucide="external-link" style="width: 12px; height: 12px;"></i> A/R
                </button>
            </div>
        `;
    },

    async switchToArApp(arPath = '/dashboard') {
        const btn = document.getElementById('btn-switch-to-ar');
        if (btn) btn.disabled = true;
        try {
            const { data, error } = await supabase.auth.issueSsoTicket('ar');
            if (error) throw new Error(error.message || 'Failed to issue SSO ticket');
            const targetUrl = String(data?.target_url || '').trim().replace(/\/+$/, '');
            const ticket = data?.ticket;
            if (!targetUrl || !ticket) {
                throw new Error('AR_APP_URL is not configured.');
            }
            const normalizedPath = arPath.startsWith('/') ? arPath : `/${arPath}`;
            window.location.href = `${targetUrl}${normalizedPath}#sso=${encodeURIComponent(ticket)}`;
        } catch (err) {
            Toast.show(err?.message || 'Unable to switch to Student Accounts.', 'error');
            if (btn) btn.disabled = false;
        }
    }
};

export function applyArIntegrationUiMixin(AppClass) {
    Object.assign(AppClass.prototype, arIntegrationUiMethods);
}
