import React, { useEffect, useState } from 'react';
import { api } from '../api/client';
import { color, font } from '../theme/tokens';
import { useStore } from '../state/store';
import { Badge, Button, Card, Field, Input, Select } from '../ui/primitives';

/**
 * Licence pricing per country (admin console). Each ISP is billed in its own country's currency at that country's
 * rates; a country nobody has priced yet uses Kenya's numbers read in its own currency, and is marked "not set".
 * New ISPs start on their country's rates; existing ones keep theirs unless "also move existing ISPs" is ticked.
 *
 * Below the table: how each country pays (M-Pesa, or the platform's Flutterwave / Paystack gateway set up under
 * Payment gateways), and a form to record a licence payment that came by bank transfer or cash.
 */

const FIELDS = [
  ['pppoeRate', 'Per PPPoE customer'], ['hotspotPct', 'Hotspot %'],
  ['tier1UpTo', 'Band 1 below'], ['tier1Fee', 'Band 1 fee'], ['tier2UpTo', 'Band 2 up to'], ['tier2Fee', 'Band 2 fee'],
  ['tier3Fee', 'Above band 2'], ['activation', 'Activation'],
];

const PAY_LABEL = { mpesa: 'M-Pesa', flutterwave: 'Flutterwave', paystack: 'Paystack' };

