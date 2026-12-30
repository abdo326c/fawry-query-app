/**
 * Shared registry of exportable columns, built-in presets, CSV/XLSX builders, and download helper.
 * Pure functions are safe to import in Node tests and the browser.
 */
import { dateToExcelSerial, sanitizeExcelValue, toDateOnly, writeCompressedExcel } from './rules.js';

export const EXPORT_SCOPES = {
    transactions: {
        scope: 'transactions',
        label: 'Transactions',
        btnId: 'btn-export',
        sheetName: 'Fawry Query',
        filePrefix: 'Fawry_Query_Export',
        columns: [
            { key: 'reference_number', label: 'Reference Number', wch: 16, sqlCols: ['reference_number'] },
            { key: 'payment_date', label: 'Payment Date', wch: 14, sqlCols: ['payment_date'], isDate: true },
            { key: 'student_id', label: 'Student ID', wch: 14, sqlCols: ['student_id'] },
            { key: 'student_level', label: 'Level', wch: 10, sqlCols: ['student_id', 'student_level'] },
            { key: 'customer_mobile', label: 'Customer Mobile Number', wch: 18, sqlCols: ['customer_mobile'] },
            { key: 'total_amount', label: 'Total Amount Plus Fees', wch: 18, sqlCols: ['total_amount'] },
            { key: 'net_amount', label: 'Net Amount', wch: 14, sqlCols: ['net_amount'] },
            { key: 'fawry_fees', label: 'Fawry Fees', wch: 12, sqlCols: ['fawry_fees'] },
            { key: 'payment_status', label: 'Payment Status', wch: 14, sqlCols: ['payment_status'] },
            { key: 'item_name', label: 'Item Name', wch: 30, sqlCols: ['item_name'] },
            { key: 'item_price', label: 'Item Price', wch: 14, sqlCols: ['item_price'] },
            { key: 'mapping', label: 'Mapping', wch: 18, sqlCols: ['mapping'] },
            { key: 'second_mapping', label: '2nd Mapping', wch: 16, sqlCols: ['second_mapping'] },
            { key: 'is_settled', label: 'Is Settled', wch: 11, sqlCols: ['is_settled'] },
            { key: 'settlement_batch', label: 'Settlement Batch', wch: 24, sqlCols: ['settlement_batch'] },
            { key: 'merchant_name', label: 'Merchant Name', wch: 22, sqlCols: ['merchant_name'] },
            { key: 'bank', label: 'Bank', wch: 14, sqlCols: ['bank'] },
            { key: 'check_column', label: 'Check Column', wch: 28, sqlCols: ['check_column'] },
            { key: 'id_status', label: 'ID Status', wch: 18, sqlCols: ['id_status'] },
            { key: 'customer_email', label: 'Customer Email', wch: 28, sqlCols: ['customer_email'] },
            { key: 'customer_national_id', label: 'Customer National ID', wch: 18, sqlCols: ['customer_national_id'] },
            // Optional extras (not in default Full template to keep existing A–U layout identical)
            { key: 'erp_batch_number', label: 'ERP Batch', wch: 18, sqlCols: ['erp_batch_number'], optional: true },
            { key: 'erp_voucher', label: 'ERP Voucher', wch: 18, sqlCols: ['erp_voucher'], optional: true },
            { key: 'file_name', label: 'Import File', wch: 26, sqlCols: ['file_name'], optional: true }
        ],
        builtIns: [
            {
                id: 'builtin:transactions:full',
                name: 'Full Export (21 Standard Columns)',
                format: 'xlsx',
                columns: [
                    'reference_number', 'payment_date', 'student_id', 'student_level', 'customer_mobile',
                    'total_amount', 'net_amount', 'fawry_fees', 'payment_status', 'item_name', 'item_price',
                    'mapping', 'second_mapping', 'is_settled', 'settlement_batch', 'merchant_name', 'bank',
                    'check_column', 'id_status', 'customer_email', 'customer_national_id'
                ]
            },
            {
                id: 'builtin:transactions:compact',
                name: 'Compact Finance (9 Columns)',
                format: 'xlsx',
                columns: [
                    'reference_number', 'payment_date', 'student_id', 'student_level',
                    'item_name', 'item_price', 'mapping', 'bank', 'id_status'
                ]
            },
            {
                id: 'builtin:transactions:reconciliation',
                name: 'Settlement & Reconciliation (9 Columns)',
                format: 'xlsx',
                columns: [
                    'reference_number', 'payment_date', 'student_id', 'total_amount',
                    'net_amount', 'fawry_fees', 'is_settled', 'settlement_batch', 'bank'
                ]
            },
            {
                id: 'builtin:transactions:fast_csv',
                name: 'Fast Lightweight CSV (9 Columns)',
                format: 'csv',
                columns: [
                    'reference_number', 'payment_date', 'student_id', 'student_level',
                    'item_name', 'item_price', 'mapping', 'bank', 'id_status'
                ]
            }
        ],
        compactColumns: [
            'reference_number', 'payment_date', 'student_id', 'student_level',
            'item_name', 'item_price', 'mapping', 'bank', 'id_status'
        ]
    },
    foreign_transactions: {
        scope: 'foreign_transactions',
        label: 'Banque Misr (USD) Transactions',
        btnId: 'btn-foreign-export-excel',
        sheetName: 'BM_Transactions',
        filePrefix: 'BM_Transactions',
        columns: [
            { key: 'reference_number', label: 'Ref Number', wch: 20 },
            { key: 'date', label: 'Date', wch: 14, isDate: true },
            { key: 'student_id', label: 'Student ID', wch: 14 },
            { key: 'student_level', label: 'Level', wch: 10 },
            { key: 'amount', label: 'Item Price', wch: 14 },
            { key: 'currency', label: 'Currency', wch: 10 },
            { key: 'description', label: 'Description', wch: 36 },
            { key: 'mapping', label: 'Mapping', wch: 18 },
            { key: 'second_mapping', label: '2nd Mapping', wch: 16 },
            { key: 'bank', label: 'Bank', wch: 14 },
            { key: 'id_status', label: 'ID Status', wch: 18 },
            // Optional extras
            { key: 'matched_student_name', label: 'Matched Student Name', wch: 26, optional: true },
            { key: 'extracted_name', label: 'Extracted Name', wch: 24, optional: true },
            { key: 'handler_name', label: 'Handler Name', wch: 24, optional: true },
            { key: 'deposit_method', label: 'Deposit Method', wch: 18, optional: true },
            { key: 'account_number', label: 'Account Number', wch: 20, optional: true },
            { key: 'erp_batch_number', label: 'ERP Batch', wch: 18, optional: true },
            { key: 'erp_voucher', label: 'ERP Voucher', wch: 18, optional: true }
        ],
        builtIns: [
            {
                id: 'builtin:foreign_transactions:full',
                name: 'Full BM Export (11 Standard Columns)',
                format: 'xlsx',
                columns: [
                    'reference_number', 'date', 'student_id', 'student_level', 'amount',
                    'currency', 'description', 'mapping', 'second_mapping', 'bank', 'id_status'
                ]
            },
            {
                id: 'builtin:foreign_transactions:compact',
                name: 'Compact BM (8 Columns)',
                format: 'xlsx',
                columns: ['reference_number', 'date', 'student_id', 'student_level', 'amount', 'currency', 'mapping', 'id_status']
            },
            {
                id: 'builtin:foreign_transactions:fast_csv',
                name: 'Fast Lightweight CSV (8 Columns)',
                format: 'csv',
                columns: ['reference_number', 'date', 'student_id', 'student_level', 'amount', 'currency', 'mapping', 'id_status']
            }
        ],
        compactColumns: ['reference_number', 'date', 'student_id', 'student_level', 'amount', 'currency', 'mapping', 'id_status']
    },
    students: {
        scope: 'students',
        label: 'Student Directory',
        btnId: 'btn-export-students',
        sheetName: 'Students',
        filePrefix: 'Student_Master_Export',
        columns: [
            { key: 'student_id', label: 'Student ID', wch: 14 },
            { key: 'level', label: 'Level', wch: 10 },
            { key: 'full_name', label: 'Full Name', wch: 28 },
            { key: 'arabic_name', label: 'Arabic Name', wch: 26 },
            { key: 'email', label: 'Email', wch: 28 },
            { key: 'personal_email', label: 'Personal Email', wch: 28 },
            { key: 'mobile', label: 'Mobile', wch: 16 },
            { key: 'national_id', label: 'National ID', wch: 18 },
            { key: 'college', label: 'College', wch: 22 },
            { key: 'program', label: 'Program', wch: 24 },
            { key: 'guardian_name', label: 'Guardian Name', wch: 24 },
            { key: 'guardian_mobile', label: 'Guardian Mobile', wch: 16 },
            { key: 'source', label: 'Source', wch: 16 }
        ],
        builtIns: [
            {
                id: 'builtin:students:full',
                name: 'Full Directory (13 Columns)',
                format: 'xlsx',
                columns: [
                    'student_id', 'level', 'full_name', 'arabic_name', 'email', 'personal_email',
                    'mobile', 'national_id', 'college', 'program', 'guardian_name', 'guardian_mobile', 'source'
                ]
            },
            {
                id: 'builtin:students:compact',
                name: 'Compact Roster (7 Columns)',
                format: 'xlsx',
                columns: ['student_id', 'level', 'full_name', 'email', 'mobile', 'college', 'program']
            },
            {
                id: 'builtin:students:fast_csv',
                name: 'Fast Lightweight CSV (7 Columns)',
                format: 'csv',
                columns: ['student_id', 'level', 'full_name', 'email', 'mobile', 'college', 'program']
            }
        ],
        compactColumns: ['student_id', 'level', 'full_name', 'email', 'mobile', 'college', 'program']
    },
    automatch: {
        scope: 'automatch',
        label: 'Auto-Matcher Results',
        btnId: 'btn-export-automatch',
        sheetName: 'Auto-Matcher Results',
        filePrefix: 'Auto_Matcher_Results',
        columns: [
            { key: 'reference_number', label: 'Reference Number', wch: 16 },
            { key: 'payment_date', label: 'Payment Date', wch: 14, isDate: true },
            { key: 'current_student_id', label: 'Current Student ID', wch: 18 },
            { key: 'current_status', label: 'Current Status', wch: 24 },
            { key: 'confidence_tier', label: 'Confidence Tier', wch: 26 },
            { key: 'proposed_student_id', label: 'Proposed Fix (Student ID)', wch: 22 },
            { key: 'level', label: 'Level', wch: 10 },
            { key: 'proposed_student_name', label: 'Proposed Fix (Student Name)', wch: 30 },
            { key: 'match_reason', label: 'Match Reason', wch: 36 },
            { key: 'item_name', label: 'Item Name', wch: 28 },
            { key: 'mapping', label: 'Mapping', wch: 22 },
            { key: 'second_mapping', label: '2nd Mapping', wch: 22 },
            { key: 'amount', label: 'Amount', wch: 12 },
            { key: 'bank', label: 'Bank', wch: 14 },
            { key: 'customer_email', label: 'Customer Email', wch: 28, optional: true },
            { key: 'customer_national_id', label: 'Customer National ID', wch: 18, optional: true }
        ],
        builtIns: [
            {
                id: 'builtin:automatch:full',
                name: 'Full Results (14 Standard Columns)',
                format: 'xlsx',
                columns: [
                    'reference_number', 'payment_date', 'current_student_id', 'current_status',
                    'confidence_tier', 'proposed_student_id', 'level', 'proposed_student_name',
                    'match_reason', 'item_name', 'mapping', 'second_mapping', 'amount', 'bank'
                ]
            },
            {
                id: 'builtin:automatch:compact',
                name: 'Compact Review (7 Columns)',
                format: 'xlsx',
                columns: [
                    'reference_number', 'payment_date', 'current_student_id',
                    'proposed_student_id', 'proposed_student_name', 'match_reason', 'amount'
                ]
            }
        ],
        compactColumns: [
            'reference_number', 'payment_date', 'current_student_id',
            'proposed_student_id', 'proposed_student_name', 'match_reason', 'amount'
        ]
    },
    mappings: {
        scope: 'mappings',
        label: 'Item Mappings',
        btnId: 'btn-export-mappings',
        sheetName: 'Item Mappings',
        filePrefix: 'Item_Mappings_Export',
        columns: [
            { key: 'item_name', label: 'Item Name', wch: 34 },
            { key: 'adjusted_item_name', label: 'Adjusted Item Name', wch: 30 },
            { key: 'mapping', label: 'Mapping', wch: 20 },
            { key: 'second_mapping', label: '2nd Mapping', wch: 20 }
        ],
        builtIns: [
            {
                id: 'builtin:mappings:full',
                name: 'All Mappings (4 Columns)',
                format: 'xlsx',
                columns: ['item_name', 'adjusted_item_name', 'mapping', 'second_mapping']
            }
        ],
        compactColumns: ['item_name', 'mapping', 'second_mapping']
    },
    fixes: {
        scope: 'fixes',
        label: 'Manual Fixes',
        btnId: 'btn-export-fixes',
        sheetName: 'Manual Fixes',
        filePrefix: 'Manual_Fixes_Export',
        columns: [
            { key: 'reference_number', label: 'Reference Number', wch: 18 },
            { key: 'correct_id', label: 'Correct ID', wch: 16 },
            { key: 'item_name', label: 'Item Name', wch: 28 },
            { key: 'mapping', label: 'Mapping', wch: 18 },
            { key: 'second_mapping', label: '2nd Mapping', wch: 18 }
        ],
        builtIns: [
            {
                id: 'builtin:fixes:full',
                name: 'All Fixes (5 Columns)',
                format: 'xlsx',
                columns: ['reference_number', 'correct_id', 'item_name', 'mapping', 'second_mapping']
            }
        ],
        compactColumns: ['reference_number', 'correct_id', 'mapping']
    },
    payment_links: {
        scope: 'payment_links',
        label: 'Payment Links',
        btnId: 'btn-export-links',
        sheetName: 'Payment Links',
        filePrefix: 'Payment_Links_Export',
        columns: [
            { key: 'name', label: 'Item Name', wch: 42 },
            { key: 'amount', label: 'Amount (EGP)', wch: 15 },
            { key: 'invoice_number', label: 'Invoice Number', wch: 18 },
            { key: 'status', label: 'Status', wch: 16 },
            { key: 'creation_date', label: 'Creation Date', wch: 15, isDate: true },
            { key: 'expiry_date', label: 'Expiry Date', wch: 15, isDate: true },
            { key: 'invoice_link', label: 'Payment Link', wch: 55 }
        ],
        builtIns: [
            {
                id: 'builtin:payment_links:full',
                name: 'All Payment Links (7 Columns)',
                format: 'xlsx',
                columns: ['name', 'amount', 'invoice_number', 'status', 'creation_date', 'expiry_date', 'invoice_link']
            }
        ],
        compactColumns: ['name', 'amount', 'status', 'invoice_link']
    }
};

