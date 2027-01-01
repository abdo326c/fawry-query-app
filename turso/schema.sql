-- ============================================================================
-- TURSO / LIBSQL (SQLite) SCHEMA FOR FAWRY PAYMENTS DATABASE
-- Converted from PostgreSQL consolidated schema (v2.11.6)
-- ============================================================================

-- 0. Application Users (replaces Supabase auth.users)
CREATE TABLE IF NOT EXISTS app_users (
  id              TEXT PRIMARY KEY,
  email           TEXT UNIQUE NOT NULL,
  password_hash   TEXT NOT NULL,
  last_sign_in_at TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  -- Session version: every JWT carries it as `tv`; bumping it (logout, password change,
  -- deactivation) revokes all outstanding tokens. Existing databases get it from
  -- scripts/turso_setup.mjs (ALTER TABLE, CREATE TABLE IF NOT EXISTS does not add columns).
  token_version   INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_app_users_email_lower ON app_users (LOWER(TRIM(email)));

-- Failed sign-in counters (key = 'email:<addr>' or 'ip:<addr>'), used by api/auth.js throttling.
CREATE TABLE IF NOT EXISTS login_attempts (
  key          TEXT PRIMARY KEY,
  count        INTEGER NOT NULL DEFAULT 0,
  window_start TEXT NOT NULL,
  locked_until TEXT
);

-- Short-lived one-time SSO handoff tickets shared with Finance A/R
CREATE TABLE IF NOT EXISTS sso_tickets (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  email      TEXT NOT NULL,
  tv         INTEGER NOT NULL DEFAULT 0,
  target     TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sso_tickets_expires ON sso_tickets(expires_at);

-- Short-lived one-time password reset tokens shared with Finance A/R
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  email      TEXT NOT NULL,
  tv         INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_pwd_reset_expires ON password_reset_tokens(expires_at);

-- 1. Role-Based Access Control (4-tier RBAC per app: none | viewer < operator < accountant < admin)
CREATE TABLE IF NOT EXISTS user_roles (
  email         TEXT PRIMARY KEY,
  role          TEXT NOT NULL DEFAULT 'viewer' CHECK (role IN ('viewer', 'operator', 'accountant', 'admin')),
  ar_role       TEXT,
  pg_role       TEXT,
  ug_role       TEXT,
  payments_role TEXT,
  is_active     INTEGER NOT NULL DEFAULT 1,
  updated_by    TEXT,
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_user_roles_email_lower ON user_roles (LOWER(TRIM(email)));

INSERT INTO user_roles (email, role, ar_role, pg_role, ug_role, payments_role, is_active, updated_by)
VALUES ('ammahmoud@nu.edu.eg', 'admin', 'admin', 'admin', 'admin', 'admin', 1, 'system')
ON CONFLICT (email) DO UPDATE SET
  role = 'admin',
  ar_role = 'admin',
  pg_role = 'admin',
  ug_role = 'admin',
  payments_role = 'admin',
  is_active = 1,
  updated_at = datetime('now');

-- 2. Import Batches Table
CREATE TABLE IF NOT EXISTS import_batches (
  id                TEXT PRIMARY KEY,
  user_email        TEXT,
  file_name         TEXT,
  status            TEXT,
  records_processed INTEGER DEFAULT 0,
  records_inserted  INTEGER DEFAULT 0,
  details           TEXT,
  created_at        TEXT DEFAULT (datetime('now'))
);

-- 3. Main Transactions Table
CREATE TABLE IF NOT EXISTS transactions (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  reference_number    TEXT NOT NULL,
  payment_date        TEXT,
  student_id          TEXT,
  original_student_id TEXT,
  raw_student_id      TEXT,
  customer_mobile     TEXT,
  customer_email      TEXT,
  customer_national_id TEXT,
  total_amount        REAL,
  net_amount          REAL,
  fawry_fees          REAL,
  payment_status      TEXT DEFAULT 'PAID',
  item_name           TEXT,
  item_price          REAL,
  mapping             TEXT,
  second_mapping      TEXT,
  merchant_name       TEXT,
  bank                TEXT,
  check_column        TEXT,
  file_name           TEXT,
  id_status           TEXT,
  batch_id            TEXT REFERENCES import_batches(id) ON DELETE SET NULL,
  erp_batch_number    TEXT,
  erp_voucher         TEXT,
  is_settled          INTEGER DEFAULT 0,
  settlement_batch    TEXT,
  student_level       TEXT,
  import_date         TEXT DEFAULT (datetime('now')),
  UNIQUE(reference_number, item_price, check_column)
);

CREATE INDEX IF NOT EXISTS idx_transactions_date_id ON transactions(payment_date ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_transactions_reference ON transactions(reference_number);
CREATE INDEX IF NOT EXISTS idx_transactions_ref_trim ON transactions(TRIM(reference_number));
CREATE INDEX IF NOT EXISTS idx_transactions_student_id ON transactions(student_id);
CREATE INDEX IF NOT EXISTS idx_transactions_item_name ON transactions(item_name);
CREATE INDEX IF NOT EXISTS idx_transactions_mapping ON transactions(mapping);
CREATE INDEX IF NOT EXISTS idx_transactions_second_mapping ON transactions(second_mapping);
CREATE INDEX IF NOT EXISTS idx_transactions_erp_batch ON transactions(erp_batch_number);
CREATE INDEX IF NOT EXISTS idx_transactions_settlement_batch ON transactions(settlement_batch);
CREATE INDEX IF NOT EXISTS idx_transactions_is_settled ON transactions(is_settled);
CREATE INDEX IF NOT EXISTS idx_transactions_date_bank ON transactions(payment_date, bank);
CREATE INDEX IF NOT EXISTS idx_transactions_id_status ON transactions(id_status);
CREATE INDEX IF NOT EXISTS idx_transactions_batch_id ON transactions(batch_id);
CREATE INDEX IF NOT EXISTS idx_transactions_nonvalid_id_status ON transactions(id_status, mapping, second_mapping) WHERE COALESCE(id_status, '') NOT IN ('Valid', 'Exempt');
CREATE INDEX IF NOT EXISTS idx_transactions_dashboard_cover ON transactions(payment_date, bank, item_price, mapping, second_mapping, id_status, is_settled, erp_batch_number);
CREATE INDEX IF NOT EXISTS idx_transactions_tuition_dups ON transactions(student_id, item_name, item_price, payment_date) WHERE id_status = 'Valid' AND LOWER(TRIM(COALESCE(mapping, ''))) = 'tuition';

-- 4. Transactions Archive Table
CREATE TABLE IF NOT EXISTS transactions_archive (
  id                  INTEGER PRIMARY KEY,
  reference_number    TEXT NOT NULL,
  payment_date        TEXT,
  student_id          TEXT,
  original_student_id TEXT,
  raw_student_id      TEXT,
  customer_mobile     TEXT,
  customer_email      TEXT,
  customer_national_id TEXT,
  total_amount        REAL,
  net_amount          REAL,
  fawry_fees          REAL,
  payment_status      TEXT DEFAULT 'PAID',
  item_name           TEXT,
  item_price          REAL,
  mapping             TEXT,
  second_mapping      TEXT,
  merchant_name       TEXT,
  bank                TEXT,
  check_column        TEXT,
  file_name           TEXT,
  id_status           TEXT,
  batch_id            TEXT,
  erp_batch_number    TEXT,
  erp_voucher         TEXT,
  is_settled          INTEGER DEFAULT 0,
  settlement_batch    TEXT,
  student_level       TEXT,
  import_date         TEXT,
  archived_at         TEXT NOT NULL DEFAULT (datetime('now')),
  archived_by         TEXT,
  UNIQUE(reference_number, item_price, check_column)
);

CREATE INDEX IF NOT EXISTS idx_tx_archive_payment_date ON transactions_archive(payment_date);
CREATE INDEX IF NOT EXISTS idx_tx_archive_student_id ON transactions_archive(student_id);
CREATE INDEX IF NOT EXISTS idx_tx_archive_reference ON transactions_archive(reference_number);

-- 5. Links Table
CREATE TABLE IF NOT EXISTS links (
  id                       INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_number           TEXT,
  customer_name            TEXT,
  customer_mobile          TEXT,
  customer_email           TEXT,
  payment_status           TEXT,
  paid_amount              REAL,
  payment_reference_number TEXT UNIQUE,
  customer_national_id     TEXT,
  custom_input_value       TEXT
);

CREATE INDEX IF NOT EXISTS idx_links_reference ON links(payment_reference_number);

-- 6. Item Mappings Table
CREATE TABLE IF NOT EXISTS item_mappings (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  item_name          TEXT UNIQUE NOT NULL,
  adjusted_item_name TEXT,
  mapping            TEXT,
  second_mapping     TEXT,
  created_at         TEXT DEFAULT (datetime('now'))
);

-- 7. Manual Fixes Table
CREATE TABLE IF NOT EXISTS manual_fixes (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  reference_number TEXT UNIQUE NOT NULL,
  correct_id       TEXT,
  item_name        TEXT,
  mapping          TEXT,
  second_mapping   TEXT,
  created_at       TEXT DEFAULT (datetime('now'))
);

-- 8. Student Master Table
CREATE TABLE IF NOT EXISTS student_master (
  student_id      TEXT PRIMARY KEY,
  full_name       TEXT,
  arabic_name     TEXT,
  national_id     TEXT,
  email           TEXT,
  personal_email  TEXT,
  mobile          TEXT,
  guardian_name   TEXT,
  guardian_mobile TEXT,
  college         TEXT,
  program         TEXT,
  level           TEXT,
  source          TEXT,
  updated_at      TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_student_master_national ON student_master(national_id);
CREATE INDEX IF NOT EXISTS idx_student_master_college ON student_master(college);
CREATE INDEX IF NOT EXISTS idx_student_master_email ON student_master(email);
CREATE INDEX IF NOT EXISTS idx_student_master_mobile ON student_master(mobile);
CREATE INDEX IF NOT EXISTS idx_student_master_updated_at ON student_master(updated_at DESC);

-- 9. Payment Links Catalog Table
CREATE TABLE IF NOT EXISTS payment_links (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  amount         REAL,
  invoice_number TEXT,
  creation_date  TEXT,
  expiry_date    TEXT,
  invoice_link   TEXT NOT NULL,
  created_at     TEXT DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_links_invoice ON payment_links(invoice_number);

-- 10. Audit Logs Table
CREATE TABLE IF NOT EXISTS audit_logs (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  user_email          TEXT,
  action              TEXT,
  affected_references TEXT,
  details             TEXT,
  created_at          TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at DESC);

-- 11. Foreign / Bank Statement Student Deposits Table
CREATE TABLE IF NOT EXISTS foreign_transactions (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  reference_number     TEXT UNIQUE NOT NULL,
  transaction_ref      TEXT,
  transaction_code     TEXT DEFAULT 'CHF',
  event                TEXT DEFAULT 'INIT',
  value_date           TEXT,
  transaction_date     TEXT,
  transaction_datetime TEXT,
  amount               REAL NOT NULL DEFAULT 0,
  currency             TEXT NOT NULL DEFAULT 'USD',
  account_number       TEXT,
  student_id           TEXT,
  student_level        TEXT,
  extracted_name       TEXT,
  matched_student_name TEXT,
  handler_name         TEXT,
  deposit_method       TEXT DEFAULT 'Cash Deposit',
  description          TEXT,
  id_status            TEXT,
  match_source         TEXT DEFAULT 'unmatched',
  erp_batch_number     TEXT,
  erp_voucher          TEXT,
  created_at           TEXT DEFAULT (datetime('now')),
  updated_at           TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_foreign_tx_value_date ON foreign_transactions(value_date DESC);
CREATE INDEX IF NOT EXISTS idx_foreign_tx_tx_date ON foreign_transactions(transaction_date DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_foreign_tx_tx_ref ON foreign_transactions(transaction_ref);
CREATE INDEX IF NOT EXISTS idx_foreign_tx_ref_trim ON foreign_transactions(TRIM(reference_number));
CREATE INDEX IF NOT EXISTS idx_foreign_tx_student_id ON foreign_transactions(student_id);
CREATE INDEX IF NOT EXISTS idx_foreign_tx_id_status ON foreign_transactions(id_status);
CREATE INDEX IF NOT EXISTS idx_foreign_tx_erp_batch ON foreign_transactions(erp_batch_number);

-- 12. Daily USD/EGP Exchange Rates Table
CREATE TABLE IF NOT EXISTS exchange_rates (
  rate_date     TEXT NOT NULL,
  currency_pair TEXT NOT NULL DEFAULT 'USD_EGP',
  rate          REAL NOT NULL,
  source        TEXT NOT NULL DEFAULT 'auto',
  updated_by    TEXT,
  updated_at    TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (rate_date, currency_pair)
);

-- 13. Persistent Settlement Reconciliation History Table
CREATE TABLE IF NOT EXISTS settlement_batches (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  user_email        TEXT,
  batch_label       TEXT NOT NULL,
  files_count       INTEGER NOT NULL DEFAULT 1,
  total_stl_amount  REAL NOT NULL DEFAULT 0,
  total_sys_amount  REAL NOT NULL DEFAULT 0,
  net_variance      REAL NOT NULL DEFAULT 0,
  matched_count     INTEGER NOT NULL DEFAULT 0,
  mismatch_count    INTEGER NOT NULL DEFAULT 0,
  missing_sys_count INTEGER NOT NULL DEFAULT 0,
  missing_stl_count INTEGER NOT NULL DEFAULT 0,
  summary_data      TEXT NOT NULL DEFAULT '{}'
);

-- 14. Accounting Period Lock (Month-End Close)
CREATE TABLE IF NOT EXISTS closed_periods (
  period_month TEXT PRIMARY KEY,
  is_closed    INTEGER NOT NULL DEFAULT 1,
  closed_by    TEXT,
  closed_at    TEXT,
  reopened_by  TEXT,
  reopened_at  TEXT,
  notes        TEXT,
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_closed_periods_is_closed ON closed_periods(is_closed);

-- 15. Database-level guards (restored from the Postgres triggers in 2.11.4 / 2.11.3)
--
-- The API checks closed periods before writing, but these triggers are the backstop that
-- covers EVERY write path (RPCs, scripts, races between the check and the write).
-- Safe to re-run: `node scripts/turso_setup.mjs` applies this file to an existing database.

-- One-row switch used only inside a single write batch (archive RPC) and cleared in the same
-- batch, so no other connection ever sees it set. Equivalent of Postgres app.bypass_period_lock.
CREATE TABLE IF NOT EXISTS period_lock_bypass (
  id INTEGER PRIMARY KEY CHECK (id = 1)
);

-- 15a. transactions: no insert / update / delete inside a closed month, no moving rows into one.
CREATE TRIGGER IF NOT EXISTS trg_transactions_period_lock_ins
BEFORE INSERT ON transactions
WHEN NOT EXISTS (SELECT 1 FROM period_lock_bypass)
 AND EXISTS (SELECT 1 FROM closed_periods WHERE is_closed = 1 AND period_month = substr(NEW.payment_date, 1, 7))
BEGIN
  SELECT RAISE(ABORT, 'Accounting period is closed. Reopen the period in Admin before modifying these records.');
END;

CREATE TRIGGER IF NOT EXISTS trg_transactions_period_lock_upd
BEFORE UPDATE ON transactions
WHEN NOT EXISTS (SELECT 1 FROM period_lock_bypass)
 AND (
   EXISTS (SELECT 1 FROM closed_periods WHERE is_closed = 1 AND period_month = substr(OLD.payment_date, 1, 7))
   OR (NEW.payment_date IS NOT OLD.payment_date
       AND EXISTS (SELECT 1 FROM closed_periods WHERE is_closed = 1 AND period_month = substr(NEW.payment_date, 1, 7)))
 )
BEGIN
  SELECT RAISE(ABORT, 'Accounting period is closed. Reopen the period in Admin before modifying these records.');
END;

CREATE TRIGGER IF NOT EXISTS trg_transactions_period_lock_del
BEFORE DELETE ON transactions
WHEN NOT EXISTS (SELECT 1 FROM period_lock_bypass)
 AND EXISTS (SELECT 1 FROM closed_periods WHERE is_closed = 1 AND period_month = substr(OLD.payment_date, 1, 7))
BEGIN
  SELECT RAISE(ABORT, 'Accounting period is closed. Reopen the period in Admin before modifying these records.');
END;

-- 15b. foreign_transactions (BM USD deposits): period = value_date, else transaction_date.
CREATE TRIGGER IF NOT EXISTS trg_foreign_tx_period_lock_ins
BEFORE INSERT ON foreign_transactions
WHEN NOT EXISTS (SELECT 1 FROM period_lock_bypass)
 AND EXISTS (SELECT 1 FROM closed_periods WHERE is_closed = 1
             AND period_month = substr(COALESCE(NEW.value_date, NEW.transaction_date), 1, 7))
BEGIN
  SELECT RAISE(ABORT, 'Accounting period is closed. Reopen the period in Admin before modifying these records.');
END;

CREATE TRIGGER IF NOT EXISTS trg_foreign_tx_period_lock_upd
BEFORE UPDATE ON foreign_transactions
WHEN NOT EXISTS (SELECT 1 FROM period_lock_bypass)
 AND (
   EXISTS (SELECT 1 FROM closed_periods WHERE is_closed = 1
           AND period_month = substr(COALESCE(OLD.value_date, OLD.transaction_date), 1, 7))
   OR (COALESCE(NEW.value_date, NEW.transaction_date) IS NOT COALESCE(OLD.value_date, OLD.transaction_date)
       AND EXISTS (SELECT 1 FROM closed_periods WHERE is_closed = 1
                   AND period_month = substr(COALESCE(NEW.value_date, NEW.transaction_date), 1, 7)))
 )
BEGIN
  SELECT RAISE(ABORT, 'Accounting period is closed. Reopen the period in Admin before modifying these records.');
END;

CREATE TRIGGER IF NOT EXISTS trg_foreign_tx_period_lock_del
BEFORE DELETE ON foreign_transactions
WHEN NOT EXISTS (SELECT 1 FROM period_lock_bypass)
 AND EXISTS (SELECT 1 FROM closed_periods WHERE is_closed = 1
             AND period_month = substr(COALESCE(OLD.value_date, OLD.transaction_date), 1, 7))
BEGIN
  SELECT RAISE(ABORT, 'Accounting period is closed. Reopen the period in Admin before modifying these records.');
END;

-- 15c. manual_fixes: locked when its reference has a payment or deposit in a closed month.
CREATE TRIGGER IF NOT EXISTS trg_manual_fixes_period_lock_ins
BEFORE INSERT ON manual_fixes
WHEN NOT EXISTS (SELECT 1 FROM period_lock_bypass)
 AND (
   EXISTS (SELECT 1 FROM transactions t JOIN closed_periods c
             ON c.is_closed = 1 AND c.period_month = substr(t.payment_date, 1, 7)
           WHERE t.reference_number = NEW.reference_number)
   OR EXISTS (SELECT 1 FROM foreign_transactions f JOIN closed_periods c
                ON c.is_closed = 1 AND c.period_month = substr(COALESCE(f.value_date, f.transaction_date), 1, 7)
              WHERE f.reference_number = NEW.reference_number)
 )
BEGIN
  SELECT RAISE(ABORT, 'Accounting period is closed. Reopen the period in Admin before modifying these records.');
END;

CREATE TRIGGER IF NOT EXISTS trg_manual_fixes_period_lock_upd
BEFORE UPDATE ON manual_fixes
WHEN NOT EXISTS (SELECT 1 FROM period_lock_bypass)
 AND (
   EXISTS (SELECT 1 FROM transactions t JOIN closed_periods c
             ON c.is_closed = 1 AND c.period_month = substr(t.payment_date, 1, 7)
           WHERE t.reference_number IN (OLD.reference_number, NEW.reference_number))
   OR EXISTS (SELECT 1 FROM foreign_transactions f JOIN closed_periods c
                ON c.is_closed = 1 AND c.period_month = substr(COALESCE(f.value_date, f.transaction_date), 1, 7)
              WHERE f.reference_number IN (OLD.reference_number, NEW.reference_number))
 )
BEGIN
  SELECT RAISE(ABORT, 'Accounting period is closed. Reopen the period in Admin before modifying these records.');
END;

CREATE TRIGGER IF NOT EXISTS trg_manual_fixes_period_lock_del
BEFORE DELETE ON manual_fixes
WHEN NOT EXISTS (SELECT 1 FROM period_lock_bypass)
 AND (
   EXISTS (SELECT 1 FROM transactions t JOIN closed_periods c
             ON c.is_closed = 1 AND c.period_month = substr(t.payment_date, 1, 7)
           WHERE t.reference_number = OLD.reference_number)
   OR EXISTS (SELECT 1 FROM foreign_transactions f JOIN closed_periods c
                ON c.is_closed = 1 AND c.period_month = substr(COALESCE(f.value_date, f.transaction_date), 1, 7)
              WHERE f.reference_number = OLD.reference_number)
 )
BEGIN
  SELECT RAISE(ABORT, 'Accounting period is closed. Reopen the period in Admin before modifying these records.');
END;

-- 15d. Archived payments cannot come back through a re-import: a row whose dedupe key is
-- already in the archive (settled + ERP-posted) is silently skipped.
CREATE INDEX IF NOT EXISTS idx_tx_archive_dedupe_key
  ON transactions_archive (reference_number, item_price, check_column);

CREATE TRIGGER IF NOT EXISTS trg_skip_archived_transaction_insert
BEFORE INSERT ON transactions
WHEN EXISTS (SELECT 1 FROM transactions_archive a
             WHERE a.reference_number = NEW.reference_number
               AND a.item_price IS NEW.item_price
               AND a.check_column IS NEW.check_column)
BEGIN
  SELECT RAISE(IGNORE);
END;

-- 15e. Audit log is append-only at the database level too (the revert RPC may only flip
-- details, e.g. is_reverted; it never deletes).
CREATE TRIGGER IF NOT EXISTS trg_audit_logs_no_delete
BEFORE DELETE ON audit_logs
BEGIN
  SELECT RAISE(ABORT, 'Audit log entries cannot be deleted.');
END;

-- Only `details` of an audit entry may change (the revert RPCs flag is_reverted there); who did
-- what, when and to which records is immutable.
CREATE TRIGGER IF NOT EXISTS trg_audit_logs_immutable_fields
BEFORE UPDATE ON audit_logs
WHEN NEW.id IS NOT OLD.id
  OR NEW.user_email IS NOT OLD.user_email
  OR NEW.action IS NOT OLD.action
  OR NEW.affected_references IS NOT OLD.affected_references
  OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'Audit log entries cannot be changed (only details may be updated).');
END;

-- 15f. Archive is append-only: archived rows cannot be changed or removed.
CREATE TRIGGER IF NOT EXISTS trg_tx_archive_no_update
BEFORE UPDATE ON transactions_archive
BEGIN
  SELECT RAISE(ABORT, 'Archived transactions cannot be changed.');
END;

CREATE TRIGGER IF NOT EXISTS trg_tx_archive_no_delete
BEFORE DELETE ON transactions_archive
BEGIN
  SELECT RAISE(ABORT, 'Archived transactions cannot be deleted.');
END;

-- 16. Shared notification center (Student Payments + Finance A/R). Same definitions as
--     api/_lib/notifications.js, which also creates them on first use.
CREATE TABLE IF NOT EXISTS notifications (
 id          INTEGER PRIMARY KEY AUTOINCREMENT,
 created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
 source      TEXT NOT NULL,
 category    TEXT NOT NULL,
 severity    TEXT NOT NULL DEFAULT 'info',
 audience    TEXT NOT NULL DEFAULT 'all',
 title       TEXT NOT NULL,
 body        TEXT,
 link_app    TEXT,
 link_path   TEXT,
 actor       TEXT,
 dedupe_key  TEXT UNIQUE
  );

CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(id DESC);

CREATE TABLE IF NOT EXISTS notification_reads (
 email         TEXT PRIMARY KEY,
 last_seen_id  INTEGER NOT NULL DEFAULT 0,
 updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

DROP TRIGGER IF EXISTS trg_import_batches_notify_ins;

DROP TRIGGER IF EXISTS trg_import_batches_notify_upd;

CREATE TRIGGER IF NOT EXISTS trg_import_batches_notify_v2_ins
AFTER INSERT ON import_batches
WHEN NEW.status IN ('success', 'partial', 'failed')
BEGIN
  INSERT OR IGNORE INTO notifications (source, category, severity, audience, title, body, link_app, link_path, actor, dedupe_key)
  SELECT 'payments', 'import',
         CASE NEW.status WHEN 'failed' THEN 'error' WHEN 'partial' THEN 'warning' ELSE 'info' END,
         'all',
         CASE NEW.status WHEN 'failed' THEN 'Import failed: ' WHEN 'partial' THEN 'Import partly saved: ' ELSE 'New Fawry import: ' END
           || COALESCE(substr(NEW.file_name, 1, 120), 'file'),
         COALESCE(NEW.records_inserted, 0) || ' of ' || COALESCE(NEW.records_processed, 0) || ' record(s) saved.',
         'payments', '#import-history', NEW.user_email, 'import:' || NEW.id
  WHERE NEW.status <> 'success' OR (CASE WHEN json_valid(NEW.details) THEN json_extract(NEW.details, '$.type') END) = 'transactions';
END;

CREATE TRIGGER IF NOT EXISTS trg_import_batches_notify_v2_upd
AFTER UPDATE OF status ON import_batches
WHEN NEW.status IN ('success', 'partial', 'failed') AND COALESCE(OLD.status, '') <> NEW.status
BEGIN
  INSERT OR IGNORE INTO notifications (source, category, severity, audience, title, body, link_app, link_path, actor, dedupe_key)
  SELECT 'payments', 'import',
         CASE NEW.status WHEN 'failed' THEN 'error' WHEN 'partial' THEN 'warning' ELSE 'info' END,
         'all',
         CASE NEW.status WHEN 'failed' THEN 'Import failed: ' WHEN 'partial' THEN 'Import partly saved: ' ELSE 'New Fawry import: ' END
           || COALESCE(substr(NEW.file_name, 1, 120), 'file'),
         COALESCE(NEW.records_inserted, 0) || ' of ' || COALESCE(NEW.records_processed, 0) || ' record(s) saved.',
         'payments', '#import-history', NEW.user_email, 'import:' || NEW.id
  WHERE NEW.status <> 'success' OR (CASE WHEN json_valid(NEW.details) THEN json_extract(NEW.details, '$.type') END) = 'transactions';
END;

-- 17. Server-side record of every /api/query write (api/_lib/write-log.js, which also creates it).
CREATE TABLE IF NOT EXISTS api_write_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  user_email  TEXT NOT NULL,
  user_role   TEXT,
  table_name  TEXT NOT NULL,
  operation   TEXT NOT NULL,
  row_count   INTEGER,
  filters     TEXT,
  ip          TEXT
);

CREATE INDEX IF NOT EXISTS idx_api_write_log_created ON api_write_log(created_at);

-- 18. Banque Misr statement imports: history, undo data and statement balances. Same definitions as
--     api/_lib/bm-imports.js, which also creates them on first use.
CREATE TABLE IF NOT EXISTS bm_imports (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  import_id     TEXT UNIQUE NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  user_email    TEXT NOT NULL,
  file_names    TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active',
  added_count   INTEGER NOT NULL DEFAULT 0,
  updated_count INTEGER NOT NULL DEFAULT 0,
  same_count    INTEGER NOT NULL DEFAULT 0,
  kept_count    INTEGER NOT NULL DEFAULT 0,
  undone_at     TEXT,
  undone_by     TEXT
);

CREATE TABLE IF NOT EXISTS bm_import_statements (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  import_id       TEXT NOT NULL,
  file_name       TEXT,
  account_number  TEXT,
  currency        TEXT,
  date_from       TEXT,
  date_to         TEXT,
  opening_balance REAL,
  closing_balance REAL
);

CREATE INDEX IF NOT EXISTS idx_bm_import_statements_account ON bm_import_statements(account_number, date_from);

CREATE TABLE IF NOT EXISTS bm_import_rows (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  import_id        TEXT NOT NULL,
  reference_number TEXT NOT NULL,
  action           TEXT NOT NULL,
  before_json      TEXT,
  after_json       TEXT,
  unchanged_check  INTEGER NOT NULL DEFAULT 1,
  undo_result      TEXT NOT NULL DEFAULT '',
  UNIQUE (import_id, reference_number)
);

CREATE INDEX IF NOT EXISTS idx_bm_import_rows_ref ON bm_import_rows(reference_number);

-- 19. Errors reported by users' browsers, without personal data (api/_lib/client-errors.js, which also
--     creates it).
CREATE TABLE IF NOT EXISTS client_errors (
  fingerprint TEXT PRIMARY KEY,
  type        TEXT NOT NULL,
  message     TEXT NOT NULL,
  location    TEXT,
  view        TEXT,
  count       INTEGER NOT NULL DEFAULT 1,
  first_seen  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  last_seen   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

-- 20. Original program, level and college of students changed by the program cleanup, for undo
--     (api/_lib/student-programs.js, which also creates it).
CREATE TABLE IF NOT EXISTS student_program_backup (
  run_id      TEXT NOT NULL,
  student_id  TEXT NOT NULL,
  old_program TEXT,
  old_level   TEXT,
  old_college TEXT,
  new_program TEXT,
  new_level   TEXT,
  new_college TEXT,
  user_email  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  undone_at   TEXT,
  PRIMARY KEY (run_id, student_id)
);

-- 21. Per-user (and optional Admin-shared) custom export templates (api/_lib/export-templates.js,
--     which also creates them on first use).
CREATE TABLE IF NOT EXISTS export_templates (
  id           TEXT PRIMARY KEY,
  owner_email  TEXT NOT NULL,
  scope        TEXT NOT NULL,
  name         TEXT NOT NULL,
  format       TEXT NOT NULL DEFAULT 'xlsx',
  columns_json TEXT NOT NULL,
  is_shared    INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_export_templates_owner_scope ON export_templates(owner_email, scope);
CREATE INDEX IF NOT EXISTS idx_export_templates_shared ON export_templates(is_shared, scope);

CREATE TABLE IF NOT EXISTS export_template_defaults (
  user_email  TEXT NOT NULL,
  scope       TEXT NOT NULL,
  template_id TEXT NOT NULL,
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  PRIMARY KEY (user_email, scope)
);

-- 21b. Days marked "No payments, checked" in the Missing Imports list (api/_lib/import-gaps.js, which
--      also creates it).
CREATE TABLE IF NOT EXISTS import_day_checks (
  day        TEXT NOT NULL,
  bank       TEXT NOT NULL,
  user_email TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  PRIMARY KEY (day, bank)
);

-- 22. Performance Indexes & O(1) Trigger-Maintained Live Summary Counters
--     Eliminates full-table scans for Morning Checklist, sidebar badge, unfiltered
--     transactions count/sum, student_master version checks, and Dashboard UG/PG split.
CREATE INDEX IF NOT EXISTS idx_transactions_unmapped_item
  ON transactions(item_name)
  WHERE mapping IS NULL OR TRIM(mapping) = '';

CREATE INDEX IF NOT EXISTS idx_transactions_dashboard_cover_v2
  ON transactions(payment_date, bank, item_price, mapping, second_mapping, id_status, is_settled, erp_batch_number, student_level);

CREATE TABLE IF NOT EXISTS transactions_live_stats (
  id                      INTEGER PRIMARY KEY CHECK (id = 1),
  total_count             INTEGER NOT NULL DEFAULT 0,
  total_price_micros      INTEGER NOT NULL DEFAULT 0,
  unresolved_count        INTEGER NOT NULL DEFAULT 0,
  unresolved_price_micros INTEGER NOT NULL DEFAULT 0,
  unmapped_count          INTEGER NOT NULL DEFAULT 0,
  unsettled_count         INTEGER NOT NULL DEFAULT 0,
  unsettled_price_micros  INTEGER NOT NULL DEFAULT 0,
  erp_ready_count         INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO transactions_live_stats (id) VALUES (1);

DROP TRIGGER IF EXISTS trg_tx_live_stats_ins;
DROP TRIGGER IF EXISTS trg_tx_live_stats_del;
DROP TRIGGER IF EXISTS trg_tx_live_stats_upd;

CREATE TRIGGER IF NOT EXISTS trg_tx_live_stats_ins
AFTER INSERT ON transactions
BEGIN
  UPDATE transactions_live_stats SET
    total_count = total_count + 1,
    total_price_micros = total_price_micros + CAST(ROUND(COALESCE(NEW.item_price, 0) * 1000000) AS INTEGER),
    unresolved_count = unresolved_count + CASE WHEN COALESCE(NEW.id_status, '') NOT IN ('Valid', 'Exempt') AND NOT (
      LOWER(COALESCE(NEW.mapping, '')) = 'dip' OR LOWER(COALESCE(NEW.mapping, '')) GLOB 'dip[^a-z0-9_]*' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]dip' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]dip[^a-z0-9_]*'
      OR LOWER(COALESCE(NEW.mapping, '')) = 'diploma' OR LOWER(COALESCE(NEW.mapping, '')) GLOB 'diploma[^a-z0-9_]*' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]diploma' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]diploma[^a-z0-9_]*'
      OR LOWER(COALESCE(NEW.mapping, '')) = 'workshop' OR LOWER(COALESCE(NEW.mapping, '')) GLOB 'workshop[^a-z0-9_]*' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]workshop' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]workshop[^a-z0-9_]*'
      OR LOWER(COALESCE(NEW.mapping, '')) = 'workshops' OR LOWER(COALESCE(NEW.mapping, '')) GLOB 'workshops[^a-z0-9_]*' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]workshops' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]workshops[^a-z0-9_]*'
      OR LOWER(COALESCE(NEW.second_mapping, '')) = 'dip' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB 'dip[^a-z0-9_]*' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]dip' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]dip[^a-z0-9_]*'
      OR LOWER(COALESCE(NEW.second_mapping, '')) = 'diploma' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB 'diploma[^a-z0-9_]*' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]diploma' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]diploma[^a-z0-9_]*'
      OR LOWER(COALESCE(NEW.second_mapping, '')) = 'workshop' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB 'workshop[^a-z0-9_]*' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]workshop' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]workshop[^a-z0-9_]*'
      OR LOWER(COALESCE(NEW.second_mapping, '')) = 'workshops' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB 'workshops[^a-z0-9_]*' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]workshops' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]workshops[^a-z0-9_]*'
    ) THEN 1 ELSE 0 END,
    unresolved_price_micros = unresolved_price_micros + CASE WHEN COALESCE(NEW.id_status, '') NOT IN ('Valid', 'Exempt') AND NOT (
      LOWER(COALESCE(NEW.mapping, '')) = 'dip' OR LOWER(COALESCE(NEW.mapping, '')) GLOB 'dip[^a-z0-9_]*' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]dip' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]dip[^a-z0-9_]*'
      OR LOWER(COALESCE(NEW.mapping, '')) = 'diploma' OR LOWER(COALESCE(NEW.mapping, '')) GLOB 'diploma[^a-z0-9_]*' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]diploma' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]diploma[^a-z0-9_]*'
      OR LOWER(COALESCE(NEW.mapping, '')) = 'workshop' OR LOWER(COALESCE(NEW.mapping, '')) GLOB 'workshop[^a-z0-9_]*' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]workshop' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]workshop[^a-z0-9_]*'
      OR LOWER(COALESCE(NEW.mapping, '')) = 'workshops' OR LOWER(COALESCE(NEW.mapping, '')) GLOB 'workshops[^a-z0-9_]*' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]workshops' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]workshops[^a-z0-9_]*'
      OR LOWER(COALESCE(NEW.second_mapping, '')) = 'dip' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB 'dip[^a-z0-9_]*' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]dip' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]dip[^a-z0-9_]*'
      OR LOWER(COALESCE(NEW.second_mapping, '')) = 'diploma' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB 'diploma[^a-z0-9_]*' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]diploma' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]diploma[^a-z0-9_]*'
      OR LOWER(COALESCE(NEW.second_mapping, '')) = 'workshop' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB 'workshop[^a-z0-9_]*' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]workshop' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]workshop[^a-z0-9_]*'
      OR LOWER(COALESCE(NEW.second_mapping, '')) = 'workshops' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB 'workshops[^a-z0-9_]*' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]workshops' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]workshops[^a-z0-9_]*'
    ) THEN CAST(ROUND(COALESCE(NEW.item_price, 0) * 1000000) AS INTEGER) ELSE 0 END,
    unmapped_count = unmapped_count + CASE WHEN NEW.mapping IS NULL OR TRIM(NEW.mapping) = '' THEN 1 ELSE 0 END,
    unsettled_count = unsettled_count + CASE WHEN COALESCE(NEW.is_settled, 0) = 0 THEN 1 ELSE 0 END,
    unsettled_price_micros = unsettled_price_micros + CASE WHEN COALESCE(NEW.is_settled, 0) = 0 THEN CAST(ROUND(COALESCE(NEW.item_price, 0) * 1000000) AS INTEGER) ELSE 0 END,
    erp_ready_count = erp_ready_count + CASE WHEN (COALESCE(NEW.id_status, '') IN ('Valid', 'Exempt') OR (
      LOWER(COALESCE(NEW.mapping, '')) = 'dip' OR LOWER(COALESCE(NEW.mapping, '')) GLOB 'dip[^a-z0-9_]*' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]dip' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]dip[^a-z0-9_]*'
      OR LOWER(COALESCE(NEW.mapping, '')) = 'diploma' OR LOWER(COALESCE(NEW.mapping, '')) GLOB 'diploma[^a-z0-9_]*' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]diploma' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]diploma[^a-z0-9_]*'
      OR LOWER(COALESCE(NEW.mapping, '')) = 'workshop' OR LOWER(COALESCE(NEW.mapping, '')) GLOB 'workshop[^a-z0-9_]*' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]workshop' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]workshop[^a-z0-9_]*'
      OR LOWER(COALESCE(NEW.mapping, '')) = 'workshops' OR LOWER(COALESCE(NEW.mapping, '')) GLOB 'workshops[^a-z0-9_]*' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]workshops' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]workshops[^a-z0-9_]*'
      OR LOWER(COALESCE(NEW.second_mapping, '')) = 'dip' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB 'dip[^a-z0-9_]*' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]dip' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]dip[^a-z0-9_]*'
      OR LOWER(COALESCE(NEW.second_mapping, '')) = 'diploma' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB 'diploma[^a-z0-9_]*' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]diploma' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]diploma[^a-z0-9_]*'
      OR LOWER(COALESCE(NEW.second_mapping, '')) = 'workshop' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB 'workshop[^a-z0-9_]*' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]workshop' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]workshop[^a-z0-9_]*'
      OR LOWER(COALESCE(NEW.second_mapping, '')) = 'workshops' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB 'workshops[^a-z0-9_]*' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]workshops' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]workshops[^a-z0-9_]*'
    )) AND (NEW.erp_batch_number IS NULL OR TRIM(NEW.erp_batch_number) = '') THEN 1 ELSE 0 END
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_tx_live_stats_del
AFTER DELETE ON transactions
BEGIN
  UPDATE transactions_live_stats SET
    total_count = MAX(0, total_count - 1),
    total_price_micros = total_price_micros - CAST(ROUND(COALESCE(OLD.item_price, 0) * 1000000) AS INTEGER),
    unresolved_count = MAX(0, unresolved_count - CASE WHEN COALESCE(OLD.id_status, '') NOT IN ('Valid', 'Exempt') AND NOT (
      LOWER(COALESCE(OLD.mapping, '')) = 'dip' OR LOWER(COALESCE(OLD.mapping, '')) GLOB 'dip[^a-z0-9_]*' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]dip' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]dip[^a-z0-9_]*'
      OR LOWER(COALESCE(OLD.mapping, '')) = 'diploma' OR LOWER(COALESCE(OLD.mapping, '')) GLOB 'diploma[^a-z0-9_]*' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]diploma' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]diploma[^a-z0-9_]*'
      OR LOWER(COALESCE(OLD.mapping, '')) = 'workshop' OR LOWER(COALESCE(OLD.mapping, '')) GLOB 'workshop[^a-z0-9_]*' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]workshop' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]workshop[^a-z0-9_]*'
      OR LOWER(COALESCE(OLD.mapping, '')) = 'workshops' OR LOWER(COALESCE(OLD.mapping, '')) GLOB 'workshops[^a-z0-9_]*' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]workshops' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]workshops[^a-z0-9_]*'
      OR LOWER(COALESCE(OLD.second_mapping, '')) = 'dip' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB 'dip[^a-z0-9_]*' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]dip' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]dip[^a-z0-9_]*'
      OR LOWER(COALESCE(OLD.second_mapping, '')) = 'diploma' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB 'diploma[^a-z0-9_]*' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]diploma' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]diploma[^a-z0-9_]*'
      OR LOWER(COALESCE(OLD.second_mapping, '')) = 'workshop' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB 'workshop[^a-z0-9_]*' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]workshop' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]workshop[^a-z0-9_]*'
      OR LOWER(COALESCE(OLD.second_mapping, '')) = 'workshops' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB 'workshops[^a-z0-9_]*' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]workshops' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]workshops[^a-z0-9_]*'
    ) THEN 1 ELSE 0 END),
    unresolved_price_micros = unresolved_price_micros - CASE WHEN COALESCE(OLD.id_status, '') NOT IN ('Valid', 'Exempt') AND NOT (
      LOWER(COALESCE(OLD.mapping, '')) = 'dip' OR LOWER(COALESCE(OLD.mapping, '')) GLOB 'dip[^a-z0-9_]*' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]dip' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]dip[^a-z0-9_]*'
      OR LOWER(COALESCE(OLD.mapping, '')) = 'diploma' OR LOWER(COALESCE(OLD.mapping, '')) GLOB 'diploma[^a-z0-9_]*' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]diploma' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]diploma[^a-z0-9_]*'
      OR LOWER(COALESCE(OLD.mapping, '')) = 'workshop' OR LOWER(COALESCE(OLD.mapping, '')) GLOB 'workshop[^a-z0-9_]*' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]workshop' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]workshop[^a-z0-9_]*'
      OR LOWER(COALESCE(OLD.mapping, '')) = 'workshops' OR LOWER(COALESCE(OLD.mapping, '')) GLOB 'workshops[^a-z0-9_]*' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]workshops' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]workshops[^a-z0-9_]*'
      OR LOWER(COALESCE(OLD.second_mapping, '')) = 'dip' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB 'dip[^a-z0-9_]*' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]dip' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]dip[^a-z0-9_]*'
      OR LOWER(COALESCE(OLD.second_mapping, '')) = 'diploma' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB 'diploma[^a-z0-9_]*' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]diploma' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]diploma[^a-z0-9_]*'
      OR LOWER(COALESCE(OLD.second_mapping, '')) = 'workshop' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB 'workshop[^a-z0-9_]*' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]workshop' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]workshop[^a-z0-9_]*'
      OR LOWER(COALESCE(OLD.second_mapping, '')) = 'workshops' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB 'workshops[^a-z0-9_]*' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]workshops' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]workshops[^a-z0-9_]*'
    ) THEN CAST(ROUND(COALESCE(OLD.item_price, 0) * 1000000) AS INTEGER) ELSE 0 END,
    unmapped_count = MAX(0, unmapped_count - CASE WHEN OLD.mapping IS NULL OR TRIM(OLD.mapping) = '' THEN 1 ELSE 0 END),
    unsettled_count = MAX(0, unsettled_count - CASE WHEN COALESCE(OLD.is_settled, 0) = 0 THEN 1 ELSE 0 END),
    unsettled_price_micros = unsettled_price_micros - CASE WHEN COALESCE(OLD.is_settled, 0) = 0 THEN CAST(ROUND(COALESCE(OLD.item_price, 0) * 1000000) AS INTEGER) ELSE 0 END,
    erp_ready_count = MAX(0, erp_ready_count - CASE WHEN (COALESCE(OLD.id_status, '') IN ('Valid', 'Exempt') OR (
      LOWER(COALESCE(OLD.mapping, '')) = 'dip' OR LOWER(COALESCE(OLD.mapping, '')) GLOB 'dip[^a-z0-9_]*' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]dip' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]dip[^a-z0-9_]*'
      OR LOWER(COALESCE(OLD.mapping, '')) = 'diploma' OR LOWER(COALESCE(OLD.mapping, '')) GLOB 'diploma[^a-z0-9_]*' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]diploma' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]diploma[^a-z0-9_]*'
      OR LOWER(COALESCE(OLD.mapping, '')) = 'workshop' OR LOWER(COALESCE(OLD.mapping, '')) GLOB 'workshop[^a-z0-9_]*' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]workshop' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]workshop[^a-z0-9_]*'
      OR LOWER(COALESCE(OLD.mapping, '')) = 'workshops' OR LOWER(COALESCE(OLD.mapping, '')) GLOB 'workshops[^a-z0-9_]*' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]workshops' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]workshops[^a-z0-9_]*'
      OR LOWER(COALESCE(OLD.second_mapping, '')) = 'dip' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB 'dip[^a-z0-9_]*' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]dip' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]dip[^a-z0-9_]*'
      OR LOWER(COALESCE(OLD.second_mapping, '')) = 'diploma' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB 'diploma[^a-z0-9_]*' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]diploma' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]diploma[^a-z0-9_]*'
      OR LOWER(COALESCE(OLD.second_mapping, '')) = 'workshop' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB 'workshop[^a-z0-9_]*' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]workshop' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]workshop[^a-z0-9_]*'
      OR LOWER(COALESCE(OLD.second_mapping, '')) = 'workshops' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB 'workshops[^a-z0-9_]*' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]workshops' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]workshops[^a-z0-9_]*'
    )) AND (OLD.erp_batch_number IS NULL OR TRIM(OLD.erp_batch_number) = '') THEN 1 ELSE 0 END)
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_tx_live_stats_upd
AFTER UPDATE OF item_price, id_status, mapping, second_mapping, is_settled, erp_batch_number ON transactions
BEGIN
  UPDATE transactions_live_stats SET
    total_price_micros = total_price_micros
      - CAST(ROUND(COALESCE(OLD.item_price, 0) * 1000000) AS INTEGER)
      + CAST(ROUND(COALESCE(NEW.item_price, 0) * 1000000) AS INTEGER),
    unresolved_count = MAX(0, unresolved_count
      - CASE WHEN COALESCE(OLD.id_status, '') NOT IN ('Valid', 'Exempt') AND NOT (
        LOWER(COALESCE(OLD.mapping, '')) = 'dip' OR LOWER(COALESCE(OLD.mapping, '')) GLOB 'dip[^a-z0-9_]*' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]dip' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]dip[^a-z0-9_]*'
        OR LOWER(COALESCE(OLD.mapping, '')) = 'diploma' OR LOWER(COALESCE(OLD.mapping, '')) GLOB 'diploma[^a-z0-9_]*' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]diploma' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]diploma[^a-z0-9_]*'
        OR LOWER(COALESCE(OLD.mapping, '')) = 'workshop' OR LOWER(COALESCE(OLD.mapping, '')) GLOB 'workshop[^a-z0-9_]*' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]workshop' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]workshop[^a-z0-9_]*'
        OR LOWER(COALESCE(OLD.mapping, '')) = 'workshops' OR LOWER(COALESCE(OLD.mapping, '')) GLOB 'workshops[^a-z0-9_]*' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]workshops' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]workshops[^a-z0-9_]*'
        OR LOWER(COALESCE(OLD.second_mapping, '')) = 'dip' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB 'dip[^a-z0-9_]*' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]dip' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]dip[^a-z0-9_]*'
        OR LOWER(COALESCE(OLD.second_mapping, '')) = 'diploma' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB 'diploma[^a-z0-9_]*' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]diploma' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]diploma[^a-z0-9_]*'
        OR LOWER(COALESCE(OLD.second_mapping, '')) = 'workshop' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB 'workshop[^a-z0-9_]*' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]workshop' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]workshop[^a-z0-9_]*'
        OR LOWER(COALESCE(OLD.second_mapping, '')) = 'workshops' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB 'workshops[^a-z0-9_]*' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]workshops' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]workshops[^a-z0-9_]*'
      ) THEN 1 ELSE 0 END
      + CASE WHEN COALESCE(NEW.id_status, '') NOT IN ('Valid', 'Exempt') AND NOT (
        LOWER(COALESCE(NEW.mapping, '')) = 'dip' OR LOWER(COALESCE(NEW.mapping, '')) GLOB 'dip[^a-z0-9_]*' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]dip' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]dip[^a-z0-9_]*'
        OR LOWER(COALESCE(NEW.mapping, '')) = 'diploma' OR LOWER(COALESCE(NEW.mapping, '')) GLOB 'diploma[^a-z0-9_]*' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]diploma' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]diploma[^a-z0-9_]*'
        OR LOWER(COALESCE(NEW.mapping, '')) = 'workshop' OR LOWER(COALESCE(NEW.mapping, '')) GLOB 'workshop[^a-z0-9_]*' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]workshop' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]workshop[^a-z0-9_]*'
        OR LOWER(COALESCE(NEW.mapping, '')) = 'workshops' OR LOWER(COALESCE(NEW.mapping, '')) GLOB 'workshops[^a-z0-9_]*' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]workshops' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]workshops[^a-z0-9_]*'
        OR LOWER(COALESCE(NEW.second_mapping, '')) = 'dip' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB 'dip[^a-z0-9_]*' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]dip' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]dip[^a-z0-9_]*'
        OR LOWER(COALESCE(NEW.second_mapping, '')) = 'diploma' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB 'diploma[^a-z0-9_]*' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]diploma' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]diploma[^a-z0-9_]*'
        OR LOWER(COALESCE(NEW.second_mapping, '')) = 'workshop' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB 'workshop[^a-z0-9_]*' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]workshop' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]workshop[^a-z0-9_]*'
        OR LOWER(COALESCE(NEW.second_mapping, '')) = 'workshops' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB 'workshops[^a-z0-9_]*' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]workshops' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]workshops[^a-z0-9_]*'
      ) THEN 1 ELSE 0 END),
    unresolved_price_micros = unresolved_price_micros
      - CASE WHEN COALESCE(OLD.id_status, '') NOT IN ('Valid', 'Exempt') AND NOT (
        LOWER(COALESCE(OLD.mapping, '')) = 'dip' OR LOWER(COALESCE(OLD.mapping, '')) GLOB 'dip[^a-z0-9_]*' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]dip' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]dip[^a-z0-9_]*'
        OR LOWER(COALESCE(OLD.mapping, '')) = 'diploma' OR LOWER(COALESCE(OLD.mapping, '')) GLOB 'diploma[^a-z0-9_]*' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]diploma' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]diploma[^a-z0-9_]*'
        OR LOWER(COALESCE(OLD.mapping, '')) = 'workshop' OR LOWER(COALESCE(OLD.mapping, '')) GLOB 'workshop[^a-z0-9_]*' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]workshop' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]workshop[^a-z0-9_]*'
        OR LOWER(COALESCE(OLD.mapping, '')) = 'workshops' OR LOWER(COALESCE(OLD.mapping, '')) GLOB 'workshops[^a-z0-9_]*' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]workshops' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]workshops[^a-z0-9_]*'
        OR LOWER(COALESCE(OLD.second_mapping, '')) = 'dip' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB 'dip[^a-z0-9_]*' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]dip' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]dip[^a-z0-9_]*'
        OR LOWER(COALESCE(OLD.second_mapping, '')) = 'diploma' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB 'diploma[^a-z0-9_]*' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]diploma' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]diploma[^a-z0-9_]*'
        OR LOWER(COALESCE(OLD.second_mapping, '')) = 'workshop' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB 'workshop[^a-z0-9_]*' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]workshop' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]workshop[^a-z0-9_]*'
        OR LOWER(COALESCE(OLD.second_mapping, '')) = 'workshops' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB 'workshops[^a-z0-9_]*' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]workshops' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]workshops[^a-z0-9_]*'
      ) THEN CAST(ROUND(COALESCE(OLD.item_price, 0) * 1000000) AS INTEGER) ELSE 0 END
      + CASE WHEN COALESCE(NEW.id_status, '') NOT IN ('Valid', 'Exempt') AND NOT (
        LOWER(COALESCE(NEW.mapping, '')) = 'dip' OR LOWER(COALESCE(NEW.mapping, '')) GLOB 'dip[^a-z0-9_]*' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]dip' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]dip[^a-z0-9_]*'
        OR LOWER(COALESCE(NEW.mapping, '')) = 'diploma' OR LOWER(COALESCE(NEW.mapping, '')) GLOB 'diploma[^a-z0-9_]*' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]diploma' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]diploma[^a-z0-9_]*'
        OR LOWER(COALESCE(NEW.mapping, '')) = 'workshop' OR LOWER(COALESCE(NEW.mapping, '')) GLOB 'workshop[^a-z0-9_]*' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]workshop' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]workshop[^a-z0-9_]*'
        OR LOWER(COALESCE(NEW.mapping, '')) = 'workshops' OR LOWER(COALESCE(NEW.mapping, '')) GLOB 'workshops[^a-z0-9_]*' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]workshops' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]workshops[^a-z0-9_]*'
        OR LOWER(COALESCE(NEW.second_mapping, '')) = 'dip' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB 'dip[^a-z0-9_]*' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]dip' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]dip[^a-z0-9_]*'
        OR LOWER(COALESCE(NEW.second_mapping, '')) = 'diploma' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB 'diploma[^a-z0-9_]*' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]diploma' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]diploma[^a-z0-9_]*'
        OR LOWER(COALESCE(NEW.second_mapping, '')) = 'workshop' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB 'workshop[^a-z0-9_]*' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]workshop' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]workshop[^a-z0-9_]*'
        OR LOWER(COALESCE(NEW.second_mapping, '')) = 'workshops' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB 'workshops[^a-z0-9_]*' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]workshops' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]workshops[^a-z0-9_]*'
      ) THEN CAST(ROUND(COALESCE(NEW.item_price, 0) * 1000000) AS INTEGER) ELSE 0 END,
    unmapped_count = MAX(0, unmapped_count
      - CASE WHEN OLD.mapping IS NULL OR TRIM(OLD.mapping) = '' THEN 1 ELSE 0 END
      + CASE WHEN NEW.mapping IS NULL OR TRIM(NEW.mapping) = '' THEN 1 ELSE 0 END),
    unsettled_count = MAX(0, unsettled_count
      - CASE WHEN COALESCE(OLD.is_settled, 0) = 0 THEN 1 ELSE 0 END
      + CASE WHEN COALESCE(NEW.is_settled, 0) = 0 THEN 1 ELSE 0 END),
    unsettled_price_micros = unsettled_price_micros
      - CASE WHEN COALESCE(OLD.is_settled, 0) = 0 THEN CAST(ROUND(COALESCE(OLD.item_price, 0) * 1000000) AS INTEGER) ELSE 0 END
      + CASE WHEN COALESCE(NEW.is_settled, 0) = 0 THEN CAST(ROUND(COALESCE(NEW.item_price, 0) * 1000000) AS INTEGER) ELSE 0 END,
    erp_ready_count = MAX(0, erp_ready_count
      - CASE WHEN (COALESCE(OLD.id_status, '') IN ('Valid', 'Exempt') OR (
        LOWER(COALESCE(OLD.mapping, '')) = 'dip' OR LOWER(COALESCE(OLD.mapping, '')) GLOB 'dip[^a-z0-9_]*' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]dip' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]dip[^a-z0-9_]*'
        OR LOWER(COALESCE(OLD.mapping, '')) = 'diploma' OR LOWER(COALESCE(OLD.mapping, '')) GLOB 'diploma[^a-z0-9_]*' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]diploma' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]diploma[^a-z0-9_]*'
        OR LOWER(COALESCE(OLD.mapping, '')) = 'workshop' OR LOWER(COALESCE(OLD.mapping, '')) GLOB 'workshop[^a-z0-9_]*' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]workshop' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]workshop[^a-z0-9_]*'
        OR LOWER(COALESCE(OLD.mapping, '')) = 'workshops' OR LOWER(COALESCE(OLD.mapping, '')) GLOB 'workshops[^a-z0-9_]*' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]workshops' OR LOWER(COALESCE(OLD.mapping, '')) GLOB '*[^a-z0-9_]workshops[^a-z0-9_]*'
        OR LOWER(COALESCE(OLD.second_mapping, '')) = 'dip' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB 'dip[^a-z0-9_]*' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]dip' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]dip[^a-z0-9_]*'
        OR LOWER(COALESCE(OLD.second_mapping, '')) = 'diploma' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB 'diploma[^a-z0-9_]*' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]diploma' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]diploma[^a-z0-9_]*'
        OR LOWER(COALESCE(OLD.second_mapping, '')) = 'workshop' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB 'workshop[^a-z0-9_]*' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]workshop' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]workshop[^a-z0-9_]*'
        OR LOWER(COALESCE(OLD.second_mapping, '')) = 'workshops' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB 'workshops[^a-z0-9_]*' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]workshops' OR LOWER(COALESCE(OLD.second_mapping, '')) GLOB '*[^a-z0-9_]workshops[^a-z0-9_]*'
      )) AND (OLD.erp_batch_number IS NULL OR TRIM(OLD.erp_batch_number) = '') THEN 1 ELSE 0 END
      + CASE WHEN (COALESCE(NEW.id_status, '') IN ('Valid', 'Exempt') OR (
        LOWER(COALESCE(NEW.mapping, '')) = 'dip' OR LOWER(COALESCE(NEW.mapping, '')) GLOB 'dip[^a-z0-9_]*' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]dip' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]dip[^a-z0-9_]*'
        OR LOWER(COALESCE(NEW.mapping, '')) = 'diploma' OR LOWER(COALESCE(NEW.mapping, '')) GLOB 'diploma[^a-z0-9_]*' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]diploma' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]diploma[^a-z0-9_]*'
        OR LOWER(COALESCE(NEW.mapping, '')) = 'workshop' OR LOWER(COALESCE(NEW.mapping, '')) GLOB 'workshop[^a-z0-9_]*' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]workshop' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]workshop[^a-z0-9_]*'
        OR LOWER(COALESCE(NEW.mapping, '')) = 'workshops' OR LOWER(COALESCE(NEW.mapping, '')) GLOB 'workshops[^a-z0-9_]*' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]workshops' OR LOWER(COALESCE(NEW.mapping, '')) GLOB '*[^a-z0-9_]workshops[^a-z0-9_]*'
        OR LOWER(COALESCE(NEW.second_mapping, '')) = 'dip' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB 'dip[^a-z0-9_]*' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]dip' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]dip[^a-z0-9_]*'
        OR LOWER(COALESCE(NEW.second_mapping, '')) = 'diploma' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB 'diploma[^a-z0-9_]*' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]diploma' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]diploma[^a-z0-9_]*'
        OR LOWER(COALESCE(NEW.second_mapping, '')) = 'workshop' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB 'workshop[^a-z0-9_]*' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]workshop' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]workshop[^a-z0-9_]*'
        OR LOWER(COALESCE(NEW.second_mapping, '')) = 'workshops' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB 'workshops[^a-z0-9_]*' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]workshops' OR LOWER(COALESCE(NEW.second_mapping, '')) GLOB '*[^a-z0-9_]workshops[^a-z0-9_]*'
      )) AND (NEW.erp_batch_number IS NULL OR TRIM(NEW.erp_batch_number) = '') THEN 1 ELSE 0 END)
  WHERE id = 1;
END;

CREATE TABLE IF NOT EXISTS student_master_stats (
  id        INTEGER PRIMARY KEY CHECK (id = 1),
  row_count INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO student_master_stats (id, row_count) VALUES (1, 0);

DROP TRIGGER IF EXISTS trg_student_master_stats_ins;
DROP TRIGGER IF EXISTS trg_student_master_stats_del;

CREATE TRIGGER IF NOT EXISTS trg_student_master_stats_ins
AFTER INSERT ON student_master
BEGIN
  UPDATE student_master_stats SET row_count = row_count + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_student_master_stats_del
AFTER DELETE ON student_master
BEGIN
  UPDATE student_master_stats SET row_count = MAX(0, row_count - 1) WHERE id = 1;
END;
