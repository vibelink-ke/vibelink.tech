import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import QRCode from 'qrcode';
import { Navigate, NavLink, Route, Routes, useNavigate, useParams } from 'react-router-dom';
import { color, font, kes } from '../../theme/tokens';
import { api } from '../../api/client';
import { useStore } from '../../state/store';
import Toast from '../../app/Toast';
import { Btn, Chip, distanceKm, getAccuratePosition, mapsLink, page, panel, prettyKm, timeAgo } from '../field/fieldKit';
import LeaveCard from '../leave/LeaveCard';
import MyStaffId from '../leave/MyStaffId';

/**
 * The sales team app: the same site, installed on a rep's phone (/manifest-sales.json), on its own narrow API
 * (/api/sales). A rep sees their month and target, the leads they brought in or were given, adds a new one on the
 * doorstep with a coverage check, logs every door knocked, and sees where they stand on the team board. The owner
 * also sets each rep's monthly target from the Team tab.
 */

const STAGE = { new: ['New', 'neutral'], contacted: ['Contacted', 'amber'], won: ['Won', 'green'], lost: ['Lost', 'red'] };
const OUTCOMES = [
  ['interested', 'Interested'], ['call_back', 'Call back'], ['not_home', 'Not home'],
  ['has_provider', 'Has a provider'], ['not_interested', 'Not interested'], ['signed_up', 'Signed up'],
];
const LOST_REASONS = ['Too expensive', 'Not covered', 'Has a provider', 'Not ready yet', 'No reply', 'Other'];

const telOf = (p) => `tel:${String(p ?? '').replace(/[^\d+]/g, '')}`;
const waOf = (p) => {
  let d = String(p ?? '').replace(/\D/g, '');
  if (d.startsWith('0')) d = `254${d.slice(1)}`;
  return `https://wa.me/${d}`;
};
const day = (iso) => (iso ? new Date(iso).toLocaleDateString('en-KE', { weekday: 'short', day: 'numeric', month: 'short' }) : '');
const isDue = (l) => l.next_follow_up && new Date(l.next_follow_up) < new Date(Date.now() + 86400000) && ['new', 'contacted'].includes(l.status);
const inputStyle = { font: 'inherit', fontSize: 15, padding: '11px 12px', border: `1px solid ${color.line}`, borderRadius: 10, width: '100%', boxSizing: 'border-box', background: '#fff' };
const label = { display: 'grid', gap: 5, fontSize: 13, fontWeight: 600, color: '#4a524c' };

/** Packages grouped as the customer thinks of them: home and business lines (PPPoE), and hotspot packages. */
const isLine = (p) => (p.service ?? 'pppoe') === 'pppoe';
function planGroups(plans) {
  const all = plans ?? [];
  return [
    { key: 'home', title: 'Home internet', items: all.filter((p) => isLine(p) && p.audience !== 'fttb') },
    { key: 'business', title: 'Business internet', items: all.filter((p) => isLine(p) && p.audience === 'fttb') },
    { key: 'hotspot', title: 'Hotspot', items: all.filter((p) => !isLine(p)) },
  ].filter((g) => g.items.length);
}
/** A hotspot package's length in words: 30 min, 1 hour, 1 day, 1 week, 30 days. */
function lengthOf(min) {
  const m = Number(min);
  if (!m) return '';
  if (m < 60) return `${m} min`;
  if (m < 1440) return `${+(m / 60).toFixed(1)} hour${m === 60 ? '' : 's'}`;
  if (m % 10080 === 0 && m < 43200) return `${m / 10080} week${m === 10080 ? '' : 's'}`;
  return `${+(m / 1440).toFixed(1)} day${m === 1440 ? '' : 's'}`;
}
/** The speed or length, unless the package's own name already says it ("Home 10 Mbps", "1 hour"). */
const named = (p, text) => !!text && String(p.title ?? '').toLowerCase().replace(/\s+/g, '').includes(String(text).toLowerCase().replace(/\s+/g, ''));
const speedOf = (p) => (p.mbps && !named(p, `${p.mbps} Mbps`) ? `${p.mbps} Mbps` : '');
const timeOf = (p) => (!isLine(p) && p.minutes && !named(p, lengthOf(p.minutes)) ? lengthOf(p.minutes) : '');
const planLine = (p, currency) => (isLine(p)
  ? `${p.title}${speedOf(p) ? ` (${speedOf(p)})` : ''}: ${currency ?? 'KES'} ${kes(p.price)} a month`
  : `${p.title}: ${currency ?? 'KES'} ${kes(p.price)}${timeOf(p) ? ` for ${timeOf(p)}` : ''}`);
const planOption = (p) => `${p.title} · ${p.price}${speedOf(p) ? ` · ${speedOf(p)}` : ''}${p.audience === 'fttb' ? ' · business' : ''}`;

/** The packages message a rep sends: who we are, every package with its speed and price, and the rep's sign-up link. */
function pitchText({ company, plans, link, currency, to }) {
  const lines = [`${to ? `Hi ${String(to).split(' ')[0]}, here` : 'Here'} are ${company || 'our'} internet packages:`];
  for (const g of planGroups(plans)) {
    lines.push('', `*${g.title}*`);
    for (const p of g.items) lines.push(`• ${planLine(p, currency)}`);
  }
  if (link?.open && link.url) lines.push('', `Check your area and sign up here: ${link.url}`);
  lines.push('', 'Reply here and I will help you get connected.');
  return lines.join('\n');
}
const waText = (phone, text) => `${phone ? waOf(phone) : 'https://wa.me/'}?text=${encodeURIComponent(text)}`;

function Bar({ value, of, tone = color.green }) {
  const pct = of > 0 ? Math.min(100, Math.round((value / of) * 100)) : 0;
  return (
    <div style={{ height: 8, borderRadius: 99, background: '#eef0ec', overflow: 'hidden' }}>
      <div style={{ width: `${pct}%`, height: '100%', background: tone, borderRadius: 99 }} />
    </div>
  );
}

