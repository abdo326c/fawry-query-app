// Banque Misr statement import: reading files, previewing what would change, saving, history and undo.
// The two windows are drawn by React components (src/components/bm), loaded when first needed.
import { supabase } from './supabase.js';
import { toDateOnly, toPeriodMonth } from './rules.js';
import {
    parseBankStatementGrid,
    parseBanqueMisrPdfText,
    reconstructBanqueMisrPdfLinesFromPages,
    analyzeBanqueMisrPdfLayout,
    pairStatementFiles,
    matchForeignDepositsToStudents,
    DEFAULT_FOREIGN_BANK
} from './foreign-transactions.js';
import { bmReviewValues, checkStatementContinuity, mergeExistingForeignMatch, planBmImport } from './bm-import-plan.js';
import {
    applyHistoryConsistencyGuard,
    buildHistoricalNameIndex,
    buildPastMatchIndex,
    checkDepositHistoryConsistency,
    suggestFromPastMatches
} from './bm-suggestions.js';
import { ensureXlsx, ensureImportLibs, inlineIcon, Toast } from './app-utils.js';

const ROW_ORDER = { changed: 0, kept: 1, closed: 2, new: 3, same: 4 };
const AR_STATUS_CHUNK = 200;

const byId = id => document.getElementById(id);
const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

let bmReact = null;
const loadBmReact = async () => (bmReact ??= await import('./src/components/bm/mount.tsx'));

class ForeignImportMixin {
    initForeignImport() {
        this.pendingForeignExtraction = null;

        byId('btn-show-foreign-import')?.addEventListener('click', () => {
            if (!this.requireRole('operator', 'import bank statements')) return;
            // Always start empty, however the window was closed last time (Esc / backdrop included).
            this.resetForeignImportModal();
            byId('modal-foreign-import')?.classList.remove('hidden');
            if (window.lucide) lucide.createIcons({ root: byId('modal-foreign-import') });
        });
        // Cancel and the × button discard the extracted statement.
        byId('modal-foreign-import')?.addEventListener('click', (e) => {
            if (e.target.closest('.btn-close, .modal-footer .btn-outline')) this.resetForeignImportModal();
        });

        const dropZone = byId('foreign-drop-zone');
        const fileInput = byId('foreign-file-input');
        if (dropZone && fileInput) {
            dropZone.addEventListener('dragover', (e) => {
                e.preventDefault();
                dropZone.classList.add('dragover');
            });
            dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
            dropZone.addEventListener('drop', (e) => {
                e.preventDefault();
                dropZone.classList.remove('dragover');
                if (e.dataTransfer?.files?.length) this.handleForeignStatementFiles(Array.from(e.dataTransfer.files));
            });
            fileInput.addEventListener('change', (e) => {
                if (e.target.files?.length) {
                    this.handleForeignStatementFiles(Array.from(e.target.files));
                    e.target.value = '';
                }
            });
        }

        byId('btn-confirm-foreign-import')?.addEventListener('click', () => this.savePendingForeignDeposits());
        byId('btn-foreign-import-history')?.addEventListener('click', () => this.openBmImportHistory());
    }

    async loadPdfJsLibrary() {
        // pdf.js 4.x (self-hosted in vendor/ for strict CSP and zero external CDN reliance).
        if (window.pdfjsLib) return window.pdfjsLib;
        const base = typeof window !== 'undefined' && window.location?.href
            ? new URL('./vendor/', window.location.href).href.replace(/\/$/, '')
            : './vendor';
        let lib;
        try {
            lib = await import(/* @vite-ignore */ `${base}/pdf.min.mjs`);
        } catch {
            throw new Error('Failed to load local PDF reader library');
        }
        if (!lib?.getDocument) throw new Error('PDF.js failed to initialize');
        lib.GlobalWorkerOptions.workerSrc = `${base}/pdf.worker.min.mjs`;
        window.pdfjsLib = lib;
        return lib;
    }

    async extractTextFromPdfFile(file) {
        const pdfjsLib = await this.loadPdfJsLibrary();
        const arrayBuffer = await file.arrayBuffer();
        // isEvalSupported:false: never compile font/function code with eval/new Function.
        const pdf = await pdfjsLib.getDocument({ data: arrayBuffer, isEvalSupported: false }).promise;
        const pagesItems = [];

        for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
            const page = await pdf.getPage(pageNum);
            const textContent = await page.getTextContent();
            const items = (textContent.items || []).map(item => ({
                str: item.str || '',
                x: item.transform ? item.transform[4] : 0,
                y: item.transform ? item.transform[5] : 0
            }));
            pagesItems.push(items);
        }

