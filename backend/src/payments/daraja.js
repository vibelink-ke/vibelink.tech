import axios from 'axios';
import express from 'express';
import crypto from 'node:crypto';
import { config, configForRouter, platformCollectConfig, tenantByShortcode } from '../db.js';
import { applyPayment, accrueSettlement } from './apply.js';

const BASE = process.env.DARAJA_ENV === 'sandbox'
  ? 'https://sandbox.safaricom.co.ke' : 'https://api.safaricom.co.ke';

/**
 * Safaricom does not sign Daraja callbacks, so the only thing standing
 * between "a real payment happened" and "anyone on the internet POSTed a
 * fake one" is a secret baked into the callback URL itself. Without this,
 * /webhooks/daraja/confirm and /stk would credit any amount to any account,
 * or mint a hotspot voucher, for whoever asked.
 *
 * Fails closed, not open: if this is unset, the webhook endpoints reject
 * every request rather than accepting unsigned ones. That is "payments
 * stop working" — loud, immediately visible, fixed by setting one env var —
 * instead of "payments are free," which is silent and only found by
 * reading the ledger after the fact.
 */
const WEBHOOK_SECRET = process.env.DARAJA_WEBHOOK_SECRET;
if (!WEBHOOK_SECRET) {
  console.error('DARAJA_WEBHOOK_SECRET is not set — /webhooks/daraja/* will reject all '
    + 'requests until it is. Set it to a long random value, the same one on every deploy.');
}

const withSecret = (url) => WEBHOOK_SECRET ? `${url}?k=${WEBHOOK_SECRET}` : url;

function verifyWebhook(req, res, next) {
  const given = Buffer.from(String(req.query.k ?? ''));
  const expected = Buffer.from(WEBHOOK_SECRET ?? '');
  if (!WEBHOOK_SECRET || given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    // Distinct from applyPayment failures below: this is a request that never
    // proved it came from Safaricom at all. Before this existed, a forged
    // webhook and a real one that happened to fail downstream looked
    // identical in the logs — this line is what makes "someone tried to
    // forge a payment" a thing an operator can actually go find.
    console.error(`daraja webhook: rejected unsigned/invalid request to ${req.path} from ${req.ip}`);
    return res.status(401).end();
  }
  next();
}

// A token lasts about an hour, and Safaricom rate-limits the endpoint that makes one. One was being requested for every single payment, so under
// load that endpoint answered 429 and guests were told the gateway could not be reached. It is now kept until shortly before it runs out, and a
// burst of purchases at the same moment shares one request. `fresh` skips the kept one (the Test button wants to know the credentials work).
const tokenCache = new Map();
const tokenFlight = new Map();
async function token(cfg, { fresh = false } = {}) {
  const id = `${cfg.credentials.consumer_key}:${cfg.credentials.consumer_secret}`;
  const hit = tokenCache.get(id);
  if (!fresh && hit && hit.until > Date.now()) return hit.value;
  if (tokenFlight.has(id)) return tokenFlight.get(id);
  const flight = (async () => {
    const key = Buffer.from(id).toString('base64');
    const { data } = await axios.get(`${BASE}/oauth/v1/generate?grant_type=client_credentials`,
      { headers: { Authorization: `Basic ${key}` } });
    tokenCache.set(id, { value: data.access_token, until: Date.now() + Math.max(60, (Number(data.expires_in) || 3599) - 300) * 1000 });
    return data.access_token;
  })().finally(() => tokenFlight.delete(id));
  tokenFlight.set(id, flight);
  return flight;
}

/*
 * A call refused with "Invalid Access Token" is tried once more with a brand-new token. A token is kept for most of an hour, and one
 * that Safaricom has since dropped (keys regenerated on the portal, a token from before the keys were changed here) would otherwise
 * fail every push until it ran out. A second refusal with a fresh token is the real answer and goes back to the caller.
 */
const badToken = (e) => String(e?.response?.data?.errorCode ?? '') === '404.001.03' || /invalid access token/i.test(String(e?.response?.data?.errorMessage ?? ''));
async function withToken(cfg, call) {
  try {
    return await call(await token(cfg));
  } catch (e) {
    if (!badToken(e)) throw e;
    return call(await token(cfg, { fresh: true }));
  }
}

const stamp = () => new Date().toISOString().replace(/[-T:.Z]/g, '').slice(0, 14);

/**
 * Confirms the consumer key/secret actually work, without spending anything —
 * an OAuth token request is free and does not touch a real customer, unlike
 * an STK push. This is what the "Test" button on payment gateways is missing:
 * it only checks that the fields are filled in, never that Safaricom accepts
 * them, so credentials that were always wrong looked "complete" right up
 * until someone tried Register URLs and hit "Invalid Access Token" with no
 * earlier warning.
 */
export async function testAuth(tenantId) {
  const cfg = await config(tenantId, 'daraja');
  let tok;
  try {
    tok = await token(cfg, { fresh: true });
  } catch (e) {
    return { ok: false, error: e?.response?.data?.errorMessage ?? e?.response?.data ?? e.message };
  }
  /*
   * A token is not the same as being allowed to push. Keys from a Daraja app without M-Pesa Express (or not the production app made
   * for this shortcode at Go Live) get a token and then "Invalid Access Token" on every STK push. Asking for the status of a made-up
   * STK request is part of M-Pesa Express too, costs nothing and reaches nobody's phone, so it tells the three apart: refused token
   * (the app), "Wrong credentials" (the passkey), anything else (allowed: the made-up request is simply not found).
   */
  const sc = String(cfg.shortcode ?? '').trim();
  const ts = stamp();
  try {
    const { data } = await axios.post(`${BASE}/mpesa/stkpushquery/v1/query`, {
      BusinessShortCode: sc, Password: Buffer.from(sc + (cfg.credentials.passkey ?? '') + ts).toString('base64'), Timestamp: ts,
      CheckoutRequestID: 'ws_CO_010120260000000000000',
    }, { headers: { Authorization: `Bearer ${tok}` }, timeout: 20000 });
    return { ok: true, note: `Keys accepted and STK push is allowed on ${sc}${data?.ResultDesc ? ` (${data.ResultDesc})` : ''}` };
  } catch (e) {
    const d = e?.response?.data ?? {};
    const said = String(d.errorMessage ?? d.ResultDesc ?? d.ResponseDescription ?? e.message ?? '');
    if (String(d.errorCode ?? '') === '404.001.03' || /invalid access token/i.test(said)) {
      return { ok: false, error: `The consumer key and secret work, but Safaricom refuses STK push with them ("Invalid Access Token"). The Daraja app they come from does not have M-Pesa Express for ${sc}, or it is not the production app made for ${sc} at Go Live. Use that app's keys, or Go Live again for ${sc} with M-Pesa Express ticked.` };
    }
    if (/wrong credentials/i.test(said)) {
      return { ok: false, error: `The keys are fine and STK push is allowed, but the passkey does not belong to ${sc} ("Wrong credentials").` };
    }
    if (/shortcode/i.test(said) && /invalid/i.test(said)) {
      return { ok: false, error: `Safaricom does not accept ${sc} for STK push with these keys: ${said}` };
    }
    if (!e?.response) return { ok: false, error: `Could not reach Safaricom to check STK push: ${e?.code || e?.message || 'no answer'}` };
    return { ok: true, note: `Keys accepted and STK push is allowed on ${sc}${said ? ` (Safaricom: ${said})` : ''}` };
  }
}

