/**
 * Unified UI Motion & Tactile Interaction Engine (Pack 3).
 *
 * Integrates:
 *   - bezier-easing: shared mathematical easing curves for JS & CSS parity
 *   - motion: spring/stagger physics for views, search, notifications & sidebar pill
 *   - number-flow: rolling odometer tabular digits with synchronous textContent parity
 *   - @dnd-kit/dom: accessible pointer/touch/keyboard sortable column reordering
 * Plus lightweight native adaptations of Magic UI, React Bits, Animate UI, and Affect UI patterns.
 */
import BezierEasing from 'bezier-easing';
import { animate, stagger } from 'motion';
import NumberFlowElement, { canAnimate as numberFlowCanAnimate } from 'number-flow';
import { DragDropManager } from '@dnd-kit/dom';
import { Sortable } from '@dnd-kit/dom/sortable';

export const EASING_TUPLES = Object.freeze({
    expoOut: [0.16, 1, 0.3, 1],
    quintOut: [0.22, 1, 0.36, 1],
    sheet: [0.32, 0.72, 0, 1],
    smooth: [0.65, 0, 0.35, 1]
});

export const EASE_FN = Object.freeze({
    expoOut: BezierEasing(...EASING_TUPLES.expoOut),
    quintOut: BezierEasing(...EASING_TUPLES.quintOut),
    sheet: BezierEasing(...EASING_TUPLES.sheet),
    smooth: BezierEasing(...EASING_TUPLES.smooth)
});

export const SPRING_PRESETS = Object.freeze({
    snappy: { type: 'spring', visualDuration: 0.25, bounce: 0.14 },
    gentle: { type: 'spring', visualDuration: 0.32, bounce: 0.08 },
    toast: { type: 'spring', visualDuration: 0.3, bounce: 0.12 }
});

const SPOTLIGHT_SELECTOR = '.hero-treasury-card, .stat-card, .checklist-pill, .ledger-telemetry-strip, .auth-shell, .search-box, .notif-panel, .admin-kpi-card';
const RING_RADIUS = 14;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const CHECK_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-check copy-morph-check" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';

const barRafMap = new WeakMap();
const copyStateMap = new WeakMap();

export function prefersReducedMotion() {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    try {
        return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch (_e) {
        return false;
    }
}

export function canUseNumberFlow() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return false;
    if (typeof customElements === 'undefined') return false;
    if (prefersReducedMotion()) return false;
    const ua = typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '';
    if (/jsdom/i.test(ua)) return false;
    if (!numberFlowCanAnimate) return false;
    try {
        if (!customElements.get('number-flow') && typeof NumberFlowElement === 'function') {
            customElements.define('number-flow', NumberFlowElement);
        }
        return Boolean(customElements.get('number-flow'));
    } catch (_e) {
        return false;
    }
}

/**
 * Updates a numeric KPI element with a smooth NumberFlow odometer roll when supported.
 * Always keeps el.textContent synchronously equal to `formattedText` (via slotless Shadow DOM
 * light-DOM text when NumberFlow is mounted, or direct textContent otherwise).
 * On first mount for non-zero numbers, initializes Shadow DOM at 0 then rolls to the target
 * value on the next animation frame so users visibly see the counter roll up.
 */
