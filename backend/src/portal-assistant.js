/**
 * The assistant for a customer who is signed in (the chat opened from their customer portal, or a WhatsApp number that matched their account).
 *
 * The hotspot visitor's assistant (chatbot.js) is about getting a phone online after paying. A signed-in customer already is who they say they
 * are, so this one does things for them: shows their account, opens and tracks support tickets, changes their package (as a request staff
 * approve, the same as the portal's "Change package"), changes their Wi-Fi and their portal password, and lists their payments and invoices.
 *
 * Passwords typed here are checked and then blanked out of the conversation, so they are never left in Live support's transcript.
 * Like the rest of the assistant it is rules, not a language model: it only says what the database says.
 */
import { pool } from './db.js';
import { fmtNairobi } from './nairobi-time.js';
import { say, handOff, reconnectOption, payAccount } from './chatbot.js';

const money = (n) => `KES ${Number(n).toLocaleString('en-KE', { maximumFractionDigits: 2 })}`;
const day = (d) => fmtNairobi(d, { dateStyle: 'medium' });
const when = (d) => fmtNairobi(d, { dateStyle: 'medium', timeStyle: 'short' });
const speed = (kbps) => (kbps ? `${Math.round(kbps / 100) / 10} Mbps` : null);
const LOCK = '🔒 ';   // a bot message starting with this makes the chat box hide what is typed next

export const PORTAL_MENU = [
  'What would you like to do? Reply with a number:\n'
    + '1. My account: package, expiry and balance\n'
    + '2. Pay or renew\n'
    + '3. Report a problem (opens a support ticket)\n'
    + '4. My tickets: see progress or add a message\n'
    + '5. Change my package\n'
    + '6. Change my Wi-Fi name or password\n'
    + '7. Change my portal sign-in password\n'
    + '8. My recent payments and invoices\n'
    + '9. Internet is slow or keeps dropping\n'
    + '10. I am moving house\n'
    + '11. Pause or cancel my service\n'
    + '12. Talk to a person',
  "Or just tell me what you need, for example \"change my wifi password\" or \"where is my ticket\". Type 'menu' to see this list again.",
];

async function me(chat) {
  const { rows: [s] } = await pool.query(
    `select s.id, s.name, s.account_code, s.status, s.expires_at, s.router_id, s.category, s.plan_id, s.portal_password_hash,
            p.title as plan_title, coalesce(s.custom_price, p.price) as price, p.rate_down
       from subscribers s left join plans p on p.id = s.plan_id where s.id=$1 and s.tenant_id=$2`, [chat.subscriber_id, chat.tenant_id]);
  return s ?? null;
}

/** The wallet less what is already due: the same "balance" the portal shows. */
async function balance(tenantId, accountCode) {
  const { rows: [w] } = await pool.query(
    `select coalesce((select balance from account_wallets where tenant_id=$1 and account_code=$2), 0)
          - coalesce((select sum(i.amount - i.paid) from invoices i join subscribers s on s.id = i.subscriber_id
                       where i.tenant_id=$1 and s.account_code=$2 and i.status in ('open','partial') and i.due_date <= current_date), 0) as net`,
    [tenantId, accountCode]).catch(() => ({ rows: [] }));
  return w ? Number(w.net) : null;
}

/** The message the customer just sent, blanked out: used after they type a password. */
const hideLast = (chat) => pool.query(
  `update chat_messages set body='•••••• (hidden)'
    where id = (select max(id) from chat_messages where chat_id=$1 and sender='visitor')`, [chat.id]).catch(() => {});

/** Said when a signed-in customer opens the chat. */
export async function portalStart(chat, greeting) {
  const s = await me(chat);
  if (!s) return false;
  const first = String(s.name ?? chat.display_name ?? '').trim().split(/\s+/)[0];
  const net = await balance(chat.tenant_id, s.account_code);
  const lines = [`Hi${first ? ` ${first}` : ''}, I'm the automated assistant. I can see your account ${s.account_code}${s.plan_title ? ` (${s.plan_title})` : ''}: ${s.status}${s.expires_at ? `, until ${when(s.expires_at)}` : ''}${net ? `, balance ${money(net)}` : ''}.`];
  if (greeting) lines.unshift(greeting);
  await say(chat, ...lines, ...PORTAL_MENU);
  return true;
}

