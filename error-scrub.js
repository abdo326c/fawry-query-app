// Removes student and staff data from error reports. Used by the browser before sending and again by
// the server before storing. Pure functions only.

const MAX_MESSAGE = 300;
const MAX_FRAMES = 5;

/** Keeps the shape of an error message, not the data in it. */
export function scrubErrorText(value, max = MAX_MESSAGE) {
    return String(value ?? '')
        .normalize('NFKC')
        .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[email]')
        .replace(/(https?:\/\/[^\s?#"')]+)[?#][^\s"')]*/g, '$1')
        // "(reading 'name')" is a property name in the code; any other quoted text may be data.
        .replace(/(\(reading ')([\w$]{1,60})('\))|"[^"]*"|'[^']*'|`[^`]*`|“[^”]*”/g, (m, a, b, c) => (a ? `${a}${b}${c}` : '[text]'))
        // Any other alphabet (Arabic names above all): the app's own messages are in English.
        .replace(/[^\p{Script=Latin}\p{Script=Common}]+(?:[\s\p{P}]+[^\p{Script=Latin}\p{Script=Common}]+)*/gu, '[text]')
        // References, student IDs, phone numbers, amounts: any word holding 3 or more digits.
        .replace(/[\w-]*\d[\w-]*(?:[.,]\d+)*/g, m => ((m.match(/\d/g) || []).length >= 3 ? '[number]' : m))
        // Two or more capitalised words in a row look like a person's name.
        .replace(/\b\p{Lu}\p{Ll}+(?:[ -]\p{Lu}\p{Ll}+)+\b/gu, '[text]')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max);
}

/** Source positions from a stack trace: ["functionName file.js:12:5"]. Nothing else is kept. */
export function stackFrames(stack) {
    const frames = [];
    for (const line of String(stack || '').split('\n')) {
        const m = line.match(/(?:^\s*at\s+(?:async\s+)?([\w$.<>[\] ]*?)\s*\(?|^([\w$.<>/]*)@)(?:[a-z-]+:\/\/[^/\s]*)?\/?([\w$./@-]+\.(?:m?js|tsx?))(?:\?[^:\s]*)?:(\d+):(\d+)/);
        if (!m) continue;
        const fn = (m[1] || m[2] || '').trim().slice(0, 60);
        frames.push(`${fn ? `${fn} ` : ''}${m[3].slice(-80)}:${m[4]}:${m[5]}`);
        if (frames.length >= MAX_FRAMES) break;
    }
    return frames;
}

const FRAME_RE = /^(?:[\w$.<>[\]/ ]{1,60} )?[\w$./@-]{1,80}\.(?:m?js|tsx?):\d{1,7}:\d{1,7}$/;

/** The only fields a report may hold, each cleaned again. */
export function cleanErrorReport(raw) {
    const word = (v, max) => String(v ?? '').replace(/[^\w-]/g, '').slice(0, max);
    return {
        type: word(raw?.type, 40) || 'Error',
        message: scrubErrorText(raw?.message) || 'No message',
        frames: (Array.isArray(raw?.frames) ? raw.frames : []).map(String).filter(f => FRAME_RE.test(f)).slice(0, MAX_FRAMES),
        view: word(raw?.view, 40)
    };
}