export function setAnimatedNumber(elOrId, formattedText, config = null) {
    if (typeof document === 'undefined') return;
    const el = typeof elOrId === 'string' ? document.getElementById(elOrId) : elOrId;
    if (!el) return;

    const text = String(formattedText ?? '');
    const numericVal = config ? Number(config.value) : NaN;
    const useFlow = Boolean(config && Number.isFinite(numericVal) && canUseNumberFlow());

    if (!useFlow) {
        const existingNf = el.querySelector?.(':scope > number-flow.spdb-number-flow');
        if (existingNf) existingNf.remove();
        el.textContent = text;
        return;
    }

    try {
        let nf = el.querySelector(':scope > number-flow.spdb-number-flow');
        const isNew = !nf;
        if (isNew) {
            el.textContent = '';
            nf = document.createElement('number-flow');
            nf.className = 'spdb-number-flow';
            nf.locales = config.locales || 'en-US';
            nf.respectMotionPreference = true;
            nf.transformTiming = {
                duration: 620,
                easing: 'cubic-bezier(0.22, 1, 0.36, 1)'
            };
            nf.opacityTiming = {
                duration: 240,
                easing: 'ease-out'
            };
            el.appendChild(nf);
        }
        nf.format = config.format || { maximumFractionDigits: 2 };
        nf.numberPrefix = config.prefix ?? '';
        nf.numberSuffix = config.suffix ?? '';
        nf.dataset.targetVal = String(numericVal);

        if (isNew && numericVal !== 0 && typeof requestAnimationFrame === 'function') {
            nf.update(0);
            // Slotless Shadow DOM renders visually while light-DOM keeps exact synchronous textContent
            nf.textContent = text;
            const targetVal = numericVal;
            const targetText = text;
            requestAnimationFrame(() => {
                if (nf.isConnected && nf.dataset.targetVal === String(targetVal)) {
                    nf.update(targetVal);
                    nf.textContent = targetText;
                }
            });
        } else {
            nf.update(numericVal);
            nf.textContent = text;
        }
    } catch (_e) {
        el.textContent = text;
    }
}

/**
 * Renders or updates an animated circular progress ring inside a .stat-card header
 * (leaving the existing .stat-icon node in the DOM hidden via CSS for full compatibility).
 */
export function setStatProgressRing(statValueElOrId, pct, tone = 'primary') {
    if (typeof document === 'undefined') return;
    const valEl = typeof statValueElOrId === 'string' ? document.getElementById(statValueElOrId) : statValueElOrId;
    if (!valEl || typeof valEl.closest !== 'function') return;
    const card = valEl.closest('.stat-card');
    const header = card?.querySelector('.stat-card-header');
    if (!card || !header) return;

    const raw = Number(pct);
    const clamped = Number.isFinite(raw) ? Math.max(0, Math.min(100, raw)) : 0;
    const targetOffset = RING_CIRCUMFERENCE * (1 - clamped / 100);
    const safeTone = ['success', 'info', 'primary', 'warning', 'danger'].includes(tone) ? tone : 'primary';

    card.classList.add('has-progress-ring');

    let svg = header.querySelector(':scope > .stat-progress-ring');
    const isNew = !svg;
    if (isNew) {
        const ns = 'http://www.w3.org/2000/svg';
        svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('viewBox', '0 0 36 36');
        svg.setAttribute('class', `stat-progress-ring is-${safeTone}`);
        svg.setAttribute('aria-hidden', 'true');

        const track = document.createElementNS(ns, 'circle');
        track.setAttribute('class', 'ring-track');
        track.setAttribute('cx', '18');
        track.setAttribute('cy', '18');
        track.setAttribute('r', String(RING_RADIUS));

        const fill = document.createElementNS(ns, 'circle');
        fill.setAttribute('class', 'ring-fill');
        fill.setAttribute('cx', '18');
        fill.setAttribute('cy', '18');
        fill.setAttribute('r', String(RING_RADIUS));
        fill.setAttribute('stroke-dasharray', RING_CIRCUMFERENCE.toFixed(4));
        fill.setAttribute('stroke-dashoffset', RING_CIRCUMFERENCE.toFixed(4));
        fill.setAttribute('transform', 'rotate(-90 18 18)');

        svg.appendChild(track);
        svg.appendChild(fill);
        header.appendChild(svg);
    } else {
        svg.setAttribute('class', `stat-progress-ring is-${safeTone}`);
    }

    const fillCircle = svg.querySelector('.ring-fill');
    if (!fillCircle) return;
    fillCircle.setAttribute('stroke-dasharray', RING_CIRCUMFERENCE.toFixed(4));
    fillCircle.dataset.targetOffset = targetOffset.toFixed(4);
    fillCircle.dataset.pct = String(clamped);

    if (isNew && !prefersReducedMotion() && typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
            if (fillCircle.isConnected && fillCircle.dataset.targetOffset !== undefined) {
                fillCircle.setAttribute('stroke-dashoffset', fillCircle.dataset.targetOffset);
            }
        });
    } else {
        fillCircle.setAttribute('stroke-dashoffset', targetOffset.toFixed(4));
    }
}

/**
 * Smoothly interpolates bank split progress bar widths using Bézier quintOut easing.
 */
