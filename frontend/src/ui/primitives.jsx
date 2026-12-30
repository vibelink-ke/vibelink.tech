import React, { useContext, useEffect, useRef, useState } from 'react';
import { StoreContext } from '../state/store';
import { CountUp, Shimmer, ShimmerRows, reducedMotion } from './motion';
import { zoomFactor } from './zoom';
import { createPortal } from 'react-dom';
import { color, font, radius, toneFor } from '../theme/tokens';
import { useTable, TableToolbar, TableFooter, SelectionHint } from './paging';
import SecretInput from './SecretInput';

/* ── layout ───────────────────────────────────────────────── */

export function Screen({ title, subtitle, actions, children }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {(title || actions) && (
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {title && <h1 style={{ margin: 0, fontSize: 24, fontWeight: 600, letterSpacing: '-.02em', color: color.ink }}>{title}</h1>}
            {subtitle && <p style={{ margin: 0, fontSize: 13.5, color: color.neutralInk }}>{subtitle}</p>}
          </div>
          {actions && <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>{actions}</div>}
        </div>
      )}
      {children}
    </div>
  );
}

export function Card({ title, subtitle, actions, pad = 16, children, style }) {
  return (
    <section
      style={{
        background: color.cardBg,
        border: `1px solid ${color.line}`,
        borderRadius: radius.lg,
        display: 'flex',
        flexDirection: 'column',
        minWidth: 0,
        ...style,
      }}
    >
      {(title || actions) && (
        <header
          style={{
            padding: '13px 16px',
            borderBottom: `1px solid ${color.line}`,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
            {title && <span style={{ fontSize: 13.5, fontWeight: 600, color: color.ink }}>{title}</span>}
            {subtitle && <span style={{ fontSize: 12, color: color.muted }}>{subtitle}</span>}
          </div>
          {actions && <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>{actions}</div>}
        </header>
      )}
      <div style={{ padding: pad, minWidth: 0 }}>{children}</div>
    </section>
  );
}

export const Grid = ({ min = 220, gap = 12, children, style }) => (
  <div
    style={{
      display: 'grid',
      gridTemplateColumns: `repeat(auto-fit, minmax(${min}px, 1fr))`,
      gap,
      ...style,
    }}
  >
    {children}
  </div>
);

/* ── data display ─────────────────────────────────────────── */

export function Stat({ label, value, hint, tone }) {
  const storeLoading = useContext(StoreContext)?.loading;
  return (
    <div
      style={{
        background: color.cardBg,
        border: `1px solid ${color.line}`,
        borderRadius: radius.lg,
        padding: '16px 18px',
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        minWidth: 0,
      }}
    >
      <span style={{ fontSize: 11.5, fontWeight: 600, letterSpacing: '.06em', color: color.muted, textTransform: 'uppercase' }}>
        {label}
      </span>
      {storeLoading ? <Shimmer w="62%" h={24} style={{ margin: '2px 0' }} /> : <span style={{ fontFamily: font.mono, fontSize: 24, color: tone ?? color.ink }}><CountUp value={value} /></span>}
      {hint && <span style={{ fontSize: 12.5, color: color.neutralInk }}>{hint}</span>}
    </div>
  );
}

export function Badge({ children, tone }) {
  const t = typeof tone === 'object' ? tone : toneFor(tone ?? children);
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        padding: '2px 8px',
        borderRadius: radius.pill,
        background: t.bg,
        color: t.fg,
        fontSize: 11.5,
        fontWeight: 600,
        whiteSpace: 'nowrap',
      }}
    >
      {children}
    </span>
  );
}

export const Mono = ({ children, style }) => (
  <span style={{ fontFamily: font.mono, fontSize: 12.5, ...style }}>{children}</span>
);

export const Dot = ({ on = true }) => (
  <span
    style={{
      width: 7,
      height: 7,
      borderRadius: radius.pill,
      background: on ? color.mint : color.rust,
      display: 'inline-block',
      animation: on ? 'pulseDot 2s infinite' : 'none',
    }}
  />
);

