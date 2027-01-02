import net from 'node:net';
import { pool, enabledTenants } from './db.js';

/**
 * OLTs of any make, kept by hand beside SmartOLT: V-SOL, Huawei, ZTE, C-Data, HSGQ, BDCOM and the rest.
 *
 * An OLT here is a record of the box (make, model, address, PON type and ports, where it is) plus the clients it feeds, and a
 * watch on whether it answers. Most OLTs sit on the ISP's own LAN behind a MikroTik that this system already reaches, so the
 * check is that MikroTik pinging the OLT, the same way a technician would; an OLT on no router is tried from this server
 * instead, on its web port. It goes down after two checks in a row with no answer (10 minutes), and the owner is told once, then
 * again when it answers.
 *
 * ONUs and their light levels are read straight from the OLT over SNMP when that is switched on for it: see olt-snmp.js.
 */

export const BRANDS = {
  vsol: 'V-SOL', huawei: 'Huawei', zte: 'ZTE', cdata: 'C-Data', hsgq: 'HSGQ', hioso: 'HiOSO', bdcom: 'BDCOM', fiberhome: 'FiberHome',
  syrotech: 'Syrotech', nokia: 'Nokia', tplink: 'TP-Link', ubiquiti: 'Ubiquiti UFiber', raisecom: 'Raisecom', other: 'Other',
};
const PON_TYPES = ['gpon', 'epon', 'xgspon', 'xpon'];
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

const bad = (msg, code = 400) => Object.assign(new Error(msg), { httpStatus: code });

export async function list(tenantId) {
  const { rows } = await pool.query(
    `select o.*, r.name as router_name,
            (select count(*)::int from subscribers s where s.tenant_id = o.tenant_id and s.olt_id = o.id) as clients,
            (select count(*)::int from olt_onus u where u.olt_id = o.id and u.status <> 'gone') as snmp_onus,
            (select count(*)::int from olt_onus u where u.olt_id = o.id and u.status = 'online') as snmp_online,
            (select count(*)::int from olt_onus u where u.olt_id = o.id and u.status = 'online' and u.rx_dbm < -27) as snmp_weak
       from olts o left join routers r on r.id = o.router_id
      where o.tenant_id=$1 order by o.name`, [tenantId]).catch(async (e) => {
      // The SNMP columns are not there until their SQL is run: the list still works without them.
      if (!/olt_onus/.test(e.message)) throw e;
      return pool.query(`select o.*, r.name as router_name,
            (select count(*)::int from subscribers s where s.tenant_id = o.tenant_id and s.olt_id = o.id) as clients
       from olts o left join routers r on r.id = o.router_id where o.tenant_id=$1 order by o.name`, [tenantId]);
    });
  // The community is a password: only whether one is set leaves the server, never the sample (it can be large).
  const own = rows.map(({ snmp_community_enc: enc, snmp_sample: smp, ...o }) => ({
    ...o, source: 'own', brand_name: BRANDS[o.brand] ?? o.brand, snmp_has_community: Boolean(enc), snmp_has_sample: Boolean(smp),
  }));
  return [...own, ...(await smartoltOlts(tenantId))].sort((a, b) => String(a.name ?? '').localeCompare(String(b.name ?? '')));
}

/** The make, from SmartOLT's hardware text ("Huawei MA5608T", "ZTE-C320", "V1600G"…). */
function makeOf(hardware) {
  const h = String(hardware ?? '');
  const hit = [[/huawei|ma56|ma58|ea5800/i, 'huawei'], [/zte|c3[0-9]{2}|c6[0-9]{2}/i, 'zte'], [/v-?sol|v16|v18|v2[0-9]{3}/i, 'vsol'],
    [/c-?data|fd1[0-9]{3}/i, 'cdata'], [/hsgq/i, 'hsgq'], [/hioso|ha73\d\d/i, 'hioso'], [/bdcom/i, 'bdcom'], [/fiberhome|an5516|an6000/i, 'fiberhome'], [/nokia/i, 'nokia']]
    .find(([re]) => re.test(h));
  return hit ? hit[1] : null;
}

