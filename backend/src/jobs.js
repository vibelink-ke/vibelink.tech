import cron from 'node-cron';
import fs from 'node:fs/promises';
import { pool, enabledTenants } from './db.js';
import { send, sendViaPlatformGateway, orgVars } from './sms.js';
import * as email from './email.js';
import { fmtNairobi, fmtNairobiDate } from './nairobi-time.js';
import { generateDueBills } from './bills.js';
import { monthAward as eotmAward } from './eotm.js';
import { walledGarden, forgetVoucherAccess, expireVoucherNow, disconnectVoucherSession, ensureHotspotProfiles, forgetSubscriberCredentials, ensureMacRadiusLogin } from './radius.js';
import { enforceFup } from './fup.js';
import * as daraja from './payments/daraja.js';
import * as bank from './payments/bankstk.js';
import { dbBackup } from './backup.js';
import { ceilToMidnight, settleSubscriber } from './payments/apply.js';
import { activateSubscriber } from './radius.js';
import { withTenant } from './db.js';

/**
 * A job that throws must not take the process down with it — node-cron does not
 * catch rejections, and an unhandled one is fatal on Node 22+. Log and let the
 * next tick retry.
 */
const safely = (name, fn) => async () => {
  const started = Date.now();
  let ok = true;
  let error = null;
  try {
    await fn();
  } catch (e) {
    ok = false;
    error = e?.message ?? String(e);
    console.error(`job ${name} failed:`, error);
  }
  // Recorded so the dashboard can say what ran rather than showing a hardcoded
  // zero. Failures to write the record are swallowed: bookkeeping about a job
  // must never be the thing that breaks the job.
  try {
    await pool.query(
      'insert into job_runs (job, ok, error, ms) values ($1,$2,$3,$4)',
      [name, ok, error?.slice(0, 300) ?? null, Date.now() - started]);
    // Kept for a week. Long enough to see a pattern, short enough that a job
    // running every minute does not grow the table without limit.
    if (Math.random() < 0.02) {
      await pool.query("delete from job_runs where ran_at < now() - interval '7 days'");
      await pool.query("delete from audit_log where at < now() - interval '400 days'");
    }
  } catch { /* bookkeeping only */ }
};

/**
 * Keeps every router's log free of the red RADIUS error lines (see quietHotspotLog in routeros.js), from the server, so it reaches
 * all routers without a Configure on each. Runs a couple of minutes after the app starts and then hourly; a router already set is
 * left alone, one that cannot be reached is skipped until the next run. Five at a time, so a slow router never holds up the rest.
 */
export async function quietRouterLogs() {
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  const { rows } = await pool.query(
    `select r.id, r.tenant_id, r.role, r.name, r.host, r.api_port, r.service_user, r.service_password_enc, t.subdomain
       from routers r join tenants t on t.id = r.tenant_id
      where r.service_user is not null and r.service_password_enc is not null`);
  let changed = 0;
  const settings = new Map();
  const one = async (r) => {
    let conn;
    try {
      conn = await ros.connect({ host: String(r.host).split('/')[0], port: r.api_port ?? 8728, user: r.service_user, password: secrets.decrypt(r.service_password_enc), timeoutSec: 6 });
      changed += await ros.quietHotspotLog(conn);
      // PPPoE routers: a longer keepalive, so a short stall on a customer's line does not make the router drop and re-dial them.
      if (r.role === 'pppoe' || r.role === 'both') await ros.ensurePppoeKeepalive(conn, 60);
      // The voucher profiles (idle and keepalive never end a running voucher) on every hotspot router; a router already right is left alone.
      if (r.role === 'hotspot' || r.role === 'both') {
        if (!settings.has(r.tenant_id)) {
          const { rows: [hs] } = await pool.query('select multi_device, idle_timeout_sec, bind_mac, walled_garden from hotspot_settings where tenant_id=$1', [r.tenant_id]);
          settings.set(r.tenant_id, hs ?? null);
        }
        await ensureHotspotProfiles(conn, pool, r.tenant_id, settings.get(r.tenant_id));

        // The walled garden's ADDRESS layer is filled in when a router is Configured, by looking the sites up at that moment. Behind
        // Cloudflare those names answer with Cloudflare's addresses instead of the server's, so a router set up before that holds the
        // wrong ones, and guests were left relying on the name-based layer, which can miss. Looked up again here, from the server, so
        // the router follows whatever the names answer now; only the entries that differ are touched.
        const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();
        const portal = r.subdomain ? `${r.subdomain}.${root}` : null;
        const hosts = [...(settings.get(r.tenant_id)?.walled_garden ?? []), portal].filter(Boolean);
        if (hosts.length) await ros.applyWalledGarden(conn, hosts);
      }
    } catch { /* offline or no API access right now */ } finally { if (conn) ros.close(conn); }
  };
  for (let i = 0; i < rows.length; i += 5) await Promise.all(rows.slice(i, i + 5).map(one));
  if (changed) console.log(`quietRouterLogs: updated the log rules on ${changed} rule(s)`);
}

export function startJobs() {
  // Every 30s, not every 5 minutes: an expired hotspot voucher's bypassed
  // device (a TV with no login step to fail) had nothing else forcing it
  // offline promptly — up to 5 minutes of free access past what it paid
  // for. Cheap to run this often: both queries below are indexed lookups
  // scoped to just-expired rows, not a scan of every subscriber/voucher.
  cron.schedule('*/30 * * * * *', safely('expireAndSuspend', expireAndSuspend));
  cron.schedule('*/15 * * * *', safely('enforceFup', enforceFup));
  cron.schedule('* * * * *', safely('enforceHotspotDataCaps', enforceHotspotDataCaps));
  cron.schedule('*/3 * * * *', safely('expireStuckStkRequests', expireStuckStkRequests));
  cron.schedule('0 6 * * *',  safely('generateInvoices', generateInvoices));
  cron.schedule('15 6 * * *', safely('webServiceBilling', webServiceBilling));
  cron.schedule('0 8,12,18 * * *', safely('autoCharge', autoCharge));
  cron.schedule('0 9 * * *',  safely('remind', remind));
  cron.schedule('*/5 * * * *', safely('notifyExpired', notifyExpired));
  cron.schedule('*/1 * * * *', safely('watchdog', watchdog));
  // A clock-in nobody closed is closed after a working day (+6 h) and marked for a manager (attendance.js).
  // Customers are told by SMS when their ticket is opened, assigned (with the technician's details), started and resolved.
  cron.schedule('* * * * *', safely('notifyTicketCustomers', () => import('./ticket-updates.js').then((m) => m.notifyTicketCustomers())));
  // Contracts about to end: the admins are reminded before staff lose access (attendance.js).
  cron.schedule('0 8 * * *', safely('contractReminders', () => import('./attendance.js').then((m) => m.contractReminders())));
  cron.schedule('*/15 * * * *', safely('autoCloseShifts', () => import('./attendance.js').then((m) => m.autoCloseShifts())));
  cron.schedule('*/1 * * * *', safely('watchRadios', watchRadios));
  cron.schedule('*/10 * * * *', safely('countDeviceTraffic', countDeviceTraffic));
  // Late payment fees, for ISPs that switched them on (billing-extras.js).
  cron.schedule('30 7 * * *', safely('lateFees', () => import('./billing-extras.js').then((m) => m.chargeLateFees())));
  // CPU, memory and uptime of every online router, with alerts (router-health.js).
  cron.schedule('*/5 * * * *', safely('oltCheck', () => import('./olts.js').then((m) => m.checkAll())));
  // The ONUs of every OLT with SNMP on, every 2 minutes: status, light level, and which client each one feeds (olt-snmp.js).
  cron.schedule('*/2 * * * *', safely('oltSnmp', () => import('./olt-snmp.js').then((m) => m.pollAll())));
  cron.schedule('17 * * * *', safely('cpeBrands', () => import('./cpe-brand.js').then((m) => m.detectAll())));
  cron.schedule('2-59/5 * * * *', safely('routerHealth', () => import('./router-health.js').then((m) => m.sampleRouterHealth())));
  // SmartOLT: who is online (light, every 5 minutes), the full ONU list (hourly — SmartOLT limits it), and
  // disabling/enabling ONUs by payment status for tenants who switched that on.
  cron.schedule('*/5 * * * *', safely('smartoltStatuses', () => import('./smartolt.js').then((m) => m.syncAll('statuses'))));
  cron.schedule('7 * * * *', safely('smartoltDetails', () => import('./smartolt.js').then((m) => m.syncAll('full'))));
  cron.schedule('* * * * *', safely('smartoltEnforce', () => import('./smartolt.js').then((m) => m.enforceOnus())));
  cron.schedule('20 */5 * * *', safely('smartoltWanTr069', () => import('./smartolt.js').then((m) => m.wanToTr069())));
  cron.schedule('*/10 * * * *', safely('healRouters', healRouters));
  // Router log rules (no red RADIUS error lines): shortly after start, then hourly.
  cron.schedule('17 * * * *', safely('quietRouterLogs', quietRouterLogs));
  setTimeout(safely('quietRouterLogs', quietRouterLogs), 120000).unref?.();
  cron.schedule('*/2 * * * *', safely('autoProvisionNewRouters', autoProvisionNewRouters));
  cron.schedule('*/2 * * * *', safely('syncRouterQueues', syncRouterQueuesJob));
  // The per-customer PPP profiles nobody uses: cleared a minute after start, then every 30 minutes.
  const profileCleanup = safely('cleanupCustomerProfiles', async () => (await import('./router-queues.js')).cleanupCustomerProfilesAll());
  setTimeout(profileCleanup, 60000).unref?.();
  cron.schedule('17,47 * * * *', profileCleanup);
  // Every 10 minutes: which online PPPoE lines are connected but passing nothing and not answering (online, no internet).
  cron.schedule('*/10 * * * *', safely('checkOnlineLines', checkOnlineLines));
  // Every 2 minutes: is each radio, switch or ONU with an address answering a ping from the router it is locked to?
  cron.schedule('*/2 * * * *', safely('checkLinkDevices', checkLinkDevices));
  // Every 2 minutes: on routers with more than one internet link, which links are up and how much each has carried (alerts and statistics).
  cron.schedule('*/2 * * * *', safely('watchWanLinks', () => import('./wan-watch.js').then((m) => m.watchWanLinks({ notify: notifyOwner }))));
  // Every 15 minutes: look the sign-in page's address up again and tell each hotspot router (only if it changed), so a moved or CDN-fronted portal host cannot lock guests out.
  cron.schedule('*/15 * * * *', safely('refreshWalledGardens', refreshWalledGardens));
  cron.schedule('*/10 * * * *', safely('syncHotspotLoginPages', syncHotspotLoginPages));
  // Every 2 minutes: find the routers chained behind each hotspot router (by MAC) and watch them.
  cron.schedule('*/2 * * * *', safely('watchChainedRouters', watchChained));
  // Every 10 minutes: remind the customer and the technician about a booked visit in the next few hours.
  cron.schedule('*/10 * * * *', safely('sendVisitReminders', sendVisitReminders));
  // Every 5 minutes: add what each PPPoE session has moved since the last pass to the client's daily usage.
  cron.schedule('*/5 * * * *', safely('accumulateUsage', accumulateUsage));
  // Every 30s, the routers' own lists of who is connected are written into the system, so nobody has to drop and redial to be seen.
  cron.schedule('*/30 * * * * *', safely('syncOnlineCustomers', syncOnlineCustomersJob));
  // TR-069: pull the ACS's device list, link newly-seen devices to whichever subscriber's serial matches, and
  // give a freshly-linked device its first WiFi/PPPoE. GenieACS is shared infra, so this reads its device list
  // once and then does the per-tenant matching/provisioning — not once per tenant.
  cron.schedule('*/2 * * * *', safely('syncTr069Devices', syncTr069DevicesJob));
  // Every minute: each tenant has their own payout time (Nairobi), midnight by default.
  cron.schedule('* * * * *', safely('settleTenants', settleTenants));
  cron.schedule('*/30 * * * *', safely('watchStuckPayouts', watchStuckPayouts));
  cron.schedule('0 1 * * *', safely('generateMonthlyCharges', generateMonthlyCharges));
  // Statements are raised on the last day of the month (30th/31st, 28th/29th in February), at 23:55 Nairobi. Fires at
  // :55 of every hour on days 28-31 so it does not depend on the server's own timezone; the job checks the Nairobi
  // clock itself. The 1am run above stays as the catch-up for a month that was missed.
  cron.schedule('55 * 28-31 * *', safely('generateMonthEndCharges', generateMonthEndCharges));
  cron.schedule('*/5 * * * *', safely('closeStaleSessions', closeStaleSessions));
  cron.schedule('0 20 * * *', safely('ownerBrief', ownerBrief));
  // Tenant billing is WHMCS's job now. Vibelink used to raise its own SaaS
  // invoices and chase them; two systems invoicing the same customer is how
  // someone gets billed twice and suspended over an invoice they already paid
  // elsewhere. Only licence_ends remains — WHMCS moves it, this acts on it.
  cron.schedule('*/10 * * * *', safely('expireTenantLicences', expireTenantLicences));
  cron.schedule('*/5 * * * *', safely('lockNewPppoeMacs', lockNewPppoeMacs));
  cron.schedule('*/5 * * * *', safely('checkSlaBreaches', checkSlaBreaches));
  // 3am local — after the day's invoicing/charging runs, before the 6am invoice
  // generation for the *next* day, so the dump reliably lands in the quiet gap.
  // Every midnight (Nairobi): a copy of the whole day, taken before anything the next day changes.
  cron.schedule('0 0 * * *', safely('dbBackup', dbBackup));
  cron.schedule('30 3 * * *', safely('purgeExpiredVouchers', purgeExpiredVouchers));
  cron.schedule('*/5 * * * *', safely('restoreDeviceLogins', restoreDeviceLogins));
  cron.schedule('*/30 * * * *', safely('expireUnusedVouchers', expireUnusedVouchers));
  cron.schedule('7 * * * *', safely('holidayGreetings', holidayGreetings));
  cron.schedule('45 3 * * *', safely('dataRetention', dataRetention));
  cron.schedule('0 4 * * *', safely('dormantSweep', dormantSweep));
  cron.schedule('15 6 * * *', safely('generateMonthlyBills', generateMonthlyBills));
  cron.schedule('*/1 * * * *', safely('pollWireguardStatus', pollWireguardStatus));
  // Tenants on the platform SMS gateway whose balance is low are told (sms-low-alert.js). Off until the platform owner switches it on.
  cron.schedule('20 * * * *', safely('lowSmsBalance', async () => (await import('./sms-low-alert.js')).lowSmsBalanceJob()));
  // The sales demo is not reset from here: it lives in its own database, and the demo API reseeds it there (demo-db.js).
  // Every 6 hours, not continuously: this calls out to a third-party IP-to-ISP
  // service per router, so it is deliberately paced rather than run on the
  // same tight loop as the ping watchdog.
  cron.schedule('*/10 * * * *', safely('detectUpstreamProviders', detectUpstreamProviders));
  // Every minute: a customer dialling in from the wrong router is dropped a second after they
  // authenticate and redials, so the sooner they are moved the sooner they stay up. Not on every
  // RADIUS auth, which would put a database write on the hot path.
  cron.schedule('* * * * *', safely('autoRelocateSubscribers', autoRelocateSubscribers));
  // Once, early on the 1st — last month is over by then in every timezone this platform runs in, so there is
  // nothing left to arrive that could change who won.
  cron.schedule('10 6 1 * *', safely('employeeOfTheMonth', employeeOfTheMonth));
}

/**
 * A PPPoE customer with valid details who dials in from a router they are not assigned
 * to is assigned to it: their router is set to the one they actually came from, and they
 * are given an address from that router's pool. Two cases, one rule:
 *
 *   - no router on file (never assigned, imported, or the router was deleted);
 *   - a different one of the SAME tenant's routers than the one on file, which is almost
 *     certainly a relocation (a house move, plugging into a nearer tower).
 *
 * Only the tenant's own routers are ever matched — a NAS that belongs to nobody in the
 * tenant is a stranger and is ignored. Left alone, every later sync resolves their pool
 * and address against the wrong router, and the session comes up and is dropped a second
 * later ("could not determine remote IP address"), which is also why this looks at
 * sessions that have already ended: such a customer never holds one open. The most recent
 * session decides, so a customer who is back on their own router is not moved again, and
 * one moved in the last half hour is left where they are, so two routers dialling the same
 * login cannot make it flip back and forth.
 *
 * activateSubscriber for a customer in service: it recomputes their Framed-IP-Address for
 * the new router's pool and forces a reconnect by CoA when the address changes (it cannot
 * be handed to a live session any other way). For anyone else (expired, paused, suspended)
 * the walled garden is re-applied instead: activateSubscriber also lifts a block, and
 * moving router must never do that.
 */
