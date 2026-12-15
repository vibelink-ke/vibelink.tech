/**
 * Outbound email, one SMTP account per tenant.
 *
 * Shaped deliberately like sms.js: same idea of a per-tenant gateway, the same
 * template variables, the same "store the credential encrypted and never return
 * it" rule. An operator who has set up SMS should recognise all of this.
 *
 * SMTP rather than a hosted API on purpose. Every tenant already has a mailbox
 * with their domain, and asking them to sign up for a sending service before
 * they can email an invoice is a step most will not take.
 */
import nodemailer from 'nodemailer';
import { pool } from './db.js';
import * as secrets from './secrets.js';
import { subscriberVars, orgVars, SUBSCRIBER_VARS_SQL } from './sms.js';

/** What the Settings screen renders, and what credentialsComplete() checks. */
export const FIELDS = [
  { key: 'host', label: 'SMTP host', placeholder: 'smtp.gmail.com', required: true },
  { key: 'port', label: 'Port', placeholder: '587', required: true },
  { key: 'username', label: 'Username', placeholder: 'billing@yourdomain.co.ke' },
  { key: 'password', label: 'Password', secret: true },
  { key: 'from_email', label: 'From address', placeholder: 'billing@yourdomain.co.ke', required: true },
  { key: 'from_name', label: 'From name', placeholder: 'Your Company' },
];

/** Read the tenant's config, decrypting the password for use — never for display. */
export async function config(tenantId) {
  const { rows: [c] } = await pool.query(
    'select * from tenant_email_config where tenant_id=$1', [tenantId]);
  if (!c) return null;

  let password = null;
  if (c.password_enc) {
    // A rotated key makes old ciphertext unreadable. Report that as "no
    // password" so the send fails with an SMTP auth error the operator can act
    // on, rather than a crash halfway through a billing run.
    try { password = secrets.decrypt(c.password_enc); } catch { password = null; }
  }
  return { ...c, password };
}

function transportFor(c) {
  return nodemailer.createTransport({
    host: c.host,
    port: Number(c.port) || 587,
    secure: Boolean(c.secure),
    auth: c.username ? { user: c.username, pass: c.password ?? '' } : undefined,
    // Kenyan links to overseas SMTP are slow enough that the default can fire
    // during an otherwise fine handshake.
    connectionTimeout: 15000,
    greetingTimeout: 15000,
  });
}

/**
 * Send one message. Returns { ok } rather than throwing: email is a side effect
 * of billing, and a bounced invoice must not roll back the invoice itself.
 */
export async function send(tenantId, to, subject, body, { html = false } = {}) {
  const c = await config(tenantId);
  // A tenant with no email gateway of their own uses the platform's (free, up to PLATFORM_DAILY_LIMIT a day).
  if (!c || !c.enabled) return sendViaPlatform(tenantId, to, subject, body, { html });

  try {
    const from = c.from_name ? `"${c.from_name}" <${c.from_email}>` : c.from_email;
    await transportFor(c).sendMail({ from, to, subject, [html ? 'html' : 'text']: body });
    await pool.query(
      'insert into email_log (tenant_id, to_email, subject, status) values ($1,$2,$3,$4)',
      [tenantId, to, subject, 'sent']);
    await pool.query(
      'update tenant_email_config set last_sent_at=now(), last_error=null where tenant_id=$1',
      [tenantId]);
    return { ok: true };
  } catch (e) {
    await pool.query(
      'insert into email_log (tenant_id, to_email, subject, status, error) values ($1,$2,$3,$4,$5)',
      [tenantId, to, subject, 'failed', e.message.slice(0, 300)]).catch(() => {});
    await pool.query('update tenant_email_config set last_error=$2 where tenant_id=$1',
      [tenantId, e.message.slice(0, 300)]).catch(() => {});
    return { ok: false, error: e.message };
  }
}

/**
 * Send to a subscriber, with the same {placeholders} the SMS templates use.
 *
 * Reuses sms.js's variable builder rather than growing a second dialect: an
 * operator should not have to learn that {plan} works in a text but not in an
 * email.
 */
