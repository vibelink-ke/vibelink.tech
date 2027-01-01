import React, { useEffect, useRef, useState } from 'react';
import { color, font, kes } from '../theme/tokens';
import { useStore } from '../state/store';
import { api } from '../api/client';
import { Badge, Button, Card, Empty, Field, Grid, Input, Screen, Select, Stat, Table } from '../ui/primitives';
import { downloadStatement } from '../lib/export';

const SALES_EMAIL = 'sales@vibelink.co.ke';
const STATUS_TONE = { open: 'pending', invoiced: 'default', paid: 'active', waived: 'default' };
const GAIN = '#0f7a5f';

const monthLabel = (key) =>
  new Date(`${key}-01T00:00:00Z`).toLocaleDateString('en-KE', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const dateLabel = (v) => (v
  ? new Date(String(v).slice(0, 10) + 'T00:00:00Z').toLocaleDateString('en-KE', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
  : '—');

function CopyBox({ label, value }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(value); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* shown on screen to copy by hand */ }
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <span style={{ fontSize: 11.5, fontWeight: 600, letterSpacing: '.05em', color: color.muted, textTransform: 'uppercase' }}>{label}</span>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <code style={{ fontFamily: font.mono, fontSize: 18, letterSpacing: '.04em', userSelect: 'all' }}>{value}</code>
        <span onClick={copy} style={{ color: color.green, fontSize: 12.5, fontWeight: 600, cursor: 'pointer' }}>{copied ? 'Copied' : 'Copy'}</span>
      </div>
    </div>
  );
}

/**
 * The tenant's own licence: whether it is running, what is owed for the
 * platform, and how to pay — an M-Pesa prompt sent to their own phone, or the
 * platform paybill with their reference. Stays reachable when the licence has
 * expired, which is when it matters most.
 *
 * Only this dashboard is affected by an expired licence. Customers, hotspot
 * visitors, payments and the network keep working, and this page says so.
 */
