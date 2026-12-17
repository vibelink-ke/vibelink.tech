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

async function say(chat, ...lines) {
  for (const body of lines.filter(Boolean)) {
    await pool.query("insert into chat_messages (tenant_id, chat_id, sender, body) values ($1,$2,'bot',$3)", [chat.tenant_id, chat.id, body]);
  }
}

/** Stop answering and get a person: the visitor is told, and sales is alerted the way it is for a chat nobody is online for. */
async function handOff(chat, state, why) {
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
export async function botStart(chat) {
  if (!(await botEnabled(chat.tenant_id))) return;
  // A known problem at this guest's site is the first thing to say: it is very likely why they are here.
  const known = await siteProblem(chat.tenant_id, await chatRouterId(chat)).catch(() => null);
  if (known) await say(chat, outageLine(known));
  const first = String(chat.display_name ?? '').trim().split(/\s+/)[0];
  await say(chat,
    `Hi${first && !/^guest$/i.test(first) ? ` ${first}` : ''}, I'm the automated assistant.`,
    ...MENU,
    "Type 'person' at any time to talk to our team.");
}

/** A visitor message arrived. Does nothing once a person has the chat, or when the assistant is off. */
export async function botReply(chatId, text) {
  const { rows: [chat] } = await pool.query(
    'select * from live_chats where id=$1', [chatId]);
  if (!chat || chat.status !== 'waiting') return;
  if (!(await botEnabled(chat.tenant_id))) return;
  const state = { lookups: 0, notFound: 0, unclear: 0, stuck: 0, resentAt: null, voucher: null, handed: false, ...(chat.bot_state ?? {}) };
  if (state.handed) return;
  try {
    await converse(chat, state, String(text ?? ''));
  } finally {
    await pool.query('update live_chats set bot_state=$2 where id=$1', [chat.id, JSON.stringify(state)]);
  }
}

const WANTS_PERSON = /\b(person|human|agent|operator|someone|staff|representative|call me|mtu|msaada)\b/i;
const ABOUT_PAYING = /\b(paid|pay|payment|mpesa|m-pesa|code|voucher|nimelipa|sent)\b/i;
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
    + '20. Pause or cancel my service',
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
    'A TV or console can also share a bundle you have already paid for: once your phone is online, add it from "Add TV / console".'],
  7: ['Home internet: switch your router off for 30 seconds, then on, and wait about five minutes for it to connect.',
    "If it still has no internet, paste your M-Pesa message and I'll check your payment, or type 'person'."],
};

const WANTS_MENU = /\b(options?|menu|reconnect|reconnecting|already paid|paid already)\b/i;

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

async function reconnectOption(chat, state, n) {
  if (n === 13 || n === 0) return handOff(chat, state, 'asked for a person');
  if (n >= 14) return homeOption(chat, state, n);
  if (n >= 8) {
    if (n === 8) await packagesHelp(chat);
    else if (n === 9) await payHelp(chat);
    else if (n === 10) await slowHelp(chat, state);
    else if (n === 11) { if (!(await accountOption(chat, state))) return; }
    else await contactHelp(chat);
    return say(chat, "Reply with another number, 'options' for the list, or 'person' for our team.");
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
async function payAccount(tenantId, paybill, account) {
  try {
    const { rows: own } = await pool.query("select shortcode from tenant_payment_config where tenant_id=$1 and scope='tenant' and shortcode is not null", [tenantId]);
    if (!paybill || own.some((g) => String(g.shortcode).trim() === String(paybill).trim())) return account;
    const { rows: [t] } = await pool.query('select subdomain from tenants where id=$1', [tenantId]);
    return t?.subdomain ? `${t.subdomain}-${account}` : account;
  } catch { return account; }
}

/** Option 9: how to pay, with this customer's own account number when they are signed in. */
async function payHelp(chat) {
  const sms = await import('./sms.js');
  const org = await sms.orgVars(chat.tenant_id, await chatRouterId(chat).catch(() => null)).catch(() => ({}));
  const lines = ['Wi-Fi hotspot: pick a package on the login page and enter your phone number. An M-Pesa prompt comes to your phone: enter your PIN and you are connected.'];
  if (org.paybillPppoe) {
    let acct = 'your account number';
    if (chat.subscriber_id) {
      const { rows: [s] } = await pool.query('select account_code from subscribers where id=$1 and tenant_id=$2', [chat.subscriber_id, chat.tenant_id]);
      if (s?.account_code) acct = await payAccount(chat.tenant_id, org.paybillPppoe, `${org.accountPrefix ?? ''}${s.account_code}`);
    }
    lines.push(`Home internet: M-Pesa → Lipa na M-Pesa → Pay Bill. Business number ${org.paybillPppoe}, account number ${acct}. Your service reconnects within a minute or two of paying.`);
  }
  if (org.portal) lines.push(`You can also pay from your customer portal: ${org.portal}`);
  return say(chat, ...lines);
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
const ABOUT_DEVICES = /\b(how many devices|how many phones|share (the|my) (bundle|code)|more than one (phone|device))\b/i;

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

async function converse(chat, state, text) {
  const m = readMpesa(text);
  const pick = /^\s*(1[0-9]|20|[0-9])[.)]?\s*$/.exec(text);
  if (pick) { state.awaiting = null; return reconnectOption(chat, state, Number(pick[1])); }
  // A pasted M-Pesa message is the expected answer to the wrong-payment question; to any other open question it is a payment to look up.
  if (state.awaiting && !WANTS_PERSON.test(text) && !WANTS_MENU.test(text) && (!m.codes.length || state.awaiting === 'wrong_payment') && await answerAwaiting(chat, state, text)) return;
  state.awaiting = null;
  if (!m.codes.length && await quickAnswer(chat, state, text)) return;
  if (!m.codes.length && !WANTS_PERSON.test(text)) {
    if (ABOUT_WRONG_PAY.test(text)) return reconnectOption(chat, state, 18);
    if (ABOUT_CANCEL.test(text)) return reconnectOption(chat, state, 20);
    if (ABOUT_MOVE.test(text)) return reconnectOption(chat, state, 17);
    if (ABOUT_WIFI_PASS.test(text)) return reconnectOption(chat, state, 19);
    if (ABOUT_CHANGE_PLAN.test(text)) return reconnectOption(chat, state, 16);
    if (ABOUT_NEW.test(text) && !chat.subscriber_id) return reconnectOption(chat, state, 14);
    if (ABOUT_FAULT.test(text) && chat.subscriber_id) return reconnectOption(chat, state, 15);
  }
  if (WANTS_MENU.test(text) && !m.codes.length) return say(chat, ...MENU);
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

  if (state.voucher && ABOUT_CONNECTING.test(text)) return checkVoucher(chat, state);

  state.unclear += 1;
  if (state.unclear >= 3) return handOff(chat, state, 'the assistant could not tell what was needed');
  return say(chat,
    'I can check a payment for you. Please paste the M-Pesa confirmation message, or just the 10-character code at the start of it (for example SGH7K2L9QX).',
    "Or reply 'options' to see every way to reconnect, or type 'person' to talk to our team.");
}

async function checkPayment(chat, state, m) {
  state.lookups += 1;
  if (state.lookups > 8) return handOff(chat, state, 'a lot of payment lookups');

  const { rows: [p] } = await pool.query(
    `select p.amount, p.status, p.subscriber_id, p.voucher_id, p.provider_ref,
            v.code as voucher_code, v.status as voucher_status, v.expires_at as voucher_expires, pl.title as plan_title,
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
