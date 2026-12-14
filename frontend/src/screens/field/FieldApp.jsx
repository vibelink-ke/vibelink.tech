import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { color, font } from '../../theme/tokens';
import { api } from '../../api/client';
import { useStore } from '../../state/store';
import Toast from '../../app/Toast';
import FieldJob from './FieldJob';
import FieldNew from './FieldNew';
import { FieldContext, useField } from './fieldContext';
import { FieldCustomers, FieldCustomer } from './FieldCustomers';
import { Btn, Chip, Dot, distanceKm, getAccuratePosition, page, panel, prettyKm, timeAgo } from './fieldKit';
import { cachedGet, queueRemove, retryItem, useQueue } from './offline';
import LeaveCard from '../leave/LeaveCard';
import MyStaffId from '../leave/MyStaffId';

/**
 * The technician app: the same site, installed on a phone (its own manifest, /manifest-field.json),
 * with a separate narrow API (/api/field) that carries service facts and never money.
 *
 * Location is shared only while a shift is open, from this page being open on the phone: a web app
 * cannot track in the background, so the phone screen stays on (a wake lock asks it to) while on shift.
 */
const SEND_EVERY_MS = 45000;
const MAX_SEND_ACCURACY_M = 150;   // matches the server: worse than this is not trusted

export default function FieldApp() {
  const store = useStore();
  const [me, setMe] = useState(null);
  const [pos, setPos] = useState(null);
  const [geoError, setGeoError] = useState('');
  const [watchTry, setWatchTry] = useState(0);   // bumped to start the position watch again after a refusal
  const [blocked, setBlocked] = useState(false);   // location permission refused or taken away during a shift
  const [lastSent, setLastSent] = useState(null);
  const ticketRef = useRef(null);
  const setTicketId = useCallback((id) => { ticketRef.current = id; }, []);

  const loadMe = useCallback(() => api.fieldMe().then(setMe).catch(() => {}), []);
  useEffect(() => { loadMe(); }, [loadMe]);

  // Installing from this page adds the Field app, not the office one.
  useEffect(() => {
    const link = document.querySelector('link[rel="manifest"]');
    const prev = link?.getAttribute('href');
    link?.setAttribute('href', '/manifest-field.json');
    const prevTitle = document.title;
    document.title = 'Field · Vibelink';
    return () => { if (link && prev) link.setAttribute('href', prev); document.title = prevTitle; };
  }, []);

  const shiftActive = !!me?.shift?.active;
  // Off shift, nothing but the Me page (where a shift is started) is shown: no jobs, customers or forms.
  // The office (owner) is not the field team and is not held to it; the server enforces the same rule.
  const { pathname } = useLocation();
  const offShift = !!me && !shiftActive && me.role !== 'owner' && !pathname.startsWith('/field/me');

  useEffect(() => {
    if (!shiftActive) return undefined;
    if (!navigator.geolocation) { setGeoError('This phone cannot share its location.'); return undefined; }
    let last = 0;
    const onPos = (p) => {
      const here = { lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy };
      setPos(here);
      setBlocked(false);
      // A reading this rough is a tower or Wi-Fi guess, not where the phone is: keep the last good one on
      // the map (the server ignores it too) and say why nothing is going out.
      if (here.accuracy > MAX_SEND_ACCURACY_M) {
        setGeoError(`GPS signal is weak (about ${Math.round(here.accuracy)} m) — not shared until it improves. Move into the open.`);
        return;
      }
      setGeoError('');
      const now = Date.now();
      if (now - last < SEND_EVERY_MS) return;
      last = now;
      api.fieldLocation({ ...here, ticketId: ticketRef.current }).then(() => setLastSent(new Date().toISOString())).catch((e) => {
        // The shift was ended somewhere else (the office, another tab): stop showing it as running.
        if (/shift/i.test(e.message ?? '')) loadMe();
      });
    };
    const id = navigator.geolocation.watchPosition(onPos, (e) => {
      // Permission taken away mid-shift: nothing can be shared, so the app stops until it is back on.
      if (e.code === 1) setBlocked(true);
      else setGeoError(e.message || 'Location is off — switch it on to share it.');
    }, {
      enableHighAccuracy: true, maximumAge: 5000, timeout: 30000,
    });
    // Ask the phone not to lock the screen: a locked page stops reporting.
    let lock = null;
    const hold = () => navigator.wakeLock?.request('screen').then((l) => { lock = l; }).catch(() => {});
    hold();
    const again = () => { if (document.visibilityState === 'visible') hold(); };
    document.addEventListener('visibilitychange', again);
    return () => {
      navigator.geolocation.clearWatch(id);
      document.removeEventListener('visibilitychange', again);
      lock?.release?.().catch(() => {});
    };
  }, [shiftActive, loadMe, watchTry]);

  const value = useMemo(() => ({ me, loadMe, pos, geoError, lastSent, setTicketId, shiftActive }),
    [me, loadMe, pos, geoError, lastSent, setTicketId, shiftActive]);

  const tab = ({ isActive }) => ({
    flex: 1, textAlign: 'center', padding: '10px 0 12px', fontSize: 12.5, fontWeight: 600, textDecoration: 'none',
    color: isActive ? color.green : color.muted, borderTop: `2px solid ${isActive ? color.green : 'transparent'}`,
  });

  return (
    <FieldContext.Provider value={value}>
      <div style={{ minHeight: '100vh', background: '#f4f5f2', fontFamily: font.sans, color: color.ink }}>
        <header style={{
          position: 'sticky', top: 0, zIndex: 5, background: '#fff', borderBottom: `1px solid ${color.line}`,
          padding: '10px 14px', display: 'flex', justifyContent: 'space-between', alignItems: 'center',
        }}>
          <div style={{ fontWeight: 700, fontSize: 15 }}>{me?.company ?? 'Field'}</div>
          <Chip tone={shiftActive ? 'green' : 'neutral'}>{shiftActive ? 'On shift' : 'Off shift'}</Chip>
        </header>

        <SyncBanner />

        {offShift ? <ShiftGate /> : (
        <Routes>
          <Route path="/field" element={<Jobs />} />
          <Route path="/field/job/:id" element={<FieldJob />} />
          <Route path="/field/customers" element={<FieldCustomers />} />
          <Route path="/field/customers/:id" element={<FieldCustomer />} />
          <Route path="/field/new" element={<FieldNew />} />
          <Route path="/field/me" element={<Me />} />
          <Route path="*" element={<Navigate to="/field" replace />} />
        </Routes>
        )}

        <nav style={{
          position: 'fixed', left: 0, right: 0, bottom: 0, display: 'flex', background: '#fff',
          borderTop: `1px solid ${color.line}`, zIndex: 5, paddingBottom: 'env(safe-area-inset-bottom)',
        }}>
          <NavLink to="/field" end style={tab}>Jobs</NavLink>
          <NavLink to="/field/customers" style={tab}>Customers</NavLink>
          {(me?.can?.ticket || me?.can?.lead) && <NavLink to="/field/new" style={tab}>New</NavLink>}
          <NavLink to="/field/me" style={tab}>Me</NavLink>
        </nav>
      </div>
      {shiftActive && blocked && (
        <div style={{
          position: 'fixed', inset: 0, zIndex: 50, background: 'rgba(20,28,24,.94)', color: '#fff', display: 'flex',
          flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 14, padding: 28, textAlign: 'center',
        }}>
          <div style={{ fontSize: 20, fontWeight: 700 }}>Location is off</div>
          <div style={{ fontSize: 14.5, lineHeight: 1.5, maxWidth: 340 }}>
            You are on shift, and the office needs your location while you are. Allow location for this app in the browser
            settings, then tap Try again. Or end your shift.
          </div>
          <Btn onClick={() => getAccuratePosition({ maxWaitMs: 8000 }).then(() => { setBlocked(false); setWatchTry((n) => n + 1); }).catch(() => store.toast('Still off — allow location in the browser settings'))}>Try again</Btn>
          <Btn tone="quiet" onClick={() => api.fieldShift('end').then(() => { setBlocked(false); loadMe(); }).catch((e) => store.toast(e.message))}>End shift</Btn>
        </div>
      )}
      <Toast />
    </FieldContext.Provider>
  );
}

