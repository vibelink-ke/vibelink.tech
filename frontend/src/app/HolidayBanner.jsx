import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';

/** Colours, symbol and falling pieces per kind of holiday. */
function themeFor(id, country) {
  const flag = country && /^[A-Z]{2}$/.test(country)
    ? String.fromCodePoint(...[...country].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65)) : '🎉';
  const theme = baseTheme(id, flag);
  return { ...theme, hang: hangFor(id, flag) };
}

/** What hangs from the card's garland: the same as on the visitors' pages (holidays.js decorTheme). */
function hangFor(id, flag) {
  if (['christmas', 'genna'].includes(id)) return ['🎄', '🔔', '⭐', '🎁', '❄️', '🌺'];
  if (['boxing', 'goodwill'].includes(id)) return ['🎁', '🎀', '🌺', '⭐', '🌸'];
  if (['new_year', 'enkutatash'].includes(id)) return ['🎆', '✨', '🎈', '⭐', '🎉', '🌼'];
  if (['eid_fitr', 'eid_adha'].includes(id)) return ['🌙', '⭐', '🏮', '✨', '🌸'];
  if (['good_friday', 'easter_monday', 'family_day', 'fasika'].includes(id)) return ['🌷', '🐣', '🌸', '🕊️', '🌼', '🥚'];
  if (['labour', 'workers'].includes(id)) return ['🌻', '🌼', '🛠️', '🌺', '⭐'];
  return [flag, '🌺', '🌸', '🌼', flag, '🌻'];
}

function baseTheme(id, flag) {
  if (['christmas', 'genna'].includes(id)) return { bg: 'linear-gradient(135deg, #b3122e 0%, #7a0c1f 45%, #0f5c3a 100%)', icon: '🎄', pieces: ['❄', '❅', '✦', '❆'], accent: '#ffd76a' };
  if (['new_year', 'enkutatash'].includes(id)) return { bg: 'linear-gradient(135deg, #0b1b4d 0%, #3b1c7a 55%, #b8860b 100%)', icon: '🎆', pieces: ['✦', '✧', '★', '•'], accent: '#ffd76a' };
  if (['eid_fitr', 'eid_adha'].includes(id)) return { bg: 'linear-gradient(135deg, #064e3b 0%, #0f766e 55%, #a07d1c 100%)', icon: '🌙', pieces: ['✦', '☆', '✧', '•'], accent: '#f6d77a' };
  if (['good_friday', 'easter_monday', 'family_day', 'fasika'].includes(id)) return { bg: 'linear-gradient(135deg, #5b3fa8 0%, #8a5cd6 50%, #e0a23b 100%)', icon: '🕊️', pieces: ['✿', '❀', '✦', '•'], accent: '#ffe9a8' };
  if (['boxing', 'goodwill'].includes(id)) return { bg: 'linear-gradient(135deg, #0f5c3a 0%, #13795b 50%, #b3122e 100%)', icon: '🎁', pieces: ['❄', '✦', '❅', '•'], accent: '#ffd76a' };
  if (['labour', 'workers'].includes(id)) return { bg: 'linear-gradient(135deg, #1652d9 0%, #0f7a5f 100%)', icon: '🛠️', pieces: ['✦', '•', '✧', '★'], accent: '#ffe08a' };
  // Independence, national, heroes' days and the rest: the country's own flag.
  return { bg: 'linear-gradient(135deg, #111827 0%, #7f1d1d 45%, #065f46 100%)', icon: flag, pieces: ['★', '✦', '•', '✧'], accent: '#ffd76a' };
}