export async function sendToSubscriber(tenantId, subscriberId, subject, body) {
  const { rows: [s] } = await pool.query(
    `select ${SUBSCRIBER_VARS_SQL}, s.email
       from subscribers s
       left join plans p on p.id = s.plan_id
       left join routers r on r.id = s.router_id
      where s.id = $1 and s.tenant_id = $2`, [subscriberId, tenantId]);
  if (!s?.email) return { ok: false, error: 'Customer has no email address' };

  const vars = subscriberVars(s, await orgVars(tenantId, s.router_id ?? null, s.connection_type ?? null));
  const fill = (t) => String(t ?? '').replace(/\{(\w+)\}/g, (m, k) => vars[k] ?? m);
  return send(tenantId, s.email, fill(subject), fill(body));
}

/** Emails a tenant may send a day through the platform's own mail gateway, free. A tenant with its own SMTP is not limited. */
export const PLATFORM_DAILY_LIMIT = 50;

/**
 * Send as the platform on behalf of a tenant that has no SMTP of its own. From: the tenant's name on the platform's address (a tenant's own domain
 * cannot be the sender without its mail records), Reply-To: the tenant's support email so a customer's reply reaches the tenant. Every send is logged
 * under the tenant with via='platform', and that log is what the daily limit counts.
 */