/** What is shown instead of any work while off shift. */
function ShiftGate() {
  const navigate = useNavigate();
  return (
    <div style={page}>
      <div style={{ ...panel, gap: 12 }}>
        <div style={{ fontWeight: 700, fontSize: 18 }}>You are off shift</div>
        <div style={{ fontSize: 14, color: '#4a524c', lineHeight: 1.5 }}>
          Jobs, customers and everything else stay hidden until you start your shift, and starting it needs your location switched on.
        </div>
        <Btn onClick={() => navigate('/field/me')}>Go to Me and start my shift</Btn>
      </div>
    </div>
  );
}

const PRIORITY = { critical: 'red', high: 'amber', medium: 'neutral', low: 'neutral' };

function Jobs() {
  const { pos } = useField();
  const navigate = useNavigate();
  const [jobs, setJobs] = useState(null);
  const [error, setError] = useState('');

  const [stale, setStale] = useState(false);
  const { items: queued } = useQueue();
  const load = useCallback(() => cachedGet('jobs', () => api.fieldJobs())
    .then(({ value, stale: s }) => { setJobs(value); setStale(s); setError(''); })
    .catch((e) => setError(e.message)), []);
  useEffect(() => {
    load();
    const id = setInterval(() => { if (!document.hidden) load(); }, 45000);
    return () => clearInterval(id);
  }, [load]);

  // A job whose closing is waiting to send is done as far as this phone is concerned.
  const closing = new Set(queued.filter((q) => q.type === 'close').map((q) => q.payload.jobId));
  const live = (jobs ?? []).filter((j) => !closing.has(j.id));
  const mine = live.filter((j) => j.mine);
  const open = live.filter((j) => !j.mine);

  const card = (j) => {
    const km = distanceKm(pos, j.customer_lat != null ? { lat: Number(j.customer_lat), lng: Number(j.customer_lng) } : null);
    return (
      <div key={j.id} onClick={() => navigate(`/field/job/${j.id}`)} style={{ ...panel, cursor: 'pointer', gap: 6 }}>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <Chip tone={j.kind === 'install' ? 'blue' : 'neutral'}>{j.kind === 'install' ? 'Install' : 'Repair'}</Chip>
          <Chip tone={PRIORITY[j.priority] ?? 'neutral'}>{j.priority}</Chip>
          {j.status === 'in_progress' && <Chip tone="green">In progress</Chip>}
          {km != null && <span style={{ fontSize: 12, color: color.muted, marginLeft: 'auto' }}>{prettyKm(km)} away</span>}
        </div>
        <div style={{ fontWeight: 600, fontSize: 15.5 }}>{j.subject}</div>
        {j.customer_name && (
          <div style={{ fontSize: 13.5, color: '#4a524c' }}>
            <Dot on={j.customer_online} />{j.customer_name}{j.customer_location ? ` · ${j.customer_location}` : ''}
          </div>
        )}
        {j.scheduled_at && (
          <div style={{ fontSize: 13, fontWeight: 600, color: color.green }}>
            Booked: {new Date(j.scheduled_at).toLocaleString('en-KE', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false })}
          </div>
        )}
        <div style={{ fontSize: 12, color: color.muted }}>{j.number} · {timeAgo(j.created_at)}</div>
      </div>
    );
  };

  return (
    <div style={page}>
      <h2 style={{ margin: 0, fontSize: 20 }}>My jobs</h2>
      {stale && <div style={{ ...panel, background: '#fbf0d9', borderColor: '#e9d29a', color: color.amberInk, fontSize: 13.5 }}>No signal — showing the jobs last saved on this phone.</div>}
      {error && <div style={{ ...panel, color: color.rust }}>{error}</div>}
      {jobs === null && !error && <div style={{ color: color.muted }}>Loading…</div>}
      {jobs && !mine.length && <div style={{ ...panel, color: color.muted }}>Nothing is assigned to you right now.</div>}
      {mine.map(card)}
      {open.length > 0 && (
        <>
          <h3 style={{ margin: '10px 0 0', fontSize: 15, color: '#4a524c' }}>Unassigned — take one</h3>
          {open.map(card)}
        </>
      )}
    </div>
  );
}

