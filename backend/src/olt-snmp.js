import snmp from 'net-snmp';
import { pool, enabledTenants } from './db.js';

/**
 * Reading ONUs straight from an OLT of any make, over SNMP (read-only community), with no SmartOLT in between.
 *
 * Every make keeps its ONU table in its own private SNMP tree. The trees below are the published ones (Observium / LibreNMS MIB
 * pages) for V-SOL, C-Data (HSGQ and many white-label EPON boxes use the same one), BDCOM, Huawei, ZTE and FiberHome. None has
 * been tried against a real box from here yet, and units are rarely written down, so:
 *   - every tree of the OLT's make is walked, then the common ones of the other makes, and whatever answers is used;
 *   - light levels are scaled by what makes sense (-45…-1 dBm), as TR-069 does;
 *   - online/offline uses the make's status codes where they are known, and otherwise whether the ONU reports any light;
 *   - an OLT that answers none of them still gives its ONUs from the standard interface table (IF-MIB), as most EPON boxes list
 *     each ONU there ("EPON0/1:3");
 *   - "Test SNMP" keeps a sample of what the OLT answered, to download and correct a make against.
 *
 * Reaching the OLT: it usually sits on the LAN behind a MikroTik this system already reaches over the tunnel. SNMP cannot be
 * relayed by RouterOS, so "Open the path" adds a port forward on that MikroTik (tunnel address : port → OLT : 161) plus a
 * masquerade so the OLT's replies come back the same way. An OLT this server reaches directly needs neither.
 */

const V = (o) => `1.3.6.1.4.1.${o}`;
const IF_DESCR = '1.3.6.1.2.1.2.2.1.2';
const IF_OPER = '1.3.6.1.2.1.2.2.1.8';
const IF_ALIAS = '1.3.6.1.2.1.31.1.1.1.18';
const SYS_DESCR = '1.3.6.1.2.1.1.1.0';
const SYS_OBJECT = '1.3.6.1.2.1.1.2.0';
const SYS_NAME = '1.3.6.1.2.1.1.5.0';

