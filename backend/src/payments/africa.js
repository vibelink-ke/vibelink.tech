import axios from 'axios';
import express from 'express';
import crypto from 'node:crypto';
import { pool } from '../db.js';
import { handleStkResult } from './daraja.js';
import { COUNTRIES, normaliseMsisdn, tenantCountry } from '../phone.js';

/**
 * Mobile-money and card payments outside Kenya, through the aggregators that cover most of Africa. Each gateway a tenant
 * saves (Settings → Payment gateways) holds that tenant's own keys; money goes straight to them. A charge is "pushed" to
 * the customer's phone (or, where the provider needs it, a hosted page link) and the result comes back by webhook.
 *
 * Providers:
 *   flutterwave  mobile money in Uganda, Tanzania, Rwanda, Ghana, Zambia, Cameroon, Côte d'Ivoire, Senegal; Kenya M-Pesa
 *   paystack     mobile money in Ghana and Kenya; hosted checkout (card, bank transfer) in Nigeria, South Africa and the rest
 *   azampay      Tanzania: M-Pesa, Tigo Pesa, Airtel Money, Halopesa, Azampesa
 *   yopayments   Uganda: MTN Mobile Money and Airtel Money
 *   chapa        Ethiopia: telebirr, CBE Birr, M-Pesa Ethiopia, bank and card (hosted checkout)
 *   paychangu    Malawi: Airtel Money, TNM Mpamba and card (hosted checkout)
 *   mtnmomo      MTN MoMo direct (Uganda, Ghana, Rwanda, Zambia, Cameroon, Côte d'Ivoire): MTN's own Request to Pay
 *   airtel       Airtel Money direct (Uganda, Tanzania, Rwanda, Zambia, Malawi, Kenya): Airtel's own collections API
 *   mpesatz      Vodacom M-Pesa Tanzania direct (M-Pesa OpenAPI C2B)
 *   pesapal      Pesapal hosted checkout (Kenya, Uganda, Tanzania, Rwanda, Zambia, Malawi): mobile money and cards
 *
 * A payment is never credited because a webhook said so. Flutterwave and Paystack are asked directly (their verify
 * endpoints) before anything is applied; AzamPay and Yo! carry no checkable signature, so their callbacks are only
 * accepted on a URL holding the gateway's own secret, and the amount credited is always the one recorded when the charge
 * was started, never one the callback claims.
 */
export const AFRICA_PROVIDERS = ['flutterwave', 'paystack', 'azampay', 'yopayments', 'chapa', 'paychangu', 'mtnmomo', 'airtel', 'mpesatz', 'pesapal'];

/**
 * The gateways an ISP in each country may add, best first. An ISP only sees and saves its own country's; the platform
 * owner's platform gateways are not limited. Kept in step with COUNTRY_GATEWAYS on the Payment gateways page.
 */
export const COUNTRY_GATEWAYS = {
  KE: ['daraja', 'piggyback_till', 'kopokopo', 'airtel', 'pesapal', 'flutterwave', 'paystack', 'bankstk', 'manual_till'],
  UG: ['mtnmomo', 'airtel', 'yopayments', 'pesapal', 'flutterwave'],
  TZ: ['mpesatz', 'airtel', 'azampay', 'pesapal', 'flutterwave'],
  RW: ['mtnmomo', 'airtel', 'pesapal', 'flutterwave'],
  GH: ['mtnmomo', 'paystack', 'flutterwave'],
  NG: ['paystack', 'flutterwave'],
  ZM: ['mtnmomo', 'airtel', 'pesapal', 'flutterwave'],
  ZA: ['paystack', 'flutterwave'],
  MW: ['paychangu', 'airtel', 'pesapal'],
  ET: ['chapa'],
  CM: ['mtnmomo', 'flutterwave'],
  CI: ['mtnmomo', 'flutterwave'],
  SN: ['flutterwave'],
};
export const gatewaysFor = (country) => COUNTRY_GATEWAYS[String(country || 'KE').toUpperCase()] ?? ['flutterwave', 'paystack'];
/** hotspot_settings.payment_method → the gateway it uses. */
export const HOTSPOT_METHOD_GATEWAY = { paybill: 'daraja', till: 'manual_till', piggyback: 'piggyback_till', kopokopo: 'kopokopo', bankstk: 'bankstk' };
export const AFRICA_GATEWAY_NAMES = { mtnmomo: 'MTN MoMo', airtel: 'Airtel Money', mpesatz: 'Vodacom M-Pesa', pesapal: 'Pesapal', flutterwave: 'Flutterwave', paystack: 'Paystack', azampay: 'AzamPay', yopayments: 'Yo! Payments', chapa: 'Chapa', paychangu: 'PayChangu', daraja: 'M-Pesa Paybill (Daraja)', piggyback_till: 'Till / Bank', kopokopo: 'KopoKopo', bankstk: 'Bank STK push', manual_till: 'Till without API' };

/** Credentials each provider needs, for the "test" button and for validation. */
export const REQUIRED = {
  flutterwave: ['secret_key'],
  paystack: ['secret_key'],
  azampay: ['app_name', 'client_id', 'client_secret', 'token_key'],
  yopayments: ['api_username', 'api_password'],
  chapa: ['secret_key'],
  paychangu: ['secret_key'],
  mtnmomo: ['subscription_key', 'api_user', 'api_key'],
  airtel: ['client_id', 'client_secret'],
  mpesatz: ['api_key', 'public_key', 'service_provider_code'],
  pesapal: ['consumer_key', 'consumer_secret'],
};

const http = axios.create({ timeout: 25000 });

const txRef = () => `vl-${crypto.randomBytes(9).toString('hex')}`;
const isSandbox = (c) => /^(1|true|yes|sandbox)$/i.test(String(c?.sandbox ?? ''));

/** Which network a number belongs to, by its first digits after the country code, where the aggregator needs to be told. */
const NETWORKS = {
  UG: [[/^256(77|78|76|39)/, 'MTN'], [/^256(70|75|74|20)/, 'AIRTEL']],
  TZ: [[/^255(74|75|76)/, 'VODACOM'], [/^255(71|65|67|77)/, 'TIGO'], [/^255(68|69|78)/, 'AIRTEL'], [/^255(61|62)/, 'HALOPESA']],
  GH: [[/^233(24|54|55|59|53)/, 'MTN'], [/^233(20|50)/, 'VODAFONE'], [/^233(26|56|27|57)/, 'TIGO']],
  RW: [[/^250(78|79)/, 'MTN'], [/^250(72|73)/, 'AIRTEL']],
  ZM: [[/^260(96|76)/, 'MTN'], [/^260(97|77)/, 'AIRTEL']],
  MW: [[/^265(99|98)/, 'AIRTEL'], [/^265(88|89)/, 'TNM']],
};
function networkOf(country, msisdn, fallback) {
  for (const [re, name] of NETWORKS[country] ?? []) if (re.test(msisdn)) return name;
  return fallback || null;
}

