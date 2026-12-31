import axios from 'axios';
import crypto from 'node:crypto';
import express from 'express';
import { pool } from './db.js';
import { encrypt, decrypt } from './secrets.js';

/**
 * WhatsApp through Meta's own Cloud API: each ISP connects its own WhatsApp Business number, and the reminders, receipts
 * and vouchers that go out by SMS also go out on WhatsApp from that number. Customers' replies land in Live support,
 * where the assistant (if on) and staff answer them, and the answers go back on WhatsApp.
 *
 * Meta only lets a business start a conversation with an approved template, so every notice goes inside one template,
 * "vl_notice" ("Message from {{1}}: {{2}} …"), made on the ISP's account when it connects. Within 24 hours of the
 * customer writing in, plain messages are free and go out as they are.
 *
 * Two ways to connect:
 *   - "Connect WhatsApp": Meta's Embedded Signup popup, when the platform has a Meta app (META_APP_ID, META_APP_SECRET,
 *     META_WA_CONFIG_ID). Replies come to /webhooks/whatsapp, signed with the platform app's secret.
 *   - By hand: the ISP's own Meta app, phone number ID, WhatsApp Business account ID, a permanent token and the app
 *     secret. Replies come to /webhooks/whatsapp/<tenant>, signed with that app's secret.
 */

const GRAPH = 'https://graph.facebook.com/v21.0';
const http = axios.create({ baseURL: GRAPH, timeout: 25000 });
export const TEMPLATE = 'vl_notice';
const TEMPLATE_TEXT = 'Message from {{1}}:\n\n{{2}}\n\nReply to this message if you need help.';
const WINDOW_MS = 23.5 * 3600 * 1000;   // Meta's 24-hour window, with a margin

export const embeddedConfig = () => (process.env.META_APP_ID && process.env.META_APP_SECRET && process.env.META_WA_CONFIG_ID
  ? { appId: process.env.META_APP_ID, configId: process.env.META_WA_CONFIG_ID } : null);

const metaError = (e, fallback) => {
  const err = e?.response?.data?.error;
  const msg = err?.error_user_msg || err?.message || e?.message || fallback;
  return Object.assign(new Error(msg), { status: 400, metaCode: err?.code ?? null });
};

/** The tenant's connection with its secrets readable, or null. */
export async function getConfig(tenantId) {
  const { rows: [c] } = await pool.query('select * from whatsapp_cloud where tenant_id=$1', [tenantId]).catch(() => ({ rows: [] }));
  if (!c) return null;
  return { ...c, token: decrypt(c.access_token), secret: c.app_secret ? decrypt(c.app_secret) : null };
}

/** What the settings screen shows. Never includes a secret. */
export async function status(tenantId) {
  const c = await getConfig(tenantId);
  const base = (process.env.BASE_URL ?? '').replace(/\/+$/, '');
  return {
    embedded: embeddedConfig(),
    connected: !!c,
    enabled: !!c?.enabled,
    via: c?.connected_via ?? null,
    displayPhone: c?.display_phone ?? null,
    verifiedName: c?.verified_name ?? null,
    phoneNumberId: c?.phone_number_id ?? null,
    wabaId: c?.waba_id ?? null,
    templateStatus: c?.template_status ?? null,
    // Only needed when connected by hand: where the ISP's own Meta app sends replies.
    webhookUrl: c?.connected_via === 'manual' ? `${base}/webhooks/whatsapp/${tenantId}` : null,
    verifyToken: c?.connected_via === 'manual' ? c.verify_token : null,
  };
}

async function save(tenantId, f) {
  await pool.query(
    `insert into whatsapp_cloud (tenant_id, phone_number_id, waba_id, access_token, app_secret, display_phone, verified_name,
                                 verify_token, connected_via, enabled, template_status, updated_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,true,null,now())
     on conflict (tenant_id) do update set phone_number_id=excluded.phone_number_id, waba_id=excluded.waba_id,
       access_token=excluded.access_token, app_secret=excluded.app_secret, display_phone=excluded.display_phone,
       verified_name=excluded.verified_name, connected_via=excluded.connected_via, enabled=true, template_status=null, updated_at=now()`,
    [tenantId, f.phoneNumberId, f.wabaId, encrypt(f.token), f.appSecret ? encrypt(f.appSecret) : null, f.displayPhone, f.verifiedName,
      crypto.randomBytes(16).toString('hex'), f.via]);
}

