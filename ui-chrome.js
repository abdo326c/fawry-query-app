/* Workspace UI Chrome Enhancements — Works cleanly alongside app.js */
(function () {
    // 0. Service Worker registration & global error reporting
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
        window.addEventListener('load', () => {
            navigator.serviceWorker.register('./sw.js')
                .then(reg => {
                    console.log('Service Worker Registered!', reg);
                    try { reg.update(); } catch (_e) { /* ignore */ }
                })
                .catch(err => console.error('Service Worker Registration Failed!', err));
        });
    }
    if (typeof window !== 'undefined') {
        window.onerror = function (msg, url, line) {
            console.error('JS Error: ' + msg + ' at line ' + line);
        };
        window.addEventListener('unhandledrejection', function (event) {
            console.error('Promise Error: ' + (event.reason && event.reason.message ? event.reason.message : event.reason));
        });
    }

    let globalListenersBound = false;
    let lucideRetryTimer = null;

    function ensureLucideIcons() {
        if (window.lucide && typeof window.lucide.createIcons === 'function') {
            window.lucide.createIcons();
            if (lucideRetryTimer) {
                clearInterval(lucideRetryTimer);
                lucideRetryTimer = null;
            }
            return true;
        }
        return false;
    }

    /** Enter or Space works like a click on controls marked data-key-click that are not real buttons. */
    function handleKeyClick(e) {
        if (e.defaultPrevented || e.repeat || (e.key !== 'Enter' && e.key !== ' ')) return;
        if (!e.target?.matches?.('[data-key-click]')) return;
        e.preventDefault();
        e.target.click();
    }

    /** Fades the right edge of a table while it has more columns to scroll to. */
    function updateScrollHint(box) {
        box.classList.toggle('has-more-right', box.scrollWidth - box.clientWidth - box.scrollLeft > 2);
    }

    function initScrollHints() {
        if (typeof ResizeObserver !== 'function') return;
        const observer = new ResizeObserver(entries => entries.forEach(({ target }) => {
            const box = target.closest('.table-container, .pivot-card');
            if (box) updateScrollHint(box);
        }));
        document.querySelectorAll('.table-container, .pivot-card').forEach(box => {
            observer.observe(box);
            const table = box.querySelector('table');
            if (table) observer.observe(table);
            box.addEventListener('scroll', () => updateScrollHint(box), { passive: true });
        });
    }

    function initUiChrome() {
        if (!ensureLucideIcons() && !lucideRetryTimer && typeof window !== 'undefined') {
            let attempts = 0;
            lucideRetryTimer = setInterval(() => {
                attempts++;
                if (ensureLucideIcons() || attempts >= 30) {
                    clearInterval(lucideRetryTimer);
                    lucideRetryTimer = null;
                }
            }, 120);
        }

        // 1. Sidebar Collapse Toggle
        const appLayout = document.querySelector('.app-layout');
        const btnCollapse = document.getElementById('btn-toggle-sidebar-rail');
        try {
            if (localStorage.getItem('spdb-sidebar-rail') === 'collapsed' && appLayout) {
                appLayout.classList.add('sidebar-collapsed');
            }
        } catch (_e) { /* ignore */ }

        if (btnCollapse && appLayout && !btnCollapse.dataset.chromeBound) {
            btnCollapse.dataset.chromeBound = '1';
            btnCollapse.addEventListener('click', () => {
                appLayout.classList.toggle('sidebar-collapsed');
                try {
                    localStorage.setItem(
                        'spdb-sidebar-rail',
                        appLayout.classList.contains('sidebar-collapsed') ? 'collapsed' : 'expanded'
                    );
                } catch (_e) { /* ignore */ }
            });
        }

        // 2. Show / Hide Password toggle on Auth screen
        const btnEye = document.getElementById('btn-toggle-auth-password');
        const pwInput = document.getElementById('auth-password');
        if (btnEye && pwInput && !btnEye.dataset.chromeBound) {
            btnEye.dataset.chromeBound = '1';
            btnEye.addEventListener('click', () => {
                const isPw = pwInput.type === 'password';
                pwInput.type = isPw ? 'text' : 'password';
                btnEye.setAttribute('aria-label', isPw ? 'Hide password' : 'Show password');
            });
        }

        // 3. Header "Tools" dropdown popovers
        document.querySelectorAll('[data-dropdown-toggle]').forEach(trigger => {
            if (trigger.dataset.chromeBound) return;
            trigger.dataset.chromeBound = '1';
            trigger.addEventListener('click', (e) => {
                e.stopPropagation();
                const menuId = trigger.getAttribute('data-dropdown-toggle');
                const menu = document.getElementById(menuId);
                if (!menu) return;
                const wasOpen = menu.classList.contains('open');
                document.querySelectorAll('.action-dropdown-menu.open').forEach(m => m.classList.remove('open'));
                if (!wasOpen) menu.classList.add('open');
            });
        });

        initUiSwitches();
        initSegmentedPillGlides();
        initSkeletonHandoff();
        initHoldToConfirm();
        initNotifOriginAnchor();

        if (!globalListenersBound && !window.__spdbChromeListenersBound) {
            bindGlobalChromeListeners();
        }
    }

    function bindGlobalChromeListeners() {
        globalListenersBound = true;
        window.__spdbChromeListenersBound = true;
        bindModalManager();
        window.addEventListener('resize', () => syncSegmentedPills());
        document.addEventListener('change', (e) => {
            const t = e.target;
            if (t && t.classList && t.classList.contains('ui-switch')) {
                const cls = t.checked ? 'is-toggling-on' : 'is-toggling-off';
                t.classList.remove('is-toggling-on', 'is-toggling-off');
                void t.offsetWidth;
                t.classList.add(cls);
                setTimeout(() => t.classList.remove(cls), 280);
            }
        });
        document.addEventListener('keydown', handleKeyClick);
        initScrollHints();
        document.addEventListener('click', (e) => {
            if (e.target && e.target.closest && e.target.closest('#btn-theme-toggle')) {
                const reduceMotion = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
                const themeBtn = document.getElementById('btn-theme-toggle');
                if (themeBtn && !reduceMotion && typeof document.startViewTransition !== 'function') {
                    themeBtn.classList.remove('is-spinning');
                    void themeBtn.offsetWidth;
                    themeBtn.classList.add('is-spinning');
                    setTimeout(() => themeBtn.classList.remove('is-spinning'), 360);
                }
            }
            document.querySelectorAll('.action-dropdown-menu.open').forEach(m => m.classList.remove('open'));
            const target = e.target;
            if (!target || !target.closest) return;
            const fileTrigger = target.closest('[data-trigger-file]');
            if (fileTrigger) {
                e.preventDefault();
                e.stopPropagation();
                const inputId = fileTrigger.getAttribute('data-trigger-file');
                if (inputId) document.getElementById(inputId)?.click();
                return;
            }
            // Explicit close controls: x buttons and Cancel buttons carry data-close-modal="<id>"
            const closer = target.closest('[data-close-modal]');
            if (closer) {
                closeModal(closer.getAttribute('data-close-modal'));
                return;
            }
            // Click on the backdrop (the .modal element itself) of a non-alert modal closes it
            if (target.classList && target.classList.contains('modal') && !target.classList.contains('hidden')) {
                if (target.id === 'modal-custom-confirm') {
                    document.getElementById('btn-custom-confirm-cancel')?.click();
                } else if (!target.classList.contains('modal-dialog-alert')) {
                    closeModal(target.id);
                }
            }
        });

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                document.querySelectorAll('.action-dropdown-menu.open').forEach(m => m.classList.remove('open'));
                // Another layer (global search, column filter popover) already consumed this Escape
                if (e.defaultPrevented || e.__spdbEscapeHandled) return;
                const searchOverlay = document.getElementById('global-search-overlay');
                if (searchOverlay && searchOverlay.classList.contains('active')) return;
                // If customConfirm is open, let its own Escape handler resolve(false)
                const customConfirmModal = document.getElementById('modal-custom-confirm');
                if (customConfirmModal && !customConfirmModal.classList.contains('hidden')) return;
                const top = getTopModal();
                if (top) {
                    e.preventDefault();
                    closeModal(top.id);
                }
            } else if (e.key === 'Tab') {
                trapFocus(e);
            } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                // Ctrl+Enter submits the active edit modal
                const modalSubmitMap = [
                    ['modal-fix', e.shiftKey ? 'btn-save-fix-next' : 'btn-save-fix'],
                    ['modal-foreign-fix', e.shiftKey ? 'btn-save-foreign-fix-next' : 'btn-save-foreign-fix'],
                    ['modal-mapping', 'btn-save-mapping'],
                    ['modal-student', 'btn-save-student'],
                    ['modal-link', 'btn-save-link']
                ];
                for (const [modalId, btnId] of modalSubmitMap) {
                    const modal = document.getElementById(modalId);
                    if (modal && !modal.classList.contains('hidden')) {
                        const btn = document.getElementById(btnId);
                        // Never click a disabled, hidden or role-hidden button
                        if (btn && !btn.disabled && isElementShown(btn)) {
                            e.preventDefault();
                            btn.click();
                        }
                        break;
                    }
                }
            }
        });
    }

    /* ------------------------------------------------------------------
     * Shared modal mechanism.
     * Every way of closing a modal (Escape, backdrop click, x / Cancel buttons,
     * programmatic) goes through closeModal(id), which consults per-modal guards
     * (e.g. "an import is running") and runs per-modal after-close hooks.
     * Opening is still done by removing the `hidden` class; a MutationObserver
     * tracks open order (for "topmost" on z-index ties) and handles focus
     * (move focus into the modal, return it to the opener on close).
     * ------------------------------------------------------------------ */
    const modalGuards = (window.__spdbModalGuards = window.__spdbModalGuards || {});
    const openModalStack = []; // [{ id, opener }]
    let lastFocusOutsideModal = null;
    let modalObserver = null;

    const FOCUSABLE_SELECTOR = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

    function isElementShown(el) {
        if (!el || !el.isConnected) return false;
        for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
            if (n.hidden) return false;
            if (n.classList && n.classList.contains('hidden')) return false;
            const style = window.getComputedStyle ? window.getComputedStyle(n) : n.style;
            if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
        }
        return true;
    }

    function isModalOpen(el) {
        return !!(el && el.classList && el.classList.contains('modal') && !el.classList.contains('hidden'));
    }

    function zIndexOf(el) {
        const raw = window.getComputedStyle ? window.getComputedStyle(el).zIndex : el.style.zIndex;
        const z = parseInt(raw, 10);
        return Number.isFinite(z) ? z : 0;
    }

    function getOpenModals() {
        syncModalState();
        return Array.from(document.querySelectorAll('.modal:not(.hidden)'));
    }

    /** Topmost open modal: highest z-index, then most recently opened, then last in DOM. */
    function getTopModal() {
        const open = getOpenModals();
        if (open.length === 0) return null;
        const domIndex = new Map(open.map((m, i) => [m, i]));
        const openOrder = (m) => openModalStack.findIndex(entry => entry.id === m.id);
        open.sort((a, b) => (zIndexOf(a) - zIndexOf(b))
            || (openOrder(a) - openOrder(b))
            || (domIndex.get(a) - domIndex.get(b)));
        return open[open.length - 1];
    }

    function focusFirstIn(modal) {
        if (!isModalOpen(modal)) return;
        if (modal.contains(document.activeElement)) return;
        const focusables = Array.from(modal.querySelectorAll(FOCUSABLE_SELECTOR)).filter(isElementShown);
        // Prefer the first form field, then the first non-close control, then anything
        const target = focusables.find(el => /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName))
            || focusables.find(el => !el.classList.contains('btn-close'))
            || focusables[0];
        const content = modal.querySelector('.modal-content') || modal;
        try {
            if (target) target.focus();
            else {
                if (!content.hasAttribute('tabindex')) content.setAttribute('tabindex', '-1');
                content.focus();
            }
        } catch (_e) { /* ignore */ }
    }

    function onModalOpened(modal) {
        if (openModalStack.some(entry => entry.id === modal.id)) return;
        const active = document.activeElement;
        const opener = (active && active !== document.body && !(active.closest && active.closest('.modal')))
            ? active
            : lastFocusOutsideModal;
        openModalStack.push({ id: modal.id, opener });
        setTimeout(() => focusFirstIn(modal), 0);
    }

    function onModalClosed(modal) {
        const idx = openModalStack.findIndex(entry => entry.id === modal.id);
        if (idx === -1) return;
        const [entry] = openModalStack.splice(idx, 1);
        const active = document.activeElement;
        const focusWasInside = !active || active === document.body || modal.contains(active);
        if (!focusWasInside) return;
        const opener = entry.opener;
        if (opener && opener.isConnected && isElementShown(opener)) {
            try { opener.focus(); } catch (_e) { /* ignore */ }
        } else {
            const next = getTopModal();
            if (next) focusFirstIn(next);
        }
    }

    /** Reconcile the open-modal stack with the DOM (also used synchronously by closeModal). */
    function syncModalState() {
        openModalStack.slice().forEach(entry => {
            const el = document.getElementById(entry.id);
            if (!isModalOpen(el)) {
                if (el) onModalClosed(el);
                else openModalStack.splice(openModalStack.indexOf(entry), 1);
            }
        });
        document.querySelectorAll('.modal:not(.hidden)').forEach(el => {
            if (el.id && !openModalStack.some(entry => entry.id === el.id)) onModalOpened(el);
        });
    }

    /**
     * Register guard/hook for a modal.
     *   canClose(): return false to refuse closing (show your own toast).
     *   onClose(): runs after the modal was hidden, however it was closed.
     */
    function registerModalGuard(id, guard) {
        modalGuards[id] = Object.assign({}, modalGuards[id] || {}, guard || {});
    }

    /** Close a modal by id (or element). Returns true when the modal ends up closed. */
    function closeModal(id, options = {}) {
        const modal = typeof id === 'string' ? document.getElementById(id) : id;
        if (!modal) return false;
        if (modal.classList.contains('hidden')) return true;
        const guard = modalGuards[modal.id] || {};
        if (!options.force && typeof guard.canClose === 'function') {
            let ok = true;
            try { ok = guard.canClose() !== false; } catch (err) { console.error(err); }
            if (!ok) return false;
        }
        modal.classList.add('hidden');
        syncModalState();
        if (typeof guard.onClose === 'function') {
            try { guard.onClose(); } catch (err) { console.error(err); }
        }
        return true;
    }

    function trapFocus(e) {
        const top = getTopModal();
        if (!top) return;
        const focusables = Array.from(top.querySelectorAll(FOCUSABLE_SELECTOR)).filter(isElementShown);
        if (focusables.length === 0) {
            e.preventDefault();
            return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (!top.contains(active)) {
            e.preventDefault();
            first.focus();
        } else if (e.shiftKey && active === first) {
            e.preventDefault();
            last.focus();
        } else if (!e.shiftKey && active === last) {
            e.preventDefault();
            first.focus();
        }
    }

    function bindModalManager() {
        document.addEventListener('focusin', (e) => {
            const t = e.target;
            if (t && t !== document.body && t.closest && !t.closest('.modal')) lastFocusOutsideModal = t;
        });
        if (typeof MutationObserver !== 'undefined' && document.documentElement && !modalObserver) {
            modalObserver = new MutationObserver((mutations) => {
                if (mutations.some(m => m.target && m.target.classList && m.target.classList.contains('modal'))) {
                    syncModalState();
                }
            });
            modalObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'], subtree: true });
        }
        syncModalState();
    }

    /* ------------------------------------------------------------------
     * High-Craft UI Transitions (Pack 1 & Pack 2)
     * ------------------------------------------------------------------ */
    let skeletonObserver = null;
    let viewClassObserver = null;
    let notifPanelObserver = null;
    const tbodiesWithSkeleton = new WeakSet();
    const observedPillGroups = new WeakSet();
    const lastHoldToastAt = new WeakMap();

    function positionSegmentedPill(group) {
        if (!group) return;
        let pill = group.querySelector(':scope > .segmented-pill-indicator');
        if (!pill) {
            pill = document.createElement('span');
            pill.className = 'segmented-pill-indicator';
            pill.setAttribute('aria-hidden', 'true');
            group.insertBefore(pill, group.firstChild);
        }
        const activeBtn = group.querySelector(':scope > .btn.active, :scope > .btn.btn-primary');
        if (!activeBtn || group.clientWidth <= 0 || activeBtn.offsetWidth <= 0) {
            if (pill.classList.contains('is-visible')) pill.classList.remove('is-visible');
            if (group.classList.contains('has-pill-glide')) group.classList.remove('has-pill-glide');
            return;
        }
        const left = activeBtn.offsetLeft;
        const right = Math.max(0, group.clientWidth - (left + activeBtn.offsetWidth));
        const top = activeBtn.offsetTop;
        const height = activeBtn.offsetHeight;
        const prevLeft = typeof group._pillPrevLeft === 'number' ? group._pillPrevLeft : null;

        if (prevLeft === null) {
            pill.classList.add('no-anim');
            pill.style.left = `${left}px`;
            pill.style.right = `${right}px`;
            pill.style.top = `${top}px`;
            pill.style.height = `${height}px`;
            if (!pill.classList.contains('is-visible')) pill.classList.add('is-visible');
            if (!group.classList.contains('has-pill-glide')) group.classList.add('has-pill-glide');
            void pill.offsetWidth;
            pill.classList.remove('no-anim');
        } else {
            const dir = left >= prevLeft ? 'dir-right' : 'dir-left';
            const otherDir = dir === 'dir-right' ? 'dir-left' : 'dir-right';
            if (pill.classList.contains(otherDir)) pill.classList.remove(otherDir);
            if (!pill.classList.contains(dir)) pill.classList.add(dir);
            pill.style.left = `${left}px`;
            pill.style.right = `${right}px`;
            pill.style.top = `${top}px`;
            pill.style.height = `${height}px`;
            if (!pill.classList.contains('is-visible')) pill.classList.add('is-visible');
            if (!group.classList.contains('has-pill-glide')) group.classList.add('has-pill-glide');
        }
        group._pillPrevLeft = left;
    }

    function syncSegmentedPills(root = document) {
        if (!root || !root.querySelectorAll) return;
        root.querySelectorAll('.segmented-tabs').forEach(group => {
            if (!observedPillGroups.has(group)) {
                observedPillGroups.add(group);
                if (typeof MutationObserver !== 'undefined') {
                    const mo = new MutationObserver((mutations) => {
                        const btnChanged = mutations.some(m =>
                            m.target &&
                            m.target !== group &&
                            m.target.classList &&
                            m.target.classList.contains('btn') &&
                            !m.target.classList.contains('segmented-pill-indicator')
                        );
                        if (btnChanged) positionSegmentedPill(group);
                    });
                    mo.observe(group, { attributes: true, attributeFilter: ['class'], subtree: true });
                }
                if (typeof ResizeObserver !== 'undefined') {
                    const ro = new ResizeObserver(() => positionSegmentedPill(group));
                    ro.observe(group);
                }
            }
            positionSegmentedPill(group);
        });
    }

    function initSegmentedPillGlides() {
        syncSegmentedPills(document);
        if (typeof MutationObserver !== 'undefined' && !viewClassObserver && document.body) {
            viewClassObserver = new MutationObserver((mutations) => {
                if (mutations.some(m => m.target && m.target.classList && m.target.classList.contains('view'))) {
                    setTimeout(() => syncSegmentedPills(document), 20);
                }
            });
            viewClassObserver.observe(document.body, { attributes: true, attributeFilter: ['class'], subtree: true });
        }
    }

    function initNotifOriginAnchor() {
        const panel = document.getElementById('notifications-panel');
        const bell = document.getElementById('btn-notifications');
        if (!panel || !bell) return;
        const updateOrigin = () => {
            if (panel.classList.contains('hidden')) return;
            try {
                const bellRect = bell.getBoundingClientRect();
                const panelRect = panel.getBoundingClientRect();
                if (bellRect.width > 0 && panelRect.width > 0) {
                    const originX = Math.max(24, Math.min(panelRect.width - 24, (bellRect.left + bellRect.width / 2) - panelRect.left));
                    panel.style.setProperty('--notif-origin-x', `${Math.round(originX)}px`);
                }
            } catch (_e) { /* ignore in non-layout environments */ }
        };
        if (!bell.dataset.originBound) {
            bell.dataset.originBound = '1';
            bell.addEventListener('click', () => setTimeout(updateOrigin, 0));
        }
        if (typeof MutationObserver !== 'undefined' && !notifPanelObserver) {
            notifPanelObserver = new MutationObserver(updateOrigin);
            notifPanelObserver.observe(panel, { attributes: true, attributeFilter: ['class'] });
        }
    }

    function initSkeletonHandoff(root = document.body) {
        if (!root || typeof MutationObserver === 'undefined' || skeletonObserver) return;
        root.querySelectorAll('tbody').forEach(tb => {
            if (tb.querySelector('.skeleton-row')) tbodiesWithSkeleton.add(tb);
        });
        skeletonObserver = new MutationObserver((mutations) => {
            const seen = new Set();
            for (const m of mutations) {
                const tb = m.target && m.target.tagName === 'TBODY'
                    ? m.target
                    : (m.target && m.target.closest ? m.target.closest('tbody') : null);
                if (!tb || seen.has(tb)) continue;
                seen.add(tb);
                const hasSkeleton = Boolean(tb.querySelector('.skeleton-row'));
                if (hasSkeleton) {
                    tbodiesWithSkeleton.add(tb);
                } else if (tbodiesWithSkeleton.has(tb)) {
                    tbodiesWithSkeleton.delete(tb);
                    if (tb.children.length > 0) {
                        tb.classList.remove('skeleton-handoff-rows');
                        void tb.offsetWidth;
                        tb.classList.add('skeleton-handoff-rows');
                        setTimeout(() => tb.classList.remove('skeleton-handoff-rows'), 380);
                    }
                }
            }
        });
        skeletonObserver.observe(root, { childList: true, subtree: true });
    }

    function initUiSwitches() {
        ['automatch-toggle-unmatched', 'automatch-enable-name'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.classList.add('ui-switch');
        });
    }

    function attachHoldToConfirm(btn, durationMs = 850) {
        if (!btn || btn.dataset.holdBound === '1') return;
        const holdMs = Number.isFinite(Number(durationMs)) && Number(durationMs) > 0 ? Number(durationMs) : 850;
        btn.dataset.holdBound = '1';
        btn.classList.add('btn-hold-confirm');
        btn.style.setProperty('--hold-duration', `${holdMs}ms`);

        let timer = null;
        const cancelHold = () => {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            btn.classList.remove('is-holding');
        };
        const completeHold = () => {
            timer = null;
            btn.classList.remove('is-holding');
            btn.classList.add('is-hold-confirmed');
            setTimeout(() => btn.classList.remove('is-hold-confirmed'), 320);
            btn.dataset.holdConfirmed = '1';
            btn.click();
        };

        btn.addEventListener('click', (e) => {
            if (btn.dataset.holdConfirmed === '1') {
                delete btn.dataset.holdConfirmed;
                return;
            }
            e.preventDefault();
            e.stopImmediatePropagation();
            if (btn.disabled) return;
            btn.classList.remove('is-hold-shake');
            void btn.offsetWidth;
            btn.classList.add('is-hold-shake');
            setTimeout(() => btn.classList.remove('is-hold-shake'), 320);
            const now = Date.now();
            const last = lastHoldToastAt.get(btn) || 0;
            if (now - last > 3000) {
                lastHoldToastAt.set(btn, now);
                if (window.Toast && typeof window.Toast.show === 'function') {
                    window.Toast.show('Press and hold to confirm', 'info');
                }
            }
        }, true);

        btn.addEventListener('pointerdown', (e) => {
            if (btn.disabled || (typeof e.button === 'number' && e.button !== 0)) return;
            cancelHold();
            btn.classList.add('is-holding');
            timer = setTimeout(completeHold, holdMs);
        });
        btn.addEventListener('pointerup', cancelHold);
        btn.addEventListener('pointerleave', cancelHold);
        btn.addEventListener('pointercancel', cancelHold);
        btn.addEventListener('blur', cancelHold);

        btn.addEventListener('keydown', (e) => {
            if (btn.disabled || e.repeat) return;
            if (e.key === ' ' || e.key === 'Enter') {
                e.preventDefault();
                if (!timer) {
                    btn.classList.add('is-holding');
                    timer = setTimeout(completeHold, holdMs);
                }
            }
        });
        btn.addEventListener('keyup', (e) => {
            if (e.key === ' ' || e.key === 'Enter') cancelHold();
        });
    }

    function initHoldToConfirm(root = document) {
        if (!root || !root.querySelectorAll) return;
        root.querySelectorAll('[data-hold-confirm]').forEach(btn => {
            const ms = parseInt(btn.getAttribute('data-hold-confirm'), 10);
            attachHoldToConfirm(btn, Number.isFinite(ms) ? ms : 850);
        });
        ['btn-delete-tx-preset', 'btn-delete-erp-preset', 'btn-cleanup-duplicates'].forEach(id => {
            const btn = document.getElementById(id);
            if (btn) attachHoldToConfirm(btn, 850);
        });
    }

    if (typeof window !== 'undefined') {
        window.closeModal = closeModal;
        window.registerModalGuard = registerModalGuard;
        window.getTopModal = getTopModal;
        window.isElementShown = isElementShown;
        window.syncSegmentedPills = syncSegmentedPills;
        window.attachHoldToConfirm = attachHoldToConfirm;
        window.initSkeletonHandoff = initSkeletonHandoff;
    }

    if (typeof window !== 'undefined') {
        window.initUiChrome = initUiChrome;
        window.addEventListener('load', ensureLucideIcons);
    }

    document.addEventListener('DOMContentLoaded', initUiChrome);
})();
