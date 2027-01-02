/**
 * The support assistant in the live chat.
 *
 * A guest who has paid and not got their code, or has a code and cannot connect, is the most common reason for a chat to open. This answers
 * that from what the system already knows, while nobody has taken the chat: the visitor pastes the M-Pesa message (or just its code), the
 * payment is looked up, and they are told their code, or what is wrong. It is rules, not a language model: it can only say what the database
 * says, it cannot promise anything, and it costs nothing per message.
 *
 * Rules it keeps:
 *   - A code is shown in the chat only to someone who gave the M-Pesa code of that payment (the same proof /hotspot/voucher-by-mpesa takes).
 *     Someone who gave only a phone number gets the code by SMS to the number that paid, never on screen: anyone can type any number.
 *   - When a pasted message names an amount, it has to match the payment's, so a guessed code is not enough.
 *   - It stops the moment a person accepts the chat, and hands over (alerting sales, like an unanswered chat) when asked to, when it cannot
 *     find a payment twice, when a payment is not linked to anything, or when it is going round in circles.
 *   - Off unless the tenant switches it on.
 */
import { pool } from './db.js';
import { fmtNairobi } from './nairobi-time.js';
import { portalStart, portalConverse, PORTAL_MENU } from './portal-assistant.js';

export async function botEnabled(tenantId) {
  const { rows: [t] } = await pool.query('select chat_bot_enabled from tenants where id=$1', [tenantId]).catch(() => ({ rows: [] }));
  return !!t?.chat_bot_enabled;
}

export async function setBotEnabled(tenantId, on) {
  await pool.query('update tenants set chat_bot_enabled=$2 where id=$1', [tenantId, !!on]);
  return { enabled: !!on };
}

/**
 * What a pasted M-Pesa confirmation carries: its transaction code (ten letters and digits, with both), the first amount in it (the payment
 * itself; the balance and the charge come after), and a phone number if there is one. Several codes are returned when the visitor pasted
 * more than one message or the text has other ten-character words in it; each is tried.
 */
export function readMpesa(text) {
  const up = String(text ?? '').toUpperCase();
  const codes = [];
  for (const m of up.matchAll(/\b[A-Z0-9]{10}\b/g)) {
    if (/[A-Z]/.test(m[0]) && /[0-9]/.test(m[0]) && !codes.includes(m[0])) codes.push(m[0]);
  }
  const amt = /(?:KSH|KES)\.?\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/.exec(up);
  const amount = amt ? Number(amt[1].replace(/,/g, '')) : null;
  const compact = up.replace(/[\s-]/g, '');
  const ph = /(?:\+?254|0)[17][0-9]{8}/.exec(compact);
  return { codes, amount: Number.isFinite(amount) ? amount : null, phone: ph ? ph[0] : null };
}

const last9 = (p) => String(p ?? '').replace(/[^0-9]/g, '').slice(-9);
const masked = (p) => { const d = last9(p); return d.length === 9 ? `0${d.slice(0, 2)}***${d.slice(-3)}` : 'your phone'; };
const money = (n) => `KES ${Number(n).toLocaleString('en-KE', { maximumFractionDigits: 2 })}`;
const when = (d) => fmtNairobi(d, { dateStyle: 'medium', timeStyle: 'short' });
const chatPhone = (chat) => (last9(chat.visitor_ref).length === 9 ? chat.visitor_ref : null);
const isGone = (status, expires) => status === 'expired' || (expires && new Date(expires).getTime() < Date.now());

export async function say(chat, ...lines) {
  for (const body of lines.filter(Boolean)) {
    await pool.query("insert into chat_messages (tenant_id, chat_id, sender, body) values ($1,$2,'bot',$3)", [chat.tenant_id, chat.id, body]);
    // A WhatsApp conversation gets the answer on WhatsApp too.
    await (await import('./whatsapp.js')).relayChatMessage(chat.id, body).catch((e) => console.error('whatsapp relay:', e.message));
  }
}

/** Stop answering and get a person: the visitor is told, and sales is alerted the way it is for a chat nobody is online for. */
export async function handOff(chat, state, why) {
  state.handed = true;
  const sms = await import('./sms.js');
  const org = await sms.orgVars(chat.tenant_id).catch(() => ({}));
  await say(chat,
    "I'm passing this to our team. They will reply here as soon as someone is free."
      + (org?.supportPhone ? ` You can also call ${org.supportPhone}.` : ''));
  const { notifySales } = await import('./jobs.js');
  await notifySales(chat.tenant_id, `${chat.display_name || 'A visitor'} needs a person on live chat: ${why}`,
    { url: `/live-support?chat=${chat.id}`, title: 'Chat needs a person' }).catch(() => {});
}

/** Said when a chat opens. */
export async function botStart(chat, { force = false } = {}) {
  // force: nobody on the team is online, so the assistant answers even where it is switched off.
  const on = await botEnabled(chat.tenant_id);
  if (!on && !force) return;
  if (!on) await say(chat, "Our team isn't online right now. I'll try to help, and they will reply here when they're back.");
  // A known problem at this guest's site is the first thing to say: it is very likely why they are here.
  const known = await siteProblem(chat.tenant_id, await chatRouterId(chat)).catch(() => null);
  if (known) await say(chat, outageLine(known));
  // A signed-in customer gets their own assistant: their account, tickets, package, Wi-Fi and password (portal-assistant.js).
  if (chat.subscriber_id && await portalStart(chat).catch((e) => { console.error('portal assistant:', e.message); return false; })) return;
  const first = String(chat.display_name ?? '').trim().split(/\s+/)[0];
  await say(chat,
    `Hi${first && !/^guest$/i.test(first) ? ` ${first}` : ''}, I'm the automated assistant.`,
    ...MENU,
    "Type 'person' at any time to talk to our team.");
}

/** A visitor message arrived. Does nothing once a person has the chat, or when the assistant is off. */
export async function botReply(chatId, text, { force = false } = {}) {
  const { rows: [chat] } = await pool.query(
    'select * from live_chats where id=$1', [chatId]);
  if (!chat || chat.status !== 'waiting') return;
  if (!force && !(await botEnabled(chat.tenant_id))) return;
  const state = { lookups: 0, notFound: 0, unclear: 0, stuck: 0, resentAt: null, voucher: null, handed: false, ...(chat.bot_state ?? {}) };
  if (state.handed) return;
  try {
    await converse(chat, state, String(text ?? ''));
  } finally {
    await pool.query('update live_chats set bot_state=$2 where id=$1', [chat.id, JSON.stringify(state)]);
  }
}

const WANTS_PERSON = /\b(person|human|agent|operator|staff|representative|customer care|call me|talk to (someone|somebody)|(kuongea|ongea) na mtu)\b/i;
const ABOUT_PAYING = /\b(paid|pay|payment|mpesa|m-pesa|code|voucher|nimelipa|nimelipia|nimetuma|sent)\b/i;
const ABOUT_CONNECTING = /\b(connect|connected|internet|wifi|wi-fi|login|log in|working|cant|can't|cannot|not|still|slow|offline)\b/i;

// Every way back online for someone who has already paid, as the login page offers them. The visitor replies with a number (see reconnectOption).
const MENU = [
  "If you've already paid, here are the ways to get back online. Reply with a number:\n"
    + '1. Connect me automatically (this phone is recognised)\n'
    + '2. Use my voucher code\n'
    + '3. Find my code from my M-Pesa message\n'
    + '4. Sign in with the phone number I paid with\n'
    + '5. Use a username and password\n'
    + '6. Connect a TV or console\n'
    + '7. I have home internet, not the hotspot\n'
    + '\nOther help:\n'
    + '8. Packages and prices\n'
    + '9. How to pay\n'
    + '10. Internet is slow or keeps dropping\n'
    + '11. Check my account (home internet)\n'
    + '12. Contact details\n'
    + '13. Talk to a person\n'
    + '\nHome internet:\n'
    + '14. Get home internet installed\n'
    + '15. Report a fault\n'
    + '16. Change or upgrade my package\n'
    + '17. I am moving house\n'
    + '18. I paid the wrong account / refund\n'
    + '19. Change my Wi-Fi name or password\n'
    + '20. Pause or cancel my service\n'
    + '\nStep by step:\n'
    + '21. I have paid: what happens next?\n'
    + '22. How to connect to the Wi-Fi\n'
    + '23. I paid for a TV and can\'t find it\n'
    + '24. My code is not working\n'
    + '25. My house needs another router\n'
    + '26. Buy for someone else, or I changed my phone\n'
    + '27. How much time or data is left on my bundle\n'
    + '28. My bundle ended too early',
  "Or paste your M-Pesa message here and I'll look up your payment.",
];

const OPTIONS = {
  1: ['On the login page, tap "I already have an active bundle: connect me". It recognises this phone.',
    'If it says no bundle was found: forget this Wi-Fi network, turn off "Private Wi-Fi address" (or "Random MAC") for it, reconnect and try again. A phone is recognised by its Wi-Fi address, so a changed address looks like a new phone.'],
  2: ['Type the code from your SMS or voucher into the "Voucher code" box on the login page and tap Connect.'],
  3: ['Under the login form tap "Paid but got no SMS? Use your M-Pesa code" and type the 10-character code from your M-Pesa message (it looks like SGH7K2L9QX).',
    "Or paste your M-Pesa message here and I'll find your code."],
  4: ['Tap "Paid with M-Pesa? Sign in with your phone number" on the login page, type the number you paid with, then the 6-digit code we text you.',
    'It signs you in on the bundle you paid for, as long as that bundle is still running.'],
  5: ['If you were given a username and password instead of a code, tap "Have a username and password instead?" under the voucher box and enter them.'],
  6: ['For a TV or console, tap "Add TV / console" on the login page. You can pay for a TV package there, or activate a TV voucher.',
    'A TV or console can also share a bundle you have already paid for: once your phone is online, add it from "Add TV / console".',
    "Paid for a TV and can't find it? Reply 23."],
  7: ['Home internet: switch your router off for 30 seconds, then on, and wait about five minutes for it to connect.',
    "If it still has no internet, paste your M-Pesa message and I'll check your payment, or type 'person'."],
};

const WANTS_MENU = /\b(options?|menu|reconnect|reconnecting|chaguo)\b/i;

/*
 * Swahili. A customer who writes in Swahili (or Sheng) gets the step-by-step answers in Swahili too. Decided on each message that has words in
 * it, so a reply of just a number keeps the language they were using.
 */
const SWAHILI = /\b(nime\w+|nili\w+|sijui|siwezi|sina|sioni|haifanyi|haiwork\w*|haina|imeenda|imekataa|imeisha|wapi|gani|nisaidie|nisaidieni|saidia|tafadhali|naomba|lipia|kulipa|nalipa\w*|pesa|kwa nini|bado|ngapi|nyumba|nyumbani|kuunganisha|kuconnect|haionekani|ya tv|habari|asante|msaada|sielewi|nifanye|aje|vipi|nataka|ingine|nyingine)\b/i;
const L = (state, en, sw) => (state.sw ? sw : en);

/**
 * Sign this guest's phone in on the router it is on, the way the login page's "connect me" does: the router is asked to log the device in with the
 * voucher. Only called once a payment is proved (the M-Pesa code) or for a bundle already tied to this phone. Returns 'connected', 'already' (online
 * already), 'unknown' (the page did not say which device this is), 'not-found' (that device is not waiting on any router's login page) or 'failed'.
 */
async function signIn(chat, code) {
  const mac = String(chat.device_mac ?? '').toUpperCase();
  if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac)) return 'unknown';
  const { rows: routers } = await pool.query(
    `select id, host, api_port, service_user, service_password_enc from routers
      where tenant_id=$1 and role in ('hotspot','both') and service_user is not null and service_password_enc is not null
      order by (id::text = $2) desc, name limit 8`, [chat.tenant_id, String(chat.device_router ?? '')]);
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  let failed = false;
  for (const r of routers) {
    let conn;
    try {
      conn = await ros.connect({ host: String(r.host).split('/')[0], port: r.api_port ?? 8728, user: r.service_user, password: secrets.decrypt(r.service_password_enc), timeoutSec: 4 });
      const hosts = await conn.write('/ip/hotspot/host/print', [`?mac-address=${mac}`]).catch(() => []);
      if (!hosts.length) continue;
      if (hosts.some((h) => String(h.authorized) === 'true')) return 'already';
      const host = hosts.find((h) => h.address);
      if (!host) continue;
      // A voucher's password is its code (see issueVoucherAccess).
      await conn.write('/ip/hotspot/active/login', [`=user=${code}`, `=password=${code}`, `=ip=${host.address}`, `=mac-address=${mac}`]);
      return 'connected';
    } catch (e) {
      failed = true;
      console.warn('chat bot: router login failed:', e.message);
    } finally {
      if (conn) { try { ros.close(conn); } catch { /* already gone */ } }
    }
  }
  return failed ? 'failed' : 'not-found';
}

