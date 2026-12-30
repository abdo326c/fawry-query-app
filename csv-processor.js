import { supabase } from './supabase.js';
import {
    validateID as sharedValidateID,
    isNonInvalidTransaction,
    applyBusinessRules,
    buildMappingLookup,
    diffTransaction,
    updateRuleFields,
    fetchAll,
    fetchByIn,
    isLockedTransaction,
    findClosedPeriodsInRows,
    toPeriodMonth,
    toAsciiDigits,
    escapeHTML
} from './rules.js';

export class FawryProcessor {
    constructor(userEmail = 'System') {
        this.userEmail = userEmail;
        this.mappings = [];
        this.fixes = [];
        this.skippedTransactions = [];
        this.importIssues = [];
        this.tuiList = [
            "Eng EGP New ST 2025", "ITCS25 EGP New St 2025", "BBA25 EGP New St 2025", 
            "BioTech25 EGP New St 2025", "Egyptian IT&CS Fees CONT 2024", 
            "Egyptian BBA Fees CONT 2024", "Egyptian Bio-Tech Fees Cont 2024", 
            "Egyptian ENGR Fees2024", "Egyptian ENGR Fees Cont. 2023", 
            "Egyptian BBA Fees Cont. 2023", "Egyptian ENGR Fees Cont.", 
            "Egyptian IT&CS Fees Cont. 2023", "Egyptian Bio-Tech Fees Cont. 2023", 
            "Egyptian IT&CS Fees Cont.", "Egyptian Bio-Tech Fees Cont.", 
            "Egyptian BBA Fees Cont."
        ];
    }

    async loadConfig() {
        // Load ALL mappings and fixes (paginated – Supabase returns max 1,000 rows per request)
        try {
            this.mappings = await fetchAll('item_mappings', '*', null, 'item_name');
        } catch (err) {
            this.mappings = [];
            this.hasErrors = true;
            this.log(`Error: Failed to load item mappings: ${err.message}`);
        }
        try {
            this.fixes = await fetchAll('manual_fixes', '*', null, 'reference_number');
        } catch (err) {
            this.fixes = [];
            this.hasErrors = true;
            this.log(`Error: Failed to load manual fixes: ${err.message}`);
        }
    }

    log(msg) {
        const consoleEl = document.getElementById('import-log');
        if (consoleEl) {
            const div = document.createElement('div');
            
            let type = 'info';
            let icon = 'info';
            if (msg.toLowerCase().includes('error') || msg.toLowerCase().includes('fail')) {
                type = 'error';
                icon = 'alert-circle';
            } else if (msg.toLowerCase().includes('success') || msg.toLowerCase().includes('completed')) {
                type = 'success';
                icon = 'check-circle';
            }

            div.className = `log-entry log-${type}`;
            div.innerHTML = `
                <div class="log-time">${new Date().toLocaleTimeString()}</div>
                <div class="log-content">
                    <i data-lucide="${icon}" style="width: 16px; height: 16px;"></i>
                    <span>${escapeHTML(msg)}</span>
                </div>
            `;
            
            consoleEl.appendChild(div);
            if (window.lucide) lucide.createIcons({ root: div });
            consoleEl.scrollTop = consoleEl.scrollHeight;
        }
        console.log(msg);
    }

    setStep(step) {
        const s1 = document.getElementById('import-step-1');
        const s2 = document.getElementById('import-step-2');
        const s3 = document.getElementById('import-step-3');
        if (!s1 || !s2 || !s3) return;
        [s1, s2, s3].forEach(s => s.classList.remove('active', 'done'));
        if (step === 1) {
            s1.classList.add('active');
        } else if (step === 2) {
            s1.classList.add('done');
            s2.classList.add('active');
        } else if (step === 3) {
            s1.classList.add('done');
            s2.classList.add('done');
            s3.classList.add('active');
        } else if (step >= 4) {
            s1.classList.add('done');
            s2.classList.add('done');
            s3.classList.add('done');
        }
    }

    getVal(row, keyStr) {
        const exact = row[keyStr];
        if (exact !== undefined && exact !== "") return exact;
        const normalize = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
        const target = normalize(keyStr);
        const foundKey = Object.keys(row).find(k => normalize(k) === target);
        return foundKey ? row[foundKey] : null;
    }

    parseAmount(val) {
        if (val === null || val === undefined || val === '') return 0;
        if (typeof val === 'number') return Number.isFinite(val) ? Math.round(val * 100) / 100 : 0;
        const raw = String(val).trim();
        // Accounting notation: "(1,500.00)" / "EGP (1,500.00)" is a NEGATIVE amount.
        const isParenNegative = /^[^\d(]*\(\s*[^()]*\d[^()]*\)\s*[^\d)]*$/.test(raw);
        // Strip out currencies (like EGP), commas, and spaces, keeping only numbers, decimal, and minus sign
        const cleaned = raw.replace(/[^\d.-]/g, '');
        const parsed = parseFloat(cleaned);
        if (isNaN(parsed)) return 0;
        const signed = isParenNegative ? -Math.abs(parsed) : parsed;
        return Math.round(signed * 100) / 100;
    }

