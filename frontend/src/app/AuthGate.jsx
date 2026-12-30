import React, { useEffect, useState } from 'react';
import SecretInput from '../ui/SecretInput';
import Footer from './Footer';
import { passkeySupported, passkeyOnThisDevice, signInWithPasskey } from '../lib/passkey';
import { color, font } from '../theme/tokens';
import { api } from '../api/client';
import { burstConfetti, reducedMotion, riseIn, SuccessTick, useShakeOnError } from '../ui/motion';
import PasswordHelper from '../ui/PasswordHelper';
import CodeBoxes from '../ui/CodeBoxes';
import { passwordProblem } from '../lib/password';

/**
 * Sign-in / create-ISP-account gate.
 * Ported from BILLING.SYSTEM.dc.html lines 27–96 (`sc-if value="{{ auth.needed }}"`).
 *
 * The mockup kept accounts in component state and compared passwords in plain
 * text. Here both forms post to the backend, which stores a scrypt hash and
 * returns an httpOnly session cookie — the password never lands in app state
 * beyond the keystroke, and is cleared on success.
 */

const BLANK = {
  identifier: '', email: '', username: '', password: '', password2: '',
  company: '', subdomain: '', name: '', phone: '', remember: true, country: '',
};

const label = { fontSize: 12.5, fontWeight: 600, color: '#4a524c' };

const input = {
  border: `1px solid ${color.line}`,
  borderRadius: 9,
  padding: '11px 13px',
  fontSize: 13.5,
  width: '100%',
  boxSizing: 'border-box',
  fontFamily: font.sans,
  outline: 'none',
};

/** `span` makes the field occupy the full width of the two-column signup grid. */
function Field({ children, hint, text, span }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, gridColumn: span ? '1 / -1' : undefined, minWidth: 0 }}>
      <span style={label}>{text}</span>
      {children}
      {hint && <span style={{ fontSize: 11.5, color: color.muted }}>{hint}</span>}
    </div>
  );
}

/** A small heading that splits the signup form into parts. */
function Section({ children, first }) {
  return (
    <div
      style={{
        gridColumn: '1 / -1',
        fontSize: 11,
        fontWeight: 700,
        letterSpacing: '.08em',
        textTransform: 'uppercase',
        color: color.muted,
        borderTop: first ? 'none' : `1px solid ${color.line}`,
        paddingTop: first ? 0 : 14,
        marginTop: first ? 0 : 4,
      }}
    >
      {children}
    </div>
  );
}

function Check({ on, onClick, children, style }) {
  return (
    <span
      onClick={onClick}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        fontSize: 12.5,
        color: '#4a524c',
        cursor: 'pointer',
        lineHeight: 1.5,
        ...style,
      }}
    >
      <span
        style={{
          width: 16,
          height: 16,
          flex: '0 0 16px',
          borderRadius: 5,
          border: `1px solid ${on ? color.green : '#d5dad3'}`,
          background: on ? color.green : '#fff',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: '#fff',
          fontSize: 10,
        }}
      >
        {on ? '✓' : ''}
      </span>
      {children}
    </span>
  );
}

const cta = {
  padding: 12,
  borderRadius: 9,
  background: color.green,
  color: '#fff',
  fontSize: 13.5,
  fontWeight: 600,
  cursor: 'pointer',
  textAlign: 'center',
  border: 'none',
  width: '100%',
};