/**
 * Which config a Daraja call actually goes through: the tenant's ordinary
 * (default) paybill, or — when platformCollect is true — that tenant's
 * dedicated platform-collect paybill, if one has been set up. Falls back to
 * the ordinary one when it hasn't, so collect-and-settle keeps working for a
 * tenant who hasn't configured a separate paybill yet.
 *
 * routerId is ignored for platformCollect: that path always settles through
 * the platform's own collection arrangement regardless of which site the
 * customer is on — site-specific routing is for a tenant's own paybills.
 */
async function resolveConfig(tenantId, provider, platformCollect, routerId, connectionType = null) {
  if (!platformCollect) return configForRouter(tenantId, provider, routerId, connectionType);
  return (await platformCollectConfig(tenantId, provider)) ?? config(tenantId, provider);
}

/**
 * STK push on a paybill — used for PPPoE auto-charge and portal payments.
 *
 * `till`, when given, dispatches as CustomerBuyGoodsOnline with PartyB set to
 * that till instead of cfg.shortcode — the "piggyback" model: tenantId's own
 * Daraja app (usually the platform owner's) initiates the push, but the money
 * settles directly onto a *different* business's till. Safaricom only honours
 * that PartyB override for an app with aggregator/API-partner approval; it is
 * on the caller (server.js's piggyback branch) to only ever use this for a
 * tenant that has actually registered their own till, never as a general
 * "send money elsewhere" primitive.
 */
export async function stkPush(tenantId, { phone, amount, accountRef, description, platformCollect = false, till = null, dest = null, routerId = null, connectionType = null }) {
  const cfg = await resolveConfig(tenantId, 'daraja', platformCollect, routerId, connectionType);
  if (!cfg) throw new Error('No M-Pesa gateway is configured for this account.');
  const ts = stamp();
  const password = Buffer.from(cfg.shortcode + cfg.credentials.passkey + ts).toString('base64');
  // Where the money settles when it is not on the pushing shortcode itself: a till, a paybill (with the account the
  // business expects) or a bank's paybill (with the customer's account at that bank). `till` is the older spelling.
  const d = dest ?? (till ? { type: 'till', number: till } : null);
  if (d && d.type !== 'till' && !String(d.account ?? '').trim()) throw new Error('The settlement account number is missing.');
  const partyB = d?.number || cfg.shortcode;
  // Every failed push is logged with what Safaricom said, so "the prompt never came" can be traced to its cause (wrong passkey, wrong
  // shortcode type, app without M-Pesa Express, …). No secrets are logged.
  const fail = (what) => console.warn(`daraja stk push failed: tenant=${tenantId} shortcode=${cfg.shortcode} partyB=${partyB} type=${d?.type ?? 'paybill'}${platformCollect ? ' platform-collect' : ''}: ${what}`);
  let data;
  try {
  ({ data } = await withToken(cfg, (tok) => axios.post(`${BASE}/mpesa/stkpush/v1/processrequest`, {
    BusinessShortCode: cfg.shortcode,
    Password: password, Timestamp: ts,
    TransactionType: d?.type === 'till' ? 'CustomerBuyGoodsOnline' : 'CustomerPayBillOnline',
    Amount: Math.round(amount),
    PartyA: phone, PartyB: partyB, PhoneNumber: phone,
    CallBackURL: withSecret(`${process.env.BASE_URL}/webhooks/daraja/stk`),
    // Safaricom silently enforces 12 and 13 chars respectively and rejects
    // the whole request with a generic "Invalid Remarks" Bad Request when
    // either runs over — confirmed live against a tenant whose own
    // "<subdomain>-HOTSPOT" reference came to 13 chars, one over the limit,
    // with a caller-side .slice(0, 20) that looked like a guard but was
    // simply capping at the wrong number. Enforced here instead of at every
    // call site, so no future caller can reintroduce the same off-by-a-few.
    // A settlement account is never cut short: a clipped bank account number would pay a different account.
    AccountReference: d && d.type !== 'till' ? String(d.account).trim().slice(0, 20) : String(accountRef ?? '').slice(0, 12),
    TransactionDesc: String(description ?? 'Internet').slice(0, 13),
  }, { headers: { Authorization: `Bearer ${tok}` } })));
  } catch (e) {
    fail(`${e?.response?.status ?? ''} ${JSON.stringify(e?.response?.data ?? e.message).slice(0, 400)}`);
    throw e;
  }
  if (!data?.CheckoutRequestID) fail(JSON.stringify(data ?? null).slice(0, 400));
  return data;   // CheckoutRequestID -> store in stk_requests
}

/**
 * One-time: point Safaricom at our C2B URLs.
 *
 * v2, not v1. Safaricom's v1 registerurl endpoint rejects production
 * shortcodes with "Invalid Access Token" — a message that reads exactly
 * like a bad Consumer Key/Secret, even though the same token authenticates
 * every other call (STK push, a plain OAuth check) just fine. The
 * credentials were never the problem; only v2 accepts a production
 * shortcode's registration. Confirmed against this project's own gateway:
 * Test (a bare OAuth check) passed, Register URLs failed on v1 with this
 * exact error, and the product list on Safaricom's portal already showed
 * "C2B V2" enabled — the token was good, the endpoint version was not.
 * https://github.com/safaricom/mpesa-node-library/issues/56
 */
export async function registerC2B(tenantId) {
  return registerC2BForConfig(await config(tenantId, 'daraja'));
}

/**
 * Same call, but against a specific gateway row rather than whichever
 * config() picks — needed once a tenant holds more than one Daraja config
 * (the ordinary paybill plus a dedicated platform-collect one): registering
 * URLs for gateway A must not silently register gateway B's shortcode
 * instead just because it happens to be the default.
 */
