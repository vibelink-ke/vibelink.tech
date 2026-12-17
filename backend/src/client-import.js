/**
 * Clients → Import from a file.
 *
 * The browser reads the spreadsheet (any of the usual exports: our own, or another billing system's
 * "clients with packages" list), works out which column is which, lets the operator match each package
 * name to one of ours, and sends the rows here in batches already normalised to one shape:
 *
 *   { line, service: 'pppoe'|'hotspot', name, phone, phoneAlt, accountCode, planId, username, password,
 *     expiresOn: 'YYYY-MM-DD'|null, location, email, balance, staticIp, mac }
 *
 * Every row stands alone: one bad row is reported and the rest still go in. A row that is already here
 * (same PPPoE username, or the same device with time running) is left alone, so running the same file
 * twice does not make doubles. Nobody is texted: a migration must not send hundreds of welcome or
 * "your account expired" messages, so an imported line that has already run out is marked as told.
 */
import crypto from 'node:crypto';

const MAC = /^([0-9A-F]{2}[:-]){5}[0-9A-F]{2}$/i;
const IPV4 = /^(\d{1,3}\.){3}\d{1,3}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const MAX_ROWS = 100;

/** Any Kenyan way of writing a mobile number → 2547…/2541…, or '' when it is not one. */
export function normPhone(v) {
  const d = String(v ?? '').replace(/\D/g, '');
  if (/^254[17]\d{8}$/.test(d)) return d;
  if (/^0[17]\d{8}$/.test(d)) return '254' + d.slice(1);
  if (/^[17]\d{8}$/.test(d)) return '254' + d;
  return d.length >= 9 && d.length <= 15 ? d : '';
}

const cleanText = (v, max = 120) => {
  const s = String(v ?? '').replace(/<[^>]*>/g, '').trim();
  return s ? s.slice(0, max) : null;
};

/**
 * deps: { pool, radius, secrets, auth, ros, allocateAccountCode(tenantId, crossTenant), logActivity(subscriberId, account, action, detail) }
 */
