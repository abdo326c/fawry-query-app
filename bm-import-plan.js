// Rules for saving a Banque Misr statement, shared by the browser (preview) and the server (save).
// Pure functions only: no imports, no DOM, no database.

/** Student-match columns of a BM deposit that a statement re-import must not wipe. */
export const FOREIGN_STUDENT_MATCH_FIELDS = Object.freeze(['student_id', 'student_level', 'id_status', 'match_source', 'matched_student_name']);

/** Columns that come from the bank statement itself. */
export const BM_STATEMENT_FIELDS = Object.freeze([
    'transaction_ref', 'transaction_code', 'event', 'value_date', 'transaction_date', 'transaction_datetime',
    'amount', 'currency', 'account_number', 'extracted_name', 'handler_name', 'deposit_method', 'description'
]);

const isPosted = r => Boolean(String(r?.erp_batch_number || '').trim());
const text = v => String(v ?? '').trim();
const cents = v => Math.round((Number(v) || 0) * 100);
// Letters and digits only: the Excel and PDF versions of a statement punctuate descriptions differently.
const plainText = v => text(v).normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();
const dateOf = r => text(r?.value_date || r?.transaction_date).slice(0, 10);

/**
 * True when the stored deposit's student match must survive a re-import / re-sync of the same
 * reference: it is already posted to the ERP, it was matched by hand, or it has a Valid student
 * ID while the new parse does not.
 */
export function shouldKeepExistingForeignMatch(existing, incoming) {
    if (!existing) return false;
    if (isPosted(existing)) return true;
    if (text(existing.match_source).toLowerCase() === 'manual') return true;
    return existing.id_status === 'Valid' && incoming?.id_status !== 'Valid';
}

/** The incoming row, with the stored student-match fields kept when they are protected. */
export function mergeExistingForeignMatch(incoming, existing) {
    if (!shouldKeepExistingForeignMatch(existing, incoming)) return incoming;
    const out = { ...incoming };
    for (const f of FOREIGN_STUDENT_MATCH_FIELDS) out[f] = existing[f] ?? null;
    return out;
}

/** What a reviewer is shown, and confirms, about a stored deposit. */
export function bmReviewValues(row) {
    return {
        amount: cents(row?.amount) / 100,
        currency: text(row?.currency).toUpperCase() || 'USD',
        value_date: dateOf(row),
        description: text(row?.description),
        student_id: text(row?.student_id)
    };
}

const FIELD_LABELS = { amount: 'Amount', currency: 'Currency', value_date: 'Date', description: 'Description', student_id: 'Student ID' };

/** Differences between a stored deposit and the statement: [{ field, label, before, after }]. */
export function diffBmDeposit(existing, incoming) {
    const a = bmReviewValues(existing);
    const b = bmReviewValues(incoming);
    const out = [];
    for (const field of Object.keys(FIELD_LABELS)) {
        if (field === 'student_id') {
            // Filling in a missing student is not a conflict; a protected student never changes.
            if (!a.student_id || !b.student_id || shouldKeepExistingForeignMatch(existing, incoming)) continue;
        }
        const same = field === 'description' ? plainText(a[field]) === plainText(b[field]) : a[field] === b[field];
        if (!same) out.push({ field, label: FIELD_LABELS[field], before: a[field], after: b[field] });
    }
    return out;
}

/**
 * Sorts the deposits of a statement against what is stored. One item per reference number:
 *   new      not stored yet
 *   closed   not stored yet, but its month is closed (blocks the import)
 *   same     stored with the same values (`fill`: the statement adds a missing student)
 *   changed  stored with other values; only applied when a person confirms it
 *   kept     stored with other values, but posted to the ERP or in a closed month: never changed
 */
export function planBmImport(incomingRows, existingRows, isClosed = () => false) {
    const existingByRef = new Map((existingRows || []).map(r => [text(r?.reference_number), r]));
    const incomingByRef = new Map();
    const duplicateConflicts = [];
    for (const r of incomingRows || []) {
        const ref = text(r?.reference_number);
        if (!ref) continue;
        const prev = incomingByRef.get(ref);
        if (prev && cents(prev.amount) !== cents(r.amount)) {
            duplicateConflicts.push({ reference_number: ref, amounts: [cents(prev.amount) / 100, cents(r.amount) / 100] });
        }
        incomingByRef.set(ref, r);
    }

    const items = [];
    for (const [ref, incoming] of incomingByRef) {
        const existing = existingByRef.get(ref) || null;
        if (!existing) {
            items.push({ reference_number: ref, action: isClosed(dateOf(incoming)) ? 'closed' : 'new', incoming, existing: null, changes: [], fill: false, reason: '' });
            continue;
        }
        const changes = diffBmDeposit(existing, incoming);
        let locked = '';
        if (isPosted(existing)) locked = 'posted to the ERP';
        else if (isClosed(dateOf(existing)) || (changes.length > 0 && isClosed(dateOf(incoming)))) locked = 'in a closed accounting period';
        const fill = !locked && !text(existing.student_id) && Boolean(text(incoming.student_id))
            && !shouldKeepExistingForeignMatch(existing, incoming);
        let action = 'same';
        if (changes.length > 0) action = locked ? 'kept' : 'changed';
        items.push({ reference_number: ref, action, incoming, existing, changes, fill, reason: changes.length > 0 ? locked : '' });
    }
    const counts = { new: 0, closed: 0, same: 0, changed: 0, kept: 0, fill: 0 };
    for (const it of items) {
        counts[it.action]++;
        if (it.fill) counts.fill++;
    }
    return { items, counts, duplicateConflicts };
}