export function getExportScopeConfig(scope) {
    return EXPORT_SCOPES[scope] || null;
}

export function getBuiltInTemplates(scope) {
    const cfg = getExportScopeConfig(scope);
    if (!cfg) return [];
    return cfg.builtIns.map(b => ({
        ...b,
        scope: cfg.scope,
        is_builtin: true,
        is_shared: true,
        is_owner: false,
        can_edit: false,
        columns: [...b.columns]
    }));
}

export function sanitizeTemplateColumns(scope, columnKeys) {
    const cfg = getExportScopeConfig(scope);
    if (!cfg) return [];
    const valid = new Set(cfg.columns.map(c => c.key));
    const out = [];
    const seen = new Set();
    for (const key of (Array.isArray(columnKeys) ? columnKeys : [])) {
        if (valid.has(key) && !seen.has(key)) {
            seen.add(key);
            out.push(key);
        }
    }
    return out.length > 0 ? out : [...cfg.builtIns[0].columns];
}

/**
 * Computes the minimal SELECT column list needed for a server query (transactions),
 * always retaining `id` and `payment_date` so keyset pagination and chronological sort keep working.
 */
export function getRequiredSelectCols(scope, columnKeys) {
    const cfg = getExportScopeConfig(scope);
    if (!cfg) return '*';
    const keys = sanitizeTemplateColumns(scope, columnKeys);
    const colMap = new Map(cfg.columns.map(c => [c.key, c]));
    const cols = new Set(['id']);
    if (scope === 'transactions') cols.add('payment_date');
    for (const key of keys) {
        const def = colMap.get(key);
        if (!def) continue;
        const sqlCols = Array.isArray(def.sqlCols) ? def.sqlCols : [key];
        for (const sc of sqlCols) cols.add(sc);
    }
    return Array.from(cols).join(', ');
}