export function animateBankSplitWidths(entries = []) {
    if (!Array.isArray(entries) || entries.length === 0) return;
    const reduced = prefersReducedMotion() || typeof requestAnimationFrame !== 'function';
    const durationMs = 320;

    for (const entry of entries) {
        const el = entry?.el;
        const rawPct = Number(entry?.pct);
        if (!el || !Number.isFinite(rawPct)) continue;
        const targetPct = Math.max(0, Math.min(100, rawPct));

        const prevRaf = barRafMap.get(el);
        if (prevRaf && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(prevRaf);
            barRafMap.delete(el);
        }

        const prevAttr = el.dataset?.prevPct;
        const prevPct = prevAttr !== undefined && prevAttr !== '' ? Number(prevAttr) : NaN;
        if (el.dataset) el.dataset.prevPct = String(targetPct);

        if (reduced || !Number.isFinite(prevPct) || Math.abs(targetPct - prevPct) < 0.05) {
            el.style.width = `${targetPct}%`;
            continue;
        }

        const start = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const step = (now) => {
            const elapsed = (now ?? Date.now()) - start;
            const t = Math.max(0, Math.min(1, elapsed / durationMs));
            const eased = EASE_FN.quintOut(t);
            const val = prevPct + (targetPct - prevPct) * eased;
            el.style.width = `${val.toFixed(2)}%`;
            if (t < 1) {
                barRafMap.set(el, requestAnimationFrame(step));
            } else {
                el.style.width = `${targetPct}%`;
                barRafMap.delete(el);
            }
        };
        barRafMap.set(el, requestAnimationFrame(step));
    }
}

function clearInlineAnimProps(elements) {
    for (const el of elements) {
        if (!el || !el.style) continue;
        el.style.removeProperty('opacity');
        el.style.removeProperty('transform');
    }
}

/**
 * Staggers visible KPI / hero / checklist cards smoothly on view switch.
 */
export function animateViewEntrance(viewEl) {
    if (!viewEl || typeof viewEl.querySelectorAll !== 'function' || prefersReducedMotion()) return;
    const targets = Array.from(
        viewEl.querySelectorAll('.checklist-pill:not(.hidden), .hero-treasury-card, .stat-card, .admin-kpi-card')
    )
        .filter((el) => !el.classList.contains('hidden'))
        .slice(0, 10);

    if (targets.length === 0) return;
    try {
        const ctrl = animate(
            targets,
            { opacity: [0, 1], y: [8, 0] },
            {
                duration: 0.28,
                delay: stagger(0.028, { from: 'first' }),
                ease: EASING_TUPLES.expoOut
            }
        );
        if (ctrl?.finished && typeof ctrl.finished.then === 'function') {
            ctrl.finished.then(() => clearInlineAnimProps(targets)).catch(() => clearInlineAnimProps(targets));
        }
    } catch (_e) {
        clearInlineAnimProps(targets);
    }
}

/**
 * Crisp staggered entrance reveal for search results, notifications, or dynamic list rows.
 */
export function animateStaggerList(containerEl, selector, { maxItems = 12, staggerSec = 0.022 } = {}) {
    if (!containerEl || typeof containerEl.querySelectorAll !== 'function' || prefersReducedMotion()) return;
    const items = Array.from(containerEl.querySelectorAll(selector)).slice(0, maxItems);
    if (items.length === 0) return;
    try {
        const ctrl = animate(
            items,
            { opacity: [0, 1], y: [6, 0] },
            {
                duration: 0.22,
                delay: stagger(staggerSec),
                ease: EASING_TUPLES.expoOut
            }
        );
        if (ctrl?.finished && typeof ctrl.finished.then === 'function') {
            ctrl.finished.then(() => clearInlineAnimProps(items)).catch(() => clearInlineAnimProps(items));
        }
    } catch (_e) {
        clearInlineAnimProps(items);
    }
}

/**
 * Circular View Transition theme ripple expanding from trigger button center.
 * Uses percentage clip-path coordinates so fractional DPI scaling stays aligned.
 */
