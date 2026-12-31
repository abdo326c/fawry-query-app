import React from 'react';
import { motion, MotionConfig } from 'motion/react';

export interface BmImportStatement {
  id: number;
  account_number: string | null;
  currency: string | null;
  date_from: string | null;
  date_to: string | null;
  opening_balance: number | null;
  closing_balance: number | null;
}

export interface BmImportRecord {
  import_id: string;
  created_at: string;
  user_email: string;
  file_names: string;
  status: 'active' | 'undone';
  added_count: number;
  updated_count: number;
  same_count: number;
  kept_count: number;
  undone_at: string | null;
  undone_by: string | null;
  statements: BmImportStatement[];
}

export interface BmImportHistoryProps {
  imports: BmImportRecord[] | null;
  error: string;
  canUndo: boolean;
  busyId: string;
  onUndo: (importId: string) => void;
}

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '');
const money = (n: number | null) => (n === null ? 'not read' : Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

/** Past Banque Misr statement imports, with Undo for admins. */
export const BmImportHistory: React.FC<BmImportHistoryProps> = ({ imports, error, canUndo, busyId, onUndo }) => {
  if (error) return <p role="alert" style={{ color: 'var(--danger)' }}>{error}</p>;
  if (!imports) return <p style={{ color: 'var(--text-muted)' }}>Loading...</p>;
  if (imports.length === 0) return <p style={{ color: 'var(--text-muted)' }}>No statements have been imported since import history was added.</p>;
  return (
    <MotionConfig reducedMotion="user">
      <div className="table-container" style={{ margin: 0 }}>
        <table className="data-table" style={{ minWidth: '100%', margin: 0 }}>
          <thead>
            <tr><th>Imported</th><th>Statement</th><th>Result</th><th>Status</th></tr>
          </thead>
          <tbody>
            {imports.map((i, idx) => (
              <motion.tr
                key={i.import_id}
                data-import-id={i.import_id}
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.22, delay: Math.min(idx * 0.02, 0.24), ease: [0.16, 1, 0.3, 1] }}
              >
                <td>{when(i.created_at)}<div style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>{i.user_email}</div></td>
                <td style={{ whiteSpace: 'normal' }}>
                  <strong>{i.file_names}</strong>
                  {i.statements.map(s => (
                    <div key={s.id} style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>
                      …{String(s.account_number || '').slice(-4)} · {s.date_from || '?'} → {s.date_to || '?'} · opening {money(s.opening_balance)} · closing {money(s.closing_balance)}
                    </div>
                  ))}
                </td>
                <td>
                  {i.added_count} new, {i.updated_count} updated, {i.same_count} already there
                  {i.kept_count > 0 && `, ${i.kept_count} differences not applied`}
                </td>
                <td>
                  {i.status === 'undone'
                    ? <span style={{ color: 'var(--text-muted)' }}>Undone {when(i.undone_at)} by {i.undone_by}</span>
                    : canUndo && i.added_count + i.updated_count > 0
                      ? (
                        <button type="button" className="btn btn-outline btn-sm" disabled={busyId !== ''} onClick={() => onUndo(i.import_id)}>
                          {busyId === i.import_id ? 'Working...' : 'Undo import'}
                        </button>
                      )
                      : 'Saved'}
                </td>
              </motion.tr>
            ))}
          </tbody>
        </table>
      </div>
    </MotionConfig>
  );
};
