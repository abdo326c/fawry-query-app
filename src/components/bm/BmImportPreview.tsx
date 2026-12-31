import React, { useState } from 'react';
import { AnimatePresence, motion, MotionConfig } from 'motion/react';

export interface BmChange {
  field: string;
  label: string;
  before: string | number;
  after: string | number;
}

export interface BmPreviewRow {
  reference_number: string;
  action: 'new' | 'same' | 'changed' | 'kept' | 'closed';
  value_date: string;
  student_id: string;
  student_level: string;
  amount: number;
  currency: string;
  description: string;
  id_status: string;
  fill: boolean;
  reason: string;
  changes: BmChange[];
  suggestion: string;
  historyCheck?: {
    status: 'consistent' | 'first_time' | 'conflict' | 'unchecked';
    sameIdCount: number;
    message: string;
    heldBack?: boolean;
  };
}

export interface BmExcludedRow {
  value_date?: string;
  transaction_date?: string;
  external_ref?: string;
  transaction_ref?: string;
  transaction_code?: string;
  event?: string;
  credit: number;
  debit: number;
  description?: string;
  exclude_reason?: string;
}

export interface BmImportPreviewProps {
  account: string;
  currency: string;
  bank: string;
  period: string;
  matchCounts: { exact: number; byName: number; missing: number };
  counts: Record<BmPreviewRow['action'] | 'fill', number>;
  rows: BmPreviewRow[];
  excluded: BmExcludedRow[];
  integrity: { errors: string[]; warnings: string[]; passed: string[] };
  onConfirmedChange: (refs: string[]) => void;
}

const money = (n: number) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const STATUS: Record<BmPreviewRow['action'], { label: string; color: string; bg: string }> = {
  new: { label: 'New', color: 'var(--success)', bg: 'var(--success-bg)' },
  same: { label: 'Already there', color: 'var(--text-muted)', bg: 'var(--bg-subtle)' },
  changed: { label: 'Changed', color: 'var(--warning)', bg: 'var(--warning-bg)' },
  kept: { label: 'Locked', color: 'var(--text-muted)', bg: 'var(--bg-subtle)' },
  closed: { label: 'Closed month', color: 'var(--danger)', bg: 'var(--danger-bg)' }
};

const Pill: React.FC<{ color: string; bg: string; children: React.ReactNode }> = ({ color, bg, children }) => (
  <span className="badge" style={{ color, background: bg, whiteSpace: 'nowrap' }}>{children}</span>
);

const Notice: React.FC<{ color: string; bg: string; title: string; items: string[] }> = ({ color, bg, title, items }) => (
  <div style={{ padding: '0.65rem 0.9rem', borderRadius: 8, background: bg, border: `1px solid ${color}`, color, fontSize: '0.8rem', lineHeight: 1.45 }}>
    <strong>{title}</strong>
    <ul style={{ margin: '0.35rem 0 0 1.1rem', padding: 0 }}>
      {items.map((t, i) => <li key={i} style={{ margin: '0.2rem 0' }}>{t}</li>)}
    </ul>
  </div>
);

const ArrowRightIcon: React.FC = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5 12h14" />
    <path d="m12 5 7 7-7 7" />
  </svg>
);

const changeText = (v: string | number, field: string) => (field === 'amount' ? money(Number(v)) : String(v || '(empty)'));

const Changes: React.FC<{ row: BmPreviewRow }> = ({ row }) => (
  <div style={{ marginTop: '0.35rem', fontSize: '0.76rem', lineHeight: 1.5, whiteSpace: 'normal' }}>
    {row.changes.map(c => (
      <div key={c.field} className="bm-change-row">
        <strong>{c.label}:</strong>{' '}
        <span className="bm-change-label">saved </span>
        <span className="bm-change-pill is-before" title="Saved value">{changeText(c.before, c.field)}</span>
        <span className="bm-change-arrow" aria-hidden="true">
          <span className="sr-only"> → </span>
          <ArrowRightIcon />
        </span>
        <span className="bm-change-label">statement </span>
        <span className="bm-change-pill is-after" title="Statement value">{changeText(c.after, c.field)}</span>
      </div>
    ))}
    {row.action === 'kept' && <div style={{ color: 'var(--text-muted)', marginTop: '0.2rem' }}>Saved values stay: this deposit is {row.reason}.</div>}
  </div>
);

