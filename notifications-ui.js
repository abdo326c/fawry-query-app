// Shared notification center: the bell in the top bar. The same list shows in
// Finance A/R's top bar; reading it in either app marks it read in both.
import { supabase } from './supabase.js';
import { renderIcons } from './app-utils.js';
import { escapeHTML } from './rules.js';
import { animateStaggerList } from './motion-engine.js';

const POLL_MS = 300000;
const SEVERITY_ICON = { error: 'alert-octagon', warning: 'alert-triangle', success: 'check-circle', info: 'info' };
const CATEGORY_LABEL = {
    import: 'Import', period: 'Period lock', daily_check: 'Daily check', sync: 'Student sync',
    job: 'Scheduled job', dispute: 'Dispute', batch: 'A/R batch'
};

export function timeAgo(iso, now = Date.now()) {
    const t = new Date(String(iso || '').replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(iso || '')) ? '' : 'Z')).getTime();
    if (!Number.isFinite(t)) return '';
    const s = Math.max(0, Math.round((now - t) / 1000));
    if (s < 60) return 'just now';
    const m = Math.round(s / 60);
    if (m < 60) return `${m} min ago`;
    const h = Math.round(m / 60);
    if (h < 24) return `${h} h ago`;
    const d = Math.round(h / 24);
    if (d < 7) return `${d} day${d === 1 ? '' : 's'} ago`;
    return new Date(t).toLocaleDateString(undefined, { dateStyle: 'medium' });
}