async function numberDetails(phoneNumberId, token) {
  const { data } = await http.get(`/${encodeURIComponent(phoneNumberId)}`, {
    params: { fields: 'display_phone_number,verified_name' }, headers: { Authorization: `Bearer ${token}` },
  }).catch((e) => { throw metaError(e, 'Meta did not recognise that phone number ID with this token'); });
  return { displayPhone: data?.display_phone_number ?? null, verifiedName: data?.verified_name ?? null };
}

/** Lets our app receive this business account's messages. */
async function subscribe(wabaId, token) {
  await http.post(`/${encodeURIComponent(wabaId)}/subscribed_apps`, null, { headers: { Authorization: `Bearer ${token}` } })
    .catch((e) => { throw metaError(e, 'Meta would not subscribe the app to this WhatsApp Business account'); });
}

/** Connected through Meta's Embedded Signup popup: swap the one-time code for this business's token. */
export async function connectEmbedded(tenantId, { code, phoneNumberId, wabaId }) {
  const cfg = embeddedConfig();
  if (!cfg) throw Object.assign(new Error('Connect WhatsApp is not set up on this platform yet. Connect by hand below.'), { status: 400 });
  if (!code || !phoneNumberId || !wabaId) throw Object.assign(new Error('Meta did not finish the sign-up. Try again.'), { status: 400 });
  const { data } = await http.get('/oauth/access_token', {
    params: { client_id: cfg.appId, client_secret: process.env.META_APP_SECRET, code },
  }).catch((e) => { throw metaError(e, 'Meta did not accept the sign-up'); });
  const token = data?.access_token;
  if (!token) throw Object.assign(new Error('Meta did not return a token'), { status: 400 });
  await subscribe(wabaId, token);
  // A number fresh from Embedded Signup must be registered for the Cloud API, with a two-step PIN of its own.
  const pin = String(crypto.randomInt(100000, 1000000));
  await http.post(`/${encodeURIComponent(phoneNumberId)}/register`, { messaging_product: 'whatsapp', pin },
    { headers: { Authorization: `Bearer ${token}` } }).catch((e) => {
    // Already registered (e.g. connected before) is fine; anything else is not.
    if (!/already|registered/i.test(e?.response?.data?.error?.message ?? '')) throw metaError(e, 'Meta would not register the number');
  });
  const details = await numberDetails(phoneNumberId, token);
  await save(tenantId, { phoneNumberId, wabaId, token, appSecret: null, ...details, via: 'embedded' });
  await createTemplate(tenantId).catch((e) => console.error('whatsapp template:', e.message));
  return status(tenantId);
}

/** Connected by hand with the ISP's own Meta app. */
export async function connectManual(tenantId, { phoneNumberId, wabaId, accessToken, appSecret }) {
  const clean = (v) => String(v ?? '').trim();
  const f = { phoneNumberId: clean(phoneNumberId), wabaId: clean(wabaId), token: clean(accessToken), appSecret: clean(appSecret) };
  if (!f.phoneNumberId || !f.wabaId || !f.token || !f.appSecret)
    throw Object.assign(new Error('Fill in the phone number ID, WhatsApp Business account ID, access token and app secret.'), { status: 400 });
  const details = await numberDetails(f.phoneNumberId, f.token);
  await subscribe(f.wabaId, f.token);
  // A number added in the Meta app may not be switched on for the Cloud API yet. Registering it does that; one that
  // already is (or that has its own two-step PIN) answers with an error, which is fine to ignore.
  await http.post(`/${encodeURIComponent(f.phoneNumberId)}/register`, { messaging_product: 'whatsapp', pin: String(crypto.randomInt(100000, 1000000)) },
    { headers: { Authorization: `Bearer ${f.token}` } }).catch(() => {});
  await save(tenantId, { ...f, ...details, via: 'manual' });
  await createTemplate(tenantId).catch((e) => console.error('whatsapp template:', e.message));
  return status(tenantId);
}

export async function disconnect(tenantId) {
  await pool.query('delete from whatsapp_cloud where tenant_id=$1', [tenantId]);
}

export async function setEnabled(tenantId, on) {
  await pool.query('update whatsapp_cloud set enabled=$2, updated_at=now() where tenant_id=$1', [tenantId, !!on]);
}

