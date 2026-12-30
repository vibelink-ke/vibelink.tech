import React, { useEffect, useRef, useState } from 'react';

/**
 * Small motion helpers, all opt-out for anyone who has asked their device for
 * less motion (prefers-reduced-motion): numbers that count up, a shake for a
 * wrong answer, a drawn tick for success and a confetti burst for a real
 * milestone. Plain CSS keyframes injected once, no animation library.
 */

export const reducedMotion = () => {
  try { return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false; } catch { return false; }
};

let injected = false;
function injectKeyframes() {
  if (injected || typeof document === 'undefined') return;
  injected = true;
  const s = document.createElement('style');
  s.textContent = `
@keyframes vl-shake-0 { 0%,100%{transform:translateX(0)} 15%{transform:translateX(-9px)} 30%{transform:translateX(8px)} 45%{transform:translateX(-6px)} 60%{transform:translateX(5px)} 75%{transform:translateX(-3px)} }
@keyframes vl-shake-1 { 0%,100%{transform:translateX(0)} 15%{transform:translateX(-9px)} 30%{transform:translateX(8px)} 45%{transform:translateX(-6px)} 60%{transform:translateX(5px)} 75%{transform:translateX(-3px)} }
@keyframes vl-pop { 0%{transform:scale(.4);opacity:0} 60%{transform:scale(1.12);opacity:1} 100%{transform:scale(1)} }
@keyframes vl-draw { to { stroke-dashoffset: 0; } }
@keyframes vl-rise { from{transform:translateY(8px);opacity:0} to{transform:none;opacity:1} }
@keyframes vl-confetti { 0%{transform:translate(0,0) rotate(0);opacity:1} 100%{transform:translate(var(--dx),var(--dy)) rotate(var(--rot));opacity:0} }
`;
  document.head.appendChild(s);
}

/** Animates from the last shown number to `target` (from 0 the first time). */
export function useCountUp(target, ms = 750) {
  const [shown, setShown] = useState(reducedMotion() ? target : 0);
  const from = useRef(reducedMotion() ? target : 0);
  useEffect(() => {
    if (!Number.isFinite(target)) { setShown(target); return undefined; }
    if (reducedMotion()) { from.current = target; setShown(target); return undefined; }
    const start = performance.now();
    const a = from.current;
    let raf;
    const step = (now) => {
      const t = Math.min(1, (now - start) / ms);
      const eased = 1 - (1 - t) ** 3;
      const v = a + (target - a) * eased;
      setShown(v);
      from.current = v;
      if (t < 1) raf = requestAnimationFrame(step);
      else from.current = target;
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return shown;
}

/**
 * A value that counts up when it is a number, or a string with one number in it
 * ("KES 6,000", "41", "98.5%"). Anything else is shown as it is.
 */
export function CountUp({ value }) {
  const str = typeof value === 'number' ? String(value) : typeof value === 'string' ? value : null;
  const m = str != null ? /^([^\d-]*)(-?[\d,]+(?:\.\d+)?)(.*)$/.exec(str) : null;
  const num = m ? Number(m[2].replace(/,/g, '')) : NaN;
  const decimals = m && m[2].includes('.') ? m[2].split('.')[1].length : 0;
  const grouped = m ? m[2].includes(',') : false;
  const shown = useCountUp(Number.isFinite(num) ? num : 0);
  if (!m || !Number.isFinite(num)) return <>{value}</>;
  const text = grouped
    ? shown.toLocaleString('en-KE', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
    : shown.toFixed(decimals);
  return <>{m[1]}{text}{m[3]}</>;
}

/** Give a card `animation: shake` and it shakes once each time a new error appears. */
export function useShakeOnError(error) {
  injectKeyframes();
  const [n, setN] = useState(0);
  useEffect(() => { if (error && !reducedMotion()) setN((x) => x + 1); }, [error]);
  return n ? `vl-shake-${n % 2} .45s ease` : 'none';
}

/** A circle that pops in with a tick drawn inside it. */
export function SuccessTick({ size = 64, tint = '#16a34a' }) {
  injectKeyframes();
  const r = reducedMotion();
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" style={{ animation: r ? 'none' : 'vl-pop .45s ease-out both' }} aria-hidden="true">
      <circle cx="32" cy="32" r="30" fill={tint} opacity=".12" />
      <circle cx="32" cy="32" r="22" fill={tint} />
      <path d="M22 33 l7 7 l13 -15" fill="none" stroke="#fff" strokeWidth="4.5" strokeLinecap="round" strokeLinejoin="round"
        style={{ strokeDasharray: 40, strokeDashoffset: r ? 0 : 40, animation: r ? 'none' : 'vl-draw .4s .25s ease-out forwards' }} />
    </svg>
  );
}

/** Confetti from a point on screen (the middle by default); cleans itself up. */
export function burstConfetti({ x = window.innerWidth / 2, y = window.innerHeight / 2.4, pieces = 70 } = {}) {
  if (typeof document === 'undefined' || reducedMotion()) return;
  injectKeyframes();
  const colors = ['#16a34a', '#f59e0b', '#3b82f6', '#ef4444', '#a855f7', '#14b8a6', '#facc15'];
  const layer = document.createElement('div');
  layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:9999;overflow:hidden';
  for (let i = 0; i < pieces; i++) {
    const p = document.createElement('span');
    const angle = Math.random() * Math.PI * 2;
    const dist = 120 + Math.random() * 260;
    const w = 6 + Math.random() * 6;
    p.style.cssText = `position:absolute;left:${x}px;top:${y}px;width:${w}px;height:${w * 0.45}px;border-radius:2px;`
      + `background:${colors[i % colors.length]};--dx:${Math.cos(angle) * dist}px;--dy:${Math.sin(angle) * dist + 160}px;`
      + `--rot:${Math.random() * 720 - 360}deg;animation:vl-confetti ${0.9 + Math.random() * 0.7}s cubic-bezier(.15,.7,.4,1) forwards`;
    layer.appendChild(p);
  }
  document.body.appendChild(layer);
  setTimeout(() => layer.remove(), 1800);
}

export const riseIn = (delayMs = 0) => (reducedMotion() ? {} : (injectKeyframes(), { animation: `vl-rise .35s ${delayMs}ms ease-out both` }));

/* ── shimmer placeholders ─────────────────────────────────── */

let shimmerInjected = false;
function injectShimmer() {
  if (shimmerInjected || typeof document === 'undefined') return;
  shimmerInjected = true;
  const s = document.createElement('style');
  s.textContent = `
@keyframes vl-shimmer { 0% { background-position: 100% 0; } 100% { background-position: 0 0; } }
.vl-shimmer { background: linear-gradient(90deg, rgba(127,127,127,.11) 30%, rgba(127,127,127,.26) 50%, rgba(127,127,127,.11) 70%);
  background-size: 300% 100%; animation: vl-shimmer 1.3s ease-in-out infinite; }
@media (prefers-reduced-motion: reduce) { .vl-shimmer { animation: none; } }
`;
  document.head.appendChild(s);
}

/** One grey bar with light sweeping across it, standing in for text that is still loading. */
export function Shimmer({ w = '100%', h = 12, r = 6, style }) {
  injectShimmer();
  return <span className="vl-shimmer" aria-hidden="true" style={{ display: 'block', width: w, height: h, borderRadius: r, ...style }} />;
}

/** A table that is still loading: a header strip and a few rows of bars. */
export function ShimmerRows({ rows = 6, cols = 4 }) {
  const n = Math.max(2, Math.min(cols, 6));
  return (
    <div role="status" aria-label="Loading" style={{ display: 'flex', flexDirection: 'column', gap: 14, padding: '18px 16px' }}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} style={{ display: 'grid', gridTemplateColumns: `repeat(${n}, 1fr)`, gap: 18, alignItems: 'center' }}>
          {Array.from({ length: n }, (__, j) => (
            <Shimmer key={j} h={i === 0 ? 9 : 12} w={`${[88, 64, 74, 52, 80, 60][(i + j) % 6]}%`} style={{ opacity: i === 0 ? 0.7 : 1 }} />
          ))}
        </div>
      ))}
    </div>
  );
}