class NotificationsMixin {
    initNotifications() {
        if (this._notifInit) return;
        this._notifInit = true;
        this._notifItems = [];
        const bell = document.getElementById('btn-notifications');
        const panel = document.getElementById('notifications-panel');
        if (!bell || !panel) return;

        bell.addEventListener('click', (e) => {
            e.stopPropagation();
            if (panel.classList.contains('hidden')) this.openNotificationsPanel();
            else this.closeNotificationsPanel();
        });
        document.addEventListener('click', (e) => {
            if (!panel.classList.contains('hidden') && !panel.contains(e.target) && !bell.contains(e.target)) {
                this.closeNotificationsPanel();
            }
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && !panel.classList.contains('hidden')) this.closeNotificationsPanel();
        });
        document.getElementById('btn-notif-more')?.addEventListener('click', () => this.loadNotifications({ older: true }));
        document.getElementById('notif-list')?.addEventListener('click', (e) => {
            const row = e.target.closest('[data-notif-id]');
            if (!row) return;
            const item = this._notifItems.find(n => String(n.id) === row.getAttribute('data-notif-id'));
            if (item) this.openNotificationLink(item);
        });
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && this.currentUser) void this.loadNotifications();
        });
    }

    startNotifications() {
        this.initNotifications();
        void this.loadNotifications();
        clearInterval(this._notifTimer);
        this._notifTimer = setInterval(() => {
            if (document.visibilityState === 'visible' && this.currentUser) void this.loadNotifications();
        }, POLL_MS);
    }

    stopNotifications() {
        clearInterval(this._notifTimer);
        this._notifTimer = null;
        this._notifItems = [];
        this.setNotificationBadge(0);
        this.closeNotificationsPanel();
    }

    setNotificationBadge(n) {
        const badge = document.getElementById('notif-badge');
        const bell = document.getElementById('btn-notifications');
        const prev = Number(this._lastNotifUnreadCount || 0);
        this._lastNotifUnreadCount = n;
        if (badge) {
            badge.textContent = n > 99 ? '99+' : String(n);
            badge.classList.toggle('hidden', !n);
            if (n > prev && n > 0) {
                badge.classList.remove('is-badge-pop');
                void badge.offsetWidth;
                badge.classList.add('is-badge-pop');
            }
        }
        if (bell) {
            bell.title = n ? `Notifications (${n} new)` : 'Notifications';
            bell.setAttribute('aria-label', bell.title);
        }
    }

    async loadNotifications({ older = false } = {}) {
        const list = document.getElementById('notif-list');
        const beforeId = older && this._notifItems.length ? this._notifItems[this._notifItems.length - 1].id : null;
        const { data, error } = await supabase.notifications.list({ limit: 20, beforeId });
        if (error || !data) {
            if (list && !this._notifItems.length) {
                list.innerHTML = '<div class="notif-empty">Notifications could not be loaded. They will be tried again shortly.</div>';
            }
            return null;
        }
        const items = Array.isArray(data.items) ? data.items : [];
        this._notifItems = older ? [...this._notifItems, ...items] : items;
        this._notifLastSeen = Number(data.last_seen_id || 0);
        this.setNotificationBadge(Number(data.unread_count || 0));
        document.getElementById('btn-notif-more')?.classList.toggle('hidden', items.length < 20);
        this.renderNotifications();
        return data;
    }

    renderNotifications() {
        const list = document.getElementById('notif-list');
        if (!list) return;
        if (!this._notifItems.length) {
            list.innerHTML = '<div class="notif-empty">Nothing yet. Imports, period locks, daily checks and job failures will show here.</div>';
            return;
        }
        list.innerHTML = this._notifItems.map((n) => {
            const sev = ['error', 'warning', 'success', 'info'].includes(n.severity) ? n.severity : 'info';
            const where = n.link_app === 'ar' ? 'Finance A/R' : n.link_app === 'payments' ? 'Student Payments' : '';
            const clickable = Boolean(n.link_path);
            const meta = [CATEGORY_LABEL[n.category] || n.category, timeAgo(n.created_at), n.actor].filter(Boolean).join(' · ');
            return `
                <${clickable ? 'button type="button"' : 'div'} class="notif-item is-${sev}${n.unread ? ' is-unread' : ''}" data-notif-id="${escapeHTML(n.id)}"
                    ${clickable ? `title="Open in ${escapeHTML(where || 'this app')}"` : ''}>
                    <span class="notif-icon"><i data-lucide="${SEVERITY_ICON[sev]}"></i></span>
                    <span class="notif-text">
                        <span class="notif-title">${escapeHTML(n.title)}</span>
                        ${n.body ? `<span class="notif-body">${escapeHTML(n.body)}</span>` : ''}
                        <span class="notif-meta">${escapeHTML(meta)}${where && n.link_app === 'ar' ? ' · opens Finance A/R' : ''}</span>
                    </span>
                </${clickable ? 'button' : 'div'}>`;
        }).join('');
        renderIcons(list);
        animateStaggerList(list, '.notif-item', { maxItems: 10, staggerSec: 0.02 });
    }

    async openNotificationsPanel() {
        const panel = document.getElementById('notifications-panel');
        if (!panel) return;
        panel.classList.remove('hidden');
        document.getElementById('btn-notifications')?.setAttribute('aria-expanded', 'true');
        await this.loadNotifications();
        const newest = this._notifItems[0]?.id;
        if (newest && newest > (this._notifLastSeen || 0)) {
            const { error } = await supabase.notifications.markSeen(newest);
            if (!error) {
                this._notifLastSeen = newest;
                this.setNotificationBadge(0);
            }
        }
    }

    closeNotificationsPanel() {
        document.getElementById('notifications-panel')?.classList.add('hidden');
        document.getElementById('btn-notifications')?.setAttribute('aria-expanded', 'false');
    }

    openNotificationLink(item) {
        const path = String(item?.link_path || '').trim();
        if (!path) return;
        this.closeNotificationsPanel();
        if (item.link_app === 'ar') {
            if (typeof this.hasArAccess === 'function' && !this.hasArAccess()) return;
            this.switchToArApp(path.startsWith('/') ? path : `/${path}`);
            return;
        }
        const hash = path.startsWith('#') ? path : `#${path}`;
        if (window.location.hash === hash && typeof this.openSpecialRoute === 'function') {
            const tab = hash.slice(1).split('?')[0];
            if (!this.openSpecialRoute(tab)) this.findNavLinkForTab?.(tab)?.click();
        } else {
            window.location.hash = hash;
        }
    }
}

export function applyNotificationsMixin(AppClass) {
    for (const name of Object.getOwnPropertyNames(NotificationsMixin.prototype)) {
        if (name !== 'constructor') {
            Object.defineProperty(AppClass.prototype, name, Object.getOwnPropertyDescriptor(NotificationsMixin.prototype, name));
        }
    }
}
