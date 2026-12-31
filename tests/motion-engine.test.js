// @vitest-environment jsdom
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../supabase.js', () => ({
  supabase: {
    rpc: vi.fn().mockResolvedValue({ data: null, error: null }),
    from: vi.fn(() => ({ select: vi.fn().mockReturnThis() }))
  }
}));

import {
  EASE_FN,
  setAnimatedNumber,
  setStatProgressRing,
  runThemeViewTransition,
  animateCopyMorph,
  initSidebarNavGlide
} from '../motion-engine.js';
import { Toast } from '../app-utils.js';
import { applyExportTemplatesUiMixin } from '../export-templates-ui.js';

describe('Pack 3 Motion Engine & Tactile UI Integrations', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '';
    delete window.__spdbSpotlightBound;
    delete window.__spdbSyncNavPill;
    delete window.matchMedia;
    delete document.startViewTransition;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('EASE_FN Bézier curves hit exact endpoints and stay monotonic in (0, 1)', () => {
    for (const [name, fn] of Object.entries(EASE_FN)) {
      expect(fn(0), `${name}(0)`).toBe(0);
      expect(fn(1), `${name}(1)`).toBe(1);
      let prev = 0;
      for (const t of [0.1, 0.25, 0.5, 0.75, 0.9]) {
        const v = fn(t);
        expect(v, `${name}(${t})`).toBeGreaterThanOrEqual(prev);
        expect(v, `${name}(${t})`).toBeLessThanOrEqual(1);
        prev = v;
      }
    }
  });

  test('setAnimatedNumber writes exact synchronous textContent and handles invalid/null targets safely', () => {
    const el = document.createElement('div');
    el.id = 'kpi-money';
    document.body.appendChild(el);

    setAnimatedNumber('kpi-money', 'EGP 74,000.00', {
      value: 74000,
      prefix: 'EGP ',
      format: { minimumFractionDigits: 2, maximumFractionDigits: 2 }
    });
    expect(el.textContent).toBe('EGP 74,000.00');

    setAnimatedNumber(el, '98.5%', { value: 98.5, suffix: '%' });
    expect(el.textContent).toBe('98.5%');

    setAnimatedNumber(el, '1,234', { value: 1234 });
    expect(el.textContent).toBe('1,234');

    setAnimatedNumber(el, '—', null);
    expect(el.textContent).toBe('—');

    expect(() => setAnimatedNumber('non-existent-id', '0', { value: 0 })).not.toThrow();
  });

  test('runThemeViewTransition calls applyThemeFn with and without startViewTransition and respects reduced motion', async () => {
    const applyDirect = vi.fn();
    runThemeViewTransition(applyDirect, null);
    expect(applyDirect).toHaveBeenCalledTimes(1);

    const applyVt = vi.fn();
    const animateMock = vi.fn();
    const origAnimate = document.documentElement.animate;
    document.documentElement.animate = animateMock;
    document.startViewTransition = vi.fn((cb) => {
      cb();
      return { ready: Promise.resolve() };
    });

    const btn = document.createElement('button');
    btn.getBoundingClientRect = () => ({ left: 100, top: 20, width: 32, height: 32 });
    runThemeViewTransition(applyVt, btn);
    expect(document.startViewTransition).toHaveBeenCalledTimes(1);
    expect(applyVt).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(animateMock).toHaveBeenCalledTimes(1);

    // Reduced motion bypasses startViewTransition
    document.startViewTransition.mockClear();
    window.matchMedia = vi.fn(() => ({ matches: true }));
    const applyReduced = vi.fn();
    runThemeViewTransition(applyReduced, btn);
    expect(document.startViewTransition).not.toHaveBeenCalled();
    expect(applyReduced).toHaveBeenCalledTimes(1);

    document.documentElement.animate = origAnimate;
  });

  test('animateCopyMorph swaps icon to check SVG, adds .is-copied, and restores after 1400ms', () => {
    const btn = document.createElement('button');
    btn.innerHTML = '<svg class="lucide-copy" width="14" height="14"></svg><span>Copy</span>';
    document.body.appendChild(btn);

    animateCopyMorph(btn, 1400);
    expect(btn.classList.contains('is-copied')).toBe(true);
    expect(btn.querySelector('.copy-morph-check')).not.toBeNull();
    expect(btn.querySelector('.lucide-copy')).toBeNull();

    vi.advanceTimersByTime(1400);
    expect(btn.classList.contains('is-copied')).toBe(false);
    expect(btn.querySelector('.lucide-copy')).not.toBeNull();
    expect(btn.querySelector('.copy-morph-check')).toBeNull();
  });

  test('Toast.show renders Lucide x icon, progress hairline, pauses on mouseenter, and resumes on mouseleave', () => {
    const container = document.createElement('div');
    container.id = 'toast-container';
    document.body.appendChild(container);

    Toast.show('Export completed', 'success');
    const toast = container.querySelector('.toast');
    expect(toast).not.toBeNull();
    expect(toast.querySelector('.toast-close i[data-lucide="x"]')).not.toBeNull();
    const bar = toast.querySelector('.toast-progress-bar');
    expect(bar).not.toBeNull();
    expect(bar.style.animationDuration).toBe('3000ms');

    vi.advanceTimersByTime(1500);
    toast.dispatchEvent(new Event('mouseenter'));
    vi.advanceTimersByTime(5000);
    expect(toast.classList.contains('toast-hiding')).toBe(false);

    toast.dispatchEvent(new Event('mouseleave'));
    vi.advanceTimersByTime(1499);
    expect(toast.classList.contains('toast-hiding')).toBe(false);
    vi.advanceTimersByTime(2);
    expect(toast.classList.contains('toast-hiding')).toBe(true);
    vi.advanceTimersByTime(320);
    expect(container.querySelector('.toast')).toBeNull();
  });

  test('Export Templates modal renders drag handles alongside arrow buttons and reorders cleanly', () => {
    class MockApp {}
    applyExportTemplatesUiMixin(MockApp);
    const app = new MockApp();
    app.exportTemplates = [];
    app.exportTemplateDefaults = {};
    app.hasRole = () => true;

    app.openExportTemplateModal('transactions');
    const modal = document.getElementById('modal-export-templates');
    expect(modal).not.toBeNull();

    const handles = modal.querySelectorAll('.et-drag-handle');
    const moveBtns = modal.querySelectorAll('.et-move-btn');
    expect(handles.length).toBeGreaterThan(2);
    expect(moveBtns.length).toBe(handles.length * 2);

    const firstKeyBefore = modal.querySelectorAll('.et-col-row')[0].getAttribute('data-col-key');
    const secondKeyBefore = modal.querySelectorAll('.et-col-row')[1].getAttribute('data-col-key');
    modal.querySelector('.et-col-row .et-move-btn[data-move="down"]').click();

    const firstKeyAfter = modal.querySelectorAll('.et-col-row')[0].getAttribute('data-col-key');
    const secondKeyAfter = modal.querySelectorAll('.et-col-row')[1].getAttribute('data-col-key');
    expect(firstKeyAfter).toBe(secondKeyBefore);
    expect(secondKeyAfter).toBe(firstKeyBefore);

    modal.querySelector('#et-btn-close').click();
    expect(document.getElementById('modal-export-templates')).toBeNull();
  });

  test('initSidebarNavGlide creates .nav-active-pill and handles class mutations without loops', async () => {
    document.body.innerHTML = `
      <aside class="sidebar">
        <nav class="nav-menu">
          <a href="#dashboard" class="nav-link" data-tab="dashboard">Dashboard</a>
          <a href="#transactions" class="nav-link active" data-tab="transactions">Fawry</a>
        </nav>
      </aside>
    `;
    const links = document.querySelectorAll('.nav-link');
    links.forEach((l, i) => {
      Object.defineProperty(l, 'offsetWidth', { value: 180, configurable: true });
      Object.defineProperty(l, 'offsetHeight', { value: 36, configurable: true });
      Object.defineProperty(l, 'offsetTop', { value: i * 40, configurable: true });
      Object.defineProperty(l, 'offsetLeft', { value: 0, configurable: true });
    });

    initSidebarNavGlide();
    const navMenu = document.querySelector('.sidebar .nav-menu');
    const pill = navMenu.querySelector(':scope > .nav-active-pill');
    const hoverPill = navMenu.querySelector(':scope > .nav-hover-pill');
    expect(pill).not.toBeNull();
    expect(hoverPill).not.toBeNull();
    expect(navMenu.classList.contains('has-nav-glide')).toBe(true);

    // Switch active link and flush microtask observers
    links[1].classList.remove('active');
    links[0].classList.add('active');
    await Promise.resolve();
    expect(pill.style.opacity).toBe('1');
  });

  test('setStatProgressRing creates SVG ring, preserves .stat-icon, and clamps 0/50/100%', () => {
    document.body.innerHTML = `
      <div class="stat-card">
        <div class="stat-card-header">
          <span class="stat-label">Valid IDs</span>
          <i class="stat-icon"></i>
        </div>
        <div class="stat-value" id="stat-ring-test">0%</div>
      </div>
    `;
    const c = 2 * Math.PI * 14;

    setStatProgressRing('stat-ring-test', 0, 'success');
    const card = document.querySelector('.stat-card');
    expect(card.classList.contains('has-progress-ring')).toBe(true);
    expect(card.querySelector('.stat-icon')).not.toBeNull();
    const fill = card.querySelector('.stat-progress-ring.is-success .ring-fill');
    expect(fill).not.toBeNull();
    expect(Number(fill.dataset.targetOffset)).toBeCloseTo(c, 2);

    setStatProgressRing('stat-ring-test', 50, 'info');
    expect(card.querySelector('.stat-progress-ring.is-info')).not.toBeNull();
    expect(Number(fill.getAttribute('stroke-dashoffset'))).toBeCloseTo(c * 0.5, 2);

    setStatProgressRing('stat-ring-test', 140, 'primary');
    expect(fill.dataset.pct).toBe('100');
    expect(Number(fill.getAttribute('stroke-dashoffset'))).toBeCloseTo(0, 2);

    setStatProgressRing('stat-ring-test', -25, 'primary');
    expect(fill.dataset.pct).toBe('0');
    expect(Number(fill.getAttribute('stroke-dashoffset'))).toBeCloseTo(c, 2);
  });
});
