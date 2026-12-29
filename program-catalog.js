/**
 * Turns any recorded program name (old or new) into the clean one, with its level.
 *
 *   "(UG) Undergraduate / Bachelor of Science / Computer_Science-25" -> Computer Science, UG
 *
 * Used by the browser and by the API. backend/program_catalog.py in Finance A/R follows the
 * same steps on the same data; tests/program-catalog-cases.json is checked by both.
 */
import CATALOG from './program-catalog-data.js';

export { CATALOG };

const TAG_RE = /^\s*[([]\s*(UG|PG)\s*[)\]]\s*/i;
const KINDS = ['UG', 'MASTER', 'PHD', 'DIPLOMA'];
const MIN_PREFIX = 24; // the student system cuts names at ~38 characters
const PLACEHOLDERS = { UG: 'Undeclared', MASTER: 'Master (General)', PHD: 'PhD (General)' };
const DEGREE_ONLY_RE = /^(?:undergraduate|graduate|postgraduate|phd|ph\.d\.?|master|masters|diploma|bachelor(?: of (?:science|arts|engineering|business))?|master of (?:science|engineering))$/i;

/** Lower case, no punctuation, no "and", no curriculum version (-20, -23, -25, -old). */
export function programKey(text) {
    return String(text ?? '').trim().toLowerCase()
        .replace(/[-_ ]*(?:old|(?:20)?\d{2})$/, '')
        .replace(/\band\b/g, '')
        .replace(/[^a-z0-9]/g, '');
}

const BY_NAME = new Map(CATALOG.programs.map(p => [p.name, p]));
const BY_KEY = new Map(CATALOG.programs.map(p => [programKey(p.name), p]));

function only(names) {
    const set = new Set(names);
    return set.size === 1 ? [...set][0] : null;
}

function lookupInKind(kind, key) {
    const aliases = CATALOG.aliases[kind];
    if (Object.hasOwn(aliases, key)) return aliases[key];
    if (key.length < MIN_PREFIX) return null;
    return only(Object.keys(aliases)
        .filter(a => a.length >= MIN_PREFIX && (a.startsWith(key) || key.startsWith(a)))
        .map(a => aliases[a]));
}

/** What kind of degree the parts before the program name describe. */
function kindOf(parts) {
    if (/undergrad/i.test(parts[0] || '') || parts.some(p => /bachelor/i.test(p))) return 'UG';
    if (parts.some(p => /^ph\.?d|doctor/i.test(p))) return 'PHD';
    if (parts.some(p => /diploma/i.test(p))) return 'DIPLOMA';
    if (parts.some(p => /master|graduate/i.test(p))) return 'MASTER';
    return null;
}

function keywordLevel(text) {
    if (/\b(undergraduate|undergrad|bachelor|ug)\b/i.test(text)) return 'UG';
    if (/\b(postgraduate|post\s*grad|graduate|masters?|msc|mba|phd|doctorate|diploma|pg)\b/i.test(text)) return 'PG';
    return null;
}

function findProgram(text, tag) {
    const key = programKey(text);
    if (Object.hasOwn(CATALOG.text, key)) return CATALOG.text[key];
    if (BY_KEY.has(key)) return BY_KEY.get(key).name;

    const parts = text.split(/\s+\/\s+/).map(p => p.trim()).filter(Boolean);
    const name = parts[parts.length - 1] || '';
    if (parts.length > 1 && !DEGREE_ONLY_RE.test(name)) {
        const kind = kindOf(parts.slice(0, -1));
        const partKey = programKey(name);
        const inKind = kind && lookupInKind(kind, partKey);
        if (inKind) return inKind;
        const exact = BY_KEY.get(partKey);
        if (exact) return exact.name;
        // e.g. an Executive MBA filed under "Undergraduate / Bachelor of Arts": the program decides.
        return only(KINDS.filter(k => k !== kind).map(k => lookupInKind(k, partKey)).filter(Boolean));
    }
    // Only a level and a degree, no program name ("Undergraduate / Bachelor of Science").
    if (parts.length > 1 && parts.every(p => DEGREE_ONLY_RE.test(p))) return PLACEHOLDERS[kindOf(parts)] || null;
    if (parts.length === 1) return only(KINDS.map(k => lookupInKind(k, key)).filter(Boolean).filter(n => !tag || BY_NAME.get(n).level === tag));
    return null;
}

const memo = new Map();

/**
 * { program, level, known, placeholder }. known: the name is on the clean list. An unknown name
 * is kept as written (without its level tag), with the level its text states, if any.
 */
