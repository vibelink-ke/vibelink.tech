import React, { useCallback, useEffect, useRef, useState } from 'react';
import { zoomFactor } from '../ui/zoom';
import { createPortal } from 'react-dom';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { color, font, radius } from '../theme/tokens';
import { useStore } from '../state/store';
import { api } from '../api/client';
import WanBalance from './routers/WanBalance';
import { Badge, Button, Card, Field, Grid, Input, Modal, Screen, Select, Stat, Table, Textarea } from '../ui/primitives';

// No secret here. The server mints one when the field arrives empty, and
// Configure pushes it to the router, so nobody types or even sees it during
// onboarding. It stays readable under Edit for manual setups.
const blankRouter = () => ({
  name: '', host: '', secret: '', apiPort: '8728', role: 'both',
});

// Suggested, not enforced — a datalist lets the common Kenyan carriers get
// typed consistently (so the platform breakdown groups them together)
// without blocking a site on an upstream that isn't one of these.
const UPSTREAM_PROVIDERS = [
  'Safaricom', 'Airtel', 'Telkom', 'Starlink', 'Liquid Telecom', 'JTL', 'Zuku', 'Faiba',
];

// Traffic dialog's own table styles — referenced by the per-port table below
// but never actually defined, so opening Traffic and letting a poll fill in
// `ports` threw "th is not defined" the moment that table tried to render,
// which React's error boundary caught by discarding the whole screen rather
// than just the dialog.
const th = {
  textAlign: 'left', padding: '6px 8px', fontSize: 11, fontWeight: 600,
  letterSpacing: '.04em', textTransform: 'uppercase', color: color.muted,
  borderBottom: `1px solid ${color.line}`,
};
const td = { padding: '6px 8px', borderBottom: `1px solid ${color.line}` };

/** Bits per second in the units an operator reads, not raw digits. */
const bitrate = (bps) => {
  const n = Number(bps) || 0;
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} Gbps`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} Mbps`;
  if (n >= 1e3) return `${Math.round(n / 1e3)} kbps`;
  return `${n} bps`;
};

// A filled area under a rolling series, scaled to the series' own current
// peak (not a fixed ceiling) so a quiet port still shows visible movement
// instead of a flat sliver at the bottom of the sparkline.
const areaPath = (values, w, h, max) => {
  if (values.length < 2 || !max) return '';
  const stepX = w / (values.length - 1);
  const line = values
    .map((v, i) => `${i === 0 ? 'M' : 'L'}${(i * stepX).toFixed(1)},${(h - (v / max) * h).toFixed(1)}`)
    .join(' ');
  return `${line} L${w},${h} L0,${h} Z`;
};

/**
 * The router row's own actions menu. Seven buttons (Hotspot, Refresh,
 * Traffic, Import, Edit, Check RADIUS, Check hotspot) used to sit side by
 * side on every row regardless of how many routers a tenant had — fine for
 * one router, unreadable for a real deployment with a dozen. Configure and
 * Delete stay outside it: one is the action a new or failed router actually
 * needs first, the other is destructive enough to want its own target
 * separate from a list that opens and closes.
 *
 * Rendered through a portal into document.body rather than as a child of the
 * button, and positioned in `position: fixed` from the button's own
 * getBoundingClientRect(). The table it lives in scrolls horizontally inside
 * its own "scroll-x" container (`overflow-x: auto`), and CSS computes an
 * unset overflow-y as auto the moment its sibling axis is anything but
 * visible — there is no such thing as scrollable on one axis and genuinely
 * visible on the other. So this menu, as a child of that container, was
 * being clipped by it the instant it opened near the bottom or right edge of
 * the table: it existed, it just had nowhere visible to draw itself. A
 * portal escapes that ancestor entirely.
 */
function ActionMenu({ open, anchorRect, menuRef, onToggle, children }) {
  const menuWidth = 184;
  // Clamping `top` to the viewport bottom stopped the menu from starting past
  // the edge, but did nothing about it still opening *downward* from there —
  // a row with little room below it (a tenant with only a router or two, so
  // the table sits low on the page with no scroll to speak of) got a menu
  // whose seven items rendered mostly below the fold. Flip upward instead
  // whenever there is more room above the button than below it; either way,
  // maxHeight + its own scroll is the backstop for a viewport too short for
  // the full list regardless of which side it opens on.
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

function MenuItem({ onClick, title, children }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      style={{
        display: 'block', width: '100%', textAlign: 'left', background: 'none', border: 0,
        borderRadius: radius.sm ?? 6, padding: '8px 10px', fontSize: 13, color: color.ink ?? '#161a17',
        cursor: 'pointer', font: 'inherit',
      }}
      onMouseEnter={(e) => { e.currentTarget.style.background = '#f5f6f3'; }}
      onMouseLeave={(e) => { e.currentTarget.style.background = 'none'; }}
    >
      {children}
    </button>
  );
}