const connectedLine = "I've connected this phone for you. If the page doesn't open by itself, open any website.";

/** Option 1: a bundle already running for this phone's own Wi-Fi address, signed in without typing anything. Returns what happened. */
async function reconnectThisPhone(chat) {
  const mac = String(chat.device_mac ?? '').toUpperCase();
  if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac)) return 'unknown';
  const { rows: [v] } = await pool.query(
    `select v.code from vouchers v
      where v.tenant_id=$1 and upper(v.mac::text)=$2 and v.status='in_use' and (v.expires_at is null or v.expires_at > now())
     union all
     select v.code from voucher_devices d join vouchers v on v.id = d.voucher_id
      where v.tenant_id=$1 and upper(d.mac::text)=$2 and v.status='in_use' and (v.expires_at is null or v.expires_at > now())
     limit 1`, [chat.tenant_id, mac]);
  if (!v) return 'no-bundle';
  return signIn(chat, v.code);
}

export async function reconnectOption(chat, state, n) {
  if (n === 13 || n === 0) return handOff(chat, state, 'asked for a person');
  if (n === 27 || n === 28) return bundleHelp(chat, state, n === 28 ? 'early' : 'left');
  if (n >= 21) return guideOption(chat, state, n);
  if (n >= 14) return homeOption(chat, state, n);
  if (n >= 8) {
    if (n === 8) await packagesHelp(chat);
    else if (n === 9) await payHelp(chat, state);
    else if (n === 10) await slowHelp(chat, state);
    else if (n === 11) { if (!(await accountOption(chat, state))) return; }
    else await contactHelp(chat);
    return say(chat, L(state, "Reply with another number, 'options' for the list, or 'person' for our team.",
      "Jibu kwa nambari nyingine, 'options' kuona orodha, au 'person' kuongea na timu yetu."));
  }
  if (n === 1) {
    const how = await reconnectThisPhone(chat);
    if (how === 'connected') return say(chat, connectedLine);
    if (how === 'already') return say(chat, 'This phone is already online on your bundle.');
    if (how === 'no-bundle') await say(chat, "I couldn't find a running bundle for this phone. If you paid from another phone, paste your M-Pesa message and I'll connect this one.");
    else if (how === 'not-found' || how === 'failed') await say(chat, "I couldn't sign this phone in from here. Here is what to try:");
  }
  await say(chat, ...OPTIONS[n]);
  return say(chat, "Reply with another number, paste your M-Pesa message, or type 'person' for our team.");
}

/** What is wrong at the router a chat is on, if we know of anything: an outage recorded for it, or a router that is not answering. */
async function siteProblem(tenantId, routerId) {
  if (!routerId) return null;
  const { rows: [o] } = await pool.query(
    "select site, cause, eta from outages where tenant_id=$1 and router_id=$2 and status='active' order by started_at desc limit 1", [tenantId, routerId]);
  if (o) return o;
  const { rows: [r] } = await pool.query("select name from routers where id=$1 and tenant_id=$2 and status='down'", [routerId, tenantId]);
  return r ? { site: r.name, cause: null, eta: null } : null;
}

const outageLine = (o) => `There is a known problem at ${o.site}${o.cause ? ` (${o.cause})` : ''}. Our engineers are working on it${o.eta ? `, expected back ${o.eta}` : ''}. You don't need to restart anything.`;

/** The router a chat is on: the one the login page named, or the signed-in customer's own. */
async function chatRouterId(chat) {
  if (chat.device_router) return chat.device_router;
  if (!chat.subscriber_id) return null;
  const { rows: [s] } = await pool.query('select router_id from subscribers where id=$1 and tenant_id=$2', [chat.subscriber_id, chat.tenant_id]);
  return s?.router_id ?? null;
}

const ABOUT_ACCOUNT = /\b(expire|expires|expiry|expiring|balance|status|account|due|owe|active|valid|until|renew)\b/i;

/** Everything the system knows about a customer's line, in one place (used by the assistant and by ticket triage). */
async function accountSnapshot(tenantId, subscriberId) {
  const { rows: [s] } = await pool.query(
    `select s.account_code, s.status, s.expires_at, s.router_id, s.pppoe_user, p.title as plan_title
       from subscribers s left join plans p on p.id = s.plan_id where s.id=$1 and s.tenant_id=$2`, [subscriberId, tenantId]);
  if (!s) return null;
  const { rows: [pay] } = await pool.query(
    'select amount, status, received_at from payments where tenant_id=$1 and subscriber_id=$2 order by received_at desc limit 1', [tenantId, subscriberId]);
  let online = false;
  if (s.pppoe_user) {
    const { rows: [o] } = await pool.query(
      "select 1 from radacct where username=$1 and acctstoptime is null and coalesce(acctupdatetime, acctstarttime) > now() - interval '10 minutes' limit 1", [s.pppoe_user]);
    online = !!o;
  }
  return { ...s, pay: pay ?? null, online, problem: await siteProblem(tenantId, s.router_id) };
}

/** A signed-in home-internet customer asking about their account or why they are offline. Returns true when it answered. */
async function accountHelp(chat, state) {
  const a = await accountSnapshot(chat.tenant_id, chat.subscriber_id);
  if (!a) return false;
  const lines = [`Account ${a.account_code}${a.plan_title ? `, ${a.plan_title}` : ''}: ${a.status}${a.expires_at ? `, until ${when(a.expires_at)}` : ''}.`];
  if (a.pay) lines.push(`Your last payment was ${money(a.pay.amount)} on ${when(a.pay.received_at)} (${a.pay.status}).`);
  if (['expired', 'suspended', 'paused'].includes(a.status)) {
    lines.push(`Your service is ${a.status}. Pay from your portal or the paybill on your invoice and it reconnects within a minute or two.`);
  } else if (a.problem) {
    lines.push(outageLine(a.problem));
  } else if (a.online) {
    lines.push('Our system shows your line is connected. If your devices have no internet, restart your Wi-Fi router and check its cable.');
  } else {
    lines.push('Your line is not connected on our side. Switch your router off for 30 seconds and back on, then wait about five minutes for it to connect.');
    state.offline = (state.offline ?? 0) + 1;
    if (state.offline >= 2) {
      await say(chat, ...lines);
      await handOff(chat, state, `account ${a.account_code} (${a.status}) is still offline after a restart`);
      return true;
    }
  }
  lines.push("Reply 'person' to talk to our team.");
  await say(chat, ...lines);
  return true;
}

/** Option 8: the packages on sale (only the ones shown to customers), the hotspot's first for a guest on the hotspot. */
async function packagesHelp(chat) {
  const { rows } = await pool.query(
    `select service, title, price, duration_min, rate_down from plans
      where tenant_id=$1 and active and coalesce(visible, true) order by service, price limit 40`, [chat.tenant_id]).catch(() => ({ rows: [] }));
  const hs = rows.filter((p) => p.service === 'hotspot').slice(0, 10);
  const home = rows.filter((p) => p.service === 'pppoe').slice(0, 8);
  if (!hs.length && !home.length) return say(chat, "I don't have a price list to show. Type 'person' and our team will help.");
  const hsText = hs.length ? `Wi-Fi hotspot packages (buy them on the login page):\n${hs.map((p) => `• ${p.title}: ${money(p.price)} for ${duration(p.duration_min)}`).join('\n')}` : null;
  const homeText = home.length ? `Home internet packages:\n${home.map((p) => `• ${p.title}: ${money(p.price)}${p.rate_down ? `, up to ${Math.round(p.rate_down / 100) / 10} Mbps` : ''} for ${duration(p.duration_min)}`).join('\n')}` : null;
  return chat.subscriber_id ? say(chat, homeText, hsText) : say(chat, hsText, homeText);
}

const duration = (min) => {
  const m = Number(min) || 0;
  if (m >= 1440 && m % 1440 === 0) return m === 1440 ? '1 day' : m === 43200 ? '30 days' : `${m / 1440} days`;
  if (m >= 60 && m % 60 === 0) return m === 60 ? '1 hour' : `${m / 60} hours`;
  return `${m} minutes`;
};

/** The account number a customer types at the paybill: the platform's paybill wants the business's short name in front. */
export async function payAccount(tenantId, paybill, account) {
  try {
    const { rows: own } = await pool.query("select shortcode from tenant_payment_config where tenant_id=$1 and scope='tenant' and shortcode is not null", [tenantId]);
    if (!paybill || own.some((g) => String(g.shortcode).trim() === String(paybill).trim())) return account;
    const { rows: [t] } = await pool.query('select subdomain from tenants where id=$1', [tenantId]);
    return t?.subdomain ? `${t.subdomain}-${account}` : account;
  } catch { return account; }
}

/** Option 9: how to pay, step by step, with this customer's own account number and price when they are signed in. */
async function payHelp(chat, state = {}) {
  const sms = await import('./sms.js');
  const org = await sms.orgVars(chat.tenant_id, await chatRouterId(chat).catch(() => null)).catch(() => ({}));
  const hotspot = L(state,
    'Wi-Fi hotspot, step by step:\n'
      + '1. Connect your phone to our Wi-Fi. The login page opens by itself (if it does not, open any website).\n'
      + '2. Pick a package and tap Buy.\n'
      + '3. Type the M-Pesa number you will pay with and tap Pay.\n'
      + '4. An M-Pesa prompt pops up on that phone: enter your M-Pesa PIN.\n'
      + '5. Wait a few seconds on the page. You are connected automatically, and your code comes by SMS. Keep that SMS.\n'
      + 'No prompt came? Check the number, make sure the phone is on and unlocked, and try again.',
    'Wi-Fi hotspot, hatua kwa hatua:\n'
      + '1. Unganisha simu yako na Wi-Fi yetu. Ukurasa wa kuingia unafunguka wenyewe (usipofunguka, fungua tovuti yoyote).\n'
      + '2. Chagua kifurushi na ubonyeze Buy.\n'
      + '3. Andika nambari ya M-Pesa utakayolipa nayo na ubonyeze Pay.\n'
      + '4. Ombi la M-Pesa litatokea kwenye simu hiyo: weka PIN yako ya M-Pesa.\n'
      + '5. Subiri sekunde chache kwenye ukurasa. Utaunganishwa moja kwa moja, na code yako itakuja kwa SMS. Hifadhi SMS hiyo.\n'
      + 'Ombi halikuja? Hakikisha nambari ni sahihi, simu iko wazi, kisha jaribu tena.');
  const lines = [hotspot];
  if (org.paybillPppoe) {
    let acct = L(state, 'your account number', 'nambari ya akaunti yako');
    let price = null;
    if (chat.subscriber_id) {
      const { rows: [s] } = await pool.query(
        'select s.account_code, p.price from subscribers s left join plans p on p.id = s.plan_id where s.id=$1 and s.tenant_id=$2', [chat.subscriber_id, chat.tenant_id]);
      if (s?.account_code) acct = await payAccount(chat.tenant_id, org.paybillPppoe, `${org.accountPrefix ?? ''}${s.account_code}`);
      if (s?.price != null) price = money(s.price);
    }
    lines.push(L(state,
      'Home internet, step by step:\n'
        + '1. Open M-Pesa and choose Lipa na M-Pesa.\n'
        + '2. Choose Pay Bill.\n'
        + `3. Business number: ${org.paybillPppoe}\n`
        + `4. Account number: ${acct}\n`
        + `5. Amount: ${price ?? 'your package price'}\n`
        + '6. Enter your M-Pesa PIN and confirm.\n'
        + 'Your internet comes back within a minute or two. If it does not, switch the router off for 30 seconds and on again.',
      'Intaneti ya nyumbani, hatua kwa hatua:\n'
        + '1. Fungua M-Pesa uchague Lipa na M-Pesa.\n'
        + '2. Chagua Pay Bill.\n'
        + `3. Business number: ${org.paybillPppoe}\n`
        + `4. Account number: ${acct}\n`
        + `5. Kiasi: ${price ?? 'bei ya kifurushi chako'}\n`
        + '6. Weka PIN yako ya M-Pesa na uthibitishe.\n'
        + 'Intaneti inarudi ndani ya dakika moja au mbili. Isiporudi, zima router kwa sekunde 30 kisha uiwashe tena.'));
  }
  if (org.portal) lines.push(L(state, `You can also pay from your customer portal: ${org.portal}`, `Unaweza pia kulipa kupitia portal yako: ${org.portal}`));
  return say(chat, ...lines);
}

/*
 * The step-by-step guides (options 21 to 26): what to do after paying, connecting to the Wi-Fi, a TV payment that seems to have gone missing,
 * a code that will not work, a house that needs another router, and buying for someone else. Each answers in the customer's language.
 */
