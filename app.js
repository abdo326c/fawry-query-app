import { supabase } from './supabase.js';
import { FawryProcessor } from './csv-processor.js';
import {
    validateID,
    getEffectiveIdStatus,
    isNonInvalidTransaction,
    isLockedTransaction,
    fetchAll,
    fetchByIn,
    recomputeTransactions,
    updateRuleFields,
    normalizeItemName,
    originalItemName,
    escapeHTML,
    toDateOnly,
    toPeriodMonth,
    isDateInClosedPeriods,
    analyzeBulkIdAssignment,
    isSameDaySettlementBank,
    getStudentProgramLevel,
    formatStudentLevelTag,
    buildImportIssuesCsv
} from './rules.js';
import { downloadExportFile, getRequiredSelectCols, sanitizeTemplateColumns } from './export-templates.js';

import {
    runConcurrent,
    loadScriptOnce,
    ensureXlsx,
    ensureImportLibs,
    renderIcons,
    inlineIcon,
    SUPABASE_EXEMPT_OR_FILTER,
    formatIdStatusMeta,
    formatMoney,
    sanitizeForFilter,
    loadSavedFilterPresets,
    saveFilterPresetList,
    upsertFilterPreset,
    deleteFilterPreset,
    getPinnedPresetId,
    setPinnedPresetId,
    buildFollowUpMessage,
    attachMultiPasteHandler,
    formatDateTime,
    clearIndexedDbCache,
    setButtonProgress,
    clearButtonProgress,
    Toast
} from './app-utils.js';
import { applyDashboardMixin } from './dashboard.js';
import { applyNotificationsMixin } from './notifications-ui.js';
import { applyAutoMatcherMixin } from './auto-matcher.js';
import { applyErpExportMixin } from './erp-export.js';
import { applyAdminAuditMixin } from './admin-audit.js';
import './settlement.js';
import { applyForeignUiMixin } from './foreign-ui.js';
import { applyForeignImportMixin } from './foreign-import-ui.js';
import { installErrorReporting, reportError } from './error-reports.js';
import { applyPaymentLinksUiMixin } from './payment-links-ui.js';
import { applyStudentsUiMixin } from './students-ui.js';
import { applyMappingsFixesUiMixin } from './mappings-fixes-ui.js';
import { applyExportTemplatesUiMixin } from './export-templates-ui.js';

/**
 * Register a close guard / after-close hook with the shared modal mechanism in ui-chrome.js.
 * Guards live on a window-level object so registration works whichever script loads first.
 */
function registerModalGuard(id, guard) {
    if (typeof window === 'undefined') return;
    if (typeof window.registerModalGuard === 'function') {
        window.registerModalGuard(id, guard);
        return;
    }
    const guards = (window.__spdbModalGuards = window.__spdbModalGuards || {});
    guards[id] = Object.assign({}, guards[id] || {}, guard || {});
}

/** Close a modal through the shared mechanism (falls back to the same guard logic without ui-chrome). */
function closeModalById(id) {
    if (typeof window !== 'undefined' && typeof window.closeModal === 'function') return window.closeModal(id);
    const modal = document.getElementById(id);
    if (!modal || modal.classList.contains('hidden')) return true;
    const guard = (typeof window !== 'undefined' && window.__spdbModalGuards && window.__spdbModalGuards[id]) || {};
    if (typeof guard.canClose === 'function' && guard.canClose() === false) return false;
    modal.classList.add('hidden');
    if (typeof guard.onClose === 'function') guard.onClose();
    return true;
}

class App {
    constructor() {
        this.currentUser = null;
        this.userRole = 'viewer';
        this.currentPage = 1;
        this.pageSize = 50;
        
        this.headerFilters = {
            transactions: {},
            automatch: {}
        };
        this.uniqueLists = { mapping: [], item_name: [] };
        this.automatchDistinctMappings = [];
        this.automatchDistinctItems = [];
        this.invalidTx = [];
        this.currentProfileStudent = null;
        this._tabLoadedAt = {};
        this._dirtyTabs = new Set();
        this._txCountCache = null;
        this._authUsersSynced = false;
        this.closedPeriods = [];
        this.closedPeriodSet = new Set();
        this.selectedTransactionsMap = new Map();
        this.lastImportIssues = [];
        this.exportTemplates = [];
        this.exportTemplateDefaults = {};
        this._exportTemplatesLoaded = false;
        
        installErrorReporting({
            send: report => supabase.reportClientError?.(report),
            isSignedIn: () => Boolean(this.currentUser),
            getView: () => document.querySelector('.nav-link.active[data-tab]')?.dataset.tab || ''
        });
        supabase.setServerErrorListener?.(({ path, what, status }) =>
            reportError({ message: `The server failed on ${path} ${what}`.trim() }, { type: `Server-${status}` }));

        this.isImporting = false;
        this.initTheme();
        this.initDatePickers();

        this.initNavigation();
        this.initGlobalSearch();
        this.setupPrintButton();
        this.initImport();
        this.initModals();
        this.initBulkUploads();
        this.initFilters();
        this.initTransactionBulkAssign();
        this.initPageJumpHelpers();
        this.initPagination();
        this.initExport();
        this.initReapply();
        this.initPaymentLinks();
        this.initErpExport();
        this.initDashboard();
        this.initStudentMaster();
        this.initHistory();
        this.initDoublePaymentsDetector();
        this.initUsersAndRoles();
        this.initHygieneReportModal();
        this._authUsersSynced = false;
        this._ar360Cache = new Map();
        this.initForeignTransactions();
        this.initExportTemplateGears();
        renderIcons();
        this.initAuth();
    }

    invalidateTabs(...tabIds) {
        if (!this._dirtyTabs) this._dirtyTabs = new Set();
        if (tabIds.length === 0) {
            this._tabLoadedAt = {};
            this._txCountCache = null;
            return;
        }
        for (const id of tabIds) {
            this._dirtyTabs.add(id);
            if (id === 'transactions') this._txCountCache = null;
            if (id === 'erp-export') {
                this.erpBaseData = null;
                this.erpBaseKey = null;
            }
        }
    }

    markTabLoaded(tabId) {
        if (!this._tabLoadedAt) this._tabLoadedAt = {};
        if (!this._dirtyTabs) this._dirtyTabs = new Set();
        this._tabLoadedAt[tabId] = Date.now();
        this._dirtyTabs.delete(tabId);
    }

    shouldReloadTab(tabId, maxAgeMs = 120000) {
        if (!this._tabLoadedAt || this._dirtyTabs?.has(tabId)) return true;
        const loadedAt = this._tabLoadedAt[tabId];
        if (!loadedAt) return true;
        return (Date.now() - loadedAt) > maxAgeMs;
    }

    showAuthViewMode(mode = 'login') {
        const authForm = document.getElementById('auth-form');
        const forgotForm = document.getElementById('forgot-password-form');
        const resetForm = document.getElementById('reset-password-form');
        const headlineEl = document.getElementById('auth-card-headline');
        const errDiv = document.getElementById('auth-error');
        const okDiv = document.getElementById('auth-success');
        if (errDiv) errDiv.style.display = 'none';
        if (okDiv) okDiv.style.display = 'none';

        authForm?.classList.toggle('hidden', mode !== 'login');
        forgotForm?.classList.toggle('hidden', mode !== 'forgot');
        resetForm?.classList.toggle('hidden', mode !== 'reset');
        if (headlineEl) {
            headlineEl.textContent = mode === 'forgot'
                ? 'Forgot password'
                : mode === 'reset'
                    ? 'Set new password'
                    : 'Sign in';
        }
    }

