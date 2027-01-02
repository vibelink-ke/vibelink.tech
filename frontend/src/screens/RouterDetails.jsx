import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { color, font } from '../theme/tokens';
import { api } from '../api/client';
import { Button, Screen } from '../ui/primitives';
import { useStore } from '../state/store';

/** CPU and memory over time, as two lines on one 0–100% chart, with the alert limits dashed. Plain SVG. */
function HealthChart({ samples, limits }) {
  const W = 720, H = 180, P = 28;
  if (!samples?.length) return <div style={{ color: color.muted, fontSize: 13, padding: '10px 0' }}>No readings yet. The first one is taken within five minutes of the router being online.</div>;
  const t0 = new Date(samples[0].at).getTime();
  const t1 = Math.max(t0 + 60000, new Date(samples[samples.length - 1].at).getTime());
  const x = (at) => P + ((new Date(at).getTime() - t0) / (t1 - t0)) * (W - P * 2);
  const y = (v) => H - P - (Math.max(0, Math.min(100, Number(v))) / 100) * (H - P * 2);
  const line = (k) => samples.filter((s) => s[k] != null).map((s, n) => `${n ? 'L' : 'M'}${x(s.at).toFixed(1)},${y(s[k]).toFixed(1)}`).join(' ');
  const hhmm = (ms) => new Date(ms).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', height: 'auto' }} role="img" aria-label="CPU and memory over time">
      {[0, 50, 100].map((v) => (
        <g key={v}>
          <line x1={P} x2={W - P} y1={y(v)} y2={y(v)} stroke={color.line} />
          <text x={P - 6} y={y(v) + 4} fontSize="10" textAnchor="end" fill={color.muted}>{v}%</text>
        </g>
      ))}
      {limits && <line x1={P} x2={W - P} y1={y(limits.cpuPct)} y2={y(limits.cpuPct)} stroke={color.rust} strokeDasharray="4 4" opacity=".6" />}
      <path d={line('mem_used_pct')} fill="none" stroke="#0ea5b7" strokeWidth="2" />
      <path d={line('cpu_load')} fill="none" stroke="#3b82f6" strokeWidth="2" />
      <text x={P} y={H - 8} fontSize="10" fill={color.muted}>{hhmm(t0)}</text>
      <text x={W - P} y={H - 8} fontSize="10" textAnchor="end" fill={color.muted}>{hhmm(t1)}</text>
    </svg>
  );
}

/**
 * Router details: one router on one page, read live off it. Load, uptime, memory, storage, users online, RouterOS, CPU cores and board on top;
 * hardware and network tables; memory and storage in detail; recent alerts (offline, internet links, chained devices); its IP addresses on the
 * second tab; and the raw rows the router returned, for whoever needs the exact figures.
 */
const MB = (b) => (b == null ? '—' : `${(Number(b) / 1048576).toLocaleString('en-KE', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} MB`);
const pct = (used, total) => (total ? (used / total) * 100 : null);
const when = (d) => (d ? new Date(d).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');

function Tile({ label, value, hint, accent, bar }) {
  return (
    <div style={{ background: color.cardBg ?? '#fff', borderRadius: 12, borderLeft: `4px solid ${accent}`, boxShadow: '0 1px 6px rgba(0,0,0,.07)', padding: '16px 18px', display: 'grid', gap: 6, minHeight: 120 }}>
      <span style={{ fontSize: 12, fontWeight: 700, letterSpacing: '.04em', color: color.inkSoft, textTransform: 'uppercase' }}>{label}</span>
      <span style={{ fontSize: 22, fontWeight: 700, color: accent }}>{value}</span>
      {bar != null && (
        <div style={{ height: 6, borderRadius: 3, background: color.tileBg ?? '#eee', overflow: 'hidden' }}>
          <div style={{ width: `${Math.max(0, Math.min(100, bar))}%`, height: '100%', background: accent }} />
        </div>
      )}
      {hint && <span style={{ fontSize: 12.5, color: color.muted }}>{hint}</span>}
    </div>
  );
}

function Panel({ title, accent, children, right }) {
  return (
    <div style={{ background: color.cardBg ?? '#fff', borderRadius: 12, borderLeft: `4px solid ${accent}`, boxShadow: '0 1px 6px rgba(0,0,0,.07)', overflow: 'hidden' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '14px 18px', borderBottom: `1px solid ${color.line}` }}>
        <b style={{ fontSize: 15 }}>{title}</b>{right}
      </div>
      <div style={{ padding: '6px 18px 14px' }}>{children}</div>
    </div>
  );
}

const Row = ({ k, v }) => (
  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '9px 0', borderBottom: `1px solid ${color.line}`, fontSize: 13.5 }}>
    <span style={{ color: color.inkSoft }}>{k}</span><span style={{ textAlign: 'right', fontWeight: 600 }}>{v ?? '—'}</span>
  </div>
);
const Pill = ({ children, tone = color.green }) => (
  <span style={{ background: tone, color: '#fff', borderRadius: 5, padding: '2px 7px', fontSize: 12, fontWeight: 600 }}>{children}</span>
);

