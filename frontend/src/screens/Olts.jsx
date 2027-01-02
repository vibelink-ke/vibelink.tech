import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { color, font } from '../theme/tokens';
import { useStore } from '../state/store';
import { api } from '../api/client';
import OltTabs from './OltTabs';
import { OnusDrawer, SnmpModal } from './OltSnmp';
import { Badge, Button, Card, Drawer, Field, Grid, Input, Modal, RowAction, RowActions, Screen, Select, Stat, Table, Textarea } from '../ui/primitives';

/**
 * OLTs of any make (backend/src/olts.js), beside SmartOLT: V-SOL, Huawei, ZTE, C-Data, HSGQ, BDCOM and others. Each is watched
 * by a ping from the MikroTik it sits behind, every 5 minutes, and the clients it feeds are listed with their PON port. With SNMP on,
 * its ONUs are read too: status, light level and client (OltSnmp.jsx).
 */
const BLANK = { name: '', brand: 'vsol', model: '', ip: '', webPort: '', ponType: 'gpon', ponPorts: '', routerId: '', location: '', notes: '' };
const PON = [{ value: 'gpon', label: 'GPON' }, { value: 'epon', label: 'EPON' }, { value: 'xgspon', label: 'XGS-PON' }, { value: 'xpon', label: 'XPON (GPON + EPON)' }];

