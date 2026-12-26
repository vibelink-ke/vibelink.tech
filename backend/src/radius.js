import { queueRouterSync, speedInQueues } from './router-queues.js';
import * as coaClient from './coa.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad2 = (n) => String(n).padStart(2, '0');

/**
 * The date format FreeRADIUS's Expiration check-item actually parses:
 * "Aug 19 2026 23:39:05 GMT" — no weekday, no comma, month first. This used
 * to be `date.toUTCString()`, which produces "Wed, 19 Aug 2026 23:39:05 GMT"
 * — valid HTTP-date, but not what FreeRADIUS's date parser accepts, so every
 * check against it failed with "Error parsing value: failed to parse time
 * string" and the login was rejected outright, indistinguishable from a
 * wrong password. Every account with an Expiration attribute hit this — not
 * one router or one tenant, any voucher or PPPoE login checked against an
 * expiry date written this way.
 *
 * The "GMT" label is a lie rlm_expiration believes anyway: it never actually
 * applies it as a UTC offset, it just reads the numbers and treats them as a
 * bare local time on whatever host freeradius runs on — this deployment's
 * Africa/Nairobi (docker-compose's TZ default for the freeradius service),
 * UTC+3. Handing it a real UTC clock reading here (getUTCHours() etc.) made
 * every voucher and PPPoE account expire three hours early, every time — the
 * exact size of that offset. What has to go here instead is this instant's
 * Nairobi wall-clock reading, so that freeradius's local (mis)interpretation
 * of it lines up with the real deadline.
 */
function radiusDate(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Africa/Nairobi', year: 'numeric', month: 'short', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(new Date(date));
  const get = (type) => parts.find((p) => p.type === type).value;
  // en-US + hour12:false reports midnight as "24", not "00" — a long-standing
  // ICU/V8 quirk, not a Nairobi-specific thing. FreeRADIUS's parser has no
  // reason to accept an hour of 24, so a voucher timed to expire exactly at
  // midnight would fail to parse the same way the wrong date format used to.
  const hour = get('hour') === '24' ? '00' : get('hour');
  return `${get('month')} ${get('day')} ${get('year')} ${hour}:${get('minute')}:${get('second')} GMT`;
}

/**
 * The hotspot user profile a voucher's session should use, sent as
 * Mikrotik-Group so the router actually applies it (a profile created but
 * never selected is decoration — the router falls back to its own "default"
 * profile and every setting on ours, shared-users included, is ignored).
 *
 * One profile per distinct bundle length, not a single shared one: the MAC
 * cookie that lets a guest's device silently reconnect without retyping
 * their code (add-mac-cookie/mac-cookie-timeout, see
 * ensureHotspotUserProfile in routeros.js) has to be shorter than the
 * bundle itself, or a cookie-triggered reconnect — which does not
 * necessarily re-check the voucher's own expiry the way a fresh login does
 * — can silently wave a device back online well past what they paid for.
 * A single flat cookie length can only ever be safe for the *shortest*
 * bundle a tenant sells, which starves every longer one of the actual
 * point of the feature (surviving a screen lock or a few steps out of
 * range without a full day's paid access ever being at risk). Scaling it
 * to the bundle, capped at a day, gives both: short bundles keep a short
 * cookie, long bundles actually get to use it.
 *
 * `hs-cookie-<minutes>` profiles are created for every distinct hotspot
 * plan duration a tenant has (server.js's Configure push, jobs.js's
 * healRouters/autoProvisionNewRouters) — naming a profile the router does
 * not have is what disconnects a session immediately after it
 * authenticates, so this always has to match what those actually create.
 *
 * Suffixed with the plan's own device count when it sells more than one —
 * a plan explicitly priced and sold for, say, 2 devices is a different
 * product from an ordinary single-device bundle, not the anti-sharing
 * toggle's business: ensureHotspotProfiles used to size shared-users purely
 * from that tenant-wide toggle (3 when on, 1 when off), which silently
 * capped every 2+ device plan down to 1 device the moment an operator
 * turned the toggle off to stop *ordinary* codes being shared — the
 * multi-device plan they were still selling on purpose broke along with it.
 * Kept unsuffixed for the ordinary devices<=1 case so an existing profile
 * (and every voucher already pointed at it) needs no migration.
 */
export function hotspotCookieProfile(durationMin, devices = 1) {
  const minutes = Math.min(Math.max(Math.round(Number(durationMin) || 1440), 1), 1440);
  const d = Math.max(1, Math.round(Number(devices) || 1));
  return d > 1 ? `hs-cookie-${minutes}-d${d}` : `hs-cookie-${minutes}`;
}

/**
 * Creates/refreshes one hs-cookie-<N> profile per distinct hotspot plan
 * duration this tenant currently sells — see hotspotCookieProfile just
 * above for why a single flat one cannot serve every bundle length
 * safely. Falls back to a single 1-day profile when the tenant has no
 * hotspot plans yet: there is nothing to scale to, but the router still
 * needs *a* profile to exist for whenever the first voucher is issued.
 *
 * Shared by every place that pushes hotspot config to a router (Configure,
 * healRouters, autoProvisionNewRouters) so all three create the exact same
 * set of profiles rather than three slightly different ideas of what
 * "the" hotspot profile is.
 */
export async function ensureHotspotProfiles(conn, dbClient, tenantId, hs) {
  const ros = await import('./routeros.js');
  const { rows } = await dbClient.query(
    `select distinct duration_min, greatest(devices, 1) as devices from plans where tenant_id=$1 and service='hotspot'`, [tenantId]);
  const combos = rows.length ? rows.map((r) => ({ durationMin: r.duration_min, devices: r.devices })) : [{ durationMin: 1440, devices: 1 }];
  const seen = new Set();
  for (const { durationMin, devices } of combos) {
    const name = hotspotCookieProfile(durationMin, devices);
    if (seen.has(name)) continue;
    seen.add(name);
    await ros.ensureHotspotUserProfile(conn, {
      name,
      // A plan explicitly sold for more than one device gets exactly that many, regardless of
      // the anti-sharing toggle below — see hotspotCookieProfile's own comment for why.
      sharedUsers: devices > 1 ? devices : ((hs?.multi_device ?? true) ? 3 : 1),
      idleSeconds: hs?.idle_timeout_sec ?? 1200,
      neverIdle: true,   // a running voucher is never dropped for being idle; its own time or data ends it
      bindMac: hs?.bind_mac ?? true,
      cookieMinutes: durationMin,
    });
  }

  // A safety net: anything still naming the old default profile is let in instead of refused.
  await ros.ensureHotspotUserProfile(conn, {
    name: 'hs-default',
    sharedUsers: (hs?.multi_device ?? true) ? 3 : 1,
    idleSeconds: hs?.idle_timeout_sec ?? 1200,
    neverIdle: true,
    bindMac: hs?.bind_mac ?? true,
    cookieMinutes: 1440,
  });

  /**
   * Same idea, one hs-shared-<N> profile per distinct max_devices a
   * permanent access code (hotspot_access_codes — "Lounge WiFi" etc.) is
   * actually using, own namespace from hs-cookie-<N> above: those are keyed
   * by bundle *duration*, these by concurrent-device *count*, and a code
   * with no expiry has no duration to key off at all. hotspotAccessProfile
   * just below names them; ensureAccessCodeRadius selects one per code the
   * same way issueVoucherAccess selects an hs-cookie-<N> profile per plan.
   */
  const { rows: accessRows } = await dbClient.query(
    `select distinct max_devices from hotspot_access_codes where tenant_id=$1`, [tenantId]);
  const seenShared = new Set();
  for (const row of accessRows) {
    const name = hotspotAccessProfile(row.max_devices);
    if (seenShared.has(name)) continue;
    seenShared.add(name);
    await ros.ensureHotspotUserProfile(conn, {
      name,
      sharedUsers: row.max_devices,
      idleSeconds: hs?.idle_timeout_sec ?? 1200,
      neverIdle: true,   // a connected device keeps its place however quiet it is; only leaving the network (keepalive) frees it
      bindMac: hs?.bind_mac ?? true,
      cookieMinutes: 1440,
    });
  }
}

/** Profile name for a permanent access code's own concurrent-device cap. */
function hotspotAccessProfile(maxDevices) {
  const n = Math.min(Math.max(Math.round(Number(maxDevices) || 1), 1), 50);
  return `hs-shared-${n}`;
}

/**
 * Write/refresh RADIUS for one permanent access code — no Expiration
 * attribute at all, unlike a voucher: the whole point is a login that does
 * not expire on its own, only when staff delete it (forgetAccessCode below).
 */