/**
 * Stands in for a whole screen while its code downloads. Shows nothing for the
 * first moment, so a fast connection never sees it flash.
 */
export function PageShimmer({ delay = 200 }) {
  const [show, setShow] = useState(false);
  useEffect(() => { const t = setTimeout(() => setShow(true), delay); return () => clearTimeout(t); }, [delay]);
  if (!show) return null;
  const card = { border: '1px solid rgba(127,127,127,.18)', borderRadius: 12, padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: 10 };
  return (
    <div role="status" aria-label="Loading" style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <Shimmer w={260} h={22} />
        <Shimmer w={180} h={11} />
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 14 }}>
        {[0, 1, 2, 3].map((i) => (
          <div key={i} style={card}><Shimmer w="45%" h={9} /><Shimmer w="70%" h={22} /><Shimmer w="55%" h={10} /></div>
        ))}
      </div>
      <div style={{ ...card, padding: 0 }}><ShimmerRows rows={7} cols={5} /></div>
    </div>
  );
}

/**
 * A ring of light from any button the moment it is pressed (theme/interactions.css draws it).
 * One listener for the whole app instead of one per button; returns its own clean-up.
 */
export function installPressGlow() {
  if (typeof document === 'undefined') return () => {};
  const onDown = (e) => {
    const el = e.target?.closest?.('button:not(:disabled), [role="button"]');
    if (!el || reducedMotion()) return;
    el.classList.remove('vl-pressed');
    void el.offsetWidth;   // restart the animation on a quick second press
    el.classList.add('vl-pressed');
    clearTimeout(el.__vlPress);
    el.__vlPress = setTimeout(() => el.classList.remove('vl-pressed'), 520);
  };
  document.addEventListener('pointerdown', onDown, true);
  return () => document.removeEventListener('pointerdown', onDown, true);
}

/** Marks the page as scrolled (html.vl-scrolled) so the top bar can cast a shadow over what passes under it. */
export function installScrollShadow() {
  if (typeof window === 'undefined') return () => {};
  let on = null;
  const check = () => {
    const now = window.scrollY > 4;
    if (now !== on) { on = now; document.documentElement.classList.toggle('vl-scrolled', now); }
  };
  check();
  window.addEventListener('scroll', check, { passive: true });
  return () => window.removeEventListener('scroll', check);
}