async function guideOption(chat, state, n) {
  const next = L(state, "Reply with another number, paste your M-Pesa message, or type 'person' for our team.",
    "Jibu kwa nambari nyingine, bandika ujumbe wako wa M-Pesa, au andika 'person' kuongea na timu yetu.");
  if (n === 21) {
    if (chat.subscriber_id) {
      await say(chat, L(state,
        'After paying for home internet:\n'
          + '1. Wait a minute or two: your account updates by itself and the internet comes back.\n'
          + '2. Still off after five minutes? Switch the router off for 30 seconds and on again.\n'
          + '3. Still nothing? Paste your M-Pesa message here and I will check where the payment went.',
        'Baada ya kulipia intaneti ya nyumbani:\n'
          + '1. Subiri dakika moja au mbili: akaunti inajisasisha yenyewe na intaneti inarudi.\n'
          + '2. Bado haifanyi baada ya dakika tano? Zima router kwa sekunde 30 kisha uiwashe.\n'
          + '3. Bado? Bandika ujumbe wako wa M-Pesa hapa nitaangalia malipo yameenda wapi.'));
      return accountHelp(chat, state).then(() => null);
    }
    return say(chat, L(state,
      'After paying for Wi-Fi:\n'
        + '1. Stay on the login page for a few seconds. You are connected automatically.\n'
        + '2. Your code comes by SMS to the number that paid. If the page did not connect you, type that code in the "Voucher code" box and tap Connect.\n'
        + '3. No SMS? Paste your M-Pesa message here, or just its 10-character code (like SGH7K2L9QX), and I will find your code and connect this phone.\n'
        + '4. Paid from another phone? That is fine: paste that M-Pesa message here too.',
      'Baada ya kulipia Wi-Fi:\n'
        + '1. Kaa kwenye ukurasa wa kuingia kwa sekunde chache. Utaunganishwa moja kwa moja.\n'
        + '2. Code yako inakuja kwa SMS kwa nambari iliyolipa. Kama ukurasa haukukuunganisha, andika code hiyo kwenye kisanduku "Voucher code" ubonyeze Connect.\n'
        + '3. Hukupata SMS? Bandika ujumbe wako wa M-Pesa hapa, au code yake ya herufi 10 (kama SGH7K2L9QX), nitakutafutia code yako na kuunganisha simu hii.\n'
        + '4. Ulilipa kwa simu nyingine? Sawa tu: bandika ujumbe huo wa M-Pesa hapa pia.'));
  }
  if (n === 22) {
    const known = await siteProblem(chat.tenant_id, await chatRouterId(chat)).catch(() => null);
    if (known) await say(chat, outageLine(known));
    await say(chat, L(state,
      'How to connect to our Wi-Fi:\n'
        + '1. Open Settings → Wi-Fi, switch Wi-Fi on and tap our network.\n'
        + '2. Turn off mobile data for now, so the phone uses the Wi-Fi.\n'
        + '3. The login page should open by itself. If it does not, tap the network name again, or tap "Sign in to network", or open your browser and go to neverssl.com.\n'
        + '4. "Connected, no internet" is normal before you log in: it changes once you pay or enter your code.\n'
        + '5. Buy a package, or type your code and tap Connect.',
      'Jinsi ya kuunganisha na Wi-Fi yetu:\n'
        + '1. Fungua Settings → Wi-Fi, washa Wi-Fi na uguse jina la mtandao wetu.\n'
        + '2. Zima data ya simu kwa sasa, ili simu itumie Wi-Fi.\n'
        + '3. Ukurasa wa kuingia unafaa kufunguka wenyewe. Usipofunguka, gusa jina la mtandao tena, au "Sign in to network", au fungua browser uende neverssl.com.\n'
        + '4. "Connected, no internet" ni kawaida kabla ya kuingia: inabadilika ukishalipa au kuweka code.\n'
        + '5. Nunua kifurushi, au andika code yako ubonyeze Connect.'),
    L(state,
      'Still stuck?\n'
        + '• Can\'t see the network: move closer, and switch Wi-Fi off and on.\n'
        + '• On Android: Settings → Private DNS → set it to Off or Automatic.\n'
        + '• Turn off "Private Wi-Fi address" (iPhone) or set "MAC address type" to "Phone MAC" (Android) for our network, so your phone is recognised next time.',
      'Bado inakataa?\n'
        + '• Huoni mtandao: sogea karibu, kisha zima na uwashe Wi-Fi.\n'
        + '• Android: Settings → Private DNS → weka Off au Automatic.\n'
        + '• Zima "Private Wi-Fi address" (iPhone) au weka "MAC address type" iwe "Phone MAC" (Android) kwa mtandao wetu, ili simu yako itambuliwe wakati ujao.'));
    return say(chat, next);
  }
  if (n === 23) {
    state.tvLookup = true;
    return say(chat, L(state,
      'A TV package is linked to the TV or console that was chosen when paying, not to your phone. That is why your phone does not show it.\n'
        + 'Paste the M-Pesa message of the TV payment here (or just its 10-character code) and I will tell you which device it is on.\n'
        + 'If it went to the wrong device, our team can move it to the right one.',
      'Kifurushi cha TV kinaunganishwa na TV au console iliyochaguliwa wakati wa kulipa, si simu yako. Ndiyo maana simu yako haikionyeshi.\n'
        + 'Bandika ujumbe wa M-Pesa wa malipo ya TV hapa (au code yake ya herufi 10) nitakuambia kiko kwenye kifaa gani.\n'
        + 'Kama kilienda kwa kifaa kisicho sahihi, timu yetu inaweza kukihamishia kifaa sahihi.'));
  }
  if (n === 24) {
    if (state.voucher) return checkVoucher(chat, state);
    return say(chat, L(state,
      'If your code is not working:\n'
        + '1. Type it exactly as in the SMS. Watch for 0 (zero) and O, 1 and I.\n'
        + '2. A code works on as many devices as its package allows. If it says "in use", it is already on another phone.\n'
        + '3. A code stops working when its time runs out.\n'
        + '4. Turn off "Private Wi-Fi address" (iPhone) or "Randomized MAC" (Android) for our network, then try again.\n'
        + 'Paste your M-Pesa message here and I will check the code for you and connect this phone.',
      'Kama code yako haifanyi kazi:\n'
        + '1. Iandike sawasawa kama kwenye SMS. Angalia 0 (sifuri) na O, 1 na I.\n'
        + '2. Code inafanya kazi kwa idadi ya vifaa ambavyo kifurushi kinaruhusu. Ikisema "in use", tayari iko kwenye simu nyingine.\n'
        + '3. Code inaacha kufanya kazi muda wake ukiisha.\n'
        + '4. Zima "Private Wi-Fi address" (iPhone) au "Randomized MAC" (Android) kwa mtandao wetu, kisha ujaribu tena.\n'
        + 'Bandika ujumbe wako wa M-Pesa hapa nitaangalia code yako na kuunganisha simu hii.'));
  }
  if (n === 25) {
    state.awaiting = 'extra_router';
    return say(chat, L(state,
      'We can make the Wi-Fi reach every room: a second router or access point is linked to your main one, so the whole house gets one strong network. A technician checks the house first and tells you the best option and the cost.\n'
        + 'Tell me: how many rooms or floors, and which rooms have weak or no Wi-Fi?',
      'Tunaweza kufanya Wi-Fi ifike kila chumba: router ya pili au access point inaunganishwa na router yako kuu, na nyumba nzima inapata mtandao mmoja wenye nguvu. Fundi wetu atakagua nyumba kwanza akuambie njia bora na gharama.\n'
        + 'Niambie: nyumba ina vyumba au ghorofa ngapi, na ni vyumba gani Wi-Fi haifiki au iko chini?'),
    L(state,
      'Meanwhile: put the router up high, in the middle of the house, away from metal, the TV and the fridge. That alone often helps.',
      'Kwa sasa: weka router juu, katikati ya nyumba, mbali na chuma, TV na friji. Hiyo pekee husaidia mara nyingi.'));
  }
  if (n === 26) {
    return say(chat, L(state,
      'Buying for someone else:\n'
        + '1. On the login page pick the package and pay with your M-Pesa number.\n'
        + '2. The code comes to your phone by SMS.\n'
        + '3. Send that code to the other person. They connect to our Wi-Fi and type it in the "Voucher code" box.\n'
        + 'Changed your phone, or using another one? Paste the M-Pesa message here from the new phone and I will connect it. If your package is for one device and the old phone still has it, type \'person\' and our team will move it.',
      'Kumnunulia mtu mwingine:\n'
        + '1. Kwenye ukurasa wa kuingia chagua kifurushi ulipe kwa nambari yako ya M-Pesa.\n'
        + '2. Code inakuja kwa simu yako kwa SMS.\n'
        + '3. Mtumie mtu huyo code hiyo. Aunganishe na Wi-Fi yetu, aiandike kwenye kisanduku "Voucher code".\n'
        + 'Umebadilisha simu, au unatumia nyingine? Bandika ujumbe wa M-Pesa hapa ukiwa kwenye simu mpya nitaiunganisha. Kama kifurushi ni cha kifaa kimoja na bado kiko kwenye simu ya zamani, andika \'person\' timu yetu itakihamisha.'),
      next);
  }
  return say(chat, ...MENU);
}

/** Option 10: slow or dropping internet. A signed-in customer also gets what their own line shows. */
async function slowHelp(chat, state) {
  const known = await siteProblem(chat.tenant_id, await chatRouterId(chat)).catch(() => null);
  if (known) return say(chat, outageLine(known));
  await say(chat,
    'A few things that usually fix slow or dropping internet:\n'
      + '• Move closer to the Wi-Fi router or access point, with fewer walls in between.\n'
      + '• Restart your router: switch it off for 30 seconds, then on, and wait five minutes.\n'
      + '• Pause big downloads, updates and video on other devices sharing the connection.\n'
      + '• On a phone, turn Wi-Fi off and on again, or forget the network and reconnect.');
  if (chat.subscriber_id) await accountHelp(chat, state);
  return null;
}

/** Option 11: a home-internet customer's account. Only for someone signed in to their portal: the chat does not take anyone's word for who they are. */
async function accountOption(chat, state) {
  if (chat.subscriber_id && await accountHelp(chat, state)) return false;   // accountHelp has already said what to do next
  const sms = await import('./sms.js');
  const org = await sms.orgVars(chat.tenant_id).catch(() => ({}));
  await say(chat, `To see your account here, sign in to your customer portal${org.portal ? ` (${org.portal})` : ''} and open the chat from there. I can then show your package, expiry date and last payment.`);
  return true;
}

/** Option 12: how to reach the business. */
async function contactHelp(chat) {
  const sms = await import('./sms.js');
  const org = await sms.orgVars(chat.tenant_id).catch(() => ({}));
  const lines = [
    org.supportPhone ? `Call or WhatsApp ${org.company || 'us'} on ${org.supportPhone}.` : null,
    org.supportEmail ? `Email: ${org.supportEmail}` : null,
    org.portal ? `Customer portal: ${org.portal}` : null,
  ].filter(Boolean);
  return say(chat, ...(lines.length ? lines : ["Type 'person' and our team will reply here."]));
}

/*
 * Home-internet conversations. Several need one more answer from the customer (their area, a description of the fault, the reason they want
 * to cancel): state.awaiting remembers which question is open, and converse() hands the next message here before anything else.
 */