/** The gateway to use for a tenant's charge, or null when none of these providers applies (the Kenyan paths carry on). */
export async function findGateway(tenantId, service = 'pppoe', provider = null) {
  const flag = service === 'hotspot' ? 'enabled_hotspot' : 'enabled_pppoe';
  const { rows } = await pool.query(
    `select * from tenant_payment_config
      where tenant_id=$1 and scope='tenant' and provider = any($2::text[]) and ${flag}
      order by is_default desc, id`, [tenantId, provider ? [provider] : AFRICA_PROVIDERS]);
  const gw = rows[0];
  if (!gw) return null;
  if (provider) return gw;
  // A Kenyan tenant with its own Daraja or KopoKopo gateway keeps it unless the new gateway was made the default.
  if ((await tenantCountry(tenantId)) === 'KE' && !gw.is_default) {
    const { rows: [k] } = await pool.query(
      "select 1 from tenant_payment_config where tenant_id=$1 and scope='tenant' and provider in ('daraja','kopokopo') and " + flag + ' limit 1', [tenantId]);
    if (k) return null;
  }
  return gw;
}

// ── Flutterwave ─────────────────────────────────────────────────────────────
const FLW_TYPE = {
  UG: 'mobile_money_uganda', TZ: 'mobile_money_tanzania', RW: 'mobile_money_rwanda', GH: 'mobile_money_ghana',
  ZM: 'mobile_money_zambia', CM: 'mobile_money_franco', CI: 'mobile_money_franco', SN: 'mobile_money_franco', KE: 'mpesa',
};
const flw = {
  async charge(creds, c) {
    const type = FLW_TYPE[c.country];
    if (!type) {
      // No mobile money here (Nigeria, South Africa…): a Flutterwave payment link for card, bank transfer or USSD.
      const { data } = await http.post('https://api.flutterwave.com/v3/payments', {
        tx_ref: c.txRef, amount: c.amount, currency: c.currency, redirect_url: ownCallback('flutterwave', c, creds),
        customer: { email: c.email, phonenumber: c.msisdn, name: c.name || 'Customer' },
        customizations: { title: 'Internet payment', description: c.description || 'Internet payment' },
      }, { headers: { Authorization: `Bearer ${creds.secret_key}` } }).catch((e) => ({ data: e.response?.data }));
      const link = data?.data?.link;
      if (!link) throw new Error(data?.message ?? 'Flutterwave did not accept the charge');
      return { redirectUrl: link, note: 'Open the link to pay by card, bank transfer or USSD' };
    }
    const body = {
      tx_ref: c.txRef, amount: c.amount, currency: c.currency, email: c.email, phone_number: c.msisdn,
      fullname: c.name || 'Customer',
    };
    const net = networkOf(c.country, c.msisdn, creds.default_network);
    if (net && c.country !== 'KE') body.network = net;
    if (c.country === 'UG' && !body.network) throw new Error('Could not tell whether that number is MTN or Airtel. Check the number.');
    const { data } = await http.post(`https://api.flutterwave.com/v3/charges?type=${type}`, body,
      { headers: { Authorization: `Bearer ${creds.secret_key}` } });
    if (data?.status !== 'success') throw new Error(data?.message ?? 'Flutterwave did not accept the charge');
    const redirect = data?.meta?.authorization?.redirect ?? null;
    return { redirectUrl: redirect, note: redirect ? 'Open the link to approve the payment' : 'Approve the payment on your phone' };
  },
  async verify(creds, stk) {
    const { data } = await http.get('https://api.flutterwave.com/v3/transactions/verify_by_reference',
      { params: { tx_ref: stk.checkout_id }, headers: { Authorization: `Bearer ${creds.secret_key}` } });
    const d = data?.data;
    if (data?.status !== 'success' || !d) return { state: 'pending' };
    if (d.status === 'successful') {
      if (Number(d.amount) + 0.001 < Number(stk.amount)) return { state: 'failed', desc: 'Amount paid is less than expected' };
      return { state: 'success', ref: d.flw_ref ?? String(d.id ?? stk.checkout_id) };
    }
    return d.status === 'failed' ? { state: 'failed', desc: d.processor_response ?? 'Payment failed' } : { state: 'pending' };
  },
  parse: (req) => ({ checkoutId: req.body?.data?.tx_ref ?? req.body?.txRef ?? null, claimed: String(req.body?.data?.status ?? req.body?.status ?? '').toLowerCase() }),
  async test(creds) {
    await http.get('https://api.flutterwave.com/v3/balances', { headers: { Authorization: `Bearer ${creds.secret_key}` } });
  },
};

// ── Paystack ────────────────────────────────────────────────────────────────
const PAYSTACK_MM = { GH: { MTN: 'mtn', VODAFONE: 'vod', TIGO: 'tgo' }, KE: { DEFAULT: 'mpesa' } };
const paystack = {
  async charge(creds, c) {
    const headers = { Authorization: `Bearer ${creds.secret_key}` };
    const subunit = Math.round(c.amount * 100);
    const mm = PAYSTACK_MM[c.country];
    if (mm) {
      const provider = c.country === 'KE' ? mm.DEFAULT : mm[networkOf('GH', c.msisdn, creds.default_network)];
      if (!provider) throw new Error('Could not tell which mobile money network that number is on.');
      const { data } = await http.post('https://api.paystack.co/charge', {
        email: c.email, amount: subunit, currency: c.currency, reference: c.txRef,
        mobile_money: { phone: `+${c.msisdn}`, provider },
      }, { headers });
      if (!data?.status) throw new Error(data?.message ?? 'Paystack did not accept the charge');
      const st = data?.data?.status;
      if (st === 'send_otp' || st === 'send_pin') throw new Error('This number needs an OTP to approve; use a different payment method for it.');
      return { redirectUrl: null, note: data?.data?.display_text ?? 'Approve the payment on your phone' };
    }
    // Everywhere else: a hosted checkout page (card, bank transfer, USSD) the customer opens.
    const { data } = await http.post('https://api.paystack.co/transaction/initialize', {
      email: c.email, amount: subunit, currency: c.currency, reference: c.txRef,
    }, { headers });
    if (!data?.status) throw new Error(data?.message ?? 'Paystack did not accept the charge');
    return { redirectUrl: data.data.authorization_url, note: 'Open the link to pay' };
  },
  async verify(creds, stk) {
    const { data } = await http.get(`https://api.paystack.co/transaction/verify/${encodeURIComponent(stk.checkout_id)}`,
      { headers: { Authorization: `Bearer ${creds.secret_key}` } });
    const d = data?.data;
    if (!d) return { state: 'pending' };
    if (d.status === 'success') {
      if (Number(d.amount) + 1 < Math.round(Number(stk.amount) * 100)) return { state: 'failed', desc: 'Amount paid is less than expected' };
      return { state: 'success', ref: String(d.id ?? d.reference ?? stk.checkout_id) };
    }
    return d.status === 'failed' || d.status === 'abandoned' ? { state: 'failed', desc: d.gateway_response ?? 'Payment failed' } : { state: 'pending' };
  },
  parse: (req) => ({ checkoutId: req.body?.data?.reference ?? null, claimed: String(req.body?.event ?? '') }),
  async test(creds) {
    await http.get('https://api.paystack.co/balance', { headers: { Authorization: `Bearer ${creds.secret_key}` } });
  },
};