export async function autoRelocateSubscribers() {
  const { rows } = await pool.query(
    `select distinct on (s.id)
            s.id as subscriber_id, s.tenant_id, s.pppoe_user, s.status, s.account_code,
            s.router_id as old_router_id, old_r.name as old_router_name,
            new_r.id as new_router_id, new_r.name as new_router_name,
            (select count(*) from routers r2 where r2.tenant_id = s.tenant_id) as tenant_routers
       from radacct a
       join subscribers s on s.pppoe_user = a.username and s.pppoe_user is not null and s.service = 'pppoe'
       join routers new_r on new_r.tenant_id = s.tenant_id and host(new_r.host) = host(a.nasipaddress)
       left join routers old_r on old_r.id = s.router_id
      where (a.acctstoptime is null or a.acctstarttime > now() - interval '10 minutes')
        and s.tenant_id in (${enabledTenants})
      order by s.id, a.acctstarttime desc`,
    ['autoRelocateSubscribers']);

  const { queueRouterSync } = await import('./router-queues.js');
  for (const row of rows) {
    if (row.new_router_id === row.old_router_id) continue;
    // A single-router tenant has nowhere else a real session could come from, unless the
    // customer has no router at all.
    if (Number(row.tenant_routers) <= 1 && row.old_router_id) continue;

    const { rows: [recent] } = await pool.query(
      `select 1 from activity_log
        where subscriber_id=$1 and action='Moved to another router' and created_at > now() - interval '30 minutes'`,
      [row.subscriber_id]);
    if (recent) continue;

    await withTenant(row.tenant_id, async (c) => {
      await c.query('update subscribers set router_id=$2 where id=$1', [row.subscriber_id, row.new_router_id]);
      if (['active', 'grace'].includes(row.status)) await activateSubscriber(c, row.tenant_id, row.subscriber_id);
      else await walledGarden(c, row.tenant_id, row.subscriber_id);
      await c.query(
        `insert into activity_log (tenant_id, subscriber_id, account_code, actor, action, detail)
         values ($1,$2,$3,'system','Moved to another router',$4)`,
        [row.tenant_id, row.subscriber_id, row.account_code,
         `${row.old_router_name ?? 'No router on file'} → ${row.new_router_name} (dialled in from it)`]);
    });
    // Both towers' queues follow the customer.
    queueRouterSync(row.tenant_id, row.new_router_id);
    if (row.old_router_id) queueRouterSync(row.tenant_id, row.old_router_id);
    console.log(`autoRelocateSubscribers: ${row.pppoe_user} moved from `
      + `${row.old_router_name ?? '(no router on file)'} to ${row.new_router_name}`);
  }
}

/**
 * Keep routers.upstream_provider current without anyone typing it in.
 *
 * Only 'auto' rows are touched — a 'manual' one is an operator's deliberate
 * correction and stays put until they clear it themselves (PUT /api/routers/:id
 * resets it to 'auto' when the field is emptied). Re-checks every router on
 * this cadence rather than only once, since an ISP outage or a site moved to
 * a different upstream should eventually be reflected without anyone editing
 * it by hand.
 */
export async function detectUpstreamProviders() {
  const { rows } = await pool.query(
    `select id, tenant_id, host, api_port, service_user, service_password_enc
       from routers
      where upstream_source = 'auto'
        and status = 'up'
        and service_user is not null
        and service_password_enc is not null
        -- a router with no answer yet is tried again every half hour; one that has an answer is re-checked every 6 hours
        and ((upstream_provider is null and coalesce(upstream_tried_at, 'epoch') < now() - interval '30 minutes')
          or (upstream_provider is not null and coalesce(upstream_checked_at, 'epoch') < now() - interval '6 hours'))
        and tenant_id in (${enabledTenants})`, ['detectUpstreamProviders']);

  const secrets = await import('./secrets.js');
  const { detectRouterUpstream } = await import('./upstream.js');

  for (const r of rows) {
    const password = secrets.decrypt(r.service_password_enc);
    await pool.query('update routers set upstream_tried_at = now() where id = $1', [r.id]);
    const result = await detectRouterUpstream(r, password);
    if (!result) continue;
    await pool.query(
      `update routers set upstream_provider=$2, upstream_checked_at=now(), upstream_public_ip=$3
         where id=$1`, [r.id, result.provider, result.ip]);
  }
}

/**
 * wg_peers.last_handshake/rx_bytes/tx_bytes existed as columns and were
 * already returned by GET /api/routers/wg-peers, but nothing ever wrote to
 * them — `wg show` only means anything from inside the wireguard container,
 * which this one is not. The wireguard container's own custom-cont-init.d
 * script (infra/wireguard/custom-cont-init.d/wg-sync-loop.sh) drops the
 * result to a file on the host directory both containers mount at
 * /config/wg_confs; this just reads it back and reconciles by public key.
 *
 * Missing entirely (container not yet updated, or genuinely never
 * handshaked) is not an error — every peer just keeps whatever it last had,
 * same as a router this job has never heard from.
 */
async function pollWireguardStatus() {
  let entries;
  try {
    const raw = await fs.readFile('/config/wg_confs/status.json', 'utf8');
    entries = JSON.parse(raw);
  } catch { return; }
  if (!Array.isArray(entries)) return;

  for (const e of entries) {
    if (!e?.publicKey) continue;
    const handshake = Number(e.latestHandshake) || 0;
    await pool.query(
      `update wg_peers set
         last_handshake = case when $2 > 0 then to_timestamp($2) else last_handshake end,
         rx_bytes = coalesce($3, rx_bytes), tx_bytes = coalesce($4, tx_bytes)
       where public_key = $1`,
      [e.publicKey, handshake, Number(e.rxBytes) || 0, Number(e.txBytes) || 0]);
  }
}

/**
 * Lock a fresh PPPoE line to whatever MAC it first actually dials in from.
 *
 * Nothing in the login path itself can do this — FreeRADIUS authenticates
 * directly against radcheck/radreply without this app in the loop, so there
 * is no single moment a "first successful login" event reaches here. What
 * does reach here is radacct, which FreeRADIUS's own accounting query
 * writes to on every session start — this just notices the ones belonging
 * to a line that has not been locked yet and locks them.
 */
async function lockNewPppoeMacs() {
  const { rows } = await pool.query(`
    select s.id, s.tenant_id, s.pppoe_user,
           (select a.callingstationid from radacct a
             where a.username = s.pppoe_user and a.callingstationid is not null
             order by a.acctstarttime desc limit 1) as mac
      from subscribers s
     where s.service = 'pppoe' and s.pppoe_user is not null and s.locked_mac is null
       and s.tenant_id in (${enabledTenants})`, ['lockNewPppoeMacs']);
  // The FreeRADIUS site config checks subscribers.locked_mac directly on
  // every auth — nothing else needs telling once it's set here.
  for (const s of rows) {
    if (!s.mac) continue;
    await pool.query('update subscribers set locked_mac=$2 where id=$1', [s.id, s.mac]);
  }
}


/**
 * A PPPoE subscriber whose access is about to lapse but who already has
 * enough wallet credit — subscribers.credit, leftover from rounding on a
 * past payment (payments/apply.js's settleSubscriber) — to cover another
 * full period renews on the spot instead of sliding into grace/expired and
 * waiting for a fresh payment. Runs first, every 5 minutes alongside
 * expireAndSuspend, so a covered wallet balance means the midnight cutover
 * (ceilToMidnight) never actually costs that customer their connection.
 */
/**
 * A customer with several lines (a house and a shop, tagged by line_label)
 * shares one pooled wallet across all of them (account_wallets) — a line
 * expiring here can be funded by credit that a *different* line on the same
 * account left behind, not only its own. Any due service, not only PPPoE:
 * the old version's hand-rolled extend logic only ever understood PPPoE
 * (it hardcoded ceilToMidnight and never re-enabled RADIUS on the router),
 * so this now goes through settleSubscriber — the same, already-correct
 * per-service logic every ordinary payment uses — plus activateSubscriber,
 * which the old version never called at all.
 */
async function renewFromWallet() {
  const { rows: accounts } = await pool.query(
    `select distinct s.tenant_id, s.account_code
       from subscribers s
       join account_wallets w on w.tenant_id = s.tenant_id and w.account_code = s.account_code
       join plans p on p.id = s.plan_id
      where s.status in ('active','grace','expired') and s.expires_at < now()
        and coalesce(s.custom_price, p.price) > 0 and w.balance > 0
        and s.tenant_id in (${enabledTenants})`, ['expireAndSuspend']);

  for (const { tenant_id, account_code } of accounts) {
    await withTenant(tenant_id, async (c) => {
      // Loops because funding one line changes what the pool can still
      // afford for the next — soonest-overdue first, stopping the moment a
      // line's settlement comes back partial (not enough left to fund it).
      for (;;) {
        const { rows: [due] } = await c.query(
          `select s.id from subscribers s join plans p on p.id=s.plan_id
             where s.tenant_id=$1 and s.account_code=$2
               and s.status in ('active','grace','expired') and s.expires_at < now()
               and coalesce(s.custom_price, p.price) > 0
             order by s.expires_at asc limit 1`,
          [tenant_id, account_code]);
        if (!due) break;
        const r = await settleSubscriber(c, tenant_id, due.id, 0, null, null, { preferCurrentPrice: true });
        if (r.partial) break;
        await activateSubscriber(c, tenant_id, due.id);
        await c.query(
          `insert into activity_log (tenant_id, subscriber_id, account_code, actor, action, detail)
           values ($1,$2,$3,'system','Auto-renewed from wallet',$4)`,
          [tenant_id, due.id, account_code, `Renewed to ${fmtNairobi(r.expires)} using the account's pooled wallet — KES ${r.balance} remaining`]);
      }
    });
  }
}

/** Grace -> walled garden -> suspended, with no human in the loop. */
export async function expireAndSuspend() {
  await renewFromWallet();
  const { rows } = await pool.query(
    `select id, tenant_id, expires_at from subscribers
     where status in ('active','grace') and expires_at < now()
       and tenant_id in (${enabledTenants})`, ['expireAndSuspend']);
  for (const s of rows) {
    const hours = (Date.now() - new Date(s.expires_at)) / 36e5;
    const next = hours < 24 ? 'grace' : 'expired';
    // Only if they are still overdue: a customer who paid since the list above was read is left as they are.
    const { rowCount: moved } = await pool.query(
      `update subscribers set status=$2 where id=$1 and status in ('active','grace') and expires_at < now()`, [s.id, next]);
    if (!moved) continue;
    if (next === 'expired') {
      await walledGarden(pool, s.tenant_id, s.id)
        .catch((e) => console.error('expireAndSuspend: walledGarden failed for', s.id, '—', e.message));
    }
  }
  /**
   * Re-applied to every subscriber already sitting at status='expired', not
   * only the ones that just transitioned above — a walledGarden call that
   * silently failed the one time it ran (the swallowed .catch this used to
   * have) left an account permanently stuck showing 'expired' in the app
   * while RADIUS kept handing out its full plan rate, because the query
   * above only ever catches a transition into 'expired', never one already
   * sitting there. walledGarden's own writes are idempotent upserts, so
   * redoing them here every run is cheap and makes that state self-heal on
   * the next tick instead of staying wrong until someone notices a customer
   * who should be cut off is still online at full speed.
   */
  const { rows: stillExpired } = await pool.query(
    `select id, tenant_id from subscribers
      where status='expired' and tenant_id in (${enabledTenants})`, ['expireAndSuspend']);
  for (const s of stillExpired) {
    await walledGarden(pool, s.tenant_id, s.id, { heal: true })
      .catch((e) => console.error('expireAndSuspend: walledGarden retry failed for', s.id, '—', e.message));
  }
  // The reverse: a customer who is paid up (active, or in the first day of grace) but still has the block or the 1k/1k rate in RADIUS. It is put back
  // the way a payment does it, which also drops the session still carrying the block.
  const { rows: stuck } = await pool.query(
    `select s.id, s.tenant_id from subscribers s
      where s.status in ('active','grace') and s.pppoe_user is not null and s.tenant_id in (${enabledTenants})
        and exists (select 1 from radreply r where r.tenant_id = s.tenant_id and r.username = s.pppoe_user
                      and ((r.attribute = 'Mikrotik-Address-List' and r.value = 'ispblocking') or (r.attribute = 'Mikrotik-Rate-Limit' and r.value = '1k/1k')))
      limit 25`, ['expireAndSuspend']);
  for (const s of stuck) {
    await withTenant(s.tenant_id, (c) => activateSubscriber(c, s.tenant_id, s.id))
      .then(() => console.log('expireAndSuspend: took a paid-up customer off the block list', s.id))
      .catch((e) => console.error('expireAndSuspend: could not unblock', s.id, '—', e.message));
  }
  /**
   * unbindDeviceByMac is best-effort by design (the DB status change below
   * must not depend on a router being reachable) — but the query used to
   * only ever match status='in_use', and this same function flips that to
   * 'expired' a few lines down, in the very same run. A router that failed
   * to answer here (a timeout, a brief network blip — exactly what
   * best-effort exists to tolerate) got exactly one attempt: the next run
   * only ever looks for 'in_use' again, and this voucher is 'expired' for
   * good by then. Nothing ever retried it, so a device someone paid to
   * unblock stayed bypassed indefinitely — bound, still browsing, for a
   * plan that had long since run out.
   *
   * unbound_at is what makes an 'expired' retry safe rather than unbounded:
   * voucher_devices rows are kept forever as history (never deleted), so
   * retrying every row that ever belonged to an expired voucher would mean
   * a live router connection, every 30 seconds, for every device this
   * tenant has ever bound — most of them long since actually unbound.
   * Scoping to unbound_at is null keeps this to genuinely outstanding work:
   * set the moment a router confirms the unbind, permanently excluding that
   * row from every future run.
   */
  const { rows: expiringDevices } = await pool.query(
    `select d.id as device_row_id, d.mac, r.host, r.secret, r.api_port, r.service_user, r.service_password_enc
       from vouchers v
       join voucher_devices d on d.voucher_id = v.id
       join routers r on r.id = d.router_id
      where v.status in ('in_use','expired') and v.expires_at < now() and d.unbound_at is null
        and v.tenant_id in (${enabledTenants})
        and r.service_user is not null and r.service_password_enc is not null`,
    ['expireAndSuspend']);
  if (expiringDevices.length) {
    const ros = await import('./routeros.js');
    const secrets = await import('./secrets.js');
    for (const d of expiringDevices) {
      try {
        const password = secrets.decrypt(d.service_password_enc);
        const conn = await ros.connect({
          host: String(d.host).split('/')[0], port: d.api_port ?? 8728,
          user: d.service_user, password, timeoutSec: 8,
        });
        try { await ros.unbindDeviceByMac(conn, { mac: d.mac }); } finally { ros.close(conn); }
        await pool.query('update voucher_devices set unbound_at=now() where id=$1', [d.device_row_id]);
      } catch (e) {
        console.warn('unbindDeviceByMac failed for', d.mac, '—', e.message);
      }
    }
  }

  // A week after a device's plan expired, give its reserved IP back. Until then the static lease stays, so the same
  // TV or console comes back on the same address (and is re-bound on it) the moment it pays again. Not released while
  // the device holds a newer voucher.
  const { rows: lapsedLeases } = await pool.query(
    `select d.id as device_row_id, d.mac, r.host, r.api_port, r.service_user, r.service_password_enc
       from voucher_devices d
       join vouchers v on v.id = d.voucher_id
       join routers r on r.id = d.router_id
      where d.unbound_at is not null and d.lease_released_at is null
        and v.expires_at < now() - interval '7 days'
        and v.tenant_id in (${enabledTenants})
        and r.service_user is not null and r.service_password_enc is not null
        and not exists (select 1 from voucher_devices d2 join vouchers v2 on v2.id = d2.voucher_id
                         where d2.mac = d.mac and d2.router_id = d.router_id and v2.expires_at >= now() - interval '7 days')`,
    ['expireAndSuspend']);
  if (lapsedLeases.length) {
    const ros = await import('./routeros.js');
    const secrets = await import('./secrets.js');
    for (const d of lapsedLeases) {
      try {
        const conn = await ros.connect({
          host: String(d.host).split('/')[0], port: d.api_port ?? 8728,
          user: d.service_user, password: secrets.decrypt(d.service_password_enc), timeoutSec: 8,
        });
        try { await ros.releaseDeviceLease(conn, { mac: d.mac }); } finally { ros.close(conn); }
        await pool.query('update voucher_devices set lease_released_at = now() where id = $1', [d.device_row_id]);
      } catch (e) {
        console.warn('releaseDeviceLease failed for', d.mac, '-', e.message);
      }
    }
  }

  await pool.query(
    `update vouchers set status='expired'
     where status='in_use' and expires_at < now() and tenant_id in (${enabledTenants})`,
    ['expireAndSuspend']);
}

