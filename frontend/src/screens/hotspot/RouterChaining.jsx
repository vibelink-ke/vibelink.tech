import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { color, font } from '../../theme/tokens';
import { useStore } from '../../state/store';
import { api } from '../../api/client';
import { Badge, Button, Card, Field, Grid, Input, Modal, Select, Stat, Table } from '../../ui/primitives';

/**
 * Router chaining: a bridge device monitor. Routers, extenders and fibre units plugged into a hotspot router's cable ports are brought in with
 * Scan & Import (every device on those ports that is not an ordinary guest) or added by MAC, then watched every couple of minutes:
 *   Bridge mode  seen on the bridge, with no address of its own from the router (an access point passing guests straight through)
 *   Router mode  it holds an address from the router or the hotspot translates it (a router with its own LAN behind it)
 *   Offline      missing from the bridge twice in a row; the owner gets one message however many went down together
 * Each row can be linked to a customer, given a name and location, its history read, and its port restarted.
 */
const ago = (d) => {
  if (!d) return '—';
  const m = Math.round((Date.now() - new Date(d).getTime()) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};
const when = (d) => (d ? new Date(d).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');

/** The state shown for a row: Ignored, Offline, Router mode, Bridge mode or Not checked yet. */
function stateOf(c) {
  if (c.ignored) return { key: 'ignored', label: 'Ignored', tone: 'default' };
  if (c.status === 'down') return { key: 'offline', label: 'Offline', tone: 'down' };
  if (c.status === 'up') return c.mode === 'router' ? { key: 'router', label: 'Router mode', tone: 'pending' } : { key: 'bridge', label: 'Bridge mode', tone: 'active' };
  return { key: 'unknown', label: 'Not checked yet', tone: 'default' };
}

export default function RouterChaining() {
  const store = useStore();
  const can = !!store.session?.perms?.['chaining.manage'];
  const canRestart = !!store.session?.perms?.['chaining.restart_port'];
  const [on, setOn] = useState(null);   // whether this business has router chaining switched on (null while loading)
  const [switching, setSwitching] = useState(false);
  const [notify, setNotify] = useState(true);   // whether offline / back-online messages are sent
  useEffect(() => { api.chainingEnabled().then((r) => { setOn(!!r.enabled); setNotify(r.notify !== false); }).catch(() => setOn(false)); }, []);
  const flipNotify = async () => {
    const next = !notify;
    setSwitching(true);
    try {
      await api.setChainingNotify(next);
      setNotify(next);
      store.toast(next ? 'You will be told when a chained device goes offline or comes back.' : 'Offline messages are off. Devices are still watched and shown here.');
    } catch (e) { store.toast(e.message); } finally { setSwitching(false); }
  };
  const flip = async (next) => {
    setSwitching(true);
    try { await api.setChainingEnabled(next); setOn(next); store.toast(next ? 'Router chaining is on. Use Scan & Import to bring in the devices on your routers.' : 'Router chaining is off.'); }
    catch (e) { store.toast(e.message); }
    finally { setSwitching(false); }
  };

  const [rows, setRows] = useState(null);
  const [scans, setScans] = useState([]);
  const [importing, setImporting] = useState(null);   // { routerId, allPorts, busy }
  const [adding, setAdding] = useState(null);
  const [editing, setEditing] = useState(null);       // a copy of the row being edited
  const [history, setHistory] = useState(null);       // { device, rows, error }
  const [restarting, setRestarting] = useState(null); // the row whose port is being restarted
  const [howTo, setHowTo] = useState(false);
  const [picked, setPicked] = useState(() => new Set());   // ids ticked for bulk delete
  const [filter, setFilter] = useState({ router: '', state: '', q: '' });
  const [clients, setClients] = useState(store.clients ?? null);
  const routers = (store.routers ?? []).filter((r) => r.role === 'hotspot' || r.role === 'both' || !r.role);
  const allRouters = store.routers ?? [];

  const load = useCallback(() => Promise.all([api.chainedRouters().then(setRows), api.chainingScans().then(setScans).catch(() => {})]).catch((e) => store.toast(`Could not load: ${e.message}`)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []);
  // every minute, and every 3 seconds while a scan is running so its progress shows
  const anyRunning = scans.some((x) => x.running);
  useEffect(() => { if (on) { load(); const t = setInterval(load, anyRunning ? 3000 : 60000); return () => clearInterval(t); } return undefined; }, [load, anyRunning, on]);

  const all = rows ?? [];
  const watched = all.filter((c) => !c.ignored);
  const online = watched.filter((c) => c.status === 'up');
  const shown = useMemo(() => {
    const q = filter.q.trim().toLowerCase();
    return all.filter((c) => {
      if (filter.router && c.router_id !== filter.router) return false;
      const st = stateOf(c).key;
      if (filter.state ? st !== filter.state : st === 'ignored') return false;
      if (q && ![c.mac, c.name, c.hostname, c.customer_name, c.customer_account, c.vendor, c.location, c.port, c.ip].some((v) => String(v ?? '').toLowerCase().includes(q))) return false;
      return true;
    });
  }, [all, filter]);

  const startImport = async () => {
    setImporting((x) => ({ ...x, busy: true }));
    try {
      const r = await api.scanChaining({ routerId: importing.routerId, allPorts: !!importing.allPorts, importAll: true });
      store.toast(r.started ? 'Scan & Import is running in the background. New devices appear in the list as it finishes; its progress shows under Routers below.' : 'That router is already being scanned. Try again when it finishes.');
      setImporting(null);
    } catch (e) { store.toast(`Could not scan: ${e.message}`); setImporting((x) => ({ ...x, busy: false })); }
    finally { await load(); }
  };
  const addManual = async () => {
    try { await api.addChainedRouter({ routerId: adding.routerId, mac: adding.mac, name: adding.name, kind: adding.kind }); setAdding(null); await load(); store.toast('Added. It is checked on the next pass.'); }
    catch (e) { store.toast(`Could not add: ${e.message}`); }
  };
  const openEdit = async (c) => {
    setEditing({ ...c, subscriberId: c.subscriber_id ?? '', customerQ: '' });
    if (!clients) { try { setClients(await api.subscribers()); } catch { setClients([]); } }
  };
  const saveEdit = async () => {
    try {
      await api.updateChainedRouter(editing.id, { name: editing.name ?? '', location: editing.location ?? '', subscriberId: editing.subscriberId || null, ignored: !!editing.ignored });
      setEditing(null); await load(); store.toast('Saved');
    } catch (e) { store.toast(`Could not save: ${e.message}`); }
  };
  const openHistory = async (c) => {
    setHistory({ device: c, rows: null });
    try { setHistory({ device: c, rows: await api.chainedHistory(c.id) }); } catch (e) { setHistory({ device: c, rows: [], error: e.message }); }
  };
  const remove = async (c) => {
    if (!window.confirm(`Delete ${c.name || c.mac} from the list? It is no longer watched. Scan & Import brings it back if it is still plugged in.`)) return;
    try { await api.deleteChainedRouter(c.id); await load(); } catch (e) { store.toast(`Could not delete: ${e.message}`); }
  };
  const removePicked = async () => {
    const ids = [...picked];
    if (!ids.length) return;
    if (!window.confirm(`Delete ${ids.length} device${ids.length === 1 ? '' : 's'} from the list? They are no longer watched and their history goes with them. Scan & Import brings back any that are real routers still plugged in.`)) return;
    try {
      const out = await api.deleteChainedRouters(ids);
      store.toast(`Deleted ${out.deleted} device${out.deleted === 1 ? '' : 's'}.`);
      setPicked(new Set());
      await load();
    } catch (e) { store.toast(`Could not delete: ${e.message}`); }
  };
  const doRestart = async () => {
    const c = restarting;
    setRestarting({ ...c, busy: true });
    try {
      const r = await api.restartChainedPort(c.id);
      store.toast(`${r.port} on ${r.router} was restarted. Devices on it reconnect within a minute.`);
      setRestarting(null); await load();
    } catch (e) { setRestarting({ ...c, busy: false, error: e.message }); }
  };
  const samePort = (c) => all.filter((x) => x.router_id === c.router_id && x.port === c.port && x.id !== c.id);

  if (on === null) return <Card title="Router chaining"><div style={{ color: color.muted }}>Loading…</div></Card>;
  if (!on) {
    return (
      <Card title="Router chaining" subtitle="Off. Turn it on if routers, extenders or fibre units are plugged into your hotspot routers' ports and you want them watched.">
        <div style={{ display: 'grid', gap: 10, maxWidth: 620, fontSize: 13.5, lineHeight: 1.5 }}>
          <div>When it is on, Scan & Import brings in the devices plugged into a router's cable ports, and billing checks them every couple of minutes and messages you once if they go offline. Nothing is read from your routers while it is off.</div>
          {can ? <div><Button variant="primary" onClick={() => flip(true)} disabled={switching}>{switching ? 'Turning on…' : 'Turn on router chaining'}</Button></div>
            : <div style={{ color: color.muted }}>Ask the owner or an admin to turn it on.</div>}
        </div>
      </Card>
    );
  }

  const iconBtn = (bg, title, onClick, glyph, disabled) => (
    <button type="button" title={title} onClick={onClick} disabled={disabled}
      style={{ background: bg, color: '#fff', border: 'none', borderRadius: 6, width: 30, height: 30, cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.45 : 1, fontSize: 14, lineHeight: '30px' }}>
      {glyph}
    </button>
  );

  return (
    <div style={{ display: 'grid', gap: 14 }}>
      <Card
        title="Bridge device monitor"
        subtitle="Routers, extenders and fibre units plugged into your routers' cable ports, checked every couple of minutes."
        actions={(
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            {can && <Button size="sm" onClick={() => setAdding({ routerId: routers[0]?.id ?? allRouters[0]?.id ?? '', mac: '', name: '', kind: 'router' })}>+ Add device</Button>}
            {can && <Button size="sm" variant="primary" onClick={() => setImporting({ routerId: routers[0]?.id ?? allRouters[0]?.id ?? '', allPorts: false })}>Scan & Import</Button>}
            <Button size="sm" onClick={() => setHowTo(true)}>How it works</Button>
            {can && (
              <Button size="sm" onClick={flipNotify} disabled={switching}
                title={notify ? 'Stop the messages when a chained device goes offline or comes back. Devices are still watched.' : 'Send a message when a chained device goes offline or comes back'}>
                {notify ? '🔔 Offline alerts: on' : '🔕 Offline alerts: off'}
              </Button>
            )}
            {!can && !notify && <Badge tone="neutral">Offline alerts off</Badge>}
            {can && <Button size="sm" onClick={() => { if (window.confirm('Turn router chaining off? Nothing is read from your routers and no offline messages are sent. The list is kept.')) flip(false); }} disabled={switching}>Turn off</Button>}
          </div>
        )}
      >
        <Grid min={170} gap={14}>
          <Stat label="Monitored" value={rows ? watched.length : '…'} />
          <Stat label="Online" value={online.length} tone={color.green} />
          <Stat label="Router mode" value={online.filter((c) => c.mode === 'router').length} tone={color.amberInk} />
          <Stat label="Offline" value={watched.filter((c) => c.status === 'down').length} tone={watched.some((c) => c.status === 'down') ? color.rust : undefined} />
        </Grid>

        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end', margin: '16px 0 10px' }}>
          <Field label="Router">
            <Select style={{ width: 180 }} value={filter.router} onChange={(e) => setFilter((f) => ({ ...f, router: e.target.value }))}
              options={[{ value: '', label: 'All routers' }, ...allRouters.map((r) => ({ value: r.id, label: r.name }))]} />
          </Field>
          <Field label="State">
            <Select style={{ width: 170 }} value={filter.state} onChange={(e) => setFilter((f) => ({ ...f, state: e.target.value }))}
              options={[{ value: '', label: 'All states' }, { value: 'bridge', label: 'Bridge mode' }, { value: 'router', label: 'Router mode' }, { value: 'offline', label: 'Offline' }, { value: 'unknown', label: 'Not checked yet' }, { value: 'ignored', label: 'Ignored' }]} />
          </Field>
          {(filter.router || filter.state) && <Button size="sm" onClick={() => setFilter({ router: '', state: '', q: '' })}>Reset</Button>}
          {can && !!shown?.length && (
            <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              {picked.size > 0 && <span style={{ fontSize: 13, color: color.inkSoft }}>{picked.size} selected</span>}
              <Button size="sm" onClick={() => setPicked(new Set(shown.map((c) => c.id)))}>Select all {shown.length}{filter.router || filter.state ? ' shown' : ''}</Button>
              {picked.size > 0 && <Button size="sm" onClick={() => setPicked(new Set())}>Clear</Button>}
              {picked.size > 0 && <Button size="sm" variant="danger" onClick={removePicked}>Delete {picked.size}</Button>}
            </span>
          )}
        </div>

        <Table
          rowKey={(c) => c.id}
          select={can ? { id: (c) => c.id, selected: picked, setSelected: setPicked } : undefined}
          empty={rows ? (all.length ? 'Nothing matches the filter.' : 'No devices yet. Press Scan & Import to bring in the devices plugged into a router, or + Add device to add one by its MAC.') : 'Loading…'}
          rows={shown}
          columns={[
            { key: 'status', label: 'Status', render: (c) => { const s = stateOf(c); return <span title={c.note || ''}><Badge tone={s.tone}>{s.label}</Badge></span>; } },
            { key: 'customer', label: 'Customer', render: (c) => (
              <div>
                <div>{c.customer_name ? <b>{c.customer_name}</b> : (c.name || c.hostname || '—')}{c.customer_name && c.name ? <span style={{ color: color.muted }}> · {c.name}</span> : null}</div>
                <div style={{ fontFamily: font.mono, fontSize: 12, color: color.muted }}>{c.mac}</div>
              </div>
            ) },
            { key: 'router', label: 'Router', render: (c) => c.router_name },
            { key: 'bridge', label: 'Bridge', render: (c) => (
              <div>
                <div>{c.bridge || '—'}</div>
                {c.port && <div style={{ fontSize: 12, color: color.muted }}>port: {c.port}</div>}
              </div>
            ) },
            { key: 'brand', label: 'Brand', render: (c) => c.vendor || 'Unknown' },
            { key: 'location', label: 'Location', render: (c) => c.location || '—' },
            { key: 'ips', label: 'IPs', render: (c) => <span title={c.ip || ''}>{c.ip_count ?? 0}</span> },
            { key: 'seen', label: 'Last seen', render: (c) => <span title={ago(c.last_seen)}>{when(c.last_seen)}</span> },
            { key: 'act', label: 'Actions', align: 'right', render: (c) => (
              <span style={{ display: 'inline-flex', gap: 5 }}>
                {can && iconBtn('#8b5cf6', 'Edit: name, customer, location', () => openEdit(c), '✎')}
                {iconBtn('#0ea5b7', 'History', () => openHistory(c), '↺')}
                {canRestart && iconBtn('#e8a50c', c.port ? `Restart port ${c.port}` : 'Port not known yet', () => setRestarting(c), '⏻', !c.port)}
                {can && iconBtn(color.rust, 'Delete from the list', () => remove(c), '✕')}
              </span>
            ) },
          ]}
        />
      </Card>

      <Card title="Routers" subtitle="Every router is checked every couple of minutes. If one shows no devices, its line here says why.">
        <Table
          rowKey={(x) => x.id}
          empty="No routers."
          rows={scans}
          columns={[
            { key: 'name', label: 'Router', render: (x) => <span><b>{x.name}</b><span style={{ color: color.muted }}> · {x.role}</span></span> },
            { key: 'status', label: 'State', render: (x) => <Badge tone={x.status === 'up' ? 'active' : 'down'}>{x.status}</Badge> },
            { key: 'devices', label: 'Devices', render: (x) => x.devices },
            { key: 'last', label: 'Last scan', render: (x) => (x.running ? <Badge tone="pending">scanning…</Badge> : (x.at ? ago(x.at) : 'not yet')) },
            { key: 'note', label: 'What it did', render: (x) => <span style={{ fontSize: 12.5, color: x.ok === false ? color.rust : color.inkSoft }}>{x.note || (x.at ? '' : 'Waiting for the next pass.')}</span> },
            { key: 'act', label: '', align: 'right', render: (x) => can && (
              <Button size="sm" onClick={() => setImporting({ routerId: x.id, allPorts: false })} disabled={x.running}>{x.running ? 'Scanning…' : 'Scan & Import'}</Button>
            ) },
          ]}
        />
      </Card>

      <Modal
        open={!!importing}
        title="Scan & Import"
        onClose={() => !importing?.busy && setImporting(null)}
        footer={<><Button onClick={() => setImporting(null)} disabled={importing?.busy}>Cancel</Button><Button variant="primary" onClick={startImport} disabled={importing?.busy || !importing?.routerId}>{importing?.busy ? 'Starting…' : 'Scan & Import'}</Button></>}
      >
        {importing && (
          <div style={{ display: 'grid', gap: 12, fontSize: 13.5, lineHeight: 1.5 }}>
            <Field label="Router"><Select options={allRouters.map((r) => ({ value: r.id, label: r.name }))} value={importing.routerId} onChange={(e) => setImporting({ ...importing, routerId: e.target.value })} /></Field>
            <div>
              Reads the router's bridge and brings in every device on its cable ports that is not an ordinary guest: anything showing its own
              maker's MAC with no hotspot address (an extender or fibre unit in bridge mode), and anything that is a router itself (router mode).
              Phones, TVs, laptops and PPPoE customers' routers are left out (a private MAC, anything that names itself like a phone or TV, or dials in on PPPoE), and any of them already in the list are taken out; ones you added by hand stay. Devices already in the list are kept and updated. On a busy router this takes a few minutes.
            </div>
            <label style={{ cursor: 'pointer' }}>
              <input type="checkbox" checked={!!importing.allPorts} onChange={(e) => setImporting({ ...importing, allPorts: e.target.checked })} />{' '}
              Include every bridge port (the uplink, PPPoE and wireless ports too). Slower; only for a device the normal scan does not find.
            </label>
          </div>
        )}
      </Modal>

      <Modal
        open={!!adding}
        title="Add a device by MAC"
        onClose={() => setAdding(null)}
        footer={<><Button onClick={() => setAdding(null)}>Cancel</Button><Button variant="primary" onClick={addManual} disabled={!adding?.mac?.trim()}>Add</Button></>}
      >
        {adding && (
          <div style={{ display: 'grid', gap: 12 }}>
            <Field label="Plugged into router"><Select options={allRouters.map((r) => ({ value: r.id, label: r.name }))} value={adding.routerId} onChange={(e) => setAdding({ ...adding, routerId: e.target.value })} /></Field>
            <Field label="Type"><Select options={[{ value: 'router', label: 'Router or extender' }, { value: 'onu', label: 'Fibre unit (ONU/ONT)' }]} value={adding.kind} onChange={(e) => setAdding({ ...adding, kind: e.target.value })} /></Field>
            <Field label="MAC address" hint="Printed on the label. Any style works: AA:BB:CC:DD:EE:FF, AA-BB-CC-DD-EE-FF or aabbccddeeff. Only devices on the LAN side are added."><Input value={adding.mac} onChange={(e) => setAdding({ ...adding, mac: e.target.value })} placeholder="AA:BB:CC:DD:EE:FF" style={{ fontFamily: font.mono }} autoFocus /></Field>
            <Field label="Name"><Input value={adding.name} onChange={(e) => setAdding({ ...adding, name: e.target.value })} placeholder="Shop 4 extender" /></Field>
          </div>
        )}
      </Modal>

      <Modal
        open={!!editing}
        title={`Edit ${editing?.mac ?? ''}`}
        onClose={() => setEditing(null)}
        footer={<><Button onClick={() => setEditing(null)}>Cancel</Button><Button variant="primary" onClick={saveEdit}>Save</Button></>}
      >
        {editing && (
          <div style={{ display: 'grid', gap: 12 }}>
            <Field label="Name"><Input value={editing.name ?? ''} onChange={(e) => setEditing({ ...editing, name: e.target.value })} placeholder="Shop 4 extender" /></Field>
            <Field label="Customer" hint="The customer this device belongs to, if any.">
              <div style={{ display: 'grid', gap: 6 }}>
                <Input value={editing.customerQ} onChange={(e) => setEditing({ ...editing, customerQ: e.target.value })} placeholder="Search name, account or phone" />
                <Select
                  value={editing.subscriberId}
                  onChange={(e) => setEditing({ ...editing, subscriberId: e.target.value })}
                  options={[
                    { value: '', label: clients ? 'No customer' : 'Loading customers…' },
                    ...(clients ?? [])
                      .filter((s) => s.id === editing.subscriberId || !editing.customerQ.trim()
                        || [s.name, s.account_code, s.phone].some((v) => String(v ?? '').toLowerCase().includes(editing.customerQ.trim().toLowerCase())))
                      .slice(0, 200)
                      .map((s) => ({ value: s.id, label: `${s.name} · ${s.account_code}${s.line_label ? ` (${s.line_label})` : ''}` })),
                  ]}
                />
              </div>
            </Field>
            <Field label="Location"><Input value={editing.location ?? ''} onChange={(e) => setEditing({ ...editing, location: e.target.value })} placeholder="Block B, 2nd floor" /></Field>
            <label style={{ cursor: 'pointer', fontSize: 13 }}>
              <input type="checkbox" checked={!editing.ignored} onChange={(e) => setEditing({ ...editing, ignored: !e.target.checked })} />{' '}
              Watch it and message me when it goes offline
            </label>
          </div>
        )}
      </Modal>

      <Modal
        open={!!history}
        title={`History — ${history?.device?.name || history?.device?.mac || ''}`}
        onClose={() => setHistory(null)}
        footer={<Button onClick={() => setHistory(null)}>Close</Button>}
      >
        {history && (
          <div style={{ display: 'grid', gap: 8, fontSize: 13 }}>
            {history.error && <div style={{ color: color.rust }}>{history.error}</div>}
            {!history.rows && <div style={{ color: color.muted }}>Loading…</div>}
            {history.rows && !history.rows.length && !history.error && <div style={{ color: color.muted }}>Nothing recorded yet. Going offline, coming back, port restarts and edits show here.</div>}
            {history.device?.note && <div style={{ color: color.muted }}>Last check: {history.device.note}</div>}
            <div style={{ maxHeight: 360, overflow: 'auto', display: 'grid', gap: 6 }}>
              {(history.rows ?? []).map((h, i) => (
                <div key={i} style={{ borderBottom: `1px solid ${color.line}`, paddingBottom: 6 }}>
                  <b>{h.event}</b> <span style={{ color: color.muted }}>· {when(h.at)}</span>
                  {h.note && <div style={{ color: color.inkSoft }}>{h.note}</div>}
                </div>
              ))}
            </div>
          </div>
        )}
      </Modal>

      <Modal
        open={!!restarting}
        title={`Restart ${restarting?.port ?? ''}?`}
        onClose={() => !restarting?.busy && setRestarting(null)}
        footer={<><Button onClick={() => setRestarting(null)} disabled={restarting?.busy}>Cancel</Button><Button variant="primary" onClick={doRestart} disabled={restarting?.busy}>{restarting?.busy ? 'Restarting…' : 'Restart port'}</Button></>}
      >
        {restarting && (
          <div style={{ display: 'grid', gap: 10, fontSize: 13.5, lineHeight: 1.5 }}>
            <div>
              {restarting.port} on {restarting.router_name} is switched off for 3 seconds and back on. {restarting.name || restarting.mac} and
              everything else plugged into that cable lose their connection for about a minute while they reconnect.
            </div>
            {samePort(restarting).length > 0 && (
              <div style={{ color: color.amberInk }}>
                {samePort(restarting).length} other device{samePort(restarting).length === 1 ? ' is' : 's are'} on the same port and will drop too.
              </div>
            )}
            <div style={{ color: color.muted }}>The router's uplink is never restarted from here.</div>
            {restarting.error && <div style={{ color: color.rust }}>{restarting.error}</div>}
          </div>
        )}
      </Modal>

      <Modal open={howTo} title="How it works" onClose={() => setHowTo(false)} footer={<Button onClick={() => setHowTo(false)}>Close</Button>}>
        <div style={{ display: 'grid', gap: 10, fontSize: 13.5, lineHeight: 1.55 }}>
          <div><b>Scan & Import</b> reads the router's bridge and brings in every device on its cable ports that is not an ordinary guest. Phones, TVs and laptops are left out: anything with a private MAC, or a phone's or TV's name or DHCP signature. Devices that hold a hotspot address or have used the hotspot are brought in too (bridged extenders do both), so a phone with a real MAC and no name can come in: delete it, or tick several and delete them together. PPPoE customers' routers (an active session, or a PPPoE account locked to that MAC) are left out too.</div>
          <div><b>Bridge mode</b>: the device is on the bridge with no address of its own from the router. An extender or fibre unit set up as an access point looks like this.</div>
          <div><b>Router mode</b>: the device holds an address from the router, or the hotspot translates it. It is a router with its own network behind it.</div>
          <div><b>Offline</b>: missing from the bridge (and not answering) twice in a row, a couple of minutes apart. You get one message for everything that went down together, and another when it is back.</div>
          <div><b>Customer and location</b>: press Edit to say whose device it is and where. A device whose MAC is locked on a client is linked to that client by itself.</div>
          <div><b>Restart port</b> switches the router port the device is plugged into off and on, so it reconnects. Everything else on that cable drops for a moment too. The uplink is never restarted.</div>
          <div><b>History</b> lists when it went offline and came back, port restarts and edits.</div>
        </div>
      </Modal>
    </div>
  );
}