const ABOUT_TICKETS = /\b(tickets?|my (request|complaint|report)s?|complaint|progress|follow ?-?up|any update|update on|technician|fundi)\b/i;
const NEW_PROBLEM = /\b(report|new (problem|issue|ticket)|open a ticket|no internet|not working|red light|los|fault|down|haifanyi)\b/i;
const TICKET_NO = /\bTK-?([0-9a-f]{6})\b/i;
const WIFI = /\b(wi-?fi|wifi|ssid|network name|router password)\b/i;
const PORTAL_PASS = /\b(password|passcode|pin|nenosiri)\b/i;
const PACKAGE = /\b(package|plan|bundle|upgrade|downgrade|speed|mbps|kifurushi)\b/i;
const CHANGE = /\b(change|switch|move|upgrade|downgrade|higher|faster|lower|cheaper|badilisha)\b/i;
const HISTORY = /\b(payments?|receipts?|invoices?|statement|history|transactions?|malipo)\b/i;
const ACCOUNT = /\b(balance|expiry|expire|expires|expiring|when does|my account|status|deni|salio)\b/i;
const PAY = /\b(pay|renew|lipa|kulipa|paybill)\b/i;
const MENU_WORD = /^\s*(menu|options?|help|start|back|chaguo)\s*$/i;

/**
 * A signed-in customer's message. Returns true when it answered; false leaves it to the general assistant (a pasted M-Pesa message,
 * an outage question, the common questions it already knows).
 */
export async function portalConverse(chat, state, text) {
  const t = String(text ?? '').trim();
  if (!t) return true;
  if (/^(cancel|stop|never ?mind|acha)$/i.test(t) && state.portal) {
    state.portal = null;
    await say(chat, "OK, I've stopped that.", ...PORTAL_MENU);
    return true;
  }
  if (state.portal && !MENU_WORD.test(t) && await answerStep(chat, state, t)) return true;
  state.portal = null;
  if (MENU_WORD.test(t)) { await say(chat, ...PORTAL_MENU); return true; }

  const n = /^\s*(\d{1,2})[.)]?\s*$/.exec(t);
  if (n) return option(chat, state, Number(n[1]));

  const tk = TICKET_NO.exec(t);
  if (tk) return showTicket(chat, state, `TK-${tk[1]}`);
  if (WIFI.test(t) && /\b(change|new|set|forgot|badilisha|password|name|jina)\b/i.test(t)) return option(chat, state, 6);
  if (PORTAL_PASS.test(t) && /\b(change|new|reset|forgot|badilisha)\b/i.test(t)) return option(chat, state, 7);
  if (PACKAGE.test(t) && CHANGE.test(t)) return option(chat, state, 5);
  if (ABOUT_TICKETS.test(t) && !NEW_PROBLEM.test(t)) return option(chat, state, 4);
  if (/\b(open|raise|create|new)\b.*\bticket\b|\breport\b/i.test(t)) return option(chat, state, 3);
  if (HISTORY.test(t)) return option(chat, state, 8);
  if (ACCOUNT.test(t)) return option(chat, state, 1);
  if (PAY.test(t) && !/\b(paid|nimelipa|nimelipia)\b/i.test(t)) return option(chat, state, 2);
  return false;
}

async function option(chat, state, n) {
  const s = await me(chat);
  if (!s) return false;
  switch (n) {
    case 1: return account(chat, s);
    case 2: return pay(chat, s);
    case 3: await reconnectOption(chat, state, 15); return true;   // asks what is wrong, then opens the ticket
    case 4: return tickets(chat, state);
    case 5: return packages(chat, state, s);
    case 6: return wifiStart(chat, state);
    case 7: return passwordStart(chat, state, s);
    case 8: return history(chat, s);
    case 9: await reconnectOption(chat, state, 10); return true;
    case 10: await reconnectOption(chat, state, 17); return true;
    case 11: await reconnectOption(chat, state, 20); return true;
    case 12: await handOff(chat, state, `${s.account_code} asked for a person from the portal chat`); return true;
    default: await say(chat, ...PORTAL_MENU); return true;
  }
}

