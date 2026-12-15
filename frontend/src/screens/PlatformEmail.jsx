import React, { useEffect, useState } from 'react';
import { color } from '../theme/tokens';
import { useStore } from '../state/store';
import { api } from '../api/client';
import { Badge, Button, Card, Field, Input, Toggle } from '../ui/primitives';

/** /admin → Platform email: the platform's own SMTP account (see backend/src/email.js platformConfig). */
const PRESETS = [
  { label: 'Gmail / Google Workspace', host: 'smtp.gmail.com', port: 587 },
  { label: 'Microsoft 365', host: 'smtp.office365.com', port: 587 },
  { label: 'Zoho', host: 'smtp.zoho.com', port: 587 },
];

export default function PlatformEmail() {
  const store = useStore();
  const [data, setData] = useState(null);
  const [f, setF] = useState({ host: '', port: '587', username: '', password: '', from_email: '', from_name: 'Vibelink', enabled: true });
  const [busy, setBusy] = useState('');
  const [to, setTo] = useState(store.session?.email ?? '');
  const [msg, setMsg] = useState('');

  const load = () => api.platformEmail().then((d) => {
    setData(d);
    if (d.config) setF({ host: d.config.host ?? '', port: String(d.config.port ?? 587), username: d.config.username ?? '', password: '', from_email: d.config.from_email ?? '', from_name: d.config.from_name ?? '', enabled: d.config.enabled !== false });
  }).catch((e) => setMsg(e.message));
  useEffect(() => { load(); }, []);
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));

  const save = async () => {
    setBusy('save'); setMsg('');
    try { await api.savePlatformEmail({ ...f, port: Number(f.port) || 587 }); store.toast('Platform email saved'); setF((x) => ({ ...x, password: '' })); await load(); }
    catch (e) { setMsg(e.message); } finally { setBusy(''); }
  };
  const test = async () => {
    setBusy('test'); setMsg('');
    try { await api.testPlatformEmail(to.trim()); setMsg(`Done. A test email was sent to ${to.trim()}. Check the inbox (and spam).`); await load(); }
    catch (e) { setMsg(e.message); await load(); } finally { setBusy(''); }
  };
  const remove = async () => {
    if (!window.confirm('Remove the platform email gateway? ISPs without their own email will stop getting reminders and password resets by email.')) return;
    setBusy('del'); setMsg('');
    try { await api.deletePlatformEmail(); store.toast('Removed'); setF({ host: '', port: '587', username: '', password: '', from_email: '', from_name: 'Vibelink', enabled: true }); await load(); }
    catch (e) { setMsg(e.message); } finally { setBusy(''); }
  };

  const c = data?.config;
  const status = c
    ? (c.enabled === false ? <Badge tone="default">Off</Badge> : c.last_error ? <Badge tone="suspended">Last send failed</Badge> : c.last_sent_at ? <Badge tone="active">Working</Badge> : <Badge tone="pending">Not tested yet</Badge>)
    : data?.envSet ? <Badge tone="pending">Using the server settings file</Badge> : <Badge tone="suspended">Not set</Badge>;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18, maxWidth: 720 }}>
      <Card title="Platform email gateway" subtitle={c?.last_sent_at ? `Last sent ${new Date(c.last_sent_at).toLocaleString()}` : 'The mailbox the platform sends from'} actions={status}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {PRESETS.map((p) => (
              <Button key={p.host} onClick={() => setF((x) => ({ ...x, host: p.host, port: String(p.port) }))}>{p.label}</Button>
            ))}
          </div>
          <Field label="SMTP host"><Input value={f.host} onChange={set('host')} placeholder="smtp.gmail.com" /></Field>
          <Field label="Port" hint="587 (STARTTLS) or 465 (SSL)"><Input value={f.port} onChange={set('port')} inputMode="numeric" /></Field>
          <Field label="Username" hint="Usually the full mailbox address"><Input value={f.username} onChange={set('username')} autoComplete="off" /></Field>
          <Field label="Password" hint={c?.has_password ? 'A password is saved. Leave blank to keep it.' : 'For Gmail, use an app password, not the account password.'}>
            <Input type="password" value={f.password} onChange={set('password')} autoComplete="new-password" />
          </Field>
          <Field label="From address"><Input value={f.from_email} onChange={set('from_email')} placeholder="no-reply@vibelink.tech" /></Field>
          <Field label="From name" hint="ISP reminders are sent with the ISP's own name instead"><Input value={f.from_name} onChange={set('from_name')} /></Field>
          <Toggle checked={f.enabled} onChange={(v) => setF((x) => ({ ...x, enabled: v }))} label="Send through this gateway" />
          {c?.last_error && <span style={{ fontSize: 12.5, color: color.rust }}>Last error: {c.last_error}</span>}
          <div style={{ display: 'flex', gap: 10 }}>
            <Button variant="primary" onClick={save} disabled={!!busy}>{busy === 'save' ? 'Saving…' : 'Save'}</Button>
            {c && <Button onClick={remove} disabled={!!busy} style={{ color: color.rust }}>Remove</Button>}
          </div>
        </div>
      </Card>

      <Card title="Send a test" subtitle="Save first, then send yourself a test to prove it works">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <Field label="Send to"><Input value={to} onChange={(e) => setTo(e.target.value)} placeholder="you@example.com" /></Field>
          <div><Button onClick={test} disabled={!!busy || !to.trim() || (!c && !data?.envSet)}>{busy === 'test' ? 'Sending…' : 'Send test email'}</Button></div>
        </div>
      </Card>

      {msg && <span style={{ fontSize: 13, color: msg.startsWith('Done') ? color.green : color.rust }}>{msg}</span>}

      <p style={{ margin: 0, fontSize: 12.5, color: color.muted, lineHeight: 1.55 }}>
        Each ISP without its own email can send up to {data?.dailyLimit ?? 50} emails a day through this gateway, under the ISP's name with replies going to the ISP's support email.
        Password resets and sign-in links always fall back to it. An ISP sets its own email under Settings → Email.
      </p>
    </div>
  );
}
