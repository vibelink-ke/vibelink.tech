import axios from 'axios';
import { pool, siteProfileFor } from './db.js';
import { fmtNairobiDate } from './nairobi-time.js';

/**
 * SMS gateways. Each tenant picks a primary in Settings -> SMS; the rest act as failover
 * in the order they are configured. Credentials live in tenant_sms_config.credentials.
 */
/**
 * None of these ever set a request timeout, so a gateway that goes slow or simply
 * stops answering — rather than cleanly rejecting — hung the request until whatever
 * the OS's own TCP timeout happens to be (minutes, not seconds). One send stuck like
 * that blocks the sender behind it too: sendSms tries providers in order and awaits
 * each one before moving to the next. Worse for the platform relay specifically
 * (POST /api/platform-sms/relay in server.js) — a sibling deployment's own outbound
 * fetch has to give up first, so it reports a plain timeout with no HTTP status at
 * all, none of the accept/reject logic below ever runs, and no failover to that
 * deployment's own local gateway happens until its own client-side timeout fires.
 */
const GATEWAY_TIMEOUT_MS = 15000;

/**
 * Plain GSM 03.38 text, or does this need UCS-2? HostPinnacle's msgType has to match what the
 * body actually contains — send an em dash, a curly quote or an ellipsis under msgType:'text'
 * (declared regardless of content, before this existed) and they reject the whole message with
 * "Msg Text and MsgType Mismatch" (status 171), not just drop the one offending character. Every
 * one of those punctuation marks turns up in this codebase's own prose voice, including inside a
 * few SMS templates themselves (an em dash reads naturally in "You earned a point — total 3"),
 * so detecting per-message and switching to 'unicode' when needed survives that house style
 * without hunting down and rewriting every occurrence by hand. Unicode SMS costs more per
 * segment (70 GSM-7-equivalent characters instead of 160) — worth it next to the alternative,
 * which was never delivering the message at all.
 */
