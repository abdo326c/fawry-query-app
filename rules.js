// Shared business rules and data helpers.
// Used by the importer (csv-processor.js) and by the UI (app.js) so that
// importing, saving/deleting a fix or mapping and "Re-apply Rules" always give the same result.
// Re-applying always starts from the ORIGINAL imported values (original_student_id and the
// item name kept in check_column), so removing a link, fix or rule is undone correctly.
import { knownProgramLevel, studentLevel } from './program-catalog.js';
import { supabase } from './supabase.js';

export const PAGE_SIZE = 1000; // Supabase/PostgREST default max rows per request

/**
 * Converts Arabic-Indic (٠-٩) and Extended Arabic-Indic (۰-۹) digits to ASCII 0-9.
 */
export function toAsciiDigits(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/[\u0660-\u0669]/g, ch => String(ch.charCodeAt(0) - 0x0660))
        .replace(/[\u06F0-\u06F9]/g, ch => String(ch.charCodeAt(0) - 0x06F0));
}

const JUNK_LINK_VALUES = new Set([
    '0', '00', '000', '-', '--', 'none', 'n/a', 'na', 'null', 'nil', 'no',
    'مش معايا', 'لا يوجد', 'لايوجد'
]);

/**
 * Normalizes common email domain typos seen in Fawry Invoice exports.
 */
export function normalizeEmailDomainTypo(email) {
    const em = String(email || '').toLowerCase().trim();
    if (!em.includes('@')) return em;
    return em
        .replace(/@(nu\.edu\.eh|nu\.ed\.eg|nu\.edu\.com|edu\.nu\.eg|nu\.edu\.e|nu\.edu)$/i, '@nu.edu.eg')
        .replace(/@(gamil\.com|gmial\.com|gmail\.con|gmal\.com|gnail\.com)$/i, '@gmail.com')
        .replace(/@(hotmial\.com|hotmal\.com|hotmail\.con)$/i, '@hotmail.com')
        .replace(/@(yaho\.com|yahoo\.con)$/i, '@yahoo.com');
}

/**
 * Validates a student ID and returns a status string.
 */
export function validateID(id) {
    if (!id) return "Missing ID";
    const idText = String(id).trim().replace(/\u00A0/g, '');
    if (!idText) return "Missing ID";
    const idLength = idText.length;
    const onlyTextLeft = idText.replace(/[0-9]/g, '');

    if (idLength === 17 && idText.toUpperCase().startsWith("DIP")) {
        const remainder = idText.substring(3).replace(/[0-9]/g, '');
        if (remainder === "") return "Valid";
    }

    if (onlyTextLeft !== "") return "Error: Text/Name detected";
    if (idLength < 4) return `Error: ID Too Short (${idLength} digits)`;
    if (idLength > 9) return `Error: ID Too Long (${idLength} digits)`;
    if (idText.startsWith("2") && idLength !== 9) return `Error: Invalid 2-Series Length (${idLength} digits)`;
    return "Valid";
}

/**
 * Returns true if a single mapping label belongs to an ID-exempt category
 * (Dip, Diploma, Workshop, Workshops, Dip & Workshop, etc.).
 */
function isExemptMappingLabel(value) {
    const s = String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!s) return false;
    if (
        s === 'dip' ||
        s === 'diploma' ||
        s === 'workshop' ||
        s === 'workshops' ||
        s === 'dip & workshop' ||
        s === 'dip and workshop'
    ) return true;
    return /\b(dip|diploma|workshops?)\b/i.test(s);
}

/**
 * Returns true if the given transaction or mapping values belong to a category
 * (Dip / Workshop) that does not follow standard tuition Student ID rules.
 */
export function isIdValidationExempt(txOrMapping, secondMapping = null) {
    let m1 = txOrMapping;
    let m2 = secondMapping;
    if (txOrMapping && typeof txOrMapping === 'object') {
        m1 = txOrMapping.mapping;
        m2 = txOrMapping.second_mapping ?? txOrMapping.secondMapping;
    }
    return isExemptMappingLabel(m1) || isExemptMappingLabel(m2);
}

/**
 * Returns the effective ID status for a transaction ('Valid', 'Exempt' for
 * Dip & Workshop non-Valid rows, or the standard validation message).
 */
export function getEffectiveIdStatus(tx) {
    if (!tx) return 'Missing ID';
    const rawStatus = tx.id_status ? String(tx.id_status).trim() : validateID(tx.student_id);
    if (rawStatus === 'Valid') return 'Valid';
    if (rawStatus === 'Exempt' || isIdValidationExempt(tx)) return 'Exempt';
    return rawStatus || 'Missing ID';
}

/**
 * Returns true when a transaction is Valid or Exempt (i.e. not an invalid/missing ID issue).
 */
export function isNonInvalidTransaction(tx) {
    const st = getEffectiveIdStatus(tx);
    return st === 'Valid' || st === 'Exempt';
}

/**
 * Returns the item name as it was originally imported (before any fix or mapping),
 * recovered from check_column which is stored as `${reference_number}-${itemName}`.
 */
export function originalItemName(tx) {
    const ref = String(tx.reference_number ?? '');
    const check = tx.check_column == null ? '' : String(tx.check_column);
    if (check && check.startsWith(ref + '-')) return check.substring(ref.length + 1);
    return tx.item_name;
}

/**
 * Returns the student ID as it was originally imported (before any link or fix).
 * Rows imported before original_student_id existed fall back to the current student_id.
 */
export function originalStudentId(tx) {
    if (tx.original_student_id !== null && tx.original_student_id !== undefined && tx.original_student_id !== '') {
        return tx.original_student_id;
    }
    return tx.student_id;
}

/**
 * Builds the base values for applyBusinessRules from a stored transaction row:
 * always the ORIGINAL imported ID and item name, so removed links/fixes/rules are undone.
 */
export function baseFromTransaction(tx) {
    return { studentId: originalStudentId(tx), itemName: originalItemName(tx) };
}

/**
 * Single source of truth for applying links, manual fixes and item mappings.
 *
 * Order of precedence (most specific wins):
 *   1. Student ID: base value → payment link (custom input value) → manual fix correct_id
 *   2. Item name:  original name → manual fix item_name
 *   3. Mapping rule is looked up on the resulting item name. Its adjusted_item_name is
 *      used only when the manual fix did not set an item name.
 *   4. Manual fix mapping / 2nd mapping override the mapping rule.
 *
 * @param {{studentId:any, itemName:string}} base
 * @param {{link?:object, fix?:object, lookupMapping:(name:string)=>object|undefined}} ctx
 */
export function applyBusinessRules(base, { link, fix, lookupMapping }) {
    let studentId = base.studentId;
    let itemName = base.itemName;
    let mapping = null;
    let secondMapping = null;
    // Where each final value came from: 'original' | 'link' | 'fix' | 'rule'
    const sources = { studentId: 'original', itemName: 'original', mapping: 'original', secondMapping: 'original' };

    const compactId = (val) => {
        if (val === null || val === undefined) return val;
        const compact = toAsciiDigits(String(val)).replace(/[\s\u00A0]+/g, '');
        return /^(DIP)?\d+$/i.test(compact) ? compact.toUpperCase() : val;
    };

    const extractCleanLinkStudentId = (raw) => {
        if (raw === null || raw === undefined) return null;
        const text = toAsciiDigits(String(raw)).trim();
        if (!text) return null;
        const compacted = compactId(text);
        if (validateID(compacted) === 'Valid') return compacted;

        const found = new Set();
        let m;
        // Lookarounds, not consumed separators: two IDs one character apart must both be seen, so the
        // value counts as ambiguous instead of silently taking the first one.
        const dipRe = /(?<![A-Za-z0-9])(DIP[\s\-]*\d{14})(?![A-Za-z0-9])/gi;
        while ((m = dipRe.exec(text)) !== null) {
            const cand = m[1].replace(/[\s\-]+/g, '').toUpperCase();
            if (validateID(cand) === 'Valid') found.add(cand);
        }
        // Exactly 9 digits: a leading 0 makes it a phone number (Cairo landline 02xxxxxxxx), not an ID.
        const nuRe = /(?<!\d)(2\d{8})(?!\d)/g;
        while ((m = nuRe.exec(text)) !== null) {
            if (validateID(m[1]) === 'Valid') found.add(m[1]);
        }
        return found.size === 1 ? [...found][0] : null;
    };

    const baseIsValid = validateID(compactId(studentId)) === 'Valid';

    if (link && link.custom_input_value) {
        // A valid original ID is replaced only when the link value as a whole is an ID, never by an
        // ID picked out of free text.
        const wholeLinkId = compactId(String(link.custom_input_value).trim());
        const cleanLinkId = baseIsValid
            ? (validateID(wholeLinkId) === 'Valid' ? wholeLinkId : null)
            : extractCleanLinkStudentId(link.custom_input_value);
        if (cleanLinkId) {
            studentId = cleanLinkId;
            sources.studentId = 'link';
        } else if (!baseIsValid) {
            // Avoid overwriting a real student name with junk placeholders ("0", "None", "مش معايا")
            const rawLinkTrim = toAsciiDigits(String(link.custom_input_value)).trim().toLowerCase();
            const baseHasName = /[A-Za-z\u0600-\u06FF]{2,}/.test(String(base.studentId || ''));
            if (!(baseHasName && JUNK_LINK_VALUES.has(rawLinkTrim))) {
                studentId = link.custom_input_value;
                sources.studentId = 'link';
            }
        }
    }
    if (fix && fix.correct_id) { studentId = fix.correct_id; sources.studentId = 'fix'; }

    // Remove stray spaces from ID-like values ("2310 00123" → "231000123"); names are left untouched
    studentId = compactId(studentId);

    const fixedName = fix && fix.item_name ? fix.item_name : null;
    if (fixedName) { itemName = fixedName; sources.itemName = 'fix'; }

    let mapDef = lookupMapping ? lookupMapping(String(itemName || '').trim()) : undefined;
    // A fix that renames the item to a name without its own rule keeps the original item's mapping
    if (!mapDef && fixedName && lookupMapping) mapDef = lookupMapping(String(base.itemName || '').trim());
    if (mapDef) {
        if (mapDef.adjusted_item_name && !fixedName) { itemName = mapDef.adjusted_item_name; sources.itemName = 'rule'; }
        mapping = mapDef.mapping || null;
        secondMapping = mapDef.second_mapping || null;
        if (mapping) sources.mapping = 'rule';
        if (secondMapping) sources.secondMapping = 'rule';
    }

    if (fix && fix.mapping) { mapping = fix.mapping; sources.mapping = 'fix'; }
    if (fix && fix.second_mapping) { secondMapping = fix.second_mapping; sources.secondMapping = 'fix'; }

    const rawIdStatus = validateID(studentId);
    const idStatus = (rawIdStatus !== 'Valid' && isIdValidationExempt(mapping, secondMapping))
        ? 'Exempt'
        : rawIdStatus;

    return {
        studentId,
        itemName,
        mapping,
        secondMapping,
        idStatus,
        sources
    };
}

/**
 * Normalizes an item name by collapsing multiple/non-breaking spaces and trimming.
 */
export function normalizeItemName(str) {
    if (str === null || str === undefined) return '';
    return String(str).replace(/[\s\u00A0]+/g, ' ').trim();
}

/**
 * Builds a mapping lookup function from item_mappings rows.
 * Matches by:
 *   1. Exact trimmed item_name
 *   2. Whitespace-normalized & case-insensitive item_name
 *   3. Whitespace-normalized & case-insensitive adjusted_item_name (in case a row already carries the adjusted name)
 */
export function buildMappingLookup(mappings) {
    const exactMap = new Map();
    const normMap = new Map();
    const adjustedMap = new Map();
    (mappings || []).forEach(m => {
        if (!m || !m.item_name) return;
        const trimmed = String(m.item_name).trim();
        const norm = normalizeItemName(m.item_name).toLowerCase();
        exactMap.set(trimmed, m);
        if (norm && !normMap.has(norm)) normMap.set(norm, m);
        if (m.adjusted_item_name) {
            const adjNorm = normalizeItemName(m.adjusted_item_name).toLowerCase();
            if (adjNorm && !adjustedMap.has(adjNorm)) adjustedMap.set(adjNorm, m);
        }
    });
    return (name) => {
        if (name === null || name === undefined) return undefined;
        const trimmed = String(name).trim();
        if (!trimmed) return undefined;
        if (exactMap.has(trimmed)) return exactMap.get(trimmed);
        const norm = normalizeItemName(trimmed).toLowerCase();
        return normMap.get(norm) || adjustedMap.get(norm);
    };
}

/**
 * Fetch every row of a table past PostgREST's 1,000-row cap.
 * Prefers O(N) keyset pagination on `orderByCol` whenever cursor values are present and `.gt()`
 * is available (automatically shrinking pageSize on Postgres statement timeouts), falling back
 * to conservative 2-way offset paging only when `orderByCol` is omitted from `selectCols` or mocked.
 * @param {string} table
 * @param {string} selectCols
 * @param {(q:any)=>any} [queryFn] adds filters to the query
 * @param {string} [orderByCol] a unique, stable column to page by
 * @param {{pageSize?:number, onProgress?:(loaded:number)=>void}} [opts]
 */