export async function registerC2BForConfig(cfg) {
  const body = {
    ShortCode: cfg.shortcode,
    ResponseType: 'Completed',
    ConfirmationURL: withSecret(`${process.env.BASE_URL}/webhooks/daraja/confirm`),
    ValidationURL: withSecret(`${process.env.BASE_URL}/webhooks/daraja/validate`)
  };
  const post = (url) => withToken(cfg, (tok) => axios.post(url, body, { headers: { Authorization: `Bearer ${tok}` } }));
  try {
    return (await post(`${BASE}/mpesa/c2b/v2/registerurl`)).data;
  } catch (e) {
    // v2 sometimes answers a bare HTTP 500 with no reason (an app without C2B v2). Then v1 is asked as well: it either works or at
    // least says why, and both answers are reported.
    const d = e?.response?.data;
    if (!e?.response || d?.errorMessage || d?.ResponseDescription) throw e;
    console.warn(`daraja register urls v2 for ${cfg.shortcode}: HTTP ${e.response.status} ${JSON.stringify(d ?? null).slice(0, 200)} (request ${e.response.headers?.['x-request-id'] ?? '-'}); trying v1`);
    try {
      return (await post(`${BASE}/mpesa/c2b/v1/registerurl`)).data;
    } catch (e1) {
      const d1 = e1?.response?.data;
      const why1 = d1?.errorMessage ?? d1?.ResponseDescription ?? (e1?.response ? `HTTP ${e1.response.status}` : e1?.code || e1?.message);
      const err = new Error(`Safaricom refused to register ${cfg.shortcode}: C2B v2 answered HTTP ${e.response.status} with no reason (C2B v1 said "${why1}", which it says for every live paybill, so ignore that)${d1?.requestId ? ` (request ${d1.requestId})` : ''}. With working keys this almost always means the paybill already has callback URLs registered, usually by the billing system used before: ask apisupport@safaricom.co.ke to delete the URLs registered on ${cfg.shortcode}, then press Register URLs again.`);
      err.response = { status: e1?.response?.status ?? e.response.status, data: { errorMessage: err.message, v1: d1 ?? null } };
      throw err;
    }
  }
}

/**
 * Send money out — the other direction from everything else here.
 *
 * This is what settles a tenant who collects on somebody else's shortcode: the
 * money lands centrally and has to be paid on to them. It is also the only way
 * to refund without someone walking to an agent.
 *
 * The initiator password is never sent. It is RSA-encrypted with Safaricom's
 * published certificate into a SecurityCredential, which is what the endpoint
 * expects; daraja-credential.js does that.
 *
 * Nothing here decides that a payout is owed. It performs one that has already
 * been decided, and records nothing itself — the caller owns the ledger, so a
 * retry after a timeout cannot invent a second payment.
 */
export async function b2c(tenantId, { phone, amount, remarks = 'Settlement', occasion = '', platformCollect = false }) {
  const cfg = await resolveConfig(tenantId, 'daraja', platformCollect);
  if (!cfg) throw new Error('No M-Pesa gateway is configured for this account.');

  const { initiator_name: initiator, initiator_password: initiatorPassword } = cfg.credentials ?? {};
  if (!initiator || !initiatorPassword) {
    throw new Error('Payouts need an initiator name and password from the M-Pesa portal. '
      + 'Add them under Settings → Payment gateways.');
  }

  const { securityCredential } = await import('./daraja-credential.js');
  const msisdn = normalise(phone);
  const value = Math.floor(Number(amount));
  if (!(value > 0)) throw new Error('A payout must be for a positive whole number of shillings.');

  const { data } = await axios.post(`${BASE}/mpesa/b2c/v1/paymentrequest`, {
    InitiatorName: initiator,
    SecurityCredential: securityCredential(initiatorPassword),
    // BusinessPayment: a settlement, not a promotion or salary. The choice
    // changes the message the recipient sees and how Safaricom reports it.
    CommandID: 'BusinessPayment',
    Amount: value,
    PartyA: cfg.shortcode,
    PartyB: msisdn,
    Remarks: String(remarks).slice(0, 100),
    QueueTimeOutURL: `${process.env.BASE_URL}/webhooks/daraja/b2c-timeout`,
    ResultURL: `${process.env.BASE_URL}/webhooks/daraja/b2c-result`,
    Occasion: String(occasion).slice(0, 100),
  }, { headers: { Authorization: `Bearer ${await token(cfg)}` } });

  if (data.ResponseCode && data.ResponseCode !== '0') {
    throw new Error(data.ResponseDescription ?? data.errorMessage ?? 'M-Pesa refused the payout.');
  }
  return { conversationId: data.ConversationID, originatorId: data.OriginatorConversationID, raw: data };
}

/**
 * Pay out to another business — a till or paybill, never a phone. B2C
 * (above) cannot do this at all: its PartyB is always an MSISDN. This is a
 * separate Safaricom product (B2B) with its own approval, same as B2C
 * needed its own; a tenant's settlement paying by till/paybill or bank may
 * well hit the same "product not actually enabled" rejection B2C did until
 * Safaricom confirms it, and that surfaces as a normal thrown error here,
 * same as everywhere else in this file — never a silent misdirected payment,
 * since Safaricom itself rejects a CommandID that doesn't match what the
 * target shortcode actually is (a paybill sent BusinessBuyGoods, or a till
 * sent BusinessPayBill, fails outright rather than landing anywhere).
 *
 * `till`, no `accountReference`: BusinessBuyGoods, since a bare "till/paybill
 * with no API" destination is what that shape of business normally is.
 * `accountReference` given (the bank case: paybill + the tenant's own
 * account number there): BusinessPayBill instead.
 */
export async function b2b(tenantId, { amount, partyB, accountReference = '', remarks = 'Settlement', platformCollect = false }) {
  const cfg = await resolveConfig(tenantId, 'daraja', platformCollect);
  if (!cfg) throw new Error('No M-Pesa gateway is configured for this account.');

  const { initiator_name: initiator, initiator_password: initiatorPassword } = cfg.credentials ?? {};
  if (!initiator || !initiatorPassword) {
    throw new Error('Payouts need an initiator name and password from the M-Pesa portal. '
      + 'Add them under Settings → Payment gateways.');
  }

  const { securityCredential } = await import('./daraja-credential.js');
  const value = Math.floor(Number(amount));
  if (!(value > 0)) throw new Error('A payout must be for a positive whole number of shillings.');
  if (!partyB) throw new Error('No destination till/paybill is set for this account.');

  const { data } = await axios.post(`${BASE}/mpesa/b2b/v1/paymentrequest`, {
    Initiator: initiator,
    SecurityCredential: securityCredential(initiatorPassword),
    CommandID: accountReference ? 'BusinessPayBill' : 'BusinessBuyGoods',
    SenderIdentifierType: '4',
    RecieverIdentifierType: accountReference ? '4' : '2',
    Amount: value,
    PartyA: cfg.shortcode,
    PartyB: String(partyB),
    AccountReference: String(accountReference).slice(0, 20),
    Requester: '',
    Remarks: String(remarks).slice(0, 100),
    QueueTimeOutURL: `${process.env.BASE_URL}/webhooks/daraja/b2c-timeout`,
    ResultURL: `${process.env.BASE_URL}/webhooks/daraja/b2c-result`,
  }, { headers: { Authorization: `Bearer ${await token(cfg)}` } });

  if (data.ResponseCode && data.ResponseCode !== '0') {
    throw new Error(data.ResponseDescription ?? data.errorMessage ?? 'M-Pesa refused the payout.');
  }
  return { conversationId: data.ConversationID, originatorId: data.OriginatorConversationID, raw: data };
}