export default function RouterDetails() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState('info');
  const [raw, setRaw] = useState(false);
  const [failed, setFailed] = useState(null);
  const store = useStore();
  const [health, setHealth] = useState(null);
  const [hours, setHours] = useState(24);
  const [lim, setLim] = useState(null);   // the limits being edited
  useEffect(() => { api.routerHealth(id, hours).then(setHealth).catch(() => setHealth(null)); }, [id, hours]);
  const saveLimits = async () => {
    try {
      const limits = await api.setRouterHealthLimits(lim);
      setHealth((h) => (h ? { ...h, limits } : h));
      setLim(null);
      store.toast('Alert limits saved');
    } catch (e) { store.toast(`Could not save: ${e.message}`); }
  };

  const load = useCallback(async () => {
    setBusy(true);
    try { setData(await api.routerDetails(id)); setFailed(null); } catch (e) { setFailed(e.message); } finally { setBusy(false); }
  }, [id]);
  useEffect(() => { load(); }, [load]);

  const r = data?.router;
  const i = data?.info;
  const memUsed = i?.totalMemoryBytes != null && i?.freeMemoryBytes != null ? i.totalMemoryBytes - i.freeMemoryBytes : null;
  const hddUsed = i?.totalHddBytes != null && i?.freeHddBytes != null ? i.totalHddBytes - i.freeHddBytes : null;
  const memPct = pct(memUsed, i?.totalMemoryBytes);
  const hddPct = pct(hddUsed, i?.totalHddBytes);
  const users = i ? (i.activePppoe ?? 0) + (i.activeHotspot ?? 0) : null;
  const cpu = i?.cpuLoadPct;
  const online = r?.status === 'up' && !!i;
  const fmtPct = (n) => (n == null ? '—' : `${n.toFixed(1)}%`);

  return (
    <Screen
      title={`Router details: ${r?.name ?? '…'}`}
      actions={(
        <>
          <Button onClick={load} disabled={busy}>{busy ? 'Reading…' : 'Refresh'}</Button>
          <Button onClick={() => navigate('/routers')}>← Back to routers</Button>
        </>
      )}
    >
      {failed && <div style={{ color: color.rust, marginBottom: 12 }}>{failed}</div>}
      {!data && !failed && <div style={{ color: color.muted }}>Reading the router…</div>}
      {data && (
        <div style={{ display: 'grid', gap: 18 }}>
          <div style={{ display: 'flex', gap: 8 }}>
            {[['info', 'System info'], ['ips', 'IP addresses']].map(([k, l]) => (
              <Button key={k} size="sm" variant={tab === k ? 'primary' : 'default'} onClick={() => setTab(k)}>{l}</Button>
            ))}
          </div>

          <div style={{ background: online ? '#e2f5ec' : '#fbe9e7', color: online ? '#0f7a5f' : color.rust, borderRadius: 10, padding: '12px 16px', fontSize: 14 }}>
            {online
              ? <><b>Router online</b> · read just now{i.uptime ? ` · up for ${i.uptime}` : ''}</>
              : <><b>{r.status === 'up' ? 'Could not read the router' : 'Router offline'}</b>{r.offlineSince ? ` since ${when(r.offlineSince)}` : ''}{data.error ? ` · ${data.error}` : ''}</>}
          </div>

          {tab === 'info' && i && (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(200px, 100%), 1fr))', gap: 16 }}>
                <Tile label="CPU load" value={cpu == null ? '—' : `${cpu}%`} accent={cpu >= 80 ? color.rust : cpu >= 60 ? color.amberInk : '#3b82f6'} bar={cpu} hint={cpu == null ? null : cpu >= 80 ? 'Busy' : 'Normal operation'} />
                <Tile label="Uptime" value={i.uptime ?? '—'} accent={color.green} hint="Since the last restart" />
                <Tile label="Memory used" value={fmtPct(memPct)} accent="#0ea5b7" bar={memPct} hint={i.totalMemoryBytes ? `${MB(i.freeMemoryBytes)} free of ${MB(i.totalMemoryBytes)}` : null} />
                <Tile label="Storage used" value={fmtPct(hddPct)} accent="#e8a50c" bar={hddPct} hint={i.totalHddBytes ? `${MB(i.freeHddBytes)} free of ${MB(i.totalHddBytes)}` : null} />
                <Tile label="Active users" value={users ?? '—'} accent={color.green} hint={`${i.activePppoe ?? 0} PPPoE · ${i.activeHotspot ?? 0} hotspot`} />
                <Tile label="RouterOS" value={i.version ?? '—'} accent="#0ea5b7" hint="MikroTik" />
                <Tile label="CPU cores" value={i.cpuCount ?? '—'} accent="#6366f1" hint={i.cpuFrequencyMhz ? `${i.cpuFrequencyMhz} MHz` : null} />
                <Tile label="Board" value={i.board ?? '—'} accent="#e8a50c" hint={i.architecture} />
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(340px, 100%), 1fr))', gap: 16 }}>
                <Panel title="Hardware" accent="#6366f1">
                  <Row k="Platform" v={<Pill tone="#8b5cf6">{i.platform ?? 'MikroTik'}</Pill>} />
                  <Row k="Board name" v={i.board} />
                  <Row k="Model" v={i.model} />
                  <Row k="Serial number" v={i.serial && <span style={{ fontFamily: font.mono }}>{i.serial}</span>} />
                  <Row k="Firmware" v={i.firmware} />
                  <Row k="Architecture" v={i.architecture} />
                  <Row k="CPU" v={i.cpu} />
                  <Row k="CPU cores" v={i.cpuCount != null && <Pill tone="#0ea5b7">{i.cpuCount} core{i.cpuCount === 1 ? '' : 's'}</Pill>} />
                  <Row k="CPU frequency" v={i.cpuFrequencyMhz ? `${i.cpuFrequencyMhz} MHz` : null} />
                  <Row k="CPU load" v={cpu != null && <Pill tone={cpu >= 80 ? color.rust : color.green}>{cpu}%</Pill>} />
                </Panel>
                <Panel title="Network & system" accent={color.green}>
                  <Row k="Router name" v={i.identity ?? r.name} />
                  <Row k="Address billing reaches it on" v={<span style={{ fontFamily: font.mono, color: '#c2185b' }}>{r.host}</span>} />
                  <Row k="API port" v={r.apiPort} />
                  <Row k="Billing's login" v={r.serviceUser} />
                  <Row k="Role" v={r.role} />
                  <Row k="RouterOS version" v={i.version && <Pill>{i.version}</Pill>} />
                  <Row k="Internet link" v={i.uplink?.name} />
                  <Row k="Connection" v={<Pill tone={online ? color.green : color.rust}>{online ? '✓ Online' : 'Offline'}</Pill>} />
                  <Row k="Uptime" v={<span style={{ color: color.green }}>{i.uptime}</span>} />
                </Panel>
                <Panel title="Memory" accent="#0ea5b7">
                  <Row k="Total memory" v={MB(i.totalMemoryBytes)} />
                  <Row k="Used memory" v={<span style={{ color: '#0ea5b7' }}>{MB(memUsed)}</span>} />
                  <Row k="Free memory" v={<span style={{ color: color.green }}>{MB(i.freeMemoryBytes)}</span>} />
                  <Row k="Used" v={memPct == null ? '—' : `${memPct.toFixed(2)}%`} />
                </Panel>
                <Panel title="Storage" accent="#e8a50c">
                  <Row k="Total storage" v={MB(i.totalHddBytes)} />
                  <Row k="Used storage" v={<span style={{ color: '#e8a50c' }}>{MB(hddUsed)}</span>} />
                  <Row k="Free storage" v={<span style={{ color: color.green }}>{MB(i.freeHddBytes)}</span>} />
                  <Row k="Used" v={hddPct == null ? '—' : `${hddPct.toFixed(2)}%`} />
                </Panel>
              </div>
            </>
          )}

          {tab === 'ips' && (
            <Panel title="IP addresses" accent="#3b82f6">
              {!i && <div style={{ color: color.muted, padding: '8px 0' }}>The router could not be read, so its addresses are not known.</div>}
              {i && !i.addresses?.length && <div style={{ color: color.muted, padding: '8px 0' }}>The router lists no IP addresses.</div>}
              {i?.addresses?.map((a, n) => (
                <Row key={n} k={<span><span style={{ fontFamily: font.mono }}>{a.address}</span>{a.comment ? <span style={{ color: color.muted }}> · {a.comment}</span> : null}</span>}
                  v={<span>{a.interface}{a.dynamic ? <span style={{ color: color.muted, fontWeight: 400 }}> · dynamic</span> : null}{a.disabled ? <span style={{ color: color.rust, fontWeight: 400 }}> · disabled</span> : null}{a.invalid ? <span style={{ color: color.rust, fontWeight: 400 }}> · invalid</span> : null}</span>} />
              ))}
            </Panel>
          )}

          <Panel
            title="CPU and memory"
            accent="#3b82f6"
            right={(
              <span style={{ display: 'flex', gap: 6 }}>
                {[[24, '24 h'], [168, '7 days'], [336, '14 days']].map(([h, l]) => (
                  <Button key={h} size="sm" variant={hours === h ? 'primary' : 'default'} onClick={() => setHours(h)}>{l}</Button>
                ))}
              </span>
            )}
          >
            <div style={{ display: 'flex', gap: 14, fontSize: 12.5, padding: '6px 0' }}>
              <span><span style={{ color: '#3b82f6' }}>●</span> CPU</span>
              <span><span style={{ color: '#0ea5b7' }}>●</span> Memory used</span>
              {health?.limits && <span style={{ color: color.muted }}>Alert when CPU is at {health.limits.cpuPct}% or memory at {health.limits.memPct}% for 15 minutes</span>}
            </div>
            <HealthChart samples={health?.samples} limits={health?.limits} />
            {store.session?.perms?.['routers.edit'] && (lim ? (
              <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', paddingTop: 8, fontSize: 13 }}>
                <label>CPU limit <input type="number" min={50} max={100} value={lim.cpuPct} onChange={(e) => setLim((l) => ({ ...l, cpuPct: e.target.value }))} style={{ width: 60 }} />%</label>
                <label>Memory limit <input type="number" min={50} max={100} value={lim.memPct} onChange={(e) => setLim((l) => ({ ...l, memPct: e.target.value }))} style={{ width: 60 }} />%</label>
                <Button size="sm" variant="primary" onClick={saveLimits}>Save</Button>
                <Button size="sm" onClick={() => setLim(null)}>Cancel</Button>
                <span style={{ color: color.muted, fontSize: 12 }}>Applies to all your routers.</span>
              </div>
            ) : (
              <Button size="sm" style={{ marginTop: 8 }} onClick={() => setLim({ cpuPct: health?.limits?.cpuPct ?? 90, memPct: health?.limits?.memPct ?? 90 })}>Change alert limits</Button>
            ))}
          </Panel>

          <Panel title="Recent alerts" accent={color.rust}>
            {!data.alerts?.length && <div style={{ textAlign: 'center', color: color.muted, padding: '18px 0' }}>✓ No recent alerts for this router</div>}
            {data.alerts?.map((a, n) => (
              <div key={n} style={{ display: 'flex', gap: 10, padding: '8px 0', borderBottom: `1px solid ${color.line}`, fontSize: 13.5 }}>
                <span style={{ color: a.level === 'down' ? color.rust : a.level === 'ok' ? color.green : color.amberInk }}>●</span>
                <span style={{ flex: 1 }}>{a.text}</span>
                <span style={{ color: color.muted, whiteSpace: 'nowrap' }}>{when(a.at)}</span>
              </div>
            ))}
          </Panel>

          {i && (
            <Panel title="Raw data" accent={color.line} right={<Button size="sm" onClick={() => setRaw((x) => !x)}>{raw ? 'Hide' : 'Show'}</Button>}>
              {raw
                ? <pre style={{ fontFamily: font.mono, fontSize: 12, whiteSpace: 'pre-wrap', margin: 0 }}>{JSON.stringify(i.raw, null, 2)}</pre>
                : <div style={{ color: color.muted, fontSize: 13 }}>What the router returned, exactly as it sent it.</div>}
            </Panel>
          )}
        </div>
      )}
    </Screen>
  );
}