/** Mint a VPN profile for this login (a fresh peer each time: the password is only ever shown once) and save it as a .ovpn file. */
async function issueVpnProfile() {
  const res = await api.vpnAccessCreate({});
  const blob = new Blob([res.config], { type: 'application/x-openvpn-profile' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = res.filename;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
  return res;
}

/**
 * Winbox into your own router directly, over the same tunnel it already
 * dials into — a real VPN peer for your own laptop, not a proxy through the
 * billing server. Reaches only this tenant's own routers; see
 * POST /api/routers/vpn-access for what actually enforces that.
 */
function WinboxAccess({ store }) {
  const [peers, setPeers] = useState([]);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  // Hidden by default: this list carries staff names and tunnel addresses,
  // which is not something to leave sitting open on a screen someone else
  // might glance at (a shared screen, a demo, a support call).
  const [visible, setVisible] = useState(false);

  const load = useCallback(async () => {
    try { setPeers(await api.vpnAccessList()); } catch { /* shown as empty */ } finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const generate = async () => {
    setBusy(true);
    try {
      const res = await issueVpnProfile();
      store.toast(`Downloaded — import into any OpenVPN client, then Winbox to a router's tunnel address (${res.yourAddress} is yours on the tunnel)`);
      load();
    } catch (e) {
      store.toast(`Could not create a VPN peer: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (p) => {
    if (!window.confirm(`Revoke ${p.staff_name ?? p.username}'s Winbox access? Any current connection drops within a few minutes.`)) return;
    try {
      await api.vpnAccessRevoke(p.id);
      store.toast('Revoked');
      load();
    } catch (e) {
      store.toast(`Could not revoke: ${e.message}`);
    }
  };

  return (
    <Card
      title="Winbox access"
      actions={
        <>
          <Button onClick={() => setVisible((v) => !v)}>{visible ? 'Hide' : `Show${peers.length ? ` (${peers.length})` : ''}`}</Button>
          <Button variant="primary" onClick={generate} disabled={busy}>{busy ? 'Generating…' : '+ Generate .ovpn'}</Button>
        </>
      }
    >
      <p style={{ margin: '0 0 12px', fontSize: 12.5, color: color.muted }}>
        A VPN profile for your own laptop, over the same tunnel your routers already use. Import it into
        any OpenVPN client, connect, then open Winbox pointed at a router's tunnel address — it only
        reaches your own routers, nothing else on the platform.
      </p>
      {!visible ? (
        <p style={{ fontSize: 12.5, color: color.muted }}>
          {peers.length ? `${peers.length} peer${peers.length === 1 ? '' : 's'} issued — hidden.` : 'No Winbox access issued yet.'}
        </p>
      ) : peers.length === 0 ? (
        <p style={{ fontSize: 12.5, color: color.muted }}>No Winbox access issued yet.</p>
      ) : (
        <Table
          rowKey={(p) => p.id}
          rows={peers}
          columns={[
            { key: 'staff_name', label: 'Issued to', render: (p) => p.staff_name ?? '—' },
            { key: 'username', label: 'Peer', render: (p) => <span style={{ fontFamily: font.mono, fontSize: 12 }}>{p.username}</span> },
            { key: 'ip', label: 'Address', render: (p) => <span style={{ fontFamily: font.mono, fontSize: 12 }}>{p.ip}</span> },
            { key: 'connected_at', label: 'Last connected', render: (p) => (p.connected_at ? new Date(p.connected_at).toLocaleString('en-KE') : 'never') },
            { key: 'actions', label: '', align: 'right', render: (p) => <Button onClick={() => revoke(p)}>Revoke</Button> },
          ]}
        />
      )}
    </Card>
  );
}

// A handshake this stale means the tunnel is down, not just quiet — the
// mikrotikScript sets persistent-keepalive=25s, so a live peer re-handshakes
// at least that often even carrying no real traffic.
const WG_STALE_MINUTES = 3;

/**
 * Per-peer connectivity, filled in from the actual protocol rather than
 * inferred: last_handshake/rx_bytes/tx_bytes come from `wg show` inside the
 * wireguard container itself (see jobs.js's pollWireguardStatus) — a peer
 * existing in the database has never meant its key reached the live
 * interface, only that this side minted one.
 */
function WireguardPeers({ store }) {
  const [peers, setPeers] = useState([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    try { setPeers(await api.wgPeers()); } catch { /* shown as empty */ } finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const remove = async (p) => {
    if (!window.confirm(`Remove the WireGuard peer "${p.name}"? Its router loses the tunnel until re-onboarded.`)) return;
    try {
      await api.deleteWgPeer(p.id);
      store.toast('Peer removed');
      load();
    } catch (e) {
      store.toast(`Could not remove: ${e.message}`);
    }
  };

  if (!loading && peers.length === 0) return null;

  return (
    <Card title="WireGuard peers" actions={<Button onClick={load}>Refresh</Button>}>
      <Table
        rowKey={(p) => p.id}
        rows={peers}
        columns={[
          { key: 'name', label: 'Peer', render: (p) => <span style={{ fontWeight: 600 }}>{p.name}</span> },
          { key: 'router_name', label: 'Router', render: (p) => p.router_name ?? <span style={{ color: color.muted }}>Unassigned</span> },
          { key: 'assigned_ip', label: 'Address', render: (p) => <span style={{ fontFamily: font.mono, fontSize: 12 }}>{String(p.assigned_ip).split('/')[0]}</span> },
          {
            key: 'status',
            label: 'Status',
            render: (p) => {
              const mins = p.last_handshake ? (Date.now() - new Date(p.last_handshake)) / 60000 : Infinity;
              const up = mins <= WG_STALE_MINUTES;
              return (
                <span style={{ fontSize: 11.5, fontWeight: 600, color: up ? color.green : color.rust }}>
                  {up ? 'Connected' : p.last_handshake ? 'Disconnected' : 'Never connected'}
                </span>
              );
            },
          },
          {
            key: 'last_handshake', label: 'Last handshake',
            render: (p) => (p.last_handshake ? new Date(p.last_handshake).toLocaleString('en-KE') : 'never'),
          },
          {
            key: 'traffic', label: 'Traffic', align: 'right',
            render: (p) => <span style={{ fontFamily: font.mono, fontSize: 12 }}>
              {formatBytes(p.rx_bytes)} ↓ / {formatBytes(p.tx_bytes)} ↑
            </span>,
          },
          { key: 'actions', label: '', align: 'right', render: (p) => <Button onClick={() => remove(p)}>Remove</Button> },
        ]}
      />
    </Card>
  );
}

/** The router's free ports as tick boxes; the port its internet comes in on cannot be ticked. */
function PortChoices({ ports, selected, bridge, intro, onSelect, onBridge }) {
  return (
    <div style={{ display: 'grid', gap: 10 }}>
      {intro && <span style={{ fontSize: 12.5, color: color.muted }}>{intro}</span>}
      <Field label="LAN ports for customers">
        <div style={{ display: 'grid', gap: 6, maxHeight: 200, overflowY: 'auto' }}>
          {ports.length === 0 && (
            <span style={{ fontSize: 12.5, color: color.muted }}>No free ports — every interface is already in a bridge or in use.</span>
          )}
          {ports.map((i) => (
            <label key={i.name} title={i.uplink ? `Cannot be bridged: ${i.uplink}` : undefined}
              style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, opacity: i.uplink ? 0.55 : 1, cursor: i.uplink ? 'not-allowed' : 'pointer' }}>
              <input type="checkbox" disabled={!!i.uplink} checked={selected.includes(i.name)}
                onChange={(e) => onSelect(e.target.checked ? [...selected, i.name] : selected.filter((n) => n !== i.name))} />
              <span style={{ fontFamily: font.mono }}>{i.name}</span>
              <span style={{ color: color.muted, fontSize: 12 }}>{i.type}{i.running ? ' · link up' : ' · no link'}{i.bridge ? ` · in ${i.bridge}` : ''}</span>
              {i.uplink && <span style={{ color: color.rust, fontSize: 12, fontWeight: 600 }}>· your internet — cannot be bridged</span>}
            </label>
          ))}
        </div>
      </Field>
      {selected.length > 0 && (
        <Field label="Bridge name">
          <Input value={bridge} onChange={(e) => onBridge(e.target.value)} />
        </Field>
      )}
      <span style={{ fontSize: 12, color: color.rust }}>
        Do not tick the port your internet comes in on. Ports already in another bridge are skipped rather than moved.
      </span>
    </div>
  );
}

function formatBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 ** 2) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 ** 3) return `${(v / 1024 ** 2).toFixed(1)} MB`;
  return `${(v / 1024 ** 3).toFixed(1)} GB`;
}

// Minutes given to an imported hotspot guest, as hours when whole.
const fmtGrant = (m) => (m == null ? '?' : m % 60 ? `${m}m` : `${m / 60}h`);

// Elapsed time and the step a router push is on, ticking every second while it runs.
function PushProgress({ startedAt, step, stepSec }) {
  const [, tick] = React.useState(0);
  React.useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(t); }, []);
  if (!startedAt) return null;
  const secs = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
  const took = secs >= 60 ? `${Math.floor(secs / 60)}m ${secs % 60}s` : `${secs}s`;
  return (
    <span style={{ display: 'block', marginTop: 8, fontWeight: 600 }}>
      {step ? `Now: ${step}${stepSec >= 5 ? ` (${stepSec}s)` : ''}` : 'Starting…'} · {took} so far
      {secs >= 45 && <span style={{ display: 'block', fontWeight: 400, marginTop: 4 }}>Slower than usual: the tunnel to this router may be slow. Each step gives up on its own if the router stops answering, so this ends with a result either way. You can hide this and carry on.</span>}
    </span>
  );
}

export default function Routers() {
  const store = useStore();
  const [ovpn, setOvpn] = useState(null); // { script, nasIp, username, defaultApiPort }
  const navigate = useNavigate();
  // Clients on each MikroTik and how many are online now, from the clients list the app already holds.
  const clientsByRouter = new Map();
  for (const c of store.clients ?? []) {
    if (!c.router_id) continue;
    const x = clientsByRouter.get(c.router_id) ?? { total: 0, online: 0 };
    x.total += 1; if (c.online) x.online += 1;
    clientsByRouter.set(c.router_id, x);
  }
  // While a script is shown: whether it has been copied, whether the MikroTik answers on its tunnel address yet, and what
  // to install on it once it does (PPPoE, Hotspot or both) under which nickname.
  const [onboard, setOnboard] = useState(null);   // { copied, reachable, ms, pppoe, hotspot, name }
  // A router added from that step with Hotspot ticked: its hotspot is pushed right after Configure succeeds, on the same ports.
  const [chain, setChain] = useState(null);       // { routerId }
  useEffect(() => {
    setOnboard(ovpn ? { copied: false, reachable: false, ms: null, pppoe: false, hotspot: false, name: ovpn?.name ?? '', router: null, ports: null, selected: [], bridge: 'bridge-lan', started: false, countdown: null, error: null, needLogin: false, login: { username: 'admin', password: '' }, creds: null } : null);
  }, [ovpn?.script]); // eslint-disable-line react-hooks/exhaustive-deps
  // Ask every 4 seconds until it answers. Nothing is sent to the router; the server only opens and closes a connection to its API port.
  const probeHost = ovpn?.nasIp ? String(ovpn.nasIp).split('/')[0] : null;
  const probePort = ovpn?.existingRouter?.api_port ?? ovpn?.defaultApiPort ?? 8728;
  useEffect(() => {
    if (!probeHost || onboard?.reachable) return undefined;
    let live = true;
    const tick = () => api.probeRouter(probeHost, probePort)
      .then((r) => { if (live && r.reachable) setOnboard((o) => (o ? { ...o, reachable: true, ms: r.ms } : o)); })
      .catch(() => {});
    tick();
    const id = setInterval(tick, 4000);
    return () => { live = false; clearInterval(id); };
  }, [probeHost, probePort, onboard?.reachable]);
  const [form, setForm] = useState(null); // blankRouter() when the confirm modal is open
  const [busy, setBusy] = useState(false);
  const [edit, setEdit] = useState(null);         // the router row open for editing
  const [menuFor, setMenuFor] = useState(null);   // router id whose Actions menu is open
  const [winbox, setWinbox] = useState(null);     // the router whose Winbox-over-VPN steps are open
  const [winboxBusy, setWinboxBusy] = useState(false);
  const [winInfo, setWinInfo] = useState(null);    // { open, address, until, ... } from the server, for the router above
  const [menuRect, setMenuRect] = useState(null); // that menu's toggle button, at the moment it opened
  const menuNodeRef = useRef(null);               // the portal's own DOM node, for the outside-click check
  const [configuring, setConfiguring] = useState(null);   // router id being pushed to
  const [adminPrompt, setAdminPrompt] = useState(null);   // first-run credentials
  const [plan, setPlan] = useState(null);                 // ports read back, awaiting choices
  const [result, setResult] = useState(null);             // outcome of the last push
  const [detecting, setDetecting] = useState(null);        // router id currently being auto-detected
  // Asked before minting: RouterOS 6 and 7 need different cipher names. The
  // address is filled in from the deployment rather than typed.
  const [dial, setDial] = useState({ open: false, routerosVersion: '7', serverHost: '' });
  const [detected, setDetected] = useState(null);   // { serverHost, detected, port }
  // What OpenVPN says is actually connected, which is the only reliable answer.
  const [tunnels, setTunnels] = useState({ tunnels: [], stale: [] });

  useEffect(() => {
    setWinInfo(null);
    if (!winbox) return undefined;
    let live = true;
    api.winboxStatus(winbox.id).then((i) => { if (live) setWinInfo(i); }).catch((e) => { if (live) setWinInfo({ error: e.message }); });
    return () => { live = false; };
  }, [winbox]);
  const setWinboxOpen = async (open) => {
    setWinboxBusy(true);
    try { setWinInfo(open ? await api.winboxOpen(winbox.id, 4) : await api.winboxClose(winbox.id)); }
    catch (e) { store.toast(e.message); } finally { setWinboxBusy(false); }
  };
  const getVpnProfile = async () => {
    setWinboxBusy(true);
    try {
      const res = await issueVpnProfile();
      store.toast(`Downloaded ${res.filename}: import it into OpenVPN and connect`);
    } catch (e) {
      store.toast(`Could not create a VPN profile: ${e.message}`);
    } finally {
      setWinboxBusy(false);
    }
  };
  const copyText = async (text) => {
    try { await navigator.clipboard.writeText(text); store.toast('Copied'); } catch { store.toast(text); }
  };

  // Closes whichever row's Actions menu is open on any click outside it. The
  // menu itself is portalled to document.body, so it is not a DOM descendant
  // of anything in the table — checking menuNodeRef.current directly is what
  // tells a click on a menu item apart from a click genuinely elsewhere.
  //
  // The listener is attached a tick late, on purpose. Confirmed by logging
  // it directly: the very click that opens the menu (onToggle sets menuFor)
  // was itself being caught by this same effect before the click had finished
  // dispatching, closing the menu in the same gesture that opened it — open
  // and close, one user action apart from zero, indistinguishable from the
  // button doing nothing at all. Registering via setTimeout(…, 0) pushes the
  // addEventListener call to the next macrotask, after the opening click has
  // fully finished bubbling, so it can only ever catch a later, separate click.
  useEffect(() => {
    if (!menuFor) return undefined;
    const close = (e) => {
      if (menuNodeRef.current?.contains(e.target)) return;
      setMenuFor(null);
    };
    const id = setTimeout(() => document.addEventListener('click', close), 0);
    return () => {
      clearTimeout(id);
      document.removeEventListener('click', close);
    };
  }, [menuFor]);

  // Prefill the dial address when the dialog opens. The server knows it — either
  // from OVPN_PUBLIC_HOST / ROOT_DOMAIN, or from the hostname this page arrived
  // on, which by definition resolves to the server from outside.
  const openDialog = useCallback(async () => {
    setDial((d) => ({ ...d, open: true }));
    try {
      const info = await api.tunnelInfo();
      setDetected(info);
      setDial((d) => (d.serverHost ? d : { ...d, serverHost: info.serverHost }));
    } catch {
      // Not fatal — the field is still editable.
    }
  }, []);

  const routers = store.routers ?? [];
  const up = routers.filter((r) => r.status === 'up').length;
  const down = routers.filter((r) => r.status === 'down').length;

  const openEdit = (r) => setEdit({
    id: r.id, name: r.name, host: String(r.host).split('/')[0],
    // The real secret, not blank: it is generated for you, so this
    // is the only place to read it when configuring a router by hand.
    secret: r.secret ?? '', apiPort: String(r.api_port ?? 8728), role: r.role ?? 'both',
    upstreamProvider: r.upstream_provider ?? '',
    originalUpstreamProvider: r.upstream_provider ?? '',
    upstreamSource: r.upstream_source ?? 'auto',
    collectionMode: r.collection_mode ?? 'default',
  });

  // Coming from the top-bar search ("?open=<router id>"): open it for editing directly.
  const [params, setParams] = useSearchParams();
  const openId = params.get('open');
  useEffect(() => {
    if (!openId) return;
    // routers loads asynchronously after mount — keep watching it rather than giving up on an empty list.
    const r = routers.find((x) => x.id === openId);
    if (!r) return;
    openEdit(r);
    setParams((sp) => { sp.delete('open'); return sp; }, { replace: true });
  }, [openId, routers]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (k) => (e) => setForm((s) => ({ ...s, [k]: e.target.value }));

  const mintScript = async () => {
    if (!dial.serverHost.trim())
      return store.toast('Enter the address this router should dial');
    const name = window.prompt('Name this router');
    if (!name?.trim()) return;
    setBusy(true);
    try {
      const res = await api.ovpnScript(dial);
      setOvpn({ ...res, name: name.trim() });
      setDial((d) => ({ ...d, open: false }));
    } catch (e) {
      store.toast(`Could not mint the OVPN script: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  /**
   * The other tunnel, which this screen has been recommending without offering.
   *
   * The subtitle has said "use WireGuard on RouterOS 7" since the beginning and
   * there was no button for it, so every router went onto OVPN including the
   * ones that should not have. It matters more than a preference: OpenVPN here
   * is TCP, single-threaded in RouterOS, and rebuilds a TLS session from scratch
   * every time the path blinks. WireGuard is in-kernel and stateless — a
   * changed address or a NAT timeout costs one keepalive rather than a redial,
   * which is exactly the failure filling the tunnel log.
   *
   * The private key is generated on the router's side of the exchange and shown
   * once. We keep only the public key, so a lost script means a new peer rather
   * than a recovered one — said plainly in the dialog.
   */
  const mintWireguard = async () => {
    const name = window.prompt('Name this router (for the peer list)');
    if (!name?.trim()) return;
    setBusy(true);
    try {
      const res = await api.wgPeer({ name: name.trim() });
      setOvpn({
        kind: 'wireguard',
        script: res.script,
        username: name.trim(),
        name: name.trim(),
        nasIp: res.assignedIp,
        defaultApiPort: 8728,
        // Carried through to confirmRouter so the router row it creates can
        // link back to this peer — minted before any router row exists
        // (the operator has to paste the script and bring the tunnel up
        // first), so nothing could set wg_peers.router_id until now.
        wgPeerId: res.peerId,
        serviceToken: res.serviceToken,
        sync: res.sync,
      });
      setDial((d) => ({ ...d, open: false }));
    } catch (e) {
      store.toast(`Could not mint the WireGuard peer: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  /**
   * WireGuard as the preferred transport, OVPN as a router-decided standby —
   * see wireguard.js's failoverScript for why the switch has to happen on
   * the router rather than here: this side cannot tell "this router's
   * WireGuard is down" from "this router is down", only the router itself
   * knows which transport last actually worked.
   */
  const mintFailover = async () => {
    const name = window.prompt('Name this router (for the peer list)');
    if (!name?.trim()) return;
    setBusy(true);
    try {
      const res = await api.failoverScript({ name: name.trim() });
      setOvpn({
        kind: 'failover',
        script: res.script,
        username: res.ovpnUsername,
        name: name.trim(),
        nasIp: res.assignedIp,
        defaultApiPort: 8728,
        wgPeerId: res.peerId,
        serviceToken: res.serviceToken,
        sync: res.sync,
      });
      setDial((d) => ({ ...d, open: false }));
    } catch (e) {
      store.toast(`Could not set up WireGuard/OVPN failover: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  /**
   * For a router that already has a tunnel but has lost its local config —
   * a factory reset, most often, done by mistake on-site. Unlike "+ Onboard",
   * this keeps the router's existing row and its existing tunnel address
   * (RADIUS CoA and the watchdog only know it by that address); only the
   * keys are rotated, since the private key was never stored to begin with.
   * Same script, same paste-it-in flow — just for a router that already
   * exists here instead of a brand new one.
   */
  const reonboardTunnel = async (r) => {
    if (!window.confirm(
      `Re-issue ${r.name}'s tunnel keys? Paste the new script into it once you have — its old tunnel keys `
      + 'stop working the moment you do, so only do this if it actually needs re-onboarding.'
    )) return;
    setBusy(true);
    try {
      const res = await api.reonboardTunnel(r.id);
      setOvpn({
        kind: res.failover ? 'failover' : 'wireguard',
        existingRouter: r,
        script: res.script,
        username: r.name,
        nasIp: res.assignedIp,
        defaultApiPort: 8728,
        sync: res.sync,
      });
    } catch (e) {
      store.toast(`Could not re-issue the tunnel: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  /**
   * Ships a failover-logic change (a staleAfter/confirmChecks tuning) to a router
   * that already has WireGuard+OVPN failover set up, straight over the live API
   * connection — no paste-in script, and no touching tunnel keys at all, unlike
   * "Re-onboard tunnel" above.
   */
  const refreshFailover = async (r) => {
    setBusy(true);
    try {
      const res = await api.refreshFailover(r.id);
      store.toast(res.skipped ? `Nothing to refresh on ${r.name} — ${res.skipped}` : `${r.name}'s failover logic is up to date`);
    } catch (e) {
      store.toast(`Could not refresh it: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  const copyScript = async () => {
    try {
      await navigator.clipboard.writeText(ovpn.script);
      setOnboard((o) => (o ? { ...o, copied: true } : o));
      store.toast('Script copied — paste it into the MikroTik terminal');
    } catch {
      store.toast('Copy failed — select the text and copy manually');
    }
  };

  // There is no Test CoA button any more. CoA is an optimisation — without it a
  // new speed applies at the subscriber's next reconnect rather than instantly —
  // and Configure switches it on anyway, so a button that mostly reported
  // "no answer" only made a working router look broken. POST
  // /api/routers/:id/test-coa still exists for diagnosis.

  /**
   * Step one of Configure: log in and read the ports, so the operator can say
   * which are LAN before anything is changed. Nothing is written yet.
   *
   * The admin login is only needed the first time — the server creates its own
   * account from it and uses that thereafter, so an operator changing their own
   * password does not quietly break every later push.
   */
  const openConfigure = async (r, creds) => {
    setConfiguring(r.id);
    try {
      const info = await api.routerInterfaces(r.id, creds ?? {});
      setAdminPrompt(null);
      setPlan({
        router: r,
        creds: creds ?? {},
        lan: info.lan ?? [],
        bridges: info.bridges ?? [],
        version: info.version,
        identity: info.identity,
        // Nothing preselected: bridging a port that carries the uplink would take
        // the site off the internet, and only the operator knows which that is.
        selected: [],
        bridge: (info.bridges ?? [])[0]?.name ?? 'bridge-lan',
      });
    } catch (e) {
      if (e.status === 428) setAdminPrompt({ router: r, username: 'admin', password: '' });
      else store.toast(`${r.name}: ${e.message}`);
    } finally {
      setConfiguring(null);
    }
  };

  /**
   * Apply the configuration, and say what happened.
   *
   * A toast was not enough: the push takes several seconds against a router over
   * a tunnel, and a dialog that simply closed left no way to tell "it worked"
   * from "nothing happened". The result stays on screen until dismissed, listing
   * each step, and offers to run again.
   */
  const loadTunnels = useCallback(() => {
    api.routerTunnels().then(setTunnels).catch(() => {});
  }, []);

  useEffect(() => { loadTunnels(); }, [loadTunnels]);

  /**
   * Adopt the address a router is really dialling in on.
   *
   * The alternative was retyping it into Edit, which is how the two got out of
   * step in the first place.
   */
  const adoptAddress = async (router, address) => {
    try {
      const updated = await api.updateRouter(router.id, { host: address });
      store.setCollection('routers', (rs) => rs.map((x) => (x.id === router.id ? updated : x)));
      store.toast(`${router.name} now points at ${address}`);
      loadTunnels();
    } catch (e) {
      store.toast(`Could not update: ${e.message}`);
    }
  };

  /**
   * Live throughput, polled while the panel is open.
   *
   * Every poll is a fresh connection to the router, so closing the panel stops
   * the load entirely — no socket left behind when a tab is closed or a laptop
   * is shut. Five seconds is slow enough not to punish a rural link and fast
   * enough that plugging a cable in shows up while you are still holding it.
   */
  const [traffic, setTraffic] = useState(null);   // { router, ports, error, at }
  // Per-port rolling history for the sparkline next to each row — keyed by
  // port name, capped to the last 20 samples (100s at this 5s cadence).
  const [trafficHistory, setTrafficHistory] = useState({});

  useEffect(() => {
    if (!traffic?.router) return undefined;
    let live = true;
    setTrafficHistory({});
    const tick = async () => {
      try {
        const out = await api.routerTraffic(traffic.router.id);
        if (!live) return;
        setTraffic((t) => (t?.router?.id === traffic.router.id
          ? { ...t, ports: out.ports, at: out.at, error: null } : t));
        setTrafficHistory((h) => {
          const next = { ...h };
          for (const p of out.ports) {
            next[p.name] = [...(h[p.name] ?? []), { rxBps: p.rxBps, txBps: p.txBps }].slice(-20);
          }
          return next;
        });
      } catch (e) {
        if (live) setTraffic((t) => (t?.router?.id === traffic.router.id
          ? { ...t, error: e.message } : t));
      }
    };
    tick();
    const id = setInterval(tick, 5000);
    return () => { live = false; clearInterval(id); };
  }, [traffic?.router?.id]);

  /**
   * A one-off check, not a live poll like Traffic above — "is this site
   * slow right now" is answered by a single reading, and re-pinging every
   * few seconds would just be extra load on a router that may already be on
   * a rural link for no real benefit.
   */
  const [ping, setPing] = useState(null);   // { router, result, error } while the modal is open
  async function runPing(r) {
    setPing({ router: r, result: null, error: null });
    try {
      const result = await api.routerPing(r.id);
      setPing((p) => (p?.router?.id === r.id ? { ...p, result } : p));
    } catch (e) {
      setPing((p) => (p?.router?.id === r.id ? { ...p, error: e.message } : p));
    }
  }

  /** Same one-off-reading shape as Ping above, for CPU/memory/uptime/version straight off the router. */
  const [wanFor, setWanFor] = useState(null);     // the router whose internet links are being set up
  const [sysInfo, setSysInfo] = useState(null);   // { router, result, error } while the modal is open
  async function runSystemInfo(r) {
    setSysInfo({ router: r, result: null, error: null });
    try {
      const result = await api.routerSystemInfo(r.id);
      setSysInfo((p) => (p?.router?.id === r.id ? { ...p, result } : p));
    } catch (e) {
      setSysInfo((p) => (p?.router?.id === r.id ? { ...p, error: e.message } : p));
    }
  }

  /**
   * Lock a device (a TV, a printer — anything with no browser to log into a
   * hotspot page with) to a fixed IP by its MAC address. bindDeviceByMac/
   * unbindDeviceByMac on the server already existed and worked, driving the
   * public hotspot voucher flow's own "get this TV online" button — this is
   * the same thing, reachable directly by an operator for a device that
   * isn't going through a voucher purchase at all.
   */
  const [devices, setDevices] = useState(null);   // { router, nearby, locked, error, busyMac, form }

  const openDevices = async (r) => {
    setDevices({ router: r, nearby: null, locked: null, error: null, busyMac: null, form: null });
    try {
      const out = await api.routerDevices(r.id);
      setDevices((d) => (d?.router?.id === r.id ? { ...d, ...out } : d));
    } catch (e) {
      setDevices((d) => (d?.router?.id === r.id ? { ...d, error: e.message } : d));
    }
  };

  const refreshDevices = async () => {
    if (!devices?.router) return;
    try {
      const out = await api.routerDevices(devices.router.id);
      setDevices((d) => (d ? { ...d, ...out, error: null } : d));
    } catch (e) {
      setDevices((d) => (d ? { ...d, error: e.message } : d));
    }
  };

  const submitLock = async () => {
    const { mac, downKbps, upKbps, label } = devices.form;
    setDevices((d) => ({ ...d, busyMac: mac }));
    try {
      await api.lockRouterDevice(devices.router.id, {
        mac, downKbps: Number(downKbps) || 2000, upKbps: Number(upKbps) || 1000, label,
      });
      store.toast(`${label || mac} locked to a fixed IP`);
      setDevices((d) => ({ ...d, form: null }));
      await refreshDevices();
    } catch (e) {
      store.toast(`Could not lock: ${e.message}`);
    } finally {
      setDevices((d) => (d ? { ...d, busyMac: null } : d));
    }
  };

  const unlockDevice = async (mac, label) => {
    if (!window.confirm(`Unlock ${label || mac}? It will need to log into the hotspot page again next time.`)) return;
    setDevices((d) => ({ ...d, busyMac: mac }));
    try {
      await api.unlockRouterDevice(devices.router.id, mac);
      store.toast(`${label || mac} unlocked`);
      await refreshDevices();
    } catch (e) {
      store.toast(`Could not unlock: ${e.message}`);
    } finally {
      setDevices((d) => (d ? { ...d, busyMac: null } : d));
    }
  };

  /**
   * Import the router's own PPPoE accounts.
   *
   * Preview first, always. Creating several hundred customers is not something
   * to do on a misclick, and the operator needs to see how many are new, how
   * many already exist, and which cannot come across before agreeing to it.
   */
  const [importing, setImporting] = useState(null);   // { router, preview, result, busy }

  /**
   * The router's own copies of logins billing already holds (old hotspot users and PPP secrets from before billing took over).
   * RouterOS answers from its local list first, so those copies override billing. Preview, then remove; anyone online is skipped.
   */
  const [cleaning, setCleaning] = useState(null);   // { router, preview, result, busy, error }
  const openClean = async (r) => {
    setCleaning({ router: r, busy: true });
    try {
      setCleaning({ router: r, preview: await api.cleanLocalCopies(r.id, { apply: false }), busy: false });
    } catch (e) {
      setCleaning({ router: r, error: e.message, busy: false });
    }
  };
  const applyClean = async () => {
    setCleaning((c) => ({ ...c, busy: true, error: null }));
    try {
      setCleaning((c) => ({ ...c, result: undefined, busy: true }));
      const result = await api.cleanLocalCopies(cleaning.router.id, { apply: true });
      setCleaning((c) => ({ ...c, result, busy: false }));
    } catch (e) {
      setCleaning((c) => ({ ...c, error: e.message, busy: false }));
    }
  };

  /** Which login page each hotspot router serves; "Update" sends the current one to the routers that are behind. */
  const [pages, setPages] = useState(null);   // { busy, error, data }
  const checkPages = async (apply) => {
    setPages((p) => ({ ...(p ?? {}), busy: true, error: null }));
    try { setPages({ busy: false, data: await api.hotspotLoginPages({ apply }) }); }
    catch (e) { setPages({ busy: false, error: e.message }); }
  };

  // The hotspot users that will become access codes: every valid one that has not been unticked.
  const accessPicked = (i) => (i?.preview?.hotspotUsers?.access ?? []).filter((u) => !u.problem && !(i.unticked ?? []).includes(u.name)).map((u) => u.name);
  // What to bring in from the router: PPPoE, hotspot, or both (the default).
  const wantPpp = (i) => (i?.what ?? 'both') !== 'hotspot';
  const wantHs = (i) => (i?.what ?? 'both') !== 'pppoe';
  const importCount = (i) => {
    const p = i.preview;
    const ppp = wantPpp(i) ? p.importable.length + p.importableActive.length : 0;
    if (!wantHs(i)) return ppp;
    const base = ppp + p.hotspotImportable.length;
    if (i.hotspotAs !== 'access') return base + (p.hotspotUsers?.importable.length ?? 0) + (i.noLimitPlanId ? (p.hotspotUsers?.noLimit.length ?? 0) : 0);
    return base + accessPicked(i).length;
  };

  const previewImport = async (r) => {
    setImporting({ router: r, busy: true });
    try {
      const preview = await api.previewSecrets(r.id);
      setImporting({ router: r, preview, busy: false });
    } catch (e) {
      setImporting({ router: r, error: e.message, busy: false });
    }
  };

  const applyImport = async () => {
    setImporting((i) => ({ ...i, busy: true }));
    try {
      const result = await api.importSecrets(importing.router.id, {
        noLimitPlanId: importing.noLimitPlanId || undefined,
        hotspotAs: importing.hotspotAs === 'access' ? 'access' : 'voucher',
        newIp: !importing.keepIp,
        lockMac: !importing.noLock,
        autoPlan: !importing.noAutoPlan,
        pick: accessPicked(importing),
        what: importing.what ?? 'both',
      });
      setImporting((i) => ({ ...i, result, busy: false }));
      store.setCollection('clients', await api.subscribers());
      store.toast(`Imported ${result.imported} client(s)`);
    } catch (e) {
      setImporting((i) => ({ ...i, error: e.message, busy: false }));
    }
  };

  /**
   * Close the result dialog once a push has succeeded.
   *
   * Only on success, and only after a pause long enough to read the summary.
   * A failure stays until dismissed: it names the step that broke and is the
   * one thing worth keeping on screen. Closing that automatically would hide
   * the only explanation the operator gets.
   */
  useEffect(() => {
    if (result?.state !== 'ok') return undefined;
    // Two and a half seconds: long enough to read "configured" and see the
    // list, short enough that it does not feel like waiting on the app.
    const id = setTimeout(() => setResult(null), 2500);
    return () => clearTimeout(id);
  }, [result?.state, result?.router?.id]);

  /**
   * `interactive: false` is Refresh's own flag — it re-sends the current
   * settings unattended, and unattended must never mean popping a modal
   * asking someone to type the router's admin password. If the stored
   * service account has gone stale (a factory reset, a re-onboard) the
   * server still answers 428 exactly as it would for Configure; the only
   * difference here is that Refresh reports that as a plain failure and
   * points at Configure, rather than opening the credentials dialog itself.
   * Configure keeps the interactive prompt, since typing the admin password
   * once is the whole point of that button.
   */
  // What a running push is doing now (its step, and for how long), shown in the dialog while it waits. A dialog that was hidden stays hidden.
  const onPushProgress = (routerId) => (p) => setResult((x) => (x?.state === 'running' && x.router?.id === routerId ? { ...x, step: p.step, stepSec: p.stepSec } : x));
  const runAutoconfig = async (r, opts, { interactive = true, thenHotspot = false } = {}) => {
    setConfiguring(r.id);
    // The port picker has served its purpose the moment Apply is pressed, and
    // leaving it up stacks two dialogs: a dead form on top, the live progress
    // behind it. The result dialog takes over from here and reports running,
    // succeeded or failed.
    //
    // Safe to discard the selection: if the push stops to ask for the admin
    // password, that path reopens Configure, which reads the ports again.
    setPlan(null);
    setResult({ router: r, state: 'running', opts, startedAt: Date.now() });
    try {
      const res = await api.autoconfigRouter(r.id, opts ?? {}, onPushProgress(r.id));
      setAdminPrompt(null);
      setResult({ router: r, state: 'ok', applied: res.applied ?? [], version: res.version, opts });
      if (thenHotspot || chain?.routerId === r.id) { setChain(null); runHotspot(r, opts); }
      store.setCollection('routers', (rs) =>
        rs.map((x) => (x.id === r.id
          ? { ...x, autoconfig_last_ok: true, autoconfig_last_at: new Date().toISOString(), ros_version: res.version }
          : x)));
    } catch (e) {
      // 428 is the server saying it has no working account and needs one from
      // you — normally that opens the prompt, but not for a Refresh.
      if (e.status === 428 && interactive) {
        setResult(null);
        setAdminPrompt({ router: r, username: 'admin', password: '' });
      } else {
        // Whatever it managed before failing is worth showing — it says how far
        // it got, which is the difference between "wrong password" and "wrong port".
        setResult({
          router: r, state: 'failed',
          error: e.status === 428
            ? `${e.message} Use Configure to enter it — Refresh never asks.`
            : e.message,
          applied: e.body?.applied ?? [], opts,
        });
        store.setCollection('routers', (rs) =>
          rs.map((x) => (x.id === r.id ? { ...x, autoconfig_last_ok: false } : x)));
      }
    } finally {
      setConfiguring(null);
    }
  };

  /**
   * Push the hotspot, separately from Configure.
   *
   * Its own button because the two are wanted at different moments: a PPPoE
   * tower is set up once and left alone, while a hotspot site gets pushed,
   * checked, and pushed again after a plan changes. Sharing one button meant
   * re-sending PPPoE just to fix a captive portal.
   *
   * Reuses the same result dialog, so "it is working" and "it failed at the
   * firewall" look the same wherever they came from.
   */
  const runHotspot = async (r, opts) => {
    setConfiguring(r.id);
    setResult({ router: r, state: 'running', hotspot: true, opts, startedAt: Date.now() });
    try {
      const res = await api.pushHotspot(r.id, opts ?? {}, onPushProgress(r.id));
      setAdminPrompt(null);
      setResult({ router: r, state: 'ok', hotspot: true, applied: res.applied ?? [], opts });
      store.setCollection('routers', (rs) =>
        rs.map((x) => (x.id === r.id
          ? { ...x, autoconfig_last_ok: true, autoconfig_last_at: new Date().toISOString() }
          : x)));
    } catch (e) {
      if (e.status === 428) {
        setResult(null);
        setAdminPrompt({ router: r, username: 'admin', password: '', hotspot: true });
      } else {
        setResult({ router: r, state: 'failed', hotspot: true, error: e.message,
                    applied: e.body?.applied ?? [], opts });
      }
    } finally {
      setConfiguring(null);
    }
  };

  /**
   * Read the router's RADIUS settings back and compare them with ours.
   *
   * "RADIUS is not working" is not something anyone can act on. This turns it
   * into a specific wrong value — or confirms both ends agree, which points the
   * search somewhere else entirely.
   */
  const [radiusReport, setRadiusReport] = useState(null);
  // Old rules left by a previous billing system: what the scan found and what is ticked.
  const [cleanup, setCleanup] = useState(null);
  const [showCredentials, setShowCredentials] = useState(false);
  const checkRadius = async (r) => {
    setRadiusReport({ router: r, kind: 'RADIUS', state: 'running' });
    try {
      const res = await api.radiusCheck(r.id);
      setRadiusReport({ router: r, kind: 'RADIUS', state: 'done', ...res });
    } catch (e) {
      setRadiusReport({ router: r, kind: 'RADIUS', state: 'done', error: e.message, ...(e.body ?? {}) });
    }
  };

  /**
   * Why the captive portal is not appearing.
   *
   * Shares the report dialog with Check RADIUS, because the shape of the
   * answer is the same: a list of things that must all be true, with the ones
   * that are not explained. "The login page does not pop" has half a dozen
   * causes that look identical from a guest's phone, and every one of them is
   * readable on the router.
   */
  const checkHotspot = async (r) => {
    setRadiusReport({ router: r, kind: 'Hotspot', state: 'running' });
    try {
      const res = await api.hotspotCheck(r.id);
      setRadiusReport({ router: r, kind: 'Hotspot', state: 'done', ...res });
    } catch (e) {
      setRadiusReport({ router: r, kind: 'Hotspot', state: 'done', error: e.message, ...(e.body ?? {}) });
    }
  };

  const openCleanup = async (r) => {
    setCleanup({ router: r, state: 'loading', items: [], picked: {} });
    try {
      const { items } = await api.routerCleanupPreview(r.id);
      // Only the confident matches start ticked; the "might be" ones are shown
      // but left for the operator to choose.
      setCleanup({ router: r, state: 'ready', items, picked: Object.fromEntries(items.filter((i) => i.strong).map((i) => [i.key, true])) });
    } catch (e) {
      setCleanup({ router: r, state: 'error', items: [], picked: {}, error: e.message });
    }
  };

  const applyCleanup = async () => {
    const keys = Object.keys(cleanup.picked).filter((k) => cleanup.picked[k]);
    if (!keys.length) return;
    setCleanup((c) => ({ ...c, state: 'removing' }));
    try {
      const out = await api.routerCleanupApply(cleanup.router.id, keys);
      setCleanup((c) => ({ ...c, state: 'done', result: out }));
    } catch (e) {
      setCleanup((c) => ({ ...c, state: 'error', error: e.message }));
    }
  };

  /** Re-send the same configuration. Safe by design: pushes update, not duplicate. */
  const rerun = (r) => {
    const last = result?.opts ?? {};
    runAutoconfig(r, last);
  };

  const saveEdit = async () => {
    if (!edit.name?.trim() || !edit.host?.trim())
      return store.toast('Nickname and NAS address are both required');
    setBusy(true);
    try {
      const updated = await api.updateRouter(edit.id, {
        name: edit.name, host: edit.host, secret: edit.secret,
        apiPort: Number(edit.apiPort) || undefined, role: edit.role,
        collectionMode: edit.collectionMode,
        // Only sent when the operator actually touched it — otherwise a
        // save that changes nothing about the upstream field would still
        // resend its pre-filled current value and get treated as a manual
        // override, silently taking an auto-detected router off the
        // background sweep.
        ...(edit.upstreamProvider !== edit.originalUpstreamProvider
          ? { upstreamProvider: edit.upstreamProvider ?? '' } : {}),
      });
      store.setCollection('routers', (rs) => rs.map((r) => (r.id === updated.id ? updated : r)));
      store.toast(`${updated.name} updated`);
      setEdit(null);
    } catch (e) {
      store.toast(`Could not save: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  const detectUpstream = async (routerId) => {
    setDetecting(routerId);
    try {
      const updated = await api.detectRouterUpstream(routerId);
      store.setCollection('routers', (rs) => rs.map((r) => (r.id === updated.id ? updated : r)));
      if (edit?.id === routerId) {
        setEdit((s) => ({ ...s, upstreamProvider: updated.upstream_provider ?? '', upstreamSource: updated.upstream_source, originalUpstreamProvider: updated.upstream_provider ?? '' }));
      }
      store.toast(`Detected: ${updated.upstream_provider}`);
    } catch (e) {
      store.toast(`Could not detect an upstream: ${e.message}`);
    } finally {
      setDetecting(null);
    }
  };

  // Deleting a router strands any subscriber pointing at it, so the server
  // refuses while any remain and says how many.
  const removeRouter = async (r, force = false) => {
    if (!force && !window.confirm(`Delete ${r.name}? Its tunnel credentials are revoked and ${r.host} is freed for reuse.`))
      return;
    try {
      const res = await api.deleteRouter(r.id, force);
      store.setCollection('routers', (rs) => rs.filter((x) => x.id !== r.id));
      // The server revoked the matching tunnel credential too; drop it here so the
      // count and the list agree without a reload.
      store.setCollection('ovpnClients', (cs) =>
        cs.filter((c) => String(c.assigned_ip).split('/')[0] !== String(r.host).split('/')[0]));
      store.toast(res.detached
        ? `${r.name} deleted — ${res.freed ?? r.host} freed, ${res.detached} customer(s) detached`
        : `${r.name} deleted — ${res.freed ?? r.host} is free again`);
    } catch (e) {
      // The server refuses while customers are attached, but offers a way
      // through rather than leaving the operator stuck — which is what blocked
      // clearing duplicate rows for one physical router.
      if (e.body?.canForce) {
        const n = e.body.subscribers;
        if (window.confirm(
          `${e.message}

Delete anyway? ${n} customer${n === 1 ? '' : 's'} stay, but lose their router. `
          + 'They keep working and keep their speed; only mid-session speed changes wait for a reconnect '
          + 'until you give them another router.'
        )) {
          return removeRouter(r, true);
        }
        return;
      }
      store.toast(e.message);
    }
  };

  /**
   * Minting a script allocates an address and a credential straight away, so
   * abandoning the flow halfway leaves one behind holding an address. Deleting a
   * router clears its own, but never these — nothing links them to a router.
   */
  const revokeTunnel = async (c) => {
    // The last line of defence. The label already says it, but Revoke is one
    // click and the consequence is a router nobody can reach.
    if (c.connectedNow && !window.confirm(
      `${c.username} is carrying a live tunnel on ${String(c.assigned_ip).split('/')[0]} right now.

Revoking it disconnects that router, and it cannot be reconfigured remotely
afterwards — somebody has to go to the site with the new script.

Revoke anyway?`
    )) return;

    // Said fully, because revoking alone fixes nothing and makes things worse
    // until the second half is done: the router keeps retrying the dead
    // credential every few seconds and stays off the tunnel meanwhile.
    if (!window.confirm(
      `Revoke ${c.username}?

`
      + `The router using it goes offline and keeps retrying every few seconds until you `
      + `press "+ Onboard via OVPN" and paste the new script into it. ${c.assigned_ip} is freed.`
    )) return;
    try {
      const res = await api.revokeOvpnClient(c.id);
      store.setCollection('ovpnClients', (cs) => cs.filter((x) => x.id !== c.id));
      store.toast(`${c.username} revoked — ${res.freed} is free again`);
    } catch (e) {
      store.toast(e.message);
    }
  };

  // In the same window as the script: add the router (with the billing login its script created), read its ports, then
  // install only what was ticked on the ports chosen. No admin username or password is asked for.
  const readPorts = async (creds) => {
    const name = onboard?.name.trim();
    if (!name) return store.toast('Give the router a name');
    if (!onboard.pppoe && !onboard.hotspot) return store.toast('Tick PPPoE, Hotspot, or both');
    const role = onboard.pppoe && onboard.hotspot ? 'both' : onboard.pppoe ? 'pppoe' : 'hotspot';
    setBusy(true);
    let created = onboard.router;
    try {
      if (!created) {
        created = await api.createRouter({ name, host: probeHost, apiPort: Number(probePort) || 8728, role, wgPeerId: ovpn?.wgPeerId, serviceToken: ovpn?.serviceToken });
        store.setCollection('routers', (rs) => [...rs, created]);
        setOnboard((o) => (o ? { ...o, router: created } : o));
      }
      const info = await api.routerInterfaces(created.id, creds ?? {});
      const lan = info.lan ?? [];
      setOnboard((o) => (o ? {
        ...o, router: created, ports: lan, error: null, countdown: 10, needLogin: false, creds: creds ?? null,
        // Every free port except the one the internet comes in on (the server refuses that one too).
        selected: lan.filter((p) => !p.uplink && !p.bridge).map((p) => p.name),
        bridge: (info.bridges ?? [])[0]?.name ?? 'bridge-lan', identity: info.identity, version: info.version,
      } : o));
    } catch (e) {
      if (created && (e.status === 428 || creds)) {
        // No billing login on this router (an older script, or its login line failed): ask for the admin login once,
        // right here. A wrong one says so and waits rather than retrying.
        setOnboard((o) => (o ? { ...o, needLogin: true, error: creds ? `The router refused that login: ${e.message}` : null } : o));
      } else {
        const msg = created ? `${created.name}: ${e.message}` : `Could not add the router: ${e.message}`;
        setOnboard((o) => (o ? { ...o, error: `${msg} — trying again…` } : o));
        setTimeout(() => setOnboard((o) => (o ? { ...o, started: false } : o)), 5000);
      }
    } finally {
      setBusy(false);
    }
  };

  // Credentials no router uses and nothing is connected on: left by scripts that were never pasted, or by routers since removed.
  const unusedTunnels = (store.ovpnClients ?? []).filter((c) => !c.connectedNow
    && !routers.some((r) => String(r.host).split('/')[0] === String(c.assigned_ip).split('/')[0]));
  const revokeUnused = async () => {
    const list = unusedTunnels;
    if (!list.length) return;
    if (!window.confirm(`Remove ${list.length} unused OVPN credential${list.length === 1 ? '' : 's'}?\n\n${list.map((c) => `${c.username} (${String(c.assigned_ip).split('/')[0]})`).join('\n')}\n\nNo router uses them and none is connected now. Their addresses are freed.`)) return;
    let done = 0;
    for (const c of list) {
      try {
        await api.revokeOvpnClient(c.id);
        done += 1;
        store.setCollection('ovpnClients', (cs) => cs.filter((x) => x.id !== c.id));
      } catch (e) {
        store.toast(`${c.username}: ${e.message}`);
      }
    }
    store.toast(`Removed ${done} unused credential${done === 1 ? '' : 's'}`);
  };

  const installRouter = () => {
    const r = onboard?.router;
    if (!r) return;
    const opts = { ...(onboard.creds ?? {}), bridge: onboard.bridge, lanPorts: onboard.selected };
    setOvpn(null);
    setChain(null);
    runAutoconfig(r, opts, { thenHotspot: r.role === 'both' || r.role === 'hotspot' });
  };

  // Automatic: the moment the MikroTik answers, add it and read its ports; then install when the countdown runs out.
  useEffect(() => {
    if (!onboard?.reachable || onboard.started || ovpn?.existingRouter || !onboard.name.trim() || !(onboard.pppoe || onboard.hotspot)) return;
    setOnboard((o) => (o ? { ...o, started: true } : o));
    readPorts();
  }, [onboard?.reachable, onboard?.started, onboard?.pppoe, onboard?.hotspot, onboard?.name]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (onboard?.countdown == null) return undefined;
    if (onboard.countdown <= 0) { installRouter(); return undefined; }
    const id = setTimeout(() => setOnboard((o) => (o && o.countdown != null ? { ...o, countdown: o.countdown - 1 } : o)), 1000);
    return () => clearTimeout(id);
  }, [onboard?.countdown]); // eslint-disable-line react-hooks/exhaustive-deps

  const confirmRouter = async () => {
    if (!form.name.trim() || !form.host.trim())
      return store.toast('Nickname and NAS address are both required');
    setBusy(true);
    try {
      const created = await api.createRouter({
        name: form.name,
        host: form.host,
        secret: form.secret,
        apiPort: Number(form.apiPort) || 8728,
        role: form.role,
        serviceToken: ovpn?.serviceToken,
        // Set once the router this peer was minted for actually exists —
        // wg_peers had no router row to point at until this exact moment,
        // which is why a WireGuard-onboarded router showed "Unassigned" in
        // the WireGuard peers list even though the tunnel worked fine.
        wgPeerId: ovpn?.wgPeerId,
      });
      store.setCollection('routers', (rs) => [...rs, created]);
      store.toast(`${created.name} onboarded`);
      setForm(null);
      setOvpn(null);
    } catch (e) {
      store.toast(`Could not add the router: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen
      title="Routers"
      subtitle="MikroTiks reach us over a tunnel, so you need no port-forwarding and no static public IP. Use WireGuard on RouterOS 7; RouterOS 6 has no WireGuard, so use OVPN there."
      actions={
        <>
          {(store.ovpnClients ?? []).length > 0 && (
            <Button
              onClick={() => setShowCredentials((v) => !v)}
              title="Usernames and tunnel addresses. Only needed when a router dials in on an address no row mentions."
            >
              {showCredentials ? 'Hide tunnel credentials' : 'Tunnel credentials'}
            </Button>
          )}
          <Button onClick={() => checkPages(false)} title="See which hotspot routers still serve an old login page, and update them">Login pages</Button>
          <Button onClick={() => setForm(blankRouter())}>Add manually</Button>
          <Button onClick={openDialog}>+ Onboard via OVPN</Button>
          <Button variant="primary" onClick={mintWireguard} disabled={busy}
                  title="RouterOS 7 only. Survives a changing address far better than OVPN.">
            + Onboard via WireGuard
          </Button>
          <Button onClick={mintFailover} disabled={busy}
                  title="RouterOS 7 only. WireGuard as usual, with the router itself switching to OVPN if a carrier or CGNAT link ever blocks WireGuard's UDP port.">
            + Onboard with failover
          </Button>
        </>
      }
    >
      <Grid min={200} gap={14}>
        <Stat label="Routers" value={routers.length} hint="across all sites" />
        <Stat label="Up" value={up} tone={color.green} hint="responding to ping" />
        <Stat label="Down" value={down} tone={down ? color.rust : undefined} hint="watchdog runs every minute" />
        <div role="button" tabIndex={0} title="See and remove OVPN credentials" style={{ cursor: 'pointer' }}
          onClick={() => setShowCredentials((v) => !v)} onKeyDown={(e) => { if (e.key === 'Enter') setShowCredentials((v) => !v); }}>
          <Stat label="OVPN clients" value={(store.ovpnClients ?? []).length}
            hint={unusedTunnels.length ? `${unusedTunnels.length} unused · click to remove` : 'tunnels issued · click to manage'}
            tone={unusedTunnels.length ? color.rust : undefined} />
        </div>
      </Grid>

      {showCredentials && (store.ovpnClients ?? []).length > 0 && (
        <Card
          title="Tunnel credentials"
          actions={unusedTunnels.length > 0 && (
            <Button variant="primary" onClick={revokeUnused}>Remove {unusedTunnels.length} unused</Button>
          )}
        >
          <Table
            rowKey={(c) => c.id}
            empty="None issued"
            rows={store.ovpnClients ?? []}
            columns={[
              { key: 'username', label: 'Username', render: (c) => <span style={{ fontFamily: font.mono, fontSize: 12 }}>{c.username}</span> },
              { key: 'assigned_ip', label: 'Address', render: (c) => <span style={{ fontFamily: font.mono, fontSize: 12 }}>{c.assigned_ip}</span> },
              {
                key: 'router',
                label: 'In use by',
                render: (c) => {
                  const owner = routers.find((r) => String(r.host).split('/')[0] === String(c.assigned_ip).split('/')[0]);
                  if (owner) return owner.name;
                  /*
                   * A credential with no matching router row is not
                   * automatically spare. The server checks the OpenVPN status
                   * file, and if a router is dialled in on this one right now,
                   * revoking it cuts that tunnel — after which the router
                   * cannot be reached to put it right.
                   *
                   * That is also the shape of the mismatch itself: a router
                   * connected on one address while its row in the app points
                   * at another. Saying so here is the whole diagnosis.
                   */
                  if (c.connectedNow) {
                    return (
                      <span style={{ color: color.rust, fontWeight: 600 }}>
                        a router is connected on this now — do not revoke; point a router row at{' '}
                        <span style={{ fontFamily: font.mono }}>{String(c.assigned_ip).split('/')[0]}</span>
                      </span>
                    );
                  }
                  return <span style={{ color: color.muted }}>no router — safe to revoke</span>;
                },
              },
              {
                key: 'connected_at',
                label: 'Last connected',
                render: (c) => (c.connected_at ? new Date(c.connected_at).toLocaleString('en-KE') : 'never'),
              },
              {
                key: 'actions',
                label: '',
                align: 'right',
                render: (c) => <Button onClick={() => revokeTunnel(c)}>Revoke</Button>,
              },
            ]}
          />
        </Card>
      )}

      <WinboxAccess store={store} />
      <WireguardPeers store={store} />

      {/* A router hammering the tunnel with a credential we no longer have.
          Revoking does not stop it trying — RouterOS retries every few seconds
          for ever — so without this the fleet reads as down and nothing says
          why. */}
      {tunnels.rejected?.length > 0 && (
        <div style={{
          fontSize: 13, color: color.rust, background: '#fdece5',
          border: '1px solid #f3c7b6', borderRadius: radius.md,
          padding: '10px 13px', marginBottom: 12,
        }}>
          {tunnels.rejected.map((r) => (
            <div key={r.username}>
              <strong>{r.username}</strong> is trying to connect with a credential that no longer
              exists — {r.tries} attempt{r.tries === 1 ? '' : 's'} in the last ten minutes. Press{' '}
              <strong>+ Onboard via OVPN</strong> and paste the new script into that router; the
              first line removes the old tunnel.
            </div>
          ))}
        </div>
      )}

      {/* The mismatch that cost days: the router dials in on one address while
          the row says another, every push times out, and it reads as "the
          router is down" rather than "we are calling the wrong number". */}
      {/* Optional chaining, because a reply that omits `stale` — an older API
          behind a half-finished deploy, or an error body — would otherwise take
          the whole Routers page down rather than hiding one banner. */}
      {(tunnels.stale ?? []).filter((r) => r.suggestion).map((r) => (
        <div
          key={r.id}
          style={{
            fontSize: 13, color: color.amberInk, background: color.amberBg,
            border: '1px solid #ecd9a8', borderRadius: radius.md,
            padding: '10px 13px', display: 'flex', gap: 10,
            alignItems: 'center', flexWrap: 'wrap', marginBottom: 12,
          }}
        >
          <span>
            <strong>{r.name}</strong> is set to <code>{String(r.host).split('/')[0]}</code>,
            but the tunnel connected is <code>{r.suggestion}</code>. Pushes will
            time out until these match.
          </span>
          <Button onClick={() => adoptAddress(r, r.suggestion)}>
            Use {r.suggestion}
          </Button>
        </div>
      ))}

      <Card title="Onboarded routers">
        <Table
          rowKey={(r) => r.id}
          empty="No routers yet — onboard your first MikroTik over OVPN"
          rows={routers}
          columns={[
            { key: 'name', label: 'Nickname', render: (r) => <span style={{ fontWeight: 600 }}>{r.name}</span> },
            { key: 'host', label: 'NAS address', render: (r) => <span style={{ fontFamily: font.mono, fontSize: 12 }}>{r.host}</span> },
            { key: 'api_port', label: 'API port', align: 'right', render: (r) => <span style={{ fontFamily: font.mono }}>{r.api_port}</span> },
            { key: 'role', label: 'Role' },
            {
              key: 'clients', label: 'Clients',
              render: (r) => {
                const n = clientsByRouter.get(r.id) ?? { total: 0, online: 0 };
                const link = { border: 0, background: 'none', padding: 0, cursor: 'pointer', font: 'inherit' };
                return (
                  <span style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                    <button type="button" style={{ ...link, fontWeight: 600, color: color.ink, textDecoration: 'underline' }} title={`See ${r.name}'s clients`}
                      onClick={() => navigate(`/clients?router=${encodeURIComponent(r.id)}`)}>{n.total}</button>
                    <span style={{ color: color.muted }}> · </span>
                    <button type="button" style={{ ...link, color: n.online ? color.green : color.muted, textDecoration: 'underline' }} title={`See who is online on ${r.name}`}
                      onClick={() => navigate(`/clients?router=${encodeURIComponent(r.id)}&status=online`)}>{n.online} online</button>
                  </span>
                );
              },
            },
            {
              key: 'upstream_provider', label: 'Upstream',
              render: (r) => r.upstream_provider
                ? <span>{r.upstream_provider}{r.upstream_source === 'manual' && <span style={{ color: color.muted, fontSize: 11 }}> (manual)</span>}</span>
                : <span style={{ color: color.muted }}>—</span>,
            },
            { key: 'onboarding', label: 'Onboarded' },
            { key: 'status', label: 'Status', render: (r) => <Badge tone={r.status}>{r.status}</Badge> },
            {
              key: 'health',
              label: 'CPU / memory',
              render: (r) => (r.health_at && r.status === 'up' ? (
                <span title={`Read ${new Date(r.health_at).toLocaleString('en-KE')}`} style={{ fontSize: 12.5, whiteSpace: 'nowrap' }}>
                  <span style={{ color: Number(r.cpu_load) >= 80 ? color.rust : undefined, fontWeight: Number(r.cpu_load) >= 80 ? 700 : 400 }}>{r.cpu_load ?? '—'}%</span>
                  {' / '}
                  <span style={{ color: Number(r.mem_used_pct) >= 85 ? color.rust : undefined, fontWeight: Number(r.mem_used_pct) >= 85 ? 700 : 400 }}>{r.mem_used_pct ?? '—'}%</span>
                </span>
              ) : <span style={{ color: color.muted }}>—</span>),
            },
            {
              key: 'last_seen',
              label: 'Last seen',
              render: (r) => (r.last_seen ? new Date(r.last_seen).toLocaleString('en-KE') : '—'),
            },
            {
              // CoA is an optimisation, not a requirement: without it a new speed
              // applies when the subscriber next reconnects rather than instantly.
              // It had a column of its own reading "no answer", which made a
              // perfectly working router look broken.
              key: 'configured',
              label: 'Configured',
              render: (r) =>
                !r.autoconfig_last_at ? (
                  <span style={{ color: color.muted }}>not yet</span>
                ) : r.autoconfig_last_ok ? (
                  <span title={`RouterOS ${r.ros_version ?? ''}`.trim()} style={{ color: color.green }}>
                    yes
                  </span>
                ) : (
                  /* The reason, not just the word. It was in a tooltip nobody
                     hovers, so a router said "failed" for days while the message
                     naming the broken step sat one pixel away, unread. */
                  <div style={{ display: 'grid', gap: 2, maxWidth: 260 }}>
                    <span style={{ color: color.rust, fontWeight: 600 }}>failed</span>
                    {r.autoconfig_last_error && (
                      <span
                        title={r.autoconfig_last_error}
                        style={{ fontSize: 12, color: color.muted, lineHeight: 1.35 }}
                      >
                        {r.autoconfig_last_error}
                      </span>
                    )}
                  </div>
                ),
            },
            {
              key: 'actions',
              label: '',
              align: 'right',
              render: (r) => (
                <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                  <Button
                    variant={r.autoconfig_last_ok ? undefined : 'primary'}
                    onClick={() => openConfigure(r)}
                    disabled={configuring === r.id}
                  >
                    {configuring === r.id ? 'Reading…' : r.autoconfig_last_ok ? 'Reconfigure' : 'Configure'}
                  </Button>
                  <ActionMenu
                    open={menuFor === r.id}
                    anchorRect={menuFor === r.id ? menuRect : null}
                    menuRef={menuNodeRef}
                    onToggle={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      setMenuFor((id) => (id === r.id ? null : r.id));
                      setMenuRect(rect);
                    }}
                  >
                    {/* Only for routers that serve a hotspot. Offering it on a
                        PPPoE-only tower would invite pushing a captive portal
                        onto a link that has no guests on it. */}
                    {(r.role === 'hotspot' || r.role === 'both') && (
                      <MenuItem
                        onClick={() => { setMenuFor(null); runHotspot(r, {}); }}
                        title="Push DHCP, hotspot server, profile, walled garden and the anti-sharing rule"
                      >
                        Hotspot
                      </MenuItem>
                    )}
                    {/* Re-sends the same settings without asking about ports again —
                        after a reset, after config drift, or after a first attempt
                        that failed. Previously this was hidden until a push had
                        already succeeded, which withheld the retry button from
                        exactly the routers that needed retrying. */}
                    <MenuItem
                      onClick={() => { setMenuFor(null); runAutoconfig(r, {}, { interactive: false }); }}
                      title="Push the current settings again, without asking about ports or admin credentials"
                    >
                      Refresh
                    </MenuItem>
                    <MenuItem
                      onClick={() => { setMenuFor(null); reonboardTunnel(r); }}
                      title="Router lost its tunnel config (e.g. a factory reset)? Re-issue fresh keys for its existing tunnel and get the paste-in script again."
                    >
                      Re-onboard tunnel
                    </MenuItem>
                    <MenuItem
                      onClick={() => { setMenuFor(null); refreshFailover(r); }}
                      title="Push the current WireGuard/OVPN failover logic to this router — no new keys, no paste-in script, just an updated switching rule if this platform has changed it"
                    >
                      Refresh failover logic
                    </MenuItem>
                    <MenuItem
                      onClick={() => { setMenuFor(null); setTraffic({ router: r, ports: null, error: null }); }}
                      title="Live throughput on every port"
                    >
                      Traffic
                    </MenuItem>
                    <MenuItem
                      onClick={() => { setMenuFor(null); runPing(r); }}
                      title="How fast we can reach this router, and how its own uplink to the internet is doing"
                    >
                      Ping
                    </MenuItem>
                    <MenuItem
                      onClick={() => { setMenuFor(null); navigate(`/routers/${r.id}`); }}
                      title="Everything about this router on one page: load, memory, storage, users online, board, addresses and recent alerts"
                    >
                      Details
                    </MenuItem>
                    <MenuItem
                      onClick={() => { setMenuFor(null); runSystemInfo(r); }}
                      title="CPU load, memory, uptime, RouterOS version and board — read live off the router"
                    >
                      System info
                    </MenuItem>
                    {store.session?.perms?.['routers.balance'] && (
                      <MenuItem
                        onClick={() => { setMenuFor(null); setWanFor(r); }}
                        title="For a router with more than one internet link: share the load across them, or keep one as a standby"
                      >
                        Internet links
                      </MenuItem>
                    )}
                    <MenuItem
                      onClick={() => { setMenuFor(null); openDevices(r); }}
                      title="Lock a device (a TV, anything without a browser) to a fixed IP by its MAC address"
                    >
                      Devices
                    </MenuItem>
                    <MenuItem
                      onClick={() => { setMenuFor(null); previewImport(r); }}
                      title="Create clients from the PPPoE accounts already on this router"
                    >
                      Import
                    </MenuItem>
                    <MenuItem
                      onClick={() => { setMenuFor(null); openClean(r); }}
                      title="Remove the router's own copies of hotspot users and PPP logins that billing already holds"
                    >
                      Remove old local copies
                    </MenuItem>
                    <MenuItem
                      onClick={() => { setMenuFor(null); setWinbox(r); }}
                      title="Open this router in Winbox over the VPN, with no public IP or port-forwarding"
                    >
                      Winbox (VPN)
                    </MenuItem>
                    <MenuItem onClick={() => { setMenuFor(null); openEdit(r); }}>
                      Edit
                    </MenuItem>
                    <MenuItem
                      onClick={() => { setMenuFor(null); detectUpstream(r.id); }}
                      title="Look up which ISP this router's own public IP belongs to"
                    >
                      Detect upstream
                    </MenuItem>
                    <MenuItem onClick={() => { setMenuFor(null); checkRadius(r); }}>Check RADIUS</MenuItem>
                    <MenuItem
                      onClick={() => { setMenuFor(null); checkHotspot(r); }}
                      title="Ask the router why the login page is not appearing"
                    >
                      Check hotspot
                    </MenuItem>
                    <MenuItem
                      onClick={() => { setMenuFor(null); openCleanup(r); }}
                      title="Find and remove firewall, NAT and walled-garden rules left by a previous billing system"
                    >
                      Clean up old rules
                    </MenuItem>
                  </ActionMenu>
                  <Button onClick={() => removeRouter(r)}>Delete</Button>
                </div>
              ),
            },
          ]}
        />
      </Card>

      {wanFor && <WanBalance router={wanFor} onClose={() => setWanFor(null)} />}

      <Modal
        open={!!winbox}
        title={`Winbox: ${winbox?.name ?? ''}`}
        onClose={() => setWinbox(null)}
        footer={<Button onClick={() => setWinbox(null)}>Close</Button>}
      >
        {winbox && (() => {
          const tunnelAddr = String(winbox.host).split('/')[0];
          const canIssue = store.session?.role === 'owner' || !!store.session?.superAdmin;
          const up = winbox.status === 'up';
          return (
            <div style={{ display: 'grid', gap: 14, fontSize: 13.5, color: color.inkSoft }}>
              <div>
                Router on the tunnel right now:{" "}
                <b style={{ color: up ? color.green : color.rust }}>{up ? 'connected' : 'not connected'}</b>
                {!up && ' (Winbox cannot reach it until it is back on the tunnel)'}
              </div>
              {winInfo?.error && <p style={{ margin: 0, color: color.rust }}>{winInfo.error}</p>}
              {winInfo?.open ? (
                <div style={{ display: 'grid', gap: 8, background: color.tileBg, borderRadius: radius.md, padding: 12 }}>
                  <span>Paste this into Winbox, in Connect To, and sign in with the router's own login:</span>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                    <b style={{ fontFamily: font.mono, fontSize: 15 }}>{winInfo.address}</b>
                    <Button variant="primary" onClick={() => copyText(winInfo.address)}>Copy</Button>
                  </div>
                  <span style={{ fontSize: 12.5, color: color.muted }}>
                    Open until {new Date(winInfo.until).toLocaleTimeString('en-KE', { hour: '2-digit', minute: '2-digit' })}, then it closes by itself.
                  </span>
                  <div><Button onClick={() => setWinboxOpen(false)} disabled={winboxBusy}>Close it now</Button></div>
                </div>
              ) : canIssue ? (
                <div style={{ display: 'grid', gap: 6 }}>
                  <span>Open a port for this router for 4 hours, then paste the address it gives you into Winbox. No VPN and no public IP needed.</span>
                  <div>
                    <Button variant="primary" onClick={() => setWinboxOpen(true)} disabled={winboxBusy || !winInfo || !!winInfo.error}>
                      {winboxBusy ? 'Opening…' : 'Open Winbox for 4 hours'}
                    </Button>
                  </div>
                </div>
              ) : (
                <p style={{ margin: 0, color: color.muted }}>Only an administrator can open Winbox for a router.</p>
              )}
              <details>
                <summary style={{ cursor: 'pointer' }}>Or use a VPN instead</summary>
                <div style={{ display: 'grid', gap: 8, marginTop: 8 }}>
                  <span>Import your VPN profile into OpenVPN and connect, then in Winbox use Connect To <b style={{ fontFamily: font.mono }}>{tunnelAddr}</b>.</span>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <Button onClick={() => copyText(tunnelAddr)}>Copy tunnel address</Button>
                    {canIssue && <Button onClick={getVpnProfile} disabled={winboxBusy}>Download VPN profile</Button>}
                  </div>
                </div>
              </details>
            </div>
          );
        })()}
      </Modal>

      <Modal
        open={!!pages}
        title="Hotspot login pages"
        onClose={() => setPages(null)}
        footer={
          <>
            <Button onClick={() => setPages(null)}>Close</Button>
            <Button onClick={() => checkPages(false)} disabled={pages?.busy}>Check again</Button>
            {(pages?.data?.routers ?? []).some((r) => ['old', 'stock', 'missing', 'unknown'].includes(r.state)) && (
              <Button variant="primary" onClick={() => checkPages(true)} disabled={pages?.busy}>Update the ones behind</Button>
            )}
          </>
        }
      >
        {pages?.busy && <p>Reading the routers…</p>}
        {pages?.error && <p style={{ color: color.rust }}>{pages.error}</p>}
        {!pages?.busy && pages?.data && (
          <div style={{ display: 'grid', gap: 8 }}>
            <p style={{ margin: 0, color: color.inkSoft, fontSize: 13.5 }}>
              A router keeps serving the login page it was last sent. One that is behind misses what the newer page does (for
              example signing a returning phone in by itself). Current version: {pages.data.current}.
            </p>
            {pages.data.routers.length === 0 && <p>No hotspot routers.</p>}
            {pages.data.routers.map((r) => {
              const label = {
                current: ['Up to date', color.green], updated: ['Updated just now', color.green],
                old: [`Behind (version ${r.version ?? 0})`, color.rust], stock: ['Not our page', color.rust],
                missing: ['No login page', color.rust], unknown: ['Could not read the page version', color.muted],
                unconfigured: ['Not configured', color.muted], offline: ['Could not reach', color.rust],
              }[r.state] ?? [r.state, color.muted];
              return (
                <div key={r.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, borderTop: `1px solid ${color.line ?? '#ddd'}`, paddingTop: 6 }}>
                  <span><b>{r.name}</b>{r.note && <span style={{ color: color.muted, fontSize: 12.5 }}> — {r.note}</span>}</span>
                  <span style={{ color: label[1], whiteSpace: 'nowrap' }}>{label[0]}</span>
                </div>
              );
            })}
          </div>
        )}
      </Modal>

      <Modal
        open={!!cleanup}
        title={`Clean up old rules — ${cleanup?.router?.name ?? ''}`}
        onClose={() => setCleanup(null)}
        footer={
          <>
            <Button onClick={() => setCleanup(null)}>{cleanup?.state === 'done' ? 'Close' : 'Cancel'}</Button>
            {cleanup?.state === 'ready' && (
              <Button
                variant="primary"
                onClick={applyCleanup}
                disabled={!Object.values(cleanup.picked).some(Boolean)}
              >
                Remove {Object.values(cleanup.picked).filter(Boolean).length} selected
              </Button>
            )}
          </>
        }
      >
        {cleanup?.state === 'loading' && <p>Reading the router…</p>}
        {cleanup?.state === 'removing' && <p>Saving a backup on the router, then removing…</p>}
        {cleanup?.state === 'error' && <p style={{ color: color.rust }}>{cleanup.error}</p>}
        {cleanup?.state === 'done' && (
          <div style={{ display: 'grid', gap: 8 }}>
            <p style={{ margin: 0 }}>
              Removed {cleanup.result.removed} rule{cleanup.result.removed === 1 ? '' : 's'}.
              {cleanup.result.backup && <> A backup of the previous configuration is on the router as <b>{cleanup.result.backup}</b> (Files).</>}
            </p>
            {cleanup.result.failed?.length > 0 && (
              <p style={{ margin: 0, color: color.rust }}>
                {cleanup.result.failed.length} could not be removed: {cleanup.result.failed.map((f) => f.error).join('; ')}
              </p>
            )}
            <p style={{ margin: 0, color: color.muted, fontSize: 13 }}>Press Configure to re-apply Vibelink's own rules.</p>
          </div>
        )}
        {cleanup?.state === 'ready' && (
          cleanup.items.length === 0
            ? <p>No leftover rules found. Nothing from a previous billing system was recognised on this router.</p>
            : (
              <div style={{ display: 'grid', gap: 10 }}>
                <p style={{ margin: 0, color: color.inkSoft, fontSize: 13.5 }}>
                  Tick what should go. A backup of the router's configuration is saved on the router first, and
                  nothing is removed if that fails. Rules that protect the router itself (the input chain) and
                  MikroTik's defaults are never listed.
                </p>
                {cleanup.items.map((i) => (
                  <label
                    key={i.key}
                    style={{
                      display: 'flex', gap: 10, alignItems: 'flex-start', padding: '8px 10px',
                      border: `1px solid ${color.line}`, borderRadius: radius.sm, cursor: 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={!!cleanup.picked[i.key]}
                      onChange={(e) => setCleanup((c) => ({ ...c, picked: { ...c.picked, [i.key]: e.target.checked } }))}
                      style={{ marginTop: 3 }}
                    />
                    <span style={{ minWidth: 0 }}>
                      <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: '.05em', color: color.muted }}>{i.section.toUpperCase()}</span>
                      <span style={{ display: 'block', fontFamily: font.mono, fontSize: 12, wordBreak: 'break-word' }}>{i.summary}</span>
                      <span style={{ display: 'block', fontSize: 12.5, color: i.strong ? color.inkSoft : color.amberInk }}>{i.why}</span>
                    </span>
                  </label>
                ))}
              </div>
            )
        )}
      </Modal>

      {/* Step 0 — the two things the script cannot guess */}
      <Modal
        open={dial.open}
        title="Onboard over OVPN"
        onClose={() => setDial((d) => ({ ...d, open: false }))}
        footer={
          <>
            <Button onClick={() => setDial((d) => ({ ...d, open: false }))}>Cancel</Button>
            <Button variant="primary" onClick={mintScript} disabled={busy}>
              {busy ? 'Working…' : 'Generate script'}
            </Button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <Field label="RouterOS version">
            <select
              value={dial.routerosVersion}
              onChange={(e) => setDial((d) => ({ ...d, routerosVersion: e.target.value }))}
              style={{
                padding: '7px 10px', border: `1px solid ${color.line}`, borderRadius: radius.md,
                background: color.subtleBg, fontSize: 13, width: '100%',
              }}
            >
              <option value="7">RouterOS 7</option>
              <option value="6">RouterOS 6</option>
            </select>
          </Field>
          <span style={{ fontSize: 12, color: color.muted }}>
            Check with <code style={{ fontFamily: font.mono }}>/system resource print</code>. The two
            versions spell the cipher differently, and the wrong one fails with a bare “syntax error”.
          </span>

          <Field label="Address the router should dial">
            <Input
              value={dial.serverHost}
              onChange={(e) => setDial((d) => ({ ...d, serverHost: e.target.value }))}
              placeholder={detected ? '' : 'detecting…'}
            />
          </Field>
          {/* A hostname only this browser can resolve produces a script that fails
              on the router with no useful error, so say so before it is pasted. */}
          {detected?.detected || /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(dial.serverHost) ? (
            <span style={{ fontSize: 12, color: color.rust }}>
              This looks like a private or local address. Fine on a bench where the router shares
              your network — but a router at a customer site cannot dial it. In production set
              ROOT_DOMAIN (or OVPN_PUBLIC_HOST) on the server.
            </span>
          ) : (
            <span style={{ fontSize: 12, color: color.muted }}>
              Detected from this deployment. Override it if the tunnel answers on a different name
              or address — it just has to be something this router can reach on port {detected?.port ?? 1194}.
            </span>
          )}
        </div>
      </Modal>

      {/* Step 1 — the generated RouterOS script */}
      <Modal
        open={!!ovpn && !form}
        title={ovpn?.existingRouter
          ? `Re-onboard ${ovpn.existingRouter.name}'s tunnel`
          : ovpn?.kind === 'wireguard'
          ? 'Paste this into the MikroTik terminal (WireGuard)'
          : ovpn?.kind === 'failover'
          ? 'Paste this into the MikroTik terminal (WireGuard + OVPN failover)'
          : 'Paste this into the MikroTik terminal'}
        width={640}
        onClose={() => setOvpn(null)}
        footer={
          ovpn?.existingRouter ? (
            <>
              <Button variant={onboard?.reachable ? 'primary' : undefined} onClick={() => setOvpn(null)}>{onboard?.reachable ? 'Done' : 'Close'}</Button>
            </>
          ) : (
            <>
              <Button onClick={() => setOvpn(null)}>Close</Button>
            </>
          )
        }
      >
        {ovpn && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', gap: 16, fontSize: 12.5, flexWrap: 'wrap' }}>
              <span>
                {ovpn.kind === 'wireguard' ? 'Peer' : ovpn.kind === 'failover' ? 'OVPN username' : 'Username'}{' '}
                <strong style={{ fontFamily: font.mono }}>{ovpn.username}</strong>
              </span>
              <span>
                Tunnel IP <strong style={{ fontFamily: font.mono }}>{ovpn.nasIp}</strong>
              </span>
            </div>
            {ovpn.sync && !ovpn.sync.reloaded && (
              <div style={{
                display: 'flex', flexDirection: 'column', gap: 6, padding: '10px 12px',
                border: `1px solid ${color.rust}`, borderRadius: radius.md, background: `${color.rust}11`,
              }}>
                <strong style={{ fontSize: 12.5, color: color.rust }}>
                  The server hasn't picked up this peer yet — the handshake below will not complete until you run this.
                </strong>
                <span style={{ fontSize: 12, color: color.muted }}>
                  This side wrote the new peer to wg0's config but couldn't hot-reload the live tunnel
                  from here. Run this on the server once, before or right after pasting the script into
                  the router:
                </span>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <code style={{
                    flex: 1, fontFamily: font.mono, fontSize: 11.5, padding: '6px 8px',
                    background: '#12211d', color: '#eaf3ef', borderRadius: radius.sm, overflowX: 'auto',
                  }}>
                    {ovpn.sync.fallbackCmd ?? 'docker compose -f docker-compose.prod.yml exec wireguard wg syncconf wg0 /config/wg_confs/wg0.conf'}
                  </code>
                  <Button onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(
                        ovpn.sync.fallbackCmd ?? 'docker compose -f docker-compose.prod.yml exec wireguard wg syncconf wg0 /config/wg_confs/wg0.conf');
                      store.toast('Command copied');
                    } catch {
                      store.toast('Copy failed — select the text and copy manually');
                    }
                  }}>
                    Copy
                  </Button>
                </div>
              </div>
            )}
            {onboard && (
              <div style={{ display: 'grid', gap: 8, padding: '10px 12px', border: `1px solid ${color.line}`, borderRadius: radius.md, background: color.subtleBg }}>
                {[
                  { ok: onboard.copied, text: onboard.copied ? 'Script copied' : 'Copy the script and paste it into the MikroTik terminal' },
                  {
                    ok: onboard.reachable,
                    wait: !onboard.reachable,
                    text: onboard.reachable
                      ? `MikroTik connected at ${probeHost}${onboard.ms != null ? ` (answered in ${onboard.ms} ms)` : ''}`
                      : `Waiting for MikroTik to connect on ${probeHost}… checking every few seconds`,
                  },
                  ...(ovpn.existingRouter ? [] : [{
                    ok: false,
                    wait: onboard.reachable,
                    text: !onboard.reachable ? 'Then it is added and installed automatically'
                      : !(onboard.pppoe || onboard.hotspot) ? 'Tick PPPoE, Hotspot or both to carry on'
                        : onboard.needLogin ? (onboard.error ?? 'This router has no billing login yet. Enter its admin login once, below.')
                        : onboard.error ? onboard.error
                          : !onboard.ports ? 'Adding the router and reading its ports…'
                            : `Installing on ${onboard.selected.join(', ') || 'no LAN ports'} in ${Math.max(0, onboard.countdown ?? 0)} s. Untick any port that should stay out.`,
                  }]),
                ].map((st, i) => (
                  <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                    <span
                      aria-hidden="true"
                      style={{
                        width: 18, height: 18, borderRadius: '50%', flex: 'none', display: 'grid', placeItems: 'center', fontSize: 11, fontWeight: 700,
                        background: st.ok ? color.green : st.wait ? color.amberBg : color.cardBg,
                        color: st.ok ? '#fff' : color.amberInk, border: st.ok ? 'none' : `1px solid ${st.wait ? '#ecd9a8' : color.line}`,
                      }}
                    >
                      {st.ok ? '✓' : st.wait ? '…' : i + 1}
                    </span>
                    <span style={{ color: st.ok ? color.ink : color.inkSoft ?? color.ink, fontWeight: st.wait ? 600 : 400 }}>{st.text}</span>
                  </div>
                ))}
                {!ovpn.existingRouter && (
                  <div style={{ display: 'grid', gap: 10, marginTop: 4, paddingTop: 10, borderTop: `1px solid ${color.line}` }}>
                    <div style={{ fontSize: 13, fontWeight: 600 }}>What should be installed on this router?</div>
                    <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                      {[
                        { key: 'pppoe', label: 'PPPoE', hint: 'home customers who dial in with a username' },
                        { key: 'hotspot', label: 'Hotspot', hint: 'guests who buy a voucher on the login page' },
                      ].map((o) => (
                        <label
                          key={o.key}
                          style={{
                            flex: '1 1 200px', display: 'flex', gap: 8, alignItems: 'flex-start', padding: '9px 11px', cursor: 'pointer',
                            border: `1px solid ${onboard[o.key] ? color.green : color.line}`, borderRadius: radius.md,
                            background: onboard[o.key] ? '#e7f5ef' : color.cardBg,
                          }}
                        >
                          <input type="checkbox" checked={onboard[o.key]} disabled={onboard.started} onChange={(e) => setOnboard((x) => ({ ...x, [o.key]: e.target.checked }))} style={{ marginTop: 2 }} />
                          <span>
                            <span style={{ fontWeight: 600, fontSize: 13.5 }}>{o.label}</span>
                            <span style={{ display: 'block', fontSize: 12, color: color.muted }}>{o.hint}</span>
                          </span>
                        </label>
                      ))}
                    </div>
                    <span style={{ fontSize: 12, color: color.muted }}>
                      {onboard.pppoe && onboard.hotspot ? 'Both: the PPPoE server and the hotspot are installed on the LAN ports.'
                        : onboard.pppoe ? 'PPPoE only: RADIUS, the PPPoE server and its address pool. No hotspot.'
                          : onboard.hotspot ? 'Hotspot only: RADIUS, the hotspot, its login page and walled garden. No PPPoE server.'
                            : 'Tick one, or both.'}
                    </span>
                    {/* Asked here only when it was not already typed before the script was made. */}
                    {ovpn.name ? (
                      <span style={{ fontSize: 13 }}>Router name <strong>{ovpn.name}</strong></span>
                    ) : (
                      <Field label="Router name">
                        <Input value={onboard.name} disabled={!!onboard.router} onChange={(e) => setOnboard((x) => ({ ...x, name: e.target.value }))} placeholder="Kimumu tower" />
                      </Field>
                    )}
                    {onboard.needLogin && !onboard.ports && (
                      <form
                        onSubmit={(e) => { e.preventDefault(); readPorts({ username: onboard.login.username.trim(), password: onboard.login.password }); }}
                        style={{ display: 'grid', gap: 8, gridTemplateColumns: '1fr 1fr auto', alignItems: 'end' }}
                      >
                        <Field label="Router admin username">
                          <Input autoComplete="off" value={onboard.login.username} onChange={(e) => setOnboard((x) => ({ ...x, login: { ...x.login, username: e.target.value } }))} />
                        </Field>
                        <Field label="Router admin password">
                          <Input type="password" autoComplete="new-password" value={onboard.login.password} onChange={(e) => setOnboard((x) => ({ ...x, login: { ...x.login, password: e.target.value } }))} />
                        </Field>
                        <Button type="submit" variant="primary" disabled={busy || !onboard.login.username.trim()}>{busy ? 'Checking…' : 'Continue'}</Button>
                        <span style={{ gridColumn: '1 / -1', fontSize: 12, color: color.muted }}>
                          Used once to create billing's own login on the router; it is not stored.
                        </span>
                      </form>
                    )}
                    {onboard.ports && (
                      <PortChoices
                        ports={onboard.ports}
                        selected={onboard.selected}
                        bridge={onboard.bridge}
                        intro={`${onboard.identity ? `${onboard.identity} · ` : ''}RouterOS ${onboard.version ?? '?'}. The ticked ports are bridged for customers, and ${
                          onboard.router?.role === 'hotspot' ? 'the hotspot is built on that bridge.'
                            : onboard.router?.role === 'both' ? 'the PPPoE server and then the hotspot are built on that bridge.'
                              : 'a PPPoE server is built on that bridge.'}`}
                        onSelect={(selected) => setOnboard((x) => ({ ...x, selected, countdown: 10 }))}
                        onBridge={(bridge) => setOnboard((x) => ({ ...x, bridge, countdown: 10 }))}
                      />
                    )}
                  </div>
                )}
                {!onboard.reachable && !ovpn.existingRouter && (
                  <button
                    type="button"
                    onClick={() => setForm({ ...blankRouter(), name: ovpn.name ?? '', host: ovpn.nasIp, apiPort: String(ovpn.defaultApiPort ?? 8728) })}
                    style={{ justifySelf: 'start', border: 0, background: 'none', padding: 0, color: color.muted, fontSize: 12, textDecoration: 'underline', cursor: 'pointer' }}
                  >
                    The tunnel is up but this never turns green? Add the router anyway
                  </button>
                )}
              </div>
            )}
            <div style={{ position: 'relative' }}>
              <Textarea
                readOnly
                value={ovpn.script}
                rows={7}
                style={{ fontFamily: font.mono, fontSize: 12, background: '#12211d', color: '#eaf3ef', borderColor: '#12211d', paddingRight: 84 }}
              />
              <button
                type="button"
                onClick={copyScript}
                style={{
                  position: 'absolute', top: 8, right: 22, padding: '4px 12px', fontSize: 12, fontWeight: 600, cursor: 'pointer',
                  borderRadius: radius.sm, border: '1px solid #3d5a51', background: onboard?.copied ? color.green : '#24423a', color: '#fff',
                }}
              >
                {onboard?.copied ? 'Copied ✓' : 'Copy'}
              </button>
            </div>
            <span style={{ fontSize: 12, color: color.muted }}>
              {ovpn.existingRouter ? (
                <>
                  Fresh keys for {ovpn.existingRouter.name}'s existing tunnel — its address stays the
                  same, so nothing else about it (RADIUS, CoA, its router row here) needs to change.
                  Its old keys stop working the moment this is pasted, so only run this if it actually
                  lost its config (a reset, most often) — not as a routine refresh.
                </>
              ) : ovpn.kind === 'wireguard' ? (
                <>
                  RouterOS 7 only. The private key in this script is shown once and is not
                  stored here — if you lose it, make a new peer rather than looking for it.
                  The router keeps a stable address in your tunnel range, so RADIUS CoA can
                  always reach it. Come back here once the handshake completes.
                </>
              ) : ovpn.kind === 'failover' ? (
                <>
                  RouterOS 7 only. WireGuard comes up as usual; OVPN is added disabled,
                  as a standby the router itself switches to if WireGuard's handshake ever
                  goes stale for more than 90 seconds, and switches back from once WireGuard
                  recovers — checked every 2 minutes by a scheduler this script also adds.
                  The private key and OVPN password are shown once and are not stored.
                  Come back here once the WireGuard handshake completes.
                </>
              ) : (
                <>
                  Paste this even if the router already has a tunnel — the first line removes the old one, so the router reconnects with this credential and this address. Revoking alone does not change anything on the router. The tunnel gives the router a stable address in your own {ovpn.subnet ?? 'tunnel'} range, so CoA
                  can always reach it. Come back here once it connects.
                </>
              )}
            </span>
          </div>
        )}
      </Modal>

      {/* Live traffic. Its own dialog rather than a column, because it polls and
          a table that repaints every five seconds is unreadable while scanning
          a list of routers. */}
      <Modal
        open={!!traffic}
        title={`Traffic on ${traffic?.router?.name ?? ''}`}
        onClose={() => setTraffic(null)}
        footer={<Button onClick={() => setTraffic(null)}>Close</Button>}
      >
        {traffic?.error && (
          <div style={{ fontSize: 13, color: color.rust, marginBottom: 10 }}>{traffic.error}</div>
        )}
        {!traffic?.ports && !traffic?.error && (
          <div style={{ fontSize: 13, color: color.muted }}>Reading the router…</div>
        )}
        {traffic?.ports && (
          <>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr>
                  <th style={th}>PORT</th>
                  <th style={th}>LIVE</th>
                  <th style={{ ...th, textAlign: 'right' }}>DOWN</th>
                  <th style={{ ...th, textAlign: 'right' }}>UP</th>
                </tr>
              </thead>
              <tbody>
                {traffic.ports.map((p) => {
                  const hist = trafficHistory[p.name] ?? [];
                  const rxSeries = hist.map((h) => h.rxBps);
                  const txSeries = hist.map((h) => h.txBps);
                  const peak = Math.max(1, ...rxSeries, ...txSeries);
                  return (
                    <tr key={p.name}>
                      <td style={{ ...td, fontFamily: font.mono, fontSize: 12.5 }}>
                        {p.name}
                        {!p.running && (
                          <span style={{ color: color.muted, fontFamily: 'inherit' }}> · no link</span>
                        )}
                      </td>
                      <td style={{ ...td, width: 90 }}>
                        <svg className="vl-graph" viewBox="0 0 90 28" preserveAspectRatio="none" style={{ width: 90, height: 28, display: 'block' }}>
                          <path d={areaPath(rxSeries, 90, 28, peak)} fill={color.rust} opacity={0.3} />
                          <path d={areaPath(rxSeries, 90, 28, peak)} fill="none" stroke={color.rust} strokeWidth={1} />
                          <path d={areaPath(txSeries, 90, 28, peak)} fill={color.mint} opacity={0.3} />
                          <path d={areaPath(txSeries, 90, 28, peak)} fill="none" stroke={color.mint} strokeWidth={1} />
                        </svg>
                      </td>
                      <td style={{ ...td, textAlign: 'right', fontFamily: font.mono }}>{bitrate(p.rxBps)}</td>
                      <td style={{ ...td, textAlign: 'right', fontFamily: font.mono }}>{bitrate(p.txBps)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div style={{ marginTop: 10, fontSize: 12, color: color.muted }}>
              Updating every 5 seconds. Down and up are from the router's point of
              view: down is what it received on that port.
            </div>
          </>
        )}
      </Modal>

      <Modal
        open={!!ping}
        title={`Ping — ${ping?.router?.name ?? ''}`}
        onClose={() => setPing(null)}
        footer={
          <>
            <Button onClick={() => runPing(ping.router)} disabled={!ping?.result && !ping?.error}>Ping again</Button>
            <Button variant="primary" onClick={() => setPing(null)}>Close</Button>
          </>
        }
      >
        {ping?.error && (
          <div style={{ fontSize: 13, color: color.rust, marginBottom: 10 }}>{ping.error}</div>
        )}
        {!ping?.result && !ping?.error && (
          <div style={{ fontSize: 13, color: color.muted }}>Connecting and pinging…</div>
        )}
        {ping?.result && (
          <div style={{ display: 'grid', gap: 14 }}>
            <div>
              <div style={{ fontSize: 12, color: color.muted, marginBottom: 4 }}>SERVER ↔ ROUTER</div>
              <div style={{ fontSize: 22, fontWeight: 700, fontFamily: font.mono }}>
                {ping.result.serverToRouterMs} ms
              </div>
              <div style={{ fontSize: 12, color: color.muted }}>How long it took us to connect over the tunnel</div>
            </div>
            <div>
              <div style={{ fontSize: 12, color: color.muted, marginBottom: 4 }}>ROUTER → INTERNET (8.8.8.8)</div>
              {ping.result.routerToInternet.avgMs == null ? (
                <div style={{ fontSize: 15, color: color.rust }}>
                  No replies — {ping.result.routerToInternet.lossPct}% loss. The router's own uplink may be down.
                </div>
              ) : (
                <>
                  <div style={{ fontSize: 22, fontWeight: 700, fontFamily: font.mono }}>
                    {ping.result.routerToInternet.avgMs} ms avg
                  </div>
                  <div style={{ fontSize: 12, color: color.muted }}>
                    min {ping.result.routerToInternet.minMs} · max {ping.result.routerToInternet.maxMs} · {ping.result.routerToInternet.lossPct}% loss
                    {' '}({ping.result.routerToInternet.received}/{ping.result.routerToInternet.sent} replies)
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </Modal>

      <Modal
        open={!!sysInfo}
        title={`System info — ${sysInfo?.router?.name ?? ''}`}
        onClose={() => setSysInfo(null)}
        footer={
          <>
            <Button onClick={() => runSystemInfo(sysInfo.router)} disabled={!sysInfo?.result && !sysInfo?.error}>Refresh</Button>
            <Button variant="primary" onClick={() => setSysInfo(null)}>Close</Button>
          </>
        }
      >
        {sysInfo?.error && (
          <div style={{ fontSize: 13, color: color.rust, marginBottom: 10 }}>{sysInfo.error}</div>
        )}
        {!sysInfo?.result && !sysInfo?.error && (
          <div style={{ fontSize: 13, color: color.muted }}>Connecting and reading…</div>
        )}
        {sysInfo?.result && (
          <div style={{ display: 'grid', gap: 14 }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
              <div>
                <div style={{ fontSize: 12, color: color.muted, marginBottom: 4 }}>CPU LOAD</div>
                <div style={{ fontSize: 22, fontWeight: 700, fontFamily: font.mono, color: Number(sysInfo.result.cpuLoadPct) >= 80 ? color.rust : color.ink }}>
                  {sysInfo.result.cpuLoadPct == null ? '—' : `${sysInfo.result.cpuLoadPct}%`}
                </div>
              </div>
              <div>
                <div style={{ fontSize: 12, color: color.muted, marginBottom: 4 }}>UPTIME</div>
                <div style={{ fontSize: 22, fontWeight: 700, fontFamily: font.mono }}>{sysInfo.result.uptime ?? '—'}</div>
              </div>
              <div style={{ gridColumn: '1 / -1' }}>
                <div style={{ fontSize: 12, color: color.muted, marginBottom: 4 }}>
                  DATA USED SINCE IT STARTED{sysInfo.result.uplink ? ` · UPLINK ${sysInfo.result.uplink.name}` : ''}
                </div>
                {sysInfo.result.uplink ? (
                  <div style={{ display: 'flex', gap: 22, flexWrap: 'wrap', fontFamily: font.mono }}>
                    <span style={{ fontSize: 17, fontWeight: 700, color: color.rust }}>↓ {formatBytes(sysInfo.result.uplink.rxBytes)}</span>
                    <span style={{ fontSize: 17, fontWeight: 700, color: color.mint }}>↑ {formatBytes(sysInfo.result.uplink.txBytes)}</span>
                    <span style={{ fontSize: 17, fontWeight: 700 }}>= {formatBytes((sysInfo.result.uplink.rxBytes || 0) + (sysInfo.result.uplink.txBytes || 0))}</span>
                  </div>
                ) : (
                  <div style={{ fontSize: 13, color: color.muted }}>The router did not say which port it uses to reach the internet.</div>
                )}
                {sysInfo.result.ports?.length > 0 && (
                  <div style={{ display: 'grid', gap: 3, marginTop: 8, fontSize: 12.5 }}>
                    {sysInfo.result.ports.map((p) => (
                      <div key={p.name} style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
                        <span style={{ color: p.running ? color.ink : color.muted }}>{p.name}{p.running ? '' : ' (down)'}</span>
                        <span style={{ fontFamily: font.mono, color: color.muted }}>↓ {formatBytes(p.rxBytes)} · ↑ {formatBytes(p.txBytes)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div>
                <div style={{ fontSize: 12, color: color.muted, marginBottom: 4 }}>MEMORY FREE</div>
                <div style={{ fontSize: 15, fontFamily: font.mono }}>
                  {sysInfo.result.freeMemoryBytes == null ? '—' : formatBytes(sysInfo.result.freeMemoryBytes)}
                  {sysInfo.result.totalMemoryBytes != null && (
                    <span style={{ color: color.muted }}> / {formatBytes(sysInfo.result.totalMemoryBytes)}</span>
                  )}
                </div>
              </div>
              <div>
                <div style={{ fontSize: 12, color: color.muted, marginBottom: 4 }}>STORAGE FREE</div>
                <div style={{ fontSize: 15, fontFamily: font.mono }}>
                  {sysInfo.result.freeHddBytes == null ? '—' : formatBytes(sysInfo.result.freeHddBytes)}
                  {sysInfo.result.totalHddBytes != null && (
                    <span style={{ color: color.muted }}> / {formatBytes(sysInfo.result.totalHddBytes)}</span>
                  )}
                </div>
              </div>
            </div>
            <div style={{ borderTop: `1px solid ${color.line}`, paddingTop: 12, display: 'grid', gap: 6, fontSize: 13 }}>
              <div><span style={{ color: color.muted }}>Identity</span> — {sysInfo.result.identity ?? '—'}</div>
              <div><span style={{ color: color.muted }}>RouterOS</span> — {sysInfo.result.version ?? '—'}</div>
              <div><span style={{ color: color.muted }}>Board</span> — {sysInfo.result.board ?? '—'}{sysInfo.result.architecture ? ` (${sysInfo.result.architecture})` : ''}</div>
            </div>
          </div>
        )}
      </Modal>

      {/* Lock a device (TV, printer, anything with no browser) to a fixed IP
          by MAC — the admin-facing door onto bindDeviceByMac/
          unbindDeviceByMac, which until now only the public hotspot voucher
          flow could reach. */}
      <Modal
        open={!!devices}
        title={`Devices on ${devices?.router?.name ?? ''}`}
        onClose={() => setDevices(null)}
        footer={<Button onClick={() => setDevices(null)}>Close</Button>}
        width={620}
      >
        {devices?.error && (
          <div style={{ fontSize: 13, color: color.rust, marginBottom: 10 }}>{devices.error}</div>
        )}
        {!devices?.nearby && !devices?.locked && !devices?.error && (
          <div style={{ fontSize: 13, color: color.muted }}>Reading the router…</div>
        )}
        {devices?.form ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontSize: 13, color: color.muted }}>
              Locking <span style={{ fontFamily: font.mono, color: color.ink }}>{devices.form.mac}</span> to a fixed IP —
              it will get online with no login page at all from now on.
            </div>
            <Field label="Label" hint={'What to call it — "TV, living room"'}>
              <Input
                value={devices.form.label}
                onChange={(e) => setDevices((d) => ({ ...d, form: { ...d.form, label: e.target.value } }))}
                autoFocus
              />
            </Field>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <Field label="Download limit (Kbps)">
                <Input
                  type="number" min="0"
                  value={devices.form.downKbps}
                  onChange={(e) => setDevices((d) => ({ ...d, form: { ...d.form, downKbps: e.target.value } }))}
                />
              </Field>
              <Field label="Upload limit (Kbps)">
                <Input
                  type="number" min="0"
                  value={devices.form.upKbps}
                  onChange={(e) => setDevices((d) => ({ ...d, form: { ...d.form, upKbps: e.target.value } }))}
                />
              </Field>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <Button onClick={() => setDevices((d) => ({ ...d, form: null }))}>Cancel</Button>
              <Button variant="primary" onClick={submitLock} disabled={devices.busyMac === devices.form.mac}>
                {devices.busyMac === devices.form.mac ? 'Locking…' : 'Lock this device'}
              </Button>
            </div>
          </div>
        ) : (
          <>
            {devices?.locked && (
              <div style={{ marginBottom: devices?.nearby?.length ? 18 : 0 }}>
                <div style={{ fontSize: 12.5, fontWeight: 600, color: color.muted, marginBottom: 8 }}>
                  Locked to a fixed IP ({devices.locked.length})
                </div>
                {devices.locked.length === 0 ? (
                  <div style={{ fontSize: 13, color: color.muted }}>Nothing locked yet.</div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {devices.locked.map((dv) => (
                      <div
                        key={dv.mac}
                        style={{
                          display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10,
                          padding: '9px 11px', border: `1px solid ${color.line}`, borderRadius: radius.md, fontSize: 13,
                        }}
                      >
                        <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                          <span style={{ fontWeight: 600 }}>{dv.comment || dv.hostname || dv.vendor || 'Unnamed device'}</span>
                          <span style={{ fontSize: 11.5, color: color.muted, fontFamily: font.mono }}>
                            {dv.mac} · {dv.ip ?? 'no IP yet'}
                            {dv.downKbps ? ` · ${dv.downKbps}/${dv.upKbps} Kbps` : ''}
                          </span>
                        </span>
                        <Button size="sm" onClick={() => unlockDevice(dv.mac, dv.comment)} disabled={devices.busyMac === dv.mac}>
                          {devices.busyMac === dv.mac ? 'Working…' : 'Unlock'}
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
            {devices?.nearby && (
              <div>
                <div style={{ fontSize: 12.5, fontWeight: 600, color: color.muted, marginBottom: 8 }}>
                  On the network, not locked ({devices.nearby.length})
                </div>
                {devices.nearby.length === 0 ? (
                  <div style={{ fontSize: 13, color: color.muted }}>
                    Nothing here — connect the device to this hotspot's WiFi first, then reopen this.
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {devices.nearby.map((dv) => (
                      <div
                        key={dv.mac}
                        style={{
                          display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10,
                          padding: '9px 11px', border: `1px solid ${color.line}`, borderRadius: radius.md, fontSize: 13,
                        }}
                      >
                        <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                          <span style={{ fontWeight: 600 }}>{dv.hostname || dv.vendor || 'Unknown device'}</span>
                          <span style={{ fontSize: 11.5, color: color.muted, fontFamily: font.mono }}>
                            {dv.mac} · {dv.address ?? 'no IP yet'}
                          </span>
                        </span>
                        <Button
                          size="sm" variant="primary"
                          onClick={() => setDevices((d) => ({
                            ...d, form: { mac: dv.mac, label: dv.hostname ?? '', downKbps: '2000', upKbps: '1000' },
                          }))}
                        >
                          Lock to fixed IP
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </Modal>

      {/* Old local copies: preview, then remove. */}
      <Modal
        open={!!cleaning}
        title={`Old local copies on ${cleaning?.router?.name ?? ''}`}
        onClose={() => !cleaning?.busy && setCleaning(null)}
        footer={
          <>
            <Button onClick={() => setCleaning(null)} disabled={cleaning?.busy}>Close</Button>
            {cleaning?.preview && !cleaning?.result && (
              <Button
                variant="primary"
                disabled={cleaning.busy || !(cleaning.preview.hotspot.toRemove + cleaning.preview.ppp.toRemove)}
                onClick={applyClean}
              >
                {cleaning.busy ? 'Removing…' : `Remove ${cleaning.preview.hotspot.toRemove + cleaning.preview.ppp.toRemove}`}
              </Button>
            )}
          </>
        }
      >
        {cleaning?.error && <div style={{ fontSize: 13, color: color.rust }}>{cleaning.error}</div>}
        {cleaning?.busy && !cleaning?.preview && <div style={{ fontSize: 13, color: color.muted }}>Reading the router's own hotspot users and PPP logins…</div>}
        {(cleaning?.result ?? cleaning?.preview) && (() => {
          const d = cleaning.result ?? cleaning.preview;
          const done = !!cleaning.result;
          const block = (title, p, noun) => (
            <div style={{ border: `1px solid ${color.line}`, borderRadius: 8, padding: 10, display: 'grid', gap: 4 }}>
              <strong>{title}</strong>
              {p.error ? <span style={{ color: color.rust }}>Could not read this part: {p.error}</span>
                : p.skipped ? <span style={{ color: color.muted }}>{p.skipped}</span>
                : (
                  <>
                    <span>{p.local} on the router · billing holds {p.held} of them under the same name</span>
                    <span>
                      {done ? <><strong>{p.removed}</strong> removed</> : <><strong>{p.toRemove}</strong> can be removed now</>}
                      {p.online.length ? <> · <strong>{p.online.length}</strong> online right now, left alone</> : null}
                    </span>
                    {p.online.length > 0 && <span style={{ color: color.muted, fontSize: 12 }}>Left alone for now: {p.online.slice(0, 12).join(', ')}{p.online.length > 12 ? '…' : ''}. Run this again later to remove them.</span>}
                    {p.local - p.held > 0 && <span style={{ color: color.muted, fontSize: 12 }}>{p.local - p.held} {noun} on the router that billing does not hold are not touched.</span>}
                  </>
                )}
            </div>
          );
          return (
            <div style={{ display: 'grid', gap: 10, fontSize: 13 }}>
              {!done && <span>These are logins the router still keeps itself. The router answers from them first, so billing's password, speed, device limit and on/off switch do not apply to them. Only ones billing holds under exactly the same name are removed; anyone online is skipped.</span>}
              {block('Hotspot users', d.hotspot, 'hotspot users')}
              {block('PPP logins', d.ppp, 'PPP logins')}
              {done && <span style={{ color: color.green }}>Done. Those logins now go through billing.</span>}
            </div>
          );
        })()}
      </Modal>

      {/* Import: preview, then confirm. */}
      <Modal
        open={!!importing}
        title={`Import from ${importing?.router?.name ?? ''}`}
        onClose={() => !importing?.busy && setImporting(null)}
        footer={
          <>
            <Button onClick={() => setImporting(null)} disabled={importing?.busy}>Close</Button>
            {importing?.result && (
              <Button onClick={() => { const r = importing.router; setImporting(null); openClean(r); }}>
                Remove the router's old copies…
              </Button>
            )}
            {importing?.preview && !importing?.result && (
              <Button
                variant="primary"
                onClick={applyImport}
                disabled={
                  importing.busy ||
                  !importCount(importing)
                }
              >
                {importing.busy
                  ? 'Importing…'
                  : `Import ${importCount(importing)}`}
              </Button>
            )}
          </>
        }
      >
        {importing?.error && (
          <div style={{ fontSize: 13, color: color.rust }}>{importing.error}</div>
        )}
        {importing?.busy && !importing?.preview && (
          <div style={{ fontSize: 13, color: color.muted }}>Reading PPPoE accounts, hotspot users and active sessions…</div>
        )}

        {importing?.preview && !importing?.result && (
          <div style={{ display: 'grid', gap: 10, fontSize: 13 }}>
            <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'center' }}>
              <strong>Import:</strong>
              {[['pppoe', 'PPPoE only'], ['hotspot', 'Hotspot only'], ['both', 'Both']].map(([v, t]) => (
                <label key={v} style={{ cursor: 'pointer' }}>
                  <input type="radio" name="import-what" checked={(importing.what ?? 'both') === v} onChange={() => setImporting((i) => ({ ...i, what: v }))} />{' '}{t}
                </label>
              ))}
            </div>
            {wantPpp(importing) && (
            <span>
              <strong>{importing.preview.importable.length}</strong> new of{' '}
              {importing.preview.total} PPPoE account(s) on the router.
            </span>
            )}
            {wantPpp(importing) && !!(importing.preview.importable.length + importing.preview.importableActive.length) && (
              <div style={{ border: `1px solid ${color.line}`, borderRadius: 8, padding: 10, display: 'grid', gap: 6 }}>
                <span><strong>For the PPPoE clients being brought in:</strong></span>
                <label style={{ cursor: 'pointer' }}>
                  <input type="checkbox" checked={!importing.keepIp} onChange={(e) => setImporting((i) => ({ ...i, keepIp: !e.target.checked }))} />{' '}
                  Give each a new address from the billing pool (online ones are dropped so they reconnect on it)
                </label>
                <label style={{ cursor: 'pointer' }}>
                  <input type="checkbox" checked={!importing.noLock} onChange={(e) => setImporting((i) => ({ ...i, noLock: !e.target.checked }))} />{' '}
                  Lock each to the device (MAC) it is connecting from
                </label>
                <label style={{ cursor: 'pointer' }}>
                  <input type="checkbox" checked={!importing.noAutoPlan} onChange={(e) => setImporting((i) => ({ ...i, noAutoPlan: !e.target.checked }))} />{' '}
                  Assign each its package from its profile
                  {importing.preview.importable.length > 0 && !importing.noAutoPlan && (
                    <span style={{ color: color.muted }}>
                      {' '}— {importing.preview.importable.filter((x) => x.plan).length} of {importing.preview.importable.length} match a package
                    </span>
                  )}
                </label>
              </div>
            )}
            {wantPpp(importing) && !!importing.preview.already.length && (
              <span style={{ color: color.muted }}>
                {importing.preview.already.length} already exist here and are left alone — the
                system is authoritative once a customer is billed from it.
              </span>
            )}
            {wantPpp(importing) && !!importing.preview.importableActive.length && (
              <span style={{ color: color.green }}>
                <strong>{importing.preview.importableActive.length}</strong> more are connected to
                the router right now with no usable password on file (either an empty secret, or no
                secret at all — just RADIUS) — a fresh password is generated for each on import:{' '}
                {importing.preview.importableActive.slice(0, 5).map((x) => x.name).join(', ')}
                {importing.preview.importableActive.length > 5 ? '…' : ''}
              </span>
            )}
            {wantPpp(importing) && !!importing.preview.noPassword.length && (
              <span style={{ color: color.amberInk }}>
                {importing.preview.noPassword.length} have no password and are not currently
                connected, so there is nothing to confirm they are still real customers —
                skipped: {importing.preview.noPassword.slice(0, 5).join(', ')}
                {importing.preview.noPassword.length > 5 ? '…' : ''}
              </span>
            )}
            {wantHs(importing) && !!importing.preview.hotspotShort && (
              <span style={{ color: color.muted }}>
                {importing.preview.hotspotShort} active hotspot device(s) have under 20 minutes left and are left out.
                Everyone else is given whole hours: 20-79 minutes left gives 1 hour, 80-139 gives 2, and so on.
              </span>
            )}
            {wantHs(importing) && !!importing.preview.hotspotImportable.length && (
              <>
                <span style={{ color: color.green }}>
                  <strong>{importing.preview.hotspotImportable.length}</strong> active hotspot
                  device(s), matched by MAC, will be issued a voucher on Hotspot → Vouchers —
                  not added here as clients — carrying over whatever session time each one
                  has left, rounded up to the closest plan that covers it.
                </span>
                <div style={{ maxHeight: 160, overflow: 'auto', fontFamily: font.mono, fontSize: 12.5 }}>
                  {importing.preview.hotspotImportable.slice(0, 100).map((h) => (
                    <div key={h.mac}>
                      {h.username || h.mac}{h.mac && h.username ? ` (${h.mac})` : ''}
                      {' — '}
                      {h.remainingMinutes == null
                        ? 'remaining time unknown'
                        : h.suggestedPlan
                          ? `${h.remainingMinutes}m left, given ${fmtGrant(h.grantMinutes)} → ${h.suggestedPlan.title}`
                          : `${h.remainingMinutes}m left — no plan long enough, will be skipped`}
                    </div>
                  ))}
                </div>
              </>
            )}
            {wantHs(importing) && importing.hotspotAs !== 'access' && !!importing.preview.hotspotUsers?.importable.length && (
              <>
                <span style={{ color: color.green }}>
                  <strong>{importing.preview.hotspotUsers.importable.length}</strong> hotspot user(s) from the router's
                  user list will come across as vouchers on Hotspot → Vouchers, with the same name and password and the
                  time each has left, on the closest plan that covers it.
                </span>
                <div style={{ maxHeight: 160, overflow: 'auto', fontFamily: font.mono, fontSize: 12.5 }}>
                  {importing.preview.hotspotUsers.importable.slice(0, 100).map((h) => (
                    <div key={h.name}>
                      {h.name}{' — '}
                      {h.suggestedPlan
                        ? `${h.fresh ? 'unused' : 'in use'}, ${h.leftMinutes ?? h.remainingMinutes}m ${h.fresh ? 'allowed' : 'left'}, given ${fmtGrant(h.remainingMinutes)} → ${h.suggestedPlan.title}`
                        : `${h.remainingMinutes}m left — no plan long enough, will be skipped`}
                    </div>
                  ))}
                </div>
              </>
            )}
            {wantHs(importing) && !!importing.preview.hotspotUsers?.access.length && (
              <div style={{ border: `1px solid ${color.line}`, borderRadius: 8, padding: 10, display: 'grid', gap: 8 }}>
                <span>
                  <strong>{importing.preview.hotspotUsers.access.length}</strong> hotspot user(s) are saved on the router. Bring them in as:
                </span>
                <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
                  <label style={{ cursor: 'pointer' }}>
                    <input type="radio" checked={importing.hotspotAs === 'access'} onChange={() => setImporting((i) => ({ ...i, hotspotAs: 'access' }))} />{' '}
                    Access codes — permanent, no time limit
                  </label>
                  <label style={{ cursor: 'pointer' }}>
                    <input type="radio" checked={importing.hotspotAs !== 'access'} onChange={() => setImporting((i) => ({ ...i, hotspotAs: 'voucher' }))} />{' '}
                    Vouchers — the time of each one's profile, less what it has used
                  </label>
                </div>
                {importing.hotspotAs === 'access' && (
                  <>
                    <span style={{ color: color.amberInk }}>
                      Each takes its speed and device limit from its own profile (the Profile column on the router). An access
                      code works every time it is used and never runs out, so a user that was only meant to last a couple of
                      hours would keep working. Untick any you do not want.
                    </span>
                    <div style={{ display: 'flex', gap: 10 }}>
                      <span onClick={() => setImporting((i) => ({ ...i, unticked: [] }))} style={{ cursor: 'pointer', color: color.green, fontWeight: 600 }}>Select all</span>
                      <span onClick={() => setImporting((i) => ({ ...i, unticked: importing.preview.hotspotUsers.access.map((u) => u.name) }))} style={{ cursor: 'pointer', color: color.green, fontWeight: 600 }}>Select none</span>
                      <span style={{ color: color.muted }}>{accessPicked(importing).length} selected</span>
                    </div>
                    <div style={{ maxHeight: 220, overflow: 'auto', fontFamily: font.mono, fontSize: 12.5 }}>
                      {importing.preview.hotspotUsers.access.map((u) => (
                        <label key={u.name} style={{ display: 'block', cursor: u.problem ? 'default' : 'pointer', color: u.problem ? color.muted : undefined }}>
                          <input
                            type="checkbox"
                            disabled={!!u.problem}
                            checked={!u.problem && !(importing.unticked ?? []).includes(u.name)}
                            onChange={(e) => setImporting((i) => ({
                              ...i,
                              unticked: e.target.checked ? (i.unticked ?? []).filter((n) => n !== u.name) : [...(i.unticked ?? []), u.name],
                            }))}
                          />{' '}
                          {u.name}{u.profile ? ` · ${u.profile}` : ''}{u.speed ? ` · ${u.speed}` : ''}{u.devices > 1 ? ` · ${u.devices} devices` : ''}{u.label !== u.name && u.label !== u.profile ? ` · ${u.label}` : ''}{u.problem ? ` — can't be imported: ${u.problem}` : ''}
                        </label>
                      ))}
                    </div>
                  </>
                )}
              </div>
            )}
            {wantHs(importing) && !!importing.preview.hotspotUsers?.error && (
              <span style={{ color: color.rust }}>
                The router would not list its hotspot users: {importing.preview.hotspotUsers.error}
              </span>
            )}
            {wantHs(importing) && !!importing.preview.hotspotUsers && !importing.preview.hotspotUsers.error && importing.preview.hotspotUsers.total === 0 && (
              <span style={{ color: color.muted }}>The router has no hotspot users in its list (IP → Hotspot → Users).</span>
            )}
            {wantHs(importing) && importing.hotspotAs !== 'access' && !!importing.preview.hotspotUsers?.noLimit.length && (
              <div style={{ border: `1px solid ${color.line}`, borderRadius: 8, padding: 10, display: 'grid', gap: 8 }}>
                <span>
                  <strong>{importing.preview.hotspotUsers.noLimit.length}</strong> hotspot user(s) have no time limit of
                  their own (common for users added by hand):{' '}
                  {importing.preview.hotspotUsers.noLimit.slice(0, 6).join(', ')}
                  {importing.preview.hotspotUsers.noLimit.length > 6 ? '…' : ''}. Put them on a plan to bring them across
                  with their own name and password; the plan's time starts when each one first logs in.
                </span>
                <select
                  value={importing.noLimitPlanId ?? ''}
                  onChange={(e) => setImporting((i) => ({ ...i, noLimitPlanId: e.target.value }))}
                  style={{ padding: 8, borderRadius: 8, border: `1px solid ${color.line}`, fontSize: 13 }}
                >
                  <option value="">Leave them out</option>
                  {importing.preview.hotspotUsers.plans.map((p) => (
                    <option key={p.id} value={p.id}>{p.title} ({p.durationMin} min)</option>
                  ))}
                </select>
              </div>
            )}
            {wantHs(importing) && !!importing.preview.hotspotUsers && (importing.preview.hotspotUsers.already > 0 || importing.preview.hotspotUsers.usedUp > 0 || importing.preview.hotspotUsers.disabled > 0) && (
              <span style={{ color: color.muted }}>
                Hotspot users left alone:{' '}
                {[
                  importing.preview.hotspotUsers.already ? `${importing.preview.hotspotUsers.already} already here` : null,
                  importing.preview.hotspotUsers.usedUp ? `${importing.preview.hotspotUsers.usedUp} with under 20 minutes left` : null,
                  importing.preview.hotspotUsers.disabled ? `${importing.preview.hotspotUsers.disabled} switched off` : null,
                ].filter(Boolean).join(' · ')}
              </span>
            )}
            {wantPpp(importing) && !!importing.preview.importable.length && (
              <div style={{ maxHeight: 180, overflow: 'auto', fontFamily: font.mono, fontSize: 12.5 }}>
                {importing.preview.importable.slice(0, 100).map((x) => (
                  <div key={x.name}>
                    {x.name}{x.profile ? ` · ${x.profile}` : ''}{!importing.noAutoPlan ? (x.plan ? ` → ${x.plan}` : ' → no matching package') : ''}
                    {x.remoteAddress ? ` · ${x.remoteAddress}` : ''}{x.online ? ' · online' : ''}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {importing?.result && (
          <div style={{ display: 'grid', gap: 10, fontSize: 13 }}>
            <span><strong>{importing.result.imported}</strong> imported.</span>
            {!!importing.result.needPhone && (
              <span style={{ color: color.amberInk }}>
                {importing.result.needPhone} PPPoE client(s) have no phone number — the router
                does not store one. Payments are matched on the phone number, so add them before
                these customers pay.
              </span>
            )}
            {!!importing.result.hotspotCreated?.length && (
              <span style={{ color: color.green }}>
                {importing.result.hotspotCreated.length} hotspot guest(s) issued a voucher with
                their remaining time carried over — see Hotspot → Vouchers.
              </span>
            )}
            {!!importing.result.pppReconnected && (
              <span style={{ color: color.green }}>
                {importing.result.pppReconnected} online client(s) were dropped so they reconnect on their new address.
              </span>
            )}
            {!!importing.result.accessCodesCreated?.length && (
              <span style={{ color: color.green }}>
                {importing.result.accessCodesCreated.length} hotspot user(s) came across as permanent access codes with their own
                name and password — see Hotspot → Access codes.
              </span>
            )}
            {!!importing.result.hotspotUsersCreated?.length && (
              <span style={{ color: color.green }}>
                {importing.result.hotspotUsersCreated.length} hotspot user(s) came across as vouchers with their own name and
                password — see Hotspot → Vouchers.
              </span>
            )}
            {!!importing.result.failed?.length && (
              <span style={{ color: color.rust }}>
                {importing.result.failed.length} could not be created:{' '}
                {importing.result.failed.slice(0, 3).map((f) => `${f.name} (${f.error})`).join('; ')}
              </span>
            )}
          </div>
        )}
      </Modal>

      {/* First push only: the admin login used to mint our own account */}
      <Modal
        open={!!adminPrompt}
        title={`${adminPrompt?.hotspot ? 'Hotspot' : 'Configure'} ${adminPrompt?.router?.name ?? 'router'}`}
        onClose={() => setAdminPrompt(null)}
        footer={
          <>
            <Button onClick={() => setAdminPrompt(null)}>Cancel</Button>
            <Button
              variant="primary"
              disabled={configuring === adminPrompt?.router?.id}
              onClick={() => {
                const creds = { username: adminPrompt.username, password: adminPrompt.password };
                // Go back to whichever push asked for the password, not always
                // Configure — a hotspot push that stopped for credentials must
                // resume as a hotspot push.
                return adminPrompt.hotspot
                  ? runHotspot(adminPrompt.router, creds)
                  : openConfigure(adminPrompt.router, creds);
              }}
            >
              {configuring === adminPrompt?.router?.id ? 'Connecting…' : 'Continue'}
            </Button>
          </>
        }
      >
        {adminPrompt && (
          <div style={{ display: 'grid', gap: 12 }}>
            <span style={{ fontSize: 13, color: color.muted }}>
              Your router login is needed once. It is used to create a dedicated{' '}
              <strong style={{ fontFamily: font.mono }}>vibelink-svc</strong> account and is not
              stored — every push after this uses that account, so changing your own password later
              will not break anything.
            </span>
            <Field label="Router admin username">
              <Input
                value={adminPrompt.username}
                autoComplete="off"
                onChange={(e) => setAdminPrompt((s) => ({ ...s, username: e.target.value }))}
              />
            </Field>
            <Field label="Router admin password">
              <Input
                type="password"
                value={adminPrompt.password}
                autoComplete="off"
                onChange={(e) => setAdminPrompt((s) => ({ ...s, password: e.target.value }))}
              />
            </Field>
            <span style={{ fontSize: 12, color: color.muted }}>
              This will point RADIUS at the server, switch CoA on, and enable accounting for PPPoE
              and hotspot. Re-running it later is safe — it updates rather than duplicates. The
              account it creates is commented “do not delete”; removing it on the router just means
              entering these details again.
            </span>
          </div>
        )}
      </Modal>

      {/* What the push actually did. Stays until dismissed — a dialog that just
          closed left no way to tell success from nothing happening. */}
      <Modal
        open={!!result}
        title={
          result?.state === 'running' ? `Configuring ${result?.router?.name ?? ''}…`
            : result?.state === 'ok' ? `${result?.router?.name} configured`
            : `${result?.router?.name} — configuration failed`
        }
        width={540}
        onClose={() => setResult(null)}
        footer={
          result?.state === 'running' ? (
            <Button onClick={() => setResult(null)} title="The push carries on at the server; this dialog comes back with the result when it ends.">Hide (keeps running)</Button>
          ) : (
            <>
              <Button onClick={() => setResult(null)}>
                {result?.state === 'ok' ? 'Close now' : 'Close'}
              </Button>
              <Button
                variant="primary"
                disabled={configuring === result?.router?.id}
                onClick={() => rerun(result.router)}
              >
                {configuring === result?.router?.id ? 'Sending…' : 'Send again'}
              </Button>
            </>
          )
        }
      >
        {result && (
          <div style={{ display: 'grid', gap: 12 }}>
            {result.state === 'running' && (
              <span style={{ fontSize: 13 }}>
                Talking to the router over the tunnel. This takes a few seconds:{' '}
                {result.hotspot
                  ? 'the bridge, the hotspot, its login page and walled garden.'
                  : result.router?.role === 'hotspot'
                    ? `RADIUS, CoA and accounting${chain?.routerId === result.router?.id ? ', then the hotspot' : ''}.`
                    : `RADIUS, CoA, accounting, and the bridge and PPPoE server if you chose ports${chain?.routerId === result.router?.id ? ', then the hotspot' : ''}.`}
                <PushProgress startedAt={result.startedAt} step={result.step} stepSec={result.stepSec} />
              </span>
            )}

            {result.state === 'ok' && (
              <>
                <span style={{ fontSize: 13, color: color.green, fontWeight: 600 }}>
                  Success{result.version ? ` · RouterOS ${result.version}` : ''}
                </span>
                <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, display: 'grid', gap: 4 }}>
                  {result.applied.map((line) => <li key={line}>{line}</li>)}
                </ul>
                <span style={{ fontSize: 12, color: color.muted }}>
                  Closing on its own in a moment.
                </span>
              </>
            )}

            {result.state === 'failed' && (
              <>
                <span style={{ fontSize: 13, color: color.rust }}>{result.error}</span>
                {result.applied.length > 0 && (
                  <>
                    <span style={{ fontSize: 12.5, color: color.muted }}>Completed before it stopped:</span>
                    <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, display: 'grid', gap: 4 }}>
                      {result.applied.map((line) => <li key={line}>{line}</li>)}
                    </ul>
                  </>
                )}
                <span style={{ fontSize: 12, color: color.muted }}>
                  Sending again is safe — every step updates what is there rather than adding a
                  second copy.
                </span>
              </>
            )}
          </div>
        )}
      </Modal>

      {/* Both sides of the RADIUS setup, side by side. */}
      <Modal
        open={!!radiusReport}
        title={`${radiusReport?.kind ?? 'RADIUS'} · ${radiusReport?.router?.name ?? ''}`}
        width={560}
        onClose={() => setRadiusReport(null)}
        footer={<Button onClick={() => setRadiusReport(null)}>Close</Button>}
      >
        {radiusReport && (
          <div style={{ display: 'grid', gap: 14 }}>
            {radiusReport.state === 'running' && <span style={{ fontSize: 13 }}>Reading the router…</span>}

            {radiusReport.expected && (
              <div style={{ display: 'grid', gap: 4, fontSize: 12.5 }}>
                <span style={{ fontWeight: 600 }}>What the router should point at</span>
                <span>RADIUS server <strong style={{ fontFamily: font.mono }}>{radiusReport.expected.radiusServer}</strong>{' '}
                  · auth {radiusReport.expected.authPort} · accounting {radiusReport.expected.acctPort}</span>
                <span>CoA back to this router on port <strong style={{ fontFamily: font.mono }}>{radiusReport.expected.coaPort}</strong></span>
                <span>Its NAS address here is <strong style={{ fontFamily: font.mono }}>{radiusReport.expected.nasAddress}</strong></span>
                <span style={{ color: radiusReport.knownToRadius ? color.neutralInk : color.rust }}>
                  {radiusReport.knownToRadius
                    ? 'RADIUS accepts requests from that address only. A router sending from any other — its LAN address rather than its tunnel address — is dropped without a reply.'
                    : 'RADIUS has no record of that address, so every request from it is dropped without a reply.'}
                </span>
              </div>
            )}

            {radiusReport.error && (
              <span style={{ fontSize: 12.5, color: color.rust }}>{radiusReport.error}</span>
            )}

            {radiusReport.pageUrl && (
              <span style={{ fontSize: 12.5, color: color.muted }}>
                Guests should be served{' '}
                <strong style={{ fontFamily: font.mono }}>{radiusReport.pageUrl}</strong>
                {radiusReport.interface ? <> on <strong style={{ fontFamily: font.mono }}>{radiusReport.interface}</strong></> : null}
              </span>
            )}

            {radiusReport.checks && (
              <div style={{ display: 'grid', gap: 6 }}>
                <span style={{ fontSize: 12.5, fontWeight: 600 }}>What the router actually says</span>
                {radiusReport.checks.map((c) => (
                  <div key={c.name} style={{ display: 'flex', gap: 8, fontSize: 12.5, alignItems: 'baseline' }}>
                    <span style={{ color: c.ok ? color.green : color.rust, fontWeight: 700 }}>{c.ok ? '✓' : '✕'}</span>
                    <span style={{ flex: 1 }}>{c.name}</span>
                    {!c.ok && <span style={{ color: color.muted }}>{c.detail}</span>}
                  </div>
                ))}
                {!radiusReport.ok && (
                  <span style={{ fontSize: 12, color: color.muted, marginTop: 4 }}>
                    {radiusReport.kind === 'Hotspot'
                      ? 'Press Hotspot and choose the LAN ports to build what is missing.'
                      : 'Press Configure to push the correct values, or Refresh to re-send them.'}
                  </span>
                )}
              </div>
            )}
          </div>
        )}
      </Modal>

      {/* Step two of Configure: which ports are LAN. Nothing has been written yet. */}
      <Modal
        open={!!plan}
        title={`Configure ${plan?.router?.name ?? 'router'}`}
        width={560}
        onClose={() => setPlan(null)}
        footer={
          <>
            <Button onClick={() => setPlan(null)}>Cancel</Button>
            <Button
              variant="primary"
              disabled={configuring === plan?.router?.id}
              onClick={() =>
                runAutoconfig(plan.router, {
                  ...plan.creds,
                  bridge: plan.bridge,
                  lanPorts: plan.selected,
                })
              }
            >
              {configuring === plan?.router?.id ? 'Applying…' : 'Apply to router'}
            </Button>
          </>
        }
      >
        {plan && (
          <div style={{ display: 'grid', gap: 14 }}>
            <span style={{ fontSize: 12.5, color: color.muted }}>
              {plan.identity ? `${plan.identity} · ` : ''}RouterOS {plan.version ?? '?'} · RADIUS,
              accounting and CoA will be set regardless. Pick the ports customers plug into: they are bridged, and
              {plan.router?.role === 'hotspot' ? ' the hotspot is built on that bridge.'
                : plan.router?.role === 'both' ? ' the PPPoE server and then the hotspot are built on that bridge.'
                  : ' a PPPoE server is built on that bridge.'}
            </span>

            <Field label="LAN ports for subscribers">
              <div style={{ display: 'grid', gap: 6, maxHeight: 200, overflowY: 'auto' }}>
                {plan.lan.length === 0 && (
                  <span style={{ fontSize: 12.5, color: color.muted }}>
                    No free ports — every interface is already in a bridge or in use.
                  </span>
                )}
                {plan.lan.map((i) => (
                  <label
                    key={i.name}
                    title={i.uplink ? `Cannot be bridged: ${i.uplink}` : undefined}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 8, fontSize: 13,
                      // The uplink is not a choice to be made carefully, it is a
                      // choice that must not be available. The router told us
                      // which port it is; the server refuses it too.
                      opacity: i.uplink ? 0.55 : 1,
                      cursor: i.uplink ? 'not-allowed' : 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      disabled={!!i.uplink}
                      checked={plan.selected.includes(i.name)}
                      onChange={(e) =>
                        setPlan((s) => ({
                          ...s,
                          selected: e.target.checked
                            ? [...s.selected, i.name]
                            : s.selected.filter((n) => n !== i.name),
                        }))
                      }
                    />
                    <span style={{ fontFamily: font.mono }}>{i.name}</span>
                    <span style={{ color: color.muted, fontSize: 12 }}>
                      {i.type}{i.running ? ' · link up' : ' · no link'}
                      {/* Which bridge it is already in. Ticking a port that is
                          already bridged is a no-op, and not showing that led to
                          a hotspot being built on a bridge believed to be empty. */}
                      {i.bridge ? ` · in ${i.bridge}` : ''}
                    </span>
                    {i.uplink && (
                      <span style={{ color: color.rust, fontSize: 12, fontWeight: 600 }}>
                        · your internet — cannot be bridged
                      </span>
                    )}
                  </label>
                ))}
              </div>
            </Field>

            {plan.selected.length > 0 && (
              <Field label="Bridge name">
                <Input
                  value={plan.bridge}
                  onChange={(e) => setPlan((s) => ({ ...s, bridge: e.target.value }))}
                />
              </Field>
            )}

            <span style={{ fontSize: 12, color: color.rust }}>
              Do not tick the port your internet comes in on. Bridging the uplink into the LAN
              takes the site offline. Ports already in another bridge are skipped rather than moved.
            </span>
          </div>
        )}
      </Modal>

      {/* Edit an existing router */}
      <Modal
        open={!!edit}
        title={`Edit ${edit?.name ?? 'router'}`}
        onClose={() => setEdit(null)}
        footer={
          <>
            <Button onClick={() => setEdit(null)}>Cancel</Button>
            <Button variant="primary" onClick={saveEdit} disabled={busy}>
              {busy ? 'Saving…' : 'Save changes'}
            </Button>
          </>
        }
      >
        {edit && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <Field label="Nickname" span={2}>
              <Input value={edit.name} onChange={(e) => setEdit((s) => ({ ...s, name: e.target.value }))} />
            </Field>
            <Field label="NAS address">
              <Input value={edit.host} onChange={(e) => setEdit((s) => ({ ...s, host: e.target.value }))} />
            </Field>
            <Field label="API port">
              <Input
                type="number"
                value={edit.apiPort}
                onChange={(e) => setEdit((s) => ({ ...s, apiPort: e.target.value }))}
              />
            </Field>
            <Field
              label="Upstream provider"
              span={2}
              hint={
                edit.upstreamSource === 'manual'
                  ? 'Manually set — clear this field to let auto-detection take it over again.'
                  : "Auto-detected from this router's own public IP. Type a name here only to override it."
              }
            >
              <div style={{ display: 'flex', gap: 8 }}>
                <Input
                  list="upstream-providers"
                  value={edit.upstreamProvider ?? ''}
                  placeholder="Auto-detected — Safaricom, Airtel, Starlink…"
                  onChange={(e) => setEdit((s) => ({ ...s, upstreamProvider: e.target.value }))}
                />
                <Button onClick={() => detectUpstream(edit.id)} disabled={detecting === edit.id}>
                  {detecting === edit.id ? 'Detecting…' : 'Detect now'}
                </Button>
              </div>
            </Field>
            <Field
              label="Where customers at this site pay"
              span={2}
              hint="For a tenant that has platform collection on and also their own gateway: pick per site. 'Platform' customers pay the platform paybill and you are settled to your payout details; 'Own' customers pay your own paybill and the platform never touches the money."
            >
              <Select
                value={edit.collectionMode ?? 'default'}
                onChange={(e) => setEdit((s) => ({ ...s, collectionMode: e.target.value }))}
                options={[
                  { value: 'default', label: 'Follow the account (own gateway if I have one, else the platform)' },
                  { value: 'platform', label: 'Through the platform — settled to me' },
                  { value: 'own', label: 'My own gateway' },
                ]}
              />
            </Field>
            <Field label="RADIUS shared secret" span={2}>
              <div style={{ display: 'flex', gap: 8 }}>
                <Input
                  value={edit.secret}
                  autoComplete="off"
                  // Masked by default: this screen gets opened in front of other
                  // people, and the secret is only ever needed for manual setup.
                  type="password"
                  style={{ fontFamily: font.mono, fontSize: 12 }}
                  onChange={(e) => setEdit((s) => ({ ...s, secret: e.target.value }))}
                />
              </div>
            </Field>
            <span style={{ gridColumn: '1 / -1', fontSize: 12, color: color.muted }}>
              The NAS address is how RADIUS recognises this router and where CoA is sent — it must
              stay the router’s tunnel address. Configure pushes this secret for you; copy it only
              if you are setting the MikroTik up by hand, and if you change it here, change it there
              too or authentication stops.
            </span>
          </div>
        )}
      </Modal>

      {/* Step 2 — confirm the NAS details */}
      <Modal
        open={!!form}
        title="Confirm router"
        onClose={() => setForm(null)}
        footer={
          <>
            <Button onClick={() => setForm(null)}>Cancel</Button>
            <Button variant="primary" onClick={confirmRouter} disabled={busy}>
              {busy ? 'Adding…' : 'Add router'}
            </Button>
          </>
        }
      >
        {form && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <Field label="Nickname" span={2}>
              <Input value={form.name} onChange={set('name')} placeholder="Kimumu tower" />
            </Field>
            <Field label="NAS address">
              <Input value={form.host} onChange={set('host')} placeholder="10.50.0.1" />
            </Field>
            <Field label="API port">
              <Input value={form.apiPort} onChange={set('apiPort')} type="number" />
            </Field>
            {/* No upstream-provider field here — it's auto-detected once this
                router is configured and reachable, not something to guess at
                onboarding time. See Edit for the manual override. */}
            {/* No secret field. It is generated on the server and pushed to the
                router by Configure, so showing it here only invited someone to
                replace a random value with a memorable one. It remains readable
                under Edit for anyone configuring a MikroTik by hand. */}
            <Field label="Role" span={2}>
              <select
                value={form.role}
                onChange={set('role')}
                style={{
                  padding: '7px 10px',
                  border: `1px solid ${color.line}`,
                  borderRadius: radius.md,
                  background: color.subtleBg,
                  fontSize: 13,
                  width: '100%',
                }}
              >
                <option value="both">PPPoE and hotspot</option>
                <option value="pppoe">PPPoE only</option>
                <option value="hotspot">Hotspot only</option>
              </select>
            </Field>
          </div>
        )}
      </Modal>

      <datalist id="upstream-providers">
        {UPSTREAM_PROVIDERS.map((p) => <option key={p} value={p} />)}
      </datalist>
    </Screen>
  );
}