/**
 * Old data that nothing reads any more, cleared once a day so the database does not grow for ever.
 *
 *   login attempts (radpostauth)   30 days   — every RADIUS login try, good or bad; only useful for
 *                                              working out a recent "why can't they log in"
 *   finished accounting records    180 days  — radacct and the sessions copied from it. A voucher's or a
 *                                              client's usage is read from these, so six months of history stays
 *   job run log                    7 days
 *
 * Only finished sessions are ever removed, and the delete goes in slices so a big table never holds a
 * lock for long. Live sessions, clients, payments, tickets and messages are not touched here.
 */
async function dataRetention() {
  const purge = async (label, table, where) => {
    let total = 0;
    for (let i = 0; i < 40; i++) {
      const { rowCount } = await pool.query(
        `delete from ${table} where ctid in (select ctid from ${table} where ${where} limit 20000)`);
      total += rowCount;
      if (rowCount < 20000) break;
    }
    if (total) console.log(`dataRetention: removed ${total} ${label}`);
  };
  await purge('login attempts', 'radpostauth', "authdate < now() - interval '30 days'");
  await purge('finished accounting records', 'radacct', "acctstoptime is not null and acctstoptime < now() - interval '180 days'");
  await purge('finished sessions', 'sessions', "stopped_at is not null and stopped_at < now() - interval '180 days'");
  await purge('old job runs', 'job_runs', "ran_at < now() - interval '7 days'");
}

/**
 * The "Auto-purge expired vouchers" toggle on the Vouchers screen used to
 * be pure decoration — checked by default, describing this exact job by
 * name in its own detail text, and wired to nothing at all. Flipping it did
 * nothing either way; the only thing that ever deleted an expired voucher
 * was an operator remembering to press "Purge expired" themselves. This is
 * what makes the toggle true.
 *
 * A day's delay (expires_at < now() - 24h, not just status='expired') on
 * purpose: expireAndSuspend above marks a voucher expired the moment its
 * time runs out, but a customer disputing a charge or an operator checking
 * "did this code ever actually get used" needs it to still be there
 * shortly after, not gone within the same 5-minute sweep that expired it.
 * tenant_id in (${enabledTenants}) already means suspended/readonly tenants
 * are skipped, same as every other job here.
 */
/**
 * Holiday greetings (holidays.js), checked hourly: each ISP that switched them on greets its customers on its
 * country's holidays at its chosen hour; and when the platform owner switched it on, each ISP's owner is emailed a
 * greeting from the platform. Every greeting is claimed in holiday_greetings_log first, so none goes out twice.
 */
async function holidayGreetings() {
  const h = await import('./holidays.js');
  const { rows: tenants } = await pool.query(
    `select id, name, country, timezone, holiday_greetings from tenants
      where id in (${enabledTenants}) and coalesce((holiday_greetings->>'enabled')::boolean, false)`, ['holidayGreetings']);
  for (const t of tenants) {
    const r = await h.sendTenantGreeting(t).catch((e) => { console.error('holiday greeting', t.id, e.message); return null; });
    if (r) console.log(`holidayGreetings: ${t.name}: ${r.holiday} sent to ${r.sent}`);
  }
  await h.greetIsps().catch((e) => console.error('holiday greetings to ISPs:', e.message));
}

async function purgeExpiredVouchers() {
  await pool.query("delete from usage_buckets where bucket < now() - interval '8 days'").catch(() => {});
  // left join, not join: a tenant with no hotspot_settings row yet (the
  // column's own default is true) must still get the default behaviour,
  // not be silently skipped for having no row to match at all.
  const { rows: doomed } = await pool.query(
    `select v.id, v.code, v.mac, v.tenant_id from vouchers v
       left join hotspot_settings hs on hs.tenant_id = v.tenant_id
      where v.status='expired' and v.expires_at < now() - interval '24 hours'
        and coalesce(hs.auto_purge_vouchers, true) = true
        and v.tenant_id in (${enabledTenants})`,
    ['purgeExpiredVouchers']);
  if (!doomed.length) return;

  await pool.query('delete from vouchers where id = any($1::uuid[])', [doomed.map((v) => v.id)]);

  // One tenant at a time — codes are only unique per tenant, so a batch
  // DELETE across tenants would need the same WHERE username=... AND
  // tenant_id=... pairing forgetVoucherAccess already does per call.
  const byTenant = new Map();
  for (const v of doomed) {
    if (!byTenant.has(v.tenant_id)) byTenant.set(v.tenant_id, { codes: [], macs: [] });
    byTenant.get(v.tenant_id).codes.push(v.code);
    if (v.mac) byTenant.get(v.tenant_id).macs.push(v.mac);
  }
  for (const [tenantId, { codes, macs }] of byTenant) {
    await forgetVoucherAccess(pool, codes, tenantId, macs);
  }
  await restoreDeviceLogins().catch((e) => console.error('restoreDeviceLogins:', e.message));
}

/**
 * A running voucher whose device is known but has no MAC login (lost to the old purge bug above, or a write that
 * failed) gets it back, so the device reconnects without its code again. Cheap: only vouchers missing one are touched.
 */
async function restoreDeviceLogins() {
  const { rows } = await pool.query(
    `select v.tenant_id, v.code from vouchers v
      where v.status = 'in_use' and v.mac is not null and v.expires_at > now()
        and v.tenant_id in (${enabledTenants})
        and not exists (select 1 from radcheck r where r.tenant_id = v.tenant_id and r.username = upper(v.mac::text))
      limit 500`, ['restoreDeviceLogins']);
  for (const v of rows) await ensureMacRadiusLogin(pool, v.tenant_id, v.code).catch(() => {});
  if (rows.length) console.log(`restoreDeviceLogins: gave ${rows.length} device(s) their login back`);
}

/**
 * Expire bought codes that were never used.
 *
 * With voucher_expiry='login' a code's clock starts at first login, so a code
 * nobody types in never runs out by itself and just accumulates. Hotspot →
 * Vouchers lets a tenant say how long an unredeemed code stays valid: one figure
 * for ordinary plans and a shorter one for plans under a day (an hour-long code
 * is not worth holding for a week).
 *
 * Only codes that came from a payment are touched. A printed batch is expected
 * to sit unused for as long as it takes to sell, and expiring it would quietly
 * throw stock away. The customer's payment stays on record either way — the code
 * simply stops being accepted, and the nightly purge removes it a day later like
 * any other expired code.
 */
async function expireUnusedVouchers() {
  const { rows } = await pool.query(
    `select v.tenant_id, v.code
       from vouchers v
       join plans p on p.id = v.plan_id
       join hotspot_settings hs on hs.tenant_id = v.tenant_id
      cross join lateral (
        select case when p.duration_min < 1440 then hs.unused_expire_short_days
                    else hs.unused_expire_days end as days) d
      where v.status = 'unused'
        and d.days is not null
        and v.created_at < now() - d.days * interval '1 day'
        and exists (select 1 from payments pay where pay.voucher_id = v.id)
        and v.tenant_id in (${enabledTenants})`,
    ['expireUnusedVouchers']);

  let expired = 0;
  for (const v of rows) {
    // Guarded on status again: a customer who logged in a moment ago must not be cut off.
    const { rowCount } = await pool.query(
      "update vouchers set status='expired', expires_at=now() where tenant_id=$1 and code=$2 and status='unused'",
      [v.tenant_id, v.code]);
    if (!rowCount) continue;
    await expireVoucherNow(pool, v.tenant_id, v.code);
    expired += 1;
  }
  if (expired) console.log(`expireUnusedVouchers: expired ${expired} unused code(s)`);
}

/**
 * SLA policies (Support -> SLA management) have always been fully
 * configurable — name, priority, respond/resolve minutes, who to escalate
 * to — and nothing ever enforced them. A ticket's due_at stayed null until
 * an operator typed a date in by hand (see the sla_policy_id wiring added
 * to POST /api/tickets), and even with a due date set, nothing ever told
 * anyone it had passed. The screen configured rules that governed nothing.
 *
 * Runs every five minutes, same cadence as the other short-interval jobs
 * here. sla_breach_notified is what makes this fire once per breach rather
 * than every single run for as long as a ticket stays overdue — the PATCH
 * route clears it if the ticket is reopened or its due date is pushed out,
 * so a genuinely new breach can still notify again.
 */
async function checkSlaBreaches() {
  const { rows } = await pool.query(
    `select t.id, t.tenant_id, t.number, t.subject, t.priority, sp.escalate_to
       from tickets t
       join sla_policies sp on sp.id = t.sla_policy_id
      where t.due_at < now() and t.status <> 'resolved' and not t.sla_breach_notified
        and t.tenant_id in (${enabledTenants})`,
    ['checkSlaBreaches']);

  for (const t of rows) {
    const body = `SLA breached: ${t.number} "${t.subject}" (${t.priority}) is past its resolve-by time.`;
    let sent = false;
    if (t.escalate_to) {
      const { rows: [staffRow] } = await pool.query(
        'select phone from staff where id=$1 and tenant_id=$2', [t.escalate_to, t.tenant_id]);
      if (staffRow?.phone) {
        await send(t.tenant_id, staffRow.phone, 'custom', { body }).catch(() => {});
        sent = true;
      }
    }
    // No escalate_to configured, or that staff member has no phone on file —
    // same fallback notifyOwner already is for the router watchdog: the
    // rota number if one is set, otherwise the account owner.
    if (!sent) await notifyOwner(t.tenant_id, body);
    // Past its resolve-by time is an automatic escalation (ticket-extras.js): the flag shows on the Tickets screen.
    await pool.query('update tickets set sla_breach_notified=true, escalated_at=coalesce(escalated_at, now()) where id=$1', [t.id]);
  }
}

const HOTSPOT_MB = 1024 * 1024;

/**
 * Hotspot plans have always let an operator set a data cap
 * (plans.data_cap_mb) — the same as PPPoE's own fair-use policies — and
 * nothing ever measured a voucher's usage against it. vouchers.data_used_mb
 * existed and sat at its default 0 forever; a voucher sold as "1 day, 1GB"
 * behaved exactly like an uncapped one, because nothing here ever checked.
 *
 * Usage comes from `sessions` (voucher_id), the same RADIUS-accounting
 * mirror enforceFup already reads for PPPoE subscribers via subscriber_id.
 * Every in-use voucher with a cap gets data_used_mb kept current regardless
 * of whether it's over — that part is pure bookkeeping the operator should
 * be able to trust even for a voucher nowhere near its limit.
 */
async function enforceHotspotDataCaps() {
  const { rows } = await pool.query(
    `select v.id, v.tenant_id, v.code, v.mac,
            -- From RADIUS accounting, by the code typed and by the device's MAC login.
            -- (sessions.voucher_id was never filled in, so this used to read 0 for every
            -- voucher and no data cap was ever enforced.)
            (select coalesce(sum(coalesce(ra.acctinputoctets, 0) + coalesce(ra.acctoutputoctets, 0)), 0)
               from radacct ra
              where ra.username in (v.code, upper(v.mac::text))
                and exists (select 1 from routers rr where rr.tenant_id = v.tenant_id and rr.host = ra.nasipaddress)
                and (v.starts_at is null or ra.acctstarttime >= v.starts_at - interval '1 minute')) as bytes,
            p.data_cap_mb
       from vouchers v
       join plans p on p.id = v.plan_id
      where v.status='in_use' and p.data_cap_mb is not null and p.data_cap_mb > 0
        and v.tenant_id in (${enabledTenants})`,
    ['enforceHotspotDataCaps']);
  if (!rows.length) return;

  const capBreached = [];
  for (const v of rows) {
    const usedMb = Math.round(Number(v.bytes) / HOTSPOT_MB);
    await pool.query('update vouchers set data_used_mb=$2 where id=$1', [v.id, usedMb]);
    if (usedMb >= Number(v.data_cap_mb)) capBreached.push(v);
  }
  if (!capBreached.length) return;

  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');

  for (const v of capBreached) {
    // Blocks the *next* login immediately — see expireVoucherNow's own
    // comment on why the original (later) Expiration has to be overwritten,
    // not just the vouchers row.
    await expireVoucherNow(pool, v.tenant_id, v.code);

    if (v.mac) {
      // A MAC-bound device (the TV/console bypass flow) never went through
      // RADIUS at all — same unbind expireAndSuspend already uses for a
      // time-based expiry, just triggered by the data cap instead.
      const { rows: [d] } = await pool.query(
        `select r.host, r.secret, r.api_port, r.service_user, r.service_password_enc
           from voucher_devices dv join routers r on r.id = dv.router_id
          where dv.voucher_id=$1 and r.service_user is not null and r.service_password_enc is not null
          limit 1`, [v.id]);
      if (d) {
        try {
          const password = secrets.decrypt(d.service_password_enc);
          const conn = await ros.connect({
            host: String(d.host).split('/')[0], port: d.api_port ?? 8728,
            user: d.service_user, password, timeoutSec: 8,
          });
          try { await ros.unbindDeviceByMac(conn, { mac: v.mac }); } finally { ros.close(conn); }
        } catch (e) {
          console.warn('data-cap unbindDeviceByMac failed for', v.mac, '—', e.message);
        }
      }
    } else {
      // A regular hotspot login — kick whatever is live right now, or the
      // Expiration rewrite above only stops the next attempt while this
      // session keeps flowing until RouterOS's own Session-Timeout ends it,
      // which could be hours away.
      const { rows: [sess] } = await pool.query(
        `select r.host, r.secret from sessions se join routers r on r.id = se.router_id
          where se.voucher_id=$1 and se.stopped_at is null limit 1`, [v.id]);
      if (sess) {
        await disconnectVoucherSession(pool, sess.host, sess.secret, v.code)
          .catch((e) => console.warn('data-cap disconnect failed for', v.code, '—', e.message));
      }
    }
  }
}

/**
 * A gateway callback (Safaricom's, KopoKopo's, a bank's) sometimes just
 * never arrives — nothing wrong on our side, no error to catch, the
 * webhook simply never fires: a dropped connection on their end, a phone
 * that went out of range mid-prompt, anything. stk_requests' own status
 * column has anticipated 'timeout' since the table was designed
 * (`pending | success | failed | timeout`), and daraja.js's webhook handler
 * has referenced "the failure path handled by jobs.retryStk" the whole
 * time — this is that function, under its actual name. Neither the column
 * value nor the function existed until now; a request stuck on 'pending'
 * stayed that way forever, and the guest's own poll of
 * /hotspot/buy/:checkoutId (or the customer portal's equivalent) kept
 * reading a status its page does not treat as finished, sitting on "check
 * your phone" indefinitely for a prompt that may have already expired on
 * their handset.
 *
 * Deliberately does not re-push a second STK prompt. That looked like the
 * obvious next step, but it risks the one thing worth being careful about
 * here: if the original prompt is only *late*, not lost — the webhook
 * still arrives after this runs — a customer who approved a second prompt
 * as well would be charged twice for one voucher, with only one side of it
 * ever applied automatically. Marking the request as timed out, so the
 * guest sees a clear "try again" instead of a page stuck forever, is the
 * safe half of this fix; an operator can always see a genuinely stuck
 * attempt on the Payments screen and decide whether to follow up.
 */
async function expireStuckStkRequests() {
  await pool.query(
    `update stk_requests set status='timeout',
            result_desc='No response from the payment gateway — try again'
      where status='pending' and created_at < now() - interval '3 minutes'
        and tenant_id in (${enabledTenants})`,
    ['expireStuckStkRequests']);
}

/**
 * Invoice numbers are INV-<YYMM>-<start of the customer's id>. A customer billed twice in one month (paid, then due again: weekly
 * plans, or renewing early) would get the same number twice, and that one clash failed the whole insert, so nobody was invoiced
 * that day. A repeat now gets -2, -3… on the end, and "on conflict do nothing" means one odd row can never block everyone else.
 */
async function generateInvoices() {
  await pool.query(`
    insert into invoices (tenant_id, subscriber_id, plan_id, number, amount, due_date)
    select s.tenant_id, s.id, s.plan_id,
           x.base || case when b.taken = 0 then '' else '-' || (b.taken + 1) end,
           coalesce(s.custom_price, p.price), (s.expires_at)::date
    from subscribers s join plans p on p.id = s.plan_id
    cross join lateral (select 'INV-' || to_char(now(),'YYMM') || '-' || substr(s.id::text,1,6) as base) x
    cross join lateral (select count(*) as taken from invoices i
                         where i.tenant_id = s.tenant_id and (i.number = x.base or i.number like x.base || '-%')) b
    where s.status in ('active','grace')
      and s.expires_at between now() and now() + interval '3 days'
      and s.tenant_id in (${enabledTenants})
      and not exists (select 1 from invoices i
                      where i.subscriber_id = s.id and i.status in ('open','partial'))
    on conflict (tenant_id, number) do nothing`,
    ['generateInvoices']);
}

