// Made-up data for the full-workflow browser test. The login exists only in the test's own database.
export const TEST_USER = { email: 'e2e-admin@example.test', password: 'e2e-only-Passw0rd' };

const HEADER = ['Balance After Txn', 'Credit', 'Debit', 'Transaction Date/Time', 'Value Date', 'Description', 'Instrument Code',
  'External Reference Number', 'Transaction Code', 'Transaction Reference', 'Event', 'Executed Branch Code', 'Executed Branch Name'];

/**
 * A Banque Misr statement as a CSV file for Playwright's setInputFiles.
 * deposits: [{ ref, amount, date, text }]; the balances always add up.
 */
export function statementFile({ name, from, to, opening, deposits }) {
  let balance = opening;
  const rows = deposits.map(({ ref, amount, date, text }) => {
    balance += amount;
    return [balance.toFixed(2), amount.toFixed(2), '0', `${date} 10:00:00`, date, `Cash Deposit | ${text} - `, '', ref, 'CHF', `${ref}T`, 'INIT', '515', 'Branch'];
  });
  const grid = [
    ['STATEMENT OF ACCOUNT'],
    ['', '', 'Customer Name:', 'Test University', '', 'Currency:', 'USD', '', 'Date From:', from],
    ['', '', 'Branch Number:', '770', '', 'Opening Balance:', opening.toFixed(2), '', 'Date To:', to],
    ['', '', 'Account Number:', '7700120000000999'],
    HEADER,
    ...rows
  ];
  return { name, mimeType: 'text/csv', buffer: Buffer.from(grid.map(r => r.map(c => `"${c}"`).join(',')).join('\n'), 'utf8') };
}
