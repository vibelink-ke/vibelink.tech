import React, { useEffect, useRef } from 'react';
import { reducedMotion } from './motion';

/**
 * A six-digit code as six separate boxes: typing moves to the next box,
 * Backspace goes back, the arrow keys move, and pasting (or the phone's
 * "fill code from messages") fills every box at once. `onComplete` runs as
 * soon as the sixth digit lands, so nobody has to press a button.
 */
export default function CodeBoxes({ value, onChange, onComplete, length = 6, invalid = false, disabled = false, accent = '#16a34a' }) {
  const refs = useRef([]);
  const digits = Array.from({ length }, (_, i) => value[i] ?? '');

  useEffect(() => { refs.current[0]?.focus(); }, []);
  // A rejected code clears itself, so go back to the first box for the next try.
  useEffect(() => { if (!value) refs.current[0]?.focus(); }, [value]);

  const setAll = (next) => {
    const clean = next.replace(/\D/g, '').slice(0, length);
    onChange(clean);
    refs.current[Math.min(clean.length, length - 1)]?.focus();
    if (clean.length === length) onComplete?.(clean);
  };

  const typeAt = (i, raw) => {
    const d = raw.replace(/\D/g, '');
    if (!d) return;
    if (d.length > 1) { setAll(value.slice(0, i) + d); return; }   // autofill / fast typing
    const next = (value.slice(0, i) + d + value.slice(i + 1)).slice(0, length);
    onChange(next);
    if (i < length - 1) refs.current[i + 1]?.focus();
    if (next.replace(/\D/g, '').length === length) onComplete?.(next);
  };

  const keyAt = (i, e) => {
    if (e.key === 'Backspace') {
      e.preventDefault();
      if (digits[i]) onChange(value.slice(0, i) + value.slice(i + 1));
      else if (i > 0) { onChange(value.slice(0, i - 1) + value.slice(i)); refs.current[i - 1]?.focus(); }
    } else if (e.key === 'ArrowLeft' && i > 0) refs.current[i - 1]?.focus();
    else if (e.key === 'ArrowRight' && i < length - 1) refs.current[i + 1]?.focus();
  };

  const still = reducedMotion();
  return (
    <div style={{ display: 'flex', gap: 'clamp(4px, 1.6vw, 8px)', justifyContent: 'center', width: '100%' }} onPaste={(e) => { e.preventDefault(); setAll(e.clipboardData.getData('text')); }}>
      {digits.map((d, i) => (
        <input
          key={i}
          ref={(el) => { refs.current[i] = el; }}
          value={d}
          onChange={(e) => typeAt(i, e.target.value)}
          onKeyDown={(e) => keyAt(i, e)}
          onFocus={(e) => e.target.select()}
          inputMode="numeric"
          autoComplete={i === 0 ? 'one-time-code' : 'off'}
          aria-label={`Digit ${i + 1} of ${length}`}
          disabled={disabled}
          maxLength={length}
          style={{
            flex: '1 1 0', minWidth: 0, maxWidth: 48, height: 54, padding: 0, boxSizing: 'border-box', textAlign: 'center',
            fontSize: 22, fontWeight: 600, fontFamily: 'inherit',
            borderRadius: 10, outline: 'none',
            border: `1.5px solid ${invalid ? '#dc2626' : d ? accent : 'rgba(127,127,127,.35)'}`,
            background: invalid ? 'rgba(220,38,38,.06)' : d ? 'rgba(22,163,74,.06)' : 'transparent',
            color: 'inherit',
            transition: 'border-color .15s, background .15s, transform .12s',
            transform: d && !still ? 'translateY(-1px)' : 'none',
            boxShadow: d ? '0 2px 6px rgba(18,23,21,.08)' : 'none',
          }}
        />
      ))}
    </div>
  );
}