// Before sign-in there is no session to read a company name from, but
// App.jsx already resolves one from the hostname via /api/public/brand and
// passes it down — this default is only what's shown while that fetch is
// still in flight, or on the platform's own marketing domain, which belongs
// to no tenant at all.
export default function AuthGate({ onSignedIn, brandName = 'Vibelink', only = null, consoleLogin = false }) {
  // Offered only on a device where fingerprint sign-in has been turned on (My account -> Fingerprint sign-in).
  const fingerprintOffered = passkeySupported() && passkeyOnThisDevice();
  // `only` pins the card to one purpose: sign-in on a tenant's own subdomain,
  // registration on the platform domain. Offering both on a tenant portal
  // invites an operator to register a second time and split their customers
  // across two portals they then have to reconcile by hand.
  const [mode, setMode] = useState(only ?? 'login');
  const [f, setF] = useState(BLANK);
  // Signed out because HR suspended the account or the contract ended (client.js): say so once.
  const [error, setError] = useState(() => {
    try { const m = sessionStorage.getItem('vibelink:blocked'); if (m) sessionStorage.removeItem('vibelink:blocked'); return m ?? ''; } catch { return ''; }
  });
  const [busy, setBusy] = useState(false);
  // A wrong password or code shakes the card; a right one shows a tick and "Welcome back" for a moment.
  const shake = useShakeOnError(error);
  const [welcome, setWelcome] = useState(null);
  const enter = (session, message) => {
    if (reducedMotion()) return onSignedIn(session, message);
    setWelcome(String(session?.name ?? '').trim().split(/\s+/)[0] || '');
    setTimeout(() => onSignedIn(session, message), 900);
  };
  const [notice, setNotice] = useState('');
  // Forgot password by phone: after asking, the code from the text and a new password, right here.
  const [resetStep, setResetStep] = useState(false);
  const [reset, setReset] = useState({ code: '', password: '', password2: '' });
  // Set when the password was right but the account also wants a code from its authenticator app.
  const [challenge, setChallenge] = useState(null);
  const [code, setCode] = useState('');
  // Six boxes for the authenticator code; a backup code (a different shape) gets the plain field.
  const [useBackup, setUseBackup] = useState(false);
  // A tenant's own uploaded favicon doubles as their sign-in logo — /api/public/favicon
  // 404s when nothing has been uploaded, which is the signal to fall back to the plain
  // letter badge rather than show a broken image.
  const [logoOk, setLogoOk] = useState(true);
  // Countries we serve, and the one the form starts on: Cloudflare's guess from where the visitor is, changeable.
  const [countries, setCountries] = useState([]);
  useEffect(() => {
    if (mode !== 'signup' || countries.length) return;
    fetch('/api/public/signup-country').then((r) => (r.ok ? r.json() : null)).then((j) => {
      if (!j) return;
      setCountries(j.countries ?? []);
      setF((s) => (s.country ? s : { ...s, country: j.country ?? 'KE' }));
    }).catch(() => {});
  }, [mode]); // eslint-disable-line react-hooks/exhaustive-deps

  // Mirror the server's normalisation as you type, so the field always shows what
  // will actually be stored rather than silently rewriting it on submit.
  const NORMALISE = {
    subdomain: (v) => v.toLowerCase().replace(/[^a-z0-9-]/g, ''),
    // Case is kept: the username is case-sensitive when signing in.
    username: (v) => v.replace(/[^A-Za-z0-9._-]/g, ''),
  };

  // Typing clears the error banner, matching setAuthField() in the mockup.
  const set = (k) => (e) => {
    const value = (NORMALISE[k] ?? ((v) => v))(e.target.value);
    setF((s) => ({ ...s, [k]: value }));
    setError('');
    setNotice('');
  };

  const toggle = (k) => () => setF((s) => ({ ...s, [k]: !s[k] }));
  const tab = (m) => () => {
    setMode(m);
    setError('');
  };

  const clearSecrets = () => setF((s) => ({ ...s, password: '', password2: '' }));

  const login = async () => {
    if (!f.identifier || !f.password) return setError('Enter your email or username and password.');
    setBusy(true);
    setError('');
    try {
      const session = await api.login({ identifier: f.identifier, password: f.password, remember: f.remember, ...(consoleLogin ? { console: true } : {}) });
      clearSecrets();
      if (session.twoStep) {
        setChallenge(session.challengeId);
        setCode('');
        return;
      }

      // Same reasoning as signup's redirect below: email/username are unique
      // platform-wide, not per tenant, so credentials for a different tenant
      // than the one this subdomain belongs to authenticate fine here — and
      // used to just render that other tenant's data under this hostname,
      // with nothing on screen to say the two didn't match. The ticket in
      // redirectTo lets the right subdomain adopt the session without
      // signing in twice.
      if (session.redirectTo) {
        window.location.assign(session.redirectTo);
        return;
      }

      enter(session, `Signed in as ${session.company}`);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const submitCode = async (given) => {
    const entered = typeof given === 'string' ? given : code;
    if (!entered.trim()) return setError(useBackup ? 'Enter one of your backup codes.' : 'Enter the code from your authenticator app.');
    setBusy(true);
    setError('');
    try {
      const session = await api.totpLogin({ challengeId: challenge, code: entered });
      if (session.redirectTo) {
        window.location.assign(session.redirectTo);
        return;
      }
      enter(session, `Signed in as ${session.company}`);
    } catch (e) {
      setError(e.message);
      if (e.body?.expired) setChallenge(null);
      else if (!useBackup) setTimeout(() => setCode(''), 650);   // red for a moment, then empty boxes for the next try
    } finally {
      setBusy(false);
    }
  };

  const fingerprintLogin = async () => {
    setBusy(true);
    setError('');
    try {
      const session = await signInWithPasskey();
      if (session.redirectTo) {
        window.location.assign(session.redirectTo);
        return;
      }
      enter(session, `Signed in as ${session.company}`);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const forgotPassword = async () => {
    if (!f.identifier) return setError('Enter your email, username or phone number first, then click Forgot password.');
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const r = await api.forgotPassword(f.identifier);
      setNotice(r.message || 'If that account exists, a reset code has been sent to its phone and a reset link to its email.');
      setReset({ code: '', password: '', password2: '' });
      setResetStep(true);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const resetWithCode = async () => {
    if (reset.code.replace(/[^0-9]/g, '').length !== 6) return setError('Enter the 6-digit code from the text message.');
    const pwProblem = passwordProblem(reset.password);
    if (pwProblem) return setError(pwProblem);
    if (reset.password !== reset.password2) return setError('The two passwords do not match.');
    setBusy(true);
    setError('');
    try {
      const r = await api.resetWithCode(f.identifier, reset.code, reset.password);
      setResetStep(false);
      setReset({ code: '', password: '', password2: '' });
      setF((x) => ({ ...x, identifier: r.signIn || x.identifier, password: '' }));
      setNotice('Password changed. Sign in with your new password.');
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const magicLink = async () => {
    if (!f.identifier) return setError('Enter your email or username first, then click Email me a link.');
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const r = await api.requestMagicLink(f.identifier);
      setNotice(r.message || 'If that account exists, a sign-in link has been sent to its email.');
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const signup = async () => {
    if (!f.company) return setError('Enter your ISP name.');
    if (!f.subdomain) return setError('Choose a portal subdomain.');
    if (!f.name) return setError('Enter your full name.');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(f.email)) return setError('Enter a valid work email.');
    const pwProblem = passwordProblem(f.password);
    if (pwProblem) return setError(pwProblem);
    if (f.password !== f.password2) return setError('The two passwords do not match.');
    setBusy(true);
    setError('');
    try {
      const session = await api.signup(f);
      clearSecrets();

      // Their portal lives at their own subdomain, and every screen resolves its
      // tenant from the hostname — so staying here would show them whoever owns
      // the apex. The URL carries a one-use ticket that the subdomain trades for
      // its own cookie, which is why they do not have to sign in again.
      if (session.redirectTo) {
        // A new ISP account is worth a moment of celebration before its own portal opens.
        burstConfetti();
        setTimeout(() => window.location.assign(session.redirectTo), 1100);
        return;   // leave the spinner up; the page is on its way out
      }
      // No link back (an older server): the account exists, so go to its own portal to sign in rather than stay on this form.
      if (session.subdomain && !window.location.hostname.startsWith(`${session.subdomain}.`)) {
        window.location.assign(`https://${session.subdomain}.${window.location.hostname.replace(/^www\./, '')}/`);
        return;
      }

      burstConfetti();
      onSignedIn(
        session,
        `${session.company} created at ${session.subdomain}.vibelink.tech — credentials emailed, first month free`
      );
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const onKey = (e) => {
    if (e.key === 'Enter') (mode === 'login' ? login : signup)();
  };

  const subdomainNote = !f.subdomain
    ? 'Your customers reach the portal here.'
    : `${f.subdomain}.vibelink.tech`;

  const tabStyle = (on) => ({
    position: 'relative',
    flex: 1,
    padding: '9px 12px',
    borderRadius: 7,
    fontSize: 13,
    fontWeight: 600,
    cursor: 'pointer',
    textAlign: 'center',
    background: on ? '#fff' : 'transparent',
    boxShadow: on ? '0 1px 3px rgba(18,23,21,.1)' : 'none',
  });

  // The glass look follows this device's choice (made in the app's top bar) onto the sign-in screen too.
  const glassOn = (() => { try { return localStorage.getItem('vibelink.look') !== 'plain'; } catch { return true; } })();

  return (
    <div
      className={glassOn ? 'vl-ui vl-glass vl-auth' : 'vl-ui'}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 200,
        background: color.pageBg,
        fontFamily: font.sans,
        color: color.ink,
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'center',
        padding: 20,
        overflowY: 'auto',
      }}
    >
      {/* The shell widens for signup so its fields can sit two-up; `margin:auto`
          still centres the card vertically when it is shorter than the viewport. */}
      <div
        style={{
          width: '100%',
          maxWidth: mode === 'signup' ? 620 : 430,
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
          margin: 'auto',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 11, justifyContent: 'center' }}>
          <div
            style={{
              width: 34,
              height: 34,
              flex: '0 0 34px',
              borderRadius: 9,
              background: logoOk ? '#fff' : color.green,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#fff',
              fontWeight: 700,
              fontSize: 15,
              overflow: 'hidden',
            }}
          >
            {logoOk
              ? <img src="/api/public/favicon" alt="" style={{ width: '100%', height: '100%', objectFit: 'contain' }} onError={() => setLogoOk(false)} />
              : brandName.charAt(0).toUpperCase()}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
            <span style={{ fontSize: 15, fontWeight: 600, letterSpacing: '-.01em' }}>{brandName}</span>
            <span style={{ fontSize: 11, fontFamily: font.mono, color: color.muted }}>vibelink.tech</span>
          </div>
        </div>

        {/* Capped to the viewport so a long signup form scrolls inside the card
            rather than pushing the submit button off-screen. */}
        <div
          style={{
            background: '#fff',
            border: `1px solid ${color.line}`,
            borderRadius: 14,
            padding: mode === 'signup' ? '22px 26px' : '18px 22px',
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
            boxSizing: 'border-box',
            animation: shake,
            maxHeight: mode === 'signup' ? 'none' : 'calc(calc(100vh / var(--z, 1)) - 122px)',
            minHeight: 0,
          }}
        >
          {/* The switch only appears where both make sense. */}
          {!only && (
            <div style={{ display: 'flex', gap: 2, background: color.tileBg, borderRadius: 9, padding: 4 }}>
              <div onClick={tab('login')} style={tabStyle(mode === 'login')}>
                Sign in
              </div>
              <div onClick={tab('signup')} style={tabStyle(mode === 'signup')}>
                Create ISP account
              </div>
            </div>
          )}

          {welcome !== null ? (
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, padding: '26px 0' }}>
              <SuccessTick />
              <span style={{ fontSize: 18, fontWeight: 600, letterSpacing: '-.01em', ...riseIn(150) }}>{welcome ? `Welcome back, ${welcome}` : 'Welcome back'}</span>
              <span style={{ fontSize: 12.5, color: color.neutralInk, ...riseIn(260) }}>Opening your dashboard…</span>
            </div>
          ) : mode === 'login' && challenge ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                <span style={{ fontSize: 18, fontWeight: 600, letterSpacing: '-.01em' }}>Two-step sign-in</span>
                <span style={{ fontSize: 12.5, color: color.neutralInk }}>
                  Open your authenticator app and enter the 6-digit code. Lost your phone? Use one of your backup codes.
                </span>
              </div>
              {useBackup ? (
                <Field text="Backup code">
                  <input
                    value={code}
                    onChange={(e) => { setCode(e.target.value); setError(''); }}
                    onKeyDown={(e) => { if (e.key === 'Enter') submitCode(); }}
                    placeholder="One of your backup codes"
                    autoComplete="off"
                    autoFocus
                    style={input}
                  />
                </Field>
              ) : (
                <CodeBoxes
                  value={code}
                  onChange={(v) => { setCode(v); setError(''); }}
                  onComplete={(c) => { if (!busy) submitCode(c); }}
                  invalid={!!error}
                  disabled={busy}
                  accent={color.green}
                />
              )}
              <span
                onClick={() => { setUseBackup((b) => !b); setCode(''); setError(''); }}
                style={{ fontSize: 12.5, color: color.neutralInk, cursor: 'pointer', textAlign: 'center', textDecoration: 'underline' }}
              >
                {useBackup ? 'Use the 6-digit code from my app' : 'Lost your phone? Use a backup code'}
              </span>
              {error && <div style={{ fontSize: 12.5, color: color.rust }}>{error}</div>}
              <button onClick={submitCode} disabled={busy} style={{ height: 44, borderRadius: 10, border: 'none', background: color.green, color: '#fff', fontWeight: 600, fontSize: 14.5, cursor: 'pointer' }}>
                {busy ? 'Checking…' : 'Verify and sign in'}
              </button>
              <span onClick={() => { setChallenge(null); setError(''); }} style={{ fontSize: 12.5, fontWeight: 600, color: color.green, cursor: 'pointer', textAlign: 'center' }}>Back</span>
            </div>
          ) : mode === 'login' ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                <span style={{ fontSize: 18, fontWeight: 600, letterSpacing: '-.01em' }}>Sign in to your portal</span>
                <span style={{ fontSize: 12.5, color: color.neutralInk }}>
                  Use the credentials emailed to you at registration.
                </span>
              </div>

              <Field text="Work email, username or phone">
                <input
                  value={f.identifier}
                  onChange={set('identifier')}
                  onKeyDown={onKey}
                  placeholder="you@yourisp.co.ke, your username or 07xx xxx xxx"
                  autoComplete="username"
                  style={input}
                />
              </Field>
              <Field text="Password">
                <SecretInput copy={false}
                  value={f.password}
                  onChange={set('password')}
                  onKeyDown={onKey}
                  placeholder="••••••••••"
                  autoComplete="current-password"
                  style={input}
                />
              </Field>

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                <Check on={f.remember} onClick={toggle('remember')}>
                  Keep me signed in
                </Check>
                <div style={{ display: 'flex', gap: 12 }}>
                  <span
                    onClick={magicLink}
                    style={{ fontSize: 12.5, fontWeight: 600, color: color.green, cursor: 'pointer' }}
                  >
                    Login with magic link
                  </span>
                  <span
                    onClick={forgotPassword}
                    style={{ fontSize: 12.5, fontWeight: 600, color: color.green, cursor: 'pointer' }}
                  >
                    Forgot password?
                  </span>
                </div>
              </div>

              {resetStep && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 12, border: `1px solid ${color.line}`, borderRadius: 9 }}>
                  <span style={{ fontSize: 13, fontWeight: 600 }}>Reset with the code from your phone</span>
                  <Field text="6-digit code">
                    <input value={reset.code} onChange={(e) => { setReset((x) => ({ ...x, code: e.target.value.replace(/[^0-9]/g, '').slice(0, 6) })); setError(''); }}
                      inputMode="numeric" autoComplete="one-time-code" placeholder="123456" style={input} />
                  </Field>
                  <Field text="New password">
                    <SecretInput value={reset.password} onChange={(e) => { setReset((x) => ({ ...x, password: e.target.value })); setError(''); }}
                      autoComplete="new-password" placeholder="8+ characters, upper & lower case, number, symbol" style={input} />
                  </Field>
                  <Field text="Confirm new password">
                    <SecretInput value={reset.password2} onChange={(e) => { setReset((x) => ({ ...x, password2: e.target.value })); setError(''); }}
                      autoComplete="new-password" placeholder="Repeat it" style={input} />
                  </Field>
                  <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                    <button type="button" onClick={resetWithCode} disabled={busy} style={{ ...cta, padding: 9, flex: 1, opacity: busy ? 0.7 : 1 }}>{busy ? 'Saving…' : 'Set new password'}</button>
                    <span onClick={() => { setResetStep(false); setError(''); }} style={{ fontSize: 12.5, fontWeight: 600, color: color.green, cursor: 'pointer' }}>Cancel</span>
                  </div>
                </div>
              )}

              {notice && (
                <div
                  style={{
                    background: '#eef7f1',
                    border: '1px solid #c9e3d2',
                    borderRadius: 9,
                    padding: '11px 13px',
                    fontSize: 12.5,
                    color: color.green,
                  }}
                >
                  {notice}
                </div>
              )}

              {error && (
                <div
                  style={{
                    background: '#fdf1ec',
                    border: '1px solid #f0d8ce',
                    borderRadius: 9,
                    padding: '11px 13px',
                    fontSize: 12.5,
                    color: color.rust,
                  }}
                >
                  {error}
                </div>
              )}

              <button type="button" onClick={login} disabled={busy} style={{ ...cta, opacity: busy ? 0.7 : 1 }}>
                {busy ? 'Signing in…' : 'Sign in'}
              </button>
              {fingerprintOffered && (
                <button
                  type="button"
                  onClick={fingerprintLogin}
                  disabled={busy}
                  style={{ ...cta, background: 'transparent', color: color.green, border: `1px solid ${color.green}`, opacity: busy ? 0.7 : 1 }}
                >
                  Sign in with fingerprint
                </button>
              )}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12, minHeight: 0, flex: 1 }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: '0 0 auto' }}>
                <span style={{ fontSize: 19, fontWeight: 650, letterSpacing: '-.015em' }}>Create your ISP account</span>
                <span style={{ fontSize: 12.5, color: color.muted }}>Your own billing portal, set up in under a minute.</span>
              </div>

              {/* Two columns where there is room, one on a phone. */}
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))',
                  gap: '12px 16px',
                }}
              >
                <Section first>Your business</Section>
                <Field text="ISP / company name" span>
                  <input value={f.company} onChange={set('company')} placeholder="e.g. Skyline Networks" style={input} />
                </Field>

                {countries.length > 0 && (
                  <Field text="Country" hint="Sets your currency, phone number format, payment options and licence prices. Change it later under Settings if needed." span>
                    <select value={f.country || 'KE'} onChange={set('country')} style={input}>
                      {countries.map((c) => <option key={c.code} value={c.code}>{c.name} ({c.currency})</option>)}
                    </select>
                  </Field>
                )}

                <Field text="Portal subdomain" hint={subdomainNote} span>
                  <div style={{ display: 'flex', alignItems: 'center' }}>
                    <input
                      value={f.subdomain}
                      onChange={set('subdomain')}
                      placeholder="skyline"
                      style={{ ...input, fontFamily: font.mono, borderRadius: '9px 0 0 9px' }}
                    />
                    <span
                      style={{
                        padding: '11px 12px',
                        border: `1px solid ${color.line}`,
                        borderLeft: 'none',
                        borderRadius: '0 9px 9px 0',
                        background: color.subtleBg,
                        fontSize: 12.5,
                        fontFamily: font.mono,
                        color: color.neutralInk,
                        whiteSpace: 'nowrap',
                      }}
                    >
                      .vibelink.tech
                    </span>
                  </div>
                </Field>

                <Section>About you</Section>
                <Field text="Full name">
                  <input value={f.name} onChange={set('name')} placeholder="Your name" style={input} />
                </Field>

                <Field text="Username" hint="Optional — sign in with this instead of your email.">
                  <input
                    value={f.username}
                    onChange={set('username')}
                    placeholder="asha"
                    autoComplete="off"
                    style={{ ...input, fontFamily: font.mono }}
                  />
                </Field>

                <Field text="Work email" hint="Login details are emailed here on registration.">
                  <input
                    value={f.email}
                    onChange={set('email')}
                    placeholder="you@yourisp.co.ke"
                    autoComplete="username"
                    style={input}
                  />
                </Field>

                <Field text="Phone">
                  <input
                    value={f.phone}
                    onChange={set('phone')}
                    placeholder="07xx xxx xxx"
                    style={{ ...input, fontFamily: font.mono }}
                  />
                </Field>

                <Section>Password</Section>
                <Field text="Password">
                  <SecretInput
                    value={f.password}
                    onChange={set('password')}
                    placeholder="At least 8 characters"
                    autoComplete="new-password"
                    style={input}
                  />
                </Field>

                <Field text="Confirm password">
                  <SecretInput
                    value={f.password2}
                    onChange={set('password2')}
                    onKeyDown={onKey}
                    placeholder="Repeat it"
                    autoComplete="new-password"
                    style={input}
                  />
                </Field>

                <div style={{ gridColumn: '1 / -1' }}>
                  <PasswordHelper
                    inline
                    value={f.password}
                    onSuggest={(p) => setF((s) => ({ ...s, password: p, password2: p }))}
                  />
                </div>
              </div>

              {error && (
                <div
                  style={{
                    background: '#fdf1ec',
                    border: '1px solid #f0d8ce',
                    borderRadius: 9,
                    padding: '11px 13px',
                    fontSize: 12.5,
                    color: color.rust,
                    flex: '0 0 auto',
                  }}
                >
                  {error}
                </div>
              )}

              <button
                type="button"
                onClick={signup}
                disabled={busy}
                style={{ ...cta, padding: 11, flex: '0 0 auto', opacity: busy ? 0.7 : 1 }}
              >
                {busy ? 'Setting up your portal… up to 30 seconds' : 'Create account'}
              </button>

              {/* No "sign in" here. Registration happens on the platform domain
                  and signing in happens on a tenant subdomain, so this link
                  offered a switch to a form that cannot authenticate anybody
                  from this hostname. Shown only where both are possible. */}
              {!only && (
                <span style={{ fontSize: 12, color: color.neutralInk, textAlign: 'center', flex: '0 0 auto' }}>
                  Already have an account?{' '}
                  <span onClick={tab('login')} style={{ fontWeight: 600, color: color.green, cursor: 'pointer' }}>
                    Sign in
                  </span>
                </span>
              )}
            </div>
          )}
        </div>

        <span style={{ fontSize: 11.5, color: color.muted, textAlign: 'center', lineHeight: 1.6 }}>
          Support: support@vibelink.co.ke
        </span>
      </div>
      <Footer company={brandName} floating />
    </div>
  );
}