/** Ask Meta to approve the notice template (or, if it was asked before, how it is getting on). */
export async function createTemplate(tenantId) {
  const c = await getConfig(tenantId);
  if (!c) throw Object.assign(new Error('Connect WhatsApp first'), { status: 400 });
  const headers = { Authorization: `Bearer ${c.token}` };
  try {
    await http.post(`/${encodeURIComponent(c.waba_id)}/message_templates`, {
      name: TEMPLATE, language: 'en', category: 'UTILITY',
      components: [{ type: 'BODY', text: TEMPLATE_TEXT, example: { body_text: [['Your ISP', 'Your internet expires tomorrow at 10:00. Pay to stay connected.']] } }],
    }, { headers });
  } catch (e) {
    // "Already exists" just means it was asked for before: read where it stands instead.
    if (!/exist|duplicate/i.test(e?.response?.data?.error?.error_user_msg ?? e?.response?.data?.error?.message ?? '')) throw metaError(e, 'Meta did not accept the template');
  }
  return refreshTemplate(tenantId);
}

export async function refreshTemplate(tenantId) {
  const c = await getConfig(tenantId);
  if (!c) return null;
  const { data } = await http.get(`/${encodeURIComponent(c.waba_id)}/message_templates`, {
    params: { name: TEMPLATE, fields: 'name,status,language' }, headers: { Authorization: `Bearer ${c.token}` },
  }).catch((e) => { throw metaError(e, 'Could not read the template from Meta'); });
  const t = (data?.data ?? []).find((x) => x.name === TEMPLATE && String(x.language).startsWith('en'));
  const st = t ? String(t.status).toUpperCase() : null;
  await pool.query('update whatsapp_cloud set template_status=$2 where tenant_id=$1', [tenantId, st]);
  return st;
}

// ── sending ─────────────────────────────────────────────────────────────────
// A template parameter may not hold line breaks, tabs or long runs of spaces.
const asParam = (s, max) => String(s ?? '').replace(/\s*\n+\s*/g, ' · ').replace(/[\t ]{2,}/g, ' ').trim().slice(0, max) || '-';

async function post(c, payload) {
  const { data } = await http.post(`/${encodeURIComponent(c.phone_number_id)}/messages`, { messaging_product: 'whatsapp', ...payload },
    { headers: { Authorization: `Bearer ${c.token}` } }).catch((e) => { throw metaError(e, 'WhatsApp did not accept the message'); });
  return data?.messages?.[0]?.id ?? null;
}
const sendText = (c, to, body) => post(c, { to, type: 'text', text: { body: String(body).slice(0, 4096), preview_url: true } });
const sendTemplate = (c, to, company, body) => post(c, {
  to, type: 'template',
  template: { name: TEMPLATE, language: { code: 'en' }, components: [{ type: 'body', parameters: [
    { type: 'text', text: asParam(company, 60) }, { type: 'text', text: asParam(body, 900) },
  ] }] },
});

async function inWindow(tenantId, phone) {
  const { rows: [r] } = await pool.query('select last_inbound_at from wa_contacts where tenant_id=$1 and phone=$2', [tenantId, phone]);
  return !!r && Date.now() - new Date(r.last_inbound_at).getTime() < WINDOW_MS;
}

async function logSend(tenantId, to, body, st, detail) {
  await pool.query('insert into sms_log (tenant_id, provider, phone, body, status, detail) values ($1,$2,$3,$4,$5,$6)',
    [tenantId, 'meta_whatsapp', to, body, st, String(detail ?? '').slice(0, 300)]).catch(() => {});
}

/**
 * A notice (reminder, receipt, voucher…) to a customer. Plain text inside the 24-hour window, the approved template
 * outside it. Returns false when WhatsApp Cloud is not connected, so the caller can fall back to Twilio.
 */