/** Fire STK for everyone with a saved mandate. Retries are just the later cron slots. */
async function autoCharge() {
  const { rows } = await pool.query(`
    select s.id, s.tenant_id, s.phone, s.account_code, s.autopay, i.amount
    from subscribers s join invoices i on i.subscriber_id = s.id
    where s.autopay is not null and i.status in ('open','partial') and i.due_date <= current_date
      and s.tenant_id in (${enabledTenants})`, ['autoCharge']);
  for (const s of rows) {
    try {
      if (s.autopay === 'daraja') await daraja.stkPush(s.tenant_id,
        { phone: s.phone, amount: s.amount, accountRef: s.account_code, description: 'Internet renewal' });
      if (s.autopay === 'bankstk') await bank.stkPush(s.tenant_id,
        { bank: 'equity', phone: s.phone, amount: s.amount, accountRef: s.account_code, subscriberId: s.id });
    } catch (e) { console.error('autocharge', s.id, e.message); }
  }
}

async function remind() {
  const { rows } = await pool.query(`
    select s.tenant_id, s.name, s.phone, s.email, s.account_code, s.expires_at, s.service, s.router_id, s.connection_type
    from subscribers s join tenants t on t.id = s.tenant_id
    where s.status='active' and s.expires_at between now() and now() + interval '8 days'
      and s.tenant_id in (${enabledTenants})
      -- The days the organisation chose (7, 3 and/or 1 days before the date the line expires), or, if it never chose, every day in the last 3.
      and (case when t.reminder_days is null then s.expires_at <= now() + interval '3 days'
                else ((s.expires_at at time zone 'Africa/Nairobi')::date - (now() at time zone 'Africa/Nairobi')::date) = any(t.reminder_days) end)`, ['remind']);
  // orgVars is a tenant-wide lookup (paybill numbers, company name) — cached per
  // run so a tenant with hundreds of subscribers due this batch doesn't re-query
  // its gateways once per subscriber.
  const orgCache = new Map();
  for (const s of rows) {
    const orgKey = `${s.tenant_id}:${s.router_id ?? ''}:${s.connection_type ?? ''}`;
    if (!orgCache.has(orgKey)) orgCache.set(orgKey, await orgVars(s.tenant_id, s.router_id ?? null, s.connection_type ?? null));
    const org = orgCache.get(orgKey);
    const paybill = s.service === 'hotspot' ? org.paybillHotspot : org.paybillPppoe;
    const vars = { name: s.name.split(' ')[0], expires: fmtNairobi(s.expires_at), account: `${org.accountPrefix ?? ''}${s.account_code}`,
      paybill: paybill ?? '', company: org.company ?? '' };
    await send(s.tenant_id, s.phone, 'reminder', vars);
    await emailCustomer(s.tenant_id, s.email, 'reminder', vars);
  }
}

/** The same notice by email, for a customer who has an address. A blank subject or body in Settings → Templates stops it. */
async function emailCustomer(tenantId, to, key, vars) {
  if (!to || !/^\S+@\S+\.\S+$/.test(String(to).trim())) return;
  try {
    const t = await email.template(tenantId, key);
    if (!String(t.subject ?? '').trim() || !String(t.body ?? '').trim()) return;
    await email.send(tenantId, String(to).trim(), email.fill(t.subject, vars), email.fill(t.body, vars));
  } catch (e) {
    console.warn(`${key} email:`, e.message);
  }
}

/**
 * "Your internet has expired": once, when a line is cut off for not paying (expireAndSuspend moves it to 'expired' 24 hours
 * after its date). Only lines that expired in the last 2 days, so switching this on never texts everyone who lapsed long ago.
 * expired_notice_for records the date it was sent for: a renewal moves expires_at, so the next lapse gets its own notice.
 * The SMS template 'expired' (and the email of the same name) set to blank stops it; so does switching the job off under Automation.
 */
export async function notifyExpired() {
  const { rows } = await pool.query(`
    select s.id, s.tenant_id, s.name, s.phone, s.email, s.account_code, s.expires_at, s.service, s.router_id, s.connection_type,
           t.sms_templates->>'expired' as sms_override
      from subscribers s join tenants t on t.id = s.tenant_id
     where s.status = 'expired' and s.expires_at > now() - interval '2 days'
       and s.expired_notice_for is distinct from s.expires_at
       and s.tenant_id in (${enabledTenants})
     order by s.expires_at limit 300`, ['notifyExpired']);
  const orgCache = new Map();
  for (const s of rows) {
    // Claimed first, so two overlapping runs (or a slow gateway) never send it twice.
    const { rowCount } = await pool.query(
      'update subscribers set expired_notice_for = expires_at where id = $1 and expired_notice_for is distinct from expires_at', [s.id]);
    if (!rowCount) continue;
    const orgKey = `${s.tenant_id}:${s.router_id ?? ''}:${s.connection_type ?? ''}`;
    if (!orgCache.has(orgKey)) orgCache.set(orgKey, await orgVars(s.tenant_id, s.router_id ?? null, s.connection_type ?? null));
    const org = orgCache.get(orgKey);
    const paybill = s.service === 'hotspot' ? org.paybillHotspot : org.paybillPppoe;
    const vars = { name: String(s.name ?? '').split(' ')[0], expires: fmtNairobi(s.expires_at), account: `${org.accountPrefix ?? ''}${s.account_code}`,
      paybill: paybill ?? '', company: org.company ?? '' };
    if (s.sms_override !== '') await send(s.tenant_id, s.phone, 'expired', vars).catch((e) => console.warn('expired sms:', e.message));
    await emailCustomer(s.tenant_id, s.email, 'expired', vars);
  }
}

/**
 * Dormant clients.
 *
 * A client blocked for three months — expired, suspended or paused — is marked
 * dormant. Once past five months blocked, and at least 30 days after being
 * marked, they are deleted. The 30 days is a real warning: on the first run
 * anyone already past five months is marked dormant that night and only
 * deleted a month later, so an owner has time to renew whoever is still wanted.
 *
 * Renewing (any change out of expired/suspended/paused) resets everything the
 * next time this runs.
 *
 * Never deleted, however long they have been blocked:
 *  - an account with money on it (wallet credit) — that is the customer's;
 *  - a line with an open or partly-paid invoice — that is a debt on record;
 *  - a client who is online or has been seen online in the last 30 days.
 * Both stay dormant until settled. Payments and invoices survive a delete
 * either way (their subscriber link is set to null, not removed).
 *
 * A tenant can switch it off under Automation, like any other job.
 */
async function dormantSweep() {
  // Someone still online is not dormant, whatever their status says: a session open now, or any accounting seen in the last 30 days (a PPPoE
  // line or a hotspot code). They are never marked and never deleted, and their clock starts again.
  const inUse = (alias) => `exists (select 1 from radacct a
                          where (a.username = ${alias}.pppoe_user or a.username = ${alias}.account_code)
                            and (a.acctstoptime is null or coalesce(a.acctstoptime, a.acctupdatetime, a.acctstarttime) > now() - interval '30 days'))`;
  await pool.query(
    `update subscribers s set blocked_since = null, dormant_at = null
      where status in ('expired','suspended','paused') and (blocked_since is not null or dormant_at is not null)
        and ${inUse('s')} and tenant_id in (${enabledTenants})`,
    ['dormantSweep']);

  // Back in service: the clock stops and the warning is withdrawn.
  await pool.query(
    `update subscribers set blocked_since = null, dormant_at = null
      where status not in ('expired','suspended','paused')
        and (blocked_since is not null or dormant_at is not null)
        and tenant_id in (${enabledTenants})`,
    ['dormantSweep']);

  // Start the clock for anyone newly blocked. Paused and expired both know when
  // it began; a suspension leaves no timestamp, so it counts from today.
  await pool.query(
    `update subscribers
        set blocked_since = case
              when status = 'paused' and paused_at is not null then paused_at
              when status = 'expired' and expires_at is not null then least(expires_at, now())
              else now() end
      where status in ('expired','suspended','paused') and blocked_since is null
        and tenant_id in (${enabledTenants})`,
    ['dormantSweep']);

  // Three months blocked: dormant. The owner is told once per run, not per client.
  const { rows: marked } = await pool.query(
    `update subscribers set dormant_at = now()
      where status in ('expired','suspended','paused') and dormant_at is null
        and blocked_since <= now() - interval '3 months'
        and not (${inUse('subscribers')})
        and tenant_id in (${enabledTenants})
      returning tenant_id`,
    ['dormantSweep']);
  const newlyDormant = new Map();
  for (const r of marked) newlyDormant.set(r.tenant_id, (newlyDormant.get(r.tenant_id) ?? 0) + 1);
  for (const [tenantId, n] of newlyDormant) {
    await notifyOwner(tenantId,
      `${n} client${n === 1 ? ' is' : 's are'} now dormant (blocked 3+ months). They are deleted automatically `
      + 'once blocked 5 months and 30 days after this notice. Renew a client to keep them.',
      { url: '/clients', title: 'Dormant clients' });
  }

  // Five months blocked and the warning has run its course: delete.
  const { rows: doomed } = await pool.query(
    `select s.id, s.tenant_id, s.pppoe_user, s.account_code, s.line_label, s.name
       from subscribers s
      where s.status in ('expired','suspended','paused')
        and s.blocked_since <= now() - interval '5 months'
        and s.dormant_at <= now() - interval '30 days'
        and s.tenant_id in (${enabledTenants})
        and not (${inUse('s')})
        and coalesce((select w.balance from account_wallets w
                       where w.tenant_id = s.tenant_id and w.account_code = s.account_code), 0) <= 0
        and not exists (select 1 from invoices i
                         where i.subscriber_id = s.id and i.status in ('open','partial'))`,
    ['dormantSweep']);

  const deleted = new Map();
  for (const s of doomed) {
    try {
      const { rowCount } = await pool.query('delete from subscribers where tenant_id=$1 and id=$2', [s.tenant_id, s.id]);
      if (!rowCount) continue;
      // Same clean-up as deleting by hand: a removed customer whose RADIUS
      // credentials still authenticate is a customer still getting service.
      if (s.pppoe_user) await forgetSubscriberCredentials(pool, s.pppoe_user, s.tenant_id);
      await pool.query(
        `insert into activity_log (tenant_id, subscriber_id, account_code, actor, action, detail)
         values ($1, null, $2, 'system', 'Service deleted', $3)`,
        [s.tenant_id, s.account_code,
          `Dormant: blocked over 5 months${s.line_label ? ` — line "${s.line_label}"` : ''}`]);
      deleted.set(s.tenant_id, (deleted.get(s.tenant_id) ?? 0) + 1);
    } catch (e) {
      console.warn('dormantSweep: could not delete', s.id, '—', e.message);
    }
  }
  for (const [tenantId, n] of deleted) {
    await notifyOwner(tenantId,
      `${n} dormant client${n === 1 ? '' : 's'} deleted (blocked over 5 months).`,
      { url: '/clients', title: 'Dormant clients' });
  }
}

/**
 * Monthly bills: create this month's entry for each recurring bill that is
 * within three days of its due day (see bills.js), and tell the owner once per
 * run which ones are coming due.
 */
async function generateMonthlyBills() {
  const made = await generateDueBills();
  const byTenant = new Map();
  for (const b of made) {
    if (!byTenant.has(b.tenant_id)) byTenant.set(b.tenant_id, []);
    byTenant.get(b.tenant_id).push(b);
  }
  for (const [tenantId, list] of byTenant) {
    const shown = list.slice(0, 4).map((b) =>
      `${b.description} KES ${Number(b.amount).toLocaleString('en-KE')} (due ${fmtNairobiDate(`${b.due_date}T00:00:00Z`)})`);
    const more = list.length > shown.length ? ` and ${list.length - shown.length} more` : '';
    await notifyOwner(tenantId,
      `${list.length} monthly bill${list.length === 1 ? '' : 's'} coming due: ${shown.join('; ')}${more}. Approve them under Expenses.`,
      { url: '/expenses', title: 'Bills due' });
  }
}

/** Ping every NAS; three misses and the owner gets a WhatsApp/SMS. */
const OFFLINE_MINUTES = 3;

async function watchdog() {
  const { rows } = await pool.query(
    `select id, tenant_id, name, host, offline_since, offline_notified
       from routers where tenant_id in (${enabledTenants})`, ['watchdog']);

  // Failover onboarding gives WireGuard and OVPN the identical tunnel
  // address specifically so this ping is meant to succeed over either
  // transport — but a router mid-failover can be genuinely reachable on
  // OVPN while ICMP to that shared address still fails (asymmetric
  // routing, a firewall rule scoped to the WG interface, an OVPN
  // ifconfig-push that drifted from what's on file). OpenVPN's own status
  // log is a second, independent signal: if it shows this exact address
  // actively routing right now, that outranks one failed ping.
  const { liveTunnels } = await import('./tunnel.js');
  const liveAddresses = new Set((await liveTunnels().catch(() => [])).map((t) => t.address));

  for (const r of rows) {
    const host = String(r.host).split('/')[0];
    const up = (await ping(r.host)) || liveAddresses.has(host);

    if (up) {
      await pool.query(
        `update routers set status='up', last_seen=now(),
                offline_since=null, offline_notified=false where id=$1`, [r.id]);
      // Only worth saying if the outage was announced. Reporting the recovery of
      // something nobody was told about is noise.
      if (r.offline_notified) {
        const took = outageLength(r.offline_since);
        await notifyOwner(r.tenant_id, `${r.name} is back online${took ? ` after ${took}` : ''}.`);
      }
      continue;
    }

    await pool.query(
      `update routers set status='down', offline_since=coalesce(offline_since, now())
        where id=$1`, [r.id]);

    const since = r.offline_since ? new Date(r.offline_since) : new Date();
    if (!r.offline_notified && (Date.now() - since) / 60000 >= OFFLINE_MINUTES) {
      await pool.query('update routers set offline_notified=true where id=$1', [r.id]);
      await notifyOwner(r.tenant_id,
        `${r.name} (${String(r.host).split('/')[0]}) has been unreachable for ${OFFLINE_MINUTES} minutes. `
        + 'Customers on it are offline.');
    }
  }
}

/**
 * Ping every drawn radio that has an IP and a router to watch it from. The router
 * does the pinging (radios sit on the operator's own network, which only the router
 * can reach). Two misses in a row mark a radio down; the owner is told once after
 * it has been down for OFFLINE_MINUTES, and again when it is back.
 */
/**
 * Count the traffic of devices bound by an ip-binding bypass (imported guests, TVs, consoles). They never log in,
 * so RADIUS accounting has nothing for them; the router's per-device queue does. Every ten minutes the counters
 * are read and the difference since the last reading is added to the device's total (a counter that went down means
 * the router restarted, so its new value is all new traffic). The first reading counts everything since the queue
 * was made but is left out of the dashboard's 24-hour figure, which only takes what moved since the last reading.
 */
async function countDeviceTraffic() {
  const { rows } = await pool.query(
    `select d.id, d.mac, d.counter_up, d.counter_down, v.tenant_id,
            r.id as router_id, r.host, r.api_port, r.status as router_status, r.service_user, r.service_password_enc
       from voucher_devices d
       join vouchers v on v.id = d.voucher_id
       join routers r on r.id = d.router_id
      where d.unbound_at is null and v.tenant_id in (${enabledTenants})`, ['countDeviceTraffic']);
  if (!rows.length) return;

  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  const byRouter = new Map();
  for (const d of rows) {
    if (!byRouter.has(d.router_id)) byRouter.set(d.router_id, []);
    byRouter.get(d.router_id).push(d);
  }
  for (const devices of byRouter.values()) {
    const r = devices[0];
    if (r.router_status !== 'up' || !r.service_user || !r.service_password_enc) continue;
    let conn;
    try {
      const password = secrets.decrypt(r.service_password_enc);
      if (!password) continue;
      conn = await ros.connect({ host: String(r.host).split('/')[0], port: r.api_port ?? 8728, user: r.service_user, password });
      const counters = await ros.deviceQueueCounters(conn);
      for (const d of devices) {
        const c = counters.get(String(d.mac).toUpperCase());
        if (!c) continue;
        const first = d.counter_up === null;
        const dUp = first || c.up < Number(d.counter_up) ? c.up : c.up - Number(d.counter_up);
        const dDown = first || c.down < Number(d.counter_down) ? c.down : c.down - Number(d.counter_down);
        await pool.query(
          `update voucher_devices set bytes_up = bytes_up + $2, bytes_down = bytes_down + $3,
                  counter_up = $4, counter_down = $5, counted_at = now() where id = $1`,
          [d.id, dUp, dDown, c.up, c.down]);
        if (!first && (dUp > 0 || dDown > 0)) {
          await pool.query(
            `insert into usage_buckets (tenant_id, bucket, bytes_in, bytes_out, hotspot_bytes)
             values ($1, date_trunc('hour', now()) + (floor(extract(minute from now()) / 5)::int * 5) * interval '1 minute', $2, $3, $2 + $3)
             on conflict (tenant_id, bucket) do update
               set bytes_in = usage_buckets.bytes_in + excluded.bytes_in,
                   bytes_out = usage_buckets.bytes_out + excluded.bytes_out,
                   hotspot_bytes = usage_buckets.hotspot_bytes + excluded.hotspot_bytes`,
            [d.tenant_id, dUp, dDown]).catch(() => {});
        }
      }
    } catch (e) {
      console.warn('countDeviceTraffic:', r.host, '-', e.message);
    } finally {
      if (conn) ros.close(conn);
    }
  }
}