// A table: its columns (name → OID) and how many index parts name one ONU (the rest, if any, are ignored).
// status: raw code → 'online' | 'offline'; codes not listed fall back to whether the ONU reports light.
const TABLES = {
  vsol: [{
    keyParts: 2,
    cols: {
      status: V('37950.1.1.6.1.1.1.1.5'), name: V('37950.1.1.6.1.1.2.1.5'), model: V('37950.1.1.6.1.1.2.1.6'),
      rx: V('37950.1.1.6.1.1.3.1.7'), tx: V('37950.1.1.6.1.1.3.1.6'), distance: V('37950.1.1.6.1.1.12.1.3'),
    },
    port: (k) => `PON ${k[0]}:${k[1]}`,
  }],
  cdata: [{
    keyParts: 3,
    cols: {
      model: V('34592.1.3.4.1.1.2'), sn: V('34592.1.3.4.1.1.3'), name: V('34592.1.3.4.1.1.4'), mac: V('34592.1.3.4.1.1.7'),
      status: V('34592.1.3.4.1.1.11'), distance: V('34592.1.3.4.1.1.13'), rx: V('34592.1.3.4.1.1.36'), tx: V('34592.1.3.4.1.1.37'),
    },
    port: (k) => `${k[0]}/${k[1]}:${k[2]}`,
  }],
  bdcom: [{
    keyParts: 1, ifIndexed: true,
    cols: {
      status: V('3320.101.10.1.1.26'), distance: V('3320.101.10.1.1.27'), mac: V('3320.101.10.4.1.1'), rx: V('3320.101.108.1.3'),
    },
  }],
  huawei: [{
    keyParts: 2, ifIndexed: true, statusMap: { 1: 'online', 2: 'offline' }, invalid: [2147483647, -2147483648],
    cols: {
      status: V('2011.6.128.1.1.2.46.1.15'), sn: V('2011.6.128.1.1.2.43.1.3'), name: V('2011.6.128.1.1.2.43.1.9'),
      distance: V('2011.6.128.1.1.2.46.1.20'), rx: V('2011.6.128.1.1.2.51.1.4'), tx: V('2011.6.128.1.1.2.51.1.3'),
    },
  }, {
    keyParts: 2, ifIndexed: true, statusMap: { 1: 'online', 2: 'offline' }, invalid: [2147483647, -2147483648],
    cols: {
      mac: V('2011.6.128.1.1.2.53.1.3'), name: V('2011.6.128.1.1.2.53.1.9'), status: V('2011.6.128.1.1.2.57.1.15'),
      distance: V('2011.6.128.1.1.2.57.1.19'), rx: V('2011.6.128.1.1.2.104.1.5'), tx: V('2011.6.128.1.1.2.104.1.4'),
    },
  }],
  zte: [{
    // C300/C320 GPON. Phase state: 1 logging, 2 LOS, 3 syncMib, 4 working, 5 dying gasp, 6 auth failed, 7 offline.
    keyParts: 2, ifIndexed: true, statusMap: { 1: 'offline', 2: 'offline', 3: 'online', 4: 'online', 5: 'offline', 6: 'offline', 7: 'offline' },
    rxFn: (v) => { const n = Number(v); if (!Number.isFinite(n) || n === 65535) return null; return (n > 32767 ? n - 65536 : n) * 0.002 - 30; },
    cols: {
      name: V('3902.1012.3.28.1.1.2'), sn: V('3902.1012.3.28.1.1.5'), status: V('3902.1012.3.28.2.1.4'), rx: V('3902.1012.3.50.12.1.1.10'),
    },
  }, {
    // C220 EPON.
    keyParts: 2, ifIndexed: true,
    cols: { status: V('3902.3.309.1.4.1.2'), mac: V('3902.3.309.1.4.1.13'), distance: V('3902.3.309.1.4.1.10') },
  }],
  // HiOSO EPON (HA7302/HA7304…), enterprise 25355. Index PON.ONU. Link state 1 up, 2 down (3 registered and 4 online are also up on some
  // firmware). The MAC is a 12-character hex string; light is a dBm string such as "-20.36", or "na" when the ONU does not report it. Taken from
  // two open-source HiOSO readers that agree on these columns (KusumaVisionNMS and snmp-olt-zte), and matched against a real HA7304's answer.
  hioso: [{
    keyParts: 2, statusMap: { 1: 'online', 2: 'offline', 3: 'online', 4: 'online' },
    cols: {
      status: V('25355.3.2.6.3.2.1.39'), name: V('25355.3.2.6.3.2.1.37'), mac: V('25355.3.2.6.3.2.1.11'), distance: V('25355.3.2.6.3.2.1.25'),
      model: V('25355.3.2.6.3.2.1.15'), rx: V('25355.3.2.6.14.2.1.8'), tx: V('25355.3.2.6.14.2.1.4'),
    },
    port: (k) => `PON ${k[0]}:${k[1]}`,
  }],
  fiberhome: [{
    keyParts: 1,
    cols: {
      slot: V('5875.800.3.10.1.1.2'), pon: V('5875.800.3.10.1.1.3'), onuid: V('5875.800.3.10.1.1.4'), model: V('5875.800.3.10.1.1.5'),
      name: V('5875.800.3.10.1.1.7'), sn: V('5875.800.3.10.1.1.8'), mac: V('5875.800.3.10.1.1.10'), status: V('5875.800.3.10.1.1.11'),
      rx: V('5875.800.3.9.3.3.1.6'), tx: V('5875.800.3.9.3.3.1.7'), distance: V('5875.800.3.9.6.1.1.1'),
    },
    port: (k, r) => (r.slot != null && r.pon != null ? `${r.slot}/${r.pon}:${r.onuid ?? k[0]}` : null),
  }],
};
// Makes that rebadge one of the above.
const SAME_AS = { hsgq: ['cdata', 'vsol'], syrotech: ['cdata', 'vsol'], tplink: ['cdata'], raisecom: [], nokia: [], ubiquiti: [], other: [] };
// Which tree an OLT's SNMP identity (sysObjectID) points at.
const ENTERPRISE = { 37950: 'vsol', 34592: 'cdata', 3320: 'bdcom', 2011: 'huawei', 3902: 'zte', 5875: 'fiberhome', 25355: 'hioso' };

export const profilesFor = (brand, enterprise) => {
  const first = [ENTERPRISE[enterprise], ...(TABLES[brand] ? [brand] : SAME_AS[brand] ?? [])].filter(Boolean);
  return [...new Set([...first, ...Object.keys(TABLES)])];
};

const bad = (msg, code = 400) => Object.assign(new Error(msg), { httpStatus: code });

// ── values ──

