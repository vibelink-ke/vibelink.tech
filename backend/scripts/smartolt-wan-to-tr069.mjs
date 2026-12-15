#!/usr/bin/env node
/**
 * Change the "Config method" of each ONU's PPPoE WAN from OMCI to TR069 (SmartOLT > ONU > Configure > WAN setup mode > PPPoE). The PPPoE login comes from the
 * client linked to the ONU in our database, and is sent with SmartOLT's POST /onu/set_onu_wan_mode_pppoe/<id> and configuration_method=TR069.
 * ONUs with no linked client or no PPPoE login (bridged ones, hotspots, offices on DHCP) are left alone.
 *
 * WARNING: with TR069 the ONU's WAN is configured by the ACS (GenieACS), not by the OLT. An ONU that cannot reach the ACS will lose its PPPoE login and
 * its customer will have no internet until it can. Try ONE ONU that already shows in GenieACS first.
 *
 *   node scripts/smartolt-wan-to-tr069.mjs --tenant=NAME                          what it would do (changes nothing)
 *   node scripts/smartolt-wan-to-tr069.mjs --tenant=NAME --apply --limit=1 --online   one ONU
 *   node scripts/smartolt-wan-to-tr069.mjs --tenant=NAME --apply --online             all the rest
 *   node scripts/smartolt-wan-to-tr069.mjs --tenant=NAME --apply --sn=HWTC12345678    one ONU by serial number
 *   --name=TEXT   only ONUs whose name contains TEXT
 *   --include-bridges   also ONUs named bridge/hotspot (skipped by default: a site router behind a bridged ONU dials its own PPPoE, and this would make the ONU dial it too)
 *   --olt=ID   only this OLT     --limit=N   stop after N     --online   only ONUs online now
 * Stops by itself after 5 refusals in a row. Safe to re-run.
 */
import axios from 'axios';
import { pool } from '../src/db.js';
import * as secrets from '../src/secrets.js';

const arg = (k) => process.argv.slice(2).find((a) => a === `--${k}` || a.startsWith(`--${k}=`))?.split('=').slice(1).join('=') ?? null;
const has = (k) => process.argv.slice(2).some((a) => a === `--${k}` || a.startsWith(`--${k}=`));
const apply = has('apply');
const limit = Number(arg('limit')) || Infinity;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OK = /^[A-Za-z0-9]{1,64}$/;

const tenantName = arg('tenant');
if (!tenantName) { console.error('Say which ISP: --tenant=<their portal name, the part before .vibelink.tech>'); process.exit(1); }
const { rows: [cfg] } = await pool.query(
  'select c.* from smartolt_config c join tenants t on t.id = c.tenant_id where lower(t.subdomain) = lower($1) and c.api_key_enc is not null', [tenantName]);
if (!cfg) { console.error(`SmartOLT is not connected for ${tenantName}.`); process.exit(1); }
const apiKey = secrets.decrypt(cfg.api_key_enc);

const where = ['o.tenant_id=$1', 's.pppoe_user is not null', 's.pppoe_pass is not null'];
const vals = [cfg.tenant_id];
if (arg('olt')) { vals.push(String(arg('olt'))); where.push(`o.olt_id::text=$${vals.length}`); }
if (arg('sn')) { vals.push(String(arg('sn'))); where.push(`upper(o.sn)=upper($${vals.length})`); }
if (arg('name')) { vals.push('%' + String(arg('name')) + '%'); where.push(`o.name ilike $${vals.length}`); }
if (!has('include-bridges')) where.push("o.name !~* '(bridge|hotspot)'");
if (has('online')) where.push("o.status='online'");
const { rows: all } = await pool.query(
  `select o.external_id, o.name, o.sn, o.olt_name, o.status, s.pppoe_user, s.pppoe_pass
     from smartolt_onus o join subscribers s on s.id = o.subscriber_id
    where ${where.join(' and ')} order by o.olt_name, o.name`, vals);
const onus = all.filter((o) => OK.test(o.pppoe_user) && OK.test(String(o.pppoe_pass)));
console.log(`${onus.length} ONUs with a linked PPPoE client (${all.length - onus.length} skipped: login has characters SmartOLT does not accept); ${apply ? 'APPLYING' : 'dry run, nothing will be changed'}`);
if (!apply) {
  for (const o of onus.slice(0, 40)) console.log(`  would switch ${o.name || o.sn} (${o.pppoe_user}, ${o.status})`);
  if (onus.length > 40) console.log(`  ... and ${onus.length - 40} more`);
  console.log('Run again with --apply --limit=1 for a first test.');
  await pool.end();
  process.exit(0);
}

let done = 0, failed = 0, refusals = 0;
for (let i = 0; i < onus.length && done + failed < limit; i += 1) {
  const o = onus[i];
  const res = await axios({
    method: 'POST',
    url: `https://${cfg.subdomain}.smartolt.com/api/onu/set_onu_wan_mode_pppoe/${encodeURIComponent(o.external_id)}`,
    data: new URLSearchParams({ username: o.pppoe_user, password: o.pppoe_pass, configuration_method: 'TR069', ip_protocol: 'ipv4' }).toString(),
    headers: { 'X-Token': apiKey, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    timeout: 45000,
    validateStatus: () => true,
  }).catch((e) => ({ status: 0, data: { error: e.message } }));
  const said = typeof res.data === 'object' && res.data ? (res.data.error || res.data.message || res.data.msg || res.data.response) : String(res.data).slice(0, 120);
  const label = `${o.name || o.sn} (${o.pppoe_user})`;
  if (res.status === 429) { console.log(`  too many requests, waiting a minute, then ${label} again`); await sleep(60000); i -= 1; continue; }
  if (res.status < 400 && res.data?.status !== false) { done += 1; refusals = 0; console.log(`  ok      ${label}`); }
  else { failed += 1; refusals += 1; console.log(`  FAILED  ${label}: ${said}`); }
  if (refusals >= 5) { console.log('5 refusals in a row: stopping. Fix the cause above and run again.'); break; }
  await sleep(1500);
}
console.log(`switched ${done}, failed ${failed}`);
await pool.end();