/**
 * up/down bookkeeping shared by both ways a node gets checked below (a ping
 * reaching its IP, or its MAC still being present on the router's bridge) —
 * same debounce (2 misses before "down"), same OFFLINE_MINUTES-gated alert,
 * same recovery notice, regardless of which signal decided `alive`.
 */
/** How long something was down, in words: "45 minutes", "2 hours and 20 minutes", "1 day and 3 hours". Null when unknown or under a minute. */
function outageLength(since) {
  if (!since) return null;
  const total = Math.round((Date.now() - new Date(since)) / 60000);
  if (!(total >= 1)) return null;
  const unit = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const days = Math.floor(total / 1440), hours = Math.floor((total % 1440) / 60), mins = total % 60;
  if (days) return hours ? `${unit(days, 'day')} and ${unit(hours, 'hour')}` : unit(days, 'day');
  if (hours) return mins ? `${unit(hours, 'hour')} and ${unit(mins, 'minute')}` : unit(hours, 'hour');
  return unit(mins, 'minute');
}

async function applyNodeResult(n, alive, label) {
  if (alive) {
    await pool.query(
      `update network_nodes set status='up', last_seen=now(), offline_since=null, offline_notified=false, ping_fails=0 where id=$1`, [n.id]);
    if (n.offline_notified) {
      const took = outageLength(n.offline_since);
      await notifyOwner(n.tenant_id, `${n.name} (${label}) is back online${took ? ` after ${took}` : ''}.`, { url: '/map' });
    }
    return;
  }
  const fails = Number(n.ping_fails) + 1;
  if (fails < 2) {
    await pool.query('update network_nodes set ping_fails=$2 where id=$1', [n.id, fails]);
    return;
  }
  await pool.query(
    `update network_nodes set status='down', ping_fails=$2, offline_since=coalesce(offline_since, now()) where id=$1`, [n.id, fails]);
  const since = n.offline_since ? new Date(n.offline_since) : new Date();
  if (!n.offline_notified && (Date.now() - since) / 60000 >= OFFLINE_MINUTES) {
    await pool.query('update network_nodes set offline_notified=true where id=$1', [n.id]);
    await notifyOwner(n.tenant_id, `${n.name} (${label}) has stopped answering. Anything served through it may be offline.`, { url: '/map' });
  }
}

async function watchRadios() {
  // A node with an IP gets pinged from the router it's watched through — but a
  // pure Layer-2 device (a repeater or a dumb "bridge" AP with no management
  // interface of its own) has no address to ping at all. Its MAC still being
  // present on the router's own bridge host table is the only signal there is
  // for it, checked once per router alongside everything else that router watches.
  const { rows } = await pool.query(
    `select n.id, n.tenant_id, n.name, n.details->>'ip' as ip, n.details->>'mac' as mac,
            n.status, n.offline_since, n.offline_notified, n.ping_fails,
            r.id as router_id, r.host, r.api_port, r.status as router_status, r.service_user, r.service_password_enc
       from network_nodes n join routers r on r.id = n.watch_router_id
      where (coalesce(n.details->>'ip', '') <> '' or coalesce(n.details->>'mac', '') <> '')
        and n.tenant_id in (${enabledTenants})`, ['watchRadios']);
  if (!rows.length) return;

  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  const byRouter = new Map();
  for (const n of rows) {
    if (!byRouter.has(n.router_id)) byRouter.set(n.router_id, []);
    byRouter.get(n.router_id).push(n);
  }

  for (const nodes of byRouter.values()) {
    const r = nodes[0];
    // A router that is itself down (or that we hold no login for) cannot say anything
    // about what is behind it — that is "not known", not "down".
    if (r.router_status !== 'up' || !r.service_user || !r.service_password_enc) {
      await pool.query(
        `update network_nodes set status='unknown', ping_fails=0 where id = any($1::uuid[]) and status <> 'unknown'`,
        [nodes.map((n) => n.id)]);
      continue;
    }
    let conn;
    try {
      const password = secrets.decrypt(r.service_password_enc);
      if (!password) continue;
      conn = await ros.connect({ host: String(r.host).split('/')[0], port: r.api_port ?? 8728, user: r.service_user, password });

      // IP-first: a node given both somehow still gets the more direct, faster check.
      const ipNodes = nodes.filter((n) => String(n.ip ?? '').trim());
      const macNodes = nodes.filter((n) => !String(n.ip ?? '').trim() && String(n.mac ?? '').trim());

      const CHUNK = 10;
      for (let i = 0; i < ipNodes.length; i += CHUNK) {
        const results = await Promise.all(ipNodes.slice(i, i + CHUNK).map(async (n) => {
          // Only a plain IPv4 address goes to the router.
          if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(String(n.ip).trim())) return [n, null];
          try { return [n, await ros.pingHost(conn, String(n.ip).trim(), 2)]; } catch { return [n, null]; }
        }));
        for (const [n, res] of results) {
          if (res === null) continue;
          await applyNodeResult(n, res.received > 0, n.ip);
        }
      }

      if (macNodes.length) {
        // One bridge-host read covers every MAC-watched node on this router —
        // no reason to ask separately per node the way an IP ping has to.
        const live = new Set(await ros.bridgeHosts(conn));
        for (const n of macNodes) {
          await applyNodeResult(n, live.has(String(n.mac).trim().toUpperCase()), n.mac);
        }
      }
    } catch (e) {
      console.warn('watchRadios: router', r.router_id, '—', e.message);
    } finally {
      if (conn) ros.close(conn);
    }
  }
}

/**
 * Text whoever owns the tenant.
 *
 * Failures are swallowed deliberately: an SMS gateway out of credit must not
 * stop the watchdog checking the rest of the fleet, and the outage is recorded
 * on the router row either way.
 */
export async function notifyOwner(tenantId, body, { url = '/routers', title = 'Vibelink alert' } = {}) {
  try {
    // The rota number if one is set, otherwise the owner. A tenant with an
    // on-call phone should not have alerts going to whoever signed up.
    const { rows: [pick] } = await pool.query(
      `select coalesce(
                (select nullif(alert_phone,'') from app_settings where tenant_id=$1),
                (select phone from staff where tenant_id=$1 and role='owner'
                  and phone is not null limit 1)) as phone`, [tenantId]);
    if (pick?.phone) await send(tenantId, pick.phone, 'custom', { body });
  } catch (e) {
    console.error('watchdog notify failed', tenantId, e.message);
  }
  // Alongside SMS/WhatsApp, not instead of it — a subscribed staff member's
  // phone/laptop gets an instant notification even with no tab open, but a
  // tenant with nobody subscribed yet still gets the text either way.
  try {
    const push = await import('./push.js');
    await push.sendPush(tenantId, { title, body, url });
  } catch (e) {
    console.error('watchdog push failed', tenantId, e.message);
  }
}

/**
 * Same shape as notifyOwner, for a prospective customer needing attention
 * (a live chat with nobody online, a new website lead) rather than a
 * technical fault — a sales rep and the on-call technician are rarely the
 * same person, and sharing notifyOwner's alert_phone would mean either a
 * hot lead pages someone expecting a router outage, or a tenant has to
 * choose one number for both. Falls back through alert_phone, then the
 * owner, so an unconfigured sales_phone still reaches somebody rather than
 * going nowhere.
 */
/** Escalating a ticket by hand: the person its SLA policy names, or the owner (same as an SLA breach). */
export async function escalateNotify(t, body) {
  const { rows: [p] } = await pool.query(
    `select s.phone from sla_policies sp join staff s on s.id = sp.escalate_to and s.tenant_id = sp.tenant_id
      where sp.id=$1 and sp.tenant_id=$2`, [t.sla_policy_id ?? null, t.tenant_id]);
  if (p?.phone) return send(t.tenant_id, p.phone, 'custom', { body }).catch(() => notifyOwner(t.tenant_id, body, { url: '/tickets' }));
  return notifyOwner(t.tenant_id, body, { url: '/tickets' });
}

export async function notifySales(tenantId, body, { url = '/leads', title = 'Vibelink alert' } = {}) {
  try {
    const { rows: [pick] } = await pool.query(
      `select coalesce(
                (select nullif(sales_phone,'') from app_settings where tenant_id=$1),
                (select nullif(alert_phone,'') from app_settings where tenant_id=$1),
                (select phone from staff where tenant_id=$1 and role='owner'
                  and phone is not null limit 1)) as phone`, [tenantId]);
    if (pick?.phone) await send(tenantId, pick.phone, 'custom', { body });
  } catch (e) {
    console.error('sales notify failed', tenantId, e.message);
  }
  try {
    const push = await import('./push.js');
    await push.sendPush(tenantId, { title, body, url });
  } catch (e) {
    console.error('sales push failed', tenantId, e.message);
  }
}

/**
 * A job (ticket) landed on someone's own queue — reaches that one person, not the whole tenant the way
 * notifyOwner/notifySales broadcast: an installation assigned to a technician who is out of signal range should
 * not page the owner too, and a push here only ever wakes that technician's own device (push.js's staffId scoping).
 * Fires from the single place a ticket's assigned_to actually changes (PATCH /api/tickets/:id in server.js), so
 * every path that assigns a job — the quick-assign dropdown, the edit form — is covered by this one call.
 */
export async function notifyAssignment(tenantId, staffId, ticket) {
  try {
    const { rows: [s] } = await pool.query('select name, phone from staff where id=$1 and tenant_id=$2', [staffId, tenantId]);
    if (!s) return;
    const { rows: [t] } = await pool.query('select subdomain from tenants where id=$1', [tenantId]);
    const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();
    const link = t?.subdomain ? `https://${t.subdomain}.${root}/tickets?open=${ticket.id}` : '';
    const body = `You've been assigned a job: ${ticket.subject} (${ticket.number}), priority ${ticket.priority}.${link ? ` ${link}` : ''}`;
    if (s.phone) await send(tenantId, s.phone, 'custom', { body }).catch((e) => console.error('assignment sms failed', tenantId, e.message));
    const push = await import('./push.js');
    await push.sendPush(tenantId, { title: 'New job assigned to you', body, url: `/tickets?open=${ticket.id}`, staffId }).catch((e) => console.error('assignment push failed', tenantId, e.message));
  } catch (e) {
    console.error('notifyAssignment failed', tenantId, e.message);
  }
}


/**
 * Runs once, early on the 1st of each month: for every enabled tenant, finds who came out ahead for the month
 * that just ended — combining tickets resolved (technicians, and office/support staff who handle tickets) with
 * revenue their clients actually paid in (sales), normalized so the two are comparable (see eotm.js) — and, if
 * there is a winner, congratulates them by SMS and push, the same channels a job assignment reaches them on
 * (notifyAssignment, just above). This is the server-side, once-a-month version of the same leaderboard the
 * Dashboard banner and Team jobs' own trophy cards show live; the two are expected to agree.
 *
 * A reward amount is never paid automatically — nothing here moves money. When a tenant has set one
 * (app_settings.eotm_reward_amount, Settings -> General), it raises a 'pending' expense tagged to the winner,
 * exactly the record an ordinary staff reimbursement would leave, for the owner to approve and pay through
 * Expenses like any other one. Left at 0 (the default), only the congratulations goes out.
 */
async function employeeOfTheMonth() {
  const { rows: tenants } = await pool.query(
    `select id, name, subdomain from tenants where deleted_at is null and id in (${enabledTenants})`, ['employeeOfTheMonth']);
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const monthEnd = new Date(now.getFullYear(), now.getMonth(), 1);
  const monthLabel = monthStart.toLocaleDateString('en-KE', { month: 'long', year: 'numeric' });

  for (const t of tenants) {
    try {
      const top = await eotmAward(t.id, monthStart);
      if (!top) continue;

      const { rows: [s] } = await pool.query('select name, phone from staff where id=$1 and tenant_id=$2', [top.staffId, t.id]);
      if (!s) continue;

      const { rows: [cfg] } = await pool.query('select eotm_reward_amount from app_settings where tenant_id=$1', [t.id]);
      const reward = Number(cfg?.eotm_reward_amount ?? 0);

      const achievement = top.metric === 'sales'
        ? `KES ${Math.round(top.value).toLocaleString('en-KE')} brought in`
        : `${top.value} job${top.value === 1 ? '' : 's'} finished`;
      const body = `Congratulations! You're Employee of the Month for ${monthLabel} — ${achievement}.`
        + (reward > 0 ? ` A KES ${reward.toLocaleString('en-KE')} appreciation is on its way to you.` : '');
      if (s.phone) await send(t.id, s.phone, 'custom', { body }).catch((e) => console.error('employeeOfTheMonth sms failed', t.id, e.message));
      const push = await import('./push.js');
      await push.sendPush(t.id, { title: '🏆 Employee of the Month', body, url: '/', staffId: top.staffId })
        .catch((e) => console.error('employeeOfTheMonth push failed', t.id, e.message));

      if (reward > 0) {
        await pool.query(
          `insert into expenses (tenant_id, category, description, amount, staff_id, status)
           values ($1, 'Employee of the month', $2, $3, $4, 'pending')`,
          [t.id, `Employee of the month — ${monthLabel} (${achievement}): ${s.name}`, reward, top.staffId]);
      }
      console.log(`employeeOfTheMonth: ${t.subdomain} — ${s.name} (${achievement}, ${monthLabel})`);
    } catch (e) {
      console.error('employeeOfTheMonth failed for tenant', t.id, e.message);
    }
  }
}

/**
 * Put a router's RADIUS back when it drifts.
 *
 * A push that succeeded is not permanent. Somebody edits /radius by hand while
 * chasing a fault, a reset restores an old backup, a secret gets changed on the
 * box — and from then on every customer on that router fails to authenticate
 * while the system reports the last configure as successful. Nothing noticed,
 * and the fix was for an operator to realise and press Configure again.
 *
 * This checks what is actually on the router and re-applies ours when it does
 * not match. Only RADIUS: it is the part whose absence stops every customer
 * getting online, and re-pushing bridges or a hotspot unattended could take a
 * working site off the air.
 *
 * Only routers we already own credentials for. Without a service account there
 * is nothing to log in with, and this must never prompt.
 */
export async function healRouters() {
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  const { SERVER_IP } = await import('./tunnel.js');

  const { rows } = await pool.query(
    `select id, tenant_id, name, host, api_port, role, secret,
            service_user, service_password_enc
       from routers
      where status = 'up'
        and autoconfig_last_ok = true
        and service_user is not null
        and service_password_enc is not null
        and tenant_id in (${enabledTenants})`, ['healRouters']);

  for (const r of rows) {
    const host = String(r.host).split('/')[0];
    let conn;
    try {
      const password = secrets.decrypt(r.service_password_enc);
      if (!password) continue;

      conn = await ros.connect({ host, port: r.api_port ?? 8728, user: r.service_user, password });

      // Hotspot usage is only as current as the router's accounting interval. A router
      // set up with a slower one (or none) reports a visitor's data late, so bring every
      // hotspot router to the current interval. Writes nothing when it already matches.
      if (r.role === 'both' || r.role === 'hotspot') {
        await ros.applyHotspot(conn).catch((e) => console.warn('healRouters: hotspot accounting interval on', r.name, '—', e.message));
      }

      const coaPort = Number(process.env.RADIUS_COA_PORT ?? 3799);
      const { ok } = await ros.radiusCheck(conn, { serverIp: SERVER_IP, secret: r.secret, coaPort });
      if (ok) continue;

      await ros.applyRadius(conn, {
        serverIp: SERVER_IP,
        secret: r.secret,
        coaPort,
        services: r.role === 'both' ? 'ppp,hotspot' : r.role,
      });
      // Accounting travels with it: RADIUS without interim updates reports usage
      // only when a session ends, so fair use sees nothing all day.
      if (r.role === 'both' || r.role === 'pppoe') await ros.applyPpp(conn);
      if (r.role === 'both' || r.role === 'hotspot') {
        await ros.applyHotspot(conn);
        /**
         * The profile(s) every voucher names.
         *
         * A router configured before these profiles were created rejects each
         * voucher with "unknown user profile" — the code is right, the
         * password is right, and the guest is refused. Rebuilding them here
         * means a router repairs itself rather than waiting for somebody to
         * notice and press Configure.
         */
        const { rows: [hs] } = await pool.query(
          'select multi_device, idle_timeout_sec, bind_mac from hotspot_settings where tenant_id=$1',
          [r.tenant_id]);
        await ensureHotspotProfiles(conn, pool, r.tenant_id, hs);
      }

      await pool.query(
        `update routers set autoconfig_last_at = now(), autoconfig_last_ok = true,
                autoconfig_last_error = null where id = $1`, [r.id]);
      console.log('healRouters: restored RADIUS on', r.name, host);
      await notifyOwner(r.tenant_id,
        `${r.name} had lost its RADIUS settings and they have been restored automatically.`);
    } catch (e) {
      // One unreachable router must not stop the rest being checked. Not
      // recorded as a failed configure either: the last real push did succeed,
      // and overwriting that with a transient error would hide it.
      console.error('healRouters:', r.name, host, e.message);
    } finally {
      if (conn) ros.close(conn);
    }
  }
}