// ── AzamPay (Tanzania) ──────────────────────────────────────────────────────
const azamTokens = new Map();   // gateway id -> { token, exp }
async function azamToken(gwId, creds) {
  const hit = azamTokens.get(gwId);
  if (hit && hit.exp > Date.now() + 60000) return hit.token;
  const base = isSandbox(creds) ? 'https://authenticator-sandbox.azampay.co.tz' : 'https://authenticator.azampay.co.tz';
  const { data } = await http.post(`${base}/AppRegistration/GenerateToken`,
    { appName: creds.app_name, clientId: creds.client_id, clientSecret: creds.client_secret });
  const token = data?.data?.accessToken;
  if (!token) throw new Error(data?.message ?? 'AzamPay refused the credentials');
  azamTokens.set(gwId, { token, exp: Date.parse(data?.data?.expire ?? '') || Date.now() + 50 * 60000 });
  return token;
}
const AZAM_PROVIDER = [[/^255(74|75|76)/, 'Mpesa'], [/^255(71|65|67|77)/, 'Tigo'], [/^255(68|69|78)/, 'Airtel'], [/^255(61|62)/, 'Halopesa']];
const azampay = {
  async charge(creds, c, gwId) {
    const token = await azamToken(gwId, creds);
    const provider = (AZAM_PROVIDER.find(([re]) => re.test(c.msisdn)) ?? [])[1];
    if (!provider) throw new Error('Could not tell which mobile money network that number is on.');
    const base = isSandbox(creds) ? 'https://sandbox.azampay.co.tz' : 'https://checkout.azampay.co.tz';
    const { data } = await http.post(`${base}/azampay/mno/checkout`, {
      accountNumber: c.msisdn, additionalProperties: {}, amount: String(Math.round(c.amount)), currency: c.currency,
      externalId: c.txRef, provider,
    }, { headers: { Authorization: `Bearer ${token}`, 'X-API-Key': creds.token_key } });
    if (data?.success === false) throw new Error(data?.message ?? 'AzamPay did not accept the charge');
    return { redirectUrl: null, note: 'Approve the payment on your phone', providerRef: data?.transactionId ?? null };
  },
  // No verify endpoint we can rely on: the callback is accepted only on the gateway's secret URL (see the webhook below).
  parse: (req) => {
    const b = req.body ?? {};
    return { checkoutId: b.utilityref ?? b.externalId ?? b.externalreference ?? null, claimed: String(b.transactionstatus ?? b.status ?? '').toLowerCase(), ref: b.reference ?? b.transid ?? b.mnoreference ?? null, phone: b.msisdn ?? null };
  },
  async test(creds, gwId) { await azamToken(gwId, creds); },
};

// ── Yo! Payments (Uganda) ───────────────────────────────────────────────────
const yoUrl = (c) => (isSandbox(c) ? 'https://sandbox.yo.co.ug/services/yopaymentsdev/task.php' : 'https://paymentsapi1.yo.co.ug/ybs/task.php');
const xml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const xmlField = (body, tag) => new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i').exec(body)?.[1]?.trim() ?? null;
const yopayments = {
  async charge(creds, c) {
    const base = process.env.BASE_URL ?? '';
    const ok = `${base}/webhooks/africa/yopayments/${c.gatewayId}/ok?k=${encodeURIComponent(creds.webhook_key)}`;
    const fail = `${base}/webhooks/africa/yopayments/${c.gatewayId}/fail?k=${encodeURIComponent(creds.webhook_key)}`;
    const body = '<?xml version="1.0" encoding="UTF-8"?><AutoCreate><Request>'
      + `<APIUsername>${xml(creds.api_username)}</APIUsername><APIPassword>${xml(creds.api_password)}</APIPassword>`
      + `<Method>acdepositfunds</Method><NonBlocking>TRUE</NonBlocking><Amount>${Math.round(c.amount)}</Amount>`
      + `<Account>${xml(c.msisdn)}</Account><Narrative>${xml(c.description || 'Internet payment')}</Narrative>`
      + `<ExternalReference>${xml(c.txRef)}</ExternalReference>`
      + `<InstantNotificationUrl>${xml(encodeURIComponent(ok))}</InstantNotificationUrl>`
      + `<FailureNotificationUrl>${xml(encodeURIComponent(fail))}</FailureNotificationUrl>`
      + '</Request></AutoCreate>';
    const { data } = await http.post(yoUrl(creds), body, { headers: { 'Content-Type': 'text/xml', 'Content-transfer-encoding': 'text' }, responseType: 'text' });
    const status = xmlField(data, 'Status');
    if (status !== 'OK') throw new Error(xmlField(data, 'StatusMessage') ?? xmlField(data, 'ErrorMessage') ?? 'Yo! Payments did not accept the charge');
    return { redirectUrl: null, note: 'Approve the payment on your phone', providerRef: xmlField(data, 'TransactionReference') };
  },
  parse: (req) => {
    const b = { ...(req.query ?? {}), ...(req.body ?? {}) };
    const outcome = String(req.params.outcome ?? '');
    return { checkoutId: b.external_ref ?? b.ExternalReference ?? null, providerRef: b.failed_transaction_reference ?? null,
      claimed: outcome === 'ok' ? 'success' : 'failed', ref: b.network_ref ?? null, phone: b.msisdn ?? null };
  },
  async test() { /* no read-only call to check the credentials with; the fields being present is all that can be said */ },
};