        return {
            text: reconstructBanqueMisrPdfLinesFromPages(pagesItems),
            layout: analyzeBanqueMisrPdfLayout(pagesItems)
        };
    }

    async parseSingleForeignStatementFile(file) {
        const name = String(file.name || '').toLowerCase();
        if (name.endsWith('.pdf')) {
            const { text, layout } = await this.extractTextFromPdfFile(file);
            return parseBanqueMisrPdfText(text, layout);
        }
        if (name.endsWith('.csv')) {
            await ensureImportLibs();
            return new Promise((resolve, reject) => {
                Papa.parse(file, {
                    header: false,
                    skipEmptyLines: false,
                    complete: (res) => resolve(parseBankStatementGrid(res.data || [])),
                    error: (err) => reject(err)
                });
            });
        }
        // Excel (.xlsx / .xls)
        await ensureXlsx();
        const buffer = await file.arrayBuffer();
        const wb = XLSX.read(buffer, { type: 'array' });
        const firstSheet = wb.Sheets[wb.SheetNames[0]];
        const grid = XLSX.utils.sheet_to_json(firstSheet, { header: 1, defval: '' });
        return parseBankStatementGrid(grid);
    }

    async handleForeignStatementFiles(files) {
        if (!files || files.length === 0) return;
        // A second file dropped while the first is still being read wins.
        const requestId = (this._bmReadRequestId = (this._bmReadRequestId || 0) + 1);
        const isStale = () => requestId !== this._bmReadRequestId;
        try {
            this.pendingForeignExtraction = null;
            this.updateBmImportButton();
            Toast.show(`Reading ${files.length} bank statement file(s)...`, 'info');
            const students = await this.ensureStudentsLoadedForForeign();

            const parsedFiles = [];
            for (const file of files) {
                const parsed = await this.parseSingleForeignStatementFile(file);
                parsedFiles.push({ name: file.name, isPdf: /\.pdf$/i.test(file.name), parsed });
            }

            // The Excel/CSV statement is the data (exact cells). A PDF of the same account and period
            // is only used to cross-check it; a PDF without its Excel is imported with a warning.
            const { statements: parsedStatements, integrity } = pairStatementFiles(parsedFiles);
            const all = key => parsedStatements.flatMap(st => st.parsed[key] || []);
            const statements = parsedStatements.map(({ name, parsed: { metadata: m = {} } }) => ({
                file_name: name,
                account_number: m.accountNumber || null,
                currency: m.currency || 'USD',
                date_from: m.dateFrom || null,
                date_to: m.dateTo || null,
                opening_balance: m.openingBalance ?? null,
                closing_balance: m.closingBalance ?? null
            }));

            // Student Directory name matching and Manual Fixes run first, then check against prior BM history.
            const rawDeposits = all('deposits');
            const matched = matchForeignDepositsToStudents(rawDeposits, students).map(d => this.toForeignDbRow(d)).filter(Boolean);
            const { data: context, error } = await supabase.bmImports.getContext({
                references: matched.map(r => r.reference_number),
                accounts: statements.map(s => s.account_number)
            });
            if (error) throw new Error(`The saved deposits could not be read to compare with this statement: ${error.message}`);
            const { renderBmImportPreview } = await loadBmReact();
            if (isStale()) return;

            const historyRows = (Array.isArray(context.history) && context.history.length > 0)
                ? context.history
                : (this.foreignTransactions || []);
            const historyGuard = applyHistoryConsistencyGuard(matched, historyRows, this.studentMasterByIdMap);
            const incoming = historyGuard.rows;

            const closedMonths = new Set(context.closed_months || []);
            const plan = planBmImport(incoming, context.existing || [], d => closedMonths.has(toPeriodMonth(d)));
            const continuity = checkStatementContinuity(statements, context.statements || []);
            const checks = {
                errors: [...integrity.errors],
                warnings: [...integrity.warnings, ...continuity.warnings, ...historyGuard.warnings],
                passed: [...(integrity.passed || []), ...continuity.passed, ...historyGuard.passed]
            };
            const closedItems = plan.items.filter(i => i.action === 'closed');
            if (closedItems.length > 0) {
                const months = [...new Set(closedItems.map(i => toPeriodMonth(i.incoming.value_date)))].sort().join(', ');
                checks.errors.push(`${plural(closedItems.length, 'new deposit')} fall in closed accounting period(s): ${months}. An Admin must reopen the period first.`);
            }
            for (const c of plan.duplicateConflicts) {
                checks.warnings.push(`${c.reference_number} appears twice with different amounts (${c.amounts.join(' and ')}). Only the last one is imported.`);
            }

            this.pendingForeignExtraction = { statements, plan, checks, confirmed: new Set() };
            const panel = byId('foreign-import-preview-panel');
            if (!panel) return;
            panel.classList.remove('hidden');
            renderBmImportPreview(
                panel,
                String(requestId),
                this.buildBmPreviewProps(statements, plan, checks, [...all('excludedReversals'), ...all('excludedTreasury')], historyGuard, historyRows)
            );
            this.updateBmImportButton();

            const { counts } = plan;
            if (checks.errors.length > 0) {
                Toast.show(`Statement checks failed (${checks.errors.length} problem(s)). The import is blocked until they are resolved.`, 'error');
            } else {
                Toast.show(`${plural(counts.new, 'new deposit')}, ${counts.same} already there${counts.changed ? `, ${counts.changed} changed` : ''}`, 'success');
            }
        } catch (err) {
            if (isStale()) return;
            console.error('Error parsing bank statement:', err);
            this.resetForeignImportModal();
            Toast.show('Failed to read the statement: ' + (err.message || err), 'error');
        }
    }

    buildBmPreviewProps(statements, plan, checks, excluded, historyGuard = null, historyRows = null) {
        const pastSource = (Array.isArray(historyRows) && historyRows.length > 0) ? historyRows : this.foreignTransactions;
        const pastMatches = buildPastMatchIndex(pastSource);
        const historyIndex = buildHistoricalNameIndex(pastSource);
        const batchRows = plan.items.map(i => i.incoming);
        const matchCounts = { exact: 0, byName: 0, missing: 0 };
        const rows = plan.items.map(item => {
            // Show the student that will be stored: a protected match survives the import.
            const shown = mergeExistingForeignMatch(item.incoming, item.existing);
            if (shown.match_source === 'name_match') matchCounts.byName++;
            else if (shown.id_status === 'Valid') matchCounts.exact++;
            else matchCounts.missing++;
            const [suggestion] = suggestFromPastMatches(shown, pastMatches);

            let historyCheck = historyGuard?.byRef?.get(item.reference_number) || null;
            if (String(shown.student_id || '') !== String(item.incoming.student_id || '')) {
                const rechecked = checkDepositHistoryConsistency(shown, historyIndex, batchRows);
                const message = rechecked.status === 'conflict'
                    ? `History conflict: ID ${shown.student_id} here differs from prior BM deposit(s) using ${rechecked.conflicts.map(c => `${c.student_id} [ref: ${c.refs.slice(0, 3).join(', ')}]`).join('; ')}.`
                    : '';
                historyCheck = { ...rechecked, heldBack: false, message };
            }
            return {
                reference_number: item.reference_number,
                action: item.action,
                value_date: toDateOnly(item.incoming.value_date) || '-',
                student_id: shown.student_id || '',
                student_level: shown.student_level || '',
                amount: Number(item.incoming.amount) || 0,
                currency: item.incoming.currency,
                description: item.incoming.description || '',
                id_status: shown.id_status || 'Missing ID',
                fill: item.fill,
                reason: item.reason,
                changes: item.changes,
                suggestion: suggestion ? `${suggestion.student_id}${suggestion.name ? ` ${suggestion.name}` : ''}` : '',
                historyCheck: historyCheck ? {
                    status: historyCheck.status,
                    sameIdCount: historyCheck.sameIdCount || 0,
                    message: historyCheck.message || '',
                    heldBack: Boolean(historyCheck.heldBack)
                } : undefined
            };
        }).sort((a, b) => {
            const ac = a.historyCheck?.status === 'conflict' ? 0 : 1;
            const bc = b.historyCheck?.status === 'conflict' ? 0 : 1;
            return ac - bc || ROW_ORDER[a.action] - ROW_ORDER[b.action];
        });

        const unique = key => [...new Set(statements.map(s => s[key]).filter(Boolean))].join(', ');
        return {
            account: unique('account_number'),
            currency: unique('currency') || 'USD',
            bank: DEFAULT_FOREIGN_BANK,
            period: statements.filter(s => s.date_from).map(s => `${s.date_from} → ${s.date_to || '?'}`).join(', '),
            matchCounts,
            counts: plan.counts,
            rows,
            excluded,
            integrity: checks,
            onConfirmedChange: refs => {
                if (!this.pendingForeignExtraction) return;
                this.pendingForeignExtraction.confirmed = new Set(refs);
                this.updateBmImportButton();
            }
        };
    }

    updateBmImportButton({ saving = false } = {}) {
        const btn = byId('btn-confirm-foreign-import');
        if (!btn) return;
        const ext = this.pendingForeignExtraction;
        let label = 'Save Student Deposits';
        let icon = 'check';
        let enabled = false;
        if (saving) {
            label = 'Saving...';
            icon = '';
        } else if (ext?.checks.errors.length) {
            label = 'Import blocked: fix the problems above';
            icon = '';
        } else if (ext) {
            const updates = new Set([...ext.confirmed, ...ext.plan.items.filter(i => i.fill).map(i => i.reference_number)]).size;
            const parts = [];
            if (ext.plan.counts.new) parts.push(`Import ${plural(ext.plan.counts.new, 'New Deposit')}`);
            if (updates) parts.push(`Update ${updates}`);
            // Saving a statement with nothing new still records its balances for the continuity check.
            label = parts.join(' and ') || 'Save statement record (nothing new)';
            enabled = ext.plan.items.length > 0 || ext.statements.some(s => s.account_number && s.date_from && s.date_to);
        }
        btn.disabled = !enabled;
        // Inline icon, not lucide.createIcons(): that redraws every icon on the page, and when this runs
        // from a click on the window's ×, the clicked icon would be gone before the window can close.
        btn.innerHTML = `${icon ? inlineIcon(icon, 16) : ''} ${label}`;
    }

    /** Clears the statement import window back to its empty "drop files here" state. */
    resetForeignImportModal() {
        this._bmReadRequestId = (this._bmReadRequestId || 0) + 1; // drops a file still being read
        this.pendingForeignExtraction = null;
        const panel = byId('foreign-import-preview-panel');
        if (panel) {
            panel.classList.add('hidden');
            bmReact?.clearBmRoot(panel);
        }
        const input = byId('foreign-file-input');
        if (input) input.value = '';
        this.updateBmImportButton();
    }

    async savePendingForeignDeposits() {
        const ext = this.pendingForeignExtraction;
        if (!ext || ext.saving) return;
        if (ext.checks.errors.length) {
            Toast.show('This statement failed its checks, so it cannot be imported. See the problems listed above the preview.', 'error');
            return;
        }
        ext.saving = true;
        this.updateBmImportButton({ saving: true });
        const { data, error } = await supabase.bmImports.save({
            deposits: ext.plan.items.map(i => i.incoming),
            statements: ext.statements,
            confirmed: ext.plan.items
                .filter(i => i.action === 'changed' && ext.confirmed.has(i.reference_number))
                .map(i => ({ reference_number: i.reference_number, before: bmReviewValues(i.existing) }))
        });
        ext.saving = false;
        if (error) {
            // Nothing was saved (one transaction), so the window stays open for another try.
            if (this.pendingForeignExtraction === ext) this.updateBmImportButton();
            Toast.show(`Import not saved: ${error.message}`, 'error');
            return;
        }

        const accBadge = byId('foreign-stat-account-badge');
        if (accBadge) accBadge.textContent = `Bank: ${DEFAULT_FOREIGN_BANK} · ${ext.statements[0]?.currency || 'USD'}`;
        if (this.pendingForeignExtraction === ext) {
            byId('modal-foreign-import')?.classList.add('hidden');
            this.resetForeignImportModal();
        }
        this.erpBaseKey = null;
        this.invalidateTabs('dashboard');
        await this.loadForeignTransactions();
        const parts = [`${plural(data.added, 'new deposit')}`, `${data.updated} updated`, `${data.same} already there`];
        if (data.kept) parts.push(`${plural(data.kept, 'difference')} not applied`);
        Toast.show(`Statement saved: ${parts.join(', ')}`, 'success');
    }

    async openBmImportHistory() {
        const container = byId('bm-import-history-root');
        if (!container) return;
        byId('modal-bm-import-history')?.classList.remove('hidden');
        const { renderBmImportHistory } = await loadBmReact();
        this._bmHistory = { imports: null, error: '', busyId: '' };
        this._renderBmHistory = (patch) => {
            Object.assign(this._bmHistory, patch);
            renderBmImportHistory(container, { ...this._bmHistory, canUndo: this.hasRole('admin'), onUndo: id => this.undoBmImport(id) });
        };
        this._renderBmHistory({});
        await this.refreshBmImportHistory();
    }

    async refreshBmImportHistory() {
        const { data, error } = await supabase.bmImports.history();
        this._renderBmHistory(error ? { error: `Import history could not be loaded: ${error.message}` } : { imports: data.imports, error: '' });
    }

    /** Deposits posted in Finance A/R: { posted: [refs], unavailable: true when A/R cannot answer }. */
    async getArPostedBmRefs(refs) {
        const posted = [];
        for (let i = 0; i < refs.length; i += AR_STATUS_CHUNK) {
            const { data } = await supabase.ar.getPostingStatus([], refs.slice(i, i + AR_STATUS_CHUNK));
            if (!data?.available || data.workspace_errors?.length) return { posted, unavailable: true };
            for (const [ref, status] of Object.entries(data.bm || {})) {
                if (status?.posted) posted.push(ref);
            }
        }
        return { posted, unavailable: false };
    }

    async undoBmImport(importId) {
        if (!this.requireRole('admin', 'undo a statement import')) return;
        this._renderBmHistory({ busyId: importId });
        try {
            const first = await supabase.bmImports.previewUndo({ import_id: importId });
            if (first.error) throw new Error(first.error.message);
            const { posted, unavailable } = await this.getArPostedBmRefs(first.data.references);
            const { data: plan, error } = posted.length
                ? await supabase.bmImports.previewUndo({ import_id: importId, ar_posted: posted })
                : first;
            if (error) throw new Error(error.message);
            if (plan.delete_count + plan.restore_count === 0) {
                Toast.show('Nothing can be undone: every deposit of this import is posted, in a closed month, edited since, or in a later import.', 'warning');
                return;
            }

            const lines = ['Undo this import?', ''];
            if (plan.delete_count) lines.push(`• ${plural(plan.delete_count, 'deposit')} added by it will be deleted.`);
            if (plan.restore_count) lines.push(`• ${plural(plan.restore_count, 'deposit')} will get their earlier values back.`);
            if (plan.kept.length) {
                const perReason = new Map();
                for (const k of plan.kept) perReason.set(k.reason, (perReason.get(k.reason) || 0) + 1);
                lines.push(`• ${plural(plan.kept.length, 'deposit')} will stay as is (${[...perReason].map(([reason, n]) => `${n} ${reason}`).join('; ')}).`);
            }
            if (unavailable) lines.push('', 'Warning: Finance A/R could not be checked. Deposits already posted there would be removed here too.');
            lines.push('', 'To bring the deposits back, import the statement again.');
            if (!await window.customConfirm(lines.join('\n'), 'Undo import', 'Cancel')) return;

            const { data, error: undoError } = await supabase.bmImports.undo({ import_id: importId, ar_posted: posted });
            if (undoError) throw new Error(undoError.message);
            Toast.show(`Import undone: ${data.delete_count} deleted, ${data.restore_count} restored, ${data.kept.length} kept`, 'success');
            this.erpBaseKey = null;
            this.invalidateTabs('dashboard');
            await Promise.all([this.refreshBmImportHistory(), this.loadForeignTransactions()]);
        } catch (err) {
            Toast.show(`Import not undone: ${err.message}`, 'error');
        } finally {
            this._renderBmHistory({ busyId: '' });
        }
    }
}

export function applyForeignImportMixin(AppClass) {
    for (const name of Object.getOwnPropertyNames(ForeignImportMixin.prototype)) {
        if (name !== 'constructor') {
            Object.defineProperty(AppClass.prototype, name, Object.getOwnPropertyDescriptor(ForeignImportMixin.prototype, name));
        }
    }
}
