#!/usr/bin/env node
/**
 * Switch the ONUs SmartOLT manages from OMCI to TR069, using SmartOLT's POST /onu/enable_tr069/<id> (the call the authorise screen uses).
 * The ONU list is read from our own copy (smartolt_onus), so this does not spend SmartOLT's rate-limited "all ONU details" call.
 *
 *   node scripts/smartolt-onus-to-tr069.mjs --tenant=NAME --profile=NAME            what it would do (changes nothing)
 *   node scripts/smartolt-onus-to-tr069.mjs --tenant=NAME --profile=NAME --apply --limit=1    do one ONU first
 *   node scripts/smartolt-onus-to-tr069.mjs --tenant=NAME --profile=NAME --apply              do them all
 *
 *   --profile=NAME   the TR069 profile as named in SmartOLT, Settings > VPN & TR069 (default: the one saved on the SmartOLT page, then "SmartOLT")
 *   --olt=ID         only the ONUs on this OLT (SmartOLT's OLT id)
 *   --online         only ONUs that are online now (an offline ONU cannot take the change)
 *   --limit=N        stop after N ONUs
 *
 * An ONU SmartOLT says already has TR069 is counted as done. Safe to re-run. Stops by itself after 5 refusals in a row.
 */
import axios from 'axios';
import { pool } from '../src/db.js';
import * as secrets from '../src/secrets.js';

const arg = (k) => process.argv.slice(2).find((a) => a === `--${k}` || a.startsWith(`--${k}=`))?.split('=').slice(1).join('=') ?? null;
const has = (k) => process.argv.slice(2).some((a) => a === `--${k}` || a.startsWith(`--${k}=`));
const apply = has('apply');
const limit = Number(arg('limit')) || Infinity;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tenantName = arg('tenant');
if (!tenantName) { console.error('Say which ISP: --tenant=<their portal name, the part before .vibelink.tech>'); process.exit(1); }
const { rows: [cfg] } = await pool.query(
  'select c.* from smartolt_config c join tenants t on t.id = c.tenant_id where lower(t.subdomain) = lower($1) and c.api_key_enc is not null', [tenantName]);
if (!cfg) { console.error(`SmartOLT is not connected for ${tenantName}.`); process.exit(1); }
const apiKey = secrets.decrypt(cfg.api_key_enc);
const profile = String(arg('profile') || cfg.tr069_profile || 'SmartOLT').trim();

const where = ['tenant_id=$1'];
const vals = [cfg.tenant_id];
if (arg('olt')) { vals.push(String(arg('olt'))); where.push(`olt_id::text=$${vals.length}`); }
if (has('online')) where.push("status='online'");
const { rows: onus } = await pool.query(`select external_id, name, sn, olt_name, status from smartolt_onus where ${where.join(' and ')} order by olt_name, name`, vals);

console.log(`${onus.length} ONUs${arg('olt') ? ` on OLT ${arg('olt')}` : ''}${has('online') ? ' (online only)' : ''}; TR069 profile "${profile}"; ${apply ? 'APPLYING' : 'dry run, nothing will be changed'}`);
if (!apply) {
  for (const o of onus.slice(0, 15)) console.log(`  would switch ${o.name || o.sn} (${o.olt_name}, ${o.status})`);
  if (onus.length > 15) console.log(`  ... and ${onus.length - 15} more`);
  console.log('Run again with --apply (and --limit=1 for a first test) to do it.');
  await pool.end();
  process.exit(0);
}

let done = 0, already = 0, failed = 0, refusals = 0;
for (const o of onus) {
  if (done + already + failed >= limit) break;
  const res = await axios({
    method: 'POST',
    url: `https://${cfg.subdomain}.smartolt.com/api/onu/enable_tr069/${encodeURIComponent(o.external_id)}`,
    data: new URLSearchParams({ tr069_profile: profile }).toString(),
    headers: { 'X-Token': apiKey, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    timeout: 45000,
    validateStatus: () => true,
  }).catch((e) => ({ status: 0, data: { error: e.message } }));
  const said = typeof res.data === 'object' && res.data ? (res.data.error || res.data.message || res.data.msg || res.data.response) : String(res.data).slice(0, 120);
  const label = `${o.name || o.sn} (${o.olt_name})`;
  if (res.status === 429) { console.log(`  too many requests, waiting a minute, then ${label} again`); await sleep(60000); onus.splice(onus.indexOf(o) + 1, 0, o); continue; }
  if (res.status < 400 && res.data?.status !== false) { done += 1; refusals = 0; console.log(`  ok       ${label}`); }
  else if (/already/i.test(String(said))) { already += 1; refusals = 0; console.log(`  already  ${label}`); }
  else { failed += 1; refusals += 1; console.log(`  FAILED   ${label}: ${said}`); }
  if (refusals >= 5) { console.log('5 refusals in a row: stopping. Fix the cause above (often the profile name) and run again.'); break; }
  await sleep(1500);
}
console.log(`switched ${done}, already TR069 ${already}, failed ${failed}`);
await pool.end();