export async function fetchAll(table, selectCols = '*', queryFn = null, orderByCol = 'id', { pageSize = (supabase?.isTurso ? 5000 : PAGE_SIZE), onProgress = null } = {}) {
    const isTimeoutError = (err) => {
        const msg = String(err?.message || err?.details || err || '').toLowerCase();
        return err?.code === '57014' || msg.includes('statement timeout') || msg.includes('canceling statement');
    };

    const buildQuery = () => {
        let query = supabase.from(table).select(selectCols);
        if (queryFn) query = queryFn(query);
        return query;
    };

    const runAdaptivePage = async (makePageQuery, initialSize) => {
        let limit = initialSize;
        while (true) {
            const { data, error } = await makePageQuery(limit);
            if (!error) return { rows: data || [], limitUsed: limit };
            if (isTimeoutError(error) && limit > 200) {
                limit = Math.max(200, Math.floor(limit / 2));
                continue;
            }
            throw error;
        }
    };

    // Fetch first page alone so small tables (< pageSize) only make 1 request
    const { rows: firstPage, limitUsed: firstLimit } = await runAdaptivePage(
        (limit) => buildQuery().order(orderByCol, { ascending: true }).range(0, limit - 1),
        pageSize
    );
    const allData = firstPage.slice();
    if (typeof onProgress === 'function' && allData.length > 0) {
        onProgress(allData.length, allData);
    }
    if (firstPage.length < firstLimit) return allData;

    let activeLimit = firstLimit;
    const sampleCursor = firstPage[firstPage.length - 1]?.[orderByCol];
    const probeQuery = buildQuery();
    const canKeyset = sampleCursor !== undefined && sampleCursor !== null && typeof probeQuery?.gt === 'function';

    if (canKeyset) {
        const canParallelKeyset = !queryFn
            && typeof supabase.rpc === 'function'
            && typeof probeQuery?.gte === 'function'
            && typeof probeQuery?.lte === 'function';

        if (canParallelKeyset) {
            try {
                const { data: bounds, error: bErr } = await supabase.rpc('get_keyset_bounds', {
                    p_table: table,
                    p_col: orderByCol,
                    p_chunk_size: activeLimit,
                    p_after: String(sampleCursor)
                });
                if (!bErr && Array.isArray(bounds)) {
                    if (bounds.length === 0) return allData;
                    const numericCursor = typeof sampleCursor === 'number' && Number.isFinite(sampleCursor);
                    const coerceBound = (val) => (numericCursor ? Number(val) : val);
                    const CONCURRENCY = Math.min(6, bounds.length);
                    let loadedCount = allData.length;

                    const fetchBoundRange = async (bound) => {
                        const loVal = coerceBound(bound.min_val);
                        const hiVal = coerceBound(bound.max_val);
                        const hiValStr = String(hiVal);
                        const bucketRows = [];
                        let bucketCursor = null;
                        let localLimit = activeLimit;
                        while (true) {
                            const { rows: page, limitUsed } = await runAdaptivePage(
                                (limit) => {
                                    let q = buildQuery();
                                    q = bucketCursor === null
                                        ? q.gte(orderByCol, loVal).lte(orderByCol, hiVal)
                                        : q.gt(orderByCol, bucketCursor).lte(orderByCol, hiVal);
                                    return q.order(orderByCol, { ascending: true }).range(0, limit - 1);
                                },
                                localLimit
                            );
                            localLimit = limitUsed;
                            if (!page || page.length === 0) break;
                            for (let i = 0; i < page.length; i++) bucketRows.push(page[i]);
                            if (page.length < limitUsed) break;
                            const nextC = page[page.length - 1]?.[orderByCol];
                            if (nextC === undefined || nextC === null || nextC === bucketCursor || String(nextC) === hiValStr) break;
                            bucketCursor = nextC;
                        }
                        loadedCount += bucketRows.length;
                        if (typeof onProgress === 'function') onProgress(loadedCount, allData);
                        return bucketRows;
                    };

                    // Collect bucket rows into indexed slots via a sliding worker pool and only
                    // append once EVERY bucket has succeeded (zero duplicates on fallback, no
                    // wave-end straggler stalls, exact chunk ordering preserved).
                    const resultsByIdx = new Array(bounds.length);
                    let nextIdx = 0;
                    const worker = async () => {
                        while (true) {
                            const idx = nextIdx++;
                            if (idx >= bounds.length) return;
                            resultsByIdx[idx] = await fetchBoundRange(bounds[idx]);
                        }
                    };
                    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
                    for (let i = 0; i < resultsByIdx.length; i++) {
                        const chunkRows = resultsByIdx[i];
                        for (let j = 0; j < chunkRows.length; j++) allData.push(chunkRows[j]);
                    }
                    return allData;
                }
            } catch (_rpcErr) {
                // Fallback seamlessly to sequential keyset below if RPC is unavailable
            }
        }

        let cursor = sampleCursor;
        while (true) {
            const { rows: page, limitUsed } = await runAdaptivePage(
                (limit) => buildQuery()
                    .gt(orderByCol, cursor)
                    .order(orderByCol, { ascending: true })
                    .range(0, limit - 1),
                activeLimit
            );
            activeLimit = limitUsed;
            if (!page || page.length === 0) break;
            for (let i = 0; i < page.length; i++) allData.push(page[i]);
            if (typeof onProgress === 'function') onProgress(allData.length, allData);
            if (page.length < limitUsed) break;
            const nextCursor = page[page.length - 1]?.[orderByCol];
            if (nextCursor === undefined || nextCursor === null || nextCursor === cursor) break;
            cursor = nextCursor;
        }
        return allData;
    }

    // Conservative offset fallback when cursor column wasn't selected or test mock lacks .gt()
    let from = firstPage.length;
    const BATCH_PAGES = 2;
    while (true) {
        const batchPromises = [];
        for (let p = 0; p < BATCH_PAGES; p++) {
            const offset = from + p * activeLimit;
            batchPromises.push(
                buildQuery()
                    .order(orderByCol, { ascending: true })
                    .range(offset, offset + activeLimit - 1)
                    .then(({ data, error }) => {
                        if (error) throw error;
                        return data || [];
                    })
            );
        }
        const pages = await Promise.all(batchPromises);
        let done = false;
        for (const page of pages) {
            if (page.length === 0) {
                done = true;
                break;
            }
            for (let i = 0; i < page.length; i++) allData.push(page[i]);
            if (page.length < activeLimit) {
                done = true;
                break;
            }
        }
        if (typeof onProgress === 'function') onProgress(allData.length);
        if (done) break;
        from += BATCH_PAGES * activeLimit;
    }
    return allData;
}

/**
 * Fetch every row whose `column` is in `values`, chunking the IN list and paginating each chunk in parallel.
 */
export async function fetchByIn(table, selectCols, column, values, orderByCol = 'id', chunkSize = 350, concurrency = 4) {
    const unique = [...new Set((values || []).filter(v => v !== null && v !== undefined && v !== '').map(String))];
    if (unique.length === 0) return [];

    const chunks = [];
    for (let i = 0; i < unique.length; i += chunkSize) {
        chunks.push(unique.slice(i, i + chunkSize));
    }

    const all = [];
    for (let i = 0; i < chunks.length; i += concurrency) {
        const slice = chunks.slice(i, i + concurrency);
        const batchResults = await Promise.all(
            slice.map(chunk => fetchAll(table, selectCols, q => q.in(column, chunk), orderByCol))
        );
        for (const rows of batchResults) {
            for (let j = 0; j < rows.length; j++) all.push(rows[j]);
        }
    }
    return all;
}

// The only columns the rule engine is allowed to write. Everything else on a transaction
// (settlement, ERP, amounts, batch) is never touched by a rule re-apply.
export const RULE_FIELDS = ['student_id', 'item_name', 'mapping', 'second_mapping', 'id_status'];

// Compares stored and computed values, treating null/undefined/'' as equal and numbers as text
// (so a numeric student_id column doesn't make every row look changed).
function sameValue(a, b) {
    const norm = v => (v === null || v === undefined || v === '') ? null : String(v);
    return norm(a) === norm(b);
}

const SOURCE_LABELS = { link: 'Student Link', fix: 'Manual Fix', rule: 'Mapping Rule', original: 'Original restored' };

/**
 * Re-derives one stored transaction from its ORIGINAL imported values and the given rules.
 * Pure function (no database access) shared by every re-apply path.
 *
 * @returns {{changed:boolean, fields:object, changes:Array<{field:string,label:string,from:any,to:any}>, reasons:string[], locked:boolean}}
 *   fields  – the new values for RULE_FIELDS only
 *   changes – one entry per field that differs from what is stored
 *   reasons – human-readable sources of the changes (e.g. "Manual Fix", "Original restored")
 *   locked  – the row is settled or already recorded in ERP
 */
export function diffTransaction(tx, { link, fix, lookupMapping }) {
    const r = applyBusinessRules(baseFromTransaction(tx), { link, fix, lookupMapping });
    const fields = {
        student_id: r.studentId,
        item_name: r.itemName,
        mapping: r.mapping,
        second_mapping: r.secondMapping,
        id_status: r.idStatus
    };

    const checks = [
        ['student_id', 'ID', 'studentId'],
        ['item_name', 'Item Name', 'itemName'],
        ['mapping', 'Mapping', 'mapping'],
        ['second_mapping', '2nd Mapping', 'secondMapping'],
        ['id_status', 'Status', null]
    ];
    const changes = [];
    const reasons = new Set();
    for (const [field, label, sourceKey] of checks) {
        if (sameValue(tx[field], fields[field])) continue;
        changes.push({ field, label, from: tx[field] ?? null, to: fields[field] ?? null });
        if (sourceKey) reasons.add(SOURCE_LABELS[r.sources[sourceKey]]);
    }
    // A status change on its own (ID unchanged) comes from re-validating the ID
    if (changes.length > 0 && reasons.size === 0) reasons.add('Status Re-validation');

    return {
        changed: changes.length > 0,
        fields,
        changes,
        reasons: [...reasons],
        locked: isLockedTransaction(tx)
    };
}

/**
 * A transaction that is settled or already posted to ERP. Re-apply never changes these
 * silently; the preview shows them unticked so the user decides.
 */
export function isLockedTransaction(tx) {
    return !!(tx.is_settled || tx.erp_batch_number);
}

/**
 * Fixes by reference for lookups that ignore letter case. Look up the exact reference first, then
 * its lower-case form: where two similar references are saved, the exact one applies.
 */
export function indexFixesByRef(fixes) {
    const exact = new Map();
    const lower = new Map();
    for (const f of fixes || []) {
        const raw = String(f?.reference_number || '');
        const ref = raw.trim();
        if (!ref) continue;
        if (!exact.has(ref) || raw === ref) exact.set(ref, f);
        if (!lower.has(ref.toLowerCase())) lower.set(ref.toLowerCase(), f);
    }
    return {
        get(reference) {
            const ref = String(reference || '').trim();
            return ref ? (exact.get(ref) || lower.get(ref.toLowerCase())) : undefined;
        }
    };
}

/**
 * Re-computes student ID / item name / mappings / ID status for existing transaction rows
 * using the current links, manual fixes and item mappings in the database.
 * Returns one entry per changed row: { id, fields, tx, diff }.
 *
 * @param {object[]} txs
 * @param {{mappings?:object[], includeLocked?:boolean}} [opts]
 *   includeLocked – also return settled / ERP-recorded rows (default false)
 */
export async function recomputeTransactions(txs, { mappings, fixes, links, includeLocked = false } = {}) {
    if (!txs || txs.length === 0) return [];
    const refs = [...new Set(txs.map(t => String(t.reference_number || '').trim()).filter(Boolean))];

    const [fetchedFixes, fetchedLinks, allMappings] = await Promise.all([
        fixes
            ? Promise.resolve(fixes)
            : (refs.length > 500
                ? fetchAll('manual_fixes', '*', null, 'reference_number')
                : fetchByIn('manual_fixes', '*', 'reference_number', refs, 'reference_number')),
        links
            ? Promise.resolve(links)
            : fetchByIn('links', 'payment_reference_number, custom_input_value', 'payment_reference_number', refs, 'payment_reference_number', 350),
        mappings ? Promise.resolve(mappings) : fetchAll('item_mappings', '*', null, 'item_name')
    ]);

    const fixesMap = fetchedFixes instanceof Map
        ? fetchedFixes
        : new Map([ // later entries win, so a fix with exactly this reference beats one with stray spaces
            ...fetchedFixes.map(f => [String(f.reference_number ?? '').trim(), f]),
            ...fetchedFixes.map(f => [String(f.reference_number ?? ''), f])
        ]);
    const linksMap = fetchedLinks instanceof Map
        ? fetchedLinks
        : new Map(fetchedLinks.flatMap(l => {
            const raw = String(l.payment_reference_number ?? '');
            const trimmed = raw.trim();
            return trimmed && trimmed !== raw ? [[raw, l], [trimmed, l]] : [[trimmed || raw, l]];
        }));
    const lookupMapping = typeof allMappings === 'function' ? allMappings : buildMappingLookup(allMappings);

    const changed = [];
    for (const tx of txs) {
        const rawRef = String(tx.reference_number ?? '');
        const cleanRef = rawRef.trim();
        const fix = fixesMap.get(cleanRef) ?? fixesMap.get(rawRef);
        const link = linksMap.get(cleanRef) ?? linksMap.get(rawRef);
        const diff = diffTransaction(tx, { link, fix, lookupMapping });
        if (!diff.changed) continue;
        if (diff.locked && !includeLocked) continue;
        changed.push({ id: tx.id, fields: diff.fields, tx, diff });
    }
    return changed;
}

/**
 * Writes ONLY the rule columns (RULE_FIELDS) of the given rows, by id.
 * Rows with identical new values are grouped into one UPDATE ... WHERE id IN (...), so a
 * mapping change touching thousands of rows is a handful of requests. When many rows have
 * distinct student_ids (e.g. Bulk Manual Fixes or Auto-Matcher), tries the server-side
 * bulk_update_rule_fields RPC first to update up to 1,000 rows per request, falling back
 * automatically to high-concurrency grouped UPDATE queries.
 *
 * @param {{id:any, fields:object, diff?:object}[]} updates
 * @returns {Promise<number>} rows updated
 * @throws on the first error
 */