export function runThemeViewTransition(applyThemeFn, triggerEl = null) {
    if (typeof applyThemeFn !== 'function') return;
    if (
        prefersReducedMotion() ||
        typeof document === 'undefined' ||
        typeof window === 'undefined' ||
        typeof document.startViewTransition !== 'function'
    ) {
        applyThemeFn();
        return;
    }

    try {
        const vw = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1);
        const vh = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1);
        let cx = vw / 2;
        let cy = vh / 2;

        if (triggerEl && typeof triggerEl.getBoundingClientRect === 'function') {
            const rect = triggerEl.getBoundingClientRect();
            if (rect.width > 0 || rect.height > 0) {
                cx = rect.left + rect.width / 2;
                cy = rect.top + rect.height / 2;
            }
        }

        const maxRadius = Math.hypot(Math.max(cx, vw - cx), Math.max(cy, vh - cy));
        const toX = (x) => `${(x / vw) * 100}%`;
        const toY = (y) => `${(y / vh) * 100}%`;
        const toRadius = (r) => `${(r / (Math.hypot(vw, vh) / Math.SQRT2)) * 100}%`;

        const startClip = `circle(0% at ${toX(cx)} ${toY(cy)})`;
        const endClip = `circle(${toRadius(maxRadius)} at ${toX(cx)} ${toY(cy)})`;

        const vt = document.startViewTransition(() => {
            applyThemeFn();
        });

        vt.ready
            .then(() => {
                if (typeof document.documentElement.animate === 'function') {
                    document.documentElement.animate(
                        { clipPath: [startClip, endClip] },
                        {
                            duration: 420,
                            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
                            pseudoElement: '::view-transition-new(root)'
                        }
                    );
                }
            })
            .catch(() => { /* fallback already applied */ });
    } catch (_e) {
        applyThemeFn();
    }
}

/**
 * Delegated cursor-tracking radial spotlight sheen for hero, KPI, auth, search & notification surfaces.
 */
export function initSpotlightSurfaces() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (window.__spdbSpotlightBound) return;
    if (prefersReducedMotion()) return;
    if (typeof window.matchMedia === 'function') {
        try {
            if (window.matchMedia('(hover: none)').matches) return;
        } catch (_e) { /* ignore */ }
    }

    window.__spdbSpotlightBound = true;
    let activeCard = null;
    let rafId = null;
    let pendingEvent = null;

    const clearCard = (card) => {
        if (!card) return;
        card.style.setProperty('--spot-opacity', '0');
    };

    const flush = () => {
        rafId = null;
        const ev = pendingEvent;
        pendingEvent = null;
        if (!ev) return;

        const target = ev.target && typeof ev.target.closest === 'function'
            ? ev.target.closest(SPOTLIGHT_SELECTOR)
            : null;

        if (!target) {
            if (activeCard) {
                clearCard(activeCard);
                activeCard = null;
            }
            return;
        }

        if (activeCard && activeCard !== target) {
            clearCard(activeCard);
        }
        activeCard = target;

        const rect = target.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const x = Math.round(ev.clientX - rect.left);
        const y = Math.round(ev.clientY - rect.top);
        target.style.setProperty('--spot-x', `${x}px`);
        target.style.setProperty('--spot-y', `${y}px`);
        target.style.setProperty('--spot-opacity', '1');
    };

    document.addEventListener('pointermove', (e) => {
        if (e.pointerType && e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
        if (prefersReducedMotion()) {
            if (activeCard) {
                clearCard(activeCard);
                activeCard = null;
            }
            return;
        }
        pendingEvent = e;
        if (!rafId) {
            rafId = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(flush) : (flush(), null);
        }
    }, { passive: true });

    document.addEventListener('pointerleave', () => {
        if (activeCard) {
            clearCard(activeCard);
            activeCard = null;
        }
    });
}

/**
 * Spring-gliding active navigation pill inside the sidebar menu.
 */