const printable = (b) => b.every((c) => c >= 0x20 && c < 0x7f);
export function text(v) {
  if (v == null) return null;
  if (Buffer.isBuffer(v)) {
    const b = v.subarray(0, v.indexOf(0) === -1 ? v.length : v.indexOf(0));
    if (!b.length) return null;
    return printable(b) ? b.toString('latin1').trim() || null : b.toString('hex');
  }
  return String(v).trim() || null;
}
export function mac(v) {
  if (Buffer.isBuffer(v) && v.length === 6) return [...v].map((c) => c.toString(16).padStart(2, '0')).join(':');
  const hex = String(text(v) ?? '').toLowerCase().replace(/[^0-9a-f]/g, '');
  return hex.length === 12 && hex !== '000000000000' ? hex.match(/../g).join(':') : null;
}
/** A GPON serial: 8 bytes, the first four the vendor's letters ("HWTC") and the rest hex — as every OLT prints it. */
export function serial(v) {
  if (Buffer.isBuffer(v) && v.length === 8 && printable(v.subarray(0, 4)) && !printable(v.subarray(4))) {
    return (v.subarray(0, 4).toString('latin1') + v.subarray(4).toString('hex')).toUpperCase();
  }
  const t = text(v);
  return t ? t.toUpperCase() : null;
}
const num = (v) => {
  if (v == null) return null;
  if (typeof v === 'number') return v;
  const m = String(text(v) ?? '').match(/-?\d+(\.\d+)?/);
  return m ? Number(m[0]) : null;
};
/** A light level in dBm from whatever scale the make uses (dBm, 0.1, 0.01, 0.001 dBm), or null when it is not a plausible one. */
export function dbm(v, invalid = [], positive = false) {
  const n = num(v);
  if (n == null || !Number.isFinite(n) || invalid.includes(n) || n === 0) return null;
  for (const s of [1, 10, 100, 1000]) {
    const x = n / s;
    if (x >= -45 && x <= -1) return Math.round(x * 100) / 100;
  }
  // An ONU's transmit power is a small positive dBm (0.5…8) on most makes.
  if (positive) for (const s of [1, 10, 100, 1000]) {
    const x = n / s;
    if (x > 0 && x <= 10) return Math.round(x * 100) / 100;
  }
  return null;
}

// ── SNMP ──

function session(t) {
  return snmp.createSession(t.host, t.community, {
    port: t.port ?? 161, version: t.version === '1' ? snmp.Version1 : snmp.Version2c, timeout: 5000, retries: 1,
  });
}
function get(s, oids) {
  return new Promise((resolve, reject) => s.get(oids, (e, vbs) => (e ? reject(e) : resolve(vbs))));
}
/**
 * Every value under one OID, as { 'index.parts': value }. Stops at `max` rows; a tree the OLT does not have is just empty.
 * Some agents never answer a walk that runs off the end of everything they have, so a walk that hears nothing for 6 seconds ends
 * with what it has (the library's own timeout does not cover that case).
 */
function walk(s, base, max = 20000) {
  return new Promise((resolve) => {
    const out = {};
    let n = 0;
    let over = false;
    const finish = () => { if (!over) { over = true; clearTimeout(idle); resolve(out); } };
    let idle = setTimeout(finish, 12000);
    const prefix = `${base}.`;
    try {
      s.subtree(base, 30, (vbs) => {
        if (over) return true;
        clearTimeout(idle);
        idle = setTimeout(finish, 12000);
        for (const vb of vbs) {
          if (snmp.isVarbindError(vb) || !String(vb.oid).startsWith(prefix)) continue;
          out[String(vb.oid).slice(prefix.length)] = vb.value;
          if (++n >= max) { finish(); return true; }
        }
        return false;
      }, finish);
    } catch {
      finish();
    }
  });
}

/** Who the OLT says it is. Throws when it does not answer at all (wrong address, community, or no path). */
export async function identify(t) {
  const s = session(t);
  try {
    const vbs = await get(s, [SYS_DESCR, SYS_OBJECT, SYS_NAME]).catch((e) => {
      throw bad(/timed? ?out/i.test(e.message) || e.name === 'RequestTimedOutError'
        ? 'The OLT did not answer SNMP. Check the address, that SNMP is on in the OLT with this community, and the path through the router.'
        : `SNMP error: ${e.message}`, 424);
    });
    const [descr, oid, name] = vbs.map((vb) => (snmp.isVarbindError(vb) ? null : vb.value));
    const objectId = String(oid ?? '');
    const enterprise = Number(objectId.match(/^1\.3\.6\.1\.4\.1\.(\d+)/)?.[1]) || null;
    return { descr: text(descr), name: text(name), objectId, enterprise };
  } finally {
    s.close();
  }
}

/** Every ONU the OLT knows of, from the first make's tree that answers, else from its interface table. */
export async function readOnus(t, brand) {
  const s = session(t);
  try {
    const id = await identify(t);
    const ifDescr = await walk(s, IF_DESCR, 5000);
    let found = [];
    let used = null;
    for (const p of profilesFor(brand, id.enterprise)) {
      for (const table of TABLES[p]) {
        const rows = await readTable(s, table, ifDescr);
        if (rows.length) found.push(...rows);
      }
      if (found.length) { used = p; break; }
    }
    if (!found.length) {
      found = await fromInterfaces(s, ifDescr);
      used = found.length ? 'if-mib' : null;
    }
    return { identity: id, profile: used, onus: found };
  } finally {
    s.close();
  }
}