export async function updateRuleFields(updates, { idChunkSize = 300, concurrency = 4 } = {}) {
    const groups = new Map();
    const rpcRows = [];

    for (const u of updates || []) {
        if (u.id === null || u.id === undefined) throw new Error('Cannot update a transaction without an id');
        const changedSet = (u.diff && Array.isArray(u.diff.changes) && u.diff.changes.length > 0)
            ? new Set(u.diff.changes.map(c => c.field))
            : null;
        const targetFields = changedSet
            ? RULE_FIELDS.filter(f => changedSet.has(f))
            : RULE_FIELDS;
        if (targetFields.length === 0) continue;

        const values = {};
        targetFields.forEach(f => { values[f] = u.fields[f] ?? null; });
        const key = JSON.stringify(targetFields.map(f => [f, values[f]]));
        if (!groups.has(key)) groups.set(key, { values, ids: [] });
        groups.get(key).ids.push(u.id);

        rpcRows.push({
            id: u.id,
            student_id: u.fields.student_id ?? null,
            item_name: u.fields.item_name ?? null,
            mapping: u.fields.mapping ?? null,
            second_mapping: u.fields.second_mapping ?? null,
            id_status: u.fields.id_status ?? null
        });
    }

    const tasks = [];
    for (const { values, ids } of groups.values()) {
        for (let i = 0; i < ids.length; i += idChunkSize) {
            const chunk = ids.slice(i, i + idChunkSize);
            tasks.push(async () => {
                const { error } = await supabase.from('transactions').update(values).in('id', chunk);
                if (error) throw error;
                return chunk.length;
            });
        }
    }

    // Fast path for Bulk Manual Fixes / Auto-Matcher / Re-apply where many rows have distinct student_ids:
    // Use single-statement JSONB batch RPC if available and there are many distinct groups
    if (tasks.length > 8 && typeof supabase.rpc === 'function') {
        try {
            const rpcChunkSize = 1000;
            const rpcTasks = [];
            for (let i = 0; i < rpcRows.length; i += rpcChunkSize) {
                const chunk = rpcRows.slice(i, i + rpcChunkSize);
                rpcTasks.push(async () => {
                    const { data, error } = await supabase.rpc('bulk_update_rule_fields', { p_updates: chunk });
                    if (error) throw error;
                    return typeof data === 'number' ? data : chunk.length;
                });
            }
            let rpcSaved = 0;
            for (let i = 0; i < rpcTasks.length; i += 4) {
                const res = await Promise.all(rpcTasks.slice(i, i + 4).map(fn => fn()));
                rpcSaved += res.reduce((a, b) => a + b, 0);
            }
            return rpcSaved;
        } catch (rpcErr) {
            // Only a server without this RPC falls back to the grouped updates below. Any other
            // refusal (closed month, no permission, lost connection) is reported, not retried in pieces.
            if (!/Unknown RPC function/i.test(String(rpcErr?.message || ''))) throw rpcErr;
        }
    }

    let saved = 0;
    for (let i = 0; i < tasks.length; i += concurrency) {
        const results = await Promise.all(tasks.slice(i, i + concurrency).map(fn => fn()));
        saved += results.reduce((a, b) => a + b, 0);
    }
    return saved;
}

/**
 * Escapes a value for safe insertion into HTML.
 */
export function escapeHTML(str) {
    if (str == null) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

const ARABIC_PRESENTATION_RE = /[\uFB50-\uFDFF\uFE70-\uFEFF]/;
const _dateOnlyCache = new Map();
const _excelSerialCache = new Map();
const _settlementDateCache = new Map();

/**
 * Neutralizes CSV / Excel formula injection in a cell value.
 * Strings beginning with '=', '+', '-', '@', tab, or CR (except plain negative numbers)
 * are prefixed with a single quote so spreadsheet apps treat them as text.
 */
export function sanitizeExcelValue(val) {
    if (typeof val !== 'string' || val.length === 0) return val;
    const normalized = ARABIC_PRESENTATION_RE.test(val) ? val.normalize('NFKC') : val;
    const c0 = normalized.charCodeAt(0);
    // Fast-path: common safe leading chars ('0'-'9', 'A'-'Z', 'a'-'z', '(') need no trimStart or regex
    if ((c0 >= 48 && c0 <= 57) || (c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122) || c0 === 40) {
        return normalized;
    }
    const trimmed = c0 <= 32 || c0 >= 160 ? normalized.trimStart() : normalized;
    if (!trimmed) return normalized;
    const first = trimmed[0];
    if (first === '=' || first === '+' || first === '@' || first === '\t' || first === '\r') {
        return `'${normalized}`;
    }
    if (first === '-' && !/^-\d+(\.\d+)?$/.test(trimmed) && trimmed !== '-') {
        return `'${normalized}`;
    }
    return normalized;
}

/**
 * Applies sanitizeExcelValue to every string property of each row object in an array.
 */
export function sanitizeExcelRows(rows) {
    if (!Array.isArray(rows)) return [];
    const len = rows.length;
    const out = new Array(len);
    for (let i = 0; i < len; i++) {
        const row = rows[i];
        if (Array.isArray(row)) {
            const rLen = row.length;
            const copy = new Array(rLen);
            for (let j = 0; j < rLen; j++) copy[j] = sanitizeExcelValue(row[j]);
            out[i] = copy;
            continue;
        }
        if (!row || typeof row !== 'object') {
            out[i] = row;
            continue;
        }
        const clean = {};
        for (const k in row) {
            if (Object.prototype.hasOwnProperty.call(row, k)) {
                const v = row[k];
                clean[k] = typeof v === 'string' ? sanitizeExcelValue(v) : v;
            }
        }
        out[i] = clean;
    }
    return out;
}

let _crc32Table = null;
function getCrc32Table() {
    if (_crc32Table) return _crc32Table;
    const tbl = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        tbl[n] = c >>> 0;
    }
    _crc32Table = tbl;
    return tbl;
}