async function account(chat, s) {
  const net = await balance(chat.tenant_id, s.account_code);
  const lines = [
    `Account ${s.account_code}\n`
      + `Package: ${s.plan_title ?? 'none'}${s.price != null ? ` (${money(s.price)})` : ''}${speed(s.rate_down) ? `, up to ${speed(s.rate_down)}` : ''}\n`
      + `Status: ${s.status}\n`
      + (s.expires_at ? `Paid until: ${when(s.expires_at)}\n` : '')
      + (net != null ? `Balance: ${money(net)}${net < 0 ? ' (owed)' : ''}` : ''),
  ];
  if (['expired', 'suspended'].includes(s.status)) lines.push('Reply 2 to pay and get reconnected.');
  else if (s.expires_at && new Date(s.expires_at) - Date.now() < 3 * 86400000) lines.push('Your package ends soon. Reply 2 to renew.');
  await say(chat, ...lines);
  return true;
}

async function pay(chat, s) {
  const sms = await import('./sms.js');
  const org = await sms.orgVars(chat.tenant_id, s.router_id).catch(() => ({}));
  const net = await balance(chat.tenant_id, s.account_code);
  const owed = net != null && net < 0 ? -net : null;
  const amount = owed ?? (net != null && s.price != null ? Math.max(0, Number(s.price) - net) : s.price);
  const lines = [`To renew ${s.plan_title ?? 'your package'}${amount ? `, pay ${money(amount)}` : ''}${net > 0 ? ` (your ${money(net)} balance is already taken off)` : ''}.`];
  lines.push('Quickest: tap "Pay now" on this page. An M-Pesa prompt comes to your phone; enter your PIN and you are reconnected within a minute.');
  if (org.paybillPppoe) {
    const acct = await payAccount(chat.tenant_id, org.paybillPppoe, `${org.accountPrefix ?? ''}${s.account_code}`);
    lines.push(`Or pay from M-Pesa yourself: Lipa na M-Pesa > Pay Bill > business number ${org.paybillPppoe}, account ${acct}.`);
  }
  await say(chat, ...lines);
  return true;
}

// ── tickets ───────────────────────────────────────────
const STATUS = { open: 'open, waiting for our team', in_progress: 'being worked on', waiting: 'waiting for your reply', resolved: 'resolved', closed: 'closed' };

async function tickets(chat, state) {
  const { rows } = await pool.query(
    `select t.id, t.number, t.subject, t.status, t.created_at, t.updated_at, t.scheduled_at
       from tickets t where t.tenant_id=$1 and t.subscriber_id=$2
      order by (t.status in ('resolved','closed')), t.created_at desc limit 6`, [chat.tenant_id, chat.subscriber_id]);
  if (!rows.length) {
    await say(chat, "You don't have any support tickets. Reply 3 to report a problem and I'll open one.");
    return true;
  }
  const list = rows.map((r) => `• ${r.number}: ${r.subject}\n   ${STATUS[r.status] ?? r.status}, opened ${day(r.created_at)}${r.scheduled_at && !['resolved', 'closed'].includes(r.status) ? `, visit booked ${when(r.scheduled_at)}` : ''}`).join('\n');
  state.portal = { step: 'ticket_pick', ids: rows.map((r) => r.number) };
  await say(chat, `Your tickets:\n${list}`, rows.length === 1
    ? `Reply 1 (or ${rows[0].number}) to see it and add a message.`
    : 'Reply with a ticket number (1 for the first, 2 for the second…) to see what our team has said and add a message.');
  return true;
}

async function showTicket(chat, state, number) {
  const { rows: [t] } = await pool.query(
    `select id, number, subject, status, created_at, scheduled_at from tickets
      where tenant_id=$1 and subscriber_id=$2 and upper(number)=upper($3)`, [chat.tenant_id, chat.subscriber_id, number]);
  if (!t) { await say(chat, `I can't find ticket ${number} on your account. Reply 4 to see your tickets.`); return true; }
  const { rows: notes } = await pool.query(
    `select author, body, created_at from ticket_notes where ticket_id=$1 and tenant_id=$2 and not internal
      order by created_at desc limit 4`, [t.id, chat.tenant_id]);
  const said = notes.reverse().map((n) => `${day(n.created_at)}, ${n.author}: ${String(n.body).slice(0, 300)}`).join('\n');
  state.portal = { step: 'ticket_note', id: t.id, number: t.number, status: t.status };
  await say(chat,
    `${t.number}: ${t.subject}\nStatus: ${STATUS[t.status] ?? t.status}\nOpened: ${when(t.created_at)}`
      + (t.scheduled_at ? `\nTechnician visit: ${when(t.scheduled_at)}` : '')
      + (said ? `\n\nLatest:\n${said}` : ''),
    `Type a message to add to this ticket${['resolved', 'closed'].includes(t.status) ? ' (it reopens it)' : ''}, or 'menu' to go back.`);
  return true;
}

