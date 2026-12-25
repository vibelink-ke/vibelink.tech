import React, { useEffect, useState } from 'react';
import { api } from '../api/client';

/**
 * On a public holiday in this ISP's country, a greeting from the platform across the top of the dashboard.
 * Dismissed once per holiday per device.
 */
export default function HolidayBanner() {
  const [h, setH] = useState(null);
  useEffect(() => {
    api.holidayToday().then((r) => {
      if (!r?.message) return;
      const key = `vibelink_holiday_seen_${r.id}_${r.date}`;
      if (!localStorage.getItem(key)) setH({ ...r, key });
    }).catch(() => {});
  }, []);
  if (!h) return null;
  return (
    <div style={{
      position: 'fixed', left: '50%', top: 12, transform: 'translateX(-50%)', zIndex: 950, maxWidth: 'min(640px, calc(100vw - 24px))',
      background: 'linear-gradient(90deg, #0f7a5f, #1652d9)', color: '#fff', borderRadius: 12, padding: '10px 14px',
      boxShadow: '0 10px 28px rgba(20,26,23,.22)', display: 'flex', gap: 12, alignItems: 'center', fontSize: 13.5,
    }}>
      <span style={{ fontSize: 20 }} aria-hidden>🎉</span>
      <span style={{ flex: 1, lineHeight: 1.45 }}>{h.message}</span>
      <button type="button" onClick={() => { localStorage.setItem(h.key, '1'); setH(null); }}
        style={{ border: 0, background: 'rgba(255,255,255,.2)', color: '#fff', borderRadius: 8, padding: '5px 10px', cursor: 'pointer', fontWeight: 600 }}>
        Thank you
      </button>
    </div>
  );
}