export default function Licence() {
  const store = useStore();
  const canPay = !!store.session?.perms?.['billing.pay'];
  const canView = !!store.session?.perms?.['billing.view'];
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [phone, setPhone] = useState('');
  const [amount, setAmount] = useState('');
  const [state, setState] = useState({ kind: 'idle' });   // idle | sending | waiting | done | failed
  // How this ISP chose to pay last time, kept on this device.
  const [method, setMethodState] = useState(() => localStorage.getItem('vibelink_licence_method') ?? '');
  const setMethod = (v) => { setMethodState(v); localStorage.setItem('vibelink_licence_method', v); };
  const cancelled = useRef(false);

  const load = async () => {
    try {
      const d = canView ? await api.billing() : await api.licence();
      setData(d);
      setAmount((a) => (a !== '' ? a : d.amountDue > 0 ? String(Math.round(d.amountDue)) : d.amountSuggested > 0 ? String(d.amountSuggested) : a));
      setError(null);
      window.dispatchEvent(new Event('vibelink:licence-changed'));
      // Paid up: leave the locked page and open the dashboard.
      if (!d.readOnly && store.session?.licenceExpired) window.location.assign('/');
      return d;
    } catch (e) {
      setError(e.message);
      return null;
    }
  };
  useEffect(() => {
    cancelled.current = false;
    load();
    return () => { cancelled.current = true; };
  }, []);   // eslint-disable-line react-hooks/exhaustive-deps

  const send = async () => {
    setState({ kind: 'sending' });
    try {
      const { checkoutId, redirectUrl, note } = await api.billingPay({ phone, amount: amount === '' ? undefined : Number(amount), method: chosen?.id });
      // Paystack and some Flutterwave methods finish on their own page: open it, and keep checking here meanwhile.
      if (redirectUrl) window.open(redirectUrl, '_blank', 'noopener');
      setState({ kind: 'waiting', note: note ?? null, redirectUrl: redirectUrl ?? null });
      for (let i = 0; i < 60 && !cancelled.current; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        const r = await api.billingPayStatus(checkoutId).catch(() => null);
        if (r?.status === 'success') {
          await new Promise((res) => setTimeout(res, 1500));   // the credit lands a moment after the result
          await load();
          setState({ kind: 'done' });
          store.toast('Payment received — thank you');
          return;
        }
        if (r?.status === 'failed' || r?.status === 'timeout') {
          setState({ kind: 'failed', message: r.message || 'The prompt was cancelled or timed out.' });
          return;
        }
      }
      if (!cancelled.current) setState({ kind: 'failed', message: 'No answer yet. If you approved it on your phone, it will appear here shortly.' });
    } catch (e) {
      setState({ kind: 'failed', message: e.message });
    }
  };

  if (error && !data) {
    return (
      <Screen title="Licence & billing">
        <Card><Empty>{error}</Empty></Card>
      </Screen>
    );
  }
  if (!data) return <Screen title="Licence & billing"><p style={{ color: color.muted }}>Loading…</p></Screen>;

  const expired = data.readOnly;
  if (!canView) {
    return (
      <Screen title="Licence">
        <Card>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <span style={{ fontSize: 20, fontWeight: 700, color: expired ? color.rust : GAIN }}>
              {expired ? (data.trialEnded ? 'The free trial has ended' : 'The licence has expired') : 'The licence is active'}
            </span>
            <span style={{ fontSize: 13.5, color: color.inkSoft }}>
              {expired
                ? 'The dashboard is locked until it is renewed. Please ask the account owner to renew it.'
                : 'Nothing to do here.'}
            </span>
          </div>
        </Card>
      </Screen>
    );
  }
  const busy = state.kind === 'sending' || state.kind === 'waiting';
  // The ISP's own currency, and how it pays: M-Pesa in Kenya, the platform's Flutterwave or Paystack elsewhere.
  const cur = data.currency ?? 'KES';
  const options = data.payOptions ?? [];
  const chosen = options.find((o) => o.id === method) ?? options[0] ?? null;
  const mpesa = (chosen?.provider ?? data.payWith ?? 'mpesa') === 'mpesa';

  return (
    <Screen
      title="Licence & billing"
      subtitle="Your licence, what is owed for the platform, and how to pay it."
    >
      <Card>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <span style={{ fontSize: 20, fontWeight: 700, color: expired ? color.rust : GAIN }}>
            {data.trialEnded
              ? 'Your free trial has ended'
              : expired
                ? `Licence expired${data.licenceEnds ? ` on ${dateLabel(data.licenceEnds)}` : ''}`
                : data.trial
                  ? `Free trial${data.daysLeft != null ? ` · ${data.daysLeft} day${data.daysLeft === 1 ? '' : 's'} left` : ''}`
                  : data.licenceEnds
                    ? `Active until ${dateLabel(data.licenceEnds)}${data.daysLeft != null ? ` · ${data.daysLeft} day${data.daysLeft === 1 ? '' : 's'} left` : ''}`
                    : 'Active'}
          </span>
          {expired ? null : data.trial ? (
            <span style={{ fontSize: 13.5, color: color.muted }}>
              Nothing is charged during the trial. When it ends the dashboard is locked until your account is activated.
            </span>
          ) : (
            <span style={{ fontSize: 13.5, color: color.muted }}>
              Each monthly statement you pay extends your licence by a month.
            </span>
          )}
          {expired && data.trialEnded && (
            <div style={{ marginTop: 4 }}>
              <a href={`mailto:${SALES_EMAIL}?subject=Help activating my account`} style={{ textDecoration: 'none' }}>
                <Button>Need help? Contact us</Button>
              </a>
            </div>
          )}
        </div>
      </Card>

      <Grid min={200} gap={14}>
        <Stat label={data.trialEnded ? 'Activation fee' : 'Due now'} value={`${cur} ${kes(data.amountDue)}`} tone={data.amountDue > 0 ? color.rust : undefined} />
        <Stat label="Credit on account" value={`${cur} ${kes(data.credit)}`} hint={data.prepaidMonths > 0 ? `${data.prepaidMonths} month${data.prepaidMonths === 1 ? '' : 's'} already added to your licence` : data.credit > 0 ? 'settles your next statement' : undefined} />
        <Stat label="Your reference" value={data.billingRef ?? '—'} />
      </Grid>

      {canPay && !data.trial && (
        <Grid min={320} gap={14}>
          <Card
            title={mpesa ? 'Pay with an M-Pesa prompt' : 'Pay with mobile money or card'}
            subtitle={mpesa
              ? 'We send a prompt to your phone — approve it with your PIN. Your licence updates as soon as it is paid.'
              : `Paid in ${cur}. We send a prompt to your phone, or open a secure payment page for card and bank. Your licence updates as soon as it is paid.`}
          >
            {data.canPrompt ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                {options.length > 1 && (
                  <Field label="Pay with" hint="Choose what suits you. We remember it on this device.">
                    <Select value={chosen?.id ?? ''} onChange={(e) => setMethod(e.target.value)} disabled={busy}
                      options={options.map((o) => ({ value: o.id, label: o.label }))} />
                  </Field>
                )}
                <Field label={mpesa ? 'M-Pesa number' : `Mobile number${data.countryName ? ` (${data.countryName})` : ''}`}>
                  <Input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder={mpesa ? '07xx xxx xxx' : 'Your mobile money number'} autoComplete="tel" disabled={busy} />
                </Field>
                <Field label={`Amount (${cur})`} hint={data.trialEnded ? 'The activation fee' : data.amountDue > 0 ? 'What is due now — change it to pay part, or ahead' : data.amountSuggested > 0 ? 'Nothing is invoiced yet — this is what this month stands at so far. Change it to pay more or less' : 'Nothing is due — enter an amount to pay ahead'}>
                  <Input type="number" min="10" value={amount} onChange={(e) => setAmount(e.target.value)} disabled={busy} />
                </Field>
                <div>
                  <Button variant="primary" onClick={send} disabled={busy || !phone}>
                    {state.kind === 'sending' ? 'Sending…' : state.kind === 'waiting' ? (mpesa ? 'Check your phone…' : 'Waiting for payment…') : mpesa ? 'Send M-Pesa prompt' : 'Pay now'}
                  </Button>
                </div>
                {state.kind === 'waiting' && (
                  <span style={{ fontSize: 13, color: color.muted }}>
                    {state.note ?? 'Waiting for you to approve it on your phone…'}
                    {state.redirectUrl && <> · <a href={state.redirectUrl} target="_blank" rel="noreferrer" style={{ color: color.green, fontWeight: 600 }}>Open the payment page</a></>}
                  </span>
                )}
                {state.kind === 'done' && <span style={{ fontSize: 13, color: GAIN, fontWeight: 600 }}>Payment received.</span>}
                {state.kind === 'failed' && <span style={{ fontSize: 13, color: color.rust }}>{state.message}</span>}
              </div>
            ) : (
              <Empty>
                {mpesa
                  ? 'M-Pesa prompts are not switched on yet. Pay to the paybill instead, or contact support.'
                  : <>Online payment is not switched on for {data.countryName ?? 'your country'} yet. <a href={`mailto:${SALES_EMAIL}?subject=Licence payment (${data.billingRef ?? ''})`} style={{ color: color.green }}>Email us</a> to pay by bank transfer, quoting your reference {data.billingRef ?? ''}.</>}
              </Empty>
            )}
          </Card>

          {data.paybill && <Card title="Pay to our paybill" subtitle="From any phone, at any time. Use your reference as the account number so it credits you automatically.">
            {data.paybill ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                <CopyBox label="Paybill number" value={String(data.paybill)} />
                <CopyBox label="Account number" value={data.billingRef ?? ''} />
                <span style={{ fontSize: 12.5, color: color.muted }}>
                  M-Pesa → Lipa na M-Pesa → Pay Bill. A different account number will not reach your licence.
                </span>
              </div>
            ) : (
              <Empty>Our paybill is not set up yet — contact support to renew.</Empty>
            )}
          </Card>}
        </Grid>
      )}

      {expired && !data.trialEnded && data.amountDue === 0 && (
        <Card>
          <span style={{ fontSize: 13.5, color: color.inkSoft }}>
            Nothing is outstanding yet. Your monthly statement is drawn on the 1st, and paying it renews your licence.
            If you have already paid and this still shows expired, contact support.
          </span>
        </Card>
      )}

      <Card title="Monthly statements">
        <Table
          toolbar="never"
          rowKey={(s) => s.id}
          empty="No statements yet — the first is raised on the last day of the month"
          rows={data.statements}
          columns={[
            { key: 'month', label: 'Month', render: (s) => <span style={{ fontWeight: 600 }}>{monthLabel(s.month)}</span> },
            { key: 'hs', label: 'Hotspot sales', align: 'right', render: (s) => <span style={{ fontFamily: font.mono, fontSize: 13 }}>{cur} {kes(s.hotspot_revenue)}</span> },
            { key: 'hf', label: `Hotspot fee`, align: 'right', render: (s) => <span style={{ fontFamily: font.mono, fontSize: 13 }}>{cur} {kes(s.hotspot_fee)} <span style={{ color: color.muted }}>({Number(s.hotspot_pct)}%)</span></span> },
            { key: 'act', label: 'Active PPPoE', align: 'right', render: (s) => <span style={{ fontFamily: font.mono, fontSize: 13 }}>{s.pppoe_active}</span> },
            { key: 'pf', label: 'PPPoE fee', align: 'right', render: (s) => <span style={{ fontFamily: font.mono, fontSize: 13 }}>{cur} {kes(s.pppoe_fee)} <span style={{ color: color.muted }}>(@{Number(s.pppoe_rate)})</span></span> },
            ...(data.statements.some((s) => Number(s.flat_fee) > 0)
              ? [{ key: 'flat', label: 'Flat or activation fee', align: 'right', render: (s) => <span style={{ fontFamily: font.mono, fontSize: 13 }} title={s.note ?? undefined}>{Number(s.flat_fee) > 0 ? `${cur} ${kes(s.flat_fee)}` : '—'}{s.note ? <span style={{ display: 'block', fontFamily: font.sans, fontSize: 11.5, color: color.muted }}>{s.note}</span> : null}</span> }]
              : []),
            { key: 'total', label: 'Total', align: 'right', render: (s) => <span style={{ fontFamily: font.mono, fontSize: 13, fontWeight: 700 }}>{cur} {kes(s.total)}</span> },
            {
              key: 'due', label: 'Pay by',
              render: (s) => {
                const late = (s.status === 'open' || s.status === 'invoiced') && new Date(s.due_at) < new Date();
                return <span style={{ fontSize: 12.5, color: late ? color.rust : undefined, fontWeight: late ? 600 : 400 }}>
                  {new Date(s.due_at).toLocaleString('en-KE', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Africa/Nairobi' })}{late ? ' · overdue' : ''}
                </span>;
              },
            },
            {
              key: 'status', label: 'Status',
              render: (s) => (
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start' }}>
                  <Badge tone={STATUS_TONE[s.status]}>{s.status}</Badge>
                  {s.paid_at && <span style={{ fontSize: 11, color: color.muted }}>{dateLabel(s.paid_at)}</span>}
                </div>
              ),
            },
            {
              key: 'pdf', label: '',
              render: (s) => (
                <span
                  style={{ color: color.green, fontWeight: 600, fontSize: 12.5, cursor: 'pointer' }}
                  onClick={() => downloadStatement(`Statement ${s.month}.pdf`, {
                    tenant: data.tenant, month: monthLabel(s.month),
                    hotspotFee: s.hotspot_fee, pppoeFee: s.pppoe_fee, flatFee: s.flat_fee, total: s.total,
                    status: s.status, paidAt: s.paid_at ? dateLabel(s.paid_at) : null,
                  })}
                >
                  PDF
                </span>
              ),
            },
          ]}
        />
      </Card>
    </Screen>
  );
}
