import { pool, enabledTenants } from './db.js';

/**
 * The make (and model, where known) of each PPPoE client's own router: Tenda, TP-Link, Huawei, ZTE, V-SOL…
 *
 * Staff can type it in on the client's page; until they do, it is worked out:
 *   1. from the client's TR-069 device, which reports its own maker and model (the surest);
 *   2. from the MAC address their PPPoE session dials from: the first half of every MAC is registered to its maker
 *      (router-ouis.js). That gives the make only, not the model.
 * Something typed in by hand is never overwritten (cpe_source = 'manual').
 */

const KNOWN = [
  [/huawei/i, 'Huawei'], [/zte|zxhn/i, 'ZTE'], [/tp-?link/i, 'TP-Link'], [/tenda/i, 'Tenda'], [/v-?sol/i, 'V-SOL'],
  [/c-?data/i, 'C-Data'], [/fiberhome/i, 'FiberHome'], [/nokia|alcatel/i, 'Nokia'], [/mikrotik|routerboard/i, 'MikroTik'],
  [/ubiquiti|ubnt/i, 'Ubiquiti'], [/mercusys/i, 'Mercusys'], [/netis/i, 'Netis'], [/d-?link/i, 'D-Link'], [/cambium/i, 'Cambium'],
  [/totolink/i, 'TOTOLINK'], [/xiaomi/i, 'Xiaomi'], [/syrotech/i, 'Syrotech'], [/hsgq/i, 'HSGQ'], [/bdcom/i, 'BDCOM'],
  [/netgear/i, 'Netgear'], [/asus/i, 'ASUS'], [/linksys/i, 'Linksys'], [/cudy/i, 'Cudy'], [/comfast/i, 'Comfast'],
];

/** A maker's name as people say it: "Huawei Technologies Co., Ltd" → "Huawei". */
export function brandName(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  for (const [re, name] of KNOWN) if (re.test(s)) return name;
  return s.replace(/\b(co\.?,?|ltd\.?|inc\.?|corp(oration)?\.?|technolog(y|ies)|limited|communication(s)?|electronics?)\b/gi, '')
    .replace(/[,.\s]+$/g, '').replace(/\s{2,}/g, ' ').trim().slice(0, 40) || null;
}

export async function setManual(tenantId, subscriberId, { brand, model }) {
  const b = String(brand ?? '').trim().slice(0, 40) || null;
  const m = String(model ?? '').trim().slice(0, 60) || null;
  // Cleared by hand: let detection fill it again.
  const { rowCount } = await pool.query(
    'update subscribers set cpe_brand=$3, cpe_model=$4, cpe_source=$5 where tenant_id=$1 and id=$2',
    [tenantId, subscriberId, b, b ? m : null, b ? 'manual' : null]);
  if (!rowCount) throw Object.assign(new Error('No such client.'), { httpStatus: 404 });
  return { brand: b, model: b ? m : null, source: b ? 'manual' : null };
}

/** Fill in every client whose router has not been typed in by hand. Hourly. */
export async function detectAll() {
  // 1. TR-069: the device says who made it.
  const { rowCount: fromTr069 } = await pool.query(
    `update subscribers s
        set cpe_brand = d.manufacturer, cpe_model = coalesce(nullif(d.model_name, ''), nullif(d.product_class, '')), cpe_source = 'tr069'
       from tr069_devices d
      where d.subscriber_id = s.id and d.tenant_id = s.tenant_id and nullif(d.manufacturer, '') is not null
        and coalesce(s.cpe_source, '') <> 'manual'
        and s.tenant_id in (${enabledTenants})
        and (s.cpe_source is distinct from 'tr069' or s.cpe_brand is distinct from d.manufacturer)`, ['cpeBrands']);
  // Tidy the maker names TR-069 reported as-is.
  const { rows: raw } = await pool.query(
    "select id, cpe_brand from subscribers where cpe_source = 'tr069' and cpe_brand is not null");
  for (const r of raw) {
    const nice = brandName(r.cpe_brand);
    if (nice && nice !== r.cpe_brand) await pool.query('update subscribers set cpe_brand=$2 where id=$1', [r.id, nice]);
  }

  // 2. The MAC their PPPoE session comes from.
  const { makerOf } = await import('./router-ouis.js');
  const { rows } = await pool.query(
    `select s.id, s.cpe_brand, a.callingstationid as mac
       from subscribers s
       join lateral (
         select callingstationid from radacct
          where username = s.pppoe_user and nullif(callingstationid, '') is not null
          order by acctstarttime desc limit 1
       ) a on true
      where s.pppoe_user is not null and (s.cpe_source is null or s.cpe_source = 'mac')
        and s.tenant_id in (${enabledTenants})
      limit 5000`, ['cpeBrands']);
  let fromMac = 0;
  for (const r of rows) {
    const maker = brandName(makerOf(r.mac));
    if (!maker || maker === r.cpe_brand) continue;
    await pool.query("update subscribers set cpe_brand=$2, cpe_model=null, cpe_source='mac' where id=$1", [r.id, maker]);
    fromMac += 1;
  }
  return { fromTr069, fromMac };
}

/** How many clients are on each make, for the Clients screen filter. */
export async function summary(tenantId) {
  const { rows } = await pool.query(
    `select coalesce(cpe_brand, 'Unknown') as brand, count(*)::int as clients
       from subscribers where tenant_id=$1 and service='pppoe' group by 1 order by 2 desc`, [tenantId]);
  return rows;
}