async function addTicketNote(chat, state, text) {
  const p = state.portal;
  const s = await me(chat);
  await pool.query('insert into ticket_notes (tenant_id, ticket_id, author, body, internal) values ($1,$2,$3,$4,false)',
    [chat.tenant_id, p.id, s?.name || chat.display_name || 'Customer', `From the customer (chat): ${text.slice(0, 1500)}`]);
  const reopen = ['resolved', 'closed'].includes(p.status);
  await pool.query(`update tickets set updated_at=now()${reopen ? ", status='open'" : ''} where id=$1 and tenant_id=$2`, [p.id, chat.tenant_id]);
  const { notifySales } = await import('./jobs.js');
  await notifySales(chat.tenant_id, `${s?.account_code ?? 'A customer'} ${reopen ? 'reopened' : 'added to'} ticket ${p.number}: ${text.slice(0, 120)}`,
    { url: '/support', title: `Ticket ${p.number}` }).catch(() => {});
  state.portal = null;
  await say(chat, `Added to ${p.number}${reopen ? ' and reopened it' : ''}. Our team has been told and will reply on the ticket. Reply 4 to check it later.`);
  return true;
}

// ── package ───────────────────────────────────────────
async function packages(chat, state, s) {
  const { rows: [pending] } = await pool.query(
    `select t.number, p.title from tickets t left join plans p on p.id = t.requested_plan_id
      where t.tenant_id=$1 and t.subscriber_id=$2 and t.requested_plan_id is not null and t.status not in ('resolved','closed')
      order by t.created_at desc limit 1`, [chat.tenant_id, chat.subscriber_id]).catch(() => ({ rows: [] }));
  if (pending) {
    await say(chat, `You already asked to move to ${pending.title ?? 'a new package'} (${pending.number}), and our team hasn't finished it yet. Reply ${pending.number} to see it or add a message.`);
    return true;
  }
  const kind = /^individual/i.test(s.category ?? '') ? 'ftth' : /^business/i.test(s.category ?? '') ? 'fttb' : '';
  const { rows } = await pool.query(
    `select id, title, price, rate_down from plans p
      where tenant_id=$1 and service='pppoe' and active and (p.audience = 'all' or $3 = '' or p.audience = $3)
        and (not exists (select 1 from plan_sites ps where ps.plan_id = p.id)
             or exists (select 1 from plan_sites ps where ps.plan_id = p.id and ps.router_id = $2))
      order by price limit 15`, [chat.tenant_id, s.router_id, kind]);
  const others = rows.filter((r) => r.id !== s.plan_id);
  if (!others.length) { await say(chat, "There's no other package I can offer on your line. Type 'person' to ask our team."); return true; }
  state.portal = { step: 'plan_pick', plans: others.map((r) => ({ id: r.id, title: r.title, price: Number(r.price) })) };
  await say(chat,
    `You are on ${s.plan_title ?? 'no package'}${s.price != null ? ` (${money(s.price)})` : ''}. You can move to:\n`
      + others.map((r, i) => `${i + 1}. ${r.title}: ${money(r.price)}${speed(r.rate_down) ? `, up to ${speed(r.rate_down)}` : ''}${Number(r.price) > Number(s.price ?? 0) ? ' (upgrade)' : ' (cheaper)'}`).join('\n'),
    'Reply with the number of the package you want.');
  return true;
}

async function planRequest(chat, state, plan) {
  const s = await me(chat);
  const { rows: [ok] } = await pool.query(
    "select 1 from plans where id=$1 and tenant_id=$2 and service='pppoe' and active", [plan.id, chat.tenant_id]);
  state.portal = null;
  if (!ok) { await say(chat, 'That package is no longer available. Reply 5 to see the list again.'); return true; }
  const { rows: [t] } = await pool.query(
    `insert into tickets (tenant_id, number, subject, subscriber_id, priority, source, requested_plan_id)
     values ($1, 'TK-' || substr(gen_random_uuid()::text,1,6), $2, $3, 'medium', 'chat', $4) returning id, number`,
    [chat.tenant_id, `Plan change request: ${s?.plan_title ?? 'current plan'} → ${plan.title}`, chat.subscriber_id, plan.id]);
  await pool.query('insert into ticket_notes (tenant_id, ticket_id, author, body, internal) values ($1,$2,$3,$4,false)',
    [chat.tenant_id, t.id, s?.name ?? 'Customer', `Requested switch to ${plan.title} (${money(plan.price)}) in the chat. Current: ${s?.plan_title ?? 'none'}.`]);
  const { notifySales } = await import('./jobs.js');
  await notifySales(chat.tenant_id, `${s?.account_code ?? 'A customer'} asked to change package to ${plan.title} (${t.number})`,
    { url: '/support', title: 'Package change request' }).catch(() => {});
  await say(chat, `Done: request ${t.number} to move you to ${plan.title}. Our team approves it, usually the same day, and any difference for the days you have left is worked out for you. Reply 4 any time to check on it.`);
  return true;
}