export async function importClientRows(deps, tenant, rows, { routerId = null, wallet = false } = {}) {
  const { pool, radius, secrets, auth } = deps;
  const tz = String(tenant.timezone ?? 'Africa/Nairobi').split(' ')[0];

  const { rows: plans } = await pool.query('select id, title, service, duration_min, rate_up, rate_down from plans where tenant_id=$1', [tenant.id]);
  const planById = new Map(plans.map((p) => [p.id, p]));
  const { rows: routers } = await pool.query('select id from routers where tenant_id=$1', [tenant.id]);
  const routerOk = new Set(routers.map((r) => r.id));
  const router = routerId && routerOk.has(routerId) ? routerId : null;

  // End of the given day in the business's own time zone: an export that only gives a date means "until that day is over".
  const endOfDay = async (day) => {
    if (!day || !DAY.test(day)) return null;
    const { rows: [x] } = await pool.query(
      `select ((($1::date + 1)::timestamp) at time zone $2) - interval '1 second' as at`, [day, tz]);
    return x.at ? new Date(x.at) : null;
  };

  // One router connection for every hotspot device in the batch, opened only when one needs binding.
  let conn = null;
  let connFailed = null;
  const bind = async (mac, plan, comment) => {
    if (!router) return 'no router chosen';
    if (connFailed) return connFailed;
    try {
      if (!conn) {
        const { rows: [r] } = await pool.query('select host, api_port, service_user, service_password_enc from routers where id=$1', [router]);
        if (!r?.service_user || !r.service_password_enc) { connFailed = 'router not configured yet'; return connFailed; }
        conn = await deps.ros.connect({
          host: String(r.host).split('/')[0], port: r.api_port ?? 8728,
          user: r.service_user, password: secrets.decrypt(r.service_password_enc), timeoutSec: 8,
        });
      }
      await deps.ros.bindDeviceByMac(conn, { mac, downKbps: plan.rate_down ?? 2000, upKbps: plan.rate_up ?? 1000, comment });
      return null;
    } catch (e) {
      if (!conn) connFailed = `router not reachable (${e.message})`;
      return conn ? e.message : connFailed;
    }
  };

  const results = [];
  try {
    for (const row of rows.slice(0, MAX_ROWS)) {
      const line = Number(row?.line) || null;
      try {
        const out = row?.service === 'hotspot'
          ? await hotspotRow(row)
          : await pppoeRow(row);
        results.push({ line, ...out });
      } catch (e) {
        results.push({ line, status: 'failed', error: e.message });
      }
    }
  } finally {
    if (conn) try { deps.ros.close(conn); } catch { /* closing a dead socket */ }
  }
  return results;

  async function pppoeRow(row) {
    const notes = [];
    const plan = row.planId ? planById.get(row.planId) : null;
    if (row.planId && (!plan || plan.service !== 'pppoe')) throw new Error('that package is not a PPPoE package here');

    // Login: as the old system had it, but with any spaces taken out ("JOHN DOE" becomes "JOHNDOE"): the customer's router must
    // then be set to that. Only something no router could send (a line break, a control character) or absurdly long is refused.
    const printable = (v) => /^[^\x00-\x1f\x7f]{1,64}$/.test(v);
    const rawUser = String(row.username ?? '').trim();
    let user = rawUser.replace(/\s+/g, '') || null;
    if (user && user !== rawUser) notes.push(`spaces taken out of the PPPoE username ("${rawUser}" is now ${user}): set it on their router`);
    let pass = String(row.password ?? '').trim() || null;
    if (user && !printable(user)) {
      notes.push('PPPoE username has characters a router cannot send, so no login was set: give them one on the client');
      user = null; pass = null;
    }
    if (user) {
      const { rows: [same] } = await pool.query(
        'select account_code from subscribers where tenant_id=$1 and lower(pppoe_user)=lower($2) limit 1', [tenant.id, user]);
      if (same) return { status: 'already', account: same.account_code, note: `PPPoE ${user} is already here` };
      const { rows: [used] } = await pool.query('select 1 from radcheck where tenant_id=$1 and username=$2 limit 1', [tenant.id, user]);
      if (used) throw new Error(`login ${user} is already used by a voucher or access code here`);
      if (!pass || !printable(pass)) {
        pass = String(1000000 + crypto.randomInt(0, 9000000));
        notes.push(`it had no usable password, so a new one was made (${pass}): set it on their router`);
      }
    }

    // Account number: as in the file (CSN002, 2221, 0394, 29), spaces taken out. When another client here already has
    // it, this one is added as a further line on that account, tagged with its name, rather than given a different number.
    const phone = normPhone(row.phone);
    const given = String(row.accountCode ?? '').replace(/\s+/g, '').slice(0, 40);   // no spaces: "CSN 002" becomes CSN002
    let account = null;
    let lineLabel = null;
    if (given) {
      const { rows: lines } = await pool.query(
        'select name, phone, pppoe_user, line_label from subscribers where tenant_id=$1 and account_code=$2', [tenant.id, given]);
      // The same customer imported before (same name or phone on that account): left alone.
      const nm = String(cleanText(row.name) ?? '').toLowerCase();
      if (!user && lines.some((l) => (phone && l.phone === phone) || (nm && String(l.name ?? '').toLowerCase() === nm))) {
        return { status: 'already', account: given, note: `account ${given} is already here` };
      }
      let elsewhere = false;
      if (tenant.platform_collect_enabled) {
        const { rowCount } = await pool.query(
          `select 1 from subscribers s join tenants t on t.id = s.tenant_id
            where t.platform_collect_enabled and s.tenant_id <> $1 and s.account_code = $2`, [tenant.id, given]);
        elsewhere = rowCount > 0;
      }
      if (elsewhere) {
        notes.push(`account ${given} is used by another ISP on the shared paybill`);
      } else {
        account = given;
        if (lines.length) {
          const base = (cleanText(row.name, 40) || user || 'Line').trim();
          const labels = new Set(lines.map((l) => l.line_label ?? ''));
          lineLabel = base;
          for (let n = 2; labels.has(lineLabel); n++) lineLabel = `${base} ${n}`;
          notes.push(`account ${given} already had a client, so this was added as a second line on it ("${lineLabel}")`);
        }
      }
    }
    if (!account) {
      account = await deps.allocateAccountCode(tenant.id, tenant.platform_collect_enabled);
      if (!account) throw new Error('could not find a free account number');
      notes.push(given ? `given account ${account}` : `no account number in the file, given ${account}`);
    }

    const expires = (await endOfDay(row.expiresOn)) ?? (await endOfDay(new Date().toLocaleDateString('en-CA', { timeZone: tz })));
    const expired = expires < new Date();
    const ip = String(row.staticIp ?? '').trim();
    const { rows: [s] } = await pool.query(
      `insert into subscribers (tenant_id, account_code, name, phone, phone_alt, service, plan_id, router_id,
         pppoe_user, pppoe_pass, static_ip, location, email, expires_at, status, expired_notice_for, line_label)
       values ($1,$2,$3,$4,$5,'pppoe',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) returning id, account_code`,
      [tenant.id, account,
       cleanText(row.name) || user || phone || account, phone, normPhone(row.phoneAlt) || null,
       plan?.id ?? null, router, user, user ? pass : null, IPV4.test(ip) ? ip : null,
       cleanText(row.location), /@/.test(String(row.email ?? '')) && !/^n\/[ag]@/i.test(String(row.email)) ? cleanText(row.email) : null,
       expires, expired ? 'expired' : 'active', expired ? expires : null, lineLabel]);

    if (user) await radius.syncSubscriberCredentials(pool, tenant.id, s.id);

    // Their customer-portal login, made the same way as for a client added by hand (but not texted).
    // A further line on an account signs in with that account's existing portal password.
    const { rows: [sibling] } = lineLabel
      ? await pool.query(
        'select portal_password_hash, portal_password_enc from subscribers where tenant_id=$1 and account_code=$2 and id <> $3 and portal_password_hash is not null limit 1',
        [tenant.id, s.account_code, s.id])
      : { rows: [] };
    if (sibling) {
      await pool.query('update subscribers set portal_password_hash=$2, portal_password_enc=$3 where id=$1',
        [s.id, sibling.portal_password_hash, sibling.portal_password_enc]);
    } else {
      const portal = String(100000 + crypto.randomInt(0, 900000));
      await pool.query('update subscribers set portal_password_hash=$2, portal_password_enc=$3 where id=$1',
        [s.id, await auth.hashPassword(portal), secrets.configured() ? secrets.encrypt(portal) : null]);
    }

    const bal = Number(row.balance);
    if (Number.isFinite(bal) && bal > 0) {
      if (wallet) {
        await pool.query(
          `insert into account_wallets (tenant_id, account_code, balance, updated_at) values ($1,$2,$3,now())
           on conflict (tenant_id, account_code) do update set balance = account_wallets.balance + excluded.balance, updated_at = now()`,
          [tenant.id, s.account_code, Math.round(bal * 100) / 100]);
      } else notes.push(`balance ${bal} not brought across`);
    }
    await deps.logActivity(s.id, s.account_code, 'Account created', 'Imported from a file');
    if (!plan) notes.push('no package');
    if (!phone) notes.push('no usable phone number');
    return { status: 'created', account: s.account_code, ...(notes.length ? { note: notes.join('; ') } : {}) };
  }

  async function hotspotRow(row) {
    const mac = String(row.mac ?? '').trim().toUpperCase().replace(/-/g, ':');
    if (!MAC.test(mac)) throw new Error('no device MAC address');
    const plan = row.planId ? planById.get(row.planId) : null;
    if (!plan || plan.service !== 'hotspot') throw new Error('no hotspot package chosen for it');
    const ends = await endOfDay(row.expiresOn);
    const left = ends ? Math.min(Math.floor((ends - Date.now()) / 1000), plan.duration_min * 60) : 0;
    if (left < 20 * 60) return { status: 'skipped', note: left > 0 ? 'under 20 minutes left' : 'no time left' };
    const grant = hotspotGrantSeconds(left, plan.duration_min * 60);

    const { rows: [has] } = await pool.query(
      `select code from vouchers where tenant_id=$1 and mac=$2::macaddr and status='in_use' and expires_at > now() limit 1`, [tenant.id, mac]);
    if (has) return { status: 'already', note: `device already has voucher ${has.code}` };

    const v = await radius.issueVoucherAccess(pool, tenant.id, plan.id, normPhone(row.phone) || null, mac,
      { expiresInSeconds: grant, sessionSeconds: grant });
    if (router) await pool.query('update vouchers set router_id=$2 where id=$1', [v.id, router]);
    await pool.query(
      `insert into voucher_devices (voucher_id, mac, router_id, label) values ($1,$2,$3,$4)
       on conflict (voucher_id, mac) do nothing`, [v.id, mac, router, cleanText(row.name, 60)]);
    const problem = await bind(mac, plan, `${v.code} — imported`);
    const mins = Math.round(left / 60);
    const given = Math.round(grant / 60);
    return {
      status: 'created', voucher: v.code,
      note: `${plan.title}, ${mins} min left, given ${given % 60 ? `${given} min` : `${given / 60} h`}${problem ? `; not yet on the router: ${problem}` : ''}`,
    };
  }
}

/**
 * The time a hotspot guest brought in from elsewhere gets: under 20 minutes is not brought across at all; otherwise whole
 * hours, one for every hour started past the first 20 minutes (20-79 min left gives 1 hour, 80-139 gives 2, and so on),
 * never more than the package itself (capSec). 0 means leave them out.
 */
export function hotspotGrantSeconds(leftSec, capSec) {
  if (!(leftSec >= 20 * 60)) return 0;
  const grant = (Math.floor((leftSec - 20 * 60) / 3600) + 1) * 3600;
  return capSec > 0 ? Math.min(grant, capSec) : grant;
}
