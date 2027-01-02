import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { color, font } from '../theme/tokens';
import { useStore } from '../state/store';
import { api } from '../api/client';
import { Badge, Button, Drawer, Field, Input, Modal, Select, Toggle } from '../ui/primitives';

/**
 * An OLT read straight over SNMP (backend/src/olt-snmp.js): its settings, the path through the router in front of it, a test, and
 * the ONUs it lists with their light level and the client each one feeds.
 */

export const lightTone = (dbm) => (dbm == null ? color.muted : dbm < -27 || dbm > -8 ? color.rust : dbm < -25 ? color.amberInk ?? color.amber : color.green);
export const lightText = (dbm) => (dbm == null ? '—' : `${Number(dbm).toFixed(1)} dBm`);
const ago = (iso) => {
  if (!iso) return '';
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.floor(m / 60)} h ago` : `${Math.floor(m / 1440)} d ago`;
};
// A LAN address (10.x, 172.16–31.x, 192.168.x, 100.64–127.x): reachable only from the router in front of it, not from this server.
const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;
// How an ONU came to be linked to its client, for the little tag beside the client.
const LINKED = {
  auto: ['serial/name', 'Matched by the ONU\'s serial or its name on the OLT'],
  mac: ['MAC', 'The ONU\'s MAC is the one this client\'s PPPoE connection dials from'],
  'mac-near': ['MAC ≈', 'The ONU\'s MAC is within 4 of the one this client dials from (usually the ONU\'s WAN port)'],
  manual: ['by hand', 'Linked by hand'],
};
const PROFILE = { vsol: 'V-SOL tables', cdata: 'C-Data tables', bdcom: 'BDCOM tables', huawei: 'Huawei tables', zte: 'ZTE tables', fiberhome: 'FiberHome tables', 'if-mib': 'standard interface list (no light levels)' };

export function SnmpModal({ olt, routerName, onClose, onSaved }) {
  const store = useStore();
  const [f, setF] = useState({
    enabled: olt.snmp_enabled ?? false, community: '', version: olt.snmp_version ?? '2c', matchMac: olt.snmp_match_mac !== false,
    // The database default is 'direct', so on first setup an OLT with a router in front of it starts on 'through the router'.
    via: (!olt.snmp_enabled && olt.router_id) || olt.snmp_nat_port ? 'router' : (olt.snmp_via ?? 'direct'), port: olt.snmp_port ?? '',
  });
  const [busy, setBusy] = useState('');
  const [result, setResult] = useState(null);
  const [natPort, setNatPort] = useState(olt.snmp_nat_port ?? null);
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));

  const save = async (quiet) => {
    await api.saveOltSnmp(olt.id, f);
    setF((x) => ({ ...x, community: '' }));
    if (!quiet) store.toast('SNMP settings saved');
    onSaved();
  };
  const run = async (what, fn) => {
    setBusy(what);
    try { await fn(); } catch (e) { store.toast(e.message); if (what === 'test') setResult({ error: e.message }); } finally { setBusy(''); }
  };
  const openPath = () => run('path', async () => {
    await save(true);
    const r = await api.openOltSnmpPath(olt.id);
    setNatPort(r.port);
    store.toast(`Opened: ${routerName ?? 'the router'} now forwards UDP ${r.port} to the OLT's SNMP`);
  });
  const test = () => run('test', async () => {
    await save(true);
    setResult(await api.testOltSnmp(olt.id));
    onSaved();
  });

  return (
    <Modal
      open
      title={`SNMP · ${olt.name}`}
      onClose={() => !busy && onClose()}
      width={620}
      footer={<>
        <Button onClick={onClose}>Close</Button>
        <Button onClick={test} disabled={!!busy}>{busy === 'test' ? 'Reading the OLT…' : 'Test SNMP'}</Button>
        <Button variant="primary" onClick={() => run('save', () => save(false).then(onClose))} disabled={!!busy}>{busy === 'save' ? 'Saving…' : 'Save'}</Button>
      </>}
    >
      <p style={{ fontSize: 13, color: color.muted, marginTop: 0 }}>
        Reads every ONU on this OLT every 2 minutes: online or not, light level, distance, MAC or serial, and the client it feeds.
        Turn SNMP on in the OLT's own web page with a <b>read-only</b> community first.
      </p>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        <Field label="Read the OLT over SNMP" span={2}>
          <Toggle checked={!!f.enabled} onChange={(v) => setF((x) => ({ ...x, enabled: v }))} label={f.enabled ? 'On' : 'Off'} detail="Every 2 minutes" />
        </Field>
        <Field label="Link ONUs to clients by MAC" span={2}>
          <Toggle checked={!!f.matchMac} onChange={(v) => setF((x) => ({ ...x, matchMac: v }))} label={f.matchMac ? 'On' : 'Off'}
            detail="An ONU whose MAC matches the MAC a PPPoE client dials from (or is within 4 of it, as an ONU's WAN port often is) is put on that client" />
        </Field>
        <Field label="Community" hint={olt.snmp_has_community ? 'Set. Type a new one only to change it.' : 'As set in the OLT, often "public"'}>
          <Input type="password" autoComplete="new-password" name="olt-snmp-community" data-lpignore="true" data-1p-ignore="true" value={f.community} onChange={set('community')} placeholder={olt.snmp_has_community ? '••••••••' : ''} />
        </Field>
        <Field label="Version"><Select value={f.version} onChange={set('version')} options={[{ value: '2c', label: 'v2c (most OLTs)' }, { value: '1', label: 'v1 (older OLTs)' }]} /></Field>
        <Field label="How this server reaches it" span={2}>
          <Select value={f.via} onChange={set('via')} options={[
            { value: 'router', label: olt.router_id ? `Through ${routerName ?? 'its router'} (port forward on the MikroTik)` : 'Through its router (pick the router on the OLT first)' },
            { value: 'direct', label: 'Directly at its address (public IP, or a network this server routes to)' },
          ]} />
        </Field>
        {f.via === 'direct' && <Field label="SNMP port" hint="161 if blank"><Input value={f.port} onChange={set('port')} inputMode="numeric" placeholder="161" /></Field>}
        {f.via === 'direct' && PRIVATE.test(String(olt.ip ?? '')) && (
          <div style={{ gridColumn: '1 / -1', padding: '10px 12px', borderRadius: 8, background: color.rustBg, color: color.rust, fontSize: 13 }}>
            <b>{olt.ip} is a private LAN address</b>, which this server cannot reach directly. Choose <b>Through {routerName ?? 'its router'}</b> above, then <b>Open the path</b>.
          </div>
        )}
      </div>

      {f.via === 'router' && (
        <div style={{ marginTop: 12, padding: 12, border: `1px solid ${color.line}`, borderRadius: 8, fontSize: 13 }}>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            <span style={{ flex: 1, minWidth: 220 }}>
              {natPort
                ? <>Path open: the router forwards UDP <b style={{ fontFamily: font.mono }}>{natPort}</b> on its tunnel address to <span style={{ fontFamily: font.mono }}>{olt.ip}:161</span>.</>
                : <>The router needs a port forward to the OLT's SNMP. This adds it (and a masquerade so the OLT answers back), tagged so it can be removed again.</>}
            </span>
            <Button size="sm" onClick={openPath} disabled={!!busy || !olt.router_id || !olt.ip}>{busy === 'path' ? 'Opening…' : natPort ? 'Open it again' : 'Open the path'}</Button>
          </div>
          {(!olt.router_id || !olt.ip) && <div style={{ color: color.rust, marginTop: 6 }}>Edit the OLT first: it needs {!olt.router_id ? 'the router in front of it' : ''}{!olt.router_id && !olt.ip ? ' and ' : ''}{!olt.ip ? 'its LAN address' : ''}.</div>}
        </div>
      )}

      {(result || olt.snmp_at) && (
        <div style={{ marginTop: 12, padding: 12, borderRadius: 8, background: (result?.error || (!result && olt.snmp_status === 'error')) ? color.rustBg : '#eef7f0', fontSize: 13 }}>
          {result?.error || (!result && olt.snmp_status === 'error')
            ? <><b>No answer.</b> {result?.error ?? olt.snmp_error}</>
            : result
              ? <>
                  <b>It answered{result.identity?.name ? ` as ${result.identity.name}` : ''}</b> in {(result.ms / 1000).toFixed(1)} s.
                  {' '}{result.onus} ONU{result.onus === 1 ? '' : 's'} found, {result.online} online, {result.withLight} with a light level
                  {result.profile ? `, read with the ${PROFILE[result.profile] ?? result.profile}` : ''}.
                  {!result.onus && ' None found: download what it answered (below) and send it, so this make can be added.'}
                  {result.identity?.descr && <div style={{ color: color.muted, fontSize: 12, marginTop: 4 }}>{result.identity.descr}</div>}
                </>
              : <>Last read {ago(olt.snmp_at)}{olt.snmp_profile ? ` with the ${PROFILE[olt.snmp_profile] ?? olt.snmp_profile}` : ''}. {olt.snmp_sys}</>}
        </div>
      )}
      {(olt.snmp_has_sample || result?.identity) && (
        <p style={{ fontSize: 12.5, margin: '10px 0 0' }}>
          <a href={`/api/olts/${olt.id}/snmp/sample`} style={{ color: color.green, fontWeight: 600 }}>Download what the OLT answered</a>
          <span style={{ color: color.muted }}> — to check or add its make's tables. It holds no passwords.</span>
        </p>
      )}
    </Modal>
  );
}