export async function sendNotice(tenantId, to, body) {
  const c = await getConfig(tenantId);
  if (!c || !c.enabled) return false;
  const phone = String(to).replace(/[^0-9]/g, '');
  try {
    if (await inWindow(tenantId, phone)) {
      const id = await sendText(c, phone, body);
      await logSend(tenantId, phone, body, 'sent', `text ${id ?? ''}`);
      return true;
    }
    if (c.template_status !== 'APPROVED') {
      await logSend(tenantId, phone, body, 'skipped', `template ${c.template_status ?? 'not requested'}: Meta has not approved it yet`);
      return true;
    }
    const { rows: [t] } = await pool.query('select name from tenants where id=$1', [tenantId]);
    const id = await sendTemplate(c, phone, c.verified_name || t?.name || 'Your ISP', body);
    await logSend(tenantId, phone, body, 'sent', `template ${id ?? ''}`);
  } catch (e) {
    await logSend(tenantId, phone, body, 'failed', e.message);
  }
  return true;
}

/** "Send a test" from settings: always the template, the way a reminder reaches someone who never wrote in. */
export async function sendTest(tenantId, to) {
  const c = await getConfig(tenantId);
  if (!c) throw Object.assign(new Error('Connect WhatsApp first'), { status: 400 });
  const phone = String(to ?? '').replace(/[^0-9]/g, '');
  if (phone.length < 9) throw Object.assign(new Error('Enter the number with its country code, e.g. 254712345678'), { status: 400 });
  if (await inWindow(tenantId, phone)) return sendText(c, phone, 'Test message: WhatsApp is connected.');
  const st = c.template_status === 'APPROVED' ? 'APPROVED' : await refreshTemplate(tenantId);
  if (st !== 'APPROVED') throw Object.assign(new Error(`Meta has not approved the message template yet (${st ?? 'not requested'}). Usually minutes, sometimes a day.`), { status: 409 });
  return sendTemplate(c, phone, c.verified_name || 'Your ISP', 'This is a test message. WhatsApp is connected.');
}

/**
 * A message posted in a WhatsApp conversation in Live support (by the assistant or by staff) goes back to the
 * customer on WhatsApp. Past the 24-hour window Meta refuses plain text, so it goes inside the template.
 */
export async function relayChatMessage(chatId, body) {
  const { rows: [chat] } = await pool.query("select tenant_id, visitor_ref, channel from live_chats where id=$1", [chatId]);
  if (!chat || chat.channel !== 'whatsapp') return;
  const c = await getConfig(chat.tenant_id);
  if (!c) return;
  try {
    await sendText(c, chat.visitor_ref, body);
  } catch (e) {
    if (e.metaCode === 131047 && c.template_status === 'APPROVED') {
      await sendTemplate(c, chat.visitor_ref, c.verified_name || 'Your ISP', body).catch((e2) => console.error('whatsapp relay:', e2.message));
    } else {
      console.error('whatsapp relay:', e.message);
    }
  }
}

// ── replies from customers ──────────────────────────────────────────────────
export const router = express.Router();

const signedBy = (req, secret) => {
  const sig = String(req.get('x-hub-signature-256') ?? '');
  if (!secret || !req.rawBody || !sig.startsWith('sha256=')) return false;
  const want = Buffer.from(`sha256=${crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex')}`);
  const got = Buffer.from(sig);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
};

// Meta checks the address once by asking for the challenge back.
router.get(['/', '/:tenantId'], async (req, res) => {
  const token = String(req.query['hub.verify_token'] ?? '');
  let expected = process.env.META_WA_VERIFY_TOKEN || null;
  if (req.params.tenantId) {
    const { rows: [c] } = await pool.query('select verify_token from whatsapp_cloud where tenant_id::text=$1', [req.params.tenantId]).catch(() => ({ rows: [] }));
    expected = c?.verify_token ?? null;
  }
  if (req.query['hub.mode'] === 'subscribe' && expected && token === expected) return res.status(200).type('text').send(String(req.query['hub.challenge'] ?? ''));
  res.sendStatus(403);
});

router.post(['/', '/:tenantId'], (req, res) => {
  res.sendStatus(200);   // answer at once; Meta retries anything slow
  receive(req).catch((e) => console.error('whatsapp webhook:', e.message));
});

