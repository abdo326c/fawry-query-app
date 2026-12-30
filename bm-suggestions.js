// Suggests a student for a Banque Misr deposit from earlier matches made by hand: the same name on the
// slip was assigned to this student before. Suggestions are only shown; a person always saves the match.
// Also provides the historical name ↔ student ID consistency check across prior BM deposits.
import { normalizePersonName, parseStudentDepositNarrative } from './foreign-transactions.js';

const REASONS = { student: 'same student name', depositor: 'same depositor' };

// One-word names ("محمد") are shared by too many people to mean anything.
function nameKey(name) {
    const n = normalizePersonName(name);
    return n.split(' ').length >= 2 ? n : '';
}
const namesOf = row => [['student', nameKey(row?.extracted_name)], ['depositor', nameKey(row?.handler_name)]].filter(([, key]) => key);

/** Index of the matches people made by hand: "kind:name" -> Map(student_id -> { name, refs }). */
export function buildPastMatchIndex(rows) {
    const index = new Map();
    for (const row of rows || []) {
        const id = String(row?.student_id || '').trim();
        if (!id || row.match_source !== 'manual' || row.id_status !== 'Valid') continue;
        for (const [kind, key] of namesOf(row)) {
            const k = `${kind}:${key}`;
            if (!index.has(k)) index.set(k, new Map());
            const byStudent = index.get(k);
            if (!byStudent.has(id)) byStudent.set(id, { name: '', refs: new Set() });
            const entry = byStudent.get(id);
            entry.name = String(row.matched_student_name || '').trim() || entry.name;
            entry.refs.add(row.reference_number);
        }
    }
    return index;
}

/**
 * Students this deposit's names were matched to before, best first (at most 3):
 * [{ student_id, name, count, reason }]. A parent may pay for several children, so all are listed.
 */
export function suggestFromPastMatches(row, index) {
    if (!index?.size || row?.id_status === 'Valid') return [];
    const found = new Map();
    for (const [kind, key] of namesOf(row)) {
        for (const [id, entry] of index.get(`${kind}:${key}`) || []) {
            const count = [...entry.refs].filter(ref => ref !== row.reference_number).length;
            // The student's own name comes first; a depositor match does not replace it.
            if (count === 0 || found.has(id)) continue;
            found.set(id, { student_id: id, name: entry.name, count, reason: REASONS[kind], byStudentName: kind === 'student' });
        }
    }
    return [...found.values()]
        .sort((a, b) => Number(b.byStudentName) - Number(a.byStudentName) || b.count - a.count)
        .slice(0, 3)
        .map(({ student_id, name, count, reason }) => ({ student_id, name, count, reason }));
}

const stripAlPrefix = (token) => (token.length >= 4 && token.startsWith('ال') ? token.slice(2) : token);

/** Normalizes a student name into comparison tokens (drops single-char and pure numeric tokens, strips leading 'ال'). */
export function tokenizeStudentNameForHistory(name) {
    const norm = normalizePersonName(name || '');
    const keyTokens = norm
        ? norm.split(' ').filter(t => t.length >= 2 && !/^\d+$/.test(t)).map(stripAlPrefix)
        : [];
    return { norm, keyTokens };
}

/**
 * Anti-sibling historical name comparison:
 *  - Exact match of normalized tokens (requires >= 2 tokens), OR
 *  - Subset match for minor omitted middle/family name: shorter side has >= 3 tokens,
 *    first AND second tokens match, and every token of shorter appears in longer.
 */
export function isSameHistoricalStudentName(aKeyTokens, bKeyTokens) {
    if (!Array.isArray(aKeyTokens) || !Array.isArray(bKeyTokens)) return false;
    if (aKeyTokens.length < 2 || bKeyTokens.length < 2) return false;
    if (aKeyTokens.length === bKeyTokens.length && aKeyTokens.every((t, i) => t === bKeyTokens[i])) {
        return true;
    }
    const [shorter, longer] = aKeyTokens.length <= bKeyTokens.length
        ? [aKeyTokens, bKeyTokens]
        : [bKeyTokens, aKeyTokens];
    if (shorter.length < 3) return false;
    if (shorter[0] !== longer[0] || shorter[1] !== longer[1]) return false;
    const longSet = new Set(longer);
    return shorter.every(t => longSet.has(t));
}

function getRowStudentNameForHistory(row) {
    const direct = String(row?.extracted_name || '').trim();
    if (direct) return direct;
    const desc = String(row?.description || row?.item_name || '').trim();
    if (!desc) return '';
    return parseStudentDepositNarrative(desc, row?.transaction_code || '').studentName || '';
}

