import { pool } from './db.js';
import { COUNTRIES } from './phone.js';

/**
 * What the platform charges an ISP for its licence, per country and in that country's own currency.
 *
 * Kenya's figures are the long-standing ones (KES 15 per active PPPoE customer, 3% of hotspot sales, tiers of
 * 1,000 / 2,000 / 3,000 on under 10,000 / up to 20,000 / over 20,000 collected, KES 1,000 activation). Every other
 * country uses its own row in platform_country_prices once the platform owner saves one (admin console → Licence
 * pricing); until then it falls back to the same numbers read in its own currency, and the console flags it as unset.
 *
 * Read through a short cache, and never fatal: a database without the table yet behaves exactly as before.
 */

const kenya = () => ({
  pppoeRate: 15, hotspotPct: 3,
  tier1UpTo: 10000, tier1Fee: 1000, tier2UpTo: 20000, tier2Fee: 2000, tier3Fee: 3000,
  activation: Number(process.env.TENANT_ACTIVATION_FEE ?? 1000),
});

/**
 * Every other country's starting figures: Kenya's converted at the rates of 4–8 Dec 2026 (USD = KES 130.14; per KES:
 * UGX 32.96, TZS 20.63, RWF 11.35, GHS 0.0917, NGN 10.63, ZMW 0.163, ZAR 0.134, MWK 13.32, ETB ~1.26, XAF/XOF ~4.43)
 * and rounded to amounts that read naturally in each currency. The hotspot share stays 3% everywhere. A row saved in
 * the console replaces these.
 */
const LOCAL = {
  UG: { pppoeRate: 500, tier1UpTo: 330000, tier1Fee: 33000, tier2UpTo: 660000, tier2Fee: 66000, tier3Fee: 100000, activation: 33000 },
  TZ: { pppoeRate: 330, tier1UpTo: 200000, tier1Fee: 20000, tier2UpTo: 400000, tier2Fee: 40000, tier3Fee: 60000, activation: 20000 },
  RW: { pppoeRate: 180, tier1UpTo: 115000, tier1Fee: 11500, tier2UpTo: 230000, tier2Fee: 23000, tier3Fee: 35000, activation: 11000 },
  GH: { pppoeRate: 1.5, tier1UpTo: 900, tier1Fee: 90, tier2UpTo: 1800, tier2Fee: 180, tier3Fee: 270, activation: 90 },
  NG: { pppoeRate: 170, tier1UpTo: 105000, tier1Fee: 10500, tier2UpTo: 210000, tier2Fee: 21000, tier3Fee: 32000, activation: 10600 },
  ZM: { pppoeRate: 2.6, tier1UpTo: 1600, tier1Fee: 160, tier2UpTo: 3200, tier2Fee: 320, tier3Fee: 480, activation: 160 },
  ZA: { pppoeRate: 2.1, tier1UpTo: 1350, tier1Fee: 135, tier2UpTo: 2700, tier2Fee: 270, tier3Fee: 400, activation: 130 },
  MW: { pppoeRate: 210, tier1UpTo: 135000, tier1Fee: 13500, tier2UpTo: 270000, tier2Fee: 27000, tier3Fee: 40000, activation: 13000 },
  ET: { pppoeRate: 20, tier1UpTo: 12500, tier1Fee: 1250, tier2UpTo: 25000, tier2Fee: 2500, tier3Fee: 3750, activation: 1300 },
  CM: { pppoeRate: 70, tier1UpTo: 45000, tier1Fee: 4500, tier2UpTo: 90000, tier2Fee: 9000, tier3Fee: 13500, activation: 4400 },
  CI: { pppoeRate: 70, tier1UpTo: 45000, tier1Fee: 4500, tier2UpTo: 90000, tier2Fee: 9000, tier3Fee: 13500, activation: 4400 },
  SN: { pppoeRate: 70, tier1UpTo: 45000, tier1Fee: 4500, tier2UpTo: 90000, tier2Fee: 9000, tier3Fee: 13500, activation: 4400 },
};

let cache = null;
let cachedAt = 0;
export const clearPriceCache = () => { cache = null; };

export async function allPrices() {
  if (cache && Date.now() - cachedAt < 60000) return cache;
  const rows = await pool.query('select * from platform_country_prices').then((r) => r.rows).catch(() => []);
  const out = {};
  for (const [code, c] of Object.entries(COUNTRIES)) {
    out[code] = { ...kenya(), ...(LOCAL[code] ?? {}), country: code, name: c.name, currency: c.currency, set: code === 'KE' || !!LOCAL[code] };
  }
  for (const r of rows) {
    const code = String(r.country).trim().toUpperCase();
    if (!out[code]) continue;
    out[code] = {
      ...out[code],
      currency: String(r.currency || out[code].currency).trim().toUpperCase(),
      pppoeRate: Number(r.pppoe_rate), hotspotPct: Number(r.hotspot_pct),
      tier1UpTo: Number(r.tier1_up_to), tier1Fee: Number(r.tier1_fee),
      tier2UpTo: Number(r.tier2_up_to), tier2Fee: Number(r.tier2_fee), tier3Fee: Number(r.tier3_fee),
      activation: Number(r.activation_fee), set: true, updatedAt: r.updated_at,
    };
  }
  cache = out;
  cachedAt = Date.now();
  return out;
}

