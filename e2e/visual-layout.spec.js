// Real-browser visual & layout smoke checks for the Pivot Dashboard pills & UG/PG badge,
// Export Templates modal, Banque Misr Conflicts filter pill, and Hold-to-Confirm safeguard.
import { expect, test } from '@playwright/test';
import { TEST_USER } from './test-data.mjs';

test.use({ baseURL: `http://127.0.0.1:${process.env.E2E_API_PORT || 4174}` });

async function loginAsAdmin(page) {
  await page.goto('/');
  await page.locator('#auth-email').fill(TEST_USER.email);
  await page.locator('#auth-password').fill(TEST_USER.password);
  await page.locator('#btn-login').click();
  await expect(page.locator('#auth-overlay')).toBeHidden();
}

test.describe('Visual & Layout Smoke Checks', () => {
  test('Pivot Dashboard checklist pills and UG/PG badge render without clipping at 1366x768 and 1280x720', async ({ page }) => {
    const pageErrors = [];
    const serverErrors = [];
    page.on('pageerror', err => pageErrors.push(err.message));
    page.on('response', res => { if (res.status() >= 500) serverErrors.push(`${res.status()} ${res.url()}`); });

    await page.setViewportSize({ width: 1366, height: 768 });
    await loginAsAdmin(page);
    await page.locator('.nav-link[data-tab="dashboard"]').click();
    await expect(page.locator('#dashboard-morning-checklist')).toBeVisible();

    // Populate realistic long values so clipping regressions are caught even on an empty E2E DB.
    await page.evaluate(() => {
      const setVal = (id, text) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.textContent = text;
        el.closest('.checklist-pill')?.classList.remove('hidden', 'is-loading');
      };
      setVal('checklist-invalid-val', '26 need fix');
      setVal('checklist-missing-imports-val', 'Banque Misr not checked');
      setVal('checklist-unmapped-val', 'All mapped ✓');
      setVal('checklist-unsettled-val', '19,534 (EGP 305,817,592.34)');
      setVal('checklist-erp-val', '45,589 ready');
      setVal('checklist-ar-unposted-val', '2,048 to post (EGP 54,918,529.39)');
      setVal('checklist-ar-check-val', '18 gap(s)');

      const insights = document.getElementById('dashboard-exec-insights');
      if (insights) {
        insights.innerHTML = `<span class="badge" id="e2e-ugpg-badge" style="background: rgba(56, 189, 248, 0.14); color: #38bdf8; border: 1px solid rgba(56, 189, 248, 0.35);">UG 96% (EGP 26,509,577.56) • PG 4% (EGP 1,090,000.00)</span>`;
      }
    });

    for (const vp of [{ width: 1366, height: 768 }, { width: 1280, height: 720 }]) {
      await page.setViewportSize(vp);
      const report = await page.evaluate(() => {
        const issues = [];
        document.querySelectorAll('#dashboard-morning-checklist .checklist-pill:not(.hidden)').forEach(pill => {
          const action = pill.getAttribute('data-checklist-action') || 'unknown';
          if (pill.scrollWidth > pill.clientWidth + 2) {
            issues.push(`pill ${action} horizontal overflow: scroll=${pill.scrollWidth} client=${pill.clientWidth}`);
          }
          const label = pill.querySelector('.checklist-label');
          const value = pill.querySelector('.checklist-value');
          if (label && label.scrollWidth > label.clientWidth + 2) {
            issues.push(`pill ${action} label clipped: scroll=${label.scrollWidth} client=${label.clientWidth}`);
          }
          if (value && value.scrollWidth > value.clientWidth + 2) {
            issues.push(`pill ${action} value clipped: scroll=${value.scrollWidth} client=${value.clientWidth}`);
          }
          if (label && value) {
            const lr = label.getBoundingClientRect();
            const vr = value.getBoundingClientRect();
            if (lr.bottom > vr.top + 2) {
              issues.push(`pill ${action} label overlaps value: labelBottom=${lr.bottom.toFixed(1)} valueTop=${vr.top.toFixed(1)}`);
            }
          }
        });
        const ugpg = document.getElementById('e2e-ugpg-badge');
        if (ugpg) {
          const cs = getComputedStyle(ugpg);
          if (cs.maxWidth !== 'none') {
            issues.push(`ugpg badge has max-width cap: ${cs.maxWidth}`);
          }
          if (ugpg.scrollWidth > ugpg.clientWidth + 2) {
            issues.push(`ugpg badge clipped: scroll=${ugpg.scrollWidth} client=${ugpg.clientWidth}`);
          }
        }
        return issues;
      });
      expect(report, `Dashboard layout issues at ${vp.width}x${vp.height}`).toEqual([]);
    }

    expect(pageErrors).toEqual([]);
    expect(serverErrors).toEqual([]);
  });

  test('Export Templates modal fits cleanly and Hold-to-Confirm blocks accidental clicks', async ({ page }) => {
    const pageErrors = [];
    const serverErrors = [];
    page.on('pageerror', err => pageErrors.push(err.message));
    page.on('response', res => { if (res.status() >= 500) serverErrors.push(`${res.status()} ${res.url()}`); });

    await page.setViewportSize({ width: 1366, height: 768 });
    await loginAsAdmin(page);
    await page.locator('.nav-link[data-tab="transactions"]').click();
    await page.locator('[data-export-gear="transactions"]').click();

    const modal = page.locator('#modal-export-templates');
    await expect(modal).toBeVisible();
    await expect(modal.locator('#et-template-select')).toBeVisible();
    await expect(modal.locator('#et-name-input')).toBeVisible();
    await expect(modal.locator('#et-btn-export-now')).toBeVisible();

    // Switch format to CSV and ensure no control clips outside modal-content
    const csvBtn = modal.locator('[data-et-format="csv"]');
    await csvBtn.click();
    await expect(csvBtn).toHaveClass(/active/);

    const overflowIssues = await page.evaluate(() => {
      const content = document.querySelector('#modal-export-templates .export-templates-content');
      if (!content) return ['missing modal content'];
      const cr = content.getBoundingClientRect();
      const issues = [];
      ['#et-template-select', '#et-name-input', '#et-btn-save-new', '#et-btn-delete'].forEach(sel => {
        const el = content.querySelector(sel);
        if (!el) return;
        const r = el.getBoundingClientRect();
        if (r.right > cr.right + 2) {
          issues.push(`${sel} overflows modal right (${r.right.toFixed(1)} > ${cr.right.toFixed(1)})`);
        }
      });
      return issues;
    });
    expect(overflowIssues).toEqual([]);

    // Hold-to-Confirm safeguard on #et-btn-delete (enabled temporarily on a harmless spy handler check)
    const delBtn = modal.locator('#et-btn-delete');
    await expect(delBtn).toHaveClass(/btn-hold-confirm/);
    const holdCheck = await page.evaluate(async () => {
      const btn = document.getElementById('et-btn-delete');
      if (!btn) return { ok: false, reason: 'missing delete button' };
      const wasDisabled = btn.disabled;
      btn.disabled = false;
      let fired = 0;
      const onClick = (e) => { fired++; e.stopImmediatePropagation(); };
      btn.addEventListener('click', onClick);

      // Short tap must NOT confirm
      btn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
      const heldClassOnDown = btn.classList.contains('is-holding');
      await new Promise(r => setTimeout(r, 120));
      btn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
      btn.click();
      const firedAfterShortTap = fired;

      // Sustained hold past 850ms MUST confirm once
      btn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
      await new Promise(r => setTimeout(r, 980));
      const firedAfterHold = fired;

      btn.removeEventListener('click', onClick);
      btn.disabled = wasDisabled;
      return { ok: true, heldClassOnDown, firedAfterShortTap, firedAfterHold };
    });
    expect(holdCheck).toEqual({ ok: true, heldClassOnDown: true, firedAfterShortTap: 0, firedAfterHold: 1 });

    await modal.locator('#et-btn-close').click();
    await expect(modal).toBeHidden();

    expect(pageErrors).toEqual([]);
    expect(serverErrors).toEqual([]);
  });

  test('Banque Misr Conflicts filter pill is visible, clickable, and unclipped', async ({ page }) => {
    const pageErrors = [];
    const serverErrors = [];
    page.on('pageerror', err => pageErrors.push(err.message));
    page.on('response', res => { if (res.status() >= 500) serverErrors.push(`${res.status()} ${res.url()}`); });

    await page.setViewportSize({ width: 1366, height: 768 });
    await loginAsAdmin(page);
    await page.locator('.nav-link[data-tab="foreign-transactions"]').click();

    const pill = page.locator('#btn-foreign-filter-conflicts');
    await expect(pill).toBeVisible();
    await pill.click();
    await expect(pill).toHaveClass(/btn-primary/);

    // Measure the label itself: scrollWidth also counts the decorative hover shine (.btn-primary::after).
    const clipped = await pill.evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const label = range.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      return label.width === 0 || label.left < box.left - 1 || label.right > box.right + 1
        || label.top < box.top - 1 || label.bottom > box.bottom + 1;
    });
    expect(clipped).toBe(false);

    expect(pageErrors).toEqual([]);
    expect(serverErrors).toEqual([]);
  });
});
