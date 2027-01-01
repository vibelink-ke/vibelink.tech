import React, { useEffect, useState } from 'react';
import { color, font, kes } from '../../theme/tokens';
import { api } from '../../api/client';
import { Button, Field, Input, Modal } from '../../ui/primitives';

const dayLabel = (d) => new Date(d).toLocaleDateString('en-KE', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });

/**
 * Extend one line's expiry, either free or paid for from the account's wallet. From the wallet, a day costs the
 * package price divided by the package's length in days (1,500 for 30 days is 50 a day). The wallet balance buys as
 * many whole days as it covers, unless fewer are asked for, and exactly that is taken off the wallet.
 */
export default function ExtendClient({ client, onClose, onDone, money }) {
  const [q, setQ] = useState(null);
  const [error, setError] = useState('');
  const [mode, setMode] = useState('free');
  const [days, setDays] = useState('7');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!client) return;
    setQ(null); setError(''); setMode('free'); setDays('7');
    api.extendQuote(client.id).then(setQ).catch((e) => setError(e.message));
  }, [client]);

  const walletOk = q && q.daily > 0 && q.affordableDays > 0;
  const n = Math.floor(Number(days));
  const validDays = Number.isFinite(n) && n >= 1 && n <= 366;
  const walletDays = mode === 'wallet' ? (days === '' ? q?.affordableDays ?? 0 : n) : n;
  const cost = mode === 'wallet' && q ? Math.round(walletDays * q.daily * 100) / 100 : 0;
  const tooMany = mode === 'wallet' && q && walletDays > q.affordableDays;
  const base = q ? new Date(Math.max(Date.now(), q.currentExpiry ? new Date(q.currentExpiry).getTime() : 0)) : null;
  const shownDays = mode === 'wallet' ? walletDays : n;
  const until = base && shownDays >= 1 ? new Date(base.getTime() + shownDays * 864e5) : null;
  const canSubmit = q && !busy && (mode === 'free' ? validDays : (walletOk && walletDays >= 1 && !tooMany && (days === '' || validDays)));

  const pickWallet = () => { setMode('wallet'); setDays(''); };
  const pickFree = () => { setMode('free'); setDays('7'); };

  const submit = async () => {
    setBusy(true); setError('');
    try {
      const r = await api.extendClient(client.id, { mode, days: mode === 'wallet' && days === '' ? null : n });
      onDone?.(r);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const choice = (active) => ({
    flex: 1, padding: '10px 12px', borderRadius: 10, cursor: 'pointer', textAlign: 'left',
    border: `1.5px solid ${active ? color.green : color.line}`, background: active ? 'rgba(20,120,80,.06)' : '#fff',
  });

  return (
    <Modal
      open={!!client}
      title={client ? `Extend ${client.name}` : 'Extend'}
      onClose={() => { if (!busy) onClose(); }}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="primary" onClick={submit} disabled={!canSubmit}>
            {busy ? 'Extending…' : mode === 'wallet' ? `Extend ${walletDays || 0} day${walletDays === 1 ? '' : 's'} for ${money} ${kes(cost)}` : `Extend ${validDays ? n : 0} day${n === 1 ? '' : 's'} free`}
          </Button>
        </>
      }
    >
      {error && <div style={{ fontSize: 12.5, color: color.rust, marginBottom: 10 }}>{error}</div>}
      {!q && !error && <div style={{ fontSize: 13, color: color.muted }}>Loading…</div>}
      {q && (
        <div style={{ display: 'grid', gap: 14 }}>
          <div style={{ fontSize: 12.5, color: color.inkSoft }}>
            {q.currentExpiry
              ? <>Expires <b>{dayLabel(q.currentExpiry)}</b>{new Date(q.currentExpiry) < new Date() ? ' (already passed: days count from today)' : ''}.</>
              : 'No expiry set: days count from today.'}
          </div>
          <div style={{ display: 'flex', gap: 10 }}>
            <div onClick={pickFree} style={choice(mode === 'free')}>
              <div style={{ fontWeight: 700, fontSize: 13.5 }}>Free</div>
              <div style={{ fontSize: 12, color: color.muted }}>Add days at no charge</div>
            </div>
            <div onClick={pickWallet} style={choice(mode === 'wallet')}>
              <div style={{ fontWeight: 700, fontSize: 13.5 }}>From wallet</div>
              <div style={{ fontSize: 12, color: color.muted }}>Wallet {money} {kes(q.balance)}</div>
            </div>
          </div>

          {mode === 'free' && (
            <Field label="Days to add">
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <Input type="number" min={1} max={366} value={days} onChange={(e) => setDays(e.target.value)} style={{ maxWidth: 110 }} autoFocus />
                {[1, 3, 7, 30].map((d) => <Button key={d} size="sm" onClick={() => setDays(String(d))}>{d}d</Button>)}
              </div>
            </Field>
          )}

          {mode === 'wallet' && (
            <div style={{ display: 'grid', gap: 10 }}>
              <div style={{ fontSize: 12.5, background: color.paper ?? '#f7f7f5', border: `1px solid ${color.line}`, borderRadius: 10, padding: '10px 12px', lineHeight: 1.7 }}>
                {q.daily > 0 ? (
                  <>
                    Package <b>{q.planTitle ?? '—'}</b>: {money} {kes(q.price)} for {q.periodDays % 1 === 0 ? q.periodDays : q.periodDays.toFixed(2)} day{q.periodDays === 1 ? '' : 's'}
                    {' '}= <b style={{ fontFamily: font.mono }}>{money} {kes(q.daily)}</b> a day.
                    <br />
                    Wallet <b style={{ fontFamily: font.mono }}>{money} {kes(q.balance)}</b> covers <b>{q.affordableDays} day{q.affordableDays === 1 ? '' : 's'}</b>.
                  </>
                ) : <span style={{ color: color.rust }}>This client has no package price, so days cannot be charged to the wallet.</span>}
              </div>
              {q.daily > 0 && !walletOk && (
                <div style={{ fontSize: 12.5, color: color.rust }}>The wallet does not cover a single day ({money} {kes(q.daily)}).</div>
              )}
              {walletOk && (
                <Field label="Days to add" hint={`Leave empty to use the whole wallet (${q.affordableDays} days)`}>
                  <Input type="number" min={1} max={q.affordableDays} value={days} placeholder={String(q.affordableDays)}
                    onChange={(e) => setDays(e.target.value)} style={{ maxWidth: 110 }} autoFocus />
                </Field>
              )}
              {walletOk && tooMany && <div style={{ fontSize: 12.5, color: color.rust }}>The wallet covers at most {q.affordableDays} days.</div>}
              {walletOk && !tooMany && walletDays >= 1 && (
                <div style={{ fontSize: 12.5 }}>
                  Takes <b style={{ fontFamily: font.mono }}>{money} {kes(cost)}</b> from the wallet, leaving <b style={{ fontFamily: font.mono }}>{money} {kes(q.balance - cost)}</b>.
                </div>
              )}
            </div>
          )}

          {until && (mode === 'free' ? validDays : walletOk && !tooMany) && (
            <div style={{ fontSize: 13 }}>New expiry: <b>{dayLabel(until)}</b></div>
          )}
        </div>
      )}
    </Modal>
  );
}