/**
 * Converts a 0-based column index into an Excel column letter (0 -> 'A', 25 -> 'Z', 26 -> 'AA').
 */
export function excelColLetter(colIndex) {
    let n = Number(colIndex);
    if (!Number.isInteger(n) || n < 0) return 'A';
    let s = '';
    while (n >= 0) {
        s = String.fromCharCode((n % 26) + 65) + s;
        n = Math.floor(n / 26) - 1;
    }
    return s;
}

/**
 * Projects mapped record objects (keyed by column.key) down to ONLY the selected headers
 * in exact template order, sanitizing string cells against formula injection.
 */
export function formatRowsForTemplate(scope, columnKeys, mappedRows) {
    const cfg = getExportScopeConfig(scope);
    if (!cfg) return { headers: [], colDefs: [], rows: [] };
    const keys = sanitizeTemplateColumns(scope, columnKeys);
    const colMap = new Map(cfg.columns.map(c => [c.key, c]));
    const colDefs = keys.map(k => colMap.get(k)).filter(Boolean);
    const headers = colDefs.map(d => d.label);

    const len = Array.isArray(mappedRows) ? mappedRows.length : 0;
    const rows = new Array(len);
    for (let i = 0; i < len; i++) {
        const src = mappedRows[i] || {};
        const out = {};
        for (let c = 0; c < colDefs.length; c++) {
            const def = colDefs[c];
            const val = src[def.key];
            out[def.label] = typeof val === 'string'
                ? sanitizeExcelValue(val)
                : (val === null || val === undefined ? '' : val);
        }
        rows[i] = out;
    }
    return { headers, colDefs, rows };
}