const CSS = `
@keyframes hbFloat { 0%,100% { transform: translateY(0) } 50% { transform: translateY(-8px) } }
@keyframes hbIn { from { opacity: 0; transform: translateY(30px) scale(.95) } to { opacity: 1; transform: none } }
@keyframes hbFall { 0% { transform: translateY(-20px) rotate(0); opacity: 0 } 15% { opacity: .9 } 100% { transform: translateY(210px) rotate(220deg); opacity: 0 } }
@keyframes hbShine { 0% { left: -60% } 60%,100% { left: 130% } }
@keyframes hbPulse { 0%,100% { transform: scale(1) } 50% { transform: scale(1.12) } }
.hb-wrap { position: fixed; right: 22px; bottom: 22px; z-index: 960; width: min(380px, calc(100vw - 28px)); animation: hbIn .6s cubic-bezier(.2,.8,.2,1) both; }
.hb-card { position: relative; overflow: hidden; border-radius: 18px; color: #fff; padding: 18px 18px 16px; box-shadow: 0 18px 50px rgba(10,14,30,.35), 0 0 0 1px rgba(255,255,255,.12) inset; animation: hbFloat 4.5s ease-in-out infinite; }
.hb-card::after { content: ''; position: absolute; top: 0; width: 40%; height: 100%; background: linear-gradient(100deg, transparent, rgba(255,255,255,.18), transparent); animation: hbShine 5s ease-in-out infinite; pointer-events: none; }
.hb-piece { position: absolute; top: -10px; pointer-events: none; animation: hbFall linear infinite; text-shadow: 0 0 6px rgba(255,255,255,.6); }
.hb-icon { font-size: 38px; line-height: 1; animation: hbPulse 2.4s ease-in-out infinite; filter: drop-shadow(0 4px 10px rgba(0,0,0,.35)); }
.hb-btn { border: 0; border-radius: 10px; padding: 8px 14px; font-weight: 700; cursor: pointer; font-size: 13px; }
.hb-garland { position: relative; height: 54px; margin: -18px -18px 4px; pointer-events: none; }
.hb-rope { position: absolute; left: -4%; right: -4%; top: -30px; height: 46px; border-bottom: 2px solid rgba(255,255,255,.55); border-radius: 0 0 50% 50% / 0 0 100% 100%; }
.hb-strand { position: absolute; top: 0; width: 1.5px; margin-left: -0.75px; background: rgba(255,255,255,.55); transform-origin: top center; animation: hbSway 2.4s ease-in-out infinite alternate; }
.hb-strand i { position: absolute; left: 50%; bottom: -19px; transform: translateX(-50%); font-style: normal; font-size: 19px; line-height: 1; filter: drop-shadow(0 2px 3px rgba(0,0,0,.35)); }
@keyframes hbSway { from { transform: rotate(-9deg) } to { transform: rotate(9deg) } }
.hb-letter { display: inline-block; animation: hbWave 2.2s ease-in-out infinite; }
@keyframes hbWave { 0%,60%,100% { transform: translateY(0) } 30% { transform: translateY(-6px) } }
.hb-ticker { position: relative; overflow: hidden; white-space: nowrap; mask-image: linear-gradient(90deg, transparent, #000 8%, #000 92%, transparent); -webkit-mask-image: linear-gradient(90deg, transparent, #000 8%, #000 92%, transparent); }
.hb-ticker span { display: inline-block; padding-left: 100%; animation: hbTick var(--dur, 18s) linear infinite; }
@keyframes hbTick { from { transform: translateX(0) } to { transform: translateX(-100%) } }
@media (prefers-reduced-motion: reduce) { .hb-strand, .hb-letter, .hb-ticker span, .hb-card, .hb-piece { animation: none !important; } .hb-ticker span { padding-left: 0; white-space: normal; } .hb-ticker { white-space: normal; } }
@media (max-width: 640px) { .hb-wrap { right: 14px; left: 14px; bottom: 14px; width: auto; } }
`;

/**
 * On a public holiday in this ISP's country, a greeting from the platform floats in the corner of the dashboard,
 * themed for the day (snow for Christmas, stars for Eid and New Year, the national flag on independence days).
 * Dismissed once per holiday per device. `preview` shows it on demand (admin console) without the server check.
 */
