import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { color, font, radius, TOPBAR_H, cur } from '../theme/tokens';
import { useStore } from '../state/store';
import { useMediaQuery } from './useMediaQuery';
import { api } from '../api/client';
import useLicence from './useLicence';
import { isPlatformHost } from './host';
import { Button, Drawer, Field, Input, Textarea } from '../ui/primitives';
import CommandPalette from './CommandPalette';

const chip = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  padding: '5px 10px',
  border: `1px solid ${color.line}`,
  borderRadius: radius.md,
  background: color.subtleBg,
  whiteSpace: 'nowrap',
  flex: '0 0 auto',
  cursor: 'pointer',
  fontSize: 12,
};


/**
 * "What's new" — see platform_updates in schema.sql. A tenant admin sees
 * every update the platform owner has posted, oldest badge cleared the
 * moment they open the drawer; the platform owner additionally gets a form
 * right here to post the next one, so shipping a feature and telling every
 * tenant about it are the same click rather than two separate systems.
 */
function UpdatesBell({ store }) {
  const [open, setOpen] = useState(false);
  const [composing, setComposing] = useState(false);
  const [form, setForm] = useState({ title: '', body: '' });
  const [busy, setBusy] = useState(false);
  const [items, setItems] = useState(store.updates.items);

  const openDrawer = () => {
    setOpen(true);
    setItems(store.updates.items);
    if (store.updates.unread > 0) store.markUpdatesSeen();
  };

  const post = async () => {
    if (!form.title.trim() || !form.body.trim()) return store.toast('Title and body are both required');
    setBusy(true);
    try {
      const u = await api.createPlatformUpdate(form);
      setItems((xs) => [u, ...xs]);
      setForm({ title: '', body: '' });
      setComposing(false);
      store.toast('Posted — every tenant will see it');
    } catch (e) {
      store.toast(`Could not post: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (u) => {
    if (!window.confirm(`Delete "${u.title}"? This removes it for every tenant.`)) return;
    try {
      await api.deletePlatformUpdate(u.id);
      setItems((xs) => xs.filter((x) => x.id !== u.id));
    } catch (e) {
      store.toast(`Could not delete: ${e.message}`);
    }
  };

  return (
    <>
      <div style={{ ...chip, position: 'relative' }} onClick={openDrawer} title="What's new">
        <span className={store.updates.unread > 0 ? 'vl-bell-ring' : undefined} style={{ color: color.neutralInk }}>🔔</span>
        {store.updates.unread > 0 && (
          <span
            className="vl-badge"
            style={{
              position: 'absolute', top: -4, right: -4, minWidth: 15, height: 15, borderRadius: radius.pill,
              background: color.rust, color: '#fff', fontSize: 9.5, fontWeight: 700,
              display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '0 3px',
            }}
          >
            {store.updates.unread}
          </span>
        )}
      </div>

      <Drawer open={open} title="What's new" onClose={() => setOpen(false)} width={480}>
        {store.isPlatformOwner && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingBottom: 14, borderBottom: `1px solid ${color.line}`, marginBottom: 4 }}>
            {composing ? (
              <>
                <Field label="Title">
                  <Input value={form.title} onChange={(e) => setForm((s) => ({ ...s, title: e.target.value }))} placeholder="e.g. Platform-collect settlements" />
                </Field>
                <Field label="What changed">
                  <Textarea rows={4} value={form.body} onChange={(e) => setForm((s) => ({ ...s, body: e.target.value }))} placeholder="Plain language — this is what every tenant reads." />
                </Field>
                <div style={{ display: 'flex', gap: 8 }}>
                  <Button onClick={() => setComposing(false)}>Cancel</Button>
                  <Button variant="primary" onClick={post} disabled={busy}>{busy ? 'Posting…' : 'Post to all tenants'}</Button>
                </div>
              </>
            ) : (
              <Button variant="primary" onClick={() => setComposing(true)}>+ Post an update</Button>
            )}
          </div>
        )}
        {items.length === 0 ? (
          <div style={{ fontSize: 13, color: color.muted, padding: '8px 0' }}>Nothing posted yet.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            {items.map((u) => (
              <div key={u.id} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}>
                  <span style={{ fontWeight: 600, fontSize: 14 }}>{u.title}</span>
                  <span style={{ fontSize: 11, color: color.muted, whiteSpace: 'nowrap' }}>
                    {new Date(u.created_at).toLocaleDateString('en-KE', { day: '2-digit', month: 'short' })}
                  </span>
                </div>
                <p style={{ margin: 0, fontSize: 13, color: color.inkSoft, whiteSpace: 'pre-wrap' }}>{u.body}</p>
                {store.isPlatformOwner && (
                  <span onClick={() => remove(u)} style={{ fontSize: 11.5, color: color.rust, cursor: 'pointer', alignSelf: 'flex-start' }}>
                    Delete
                  </span>
                )}
              </div>
            ))}
          </div>
        )}
      </Drawer>
    </>
  );
}

/**
 * Clock in / clock out (attendance.js), for every staff login. A technician's shift in the field app is the same
 * clock-in, so this shows them on as well. The position is sent when the browser gives it quickly; it is not required.
 */
function ClockChip() {
  const store = useStore();
  const [st, setSt] = useState(null);
  const [busy, setBusy] = useState(false);
  const allowed = !!store.session?.perms?.['attendance.clock'] && !store.session?.superAdmin;
  const load = () => api.attendanceMe().then(setSt).catch(() => {});
  useEffect(() => {
    if (!allowed) return undefined;
    load();
    const t = setInterval(load, 120000);
    window.addEventListener('vibelink:clock-changed', load);
    return () => { clearInterval(t); window.removeEventListener('vibelink:clock-changed', load); };
  }, [allowed]);   // eslint-disable-line react-hooks/exhaustive-deps
  if (!allowed || !st || st.none) return null;
  const where = () => new Promise((resolve) => {
    if (!navigator.geolocation) return resolve({});
    const done = (v) => resolve(v);
    const timer = setTimeout(() => done({}), 4000);
    navigator.geolocation.getCurrentPosition(
      (p) => { clearTimeout(timer); done({ lat: p.coords.latitude, lng: p.coords.longitude }); },
      () => { clearTimeout(timer); done({}); },
      { enableHighAccuracy: false, timeout: 4000, maximumAge: 300000 },
    );
  });
  const toggle = async () => {
    const out = st.active;
    if (out && !window.confirm('Clock out now?')) return;
    setBusy(true);
    try {
      const next = await api.attendanceClock(out ? 'out' : 'in', await where());
      setSt(next);
      window.dispatchEvent(new Event('vibelink:clock-changed'));
      if (out) store.toast('Clocked out');
      else store.toast(next.lateToday > 0 ? `Clocked in — ${next.lateToday} min late today` : 'Clocked in — on time');
    } catch (e) { store.toast(e.message); } finally { setBusy(false); }
  };
  const since = st.since ? new Date(st.since).toLocaleTimeString('en-KE', { hour: '2-digit', minute: '2-digit' }) : '';
  return (
    <div
      onClick={busy ? undefined : toggle}
      title={st.active
        ? `Clocked in since ${since}${st.kind === 'field' ? ' (field app)' : ''}. ${st.monthLates} late arrival(s) this month. Click to clock out.`
        : `Not clocked in. ${st.monthLates} late arrival(s) this month. Click to clock in.`}
      style={{ ...chip, background: st.active ? '#e6f8ee' : color.amberBg, borderColor: st.active ? '#9bd8b4' : color.amber, fontWeight: 600, opacity: busy ? 0.6 : 1 }}
    >
      <span style={{ width: 8, height: 8, borderRadius: 4, background: st.active ? '#1f9d55' : color.amber }} />
      <span style={{ color: st.active ? '#145c33' : color.amberInk }}>{busy ? '…' : st.active ? `In since ${since}` : 'Clock in'}</span>
    </div>
  );
}

/** "2 to sign": staff documents (the policy, a contract) waiting for this person's signature. */
function DocsChip() {
  const store = useStore();
  const navigate = useNavigate();
  const [n, setN] = useState(0);
  const allowed = !!store.session?.perms?.['documents.sign'] && !store.session?.superAdmin;
  useEffect(() => {
    if (!allowed) return undefined;
    const load = () => api.myStaffDocs().then((rows) => setN(rows.filter((r) => r.needsSigning && r.required).length)).catch(() => {});
    load();
    const t = setInterval(load, 300000);
    window.addEventListener('vibelink:docs-changed', load);
    return () => { clearInterval(t); window.removeEventListener('vibelink:docs-changed', load); };
  }, [allowed]);
  if (!allowed || !n) return null;
  return (
    <div onClick={() => navigate('/documents')} title="Documents waiting for your signature" style={{ ...chip, background: color.amberBg, borderColor: color.amber, fontWeight: 600, color: color.amberInk }}>
      ✍ {n} to sign
    </div>
  );
}

export default function Topbar() {
  const store = useStore();
  const isMobile = useMediaQuery('(max-width: 900px)');
  const navigate = useNavigate();
  const licence = useLicence();
  const [, setNow] = useState(0);   // re-render every 30s so the licence countdown keeps counting
  useEffect(() => { const t = setInterval(() => setNow((n) => n + 1), 30000); return () => clearInterval(t); }, []);
  // The search window (CommandPalette): the box below opens it, and so does Ctrl K (Cmd K on a Mac) from any screen.
  const [paletteOpen, setPaletteOpen] = useState(false);
  useEffect(() => {
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && String(e.key).toLowerCase() === 'k') { e.preventDefault(); setPaletteOpen((o) => !o); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);


  const sms = store.smsCredits;             // null until the first read comes back
  const known = sms != null;
  const smsConfigured = sms?.configured;
  // Own gateway credits when set up; otherwise the platform's shared
  // fallback balance — the same either-or the Settings and Buy-credits UI
  // already show, so this chip never reads "0 / not set" while a working
  // fallback is actually covering every send.
  const platformBalance = store.smsGateways?.platformBalance ?? 0;
  const credits = smsConfigured ? (sms?.credits ?? 0) : platformBalance;

  return (
    <header
      className="vl-topbar"
      style={{
        height: TOPBAR_H,
        flex: `0 0 ${TOPBAR_H}px`,
        background: color.cardBg,
        borderBottom: `1px solid ${color.line}`,
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        padding: '0 20px',
        position: 'sticky',
        top: 0,
        zIndex: 20,
        // The chips are fixed-width and there are more of them than fit on a
        // phone, so let the bar scroll rather than clipping the last one.
        overflowX: 'auto',
        overflowY: 'hidden',
      }}
    >
      {/* The way back to the pages once the drawer is closed. Desktop keeps the
          sidebar pinned, so it would only be clutter there. */}
      {isMobile && (
        <button
          type="button"
          onClick={() => store.setNavOpen(!store.navOpen)}
          aria-label="Menu"
          aria-expanded={store.navOpen}
          style={{
            border: `1px solid ${color.line}`, background: color.subtleBg,
            borderRadius: radius.md, cursor: 'pointer', fontSize: 15,
            lineHeight: 1, padding: '7px 10px', flex: '0 0 auto', color: color.ink,
          }}
        >
          ☰
        </button>
      )}

      <button
        type="button"
        onClick={() => setPaletteOpen(true)}
        aria-label="Search"
        aria-keyshortcuts="Control+K Meta+K"
        style={{
          display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px', flex: '1 1 auto', minWidth: 110, maxWidth: 380,
          border: `1px solid ${color.line}`, borderRadius: radius.md, background: color.subtleBg, cursor: 'text', textAlign: 'left',
          font: 'inherit', color: color.mutedSoft,
        }}
      >
        <span style={{ fontSize: 13 }}>⌕</span>
        <span style={{ flex: '1 1 0', minWidth: 0, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>Search account, phone, M-Pesa code…</span>
        {!isMobile && (
          <kbd style={{ font: `500 11px ${font.mono}`, padding: '1px 6px', border: `1px solid ${color.line}`, borderRadius: 5, color: color.muted, flex: 'none' }}>
            {isMac ? '⌘ K' : 'Ctrl K'}
          </kbd>
        )}
      </button>
      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} />

      <div style={{ flex: '1 1 0', minWidth: 0 }} />

      <UpdatesBell store={store} />

      <div
        style={chip}
        onClick={() => navigate('/settings?tab=sms')}
        title={!known ? 'Checking SMS balance…' : smsConfigured ? 'SMS gateway connected' : 'No gateway of your own — sending through the platform default'}
      >
        <span style={{ color: color.neutralInk }}>SMS</span>
        <span
          style={{
            fontFamily: font.mono,
            fontSize: 12.5,
            fontWeight: 500,
            color: !known ? color.muted : credits > 0 ? color.green : color.rust,
          }}
        >
          {known ? credits.toLocaleString() : '—'}
        </span>
        <span style={{ fontSize: 10.5, color: color.muted }}>
          {smsConfigured ? sms.provider : known ? 'system default' : 'checking…'}
        </span>
      </div>

      {(() => {
        // Days left on the licence, counting down; red once it is nearly gone or
        // has gone. Opens the billing page for anyone allowed to see it.
        const days = licence?.daysLeft;
        const expired = !!licence?.readOnly;
        let text = '—';
        let tone = color.neutralInk;
        if (expired) {
          text = licence.trialEnded ? 'Trial ended' : 'Expired';
          tone = color.rust;
        } else if (licence?.lockAt) {
          // Counts down to the exact moment access stops, not just whole days.
          const ms = new Date(licence.lockAt).getTime() - Date.now();
          const mins = Math.max(0, Math.floor(ms / 60000));
          const d = Math.floor(mins / 1440);
          const h = Math.floor((mins % 1440) / 60);
          const m = mins % 60;
          text = d >= 2 ? `${d} days ${h}h` : d === 1 ? `1 day ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
          if (licence.trial) text = `Trial · ${text}`;
          tone = ms <= 3 * 86400000 ? color.rust : ms <= 14 * 86400000 ? color.amberInk : '#0f7a5f';
        } else if (days != null) {
          const unit = days === 1 ? 'day' : 'days';
          text = days <= 0 ? 'Ends today' : `${days} ${unit}`;
          if (licence.trial) text = `Trial · ${text}`;
          tone = days <= 3 ? color.rust : days <= 14 ? color.amberInk : '#0f7a5f';
        } else if (licence) {
          text = 'No end date';
        }
        const canOpen = !!store.session?.perms?.['billing.view'];
        const ends = licence?.licenceEnds
          ? new Date(String(licence.licenceEnds).slice(0, 10) + 'T00:00:00Z')
              .toLocaleDateString('en-KE', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
          : null;
        return (
          <div
            style={{ ...chip, cursor: canOpen ? 'pointer' : 'default', background: color.tileBg }}
            title={`${ends ? `Licence ends ${ends}` : 'Licence'}${canOpen && licence?.amountDue > 0 ? ` · KES ${Number(licence.amountDue).toLocaleString('en-KE')} due` : ''}${canOpen ? ' — click for billing' : ''}`}
            onClick={canOpen ? () => navigate('/licence') : undefined}
          >
            <span style={{ color: color.neutralInk }}>Licence</span>
            <span style={{ fontFamily: font.mono, fontSize: 12.5, fontWeight: 600, color: tone }}>{text}</span>
          </div>
        );
      })()}

      <DocsChip />
      <ClockChip />

      <div style={{ ...chip, background: '#fff', fontWeight: 500 }} onClick={() => store.setDark(!store.dark)}>
        {store.dark ? '☀ Light' : '☾ Dark'}
      </div>
      <div style={{ ...chip, background: '#fff', fontWeight: 500 }} onClick={() => store.setGlass(!store.glass)} title="Frosted glass look on every page">
        {store.glass ? '▢ Plain' : '✦ Glass'}
      </div>

      {/* Only a super admin can actually reach the platform screens, so the
          toggle is theirs alone — everyone else just sees their tenant. */}
      {store.session?.superAdmin && isPlatformHost() ? (
        <div
          onClick={() => store.setRole(store.role === 'owner' ? 'tenant' : 'owner')}
          title="Switch between platform-owner and tenant view"
          style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '5px 8px', fontSize: 11.5, color: color.muted, cursor: 'pointer', whiteSpace: 'nowrap' }}
        >
          <span>🔒</span>
          <span>{store.role === 'owner' ? 'Platform owner' : 'Tenant'}</span>
        </div>
      ) : (
        <div
          title={store.session?.company ?? ''}
          style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '5px 8px', fontSize: 11.5, color: color.muted, whiteSpace: 'nowrap' }}
        >
          <span>🏢</span>
          <span>{store.session?.company ?? 'Tenant'}</span>
        </div>
      )}
    </header>
  );
}