/**
 * Ask Safaricom for the organisation's account balances.
 *
 * Like a payout this is asynchronous: the call only reports "queued", and the
 * figures arrive on /balance-result below, minutes or seconds later. The caller
 * records the pending row (server.js) keyed by the returned conversationId, so
 * this function itself touches no tables.
 *
 * IdentifierType 4 is a paybill's shortcode, which is what every gateway here
 * is configured as. Needs the same initiator name/password as payouts, and that
 * initiator must have the "balance query" role on the M-Pesa portal.
 */
export async function accountBalance(tenantId, { platform = false } = {}) {
  // The platform's own paybill is queried only from the platform console; every other caller asks for the tenant's own.
  const cfg = platform
    ? ((await platformCollectConfig(tenantId, 'daraja')) ?? (await config(tenantId, 'daraja')))
    : await resolveConfig(tenantId, 'daraja', false);
  if (!cfg) throw new Error('No M-Pesa gateway is configured for this account.');

  const { initiator_name: initiator, initiator_password: initiatorPassword } = cfg.credentials ?? {};
  if (!initiator || !initiatorPassword) {
    throw new Error('Reading the balance needs an initiator name and password from the M-Pesa portal. '
      + 'Add them under Settings → Payment gateways.');
  }

  const { securityCredential } = await import('./daraja-credential.js');
  const { data } = await axios.post(`${BASE}/mpesa/accountbalance/v1/query`, {
    Initiator: initiator,
    SecurityCredential: securityCredential(initiatorPassword),
    CommandID: 'AccountBalance',
    PartyA: cfg.shortcode,
    IdentifierType: '4',
    Remarks: 'Balance',
    QueueTimeOutURL: `${process.env.BASE_URL}/webhooks/daraja/balance-timeout`,
    ResultURL: `${process.env.BASE_URL}/webhooks/daraja/balance-result`,
  }, { headers: { Authorization: `Bearer ${await token(cfg)}` } });

  if (data.ResponseCode && data.ResponseCode !== '0') {
    throw new Error(data.ResponseDescription ?? data.errorMessage ?? 'M-Pesa refused the balance query.');
  }
  return { shortcode: cfg.shortcode, conversationId: data.ConversationID };
}

/**
 * Safaricom reports balances as one string:
 * "Working Account|KES|700000.00|700000.00|0.00|0.00&Utility Account|KES|…&…"
 * — per account: name, currency, current, available, reserved, unavailable.
 */
export function parseBalance(str) {
  const num = (v) => { const x = Number(v); return Number.isFinite(x) ? x : null; };
  return String(str ?? '').split('&').filter(Boolean).map((seg) => {
    const [name, currency, current, available, reserved, unavailable] = seg.split('|');
    return { name, currency, current: num(current), available: num(available), reserved: num(reserved), unavailable: num(unavailable) };
  });
}

export const router = express.Router();

/**
 * The answer to accountBalance(). Matched to the row server.js wrote when it
 * asked, by ConversationID — a callback for anything we did not ask about is
 * ignored, which is what stands in for a signature here (Safaricom does not
 * sign these, same as b2c-result below).
 */
router.post('/balance-result', express.json(), async (req, res) => {
  const r = req.body?.Result ?? {};
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });      // ack first, work after
  if (!r.ConversationID) return;

  const { pool } = await import('../db.js');
  // The answer can beat our own bookkeeping: Safaricom may call back within a
  // second of replying "queued", before the row that names this conversation
  // has been written. A few short retries cover that gap without holding
  // anything up — the ack above has already gone.
  let row;
  for (let i = 0; i < 4 && !row; i += 1) {
    ({ rows: [row] } = await pool.query(
      "select id from mpesa_balances where conversation_id=$1 and status='pending'", [r.ConversationID]));
    if (!row) await new Promise((ok) => setTimeout(ok, 1000));
  }
  if (!row) return;

  if (Number(r.ResultCode) === 0) {
    const items = Object.fromEntries(
      (r.ResultParameters?.ResultParameter ?? []).map((p) => [p.Key, p.Value]));
    const accounts = parseBalance(items.AccountBalance);
    const pick = (re) => {
      const a = accounts.find((x) => re.test(x.name ?? ''));
      return a ? (a.available ?? a.current) : null;
    };
    await pool.query(
      "update mpesa_balances set status='ok', accounts=$2, utility=$3, working=$4, received_at=now() where id=$1",
      [row.id, JSON.stringify(accounts), pick(/utility/i), pick(/working/i)]);
  } else {
    console.error('daraja balance query failed', r.ResultCode, r.ResultDesc);
    await pool.query(
      "update mpesa_balances set status='failed', error=$2, received_at=now() where id=$1",
      [row.id, String(r.ResultDesc ?? 'M-Pesa refused the balance query').slice(0, 300)]);
  }
});

router.post('/balance-timeout', express.json(), async (req, res) => {
  console.warn('daraja balance query timed out', JSON.stringify(req.body ?? {}));
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

/**
 * Where a payout ends up.
 *
 * Safaricom answers the b2c call immediately with "queued" and reports the real
 * outcome here, minutes later. Logged rather than acted on: only the caller
 * knows what the payout was for, and guessing would be worse than a record
 * somebody can read.
 */
router.post('/b2c-result', express.json(), async (req, res) => {
  const r = req.body?.Result ?? {};
  console.log('daraja b2c result', r.ResultCode, r.ResultDesc, r.ConversationID ?? '');
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });      // ack first, work after

  // Matched by conversation_id, which settleTenants (jobs.js) records the
  // moment it queues the payout — this is the only place that actually
  // knows whether the money moved; the initiating call only ever gets
  // "queued" back from Safaricom.
  if (!r.ConversationID) return;
  const { pool } = await import('../db.js');
  const { rows: [row] } = await pool.query(
    "select id from settlements where conversation_id=$1 and status='processing'", [r.ConversationID]);

  if (row) {
    if (Number(r.ResultCode) === 0) {
      const items = Object.fromEntries(
        (r.ResultParameters?.ResultParameter ?? []).map((p) => [p.Key, p.Value]));
      await pool.query(
        "update settlements set status='paid', settled_at=now(), reference=$2 where id=$1",
        [row.id, String(items.TransactionReceipt ?? r.ConversationID)]);
    } else {
      // Back to 'pending', not 'failed' — the next settleTenants run picks it
      // straight back up rather than this needing a human to notice and
      // re-trigger it. A payout that fails the same way every night is still
      // visible in this log, which is the point of logging it either way.
      console.error('daraja b2c failed', r.ResultCode, r.ResultDesc, 'settlement', row.id);
      await pool.query("update settlements set status='pending', conversation_id=null where id=$1", [row.id]);
    }
    return;
  }

  // An expense paid from the Expenses screen (server.js POST /api/expenses/:id/pay). Only a
  // successful result marks it paid; a failure leaves it approved with the reason on it.
  const { rows: [expense] } = await pool.query(
    "select id from expenses where pay_conversation_id=$1 and pay_state='processing'", [r.ConversationID]);
  if (expense) {
    if (Number(r.ResultCode) === 0) {
      const items = Object.fromEntries(
        (r.ResultParameters?.ResultParameter ?? []).map((p) => [p.Key, p.Value]));
      await pool.query(
        "update expenses set status='paid', paid_at=now(), pay_state=null, pay_error=null, pay_reference=$2 where id=$1",
        [expense.id, String(items.TransactionReceipt ?? items.TransID ?? r.TransactionID ?? r.ConversationID)]);
    } else {
      console.error('daraja payment failed', r.ResultCode, r.ResultDesc, 'expense', expense.id);
      await pool.query(
        "update expenses set pay_state='failed', pay_error=$2 where id=$1",
        [expense.id, String(r.ResultDesc ?? 'M-Pesa payment failed').slice(0, 300)]);
    }
    return;
  }

  // Not a settlement — check payroll (server.js's /payroll/runs/:id/disburse).
  // Unlike a settlement, a failed payroll payout is left 'failed' rather than
  // requeued: nothing here re-runs a payroll disbursement on its own the way
  // settleTenants' nightly cron does, so bouncing it back to 'pending' would
  // just leave it silently stuck instead of visibly needing the operator's
  // attention (retry, or switch that one payout to manual).
  const { rows: [payout] } = await pool.query(
    "select id from payroll_payouts where conversation_id=$1 and status='processing'", [r.ConversationID]);
  if (!payout) return;

  if (Number(r.ResultCode) === 0) {
    const items = Object.fromEntries(
      (r.ResultParameters?.ResultParameter ?? []).map((p) => [p.Key, p.Value]));
    await pool.query(
      "update payroll_payouts set status='paid', paid_at=now(), reference=$2 where id=$1",
      [payout.id, String(items.TransactionReceipt ?? r.ConversationID)]);
    const { settleStaffCommissionsForPayout } = await import('./apply.js');
    await settleStaffCommissionsForPayout(payout.id);
  } else {
    console.error('daraja b2c failed', r.ResultCode, r.ResultDesc, 'payroll payout', payout.id);
    await pool.query(
      "update payroll_payouts set status='failed', failed_reason=$2 where id=$1",
      [payout.id, String(r.ResultDesc ?? 'M-Pesa payout failed')]);
  }
});

