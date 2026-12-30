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