export async function readTable(s, table, ifDescr) {
  // The status or light column first: an OLT without this tree answers it empty, and the rest is skipped.
  const lead = table.cols.status ?? table.cols.rx;
  const first = await walk(s, lead);
  if (!Object.keys(first).length) return [];
  const cols = { [table.cols.status ? 'status' : 'rx']: first };
  for (const [k, oid] of Object.entries(table.cols)) if (!cols[k]) cols[k] = await walk(s, oid);
  const rows = new Map();
  for (const [col, values] of Object.entries(cols)) {
    for (const [idx, v] of Object.entries(values)) {
      const parts = idx.split('.');
      if (parts.length < table.keyParts) continue;
      const key = parts.slice(0, table.keyParts).join('.');
      if (!rows.has(key)) rows.set(key, { key });
      const r = rows.get(key);
      if (r[col] === undefined) r[col] = v;
    }
  }
  const out = [];
  const rxOf = (r) => (table.rxFn ? table.rxFn(r.rx) : dbm(r.rx, table.invalid));
  // A make whose status codes are not written down: the codes of ONUs that report light are its "online" codes, and any other
  // code is offline. Learned afresh from each reading.
  const onlineCodes = new Set([...rows.values()].filter((r) => rxOf(r) != null && r.status !== undefined).map((r) => num(r.status)));
  for (const r of rows.values()) {
    const k = r.key.split('.');
    const rx = rxOf(r);
    const code = num(r.status);
    let status = table.statusMap?.[code] ?? null;
    if (!status && rx != null) status = 'online';
    if (!status && code != null && onlineCodes.size) status = onlineCodes.has(code) ? 'online' : 'offline';
    if (!status && r.rx !== undefined) status = 'offline';
    const portName = table.port?.(k, { slot: num(r.slot), pon: num(r.pon), onuid: num(r.onuid) })
      ?? (table.ifIndexed && ifDescr[k[0]] ? `${text(ifDescr[k[0]])}${k.length > 1 ? `:${k.slice(1).join('.')}` : ''}` : r.key);
    const dist = num(r.distance);
    out.push({
      key: r.key, port: String(portName).slice(0, 60), name: text(r.name)?.slice(0, 120) ?? null,
      mac: mac(r.mac), sn: r.sn != null ? serial(r.sn) : null, model: text(r.model)?.slice(0, 60) ?? null,
      status: status ?? 'unknown', statusCode: code,
      rx, tx: r.tx != null ? dbm(r.tx, table.invalid, true) : null,
      distance: dist != null && dist > 0 && dist < 60000 ? Math.round(dist) : null,
    });
  }
  return out;
}

/** Most EPON OLTs list each ONU as an interface ("EPON0/1:3", "gpon-onu_1/2/3:4", "ONU 0/1/5"). Up/down is ifOperStatus. */
export async function fromInterfaces(s, ifDescr) {
  const onuLike = /onu|:\d+\s*$|(epon|gpon|pon)\s*\d+\/\d+[:/.]\d+/i;
  const keys = Object.entries(ifDescr).filter(([, d]) => onuLike.test(String(text(d) ?? '')));
  if (!keys.length) return [];
  const oper = await walk(s, IF_OPER, 10000);
  const alias = await walk(s, IF_ALIAS, 10000);
  return keys.map(([k, d]) => ({
    key: `if.${k}`, port: String(text(d)).slice(0, 60), name: text(alias[k])?.slice(0, 120) ?? null, mac: null, sn: null, model: null,
    status: num(oper[k]) === 1 ? 'online' : num(oper[k]) === 2 ? 'offline' : 'unknown', statusCode: num(oper[k]),
    rx: null, tx: null, distance: null,
  }));
}

/** What the OLT answered, for fixing a make's tree against: identity, interfaces, and the first part of its own private tree. */
export async function sample(t) {
  const s = session(t);
  try {
    const id = await identify(t);
    const lines = [`# sysDescr: ${id.descr ?? ''}`, `# sysName: ${id.name ?? ''}`, `# sysObjectID: ${id.objectId}`, ''];
    const dump = (base, values) => { for (const [k, v] of Object.entries(values)) lines.push(`${base}.${k} = ${Buffer.isBuffer(v) ? (printable(v) ? JSON.stringify(v.toString('latin1')) : `0x${v.toString('hex')}`) : String(v)}`); };
    dump(IF_DESCR, await walk(s, IF_DESCR, 2000));
    if (id.enterprise) dump(V(id.enterprise), await walk(s, V(id.enterprise), 6000));
    // Each known ONU column of this make too, one by one: a whole-tree walk can stop early on some boxes, and these are the ones that matter.
    const p = ENTERPRISE[id.enterprise];
    if (p) {
      lines.push('', `# ${p} ONU columns`);
      for (const table of TABLES[p]) for (const [k, oid] of Object.entries(table.cols)) {
        const vals = await walk(s, oid, 600);
        lines.push(`# ${k}: ${Object.keys(vals).length} rows`);
        dump(oid, vals);
      }
    }
    return { identity: id, text: lines.join('\n').slice(0, 2_000_000) };
  } finally {
    s.close();
  }
}