/**
 * The OLTs SmartOLT manages, in the same list, so every OLT is in one place. Their status comes from their ONUs (SmartOLT
 * reports those every few minutes): up while any ONU on it is online, down when every one of them is off. They are changed in
 * SmartOLT itself, not here. An ISP without SmartOLT, or a database without its tables, simply has none.
 */
async function smartoltOlts(tenantId) {
  const { rows } = await pool.query(
    `select o.olt_id, o.name, o.ip, o.hardware, o.updated_at,
            count(u.*)::int as onus,
            count(u.*) filter (where u.status = 'online')::int as onus_online,
            count(distinct u.subscriber_id)::int as clients,
            max(u.seen_at) as seen_at
       from smartolt_olts o
       join smartolt_config c on c.tenant_id = o.tenant_id and c.enabled
       left join smartolt_onus u on u.tenant_id = o.tenant_id and u.olt_id = o.olt_id
      where o.tenant_id = $1
      group by o.olt_id, o.name, o.ip, o.hardware, o.updated_at`, [tenantId]).catch(() => ({ rows: [] }));
  return rows.map((o) => {
    const brand = makeOf(o.hardware);
    return {
      id: `so:${o.olt_id}`, source: 'smartolt', name: o.name ?? `SmartOLT ${o.olt_id}`, ip: o.ip,
      brand, brand_name: brand ? BRANDS[brand] : 'Other', model: o.hardware,
      clients: o.clients, onus: o.onus, onus_online: o.onus_online,
      status: !o.onus ? 'unknown' : o.onus_online > 0 ? 'up' : 'down',
      checked_at: o.seen_at ?? o.updated_at,
    };
  });
}

async function clean(tenantId, b) {
  const name = String(b?.name ?? '').trim().slice(0, 80);
  if (!name) throw bad('Give the OLT a name.');
  const brand = String(b?.brand ?? '').toLowerCase();
  if (!BRANDS[brand]) throw bad('Pick the make of the OLT.');
  const ip = String(b?.ip ?? '').trim();
  if (ip && !IPV4.test(ip)) throw bad('The management address should look like 192.168.1.100.');
  const webPort = b?.webPort === '' || b?.webPort == null ? null : Number(b.webPort);
  if (webPort != null && !(Number.isInteger(webPort) && webPort > 0 && webPort < 65536)) throw bad('The port should be a number from 1 to 65535.');
  const ponType = b?.ponType ? String(b.ponType).toLowerCase() : null;
  if (ponType && !PON_TYPES.includes(ponType)) throw bad('PON type should be GPON, EPON, XGS-PON or XPON.');
  const ponPorts = b?.ponPorts === '' || b?.ponPorts == null ? null : Number(b.ponPorts);
  if (ponPorts != null && !(Number.isInteger(ponPorts) && ponPorts > 0 && ponPorts <= 128)) throw bad('PON ports should be a number from 1 to 128.');
  let routerId = b?.routerId || null;
  if (routerId) {
    const { rows: [r] } = await pool.query('select 1 from routers where id=$1 and tenant_id=$2', [routerId, tenantId]);
    if (!r) routerId = null;
  }
  return {
    name, brand, ip: ip || null, webPort, ponType, ponPorts, routerId,
    model: String(b?.model ?? '').trim().slice(0, 60) || null,
    location: String(b?.location ?? '').trim().slice(0, 160) || null,
    notes: String(b?.notes ?? '').trim().slice(0, 1000) || null,
  };
}

export async function create(tenantId, body) {
  const o = await clean(tenantId, body);
  const { rows: [row] } = await pool.query(
    `insert into olts (tenant_id, name, brand, model, ip, web_port, pon_type, pon_ports, router_id, location, notes)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id`,
    [tenantId, o.name, o.brand, o.model, o.ip, o.webPort, o.ponType, o.ponPorts, o.routerId, o.location, o.notes]);
  return row;
}

