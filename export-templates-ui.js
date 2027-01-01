/**
 * UI mixin for 1-click export buttons paired with a gear button that opens the
 * Custom Export Templates modal (per-user & Admin-shared templates saved in Turso).
 */
import { supabase } from './supabase.js';
import { escapeHTML } from './rules.js';
import { renderIcons, Toast } from './app-utils.js';
import {
    EXPORT_SCOPES,
    getBuiltInTemplates,
    getExportScopeConfig,
    sanitizeTemplateColumns
} from './export-templates.js';
import { createSortableColumnList } from './motion-engine.js';

class ExportTemplatesUiMixin {
    async loadExportTemplates() {
        if (!this.currentUser) return;
        try {
            const { data, error } = await supabase.rpc('list_export_templates', {});
            if (error) return;
            this.exportTemplates = Array.isArray(data?.templates) ? data.templates : [];
            this.exportTemplateDefaults = (data?.defaults && typeof data.defaults === 'object') ? data.defaults : {};
            this._exportTemplatesLoaded = true;
            this.updateExportButtonHints();
        } catch (_err) {
            // Built-in templates continue to work even if offline or unmigrated
        }
    }

    getAllExportTemplatesForScope(scope) {
        const builtIn = getBuiltInTemplates(scope);
        const saved = (this.exportTemplates || []).filter(t => t.scope === scope);
        const shared = saved.filter(t => t.is_shared);
        const personal = saved.filter(t => !t.is_shared);
        return {
            builtIn,
            personal,
            shared,
            all: [...builtIn, ...shared, ...personal]
        };
    }

    getActiveExportTemplate(scope) {
        const { builtIn, all } = this.getAllExportTemplatesForScope(scope);
        const defaultId = this.exportTemplateDefaults?.[scope];
        if (defaultId) {
            const found = all.find(t => t.id === defaultId);
            if (found) return found;
        }
        return builtIn[0] || null;
    }