// ── the stored side ──

async function target(o) {
  const secrets = await import('./secrets.js');
  const community = secrets.decrypt(o.snmp_community_enc);
  if (!community) throw bad('Set the OLT\'s SNMP community first.');
  if (o.snmp_via === 'router') {
    if (!o.r_host) throw bad('Pick the router in front of this OLT first.');
    if (!o.snmp_nat_port) throw bad('Open the path through the router first.');
    return { host: String(o.r_host).split('/')[0], port: o.snmp_nat_port, community, version: o.snmp_version };
  }
  if (!o.ip) throw bad('Give the OLT a management address first.');
  return { host: o.ip, port: o.snmp_port ?? 161, community, version: o.snmp_version };
}

const OLT_SQL = `
  select o.*, r.host as r_host, r.api_port as r_port, r.service_user as r_user, r.service_password_enc as r_pass
    from olts o left join routers r on r.id = o.router_id`;

async function oneOlt(tenantId, id) {
  if (String(id).startsWith('so:')) throw bad('SmartOLT reads this OLT itself.');
  const { rows: [o] } = await pool.query(`${OLT_SQL} where o.tenant_id=$1 and o.id=$2`, [tenantId, id]);
  if (!o) throw bad('No such OLT.', 404);
  return o;
}

/** Save the SNMP settings of one OLT. The community is kept encrypted and never sent back. */
export async function saveSettings(tenantId, id, b) {
  const o = await oneOlt(tenantId, id);
  const secrets = await import('./secrets.js');
  const enabled = Boolean(b?.enabled);
  const version = b?.version === '1' ? '1' : '2c';
  const via = b?.via === 'router' ? 'router' : 'direct';
  const port = b?.port === '' || b?.port == null ? null : Number(b.port);
  if (port != null && !(Number.isInteger(port) && port > 0 && port < 65536)) throw bad('The SNMP port should be a number from 1 to 65535.');
  let enc = o.snmp_community_enc;
  if (typeof b?.community === 'string' && b.community.trim()) {
    if (!secrets.configured()) throw bad('APP_SECRET_KEY is not set on the server, so the community cannot be stored.', 424);
    enc = secrets.encrypt(b.community.trim().slice(0, 100));
  }
  if (enabled && !enc) throw bad('Type the OLT\'s SNMP community (read-only is enough).');
  if (enabled && via === 'router' && !o.router_id) throw bad('Pick the router in front of this OLT first (edit the OLT).');
  await pool.query(
    `update olts set snmp_enabled=$3, snmp_version=$4, snmp_community_enc=$5, snmp_via=$6, snmp_port=$7 where tenant_id=$1 and id=$2`,
    [tenantId, id, enabled, version, enc, via, port]);
  // Its own column, added later: a database without it yet still saves everything else.
  if (b && 'matchMac' in b) {
    await pool.query('update olts set snmp_match_mac=$3 where tenant_id=$1 and id=$2', [tenantId, id, b.matchMac !== false])
      .catch((e) => { if (!/snmp_match_mac/.test(e.message)) throw e; });
  }
  return { ok: true };
}

const natComment = (id) => `vibelink olt ${id} (managed)`;

/**
 * On the MikroTik in front of the OLT: forward UDP <port> on its tunnel address to the OLT's SNMP, and masquerade that traffic so
 * the OLT answers the MikroTik rather than an address it has no route back to. Both rules carry one comment and are replaced as a
 * pair, so opening it again (say after the OLT's address changed) leaves no leftovers.
 */
export async function openPath(tenantId, id) {
  const o = await oneOlt(tenantId, id);
  if (!o.router_id || !o.r_user || !o.r_pass) throw bad('Pick the router in front of this OLT first, and make sure that router is set up in this system.');
  if (!o.ip) throw bad('Give the OLT its LAN address first.');
  let port = o.snmp_nat_port;
  if (!port) {
    const { rows } = await pool.query('select snmp_nat_port from olts where router_id=$1 and snmp_nat_port is not null', [o.router_id]);
    const taken = new Set(rows.map((r) => r.snmp_nat_port));
    port = 16161;
    while (taken.has(port)) port += 1;
  }
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  const host = String(o.r_host).split('/')[0];
  let conn;
  try {
    conn = await ros.connect({ host, port: o.r_port ?? 8728, user: o.r_user, password: secrets.decrypt(o.r_pass) });
    const rules = await conn.write('/ip/firewall/nat/print', []);
    for (const r of rules.filter((x) => x.comment === natComment(o.id))) await conn.write('/ip/firewall/nat/remove', [`=.id=${r['.id']}`]);
    const left = await conn.write('/ip/firewall/nat/print', []);
    const firstDst = left.find((x) => x.chain === 'dstnat');
    const firstSrc = left.find((x) => x.chain === 'srcnat');
    await conn.write('/ip/firewall/nat/add', [
      '=chain=dstnat', `=dst-address=${host}`, '=protocol=udp', `=dst-port=${port}`, '=action=dst-nat', `=to-addresses=${o.ip}`, '=to-ports=161',
      `=comment=${natComment(o.id)}`, ...(firstDst ? [`=place-before=${firstDst['.id']}`] : []),
    ]);
    await conn.write('/ip/firewall/nat/add', [
      '=chain=srcnat', `=dst-address=${o.ip}`, '=protocol=udp', '=dst-port=161', '=action=masquerade',
      `=comment=${natComment(o.id)}`, ...(firstSrc ? [`=place-before=${firstSrc['.id']}`] : []),
    ]);
  } catch (e) {
    if (e.httpStatus) throw e;
    throw bad(`The router could not be changed: ${e.message}`, 424);
  } finally {
    if (conn) ros.close(conn);
  }
  await pool.query(`update olts set snmp_nat_port=$2, snmp_via='router' where id=$1`, [o.id, port]);
  return { port, host };
}