const DepositsTable: React.FC<{ rows: BmPreviewRow[]; confirmed: Set<string>; toggle: (refs: string[], on: boolean) => void }> = ({ rows, confirmed, toggle }) => (
  <table className="data-table" style={{ minWidth: '100%', margin: 0 }}>
    <thead>
      <tr>
        <th>Result</th>
        <th>Ref Number</th>
        <th>Date</th>
        <th>Student ID</th>
        <th style={{ textAlign: 'right' }}>Amount</th>
        <th>Description</th>
        <th>ID Status</th>
      </tr>
    </thead>
    <tbody id="foreign-import-preview-body">
      {rows.length === 0 && (
        <tr><td colSpan={7} style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '1.5rem' }}>No student deposits found in this file.</td></tr>
      )}
      {rows.map(r => (
        <tr
          key={r.reference_number}
          data-ref={r.reference_number}
          data-action={r.action}
          style={r.historyCheck?.status === 'conflict' ? { background: 'var(--warning-bg)', boxShadow: 'inset 3px 0 0 var(--warning)' } : undefined}
        >
          <td style={{ whiteSpace: 'nowrap' }}>
            <Pill {...STATUS[r.action]}>{STATUS[r.action].label}</Pill>
            {r.action === 'changed' && (
              <label style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', marginTop: '0.35rem', fontSize: '0.76rem', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={confirmed.has(r.reference_number)}
                  onChange={e => toggle([r.reference_number], e.target.checked)}
                  aria-label={`Update ${r.reference_number} to the statement's values`}
                />
                Update
              </label>
            )}
          </td>
          <td style={{ whiteSpace: 'nowrap' }}><strong>{r.reference_number}</strong></td>
          <td style={{ whiteSpace: 'nowrap' }}>{r.value_date}</td>
          <td>
            <strong>{r.student_id}</strong>
            {r.student_id && r.student_level ? ` (${r.student_level})` : ''}
            {r.fill && r.action !== 'new' && <div style={{ fontSize: '0.74rem', color: 'var(--success)' }}>Student added</div>}
            {r.historyCheck?.status === 'conflict' && (
              <div style={{ fontSize: '0.73rem', color: 'var(--warning)', fontWeight: 600, marginTop: '0.2rem', lineHeight: 1.35 }}>
                {r.historyCheck.message}
              </div>
            )}
            {r.historyCheck?.status === 'consistent' && r.student_id && (
              <div style={{ fontSize: '0.72rem', color: 'var(--success)', marginTop: '0.15rem' }}>
                Consistent with {r.historyCheck.sameIdCount} prior deposit{r.historyCheck.sameIdCount === 1 ? '' : 's'}
              </div>
            )}
            {r.suggestion && <div style={{ fontSize: '0.74rem', color: 'var(--primary)' }}>Suggested: {r.suggestion}</div>}
          </td>
          <td style={{ whiteSpace: 'nowrap', textAlign: 'right' }}>{r.currency} {money(r.amount)}</td>
          <td style={{ fontSize: '0.78rem', maxWidth: 300, color: 'var(--text-secondary)' }}>
            {r.description || '-'}
            {r.changes.length > 0 && <Changes row={r} />}
          </td>
          <td><span className={`badge ${r.id_status === 'Valid' ? 'valid' : 'missing'}`}>{r.id_status || 'Missing ID'}</span></td>
        </tr>
      ))}
    </tbody>
  </table>
);

const ExcludedTable: React.FC<{ rows: BmExcludedRow[] }> = ({ rows }) => (
  <table className="data-table" style={{ minWidth: '100%', margin: 0 }}>
    <thead>
      <tr>
        <th>Value Date</th>
        <th>Ref / Code</th>
        <th>Event</th>
        <th style={{ textAlign: 'right' }}>Credit</th>
        <th style={{ textAlign: 'right' }}>Debit</th>
        <th>Description</th>
        <th>Why Excluded</th>
      </tr>
    </thead>
    <tbody>
      {rows.length === 0 && (
        <tr><td colSpan={7} style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '1.5rem' }}>No excluded rows in this statement.</td></tr>
      )}
      {rows.map((r, i) => (
        <tr key={i}>
          <td style={{ whiteSpace: 'nowrap' }}>{r.value_date || r.transaction_date || '-'}</td>
          <td style={{ fontFamily: 'monospace', fontSize: '0.78rem' }}>{r.external_ref || r.transaction_ref || '-'} {r.transaction_code}</td>
          <td>{r.event}</td>
          <td style={{ textAlign: 'right' }}>{r.credit > 0 ? money(r.credit) : '-'}</td>
          <td style={{ textAlign: 'right', color: 'var(--danger)' }}>{r.debit > 0 ? money(r.debit) : '-'}</td>
          <td style={{ fontSize: '0.78rem', maxWidth: 280 }}>{r.description}</td>
          <td><Pill color="var(--warning)" bg="var(--warning-bg)">{r.exclude_reason || 'Excluded'}</Pill></td>
        </tr>
      ))}
    </tbody>
  </table>
);