export default function HolidayBanner({ preview = null, onClose = null }) {
  const [h, setH] = useState(null);
  useEffect(() => {
    if (preview) { setH(preview); return; }
    api.holidayToday().then((r) => {
      if (!r?.message) return;
      const key = `vibelink_holiday_seen_${r.id}_${r.date}`;
      if (!localStorage.getItem(key)) setH({ ...r, key });
    }).catch(() => {});
  }, [preview]);
  const pieces = useMemo(() => Array.from({ length: 16 }, (_, i) => ({
    left: `${(i * 37) % 100}%`, delay: `${(i * 0.53) % 6}s`, dur: `${5 + (i % 5)}s`, size: 10 + (i % 4) * 3,
  })), []);
  if (!h) return null;
  const t = themeFor(h.id, h.country);
  const title = h.title ?? `Happy ${h.name}!`;
  const close = () => { if (h.key) localStorage.setItem(h.key, '1'); setH(null); onClose?.(); };

  return (
    <div className="hb-wrap" role="status" aria-live="polite">
      <style>{CSS}</style>
      <div className="hb-card" style={{ background: t.bg }}>
        {pieces.map((p, i) => (
          <span key={i} className="hb-piece" style={{ left: p.left, animationDelay: p.delay, animationDuration: p.dur, fontSize: p.size, color: i % 3 ? '#fff' : t.accent }}>
            {t.pieces[i % t.pieces.length]}
          </span>
        ))}
        <button type="button" onClick={close} aria-label="Close" title="Close"
          style={{ position: 'absolute', top: 10, right: 10, zIndex: 2, border: 0, background: 'rgba(255,255,255,.16)', color: '#fff', width: 26, height: 26, borderRadius: 13, cursor: 'pointer', fontSize: 15, lineHeight: '26px', padding: 0 }}>
          ×
        </button>
        <div className="hb-garland" aria-hidden>
          <div className="hb-rope" />
          {Array.from({ length: 9 }, (_, i) => (
            <span key={i} className="hb-strand" style={{ left: `${((i + 0.5) * 100) / 9}%`, top: Math.round(Math.sin((Math.PI * (i + 0.5)) / 9) * 14), height: 10 + ((i * 7) % 4) * 6, animationDelay: `-${((i * 0.41) % 2.4).toFixed(2)}s` }}>
              <i>{t.hang[i % t.hang.length]}</i>
            </span>
          ))}
        </div>
        <div style={{ position: 'relative', zIndex: 1, display: 'flex', gap: 14, alignItems: 'flex-start' }}>
          <span className="hb-icon" aria-hidden>{t.icon}</span>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingRight: 18 }}>
            <span style={{ fontSize: 11, letterSpacing: '.14em', textTransform: 'uppercase', fontWeight: 700, color: t.accent }}>{h.name}</span>
            <span style={{ fontSize: 19, fontWeight: 800, lineHeight: 1.2, textShadow: '0 2px 10px rgba(0,0,0,.25)' }} aria-label={title}>
              {[...title].map((ch, i) => (
                <span key={i} className="hb-letter" aria-hidden style={{ animationDelay: `${(i * 0.07).toFixed(2)}s` }}>{ch === ' ' ? '\u00a0' : ch}</span>
              ))}
            </span>
            {/* The message runs across the card like a ticker. */}
            <div className="hb-ticker" style={{ fontSize: 13.5, lineHeight: 1.5, color: 'rgba(255,255,255,.95)', '--dur': `${Math.max(12, Math.round(String(h.message).length / 7))}s` }} aria-label={h.message}>
              <span aria-hidden>{h.message}</span>
            </div>
            <div style={{ marginTop: 6 }}>
              <button type="button" className="hb-btn" onClick={close} style={{ background: t.accent, color: '#1a1a1a' }}>
                Thank you {['eid_fitr', 'eid_adha'].includes(h.id) ? '🌙' : '❤'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