async function sendViaPlatform(tenantId, to, subject, body, { html = false } = {}) {
  const p = await platformTransport('billing');
  if (!p) return { ok: false, error: 'No email gateway configured' };
  const { transport } = p;
  let used = 0;
  try {
    const { rows: [n] } = await pool.query(
      `select count(*)::int as n from email_log
        where tenant_id=$1 and via='platform' and status='sent'
          and created_at >= date_trunc('day', now() at time zone 'Africa/Nairobi') at time zone 'Africa/Nairobi'`, [tenantId]);
    used = n?.n ?? 0;
  } catch { /* the via column is not there yet (schema not applied): sent without the limit until it is */ }
  if (used >= PLATFORM_DAILY_LIMIT) {
    return { ok: false, limited: true, error: `The free limit of ${PLATFORM_DAILY_LIMIT} emails a day on the platform mail gateway has been reached. Set up your own email under Settings → Email to send more.` };
  }
  try {
    const { rows: [t] } = await pool.query(
      "select t.name, a.prefs->>'supportEmail' as reply from tenants t left join app_settings a on a.tenant_id = t.id where t.id=$1", [tenantId]);
    const fromAddr = p.c.fromEmail;
    const name = String(t?.name ?? 'Vibelink').replace(/["<>\r\n]/g, '').slice(0, 60);
    await transport.sendMail({
      from: `"${name}" <${fromAddr}>`, to, subject, [html ? 'html' : 'text']: body,
      ...(t?.reply && /^\S+@\S+$/.test(t.reply) ? { replyTo: t.reply } : {}),
    });
    await pool.query('insert into email_log (tenant_id, to_email, subject, status, via) values ($1,$2,$3,$4,$5)', [tenantId, to, subject, 'sent', 'platform'])
      .catch(() => pool.query('insert into email_log (tenant_id, to_email, subject, status) values ($1,$2,$3,$4)', [tenantId, to, subject, 'sent']).catch(() => {}));
    await platformResult(p.c);
    return { ok: true, via: 'platform', left: Math.max(0, PLATFORM_DAILY_LIMIT - used - 1) };
  } catch (e) {
    await platformResult(p.c, e.message);
    await pool.query('insert into email_log (tenant_id, to_email, subject, status, error, via) values ($1,$2,$3,$4,$5,$6)', [tenantId, to, subject, 'failed', e.message.slice(0, 300), 'platform']).catch(() => {});
    return { ok: false, error: e.message };
  }
}

/**
 * The platform's own SMTP accounts, set in /admin → Platform email: 'support' (password resets, sign-in links, welcome and staff
 * invites) and 'billing' (reminders and receipts for ISPs without their own email, licence notices). When the one asked for is not
 * set (or switched off) the other is used, unless `exact`; with neither, PLATFORM_SMTP_* from the server's environment.
 * { host, port, secure, username, password, fromEmail, fromName, source, purpose } or null.
 */
export const PLATFORM_PURPOSES = ['support', 'billing'];
export async function platformConfig(purpose = 'support', { exact = false } = {}) {
  const order = exact ? [purpose] : [purpose, ...PLATFORM_PURPOSES.filter((p) => p !== purpose)];
  try {
    for (const p of order) {
      const { rows: [c] } = await pool.query('select * from platform_email_gateways where purpose=$1', [p]);
      if (c?.host && c.enabled) {
        let password = null;
        if (c.password_enc) { try { password = secrets.decrypt(c.password_enc); } catch { password = null; } }
        return { host: c.host, port: c.port, secure: c.secure, username: c.username, password, fromEmail: c.from_email, fromName: c.from_name || 'Vibelink', source: 'admin', purpose: p };
      }
    }
  } catch { /* table not created yet: fall back to the environment */ }
  if (exact || !process.env.PLATFORM_SMTP_HOST) return null;
  const raw = process.env.PLATFORM_SMTP_FROM || '';
  return {
    host: process.env.PLATFORM_SMTP_HOST,
    port: Number(process.env.PLATFORM_SMTP_PORT) || 587,
    secure: process.env.PLATFORM_SMTP_SECURE === 'true',
    username: process.env.PLATFORM_SMTP_USER || null,
    password: process.env.PLATFORM_SMTP_PASS ?? '',
    fromEmail: /<([^>]+)>/.exec(raw)?.[1] || raw || 'no-reply@vibelink.tech',
    fromName: (/^\s*"?([^"<]*?)"?\s*</.exec(raw)?.[1] || 'Vibelink').trim() || 'Vibelink',
    source: 'env',
    purpose: null,
  };
}

async function platformTransport(purpose = 'support', opts = {}) {
  const c = await platformConfig(purpose, opts);
  if (!c) return null;
  return { c, transport: transportFor(c) };
}

/** Record how a platform gateway's last send went, for the admin page. */
async function platformResult(c, error = null) {
  if (c?.source !== 'admin') return;
  await pool.query(
    error ? 'update platform_email_gateways set last_error=$2 where purpose=$1' : 'update platform_email_gateways set last_sent_at=now(), last_error=null where purpose=$1',
    error ? [c.purpose, String(error).slice(0, 300)] : [c.purpose]).catch(() => {});
}

/** A test message through the platform gateway, from /admin. */
export async function sendPlatformTest(to, purpose = 'support') {
  const p = await platformTransport(purpose, { exact: true });
  if (!p) return { ok: false, error: `The ${purpose} email gateway is not set (or is switched off).` };
  try {
    await p.transport.sendMail({
      from: `"${String(p.c.fromName).replace(/["<>\r\n]/g, '')}" <${p.c.fromEmail}>`, to,
      subject: `Vibelink ${purpose} email test`,
      text: purpose === 'billing'
        ? 'This is a test from the Vibelink billing mail gateway. If you are reading it, reminders and receipts for ISPs without their own email, and licence notices, will be sent.'
        : 'This is a test from the Vibelink support mail gateway. If you are reading it, password resets, sign-in links and staff invites will be sent.',
    });
    await platformResult(p.c);
    return { ok: true };
  } catch (e) {
    await platformResult(p.c, e.message);
    return { ok: false, error: e.message };
  }
}

/**
 * Account-security mail — password resets, magic-link sign-in — as opposed to
 * the customer notices `send()` above handles.
 *
 * Tries the tenant's own gateway first so it arrives from a recognised
 * address, but a brand-new tenant (or one that's locked itself out precisely
 * because nobody remembers the SMTP password) has no working gateway to try.
 * The platform gateway (/admin → Platform email, or PLATFORM_SMTP_*) is the fallback so "I forgot my password" still works then.
 */
export async function sendSystem(tenantId, to, subject, body, { purpose = 'support' } = {}) {
  const c = await config(tenantId);
  if (c?.enabled) {
    const r = await send(tenantId, to, subject, body);
    if (r.ok) return r;
  }
  const p = await platformTransport(purpose);
  if (!p) return { ok: false, error: 'No email gateway configured' };
  try {
    await p.transport.sendMail({
      from: `"${String(p.c.fromName).replace(/["<>\r\n]/g, '')}" <${p.c.fromEmail}>`,
      to, subject, text: body,
    });
    await platformResult(p.c);
    return { ok: true };
  } catch (e) {
    await platformResult(p.c, e.message);
    return { ok: false, error: e.message };
  }
}

export function missingFields(c = {}) {
  return FIELDS.filter((f) => f.required && !String(c[f.key] ?? '').trim()).map((f) => f.label);
}

/**
 * The four system emails this app actually sends, editable per tenant —
 * same idea as sms.js's DEFAULTS/PLACEHOLDERS, kept as its own copy rather
 * than shared: an email has a subject an SMS does not, and the two channels
 * should be free to drift in wording without one screen's edit silently
 * changing the other's.
 *
 * {link} carries the actual reset/sign-in/invite token in three of these —
 * removing it from a saved template does not fail the send, since an
 * operator gets to decide what belongs in their own wording, but it does
 * mean the recipient has no way to act on the email. The Settings screen
 * flags that rather than the backend refusing to save it.
 */
export const DEFAULTS = {
  password_reset: {
    subject: 'Reset your {company} password',
    body: 'Reset your password: {link}\n\nThis link expires in 30 minutes and works once. If you did not request this, ignore it.',
  },
  magic_link: {
    subject: 'Your {company} sign-in link',
    body: 'Sign in: {link}\n\nThis link expires in 15 minutes and works once. If you did not request this, ignore it.',
  },
  // The only one of the four with no {company} anywhere — the other three at least name it in the
  // subject. Bare credentials with no context read like they could have come from anyone; naming who
  // set them up, and why, matters here the same way it does for the money-related SMS templates
  // (sms.js's own DEFAULTS comment).
  customer_credentials: {
    subject: 'Your {company} account login details',
    body: 'Your {company} customer portal login has been set.\n\nAccount number: {account}\nPassword: {password}',
  },
  staff_password_reset: {
    subject: 'Your {company} password has been reset',
    body: 'Hello {name},\n\nAn administrator reset your password.\n\nSign in: {link}\nUsername: {username}\nNew password: {password}\n\nChange it after you sign in. If you were not expecting this, tell your administrator.',
  },
  // Customers with an email address get these alongside the SMS (jobs.js remind and notifyExpired). Clear the subject or body to stop them.
  reminder: {
    subject: '{company}: your internet expires {expires}',
    body: 'Hello {name},\n\nYour {company} internet expires {expires}.\n\nTo stay connected, pay through M-Pesa Paybill {paybill}, account {account}.\n\nThank you.',
  },
  expired: {
    subject: '{company}: your internet has expired',
    body: 'Hello {name},\n\nYour {company} internet expired on {expires} and has been disconnected.\n\nTo reconnect, pay through M-Pesa Paybill {paybill}, account {account}. You are back online within a minute of paying.\n\nThank you.',
  },
  staff_invite: {
    subject: "You've been invited to {company}",
    body: 'Set up your login: {link}\n\nThis link expires in 3 days. If this wasn\'t expected, ignore it.',
  },
};

export const PLACEHOLDERS = [
  { token: 'company',  desc: 'Your company name' },
  { token: 'name',     desc: "The recipient's name (blank for the two account-recovery emails, which are looked up by identifier)" },
  { token: 'link',     desc: 'The actual reset, sign-in or invite link — the email has no working action without it' },
  { token: 'account',  desc: "The customer's account number" },
  { token: 'password', desc: 'A freshly generated password' },
  { token: 'username', desc: "The staff member's sign-in name (their username, else email or phone)" },
  { token: 'expires',  desc: 'When the customer\'s service runs out (reminder and expired emails)' },
  { token: 'paybill',  desc: 'The Paybill number to pay (reminder and expired emails)' },
];

const render = (tpl, vars) => String(tpl ?? '').replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');
export const fill = (tpl, vars) => render(tpl, vars);

/**
 * A template merged over its default — an override may set just the subject or just the body.
 * On the tenant itself (tenants.email_templates), not the SMTP config row — a tenant with no SMTP
 * setup of their own still needs their wording read back correctly, not silently ignored.
 */
export async function template(tenantId, key) {
  const { rows: [row] } = await pool.query(
    'select email_templates from tenants where id=$1', [tenantId]);
  return { ...DEFAULTS[key], ...(row?.email_templates?.[key] ?? {}) };
}