function Stat({ big, small, tone }) {
  return (
    <div style={{ ...panel, gap: 2, padding: 12 }}>
      <div style={{ fontSize: 24, fontWeight: 800, color: tone ?? color.ink }}>{big}</div>
      <div style={{ fontSize: 12.5, color: color.muted }}>{small}</div>
    </div>
  );
}

// ── Today ───────────────────────────────────────────────────────────────────
function Today({ me, leads, reload, link, plans }) {
  const store = useStore();
  if (!me) return <div style={page}><div style={{ color: color.muted }}>Loading…</div></div>;
  const m = me.month;
  const due = leads.filter(isDue);
  return (
    <div style={page}>
      <div style={{ fontSize: 20, fontWeight: 800 }}>Hi {String(me.name ?? '').split(' ')[0] || 'there'}</div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
        <Stat big={m.won} small="won this month" tone={color.green} />
        <Stat big={m.added} small="leads brought in" />
        <Stat big={`${m.conversion}%`} small="of your leads won" />
        <Stat big={me.rank ? `#${me.rank}` : '—'} small={`on the team of ${me.teamSize || 1}`} />
      </div>

      <div style={panel}>
        <div style={{ fontWeight: 700 }}>This month's target</div>
        {me.target ? (
          <>
            <div style={{ fontSize: 13.5 }}>Sign-ups: <b>{m.won}</b> of {me.target.wins}</div>
            <Bar value={m.won} of={me.target.wins} />
            <div style={{ fontSize: 13.5 }}>Leads: <b>{m.added}</b> of {me.target.leads}</div>
            <Bar value={m.added} of={me.target.leads} tone="#2f5fb3" />
          </>
        ) : <div style={{ fontSize: 13.5, color: color.muted }}>No target set yet. Ask the office.</div>}
      </div>

      <div style={panel}>
        <div style={{ fontWeight: 700 }}>Commission</div>
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 14 }}>
          <span>Earned this month</span><b>{me.currency} {kes(m.commission.month)}</b>
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 14 }}>
          <span>Waiting to be paid</span><b style={{ color: color.amberInk }}>{me.currency} {kes(m.commission.owed)}</b>
        </div>
        <div style={{ fontSize: 12, color: color.muted }}>Earned when a customer you brought in makes their first payment.</div>
        <NavLink to="/sales/commission" style={{ color: color.green, fontWeight: 600, fontSize: 13.5, textDecoration: 'none' }}>See every commission →</NavLink>
      </div>

      <MyLink link={link} plans={plans} currency={me.currency} />

      {planGroups(plans).length > 0 && (
        <div style={panel}>
          <div style={{ fontWeight: 700 }}>Our packages</div>
          {planGroups(plans).map((g) => (
            <div key={g.key} style={{ display: 'grid', gap: 4 }}>
              <div style={{ fontSize: 12.5, fontWeight: 700, color: color.muted, textTransform: 'uppercase', letterSpacing: '.03em' }}>{g.title}</div>
              {g.items.map((p) => (
                <div key={p.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 10, fontSize: 14 }}>
                  <span>{p.title}{speedOf(p) || timeOf(p) ? <span style={{ color: color.muted }}> · {speedOf(p) || timeOf(p)}</span> : null}</span>
                  <b style={{ whiteSpace: 'nowrap' }}>{me.currency} {kes(p.price)}{isLine(p) ? <span style={{ fontWeight: 400, color: color.muted }}>/mo</span> : null}</b>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}

      <div style={panel}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div style={{ fontWeight: 700 }}>Follow up today</div>
          <Chip tone={due.length ? 'amber' : 'green'}>{due.length}</Chip>
        </div>
        {due.length === 0 && <div style={{ fontSize: 13.5, color: color.muted }}>Nobody is waiting on you. Time to knock on doors.</div>}
        {due.slice(0, 6).map((l) => <LeadRow key={l.id} l={l} />)}
      </div>

      <div style={{ fontSize: 12.5, color: color.muted, textAlign: 'center' }}>
        {m.visitsToday} door{m.visitsToday === 1 ? '' : 's'} knocked today · {m.visits} this month
      </div>
      <Btn tone="quiet" onClick={reload}>Refresh</Btn>
      <div style={panel}>
        <div style={{ fontWeight: 600 }}>Install this app</div>
        <div style={{ fontSize: 13.5, color: '#4a524c', lineHeight: 1.5 }}>In Chrome, open the menu and choose <b>Add to Home screen</b>. It then opens like any other app.</div>
      </div>
      <MyStaffId compact />
      <LeaveCard />
      {me.role !== 'sales' && <Btn tone="quiet" href="/">Back to the office</Btn>}
      <Btn tone="quiet" onClick={() => store.signOut()}>Sign out</Btn>
    </div>
  );
}

/** The rep's own sign-up link: a QR code to scan at the door, copy, and share by WhatsApp with the packages. */
function MyLink({ link, plans, currency }) {
  const store = useStore();
  const [qr, setQr] = useState(null);
  useEffect(() => {
    if (!link?.url) return;
    QRCode.toDataURL(link.url, { margin: 1, width: 360 }).then(setQr).catch(() => setQr(null));
  }, [link?.url]);
  if (!link) return null;
  if (!link.open) {
    return (
      <div style={panel}>
        <div style={{ fontWeight: 700 }}>My sign-up link</div>
        <div style={{ fontSize: 13.5, color: color.muted }}>Online sign-up is switched off. Ask the office to turn it on (Work → Online sign-up) and your own link appears here.</div>
      </div>
    );
  }
  const copy = async () => {
    try { await navigator.clipboard.writeText(link.url); store.toast('Link copied'); } catch { store.toast(link.url); }
  };
  return (
    <div style={panel}>
      <div style={{ fontWeight: 700 }}>My sign-up link</div>
      <div style={{ fontSize: 13, color: color.muted }}>Anyone who signs up through it is yours: they appear in your leads and earn you commission.</div>
      {qr && <img src={qr} alt="QR code of your sign-up link" style={{ width: 180, height: 180, alignSelf: 'center', borderRadius: 8 }} />}
      <div style={{ fontSize: 12.5, fontFamily: font.mono, wordBreak: 'break-all', textAlign: 'center' }}>{link.url}</div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
        <Btn tone="quiet" onClick={copy}>Copy link</Btn>
        <Btn href={waText(null, pitchText({ company: link.company, plans, link, currency }))}>Share packages</Btn>
      </div>
    </div>
  );
}

/** The rep's leads and today's doors on a map, coloured by stage, with where they are now. */
function LeadMap({ leads, here }) {
  const box = useRef(null);
  const navigate = useNavigate();
  const [doors, setDoors] = useState([]);
  useEffect(() => { api.salesVisits(1).then(setDoors).catch(() => {}); }, []);
  useEffect(() => {
    if (!box.current) return undefined;
    const map = L.map(box.current, { zoomControl: true, attributionControl: true });
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(map);
    const colour = { new: '#6b736d', contacted: '#b7791f', won: '#1f8a4c', lost: '#c0392b' };
    const pts = [];
    for (const l of leads) {
      if (l.lat == null || l.lng == null) continue;
      const at = [Number(l.lat), Number(l.lng)];
      pts.push(at);
      L.circleMarker(at, { radius: 9, color: '#fff', weight: 2, fillColor: colour[l.status] ?? '#6b736d', fillOpacity: 0.95 })
        .addTo(map).bindTooltip(`${l.name} · ${STAGE[l.status]?.[0] ?? l.status}`).on('click', () => navigate(`/sales/leads/${l.id}`));
    }
    for (const d of doors) {
      const at = [Number(d.lat), Number(d.lng)];
      pts.push(at);
      L.circleMarker(at, { radius: 4, color: d.outcome === 'interested' || d.outcome === 'signed_up' ? '#1f8a4c' : '#9aa39d', weight: 1, fillOpacity: 0.7 })
        .addTo(map).bindTooltip((OUTCOMES.find(([k]) => k === d.outcome) ?? [null, d.outcome])[1]);
    }
    if (here) {
      L.circleMarker([here.lat, here.lng], { radius: 7, color: '#fff', weight: 3, fillColor: '#2f5fb3', fillOpacity: 1 }).addTo(map).bindTooltip('You');
      pts.push([here.lat, here.lng]);
    }
    if (pts.length) map.fitBounds(L.latLngBounds(pts).pad(0.2), { maxZoom: 16 }); else map.setView([0.49, 35.74], 12);
    return () => map.remove();
  }, [leads, doors, here, navigate]);
  return (
    <div style={{ ...panel, padding: 0, overflow: 'hidden' }}>
      <div ref={box} style={{ height: 'calc(100vh - 260px)', minHeight: 320 }} />
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', fontSize: 12, padding: '8px 12px', color: color.muted }}>
        <span><b style={{ color: '#6b736d' }}>●</b> New</span><span><b style={{ color: '#b7791f' }}>●</b> Contacted</span>
        <span><b style={{ color: '#1f8a4c' }}>●</b> Won</span><span><b style={{ color: '#c0392b' }}>●</b> Lost</span>
        <span><b style={{ color: '#9aa39d' }}>•</b> Today's doors</span><span><b style={{ color: '#2f5fb3' }}>●</b> You</span>
      </div>
    </div>
  );
}

/** Every commission the rep has earned: which customer, how much, owed or paid. */
function Commission() {
  const store = useStore();
  const navigate = useNavigate();
  const [d, setD] = useState(null);
  useEffect(() => { api.salesCommissions().then(setD).catch((e) => store.toast(e.message)); }, [store]);
  return (
    <div style={page}>
      <span onClick={() => navigate('/sales')} style={{ color: color.green, fontWeight: 600, cursor: 'pointer' }}>← Today</span>
      <div style={{ fontSize: 19, fontWeight: 800 }}>My commission</div>
      {!d && <div style={{ color: color.muted }}>Loading…</div>}
      {d && (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <Stat big={`${d.currency} ${kes(d.owed)}`} small="waiting to be paid" tone={color.amberInk} />
            <Stat big={`${d.currency} ${kes(d.paid)}`} small="paid to you" tone={color.green} />
          </div>
          <div style={{ ...panel, gap: 0 }}>
            {d.rows.length === 0 && <div style={{ fontSize: 13.5, color: color.muted, padding: '4px 0' }}>Nothing yet. Commission is earned when a customer you brought in makes their first payment.</div>}
            {d.rows.map((r) => (
              <div key={r.id} style={{ display: 'flex', gap: 10, alignItems: 'center', padding: '9px 0', borderTop: `1px solid ${color.line}` }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 600 }}>{r.name ?? 'Customer'}{r.account_code ? ` · ${r.account_code}` : ''}</div>
                  <div style={{ fontSize: 12.5, color: color.muted }}>
                    {day(r.created_at)} · on a payment of {d.currency} {kes(r.basis_amount)}{r.paid_at ? ` · paid ${day(r.paid_at)}` : ''}
                  </div>
                </div>
                <div style={{ textAlign: 'right' }}>
                  <div style={{ fontWeight: 700 }}>{d.currency} {kes(r.amount)}</div>
                  <Chip tone={r.status === 'paid' ? 'green' : 'amber'}>{r.status === 'paid' ? 'paid' : 'owed'}</Chip>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function LeadRow({ l, here }) {
  const navigate = useNavigate();
  const [txt, tone] = STAGE[l.status] ?? [l.status, 'neutral'];
  const km = here && l.lat != null ? distanceKm(here, { lat: Number(l.lat), lng: Number(l.lng) }) : null;
  return (
    <div role="button" tabIndex={0} onClick={() => navigate(`/sales/leads/${l.id}`)}
         style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0', borderTop: `1px solid ${color.line}`, cursor: 'pointer' }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{l.name}</div>
        <div style={{ fontSize: 12.5, color: color.muted }}>
          {l.phone}{l.plan ? ` · ${l.plan}` : ''}{km != null ? ` · ${prettyKm(km)} away` : ''}
          {l.next_follow_up && ['new', 'contacted'].includes(l.status) ? ` · follow up ${day(l.next_follow_up)}` : ''}
        </div>
      </div>
      {l.coverage === 'none' && <Chip tone="red">not covered</Chip>}
      <Chip tone={tone}>{txt}</Chip>
    </div>
  );
}

// ── Leads ───────────────────────────────────────────────────────────────────
function Leads({ leads, here }) {
  const [filter, setFilter] = useState('open');
  const [q, setQ] = useState('');
  const [view, setView] = useState('list');   // list | map
  const [nearest, setNearest] = useState(false);
  const away = (l) => (here && l.lat != null ? distanceKm(here, { lat: Number(l.lat), lng: Number(l.lng) }) : Infinity);
  const shown = leads.filter((l) => (filter === 'open' ? ['new', 'contacted'].includes(l.status) : filter === 'due' ? isDue(l) : l.status === filter))
    .filter((l) => !q || `${l.name} ${l.phone} ${l.address ?? ''}`.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => (nearest ? away(a) - away(b) : 0));
  const count = (f) => leads.filter((l) => (f === 'open' ? ['new', 'contacted'].includes(l.status) : f === 'due' ? isDue(l) : l.status === f)).length;
  return (
    <div style={page}>
      <div style={{ display: 'flex', gap: 6, overflowX: 'auto' }}>
        {[['open', 'Open'], ['due', 'Due'], ['won', 'Won'], ['lost', 'Lost']].map(([k, t]) => (
          <button key={k} type="button" onClick={() => setFilter(k)}
                  style={{ border: 0, borderRadius: 99, padding: '8px 14px', fontWeight: 600, fontSize: 13.5, whiteSpace: 'nowrap', cursor: 'pointer',
                           background: filter === k ? color.green : '#eef0ec', color: filter === k ? '#fff' : '#4a524c' }}>
            {t} {count(k)}
          </button>
        ))}
      </div>
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, phone or place" style={inputStyle} />
      <div style={{ display: 'flex', gap: 8 }}>
        {[['list', 'List'], ['map', 'Map']].map(([k, t]) => (
          <button key={k} type="button" onClick={() => setView(k)}
                  style={{ flex: 1, border: `1px solid ${view === k ? color.green : color.line}`, borderRadius: 10, padding: '8px 0', fontWeight: 600, background: view === k ? '#e2ebe5' : '#fff', color: view === k ? color.green : '#4a524c', cursor: 'pointer' }}>{t}</button>
        ))}
        {view === 'list' && (
          <button type="button" onClick={() => setNearest((v) => !v)} disabled={!here} title={here ? '' : 'Waiting for your location'}
                  style={{ flex: 1.3, border: `1px solid ${nearest ? color.green : color.line}`, borderRadius: 10, padding: '8px 0', fontWeight: 600, background: nearest ? '#e2ebe5' : '#fff', color: nearest ? color.green : '#4a524c', cursor: here ? 'pointer' : 'default', opacity: here ? 1 : 0.5 }}>
            Nearest first
          </button>
        )}
      </div>
      {view === 'map' ? <LeadMap leads={shown} here={here} /> : (
        <div style={{ ...panel, gap: 0 }}>
          {shown.length === 0 && <div style={{ fontSize: 13.5, color: color.muted, padding: '6px 0' }}>Nothing here.</div>}
          {shown.map((l) => <LeadRow key={l.id} l={l} here={here} />)}
        </div>
      )}
    </div>
  );
}

function LeadDetail({ leads, plans, reload, link, currency }) {
  const { id } = useParams();
  const store = useStore();
  const navigate = useNavigate();
  const l = leads.find((x) => x.id === id);
  const [note, setNote] = useState('');
  const [follow, setFollow] = useState('');
  const [losing, setLosing] = useState(false);
  const [reason, setReason] = useState(LOST_REASONS[0]);
  const [busy, setBusy] = useState(false);
  if (!l) return <div style={page}><div style={{ color: color.muted }}>Lead not found.</div><Btn tone="quiet" onClick={() => navigate('/sales/leads')}>Back</Btn></div>;
  const save = async (body, done) => {
    setBusy(true);
    try {
      await api.salesUpdateLead(l.id, body);
      await reload();
      store.toast(done);
      setNote(''); setFollow(''); setLosing(false);
    } catch (e) { store.toast(e.message); } finally { setBusy(false); }
  };
  const [txt, tone] = STAGE[l.status] ?? [l.status, 'neutral'];
  const map = mapsLink(l.lat != null ? Number(l.lat) : null, l.lng != null ? Number(l.lng) : null, l.address);
  return (
    <div style={page}>
      <span onClick={() => navigate('/sales/leads')} style={{ color: color.green, fontWeight: 600, cursor: 'pointer' }}>← Leads</span>
      <div style={panel}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'start' }}>
          <div>
            <div style={{ fontSize: 19, fontWeight: 800 }}>{l.name}</div>
            <div style={{ fontSize: 13.5, color: color.muted }}>{l.phone}{l.address ? ` · ${l.address}` : ''}</div>
          </div>
          <Chip tone={tone}>{txt}</Chip>
        </div>
        {l.coverage && <div style={{ fontSize: 13 }}>{l.coverage === 'serviceable' ? '✓ In coverage' : '✗ Outside coverage'}</div>}
        {l.lost_reason && <div style={{ fontSize: 13, color: color.rust }}>Lost: {l.lost_reason}</div>}
        <div style={{ display: 'grid', gridTemplateColumns: map ? '1fr 1fr 1fr' : '1fr 1fr', gap: 8 }}>
          <Btn href={telOf(l.phone)}>Call</Btn>
          <Btn tone="quiet" href={waOf(l.phone)}>WhatsApp</Btn>
          {map && <Btn tone="quiet" href={map}>Directions</Btn>}
        </div>
        {plans.length > 0 && (
          <Btn tone="quiet" href={waText(l.phone, pitchText({ company: link?.company, plans, link, currency, to: l.name }))}>Send our packages on WhatsApp</Btn>
        )}
      </div>

      {['new', 'contacted'].includes(l.status) && (
        <div style={panel}>
          <div style={{ fontWeight: 700 }}>Move it along</div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
            {l.status === 'new' && <Btn tone="quiet" busy={busy} onClick={() => save({ status: 'contacted' }, 'Marked contacted')}>Contacted</Btn>}
            <Btn busy={busy} onClick={() => save({ status: 'won' }, 'Won — the office will book the installation')}>Won</Btn>
            <Btn tone="danger" busy={busy} onClick={() => setLosing((v) => !v)}>Lost</Btn>
          </div>
          {losing && (
            <div style={{ display: 'grid', gap: 8 }}>
              <select value={reason} onChange={(e) => setReason(e.target.value)} style={inputStyle}>
                {LOST_REASONS.map((r) => <option key={r}>{r}</option>)}
              </select>
              <Btn tone="danger" busy={busy} onClick={() => save({ status: 'lost', lostReason: reason }, 'Marked lost')}>Mark lost</Btn>
            </div>
          )}
          <label style={label}>
            Next follow-up
            <input type="datetime-local" value={follow} onChange={(e) => setFollow(e.target.value)} style={inputStyle} />
          </label>
          {follow && <Btn tone="quiet" busy={busy} onClick={() => save({ nextFollowUp: new Date(follow).toISOString() }, `Follow-up set for ${day(follow)}`)}>Set follow-up</Btn>}
          {plans.some(isLine) && (
            <label style={label}>
              Package they want
              <select value={l.interested_plan_id ?? ''} onChange={(e) => save({ planId: e.target.value || null }, 'Package saved')} style={inputStyle}>
                <option value="">Not decided</option>
                {plans.filter(isLine).map((p) => <option key={p.id} value={p.id}>{planOption(p)}</option>)}
              </select>
            </label>
          )}
        </div>
      )}
      {l.status === 'lost' && <Btn tone="quiet" busy={busy} onClick={() => save({ status: 'contacted' }, 'Reopened')}>Reopen</Btn>}

      <div style={panel}>
        <div style={{ fontWeight: 700 }}>Notes</div>
        <textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="What did they say?" style={{ ...inputStyle, resize: 'vertical' }} />
        {note.trim() && <Btn busy={busy} onClick={() => save({ note }, 'Note added')}>Add note</Btn>}
        {(l.notes ?? []).map((n, i) => (
          <div key={i} style={{ fontSize: 13.5, borderTop: `1px solid ${color.line}`, paddingTop: 6 }}>
            {n.body}<div style={{ fontSize: 11.5, color: color.muted }}>{n.author ? `${n.author} · ` : ''}{timeAgo(n.at)}</div>
          </div>
        ))}
        <div style={{ fontSize: 11.5, color: color.muted }}>Brought in {timeAgo(l.created_at)} · {l.source ?? '—'}</div>
      </div>
    </div>
  );
}

// ── New lead ────────────────────────────────────────────────────────────────
function NewLead({ reload, plans = [] }) {
  const store = useStore();
  const navigate = useNavigate();
  const [f, setF] = useState({ name: '', phone: '', address: '', note: '', planId: '', follow: '' });
  const [pos, setPos] = useState(null);
  const [cov, setCov] = useState(null);
  const [locating, setLocating] = useState(false);
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));

  const locate = async () => {
    setLocating(true); setCov(null);
    try {
      const p = await getAccuratePosition({ targetM: 40, maxWaitMs: 15000 });
      setPos(p);
      setCov(await api.salesCoverage({ lat: p.lat, lng: p.lng }));
    } catch (e) { store.toast(e.message); } finally { setLocating(false); }
  };

  const save = async (force = false) => {
    setBusy(true);
    try {
      await api.salesCreateLead({ ...f, lat: pos?.lat, lng: pos?.lng, nextFollowUp: f.follow ? new Date(f.follow).toISOString() : null, force });
      await reload();
      store.toast(`${f.name} added`);
      navigate('/sales/leads');
    } catch (e) {
      if (e.status === 409 && e.body?.duplicate) {
        if (window.confirm(`${e.message}\n\nAdd them anyway?`)) return save(true);
      } else store.toast(e.message);
    } finally { setBusy(false); }
  };

  return (
    <div style={page}>
      <div style={{ fontSize: 19, fontWeight: 800 }}>New lead</div>
      <div style={panel}>
        <label style={label}>Name<input value={f.name} onChange={set('name')} style={inputStyle} autoComplete="off" /></label>
        <label style={label}>Phone<input value={f.phone} onChange={set('phone')} inputMode="tel" style={inputStyle} placeholder="07xx xxx xxx" /></label>
        <label style={label}>Where (estate, landmark)<input value={f.address} onChange={set('address')} style={inputStyle} /></label>
      </div>

      <div style={panel}>
        <div style={{ fontWeight: 700 }}>Coverage here</div>
        <Btn tone="quiet" busy={locating} onClick={locate}>{pos ? 'Check again' : 'Use my location and check coverage'}</Btn>
        {pos && <div style={{ fontSize: 12.5, color: color.muted }}>Pinned within about {Math.round(pos.accuracy)} m. Stand at their door for the best pin.</div>}
        {cov && (
          <div style={{ fontSize: 14, fontWeight: 600, color: cov.covered ? color.green : color.rust }}>
            {cov.covered
              ? `✓ Covered${cov.kind ? ` by ${cov.kind}` : ''}${cov.distance != null ? `, ${prettyKm(cov.distance / 1000)} from the site` : ''}`
              : cov.hasPoints ? `✗ Not covered${cov.nearest != null ? ` — nearest site ${prettyKm(cov.nearest / 1000)} away` : ''}. Still save them: the office sees where demand is.`
                : 'No sites are on the map yet, so coverage cannot be checked.'}
          </div>
        )}
      </div>

      {/* The package, whether or not coverage was checked: the ones sold where they stand once it has been, every home and
          business package before that. */}
      {(cov?.plans?.length > 0 || plans.some(isLine)) && (
        <div style={panel}>
          <label style={label}>
            Package they want
            <select value={f.planId} onChange={set('planId')} style={inputStyle}>
              <option value="">Not decided yet</option>
              {(cov?.plans?.length ? cov.plans : plans.filter(isLine)).map((p) => <option key={p.id} value={p.id}>{planOption(p)}</option>)}
            </select>
          </label>
          {cov?.plans?.length > 0 && <div style={{ fontSize: 12.5, color: color.muted }}>Only the packages sold where you are standing.</div>}
        </div>
      )}

      <div style={panel}>
        <label style={label}>Follow up on<input type="datetime-local" value={f.follow} onChange={set('follow')} style={inputStyle} /></label>
        <label style={label}>Note<textarea rows={3} value={f.note} onChange={set('note')} style={{ ...inputStyle, resize: 'vertical' }} placeholder="Current provider, budget, best time to call…" /></label>
      </div>
      <Btn busy={busy} disabled={!f.name.trim() || f.phone.replace(/\D/g, '').length < 9} onClick={() => save(false)}>Save lead</Btn>
    </div>
  );
}

// ── Doors (visits) ──────────────────────────────────────────────────────────
function Doors({ reloadMe }) {
  const store = useStore();
  const [visits, setVisits] = useState([]);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(null);
  const load = useCallback(() => api.salesVisits(1).then(setVisits).catch(() => {}), []);
  useEffect(() => { load(); }, [load]);
  const log = async (outcome) => {
    setBusy(outcome);
    try {
      const p = await getAccuratePosition({ targetM: 60, maxWaitMs: 10000 });
      await api.salesLogVisit({ lat: p.lat, lng: p.lng, accuracy: p.accuracy, outcome, note });
      setNote('');
      await load(); reloadMe();
      store.toast('Door logged');
    } catch (e) { store.toast(e.message); } finally { setBusy(null); }
  };
  const by = (o) => visits.filter((v) => v.outcome === o).length;
  return (
    <div style={page}>
      <div style={{ fontSize: 19, fontWeight: 800 }}>Door to door</div>
      <div style={{ fontSize: 13.5, color: color.muted }}>One tap per door. Your location is saved with it, so the office can see which streets are done.</div>
      <div style={panel}>
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" style={inputStyle} />
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
          {OUTCOMES.map(([k, t]) => (
            <Btn key={k} tone={k === 'interested' || k === 'signed_up' ? 'primary' : 'quiet'} busy={busy === k} disabled={!!busy && busy !== k} onClick={() => log(k)}>{t}</Btn>
          ))}
        </div>
        <div style={{ fontSize: 12.5, color: color.muted }}>Interested? Add them under <b>New</b> too, so they become a lead.</div>
      </div>
      <div style={panel}>
        <div style={{ display: 'flex', justifyContent: 'space-between' }}><b>Today</b><span>{visits.length} door{visits.length === 1 ? '' : 's'}</span></div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {OUTCOMES.filter(([k]) => by(k)).map(([k, t]) => <Chip key={k} tone={k === 'interested' || k === 'signed_up' ? 'green' : 'neutral'}>{t} {by(k)}</Chip>)}
        </div>
        {visits.slice(0, 15).map((v) => (
          <div key={v.id} style={{ fontSize: 13, borderTop: `1px solid ${color.line}`, paddingTop: 6 }}>
            {(OUTCOMES.find(([k]) => k === v.outcome) ?? [null, v.outcome])[1]}{v.note ? ` · ${v.note}` : ''}
            <span style={{ color: color.muted }}> · {timeAgo(v.at)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ── Installs ────────────────────────────────────────────────────────────────
/** Where an install stands, in one line, from the install job and the customer's account. */
function installStep(r) {
  const j = r.job; const c = r.customer;
  if (c?.first_paid_at) return ['Paid — commission earned', 'green'];
  if (c && c.status === 'active') return [c.online ? 'Connected and online' : 'Account active', 'green'];
  if (j?.status === 'resolved') return ['Installed', 'green'];
  if (j?.status === 'in_progress') return ['Technician on site', 'blue'];
  if (j?.scheduled_at) return [`Booked for ${day(j.scheduled_at)}`, 'amber'];
  if (j) return ['Waiting to be booked', 'amber'];
  return ['Office has not raised the job yet', 'red'];
}

function Installs() {
  const store = useStore();
  const [data, setData] = useState(null);
  const [open, setOpen] = useState(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api.salesInstalls().then(setData).catch((e) => store.toast(e.message)), [store]);
  useEffect(() => { load(); }, [load]);
  const send = async (id) => {
    setBusy(true);
    try {
      const r = await api.salesInstallNote(id, { note });
      setNote('');
      await load();
      store.toast(r.onJob ? 'Note added — the office sees it on the install job' : 'Note added');
    } catch (e) { store.toast(e.message); } finally { setBusy(false); }
  };
  const rows = data?.rows ?? [];
  return (
    <div style={page}>
      <div style={{ fontSize: 19, fontWeight: 800 }}>Installs</div>
      <div style={{ fontSize: 13.5, color: color.muted }}>
        Customers you won in the last {data?.days ?? 14} days: follow their installation and their first payment. After {data?.days ?? 14} days they move to the office.
      </div>
      {!data && <div style={{ color: color.muted }}>Loading…</div>}
      {data && rows.length === 0 && <div style={{ ...panel, fontSize: 13.5, color: color.muted }}>No won customers in the last {data.days} days. Mark a lead Won and it shows here.</div>}
      {rows.map((r) => {
        const [step, tone] = installStep(r);
        const j = r.job; const c = r.customer;
        const isOpen = open === r.id;
        return (
          <div key={r.id} style={panel}>
            <div role="button" tabIndex={0} onClick={() => { setOpen(isOpen ? null : r.id); setNote(''); }} style={{ display: 'flex', gap: 10, alignItems: 'start', cursor: 'pointer' }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 700 }}>{c?.name ?? r.name}</div>
                <div style={{ fontSize: 12.5, color: color.muted }}>
                  Won {day(r.won_at)} · {r.days_left} day{r.days_left === 1 ? '' : 's'} left to follow
                </div>
              </div>
              <Chip tone={tone}>{step}</Chip>
            </div>
            {isOpen && (
              <>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                  <Btn href={telOf(c?.phone ?? r.phone)}>Call</Btn>
                  <Btn tone="quiet" href={waOf(c?.phone ?? r.phone)}>WhatsApp</Btn>
                </div>
                <div style={{ fontSize: 13.5, display: 'grid', gap: 4 }}>
                  <b>Installation</b>
                  {j ? (
                    <>
                      <span>Job {j.number} · {j.status === 'resolved' ? 'done' : j.status === 'in_progress' ? 'in progress' : 'open'}</span>
                      <span>Technician: {j.technician ?? 'not assigned yet'}</span>
                      {j.scheduled_at && <span>Booked: {new Date(j.scheduled_at).toLocaleString('en-KE', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</span>}
                      {j.resolved_at && <span>Installed: {day(j.resolved_at)}</span>}
                    </>
                  ) : <span style={{ color: color.rust }}>No install job yet. Add a note below and the office will be reminded on the lead.</span>}
                </div>
                <div style={{ fontSize: 13.5, display: 'grid', gap: 4 }}>
                  <b>Customer</b>
                  {c ? (
                    <>
                      <span>Account {c.account_code ?? '—'}{c.plan ? ` · ${c.plan}` : r.plan_wanted ? ` · wants ${r.plan_wanted}` : ''}</span>
                      <span>Service: {c.status === 'active' ? 'on' : c.status ?? '—'}{c.online ? ' · online now' : ''}{c.expires_at ? ` · until ${day(c.expires_at)}` : ''}</span>
                      <span>{c.first_paid_at ? `First payment received ${day(c.first_paid_at)}` : 'No payment yet'}</span>
                    </>
                  ) : <span style={{ color: color.muted }}>The office has not made the account yet.{r.plan_wanted ? ` They want ${r.plan_wanted}.` : ''}</span>}
                </div>
                <textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Follow-up note (the office sees it on the install job)" style={{ ...inputStyle, resize: 'vertical' }} />
                {note.trim() && <Btn busy={busy} onClick={() => send(r.id)}>Add note</Btn>}
                {[...(j?.notes ?? []), ...(r.notes ?? [])].sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 6).map((n, i) => (
                  <div key={i} style={{ fontSize: 13, borderTop: `1px solid ${color.line}`, paddingTop: 6 }}>
                    {n.body}<div style={{ fontSize: 11.5, color: color.muted }}>{n.author ? `${n.author} · ` : ''}{timeAgo(n.at)}</div>
                  </div>
                ))}
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ── Team ────────────────────────────────────────────────────────────────────
function Team({ me }) {
  const store = useStore();
  const [rows, setRows] = useState(null);
  const [edit, setEdit] = useState(null);   // { id, leads, wins }
  const load = useCallback(() => api.salesLeaderboard().then(setRows).catch((e) => store.toast(e.message)), [store]);
  useEffect(() => { load(); }, [load]);
  const saveTarget = async () => {
    try {
      await api.salesSetTarget(edit.id, { leads: Number(edit.leads), wins: Number(edit.wins) });
      setEdit(null); await load();
      store.toast('Target saved');
    } catch (e) { store.toast(e.message); }
  };
  return (
    <div style={page}>
      <div style={{ fontSize: 19, fontWeight: 800 }}>Team this month</div>
      {!rows && <div style={{ color: color.muted }}>Loading…</div>}
      {(rows ?? []).map((r, i) => (
        <div key={r.id} style={{ ...panel, gap: 6, borderColor: r.id === store.session?.id ? color.green : color.line }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div style={{ width: 30, height: 30, borderRadius: 99, display: 'grid', placeItems: 'center', fontWeight: 800,
                          background: i === 0 ? '#fbe7b0' : '#eef0ec', color: i === 0 ? '#8a5a00' : '#4a524c' }}>{i + 1}</div>
            <div style={{ flex: 1 }}>
              <div style={{ fontWeight: 700 }}>{r.name}</div>
              <div style={{ fontSize: 12.5, color: color.muted }}>{r.added} lead{r.added === 1 ? '' : 's'} · {r.won} won · {r.conversion}% · {r.visits} door{r.visits === 1 ? '' : 's'}</div>
            </div>
            {r.commission && <div style={{ fontSize: 12.5, textAlign: 'right' }}>{me?.currency} {kes(r.commission.month)}<div style={{ color: color.muted }}>commission</div></div>}
          </div>
          {r.target && (
            <>
              <div style={{ fontSize: 12.5 }}>Target: {r.won}/{r.target.wins} sign-ups · {r.added}/{r.target.leads} leads</div>
              <Bar value={r.won} of={r.target.wins} />
            </>
          )}
          {me?.canManageTeam && (edit?.id === r.id ? (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr auto', gap: 8, alignItems: 'end' }}>
              <label style={label}>Leads<input type="number" min="0" value={edit.leads} onChange={(e) => setEdit((x) => ({ ...x, leads: e.target.value }))} style={inputStyle} /></label>
              <label style={label}>Sign-ups<input type="number" min="0" value={edit.wins} onChange={(e) => setEdit((x) => ({ ...x, wins: e.target.value }))} style={inputStyle} /></label>
              <Btn onClick={saveTarget}>Save</Btn>
            </div>
          ) : (
            <span onClick={() => setEdit({ id: r.id, leads: r.target?.leads ?? 40, wins: r.target?.wins ?? 10 })} style={{ fontSize: 13, color: color.green, fontWeight: 600, cursor: 'pointer' }}>
              {r.target ? 'Change target' : 'Set a target'}
            </span>
          ))}
        </div>
      ))}
      {rows && rows.length === 0 && <div style={{ fontSize: 13.5, color: color.muted }}>No sales staff yet. Give people the Sales role under Staff.</div>}
    </div>
  );
}

// ── shell ───────────────────────────────────────────────────────────────────
export default function SalesApp() {
  const [me, setMe] = useState(null);
  const [leads, setLeads] = useState([]);
  const [plans, setPlans] = useState([]);
  const [here, setHere] = useState(null);
  const [link, setLink] = useState(null);
  useEffect(() => { api.salesLink().then(setLink).catch(() => {}); }, []);

  const loadMe = useCallback(() => api.salesMe().then(setMe).catch(() => {}), []);
  const loadLeads = useCallback(() => api.salesLeads().then(setLeads).catch(() => {}), []);
  const reload = useCallback(() => Promise.all([loadMe(), loadLeads()]), [loadMe, loadLeads]);
  useEffect(() => { reload(); }, [reload]);
  useEffect(() => { api.salesPlans().then(setPlans).catch(() => {}); }, []);
  // Rough position for "how far away" on the lead list; nothing is sent anywhere.
  useEffect(() => {
    if (!navigator.geolocation) return undefined;
    const id = navigator.geolocation.watchPosition((p) => setHere({ lat: p.coords.latitude, lng: p.coords.longitude }), () => {}, { enableHighAccuracy: false, maximumAge: 60000 });
    return () => navigator.geolocation.clearWatch(id);
  }, []);

  // Installing from this page adds the Sales app, not the office one.
  useEffect(() => {
    const link = document.querySelector('link[rel="manifest"]');
    const prev = link?.getAttribute('href');
    link?.setAttribute('href', '/manifest-sales.json');
    const prevTitle = document.title;
    document.title = 'Sales · Vibelink';
    return () => { if (link && prev) link.setAttribute('href', prev); document.title = prevTitle; };
  }, []);

  const due = useMemo(() => leads.filter(isDue).length, [leads]);
  const tab = ({ isActive }) => ({
    flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2, padding: '8px 0 10px', fontSize: 11.5, fontWeight: 600,
    textDecoration: 'none', color: isActive ? color.green : '#6b736d', position: 'relative',
  });
  const icon = (d) => <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">{d}</svg>;

  return (
    <div style={{ minHeight: '100vh', background: '#f4f5f2', fontFamily: font.sans, color: color.ink }}>
      <header style={{ position: 'sticky', top: 0, zIndex: 10, background: color.green, color: '#fff', padding: '12px 16px', fontWeight: 700, display: 'flex', justifyContent: 'space-between' }}>
        <span>Sales</span>
        {me && <span style={{ fontWeight: 500, fontSize: 13.5, opacity: 0.9 }}>{me.month.won} won · {me.month.added} leads</span>}
      </header>
      <Routes>
        <Route path="/sales" element={<Today me={me} leads={leads} reload={reload} link={link} plans={plans} />} />
        <Route path="/sales/commission" element={<Commission />} />
        <Route path="/sales/leads" element={<Leads leads={leads} here={here} />} />
        <Route path="/sales/leads/:id" element={<LeadDetail leads={leads} plans={plans} reload={reload} link={link} currency={me?.currency} />} />
        <Route path="/sales/new" element={<NewLead reload={reload} plans={plans} />} />
        <Route path="/sales/doors" element={<Doors reloadMe={loadMe} />} />
        <Route path="/sales/installs" element={<Installs />} />
        <Route path="/sales/team" element={<Team me={me} />} />
        <Route path="*" element={<Navigate to="/sales" replace />} />
      </Routes>
      <nav style={{ position: 'fixed', left: 0, right: 0, bottom: 0, background: '#fff', borderTop: `1px solid ${color.line}`, display: 'flex', zIndex: 10 }}>
        <NavLink end to="/sales" style={tab}>{icon(<><path d="M3 12l9-8 9 8" /><path d="M5 10v10h14V10" /></>)}Today</NavLink>
        <NavLink to="/sales/leads" style={tab}>
          {icon(<><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20a6.5 6.5 0 0 1 13 0" /><path d="M17 11h5M19.5 8.5v5" /></>)}Leads
          {due > 0 && <span style={{ position: 'absolute', top: 4, right: 'calc(50% - 22px)', background: color.rust, color: '#fff', borderRadius: 99, fontSize: 10, padding: '1px 5px' }}>{due}</span>}
        </NavLink>
        <NavLink to="/sales/new" style={tab}>{icon(<><circle cx="12" cy="12" r="9" /><path d="M12 8v8M8 12h8" /></>)}New</NavLink>
        <NavLink to="/sales/doors" style={tab}>{icon(<><path d="M5 21V4a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v17" /><path d="M3 21h18" /><circle cx="15" cy="12" r=".8" fill="currentColor" /></>)}Doors</NavLink>
        <NavLink to="/sales/installs" style={tab}>{icon(<><path d="M3 21h18" /><path d="M5 21V10l7-5 7 5v11" /><path d="M9 21v-6h6v6" /></>)}Installs</NavLink>
        <NavLink to="/sales/team" style={tab}>{icon(<><path d="M8 21h8M12 17v4" /><path d="M7 4h10v5a5 5 0 0 1-10 0z" /><path d="M17 6h3v2a3 3 0 0 1-3 3M7 6H4v2a3 3 0 0 0 3 3" /></>)}Team</NavLink>
      </nav>
      <Toast />
    </div>
  );
}
