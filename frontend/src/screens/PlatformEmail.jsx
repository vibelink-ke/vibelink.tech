import React, { useEffect, useState } from 'react';
import { color } from '../theme/tokens';
import { useStore } from '../state/store';
import { api } from '../api/client';
import { Badge, Button, Card, Field, Input, Toggle } from '../ui/primitives';

/** /admin → Platform email: the platform's own SMTP accounts, support and billing (see backend/src/email.js platformConfig). */
const GATEWAYS = [
  { purpose: 'support', title: 'Support email', from: 'support@vibelink.tech', name: 'Vibelink Support',
    what: 'Password resets, sign-in links, welcome emails and staff invites.' },
  { purpose: 'billing', title: 'Billing email', from: 'billing@vibelink.tech', name: 'Vibelink Billing',
    what: 'Reminders and receipts for ISPs without their own email, and licence notices to ISP owners.' },
];
const PRESETS = [
  { label: 'Gmail / Google Workspace', host: 'smtp.gmail.com', port: 587 },
  { label: 'Microsoft 365', host: 'smtp.office365.com', port: 587 },
  { label: 'Zoho', host: 'smtp.zoho.com', port: 587 },
];
const blank = (g) => ({ host: '', port: '587', username: '', password: '', from_email: '', from_name: g.name, enabled: true });

function GatewayCard({ g, c, other, envSet, reload }) {
  const store = useStore();
  const [f, setF] = useState(blank(g));
  const [busy, setBusy] = useState('');
  const [to, setTo] = useState(store.session?.email ?? '');
  const [msg, setMsg] = useState('');
  useEffect(() => {
    if (c) setF({ host: c.host ?? '', port: String(c.port ?? 587), username: c.username ?? '', password: '', from_email: c.from_email ?? '', from_name: c.from_name ?? '', enabled: c.enabled !== false });
    else setF(blank(g));
  }, [c]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));

  const save = async () => {
    setBusy('save'); setMsg('');
    try { await api.savePlatformEmail(g.purpose, { ...f, port: Number(f.port) || 587 }); store.toast(`${g.title} saved`); await reload(); }
    catch (e) { setMsg(e.message); } finally { setBusy(''); }
  };
  const copyOther = () => {
    if (!other) return;
    setF({ host: other.host ?? '', port: String(other.port ?? 587), username: '', password: '', from_email: '', from_name: g.name, enabled: true });
    setMsg('Server settings copied from the other gateway. Enter this mailbox\'s username, password and from address.');
  };
  const test = async () => {
    setBusy('test'); setMsg('');
    try { await api.testPlatformEmail(g.purpose, to.trim()); setMsg(`Done. A test email was sent to ${to.trim()}. Check the inbox (and spam).`); }
    catch (e) { setMsg(e.message); } finally { setBusy(''); await reload(); }
  };
  const remove = async () => {
    if (!window.confirm(`Remove the ${g.title.toLowerCase()} gateway? ${other ? 'The other gateway will send this mail instead.' : 'No platform email will be sent.'}`)) return;
    setBusy('del'); setMsg('');
    try { await api.deletePlatformEmail(g.purpose); store.toast('Removed'); await reload(); }
    catch (e) { setMsg(e.message); } finally { setBusy(''); }
  };

  const status = c
    ? (c.enabled === false ? <Badge tone="default">Off</Badge> : c.last_error ? <Badge tone="suspended">Last send failed</Badge> : c.last_sent_at ? <Badge tone="active">Working</Badge> : <Badge tone="pending">Not tested yet</Badge>)
    : other ? <Badge tone="pending">Using the other gateway</Badge> : envSet ? <Badge tone="pending">Using the server settings file</Badge> : <Badge tone="suspended">Not set</Badge>;

  return (
    <Card title={g.title} subtitle={g.what} actions={status}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {PRESETS.map((p) => (
            <Button key={p.host} onClick={() => setF((x) => ({ ...x, host: p.host, port: String(p.port) }))}>{p.label}</Button>
          ))}
          {!c && other && <Button onClick={copyOther}>Same server as the other gateway</Button>}
        </div>
        <Field label="SMTP host"><Input value={f.host} onChange={set('host')} placeholder="mail.vibelink.tech" /></Field>
        <Field label="Port" hint="587 (STARTTLS) or 465 (SSL)"><Input value={f.port} onChange={set('port')} inputMode="numeric" /></Field>
        <Field label="Username" hint="The full mailbox address"><Input value={f.username} onChange={set('username')} autoComplete="off" placeholder={g.from} /></Field>
        <Field label="Password" hint={c?.has_password ? 'A password is saved. Leave blank to keep it.' : 'The mailbox password (for Gmail, an app password).'}>
          <Input type="password" value={f.password} onChange={set('password')} autoComplete="new-password" />
        </Field>
        <Field label="From address"><Input value={f.from_email} onChange={set('from_email')} placeholder={g.from} /></Field>
        <Field label="From name" hint={g.purpose === 'billing' ? 'ISP reminders are sent with the ISP\'s own name instead' : undefined}><Input value={f.from_name} onChange={set('from_name')} /></Field>
        <Toggle checked={f.enabled} onChange={(v) => setF((x) => ({ ...x, enabled: v }))} label="Send through this gateway" />
        {c?.last_error && <span style={{ fontSize: 12.5, color: color.rust }}>Last error: {c.last_error}</span>}
        {c?.last_sent_at && <span style={{ fontSize: 12, color: color.muted }}>Last sent {new Date(c.last_sent_at).toLocaleString()}</span>}
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <Button variant="primary" onClick={save} disabled={!!busy}>{busy === 'save' ? 'Saving…' : 'Save'}</Button>
          {c && <Button onClick={remove} disabled={!!busy} style={{ color: color.rust }}>Remove</Button>}
        </div>
        <div style={{ display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap', borderTop: `1px solid ${color.line}`, paddingTop: 12 }}>
          <div style={{ flex: 1, minWidth: 220 }}><Field label="Send a test to"><Input value={to} onChange={(e) => setTo(e.target.value)} placeholder="you@example.com" /></Field></div>
          <Button onClick={test} disabled={!!busy || !to.trim() || !c}>{busy === 'test' ? 'Sending…' : 'Send test email'}</Button>
        </div>
        {msg && <span style={{ fontSize: 13, color: msg.startsWith('Done') ? color.green : msg.startsWith('Server settings') ? color.muted : color.rust }}>{msg}</span>}
      </div>
    </Card>
  );
}

export default function PlatformEmail() {
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const load = () => api.platformEmail().then(setData).catch((e) => setErr(e.message));
  useEffect(() => { load(); }, []);
  const gw = data?.gateways ?? {};

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18, maxWidth: 760 }}>
      {err && <span style={{ fontSize: 13, color: color.rust }}>{err}</span>}
      {GATEWAYS.map((g) => (
        <GatewayCard key={g.purpose} g={g} c={gw[g.purpose] ?? null} other={GATEWAYS.filter((x) => x.purpose !== g.purpose).map((x) => gw[x.purpose]).find((x) => x?.enabled) ?? null}
          envSet={!!data?.envSet} reload={load} />
      ))}
      <p style={{ margin: 0, fontSize: 12.5, color: color.muted, lineHeight: 1.55 }}>
        Each ISP without its own email can send up to {data?.dailyLimit ?? 50} emails a day through the billing gateway, under the ISP's name with replies going to the ISP's support email.
        An ISP sets its own email under Settings → Email.
      </p>
    </div>
  );
}