export async function update(tenantId, id, body) {
  if (String(id).startsWith('so:')) throw bad('Change this OLT in SmartOLT itself.');
  const o = await clean(tenantId, body);
  const { rows: [old] } = await pool.query(
    `select o.*, r.host as r_host, r.api_port as r_port, r.service_user as r_user, r.service_password_enc as r_pass
       from olts o left join routers r on r.id = o.router_id where o.tenant_id=$1 and o.id=$2`, [tenantId, id]);
  const { rows: [row] } = await pool.query(
    `update olts set name=$3, brand=$4, model=$5, ip=$6, web_port=$7, pon_type=$8, pon_ports=$9, router_id=$10, location=$11, notes=$12,
            status = case when ip is distinct from $6 or router_id is distinct from $10 then 'unknown' else status end
      where tenant_id=$1 and id=$2 returning id`,
    [tenantId, id, o.name, o.brand, o.model, o.ip, o.webPort, o.ponType, o.ponPorts, o.routerId, o.location, o.notes]);
  if (!row) throw bad('No such OLT.', 404);
  // An SNMP forward on the router follows the OLT: moved to another router, the old one's is taken off; a new address, re-pointed.
  if (old?.snmp_nat_port && (old.router_id !== o.routerId || old.ip !== o.ip)) {
    const snmpMod = await import('./olt-snmp.js');
    await snmpMod.closePath(old);
    if (old.router_id !== o.routerId) await pool.query('update olts set snmp_nat_port=null where id=$1', [id]);
    else if (o.ip) await snmpMod.openPath(tenantId, id).catch((e) => console.warn('olt snmp: re-point failed', e.message));
  }
  return row;
}

export async function remove(tenantId, id) {
  if (String(id).startsWith('so:')) throw bad('This OLT comes from SmartOLT: remove it there.');
  const { rows: [old] } = await pool.query(
    `select o.*, r.host as r_host, r.api_port as r_port, r.service_user as r_user, r.service_password_enc as r_pass
       from olts o left join routers r on r.id = o.router_id where o.tenant_id=$1 and o.id=$2`, [tenantId, id]);
  if (old?.snmp_nat_port) await (await import('./olt-snmp.js')).closePath(old);
  const { rowCount } = await pool.query('delete from olts where tenant_id=$1 and id=$2', [tenantId, id]);
  if (!rowCount) throw bad('No such OLT.', 404);
}

/** The clients an OLT feeds, with their PON port. */
export async function clients(tenantId, id) {
  // A SmartOLT OLT: the clients linked to its ONUs, with board/port as SmartOLT names them.
  if (String(id).startsWith('so:')) {
    const { rows } = await pool.query(
      `select s.id, s.name, s.account_code, s.status, concat_ws('/', u.board, u.port) as olt_port, u.sn as onu_sn
         from smartolt_onus u join subscribers s on s.id = u.subscriber_id
        where u.tenant_id=$1 and u.olt_id=$2 order by u.board, u.port, s.name`, [tenantId, String(id).slice(3)]);
    return rows;
  }
  const { rows } = await pool.query(
    `select id, name, account_code, status, olt_port, onu_sn from subscribers
      where tenant_id=$1 and olt_id=$2 order by olt_port nulls last, name`, [tenantId, id]);
  return rows;
}

/** Put a client on an OLT (and PON port), or take them off one. */
export async function setClientOlt(tenantId, subscriberId, { oltId, port }) {
  if (String(oltId ?? '').startsWith('so:')) throw bad('A SmartOLT OLT is linked through the client\'s ONU, on the SmartOLT page.');
  let olt = oltId || null;
  if (olt) {
    const { rows: [o] } = await pool.query('select 1 from olts where id=$1 and tenant_id=$2', [olt, tenantId]);
    if (!o) throw bad('No such OLT.');
  }
  const { rowCount } = await pool.query(
    'update subscribers set olt_id=$3, olt_port=$4 where tenant_id=$1 and id=$2',
    [tenantId, subscriberId, olt, olt ? (String(port ?? '').trim().slice(0, 30) || null) : null]);
  if (!rowCount) throw bad('No such client.', 404);
}