export function recognizeProgram(raw) {
    const input = String(raw ?? '');
    const cached = memo.get(input);
    if (cached) return cached;
    const tag = (TAG_RE.exec(input)?.[1] || '').toUpperCase() || null;
    const text = input.replace(TAG_RE, '').trim();
    let result;
    if (!text || /^(?:ug|pg)$/i.test(text)) {
        result = { program: null, level: null, known: false, placeholder: false };
    } else {
        const name = findProgram(text, tag);
        result = name
            ? { program: name, level: BY_NAME.get(name).level, known: true, placeholder: Object.values(PLACEHOLDERS).includes(name) }
            : { program: text, level: tag || keywordLevel(text), known: false, placeholder: false };
    }
    Object.freeze(result);
    if (memo.size > 5000) memo.clear();
    memo.set(input, result);
    return result;
}

/** 'UG' / 'PG' of a program on the clean list (under any of its names), else null. */
export function knownProgramLevel(raw) {
    const r = recognizeProgram(raw);
    return r.known ? r.level : null;
}

/**
 * A student's level: the program decides (its tag, then the clean list), then the saved level,
 * then words in an unknown program, then the student ID (9xxxxxx = PG, 9 digits = UG). null: unknown.
 */
export function studentLevel({ program, level, student_id: studentId } = {}) {
    const tag = (TAG_RE.exec(String(program ?? ''))?.[1] || '').toUpperCase();
    const r = recognizeProgram(program);
    const found = (r.program && tag) || (r.known && r.level) || normalizeLevel(level) || r.level;
    if (found) return found;
    const sid = String(studentId ?? '').trim();
    if (/^9\d{6}$/.test(sid)) return 'PG';
    return /^\d{9}$/.test(sid) ? 'UG' : null;
}

export function normalizeLevel(raw) {
    const v = String(raw ?? '').replace(/[()[\]\s]/g, '').toUpperCase();
    return v === 'UG' || v === 'PG' ? v : null;
}

const COLLEGE_NAME = new Map(CATALOG.colleges.map(c => [c.code, c.name]));

/** Same steps as map_college_code() in Finance A/R's helpers.py: tuition rates depend on this code. */
export function collegeCode(raw) {
    const text = String(raw ?? '').trim().toLowerCase().split(/\s+/).join(' ');
    if (!text) return null;
    if (Object.hasOwn(CATALOG.collegeAliases, text)) return CATALOG.collegeAliases[text];
    if (COLLEGE_NAME.has(text.toUpperCase())) return text.toUpperCase();
    const has = (...words) => words.some(w => text.includes(w));
    if (has('biotech', 'food safety')) return 'BIO_TECH';
    if (has('mot', 'management of tech')) return 'MOT';
    if (has('computer', 'informatics', 'artificial intelligence', 'cyber', 'software', 'big data', 'information security', 'information technology', 'computational drug discovery')) return 'IT_CS';
    if (has('business', 'bba', 'mba', 'banking', 'fintech')) return 'BBA';
    if (text.includes('environmental engineering') && text.includes('data')) return 'EEE';
    if (has('engineering', 'architecture', 'mechatronics', 'ece', 'meng', 'microelectronic', 'msd ')) return 'ENG';
    if (has('executive education')) return 'EXEC';
    if (has('education')) return 'EDU';
    return null;
}

/** The clean college name; an unknown college is kept as written. */
export function cleanCollege(raw) {
    const text = String(raw ?? '').trim();
    if (!text) return null;
    return COLLEGE_NAME.get(collegeCode(text)) || text;
}

/** The college a program normally belongs to, or null. */
export function programCollege(raw) {
    const p = BY_NAME.get(recognizeProgram(raw).program);
    return p?.college ? COLLEGE_NAME.get(p.college) : null;
}

/**
 * Cleans the program, level and college of a student row that is about to be saved. Only the
 * fields the row carries are touched; the level follows the program whenever that is known.
 */
export function cleanStudentRow(row) {
    if (!row || typeof row !== 'object') return row;
    const out = { ...row };
    if (out.college !== undefined) out.college = cleanCollege(out.college);
    if (out.level !== undefined) out.level = normalizeLevel(out.level);
    if (out.program !== undefined) {
        const r = recognizeProgram(out.program);
        out.program = r.program;
        if (r.known) out.level = r.level;
        else if (!out.level && r.level) out.level = r.level;
    }
    return out;
}