const fmt = n => (cents(n) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const isNum = v => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));

function nextDay(iso) {
    const d = new Date(`${iso}T00:00:00Z`);
    if (Number.isNaN(d.getTime())) return '';
    d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
}

/**
 * Compares each statement's opening / closing balance with the neighbouring statements of the same
 * account, uploaded now or saved before. A difference means deposits between them are missing.
 * Returns { warnings, passed } (arrays of strings).
 */
export function checkStatementContinuity(statements, savedStatements = []) {
    const warnings = [];
    const passed = [];
    const usable = s => s && text(s.account_number) && s.date_from && s.date_to;
    const uploaded = (statements || []).filter(usable);
    const all = [...uploaded, ...(savedStatements || []).filter(usable)];
    const seen = new Set();
    const label = s => `Account …${text(s.account_number).slice(-4)}`;

    const compare = (earlier, later) => {
        const key = [earlier.account_number, earlier.date_from, earlier.date_to, later.date_from, later.date_to].join('|');
        if (seen.has(key) || !isNum(earlier.closing_balance) || !isNum(later.opening_balance)) return;
        seen.add(key);
        if (cents(earlier.closing_balance) === cents(later.opening_balance)) {
            passed.push(`${label(later)}: the opening balance on ${later.date_from} (${fmt(later.opening_balance)}) continues from the statement ending ${earlier.date_to}.`);
            return;
        }
        const gap = nextDay(earlier.date_to) !== later.date_from;
        warnings.push(`${label(later)}: the statement ending ${earlier.date_to} closed at ${fmt(earlier.closing_balance)}, but the one starting ${later.date_from} opens at ${fmt(later.opening_balance)}. ${gap
            ? 'A statement for the days in between is missing.'
            : 'One of the two statements is incomplete or was changed.'}`);
    };

    for (const s of uploaded) {
        const others = all.filter(o => o !== s && text(o.account_number) === text(s.account_number));
        const before = others.filter(o => o.date_to < s.date_from).sort((a, b) => b.date_to.localeCompare(a.date_to));
        const after = others.filter(o => o.date_from > s.date_to).sort((a, b) => a.date_from.localeCompare(b.date_from));
        if (before[0]) compare(before[0], s);
        if (after[0]) compare(s, after[0]);
        const otherStart = others.find(o => o.date_from === s.date_from && isNum(o.opening_balance) && isNum(s.opening_balance)
            && cents(o.opening_balance) !== cents(s.opening_balance));
        if (otherStart) {
            warnings.push(`${label(s)}: another statement starting ${s.date_from} opens at ${fmt(otherStart.opening_balance)}, this one at ${fmt(s.opening_balance)}.`);
        }
        if (others.length === 0) {
            passed.push(`${label(s)}: first statement saved with its balances, so there is no earlier one to compare it with yet.`);
        }
    }
    return { warnings, passed };
}

/**
 * What undoing an import does to one deposit. Returns { action, reason }:
 *   delete / restore, or keep with the reason, or none when there is nothing to undo.
 */
export function planBmUndoRow(entry, current, { isClosed = () => false, laterImport = false, postedInAr = false } = {}) {
    if (entry.action === 'same') return { action: 'none', reason: '' };
    if (!current) return { action: 'none', reason: 'already deleted' };
    if (isPosted(current)) return { action: 'keep', reason: 'posted to the ERP' };
    if (postedInAr) return { action: 'keep', reason: 'posted in Finance A/R' };
    if (isClosed(dateOf(current)) || (entry.before && isClosed(dateOf(entry.before)))) {
        return { action: 'keep', reason: 'in a closed accounting period' };
    }
    if (laterImport) return { action: 'keep', reason: 'also in a later import' };
    if (entry.action === 'new') return { action: 'delete', reason: '' };
    const now = bmReviewValues(current);
    const saved = bmReviewValues(entry.after);
    for (const f of ['amount', 'currency', 'value_date', 'description']) {
        if (now[f] !== saved[f]) return { action: 'keep', reason: 'edited since the import' };
    }
    return { action: 'restore', reason: '' };
}
