// The whole Banque Misr path in a real browser, against the real API and a temporary database:
// import a statement, fix a student ID, export and record in the ERP, import again, undo.
import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { TEST_USER, statementFile } from './test-data.mjs';

test.use({ baseURL: `http://127.0.0.1:${process.env.E2E_API_PORT || 4174}` });

const september = (over = {}) => statementFile({
  name: 'sep.csv', from: '2026-09-01', to: '2026-09-30', opening: 1000,
  deposits: [
    { ref: 'FJB0000000001', amount: 500, date: '2026-09-03', text: 'TEST STUDENT ONE 231000001' },
    { ref: 'FJB0000000002', amount: over.second ?? 750.5, date: '2026-09-10', text: 'UNKNOWN PAYER NAME' }
  ]
});

test('import, fix, ERP export, re-import and undo', async ({ page }) => {
  test.setTimeout(90000);
  const pageErrors = [];
  const serverErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('response', res => { if (res.status() >= 500) serverErrors.push(`${res.status()} ${res.url()}`); });

  const importButton = page.locator('#btn-confirm-foreign-import');
  const previewRow = ref => page.locator(`#foreign-import-preview-body tr[data-ref="${ref}"]`);
  const tableRow = ref => page.locator('#foreign-transactions-body tr.foreign-tx-row', { hasText: ref });
  const upload = async (file) => {
    await page.locator('#btn-show-foreign-import').click();
    await page.locator('#foreign-file-input').setInputFiles(file);
    // The first file also loads the spreadsheet and preview code, which is slow while other tests start.
    await expect(page.locator('#foreign-import-plan')).toBeVisible({ timeout: 15000 });
  };
  const save = async () => {
    await importButton.click();
    await expect(page.locator('#modal-foreign-import')).toBeHidden();
  };

  await page.goto('/');
  await page.locator('#auth-email').fill(TEST_USER.email);
  await page.locator('#auth-password').fill(TEST_USER.password);
  await page.locator('#btn-login').click();
  await expect(page.locator('#auth-overlay')).toBeHidden();
  await page.locator('.nav-link[data-tab="foreign-transactions"]').click();

  // The × closes a loaded statement and nothing is saved
  await upload(september());
  await page.locator('#modal-foreign-import .btn-close').click();
  await expect(page.locator('#modal-foreign-import')).toBeHidden();

  // 1. Import: both deposits are new
  await upload(september());
  await expect(previewRow('FJB0000000001')).toHaveAttribute('data-action', 'new');
  await expect(importButton).toHaveText('Import 2 New Deposits');
  await save();
  await expect(tableRow('FJB0000000001')).toContainText('231000001');
  await expect(tableRow('FJB0000000002')).toContainText('Missing');

  // 2. Fix the deposit without a student ID
  await tableRow('FJB0000000002').locator('.foreign-fix-btn').click();
  await page.locator('#foreign-fix-student-id').fill('231000002');
  await page.locator('#btn-save-foreign-fix').click();
  await expect(tableRow('FJB0000000002')).toContainText('231000002');

  // 3. Export to the ERP file and record the batch
  await page.locator('.nav-link[data-tab="erp-export"]').click();
  await page.locator('#erp-filter-date-from').evaluate((el) => { el._flatpickr ? el._flatpickr.setDate('2026-09-01', true) : (el.value = '2026-09-01'); el.dispatchEvent(new Event('change', { bubbles: true })); });
  await page.locator('#erp-filter-date-to').evaluate((el) => { el._flatpickr ? el._flatpickr.setDate('2026-09-30', true) : (el.value = '2026-09-30'); el.dispatchEvent(new Event('change', { bubbles: true })); });
  await expect(page.locator('#erp-preview-body')).toContainText('FJB0000000001');
  await expect(page.locator('#erp-stat-ready')).toHaveText('2');
  const download = page.waitForEvent('download');
  await page.locator('#btn-export-erp-file').click();
  const confirmExport = page.locator('#btn-confirm-erp-date-export');
  if (await confirmExport.isVisible()) await confirmExport.click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^Dynamics_365_Export_.*\.xlsx$/);
  expect(fs.statSync(await file.path()).size).toBeGreaterThan(1000);
  await page.locator('#erp-batch-number').fill('E2E-BATCH-1');
  await page.locator('#btn-record-erp').click();
  await expect(page.locator('#erp-stat-recorded')).toHaveText('2');

  // 4. The same statement again, with one amount different: nothing new, the posted deposit is locked
  await page.locator('.nav-link[data-tab="foreign-transactions"]').click();
  await upload(september({ second: 800 }));
  await expect(previewRow('FJB0000000001')).toHaveAttribute('data-action', 'same');
  await expect(previewRow('FJB0000000002')).toHaveAttribute('data-action', 'kept');
  await expect(importButton).toHaveText('Save statement record (nothing new)');
  await save();
  await expect(page.locator('#foreign-transactions-body tr.foreign-tx-row')).toHaveCount(2);
  await expect(tableRow('FJB0000000002')).toContainText('750.50');
  await expect(tableRow('FJB0000000002')).toContainText('231000002');

  // 5. November without October: the gap is noticed; the payer matched before is suggested
  await upload(statementFile({
    name: 'nov.csv', from: '2026-11-01', to: '2026-11-30', opening: 9000,
    deposits: [{ ref: 'FJB0000000003', amount: 100, date: '2026-11-05', text: 'UNKNOWN PAYER NAME' }]
  }));
  await expect(page.locator('#foreign-import-integrity')).toContainText('A statement for the days in between is missing');
  await expect(previewRow('FJB0000000003')).toContainText('Suggested: 231000002');
  await save();
  await expect(page.locator('#foreign-transactions-body tr.foreign-tx-row')).toHaveCount(3);

  // 6. Undo November; September stays because it is posted
  await page.locator('[data-dropdown-toggle="foreign-more-actions-menu"]').click();
  await page.locator('#btn-foreign-import-history').click();
  const nov = page.locator('#bm-import-history-root tr', { hasText: 'nov.csv' });
  await nov.getByRole('button', { name: 'Undo import' }).click();
  await expect(page.locator('#custom-confirm-message')).toContainText('1 deposit added by it will be deleted');
  await page.locator('#btn-custom-confirm-ok').click();
  await expect(nov).toContainText('Undone');
  await page.locator('#modal-bm-import-history .btn-close').click();
  await expect(page.locator('#foreign-transactions-body tr.foreign-tx-row')).toHaveCount(2);

  expect(pageErrors).toEqual([]);
  expect(serverErrors).toEqual([]);
});
