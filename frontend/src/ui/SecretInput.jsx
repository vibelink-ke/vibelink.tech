import React, { useState } from 'react';

/**
 * A password / key box with two small buttons inside its right edge:
 * an eye to show or hide what is typed, and Copy once there is something
 * to copy. Used for every password and secret field, so a key pasted into a
 * form (or loaded back from what was saved) can be checked and copied
 * instead of being a row of dots nobody can verify.
 *
 * Takes the same props as <input>; `style` is the input's own style.
 * Pass copy={false} where copying makes no sense (signing in).
 */
export default function SecretInput({ style, wrapStyle, copy = true, value, ...rest }) {
  const [show, setShow] = useState(false);
  const [copied, setCopied] = useState(false);
  const has = value != null && String(value) !== '';
  const canCopy = copy && has;

  const doCopy = async () => {
    const text = String(value);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Clipboard API needs a secure context; fall back to the old way.
      const t = document.createElement('textarea');
      t.value = text;
      t.style.position = 'fixed';
      t.style.opacity = '0';
      document.body.appendChild(t);
      t.select();
      try { document.execCommand('copy'); } catch { /* nothing more to try */ }
      t.remove();
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const btn = {
    border: 0, background: 'transparent', cursor: 'pointer', padding: 5, margin: 0,
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    color: '#6b736d', borderRadius: 6, lineHeight: 0,
  };

  return (
    <div style={{ position: 'relative', width: '100%', ...wrapStyle }}>
      <input
        {...rest}
        value={value}
        type={show ? 'text' : 'password'}
        style={{ ...style, width: '100%', boxSizing: 'border-box', paddingRight: canCopy ? 66 : 38 }}
      />
      <div style={{ position: 'absolute', right: 5, top: 0, bottom: 0, display: 'flex', alignItems: 'center', gap: 1 }}>
        {canCopy && (
          <button type="button" onClick={doCopy} title={copied ? 'Copied' : 'Copy'} aria-label="Copy" style={{ ...btn, color: copied ? '#0f7a5f' : btn.color }}>
            {copied ? (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6 9 17l-5-5" /></svg>
            ) : (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
            )}
          </button>
        )}
        <button type="button" onClick={() => setShow((s) => !s)} title={show ? 'Hide' : 'Show'} aria-label={show ? 'Hide' : 'Show'} aria-pressed={show} style={btn}>
          {show ? (
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" /><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" /><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24" /><path d="m1 1 22 22" /></svg>
          ) : (
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" /><circle cx="12" cy="12" r="3" /></svg>
          )}
        </button>
      </div>
    </div>
  );
}