// ── Wi-Fi ─────────────────────────────────────────────
async function wifiStart(chat, state) {
  const { wifiTarget } = await import('./wifi.js');
  const target = await wifiTarget(chat.tenant_id, chat.subscriber_id).catch(() => null);
  if (!target) {
    await say(chat, "Your router can't be changed from here, so I'll open a ticket for our team to change it for you. Reply 3 and tell them the new Wi-Fi name you want, or type 'person'.");
    return true;
  }
  state.portal = { step: 'wifi_name', current: target.ssid ?? null };
  await say(chat, target.ssid
    ? `Your Wi-Fi is called "${target.ssid}". Type a new name, or 'same' to keep it and only change the password.`
    : 'Type the new Wi-Fi name (up to 32 letters or digits).');
  return true;
}

async function wifiSet(chat, state, password) {
  const p = state.portal;
  state.portal = null;
  await hideLast(chat);
  const { changeWifi } = await import('./wifi.js');
  try {
    await changeWifi(chat.tenant_id, chat.subscriber_id, { ssid: p.ssid, password }, 'the customer (chat)');
    await say(chat, `Done. Your Wi-Fi is now "${p.ssid}" with the new password. It takes a minute or two to apply; your devices will drop off and need the new password to join again.`);
  } catch (e) {
    await say(chat, e.status ? e.message : "Your router didn't answer just now, so nothing was changed. Try again in a few minutes, or reply 3 to ask our team.");
  }
  return true;
}

// ── portal password ───────────────────────────────────
async function passwordStart(chat, state, s) {
  if (!s.portal_password_hash) {
    await say(chat, "Your account has no portal password to change yet. Type 'person' and our team will set one up.");
    return true;
  }
  state.portal = { step: 'pass_current', tries: 0 };
  await say(chat, `${LOCK}This changes the password you sign in to this portal with (not your Wi-Fi). Type your current password. It is hidden from this chat once sent.`);
  return true;
}

async function passwordCurrent(chat, state, text) {
  await hideLast(chat);
  const s = await me(chat);
  const auth = await import('./auth.js');
  if (!s?.portal_password_hash || !(await auth.verifyPassword(text, s.portal_password_hash))) {
    state.portal.tries = (state.portal.tries ?? 0) + 1;
    if (state.portal.tries >= 3) {
      state.portal = null;
      await say(chat, "That's not right, and that was the third try, so I've stopped. If you have forgotten it, sign out and use \"Forgot password\" on the sign-in page.");
      return true;
    }
    await say(chat, `${LOCK}That password isn't right. Try again, or type 'cancel'.`);
    return true;
  }
  state.portal = { step: 'pass_new' };
  await say(chat, `${LOCK}Thanks. Now type your new password: 6 to 12 digits.`);
  return true;
}

async function passwordNew(chat, state, text) {
  await hideLast(chat);
  const next = text.replace(/\s+/g, '');
  if (!/^\d{6,12}$/.test(next)) {
    await say(chat, `${LOCK}The new password must be 6 to 12 digits, numbers only. Type it again, or 'cancel'.`);
    return true;
  }
  state.portal = null;
  const auth = await import('./auth.js');
  const secrets = await import('./secrets.js');
  await pool.query(
    `update subscribers set portal_password_hash=$2, portal_password_enc=$3
      where tenant_id=$4 and account_code = (select account_code from subscribers where id=$1)`,
    [chat.subscriber_id, await auth.hashPassword(next), secrets.configured() ? secrets.encrypt(next) : null, chat.tenant_id]);
  await pool.query(
    "insert into activity_log (tenant_id, subscriber_id, actor, action, detail) values ($1,$2,'the customer (chat)','Portal password changed','Changed in the portal chat')",
    [chat.tenant_id, chat.subscriber_id]).catch(() => {});
  await say(chat, 'Done. Use the new password the next time you sign in to the portal.');
  return true;
}

