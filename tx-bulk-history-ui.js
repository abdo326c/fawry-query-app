/**
 * Transactions Bulk Student ID Assignment & Import History / Duplicate Cleanup UI mixin.
 */
import { supabase } from './supabase.js';
import {
    validateID,
    isLockedTransaction,
    fetchAll,
    fetchByIn,
    recomputeTransactions,
    updateRuleFields,
    escapeHTML,
    toDateOnly,
    toPeriodMonth,
    isDateInClosedPeriods,
    analyzeBulkIdAssignment
} from './rules.js';
import {
    renderIcons,
    formatMoney,
    formatDateTime,
    Toast
} from './app-utils.js';

const txBulkHistoryUiMethods = {
    initTransactionBulkAssign() {
        const selectAllEl = document.getElementById('tx-select-all');
        const btnClear = document.getElementById('btn-tx-clear-selection');
        const btnSameMobile = document.getElementById('btn-tx-select-same-mobile');
        const idInput = document.getElementById('tx-bulk-student-id');
        const idStatusEl = document.getElementById('tx-bulk-id-status');
        const btnApply = document.getElementById('btn-tx-bulk-assign-id');

        selectAllEl?.addEventListener('change', () => {
            const pageRows = this.currentPageTransactions || [];
            pageRows.forEach(tx => {
                if (!tx || tx.id == null) return;
                const key = String(tx.id);
                if (selectAllEl.checked) this.selectedTransactionsMap.set(key, tx);
                else this.selectedTransactionsMap.delete(key);
            });
            document.querySelectorAll('#transactions-body .tx-row-checkbox').forEach(cb => {
                cb.checked = selectAllEl.checked;
            });
            this.updateTxBulkSelectionUI();
        });

        btnClear?.addEventListener('click', () => {
            this.selectedTransactionsMap.clear();
            document.querySelectorAll('#transactions-body .tx-row-checkbox').forEach(cb => {
                cb.checked = false;
            });
            this.updateTxBulkSelectionUI();
        });

        btnSameMobile?.addEventListener('click', () => {
            const selectedMobiles = new Set(
                Array.from(this.selectedTransactionsMap.values())
                    .map(t => String(t?.customer_mobile || '').replace(/\D/g, '').slice(-10))
                    .filter(Boolean)
            );
            if (selectedMobiles.size === 0) {
                Toast.show('Selected row(s) do not have a customer mobile number.', 'info');
                return;
            }
            const pageRows = this.currentPageTransactions || [];
            let added = 0;
            pageRows.forEach(tx => {
                if (!tx || tx.id == null) return;
                const mob = String(tx.customer_mobile || '').replace(/\D/g, '').slice(-10);
                if (mob && selectedMobiles.has(mob)) {
                    const key = String(tx.id);
                    if (!this.selectedTransactionsMap.has(key)) {
                        this.selectedTransactionsMap.set(key, tx);
                        added++;
                    }
                }
            });
            document.querySelectorAll('#transactions-body .tx-row-checkbox').forEach(cb => {
                const txId = cb.getAttribute('data-tx-id');
                cb.checked = Boolean(txId && this.selectedTransactionsMap.has(txId));
            });
            this.updateTxBulkSelectionUI();
            Toast.show(
                added > 0
                    ? `Added ${added} matching row(s) sharing the same mobile number.`
                    : 'All visible rows sharing that mobile number are already selected.',
                'info'
            );
        });

        idInput?.addEventListener('input', () => {
            const val = String(idInput.value || '').trim();
            if (!idStatusEl) return;
            if (!val) {
                idStatusEl.textContent = '';
                idStatusEl.style.color = 'var(--text-muted)';
                return;
            }
            const status = validateID(val);
            const student = this.studentMasterByIdMap?.get(val.toLowerCase()) || null;
            idStatusEl.textContent = student?.full_name ? `${status} — ${student.full_name}` : status;
            idStatusEl.style.color = status === 'Valid' ? 'var(--success)' : 'var(--warning, #f59e0b)';
        });

        btnApply?.addEventListener('click', () => this.applyBulkStudentIdToSelected());

        document.getElementById('btn-tx-copy-sum')?.addEventListener('click', (e) => {
            const sum = this.computeSelectedTransactionsSum();
            this.copyTextWithToast(sum.toFixed(2), 'Selected Sum (EGP)', e.currentTarget);
        });
    },

    computeSelectedTransactionsSum() {
        let sum = 0;
        if (this.selectedTransactionsMap && this.selectedTransactionsMap.size > 0) {
            for (const tx of this.selectedTransactionsMap.values()) {
                sum += Number(tx?.item_price || 0) || 0;
            }
        }
        return Math.round(sum * 100) / 100;
    },

    updateTxBulkSelectionUI() {
        const bar = document.getElementById('tx-bulk-assign-bar');
        const countEl = document.getElementById('tx-bulk-selected-count');
        const sumEl = document.getElementById('tx-bulk-selected-sum');
        const selectAllEl = document.getElementById('tx-select-all');
        const idInput = document.getElementById('tx-bulk-student-id');
        const btnApply = document.getElementById('btn-tx-bulk-assign-id');

        const selectedCount = this.selectedTransactionsMap?.size || 0;
        const selectedSum = this.computeSelectedTransactionsSum();
        if (countEl) countEl.textContent = String(selectedCount);
        if (sumEl) sumEl.textContent = `EGP ${formatMoney(selectedSum)}`;
        if (bar) bar.classList.toggle('hidden', selectedCount === 0);

        const canEdit = this.hasRole('accountant');
        if (idInput) idInput.style.display = canEdit ? '' : 'none';
        if (btnApply) btnApply.style.display = canEdit ? '' : 'none';

        if (selectAllEl) {
            const pageRows = (this.currentPageTransactions || []).filter(t => t && t.id != null);
            const checkedOnPage = pageRows.filter(t => this.selectedTransactionsMap?.has(String(t.id))).length;
            selectAllEl.checked = pageRows.length > 0 && checkedOnPage === pageRows.length;
            selectAllEl.indeterminate = checkedOnPage > 0 && checkedOnPage < pageRows.length;
        }
    },

    // Shows every row that will change (current ID -> new ID) before a bulk Student ID assignment.
    // Blocked selections only offer Close; risky ones need the new ID typed again.
    reviewBulkIdAssignment(review, { newId, idStatus, closedCount = 0 } = {}) {
        if (typeof window._activeBulkReviewCancel === 'function') window._activeBulkReviewCancel();
        return new Promise((resolve) => {
            const esc = (v) => escapeHTML(String(v ?? ''));
            const student = this.studentMasterByIdMap?.get(String(newId).toLowerCase()) || null;
            const rowsHtml = review.changing.map(tx => `
                <tr>
                    <td>${esc(tx.reference_number)}</td>
                    <td>${esc(toDateOnly(tx.payment_date) || tx.payment_date || '')}</td>
                    <td>${esc(tx.student_id || '-')} &rarr; <strong>${esc(newId)}</strong></td>
                    <td>${esc(tx.customer_mobile || '-')}</td>
                    <td>${esc(tx.item_name || '')}</td>
                    <td style="text-align:right;">${esc(formatMoney(tx.item_price))}</td>
                </tr>`).join('');
            const notes = [];
            if (idStatus !== 'Valid') notes.push(`New ID validation: ${idStatus}.`);
            if (review.unchanged > 0) notes.push(`${review.unchanged} selected row(s) already have this ID and are left as they are.`);
            if (closedCount > 0) notes.push(`${closedCount} row(s) in closed accounting periods are skipped.`);
            const locked = review.changing.filter(t => isLockedTransaction(t)).length;
            if (locked > 0) notes.push(`${locked} row(s) are settled or already posted to ERP (ERP batch stays unchanged).`);

            const overlay = document.createElement('div');
            overlay.id = 'modal-bulk-id-review';
            overlay.className = 'modal';
            overlay.style.zIndex = '99998';
            overlay.setAttribute('role', 'alertdialog');
            overlay.setAttribute('aria-modal', 'true');
            const boxBg = review.blocked ? 'var(--danger-bg, rgba(239,68,68,0.12))' : 'var(--warning-bg, rgba(245,158,11,0.12))';
            const boxFg = review.blocked ? 'var(--danger, #ef4444)' : 'var(--warning, #f59e0b)';
            overlay.innerHTML = `
                <div class="modal-content glass-card" style="max-width: 900px; width: 95%;">
                    <div class="modal-header"><h2 style="font-size:1.2rem;">${review.blocked ? 'Bulk assignment blocked' : 'Review Student ID change'}</h2></div>
                    <div class="modal-body" style="max-height: 65vh; overflow:auto;">
                        <p style="margin:0 0 0.6rem;">Assign <strong>${esc(newId)}</strong>${student?.full_name ? ` (${esc(student.full_name)})` : ''} to <strong>${review.changing.length}</strong> transaction(s):</p>
                        ${review.reasons.length ? `<div data-bulk-review-reasons style="padding:0.6rem 0.8rem;border-radius:6px;margin-bottom:0.6rem;background:${boxBg};color:${boxFg};">${review.reasons.map(esc).join('<br>')}</div>` : ''}
                        ${notes.length ? `<p style="color:var(--text-muted);font-size:0.82rem;margin:0 0 0.6rem;">${notes.map(esc).join('<br>')}</p>` : ''}
                        <table class="data-table" style="width:100%;font-size:0.8rem;">
                            <thead><tr><th>Ref</th><th>Date</th><th>Student ID</th><th>Mobile</th><th>Item</th><th style="text-align:right;">Price</th></tr></thead>
                            <tbody>${rowsHtml}</tbody>
                        </table>
                        ${review.requiresTypedConfirm ? `<label style="display:block;margin-top:0.8rem;font-size:0.85rem;">Type the new Student ID <strong>${esc(newId)}</strong> to confirm:
                            <input type="text" data-bulk-review-confirm class="input-text" autocomplete="off" style="margin-top:0.3rem;width:220px;"></label>` : ''}
                    </div>
                    <div class="modal-footer" style="display:flex;gap:0.75rem;justify-content:flex-end;">
                        <button type="button" class="btn btn-outline" data-bulk-review-cancel>${review.blocked ? 'Close' : 'Cancel'}</button>
                        ${review.blocked ? '' : `<button type="button" class="btn btn-primary" data-bulk-review-ok ${review.requiresTypedConfirm ? 'disabled' : ''}>Apply to ${review.changing.length} transaction(s)</button>`}
                    </div>
                </div>`;
            document.body.appendChild(overlay);

            const btnOk = overlay.querySelector('[data-bulk-review-ok]');
            const btnCancel = overlay.querySelector('[data-bulk-review-cancel]');
            const confirmInput = overlay.querySelector('[data-bulk-review-confirm]');
            let onKey = null;
            const finish = (result) => {
                if (window._activeBulkReviewCancel === onCancel) window._activeBulkReviewCancel = null;
                window.removeEventListener('keydown', onKey);
                overlay.remove();
                resolve(result);
            };
            const onCancel = () => finish(false);
            onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); onCancel(); } };
            window._activeBulkReviewCancel = onCancel;
            window.addEventListener('keydown', onKey);
            btnCancel.addEventListener('click', onCancel);
            confirmInput?.addEventListener('input', () => {
                if (btnOk) btnOk.disabled = confirmInput.value.trim().toLowerCase() !== String(newId).trim().toLowerCase();
            });
            btnOk?.addEventListener('click', () => { if (!btnOk.disabled) finish(true); });
            (confirmInput || btnCancel).focus();
        });
    },

    async applyBulkStudentIdToSelected() {
        if (!this.requireRole('accountant', 'bulk-assign Student IDs')) return;
        const idInput = document.getElementById('tx-bulk-student-id');
        const btnApply = document.getElementById('btn-tx-bulk-assign-id');
        const newId = String(idInput?.value || '').trim();
        if (!newId) {
            Toast.show('Enter a Student ID to assign.', 'warning');
            idInput?.focus();
            return;
        }

        const selectedRows = Array.from(this.selectedTransactionsMap?.values() || []);
        if (selectedRows.length === 0) {
            Toast.show('Select at least one transaction row first.', 'info');
            return;
        }

        const closedRows = [];
        const openRows = [];
        for (const tx of selectedRows) {
            if (isDateInClosedPeriods(tx?.payment_date, this.closedPeriodSet)) {
                closedRows.push(tx);
            } else {
                openRows.push(tx);
            }
        }
        if (openRows.length === 0) {
            const months = [...new Set(closedRows.map(r => toPeriodMonth(r.payment_date)).filter(Boolean))].sort();
            Toast.show(`Blocked: all selected row(s) belong to closed accounting period(s): ${months.join(', ')}.`, 'error');
            return;
        }

        const idStatus = validateID(newId);
        const review = analyzeBulkIdAssignment(openRows, newId);
        if (review.changing.length === 0) {
            Toast.show(`All selected row(s) already have Student ID ${newId}.`, 'info');
            return;
        }
        const ok = await this.reviewBulkIdAssignment(review, { newId, idStatus, closedCount: closedRows.length });
        if (!ok) return;
        // only rows whose ID actually changes are written
        const rowsToChange = review.changing;
        const uniqueRefs = [...new Set(rowsToChange.map(t => String(t.reference_number || '').trim()).filter(Boolean))];

        const origHtml = btnApply ? btnApply.innerHTML : '';
        if (btnApply) {
            btnApply.disabled = true;
            btnApply.innerHTML = '<i data-lucide="loader" class="spin"></i> Applying...';
            renderIcons(btnApply);
        }

        try {
            const existingFixes = await fetchByIn('manual_fixes', '*', 'reference_number', uniqueRefs, 'reference_number');
            const prevMap = new Map(existingFixes.map(f => [String(f.reference_number || '').trim(), f]));

            const fixesToUpsert = uniqueRefs.map(ref => {
                const prev = prevMap.get(ref);
                return {
                    reference_number: ref,
                    correct_id: newId,
                    item_name: prev?.item_name || null,
                    mapping: prev?.mapping || null,
                    second_mapping: prev?.second_mapping || null
                };
            });

            for (let i = 0; i < fixesToUpsert.length; i += 500) {
                const chunk = fixesToUpsert.slice(i, i + 500);
                const { error } = await supabase.from('manual_fixes').upsert(chunk, {
                    onConflict: 'reference_number',
                    ignoreDuplicates: false
                });
                if (error) throw error;
            }

            if (Array.isArray(this.allFixesData)) {
                const updatedSet = new Set(uniqueRefs.map(r => r.toLowerCase()));
                this.allFixesData = this.allFixesData.filter(f => !updatedSet.has(String(f.reference_number || '').trim().toLowerCase()));
                this.allFixesData.push(...fixesToUpsert);
                this.allFixesData.sort((a, b) => String(a.reference_number || '').localeCompare(String(b.reference_number || '')));
                this.updateFixesStatsAndDropdowns?.(this.allFixesData);
            }

            const fixesMap = new Map(fixesToUpsert.map(f => [f.reference_number, f]));
            const changes = await recomputeTransactions(rowsToChange, {
                includeLocked: true,
                fixes: fixesMap,
                mappings: this.allMappingsData || undefined
            });
            const updatedCount = changes.length > 0 ? await updateRuleFields(changes) : 0;

            await this.logAudit(
                'Bulk Student ID Assigned',
                uniqueRefs.slice(0, 10).join(', ') + (uniqueRefs.length > 10 ? ` (+${uniqueRefs.length - 10} more)` : ''),
                {
                    assigned_student_id: newId,
                    id_status: idStatus,
                    reference_count: uniqueRefs.length,
                    rows_selected: rowsToChange.length,
                    transactions_updated: updatedCount,
                    closed_period_skipped: closedRows.length,
                    revert_data: {
                        table_name: 'manual_fixes',
                        operation: 'update',
                        previous_rows: existingFixes,
                        inserted_keys: uniqueRefs.filter(ref => !prevMap.has(ref))
                    }
                }
            );

            this.selectedTransactionsMap.clear();
            if (idInput) idInput.value = '';
            const idStatusEl = document.getElementById('tx-bulk-id-status');
            if (idStatusEl) idStatusEl.textContent = '';

            this.markLocalTxMutation();
            this.updateTxBulkSelectionUI();
            this.invalidateDistinctCache();
            this.invalidateTabs('dashboard', 'transactions', 'fixes', 'erp-export');
            await this.loadTransactions();
            this.updateSidebarBadges({ force: true });

            Toast.show(`Assigned Student ID ${newId} to ${updatedCount || rowsToChange.length} transaction(s).`, 'success');
        } catch (err) {
            Toast.show('Bulk assign failed: ' + err.message, 'error');
        } finally {
            if (btnApply) {
                btnApply.innerHTML = origHtml;
                btnApply.disabled = false;
                renderIcons(btnApply);
            }
        }
    },

    initHistory() {
        const btnRefresh = document.getElementById('btn-refresh-history');
        if (btnRefresh) {
            btnRefresh.addEventListener('click', () => this.loadHistory());
        }

        const btnDetect = document.getElementById('btn-detect-duplicates');
        if (btnDetect) {
            btnDetect.addEventListener('click', () => this.detectDuplicates());
        }

        const btnCleanup = document.getElementById('btn-cleanup-duplicates');
        if (btnCleanup) {
            btnCleanup.addEventListener('click', async () => {
                if (window.duplicateCleanupMode === 'foreign') {
                    await this.cleanupForeignDuplicates();
                    return;
                }
                const ids = window.duplicateIdsToDelete || [];
                if (ids.length === 0) return;

                const btn = document.getElementById('btn-cleanup-duplicates');
                const originalText = btn.innerHTML;
                btn.innerHTML = '<i data-lucide="loader" class="spin"></i> Deleting...';
                btn.disabled = true;
                renderIcons(btn);

                let deleted = 0;
                try {
                    // The id list was built when duplicates were detected; re-check at delete time
                    // that the row is still unsettled and not recorded in ERP, and count only the
                    // rows the server actually deleted.
                    for (let i = 0; i < ids.length; i += 200) {
                        const chunk = ids.slice(i, i + 200);
                        const { data, error } = await supabase.from('transactions')
                            .delete()
                            .in('id', chunk)
                            .or('is_settled.is.null,is_settled.eq.false')
                            .is('erp_batch_number', null)
                            .select('id');
                        if (error) throw error;
                        deleted += Array.isArray(data) ? data.length : 0;
                    }
                    this.markTransactionsChanged();
                    const skipped = ids.length - deleted;
                    Toast.show(skipped > 0
                        ? `Deleted ${deleted} duplicate transaction(s); ${skipped} kept because they are settled, recorded in ERP or already gone.`
                        : `Successfully deleted ${deleted} duplicate transactions.`, skipped > 0 ? 'warning' : 'success');
                    document.getElementById('modal-detect-duplicates').classList.add('hidden');
                    window.duplicateIdsToDelete = [];
                    if (this.loadTransactions) this.loadTransactions();
                } catch (err) {
                    Toast.show(`Error deleting: ${err.message}${deleted > 0 ? ` (${deleted} duplicate(s) were already deleted before the error)` : ''}`, 'error');
                    if (deleted > 0) this.markTransactionsChanged();
                } finally {
                    btn.innerHTML = originalText;
                    btn.disabled = false;
                    renderIcons(btn);
                }
            });
        }

        // Setup revert buttons delegation
        const historyBody = document.getElementById('history-body');
        if (historyBody) {
            historyBody.addEventListener('click', async (e) => {
                const btn = e.target.closest('.btn-revert-batch');
                if (!btn) return;
                if (!this.requireRole('admin', 'revert import batches')) return;

                const batchId = btn.getAttribute('data-batch-id');
                const fileName = btn.getAttribute('data-file-name');
                const type = btn.getAttribute('data-type');

                if (type !== 'transactions') {
                    Toast.show('Only transaction batches can be reverted currently.', 'warning');
                    return;
                }

                if (!await window.customConfirm(`Are you sure you want to revert the import for "${fileName}"? This will delete the transactions first created by this import. Transactions already settled or recorded in ERP are kept.`, 'Revert', 'Cancel')) return;

                btn.innerHTML = '<i data-lucide="loader" class="spin"></i> Reverting...';
                btn.disabled = true;
                renderIcons(btn);

                try {
                    // Delete only rows first created by this batch that are NOT settled and NOT recorded in ERP
                    const { data: deletedRows, error: txError } = await supabase.from('transactions')
                        .delete()
                        .eq('batch_id', batchId)
                        .or('is_settled.is.null,is_settled.eq.false')
                        .is('erp_batch_number', null)
                        .select('id');
                    if (txError) throw txError;

                    const { count: keptCount, error: keptErr } = await supabase.from('transactions')
                        .select('id', { count: 'exact', head: true })
                        .eq('batch_id', batchId);
                    if (keptErr) throw keptErr;

                    // Update batch status
                    const { error: batchError } = await supabase.from('import_batches')
                        .update({ status: keptCount > 0 ? 'partially reverted' : 'reverted' })
                        .eq('id', batchId);
                    if (batchError) throw batchError;

                    this.markTransactionsChanged();
                    const deletedCount = deletedRows ? deletedRows.length : 0;
                    Toast.show(keptCount > 0
                        ? `Reverted ${fileName}: deleted ${deletedCount}, kept ${keptCount} settled/ERP-recorded transaction(s).`
                        : `Successfully reverted ${fileName} (${deletedCount} transactions deleted)`, keptCount > 0 ? 'warning' : 'success');
                    this.loadHistory();
                    this.loadDashboard({ force: true });
                    this.loadTransactions();
                } catch (err) {
                    Toast.show('Error reverting batch: ' + err.message, 'error');
                    btn.innerHTML = '<i data-lucide="rotate-ccw"></i> Revert';
                    btn.disabled = false;
                    renderIcons(btn);
                }
            });
        }
    },

    async loadHistory() {
        const tbody = document.getElementById('history-body');
        if (!tbody) return;

        tbody.innerHTML = '<tr><td colspan="6" style="text-align: center;"><i data-lucide="loader" class="spin"></i> Loading...</td></tr>';
        renderIcons(tbody);

        try {
            const { data, error } = await supabase.from('import_batches').select('*').order('created_at', { ascending: false }).limit(50);
            if (error) throw error;

            if (!data || data.length === 0) {
                tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; color: var(--text-muted);">No import history found.</td></tr>';
                this.markTabLoaded('history');
                return;
            }

            tbody.innerHTML = data.map(b => {
                const date = formatDateTime(b.created_at);
                const type = b.details && b.details.type ? b.details.type : 'transactions';
                const canRevert = this.hasRole('admin') && type === 'transactions' && b.status !== 'reverted' && b.status !== 'failed' && b.status !== 'processing';

                let statusColor = 'var(--text-muted)';
                if (b.status === 'success') statusColor = 'var(--success)';
                else if (b.status === 'failed') statusColor = 'var(--danger)';
                else if (b.status === 'reverted' || b.status === 'partially reverted') statusColor = 'var(--warning)';
                else if (b.status === 'partial') statusColor = '#eab308'; // yellow-500

                return `
                    <tr>
                        <td>${escapeHTML(b.file_name)} <span style="font-size: 0.75rem; color: var(--text-muted);">(${escapeHTML(type)})</span></td>
                        <td>${escapeHTML(date)}</td>
                        <td>${escapeHTML(b.user_email || 'System')}</td>
                        <td>${Number(b.records_processed) || 0}</td>
                        <td style="color: ${statusColor};">
                            <div style="text-transform: capitalize; font-weight: 500;">${escapeHTML(b.status)}</div>
                            ${b.status === 'failed' && b.details && b.details.error_message ? `<div style="font-size: 0.75rem; margin-top: 0.25rem; word-break: break-word; max-width: 250px;">${escapeHTML(b.details.error_message)}</div>` : ''}
                        </td>
                        <td>
                            ${canRevert ? `<button class="btn btn-outline btn-revert-batch" data-batch-id="${escapeHTML(b.id)}" data-file-name="${escapeHTML(b.file_name)}" data-type="${escapeHTML(type)}" style="padding: 0.2rem 0.5rem; font-size: 0.8rem;"><i data-lucide="rotate-ccw" style="width: 14px; height: 14px;"></i> Revert</button>` : ''}
                        </td>
                    </tr>
                `;
            }).join('');

            this.markTabLoaded('history');
            renderIcons(tbody);
        } catch (err) {
            tbody.innerHTML = `<tr><td colspan="6" style="color: var(--danger); text-align: center;">Error loading history: ${escapeHTML(err.message)}</td></tr>`;
        }
    },

    async detectDuplicates() {
        const btn = document.getElementById('btn-detect-duplicates');
        const originalText = btn.innerHTML;
        btn.innerHTML = '<i data-lucide="loader" class="spin"></i> Detecting...';
        btn.disabled = true;
        renderIcons(btn);

        try {
            let allData = null;
            if (typeof supabase.rpc === 'function') {
                const { data: dupRows, error: dupErr } = await supabase.rpc('detect_fawry_duplicates');
                if (!dupErr && Array.isArray(dupRows) && dupRows.every(r => r && r.reference_number)) {
                    allData = dupRows;
                }
            }
            if (!allData) {
                allData = await fetchAll(
                    'transactions',
                    'id, reference_number, item_price, item_name, check_column, erp_batch_number, is_settled',
                    null,
                    'id'
                );
            }

            const grouped = {};
            for (const tx of allData) {
                if (!tx.reference_number) continue;
                // Same reference + price + ORIGINAL item (check_column), ignoring stray spaces.
                // (item_name is not used: two different items can share an adjusted name legitimately.)
                const check = tx.check_column != null ? String(tx.check_column).replace(/\s+/g, ' ').trim() : `${tx.reference_number}-${String(tx.item_name || '').trim()}`;
                const key = `${tx.reference_number}|${Number(tx.item_price || 0).toFixed(2)}|${check}`;
                if (!grouped[key]) grouped[key] = [];
                grouped[key].push(tx);
            }

            const duplicates = [];
            const toDeleteIds = [];

            for (const txs of Object.values(grouped)) {
                if (txs.length > 1) {
                    // Score rows: prefer settled and erp exported
                    txs.sort((a, b) => {
                        const aScore = (a.is_settled ? 100 : 0) + (a.erp_batch_number ? 50 : 0);
                        const bScore = (b.is_settled ? 100 : 0) + (b.erp_batch_number ? 50 : 0);
                        return (bScore - aScore) || (a.id < b.id ? -1 : 1); // tie → keep the oldest row
                    });

                    for (let i = 1; i < txs.length; i++) {
                        // Never delete a copy that is settled or recorded in ERP
                        if (!txs[i].is_settled && !txs[i].erp_batch_number) toDeleteIds.push(txs[i].id);
                    }
                    duplicates.push({
                        ref: txs[0].reference_number,
                        name: txs[0].item_name,
                        price: txs[0].item_price,
                        trimmedCheck: txs[0].check_column,
                        untrimmedCheck: txs[1].check_column
                    });
                }
            }

            window.duplicateCleanupMode = 'fawry';
            window.duplicateIdsToDelete = toDeleteIds;

            document.getElementById('duplicates-summary').innerText = `Found ${duplicates.length} duplicated transaction(s) (${toDeleteIds.length} extra row(s) will be removed). Settled / ERP-recorded copies are always kept.`;
            const tbody = document.getElementById('duplicates-body');
            tbody.innerHTML = duplicates.map(d => `
                <tr>
                    <td>${escapeHTML(d.ref)}</td>
                    <td>${escapeHTML(d.name)}</td>
                    <td>${escapeHTML(d.price)}</td>
                    <td><pre style="margin:0; font-size:0.8rem;">'${escapeHTML(d.trimmedCheck)}'</pre></td>
                    <td><pre style="margin:0; font-size:0.8rem;">'${escapeHTML(d.untrimmedCheck)}'</pre></td>
                </tr>
            `).join('');

            document.getElementById('btn-cleanup-duplicates').style.display = toDeleteIds.length > 0 ? 'inline-flex' : 'none';
            document.getElementById('modal-detect-duplicates').classList.remove('hidden');

        } catch (err) {
            Toast.show('Error: ' + err.message, 'error');
        } finally {
            btn.innerHTML = originalText;
            btn.disabled = false;
            renderIcons(btn);
        }
    }
};

export function applyTxBulkHistoryUiMixin(AppClass) {
    Object.assign(AppClass.prototype, txBulkHistoryUiMethods);
}
