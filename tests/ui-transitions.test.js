// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { setButtonProgress, clearButtonProgress } from '../app-utils.js';

const uiChromeSrc = fs.readFileSync(path.resolve(__dirname, '..', 'ui-chrome.js'), 'utf8');

describe('High-Craft UI Transitions (Pack 1 & Pack 2)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = `
      <div class="segmented-tabs" id="test-tabs">
        <button class="btn active">All</button>
        <button class="btn">Valid</button>
      </div>
      <input type="checkbox" id="automatch-toggle-unmatched">
      <button type="button" id="btn-test-delete">Delete</button>
      <button type="button" id="btn-test-export">Export</button>
      <table><tbody id="test-tbody"><tr class="skeleton-row"><td>Loading</td></tr></tbody></table>
    `;
    window.__spdbChromeListenersBound = false;
    new Function(uiChromeSrc)();
    document.dispatchEvent(new Event('DOMContentLoaded'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('ui-chrome adds .ui-switch to Auto-Matcher toggle', () => {
    const toggle = document.getElementById('automatch-toggle-unmatched');
    expect(toggle.classList.contains('ui-switch')).toBe(true);
  });

  test('syncSegmentedPills creates .segmented-pill-indicator inside .segmented-tabs', () => {
    const tabs = document.getElementById('test-tabs');
    window.syncSegmentedPills(document);
    expect(tabs.querySelector(':scope > .segmented-pill-indicator')).not.toBeNull();
  });

  test('attachHoldToConfirm blocks short clicks, drains on early release, and fires once after hold', () => {
    const btn = document.getElementById('btn-test-delete');
    const onDelete = vi.fn();
    btn.addEventListener('click', onDelete);
    window.attachHoldToConfirm(btn, 850);

    // 1. Short click is blocked and shakes
    btn.click();
    expect(onDelete).not.toHaveBeenCalled();
    expect(btn.classList.contains('is-hold-shake')).toBe(true);

    // 2. Press and release early drains back without firing
    btn.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(btn.classList.contains('is-holding')).toBe(true);
    vi.advanceTimersByTime(400);
    btn.dispatchEvent(new Event('pointerup', { bubbles: true }));
    expect(btn.classList.contains('is-holding')).toBe(false);
    vi.advanceTimersByTime(600);
    expect(onDelete).not.toHaveBeenCalled();

    // 3. Full press-and-hold fires the real click handler once
    btn.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    vi.advanceTimersByTime(850);
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(btn.classList.contains('is-holding')).toBe(false);
  });

  test('setButtonProgress and clearButtonProgress toggle indeterminate, ratio, and flash classes', () => {
    const btn = document.getElementById('btn-test-export');
    setButtonProgress(btn, null);
    expect(btn.classList.contains('btn-progress-active')).toBe(true);
    expect(btn.classList.contains('is-indeterminate')).toBe(true);

    setButtonProgress(btn, 0.6);
    expect(btn.classList.contains('is-indeterminate')).toBe(false);
    expect(btn.style.getPropertyValue('--btn-progress')).toBe('0.6');

    clearButtonProgress(btn, { flash: true });
    expect(btn.classList.contains('btn-progress-active')).toBe(false);
    expect(btn.classList.contains('btn-progress-flash')).toBe(true);
    vi.advanceTimersByTime(500);
    expect(btn.classList.contains('btn-progress-flash')).toBe(false);
  });

  test('initSkeletonHandoff adds .skeleton-handoff-rows when skeleton rows are replaced with real rows', async () => {
    const tbody = document.getElementById('test-tbody');
    tbody.innerHTML = '<tr><td>Loaded row 1</td></tr><tr><td>Loaded row 2</td></tr>';
    await Promise.resolve();
    expect(tbody.classList.contains('skeleton-handoff-rows')).toBe(true);
    vi.advanceTimersByTime(400);
    expect(tbody.classList.contains('skeleton-handoff-rows')).toBe(false);
  });
});