/**
 * Zero-touch first connect — the TR-069/ACS pattern every ISP platform
 * reviewed for this leads with (auto-configure a device the moment it's
 * seen, rather than an operator pressing a button): a router whose tunnel
 * just came up for the first time, and whose one-time admin login is
 * already on file (entered once during onboarding — this never prompts),
 * gets RADIUS and PPP/hotspot accounting pushed automatically instead of
 * sitting there reachable-but-blank until someone remembers to press
 * Configure.
 *
 * Deliberately scoped to just RADIUS + accounting, not the full Configure/
 * Hotspot push — a bridge, DHCP pool, walled garden or NAT rule needs an
 * operator's own input (which LAN ports, what network) that nothing here
 * can safely guess, so those stay a deliberate manual action.
 */
export async function autoProvisionNewRouters() {
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  const { SERVER_IP } = await import('./tunnel.js');

  const { rows } = await pool.query(
    `select id, tenant_id, name, host, api_port, role, secret,
            service_user, service_password_enc
       from routers
      where status = 'up'
        and autoconfig_last_at is null
        and service_user is not null
        and service_password_enc is not null
        and tenant_id in (${enabledTenants})`, ['autoProvisionNewRouters']);

  for (const r of rows) {
    const host = String(r.host).split('/')[0];
    let conn;
    try {
      const password = secrets.decrypt(r.service_password_enc);
      if (!password) continue;

      conn = await ros.connect({ host, port: r.api_port ?? 8728, user: r.service_user, password });

      const coaPort = Number(process.env.RADIUS_COA_PORT ?? 3799);
      await ros.applyRadius(conn, {
        serverIp: SERVER_IP,
        secret: r.secret,
        coaPort,
        services: r.role === 'both' ? 'ppp,hotspot' : r.role,
      });
      if (r.role === 'both' || r.role === 'pppoe') await ros.applyPpp(conn);
      if (r.role === 'both' || r.role === 'hotspot') {
        await ros.applyHotspot(conn);
        const { rows: [hs] } = await pool.query(
          'select multi_device, idle_timeout_sec, bind_mac from hotspot_settings where tenant_id=$1',
          [r.tenant_id]);
        await ensureHotspotProfiles(conn, pool, r.tenant_id, hs);
      }

      await pool.query(
        `update routers set autoconfig_last_at = now(), autoconfig_last_ok = true,
                autoconfig_last_error = null where id = $1`, [r.id]);
      console.log('autoProvisionNewRouters: provisioned', r.name, host);
      await notifyOwner(r.tenant_id,
        `${r.name} came online for the first time and RADIUS/accounting were set up automatically. `
        + 'Press Hotspot or Configure once it has LAN ports to finish the rest.');
    } catch (e) {
      // Left with autoconfig_last_at still null on failure, on purpose — a
      // router that only just connected and isn't answering the API yet
      // (still booting, tunnel still settling) should be retried next run,
      // not marked as a permanent failure after one attempt.
      console.error('autoProvisionNewRouters:', r.name, host, e.message);
    } finally {
      if (conn) ros.close(conn);
    }
  }
}

/**
 * Pay out what's been collected on a tenant's behalf — the automatic half
 * of platform collect-and-settle (see payments/apply.js's accrueSettlement,
 * and daraja.js's /confirm and handleStkResult, which are what actually
 * fill a pending settlements row as a platform-collected tenant's
 * customers pay). Runs nightly; KES 100 minimum so a payout isn't attempted
 * (and its M-Pesa fee paid) for a few shillings.
 *
 * The payout itself goes out on the platform owner's own Daraja paybill —
 * same "whoever's tenant_id owns is_super_admin" resolution the SMS-credit
 * purchase and platform_collect STK push already use — since that is
 * whose account is actually holding the money to pay out. Left 'pending'
 * on any failure (a stkPush-shaped error, a missing settlement_phone) so
 * the next run retries automatically; nothing here ever marks a payout
 * permanently failed on its own.
 */
const SETTLEMENT_MIN_KES = 100;

async function platformOwnerTenantId() {
  const { rows: [owner] } = await pool.query(
    "select tenant_id from staff where is_super_admin and tenant_id is not null limit 1");
  return owner?.tenant_id ?? null;
}

/**
 * The actual B2C call, shared by the nightly sweep and the on-demand
 * "Request payout" route (POST /api/settlements/payout, server.js) so a
 * tenant-triggered payout goes through the exact same accounting as the
 * automatic one.
 *
 * When the tenant's settlement_fee_mode is 'tiered', Safaricom's own B2C
 * transaction charge (db.js's b2cFee — separate from settlement_commission_pct,
 * which is Vibelink's own cut) comes out of the payout itself rather than
 * being absorbed by the platform: sent amount = accrued amount − fee. The
 * accrued amount on the settlements row is left as-is; `fee` records what was
 * actually deducted, so the Settlements tab can show it rather than someone
 * having to infer it later from a tariff table that may since have changed.
 */
/**
 * Whichever destination fields settlement_method actually needs are the only
 * ones read here — a 'phone' tenant's stale settlement_till from an earlier
 * method change, say, is simply never looked at.
 */
const SETTLEMENT_COLUMNS = `t.settlement_method, t.settlement_phone, t.settlement_till,
       t.settlement_bank_name, t.settlement_bank_paybill, t.settlement_account_number`;

const SETTLEMENT_READY_SQL = `(
  (t.settlement_method='phone' and t.settlement_phone is not null) or
  (t.settlement_method='till' and t.settlement_till is not null) or
  (t.settlement_method='bank' and t.settlement_bank_paybill is not null and t.settlement_account_number is not null)
)`;

/**
 * Send one payout — and never leave it able to be sent twice.
 *
 * The row is taken off the pending list (marked 'processing') BEFORE the call to Safaricom. If the
 * process dies mid-call, the row is left 'processing' with no result: it shows up under "Payouts
 * awaiting Safaricom" for a person to settle, instead of quietly going out again on the next run and
 * paying the tenant twice. If the call fails cleanly the row goes back to be paid again.
 */
async function payoutRow(row, ownerTenantId) {
  const { rowCount } = await pool.query(
    "update settlements set status='processing', sent_at=now() where id=$1 and status='pending'", [row.settlement_id]);
  const claimed = rowCount > 0;
  try {
    return await sendPayout(row, ownerTenantId);
  } catch (e) {
    if (claimed) {
      await cancelPayout(row.settlement_id, { by: 'system', note: `Not sent (${String(e.message).slice(0, 140)}) — put back to be paid again` })
        .catch((err) => console.error('payoutRow: could not put the payout back', row.settlement_id, err.message));
    }
    throw e;
  }
}

async function sendPayout(row, ownerTenantId) {
  const { b2cFee } = await import('./db.js');
  const fee = row.settlement_fee_mode === 'tiered' ? await b2cFee(row.amount) : 0;
  const net = Number(row.amount) - fee;
  if (!(net > 0)) {
    throw new Error(`B2C fee (KES ${fee}) would leave nothing to pay out on KES ${row.amount} — check b2c_fee_tiers.`);
  }

  const daraja = await import('./payments/daraja.js');
  const method = row.settlement_method ?? 'phone';
  const { conversationId } = method === 'phone'
    ? await daraja.b2c(ownerTenantId, {
        phone: row.settlement_phone, amount: net,
        remarks: 'Vibelink settlement', occasion: row.tenant_id,
        platformCollect: true,
      })
    : await daraja.b2b(ownerTenantId, {
        amount: net, platformCollect: true, remarks: 'Vibelink settlement',
        partyB: method === 'till' ? row.settlement_till : row.settlement_bank_paybill,
        accountReference: method === 'bank' ? row.settlement_account_number : '',
      });
  // 'processing' rather than 'paid' here — Safaricom answers this call
  // with "queued", not a result; b2c-result (daraja.js) is what
  // actually confirms it, matched back to this row by conversation_id.
  await pool.query(
    "update settlements set status='processing', conversation_id=$2, fee=$3, sent_at=now(), stuck_notified=false where id=$1",
    [row.settlement_id, conversationId, fee]);
  return { conversationId, fee, net };
}

/**
 * Take a payout back that Safaricom never confirmed. Safaricom cannot be told to stop a payout it has
 * accepted, so this only changes OUR record: the money goes back to the tenant's pending balance (or is
 * merged into it) to be paid again. If the money did in fact reach them, doing this pays it twice — so a
 * tenant may only do it after a while (minAgeMinutes) and the screens warn, and the platform owner can
 * instead mark it paid with the receipt.
 */