/** From this server, straight to the OLT's web port: for an OLT with no router in front of it. */
function tcpCheck(ip, port) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const s = net.connect({ host: ip, port, timeout: 3000 });
    const done = (ok) => { s.destroy(); resolve(ok ? { up: true, ms: Date.now() - t0 } : { up: false, ms: null }); };
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false));
    s.once('error', () => done(false));
  });
}

async function record(o, result, notifyOwner) {
  if (result.up) {
    await pool.query(
      `update olts set status='up', latency_ms=$2, checked_at=now(), down_since=null, down_alerted=false where id=$1`, [o.id, result.ms]);
    if (o.down_alerted) await notifyOwner(o.tenant_id, `OLT ${o.name} is answering again.`, { url: '/olts' }).catch(() => {});
    return 'up';
  }
  const { rows: [row] } = await pool.query(
    `update olts set status='down', latency_ms=null, checked_at=now(), down_since=coalesce(down_since, now()) where id=$1
     returning down_since, down_alerted`, [o.id]);
  // Two checks in a row (about 10 minutes) before anyone is woken up.
  if (row && !row.down_alerted && Date.now() - new Date(row.down_since).getTime() >= 9 * 60000) {
    await pool.query('update olts set down_alerted=true where id=$1', [o.id]);
    await notifyOwner(o.tenant_id, `OLT ${o.name}${o.ip ? ` (${o.ip})` : ''} is not answering. Every client on it may be offline.`, { url: '/olts' }).catch(() => {});
  }
  return 'down';
}

/** Check a set of OLTs: grouped by the router in front of them, so each router is logged in to once. */
async function checkRows(rows) {
  if (!rows.length) return [];
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  const { notifyOwner } = await import('./jobs.js');
  const byRouter = new Map();
  for (const o of rows) {
    const k = o.router_id && o.r_user && o.r_pass ? o.router_id : '';
    if (!byRouter.has(k)) byRouter.set(k, []);
    byRouter.get(k).push(o);
  }
  const out = [];
  for (const [routerId, olts] of byRouter) {
    if (!routerId) {
      for (const o of olts) out.push({ id: o.id, status: await record(o, await tcpCheck(o.ip, o.web_port ?? 80), notifyOwner) });
      continue;
    }
    let conn;
    try {
      const r = olts[0];
      const password = secrets.decrypt(r.r_pass);
      conn = await ros.connect({ host: String(r.r_host).split('/')[0], port: r.r_port ?? 8728, user: r.r_user, password });
      for (const o of olts) {
        const p = await ros.pingHost(conn, o.ip, 3).catch(() => ({ received: 0 }));
        out.push({ id: o.id, status: await record(o, { up: p.received > 0, ms: p.avgMs ?? null }, notifyOwner) });
      }
    } catch (e) {
      // The router itself could not be reached: that says nothing about the OLT, so leave it as it was.
      console.warn('olt check: router', routerId, '-', e.message);
      for (const o of olts) out.push({ id: o.id, status: 'unknown', error: 'The router in front of it could not be reached.' });
    } finally {
      if (conn) ros.close(conn);
    }
  }
  return out;
}

const CHECK_SQL = `
  select o.*, r.host as r_host, r.api_port as r_port, r.service_user as r_user, r.service_password_enc as r_pass
    from olts o left join routers r on r.id = o.router_id
   where o.ip is not null`;

/** Every 5 minutes, for every ISP with the job on. */
export async function checkAll() {
  const { rows } = await pool.query(`${CHECK_SQL} and o.tenant_id in (${enabledTenants})`, ['oltCheck']);
  return checkRows(rows);
}

/** "Check now" on one OLT. */
export async function checkOne(tenantId, id) {
  if (String(id).startsWith('so:')) throw bad('SmartOLT checks this OLT itself.');
  const { rows } = await pool.query(`${CHECK_SQL} and o.tenant_id=$1 and o.id=$2`, [tenantId, id]);
  if (!rows.length) throw bad('Give the OLT a management address first.');
  const [r] = await checkRows(rows);
  return r;
}