const ago = (iso) => {
  if (!iso) return 'never';
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.floor(m / 60)} h ago` : `${Math.floor(m / 1440)} d ago`;
};

export default function Olts() {
  const store = useStore();
  const navigate = useNavigate();
  const canManage = !!store.session?.perms?.['olts.manage'];
  const [data, setData] = useState(null);
  const [form, setForm] = useState(null);   // { ...BLANK, id? } while adding or editing
  const [busy, setBusy] = useState('');
  const [viewing, setViewing] = useState(null);
  const [snmpFor, setSnmpFor] = useState(null);   // the OLT whose SNMP settings are open
  const [onusFor, setOnusFor] = useState(null);   // the OLT whose ONUs are listed

  const load = () => api.olts().then(setData).catch((e) => { setData({ olts: [], brands: {} }); store.toast(e.message); });
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const all = data?.olts ?? [];
  // Where an OLT comes from: added here, or managed in SmartOLT (read-only here). The filter shows only when there are both.
  const [from, setFrom] = useState('all');
  const olts = from === 'all' ? all : all.filter((o) => o.source === from);
  const viaSo = (o) => o.source === 'smartolt';
  const makeText = (o) => (o.model && o.brand_name && String(o.model).toLowerCase().includes(String(o.brand_name).toLowerCase())
    ? o.model : [o.brand_name, o.model].filter(Boolean).join(' ') || '—');
  const brands = Object.entries(data?.brands ?? {}).map(([value, label]) => ({ value, label }));
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const save = async () => {
    setBusy('save');
    try {
      if (form.id) {
        await api.updateOlt(form.id, form);
        store.toast('OLT saved');
        setForm(null); load();
      } else {
        // A new OLT goes straight on to its SNMP settings, so reading its ONUs is the next thing offered (Close skips it).
        const made = await api.createOlt(form);
        store.toast('OLT added. Set up SNMP now to read its ONUs, or close to skip.');
        setForm(null);
        const d = await api.olts();
        setData(d);
        const o = (d.olts ?? []).find((x) => x.id === made?.id);
        if (o && canManage) setSnmpFor(o);
      }
    } catch (e) { store.toast(e.message); } finally { setBusy(''); }
  };
  const check = async (o) => {
    setBusy(o.id);
    try {
      const r = await api.checkOlt(o.id);
      store.toast(r.status === 'up' ? `${o.name} answered` : r.error ?? `${o.name} did not answer`);
      load();
    } catch (e) { store.toast(e.message); } finally { setBusy(''); }
  };
  const remove = async (o) => {
    if (!window.confirm(`Delete ${o.name}?${o.clients ? ` Its ${o.clients} client(s) stay, but are no longer marked as on it.` : ''}`)) return;
    try { await api.deleteOlt(o.id); store.toast('OLT deleted'); load(); } catch (e) { store.toast(e.message); }
  };
  const view = async (o) => {
    setViewing({ olt: o, clients: null });
    try { setViewing({ olt: o, clients: await api.oltClients(o.id) }); } catch (e) { store.toast(e.message); setViewing(null); }
  };
  const edit = (o) => setForm({
    id: o.id, name: o.name, brand: o.brand, model: o.model ?? '', ip: o.ip ?? '', webPort: o.web_port ?? '', ponType: o.pon_type ?? '',
    ponPorts: o.pon_ports ?? '', routerId: o.router_id ?? '', location: o.location ?? '', notes: o.notes ?? '',
  });

  const routerName = (id) => (store.routers ?? []).find((r) => r.id === id)?.name;
  const onusRead = all.reduce((n, o) => n + Number(o.snmp_onus ?? 0), 0);
  const weak = all.reduce((n, o) => n + Number(o.snmp_weak ?? 0), 0);
  const up = all.filter((o) => o.status === 'up').length;
  const down = all.filter((o) => o.status === 'down').length;

  return (
    <Screen
      title="OLTs"
      subtitle="Your OLTs, whatever the make: V-SOL, Huawei, ZTE, C-Data, HSGQ, BDCOM and more. Watched every 5 minutes from the router in front of each; with SNMP on, their ONUs are read every 2 minutes."
      actions={canManage ? <Button variant="primary" onClick={() => setForm({ ...BLANK })}>+ Add OLT</Button> : null}
    >
      <OltTabs />
      <Grid min={180} gap={12}>
        <Stat label="OLTs" value={all.length} hint={all.some(viaSo) ? `${all.filter(viaSo).length} through SmartOLT` : 'of any make'} />
        <Stat label="Answering" value={up} hint="at the last check" />
        <Stat label="Not answering" value={down} tone={down ? color.rust : undefined} hint={down ? 'the owner has been told' : 'all well'} />
        <Stat label="Clients on them" value={all.reduce((n, o) => n + Number(o.clients ?? 0), 0)} hint="across every OLT" />
        {onusRead > 0 && <Stat label="ONUs read over SNMP" value={onusRead} tone={weak ? color.rust : undefined} hint={weak ? `${weak} online with weak light (below −27 dBm)` : 'light levels all fine'} />}
      </Grid>

      {canManage && data !== null && (
        all.some((o) => !viaSo(o) && !o.snmp_enabled) ? (
          <div style={{ padding: '10px 14px', borderRadius: 10, background: '#eef7f0', border: `1px solid ${color.line}`, fontSize: 13 }}>
            <b>Read ONUs straight from your OLTs:</b> press <b>Set up SNMP</b> on an OLT's row below to see every ONU's status, light level and client, with no SmartOLT.
          </div>
        ) : !all.some((o) => !viaSo(o)) ? (
          <div style={{ padding: '10px 14px', borderRadius: 10, background: '#eef7f0', border: `1px solid ${color.line}`, fontSize: 13 }}>
            <b>To read ONUs over SNMP</b>, add your OLT here with <b>+ Add OLT</b> (its make, LAN address and the router in front of it). SNMP is set up right after.
            {all.some(viaSo) ? ' OLTs that come through SmartOLT are read by SmartOLT, so they have no SNMP settings here.' : ''}
          </div>
        ) : null
      )}

      <Card
        title="OLTs"
        subtitle="Every OLT in one place: the ones added here and the ones SmartOLT manages"
        actions={all.some(viaSo) && all.some((o) => !viaSo(o)) ? (
          <span style={{ display: 'inline-flex', gap: 4 }}>
            {[['all', `All (${all.length})`], ['own', `Added here (${all.filter((o) => !viaSo(o)).length})`], ['smartolt', `SmartOLT (${all.filter(viaSo).length})`]].map(([k, t]) => (
              <Button key={k} size="sm" variant={from === k ? 'primary' : 'default'} onClick={() => setFrom(k)}>{t}</Button>
            ))}
          </span>
        ) : null}
      >
        <Table
          rowKey={(o) => o.id}
          empty={data === null ? 'Loading…' : 'No OLTs yet. Add one to watch it and put clients on it.'}
          rows={olts}
          columns={[
            { key: 'name', label: 'OLT', render: (o) => (
              <>
                <b>{o.name}</b>
                {viaSo(o) && <span style={{ marginLeft: 6, fontSize: 10.5, fontWeight: 700, padding: '1px 6px', borderRadius: 6, background: '#eef0fb', color: '#4a55a2' }}>via SmartOLT</span>}
                {o.location && <div style={{ fontSize: 11.5, color: color.muted }}>{o.location}</div>}
              </>
            ) },
            { key: 'brand', label: 'Make', render: makeText },
            { key: 'ip', label: 'Address', render: (o) => (o.ip ? <span style={{ fontFamily: font.mono, fontSize: 12.5 }}>{o.ip}</span> : <span style={{ color: color.muted }}>not set</span>) },
            { key: 'router', label: 'Watched by', render: (o) => (viaSo(o) ? 'SmartOLT' : o.router_name ?? <span style={{ color: color.muted }}>this server</span>) },
            { key: 'pon', label: 'PON', render: (o) => viaSo(o) ? `${o.onus} ONU${o.onus === 1 ? '' : 's'}` : (
              <>
                {[o.pon_type?.toUpperCase().replace('XGSPON', 'XGS-PON'), o.pon_ports ? `${o.pon_ports} ports` : null].filter(Boolean).join(' · ') || '—'}
                {o.snmp_enabled && (
                  <div style={{ fontSize: 11.5, color: o.snmp_status === 'error' ? color.rust : color.muted }}>
                    {o.snmp_status === 'error' ? 'SNMP not answering' : o.snmp_onus ? `${o.snmp_online} of ${o.snmp_onus} ONUs online${o.snmp_weak ? ` · ${o.snmp_weak} weak` : ''}` : 'SNMP on, not read yet'}
                  </div>
                )}
              </>
            ) },
            { key: 'clients', label: 'Clients', align: 'right', render: (o) => o.clients },
            { key: 'status', label: 'Status', render: (o) => (
              <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                <Badge tone={o.status === 'up' ? 'active' : o.status === 'down' ? 'down' : 'default'}>{o.status === 'up' ? 'Up' : o.status === 'down' ? 'Down' : 'Not checked'}</Badge>
                <span style={{ fontSize: 11.5, color: color.muted }}>
                  {viaSo(o) && o.onus ? `${o.onus_online} of ${o.onus} ONUs online · ` : ''}
                  {o.status === 'up' && o.latency_ms != null ? `${Math.round(o.latency_ms)} ms · ` : ''}
                  {o.status === 'down' && o.down_since ? `since ${ago(o.down_since).replace(' ago', '')} · ` : ''}
                  {o.checked_at ? ago(o.checked_at) : ''}
                </span>
              </span>
            ) },
            { key: 'a', label: '', align: 'right', render: (o) => (
              <RowActions>
                <RowAction onClick={() => view(o)}>Clients</RowAction>
                {!viaSo(o) && (o.snmp_enabled || o.snmp_onus > 0) && <RowAction onClick={() => setOnusFor(o)}>ONUs</RowAction>}
                {canManage && !viaSo(o) && <RowAction tone={o.snmp_enabled ? undefined : color.green} onClick={() => setSnmpFor(o)}>{o.snmp_enabled ? 'SNMP' : 'Set up SNMP'}</RowAction>}
                {viaSo(o) && <RowAction tone={color.green} onClick={() => navigate('/smartolt')}>Open in SmartOLT</RowAction>}
                {!viaSo(o) && o.ip && <RowAction onClick={() => check(o)}>{busy === o.id ? 'Checking…' : 'Check now'}</RowAction>}
                {!viaSo(o) && o.ip && <RowAction onClick={() => window.open(`http://${o.ip}${o.web_port && o.web_port !== 80 ? `:${o.web_port}` : ''}`, '_blank', 'noopener')}>Open</RowAction>}
                {canManage && !viaSo(o) && <RowAction tone={color.green} onClick={() => edit(o)}>Edit</RowAction>}
                {canManage && !viaSo(o) && <RowAction tone={color.rust} onClick={() => remove(o)}>Delete</RowAction>}
              </RowActions>
            ) },
          ]}
        />
      </Card>
      <p style={{ fontSize: 12.5, color: color.muted, margin: 0 }}>
        Put a client on an OLT from their own page (Services → OLT); a SmartOLT OLT's clients come from their linked ONUs, and its status from whether its ONUs are online. "Open" works from a computer on the same network as the OLT.
        Press SNMP on an OLT to read its ONUs straight from it (status, light level, client), whatever the make; SmartOLT and TR-069 light levels still show where those are used.
      </p>

      <Drawer open={!!viewing} title={viewing?.olt?.name ?? ''} subtitle="Clients on this OLT" onClose={() => setViewing(null)}>
        {viewing && (viewing.clients === null ? <span style={{ fontSize: 13 }}>Loading…</span> : !viewing.clients.length
          ? <p style={{ fontSize: 13, color: color.muted }}>{viaSo(viewing.olt) ? 'No client is linked to an ONU on this OLT yet. Link them on the SmartOLT page.' : 'No clients are on this OLT yet. Set it on a client\'s page.'}</p>
          : (
            <div style={{ display: 'flex', flexDirection: 'column', border: `1px solid ${color.line}`, borderRadius: 8 }}>
              {viewing.clients.map((c) => (
                <div key={c.id} onClick={() => navigate(`/clients/${c.id}`)} style={{ display: 'flex', gap: 10, padding: '8px 10px', borderTop: `1px solid ${color.line}`, fontSize: 13, cursor: 'pointer' }}>
                  <span style={{ flex: 1 }}><b>{c.name}</b> <span style={{ color: color.muted }}>· {c.account_code}</span></span>
                  <span style={{ fontFamily: font.mono, color: color.muted }}>{c.olt_port ? `PON ${c.olt_port}` : ''}</span>
                  <span style={{ color: color.muted }}>{c.status}</span>
                </div>
              ))}
            </div>
          ))}
      </Drawer>

      {snmpFor && <SnmpModal olt={snmpFor} routerName={routerName(snmpFor.router_id)} onClose={() => setSnmpFor(null)} onSaved={load} />}
      {onusFor && <OnusDrawer olt={onusFor} onClose={() => setOnusFor(null)} />}

      <Modal
        open={!!form}
        title={form?.id ? `Edit ${form.name}` : 'Add an OLT'}
        onClose={() => !busy && setForm(null)}
        width={620}
        footer={<>
          {form?.id && <Button onClick={() => { const o = all.find((x) => x.id === form.id); setForm(null); if (o) setSnmpFor(o); }}>SNMP settings…</Button>}
          <Button onClick={() => setForm(null)}>Cancel</Button><Button variant="primary" onClick={save} disabled={busy === 'save'}>{busy === 'save' ? 'Saving…' : 'Save'}</Button>
        </>}
      >
        {form && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <Field label="Name" span={2}><Input value={form.name} onChange={set('name')} placeholder="Kimumu OLT" autoFocus /></Field>
            <Field label="Make"><Select value={form.brand} onChange={set('brand')} options={brands} /></Field>
            <Field label="Model" hint="Optional"><Input value={form.model} onChange={set('model')} placeholder="V1600G1" /></Field>
            <Field label="Management address" hint="The OLT's own IP, as the router sees it"><Input value={form.ip} onChange={set('ip')} placeholder="192.168.100.1" /></Field>
            <Field label="Web port" hint="Optional: 80 if blank"><Input value={form.webPort} onChange={set('webPort')} inputMode="numeric" placeholder="80" /></Field>
            <Field label="Router in front of it" span={2} hint="This router pings the OLT. Leave as 'none' only if this server can reach the OLT directly.">
              <Select value={form.routerId} onChange={set('routerId')} options={[{ value: '', label: 'None' }, ...(store.routers ?? []).map((r) => ({ value: r.id, label: r.name }))]} />
            </Field>
            <Field label="PON type"><Select value={form.ponType} onChange={set('ponType')} options={[{ value: '', label: 'Not set' }, ...PON]} /></Field>
            <Field label="PON ports" hint="Optional"><Input value={form.ponPorts} onChange={set('ponPorts')} inputMode="numeric" placeholder="8" /></Field>
            <Field label="Where it is" span={2} hint="Optional"><Input value={form.location} onChange={set('location')} placeholder="Main POP, Kimumu" /></Field>
            <Field label="Notes" span={2} hint="Optional: uplink, VLANs, anything the next technician needs"><Textarea rows={3} value={form.notes} onChange={set('notes')} /></Field>
          </div>
        )}
      </Modal>
    </Screen>
  );
}
