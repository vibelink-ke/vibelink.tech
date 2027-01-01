import React, { useEffect, useRef, useState } from 'react';
import { color } from '../../theme/tokens';
import { useStore } from '../../state/store';
import { api } from '../../api/client';
import SecretInput from '../../ui/SecretInput';
import { Badge, Button, Card, Field, Input, Toggle } from '../../ui/primitives';

/** Meta's Facebook SDK, loaded once, only when someone presses Connect. */
function loadFacebookSdk(appId) {
  if (window.FB) return Promise.resolve(window.FB);
  return new Promise((resolve, reject) => {
    window.fbAsyncInit = () => {
      window.FB.init({ appId, autoLogAppEvents: true, xfbml: false, version: 'v21.0' });
      resolve(window.FB);
    };
    const s = document.createElement('script');
    s.src = 'https://connect.facebook.net/en_US/sdk.js';
    s.async = true;
    s.crossOrigin = 'anonymous';
    s.onerror = () => reject(new Error('Could not load Facebook. Check the connection and try again.'));
    document.body.appendChild(s);
  });
}

/** Step by step, for an ISP connecting its own number. Meta renames menus now and then; the order stays the same. */
const GUIDE = [
  ['Get the number ready', [
    'Pick a phone number that can receive an SMS or a call. It becomes your business WhatsApp number.',
    'It must not be on the WhatsApp or WhatsApp Business app. If it is, open the app → Settings → Account → Delete my account first (back up chats you want to keep).',
    'Have your business name, address, email and, if you have them, your website and registration certificate.',
  ]],
  ['Create your Meta business account', [
    'Go to business.facebook.com and sign in with your Facebook account.',
    'Create a business portfolio: your business name, your name and your business email. Confirm the email Meta sends.',
    'Optional but recommended: Business settings → Security Centre → Start verification, and upload your registration certificate. Unverified businesses can message about 250 customers a day; verified ones far more.',
  ]],
  ['Create a Meta app', [
    'Go to developers.facebook.com → My Apps → Create app.',
    'Choose "Other", then the "Business" app type. Give it a name (e.g. your ISP name) and pick the business portfolio you just made.',
    'On the app page, find WhatsApp and press Set up.',
  ]],
  ['Add your phone number', [
    'In the app: WhatsApp → API Setup → Add phone number.',
    'Enter the display name customers will see (it must match your business name), your category and a short description.',
    'Enter the number, choose SMS or voice call, and type in the code Meta sends.',
    'In WhatsApp Manager → Payment methods, add a card: Meta bills the messages your business starts.',
  ]],
  ['Make a permanent access token', [
    'business.facebook.com → Business settings → Users → System users → Add. Give it a name and the Admin role.',
    'Press Assign assets: give it your app (full control) and your WhatsApp account (full control).',
    'Press Generate new token, pick your app, set expiry to Never, and tick whatsapp_business_messaging and whatsapp_business_management.',
    'Copy the token straight into the box below. Meta shows it only once; keep it private.',
  ]],
  ['Copy the IDs and the app secret', [
    'In the app: WhatsApp → API Setup, choose your number under "From". Copy the Phone number ID and the WhatsApp Business account ID.',
    'App settings → Basic → App secret → Show. Copy it.',
  ]],
  ['Connect it here', [
    'Press "Connect with my own Meta app" below, fill in the four boxes and press Connect.',
    'This screen then shows a Callback URL and a Verify token.',
  ]],
  ['Let customers\' replies reach you', [
    'In the app: WhatsApp → Configuration → Webhook → Edit. Paste the Callback URL and Verify token from this screen, then Verify and save.',
    'Under Webhook fields press Manage and subscribe to "messages".',
    'App settings → Basic: add a privacy policy link (your website\'s is fine), then switch the app from Development to Live at the top of the page.',
  ]],
  ['Wait for the template, then test', [
    'Meta reviews the message template we sent for you. It usually takes minutes, sometimes a day; "Check template" shows where it is.',
    'When it says Approved, use "Send a test" to your own phone. Reminders and receipts now go out on WhatsApp too.',
  ]],
];