function crc32Bytes(u8) {
    const tbl = getCrc32Table();
    let c = 0xFFFFFFFF;
    for (let i = 0; i < u8.length; i++) {
        c = tbl[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
    }
    return (c ^ 0xFFFFFFFF) >>> 0;
}

/**
 * Deletes empty unstyled non-header string cells (row >= 2) from worksheets before serialization.
 * Preserves row 1 headers, !ref bounds, formulas, links, comments, and styled cells.
 */
export function pruneEmptyWorksheetCells(workbook) {
    if (!workbook || !Array.isArray(workbook.SheetNames) || !workbook.Sheets) return workbook;
    const HEADER_CELL_RE = /^[A-Z]+1$/;
    for (const name of workbook.SheetNames) {
        const ws = workbook.Sheets[name];
        if (!ws || typeof ws !== 'object') continue;
        if (Array.isArray(ws['!data'])) {
            const rows = ws['!data'];
            for (let r = 1; r < rows.length; r++) {
                const row = rows[r];
                if (!Array.isArray(row)) continue;
                for (let c = 0; c < row.length; c++) {
                    const cell = row[c];
                    if (cell && cell.t === 's' && cell.v === '' && !cell.s && !cell.f && !cell.l && !cell.c) {
                        delete row[c];
                    }
                }
            }
            continue;
        }
        for (const addr in ws) {
            if (!Object.prototype.hasOwnProperty.call(ws, addr)) continue;
            if (addr.charCodeAt(0) === 33 || HEADER_CELL_RE.test(addr)) continue; // skip '!ref', '!cols', and row 1 headers
            const cell = ws[addr];
            if (cell && cell.t === 's' && cell.v === '' && !cell.s && !cell.f && !cell.l && !cell.c) {
                delete ws[addr];
            }
        }
    }
    return workbook;
}

/**
 * Builds a standard PKZIP archive using the browser's native CompressionStream('deflate-raw'),
 * which achieves ~3x higher compression than SheetJS's built-in fixed-Huffman deflate and runs faster.
 */
export async function buildNativeZip(entries) {
    const enc = new TextEncoder();
    const prepared = await Promise.all(entries.map(async ({ name, data }) => {
        const nameBytes = enc.encode(name);
        const raw = typeof data === 'string'
            ? enc.encode(data)
            : (data instanceof Uint8Array ? data : new Uint8Array(data));
        const crc = crc32Bytes(raw);
        let compressed = raw;
        let method = 0;
        if (raw.length >= 32 && typeof CompressionStream !== 'undefined') {
            const cs = new CompressionStream('deflate-raw');
            const writer = cs.writable.getWriter();
            writer.write(raw);
            writer.close();
            const out = new Uint8Array(await new Response(cs.readable).arrayBuffer());
            if (out.length < raw.length) {
                compressed = out;
                method = 8;
            }
        }
        return { nameBytes, rawLen: raw.length, crc, compressed, method };
    }));

    let localTotal = 0;
    let cdTotal = 0;
    for (const e of prepared) {
        localTotal += 30 + e.nameBytes.length + e.compressed.length;
        cdTotal += 46 + e.nameBytes.length;
    }

    const zip = new Uint8Array(localTotal + cdTotal + 22);
    const dv = new DataView(zip.buffer);
    let offset = 0;
    const offsets = new Array(prepared.length);

    for (let i = 0; i < prepared.length; i++) {
        const e = prepared[i];
        offsets[i] = offset;
        dv.setUint32(offset, 0x04034b50, true);
        dv.setUint16(offset + 4, 20, true);
        dv.setUint16(offset + 6, 0x0800, true);
        dv.setUint16(offset + 8, e.method, true);
        dv.setUint16(offset + 10, 0, true);
        dv.setUint16(offset + 12, 0x5421, true);
        dv.setUint32(offset + 14, e.crc, true);
        dv.setUint32(offset + 18, e.compressed.length, true);
        dv.setUint32(offset + 22, e.rawLen, true);
        dv.setUint16(offset + 26, e.nameBytes.length, true);
        dv.setUint16(offset + 28, 0, true);
        zip.set(e.nameBytes, offset + 30);
        zip.set(e.compressed, offset + 30 + e.nameBytes.length);
        offset += 30 + e.nameBytes.length + e.compressed.length;
    }

    const cdStart = offset;
    for (let i = 0; i < prepared.length; i++) {
        const e = prepared[i];
        dv.setUint32(offset, 0x02014b50, true);
        dv.setUint16(offset + 4, 20, true);
        dv.setUint16(offset + 6, 20, true);
        dv.setUint16(offset + 8, 0x0800, true);
        dv.setUint16(offset + 10, e.method, true);
        dv.setUint16(offset + 12, 0, true);
        dv.setUint16(offset + 14, 0x5421, true);
        dv.setUint32(offset + 16, e.crc, true);
        dv.setUint32(offset + 20, e.compressed.length, true);
        dv.setUint32(offset + 24, e.rawLen, true);
        dv.setUint16(offset + 28, e.nameBytes.length, true);
        dv.setUint16(offset + 30, 0, true);
        dv.setUint16(offset + 32, 0, true);
        dv.setUint16(offset + 34, 0, true);
        dv.setUint16(offset + 36, 0, true);
        dv.setUint32(offset + 38, 0, true);
        dv.setUint32(offset + 42, offsets[i], true);
        zip.set(e.nameBytes, offset + 46);
        offset += 46 + e.nameBytes.length;
    }

    dv.setUint32(offset, 0x06054b50, true);
    dv.setUint16(offset + 4, 0, true);
    dv.setUint16(offset + 6, 0, true);
    dv.setUint16(offset + 8, prepared.length, true);
    dv.setUint16(offset + 10, prepared.length, true);
    dv.setUint32(offset + 12, cdTotal, true);
    dv.setUint32(offset + 16, cdStart, true);
    dv.setUint16(offset + 20, 0, true);
    return zip;
}

// ---------------------------------------------------------------------------
// Excel date formatting: every export shows dates as yyyy-mm-dd
// ---------------------------------------------------------------------------
export const EXCEL_DATE_FORMAT = 'yyyy-mm-dd';
export const EXCEL_DATETIME_FORMAT = 'yyyy-mm-dd hh:mm:ss';

// Header text that marks a date column (e.g. "Payment Date", "Created At", "Expiry Date", "Timestamp").
const DATE_HEADER_RE = /\b(date|dates|time|timestamp|created|updated|expiry|expires|expiration)\b|\b(created|updated|imported|settled|posted)\s+at\b/i;
const MONTH_ABBR = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function isDateNumberFormat(z) {
    if (typeof z !== 'string' || !z) return false;
    const s = z.replace(/"[^"]*"|\[[^\]]*\]|\\./g, '');
    return /[dy]/i.test(s) && !/[#0?]/.test(s);
}

function validYmd(y, m, d) {
    if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return false;
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const pad2 = (n) => String(n).padStart(2, '0');

/**
 * Re-writes a date / date-time text in the forms the app produces or receives
 * (ISO "2026-11-17", ISO timestamps "2026-11-17T08:13:33Z", "17/11/2026", "1/25/2026 10:15 AM",
 * "17-Nov-2026") as "YYYY-MM-DD" or "YYYY-MM-DD HH:MM:SS". Returns null if it is not a date.
 * Ambiguous D/M/YYYY values are read day-first (Fawry format) unless the month part is > 12.
 */
export function formatExcelDateText(raw) {
    if (raw === null || raw === undefined) return null;
    const str = String(raw).trim();
    if (!str || str.length > 40) return null;

    // ISO date, optional time; a timezone (Z / +02:00) is converted to local time
    let m = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/i);
    if (m) {
        if (m[7]) {
            const dt = new Date(str.replace(' ', 'T'));
            if (isNaN(dt.getTime())) return null;
            return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())} ${pad2(dt.getHours())}:${pad2(dt.getMinutes())}:${pad2(dt.getSeconds())}`;
        }
        const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
        if (!validYmd(y, mo, d)) return null;
        const date = `${y}-${pad2(mo)}-${pad2(d)}`;
        if (m[4] === undefined) return date;
        const hh = Number(m[4]);
        if (hh > 23) return null;
        return `${date} ${pad2(hh)}:${m[5]}:${m[6] || '00'}`;
    }

    // D/M/YYYY or M/D/YYYY, optional ", hh:mm[:ss] [AM|PM]"
    m = str.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})(?:,?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?$/i);
    if (m) {
        let d = Number(m[1]), mo = Number(m[2]);
        const y = Number(m[3]);
        if (mo > 12 && d <= 12) { const t = d; d = mo; mo = t; }
        if (!validYmd(y, mo, d)) return null;
        const date = `${y}-${pad2(mo)}-${pad2(d)}`;
        if (m[4] === undefined) return date;
        let hh = Number(m[4]);
        const ap = (m[7] || '').toUpperCase();
        if (ap === 'PM' && hh < 12) hh += 12;
        if (ap === 'AM' && hh === 12) hh = 0;
        if (hh > 23) return null;
        return `${date} ${pad2(hh)}:${m[5]}:${m[6] || '00'}`;
    }

    // 17-Nov-2026 / 17 Nov 2026
    m = str.match(/^(\d{1,2})[\s-]([A-Za-z]{3})[A-Za-z]*[\s-](\d{4})$/);
    if (m) {
        const mo = MONTH_ABBR[m[2].toLowerCase()];
        const d = Number(m[1]), y = Number(m[3]);
        if (!mo || !validYmd(y, mo, d)) return null;
        return `${y}-${pad2(mo)}-${pad2(d)}`;
    }
    return null;
}

/**
 * "YYYY-MM-DD" or "YYYY-MM-DD HH:MM:SS" (wall-clock, as returned by formatExcelDateText) → Excel
 * serial date number (days since 1899-12-30). Computed from the parts, so no time-zone shift.
 */
export function isoTextToExcelSerial(iso) {
    const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}):(\d{2}))?$/);
    if (!m) return null;
    const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0));
    return ms / 86400000 + 25569;
}

function decodeColumnLetters(letters) {
    let n = 0;
    for (let i = 0; i < letters.length; i++) n = n * 26 + (letters.charCodeAt(i) - 64);
    return n - 1;
}

/**
 * Makes every date in a workbook display as yyyy-mm-dd (yyyy-mm-dd hh:mm:ss when it has a time):
 *  - real Excel date cells (numbers with a date format, or Date cells) get the yyyy-mm-dd format;
 *  - text in date columns (header contains "Date", "Time", "Created", "Expiry", ...) that is a date
 *    is turned into a real Excel date value with that format (the app's importers all accept Excel
 *    date numbers). Non-date text in those columns ("N/A", "-") is left untouched.
 */
export function applyIsoDateFormats(workbook) {
    if (!workbook || !Array.isArray(workbook.SheetNames) || !workbook.Sheets) return workbook;
    const ADDR_RE = /^([A-Z]+)(\d+)$/;
    for (const name of workbook.SheetNames) {
        const ws = workbook.Sheets[name];
        if (!ws || typeof ws !== 'object' || Array.isArray(ws['!data'])) continue;

        // Index cells by row so the header row can be found (row 1 for json_to_sheet; row 2 for
        // titled pivot sheets, whose first row holds only a title).
        const rows = new Map();
        for (const addr in ws) {
            if (addr.charCodeAt(0) === 33) continue;
            const am = ADDR_RE.exec(addr);
            if (!am) continue;
            const r = Number(am[2]) - 1;
            if (!rows.has(r)) rows.set(r, []);
            rows.get(r).push({ addr, c: decodeColumnLetters(am[1]) });
        }
        const sortedRows = [...rows.keys()].sort((a, b) => a - b);

        let headerRow = -1;
        const dateCols = new Set();
        for (const r of sortedRows.slice(0, 3)) {
            const strCells = rows.get(r).filter(({ addr }) => ws[addr] && ws[addr].t === 's' && String(ws[addr].v || '').trim() !== '');
            if (strCells.length >= 2) {
                headerRow = r;
                for (const { addr, c } of strCells) {
                    const text = String(ws[addr].v).trim();
                    // also raw bank column names: "SETTLEMENT_DATE", "TRXDATE", "VALUE_DATE"
                    const isDateHeader = DATE_HEADER_RE.test(text.replace(/_/g, ' '))
                        || /^(trx|txn|value|settlement|payment|posting|creation|expiry)date$/i.test(text.replace(/[_\s]/g, ''));
                    if (text.length <= 60 && isDateHeader) dateCols.add(c);
                }
                break;
            }
        }

        for (const r of sortedRows) {
            for (const { addr, c } of rows.get(r)) {
                const cell = ws[addr];
                if (!cell || cell.f) continue;
                if (cell.t === 'd' && cell.v instanceof Date && !isNaN(cell.v.getTime())) {
                    const d = cell.v;
                    const serial = (Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()) / 86400000) + 25569;
                    ws[addr] = { t: 'n', v: serial, z: (serial % 1) ? EXCEL_DATETIME_FORMAT : EXCEL_DATE_FORMAT };
                    continue;
                }
                if (cell.t === 'n' && isDateNumberFormat(cell.z)) {
                    const hasTime = /h/i.test(cell.z.replace(/"[^"]*"|\[[^\]]*\]/g, '')) || (typeof cell.v === 'number' && cell.v % 1 !== 0);
                    cell.z = hasTime ? EXCEL_DATETIME_FORMAT : EXCEL_DATE_FORMAT;
                    delete cell.w;
                    continue;
                }
                // A bare Excel serial number in a date column (no format) → show it as a date.
                // Range 1982-02-17 .. 2119-01-08 so ordinary numbers are never mistaken for dates.
                if (cell.t === 'n' && !cell.z && r > headerRow && dateCols.has(c)
                    && typeof cell.v === 'number' && cell.v >= 30000 && cell.v < 80000) {
                    cell.z = cell.v % 1 ? EXCEL_DATETIME_FORMAT : EXCEL_DATE_FORMAT;
                    delete cell.w;
                    continue;
                }
                if (cell.t === 's' && r > headerRow && dateCols.has(c)) {
                    // Date text becomes a real Excel date (sortable/filterable), shown as yyyy-mm-dd.
                    const iso = formatExcelDateText(cell.v);
                    const serial = iso ? isoTextToExcelSerial(iso) : null;
                    if (serial !== null) {
                        ws[addr] = { t: 'n', v: serial, z: iso.length > 10 ? EXCEL_DATETIME_FORMAT : EXCEL_DATE_FORMAT };
                    }
                }
            }
        }
    }
    return workbook;
}

/**
 * Generates compact .xlsx bytes using Shared Strings (bookSST), empty-cell pruning,
 * and native CompressionStream dynamic-Huffman DEFLATE when available.
 */
export async function buildCompressedXlsxBytes(workbook, opts = {}, xlsxLib = null) {
    const lib = xlsxLib || (typeof XLSX !== 'undefined' ? XLSX : globalThis.XLSX);
    applyIsoDateFormats(workbook);
    pruneEmptyWorksheetCells(workbook);
    const rawArr = lib.write(workbook, {
        type: 'array',
        bookType: 'xlsx',
        compression: false,
        bookSST: true,
        ...opts
    });
    const rawU8 = rawArr instanceof Uint8Array
        ? rawArr
        : new Uint8Array(rawArr.buffer ? rawArr.buffer : rawArr);
    const cfb = lib.CFB.read(rawU8, { type: 'array' });
    const entries = [];
    for (let i = 0; i < cfb.FileIndex.length; i++) {
        const fi = cfb.FileIndex[i];
        if (fi.type !== 2 || !fi.size || !fi.content) continue;
        const name = String(cfb.FullPaths[i] || fi.name || '').replace(/^Root Entry\//, '');
        if (!name || name === '\x01Sh33tJ5' || name.charCodeAt(0) < 32) continue;
        entries.push({ name, data: fi.content });
    }
    return buildNativeZip(entries);
}

/**
 * Writes an Excel workbook maximally compressed (~90% smaller than uncompressed SheetJS .xlsx)
 * using empty-cell pruning, Shared Strings (bookSST), and native browser DEFLATE when supported,
 * with seamless fallback to SheetJS writeFile compression.
 */
export function writeCompressedExcel(workbook, filename, opts = {}) {
    const xlsxLib = (typeof XLSX !== 'undefined' ? XLSX : globalThis.XLSX);
    applyIsoDateFormats(workbook);   // all exports: dates as yyyy-mm-dd
    pruneEmptyWorksheetCells(workbook);

    const canNativeZip = (!opts.bookType || opts.bookType === 'xlsx')
        && typeof CompressionStream !== 'undefined'
        && typeof xlsxLib?.write === 'function'
        && typeof xlsxLib?.CFB?.read === 'function'
        && typeof Blob !== 'undefined'
        && typeof document !== 'undefined'
        && typeof URL?.createObjectURL === 'function';

    if (canNativeZip) {
        return (async () => {
            try {
                const zipBytes = await buildCompressedXlsxBytes(workbook, opts, xlsxLib);
                const blob = new Blob([zipBytes], {
                    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
                });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = filename;
                a.style.display = 'none';
                document.body.appendChild(a);
                a.click();
                setTimeout(() => {
                    a.remove();
                    URL.revokeObjectURL(url);
                }, 1500);
            } catch (_err) {
                xlsxLib.writeFile(workbook, filename, {
                    compression: true,
                    bookSST: true,
                    ...opts
                });
            }
        })();
    }

    return xlsxLib.writeFile(workbook, filename, {
        compression: true,
        bookSST: true,
        ...opts
    });
}

/**
 * Strips any time component from a date value without timezone shifting,
 * returning a pure 'YYYY-MM-DD' string (or null).
 */
export function toDateOnly(val) {
    if (val === null || val === undefined || val === '') return null;
    if (typeof val === 'string') {
        const cached = _dateOnlyCache.get(val);
        if (cached !== undefined) return cached;
        if (/^\d{4}-\d{2}-\d{2}$/.test(val)) {
            if (_dateOnlyCache.size < 4096) _dateOnlyCache.set(val, val);
            return val;
        }
    }
    if (val instanceof Date && !isNaN(val.getTime())) {
        const y = val.getFullYear();
        const m = String(val.getMonth() + 1).padStart(2, '0');
        const d = String(val.getDate()).padStart(2, '0');
        return `${y}-${m}-${d}`;
    }
    if (typeof val === 'number') {
        const intSerial = Math.floor(val);
        const d = new Date(Math.round((intSerial - 25569) * 86400 * 1000));
        return isNaN(d.getTime()) ? null : d.toISOString().split('T')[0];
    }
    const str = String(val).trim();
    if (!str) return null;
    const datePart = str.split(/[T ]/)[0];
    let result = datePart;
    let m = datePart.match(/^(\d{4})[\/.-](\d{1,2})[\/.-](\d{1,2})$/);
    if (m) {
        const year = m[1];
        const p1 = parseInt(m[2], 10);
        const p2 = parseInt(m[3], 10);
        let month = p1, day = p2;
        if (p1 > 12 && p2 <= 12) { day = p1; month = p2; }
        result = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    } else {
        m = datePart.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/);
        if (m) {
            const first = parseInt(m[1], 10);
            const second = parseInt(m[2], 10);
            const year = m[3];
            let day = first, month = second;
            if (second > 12 && first <= 12) { day = second; month = first; }
            result = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        }
    }
    if (typeof val === 'string' && _dateOnlyCache.size < 4096) {
        _dateOnlyCache.set(val, result);
    }
    return result;
}

/**
 * Converts a date value to an integer Excel serial number (days since 1899-12-30)
 * with zero time fraction so Excel never displays a time component (e.g. 3:00:00 AM).
 */
export function dateToExcelSerial(val) {
    const clean = toDateOnly(val);
    if (!clean) return null;
    const cached = _excelSerialCache.get(clean);
    if (cached !== undefined) return cached;
    const parts = clean.split('-');
    if (parts.length !== 3) return null;
    const y = parseInt(parts[0], 10);
    const m = parseInt(parts[1], 10);
    const d = parseInt(parts[2], 10);
    if (isNaN(y) || isNaN(m) || isNaN(d)) return null;
    const serial = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000);
    if (_excelSerialCache.size < 4096) _excelSerialCache.set(clean, serial);
    return serial;
}

/**
 * Calculates the Fawry bank settlement date for a given transaction payment date:
 * - Sunday (0), Monday (1), Tuesday (2), Wednesday (3) -> +1 day (next business day Mon-Thu)
 * - Thursday (4) -> +3 days (settled on Sunday)
 * - Friday (5)   -> +2 days (settled on Sunday)
 * - Saturday (6) -> +1 day  (settled on Sunday)
 *
 * Uses pure UTC calendar arithmetic so local timezones/DST never shift dates.
 * Returns a 'YYYY-MM-DD' string (or null if input is invalid).
 */
export function calculateSettlementDate(val) {
    const clean = toDateOnly(val);
    if (!clean) return null;
    const cached = _settlementDateCache.get(clean);
    if (cached !== undefined) return cached;
    const parts = clean.split('-');
    if (parts.length !== 3) return null;
    const y = parseInt(parts[0], 10);
    const m = parseInt(parts[1], 10);
    const d = parseInt(parts[2], 10);
    if (isNaN(y) || isNaN(m) || isNaN(d)) return null;

    const utcDate = new Date(Date.UTC(y, m - 1, d));
    if (isNaN(utcDate.getTime())) return null;

    const dayOfWeek = utcDate.getUTCDay(); // 0=Sun, 1=Mon, 2=Tue, 3=Wed, 4=Thu, 5=Fri, 6=Sat
    const daysToAdd = dayOfWeek === 4 ? 3 : dayOfWeek === 5 ? 2 : 1;
    utcDate.setUTCDate(utcDate.getUTCDate() + daysToAdd);

    const sy = utcDate.getUTCFullYear();
    const sm = String(utcDate.getUTCMonth() + 1).padStart(2, '0');
    const sd = String(utcDate.getUTCDate()).padStart(2, '0');
    const out = `${sy}-${sm}-${sd}`;
    if (_settlementDateCache.size < 4096) _settlementDateCache.set(clean, out);
    return out;
}

/**
 * Returns true if a transaction belongs to a bank / channel whose ERP journal date
 * is the exact transaction/value date (no next-day or weekend settlement delay),
 * such as Foreign Bank Statement deposits (NuMisrUsd5).
 */
export function isSameDaySettlementBank(row) {
    if (!row) return false;
    const bank = String(row.bank || '').trim().toLowerCase();
    return row._erpSource === 'foreign' || bank === 'numisrusd5';
}

/**
 * Resolves the Dynamics 365 ERP journal Date string ('YYYY-MM-DD') for a row:
 * - 'custom' with customDate -> customDate
 * - 'payment' -> exact payment/value date
 * - 'settlement' (default) -> same value date for same-day banks (NuMisrUsd5),
 *   or calculateSettlementDate(payment_date) for Fawry banks.
 */
export function resolveErpJournalDate(row, dateMode = 'settlement', customDate = null) {
    const baseDate = toDateOnly(row?.value_date || row?.payment_date || row?.transaction_date);
    if (dateMode === 'custom' && customDate) {
        return toDateOnly(customDate) || baseDate;
    }
    if (dateMode === 'payment' || isSameDaySettlementBank(row)) {
        return baseDate;
    }
    return calculateSettlementDate(baseDate) || baseDate;
}

// ==========================================
// High-Precision Auto-Matcher Engine
// ==========================================

const PHONETIC_TOKEN_MAP = {
    mohammed: 'mohamed',
    muhammad: 'mohamed',
    mohamad: 'mohamed',
    muhamed: 'mohamed',
    mohmed: 'mohamed',
    mahmod: 'mahmoud',
    mahmud: 'mahmoud',
    ahmad: 'ahmed',
    yousef: 'youssef',
    yusef: 'youssef',
    mustafa: 'mostafa',
    moustafa: 'mostafa',
    hussien: 'hussein',
    husain: 'hussein',
    hasan: 'hassan',
    aly: 'ali',
    ayah: 'aya',
    sarah: 'sara',
    fatema: 'fatma',
    fatima: 'fatma',
    zeyad: 'ziad',
    zyad: 'ziad',
    khalid: 'khaled',
    tarik: 'tarek',
    kareem: 'karim',
    ussama: 'osama',
    osamah: 'osama',
    eslam: 'islam',
    iman: 'eman',
    marawan: 'marwan'
};

const NAME_STOPWORDS = new Set([
    'student', 'students', 'name', 'id', 'sid', 'nu', 'dr', 'eng', 'mr', 'mrs', 'ms', 'miss', 'prof',
    'طالب', 'طالبه', 'الطالب', 'الطالبه', 'اسم', 'باسم', 'الاسم', 'دكتور', 'مهندس'
]);

const COLLEGE_KEYWORDS = [
    { code: 'engr', patterns: ['engr', 'engineering', 'هندس'] },
    { code: 'itcs', patterns: ['itcs', 'csce', 'computer', 'informatics', 'حاسبات'] },
    { code: 'eas', patterns: ['eas', 'business', 'management', 'اداره', 'اعمال'] },
    { code: 'biot', patterns: ['biot', 'biotech', 'تكنولوجيا حيويه'] },
    { code: 'arch', patterns: ['arch', 'architecture', 'عماره'] },
    { code: 'pharm', patterns: ['pharm', 'pharmacy', 'صيدل'] },
    { code: 'med', patterns: ['med', 'medicine', 'طب'] },
    { code: 'dent', patterns: ['dent', 'dental', 'اسنان'] }
];

/**
 * Normalizes a Student ID by trimming whitespace, stripping leading zeros on 4+ digit numeric IDs,
 * and standardizing DIP prefixes.
 */
export function normalizeStudentIdValue(val) {
    if (val === null || val === undefined) return '';
    const s = String(val).trim();
    if (!s) return '';
    const dipMatch = s.match(/^dip[\s\-]*(\d{10,16})$/i);
    if (dipMatch) return 'DIP' + dipMatch[1];
    if (/^0+\d{4,}$/.test(s)) {
        return s.replace(/^0+/, '');
    }
    return s;
}

/**
 * Classifies a student record or program string into 'UG' (Undergraduate) or 'PG' (Postgraduate / non-Undergraduate).
 * Rule: All Undergraduate programs are labeled 'UG'; otherwise 'PG'.
 * Returns '' when no student or program is provided.
 */
/**
 * Keyword rule for a program string: 'PG', 'UG', or '' when the text does not say.
 * api/_lib/rbac.js classifyProgramStudentLevel() implements the SAME rule server-side
 * (tests/money-erp-dashboard.test.js keeps them in agreement).
 */
export function classifyProgramLevelKeywords(program) {
    const prog = String(program ?? '').trim();
    if (!prog) return '';
    if (prog === 'UG' || prog === '(UG)' || /^\(UG\)(?![a-z0-9_])/i.test(prog)) return 'UG';
    if (prog === 'PG' || prog === '(PG)' || /^\(PG\)(?![a-z0-9_])/i.test(prog)) return 'PG';
    const known = knownProgramLevel(prog);
    if (known) return known;
    const cleanProg = prog.replace(/^\((?:UG|PG)\)\s*/i, '');
    const primarySegment = cleanProg.split('/')[0].trim();
    if (/^(graduate|postgraduate|post\s*grad|diploma|phd|doctorate|master|msc|mba|pg)\b/i.test(primarySegment)) return 'PG';
    if (/^(undergraduate|undergrad|bachelor|ug)\b/i.test(primarySegment)) return 'UG';
    if (/\b(undergraduate|undergrad|bachelor|ug)\b/i.test(cleanProg)) return 'UG';
    if (/\b(postgraduate|post\s*grad|graduate|masters?|msc|mba|phd|doctorate|diploma|pg)\b/i.test(cleanProg)) return 'PG';
    return '';
}

export function getStudentProgramLevel(studentOrProgram) {
    if (studentOrProgram === null || studentOrProgram === undefined) return '';
    let prog = '';
    if (typeof studentOrProgram === 'object') {
        const hasIdentity = Boolean(
            studentOrProgram.student_id ||
            studentOrProgram.full_name ||
            studentOrProgram.arabic_name ||
            studentOrProgram.program !== undefined
        );
        if (!hasIdentity) return '';
        return studentLevel(studentOrProgram) || 'PG';
    } else {
        prog = String(studentOrProgram).trim();
        if (!prog) return '';
    }
    // Same order as the server (rbac.js): program keywords, then the student-ID pattern.
    // Only when neither says does the UI keep its historical display default of PG.
    return classifyProgramLevelKeywords(prog) || 'PG';
}

/**
 * Returns the parenthesized student level label: '(UG)' or '(PG)' (or '' if unknown).
 */
export function formatStudentLevelTag(studentOrProgram) {
    const level = (studentOrProgram === 'UG' || studentOrProgram === 'PG')
        ? studentOrProgram
        : getStudentProgramLevel(studentOrProgram);
    return level ? `(${level})` : '';
}

/**
 * Normalizes a phone number into a canonical 10-digit lookup key.
 * Rejects dummy/placeholder numbers (0000000000, 1111111111, 1234567890, etc.).
 * When strictMobile=true (used for free-text student_id / custom_input fields), requires
 * a valid Egyptian mobile prefix (010/011/012/015) so mistyped 10-digit Student IDs are never treated as phones.
 */
export function normalizePhoneKey(raw, { strictMobile = false } = {}) {
    if (raw === null || raw === undefined) return '';
    const digits = toAsciiDigits(String(raw)).replace(/[^0-9]/g, '');
    if (digits.length < 10 || digits.length > 15) return '';

    const egMatch = digits.match(/^(?:0020|20|0)?(1[0125]\d{8})$/);
    if (strictMobile) {
        if (!egMatch) return '';
    }
    const key = egMatch ? egMatch[1] : digits.slice(-10);

    // Reject dummy/repeating/sequential placeholders
    const uniqueDigits = new Set(key.split('')).size;
    if (uniqueDigits < 3) return '';
    if (key === '1234567890' || key === '0123456789' || key === '9876543210') return '';
    return key;
}

/**
 * Normalizes a National ID or Passport string for exact lookup, rejecting placeholders.
 */
export function normalizeNationalIdKey(raw) {
    if (raw === null || raw === undefined) return '';
    const clean = toAsciiDigits(String(raw)).trim().replace(/[\s\-]+/g, '').toUpperCase();
    if (clean.length < 7 || clean.length > 20) return '';
    const digitCount = (clean.match(/\d/g) || []).length;
    if (digitCount < 5) return '';
    if (new Set(clean.split('')).size < 3) return '';
    return clean;
}

/**
 * Normalizes Arabic & English person names for high-accuracy matching:
 * - Normalizes Arabic presentation forms, Alef/Yaa/Taa-Marbuta, and diacritics
 * - Removes titles/labels and punctuation
 * - Merges compound Egyptian name prefixes/suffixes (Abdel Rahman -> abdelrahman, عبد الرحمن -> عبدالرحمن, etc.)
 * - Normalizes common English transliteration variants (Mohammed -> mohamed, Ahmad -> ahmed, etc.)
 */
export function normalizeAutoMatchName(str) {
    if (!str) return '';
    let s = String(str);
    if (/[\uFB50-\uFDFF\uFE70-\uFEFF]/.test(s)) {
        s = s.normalize('NFKC');
    }
    s = s
        .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
        .replace(/[أإآٱ]/g, 'ا')
        .replace(/ة/g, 'ه')
        .replace(/ى/g, 'ي')
        .replace(/ؤ/g, 'و')
        .replace(/ئ/g, 'ي')
        .toLowerCase()
        .replace(/[^\u0600-\u06FFa-z\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    if (!s) return '';

    // Merge common compound Arabic & English name parts so token positions align consistently
    s = s
        .replace(/\b(abd)\s+(el|al)\s+([a-z]{3,})\b/g, 'abdel$3')
        .replace(/\b(abdel|abdul)\s+([a-z]{3,})\b/g, 'abdel$2')
        .replace(/\b(el|al)\s+([a-z]{3,})\b/g, 'el$2')
        .replace(/\b([a-z]{3,})\s+(el|al)\s*(din|deen)\b/g, '$1eldin')
        .replace(/\b(abu|abo)\s+([a-z]{3,})\b/g, 'abu$2')
        .replace(/(?:^|\s)عبد\s+ال(\S+)/g, ' عبدال$1')
        .replace(/(?:^|\s)ابو\s+(\S+)/g, ' ابو$1')
        .replace(/(\S+)\s+الدين(?=\s|$)/g, '$1الدين')
        .replace(/\s+/g, ' ')
        .trim();

    const tokens = s
        .split(' ')
        .filter(t => t.length >= 2 && !NAME_STOPWORDS.has(t))
        .map(t => PHONETIC_TOKEN_MAP[t] || t);

    return tokens.join(' ');
}

/**
 * Extracts ordered candidate Student IDs from a potentially dirty input string
 * (e.g. "221001005 - Ahmed", "00221001005", "ID: 241001700 / Fall 2025", "DIP 12345678901234").
 */
export function extractCandidateStudentIds(raw) {
    if (raw === null || raw === undefined) return [];
    const text = toAsciiDigits(String(raw)).trim();
    if (!text) return [];

    const out = [];
    const add = (v) => {
        if (!v) return;
        const clean = String(v).trim();
        if (clean && !out.includes(clean)) out.push(clean);
        const norm = normalizeStudentIdValue(clean);
        if (norm && !out.includes(norm)) out.push(norm);
    };

    // 1. Direct value & normalized value
    add(text);

    // 2. Standalone DIP IDs (even with spaces/hyphens after DIP)
    const dipRegex = /(?:^|[^A-Za-z0-9])(DIP[\s\-]*\d{10,16})(?:$|[^A-Za-z0-9])/gi;
    let m;
    while ((m = dipRegex.exec(text)) !== null) {
        add(m[1].replace(/[\s\-]+/g, '').toUpperCase());
    }

    // 3. Standalone 9-digit NU Student IDs (2xxxxxxxx) or 0-padded IDs (00221001005)
    const nu9Regex = /(?:^|\D)(0*2\d{8})(?:\D|$)/g;
    while ((m = nu9Regex.exec(text)) !== null) {
        add(m[1]);
    }

    // 4. Pure numeric with spaces/hyphens (e.g. "221-001-005" or "00 12345")
    const hasLetters = /[A-Za-z\u0600-\u06FF@]/.test(text);
    const allDigits = text.replace(/[^0-9]/g, '');
    if (!hasLetters && allDigits.length >= 4 && allDigits.length <= 11 && /^0*\d{4,9}$/.test(allDigits)) {
        add(allDigits);
    }

    // 5. Embedded 4–9 digit tokens inside mixed text (excluding 4-digit calendar years 1990-2035 when text has words)
    const numTokenRegex = /(?:^|\D)(0*\d{4,9})(?:\D|$)/g;
    while ((m = numTokenRegex.exec(text)) !== null) {
        const token = m[1];
        const norm = normalizeStudentIdValue(token);
        if (hasLetters && norm.length === 4) {
            const yr = parseInt(norm, 10);
            if (yr >= 1990 && yr <= 2035) continue; // Skip cohort/calendar years like "Fall 2025"
        }
        add(token);
    }

    return out;
}

function tokenEditDistanceLeq1(a, b) {
    if (a === b) return true;
    const la = a.length, lb = b.length;
    if (Math.abs(la - lb) > 1 || Math.min(la, lb) < 5) return false;
    let i = 0, j = 0, edits = 0;
    while (i < la && j < lb) {
        if (a[i] === b[j]) {
            i++;
            j++;
        } else {
            edits++;
            if (edits > 1) return false;
            if (la > lb) i++;
            else if (lb > la) j++;
            else { i++; j++; }
        }
    }
    if (i < la || j < lb) edits++;
    return edits <= 1;
}

const _levRowBuf = new Uint16Array(128);

function tokenSimilarity(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    if (tokenEditDistanceLeq1(a, b)) return 0.88;
    const la = a.length, lb = b.length;
    if (Math.abs(la - lb) > 2 || Math.min(la, lb) < 4 || lb >= 120) return 0;
    // Quick char-overlap guard: if start AND end 2-char slices both differ completely, edit distance >= 2
    if (a[0] !== b[0] && a[la - 1] !== b[lb - 1]) return 0;
    for (let c = 0; c <= lb; c++) _levRowBuf[c] = c;
    for (let r = 1; r <= la; r++) {
        let prevDiag = _levRowBuf[0];
        _levRowBuf[0] = r;
        const ca = a.charCodeAt(r - 1);
        let rowMin = r;
        for (let c = 1; c <= lb; c++) {
            const temp = _levRowBuf[c];
            const cost = ca === b.charCodeAt(c - 1) ? 0 : 1;
            const del = _levRowBuf[c] + 1;
            const ins = _levRowBuf[c - 1] + 1;
            const sub = prevDiag + cost;
            const val = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
            _levRowBuf[c] = val;
            prevDiag = temp;
            if (val < rowMin) rowMin = val;
        }
        if (rowMin > 2) return 0;
    }
    const dist = _levRowBuf[lb];
    return Math.max(0, 1 - dist / Math.max(la, lb));
}

function detectCollegeCode(str) {
    if (!str) return null;
    const s = String(str).toLowerCase();
    for (const c of COLLEGE_KEYWORDS) {
        if (c.patterns.some(p => s.includes(p))) return c.code;
    }
    return null;
}

/**
 * Returns true if the given email address belongs to the NU domain (@nu.edu.eg or subdomain).
 */
export function isNuEmail(email) {
    if (!email) return false;
    const s = String(email).trim();
    if (!s.includes('@')) return false;
    return /@([a-z0-9-]+\.)*nu\.edu([.,]eg)?$/i.test(s);
}

/**
 * Partitions candidate email strings into main NU email (`email`) and secondary (`personal_email`).
 */
export function classifyStudentEmails(...candidates) {
    let email = null;
    let personal_email = null;
    for (const raw of candidates) {
        if (!raw) continue;
        const s = String(raw).trim();
        if (!s) continue;
        if (isNuEmail(s)) {
            if (!email) email = s;
        } else {
            if (!personal_email) personal_email = s;
        }
    }
    return { email, personal_email };
}

/**
 * Merges main NU email (`email`) and secondary (`personal_email`) between existing and incoming student records.
 */
export function mergeStudentEmails(existing = {}, incoming = {}, isFromStudentDetails = false) {
    const nuOrder = isFromStudentDetails
        ? [incoming?.email, incoming?.personal_email, existing?.email, existing?.personal_email]
        : [existing?.email, existing?.personal_email, incoming?.email, incoming?.personal_email];
    const personalOrder = isFromStudentDetails
        ? [incoming?.personal_email, incoming?.email, existing?.personal_email, existing?.email]
        : [incoming?.personal_email, existing?.personal_email, incoming?.email, existing?.email];

    let email = null;
    for (const c of nuOrder) {
        const s = c ? String(c).trim() : '';
        if (s && isNuEmail(s)) { email = s; break; }
    }

    let personal_email = null;
    for (const c of personalOrder) {
        const s = c ? String(c).trim() : '';
        if (s && !isNuEmail(s)) { personal_email = s; break; }
    }

    return { email, personal_email };
}

/**
 * Returns display-ready { nuEmail, personalEmail } ensuring NU email is always primary.
 */
export function getStudentDisplayEmails(student) {
    if (!student) return { nuEmail: null, personalEmail: null };
    const { email, personal_email } = classifyStudentEmails(student.email, student.personal_email);
    return { nuEmail: email, personalEmail: personal_email };
}

const _studentLookupIndexCache = new WeakMap();

/**
 * Builds a collision-aware lookup index over student_master records.
 */
export function buildStudentLookupIndex(students = []) {
    if (Array.isArray(students) && students.length > 0) {
        const cached = _studentLookupIndexCache.get(students);
        if (cached && cached._len === students.length) {
            return cached;
        }
    }

    const idMap = new Map();
    const emailMap = new Map();
    const nationalIdMap = new Map();
    const directMobileMap = new Map();
    const guardianMobileMap = new Map();
    const exactNameMap = new Map();
    const exactGuardianNameMap = new Map();
    const firstTokenIndex = new Map();
    const firstTokenEdgeIndex = new Map();
    const preparedStudents = [];

    const pushUnique = (map, key, student, normSid) => {
        if (!key) return;
        let arr = map.get(key);
        if (!arr) {
            arr = [student];
            map.set(key, arr);
            return;
        }
        for (let i = 0; i < arr.length; i++) {
            if ((arr[i]._normSidForIdx || normalizeStudentIdValue(arr[i].student_id)) === normSid) return;
        }
        arr.push(student);
    };

    const addEdge = (tok, prep) => {
        if (!tok || tok.length < 2) return;
        const k1 = `p:${tok.slice(0, 2)}`;
        const k2 = `s:${tok.slice(-2)}`;
        let l1 = firstTokenEdgeIndex.get(k1);
        if (!l1) { l1 = []; firstTokenEdgeIndex.set(k1, l1); }
        l1.push(prep);
        if (k2 !== k1) {
            let l2 = firstTokenEdgeIndex.get(k2);
            if (!l2) { l2 = []; firstTokenEdgeIndex.set(k2, l2); }
            l2.push(prep);
        }
    };

    for (const s of (students || [])) {
        if (!s || !s.student_id) continue;
        const rawSid = String(s.student_id).trim();
        const normSid = s._normSidForIdx || normalizeStudentIdValue(rawSid);
        s._normSidForIdx = normSid;

        idMap.set(rawSid, s);
        idMap.set(rawSid.toUpperCase(), s);
        if (normSid) {
            idMap.set(normSid, s);
            idMap.set(normSid.toUpperCase(), s);
        }

        for (const rawEm of [s.email, s.personal_email]) {
            if (rawEm) {
                const em = String(rawEm).toLowerCase().trim();
                if (em.includes('@') && em.length >= 6) {
                    pushUnique(emailMap, em, s, normSid);
                }
            }
        }

        if (s.national_id) {
            const nid = s._nidKey !== undefined ? s._nidKey : (s._nidKey = normalizeNationalIdKey(s.national_id));
            if (nid) pushUnique(nationalIdMap, nid, s, normSid);
        }

        const directPhone = s._directPhoneKey !== undefined ? s._directPhoneKey : (s._directPhoneKey = normalizePhoneKey(s.mobile));
        if (directPhone) pushUnique(directMobileMap, directPhone, s, normSid);

        const guardianPhone = s._guardianPhoneKey !== undefined ? s._guardianPhoneKey : (s._guardianPhoneKey = normalizePhoneKey(s.guardian_mobile));
        if (guardianPhone) pushUnique(guardianMobileMap, guardianPhone, s, normSid);

        const normEn = s._normEn !== undefined ? s._normEn : (s._normEn = normalizeAutoMatchName(s.full_name || ''));
        const normAr = s._normAr !== undefined ? s._normAr : (s._normAr = normalizeAutoMatchName(s.arabic_name || ''));
        const normGuardian = s._normGuardian !== undefined ? s._normGuardian : (s._normGuardian = normalizeAutoMatchName(s.guardian_name || ''));
        const enTokens = s._enTokens || (s._enTokens = normEn ? normEn.split(' ') : []);
        const arTokens = s._arTokens || (s._arTokens = normAr ? normAr.split(' ') : []);
        const guardianTokens = s._guardianTokens || (s._guardianTokens = normGuardian ? normGuardian.split(' ') : []);
        if (!s._allNameTokenSet) {
            s._allNameTokenSet = new Set([...enTokens, ...arTokens, ...guardianTokens]);
        }
        const collegeCode = s._collegeCode !== undefined ? s._collegeCode : (s._collegeCode = detectCollegeCode(`${s.college || ''} ${s.program || ''}`));

        if (normEn && enTokens.length >= 2) pushUnique(exactNameMap, normEn, s, normSid);
        if (normAr && arTokens.length >= 2) pushUnique(exactNameMap, normAr, s, normSid);
        if (normGuardian && guardianTokens.length >= 3) pushUnique(exactGuardianNameMap, normGuardian, s, normSid);

        const prep = {
            student: s,
            sid: normSid || rawSid,
            normEn,
            normAr,
            normGuardian,
            enTokens,
            arTokens,
            guardianTokens,
            directPhone,
            guardianPhone,
            collegeCode
        };
        preparedStudents.push(prep);

        if (enTokens[0]) {
            let list = firstTokenIndex.get(enTokens[0]);
            if (!list) { list = []; firstTokenIndex.set(enTokens[0], list); }
            list.push(prep);
            addEdge(enTokens[0], prep);
        }
        if (arTokens[0]) {
            let list = firstTokenIndex.get(arTokens[0]);
            if (!list) { list = []; firstTokenIndex.set(arTokens[0], list); }
            list.push(prep);
            addEdge(arTokens[0], prep);
        }
    }

    const built = {
        _len: Array.isArray(students) ? students.length : 0,
        idMap,
        emailMap,
        nationalIdMap,
        directMobileMap,
        guardianMobileMap,
        exactNameMap,
        exactGuardianNameMap,
        firstTokenIndex,
        firstTokenEdgeIndex,
        preparedStudents
    };
    if (Array.isArray(students) && students.length > 0) {
        _studentLookupIndexCache.set(students, built);
    }
    return built;
}

/**
 * Returns the candidate subset of `preparedStudents` whose first name token is exact or within
 * fuzzy edit distance of `firstQueryToken`, avoiding a 22,328-row linear scan on non-matching strings.
 */
function getFuzzyFirstTokenPool(index, firstQueryToken) {
    if (!index || !firstQueryToken) return [];
    // For small test datasets (< 400 students), scanning preparedStudents directly is trivial
    if (index.preparedStudents.length <= 400) return index.preparedStudents;
    const edgeMap = index.firstTokenEdgeIndex;
    if (!edgeMap) return index.firstTokenIndex.get(firstQueryToken) || [];

    const exact = index.firstTokenIndex.get(firstQueryToken);
    const l1 = firstQueryToken.length >= 2 ? edgeMap.get(`p:${firstQueryToken.slice(0, 2)}`) : null;
    const l2 = firstQueryToken.length >= 2 ? edgeMap.get(`s:${firstQueryToken.slice(-2)}`) : null;
    if (!exact && !l1 && !l2) return [];

    const seen = new Set();
    const pool = [];
    for (const list of [exact, l1, l2]) {
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
            const p = list[i];
            if (!seen.has(p)) {
                seen.add(p);
                pool.push(p);
            }
        }
    }
    return pool;
}

/**
 * Resolves a candidate list (1 or more students sharing a phone/email/name)
 * using secondary contextual signals from the transaction and payment link.
 */
function resolveCandidateGroup(candidates, context) {
    if (!candidates || candidates.length === 0) {
        return { student: null, disambiguatedBy: null, ambiguous: false };
    }
    if (candidates.length === 1) {
        return { student: candidates[0], disambiguatedBy: null, ambiguous: false };
    }

    const { nameTokensSet, txPhonesSet, txEmailsSet, txCollegeCode } = context;
    const scored = candidates.map(student => {
        let score = 0;
        const reasons = [];

        const enT = student._enTokens || [];
        const arT = student._arTokens || [];
        if ((enT.length > 0 || arT.length > 0) && nameTokensSet.size > 0) {
            if ((enT[0] && nameTokensSet.has(enT[0])) || (arT[0] && nameTokensSet.has(arT[0]))) {
                score += 50;
                reasons.push('First Name');
            }
            let extra = 0;
            for (let i = 1; i < enT.length; i++) {
                if (nameTokensSet.has(enT[i])) extra++;
            }
            for (let i = 1; i < arT.length; i++) {
                if (nameTokensSet.has(arT[i])) extra++;
            }
            if (extra > 0) {
                score += extra * 25;
                reasons.push('Family Name');
            }
        }

        const em1 = student.email ? String(student.email).toLowerCase().trim() : '';
        const em2 = student.personal_email ? String(student.personal_email).toLowerCase().trim() : '';
        if ((em1 && txEmailsSet.has(em1)) || (em2 && txEmailsSet.has(em2))) {
            score += 60;
            reasons.push('Email');
        }

        const p1 = student._directPhoneKey !== undefined ? student._directPhoneKey : normalizePhoneKey(student.mobile);
        const p2 = student._guardianPhoneKey !== undefined ? student._guardianPhoneKey : normalizePhoneKey(student.guardian_mobile);
        if ((p1 && txPhonesSet.has(p1)) || (p2 && txPhonesSet.has(p2))) {
            score += 30;
            reasons.push('Phone');
        }

        const sCol = student._collegeCode !== undefined ? student._collegeCode : detectCollegeCode(`${student.college || ''} ${student.program || ''}`);
        if (txCollegeCode && sCol && txCollegeCode === sCol) {
            score += 25;
            reasons.push('College/Program');
        }

        return { student, score, reason: [...new Set(reasons)].join(' + ') };
    }).sort((a, b) => b.score - a.score);

    if (scored[0].score > 0 && (scored[0].score - (scored[1]?.score || 0)) >= 20) {
        return {
            student: scored[0].student,
            disambiguatedBy: scored[0].reason,
            ambiguous: false
        };
    }

    return { student: null, disambiguatedBy: null, ambiguous: true };
}

/**
 * Matches an ordered 3+ token query name against a student's 3+ token full name
 * (e.g. "Aya Ramadan Rashed" -> "Aya Ramadan Mohamed Rashed"), requiring:
 * - First name token (pos 0) and Father's name token (pos 1) to match in order
 * - All remaining query tokens to match in strictly increasing order.
 */
function scoreOrderedNameTokens(qTokens, tTokens) {
    if (!qTokens || !tTokens || qTokens.length < 3 || tTokens.length < 3) return 0;
    if (qTokens.length > tTokens.length) return 0;

    // Position 0 (Given name) and Position 1 (Father's name) must match
    const sim0 = tokenSimilarity(qTokens[0], tTokens[0]);
    if (sim0 < 0.85) return 0;
    const sim1 = tokenSimilarity(qTokens[1], tTokens[1]);
    if (sim1 < 0.85) return 0;

    let tIdx = 2;
    let simSum = sim0 + sim1;
    for (let qIdx = 2; qIdx < qTokens.length; qIdx++) {
        const qt = qTokens[qIdx];
        let foundSim = 0;
        while (tIdx < tTokens.length) {
            const s = tokenSimilarity(qt, tTokens[tIdx]);
            tIdx++;
            if (s >= 0.84) {
                foundSim = s;
                break;
            }
        }
        if (!foundSim) return 0;
        simSum += foundSim;
    }

    const avgSim = simSum / qTokens.length;
    const coverageBonus = (qTokens.length / Math.max(qTokens.length, tTokens.length)) * 0.08;
    // Slight bonus when the last token of query matches the last token (family surname) of target
    const lastMatches = tokenSimilarity(qTokens[qTokens.length - 1], tTokens[tTokens.length - 1]) >= 0.85 ? 0.04 : 0;
    return Math.min(0.99, avgSim * 0.88 + coverageBonus + lastMatches);
}

/**
 * High-precision single-transaction matcher used by Auto Matcher.
 */
export function matchTransactionToStudent(tx, {
    index,
    link = null,
    existingFix = null,
    enableNameMatch = false,
    sharedMobileSet = null
} = {}) {
    if (!tx || !index) {
        return { proposedStudent: null, matchReason: '', confidenceTier: 'unmatched' };
    }

    const rawTxSid = tx.student_id ? String(tx.student_id).trim() : '';
    const origTxSid = tx.original_student_id ? String(tx.original_student_id).trim() : '';
    const customInput = link?.custom_input_value ? String(link.custom_input_value).trim() : '';

    const { nameCandidateStrings, nameTokensSet, emailRegex, txCollegeCode, context } = collectMatchSignals({ tx, link, rawTxSid, origTxSid, customInput });

    // Priority 0: Existing Manual Fix for Reference
    if (existingFix && existingFix.correct_id) {
        for (const candId of extractCandidateStudentIds(existingFix.correct_id)) {
            const st = index.idMap.get(candId) || index.idMap.get(candId.toUpperCase());
            if (st) {
                return {
                    proposedStudent: st,
                    matchReason: 'Existing Manual Fix for Reference',
                    confidenceTier: 'high'
                };
            }
        }
    }

    // Priority 1a: Student ID in Link Info (exact or embedded token)
    if (customInput) {
        for (const candId of extractCandidateStudentIds(customInput)) {
            const st = index.idMap.get(candId) || index.idMap.get(candId.toUpperCase());
            if (st) {
                return {
                    proposedStudent: st,
                    matchReason: 'Found exact ID in Link Info',
                    confidenceTier: 'high'
                };
            }
        }
    }

    // Priority 1b: Student ID in Transaction student_id or original_student_id (normalized / 0-padded / embedded)
    for (const sidField of [rawTxSid, origTxSid]) {
        if (!sidField) continue;
        for (const candId of extractCandidateStudentIds(sidField)) {
            const st = index.idMap.get(candId) || index.idMap.get(candId.toUpperCase());
            if (st) {
                return {
                    proposedStudent: st,
                    matchReason: 'Normalized Student ID in Transaction',
                    confidenceTier: 'high'
                };
            }
        }
    }

    const tryEmailMatch = createEmailMatcher(index, emailRegex, context);

    const emailLinkHit = tryEmailMatch(link?.customer_email, 'Email matched via Link Info') ||
        tryEmailMatch(tx.customer_email, 'Email matched via Transaction Info') ||
        tryEmailMatch(customInput, 'Email matched via Link Info');
    if (emailLinkHit) return emailLinkHit;

    const emailTxHit = tryEmailMatch(rawTxSid, 'Email entered in Transaction ID field') ||
        tryEmailMatch(origTxSid, 'Email entered in Transaction ID field');
    if (emailTxHit) return emailTxHit;

    const tryNationalIdMatch = createNationalIdMatcher(index, context);

    const nidLinkHit = tryNationalIdMatch(link?.customer_national_id, 'National ID matched via Link Info') ||
        tryNationalIdMatch(tx.customer_national_id, 'National ID matched via Transaction Info') ||
        tryNationalIdMatch(customInput, 'National ID matched via Link Info');
    if (nidLinkHit) return nidLinkHit;

    const nidTxHit = tryNationalIdMatch(rawTxSid, 'National ID entered in Transaction ID field') ||
        tryNationalIdMatch(origTxSid, 'National ID entered in Transaction ID field');
    if (nidTxHit) return nidTxHit;

    const findBestNameMatch = createNameMatcher({ index, nameCandidateStrings, txCollegeCode, context });

    const hit = matchByPhone({ tx, index, link, enableNameMatch, sharedMobileSet, rawTxSid, origTxSid, customInput, nameTokensSet, context, findBestNameMatch });
    if (hit) return hit;

    // Priority 5: Name Matching (when enabled)
    if (enableNameMatch) {
        const nameHit = findBestNameMatch();
        if (nameHit) {
            return {
                proposedStudent: nameHit.student,
                matchReason: nameHit.matchReason,
                confidenceTier: 'name'
            };
        }
    }

    return { proposedStudent: null, matchReason: '', confidenceTier: 'unmatched' };
}

function matchByPhone({ tx, index, link, enableNameMatch, sharedMobileSet, rawTxSid, origTxSid, customInput, nameTokensSet, context, findBestNameMatch }) {
    // Priority 4a, 4b, 4c: Phone number matching (Direct Student Mobile prioritized over Guardian Mobile)
    const phoneSources = [
        { key: normalizePhoneKey(link?.customer_mobile), label: 'Phone number matched via Link Info', isTerminalMobile: false },
        { key: normalizePhoneKey(customInput, { strictMobile: true }), label: 'Phone number matched via Link Info', isTerminalMobile: false },
        { key: normalizePhoneKey(rawTxSid, { strictMobile: true }), label: 'Phone number entered in Transaction ID field', isTerminalMobile: false },
        { key: normalizePhoneKey(origTxSid, { strictMobile: true }), label: 'Phone number entered in Transaction ID field', isTerminalMobile: false },
        { key: normalizePhoneKey(tx.customer_mobile), label: 'Phone number matched via Transaction data', isTerminalMobile: true }
    ];

    for (const src of phoneSources) {
        if (!src.key) continue;

        // Try direct student mobile first, then guardian mobile
        const directCands = index.directMobileMap.get(src.key);
        const guardianCands = index.guardianMobileMap.get(src.key);
        let resolved = resolveCandidateGroup(directCands, context);
        let isGuardian = false;
        if (!resolved.student && !resolved.ambiguous && guardianCands && guardianCands.length > 0) {
            resolved = resolveCandidateGroup(guardianCands, context);
            isGuardian = true;
        }

        if (resolved.student) {
            const matchedStudent = resolved.student;
            let sTokenSet = matchedStudent._allNameTokenSet;
            if (!sTokenSet) {
                const sNorm = `${normalizeAutoMatchName(matchedStudent.full_name || '')} ${normalizeAutoMatchName(matchedStudent.arabic_name || '')} ${normalizeAutoMatchName(matchedStudent.guardian_name || '')}`.trim();
                sTokenSet = new Set(sNorm ? sNorm.split(/\s+/) : []);
                matchedStudent._allNameTokenSet = sTokenSet;
            }
            let hasNameOverlap = false;
            if (nameTokensSet.size > 0) {
                for (const t of nameTokensSet) {
                    if (sTokenSet.has(t)) {
                        hasNameOverlap = true;
                        break;
                    }
                }
            }

            // Guard against Fawry Kiosk / Third-Party Terminal Mobile conflicts:
            // If the match came from tx.customer_mobile AND rawTxSid contains a 3+ word student name
            // that has ZERO overlap with the phone owner, check if that name belongs to another student!
            if (src.isTerminalMobile && !hasNameOverlap && nameTokensSet.size >= 3) {
                const nameHit = findBestNameMatch();
                if (nameHit && (nameHit.student._normSidForIdx || normalizeStudentIdValue(nameHit.student.student_id)) !== (matchedStudent._normSidForIdx || normalizeStudentIdValue(matchedStudent.student_id))) {
                    if (enableNameMatch) {
                        return {
                            proposedStudent: nameHit.student,
                            matchReason: nameHit.matchReason,
                            confidenceTier: 'name'
                        };
                    }
                    // Do not assign Student B's named transaction to Student A's terminal phone
                    continue;
                }
                if (sharedMobileSet && sharedMobileSet.has(src.key)) {
                    continue;
                }
            }

            let reason = src.label;
            if (isGuardian && !reason.includes('Guardian')) {
                reason = `${reason} (Guardian Mobile)`;
            }
            if (resolved.disambiguatedBy) {
                reason = `${reason} — Disambiguated by ${resolved.disambiguatedBy}`;
            } else if (hasNameOverlap && nameTokensSet.size >= 2) {
                reason = `${reason} (Verified by Student Name)`;
            }

            return {
                proposedStudent: matchedStudent,
                matchReason: reason,
                confidenceTier: 'phone'
            };
        }
    }
}

function createNameMatcher({ index, nameCandidateStrings, txCollegeCode, context }) {
    // Helper: evaluate name candidates (memoized per transaction; used for Priority 5 and kiosk-phone conflict guard)
    let _nameMatchComputed = false;
    let _cachedNameMatch = null;
    const findBestNameMatch = () => {
        if (_nameMatchComputed) return _cachedNameMatch;
        _nameMatchComputed = true;

        for (const { text, source } of nameCandidateStrings) {
            const normQuery = normalizeAutoMatchName(text);
            if (!normQuery) continue;
            const qTokens = normQuery.split(' ').filter(t => t.length >= 2);
            if (qTokens.length < 2) continue;

            // 5a: Exact normalized full name (English or Arabic)
            const exactCands = index.exactNameMap.get(normQuery);
            if (exactCands && exactCands.length > 0) {
                const resolved = resolveCandidateGroup(exactCands, context);
                if (resolved.student) {
                    _cachedNameMatch = {
                        student: resolved.student,
                        matchReason: `Exact Name matched via ${source}`,
                        score: 1.0,
                        isExact: true
                    };
                    return _cachedNameMatch;
                }
            }

            // 5b: Ordered 3+ token subsequence match (e.g. 3-part name vs 4-part official name)
            if (qTokens.length >= 3) {
                const pool = index.firstTokenIndex.get(qTokens[0]) || getFuzzyFirstTokenPool(index, qTokens[0]);
                let bestCand = null;
                let bestScore = 0;
                let secondBestScore = 0;

                for (const cand of pool) {
                    const sEn = scoreOrderedNameTokens(qTokens, cand.enTokens);
                    const sAr = scoreOrderedNameTokens(qTokens, cand.arTokens);
                    let sc = Math.max(sEn, sAr);
                    if (sc > 0 && txCollegeCode && cand.collegeCode && txCollegeCode === cand.collegeCode) {
                        sc = Math.min(0.99, sc + 0.03);
                    }
                    if (sc > bestScore) {
                        secondBestScore = bestScore;
                        bestScore = sc;
                        bestCand = cand;
                    } else if (sc > secondBestScore && cand.sid !== bestCand?.sid) {
                        secondBestScore = sc;
                    }
                }

                if (bestCand && bestScore >= 0.85 && (bestScore - secondBestScore) >= 0.06) {
                    const confidence = Math.round(bestScore * 100);
                    _cachedNameMatch = {
                        student: bestCand.student,
                        matchReason: `Full Name matched via ${source} (${confidence}%): "${bestCand.student.full_name || bestCand.student.arabic_name}"`,
                        score: bestScore,
                        isExact: false
                    };
                    return _cachedNameMatch;
                }
            }

            // 5c: Exact 3+ token Guardian Name match
            if (qTokens.length >= 3) {
                const guardCands = index.exactGuardianNameMap.get(normQuery);
                if (guardCands && guardCands.length > 0) {
                    const resolved = resolveCandidateGroup(guardCands, context);
                    if (resolved.student) {
                        _cachedNameMatch = {
                            student: resolved.student,
                            matchReason: `Guardian Name matched via ${source}`,
                            score: 0.92,
                            isExact: true
                        };
                        return _cachedNameMatch;
                    }
                }
            }

            // 5d: Guarded Fuzzy Match on 3+ token names using prefix/suffix candidate pool instead of full 22k scan
            if (qTokens.length >= 3 && index.preparedStudents.length > 0) {
                const fuzzyPool = getFuzzyFirstTokenPool(index, qTokens[0]);
                let bestCand = null;
                let bestSim = 0;
                let secondSim = 0;

                for (const cand of fuzzyPool) {
                    for (const tTokens of [cand.enTokens, cand.arTokens]) {
                        if (!tTokens || tTokens.length < 3) continue;
                        const s0 = tokenSimilarity(qTokens[0], tTokens[0]);
                        if (s0 < 0.80) continue;
                        const s1 = tokenSimilarity(qTokens[1], tTokens[1]);
                        if (s1 < 0.80) continue;

                        const compareLen = Math.min(qTokens.length, tTokens.length);
                        let sum = s0 + s1;
                        let ok = true;
                        for (let i = 2; i < compareLen; i++) {
                            const si = tokenSimilarity(qTokens[i], tTokens[i]);
                            const siLast = (i === qTokens.length - 1) ? tokenSimilarity(qTokens[i], tTokens[tTokens.length - 1]) : 0;
                            const bestTokenSim = Math.max(si, siLast);
                            if (bestTokenSim < 0.78) {
                                ok = false;
                                break;
                            }
                            sum += bestTokenSim;
                        }
                        if (!ok) continue;
                        const avg = sum / compareLen;
                        if (avg > bestSim) {
                            if (cand.sid !== bestCand?.sid) secondSim = bestSim;
                            bestSim = avg;
                            bestCand = cand;
                        } else if (avg > secondSim && cand.sid !== bestCand?.sid) {
                            secondSim = avg;
                        }
                    }
                }

                if (bestCand && bestSim >= 0.86 && (bestSim - secondSim) >= 0.04) {
                    const confidence = Math.round(bestSim * 100);
                    _cachedNameMatch = {
                        student: bestCand.student,
                        matchReason: `Fuzzy Name Match (Confidence: ${confidence}%): "${bestCand.student.full_name || bestCand.student.arabic_name}"`,
                        score: bestSim,
                        isExact: false
                    };
                    return _cachedNameMatch;
                }
            }
        }
        return null;
    };
    return findBestNameMatch;
}

function createNationalIdMatcher(index, context) {
    // Priority 3a & 3b: National ID in Link Info, stored Transaction metadata, or Transaction ID field
    const extractNationalIdCandidates = (rawStr) => {
        if (!rawStr) return [];
        const ascii = toAsciiDigits(String(rawStr));
        const list = [];
        const direct = normalizeNationalIdKey(ascii);
        if (direct) list.push(direct);
        const digitsOnly = ascii.replace(/[^0-9]/g, '');
        if (digitsOnly.length === 14) list.push(digitsOnly);
        const egNidRegex = /(?:^|\D)([23]\d{13})(?:\D|$)/g;
        let m;
        while ((m = egNidRegex.exec(ascii)) !== null) {
            if (!list.includes(m[1])) list.push(m[1]);
        }
        return list;
    };

    const tryNationalIdMatch = (rawStr, reasonLabel) => {
        for (const nid of extractNationalIdCandidates(rawStr)) {
            const cands = index.nationalIdMap.get(nid);
            const resolved = resolveCandidateGroup(cands, context);
            if (resolved.student) {
                return {
                    proposedStudent: resolved.student,
                    matchReason: resolved.disambiguatedBy ? `${reasonLabel} (${resolved.disambiguatedBy})` : reasonLabel,
                    confidenceTier: 'high'
                };
            }
        }
        return null;
    };
    return tryNationalIdMatch;
}

function createEmailMatcher(index, emailRegex, context) {
    // Priority 2a & 2b: Email in Link Info, stored Transaction metadata, or Transaction ID field
    const tryEmailMatch = (rawStr, reasonLabel) => {
        if (!rawStr) return null;
        const foundEmails = String(rawStr).toLowerCase().match(emailRegex) || [];
        for (const emRaw of foundEmails) {
            const em = emRaw.trim();
            const fixedEm = normalizeEmailDomainTypo(em);
            const directCands = index.emailMap.get(em);
            const typoFixed = (!directCands || directCands.length === 0) && fixedEm !== em;
            const cands = typoFixed ? index.emailMap.get(fixedEm) : directCands;
            const resolved = resolveCandidateGroup(cands, context);
            if (resolved.student) {
                const label = typoFixed ? `${reasonLabel} (Domain Corrected)` : reasonLabel;
                return {
                    proposedStudent: resolved.student,
                    matchReason: resolved.disambiguatedBy ? `${label} (${resolved.disambiguatedBy})` : label,
                    confidenceTier: 'high'
                };
            }
            // Also check if university email local-part contains a 9-digit NU student ID
            const checkEm = fixedEm.endsWith('@nu.edu.eg') ? fixedEm : em;
            if (checkEm.endsWith('@nu.edu.eg')) {
                const localPart = checkEm.split('@')[0];
                for (const candId of extractCandidateStudentIds(localPart)) {
                    const st = index.idMap.get(candId);
                    if (st) {
                        const label = fixedEm !== em ? `${reasonLabel} (Domain Corrected)` : reasonLabel;
                        return {
                            proposedStudent: st,
                            matchReason: `${label} (ID in NU Email)`,
                            confidenceTier: 'high'
                        };
                    }
                }
            }
        }
        return null;
    };
    return tryEmailMatch;
}

function collectMatchSignals({ tx, link, rawTxSid, origTxSid, customInput }) {
    // Gather contextual signals for sibling/collision disambiguation
    const nameCandidateStrings = [];
    if (link?.customer_name) nameCandidateStrings.push({ text: String(link.customer_name).trim(), source: 'Link Info' });
    if (rawTxSid && /[A-Za-z\u0600-\u06FF]/.test(rawTxSid) && !rawTxSid.includes('@')) {
        nameCandidateStrings.push({ text: rawTxSid, source: 'Transaction data' });
    }
    if (origTxSid && origTxSid !== rawTxSid && /[A-Za-z\u0600-\u06FF]/.test(origTxSid) && !origTxSid.includes('@')) {
        nameCandidateStrings.push({ text: origTxSid, source: 'Original Transaction ID' });
    }
    if (customInput && /[A-Za-z\u0600-\u06FF]/.test(customInput) && !customInput.includes('@')) {
        nameCandidateStrings.push({ text: customInput, source: 'Link Info' });
    }

    const nameTokensSet = new Set();
    for (const nc of nameCandidateStrings) {
        const norm = normalizeAutoMatchName(nc.text);
        if (norm) norm.split(' ').forEach(t => nameTokensSet.add(t));
    }

    const txEmailsSet = new Set();
    const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
    for (const src of [link?.customer_email, tx.customer_email, customInput, rawTxSid, origTxSid]) {
        if (!src) continue;
        const matches = String(src).toLowerCase().match(emailRegex);
        if (matches) {
            matches.forEach(e => {
                const trimmed = e.trim();
                txEmailsSet.add(trimmed);
                const fixed = normalizeEmailDomainTypo(trimmed);
                if (fixed) txEmailsSet.add(fixed);
            });
        }
    }

    const txPhonesSet = new Set();
    for (const p of [
        normalizePhoneKey(link?.customer_mobile),
        normalizePhoneKey(customInput, { strictMobile: true }),
        normalizePhoneKey(rawTxSid, { strictMobile: true }),
        normalizePhoneKey(origTxSid, { strictMobile: true }),
        normalizePhoneKey(tx.customer_mobile)
    ]) {
        if (p) txPhonesSet.add(p);
    }

    const txCollegeCode = detectCollegeCode(`${tx.item_name || ''} ${tx.mapping || ''} ${tx.second_mapping || ''}`);
    const context = { nameTokensSet, txPhonesSet, txEmailsSet, txCollegeCode };
    return { nameCandidateStrings, nameTokensSet, emailRegex, txCollegeCode, context };
}

const PERIOD_MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Extracts a normalized 'YYYY-MM' accounting period month from a Date, YYYY-MM string, or date string.
 */
export function toPeriodMonth(dateInput) {
    if (dateInput === null || dateInput === undefined || dateInput === '') return '';
    if (typeof dateInput === 'string') {
        const trimmed = dateInput.trim();
        if (/^\d{4}-(0[1-9]|1[0-2])$/.test(trimmed)) return trimmed;
    }
    const dOnly = toDateOnly(dateInput);
    if (!dOnly || typeof dOnly !== 'string') return '';
    const ym = dOnly.slice(0, 7);
    return /^\d{4}-(0[1-9]|1[0-2])$/.test(ym) ? ym : '';
}

/**
 * Returns true if the given date or YYYY-MM string belongs to any closed period in closedPeriodSet.
 */
export function isDateInClosedPeriods(dateInput, closedPeriodSet) {
    if (!closedPeriodSet) return false;
    const size = closedPeriodSet instanceof Set ? closedPeriodSet.size : (Array.isArray(closedPeriodSet) ? closedPeriodSet.length : 0);
    if (size === 0) return false;
    const ym = toPeriodMonth(dateInput);
    if (!ym) return false;
    return closedPeriodSet instanceof Set ? closedPeriodSet.has(ym) : closedPeriodSet.includes(ym);
}

/**
 * Scans rows and returns rows whose date belongs to a closed period along with the sorted closed months found.
 */
export function findClosedPeriodsInRows(rows, closedPeriodSet, dateGetter = 'payment_date') {
    const blockedRows = [];
    const months = new Set();
    if (!Array.isArray(rows) || rows.length === 0 || !closedPeriodSet) {
        return { blockedRows, closedMonths: [] };
    }
    const hasSet = closedPeriodSet instanceof Set ? closedPeriodSet.size > 0 : (Array.isArray(closedPeriodSet) && closedPeriodSet.length > 0);
    if (!hasSet) return { blockedRows, closedMonths: [] };

    const getDate = typeof dateGetter === 'function' ? dateGetter : (r) => r?.[dateGetter];
    for (const row of rows) {
        const rawDate = getDate(row);
        const ym = toPeriodMonth(rawDate);
        if (!ym) continue;
        const isClosed = closedPeriodSet instanceof Set ? closedPeriodSet.has(ym) : closedPeriodSet.includes(ym);
        if (isClosed) {
            blockedRows.push(row);
            months.add(ym);
        }
    }
    return {
        blockedRows,
        closedMonths: Array.from(months).sort()
    };
}

/**
 * Formats 'YYYY-MM' (e.g. '2026-09') to 'Sep 2026' without local timezone shift.
 */
export function formatPeriodMonthLabel(periodMonth) {
    const str = String(periodMonth || '').trim();
    const m = str.match(/^(\d{4})-(0[1-9]|1[0-2])$/);
    if (!m) return str;
    const monthName = PERIOD_MONTH_NAMES[Number(m[2]) - 1];
    return monthName ? `${monthName} ${m[1]}` : str;
}

/**
 * Builds an RFC-4180 CSV string with formula-injection sanitization for import issue reports.
 */
export function buildImportIssuesCsv(issues) {
    if (!Array.isArray(issues) || issues.length === 0) return '';
    const headers = ['Category', 'File Name', 'Reference Number', 'Payment Date', 'Student ID', 'Item Name', 'Item Price', 'Bank', 'Status', 'Reason'];
    const quoteCell = (raw) => {
        const safe = raw === null || raw === undefined ? '' : String(sanitizeExcelValue(raw));
        if (/[",\r\n]/.test(safe)) {
            return `"${safe.replace(/"/g, '""')}"`;
        }
        return safe;
    };
    const lines = [headers.map(quoteCell).join(',')];
    for (const item of issues) {
        if (!item) continue;
        const row = [
            item.category || '',
            item.file_name || '',
            item.reference_number || '',
            item.payment_date || '',
            item.student_id || '',
            item.item_name || '',
            item.item_price ?? '',
            item.bank || '',
            item.status || '',
            item.reason || ''
        ];
        lines.push(row.map(quoteCell).join(','));
    }
    return lines.join('\r\n');
}