async function homeOption(chat, state, n) {
  const sms = await import('./sms.js');
  const org = await sms.orgVars(chat.tenant_id).catch(() => ({}));
  const portalLine = org.portal ? `Your customer portal: ${org.portal}` : null;
  if (n === 14) {
    if (chat.subscriber_id) return say(chat, "You already have home internet with us. For a second connection (another house or a business), tell me the area and I'll pass it to our sales team.").then(() => { state.awaiting = 'lead_area'; });
    state.awaiting = 'lead_area';
    return say(chat, 'Great! Which area, estate or building is it for? (For example: Kahawa West, Kamae road, next to the Shell station.)');
  }
  if (n === 15) {
    if (!chat.subscriber_id) {
      return say(chat, `To report a fault I need to know your account. Sign in to your customer portal${org.portal ? ` (${org.portal})` : ''} and open this chat from there, or type 'person' and give our team your account number.`);
    }
    const a = await accountSnapshot(chat.tenant_id, chat.subscriber_id);
    if (a?.problem) return say(chat, outageLine(a.problem), "If it is still down after we say it is fixed, tell me and I'll open a ticket.");
    if (a && ['expired', 'suspended', 'paused'].includes(a.status)) {
      return say(chat, `Your service is ${a.status}, which is why it is not working. Pay and it reconnects within a minute or two (reply 9 for how to pay).`);
    }
    state.awaiting = 'fault';
    return say(chat, 'Sorry about that. In a few words, what is wrong? (For example: no internet since morning, red light on the router, very slow at night.)');
  }
  if (n === 16) {
    const lines = [];
    if (chat.subscriber_id) {
      const a = await accountSnapshot(chat.tenant_id, chat.subscriber_id);
      if (a?.plan_title) lines.push(`You are on ${a.plan_title}.`);
      lines.push(`To change package, open your customer portal${org.portal ? ` (${org.portal})` : ''} and tap "Change package". Our team approves it, and any difference for the days left is worked out for you.`);
    } else {
      lines.push(`Sign in to your customer portal${org.portal ? ` (${org.portal})` : ''} and tap "Change package", or type 'person'.`);
    }
    await say(chat, ...lines);
    return packagesHelp(chat);
  }
  if (n === 17) {
    state.awaiting = 'move_area';
    return say(chat, "Moving is no problem. Where are you moving to (area or estate), and from when? I'll pass it to our team to check coverage and book the move.");
  }
  if (n === 18) {
    state.awaiting = 'wrong_payment';
    return say(chat, 'Please paste the M-Pesa message of that payment, and tell me which account or phone number it was meant for. I will pass it to our team to put right.');
  }
  if (n === 19) {
    return say(chat,
      chat.subscriber_id
        ? `You can change your Wi-Fi name and password yourself: open your customer portal${org.portal ? ` (${org.portal})` : ''} and tap "Wi-Fi settings". Devices will need the new password afterwards.`
        : 'If you have home internet with us, sign in to your customer portal and open "Wi-Fi settings" to change the Wi-Fi name and password.',
      "Prefer that we do it for you? Type 'person'.");
  }
  if (n === 20) {
    state.awaiting = 'cancel_reason';
    return say(chat, "I'm sorry to hear that. May I ask why? (For example: travelling, moving, price, the service has been poor.) Our team will take it from there, and if you're only travelling we can pause instead of cancelling.");
  }
  return say(chat, ...[portalLine].filter(Boolean));
}

/** A new-connection request becomes a lead for the sales team (one per phone number a month, so a chat repeated is not two leads). */
async function newLead(chat, state, area, phone) {
  const l9 = last9(phone);
  const { rows: [dup] } = await pool.query(
    "select id from leads where tenant_id=$1 and right(regexp_replace(phone, '[^0-9]', '', 'g'), 9) = $2 and created_at > now() - interval '30 days' limit 1",
    [chat.tenant_id, l9]).catch(() => ({ rows: [] }));
  let leadId = dup?.id;
  if (!leadId) {
    const name = String(chat.display_name ?? '').trim() || 'Chat visitor';
    const { rows: [l] } = await pool.query(
      "insert into leads (tenant_id, name, phone, source, status, address) values ($1,$2,$3,'Live chat','new',$4) returning id",
      [chat.tenant_id, name.slice(0, 80), `0${l9}`, area.slice(0, 200)]);
    leadId = l.id;
  }
  await pool.query("insert into lead_notes (tenant_id, lead_id, author, body) values ($1,$2,'Assistant',$3)",
    [chat.tenant_id, leadId, `From live chat: wants home internet at ${area}.`]).catch(() => {});
  const { notifySales } = await import('./jobs.js');
  await notifySales(chat.tenant_id, `New connection request from live chat: ${area} (${masked(phone)})`, { url: '/work', title: 'New lead from chat' }).catch(() => {});
  state.awaiting = null;
  return say(chat,
    `Thank you! I've passed your request for ${area} to our sales team${dup ? ' (we already had your number, so it joins your earlier request)' : ''}. They will call you on ${masked(phone)} to check coverage and book the installation.`,
    'Meanwhile, reply 8 to see our home packages and prices.');
}

/** The answer to an open question (state.awaiting). Returns true when it handled the message. */
async function answerAwaiting(chat, state, text) {
  const t = String(text ?? '').trim();
  if (!state.awaiting || !t) return false;
  const kind = state.awaiting;
  if (kind === 'bundle_phone') {
    const digits = t.replace(/[^0-9]/g, '');
    if (digits.length < 9) return false;
    state.awaiting = null;
    await bundleHelp(chat, state, state.bundleMode ?? 'left', digits);
    return true;
  }
  if (kind === 'loyalty_phone') {
    const digits = t.replace(/[^0-9]/g, '');
    if (digits.length < 9) return false;   // not a number: treat it as a new question
    state.awaiting = null;
    await loyaltyHelp(chat, state, digits);
    return true;
  }
  if (kind === 'lead_area') {
    state.leadArea = t.slice(0, 200);
    const phone = chatPhone(chat) ?? readMpesa(t).phone;
    if (phone) { await newLead(chat, state, state.leadArea, phone); return true; }
    state.awaiting = 'lead_phone';
    await say(chat, 'And which phone number should our team call?');
    return true;
  }
  if (kind === 'lead_phone') {
    const phone = readMpesa(t).phone;
    if (!phone) { await say(chat, 'Please type a Kenyan phone number, for example 0712 345 678.'); return true; }
    await newLead(chat, state, state.leadArea ?? 'the area given in chat', phone);
    return true;
  }
  if (kind === 'fault') {
    state.awaiting = null;
    const subject = t.slice(0, 120);
    const { rows: [tk] } = await pool.query(
      `insert into tickets (tenant_id, number, subject, subscriber_id, priority, source)
       values ($1, 'TK-' || substr(gen_random_uuid()::text,1,6), $2, $3, 'medium', 'chat') returning id, number`,
      [chat.tenant_id, subject, chat.subscriber_id]);
    await pool.query("insert into ticket_notes (tenant_id, ticket_id, author, body, internal) values ($1,$2,$3,$4,false)",
      [chat.tenant_id, tk.id, chat.display_name || 'Customer', `Reported in live chat: ${t.slice(0, 1500)}`]);
    await triageTicket(chat.tenant_id, tk.id, chat.subscriber_id, t).catch(() => {});
    await say(chat,
      `I've opened ticket ${tk.number} for you. Our support team has your account details and what you said, and will update you here or by phone.`,
      'While you wait: switch your router off for 30 seconds and back on. If that fixes it, tell me and I will let the team know.');
    return true;
  }
  if (kind === 'move_area') {
    state.awaiting = null;
    if (chat.subscriber_id) {
      const { rows: [tk] } = await pool.query(
        `insert into tickets (tenant_id, number, subject, subscriber_id, priority, source)
         values ($1, 'TK-' || substr(gen_random_uuid()::text,1,6), $2, $3, 'medium', 'chat') returning id, number`,
        [chat.tenant_id, 'Moving house: relocate the connection', chat.subscriber_id]);
      await pool.query("insert into ticket_notes (tenant_id, ticket_id, author, body, internal) values ($1,$2,$3,$4,false)",
        [chat.tenant_id, tk.id, chat.display_name || 'Customer', `Moving to: ${t.slice(0, 1500)}`]);
      await say(chat, `Thanks. I've opened request ${tk.number} for your move. Our team will check coverage at the new place and call you to book a date.`);
      return true;
    }
    await handOff(chat, state, `moving house: ${t.slice(0, 200)}`);
    return true;
  }
  if (kind === 'extra_router') {
    state.awaiting = null;
    if (chat.subscriber_id) {
      const { rows: [tk] } = await pool.query(
        `insert into tickets (tenant_id, number, subject, subscriber_id, priority, source)
         values ($1, 'TK-' || substr(gen_random_uuid()::text,1,6), $2, $3, 'low', 'chat') returning id, number`,
        [chat.tenant_id, 'Extra router: Wi-Fi does not reach every room', chat.subscriber_id]);
      await pool.query("insert into ticket_notes (tenant_id, ticket_id, author, body, internal) values ($1,$2,$3,$4,false)",
        [chat.tenant_id, tk.id, chat.display_name || 'Customer', `Asked for another router in live chat. The house: ${t.slice(0, 1500)}`]);
      await say(chat, L(state,
        `Thank you. I've opened request ${tk.number}. Our team will call you to book a technician's visit and tell you the cost before anything is installed.`,
        `Asante. Nimefungua ombi ${tk.number}. Timu yetu itakupigia kupanga siku fundi atakuja, na kukuambia gharama kabla ya kuweka chochote.`));
      return true;
    }
    await handOff(chat, state, `wants another router / better Wi-Fi coverage at home: ${t.slice(0, 240)}`);
    return true;
  }
  if (kind === 'wrong_payment') {
    state.awaiting = null;
    const m = readMpesa(t);
    await handOff(chat, state, `wrong account / refund${m.codes[0] ? ` (M-Pesa ${m.codes[0]}${m.amount != null ? `, KES ${m.amount}` : ''})` : ''}: ${t.slice(0, 240)}`);
    return true;
  }
  if (kind === 'cancel_reason') {
    state.awaiting = null;
    const travelling = /\b(travel|travelling|traveling|away|holiday|safari|upcountry|shags)\b/i.test(t);
    if (travelling) await say(chat, 'If you are only away for a while, we can pause your service so you are not paying while you are gone.');
    await handOff(chat, state, `wants to ${travelling ? 'pause' : 'cancel'} the service: ${t.slice(0, 240)}`);
    return true;
  }
  state.awaiting = null;
  return false;
}

const GREETING = /^\s*(hi|hello|hey|habari|mambo|niaje|sasa|good (morning|afternoon|evening))[\s!.,]*$/i;
const THANKS = /\b(thanks|thank you|thank u|thx|asante|shukran)\b/i;
const ABOUT_NEW = /\b(install|installation|new connection|connect my (home|house|office)|home internet|fib(re|er) to|wifi for my (home|house|office)|unganishwa)\b/i;
const ABOUT_FAULT = /\b(report|red light|los light|fault|cable cut|no signal|router (is )?off)\b/i;
const ABOUT_CHANGE_PLAN = /\b(upgrade|downgrade|change (my )?(package|plan|bundle)|faster package|higher speed|more speed)\b/i;
const ABOUT_MOVE = /\b(moving|move (house|to)|relocat\w*|shifting|hamia)\b/i;
const ABOUT_WRONG_PAY = /\b(wrong (account|number|till|paybill)|refund|reverse|reversal|nimekosea|paid twice|double payment)\b/i;
const ABOUT_WIFI_PASS = /\b(wi-?fi password|change (the |my )?password|wi-?fi name|ssid|forgot (the |my )?wi-?fi)\b/i;
const ABOUT_CANCEL = /\b(cancel|terminate|disconnect my|stop my (service|internet)|pause|suspend my|close my account)\b/i;
const ABOUT_RECEIPT = /\b(receipt|invoice|statement|kra|etr)\b/i;
const ABOUT_HOURS = /\b(open|opening|working hours|office hours|what time|saa ngapi|weekend|sunday)\b/i;
const ABOUT_DEVICES = /\b(how many devices|how many phones|share (the|my) (bundle|code)|more than one (phone|device)|two (phones|devices)|(on|use it on|with) (my |a )?(laptop|tablet|computer|second phone)|another device|vifaa viwili|simu mbili)\b/i;

/** Short answers that need no question back. Returns true when it answered. */
async function quickAnswer(chat, state, text) {
  if (GREETING.test(text)) { await say(chat, "Hello! How can I help? Reply 'options' to see everything I can do, or just tell me what you need."); return true; }
  if (THANKS.test(text) && text.length < 40) { await say(chat, "You're welcome! Anything else? Reply 'options' for the list, or 'person' for our team."); return true; }
  if (ABOUT_RECEIPT.test(text)) {
    const sms = await import('./sms.js');
    const org = await sms.orgVars(chat.tenant_id).catch(() => ({}));
    await say(chat, `Your payments and invoices are in your customer portal${org.portal ? ` (${org.portal})` : ''}, under Payments and Invoices, where you can download them. For a KRA receipt or anything else, type 'person'.`);
    return true;
  }
  if (ABOUT_HOURS.test(text)) {
    const sms = await import('./sms.js');
    const org = await sms.orgVars(chat.tenant_id).catch(() => ({}));
    await say(chat, `I'm here any time. Our team replies here during working hours${org.supportPhone ? `, and you can call ${org.supportPhone}` : ''}.`);
    return true;
  }
  if (ABOUT_DEVICES.test(text)) {
    const { rows } = await pool.query(
      "select title, devices from plans where tenant_id=$1 and service='hotspot' and active and coalesce(visible, true) order by price limit 10", [chat.tenant_id]).catch(() => ({ rows: [] }));
    const multi = rows.filter((p) => Number(p.devices) > 1);
    await say(chat, multi.length
      ? `These packages can be used on more than one device at once: ${multi.map((p) => `${p.title} (${p.devices} devices)`).join(', ')}. The others are for one device; a TV or console can share your bundle from "Add TV / console" on the login page.`
      : 'Each package is for one device. A TV or console can share your bundle from "Add TV / console" on the login page.');
    return true;
  }
  return false;
}