// ── Chapa (Ethiopia) and PayChangu (Malawi) ─────────────────────────────────
// Both are a hosted checkout: the customer opens a link and pays with their local wallet (telebirr, CBE Birr…; Airtel
// Money, TNM Mpamba…) or a card. Each payment carries its own callback address (the gateway's secret webhook URL), and a
// payment is only credited after asking the provider directly, whatever the callback said.
const ownCallback = (provider, c, creds) =>
  `${process.env.BASE_URL ?? ''}/webhooks/africa/${provider}/${c.gatewayId}?k=${encodeURIComponent(creds.webhook_key ?? '')}`;
const providerMessage = (data, fallback) => {
  const m = data?.message;
  if (!m) return fallback;
  return typeof m === 'string' ? m : Object.values(m).flat().join(' ');
};
const splitName = (name) => {
  const parts = String(name || 'Customer').trim().split(/\s+/);
  return { first: parts[0] || 'Customer', last: parts.slice(1).join(' ') || 'Customer' };
};
// "Not found yet" from a verify call means the customer has not paid yet, not that the payment failed.
const stillWaiting = (e) => [400, 404].includes(e?.response?.status);

const chapa = {
  async charge(creds, c) {
    if (!['ETB', 'USD'].includes(c.currency)) throw new Error('Chapa takes Ethiopian birr (ETB) or US dollars only. Set the currency under Settings → General.');
    const n = splitName(c.name);
    const { data } = await http.post('https://api.chapa.co/v1/transaction/initialize', {
      amount: String(c.amount), currency: c.currency, email: c.email, first_name: n.first, last_name: n.last,
      tx_ref: c.txRef, callback_url: ownCallback('chapa', c, creds),
    }, { headers: { Authorization: `Bearer ${creds.secret_key}` } }).catch((e) => ({ data: e.response?.data }));
    const url = data?.data?.checkout_url;
    if (!url) throw new Error(providerMessage(data, 'Chapa did not accept the charge'));
    return { redirectUrl: url, note: 'Open the link to pay with telebirr, CBE Birr, M-Pesa or card' };
  },
  async verify(creds, stk) {
    let data;
    try {
      ({ data } = await http.get(`https://api.chapa.co/v1/transaction/verify/${encodeURIComponent(stk.checkout_id)}`,
        { headers: { Authorization: `Bearer ${creds.secret_key}` } }));
    } catch (e) {
      if (stillWaiting(e)) return { state: 'pending' };
      throw e;
    }
    const d = data?.data;
    const st = String(d?.status ?? '').toLowerCase();
    if (st === 'success') {
      if (Number(d.amount) + 0.01 < Number(stk.amount)) return { state: 'failed', desc: 'Amount paid is less than expected' };
      return { state: 'success', ref: String(d.reference ?? stk.checkout_id) };
    }
    return ['failed', 'cancelled', 'canceled'].includes(st) ? { state: 'failed', desc: 'Payment was not completed' } : { state: 'pending' };
  },
  parse: (req) => {
    const b = { ...(req.query ?? {}), ...(req.body ?? {}) };
    return { checkoutId: b.tx_ref ?? b.trx_ref ?? null, claimed: String(b.status ?? b.event ?? '').toLowerCase() };
  },
  async test(creds) {
    await http.get('https://api.chapa.co/v1/banks', { headers: { Authorization: `Bearer ${creds.secret_key}` } });
  },
};

const paychangu = {
  async charge(creds, c) {
    if (!['MWK', 'USD'].includes(c.currency)) throw new Error('PayChangu takes Malawian kwacha (MWK) or US dollars only. Set the currency under Settings → General.');
    const n = splitName(c.name);
    const back = ownCallback('paychangu', c, creds);
    const { data } = await http.post('https://api.paychangu.com/payment', {
      amount: Math.round(c.amount), currency: c.currency, email: c.email, first_name: n.first, last_name: n.last,
      tx_ref: c.txRef, callback_url: back, return_url: back,
      customization: { title: 'Internet payment', description: c.description || 'Internet payment' },
    }, { headers: { Authorization: `Bearer ${creds.secret_key}`, Accept: 'application/json' } }).catch((e) => ({ data: e.response?.data }));
    const url = data?.data?.checkout_url;
    if (!url) throw new Error(providerMessage(data, 'PayChangu did not accept the charge'));
    return { redirectUrl: url, note: 'Open the link to pay with Airtel Money, TNM Mpamba or card' };
  },
  async verify(creds, stk) {
    let data;
    try {
      ({ data } = await http.get(`https://api.paychangu.com/verify-payment/${encodeURIComponent(stk.checkout_id)}`,
        { headers: { Authorization: `Bearer ${creds.secret_key}`, Accept: 'application/json' } }));
    } catch (e) {
      if (stillWaiting(e)) return { state: 'pending' };
      throw e;
    }
    const d = data?.data;
    const st = String(d?.status ?? '').toLowerCase();
    if (st === 'success') {
      if (Number(d.amount) + 0.5 < Number(stk.amount)) return { state: 'failed', desc: 'Amount paid is less than expected' };
      return { state: 'success', ref: String(d.reference ?? stk.checkout_id) };
    }
    return ['failed', 'cancelled', 'canceled'].includes(st) ? { state: 'failed', desc: 'Payment was not completed' } : { state: 'pending' };
  },
  parse: (req) => {
    const b = { ...(req.query ?? {}), ...(req.body ?? {}) };
    return { checkoutId: b.tx_ref ?? b.data?.tx_ref ?? null, claimed: String(b.status ?? '').toLowerCase() };
  },
  async test(creds) {
    // No read-only "who am I" call: ask about a payment that does not exist. A refused key says so; "not found" means the key works.
    try {
      await http.get('https://api.paychangu.com/verify-payment/vl-key-check', { headers: { Authorization: `Bearer ${creds.secret_key}`, Accept: 'application/json' } });
    } catch (e) {
      if ([401, 403].includes(e?.response?.status)) throw new Error('PayChangu refused the secret key');
    }
  },
};