export async function ensureAccessCodeRadius(c, tenantId, id) {
  const { rows: [row] } = await c.query(
    `select ac.username, ac.password, ac.max_devices, p.rate_up, p.rate_down, ac.rate_up_kbps, ac.rate_down_kbps,
            hs.access_up_kbps, hs.access_down_kbps
       from hotspot_access_codes ac
       left join plans p on p.id = ac.plan_id
       left join hotspot_settings hs on hs.tenant_id = ac.tenant_id
      where ac.tenant_id=$1 and ac.id=$2`,
    [tenantId, id]);
  if (!row) return;
  await c.query(
    `insert into radcheck (tenant_id, username, attribute, op, value) values
       ($1,$2,'Cleartext-Password',':=',$3)
     on conflict (tenant_id, username, attribute) do update set value = excluded.value`,
    [tenantId, row.username, row.password]);
  await c.query(
    `insert into radreply (tenant_id, username, attribute, op, value) values
       ($1,$2,'Mikrotik-Rate-Limit',':=',$3),
       ($1,$2,'Mikrotik-Group',':=',$4)
     on conflict (tenant_id, username, attribute) do update set value = excluded.value`,
    [tenantId, row.username, accessCodeReply(row).rate, accessCodeReply(row).group]);
}

/** Speed and router profile an access code hands out: a speed typed on the code wins over a bundle's, and over the default. */
function accessCodeReply(row) {
  return {
    rate: row.rate_up_kbps && row.rate_down_kbps ? `${row.rate_up_kbps}k/${row.rate_down_kbps}k`
      : row.rate_up && row.rate_down ? `${row.rate_up}k/${row.rate_down}k`
      : row.access_up_kbps && row.access_down_kbps ? `${row.access_up_kbps}k/${row.access_down_kbps}k` : '2048k/1024k',
    group: hotspotAccessProfile(row.max_devices),
  };
}

const ACCESS_CODE_ROW = `select ac.username, ac.max_devices, ac.enabled, p.rate_up, p.rate_down, ac.rate_up_kbps, ac.rate_down_kbps,
            hs.access_up_kbps, hs.access_down_kbps
       from hotspot_access_codes ac
       left join plans p on p.id = ac.plan_id
       left join hotspot_settings hs on hs.tenant_id = ac.tenant_id
      where ac.tenant_id=$1 and ac.username=$2`;

async function writeAccessMacLogin(c, tenantId, mac, reply) {
  // A device whose last voucher has run out may still carry that voucher's expiry and time limit: clear them, this login does not expire.
  await c.query("delete from radcheck where tenant_id=$1 and username=$2 and attribute='Expiration'", [tenantId, mac]);
  await c.query("delete from radreply where tenant_id=$1 and username=$2 and attribute='Session-Timeout'", [tenantId, mac]);
  await c.query(
    `insert into radcheck (tenant_id, username, attribute, op, value) values ($1,$2,'Cleartext-Password',':=',$2)
     on conflict (tenant_id, username, attribute) do update set value = excluded.value`, [tenantId, mac]);
  await c.query(
    `insert into radreply (tenant_id, username, attribute, op, value) values
       ($1,$2,'Mikrotik-Rate-Limit',':=',$3), ($1,$2,'Mikrotik-Group',':=',$4)
     on conflict (tenant_id, username, attribute) do update set value = excluded.value`, [tenantId, mac, reply.rate, reply.group]);
}

/**
 * A device that has just signed in with an access code gets a login of its own (its address as user and password), so the router can sign it
 * in again by itself after it goes quiet. At most Max devices per code have one: the next device keeps typing the code. A device that holds a
 * running voucher keeps that voucher's login. Returns true when the device now has (or already had) the automatic login.
 */
export async function ensureAccessCodeMacLogin(c, tenantId, code, mac) {
  const m = String(mac ?? '').trim().toUpperCase();
  if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(m)) return false;
  const { rows: [row] } = await c.query(ACCESS_CODE_ROW, [tenantId, code]);
  if (!row || !row.enabled) return false;

  const { rows: [have] } = await c.query('select 1 from access_code_auto_macs where tenant_id=$1 and username=$2 and mac=$3', [tenantId, code, m]);
  if (!have) {
    // A voucher that is running on this device keeps the device's own login.
    const { rows: [busy] } = await c.query(
      "select 1 from vouchers where tenant_id=$1 and upper(mac::text)=$2 and status='in_use' and (expires_at is null or expires_at > now()) limit 1", [tenantId, m]);
    if (busy) return false;
    const { rows: [{ n }] } = await c.query('select count(*)::int as n from access_code_auto_macs where tenant_id=$1 and username=$2', [tenantId, code]);
    // TVs and consoles added to this code count against the same limit.
    const { rows: [{ n: tvs }] } = await c.query('select count(*)::int as n from access_code_devices where tenant_id=$1 and username=$2', [tenantId, code]);
    if (n + tvs >= row.max_devices) return false;
    // One code at a time: the code used last takes the device over from another.
    await c.query('delete from access_code_auto_macs where tenant_id=$1 and mac=$2 and username<>$3', [tenantId, m, code]);
    await c.query('insert into access_code_auto_macs (tenant_id, username, mac) values ($1,$2,$3) on conflict do nothing', [tenantId, code, m]);
  }
  await writeAccessMacLogin(c, tenantId, m, accessCodeReply(row));
  return true;
}

/** Take away the automatic logins of an access code (all of them, or one device), or of every code of the organisation when code is null. */
export async function dropAccessCodeAutoMacs(c, tenantId, code = null, mac = null) {
  const { rows } = await c.query(
    `delete from access_code_auto_macs where tenant_id=$1 and ($2::text is null or username=$2) and ($3::text is null or mac=$3) returning mac`,
    [tenantId, code, mac ? String(mac).toUpperCase() : null]);
  const macs = rows.map((r) => r.mac);
  if (!macs.length) return 0;
  // Not a login that a running voucher has taken over.
  const keep = `not exists (select 1 from vouchers v where v.tenant_id=$1 and upper(v.mac::text)=username and v.status='in_use' and (v.expires_at is null or v.expires_at > now()))`;
  await c.query(`delete from radcheck where tenant_id=$1 and username = any($2::text[]) and ${keep}`, [tenantId, macs]);
  await c.query(`delete from radreply where tenant_id=$1 and username = any($2::text[]) and ${keep}`, [tenantId, macs]);
  return macs.length;
}

/** After a code's speed or Max devices changed: bring its devices' logins in line, and drop the newest ones beyond the new limit. */
export async function refreshAccessCodeAutoMacs(c, tenantId, code) {
  const { rows: [row] } = await c.query(ACCESS_CODE_ROW, [tenantId, code]);
  if (!row) return;
  const { rows: [{ n: tvs }] } = await c.query('select count(*)::int as n from access_code_devices where tenant_id=$1 and username=$2', [tenantId, code]);
  const { rows: extra } = await c.query(
    `select mac from access_code_auto_macs where tenant_id=$1 and username=$2 order by first_seen, mac offset $3`, [tenantId, code, Math.max(0, row.max_devices - tvs)]);
  for (const e of extra) await dropAccessCodeAutoMacs(c, tenantId, code, e.mac);
  if (!row.enabled) return;
  const { rows: kept } = await c.query('select mac from access_code_auto_macs where tenant_id=$1 and username=$2', [tenantId, code]);
  const reply = accessCodeReply(row);
  for (const k of kept) {
    await c.query(
      `insert into radreply (tenant_id, username, attribute, op, value) values
         ($1,$2,'Mikrotik-Rate-Limit',':=',$3), ($1,$2,'Mikrotik-Group',':=',$4)
       on conflict (tenant_id, username, attribute) do update set value = excluded.value`, [tenantId, k.mac, reply.rate, reply.group]);
  }
}


/** Remove one access code's RADIUS entry — called before its row is deleted. */
export async function forgetAccessCode(c, tenantId, username) {
  await dropAccessCodeAutoMacs(c, tenantId, username);
  await c.query('delete from radcheck where tenant_id=$1 and username=$2', [tenantId, username]);
  await c.query('delete from radreply where tenant_id=$1 and username=$2', [tenantId, username]);
}