function Guide({ embedded }) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <ol style={{ margin: 0, paddingLeft: 18, fontSize: 13, color: color.inkSoft, lineHeight: 1.6 }}>
        <li>Have a phone number that is <b>not</b> on the WhatsApp app (or delete it from the app first), and your business details.</li>
        {embedded
          ? <li>Press <b>Connect WhatsApp</b>, sign in to Facebook, and follow Meta's steps. Meta sends a code to the number.</li>
          : <li>Set the number up in your own Meta app and connect it below. The full steps are in the guide.</li>}
        <li>Meta checks the message template; once approved, reminders and receipts go out on WhatsApp too.</li>
      </ol>
      <div><Button size="sm" onClick={() => setOpen((x) => !x)}>{open ? 'Hide the step-by-step guide' : 'Step-by-step guide'}</Button></div>
      {open && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, fontSize: 13, color: color.inkSoft, lineHeight: 1.55 }}>
          {GUIDE.map(([title, steps], i) => (
            <div key={title}>
              <div style={{ fontWeight: 600, color: color.ink, marginBottom: 4 }}>{i + 1}. {title}</div>
              <ul style={{ margin: 0, paddingLeft: 18 }}>
                {steps.map((t) => <li key={t}>{t}</li>)}
              </ul>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const TEMPLATE_WORDS = {
  APPROVED: ['active', 'Approved'],
  PENDING: ['pending', 'Waiting for Meta'],
  IN_APPEAL: ['pending', 'In appeal'],
  REJECTED: ['overdue', 'Rejected'],
  PAUSED: ['overdue', 'Paused by Meta'],
  DISABLED: ['overdue', 'Disabled by Meta'],
};

/**
 * Settings → WhatsApp: the ISP's own WhatsApp Business number on Meta's Cloud API. Reminders, receipts and vouchers go
 * out on it next to SMS, and customers' replies come into Live support.
 */
export default function WhatsAppCloud() {
  // Inside the Vibelink phone app (a Capacitor shell around this site).
  const inApp = !!window.Capacitor?.isNativePlatform?.();
  const store = useStore();
  const [s, setS] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const [manual, setManual] = useState(false);
  const [m, setM] = useState({ phoneNumberId: '', wabaId: '', accessToken: '', appSecret: '' });
  const [testTo, setTestTo] = useState('');
  const signup = useRef({});

  const load = () => api.waCloud().then((r) => { setS(r); setErr(''); }).catch((e) => setErr(e.message));
  useEffect(() => { load(); }, []);

  // Embedded Signup reports the chosen number and business account by message, separately from the login answer.
  useEffect(() => {
    const onMsg = (ev) => {
      try {
        if (!/(^|\.)facebook\.com$/.test(new URL(ev.origin).hostname)) return;
        const d = typeof ev.data === 'string' ? JSON.parse(ev.data) : ev.data;
        if (d?.type === 'WA_EMBEDDED_SIGNUP' && d.data?.phone_number_id) {
          signup.current = { phoneNumberId: d.data.phone_number_id, wabaId: d.data.waba_id };
        }
      } catch { /* not ours */ }
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, []);

  const run = async (what, fn, ok) => {
    setBusy(what);
    try {
      await fn();
      if (ok) store.toast(ok);
    } catch (e) {
      store.toast(e.message);
    } finally {
      setBusy('');
    }
  };

  const connect = () => run('connect', async () => {
    const FB = await loadFacebookSdk(s.embedded.appId);
    const code = await new Promise((resolve, reject) => {
      FB.login((r) => (r?.authResponse?.code ? resolve(r.authResponse.code) : reject(new Error('WhatsApp was not connected. The window was closed before finishing.'))), {
        config_id: s.embedded.configId, response_type: 'code', override_default_response_type: true,
        extras: { setup: {}, featureType: '', sessionInfoVersion: '3' },
      });
    });
    // The number's details arrive by message just before or after the login answer.
    for (let i = 0; i < 20 && !signup.current.phoneNumberId; i += 1) await new Promise((r) => setTimeout(r, 250));
    setS(await api.waCloudEmbedded({ code, ...signup.current }));
  }, 'WhatsApp connected');

  const saveManual = () => run('manual', async () => {
    setS(await api.waCloudManual(m));
    setManual(false);
    setM({ phoneNumberId: '', wabaId: '', accessToken: '', appSecret: '' });
  }, 'WhatsApp connected');

  if (!s) {
    return (
      <Card title="WhatsApp (your own number)" style={{ maxWidth: 620 }}>
        <span style={{ fontSize: 13, color: err ? color.rust : color.muted }}>{err || 'Loading…'}</span>
      </Card>
    );
  }

  const [tone, word] = TEMPLATE_WORDS[s.templateStatus] ?? ['unused', s.templateStatus ? s.templateStatus.toLowerCase() : 'Not requested'];
  const set = (k) => (e) => setM((x) => ({ ...x, [k]: e.target.value }));

  return (
    <Card
      title="WhatsApp (your own number)"
      subtitle="Official WhatsApp Business, straight from Meta. Reminders, receipts and vouchers go out on your number next to SMS, and customers' replies come into Live support."
      actions={<Badge tone={s.connected && s.enabled ? 'active' : 'unused'}>{s.connected ? (s.enabled ? 'Connected' : 'Paused') : 'Not connected'}</Badge>}
      style={{ maxWidth: 620 }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {s.connected ? (
          <>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10, fontSize: 13 }}>
              <div><div style={{ color: color.muted, fontSize: 12 }}>Number</div><b>{s.displayPhone ?? '—'}</b></div>
              <div><div style={{ color: color.muted, fontSize: 12 }}>Business name</div><b>{s.verifiedName ?? '—'}</b></div>
              <div>
                <div style={{ color: color.muted, fontSize: 12 }}>Message template</div>
                <Badge tone={tone}>{word}</Badge>
              </div>
            </div>
            {s.templateStatus !== 'APPROVED' && (
              <p style={{ margin: 0, fontSize: 12.5, color: color.muted }}>
                Meta has to approve the message template before WhatsApp can start a conversation with a customer
                (reminders, receipts). It usually takes minutes, sometimes a day. Replies to customers who wrote to you
                in the last 24 hours work already.
                {['REJECTED', 'PAUSED', 'DISABLED'].includes(s.templateStatus) && ' Check it in WhatsApp Manager → Message templates.'}
              </p>
            )}
            <Toggle
              checked={s.enabled}
              onChange={(on) => run('enable', async () => setS(await api.waCloudEnable(on)), on ? 'WhatsApp on' : 'WhatsApp paused')}
              label="Send messages on WhatsApp"
              detail="Off pauses sending. Customers' replies still come into Live support."
            />
            {s.webhookUrl && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <span style={{ fontSize: 12.5, color: color.muted }}>
                  So customers' replies reach you: in your Meta app → WhatsApp → Configuration, set the callback URL and
                  verify token below, then subscribe to <b>messages</b>.
                </span>
                <Field label="Callback URL"><SecretInput value={s.webhookUrl} readOnly type="text" /></Field>
                <Field label="Verify token"><SecretInput value={s.verifyToken ?? ''} readOnly /></Field>
              </div>
            )}
            <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}>
              <Field label="Send a test to">
                <Input value={testTo} onChange={(e) => setTestTo(e.target.value)} placeholder="254712345678" style={{ width: 200 }} />
              </Field>
              <Button disabled={busy === 'test' || !testTo.trim()} onClick={() => run('test', () => api.waCloudTest(testTo), 'Test sent. Check WhatsApp on that phone.')}>
                {busy === 'test' ? 'Sending…' : 'Send test'}
              </Button>
              {s.templateStatus !== 'APPROVED' && (
                <Button disabled={busy === 'tpl'} onClick={() => run('tpl', async () => { await api.waCloudTemplate(); await load(); }, 'Checked with Meta')}>
                  {busy === 'tpl' ? 'Checking…' : 'Check template'}
                </Button>
              )}
              <Button
                disabled={busy === 'off'}
                onClick={() => {
                  if (!window.confirm('Disconnect this WhatsApp number? Messages stop going out on it. You can connect it again later.')) return;
                  run('off', async () => { await api.waCloudDisconnect(); await load(); }, 'WhatsApp disconnected');
                }}
              >
                Disconnect
              </Button>
            </div>
          </>
        ) : (
          <>
            <Guide embedded={!!s.embedded} />
            {s.embedded && inApp ? (
              // Facebook refuses its sign-in inside apps (embedded web views), so the Connect popup cannot work here.
              <p style={{ margin: 0, fontSize: 12.5, color: color.amberInk, background: color.amberBg, padding: '9px 11px', borderRadius: 10 }}>
                Facebook does not allow its sign-in inside apps. Open <b>{window.location.host}/settings?tab=whatsapp</b> in Chrome or another browser to connect WhatsApp.
              </p>
            ) : s.embedded ? (
              <div>
                <Button variant="primary" disabled={busy === 'connect'} onClick={connect}>
                  {busy === 'connect' ? 'Connecting…' : 'Connect WhatsApp'}
                </Button>
              </div>
            ) : (
              <p style={{ margin: 0, fontSize: 12.5, color: color.muted }}>
                The one-click Connect button is not switched on for this platform yet. Connect with your own Meta app below.
              </p>
            )}
            <div>
              <Button size="sm" onClick={() => setManual((x) => !x)}>{manual ? 'Hide' : 'Connect with my own Meta app'}</Button>
            </div>
            {manual && (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
                <Field label="Phone number ID" hint="WhatsApp → API setup"><Input value={m.phoneNumberId} onChange={set('phoneNumberId')} autoComplete="off" /></Field>
                <Field label="WhatsApp Business account ID" hint="WhatsApp → API setup"><Input value={m.wabaId} onChange={set('wabaId')} autoComplete="off" /></Field>
                <Field label="Permanent access token" hint="A system user token with whatsapp_business_messaging and whatsapp_business_management"><SecretInput value={m.accessToken} onChange={set('accessToken')} autoComplete="off" copy={false} /></Field>
                <Field label="App secret" hint="App settings → Basic"><SecretInput value={m.appSecret} onChange={set('appSecret')} autoComplete="off" copy={false} /></Field>
                <div>
                  <Button variant="primary" disabled={busy === 'manual'} onClick={saveManual}>{busy === 'manual' ? 'Checking with Meta…' : 'Connect'}</Button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </Card>
  );
}
