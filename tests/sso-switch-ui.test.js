// @vitest-environment jsdom
// A handoff link (#sso=…) must not silently replace another user's session, and a browser
// with no session must not keep the previous user's cached student data.
import { expect, test, vi, beforeAll, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';

const html = fs.readFileSync(path.resolve(__dirname, '../index.html'), 'utf8');

const auth = vi.hoisted(() => ({
    getSession: vi.fn(),
    peekSsoTicket: vi.fn(),
    exchangeSsoTicket: vi.fn(),
    onAuthStateChange: vi.fn(),
    signOut: vi.fn()
}));

vi.mock('../supabase.js', () => ({
    supabase: {
        auth,
        rpc: vi.fn().mockResolvedValue({ data: [], error: null }),
        from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockResolvedValue({ data: [], error: null }),
            range: vi.fn().mockResolvedValue({ data: [], count: 0, error: null })
        })),
        ar: { getStudent360: vi.fn() },
        notifications: { list: vi.fn().mockResolvedValue({ data: null, error: null }), markSeen: vi.fn() }
    }
}));

let app;
const sessionFor = (email) => ({ data: { session: { cookie_auth: true, user: { id: email, email } } } });

beforeAll(async () => {
    document.documentElement.innerHTML = html.toString();
    auth.getSession.mockResolvedValue({ data: { session: null } });
    await import('../app.js');
    document.dispatchEvent(new Event('DOMContentLoaded'));
    app = window.app;
});

beforeEach(() => {
    document.documentElement.innerHTML = html.toString();
    for (const fn of Object.values(auth)) fn.mockReset();
    app.setupUser = vi.fn();
    app.clearCachedPersonalData = vi.fn();
    window.customConfirm = vi.fn();
    auth.exchangeSsoTicket.mockResolvedValue({ data: { session: sessionFor('b@nu.edu.eg').data.session }, error: null });
});

const arrive = async () => {
    window.history.replaceState(null, '', '/#sso=ticket123');
    await app.initAuth();
};

test('signed in as someone else: asks first, and keeps the current session when declined', async () => {
    auth.getSession.mockResolvedValue(sessionFor('a@nu.edu.eg'));
    auth.peekSsoTicket.mockResolvedValue({ data: { email: 'b@nu.edu.eg' }, error: null });
    window.customConfirm.mockResolvedValue(false);
    await arrive();
    expect(window.customConfirm).toHaveBeenCalledTimes(1);
    expect(window.customConfirm.mock.calls[0][0]).toContain('b@nu.edu.eg');
    expect(auth.exchangeSsoTicket).not.toHaveBeenCalled();
    expect(app.setupUser).toHaveBeenCalledWith(expect.objectContaining({ email: 'a@nu.edu.eg' }));
    expect(window.location.hash).toBe('');
});

test('signed in as someone else: switches when confirmed', async () => {
    auth.getSession.mockResolvedValue(sessionFor('a@nu.edu.eg'));
    auth.peekSsoTicket.mockResolvedValue({ data: { email: 'b@nu.edu.eg' }, error: null });
    window.customConfirm.mockResolvedValue(true);
    await arrive();
    expect(auth.exchangeSsoTicket).toHaveBeenCalledWith('ticket123');
    expect(app.setupUser).toHaveBeenCalledWith(expect.objectContaining({ email: 'b@nu.edu.eg' }));
});

test('same user, or nobody signed in: no question, the ticket is used as before', async () => {
    auth.getSession.mockResolvedValue(sessionFor('b@nu.edu.eg'));
    auth.peekSsoTicket.mockResolvedValue({ data: { email: 'b@nu.edu.eg' }, error: null });
    await arrive();
    expect(window.customConfirm).not.toHaveBeenCalled();
    expect(auth.exchangeSsoTicket).toHaveBeenCalledTimes(1);

    auth.exchangeSsoTicket.mockClear();
    auth.getSession.mockResolvedValue({ data: { session: null } });
    await arrive();
    expect(auth.peekSsoTicket).toHaveBeenCalledTimes(1); // only from the first arrival
    expect(auth.exchangeSsoTicket).toHaveBeenCalledTimes(1);
});

test('no session at start-up clears cached student data', async () => {
    auth.getSession.mockResolvedValue({ data: { session: null } });
    window.history.replaceState(null, '', '/');
    await app.initAuth();
    expect(app.clearCachedPersonalData).toHaveBeenCalled();
    expect(app.setupUser).not.toHaveBeenCalled();
});
