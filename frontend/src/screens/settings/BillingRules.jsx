import React, { useEffect, useState } from 'react';
import { color } from '../../theme/tokens';
import { useStore } from '../../state/store';
import { api } from '../../api/client';
import { Button, Card, Field, Input, Select } from '../../ui/primitives';

/**
 * Settings → Billing: VAT and the KRA PIN printed on invoices, and the optional late-payment fee (backend billing-extras.js).
 */
export default function BillingRules() {
  const store = useStore();
  const canEdit = !!store.session?.perms?.['settings.edit'];
  const [s, setS] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => { api.billingSettings().then(setS).catch((e) => store.toast(e.message)); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async () => {
    setBusy(true);
    try {
      setS(await api.saveBillingSettings(s));
      store.toast('Billing settings saved');
    } catch (e) {
      store.toast(`Could not save: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  if (!s) return <Card title="Billing"><span style={{ color: color.muted }}>Loading…</span></Card>;
  const lf = s.lateFee;
  const setLf = (k) => (e) => setS((x) => ({ ...x, lateFee: { ...x.lateFee, [k]: e.target.value } }));

  return (
    <>
      <Card title="Tax" subtitle="Your prices already include VAT, so this never changes what a customer pays. Invoices show the VAT inside the amount.">
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
          <Field label="VAT rate (%)" hint="16 in Kenya. 0 turns VAT off.">
            <Input type="number" min={0} max={30} value={s.vatPct} disabled={!canEdit} onChange={(e) => setS((x) => ({ ...x, vatPct: e.target.value }))} />
          </Field>
          <Field label="KRA PIN" hint="Printed on every invoice. Needed for eTIMS.">
            <Input value={s.kraPin} disabled={!canEdit} placeholder="P051234567X" onChange={(e) => setS((x) => ({ ...x, kraPin: e.target.value }))} />
          </Field>
        </div>
        <span style={{ fontSize: 12, color: color.muted }}>A new rate applies to invoices raised from now on. Old invoices keep the rate they were raised with.</span>
      </Card>

      <Card title="Late payment fee" subtitle="Off unless you switch it on. An invoice still unpaid some days after it was due gets one fee, once.">
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
          <Field label="Late fee">
            <Select
              value={lf.enabled ? 'on' : 'off'}
              disabled={!canEdit}
              onChange={(e) => setS((x) => ({ ...x, lateFee: { ...x.lateFee, enabled: e.target.value === 'on' } }))}
              options={[{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }]}
            />
          </Field>
          <Field label="Type">
            <Select value={lf.type} disabled={!canEdit} onChange={setLf('type')} options={[{ value: 'fixed', label: 'Fixed amount' }, { value: 'percent', label: '% of what is owed' }]} />
          </Field>
          <Field label={lf.type === 'percent' ? 'Percent' : 'Amount'}>
            <Input type="number" min={0} value={lf.amount} disabled={!canEdit} onChange={setLf('amount')} />
          </Field>
          <Field label="Days after the due date">
            <Input type="number" min={1} max={90} value={lf.afterDays} disabled={!canEdit} onChange={setLf('afterDays')} />
          </Field>
        </div>
        <span style={{ fontSize: 12, color: color.muted }}>
          The fee is its own invoice. The customer's next payment clears it before it buys more time, the same as an installation fee.
        </span>
      </Card>

      {canEdit && (
        <div>
          <Button variant="primary" onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Save billing settings'}</Button>
        </div>
      )}
    </>
  );
}
