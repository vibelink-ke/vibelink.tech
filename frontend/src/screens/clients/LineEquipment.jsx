import React, { useEffect, useState } from 'react';
import { color } from '../../theme/tokens';
import { useStore } from '../../state/store';
import { api } from '../../api/client';
import { Button, Field, Input, KV, Modal, Select } from '../../ui/primitives';
import { lightText, lightTone } from '../OltSnmp';

/**
 * Two lines on a client's service: the make and model of their own router (backend/src/cpe-brand.js), and the OLT and PON
 * port they hang off (backend/src/olts.js). A router typed in here is kept; until then it is filled in from the client's
 * TR-069 device or the MAC address their connection dials from.
 */
export const CPE_BRANDS = ['Tenda', 'TP-Link', 'Huawei', 'ZTE', 'V-SOL', 'C-Data', 'FiberHome', 'Nokia', 'MikroTik', 'Ubiquiti',
  'Mercusys', 'Netis', 'D-Link', 'TOTOLINK', 'Cudy', 'Xiaomi', 'Syrotech', 'Cambium', 'Comfast', 'Other'];
const SOURCE = { manual: 'typed in', tr069: 'from TR-069', mac: 'from its MAC address' };

const link = { fontSize: 11.5, fontWeight: 600, color: color.green, cursor: 'pointer' };

export default function LineEquipment({ line }) {
  const store = useStore();
  const perms = store.session?.perms ?? {};
  const canEdit = !!perms['clients.edit'];
  const [cpe, setCpe] = useState(null);
  const [olt, setOlt] = useState(null);
  const [olts, setOlts] = useState(null);
  const [busy, setBusy] = useState(false);
  const [onu, setOnu] = useState(null);   // their ONU as the OLT reports it over SNMP
  // The OLT's name, for a client who is on one.
  useEffect(() => {
    if (line.olt_id && perms['olts.view'] && olts === null) api.olts().then((d) => setOlts(d.olts ?? [])).catch(() => setOlts([]));
  }, [line.olt_id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (line.olt_id && perms['olts.view'] && line.service === 'pppoe') api.subscriberOnu(line.id).then((d) => setOnu(d.onu)).catch(() => setOnu(null));
  }, [line.id, line.olt_id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (line.service !== 'pppoe') return null;

  const openOlt = async () => {
    setOlt({ oltId: line.olt_id ?? '', port: line.olt_port ?? '' });
    if (!olts) api.olts().then((d) => setOlts(d.olts ?? [])).catch((e) => { setOlts([]); store.toast(e.message); });
  };
  const run = async (fn, msg, close) => {
    setBusy(true);
    try { await fn(); store.toast(msg); close(null); await store.reload({ quiet: true }); } catch (e) { store.toast(e.message); } finally { setBusy(false); }
  };
  const brandOptions = CPE_BRANDS.includes(cpe?.brand ?? '') || !cpe?.brand ? CPE_BRANDS : [cpe.brand, ...CPE_BRANDS];

  return (
    <>
      <KV
        k="Their router"
        v={
          <span style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <span>{line.cpe_brand ? `${line.cpe_brand}${line.cpe_model ? ` ${line.cpe_model}` : ''}` : <span style={{ color: color.muted }}>Not known yet</span>}</span>
            {line.cpe_brand && line.cpe_source && line.cpe_source !== 'manual' && <span style={{ fontSize: 11.5, color: color.muted }}>({SOURCE[line.cpe_source]})</span>}
            {canEdit && <span onClick={() => setCpe({ brand: line.cpe_brand ?? '', model: line.cpe_model ?? '' })} style={link}>Set</span>}
          </span>
        }
      />
      {perms['olts.view'] && (
        <KV
          k="OLT"
          v={
            <span style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <span>{line.olt_id ? `${(olts ?? []).find((o) => o.id === line.olt_id)?.name ?? '…'}${line.olt_port ? ` · PON ${line.olt_port}` : ''}` : <span style={{ color: color.muted }}>Not set</span>}</span>
              {canEdit && <span onClick={openOlt} style={link}>{line.olt_id ? 'Change' : 'Set'}</span>}
            </span>
          }
        />
      )}
      {onu && (
        <KV
          k="ONU"
          v={
            <span style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ fontWeight: 600, color: onu.status === 'online' ? color.green : color.rust }}>{onu.status === 'online' ? 'Online' : onu.status === 'offline' ? 'Offline' : onu.status === 'gone' ? 'No longer on the OLT' : 'Unknown'}</span>
              {onu.rx_dbm != null && <span style={{ fontWeight: 600, color: lightTone(Number(onu.rx_dbm)) }}>light {lightText(Number(onu.rx_dbm))}</span>}
              {onu.distance_m != null && <span style={{ color: color.muted }}>{onu.distance_m >= 1000 ? `${(onu.distance_m / 1000).toFixed(2)} km` : `${onu.distance_m} m`}</span>}
              <span style={{ color: color.muted, fontSize: 11.5 }}>{onu.sn ?? onu.mac ?? ''} · read from {onu.olt_name}</span>
            </span>
          }
        />
      )}

      <Modal
        open={!!cpe}
        title="Their router"
        onClose={() => !busy && setCpe(null)}
        width={440}
        footer={<>
          {line.cpe_source === 'manual' && <Button onClick={() => run(() => api.setClientCpe(line.id, { brand: '' }), 'Cleared: it will be worked out again', setCpe)} disabled={busy}>Clear</Button>}
          <Button variant="primary" disabled={busy || !cpe?.brand} onClick={() => run(() => api.setClientCpe(line.id, cpe), 'Saved', setCpe)}>Save</Button>
        </>}
      >
        {cpe && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <Field label="Make">
              <Select value={cpe.brand} onChange={(e) => setCpe((c) => ({ ...c, brand: e.target.value }))} options={[{ value: '', label: 'Pick the make' }, ...brandOptions.map((b) => ({ value: b, label: b }))]} />
            </Field>
            <Field label="Model" hint="Optional, from the label under the router">
              <Input value={cpe.model} onChange={(e) => setCpe((c) => ({ ...c, model: e.target.value }))} placeholder="F3, Archer C6, HG8145V5…" maxLength={60} />
            </Field>
          </div>
        )}
      </Modal>

      <Modal
        open={!!olt}
        title="OLT this client is on"
        onClose={() => !busy && setOlt(null)}
        width={440}
        footer={<Button variant="primary" disabled={busy} onClick={() => run(() => api.setClientOlt(line.id, olt), olt.oltId ? 'Saved' : 'Taken off the OLT', setOlt)}>Save</Button>}
      >
        {olt && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <Field label="OLT" hint={olts && !olts.length ? 'No OLTs yet: add them under Networks → OLTs' : undefined}>
              <Select value={olt.oltId} onChange={(e) => setOlt((o) => ({ ...o, oltId: e.target.value }))}
                options={[{ value: '', label: olts === null ? 'Loading…' : 'None' }, ...(olts ?? []).filter((o) => o.source !== 'smartolt').map((o) => ({ value: o.id, label: `${o.name} (${o.brand_name})` }))]} />
            </Field>
            <Field label="PON port" hint="Optional, e.g. 0/1/3 or 1/2">
              <Input value={olt.port} onChange={(e) => setOlt((o) => ({ ...o, port: e.target.value }))} disabled={!olt.oltId} maxLength={30} />
            </Field>
          </div>
        )}
      </Modal>
    </>
  );
}