export function OnusDrawer({ olt, onClose }) {
  const store = useStore();
  const navigate = useNavigate();
  const canManage = !!store.session?.perms?.['olts.manage'];
  const [rows, setRows] = useState(null);
  const [q, setQ] = useState('');
  const [show, setShow] = useState('all');
  const [linking, setLinking] = useState(null);  // { onu, subscriberId }
  const load = () => api.oltOnus(olt.id).then(setRows).catch((e) => { setRows([]); store.toast(e.message); });
  useEffect(() => { load(); }, [olt.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const list = useMemo(() => (rows ?? []).filter((u) => {
    if (show === 'offline' && u.status !== 'offline') return false;
    if (show === 'weak' && !(u.rx_dbm != null && u.rx_dbm < -27)) return false;
    if (show === 'unlinked' && u.subscriber_id) return false;
    if (show === 'all' && u.status === 'gone') return false;
    if (!q) return true;
    const s = q.toLowerCase();
    return [u.port, u.name, u.mac, u.sn, u.subscriber_name, u.account_code].some((x) => String(x ?? '').toLowerCase().includes(s));
  }), [rows, q, show]);
  const count = (fn) => (rows ?? []).filter(fn).length;
  const clients = (store.clients ?? []).filter((c) => !c.service || c.service === 'pppoe');

  const link = async () => {
    try {
      await api.linkOltOnu(linking.onu.id, linking.subscriberId || null);
      store.toast(linking.subscriberId ? 'Linked' : 'Unlinked');
      setLinking(null); load();
    } catch (e) { store.toast(e.message); }
  };

  return (
    <Drawer open title={olt.name} subtitle={`ONUs read from the OLT${olt.snmp_at ? ` · ${ago(olt.snmp_at)}` : ''}`} onClose={onClose} width={820}>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 10 }}>
        {[['all', `All (${count((u) => u.status !== 'gone')})`], ['offline', `Offline (${count((u) => u.status === 'offline')})`],
          ['weak', `Weak light (${count((u) => u.rx_dbm != null && u.rx_dbm < -27)})`], ['unlinked', `No client (${count((u) => !u.subscriber_id)})`],
          ['gone', `Gone (${count((u) => u.status === 'gone')})`]].map(([k, t]) => (
          <Button key={k} size="sm" variant={show === k ? 'primary' : 'default'} onClick={() => setShow(k)}>{t}</Button>
        ))}
        <span style={{ flex: 1 }} />
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search port, name, MAC, client" style={{ maxWidth: 240 }} />
      </div>
      {rows === null ? <span style={{ fontSize: 13 }}>Loading…</span> : !list.length ? (
        <p style={{ fontSize: 13, color: color.muted }}>{rows.length ? 'Nothing matches.' : 'No ONUs read yet. Press Test SNMP on the OLT, or wait for the next read (every 2 minutes).'}</p>
      ) : (
        <div style={{ border: `1px solid ${color.line}`, borderRadius: 8, overflow: 'hidden' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1.1fr 1.3fr 0.8fr 0.9fr 0.6fr 1.4fr', gap: 8, padding: '7px 10px', fontSize: 11, fontWeight: 700, color: color.muted, textTransform: 'uppercase', background: '#fafaf7' }}>
            <span>Port</span><span>ONU</span><span>Status</span><span>Light</span><span>Distance</span><span>Client</span>
          </div>
          {list.map((u) => (
            <div key={u.id} style={{ display: 'grid', gridTemplateColumns: '1.1fr 1.3fr 0.8fr 0.9fr 0.6fr 1.4fr', gap: 8, padding: '8px 10px', borderTop: `1px solid ${color.line}`, fontSize: 12.5, alignItems: 'center' }}>
              <span style={{ fontFamily: font.mono }}>{u.port}</span>
              <span style={{ minWidth: 0 }}>
                {u.name && <div style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis' }}>{u.name}</div>}
                <div style={{ fontFamily: font.mono, fontSize: 11.5, color: color.muted }}>{u.sn ?? u.mac ?? ''}{u.model ? ` · ${u.model}` : ''}</div>
              </span>
              <span>
                <Badge tone={u.status === 'online' ? 'active' : u.status === 'offline' ? 'down' : 'default'}>
                  {u.status === 'online' ? 'Online' : u.status === 'offline' ? 'Offline' : u.status === 'gone' ? 'Gone' : 'Unknown'}
                </Badge>
                {u.status !== 'online' && u.changed_at && <div style={{ fontSize: 11, color: color.muted }}>{ago(u.changed_at)}</div>}
              </span>
              <span style={{ color: lightTone(u.rx_dbm), fontWeight: 600 }}>
                {lightText(u.rx_dbm)}
                {u.tx_dbm != null && <div style={{ fontSize: 11, color: color.muted, fontWeight: 400 }}>sends {Number(u.tx_dbm).toFixed(1)}</div>}
              </span>
              <span style={{ color: color.muted }}>{u.distance_m != null ? (u.distance_m >= 1000 ? `${(u.distance_m / 1000).toFixed(2)} km` : `${u.distance_m} m`) : '—'}</span>
              <span style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                {u.subscriber_id
                  ? <span onClick={() => navigate(`/clients/${u.subscriber_id}`)} style={{ cursor: 'pointer', fontWeight: 600 }}>{u.subscriber_name} <span style={{ color: color.muted, fontWeight: 400 }}>· {u.account_code}</span></span>
                  : <span style={{ color: color.muted }}>—</span>}
                {u.subscriber_id && LINKED[u.link_source] && <span title={LINKED[u.link_source][1]} style={{ fontSize: 10.5, fontWeight: 700, padding: '1px 6px', borderRadius: 6, background: '#eef0fb', color: '#4a55a2' }}>{LINKED[u.link_source][0]}</span>}
                {canManage && <span onClick={() => setLinking({ onu: u, subscriberId: u.subscriber_id ?? '' })} style={{ color: color.green, fontWeight: 600, cursor: 'pointer', fontSize: 12 }}>{u.subscriber_id ? 'Change' : 'Link'}</span>}
              </span>
            </div>
          ))}
        </div>
      )}
      <p style={{ fontSize: 12, color: color.muted }}>
        Clients are linked on their own when the ONU's serial matches theirs, when the ONU's name on the OLT is their PPPoE login or account number, or when the ONU's MAC matches the MAC their PPPoE connection dials from (switch that off in the OLT's SNMP settings).
        Light: green is good, amber below −25 dBm, red below −27 dBm.
      </p>

      <Modal
        open={!!linking}
        title={`Client on ${linking?.onu?.port ?? ''}`}
        onClose={() => setLinking(null)}
        width={460}
        footer={<><Button onClick={() => setLinking(null)}>Cancel</Button><Button variant="primary" onClick={link}>Save</Button></>}
      >
        {linking && (
          <Field label="Client" hint="This link stays: the automatic matching never changes it.">
            <Select value={linking.subscriberId} onChange={(e) => setLinking((l) => ({ ...l, subscriberId: e.target.value }))}
              options={[{ value: '', label: 'No client' }, ...clients.map((c) => ({ value: c.id, label: `${c.name} · ${c.account_code}` }))]} />
          </Field>
        )}
      </Modal>
    </Drawer>
  );
}