const ABOUT_PRICES = /\b(price|prices|package|packages|bundle|bundles|cost|costs|how much|rates|bei|plans?)\b/i;
const ABOUT_HOW_TO_PAY = /\b(how (do|can|to) (i )?pay|paybill|pay bill|till number|business number|lipa)\b/i;
const ABOUT_SLOW = /\b(slow|slowly|dropping|drops|keeps disconnecting|buffering|lag|lagging|weak signal|poor signal)\b/i;
const ABOUT_CONTACT = /\b(contact|phone number|whatsapp|email|office|location|where are you)\b/i;

const ABOUT_TV = /\b(tv|t\.v|television|smart ?tv|decoder|console|playstation|ps[345]|xbox|runinga|televisheni)\b/i;
const ABOUT_LOST = /\b(paid|lipia|nimelipa|nimelipia|where|wapi|which device|device gani|divorce gani|imeenda|went|gone|disappear\w*|can'?t find|cannot find|haionekani|sioni)\b/i;
const ABOUT_EXTRA_ROUTER = /\b(another router|extra router|second router|other router|more routers?|additional router|booster|extender|repeater|mesh|access point|router (nyingine|ingine|ya pili)|(does ?n[o']?t|doesn'?t|cannot|can'?t|haifiki|not) reach|every room|other rooms?|bedrooms?|upstairs|second floor|ghorofa|vyumba)\b/i;
const ABOUT_CONNECT_WIFI = /\b(difficult to connect|hard to connect|trouble connecting|problem connecting|unable to connect|can'?t connect|cannot connect|how (do|can) i connect|how to connect|connect to (the |your )?wi-?fi|siwezi ku?(connect|unganisha|ingia)|kuunganisha|kuconnect|login page|sign[- ]?in page|page (does ?n[o']?t|won'?t|is not) (open|load)\w*|can'?t see (the |your )?(wi-?fi|network)|haionekani|ukurasa)\b/i;
const ABOUT_ALREADY_PAID = /\b(already paid|i have paid|i'?ve paid|i paid|have paid|paid but|nimelipa|nimelipia|nimetuma pesa|nimeshalipa|nimeshatuma)\b/i;
const ABOUT_CODE_BAD = /\b(code (is )?(not working|invalid|rejected|wrong|does ?n[o']?t work|haifanyi|imekataa|inakataa)|invalid code|wrong code|code imekataa|voucher (is )?(not working|invalid)|in use)\b/i;
const ABOUT_SOMEONE_ELSE = /\b(someone else|somebody else|for my (friend|wife|husband|child|kid|son|daughter|mum|mom|mother|dad|father|brother|sister)|another phone|other phone|new phone|changed (my )?phone|for another (person|device)|simu nyingine|simu mpya|kwa mtu mwingine)\b/i;
const ABOUT_HELP = /\b(help|assist|support|nisaidie|nisaidieni|saidia|msaada|naomba msaada|problem|shida|issue)\b/i;
const ABOUT_HOW_TO_PAY_STEPS = /\b(step by step|steps to pay|how (do|can|to) (i )?(buy|pay)|nalipaje|nitalipaje|jinsi ya kulipa|nalipa aje|nitalipa aje|nilipe aje|kununua)\b/i;

// ── Hotspot questions: time and data left, a bundle that ended early, pausing, being signed out, the wallet, adding
// time, paying without M-Pesa, the Wi-Fi name, unused codes, data limits. Answered from the hotspot's own settings and,
// where it helps, the visitor's own bundle (found by their device on the login page, or the number they pay with).
const ABOUT_TIME_LEFT = /\b(time left|how much time|how long (is )?left|how many (hours|minutes|days) (are )?left|remaining|when (does|will) (my )?(bundle|package|code|internet|time) (end|expire|finish|run out)|data left|mbs? left|how much data|muda (uliobaki|umebaki|wangu)|imebaki|itaisha lini|nimebakisha)\b/i;
const ABOUT_ENDED_EARLY = /\b(finished early|ended early|expired early|ran out (so )?(fast|early|quickly)|(bundle|package|time|data|code) (has |is )?(finished|over|done|ended|expired) (already|so soon|early|quickly)|(too|so) (fast|quick|soon)|before (the )?time|imeisha (mapema|haraka)|imekwisha mapema|haikukaa|imeisha kabla)\b/i;
const ABOUT_PAUSE = /\b(pause|stop the time|freeze|keep (my )?(time|bundle) for later|use (it|the rest) (later|tomorrow)|does (the )?time (run|count|continue)|when i('| a)?m not using|when (my )?phone is off|simamisha|kuhifadhi muda)\b/i;
const ABOUT_SIGNED_OUT = /\b(logged out|logs me out|log me out|kicked (me )?out|signed out|disconnect(s|ed)? (me )?(after|every)|asks? (me )?(for )?(the |my )?code again|enter (the |my )?code again|inaniondoa|inanitoa|inaniitisha code)\b/i;
const ABOUT_WALLET = /\b(wallet|top ?-?up|send (a |my )?(bundle|package|data) to|gift (a )?(bundle|package)|pochi|salio la (wallet|pochi))\b/i;
const ABOUT_ADD_TIME = /\b(upgrade|add (more )?(time|data|hours|days)|extend (my )?(bundle|time)|increase (my )?(bundle|time|speed)|buy more|top up (my )?bundle|ongeza (muda|data|kifurushi))\b/i;
const ABOUT_OTHER_PAY = /\b(airtel money|t-?kash|pay (with |in |by )?cash|cash payment|card|visa|equitel|without m-?pesa|no m-?pesa|don'?t have m-?pesa|sina m-?pesa|other ways? (to|of) pay)\b/i;
const ABOUT_WIFI_NAME = /\b(wi-?fi name|network name|ssid|which (wi-?fi|network)|name of (the )?(wi-?fi|network)|jina la (wi-?fi|mtandao))\b/i;
const ABOUT_UNUSED = /\b(unused|not used (it|the code)|did ?n'?t use|have ?n'?t used|does (my |the )?(code|voucher) expire|keep (the |my )?code|sijatumia|code (ina|itaisha) muda)\b/i;
const ABOUT_DATA_LIMIT = /\b(data (cap|limit)|fair use|fup|throttl\w*|(speed|internet) (reduced|dropped|went down|became slow) after|limit ya data|kikomo)\b/i;

const mins = (m) => {
  const n = Number(m) || 0;
  if (n % 1440 === 0) return `${n / 1440} day${n === 1440 ? '' : 's'}`;
  if (n % 60 === 0) return `${n / 60} hour${n === 60 ? '' : 's'}`;
  return `${n} minutes`;
};
const untilText = (d) => {
  const ms = new Date(d).getTime() - Date.now();
  if (ms <= 0) return 'now';
  const h = Math.floor(ms / 3600000); const m = Math.floor((ms % 3600000) / 60000);
  return h >= 48 ? `${Math.floor(h / 24)} days` : h ? `${h}h ${m}m` : `${m} minutes`;
};
const mb = (bytes) => (Number(bytes) >= 1073741824 ? `${(Number(bytes) / 1073741824).toFixed(1)} GB` : `${Math.round(Number(bytes) / 1048576)} MB`);

async function hotspotSettings(tenantId) {
  const { rows: [r] } = await pool.query('select to_jsonb(h) as s from hotspot_settings h where tenant_id=$1', [tenantId]).catch(() => ({ rows: [] }));
  return r?.s ?? {};
}

/** The visitor's current or latest bundle: by the device they chat from, else the number they pay with (last 45 days). */
async function findBundle(chat, phoneText = null) {
  const cols = `v.id, v.code, v.status, v.expires_at, v.starts_at, v.created_at, v.mac::text as mac, pl.title, pl.duration_min, pl.data_cap_mb`;
  if (chat.device_mac) {
    const { rows: [v] } = await pool.query(
      `select ${cols} from vouchers v left join plans pl on pl.id = v.plan_id
        where v.tenant_id = $1 and (v.mac = $2::macaddr or exists (select 1 from voucher_devices d where d.voucher_id = v.id and d.mac = $2::macaddr))
        order by v.created_at desc limit 1`, [chat.tenant_id, chat.device_mac]).catch(() => ({ rows: [] }));
    if (v) return v;
  }
  const l9 = last9(phoneText ?? chatPhone(chat) ?? '');
  if (l9.length !== 9) return null;
  const { rows: [v] } = await pool.query(
    `select ${cols} from payments p join vouchers v on v.id = p.voucher_id left join plans pl on pl.id = v.plan_id
      where p.tenant_id = $1 and p.status = 'applied' and p.received_at > now() - interval '45 days'
        and right(regexp_replace(coalesce(p.payer_phone, ''), '[^0-9]', '', 'g'), 9) = $2
      order by p.received_at desc limit 1`, [chat.tenant_id, l9]).catch(() => ({ rows: [] }));
  return v ?? null;
}

/** Data the bundle has used so far, from RADIUS accounting (best effort: 0 when it cannot be read). */
async function bundleBytes(v) {
  const { rows: [r] } = await pool.query(
    `select coalesce(sum(coalesce(acctinputoctets, 0) + coalesce(acctoutputoctets, 0)), 0) as b from radacct
      where username in ($1, upper(coalesce($2, ''))) and acctstarttime >= coalesce($3::timestamptz - interval '1 minute', $4::timestamptz)`,
    [v.code, v.mac, v.starts_at, v.created_at]).catch(() => ({ rows: [{ b: 0 }] }));
  return Number(r?.b ?? 0);
}

/** "How much time is left?" (mode 'left') and "My bundle ended too early" (mode 'early'). */
async function bundleHelp(chat, state, mode, phoneText = null) {
  const v = await findBundle(chat, phoneText);
  if (!v) {
    if (!phoneText && !chatPhone(chat) && !chat.device_mac) {
      state.awaiting = 'bundle_phone'; state.bundleMode = mode;
      return say(chat, L(state, 'Which phone number did you pay with by M-Pesa? I will look up your bundle.', 'Ulilipa kwa M-Pesa kutumia nambari gani? Nitaangalia kifurushi chako.'));
    }
    return say(chat,
      L(state, "I couldn't find a bundle bought from this phone or device in the last 45 days.", 'Sikupata kifurushi kilichonunuliwa kwa simu hii au kifaa hiki katika siku 45 zilizopita.'),
      L(state, "If you paid from another number, type it here, or paste your M-Pesa message and I'll check that payment.", 'Kama ulilipa kwa nambari nyingine, iandike hapa, au bandika ujumbe wako wa M-Pesa nitaangalia malipo hayo.'));
  }
  const s = await hotspotSettings(chat.tenant_id);
  const title = v.title ?? L(state, 'your', 'chako');
  const capBytes = v.data_cap_mb ? Number(v.data_cap_mb) * 1048576 : null;
  const used = v.status === 'unused' ? 0 : await bundleBytes(v);
  const dataLine = capBytes
    ? L(state, `Data: ${mb(used)} used of ${mb(capBytes)}.`, `Data: umetumia ${mb(used)} kati ya ${mb(capBytes)}.`)
    : L(state, 'It has no data limit: only the time counts.', 'Hakina kikomo cha data: muda pekee ndio unahesabiwa.');
  const gone = isGone(v.status, v.expires_at);

  if (v.status === 'unused' && !v.expires_at) {
    return say(chat, L(state,
      `Your ${title} bundle has not been used yet. Its ${mins(v.duration_min)} start when you first sign in, so nothing has been used.`,
      `Kifurushi chako cha ${title} bado hakijatumika. Muda wake wa ${mins(v.duration_min)} unaanza unapoingia mara ya kwanza, kwa hiyo hakuna kilichotumika.`));
  }
  if (mode === 'left') {
    if (gone) {
      return say(chat,
        L(state, `Your last bundle (${title}) ended ${when(v.expires_at)}.`, `Kifurushi chako cha mwisho (${title}) kiliisha ${when(v.expires_at)}.`),
        capBytes ? dataLine : null,
        L(state, 'To get online again, buy a new bundle on the login page.', 'Kuingia tena mtandaoni, nunua kifurushi kipya kwenye ukurasa wa kuingia.'));
    }
    return say(chat,
      L(state, `Your ${title} bundle ends ${when(v.expires_at)}, in about ${untilText(v.expires_at)}.`, `Kifurushi chako cha ${title} kinaisha ${when(v.expires_at)}, baada ya takriban ${untilText(v.expires_at)}.`),
      dataLine);
  }
  // mode 'early'
  const capHit = capBytes && used >= capBytes * 0.97;
  // Whether the start and end on record span the bundle's whole time, or it was cut short.
  const full = v.starts_at && v.expires_at && (new Date(v.expires_at) - new Date(v.starts_at)) >= Number(v.duration_min) * 60000 * 0.98;
  return say(chat,
    v.starts_at && v.expires_at
      ? (full
        ? L(state, `Your ${title} bundle started ${when(v.starts_at)} and ${gone ? 'ended' : 'ends'} ${when(v.expires_at)}: that is its full ${mins(v.duration_min)}.`,
          `Kifurushi chako cha ${title} kilianza ${when(v.starts_at)} na ${gone ? 'kiliisha' : 'kitaisha'} ${when(v.expires_at)}: huo ndio muda wake kamili wa ${mins(v.duration_min)}.`)
        : L(state, `Your ${title} bundle started ${when(v.starts_at)} and ${gone ? 'ended' : 'ends'} ${when(v.expires_at)}, sooner than its ${mins(v.duration_min)}.`,
          `Kifurushi chako cha ${title} kilianza ${when(v.starts_at)} na ${gone ? 'kiliisha' : 'kitaisha'} ${when(v.expires_at)}, mapema kuliko muda wake wa ${mins(v.duration_min)}.`))
      : null,
    s.voucher_expiry === 'creation'
      ? L(state, 'The time counts from when the bundle is bought, and keeps running whether or not you are online.', 'Muda unahesabiwa tangu kifurushi kinaponunuliwa, na unaendelea iwe uko mtandaoni au la.')
      : L(state, 'The time counts from your first sign-in and keeps running after that, even when you are not using the internet or your phone is off. It does not pause.',
        'Muda unaanza unapoingia mara ya kwanza na unaendelea baada ya hapo, hata usipotumia intaneti au simu ikiwa imezimwa. Hausimami.'),
    capHit
      ? L(state, `It also ends when its data is used up, and you used ${mb(used)} of ${mb(capBytes)}: that is why it finished before the time.`,
        `Pia kinaisha data yake ikiisha, na umetumia ${mb(used)} kati ya ${mb(capBytes)}: ndiyo maana kiliisha kabla ya muda.`)
      : capBytes ? dataLine : null,
    L(state, "If it stopped working before the end time and you still had data left, type 'person' and our team will check it.",
      "Kama kiliacha kufanya kazi kabla ya muda kuisha na bado ulikuwa na data, andika 'person' na timu yetu itaangalia."));
}

async function pauseHelp(chat, state) {
  const s = await hotspotSettings(chat.tenant_id);
  return say(chat,
    s.voucher_expiry === 'creation'
      ? L(state, "A bundle can't be paused: its time starts when you buy it and runs until it ends.", 'Kifurushi hakiwezi kusimamishwa: muda wake unaanza unapokinunua na unaendelea hadi kiishe.')
      : L(state, "A bundle can't be paused: its time starts at your first sign-in and then runs continuously, even when you are offline or your phone is off.",
        'Kifurushi hakiwezi kusimamishwa: muda wake unaanza unapoingia mara ya kwanza na unaendelea bila kusimama, hata ukiwa nje ya mtandao au simu imezimwa.'),
    L(state, "Tip: if you only need the internet for a short while, buy a shorter bundle. A bundle you haven't started yet keeps its full time until you first sign in.",
      'Ushauri: kama unahitaji intaneti kwa muda mfupi, nunua kifurushi kifupi. Kifurushi ambacho bado hujaanza kutumia kinabaki na muda wake wote hadi uingie mara ya kwanza.'));
}

async function signedOutHelp(chat, state) {
  const s = await hotspotSettings(chat.tenant_id);
  const idle = Number(s.idle_timeout_sec) > 0 ? Math.round(Number(s.idle_timeout_sec) / 60) : null;
  return say(chat,
    idle
      ? L(state, `If your device does not use the internet for about ${idle} minute${idle === 1 ? '' : 's'}, it is signed out to keep the network fair. Your bundle keeps running and nothing is lost.`,
        `Kifaa chako kisipotumia intaneti kwa takriban dakika ${idle}, kinatolewa ili mtandao uwe wa haki kwa wote. Kifurushi chako kinaendelea na hakuna kinachopotea.`)
      : L(state, 'Your device can be signed out when it goes to sleep or leaves the Wi-Fi for a while. Your bundle keeps running and nothing is lost.',
        'Kifaa chako kinaweza kutolewa kikilala au kikitoka kwenye Wi-Fi kwa muda. Kifurushi chako kinaendelea na hakuna kinachopotea.'),
    L(state, "To get back on: open the login page and tap 'I already have an active bundle: connect me', or type your code again.",
      "Kurudi mtandaoni: fungua ukurasa wa kuingia na ubonyeze 'I already have an active bundle: connect me', au uandike code yako tena."),
    s.bind_mac !== false
      ? L(state, 'Your code works on the device it was first used on. On a new phone, reply 26.', 'Code yako inafanya kazi kwenye kifaa ilichotumika mara ya kwanza. Kwa simu mpya, jibu 26.')
      : null);
}

async function walletHelp(chat, state) {
  const { rows: [w] } = await pool.query('select enabled, min_topup, max_topup from visitor_wallet_settings where tenant_id=$1', [chat.tenant_id]).catch(() => ({ rows: [] }));
  if (w && !w.enabled) {
    return say(chat, L(state, "We don't offer a wallet at the moment: each bundle is paid with M-Pesa on the login page.", 'Kwa sasa hatuna pochi (wallet): kila kifurushi kinalipiwa kwa M-Pesa kwenye ukurasa wa kuingia.'));
  }
  const l9 = last9(chatPhone(chat) ?? '');
  let bal = null;
  if (l9.length === 9) {
    const { rows: [b] } = await pool.query(
      "select balance from visitor_wallets where tenant_id=$1 and right(regexp_replace(phone, '[^0-9]', '', 'g'), 9) = $2", [chat.tenant_id, l9]).catch(() => ({ rows: [] }));
    if (b) bal = Number(b.balance);
  }
  return say(chat,
    L(state, 'The wallet keeps money for bundles, so you are not asked for M-Pesa every time:', 'Pochi (wallet) inahifadhi pesa za vifurushi, ili usiombwe M-Pesa kila mara:'),
    L(state, `1. On the login page open the wallet and top it up with M-Pesa${w ? ` (KES ${Number(w.min_topup)} to ${Number(w.max_topup)})` : ''}.\n2. Buy bundles from the balance in one tap.\n3. You can also send a bundle to a friend's number from your wallet.`,
      `1. Kwenye ukurasa wa kuingia fungua pochi na uiongezee pesa kwa M-Pesa${w ? ` (KES ${Number(w.min_topup)} hadi ${Number(w.max_topup)})` : ''}.\n2. Nunua vifurushi kutoka kwenye salio kwa kubonyeza mara moja.\n3. Unaweza pia kumtumia rafiki kifurushi kwa nambari yake kutoka kwenye pochi yako.`),
    bal !== null ? L(state, `Your wallet balance is KES ${bal.toLocaleString('en-KE')}.`, `Salio la pochi yako ni KES ${bal.toLocaleString('en-KE')}.`) : null);
}

async function addTimeHelp(chat, state) {
  return say(chat,
    L(state, "A bundle that is running can't be changed, but you can buy another one any time on the login page. The new code starts when you first use it.",
      'Kifurushi kinachoendelea hakiwezi kubadilishwa, lakini unaweza kununua kingine wakati wowote kwenye ukurasa wa kuingia. Code mpya inaanza unapoitumia mara ya kwanza.'),
    L(state, "So buy it now and use it when the current one ends, or straight away if you need a longer or faster bundle. Reply 8 to see the bundles and prices.",
      'Kwa hiyo nunua sasa uitumie kifurushi cha sasa kikiisha, au papo hapo kama unahitaji kifurushi kirefu zaidi au chenye kasi zaidi. Jibu 8 kuona vifurushi na bei.'));
}

async function otherPayHelp(chat, state) {
  return say(chat,
    L(state, "Bundles bought on the login page are paid with the M-Pesa prompt it sends to your phone. If you have a printed voucher, type its code in the voucher box instead.",
      'Vifurushi vinavyonunuliwa kwenye ukurasa wa kuingia vinalipiwa kwa ombi la M-Pesa linalotumwa kwa simu yako. Kama una vocha iliyochapishwa, andika code yake kwenye kisanduku cha vocha.'),
    L(state, "No M-Pesa? Someone else can pay for you: on the login page they enter their own number and approve it on their phone, and the code works on your device. Reply 26 for how.",
      'Huna M-Pesa? Mtu mwingine anaweza kukulipia: kwenye ukurasa wa kuingia anaweka nambari yake na kukubali kwenye simu yake, na code inafanya kazi kwenye kifaa chako. Jibu 26 kujua jinsi.'));
}

async function wifiNameHelp(chat, state) {
  const s = await hotspotSettings(chat.tenant_id);
  return say(chat, s.ssid
    ? L(state, `Connect to the Wi-Fi named "${s.ssid}". The login page opens by itself; if it doesn't, reply 22.`, `Unganisha kwenye Wi-Fi inayoitwa "${s.ssid}". Ukurasa wa kuingia unafunguka wenyewe; usipofunguka, jibu 22.`)
    : L(state, 'Connect to our Wi-Fi at the site. The login page opens by itself; if it does not, reply 22.', 'Unganisha kwenye Wi-Fi yetu mahali ulipo. Ukurasa wa kuingia unafunguka wenyewe; usipofunguka, jibu 22.'));
}

async function unusedHelp(chat, state) {
  const s = await hotspotSettings(chat.tenant_id);
  const d = Number(s.unused_expire_days) || null; const short = Number(s.unused_expire_short_days) || null;
  return say(chat,
    d || short
      ? L(state, `A bundle you bought and haven't used yet stays valid for ${d ? `${d} day${d === 1 ? '' : 's'}` : 'a while'}${short ? ` (${short} day${short === 1 ? '' : 's'} for bundles shorter than a day)` : ''}. After that it stops working, so use it before then.`,
        `Kifurushi ulichonunua na bado hujakitumia kinabaki halali kwa ${d ? `siku ${d}` : 'muda fulani'}${short ? ` (siku ${short} kwa vifurushi vya chini ya siku moja)` : ''}. Baada ya hapo hakifanyi kazi, kwa hiyo kitumie kabla ya hapo.`)
      : L(state, "A bundle you haven't used yet doesn't run out: its time starts when you first sign in.", 'Kifurushi ambacho bado hujakitumia hakiishi: muda wake unaanza unapoingia mara ya kwanza.'),
    L(state, "Lost the code? Paste your M-Pesa message here and I'll find it (or reply 3).", 'Umepoteza code? Bandika ujumbe wako wa M-Pesa hapa nitaipata (au jibu 3).'));
}

async function dataLimitHelp(chat, state) {
  const { rows } = await pool.query(
    "select title, data_cap_mb from plans where tenant_id=$1 and service='hotspot' and active and coalesce(visible, true) and data_cap_mb is not null order by price limit 8", [chat.tenant_id]).catch(() => ({ rows: [] }));
  return say(chat,
    rows.length
      ? L(state, `These bundles include a data amount, and end when it is used up, even if time is left: ${rows.map((p) => `${p.title} (${mb(Number(p.data_cap_mb) * 1048576)})`).join(', ')}. The others have no data limit.`,
        `Vifurushi hivi vina kiasi cha data, na vinaisha data ikiisha hata kama muda umebaki: ${rows.map((p) => `${p.title} (${mb(Number(p.data_cap_mb) * 1048576)})`).join(', ')}. Vingine havina kikomo cha data.`)
      : L(state, 'Our hotspot bundles have no data limit: only the time counts.', 'Vifurushi vyetu vya hotspot havina kikomo cha data: muda pekee ndio unahesabiwa.'),
    L(state, "If the internet is slow, reply 10. To check how much you have used, reply 27.", 'Kama intaneti ni ya polepole, jibu 10. Kuangalia umetumia kiasi gani, jibu 27.'));
}

const ABOUT_LOYALTY = /\b(loyalty|(?<!access )points?|pointi|rewards?|redeem|zawadi)\b/i;

/**
 * "Why don't I have points?" / "How many points do I have?": the loyalty programme, answered from the customer's own
 * number (the one given when the chat started, or asked for). Points are earned on hotspot bundles paid by M-Pesa and go
 * to the number that paid, so a purchase paid from someone else's phone, or a code bought with cash, earns nothing here.
 */
async function loyaltyHelp(chat, state, phoneText = null) {
  const { rows: [s] } = await pool.query('select enabled, kes_per_point, self_serve from loyalty_settings where tenant_id=$1', [chat.tenant_id])
    .catch(() => ({ rows: [] }));
  if (!s?.enabled) {
    return say(chat, L(state,
      "We don't run a loyalty points programme at the moment, so no number earns points yet. If that changes we'll let customers know.",
      'Kwa sasa hatuna mpango wa pointi za uaminifu, kwa hiyo hakuna nambari inayopata pointi. Ukianza tutawajulisha wateja.'));
  }
  const raw = phoneText ?? chatPhone(chat);
  const d = String(raw ?? '').replace(/[^0-9]/g, '');
  if (d.length < 9) {
    state.awaiting = 'loyalty_phone';
    return say(chat, L(state, 'Which phone number do you pay with by M-Pesa? I will check its points.', 'Unalipa kwa M-Pesa kutumia nambari gani? Nitaangalia pointi zake.'));
  }
  const ph = '254' + d.slice(-9);
  const shown = '0' + d.slice(-9);
  const rate = Math.max(1, Number(s.kes_per_point) || 10);
  const { rows: [a] } = await pool.query('select points, lifetime_points from loyalty_accounts where tenant_id=$1 and phone=$2', [chat.tenant_id, ph]).catch(() => ({ rows: [] }));
  const { rows: rewards } = await pool.query(
    'select r.points_cost, p.title from loyalty_rewards r join plans p on p.id = r.plan_id where r.tenant_id=$1 order by r.points_cost', [chat.tenant_id]).catch(() => ({ rows: [] }));
  const rewardList = rewards.length ? rewards.map((r) => `- ${r.title}: ${r.points_cost} points`).join('\n') : null;
  const howRedeem = s.self_serve
    ? L(state, "To use them: on the Wi-Fi login page tap 'My loyalty points', enter your number and the code we text you, then pick a reward.",
      "Kuzitumia: kwenye ukurasa wa kuingia Wi-Fi bonyeza 'My loyalty points', weka nambari yako na msimbo tutakaokutumia kwa SMS, kisha chagua zawadi.")
    : L(state, "To use them, type 'person' and our team will redeem a reward for you.", "Kuzitumia, andika 'person' na timu yetu itakupa zawadi.");
  const earnLine = L(state,
    `You earn 1 point for every KES ${rate} you pay for hotspot bundles by M-Pesa. The points go to the number the M-Pesa payment came from.`,
    `Unapata pointi 1 kwa kila KES ${rate} unayolipa kwa vifurushi vya hotspot kupitia M-Pesa. Pointi zinaenda kwa nambari iliyolipa M-Pesa.`);

  if (a && Number(a.points) > 0) {
    return say(chat,
      L(state, `${shown} has ${a.points} loyalty points.`, `Nambari ${shown} ina pointi ${a.points}.`),
      rewardList ? L(state, 'Rewards you can get:', 'Zawadi unazoweza kupata:') + '\n' + rewardList : null,
      howRedeem);
  }
  // No points: say why, from what the records show.
  const { rows: [buys] } = await pool.query(
    `select count(*)::int as n, max(received_at) as last from payments
      where tenant_id=$1 and status='applied' and voucher_id is not null
        and right(regexp_replace(coalesce(payer_phone, ''), '[^0-9]', '', 'g'), 9) = $2`, [chat.tenant_id, d.slice(-9)]).catch(() => ({ rows: [] }));
  if (a && Number(a.lifetime_points) > 0) {
    return say(chat,
      L(state, `${shown} has 0 points right now: the ${a.lifetime_points} points it earned have been used on rewards.`,
        `Nambari ${shown} haina pointi sasa: pointi ${a.lifetime_points} ilizopata zimetumika kwa zawadi.`),
      earnLine, L(state, 'Your next bundles will start earning again.', 'Vifurushi vyako vijavyo vitaanza kupata pointi tena.'));
  }
  if (!buys?.n) {
    return say(chat,
      L(state, `I can't see any hotspot bundle paid by M-Pesa from ${shown}, which is why it has no points.`,
        `Sioni kifurushi chochote cha hotspot kilicholipwa kwa M-Pesa kutoka ${shown}, ndiyo maana haina pointi.`),
      earnLine,
      L(state, 'If someone else paid for you, or you used a code bought with cash or from an agent, the points went to that other number or were not earned. Pay with your own M-Pesa number next time and the points come to you.',
        'Kama mtu mwingine alikulipia, au ulitumia msimbo ulionunuliwa kwa pesa taslimu au kwa wakala, pointi zilienda kwa nambari hiyo au hazikupatikana. Lipa kwa nambari yako ya M-Pesa wakati ujao na pointi zitakuja kwako.'),
      L(state, "If you paid from a different number, type it here and I'll check that one.", 'Kama ulilipa kwa nambari nyingine, iandike hapa nitaiangalia.'));
  }
  state.awaiting = 'loyalty_phone';
  return say(chat,
    L(state, `${shown} has paid for hotspot bundles, but has not earned points yet.`, `${shown} imelipia vifurushi vya hotspot, lakini bado haijapata pointi.`),
    earnLine,
    L(state, `Points only count from when our loyalty programme started, and a bundle under KES ${rate} earns none. Your next bundles will earn points. If you think points are missing, type 'person' and our team will check.`,
      `Pointi zinahesabiwa tangu mpango wetu wa pointi ulipoanza, na kifurushi cha chini ya KES ${rate} hakipati pointi. Vifurushi vyako vijavyo vitapata pointi. Ukiona pointi zimepotea, andika 'person' na timu yetu itaangalia.`));
}

async function converse(chat, state, text) {
  const m = readMpesa(text);
  // A pasted M-Pesa message is in English whatever the customer speaks, so it does not change the language.
  if (!m.codes.length && /[a-z]{3,}/i.test(text)) state.sw = SWAHILI.test(text);
  // A signed-in customer: their own menu and actions first. An answer to a question the general assistant asked (what is the fault?) still goes to it.
  // A step it is in the middle of (a password, a Wi-Fi name) goes first: a password can look like an M-Pesa code.
  if (chat.subscriber_id && (state.portal || (!m.codes.length && (!state.awaiting || /^\s*\d{1,2}[.)]?\s*$/.test(text) || WANTS_MENU.test(text))))) {
    if (/^\s*\d{1,2}[.)]?\s*$/.test(text) || WANTS_MENU.test(text)) state.awaiting = null;
    if (await portalConverse(chat, state, text)) return;
  }
  const menu = chat.subscriber_id ? PORTAL_MENU : MENU;
  const pick = /^\s*(2[0-8]|1[0-9]|[0-9])[.)]?\s*$/.exec(text);
  if (pick) { state.awaiting = null; return reconnectOption(chat, state, Number(pick[1])); }
  // A pasted M-Pesa message is the expected answer to the wrong-payment question; to any other open question it is a payment to look up.
  if (state.awaiting && !WANTS_PERSON.test(text) && !WANTS_MENU.test(text) && (!m.codes.length || state.awaiting === 'wrong_payment') && await answerAwaiting(chat, state, text)) return;
  state.awaiting = null;
  if (!m.codes.length && await quickAnswer(chat, state, text)) return;
  if (!m.codes.length && !WANTS_PERSON.test(text)) {
    if (ABOUT_LOYALTY.test(text)) return loyaltyHelp(chat, state);
    if (ABOUT_ENDED_EARLY.test(text)) return bundleHelp(chat, state, 'early');
    if (ABOUT_TIME_LEFT.test(text)) return bundleHelp(chat, state, 'left');
    if (ABOUT_PAUSE.test(text)) return pauseHelp(chat, state);
    if (ABOUT_SIGNED_OUT.test(text)) return signedOutHelp(chat, state);
    if (ABOUT_WALLET.test(text)) return walletHelp(chat, state);
    if (ABOUT_ADD_TIME.test(text) && !chat.subscriber_id) return addTimeHelp(chat, state);
    if (ABOUT_OTHER_PAY.test(text)) return otherPayHelp(chat, state);
    if (ABOUT_WIFI_NAME.test(text)) return wifiNameHelp(chat, state);
    if (ABOUT_UNUSED.test(text)) return unusedHelp(chat, state);
    if (ABOUT_DATA_LIMIT.test(text)) return dataLimitHelp(chat, state);
    if (ABOUT_TV.test(text) && ABOUT_LOST.test(text)) return reconnectOption(chat, state, 23);
    if (ABOUT_EXTRA_ROUTER.test(text) && /\b(router|wi-?fi|wifi|network|signal|mtandao|reach|fiki)\b/i.test(text)) return reconnectOption(chat, state, 25);
    if (ABOUT_CODE_BAD.test(text)) return reconnectOption(chat, state, 24);
    if (ABOUT_SOMEONE_ELSE.test(text)) return reconnectOption(chat, state, 26);
    if (ABOUT_HOW_TO_PAY_STEPS.test(text)) return reconnectOption(chat, state, 9);
    if (ABOUT_CONNECT_WIFI.test(text) && !chat.subscriber_id) return reconnectOption(chat, state, 22);
    if (ABOUT_WRONG_PAY.test(text)) return reconnectOption(chat, state, 18);
    if (ABOUT_CANCEL.test(text)) return reconnectOption(chat, state, 20);
    if (ABOUT_MOVE.test(text)) return reconnectOption(chat, state, 17);
    if (ABOUT_WIFI_PASS.test(text)) return reconnectOption(chat, state, 19);
    if (ABOUT_CHANGE_PLAN.test(text)) return reconnectOption(chat, state, 16);
    if (ABOUT_NEW.test(text) && !chat.subscriber_id) return reconnectOption(chat, state, 14);
    if (ABOUT_FAULT.test(text) && chat.subscriber_id) return reconnectOption(chat, state, 15);
  }
  if (WANTS_MENU.test(text) && !m.codes.length) return say(chat, ...menu);
  if (!m.codes.length && chat.subscriber_id && (ABOUT_ACCOUNT.test(text) || ABOUT_CONNECTING.test(text)) && await accountHelp(chat, state)) return;
  if (!m.codes.length && ABOUT_CONNECTING.test(text)) {
    const known = await siteProblem(chat.tenant_id, await chatRouterId(chat));
    if (known) return say(chat, outageLine(known), "If it is still down after we say it is fixed, tell me and I'll bring in our team.");
  }
  if (WANTS_PERSON.test(text) && !m.codes.length) return handOff(chat, state, 'asked for a person');
  if (m.codes.length) return checkPayment(chat, state, m);
  if (ABOUT_HOW_TO_PAY.test(text)) return reconnectOption(chat, state, 9);
  if (ABOUT_PRICES.test(text) && !ABOUT_PAYING.test(text)) return reconnectOption(chat, state, 8);   // "I paid for a bundle" is about a payment
  if (ABOUT_SLOW.test(text)) return reconnectOption(chat, state, 10);
  if (ABOUT_CONTACT.test(text)) return reconnectOption(chat, state, 12);

  const phone = m.phone ?? (ABOUT_PAYING.test(text) ? chatPhone(chat) : null);
  if (phone) return checkPhone(chat, state, phone);
  if (ABOUT_ALREADY_PAID.test(text)) return reconnectOption(chat, state, 21);
  if (ABOUT_TV.test(text)) return reconnectOption(chat, state, 6);

  if (state.voucher && ABOUT_CONNECTING.test(text)) return checkVoucher(chat, state);

  if (ABOUT_HELP.test(text) && state.unclear < 2) {
    state.unclear += 1;
    return say(chat, L(state,
      "Of course, I'm here to help. Tell me in a few words what is happening (for example: \"I paid but have no internet\" or \"I can't connect to the Wi-Fi\"), or pick a number:",
      'Sawa, niko hapa kukusaidia. Niambie kwa maneno machache kinachoendelea (kwa mfano: "Nimelipa lakini sina intaneti" au "Siwezi kuunganisha Wi-Fi"), au chagua nambari:'), ...menu);
  }
  state.unclear += 1;
  if (state.unclear >= 3) return handOff(chat, state, 'the assistant could not tell what was needed');
  return say(chat,
    L(state, "Sorry, I didn't quite get that.", 'Samahani, sijaelewa vizuri.'),
    'I can check a payment for you. Please paste the M-Pesa confirmation message, or just the 10-character code at the start of it (for example SGH7K2L9QX).',
    "Or reply 'options' to see every way to reconnect, or type 'person' to talk to our team.");
}

async function checkPayment(chat, state, m) {
  state.lookups += 1;
  if (state.lookups > 8) return handOff(chat, state, 'a lot of payment lookups');

  const { rows: [p] } = await pool.query(
    `select p.amount, p.status, p.subscriber_id, p.voucher_id, p.provider_ref,
            v.code as voucher_code, v.status as voucher_status, v.expires_at as voucher_expires, pl.title as plan_title, pl.device_class,
            s.account_code, s.status as sub_status, s.expires_at as sub_expires
       from payments p
       left join vouchers v on v.id = p.voucher_id
       left join plans pl on pl.id = v.plan_id
       left join subscribers s on s.id = p.subscriber_id
      where p.tenant_id = $1 and upper(p.provider_ref) = any($2::text[])
      order by p.received_at desc limit 1`, [chat.tenant_id, m.codes]);

  // A pasted message that names an amount has to agree with the payment: a guessed code alone is not proof.
  const mismatch = p && m.amount != null && Math.abs(Number(p.amount) - m.amount) > 0.5;
  if (!p || mismatch) {
    state.notFound += 1;
    if (state.notFound >= 2) return handOff(chat, state, `could not find a payment for ${m.codes[0]}${m.amount != null ? ` (KES ${m.amount})` : ''}`);
    return say(chat,
      mismatch ? `I found a payment with that code, but the amount does not match what you pasted (KES ${m.amount}).`
        : `I can't find a payment with the code ${m.codes[0]} yet.`,
      'Payments can take a minute to show up. Please check the code and send the whole M-Pesa message again, or tell me the phone number you paid from.');
  }

  if (p.voucher_id) {
    if (isGone(p.voucher_status, p.voucher_expires)) {
      return say(chat,
        `Your payment of ${money(p.amount)} was received, and your code ${p.voucher_code} ran out${p.voucher_expires ? ` on ${when(p.voucher_expires)}` : ''}.`,
        'To get online again, buy a new package from the login page.');
    }
    state.voucher = p.voucher_id;
    await say(chat,
      `Found it: ${money(p.amount)} received${p.plan_title ? ` for ${p.plan_title}` : ''}. Your code is ${p.voucher_code}, `
        + `${p.voucher_expires ? `valid until ${when(p.voucher_expires)}` : 'and its time starts at your first login'}.`);
    // A TV or console package: say which device it went to. The chatting phone is not signed in on it, which would use up the TV's place.
    const { rows: devices } = await pool.query(
      'select label, mac::text as mac from voucher_devices where voucher_id=$1 and unbound_at is null order by added_at', [p.voucher_id]).catch(() => ({ rows: [] }));
    if (p.device_class === 'tv' || (state.tvLookup && devices.length)) {
      state.tvLookup = false;
      const named = devices.map((d) => `${d.label || L(state, 'a device without a name', 'kifaa kisicho na jina')} (${String(d.mac).toUpperCase().slice(-8)})`);
      if (named.length) {
        await say(chat, L(state,
          `This package is on: ${named.join(', ')}. It works on that device only, so it will not show on your phone.`,
          `Kifurushi hiki kiko kwenye: ${named.join(', ')}. Kinafanya kazi kwa kifaa hicho tu, ndiyo maana hakionekani kwenye simu yako.`),
        L(state,
          "If that is not your TV, type 'person' and our team will move it to the right one. The last characters in brackets are printed on the TV's network settings page.",
          "Kama hiyo si TV yako, andika 'person' na timu yetu itakihamishia TV sahihi. Herufi za mwisho kwenye mabano zinaonekana kwenye network settings za TV."));
      } else {
        await say(chat, L(state,
          'This TV package is not on any device yet. To put it on your TV: connect your phone to our Wi-Fi, open the login page, tap "Add TV / console", choose your TV from the list and enter this code. The TV then connects by itself.',
          'Kifurushi hiki cha TV bado hakijawekwa kwa kifaa chochote. Kukiweka kwenye TV yako: unganisha simu na Wi-Fi yetu, fungua ukurasa wa kuingia, gusa "Add TV / console", chagua TV yako kwenye orodha na uweke code hii. TV itaunganishwa yenyewe.'));
      }
      return say(chat, L(state, "Reply 'options' for more help, or 'person' for our team.", "Jibu 'options' kwa msaada zaidi, au 'person' kuongea na timu yetu."));
    }
    // The M-Pesa code proves the payment, so this phone is signed in on it straight away.
    const how = await signIn(chat, p.voucher_code);
    if (how === 'connected') await say(chat, connectedLine);
    else if (how === 'already') await say(chat, 'This phone is already online on your bundle.');
    else await say(chat, p.voucher_status === 'in_use' ? inUseAdvice() : 'To connect: open the login page, type the code in the voucher box and tap Connect.');
    return say(chat, "If it still won't connect, tell me and I'll check again. Reply 'options' to see every way to reconnect, or type 'person'.");
  }

  if (p.subscriber_id) {
    if (p.sub_status && !['active', 'grace'].includes(p.sub_status)) {
      return handOff(chat, state, `payment ${p.provider_ref} was applied to account ${p.account_code} but the account shows ${p.sub_status}`);
    }
    return say(chat,
      `Found it: ${money(p.amount)} received and applied to account ${p.account_code}${p.sub_expires ? `, active until ${when(p.sub_expires)}` : ''}.`,
      'If you still have no internet, switch your router off for 30 seconds and back on, then wait a few minutes for it to connect.',
      "If it doesn't come back, tell me and type 'person'.");
  }

  await say(chat, `I can see your payment of ${money(p.amount)} (${p.provider_ref}), but it has not been linked to a package yet.`);
  return handOff(chat, state, `payment ${p.provider_ref} of ${money(p.amount)} was received but is not linked to a voucher or an account`);
}

const inUseAdvice = () =>
  'This code is already in use. If you are on the same phone, turn Wi-Fi off and on, then reopen the login page. '
  + 'If it still asks for a code, turn off "Private Wi-Fi address" (or "Random MAC") for this network in your Wi-Fi settings and try again.';

/** They said it still does not work after being given a code. */
async function checkVoucher(chat, state) {
  const { rows: [v] } = await pool.query('select code, status, expires_at from vouchers where id=$1 and tenant_id=$2', [state.voucher, chat.tenant_id]);
  if (!v) return handOff(chat, state, 'the code that was given can no longer be found');
  if (isGone(v.status, v.expires_at)) {
    return say(chat, `Your code ${v.code} has run out${v.expires_at ? ` (${when(v.expires_at)})` : ''}.`, 'To get online again, buy a new package from the login page.');
  }
  state.stuck += 1;
  if (state.stuck >= 2) return handOff(chat, state, `has code ${v.code} (${v.status}) but still cannot connect`);
  return say(chat,
    v.status === 'in_use' ? inUseAdvice()
      : `Your code ${v.code} has not been used yet. Open the login page, type it in the voucher box and tap Connect.`,
    "If that doesn't work, tell me and I'll bring in our team.");
}

/** Only a phone number: the code goes to that phone by SMS, never onto the screen. */
async function checkPhone(chat, state, phone) {
  const l9 = last9(phone);
  if (l9.length !== 9) {
    state.unclear += 1;
    return say(chat, 'I need the M-Pesa code, or the phone number you paid from. Please paste the confirmation message.');
  }
  const { rows: [r] } = await pool.query(
    `select p.amount, p.payer_phone, v.id as voucher_id, v.code, v.status, v.expires_at, pl.title as plan_title
       from payments p
       join vouchers v on v.id = p.voucher_id
       left join plans pl on pl.id = v.plan_id
      where p.tenant_id = $1 and p.status = 'applied'
        and right(regexp_replace(coalesce(p.payer_phone, ''), '[^0-9]', '', 'g'), 9) = $2
        and p.received_at > now() - interval '3 days'
      order by p.received_at desc limit 1`, [chat.tenant_id, l9]);

  if (r) {
    if (isGone(r.status, r.expires_at)) {
      return say(chat, `That phone's last payment (${money(r.amount)}) has run out.`, 'To get online again, buy a new package from the login page.');
    }
    state.voucher = r.voucher_id;
    if (state.resentAt && Date.now() - new Date(state.resentAt).getTime() < 10 * 60000) {
      return say(chat, `I sent your code by SMS to ${masked(r.payer_phone)} a few minutes ago. SMS can be slow: please wait a little, and check your messages.`,
        "If it still doesn't arrive, type 'person'.");
    }
    const { rows: [t] } = await pool.query('select subdomain from tenants where id=$1', [chat.tenant_id]);
    const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();
    const link = t?.subdomain ? `https://${t.subdomain}.${root}/hotspot/login.html?code=${encodeURIComponent(r.code)}` : '';
    const sms = await import('./sms.js');
    try {
      await sms.send(chat.tenant_id, r.payer_phone, 'voucher', {
        code: r.code, expires: r.expires_at ? when(r.expires_at) : 'your first login', link, points_line: '',
      });
    } catch (e) {
      return handOff(chat, state, `could not resend the code by SMS to ${masked(r.payer_phone)}: ${e.message}`);
    }
    state.resentAt = new Date().toISOString();
    return say(chat,
      `I found your payment of ${money(r.amount)}${r.plan_title ? ` for ${r.plan_title}` : ''} and sent your code by SMS to ${masked(r.payer_phone)}.`,
      'For your safety I do not show it here when I only have a phone number. If you paste your M-Pesa message I can show it.');
  }

  // Nothing paid: was a payment prompt sent that never completed?
  const { rows: [k] } = await pool.query(
    `select status, result_desc, amount from stk_requests
      where (tenant_id = $1 or purpose->>'tenant_id' = $1::text)
        and right(regexp_replace(phone, '[^0-9]', '', 'g'), 9) = $2
        and created_at > now() - interval '45 minutes'
      order by created_at desc limit 1`, [chat.tenant_id, l9]);
  if (k?.status === 'pending') {
    return say(chat, 'A payment request was sent to that number a moment ago and is still waiting.', 'Check your phone for the M-Pesa prompt and enter your PIN.');
  }
  if (k && ['failed', 'timeout'].includes(k.status)) {
    return say(chat,
      `The payment request to that number did not go through${k.result_desc ? ` (${k.result_desc})` : ''}. No money was taken for it.`,
      'You can try again from the login page.');
  }
  if (k?.status === 'success') return handOff(chat, state, `the payment prompt to ${masked(phone)} succeeded but no voucher was issued`);

  state.notFound += 1;
  if (state.notFound >= 2) return handOff(chat, state, `could not find a recent payment from ${masked(phone)}`);
  return say(chat, "I can't find a recent payment from that number.", "Please paste the M-Pesa confirmation message you got, or just its 10-character code. Or reply 'options' to see every way to reconnect.");
}

const lastPromptSms = new Map();   // tenant:phone -> when, so one guest is not texted over and over

/**
 * A hotspot guest whose payment prompt never reached them, or whose M-Pesa balance was too low, gets one SMS saying so and that nothing was taken.
 * Not for a prompt they cancelled themselves. At most one per phone per half hour. Only while the assistant is switched on for the tenant.
 */
export async function failedPaymentSms(req, reason) {
  const p = req.purpose ?? {};
  if (!p.plan_id || (p.type && p.type !== 'platform_collect')) return;   // a hotspot purchase only
  const tenantId = p.tenant_id ?? req.tenant_id;
  if (!(await botEnabled(tenantId))) return;
  const r = String(reason ?? '');
  let why;
  if (/no response|cannot be reached|timeout/i.test(r)) why = " because the M-Pesa prompt did not reach you or was not answered";
  else if (/insufficient/i.test(r)) why = ' because the M-Pesa balance was too low';
  else return;
  const key = `${tenantId}:${last9(req.phone)}`;
  if (Date.now() - (lastPromptSms.get(key) ?? 0) < 30 * 60000) return;
  lastPromptSms.set(key, Date.now());
  const sms = await import('./sms.js');
  const org = await sms.orgVars(tenantId).catch(() => ({}));
  await sms.send(tenantId, req.phone, 'payment_failed', { company: org.company ?? '', amount: Number(req.amount), reason_line: why });
}

/**
 * A customer opened a ticket: urgent wording raises its priority, and an internal note carries what the system already knows (account, last payment,
 * whether the line is connected, any known problem at the site), so the technician does not start by asking for it.
 */
export async function triageTicket(tenantId, ticketId, subscriberId, text) {
  if (!(await botEnabled(tenantId))) return;
  if (/\b(no internet|offline|down|not working|cannot connect|can't connect|dead|disconnected)\b/i.test(String(text ?? ''))) {
    await pool.query("update tickets set priority='high' where id=$1 and tenant_id=$2 and priority='medium'", [ticketId, tenantId]);
  }
  const a = subscriberId ? await accountSnapshot(tenantId, subscriberId) : null;
  if (!a) return;
  const note = [
    `Auto-check: account ${a.account_code} is ${a.status}${a.expires_at ? ` until ${when(a.expires_at)}` : ''}.`,
    a.pay ? `Last payment ${money(a.pay.amount)} on ${when(a.pay.received_at)} (${a.pay.status}).` : 'No payment on record.',
    a.online ? 'The line is connected on our side.' : 'The line is not connected on our side.',
    a.problem ? `Known problem at ${a.problem.site}${a.problem.cause ? `: ${a.problem.cause}` : ''}.` : 'No known problem at the site.',
  ].join(' ');
  await pool.query("insert into ticket_notes (tenant_id, ticket_id, author, body, internal) values ($1,$2,'Assistant',$3,true)", [tenantId, ticketId, note]);
}
