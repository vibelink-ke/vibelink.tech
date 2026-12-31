import React, { useEffect, useState } from 'react';
import { color } from '../theme/tokens';
import { useStore } from '../state/store';
import { api } from '../api/client';
import { Badge, Button, Card, Field, Input, Table, Toggle } from '../ui/primitives';

const when = (d) => (d ? new Date(d).toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' }) : 'not yet');

/**
 * Platform console: tell tenants on the platform SMS gateway when their SMS balance is low (backend/src/sms-low-alert.js).
 * The switch and threshold for the hourly check, who is low right now, and "Send now" for one or all of them.
 */
export default function SmsLowAlert() {
  const store = useStore();
  const [data, setData] = useState(null);
  const [threshold, setThreshold] = useState('100');
  const [busy, setBusy] = useState(false);
  const [sendingId, setSendingId] = useState(null);

  const load = () => api.smsLowAlert()
    .then((r) => { setData(r); setThreshold(String(r.threshold)); })
    .catch((e) => setData({ error: e.message }));
  useEffect(() => { load(); }, []);

  const save = async (enabled) => {
    const n = Math.round(Number(threshold));
    if (!(n >= 1)) return store.toast('Enter a threshold of 1 or more messages');
    setBusy(true);
    try {
      await api.setSmsLowAlert({ enabled, threshold: n });
      store.toast(enabled ? `Low balance alerts on: tenants at ${n} messages or fewer are told` : 'Low balance alerts off');
      await load();
    } catch (e) { store.toast(e.message); } finally { setBusy(false); }
  };

  const send = async (tenant) => {
    const list = tenant ? [tenant] : data.low;
    if (!tenant && !window.confirm(`Send a low SMS balance alert to all ${list.length} tenant${list.length === 1 ? '' : 's'} now?`)) return;
    setSendingId(tenant?.id ?? 'all');
    try {
      const { sent } = await api.sendSmsLowAlert(list.map((t) => t.id));
      const ok = sent.filter((s) => s.sms || s.pushed).length;
      const noPhone = sent.filter((s) => !s.error && !s.phone).length;
      store.toast(`Alert sent to ${ok} of ${sent.length}${noPhone ? ` · ${noPhone} have no owner phone (notification only)` : ''}`);
      await load();
    } catch (e) { store.toast(e.message); } finally { setSendingId(null); }
  };

  if (!data) return null;
  if (data.error) return <Card title="Low SMS balance alerts"><span style={{ fontSize: 13, color: color.rust }}>{data.error}</span></Card>;

  return (
    <Card
      title="Low SMS balance alerts"
      subtitle="Tell tenants who send through your SMS gateway when their balance runs low. Sent on your gateway, free to them, so it arrives even at 0 credits"
      actions={data.low.length > 0 ? <Button variant="primary" onClick={() => send(null)} disabled={!!sendingId || !data.ready}>{sendingId === 'all' ? 'Sending…' : `Send to all ${data.low.length} now`}</Button> : undefined}
    >
      {!data.ready ? (
        <div style={{ fontSize: 13, color: color.rust }}>This server's database is missing the low-balance alert columns. Run the SQL for it, then reload.</div>
      ) : (
        <>
          <Toggle
            checked={data.enabled}
            onChange={(on) => save(on)}
            label="Send automatically"
            detail="Checked every hour. A tenant is told when they reach the threshold, again every 3 days while still low, and straight away when they run out. Topping up resets it."
          />
          <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', maxWidth: 360, marginBottom: 12 }}>
            <Field label="Alert at (messages left or fewer)">
              <Input type="number" min="1" value={threshold} onChange={(e) => setThreshold(e.target.value)} />
            </Field>
            <Button onClick={() => save(data.enabled)} disabled={busy || String(data.threshold) === String(threshold)}>Save</Button>
          </div>
          <Table
            rows={data.low}
            rowKey={(t) => t.id}
            empty={`No tenant on your gateway is at ${data.threshold} messages or fewer`}
            columns={[
              { key: 'name', label: 'Tenant', render: (t) => <span>{t.name} <span style={{ color: color.muted, fontSize: 11.5 }}>{t.subdomain}</span></span> },
              { key: 'balance', label: 'Messages left', render: (t) => (Number(t.balance) <= 0 ? <Badge tone="suspended">run out</Badge> : t.balance) },
              { key: 'alerted_at', label: 'Last told', render: (t) => when(t.alerted_at) },
              {
                key: 'send', label: '',
                render: (t) => <Button size="sm" onClick={() => send(t)} disabled={!!sendingId}>{sendingId === t.id ? 'Sending…' : 'Send now'}</Button>,
              },
            ]}
          />
        </>
      )}
    </Card>
  );
}