/** Write/refresh the RADIUS check+reply attributes for a subscriber and kick CoA. */
export async function activateSubscriber(c, tenantId, subId) {
  // left join plans: an inner join here used to make the ENTIRE function a
  // silent no-op — including the address-list-block removal below — for any
  // subscriber whose plan_id was null or pointed at a deleted plan. That
  // subscriber could pay, get marked active, even have staff click
  // Suspend->Resume, and RADIUS would never hear about any of it: they stayed
  // stuck on whatever Mikrotik-Address-List block a past suspension/expiry
  // had set, looking "connected with a valid IP" (RADIUS auth itself still
  // succeeds off radcheck/radreply's last-known values) but with no internet,
  // forever — exactly what a customer reconnecting after a power outage saw,
  // and exactly why an earlier Suspend->Resume for a different customer did
  // nothing. A missing plan can still stop the *rate limit* from being
  // recomputed (there is no rate to compute), but it must never stop this
  // from clearing the block or refreshing the password/IP.
  const { rows: [s] } = await c.query(
    `select s.*, p.radius_profile, p.rate_down, p.rate_up, p.contention_ratio,
            r.host, r.secret, r.pppoe_pool, r.queue_shaping, r.api_port, r.service_user, r.service_password_enc
     from subscribers s left join plans p on p.id = s.plan_id
     left join routers r on r.id = s.router_id where s.id=$1`, [subId]);

  // radcheck.username is NOT NULL. A subscriber can legitimately have no PPPoE
  // credentials yet (imported from CSV, hotspot-only, not provisioned), and there
  // is nothing to write to RADIUS for them — pushing on would abort the payment
  // that triggered this.
  if (!s?.pppoe_user) return;

  // The router's queues follow this customer a few seconds from now (see router-queues.js).
  queueRouterSync(tenantId, s.router_id);

  await c.query(
    `insert into radcheck (tenant_id, username, attribute, op, value)
     values ($3,$1,'Cleartext-Password',':=',$2)
     on conflict (tenant_id, username, attribute) do update set value = excluded.value`,
    [s.pppoe_user, s.pppoe_pass, tenantId]);

  // Off the block list they were put on while suspended/expired/paused, if
  // any — regardless of whether a plan joined below, so a broken plan_id
  // never leaves this half-done.
  const unblock = await c.query('delete from radreply where tenant_id=$3 and username=$1 and attribute=$2',
    [s.pppoe_user, 'Mikrotik-Address-List', tenantId]);
  const { rowCount: wasLimited } = await c.query(
    `select 1 from radreply where tenant_id=$3 and username=$1 and attribute='Mikrotik-Rate-Limit' and value=$2`,
    [s.pppoe_user, EXPIRED_RATE, tenantId]);
  // A customer who was cut off keeps the block on their live session (it was put there when they were cut off, and a rate change does not take it
  // off), so paying must also drop that session: their router then redials at once with clean attributes, instead of staying blocked until the
  // customer's router is rebooted or the service is paused and resumed.
  const wasBlocked = unblock.rowCount > 0 || wasLimited > 0;

  const address = await framedAddress(c, tenantId, subId, s);
  if (address == null) {
    await c.query('delete from radreply where tenant_id=$3 and username=$1 and attribute=$2',
      [s.pppoe_user, 'Framed-IP-Address', tenantId]);
  } else {
    await c.query(
      `insert into radreply (tenant_id, username, attribute, op, value)
       values ($3,$1,'Framed-IP-Address',':=',$2)
       on conflict (tenant_id, username, attribute) do update set value = excluded.value`,
      [s.pppoe_user, address, tenantId]);
  }
  const kickBlocked = async () => {
    if (wasBlocked && s.host) await coa(c, s.host, s.secret, s.pppoe_user, null, undefined, true, { force: true })
      .catch((e) => console.warn('activateSubscriber: could not drop the blocked session of', s.pppoe_user, '—', e.message));
  };

  if (s.rate_down == null || s.rate_up == null) {
    await kickBlocked();
    console.error('activateSubscriber: subscriber', subId, 'has no plan (plan_id', s.plan_id,
      ') — address-list block cleared and password/IP refreshed, but rate limit and CoA skipped for lack of one');
    return;
  }

  const rate = `${s.rate_up}k/${s.rate_down}k`;
  // On a router whose speeds are held by the static queues (see router-queues.js) no rate is
  // sent: RouterOS would build a dynamic queue from it, matched first, and the customer's own
  // queue would show no traffic.
  if (speedInQueues(s)) {
    await c.query('delete from radreply where tenant_id=$3 and username=$1 and attribute=$2',
      [s.pppoe_user, 'Mikrotik-Rate-Limit', tenantId]);
  } else {
    await c.query(
      `insert into radreply (tenant_id, username, attribute, op, value)
       values ($3,$1,'Mikrotik-Rate-Limit',':=',$2)
       on conflict (tenant_id, username, attribute) do update set value = excluded.value`,
      [s.pppoe_user, rate, tenantId]);
  }

  await applyContentionQueue(s, address).catch((e) =>
    console.warn('activateSubscriber: applyContentionQueue failed for', s.pppoe_user, '—', e.message));

  if (s.host) {
    if (!speedInQueues(s)) await coa(c, s.host, s.secret, s.pppoe_user, rate);
    // A live session cannot be handed a new Framed-IP-Address by CoA — that
    // attribute only applies at the start of a session — so if they were
    // parked on the expired pool, force a reconnect now rather than leaving
    // them on the old (expired-range) address until they redial on their own.
    if (wasBlocked) await kickBlocked();
    else if (address && s.static_ip && String(s.static_ip).split('/')[0] !== address) {
      await coa(c, s.host, s.secret, s.pppoe_user, rate, undefined, true);
    }
  }
}

/**
 * The router-side half of contention: activateSubscriber's own RADIUS
 * writes (Mikrotik-Rate-Limit above) give this subscriber an individual
 * ceiling regardless of contention_ratio — this additionally provisions a
 * shared queue when their tariff calls for it, or tears one down if it no
 * longer applies (moved to a different plan, or the tariff's ratio was
 * edited back to 1:1).
 *
 * `s` carries whatever the caller already loaded — activateSubscriber's
 * own query above, or the backfill script's equivalent — so this never
 * queries the database itself; it only needs contention_ratio, plan_id,
 * router_id/host/api_port/service_user/service_password_enc, and
 * pppoe_user, rate_down, rate_up already being present on it.
 *
 * Best-effort throughout: a router unreachable right now must never block
 * the RADIUS write that actually keeps a subscriber online.
 */
export async function applyContentionQueue(s, address) {
  if (!s.pppoe_user || !s.router_id || !s.service_user || !s.service_password_enc) return;
  // A customer on a contended plan sits under a shared tariff queue that is built
  // for the whole router at once (router-queues.js: Refresh and the two-minute
  // pass), because that queue's target and limit depend on who else is in it.
  // Only a customer on a plan of their own is handled here.
  if (s.plan_id && Number(s.contention_ratio) > 1) return;
  // Not the same as "no address": the backfill script never asked.
  if (address === undefined) return;

  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  let conn;
  try {
    const password = secrets.decrypt(s.service_password_enc);
    conn = await ros.connect({
      host: String(s.host).split('/')[0], port: s.api_port ?? 8728,
      user: s.service_user, password, timeoutSec: 8,
    });
    // The customer's own queue while they are entitled to service, gone when not.
    if (address && ['active', 'grace'].includes(s.status) && s.rate_down != null && s.rate_up != null) {
      await ros.ensureSubscriberQueue(conn, {
        pppoeUser: s.pppoe_user, address, rateDown: s.rate_down, rateUp: s.rate_up, customerName: s.name,
      });
    } else {
      await ros.removeSubscriberQueue(conn, { pppoeUser: s.pppoe_user });
    }
  } finally {
    if (conn) ros.close(conn);
  }
}

/**
 * Push a subscriber's PPPoE credentials into RADIUS.
 *
 * activateSubscriber() does this too, but only runs on payment or on an explicit
 * "set active" — so a client created in the UI had a username and password in the
 * subscribers table and nothing at all in radcheck. FreeRADIUS cannot authenticate
 * a user it has never heard of, so every fresh client failed to dial in with
 * "authentication failed" while the credentials looked perfectly correct on screen.
 *
 * Deliberately no CoA: there is no live session to modify when credentials are
 * first written, and the CoA would block waiting for a reply that cannot come.
 */