const GSM7 = /^[A-Za-z0-9 \r\n@£$¥èéùìòÇØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ!"#¤%&'()*+,./:;<=>?¡ÄÖÑÜ§¿äöñüà{}~|€^\\[\]-]*$/;
const isGsm7 = (s) => GSM7.test(String(s ?? ''));

const PROVIDERS = {
  // HostPinnacle Kenya — https://smsportal.hostpinnacle.co.ke
  hostpinnacle: async (c, to, msg) => axios.post(
    'https://smsportal.hostpinnacle.co.ke/SMSApi/send',
    new URLSearchParams({
      userid: c.userid, password: c.password, senderid: c.sender_id,
      mobile: to, msg, msgType: isGsm7(msg) ? 'text' : 'unicode', duplicatecheck: 'true',
      output: 'json', sendMethod: 'quick'
    }),
    { timeout: GATEWAY_TIMEOUT_MS, headers: { apikey: c.api_key, 'Content-Type': 'application/x-www-form-urlencoded', 'cache-control': 'no-cache' } }
  ),

  africastalking: async (c, to, msg) => axios.post(
    'https://api.africastalking.com/version1/messaging',
    new URLSearchParams({ username: c.username, to: '+' + to, message: msg, from: c.sender_id }),
    { timeout: GATEWAY_TIMEOUT_MS, headers: { apiKey: c.api_key, Accept: 'application/json' } }
  ),

  textsms: async (c, to, msg) => axios.post('https://sms.textsms.co.ke/api/services/sendsms/', {
    apikey: c.api_key, partnerID: c.partner_id, shortcode: c.sender_id, mobile: to, message: msg
  }, { timeout: GATEWAY_TIMEOUT_MS }),

  ujumbe: async (c, to, msg) => axios.post('https://ujumbesms.co.ke/api/messaging',
    { data: [{ message_bag: { numbers: to, message: msg, sender: c.sender_id } }] },
    { timeout: GATEWAY_TIMEOUT_MS, headers: { 'X-Authorization': c.api_key, email: c.email } }),

  mobitech: async (c, to, msg) => axios.post('https://api.mobitechtechnologies.com/sms/sendsms',
    { mobile: to, response_type: 'json', sender_name: c.sender_id, service_id: 0, message: msg },
    { timeout: GATEWAY_TIMEOUT_MS, headers: { 'h_api_key': c.api_key } }),

  twilio: async (c, to, msg) => axios.post(
    `https://api.twilio.com/2010-04-01/Accounts/${c.account_sid}/Messages.json`,
    new URLSearchParams({ To: '+' + to, From: c.from, Body: msg }),
    { timeout: GATEWAY_TIMEOUT_MS, auth: { username: c.account_sid, password: c.auth_token } }),

  // Same API as plain Twilio SMS — only the whatsapp: prefix on both numbers
  // differs. The operator's "from" field is just their WhatsApp-enabled
  // number (Twilio's own sandbox number while testing, or an approved
  // WhatsApp Business sender in production); the prefix is added here so
  // it never has to be typed or remembered.
  twilio_whatsapp: async (c, to, msg) => axios.post(
    `https://api.twilio.com/2010-04-01/Accounts/${c.account_sid}/Messages.json`,
    new URLSearchParams({ To: `whatsapp:+${to}`, From: `whatsapp:${c.from}`, Body: msg }),
    { timeout: GATEWAY_TIMEOUT_MS, auth: { username: c.account_sid, password: c.auth_token } }),

  custom: async (c, to, msg) => axios.post(c.url,
    JSON.parse(String(c.body_template ?? '{}').replace('{to}', to).replace('{message}', msg)),
    { timeout: GATEWAY_TIMEOUT_MS, headers: c.headers ?? {} })
};

/**
 * Did the provider actually accept the message?
 *
 * Most of these APIs answer HTTP 200 and put the real outcome in the body, so
 * `axios` not throwing proves nothing. Without these checks a rejected message is
 * logged as "sent" and failover never happens — the message just disappears.
 * Anything we have no rule for falls back to the HTTP status.
 */
const ACCEPTED = {
  /**
   * HostPinnacle answers in more than one shape.
   *
   * Sometimes a word — "success" — and sometimes a numeric gateway code, where
   * 1701 means the message was accepted. The check only recognised the words,
   * so a perfectly delivered message came back as "rejected" while the balance
   * went down: the operator sees a failure, the customer gets the text, and
   * nobody can reconcile the two.
   *
   * Accepting on the absence of an error rather than the presence of one exact
   * word, since the failure shapes are far better signposted than the successes.
   */
  hostpinnacle: (d) => {
    const raw = d?.response ?? d ?? {};
    const status = String(raw.status ?? raw.code ?? raw.statusCode ?? '').toLowerCase();
    const message = String(raw.message ?? raw.description ?? '').toLowerCase();

    // Their documented success codes, plus the plain words.
    const SUCCESS_CODES = ['1701', '200', '0', '100'];
    if (SUCCESS_CODES.includes(status)) return true;
    if (/success|queued|sent|submitted|accepted/.test(status)) return true;
    if (/success|queued|sent|submitted|accepted/.test(message)) return true;

    // Anything that names itself an error is a rejection.
    if (raw.errorCode || raw.error || /fail|error|invalid|insufficient|denied/.test(status + ' ' + message)) {
      return false;
    }
    // No verdict either way: treat as sent. A message that arrived and was
    // logged as rejected is worse than the reverse — it hides a working
    // gateway and sends the operator looking for a fault that is not there.
    return true;
  },
  africastalking: (d) => {
    const r = d?.SMSMessageData?.Recipients ?? [];
    return r.length > 0 && r.some((x) => /success/i.test(String(x.status ?? '')));
  },
  textsms: (d) => {
    const r = Array.isArray(d?.responses) ? d.responses : [d];
    return r.some((x) => Number(x?.['respose-code'] ?? x?.['response-code'] ?? x?.code) === 200);
  },
  ujumbe: (d) => !/error/i.test(String(d?.status ?? d?.message ?? '')),
  mobitech: (d) => {
    const r = Array.isArray(d) ? d[0] : d;
    return String(r?.status_code ?? r?.status ?? '') === '1000' || /success/i.test(String(r?.message ?? ''));
  },
  twilio: (d) => !['failed', 'undelivered'].includes(String(d?.status ?? '').toLowerCase()),
  twilio_whatsapp: (d) => !['failed', 'undelivered'].includes(String(d?.status ?? '').toLowerCase()),
  custom: () => true,   // whatever the operator pointed us at
};

const accepted = (provider, res) => {
  if (res?.status && (res.status < 200 || res.status >= 300)) return false;
  const check = ACCEPTED[provider];
  return check ? check(res?.data) : true;
};

/**
 * {company} leads every money-related and paybill-instruction template below (receipt, partial,
 * reminder, outage) — added deliberately, not cosmetic. These are exactly the shape of message
 * Kenyan SMS fraud impersonates ("KES X received", "pay paybill Y") — a text with no identifiable
 * sender beyond a shortcode the recipient may not recognise reads exactly like one of those, and a
 * real customer has no way to tell the two apart except by trusting a number. Naming the company in
 * the body itself is the one thing that works regardless of which gateway or sender ID actually
 * carries it. welcome and chat_offline already led with {company}; voucher does not, on purpose —
 * that one fires seconds after a purchase the guest just made on this tenant's own branded portal,
 * so there is no such ambiguity to resolve.
 */
export const DEFAULTS = {
  receipt:  '{company}: KES {amount} received, ref {code}. Active until {expires}. Thank you!',
  voucher:  'Your code is {code}. Valid until {expires}. Tap {link} to connect.{points_line}',
  reminder: '{company}: Hi {name}, your internet expires {expires}. Pay Paybill {paybill} acc {account} to stay connected.',
  partial:  '{company}: KES {amount} received. Balance KES {balance}. {days} day(s) of service remaining.',
  outage:   '{company}: Outage at {site}. Our engineers are on it — ETA {eta}. Sorry for the disruption.',
  brief:    'Today: KES {collected} collected, {subs} new clients, {down} router(s) down.',
  // Free-text sends (POST /api/messages, POST /api/sms/bulk) pass the body through
  // the same renderer, so {name}/{account}/{expires} still interpolate per recipient.
  custom:   '{body}',
  welcome:  'Welcome to {company}, {first_name}. Your account number is {account} — quote it when '
          + 'you pay. Paybill {paybill}. Plan: {plan} at KES {price}. Help: {support_phone} {support_email}',
  // Sent once per chat, only when nobody on staff is currently online (see
  // /chat/start) — an immediate acknowledgment rather than leaving a
  // visitor typing into what looks like silence. Deliberately sets an
  // expectation ("as soon as we're back") rather than promising a time
  // nobody configured.
  // {account_status} and {help_link} are always passed (empty string when
  // not applicable — a signed-out visitor, or a tenant with no published
  // articles) rather than only sometimes included, so the template stays
  // one plain editable string instead of needing conditional logic.
  chat_offline: 'Thanks for reaching out to {company}. Our team is offline right now — we saw your '
              + 'message and will reply as soon as we\'re back.{account_status}{help_link} '
              + 'Urgent? Call {support_phone}.',
  // A hotspot guest whose payment prompt never reached them, or whose M-Pesa balance was too low (sent by the chat assistant, see chatbot.js).
  payment_failed: '{company}: your payment of KES {amount} did not go through{reason_line}. No money was taken. Please try again from the Wi-Fi login page.',
  // A customer's ticket, step by step (ticket-updates.js). Clear one to blank in Settings → Templates to stop it.
  ticket_opened: '{company}: Hi {name}, we have received your request {number}: {subject}. We will text you when a technician is assigned. Help: {support_phone}',
  ticket_assigned: '{company}: {tech} ({tech_phone}) is handling your request {number}.{visit_line} Check they are our staff: {verify_link}',
  ticket_started: '{company}: {tech} has started work on your request {number}. Call {tech_phone} if you need them.',
  ticket_resolved: '{company}: your request {number} is resolved. If anything is still wrong, call {support_phone} and quote {number}.',
  // Sent once when a line is cut off for not paying (jobs.js notifyExpired). Clear it to blank in Settings → Templates to stop it.
  expired: '{company}: Hi {name}, your internet expired on {expires}. Pay Paybill {paybill} acc {account} to reconnect.',
};

const render = (tpl, vars) => String(tpl).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');

/**
 * A new customer's welcome message carries their portal sign-in. When the operator's own wording has no {portal_password} or {portal_login} in it,
 * the login is added at the end, so a customised welcome does not leave the customer without a password.
 */
const withPortalLogin = (body, vars) => (vars.portal_login && vars.portal_password && !body.includes(vars.portal_password) ? `${body}${vars.portal_login}` : body);

/**
 * Fill the tags in a message an operator wrote.
 *
 * Separate from `render`, and used before it, because the two run at different
 * moments and conflating them is what sent customers the literal text
 * "{name}{account}{phone}...".
 *
 * The custom template is `{body}`, and render makes a single pass: it replaced
 * {body} with whatever was typed and stopped. Every tag inside that text
 * survived untouched and went out over the wire exactly as written. The tags
 * were listed in the composer, insertable by clicking, documented — and never
 * substituted by anything.
 *
 * So the operator's text is expanded here first, against that recipient's own
 * values, and the finished sentence is what {body} then receives. Doing it in
 * this order also means a customer whose name happens to contain braces cannot
 * have it expanded as though it were a tag of ours.
 */
export const fill = (text, vars) => render(text ?? '', vars);

/**
 * Every token a template may use, for the UI to list.
 *
 * The point is that one written message reaches each customer with their own
 * details in it — a bulk send addressed to "Dear customer" is the thing this
 * exists to avoid. Unknown tokens render as empty rather than being left on
 * screen as literal braces.
 */
export const PLACEHOLDERS = [
  { token: 'name',          desc: 'Full name' },
  { token: 'first_name',    desc: 'First name only' },
  { token: 'account',       desc: 'Account number they quote when paying' },
  { token: 'phone',         desc: 'Their primary number' },
  { token: 'plan',          desc: 'Plan name' },
  { token: 'price',         desc: 'Plan price' },
  { token: 'speed',         desc: 'Plan speed, e.g. 10/5 Mbps' },
  { token: 'expires',       desc: 'When their service runs out' },
  { token: 'days_left',     desc: 'Days until expiry' },
  { token: 'status',        desc: 'active, expired, paused …' },
  { token: 'balance',       desc: 'Outstanding balance' },
  { token: 'company',       desc: 'Your company name' },
  { token: 'support_phone', desc: 'Your customer care number' },
  { token: 'support_email', desc: 'Your support email' },
  { token: 'paybill',       desc: 'Your default paybill or till' },
  { token: 'router',        desc: 'Router they are connected to' },
  { token: 'portal',        desc: 'Link to their customer portal sign-in page' },
  { token: 'portal_password', desc: 'New customers only: their first portal password' },
  { token: 'portal_login',  desc: 'New customers only: the portal link, account and password' },
  { token: 'account_status', desc: 'A signed-in chat visitor\'s own status/days-left, or blank' },
  { token: 'help_link',      desc: 'Link to the public help center, or blank if nothing is published' },
  { token: 'code',           desc: 'Hotspot visitors only: the code they are using now' },
  { token: 'points',         desc: 'Hotspot visitors only: their loyalty points' },
];

/** The joins a row needs before subscriberVars can fill every token. */
export const SUBSCRIBER_VARS_SQL = `
  s.*, p.title as plan_title, coalesce(s.custom_price, p.price) as plan_price,
  p.rate_down, p.rate_up, r.name as router_name`;

/** Build the token map for one subscriber. `org` is per-tenant and looked up once. */
export function subscriberVars(s, org = {}) {
  const days = s.expires_at
    ? Math.ceil((new Date(s.expires_at) - Date.now()) / 86400000)
    : null;
  const mbps = (k) => (k ? Math.round(k / 1000) : 0);
  return {
    name: s.name ?? '',
    first_name: (s.name ?? '').trim().split(/\s+/)[0] ?? '',
    account: `${org.accountPrefix ?? ''}${s.account_code ?? ''}`,
    phone: s.phone ?? '',
    plan: s.plan_title ?? '',
    // Comma-separated, same as every other money figure in a template — plain String(Number(...))
    // left a real Kenyan-market amount ("KES 2000") reading like a typo for "20.00" or a phone
    // number, rather than the two thousand shillings it actually is.
    price: s.plan_price == null ? '' : Number(s.plan_price).toLocaleString('en-KE'),
    speed: s.rate_down ? `${mbps(s.rate_down)}/${mbps(s.rate_up)} Mbps` : '',
    expires: s.expires_at ? fmtNairobiDate(s.expires_at) : '',
    days_left: days == null ? '' : String(Math.max(0, days)),
    status: s.status ?? '',
    balance: s.credit == null ? '' : Number(s.credit).toLocaleString('en-KE'),
    router: s.router_name ?? '',
    company: org.company ?? '',
    support_phone: org.supportPhone ?? '',
    support_email: org.supportEmail ?? '',
    // KopoKopo is hotspot-only (schema-enforced) — a tenant running it
    // alongside Daraja, or running it alone, must never have its till
    // handed to a PPPoE customer as "the" paybill, so orgVars keeps the two
    // separate and this picks the one this subscriber can actually pay.
    paybill: (s.service === 'hotspot' ? org.paybillHotspot : org.paybillPppoe) ?? '',
    portal: org.portal ?? '',
  };
}

// Hotspot -> Settings -> "Payment method" is the tenant's actual choice of
// which gateway takes hotspot money (see the STK-push route's own comment on
// this same mapping) — the SMS {paybill} token for a hotspot customer must
// name that same gateway's till/shortcode, not just whichever hotspot-enabled
// row happens to be flagged default.
const HOTSPOT_METHOD_PROVIDER = { kopokopo: 'kopokopo', paybill: 'daraja', till: 'manual_till', bankstk: 'bankstk', flutterwave: 'flutterwave', paystack: 'paystack', azampay: 'azampay', yopayments: 'yopayments', chapa: 'chapa', paychangu: 'paychangu', mtnmomo: 'mtnmomo', airtel: 'airtel', mpesatz: 'mpesatz', pesapal: 'pesapal' };

/** The tenant-wide half of the token map. One query, reused for a whole bulk run. */
export async function orgVars(tenantId, routerId = null, connectionType = null) {
  const { rows: [t] } = await pool.query(
    'select name, support_phone, subdomain, platform_collect_enabled from tenants where id=$1', [tenantId]);
  // A router can say where its own customers pay (routers.collection_mode); only matters when one is given.
  const { rows: [rt] } = routerId
    ? await pool.query('select collection_mode from routers where id=$1 and tenant_id=$2', [routerId, tenantId]).catch(() => ({ rows: [] }))
    : { rows: [] };
  const siteMode = rt?.collection_mode ?? 'default';
  const { rows: gws } = await pool.query(
    `select provider, shortcode, enabled_pppoe, enabled_hotspot from tenant_payment_config
      where tenant_id=$1 and shortcode is not null and scope = 'tenant'
      order by is_default desc nulls last`, [tenantId]).catch(() => ({ rows: [] }));
  const { rows: [hs] } = await pool.query(
    'select payment_method from hotspot_settings where tenant_id=$1', [tenantId]).catch(() => ({ rows: [] }));
  const hotspotProvider = HOTSPOT_METHOD_PROVIDER[hs?.payment_method] ?? null;

  // A site payment profile (for this connection type, or for everyone at the site) names its own paybill and account prefix.
  const sp = routerId ? await siteProfileFor(tenantId, routerId, connectionType) : null;
  let paybillPppoe = gws.find((g) => g.enabled_pppoe)?.shortcode ?? '';
  let paybillHotspot = (
    gws.find((g) => g.provider === hotspotProvider)?.shortcode
    ?? gws.find((g) => g.enabled_hotspot)?.shortcode
    ?? ''
  );

  /**
   * A tenant with platform_collect_enabled and no gateway of their own for a
   * service is already actually PAID through the platform owner's own
   * paybill (stkPushForSubscriber / /hotspot/buy's usePlatformCollect,
   * server.js) — the {paybill} token a customer reads in an SMS has to name
   * that same number, or "Pay Paybill  acc 1234", blank, is what actually
   * goes out. Only a fallback for whichever of the two is genuinely missing;
   * a tenant with their own gateway for one service and platform-collect for
   * the other keeps naming its own.
   */
  // 'platform' sites name the platform's paybill even when the tenant has their own; 'own' sites never fall back to it.
  if (siteMode === 'platform' && t?.platform_collect_enabled) { paybillPppoe = ''; paybillHotspot = ''; }
  if ((!paybillPppoe || !paybillHotspot) && t?.platform_collect_enabled && siteMode !== 'own') {
    const { rows: [owner] } = await pool.query(
      'select tenant_id from staff where is_super_admin and tenant_id is not null limit 1');
    if (owner) {
      const { rows: ownerGws } = await pool.query(
        `select provider, shortcode, enabled_pppoe, enabled_hotspot from tenant_payment_config
          where tenant_id=$1 and shortcode is not null
          order by (scope = 'platform') desc, is_default desc nulls last`, [owner.tenant_id]).catch(() => ({ rows: [] }));
      if (!paybillPppoe) paybillPppoe = ownerGws.find((g) => g.enabled_pppoe)?.shortcode ?? '';
      if (!paybillHotspot) {
        paybillHotspot = ownerGws.find((g) => g.provider === hotspotProvider)?.shortcode
          ?? ownerGws.find((g) => g.enabled_hotspot)?.shortcode ?? '';
      }
    }
  }

  // The site profile has the last word on which paybill a customer there is told to pay.
  if (sp?.shortcode) { paybillPppoe = sp.shortcode; paybillHotspot = sp.shortcode; }

  // app_settings is one row per tenant with jsonb blobs, not key/value pairs.
  const { rows: [cfg] } = await pool.query(
    "select prefs->>'supportEmail' as email, smtp->>'from' as smtp_from from app_settings where tenant_id=$1",
    [tenantId]).catch(() => ({ rows: [] }));
  const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();
  return {
    company: t?.name ?? '',
    supportPhone: t?.support_phone ?? '',
    // Falls back to whatever address the mail gateway sends as, which is the
    // address customers would reply to anyway.
    supportEmail: cfg?.email ?? cfg?.smtp_from ?? '',
    paybillPppoe,
    paybillHotspot,
    accountPrefix: sp?.account_prefix ?? '',
    // {portal} in a welcome message or reminder — a link a new customer can
    // tap straight to sign-in, instead of typing the subdomain from memory.
    portal: t?.subdomain ? `https://${t.subdomain}.${root}/customer` : '',
  };
}

/**
 * Send with automatic failover down the tenant's configured SMS gateway
 * list, and — separately, always, in parallel — over WhatsApp if that is
 * configured too. WhatsApp is not one more entry in the failover chain: a
 * customer with both set up gets both messages, every time, rather than
 * WhatsApp only ever firing when the SMS gateway happened to fail. It has
 * its own settings section (Settings -> WhatsApp) for exactly this reason —
 * mixing it into the ordered SMS gateway list would make "which one fired"
 * a priority-number guessing game instead of "always both."
 */
export async function send(tenantId, phone, template, vars = {}) {
  if (!phone) return;
  const { normaliseMsisdn, tenantCountry } = await import('./phone.js');
  const country = await tenantCountry(tenantId);
  // Kenya keeps its long-standing handling; elsewhere the number is read in the tenant's country, and a number that
  // is already international is passed on as digits.
  const to = normaliseMsisdn(phone, country)
    ?? (country === 'KE' ? String(phone).replace(/^\+?(?:254)?0?/, '254') : String(phone).replace(/[^0-9]/g, ''));

  const [smsResult] = await Promise.all([
    sendSms(tenantId, to, template, vars),
    sendWhatsApp(tenantId, to, template, vars),
  ]);
  return smsResult;
}

async function sendSms(tenantId, to, template, vars) {
  const { rows: gateways } = await pool.query(
    "select provider, credentials from tenant_sms_config where tenant_id=$1 and enabled and provider <> 'twilio_whatsapp' order by priority",
    [tenantId]);
  // Wording lives on the tenant itself, not on any one gateway (see /api/sms/templates in server.js) —
  // a tenant with no gateway of their own, sending entirely through the platform's, still has to be able
  // to set and actually get their own wording, not just the built-in default.
  const { rows: [t] } = await pool.query('select sms_templates from tenants where id=$1', [tenantId]).catch(() => ({ rows: [] }));
  const body = withPortalLogin(render(t?.sms_templates?.[template] ?? DEFAULTS[template], vars), vars);

  if (!gateways.length) {
    console.warn('no sms gateway for tenant', tenantId);
    return sendViaPlatform(tenantId, to, body);
  }

  let tried = 0;
  for (const g of gateways) {
    // A half-filled gateway would fail on every message and, being first in
    // priority order, would shadow a working one behind it.
    if (!credentialsComplete(g.provider, g.credentials)) {
      await log(tenantId, g.provider, to, body, 'skipped',
        `missing ${missingCredentials(g.provider, g.credentials).join(', ')}`);
      continue;
    }
    tried++;
    try {
      const res = await PROVIDERS[g.provider](g.credentials, to, body);
      if (!accepted(g.provider, res)) {
        // HTTP was fine but the provider rejected it — keep going down the list.
        await log(tenantId, g.provider, to, body, 'rejected',
          JSON.stringify(res?.data ?? '').slice(0, 300));
        continue;
      }
      await log(tenantId, g.provider, to, body, 'sent',
        `HTTP ${res.status} ${JSON.stringify(res?.data ?? '').slice(0, 200)}`);
      // A credit has just been spent, so the cached balance is now wrong. Dropping
      // it here means the dashboard can poll cheaply and still see the change
      // immediately, without asking the provider every few seconds.
      invalidateBalance(tenantId);
      return { ok: true, provider: g.provider };
    } catch (e) {
      await log(tenantId, g.provider, to, body, 'failed', e.message);
    }
  }
  console.warn(tried ? 'every sms gateway rejected the message' : 'no usable sms gateway for tenant', tenantId);
  return sendViaPlatform(tenantId, to, body);
}

/**
 * Multiple platform-owned gateways can exist now (e.g. two sender IDs under
 * the same provider account), so a specific tenant can be pinned to a
 * specific one — tenants.platform_sms_gateway_id, null meaning "whichever
 * gateway is flagged default". Replaces the old single-row
 * platform_sms_config, which is no longer read anywhere.
 */
async function defaultGateway() {
  const { rows: [g] } = await pool.query(
    'select id, provider, credentials, price_per_credit from platform_sms_gateways where is_default limit 1');
  return g ?? null;
}

async function gatewayForTenant(tenantId) {
  const { rows: [row] } = await pool.query(
    `select g.id, g.provider, g.credentials, g.price_per_credit
       from tenants t left join platform_sms_gateways g on g.id = t.platform_sms_gateway_id
      where t.id = $1`,
    [tenantId]);
  return row?.provider ? row : defaultGateway();
}

/**
 * Same idea as gatewayForTenant, but for a sibling deployment relaying
 * through this platform (vibelink-co-ke today) rather than one of our own
 * tenants — those have no row in `tenants` to hang an assignment off, so
 * platform_sms_relay_sources keys it by the fixed `source` string each
 * sibling's relay call already identifies itself with instead.
 */
async function gatewayForSource(source) {
  const { rows: [row] } = await pool.query(
    `select g.id, g.provider, g.credentials, g.price_per_credit
       from platform_sms_relay_sources r join platform_sms_gateways g on g.id = r.gateway_id
      where r.source = $1`,
    [source]);
  return row?.provider ? row : defaultGateway();
}

/**
 * The platform owner's own gateway, spent from a balance only they can top
 * up (Tenants -> a tenant's own "SMS balance") — for a tenant with nothing
 * of their own configured, or whose own gateway just failed, rather than
 * that tenant's customers simply never getting a text. Never pooled: a
 * tenant with 0 credits here gets nothing from this path, regardless of
 * what any other tenant has been given.
 */
async function sendViaPlatform(tenantId, to, body) {
  const { rows: [t] } = await pool.query(
    'select platform_sms_balance from tenants where id=$1', [tenantId]);
  if (!t || t.platform_sms_balance <= 0) return { ok: false };

  const cfg = await gatewayForTenant(tenantId);
  if (!cfg?.provider || !credentialsComplete(cfg.provider, cfg.credentials)) {
    console.warn('platform sms gateway not configured');
    return { ok: false };
  }

  try {
    const res = await PROVIDERS[cfg.provider](cfg.credentials, to, body);
    if (!accepted(cfg.provider, res)) {
      await log(tenantId, `platform:${cfg.provider}`, to, body, 'rejected', JSON.stringify(res?.data ?? '').slice(0, 300));
      return { ok: false };
    }
    // Decremented only once, tied to the send actually succeeding — a
    // tenant is never charged a credit for a message that never went out.
    await pool.query(
      'update tenants set platform_sms_balance = greatest(platform_sms_balance - 1, 0) where id=$1', [tenantId]);
    cache.delete('__platform__');
    await log(tenantId, `platform:${cfg.provider}`, to, body, 'sent',
      `HTTP ${res.status} ${JSON.stringify(res?.data ?? '').slice(0, 200)} (platform gateway)`);
    return { ok: true, provider: `platform:${cfg.provider}` };
  } catch (e) {
    await log(tenantId, `platform:${cfg.provider}`, to, body, 'failed', e.message);
    return { ok: false };
  }
}

/**
 * The bare platform-gateway send, with no tenant or balance involved — the
 * dispatch half of sendViaPlatform above, pulled out so /api/platform-sms/relay
 * (server.js) can reuse it for a sibling deployment's tenants too.
 *
 * vibelink-co-ke tenants buy SMS credit through their own local Daraja app
 * (their own money, their own STK push, their own platform_sms_balance
 * column) but the message itself now sends through this platform's own
 * gateway account — one shared bill instead of every deployment needing its
 * own gateway configured. Balance-checking and decrementing stay entirely on
 * the caller's side; this function only ever dispatches. Which gateway that
 * is comes from gatewayForSource(source) — a specific sibling deployment can
 * be pinned to a specific sender the same way a tenant can, via
 * platform_sms_relay_sources (Tenants -> SMS gateways -> "External
 * deployments" in the UI).
 */
export async function sendViaPlatformGateway(to, body, source = 'local') {
  const cfg = await gatewayForSource(source);
  if (!cfg?.provider || !credentialsComplete(cfg.provider, cfg.credentials)) {
    console.warn('platform sms gateway not configured — relay request from', source, 'dropped');
    return { ok: false, error: 'platform gateway not configured' };
  }
  try {
    const res = await PROVIDERS[cfg.provider](cfg.credentials, to, body);
    if (!accepted(cfg.provider, res)) {
      console.warn('platform sms gateway rejected relay send from', source, JSON.stringify(res?.data ?? '').slice(0, 200));
      return { ok: false, error: 'gateway rejected the message' };
    }
    console.log('platform sms relay sent for', source, '→', to);
    return { ok: true, provider: `platform:${cfg.provider}` };
  } catch (e) {
    console.error('platform sms relay failed for', source, '—', e.message);
    return { ok: false, error: e.message };
  }
}

/**
 * WhatsApp: the ISP's own number on Meta's Cloud API when connected (whatsapp.js), otherwise Twilio's
 * (provider='twilio_whatsapp'), read directly rather than through the failover list above.
 */
async function sendWhatsApp(tenantId, to, template, vars) {
  try {
    const { rows: [t] } = await pool.query('select sms_templates from tenants where id=$1', [tenantId]);
    const text = withPortalLogin(render(t?.sms_templates?.[template] ?? DEFAULTS[template], vars), vars);
    if (await (await import('./whatsapp.js')).sendNotice(tenantId, to, text)) return;
  } catch (e) { console.error('whatsapp cloud:', e.message); }
  const { rows: [g] } = await pool.query(
    "select credentials from tenant_sms_config where tenant_id=$1 and provider='twilio_whatsapp' and enabled",
    [tenantId]);
  if (!g || !credentialsComplete('twilio_whatsapp', g.credentials)) return;

  // Same wording as the SMS side of the same send() call (tenants.sms_templates) — a tenant editing
  // Settings → Templates expects it to change both, not just whichever one happens to go out on SMS.
  const { rows: [t] } = await pool.query('select sms_templates from tenants where id=$1', [tenantId]).catch(() => ({ rows: [] }));
  const body = withPortalLogin(render(t?.sms_templates?.[template] ?? DEFAULTS[template], vars), vars);
  try {
    const res = await PROVIDERS.twilio_whatsapp(g.credentials, to, body);
    if (!accepted('twilio_whatsapp', res)) {
      await log(tenantId, 'twilio_whatsapp', to, body, 'rejected', JSON.stringify(res?.data ?? '').slice(0, 300));
      return;
    }
    await log(tenantId, 'twilio_whatsapp', to, body, 'sent',
      `HTTP ${res.status} ${JSON.stringify(res?.data ?? '').slice(0, 200)}`);
  } catch (e) {
    await log(tenantId, 'twilio_whatsapp', to, body, 'failed', e.message);
  }
}

async function log(tenantId, provider, to, body, status, detail) {
  await pool.query(
    'insert into sms_log (tenant_id, provider, phone, body, status, detail) values ($1,$2,$3,$4,$5,$6)',
    [tenantId, provider, to, body, status, String(detail)]
  ).catch(() => {});
}


/**
 * Live credit balance per provider. Returns null when credentials are missing so the
 * dashboard can show 0 / "not connected" rather than a stale cached figure.
 */
const BALANCE = {
  hostpinnacle: async (c) => {
    const { data } = await axios.get('https://smsportal.hostpinnacle.co.ke/SMSApi/account/readstatus', {
      params: { userid: c.userid, password: c.password, output: 'json' },
      headers: { apikey: c.api_key }
    });
    return Number(data?.response?.account?.smsBalance ?? data?.smsBalance ?? 0);
  },

  africastalking: async (c) => {
    const { data } = await axios.get('https://api.africastalking.com/version1/user', {
      params: { username: c.username },
      headers: { apiKey: c.api_key, Accept: 'application/json' }
    });
    // "KES 1234.5000" -> credits are the shilling balance for AT
    const raw = String(data?.UserData?.balance ?? '0').replace(/[^0-9.]/g, '');
    return Math.floor(Number(raw));
  },

  textsms: async (c) => {
    const { data } = await axios.post('https://sms.textsms.co.ke/api/services/getbalance/', {
      apikey: c.api_key, partnerID: c.partner_id
    });
    return Number(data?.credit ?? data?.balance ?? 0);
  },

  ujumbe: async (c) => {
    const { data } = await axios.get('https://ujumbesms.co.ke/api/balance', {
      headers: { 'X-Authorization': c.api_key, email: c.email }
    });
    return Number(data?.balance ?? 0);
  },

  mobitech: async (c) => {
    const { data } = await axios.get('https://api.mobitechtechnologies.com/sms/getbalance', {
      headers: { h_api_key: c.api_key }
    });
    return Number(data?.balance ?? 0);
  },

  twilio: async (c) => {
    const { data } = await axios.get(
      `https://api.twilio.com/2010-04-01/Accounts/${c.account_sid}/Balance.json`,
      { auth: { username: c.account_sid, password: c.auth_token } });
    return Math.floor(Number(data?.balance ?? 0));
  },

  // Same account, same balance — WhatsApp and SMS both spend from one
  // Twilio account, there's nothing separate to read here.
  twilio_whatsapp: async (c) => {
    const { data } = await axios.get(
      `https://api.twilio.com/2010-04-01/Accounts/${c.account_sid}/Balance.json`,
      { auth: { username: c.account_sid, password: c.auth_token } });
    return Math.floor(Number(data?.balance ?? 0));
  },

  custom: async (c) => {
    if (!c.balance_url) return null;
    const { data } = await axios.get(c.balance_url, { headers: c.headers ?? {} });
    return Number(data?.balance ?? 0);
  }
};

/**
 * What each gateway needs, and how to label it in the UI.
 *
 * Single source of truth: `credentialsComplete()` derives from this and the
 * Settings screen renders from it, so the form and the validation cannot drift.
 * Every field the PROVIDERS function above actually reads must appear here —
 * a missing entry means a half-configured gateway passes as complete, gets tried
 * first, and silently shadows a working one.
 */
export const PROVIDER_FIELDS = {
  hostpinnacle: [
    { key: 'userid', label: 'Username', required: true },
    { key: 'password', label: 'Password', required: true, secret: true },
    { key: 'sender_id', label: 'Sender ID', required: true },
    { key: 'api_key', label: 'API key', required: true, secret: true },
  ],
  africastalking: [
    { key: 'username', label: 'Username', required: true },
    { key: 'api_key', label: 'API key', required: true, secret: true },
    { key: 'sender_id', label: 'Sender ID', required: true },
  ],
  textsms: [
    { key: 'api_key', label: 'API key', required: true, secret: true },
    { key: 'partner_id', label: 'Partner ID', required: true },
    { key: 'sender_id', label: 'Sender ID / shortcode', required: true },
  ],
  ujumbe: [
    { key: 'api_key', label: 'API key', required: true, secret: true },
    { key: 'email', label: 'Account email', required: true },
    { key: 'sender_id', label: 'Sender ID', required: true },
  ],
  mobitech: [
    { key: 'api_key', label: 'API key', required: true, secret: true },
    { key: 'sender_id', label: 'Sender name', required: true },
  ],
  twilio: [
    { key: 'account_sid', label: 'Account SID', required: true },
    { key: 'auth_token', label: 'Auth token', required: true, secret: true },
    { key: 'from', label: 'From number', required: true },
  ],
  twilio_whatsapp: [
    { key: 'account_sid', label: 'Account SID', required: true },
    { key: 'auth_token', label: 'Auth token', required: true, secret: true },
    { key: 'from', label: 'WhatsApp number (e.g. +14155238886 — no "whatsapp:" prefix)', required: true },
  ],
  custom: [
    { key: 'url', label: 'Send URL', required: true },
    { key: 'body_template', label: 'Body template', required: false },
    { key: 'balance_url', label: 'Balance URL', required: false },
  ],
};

/** True only when the tenant has a provider selected AND its required fields filled. */
export function credentialsComplete(provider, c = {}) {
  const fields = PROVIDER_FIELDS[provider];
  if (!fields) return false;
  return fields
    .filter((f) => f.required)
    .every((f) => String(c[f.key] ?? '').trim().length > 0);
}

/** Which required fields are still blank — drives the "missing X, Y" message. */
export function missingCredentials(provider, c = {}) {
  const fields = PROVIDER_FIELDS[provider] ?? [];
  return fields
    .filter((f) => f.required && !String(c[f.key] ?? '').trim())
    .map((f) => f.label);
}

/**
 * Balance for the tenant's primary gateway.
 * { configured:false, credits:0 } when nothing usable is set — the dashboard shows 0.
 * Cached for 5 minutes so a dashboard refresh does not hammer the provider.
 */
const cache = new Map();

/** Drop the cached balance so the next read goes to the provider. */
export const invalidateBalance = (tenantId) => cache.delete(tenantId);

export async function smsBalance(tenantId, { force = false } = {}) {
  const hit = cache.get(tenantId);
  if (!force && hit && Date.now() - hit.at < 5 * 60_000) return hit.value;

  const { rows: [g] } = await pool.query(
    // WhatsApp (twilio_whatsapp) is not an SMS gateway: it has no SMS balance, and picking it here
    // made the top-bar chip read 0 while the platform's fallback balance was covering every send.
    `select provider, credentials from tenant_sms_config
      where tenant_id=$1 and enabled and provider <> 'twilio_whatsapp' order by priority limit 1`,
    [tenantId]);

  let value;
  if (!g || !credentialsComplete(g.provider, g.credentials)) {
    value = { configured: false, provider: g?.provider ?? null, credits: 0, checkedAt: new Date().toISOString() };
  } else {
    try {
      const credits = await BALANCE[g.provider](g.credentials);
      value = { configured: true, provider: g.provider, credits: credits ?? 0, checkedAt: new Date().toISOString() };
    } catch (e) {
      // Never fabricate a number: report the failure and let the UI show 0.
      value = { configured: true, provider: g.provider, credits: 0, error: e.message, checkedAt: new Date().toISOString() };
    }
  }

  cache.set(tenantId, { at: Date.now(), value });
  return value;
}

/**
 * The real balance on the platform owner's own gateway account — separate
 * from any tenant's platform_sms_balance, which is only ever how many
 * messages that tenant is allowed to spend from it. This is "how much is
 * actually left on the account before every tenant's fallback stops
 * working," which is what the platform owner actually needs to watch.
 */
export async function platformSmsBalance({ force = false, gatewayId = null } = {}) {
  const key = gatewayId ? `__platform__${gatewayId}` : '__platform__';
  const hit = cache.get(key);
  if (!force && hit && Date.now() - hit.at < 5 * 60_000) return hit.value;

  const cfg = gatewayId
    ? (await pool.query('select provider, credentials from platform_sms_gateways where id=$1', [gatewayId])).rows[0]
    : await defaultGateway();

  let value;
  if (!cfg?.provider || !credentialsComplete(cfg.provider, cfg.credentials)) {
    value = { configured: false, provider: cfg?.provider ?? null, credits: 0, checkedAt: new Date().toISOString() };
  } else {
    try {
      const credits = await BALANCE[cfg.provider](cfg.credentials);
      value = { configured: true, provider: cfg.provider, credits: credits ?? 0, checkedAt: new Date().toISOString() };
    } catch (e) {
      value = { configured: true, provider: cfg.provider, credits: 0, error: e.message, checkedAt: new Date().toISOString() };
    }
  }

  cache.set(key, { at: Date.now(), value });
  return value;
}

// twilio_whatsapp excluded: it has its own settings section and its own
// always-parallel send path (sendWhatsApp), not a slot in the ordered SMS
// failover list this drives the dropdown for.
export const providerNames = Object.keys(PROVIDERS).filter((p) => p !== 'twilio_whatsapp');
