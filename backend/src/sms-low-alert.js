/**
 * Low SMS balance alerts, for tenants who send through the platform's own SMS gateway (their platform_sms_balance).
 *
 * The platform owner switches it on and picks a threshold (Tenants → Platform SMS gateways → Low balance alerts). Once an hour,
 * every tenant using the platform gateway whose balance is at or under the threshold is told: an SMS to their alert number (or
 * the owner's phone), sent on the platform's own gateway so it costs the tenant nothing and still arrives when they have no credit
 * left, plus a notification on their staff's phones and laptops. A tenant is told again at most every 3 days while still low, and
 * once at once when they run out. Topping up above the threshold resets it. The platform owner can also send it by hand.
 *
 * "Using the platform gateway" means it sent at least one message through it in the last 60 days: a tenant with their own gateway
 * and a leftover platform balance is not nagged about a balance they do not use.
 */
import { pool } from './db.js';
import { DEMO_SUBDOMAIN } from './demo-mode.js';

const MISSING = new Set(['42703', '42P01']);   // the migration has not run yet: column or table missing
const REMIND_EVERY_DAYS = 3;

export async function getLowAlertSettings() {
  try {
    const { rows: [c] } = await pool.query('select low_alert_enabled, low_alert_threshold from platform_sms_config where id');
    return { ready: true, enabled: !!c?.low_alert_enabled, threshold: c?.low_alert_threshold ?? 100 };
  } catch (e) {
    if (MISSING.has(e.code)) return { ready: false, enabled: false, threshold: 100 };
    throw e;
  }
}

export async function setLowAlertSettings({ enabled, threshold }) {
  const t = Math.max(1, Math.min(100000, Math.round(Number(threshold) || 100)));
  await pool.query(
    `insert into platform_sms_config (id, low_alert_enabled, low_alert_threshold) values (true, $1, $2)
     on conflict (id) do update set low_alert_enabled = excluded.low_alert_enabled, low_alert_threshold = excluded.low_alert_threshold`,
    [!!enabled, t]);
  return getLowAlertSettings();
}

/** Tenants on the platform gateway at or under the threshold, with when they were last told. */
export async function lowTenants(threshold) {
  const { rows } = await pool.query(
    `select t.id, t.name, t.subdomain, t.platform_sms_balance as balance, t.platform_sms_low_alerted_at as alerted_at,
            (select max(l.at) from sms_log l where l.tenant_id = t.id and l.provider like 'platform:%' and l.provider <> 'platform:alert' and l.status = 'sent') as last_platform_send
       from tenants t
      where t.platform_sms_balance <= $1
        and t.deleted_at is null and t.status in ('active', 'readonly') and t.subdomain <> $2
        and exists (select 1 from sms_log l where l.tenant_id = t.id and l.provider like 'platform:%' and l.provider <> 'platform:alert' and l.status = 'sent'
                     and l.at > now() - interval '60 days')
      order by t.platform_sms_balance, t.name`, [threshold, DEMO_SUBDOMAIN]);
  return rows;
}

const messageFor = (name, balance) => (Number(balance) <= 0
  ? `Vibelink: ${name}, your SMS balance has run out. Your customers are not getting payment receipts, codes or reminders by SMS. Top up in Settings > SMS gateways > Buy credits.`
  : `Vibelink: ${name}, your SMS balance is low: ${balance} message${Number(balance) === 1 ? '' : 's'} left. Top up in Settings > SMS gateways > Buy credits so your customers keep getting their SMS.`);

/** Tell one tenant now. Returns where it went. */
export async function sendLowAlert(tenantId) {
  const { rows: [t] } = await pool.query(
    `select t.id, t.name, t.platform_sms_balance as balance,
            coalesce((select nullif(alert_phone, '') from app_settings where tenant_id = t.id),
                     (select phone from staff where tenant_id = t.id and role = 'owner' and phone is not null limit 1),
                     nullif(t.support_phone, '')) as phone
       from tenants t where t.id = $1`, [tenantId]);
  if (!t) throw Object.assign(new Error('No such tenant'), { status: 404 });
  const body = messageFor(t.name, t.balance);
  const sms = await import('./sms.js');
  let smsResult = { ok: false, error: 'no phone number for the owner' };
  if (t.phone) {
    // The platform's own gateway, not the tenant's balance: free to them, and it still arrives when their balance is 0.
    smsResult = await sms.sendViaPlatformGateway(t.phone, body);
    await pool.query("insert into sms_log (tenant_id, provider, phone, body, status, detail) values ($1, 'platform:alert', $2, $3, $4, $5)",
      [t.id, t.phone, body, smsResult.ok ? 'sent' : 'failed', smsResult.ok ? 'Low balance alert from Vibelink (not charged)' : String(smsResult.error ?? 'failed')]).catch(() => {});
  }
  let pushed = false;
  try {
    const push = await import('./push.js');
    await push.sendPush(t.id, { title: Number(t.balance) <= 0 ? 'SMS balance used up' : 'SMS balance low', body, url: '/settings?tab=sms' });
    pushed = true;
  } catch (e) { console.error('low sms alert push failed', t.id, e.message); }
  await pool.query('update tenants set platform_sms_low_alerted_at = now() where id = $1', [t.id]);
  return { id: t.id, name: t.name, balance: t.balance, sms: smsResult.ok, phone: t.phone ? `…${String(t.phone).slice(-3)}` : null, pushed };
}

/** The hourly job: tell every low tenant that is due, and re-arm the ones that have topped up. */
export async function lowSmsBalanceJob() {
  const s = await getLowAlertSettings();
  if (!s.ready || !s.enabled) return;
  // Topped up above the threshold: the next time they run low they are told again straight away.
  await pool.query('update tenants set platform_sms_low_alerted_at = null where platform_sms_low_alerted_at is not null and platform_sms_balance > $1', [s.threshold]);
  for (const t of await lowTenants(s.threshold)) {
    const last = t.alerted_at ? new Date(t.alerted_at).getTime() : 0;
    // Told already: again after a few days, or now if they have run out since (a send after the last alert used the last credit).
    const ranOutSince = Number(t.balance) <= 0 && t.last_platform_send && new Date(t.last_platform_send).getTime() > last;
    if (last && Date.now() - last < REMIND_EVERY_DAYS * 86400000 && !ranOutSince) continue;
    await sendLowAlert(t.id).catch((e) => console.error('low sms alert failed', t.id, e.message));
  }
}