export async function syncSubscriberCredentials(c, tenantId, subId) {
  const { rows: [s] } = await c.query(
    // s.router_id (not just r.pppoe_pool) matters here: framedAddress's own
    // pool lookup matches a router-*specific* ip_pools row by router_id, not
    // just by the pool range text — omitting it left router_id undefined on
    // this object, which only ever matched a tenant-wide fallback pool
    // (router_id is null). Invisible for a tenant with a single shared pool,
    // but for one with a distinct pool per router (no fallback row at all)
    // the lookup matched nothing, framedAddress returned null, and every
    // affected line's Framed-IP-Address silently never got set — a
    // customer stuck re-dialling forever with no address, indistinguishable
    // from a credentials problem.
    `select s.pppoe_user, s.pppoe_pass, s.static_ip, s.locked_mac, s.router_id, s.status, s.connection_type,
            p.rate_down, p.rate_up, p.radius_profile,
            r.pppoe_pool, r.queue_profiles, r.queue_shaping
       from subscribers s
       left join plans p on p.id = s.plan_id
       left join routers r on r.id = s.router_id
      where s.id = $1 and s.tenant_id = $2`, [subId, tenantId]);
  if (!s?.pppoe_user || !s.pppoe_pass) return false;
  queueRouterSync(tenantId, s.router_id);

  await c.query(
    `insert into radcheck (tenant_id, username, attribute, op, value)
     values ($3,$1,'Cleartext-Password',':=',$2)
     on conflict (tenant_id, username, attribute) do update set value = excluded.value`,
    [s.pppoe_user, s.pppoe_pass, tenantId]);

  // The MAC lock itself lives only in subscribers.locked_mac now (see the
  // FreeRADIUS site config's own explicit check) — nothing to reapply here,
  // and a credential edit never touches that column anyway.

  /**
   * Reply attributes decide what the router does with the session. Anything not
   * sent here has to be configured on the router by hand, per customer, which
   * defeats central billing entirely — so the address and the profile travel
   * with the login rather than living in /ppp/secret on each box.
   *
   * upsert() rather than one statement because an attribute that no longer
   * applies has to be deleted, not left behind: a customer moved off a static
   * IP would otherwise keep being handed the old one forever.
   */
  const upsert = async (attribute, value) => {
    if (value == null || value === '') {
      await c.query('delete from radreply where tenant_id=$3 and username=$1 and attribute=$2',
        [s.pppoe_user, attribute, tenantId]);
      return;
    }
    await c.query(
      `insert into radreply (tenant_id, username, attribute, op, value) values ($4,$1,$2,':=',$3)
       on conflict (tenant_id, username, attribute) do update set value = excluded.value`,
      [s.pppoe_user, attribute, String(value), tenantId]);
  };

  // No plan yet means no rate to enforce. A "nullk/nullk" rate limit is rejected
  // by the router and takes the whole login down with it.
  // Held by the router's static queues instead (see activateSubscriber): nothing to send for a
  // customer in service. Anyone else keeps what they were given, so a walled-garden 1k rate is
  // not undone by a password edit.
  if (speedInQueues(s) && ['active', 'grace'].includes(s.status)) {
    await upsert('Mikrotik-Rate-Limit', null);
  } else {
    await upsert('Mikrotik-Rate-Limit',
      s.rate_up != null && s.rate_down != null ? `${s.rate_up}k/${s.rate_down}k` : null);
  }

  /**
   * The address the system assigned — but only if the router can give it out.
   *
   * Framed-IP-Address for an address outside the router's pool is not ignored.
   * The router assigns it, finds it collides with one of its own interfaces,
   * and terminates the session a second after authenticating: "logged in,
   * 192.168.0.110" followed immediately by "terminating...". That reads as a
   * credentials problem and is not one.
   *
   * So an address the router cannot serve is dropped rather than sent, and the
   * subscriber gets one from the pool. Losing a preferred address is a far
   * smaller harm than a line that authenticates and will not stay up.
   *
   * host() strips any prefix length: the attribute is a bare address, and
   * "10.0.0.5/32" is discarded by the router without complaint.
   */
  const address = await framedAddress(c, tenantId, subId, s);
  await upsert('Framed-IP-Address', address);

  /**
   * Mikrotik-Group is deliberately NOT sent.
   *
   * It names a PPP profile that must already exist on the router. plans.
   * radius_profile holds generated labels like "pppoe-Home 10 Mbps" which exist
   * only in this database, so the router accepted the login, failed to find the
   * profile, and dropped the session immediately — the log showed a clean
   * "Login OK" every thirty seconds while the customer never got online. An
   * authentication that succeeds and a session that dies look nothing alike in
   * the log and identical to the person dialling.
   *
   * Nothing is lost by omitting it: the PPPoE server we push sets
   * default-profile, which carries the address pool and gateway, and the speed
   * arrives per-user in Mikrotik-Rate-Limit above. Removing any value written by
   * an earlier version, so upgrading clears the bad attribute.
   */
  // On a router with per-customer profiles the group is written by the queue pass, only
  // after the profile exists on the router; anywhere else it is cleared, as before.
  if (!s.queue_profiles) await upsert('Mikrotik-Group', null);

  return true;
}

/**
 * The address this line should be given, allocated here rather than by the router.
 *
 * The router no longer keeps a PPPoE pool: addresses come from the pool the
 * operator defined under Networks, handed out one per subscriber in
 * Framed-IP-Address. That way the system knows who holds which address — it can
 * be shown on the Clients page and looked up when somebody rings — and two
 * routers cannot hand the same address to different people.
 *
 * An address already assigned to this subscriber is kept. Renumbering a working
 * line every time its credentials are rewritten would drop the session and
 * break anything pointed at it.
 */
/**
 * Suspended/expired/paused subscribers are allocated from a separate pool —
 * a system-managed range auto-created per router, never offered under
 * Networks — so the whole range can be dropped by one static firewall rule
 * (applyExpiredPool in routeros.js) instead of the router needing to know
 * who, individually, is cut off. The Mikrotik-Address-List reply attribute
 * walledGarden also sets covers a subscriber who never actually reconnects
 * into that range at all — belt and braces, not a replacement for it.
 */
async function framedAddress(c, tenantId, subId, s) {
  const purpose = ['expired', 'suspended', 'paused'].includes(s.status) ? 'expired' : 'normal';

  // Scoped to this subscriber's own router, not just tenant + purpose — a
  // tenant with more than one router each has its own purpose='normal' row
  // (router_id set on both), and without this they tied on the only
  // ordering this had, letting LIMIT 1 return either router's pool
  // arbitrarily. A subscriber on router B could get router A's pool CIDR
  // here, fail the inPool check below against their real (router-B) static
  // IP for no reason a human would ever guess, and get silently
  // reassigned a fresh address out of the wrong router's range — an IP
  // edit that appeared to save (the response already carried the new
  // value) but read back as reverted moments later, because this ran
  // after that response was built and rewrote the row again underneath it.
  // A wireless service draws from the wireless internet pool when the router has one, a fibre service from a fibre
  // pool, and anyone else (or a type with no pool of its own) from the ordinary one.
  const group = s.connection_type === 'pmp' || s.connection_type === 'ptp' ? 'wireless' : s.connection_type === 'fibre' ? 'fibre' : null;
  const poolFor = async (p) => {
    const { rows: [row] } = await c.query(
      `select cidr from ip_pools
        where tenant_id=$1 and service='pppoe' and purpose=$2
          and (router_id = $3 or router_id is null)
          and (connection_type is null or connection_type = $4)
        order by (connection_type is not null) desc, (router_id = $3) desc nulls last
        limit 1`, [tenantId, p, s.router_id, group]);
    if (row) return row;
    // Nothing for this customer's own type: a pool made for another type still beats no address at all. Without one the
    // router is told no address, logs "0.0.0.0" and drops the session the moment it authenticates.
    const { rows: [any] } = await c.query(
      `select cidr from ip_pools
        where tenant_id=$1 and service='pppoe' and purpose=$2 and (router_id = $3 or router_id is null)
        order by (router_id = $3) desc nulls last
        limit 1`, [tenantId, p, s.router_id]);
    return any;
  };

  // A tenant whose expired pool has not been (re)created yet — Configure
  // pushes it automatically, but only from the next push onward — still
  // needs an address to hand out. Mikrotik-Rate-Limit and the reply
  // attribute still apply regardless of which pool answered.
  const pool = (await poolFor(purpose)) ?? (purpose === 'expired' ? await poolFor('normal') : null);
  if (!pool) return null;

  // Whatever they already hold, provided it is still inside the pool that
  // matches their current router and purpose — a customer moving from
  // active to expired (or back), or between routers, must not simply keep
  // an address from the other range. Also refused if it is literally the
  // pool's own network or gateway address (net+0 / net+1) or its broadcast
  // address — the allocator below never hands those out, but a static_ip
  // can still end up on one some other way (a manual edit, an import from
  // the router's own pre-existing PPP secrets). The router authenticates a
  // line on its own gateway address, finds the collision with its own
  // interface, and kills the session a second later — "authenticated" /
  // "connected" / "terminating" on a loop, forever, since the same bad
  // address keeps coming back on every redial. Falling through to a fresh
  // allocation here is what actually fixes it, not just detects it.
  //
  // Checked against pool.cidr alone, not also s.pppoe_pool (routers.pppoe_pool,
  // a free-text field a caller may or may not have joined in, and — even
  // when present — only ever a human-typed description of the router's
  // range, not the ip_pools row this function actually allocates from).
  // Confirmed live: a router with its own ip_pools row correctly resolved
  // by pool.cidr still had routers.pppoe_pool left stale from an earlier
  // setup, and checking both meant a subscriber's genuinely valid,
  // correctly-pooled static IP kept failing this check and being silently
  // reassigned a new one on every sync for no reason visible anywhere.
  // Addresses somebody else is using right now: a session that is live on a router (accounting, or the router's own
  // list), or one RADIUS has been told to hand to another login. A customer the router gave a pool address to
  // itself has no record of it anywhere else, so without this the same address was given out a second time and the
  // two devices fought over it, one of them connected with no internet.
  const busyAddresses = async () => {
    const { rows } = await c.query(
      `select host(framedipaddress) as a from radacct
        where acctstoptime is null and framedipaddress is not null
          and coalesce(acctupdatetime, acctstarttime) > now() - interval '30 minutes' and username is distinct from $1
       union
       select host(address) from live_sessions
        where tenant_id = $2 and address is not null and seen_at > now() - interval '15 minutes' and username is distinct from $1
       union
       select value from radreply
        where tenant_id = $2 and attribute = 'Framed-IP-Address' and username is distinct from $1`,
      [s.pppoe_user ?? null, tenantId]);
    return rows.map((r) => r.a).filter(Boolean);
  };
  const busy = await busyAddresses();

  if (s.static_ip) {
    const { rows: [held] } = await c.query(
      `select host($1::inet) as a,
              host($1::inet) = host(network($2::cidr)) as is_network,
              host($1::inet) = host(network($2::cidr) + 1) as is_gateway,
              host($1::inet) = host(broadcast($2::cidr)) as is_broadcast`,
      [s.static_ip, pool.cidr]);
    if (held?.a && !held.is_network && !held.is_gateway && !held.is_broadcast
        && inPool(held.a, pool.cidr) && !busy.includes(held.a)) {
      return held.a;
    }
  }

  /**
   * The lowest address in the pool nobody else holds.
   *
   * generate_series over the range, minus what is taken. Skips the first two —
   * the network address and the gateway — and never returns the broadcast.
   * Postgres does the set arithmetic because doing it here would mean pulling
   * every subscriber into memory to place one customer.
   */
  const { rows: [free] } = await c.query(
    `with bounds as (
       select set_masklen($1::cidr, masklen($1::cidr)) as net,
              broadcast($1::cidr) as bcast
     ),
     candidates as (
       select (network(b.net) + n)::inet as addr
         from bounds b,
              generate_series(2, least(broadcast(b.net) - network(b.net) - 1, 65534)) as n
     )
     -- Compared as text, not as inet.
     --
     -- network(net) + n carries the pool's prefix, so the candidate is
     -- 192.168.0.2/16 while the stored address is 192.168.0.2/32 — and inet
     -- equality includes the prefix length, so the two never matched. Every
     -- subscriber was handed 192.168.0.2, which is the one failure mode this
     -- allocation exists to prevent.
     select host(addr) as a from candidates
      where host(addr) not in (
        select host(static_ip) from subscribers
         where tenant_id=$2 and static_ip is not null and id <> $3)
        and host(addr) <> all($4::text[])
      limit 1`, [pool.cidr, tenantId, subId, busy]);
  if (!free?.a) return null;

  // Recorded on the subscriber, so the same line keeps the same address and the
  // next allocation can see it is taken.
  await c.query('update subscribers set static_ip=$2 where id=$1', [subId, free.a]);
  return free.a;
}

