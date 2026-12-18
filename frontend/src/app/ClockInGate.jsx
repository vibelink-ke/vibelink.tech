import React, { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { color, font } from '../theme/tokens';
import { useStore } from '../state/store';
import { api } from '../api/client';

/**
 * Every staff member clocks in before working (the staff policy; the server refuses changes until they do, see
 * attendance.js clockGuard). Until then this screen stands in front of the office app and the sales app. Asking for
 * leave and signing documents stay reachable. The owner, and a tenant that turned the rule off, never see it.
 */
const OPEN_PATHS = ['/leave', '/attendance', '/documents', '/my-id'];

export default function ClockInGate({ children }) {
  const store = useStore();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [st, setSt] = useState(undefined);
  const [busy, setBusy] = useState(false);
  const allowed = !!store.session?.perms?.['attendance.clock'] && !store.session?.superAdmin;

  useEffect(() => {
    if (!allowed) return undefined;
    const load = () => api.attendanceMe().then(setSt).catch(() => setSt(null));
    load();
    window.addEventListener('vibelink:clock-changed', load);
    return () => window.removeEventListener('vibelink:clock-changed', load);
  }, [allowed]);

  if (!allowed || st === null || !st?.required || st.active || OPEN_PATHS.some((p) => pathname.startsWith(p))) {
    return st === undefined && allowed ? null : children;
  }

  const clockIn = async () => {
    setBusy(true);
    const pos = await new Promise((resolve) => {
      if (!navigator.geolocation) return resolve({});
      const timer = setTimeout(() => resolve({}), 5000);
      navigator.geolocation.getCurrentPosition(
        (p) => { clearTimeout(timer); resolve({ lat: p.coords.latitude, lng: p.coords.longitude }); },
        () => { clearTimeout(timer); resolve({}); },
        { enableHighAccuracy: false, timeout: 5000, maximumAge: 300000 },
      );
    });
    try {
      const next = await api.attendanceClock('in', pos);
      setSt(next);
      store.toast(next.lateToday > 0 ? `Clocked in — ${next.lateToday} min late today` : 'Clocked in — on time. Have a good day.');
      window.dispatchEvent(new Event('vibelink:clock-changed'));
    } catch (e) { store.toast(e.message); } finally { setBusy(false); }
  };

  const hour = new Date().getHours();
  const hello = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  const first = String(store.session?.name ?? '').split(' ')[0];
  const link = { border: 0, background: 'none', color: color.green, fontWeight: 600, fontSize: 14, cursor: 'pointer', padding: 6 };
  return (
    <div style={{ minHeight: 'calc(100vh / var(--z, 1))', display: 'grid', placeItems: 'center', background: color.pageBg, fontFamily: font.sans, padding: 20 }}>
      <div style={{ background: color.cardBg, border: `1px solid ${color.line}`, borderRadius: 16, padding: '32px 28px', maxWidth: 420, width: '100%', textAlign: 'center', boxShadow: '0 10px 30px -18px rgba(0,0,0,.25)' }}>
        <div style={{ fontSize: 40 }}>🕗</div>
        <div style={{ fontSize: 22, fontWeight: 700, marginTop: 6 }}>{hello}{first ? `, ${first}` : ''}</div>
        <div style={{ fontSize: 14, color: color.muted, marginTop: 8, lineHeight: 1.5 }}>
          Clock in to start work. Your clock-in and clock-out times go to the managers, and lateness is counted from your team's start time.
        </div>
        {st.monthLates > 0 && (
          <div style={{ fontSize: 12.5, color: st.monthLates >= st.lateWarnAfter ? color.rust : color.amberInk, marginTop: 10 }}>
            {st.monthLates} late arrival{st.monthLates === 1 ? '' : 's'} this month{st.monthLates >= st.lateWarnAfter ? ' — a written warning is due under the staff policy' : ''}.
          </div>
        )}
        <button
          type="button"
          onClick={clockIn}
          disabled={busy}
          style={{ marginTop: 20, width: '100%', padding: '14px 18px', borderRadius: 12, border: 0, background: color.green, color: '#fff', fontSize: 16, fontWeight: 700, cursor: busy ? 'default' : 'pointer', opacity: busy ? 0.7 : 1 }}
        >
          {busy ? 'Clocking in…' : 'Clock in'}
        </button>
        <div style={{ display: 'flex', justifyContent: 'center', gap: 8, marginTop: 14, flexWrap: 'wrap' }}>
          <button type="button" style={link} onClick={() => navigate('/attendance?tab=leave')}>Ask for leave</button>
          <button type="button" style={link} onClick={() => navigate('/documents')}>Documents</button>
          <button type="button" style={{ ...link, color: color.muted }} onClick={() => store.signOut()}>Sign out</button>
        </div>
      </div>
    </div>
  );
}