// A timeout is not a failure: the payout may still have gone through, and
// treating it as failed is how money gets sent twice.
router.post('/b2c-timeout', express.json(), async (req, res) => {
  console.warn('daraja b2c timed out — the payout may still complete', JSON.stringify(req.body ?? {}));
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

/**
 * Validation: Safaricom asks before it takes the customer's money. Off by default (accept everything, as
 * before). When the tenant has switched "M-Pesa validation" on, a payment whose account number belongs to no
 * client is refused here, so the customer is told at once and keeps their money instead of paying into the
 * void and waiting for an unmatched payment to be sorted out. Only ever refuses on a clear "no such account":
 * anything we cannot check (unknown paybill, a database error) is accepted, since a wrongly refused payment
 * is worse than an unmatched one. Safaricom needs a fast answer either way.
 */
const ACCEPTED = { ResultCode: 0, ResultDesc: 'Accepted' };
const REFUSED = { ResultCode: 'C2B00012', ResultDesc: 'Rejected' };

async function accountExists(b) {
  const tenantId = await tenantByShortcode('daraja', String(b.BusinessShortCode ?? ''));
  if (!tenantId) return { ok: true };
  const { pool } = await import('../db.js');
  const { rows: [t] } = await pool.query('select id, name, mpesa_validation from tenants where id=$1', [tenantId]);
  if (!t?.mpesa_validation) return { ok: true };

  const ref = String(b.BillRefNumber ?? '').trim();
  if (RESERVED_BILL_REFS.has(ref.toUpperCase())) return { ok: true };
  if (/^(VL|WS)-\d+$/i.test(ref)) return { ok: true };            // a tenant paying the platform
  const key = ref.toUpperCase().replace(/[\s-]/g, '');
  if (!key) return { ok: false, tenant: t, ref };

  const dash = ref.indexOf('-');
  const { rows } = await pool.query(
    `select 1 from subscribers s join tenants tt on tt.id = s.tenant_id
      where upper(replace(s.account_code,'-','')) = $2
        and (s.tenant_id = $1 or (tt.platform_collect_enabled and (
              exists (select 1 from staff o where o.is_super_admin and o.tenant_id = $1)
              or ($3::int > 0 and tt.subdomain = lower(left($4, $3::int))))))
      limit 1`,
    [tenantId, dash > 0 ? ref.slice(dash + 1).toUpperCase().replace(/[\s-]/g, '') : key, dash, ref]);
  return { ok: rows.length > 0, tenant: t, ref };
}

router.post('/validate', verifyWebhook, async (req, res) => {
  let verdict = { ok: true };
  try { verdict = await accountExists(req.body ?? {}); } catch (e) { console.warn('validate:', e.message); }
  res.json(verdict.ok ? ACCEPTED : REFUSED);
  if (!verdict.ok) {
    const { pool } = await import('../db.js');
    pool.query(
      `insert into audit_log (tenant_id, tenant_name, actor, role, method, path, action, status, detail)
       values ($1,$2,'M-Pesa','system','POST','/webhooks/daraja/validate','M-Pesa payment refused: no such account number',422,$3::jsonb)`,
      [verdict.tenant.id, verdict.tenant.name, JSON.stringify({ account: verdict.ref, amount: req.body?.TransAmount, phone: String(req.body?.MSISDN ?? '').slice(-4).padStart(9, '•') })]
    ).catch(() => {});
  }
});

/**
 * Account references our own STK pushes use that are never a real
 * subscriber's account code — allocateAccountCode only ever hands out
 * 4-6 digit numbers, so these can never collide with one.
 *
 * Safaricom fires this confirmation webhook and the STK result callback
 * (handleStkResult, below) independently for the very same transaction,
 * in no guaranteed order. handleStkResult already knows exactly what an
 * SMSCREDIT or HOTSPOT purchase is — SMS balance to credit, or a plan/MAC
 * to grant hotspot access for — and applies it correctly. This handler
 * has none of that context; all it can do for one of these references is
 * fail to match a subscriber and mark the payment 'unmatched'.
 *
 * Confirmed live: when this webhook happens to arrive first, its own
 * insert claims the (tenant_id, provider, provider_ref) row before
 * handleStkResult's correct one runs — the unique constraint then makes
 * handleStkResult's insert a silent no-op, leaving the payment stuck
 * 'unmatched' forever and, for a purchase routed through applyPayment's
 * generic path (hotspot), the thing actually paid for never granted.
 * Recognizing these references here and stepping aside — handleStkResult
 * remains the sole path for them, regardless of which webhook wins the
 * race — closes that gap without touching the dedup logic itself.
 */
const RESERVED_BILL_REFS = new Set(['SMSCREDIT', 'HOTSPOT']);

/**
 * Keep the paybill's balance from a C2B confirmation.
 *
 * Every confirmation carries OrgAccountBalance — the utility account's balance
 * right after that payment — which is the same figure the Account Balance API
 * returns, without needing the initiator credentials that API demands. It is
 * only as fresh as the last payment (a payout since then is not reflected),
 * which the screen says. One row per tenant+shortcode, overwritten by each
 * payment; as_of is the payment's own TransTime (EAT), so a delayed older
 * confirmation never replaces a newer balance.
 */
async function recordOrgBalance(b) {
  const raw = b?.OrgAccountBalance;
  if (raw == null || raw === '') return;
  const amount = Number(String(raw).replace(/,/g, ''));
  if (!Number.isFinite(amount)) return;

  const shortcode = String(b.BusinessShortCode ?? '');
  const tenantId = await tenantByShortcode('daraja', shortcode);
  if (!tenantId) return;

  const t = String(b.TransTime ?? '').match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
  const asOf = t ? `${t[1]}-${t[2]}-${t[3]}T${t[4]}:${t[5]}:${t[6]}+03:00` : new Date().toISOString();

  const { pool } = await import('../db.js');
  await pool.query(
    `insert into mpesa_balances (tenant_id, shortcode, status, utility, source, as_of, received_at)
     values ($1,$2,'ok',$3,'c2b',$4,now())
     on conflict (tenant_id, shortcode) where source = 'c2b' do update
       set utility = excluded.utility, as_of = excluded.as_of, received_at = now(), requested_at = now()
     where mpesa_balances.as_of is null or excluded.as_of >= mpesa_balances.as_of`,
    [tenantId, shortcode, amount, asOf]);
}

router.post('/confirm', verifyWebhook, async (req, res) => {
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });      // ack first, work after
  const b = req.body;

  // Before any routing below, and for every payment including the reserved
  // references that return early: it is the paybill's balance either way.
  recordOrgBalance(b).catch((e) => console.error('org balance not recorded:', e.message));

  if (RESERVED_BILL_REFS.has(String(b.BillRefNumber ?? '').trim().toUpperCase())) return;

  /**
   * A tenant paying the platform (licence and monthly fees): the account
   * number is their reference, VL-101. Only counts when it arrives on the
   * platform's own paybill — anyone can type any reference into any paybill,
   * and money that landed elsewhere must never credit a tenant.
   */
  const feeRef = String(b.BillRefNumber ?? '').trim().toUpperCase();
  // A website client (domain / hosting, see web-services.js) paying the platform: the account number is their WS- reference. Only on the platform's own paybill.
  if (/^WS-d+$/.test(feeRef)) {
    const { platformPaybill } = await import('../charges.js');
    const ownPaybill = await platformPaybill().catch(() => null);
    if (ownPaybill && String(b.BusinessShortCode) === String(ownPaybill)) {
      const { applyPaybillPayment } = await import('../web-services.js');
      const r = await applyPaybillPayment(feeRef, Number(b.TransAmount), { reference: b.TransID, phone: normalise(b.MSISDN) }).catch((e) => { console.error(e); return null; });
      if (r?.matched) return;
    }
  }
  if (/^VL-\d+$/.test(feeRef)) {
    const { pool: db } = await import('../db.js');
    const { platformPaybill, applyTenantPayment } = await import('../charges.js');
    const ownPaybill = await platformPaybill().catch(() => null);
    if (ownPaybill && String(b.BusinessShortCode) === String(ownPaybill)) {
      const { rows: [tenant] } = await db.query('select id from tenants where upper(billing_ref) = $1', [feeRef]);
      if (tenant) {
        await applyTenantPayment(tenant.id, Number(b.TransAmount), {
          method: 'paybill', reference: b.TransID, phone: normalise(b.MSISDN),
        }).catch(console.error);
        return;
      }
    }
  }

  /**
   * A walk-in payment for a platform-collected tenant: BillRefNumber
   * carries "subdomain-accountcode" (see stkPushForSubscriber in
   * server.js), not a bare account code, since it landed on the platform
   * owner's own shortcode rather than that tenant's. Checked by subdomain
   * match rather than assuming BusinessShortCode is the owner's — a
   * customer could in principle type the platform paybill's own account
   * format into any paybill's menu, and only a real match should ever
   * route money to a tenant that never actually received it.
   */
  const billRef = String(b.BillRefNumber ?? '');
  const dash = billRef.indexOf('-');
  if (dash > 0) {
    const { pool } = await import('../db.js');
    const { rows: [t] } = await pool.query(
      'select id, platform_collect_enabled, settlement_commission_pct from tenants where subdomain=$1',
      [billRef.slice(0, dash)]);
    if (t?.platform_collect_enabled) {
      // Safaricom retries a C2B confirm callback that didn't answer fast
      // enough or errored — applyPayment already deduplicates the actual
      // payment row on (tenant_id, provider, provider_ref) and reports it
      // back as `duplicate`, but accruing the settlement was unconditional
      // here regardless of that result: a replayed webhook credited the
      // tenant's pending payout balance again for money that was never
      // collected a second time, with nothing in the payments table to
      // show for the extra amount — settlements could run ahead of what
      // was ever actually paid, with no way to tell from this end alone.
      const result = await applyPayment(t.id, {
        provider: 'daraja', ref: b.TransID, amount: Number(b.TransAmount), phone: normalise(b.MSISDN),
        name: [b.FirstName, b.MiddleName, b.LastName].filter(Boolean).join(' '),
        rawAccount: billRef.slice(dash + 1), payload: b,
      }).catch((e) => { console.error(e); return null; });
      if (result && !result.duplicate) {
        // The full amount: a tenant's payouts are never reduced by commission — the
        // platform fee is billed monthly instead (see charges.js).
        await accrueSettlement(t.id, Number(b.TransAmount))
          .catch(console.error);
      }
      return;
    }
  }

  const tenantId = await tenantByShortcode('daraja', String(b.BusinessShortCode));
  if (!tenantId) return;

  /**
   * A shared platform-collect paybill only has ONE tenant_payment_config row
   * for that shortcode — the platform owner's own — so tenantByShortcode
   * above always resolves a bare BillRefNumber to the owner, never to
   * whichever platform-collected tenant the customer actually meant.
   *
   * The dash-prefixed "subdomain-account" format above is what the app's own
   * STK push button constructs automatically, but a customer who dials the
   * paybill directly (Lipa na M-Pesa -> Pay Bill, typed by hand) only ever
   * types the bare account number they were given — nobody manually prefixes
   * it with their ISP's subdomain. That payment landed here, under the
   * owner's tenant, and every platform-collected tenant sharing that paybill
   * silently lost (or misattributed) every direct-dial payment their
   * customers made this way.
   *
   * Search every platform-collected tenant for a subscriber whose account
   * code matches the bare reference. Applied only when the match is unique —
   * two tenants happening to share the same account code is exactly the
   * ambiguity a bare, unprefixed number cannot resolve, and guessing wrong
   * here means real money credited to a stranger's account. Ambiguous or
   * no match falls through to the ordinary path below, same as before.
   */
  const { pool } = await import('../db.js');
  const { rows: [owner] } = await pool.query(
    'select tenant_id from staff where is_super_admin and tenant_id is not null limit 1');
  if (owner && tenantId === owner.tenant_id) {
    // Distinct tenants, not distinct subscriber rows: one account can carry
    // several lines (a house and a shop, tagged by line_label — see
    // server.js's create-client route), which is a single, unambiguous
    // tenant with more than one subscriber row sharing that account code.
    // Picking one of those rows here instead of leaving it to match() below
    // broke every multi-line platform-collected account outright.
    const { rows: candidates } = await pool.query(
      `select distinct s.tenant_id, t.settlement_commission_pct
         from subscribers s join tenants t on t.id = s.tenant_id
        where t.platform_collect_enabled
          and upper(regexp_replace(s.account_code, '[^A-Za-z0-9]', '', 'g')) = upper(regexp_replace($1, '[^A-Za-z0-9]', '', 'g'))`,
      [billRef]);
    if (candidates.length === 1) {
      const [c] = candidates;
      // No explicit target: applyPayment's own match() already knows how to
      // pick the right line when an account carries several (whichever
      // expires soonest) — exactly what it already does for an ordinary,
      // non-platform-collect direct-dial payment on that tenant's own
      // paybill. Only which TENANT this belongs to was ever ambiguous here.
      // Same replay guard as the dash-prefixed branch above: only accrue
      // once applyPayment confirms this webhook actually inserted a new
      // payment, not a Safaricom retry of one already recorded.
      const result = await applyPayment(c.tenant_id, {
        provider: 'daraja', ref: b.TransID, amount: Number(b.TransAmount), phone: normalise(b.MSISDN),
        name: [b.FirstName, b.MiddleName, b.LastName].filter(Boolean).join(' '),
        rawAccount: billRef, payload: b,
      }).catch((e) => { console.error(e); return null; });
      if (result && !result.duplicate) {
        await accrueSettlement(c.tenant_id, Number(b.TransAmount))
          .catch(console.error);
      }
      return;
    }
  }

  await applyPayment(tenantId, {
    provider: 'daraja',
    ref: b.TransID,
    amount: Number(b.TransAmount),
    phone: normalise(b.MSISDN),
    name: [b.FirstName, b.MiddleName, b.LastName].filter(Boolean).join(' '),
    rawAccount: b.BillRefNumber,
    payload: b
  }).catch(console.error);
});

