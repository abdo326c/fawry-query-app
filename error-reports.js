// Tells the admins when something breaks in a user's browser. Reports hold the kind of error and
// where in the code it happened; student and staff data is removed first (error-scrub.js).
import { cleanErrorReport, stackFrames } from './error-scrub.js';

const MAX_REPORTS_PER_PAGE = 10;
// Not faults of this app: browser noise, extensions, lost connections.
const IGNORED = /ResizeObserver loop|^Script error\.?$|chrome-extension:|moz-extension:|Failed to fetch|NetworkError|Load failed|AbortError/i;

let transport = null;
let context = { isSignedIn: () => false, getView: () => '' };
let sent = new Set();

export function reportError(error, { type = '' } = {}) {
    try {
        if (!transport || !context.isSignedIn() || sent.size >= MAX_REPORTS_PER_PAGE) return false;
        const message = String(error?.message ?? error ?? '');
        if (!message || IGNORED.test(message) || IGNORED.test(String(error?.name || '')) || IGNORED.test(String(error?.stack || ''))) return false;
        const report = cleanErrorReport({
            type: type || error?.name || 'Error',
            message,
            frames: stackFrames(error?.stack),
            view: context.getView()
        });
        const key = `${report.type}|${report.message}|${report.frames[0] || ''}`;
        if (sent.has(key)) return false;
        sent.add(key);
        Promise.resolve(transport(report)).catch(() => {});
        return true;
    } catch {
        return false; // reporting must never cause a second error
    }
}

/** send(report) delivers one report; it must not throw or report its own failure. */
export function installErrorReporting({ send, isSignedIn, getView }) {
    transport = send;
    context = { isSignedIn, getView };
    if (typeof window === 'undefined' || window.__errorReportingInstalled) return;
    window.__errorReportingInstalled = true;
    window.addEventListener('error', e => {
        if (e.error || e.message) reportError(e.error || { message: e.message });
    });
    window.addEventListener('unhandledrejection', e => reportError(e.reason));
}

/** Test helper: forget what was already sent. */
export function resetErrorReporting() {
    sent = new Set();
}