/** Preview of a Banque Misr statement: what saving it would add or change. */
export const BmImportPreview: React.FC<BmImportPreviewProps> = (p) => {
  const [tab, setTab] = useState<'deposits' | 'excluded'>('deposits');
  const [confirmed, setConfirmed] = useState<Set<string>>(new Set());
  const { errors, warnings, passed } = p.integrity;
  const changedRefs = p.rows.filter(r => r.action === 'changed').map(r => r.reference_number);
  const confirmedChangedCount = changedRefs.filter(ref => confirmed.has(ref)).length;
  const total = p.rows.reduce((sum, r) => sum + r.amount, 0);

  const toggle = (refs: string[], on: boolean) => {
    const next = new Set(confirmed);
    refs.forEach(ref => (on ? next.add(ref) : next.delete(ref)));
    setConfirmed(next);
    p.onConfirmedChange([...next]);
  };

  return (
    <MotionConfig reducedMotion="user">
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
        <div id="foreign-import-meta-banner" style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.75rem', padding: '0.75rem 1rem', background: 'var(--primary-soft)', border: '1px solid var(--primary-border)', borderRadius: 8, fontSize: '0.82rem' }}>
          <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap' }}>
            <span><strong>Account:</strong> {p.account || 'Banque Misr'}</span>
            <span><strong>Currency:</strong> {p.currency}</span>
            <span><strong>Bank:</strong> {p.bank}</span>
            {p.period && <span><strong>Period:</strong> {p.period}</span>}
          </div>
          <div style={{ display: 'flex', gap: '0.85rem', flexWrap: 'wrap' }}>
            <span>Exact ID: <strong>{p.matchCounts.exact}</strong></span>
            <span>Name Matched: <strong>{p.matchCounts.byName}</strong></span>
            <span>Missing ID: <strong>{p.matchCounts.missing}</strong></span>
          </div>
        </div>

        <div id="foreign-import-integrity" style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
          {errors.length > 0 && <Notice color="var(--danger)" bg="var(--danger-bg)" title={`Import blocked: ${errors.length} problem(s)`} items={errors} />}
          {warnings.length > 0 && <Notice color="var(--warning)" bg="var(--warning-bg)" title={`Check before importing: ${warnings.length} warning(s)`} items={warnings} />}
          {errors.length === 0 && passed.length > 0 && <Notice color="var(--success)" bg="var(--success-bg)" title="Statement checks passed" items={passed} />}
        </div>

        <div id="foreign-import-plan" style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center', fontSize: '0.84rem' }}>
          <Pill {...STATUS.new}>{p.counts.new} new</Pill>
          <Pill {...STATUS.same}>{p.counts.same} already there</Pill>
          {p.counts.fill > 0 && <Pill {...STATUS.new}>{p.counts.fill} get their missing student</Pill>}
          {p.counts.changed > 0 && <Pill {...STATUS.changed}>{p.counts.changed} changed</Pill>}
          {p.counts.kept > 0 && <Pill {...STATUS.kept}>{p.counts.kept} differ but are locked</Pill>}
          {changedRefs.length > 0 && (
            <>
              <motion.span
                key={confirmedChangedCount}
                className="badge"
                initial={{ scale: 0.92, opacity: 0.7 }}
                animate={{ scale: 1, opacity: 1 }}
                transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                style={{
                  color: confirmedChangedCount > 0 ? 'var(--primary)' : 'var(--text-muted)',
                  background: confirmedChangedCount > 0 ? 'var(--primary-soft)' : 'var(--bg-subtle)',
                  border: `1px solid ${confirmedChangedCount > 0 ? 'var(--primary-border)' : 'var(--border-color)'}`,
                  whiteSpace: 'nowrap'
                }}
              >
                {confirmedChangedCount} of {changedRefs.length} approved
              </motion.span>
              <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  id="bm-import-confirm-all"
                  checked={changedRefs.every(ref => confirmed.has(ref))}
                  onChange={e => toggle(changedRefs, e.target.checked)}
                />
                Update all changed deposits. Unticked ones keep their saved values.
              </label>
            </>
          )}
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
          <div className="bm-preview-tabs" role="tablist" aria-label="Import preview tables">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'deposits'}
              className={`bm-preview-tab-btn${tab === 'deposits' ? ' is-active' : ''}`}
              onClick={() => setTab('deposits')}
            >
              {tab === 'deposits' && (
                <motion.span
                  layoutId="bm-preview-tab-pill"
                  className="bm-preview-tab-pill"
                  transition={{ type: 'spring', visualDuration: 0.25, bounce: 0.14 }}
                />
              )}
              Student Deposits ({p.rows.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'excluded'}
              className={`bm-preview-tab-btn${tab === 'excluded' ? ' is-active' : ''}`}
              onClick={() => setTab('excluded')}
            >
              {tab === 'excluded' && (
                <motion.span
                  layoutId="bm-preview-tab-pill"
                  className="bm-preview-tab-pill"
                  transition={{ type: 'spring', visualDuration: 0.25, bounce: 0.14 }}
                />
              )}
              Excluded Reversals &amp; Bank Ops ({p.excluded.length})
            </button>
          </div>
          <span style={{ fontSize: '0.84rem', fontWeight: 600, color: 'var(--primary)' }}>Total Student Deposits: {p.currency} {money(total)}</span>
        </div>

        <div className="table-container" style={{ maxHeight: 340, overflowY: 'auto', margin: 0 }}>
          <AnimatePresence mode="wait">
            <motion.div
              key={tab}
              initial={{ opacity: 0, y: 5 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
            >
              {tab === 'deposits'
                ? <DepositsTable rows={p.rows} confirmed={confirmed} toggle={toggle} />
                : <ExcludedTable rows={p.excluded} />}
            </motion.div>
          </AnimatePresence>
        </div>
      </div>
    </MotionConfig>
  );
};
