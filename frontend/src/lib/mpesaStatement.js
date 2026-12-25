/**
 * Read an M-Pesa organisation statement exported as CSV (M-Pesa org portal → Statement → Export → CSV) into the
 * customer payments it contains, ready for /api/payments/import-statement.
 *
 * The export has a few lines about the organisation and the period before the table, so the header row is found by
 * its "Receipt No." column rather than assumed to be the first line. Only money paid in by customers is kept:
 * Pay Bill (typed or STK) and Buy Goods payments that completed. Charges, transfers between the paybill's own
 * accounts and reversals are left out.
 */

/** CSV text into arrays of cells (quoted fields, embedded commas and newlines handled). */
export function csvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
      continue;
    }
    if (c === '"') { quoted = true; continue; }
    if (c === ',') { row.push(field); field = ''; continue; }
    if (c === '\r') continue;
    if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue; }
    field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.map((r) => r.map((v) => v.trim()));
}

const norm = (h) => String(h ?? '').toLowerCase().replace(/[^a-z/]/g, '');
const money = (v) => Number(String(v ?? '').replace(/[^0-9.\-]/g, '')) || 0;

export function readStatement(text) {
  const rows = csvRows(String(text ?? '').replace(/^\uFEFF/, ''));
  const headAt = rows.findIndex((r) => r.some((c) => norm(c).startsWith('receiptno')));
  if (headAt < 0) return { error: 'This does not look like an M-Pesa statement: no "Receipt No." column was found. Export the statement as CSV from the M-Pesa org portal.' };
  const head = rows[headAt].map(norm);
  const col = (...names) => head.findIndex((h) => names.some((n) => h.startsWith(n)));
  const at = {
    receipt: col('receiptno'),
    completed: col('completiontime', 'completedtime', 'transactiontime', 'initiationtime'),
    details: col('details', 'description'),
    status: col('transactionstatus', 'status'),
    paidIn: col('paidin', 'credit'),
    account: col('a/cno', 'acno', 'accountno', 'accountnumber', 'billrefnumber'),
    other: col('otherpartyinfo', 'oppositepartyinfo', 'otherparty', 'oppositeparty'),
  };
  if (at.paidIn < 0) return { error: 'The statement has no "Paid In" column.' };

  const out = [];
  let skipped = 0;
  for (const r of rows.slice(headAt + 1)) {
    const receipt = String(r[at.receipt] ?? '').toUpperCase();
    if (!/^[A-Z0-9]{10}$/.test(receipt)) continue;
    const amount = money(r[at.paidIn]);
    const details = at.details >= 0 ? r[at.details] ?? '' : '';
    const status = at.status >= 0 ? r[at.status] ?? '' : '';
    const customer = !details || (/pay ?bill|merchant|buy goods|customer|c2b/i.test(details) && !/reversal|transfer|charge|settle/i.test(details));
    if (!(amount > 0) || (status && !/complet/i.test(status)) || !customer) { skipped++; continue; }

    let account = at.account >= 0 ? r[at.account] ?? '' : '';
    if (!account) account = (/\bAcc(?:ount)?\.?\s*(?:No\.?)?\s*[:\-]?\s*(.+?)\s*$/i.exec(details)?.[1] ?? '').slice(0, 40);
    // "254712345678 - JOHN DOE"; newer statements mask the number ("2547****678"), which is no use for matching.
    const other = at.other >= 0 ? r[at.other] ?? '' : (/from\s+(.+?)(?:\s+Acc\.|$)/i.exec(details)?.[1] ?? '');
    const m = /^\s*([0-9*]{9,13})\s*-\s*(.+?)\s*$/.exec(other);
    const phone = m && !m[1].includes('*') ? m[1] : null;
    const name = m ? m[2] : null;
    out.push({ receipt, amount, account: account || null, phone, name, completed: at.completed >= 0 ? r[at.completed] ?? null : null, details: details.slice(0, 160) });
  }
  return { rows: out, skipped, total: out.reduce((n, x) => n + x.amount, 0) };
}