function Me() {
  const store = useStore();
  const { me, loadMe, pos, geoError, lastSent, shiftActive } = useField();
  const [busy, setBusy] = useState(false);

  const toggle = async () => {
    setBusy(true);
    try {
      if (shiftActive) {
        await api.fieldShift('end');
      } else {
        // A shift needs location: ask now, while a person is looking at the phone, and wait for a fix
        // good enough to trust. Refused or unavailable means no shift, not a shift that shares nothing.
        store.toast('Getting your location…');
        const here = await getAccuratePosition({ targetM: 50, maxWaitMs: 20000 });
        await api.fieldShift('start', here);
      }
      await loadMe();
      store.toast(shiftActive ? 'Shift ended — your location is no longer shared' : 'Shift started — keep this app open');
    } catch (e) {
      store.toast(`Could not change shift: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={page}>
      <h2 style={{ margin: 0, fontSize: 20 }}>{me?.name ?? 'Me'}</h2>
      <div style={panel}>
        <div style={{ fontWeight: 600 }}>{shiftActive ? 'You are on shift' : 'You are off shift'}</div>
        <div style={{ fontSize: 13.5, color: '#4a524c', lineHeight: 1.5 }}>
          {shiftActive
            ? 'Your position is shared with the office while you are on shift. Keep this app open with the screen on; it cannot report from the background.'
            : 'Start your shift when you begin work. Your location is shared with the office only while a shift is running, and never outside it.'}
        </div>
        <Btn onClick={toggle} busy={busy} tone={shiftActive ? 'danger' : 'primary'}>{shiftActive ? 'End shift' : 'Start shift'}</Btn>
        {shiftActive && (
          <div style={{ fontSize: 12.5, color: color.muted }}>
            {pos ? `Location on · accuracy about ${Math.round(pos.accuracy ?? 0)} m` : 'Waiting for a location…'}
            {lastSent ? ` · last sent ${timeAgo(lastSent)}` : ''}
            {geoError ? <div style={{ color: color.rust, marginTop: 4 }}>{geoError}</div> : null}
          </div>
        )}
      </div>
      <div style={panel}>
        <div style={{ fontWeight: 600 }}>Install this app</div>
        <div style={{ fontSize: 13.5, color: '#4a524c', lineHeight: 1.5 }}>
          In Chrome, open the menu and choose <b>Add to Home screen</b>. It then opens like any other app.
        </div>
      </div>
      <MyStaffId compact />
      <LeaveCard />
      <WaitingList />
      {me?.role !== 'technician' && <Btn tone="quiet" href="/">Back to the office</Btn>}
      <Btn tone="quiet" onClick={() => store.signOut()}>Sign out</Btn>
    </div>
  );
}

/** Offline, or work waiting to be sent: always visible, so nobody wonders whether it went through. */
function SyncBanner() {
  const { online, waiting, failed } = useQueue();
  if (online && !waiting && !failed.length) return null;
  const text = !online
    ? `No signal — ${waiting ? `${waiting} item${waiting === 1 ? '' : 's'} waiting to send` : 'what you do is saved on the phone and sent later'}`
    : failed.length ? `${failed.length} item${failed.length === 1 ? '' : 's'} could not be sent — see Me` : `Sending ${waiting} item${waiting === 1 ? '' : 's'}…`;
  return (
    <div style={{ background: failed.length ? '#f9e4df' : '#fbf0d9', color: failed.length ? color.rust : color.amberInk, fontSize: 13, fontWeight: 600, padding: '8px 14px', textAlign: 'center' }}>
      {text}
    </div>
  );
}

const LABEL = { start: 'Start job', note: 'Note', photo: 'Photo', equipment: 'Equipment', close: 'Close job' };

function WaitingList() {
  const { items, refresh } = useQueue();
  if (!items.length) return null;
  return (
    <div style={panel}>
      <div style={{ fontWeight: 600 }}>Waiting to send</div>
      {items.map((i) => (
        <div key={i.id} style={{ fontSize: 13.5, display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}>
          <span>
            {LABEL[i.type] ?? i.type} · {timeAgo(new Date(i.at).toISOString())}
            {i.error && <div style={{ color: color.rust, fontSize: 12.5 }}>Refused: {i.error}</div>}
          </span>
          {i.error && (
            <span style={{ display: 'flex', gap: 10, whiteSpace: 'nowrap' }}>
              <span onClick={() => retryItem(i).then(refresh)} style={{ color: color.green, fontWeight: 600, cursor: 'pointer' }}>Retry</span>
              <span onClick={() => { if (window.confirm('Throw this away? It will not be sent.')) queueRemove(i.id).then(refresh); }} style={{ color: color.rust, fontWeight: 600, cursor: 'pointer' }}>Discard</span>
            </span>
          )}
        </div>
      ))}
    </div>
  );
}