/**
 * Table. `columns` is [{ key, label, align, width, render }].
 * Scrolls inside its own container so the page never scrolls sideways.
 * Every list comes in batches (20 / 50 / 100) with a search box (toolbar="never" for a short report table); `select` adds a
 * tickable first column ({ selected: Set, setSelected, id: (row) => id }).
 */
export function Table({ columns, rows, empty = 'Nothing here yet', rowKey = (_, i) => i, onRowClick, select, toolbar = 'always' }) {
  const t = useTable(rows);
  // While the app's data is still on its way, an empty table is not "nothing here yet": show where the rows will be.
  const storeLoading = useContext(StoreContext)?.loading;
  if (!rows?.length) return storeLoading ? <ShimmerRows cols={columns?.length ?? 4} /> : <Empty>{empty}</Empty>;

  // A tickable first column: the header box ticks the batch on screen; "Select all N"
  // (in the toolbar) reaches past it to every match.
  const pageIds = select ? t.pageRows.map(select.id) : [];
  const pagePicked = pageIds.length > 0 && pageIds.every((id) => select.selected.has(id));
  const togglePage = () => {
    const n = new Set(select.selected);
    pageIds.forEach((id) => (pagePicked ? n.delete(id) : n.add(id)));
    select.setSelected(n);
  };
  const cols = select
    ? [
        {
          key: '__select',
          label: <input type="checkbox" checked={pagePicked} onChange={togglePage} aria-label="Select this page" style={{ cursor: 'pointer' }} />,
          width: 26,
          render: (r) => (
            <input
              type="checkbox"
              checked={select.selected.has(select.id(r))}
              onChange={() => {
                const n = new Set(select.selected);
                const id = select.id(r);
                n.has(id) ? n.delete(id) : n.add(id);
                select.setSelected(n);
              }}
              onClick={(e) => e.stopPropagation()}
              aria-label="Select row"
              style={{ cursor: 'pointer' }}
            />
          ),
        },
        ...columns,
      ]
    : columns;

  return (
    <div>
      {toolbar !== 'never' && <TableToolbar
        t={t}
        total={rows.length}
        always
        extra={select ? <SelectionHint t={t} selected={select.selected} setSelected={select.setSelected} ids={(list) => list.map(select.id)} /> : null}
      />}
      {!t.filtered.length ? (
        <Empty>Nothing matches your search</Empty>
      ) : (
        <div className="scroll-x">
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr>
                {cols.map((c) => (
                  <th
                    key={c.key}
                    style={{
                      textAlign: c.align ?? 'left',
                      padding: '8px 10px',
                      fontSize: 11,
                      fontWeight: 600,
                      letterSpacing: '.04em',
                      textTransform: 'uppercase',
                      color: color.muted,
                      borderBottom: `1px solid ${color.line}`,
                      whiteSpace: 'nowrap',
                      width: c.width,
                    }}
                  >
                    {c.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {t.pageRows.map((r, i) => (
                <tr
                  key={rowKey(r, i)}
                  onClick={onRowClick ? () => onRowClick(r) : undefined}
                  style={{ cursor: onRowClick ? 'pointer' : 'default' }}
                >
                  {cols.map((c) => (
                    <td
                      key={c.key}
                      style={{
                        textAlign: c.align ?? 'left',
                        padding: '10px',
                        borderBottom: `1px solid ${color.line}`,
                        color: color.ink,
                        verticalAlign: 'middle',
                      }}
                    >
                      {c.render ? c.render(r, i) : r[c.key]}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <TableFooter t={t} total={rows.length} always={toolbar !== 'never'} />
    </div>
  );
}

// Every "nothing here" message, while the app's data is still arriving, is not true yet: show shimmer rows instead.
export const Empty = ({ children, action }) => (useContext(StoreContext)?.loading ? <ShimmerRows rows={5} /> : (
  <div
    style={{
      padding: '28px 16px',
      textAlign: 'center',
      color: color.muted,
      fontSize: 13,
      display: 'flex',
      flexDirection: 'column',
      gap: 10,
      alignItems: 'center',
    }}
  >
    <span>{children}</span>
    {action}
  </div>
));

/* ── controls ─────────────────────────────────────────────── */

export function Button({ variant = 'default', size = 'md', children, style, ...rest }) {
  const pad = size === 'sm' ? '5px 10px' : '7px 13px';
  const base = {
    padding: pad,
    borderRadius: radius.md,
    fontSize: size === 'sm' ? 12.5 : 13,
    fontWeight: 500,
    cursor: 'pointer',
    border: `1px solid ${color.line}`,
    background: color.cardBg,
    color: color.ink,
    whiteSpace: 'nowrap',
    lineHeight: 1.4,
  };
  const variants = {
    default: {},
    primary: { background: color.green, borderColor: color.green, color: '#fff', fontWeight: 600 },
    danger: { background: color.rustBg, borderColor: '#e6c4b8', color: color.rust, fontWeight: 600 },
    ghost: { background: 'transparent', borderColor: 'transparent', color: color.muted },
  };
  return (
    <button type="button" style={{ ...base, ...variants[variant], ...style }} {...rest}>
      {children}
    </button>
  );
}

export function Field({ label, hint, children, span }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0, gridColumn: span ? `span ${span}` : undefined }}>
      {label && <span style={{ fontSize: 12, fontWeight: 500, color: color.inkSoft }}>{label}</span>}
      {children}
      {hint && <span style={{ fontSize: 11.5, color: color.muted }}>{hint}</span>}
    </label>
  );
}

const controlStyle = {
  padding: '7px 10px',
  border: `1px solid ${color.line}`,
  borderRadius: radius.md,
  background: color.subtleBg,
  fontSize: 13,
  color: color.ink,
  outline: 'none',
  width: '100%',
  boxSizing: 'border-box',
};

// A password box gets show/hide and copy buttons, everywhere it is used.
export const Input = ({ style, type, ...rest }) =>
  type === 'password'
    ? <SecretInput style={{ ...controlStyle, ...style }} {...rest} />
    : <input type={type} style={{ ...controlStyle, ...style }} {...rest} />;

export const Textarea = ({ style, ...rest }) => (
  <textarea style={{ ...controlStyle, resize: 'vertical', minHeight: 84, ...style }} {...rest} />
);

export const Select = ({ options = [], style, ...rest }) => (
  <select style={{ ...controlStyle, ...style }} {...rest}>
    {options.map((o) => {
      const value = typeof o === 'string' ? o : o.value;
      const label = typeof o === 'string' ? o : o.label;
      return (
        <option key={value} value={value}>
          {label}
        </option>
      );
    })}
  </select>
);

export function Toggle({ checked, onChange, label, detail }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '9px 0' }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
        {label && <span style={{ fontSize: 13, color: color.ink }}>{label}</span>}
        {detail && <span style={{ fontSize: 11.5, color: color.muted }}>{detail}</span>}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={!!checked}
        aria-label={typeof label === 'string' ? label : 'Toggle'}
        onClick={() => onChange?.(!checked)}
        style={{
          width: 38,
          height: 22,
          flex: '0 0 38px',
          borderRadius: radius.pill,
          border: 'none',
          cursor: 'pointer',
          background: checked ? color.green : '#cfd5cd',
          position: 'relative',
          transition: 'background .15s',
        }}
      >
        <span
          style={{
            position: 'absolute',
            top: 3,
            left: checked ? 19 : 3,
            width: 16,
            height: 16,
            borderRadius: radius.pill,
            background: '#fff',
            transition: 'left .15s',
          }}
        />
      </button>
    </div>
  );
}

export function Tabs({ tabs, value, onChange }) {
  // A single underline that slides to the picked tab, and the content just after the tabs rises in on each
  // switch (theme/interactions.css). Until the underline has been measured, the active tab draws its own.
  const wrap = useRef(null);
  const [bar, setBar] = useState(null);
  const switched = useRef(false);
  React.useLayoutEffect(() => {
    const measure = () => {
      const el = wrap.current?.querySelector('[data-on="1"]');
      setBar(el ? { left: el.offsetLeft, width: el.offsetWidth } : null);
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [value, tabs.length]);
  useEffect(() => {
    if (!switched.current) { switched.current = true; return; }
    const next = wrap.current?.nextElementSibling;
    if (!next) return;
    next.classList.remove('vl-tab-in');
    void next.offsetWidth;   // restart on a quick second switch
    next.classList.add('vl-tab-in');
  }, [value]);
  return (
    <div ref={wrap} style={{ position: 'relative', display: 'flex', gap: 2, borderBottom: `1px solid ${color.line}`, overflowX: 'auto' }}>
      {tabs.map((t) => {
        const id = typeof t === 'string' ? t : t.id;
        const label = typeof t === 'string' ? t : t.label;
        const on = id === value;
        return (
          <button
            key={id}
            type="button"
            className="vl-tab"
            data-on={on ? '1' : undefined}
            onClick={() => onChange(id)}
            style={{
              padding: '9px 13px',
              border: 'none',
              background: 'transparent',
              cursor: 'pointer',
              fontSize: 13,
              fontWeight: on ? 600 : 500,
              color: on ? color.green : color.muted,
              borderBottom: `2px solid ${on && !bar ? color.green : 'transparent'}`,
              marginBottom: -1,
              whiteSpace: 'nowrap',
            }}
          >
            {label}
          </button>
        );
      })}
      {bar && (
        <span
          className="vl-tab-bar"
          aria-hidden="true"
          style={{ position: 'absolute', bottom: 0, left: bar.left, width: bar.width, height: 2, borderRadius: 2, background: color.green, boxShadow: '0 0 8px rgba(76,141,255,.55)', pointerEvents: 'none' }}
        />
      )}
    </div>
  );
}

/* ── overlays ─────────────────────────────────────────────── */

/**
 * Dialogs are drawn on <body>, not inside the page. Dark mode puts a CSS filter on the page's root element, and
 * a filtered ancestor becomes the containing block for position: fixed — so a dialog inside it was laid out
 * against the whole page's height, not the screen: the overlay covered everything and the box sat centred
 * far down the page until you scrolled to it. The dark filter is applied to the overlay itself instead (an
 * element's own filter does not move its own fixed position), so the dialog looks the same as before.
 */
const darkClass = () => (document.documentElement.classList.contains('om-dark-root') ? 'om-dark' : undefined);
const overlayText = { fontFamily: font.sans, color: color.ink };

/**
 * Keeps a Modal or Drawer on screen for a moment after it is closed, so it can play its closing animation
 * (theme/interactions.css). What it shows in that moment is what it last showed while open: a screen that
 * clears its data as it closes ({picked && <Details …/>}) must not leave an empty box shrinking away.
 */
function useLeaving(open, props, ms = 180) {
  const last = useRef(props);
  if (open) last.current = props;
  const [wasOpen, setWasOpen] = useState(open);
  const [leaving, setLeaving] = useState(false);
  if (open !== wasOpen) {
    // Adjusting state while rendering, so the closing frame is drawn straight away rather than one blank frame later.
    setWasOpen(open);
    setLeaving(!open && !reducedMotion());
  }
  useEffect(() => {
    if (!leaving) return undefined;
    const t = setTimeout(() => setLeaving(false), ms);
    return () => clearTimeout(t);
  }, [leaving, ms]);
  if (open) return { props, leaving: false };
  return leaving ? { props: last.current, leaving: true } : null;
}

export function Modal({ open, title, onClose, footer, width = 520, children }) {
  const live = useLeaving(open, { title, footer, children });
  if (!live) return null;
  ({ title, footer, children } = live.props);
  return createPortal(
    <div
      className={['vl-ui', live.leaving && 'vl-leaving', darkClass()].filter(Boolean).join(' ')}
      onClick={onClose}
      style={{
        ...overlayText,
        position: 'fixed',
        inset: 0,
        background: 'rgba(18,33,29,.42)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
        zIndex: 60,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={typeof title === 'string' ? title : undefined}
        style={{
          background: color.cardBg,
          borderRadius: radius.lg,
          width: '100%',
          maxWidth: width,
          maxHeight: 'calc(86vh / var(--z, 1))',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        <header
          style={{
            padding: '14px 16px',
            borderBottom: `1px solid ${color.line}`,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <span style={{ fontSize: 14, fontWeight: 600, color: color.ink }}>{title}</span>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            style={{ border: 'none', background: 'transparent', cursor: 'pointer', fontSize: 18, color: color.muted, lineHeight: 1 }}
          >
            ×
          </button>
        </header>
        <div style={{ padding: 16, overflowY: 'auto' }}>{children}</div>
        {footer && (
          <footer style={{ padding: '12px 16px', borderTop: `1px solid ${color.line}`, display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            {footer}
          </footer>
        )}
      </div>
    </div>,
    document.body,
  );
}

/**
 * The panel View opens.
 *
 * 420px was too narrow for what ended up in it — credentials, location,
 * coordinates, plan, expiry — so everything wrapped into a column of fragments
 * and the operator scrolled to read one customer. Wider by default, and a good
 * share of the window on a large screen, while still stopping short of the full
 * width: the list behind it is the context for what you are reading, and losing
 * it entirely turns a glance into navigation.
 */
/**
 * A centered popup, not a side panel — a wall of 12.5px rows with no
 * grouping was the original complaint, and even enlarged, a slide-out felt
 * like a filing drawer rather than somewhere a person actually works.
 * Every "View" button in the app opens this one component, so its shape
 * changing here is what makes every one of them look and behave the same
 * way, not just Clients.
 *
 * `subtitle` and `actions` are both optional — a screen that only ever
 * passed `title` and `children` still renders correctly, just without the
 * avatar circle's second line or an actions row. `actions` is an array of
 * { label, onClick, tone: 'primary'|'danger'|undefined, disabled, title }.
 */
export function Drawer({ open, title, subtitle, actions, onClose, children, width = 640 }) {
  const live = useLeaving(open, { title, subtitle, actions, children });
  if (!live) return null;
  ({ title, subtitle, actions, children } = live.props);
  const initials = typeof title === 'string'
    ? title.trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase()
    : '';
  return createPortal(
    <div
      className={['vl-ui', live.leaving && 'vl-leaving', darkClass()].filter(Boolean).join(' ')}
      onClick={onClose}
      style={{
        ...overlayText,
        position: 'fixed', inset: 0, background: 'rgba(18,33,29,.45)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, zIndex: 55,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={typeof title === 'string' ? title : undefined}
        style={{
          width: '100%',
          maxWidth: width,
          maxHeight: 'calc(88vh / var(--z, 1))',
          background: color.cardBg,
          borderRadius: radius.lg,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          boxShadow: '0 30px 80px rgba(18,23,21,.30)',
        }}
      >
        <header
          style={{
            padding: '26px 28px 20px',
            borderBottom: `1px solid ${color.line}`,
            background: color.subtleBg,
            display: 'flex',
            flexDirection: 'column',
            gap: 16,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 14, minWidth: 0 }}>
              {initials && (
                <div
                  style={{
                    width: 52, height: 52, borderRadius: radius.pill, background: color.green, color: '#fff',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    fontSize: 19, fontWeight: 700, flexShrink: 0,
                  }}
                >
                  {initials}
                </div>
              )}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                <span
                  style={{
                    fontSize: 21, fontWeight: 700, color: color.ink, letterSpacing: '-.01em',
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  }}
                >
                  {title}
                </span>
                {subtitle && <span style={{ fontSize: 13, color: color.muted }}>{subtitle}</span>}
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              style={{
                border: `1px solid ${color.line}`, background: color.cardBg, cursor: 'pointer',
                fontSize: 18, color: color.muted, lineHeight: 1, width: 34, height: 34,
                borderRadius: radius.pill, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
              }}
            >
              ×
            </button>
          </div>
          {actions?.length > 0 && (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {actions.map((a, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={a.onClick}
                  disabled={a.disabled}
                  title={a.title}
                  style={{
                    padding: '9px 16px', borderRadius: radius.md, fontSize: 13.5, fontWeight: 600,
                    cursor: a.disabled ? 'default' : 'pointer', opacity: a.disabled ? 0.5 : 1,
                    border: a.tone === 'primary' ? 'none' : `1px solid ${a.tone === 'danger' ? color.rust : color.line}`,
                    background: a.tone === 'primary' ? color.green : a.tone === 'danger' ? 'transparent' : color.cardBg,
                    color: a.tone === 'primary' ? '#fff' : a.tone === 'danger' ? color.rust : color.ink,
                  }}
                >
                  {a.label}
                </button>
              ))}
            </div>
          )}
        </header>
        <div style={{ padding: '22px 28px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 20, fontSize: 15 }}>
          {children}
        </div>
      </div>
    </div>,
    document.body,
  );
}

export const KV = ({ k, v }) => (
  <div
    style={{
      display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 16,
      fontSize: 14.5, padding: '9px 0', borderBottom: `1px solid ${color.tileBg}`,
    }}
  >
    <span style={{ color: color.muted, fontWeight: 500 }}>{k}</span>
    <span style={{ color: color.ink, textAlign: 'right', fontWeight: 600 }}>{v}</span>
  </div>
);

/** Thin progress/utilisation bar used on tickets, pools and capacity tiles. */
export const Bar = ({ pct = 0, tone = color.green }) => (
  <div style={{ height: 5, borderRadius: radius.pill, background: color.tileBg, overflow: 'hidden' }}>
    <div className="vl-bar-h" style={{ width: `${Math.max(0, Math.min(100, pct))}%`, height: '100%', background: tone }} />
  </div>
);

/**
 * The actions at the end of a table row.
 *
 * These were bare text spans with a right margin, which rendered as one run of
 * words — "ViewPauseSuspendEditDelete" — with no gap between the tap targets.
 * On a phone that is unhittable, and on a laptop it reads as a single label
 * rather than five things you can do.
 *
 * A flex row with a real gap, each action padded to a size a thumb can find,
 * and allowed to wrap rather than pushing the table sideways.
 */
export const RowActions = ({ children }) => (
  <div style={{
    display: 'flex', gap: 6, justifyContent: 'flex-end',
    flexWrap: 'wrap', alignItems: 'center',
  }}>
    {children}
  </div>
);

export const RowAction = ({ tone, onClick, title, children }) => (
  <button
    type="button"
    onClick={onClick}
    title={title}
    style={{
      font: 'inherit', fontSize: 12.5, fontWeight: 600, cursor: 'pointer',
      color: tone ?? color.inkSoft, background: 'transparent',
      border: `1px solid ${color.line}`, borderRadius: radius.md,
      padding: '5px 10px', whiteSpace: 'nowrap', lineHeight: 1.2,
    }}
  >
    {children}
  </button>
);

/**
 * A per-row "Actions ▾" dropdown, for a row with more actions than fit as
 * inline buttons without the table fighting for width. Originally built for
 * Routers.jsx's seven-action row menu; extracted here once Clients.jsx
 * needed the identical shape rather than a second copy of it.
 *
 * Rendered through a portal into document.body, positioned in `position:
 * fixed` from the toggle button's own getBoundingClientRect() — not as a
 * child of the button. A table wrapped in its own horizontally-scrolling
 * container (`overflow-x: auto`) makes CSS treat the unset overflow-y as
 * auto too, the instant its sibling axis is anything but visible; a menu
 * living inside that container gets clipped by it the moment it opens near
 * the table's bottom or right edge — it exists, it just has nowhere visible
 * to draw itself. A portal escapes that ancestor entirely.
 *
 * Pair with useActionMenu() for the open/anchorRect/outside-click state
 * this needs, rather than wiring that up again per screen.
 */
export function ActionMenu({ open, anchorRect, menuRef, onToggle, children }) {
  const menuWidth = 184;
  // Clamping `top` to the viewport bottom stops the menu starting past the
  // edge, but does nothing about it still opening *downward* from there — a
  // row with little room below it gets a menu whose items render mostly
  // below the fold. Flip upward instead whenever there is more room above
  // the button than below it; either way, maxHeight + its own scroll is the
  // backstop for a viewport too short for the full list regardless of which
  // side it opens on.
  // Rect and window are in screen pixels; the menu's own style is in the app's (zoomed) pixels.
  const z = zoomFactor();
  const vw = window.innerWidth / z;
  const vh = window.innerHeight / z;
  const ar = anchorRect ? { top: anchorRect.top / z, bottom: anchorRect.bottom / z, right: anchorRect.right / z } : null;
  const spaceBelow = open && ar ? vh - ar.bottom : 0;
  const spaceAbove = open && ar ? ar.top : 0;
  const openUpward = open && anchorRect && spaceBelow < 260 && spaceAbove > spaceBelow;
  return (
    <div style={{ display: 'inline-block' }}>
      <Button onClick={onToggle}>Actions ▾</Button>
      {open && anchorRect && createPortal(
        <div
          ref={menuRef}
          className="vl-menu"
          data-up={openUpward ? '' : undefined}
          onClick={(e) => e.stopPropagation()}
          style={{
            position: 'fixed',
            left: Math.max(8, Math.min(ar.right - menuWidth, vw - menuWidth - 8)),
            ...(openUpward
              ? { bottom: vh - ar.top + 4, maxHeight: ar.top - 12 }
              : { top: ar.bottom + 4, maxHeight: vh - ar.bottom - 12 }),
            overflowY: 'auto',
            zIndex: 1000,
            background: '#fff', border: `1px solid ${color.line}`, borderRadius: radius.md,
            boxShadow: '0 10px 28px rgba(20,26,23,.16)', width: menuWidth, padding: 6,
            display: 'grid', gap: 1,
          }}
        >
          {children}
        </div>,
        document.body,
      )}
    </div>
  );
}

export function MenuItem({ onClick, title, tone, children }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className="vl-menu-item"
      style={{
        display: 'block', width: '100%', textAlign: 'left', background: 'none', border: 0,
        borderRadius: radius.sm ?? 6, padding: '8px 10px', fontSize: 13, color: tone ?? color.ink ?? '#161a17',
        cursor: 'pointer', font: 'inherit',
      }}
      onMouseEnter={(e) => { e.currentTarget.style.background = '#f5f6f3'; }}
      onMouseLeave={(e) => { e.currentTarget.style.background = 'none'; }}
    >
      {children}
    </button>
  );
}

/**
 * The open/anchorRect/outside-click wiring ActionMenu needs, shared so a
 * screen with several menu-holding rows (only one open at a time, tracked
 * by whatever id each row uses) doesn't reimplement it per screen.
 */
export function useActionMenu() {
  const [openId, setOpenId] = useState(null);
  const [rect, setRect] = useState(null);
  const nodeRef = useRef(null);

  // Registered a tick late, on purpose: the very click that opens the menu
  // would otherwise be caught by this same listener before that click
  // finishes dispatching, closing the menu in the same gesture that opened
  // it. setTimeout(…, 0) pushes the addEventListener call to the next
  // macrotask, after the opening click has fully finished bubbling.
  useEffect(() => {
    if (!openId) return undefined;
    const close = (e) => {
      if (nodeRef.current?.contains(e.target)) return;
      setOpenId(null);
    };
    const id = setTimeout(() => document.addEventListener('click', close), 0);
    return () => {
      clearTimeout(id);
      document.removeEventListener('click', close);
    };
  }, [openId]);

  const toggle = (id) => (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    setOpenId((cur) => (cur === id ? null : id));
    setRect(r);
  };

  return { openId, rect, nodeRef, toggle, close: () => setOpenId(null) };
}