export async function cancelPayout(id, { tenantId = null, by = 'system', minAgeMinutes = 0, note: givenNote = null } = {}) {
  const c = await pool.connect();
  try {
    await c.query('begin');
    const { rows: [s] } = await c.query(
      `select * from settlements where id=$1 ${tenantId ? 'and tenant_id=$2' : ''} for update`, tenantId ? [id, tenantId] : [id]);
    if (!s) throw Object.assign(new Error('No such payout.'), { status: 404 });
    if (s.status !== 'processing') {
      throw Object.assign(new Error('Only a payout still waiting for Safaricom can be cancelled.'), { status: 400 });
    }
    const since = new Date(s.sent_at ?? s.created_at).getTime();
    if (minAgeMinutes && Date.now() - since < minAgeMinutes * 60000) {
      throw Object.assign(new Error(`It was sent moments ago — Safaricom normally answers within a minute or two. Wait ${minAgeMinutes} minutes before cancelling.`), { status: 400 });
    }
    const note = givenNote ?? `Cancelled by ${by} on ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC — Safaricom never confirmed it`;
    const { rows: [pend] } = await c.query("select id from settlements where tenant_id=$1 and status='pending' for update", [s.tenant_id]);
    if (pend) {
      await c.query('update settlements set amount = amount + $2 where id=$1', [pend.id, s.amount]);
      await c.query("update settlements set status='cancelled', conversation_id=null, fee=0, note=$2 where id=$1", [s.id, note]);
    } else {
      await c.query("update settlements set status='pending', conversation_id=null, fee=0, sent_at=null, note=$2 where id=$1", [s.id, note]);
    }
    await c.query('commit');
    return { amount: Number(s.amount) };
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** The platform owner is told when a payout has been waiting on Safaricom for hours (once each). */
async function watchStuckPayouts() {
  const { rows } = await pool.query(
    `select s.id, s.amount, t.name, coalesce(s.sent_at, s.created_at) as since
       from settlements s join tenants t on t.id = s.tenant_id
      where s.status='processing' and not s.stuck_notified
        and coalesce(s.sent_at, s.created_at) < now() - interval '3 hours'`);
  if (!rows.length) return;
  const owner = await platformOwnerTenantId();
  if (!owner) return;
  for (const r of rows) {
    const hours = Math.floor((Date.now() - new Date(r.since)) / 3600000);
    await notifyOwner(owner,
      `Payout of KES ${Number(r.amount).toLocaleString('en-KE')} to ${r.name} has had no result from Safaricom for ${hours} hours. Check it under ISP tenants → Payouts awaiting Safaricom.`,
      { url: '/tenants', title: 'Payout not confirmed' });
    await pool.query('update settlements set stuck_notified=true where id=$1', [r.id]);
  }
}

/**
 * Pays each tenant what has been collected for them, once a day at THEIR time (settlement_time,
 * Nairobi, midnight unless they chose another), or on Mondays for weekly tenants; never for manual.
 *
 * Runs every minute. A tenant's day is marked done (settlement_last_run) only AFTER their payout has
 * been dealt with, so nothing that interrupts a run — a deploy, a restart, a crash — can cost them
 * the day: whoever was not reached is simply still due on the next minute. What "dealt with" means:
 *   - paid out (queued with Safaricom), or nothing to pay / under the minimum: done for the day;
 *   - held because the licence has lapsed or there is nowhere to send it: NOT done — it goes out the
 *     moment they renew or set a destination, as the screens promise;
 *   - the payment failed: NOT done, retried after an hour, and the platform owner is told once.
 * Payouts are marked 'processing' before they are sent (payoutRow), and only one run works at a time,
 * so retrying can never pay the same money twice.
 */
let settling = false;

export async function settleTenants() {
  if (settling) return;          // the previous minute's run is still working
  settling = true;
  try {
    const local = "(now() at time zone 'Africa/Nairobi')";
    const { rows: due } = await pool.query(
      `select t.id, t.name, (t.settlement_retry_at is not null) as retried from tenants t
        where t.platform_collect_enabled and t.deleted_at is null
          and not exists (select 1 from staff sa where sa.is_super_admin and sa.tenant_id = t.id)
          and (t.settlement_frequency = 'daily' or (t.settlement_frequency = 'weekly' and extract(dow from ${local}) = 1))
          and t.settlement_time <= ${local}::time
          and (t.settlement_last_run is null or t.settlement_last_run < ${local}::date)
          and (t.settlement_retry_at is null or t.settlement_retry_at <= now())`);
    if (!due.length) return;
    const dueIds = due.map((d) => d.id);

    const { rows: owing } = await pool.query(
      "select distinct tenant_id from settlements where status='pending' and amount >= $1 and tenant_id = any($2::uuid[])",
      [SETTLEMENT_MIN_KES, dueIds]);

    const { rows } = await pool.query(
      `select s.id as settlement_id, s.tenant_id, s.amount, ${SETTLEMENT_COLUMNS}, t.name, t.settlement_fee_mode
         from settlements s join tenants t on t.id = s.tenant_id
        where s.status='pending' and s.amount >= $1
          and t.platform_collect_enabled and ${SETTLEMENT_READY_SQL}
          and not exists (select 1 from staff sa where sa.is_super_admin and sa.tenant_id = t.id)   -- the platform owner is never paid its own money
          -- Paused while the licence has lapsed: what they collect keeps building up
          -- and is paid out once they renew.
          and t.status not in ('readonly', 'suspended')
          and (t.licence_ends is null or t.licence_ends >= current_date)
          and s.tenant_id = any($2::uuid[])`,
      [SETTLEMENT_MIN_KES, dueIds]);

    // Owing something but not payable right now (licence lapsed, no destination): leave them due.
    const payable = new Set(rows.map((r) => r.tenant_id));
    const held = new Set(owing.map((o) => o.tenant_id).filter((id) => !payable.has(id)));
    const failed = new Set();

    if (rows.length) {
      const ownerTenantId = await platformOwnerTenantId();
      const retried = new Set(due.filter((d) => d.retried).map((d) => d.id));
      for (const r of rows) {
        try {
          if (!ownerTenantId) throw new Error('no platform-owner tenant found');
          const { conversationId, fee, net } = await payoutRow(r, ownerTenantId);
          await pool.query('update tenants set settlement_retry_at=null where id=$1', [r.tenant_id]);
          console.log('settleTenants: queued payout', r.name, `KES ${net} (fee KES ${fee})`, conversationId);
        } catch (e) {
          failed.add(r.tenant_id);
          console.error('settleTenants:', r.name, e.message);
          await pool.query("update tenants set settlement_retry_at = now() + interval '1 hour' where id=$1", [r.tenant_id]);
          // Told once, on the first failure — then it quietly retries every hour until it works.
          if (!retried.has(r.tenant_id) && ownerTenantId) {
            await notifyOwner(ownerTenantId,
              `The payout to ${r.name} could not be sent: ${String(e.message).slice(0, 160)}. It will be retried every hour.`,
              { url: '/tenants', title: 'Payout failed' }).catch(() => {});
          }
        }
      }
    }

    const done = dueIds.filter((id) => !failed.has(id) && !held.has(id));
    if (done.length) {
      await pool.query(`update tenants set settlement_last_run = ${local}::date where id = any($1::uuid[])`, [done]);
    }
  } finally {
    settling = false;
  }
}

/**
 * Monthly statements: once a month has ended, write each billable tenant's
 * charges for it (see charges.js) and tell the platform owner they are ready.
 * Runs daily rather than only on the 1st so a day the server was down does not
 * skip a month; anything already written is left alone, so only the first
 * successful run of the month does anything.
 */
async function generateMonthEndCharges() {
  const { currentMonthKey } = await import('./charges.js');
  const nairobi = new Date(Date.now() + 3 * 3600 * 1000);
  const tomorrow = new Date(nairobi.getTime() + 24 * 3600 * 1000);
  // Only in the last hour of the last day of the Nairobi month.
  if (nairobi.getUTCHours() !== 23 || tomorrow.getUTCDate() !== 1) return;
  await generateMonthlyCharges(currentMonthKey());
}

async function generateMonthlyCharges(forKey) {
  const { currentMonthKey, previousMonthKey, snapshotCharges, monthWindow, settleAllFromCredit } = await import('./charges.js');
  const key = typeof forKey === 'string' ? forKey : previousMonthKey(currentMonthKey());
  const made = await snapshotCharges(key);
  // Anything a tenant has already paid ahead, and any statement of nothing, settles now.
  await settleAllFromCredit();
  if (!made) return;
  console.log(`generateMonthlyCharges: ${made} statement(s) for ${key}`);

  const ownerTenantId = await platformOwnerTenantId();
  if (!ownerTenantId) return;
  const { rows: [sum] } = await pool.query(
    'select count(*)::int as n, coalesce(sum(total), 0) as total from tenant_charges where month = $1',
    [monthWindow(key).month]);
  await notifyOwner(ownerTenantId,
    `Tenant statements for ${key} are ready: ${sum.n} tenant${sum.n === 1 ? '' : 's'}, KES ${Number(sum.total).toLocaleString('en-KE')} in total.`,
    { url: '/saas-revenue', title: 'Tenant statements' });
}

/**
 * A tenant clicking "Request payout" on the Settlements tab rather than
 * waiting for the 2am sweep. Same minimum, same destination account, same
 * 'processing' handoff to the b2c-result webhook — this just runs it now,
 * for one tenant, and reports failure back to the click instead of only a
 * server log.
 *
 * requestedAmount is optional and, when given, lets a tenant settle less
 * than everything sitting in pending (e.g. leaving a float, or matching a
 * specific bank deposit expectation) rather than always being forced to
 * take the whole balance out at once.
 */
export async function payoutTenantNow(tenantId, requestedAmount) {
  const { rows: [row] } = await pool.query(
    `select s.id as settlement_id, s.tenant_id, s.amount, ${SETTLEMENT_COLUMNS}, t.name, t.settlement_fee_mode,
            t.status as tenant_status, (t.licence_ends is not null and t.licence_ends < current_date) as licence_lapsed
       from settlements s join tenants t on t.id = s.tenant_id
      where s.tenant_id=$1 and s.status='pending'`,
    [tenantId]);
  if (!row) throw Object.assign(new Error('Nothing pending to settle.'), { status: 400 });
  // Only a tenant whose customers pay into the platform paybill is owed anything, and never the platform owner's own tenant.
  const { rows: [flags] } = await pool.query(
    `select t.platform_collect_enabled, exists (select 1 from staff sa where sa.is_super_admin and sa.tenant_id = t.id) as is_owner from tenants t where t.id = $1`, [tenantId]);
  if (!flags?.platform_collect_enabled || flags.is_owner) {
    throw Object.assign(new Error('This account is not paid out by the platform: its customers pay straight into its own paybill.'), { status: 400 });
  }
  if (['readonly', 'suspended'].includes(row.tenant_status) || row.licence_lapsed) {
    throw Object.assign(new Error(
      'Payouts are paused until your licence is renewed. The money collected for you is safe and keeps building up — renew under Licence & billing and it is released.'),
    { status: 402 });
  }

  const pending = Number(row.amount);
  const amount = requestedAmount == null ? pending : Number(requestedAmount);
  if (!(amount > 0) || !Number.isFinite(amount) || amount > pending) {
    throw Object.assign(new Error(`Enter an amount up to the pending KES ${pending}.`), { status: 400 });
  }
  if (amount < SETTLEMENT_MIN_KES) {
    throw Object.assign(new Error(`Minimum payout is KES ${SETTLEMENT_MIN_KES} — keep collecting until then.`), { status: 400 });
  }
  const missing = {
    phone: !row.settlement_phone && 'Set a settlement M-Pesa number first.',
    till: !row.settlement_till && 'Set a settlement till/paybill number first.',
    bank: (!row.settlement_bank_paybill || !row.settlement_account_number)
      && 'Set your settlement bank\'s paybill and your account number first.',
  }[row.settlement_method ?? 'phone'];
  if (missing) throw Object.assign(new Error(missing), { status: 400 });

  const ownerTenantId = await platformOwnerTenantId();
  if (!ownerTenantId) throw Object.assign(new Error('Platform payout account is not set up yet.'), { status: 503 });

  let payoutRow_ = row;
  /**
   * A partial request has to carve its own row rather than just paying out
   * less against the existing one: settlements_one_pending_per_tenant only
   * allows a single 'pending' row per tenant, and the un-requested
   * remainder has to stay pending (still accruing, still payable later) —
   * so the carved-off piece is inserted straight into 'processing',
   * skipping 'pending' entirely, which is what keeps this from ever
   * colliding with that constraint.
   */
  if (amount < pending) {
    await pool.query('update settlements set amount = amount - $2 where id=$1', [row.settlement_id, amount]);
    const { rows: [split] } = await pool.query(
      `insert into settlements (tenant_id, amount, method, status) values ($1,$2,$3,'processing') returning id`,
      [tenantId, amount, row.settlement_method ?? 'bank']);
    payoutRow_ = { ...row, settlement_id: split.id, amount };
  }

  const { conversationId, fee, net } = await payoutRow(payoutRow_, ownerTenantId);
  return { amount, fee, net, conversationId };
}

/**
 * Close sessions the router stopped talking about.
 *
 * RADIUS accounting only closes a session when the NAS sends Accounting-Stop.
 * A router that loses power, reboots, or has its tunnel cut never sends one, so
 * the row stays open for ever: the customer shows as online, "who is connected"
 * counts them, and an operator looking at an outage sees a screen full of
 * healthy customers.
 *
 * Interim updates arrive every five minutes. Twenty without one is four missed
 * in a row — not a dropped packet, a session that is gone. Stopped at the time
 * of the last update rather than now, so the recorded duration is the truth
 * rather than however long nobody noticed.
 */
async function closeStaleSessions() {
  const { rowCount } = await pool.query(`
    update radacct
       set acctstoptime = coalesce(acctupdatetime, acctstarttime),
           acctterminatecause = 'Lost-Carrier'
     where acctstoptime is null
       and coalesce(acctupdatetime, acctstarttime) < now() - interval '20 minutes'`);
  if (rowCount) console.log(`closed ${rowCount} stale RADIUS session(s)`);
}

async function ping(host) {
  const { execFile } = await import('node:child_process');
  return new Promise(res => execFile('ping', ['-c', '1', '-W', '2', String(host)], e => res(!e)));
}

async function ownerBrief() {
  const { rows } = await pool.query(`
    select t.id, t.name, s.owner_phone, x.collected, x.new_subs, x.down
    from tenants t
    cross join lateral (
      select coalesce(sum(p.amount),0) collected,
             (select count(*) from subscribers where tenant_id=t.id and created_at::date = current_date) new_subs,
             (select count(*) from routers where tenant_id=t.id and status='down') down
      from payments p where p.tenant_id=t.id and p.received_at::date = current_date) x
    join lateral (select phone owner_phone from staff where tenant_id=t.id and role='owner' limit 1) s on true
    where t.id in (${enabledTenants})`, ['ownerBrief']);
  for (const t of rows) {
    await send(t.id, t.owner_phone, 'brief',
      { collected: Number(t.collected).toLocaleString('en-KE'), subs: t.new_subs, down: t.down });
  }
}

/**
 * Act on the licence date, and nothing else.
 *
 *   past its end   read-only — every screen still loads, nothing can be changed
 *   still valid    full access, restored without anyone intervening
 *
 * Read-only rather than shut out: an operator who cannot see who owes them money
 * cannot collect it, and collecting it is how they renew.
 *
 * The owner is told by email and SMS before the switch, not after — otherwise
 * the first they hear of it is staff hitting a wall mid-task with no warning
 * it was coming. Sent through the platform's own gateways (sendViaPlatformGateway,
 * email.sendSystem), not the tenant's own configured ones: this is the platform
 * billing them, not them billing a customer, so it must go out even if their own
 * SMTP/SMS credit happens to be the thing that's lapsed too, and its wording is
 * not something a tenant's own template settings can rewrite. Best-effort — a
 * failed send never blocks the actual switch, since letting a tenant with no
 * working contact info keep full access indefinitely is worse than a missed notice.
 */
export async function expireTenantLicences() {
  // Pay what credit already covers first, so a tenant who has paid ahead is never locked for a statement they cover.
  {
    const { settleAllFromCredit } = await import('./charges.js');
    await settleAllFromCredit();
  }
  // The lock: a statement still unpaid after its due time (the 5th of the next month, 10:00 Nairobi) ends the licence
  // now. Setting the date to yesterday hands the tenant to the ordinary expiry below (read-only + the notice), and
  // paying the statement moves the date forward again.
  await pool.query(`
    update tenants t set licence_ends = current_date - 1
     where t.status = 'active' and t.converted_at is not null and t.subdomain <> 'demo'
       and t.licence_ends is not null and t.licence_ends >= current_date
       -- A date the platform owner set by hand holds until it passes. Read through to_jsonb so a database that does not
       -- have the column yet keeps working exactly as before.
       and coalesce((to_jsonb(t)->>'lock_exempt_until')::date, date '1970-01-01') < current_date
       and exists (select 1 from tenant_charges c
                    where c.tenant_id = t.id and c.status in ('open', 'invoiced')
                      and ((c.month + interval '1 month' + interval '4 days 10 hours') at time zone 'Africa/Nairobi') < now())`);

  const { rows: expiring } = await pool.query(`
    select id, name, licence_ends from tenants
     where status in ('active', 'trial')
       and licence_ends is not null
       and licence_ends < current_date`);

  for (const t of expiring) {
    const { rows: [owner] } = await pool.query(
      "select phone, email from staff where tenant_id=$1 and role='owner' limit 1", [t.id]);
    const body = `${t.name}: your Vibelink licence expired on ${fmtNairobiDate(t.licence_ends)}. Your account `
      + 'is switching to read-only — customers and hotspot visitors are not affected, but staff cannot make '
      + 'changes until you renew. Pay under Licence & billing to switch back on.';
    if (owner?.email) await email.sendSystem(t.id, owner.email, `${t.name}: your licence has expired`, body, { purpose: 'billing' }).catch(() => {});
    if (owner?.phone) await sendViaPlatformGateway(owner.phone, body).catch(() => {});
  }

  // An expired licence suspends the tenant (reason 'expired'): staff see only the licence page, their customers keep
  // service, and paying switches them back on. Older 'readonly' rows are moved over too. A tenant the platform owner
  // suspended by hand (no reason, or 'manual') is never touched here.
  await pool.query(`
    update tenants set status='suspended', suspended_reason='expired'
     where status in ('active', 'trial', 'readonly')
       and licence_ends is not null
       and licence_ends < current_date`);

  await pool.query(`
    update tenants set status='active', suspended_reason=null
     where (status='readonly' or (status='suspended' and suspended_reason='expired'))
       and (licence_ends is null or licence_ends >= current_date)`);

  // Money already paid that has not renewed anything yet (a payment that arrived
  // before there was a statement or reinstatement to settle it) is applied now.
  const { settleAllFromCredit } = await import('./charges.js');
  await settleAllFromCredit();
}

/**
 * Every two minutes: each PPPoE router's queues, and its PPP profile, checked
 * against the database.
 *
 * A customer change (added, edited, paid, paused, moved, deleted) already brings its
 * router in line within seconds (queueRouterSync in router-queues.js). This pass is
 * the safety net for everything that does not go through one of those: a customer
 * who expired overnight, a queue edited on the router by hand, a router that was
 * unreachable when the change happened.
 *
 * What it does not do is wipe: only Refresh clears the list and writes it fresh.
 * The router is contacted every pass (cheap: one read of the PPP profile, whose
 * local-address is put back if it has gone — its absence drops every login a second
 * after it authenticates). The queue list is only read and compared when the
 * customers, addresses or rates for that router changed since the last pass, or
 * every half hour regardless, to catch a queue someone edited on the router itself.
 */
let queuePassRunning = false;
// When the running pass started, and which one it is: a pass stuck on a router that stopped answering must not block every
// pass after it (each one used to see "still running" and give up, so queues stopped being kept in line at all).
let queuePassStarted = 0;
let queuePassToken = null;

let presencePassRunning = false;
async function syncOnlineCustomersJob() {
  if (presencePassRunning) return;   // a slow pass must not stack another behind it
  presencePassRunning = true;
  try {
    const { syncOnlineCustomers } = await import('./presence-sync.js');
    const { rows } = await pool.query(
      `select t.id from tenants t
        where t.id in (${enabledTenants})
          and exists (select 1 from routers r where r.tenant_id = t.id and r.status = 'up' and r.service_user is not null)`,
      ['syncOnlineCustomers']);
    for (const t of rows) {
      try {
        const s = await syncOnlineCustomers(t.id, { relocate: false });
        if (s.added || s.closed || s.unblocked) console.log(`syncOnlineCustomers: ${s.added} added, ${s.closed} closed, ${s.unblocked} taken off the block list`);
      } catch (e) {
        console.warn('syncOnlineCustomers:', e.message);
      }
    }
  } finally {
    presencePassRunning = false;
  }
}

let tr069PassRunning = false;
async function syncTr069DevicesJob() {
  if (tr069PassRunning) return;
  tr069PassRunning = true;
  try {
    const m = await import('./tr069.js');
    await m.syncDevices().catch((e) => console.warn('tr069 syncDevices:', e.message));
    const { rows } = await pool.query(`select id from tenants where id in (${enabledTenants})`, ['syncTr069Devices']);
    for (const t of rows) {
      try {
        const linked = await m.matchDevices(t.id);
        const provisioned = await m.autoProvisionNew(t.id);
        if (linked.linked || provisioned.provisioned) {
          console.log(`tr069: tenant ${t.id} — ${linked.linked} linked, ${provisioned.provisioned} provisioned`);
        }
      } catch (e) {
        console.warn('tr069 tenant pass:', t.id, '—', e.message);
      }
    }
  } finally {
    tr069PassRunning = false;
  }
}

/**
 * Booked technician visits (tickets.scheduled_at): about three hours before, text the customer a reminder and the
 * technician the address, once. Booking again (moving the visit) resets it.
 */
async function sendVisitReminders() {
  const { textCustomer, textTechnician } = await import('./visits.js');
  const { rows } = await pool.query(`
    select t.id, t.tenant_id from tickets t
     where t.scheduled_at is not null and t.visit_reminded_at is null and t.status <> 'resolved'
       and t.scheduled_at > now() and t.scheduled_at <= now() + interval '3 hours'
       and t.tenant_id in (${enabledTenants})`, ['sendVisitReminders']);
  for (const t of rows) {
    // Marked first: a visit is reminded once even if a text fails, rather than every ten minutes until it does not.
    await pool.query('update tickets set visit_reminded_at = now() where id=$1', [t.id]);
    await textCustomer(t.tenant_id, t.id, { reminder: true }).catch((e) => console.warn('visit reminder', e.message));
    await textTechnician(t.tenant_id, t.id).catch((e) => console.warn('visit tech reminder', e.message));
  }
}

/**
 * Daily data usage, exactly. RADIUS accounting keeps one running total per session, which cannot say how much of it
 * was used on which day. Every 5 minutes this takes the difference between each session's total now and the total it
 * had last time, and adds it to the client's row for today (Nairobi day). A session already running when tracking
 * began is only counted from then on; one that starts afterwards is counted from its first byte. A counter that went
 * backwards (a new session reusing an id) restarts from zero.
 */
async function accumulateUsage() {
  await pool.query("insert into usage_cursor (acctuniqueid, in_bytes, out_bytes) values ('__start__', 0, 0) on conflict do nothing");
  await pool.query(`
    with changed as (
      select distinct on (r.acctuniqueid)
             r.acctuniqueid, s.id as sub_id, s.tenant_id,
             coalesce(r.acctinputoctets, 0) as i, coalesce(r.acctoutputoctets, 0) as o,
             c.in_bytes as ci, c.out_bytes as co, (c.acctuniqueid is null) as fresh,
             r.acctstarttime >= (select updated_at from usage_cursor where acctuniqueid = '__start__') as after_start
        from radacct r
        join subscribers s on s.pppoe_user = r.username and s.service = 'pppoe'
        left join usage_cursor c on c.acctuniqueid = r.acctuniqueid
       where (r.acctstoptime is null or r.acctstoptime > now() - interval '1 day')
         and (c.acctuniqueid is null
              or c.in_bytes is distinct from coalesce(r.acctinputoctets, 0)
              or c.out_bytes is distinct from coalesce(r.acctoutputoctets, 0))
       order by r.acctuniqueid, s.created_at
    ), deltas as (
      select *,
             case when fresh then (case when after_start then i else 0 end) when i >= ci then i - ci else i end as din,
             case when fresh then (case when after_start then o else 0 end) when o >= co then o - co else o end as dout
        from changed
    ), add_usage as (
      insert into usage_daily (tenant_id, subscriber_id, day, down_bytes, up_bytes)
      select tenant_id, sub_id, (now() at time zone 'Africa/Nairobi')::date, sum(dout), sum(din)
        from deltas where din > 0 or dout > 0 group by tenant_id, sub_id
      on conflict (subscriber_id, day) do update
        set down_bytes = usage_daily.down_bytes + excluded.down_bytes, up_bytes = usage_daily.up_bytes + excluded.up_bytes
      returning 1
    )
    insert into usage_cursor (acctuniqueid, in_bytes, out_bytes, updated_at)
    select acctuniqueid, i, o, now() from deltas
    on conflict (acctuniqueid) do update set in_bytes = excluded.in_bytes, out_bytes = excluded.out_bytes, updated_at = now()`);
  // Cursors for sessions that ended more than two days ago, or whose accounting rows are gone, are no longer needed.
  await pool.query(`
    delete from usage_cursor c
     where c.acctuniqueid <> '__start__'
       and (not exists (select 1 from radacct r where r.acctuniqueid = c.acctuniqueid)
            or exists (select 1 from radacct r where r.acctuniqueid = c.acctuniqueid and r.acctstoptime < now() - interval '2 days'))`);
}

/**
 * Is each radio, switch or ONU that has an address alive? Pinged from the router it is locked to (or the organisation's only router). Two
 * misses in a row mark it down (one lost round is not a fault), one answer marks it up. A router that cannot be reached leaves the device
 * as it was: a router problem is not the radio's fault.
 */
/**
 * Keep the walled garden's IP-level allow current. Guests reach the sign-in page (and M-Pesa) before logging in only through addresses the router
 * has been told about, and those were looked up once, when the router was last configured. A hostname that moves (put behind Cloudflare, a new
 * origin address, Cloudflare handing out a different pair) leaves every router allowing the OLD address, and no guest can then load the sign-in page,
 * on every router at once. So the lookup is repeated every 15 minutes, from several public resolvers, and a router is touched only when the answer
 * has changed (applyWalledGarden diffs). Routers are read three at a time and a router that cannot be reached is left for the next round.
 */
let walledGardenRunning = false;
async function refreshWalledGardens() {
  if (walledGardenRunning) return;
  walledGardenRunning = true;
  try {
    const ros = await import('./routeros.js');
    const secrets = await import('./secrets.js');
    const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();
    const { rows: routers } = await pool.query(
      `select r.id, r.name, r.host, r.api_port, r.service_user, r.service_password_enc, t.subdomain, hs.walled_garden
         from routers r
         join tenants t on t.id = r.tenant_id
         left join hotspot_settings hs on hs.tenant_id = r.tenant_id
        where r.status = 'up' and r.role in ('hotspot','both') and r.autoconfig_last_ok = true
          and r.service_user is not null and r.service_password_enc is not null
          and r.tenant_id in (${enabledTenants})`, ['refreshWalledGardens']);
    const one = async (r) => {
      let conn;
      try {
        const hosts = [...(r.walled_garden ?? []), r.subdomain ? `${r.subdomain}.${root}` : null].filter(Boolean);
        if (!hosts.length) return;
        conn = await ros.connect({ host: String(r.host).split('/')[0], port: r.api_port ?? 8728, user: r.service_user, password: secrets.decrypt(r.service_password_enc), timeoutSec: 8 });
        await ros.applyWalledGarden(conn, hosts);
      } catch (e) {
        console.warn('refreshWalledGardens:', r.name, '-', e.message);
      } finally {
        if (conn) ros.close(conn);
      }
    };
    for (let i = 0; i < routers.length; i += 3) await Promise.all(routers.slice(i, i + 3).map(one));
  } finally {
    walledGardenRunning = false;
  }
}

/**
 * Keep every hotspot router's sign-in page the same as the one the server would serve now. A router keeps the copy it was sent when it was last
 * configured; a landing-page edit re-sends it, but a changed plan list, hotspot network, branding, or a newer page version on the server did not
 * reach routers that were set up earlier, so guests there saw an old or broken page until someone pressed Configure by hand. Each router's file
 * carries "vibelink-hotspot-login v<N> h:<hash>" (the hash is of the page the server renders for that router). Every 10 minutes the page is
 * rendered again here, and a router whose file is stock, missing, an older version, or has a different hash is sent the new page.
 */
let loginPageSyncRunning = false;
// What was last sent to each router (version and hash). RouterOS cannot hand back the start of a file this large, so a router often reports 'unknown'; for those
// the page is sent only when this record says the router has not had the current page (so a restart sends it once, and nothing is re-sent every run).
const loginPageSent = new Map();
async function syncHotspotLoginPages() {
  if (loginPageSyncRunning) return;
  loginPageSyncRunning = true;
  try {
    const ros = await import('./routeros.js');
    const secrets = await import('./secrets.js');
    const { PAGE_VERSION, MARKER } = await import('./hotspot-portal.js');
    const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();
    const { rows: routers } = await pool.query(
      `select r.id, r.name, r.host, r.api_port, r.service_user, r.service_password_enc, t.subdomain
         from routers r
         join tenants t on t.id = r.tenant_id
        where r.status = 'up' and r.role in ('hotspot','both') and r.autoconfig_last_ok = true
          and r.service_user is not null and r.service_password_enc is not null and t.subdomain is not null
          and r.tenant_id in (${enabledTenants})`, ['syncHotspotLoginPages']);
    const one = async (r) => {
      let conn;
      try {
        const url = `https://${r.subdomain}.${root}/hotspot/login.html?router=${r.id}`;
        const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(10000) });
        const body = res.ok ? await res.text() : '';
        if (!body.includes(MARKER)) return; // the server cannot show the page right now: leave the router's copy alone
        const want = /h:([0-9a-f]{10})/.exec(body.slice(0, 400))?.[1] ?? null;
        conn = await ros.connect({ host: String(r.host).split('/')[0], port: r.api_port ?? 8728, user: r.service_user, password: secrets.decrypt(r.service_password_enc), timeoutSec: 8 });
        const info = await ros.loginPageInfo(conn, PAGE_VERSION);
        const key = `${PAGE_VERSION}:${want ?? ''}`;
        const behind = info.state === 'unknown'
          ? (!!want && loginPageSent.get(r.id) !== key)
          : info.state !== 'current' || (want && info.hash && info.hash !== want);
        if (!behind) { if (info.state === 'current') loginPageSent.set(r.id, key); return; }
        const page = await ros.pushHotspotPage(conn, { url });
        loginPageSent.set(r.id, key);
        console.log('syncHotspotLoginPages:', r.name, '- sent', page.bytes, 'bytes (was', info.state, info.version ?? '', info.hash ?? '', ')');
      } catch (e) {
        console.warn('syncHotspotLoginPages:', r.name, '-', e.message);
      } finally {
        if (conn) try { ros.close(conn); } catch { /* already gone */ }
      }
    };
    for (let i = 0; i < routers.length; i += 3) await Promise.all(routers.slice(i, i + 3).map(one));
  } finally {
    loginPageSyncRunning = false;
  }
}