function Row({ row, onSaved }) {
  const store = useStore();
  const [v, setV] = useState(() => Object.fromEntries(FIELDS.map(([k]) => [k, String(row[k] ?? '')])));
  const [move, setMove] = useState(false);
  const [busy, setBusy] = useState(false);
  const dirty = FIELDS.some(([k]) => String(row[k] ?? '') !== v[k]) || !row.set;
  const save = async () => {
    setBusy(true);
    try {
      const body = Object.fromEntries(FIELDS.map(([k]) => [k, Number(v[k])]));
      const r = await api.saveCountryPrice(row.country, { ...body, currency: row.currency, applyToExisting: move });
      store.toast(`${row.name} saved${r.moved ? ` — ${r.moved} existing ISP${r.moved === 1 ? '' : 's'} moved to these rates` : ''}`);
      setMove(false);
      onSaved();
    } catch (e) {
      store.toast(`${row.name}: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };
  const td = { padding: '8px 6px', borderBottom: `1px solid ${color.line}`, verticalAlign: 'top' };
  return (
    <tr>
      <td style={{ ...td, minWidth: 150 }}>
        <div style={{ fontWeight: 600 }}>{row.name}</div>
        <div style={{ fontSize: 12, color: color.muted }}>{row.currency} · {row.tenants} ISP{row.tenants === 1 ? '' : 's'}</div>
        <div style={{ marginTop: 4, display: 'flex', gap: 4, flexWrap: 'wrap' }}>
          {!row.set && <Badge tone="pending">not set</Badge>}
          {row.payWith ? <Badge tone="up">{PAY_LABEL[row.payWith] ?? row.payWith}</Badge> : <Badge tone="failed">pays by hand</Badge>}
        </div>
      </td>
      {FIELDS.map(([k]) => (
        <td key={k} style={td}>
          <Input type="number" min="0" value={v[k]} onChange={(e) => setV((x) => ({ ...x, [k]: e.target.value }))}
                 style={{ width: 92, fontFamily: font.mono, fontSize: 12.5 }} />
        </td>
      ))}
      <td style={{ ...td, whiteSpace: 'nowrap' }}>
        <Button size="sm" variant={dirty ? 'primary' : undefined} disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save'}</Button>
        {row.tenants > 0 && (
          <label style={{ display: 'flex', gap: 5, alignItems: 'center', fontSize: 11.5, color: color.muted, marginTop: 6, cursor: 'pointer' }}>
            <input type="checkbox" checked={move} onChange={(e) => setMove(e.target.checked)} /> also move existing ISPs
          </label>
        )}
      </td>
    </tr>
  );
}

/**
 * The one-off activation fee per country, on its own: what an ISP pays once when its free period ends. "Fill from Kenya"
 * converts the Kenya amount at the rates the defaults were set with (Dec 2026) and rounds it; every figure stays editable.
 * Saving keeps each country's other prices as they are. Applies to every ISP that has not paid its activation yet.
 */
const PER_KES = { UG: 32.96, TZ: 20.63, RW: 11.35, GH: 0.0917, NG: 10.63, ZM: 0.163, ZA: 0.134, MW: 13.32, ET: 1.26, CM: 4.43, CI: 4.43, SN: 4.43 };
const roundNice = (n) => {
  if (n >= 10000) return Math.round(n / 1000) * 1000;
  if (n >= 1000) return Math.round(n / 100) * 100;
  if (n >= 100) return Math.round(n / 10) * 10;
  return Math.round(n);
};

function ActivationFees({ rows, onSaved }) {
  const store = useStore();
  const [v, setV] = useState(() => Object.fromEntries(rows.map((r) => [r.country, String(r.activation ?? '')])));
  const [busy, setBusy] = useState(false);
  const changed = rows.filter((r) => String(r.activation ?? '') !== v[r.country] && v[r.country] !== '');
  const fillFromKenya = () => {
    const kes = Number(v.KE);
    if (!(kes > 0)) return store.toast('Enter the Kenya amount first');
    setV((x) => ({ ...x, ...Object.fromEntries(Object.entries(PER_KES).filter(([c]) => c in x).map(([c, rate]) => [c, String(roundNice(kes * rate))])) }));
  };
  const save = async () => {
    const bad = changed.find((r) => !(Number(v[r.country]) >= 0));
    if (bad) return store.toast(`${bad.name}: enter a number`);
    setBusy(true);
    let done = 0;
    try {
      for (const r of changed) {
        const body = Object.fromEntries(FIELDS.map(([k]) => [k, Number(r[k])]));
        await api.saveCountryPrice(r.country, { ...body, activation: Number(v[r.country]), currency: r.currency, applyToExisting: false });
        done += 1;
      }
      store.toast(`Activation fee saved for ${done} countr${done === 1 ? 'y' : 'ies'}`);
      onSaved();
    } catch (e) {
      store.toast(`Saved ${done}; then: ${e.message}`);
      onSaved();
    } finally {
      setBusy(false);
    }
  };
  const sorted = rows.slice().sort((a, b) => (a.country === 'KE' ? -1 : b.country === 'KE' ? 1 : (b.tenants - a.tenants) || a.name.localeCompare(b.name)));
  return (
    <Card
      title="Activation fee"
      subtitle="Paid once by a new ISP when its free period ends, in its own currency. A change applies to every ISP that has not paid its activation yet."
      actions={(
        <div style={{ display: 'flex', gap: 8 }}>
          <Button onClick={fillFromKenya} disabled={busy}>Fill other countries from Kenya</Button>
          <Button variant="primary" onClick={save} disabled={busy || !changed.length}>{busy ? 'Saving…' : `Save${changed.length ? ` (${changed.length})` : ''}`}</Button>
        </div>
      )}
    >
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))', gap: 10 }}>
        {sorted.map((r) => (
          <Field key={r.country} label={`${r.name} (${String(r.currency).trim()})`} hint={r.tenants ? `${r.tenants} ISP${r.tenants === 1 ? '' : 's'}` : undefined}>
            <Input type="number" min="0" value={v[r.country] ?? ''} onChange={(e) => setV((x) => ({ ...x, [r.country]: e.target.value }))}
                   style={{ fontFamily: font.mono, borderColor: String(r.activation ?? '') !== v[r.country] ? color.green : undefined }} />
          </Field>
        ))}
      </div>
    </Card>
  );
}

function RecordPayment() {
  const store = useStore();
  const [tenants, setTenants] = useState([]);
  const [f, setF] = useState({ tenantId: '', amount: '', reference: '' });
  const [busy, setBusy] = useState(false);
  useEffect(() => { api.tenants().then((t) => setTenants((t ?? []).filter((x) => !x.deleted_at))).catch(() => {}); }, []);
  const chosen = tenants.find((t) => t.id === f.tenantId);
  const save = async () => {
    if (!window.confirm(`Record ${f.amount} ${chosen?.currency ?? ''} from ${chosen?.name ?? 'this ISP'} (reference ${f.reference})? It is credited to their licence straight away.`)) return;
    setBusy(true);
    try {
      await api.recordTenantPayment({ tenantId: f.tenantId, amount: Number(f.amount), reference: f.reference });
      store.toast(`Payment recorded for ${chosen?.name ?? 'the ISP'}`);
      setF({ tenantId: '', amount: '', reference: '' });
    } catch (e) {
      store.toast(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Record a payment by hand" subtitle="For a licence paid by bank transfer, cash or anything that does not confirm itself. It settles their statements and renews the licence like any other payment.">
      <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 2fr auto', gap: 10, alignItems: 'end' }}>
        <Field label="ISP">
          <Select value={f.tenantId} onChange={(e) => setF((x) => ({ ...x, tenantId: e.target.value }))}
                  options={[{ value: '', label: 'Choose…' }, ...tenants.map((t) => ({ value: t.id, label: `${t.name}${t.subdomain ? ` (${t.subdomain})` : ''}` }))]} />
        </Field>
        <Field label={`Amount${chosen?.currency ? ` (${String(chosen.currency).trim()})` : ''}`}>
          <Input type="number" min="0" value={f.amount} onChange={(e) => setF((x) => ({ ...x, amount: e.target.value }))} />
        </Field>
        <Field label="Reference" hint="The bank reference, or a short note. The same reference is never counted twice.">
          <Input value={f.reference} onChange={(e) => setF((x) => ({ ...x, reference: e.target.value }))} />
        </Field>
        <Button variant="primary" disabled={busy || !f.tenantId || !(Number(f.amount) > 0) || !f.reference.trim()} onClick={save}>
          {busy ? 'Recording…' : 'Record payment'}
        </Button>
      </div>
    </Card>
  );
}

export default function CountryPrices() {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(null);
  const load = () => api.countryPrices().then((r) => { setRows(r); setError(null); }).catch((e) => setError(e.message));
  useEffect(() => { load(); }, []);
  const th = { textAlign: 'left', fontSize: 11.5, fontWeight: 600, color: color.muted, padding: '6px', borderBottom: `1px solid ${color.line}`, whiteSpace: 'nowrap' };
  // Countries with ISPs or prices first, then the rest.
  const sorted = (rows ?? []).slice().sort((a, b) => (b.tenants - a.tenants) || (Number(b.set) - Number(a.set)) || a.name.localeCompare(b.name));
  return (
    <div style={{ display: 'grid', gap: 16 }}>
      {rows && <ActivationFees key={rows.map((r) => `${r.country}:${r.activation}`).join(',')} rows={rows} onSaved={load} />}
      <Card
        title="Licence pricing by country"
        subtitle="What ISPs pay you, in their own currency. Pay by use = per PPPoE customer + hotspot %; the flat tier is picked from what they collect in the month: below band 1, up to band 2, or above it. The activation fee is paid once when the free period ends."
      >
        {error && <div style={{ color: color.rust, fontSize: 13 }}>Could not load the prices: {error}</div>}
        {!rows && !error && <div style={{ color: color.muted, fontSize: 13 }}>Loading…</div>}
        {rows && (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ borderCollapse: 'collapse', width: '100%' }}>
              <thead>
                <tr>
                  <th style={th}>Country</th>
                  {FIELDS.map(([k, label]) => <th key={k} style={th}>{label}</th>)}
                  <th style={th} />
                </tr>
              </thead>
              <tbody>
                {sorted.map((r) => <Row key={`${r.country}-${r.updatedAt ?? ''}-${r.set}`} row={r} onSaved={load} />)}
              </tbody>
            </table>
          </div>
        )}
        <p style={{ fontSize: 12.5, color: color.muted, margin: '12px 0 0', lineHeight: 1.5 }}>
          <b>How ISPs pay:</b> Kenya by M-Pesa to the platform paybill. Elsewhere through your own Flutterwave or Paystack
          account: add it under <b>Payment gateways</b> with the country code it serves (UG, TZ…) or ALL. Flutterwave takes mobile money in
          Uganda, Tanzania, Rwanda, Ghana, Zambia and francophone West Africa; Paystack opens a card and bank checkout anywhere it operates.
          A country marked <i>pays by hand</i> has neither: record its payments below.
        </p>
      </Card>
      <RecordPayment />
    </div>
  );
}