/** Take the forward off the router again (the OLT is deleted, or moved off that router). Never fails the caller. */
export async function closePath(o) {
  if (!o?.r_user || !o?.r_pass || !o?.snmp_nat_port) return;
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  let conn;
  try {
    conn = await ros.connect({ host: String(o.r_host).split('/')[0], port: o.r_port ?? 8728, user: o.r_user, password: secrets.decrypt(o.r_pass) });
    const rules = await conn.write('/ip/firewall/nat/print', []);
    for (const r of rules.filter((x) => x.comment === natComment(o.id))) await conn.write('/ip/firewall/nat/remove', [`=.id=${r['.id']}`]);
  } catch (e) {
    console.warn('olt snmp: could not close path on router', o.router_id, '-', e.message);
  } finally {
    if (conn) ros.close(conn);
  }
}

/** "Test SNMP": who answers, what make's tree was used, how many ONUs, and a sample kept for download. */
export async function test(tenantId, id) {
  const o = await oneOlt(tenantId, id);
  const t = await target(o);
  const started = Date.now();
  const got = await readOnus(t, o.brand);
  const smp = await sample(t).catch(() => null);
  await pool.query(
    `update olts set snmp_sys=$2, snmp_profile=$3, snmp_sample=coalesce($4, snmp_sample), snmp_status='ok', snmp_error=null, snmp_at=now() where id=$1`,
    [o.id, [got.identity.name, got.identity.descr].filter(Boolean).join(' — ').slice(0, 300), got.profile, smp?.text ?? null]);
  await store(o, got.onus);
  return {
    identity: got.identity, profile: got.profile, onus: got.onus.length,
    online: got.onus.filter((x) => x.status === 'online').length,
    withLight: got.onus.filter((x) => x.rx != null).length, ms: Date.now() - started,
  };
}

export async function sampleText(tenantId, id) {
  const { rows: [r] } = await pool.query('select name, snmp_sample from olts where tenant_id=$1 and id=$2', [tenantId, id]);
  if (!r?.snmp_sample) throw bad('No sample yet: press Test SNMP first.', 404);
  return r;
}

/**
 * Save one reading: every ONU upserted; ONUs the OLT no longer lists are marked gone (and dropped after 30 days unless linked to a
 * client by hand); clients matched by serial, MAC or the ONU's name; a whole PON going dark at once is told to the owner.
 */
async function store(o, onus) {
  const { rows: before } = await pool.query('select onu_key, port, status from olt_onus where olt_id=$1', [o.id]);
  const was = new Map(before.map((r) => [r.onu_key, r]));
  for (const u of onus) {
    await pool.query(
      `insert into olt_onus (tenant_id, olt_id, onu_key, port, name, mac, sn, model, status, status_code, rx_dbm, tx_dbm, distance_m, seen_at, changed_at, updated_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, now(), now(), now())
       on conflict (olt_id, onu_key) do update set port=excluded.port, name=excluded.name, mac=coalesce(excluded.mac, olt_onus.mac),
         sn=coalesce(excluded.sn, olt_onus.sn), model=coalesce(excluded.model, olt_onus.model), status=excluded.status,
         status_code=excluded.status_code, rx_dbm=excluded.rx_dbm, tx_dbm=excluded.tx_dbm,
         distance_m=coalesce(excluded.distance_m, olt_onus.distance_m), seen_at=now(), updated_at=now(),
         changed_at = case when olt_onus.status is distinct from excluded.status then now() else olt_onus.changed_at end`,
      [o.tenant_id, o.id, u.key, u.port, u.name, u.mac, u.sn, u.model, u.status, u.statusCode, u.rx, u.tx, u.distance]);
  }
  if (onus.length) {
    const keys = onus.map((u) => u.key);
    await pool.query(
      `update olt_onus set status='gone', changed_at=case when status<>'gone' then now() else changed_at end
        where olt_id=$1 and not (onu_key = any($2))`, [o.id, keys]);
    await pool.query(
      `delete from olt_onus where olt_id=$1 and status='gone' and seen_at < now() - interval '30 days' and link_source is distinct from 'manual'`, [o.id]);
  }
  await autoLink(o);
  // Then by the client's router MAC, and the client's OLT and port follow again for any matched here.
  if (await macLink(o).catch((e) => { console.warn('olt snmp maclink', e.message); return 0; })) await autoLink(o);
  await ponAlerts(o, was, onus);
}

