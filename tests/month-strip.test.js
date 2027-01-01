// @vitest-environment node
// The month strip: day figures, the month it shows and the words that describe it.
import { describe, expect, test, vi } from 'vitest';

vi.mock('../app-utils.js', () => ({ renderIcons() {} }));
vi.mock('../supabase.js', () => ({ supabase: {} }));
vi.mock('../foreign-transactions.js', () => ({ DEFAULT_FOREIGN_BANK: 'NuMisrUsd5' }));
const { buildStripDays, describeDay, describeWork, shiftMonth, stripMonth, sumStripDays } = await import('../month-strip.js');

const ALL = ['NUADCB136', 'NUADIB64', 'NuMisrUsd5'];
const data = {
    fawry: [
        { day: '2026-12-03', bank: 'NUADCB136', total: 1000, settled_total: 400, invalid_count: 1 },
        { day: '2026-12-03', bank: 'NUADIB64', total: 500, settled_total: 500, invalid_count: 0 }
    ],
    foreign: [{ day: '2026-12-04', total_usd: 100, erp_total_usd: 25, invalid_count: 2 }]
};
const build = (over = {}) => buildStripDays({ month: '2026-12', data, missing: null, banks: ALL, today: '2026-12-20', toEgp: usd => usd * 50, ...over });

describe('month strip', () => {
    test('shows the month of the dates, or the latest one so far when they span several', () => {
        expect(stripMonth('2026-11-05', '2026-11-09', '2026-12-20')).toBe('2026-11');
        expect(stripMonth('2026-12-01', '2026-12-31', '2026-12-20')).toBe('2026-12');
        expect(stripMonth('2020-01-01', '2027-12-31', '2026-12-20')).toBe('2026-12');
        expect(stripMonth('2027-02-01', '2027-02-28', '2026-12-20')).toBe('2027-02');
        expect(shiftMonth('2026-12', 1)).toBe('2027-01');
        expect(shiftMonth('2026-01', -1)).toBe('2025-12');
    });

    test('adds up each day and what is still open', () => {
        const days = build();
        expect(days).toHaveLength(31);
        expect(days[2]).toMatchObject({ fawry: 1500, fawryOpen: 600, fawryIds: 1, future: false });
        expect(days[3]).toMatchObject({ misr: 5000, misrOpen: 3750, misrIds: 2 });
        expect(days[20].future).toBe(true);
        expect(sumStripDays(days)).toEqual({ total: 6500, fawryOpen: 600, misrOpen: 3750, fawryIds: 1, ids: 3, missing: 0, noRate: 0 });
        expect(describeDay(days[2])).toBe('Thursday 3 December: Fawry EGP 1,500 (EGP 600 not settled), 1 payment needs a student ID');
    });

    test('leaves out accounts that are not chosen', () => {
        const s = sumStripDays(build({ banks: ['NUADIB64'] }));
        expect(s).toMatchObject({ total: 500, fawryOpen: 0, misrOpen: 0, ids: 0 });
    });

    test('never counts dollars as pounds when there is no rate', () => {
        const s = sumStripDays(build({ toEgp: () => null }));
        expect(s).toMatchObject({ total: 1500, misrOpen: 0, noRate: 1 });
        expect(describeWork(s)).toContain('1 day without a USD rate left out');
    });

    test('marks missing Fawry days and missing Banque Misr statements', () => {
        const missing = {
            fawry: [{ day: '2026-12-09', bank: 'NUADIB64' }, { day: '2026-11-09', bank: 'NUADIB64' }],
            bm: [
                { kind: 'gap', from: '2026-11-29', to: '2026-12-02' },
                { kind: 'balance', from: '2026-12-10', to: '2026-12-11' },
                { kind: 'late', from: '2026-12-18', to: null }
            ]
        };
        const days = build({ missing });
        expect(days.filter(d => d.missingFawry.length).map(d => d.n)).toEqual([9]);
        expect(days.filter(d => d.missingMisr).map(d => d.n)).toEqual([1, 2, 19, 20]);
        expect(sumStripDays(build({ missing, banks: ['NUADCB136'] })).missing).toBe(0);
    });
});