function makeHistoryEntry(row) {
    if (!row) return null;
    const ref = String(row.reference_number || '').trim();
    const studentId = String(row.student_id || '').trim();
    if (!ref || !studentId || row.id_status !== 'Valid') return null;
    const rawName = getRowStudentNameForHistory(row);
    const { norm, keyTokens } = tokenizeStudentNameForHistory(rawName);
    if (keyTokens.length < 2) return null;
    return {
        reference_number: ref,
        student_id: studentId,
        rawName,
        norm,
        keyTokens,
        exactKey: keyTokens.join(' '),
        prefix2Key: `${keyTokens[0]} ${keyTokens[1]}`,
        matched_student_name: String(row.matched_student_name || '').trim(),
        value_date: String(row.value_date || row.payment_date || row.transaction_date || '').slice(0, 10),
        match_source: String(row.match_source || '').trim()
    };
}

/**
 * Indexes all Valid historical BM deposits with a student name (>= 2 tokens) and Student ID,
 * deduplicated by reference_number, for fast exact and anti-sibling subset lookup.
 */
export function buildHistoricalNameIndex(rows) {
    const exactMap = new Map();
    const prefix2Map = new Map();
    const seenRefs = new Set();
    const entries = [];

    for (const row of rows || []) {
        const entry = makeHistoryEntry(row);
        if (!entry || seenRefs.has(entry.reference_number)) continue;
        seenRefs.add(entry.reference_number);
        entries.push(entry);

        if (!exactMap.has(entry.exactKey)) exactMap.set(entry.exactKey, []);
        exactMap.get(entry.exactKey).push(entry);

        if (!prefix2Map.has(entry.prefix2Key)) prefix2Map.set(entry.prefix2Key, []);
        prefix2Map.get(entry.prefix2Key).push(entry);
    }

    return { exactMap, prefix2Map, entries };
}

/**
 * Checks a single BM deposit against older Valid BM deposits (and optional same-batch rows).
 * Returns { status: 'unchecked' | 'first_time' | 'consistent' | 'conflict', sameIdCount, conflicts }.
 */
export function checkDepositHistoryConsistency(deposit, historyIndex, batchRows = []) {
    const ref = String(deposit?.reference_number || '').trim();
    const studentId = String(deposit?.student_id || '').trim();
    if (!studentId || deposit?.id_status !== 'Valid') {
        return { status: 'unchecked', sameIdCount: 0, conflicts: [] };
    }
    const rawName = getRowStudentNameForHistory(deposit);
    const { keyTokens } = tokenizeStudentNameForHistory(rawName);
    if (keyTokens.length < 2) {
        return { status: 'unchecked', sameIdCount: 0, conflicts: [] };
    }

    const exactKey = keyTokens.join(' ');
    const prefix2Key = `${keyTokens[0]} ${keyTokens[1]}`;
    const candidateByRef = new Map();

    const addCandidate = (entry) => {
        if (!entry || entry.reference_number === ref) return;
        if (!candidateByRef.has(entry.reference_number)) {
            candidateByRef.set(entry.reference_number, entry);
        }
    };

    if (historyIndex?.exactMap?.has(exactKey)) {
        for (const e of historyIndex.exactMap.get(exactKey)) addCandidate(e);
    }
    if (historyIndex?.prefix2Map?.has(prefix2Key)) {
        for (const e of historyIndex.prefix2Map.get(prefix2Key)) addCandidate(e);
    }
    if (Array.isArray(batchRows) && batchRows.length > 0) {
        for (const r of batchRows) {
            const e = makeHistoryEntry(r);
            if (e) addCandidate(e);
        }
    }

    let sameIdCount = 0;
    const conflictById = new Map();

    for (const cand of candidateByRef.values()) {
        if (!isSameHistoricalStudentName(keyTokens, cand.keyTokens)) continue;
        if (cand.student_id === studentId) {
            sameIdCount++;
        } else {
            if (!conflictById.has(cand.student_id)) {
                conflictById.set(cand.student_id, {
                    student_id: cand.student_id,
                    name: cand.matched_student_name || cand.rawName || '',
                    count: 0,
                    refs: [],
                    latestDate: ''
                });
            }
            const bucket = conflictById.get(cand.student_id);
            bucket.count++;
            if (bucket.refs.length < 10) bucket.refs.push(cand.reference_number);
            if (cand.value_date && cand.value_date > bucket.latestDate) {
                bucket.latestDate = cand.value_date;
            }
            if (!bucket.name && cand.matched_student_name) bucket.name = cand.matched_student_name;
        }
    }

    if (conflictById.size > 0) {
        const conflicts = [...conflictById.values()].sort(
            (a, b) => b.count - a.count || b.latestDate.localeCompare(a.latestDate)
        );
        return { status: 'conflict', sameIdCount, conflicts };
    }
    if (sameIdCount > 0) {
        return { status: 'consistent', sameIdCount, conflicts: [] };
    }
    return { status: 'first_time', sameIdCount: 0, conflicts: [] };
}

