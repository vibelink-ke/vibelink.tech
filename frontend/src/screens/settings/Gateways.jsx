import React, { useEffect, useState } from 'react';
import { color, font, radius, cur } from '../../theme/tokens';
import { useStore } from '../../state/store';
import { useAction, ActionResult } from '../../ui/action';
import { api } from '../../api/client';
import { Badge, Button, Card, Empty, Field, Input, Modal, Screen, Select, Table, Toggle } from '../../ui/primitives';

/**
 * Payment gateway manager.
 *
 * A tenant can hold several shortcodes per channel — ISPs commonly run more than
 * one paybill — so this is a list, not a single form. One row per channel is the
 * default and that is the one charges go through (see `config()` in db.js).
 *
 * Secrets are never sent back to the browser: the API returns only the *names* of
 * the credential keys that are set. Leaving a secret field blank on edit keeps
 * whatever is already stored.
 */

/** Kept in CHANNELS for anything already saved, but no longer offered: the platform's own direct settlement replaces them. */
const RETIRED = ['bankstk', 'manual_till'];
/** Gateways outside Kenya: the code box holds a country, not a shortcode. */
const AFRICA = ["flutterwave", "paystack", "azampay", "yopayments", "chapa", "paychangu", "mtnmomo", "airtel", "mpesatz", "pesapal"];
const METHOD_ORDER = ['daraja', 'piggyback_till', 'kopokopo', 'mtnmomo', 'airtel', 'mpesatz', 'pesapal', 'flutterwave', 'paystack', 'azampay', 'yopayments', 'chapa', 'paychangu'];

/**
 * How people pay in each country the platform serves, and which gateway here collects it. Shown at the top of the
 * tenant's Payment gateways page for their own country, with a button to set up the recommended one.
 */