    async initAuth() {
        // Check if user opened a one-time email password reset link (#reset=<token>)
        try {
            const rawHash = typeof window !== 'undefined' ? (window.location.hash || '') : '';
            if (rawHash.includes('reset=')) {
                const params = new URLSearchParams(rawHash.replace(/^#/, ''));
                const resetToken = params.get('reset')?.trim();
                params.delete('reset');
                const rem = params.toString();
                const rebuilt = rem ? `#${rem}` : '';
                if (window.history?.replaceState) {
                    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${rebuilt}`);
                }
                if (resetToken) {
                    this._pendingResetToken = resetToken;
                    document.getElementById('auth-overlay')?.classList.remove('hidden');
                    this.showAuthViewMode('reset');
                    return;
                }
            }
        } catch (_resetErr) { /* ignore URL parse issues */ }

        // Exchange incoming SSO handoff ticket from Finance A/R if present in URL hash
        let ssoSession = null;
        try {
            const rawHash = typeof window !== 'undefined' ? (window.location.hash || '') : '';
            if (rawHash.includes('sso=')) {
                const clean = rawHash.replace(/^#/, '');
                const qIdx = clean.indexOf('?');
                let ticket = null;
                let rebuiltHash = '';
                if (qIdx !== -1) {
                    const tab = clean.slice(0, qIdx);
                    const params = new URLSearchParams(clean.slice(qIdx + 1));
                    ticket = params.get('sso');
                    params.delete('sso');
                    const rem = params.toString();
                    rebuiltHash = `#${tab}${rem ? `?${rem}` : ''}`;
                } else {
                    const params = new URLSearchParams(clean);
                    ticket = params.get('sso');
                    params.delete('sso');
                    const rem = params.toString();
                    rebuiltHash = rem ? `#${rem}` : '';
                }
                if (window.history?.replaceState) {
                    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${rebuiltHash}`);
                }
                if (ticket) {
                    // A handoff link must not silently replace someone else's session (a link sent
                    // by another person would sign this browser in as them): ask first.
                    let proceed = true;
                    const current = (await supabase.auth.getSession())?.data?.session || null;
                    const currentEmail = String(current?.user?.email || '').trim().toLowerCase();
                    if (currentEmail) {
                        const peek = await supabase.auth.peekSsoTicket(ticket);
                        const ticketEmail = String(peek.data?.email || '').trim().toLowerCase();
                        if (!ticketEmail) {
                            proceed = false;
                            ssoSession = current;
                        } else if (ticketEmail !== currentEmail) {
                            proceed = await window.customConfirm(
                                `You are signed in as ${currentEmail}. This link signs you in as ${ticketEmail} instead. Switch accounts?`,
                                'Switch account',
                                `Stay as ${currentEmail}`
                            );
                            if (!proceed) ssoSession = current;
                        }
                    }
                    if (proceed) {
                        const exch = await supabase.auth.exchangeSsoTicket(ticket);
                        if (!exch.error && exch.data?.session) {
                            ssoSession = exch.data.session;
                        } else if (exch.error) {
                            Toast.show(exch.error.message || 'Single sign-on handoff expired. Please sign in.', 'warning');
                        }
                    }
                }
            }
        } catch (_ssoErr) { /* fall through to normal getSession */ }

        // Handle Session State
        const session = ssoSession || (await supabase.auth.getSession())?.data?.session;
        if (session) {
            this.setupUser(session.user);
        } else {
            // No session (expired, or the browser was closed without signing out): don't leave
            // the previous user's cached student data on this device.
            this.clearCachedPersonalData();
        }

        supabase.auth.onAuthStateChange((event, session) => {
            if (session) {
                if (!this.currentUser || this.currentUser.id !== session.user.id) {
                    this.setupUser(session.user);
                }
            } else if (event === 'SIGNED_OUT') {
                this.currentUser = null;
                this.userArRole = null;
                document.getElementById('auth-overlay').classList.remove('hidden');
                document.getElementById('user-profile-section').style.display = 'none';
                const switchBtn = document.getElementById('btn-switch-to-ar');
                if (switchBtn) switchBtn.style.display = 'none';
                this.stopNotifications?.();
                if (this.realtimeChannel) {
                    supabase.removeChannel(this.realtimeChannel);
                    this.realtimeChannel = null;
                }
                this.allTransactions = [];
                this.allMappings = [];
                this.allManualFixes = [];
                this.allStudents = [];
                this.allStudentsData = null;
                this.foreignTransactions = [];
                this.filteredForeignTransactions = [];
                this._normalizedForeignCache = null;
                this._tabLoadedAt = {};
                this._dirtyTabs = new Set();
                this._txCountCache = null;
                this._authUsersSynced = false;
                if (this._ar360Cache) this._ar360Cache.clear();
                this.clearCachedPersonalData();
            }
        });

        // Form Submission
        document.getElementById('auth-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            const email = document.getElementById('auth-email').value;
            const pass = document.getElementById('auth-password').value;
            const btn = document.getElementById('btn-login');
            const errDiv = document.getElementById('auth-error');
            const okDiv = document.getElementById('auth-success');
            if (okDiv) okDiv.style.display = 'none';

            btn.innerHTML = '<i data-lucide="loader" class="spin"></i> Signing in...';
            btn.disabled = true;
            errDiv.style.display = 'none';
            
            const { error } = await supabase.auth.signInWithPassword({ email, password: pass });
            if (error) {
                errDiv.innerText = error.message;
                errDiv.style.display = 'block';
                btn.innerHTML = '<i data-lucide="log-in"></i> Sign In';
                btn.disabled = false;
                renderIcons(btn);
            } else {
                Toast.show('Successfully signed in', 'success');
                btn.innerHTML = '<i data-lucide="log-in"></i> Sign In';
                btn.disabled = false;
            }
        });

        // Forgot / Reset Password flows
        document.getElementById('btn-show-forgot-password')?.addEventListener('click', () => {
            const loginEmail = String(document.getElementById('auth-email')?.value || '').trim();
            const forgotInput = document.getElementById('forgot-email');
            if (forgotInput && loginEmail) forgotInput.value = loginEmail;
            this.showAuthViewMode('forgot');
            forgotInput?.focus();
        });
        document.getElementById('btn-back-to-login-from-forgot')?.addEventListener('click', () => {
            this.showAuthViewMode('login');
        });
        document.getElementById('btn-back-to-login-from-reset')?.addEventListener('click', () => {
            this._pendingResetToken = null;
            this.showAuthViewMode('login');
        });

        document.getElementById('forgot-password-form')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            const email = String(document.getElementById('forgot-email')?.value || '').trim();
            const btn = document.getElementById('btn-send-reset-link');
            const errDiv = document.getElementById('auth-error');
            const okDiv = document.getElementById('auth-success');
            if (errDiv) errDiv.style.display = 'none';
            if (okDiv) okDiv.style.display = 'none';

            const origHtml = btn?.innerHTML || '';
            if (btn) {
                btn.disabled = true;
                btn.innerHTML = '<i data-lucide="loader" class="spin"></i> Sending...';
                renderIcons(btn);
            }
            const { data, error } = await supabase.auth.requestPasswordReset(email);
            if (btn) {
                btn.disabled = false;
                btn.innerHTML = origHtml;
                renderIcons(btn);
            }
            if (error) {
                if (errDiv) {
                    errDiv.innerText = error.message || 'Failed to send reset link.';
                    errDiv.style.display = 'block';
                }
            } else if (okDiv) {
                okDiv.innerText = data?.message || 'If an active account exists for that email, a password reset link has been sent.';
                okDiv.style.display = 'block';
            }
        });

        document.getElementById('reset-password-form')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            const newPassword = String(document.getElementById('reset-new-password')?.value || '');
            const confirmPassword = String(document.getElementById('reset-confirm-password')?.value || '');
            const btn = document.getElementById('btn-confirm-reset-password');
            const errDiv = document.getElementById('auth-error');
            const okDiv = document.getElementById('auth-success');
            if (errDiv) errDiv.style.display = 'none';
            if (okDiv) okDiv.style.display = 'none';

            if (newPassword.length < 8) {
                if (errDiv) {
                    errDiv.innerText = 'New password must be at least 8 characters.';
                    errDiv.style.display = 'block';
                }
                return;
            }
            if (newPassword !== confirmPassword) {
                if (errDiv) {
                    errDiv.innerText = 'Passwords do not match.';
                    errDiv.style.display = 'block';
                }
                return;
            }

            const origHtml = btn?.innerHTML || '';
            if (btn) {
                btn.disabled = true;
                btn.innerHTML = '<i data-lucide="loader" class="spin"></i> Resetting...';
                renderIcons(btn);
            }
            const { data, error } = await supabase.auth.confirmPasswordReset({
                token: this._pendingResetToken || '',
                newPassword
            });
            if (btn) {
                btn.disabled = false;
                btn.innerHTML = origHtml;
                renderIcons(btn);
            }
            if (error) {
                if (errDiv) {
                    errDiv.innerText = error.message || 'This password reset link is invalid or has expired.';
                    errDiv.style.display = 'block';
                }
            } else {
                this._pendingResetToken = null;
                const npEl = document.getElementById('reset-new-password');
                const cpEl = document.getElementById('reset-confirm-password');
                if (npEl) npEl.value = '';
                if (cpEl) cpEl.value = '';
                this.showAuthViewMode('login');
                if (okDiv) {
                    okDiv.innerText = data?.message || 'Your password has been reset. You can now sign in with your new password.';
                    okDiv.style.display = 'block';
                }
            }
        });

        // Logout
        document.getElementById('btn-logout').addEventListener('click', async () => {
            document.getElementById('change-password-popover')?.classList.add('hidden');
            this.exportTemplates = [];
            this.exportTemplateDefaults = {};
            this._exportTemplatesLoaded = false;
            this.updateExportButtonHints();
            await supabase.auth.signOut();
            Toast.show('Signed out', 'info');
        });

        // Seamless SSO Switch to Finance A/R
        document.getElementById('btn-switch-to-ar')?.addEventListener('click', () => {
            this.switchToArApp('/dashboard');
        });

        // Self-service Change Password popover
        const btnChangePw = document.getElementById('btn-change-password');
        const cpPopover = document.getElementById('change-password-popover');
        const cpForm = document.getElementById('change-password-form');
        const clearCpInputs = () => {
            ['cp-current-password', 'cp-new-password', 'cp-confirm-password'].forEach(id => {
                const el = document.getElementById(id);
                if (el) el.value = '';
            });
        };
        if (btnChangePw && cpPopover) {
            btnChangePw.addEventListener('click', () => {
                const willShow = cpPopover.classList.contains('hidden');
                clearCpInputs();
                cpPopover.classList.toggle('hidden', !willShow);
                if (willShow) document.getElementById('cp-current-password')?.focus();
            });
        }
        document.getElementById('btn-cancel-change-password')?.addEventListener('click', () => {
            clearCpInputs();
            cpPopover?.classList.add('hidden');
        });
        if (cpForm) {
            cpForm.addEventListener('submit', async (e) => {
                e.preventDefault();
                const currentPassword = String(document.getElementById('cp-current-password')?.value || '');
                const newPassword = String(document.getElementById('cp-new-password')?.value || '');
                const confirmPassword = String(document.getElementById('cp-confirm-password')?.value || '');

                if (newPassword.length < 8) {
                    Toast.show('New password must be at least 8 characters.', 'warning');
                    return;
                }
                if (newPassword !== confirmPassword) {
                    Toast.show('New password and confirmation do not match.', 'warning');
                    return;
                }

                const submitBtn = document.getElementById('btn-submit-change-password');
                if (submitBtn) submitBtn.disabled = true;
                try {
                    const { error } = await supabase.auth.changePassword({ currentPassword, newPassword });
                    if (error) throw error;
                    clearCpInputs();
                    cpPopover?.classList.add('hidden');
                    Toast.show('Your password has been updated.', 'success');
                } catch (err) {
                    Toast.show('Password update failed: ' + err.message, 'error');
                } finally {
                    if (submitBtn) submitBtn.disabled = false;
                }
            });
        }
    }

    getRoleLevel(role) {
        const levels = { viewer: 1, operator: 2, accountant: 3, admin: 4 };
        return levels[String(role || 'viewer').trim().toLowerCase()] || 0;
    }

    hasRole(minRole) {
        return this.getRoleLevel(this.userRole) >= this.getRoleLevel(minRole);
    }

    requireRole(minRole, actionDesc = 'perform this action') {
        if (this.hasRole(minRole)) return true;
        const roleLabel = String(minRole).charAt(0).toUpperCase() + String(minRole).slice(1);
        Toast.show(`Permission denied: ${roleLabel} role (or higher) is required to ${actionDesc}.`, 'warning');
        return false;
    }

    async fetchUserRole(user) {
        if (!user || !user.email) {
            this.userIsActive = false;
            this.userRole = 'viewer';
            return 'viewer';
        }
        const email = String(user.email).trim().toLowerCase();
        if (email === 'ammahmoud@nu.edu.eg') {
            this.userIsActive = true;
            this.userRole = 'admin';
            this.userArRole = 'admin';
            try {
                await supabase.from('user_roles').upsert({
                    email: 'ammahmoud@nu.edu.eg',
                    role: 'admin',
                    payments_role: 'admin',
                    ar_role: 'admin',
                    updated_by: user.email,
                    updated_at: new Date().toISOString()
                }, { onConflict: 'email' });
            } catch (_e) {
                // ignore if table not migrated yet
            }
            return 'admin';
        }
        this.userIsActive = true;
        this.userArRole = 'viewer';
        try {
            let { data, error } = await supabase
                .from('user_roles')
                .select('role, payments_role, ar_role, is_active')
                .ilike('email', email)
                .maybeSingle();

            // Backwards compatibility if per-app columns or is_active are not migrated yet
            if (error && /(is_active|payments_role|ar_role)/i.test(error.message || '')) {
                const fallback = await supabase
                    .from('user_roles')
                    .select('role, is_active')
                    .ilike('email', email)
                    .maybeSingle();
                data = fallback.data;
                error = fallback.error;
                if (error && /is_active/i.test(error.message || '')) {
                    const fallback2 = await supabase
                        .from('user_roles')
                        .select('role')
                        .ilike('email', email)
                        .maybeSingle();
                    data = fallback2.data;
                    error = fallback2.error;
                }
            }

            if (!error && data) {
                if (data.is_active === false) {
                    this.userIsActive = false;
                    this.userRole = 'deactivated';
                    this.userArRole = 'deactivated';
                    return 'deactivated';
                }
                const baseRole = String(data.role || 'viewer').trim().toLowerCase();
                const effPay = String(data.payments_role || baseRole || 'viewer').trim().toLowerCase();
                const effAr = String(data.ar_role || baseRole || 'viewer').trim().toLowerCase();
                this.userArRole = ['none', 'viewer', 'operator', 'accountant', 'admin'].includes(effAr) ? effAr : 'viewer';
                if (['none', 'viewer', 'operator', 'accountant', 'admin'].includes(effPay)) {
                    this.userRole = effPay;
                    return effPay;
                }
            } else if (!error && !data) {
                // User signed in but has no user_roles entry yet: add as viewer so Admin sees them
                try {
                    await supabase.from('user_roles').insert({
                        email,
                        role: 'viewer',
                        updated_by: 'User Sign-in',
                        updated_at: new Date().toISOString()
                    });
                } catch (_insErr) {
                    // ignore if concurrent or blocked
                }
            }
        } catch (err) {
            console.warn('Could not fetch user role, defaulting to viewer:', err.message);
        }
        this.userRole = 'viewer';
        return 'viewer';
    }

    applyRolePermissionsToUI() {
        const role = String(this.userRole || 'viewer').toLowerCase();
        const badgeEl = document.getElementById('user-role-badge');
        if (badgeEl) {
            const roleMeta = {
                admin: { label: 'Admin', bg: 'rgba(168, 85, 247, 0.15)', color: '#a855f7', border: 'rgba(168, 85, 247, 0.35)' },
                accountant: { label: 'Accountant', bg: 'rgba(16, 185, 129, 0.15)', color: '#10b981', border: 'rgba(16, 185, 129, 0.35)' },
                operator: { label: 'Operator', bg: 'rgba(56, 189, 248, 0.15)', color: '#38bdf8', border: 'rgba(56, 189, 248, 0.35)' },
                viewer: { label: 'Viewer', bg: 'rgba(148, 163, 184, 0.15)', color: 'var(--text-muted)', border: 'rgba(148, 163, 184, 0.3)' }
            };
            const meta = roleMeta[role] || roleMeta.viewer;
            badgeEl.textContent = meta.label;
            badgeEl.style.background = meta.bg;
            badgeEl.style.color = meta.color;
            badgeEl.style.borderColor = meta.border;
        }

        const isAdminUser = this.hasRole('admin');
        const navSystemSection = document.getElementById('nav-section-system');
        if (navSystemSection) {
            navSystemSection.style.display = isAdminUser ? '' : 'none';
        }
        const navUsers = document.getElementById('nav-link-users');
        if (navUsers) {
            navUsers.style.display = isAdminUser ? 'flex' : 'none';
        }

        const hasArAccess = Boolean(this.userArRole && this.userArRole !== 'none' && this.userArRole !== 'deactivated');
        const switchBtn = document.getElementById('btn-switch-to-ar');
        if (switchBtn) {
            switchBtn.style.display = (this.currentUser && hasArAccess) ? 'inline-flex' : 'none';
        }
        const openArBtn = document.getElementById('btn-open-ar-statement');
        if (openArBtn) {
            openArBtn.style.display = hasArAccess ? '' : 'none';
        }

        const setElVisible = (id, visible) => {
            const el = document.getElementById(id);
            if (!el) return;
            if (el.tagName === 'INPUT' && el.type === 'file') {
                el.style.display = 'none';
                const nextBtn = el.nextElementSibling;
                if (nextBtn && nextBtn.tagName === 'BUTTON') {
                    nextBtn.style.display = visible ? '' : 'none';
                }
            } else {
                el.style.display = visible ? '' : 'none';
            }
            const wrapper = el.closest('label.upload-btn-wrapper');
            if (wrapper) wrapper.style.display = visible ? '' : 'none';
        };

        const isOperator = this.hasRole('operator');
        const isAccountant = this.hasRole('accountant');
        const isAdmin = this.hasRole('admin');

        // Operator+ controls (Imports, Student Master Add/Edit/Upload, Payment Links Create/Edit/Import)
        [
            'btn-show-import',
            'btn-show-foreign-import',
            'btn-toggle-student-import',
            'btn-add-student',
            'btn-edit-profile-student',
            'btn-add-link',
            'btn-import-links',
            'btn-template-links'
        ].forEach(id => setElVisible(id, isOperator));

        // Accountant+ controls (Mappings, Manual Fixes, Auto-Matcher apply, Re-apply rules, Settlement mark, ERP record)
        [
            'btn-reapply-rules',
            'btn-apply-reapply-fixes',
            'btn-add-mapping',
            'btn-save-mapping',
            'file-upload-mappings',
            'btn-add-fix',
            'btn-save-fix',
            'btn-save-fix-next',
            'file-upload-fixes',
            'btn-select-high-confidence',
            'btn-apply-automatch-fixes',
            'btn-confirm-automatch',
            'btn-mark-settled',
            'btn-save-settlement-run',
            'btn-record-erp',
            'btn-foreign-automatch'
        ].forEach(id => setElVisible(id, isAccountant));

        // Admin-only controls (Duplicate cleanup, Deduplication, User Role management)
        [
            'btn-detect-duplicates',
            'btn-cleanup-duplicates',
            'btn-dedup-mappings',
            'btn-dedup-fixes',
            'btn-save-user-role'
        ].forEach(id => setElVisible(id, isAdmin));

        this.updateTxBulkSelectionUI?.();
    }

    async setupUser(user) {
        let resolvedRole = 'viewer';
        const preResolved = typeof user?.role === 'string' ? user.role.trim().toLowerCase() : '';
        const prePay = typeof user?.paymentsRole === 'string'
            ? user.paymentsRole.trim().toLowerCase()
            : (typeof user?.payments_role === 'string' ? user.payments_role.trim().toLowerCase() : preResolved);
        const preAr = typeof user?.arRole === 'string'
            ? user.arRole.trim().toLowerCase()
            : (typeof user?.ar_role === 'string' ? user.ar_role.trim().toLowerCase() : preResolved);
        if (supabase.isTurso && ['viewer', 'operator', 'accountant', 'admin', 'none'].includes(prePay)) {
            this.userIsActive = true;
            this.userRole = prePay;
            this.userArRole = ['none', 'viewer', 'operator', 'accountant', 'admin'].includes(preAr) ? preAr : prePay;
            resolvedRole = prePay;
        } else {
            resolvedRole = await this.fetchUserRole(user);
        }
        if (resolvedRole === 'deactivated' || resolvedRole === 'none' || this.userIsActive === false) {
            this.currentUser = null;
            this.userArRole = null;
            const deactivatedMsg = resolvedRole === 'none'
                ? 'Your account has access to Finance A/R only and does not have access to Student Payments Database.'
                : 'Your account has been deactivated. Contact the Finance System Admin.';
            const authErr = document.getElementById('auth-error');
            if (authErr) {
                authErr.textContent = deactivatedMsg;
                authErr.style.display = 'block';
            }
            document.getElementById('auth-overlay')?.classList.remove('hidden');
            Toast.show(deactivatedMsg, 'error');
            try { await supabase.auth.signOut(); } catch (_e) { /* ignore */ }
            return;
        }

        this.currentUser = user;
        document.getElementById('auth-overlay').classList.add('hidden');
        document.getElementById('user-profile-section').style.display = 'flex';
        const switchBtn = document.getElementById('btn-switch-to-ar');
        const hasArAccess = String(this.userArRole || user?.arRole || user?.ar_role || resolvedRole || 'viewer').trim().toLowerCase() !== 'none';
        if (switchBtn) switchBtn.style.display = hasArAccess ? 'inline-flex' : 'none';
        document.getElementById('user-email-display').innerText = user.email;
        this.applyRolePermissionsToUI();
        renderIcons(document.querySelector('.sidebar'));
        this.fetchUniqueFilters();
        this.loadClosedPeriods({ silent: true });
        if (!this.restoreActiveTabFromUrl()) {
            this.loadTransactions();
        }
        this.updateSidebarBadges();
        if (this.hasRole('admin')) {
            this.checkAndShowHygieneReportModal();
        }
        // ERP Export data is loaded when that tab is opened (see initNavigation)
        this.initRealtime();
        this.startNotifications();
        this.loadExportTemplates();
    }

    /** Removes cached student data (national IDs, phones) kept in this browser between visits. */
    clearCachedPersonalData() {
        try {
            localStorage.removeItem(this.foreignStorageKey || 'fawry_app_foreign_transactions_v1');
            clearIndexedDbCache('student_master_v1').catch(() => {});
        } catch (_e) { /* ignore storage errors */ }
    }

    hasArAccess() {
        const effRole = String(this.currentUser?.ar_role || this.userRole || 'viewer').trim().toLowerCase();
        return Boolean(this.currentUser) && effRole !== 'none' && effRole !== 'deactivated';
    }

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
    }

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
    }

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
                live.innerHTML = '';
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
    }

    // ---- Finance A/R posting status (is a Fawry payment posted in A/R?) ----

    getCachedArPosting(ref) {
        const hit = this._arPostCache?.get(String(ref || ''));
        if (!hit) return null;
        if (Date.now() - hit.ts > 60000) return null;
        return hit.info;
    }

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
    }

    /** Only settled Tuition payments are posted to A/R; anything else is "not applicable". */
    isArPostable(tx) {
        return String(tx?.mapping || '').trim().toLowerCase() === 'tuition';
    }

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
    }

    formatAr360BalanceLabel(entry) {
        const cur = String(entry?.currency || 'EGP').toUpperCase();
        const bal = Number(entry?.balance || 0);
        const abs = formatMoney(Math.abs(bal));
        if (bal > 0.01) return { tone: 'due', text: `${cur} ${abs} Due` };
        if (bal < -0.01) return { tone: 'credit', text: `${cur} ${abs} Credit` };
        return { tone: 'settled', text: `${cur} 0.00 Settled` };
    }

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
    }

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
                <button type="button" class="btn btn-outline btn-sm btn-open-ar-360" data-ar-path="${stmtPath}" style="padding: 0.14rem 0.5rem; font-size: 0.72rem;">
                    <i data-lucide="external-link" style="width: 12px; height: 12px;"></i> A/R
                </button>
            </div>
        `;
    }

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

    /**
     * Checks if any database transactions have a time component in payment_date
     * and strips it in-place to pure YYYY-MM-DD without shifting the calendar date.
     * Since payment_date is a DATE column in PostgreSQL, this is a no-op unless force=true.
     */
    async stripDatabaseTransactionTimes({ force = false } = {}) {
        if (!force) return 0;
        try {
            const rows = await fetchAll('transactions', 'id, payment_date', null, 'id');
            const byDate = new Map();
            for (const r of rows) {
                if (!r.payment_date) continue;
                const raw = String(r.payment_date).trim();
                const clean = toDateOnly(raw);
                if (clean && raw !== clean) {
                    if (!byDate.has(clean)) byDate.set(clean, []);
                    byDate.get(clean).push(r.id);
                }
            }
            if (byDate.size === 0) return 0;

            const tasks = [];
            for (const [cleanDate, ids] of byDate.entries()) {
                for (let i = 0; i < ids.length; i += 200) {
                    const chunk = ids.slice(i, i + 200);
                    tasks.push(async () => {
                        const { error } = await supabase.from('transactions').update({ payment_date: cleanDate }).in('id', chunk);
                        if (error) throw error;
                        return chunk.length;
                    });
                }
            }
            const counts = await runConcurrent(tasks, 4);
            const totalCleaned = counts.reduce((a, b) => a + b, 0);
            if (totalCleaned > 0) {
                this.loadTransactions();
            }
            return totalCleaned;
        } catch (err) {
            console.warn('Date normalization check skipped:', err.message);
            return 0;
        }
    }

    markLocalTxMutation() {
        this._lastLocalTxMutationAt = Date.now();
    }

    refreshActiveViewFromRealtime() {
        const views = document.querySelectorAll('.view.active');
        if (views.length > 0) {
            const activeId = views[0].id;
            if (activeId === 'view-transactions') {
                Toast.show('New activity detected. Refreshing data...', 'info');
                this.loadTransactions();
            } else if (activeId === 'view-dashboard') {
                this.loadDashboard();
            } else if (activeId === 'view-erp-export') {
                this.loadErpExport({ refresh: true });
            }
        }
        this.updateSidebarBadges({ force: true });
    }

    initRealtime() {
        if (!this._visibilityListenerBound && typeof document !== 'undefined') {
            this._visibilityListenerBound = true;
            document.addEventListener('visibilitychange', () => {
                if (!document.hidden && this._pendingRealtimeRefresh) {
                    this._pendingRealtimeRefresh = false;
                    this.refreshActiveViewFromRealtime();
                }
            });
        }
        if (this.realtimeChannel) return;
        this.realtimeChannel = supabase.channel('table-db-changes')
            .on(
                'postgres_changes',
                { event: '*', schema: 'public', table: 'transactions' },
                () => {
                    this.invalidateTabs('dashboard', 'transactions', 'erp-export', 'history');
                    this._badgeCache = null;

                    // Skip self-echoes right after local imports or bulk edits
                    if (this.isImporting || (Date.now() - (this._lastLocalTxMutationAt || 0) < 4000)) {
                        return;
                    }

                    // Skip background refreshes when tab is hidden; refresh when user returns
                    if (typeof document !== 'undefined' && document.hidden) {
                        this._pendingRealtimeRefresh = true;
                        return;
                    }

                    // Stagger refreshes across concurrent users (3.0s - 5.5s jitter)
                    if (this.realtimeTimeout) clearTimeout(this.realtimeTimeout);
                    const jitterMs = 3000 + Math.floor(Math.random() * 2500);
                    this.realtimeTimeout = setTimeout(() => {
                        this.realtimeTimeout = null;
                        if (typeof document !== 'undefined' && document.hidden) {
                            this._pendingRealtimeRefresh = true;
                            return;
                        }
                        this.refreshActiveViewFromRealtime();
                    }, jitterMs);
                }
            )
            .subscribe();
    }

    initTheme() {
        const btnToggle = document.getElementById('btn-theme-toggle');
        if (!btnToggle) return;

        const htmlEl = document.documentElement;
        const iconEl = document.getElementById('theme-icon');
        const textEl = document.getElementById('theme-text');
        const fpThemeEl = document.getElementById('flatpickr-theme');

        // Check local storage or system preference
        let savedTheme = null;
        try { savedTheme = localStorage.getItem('fawry-theme'); } catch (_e) { /* storage unavailable */ }
        const saveTheme = (t) => { try { localStorage.setItem('fawry-theme', t); } catch (_e) { /* ignore */ } };
        const prefersLight = typeof window.matchMedia === 'function'
            ? window.matchMedia('(prefers-color-scheme: light)').matches
            : false;

        if (savedTheme === 'light' || (!savedTheme && prefersLight)) {
            htmlEl.classList.remove('dark');
            htmlEl.classList.add('light');
            if(iconEl) iconEl.setAttribute('data-lucide', 'moon');
            if(textEl) textEl.innerText = 'Dark Mode';
            if (fpThemeEl) fpThemeEl.href = "vendor/flatpickr-light.css";
        } else {
            htmlEl.classList.add('dark');
            if(iconEl) iconEl.setAttribute('data-lucide', 'sun');
            if(textEl) textEl.innerText = 'Light Mode';
            if (fpThemeEl) fpThemeEl.href = "vendor/flatpickr-dark.css";
        }

        btnToggle.addEventListener('click', () => {
            const isLight = htmlEl.classList.contains('light');
            if (isLight) {
                htmlEl.classList.remove('light');
                htmlEl.classList.add('dark');
                saveTheme('dark');
                if(iconEl) iconEl.setAttribute('data-lucide', 'sun');
                if(textEl) textEl.innerText = 'Light Mode';
                if (fpThemeEl) fpThemeEl.href = "vendor/flatpickr-dark.css";
            } else {
                htmlEl.classList.remove('dark');
                htmlEl.classList.add('light');
                saveTheme('light');
                if(iconEl) iconEl.setAttribute('data-lucide', 'moon');
                if(textEl) textEl.innerText = 'Dark Mode';
                if (fpThemeEl) fpThemeEl.href = "vendor/flatpickr-light.css";
            }
            renderIcons(document.getElementById('theme-toggle') || undefined);
        });
    }

    initDatePickers() {
        const applyNoAutocomplete = (el) => {
            if (!el || typeof el.setAttribute !== 'function') return;
            el.setAttribute('autocomplete', 'off');
            el.setAttribute('autocorrect', 'off');
            el.setAttribute('autocapitalize', 'off');
            el.setAttribute('spellcheck', 'false');
            el.setAttribute('data-lpignore', 'true');
            el.setAttribute('data-form-type', 'other');
            el.setAttribute('aria-autocomplete', 'none');
        };

        document.querySelectorAll('input[type="date"], input[type="month"], input[type="datetime-local"]').forEach(applyNoAutocomplete);

        if (window.flatpickr) {
            flatpickr('input[type="date"]', {
                dateFormat: "Y-m-d",
                allowInput: false,
                disableMobile: true,
                onReady: (_selectedDates, _dateStr, instance) => {
                    applyNoAutocomplete(instance?.input);
                    applyNoAutocomplete(instance?.altInput);
                }
            });
        }
    }

    async fetchUniqueFilters({ force = false } = {}) {
        const cacheKey = 'spdb-unique-filters-v1';
        if (!force) {
            try {
                const raw = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(cacheKey) : null;
                if (raw) {
                    const parsed = JSON.parse(raw);
                    if (parsed && Array.isArray(parsed.mapping) && Array.isArray(parsed.item_name) && (Date.now() - (parsed.ts || 0)) < 300000) {
                        this.uniqueLists.mapping = parsed.mapping;
                        this.uniqueLists.item_name = parsed.item_name;
                        return this.uniqueLists;
                    }
                }
            } catch (_e) { /* ignore storage errors */ }
            if (this._uniqueFiltersPromise) return this._uniqueFiltersPromise;
        }

        this._uniqueFiltersPromise = (async () => {
            try {
                const { data, error } = await supabase.from('item_mappings').select('mapping, item_name');
                if (!error && data) {
                    this.uniqueLists.mapping = [...new Set(data.map(d => d.mapping).filter(Boolean))].sort();
                    this.uniqueLists.item_name = [...new Set(data.map(d => d.item_name).filter(Boolean))].sort();
                    try {
                        if (typeof sessionStorage !== 'undefined') {
                            sessionStorage.setItem(cacheKey, JSON.stringify({
                                ts: Date.now(),
                                mapping: this.uniqueLists.mapping,
                                item_name: this.uniqueLists.item_name
                            }));
                        }
                    } catch (_e) { /* ignore storage errors */ }
                }
            } catch (err) {
                console.error('Error fetching distinct mappings:', err);
            } finally {
                this._uniqueFiltersPromise = null;
            }
            return this.uniqueLists;
        })();
        return this._uniqueFiltersPromise;
    }

    initNavigation() {
        const btnMobileMenu = document.getElementById('btn-mobile-menu');
        const btnCloseSidebar = document.getElementById('btn-close-sidebar');
        const sidebar = document.querySelector('.sidebar');
        const sidebarBackdrop = document.getElementById('sidebar-backdrop');

        const openSidebar = () => {
            sidebar?.classList.add('open');
            sidebarBackdrop?.classList.add('active');
        };

        const closeSidebar = () => {
            sidebar?.classList.remove('open');
            sidebarBackdrop?.classList.remove('active');
        };

        if (btnMobileMenu) {
            btnMobileMenu.addEventListener('click', openSidebar);
        }
        
        if (btnCloseSidebar) {
            btnCloseSidebar.addEventListener('click', closeSidebar);
        }

        if (sidebarBackdrop) {
            sidebarBackdrop.addEventListener('click', closeSidebar);
        }

        const btnShowImport = document.getElementById('btn-show-import');
        if (btnShowImport) {
            btnShowImport.addEventListener('click', () => {
                document.getElementById('modal-import')?.classList.remove('hidden');
                document.getElementById('import-progress')?.classList.add('hidden');
                const actionBar = document.getElementById('import-action-bar');
                if (actionBar) actionBar.style.display = 'none';
                const s1 = document.getElementById('import-step-1');
                const s2 = document.getElementById('import-step-2');
                const s3 = document.getElementById('import-step-3');
                if (s1 && s2 && s3) {
                    [s1, s2, s3].forEach(s => s.classList.remove('active', 'done'));
                    s1.classList.add('active');
                }
            });
        }

        // The import window can be closed by Done, ×, Escape or a backdrop click — all routed
        // through the shared closeModal() (ui-chrome.js). Refuse while an import is running, and
        // always run the post-import refresh after an import finished, however it is closed.
        registerModalGuard('modal-import', {
            canClose: () => {
                if (this.isImporting) {
                    Toast.show('Import in progress — please wait until it finishes.', 'warning');
                    return false;
                }
                return true;
            },
            onClose: () => {
                document.getElementById('import-progress')?.classList.add('hidden');
                if (!this._importNeedsRefresh) return;
                this._importNeedsRefresh = false;
                this.invalidateTabs('dashboard', 'transactions', 'history', 'erp-export');
                document.querySelector('.nav-link[data-tab="transactions"]')?.click();
                this.loadTransactions();
                this.updateSidebarBadges();
            }
        });

        document.getElementById('btn-import-done')?.addEventListener('click', () => {
            closeModalById('modal-import');
        });
        
        const btnShowHistory = document.getElementById('btn-show-history');
        if (btnShowHistory) {
            btnShowHistory.addEventListener('click', () => {
                document.getElementById('modal-history').classList.remove('hidden');
                this.loadHistory();
            });
        }
        
        const links = document.querySelectorAll('.nav-link');
        links.forEach(link => {
            link.addEventListener('click', async (e) => {
                e.preventDefault();
                const tabId = link.getAttribute('data-tab');
                
                // Update active state
                document.querySelectorAll('.nav-link').forEach(l => l.classList.remove('active'));
                link.classList.add('active');
                
                // Close sidebar on mobile after clicking
                closeSidebar();
                
                // Show view
                document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
                document.getElementById(`view-${tabId}`).classList.add('active');

                // Persist active tab & shareable filters in URL hash & sessionStorage
                try {
                    if (typeof sessionStorage !== 'undefined') sessionStorage.setItem('spdb-active-tab', tabId);
                    if (typeof window !== 'undefined' && window.history?.pushState) {
                        const targetHash = this.buildCurrentRouteHash ? this.buildCurrentRouteHash(tabId) : `#${tabId}`;
                        const curTab = this.parseHashRoute ? this.parseHashRoute().tab : '';
                        if (curTab !== tabId && !this._suppressHistoryPush) {
                            window.history.pushState({ tab: tabId }, '', targetHash);
                        } else if (window.location.hash !== targetHash && window.history?.replaceState) {
                            window.history.replaceState({ tab: tabId }, '', targetHash);
                        }
                    }
                } catch (_e) { /* ignore history restrictions */ }

                if (tabId === 'settlement') {
                    try {
                        if (typeof window.SettlementProcessor === 'undefined') {
                            await loadScriptOnce('./settlement.js?v=2.5.6');
                        }
                        if (!window.settlementApp && typeof window.SettlementProcessor !== 'undefined') {
                            window.settlementApp = new window.SettlementProcessor(supabase);
                        } else if (this.shouldReloadTab('settlement') && typeof window.settlementApp?.loadSettlementHistory === 'function') {
                            window.settlementApp.loadSettlementHistory();
                            this.markTabLoaded('settlement');
                        }
                    } catch (err) {
                        Toast.show('Could not load Settlement module: ' + err.message, 'error');
                    }
                }
                if (tabId === 'dashboard' && this.shouldReloadTab('dashboard')) this.loadDashboard();
                if (tabId === 'transactions' && this.shouldReloadTab('transactions')) this.loadTransactions();
                if (tabId === 'foreign-transactions' && this.shouldReloadTab('foreign-transactions')) this.loadForeignTransactions();
                if (tabId === 'mappings' && this.shouldReloadTab('mappings')) this.loadMappings();
                if (tabId === 'fixes' && this.shouldReloadTab('fixes')) this.loadFixes();
                if (tabId === 'history' && this.shouldReloadTab('history')) this.loadHistory();
                if (tabId === 'payment-links' && this.shouldReloadTab('payment-links')) this.loadPaymentLinks();
                if (tabId === 'erp-export' && this.shouldReloadTab('erp-export')) this.loadErpExport();
                if (tabId === 'student-master') {
                    document.getElementById('inline-student-profile')?.classList.add('hidden');
                    document.getElementById('student-directory-view')?.classList.remove('hidden');
                    if (this.shouldReloadTab('student-master', 300000)) {
                        this.loadStudents();
                    }
                }
                if (tabId === 'users' && this.shouldReloadTab('users')) {
                    this.loadUsersAndRoles();
                }
            });
        });

        const navigateFromLocation = () => {
            const { tab: hashTab, params } = this.parseHashRoute();
            if (!hashTab) return;
            if (this.openSpecialRoute(hashTab)) return;
            if (params) this.applyRouteParams(hashTab, params);
            const targetLink = this.findNavLinkForTab(hashTab);
            if (targetLink && targetLink.style.display !== 'none' && !targetLink.classList.contains('active')) {
                this._suppressHistoryPush = true;
                try { targetLink.click(); } finally { this._suppressHistoryPush = false; }
            }
        };

        window.addEventListener('hashchange', navigateFromLocation);
        window.addEventListener('popstate', navigateFromLocation);

        document.getElementById('btn-copy-view-link')?.addEventListener('click', (e) => {
            const btn = e.currentTarget;
            this.syncRouteToUrl({ push: false });
            this.copyTextWithToast(window.location.href, 'View Link', btn);
        });
    }

    parseHashRoute(hashStr = (typeof window !== 'undefined' ? window.location.hash : '')) {
        const clean = String(hashStr || '').replace(/^#/, '').trim();
        if (!clean) return { tab: '', params: new URLSearchParams() };
        const qIdx = clean.indexOf('?');
        if (qIdx === -1) return { tab: clean, params: new URLSearchParams() };
        return {
            tab: clean.slice(0, qIdx).trim(),
            params: new URLSearchParams(clean.slice(qIdx + 1))
        };
    }

    buildCurrentRouteHash(tabId) {
        const tab = String(tabId || 'transactions').trim();
        const params = new URLSearchParams();
        if (tab === 'transactions') {
            const q = document.getElementById('search-input')?.value?.trim();
            const from = document.getElementById('filter-date-from')?.value?.trim();
            const to = document.getElementById('filter-date-to')?.value?.trim();
            if (q) params.set('q', q);
            if (from) params.set('from', from);
            if (to) params.set('to', to);
            if (this.txQuickFilter && this.txQuickFilter !== 'all') params.set('qf', this.txQuickFilter);
        } else if (tab === 'dashboard') {
            const from = document.getElementById('dashboard-date-from')?.value?.trim();
            const to = document.getElementById('dashboard-date-to')?.value?.trim();
            const group = document.getElementById('dashboard-group-by')?.value;
            const status = document.getElementById('dashboard-status-filter')?.value;
            if (from) params.set('from', from);
            if (to) params.set('to', to);
            if (group && group !== 'date') params.set('group', group);
            if (status && status !== 'all') params.set('status', status);
        } else if (tab === 'erp-export') {
            const from = document.getElementById('erp-filter-date-from')?.value?.trim();
            const to = document.getElementById('erp-filter-date-to')?.value?.trim();
            const bank = document.getElementById('erp-filter-bank')?.value?.trim();
            if (from) params.set('from', from);
            if (to) params.set('to', to);
            if (bank) params.set('bank', bank);
            if (this.erpStatusFilter && this.erpStatusFilter !== 'all') params.set('status', this.erpStatusFilter);
        } else if (tab === 'student-master' && this.currentProfileSid) {
            params.set('student', this.currentProfileSid);
        }
        const qs = params.toString();
        return qs ? `#${tab}?${qs}` : `#${tab}`;
    }

    syncRouteToUrl({ push = false } = {}) {
        try {
            if (typeof window === 'undefined' || !window.history) return;
            const activeTab = document.querySelector('.nav-link.active[data-tab]')?.getAttribute('data-tab') || 'transactions';
            const nextHash = this.buildCurrentRouteHash(activeTab);
            if (window.location.hash === nextHash) return;
            if (push && typeof window.history.pushState === 'function') {
                window.history.pushState({ tab: activeTab }, '', nextHash);
            } else if (typeof window.history.replaceState === 'function') {
                window.history.replaceState({ tab: activeTab }, '', nextHash);
            }
        } catch (_e) { /* ignore history restrictions */ }
    }

    applyRouteParams(tabId, params) {
        if (!params || typeof params.get !== 'function') return;
        const setVal = (id, val) => {
            const el = document.getElementById(id);
            if (!el || val === null) return;
            el.value = val;
            if (el._flatpickr) el._flatpickr.setDate(val || '', false);
        };
        if (tabId === 'transactions') {
            if (params.has('q')) setVal('search-input', params.get('q'));
            if (params.has('from')) setVal('filter-date-from', params.get('from'));
            if (params.has('to')) setVal('filter-date-to', params.get('to'));
            if (params.has('ref')) {
                const ref = String(params.get('ref') || '').trim();
                if (ref) {
                    setVal('search-input', ref);
                    setTimeout(() => this.openTransactionDetailsModal?.(ref), 80);
                }
            }
            if (params.has('qf')) {
                this.txQuickFilter = params.get('qf') || 'all';
                document.querySelectorAll('[data-tx-quick-filter]').forEach(btn => {
                    const active = btn.getAttribute('data-tx-quick-filter') === this.txQuickFilter;
                    btn.classList.toggle('btn-primary', active);
                    btn.classList.toggle('btn-outline', !active);
                });
            }
        } else if (tabId === 'foreign-transactions') {
            if (params.has('q')) setVal('foreign-search-input', params.get('q'));
            if (params.has('ref')) {
                const ref = String(params.get('ref') || '').trim();
                if (ref) {
                    setVal('foreign-search-input', ref);
                    setTimeout(() => this.openTransactionDetailsModal?.(ref), 80);
                }
            }
        } else if (tabId === 'dashboard') {
            if (params.has('from')) setVal('dashboard-date-from', params.get('from'));
            if (params.has('to')) setVal('dashboard-date-to', params.get('to'));
            if (params.has('group')) setVal('dashboard-group-by', params.get('group'));
            if (params.has('status')) setVal('dashboard-status-filter', params.get('status'));
        } else if (tabId === 'erp-export') {
            if (params.has('from')) setVal('erp-filter-date-from', params.get('from'));
            if (params.has('to')) setVal('erp-filter-date-to', params.get('to'));
            if (params.has('bank')) setVal('erp-filter-bank', params.get('bank'));
            if (params.has('status')) {
                this.erpStatusFilter = params.get('status') || 'all';
                document.querySelectorAll('[data-erp-filter]').forEach(b => {
                    b.classList.toggle('active', b.getAttribute('data-erp-filter') === this.erpStatusFilter);
                });
            }
        } else if (tabId === 'student-master' && params.get('student')) {
            setTimeout(() => this.loadStudentProfile?.(params.get('student')), 50);
        }
    }

    /**
     * Look up a sidebar nav link by tab id without interpolating the (user-controlled)
     * URL hash into a CSS selector — a hash like `#"]` would otherwise throw a SyntaxError.
     */
    findNavLinkForTab(tabId) {
        const id = String(tabId || '');
        if (!id) return null;
        return Array.from(document.querySelectorAll('.nav-link[data-tab]'))
            .find(link => link.getAttribute('data-tab') === id) || null;
    }

    /** Routes that open a dialog rather than a tab (used by notification links). */
    openSpecialRoute(tab) {
        if (tab !== 'import-history') return false;
        const txLink = this.findNavLinkForTab('transactions');
        if (txLink && !txLink.classList.contains('active')) {
            this._suppressHistoryPush = true;
            try { txLink.click(); } finally { this._suppressHistoryPush = false; }
        }
        document.getElementById('btn-show-history')?.click();
        return true;
    }

    restoreActiveTabFromUrl() {
        let desiredTab = '';
        let routeParams = null;
        try {
            const parsed = this.parseHashRoute();
            desiredTab = parsed.tab;
            routeParams = parsed.params;
            if (!desiredTab && typeof sessionStorage !== 'undefined') {
                desiredTab = (sessionStorage.getItem('spdb-active-tab') || '').trim();
            }
        } catch (_e) { /* ignore */ }
        if (desiredTab && routeParams) {
            this.applyRouteParams(desiredTab, routeParams);
        }
        if (this.openSpecialRoute(desiredTab)) return true;
        if (!desiredTab || desiredTab === 'transactions') return false;
        const targetLink = this.findNavLinkForTab(desiredTab);
        if (targetLink && targetLink.style.display !== 'none') {
            this._suppressHistoryPush = true;
            try { targetLink.click(); } finally { this._suppressHistoryPush = false; }
            return true;
        }
        return false;
    }

    async copyTextWithToast(text, label = 'Value', triggerEl = null) {
        const val = String(text || '').trim();
        if (!val) return;
        try {
            if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(val);
            } else {
                const ta = document.createElement('textarea');
                ta.value = val;
                ta.style.position = 'fixed';
                ta.style.opacity = '0';
                document.body.appendChild(ta);
                ta.select();
                document.execCommand('copy');
                ta.remove();
            }
            if (triggerEl && triggerEl.classList) {
                triggerEl.classList.add('is-copied');
                setTimeout(() => triggerEl.classList.remove('is-copied'), 1200);
            }
            Toast.show(`Copied ${label}: ${val}`, 'success');
        } catch (_e) {
            Toast.show('Could not copy to clipboard', 'warning');
        }
    }


    initImport() {
        const dropZone = document.getElementById('drop-zone');
        const fileInput = document.getElementById('file-input');

        dropZone.addEventListener('click', (e) => {
            if (!e.target.closest('button')) {
                fileInput.click();
            }
        });

        dropZone.addEventListener('dragover', (e) => {
            e.preventDefault();
            dropZone.classList.add('dragover');
        });

        dropZone.addEventListener('dragleave', () => {
            dropZone.classList.remove('dragover');
        });

        dropZone.addEventListener('drop', async (e) => {
            e.preventDefault();
            dropZone.classList.remove('dragover');
            if (e.dataTransfer.files.length) {
                await this.handleFiles(e.dataTransfer.files);
            }
        });

        fileInput.addEventListener('change', async (e) => {
            if (e.target.files.length) {
                await this.handleFiles(e.target.files);
                e.target.value = ''; // Reset file input so same file can be imported again
            }
        });

        document.getElementById('btn-download-import-errors')?.addEventListener('click', () => {
            const issues = this.lastImportIssues || [];
            const csv = buildImportIssuesCsv(issues);
            if (!csv) {
                Toast.show('No import issues to export.', 'info');
                return;
            }
            const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `fawry_import_issues_${toDateOnly(new Date()) || 'report'}.csv`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            Toast.show(`Downloaded CSV issue report (${issues.length} row(s)).`, 'success');
        });
    }

    async handleFiles(files) {
        if (this.isImporting) {
            Toast.show('An import is already in progress. Please wait.', 'warning');
            return;
        }
        this.isImporting = true;
        this.lastImportIssues = [];
        const btnErrDownload = document.getElementById('btn-download-import-errors');
        btnErrDownload?.classList.add('hidden');
        
        try {
            await ensureImportLibs();
            document.getElementById('import-progress').classList.remove('hidden');
            document.getElementById('import-log').innerHTML = '';
            
            const processor = new FawryProcessor(this.currentUser?.email || 'System');
            const success = await processor.processFiles(files);
            this.lastImportIssues = Array.isArray(processor.importIssues) ? processor.importIssues : [];
            
            if (processor.skippedTransactions && processor.skippedTransactions.length > 0) {
                const summary = {};
                processor.skippedTransactions.forEach(t => {
                    const statusName = t.status ? String(t.status).trim() : 'Unknown';
                    summary[statusName] = (summary[statusName] || 0) + 1;
                });
                
                let skippedHtml = `
                    <div class="alert alert-warning" style="margin-top: 1rem; border-radius: 8px; padding: 1rem; background: rgba(245, 158, 11, 0.1); border: 1px solid rgba(245, 158, 11, 0.3); color: #f59e0b;">
                        <strong>⚠️ Notice: Skipped ${processor.skippedTransactions.length} transaction(s) with non-payable status:</strong>
                        <ul style="margin: 0.5rem 0 0 1.25rem; font-size: 0.85rem;">
                `;
                for (const [status, count] of Object.entries(summary)) {
                    skippedHtml += `<li><strong>${escapeHTML(status)}:</strong> ${count} transaction(s)</li>`;
                }
                skippedHtml += `
                        </ul>
                        <div style="font-size: 0.8rem; margin-top: 0.5rem; opacity: 0.9;">These transactions were not imported because only paid transactions are recorded.</div>
                    </div>
                `;
                
                const logEl = document.getElementById('import-log');
                if (logEl) {
                    logEl.innerHTML += skippedHtml;
                    logEl.scrollTop = logEl.scrollHeight;
                }
            }

            this.markLocalTxMutation();
            this.invalidateDistinctCache();
            this.updateSidebarBadges({ force: true });

            const actionBar = document.getElementById('import-action-bar');
            if (actionBar) {
                actionBar.style.display = 'flex';
                if (btnErrDownload) {
                    if (this.lastImportIssues.length > 0) {
                        btnErrDownload.innerHTML = `<i data-lucide="file-warning" style="width: 16px; height: 16px; margin-right: 6px;"></i> Download Issue Report (${this.lastImportIssues.length})`;
                        btnErrDownload.classList.remove('hidden');
                    } else {
                        btnErrDownload.classList.add('hidden');
                    }
                }
                if (window.lucide) lucide.createIcons({ root: actionBar });
            }

            if (success) {
                Toast.show("Import completed successfully!", "success");
            } else {
                Toast.show("Import finished with errors. Please review the log.", "error");
            }
        } catch (err) {
            console.error(err);
            Toast.show('Import failed: ' + err.message, 'error');
        } finally {
            this.isImporting = false;
            // Rows may have been written even on partial failure: refresh when the window closes.
            this._importNeedsRefresh = true;
        }
    }

    invalidateDistinctCache() {
        this.distinctCache = {};
        this._uniqueFiltersPromise = null;
        try {
            if (typeof sessionStorage !== 'undefined') {
                sessionStorage.removeItem('spdb-unique-filters-v1');
            }
        } catch (_e) { /* ignore */ }
    }

    // Returns the adjusted names currently stored for these mapping rules (call BEFORE changing the rules,
    // so transactions already renamed by the old rule can still be found).
    async getCurrentAdjustedNames(names) {
        const rows = await fetchByIn('item_mappings', 'item_name, adjusted_item_name', 'item_name', names, 'item_name', 100);
        return rows.map(r => r.adjusted_item_name).filter(Boolean);
    }

    // Fetches every transaction affected by a change to the mapping rules for `names`:
    // rows still carrying the original name, rows renamed earlier via `renamedTo`, or rows whose check_column ends with `-${name}`.
    async fetchTransactionsForItemNames(names, renamedTo = []) {
        const wantedNorm = new Set(names.map(n => normalizeItemName(n).toLowerCase()).filter(Boolean));
        if (wantedNorm.size === 0) return [];
        const rawTargets = [...new Set([...names, ...renamedTo].map(n => String(n || '').trim()).filter(Boolean))];
        const normTargets = [...new Set(rawTargets.map(n => normalizeItemName(n)).filter(Boolean))];
        const searchNames = [...new Set([...rawTargets, ...normTargets])];

        const ruleCols = 'id, reference_number, payment_date, student_id, original_student_id, item_name, check_column, mapping, second_mapping, id_status, is_settled, erp_batch_number';
        const byItemNamePromise = fetchByIn('transactions', ruleCols, 'item_name', searchNames, 'id', 100);

        // Also fetch by check_column suffix for single/small batches so previously renamed items are never missed
        // Exclude rows where item_name === name since byItemNamePromise already fetches them
        let byCheckColPromise = Promise.resolve([]);
        if (normTargets.length <= 15) {
            const checkTasks = normTargets.map(name => async () => {
                const safe = name.replace(/[%_]/g, '\\$&');
                return await fetchAll('transactions', ruleCols, q => q.ilike('check_column', `%-${safe}`).neq('item_name', name), 'id');
            });
            byCheckColPromise = runConcurrent(checkTasks, 4).then(res => res.flat());
        }

        const [byItemName, byCheckCol] = await Promise.all([byItemNamePromise, byCheckColPromise]);

        const dedup = new Map();
        for (const r of [...byItemName, ...byCheckCol]) {
            if (r && r.id != null) dedup.set(r.id, r);
        }

        const allNormWanted = new Set([...wantedNorm, ...renamedTo.map(n => normalizeItemName(n).toLowerCase()).filter(Boolean)]);
        return Array.from(dedup.values()).filter(t =>
            allNormWanted.has(normalizeItemName(originalItemName(t)).toLowerCase()) ||
            allNormWanted.has(normalizeItemName(t.item_name).toLowerCase())
        );
    }

    // Re-applies all rules to the given rows and saves the ones that changed (rule columns only).
    // Settled / ERP-recorded rows and closed accounting periods are never changed here; they are counted in lockedSkipped / periodLockedSkipped.
    async reapplyRulesTo(rows, opts = {}) {
        const all = await recomputeTransactions(rows, {
            includeLocked: true,
            mappings: opts.mappings ?? this.allMappingsData ?? undefined,
            fixes: opts.fixes ?? this.allFixesData ?? undefined,
            links: opts.links ?? undefined
        });
        const periodSet = this.closedPeriodSet;
        let periodLockedSkipped = 0;
        const open = all.filter(c => {
            if (isDateInClosedPeriods(c.tx?.payment_date, periodSet)) {
                periodLockedSkipped++;
                return false;
            }
            return !c.diff.locked;
        });
        const updated = open.length > 0 ? await updateRuleFields(open) : 0;
        if (updated > 0) {
            this.markLocalTxMutation();
            this.invalidateDistinctCache();
            this.invalidateTabs('dashboard', 'transactions', 'erp-export');
        }
        return {
            updated,
            lockedSkipped: all.length - open.length - periodLockedSkipped,
            periodLockedSkipped,
            appliedChanges: open,
            allChanges: all
        };
    }

    // Toast text for a reapplyRulesTo result
    reapplySummary({ updated, lockedSkipped, periodLockedSkipped = 0 }) {
        let msg = `${updated} transaction(s) updated.`;
        if (lockedSkipped > 0) msg += ` ${lockedSkipped} settled/ERP-recorded transaction(s) left unchanged – review them with "Re-apply Rules".`;
        if (periodLockedSkipped > 0) msg += ` ${periodLockedSkipped} transaction(s) skipped because their accounting month is closed.`;
        return msg;
    }

    async recordBatch(fileName, type, processed, inserted, errorMessage) {
        const { error } = await supabase.from('import_batches').insert({
            user_email: this.currentUser ? this.currentUser.email : 'System',
            file_name: fileName,
            status: errorMessage ? (inserted > 0 ? 'partial' : 'failed') : (inserted === processed ? 'success' : (inserted > 0 ? 'partial' : 'failed')),
            records_processed: processed,
            records_inserted: inserted,
            details: { type, error_message: errorMessage }
        });
        this.invalidateTabs('history');
        if (error) console.warn('Could not record import history:', error.message);
    }

    async logAudit(action, affected, details, oldData, newData) {
        if (!this.currentUser) return;
        let payloadDetails = details;
        let affectedRef = affected;
        if (oldData !== undefined || newData !== undefined) {
            affectedRef = `${affected}:${details || ''}`;
            payloadDetails = {
                table: affected,
                record_id: details,
                before: oldData,
                after: newData,
                user_role: this.userRole || 'viewer'
            };
        } else if (payloadDetails && typeof payloadDetails === 'object' && !Array.isArray(payloadDetails)) {
            payloadDetails = { ...payloadDetails, user_role: this.userRole || 'viewer' };
        } else {
            payloadDetails = { value: payloadDetails, user_role: this.userRole || 'viewer' };
        }
        const { error } = await supabase.from('audit_logs').insert({
            user_email: this.currentUser.email,
            action,
            affected_references: affectedRef,
            details: payloadDetails
        });
        if (error) console.warn('Audit log failed:', error.message);
    }

    initFilters() {
        this.txQuickFilter = 'all';
        this.txSortCol = 'payment_date';
        this.txSortAsc = false;

        const setDateInput = (id, val) => {
            const el = document.getElementById(id);
            if (!el) return;
            el.value = val;
            if (el._flatpickr) el._flatpickr.setDate(val || '', false);
        };

        const syncQuickFilterButtons = () => {
            document.querySelectorAll('[data-tx-quick-filter]').forEach(btn => {
                const isActive = btn.getAttribute('data-tx-quick-filter') === (this.txQuickFilter || 'all');
                btn.classList.toggle('btn-primary', isActive);
                btn.classList.toggle('btn-outline', !isActive);
            });
        };

        document.getElementById('btn-apply-filters').addEventListener('click', () => {
            this.currentPage = 1;
            this.renderFilterChips('transactions');
            this.syncRouteToUrl({ push: false });
            this.loadTransactions();
        });
        document.getElementById('btn-clear-filters').addEventListener('click', () => {
            setDateInput('filter-date-from', '');
            setDateInput('filter-date-to', '');
            document.getElementById('search-input').value = '';
            this.headerFilters.transactions = {};
            this.txQuickFilter = 'all';
            syncQuickFilterButtons();
            document.querySelectorAll('[data-table="transactions"] .header-filter-icon').forEach(icon => icon.classList.remove('active'));
            this.currentPage = 1;
            this.renderFilterChips('transactions');
            this.syncRouteToUrl({ push: false });
            this.loadTransactions();
        });

        // Date Range Presets
        document.querySelectorAll('[data-tx-date-preset]').forEach(btn => {
            btn.addEventListener('click', () => {
                const preset = btn.getAttribute('data-tx-date-preset');
                const now = new Date();
                const fmtDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

                if (preset === 'today') {
                    const s = fmtDate(now);
                    setDateInput('filter-date-from', s);
                    setDateInput('filter-date-to', s);
                } else if (preset === '7d') {
                    const past = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6);
                    setDateInput('filter-date-from', fmtDate(past));
                    setDateInput('filter-date-to', fmtDate(now));
                } else if (preset === 'this_month') {
                    const first = new Date(now.getFullYear(), now.getMonth(), 1);
                    const last = new Date(now.getFullYear(), now.getMonth() + 1, 0);
                    setDateInput('filter-date-from', fmtDate(first));
                    setDateInput('filter-date-to', fmtDate(last));
                } else if (preset === 'last_month') {
                    const first = new Date(now.getFullYear(), now.getMonth() - 1, 1);
                    const last = new Date(now.getFullYear(), now.getMonth(), 0);
                    setDateInput('filter-date-from', fmtDate(first));
                    setDateInput('filter-date-to', fmtDate(last));
                } else {
                    setDateInput('filter-date-from', '');
                    setDateInput('filter-date-to', '');
                }
                this.currentPage = 1;
                this.syncRouteToUrl({ push: false });
                this.loadTransactions();
            });
        });

        // Quick Filter Pills
        document.querySelectorAll('[data-tx-quick-filter]').forEach(btn => {
            btn.addEventListener('click', () => {
                const target = btn.getAttribute('data-tx-quick-filter') || 'all';
                this.txQuickFilter = (this.txQuickFilter === target && target !== 'all') ? 'all' : target;
                syncQuickFilterButtons();
                this.currentPage = 1;
                this.syncRouteToUrl({ push: false });
                this.loadTransactions();
            });
        });

        // Column Sorting Triggers
        document.querySelectorAll('.th-sort-trigger').forEach(trigger => {
            trigger.addEventListener('click', (e) => {
                e.stopPropagation();
                const col = trigger.getAttribute('data-sort-col');
                if (!col) return;
                if (this.txSortCol === col) {
                    this.txSortAsc = !this.txSortAsc;
                } else {
                    this.txSortCol = col;
                    this.txSortAsc = (col === 'item_name' || col === 'student_id' || col === 'reference_number');
                }
                document.querySelectorAll('.th-sort-trigger').forEach(t => {
                    const ind = t.querySelector('.sort-indicator');
                    if (!ind) return;
                    if (t.getAttribute('data-sort-col') === this.txSortCol) {
                        ind.textContent = this.txSortAsc ? '▲' : '▼';
                    } else {
                        ind.textContent = '';
                    }
                });
                this.currentPage = 1;
                this.loadTransactions();
            });
        });

        document.getElementById('btn-clear-automatcher')?.addEventListener('click', () => {
            const hadDateOrTarget = Boolean(
                document.getElementById('automatcher-date-from')?.value ||
                document.getElementById('automatcher-date-to')?.value ||
                (this.targetedMatchRefs && this.targetedMatchRefs.length > 0)
            );
            document.getElementById('automatcher-date-from').value = '';
            document.getElementById('automatcher-date-to').value = '';
            document.getElementById('automatcher-search').value = '';
            const toggle = document.getElementById('automatch-toggle-unmatched');
            if (toggle) toggle.checked = false;
            this.automatchTierFilter = 'all';
            document.querySelectorAll('[data-automatch-tier]').forEach(btn => {
                btn.classList.toggle('active', btn.getAttribute('data-automatch-tier') === 'all');
            });
            this.targetedMatchRefs = [];
            const importStatus = document.getElementById('automatcher-import-status');
            if (importStatus) importStatus.innerText = '';
            this.headerFilters.automatch = {};
            document.querySelectorAll('[data-table="automatch"] .header-filter-icon').forEach(icon => icon.classList.remove('active'));
            this.renderFilterChips('automatch');
            this.automatchPage = 1;
            if (hadDateOrTarget || !this.automatchProposals || this.automatchProposals.length === 0) {
                this.runAutoMatcher();
            } else {
                this.renderAutoMatcherPage();
            }
        });

        let automatchSearchTimeout;
        const automatchSearchInput = document.getElementById('automatcher-search');
        attachMultiPasteHandler(automatchSearchInput, () => {
            clearTimeout(automatchSearchTimeout);
            this.automatchPage = 1;
            this.renderAutoMatcherPage();
        });
        automatchSearchInput?.addEventListener('input', () => {
            clearTimeout(automatchSearchTimeout);
            // Search is a client-side filter over the current proposals only — it never reruns
            // the matcher (that happens from the Run button and the date inputs).
            automatchSearchTimeout = setTimeout(() => {
                this.automatchPage = 1;
                this.renderAutoMatcherPage();
            }, 250);
        });

        document.getElementById('automatcher-date-from')?.addEventListener('change', () => this.runAutoMatcher());
        document.getElementById('automatcher-date-to')?.addEventListener('change', () => this.runAutoMatcher());

        const searchInput = document.getElementById('search-input');
        let searchTimeout;
        searchInput?.addEventListener('paste', (e) => {
            const pasted = e.clipboardData?.getData('text');
            if (pasted && /[\r\n\t]/.test(pasted)) {
                e.preventDefault();
                const normalized = pasted
                    .split(/[\r\n\t,;]+/)
                    .map(s => s.trim())
                    .filter(Boolean)
                    .join(', ');
                searchInput.value = normalized;
                clearTimeout(searchTimeout);
                this.currentPage = 1;
                this.loadTransactions();
            }
        });
        searchInput?.addEventListener('input', () => {
            clearTimeout(searchTimeout);
            searchTimeout = setTimeout(() => {
                this.currentPage = 1;
                this.loadTransactions();
            }, 400);
        });

        // Make date filters auto-update on change like the search input
        document.getElementById('filter-date-from')?.addEventListener('change', () => {
            this.currentPage = 1;
            this.loadTransactions();
        });
        document.getElementById('filter-date-to')?.addEventListener('change', () => {
            this.currentPage = 1;
            this.loadTransactions();
        });

        this.setupHeaderFilters();
        this.initTransactionFilterPresets();
    }

    initTransactionFilterPresets() {
        this._txPresetStorageKey = 'spdb-tx-filter-presets-v1';
        this.txFilterPresets = loadSavedFilterPresets(this._txPresetStorageKey);
        this.activeTxPresetId = '';

        const selectEl = document.getElementById('tx-saved-preset-select');
        const nameInput = document.getElementById('tx-preset-name-input');
        const btnSave = document.getElementById('btn-save-tx-preset');
        const btnPin = document.getElementById('btn-pin-tx-preset');
        const btnDelete = document.getElementById('btn-delete-tx-preset');
        const pillsEl = document.getElementById('tx-saved-presets-pills');

        selectEl?.addEventListener('change', () => {
            const id = selectEl.value;
            this.activeTxPresetId = id;
            if (btnDelete) btnDelete.disabled = !id;
            if (btnPin) btnPin.disabled = !id;
            const preset = this.txFilterPresets.find(p => p.id === id);
            if (preset) this.applyTransactionFilterPreset(preset);
        });

        btnPin?.addEventListener('click', () => {
            const id = this.activeTxPresetId || selectEl?.value;
            if (!id) return;
            const currentPinned = getPinnedPresetId(this._txPresetStorageKey, this.currentUser?.email);
            const nextPinned = currentPinned === id ? '' : id;
            setPinnedPresetId(this._txPresetStorageKey, this.currentUser?.email, nextPinned);
            this.renderTransactionFilterPresets();
            const target = this.txFilterPresets.find(p => p.id === id);
            Toast.show(
                nextPinned
                    ? `Pinned "${target?.name || 'view'}" as your default Transactions view.`
                    : 'Unpinned default Transactions view.',
                'info'
            );
        });

        btnSave?.addEventListener('click', () => {
            const rawName = String(nameInput?.value || '').trim();
            const fallbackName = `View ${new Date().toLocaleDateString()} ${(this.txFilterPresets?.length || 0) + 1}`;
            const name = rawName || fallbackName;
            const state = this.captureTransactionFilterState();
            this.txFilterPresets = upsertFilterPreset(this.txFilterPresets, { name, state });
            saveFilterPresetList(this._txPresetStorageKey, this.txFilterPresets);
            const saved = this.txFilterPresets[0];
            this.activeTxPresetId = saved ? saved.id : '';
            if (nameInput) nameInput.value = '';
            this.renderTransactionFilterPresets();
            Toast.show(`Saved Transactions view "${name}".`, 'success');
        });

        btnDelete?.addEventListener('click', () => {
            const id = this.activeTxPresetId || selectEl?.value;
            if (!id) return;
            const target = this.txFilterPresets.find(p => p.id === id);
            this.txFilterPresets = deleteFilterPreset(this.txFilterPresets, id);
            saveFilterPresetList(this._txPresetStorageKey, this.txFilterPresets);
            this.activeTxPresetId = '';
            this.renderTransactionFilterPresets();
            Toast.show(`Deleted saved view${target ? ` "${target.name}"` : ''}.`, 'info');
        });

        pillsEl?.addEventListener('click', (e) => {
            const pill = e.target.closest('[data-tx-preset-id]');
            if (!pill) return;
            const id = pill.getAttribute('data-tx-preset-id');
            const preset = this.txFilterPresets.find(p => p.id === id);
            if (!preset) return;
            this.activeTxPresetId = preset.id;
            this.applyTransactionFilterPreset(preset);
        });

        this.renderTransactionFilterPresets();
    }

    captureTransactionFilterState() {
        return {
            dateFrom: document.getElementById('filter-date-from')?.value || '',
            dateTo: document.getElementById('filter-date-to')?.value || '',
            search: document.getElementById('search-input')?.value || '',
            quickFilter: this.txQuickFilter || 'all',
            sortCol: this.txSortCol || 'payment_date',
            sortAsc: Boolean(this.txSortAsc),
            headerFilters: JSON.parse(JSON.stringify(this.headerFilters?.transactions || {}))
        };
    }

    renderTransactionFilterPresets() {
        const selectEl = document.getElementById('tx-saved-preset-select');
        const pillsEl = document.getElementById('tx-saved-presets-pills');
        const btnPin = document.getElementById('btn-pin-tx-preset');
        const btnDelete = document.getElementById('btn-delete-tx-preset');
        const presets = Array.isArray(this.txFilterPresets) ? this.txFilterPresets : [];
        const pinnedId = getPinnedPresetId(this._txPresetStorageKey, this.currentUser?.email);

        if (selectEl) {
            selectEl.innerHTML = '<option value="">Load saved view...</option>' +
                presets.map(p => `<option value="${escapeHTML(p.id)}">${p.id === pinnedId ? '★ ' : ''}${escapeHTML(p.name)}</option>`).join('');
            selectEl.value = presets.some(p => p.id === this.activeTxPresetId) ? this.activeTxPresetId : '';
        }
        const hasActivePreset = Boolean(this.activeTxPresetId && presets.some(p => p.id === this.activeTxPresetId));
        if (btnDelete) {
            btnDelete.disabled = !hasActivePreset;
        }
        if (btnPin) {
            const isPinned = hasActivePreset && this.activeTxPresetId === pinnedId;
            btnPin.disabled = !hasActivePreset;
            btnPin.style.color = isPinned ? 'var(--primary)' : '';
            btnPin.title = isPinned
                ? 'Unpin default Transactions view'
                : 'Pin selected view as your default when opening Transactions';
        }
        if (pillsEl) {
            pillsEl.innerHTML = presets.slice(0, 4).map(p => {
                const isActive = p.id === this.activeTxPresetId;
                const star = p.id === pinnedId ? '★ ' : '';
                return `<button type="button" class="btn ${isActive ? 'btn-primary' : 'btn-outline'} btn-sm" data-tx-preset-id="${escapeHTML(p.id)}" style="padding: 0.14rem 0.5rem; font-size: 0.72rem;">${star}${escapeHTML(p.name)}</button>`;
            }).join('');
        }
    }

    applyPinnedTransactionPresetIfAny() {
        if (this._txPinnedApplied || !this.currentUser?.email) return false;
        this._txPinnedApplied = true;
        const hash = String(window.location?.hash || '');
        if (hash.includes('?')) return false;
        const pinnedId = getPinnedPresetId(this._txPresetStorageKey, this.currentUser.email);
        if (!pinnedId) return false;
        const preset = (this.txFilterPresets || []).find(p => p.id === pinnedId);
        if (!preset) return false;
        this.activeTxPresetId = preset.id;
        this.applyTransactionFilterPreset(preset);
        return true;
    }

    applyTransactionFilterPreset(preset) {
        if (!preset || !preset.state) return;
        const st = preset.state;
        const setDate = (id, val) => {
            const el = document.getElementById(id);
            if (!el) return;
            el.value = val || '';
            if (el._flatpickr) el._flatpickr.setDate(val || '', false);
        };
        setDate('filter-date-from', st.dateFrom || '');
        setDate('filter-date-to', st.dateTo || '');
        const searchEl = document.getElementById('search-input');
        if (searchEl) searchEl.value = st.search || '';

        this.txQuickFilter = st.quickFilter || 'all';
        document.querySelectorAll('[data-tx-quick-filter]').forEach(btn => {
            const isActive = btn.getAttribute('data-tx-quick-filter') === this.txQuickFilter;
            btn.classList.toggle('btn-primary', isActive);
            btn.classList.toggle('btn-outline', !isActive);
        });

        this.txSortCol = st.sortCol || 'payment_date';
        this.txSortAsc = Boolean(st.sortAsc);
        document.querySelectorAll('.th-sort-trigger').forEach(t => {
            const ind = t.querySelector('.sort-indicator');
            if (!ind) return;
            if (t.getAttribute('data-sort-col') === this.txSortCol) {
                ind.textContent = this.txSortAsc ? '▲' : '▼';
            } else {
                ind.textContent = '';
            }
        });

        this.headerFilters.transactions = st.headerFilters && typeof st.headerFilters === 'object'
            ? JSON.parse(JSON.stringify(st.headerFilters))
            : {};
        document.querySelectorAll('[data-table="transactions"][data-column]').forEach(wrapper => {
            const col = wrapper.getAttribute('data-column');
            const icon = wrapper.querySelector('.header-filter-icon');
            if (!icon) return;
            const vals = this.headerFilters.transactions[col];
            icon.classList.toggle('active', Array.isArray(vals) && vals.length > 0);
        });

        this.renderTransactionFilterPresets();
        this.currentPage = 1;
        this.renderFilterChips('transactions');
        this.loadTransactions();
    }

    setupHeaderFilters() {
        let popover = document.getElementById('global-header-filter-popover');
        if (!popover) {
            popover = document.createElement('div');
            popover.id = 'global-header-filter-popover';
            popover.className = 'header-filter-popover';
            popover.innerHTML = `
                <input type="text" class="header-filter-search" placeholder="Search...">
                <div class="header-filter-list"></div>
                <div class="header-filter-actions">
                    <button class="btn btn-outline" id="hfp-clear">Clear</button>
                    <button class="btn btn-primary" id="hfp-apply">Apply</button>
                </div>
            `;
            document.body.appendChild(popover);
        }

        const searchInput = popover.querySelector('.header-filter-search');
        const listContainer = popover.querySelector('.header-filter-list');
        const btnClear = document.getElementById('hfp-clear');
        const btnApply = document.getElementById('hfp-apply');

        let currentWrapper = null;
        let currentTable = null;
        let currentColumn = null;

        const renderList = async (searchTerm = '') => {
            let options = [];
            
            if (currentColumn === 'id_status') {
                options = ['Valid', 'Exempt', 'Missing ID', 'Error'];
                if (searchTerm) options = options.filter(opt => opt.toLowerCase().includes(searchTerm.toLowerCase()));
            }
            else if (currentColumn === 'proposed_fix') {
                options = ['Has Proposed Match', 'No Match Found'];
                if (searchTerm) options = options.filter(opt => opt.toLowerCase().includes(searchTerm.toLowerCase()));
            }
            else if (currentColumn === 'bank') {
                options = ['NUADIB64', 'NUADCB136'];
                if (searchTerm) options = options.filter(opt => opt.toLowerCase().includes(searchTerm.toLowerCase()));
            }
            else if (currentColumn === 'is_settled') {
                options = ['Yes', 'No'];
                if (searchTerm) options = options.filter(opt => opt.toLowerCase().includes(searchTerm.toLowerCase()));
            }
            else if (currentTable === 'transactions' && ['mapping', 'item_name', 'second_mapping'].includes(currentColumn)) {
                // Prefer fast server-side DISTINCT via RPC, with fallback to paginated scan + 5-min cache
                listContainer.innerHTML = '<div style="padding: 1rem; text-align: center;"><i data-lucide="loader" class="spin"></i> Loading...</div>';
                renderIcons(listContainer);
                try {
                    this.distinctCache = this.distinctCache || {};
                    const cached = this.distinctCache[currentColumn];
                    if (!cached || Date.now() - cached.at > 5 * 60 * 1000) {
                        let values = null;
                        if (typeof supabase.rpc === 'function') {
                            const { data: rpcVals, error: rpcErr } = await supabase.rpc('get_distinct_transaction_values', { col_name: currentColumn });
                            if (!rpcErr && Array.isArray(rpcVals)) {
                                values = rpcVals.map(r => r.val ?? r[currentColumn] ?? r).filter(v => v !== null && v !== undefined && v !== '').sort();
                            }
                        }
                        if (!values) {
                            const rows = await fetchAll('transactions', `id, ${currentColumn}`, null, 'id');
                            values = [...new Set(rows.map(r => r[currentColumn]).filter(v => v !== null && v !== undefined && v !== ''))].sort();
                        }
                        this.distinctCache[currentColumn] = {
                            at: Date.now(),
                            values
                        };
                    }
                    options = [...this.distinctCache[currentColumn].values];
                    if (currentColumn === 'mapping' || currentColumn === 'second_mapping') {
                        options.unshift('(Empty / Unmapped)');
                    }
                } catch (e) {
                    console.error('Error fetching distinct filter values', e);
                }
                if (searchTerm) options = options.filter(opt => String(opt).toLowerCase().includes(searchTerm.toLowerCase()));
            }
            else {
                listContainer.innerHTML = '<div style="padding: 1rem; text-align: center;"><i data-lucide="loader" class="spin"></i> Loading...</div>';
                renderIcons(listContainer);
                
                try {
                    if (currentTable === 'automatch' && this.invalidTx) {
                        options = [...new Set(this.invalidTx.map(t => t[currentColumn]).filter(v => v !== null && v !== undefined))].sort();
                        if (searchTerm) {
                            options = options.filter(opt => String(opt).toLowerCase().includes(searchTerm.toLowerCase()));
                        }
                    } else {
                        let query = supabase.from('transactions').select(currentColumn);
                        if (searchTerm) {
                            if (currentColumn === 'item_price') {
                                if (!isNaN(searchTerm)) query = query.eq(currentColumn, Number(searchTerm));
                            } else if (currentColumn === 'payment_date') {
                                query = query.eq(currentColumn, searchTerm);
                            } else {
                                query = query.ilike(currentColumn, `%${searchTerm}%`);
                            }
                        }
                        const orderCol = currentColumn === 'payment_date' ? 'payment_date' : 'id';
                        const { data, error } = await query.order(orderCol, { ascending: false }).limit(500);
                        if (!error && data) {
                            const distinct = [...new Set(data.map(d => d[currentColumn]).filter(v => v !== null && v !== undefined))];
                            options = currentColumn === 'payment_date'
                                ? distinct.map(v => toDateOnly(v) || v).sort((a, b) => String(b).localeCompare(String(a)))
                                : distinct.sort();
                        }
                    }
                } catch (e) {
                    console.error('Error fetching dynamic filter values', e);
                }
            }

            const selectedSet = new Set(this.headerFilters[currentTable][currentColumn] || []);

            if (options.length === 0) {
                listContainer.innerHTML = '<div style="padding: 1rem; text-align: center; color: var(--text-muted); font-size: 0.85rem;">No options found</div>';
                return;
            }

            listContainer.innerHTML = options.map(opt => `
                <label>
                    <input type="checkbox" value="${escapeHTML(String(opt))}" ${selectedSet.has(String(opt)) ? 'checked' : ''}>
                    ${escapeHTML(String(opt))}
                </label>
            `).join('');
        };

        const closePopover = () => {
            popover.classList.remove('open');
            currentWrapper = null;
        };

        // Escape closes just the popover (not a modal behind it); scrolling the page/table or
        // resizing the window would leave it floating at a stale fixed position, so close it too.
        window.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape' || !popover.classList.contains('open')) return;
            e.preventDefault();
            e.stopPropagation();
            e.__spdbEscapeHandled = true;
            closePopover();
        }, true);
        window.addEventListener('scroll', (e) => {
            if (!popover.classList.contains('open')) return;
            if (e.target && e.target.nodeType === 1 && popover.contains(e.target)) return; // scrolling the option list
            closePopover();
        }, true);
        window.addEventListener('resize', () => {
            if (popover.classList.contains('open')) closePopover();
        });

        document.querySelectorAll('.th-filter-wrapper').forEach(wrapper => {
            wrapper.addEventListener('click', (e) => {
                e.stopPropagation();
                if (currentWrapper === wrapper) {
                    closePopover();
                    return;
                }
                
                currentWrapper = wrapper;
                currentTable = wrapper.dataset.table;
                currentColumn = wrapper.dataset.column;

                const rect = wrapper.getBoundingClientRect();
                const popoverWidth = 240; // width from css
                
                popover.style.top = `${rect.bottom + 5}px`;
                
                if (rect.left + popoverWidth > window.innerWidth) {
                    // Prevent overflow on the right side by aligning to the wrapper's right edge
                    popover.style.left = `${rect.right - popoverWidth}px`;
                } else {
                    popover.style.left = `${rect.left}px`;
                }
                
                searchInput.value = '';
                renderList();
                
                popover.classList.add('open');
                searchInput.focus();
            });
        });

        searchInput.addEventListener('input', (e) => renderList(e.target.value));
        popover.addEventListener('click', e => e.stopPropagation());
        
        document.addEventListener('click', () => {
            if (popover.classList.contains('open')) closePopover();
        });

        btnClear.addEventListener('click', () => {
            if (!currentWrapper) return;
            delete this.headerFilters[currentTable][currentColumn];
            currentWrapper.querySelector('.header-filter-icon').classList.remove('active');
            closePopover();
            this.renderFilterChips(currentTable);
            if (currentTable === 'transactions') { this.currentPage = 1; this.loadTransactions(); }
            else { this.automatchPage = 1; this.renderAutoMatcherPage(); } // client-side filter; no matcher rerun
        });

        btnApply.addEventListener('click', () => {
            if (!currentWrapper) return;
            const checked = Array.from(listContainer.querySelectorAll('input:checked')).map(cb => cb.value);
            if (checked.length > 0) {
                this.headerFilters[currentTable][currentColumn] = checked;
                currentWrapper.querySelector('.header-filter-icon').classList.add('active');
            } else {
                delete this.headerFilters[currentTable][currentColumn];
                currentWrapper.querySelector('.header-filter-icon').classList.remove('active');
            }
            
            closePopover();
            this.renderFilterChips(currentTable);
            if (currentTable === 'transactions') { this.currentPage = 1; this.loadTransactions(); }
            else { this.automatchPage = 1; this.renderAutoMatcherPage(); } // client-side filter; no matcher rerun
        });
    }

    initPageJumpHelpers() {
        const helper = {
            renderHtml: (prefix, totalPages = 1) => `
                <div style="display: inline-flex; align-items: center; gap: 0.35rem; margin-left: 0.35rem;">
                    <input type="number" id="${prefix}-jump-page" class="input-text page-jump-input" min="1" max="${Math.max(1, totalPages)}" placeholder="Page #" aria-label="Go to page" style="width: 74px; padding: 0.28rem 0.45rem; font-size: 0.82rem;">
                    <button type="button" id="btn-${prefix}-jump-page" class="btn btn-outline btn-sm" style="padding: 0.3rem 0.55rem;">Go</button>
                </div>
            `,
            bind: (prefix, getMaxPage, onJump, root = document) => {
                const input = root.querySelector(`#${prefix}-jump-page`);
                const btn = root.querySelector(`#btn-${prefix}-jump-page`);
                if (!input || !btn) return;
                const execute = () => {
                    const maxPage = Math.max(1, Number(typeof getMaxPage === 'function' ? getMaxPage() : getMaxPage) || 1);
                    const target = parseInt(input.value, 10);
                    if (!target || target < 1 || target > maxPage) {
                        Toast.show(`Enter a page number between 1 and ${maxPage}`, 'warning');
                        return;
                    }
                    input.value = '';
                    onJump(target);
                };
                btn.addEventListener('click', execute);
                input.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') {
                        e.preventDefault();
                        execute();
                    }
                });
            }
        };
        this.pageJump = helper;
        window.fawryPageJump = helper;
    }

    initPagination() {
        document.getElementById('btn-prev').addEventListener('click', () => {
            if (this.currentPage > 1) {
                this.currentPage--;
                this.loadTransactions();
            }
        });

        document.getElementById('btn-next').addEventListener('click', () => {
            this.currentPage++;
            this.loadTransactions();
        });

        const pageSizeSelect = document.getElementById('page-size');
        if (pageSizeSelect) {
            pageSizeSelect.addEventListener('change', (e) => {
                this.pageSize = parseInt(e.target.value);
                this.currentPage = 1;
                this.loadTransactions();
            });
        }

        this.pageJump.bind('tx', () => this.txTotalPages || 1, (target) => {
            this.currentPage = target;
            this.loadTransactions();
        });
    }

    applyTransactionFiltersToQuery(query) {
        const dateFrom = document.getElementById('filter-date-from')?.value;
        const dateTo = document.getElementById('filter-date-to')?.value;
        const search = document.getElementById('search-input')?.value?.trim();

        if (dateFrom) query = query.gte('payment_date', dateFrom);
        if (dateTo) query = query.lte('payment_date', dateTo);

        // Quick Filter Pill
        const qf = this.txQuickFilter || 'all';
        if (qf === 'missing_id') {
            query = query.ilike('id_status', '%Missing ID%')
                .or('mapping.is.null,and(mapping.not.ilike.Dip,mapping.not.ilike.Dip *,mapping.not.ilike.Diploma*,mapping.not.ilike.*Workshop*)')
                .or('second_mapping.is.null,and(second_mapping.not.ilike.Dip,second_mapping.not.ilike.Dip *,second_mapping.not.ilike.Diploma*,second_mapping.not.ilike.*Workshop*)');
        } else if (qf === 'error_id') {
            query = query.ilike('id_status', '%Error%')
                .or('mapping.is.null,and(mapping.not.ilike.Dip,mapping.not.ilike.Dip *,mapping.not.ilike.Diploma*,mapping.not.ilike.*Workshop*)')
                .or('second_mapping.is.null,and(second_mapping.not.ilike.Dip,second_mapping.not.ilike.Dip *,second_mapping.not.ilike.Diploma*,second_mapping.not.ilike.*Workshop*)');
        } else if (qf === 'unmapped') {
            query = query.or('mapping.is.null,mapping.eq.');
        } else if (qf === 'unsettled') {
            query = query.or('is_settled.is.null,is_settled.eq.false');
        }

        // Column Header Popover Filters
        for (const [col, values] of Object.entries(this.headerFilters.transactions || {})) {
            if (values && values.length > 0) {
                if (col === 'id_status') {
                    const filters = [];
                    if (values.includes('Valid')) filters.push('id_status.eq.Valid');
                    if (values.includes('Exempt')) filters.push(SUPABASE_EXEMPT_OR_FILTER);
                    if (values.includes('Missing ID')) filters.push('id_status.ilike.%Missing ID%');
                    if (values.includes('Error')) filters.push('id_status.ilike.%Error%');
                    if (filters.length > 0) query = query.or(filters.join(','));
                } else if (col === 'is_settled') {
                    const filters = [];
                    if (values.includes('Yes')) filters.push('is_settled.eq.true');
                    if (values.includes('No')) filters.push('is_settled.is.null', 'is_settled.eq.false');
                    if (filters.length > 0) query = query.or(filters.join(','));
                } else if ((col === 'mapping' || col === 'second_mapping') && values.includes('(Empty / Unmapped)')) {
                    const nonEmpty = values.filter(v => v !== '(Empty / Unmapped)');
                    const clauses = [`${col}.is.null`, `${col}.eq.`];
                    nonEmpty.forEach(v => {
                        const safeVal = sanitizeForFilter(v);
                        if (safeVal) clauses.push(`${col}.eq.${safeVal}`);
                    });
                    query = query.or(clauses.join(','));
                } else {
                    query = query.in(col, values);
                }
            }
        }

        // Unified Search (supports multi-value Excel paste of Ref Numbers / Student IDs, or single partial search)
        if (search) {
            const rawTokens = search.split(/[\r\n\t,;]+/).map(t => sanitizeForFilter(t)).filter(Boolean);
            const isMultiIdList = rawTokens.length >= 2 && rawTokens.every(t => /^[A-Za-z0-9_-]{3,40}$/.test(t));
            if (isMultiIdList) {
                // The list goes into the request URL, so it stays capped at 150 (chunking would break
                // the server-side count/pagination this query feeds). Never truncate silently.
                const MAX_MULTI_IDS = 150;
                const allUnique = [...new Set(rawTokens)];
                const uniqueTokens = allUnique.slice(0, MAX_MULTI_IDS);
                if (allUnique.length > MAX_MULTI_IDS && this._multiIdTruncationWarnedFor !== search) {
                    this._multiIdTruncationWarnedFor = search;
                    Toast.show(`Only the first ${MAX_MULTI_IDS} of ${allUnique.length} IDs were searched. Split the list to search the rest.`, 'warning');
                }
                const inList = uniqueTokens.join(',');
                query = query.or(`reference_number.in.(${inList}),student_id.in.(${inList})`);
            } else {
                const safeSearch = sanitizeForFilter(search);
                if (safeSearch) {
                    query = query.or(
                        `student_id.ilike.%${safeSearch}%,reference_number.ilike.%${safeSearch}%,customer_mobile.ilike.%${safeSearch}%,customer_email.ilike.%${safeSearch}%,customer_national_id.ilike.%${safeSearch}%,item_name.ilike.%${safeSearch}%,mapping.ilike.%${safeSearch}%,second_mapping.ilike.%${safeSearch}%`
                    );
                }
            }
        }
        return query;
    }

    initExport() {
        document.getElementById('btn-export').addEventListener('click', () => this.exportTransactions());
        document.getElementById('btn-export-mappings').addEventListener('click', () => this.exportMappingsList());
        document.getElementById('btn-export-fixes').addEventListener('click', () => this.exportFixesList());
    }

    async exportTransactions(templateOverride = null) {
        const btn = document.getElementById('btn-export');
        const originalText = btn ? btn.innerHTML : '';
        let exportFailed = false;
        if (btn) {
            btn.innerHTML = '<i data-lucide="loader" class="spin"></i> Exporting...';
            btn.disabled = true;
            setButtonProgress(btn, 0.08);
        }

        try {
            const tpl = templateOverride || this.getActiveExportTemplate('transactions');
            const selectedCols = sanitizeTemplateColumns('transactions', tpl?.columns);
            const isCsv = String(tpl?.format || 'xlsx').toLowerCase() === 'csv';
            if (!isCsv) await ensureXlsx();

            const exportCols = getRequiredSelectCols('transactions', selectedCols);
            const allData = await fetchAll(
                'transactions',
                exportCols,
                q => this.applyTransactionFiltersToQuery(q),
                'id',
                {
                    onProgress: (loaded, total) => {
                        if (btn) {
                            btn.innerHTML = `<i data-lucide="loader" class="spin"></i> Exporting (${loaded.toLocaleString()})...`;
                            const ratio = total > 0 ? 0.1 + 0.75 * (loaded / total) : 0.1 + 0.75 * (1 - Math.exp(-loaded / 2500));
                            setButtonProgress(btn, Math.min(0.85, ratio));
                        }
                    }
                }
            );

            if (allData.length === 0) {
                Toast.show('No data to export.', 'warning');
                return;
            }

            // Preserve chronological export ordering after O(N) id-keyset fetch
            allData.sort((a, b) => {
                const da = String(a.payment_date || '');
                const db = String(b.payment_date || '');
                if (da !== db) return da < db ? -1 : 1;
                return (Number(a.id) || 0) - (Number(b.id) || 0);
            });

            // Only resolve student levels when the active template actually includes the Level column
            const wantsLevel = selectedCols.includes('student_level');
            if (wantsLevel) {
                this.syncStudentMasterMapFromCache();
                const legacyRows = [];
                for (let i = 0; i < allData.length; i++) {
                    const t = allData[i];
                    if (t && Object.prototype.hasOwnProperty.call(t, 'student_level')) continue;
                    const raw = t?.student_id ? String(t.student_id).trim() : '';
                    if (!raw || raw === 'Empty' || raw === 'Missing' || raw === 'Missing ID' || /^dip\d+/i.test(raw)) continue;
                    if (!this.lookupStudentBySid(raw)) legacyRows.push(t);
                }
                if (legacyRows.length > 0) {
                    if (btn) btn.innerHTML = `<i data-lucide="loader" class="spin"></i> Resolving student levels...`;
                    await this.ensureStudentLevelsForRows(legacyRows);
                }
            }

            if (btn) {
                btn.innerHTML = `<i data-lucide="loader" class="spin"></i> Building ${isCsv ? 'CSV' : 'Excel'} (${allData.length.toLocaleString()})...`;
                setButtonProgress(btn, 0.93);
            }
            await new Promise(r => setTimeout(r, 0));

            const len = allData.length;
            const rowRecords = new Array(len);
            for (let i = 0; i < len; i++) {
                const t = allData[i];
                rowRecords[i] = {
                    reference_number: t.reference_number || '',
                    payment_date: toDateOnly(t.payment_date),
                    student_id: t.student_id || '',
                    student_level: wantsLevel ? formatStudentLevelTag(this.getTransactionStudentLevel(t)) : '',
                    customer_mobile: t.customer_mobile || '',
                    total_amount: t.total_amount,
                    net_amount: t.net_amount,
                    fawry_fees: t.fawry_fees,
                    payment_status: t.payment_status || '',
                    item_name: t.item_name || '',
                    item_price: t.item_price,
                    mapping: t.mapping || '',
                    second_mapping: t.second_mapping || '',
                    is_settled: t.is_settled ? 'Yes' : 'No',
                    settlement_batch: t.settlement_batch || '',
                    merchant_name: t.merchant_name || '',
                    bank: t.bank || '',
                    check_column: t.check_column || '',
                    id_status: t.id_status || '',
                    customer_email: t.customer_email || '',
                    customer_national_id: t.customer_national_id || '',
                    erp_batch_number: t.erp_batch_number || '',
                    erp_voucher: t.erp_voucher || '',
                    file_name: t.file_name || ''
                };
            }

            const res = await downloadExportFile({
                scope: 'transactions',
                template: { ...tpl, columns: selectedCols, format: isCsv ? 'csv' : 'xlsx' },
                rowRecords,
                rawDateGetter: (i) => allData[i]?.payment_date
            });
            setButtonProgress(btn, 1);
            Toast.show(`Exported ${res.count.toLocaleString()} transactions (${res.columnCount} cols · ${res.format.toUpperCase()})`, 'success');
        } catch (err) {
            exportFailed = true;
            Toast.show('Export failed: ' + err.message, 'error');
        } finally {
            if (btn) {
                clearButtonProgress(btn, { flash: !exportFailed });
                btn.innerHTML = originalText;
                btn.disabled = false;
                if (window.lucide) lucide.createIcons({ root: btn });
            }
        }
    }

    async exportMappingsList(templateOverride = null) {
        try {
            const tpl = templateOverride || this.getActiveExportTemplate('mappings');
            if (tpl?.format !== 'csv') await ensureXlsx();
            const allData = (this.allMappingsData && this.allMappingsData.length > 0)
                ? this.allMappingsData
                : await fetchAll('item_mappings', '*', null, 'item_name');

            if (allData.length === 0) return Toast.show('No mappings to export.', 'warning');

            const rowRecords = allData.map(m => ({
                item_name: m.item_name || '',
                adjusted_item_name: m.adjusted_item_name || '',
                mapping: m.mapping || '',
                second_mapping: m.second_mapping || ''
            }));

            const res = await downloadExportFile({ scope: 'mappings', template: tpl, rowRecords });
            Toast.show(`Exported ${res.count.toLocaleString()} mappings (${res.columnCount} cols · ${res.format.toUpperCase()})`, 'success');
        } catch (err) {
            Toast.show('Export failed: ' + err.message, 'error');
        }
    }

    async exportFixesList(templateOverride = null) {
        try {
            const tpl = templateOverride || this.getActiveExportTemplate('fixes');
            if (tpl?.format !== 'csv') await ensureXlsx();
            const allData = (this.allFixesData && this.allFixesData.length > 0)
                ? this.allFixesData
                : await fetchAll('manual_fixes', '*', null, 'reference_number');

            if (allData.length === 0) return Toast.show('No fixes to export.', 'warning');

            const rowRecords = allData.map(f => ({
                reference_number: f.reference_number || '',
                correct_id: f.correct_id || '',
                item_name: f.item_name || '',
                mapping: f.mapping || '',
                second_mapping: f.second_mapping || ''
            }));

            const res = await downloadExportFile({ scope: 'fixes', template: tpl, rowRecords });
            Toast.show(`Exported ${res.count.toLocaleString()} fixes (${res.columnCount} cols · ${res.format.toUpperCase()})`, 'success');
        } catch (err) {
            Toast.show('Export failed: ' + err.message, 'error');
        }
    }

    getTransactionsFilterKey() {
        const dateFrom = document.getElementById('filter-date-from')?.value || '';
        const dateTo = document.getElementById('filter-date-to')?.value || '';
        const search = document.getElementById('search-input')?.value?.trim() || '';
        return JSON.stringify([dateFrom, dateTo, search, this.txQuickFilter || 'all', this.headerFilters?.transactions || {}]);
    }

    async loadTransactions() {
        if (this.applyPinnedTransactionPresetIfAny()) return;
        this.renderFilterChips('transactions');
        const requestId = (this.txRequestId = (this.txRequestId || 0) + 1);
        const tbody = document.getElementById('transactions-body');
        tbody.innerHTML = Array(5).fill('<tr class="skeleton-row">' + '<td><div class="skeleton-cell" style="width:80%"></div></td>'.repeat(11) + '</tr>').join('');

        const filterKey = this.getTransactionsFilterKey();
        const reuseCount = this.currentPage > 1 && this._txCountCache?.key === filterKey && typeof this._txCountCache.count === 'number'
            && this._txCountCache.sums != null;
        const txCols = 'id, reference_number, payment_date, student_id, original_student_id, student_level, customer_mobile, customer_email, customer_national_id, total_amount, net_amount, fawry_fees, payment_status, item_name, item_price, mapping, second_mapping, merchant_name, bank, check_column, file_name, id_status, is_settled, settlement_batch, erp_batch_number, erp_voucher';

        let query = this.applyTransactionFiltersToQuery(
            supabase.from('transactions').select(txCols, reuseCount ? {} : { count: 'exact', sum: ['item_price'] })
        );

        const fromRange = (this.currentPage - 1) * this.pageSize;
        const toRange = fromRange + this.pageSize - 1;
        const sortCol = this.txSortCol || 'payment_date';
        const sortAsc = Boolean(this.txSortAsc);

        const { data, count: fetchedCount, sums: fetchedSums, error } = await query
            .order(sortCol, { ascending: sortAsc })
            .order('id', { ascending: sortAsc })
            .range(fromRange, toRange);

        if (!error && Array.isArray(data) && data.length > 0) {
            const legacyRows = data.filter(r => r && !Object.prototype.hasOwnProperty.call(r, 'student_level'));
            if (legacyRows.length > 0) {
                await this.ensureStudentLevelsForRows(legacyRows);
            }
        }

        // A newer request was started while this one was running – ignore this (stale) result
        if (requestId !== this.txRequestId) return;

        const totalCount = reuseCount ? this._txCountCache.count : fetchedCount;
        const filterSums = reuseCount ? this._txCountCache.sums : fetchedSums;
        if (!error && typeof totalCount === 'number') {
            this._txCountCache = { key: filterKey, count: totalCount, sums: filterSums || null };
        }
        if (!error) this.markTabLoaded('transactions');

        const totalPages = totalCount ? Math.ceil(totalCount / this.pageSize) : 1;
        this.txTotalPages = totalPages;

        // Update pagination UI
        document.getElementById('page-info').innerText = totalCount 
            ? `Page ${this.currentPage} of ${totalPages} (${totalCount.toLocaleString()} records)` 
            : `Page ${this.currentPage}`;
        document.getElementById('btn-prev').disabled = this.currentPage === 1;
        document.getElementById('btn-next').disabled = this.currentPage >= totalPages;
        const jumpInput = document.getElementById('tx-jump-page');
        if (jumpInput) jumpInput.max = String(totalPages);

        // Update Live Summary Bar
        const elCount = document.getElementById('tx-stat-count');
        const elPageAmt = document.getElementById('tx-stat-page-amount');
        const elHealth = document.getElementById('tx-stat-page-health');
        const elFilterAmt = document.getElementById('tx-stat-filter-amount');
        if (elCount) elCount.textContent = (totalCount || 0).toLocaleString();
        if (elFilterAmt) {
            const filterTotal = Number(filterSums?.item_price);
            elFilterAmt.textContent = Number.isFinite(filterTotal) && filterSums ? `EGP ${formatMoney(filterTotal)}` : '—';
        }

        if (error) {
            tbody.innerHTML = `<tr><td colspan="11" style="color: var(--danger);">${escapeHTML(error.message)}</td></tr>`;
            return;
        }

        if (!data || data.length === 0) {
            if (elPageAmt) elPageAmt.textContent = 'EGP 0.00';
            if (elHealth) elHealth.textContent = '0 Valid';
            this.currentPageTransactions = [];
            tbody.innerHTML = '<tr><td colspan="11"><div class="empty-state"><i data-lucide="inbox" style="width:48px;height:48px;opacity:0.5;"></i><h3>No transactions found</h3><p>Try adjusting your filters or go to Import CSV to add data.</p></div></td></tr>';
            this.updateTxBulkSelectionUI();
            renderIcons(tbody);
            return;
        }

        const pageAmount = data.reduce((sum, r) => sum + (parseFloat(r.item_price || 0) || 0), 0);
        const pageValidCount = data.filter(r => getEffectiveIdStatus(r) === 'Valid').length;
        const pageExemptCount = data.filter(r => getEffectiveIdStatus(r) === 'Exempt').length;
        const pageIssueCount = data.filter(r => !isNonInvalidTransaction(r)).length;
        if (elPageAmt) elPageAmt.textContent = `EGP ${formatMoney(pageAmount)}`;
        if (elHealth) {
            const parts = [`<span style="color: var(--success);">${pageValidCount} Valid</span>`];
            if (pageExemptCount > 0) {
                parts.push(`<span style="color: var(--text-muted);">${pageExemptCount} Exempt</span>`);
            }
            if (pageIssueCount > 0) {
                parts.push(`<span style="color: var(--danger);">${pageIssueCount} Issue${pageIssueCount === 1 ? '' : 's'}</span>`);
            }
            elHealth.innerHTML = parts.join(' &bull; ');
        }

        this.currentPageTransactions = data;

        tbody.innerHTML = data.map((t, idx) => {
            const { statusClass, statusText, shortStatus } = formatIdStatusMeta(t, { defaultStatus: '' });
            const statusTooltip = statusClass === 'exempt'
                ? 'Exempt from standard tuition Student ID rules (Dip & Workshop)'
                : statusText;

            const origItem = normalizeItemName(originalItemName(t)) || normalizeItemName(t.item_name) || '';
            const canEditRules = this.hasRole('accountant');
            const mappingCell = t.mapping
                ? escapeHTML(t.mapping)
                : (origItem && canEditRules
                    ? `<button type="button" class="btn btn-outline btn-sm" data-quick-map-item="${escapeHTML(origItem)}" title="Map '${escapeHTML(origItem)}'" style="padding: 0.12rem 0.45rem; font-size: 0.72rem; color: var(--warning); border-color: rgba(245, 158, 11, 0.4);">+ Map</button>`
                    : '-');

            const stuLevelBadge = this.renderStudentLevelBadge(this.getTransactionStudentLevel(t));

            const refVal = String(t.reference_number || '').trim();
            const sidVal = String(t.student_id || '').trim();
            const rowSelected = this.selectedTransactionsMap?.has(String(t.id));
            return `
                <tr data-tx-row-idx="${idx}" style="cursor: pointer;" title="Click to inspect transaction details">
                    <td style="text-align: center;">
                        <input type="checkbox" class="tx-row-checkbox" data-tx-id="${escapeHTML(t.id)}" data-tx-row-idx="${idx}" ${rowSelected ? 'checked' : ''} aria-label="Select transaction ${escapeHTML(t.reference_number)}">
                    </td>
                    <td style="white-space: nowrap;"><strong>${escapeHTML(t.reference_number)}</strong>${refVal ? `<button type="button" class="inline-copy-btn" data-copy-text="${escapeHTML(refVal)}" data-copy-label="Reference" title="Copy Reference Number">${inlineIcon('copy', 12)}</button>` : ''}</td>
                    <td style="white-space: nowrap;">${escapeHTML(toDateOnly(t.payment_date))}</td>
                    <td style="white-space: normal; word-wrap: break-word; max-width: 165px; font-size: 0.85rem; line-height: 1.3;"><strong>${escapeHTML(t.student_id)}</strong>${sidVal ? `<button type="button" class="inline-copy-btn" data-copy-text="${escapeHTML(sidVal)}" data-copy-label="Student ID" title="Copy Student ID">${inlineIcon('copy', 12)}</button>` : ''}${stuLevelBadge}</td>
                    <td style="white-space: nowrap;">EGP ${formatMoney(t.item_price)}</td>
                    <td style="white-space: normal; word-wrap: break-word; max-width: 200px; font-size: 0.8rem; line-height: 1.3;">${escapeHTML(t.item_name)}</td>
                    <td style="white-space: nowrap;">${mappingCell}</td>
                    <td style="white-space: nowrap;">${escapeHTML(t.second_mapping) || '-'}</td>
                    <td style="white-space: nowrap;">${escapeHTML(t.bank)}</td>
                    <td>
                        <div style="display: inline-flex; align-items: center; gap: 0.35rem;">
                            <span class="badge ${statusClass}" title="${escapeHTML(statusTooltip)}">${escapeHTML(shortStatus)}</span>
                            ${canEditRules ? `<button type="button" class="tx-quick-fix-btn ${statusClass}" data-quick-fix-ref="${escapeHTML(t.reference_number)}" title="Add / Edit Manual Fix for ${escapeHTML(t.reference_number)}">
                                ${inlineIcon('wrench', 13)}
                            </button>` : ''}
                        </div>
                    </td>
                    <td>${t.is_settled ? '<span class="badge" style="background:#3b82f6;color:white;padding:0.2rem 0.4rem;font-size:0.7rem;">Yes</span>' : '<span style="color:var(--text-muted);font-size:0.8rem;">No</span>'}</td>
                </tr>
            `;
        }).join('');

        if (!tbody.dataset.delegatedBound) {
            tbody.dataset.delegatedBound = '1';
            tbody.addEventListener('click', (e) => {
                const copyBtn = e.target.closest('[data-copy-text]');
                if (copyBtn) {
                    e.stopPropagation();
                    this.copyTextWithToast(copyBtn.getAttribute('data-copy-text'), copyBtn.getAttribute('data-copy-label') || 'Value', copyBtn);
                    return;
                }
                const fixBtn = e.target.closest('[data-quick-fix-ref]');
                if (fixBtn) {
                    e.stopPropagation();
                    this.openQuickFixForRef(fixBtn.getAttribute('data-quick-fix-ref'));
                    return;
                }
                const mapBtn = e.target.closest('[data-quick-map-item]');
                if (mapBtn) {
                    e.stopPropagation();
                    this.openQuickMapForItem(mapBtn.getAttribute('data-quick-map-item'));
                    return;
                }
                if (e.target.closest('button, a, input')) return;
                const row = e.target.closest('tr[data-tx-row-idx]');
                if (row) {
                    const idx = parseInt(row.getAttribute('data-tx-row-idx'), 10);
                    const tx = (this.currentPageTransactions || [])[idx];
                    if (tx) this.openTransactionDetailsModal(tx, { list: this.currentPageTransactions, index: idx });
                }
            });
            tbody.addEventListener('change', (e) => {
                const cb = e.target.closest('.tx-row-checkbox');
                if (!cb) return;
                const idx = parseInt(cb.getAttribute('data-tx-row-idx'), 10);
                const tx = (this.currentPageTransactions || [])[idx];
                if (!tx || tx.id == null) return;
                const key = String(tx.id);
                if (cb.checked) this.selectedTransactionsMap.set(key, tx);
                else this.selectedTransactionsMap.delete(key);
                this.updateTxBulkSelectionUI();
            });
        }

        this.updateTxBulkSelectionUI();
        renderIcons(tbody);
    }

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
    }

    computeSelectedTransactionsSum() {
        let sum = 0;
        if (this.selectedTransactionsMap && this.selectedTransactionsMap.size > 0) {
            for (const tx of this.selectedTransactionsMap.values()) {
                sum += Number(tx?.item_price || 0) || 0;
            }
        }
        return Math.round(sum * 100) / 100;
    }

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
    }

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
    }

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
    }

    async openQuickMapForItem(rawItemName) {
        const cleanName = normalizeItemName(rawItemName);
        if (!cleanName) return;
        try {
            if (!this.allMappingsData) {
                this.allMappingsData = await fetchAll('item_mappings', '*', null, 'item_name');
            }
            this.updateMappingsStatsAndDropdowns(this.allMappingsData);
        } catch (_e) {
            // ignore
        }
        const conflict = this.findConflictingMapping(cleanName, null);
        if (conflict) {
            this.openMappingModalForEdit(conflict.rule);
            Toast.show(`Loaded existing mapping for "${conflict.rule.item_name}"`, 'info');
        } else {
            this.resetMappingModal('Add Mapping');
            document.getElementById('map-original').value = cleanName;
            document.getElementById('modal-mapping').classList.remove('hidden');
            document.getElementById('map-original').dispatchEvent(new Event('input'));
            setTimeout(() => document.getElementById('map-category')?.focus(), 50);
        }
    }

    bindTxDrawerNav(navCtx = null) {
        const btnPrev = document.getElementById('btn-tx-detail-prev');
        const btnNext = document.getElementById('btn-tx-detail-next');
        const posEl = document.getElementById('tx-detail-position');
        const hasList = navCtx && Array.isArray(navCtx.list) && navCtx.list.length > 1 && Number.isInteger(navCtx.index);
        if (!hasList) {
            btnPrev?.classList.add('hidden');
            btnNext?.classList.add('hidden');
            if (posEl) posEl.textContent = '';
            this._txDrawerNav = null;
            return;
        }
        this._txDrawerNav = navCtx;
        const { list, index } = navCtx;
        btnPrev?.classList.remove('hidden');
        btnNext?.classList.remove('hidden');
        if (btnPrev) {
            btnPrev.disabled = index <= 0;
            btnPrev.onclick = () => {
                if (index > 0) this.openTransactionDetailsModal(list[index - 1], { list, index: index - 1 });
            };
        }
        if (btnNext) {
            btnNext.disabled = index >= list.length - 1;
            btnNext.onclick = () => {
                if (index < list.length - 1) this.openTransactionDetailsModal(list[index + 1], { list, index: index + 1 });
            };
        }
        if (posEl) posEl.textContent = `${index + 1} / ${list.length}`;

        if (!this._txDrawerKeyBound && typeof document !== 'undefined') {
            this._txDrawerKeyBound = true;
            document.addEventListener('keydown', (e) => {
                const modal = document.getElementById('modal-tx-details');
                if (!modal || modal.classList.contains('hidden') || !this._txDrawerNav) return;
                const tag = (e.target?.tagName || '').toLowerCase();
                if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
                if (e.key === 'ArrowUp' || e.key === '[') {
                    const prev = document.getElementById('btn-tx-detail-prev');
                    if (prev && !prev.disabled) { e.preventDefault(); prev.click(); }
                } else if (e.key === 'ArrowDown' || e.key === ']') {
                    const next = document.getElementById('btn-tx-detail-next');
                    if (next && !next.disabled) { e.preventDefault(); next.click(); }
                }
            });
        }
    }

    async openTransactionDetailsModal(txOrRef, navCtx = null) {
        if (txOrRef && typeof txOrRef === 'object' && isSameDaySettlementBank(txOrRef)) {
            return this.openForeignTransactionDetailsModal(txOrRef, navCtx);
        }
        const modal = document.getElementById('modal-tx-details');
        const body = document.getElementById('modal-tx-details-body');
        if (!modal || !body || !txOrRef) return;
        this.bindTxDrawerNav(navCtx);

        let tx = txOrRef;
        let siblingItems = [];
        if (typeof txOrRef === 'string' || typeof txOrRef === 'number') {
            const refStr = String(txOrRef).trim();
            body.innerHTML = `<div class="text-center" style="padding: 2rem; color: var(--text-muted);"><i data-lucide="loader" class="spin"></i> Loading transaction ${escapeHTML(refStr)}...</div>`;
            modal.classList.remove('hidden');
            if (window.lucide) lucide.createIcons({ root: body });
            try {
                const { data: rows, error } = await supabase
                    .from('transactions')
                    .select('*')
                    .eq('reference_number', refStr)
                    .order('id', { ascending: true });
                if (error) throw error;
                let rowsList = Array.isArray(rows) ? rows : [];
                let fromArchive = false;
                if (rowsList.length === 0) {
                    try {
                        const { data: archRows } = await supabase
                            .from('transactions_archive')
                            .select('*')
                            .eq('reference_number', refStr)
                            .order('id', { ascending: true });
                        if (Array.isArray(archRows) && archRows.length > 0) {
                            rowsList = archRows.map(r => ({ ...r, _isArchived: true }));
                            fromArchive = true;
                        }
                    } catch (_archErr) {
                        // ignore if transactions_archive table absent
                    }
                }
                if (rowsList.length === 0) {
                    // Fallback to Foreign Transactions (NuMisrUsd5) when ref isn't in Fawry transactions
                    const localFx = (this.foreignTransactions || []).find(r => String(r.reference_number || '').trim() === refStr);
                    if (localFx) {
                        return this.openForeignTransactionDetailsModal(this.normalizeForeignTransactionRow(localFx));
                    }
                    try {
                        const { data: fxRows } = await supabase
                            .from('foreign_transactions')
                            .select('*')
                            .eq('reference_number', refStr)
                            .limit(1);
                        if (fxRows && fxRows.length > 0) {
                            return this.openForeignTransactionDetailsModal(this.normalizeForeignTransactionRow(fxRows[0]));
                        }
                    } catch (_e) {
                        // ignore if foreign_transactions table not created
                    }
                    body.innerHTML = `<div class="text-center" style="padding: 2rem; color: var(--danger);">No transaction found with reference number <strong>${escapeHTML(refStr)}</strong>.</div>`;
                    return;
                }
                tx = fromArchive ? { ...rowsList[0], _isArchived: true } : rowsList[0];
                if (rowsList.length > 1) siblingItems = rowsList;
            } catch (err) {
                body.innerHTML = `<div class="text-center" style="padding: 2rem; color: var(--danger);">Error loading transaction: ${escapeHTML(err.message)}</div>`;
                return;
            }
        }

        const origItem = normalizeItemName(originalItemName(tx)) || normalizeItemName(tx.item_name) || '-';
        const { statusClass, statusText } = formatIdStatusMeta(tx, { defaultStatus: 'Unknown' });
        const multiItemSummaryHtml = siblingItems.length > 1
            ? `<div style="grid-column: 1 / -1; margin-top: 0.35rem; padding: 0.45rem 0.65rem; border-radius: 6px; background: rgba(56, 189, 248, 0.08); border: 1px solid rgba(56, 189, 248, 0.25); font-size: 0.8rem;">
                <strong>Order Contains ${siblingItems.length} Items:</strong>
                ${siblingItems.map(r => `${escapeHTML(r.item_name || '-')} (EGP ${formatMoney(r.item_price)})`).join(' &bull; ')}
               </div>`
            : '';

        body.innerHTML = `
            <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 0.5rem; padding: 0.75rem 1rem; border-radius: 8px; background: var(--bg-subtle); border: 1px solid var(--border-color);">
                <div style="display: flex; align-items: center; gap: 0.5rem;">
                    <span style="color: var(--text-muted); font-size: 0.82rem;">Reference:</span>
                    <strong style="font-size: 1.05rem;">${escapeHTML(tx.reference_number || '-')}</strong>
                    <button type="button" class="btn btn-outline btn-sm" id="btn-tx-detail-copy-ref" style="padding: 0.12rem 0.45rem; font-size: 0.72rem;">Copy</button>
                </div>
                <div style="display: flex; align-items: center; gap: 0.5rem;">
                    <span class="badge ${statusClass}">${escapeHTML(statusText)}</span>
                    ${tx.is_settled ? '<span class="badge" style="background:#3b82f6;color:white;">Settled</span>' : '<span class="badge" style="background:rgba(148,163,184,0.2);color:var(--text-muted);">Unsettled</span>'}
                    ${tx._isArchived ? '<span class="badge" style="background:rgba(245,158,11,0.16);color:#d97706;">Archived</span>' : ''}
                </div>
            </div>

            <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 0.85rem;">
                <div class="glass-card" style="padding: 0.85rem; margin: 0;">
                    <h4 style="margin: 0 0 0.5rem 0; font-size: 0.82rem; color: var(--text-muted); text-transform: uppercase;">Student &amp; Customer</h4>
                    <div style="font-size: 0.85rem; display: flex; flex-direction: column; gap: 0.3rem;">
                        <div>Student ID: <strong>${escapeHTML(tx.student_id || 'Empty')}</strong>${this.renderStudentLevelBadge(this.getTransactionStudentLevel(tx))}</div>
                        <div id="tx-detail-student-lookup" style="color: var(--text-muted); font-size: 0.8rem;">Looking up Student Master...</div>
                        <div id="tx-detail-ar-360" class="tx-detail-ar-360"></div>
                        <div>Customer Mobile: <strong>${escapeHTML(tx.customer_mobile || '-')}</strong></div>
                        ${tx.customer_email ? `<div>Customer Email: <strong style="word-break: break-all;">${escapeHTML(tx.customer_email)}</strong></div>` : ''}
                        ${tx.customer_national_id ? `<div>National ID: <strong style="font-family: monospace;">${escapeHTML(tx.customer_national_id)}</strong></div>` : ''}
                        <div>Payment Date: <strong>${escapeHTML(toDateOnly(tx.payment_date) || '-')}</strong></div>
                    </div>
                </div>

                <div class="glass-card" style="padding: 0.85rem; margin: 0;">
                    <h4 style="margin: 0 0 0.5rem 0; font-size: 0.82rem; color: var(--text-muted); text-transform: uppercase;">Financial Breakdown</h4>
                    <div style="font-size: 0.85rem; display: flex; flex-direction: column; gap: 0.3rem;">
                        <div>Item Price: <strong style="color: var(--primary);">EGP ${formatMoney(tx.item_price)}</strong></div>
                        <div>Fawry Fees: <strong>EGP ${formatMoney(tx.fawry_fees)}</strong></div>
                        <div>Net Amount: <strong>EGP ${formatMoney(tx.net_amount)}</strong></div>
                        <div>Total Plus Fees: <strong>EGP ${formatMoney(tx.total_amount)}</strong></div>
                    </div>
                </div>
            </div>

            <div class="glass-card" style="padding: 0.85rem; margin: 0;">
                <h4 style="margin: 0 0 0.5rem 0; font-size: 0.82rem; color: var(--text-muted); text-transform: uppercase;">Item, Mapping &amp; Settlement</h4>
                <div style="font-size: 0.85rem; display: grid; grid-template-columns: 1fr 1fr; gap: 0.4rem 1rem;">
                    <div style="grid-column: 1 / -1;">Current Item Name: <strong>${escapeHTML(tx.item_name || '-')}</strong></div>
                    <div style="grid-column: 1 / -1; color: var(--text-muted); font-size: 0.8rem;">Original Fawry Item: <strong>${escapeHTML(origItem)}</strong></div>
                    <div>Mapping: <strong>${escapeHTML(tx.mapping || '-')}</strong></div>
                    <div>2nd Mapping: <strong>${escapeHTML(tx.second_mapping || '-')}</strong></div>
                    <div>Bank: <strong>${escapeHTML(tx.bank || '-')}</strong></div>
                    <div>Merchant: <strong>${escapeHTML(tx.merchant_name || '-')}</strong></div>
                    <div>Settlement Batch: <strong>${escapeHTML(tx.settlement_batch || '-')}</strong></div>
                    <div>ERP Batch: <strong>${escapeHTML(tx.erp_batch_number || '-')}</strong></div>
                    ${this.hasArAccess() ? `<div style="grid-column: 1 / -1;">Finance A/R: <span id="tx-detail-ar-posting" data-ar-post-ref="${escapeHTML(String(tx.reference_number || '').trim())}">${this.renderArPostingChipHtml(this.getCachedArPosting(String(tx.reference_number || '').trim()), tx, { long: true })}</span></div>` : ''}
                    ${multiItemSummaryHtml}
                </div>
            </div>

            <div style="display: flex; justify-content: flex-end; gap: 0.65rem; flex-wrap: wrap;">
                <button type="button" class="btn btn-outline" id="btn-tx-detail-copy-followup">
                    <i data-lucide="message-square-text" style="width: 14px; height: 14px;"></i> Copy Follow-up
                </button>
                ${!tx._isArchived && this.hasRole('accountant') ? `
                <button type="button" class="btn btn-outline" id="btn-tx-detail-map">
                    <i data-lucide="layers" style="width: 14px; height: 14px;"></i> Map Item
                </button>
                <button type="button" class="btn btn-primary" id="btn-tx-detail-fix">
                    <i data-lucide="wrench" style="width: 14px; height: 14px;"></i> Manual Fix
                </button>` : ''}
                <button type="button" class="btn btn-outline" id="btn-tx-detail-close">Close</button>
            </div>
        `;

        modal.classList.remove('hidden');
        if (window.lucide) lucide.createIcons({ root: body });

        document.getElementById('btn-tx-detail-close')?.addEventListener('click', () => {
            modal.classList.add('hidden');
        });

        document.getElementById('btn-tx-detail-copy-ref')?.addEventListener('click', () => {
            if (navigator.clipboard && tx.reference_number) {
                navigator.clipboard.writeText(String(tx.reference_number));
                Toast.show(`Copied Reference "${tx.reference_number}"`, 'success');
            }
        });

        document.getElementById('btn-tx-detail-copy-followup')?.addEventListener('click', () => {
            const msg = buildFollowUpMessage(tx, { type: 'fawry' });
            this.copyTextWithToast(msg, 'Follow-up message');
        });

        document.getElementById('btn-tx-detail-fix')?.addEventListener('click', () => {
            modal.classList.add('hidden');
            this.openQuickFixForRef(tx.reference_number);
        });

        document.getElementById('btn-tx-detail-map')?.addEventListener('click', () => {
            modal.classList.add('hidden');
            this.openQuickMapForItem(origItem);
        });

        // Live Student Master lookup
        const lookupEl = document.getElementById('tx-detail-student-lookup');
        if (lookupEl) {
            if (!tx.student_id || tx.student_id === 'Empty') {
                lookupEl.textContent = 'No Student ID on transaction';
            } else {
                const cachedSt = this.lookupStudentBySid(tx.student_id);
                if (cachedSt) {
                    const colProg = [cachedSt.college, cachedSt.program].filter(Boolean).join(' • ');
                    const lvlBadge = this.renderStudentLevelBadge(getStudentProgramLevel(cachedSt));
                    lookupEl.innerHTML = `<span style="color: var(--success);">Student: <strong>${escapeHTML(cachedSt.full_name || cachedSt.arabic_name || 'N/A')}</strong>${lvlBadge}${colProg ? ` (${escapeHTML(colProg)})` : ''}</span>`;
                } else {
                    try {
                        const { data: st } = await supabase
                            .from('student_master')
                            .select('full_name, college, program, level')
                            .eq('student_id', String(tx.student_id).trim())
                            .maybeSingle();
                        if (st) {
                            const colProg = [st.college, st.program].filter(Boolean).join(' • ');
                            const lvlBadge = this.renderStudentLevelBadge(getStudentProgramLevel(st));
                            lookupEl.innerHTML = `<span style="color: var(--success);">Student: <strong>${escapeHTML(st.full_name || 'N/A')}</strong>${lvlBadge}${colProg ? ` (${escapeHTML(colProg)})` : ''}</span>`;
                        } else {
                            lookupEl.textContent = 'Student ID not found in Student Master';
                        }
                    } catch (_e) {
                        lookupEl.textContent = '';
                    }
                }
            }
        }

        if (document.getElementById('tx-detail-ar-360')) {
            this.mountStudentAr360('tx-detail-ar-360', tx.student_id, { compact: true });
        }
        const postingEl = document.getElementById('tx-detail-ar-posting');
        if (postingEl) {
            const ref = String(tx.reference_number || '').trim();
            void this.fetchArPostingStatus([ref]).then(() => {
                const live = document.getElementById('tx-detail-ar-posting');
                if (!live || live.dataset.arPostRef !== ref) return;
                live.innerHTML = this.renderArPostingChipHtml(this.getCachedArPosting(ref), tx, { long: true });
                live.querySelector('[data-ar-open]')?.addEventListener('click', (ev) => {
                    this.switchToArApp(ev.currentTarget.getAttribute('data-ar-open'));
                });
            });
        }
    }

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
                    this.invalidateDistinctCache();
                    const skipped = ids.length - deleted;
                    Toast.show(skipped > 0
                        ? `Deleted ${deleted} duplicate transaction(s); ${skipped} kept because they are settled, recorded in ERP or already gone.`
                        : `Successfully deleted ${deleted} duplicate transactions.`, skipped > 0 ? 'warning' : 'success');
                    document.getElementById('modal-detect-duplicates').classList.add('hidden');
                    window.duplicateIdsToDelete = [];
                    if (this.loadTransactions) this.loadTransactions();
                } catch(err) {
                    Toast.show(`Error deleting: ${err.message}${deleted > 0 ? ` (${deleted} duplicate(s) were already deleted before the error)` : ''}`, 'error');
                    if (deleted > 0) this.invalidateDistinctCache();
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

                    this.invalidateDistinctCache();
                    const deletedCount = deletedRows ? deletedRows.length : 0;
                    Toast.show(keptCount > 0
                        ? `Reverted ${fileName}: deleted ${deletedCount}, kept ${keptCount} settled/ERP-recorded transaction(s).`
                        : `Successfully reverted ${fileName} (${deletedCount} transactions deleted)`, keptCount > 0 ? 'warning' : 'success');
                    this.loadHistory();
                    this.loadDashboard();
                    this.loadTransactions();
                } catch (err) {
                    Toast.show('Error reverting batch: ' + err.message, 'error');
                    btn.innerHTML = '<i data-lucide="rotate-ccw"></i> Revert';
                    btn.disabled = false;
                    renderIcons(btn);
                }
            });
        }
    }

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
    }
    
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
            
        } catch(err) {
            Toast.show('Error: ' + err.message, 'error');
        } finally {
            btn.innerHTML = originalText;
            btn.disabled = false;
            renderIcons(btn);
        }
    }

    renderFilterChips(table) {
        const containerId = table === 'transactions' ? 'transactions-filter-chips' : 'automatch-filter-chips';
        const container = document.getElementById(containerId);
        if (!container) return;

        const filters = this.headerFilters[table] || {};
        const entries = Object.entries(filters).filter(([_col, vals]) => Array.isArray(vals) && vals.length > 0);

        if (entries.length === 0) {
            container.innerHTML = '';
            container.style.display = 'none';
            return;
        }

        container.style.display = 'flex';

        const labelMap = {
            reference_number: 'Ref',
            payment_date: 'Date',
            student_id: 'Student ID',
            item_price: 'Price',
            item_name: 'Item',
            mapping: 'Mapping',
            second_mapping: '2nd Mapping',
            bank: 'Bank',
            id_status: 'ID Status',
            is_settled: 'Settled',
            proposed_fix: 'Match'
        };

        const chipsHtml = entries.map(([col, vals]) => {
            const label = labelMap[col] || col.replace(/_/g, ' ');
            const valStr = vals.length > 2 ? `${vals.slice(0, 2).join(', ')} +${vals.length - 2}` : vals.join(', ');
            return `
                <span class="filter-chip">
                    <span><strong>${escapeHTML(label)}:</strong> ${escapeHTML(valStr)}</span>
                    <button type="button" class="btn-remove-chip" data-table="${table}" data-column="${col}" title="Remove filter">&times;</button>
                </span>
            `;
        }).join('');

        const clearAllHtml = `
            <button type="button" class="btn btn-outline" id="btn-clear-all-${table}-chips" style="padding: 0.15rem 0.55rem; font-size: 0.75rem; border-radius: 9999px; height: auto;">
                Clear All
            </button>
        `;

        container.innerHTML = chipsHtml + clearAllHtml;

        container.querySelectorAll('.btn-remove-chip').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const col = btn.getAttribute('data-column');
                delete this.headerFilters[table][col];
                const icon = document.querySelector(`.th-filter-wrapper[data-table="${table}"][data-column="${col}"] .header-filter-icon`);
                if (icon) icon.classList.remove('active');
                this.renderFilterChips(table);
                if (table === 'transactions') {
                    this.currentPage = 1;
                    this.loadTransactions();
                } else if (this.automatchProposals && this.automatchProposals.length > 0) {
                    this.automatchPage = 1;
                    this.renderAutoMatcherPage();
                } else {
                    this.runAutoMatcher();
                }
            });
        });

        container.querySelector(`#btn-clear-all-${table}-chips`)?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.headerFilters[table] = {};
            document.querySelectorAll(`[data-table="${table}"] .header-filter-icon`).forEach(icon => icon.classList.remove('active'));
            this.renderFilterChips(table);
            if (table === 'transactions') {
                this.currentPage = 1;
                this.loadTransactions();
            } else if (this.automatchProposals && this.automatchProposals.length > 0) {
                this.automatchPage = 1;
                this.renderAutoMatcherPage();
            } else {
                this.runAutoMatcher();
            }
        });
    }

    updateSidebarBadges({ force = false } = {}) {
        clearTimeout(this._badgeUpdateTimer);
        if (typeof document !== 'undefined' && document.hidden && !force) {
            return;
        }
        const badge = document.getElementById('sidebar-automatch-badge');
        const applyBadgeCount = (count) => {
            if (!badge || typeof count !== 'number' || !Number.isFinite(count)) return;
            if (count > 0) {
                badge.textContent = count > 999 ? '999+' : count;
                badge.style.display = 'inline-flex';
            } else {
                badge.style.display = 'none';
            }
        };

        if (!force && this._badgeCache && (Date.now() - this._badgeCache.ts < 60000)) {
            applyBadgeCount(this._badgeCache.count);
            return;
        }

        const delayMs = force ? 0 : 250;
        this._badgeUpdateTimer = setTimeout(async () => {
            const targetBadge = document.getElementById('sidebar-automatch-badge');
            if (!targetBadge) return;
            try {
                let count = null;
                if (typeof supabase.rpc === 'function') {
                    const { data: rpcCount, error: rpcErr } = await supabase.rpc('get_unresolved_tx_count');
                    if (!rpcErr && typeof rpcCount === 'number' && Number.isFinite(rpcCount)) {
                        count = Math.max(0, rpcCount);
                    }
                }

                if (count === null) {
                    const [totalRes, exemptRes] = await Promise.all([
                        supabase
                            .from('transactions')
                            .select('*', { count: 'exact', head: true })
                            .neq('id_status', 'Valid'),
                        supabase
                            .from('transactions')
                            .select('*', { count: 'exact', head: true })
                            .neq('id_status', 'Valid')
                            .or(SUPABASE_EXEMPT_OR_FILTER)
                    ]);
                    if (!totalRes.error && totalRes.count !== null && totalRes.count !== undefined) {
                        const exemptCnt = (!exemptRes.error && exemptRes.count) ? exemptRes.count : 0;
                        count = Math.max(0, totalRes.count - exemptCnt);
                    }
                }

                if (count !== null) {
                    this._badgeCache = { count, ts: Date.now() };
                    applyBadgeCount(count);
                }
            } catch (err) {
                console.warn('Could not update sidebar badge:', err);
            }
        }, delayMs);
    }

    initGlobalSearch() {
        const overlay = document.getElementById('global-search-overlay');
        const input = document.getElementById('global-search-input');
        const resultsContainer = document.getElementById('global-search-results');
        if (!overlay || !input || !resultsContainer) return;

        const openSearch = () => {
            overlay.classList.add('active');
            input.value = '';
            resultsContainer.innerHTML = `
                <div style="padding: 1.5rem; text-align: center; color: var(--text-muted); font-size: 0.85rem;">
                    Type at least 2 characters to search across transactions and students.
                </div>
            `;
            setTimeout(() => input.focus(), 50);
        };

        const closeSearch = () => {
            overlay.classList.remove('active');
        };

        document.getElementById('btn-open-global-search')?.addEventListener('click', openSearch);
        document.getElementById('btn-mobile-search')?.addEventListener('click', openSearch);
        document.getElementById('btn-close-global-search')?.addEventListener('click', closeSearch);

        window.addEventListener('keydown', (e) => {
            if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) {
                e.preventDefault();
                if (overlay.classList.contains('active')) {
                    closeSearch();
                } else {
                    openSearch();
                }
            }
        });
        // Escape closes only the search palette, never a modal behind it: handle it in the
        // capture phase (before the shared modal Escape handler) and mark the event consumed.
        window.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape' || !overlay.classList.contains('active')) return;
            e.preventDefault();
            e.stopPropagation();
            e.__spdbEscapeHandled = true;
            closeSearch();
        }, true);

        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) closeSearch();
        });

        let activeResultIdx = -1;
        const updateActiveResult = (nextIdx) => {
            const items = Array.from(resultsContainer.querySelectorAll('.search-result-item'));
            if (items.length === 0) {
                activeResultIdx = -1;
                return;
            }
            activeResultIdx = ((nextIdx % items.length) + items.length) % items.length;
            items.forEach((el, i) => {
                el.classList.toggle('kbd-active', i === activeResultIdx);
                if (i === activeResultIdx && typeof el.scrollIntoView === 'function') {
                    el.scrollIntoView({ block: 'nearest' });
                }
            });
        };

        input.addEventListener('keydown', (e) => {
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                updateActiveResult(activeResultIdx + 1);
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                updateActiveResult(activeResultIdx <= 0 ? resultsContainer.querySelectorAll('.search-result-item').length - 1 : activeResultIdx - 1);
            } else if (e.key === 'Enter') {
                // Only open a result that belongs to the query currently in the box (not stale
                // results from an earlier query still on screen while the new search runs).
                if (resultsContainer.dataset.query !== input.value.trim()) {
                    e.preventDefault();
                    return;
                }
                const items = Array.from(resultsContainer.querySelectorAll('.search-result-item'));
                if (items.length > 0) {
                    e.preventDefault();
                    const target = items[activeResultIdx >= 0 ? activeResultIdx : 0];
                    if (target) target.click();
                }
            }
        });

        let searchTimeout;
        let searchSeq = 0;
        input.addEventListener('input', (e) => {
            activeResultIdx = -1;
            clearTimeout(searchTimeout);
            const query = e.target.value.trim();
            const seq = ++searchSeq; // request sequence guard: only the latest query may render
            delete resultsContainer.dataset.query;
            if (query.length < 2) {
                resultsContainer.innerHTML = `
                    <div style="padding: 1.5rem; text-align: center; color: var(--text-muted); font-size: 0.85rem;">
                        Type at least 2 characters to search across transactions and students.
                    </div>
                `;
                return;
            }

            resultsContainer.innerHTML = `
                <div style="padding: 1rem; text-align: center; color: var(--text-muted); font-size: 0.85rem;">
                    <i data-lucide="loader" class="spin" style="width: 16px; height: 16px; display: inline-block; vertical-align: middle; margin-right: 6px;"></i> Searching...
                </div>
            `;
            if (window.lucide) lucide.createIcons({ root: resultsContainer });

            searchTimeout = setTimeout(async () => {
                try {
                    const cleanQ = sanitizeForFilter(query);
                    if (!cleanQ) return;
                    if (seq !== searchSeq) return;

                    const [txRes, archRes, foreignRes, studentRes] = await Promise.all([
                        supabase.from('transactions')
                            .select('id, reference_number, student_id, item_name, item_price, payment_date')
                            .or(`reference_number.ilike.%${cleanQ}%,student_id.ilike.%${cleanQ}%,item_name.ilike.%${cleanQ}%`)
                            .order('payment_date', { ascending: false })
                            .limit(5),
                        supabase.from('transactions_archive')
                            .select('id, reference_number, student_id, item_name, item_price, payment_date')
                            .or(`reference_number.ilike.%${cleanQ}%,student_id.ilike.%${cleanQ}%,item_name.ilike.%${cleanQ}%`)
                            .order('payment_date', { ascending: false })
                            .limit(5)
                            .then(res => res)
                            .catch(() => ({ data: [] })),
                        supabase.from('foreign_transactions')
                            .select('reference_number, student_id, description, amount, currency, value_date')
                            .or(`reference_number.ilike.%${cleanQ}%,student_id.ilike.%${cleanQ}%,description.ilike.%${cleanQ}%,matched_student_name.ilike.%${cleanQ}%`)
                            .order('value_date', { ascending: false })
                            .limit(5)
                            .then(res => res)
                            .catch(() => ({ data: [] })),
                        supabase.from('student_master')
                            .select('student_id, full_name, college, program, email, personal_email')
                            .or(`student_id.ilike.%${cleanQ}%,full_name.ilike.%${cleanQ}%`)
                            .limit(5)
                    ]);

                    if (seq !== searchSeq) return; // a newer query superseded this one
                    if (txRes?.error || studentRes?.error) {
                        const msg = (txRes?.error || studentRes?.error)?.message || 'Unknown error';
                        resultsContainer.dataset.query = query;
                        resultsContainer.innerHTML = `
                            <div class="global-search-error" role="alert" style="padding: 1.5rem; text-align: center; color: var(--danger); font-size: 0.85rem;">
                                Search failed: ${escapeHTML(msg)}. Please try again.
                            </div>
                        `;
                        return;
                    }

                    const activeTxs = txRes.data || [];
                    const activeTxIds = new Set(activeTxs.map(t => t?.id).filter(v => v !== null && v !== undefined));
                    const archTxs = (Array.isArray(archRes?.data) ? archRes.data : [])
                        .filter(t => t && (t.id === null || t.id === undefined || !activeTxIds.has(t.id)))
                        .map(t => ({ ...t, _isArchived: true }));
                    const txs = [...activeTxs, ...archTxs].slice(0, 8);
                    const cloudFx = Array.isArray(foreignRes?.data) ? foreignRes.data : [];
                    const localFxMatches = (this.foreignTransactions || []).filter(r => {
                        const ql = query.toLowerCase();
                        return String(r.reference_number || '').toLowerCase().includes(ql)
                            || String(r.student_id || '').toLowerCase().includes(ql)
                            || String(r.description || '').toLowerCase().includes(ql)
                            || String(r.matched_student_name || '').toLowerCase().includes(ql);
                    });
                    const fxMap = new Map();
                    localFxMatches.forEach(r => fxMap.set(r.reference_number, r));
                    cloudFx.forEach(r => fxMap.set(r.reference_number, r));
                    const foreignHits = [...fxMap.values()].slice(0, 5);
                    const students = studentRes.data || [];

                    resultsContainer.dataset.query = query;
                    if (txs.length === 0 && foreignHits.length === 0 && students.length === 0) {
                        resultsContainer.innerHTML = `
                            <div style="padding: 1.5rem; text-align: center; color: var(--text-muted); font-size: 0.85rem;">
                                No transactions or students found matching "${escapeHTML(query)}".
                            </div>
                        `;
                        return;
                    }

                    let html = '';
                    if (txs.length > 0) {
                        html += txs.map(tx => `
                            <div class="search-result-item" data-type="${tx._isArchived ? 'archived-tx' : 'tx'}" data-ref="${escapeHTML(tx.reference_number)}">
                                <span class="result-type">${tx._isArchived ? 'ARCHIVED TX' : 'TX'}</span>
                                <div class="result-text">
                                    <strong>${escapeHTML(tx.reference_number)}</strong>
                                    <span style="color: var(--text-muted); font-size: 0.8rem; margin-left: 0.5rem;">
                                        ID: ${escapeHTML(tx.student_id || '-')} &bull; ${escapeHTML(tx.item_name || '-')} &bull; EGP ${formatMoney(tx.item_price)} &bull; ${escapeHTML(toDateOnly(tx.payment_date))}
                                    </span>
                                </div>
                            </div>
                        `).join('');
                    }

                    if (foreignHits.length > 0) {
                        html += foreignHits.map(fx => `
                            <div class="search-result-item" data-type="foreign" data-ref="${escapeHTML(fx.reference_number)}">
                                <span class="result-type" style="color: #f59e0b;">FOREIGN</span>
                                <div class="result-text">
                                    <strong>${escapeHTML(fx.reference_number)}</strong>
                                    <span style="color: var(--text-muted); font-size: 0.8rem; margin-left: 0.5rem;">
                                        ID: ${escapeHTML(fx.student_id || '-')} &bull; ${escapeHTML(fx.description || '-')} &bull; ${escapeHTML(fx.currency || 'USD')} ${formatMoney(fx.amount)} &bull; ${escapeHTML(toDateOnly(fx.value_date))}
                                    </span>
                                </div>
                            </div>
                        `).join('');
                    }

                    if (students.length > 0) {
                        html += students.map(st => `
                            <div class="search-result-item" data-type="student" data-sid="${escapeHTML(st.student_id)}">
                                <span class="result-type" style="color: var(--success, #10b981);">STUDENT</span>
                                <div class="result-text">
                                    <strong>${escapeHTML(st.student_id)}</strong>
                                    <span style="margin-left: 0.5rem;">${escapeHTML(st.full_name || 'N/A')}</span>
                                    ${st.college ? `<span style="color: var(--text-muted); font-size: 0.8rem; margin-left: 0.5rem;">(${escapeHTML(st.college)})</span>` : ''}
                                </div>
                            </div>
                        `).join('');
                    }

                    resultsContainer.innerHTML = html;

                    resultsContainer.querySelectorAll('.search-result-item').forEach(item => {
                        item.addEventListener('click', () => {
                            const type = item.getAttribute('data-type');
                            closeSearch();
                            if (type === 'archived-tx') {
                                const ref = item.getAttribute('data-ref');
                                this.openTransactionDetailsModal(ref);
                            } else if (type === 'tx') {
                                const ref = item.getAttribute('data-ref');
                                const txNav = document.querySelector('.nav-link[data-tab="transactions"]') || document.querySelector('.nav-item[data-view="transactions"]');
                                if (txNav) txNav.click();
                                const searchInp = document.getElementById('search-input');
                                if (searchInp) searchInp.value = ref;
                                this.currentPage = 1;
                                this.loadTransactions();
                            } else if (type === 'foreign') {
                                const ref = item.getAttribute('data-ref');
                                const fxNav = document.querySelector('.nav-link[data-tab="foreign-transactions"]');
                                if (fxNav) fxNav.click();
                                const searchInp = document.getElementById('foreign-search-input');
                                if (searchInp) searchInp.value = ref;
                                this.foreignPage = 1;
                                this.applyForeignFilters();
                            } else if (type === 'student') {
                                const sid = item.getAttribute('data-sid');
                                const searchInp = document.getElementById('student-search-input');
                                if (searchInp) searchInp.value = sid;
                                const smNav = document.querySelector('.nav-link[data-tab="student-master"]') || document.querySelector('.nav-item[data-view="student-master"]');
                                if (smNav) smNav.click();
                                this.loadStudents();
                                this.loadStudentProfile(sid);
                            }
                        });
                    });

                } catch (err) {
                    if (seq !== searchSeq) return;
                    resultsContainer.dataset.query = query;
                    resultsContainer.innerHTML = `
                        <div class="global-search-error" role="alert" style="padding: 1rem; text-align: center; color: var(--danger); font-size: 0.85rem;">
                            Error searching: ${escapeHTML(err.message)}
                        </div>
                    `;
                }
            }, 300);
        });
    }

    // ==========================================

}

applyDashboardMixin(App);
applyNotificationsMixin(App);
applyAutoMatcherMixin(App);
applyErpExportMixin(App);
applyAdminAuditMixin(App);
applyForeignUiMixin(App);
applyForeignImportMixin(App);
applyPaymentLinksUiMixin(App);
applyStudentsUiMixin(App);
applyMappingsFixesUiMixin(App);
applyExportTemplatesUiMixin(App);

export { App };

// Start app when static shell is already in the document (and not yet initialized on this DOM)
document.addEventListener('DOMContentLoaded', () => {
    const layout = document.querySelector('.app-layout');
    if (layout && !layout.dataset.appInitialized) {
        layout.dataset.appInitialized = '1';
        window.app = new App();
    }
});
