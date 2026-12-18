// @vitest-environment jsdom
// The notification bell in the top bar: unread badge, panel, mark-as-read, links.
import { expect, test, vi, beforeAll, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';

const html = fs.readFileSync(path.resolve(__dirname, '../index.html'), 'utf8');

const notifications = vi.hoisted(() => ({ list: vi.fn(), markSeen: vi.fn() }));

vi.mock('../supabase.js', () => ({
    supabase: {
        auth: {
            getSession: vi.fn().mockResolvedValue({ data: { session: null } }),
            onAuthStateChange: vi.fn(),
            signOut: vi.fn()
        },
        rpc: vi.fn().mockResolvedValue({ data: [], error: null }),
        from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockResolvedValue({ data: [], error: null }),
            range: vi.fn().mockResolvedValue({ data: [], count: 0, error: null })
        })),
        ar: { getStudent360: vi.fn() },
        notifications
    }
}));

let app;
const items = [
    { id: 7, created_at: new Date(Date.now() - 5 * 60000).toISOString(), category: 'daily_check', severity: 'warning',
      title: 'Daily Fawry check found gaps', body: '2 payments not posted', link_app: 'ar', link_path: '/reconciliation?workspace=pg', unread: true },
    { id: 6, created_at: new Date().toISOString(), category: 'import', severity: 'info',
      title: 'New Fawry import: <b>x</b>.csv', link_app: 'payments', link_path: '#import-history', unread: false }
];

beforeAll(async () => {
    document.documentElement.innerHTML = html.toString();
    await import('../app.js');
    document.dispatchEvent(new Event('DOMContentLoaded'));
    app = window.app;
});

beforeEach(() => {
    document.documentElement.innerHTML = html.toString();
    app._notifInit = false;
    app.currentUser = { email: 'tester@nu.edu.eg', ar_role: 'viewer' };
    notifications.list.mockReset().mockResolvedValue({ data: { items, unread_count: 1, last_seen_id: 6 }, error: null });
    notifications.markSeen.mockReset().mockResolvedValue({ data: { last_seen_id: 7 }, error: null });
});

test('badge shows unread count; opening the panel lists items safely and marks them read', async () => {
    app.initNotifications();
    await app.loadNotifications();
    const badge = document.getElementById('notif-badge');
    expect(badge.classList.contains('hidden')).toBe(false);
    expect(badge.textContent).toBe('1');

    await app.openNotificationsPanel();
    expect(document.getElementById('notifications-panel').classList.contains('hidden')).toBe(false);
    const rows = document.querySelectorAll('#notif-list .notif-item');
    expect(rows).toHaveLength(2);
    expect(rows[0].classList.contains('is-unread')).toBe(true);
    expect(rows[0].textContent).toContain('opens Finance A/R');
    expect(document.querySelector('#notif-list b')).toBeNull();
    expect(notifications.markSeen).toHaveBeenCalledWith(7);
    expect(badge.classList.contains('hidden')).toBe(true);
});

test('links: A/R items switch apps, payments items change the hash', async () => {
    app.switchToArApp = vi.fn();
    app.hasArAccess = () => true;
    app.initNotifications();
    await app.openNotificationsPanel();
    document.querySelector('[data-notif-id="7"]').click();
    expect(app.switchToArApp).toHaveBeenCalledWith('/reconciliation?workspace=pg');
    expect(document.getElementById('notifications-panel').classList.contains('hidden')).toBe(true);

    app.openNotificationLink(items[1]);
    expect(window.location.hash).toBe('#import-history');
});

test('a failed load shows a message and does not mark anything read', async () => {
    notifications.list.mockResolvedValue({ data: null, error: { message: 'down' } });
    app._notifItems = [];
    app.initNotifications();
    await app.openNotificationsPanel();
    expect(document.getElementById('notif-list').textContent).toContain('could not be loaded');
    expect(notifications.markSeen).not.toHaveBeenCalled();
});