/**
 * Is this address one the router's PPPoE pool can hand out?
 *
 * RouterOS pool ranges look like "10.100.0.2-10.100.255.254". Comparing as
 * 32-bit integers handles ranges that straddle octet boundaries, which a
 * string or per-octet comparison gets wrong.
 *
 * An unknown pool means the router has not been configured through us yet. The
 * address is refused in that case: assigning one the router may not own is what
 * causes the session to be dropped, and a subscriber on a pool address works
 * while a subscriber on a rejected one does not connect at all.
 */
function inPool(address, poolRange) {
  if (!address || !poolRange) return false;
  const toInt = (ip) => {
    const parts = String(ip).trim().split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
  };

  const value = toInt(address);
  if (value === null) return false;

  // Two shapes reach this: a RouterOS range ("10.100.0.2-10.100.255.254") and
  // a CIDR from the Networks page ("192.168.0.0/16"), since addresses are now
  // allocated from the latter. Several may be listed, comma separated.
  return String(poolRange).split(',').some((part) => {
    const piece = part.trim();

    if (piece.includes('/')) {
      const [base, bits] = piece.split('/');
      const start = toInt(base);
      const width = Number(bits);
      if (start === null || !Number.isInteger(width) || width < 0 || width > 32) return false;
      const mask = width === 0 ? 0 : (0xffffffff << (32 - width)) >>> 0;
      const net = (start & mask) >>> 0;
      const bcast = (net | (~mask >>> 0)) >>> 0;
      return value >= net && value <= bcast;
    }

    const [from, to] = piece.split('-').map((x) => toInt(x));
    if (from === null) return false;
    return value >= from && value <= (to ?? from);
  });
}

/**
 * The MAC lock itself is just subscribers.locked_mac — set directly by
 * callers (lockNewPppoeMacs, PUT /api/subscribers/:id) — checked by an
 * explicit comparison in the FreeRADIUS site config, not stored in radcheck
 * at all any more.
 *
 * It used to be a radcheck Calling-Station-Id row with op '==', a real
 * comparison FreeRADIUS enforces natively before this app is ever involved.
 * That was the problem: rlm_sql's own check-item comparison rejects the
 * WHOLE authorize() result on any mismatch, discarding everything else it
 * loaded in that same call — including Cleartext-Password — before
 * mschap/pap ever ran. A stale or legitimately-changed MAC didn't just fail
 * its own check, it broke authentication outright regardless of protocol,
 * on every affected line, on every reconnect, until someone thought to
 * clear it. This only ever cleans up a leftover row from that old design.
 */
export async function clearPppoeMacLock(c, tenantId, username) {
  await c.query(
    "delete from radcheck where tenant_id=$2 and username=$1 and attribute='Calling-Station-Id'",
    [username, tenantId]);
}

/** Remove a username from RADIUS entirely — used when credentials are renamed. */
export async function forgetSubscriberCredentials(c, username, tenantId) {
  if (!username) return;
  // Scoped: another tenant may legitimately have the same username, and
  // renaming one customer must not sign out somebody else's.
  await c.query('delete from radcheck where username=$1 and tenant_id=$2', [username, tenantId]);
  await c.query('delete from radreply where username=$1 and tenant_id=$2', [username, tenantId]);
}

/**
 * The plural, batch form of forgetSubscriberCredentials — for deleting a set
 * of voucher codes at once, each of which is also a RADIUS username.
 * Shared by the manual delete/purge routes in server.js and jobs.js's
 * automatic purgeExpiredVouchers, so there is exactly one place that knows
 * a voucher's access lives in radcheck/radreply too, not only in vouchers.
 */
export async function forgetVoucherAccess(c, codes, tenantId, macs = []) {
  // macs are the deleted vouchers' own device MACs (vouchers.mac) — a
  // caller has to pass these separately because by the time this runs the
  // voucher row is usually already gone, taking that column with it. Each
  // one also got a MAC-keyed radcheck/radreply pair from ensureMacRadiusLogin
  // above; leaving those behind would let that device keep logging in by
  // MAC alone forever, for a voucher that no longer exists.
  //
  // A device that bought again keeps its login: the expired voucher being cleared here is an OLD one, and the same
  // MAC-keyed login now belongs to the newer voucher (or an access code) still running on that device. Deleting it
  // anyway is what made a returning customer type their new code again a day after their previous bundle ran out.
  let macUsers = [...new Set(macs.filter(Boolean).map((m) => String(m).toUpperCase()))];
  if (macUsers.length) {
    const { rows: busy } = await c.query(
      `select upper(v.mac::text) as mac from vouchers v
         where v.tenant_id=$1 and upper(v.mac::text) = any($2::text[]) and v.status in ('in_use','unused')
           and (v.expires_at is null or v.expires_at > now())
       union
       select upper(d.mac::text) from voucher_devices d join vouchers v on v.id = d.voucher_id
         where v.tenant_id=$1 and upper(d.mac::text) = any($2::text[]) and v.status in ('in_use','unused')
           and (v.expires_at is null or v.expires_at > now())
       union
       select upper(mac) from access_code_auto_macs where tenant_id=$1 and upper(mac) = any($2::text[])
       union
       select upper(mac) from access_code_devices where tenant_id=$1 and upper(mac) = any($2::text[])`,
      [tenantId, macUsers]).catch(() => ({ rows: [] }));
    const keep = new Set(busy.map((r) => r.mac));
    macUsers = macUsers.filter((m) => !keep.has(m));
  }
  const usernames = [...codes, ...macUsers];
  if (!usernames.length) return 0;
  const { rowCount } = await c.query(
    'delete from radcheck where tenant_id=$1 and username = any($2::text[])', [tenantId, usernames]);
  await c.query(
    'delete from radreply where tenant_id=$1 and username = any($2::text[])', [tenantId, usernames]);
  return rowCount;
}

/**
 * Drop a subscriber to their fair-use speed without cutting the session.
 * Same mechanism as the walled garden: rewrite the reply attribute, then CoA so
 * it takes effect on the live session instead of at next auth.
 */
export async function applyFupThrottle(c, tenantId, subId, downKbps, upKbps) {
  const { rows: [s] } = await c.query(
    'select s.pppoe_user, s.router_id, r.host, r.secret, r.queue_shaping from subscribers s left join routers r on r.id=s.router_id where s.id=$1',
    [subId]);
  if (!s?.pppoe_user) return false;
  // On a router whose speeds live in queues the throttle is the customer's queue (router-queues.js reads it from
  // fup_state), not a RADIUS rate limit: that is removed on every queue sync and would never take hold.
  if (speedInQueues(s)) {
    queueRouterSync(tenantId, s.router_id, 1500);
    return true;
  }
  const rate = `${upKbps}k/${downKbps}k`;
  await c.query(
    `insert into radreply (tenant_id, username, attribute, op, value)
     values ($3,$1,'Mikrotik-Rate-Limit',':=',$2)
     on conflict (tenant_id, username, attribute) do update set value = excluded.value`,
    [s.pppoe_user, rate, tenantId]);
  if (s.host) await coa(c, s.host, s.secret, s.pppoe_user, rate);
  if (s.router_id) queueRouterSync(tenantId, s.router_id);
  return true;
}