const ONE_COUNTRY = { chapa: 'ET', paychangu: 'MW', mpesatz: 'TZ' };
/** Every gateway an ISP in each country may add (the server enforces the same list, payments/africa.js COUNTRY_GATEWAYS). */
const COUNTRY_GATEWAYS = {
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
export const gatewaysFor = (country) => COUNTRY_GATEWAYS[country] ?? ['flutterwave', 'paystack'];
const LOCAL_METHODS = {
  KE: { methods: 'M-Pesa, Airtel Money, bank', gateways: ['daraja', 'piggyback_till', 'kopokopo', 'airtel', 'pesapal'] },
  UG: { methods: 'MTN Mobile Money, Airtel Money', gateways: ['mtnmomo', 'airtel', 'yopayments', 'pesapal', 'flutterwave'] },
  TZ: { methods: 'M-Pesa (Vodacom), Mixx by Yas (Tigo Pesa), Airtel Money, Halopesa', gateways: ['mpesatz', 'airtel', 'azampay', 'pesapal', 'flutterwave'] },
  RW: { methods: 'MTN Mobile Money, Airtel Money', gateways: ['mtnmomo', 'airtel', 'pesapal', 'flutterwave'] },
  GH: { methods: 'MTN Mobile Money, Telecel Cash, AirtelTigo Money', gateways: ['mtnmomo', 'paystack', 'flutterwave'] },
  NG: { methods: 'Bank transfer, cards, USSD', gateways: ['paystack', 'flutterwave'] },
  ZM: { methods: 'MTN Mobile Money, Airtel Money', gateways: ['mtnmomo', 'airtel', 'pesapal', 'flutterwave'] },
  ZA: { methods: 'Cards, instant EFT', gateways: ['paystack', 'flutterwave'] },
  MW: { methods: 'Airtel Money, TNM Mpamba, cards', gateways: ['paychangu', 'airtel', 'pesapal'] },
  ET: { methods: 'telebirr, CBE Birr, M-Pesa Ethiopia, bank transfer, cards', gateways: ['chapa'] },
  CM: { methods: 'MTN Mobile Money, Orange Money', gateways: ['mtnmomo', 'flutterwave'] },
  CI: { methods: 'MTN Mobile Money, Orange Money, Moov Money, Wave', gateways: ['mtnmomo', 'flutterwave'] },
  SN: { methods: 'Orange Money and other mobile money', gateways: ['flutterwave'] },
};

export const CHANNELS = {
  daraja: {
    name: 'M-Pesa Paybill (Daraja)',
    blurb: 'C2B confirmation plus STK push. Safaricom Daraja credentials.',
    codeLabel: 'Paybill / shortcode',
    fields: [
      { key: 'consumer_key', label: 'Consumer key', secret: true },
      { key: 'consumer_secret', label: 'Consumer secret', secret: true },
      { key: 'passkey', label: 'Passkey', secret: true },
      // Payouts only. STK push and C2B work without these, so they are optional:
      // most tenants collect and never send, and demanding a credential they do
      // not have would block them setting up at all.
      { key: 'initiator_name', label: 'Initiator name', hint: 'Only for payouts and refunds', optional: true },
      { key: 'initiator_password', label: 'Initiator password', secret: true, optional: true },
    ],
    services: { pppoe: true, hotspot: true },
  },
  kopokopo: {
    name: 'KopoKopo',
    blurb: 'Till-based STK push. Hotspot only — the database rejects it for PPPoE.',
    codeLabel: 'Till number',
    fields: [
      { key: 'client_id', label: 'Client ID', secret: false },
      { key: 'client_secret', label: 'Client secret', secret: true },
      { key: 'api_key', label: 'API key', secret: true },
    ],
    services: { pppoe: false, hotspot: true },
  },
  bankstk: {
    name: 'Bank STK push',
    blurb: 'Equity Jenga, Co-op and KCB Buni share one adapter.',
    codeLabel: 'Merchant account',
    fields: [
      { key: 'bank', label: 'Bank (equity / coop / kcb)', secret: false },
      { key: 'account', label: 'Merchant account', secret: false },
      { key: 'token', label: 'API token', secret: true },
    ],
    services: { pppoe: true, hotspot: true },
  },
  // Outside Kenya. Each tenant uses their own account with the provider; the "code" below is the country the gateway
  // takes payments in (UG, TZ, RW, GH, NG, ZM, ZA...). After saving, use "Webhook URL" to see what to paste into the
  // provider's dashboard so payments are confirmed.
  flutterwave: {
    name: 'Flutterwave',
    blurb: "Mobile money in Uganda, Tanzania, Rwanda, Ghana, Zambia, Cameroon, Côte d'Ivoire, Senegal and Kenya; a card, bank transfer and USSD link in Nigeria, South Africa and elsewhere. Paid straight into your Flutterwave account.",
    codeLabel: 'Country code (UG, TZ, RW, GH, ZM…)',
    addLabel: 'gateway',
    fields: [
      { key: 'secret_key', label: 'Secret key', secret: true },
      { key: 'default_network', label: 'Default network', hint: 'Only used when a number is not recognised (e.g. MTN or AIRTEL)', optional: true },
    ],
    services: { pppoe: true, hotspot: true },
  },
  paystack: {
    name: 'Paystack',
    blurb: 'Mobile money in Ghana and Kenya; card, bank transfer and USSD checkout in Nigeria, South Africa and elsewhere (the customer is sent a payment link).',
    codeLabel: 'Country code (GH, NG, ZA, KE…)',
    addLabel: 'gateway',
    fields: [
      { key: 'secret_key', label: 'Secret key', secret: true },
      { key: 'default_network', label: 'Default network', hint: 'Ghana only: MTN, VODAFONE or TIGO, when a number is not recognised', optional: true },
    ],
    services: { pppoe: true, hotspot: true },
  },
  azampay: {
    name: 'AzamPay (Tanzania)',
    blurb: 'M-Pesa, Tigo Pesa, Airtel Money and Halopesa in Tanzania.',
    codeLabel: 'Country code (TZ)',
    addLabel: 'gateway',
    fields: [
      { key: 'app_name', label: 'App name', secret: false },
      { key: 'client_id', label: 'Client ID', secret: true },
      { key: 'client_secret', label: 'Client secret', secret: true },
      { key: 'token_key', label: 'API key (X-API-Key)', secret: true },
      { key: 'sandbox', label: 'Test mode', hint: 'Type yes to use AzamPay’s sandbox; leave blank for live', optional: true },
    ],
    services: { pppoe: true, hotspot: true },
  },
  chapa: {
    name: 'Chapa (Ethiopia)',
    blurb: 'telebirr, CBE Birr, M-Pesa Ethiopia, bank transfer and cards. The customer gets a Chapa payment link. Paid straight into your Chapa account.',
    codeLabel: 'Country (Ethiopia)',
    addLabel: 'gateway',
    fields: [
      { key: 'secret_key', label: 'Secret key', secret: true, hint: 'Chapa dashboard → Settings → API: the key starting CHASECK' },
    ],
    services: { pppoe: true, hotspot: true },
  },
  paychangu: {
    name: 'PayChangu (Malawi)',
    blurb: 'Airtel Money, TNM Mpamba and cards. The customer gets a PayChangu payment link. Paid straight into your PayChangu account.',
    codeLabel: 'Country (Malawi)',
    addLabel: 'gateway',
    fields: [
      { key: 'secret_key', label: 'Secret key', secret: true, hint: 'PayChangu dashboard → Settings → API & Webhooks' },
    ],
    services: { pppoe: true, hotspot: true },
  },
  // Direct from the operator, the way Daraja is for Safaricom: no aggregator, the money lands in your own merchant wallet.
  mtnmomo: {
    name: 'MTN MoMo (direct)',
    blurb: "MTN's own Request to Pay, like Daraja for MTN: the customer gets a prompt and enters their MoMo PIN, and the money lands in your MTN MoMo merchant account. Uganda, Ghana, Rwanda, Zambia, Cameroon and Côte d'Ivoire. Get the keys from MTN's MoMo partner portal for your country.",
    codeLabel: 'Country code (UG, GH, RW, ZM, CM…)',
    addLabel: 'gateway',
    fields: [
      { key: 'subscription_key', label: 'Subscription key (Collections)', secret: true, hint: 'The primary key of your Collections subscription' },
      { key: 'api_user', label: 'API user', secret: false, hint: 'The API user ID MTN gave you (looks like 1a2b3c4d-…)' },
      { key: 'api_key', label: 'API key', secret: true },
      { key: 'target_environment', label: 'Target environment', optional: true, hint: 'Leave blank: it follows the country (e.g. mtnuganda). Only fill in if MTN gave you another' },
      { key: 'api_base', label: 'API address', optional: true, hint: 'Leave blank unless MTN gave you a different address than proxy.momoapi.mtn.com' },
      { key: 'sandbox', label: 'Test mode', hint: 'Type yes to use the MoMo sandbox (it only takes EUR); leave blank for live', optional: true },
    ],
    services: { pppoe: true, hotspot: true },
  },
  airtel: {
    name: 'Airtel Money (direct)',
    blurb: "Airtel's own collections API: the customer gets a prompt and enters their Airtel Money PIN, and the money lands in your Airtel Money merchant account. Uganda, Tanzania, Rwanda, Zambia, Malawi and Kenya. Get the keys from developers.airtel.africa.",
    codeLabel: 'Country code (UG, TZ, RW, ZM, MW, KE)',
    addLabel: 'gateway',
    fields: [
      { key: 'client_id', label: 'Client ID', secret: false },
      { key: 'client_secret', label: 'Client secret', secret: true },
      { key: 'sandbox', label: 'Test mode', hint: 'Type yes to use Airtel’s test system (openapiuat); leave blank for live', optional: true },
    ],
    services: { pppoe: true, hotspot: true },
  },
  mpesatz: {
    name: 'Vodacom M-Pesa (Tanzania, direct)',
    blurb: 'Vodacom’s own M-Pesa API, the Tanzanian Daraja: the customer gets a prompt and enters their M-Pesa PIN, and the money lands in your M-Pesa business number. Get the keys from the Vodacom M-Pesa OpenAPI portal.',
    codeLabel: 'Country (Tanzania)',
    addLabel: 'gateway',
    fields: [
      { key: 'api_key', label: 'API key', secret: true },
      { key: 'public_key', label: 'Public key', secret: true, hint: 'The long public key shown in the OpenAPI portal, pasted whole' },
      { key: 'service_provider_code', label: 'Business number (service provider code)', secret: false },
      { key: 'sandbox', label: 'Test mode', hint: 'Type yes to use the sandbox; leave blank for live', optional: true },
    ],
    services: { pppoe: true, hotspot: true },
  },
  pesapal: {
    name: 'Pesapal',
    blurb: 'A Pesapal payment link: the customer pays with M-Pesa, MTN, Airtel, Tigo Pesa or a card. Kenya, Uganda, Tanzania, Rwanda, Zambia and Malawi. Paid straight into your Pesapal account.',
    codeLabel: 'Country code (KE, UG, TZ, RW, ZM, MW)',
    addLabel: 'gateway',
    fields: [
      { key: 'consumer_key', label: 'Consumer key', secret: true },
      { key: 'consumer_secret', label: 'Consumer secret', secret: true },
      { key: 'sandbox', label: 'Test mode', hint: 'Type yes to use Pesapal’s demo system; leave blank for live', optional: true },
    ],
    services: { pppoe: true, hotspot: true },
  },
  yopayments: {
    name: 'Yo! Payments (Uganda)',
    blurb: 'MTN Mobile Money and Airtel Money in Uganda.',
    codeLabel: 'Country code (UG)',
    addLabel: 'gateway',
    fields: [
      { key: 'api_username', label: 'API username', secret: false },
      { key: 'api_password', label: 'API password', secret: true },
      { key: 'sandbox', label: 'Test mode', hint: 'Type yes to use Yo!’s sandbox; leave blank for live', optional: true },
    ],
    services: { pppoe: true, hotspot: true },
  },
  manual_till: {
    name: 'Till / paybill without API',
    blurb: 'The companion Android app forwards M-Pesa SMS; we parse and apply them.',
    codeLabel: 'Till / paybill number',
    fields: [],
    services: { pppoe: true, hotspot: true },
  },
  piggyback_till: {
    name: 'Till / Bank',
    blurb: 'No Safaricom API app of your own needed. The platform sends the STK push, so customers see the platform’s name, and the money settles straight into your till, paybill or bank account — it never goes through the platform.',
    codeLabel: 'Till number',
    fields: [],
    services: { pppoe: true, hotspot: true },
    addLabel: 'destination',
  },
};

/** Banks that take M-Pesa paybill payments. The paybill is filled in when one is picked and can still be corrected. */
const BANK_PAYBILLS = [
  ['Equity', '247247'], ['KCB', '522522'], ['Co-operative', '400200'], ['Absa', '303030'], ['Standard Chartered', '329329'],
  ['NCBA', '880100'], ['Stanbic', '600100'], ['HF', '100400'], ['DTB', '516600'], ['NIC', '488488'], ['Family', '222111'],
  ['Credit', '972700'], ['Guardian', '344500'], ['Prime', '982800'], ['Jamii Bora', '529901'], ['I&M', '542542'],
  ['Bank of Africa', '972900'], ['Chase', '552800'], ['National', '547700'], ['Consolidated', '508400'],
];
const destCodeLabel = (form) => {
  if (form.provider !== 'piggyback_till') return CHANNELS[form.provider].codeLabel;
  const t = form.credentials?.dest_type ?? 'till';
  return t === 'paybill' ? 'Paybill number' : t === 'bank' ? 'The bank’s paybill number' : 'Till number';
};

// For the dropdown label only — the paybill number itself is always typed in
// by the tenant, never looked up from this list, since a wrong paybill here
// would misdirect a real payout and this app has no way to verify one.
const KENYA_BANKS = [
  'KCB Bank', 'Equity Bank', 'Co-operative Bank', 'Absa Bank Kenya', 'Standard Chartered',
  'NCBA Bank', 'Diamond Trust Bank', 'I&M Bank', 'Family Bank', 'National Bank of Kenya',
  'Stanbic Bank', 'Housing Finance', 'Sidian Bank', 'Prime Bank', 'Bank of Africa',
  'Gulf African Bank', 'Credit Bank', 'Consolidated Bank', 'Guaranty Trust Bank', 'Ecobank',
];

const blankFor = (provider) => ({
  provider,
  label: '',
  shortcode: '',
  credentials: {},
  enabledPppoe: CHANNELS[provider].services.pppoe,
  enabledHotspot: CHANNELS[provider].services.hotspot,
});

/** The platform paybill's balance, on the platform console. */
function PlatformBalance() {
  const store = useStore();
  const [b, setB] = useState(undefined);
  const [busy, setBusy] = useState(false);
  const load = () => api.platformOrgBalance().then(setB).catch(() => setB(null));
  useEffect(() => { load(); }, []);
  useEffect(() => {
    if (!b?.pending) return undefined;
    const t = setTimeout(load, 5000);
    return () => clearTimeout(t);
  }, [b]);
  const refresh = async () => {
    setBusy(true);
    try { await api.refreshPlatformOrgBalance(); await load(); } catch (e) { store.toast(e.message); } finally { setBusy(false); }
  };
  const kes = (n) => `${cur()} ${Number(n).toLocaleString('en-KE')}`;
  const bal = b?.balance;
  return (
    <Card
      title="Platform paybill balance"
      subtitle={bal?.shortcode ? `Paybill ${bal.shortcode}` : 'The balance of the platform paybill below'}
      actions={b?.canQuery ? <Button size="sm" onClick={refresh} disabled={busy || b.pending}>{b.pending ? 'Asking Safaricom…' : 'Refresh'}</Button> : null}
    >
      {b === undefined ? <span style={{ color: color.muted, fontSize: 13 }}>Reading…</span> : !b?.configured ? (
        <span style={{ color: color.muted, fontSize: 13 }}>No platform paybill saved yet. Add one below.</span>
      ) : (
        <div style={{ display: 'flex', gap: 28, flexWrap: 'wrap', alignItems: 'baseline' }}>
          <div><div style={{ fontSize: 24, fontWeight: 600 }}>{bal?.utility != null ? kes(bal.utility) : '—'}</div><div style={{ fontSize: 12, color: color.muted }}>utility account</div></div>
          {bal?.working != null && <div><div style={{ fontSize: 24, fontWeight: 600 }}>{kes(bal.working)}</div><div style={{ fontSize: 12, color: color.muted }}>working account</div></div>}
          <div style={{ fontSize: 12, color: color.muted }}>
            {bal ? (bal.source === 'c2b' ? 'as of the last payment, ' : 'read ') + new Date(bal.receivedAt).toLocaleString('en-KE') : (b.canQuery ? 'Press Refresh to read it from Safaricom.' : 'Appears with the next payment on the paybill.')}
            {b.lastError ? ` · latest refresh failed: ${b.lastError}` : ''}
          </div>
        </div>
      )}
    </Card>
  );
}

export default function Gateways({ platform = false }) {
  // Countries the platform serves, for the country picker on gateways outside Kenya.
  const [countries, setCountries] = useState([]);
  useEffect(() => {
    fetch("/api/public/signup-country").then((r) => (r.ok ? r.json() : null)).then((j) => setCountries(j?.countries ?? [])).catch(() => {});
  }, []);
  const store = useStore();
  const [gateways, setGateways] = useState([]);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState(null);
  // One dropdown holds every payment method.
  const myCountry = String(store.settings?.org?.country ?? store.session?.country ?? 'KE').toUpperCase();
  // Start on the gateway recommended for this ISP's country, unless one is already set up.
  const [method, setMethod] = useState(LOCAL_METHODS[myCountry]?.gateways?.[0] ?? 'daraja');
  const [busy, setBusy] = useState(false);

  /**
   * Safaricom's B2C tariff — what a 'tiered'-mode tenant's payout is docked,
   * on top of settlement_commission_pct (Tenants.jsx). Platform-owner only:
   * editable here rather than hardcoded, since Safaricom updates this
   * periodically and a stale number moves real money incorrectly.
   */
  const [feeTiers, setFeeTiers] = useState(null);
  const [feeTiersLoading, setFeeTiersLoading] = useState(false);
  const [feeTiersBusy, setFeeTiersBusy] = useState(false);
  const loadFeeTiers = async () => {
    setFeeTiersLoading(true);
    try {
      const rows = await api.getB2cFeeTiers();
      setFeeTiers(rows.map((r) => ({ minAmount: String(r.min_amount), maxAmount: r.max_amount == null ? '' : String(r.max_amount), fee: String(r.fee) })));
    } catch (e) {
      store.toast(`Could not load fee tiers: ${e.message}`);
    } finally {
      setFeeTiersLoading(false);
    }
  };
  const saveFeeTiers = async () => {
    setFeeTiersBusy(true);
    try {
      await api.saveB2cFeeTiers(feeTiers);
      store.toast('B2C fee tiers saved');
    } catch (e) {
      store.toast(`Could not save: ${e.message}`);
    } finally {
      setFeeTiersBusy(false);
    }
  };

  const load = async () => {
    try {
      setGateways(await api.paymentGateways(platform ? 'platform' : undefined));
    } catch (e) {
      store.toast(`Could not load gateways: ${e.message}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    if (store.isPlatformOwner) loadFeeTiers();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const openNew = (provider) => setForm({ ...blankFor(provider), ...(!platform && AFRICA.includes(provider) ? { shortcode: myCountry } : {}) });
  const openEdit = (g) => {
    setForm({
      id: g.id,
      provider: g.provider,
      label: g.label ?? '',
      shortcode: g.shortcode ?? '',
      credentials: g.dest ? { ...g.dest } : {},    // blank = keep what is stored (a direct-settlement destination is not secret, so it is shown)
      credentialKeys: g.credentialKeys ?? [],
      enabledPppoe: g.enabled_pppoe,
      enabledHotspot: g.enabled_hotspot,
    });
    // Saved keys come straight back into the boxes (masked, with show and copy).
    reveal(g.id, true);
  };

  /**
   * Pull the stored values into the open form.
   *
   * The list only ever reports which keys are set, so a saved gateway showed
   * empty boxes and looked like it had not saved at all. Fetched on request
   * rather than with every page load.
   */
  const [revealing, setRevealing] = useState(false);
  const reveal = async (id, quiet = false) => {
    setRevealing(true);
    try {
      const { credentials } = await api.gatewayCredentials(id);
      // Only into the form it was read for, and never over something typed since.
      setForm((f) => (f && f.id === id
        ? { ...f, credentials: { ...credentials, ...Object.fromEntries(Object.entries(f.credentials ?? {}).filter(([, v]) => String(v ?? '') !== '')) } }
        : f));
      if (!quiet) store.toast('Saved values loaded into the form');
    } catch (e) {
      store.toast(`Could not read the saved values: ${e.message}`);
    } finally {
      setRevealing(false);
    }
  };

  /**
   * Point Safaricom's C2B callbacks at us for this paybill. Without it a customer
   * pays and the confirmation goes nowhere, which looks like the payment failed.
   */
  const action = useAction();

  const registerUrls = async (g) => {
    // A round trip to Safaricom, and the URL it registered is worth reading:
    // a wrong one means payments are taken and never confirmed, which nobody
    // notices until a customer says they paid.
    try {
      await action.run(`Registering callbacks for ${g.shortcode}`, () => api.registerGatewayUrls(g.id), {
        working: 'Asking Safaricom to send confirmations here…',
        describe: (out) => ({
          lines: [
            `Confirmation: ${out.confirmation}`,
            ...(out.validation ? [`Validation: ${out.validation}`] : []),
          ],
        }),
      });
    } catch {
      // Reported in the dialog.
    }
  };

  const save = async () => {
    const ch = CHANNELS[form.provider];
    if (!form.shortcode.trim()) return store.toast(`${destCodeLabel(form)} is required`);
    if (form.provider === 'piggyback_till') {
      const t = form.credentials?.dest_type ?? 'till';
      if (t !== 'till' && !String(form.credentials?.account ?? '').trim()) return store.toast('Enter the account number the money should be credited to');
      if (String(form.credentials?.account ?? '').trim().length > 20) return store.toast('That account number is too long');
    }
    if (!form.id) {
      const missing = ch.fields
        .filter((f) => !f.optional)
        .filter((f) => !String(form.credentials[f.key] ?? '').trim());
      if (missing.length) return store.toast(`Fill in ${missing.map((m) => m.label).join(', ')}`);
    }
    setBusy(true);
    try {
      if (form.id) await api.updateGateway(form.id, form);
      else await api.createGateway(platform ? { ...form, platform: true } : form);
      await load();
      store.toast(form.id ? 'Gateway updated' : `${ch.name} added`);
      setForm(null);
    } catch (e) {
      store.toast(`Could not save: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  const makeDefault = async (g) => {
    try {
      await api.makeGatewayDefault(g.id);
      await load();
      store.toast(`${g.label || g.shortcode} is now the default for ${CHANNELS[g.provider].name}`);
    } catch (e) {
      store.toast(`Could not update: ${e.message}`);
    }
  };

  /**
   * Only ever takes effect on the platform-owner's own tenant — daraja.js
   * only looks this up against whichever tenant is_super_admin belongs to.
   * Kept separate from "Make default" on purpose: this paybill should not
   * also be the one used for our own SaaS billing, or a tenant's payments
   * and the platform's own traffic end up mixed on the same shortcode.
   */
  const togglePlatformCollect = async (g) => {
    try {
      await api.setGatewayPlatformCollect(g.id, !g.is_platform_collect);
      await load();
      store.toast(g.is_platform_collect
        ? `${g.label || g.shortcode} is no longer the platform-collect paybill`
        : `${g.label || g.shortcode} is now the platform-collect paybill`);
    } catch (e) {
      store.toast(`Could not update: ${e.message}`);
    }
  };

  const remove = async (g) => {
    try {
      await api.deleteGateway(g.id);
      await load();
      store.toast(`${g.label || g.shortcode} removed`);
    } catch (e) {
      store.toast(`Could not delete: ${e.message}`);
    }
  };

  const WEBHOOK_HELP = {
    flutterwave: 'Flutterwave dashboard → Settings → Webhooks: paste this as the URL.',
    paystack: 'Paystack dashboard → Settings → API Keys & Webhooks: paste this as the webhook URL.',
    azampay: 'AzamPay: paste this as the callback URL of your app.',
    yopayments: 'Yo! needs nothing pasted: the address is sent with every payment. Shown here for reference.',
    chapa: 'Chapa sends payments here by itself. Optionally also paste it in Chapa dashboard → Settings → Webhooks.',
    paychangu: 'PayChangu sends payments here by itself. Optionally also paste it in PayChangu dashboard → Settings → API & Webhooks.',
    mtnmomo: 'MTN is sent this address with every payment. When MTN asks for your callback host, give the part between https:// and the next /.',
    airtel: 'Airtel developer portal → your app → Callback URL: paste this.',
    mpesatz: 'Vodacom answers on the payment request itself, so nothing needs pasting. Shown for reference.',
    pesapal: 'Pesapal is given this address by itself on the first payment. Nothing to paste.',
  };
  const showWebhook = async (g) => {
    try {
      const r = await api.gatewayWebhookUrl(g.id);
      window.prompt(WEBHOOK_HELP[g.provider] ?? 'Paste this into the provider’s dashboard.', r.url);
    } catch (e) {
      store.toast(e.message);
    }
  };

  const test = async (g) => {
    try {
      const r = await api.testPaymentMethod(g.provider, g.id);
      store.toast(r.note ? `${CHANNELS[g.provider].name}: ${r.note}` : r.ok ? `${CHANNELS[g.provider].name}: credentials complete` : `Missing ${r.missing.join(', ')}`);
    } catch (e) {
      store.toast(e.message);
    }
  };

  const setCred = (key) => (e) =>
    setForm((s) => ({ ...s, credentials: { ...s.credentials, [key]: e.target.value } }));

  const [settlementMethod, setSettlementMethod] = useState(store.session?.settlementMethod ?? 'phone');
  const [settlementPhone, setSettlementPhone] = useState(store.session?.settlementPhone ?? '');
  const [settlementTill, setSettlementTill] = useState(store.session?.settlementTill ?? '');
  const [settlementBankName, setSettlementBankName] = useState(store.session?.settlementBankName ?? '');
  const [settlementBankPaybill, setSettlementBankPaybill] = useState(store.session?.settlementBankPaybill ?? '');
  const [settlementAccountNumber, setSettlementAccountNumber] = useState(store.session?.settlementAccountNumber ?? '');
  const [settlementBusy, setSettlementBusy] = useState(false);
  const [settlementFrequency, setSettlementFrequency] = useState(store.session?.settlementFrequency ?? 'daily');
  const [settlementTime, setSettlementTime] = useState(store.session?.settlementTime ?? '00:00');
  const saveSettlementMethod = async () => {
    setSettlementBusy(true);
    try {
      const body = settlementMethod === 'phone' ? { method: 'phone', phone: settlementPhone }
        : settlementMethod === 'till' ? { method: 'till', till: settlementTill }
        : { method: 'bank', bankName: settlementBankName, bankPaybill: settlementBankPaybill, accountNumber: settlementAccountNumber };
      await api.updateSettlementMethod(body);
      await api.updateSettlementFrequency(settlementFrequency);
      await api.updateSettlementTime(settlementTime || '00:00');
      store.signIn({
        ...store.session,
        settlementMethod, settlementFrequency, settlementTime: settlementTime || '00:00', settlementPhone, settlementTill,
        settlementBankName, settlementBankPaybill, settlementAccountNumber,
      });
      store.toast('Settlement details saved');
    } catch (e) {
      store.toast(`Could not save: ${e.message}`);
    } finally {
      setSettlementBusy(false);
    }
  };

  const setTierField = (i, key) => (e) =>
    setFeeTiers((rows) => rows.map((r, j) => (i === j ? { ...r, [key]: e.target.value } : r)));
  const addTier = () => setFeeTiers((rows) => [...rows, { minAmount: '', maxAmount: '', fee: '' }]);
  const removeTier = (i) => setFeeTiers((rows) => rows.filter((_, j) => j !== i));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div
        style={{
          background: '#fff9ec',
          border: '1px solid #ecd9a8',
          borderRadius: radius.md,
          padding: '11px 14px',
          fontSize: 12.5,
          color: color.amberInk,
        }}
      >
        Credentials are stored against this tenant and used to charge real customers.
        Saved keys are only shown to staff who may edit payment gateways. Click the eye to view one and the copy button to copy it.
      </div>

      {store.isPlatformOwner && (
        <Card
          title="Safaricom B2C fee tiers"
          subtitle="What a payout costs to send, by amount — deducted from a 'tiered'-mode tenant's settlement (Tenants → edit). Safaricom updates this tariff periodically; keep it matched to your current Daraja tariff sheet."
        >
          {feeTiersLoading || !feeTiers ? (
            <Empty>{feeTiersLoading ? 'Loading…' : 'Could not load'}</Empty>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr auto', gap: 8 }}>
                {feeTiers.map((t, i) => (
                  <React.Fragment key={i}>
                    <Input type="number" placeholder={`Min (${cur()})`} value={t.minAmount} onChange={setTierField(i, 'minAmount')} />
                    <Input type="number" placeholder="Max (blank = no limit)" value={t.maxAmount} onChange={setTierField(i, 'maxAmount')} />
                    <Input type="number" placeholder={`Fee (${cur()})`} value={t.fee} onChange={setTierField(i, 'fee')} />
                    <Button onClick={() => removeTier(i)}>Remove</Button>
                  </React.Fragment>
                ))}
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <Button onClick={addTier}>+ Add tier</Button>
                <Button variant="primary" onClick={saveFeeTiers} disabled={feeTiersBusy}>
                  {feeTiersBusy ? 'Saving…' : 'Save tiers'}
                </Button>
              </div>
            </div>
          )}
        </Card>
      )}

      {!platform && store.session?.platformCollectEnabled && (
        <Card
          title="Settlement payout method"
          subtitle="We collect your customers' payments on our own paybill and pay you out in full — nothing is taken from your payouts. Our fees are billed to you monthly instead. Choose when and where you are paid — set it yourself; we never enter it for you."
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <Field label="Payout schedule" hint="Weekly pays on Mondays. Manual pays only when you press Request payout on the Payments screen.">
              <Select
                value={settlementFrequency}
                onChange={(e) => setSettlementFrequency(e.target.value)}
                options={[
                  { value: 'daily', label: 'Daily — at the payout time below' },
                  { value: 'weekly', label: 'Weekly — Mondays, at the payout time below' },
                  { value: 'manual', label: 'Manual — only when I request it' },
                ]}
              />
            </Field>

            {settlementFrequency !== 'manual' && (
              <Field label="Payout time" hint="Nairobi time. Midnight (00:00) unless you choose another. Money collected after this time goes out at the same time the next day.">
                <Input type="time" value={settlementTime} onChange={(e) => setSettlementTime(e.target.value)} />
              </Field>
            )}

            <Field label="Payout method">
              <Select
                value={settlementMethod}
                onChange={(e) => setSettlementMethod(e.target.value)}
                options={[
                  { value: 'phone', label: 'Phone number (M-Pesa)' },
                  { value: 'till', label: 'Till / paybill without API' },
                  { value: 'bank', label: 'Bank' },
                ]}
              />
            </Field>

            {settlementMethod === 'phone' && (
              <Field label="M-Pesa number">
                <Input
                  value={settlementPhone}
                  onChange={(e) => setSettlementPhone(e.target.value)}
                  placeholder="e.g. 0712345678"
                />
              </Field>
            )}

            {settlementMethod === 'till' && (
              <Field label="Till / paybill number">
                <Input
                  value={settlementTill}
                  onChange={(e) => setSettlementTill(e.target.value)}
                  placeholder="e.g. 123456"
                />
              </Field>
            )}

            {settlementMethod === 'bank' && (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
                <Field label="Bank">
                  <Select
                    value={settlementBankName}
                    onChange={(e) => setSettlementBankName(e.target.value)}
                    options={[{ value: '', label: 'Choose a bank…' }, ...KENYA_BANKS.map((b) => ({ value: b, label: b }))]}
                  />
                </Field>
                <Field label="Bank's paybill number">
                  <Input
                    value={settlementBankPaybill}
                    onChange={(e) => setSettlementBankPaybill(e.target.value)}
                    placeholder="e.g. 247247"
                  />
                </Field>
                <Field label="Your account number">
                  <Input
                    value={settlementAccountNumber}
                    onChange={(e) => setSettlementAccountNumber(e.target.value)}
                    placeholder="Account number at that bank"
                  />
                </Field>
              </div>
            )}

            <div>
              <Button variant="primary" onClick={saveSettlementMethod} disabled={settlementBusy}>
                {settlementBusy ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </div>
        </Card>
      )}

      {platform && <PlatformBalance />}

      {!platform && store.session?.superAdmin && (
        <Card
          title="How this ISP collects"
          subtitle="This portal is an ISP like any other: collect through the platform's paybill, or through a paybill of its own below. If a paybill of its own is saved, it is used."
        >
          <Toggle
            checked={!!store.session?.platformCollectEnabled}
            onChange={async (v) => {
              try {
                await api.setCollectionMode(v);
                store.signIn(await api.session());
                store.toast(v ? 'Collecting through the platform paybill' : 'Collecting on this ISP\'s own paybill');
              } catch (e) {
                store.toast(`Could not save: ${e.message}`);
              }
            }}
            label="Collect through the platform's paybill"
            detail="Only used while there is no paybill of its own below"
          />
        </Card>
      )}

      {!platform && LOCAL_METHODS[myCountry] && (
        <Card
          title={`How people pay in ${countries.find((c) => c.code === myCountry)?.name ?? myCountry}`}
          subtitle={LOCAL_METHODS[myCountry].methods}
        >
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <span style={{ fontSize: 12.5, color: color.muted }}>Collect it with:</span>
            {LOCAL_METHODS[myCountry].gateways.map((p, i) => (
              <Button key={p} size="sm" variant={i === 0 ? 'primary' : 'default'} onClick={() => setMethod(p)}>
                {CHANNELS[p].name}{i === 0 ? ' (recommended)' : ''}{gateways.some((g) => g.provider === p) ? ' ✓' : ''}
              </Button>
            ))}
          </div>
        </Card>
      )}

      {(platform ? ['daraja', 'flutterwave', 'paystack', 'chapa', 'paychangu'] : [METHOD_ORDER.includes(method) ? method : 'daraja']).map((provider) => [provider, CHANNELS[provider]]).map(([provider, ch]) => {
        const rows = gateways.filter((g) => g.provider === provider);
        const grouped = !platform;
        return (
          <Card
            key={provider}
            title={
              ch.comingSoon ? (
                <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  {ch.name}
                  <Badge tone="pending">coming soon</Badge>
                </span>
              ) : grouped ? 'Payment method' : ch.name
            }
            subtitle={grouped ? 'Pick how this ISP is paid. Each method lists what is set up for it below.' : ch.blurb}
            actions={
              <span style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}>
                {grouped && (
                  <Select
                    value={provider}
                    onChange={(e) => setMethod(e.target.value)}
                    options={METHOD_ORDER.filter((p) => gatewaysFor(myCountry).includes(p) || gateways.some((g) => g.provider === p)).map((p) => ({
                      value: p,
                      label: `${CHANNELS[p].name}${gateways.some((g) => g.provider === p) ? ' ✓' : ''}`,
                    }))}
                  />
                )}
                <Button size="sm" variant="primary" onClick={() => openNew(provider)}>
                  + Add {ch.addLabel ?? (provider === 'kopokopo' ? 'till' : 'paybill')}
                </Button>
              </span>
            }
          >
            <Table
              rowKey={(g) => g.id}
              empty={loading ? 'Loading…' : 'None configured for this channel'}
              rows={rows}
              columns={[
                {
                  key: 'label',
                  label: 'Name',
                  render: (g) => (
                    <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ fontWeight: 600 }}>{g.label || '—'}</span>
                      {g.is_default && <Badge tone="active">default</Badge>}
                      {g.is_platform_collect && <Badge tone="pending">platform-collect</Badge>}
                    </span>
                  ),
                },
                { key: 'shortcode', label: ch.codeLabel, render: (g) => <span style={{ fontFamily: font.mono, fontSize: 12 }}>{g.shortcode}</span> },
                {
                  key: 'creds',
                  label: 'Credentials',
                  render: (g) => {
                    // Optional fields are excluded: a gateway that collects
                    // perfectly well would otherwise report itself incomplete
                    // for lacking payout credentials it never needs.
                    const need = ch.fields.filter((f) => !f.optional).map((f) => f.key);
                    const missing = need.filter((k) => !g.credentialKeys.includes(k));
                    const payouts = ch.fields.some((f) => f.optional)
                      && ch.fields.filter((f) => f.optional)
                        .every((f) => g.credentialKeys.includes(f.key));
                    if (!need.length) return <span style={{ color: color.muted }}>none needed</span>;
                    return missing.length ? (
                      <span style={{ color: color.rust, fontSize: 12 }}>missing {missing.length}</span>
                    ) : (
                      <span style={{ color: color.green, fontSize: 12 }}>
                        complete{payouts ? ' · payouts on' : ''}
                      </span>
                    );
                  },
                },
                {
                  key: 'services',
                  label: 'Used for',
                  render: (g) =>
                    [g.enabled_pppoe && 'PPPoE', g.enabled_hotspot && 'Hotspot'].filter(Boolean).join(' · ') || (
                      <span style={{ color: color.muted }}>disabled</span>
                    ),
                },
                {
                  key: 'act',
                  label: '',
                  align: 'right',
                  render: (g) => (
                    <span style={{ whiteSpace: 'nowrap' }}>
                      {g.provider === 'daraja' && (
                        <span
                          onClick={() => registerUrls(g)}
                          title="Tell Safaricom where to post payments for this paybill"
                          style={{ color: '#4a524c', fontSize: 12.5, fontWeight: 600, cursor: 'pointer', marginRight: 10 }}
                        >
                          Register URLs
                        </span>
                      )}
                      {AFRICA.includes(g.provider) && (
                        <span
                          onClick={() => showWebhook(g)}
                          title="The address to paste into the provider's dashboard so payments are confirmed"
                          style={{ color: '#4a524c', fontSize: 12.5, fontWeight: 600, cursor: 'pointer', marginRight: 10 }}
                        >
                          Webhook URL
                        </span>
                      )}
                      {!platform && !g.is_default && (
                        <span onClick={() => makeDefault(g)} style={{ color: '#4a524c', fontSize: 12.5, fontWeight: 600, cursor: 'pointer', marginRight: 10 }}>
                          Make default
                        </span>
                      )}
                      <span onClick={() => test(g)} style={{ color: '#4a524c', fontSize: 12.5, fontWeight: 600, cursor: 'pointer', marginRight: 10 }}>Test</span>
                      <span onClick={() => openEdit(g)} style={{ color: color.green, fontSize: 12.5, fontWeight: 600, cursor: 'pointer', marginRight: 10 }}>Edit</span>
                      <span onClick={() => remove(g)} style={{ color: color.rust, fontSize: 12.5, fontWeight: 600, cursor: 'pointer' }}>Delete</span>
                    </span>
                  ),
                },
              ]}
            />
            {grouped && <div style={{ fontSize: 12.5, color: color.muted, marginTop: 10 }}>{ch.blurb}</div>}
          </Card>
        );
      })}

      <Modal
        open={!!form}
        title={form ? `${form.id ? 'Edit' : 'Add'} — ${CHANNELS[form.provider].name}` : ''}
        width={560}
        onClose={() => setForm(null)}
        footer={
          <>
            {form?.id && (
              <Button onClick={() => reveal(form.id)} disabled={revealing}>
                {revealing ? 'Reading…' : 'Reload saved values'}
              </Button>
            )}
            <Button onClick={() => setForm(null)}>Cancel</Button>
            <Button variant="primary" onClick={save} disabled={busy}>
              {busy ? 'Saving…' : form?.id ? 'Save changes' : 'Add gateway'}
            </Button>
          </>
        }
      >
        {form && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <Field label="Name" span={2} hint={AFRICA.includes(form.provider) ? "Any name you will recognise, e.g. “Paystack Ghana”" : "How you refer to this shortcode, e.g. “Main paybill” or “Eldoret till”"}>
              <Input value={form.label} onChange={(e) => setForm((s) => ({ ...s, label: e.target.value }))} placeholder={AFRICA.includes(form.provider) ? "Paystack Ghana" : "Main paybill"} />
            </Field>

            {form.provider === 'piggyback_till' && (
              <>
                <Field label="Where the money goes" span={2}>
                  <Select
                    value={form.credentials.dest_type ?? 'till'}
                    onChange={(e) => setForm((s) => ({ ...s, credentials: { ...s.credentials, dest_type: e.target.value } }))}
                    options={[{ value: 'till', label: 'Buy Goods till' }, { value: 'paybill', label: 'Paybill number' }, { value: 'bank', label: 'Bank account' }]}
                  />
                </Field>
                {(form.credentials.dest_type ?? 'till') === 'bank' && (
                  <Field label="Bank" span={2}>
                    <Select
                      value={form.credentials.bank ?? ''}
                      onChange={(e) => {
                        const hit = BANK_PAYBILLS.find(([n]) => n === e.target.value);
                        setForm((s) => ({ ...s, credentials: { ...s.credentials, bank: e.target.value }, shortcode: hit ? hit[1] : s.shortcode }));
                      }}
                      options={[{ value: '', label: 'Choose a bank…' }, ...BANK_PAYBILLS.map(([n]) => ({ value: n, label: n }))]}
                    />
                  </Field>
                )}
              </>
            )}

            <Field
              label={platform && AFRICA.includes(form.provider) ? 'Country it takes licence payments for' : destCodeLabel(form)}
              span={2}
            >
              {AFRICA.includes(form.provider) ? (
                <Select
                  value={String(form.shortcode ?? "").toUpperCase()}
                  onChange={(e) => setForm((s) => ({ ...s, shortcode: e.target.value }))}
                  options={[
                    { value: "", label: "Choose a country…" },
                    ...(platform && !ONE_COUNTRY[form.provider] ? [{ value: "ALL", label: "All countries (any without a gateway of its own)" }] : []),
                    ...countries.filter((c) => (platform ? !ONE_COUNTRY[form.provider] || ONE_COUNTRY[form.provider] === c.code : c.code === myCountry)).map((c) => ({ value: c.code, label: `${c.name} (${c.code}, ${c.currency})` })),
                    // A code saved before this list existed, or one the list does not know, stays selectable.
                    ...(form.shortcode && form.shortcode.toUpperCase() !== "ALL" && !countries.some((c) => c.code === form.shortcode.toUpperCase())
                      ? [{ value: form.shortcode.toUpperCase(), label: form.shortcode.toUpperCase() }] : []),
                  ]}
                />
              ) : (
                <Input
                  value={form.shortcode}
                  onChange={(e) => setForm((s) => ({ ...s, shortcode: e.target.value }))}
                  placeholder="4098221"
                  style={{ fontFamily: font.mono }}
                />
              )}
            </Field>

            {form.provider === 'piggyback_till' && (form.credentials.dest_type ?? 'till') !== 'till' && (
              <Field
                label={form.credentials.dest_type === 'bank' ? 'Your account number at the bank' : 'Account number the paybill expects'}
                span={2}
                hint="Every customer payment is credited to this account. Check it carefully — a wrong number sends the money elsewhere."
              >
                <Input value={form.credentials.account ?? ''} onChange={setCred('account')} style={{ fontFamily: font.mono }} />
              </Field>
            )}

            {CHANNELS[form.provider].fields.map((fld) => {
              const stored = form.credentialKeys?.includes(fld.key);
              return (
                <Field
                  key={fld.key}
                  label={fld.label}
                  span={2}
                  hint={form.id ? (stored ? 'Saved' : 'Not set yet') : undefined}
                >
                  <Input
                    type={fld.secret ? 'password' : 'text'}
                    autoComplete="off"
                    value={form.credentials[fld.key] ?? ''}
                    onChange={setCred(fld.key)}
                    placeholder={stored ? '••••••••' : ''}
                  />
                </Field>
              );
            })}

            <div style={{ gridColumn: '1 / -1', borderTop: `1px solid ${color.line}`, paddingTop: 4 }}>
              {CHANNELS[form.provider].services.pppoe ? (
                <Toggle
                  checked={!!form.enabledPppoe}
                  onChange={(v) => setForm((s) => ({ ...s, enabledPppoe: v }))}
                  label="Use for PPPoE"
                  detail="Monthly subscriber renewals and auto-charge"
                />
              ) : (
                <div style={{ fontSize: 12.5, color: color.amberInk, padding: '9px 0' }}>
                  KopoKopo is hotspot-only — enforced by the API and a CHECK constraint.
                </div>
              )}
              <Toggle
                checked={!!form.enabledHotspot}
                onChange={(v) => setForm((s) => ({ ...s, enabledHotspot: v }))}
                label="Use for hotspot"
                detail="Captive-portal bundle purchases"
              />
            </div>
          </div>
        )}
      </Modal>

      <ActionResult state={action.state} onClose={action.dismiss} />
    </div>
  );
}