async function receive(req) {
  // Which secret signed it: the ISP's own app for its own address, the platform's app for the shared one.
  let only = null;
  if (req.params.tenantId) {
    const c = await getConfig(req.params.tenantId).catch(() => null);
    if (!c || !signedBy(req, c.secret)) { console.error('whatsapp webhook: bad signature for', req.params.tenantId); return; }
    only = c.tenant_id;
  } else if (!signedBy(req, process.env.META_APP_SECRET)) {
    console.error('whatsapp webhook: bad signature');
    return;
  }
  for (const entry of req.body?.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const v = change.value ?? {};
      const phoneNumberId = v.metadata?.phone_number_id;
      if (!phoneNumberId) continue;
      const { rows: [cfg] } = await pool.query('select tenant_id from whatsapp_cloud where phone_number_id=$1', [phoneNumberId]);
      if (!cfg || (only && cfg.tenant_id !== only)) continue;
      const names = Object.fromEntries((v.contacts ?? []).map((x) => [x.wa_id, x.profile?.name]));
      for (const m of v.messages ?? []) await inbound(cfg.tenant_id, m, names[m.from]).catch((e) => console.error('whatsapp inbound:', e.message));
      for (const s of v.statuses ?? []) {
        if (s.status === 'failed') console.error('whatsapp: message to', s.recipient_id, 'failed:', s.errors?.[0]?.title ?? s.errors?.[0]?.message);
      }
    }
  }
}

const textOf = (m) => m.text?.body ?? m.button?.text ?? m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title
  ?? m.image?.caption ?? m.document?.caption ?? (m.type ? `[${m.type} sent on WhatsApp]` : '');

async function inbound(tenantId, m, name) {
  const phone = String(m.from ?? '').replace(/[^0-9]/g, '');
  const body = String(textOf(m)).trim().slice(0, 2000);
  if (!phone || !body) return;
  await pool.query(
    `insert into wa_contacts (tenant_id, phone, name, last_inbound_at) values ($1,$2,$3,now())
     on conflict (tenant_id, phone) do update set last_inbound_at=now(), name=coalesce(excluded.name, wa_contacts.name)`,
    [tenantId, phone, name ?? null]);

  // The same message delivered twice (Meta retries) is kept once.
  const { rowCount } = await pool.query('insert into wa_seen (id) values ($1) on conflict do nothing', [String(m.id ?? '')]);
  if (m.id && !rowCount) return;
  if (Math.random() < 0.02) pool.query("delete from wa_seen where at < now() - interval '3 days'").catch(() => {});

  let { rows: [chat] } = await pool.query(
    "select * from live_chats where tenant_id=$1 and channel='whatsapp' and visitor_ref=$2 and status <> 'closed' order by started_at desc limit 1",
    [tenantId, phone]);
  const isNew = !chat;
  if (isNew) {
    const { rows: [sub] } = await pool.query(
      "select id from subscribers where tenant_id=$1 and regexp_replace(coalesce(phone,''), '[^0-9]', '', 'g') in ($2, '0' || right($2, 9)) limit 1",
      [tenantId, phone]).catch(() => ({ rows: [] }));
    ({ rows: [chat] } = await pool.query(
      `insert into live_chats (tenant_id, visitor_ref, display_name, channel, token, subscriber_id, last_visitor_at)
       values ($1,$2,$3,'whatsapp',$4,$5,now()) returning *`,
      [tenantId, phone, name || `+${phone}`, crypto.randomBytes(16).toString('hex'), sub?.id ?? null]));
  }
  await pool.query("insert into chat_messages (tenant_id, chat_id, sender, body) values ($1,$2,'visitor',$3)", [tenantId, chat.id, body]);
  await pool.query('update live_chats set last_visitor_at=now() where id=$1', [chat.id]);

  const bot = await import('./chatbot.js');
  const botOn = await bot.botEnabled(tenantId).catch(() => false);
  if (isNew) {
    if (botOn) await bot.botStart(chat).catch((e) => console.error('chat bot:', e.message));
    else {
      const { notifySales } = await import('./jobs.js');
      await notifySales(tenantId, `${chat.display_name} wrote on WhatsApp: ${body.slice(0, 120)}`,
        { url: `/live-support?chat=${chat.id}`, title: 'New WhatsApp message' }).catch(() => {});
    }
  }
  // A bare hello opening the conversation is answered by the greeting alone.
  const justHello = isNew && /^(hi+|hello|hey|habari\w*|mambo|sasa|niaje|hujambo|good (morning|afternoon|evening))[\s!.,]*$/i.test(body);
  if (botOn && !justHello) await bot.botReply(chat.id, body).catch((e) => console.error('chat bot:', e.message));
}