    parsePaymentDate(rawDate) {
        if (rawDate === null || rawDate === undefined || rawDate === '') return null;

        // 1. If it's a JavaScript Date object
        if (rawDate instanceof Date && !isNaN(rawDate)) {
            const y = rawDate.getFullYear();
            const m = String(rawDate.getMonth() + 1).padStart(2, '0');
            const d = String(rawDate.getDate()).padStart(2, '0');
            return `${y}-${m}-${d}`;
        }

        // 2. If it's an Excel numeric serial date (e.g. 45562 or 45870.125 with time)
        // Strip the fractional time component using Math.floor so time never shifts the date.
        if (typeof rawDate === 'number') {
            const intSerial = Math.floor(rawDate);
            if (typeof XLSX !== 'undefined' && XLSX.SSF) {
                const parsed = XLSX.SSF.parse_date_code(intSerial);
                if (parsed && parsed.y && parsed.m && parsed.d) {
                    return `${parsed.y}-${String(parsed.m).padStart(2, '0')}-${String(parsed.d).padStart(2, '0')}`;
                }
            }
            const dateObj = new Date(Math.round((intSerial - 25569) * 86400 * 1000));
            if (!isNaN(dateObj.getTime())) {
                return dateObj.toISOString().split('T')[0];
            }
        }

        // 3. String date parsing
        const str = String(rawDate).trim();
        if (!str) return null;

        // Take date portion before whitespace or ISO delimiter
        const datePart = str.split(' ')[0].split('T')[0];

        // Find separator ('/' or '-' or '.')
        const separator = datePart.includes('/') ? '/' : (datePart.includes('-') ? '-' : (datePart.includes('.') ? '.' : null));
        if (separator) {
            const parts = datePart.split(separator);
            if (parts.length === 3) {
                // Case 1: Year is at the beginning (e.g. YYYY-MM-DD, YYYY-DD-MM, YYYY/MM/DD)
                if (parts[0].length === 4) {
                    const year = parts[0];
                    const p1 = parseInt(parts[1], 10);
                    const p2 = parseInt(parts[2], 10);
                    let month = p1;
                    let day = p2;

                    // If p1 > 12, p1 cannot be a month -> p1 is Day, p2 is Month.
                    if (p1 > 12 && p2 <= 12) {
                        day = p1;
                        month = p2;
                    }

                    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
                        return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
                    }
                } 
                // Case 2: 4-digit year is at the end (e.g. DD/MM/YYYY or MM/DD/YYYY)
                else if (parts[2].length === 4) {
                    const year = parseInt(parts[2], 10);
                    const first = parseInt(parts[0], 10);
                    const second = parseInt(parts[1], 10);
                    let day = first;
                    let month = second;

                    // Standard Fawry format is DD/MM/YYYY.
                    // If first > 12, first CANNOT be a month -> first is Day, second is Month.
                    // If second > 12, second CANNOT be a month -> second is Day, first is Month (Excel MM/DD/YYYY).
                    // If both <= 12, default to Fawry standard DD/MM/YYYY (first is Day, second is Month).
                    if (first > 12 && second <= 12) {
                        day = first;
                        month = second;
                    } else if (second > 12 && first <= 12) {
                        day = second;
                        month = first;
                    } else {
                        day = first;
                        month = second;
                    }

                    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
                        return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
                    }
                }
                // Case 3: 2-digit year is at the end (e.g. DD/MM/YY or MM/DD/YY)
                else if (parts[2].length === 2) {
                    const yy = parseInt(parts[2], 10);
                    const year = yy < 70 ? 2000 + yy : 1900 + yy;
                    const first = parseInt(parts[0], 10);
                    const second = parseInt(parts[1], 10);
                    let day = first;
                    let month = second;

                    if (second > 12 && first <= 12) {
                        day = second;
                        month = first;
                    } else {
                        day = first;
                        month = second;
                    }

                    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
                        return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
                    }
                }
            }
        }

        // 4. Catch string numeric Excel dates before native fallback parses them as year 40000+
        if (/^\d{4,5}(\.\d+)?$/.test(str)) {
            const numericDate = Math.floor(parseFloat(str));
            if (typeof XLSX !== 'undefined' && XLSX.SSF) {
                const parsed = XLSX.SSF.parse_date_code(numericDate);
                if (parsed && parsed.y && parsed.m && parsed.d) {
                    return `${parsed.y}-${String(parsed.m).padStart(2, '0')}-${String(parsed.d).padStart(2, '0')}`;
                }
            }
            const dateObj = new Date(Math.round((numericDate - 25569) * 86400 * 1000));
            if (!isNaN(dateObj.getTime())) {
                return dateObj.toISOString().split('T')[0];
            }
        }

        // Fallback: try native Date parsing
        const parsed = new Date(str);
        if (!isNaN(parsed.getTime())) {
            const y = parsed.getFullYear();
            const m = String(parsed.getMonth() + 1).padStart(2, '0');
            const d = String(parsed.getDate()).padStart(2, '0');
            return `${y}-${m}-${d}`;
        }

        return null;
    }

    async processFiles(files) {
        this.setStep(1);
        this.log(`Starting import for ${files.length} files...`);
        this.hasErrors = false;
        this.skippedTransactions = [];
        this.importIssues = [];
        await this.loadConfig();
        if (this.hasErrors) {
            this.log(`Import stopped: rules could not be loaded, so imported data would be incomplete.`);
            return false;
        }

        // Separate Links files from Order files
        const linkFiles = [];
        const orderFiles = [];

        for (const file of files) {
            const fileName = file.name.toLowerCase();
            
            if (fileName.endsWith('.csv')) {
                let text = await file.text();
                // Strip BOM (Byte Order Mark) if present (Excel often adds this)
                if (text.charCodeAt(0) === 0xFEFF) {
                    text = text.slice(1);
                }
                const normalizedText = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
                
                const firstLine = normalizedText.split('\n')[0].toLowerCase().replace(/[^a-z0-9,]/g, '');
                if (firstLine.includes('invoicenumber') || firstLine.includes('custominputvalue')) {
                    linkFiles.push({ file, type: 'csv', data: normalizedText });
                } else if (firstLine.includes('referencenumber') || firstLine.includes('fawryfees')) {
                    orderFiles.push({ file, type: 'csv', data: normalizedText });
                } else {
                    this.log(`Skipping unknown CSV format: ${file.name}`);
                }
            } 
            // For Excel files
            else if (fileName.endsWith('.xlsx') || fileName.endsWith('.xls')) {
                const buffer = await file.arrayBuffer();
                const workbook = XLSX.read(buffer, { type: 'array' });
                const firstSheetName = workbook.SheetNames[0];
                const worksheet = workbook.Sheets[firstSheetName];
                const json = XLSX.utils.sheet_to_json(worksheet, { defval: "" });
                
                if (json.length > 0) {
                    const firstRow = json[0];
                    // Check keys for identifier
                    const keys = Object.keys(firstRow).map(k => String(k).toLowerCase().replace(/[^a-z0-9]/g, ''));
                    
                    if (keys.some(k => k.includes('invoicenumber') || k.includes('custominputvalue'))) {
                        linkFiles.push({ file, type: 'json', data: json });
                    } else if (keys.some(k => k.includes('referencenumber') || k.includes('fawryfees'))) {
                        orderFiles.push({ file, type: 'json', data: json });
                    } else {
                        this.log(`Skipping unknown Excel format: ${file.name}`);
                    }
                }
            } else {
                this.log(`Skipping unsupported file type: ${file.name}`);
            }
        }

        let hasErrors = false;

        // Process Links first
        for (const item of linkFiles) {
            this.log(`Parsing Links file: ${item.file.name}`);
            const ok = await this.processLinks(item);
            if (ok === false) hasErrors = true;
        }

        // Process Orders
        for (const item of orderFiles) {
            this.log(`Parsing Orders file: ${item.file.name}`);
            const ok = await this.processOrders(item);
            if (ok === false) hasErrors = true;
        }
        
        if (hasErrors || this.hasErrors) {
            this.log(`Import failed or finished with errors. Please check the logs above.`);
            return false;
        } else {
            this.setStep(4);
            this.log(`Import completed successfully!`);
            return true;
        }
    }

    async processLinks(item) {
        return new Promise((resolve) => {
            const processData = async (data) => {
                let uniqueLinks = [];
                try {
                    const cleanText = (v) => (v === null || v === undefined ? '' : String(v).trim());
                    const cleanRef = (v) => (v === null || v === undefined ? '' : toAsciiDigits(String(v)).trim().replace(/\.0+$/, ''));
                    const isPaidStatus = (s) => {
                        const u = cleanText(s).toUpperCase();
                        return u === 'PAID' || u === 'SUCCESS' || u === 'SUCCESSFUL';
                    };

                    const links = data.map(row => {
                        const ref = this.getVal(row, 'PAYMENT REFERENCE NUMBER') || this.getVal(row, 'REFERENCE NUMBER') || this.getVal(row, 'BANK TRANSACTION ID');
                        return {
                            invoice_number: cleanText(this.getVal(row, 'INVOICE NUMBER')),
                            customer_name: cleanText(this.getVal(row, 'CUSTOMER NAME')),
                            customer_mobile: cleanText(this.getVal(row, 'CUSTOMER MOBILE NUMBER')),
                            customer_email: cleanText(this.getVal(row, 'CUSTOMER EMAIL')),
                            payment_status: cleanText(this.getVal(row, 'PAYMENT STATUS')),
                            paid_amount: this.parseAmount(this.getVal(row, 'PAID AMOUNT')),
                            payment_reference_number: cleanRef(ref),
                            customer_national_id: cleanText(this.getVal(row, 'CUSTOMER NATIONAL ID')),
                            custom_input_value: cleanText(this.getVal(row, 'CUSTOM INPUT VALUE') || this.getVal(row, 'CUSTOMINPUTVALUE') || this.getVal(row, 'STUDENT ID'))
                        };
                    }).filter(r => r.payment_reference_number && r.payment_reference_number !== "null");

                    // Deduplicate: prefer PAID rows over UNPAID/FAILED and keep non-empty contact/ID fields
                    const byRef = new Map();
                    for (const l of links) {
                        const prev = byRef.get(l.payment_reference_number);
                        if (!prev) {
                            byRef.set(l.payment_reference_number, l);
                            continue;
                        }
                        const preferNew = isPaidStatus(l.payment_status) || !isPaidStatus(prev.payment_status);
                        const winner = preferNew ? l : prev;
                        const other = preferNew ? prev : l;
                        byRef.set(l.payment_reference_number, {
                            ...winner,
                            invoice_number: winner.invoice_number || other.invoice_number,
                            customer_name: winner.customer_name || other.customer_name,
                            customer_mobile: winner.customer_mobile || other.customer_mobile,
                            customer_email: winner.customer_email || other.customer_email,
                            customer_national_id: winner.customer_national_id || other.customer_national_id,
                            custom_input_value: winner.custom_input_value || other.custom_input_value
                        });
                    }
                    uniqueLinks = Array.from(byRef.values());

                    this.log(`Found ${uniqueLinks.length} unique links. Saving to database...`);

                    // Upsert links in parallel batches
                    const chunkSize = 500;
                    const concurrency = 4;
                    let insertedCount = 0;
                    let lastError = null;
                    const linkChunks = [];
                    for (let i = 0; i < uniqueLinks.length; i += chunkSize) {
                        linkChunks.push(uniqueLinks.slice(i, i + chunkSize));
                    }
                    for (let i = 0; i < linkChunks.length; i += concurrency) {
                        const batch = linkChunks.slice(i, i + concurrency);
                        const results = await Promise.all(
                            batch.map(chunk =>
                                supabase.from('links').upsert(chunk, { onConflict: 'payment_reference_number', ignoreDuplicates: false })
                                    .then(({ error }) => ({ error, len: chunk.length }))
                            )
                        );
                        for (const { error, len } of results) {
                            if (error) {
                                lastError = error.message;
                                this.log(`Error saving links: ${error.message}`);
                            } else {
                                insertedCount += len;
                            }
                        }
                    }

                    const { error: batchError } = await supabase.from('import_batches').insert({
                        user_email: this.userEmail,
                        file_name: item.file.name,
                        status: insertedCount === uniqueLinks.length ? 'success' : (insertedCount > 0 ? 'partial' : 'failed'),
                        records_processed: uniqueLinks.length,
                        records_inserted: insertedCount,
                        details: { type: 'links', error_message: lastError }
                    });
                    if (batchError) {
                        this.log(`History Warning: Could not record links import history. ${batchError.message}`);
                    }

                    // Re-enrich existing transactions with the new links (same rules as Re-apply Rules:
                    // start from the original imported values, write only the rule columns)
                    this.log(`Re-enriching existing transactions with new links...`);
                    const linkLookup = new Map(uniqueLinks.map(l => [String(l.payment_reference_number), l]));
                    const fixesMap = new Map(this.fixes.map(f => [String(f.reference_number), f]));
                    const lookupMapping = buildMappingLookup(this.mappings);

                    let enrichError = null;
                    try {
                        const existingTx = await fetchByIn(
                            'transactions',
                            'id, reference_number, student_id, original_student_id, customer_mobile, customer_email, customer_national_id, item_name, payment_date, check_column, mapping, second_mapping, id_status, is_settled, erp_batch_number',
                            'reference_number',
                            Array.from(linkLookup.keys())
                        );
                        let closedSet = new Set();
                        try {
                            const { data: closedData, error: closedErr } = await supabase
                                .from('closed_periods')
                                .select('period_month')
                                .eq('is_closed', true)
                                .limit(500);
                            if (!closedErr && Array.isArray(closedData)) {
                                closedSet = new Set(closedData.map(r => r.period_month).filter(Boolean));
                            }
                        } catch (_closedErr) {
                            // DB triggers still enforce closed periods if query fails
                        }
                        const updates = [];
                        const openRefsForContactSync = new Set();
                        const contactFallbackUpdates = [];
                        let lockedSkipped = 0;
                        let periodLockedSkipped = 0;
                        let stillInvalidWithContactCount = 0;
                        for (const tx of existingTx) {
                            const ref = String(tx.reference_number);
                            const link = linkLookup.get(ref);
                            const ym = toPeriodMonth(tx.payment_date);
                            const isClosed = Boolean(ym && closedSet.has(ym));

                            const missingEmail = !cleanText(tx.customer_email) && Boolean(cleanText(link?.customer_email));
                            const missingNid = !cleanText(tx.customer_national_id) && Boolean(cleanText(link?.customer_national_id));
                            const missingMobile = !cleanText(tx.customer_mobile) && Boolean(cleanText(link?.customer_mobile));
                            if (!isClosed && (missingEmail || missingNid || missingMobile)) {
                                openRefsForContactSync.add(ref);
                                const patch = {};
                                if (missingEmail) patch.customer_email = cleanText(link.customer_email);
                                if (missingNid) patch.customer_national_id = cleanText(link.customer_national_id);
                                if (missingMobile) patch.customer_mobile = cleanText(link.customer_mobile);
                                contactFallbackUpdates.push({ id: tx.id, patch });
                            }

                            const diff = diffTransaction(tx, { link, fix: fixesMap.get(ref), lookupMapping });
                            const resultingStatus = diff.changed ? diff.fields.id_status : tx.id_status;
                            const hasContactInfo = Boolean(
                                cleanText(tx.customer_email) || cleanText(link?.customer_email) ||
                                cleanText(tx.customer_national_id) || cleanText(link?.customer_national_id)
                            );
                            if (hasContactInfo && !isNonInvalidTransaction({ id_status: resultingStatus, mapping: diff.changed ? diff.fields.mapping : tx.mapping, second_mapping: diff.changed ? diff.fields.second_mapping : tx.second_mapping })) {
                                stillInvalidWithContactCount++;
                            }

                            if (!diff.changed) continue;
                            if (isClosed) {
                                periodLockedSkipped++;
                                continue;
                            }
                            if (diff.locked) { lockedSkipped++; continue; }
                            updates.push({ id: tx.id, fields: diff.fields, diff });
                        }
                        const updated = updates.length > 0 ? await updateRuleFields(updates) : 0;
                        this.log(`Updated ${updated} existing transactions.`);

                        if (openRefsForContactSync.size > 0) {
                            const refsToSync = Array.from(openRefsForContactSync);
                            let syncedContacts = 0;
                            let rpcSucceeded = false;
                            if (typeof supabase.rpc === 'function') {
                                try {
                                    const { data: rpcCount, error: rpcErr } = await supabase.rpc('sync_transaction_contacts_from_links', { p_references: refsToSync });
                                    if (!rpcErr) {
                                        syncedContacts = typeof rpcCount === 'number' ? rpcCount : 0;
                                        rpcSucceeded = true;
                                    }
                                } catch (_rpcErr) {
                                    // Fall back to direct updates below
                                }
                            }
                            if (!rpcSucceeded) {
                                for (let i = 0; i < contactFallbackUpdates.length; i += 4) {
                                    const slice = contactFallbackUpdates.slice(i, i + 4);
                                    const res = await Promise.all(slice.map(u => supabase.from('transactions').update(u.patch).eq('id', u.id)));
                                    for (const r of res) {
                                        if (!r?.error) syncedContacts++;
                                    }
                                }
                            }
                            if (syncedContacts > 0) {
                                this.log(`Saved Email / National ID from links onto ${syncedContacts} existing transaction(s).`);
                            }
                        }

                        if (stillInvalidWithContactCount > 0) {
                            this.log(`${stillInvalidWithContactCount} linked transaction(s) still have an invalid/non-ID value — Email / National ID saved so Auto-Matcher can match them to the Student Directory.`);
                        }
                        if (lockedSkipped > 0) {
                            this.log(`${lockedSkipped} settled/ERP-recorded transactions were left unchanged. Use "Re-apply Rules" to review them.`);
                        }
                        if (periodLockedSkipped > 0) {
                            this.log(`${periodLockedSkipped} transaction(s) in closed accounting period(s) were left unchanged.`);
                        }
                    } catch (err) {
                        enrichError = err.message;
                        this.log(`Error updating transactions with links: ${err.message}`);
                    }

                    resolve(!lastError && !enrichError);
                } catch (err) {
                    await supabase.from('import_batches').insert({
                        user_email: this.userEmail,
                        file_name: item.file.name,
                        status: 'failed',
                        records_processed: data.length,
                        records_inserted: 0,
                        details: { type: 'links', error_message: err.message }
                    });
                    this.log(`Error processing link data: ${err.message}`);
                    resolve(false);
                }
            };

            if (item.type === 'csv') {
                Papa.parse(item.data, {
                    header: true,
                    skipEmptyLines: true,
                    error: (err) => { this.log(`CSV parse error: ${err.message}`); resolve(false); },
                    complete: (results) => processData(results.data)
                });
            } else {
                processData(item.data);
            }
        });
    }

    async processOrders(item) {
        return new Promise((resolve) => {
            const processData = async (rows) => {
                this.log(`Parsed ${rows.length} rows. Transforming...`);

                const transformedRows = [];
                
                for (const row of rows) {
                    const rawRef = this.getVal(row, 'Reference Number');
                    if (rawRef === null || rawRef === undefined) continue;
                    const refNumber = String(rawRef).trim();
                    if (!refNumber) continue;

                    let itemName = String(this.getVal(row, 'Item Name') || '').trim();
                    
                    // TUI / SU Check (exact match – kept as before, because the result is part of
                    // check_column, the key used to recognise rows that were already imported)
                    if (this.tuiList.includes(itemName)) {
                        itemName = "TUI";
                    } else if (itemName === "Student Union & Activities") {
                        itemName = "SU";
                    }

                    // Extract numbers from Customer Name
                    const custName = this.getVal(row, 'Customer Name');
                    const custNameStr = custName ? String(custName).trim() : '';
                    const compactCust = custNameStr.replace(/[\s\u00A0]+/g, '');
                    let studentId;
                    if (/^DIP\d{14}$/i.test(compactCust)) {
                        // Diploma IDs keep their DIP prefix (even if spaced in the input)
                        studentId = compactCust.toUpperCase();
                    } else {
                        const digitsOnly = custNameStr.replace(/\D/g, '');
                        // Only extract embedded digits if there are at least 4 digits (or no letters exist);
                        // otherwise keep the customer name intact for Auto-Matcher Name Matching.
                        if (digitsOnly.length >= 4 || !/[a-zA-Z\u0600-\u06FF]/.test(custNameStr)) {
                            studentId = digitsOnly || custNameStr;
                        } else {
                            studentId = custNameStr;
                        }
                    }

                    let totalAmount = this.parseAmount(this.getVal(row, 'Total Amount Plus Fees'));
                    let netAmount = this.parseAmount(this.getVal(row, 'Net Amount'));
                    let fawryFees = this.parseAmount(this.getVal(row, 'Fawry Fees'));
                    let itemPrice = this.parseAmount(this.getVal(row, 'Item Price'));
                    // Exact match kept as before: the bank decides item_price, which is part of the duplicate-check key
                    let merchant = this.getVal(row, 'Merchant Name') || "";
                    let bank = merchant === "Nile University Edu" ? "NUADIB64" : "NUADCB136";
                    
                    // For Nile University (NUADCB136), use Net Amount instead of Item Price as the transaction amount
                    if (bank === "NUADCB136" && !isNaN(netAmount) && netAmount !== 0) {
                        itemPrice = netAmount;
                    }
                    
                    // Payment Date
                    let rawDate = this.getVal(row, 'Payment Date') || "";
                    let paymentDate = this.parsePaymentDate(rawDate);

                    let mobileNum = this.getVal(row, 'Customer Mobile Number');
                    let pStatus = this.getVal(row, 'Payment Status') || 'PAID';
                    
                    const pStatusUpper = String(pStatus).trim().toUpperCase();
                    if (pStatusUpper !== 'PAID' && pStatusUpper !== 'SUCCESS' && pStatusUpper !== 'SUCCESSFUL') {
                        this.skippedTransactions.push({
                            reference_number: refNumber,
                            status: pStatus,
                            file_name: item.file.name
                        });
                        this.importIssues.push({
                            category: 'Skipped (Non-Payable)',
                            file_name: item.file.name,
                            reference_number: refNumber,
                            payment_date: paymentDate || '',
                            student_id: studentId || '',
                            item_name: itemName || '',
                            item_price: itemPrice ?? '',
                            bank: bank || '',
                            status: pStatus || '',
                            reason: `Non-payable status: ${pStatus || 'Unknown'}`
                        });
                        continue;
                    }

                    if (!paymentDate) {
                        // Still imported (as before), but never silently: a row without a usable
                        // Payment Date drops out of every date-filtered report and period lock.
                        this.importIssues.push({
                            category: 'Missing / Invalid Payment Date',
                            file_name: item.file.name,
                            reference_number: refNumber,
                            payment_date: '',
                            student_id: studentId || '',
                            item_name: itemName || '',
                            item_price: itemPrice ?? '',
                            bank: bank || '',
                            status: pStatus || '',
                            reason: rawDate === '' || rawDate === null || rawDate === undefined
                                ? 'Payment Date is empty'
                                : `Payment Date could not be read: ${String(rawDate).slice(0, 40)}`
                        });
                        this.log(`Warning: ${refNumber} has no valid Payment Date (${rawDate === '' ? 'empty' : String(rawDate).slice(0, 40)}).`);
                    }

                    transformedRows.push({
                        reference_number: refNumber,
                        payment_date: paymentDate || null,
                        student_id: studentId,
                        // Kept untouched so links/fixes can be undone later (see Re-apply Rules)
                        original_student_id: studentId || null,
                        customer_mobile: mobileNum,
                        total_amount: totalAmount,
                        net_amount: netAmount,
                        fawry_fees: fawryFees,
                        payment_status: pStatus,
                        item_name: itemName,
                        item_price: itemPrice,
                        merchant_name: merchant,
                        bank: bank,
                        check_column: `${refNumber}-${itemName}`,
                        file_name: item.file.name
                    });
                }

                // The Fawry dashboard export can carry two item lines for one reference: a
                // 0.00 placeholder line and the line with the amount actually paid. A 0.00 line
                // is never a payment, so it is not imported; it is listed in the import issues
                // (with whether the paid line for the same reference was found in this file).
                const paidRefs = new Set(
                    transformedRows.filter(t => Number(t.item_price) !== 0).map(t => t.reference_number)
                );
                const payableRows = [];
                let zeroSkipped = 0;
                for (const t of transformedRows) {
                    if (Number(t.item_price) !== 0) {
                        payableRows.push(t);
                        continue;
                    }
                    zeroSkipped++;
                    this.importIssues.push({
                        category: 'Skipped (Zero Item Price)',
                        file_name: item.file.name,
                        reference_number: t.reference_number,
                        payment_date: t.payment_date || '',
                        student_id: t.student_id || '',
                        item_name: t.item_name || '',
                        item_price: 0,
                        bank: t.bank || '',
                        status: t.payment_status || '',
                        reason: paidRefs.has(t.reference_number)
                            ? 'Zero-price duplicate line (the paid line for this reference was imported)'
                            : 'Zero item price and no paid line for this reference in the file'
                    });
                }
                if (zeroSkipped > 0) {
                    this.log(`Skipped ${zeroSkipped} line(s) with a 0.00 item price.`);
                }

                // Deduplicate within the file based on Reference Number, Item Price, and Check Column
                const uniqueTrans = [];
                const seenTrans = new Set();
                for (const t of payableRows) {
                    const key = this.txKey(t);
                    if (!seenTrans.has(key)) {
                        seenTrans.add(key);
                        uniqueTrans.push(t);
                    }
                }

                // Now we need to enrich with Links, Fixes, and Mappings
                this.log(`Enriching ${uniqueTrans.length} transactions...`);
                const ok = await this.enrichTransactions(uniqueTrans, item.file.name);
                resolve(ok);
            };

            if (item.type === 'csv') {
                Papa.parse(item.data, {
                    header: true,
                    skipEmptyLines: true,
                    error: (err) => { this.log(`CSV parse error: ${err.message}`); resolve(false); },
                    complete: (results) => processData(results.data).catch(err => {
                        this.log(`Error processing transaction data: ${err.message}`);
                        resolve(false);
                    })
                });
            } else {
                processData(item.data).catch(err => {
                    this.log(`Error processing data: ${err.message}`);
                    resolve(false);
                });
            }
        });
    }

    async enrichTransactions(transactions, fileName = 'Unknown') {
        if (transactions.length === 0) {
            this.log(`No payable transactions found in ${fileName}. Nothing to import.`);
            return true;
        }

        const refs = transactions.map(t => t.reference_number);

        // 1. Fetch matching links (all pages)
        let dbLinks = [];
        try {
            dbLinks = await fetchByIn('links', 'payment_reference_number, custom_input_value, customer_email, customer_national_id, customer_mobile', 'payment_reference_number', refs, 'payment_reference_number');
        } catch (err) {
            this.log(`Error: Failed to fetch payment links: ${err.message}`);
            return false;
        }
        const linkMap = new Map(dbLinks.map(l => [String(l.payment_reference_number), l]));
        const fixesMap = new Map(this.fixes.map(f => [String(f.reference_number), f]));
        const lookupMapping = buildMappingLookup(this.mappings);

        // 2. Apply links, manual fixes and mappings (shared rules – same as "Re-apply Rules")
        this.setStep(2);
        for (const t of transactions) {
            const ref = String(t.reference_number);
            const link = linkMap.get(ref);
            if (link) {
                const linkEmail = String(link.customer_email ?? '').trim();
                const linkNid = String(link.customer_national_id ?? '').trim();
                const linkMobile = String(link.customer_mobile ?? '').trim();
                if (linkEmail) t.customer_email = linkEmail;
                if (linkNid) t.customer_national_id = linkNid;
                if (!String(t.customer_mobile ?? '').trim() && linkMobile) t.customer_mobile = linkMobile;
            }
            const r = applyBusinessRules(
                { studentId: t.student_id, itemName: t.item_name },
                { link, fix: fixesMap.get(ref), lookupMapping }
            );
            t.student_id = r.studentId;
            t.item_name = r.itemName;
            t.mapping = r.mapping;
            t.second_mapping = r.secondMapping;
            t.id_status = r.idStatus;
            if (!isNonInvalidTransaction(t)) {
                this.importIssues.push({
                    category: 'Invalid / Missing Student ID',
                    file_name: fileName,
                    reference_number: t.reference_number || '',
                    payment_date: t.payment_date || '',
                    student_id: t.student_id || '',
                    item_name: t.item_name || '',
                    item_price: t.item_price ?? '',
                    bank: t.bank || '',
                    status: t.id_status || 'Missing ID',
                    reason: t.id_status || 'Missing ID'
                });
            }
        }

        // 3. Find which rows already exist, so a re-import does NOT take ownership of them.
        //    (Otherwise "Revert" on the newer file would delete rows that came from an older import.)
        let existingKeys = new Set();
        // Settled / ERP-recorded rows must never be silently overwritten (same rule as Re-apply)
        let lockedKeys = new Set();
        try {
            const existing = await fetchByIn('transactions', 'id, reference_number, item_price, check_column, is_settled, erp_batch_number', 'reference_number', refs);
            existing.forEach(e => {
                existingKeys.add(this.txKey(e));
                if (isLockedTransaction(e)) lockedKeys.add(this.txKey(e));
            });
        } catch (err) {
            this.log(`Error: Could not check existing transactions: ${err.message}`);
            return false;
        }

        // 3b. Pre-flight Accounting Period Lock check (fail before inserting batch or rows)
        const candidateRows = transactions.filter(t => !lockedKeys.has(this.txKey(t)));
        try {
            const { data: closedData, error: closedErr } = await supabase
                .from('closed_periods')
                .select('period_month')
                .eq('is_closed', true)
                .limit(500);
            if (!closedErr && Array.isArray(closedData) && closedData.length > 0) {
                const closedSet = new Set(closedData.map(r => r.period_month).filter(Boolean));
                const { blockedRows, closedMonths } = findClosedPeriodsInRows(candidateRows, closedSet, 'payment_date');
                if (blockedRows.length > 0) {
                    this.hasErrors = true;
                    blockedRows.forEach(row => {
                        const ym = toPeriodMonth(row.payment_date);
                        this.importIssues.push({
                            category: 'Blocked (Closed Period)',
                            file_name: fileName,
                            reference_number: row.reference_number || '',
                            payment_date: row.payment_date || '',
                            student_id: row.student_id || '',
                            item_name: row.item_name || '',
                            item_price: row.item_price ?? '',
                            bank: row.bank || '',
                            status: `Closed ${ym}`,
                            reason: `Accounting period ${ym} is closed`
                        });
                    });
                    this.log(`Import blocked: ${blockedRows.length} transaction(s) fall inside closed accounting period(s): ${closedMonths.join(', ')}. Ask an Admin to unlock the period first.`);
                    return false;
                }
            }
        } catch (_periodErr) {
            // If closed_periods table is not yet migrated, DB triggers will enforce if present
        }

        // 4. Register the import batch and save to database
        this.setStep(3);
        this.log(`Registering import batch...`);
        const { data: batchData, error: batchInitError } = await supabase.from('import_batches').insert({
            user_email: this.userEmail,
            file_name: fileName,
            status: 'processing',
            records_processed: transactions.length,
            records_inserted: 0,
            details: { type: 'transactions' }
        }).select('id').single();

        if (batchInitError) {
            this.log(`Database error: Could not register import batch. ${batchInitError.message}`);
            return false;
        }
        const batchId = batchData.id;

        const newRows = [];
        const existingRows = [];
        let lockedSkipped = 0;
        for (const t of transactions) {
            const key = this.txKey(t);
            if (lockedKeys.has(key)) {
                // Settled / posted to ERP – leave the stored row exactly as it is
                lockedSkipped++;
            } else if (existingKeys.has(key)) {
                // Keep the original batch_id / file_name of rows that were imported before
                const { batch_id, file_name, ...rest } = t;
                existingRows.push(rest);
            } else {
                newRows.push({ ...t, batch_id: batchId });
            }
        }
        this.log(`${newRows.length} new and ${existingRows.length} already-existing transactions. Saving...`);
        if (lockedSkipped > 0) {
            this.log(`${lockedSkipped} already-existing transaction(s) are settled or recorded in ERP and were left unchanged.`);
        }

        // 5. Upsert in chunks (3 concurrent requests max)
        const chunkSize = 1000;
        let saved = 0;
        let hasError = false;
        let lastError = null;
        const total = newRows.length + existingRows.length;
        const progressFill = document.getElementById('progress-fill');
        const progressText = document.getElementById('progress-text');

        const thunks = [];
        for (const rows of [newRows, existingRows]) {
            for (let i = 0; i < rows.length; i += chunkSize) {
                const chunk = rows.slice(i, i + chunkSize);
                thunks.push(async () => {
                    const { error } = await supabase.from('transactions').upsert(chunk, {
                        onConflict: 'reference_number,item_price,check_column',
                        ignoreDuplicates: false
                    });
                    if (error) {
                        hasError = true;
                        this.hasErrors = true;
                        lastError = error.message;
                        chunk.forEach(row => {
                            this.importIssues.push({
                                category: 'Database Error',
                                file_name: fileName,
                                reference_number: row.reference_number || '',
                                payment_date: row.payment_date || '',
                                student_id: row.student_id || '',
                                item_name: row.item_name || '',
                                item_price: row.item_price ?? '',
                                bank: row.bank || '',
                                status: row.id_status || '',
                                reason: error.message
                            });
                        });
                        this.log(`Database error: ${error.message}`);
                    } else {
                        saved += chunk.length;
                        if (progressFill) progressFill.style.width = `${(saved / total) * 100}%`;
                        if (progressText) progressText.innerText = `${saved} / ${total} rows processed`;
                    }
                });
            }
        }
        for (let i = 0; i < thunks.length; i += 3) {
            await Promise.all(thunks.slice(i, i + 3).map(fn => fn()));
        }

        // 6. Update batch status
        const { error: batchUpdateError } = await supabase.from('import_batches').update({
            status: saved === total ? 'success' : (saved > 0 ? 'partial' : 'failed'),
            records_inserted: saved,
            details: { type: 'transactions', error_message: lastError, new_rows: newRows.length, updated_rows: existingRows.length, locked_skipped: lockedSkipped }
        }).eq('id', batchId);

        if (batchUpdateError) {
            this.log(`History Warning: Could not update import history. ${batchUpdateError.message}`);
        }

        return !hasError;
    }

    txKey(t) {
        return `${String(t.reference_number)}|${Number(t.item_price || 0).toFixed(2)}|${String(t.check_column)}`;
    }

    validateID(id) {
        return sharedValidateID(id);
    }
}