function formatConflictList(conflicts) {
    return (conflicts || []).map(c => {
        const shownRefs = (c.refs || []).slice(0, 3).join(', ') + ((c.refs || []).length > 3 ? '…' : '');
        return `${c.student_id}${c.count > 1 ? ` (${c.count}×)` : ''}${shownRefs ? ` [ref: ${shownRefs}]` : ''}`;
    }).join('; ');
}

const isArabicScript = (s) => /[\u0600-\u06FF]/.test(String(s || ''));
const COMPANY_NAME_TOKEN_RE = /\b(ltd|llc|inc|corp|company|co|ag|gmbh|foundation|bank)\b/i;

function splitScriptTokens(str, script) {
    const norm = normalizePersonName(str || '');
    if (!norm) return [];
    const tokens = norm.split(' ').filter(t => t.length >= 2 && !/^\d+$/.test(t));
    if (script === 'ar') {
        return tokens.filter(t => isArabicScript(t)).map(stripAlPrefix);
    }
    return tokens.filter(t => /[a-z]/.test(t) && !isArabicScript(t));
}

function isWithinEditDistanceOne(a, b) {
    if (a === b) return true;
    const la = a.length;
    const lb = b.length;
    if (Math.abs(la - lb) > 1) return false;
    let i = 0;
    let j = 0;
    let edits = 0;
    while (i < la && j < lb) {
        if (a[i] === b[j]) {
            i++;
            j++;
        } else {
            if (++edits > 1) return false;
            if (la > lb) i++;
            else if (lb > la) j++;
            else { i++; j++; }
        }
    }
    if (i < la || j < lb) edits++;
    return edits <= 1;
}

function tokensOverlap(slipTokens, dirTokens) {
    const dirSet = new Set(dirTokens);
    for (const st of slipTokens) {
        if (dirSet.has(st)) return true;
        if (dirTokens.some(dt =>
            (dt.length >= 4 && st.length >= 4 && (dt.startsWith(st) || st.startsWith(dt))) ||
            (dt.length >= 5 && st.length >= 5 && /[a-z]/.test(st) && /[a-z]/.test(dt) && isWithinEditDistanceOne(st, dt))
        )) {
            return true;
        }
    }
    return false;
}

/**
 * Teller typo check: compares the name written on the bank slip against the Student Directory
 * record for the assigned Student ID (same-script only, skipping manual fixes, SWIFT transfers,
 * and company/corporate payers).
 */
export function checkDepositDirectoryNameMatch(deposit, studentRecord) {
    if (!deposit || deposit.id_status !== 'Valid' || !deposit.student_id || !studentRecord) {
        return { status: 'unchecked', directoryName: '' };
    }
    if (deposit.match_source === 'manual' || deposit.deposit_method === 'SWIFT Transfer') {
        return { status: 'unchecked', directoryName: '' };
    }
    const rawName = getRowStudentNameForHistory(deposit);
    if (!rawName || COMPANY_NAME_TOKEN_RE.test(rawName)) {
        return { status: 'unchecked', directoryName: '' };
    }
    const directoryName = String(studentRecord.full_name || studentRecord.arabic_name || '').trim();

    const slipAr = splitScriptTokens(rawName, 'ar');
    const slipEn = splitScriptTokens(rawName, 'en');
    const dirAr = [
        ...splitScriptTokens(studentRecord.arabic_name, 'ar'),
        ...splitScriptTokens(studentRecord.guardian_name, 'ar')
    ];
    const dirEn = [
        ...splitScriptTokens(studentRecord.full_name, 'en'),
        ...splitScriptTokens(studentRecord.guardian_name, 'en')
    ];

    const canCompareAr = slipAr.length >= 2 && dirAr.length >= 2;
    const canCompareEn = slipEn.length >= 2 && dirEn.length >= 2;
    if (!canCompareAr && !canCompareEn) {
        return { status: 'unchecked', directoryName };
    }

    if ((canCompareAr && tokensOverlap(slipAr, dirAr)) || (canCompareEn && tokensOverlap(slipEn, dirEn))) {
        return { status: 'match', directoryName };
    }

    return {
        status: 'mismatch',
        directoryName,
        slipName: rawName,
        message: `Teller typo check: ID ${deposit.student_id} belongs to "${directoryName}", which does not match "${rawName}" on the slip.`
    };
}