export function initSidebarNavGlide() {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    const navMenu = document.querySelector('.sidebar .nav-menu');
    if (!navMenu) return;
    if (navMenu.dataset.navGlideBound === '1') return;
    navMenu.dataset.navGlideBound = '1';

    let pill = navMenu.querySelector(':scope > .nav-active-pill');
    if (!pill) {
        pill = document.createElement('span');
        pill.className = 'nav-active-pill';
        pill.setAttribute('aria-hidden', 'true');
        navMenu.insertBefore(pill, navMenu.firstChild);
    }

    let hoverPill = navMenu.querySelector(':scope > .nav-hover-pill');
    if (!hoverPill) {
        hoverPill = document.createElement('span');
        hoverPill.className = 'nav-hover-pill';
        hoverPill.setAttribute('aria-hidden', 'true');
        navMenu.insertBefore(hoverPill, navMenu.firstChild);
    }

    let initialized = false;
    let hoverInitialized = false;
    let activeAnim = null;
    let hoverAnim = null;
    let lastPos = null;
    let collapseTimer = null;

    const measureLink = (linkEl) => {
        const menuRect = navMenu.getBoundingClientRect();
        const linkRect = linkEl.getBoundingClientRect();
        const useOffsets = menuRect.width <= 0 || linkRect.width <= 0;
        return {
            useOffsets,
            x: useOffsets ? linkEl.offsetLeft : (linkRect.left - menuRect.left + navMenu.scrollLeft),
            y: useOffsets ? linkEl.offsetTop : (linkRect.top - menuRect.top + navMenu.scrollTop),
            width: useOffsets ? linkEl.offsetWidth : linkRect.width,
            height: useOffsets ? linkEl.offsetHeight : linkRect.height
        };
    };

    const syncNavPill = (immediate = false) => {
        const activeLink = navMenu.querySelector('.nav-link.active');
        const visible = Boolean(
            activeLink &&
            activeLink.style.display !== 'none' &&
            activeLink.offsetHeight > 0 &&
            activeLink.offsetWidth > 0
        );

        if (!visible) {
            pill.style.opacity = '0';
            if (navMenu.classList.contains('has-nav-glide')) {
                navMenu.classList.remove('has-nav-glide');
            }
            return;
        }

        const { useOffsets, x, y, width, height } = measureLink(activeLink);

        if (!navMenu.classList.contains('has-nav-glide')) {
            navMenu.classList.add('has-nav-glide');
        }

        if (activeAnim && typeof activeAnim.stop === 'function') {
            try { activeAnim.stop(); } catch (_e) { /* ignore */ }
            activeAnim = null;
        }

        const skipAnim = immediate || !initialized || prefersReducedMotion() || useOffsets;
        if (skipAnim) {
            pill.style.transform = `translate3d(${x}px, ${y}px, 0)`;
            pill.style.width = `${width}px`;
            pill.style.height = `${height}px`;
            pill.style.opacity = '1';
            lastPos = { x, y, width, height };
            initialized = true;
            return;
        }

        try {
            const targetFrom = lastPos || { x, y, width, height };
            activeAnim = animate(
                pill,
                {
                    x: [targetFrom.x, x],
                    y: [targetFrom.y, y],
                    width: [targetFrom.width, width],
                    height: [targetFrom.height, height],
                    opacity: 1
                },
                SPRING_PRESETS.snappy
            );
        } catch (_e) {
            pill.style.transform = `translate3d(${x}px, ${y}px, 0)`;
            pill.style.width = `${width}px`;
            pill.style.height = `${height}px`;
            pill.style.opacity = '1';
        }
        lastPos = { x, y, width, height };
        initialized = true;
    };

    const moveHoverPill = (linkEl) => {
        if (!linkEl || linkEl.style.display === 'none' || linkEl.offsetHeight <= 0) return;
        const { useOffsets, x, y, width, height } = measureLink(linkEl);
        if (hoverAnim && typeof hoverAnim.stop === 'function') {
            try { hoverAnim.stop(); } catch (_e) { /* ignore */ }
            hoverAnim = null;
        }
        if (!hoverInitialized || prefersReducedMotion() || useOffsets) {
            hoverPill.style.transform = `translate3d(${x}px, ${y}px, 0)`;
            hoverPill.style.width = `${width}px`;
            hoverPill.style.height = `${height}px`;
            hoverPill.style.opacity = '1';
            hoverInitialized = true;
            return;
        }
        try {
            hoverAnim = animate(
                hoverPill,
                { x, y, width, height, opacity: 1 },
                SPRING_PRESETS.snappy
            );
        } catch (_e) {
            hoverPill.style.transform = `translate3d(${x}px, ${y}px, 0)`;
            hoverPill.style.width = `${width}px`;
            hoverPill.style.height = `${height}px`;
            hoverPill.style.opacity = '1';
        }
    };

    const hideHoverPill = () => {
        if (hoverAnim && typeof hoverAnim.stop === 'function') {
            try { hoverAnim.stop(); } catch (_e) { /* ignore */ }
            hoverAnim = null;
        }
        hoverPill.style.opacity = '0';
        hoverInitialized = false;
    };

    syncNavPill(true);

    let lastHoveredLink = null;
    navMenu.addEventListener('pointermove', (e) => {
        const link = e.target && typeof e.target.closest === 'function' ? e.target.closest('.nav-link') : null;
        if (!link || link === lastHoveredLink) return;
        lastHoveredLink = link;
        moveHoverPill(link);
    }, { passive: true });
    navMenu.addEventListener('pointerleave', () => {
        lastHoveredLink = null;
        hideHoverPill();
    });

    if (typeof MutationObserver !== 'undefined') {
        const mo = new MutationObserver((mutations) => {
            const navLinkChanged = mutations.some((m) =>
                m.target &&
                m.target !== navMenu &&
                m.target !== pill &&
                m.target !== hoverPill &&
                m.target.classList &&
                m.target.classList.contains('nav-link')
            );
            if (navLinkChanged) syncNavPill(false);
        });
        mo.observe(navMenu, { attributes: true, attributeFilter: ['class', 'style'], subtree: true });
    }

    const sidebar = navMenu.closest('.sidebar');
    if (typeof ResizeObserver !== 'undefined' && sidebar) {
        const ro = new ResizeObserver(() => syncNavPill(true));
        ro.observe(sidebar);
    }

    const btnCollapse = document.getElementById('btn-toggle-sidebar-rail');
    if (btnCollapse && !btnCollapse.dataset.navGlideCollapseBound) {
        btnCollapse.dataset.navGlideCollapseBound = '1';
        btnCollapse.addEventListener('click', () => {
            clearTimeout(collapseTimer);
            collapseTimer = setTimeout(() => syncNavPill(true), 230);
        });
    }

    window.addEventListener('resize', () => syncNavPill(true));
    window.__spdbSyncNavPill = syncNavPill;
}

