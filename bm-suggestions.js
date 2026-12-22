// Suggests a student for a Banque Misr deposit from earlier matches made by hand: the same name on the
// slip was assigned to this student before. Suggestions are only shown; a person always saves the match.
import { normalizePersonName } from './foreign-transactions.js';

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