/**
 * Guards a batch of matched BM deposits against historical name ↔ Student ID conflicts
 * and (optionally, when studentByIdMap is supplied) teller-typo mismatches against the Student Directory:
 *  - First-time names pass cleanly.
 *  - Consistent repeat names are marked 'consistent'.
 *  - Conflicting automatic Student Directory guesses ('name_match') are held back to 'Missing ID'
 *    so a wrong guess is never silently saved.
 *  - Conflicting 'statement_id' / 'manual' rows keep their ID and emit a prominent warning.
 */
export function applyHistoryConsistencyGuard(deposits, historyRows, studentByIdMap = null) {
    const historyIndex = buildHistoricalNameIndex(historyRows || []);
    const byRef = new Map();
    const warnings = [];
    const passed = [];
    const summary = {
        consistentCount: 0,
        firstTimeCount: 0,
        conflictCount: 0,
        heldBackCount: 0,
        directoryMismatchCount: 0
    };

    const rows = (deposits || []).map(dep => {
        const ref = String(dep?.reference_number || '').trim();
        const res = checkDepositHistoryConsistency(dep, historyIndex, deposits);
        let nextRow = dep;

        if (res.status === 'consistent') {
            summary.consistentCount++;
            byRef.set(ref, { ...res, heldBack: false, message: '' });
        } else if (res.status === 'first_time') {
            summary.firstTimeCount++;
            byRef.set(ref, { ...res, heldBack: false, message: '' });
        } else if (res.status !== 'conflict') {
            byRef.set(ref, { ...res, heldBack: false, message: '' });
        } else {
            const rawName = getRowStudentNameForHistory(dep) || 'this student';
            const conflictSummary = formatConflictList(res.conflicts);

            if (dep.match_source === 'name_match') {
                summary.heldBackCount++;
                const candidateId = String(dep.student_id || '').trim();
                const candidateName = String(dep.matched_student_name || '').trim();
                const message = `Auto-match held back: "${rawName}" matched directory ID ${candidateId}, but prior BM deposit(s) used ${conflictSummary}. Verify and assign manually.`;
                warnings.push(`${ref}: ${message}`);
                byRef.set(ref, {
                    ...res,
                    heldBack: true,
                    heldBackCandidateId: candidateId,
                    heldBackCandidateName: candidateName,
                    message
                });
                nextRow = {
                    ...dep,
                    student_id: '',
                    student_level: null,
                    matched_student_name: '',
                    id_status: 'Missing ID',
                    match_source: 'unmatched'
                };
            } else {
                summary.conflictCount++;
                const currentId = String(dep.student_id || '').trim();
                const message = `History conflict: "${rawName}" has ID ${currentId} here, but prior BM deposit(s) used ${conflictSummary}. Double-check before saving.`;
                warnings.push(`${ref}: ${message}`);
                byRef.set(ref, { ...res, heldBack: false, message });
            }
        }

        if (studentByIdMap instanceof Map && nextRow?.id_status === 'Valid' && nextRow?.student_id) {
            const dirCheck = checkDepositDirectoryNameMatch(nextRow, studentByIdMap.get(String(nextRow.student_id).trim()));
            if (dirCheck.status === 'mismatch') {
                summary.directoryMismatchCount++;
                warnings.push(`${ref}: ${dirCheck.message}`);
                const existing = byRef.get(ref) || { status: 'unchecked', sameIdCount: 0, conflicts: [], heldBack: false, message: '' };
                const combinedMessage = existing.message ? `${existing.message} ${dirCheck.message}` : dirCheck.message;
                byRef.set(ref, {
                    ...existing,
                    status: 'conflict',
                    directoryMismatch: dirCheck,
                    message: combinedMessage
                });
            }
        }

        return nextRow;
    });

    if (summary.conflictCount === 0 && summary.heldBackCount === 0 && summary.directoryMismatchCount === 0 && (summary.consistentCount + summary.firstTimeCount) > 0) {
        const parts = [];
        if (summary.consistentCount > 0) {
            parts.push(`${summary.consistentCount} matched prior BM deposit(s) with the same Student ID`);
        }
        if (summary.firstTimeCount > 0) {
            parts.push(`${summary.firstTimeCount} first-time name(s)`);
        }
        passed.push(`Historical name/ID check passed: ${parts.join(', ')}.`);
    }

    return { rows, byRef, summary, warnings, passed };
}