/**
 * Animated Copy -> Check icon morph on any copy trigger button.
 */
export function animateCopyMorph(triggerEl, durationMs = 1400) {
    if (!triggerEl || !triggerEl.classList) return;
    triggerEl.classList.add('is-copied');

    let state = copyStateMap.get(triggerEl);
    if (!state) {
        state = { timer: null, originalIconHtml: null, swappedEl: null };
        copyStateMap.set(triggerEl, state);
    }
    if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
    }

    // Swap direct icon child once; preserve text labels and avoid overwriting while already morphed
    if (!state.swappedEl && typeof triggerEl.querySelector === 'function') {
        const iconEl = triggerEl.querySelector(':scope > svg, :scope > i[data-lucide]')
            || triggerEl.querySelector('.sid-action svg, .sid-action i[data-lucide]');
        if (iconEl && iconEl.parentNode) {
            const tpl = document.createElement('template');
            tpl.innerHTML = CHECK_ICON_SVG;
            const checkNode = tpl.content.firstElementChild;
            if (checkNode) {
                const w = iconEl.getAttribute?.('width') || iconEl.style?.width || '';
                const h = iconEl.getAttribute?.('height') || iconEl.style?.height || '';
                if (w) checkNode.setAttribute('width', String(w).replace('px', ''));
                if (h) checkNode.setAttribute('height', String(h).replace('px', ''));
                state.originalIconHtml = iconEl.outerHTML;
                state.swappedEl = checkNode;
                iconEl.parentNode.replaceChild(checkNode, iconEl);
            }
        }
    }

    state.timer = setTimeout(() => {
        triggerEl.classList.remove('is-copied');
        if (state.swappedEl && state.swappedEl.parentNode && state.originalIconHtml) {
            const tpl = document.createElement('template');
            tpl.innerHTML = state.originalIconHtml;
            const restored = tpl.content.firstElementChild;
            if (restored) {
                state.swappedEl.parentNode.replaceChild(restored, state.swappedEl);
                if (window.lucide && typeof window.lucide.createIcons === 'function' && restored.hasAttribute?.('data-lucide')) {
                    try { window.lucide.createIcons({ root: triggerEl }); } catch (_e) { /* ignore */ }
                }
            }
        }
        state.swappedEl = null;
        state.originalIconHtml = null;
        state.timer = null;
    }, durationMs);
}