export async function pricesFor(country) {
  const all = await allPrices();
  return all[String(country || 'KE').trim().toUpperCase()] ?? all.KE;
}

/** The activation (and reinstatement) fee for a tenant's country. `db` lets a caller inside a transaction use its client. */
export async function activationFeeFor(tenantId, db = pool) {
  const { rows: [t] } = await db.query('select country from tenants where id = $1', [tenantId]);
  return (await pricesFor(t?.country)).activation;
}

/** The tier bands of every country, as the JSON parameter the monthly-charges query reads them from. */
export async function tierParam() {
  const all = await allPrices();
  const m = {};
  // act: the country's activation fee, which is what a tenant's sign-up month is billed as (see FIGURES in charges.js).
  for (const [k, p] of Object.entries(all)) m[k] = { t1: p.tier1UpTo, f1: p.tier1Fee, t2: p.tier2UpTo, f2: p.tier2Fee, f3: p.tier3Fee, act: p.activation };
  return JSON.stringify(m);
}

// Flutterwave takes mobile money in these; Paystack offers a hosted checkout (card, bank, USSD) anywhere it operates.
const FLUTTERWAVE_MM = new Set(['UG', 'TZ', 'RW', 'GH', 'ZM', 'CM', 'CI', 'SN', 'KE']);

/**
 * How an ISP in this country pays its licence: Kenya by M-Pesa (the platform paybill), anywhere else through the
 * platform's own Flutterwave or Paystack gateway (admin console → Payment gateways). A gateway's code is the country it
 * takes licence payments for, or ALL for every country it can serve. null when nothing is set up for that country.
 */
export async function platformLicenceGateway(country) {
  return (await platformLicenceGateways(country))[0] ?? null;
}

/** What each licence gateway takes, in the words a paying ISP picks by. */
export const LICENCE_METHOD_LABEL = {
  mpesa: 'M-Pesa',
  flutterwave: 'Mobile money (Flutterwave)',
  paystack: 'Card, bank transfer or mobile money (Paystack)',
  chapa: 'telebirr, CBE Birr or card (Chapa)',
  paychangu: 'Airtel Money, TNM Mpamba or card (PayChangu)',
};

/**
 * Every platform gateway an ISP in this country can pay its licence through, best first: one saved for that
 * country, then the ones for ALL that can serve it. The ISP picks among them on its Licence page.
 */
export async function platformLicenceGateways(country) {
  const code = String(country || 'KE').trim().toUpperCase();
  const { rows } = await pool.query(
    `select * from tenant_payment_config
      where scope = 'platform' and provider in ('flutterwave', 'paystack', 'chapa', 'paychangu') order by id`).catch(() => ({ rows: [] }));
  const ONLY = { chapa: 'ET', paychangu: 'MW' };
  const canServe = (g) => (ONLY[g.provider] ? ONLY[g.provider] === code : g.provider === 'flutterwave' ? FLUTTERWAVE_MM.has(code) : true);
  const exact = rows.filter((g) => String(g.shortcode ?? '').trim().toUpperCase() === code && canServe(g));
  const any = rows.filter((g) => ['ALL', '*', ''].includes(String(g.shortcode ?? '').trim().toUpperCase()) && canServe(g));
  // Local wallets first (Chapa, PayChangu), then mobile money where Flutterwave has it, then a Paystack checkout.
  const rank = (g) => (ONLY[g.provider] ? 0 : g.provider === 'flutterwave' ? 1 : 2);
  const seen = new Set();
  return [...exact.sort((a, b) => rank(a) - rank(b)), ...any.sort((a, b) => rank(a) - rank(b))]
    .filter((g) => (seen.has(g.provider) ? false : seen.add(g.provider)));
}

/** Defaults for a brand-new tenant in this country: its currency, timezone and licence rates. */
export const TIMEZONES = {
  KE: 'Africa/Nairobi', UG: 'Africa/Kampala', TZ: 'Africa/Dar_es_Salaam', RW: 'Africa/Kigali', GH: 'Africa/Accra',
  NG: 'Africa/Lagos', ZM: 'Africa/Lusaka', ZA: 'Africa/Johannesburg', MW: 'Africa/Blantyre', ET: 'Africa/Addis_Ababa',
  CM: 'Africa/Douala', CI: 'Africa/Abidjan', SN: 'Africa/Dakar',
};
export async function signupDefaults(country) {
  const code = COUNTRIES[String(country ?? '').toUpperCase()] ? String(country).toUpperCase() : 'KE';
  const p = await pricesFor(code);
  return { country: code, currency: p.currency, timezone: TIMEZONES[code] ?? 'Africa/Nairobi', pppoeRate: p.pppoeRate, hotspotPct: p.hotspotPct };
}