router.post('/stk', verifyWebhook, async (req, res) => {
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  const cb = req.body?.Body?.stkCallback;
  if (!cb) return;
  const items = Object.fromEntries((cb.CallbackMetadata?.Item ?? []).map(i => [i.Name, i.Value]));
  // stk_requests row carries tenant + purpose; a callback that never
  // arrives at all (as opposed to arriving with a failure code, handled
  // right here) is caught instead by jobs.js's expireStuckStkRequests.
  await handleStkResult('daraja', cb.CheckoutRequestID, cb.ResultCode, cb.ResultDesc, {
    ref: items.MpesaReceiptNumber, amount: items.Amount, phone: String(items.PhoneNumber ?? '')
  }).catch(console.error);
});

export async function handleStkResult(provider, checkoutId, code, desc, tx) {
  const { pool } = await import('../db.js');
  const { rows: [req] } = await pool.query(
    'select * from stk_requests where provider=$1 and checkout_id=$2', [provider, checkoutId]);
  if (!req) return;
  const ok = Number(code) === 0;
  await pool.query('update stk_requests set status=$2, result_code=$3, result_desc=$4 where id=$1',
    [req.id, ok ? 'success' : 'failed', String(code), desc]);
  if (!ok) {
    // A guest whose prompt never reached them, or whose balance was too low, is told by SMS what happened (the assistant's switch; see chatbot.js).
    import('../chatbot.js').then((m) => m.failedPaymentSms(req, desc)).catch(() => {});
    return;
  }
  const p = req.purpose;

  /**
   * A thrown applyPayment must never leave this row saying "success" with
   * nothing behind it.
   *
   * That is exactly the shape a stale or malformed `purpose` produced here
   * once — Safaricom had been paid, this row said status='success', and there
   * was no payments row and no voucher, because issueVoucherAccess rejected
   * a plan id that turned out to be undefined. The caller of this function
   * only ever does `.catch(console.error)`, so the guest's own poll of
   * /hotspot/buy/:checkoutId kept reading a status its page does not treat
   * as either finished or failed — it sat on "check your phone" forever,
   * silently, for money already taken, with nothing an operator could see
   * short of reading a container log nobody was watching.
   *
   * Whatever caused it, that failure belongs on this row where the guest's
   * own poll and an operator looking at stk_requests can both see it, not
   * only in a log. The guest's page already handles status='failed' with a
   * message; this is what gives it one.
   */
  try {
    /**
     * A tenant buying platform SMS credit — charged to the platform owner's
     * own tenant (req.tenant_id here, since that owns the Daraja
     * credentials the STK push actually went out on), crediting a
     * *different* tenant's platform_sms_balance (p.tenant_id, whoever
     * actually requested the purchase). Recorded as its own payments row
     * for the payout tenant rather than folded into applyPayment/
     * settleSubscriber below, which only know how to credit a subscriber
     * or issue a voucher — neither applies to buying SMS credit.
     */
    /**
     * A tenant with no Daraja paybill of their own — the STK push actually
     * went out on the platform owner's account (req.tenant_id), same as
     * sms_credit above, but the money is this subscriber's payment, not a
     * purchase of anything. Applied to the real tenant (p.tenant_id), then
     * the net (minus the commission stkPushForSubscriber recorded) accrues
     * to that tenant's settlement balance for the next payout run.
     */
    // A tenant paying its own licence by prompting itself: credited to that
    // tenant (p.tenant_id), taken on the platform owner's paybill (req.tenant_id).
    // A website client paying from their own page: credited to that client (web-services.js), taken on the platform owner's paybill. The same M-Pesa
    // receipt also arrives on the paybill confirmation, and the unique reference means it is counted once.
    if (p.type === 'web_client') {
      const { recordPayment } = await import('../web-services.js');
      await recordPayment(p.web_client_id, Number(req.amount), { method: 'stk', reference: tx.ref, phone: tx.phone });
      return;
    }
    if (p.type === 'tenant_fee') {
      const { applyTenantPayment } = await import('../charges.js');
      await applyTenantPayment(p.tenant_id, Number(req.amount), { method: 'stk', reference: tx.ref, phone: tx.phone });
      return;
    }

    if (p.type === 'platform_collect') {
      // Same replay guard as the C2B confirm handler above: Safaricom can
      // deliver this STK result callback more than once for the same
      // checkoutId, and applyPayment's own (tenant_id, provider,
      // provider_ref) dedup already handles that for the payment itself —
      // accruing unconditionally on every delivery meant a retried
      // callback inflated the tenant's pending settlement balance for
      // money collected only once.
      const result = await applyPayment(p.tenant_id, {
        provider, ref: tx.ref, amount: Number(req.amount), phone: tx.phone || req.phone || null, name: tx.name ?? null,
        rawAccount: null, payload: { checkoutId },
        target: p.subscriber_id
          ? { type: 'subscriber', id: p.subscriber_id, invoiceId: p.invoice_id ?? null }
          : p.signup_lead_id ? { type: 'signup', leadId: p.signup_lead_id }
          : p.wallet_topup ? { type: 'visitor_wallet', phone: req.phone }
          : { type: 'hotspot', planId: p.plan_id, mac: p.mac ?? null, routerId: p.router_id ?? null, label: p.label ?? null },
      });
      if (!result?.duplicate) {
        // Whole amount to the tenant; the platform fee is billed monthly.
        await accrueSettlement(p.tenant_id, Number(req.amount));
      }
      return;
    }

    if (p.type === 'sms_credit') {
      const ins = await pool.query(
        `insert into payments (tenant_id, provider, provider_ref, amount, payer_phone, status, applied_at, payload)
         values ($1,$2,$3,$4,$5,'applied',now(),$6)
         on conflict (tenant_id, provider, provider_ref) do nothing
         returning id`,
        [req.tenant_id, provider, tx.ref, Number(req.amount), tx.phone, { type: 'sms_credit', for_tenant: p.tenant_id, quantity: p.quantity }]);
      // Only on the row actually being new — a replayed webhook (Safaricom
      // retries a slow-to-acknowledge callback) must not credit twice for
      // one payment.
      if (ins.rows[0]) {
        await pool.query('update tenants set platform_sms_balance = platform_sms_balance + $2 where id=$1',
          [p.tenant_id, Number(p.quantity) || 0]);
        // Real money this tenant spent — the payment itself only ever landed
        // on the platform owner's own paybill/tenant above, so without this
        // the buying tenant's own books never showed it at all. Logged
        // 'paid' outright, not 'pending': M-Pesa has already settled it by
        // the time this callback runs, there is nothing left to approve.
        await pool.query(
          `insert into expenses (tenant_id, category, description, amount, paid_to, status, paid_at)
           values ($1,'SMS',$2,$3,'Platform SMS gateway','paid',now())`,
          [p.tenant_id, `${p.quantity} SMS credits`, Number(req.amount)]).catch((e) =>
            console.error('sms_credit: could not log expense for', p.tenant_id, e.message));
      }
      return;
    }

    /**
     * The same purchase as sms_credit above, except the tenant to credit
     * lives in a sibling deployment's own database (vibelink-co-ke today),
     * not this one — so there is no local tenants row for
     * platform_sms_balance to land on here. Money still stays on this
     * platform's own paybill (that is the whole point of this branch
     * existing rather than the sibling collecting its own); the credit
     * itself is handed back over the same relay channel, to the sibling's
     * own /api/platform-sms/credit-callback, authenticated the same way its
     * own calls to us are.
     *
     * Money-critical and best-effort in the same breath: Safaricom has been
     * paid by the time this runs, so a failed callback here must not be
     * silent — logged loudly so it can be reconciled by hand — but it also
     * must not throw and flip this row to 'failed' after a real payment
     * succeeded, which would be a worse lie than a late credit.
     */
    if (p.type === 'sms_credit_relay') {
      // The sale itself, on the platform's own books: without this row the money was on the paybill but appeared nowhere under
      // SMS credit sales, which only lists payments. Recorded before the callback, and whatever the callback does.
      await pool.query(
        `insert into payments (tenant_id, provider, provider_ref, amount, payer_phone, status, applied_at, payload)
         values ($1,$2,$3,$4,$5,'applied',now(),$6)
         on conflict (tenant_id, provider, provider_ref) do nothing`,
        [req.tenant_id, provider, tx.ref ?? checkoutId, Number(req.amount), tx.phone || req.phone || null,
          { type: 'sms_credit_relay', source: p.source ?? 'sibling', source_tenant_id: p.source_tenant_id ?? null, quantity: p.quantity, checkoutId }])
        .catch((e) => console.error('sms_credit_relay: could not record the sale for checkout', checkoutId, e.message));
      const callbackUrl = process.env.SMS_CREDIT_CALLBACK_URL;
      if (!callbackUrl || !process.env.PLATFORM_SMS_RELAY_KEY) {
        console.error('sms_credit_relay: SMS_CREDIT_CALLBACK_URL/PLATFORM_SMS_RELAY_KEY not set — '
          + `cannot credit ${p.source ?? 'sibling'} tenant ${p.source_tenant_id} for checkout ${checkoutId} `
          + `(${p.quantity} credits, already paid)`);
        return;
      }
      try {
        const res = await axios.post(callbackUrl,
          { sourceTenantId: p.source_tenant_id, quantity: p.quantity, checkoutId, resultDesc: desc },
          { headers: { 'x-platform-api-key': process.env.PLATFORM_SMS_RELAY_KEY }, timeout: 15000 });
        if (!res.data?.ok) {
          console.error('sms_credit_relay: callback to', callbackUrl, 'did not confirm — ',
            JSON.stringify(res.data ?? '').slice(0, 300), '— checkout', checkoutId, 'already paid');
        }
      } catch (e) {
        console.error('sms_credit_relay: callback to', callbackUrl, 'failed —', e.message,
          '— checkout', checkoutId, 'already paid, tenant', p.source_tenant_id, 'not yet confirmed credited');
      }
      return;
    }

    /**
     * The amount credited is what we asked the gateway to charge, recorded
     * in stk_requests when the push went out — never tx.amount, whatever
     * the callback claims. bankstk.js's webhook had no signature at all
     * until this was found, which meant amount was, in effect, however
     * much anyone who could reach the URL cared to name; even signed
     * callbacks (daraja, kopokopo) have no reason to trust a number the
     * far end supplies when the correct one is already sitting in this row.
     */
    await applyPayment(req.tenant_id, {
      provider, ref: tx.ref, amount: Number(req.amount), phone: tx.phone || req.phone || null, name: tx.name ?? null,
      rawAccount: null, payload: { checkoutId },
      target: p.subscriber_id ? { type: 'subscriber', id: p.subscriber_id, invoiceId: p.invoice_id ?? null }
                              : p.signup_lead_id ? { type: 'signup', leadId: p.signup_lead_id }
                              : p.wallet_topup ? { type: 'visitor_wallet', phone: req.phone }
                              : { type: 'hotspot', planId: p.plan_id, mac: p.mac, routerId: p.router_id, label: p.label }
    });
  } catch (e) {
    await pool.query(
      "update stk_requests set status='failed', result_desc=$2 where id=$1",
      [req.id, `paid, but could not be applied: ${String(e.message ?? e).slice(0, 200)}`]);
    throw e;
  }
}

export const normalise = (m) => String(m).replace(/^\+?(?:254)?0?/, '254');

// For payments/daraja-verify.js, which asks Safaricom about a code and takes the answer on its own callback.
export { token as darajaToken, BASE as DARAJA_BASE, withSecret, verifyWebhook };