/**
 * Accessible drag-and-drop sortable list powered by @dnd-kit/dom (pointer, touch & keyboard).
 */
export function createSortableColumnList(
    listEl,
    { itemSelector = '.et-col-row', handleSelector = '.et-drag-handle', onReorder } = {}
) {
    let manager = null;
    let sortables = [];
    let unsubs = [];

    const clearBindings = () => {
        for (const s of sortables) {
            try { s.destroy(); } catch (_e) { /* ignore */ }
        }
        sortables = [];
    };

    const clearDragClasses = () => {
        listEl?.classList?.remove('is-sorting');
        listEl?.querySelectorAll?.('.is-dragging, .is-drop-target').forEach((el) => {
            el.classList.remove('is-dragging', 'is-drop-target');
        });
    };

    const ensureManager = () => {
        if (manager || !listEl || typeof window === 'undefined') return manager;
        try {
            manager = new DragDropManager();
            unsubs.push(
                manager.monitor.addEventListener('dragstart', (event) => {
                    listEl.classList.add('is-sorting');
                    const el = event?.operation?.source?.element;
                    if (el?.classList) el.classList.add('is-dragging');
                })
            );
            unsubs.push(
                manager.monitor.addEventListener('dragover', (event) => {
                    listEl.querySelectorAll('.is-drop-target').forEach((el) => el.classList.remove('is-drop-target'));
                    const targetEl = event?.operation?.target?.element;
                    if (targetEl?.classList && targetEl !== event?.operation?.source?.element) {
                        targetEl.classList.add('is-drop-target');
                    }
                })
            );
            unsubs.push(
                manager.monitor.addEventListener('dragend', (event) => {
                    clearDragClasses();
                    if (!event || event.canceled) return;
                    const sortable = event.operation?.source?.sortable;
                    const fromIdx = sortable?.initialIndex;
                    const toIdx = sortable?.index;
                    if (
                        typeof fromIdx === 'number' &&
                        typeof toIdx === 'number' &&
                        fromIdx !== toIdx &&
                        fromIdx >= 0 &&
                        toIdx >= 0 &&
                        typeof onReorder === 'function'
                    ) {
                        onReorder(fromIdx, toIdx);
                    }
                })
            );
        } catch (_e) {
            manager = null;
        }
        return manager;
    };

    const sync = () => {
        clearBindings();
        if (!listEl) return;
        const mgr = ensureManager();
        if (!mgr) return;
        const rows = Array.from(listEl.querySelectorAll(itemSelector));
        rows.forEach((row, index) => {
            const key = row.getAttribute('data-col-key') || `col-${index}`;
            const handle = row.querySelector(handleSelector) || undefined;
            try {
                const s = new Sortable(
                    {
                        id: key,
                        index,
                        element: row,
                        handle,
                        transition: prefersReducedMotion()
                            ? null
                            : { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
                    },
                    mgr
                );
                sortables.push(s);
            } catch (_e) {
                // Gracefully degrade in non-layout environments (e.g. jsdom)
            }
        });
    };

    const destroy = () => {
        clearBindings();
        clearDragClasses();
        for (const unsub of unsubs) {
            try { unsub?.(); } catch (_e) { /* ignore */ }
        }
        unsubs = [];
        if (manager) {
            try { manager.destroy(); } catch (_e) { /* ignore */ }
            manager = null;
        }
    };

    return { sync, destroy };
}

/**
 * Bootstraps global spotlight sheen & sidebar active nav spring glide once.
 */
export function initMotionEngine() {
    initSpotlightSurfaces();
    initSidebarNavGlide();
    if (typeof window !== 'undefined') {
        window.__spdbMotion = {
            EASE_FN,
            SPRING_PRESETS,
            setAnimatedNumber,
            setStatProgressRing,
            animateViewEntrance,
            animateStaggerList,
            runThemeViewTransition,
            animateCopyMorph,
            animateBankSplitWidths
        };
    }
}