/**
 * Builds an RFC-4180 CSV string with a UTF-8 BOM (so Arabic displays cleanly in Excel)
 * and formula-injection sanitization on every cell.
 */
export function buildCsvContent(headers, formattedRows) {
    const quote = (raw) => {
        const safe = raw === null || raw === undefined ? '' : String(sanitizeExcelValue(String(raw)));
        if (/[",\r\n]/.test(safe)) {
            return `"${safe.replace(/"/g, '""')}"`;
        }
        return safe;
    };
    const lines = new Array((formattedRows?.length || 0) + 1);
    lines[0] = (headers || []).map(quote).join(',');
    for (let i = 0; i < (formattedRows?.length || 0); i++) {
        const row = formattedRows[i] || {};
        lines[i + 1] = headers.map(h => quote(row[h])).join(',');
    }
    return '\uFEFF' + lines.join('\r\n');
}

/**
 * Exports prepared row records using the active template as either `.xlsx` or `.csv`.
 * `rawDateGetter` (optional) returns the raw date value for a given `(recordIndex, colKey)`.
 */
export async function downloadExportFile({
    scope,
    template,
    rowRecords,
    rawDateGetter = null,
    filenameBase = null
}) {
    const cfg = getExportScopeConfig(scope);
    if (!cfg) throw new Error(`Unknown export scope: ${scope}`);
    const format = String(template?.format || 'xlsx').toLowerCase() === 'csv' ? 'csv' : 'xlsx';
    const { headers, colDefs, rows } = formatRowsForTemplate(scope, template?.columns, rowRecords);
    const base = filenameBase || `${cfg.filePrefix}_${toDateOnly(new Date())}`;

    if (format === 'csv') {
        const csv = buildCsvContent(headers, rows);
        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
        const link = document.createElement('a');
        const url = URL.createObjectURL(blob);
        link.href = url;
        link.download = `${base}.csv`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        return { format: 'csv', count: rows.length, columnCount: colDefs.length };
    }

    const ws = XLSX.utils.json_to_sheet(rows, { header: headers });
    ws['!cols'] = colDefs.map(d => ({ wch: d.wch || 16 }));

    // Write true Excel integer date serials for every selected date column at its dynamic position
    for (let c = 0; c < colDefs.length; c++) {
        const def = colDefs[c];
        if (!def.isDate) continue;
        const letter = excelColLetter(c);
        for (let r = 0; r < rows.length; r++) {
            const rawVal = typeof rawDateGetter === 'function'
                ? rawDateGetter(r, def.key)
                : rowRecords[r]?.[def.key];
            const serial = dateToExcelSerial(rawVal);
            if (serial !== null) {
                ws[`${letter}${r + 2}`] = { t: 'n', v: serial, z: 'yyyy-mm-dd' };
            }
        }
    }

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, cfg.sheetName);
    await writeCompressedExcel(wb, `${base}.xlsx`);
    return { format: 'xlsx', count: rows.length, columnCount: colDefs.length };
}