// ── Direct operator APIs: MTN MoMo, Airtel Money, Vodacom M-Pesa Tanzania ──────
// The Daraja of each country: the operator itself pushes the prompt to the customer's phone and the money lands in the
// ISP's own merchant wallet, no aggregator in between. Every payment is checked with the operator before it is credited.
const tokenCache = new Map();   // `${provider}:${gateway id}:${extra}` -> { token, exp }
const cached = async (key, make) => {
  const hit = tokenCache.get(key);
  if (hit && hit.exp > Date.now() + 60000) return hit.token;
  const { token, ttl } = await make();
  tokenCache.set(key, { token, exp: Date.now() + ttl * 1000 });
  return token;
};
const apiError = (e, fallback) => {
  const d = e?.response?.data;
  const m = d?.message ?? d?.status?.message ?? d?.error_description ?? d?.error?.message ?? d?.output_ResponseDesc ?? d?.reason;
  return new Error(typeof m === 'string' && m ? m : (typeof d === 'string' && d.trim() ? d.trim().slice(0, 200) : fallback));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wrongNetwork = (country, msisdn, want, label) => {
  const net = networkOf(country, msisdn, null);
  if (net && net !== want) throw Object.assign(new Error(`That number is not on ${label}. Use a number registered on ${label}.`), { status: 400 });
};

// MTN MoMo Open API (Collections → Request to Pay). Uganda, Ghana, Rwanda, Zambia, Cameroon, Côte d'Ivoire…
const MOMO_ENV = { UG: 'mtnuganda', GH: 'mtnghana', RW: 'mtnrwanda', ZM: 'mtnzambia', CM: 'mtncameroon', CI: 'mtnivorycoast', ZA: 'mtnsouthafrica' };
const momoBase = (creds) => String(creds.api_base ?? '').trim().replace(/\/+$/, '')
  || (isSandbox(creds) ? 'https://sandbox.momodeveloper.mtn.com' : 'https://proxy.momoapi.mtn.com');
const momoEnv = (creds, country) => (isSandbox(creds) ? 'sandbox' : String(creds.target_environment ?? '').trim() || MOMO_ENV[country]);
const momoToken = (gwId, creds) => cached(`momo:${gwId}:${creds.api_user}`, async () => {
  const basic = Buffer.from(`${String(creds.api_user).trim()}:${String(creds.api_key).trim()}`).toString('base64');
  const { data } = await http.post(`${momoBase(creds)}/collection/token/`, null, {
    headers: { Authorization: `Basic ${basic}`, 'Ocp-Apim-Subscription-Key': String(creds.subscription_key).trim() },
  }).catch((e) => { throw apiError(e, 'MTN refused the API user, API key or subscription key'); });
  if (!data?.access_token) throw new Error('MTN did not return an access token');
  return { token: data.access_token, ttl: Number(data.expires_in) || 3600 };
});
const momoHeaders = async (gwId, creds, country) => {
  const env = momoEnv(creds, country);
  if (!env) throw new Error(`MTN MoMo has no market set for ${COUNTRIES[country]?.name ?? country}. Fill in "Target environment" on the gateway.`);
  return {
    Authorization: `Bearer ${await momoToken(gwId, creds)}`,
    'X-Target-Environment': env,
    'Ocp-Apim-Subscription-Key': String(creds.subscription_key).trim(),
  };
};
const mtnmomo = {
  async charge(creds, c, gwId) {
    wrongNetwork(c.country, c.msisdn, 'MTN', 'MTN Mobile Money');
    const ref = crypto.randomUUID();
    const headers = { ...(await momoHeaders(gwId, creds, c.country)), 'X-Reference-Id': ref };
    // The sandbox only knows EUR; the callback host has to match the one MTN was given, so the sandbox goes without it.
    if (!isSandbox(creds)) headers['X-Callback-Url'] = ownCallback('mtnmomo', c, creds);
    await http.post(`${momoBase(creds)}/collection/v1_0/requesttopay`, {
      amount: String(c.amount), currency: isSandbox(creds) ? 'EUR' : c.currency, externalId: c.txRef,
      payer: { partyIdType: 'MSISDN', partyId: c.msisdn },
      payerMessage: String(c.description || 'Internet payment').slice(0, 150), payeeNote: 'Internet payment',
    }, { headers }).catch((e) => { throw apiError(e, 'MTN did not accept the payment request'); });
    return { redirectUrl: null, note: 'Approve the payment on your phone (enter your MoMo PIN)', providerRef: ref };
  },
  async verify(creds, stk) {
    const ref = stk.purpose?.provider_ref;
    if (!ref) return { state: 'pending' };
    let data;
    try {
      ({ data } = await http.get(`${momoBase(creds)}/collection/v1_0/requesttopay/${encodeURIComponent(ref)}`,
        { headers: await momoHeaders(stk.purpose?.gateway_id, creds, stk.purpose?.country) }));
    } catch (e) {
      if (stillWaiting(e)) return { state: 'pending' };
      throw e;
    }
    const st = String(data?.status ?? '').toUpperCase();
    if (st === 'SUCCESSFUL') {
      if (!isSandbox(creds) && Number(data.amount) + 0.01 < Number(stk.amount)) return { state: 'failed', desc: 'Amount paid is less than expected' };
      return { state: 'success', ref: String(data.financialTransactionId || ref) };
    }
    if (['FAILED', 'REJECTED', 'TIMEOUT', 'EXPIRED'].includes(st)) {
      const why = String(data?.reason?.code ?? data?.reason ?? '').replace(/_/g, ' ').toLowerCase();
      return { state: 'failed', desc: why ? `MTN: ${why}` : 'The payment was not approved' };
    }
    return { state: 'pending' };
  },
  parse: (req) => {
    const b = req.body ?? {};
    return { checkoutId: b.externalId ?? null, providerRef: b.referenceId ?? null, claimed: String(b.status ?? '').toLowerCase() };
  },
  async test(creds, gwId) { tokenCache.delete(`momo:${gwId}:${creds.api_user}`); await momoToken(gwId, creds); },
};

// Airtel Money Open API (Collections). Uganda, Tanzania, Rwanda, Zambia, Malawi, Kenya…
const airtelBase = (creds) => (isSandbox(creds) ? 'https://openapiuat.airtel.africa' : 'https://openapi.airtel.africa');
const airtelToken = (gwId, creds) => cached(`airtel:${gwId}:${creds.client_id}`, async () => {
  const { data } = await http.post(`${airtelBase(creds)}/auth/oauth2/token`, {
    client_id: String(creds.client_id).trim(), client_secret: String(creds.client_secret).trim(), grant_type: 'client_credentials',
  }, { headers: { 'Content-Type': 'application/json', Accept: '*/*' } })
    .catch((e) => { throw apiError(e, 'Airtel refused the client ID or client secret'); });
  if (!data?.access_token) throw new Error('Airtel did not return an access token');
  return { token: data.access_token, ttl: Number(data.expires_in) || 180 };
});
const airtelHeaders = async (gwId, creds, country, currency) => ({
  Authorization: `Bearer ${await airtelToken(gwId, creds)}`, 'X-Country': country, 'X-Currency': currency,
  'Content-Type': 'application/json', Accept: '*/*',
});
const airtel = {
  async charge(creds, c, gwId) {
    wrongNetwork(c.country, c.msisdn, 'AIRTEL', 'Airtel Money');
    const national = c.msisdn.slice((COUNTRIES[c.country]?.cc ?? '').length);
    const id = c.txRef.replace(/[^a-z0-9]/gi, '');   // Airtel takes letters and digits only
    const { data } = await http.post(`${airtelBase(creds)}/merchant/v1/payments/`, {
      reference: String(c.description || 'Internet payment').slice(0, 60),
      subscriber: { country: c.country, currency: c.currency, msisdn: national },
      transaction: { amount: c.amount, country: c.country, currency: c.currency, id },
    }, { headers: await airtelHeaders(gwId, creds, c.country, c.currency) })
      .catch((e) => { throw apiError(e, 'Airtel did not accept the payment request'); });
    if (data?.status?.success === false) throw new Error(data?.status?.message ?? 'Airtel did not accept the payment request');
    return { redirectUrl: null, note: 'Approve the payment on your phone (enter your Airtel Money PIN)', providerRef: id };
  },
  async verify(creds, stk) {
    const id = stk.purpose?.provider_ref;
    if (!id) return { state: 'pending' };
    let data;
    try {
      ({ data } = await http.get(`${airtelBase(creds)}/standard/v1/payments/${encodeURIComponent(id)}`,
        { headers: await airtelHeaders(stk.purpose?.gateway_id, creds, stk.purpose?.country, stk.purpose?.currency) }));
    } catch (e) {
      if (stillWaiting(e)) return { state: 'pending' };
      throw e;
    }
    const t = data?.data?.transaction ?? {};
    const st = String(t.status ?? '').toUpperCase();
    if (st === 'TS') return { state: 'success', ref: String(t.airtel_money_id || t.id || id) };
    if (['TF', 'TE', 'TR'].includes(st)) return { state: 'failed', desc: t.message ? `Airtel: ${t.message}` : 'The payment was not approved' };
    return { state: 'pending' };
  },
  parse: (req) => {
    const t = req.body?.transaction ?? {};
    return { checkoutId: null, providerRef: t.id ?? null, claimed: String(t.status_code ?? '').toLowerCase() };
  },
  async test(creds, gwId) { tokenCache.delete(`airtel:${gwId}:${creds.client_id}`); await airtelToken(gwId, creds); },
};

// Vodacom M-Pesa Tanzania (M-Pesa OpenAPI, C2B single stage). The API key and session are sent RSA-encrypted with the
// public key from the Vodacom portal. The request is held open until the customer answers, so the answer is handled in
// the background and the payer's page polls as usual.
const MPESA_TZ = (creds) => `https://openapi.m-pesa.com/${isSandbox(creds) ? 'sandbox' : 'openapi'}/ipg/v2/vodacomTZN`;
const vodaBearer = (creds, text) => {
  const raw = String(creds.public_key ?? '').replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const pem = `-----BEGIN PUBLIC KEY-----\n${raw.match(/.{1,64}/g)?.join('\n') ?? ''}\n-----END PUBLIC KEY-----`;
  return `Bearer ${crypto.publicEncrypt({ key: pem, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(String(text))).toString('base64')}`;
};
const vodaSession = (gwId, creds) => cached(`mpesatz:${gwId}`, async () => {
  const { data } = await http.get(`${MPESA_TZ(creds)}/getSession/`, { headers: { Authorization: vodaBearer(creds, String(creds.api_key).trim()), Origin: '*' } })
    .catch((e) => { throw apiError(e, 'Vodacom refused the API key or public key'); });
  if (!data?.output_SessionID) throw new Error(data?.output_ResponseDesc ?? 'Vodacom did not open a session');
  await sleep(3000);   // a new session takes a moment before Vodacom accepts it
  return { token: data.output_SessionID, ttl: 50 * 60 };
});
const vodaConv = () => crypto.randomBytes(12).toString('hex');
const mpesatz = {
  async charge(creds, c, gwId) {
    wrongNetwork(c.country, c.msisdn, 'VODACOM', 'Vodacom M-Pesa');
    if (c.country !== 'TZ') throw new Error('Vodacom M-Pesa here is for Tanzania only.');
    const session = await vodaSession(gwId, creds);
    const reference = c.txRef.replace(/[^a-z0-9]/gi, '').slice(-20);
    const call = axios.post(`${MPESA_TZ(creds)}/c2bPayment/singleStage/`, {
      input_Amount: String(Math.round(c.amount)), input_Country: 'TZN', input_Currency: 'TZS',
      input_CustomerMSISDN: c.msisdn, input_ServiceProviderCode: String(creds.service_provider_code).trim(),
      input_ThirdPartyConversationID: vodaConv(), input_TransactionReference: reference,
      input_PurchasedItemsDesc: String(c.description || 'Internet payment').slice(0, 60),
    }, { headers: { Authorization: vodaBearer(creds, session), Origin: '*' }, timeout: 180000 })
      .then(({ data }) => (data?.output_ResponseCode === 'INS-0' ? { state: 'success' } : { state: 'failed', desc: data?.output_ResponseDesc ?? 'The payment was not approved' }))
      .catch((e) => ({ state: 'failed', desc: apiError(e, 'The payment was not approved').message }));
    // An instant refusal (bad number, wrong shortcode) is shown at once; anything slower is the customer deciding.
    const early = await Promise.race([call, sleep(5000).then(() => null)]);
    if (early?.state === 'failed') throw new Error(`Vodacom: ${early.desc}`);
    call.then(async (r) => {
      await sleep(1500);   // the request row is written right after this returns
      await handleStkResult('mpesatz', c.txRef, r.state === 'success' ? 0 : 1, r.desc ?? r.state, { ref: c.txRef, phone: c.msisdn });
    }).catch((e) => console.error('mpesatz result:', e.message));
    return { redirectUrl: null, note: 'Approve the payment on your phone (enter your M-Pesa PIN)', providerRef: reference };
  },
  async verify(creds, stk) {
    const reference = stk.purpose?.provider_ref;
    if (!reference) return { state: 'pending' };
    try {
      const session = await vodaSession(stk.purpose?.gateway_id, creds);
      const { data } = await http.get(`${MPESA_TZ(creds)}/queryTransactionStatus/`, {
        params: { input_QueryReference: reference, input_ServiceProviderCode: String(creds.service_provider_code).trim(), input_ThirdPartyConversationID: vodaConv(), input_Country: 'TZN' },
        headers: { Authorization: vodaBearer(creds, session), Origin: '*' },
      });
      const st = String(data?.output_ResponseTransactionStatus ?? '').toLowerCase();
      if (st === 'completed') return { state: 'success', ref: stk.checkout_id };
      if (['failed', 'cancelled', 'expired', 'declined'].includes(st)) return { state: 'failed', desc: 'The payment was not approved' };
    } catch { /* not known yet: keep waiting */ }
    return { state: 'pending' };
  },
  parse: (req) => ({ checkoutId: null, providerRef: req.body?.input_ThirdPartyReference ?? req.body?.input_TransactionReference ?? null, claimed: '' }),
  async test(creds, gwId) { tokenCache.delete(`mpesatz:${gwId}`); await vodaSession(gwId, creds); },
};

// ── Pesapal (Kenya, Uganda, Tanzania, Rwanda, Zambia, Malawi) ─────────────────
// Hosted checkout: the customer opens a link and pays with M-Pesa, MTN, Airtel, Tigo Pesa or a card. Pesapal is told our
// address once (its "IPN") and the payment is only credited after asking Pesapal for its status.
const pesapalBase = (creds) => (isSandbox(creds) ? 'https://cybqa.pesapal.com/pesapalv3' : 'https://pay.pesapal.com/v3');
const pesapalToken = (gwId, creds) => cached(`pesapal:${gwId}:${creds.consumer_key}`, async () => {
  const { data } = await http.post(`${pesapalBase(creds)}/api/Auth/RequestToken`,
    { consumer_key: String(creds.consumer_key).trim(), consumer_secret: String(creds.consumer_secret).trim() },
    { headers: { Accept: 'application/json', 'Content-Type': 'application/json' } })
    .catch((e) => { throw apiError(e, 'Pesapal refused the consumer key or secret'); });
  if (!data?.token) throw new Error(data?.error?.message ?? data?.message ?? 'Pesapal refused the consumer key or secret');
  return { token: data.token, ttl: 4 * 60 };
});
const pesapalHeaders = async (gwId, creds) => ({ Authorization: `Bearer ${await pesapalToken(gwId, creds)}`, Accept: 'application/json', 'Content-Type': 'application/json' });
const pesapal = {
  async charge(creds, c, gwId) {
    const headers = await pesapalHeaders(gwId, creds);
    const back = ownCallback('pesapal', c, creds);
    let ipn = creds.ipn_id && creds.ipn_url === back ? creds.ipn_id : null;
    if (!ipn) {
      const { data } = await http.post(`${pesapalBase(creds)}/api/URLSetup/RegisterIPN`, { url: back, ipn_notification_type: 'POST' }, { headers })
        .catch((e) => { throw apiError(e, 'Pesapal did not accept our confirmation address'); });
      ipn = data?.ipn_id;
      if (!ipn) throw new Error(data?.error?.message ?? 'Pesapal did not accept our confirmation address');
      await pool.query('update tenant_payment_config set credentials = credentials || $2::jsonb where id=$1', [gwId, JSON.stringify({ ipn_id: ipn, ipn_url: back })]);
    }
    const n = splitName(c.name);
    const { data } = await http.post(`${pesapalBase(creds)}/api/Transactions/SubmitOrderRequest`, {
      id: c.txRef, currency: c.currency, amount: c.amount, description: String(c.description || 'Internet payment').slice(0, 100),
      callback_url: back, notification_id: ipn,
      billing_address: { phone_number: c.msisdn, email_address: c.email, country_code: c.country, first_name: n.first, last_name: n.last },
    }, { headers }).catch((e) => { throw apiError(e, 'Pesapal did not accept the payment'); });
    if (!data?.redirect_url) throw new Error(data?.error?.message ?? data?.message ?? 'Pesapal did not accept the payment');
    return { redirectUrl: data.redirect_url, note: 'Open the link to pay with mobile money or card', providerRef: data.order_tracking_id ?? null };
  },
  async verify(creds, stk) {
    const tracking = stk.purpose?.provider_ref;
    if (!tracking) return { state: 'pending' };
    let data;
    try {
      ({ data } = await http.get(`${pesapalBase(creds)}/api/Transactions/GetTransactionStatus`,
        { params: { orderTrackingId: tracking }, headers: await pesapalHeaders(stk.purpose?.gateway_id, creds) }));
    } catch (e) {
      if (stillWaiting(e)) return { state: 'pending' };
      throw e;
    }
    const code = Number(data?.status_code);
    if (code === 1) {
      if (Number(data.amount) + 0.01 < Number(stk.amount)) return { state: 'failed', desc: 'Amount paid is less than expected' };
      return { state: 'success', ref: String(data.confirmation_code || tracking) };
    }
    if (code === 2 || code === 3) return { state: 'failed', desc: data?.payment_status_description ? `Pesapal: ${data.payment_status_description}` : 'The payment was not completed' };
    return { state: 'pending' };
  },
  parse: (req) => {
    const b = { ...(req.query ?? {}), ...(req.body ?? {}) };
    return { checkoutId: b.OrderMerchantReference ?? b.orderMerchantReference ?? null, providerRef: b.OrderTrackingId ?? b.orderTrackingId ?? null, claimed: '' };
  },
  async test(creds, gwId) { tokenCache.delete(`pesapal:${gwId}:${creds.consumer_key}`); await pesapalToken(gwId, creds); },
};

const ADAPTERS = { flutterwave: flw, paystack, azampay, yopayments, chapa, paychangu, mtnmomo, airtel, mpesatz, pesapal };

/** "Is this credential set accepted by the provider?" — null when fine, otherwise the problem in words. */
export async function testCredentials(provider, gwId, creds) {
  try { await ADAPTERS[provider]?.test(creds, gwId); return null; } catch (e) { return e.response?.data?.message ?? e.message; }
}

/**
 * Start a payment from the customer's phone: normalise the number for the tenant's country, ask the provider to charge
 * it, and record the attempt in stk_requests (the same table every other gateway uses, so the status polling, the
 * hotspot voucher and the PPPoE renewal all work unchanged).
 */
export async function africaStk(tenantId, gw, { phone, amount, accountRef, description, email, name, purpose, forTenantId, country: forCountry, currency: forCurrency }) {
  const adapter = ADAPTERS[gw.provider];
  if (!adapter) throw new Error(`Unknown payment provider ${gw.provider}`);
  const creds = { ...(gw.credentials ?? {}) };
  // A licence payment runs on the platform's gateway but is charged in the paying ISP's own country and currency.
  const country = forCountry ?? await tenantCountry(tenantId);
  const { rows: [t] } = await pool.query('select currency, subdomain from tenants where id=$1', [tenantId]);
  // A tenant outside Kenya who never changed the currency still on the default KES is charged in their country's own.
  let currency = String(forCurrency ?? t?.currency ?? 'KES').trim();
  if (!forCurrency && country !== 'KE' && currency === 'KES') currency = COUNTRIES[country]?.currency ?? currency;
  // Whole units only for currencies without cents; the amount recorded is the amount charged.
  const ZERO_DECIMAL = new Set(['UGX', 'TZS', 'RWF', 'XAF', 'XOF']);
  const charged = ZERO_DECIMAL.has(currency) ? Math.round(Number(amount)) : Math.round(Number(amount) * 100) / 100;
  const msisdn = normaliseMsisdn(phone, country);
  if (!msisdn) throw Object.assign(new Error(`That does not look like a ${COUNTRIES[country]?.name ?? ''} mobile number`), { status: 400 });

  // The webhook secret rides in the callback URL; made once and kept on the gateway.
  if (!creds.webhook_key) {
    creds.webhook_key = crypto.randomBytes(16).toString('hex');
    await pool.query('update tenant_payment_config set credentials = credentials || $2::jsonb where id=$1', [gw.id, JSON.stringify({ webhook_key: creds.webhook_key })]);
  }
  const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();
  const ref = txRef();
  const ctx = {
    gatewayId: gw.id, txRef: ref, amount: charged, currency, country, msisdn, description, name,
    email: email || `${String(accountRef ?? 'customer').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'customer'}@${t?.subdomain ?? 'pay'}.${root}`,
  };
  const out = await adapter.charge(creds, ctx, gw.id);
  await pool.query(
    `insert into stk_requests (tenant_id, provider, checkout_id, phone, amount, purpose)
     values ($1,$2,$3,$4,$5,$6)`,
    [tenantId, gw.provider, ref, msisdn, charged, { ...(purpose ?? {}), gateway_id: gw.id, provider_ref: out.providerRef ?? null, country, currency }]);
  return { checkoutId: ref, redirectUrl: out.redirectUrl ?? null, note: out.note ?? null };
}

/**
 * Ask the provider about a payment still waiting, and settle it if it has gone through. Used when the payer's page
 * polls, so a payment confirms even where the webhook was never set up in the provider's dashboard.
 */
export async function checkPending(stk) {
  const adapter = ADAPTERS[stk.provider];
  if (!adapter?.verify || stk.status !== 'pending') return;
  const { rows: [gw] } = await pool.query('select * from tenant_payment_config where id=$1', [stk.purpose?.gateway_id]);
  if (!gw) return;
  const result = await adapter.verify(gw.credentials ?? {}, stk);
  if (result.state === 'pending') return;
  await handleStkResult(stk.provider, stk.checkout_id, result.state === 'success' ? 0 : 1, result.desc ?? result.state,
    { ref: result.ref ?? stk.checkout_id, phone: stk.phone });
}

/** The URL a tenant pastes into the provider's dashboard so confirmations reach us. */
export async function webhookUrl(gw) {
  const creds = gw.credentials ?? {};
  let key = creds.webhook_key;
  if (!key) {
    key = crypto.randomBytes(16).toString('hex');
    await pool.query('update tenant_payment_config set credentials = credentials || $2::jsonb where id=$1', [gw.id, JSON.stringify({ webhook_key: key })]);
  }
  const base = process.env.BASE_URL ?? '';
  return `${base}/webhooks/africa/${gw.provider}/${gw.id}?k=${key}`;
}

// ── confirmations ───────────────────────────────────────────────────────────
export const router = express.Router();
router.use(express.urlencoded({ extended: false }));

const sameKey = (given, expected) => {
  const a = Buffer.from(String(given ?? ''));
  const b = Buffer.from(String(expected ?? ''));
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
};

async function confirm(req) {
  const { provider, gatewayId } = req.params;
  const adapter = ADAPTERS[provider];
  if (!adapter) return;
  const { rows: [gw] } = await pool.query('select * from tenant_payment_config where id=$1 and provider=$2', [gatewayId, provider]);
  if (!gw || !sameKey(req.query.k, gw.credentials?.webhook_key)) {
    console.error(`africa webhook: rejected request to ${provider}/${gatewayId} from ${req.ip}`);
    return;
  }
  const info = adapter.parse(req);
  let { rows: [stk] } = info.checkoutId
    ? await pool.query('select * from stk_requests where tenant_id=$1 and provider=$2 and checkout_id=$3', [gw.tenant_id, provider, info.checkoutId])
    : { rows: [] };
  if (!stk && info.providerRef) {
    ({ rows: [stk] } = await pool.query(
      "select * from stk_requests where tenant_id=$1 and provider=$2 and purpose->>'provider_ref' = $3", [gw.tenant_id, provider, info.providerRef]));
  }
  if (!stk) { console.error(`africa webhook: no pending request for ${provider} ${info.checkoutId ?? info.providerRef}`); return; }
  await pool.query('update tenant_payment_config set last_callback_at = now() where id=$1', [gw.id]);

  let result;
  if (adapter.verify) {
    result = await adapter.verify(gw.credentials, stk);   // asked of the provider, whatever the callback claimed
  } else {
    const ok = /success|succeed|complete|paid|ok/.test(info.claimed) && !/fail|error|cancel/.test(info.claimed);
    result = ok ? { state: 'success', ref: info.ref ?? stk.checkout_id } : { state: 'failed', desc: 'The payment was not completed' };
  }
  if (result.state === 'pending') return;
  await handleStkResult(provider, stk.checkout_id, result.state === 'success' ? 0 : 1, result.desc ?? result.state,
    { ref: result.ref ?? stk.checkout_id, phone: info.phone ?? stk.phone });
}

router.all(['/:provider/:gatewayId', '/:provider/:gatewayId/:outcome'], (req, res) => {
  // Chapa, PayChangu, Pesapal and Flutterwave links send the customer's browser back here after paying: give them a page, not JSON.
  if (req.method === 'GET' && req.accepts(['json', 'html']) === 'html') {
    res.status(200).type('html').send('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Payment</title>'
      + '<body style="font-family:system-ui,sans-serif;text-align:center;padding:18vh 20px;color:#161a17"><h2>Thank you</h2>'
      + '<p>Your payment is being confirmed. You can close this page and go back.</p></body>');
  } else {
    res.status(200).json({ ok: true });   // acknowledge at once; the work happens after
  }
  confirm(req).catch((e) => console.error('africa webhook:', e.message));
});