/** Put a throttled subscriber back on their plan's full rate (new window, or a top-up). */
export async function clearFupThrottle(c, tenantId, subId) {
  const { rows: [s] } = await c.query(
    `select s.pppoe_user, s.router_id, p.rate_down, p.rate_up, r.host, r.secret, r.queue_shaping
     from subscribers s join plans p on p.id = s.plan_id
     left join routers r on r.id = s.router_id where s.id=$1`, [subId]);
  if (!s?.pppoe_user) return false;
  if (speedInQueues(s)) {
    // The queue goes back to the plan's rate once fup_state no longer says throttled.
    queueRouterSync(tenantId, s.router_id, 1500);
    return true;
  }
  const rate = `${s.rate_up}k/${s.rate_down}k`;
  await c.query(
    `insert into radreply (tenant_id, username, attribute, op, value)
     values ($3,$1,'Mikrotik-Rate-Limit',':=',$2)
     on conflict (tenant_id, username, attribute) do update set value = excluded.value`,
    [s.pppoe_user, rate, tenantId]);
  if (s.host) await coa(c, s.host, s.secret, s.pppoe_user, rate);
  if (s.router_id) queueRouterSync(tenantId, s.router_id);
  return true;
}

// RouterOS treats a literal 0 as "no limit" — the opposite of a cut-off
// account — so this is the practical floor: a page will not load, which is
// the point. Real blocking is the firewall filter rule against the
// expired-customers address list (see applyExpiredPool in routeros.js) or,
// for a subscriber who never actually reconnects into that range, the
// Mikrotik-Address-List reply attribute below — this rate is only the
// fallback for whichever of those has not caught up yet.
const EXPIRED_RATE = '1k/1k';
const BLOCK_LIST = 'ispblocking';

/**
 * Is it worth sending this subscriber's router a live message right now? Used by the repeat pass in
 * expireAndSuspend, which runs every 30 seconds over everyone already expired: a CoA to someone who is offline is
 * refused ("no such session") and one to a router that is not answering waits ~9 seconds to give up, so doing it
 * for every expired client every half minute floods the router's log and stalls the job. Only somebody seen online
 * recently gets one, and a router whose last message just failed is left alone for a few minutes.
 */
async function worthPushingLive(c, s) {
  try {
    const { rows: [r] } = await c.query(
      `select coa_last_ok, coa_last_at from routers where host = $1`, [s.host]);
    if (r && r.coa_last_ok === false && r.coa_last_at && Date.now() - new Date(r.coa_last_at).getTime() < 5 * 60000) return false;
    const { rows: [online] } = await c.query(
      `select 1 from radacct where username = $1 and acctstoptime is null
          and coalesce(acctupdatetime, acctstarttime) > now() - interval '15 minutes'
        union all
        select 1 from live_sessions where tenant_id = $2 and username = $1 and seen_at > now() - interval '15 minutes'
        limit 1`, [s.pppoe_user, s.tenant_id]);
    return !!online;
  } catch {
    return true;   // cannot tell: behave as before rather than skip a cut-off
  }
}

/** Cut a suspended/expired/paused subscriber off at the firewall and to near-zero speed. */
export async function walledGarden(c, tenantId, subId, { heal = false } = {}) {
  const { rows: [s] } = await c.query(
    `select s.*, r.host, r.secret, r.pppoe_pool
       from subscribers s left join routers r on r.id = s.router_id where s.id=$1`, [subId]);
  if (!s?.pppoe_user) return;   // nothing provisioned in RADIUS to walled-garden
  // Every caller reaches this with the subscriber already in an off state. A job that read its list a while ago can arrive here after the customer
  // has paid and been switched back on: cutting them off again from that stale list left a paid customer blocked until someone paused and resumed.
  if (['active', 'grace'].includes(s.status)) return;

  await c.query(
    `insert into radreply (tenant_id, username, attribute, op, value)
     values ($3,$1,'Mikrotik-Rate-Limit',':=',$2)
     on conflict (tenant_id, username, attribute) do update set value = excluded.value`,
    [s.pppoe_user, EXPIRED_RATE, tenantId]);

  // Puts them on the blocked address list at every future login too, not just
  // this session — durable across reconnects, unlike the CoA push below which
  // only reaches a session already in progress.
  await c.query(
    `insert into radreply (tenant_id, username, attribute, op, value)
     values ($2,$1,'Mikrotik-Address-List',':=','${BLOCK_LIST}')
     on conflict (tenant_id, username, attribute) do update set value = excluded.value`,
    [s.pppoe_user, tenantId]);

  const address = await framedAddress(c, tenantId, subId, s);
  if (address == null) {
    await c.query('delete from radreply where tenant_id=$3 and username=$1 and attribute=$2',
      [s.pppoe_user, 'Framed-IP-Address', tenantId]);
  } else {
    await c.query(
      `insert into radreply (tenant_id, username, attribute, op, value)
       values ($3,$1,'Framed-IP-Address',':=',$2)
       on conflict (tenant_id, username, attribute) do update set value = excluded.value`,
      [s.pppoe_user, address, tenantId]);
  }

  if (s.host && (!heal || await worthPushingLive(c, s))) {
    // The address-list attribute takes effect on the live session immediately;
    // the disconnect (if the pool actually changed) is what makes the new
    // Framed-IP-Address apply without waiting for them to redial on their own.
    await coa(c, s.host, s.secret, s.pppoe_user, EXPIRED_RATE, 'expired');
    if (address && s.static_ip && String(s.static_ip).split('/')[0] !== address) {
      await coa(c, s.host, s.secret, s.pppoe_user, EXPIRED_RATE, undefined, true);
    }
  }
}

/**
 * `startOnLogin` is for codes generated in bulk by staff to be handed out later: their clock must start when the
 * visitor first signs in, whatever the tenant's Voucher expiry setting says. Started at creation, a code shared
 * hours or days after it was made had already run down, showed as "Used" and was refused.
 */
export async function issueVoucherAccess(c, tenantId, planId, phone, mac, { startOnLogin = false, code: givenCode = null, password = null, expiresInSeconds = null, sessionSeconds = null } = {}) {
  // Scoped defensively — every call site today already passes a planId that
  // was itself looked up under this tenant, so this has never been reachable
  // with a foreign plan, but a future caller only needs to trust the wrong
  // input once for that to stop being true. Same shape as the tenant scoping
  // gaps found and fixed elsewhere today (login, ticket notes) — a query
  // that could be scoped by tenant should be, not just wherever it happens
  // to matter yet.
  const { rows: [plan] } = await c.query('select * from plans where id=$1 and tenant_id=$2', [planId, tenantId]);
  const { rows: [cfg] } = await c.query('select * from hotspot_settings where tenant_id=$1', [tenantId]);
  const prefs = cfg ?? { code_type: 'numeric', code_length: 6, voucher_expiry: 'login' };
  // A code that already exists on a router being imported is kept as it is, so the guests who hold it keep working.
  const code = givenCode ?? await uniqueCode(c, tenantId, prefs);

  /**
   * "creation" starts the clock now; "login" leaves expires_at null until
   * first RADIUS auth — except when this voucher has a mac at all, which
   * only ever happens for a device that will be bound via router-side ip
   * bypass (bindDeviceOnRouter / bindDeviceByMac), not one that will ever
   * submit the hotspot login form. "Expire from login" has no login event
   * to wait for there — for a tenant with that preference set, an ip-bound
   * TV's voucher sat at status='unused', expires_at=null forever, which
   * expireAndSuspend's own query (status='in_use' and expires_at < now())
   * can never match. The clock never started, the voucher never expired,
   * and the device kept its bypass indefinitely — "still working after
   * expiry" was literal: there was no expiry to reach. A mac-bound device
   * always starts on creation regardless of the tenant's own preference,
   * because binding it right now already is the moment it starts using it.
   */
  const fromCreation = !startOnLogin && (prefs.voucher_expiry === 'creation' || !!mac || expiresInSeconds != null);
  const expires = fromCreation ? new Date(Date.now() + (expiresInSeconds != null ? expiresInSeconds * 1000 : plan.duration_min * 60000)) : null;
  const { rows: [v] } = await c.query(
    `insert into vouchers (tenant_id, code, plan_id, phone, mac, status, starts_at, expires_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8) returning *`,
    [tenantId, code, planId, phone, mac,
     fromCreation ? 'in_use' : 'unused', fromCreation ? new Date() : null, expires]);
  /**
   * on conflict, not a bare insert: uniqueCode() only checks the vouchers
   * table, not radcheck directly — so a fresh code that happens to collide
   * with an existing username (another radcheck row from a PPPoE account
   * whose login was set to something short and numeric, say) would otherwise
   * throw here on the unique (tenant_id, username, attribute) constraint and
   * abort this entire transaction: the customer's payment still applied, but
   * the voucher and its radcheck/radreply rows would roll back with it,
   * leaving them charged with no way to log in — "invalid username" on a
   * voucher they just bought, indistinguishable from one that was simply
   * never written. Resolving in our favour here is correct: this code was
   * just proven unique in vouchers, so whatever radcheck row it collided
   * with is stale and safe to overwrite.
   */
  await c.query(
    `insert into radcheck (tenant_id, username, attribute, op, value) values
       ($2,$1,'Cleartext-Password',':=',$3)
     on conflict (tenant_id, username, attribute) do update set value = excluded.value`,
    [code, tenantId, password ?? code]);
  if (expires) await c.query(
    `insert into radcheck (tenant_id, username, attribute, op, value)
     values ($3,$1,'Expiration',':=',$2)
     on conflict (tenant_id, username, attribute) do update set value = excluded.value`,
    [code, radiusDate(expires), tenantId]);
  await c.query(
    `insert into radreply (tenant_id, username, attribute, op, value) values
       ($4,$1,'Mikrotik-Rate-Limit',':=',$2),
       ($4,$1,'Session-Timeout',':=',$3),
       ($4,$1,'Mikrotik-Group',':=',$5)
     on conflict (tenant_id, username, attribute) do update set value = excluded.value`,
    [code, `${plan.rate_up}k/${plan.rate_down}k`, sessionSeconds ?? (expiresInSeconds != null ? expiresInSeconds : plan.duration_min * 60), tenantId,
     hotspotCookieProfile(plan.duration_min, plan.devices)]);
  // Bought on a device we know and already running: that device can come back without the code from the start.
  if (mac && expires) await ensureMacRadiusLogin(c, tenantId, code);
  return v;
}