// Safety review for "Apply Student ID" on several selected transactions. One payment should belong to
// one student, so a selection that would overwrite several different valid students who also paid from
// different mobile numbers is almost certainly a mis-click and is blocked.
const normalizeMobileForCompare = (m) => String(m || '').replace(/\D/g, '').slice(-10);
export function analyzeBulkIdAssignment(rows, newId) {
    const target = String(newId || '').trim();
    const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
    const sameKey = (v) => String(v || '').trim().toLowerCase();
    const changing = list.filter(tx => sameKey(tx.student_id) !== sameKey(target));
    const unchanged = list.length - changing.length;
    const overwrittenIds = [...new Set(changing.map(tx => String(tx.student_id || '').trim()).filter(Boolean))];
    const overwrittenValidIds = [...new Set(changing
        .filter(tx => String(tx.student_id || '').trim() && validateID(String(tx.student_id).trim()) === 'Valid')
        .map(tx => String(tx.student_id).trim()))];
    const mobiles = [...new Set(list.map(tx => normalizeMobileForCompare(tx.customer_mobile)).filter(Boolean))];
    const reasons = [];
    let blocked = false;
    if (overwrittenValidIds.length > 1 && mobiles.length > 1) {
        blocked = true;
        reasons.push(`The selected rows belong to ${overwrittenValidIds.length} different students with valid IDs, paid from ${mobiles.length} different mobile numbers. Assign IDs one student at a time.`);
    } else {
        if (overwrittenValidIds.length > 1) reasons.push(`This replaces ${overwrittenValidIds.length} different valid Student IDs.`);
        if (mobiles.length > 1) reasons.push(`The rows were paid from ${mobiles.length} different mobile numbers.`);
        if (changing.length > 10) reasons.push(`${changing.length} transactions will change.`);
        if (overwrittenValidIds.length === 1 && overwrittenValidIds[0]) reasons.push(`Valid Student ID ${overwrittenValidIds[0]} will be replaced.`);
    }
    const requiresTypedConfirm = !blocked && (overwrittenValidIds.length > 1 || mobiles.length > 1 || changing.length > 10);
    return { target, changing, unchanged, overwrittenIds, overwrittenValidIds, mobiles, blocked, requiresTypedConfirm, reasons };
}