    initExportTemplateGears() {
        if (typeof document === 'undefined') return;
        for (const [scope, cfg] of Object.entries(EXPORT_SCOPES)) {
            const btn = document.getElementById(cfg.btnId);
            if (!btn || !btn.parentNode) continue;
            if (btn.parentElement?.classList.contains('export-split-group')) continue;

            const wrap = document.createElement('div');
            wrap.className = 'export-split-group';
            btn.parentNode.insertBefore(wrap, btn);
            wrap.appendChild(btn);

            const gear = document.createElement('button');
            gear.type = 'button';
            gear.className = btn.classList.contains('btn-primary')
                ? 'btn btn-primary btn-export-gear'
                : 'btn btn-outline btn-export-gear';
            gear.setAttribute('data-export-gear', scope);
            gear.setAttribute('aria-label', `Customize ${cfg.label} export`);
            gear.title = `Customize ${cfg.label} export columns, format & templates`;
            gear.innerHTML = '<i data-lucide="settings-2"></i>';
            gear.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.openExportTemplateModal(scope);
            });
            wrap.appendChild(gear);
            renderIcons(gear);
        }
        this.updateExportButtonHints();
    }

    updateExportButtonHints() {
        if (typeof document === 'undefined') return;
        for (const [scope, cfg] of Object.entries(EXPORT_SCOPES)) {
            const btn = document.getElementById(cfg.btnId);
            if (!btn) continue;
            const tpl = this.getActiveExportTemplate(scope);
            if (!tpl) continue;
            const fmt = String(tpl.format || 'xlsx').toUpperCase();
            const cols = sanitizeTemplateColumns(scope, tpl.columns).length;
            btn.title = `1-click export: ${tpl.name} (${cols} cols · ${fmt}). Click gear to customize.`;
        }
    }

    runScopedExport(scope, templateOverride = null) {
        switch (scope) {
            case 'transactions': return this.exportTransactions?.(templateOverride);
            case 'foreign_transactions': return this.exportForeignTransactionsExcel?.(templateOverride);
            case 'students': return this.exportStudentsList?.(templateOverride);
            case 'automatch': return this.exportAutoMatchResults?.(templateOverride);
            case 'mappings': return this.exportMappingsList?.(templateOverride);
            case 'fixes': return this.exportFixesList?.(templateOverride);
            case 'payment_links': return this.exportPaymentLinksList?.(templateOverride);
            default: return null;
        }
    }

    openExportTemplateModal(scope) {
        const cfg = getExportScopeConfig(scope);
        if (!cfg) return;

        // Remove any prior instance cleanly
        document.getElementById('modal-export-templates')?.remove();

        const isAdmin = this.hasRole?.('admin');
        const colMap = new Map(cfg.columns.map(c => [c.key, c]));

        let groups = this.getAllExportTemplatesForScope(scope);
        let activeDefaultId = this.exportTemplateDefaults?.[scope] || groups.builtIn[0]?.id || '';
        let selectedTpl = groups.all.find(t => t.id === activeDefaultId) || groups.builtIn[0];

        // Working draft state
        let draftFormat = selectedTpl?.format === 'csv' ? 'csv' : 'xlsx';
        let draftOrder = (() => {
            const selected = sanitizeTemplateColumns(scope, selectedTpl?.columns);
            const selectedSet = new Set(selected);
            const remaining = cfg.columns.map(c => c.key).filter(k => !selectedSet.has(k));
            return [...selected, ...remaining];
        })();
        let draftSelected = new Set(sanitizeTemplateColumns(scope, selectedTpl?.columns));

        const overlay = this.createExportTemplateOverlay(cfg, isAdmin);
        document.body.appendChild(overlay);
        renderIcons(overlay);

        const selectEl = overlay.querySelector('#et-template-select');
        const colListEl = overlay.querySelector('#et-columns-list');
        const colCountEl = overlay.querySelector('#et-col-count');
        const footerHintEl = overlay.querySelector('#et-footer-hint');
        const nameInput = overlay.querySelector('#et-name-input');
        const shareCheck = overlay.querySelector('#et-share-check');
        const defaultCheck = overlay.querySelector('#et-default-check');
        const btnSetDefault = overlay.querySelector('#et-btn-set-default');
        const btnDelete = overlay.querySelector('#et-btn-delete');
        const btnUpdate = overlay.querySelector('#et-btn-save-update');
        const btnSaveNew = overlay.querySelector('#et-btn-save-new');
        const btnExportNow = overlay.querySelector('#et-btn-export-now');
        if (btnDelete) window.attachHoldToConfirm?.(btnDelete, 850);
        window.syncSegmentedPills?.(overlay);

        let sortableCtrl = null;
        const closeModal = () => {
            document.removeEventListener('keydown', onKeyDown);
            sortableCtrl?.destroy?.();
            sortableCtrl = null;
            overlay.remove();
        };
        const onKeyDown = (e) => {
            if (e.key === 'Escape') {
                e.stopPropagation();
                closeModal();
            }
        };
        document.addEventListener('keydown', onKeyDown);
        overlay.addEventListener('click', (e) => { if (e.target === overlay) closeModal(); });
        overlay.querySelector('#et-btn-close')?.addEventListener('click', closeModal);
        overlay.querySelector('#et-btn-cancel')?.addEventListener('click', closeModal);

        const renderSelect = () => {
            groups = this.getAllExportTemplatesForScope(scope);
            activeDefaultId = this.exportTemplateDefaults?.[scope] || groups.builtIn[0]?.id || '';
            const mkOpt = (t) => {
                const star = t.id === activeDefaultId ? '★ ' : '';
                const tag = t.format === 'csv' ? ' [CSV]' : '';
                const sel = selectedTpl && t.id === selectedTpl.id ? ' selected' : '';
                return `<option value="${escapeHTML(t.id)}"${sel}>${escapeHTML(star + t.name + tag)}</option>`;
            };
            const parts = [];
            if (groups.builtIn.length) {
                parts.push(`<optgroup label="Built-in Presets">${groups.builtIn.map(mkOpt).join('')}</optgroup>`);
            }
            if (groups.shared.length) {
                parts.push(`<optgroup label="Team Shared Templates">${groups.shared.map(mkOpt).join('')}</optgroup>`);
            }
            if (groups.personal.length) {
                parts.push(`<optgroup label="My Saved Templates">${groups.personal.map(mkOpt).join('')}</optgroup>`);
            }
            selectEl.innerHTML = parts.join('');
            const canEdit = Boolean(selectedTpl && selectedTpl.can_edit && !selectedTpl.is_builtin);
            btnDelete.disabled = !canEdit;
            btnUpdate.disabled = !canEdit;
            btnUpdate.style.display = canEdit ? '' : 'none';
            const isAlreadyDefault = selectedTpl && selectedTpl.id === activeDefaultId;
            btnSetDefault.disabled = isAlreadyDefault;
            btnSetDefault.classList.toggle('et-is-default', Boolean(isAlreadyDefault));
            btnSetDefault.innerHTML = isAlreadyDefault
                ? '<i data-lucide="star"></i> Default'
                : '<i data-lucide="star"></i> Set Default';
            renderIcons(btnSetDefault);
        };

        const updateCountAndHint = () => {
            const count = draftSelected.size;
            colCountEl.textContent = `${count} / ${cfg.columns.length}`;
            const fmtText = draftFormat === 'csv' ? 'CSV (.csv)' : 'Excel (.xlsx)';
            if (footerHintEl) {
                footerHintEl.textContent = `${count} ${count === 1 ? 'column' : 'columns'} · ${fmtText}`;
            }
            let pos = 1;
            colListEl.querySelectorAll('.et-col-row').forEach(row => {
                const key = row.getAttribute('data-col-key');
                const orderEl = row.querySelector('.et-col-order');
                if (!orderEl) return;
                if (draftSelected.has(key)) {
                    orderEl.textContent = String(pos++);
                } else {
                    orderEl.textContent = '—';
                }
            });
        };

        const renderFormatPills = () => {
            overlay.querySelectorAll('[data-et-format]').forEach(btn => {
                const active = btn.getAttribute('data-et-format') === draftFormat;
                btn.classList.toggle('active', active);
                btn.setAttribute('aria-pressed', active ? 'true' : 'false');
            });
            const exportLabel = draftFormat === 'csv' ? 'Export CSV Now' : 'Export Excel Now';
            btnExportNow.innerHTML = `<i data-lucide="download"></i> ${exportLabel}`;
            renderIcons(btnExportNow);
            window.syncSegmentedPills?.(overlay);
            updateCountAndHint();
        };

        const gripSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="5" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="9" cy="19" r="1"/><circle cx="15" cy="5" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="15" cy="19" r="1"/></svg>';
        const chevronUpSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m18 15-6-6-6 6"/></svg>';
        const chevronDownSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';

        sortableCtrl = createSortableColumnList(colListEl, {
            itemSelector: '.et-col-row',
            handleSelector: '.et-drag-handle',
            onReorder: (fromIdx, toIdx) => {
                if (fromIdx < 0 || toIdx < 0 || fromIdx >= draftOrder.length || toIdx >= draftOrder.length || fromIdx === toIdx) return;
                const [moved] = draftOrder.splice(fromIdx, 1);
                draftOrder.splice(toIdx, 0, moved);
                renderColumns();
            }
        });

        const renderColumns = () => {
            let pos = 1;
            colListEl.innerHTML = draftOrder.map((key, idx) => {
                const def = colMap.get(key);
                if (!def) return '';
                const isChecked = draftSelected.has(key);
                const checked = isChecked ? 'checked' : '';
                const orderLabel = isChecked ? String(pos++) : '—';
                const extraTag = def.optional ? '<span class="et-extra-badge">Extra</span>' : '';
                return `
                    <div class="et-col-row ${isChecked ? 'is-checked' : ''}" data-col-key="${escapeHTML(key)}">
                        <button type="button" class="et-drag-handle" aria-label="Drag to reorder ${escapeHTML(def.label)}" title="Drag to reorder">${gripSvg}</button>
                        <label class="et-col-label">
                            <span class="et-col-order">${orderLabel}</span>
                            <input type="checkbox" class="et-col-check" value="${escapeHTML(key)}" ${checked}>
                            <span class="et-col-name">${escapeHTML(def.label)}</span>
                            ${extraTag}
                        </label>
                        <div class="et-col-move">
                            <button type="button" class="et-move-btn" data-move="up" data-idx="${idx}" ${idx === 0 ? 'disabled' : ''} title="Move up" aria-label="Move ${escapeHTML(def.label)} up">${chevronUpSvg}</button>
                            <button type="button" class="et-move-btn" data-move="down" data-idx="${idx}" ${idx === draftOrder.length - 1 ? 'disabled' : ''} title="Move down" aria-label="Move ${escapeHTML(def.label)} down">${chevronDownSvg}</button>
                        </div>
                    </div>
                `;
            }).join('');

            updateCountAndHint();

            colListEl.querySelectorAll('.et-col-check').forEach(cb => {
                cb.addEventListener('change', (e) => {
                    const key = cb.value;
                    if (e.target.checked) draftSelected.add(key);
                    else draftSelected.delete(key);
                    cb.closest('.et-col-row')?.classList.toggle('is-checked', e.target.checked);
                    updateCountAndHint();
                });
            });

            colListEl.querySelectorAll('[data-move]').forEach(mvBtn => {
                mvBtn.addEventListener('click', () => {
                    const idx = Number(mvBtn.getAttribute('data-idx'));
                    const dir = mvBtn.getAttribute('data-move');
                    const swap = dir === 'up' ? idx - 1 : idx + 1;
                    if (swap < 0 || swap >= draftOrder.length) return;
                    const tmp = draftOrder[idx];
                    draftOrder[idx] = draftOrder[swap];
                    draftOrder[swap] = tmp;
                    renderColumns();
                });
            });

            sortableCtrl?.sync?.();
        };

        const loadTemplateIntoDraft = (tpl) => {
            selectedTpl = tpl;
            draftFormat = tpl?.format === 'csv' ? 'csv' : 'xlsx';
            const cleanCols = sanitizeTemplateColumns(scope, tpl?.columns);
            const cleanSet = new Set(cleanCols);
            const rest = cfg.columns.map(c => c.key).filter(k => !cleanSet.has(k));
            draftOrder = [...cleanCols, ...rest];
            draftSelected = cleanSet;
            nameInput.value = tpl && !tpl.is_builtin ? tpl.name : '';
            if (shareCheck) shareCheck.checked = Boolean(tpl && !tpl.is_builtin && tpl.is_shared);
            renderSelect();
            renderFormatPills();
            renderColumns();
        };

        const getDraftColumns = () => draftOrder.filter(k => draftSelected.has(k));

        selectEl.addEventListener('change', () => {
            const found = groups.all.find(t => t.id === selectEl.value);
            if (found) loadTemplateIntoDraft(found);
        });

        overlay.querySelectorAll('[data-et-format]').forEach(btn => {
            btn.addEventListener('click', () => {
                draftFormat = btn.getAttribute('data-et-format') === 'csv' ? 'csv' : 'xlsx';
                renderFormatPills();
            });
        });

        overlay.querySelector('#et-btn-cols-all')?.addEventListener('click', () => {
            const std = cfg.builtIns[0].columns;
            draftSelected = new Set(std);
            const stdSet = new Set(std);
            draftOrder = [...std, ...cfg.columns.map(c => c.key).filter(k => !stdSet.has(k))];
            renderColumns();
        });
        overlay.querySelector('#et-btn-cols-compact')?.addEventListener('click', () => {
            const compact = cfg.compactColumns || cfg.builtIns[0].columns;
            draftSelected = new Set(compact);
            const compactSet = new Set(compact);
            draftOrder = [...compact, ...cfg.columns.map(c => c.key).filter(k => !compactSet.has(k))];
            renderColumns();
        });
        overlay.querySelector('#et-btn-cols-none')?.addEventListener('click', () => {
            draftSelected = new Set();
            renderColumns();
        });

        btnSetDefault.addEventListener('click', async () => {
            if (!selectedTpl) return;
            btnSetDefault.disabled = true;
            try {
                const { error } = await supabase.rpc('set_default_export_template', {
                    p_scope: scope,
                    p_template_id: selectedTpl.id
                });
                if (error) throw error;
                this.exportTemplateDefaults[scope] = selectedTpl.id;
                this.updateExportButtonHints();
                renderSelect();
                btnSetDefault.classList.remove('et-star-pop');
                void btnSetDefault.offsetWidth;
                btnSetDefault.classList.add('et-star-pop');
                setTimeout(() => btnSetDefault.classList.remove('et-star-pop'), 420);
                Toast.show(`"${selectedTpl.name}" is now your 1-click default.`, 'success');
            } catch (err) {
                Toast.show('Could not set default template: ' + err.message, 'error');
                renderSelect();
            }
        });

        btnDelete.addEventListener('click', async () => {
            if (!selectedTpl || selectedTpl.is_builtin || !selectedTpl.can_edit) return;
            const target = selectedTpl;
            btnDelete.disabled = true;
            try {
                const { error } = await supabase.rpc('delete_export_template', { p_id: target.id });
                if (error) throw error;
                this.exportTemplates = (this.exportTemplates || []).filter(t => t.id !== target.id);
                if (this.exportTemplateDefaults?.[scope] === target.id) {
                    delete this.exportTemplateDefaults[scope];
                }
                this.updateExportButtonHints();
                Toast.show(`Deleted template "${target.name}".`, 'success');
                groups = this.getAllExportTemplatesForScope(scope);
                loadTemplateIntoDraft(groups.builtIn[0]);
            } catch (err) {
                Toast.show('Could not delete template: ' + err.message, 'error');
                renderSelect();
            }
        });

        const doSave = async (isUpdate) => {
            const cols = getDraftColumns();
            if (cols.length === 0) {
                Toast.show('Select at least one column.', 'warning');
                return;
            }
            const name = String(nameInput.value || '').trim();
            if (!name) {
                Toast.show('Enter a name for your template.', 'warning');
                nameInput.focus();
                return;
            }
            const setAsDefault = Boolean(defaultCheck?.checked);
            const isShared = Boolean(isAdmin && shareCheck?.checked);
            const targetBtn = isUpdate ? btnUpdate : btnSaveNew;
            targetBtn.disabled = true;
            try {
                const { data, error } = await supabase.rpc('save_export_template', {
                    p_id: isUpdate && selectedTpl?.can_edit && !selectedTpl.is_builtin ? selectedTpl.id : undefined,
                    p_scope: scope,
                    p_name: name,
                    p_format: draftFormat,
                    p_columns: cols,
                    p_is_shared: isShared,
                    p_set_as_default: setAsDefault
                });
                if (error) throw error;
                const saved = data?.template;
                if (saved) {
                    const idx = (this.exportTemplates || []).findIndex(t => t.id === saved.id);
                    if (idx >= 0) this.exportTemplates[idx] = saved;
                    else this.exportTemplates.push(saved);
                    if (setAsDefault) {
                        this.exportTemplateDefaults[scope] = saved.id;
                    }
                    this.updateExportButtonHints();
                    loadTemplateIntoDraft(saved);
                    Toast.show(`Saved template "${saved.name}"${setAsDefault ? ' and set as default' : ''}.`, 'success');
                }
            } catch (err) {
                Toast.show('Could not save template: ' + err.message, 'error');
            } finally {
                targetBtn.disabled = false;
                renderSelect();
            }
        };

        btnUpdate.addEventListener('click', () => doSave(true));
        btnSaveNew.addEventListener('click', () => doSave(false));

        btnExportNow.addEventListener('click', () => {
            const cols = getDraftColumns();
            if (cols.length === 0) {
                Toast.show('Select at least one column to export.', 'warning');
                return;
            }
            const draftTpl = {
                id: selectedTpl?.id || 'draft',
                name: selectedTpl?.name || 'Custom Export',
                format: draftFormat,
                columns: cols
            };
            closeModal();
            this.runScopedExport(scope, draftTpl);
        });

        loadTemplateIntoDraft(selectedTpl);
    }

    createExportTemplateOverlay(cfg, isAdmin) {
        const overlay = document.createElement('div');
        overlay.id = 'modal-export-templates';
        overlay.className = 'modal export-templates-modal';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('aria-labelledby', 'et-modal-title');
        overlay.innerHTML = `
            <div class="modal-content export-templates-content">
                <div class="modal-header">
                    <div class="et-header-title">
                        <div class="et-header-icon">
                            <i data-lucide="sliders-horizontal"></i>
                        </div>
                        <div>
                            <h2 id="et-modal-title">Export Templates — ${escapeHTML(cfg.label)}</h2>
                            <p class="et-subtitle">Drag handles or use arrows to order columns. Your default runs on 1-click Export.</p>
                        </div>
                    </div>
                    <button type="button" class="btn-close" id="et-btn-close" aria-label="Close"><i data-lucide="x"></i></button>
                </div>

                <div class="modal-body et-body">
                    <div class="et-section">
                        <label class="et-section-label" for="et-template-select">Saved Template</label>
                        <div class="et-toolbar-row">
                            <select id="et-template-select" class="input-select"></select>
                            <button type="button" class="btn btn-outline" id="et-btn-set-default" title="Make this template your 1-click default">
                                <i data-lucide="star"></i> Set Default
                            </button>
                            <button type="button" class="btn btn-outline et-btn-danger" id="et-btn-delete" data-hold-confirm="850" title="Press and hold to delete selected template">
                                <i data-lucide="trash-2"></i> Delete
                            </button>
                        </div>
                    </div>

                    <div class="et-section et-format-section">
                        <span class="et-section-label">File Format</span>
                        <div class="segmented-tabs et-format-tabs" role="radiogroup" aria-label="Export file format">
                            <button type="button" class="btn" data-et-format="xlsx">
                                <i data-lucide="file-spreadsheet"></i> Excel (.xlsx)
                            </button>
                            <button type="button" class="btn" data-et-format="csv">
                                <i data-lucide="file-text"></i> CSV (.csv · lighter)
                            </button>
                        </div>
                    </div>

                    <div class="et-section">
                        <div class="et-columns-header">
                            <div class="et-columns-title">
                                <span class="et-section-label">Columns &amp; Order</span>
                                <span id="et-col-count" class="et-col-count-pill"></span>
                            </div>
                            <div class="et-col-quick-btns">
                                <button type="button" class="btn btn-outline btn-sm" id="et-btn-cols-all">Standard All</button>
                                <button type="button" class="btn btn-outline btn-sm" id="et-btn-cols-compact">Compact</button>
                                <button type="button" class="btn btn-outline btn-sm" id="et-btn-cols-none">Clear</button>
                            </div>
                        </div>
                        <div class="et-columns-list" id="et-columns-list"></div>
                    </div>

                    <div class="et-save-box">
                        <span class="et-section-label">Save Template</span>
                        <div class="et-save-input-row">
                            <input type="text" id="et-name-input" class="input-text" maxlength="80" placeholder="Template name (e.g. My Daily Sheet)">
                            <button type="button" class="btn btn-outline" id="et-btn-save-update">
                                <i data-lucide="save"></i> Update
                            </button>
                            <button type="button" class="btn btn-secondary" id="et-btn-save-new">
                                <i data-lucide="plus"></i> Save New
                            </button>
                        </div>
                        <div class="et-save-options">
                            ${isAdmin ? `<label class="checkbox-label et-inline-check"><input type="checkbox" id="et-share-check" class="ui-switch"> Share with all staff</label>` : ''}
                            <label class="checkbox-label et-inline-check"><input type="checkbox" id="et-default-check" class="ui-switch" checked> Set as 1-click default</label>
                        </div>
                    </div>
                </div>

                <div class="modal-footer et-footer">
                    <span class="et-footer-hint" id="et-footer-hint"></span>
                    <div class="et-footer-actions">
                        <button type="button" class="btn btn-outline" id="et-btn-cancel">Cancel</button>
                        <button type="button" class="btn btn-primary" id="et-btn-export-now">
                            <i data-lucide="download"></i> Export Excel Now
                        </button>
                    </div>
                </div>
            </div>
        `;
        return overlay;
    }
}

export function applyExportTemplatesUiMixin(AppClass) {
    for (const name of Object.getOwnPropertyNames(ExportTemplatesUiMixin.prototype)) {
        if (name !== 'constructor') {
            AppClass.prototype[name] = ExportTemplatesUiMixin.prototype[name];
        }
    }
}