/** A client whose ONU serial / TR-069 serial matches, or whose login or account number is the ONU's name (the usual practice). */
async function autoLink(o) {
  await pool.query(
    `with m as (
       select u.id as onu_id,
              (select s.id from subscribers s
                where s.tenant_id = u.tenant_id and (
                      (u.sn is not null and (upper(s.onu_sn) = u.sn or upper(s.tr069_serial) = u.sn))
                   or (u.name is not null and length(u.name) >= 3 and (lower(s.pppoe_user) = lower(u.name) or lower(s.account_code) = lower(u.name))))
                order by (upper(s.onu_sn) = u.sn) desc nulls last limit 1) as sid
         from olt_onus u
        where u.olt_id = $1 and u.subscriber_id is null and u.link_source is null)
     update olt_onus u set subscriber_id = m.sid, link_source = 'auto' from m where m.onu_id = u.id and m.sid is not null`, [o.id]).catch((e) => console.warn('olt snmp autolink', e.message));
  // The client's OLT and port follow their ONU.
  await pool.query(
    `update subscribers s set olt_id = u.olt_id, olt_port = u.port
       from olt_onus u where u.olt_id=$1 and u.subscriber_id = s.id and u.status <> 'gone'
        and (s.olt_id is distinct from u.olt_id or s.olt_port is distinct from u.port)`, [o.id]);
}

/**
 * Match ONUs to clients by MAC: the ONU's MAC as the OLT reports it against the MAC each PPPoE client last dialled from (RADIUS
 * Calling-Station-Id). An ONU that dials PPPoE itself (router mode) dials from its own MAC, or one a few numbers above or below it (its
 * WAN port), so an exact match wins, and otherwise one that differs only in the last byte by up to 4. Only when exactly one client
 * fits, only for ONUs not linked yet, and never a client who already has an ONU. Switched off per OLT in its SNMP settings.
 */
async function macLink(o) {
  if (o.snmp_match_mac === false) return 0;
  const { rows: onus } = await pool.query(
    `select id, mac from olt_onus where olt_id=$1 and subscriber_id is null and link_source is null and mac is not null and status <> 'gone'`, [o.id]);
  if (!onus.length) return 0;
  const { rows: seen } = await pool.query(
    `select distinct on (s.id) s.id, lower(regexp_replace(r.callingstationid, '[^0-9a-fA-F]', '', 'g')) as hex
       from subscribers s
       join radacct r on r.username = s.pppoe_user
      where s.tenant_id = $1 and s.pppoe_user is not null and coalesce(r.callingstationid, '') <> ''
        and r.acctstarttime > now() - interval '60 days'
        and r.nasipaddress in (select host from routers where tenant_id = $1)
        and not exists (select 1 from olt_onus x where x.subscriber_id = s.id and x.status <> 'gone')
      order by s.id, r.acctstarttime desc`, [o.tenant_id]);
  let linked = 0;
  for (const m of macMatches(onus, seen)) {
    const { rowCount } = await pool.query(
      `update olt_onus set subscriber_id=$2, link_source=$3 where id=$1 and subscriber_id is null and link_source is null`, [m.onuId, m.sid, m.how]);
    linked += rowCount;
  }
  return linked;
}

/** ONUs [{ id, mac }] against clients [{ id, hex }]: which ONU goes to which client, and how ('mac' exact, 'mac-near' within 4). */
export function macMatches(onus, seen) {
  const exact = new Map();
  const near = new Map();
  for (const r of seen) {
    const hex = String(r.hex ?? '').toLowerCase().replace(/[^0-9a-f]/g, '');
    if (hex.length !== 12) continue;
    exact.set(hex, [...(exact.get(hex) ?? []), r.id]);
    const k = hex.slice(0, 10);
    near.set(k, [...(near.get(k) ?? []), { id: r.id, last: parseInt(hex.slice(10), 16) }]);
  }
  const used = new Set();
  const out = [];
  // Exact matches first, so a near match can never take a client that an exact one needs.
  const pending = [];
  for (const u of onus) {
    const hex = String(u.mac ?? '').toLowerCase().replace(/[^0-9a-f]/g, '');
    if (hex.length !== 12) continue;
    const e = [...new Set(exact.get(hex) ?? [])];
    if (e.length === 1 && !used.has(e[0])) { used.add(e[0]); out.push({ onuId: u.id, sid: e[0], how: 'mac' }); }
    else if (!e.length) pending.push({ u, hex });
  }
  for (const { u, hex } of pending) {
    const last = parseInt(hex.slice(10), 16);
    const c = [...new Set((near.get(hex.slice(0, 10)) ?? []).filter((x) => x.last !== last && Math.abs(x.last - last) <= 4).map((x) => x.id))];
    if (c.length === 1 && !used.has(c[0])) { used.add(c[0]); out.push({ onuId: u.id, sid: c[0], how: 'mac-near' }); }
  }
  return out;
}