const WORDS = ['maji','jua','moto','ndege','bahari','tembo','simba','nyota','anga','mvua',
               'chui','twiga','pwani','mlima','kaskazi','safari','asali','ziwa'];

/** Honours Hotspot -> Settings -> Preferences: numeric | mixed | words, 4-12 characters. */
export function generateCode({ code_type = 'numeric', code_length = 6 }) {
  const len = Math.max(4, Math.min(12, Number(code_length) || 6));
  if (code_type === 'words') {
    const pick = () => WORDS[Math.floor(Math.random() * WORDS.length)];
    return `${pick()}-${pick()}`;
  }
  const pool = code_type === 'mixed'
    ? 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'    // no O/0/I/1 — people read these aloud on the phone
    : '0123456789';
  let out = '';
  for (let i = 0; i < len; i++) out += pool[Math.floor(Math.random() * pool.length)];
  return out;
}

async function uniqueCode(c, tenantId, prefs) {
  for (;;) {
    const code = generateCode(prefs);
    // Checked against radcheck too, not just vouchers: a code is also a
    // RADIUS username the moment it is issued, and a PPPoE account's login
    // lives in the very same table under the very same tenant. Missing this
    // was harmless until the on-conflict above started resolving in the
    // new code's favour — before that fix it merely crashed; this is what
    // stops it from ever silently overwriting somebody's real login instead.
    const { rowCount } = await c.query(
      `select 1 from vouchers where tenant_id=$1 and code=$2
       union all
       select 1 from radcheck where tenant_id=$1 and username=$2 limit 1`,
      [tenantId, code]);
    if (!rowCount) return code;
  }
}

/**
 * Called on the first successful RADIUS auth when voucher_expiry = 'login',
 * and on every /api/presence/refresh for a voucher already seen active — the
 * second path exists to backfill vouchers whose clock started before this
 * function wrote Expiration at all.
 *
 * Session-Timeout is already set on every voucher at creation (issueVoucherAccess,
 * above) and cuts a session off after plan.duration_min — but only *that one
 * session*. It does not stop a re-authentication: nothing here checked an
 * absolute expiry before now, so a guest whose Wi-Fi dropped and reconnected —
 * a sleeping phone waking up, walking out of range and back, a manual toggle —
 * got a brand new full-duration Session-Timeout window, indefinitely, on the
 * same voucher. "This voucher shows expired but is still online" was that:
 * our own status was accurate, RouterOS's per-session cutoff was doing its
 * job, and the gap was that nothing stopped the *next* login from succeeding.
 *
 * Writing Expiration here — the same absolute-timestamp attribute
 * issueVoucherAccess already writes for voucher_expiry='creation' vouchers —
 * closes it: FreeRADIUS's `expiration` module runs in authorize{} on every
 * attempt and rejects one made after this timestamp, voucher code correct or
 * not. 'login' mode could not set this at creation because the clock had not
 * started yet; now that it has, the same guarantee applies from here on.
 *
 * A voucher whose clock already started before this fix existed would never
 * hit the branch below that writes it — starts_at was already set, so the
 * "first auth" UPDATE never matched again, and the guest that voucher
 * belongs to would keep the reconnect loophole open forever, deploy or not.
 * So this also runs for any 'in_use' voucher missing Expiration regardless
 * of whether its clock is new, using its *existing* expires_at rather than
 * recomputing one — recomputing here would silently give them a fresh full
 * duration on every presence check, which is the exact bug this exists to
 * close, not reopen.
 */
export async function startVoucherClock(c, tenantId, code, mac) {
  const { rows: [v] } = await c.query(
    `update vouchers v set status='in_use', starts_at=now(),
            expires_at = now() + (p.duration_min || ' minutes')::interval
     from plans p
     where p.id = v.plan_id and v.tenant_id=$1 and v.code=$2 and v.starts_at is null
     returning v.expires_at`,
    [tenantId, code]);

  // Either the clock just started (v is the row above), or it was already
  // running — in which case use its existing expiry rather than inventing
  // one, and skip entirely if it has none (voucher_expiry='creation' already
  // wrote Expiration at issue, or the code does not exist / is not active).
  const expiresAt = v?.expires_at ?? (
    await c.query(
      "select expires_at from vouchers where tenant_id=$1 and code=$2 and status='in_use' and expires_at is not null",
      [tenantId, code])
  ).rows[0]?.expires_at;
  if (!expiresAt) return;

  const { rowCount } = await c.query(
    "select 1 from radcheck where tenant_id=$1 and username=$2 and attribute='Expiration'",
    [tenantId, code]);
  if (!rowCount) {
    await c.query(
      `insert into radcheck (tenant_id, username, attribute, op, value) values
         ($1,$2,'Expiration',':=',$3)`,
      [tenantId, code, radiusDate(expiresAt)]);
  }

  // Backfill vouchers.mac from the device that actually logged in, when a
  // batch-generated code (issued with no known device) is typed for the
  // first time — this is the only chance to ever learn it, and it is what
  // ensureMacRadiusLogin below needs to give that same device a way back in
  // without retyping the code.
  if (mac) await c.query(
    'update vouchers set mac=$3 where tenant_id=$1 and code=$2 and mac is null', [tenantId, code, mac]);

  await ensureMacRadiusLogin(c, tenantId, code);
}

/**
 * Lets a voucher's own device log back in using its MAC address as the
 * RADIUS username (RouterOS's login-by=mac) — a second, RADIUS-native way
 * back in alongside the hotspot user profile's mac-cookie, one that
 * survives a cleared browser cache rather than depending on one.
 *
 * vouchers.mac is where the device is known from: either captured at
 * purchase (the STK-push/dashboard-generated flow, issueVoucherAccess's own
 * mac argument) or backfilled by startVoucherClock above the first time a
 * batch-generated code gets typed in. No mac known yet, or the voucher has
 * no expiry yet (voucher_expiry='login', not used once), means nothing to
 * write — this is called again on every subsequent login too, so it always
 * catches up once either becomes true.
 *
 * Case matters and is easy to get backwards here: Postgres's `macaddr`
 * column type always normalizes to lowercase on output regardless of the
 * case it was stored in, but RouterOS sends the MAC as User-Name in
 * uppercase for a real login-by=mac attempt (confirmed live via raddebug
 * against Calling-Station-Id from this same fleet — see the PPPoE
 * anti-sharing comment in sites-available/billing). radcheck.username is
 * plain text, compared byte-for-byte, so reading vouchers.mac straight into
 * it would silently never match a real login. Upper-cased here for exactly
 * that reason.
 */
export async function ensureMacRadiusLogin(c, tenantId, code) {
  const { rows: [v] } = await c.query(
    `select v.mac, v.expires_at, p.rate_up, p.rate_down, p.duration_min, p.devices
       from vouchers v join plans p on p.id = v.plan_id
      where v.tenant_id=$1 and v.code=$2 and v.mac is not null and v.expires_at is not null`,
    [tenantId, code]);
  if (!v) return;
  const macUser = String(v.mac).toUpperCase();
  await c.query(
    `insert into radcheck (tenant_id, username, attribute, op, value) values
       ($1,$2,'Cleartext-Password',':=',$2),
       ($1,$2,'Expiration',':=',$3)
     on conflict (tenant_id, username, attribute) do update set value = excluded.value`,
    [tenantId, macUser, radiusDate(v.expires_at)]);
  await c.query(
    `insert into radreply (tenant_id, username, attribute, op, value) values
       ($1,$2,'Mikrotik-Rate-Limit',':=',$3),
       ($1,$2,'Session-Timeout',':=',$4),
       ($1,$2,'Mikrotik-Group',':=',$5)
     on conflict (tenant_id, username, attribute) do update set value = excluded.value`,
    [tenantId, macUser, `${v.rate_up}k/${v.rate_down}k`, v.duration_min * 60, hotspotCookieProfile(v.duration_min, v.devices)]);
}

