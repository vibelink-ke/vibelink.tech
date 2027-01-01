import React, { useEffect, useMemo, useState } from 'react';
import { color, font, kes } from '../../theme/tokens';
import { api } from '../../api/client';
import { Button, Field, Input, Modal } from '../../ui/primitives';

/**
 * Clear positive PPPoE balances, after looking at each one's billing first. A positive wallet is often money a
 * customer just paid, waiting for their next renewal, so every account is listed with its last payment, expiry and
 * package price, and anyone who paid recently starts unticked. Only the ticked ones are cleared, and the server
 * skips any account whose balance changed after this list was loaded (a payment that landed in the meantime).
 */
export default function ClearBalances({ open, onClose, onDone, money }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');
  const [recentDays, setRecentDays] = useState(7);
  const [picked, setPicked] = useState(new Set());
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState('');

  const daysAgo = (d) => (d ? Math.floor((Date.now() - new Date(d).getTime()) / 864e5) : null);
  const isRecent = (r, days) => r.last_paid_at && daysAgo(r.last_paid_at) < days;

  useEffect(() => {
    if (!open) return;
    setRows(null); setError(''); setReason(''); setQ('');
    api.positiveWallets()
      .then((d) => {
        setRows(d.rows ?? []);
        setPicked(new Set((d.rows ?? []).filter((r) => !isRecent(r, recentDays)).map((r) => r.account_code)));
      })
      .catch((e) => setError(e.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const applyRecent = (days) => {
    setRecentDays(days);
    if (rows) setPicked(new Set(rows.filter((r) => !isRecent(r, days)).map((r) => r.account_code)));
  };
  const toggle = (code) => setPicked((p) => { const n = new Set(p); if (n.has(code)) n.delete(code); else n.add(code); return n; });

  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (rows ?? []).filter((r) => !t || `${r.name} ${r.account_code}`.toLowerCase().includes(t));
  }, [rows, q]);
  const chosen = (rows ?? []).filter((r) => picked.has(r.account_code));
  const chosenTotal = chosen.reduce((a, r) => a + Number(r.balance), 0);
  const recentCount = (rows ?? []).filter((r) => isRecent(r, recentDays)).length;

  const submit = async () => {
    if (!chosen.length) { setError('Tick at least one client.'); return; }
    if (!reason.trim()) { setError('A reason is required.'); return; }
    if (!window.confirm(`Set the balance of ${chosen.length} client${chosen.length === 1 ? '' : 's'} (${money} ${kes(chosenTotal)} in total) to 0?\n\nThis cannot be undone. Each account's activity log keeps what it had.`)) return;
    setBusy(true); setError('');
    try {
      const r = await api.clearPositiveWallets({
        reason: reason.trim(),
        items: chosen.map((x) => ({ accountCode: x.account_code, balance: Number(x.balance) })),
      });
      onDone?.(r);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const th = { textAlign: 'left', fontSize: 11.5, color: color.muted, fontWeight: 600, padding: '6px 8px', borderBottom: `1px solid ${color.line}`, position: 'sticky', top: 0, background: '#fff' };
  const td = { fontSize: 12.5, padding: '7px 8px', borderBottom: `1px solid ${color.line}`, verticalAlign: 'top' };

  return (
    <Modal
      open={open}
      title="Clear positive balances"
      width={860}
      onClose={() => { if (!busy) onClose(); }}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="primary" onClick={submit} disabled={busy || !chosen.length}>
            {busy ? 'Clearing…' : `Clear ${chosen.length} (${money} ${kes(chosenTotal)})`}
          </Button>
        </>
      }
    >
      {error && <div style={{ fontSize: 12.5, color: color.rust, marginBottom: 10 }}>{error}</div>}
      {!rows && !error && <div style={{ fontSize: 13, color: color.muted }}>Checking billing…</div>}
      {rows && !rows.length && <div style={{ fontSize: 13, color: color.muted }}>No PPPoE client has a positive balance.</div>}
      {rows && rows.length > 0 && (
        <div style={{ display: 'grid', gap: 12 }}>
          <div style={{ fontSize: 12.5, color: color.inkSoft }}>
            A positive balance is often money a client has just paid, held for their next renewal. Check each one before clearing.
            Clients who paid in the last
            <input type="number" min={0} value={recentDays} onChange={(e) => applyRecent(Math.max(0, Number(e.target.value) || 0))}
              style={{ width: 52, margin: '0 6px', padding: '2px 6px' }} />
            days start unticked ({recentCount} of {rows.length}).
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name or account" style={{ maxWidth: 240 }} />
            <Button size="sm" onClick={() => setPicked(new Set(rows.map((r) => r.account_code)))}>Tick all {rows.length}</Button>
            <Button size="sm" onClick={() => setPicked(new Set())}>Untick all</Button>
            <Button size="sm" onClick={() => applyRecent(recentDays)}>Leave out recent payers</Button>
          </div>
          <div style={{ maxHeight: 360, overflow: 'auto', border: `1px solid ${color.line}`, borderRadius: 8 }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr>
                  <th style={th}></th>
                  <th style={th}>Client</th>
                  <th style={{ ...th, textAlign: 'right' }}>Balance</th>
                  <th style={th}>Last payment</th>
                  <th style={th}>Expires</th>
                  <th style={{ ...th, textAlign: 'right' }}>Package</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => {
                  const ago = daysAgo(r.last_paid_at);
                  const recent = isRecent(r, recentDays);
                  const price = Number(r.price ?? 0);
                  const covers = price > 0 && Number(r.balance) >= price;
                  return (
                    <tr key={r.account_code} onClick={() => toggle(r.account_code)} style={{ cursor: 'pointer', background: recent ? 'rgba(214,158,46,.08)' : undefined }}>
                      <td style={td}><input type="checkbox" checked={picked.has(r.account_code)} readOnly /></td>
                      <td style={td}>
                        <div style={{ fontWeight: 600 }}>{r.name}</div>
                        <div style={{ fontFamily: font.mono, fontSize: 11.5, color: color.muted }}>{r.account_code}{r.lines > 1 ? ` · ${r.lines} lines` : ''}</div>
                      </td>
                      <td style={{ ...td, textAlign: 'right', fontFamily: font.mono, fontWeight: 700 }}>
                        {money} {kes(r.balance)}
                        {covers && <div style={{ fontFamily: 'inherit', fontSize: 11, color: color.rust, fontWeight: 600 }}>covers next renewal</div>}
                      </td>
                      <td style={td}>
                        {r.last_paid_at ? (
                          <>
                            <div>{money} {kes(r.last_paid_amount)} · {new Date(r.last_paid_at).toLocaleDateString('en-KE', { day: 'numeric', month: 'short' })}</div>
                            <div style={{ fontSize: 11.5, color: recent ? color.rust : color.muted, fontWeight: recent ? 600 : 400 }}>
                              {ago === 0 ? 'today' : ago === 1 ? 'yesterday' : `${ago} days ago`}
                            </div>
                          </>
                        ) : <span style={{ color: color.muted }}>none on record</span>}
                      </td>
                      <td style={td}>
                        {r.expires_at ? new Date(r.expires_at).toLocaleDateString('en-KE', { day: 'numeric', month: 'short', year: 'numeric' }) : '—'}
                        {r.status && <div style={{ fontSize: 11.5, color: color.muted }}>{r.status}</div>}
                      </td>
                      <td style={{ ...td, textAlign: 'right', fontFamily: font.mono }}>{price > 0 ? `${money} ${kes(price)}` : '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <Field label="Reason" hint="Recorded on each account's activity log">
            <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Clearing balances carried over from the old system" />
          </Field>
        </div>
      )}
    </Modal>
  );
}