async function ponAlerts(o, was, onus) {
  const dropped = new Map();
  for (const u of onus) {
    const prev = was.get(u.key);
    if (prev?.status === 'online' && u.status === 'offline') {
      const pon = String(u.port).replace(/[:.]\d+$/, '');
      dropped.set(pon, (dropped.get(pon) ?? 0) + 1);
    }
  }
  const big = [...dropped].filter(([, n]) => n >= 5);
  if (!big.length) return;
  const { notifyOwner } = await import('./jobs.js');
  const what = big.map(([pon, n]) => `${n} ONUs on ${pon}`).join(', ');
  await notifyOwner(o.tenant_id, `OLT ${o.name}: ${what} went offline at the same time. Likely a fibre cut or splitter fault.`, { url: '/olts' }).catch(() => {});
}

/**
 * Every 2 minutes: every OLT with SNMP on, for every ISP with the ONU read on. One OLT failing does not stop the rest. A slow OLT can make
 * one round take longer than 2 minutes, so a round that is still going is left to finish rather than started twice.
 */
let polling = false;
export async function pollAll() {
  if (polling) return { skipped: 'the previous read is still running' };
  polling = true;
  try { return await pollRound(); } finally { polling = false; }
}
async function pollRound() {
  const { rows } = await pool.query(`${OLT_SQL} where o.snmp_enabled and o.tenant_id in (${enabledTenants})`, ['oltSnmp']);
  let ok = 0;
  for (const o of rows) {
    try {
      const got = await readOnus(await target(o), o.brand);
      await pool.query(`update olts set snmp_status='ok', snmp_error=null, snmp_at=now(), snmp_profile=$2 where id=$1`, [o.id, got.profile]);
      await store(o, got.onus);
      ok += 1;
    } catch (e) {
      await pool.query(`update olts set snmp_status='error', snmp_error=$2, snmp_at=now() where id=$1`, [o.id, String(e.message).slice(0, 300)]);
    }
  }
  return { olts: rows.length, ok };
}

/** The ONUs of one OLT, with the client each one is linked to. */
export async function onus(tenantId, id) {
  const { rows } = await pool.query(
    `select u.id, u.onu_key, u.port, u.name, u.mac, u.sn, u.model, u.status, u.status_code, u.rx_dbm, u.tx_dbm, u.distance_m,
            u.seen_at, u.changed_at, u.link_source, s.id as subscriber_id, s.name as subscriber_name, s.account_code
       from olt_onus u left join subscribers s on s.id = u.subscriber_id
      where u.tenant_id=$1 and u.olt_id=$2
      order by u.port`, [tenantId, id]);
  return rows;
}

/** Link an ONU to a client by hand (or unlink it); a hand link is never overwritten by the automatic one. */
export async function linkOnu(tenantId, onuId, subscriberId) {
  if (subscriberId) {
    const { rows: [s] } = await pool.query('select 1 from subscribers where id=$1 and tenant_id=$2', [subscriberId, tenantId]);
    if (!s) throw bad('No such client.');
  }
  const { rows: [u] } = await pool.query(
    `update olt_onus set subscriber_id=$3, link_source=$4 where tenant_id=$1 and id=$2 returning olt_id, port`,
    [tenantId, onuId, subscriberId || null, subscriberId ? 'manual' : 'manual-none']);
  if (!u) throw bad('No such ONU.', 404);
  if (subscriberId) await pool.query('update subscribers set olt_id=$3, olt_port=$4 where tenant_id=$1 and id=$2', [tenantId, subscriberId, u.olt_id, u.port]);
}

/** A client's ONU as their OLT sees it, for their page. */
export async function forSubscriber(tenantId, subscriberId) {
  const { rows: [u] } = await pool.query(
    `select u.port, u.name, u.mac, u.sn, u.status, u.rx_dbm, u.tx_dbm, u.distance_m, u.seen_at, u.changed_at, o.name as olt_name
       from olt_onus u join olts o on o.id = u.olt_id
      where u.tenant_id=$1 and u.subscriber_id=$2 order by u.seen_at desc limit 1`, [tenantId, subscriberId]);
  return u ?? null;
}