// ── payments ──────────────────────────────────────────
async function history(chat, s) {
  const { rows: pays } = await pool.query(
    `select amount, received_at, provider_ref, status from payments
      where tenant_id=$1 and subscriber_id=$2 order by received_at desc limit 5`, [chat.tenant_id, chat.subscriber_id]);
  const { rows: inv } = await pool.query(
    `select number, amount, paid, due_date, status from invoices
      where tenant_id=$1 and subscriber_id=$2 and status in ('open','partial') order by due_date limit 5`, [chat.tenant_id, chat.subscriber_id]);
  const lines = [];
  lines.push(pays.length
    ? `Your last payments:\n${pays.map((p) => `• ${money(p.amount)} on ${when(p.received_at)}${p.provider_ref ? `, ${p.provider_ref}` : ''}${p.status && p.status !== 'matched' ? ` (${p.status})` : ''}`).join('\n')}`
    : 'I have no payments on your account yet.');
  if (inv.length) lines.push(`Unpaid invoices:\n${inv.map((i) => `• ${i.number}: ${money(Number(i.amount) - Number(i.paid))} due ${day(i.due_date)}`).join('\n')}\nReply 2 to pay.`);
  else lines.push('You have no unpaid invoices.');
  lines.push('You can download receipts and invoices under Payments and Invoices on this page.');
  await say(chat, ...lines);
  return true;
}

/** The answer to the question the assistant just asked. Returns false when the message is not an answer to it (it is then read afresh). */
async function answerStep(chat, state, t) {
  const p = state.portal;
  switch (p.step) {
    case 'ticket_pick': {
      const n = /^\s*(\d{1,2})[.)]?\s*$/.exec(t);
      if (n && p.ids[Number(n[1]) - 1]) return showTicket(chat, state, p.ids[Number(n[1]) - 1]);
      const tk = TICKET_NO.exec(t);
      if (tk) return showTicket(chat, state, `TK-${tk[1]}`);
      return false;
    }
    case 'ticket_note':
      if (/^\s*\d{1,2}\s*$/.test(t) || TICKET_NO.test(t)) return false;
      return addTicketNote(chat, state, t);
    case 'plan_pick': {
      const n = /^\s*(\d{1,2})[.)]?\s*$/.exec(t);
      const plan = n ? p.plans[Number(n[1]) - 1] : p.plans.find((x) => x.title.toLowerCase() === t.toLowerCase());
      if (!plan) return false;
      const s = await me(chat);
      state.portal = { step: 'plan_confirm', plan };
      await say(chat, `Move from ${s?.plan_title ?? 'your package'} to ${plan.title} (${money(plan.price)})? Reply 'yes' to send the request, or 'no'.`);
      return true;
    }
    case 'plan_confirm':
      if (/^\s*(yes|y|yeah|yep|ok|okay|sure|confirm|ndio|ndiyo|sawa)\b/i.test(t)) return planRequest(chat, state, p.plan);
      if (/^\s*(no|n|nope|hapana|la)\b/i.test(t)) { state.portal = null; await say(chat, "OK, nothing was changed. Reply 5 to pick another package."); return true; }
      return false;
    case 'wifi_name': {
      const same = /^\s*(same|keep( it)?|hiyo hiyo)\s*$/i.test(t);
      const ssid = same ? p.current : t;
      if (!ssid || ssid.length > 32 || /[^\x20-\x7E]/.test(ssid)) {
        await say(chat, 'A Wi-Fi name must be 1 to 32 letters, digits or common symbols. Type it again, or \'cancel\'.');
        return true;
      }
      state.portal = { step: 'wifi_pass', ssid };
      await say(chat, `${LOCK}Now type the new Wi-Fi password for "${ssid}": 8 to 63 characters. It is hidden from this chat once sent.`);
      return true;
    }
    case 'wifi_pass':
      if (t.length < 8 || t.length > 63 || /[^\x20-\x7E]/.test(t)) {
        await hideLast(chat);
        await say(chat, `${LOCK}The Wi-Fi password must be 8 to 63 letters, digits or common symbols. Type it again, or 'cancel'.`);
        return true;
      }
      return wifiSet(chat, state, t);
    case 'pass_current': return passwordCurrent(chat, state, t);
    case 'pass_new': return passwordNew(chat, state, t);
    default:
      return false;
  }
}