/** Website clients (domain / hosting): raise the coming invoices and send reminders. Platform-owner business, so not per tenant. */
async function webServiceBilling() {
  const r = await (await import('./web-services.js')).runBilling();
  if (r.raised || r.reminded) console.log('webServiceBilling: raised', r.raised, 'invoice(s), sent', r.reminded, 'reminder(s)');
}

/** Router chaining monitor: see router-chaining.js. */
let chainedRunning = false;
async function watchChained() {
  if (chainedRunning) return;
  chainedRunning = true;
  try { await (await import('./router-chaining.js')).watchChainedRouters({ notify: notifyOwner }); } finally { chainedRunning = false; }
}

let linkDevicesRunning = false;
async function checkLinkDevices() {
  if (linkDevicesRunning) return;
  linkDevicesRunning = true;
  try {
    const ros = await import('./routeros.js');
    const secrets = await import('./secrets.js');
    const { pingRouterFor } = await import('./shared-links.js');
    const { rows: links } = await pool.query(
      `select l.id, l.tenant_id, l.ip, l.ping_router_id from shared_links l
        where l.ip is not null and l.tenant_id in (${enabledTenants})`, ['checkLinkDevices']);
    if (!links.length) return;
    const { rows: routers } = await pool.query(
      `select id, tenant_id, name, host, api_port, status, service_user, service_password_enc,
              (service_user is not null and service_password_enc is not null) as has_creds
         from routers where tenant_id = any($1::uuid[])`, [[...new Set(links.map((l) => l.tenant_id))]]);
    const byRouter = new Map();
    for (const l of links) {
      const r = pingRouterFor(l, routers.filter((x) => x.tenant_id === l.tenant_id));
      if (!r || !r.has_creds || r.status !== 'up') continue;
      if (!byRouter.has(r.id)) byRouter.set(r.id, { router: r, links: [] });
      byRouter.get(r.id).links.push(l);
    }
    for (const { router, links: mine } of byRouter.values()) {
      let conn;
      try {
        conn = await ros.connect({
          host: String(router.host).split('/')[0], port: router.api_port ?? 8728,
          user: router.service_user, password: secrets.decrypt(router.service_password_enc), timeoutSec: 8,
        });
        for (const l of mine.slice(0, 60)) {
          const ping = await ros.pingHost(conn, l.ip, 3).catch(() => null);
          if (!ping) continue;                                  // the router could not do the ping: no answer either way
          const ok = ping.received > 0;
          await pool.query(
            `update shared_links set
                ping_fails = case when $2 then 0 else ping_fails + 1 end,
                ping_ok = case when $2 then true when ping_fails + 1 >= 2 then false else ping_ok end,
                down_since = case when $2 then null when ping_ok is false then down_since when ping_fails + 1 >= 2 then now() else down_since end,
                ping_ms = case when $2 then $3 else ping_ms end,
                ping_at = now()
              where id = $1`, [l.id, ok, ping.avgMs]);
        }
      } catch (e) {
        console.warn('checkLinkDevices:', router.name, '-', e.message);
      } finally {
        if (conn) ros.close(conn);
      }
    }
  } finally {
    linkDevicesRunning = false;
  }
}

/**
 * Online but no internet. A line the router lists as connected can still be unusable: the CPE is hung, the ONU or
 * cable is faulty, or the far end stopped answering while the PPPoE session stayed up. Each pass reads every PPPoE
 * session's counters (one call per router) and compares them with the last pass. A line whose counters did not move
 * is pinged from the router; one that does not answer is marked unreachable. Idle-but-answering lines are not
 * flagged: a quiet household is not a fault. Pings per router are capped so a big router cannot stall the pass.
 */
let onlineLinesRunning = false;
async function checkOnlineLines() {
  if (onlineLinesRunning) return;
  onlineLinesRunning = true;
  const PINGS_PER_ROUTER = 40;
  try {
    const ros = await import('./routeros.js');
    const secrets = await import('./secrets.js');
    const { rows: routers } = await pool.query(
      `select id, tenant_id, name, host, api_port, service_user, service_password_enc
         from routers
        where status = 'up' and autoconfig_last_ok = true and role in ('pppoe','both')
          and service_user is not null and service_password_enc is not null
          and tenant_id in (${enabledTenants})`, ['checkOnlineLines']);

    for (const r of routers) {
      let conn;
      try {
        conn = await ros.connect({
          host: String(r.host).split('/')[0], port: r.api_port ?? 8728,
          user: r.service_user, password: secrets.decrypt(r.service_password_enc), timeoutSec: 8,
        });
        const sessions = await ros.pppoeSessionCounters(conn);
        const { rows: prevRows } = await pool.query(
          'select pppoe_user, rx_bytes, tx_bytes, uptime_sec, state, bad_since from line_health where tenant_id=$1 and router_id=$2',
          [r.tenant_id, r.id]);
        const prev = new Map(prevRows.map((p) => [p.pppoe_user, p]));
        let pinged = 0;
        for (const s of sessions) {
          const p = prev.get(s.user);
          const moved = !p || s.rx == null || s.tx == null
            || (p.uptime_sec != null && s.uptimeSec != null && s.uptimeSec < p.uptime_sec)   // a new session
            || Number(p.rx_bytes) !== s.rx || Number(p.tx_bytes) !== s.tx;
          let state = 'ok';
          let pingOk = null;
          let badSince = null;
          if (!moved) {
            if (s.address && pinged < PINGS_PER_ROUTER) {
              pinged += 1;
              const ping = await ros.pingHost(conn, s.address, 2).catch(() => null);
              if (ping) {
                pingOk = ping.received > 0;
                state = pingOk ? 'idle' : 'unreachable';
                badSince = pingOk ? null : (p?.bad_since ?? new Date());
              } else { state = p?.state ?? 'idle'; badSince = p?.bad_since ?? null; }
            } else {
              // Over the cap this pass: keep what we last knew rather than guess.
              state = p?.state ?? 'idle';
              badSince = p?.bad_since ?? null;
            }
          }
          await pool.query(
            `insert into line_health (tenant_id, pppoe_user, router_id, address, rx_bytes, tx_bytes, uptime_sec, ping_ok, state, bad_since, checked_at)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())
             on conflict (tenant_id, pppoe_user) do update set router_id=excluded.router_id, address=excluded.address,
               rx_bytes=excluded.rx_bytes, tx_bytes=excluded.tx_bytes, uptime_sec=excluded.uptime_sec, ping_ok=excluded.ping_ok,
               state=excluded.state, bad_since=excluded.bad_since, checked_at=now()`,
            [r.tenant_id, s.user, r.id, s.address, s.rx, s.tx, s.uptimeSec, pingOk, state, badSince]);
        }
        // Lines that are no longer connected on this router drop out.
        await pool.query(
          'delete from line_health where tenant_id=$1 and router_id=$2 and pppoe_user <> all($3::text[])',
          [r.tenant_id, r.id, sessions.map((s) => s.user)]);
      } catch (e) {
        console.warn('checkOnlineLines:', r.name, '-', e.message);
      } finally {
        if (conn) ros.close(conn);
      }
    }
  } finally {
    onlineLinesRunning = false;
  }
}

async function syncRouterQueuesJob() {
  if (queuePassRunning && Date.now() - queuePassStarted < 10 * 60000) return;   // a slow pass must not stack another behind it
  if (queuePassRunning) console.warn('syncRouterQueues: the last pass has been stuck for over 10 minutes; starting a new one');
  const token = {};
  queuePassToken = token;
  queuePassRunning = true;
  queuePassStarted = Date.now();
  try {
    const { syncRouterNow } = await import('./router-queues.js');
    const { rows } = await pool.query(
      `select id, tenant_id, name, host, api_port, role, pppoe_pool, service_user, service_password_enc
         from routers
        where status = 'up' and autoconfig_last_ok = true and role in ('pppoe','both')
          and service_user is not null and service_password_enc is not null
          and tenant_id in (${enabledTenants})`, ['syncRouterQueues']);

    for (const r of rows) {
      try {
        // At most 3 minutes per router: one that stops answering mid-command is left, and the rest still get their pass.
        let timer;
        const out = await Promise.race([
          syncRouterNow(r),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('no answer from the router for 3 minutes; moved on to the next')), 180000); }),
        ]).finally(() => clearTimeout(timer));
        if (out?.some((l) => /[1-9][0-9]* (added|updated|removed|failed)/.test(l))) console.log('syncRouterQueues:', r.name, '—', out.join('; '));
      } catch (e) {
        console.warn('syncRouterQueues:', r.name, '—', e.message);
      }
    }
  } finally {
    if (queuePassToken === token) queuePassRunning = false;
  }
}