/**
 * Let a voucher move to another device: forget the device it is tied to (vouchers.mac) and that device's own MAC login, and kick it off if it is online
 * right now. The next device to use the code becomes its device. A voucher tied to a TV or console (its own MAC is one of its registered devices) is left
 * as it is. Returns { cleared, skipped, kicked }.
 */
export async function clearVoucherDevices(c, tenantId, ids) {
  const out = { cleared: 0, skipped: 0, kicked: 0, clearedIds: [], toKick: [] };
  const { rows } = await c.query(
    `select v.id, v.code, v.mac::text as mac,
            exists (select 1 from voucher_devices d where d.voucher_id = v.id and d.mac = v.mac) as is_tv
       from vouchers v where v.tenant_id=$1 and v.id = any($2::uuid[]) and v.mac is not null`, [tenantId, ids]);
  for (const v of rows) {
    if (v.is_tv) { out.skipped += 1; continue; }
    const { rows: [sess] } = await c.query(
      `select r.host, r.secret from sessions se join routers r on r.id = se.router_id where se.voucher_id=$1 and se.stopped_at is null limit 1`, [v.id]).catch(() => ({ rows: [] }));
    await c.query('update vouchers set mac = null where id=$1', [v.id]);
    await forgetVoucherAccess(c, [], tenantId, [v.mac]);
    if (sess) out.toKick.push({ host: sess.host, secret: sess.secret, code: v.code });      // kicked after the transaction, so a failed disconnect cannot undo the clear
    out.cleared += 1;
    out.clearedIds.push(v.id);
  }
  out.skipped += ids.length - rows.length;      // never tied to a device: nothing to clear
  return out;
}

/**
 * Cut a voucher off before its normal expiry — the data-cap enforcement in
 * jobs.js is the only caller today. Unlike startVoucherClock above, this
 * always overwrites: that function only ever wrote Expiration once, the
 * first time a clock started, because the value it wrote was already
 * correct for the voucher's normal lifetime. A data-cap breach means the
 * *existing* Expiration (still the original, later time) is now wrong and
 * has to be moved earlier, or a guest cut off for their cap could simply
 * reconnect — the same reconnect loophole this whole Expiration mechanism
 * exists to close in the first place, just reopened by a stale value
 * instead of a missing one.
 */
export async function expireVoucherNow(c, tenantId, code) {
  await c.query(
    `insert into radcheck (tenant_id, username, attribute, op, value) values ($1,$2,'Expiration',':=',$3)
     on conflict (tenant_id, username, attribute) do update set value = excluded.value`,
    [tenantId, code, radiusDate(new Date())]);
  await c.query(
    `update vouchers set status='expired', expires_at=now() where tenant_id=$1 and code=$2`,
    [tenantId, code]);
}

/**
 * Give vouchers extra time — a compensation after an outage. Only a voucher whose
 * clock has started (it has an expiry) can be extended; one still waiting for its
 * first login has nothing to add to. The time is added to whichever is later, its
 * expiry or now, so an expired code comes back for exactly the time given.
 * Expiration in RADIUS moves with it (that is what actually admits the next login),
 * including the device's own MAC login when it has one.
 */
export async function extendVouchers(c, tenantId, ids, minutes) {
  const { rows } = await c.query(
    `update vouchers
        set expires_at = greatest(expires_at, now()) + ($3 || ' minutes')::interval,
            status = 'in_use'
      where tenant_id = $1 and id = any($2::uuid[]) and expires_at is not null
      returning id, code, mac, status, expires_at`,
    [tenantId, ids, String(minutes)]);
  for (const v of rows) {
    await c.query(
      `insert into radcheck (tenant_id, username, attribute, op, value) values ($1,$2,'Expiration',':=',$3)
       on conflict (tenant_id, username, attribute) do update set value = excluded.value`,
      [tenantId, v.code, radiusDate(v.expires_at)]);
    if (v.mac) await ensureMacRadiusLogin(c, tenantId, v.code);
  }
  return { compensated: rows.length, skipped: ids.length - rows.length, rows };
}

/**
 * Disconnect whatever is live right now. Rewriting Expiration only stops
 * the *next* login attempt — a session already connected when a data cap is
 * hit would otherwise keep flowing until RouterOS's own Session-Timeout
 * eventually ends it on its own schedule, which could be hours away.
 */
export async function disconnectVoucherSession(c, host, secret, code) {
  // Only when the guest is online somewhere we can see: a disconnect for a code with no session
  // has nothing to hit, and the router answers each one with an error line in its log.
  await coa(c, host, secret, code, null, undefined, true, { onlyIfOnline: true });
}

/**
 * Same idea for a PPPoE line — CoA cannot hand a new Framed-IP-Address to a
 * session that is already up (that attribute only applies at the start of a
 * session), so an operator changing a subscriber's static IP needs their
 * live session kicked, not just radreply rewritten, for the new address to
 * actually take effect instead of waiting for whenever they next reconnect
 * on their own.
 */
export async function disconnectSubscriberSession(c, host, secret, username) {
  await coa(c, host, secret, username, null, undefined, true);
}

/**
 * Push a live speed change to the router.
 *
 * Best-effort by design: the caller is applying a payment or running the fair-use
 * sweep, and radreply is already correct, so the worst case is that the new speed
 * waits for the subscriber to reconnect. But the result is recorded rather than
 * thrown away — a CoA that never works is invisible otherwise, which is exactly
 * how it stayed broken before.
 */
async function coa(c, host, secret, user, rate, mode, disconnect = false, { onlyIfOnline = false, force = false } = {}) {
  // Target the live session if there is one. Without a session id the NAS has to
  // guess which login to change when a subscriber is connected more than once, and its
  // address is what a hotspot router matches a guest by.
  let sessionId;
  let framedIp;
  try {
    const { rows: [row] } = await c.query(
      `select acctsessionid, host(framedipaddress) as ip from radacct
        where username = $1 and acctstoptime is null
        order by acctstarttime desc limit 1`, [user]);
    sessionId = row?.acctsessionid;
    framedIp = row?.ip;
  } catch { /* radacct may be empty; CoA on username alone still works */ }
  if (!framedIp) {
    try {
      const { rows: [live] } = await c.query(
        `select host(address) as ip from live_sessions
          where username = $1 and seen_at > now() - interval '15 minutes'
          order by seen_at desc limit 1`, [user]);
      framedIp = live?.ip;
    } catch { /* the router-reported table may not have it either */ }
  }
  // Only a hotspot guest is matched by address. A PPPoE session is found by its id or username, and a CoA that also carries a
  // Framed-IP-Address makes the router look that address up among its hotspot hosts first: for a customer parked on the expired
  // range there is no such host, and every one of those requests came out as a red "Radius request for unknown ip" line.
  if (!onlyIfOnline) framedIp = undefined;
  // A PPPoE change for a customer the router does not currently report online has nothing to hit. The router answers each such
  // request with a red hotspot error line ("Radius request for unknown ip", "Radius with no ip provided"), and a stale accounting
  // row is not proof they are online. The router-reported session list is, so a customer not on it is skipped: their new speed or
  // address applies when they next connect, which is when it would have anyway.
  if (!onlyIfOnline && !force) {
    let seen = true;
    try {
      const { rowCount } = await c.query("select 1 from live_sessions where username = $1 and seen_at > now() - interval '5 minutes' limit 1", [user]);
      seen = rowCount > 0;
    } catch { /* no session list to consult: send as before */ }
    if (!seen) return { ok: true, skipped: true };
  }
  if (onlyIfOnline && !sessionId && !framedIp) return { ok: true, skipped: true };

  const result = await coaClient.send({
    host, secret, username: user, rate,
    // Matches the address-list name applyExpiredPool's firewall rule drops —
    // and the Mikrotik-Address-List reply attribute walledGarden sets for
    // future logins — so a session already in progress is cut off right now
    // rather than only from its next reconnect.
    addressList: mode === 'expired' ? 'ispblocking' : undefined,
    sessionId,
    framedIp,
    disconnect,
  });

  if (!result.ok) {
    console.warn(`coa: ${user} -> ${rate} failed on ${String(host).split('/')[0]}: ${result.error}`);
  }

  // Kept for the Routers screen, so a silently dead CoA path is visible. The
  // column records whether the router *answered*, which is the thing that breaks
  // wholesale — a NAK means it is listening and the secret matches, and is worth
  // distinguishing from silence even though the change did not apply.
  const answered = result.ok || result.code === 45 /* CoA-NAK */;
  try {
    await c.query(
      `update routers set coa_last_at = now(), coa_last_ok = $2, coa_last_error = $3
        where host = $1`,
      [host, answered, result.ok ? null : String(result.error ?? '').slice(0, 300)]);
  } catch { /* never let bookkeeping break the payment that triggered this */ }

  return result;
}
