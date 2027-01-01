import 'dotenv/config';
import { verifyRouter as darajaVerifyRouter } from './payments/daraja-verify.js';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import util from 'node:util';
import dns from 'node:dns';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { pool, tenantByHost, withTenant, config, platformCollectConfig, connGroup } from './db.js';
import { auditTap, issuesFor } from './audit.js';
import { passkeyRouter } from './passkeys.js';
import { skyplanOpenRouter, newKey } from './skyplan-open.js';
import { totpRouter, totpEnabled, issueChallenge } from './totp.js';
import { registerLoyalty, registerLoyaltyPublic, selfServeOn } from './loyalty.js';
import { registerSpeedTest, speedPanel } from './speedtest.js';
import { registerSearch } from './search.js';
import { registerToday } from './today.js';
import { registerExperience } from './experience.js';
import { registerSignup } from './signup.js';
import { registerAgreements, registerAgreementPage } from './agreement.js';
import { registerVisitorWallet, registerVisitorWalletPublic, walletSettings, topupRequest, markTopup, spend as walletSpend, textCode, accountAvailable } from './visitor-wallet.js';
import { registerPhoneLogin } from './phone-login.js';
import { fmtNairobi, fmtNairobiIso, nairobiMidnight, nairobiMonthStart } from './nairobi-time.js';
import { DEMO_SUBDOMAIN, DEMO_ONLY } from './demo-mode.js';
import { generateDueBills } from './bills.js';
import { signupLicenceEnds, currentMonthKey, previousMonthKey, chargesFor, snapshotCharges, monthWindow, billingSummary, ownerTenantId, ACTIVATION_FEE, reinstateFee } from './charges.js';
import { passwordProblem, generatePassword } from './passwordPolicy.js';
import { router as daraja } from './payments/daraja.js';
import { router as kopokopo } from './payments/kopokopo.js';
import { router as bank } from './payments/bankstk.js';
import { gatewaysFor, HOTSPOT_METHOD_GATEWAY, AFRICA_GATEWAY_NAMES } from './payments/africa.js';
import * as waCloud from './whatsapp.js';
import { router as whatsappWebhook } from './whatsapp.js';
import { tenantCountry } from './phone.js';
import { router as africa, AFRICA_PROVIDERS, REQUIRED as AFRICA_REQUIRED, findGateway as findAfricaGateway, africaStk, webhookUrl as africaWebhookUrl, testCredentials as testAfricaCredentials } from './payments/africa.js';
import { router as manual } from './payments/manual.js';
import * as kk from './payments/kopokopo.js';
import * as mpesa from './payments/daraja.js';
import { startJobs, payoutTenantNow } from './jobs.js';
import * as eotm from './eotm.js';
import { settleStaffCommissionsForPayout } from './payments/apply.js';
import { providerNames } from './sms.js';
import * as auth from './auth.js';
import { requirePermission, hasPermission, loadPermissions, savePermissions, PERMISSION_META, ROLES } from './permissions.js';
import { registerField } from './field.js';
import { registerSales } from './sales.js';
import { registerAttendance, clockGuard } from './attendance.js';
import { registerLeave } from './leave.js';
import { registerStaffDocs } from './staff-docs.js';
import { msisdnFor, badNumberMessage, forgetTenantCountry, COUNTRIES } from './phone.js';
import axios from 'axios';

/**
 * Every outbound call to Safaricom, KopoKopo, a bank's STK endpoint, or any
 * of the SMS gateways (daraja.js, kopokopo.js, bankstk.js, sms.js) shares
 * this one axios module — importing "axios" anywhere in the process returns
 * the same default instance — so setting the timeout here once covers all
 * of them, rather than passing `{ timeout }` at every individual call site
 * and hoping a future one remembers to.
 *
 * None of those calls set a timeout of their own before this. A gateway
 * that stops answering — not erroring, just never replying — left the
 * request hanging with nothing to time it out: the guest's STK push, the
 * cashier's manual match, the SMS send behind a payment receipt, all
 * blocked on a socket that might never close, tying up the request handler
 * (and, for anything running inside a transaction, the database connection
 * underneath it) for as long as the far end feels like staying silent.
 */
axios.defaults.timeout = 15000;

// A crash used to be invisible: the process died, the proxy answered 502 with an
// empty body, the container restarted, and nothing was written down. Say what
// happened before going, so the next one takes minutes rather than an evening.
process.on('uncaughtException', (e) => {
  console.error('FATAL uncaught exception —', e?.stack ?? e);
  process.exit(1);   // let the restart policy replace us, but on the record
});
process.on('unhandledRejection', (e) => {
  console.error('FATAL unhandled rejection —', e?.stack ?? e);
  process.exit(1);
});

const app = express();
/**
 * No conditional GETs on this API.
 *
 * Express's default ETag support means every JSON response carries a
 * content hash, and the app's fetch client sends it straight back on the
 * next request — the browser gets a 304 with no body and is left to serve
 * whatever it has cached instead. That is fine for a stylesheet. It is not
 * fine for a dashboard: a customer added, a payment applied, a status
 * change, none of it can be trusted to show up if the byte-identical
 * response from ten minutes ago happens to satisfy the conditional check
 * (a browser cache is not a reliable proof that the data hasn't moved), and
 * a cache that has been evicted or is simply missing turns that 304 into
 * nothing at all — every screen quietly empty with no error to explain why.
 * Every response here is either already small or genuinely needs to be
 * current; there is nothing worth this trade for either kind.
 */
app.set('etag', false);
app.disable('x-powered-by');
app.use((req, res, next) => { res.set('X-Content-Type-Options', 'nosniff'); next(); });

// Everything below this is behind one flood ceiling per address. Guests share their router's address, so it is far above what a
// real site does (the portal's own polling alone is allowed 4000/min); it exists to turn a flood into cheap 429s. Payment
// webhooks, RADIUS and the health check are exempt. It does not replace an upstream DDoS shield for volumetric attacks.
const floodLimiter = rateLimit({
  windowMs: 60 * 1000, max: 6000, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many requests. Slow down and try again.' },
  skip: (req) => req.path === '/healthz' || req.path.startsWith('/webhooks/') || req.path.startsWith('/radius/') || req.path.startsWith('/internal/'),
});
app.use(floodLimiter);
app.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
// KopoKopo's webhook needs the exact raw bytes to verify its HMAC signature
// against — capturing it here, once, for every request is cheap and correct.
// It used to be captured by a second express.json({verify}) mounted only on
// that router, but this global parser runs first and already consumes the
// body stream, so that second parser's verify callback never fired and
// req.rawBody was always undefined — which crashed the whole process the
// moment KOPOKOPO_WEBHOOK_SECRET was actually set (crypto.Hmac.update()
// does not accept undefined) and took every tenant down with it, not just
// that one webhook.
// Receipt photos run well past the default 100kb body cap once base64'd;
// this narrower parser must be mounted before the global one below, since
// whichever json parser consumes the request stream first wins.
app.use('/api/expenses/:id/receipt', express.json({ limit: '8mb' }));
// A job photo arrives as a base64 data URL (the app shrinks it first); same reasoning as the receipt above.
app.use('/api/field/jobs/:id/photos', express.json({ limit: '8mb' }));
// The company logo is a picture too (up to 500KB, base64'd in JSON).
app.use('/api/settings/logo', express.json({ limit: '1mb' }));
// A whole network design saved from SkyPlan.
app.use('/api/open', express.json({ limit: '25mb' }));
app.use('/api/skyplan/items', express.json({ limit: '8mb' }));
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));

// Any API request slower than 1.5 s is logged with its path and time, so a slow screen can be traced to the query behind
// it: docker logs billing-api 2>&1 | grep 'slow request'
app.use((req, res, next) => {
  if (!req.path.startsWith('/api/')) return next();
  const t0 = process.hrtime.bigint();
  res.on('finish', () => {
    const ms = Math.round(Number(process.hrtime.bigint() - t0) / 1e6);
    if (ms > 1500) console.warn(`slow request: ${req.method} ${req.path} ${ms}ms (${res.statusCode})`);
  });
  next();
});
/*
 * Cloudflare sits in front of the server and swaps any 502 or 504 coming from it for its own "Bad gateway" page, so the reason in our
 * reply never reached the screen (it read "502 on /api/…"). A gateway that refused something (M-Pesa, KopoKopo, a router) is answered
 * with 424 instead: still an error to every caller, and the message gets through.
 */
app.use((req, res, next) => {
  const setStatus = res.status.bind(res);
  res.status = (code) => setStatus(code === 502 || code === 504 ? 424 : code);
  next();
});
app.use('/api', auditTap);

// Caddy is the only thing in front of this process; without this, IP-based
// rate limiting keys on Caddy's own address instead of the real client, and
// express-rate-limit refuses to run at all once it sees X-Forwarded-For
// without a trust setting — logging a warning on every single request.
// The address a request really came from. Caddy is one hop in front of us; when the site is behind Cloudflare, Cloudflare is
// another, and the visitor's own address sits before both in X-Forwarded-For. Trusting only Caddy would make every visitor look like
// a Cloudflare address, so every per-address limit (sign-in, payments, floods) would be shared by the whole world. These are
// Caddy's own side (private addresses) and Cloudflare's published ranges; an address outside them is never believed.
const CLOUDFLARE_RANGES = ["173.245.48.0/20","103.21.244.0/22","103.22.200.0/22","103.31.4.0/22","141.101.64.0/18","108.162.192.0/18","190.93.240.0/20","188.114.96.0/20","197.234.240.0/22","198.41.128.0/17","162.158.0.0/15","104.16.0.0/13","104.24.0.0/14","172.64.0.0/13","131.0.72.0/22","2400:cb00::/32","2606:4700::/32","2803:f800::/32","2405:b500::/32","2405:8100::/32","2a06:98c0::/29","2c0f:f248::/32"];
app.set('trust proxy', ['loopback', 'linklocal', 'uniquelocal', ...CLOUDFLARE_RANGES]);
/** Is this IPv4 address one of Cloudflare's published ranges? */
function isCloudflareIp(ip) {
  const num = (a) => a.split('.').reduce((n, o) => (n * 256) + Number(o), 0);
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(String(ip))) return false;
  const x = num(ip);
  return CLOUDFLARE_RANGES.some((c) => {
    if (c.includes(':')) return false;
    const [base, bits] = c.split('/');
    const size = 2 ** (32 - Number(bits));
    const start = num(base);
    return x >= start && x < start + size;
  });
}

/**
 * The hotspot login page is not served from this app's own origin — it is
 * downloaded onto the ROUTER by /tool/fetch and served from the router's own
 * IP (its hotspot-address), because that is the only address a guest device
 * can reach before it has authenticated. That page still needs to call back
 * to /hotspot/buy and /chat/* on the tenant's real domain to start a
 * purchase or open live chat — a genuine cross-origin fetch from the
 * browser's point of view, silently blocked with no CORS headers, and
 * caught only as "Could not reach the billing system from here" client-side
 * with no server-side error to find. The rest of the app is intentionally
 * same-origin only (the admin app and API share an origin); this opens
 * exactly the two path prefixes that must not be, and nothing else —
 * neither carries a session cookie, so nothing here becomes readable
 * cross-origin that was not already meant to be public.
 */
app.use((req, res, next) => {
  if (req.path.startsWith('/hotspot/') || req.path.startsWith('/chat/')) {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET, POST');
    res.set('Access-Control-Allow-Headers', 'content-type');
    if (req.method === 'OPTIONS') return res.status(204).end();
  }
  next();
});

/**
 * Liveness/readiness for whatever watches this container — Docker's own
 * `healthcheck:`, an uptime monitor, a load balancer. /api/platform/health
 * already exists but is superAdminOnly and answers with disk/memory figures
 * that are nobody's business but the platform owner's; nothing before this
 * commit could ask "is this process actually able to serve a request" without
 * a session. No auth on purpose — this reports nothing beyond up/down, the
 * same as the trust boundary a plain TCP health probe already has anyway.
 *
 * Actually touches the database rather than only answering 200 unconditionally
 * — a process that is running but whose pool is exhausted or whose database
 * is unreachable is not actually healthy, and the whole point of a check like
 * this is catching exactly that case before an operator's own monitoring does.
 */
app.get('/healthz', async (_req, res) => {
  try {
    await pool.query('select 1');
    res.json({ ok: true });
  } catch (e) {
    res.status(503).json({ ok: false, error: e.message });
  }
});

/**
 * Nothing in the stack previously bounded request rate anywhere, so a login
 * form or the hotspot STK-purchase endpoint could be hammered without limit —
 * credential stuffing on one side, running up a tenant's Daraja/KopoKopo API
 * call volume on the other. `standardHeaders`/`legacyHeaders: false` keeps the
 * response shape unchanged for existing clients; only 429s are new behavior.
 */
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many attempts. Try again in a few minutes.' },
});
/**
 * Payment prompts. Keyed by IP alone this was 10 per 10 minutes for a whole hotspot: every guest reaches us from
 * the one public address of their router, so ten people trying to pay locked out everyone else at that site with
 * "Too many payment attempts". So the limit that protects a person is per phone number (nobody's phone should be
 * flooded with M-Pesa prompts). There is deliberately no per-IP limit on top: it is the whole site's budget.
 */
const phoneOf = (req) => String(req.body?.phone ?? '').replace(/[^0-9]/g, '').slice(-9);
const stkPhoneLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, max: 6, standardHeaders: true, legacyHeaders: false,
  skip: (req) => phoneOf(req).length < 9,
  keyGenerator: (req) => `phone:${phoneOf(req)}`,
  message: { error: 'Too many payment attempts for this number. Try again in a few minutes.' },
});
const stkLimiter = stkPhoneLimiter;
// Opening live chats and sending messages are open to anyone on the hotspot, so they get a ceiling too (per site, like the
// poll above): enough for a busy site, not enough to fill the staff queue with junk.
const chatStartLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many chats started. Try again shortly.' },
});
const chatMessageLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, max: 1500, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many messages. Try again shortly.' },
});

// The guest's own page polls this every few seconds while waiting on M-Pesa,
// so the ceiling is generous — this exists to stop someone using the poll
// endpoint to brute-force checkoutId values, not to slow down a real wait.
//
// Keyed by IP like every rate limiter here, which is the wrong key for this
// specific family of routes: every guest at a hotspot site shares the one
// public IP their router's own NAT presents to us, so this ceiling is really
// a per-site budget, not a per-guest one. 4000/minute is sized for a busy
// site's worth of guests polling every few seconds at once, not for one
// person's wait — raise it further, not the window, if a bigger site still
// hits it.
const pollLimiter = rateLimit({
  windowMs: 60 * 1000, max: 4000, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many status checks. Try again shortly.' },
});

/**
 * Which build is actually running.
 *
 * `git pull` does not replace a running container, and the symptom of forgetting
 * `--build` is a 404 on a route that exists in the source — which reads as a bug
 * rather than a stale deploy. Several days went into questions this answers in
 * one request.
 *
 * The fingerprint is of this file: it changes whenever the API does, needs
 * nothing baked in at build time, and no git inside the image.
 */
const BUILD = {
  startedAt: new Date().toISOString(),
  source: (() => {
    try {
      const file = new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
      return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 12);
    } catch {
      return 'unknown';
    }
  })(),
};

// Deliberately public and above the tenant resolver: it carries nothing private,
// and needing to authenticate to ask "is the new code live?" defeats the point.
app.get('/api/version', (_req, res) => res.json(BUILD));

// Express 4 does not await handlers, so a rejected async handler becomes an
// unhandled rejection — which on Node 22+ terminates the process. One DB blip
// would take the whole API down. Route every rejection into next() instead, once,
// here, so it applies to every handler defined below without per-route ceremony.
for (const method of ['use', 'get', 'post', 'put', 'patch', 'delete']) {
  const original = app[method].bind(app);
  app[method] = (...args) =>
    original(
      ...args.map((h) =>
        typeof h === 'function' && h.length < 4
          ? function asyncSafe(req, res, next) {
              return Promise.resolve(h(req, res, next)).catch(next);
            }
          : h
      )
    );
}

// Webhooks (no auth; verified per provider, idempotent downstream)
app.use('/webhooks/daraja', daraja);
// The answers to "is this M-Pesa code real?" (payments/daraja-verify.js). Mounted here, in order, with the other M-Pesa callbacks. It used to be
// loaded with import().then(), which only attached it after every other handler, behind the tenant check: Safaricom's answers reached the
// main domain, matched no ISP and got "unknown tenant", so every pasted code ended as "M-Pesa never answered".
app.use('/webhooks/daraja', darajaVerifyRouter);
app.use('/webhooks/kopokopo', kopokopo);
app.use('/webhooks/bank', bank);
app.use('/webhooks/africa', africa);
app.use('/webhooks/forwarder', manual);
app.use('/webhooks/whatsapp', whatsappWebhook);

/**
 * Turn a thrown error into something a human can act on.
 * pg raises an AggregateError with an empty `message` when it cannot reach the
 * server (one sub-error per resolved address), which would otherwise surface in
 * the UI as a blank red banner.
 */
function describe(e) {
  const parts = e instanceof AggregateError ? (e.errors ?? []) : [e];
  const codes = new Set(parts.map((x) => x?.code).filter(Boolean));
  if (codes.has('ECONNREFUSED'))
    return 'Cannot reach the database. Is it up?  docker compose up -d';
  if (codes.has('42P01')) return 'Database tables are missing. Run: npm run migrate';
  if (codes.has('28P01') || codes.has('3D000'))
    return 'Database rejected the credentials in DATABASE_URL.';
  return e?.message || parts.map((x) => x?.message).filter(Boolean).join('; ') || `${e?.code ?? 'unknown error'}`;
}

/**
 * What a guest sees when their payment prompt failed to even reach the gateway — a DNS lookup that could not
 * resolve, a timed-out connection, the gateway itself down. Node's own error for that ("getaddrinfo EAI_AGAIN
 * api.kopokopo.com") used to go straight to the popup on the hotspot login page: technically true, and useless
 * or alarming to someone just trying to pay for WiFi. A real answer FROM the gateway (a declined shortcode, an
 * invalid number) still comes through as-is, since that one is actually about something the guest can act on;
 * only the case where nothing answered at all gets replaced. The raw error is still logged here either way, for
 * whoever is actually debugging it.
 */
function gatewayErrorMessage(e, context) {
  // KopoKopo words its errors error_message. A phone with a prompt still waiting is the common one: someone pressing Pay twice, or again before answering.
  const fromGateway = e?.response?.data?.errorMessage ?? e?.response?.data?.ResponseDescription ?? e?.response?.data?.error_message;
  if (/pending request/i.test(String(fromGateway ?? ''))) return 'A payment request is already waiting on your phone. Check for the M-Pesa prompt and enter your PIN, or wait a minute and try again.';
  if (fromGateway) return fromGateway;
  // The gateway answered, just not with a message: say what it said, so a 429 reads as "rate limited" and not as "could not be reached".
  const status = e?.response?.status;
  const said = e?.response?.data == null ? '' : ` — ${(typeof e.response.data === 'string' ? e.response.data : JSON.stringify(e.response.data)).slice(0, 300)}`;
  console.error(`${context ?? 'payment'} gateway unreachable:`, e?.code ?? '', e?.message ?? e, status ? `[HTTP ${status}]${said}` : '');
  if (status === 429) return 'The payment system is busy right now. Please wait a few seconds and try again.';
  return 'Could not reach the payment gateway right now. Please try again in a moment.';
}

/** Wrap an async handler so a rejected promise becomes a 500 instead of a hung socket. */
const wrap = (fn) => (req, res) =>
  Promise.resolve(fn(req, res)).catch((e) => {
    const msg = describe(e);
    console.error(req.method, req.path, '→', msg);
    if (!res.headersSent) res.status(e?.httpStatus ?? 500).json({ error: msg });
  });

/**
 * Cross-platform SMS relay for a sibling Vibelink deployment (vibelink-co-ke
 * today, any future one the same way). That deployment's tenants buy SMS
 * credit through their own local Daraja app — their own money, their own
 * STK push, tracked in their own database — but the message itself sends
 * through this platform's own gateway account instead of needing a second
 * gateway configured over there, one shared bill either way.
 *
 * No session, no tenant resolution — mounted here, above both, the same as
 * /webhooks/* above it: a machine-to-machine call from a server we trust,
 * authenticated by a shared secret instead of a login. PLATFORM_SMS_RELAY_KEY
 * unset means this endpoint refuses every request, not "trust nobody checks."
 */
app.post('/api/platform-sms/relay', wrap(async (req, res) => {
  const key = req.get('x-platform-api-key');
  if (!process.env.PLATFORM_SMS_RELAY_KEY || key !== process.env.PLATFORM_SMS_RELAY_KEY) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  const to = String(req.body?.to ?? '').trim();
  const body = String(req.body?.body ?? '').trim();
  const source = String(req.body?.source ?? 'unknown').slice(0, 100);
  if (!to || !body) return res.status(400).json({ error: 'to and body are required' });

  const sms = await import('./sms.js');
  const result = await sms.sendViaPlatformGateway(to, body, source);
  res.status(result.ok ? 200 : 502).json(result);
}));

/**
 * Cross-platform SMS *purchase* — the payment half of the relay above. A
 * sibling deployment's tenant now pays into this platform's own paybill
 * (its own Daraja app), not its own, on the operator's explicit call that
 * the money should always land here rather than staying local to the
 * sibling. Same auth as the relay above; same "no session, no tenant
 * resolution" mounting.
 *
 * This platform's own /api/sms/buy-credits (below, once the tenant resolver
 * has run) is the same idea for one of *our* tenants — this is that same
 * flow, just paid for by someone else's customer and reported back to them
 * instead of credited here.
 */
/**
 * Live price lookup so a sibling deployment can quote the SAME per-credit
 * price to its own users before they buy, instead of trusting a local copy
 * of platform_sms_config that can drift out of sync with this platform's
 * actual price (which is what /api/platform-sms/buy-credits above actually
 * charges).
 */
/**
 * The per-credit price for a sibling deployment: the price of the platform gateway it is assigned to (Tenants -> SMS gateways ->
 * the deployment's own assignment, platform_sms_relay_sources), else the default gateway's. The same gateway sms.js sends its
 * messages through, so a price changed on that gateway is the price quoted and charged. Before this, only the default gateway's
 * price was ever used here, so a sibling assigned to another gateway never saw that gateway's price change.
 */
/**
 * What a purchase of platform SMS credit buys and costs. The buyer gives the money they want to spend (amount, whole shillings) and
 * gets as many whole SMS as that buys at the price; the amount they typed is what they pay. A request that still gives a number of
 * SMS (quantity) is priced as before. Answers { quantity, amount } or { error }.
 */
function smsPurchase(body, price) {
  const p = Number(price) > 0 ? Number(price) : 2;
  if (body?.amount != null && body.amount !== '') {
    const amount = Math.round(Number(body.amount));
    const least = Math.ceil(p);
    if (!(amount >= least)) return { error: `Enter how much to spend: at least KES ${least}.` };
    if (amount > 150000) return { error: 'The most you can spend at once is KES 150,000.' };
    return { quantity: Math.floor(amount / p + 1e-9), amount };
  }
  const quantity = Math.round(Number(body?.quantity));
  if (!(quantity > 0)) return { error: 'Enter how much to spend.' };
  return { quantity, amount: Math.round(quantity * p) };
}

async function relayPrice(source) {
  const { rows: [cfg] } = await pool.query(
    `select coalesce(
       (select g.price_per_credit from platform_sms_relay_sources r join platform_sms_gateways g on g.id = r.gateway_id where r.source = $1),
       (select price_per_credit from platform_sms_gateways where is_default limit 1)) as price_per_credit`,
    [String(source ?? 'co.ke')]);
  return Number(cfg?.price_per_credit ?? 2);
}

app.get('/api/platform-sms/price', wrap(async (req, res) => {
  const key = req.get('x-platform-api-key');
  if (!process.env.PLATFORM_SMS_RELAY_KEY || key !== process.env.PLATFORM_SMS_RELAY_KEY) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  res.json({ pricePerCredit: await relayPrice(req.query.source) });
}));

app.post('/api/platform-sms/buy-credits', wrap(async (req, res) => {
  const key = req.get('x-platform-api-key');
  if (!process.env.PLATFORM_SMS_RELAY_KEY || key !== process.env.PLATFORM_SMS_RELAY_KEY) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  const sourceTenantId = String(req.body?.sourceTenantId ?? '').trim();
  if (!sourceTenantId) return res.status(400).json({ error: 'sourceTenantId is required' });
  let phone = String(req.body?.phone ?? '').trim();
  phone = phone.replace(/[^0-9+]/g, '').replace(/^\+?(?:254)?0?/, '254');
  if (!/^254[17]\d{8}$/.test(phone)) {
    return res.status(400).json({ error: 'That does not look like a Kenyan mobile number' });
  }

  const buy = smsPurchase(req.body, await relayPrice(req.body?.source));
  if (buy.error) return res.status(400).json({ error: buy.error });
  const { quantity, amount } = buy;

  const { rows: [owner] } = await pool.query(
    "select tenant_id from staff where is_super_admin and tenant_id is not null limit 1");
  if (!owner) return res.status(503).json({ error: 'Platform billing is not set up yet on this platform.' });

  try {
    // Same reasoning as /api/sms/buy-credits above: the platform's own paybill, since this is a
    // sibling deployment's tenant paying the platform, not the owner's own ISP collecting anything.
    const r = await mpesa.stkPush(owner.tenant_id, {
      phone, amount, accountRef: 'SMSCREDIT', description: `${quantity} SMS credits (${req.body?.source ?? 'relay'})`, platformCollect: true,
    });
    const checkoutId = r.CheckoutRequestID;
    if (!checkoutId) {
      return res.status(502).json({ error: r.errorMessage ?? r.ResponseDescription ?? 'The payment gateway did not respond' });
    }
    await pool.query(
      `insert into stk_requests (tenant_id, provider, checkout_id, phone, amount, purpose)
       values ($1,'daraja',$2,$3,$4,$5)
       on conflict (tenant_id, provider, checkout_id) do nothing`,
      [owner.tenant_id, checkoutId, phone, amount,
       { type: 'sms_credit_relay', source: 'co.ke', source_tenant_id: sourceTenantId, quantity }]);
    res.json({ checkoutId, amount, quantity });
  } catch (e) {
    res.status(502).json({ error: e.response?.data?.errorMessage ?? e.message });
  }
}));

// ── authentication ────────────────────────────────
// Mounted before tenant resolution: signing in is how you find out which tenant
// you belong to, so these routes cannot require one.

app.get('/api/auth/session', wrap(async (req, res) => {
  const s = await auth.readSession(auth.sessionToken(req));
  const sessionBlocked = s ? auth.accessBlock(s) : null;
  if (sessionBlocked) {
    await auth.destroySession(s.token).catch(() => {});
    auth.clearSessionCookie(res);
    return res.json(null);
  }
  res.json(s ? await auth.publicSession(s) : null);
}));

// Sign in with a fingerprint: reachable before a session exists, like the password login below.
app.use('/api/auth/passkey', passkeyRouter({ pool, auth, tenantByHost, limiter: loginLimiter }));

// Authenticator-app codes: turning it on and off, and the second step of signing in.
app.use('/api/auth/totp', totpRouter({ pool, auth, limiter: loginLimiter, finishSignIn: (...a) => finishSignIn(...a) }));

/** Opens the session once every step of signing in has passed (password, and the authenticator code if it is on). */
async function finishSignIn(req, res, staffId, tenantId, remember) {
  const tenant = await tenantByHost(req.hostname)
    ?? (process.env.DEV_TENANT ? await tenantByHost(process.env.DEV_TENANT) : null);
  const { token, expiresAt } = await auth.createSession(staffId, tenantId, { remember });
  auth.setSessionCookie(res, token, expiresAt);
  await pool.query('update staff set last_seen = now() where id = $1', [staffId]);
  auth.pruneSessions();
  auth.pruneHandoffs();

  const s = await auth.readSession(token);

  // Only reached when no tenant resolved from this hostname above (the apex,
  // local dev) — send them on to their own portal rather than leaving them
  // signed in on a domain that owns no tenant at all.
  let redirectTo = null;
  const root = process.env.ROOT_DOMAIN?.trim();
  // The platform owner signing in on the root domain stays there: that is the admin console, not a stray portal login.
  const onRoot = !!root && [root.toLowerCase(), `www.${root.toLowerCase()}`].includes(String(req.hostname).toLowerCase());
  if (!tenant && root && s.subdomain && req.hostname !== `${s.subdomain}.${root}` && !(onRoot && s.is_super_admin)) {
    const handoff = await auth.createHandoff(token);
    redirectTo = `https://${s.subdomain}.${root}/api/auth/handoff?token=${encodeURIComponent(handoff)}`;
  }

  return { ...(await auth.publicSession(s)), redirectTo };
}

app.post('/api/auth/login', loginLimiter, wrap(async (req, res) => {
  // `identifier` is the email-or-username field; `email` stays accepted so an
  // older client keeps working.
  const { identifier, email, password, remember = true } = req.body;
  const who = String(identifier ?? email ?? '').trim();
  if (!who || !password) return res.status(400).json({ error: 'Enter your email or username and password.' });

  /**
   * Scoped to whichever tenant this hostname belongs to, when one resolves.
   *
   * Email and username are unique across the whole platform, not per tenant,
   * so this query used to match on identity alone — valid credentials for a
   * DIFFERENT tenant than the subdomain you were sitting on still signed you
   * in, just into that other tenant's portal, rendered under this one's
   * hostname with nothing to say the two did not match. A subdomain is that
   * tenant's own front door; credentials that do not belong to it must fail
   * here exactly like a wrong password would, not open somebody else's.
   *
   * Falls back to an unscoped lookup only when no tenant resolves from the
   * hostname at all (the platform apex, local dev without DEV_TENANT) —
   * there is no tenant's door to enforce there, and this stays how anybody
   * ever reaches one to begin with.
   */
  const tenant = await tenantByHost(req.hostname)
    ?? (process.env.DEV_TENANT ? await tenantByHost(process.env.DEV_TENANT) : null);

  const { rows: [acct] } = await pool.query(
    `select st.*, t.status as tenant_status, t.suspended_reason as tenant_suspended_reason, t.subdomain from staff st
     join tenants t on t.id = st.tenant_id
     where (lower(st.email) = lower($1) or lower(st.username) = lower($1))
       and ($2::uuid is null or st.tenant_id = $2)`,
    [who, tenant?.id ?? null]);

  // Same message for "no such account" and "wrong password" would be friendlier to
  // attackers only marginally here, and the design shows distinct copy — keep the
  // design's wording but verify against a dummy hash so timing does not leak.
  // A real account that exists for a DIFFERENT tenant lands here too, by design:
  // "no account" is the honest answer for this hostname, not "wrong password".
  if (!acct) {
    await auth.verifyPassword(password, null);
    return res.status(401).json({ error: 'No account found for that email or username. Create one first.' });
  }
  if (!(await auth.verifyPassword(password, acct.password_hash)))
    return res.status(401).json({ error: 'That password is not correct.' });
  // Suspended by the platform owner: no way in. Suspended because the licence expired: sign in, to reach the licence page and pay.
  if (acct.tenant_status === 'suspended' && acct.tenant_suspended_reason !== 'expired')
    return res.status(402).json({ error: 'This account is suspended. Contact support@vibelink.co.ke.' });
  // The platform console (<root domain>/admin) is for the platform owner only: nobody else gets a session from it.
  if (req.body?.console && !acct.is_super_admin)
    return res.status(403).json({ error: 'This sign-in is for the platform owner. Use your own portal address.' });

  if (await totpEnabled(pool, acct.id)) {
    // Password right, but this account also wants a code from its authenticator app: no session yet.
    return res.json({ twoStep: true, challengeId: issueChallenge(acct.id, acct.tenant_id, remember) });
  }

  res.json(await finishSignIn(req, res, acct.id, acct.tenant_id, remember));
}));

/** Provisions a tenant plus its owner in one transaction. */
app.post('/api/auth/signup', loginLimiter, wrap(async (req, res) => {
  const { company, subdomain, name, email, phone, password, terms, username, country } = req.body;
  const sub = String(subdomain ?? '').toLowerCase().replace(/[^a-z0-9-]/g, '');
  const user = String(username ?? '').trim().replace(/[^A-Za-z0-9._-]/g, '') || null;

  if (!company) return res.status(400).json({ error: 'Enter your ISP name.' });
  if (!sub) return res.status(400).json({ error: 'Choose a portal subdomain.' });
  if (sub === DEMO_SUBDOMAIN) return res.status(409).json({ error: `${sub}.vibelink.tech is taken. Try another.` });
  if (!name) return res.status(400).json({ error: 'Enter your full name.' });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(email ?? '')))
    return res.status(400).json({ error: 'Enter a valid work email.' });
  {
    const pwProblem = passwordProblem(password);
    if (pwProblem) return res.status(400).json({ error: pwProblem });
  }
  // No terms box on the sign-up form since 2026-09-30 (the form never sends `terms`): requiring it refused every sign-up.

  const { rows: [dupeEmail] } = await pool.query('select 1 from staff where lower(email)=lower($1)', [String(email).trim()]);
  if (dupeEmail) return res.status(409).json({ error: 'That email already has an account — sign in instead.' });
  if (user) {
    const { rows: [dupeUser] } = await pool.query('select 1 from staff where lower(username)=lower($1)', [user]);
    if (dupeUser) return res.status(409).json({ error: `The username "${user}" is taken. Try another.` });
  }
  const { rows: [dupeSub] } = await pool.query('select 1 from tenants where subdomain=$1', [sub]);
  if (dupeSub) return res.status(409).json({ error: `${sub}.vibelink.tech is taken. Try another.` });

  const password_hash = await auth.hashPassword(password);
  // The country decides the currency, timezone, phone format and licence rates from the first minute.
  const { signupDefaults } = await import('./country-prices.js');
  const place = await signupDefaults(country);
  const c = await pool.connect();
  let tenant, staff;
  try {
    await c.query('begin');
    ({ rows: [tenant] } = await c.query(
      // No trial: a new tenant is active from the start. The rest of the sign-up month is free, the next month is the
      // first billed, and the licence runs to that statement's due date (the 5th, 10:00): see charges.signupLicenceEnds.
      `insert into tenants (name, subdomain, status, support_phone, licence_ends, converted_at, country, currency, timezone,
                            pppoe_client_rate, hotspot_commission_pct)
       values ($1,$2,'active',$3, $4::date, now(), $5, $6, $7, $8, $9) returning *`,
      [company, sub, phone ?? null, signupLicenceEnds(), place.country, place.currency, place.timezone, place.pppoeRate, place.hotspotPct]));
    ({ rows: [staff] } = await c.query(
      `insert into staff (tenant_id, name, phone, email, username, role, password_hash)
       values ($1,$2,$3,$4,$5,'owner',$6) returning *`,
      [tenant.id, name, phone ?? sub, String(email).trim(), user, password_hash]));
    await c.query(
      `insert into hotspot_settings (tenant_id, walled_garden) values ($1,$2) on conflict do nothing`,
      [tenant.id, [`${sub}.${(process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase()}`]]);
    await c.query('commit');

    // Starter help articles, after the commit and never fatal: a new ISP should
    // not be turned away because seeding content failed, and the account is
    // already theirs by this point.
    const { seedTenant } = await import('./seed-tenant.js');
    await seedTenant(tenant.id).catch((e) => console.error('seedTenant', tenant.id, e.message));
  } catch (e) {
    await c.query('rollback');
    throw e;
  } finally {
    c.release();
  }

  const { token, expiresAt } = await auth.createSession(staff.id, tenant.id, { remember: true });
  auth.setSessionCookie(res, token, expiresAt);
  const s = await auth.readSession(token);

  // Send them to their own portal. Signup happens on the apex, but every screen
  // resolves its tenant from the hostname, so staying here would leave them
  // looking at whichever tenant owns the apex.
  let redirectTo = null;
  // ROOT_DOMAIN, or else the address the sign-up was made on (the apex): with it empty in the API's environment no link
  // came back, and the browser stayed on the filled-in form with the account already made.
  const root = process.env.ROOT_DOMAIN?.trim() || String(req.hostname ?? '').toLowerCase().replace(/^www\./, '');
  if (root && req.hostname !== `${sub}.${root}`) {
    // The browser goes straight to the new portal, and its first visit used to land on Cloudflare's "525 SSL handshake
    // failed" for ten seconds or so while Caddy fetched the new name's certificate. Ask for it now, before answering.
    await warmPortalCertificate(`${sub}.${root}`);
    const handoff = await auth.createHandoff(token);
    redirectTo = `https://${sub}.${root}/api/auth/handoff?token=${encodeURIComponent(handoff)}`;
  }

  sendSignupWelcome({ tenant, staff, sub, user, email: String(email).trim(), phone });

  res.json({ ...(await auth.publicSession(s)), redirectTo });
}));

/**
 * Get Caddy (the `web` container, PORTAL_TLS_HOST to override) to issue a new portal's certificate now: a TLS handshake with that
 * name makes on-demand TLS fetch it, and the handshake waits until it has. Never fails the sign-up: at worst the portal is slow once.
 */
async function warmPortalCertificate(host, timeoutMs = 25000) {
  const tls = await import('node:tls');
  await new Promise((resolve) => {
    const done = () => { clearTimeout(timer); sock.destroy(); resolve(); };
    const sock = tls.connect({ host: process.env.PORTAL_TLS_HOST || 'web', port: 443, servername: host, rejectUnauthorized: false }, done);
    sock.on('error', (e) => { console.warn('portal certificate warm-up:', host, e.message); done(); });
    const timer = setTimeout(() => { console.warn('portal certificate warm-up timed out:', host); done(); }, timeoutMs);
  });
}

/**
 * The welcome a new tenant gets the moment they sign up, by email and by SMS, so they have their portal address and
 * how to sign in somewhere other than a browser tab. Never carries the password. The SMS goes out through the
 * platform's own gateway (a brand-new tenant has no gateway and no credit of their own), and the email through the
 * platform's mail settings for the same reason. Fire-and-forget: a failure here must never fail the signup.
 */
function sendSignupWelcome({ tenant, staff, sub, user, email, phone }) {
  const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();
  const portal = `https://${sub}.${root}`;
  const first = String(staff.name ?? '').trim().split(/\s+/)[0] || 'there';
  const signIn = user || email;
  const trialLine = 'You can use everything free until the 5th of next month. Then the one-off activation fee is due, and from then on you pay each month by the 5th.';

  import('./email.js').then((mail) => mail.sendSystem(
    tenant.id, email, 'Welcome to Vibelink — your portal is ready',
    [
      `Hi ${first},`,
      '',
      `Welcome to Vibelink. ${tenant.name} is set up and ready to use.`,
      '',
      `Your portal: ${portal}`,
      `Sign in with: ${signIn}`,
      'and the password you chose when you signed up. We never send passwords by email or SMS.',
      '',
      trialLine,
      '',
      'To get started, add your first router under Routers, then create your internet packages under Internet tariffs.',
      '',
      'The Vibelink team',
    ].join('\n'))).catch((e) => console.error('signup welcome email', tenant.id, e.message));

  if (phone) {
    import('./sms.js').then((sms) => sms.sendViaPlatformGateway(
      String(phone).replace(/[^0-9+]/g, '').replace(/^\+?(?:254)?0?/, '254'),
      `Welcome to Vibelink, ${first}! Your portal: ${portal} Sign in with ${signIn} and your password. ${trialLine}`,
      'signup')).catch((e) => console.error('signup welcome sms', tenant.id, e.message));
  }
}

/**
 * Adopt a session minted on another hostname.
 *
 * Only ever reachable with a ticket that the apex just issued, is good for a
 * minute, and works once. On success it sets this host's own cookie and bounces
 * to the app, so the address bar ends up clean rather than carrying the token.
 */
app.get('/api/auth/handoff', wrap(async (req, res) => {
  const sessionToken = await auth.consumeHandoff(req.query.token);
  if (!sessionToken) return res.redirect(302, '/?handoff=expired');

  const s = await auth.readSession(sessionToken);
  if (!s) return res.redirect(302, '/?handoff=expired');

  // Match the cookie to whatever life the session has left, rather than
  // re-deriving it and risking a cookie that outlives the row behind it.
  const { rows: [row] } = await pool.query(
    'select expires_at from admin_sessions where token = $1', [sessionToken]);
  auth.setSessionCookie(res, sessionToken, new Date(row.expires_at));
  res.redirect(302, '/');
}));

/**
 * "I forgot my password" for a staff sign-in — distinct from /portal/recover,
 * which is the customer-facing equivalent. Sends both channels because losing
 * the one account that can reach Settings → Email is exactly the situation
 * this exists for, and a staff row does not always have a working phone.
 *
 * Always answers the same way regardless of a match, for the same reason the
 * customer version does: which emails/usernames exist is not a free list to
 * hand back through this door.
 */
/**
 * The staff account a "forgot password" is for: by email or username, or by phone number (the last 9 digits) for someone who
 * no longer knows which email they used. A phone is matched within the ISP whose address this is; on the main site only when
 * exactly one account has it, since two ISPs can have staff on the same number.
 */
async function resetAccountFor(req, who) {
  const cols = `st.id, st.name, st.email, st.username, st.phone, st.role, st.tenant_id, t.subdomain, t.name as tenant_name`;
  const digits = who.replace(/[^0-9]/g, '');
  if (/^[+0-9\s()-]+$/.test(who) && digits.length >= 9) {
    const host = await tenantByHost(req.hostname).catch(() => null);
    const { rows } = await pool.query(
      `select ${cols} from staff st join tenants t on t.id = st.tenant_id
        where right(regexp_replace(coalesce(st.phone, ''), '[^0-9]', '', 'g'), 9) = $1 and ($2::uuid is null or st.tenant_id = $2)
        limit 2`, [digits.slice(-9), host?.id ?? null]);
    return rows.length === 1 ? rows[0] : null;
  }
  const { rows: [acct] } = await pool.query(
    `select ${cols} from staff st join tenants t on t.id = st.tenant_id
     where lower(st.email) = lower($1) or lower(st.username) = lower($1)`, [who]);
  return acct ?? null;
}
const resetCodeHash = (staffId, code) => crypto.createHash('sha256').update(`${staffId}:${code}`).digest('hex');

/** An account text (reset code): the ISP's own SMS gateway first, then the platform's, so an ISP with no SMS credit is not locked out. */
async function textAccountMessage(tenantId, phone, body) {
  const sms = await import('./sms.js');
  const r = await sms.send(tenantId, phone, 'custom', { body }).catch(() => null);
  if (r?.ok || typeof sms.sendViaPlatformGateway !== 'function') return;
  const digits = String(phone).replace(/[^0-9]/g, '');
  let to = digits.replace(/^0/, '254');
  try { const { normaliseMsisdn, tenantCountry } = await import('./phone.js'); to = normaliseMsisdn(phone, await tenantCountry(tenantId)) ?? to; } catch { /* no phone.js here: Kenyan numbers */ }
  await sms.sendViaPlatformGateway(to, body).catch(() => {});
}

/**
 * A password-reset step in the ISP's audit log. Nobody is signed in when it happens, so the automatic audit (audit.js) skips it:
 * it is written here, under the staff member it is about.
 */
async function auditPasswordReset(req, acct, action, detail = {}) {
  const ip = String(req.headers['x-forwarded-for'] ?? req.ip ?? '').split(',')[0].trim() || null;
  await pool.query(
    `insert into audit_log (tenant_id, tenant_name, actor_id, actor, role, method, path, action, status, ip, detail)
     values ($1, $2, $3, $4, $5, $6, $7, $8, 200, $9, $10::jsonb)`,
    [acct.tenant_id, acct.tenant_name ?? null, acct.id, acct.name || acct.email || acct.username || 'unknown', acct.role ?? null,
      req.method, String(req.path).slice(0, 200), action, ip, JSON.stringify(detail)]).catch((e) => console.warn('audit password reset:', e.message));
}

/** After a staff password is reset (code or link): the audit entry, and a text to the ISP's owners so a reset nobody asked for is noticed. */
async function afterPasswordReset(req, staffId, via) {
  const { rows: [acct] } = await pool.query(
    `select st.id, st.name, st.email, st.username, st.role, st.tenant_id, t.name as tenant_name
       from staff st join tenants t on t.id = st.tenant_id where st.id = $1`, [staffId]).catch(() => ({ rows: [] }));
  if (!acct) return;
  await auditPasswordReset(req, acct, `Password reset (${via})`, { via });
  const { rows: owners } = await pool.query(
    `select phone from staff where tenant_id = $1 and role = 'owner' and id <> $2 and coalesce(phone, '') <> ''
        and not coalesce(is_super_admin, false)`, [acct.tenant_id, acct.id]).catch(() => ({ rows: [] }));
  const when = new Date().toLocaleString('en-GB', { timeZone: 'Africa/Nairobi', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  for (const o of owners) {
    textAccountMessage(acct.tenant_id, o.phone,
      `${acct.tenant_name || 'Vibelink'}: ${acct.name || acct.username || acct.email} reset their password (${via}) at ${when}. If they did not, reset it again under Staff and check the audit log.`).catch(() => {});
  }
}

app.post('/api/auth/forgot', loginLimiter, wrap(async (req, res) => {
  const who = String(req.body?.identifier ?? '').trim();
  const generic = { ok: true, message: 'If that account exists, a reset code has been sent to its phone and a reset link to its email.' };
  if (!who) return res.json(generic);

  const acct = await resetAccountFor(req, who);
  if (!acct) return res.json(generic);
  await auditPasswordReset(req, acct, 'Asked for a password reset', {
    typed: /@/.test(who) ? 'email' : /^[+0-9\s()-]+$/.test(who) ? 'phone' : 'username', sms: !!acct.phone, email: !!acct.email });

  const token = await auth.createLoginToken(acct.id, 'reset');
  const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();
  const link = `https://${acct.subdomain}.${root}/reset-password?token=${token}`;
  // Falls back to "Vibelink" only for the very rare tenant row missing a
  // name — every ISP on the platform has staff whose password-reset mail
  // should say their own company, not the platform running underneath it.
  const brand = acct.tenant_name || 'Vibelink';

  if (acct.email) {
    const email = await import('./email.js');
    const t = await email.template(acct.tenant_id, 'password_reset');
    const vars = { company: brand, name: acct.name ?? '', link };
    email.sendSystem(acct.tenant_id, acct.email, email.fill(t.subject, vars), email.fill(t.body, vars)).catch(() => {});
  }
  if (acct.phone) {
    // A 6-digit code to type on the sign-in page, and the name they sign in with (for someone who forgot which email it was).
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    await pool.query(
      `insert into staff_reset_codes (staff_id, code_hash, expires_at, attempts) values ($1, $2, now() + interval '15 minutes', 0)
       on conflict (staff_id) do update set code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0`,
      [acct.id, resetCodeHash(acct.id, code)]).catch((e) => console.warn('reset code:', e.message));
    const signIn = acct.username || acct.email || acct.phone;
    textAccountMessage(acct.tenant_id, acct.phone,
      `${brand}: your password reset code is ${code} (valid 15 min). You sign in as ${signIn}. Never share this code.`).catch(() => {});
  }
  auth.pruneLoginTokens();
  res.json(generic);
}));

/** Set a new password with the code texted by /api/auth/forgot: the same email, username or phone, the code, and the new password. */
app.post('/api/auth/reset-code', loginLimiter, wrap(async (req, res) => {
  const who = String(req.body?.identifier ?? '').trim();
  const code = String(req.body?.code ?? '').replace(/[^0-9]/g, '');
  const password = req.body?.password;
  if (!who || code.length !== 6) return res.status(400).json({ error: 'Enter the 6-digit code from the text message.' });
  const pwProblem = passwordProblem(password);
  if (pwProblem) return res.status(400).json({ error: pwProblem });
  const wrong = { error: 'That code is not right, or it has expired. Ask for a new one with Forgot password.' };
  const acct = await resetAccountFor(req, who);
  if (!acct) return res.status(400).json(wrong);
  const { rows: [row] } = await pool.query(
    'select code_hash, attempts, expires_at > now() as live from staff_reset_codes where staff_id=$1', [acct.id]);
  if (!row || !row.live) return res.status(400).json(wrong);
  if (row.attempts >= 5) return res.status(429).json({ error: 'Too many wrong codes. Ask for a new one with Forgot password.' });
  const given = Buffer.from(resetCodeHash(acct.id, code));
  const stored = Buffer.from(String(row.code_hash));
  if (given.length !== stored.length || !crypto.timingSafeEqual(given, stored)) {
    await pool.query('update staff_reset_codes set attempts = attempts + 1 where staff_id=$1', [acct.id]);
    await auditPasswordReset(req, acct, 'Wrong password reset code', { attempt: Number(row.attempts) + 1 });
    return res.status(400).json(wrong);
  }
  await pool.query('update staff set password_hash=$2 where id=$1', [acct.id, await auth.hashPassword(password)]);
  await pool.query('delete from staff_reset_codes where staff_id=$1', [acct.id]);
  // As with the emailed link: nothing signed in with the old password stays signed in.
  await pool.query('delete from admin_sessions where staff_id=$1', [acct.id]);
  await afterPasswordReset(req, acct.id, 'code by SMS');
  res.json({ ok: true, signIn: acct.username || acct.email });
}));

app.post('/api/auth/reset', wrap(async (req, res) => {
  const { token, password } = req.body ?? {};
  {
    const pwProblem = passwordProblem(password);
    if (pwProblem) return res.status(400).json({ error: pwProblem });
  }

  const staffId = await auth.consumeLoginToken(token, 'reset');
  if (!staffId) return res.status(400).json({ error: 'That reset link is invalid or has expired.' });

  await pool.query('update staff set password_hash=$2 where id=$1', [staffId, await auth.hashPassword(password)]);
  // A password reset is also a reason nothing signed in with the old one should stay signed in.
  await pool.query('delete from admin_sessions where staff_id=$1', [staffId]);
  await afterPasswordReset(req, staffId, 'email link');
  res.json({ ok: true });
}));

/**
 * What /accept-invite shows before asking for anything — just enough to
 * greet the right person by name and tenant, and to tell a dead link apart
 * from one that hasn't been opened yet. Never reveals the staff row's own
 * details beyond its first name and the company inviting them.
 */
app.get('/api/auth/invite-info', wrap(async (req, res) => {
  const staffId = await auth.peekLoginToken(String(req.query.token ?? ''), 'invite');
  if (!staffId) return res.status(400).json({ error: 'That invite link is invalid or has expired.' });
  const { rows: [s] } = await pool.query(
    `select st.name, t.name as tenant_name from staff st join tenants t on t.id = st.tenant_id where st.id=$1`, [staffId]);
  res.json({ name: s?.name ?? null, tenant: s?.tenant_name ?? 'Vibelink' });
}));

/**
 * Where an invite link actually lands: choose a username and a first
 * password in one step. The username check runs before the token is
 * consumed — a taken username is a fixable mistake, and burning a
 * one-time invite link over it would mean asking whoever sent the invite
 * to send another.
 */
app.post('/api/auth/accept-invite', wrap(async (req, res) => {
  const { token, username, password } = req.body ?? {};
  {
    const pwProblem = passwordProblem(password);
    if (pwProblem) return res.status(400).json({ error: pwProblem });
  }
  const uname = String(username ?? '').trim();
  if (!uname) return res.status(400).json({ error: 'Choose a username.' });

  const staffId = await auth.peekLoginToken(token, 'invite');
  if (!staffId) return res.status(400).json({ error: 'That invite link is invalid or has expired.' });

  const { rows: [clash] } = await pool.query(
    'select 1 from staff where lower(username)=lower($1) and id<>$2', [uname, staffId]);
  if (clash) return res.status(409).json({ error: 'That username is already taken — pick another.' });

  const consumed = await auth.consumeLoginToken(token, 'invite');
  if (!consumed) return res.status(400).json({ error: 'That invite link is invalid or has expired.' });

  await pool.query('update staff set username=$2, password_hash=$3 where id=$1',
    [staffId, uname, await auth.hashPassword(password)]);
  res.json({ ok: true });
}));

/**
 * Passwordless sign-in: emails a one-use link instead of asking for a
 * password at all. Email only, unlike /api/auth/forgot — a texted link this
 * short-lived (15 min) that also signs someone in is a heavier thing to trust
 * to SMS, which several providers deliver minutes late.
 */
app.post('/api/auth/magic-link', loginLimiter, wrap(async (req, res) => {
  const who = String(req.body?.identifier ?? '').trim();
  const generic = { ok: true, message: 'If that account exists, a sign-in link has been sent to its email.' };
  if (!who) return res.json(generic);

  const { rows: [acct] } = await pool.query(
    `select st.id, st.name, st.email, st.tenant_id, t.subdomain, t.name as tenant_name from staff st
     join tenants t on t.id = st.tenant_id
     where lower(st.email) = lower($1) or lower(st.username) = lower($1)`, [who]);
  if (!acct?.email) return res.json(generic);

  const token = await auth.createLoginToken(acct.id, 'magic');
  const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();
  const link = `https://${acct.subdomain}.${root}/api/auth/magic?token=${token}`;
  const brand = acct.tenant_name || 'Vibelink';

  const email = await import('./email.js');
  const t = await email.template(acct.tenant_id, 'magic_link');
  const vars = { company: brand, name: acct.name ?? '', link };
  email.sendSystem(acct.tenant_id, acct.email, email.fill(t.subject, vars), email.fill(t.body, vars)).catch(() => {});
  auth.pruneLoginTokens();
  res.json(generic);
}));

/** Where the link in that email actually lands: redeem the token, set the cookie, go to the dashboard. */
app.get('/api/auth/magic', wrap(async (req, res) => {
  const peeked = await auth.peekLoginToken(req.query.token, 'magic');
  if (peeked && await totpEnabled(pool, peeked)) return res.redirect(302, '/?magicError=1');
  const staffId = await auth.consumeLoginToken(req.query.token, 'magic');
  if (!staffId) return res.redirect(302, '/?magicError=1');

  const { rows: [acct] } = await pool.query('select tenant_id from staff where id=$1', [staffId]);
  const { token, expiresAt } = await auth.createSession(staffId, acct.tenant_id, { remember: true });
  auth.setSessionCookie(res, token, expiresAt);
  await pool.query('update staff set last_seen = now() where id = $1', [staffId]);
  res.redirect(302, '/');
}));

app.post('/api/auth/logout', wrap(async (req, res) => {
  const token = auth.sessionToken(req);
  if (token) await auth.destroySession(token);
  auth.clearSessionCookie(res);
  res.json({ ok: true });
}));

/**
 * Caddy's on-demand TLS gate. Must sit above the tenant resolver, which 404s
 * anything it cannot place — including this request, which carries no tenant of
 * its own.
 *
 * Tenants are subdomains, so the set of hostnames needing a certificate is not
 * known ahead of time and grows every time someone signs up. Caddy asks here
 * before issuing: 200 to proceed, anything else to refuse. Without the check an
 * attacker could point any DNS name at the server and burn through Let's
 * Encrypt's rate limit for the domain.
 */
app.get('/internal/tls-check', wrap(async (req, res) => {
  const domain = String(req.query.domain ?? '').toLowerCase().trim();
  const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();

  // Only ever our own zone; a stray CNAME from elsewhere must not earn a cert.
  if (domain !== root && !domain.endsWith(`.${root}`)) return res.status(404).end();

  /**
   * The root domain always gets a certificate.
   *
   * It used to qualify by accident: tenantByHost matched on the first label, so
   * vibelink.tech resolved to the tenant whose subdomain is "vibelink". Fixing
   * that — the root belongs to no tenant — stopped this answering for the root
   * as well, and Caddy stopped serving TLS on the platform's own domain:
   * ERR_SSL_PROTOCOL_ERROR on the front page, the signup flow and the hotspot
   * preview, all from a change that was about tenant isolation.
   *
   * The root and www are ours by definition and need no tenant to prove it.
   */
  if (domain === root || domain === `www.${root}`) return res.status(200).end();
  // The demo is served by the demo API from its own database, so it is not a tenant in this one; its address is still ours.
  if (domain === `${DEMO_SUBDOMAIN}.${root}`) return res.status(200).end();

  const tenant = await tenantByHost(domain);
  return tenant ? res.status(200).end() : res.status(404).end();
}));

/**
 * The captive-portal login page.
 *
 * Mounted above the tenant resolver because it must answer in two situations the
 * resolver cannot both serve:
 *
 *   <tenant>.vibelink.tech/hotspot/login  the real page, as guests see it, and
 *                                         what the router downloads
 *   vibelink.tech/hotspot/login           the root domain, which belongs to no
 *                                         tenant — a preview, so the page can be
 *                                         looked at without joining a hotspot
 *
 * The resolver 404s anything on the root domain, which is right for tenant data
 * and wrong here.
 *
 * Public by necessity: the only automated caller is a RouterOS box running
 * /tool/fetch, which has no session and cannot acquire one. It carries a company
 * name and prices already advertised to every guest on the network.
 *
 * Both /hotspot/login and /hotspot/login.html work. RouterOS fetches the second;
 * people type the first.
 */
app.get(['/hotspot/login', '/hotspot/login.html'], wrap(async (req, res) => {
  const { loginPage, stampPage } = await import('./hotspot-portal.js');
  const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();
  const tenant = await tenantByHost(req.hostname)
    ?? (process.env.DEV_TENANT ? await tenantByHost(process.env.DEV_TENANT) : null);

  if (!tenant) {
    // The root domain. Nobody's hotspot, so show what one looks like rather than
    // a 404 — this is the address an operator will try first to see the page.
    return res.type('html').send(loginPage({
      company: 'Vibelink',
      preview: true,
      plans: [
        { title: '1 Hour', price: 20, duration_min: 60, rate_down: 3000 },
        { title: '1 Day', price: 100, duration_min: 1440, rate_down: 5000 },
        { title: '1 Week', price: 500, duration_min: 10080, rate_down: 8000 },
      ],
      portalUrl: null,
      supportPhone: null,
    }));
  }

  // Parsed ahead of the plans query below so a site-restricted bundle can be
  // filtered in — see the routerId field further down for what these two
  // query params (?router= from a router-fetched copy, ?siteRouter= from the
  // meta-refresh redirect) each mean and why forRouter must not fire on a
  // guest's own browser.
  const loginRouterId = req.query.router && req.query.router !== '1' ? String(req.query.router)
    : req.query.siteRouter ? String(req.query.siteRouter) : null;

  const { rows: plans } = await pool.query(
    `select id, title, price, duration_min, rate_down from plans p
      where tenant_id=$1 and service='hotspot' and active and visible and device_class <> 'tv'
        and (not exists (select 1 from plan_sites ps where ps.plan_id = p.id)
             or exists (select 1 from plan_sites ps where ps.plan_id = p.id and ps.router_id = $2))
      order by price limit 40`,
    [tenant.id, loginRouterId]);

  // Branding and behaviour the operator controls from Hotspot -> Settings.
  // redirect_url was configurable there but never read here — set, saved,
  // and silently ignored by the page it was meant to change.
  const { rows: [hs] } = await pool.query(
    'select banner_headline, banner_subtext, template, redirect_url, multi_device, hotspot_network, ad_text, banner_url from hotspot_settings where tenant_id=$1',
    [tenant.id]);

  // The router's own LAN gateway IP, computed the same way applyHotspotServer
  // (routeros.js) derives it from this same network setting — a plain IP
  // needs no DNS lookup at all, unlike hotspotDns below, which some guests'
  // devices simply cannot resolve (Android's "Private DNS" and similar send
  // every lookup to a public resolver instead of the router's own, and that
  // resolver has never heard of "<subdomain>.spot"). Those guests paid, got
  // a voucher, and the auto-login POST silently never reached the router at
  // all — connected to the WiFi, no internet, with nothing on screen to say
  // why. Best-effort: a malformed stored network falls back to no IP, same
  // as before this existed.
  let hotspotGateway = null;
  try {
    const { planNetwork } = await import('./routeros.js');
    hotspotGateway = planNetwork(hs?.hotspot_network ?? '10.5.50.0/24').gateway;
  } catch { /* keep the DNS-name fallback as the only option */ }

  // Read on its own so a database without the column yet still serves the page (the box simply stays on top).
  const { rows: [pos] } = await pool.query('select login_position from hotspot_settings where tenant_id=$1', [tenant.id]).catch(() => ({ rows: [] }));

  const html = loginPage({
    loginPosition: pos?.login_position ?? 'top',
    currency: String(tenant.currency ?? 'KES').trim(),
    company: tenant.name ?? 'WiFi',
    plans,
    supportPhone: tenant.support_phone ?? null,
    portalUrl: tenant.subdomain ? `https://${tenant.subdomain}.${root}` : null,
    headline: hs?.banner_headline ?? null,
    subtext: hs?.banner_subtext ?? null,
    template: hs?.template ?? 'sleek',
    redirectUrl: hs?.redirect_url ?? null,
    // ?tv=1 for a set-top box or smart TV: same page, sized to be read from a
    // sofa and typed with a remote.
    tvMode: req.query.tv === '1',
    // Only the copy destined for the router carries RouterOS template syntax.
    // A person opening this in a browser gets a page with no raw $(...) in it.
    // Historically this was a bare "1" — a boolean, not an id. Configure now
    // passes the router's real id instead (the two purposes turn out to be
    // one signal: only a router-fetched copy needs to know which router it
    // is), so any truthy value still means "fetched by a router" and the
    // value itself, when it isn't just the old literal "1", is that router's
    // id — passed straight through unvalidated; /hotspot/buy is where an id
    // that doesn't belong to this tenant actually gets rejected.
    forRouter: !!req.query.router,
    // siteRouter carries the same id through the meta-refresh redirect below
    // (loginPage's routerRedirect) without ever setting forRouter — that
    // redirect target is fetched by a guest's own browser, not RouterOS, so
    // it must never re-trigger the very redirect that sent it here.
    routerId: loginRouterId,
    // This phone's own address, carried from the router's copy through the redirect, so a purchase made on this copy can sign the same phone in.
    deviceMac: /^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/.test(String(req.query.mac ?? '')) ? String(req.query.mac).toUpperCase() : null,
    loyalty: await selfServeOn(pool, tenant.id),
    wallet: (await walletSettings(pool, tenant.id)).enabled,
    // The tap-to-connect link in the payment SMS — see notifyVoucher in
    // apply.js. Digits/letters/hyphen only: this becomes the literal RADIUS
    // username on submit, so anything else is dropped rather than trusted.
    prefillCode: /^[A-Za-z0-9-]{1,20}$/.test(String(req.query.code ?? '')) ? req.query.code : null,
    // Where the login form falls back to when this copy was fetched directly
    // from us rather than proxied by RouterOS (see submitHotspotLogin in
    // hotspot-portal.js) — the router's own hotspot DNS name, always
    // reachable in plain HTTP directly on the LAN with no interception
    // trickery needed. Must match the dnsName applyHotspotServer actually
    // pushed (routeros.js, `${subdomain}.spot`, falling back to the same
    // 'billing.spot' default when a tenant has no subdomain yet).
    hotspotDns: tenant.subdomain ? `${tenant.subdomain}.spot` : 'billing.spot',
    hotspotGateway,
    adText: hs?.ad_text ?? null,
    adUrl: hs?.banner_url ?? null,
  });
  // On a holiday in the ISP's country: a garland and greeting across the top. Part of the page, so the router's own
  // copy picks it up (and drops it the day after) through the 10-minute login page sync.
  const hd = await import('./holidays.js');
  // ?holiday=christmas (or any of the country's holiday ids) shows it on any day, to see how it looks.
  const decor = hd.previewDecor(tenant, req.query.holiday) ?? hd.tenantDecor(tenant);
  const i = decor ? html.lastIndexOf('</body>') : -1;
  res.type('html').send(stampPage(i >= 0 ? html.slice(0, i) + hd.decorHtml(decor) + html.slice(i) : html));
}));

/**
 * What a website client's own site asks before it shows itself: {"status":"active"} or {"status":"suspended"} (see web-services.js). By the client's
 * private key. Public and ahead of the tenant middleware on purpose: the site calling it has no session, and it reveals nothing but the one word.
 * Open to any origin so a page script can read it too.
 */
app.get('/api/public/web-status/:key', wrap(async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*').set('Cache-Control', 'no-store');
  const out = await (await import('./web-services.js')).publicStatus(req.params.key);
  if (!out) return res.status(404).json({ error: 'unknown' });
  res.json(out);
}));

/** A website client's own page: their services, invoices and payments, by the private key in the link we send them. */
app.get('/api/public/web-client/pay-status/:checkoutId', wrap(async (req, res) => {
  const { rows: [r] } = await pool.query(
    "select status, result_desc from stk_requests where checkout_id=$1 and purpose->>'type' = 'web_client'", [req.params.checkoutId]);
  res.json(r ?? { status: 'unknown' });
}));
app.get('/api/public/web-client/:key', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const out = await (await import('./web-services.js')).portalView(req.params.key);
  if (!out) return res.status(404).json({ error: 'This link is not valid.' });
  res.json(out);
}));
/** Pay now: an M-Pesa prompt on the client's phone, paid into the platform paybill under their account number. */
app.post('/api/public/web-client/:key/pay', stkLimiter, wrap(async (req, res) => {
  const w = await import('./web-services.js');
  const c = await w.clientByPortalKey(req.params.key);
  if (!c) return res.status(404).json({ error: 'This link is not valid.' });
  const view = await w.portalView(req.params.key);
  const phone = String(req.body?.phone ?? '').replace(/[^0-9+]/g, '').replace(/^\+?(?:254)?0?/, '254');
  if (!/^254[17]\d{8}$/.test(phone)) return res.status(400).json({ error: 'That does not look like a Kenyan mobile number.' });
  const amount = req.body?.amount == null || req.body.amount === '' ? view.owed : Number(req.body.amount);
  if (!(amount >= 10)) return res.status(400).json({ error: view.owed > 0 ? 'The smallest payment is KES 10.' : 'Nothing is due right now. Enter an amount of at least KES 10 to pay ahead.' });
  if (amount > 250000) return res.status(400).json({ error: 'M-Pesa allows at most KES 250,000 in one prompt.' });
  try {
    const owner = await ownerTenantId();
    const data = await mpesa.stkPush(owner, { phone, amount, accountRef: c.billing_ref, description: 'Hosting', platformCollect: true });
    const checkoutId = data?.CheckoutRequestID ?? null;
    if (!checkoutId) return res.status(502).json({ error: 'M-Pesa did not accept the request. Try again in a moment.' });
    await pool.query(
      `insert into stk_requests (tenant_id, provider, checkout_id, phone, amount, purpose) values ($1,'daraja',$2,$3,$4,$5)
       on conflict (tenant_id, provider, checkout_id) do nothing`, [owner, checkoutId, phone, Math.round(amount), { type: 'web_client', web_client_id: c.id }]);
    res.json({ phone, amount, checkoutId });
  } catch (e) {
    res.status(e.status ?? 502).json({ error: e.response?.data?.errorMessage ?? e.message });
  }
}));

/**
 * Just enough to brand the sign-in screen before anyone has signed in.
 *
 * AuthGate has no session yet at that point — no staff row, no tenant_id,
 * nothing — but the hostname alone already says which ISP this is
 * (<subdomain>.vibelink.tech), the same fact /hotspot/login already relies
 * on to brand the captive portal pre-login. Ahead of the generic
 * tenant-resolution middleware and its session lookup/suspension check on
 * purpose: this is one cosmetic string, not a gate anything should have to
 * pass through, and a suspended tenant's own staff still deserve to see
 * their own company name on the screen they need to log in from.
 */
/**
 * What the public page on the root domain says, as last saved from the admin console (Website tab). null means
 * nothing has been saved and the page shows its built-in wording; so does a database without the table yet.
 */
/** The country the sign-up form starts on: Cloudflare's guess from the visitor's address, if it is one we serve. */
app.get('/api/public/signup-country', wrap(async (req, res) => {
  const { COUNTRIES } = await import('./phone.js');
  const guess = String(req.get('cf-ipcountry') ?? '').toUpperCase();
  res.json({
    country: COUNTRIES[guess] ? guess : 'KE',
    countries: Object.entries(COUNTRIES).map(([code, c]) => ({ code, name: c.name, currency: c.currency })),
  });
}));

app.get('/api/public/site', wrap(async (_req, res) => {
  const row = await pool.query('select content, updated_at from platform_site where id = 1').then((r) => r.rows[0]).catch(() => null);
  res.json({ content: row?.content ?? null, updatedAt: row?.updated_at ?? null });
}));

/**
 * Today's holiday greeting for a public page (customer portal, website), or {} when it is not a holiday or it is
 * switched off. A tenant's address: that ISP's country and name. The platform's own website: the visitor's country
 * (Cloudflare's guess) when we know its holidays, else the platform's.
 */
app.get('/api/public/holiday', wrap(async (req, res) => {
  const hd = await import('./holidays.js');
  const tenant = await tenantByHost(req.hostname)
    ?? (process.env.DEV_TENANT ? await tenantByHost(process.env.DEV_TENANT) : null);
  // The markup is the hotspot page's own (holidays.js decorHtml), so every page shows the same decoration.
  const send = (d) => res.json(d ? { ...d, html: hd.decorHtml(d) } : {});
  if (tenant) return send(hd.previewDecor(tenant, req.query.holiday) ?? hd.tenantDecor(tenant));
  const { ownerTenantId } = await import('./charges.js');
  const owner = await ownerTenantId().catch(() => null);
  const { rows: [p] } = owner ? await pool.query('select country, timezone, holiday_greetings from tenants where id=$1', [owner]) : { rows: [] };
  if (req.query.holiday) return send(hd.previewDecor({ name: 'Vibelink', country: p?.country, timezone: p?.timezone }, req.query.holiday));
  if (!hd.cleanSettings(p?.holiday_greetings).site) return send(null);
  const guess = String(req.get('cf-ipcountry') ?? '').trim().toUpperCase();
  const country = hd.knownCountry(guess) ? guess : String(p?.country ?? 'KE').trim().toUpperCase();
  send(hd.tenantDecor({ name: 'Vibelink', country, timezone: hd.knownCountry(guess) ? (await import('./country-prices.js')).TIMEZONES[guess] : p?.timezone, holiday_greetings: { pages: true } }));
}));

app.get('/api/public/brand', wrap(async (req, res) => {
  const tenant = await tenantByHost(req.hostname)
    ?? (process.env.DEV_TENANT ? await tenantByHost(process.env.DEV_TENANT) : null);
  if (!tenant) return res.status(404).json({ error: 'unknown tenant' });
  const { rows: [row] } = await pool.query('select favicon_mime from tenants where id=$1', [tenant.id]);
  res.json({ name: tenant.name ?? null, hasFavicon: !!row?.favicon_mime });
}));

/**
 * The actual bytes for the above. Same pre-middleware placement and the
 * same reasoning — a tab icon has to load on the sign-in screen too, before
 * there is any session to gate it behind, and it has to load for a
 * suspended tenant's own staff the same as their company name does.
 *
 * Cached for a day: an operator who just uploaded a new one can hard-refresh
 * to see it immediately, and everyone else's browser tab catches up within a
 * day rather than this being fetched fresh on every single page load.
 */
app.get('/api/public/logo', wrap(async (req, res) => {
  const tenant = await tenantByHost(req.hostname)
    ?? (process.env.DEV_TENANT ? await tenantByHost(process.env.DEV_TENANT) : null);
  if (!tenant) return res.status(404).end();
  const { rows: [row] } = await pool.query('select logo, logo_mime from tenants where id=$1', [tenant.id]);
  if (!row?.logo_mime) return res.status(404).end();
  res.set('Cache-Control', 'public, max-age=3600');
  res.type(row.logo_mime).send(row.logo);
}));

app.get('/api/public/favicon', wrap(async (req, res) => {
  const tenant = await tenantByHost(req.hostname)
    ?? (process.env.DEV_TENANT ? await tenantByHost(process.env.DEV_TENANT) : null);
  if (!tenant) return res.status(404).end();
  const { rows: [row] } = await pool.query(
    'select favicon, favicon_mime from tenants where id=$1', [tenant.id]);
  if (!row?.favicon_mime) return res.status(404).end();
  res.set('Cache-Control', 'public, max-age=86400');
  res.type(row.favicon_mime).send(row.favicon);
}));

/**
 * What a customer sees after scanning a staff ID badge's QR code. Same
 * pre-middleware placement as the brand/favicon routes just above, for the
 * same reason but stronger here: this genuinely needs no tenant-by-host
 * resolution at all — verification_token alone already names exactly one
 * staff member, tenant included — so it must not depend on req.hostname
 * matching a real tenant the way the generic middleware would otherwise
 * require. Only the fields a stranger checking a badge needs; nothing here
 * overlaps with login credentials, on purpose (see the schema comment on
 * verification_token).
 */
app.get('/api/public/staff-verify/:token', wrap(async (req, res) => {
  const { rows: [s] } = await pool.query(
    `select s.name, s.role, s.photo_data,
            t.name as company_name, t.support_phone as company_phone,
            coalesce(hr.employment_status, 'active') as employment_status,
            hr.hired_at, hr.employee_no, hr.badge_expires_at
       from staff s
       join tenants t on t.id = s.tenant_id
       left join hr_profiles hr on hr.staff_id = s.id
      where s.verification_token = $1`,
    [req.params.token]);
  if (!s) return res.status(404).json({ error: 'No staff member matches this ID' });
  res.json({
    name: s.name, role: s.role, photoData: s.photo_data, companyName: s.company_name,
    // The staff member's own phone number is deliberately never returned
    // here — this route is scannable by anyone, not just the customer it
    // was made for, and a personal number is exactly the kind of thing
    // that shouldn't end up on an infinitely-scannable public page even
    // though it's printed on the physical badge itself. companyPhone
    // gives a safe way to double-check by calling the business instead.
    companyPhone: s.company_phone,
    active: s.employment_status === 'active', hiredAt: s.hired_at, employeeNo: s.employee_no,
    expiresAt: s.badge_expires_at,
    expired: s.badge_expires_at ? new Date(s.badge_expires_at) < new Date() : false,
  });
}));

/**
 * A public, unguessable link to one specific invoice — the invoice's own id (a random UUID) is the
 * token, same convention as /api/public/staff-verify's verification_token just above. Reachable from
 * any hostname, not gated by tenant subdomain or portal login, so it can be shared by SMS/WhatsApp/
 * email to a customer who has never signed into the portal at all — see frontend's /invoice/:id.
 *
 * What's returned is deliberately thin: first name only (not the full name or phone) and the account
 * code they would already type on a receipt anyway — nothing here is more exposed than what's already
 * printed on the paybill instructions themselves, since this link can end up screenshotted or
 * forwarded well beyond the one customer it was made for.
 */
app.get('/api/public/invoices/:id', wrap(async (req, res) => {
  const { rows: [inv] } = await pool.query(
    `select i.number, i.amount, i.paid, i.due_date, i.status,
            s.name as subscriber_name, s.account_code,
            p.title as plan_title,
            t.name as company, t.support_phone
       from invoices i
       join subscribers s on s.id = i.subscriber_id
       join tenants t on t.id = i.tenant_id
       left join plans p on p.id = s.plan_id
      where i.id = $1`,
    [req.params.id]);
  if (!inv) return res.status(404).json({ error: 'No such invoice' });
  res.json({
    number: inv.number, amount: inv.amount, paid: inv.paid, dueDate: inv.due_date, status: inv.status,
    planTitle: inv.plan_title, company: inv.company, supportPhone: inv.support_phone,
    subscriberName: (inv.subscriber_name ?? '').trim().split(/\s+/)[0] ?? '',
    accountCode: inv.account_code,
  });
}));

/**
 * Pay that same invoice from the public link — no session, no portal login, rate-limited the same
 * way every other STK trigger in this file is (stkLimiter). Reuses stkPushForSubscriber exactly as
 * the authenticated /portal/pay-invoice does; the only difference is being told which invoice by its
 * id in the URL instead of by a portal session's own subscriber_id.
 */
app.post('/api/public/invoices/:id/pay', stkLimiter, wrap(async (req, res) => {
  const { rows: [inv] } = await pool.query(
    `select i.id, i.tenant_id, i.number, i.amount, i.paid, i.subscriber_id, s.router_id, s.account_code
       from invoices i join subscribers s on s.id = i.subscriber_id
      where i.id=$1 and i.status in ('open','partial')`,
    [req.params.id]);
  if (!inv) return res.status(404).json({ error: 'That invoice was not found, or is already settled.' });

  const owed = Number(inv.amount) - Number(inv.paid);
  const amount = req.body?.amount != null ? Number(req.body.amount) : owed;
  if (!(amount > 0) || amount > 1_000_000) {
    return res.status(400).json({ error: 'Enter a valid amount to pay.' });
  }

  let phone = String(req.body?.phone ?? '').trim();
  phone = await msisdnFor(inv.tenant_id, phone);
  if (!phone) {
    return res.status(400).json({ error: await badNumberMessage(inv.tenant_id) });
  }

  try {
    const { checkoutId } = await stkPushForSubscriber(inv.tenant_id, {
      phone, amount, accountCode: inv.account_code, description: `Invoice ${inv.number}`,
      purpose: { subscriber_id: inv.subscriber_id, invoice_id: inv.id }, routerId: inv.router_id,
    });
    res.json({ phone, amount, checkoutId });
  } catch (e) {
    res.status(e.status ?? 502).json({ error: e.response?.data?.errorMessage ?? e.message });
  }
}));

/** What the public invoice page polls while an STK prompt is out — scoped to invoice-pay requests only. */
app.get('/api/public/invoices/pay-status/:checkoutId', wrap(async (req, res) => {
  const { rows: [r] } = await pool.query(
    `select status, result_desc from stk_requests
      where checkout_id=$1 and purpose ? 'invoice_id'`,
    [req.params.checkoutId]);
  res.json(r ?? { status: 'unknown' });
}));

/** "Adding a TV or console?" — see devicesPage() for what this actually does. */
app.get('/hotspot/devices', wrap(async (req, res) => {
  const tenant = await tenantByHost(req.hostname)
    ?? (process.env.DEV_TENANT ? await tenantByHost(process.env.DEV_TENANT) : null);
  const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();
  const { devicesPage } = await import('./hotspot-portal.js');
  res.type('html').send(devicesPage({
    company: tenant?.name ?? 'WiFi',
    currency: String(tenant?.currency ?? 'KES').trim(),
    apiBase: tenant?.subdomain ? `https://${tenant.subdomain}.${root}` : '',
    // Carried from the login page's own "Adding a TV or console?" link —
    // see /hotspot/tv-options for why this scopes the device list and the
    // bundles offered to just this one site.
    routerId: req.query.router && req.query.router !== '1' ? String(req.query.router) : null,
  }));
}));

/**
 * Where a login lands when the operator has not set Hotspot -> Settings ->
 * "Redirect after login".
 *
 * The fallback used to be RouterOS's own $(link-orig) — wherever the guest's
 * browser was originally headed. That is only reliable when the guest was
 * genuinely intercepted mid-request; a guest who opened the portal directly
 * (typed the hotspot DNS name, used a bookmark, tapped the SMS link below)
 * has no "original" request to return to, and $(link-orig) then points back
 * at the login page itself — a login that "succeeds" and reloads the same
 * sign-in form, which reads exactly like the redirect not happening at all.
 * A page on our own walled-garden-reachable host always resolves, so this
 * replaces link-orig as the default rather than depending on it.
 */
app.get('/hotspot/connected', wrap(async (req, res) => {
  const tenant = await tenantByHost(req.hostname)
    ?? (process.env.DEV_TENANT ? await tenantByHost(process.env.DEV_TENANT) : null);
  const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();
  const iconTag = tenant?.subdomain
    ? `<link rel="icon" href="https://${tenant.subdomain}.${root}/api/public/favicon">` : '';
  const sp = speedPanel({ apiBase: tenant?.subdomain ? `https://${tenant.subdomain}.${root}` : '', source: 'connected' });
  res.type('html').send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connected</title>
${iconTag}
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
background:#f5f6f3;color:#161a17;font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;padding:20px}
.card{max-width:360px;text-align:center;background:#fff;border:1px solid rgba(128,128,128,.25);
border-radius:14px;padding:34px 26px}
h1{margin:0 0 8px;font-size:22px}p{margin:0;color:#8a9186;font-size:14.5px}
button{width:100%;padding:11px;font-size:15px;font-weight:600;color:#fff;background:#0f7a5f;border:0;border-radius:9px;cursor:pointer;font-family:inherit}
button:disabled{opacity:.55}.sp{margin-top:22px;padding-top:18px;border-top:1px solid rgba(128,128,128,.25)}
${sp.css}</style>
</head><body><div class="card">
<h1>You're connected</h1>
<p>${tenant?.name ? `Enjoy your internet from ${tenant.name}.` : 'Enjoy your internet.'}</p>
<div class="sp">${sp.html}</div>
</div><script>${sp.js}</script></body></html>`);
}));

/**
 * Buy a bundle from the captive portal, with no account.
 *
 * A hotspot guest has no login and never will — they pick a bundle, get an
 * M-Pesa prompt, and receive a code. Public for the same reason the page is:
 * they are standing on the walled garden with no session and no way to get one.
 *
 * The purchase itself goes through the same funnel as every other payment, so a
 * voucher is issued and texted by the code that already does that. Nothing here
 * grants access on its own — access follows the money arriving.
 */
app.post('/hotspot/buy', stkLimiter, wrap(async (req, res) => {
  const tenant = await tenantByHost(req.hostname)
    ?? (process.env.DEV_TENANT ? await tenantByHost(process.env.DEV_TENANT) : null);
  if (!tenant) return res.status(404).json({ error: 'Unknown network' });

  const planId = String(req.body?.planId ?? '');
  let phone = String(req.body?.phone ?? '').trim();
  if (!phone) return res.status(400).json({ error: 'Enter the M-Pesa number to pay from' });

  // A wallet top-up (visitor-wallet.js) is the same prompt through the same gateway, for an amount instead of a bundle. The prompt is marked
  // as a top-up before this answers, which is before the visitor can have entered their PIN, so the money is put in the wallet when it arrives.
  const topup = req.body?.wallet ? await topupRequest(pool, tenant.id, req.body) : null;
  if (topup?.error) return res.status(topup.status).json({ error: topup.error });
  if (topup) {
    const answer = res.json.bind(res);
    res.json = (body) => {
      if (!body?.checkoutId) return answer(body);
      markTopup(pool, tenant.id, body.checkoutId).catch((e) => console.error('wallet top-up could not be marked:', body.checkoutId, e.message)).then(() => answer(body));
      return res;
    };
  }

  // The phone this purchase is made from. Remembered against the payment's checkout id once the gateway has one, so that when the
  // money arrives the voucher can be tied to this device and the router signs it in by itself. A bad or missing address changes nothing.
  const deviceMac = String(req.body?.mac ?? '').trim().toUpperCase();
  if (/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(deviceMac)) {
    const sendJson = res.json.bind(res);
    res.json = (body) => {
      if (body?.checkoutId) {
        pool.query(
          `insert into hotspot_pending_devices (tenant_id, checkout_id, phone, mac) values ($1,$2,$3,$4)
           on conflict (tenant_id, checkout_id) do update set mac = excluded.mac, phone = excluded.phone, created_at = now()`,
          [tenant.id, String(body.checkoutId), String(phone), deviceMac]).catch((e) => console.warn('pending device:', e.message));
      }
      return sendJson(body);
    };
  }

  // 07xx, +2547xx and 2547xx all arrive; Daraja wants the last form.
  phone = await msisdnFor(tenant.id, phone);
  if (!phone) {
    return res.status(400).json({ error: await badNumberMessage(tenant.id) });
  }

  // Which physical router served this guest's login page — embedded in the
  // page itself at Configure time (see the `?router=` on the pushed login
  // URL) and echoed back here by the page's own JS. Optional and
  // best-effort: a page cached from before this existed, or a login served
  // some other way, simply has nothing to say and the sale still goes
  // through — this only ever adds attribution, never blocks a purchase.
  // Verified against this tenant, not trusted outright, same reasoning as
  // every other id the portal hands back to itself.
  let routerId = String(req.body?.routerId ?? '').trim() || null;
  if (routerId) {
    const { rows: [r] } = await pool.query(
      'select id from routers where id=$1 and tenant_id=$2', [routerId, tenant.id]);
    if (!r) routerId = null;
  }

  const { rows: [plan] } = topup ? { rows: [{ id: null, title: 'Wallet top-up', price: topup.amount }] } : await pool.query(
    `select id, title, price from plans
      where id=$1 and tenant_id=$2 and service='hotspot' and active`,
    [planId, tenant.id]);
  if (!plan) return res.status(404).json({ error: 'That bundle is no longer on sale' });

  const { config } = await import('./db.js');
  /**
   * Which gateway actually takes the payment is the operator's own choice —
   * Hotspot -> Settings -> "Payment method" — not a fixed priority order.
   * This used to always prefer KopoKopo whenever it happened to be
   * configured, so a tenant who set up both gateways and picked "M-Pesa
   * Paybill" in settings (say, because KopoKopo's till has a lower limit,
   * or they simply prefer Daraja) had every hotspot sale silently routed
   * through KopoKopo anyway — the setting was saved, shown as selected, and
   * never once read here.
   */
  const { rows: [hs] } = await pool.query(
    'select payment_method from hotspot_settings where tenant_id=$1', [tenant.id]);
  const sitePb = await sitePiggyback(tenant.id, routerId);
  const method = sitePb ? 'piggyback' : (hs?.payment_method ?? 'kopokopo');
  if (AFRICA_PROVIDERS.includes(method)) {
    const gw = await findAfricaGateway(tenant.id, 'hotspot', method);
    if (!gw) {
      return res.status(503).json({ error: 'That payment method is not set up yet. Ask the operator to finish Settings → Payment gateways.' });
    }
    try {
      const out = await africaStk(tenant.id, gw, { phone, amount: Number(plan.price), accountRef: 'hotspot', description: plan.title, purpose: { plan_id: plan.id, router_id: routerId } });
      return res.json({ checkoutId: out.checkoutId, phone, amount: Number(plan.price), plan: plan.title, redirectUrl: out.redirectUrl, note: out.note });
    } catch (e) {
      return res.status(e.status ?? 502).json({ error: gatewayErrorMessage(e, 'hotspot/buy') });
    }
  }

  let kk = null, daraja = null, piggyback = null;
  if (method === 'kopokopo') kk = await config(tenant.id, 'kopokopo');
  else if (method === 'paybill') daraja = await config(tenant.id, 'daraja');
  else if (method === 'piggyback' && sitePb) piggyback = sitePb;
  else if (method === 'piggyback') {
    const { rows: [pb] } = await pool.query(
      "select shortcode, credentials from tenant_payment_config where tenant_id=$1 and provider='piggyback_till'",
      [tenant.id]);
    piggyback = pb ?? null;
  } else {
    return res.status(503).json({
      error: `Hotspot payment method "${method}" does not support in-page STK push. `
        + 'Pick KopoKopo or M-Pesa Paybill in Hotspot → Settings.',
    });
  }
  /**
   * PartyB-override STK push only works against Safaricom for an app with
   * aggregator/API-partner approval — without it, every one of these pushes
   * would be dispatched, then rejected or misrouted by Safaricom, which
   * looks to a guest exactly like "the popup never came" for money that may
   * still have moved. Fails closed until that approval is confirmed and this
   * is flipped on, rather than letting a tenant configure a till that quietly
   * does not work the moment a real guest tries to pay it.
   */
  if (method === 'piggyback' && process.env.PIGGYBACK_TILL_ENABLED !== 'true') {
    return res.status(503).json({
      error: 'Direct settlement is not switched on yet — the platform owner enables it once Safaricom has approved the platform shortcode. '
        + 'Pick another payment method in Hotspot → Settings for now.',
    });
  }
  if (method === 'piggyback' && !piggyback) {
    return res.status(503).json({
      error: 'Hotspot is set to settle directly to your till, paybill or bank, but none has been registered yet. '
        + 'Add it under Hotspot → Settings → Payment gateways.',
    });
  }
  // No gateway of the tenant's own — same fallback PPPoE already gets via
  // stkPushForSubscriber: route through the platform owner's paybill instead
  // of leaving the guest with a hard failure, when the tenant opted into it.
  // The router can overrule it: a site set to 'platform' pays the platform paybill even when the tenant has their
  // own gateway, and one set to 'own' never does.
  // Hotspot money NEVER goes through the platform paybill: every tenant's hotspot payments settle straight into their own till, paybill or bank. Only PPPoE
  // payments use the platform paybill (and the platform's settlement). A tenant with no gateway of their own has to set one up for hotspot.
  const usePlatformCollect = false;
  if (!kk && !daraja && !piggyback) {
    return res.status(503).json({
      error: 'Hotspot payments settle straight into your own till, paybill or bank, and none is set up yet. '
        + 'Add it under Hotspot → Settings → Payment gateways.',
    });
  }

  try {
    let checkoutId;
    if (kk && !usePlatformCollect) {
      const gw = await import('./payments/kopokopo.js');
      checkoutId = await gw.stkPush(tenant.id, {
        phone, amount: Number(plan.price), planId: plan.id, mac: null, routerId, service: 'hotspot',
      });
    } else if (piggyback && !usePlatformCollect) {
      const { rows: [owner] } = await pool.query(
        "select tenant_id from staff where is_super_admin and tenant_id is not null limit 1");
      if (!owner) return res.status(503).json({ error: 'The platform Daraja app is not set up yet — ask the platform owner.' });
      const gw = await import('./payments/daraja.js');
      const r = await gw.stkPush(owner.tenant_id, {
        phone, amount: Number(plan.price),
        accountRef: 'HOTSPOT', description: plan.title,
        dest: piggybackDest(piggyback),
      });
      checkoutId = r.CheckoutRequestID;
      if (!checkoutId) {
        return res.status(502).json({ error: r.errorMessage ?? r.ResponseDescription ?? 'The payment gateway did not respond' });
      }
      // Scoped to the real tenant, not the owner: the money never touches the
      // platform's own balance (PartyB was this tenant's till), so this is an
      // ordinary hotspot purpose — no `type`, no settlement/commission — same
      // shape as the plain daraja branch below, just dispatched through a
      // different app's credentials.
      await pool.query(
        `insert into stk_requests (tenant_id, provider, checkout_id, phone, amount, purpose)
         values ($1,'daraja',$2,$3,$4,$5)
         on conflict (tenant_id, provider, checkout_id) do nothing`,
        [tenant.id, checkoutId, phone, Number(plan.price), { plan_id: plan.id, router_id: routerId }]);
    } else if (usePlatformCollect) {
      const { rows: [owner] } = await pool.query(
        "select tenant_id from staff where is_super_admin and tenant_id is not null limit 1");
      if (!owner) return res.status(503).json({ error: 'Platform collection is not set up yet — ask the platform owner.' });
      const gw = await import('./payments/daraja.js');
      const r = await gw.stkPush(owner.tenant_id, {
        phone, amount: Number(plan.price),
        accountRef: `${tenant.subdomain}-HOTSPOT`.slice(0, 20), description: plan.title,
        platformCollect: true,
      });
      checkoutId = r.CheckoutRequestID;
      if (!checkoutId) {
        return res.status(502).json({ error: r.errorMessage ?? r.ResponseDescription ?? 'The payment gateway did not respond' });
      }
      await pool.query(
        `insert into stk_requests (tenant_id, provider, checkout_id, phone, amount, purpose)
         values ($1,'daraja',$2,$3,$4,$5)
         on conflict (tenant_id, provider, checkout_id) do nothing`,
        [owner.tenant_id, checkoutId, phone, Number(plan.price), {
          type: 'platform_collect', tenant_id: tenant.id, plan_id: plan.id, router_id: routerId,
          commissionPct: Number(tenant.settlement_commission_pct ?? 5),
        }]);
    } else {
      const gw = await import('./payments/daraja.js');
      const r = await gw.stkPush(tenant.id, {
        phone, amount: Number(plan.price),
        accountRef: 'HOTSPOT', description: plan.title,
      });
      checkoutId = r.CheckoutRequestID;
      if (!checkoutId) {
        return res.status(502).json({ error: r.errorMessage ?? r.ResponseDescription ?? 'The payment gateway did not respond' });
      }
      /**
       * `plan_id`, not `hotspot_plan_id` — handleStkResult in daraja.js reads
       * `p.plan_id` off this row (`target: ... : { type: 'hotspot',
       * planId: p.plan_id, mac: p.mac }`), and the two names never matched.
       *
       * Every guest who paid a tenant's hotspot through Daraja — anyone
       * without KopoKopo configured, since that is the only other channel
       * this route offers — was charged, the callback found this row, and
       * `issueVoucherAccess` was then called with planId=undefined. No
       * voucher, no SMS, and the only trace was a caught, unlogged-to-anyone
       * exception: handleStkResult's caller only does `.catch(console.error)`.
       * The portal page kept polling forever, because the status it read back
       * was 'success' with no code — which the page's own JS does not
       * recognise as either finished or failed, so it just sits on "Check
       * your phone and enter your M-Pesa PIN" after the phone has already
       * been charged. That is what "the popup does not work, on payment"
       * actually was: not the popup, and not KopoKopo — Daraja hotspot sales,
       * silently, for as long as this key mismatch existed.
       *
       * KopoKopo's own stkPush already writes `plan_id` correctly, which is
       * how this was found: the two gateways' inserts sat a few lines apart
       * using different names for the same thing.
       */
      await pool.query(
        `insert into stk_requests (tenant_id, provider, checkout_id, phone, amount, purpose)
         values ($1,'daraja',$2,$3,$4,$5)
         on conflict (tenant_id, provider, checkout_id) do nothing`,
        [tenant.id, checkoutId, phone, Number(plan.price), { plan_id: plan.id, router_id: routerId }]);
    }
    res.json({ checkoutId, phone, amount: Number(plan.price), plan: plan.title });
  } catch (e) {
    res.status(502).json({ error: gatewayErrorMessage(e, 'hotspot/buy') });
  }
}));

/**
 * Has it been paid, and what is the code?
 *
 * Polled by the portal page while the guest is looking at their handset. Scoped
 * to the checkout id they were given, and returns only their own voucher.
 */
app.get('/hotspot/buy/:checkoutId', wrap(async (req, res) => {
  const tenant = await tenantByHost(req.hostname)
    ?? (process.env.DEV_TENANT ? await tenantByHost(process.env.DEV_TENANT) : null);
  if (!tenant) return res.status(404).json({ error: 'Unknown network' });

  // Platform-collect dispatches through the platform owner's own Daraja app
  // (see the piggyback/platform-collect branches of POST /hotspot/buy), so
  // the row this inserted lives under owner.tenant_id, not this tenant's —
  // only purpose.tenant_id says who it was actually for. Scoping strictly to
  // tenant_id here meant this guest's own poll could never find their own
  // row: the payment succeeded and a voucher was issued, but this always
  // returned 'unknown' before ever reaching the query that would have found
  // it, so the page never learned its own payment had gone through.
  const { rows: [r] } = await pool.query(
    `select checkout_id, status, result_desc from stk_requests
      where checkout_id=$2 and (tenant_id=$1 or purpose->>'tenant_id'=$1::text)`,
    [tenant.id, req.params.checkoutId]);
  if (!r) return res.json({ status: 'unknown' });

  // The voucher is reached through the payment the callback applied, so a code
  // only ever appears once the money actually arrived.
  //
  // payload->>'checkoutId', not provider_ref: applyPayment stores the
  // gateway's own transaction reference there (an M-Pesa receipt number for
  // Daraja, KopoKopo's own reference) — a real, useful value, just never the
  // checkout id this page is polling with. handleStkResult always tucks the
  // checkout id into payload specifically so it could be found again, but
  // nothing here was ever reading it from there — every hotspot purchase's
  // payment row existed, correctly linked to its voucher, and this query
  // still came up empty every time, on a plain string mismatch.
  const { rows: [v] } = await pool.query(
    `select v.code, v.expires_at
       from payments p join vouchers v on v.id = p.voucher_id
      where p.tenant_id=$1 and p.payload->>'checkoutId'=$2`, [tenant.id, req.params.checkoutId]);

  res.json({ status: r.status, detail: r.result_desc ?? null, code: v?.code ?? null });
}));

/**
 * Whether a voucher a guest is already using is still good — polled by the
 * page itself after it shows "Paid," which is the only point nothing was
 * watching before. jobs.js's expireAndSuspend also flips in_use vouchers
 * past their expiry, but only every 5 minutes; a guest sitting on this page
 * deserves better than up to 5 minutes of "connected" reading true after it
 * stopped being true. The update here is the same one-liner, run inline
 * so a poll is also the moment the status becomes accurate, not just the
 * moment it gets checked.
 */
app.get('/hotspot/voucher-status', pollLimiter, wrap(async (req, res) => {
  const tenant = await tenantByHost(req.hostname)
    ?? (process.env.DEV_TENANT ? await tenantByHost(process.env.DEV_TENANT) : null);
  if (!tenant) return res.status(404).json({ error: 'Unknown network' });

  const code = String(req.query.code ?? '').trim();
  if (!code) return res.status(400).json({ error: 'no code' });

  await pool.query(
    `update vouchers set status='expired'
      where tenant_id=$1 and code=$2 and status='in_use' and expires_at < now()`,
    [tenant.id, code]);

  const { rows: [v] } = await pool.query(
    'select status, expires_at from vouchers where tenant_id=$1 and code=$2', [tenant.id, code]);
  if (!v) return res.json({ status: 'unknown' });
  res.json({ status: v.status, expiresAt: v.expires_at });
}));

// The visitor's own loyalty points on the hotspot login page (see loyalty.js): SMS code, then check and redeem.
registerLoyaltyPublic(app, { pool, tenantByHost, wrap });
// The visitor's wallet page: pay now, buy bundles from it later (visitor-wallet.js).
registerVisitorWalletPublic(app, { pool, tenantByHost, wrap, loginLimiter, pollLimiter });
// Sign in with the phone number that paid: an SMS code to that number, then the bundle it bought (phone-login.js).
registerPhoneLogin(app, { pool, tenantByHost, wrap, limiter: loginLimiter });
// Customers' own speed tests: portal, wallet and the "You're connected" page (speedtest.js).
registerSpeedTest(app, { pool, tenantByHost, wrap, portalSession });
// A customer's signed agreement, from the link texted to them (agreement.js).
registerAgreementPage(app, { pool, wrap, tenantByHost });
// The public sign-up page and its coverage check (signup.js).
registerSignup(app, { pool, tenantByHost, wrap, requirePermission, limiter: pollLimiter, stkLimiter, msisdnFor, stkPushForSubscriber, publicOnly: true });

/**
 * Recover a voucher code from the M-Pesa transaction code alone — for a
 * guest who paid (Safaricom's own confirmation SMS proves that) but never
 * got this tenant's SMS with their actual voucher, an SMS gateway hiccup
 * being common enough that "I paid but got no code" is a routine support
 * question rather than a rare edge case.
 *
 * payments.provider_ref already holds the exact M-Pesa TransID for a
 * payment (applyPayment's own idempotency key, whichever gateway took it) — no separate lookup
 * table needed, this just reads it back. loginLimiter, not pollLimiter:
 * unlike the status polls above this effectively answers "is this code
 * valid" for a guessed input, the same shape of risk a login attempt is.
 */
app.get('/hotspot/voucher-by-mpesa', wrap(async (req, res) => {
  const tenant = await tenantByHost(req.hostname)
    ?? (process.env.DEV_TENANT ? await tenantByHost(process.env.DEV_TENANT) : null);
  if (!tenant) return res.status(404).json({ error: 'Unknown network' });

  const mpesaCode = String(req.query.code ?? '').trim();
  if (!mpesaCode) return res.status(400).json({ error: 'no code' });

  const { rows: [v] } = await pool.query(
    `select vc.code from payments p
       join vouchers vc on vc.id = p.voucher_id
      where p.tenant_id=$1 and p.status='applied'
        and upper(p.provider_ref) = upper($2)
      limit 1`,
    [tenant.id, mpesaCode]);
  if (!v) return res.status(404).json({ error: 'No payment found for that M-Pesa code — check it and try again, or wait a little longer for the SMS.' });
  res.json({ code: v.code });
}));

/**
 * "Does this MAC already have paid time left?" — the login page calls this
 * on load and auto-submits if so, which is the actual fix for a guest
 * getting the sign-in form again after their router loses power.
 *
 * The router's own answer to that ("has this device logged in before?") is
 * add-mac-cookie, and that table lives in RAM: RouterOS forgets it on
 * reboot, which is a documented MikroTik limitation, not something this
 * router push got wrong. Driving it from our own database instead means the
 * guest is recognised again the moment the billing system is reachable,
 * with no dependency on what state the router's own cookie table survived a
 * power cut in.
 */
app.get('/hotspot/voucher-for-mac', pollLimiter, wrap(async (req, res) => {
  const tenant = await tenantByHost(req.hostname)
    ?? (process.env.DEV_TENANT ? await tenantByHost(process.env.DEV_TENANT) : null);
  if (!tenant) return res.status(404).json({ error: 'Unknown network' });

  const mac = String(req.query.mac ?? '').trim().toUpperCase();
  if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac) || mac === '00:00:00:00:00:00') return res.json({ code: null, connected: false });

  await pool.query(
    `update vouchers set status='expired'
      where tenant_id=$1 and status='in_use' and expires_at is not null and expires_at < now()`,
    [tenant.id]);

  // A second device (see /hotspot/nearby-devices below) shares the same
  // code as the voucher it was added to, so this has to recognise its MAC
  // too — not just the one the voucher was originally bought from.
  const { rows: [v] } = await pool.query(
    `select v.code from vouchers v
      where v.tenant_id=$1 and upper(v.mac::text)=$2 and v.status='in_use'
        and (v.expires_at is null or v.expires_at > now())
      union all
      select v.code from voucher_devices d
      join vouchers v on v.id = d.voucher_id
      where v.tenant_id=$1 and upper(d.mac::text)=$2 and v.status='in_use'
        and (v.expires_at is null or v.expires_at > now())
      limit 1`,
    [tenant.id, mac]);
  if (!v) return res.json({ code: null, connected: false });

  /**
   * The code is NEVER sent back. This used to answer with the voucher code for whatever device address was named, and a device
   * address is visible to everybody on the same Wi-Fi, so anyone could ask for someone else's code and use it. Now the server
   * asks the router, which can see who is really there: if a device with this address is waiting to sign in, the router signs
   * THAT device in with its own voucher. Someone naming another phone's address only ever gets that phone connected, with its
   * own paid bundle, and learns nothing.
   */
  const routerHint = String(req.query.router ?? '').trim();
  const { rows: routers } = await pool.query(
    `select id, host, api_port, service_user, service_password_enc from routers
      where tenant_id=$1 and role in ('hotspot','both') and service_user is not null and service_password_enc is not null
      order by (id::text = $2) desc, name limit 8`, [tenant.id, routerHint]);
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  for (const r of routers) {
    let conn;
    try {
      conn = await ros.connect({ host: String(r.host).split('/')[0], port: r.api_port ?? 8728, user: r.service_user, password: secrets.decrypt(r.service_password_enc), timeoutSec: 4 });
      const hosts = await conn.write('/ip/hotspot/host/print', [`?mac-address=${mac}`]).catch(() => []);
      if (!hosts.length) continue;                                        // not on this router
      if (hosts.some((h) => String(h.authorized) === 'true')) return res.json({ code: null, connected: true, already: true });
      const host = hosts.find((h) => h.address);
      if (!host) continue;
      // A voucher's password is its code (see issueVoucherAccess).
      await conn.write('/ip/hotspot/active/login', [`=user=${v.code}`, `=password=${v.code}`, `=ip=${host.address}`, `=mac-address=${mac}`]);
      return res.json({ code: null, connected: true });
    } catch (e) {
      console.warn('voucher-for-mac: router login failed:', e.message);
    } finally {
      if (conn) ros.close(conn);
    }
  }
  res.json({ code: null, connected: false });
}));

/**
 * Shared by both device-adding routes: find the guest's own voucher and the
 * router it is actually online through right now — everything after this
 * needs both, and getting the router wrong means reading the wrong box's
 * host list entirely.
 *
 * A voucher whose clock starts at creation (hotspot_settings.voucher_expiry
 * = 'creation') is already 'in_use' the moment it is generated — a
 * pre-printed or admin-issued code, say — with no device having ever
 * actually authenticated on it yet. That leaves no radacct session to find
 * the router from, which used to dead-end this whole feature for exactly
 * the case it names in its own UI copy ("Already have a code and just
 * adding an extra device?" — a TV with no keyboard needs this for its
 * *first* device, not just a second one). pageRouterId is the fallback:
 * the router the login page itself was served through (RouterOS sets this
 * at Configure time), trusted the same way tv-buy already trusts a
 * client-supplied router id — by re-checking the device against that
 * router's own live host list below, never by trusting the id alone.
 */
/**
 * An access code used from the Add TV / console page: the username and password of a hotspot access code, plus the router the
 * guest's page was served from (or the one the code is online through). Both are needed, so a guessed short username alone
 * gets nothing. Mirrors voucherAndRouter.
 */
async function accessCodeAndRouter(tenantId, username, password, pageRouterId) {
  const { rows: [ac] } = await pool.query(
    `select ac.*, p.rate_down as plan_down, p.rate_up as plan_up
       from hotspot_access_codes ac left join plans p on p.id = ac.plan_id
      where ac.tenant_id=$1 and ac.username=$2 and ac.password=$3 and ac.enabled`,
    [tenantId, username, password]);
  if (!ac) return { error: 'That access code or password is not right.' };
  const { rows: [session] } = await pool.query(
    `select host(nasipaddress) as nas from radacct where username=$1 and acctstoptime is null order by acctstarttime desc limit 1`, [username]);
  const q = session?.nas
    ? { text: 'select id, name, host, api_port, service_user, service_password_enc from routers where tenant_id=$1 and host(host)=$2', values: [tenantId, session.nas] }
    : pageRouterId
    ? { text: 'select id, name, host, api_port, service_user, service_password_enc from routers where tenant_id=$1 and id=$2', values: [tenantId, pageRouterId] }
    : null;
  if (!q) return { error: 'Could not tell which network this is — open this page from the WiFi login page.' };
  const { rows: [r] } = await pool.query(q.text, q.values);
  if (!r?.service_user || !r.service_password_enc) return { error: 'This router has not been configured for the billing system yet.' };
  return { code: ac, router: r };
}

/** How many more devices an access code can take: its Max devices, less the TVs on it and the devices online with it now. */
async function accessCodeSlots(tenantId, ac) {
  const { rows: [{ n: bound }] } = await pool.query('select count(*)::int as n from access_code_devices where tenant_id=$1 and username=$2', [tenantId, ac.username]);
  const { rows: [{ n: auto }] } = await pool.query('select count(*)::int as n from access_code_auto_macs where tenant_id=$1 and username=$2', [tenantId, ac.username]);
  // Devices online by typing the code, not counting those that already have their own automatic login (counted above).
  const { rows: [{ n: live }] } = await pool.query(
    `select count(distinct coalesce(callingstationid, acctuniqueid))::int as n from radacct
      where username=$1 and acctstoptime is null and coalesce(acctupdatetime, acctstarttime) > now() - interval '15 minutes'
        and not exists (select 1 from access_code_auto_macs a where a.tenant_id=$2 and a.username=$1 and upper(a.mac)=upper(radacct.callingstationid))`, [ac.username, tenantId]);
  return Math.max(0, ac.max_devices - bound - auto - live);
}

/** Take a code's TVs and consoles off their routers (all of them, or one MAC) and forget them. Best-effort on the router. */
async function unbindAccessCodeDevices(tenantId, username, mac = null) {
  const { rows } = await pool.query(
    `select d.mac, r.host, r.api_port, r.service_user, r.service_password_enc
       from access_code_devices d left join routers r on r.id = d.router_id
      where d.tenant_id=$1 and d.username=$2 and ($3::text is null or d.mac = $3)`, [tenantId, username, mac]);
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  for (const d of rows) {
    if (!d.host || !d.service_user || !d.service_password_enc) continue;
    let conn;
    try {
      conn = await ros.connect({ host: String(d.host).split('/')[0], port: d.api_port ?? 8728, user: d.service_user, password: secrets.decrypt(d.service_password_enc), timeoutSec: 8 });
      await ros.unbindDeviceByMac(conn, { mac: d.mac });
    } catch (e) {
      console.warn('unbindAccessCodeDevices:', d.mac, e.message);
    } finally { if (conn) ros.close(conn); }
  }
  await pool.query('delete from access_code_devices where tenant_id=$1 and username=$2 and ($3::text is null or mac = $3)', [tenantId, username, mac]);
  await pool.query('delete from hotspot_access_code_macs where tenant_id=$1 and username=$2 and ($3::text is null or mac = $3)', [tenantId, username, mac]);
  await (await import('./radius.js')).dropAccessCodeAutoMacs(pool, tenantId, username, mac);
}

async function voucherAndRouter(tenantId, code, pageRouterId) {
  const { rows: [v] } = await pool.query(
    `select v.* from vouchers v join plans p on p.id = v.plan_id
      where v.tenant_id=$1 and v.code=$2
        and ((v.status='in_use' and (v.expires_at is null or v.expires_at > now()))
             or (v.status='unused' and p.device_class='tv'))`,
    [tenantId, code]);
  if (!v) return { error: 'That code is not an active voucher.' };

  const { rows: [session] } = await pool.query(
    `select host(nasipaddress) as nas from radacct
      where username=$1 and acctstoptime is null
      order by acctstarttime desc limit 1`, [code]);

  const routerQuery = session?.nas
    ? { text: `select id, name, host, api_port, service_user, service_password_enc
                 from routers where tenant_id=$1 and host(host)=$2`, values: [tenantId, session.nas] }
    : pageRouterId
    ? { text: `select id, name, host, api_port, service_user, service_password_enc
                 from routers where tenant_id=$1 and id=$2`, values: [tenantId, pageRouterId] }
    : null;
  if (!routerQuery) return { error: 'That device does not look connected right now — try again once it is online.' };

  const { rows: [r] } = await pool.query(routerQuery.text, routerQuery.values);
  if (!r?.service_user || !r.service_password_enc) {
    return { error: 'This router has not been configured for the billing system yet.' };
  }
  // Whether a device is already actually using this code — the ordinary
  // "type the code into your own phone" purchase never records a mac
  // anywhere (voucher.mac is only set by the device-picker/tv-buy flow),
  // so a live session is the only sign that phone exists at all. Both
  // callers below need this to reserve its slot correctly: v.mac alone
  // undercounts every typed-code voucher's own already-connected phone.
  return { voucher: v, router: r, hasLiveSession: !!session?.nas };
}

/**
 * How many devices this specific voucher's own plan is actually sold for —
 * the same rule radius.js's ensureHotspotProfiles now uses for the router's
 * own shared-users limit (see its comment): a plan explicitly priced for 2+
 * devices gets exactly that many regardless of the anti-sharing toggle,
 * which exists to stop an ORDINARY single-device code being shared, not to
 * shrink a multi-device bundle someone was actually sold. Kept in sync with
 * that function so the "add a device" picker here never offers more slots
 * than the router will actually let authenticate at once, or fewer than a
 * multi-device buyer paid for.
 */
async function deviceLimitFor(tenantId, voucher, hs) {
  const { rows: [p] } = await pool.query('select devices from plans where id=$1 and tenant_id=$2', [voucher.plan_id, tenantId]);
  const devices = Math.max(1, Math.round(Number(p?.devices) || 1));
  return devices > 1 ? devices : ((hs?.multi_device ?? true) ? 3 : 1);
}

/**
 * Everything the "Adding a TV or console?" page needs to sell a bundle
 * straight to a device that was never going to type a code in — every
 * device seen at the guest's own site, and every bundle on sale there, in
 * one call, before any payment has happened at all.
 *
 * ?router (carried from the login page's own ?router=/?siteRouter=, same as
 * /hotspot/login) scopes both halves to that one site when known: a
 * customer standing at Site A adding a TV must not see Site B's other
 * devices as candidates, and pricing has to match the plans that site
 * actually sells, not just whatever happens to be shared everywhere.
 * Absent (a copy opened with no site context — a stale link, a direct
 * visit), this falls back to the old behaviour: every one of the tenant's
 * hotspot-capable routers queried and merged, and only bundles shared
 * across every site offered, since nothing says which one this guest is
 * actually at. One unreachable router logs and is skipped rather than
 * blanking the whole list for every other site.
 */
app.get('/hotspot/tv-options', pollLimiter, wrap(async (req, res) => {
  const tenant = await tenantByHost(req.hostname)
    ?? (process.env.DEV_TENANT ? await tenantByHost(process.env.DEV_TENANT) : null);
  if (!tenant) return res.status(404).json({ error: 'Unknown network' });

  const siteRouterId = req.query.router && req.query.router !== '1' ? String(req.query.router) : null;

  const loadPlans = async (tvOnly) => (siteRouterId
    ? await pool.query(
        `select id, title, price, duration_min, rate_down from plans p
          where tenant_id=$1 and service='hotspot' and active and visible ${tvOnly ? "and device_class = 'tv'" : ''}
            and (not exists (select 1 from plan_sites ps where ps.plan_id = p.id)
                 or exists (select 1 from plan_sites ps where ps.plan_id = p.id and ps.router_id = $2))
          order by price limit 40`,
        [tenant.id, siteRouterId])
    : await pool.query(
        `select id, title, price, duration_min, rate_down from plans p
          where tenant_id=$1 and service='hotspot' and active and visible ${tvOnly ? "and device_class = 'tv'" : ''}
            and not exists (select 1 from plan_sites ps where ps.plan_id = p.id)
          order by price limit 40`,
        [tenant.id]));

  let { rows: plans } = await loadPlans(true);
  if (!plans.length) ({ rows: plans } = await loadPlans(false));

  const { rows: routers } = siteRouterId
    ? await pool.query(
        `select id, host, api_port, service_user, service_password_enc from routers
          where tenant_id=$1 and id=$2 and role in ('hotspot','both') and service_user is not null`,
        [tenant.id, siteRouterId])
    : await pool.query(
        `select id, host, api_port, service_user, service_password_enc from routers
          where tenant_id=$1 and role in ('hotspot','both') and service_user is not null`,
        [tenant.id]);

  // Whatever name this device was given last time it was bought for — a
  // returning TV should not read back as "Unknown device" or a bare MAC
  // just because this is a fresh trip through the buy flow rather than the
  // same browser tab as before; the router has no memory of the name at
  // all, only we do. distinct on (mac): a device can carry a different
  // label across several past purchases if it was renamed, and the most
  // recent one someone actually typed is the one worth showing.
  const { rows: knownLabels } = await pool.query(
    `select distinct on (d.mac) d.mac, d.label
       from voucher_devices d
       join vouchers v on v.id = d.voucher_id
      where v.tenant_id=$1 and d.label is not null
      order by d.mac, d.added_at desc`,
    [tenant.id]);
  const labelByMac = new Map(knownLabels.map((r) => [String(r.mac).toUpperCase(), r.label]));

  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  const devices = [];
  for (const r of routers) {
    try {
      const password = secrets.decrypt(r.service_password_enc);
      const conn = await ros.connect({
        host: String(r.host).split('/')[0], port: r.api_port ?? 8728,
        user: r.service_user, password, timeoutSec: 8,
      });
      try {
        // Closest first: the portal shows only the nearest few until someone searches.
        const found = await ros.rankByLatency(conn, await ros.nearbyDevices(conn), r.id);
        for (const d of found) {
          devices.push({ ...d, routerId: r.id, knownLabel: labelByMac.get(String(d.mac).toUpperCase()) ?? null });
        }
      } finally {
        ros.close(conn);
      }
    } catch (e) {
      console.error('tv-options: could not read router', r.id, e.message);
    }
  }

  devices.sort(ros.byLatency);   // across every router of the site
  res.json({ devices, plans });
}));

/**
 * Pay for a bundle and a device in one step — no voucher code changes
 * hands at any point. The device is bound on its router the moment the
 * payment applies (see apply.js's bindDeviceOnRouter), which is the entire
 * point for a TV: nothing here ever asks it to submit anything.
 */
app.post('/hotspot/tv-buy', stkLimiter, wrap(async (req, res) => {
  const tenant = await tenantByHost(req.hostname)
    ?? (process.env.DEV_TENANT ? await tenantByHost(process.env.DEV_TENANT) : null);
  if (!tenant) return res.status(404).json({ error: 'Unknown network' });

  const mac = String(req.body?.mac ?? '').trim().toUpperCase();
  const routerId = String(req.body?.routerId ?? '').trim();
  const planId = String(req.body?.planId ?? '');
  // Guest-chosen, shown back to them and to the operator wherever this
  // device turns up (vouchers list, expiry logs) — "Living room TV" beats
  // hunting for a MAC address later. Length-capped, not otherwise
  // validated: it is display text, never interpreted as anything.
  const label = String(req.body?.label ?? '').trim().slice(0, 60) || null;
  let phone = String(req.body?.phone ?? '').trim();
  if (!mac || !routerId) return res.status(400).json({ error: 'Pick a device from the list first.' });
  if (!phone) return res.status(400).json({ error: 'Enter the M-Pesa number to pay from' });

  phone = await msisdnFor(tenant.id, phone);
  if (!phone) {
    return res.status(400).json({ error: await badNumberMessage(tenant.id) });
  }

  const { rows: [plan] } = await pool.query(
    `select id, title, price from plans
      where id=$1 and tenant_id=$2 and service='hotspot' and active`,
    [planId, tenant.id]);
  if (!plan) return res.status(404).json({ error: 'That bundle is no longer on sale' });

  const { rows: [router] } = await pool.query(
    `select id, host, api_port, service_user, service_password_enc from routers
      where id=$1 and tenant_id=$2`, [routerId, tenant.id]);
  if (!router?.service_user) return res.status(404).json({ error: 'That router is not set up for this yet.' });

  // Re-checked against the router's own list, not trusted from the request —
  // same reasoning as /hotspot/nearby-devices/bind below: the tv-options GET
  // is a convenience list, not a permission slip, and paying for a MAC
  // nobody actually saw on this network would be a free-access hole.
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  try {
    const password = secrets.decrypt(router.service_password_enc);
    const conn = await ros.connect({
      host: String(router.host).split('/')[0], port: router.api_port ?? 8728,
      user: router.service_user, password, timeoutSec: 8,
    });
    let devices;
    try { devices = await ros.nearbyDevices(conn); } finally { ros.close(conn); }
    if (!devices.some((d) => d.mac === mac)) {
      return res.status(404).json({ error: 'That device is not currently on this network — refresh and try again.' });
    }
  } catch (e) {
    return res.status(502).json({ error: `Could not reach the router: ${e.message}` });
  }

  const { config } = await import('./db.js');
  const { rows: [hs] } = await pool.query('select payment_method from hotspot_settings where tenant_id=$1', [tenant.id]);
  const sitePb = await sitePiggyback(tenant.id, routerId);
  const method = sitePb ? 'piggyback' : (hs?.payment_method ?? 'kopokopo');
  if (AFRICA_PROVIDERS.includes(method)) {
    const gw = await findAfricaGateway(tenant.id, 'hotspot', method);
    if (!gw) {
      return res.status(503).json({ error: 'That payment method is not set up yet. Ask the operator to finish Settings → Payment gateways.' });
    }
    try {
      const out = await africaStk(tenant.id, gw, { phone, amount: Number(plan.price), accountRef: 'hotspot', description: plan.title, purpose: { plan_id: plan.id, mac, router_id: router.id, label } });
      return res.json({ checkoutId: out.checkoutId, phone, amount: Number(plan.price), plan: plan.title, redirectUrl: out.redirectUrl, note: out.note });
    } catch (e) {
      return res.status(e.status ?? 502).json({ error: gatewayErrorMessage(e, 'hotspot/tv-buy') });
    }
  }

  let kk = null, daraja = null, piggyback = null;
  if (method === 'kopokopo') kk = await config(tenant.id, 'kopokopo');
  else if (method === 'paybill') daraja = await config(tenant.id, 'daraja');
  else if (method === 'piggyback' && sitePb) piggyback = sitePb;
  else if (method === 'piggyback') {
    const { rows: [pb] } = await pool.query(
      "select shortcode, credentials from tenant_payment_config where tenant_id=$1 and provider='piggyback_till'",
      [tenant.id]);
    piggyback = pb ?? null;
  } else {
    return res.status(503).json({
      error: `Hotspot payment method "${method}" does not support in-page STK push. `
        + 'Pick KopoKopo or M-Pesa Paybill in Hotspot → Settings.',
    });
  }
  /**
   * PartyB-override STK push only works against Safaricom for an app with
   * aggregator/API-partner approval — without it, every one of these pushes
   * would be dispatched, then rejected or misrouted by Safaricom, which
   * looks to a guest exactly like "the popup never came" for money that may
   * still have moved. Fails closed until that approval is confirmed and this
   * is flipped on, rather than letting a tenant configure a till that quietly
   * does not work the moment a real guest tries to pay it.
   */
  if (method === 'piggyback' && process.env.PIGGYBACK_TILL_ENABLED !== 'true') {
    return res.status(503).json({
      error: 'Direct settlement is not switched on yet — the platform owner enables it once Safaricom has approved the platform shortcode. '
        + 'Pick another payment method in Hotspot → Settings for now.',
    });
  }
  if (method === 'piggyback' && !piggyback) {
    return res.status(503).json({
      error: 'Hotspot is set to settle directly to your till, paybill or bank, but none has been registered yet. '
        + 'Add it under Hotspot → Settings → Payment gateways.',
    });
  }
  // Same platform-paybill rule as /hotspot/buy above, router override included.
  // Hotspot money NEVER goes through the platform paybill: every tenant's hotspot payments settle straight into their own till, paybill or bank. Only PPPoE
  // payments use the platform paybill (and the platform's settlement). A tenant with no gateway of their own has to set one up for hotspot.
  const usePlatformCollect = false;
  if (!kk && !daraja && !piggyback) {
    return res.status(503).json({
      error: 'Hotspot payments settle straight into your own till, paybill or bank, and none is set up yet. '
        + 'Add it under Hotspot → Settings → Payment gateways.',
    });
  }

  try {
    let checkoutId;
    if (kk && !usePlatformCollect) {
      const gw = await import('./payments/kopokopo.js');
      checkoutId = await gw.stkPush(tenant.id, {
        phone, amount: Number(plan.price), planId: plan.id, mac, routerId: router.id, label, service: 'hotspot',
      });
    } else if (piggyback && !usePlatformCollect) {
      const { rows: [owner] } = await pool.query(
        "select tenant_id from staff where is_super_admin and tenant_id is not null limit 1");
      if (!owner) return res.status(503).json({ error: 'The platform Daraja app is not set up yet — ask the platform owner.' });
      const gw = await import('./payments/daraja.js');
      const r = await gw.stkPush(owner.tenant_id, {
        phone, amount: Number(plan.price),
        accountRef: 'HOTSPOT', description: plan.title,
        dest: piggybackDest(piggyback),
      });
      checkoutId = r.CheckoutRequestID;
      if (!checkoutId) {
        return res.status(502).json({ error: r.errorMessage ?? r.ResponseDescription ?? 'The payment gateway did not respond' });
      }
      await pool.query(
        `insert into stk_requests (tenant_id, provider, checkout_id, phone, amount, purpose)
         values ($1,'daraja',$2,$3,$4,$5)
         on conflict (tenant_id, provider, checkout_id) do nothing`,
        [tenant.id, checkoutId, phone, Number(plan.price), { plan_id: plan.id, mac, router_id: router.id, label }]);
    } else if (usePlatformCollect) {
      const { rows: [owner] } = await pool.query(
        "select tenant_id from staff where is_super_admin and tenant_id is not null limit 1");
      if (!owner) return res.status(503).json({ error: 'Platform collection is not set up yet — ask the platform owner.' });
      const gw = await import('./payments/daraja.js');
      const r = await gw.stkPush(owner.tenant_id, {
        phone, amount: Number(plan.price),
        accountRef: `${tenant.subdomain}-HOTSPOT`.slice(0, 20), description: plan.title,
        platformCollect: true,
      });
      checkoutId = r.CheckoutRequestID;
      if (!checkoutId) {
        return res.status(502).json({ error: r.errorMessage ?? r.ResponseDescription ?? 'The payment gateway did not respond' });
      }
      await pool.query(
        `insert into stk_requests (tenant_id, provider, checkout_id, phone, amount, purpose)
         values ($1,'daraja',$2,$3,$4,$5)
         on conflict (tenant_id, provider, checkout_id) do nothing`,
        [owner.tenant_id, checkoutId, phone, Number(plan.price), {
          type: 'platform_collect', tenant_id: tenant.id, plan_id: plan.id, mac, router_id: router.id, label,
          commissionPct: Number(tenant.settlement_commission_pct ?? 5),
        }]);
    } else {
      const gw = await import('./payments/daraja.js');
      const r = await gw.stkPush(tenant.id, {
        phone, amount: Number(plan.price),
        accountRef: 'HOTSPOT', description: plan.title,
      });
      checkoutId = r.CheckoutRequestID;
      if (!checkoutId) {
        return res.status(502).json({ error: r.errorMessage ?? r.ResponseDescription ?? 'The payment gateway did not respond' });
      }
      await pool.query(
        `insert into stk_requests (tenant_id, provider, checkout_id, phone, amount, purpose)
         values ($1,'daraja',$2,$3,$4,$5)
         on conflict (tenant_id, provider, checkout_id) do nothing`,
        [tenant.id, checkoutId, phone, Number(plan.price), { plan_id: plan.id, mac, router_id: router.id, label }]);
    }
    res.json({ checkoutId, phone, amount: Number(plan.price), plan: plan.title });
  } catch (e) {
    res.status(502).json({ error: gatewayErrorMessage(e, 'hotspot/tv-buy') });
  }
}));

/**
 * Devices on the same hotspot that have not logged in yet — a TV or console
 * a guest cannot type a code into themselves, found from a device that can:
 * their own already-connected phone. Only reachable with a real, currently
 * active voucher code, which is the same proof of purchase the code itself
 * already is; nothing here is guessable the login form was not already.
 */
app.get('/hotspot/nearby-devices', pollLimiter, wrap(async (req, res) => {
  const tenant = await tenantByHost(req.hostname)
    ?? (process.env.DEV_TENANT ? await tenantByHost(process.env.DEV_TENANT) : null);
  if (!tenant) return res.status(404).json({ error: 'Unknown network' });

  const code = String(req.query.code ?? '').trim();
  if (!code) return res.status(400).json({ error: 'no code' });
  const pageRouterId = req.query.router ? String(req.query.router) : null;

  const { rows: [hs] } = await pool.query('select multi_device from hotspot_settings where tenant_id=$1', [tenant.id]);

  const found = await voucherAndRouter(tenant.id, code, pageRouterId);
  if (found.error) {
    // Not a voucher: it may be an access code (username here, its password alongside).
    const pw = String(req.query.password ?? '');
    if (!pw) return res.status(404).json({ error: found.error + ' If it is an access code, type its password too.' });
    const ac = await accessCodeAndRouter(tenant.id, code, pw, pageRouterId);
    if (ac.error) return res.status(404).json({ error: ac.error });
    const slotsLeft = await accessCodeSlots(tenant.id, ac.code);
    const ros = await import('./routeros.js');
    const secrets = await import('./secrets.js');
    const r = ac.router;
    try {
      const conn = await ros.connect({ host: String(r.host).split('/')[0], port: r.api_port ?? 8728, user: r.service_user, password: secrets.decrypt(r.service_password_enc), timeoutSec: 8 });
      let devices;
      try { devices = await ros.rankByLatency(conn, await ros.nearbyDevices(conn), r.id); } finally { ros.close(conn); }
      const { rows: have } = await pool.query('select mac from access_code_devices where tenant_id=$1 and username=$2', [tenant.id, code]);
      const taken = new Set(have.map((x) => String(x.mac).toUpperCase()));
      return res.json({ devices: devices.filter((d) => !taken.has(String(d.mac).toUpperCase())), slotsLeft });
    } catch (e) {
      return res.status(502).json({ error: `Could not read the router: ${e.message}` });
    }
  }

  const { rows: existing } = await pool.query(
    `select mac from voucher_devices where voucher_id=$1
     union all select $2::macaddr`, [found.voucher.id, found.voucher.mac]);
  // A voucher created with no mac (the common case for a bare/pre-generated
  // code) makes the union's second leg a real SQL NULL row — filter() has to
  // run before String(), not after: String(null) is the truthy text "null",
  // so filtering post-stringify let a device-less voucher's own empty slot
  // count as "taken", capping slotsLeft at 0 and refusing every device.
  const taken = new Set(existing.map((r) => r.mac).filter(Boolean).map((m) => String(m).toUpperCase()));
  /**
   * This used to require multi_device to be on at all — but this list is a
   * MAC-picker for whichever device the guest is registering, not the
   * device-sharing feature itself. A single-device code still only ever
   * bought one device's worth of access; a TV that cannot type a code
   * benefits from picking it off a list exactly as much whether or not
   * sharing is enabled, it just gets one slot instead of three. 3 mirrors
   * the shared-users the router push already gives a multi_device voucher
   * (see the sharedUsers ternary elsewhere) — the device list must not
   * offer more devices than the router will actually let authenticate at
   * once, in either case.
   */
  const limit = await deviceLimitFor(tenant.id, found.voucher, hs);
  // taken already counts voucher.mac when the device-picker flow set one;
  // a typed-code voucher never does, so a live session with no mac means an
  // ordinary phone is already using this code's one slot uncounted above.
  const reservedForOriginal = found.hasLiveSession && !found.voucher.mac ? 1 : 0;
  const slotsLeft = Math.max(0, limit - taken.size - reservedForOriginal);

  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  const r = found.router;
  try {
    const password = secrets.decrypt(r.service_password_enc);
    const conn = await ros.connect({
      host: String(r.host).split('/')[0], port: r.api_port ?? 8728,
      user: r.service_user, password, timeoutSec: 8,
    });
    let devices;
    try { devices = await ros.rankByLatency(conn, await ros.nearbyDevices(conn), r.id); } finally { ros.close(conn); }
    res.json({ devices: devices.filter((d) => !taken.has(d.mac)), slotsLeft });
  } catch (e) {
    res.status(502).json({ error: `Could not read the router: ${e.message}` });
  }
}));

/** Add one of those devices to the same voucher, so it authenticates with the same code. */
app.post('/hotspot/nearby-devices/bind', stkLimiter, wrap(async (req, res) => {
  const tenant = await tenantByHost(req.hostname)
    ?? (process.env.DEV_TENANT ? await tenantByHost(process.env.DEV_TENANT) : null);
  if (!tenant) return res.status(404).json({ error: 'Unknown network' });

  const code = String(req.body?.code ?? '').trim();
  const mac = String(req.body?.mac ?? '').trim().toUpperCase();
  const label = String(req.body?.label ?? '').trim().slice(0, 60) || null;
  const pageRouterId = req.body?.routerId ? String(req.body.routerId) : null;
  if (!code || !mac) return res.status(400).json({ error: 'code and mac are required' });

  const { rows: [hs] } = await pool.query('select multi_device from hotspot_settings where tenant_id=$1', [tenant.id]);

  const found = await voucherAndRouter(tenant.id, code, pageRouterId);
  if (found.error) {
    const pw = String(req.body?.password ?? '');
    if (!pw) return res.status(404).json({ error: found.error + ' If it is an access code, type its password too.' });
    const ac = await accessCodeAndRouter(tenant.id, code, pw, pageRouterId);
    if (ac.error) return res.status(404).json({ error: ac.error });
    if ((await accessCodeSlots(tenant.id, ac.code)) < 1) return res.status(409).json({ error: 'This code already has as many devices as it can take.' });
    const { rows: [hsx] } = await pool.query('select access_down_kbps, access_up_kbps from hotspot_settings where tenant_id=$1', [tenant.id]);
    const downKbps = ac.code.rate_down_kbps ?? ac.code.plan_down ?? hsx?.access_down_kbps ?? 2000;
    const upKbps = ac.code.rate_up_kbps ?? ac.code.plan_up ?? hsx?.access_up_kbps ?? 1000;
    const ros = await import('./routeros.js');
    const secrets = await import('./secrets.js');
    const r = ac.router;
    try {
      const conn = await ros.connect({ host: String(r.host).split('/')[0], port: r.api_port ?? 8728, user: r.service_user, password: secrets.decrypt(r.service_password_enc), timeoutSec: 8 });
      try {
        // Re-read the router's own host list: the device list is a convenience, not a permission slip.
        if (!(await ros.nearbyDevices(conn)).some((d) => String(d.mac).toUpperCase() === mac)) {
          return res.status(404).json({ error: 'That device is not currently on this network.' });
        }
        await ros.bindDeviceByMac(conn, { mac, downKbps, upKbps, comment: label ? `${ac.code.label} — ${label}` : `${ac.code.label} (access code)` });
      } finally { ros.close(conn); }
    } catch (e) {
      return res.status(502).json({ error: `Could not add that device on the router: ${e.message}` });
    }
    await pool.query(
      `insert into access_code_devices (tenant_id, username, mac, router_id, label) values ($1,$2,$3,$4,$5)
       on conflict (tenant_id, username, mac) do update set router_id = excluded.router_id, label = coalesce(excluded.label, access_code_devices.label)`,
      [tenant.id, code, mac, r.id, label]);
    // A TV is always tied to its own MAC (the router bypass above is for that MAC only), and the MAC is recorded against the code so
    // that, if the code is locked to its devices, the TV is one of them and takes up one of its places.
    await pool.query('insert into hotspot_access_code_macs (tenant_id, username, mac) values ($1,$2,$3) on conflict do nothing', [tenant.id, code, mac]);
    return res.json({ ok: true });
  }

  // Same limit as the list above — see deviceLimitFor.
  const limit = await deviceLimitFor(tenant.id, found.voucher, hs);
  const { rows: [{ count }] } = await pool.query(
    'select count(*)::int from voucher_devices where voucher_id=$1', [found.voucher.id]);
  // Reserves a slot for the voucher's own original device — but only when
  // one actually exists. voucher.mac alone undercounts it: that column is
  // only ever set by the device-picker/tv-buy flow, while the ordinary
  // "type the code into your own phone" purchase leaves it null even
  // though that phone is real and already connected (hasLiveSession is
  // the only record of it anywhere). A voucher with neither — the
  // never-used, router-fallback case above — truly has no original device
  // to reserve for; reserving one anyway made a single-device plan's very
  // first bind always report "already full" before a single device was
  // ever added.
  const reservedForOriginal = found.voucher.mac || found.hasLiveSession ? 1 : 0;
  // A one-device bundle already in use cannot take a TV as well, but the guest may MOVE it: the TV becomes the device and the one that has it now is
  // signed out (see the end of this route). The page asks first, then sends move=true.
  const singleDevice = limit <= 1;
  const moving = singleDevice && req.body?.move === true;
  if (count + reservedForOriginal >= limit && !moving) {
    return res.status(409).json(singleDevice
      ? { error: 'This bundle is for one device and it is already in use. Move it to this device instead? The device using it now will be signed out.', canMove: true }
      : { error: 'This code already has as many devices as it can take.' });
  }
  // Moving: whatever extra device it had before is taken off the router and forgotten; the device it was bought on is freed at the end, once the new one is in.
  if (moving) {
    await unbindVoucherDevices(tenant.id, [found.voucher.id]).catch(() => {});
    await pool.query('delete from voucher_devices where voucher_id=$1', [found.voucher.id]);
  }

  const { rows: [plan] } = await pool.query(
    'select rate_down, rate_up from plans where id=$1', [found.voucher.plan_id]);

  // Re-read the router's own host list rather than trusting the mac the
  // client sent — the earlier GET is a convenience list, not a permission
  // slip, and binding a mac nobody actually saw on this network would let
  // a guest grant free access to any device whose address they could guess.
  //
  // The bind itself needs no code at all once this confirms the device is
  // real — see bindDeviceByMac. That is deliberate: a shared voucher code
  // is a secret that can be typed into a second device by anyone who reads
  // it off a receipt or overhears it, which is exactly the "code sharing"
  // this is meant to close. A MAC bypass has nothing to type anywhere.
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  const r = found.router;
  try {
    const password = secrets.decrypt(r.service_password_enc);
    const conn = await ros.connect({
      host: String(r.host).split('/')[0], port: r.api_port ?? 8728,
      user: r.service_user, password, timeoutSec: 8,
    });
    try {
      const devices = await ros.nearbyDevices(conn);
      if (!devices.some((d) => d.mac === mac)) {
        return res.status(404).json({ error: 'That device is not currently on this network.' });
      }
      // Same identification the direct-buy flow's binding carries — code
      // plus whatever name the guest gave it, so this device reads the same
      // way on the router itself (Winbox: IP -> Hotspot -> IP Bindings)
      // regardless of which of the two flows actually bound it.
      await ros.bindDeviceByMac(conn, {
        mac, downKbps: plan?.rate_down ?? 2000, upKbps: plan?.rate_up ?? 1000,
        comment: label ? `${found.voucher.code} — ${label}` : found.voucher.code,
      });
    } finally {
      ros.close(conn);
    }
  } catch (e) {
    return res.status(502).json({ error: `Could not add that device on the router: ${e.message}` });
  }

  // Kept for expiry bookkeeping only now — not for authentication, which the
  // ip-binding above already handles entirely on its own. router_id is what
  // lets expiry cleanup find its way back to this exact box later.
  await pool.query(
    `insert into voucher_devices (voucher_id, mac, router_id, label) values ($1,$2,$3,$4)
     on conflict (voucher_id, mac) do update set router_id = excluded.router_id,
       label = coalesce(excluded.label, voucher_devices.label)`,
    [found.voucher.id, mac, r.id, label]);

  // A TV voucher that was only generated, never used: its time starts now, with this device.
  if (found.voucher.status === 'unused') {
    const { withTenant } = await import('./db.js');
    const { startVoucherClock } = await import('./radius.js');
    await withTenant(tenant.id, (c) => startVoucherClock(c, tenant.id, found.voucher.code, mac)).catch((e) => console.warn('tv voucher clock:', e.message));
  }

  /**
   * The ip-binding above is a router-level bypass — it never touches RADIUS,
   * so it does not consume the code's actual login credentials. Without
   * this, a single-device code stayed fully valid to type into a second,
   * completely different device's own sign-in page afterward: RouterOS's
   * shared-users limit only counts RADIUS-authenticated sessions, sees zero
   * of those for a code whose one device got in via ip-binding, and happily
   * authenticates a first one for anyone who still has the code. Two
   * independent devices online on one single-device purchase, neither
   * aware of the other.
   *
   * Revoking radcheck/radreply closes that without touching the device
   * just bound above (its access is the ip-binding, not these rows) — the
   * code simply stops being able to authenticate a second device from here
   * on. Multi-device vouchers are left alone: sharing a code across
   * several devices is the point there, not a hole to close.
   */
  if (!(hs?.multi_device ?? true)) {
    const { forgetVoucherAccess } = await import('./radius.js');
    await forgetVoucherAccess(pool, [found.voucher.code], tenant.id).catch(() => {});
  }
  if (moving) {
    // The device it was bought on (the guest's phone) is freed and signed out, last, so the guest is not cut off before the TV is in.
    try {
      const { clearVoucherDevices, disconnectVoucherSession } = await import('./radius.js');
      const { withTenant } = await import('./db.js');
      const out = await withTenant(tenant.id, (c) => clearVoucherDevices(c, tenant.id, [found.voucher.id]));
      const { rows: live } = await pool.query(
        `select r.host, r.secret from sessions se join routers r on r.id = se.router_id where se.voucher_id=$1 and se.stopped_at is null`, [found.voucher.id]);
      for (const k of [...out.toKick, ...live.map((l) => ({ host: l.host, secret: l.secret, code: found.voucher.code }))]) {
        await disconnectVoucherSession(pool, k.host, k.secret, k.code).catch(() => {});
      }
    } catch (e) { console.warn('move to TV: the old device was not freed -', e.message); }
  }
  res.json({ ok: true, moved: moving });
}));

/**
 * A public help center — every published kb_articles row for this tenant,
 * reachable without signing in at all. Existed only inside the admin app
 * before this (GET /api/kb-articles, behind a staff session), which meant a
 * customer could never actually be pointed at it — the chat_offline
 * auto-reply linking here is the reason this exists now, but it stands on
 * its own too (a "how do I..." page worth bookmarking, not just a fallback
 * for when nobody's online).
 */
app.get('/help', wrap(async (req, res) => {
  const tenant = await tenantByHost(req.hostname)
    ?? (process.env.DEV_TENANT ? await tenantByHost(process.env.DEV_TENANT) : null);
  if (!tenant) return res.status(404).send('Unknown network');

  const { rows: articles } = await pool.query(
    `select title, category, body from kb_articles
      where tenant_id=$1 and published order by category nulls last, title`,
    [tenant.id]);

  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const byCategory = new Map();
  for (const a of articles) {
    const cat = a.category || 'General';
    if (!byCategory.has(cat)) byCategory.set(cat, []);
    byCategory.get(cat).push(a);
  }

  res.type('html').send(`<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(tenant.name)} — Help</title>
<style>
  body { font-family: -apple-system, system-ui, sans-serif; max-width: 640px; margin: 0 auto; padding: 24px 16px 60px; color: #17231d; background: #fafaf7; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  .sub { color: #666; font-size: 14px; margin-bottom: 24px; }
  input[type=search] { width: 100%; box-sizing: border-box; padding: 11px 14px; border: 1px solid #ddd; border-radius: 10px; font-size: 15px; margin-bottom: 20px; }
  h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .04em; color: #888; margin: 24px 0 8px; }
  details { background: #fff; border: 1px solid #e6e6e0; border-radius: 10px; padding: 12px 14px; margin-bottom: 8px; }
  summary { font-weight: 600; cursor: pointer; }
  .body { margin-top: 8px; font-size: 14.5px; line-height: 1.6; white-space: pre-wrap; }
  .empty { color: #888; text-align: center; padding: 40px 0; }
</style></head><body>
<h1>${esc(tenant.name)} — Help</h1>
<div class="sub">Common answers, any time — no need to wait for a reply.</div>
${articles.length ? '<input type="search" id="q" placeholder="Search…" onkeyup="filter()">' : ''}
<div id="list">
${articles.length === 0 ? '<div class="empty">Nothing published yet.</div>' : [...byCategory.entries()].map(([cat, items]) => `
  <h2>${esc(cat)}</h2>
  ${items.map((a) => `<details class="art" data-t="${esc(a.title.toLowerCase())}">
    <summary>${esc(a.title)}</summary>
    <div class="body">${esc(a.body)}</div>
  </details>`).join('')}
`).join('')}
</div>
<script>
function filter(){
  var q=document.getElementById('q').value.toLowerCase();
  document.querySelectorAll('.art').forEach(function(el){
    el.style.display = el.dataset.t.indexOf(q) === -1 ? 'none' : '';
  });
}
</script>
</body></html>`);
}));

/**
 * Live chat for people with no account.
 *
 * A hotspot guest has not paid yet and a customer may not have a portal
 * password, so neither can be asked to sign in before asking a question — and
 * the question is often why they cannot. These routes sit beside /hotspot/* for
 * the same reason: reachable from the walled garden, before any session exists.
 *
 * A token returned at the start is what proves this browser owns the
 * conversation. Without it the chat id alone would let anyone read somebody
 * else's by guessing.
 */
/** The platform's own website (the root domain, with or without www): its chats go to the platform owner. */
const isPlatformSite = (req) => String(req.hostname ?? '').toLowerCase().replace(/^www\./, '') === (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();
/** Whose chat this is: the ISP the address belongs to, or on the platform's website, the platform owner (platformSite). */
async function chatTenant(req) {
  const t = await tenantByHost(req.hostname) ?? (process.env.DEV_TENANT ? await tenantByHost(process.env.DEV_TENANT) : null);
  if (t || !isPlatformSite(req)) return t ?? null;
  const { ownerTenantId } = await import('./charges.js');
  const id = await ownerTenantId();
  const { rows: [o] } = id ? await pool.query('select * from tenants where id=$1', [id]) : { rows: [] };
  return o ? { ...o, platformSite: true } : null;
}

/** For the chat panel before a chat starts: the ISP's name and its support number in WhatsApp form (or null). */
app.get('/chat/info', wrap(async (req, res) => {
  const tenant = await chatTenant(req);
  if (!tenant) return res.status(404).json({ error: 'Unknown network' });
  const raw = String(tenant.support_phone ?? '').replace(/[^0-9]/g, '');
  let whatsapp = raw ? (raw.startsWith('0') ? `254${raw.slice(1)}` : raw) : null;
  try { const { normaliseMsisdn, tenantCountry } = await import('./phone.js'); if (raw) whatsapp = normaliseMsisdn(raw, await tenantCountry(tenant.id)) ?? whatsapp; } catch { /* no phone.js here: Kenyan numbers */ }
  if (tenant.platformSite) {
    // The website's own WhatsApp (admin console → Website), as the page itself shows it.
    const S = await (await import('./site-assistant.js')).siteContent();
    return res.json({ company: 'Vibelink', whatsapp: String(S.contact?.whatsapp ?? '').replace(/[^0-9]/g, '') || whatsapp });
  }
  res.json({ company: tenant.name ?? '', whatsapp });
}));

/** Someone on this ISP's team has the app open (the presence heartbeat keeps staff.last_seen current). */
const teamOnline = async (tenantId) => (await pool.query(
  "select exists(select 1 from staff where tenant_id=$1 and last_seen > now() - interval '2 minutes') as any", [tenantId])).rows[0]?.any === true;

app.post('/chat/start', chatStartLimiter, wrap(async (req, res) => {
  const tenant = await chatTenant(req);
  if (!tenant) return res.status(404).json({ error: 'Unknown network' });

  const name = String(req.body?.name ?? '').trim().slice(0, 60) || 'Guest';
  const phone = String(req.body?.phone ?? '').replace(/[^0-9+]/g, '').slice(0, 15) || null;
  const token = crypto.randomBytes(24).toString('base64url');

  // The phone's Wi-Fi address and the site, from the hotspot login page: so the assistant can sign it in once a payment is proved. Checked, not trusted.
  let deviceMac = String(req.body?.mac ?? '').trim().toUpperCase();
  if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(deviceMac) || deviceMac === '00:00:00:00:00:00') deviceMac = null;
  let deviceRouter = String(req.body?.routerId ?? '').trim() || null;
  if (deviceRouter) {
    const { rows: [rr] } = await pool.query('select id from routers where id::text=$1 and tenant_id=$2', [deviceRouter, tenant.id]).catch(() => ({ rows: [] }));
    if (!rr) deviceRouter = null;
  }
  // A database that has not had the two new columns added yet still starts the chat, just without the device.
  // A customer chatting from their signed-in portal: the assistant then knows who they are.
  let subscriberId = null;
  try {
    const sess = await portalSession(req);
    if (sess && sess.tenant_id === tenant.id) subscriberId = sess.subscriber_id;
  } catch { /* not signed in */ }
  const chatRow = await pool.query(
    `insert into live_chats (tenant_id, visitor_ref, status, token, display_name, last_visitor_at, device_mac, device_router, subscriber_id)
     values ($1,$2,'waiting',$3,$4, now(), $5, $6, $7) returning id`,
    [tenant.id, phone ?? 'anonymous', token, name, deviceMac, deviceRouter, subscriberId]).catch(async (e) => {
    if (e?.code !== '42703') throw e;
    return pool.query(
      `insert into live_chats (tenant_id, visitor_ref, status, token, display_name, last_visitor_at)
       values ($1,$2,'waiting',$3,$4, now()) returning id`,
      [tenant.id, phone ?? 'anonymous', token, name]);
  });
  const chat = chatRow.rows[0];
  // From the platform's website: marked so Live support shows where it came from, and answered by the website's assistant.
  if (tenant.platformSite) await pool.query("update live_chats set channel='website' where id=$1", [chat.id]).catch(() => {});

  // An immediate acknowledgment when nobody's actually around to answer —
  // the standard shape for this (see the WhatsApp/live-chat research this
  // was built from): confirm the message arrived and set an expectation,
  // rather than a visitor typing into what looks like silence. Checked
  // against staff.last_seen, kept current by the app's own presence
  // heartbeat rather than only the moment someone last logged in.
  if (phone) {
    const { rows: [online] } = await pool.query(
      "select exists(select 1 from staff where tenant_id=$1 and last_seen > now() - interval '2 minutes') as any",
      [tenant.id]);
    if (!online.any) {
      const sms = await import('./sms.js');
      const org = await sms.orgVars(tenant.id);
      const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();

      // The single most common thing a chat opens with is "am I still
      // active / what do I owe" — if this visitor is a signed-in customer,
      // answer that directly rather than making them wait for a human to
      // say what the system already knows. Best-effort: no session at all
      // (an anonymous hotspot guest, or someone not signed in) just skips
      // this, same as a wrong/expired portal cookie would.
      let accountStatus = '';
      try {
        const session = await portalSession(req);
        if (session) {
          const days = session.expires_at
            ? Math.ceil((new Date(session.expires_at).getTime() - Date.now()) / 86400000) : null;
          accountStatus = ` Your account ${session.account_code} is ${session.status}`
            + (days == null ? '.' : days > 0 ? `, ${days} day(s) left.` : ', expired.');
        }
      } catch { /* no session — skip the account line, not the whole auto-reply */ }

      // Only when the tenant has actually published something — a link to
      // an empty help page is worse than no link at all.
      const { rows: [kb] } = await pool.query(
        'select 1 from kb_articles where tenant_id=$1 and published limit 1', [tenant.id]);
      const helpLink = kb && tenant.subdomain ? ` Common answers: https://${tenant.subdomain}.${root}/help.` : '';

      sms.send(tenant.id, phone, 'chat_offline', {
        company: org.company, support_phone: org.supportPhone,
        account_status: accountStatus, help_link: helpLink,
      }).catch((e) => console.error('chat_offline auto-reply failed', e.message));

      // The visitor got told "we'll get back to you" — someone actually has
      // to. Sales line rather than the technical on-call number: a live
      // chat is a prospective or existing customer, not a router outage.
      const { notifySales } = await import('./jobs.js');
      await notifySales(tenant.id, `${name} started a live chat and nobody's online to answer.`,
        { url: `/live-support?chat=${chat.id}`, title: 'New live chat' }).catch(() => {});
    }
  }

  // The assistant's hello, if the tenant has it on. Never allowed to fail the chat.
  // The assistant's hello, if the tenant has it on, or whenever nobody is online to answer. Never allowed to fail the chat.
  const nobodyOnline = !(await teamOnline(tenant.id).catch(() => true));
  if (tenant.platformSite) {
    if (nobodyOnline) await (await import('./site-assistant.js')).siteAssist({ id: chat.id, tenant_id: tenant.id }, '', { first: true }).catch((e) => console.error('site assistant:', e.message));
    return res.json({ chatId: chat.id, token });
  }
  await (await import('./chatbot.js')).botStart({ id: chat.id, tenant_id: tenant.id, display_name: name, device_router: deviceRouter, subscriber_id: subscriberId }, { force: nobodyOnline }).catch((e) => console.error('chat bot:', e.message));
  res.json({ chatId: chat.id, token });
}));

/** One message from the visitor. */
app.post('/chat/:id/message', chatMessageLimiter, wrap(async (req, res) => {
  const body = String(req.body?.body ?? '').trim().slice(0, 2000);
  if (!body) return res.status(400).json({ error: 'Type a message first' });

  const { rows: [chat] } = await pool.query(
    "select id, tenant_id, status, channel, bot_state from live_chats where id=$1 and token=$2",
    [req.params.id, String(req.body?.token ?? '')]);
  if (!chat) return res.status(404).json({ error: 'That conversation has ended' });
  if (chat.status === 'closed') return res.status(409).json({ error: 'That conversation was closed' });

  await pool.query(
    "insert into chat_messages (tenant_id, chat_id, sender, body) values ($1,$2,'visitor',$3)",
    [chat.tenant_id, chat.id, body]);
  await pool.query('update live_chats set last_visitor_at=now() where id=$1', [chat.id]);
  // Answers while nobody has taken the chat; a failure here must never lose the visitor's own message.
  const nobodyOnline = !(await teamOnline(chat.tenant_id).catch(() => true));
  if (chat.channel === 'website') {
    if (nobodyOnline && chat.status === 'waiting') await (await import('./site-assistant.js')).siteAssist(chat, body).catch((e) => console.error('site assistant:', e.message));
    return res.json({ ok: true });
  }
  await (await import('./chatbot.js')).botReply(chat.id, body, { force: nobodyOnline }).catch((e) => console.error('chat bot:', e.message));
  res.json({ ok: true });
}));

/** The visitor ends the conversation. */
app.post('/chat/:id/end', chatMessageLimiter, wrap(async (req, res) => {
  const { rows: [chat] } = await pool.query(
    "select id, tenant_id, status from live_chats where id=$1 and token=$2", [req.params.id, String(req.body?.token ?? '')]);
  if (!chat) return res.status(404).json({ error: 'That conversation has ended' });
  if (chat.status !== 'closed') {
    await pool.query("insert into chat_messages (tenant_id, chat_id, sender, body) values ($1,$2,'bot',$3)", [chat.tenant_id, chat.id, 'The customer ended the chat.']);
    await pool.query("update live_chats set status='closed', closed_at=now() where id=$1", [chat.id]);
  }
  res.json({ ok: true });
}));

/**
 * Everything said so far, or everything since a given id.
 *
 * Polled rather than pushed. A websocket would be better for a busy support
 * desk and worse here: this has to survive a captive portal, a phone that
 * sleeps, and a network the guest has not paid for yet.
 */
app.get('/chat/:id', wrap(async (req, res) => {
  const { rows: [chat] } = await pool.query(
    'select id, tenant_id, status from live_chats where id=$1 and token=$2',
    [req.params.id, String(req.query.token ?? '')]);
  if (!chat) return res.status(404).json({ error: 'That conversation has ended' });

  const { rows } = await pool.query(
    `select id, sender, body, created_at from chat_messages
      where chat_id=$1 and id > $2 order by id limit 200`,
    [chat.id, Number(req.query.since) || 0]);

  res.json({ status: chat.status, messages: rows });
}));

/**
 * FreeRADIUS post-auth hook: starts the clock when voucher_expiry = 'login'.
 *
 * Two separate bugs here, previously: sites-available/billing's post-auth
 * section never actually called this at all — it set a control attribute
 * (Tmp-String-0) that goes nowhere, described in a comment as "tell the app
 * a voucher has been used" while doing nothing of the kind. startVoucherClock
 * existed, was fully correct, and was simply never invoked by anything, for
 * any tenant, ever — 'login' is hotspot_settings' own default, so this was
 * not an edge case. And this route used to sit after the generic tenant-
 * resolution middleware further down, which requires req.tenant to resolve
 * from the request's *hostname* — fine for a browser on a tenant's own
 * subdomain, meaningless for FreeRADIUS calling this internally with no
 * tenant subdomain to send as a Host header at all. Fixed by moving the
 * route above that middleware (same reason /chat/* and /portal/* already
 * live up here) and resolving tenant_id from the voucher code itself —
 * which this needs anyway, since a code is only unique per tenant.
 *
 * Fires on every successful auth, not only hotspot ones (FreeRADIUS's
 * post-auth section has no way to tell PPPoE and hotspot apart before this
 * runs) — a PPPoE username simply matches no voucher and this is a no-op,
 * same as it already was for a 'creation'-mode or already-started voucher.
 *
 * The only thing stopping a stranger from hitting this is Caddy simply
 * never proxying /radius/* from the public listener — correct, but a single
 * point of failure: one wildcard `handle` block in the Caddyfile and this
 * becomes a public "start any voucher's clock" endpoint with no auth of its
 * own. RADIUS_INTERNAL_SECRET is a second, independent layer: set it and
 * configure FreeRADIUS's post-auth call to send it as X-Internal-Secret, and
 * a Caddy misconfiguration alone is no longer enough. Left optional so this
 * does not silently break an existing FreeRADIUS deployment that predates it.
 */
/**
 * FreeRADIUS asks this BEFORE it tells the router yes, for a hotspot login by a phone that already has an open session on the same
 * code. If that old session is the phone's own on an address it no longer holds, it is removed here, so the router does not refuse
 * the new login as "already logged in". Anything else (a genuinely live session, another device) is left exactly as it is.
 */
app.post('/radius/pre-auth', wrap(async (req, res) => {
  const secret = process.env.RADIUS_INTERNAL_SECRET;
  if (secret && req.get('X-Internal-Secret') !== secret) return res.status(403).end();
  const username = String(req.body?.username ?? '').trim();
  const mac = String(req.body?.mac ?? '').trim().toUpperCase();
  const nas = String(req.body?.nas ?? '').trim();
  if (!username || !/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac) || !nas) return res.json({ ok: true });
  const { rows: [r] } = await pool.query(
    `select r.tenant_id, r.host, r.api_port, r.service_user, r.service_password_enc from routers r
      where host(r.host) = $1 and r.service_user is not null and r.service_password_enc is not null limit 1`, [nas]);
  if (!r) return res.json({ ok: true });
  const { rows: [v] } = await pool.query("select 1 from vouchers where tenant_id=$1 and code=$2 and status='in_use'", [r.tenant_id, username]);
  if (!v) return res.json({ ok: true });
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  let conn;
  try {
    conn = await ros.connect({ host: String(r.host).split('/')[0], port: r.api_port ?? 8728, user: r.service_user, password: secrets.decrypt(r.service_password_enc), timeoutSec: 4 });
    const out = await ros.releaseStaleHotspotUser(conn, { user: username, mac, login: false });
    if (out.released) console.log(`voucher ${username}: cleared this phone's old session before its new login`);
    res.json({ ok: true, released: out.released });
  } catch (e) {
    res.json({ ok: true });   // never stands in the way of a login
  } finally {
    if (conn) ros.close(conn);
  }
}));

app.post('/radius/post-auth', wrap(async (req, res) => {
  const secret = process.env.RADIUS_INTERNAL_SECRET;
  if (secret && req.get('X-Internal-Secret') !== secret) return res.status(403).end();

  const username = String(req.body?.username ?? '').trim();
  if (!username) return res.json({ ok: true });
  const mac = String(req.body?.mac ?? '').trim() || null;

  const { rows: [v] } = await pool.query(
    'select tenant_id from vouchers where code=$1', [username]);
  if (!v) {
    // Not a voucher. An access code: remember this device so it can sign itself in next time (up to the code's Max devices).
    // The sign-in itself is by the device's own address, which is not a code, so those logins are skipped here.
    if (mac && !/^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/.test(username)) {
      pool.query('select tenant_id from hotspot_access_codes where username=$1 and enabled', [username]).then(async ({ rows }) => {
        if (rows.length !== 1) return;            // not an access code, or the same name in two organisations: leave it
        const { withTenant } = await import('./db.js');
        const radius = await import('./radius.js');
        await withTenant(rows[0].tenant_id, (c) => radius.ensureAccessCodeMacLogin(c, rows[0].tenant_id, username, mac));
      }).catch((e) => console.warn('access code auto login:', e.message));
    }
    return res.json({ ok: true });   // otherwise a PPPoE login, most likely
  }

  const { startVoucherClock } = await import('./radius.js');
  const { withTenant } = await import('./db.js');
  await withTenant(v.tenant_id, (c) => startVoucherClock(c, v.tenant_id, username, mac));
  res.json({ ok: true });
  releaseStaleVoucherSession(v.tenant_id, username, mac).catch((e) => console.warn('releaseStaleVoucherSession:', e.message));
}));

/**
 * A code that is "in use" in our records is not necessarily online: the visitor may have left without logging
 * out, and the router then keeps that session, refusing the code to anyone else, until its own idle timeout.
 * When somebody signs in with a code that has already started, ask the tenant's hotspot routers whether it is
 * really active. If the only sessions are stale, clear them and log the visitor in; if it is genuinely in use
 * on another device, leave it. Best effort: an unreachable router changes nothing.
 */
async function releaseStaleVoucherSession(tenantId, code, mac) {
  const { rows: [v] } = await pool.query("select status from vouchers where tenant_id=$1 and code=$2", [tenantId, code]);
  if (v?.status !== 'in_use') return;
  const { rows: routers } = await pool.query(
    `select host, api_port, service_user, service_password_enc from routers
      where tenant_id=$1 and role in ('hotspot','both') and service_user is not null and service_password_enc is not null`, [tenantId]);
  if (!routers.length) return;
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  await Promise.allSettled(routers.map(async (r) => {
    let conn;
    try {
      conn = await ros.connect({ host: String(r.host).split('/')[0], port: r.api_port ?? 8728, user: r.service_user, password: secrets.decrypt(r.service_password_enc), timeoutSec: 6 });
      const out = await ros.releaseStaleHotspotUser(conn, { user: code, mac });
      if (out.released) console.log(`voucher ${code}: freed ${out.released} stale session(s)${out.connected ? ' and logged the visitor in' : ''}`);
    } finally {
      if (conn) ros.close(conn);
    }
  }));
}

// ── self-hosted servers ─────────────────────
/**
 * A tenant that runs their own copy of the software (billing.vibelink.co.ke and
 * the like) asks here, with their licence key, whether their licence is valid,
 * what they owe, and to send them an M-Pesa prompt. The key is the whole
 * identity: there is no session and no hostname to resolve.
 *
 * Only a hash of each key is stored. Rate-limited, and unknown keys all get the
 * same answer, so it cannot be used to discover which keys exist.
 */
const instanceLimiter = rateLimit({
  windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many requests.' },
});

async function instanceTenantId(req) {
  const key = String(req.get('x-instance-key') ?? '');
  if (key.length < 32 || key.length > 200) return null;
  const hash = crypto.createHash('sha256').update(key).digest('hex');
  const { rows: [t] } = await pool.query(
    "update tenants set instance_last_seen = now() where instance_key_hash = $1 and hosting = 'self' returning id", [hash]);
  return t?.id ?? null;
}

const instance = (handler) => [instanceLimiter, wrap(async (req, res) => {
  const id = await instanceTenantId(req);
  if (!id) return res.status(401).json({ error: 'That licence key is not recognised.' });
  return handler(id, req, res);
})];

/** The same shape the dashboard's own licence check returns, so one screen serves both. */
app.get('/api/instance/licence', ...instance(async (id, _req, res) => {
  const b = await billingSummary(id);
  res.json({
    tenant: b.tenant, status: b.status, readOnly: b.readOnly, trial: b.trial, trialEnded: b.trialEnded,
    activationFee: b.activation?.fee ?? null, amountDue: b.amountDue,
    licenceEnds: b.licenceEnds, daysLeft: b.daysLeft, lockAt: b.lockAt,
    expiringSoon: b.daysLeft != null && b.daysLeft <= 7,
  });
}));
app.get('/api/instance/billing', ...instance(async (id, _req, res) => res.json(await billingSummary(id))));
app.post('/api/instance/pay', ...instance(async (id, req, res) => {
  const r = await promptTenantFee(id, req.body);
  res.status(r.status).json(r.json);
}));
app.get('/api/instance/pay/:checkoutId', ...instance(async (id, req, res) => {
  const r = await tenantPromptStatus(id, req.params.checkoutId);
  if (!r) return res.status(404).json({ error: 'No such request' });
  res.json(r);
}));

// What a tenant whose licence has expired can still reach: the pages to pay it,
// and everything their customers and hotspot visitors use. Nothing else.
// Talk to support stays open too: an ISP whose licence ran out is the one most likely to need it.
const LICENCE_OPEN = ['/api/billing', '/api/licence', '/portal', '/hotspot', '/radius', '/chat', '/api/platform-support'];

// The key-authenticated API SkyPlan uses (skyplan-open.js): its own sign-in is the key, so it sits above the session checks.
app.use('/api/open', skyplanOpenRouter());

// Tenant resolution for everything else.
// The signed-in session is authoritative; hostname is the fallback for the captive
// portal and webhooks, which have no session. DEV_TENANT lets the Vite dev server
// (which reaches us on localhost, matching no subdomain) pin one — never in production.
app.use(async (req, res, next) => {
  const session = await auth.readSession(auth.sessionToken(req));
  if (session) {
    const blocked = auth.accessBlock(session);
    if (blocked) {
      await auth.destroySession(session.token).catch(() => {});
      auth.clearSessionCookie(res);
      return res.status(401).json({ error: blocked, accessBlocked: true });
    }
    req.session = session;
    const { rows: [t] } = await pool.query(
      'select *, (licence_ends is not null and licence_ends < current_date) as licence_lapsed from tenants where id=$1',
      [session.tenant_id]);
    req.tenant = t;
  }
  if (!req.tenant) req.tenant = await tenantByHost(req.hostname);
  if (!req.tenant && process.env.DEV_TENANT) req.tenant = await tenantByHost(process.env.DEV_TENANT);
  if (!req.tenant) return res.status(404).json({ error: 'unknown tenant' });
  // A full stop only when the platform owner suspended them. Suspended for an expired licence is the licence lock below:
  // customers, hotspot visitors and RADIUS carry on, and staff reach the licence page.
  if (req.tenant.status === 'suspended' && req.tenant.suspended_reason !== 'expired') return res.status(402).json({ error: 'subscription suspended' });

  /**
   * An expired licence locks staff out of the dashboard entirely.
   *
   * Not read-only: they see nothing but the licence page, with the amount to pay
   * and the ways to pay it — those routes (LICENCE_OPEN) stay open, and nothing
   * else answers. Signing in still works, so there is somewhere to pay from.
   *
   * Only the dashboard is locked. The captive portal, the customer portal,
   * RADIUS, chat and webhooks are not staff routes and are never restricted: a
   * tenant's customers and hotspot visitors are not the ones in arrears, and a
   * payment arriving is what lifts this. The platform owner is never locked out.
   */
  const licenceExpired = req.tenant.status === 'readonly'
    || (req.tenant.status === 'suspended' && req.tenant.suspended_reason === 'expired')
    || (['active', 'trial'].includes(req.tenant.status) && req.tenant.licence_lapsed);
  if (licenceExpired && req.session && !req.session.is_super_admin
      && !LICENCE_OPEN.some((p) => req.path === p || req.path.startsWith(`${p}/`))) {
    return res.status(402).json({
      error: 'Your licence has expired. Pay under Licence & billing to switch your account back on — your customers and hotspot visitors are not affected.',
      licenceExpired: true,
    });
  }
  next();
});

/**
 * Everything below this line requires a signed-in admin.
 *
 * The resolver above establishes *which* tenant a request belongs to, from the
 * session or failing that the hostname. Resolving a tenant is not the same as
 * being allowed to read it, and nothing enforced the difference: on a public
 * server every /api route answered anyone who knew the hostname — subscribers,
 * payments, SMS logs, gateway settings. It only looked harmless while the
 * database was empty.
 *
 * Exceptions, both public by necessity:
 *   /portal/*  the captive portal, used by subscribers who have no admin login
 *   /radius/*  called by FreeRADIUS over the internal network; Caddy must not
 *              proxy it from outside
 *   /hotspot/* the login page a RouterOS box downloads with /tool/fetch. It has
 *              no session and cannot acquire one, and the page carries only a
 *              company name and prices already advertised to guests.
 *
 * Auth and webhook routes are mounted above the resolver and never reach here.
 */
app.use((req, res, next) => {
  if (req.path.startsWith('/portal/') || req.path.startsWith('/radius/')
      || req.path.startsWith('/hotspot/')) return next();
  if (!req.session) return res.status(401).json({ error: 'sign in required' });
  next();
});

/**
 * A technician never sees money. Enforced here, whatever the permission matrix says: the routes that
 * carry payments, invoices, payroll and revenue are refused outright, and every other answer has its
 * money fields (prices, balances, amounts) removed before it leaves. The field app's own routes
 * (/api/field) return service facts only; this is the backstop for everything else a technician's
 * session could reach.
 */
const TECH_MONEY_KEYS = new Set([
  'price', 'plan_price', 'wallet_balance', 'net_balance', 'credit', 'custom_price', 'amount',
  'mpesa_ref', 'pay_provider', 'revenue', 'mrr', 'collected', 'balance',
]);
const TECH_BLOCKED = ['/api/payments', '/api/payment-methods', '/api/invoices', '/api/payroll', '/api/expenses',
  '/api/suppliers', '/api/bills', '/api/dashboard/collections', '/api/analytics', '/api/settlements',
  '/api/hotspot/revenue', '/api/referral-commissions'];
function stripMoney(v) {
  if (Array.isArray(v)) return v.map(stripMoney);
  if (v && typeof v === 'object' && !(v instanceof Date) && !Buffer.isBuffer(v)) {
    const out = {};
    for (const [k, val] of Object.entries(v)) if (!TECH_MONEY_KEYS.has(k)) out[k] = stripMoney(val);
    return out;
  }
  return v;
}
app.use('/api', (req, res, next) => {
  if (req.session?.role !== 'technician' || req.session.is_super_admin) return next();
  const path = req.originalUrl.split('?')[0];
  if (TECH_BLOCKED.some((p) => path === p || path.startsWith(p + '/')) || path.includes('org-balance')) {
    return res.status(403).json({ error: 'Not available to a technician login.' });
  }
  const send = res.json.bind(res);
  res.json = (body) => send(stripMoney(body));
  next();
});

// Every staff member clocks in before changing anything (the owner excepted): see attendance.js clockGuard.
app.use(clockGuard());
// The field technician app's API (field.js). After the sign-in guard above: every route needs a session.
// The service agreement signed on the technician's phone (agreement.js).
registerAgreements(app, { pool, requirePermission, wrap });
// The sales team app's API (sales.js): a rep's leads, coverage checks, door-to-door visits, the team board and targets.
registerSales(app, { pool, requirePermission, hasPermission, wrap, ensureStaffReferrer });
// Clocking in and out for every staff member, lateness and hours (attendance.js).
const attendance = registerAttendance(app, { requirePermission, hasPermission, wrap });
// Leave requests, balances and approvals (leave.js).
registerLeave(app, { requirePermission, hasPermission, wrap });
// Staff documents signed electronically: the policy, contracts (staff-docs.js).
registerStaffDocs(app, { requirePermission, hasPermission, wrap });
registerField(app, {
  pool, requirePermission, hasPermission, wrap, ensureStaffReferrer, refreshNetwork,
  radius: { disconnectSubscriberSession: async (...a) => (await import('./radius.js')).disconnectSubscriberSession(...a) },
});

/**
 * Gate a route to specific staff roles, on top of the plain "signed in" check
 * above. Platform owner (`is_super_admin`) always passes — they already have
 * unrestricted cross-tenant access elsewhere.
 *
 * Applied narrowly to routes that read or write credentials (router logins,
 * PPPoE/portal passwords, payment-gateway API secrets): a `support` account
 * has no business reading those, and until now nothing stopped it.
 */
function requireRole(...roles) {
  return (req, res, next) => {
    if (req.session.is_super_admin || roles.includes(req.session.role)) return next();
    res.status(403).json({ error: 'not allowed for your role' });
  };
}

/* ── customer portal ───────────────────────────────
 *
 * Lives at /portal/*, which the guard above lets through unauthenticated —
 * customers have no admin session and never will. Its own cookie and its own
 * table, so a subscriber cannot end up holding anything the admin app accepts.
 */
const PORTAL_COOKIE = 'vibelink_portal';
const PORTAL_DAYS = 30;

function portalToken(req) {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const pair of raw.split(';')) {
    const i = pair.indexOf('=');
    if (i > -1 && pair.slice(0, i).trim() === PORTAL_COOKIE) return decodeURIComponent(pair.slice(i + 1).trim());
  }
  return null;
}

/**
 * Refresh a customer's network: write their login and speed to RADIUS again and drop their session, so the router dials back in
 * fresh with the right address, rate and credentials. The cure for a line that is stuck, on the wrong speed or showing online with
 * nothing flowing. Used by the customer's portal, by staff on the client's page and by the technician app. One refresh a minute per line.
 */
const networkRefreshedAt = new Map();
async function refreshNetwork(tenantId, subscriberId) {
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const { rows: [s] } = await pool.query(
    `select s.id, s.pppoe_user, s.status, r.host, r.secret
       from subscribers s left join routers r on r.id = s.router_id
      where s.tenant_id=$1 and s.id=$2`, [tenantId, subscriberId]);
  if (!s) throw fail(404, 'No such customer.');
  if (!s.pppoe_user || !s.host) throw fail(409, 'This line has no router or PPPoE login on file, so there is no connection to refresh.');
  const last = networkRefreshedAt.get(s.id);
  if (last && Date.now() - last < 60000) throw fail(429, 'The network was only just refreshed. Give it a minute.');
  networkRefreshedAt.set(s.id, Date.now());
  const radius = await import('./radius.js');
  const { withTenant } = await import('./db.js');
  const { rows: [live] } = await pool.query('select 1 from radacct where username=$1 and acctstoptime is null limit 1', [s.pppoe_user]);
  await radius.syncSubscriberCredentials(pool, tenantId, s.id).catch((e) => console.warn('refresh network: credentials —', e?.message ?? e));
  // Only a line entitled to service is re-activated: that also lifts a block, which must not happen to someone expired or suspended.
  if (['active', 'grace'].includes(s.status)) {
    await withTenant(tenantId, (c) => radius.activateSubscriber(c, tenantId, s.id)).catch((e) => console.warn('refresh network: speed —', e?.message ?? e));
  }
  await radius.disconnectSubscriberSession(pool, s.host, s.secret, s.pppoe_user);
  return { ok: true, wasOnline: !!live };
}
const refreshFailed = (res, e) => (e.status
  ? res.status(e.status).json({ error: e.message })
  : res.status(502).json({ error: 'The router could not be reached to refresh this connection. Try again in a few minutes.' }));

app.post('/api/subscribers/:id/refresh-network', requirePermission('clients.refresh_network'), wrap(async (req, res) => {
  try { res.json(await refreshNetwork(req.tenant.id, req.params.id)); } catch (e) { refreshFailed(res, e); }
}));
/** The customer refreshes their own line from their portal. */
app.post('/portal/refresh-network', loginLimiter, wrap(async (req, res) => {
  const s = await portalSession(req);
  if (!s) return res.status(401).json({ error: 'not signed in' });
  try { res.json(await refreshNetwork(s.tenant_id, s.subscriber_id)); } catch (e) { refreshFailed(res, e); }
}));

async function portalSession(req) {
  const token = portalToken(req);
  if (!token) return null;
  const { rows: [row] } = await pool.query(
    `select s.subscriber_id, s.tenant_id, sub.name, sub.account_code, sub.phone,
            sub.status, sub.expires_at, sub.service, sub.router_id,
            sub.portal_password_hash,
            p.title as plan_title, coalesce(sub.custom_price, p.price) as plan_price, p.rate_down, p.rate_up
       from portal_sessions s
       join subscribers sub on sub.id = s.subscriber_id
       left join plans p on p.id = sub.plan_id
      where s.token = $1 and s.expires_at > now()`, [token]);
  return row ?? null;
}

/**
 * Sign in with the account number and the portal password.
 *
 * The account number is the username on purpose: it is the same number they
 * quote when paying, already printed on their receipts, and the one thing a
 * customer reliably knows about themselves.
 */
app.post('/portal/login', loginLimiter, wrap(async (req, res) => {
  const account = String(req.body?.account ?? '').trim();
  const password = String(req.body?.password ?? '');
  // Deliberately one message for both cases: telling a stranger which account
  // numbers exist is a free customer list.
  const wrong = { error: 'Wrong account number or password.' };
  if (!account || !password) return res.status(400).json(wrong);

  // A multi-service account has one portal password but a row per line, and each row
  // carries its own copy of the hash. Any line's copy signs the customer in. This used
  // to read whichever row the database returned first, so a password set on one line
  // of a seventeen-line account was "wrong" whenever another line came back first.
  const { rows: lines } = await pool.query(
    // Case and stray spaces do not matter: a number typed as vbtl26102 or "VBTL 26102" is the same account as VBTL26102.
    `select id, portal_password_hash from subscribers where tenant_id=$1 and upper(replace(account_code, ' ', '')) = $2 and portal_password_hash is not null order by created_at`,
    [req.tenant.id, account.replace(/\s+/g, '').toUpperCase()]);
  let s = null;
  const tried = new Set();
  for (const l of lines) {
    if (tried.has(l.portal_password_hash)) continue;   // lines sharing a hash are checked once
    tried.add(l.portal_password_hash);
    if (await auth.verifyPassword(password, l.portal_password_hash)) { s = l; break; }
  }
  if (!s) return res.status(401).json(wrong);

  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + PORTAL_DAYS * 864e5);
  await pool.query(
    'insert into portal_sessions (token, subscriber_id, tenant_id, expires_at) values ($1,$2,$3,$4)',
    [token, s.id, req.tenant.id, expiresAt]);

  const parts = [`${PORTAL_COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax',
    `Expires=${expiresAt.toUTCString()}`];
  if (process.env.NODE_ENV === 'production') parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));

  await pool.query('delete from portal_sessions where expires_at < now()').catch(() => {});
  res.json({ ok: true });
}));

app.post('/portal/logout', wrap(async (req, res) => {
  const token = portalToken(req);
  if (token) await pool.query('delete from portal_sessions where token=$1', [token]);
  res.append('Set-Cookie', `${PORTAL_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  res.json({ ok: true });
}));

/**
 * "I forgot my login" — self-service, no account number needed, since
 * forgetting the account number too is exactly the situation this exists
 * for. A registered phone is the one thing a customer reliably still has.
 *
 * Always answers the same way regardless of whether the phone matched
 * anything — the account-number lookup right above this one already treats
 * "which numbers exist" as a free customer list not to hand out, and a
 * distinct response here would leak the same thing through a different door.
 */
app.post('/portal/recover', loginLimiter, wrap(async (req, res) => {
  const phone = String(req.body?.phone ?? '').replace(/[^0-9+]/g, '');
  const generic = { ok: true, message: 'If that number is on an account, new login details have been sent to it.' };
  if (!phone) return res.json(generic);

  const normalised = phone.replace(/^\+?(?:254)?0?/, '254');
  // Every account on this number, not the first row that happens to match: one phone can
  // hold several accounts, and only one of them used to be reset and texted, so the other
  // stayed locked out. One row per account is enough; the reset covers all its lines.
  const { rows: people } = await pool.query(
    `select distinct on (account_code) id, account_code, phone, email from subscribers
      where tenant_id=$1 and (phone=$2 or phone_alt=$2)
      order by account_code, created_at limit 5`, [req.tenant.id, normalised]);
  if (!people.length) return res.json(generic);
  const company = req.tenant.name ?? 'your provider';
  for (const s of people) {
    const password = String(100000 + crypto.randomInt(0, 900000));
    const secrets = await import('./secrets.js');
    // Every line of the account, so the sign-in finds the new password whichever it reads.
    await pool.query(
      'update subscribers set portal_password_hash=$3, portal_password_enc=$4 where tenant_id=$1 and account_code=$2',
      [req.tenant.id, s.account_code, await auth.hashPassword(password),
       secrets.configured() ? secrets.encrypt(password) : null]);

    const sms = await import('./sms.js');
    // To the number that was typed: it is the one on the account, and the one they can read.
    const body = `Your ${company} account portal: login ${s.account_code}, password ${password}`;
    sms.send(req.tenant.id, normalised, 'custom', { body }).catch(() => {});
    if (s.email) {
      const email = await import('./email.js');
      const t = await email.template(req.tenant.id, 'customer_credentials');
      const vars = { company: req.tenant.name ?? '', account: s.account_code, password };
      email.send(req.tenant.id, s.email, email.fill(t.subject, vars), email.fill(t.body, vars)).catch(() => {});
    }
  }

  res.json(generic);
}));

/**
 * A signed-in customer changing their own portal password.
 *
 * portal_password_hash/portal_password_enc are their own columns, entirely
 * separate from pppoe_user/pppoe_pass — the credentials their router
 * actually authenticates with. This can only ever touch the portal pair;
 * there is no path from here to the PPPoE ones, deliberately, since a
 * customer resetting a forgotten portal password must never be able to
 * change what their router logs in with.
 */
app.post('/portal/change-password', loginLimiter, wrap(async (req, res) => {
  const s = await portalSession(req);
  if (!s) return res.status(401).json({ error: 'not signed in' });

  const current = String(req.body?.currentPassword ?? '');
  const next = String(req.body?.newPassword ?? '');
  if (!s.portal_password_hash || !(await auth.verifyPassword(current, s.portal_password_hash))) {
    return res.status(401).json({ error: 'Current password is not correct.' });
  }
  if (!/^\d{6,12}$/.test(next)) {
    return res.status(400).json({ error: 'New password must be 6-12 digits.' });
  }

  const secrets = await import('./secrets.js');
  await pool.query(
    `update subscribers set portal_password_hash=$2, portal_password_enc=$3
      where tenant_id=$4 and account_code = (select account_code from subscribers where id=$1)`,
    [s.subscriber_id, await auth.hashPassword(next),
     secrets.configured() ? secrets.encrypt(next) : null, s.tenant_id]);
  res.json({ ok: true });
}));

/** Whether this customer's WiFi can be changed from their page, and its current name when known. */
app.get('/portal/wifi', wrap(async (req, res) => {
  const s = await portalSession(req);
  if (!s) return res.status(401).json({ error: 'not signed in' });
  const { wifiTarget } = await import('./wifi.js');
  const t = await wifiTarget(s.tenant_id, s.subscriber_id);
  res.json({ available: !!t, ssid: t?.ssid ?? null });
}));
/** The devices connected to the customer's own router (phones, TVs, laptops), when their router reports to our TR-069 ACS. ?fresh=1 re-reads it. */
app.get('/portal/devices', wrap(async (req, res) => {
  const s = await portalSession(req);
  if (!s) return res.status(401).json({ error: 'not signed in' });
  const { customerDevices } = await import('./wifi.js');
  try {
    res.json(await customerDevices(s.tenant_id, s.subscriber_id, { fresh: req.query.fresh === '1' }));
  } catch (e) {
    console.warn('portal devices:', e.message);
    res.status(502).json({ error: 'Your router could not be reached right now. Try again in a few minutes.' });
  }
}));
/** The customer changes their own WiFi name and password. */
app.post('/portal/wifi', loginLimiter, wrap(async (req, res) => {
  const s = await portalSession(req);
  if (!s) return res.status(401).json({ error: 'not signed in' });
  const { changeWifi } = await import('./wifi.js');
  try {
    res.json(await changeWifi(s.tenant_id, s.subscriber_id, req.body ?? {}, 'the customer'));
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message });
    res.status(502).json({ error: 'The WiFi could not be changed right now. Try again in a few minutes.' });
  }
}));

/** Everything the customer's own page shows. Their row only — never a list. */
app.get('/portal/me', wrap(async (req, res) => {
  const s = await portalSession(req);
  if (!s) return res.status(401).json({ error: 'not signed in' });

  const { rows: payments } = await pool.query(
    `select amount, received_at, provider_ref
       from payments
      where tenant_id=$1 and subscriber_id=$2 and status='applied'
      order by received_at desc limit 10`, [s.tenant_id, s.subscriber_id]);

  const { rows: [org] } = await pool.query(
    'select name, support_phone from tenants where id=$1', [s.tenant_id]);
  // site_profiles overrides the tenant-wide default per router — a multi-site
  // operator can run a different paybill per site, and this was picking the
  // tenant's first default gateway regardless of which router the customer is
  // actually on, showing the wrong paybill for anyone not on that one site.
  // It also picked across every provider with no filter, so a tenant running
  // both Daraja (PPPoE+hotspot) and KopoKopo (hotspot-only, schema-enforced)
  // could show a PPPoE customer the KopoKopo till — enabled_pppoe scopes it
  // to gateways this subscriber's service can actually use.
  const { rows: [gw] } = await pool.query(
    `select case when rt.collection_mode = 'platform' and plat.shortcode is not null then plat.shortcode
                 else coalesce(sp.shortcode, tpc.shortcode) end as shortcode,
            sp.account_prefix
       from subscribers sub
       left join routers rt on rt.id = sub.router_id
       left join lateral (
         select pc.shortcode from tenant_payment_config pc
           join staff ow on ow.tenant_id = pc.tenant_id and ow.is_super_admin
          where pc.scope = 'platform' and pc.shortcode is not null
          order by (pc.provider = 'daraja') desc limit 1
       ) plat on true
       left join lateral (
         select * from site_profiles x where x.router_id = sub.router_id and x.tenant_id = sub.tenant_id
            and (x.connection_type is null or x.connection_type = case when sub.connection_type in ('pmp','ptp') then 'wireless' else sub.connection_type end)
          order by (x.connection_type is not null) desc, x.site limit 1
       ) sp on true
       left join lateral (
         select shortcode from tenant_payment_config
          where tenant_id=sub.tenant_id and shortcode is not null and scope = 'tenant'
            and (case when sub.service='pppoe' then enabled_pppoe else enabled_hotspot end)
          order by is_default desc nulls last limit 1
       ) tpc on true
      where sub.id=$1`, [s.subscriber_id]).catch(() => ({ rows: [] }));

  /**
   * Invoices, tickets and outages, added alongside payments the portal
   * already showed — a customer previously had to call in to ask "do I owe
   * anything," "did you get my ticket," or "is this outage why I'm down."
   * Outages match by router_id: it is the physical link between a customer
   * and a site, unlike the free-text location field, which nothing else
   * validates against an outage's own free-text site name.
   */
  const { rows: invoices } = await pool.query(
    `select id, number, amount, paid, due_date, status from invoices
      where tenant_id=$1 and subscriber_id=$2
      order by due_date desc limit 10`, [s.tenant_id, s.subscriber_id]);
  const { rows: tickets } = await pool.query(
    `select number, subject, priority, status, created_at from tickets
      where tenant_id=$1 and subscriber_id=$2
      order by created_at desc limit 10`, [s.tenant_id, s.subscriber_id]);
  const { rows: outages } = await pool.query(
    `select site, cause, eta, started_at from outages
      where tenant_id=$1 and status='active' and router_id=$2`,
    [s.tenant_id, s.router_id]).catch(() => ({ rows: [] }));

  // Unlimited, unlike the 10-row invoices list above: credit alone (what
  // "balance" used to show) is only ever overpayment carried forward — it
  // resets to 0 on any partial payment (settleSubscriber in apply.js) and
  // never represented money owed, which is why the figure looked static or
  // wrong regardless of what a customer actually owed on an open invoice.
  const { rows: [owed] } = await pool.query(
    `select coalesce(sum(amount - paid), 0) as amount from invoices
      where tenant_id=$1 and subscriber_id=$2 and status in ('open','partial')`,
    [s.tenant_id, s.subscriber_id]);
  // Pooled per account_code, not this line alone — see account_wallets.
  const { rows: [wallet] } = await pool.query(
    'select balance from account_wallets where tenant_id=$1 and account_code=$2',
    [s.tenant_id, s.account_code]);

  // Same source FUP enforcement sums from — sessions mirrors radacct via a
  // trigger, so this is real traffic, not a stored counter that only some
  // paths update. Calendar month rather than a billing-cycle date this
  // query has no way to know, same as fup.js's own 'monthly' window.
  const { rows: [usage] } = await pool.query(
    `select coalesce(sum(coalesce(bytes_in,0) + coalesce(bytes_out,0)), 0) as bytes
       from sessions
      where tenant_id=$1 and subscriber_id=$2
        and started_at >= date_trunc('month', now())`, [s.tenant_id, s.subscriber_id]);

  const days = s.expires_at ? Math.ceil((new Date(s.expires_at) - Date.now()) / 86400000) : null;
  res.json({
    name: s.name,
    account: s.account_code,
    phone: s.phone,
    status: s.status,
    service: s.service,
    expiresAt: s.expires_at,
    daysLeft: days == null ? null : Math.max(0, days),
    balance: Number(wallet?.balance ?? 0) - Number(owed.amount ?? 0),
    usageMb: Math.round(Number(usage.bytes) / (1024 * 1024)),
    plan: s.plan_title ? {
      title: s.plan_title,
      price: Number(s.plan_price),
      speed: s.rate_down ? `${Math.round(s.rate_down / 1000)}/${Math.round(s.rate_up / 1000)} Mbps` : null,
    } : null,
    company: org?.name ?? '',
    supportPhone: org?.support_phone ?? '',
    paybill: gw?.shortcode ?? '',
    payPrefix: gw?.account_prefix ?? '',
    payments,
    invoices,
    tickets,
    outages,
  });
}));

/**
 * Data used per day, for the last 30 days — the same sessions table the
 * headline usage figure sums, broken out by day instead of collapsed into
 * one number, for the customer who wants to see which day their month
 * actually went.
 */
/**
 * Hotspot bundles paid from a home customer's account wallet (visitor-wallet.js): for themselves when they are away from home, or
 * sent to someone else's number. The code is texted to whoever it is for. Only what the account can spare is offered: its wallet
 * less what its lines still owe.
 */
app.get('/portal/hotspot-bundles', wrap(async (req, res) => {
  const s = await portalSession(req);
  if (!s) return res.status(401).json({ error: 'not signed in' });
  if (!s.account_code) return res.json({ plans: [], available: 0 });
  const { rows: plans } = await pool.query(
    `select id, title, price, duration_min from plans p
      where tenant_id=$1 and service='hotspot' and active and visible and device_class <> 'tv'
        and not exists (select 1 from plan_sites ps where ps.plan_id = p.id)
      order by price limit 40`, [s.tenant_id]);
  const a = await accountAvailable(pool, s.tenant_id, s.account_code);
  res.json({ plans, available: a.available, phone: s.phone ?? null });
}));

app.post('/portal/hotspot-bundle', stkLimiter, wrap(async (req, res) => {
  const s = await portalSession(req);
  if (!s) return res.status(401).json({ error: 'not signed in' });
  if (!s.account_code) return res.status(400).json({ error: 'This account has no wallet.' });
  const { normPhone } = await import('./loyalty.js');
  const own = normPhone(s.phone);
  const asked = String(req.body?.toPhone ?? '').trim();
  try {
    const out = await walletSpend(s.tenant_id, {
      buyer: null, account: { account_code: s.account_code, subscriber_id: s.subscriber_id },
      planId: String(req.body?.planId ?? ''), toPhone: asked || own, ownPhone: own, by: s.name ?? 'customer',
    });
    const texted = await textCode(s.tenant_id, out, { from: own });
    res.json({ ok: true, ...out, texted });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message });
    throw e;
  }
}));

app.get('/portal/speed-tests', wrap(async (req, res) => {
  const s = await portalSession(req);
  if (!s) return res.status(401).json({ error: 'not signed in' });
  const { rows } = await pool.query(
    `select down_mbps, up_mbps, ping_ms, created_at from speed_tests where tenant_id=$1 and subscriber_id=$2 order by created_at desc limit 5`,
    [s.tenant_id, s.subscriber_id]).catch(() => ({ rows: [] }));
  res.json({ tests: rows, planMbps: s.rate_down ? Number(s.rate_down) / 1000 : null });
}));

app.get('/portal/usage', wrap(async (req, res) => {
  const s = await portalSession(req);
  if (!s) return res.status(401).json({ error: 'not signed in' });

  const { rows } = await pool.query(
    `select date(started_at) as day,
            sum(coalesce(bytes_in,0) + coalesce(bytes_out,0)) as bytes
       from sessions
      where tenant_id=$1 and subscriber_id=$2
        and started_at >= now() - interval '30 days'
      group by date(started_at)
      order by day`, [s.tenant_id, s.subscriber_id]);

  res.json(rows.map((r) => ({ day: r.day, mb: Math.round(Number(r.bytes) / (1024 * 1024)) })));
}));

/**
 * Self-service STK: a signed-in customer pushes their own M-Pesa prompt
 * instead of copying the paybill and their account number by hand into the
 * M-Pesa menu — the same gateway and account reference the admin's "Send
 * STK" button already uses, scoped so a customer can only ever pay their
 * own account. Daraja only: this is the PPPoE portal, and KopoKopo is
 * hotspot-only by the same schema constraint that keeps it off every other
 * PPPoE path.
 */
/**
 * STK push for a subscriber, routed through the tenant's own Daraja paybill
 * as normal — or, for a tenant with platform_collect_enabled (no gateway of
 * their own), through the platform owner's own paybill instead, exactly
 * the way the platform SMS-credit purchase already borrows the owner's
 * Daraja config for a different tenant's request. The account reference
 * carries the tenant's subdomain so a walk-in paybill payment (the /confirm
 * webhook, not this push) can also find its way back to the right tenant.
 *
 * stk_requests.tenant_id is whichever tenant's credentials actually placed
 * the call — required, since that is whose webhook this becomes — while
 * purpose.tenant_id is who the money is actually for. handleStkResult
 * reads purpose to decide which one applies.
 */
/** The router's own say on where its customers pay: 'default' | 'platform' | 'own' (routers.collection_mode). */
async function routerCollection(tenantId, routerId) {
  if (!routerId) return 'default';
  const { rows: [r] } = await pool.query('select collection_mode from routers where id=$1 and tenant_id=$2', [routerId, tenantId]);
  return r?.collection_mode ?? 'default';
}

/**
 * Does this payment go through the platform's paybill? A router set to 'platform' always does (when the tenant has
 * platform collection on), one set to 'own' never does, and 'default' keeps the long-standing rule: the platform
 * only steps in for a tenant with no gateway of their own.
 */
const viaPlatform = (mode, platformOn, hasOwnGateway) =>
  (mode === 'platform' ? !!platformOn : mode === 'own' ? false : (!hasOwnGateway && !!platformOn));

/**
 * Direct settlement ("piggyback"): the platform's own Daraja app sends the STK push, so the customer sees the platform's
 * name, but PartyB is the ISP's own till, paybill or bank account — the money settles there and never touches the
 * platform. Needs Safaricom to have allowed the platform shortcode to push to other numbers, so it stays off until
 * PIGGYBACK_TILL_ENABLED=true. `service` is 'pppoe' or 'hotspot' (hotspot is chosen by Hotspot → Settings instead).
 */
/** The direct-settlement gateway a router's site payment profile points at, if any. */
async function sitePiggyback(tenantId, routerId, connectionType = null) {
  if (!routerId || process.env.PIGGYBACK_TILL_ENABLED !== 'true') return null;
  const { rows: [pb] } = await pool.query(
    `select tpc.shortcode, tpc.credentials, tpc.enabled_pppoe
       from site_profiles sp join tenant_payment_config tpc on tpc.id = sp.payment_config_id
      where sp.router_id=$1 and sp.tenant_id=$2 and tpc.provider='piggyback_till'
        and (sp.connection_type is null or sp.connection_type = $3)
      order by (sp.connection_type is not null) desc, sp.site limit 1`, [routerId, tenantId, connGroup(connectionType)]);
  return pb ?? null;
}
async function piggybackFor(tenantId, service, routerId = null, connectionType = null) {
  if (process.env.PIGGYBACK_TILL_ENABLED !== 'true') return null;
  // A site payment profile that points a router at a direct-settlement gateway wins over the tenant's default one.
  const site = await sitePiggyback(tenantId, routerId, connectionType);
  if (site) return site;
  const { rows: [pb] } = await pool.query(
    "select shortcode, credentials, enabled_pppoe from tenant_payment_config where tenant_id=$1 and provider='piggyback_till' and scope='tenant' order by is_default desc, id limit 1",
    [tenantId]);
  if (!pb) return null;
  if (service === 'pppoe' && !pb.enabled_pppoe) return null;
  return pb;
}
const piggybackDest = (pb) => {
  const c = pb.credentials ?? {};
  const type = ['till', 'paybill', 'bank'].includes(c.dest_type) ? c.dest_type : 'till';
  return { type, number: String(pb.shortcode).trim(), account: type === 'till' ? null : (String(c.account ?? '').trim() || null) };
};

async function stkPushForSubscriber(tenantId, { phone, amount, accountCode, description, purpose, routerId }) {
  // A tenant outside Kenya (or one that chose it) takes payments through MTN MoMo, Airtel Money, Vodacom M-Pesa, Pesapal, Flutterwave, Paystack, AzamPay, Yo!…
  const africaGw = await findAfricaGateway(tenantId, 'pppoe');
  if (africaGw) {
    const out = await africaStk(tenantId, africaGw, { phone, amount: Number(amount), accountRef: accountCode, description, purpose });
    return { checkoutId: out.checkoutId, redirectUrl: out.redirectUrl, note: out.note };
  }
  const { rows: [t] } = await pool.query(
    'select subdomain, platform_collect_enabled, settlement_commission_pct from tenants where id=$1', [tenantId]);

  /**
   * Platform-collect used to take over unconditionally the moment it was
   * enabled, even for a tenant who also had their own working Daraja paybill
   * — the platform paid itself first on every PPPoE payment regardless.
   * Matches hotspot's behaviour now: only a fallback for a tenant with no
   * gateway of their own, same as /hotspot/buy already does.
   */
  const { config } = await import('./db.js');
  const ownDaraja = await config(tenantId, 'daraja');

  const connType = purpose?.subscriber_id
    ? (await pool.query('select connection_type from subscribers where id=$1 and tenant_id=$2', [purpose.subscriber_id, tenantId]).catch(() => ({ rows: [] }))).rows[0]?.connection_type ?? null
    : null;
  const pb = await piggybackFor(tenantId, 'pppoe', routerId, connType);
  if (viaPlatform(await routerCollection(tenantId, routerId), t?.platform_collect_enabled, !!(ownDaraja || pb))) {
    const { rows: [owner] } = await pool.query(
      "select tenant_id from staff where is_super_admin and tenant_id is not null limit 1");
    if (!owner) throw Object.assign(new Error('Platform collection is not set up yet — ask the platform owner.'), { status: 503 });

    const data = await mpesa.stkPush(owner.tenant_id, {
      phone, amount, accountRef: `${t.subdomain}-${accountCode}`.slice(0, 20), description,
      platformCollect: true,
    });
    const checkoutId = data?.CheckoutRequestID ?? null;
    if (checkoutId) {
      await pool.query(
        `insert into stk_requests (tenant_id, provider, checkout_id, phone, amount, purpose)
         values ($1,'daraja',$2,$3,$4,$5)
         on conflict (tenant_id, provider, checkout_id) do nothing`,
        [owner.tenant_id, checkoutId, phone, amount,
         { type: 'platform_collect', tenant_id: tenantId, commissionPct: Number(t.settlement_commission_pct ?? 5), ...purpose }]);
    }
    return { checkoutId };
  }

  if (pb && !ownDaraja) {
    const { rows: [owner] } = await pool.query(
      "select tenant_id from staff where is_super_admin and tenant_id is not null limit 1");
    if (!owner) throw Object.assign(new Error('The platform Daraja app is not set up yet — ask the platform owner.'), { status: 503 });
    const r = await mpesa.stkPush(owner.tenant_id, { phone, amount, accountRef: accountCode, description, dest: piggybackDest(pb) });
    const id = r?.CheckoutRequestID ?? null;
    if (!id) throw Object.assign(new Error(r?.errorMessage ?? r?.ResponseDescription ?? 'The payment gateway did not respond'), { status: 502 });
    // Recorded under the real tenant: the money never reaches the platform, so there is no settlement or commission.
    await pool.query(
      `insert into stk_requests (tenant_id, provider, checkout_id, phone, amount, purpose)
       values ($1,'daraja',$2,$3,$4,$5)
       on conflict (tenant_id, provider, checkout_id) do nothing`,
      [tenantId, id, phone, amount, purpose]);
    return { checkoutId: id };
  }

  const data = await mpesa.stkPush(tenantId, { phone, amount, accountRef: accountCode, description, routerId, connectionType: connType });
  const checkoutId = data?.CheckoutRequestID ?? null;
  if (checkoutId) {
    await pool.query(
      `insert into stk_requests (tenant_id, provider, checkout_id, phone, amount, purpose)
       values ($1,'daraja',$2,$3,$4,$5)
       on conflict (tenant_id, provider, checkout_id) do nothing`,
      [tenantId, checkoutId, phone, amount, purpose]);
  }
  return { checkoutId };
}

app.post('/portal/pay', stkLimiter, wrap(async (req, res) => {
  const s = await portalSession(req);
  if (!s) return res.status(401).json({ error: 'not signed in' });

  const { rows: [sub] } = await pool.query(
    `select sub.name, sub.phone, sub.account_code, sub.router_id, coalesce(sub.custom_price, p.price) as plan_price
       from subscribers sub left join plans p on p.id = sub.plan_id
      where sub.id=$1 and sub.tenant_id=$2`, [s.subscriber_id, s.tenant_id]);
  if (!sub) return res.status(404).json({ error: 'not found' });

  // 07xx, +2547xx and 2547xx all arrive; Daraja wants the last form.
  let phone = String(req.body?.phone ?? sub.phone ?? '').trim();
  phone = await msisdnFor(s.tenant_id, phone);
  if (!phone) {
    return res.status(400).json({ error: await badNumberMessage(s.tenant_id) });
  }

  // Defaults to the plan price, but a customer can name their own amount —
  // paying ahead, topping up a partial balance, or clearing more than one
  // cycle at once. Capped generously just to catch a typo (an extra zero)
  // before it becomes an STK prompt for someone's life savings.
  const amount = req.body?.amount != null ? Number(req.body.amount) : Number(sub.plan_price);
  if (!(amount > 0) || amount > 1_000_000) {
    return res.status(400).json({ error: 'Enter a valid amount to pay.' });
  }

  try {
    // Daraja's STK result callback (handleStkResult) looks this row up by
    // checkout_id to know who to credit and how much — without it, a
    // customer's own renewal payment could only ever be applied by the
    // separate C2B confirmation matching their account number, and
    // /portal/status/:checkoutId (what the page polls) had nothing to read
    // back, sitting on "check your phone" even after Safaricom answered.
    const { checkoutId } = await stkPushForSubscriber(s.tenant_id, {
      phone, amount, accountCode: sub.account_code, description: `${sub.name} — ${sub.account_code}`,
      purpose: { subscriber_id: s.subscriber_id }, routerId: sub.router_id,
    });
    res.json({ phone, amount, checkoutId });
  } catch (e) {
    res.status(e.status ?? 502).json({ error: e.response?.data?.errorMessage ?? e.message });
  }
}));

/**
 * Pay a specific invoice rather than "renew now" — the two differ when a
 * customer has more than one open invoice (a top-up alongside their normal
 * renewal, say) and wants to settle a particular one rather than whichever
 * settleSubscriber would otherwise pick (earliest due).
 */
app.post('/portal/pay-invoice', stkLimiter, wrap(async (req, res) => {
  const s = await portalSession(req);
  if (!s) return res.status(401).json({ error: 'not signed in' });

  const number = String(req.body?.invoiceNumber ?? '').trim();
  const { rows: [inv] } = await pool.query(
    `select id, number, amount, paid from invoices
      where tenant_id=$1 and subscriber_id=$2 and number=$3 and status in ('open','partial')`,
    [s.tenant_id, s.subscriber_id, number]);
  if (!inv) return res.status(404).json({ error: 'That invoice was not found, or is already settled.' });

  const owed = Number(inv.amount) - Number(inv.paid);
  // Same "let them name it" reasoning as /portal/pay — a partial payment
  // toward this invoice is legitimate, not just paying it off in full.
  const amount = req.body?.amount != null ? Number(req.body.amount) : owed;
  if (!(amount > 0) || amount > 1_000_000) {
    return res.status(400).json({ error: 'Enter a valid amount to pay.' });
  }

  let phone = String(req.body?.phone ?? s.phone ?? '').trim();
  phone = await msisdnFor(s.tenant_id, phone);
  if (!phone) {
    return res.status(400).json({ error: await badNumberMessage(s.tenant_id) });
  }

  try {
    // invoice_id: settleSubscriber applies to this exact invoice when
    // present, rather than falling back to "earliest open".
    const { checkoutId } = await stkPushForSubscriber(s.tenant_id, {
      phone, amount, accountCode: s.account_code, description: `Invoice ${inv.number}`,
      purpose: { subscriber_id: s.subscriber_id, invoice_id: inv.id }, routerId: s.router_id,
    });
    res.json({ phone, amount, checkoutId });
  } catch (e) {
    res.status(e.status ?? 502).json({ error: e.response?.data?.errorMessage ?? e.message });
  }
}));

/** Raise a support request from the portal, which the Tickets screen picks up. */
app.post('/portal/support', wrap(async (req, res) => {
  const s = await portalSession(req);
  if (!s) return res.status(401).json({ error: 'not signed in' });
  const subject = String(req.body?.subject ?? '').trim();
  if (!subject) return res.status(400).json({ error: 'Say what the problem is.' });
  // Optional — the portal's own form used to be a bare window.prompt() with
  // room for a subject line only, so a customer had nowhere to actually
  // describe the problem beyond a few words. A subject alone still works.
  const body = String(req.body?.body ?? '').trim().slice(0, 2000);

  const { rows: [t] } = await pool.query(
    `insert into tickets (tenant_id, number, subject, subscriber_id, priority, source)
     values ($1, 'TK-' || substr(gen_random_uuid()::text,1,6), $2, $3, 'medium', 'portal')
     returning id, number`, [s.tenant_id, subject, s.subscriber_id]);
  if (body) {
    // internal=false: this is the customer's own account of the problem,
    // meant to be seen (Tickets screen already shows non-internal notes),
    // not a private staff-only note about them.
    await pool.query(
      `insert into ticket_notes (tenant_id, ticket_id, author, body, internal)
       values ($1,$2,$3,$4,false)`,
      [s.tenant_id, t.id, s.name ?? 'Customer', body]);
  }
  // The assistant's first look: urgent wording raises the priority, and a note with the account, payment and line state saves the technician asking.
  (await import('./chatbot.js')).triageTicket(s.tenant_id, t.id, s.subscriber_id, `${subject} ${body ?? ''}`).catch((e) => console.error('ticket triage:', e.message));
  res.json({ ok: true, ticket: t.number });
}));

/** PPPoE plans this subscriber could switch to — active plans on their own service, tenant-scoped. */
app.get('/portal/plans-pppoe', wrap(async (req, res) => {
  const s = await portalSession(req);
  if (!s) return res.status(401).json({ error: 'not signed in' });
  const { rows: [me] } = await pool.query('select category from subscribers where id=$1', [s.subscriber_id]);
  const kind = /^individual/i.test(me?.category ?? '') ? 'ftth' : /^business/i.test(me?.category ?? '') ? 'fttb' : '';
  const { rows } = await pool.query(
    `select id, title, price, rate_down, rate_up from plans p
      where tenant_id=$1 and service='pppoe' and active and (p.audience = 'all' or $3 = '' or p.audience = $3)
        and (not exists (select 1 from plan_sites ps where ps.plan_id = p.id)
             or exists (select 1 from plan_sites ps where ps.plan_id = p.id and ps.router_id = $2))
      order by price`, [s.tenant_id, s.router_id, kind]);
  res.json(rows);
}));

/**
 * A plan switch is never applied here directly — proration, whether it
 * takes effect now or at the next renewal, and confirming the customer
 * actually intended a downgrade are all staff judgment calls this route has
 * no way to make safely on its own. What it can do safely is turn "call and
 * ask them to change my plan" into a ticket staff can act on immediately,
 * with exactly which plan and which subscriber already attached — reusing
 * the same tickets/ticket_notes tables and screen the ordinary "report a
 * problem" flow does, rather than a parallel approval system nothing else
 * knows how to show.
 */
app.post('/portal/request-plan-change', wrap(async (req, res) => {
  const s = await portalSession(req);
  if (!s) return res.status(401).json({ error: 'not signed in' });
  const planId = String(req.body?.planId ?? '');

  const { rows: [plan] } = await pool.query(
    `select p.id, p.title, p.price from plans p
      where p.id=$1 and p.tenant_id=$2 and p.service='pppoe' and p.active
        and (p.audience = 'all' or exists (select 1 from subscribers b where b.id=$3
              and ((p.audience = 'ftth' and coalesce(b.category,'') !~* '^business') or (p.audience = 'fttb' and coalesce(b.category,'') !~* '^individual'))))`,
    [planId, s.tenant_id, s.subscriber_id]);
  if (!plan) return res.status(404).json({ error: 'That plan is not available.' });

  const { rows: [t] } = await pool.query(
    `insert into tickets (tenant_id, number, subject, subscriber_id, priority, source, requested_plan_id)
     values ($1, 'TK-' || substr(gen_random_uuid()::text,1,6),
             $2, $3, 'medium', 'portal', $4)
     returning id, number`,
    [s.tenant_id, `Plan change request: ${s.plan_title ?? 'current plan'} → ${plan.title}`, s.subscriber_id, plan.id]);
  await pool.query(
    `insert into ticket_notes (tenant_id, ticket_id, author, body, internal)
     values ($1,$2,$3,$4,false)`,
    [s.tenant_id, t.id, s.name ?? 'Customer',
     `Requested switch to ${plan.title} (KES ${plan.price}). Current: ${s.plan_title ?? 'none'}.`]);
  res.json({ ok: true, ticket: t.number });
}));

// ── captive portal ────────────────────────────────
app.get('/portal/plans', async (req, res) => {
  // ?router optional and best-effort, same as /hotspot/login's — a caller
  // that doesn't know its site only ever sees bundles shared across all of them.
  const routerId = req.query.router && req.query.router !== '1' ? String(req.query.router) : null;
  const { rows } = await pool.query(
    `select id, title, price, duration_min, devices, rate_down, data_cap_mb from plans p
      where tenant_id=$1 and service='hotspot' and active and visible
        and (not exists (select 1 from plan_sites ps where ps.plan_id = p.id)
             or exists (select 1 from plan_sites ps where ps.plan_id = p.id and ps.router_id = $2))
      order by price`,
    [req.tenant.id, routerId]);
  res.json(rows);
});

/** Hotspot purchase. Channel comes from hotspot_settings.payment_method; fallbacks below. */
app.post('/portal/buy', stkLimiter, async (req, res) => {
  const { planId, phone, mac } = req.body;
  const { rows: [hs] } = await pool.query('select payment_method from hotspot_settings where tenant_id=$1', [req.tenant.id]);
  const method = req.body.method ?? hs?.payment_method ?? 'kopokopo';
  try {
    if (method === 'kopokopo') {
      const id = await kk.stkPush(req.tenant.id, { phone, amount: await price(planId), planId, mac, service: 'hotspot' });
      return res.json({ status: 'pending', checkoutId: id });
    }
    const r = await mpesa.stkPush(req.tenant.id, { phone, amount: await price(planId), accountRef: 'HOTSPOT' });
    res.json({ status: 'pending', checkoutId: r.CheckoutRequestID });
  } catch (e) {
    res.status(502).json({ status: 'fallback', till: await till(req.tenant.id), error: gatewayErrorMessage(e, 'portal/buy') });
  }
});

app.get('/portal/status/:checkoutId', async (req, res) => {
  // Same fix as /hotspot/buy/:checkoutId above: stkPushForSubscriber's
  // platform-collect path inserts this row under the platform owner's own
  // tenant_id, not this customer's — only purpose.tenant_id says who it was
  // actually for. Scoping strictly to tenant_id meant a platform-collect
  // customer's own portal could never find their own payment.
  const { rows: [r] } = await pool.query(
    `select status, result_desc from stk_requests
      where checkout_id=$2 and (tenant_id=$1 or purpose->>'tenant_id'=$1::text)`,
    [req.tenant.id, req.params.checkoutId]);
  res.json(r ?? { status: 'unknown' });
});

/** Customer typed an M-Pesa code after paying a no-API till. */
app.post('/portal/verify-code', async (req, res) => {
  const { rows: [p] } = await pool.query(
    "select * from payments where tenant_id=$1 and provider_ref=$2", [req.tenant.id, req.body.code]);
  if (!p) return res.status(404).json({ status: 'not_found', grantedMinutes: 20 });
  res.json({ status: p.status });
});

// ── admin ─────────────────────────────────────────
/**
 * Clients, with whether they are actually connected.
 *
 * The list carried only the billing status, so "active" meant "paid up" and
 * said nothing about whether the customer is online — and an expired customer
 * still connected looked identical to one who had gone. Those are different
 * problems: one is a collection call, the other is a line that should have been
 * cut and was not.
 *
 * The address comes from the live session rather than subscribers.static_ip:
 * that field is what we asked for, this is what the router actually gave them,
 * and when they differ the second one is the one that matters.
 */
app.get('/api/subscribers', requirePermission('clients.view'), async (req, res) => {
  const listSql = `
    select s.*,
           (a.framedipaddress is not null or live.username is not null) as online,
           -- The router's own answer first when we have a fresh one: if
           -- accounting is silent, radacct's address is stale by definition.
           coalesce(host(live.address), host(a.framedipaddress)) as current_ip,
           live.username is not null    as online_from_router,
           a.acctstarttime              as session_started,
           -- What this connection has moved so far (as of the router's last accounting update): input is what the customer
           -- sent (their upload), output is what they received (their download).
           a.acctinputoctets            as session_up_bytes,
           a.acctoutputoctets           as session_down_bytes,
           -- Connected on the router but not passing traffic and not answering (see checkOnlineLines in jobs.js); only
           -- trusted while the check is recent.
           case when lh.checked_at > now() - interval '30 minutes' then lh.state end as line_state,
           case when lh.checked_at > now() - interval '30 minutes' then lh.bad_since end as line_bad_since,
           coalesce(a.acctupdatetime, a.acctstarttime, live.seen_at, last.seen) as last_seen,
           -- Per-router override from site_profiles, falling back to the
           -- tenant's default gateway — this used to be picked purely
           -- client-side from the tenant default alone, showing the wrong
           -- paybill for anyone not on the site that default belongs to.
           coalesce(sp.shortcode, tpc.shortcode) as paybill,
           sp.account_prefix as pay_prefix,
           -- Wallet credit is pooled per account_code (account_wallets), not
           -- per subscriber row — a customer with several lines shares one
           -- balance across all of them (settleSubscriber in apply.js).
           -- What a customer actually owes lives on their open/partial
           -- invoices; net_balance is the pooled wallet minus that.
           coalesce(w.balance, 0) as wallet_balance,
           coalesce(w.balance, 0) - coalesce(owed.amount, 0) as net_balance
      from subscribers s
      left join account_wallets w on w.tenant_id = s.tenant_id and w.account_code = s.account_code
      left join line_health lh on lh.tenant_id = s.tenant_id and lh.pppoe_user = s.pppoe_user
      left join lateral (
        select * from site_profiles x where x.router_id = s.router_id and x.tenant_id = s.tenant_id
           and (x.connection_type is null or x.connection_type = case when s.connection_type in ('pmp','ptp') then 'wireless' else s.connection_type end)
         order by (x.connection_type is not null) desc, x.site limit 1
      ) sp on true
      left join lateral (
        -- /api/subscribers is PPPoE-only (see the comment on this route above),
        -- so this always wants the PPPoE-enabled gateway — without the filter
        -- a tenant also running KopoKopo (hotspot-only, schema-enforced) could
        -- have its till outrank Daraja here and show PPPoE customers a paybill
        -- they can't actually pay into.
        select shortcode from tenant_payment_config
         where tenant_id=s.tenant_id and shortcode is not null and enabled_pppoe and scope = 'tenant'
         order by is_default desc nulls last limit 1
      ) tpc on true
      left join lateral (
        -- Only invoices already due count against the balance; one dated in the future is not owed yet.
        select sum(amount - paid) amount from invoices
         where subscriber_id = s.id and status in ('open','partial') and due_date <= current_date
      ) owed on true
      /**
       * The open session — but only if it is still being talked about.
       *
       * A router that loses power, reboots, or has its tunnel cut never sends
       * Accounting-Stop, so the row stays open forever and the customer reads
       * as online permanently. That is worse than showing nothing: an operator
       * chasing an outage sees a screen full of connected customers.
       *
       * Interim updates arrive every five minutes, so fifteen is three missed
       * in a row — long enough not to flicker on one dropped packet, short
       * enough that a dead session is not still "online" an hour later.
       */
      left join lateral (
        select framedipaddress, acctstarttime, acctupdatetime, acctinputoctets, acctoutputoctets
          from radacct
         where username = s.pppoe_user
           and acctstoptime is null
           and coalesce(acctupdatetime, acctstarttime) > now() - interval '15 minutes'
         order by acctstarttime desc limit 1) a on true
      -- Otherwise when they were last seen at all, so "offline since" is
      -- answerable rather than blank.
      left join lateral (
        select max(coalesce(acctstoptime, acctupdatetime)) seen
          from radacct where username = s.pppoe_user) last on true
      /**
       * What the router said when it was last asked.
       *
       * Five minutes, because this is refreshed on demand rather than pushed:
       * an answer older than that is a memory, not a reading, and a customer
       * shown as online on the strength of it is the fault this was added to
       * fix, only slower.
       */
      left join lateral (
        select username, address, seen_at
          from live_sessions
         where tenant_id = s.tenant_id
           and username = s.pppoe_user
           and seen_at > now() - interval '5 minutes') live on true
     where s.tenant_id = $1
     -- No LIMIT. This used to stop at the newest 200 rows — fine for sample
     -- data, silently wrong once a tenant passed 200 subscribers, since
     -- everything downstream (the sidebar count, this whole screen, the Map,
     -- Analytics' own Subscribers stat, the Messaging/Payments client
     -- pickers) treats this response as the complete client list, not a
     -- page of one. Past 200 real subscribers, the oldest ones simply
     -- stopped existing anywhere in the app — not disconnected, just
     -- invisible.
     order by s.created_at desc`;
  // The online-but-no-internet join (line_health) must never blank the whole list: if that table has not been created yet
  // on this server, run the same query without it.
  let rows;
  try {
    ({ rows } = await pool.query(listSql, [req.tenant.id]));
  } catch (e) {
    if (e.code !== '42P01' || !/line_health/.test(String(e.message))) throw e;
    const plain = listSql
      .replace(/ *case when lh\.checked_at[\s\S]*?as line_bad_since,\n/, '')
      .replace(/ *left join line_health lh[^\n]*\n/, '');
    ({ rows } = await pool.query(plain, [req.tenant.id]));
  }
  res.json(rows);
});

/**
 * Ask every reachable router who is connected, and record the answers.
 *
 * On demand rather than on a timer. Opening an API session to every router on a
 * schedule is a standing cost on hardware that is often a small home board on a
 * domestic line, and the question is only interesting when somebody is looking
 * at the screen.
 *
 * Routers are polled together and a failure on one is just that one: a site
 * whose tunnel is down must not stop the others from being counted, which is
 * precisely the situation this exists for.
 */
/**
 * "I'm here" — called from the app shell on the same visible-tab timer that
 * already refreshes the store, so staff.last_seen reflects genuine recent
 * activity rather than only the moment someone logged in (which is when it
 * was last written before this existed, sometimes hours before). This is
 * what /chat/start checks to decide whether anyone is actually around to
 * answer a new chat, versus just having a session cookie that hasn't
 * expired yet.
 */
app.post('/api/presence/heartbeat', wrap(async (req, res) => {
  if (req.session?.staff_id) {
    await pool.query('update staff set last_seen=now() where id=$1', [req.session.staff_id]);
  }
  res.json({ ok: true });
}));

app.post('/api/presence/refresh', wrap(async (req, res) => {
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  const { withTenant } = await import('./db.js');
  const { startVoucherClock } = await import('./radius.js');

  // Same one-liner /hotspot/voucher-status runs, so an operator checking who
  // is online sees accurate status too, not whatever jobs.js's 5-minute
  // sweep last left behind.
  await pool.query(
    "update vouchers set status='expired' where tenant_id=$1 and status='in_use' and expires_at < now()",
    [req.tenant.id]);

  const { rows: routers } = await pool.query(
    `select id, name, host, api_port, service_user, service_password_enc
       from routers where tenant_id=$1`, [req.tenant.id]);

  const reachable = routers.filter((r) => r.service_user && r.service_password_enc);
  const results = await Promise.allSettled(reachable.map(async (r) => {
    const password = secrets.decrypt(r.service_password_enc);
    if (!password) throw new Error('no stored password');
    const conn = await ros.connect({
      host: String(r.host).split('/')[0],
      port: r.api_port ?? 8728,
      user: r.service_user,
      password,
      timeoutSec: 8,
    });
    try {
      return { router: r, sessions: await ros.activeSessions(conn) };
    } finally {
      ros.close(conn);
    }
  }));

  // A set, not a running total: RouterOS can report the same username in
  // more than one active-session row (a stale entry lingering alongside a
  // fresh one is a real thing it does, not hypothetical), and live_sessions
  // itself dedupes on (tenant_id, username) — so a plain per-row counter
  // told an operator "2 connected" for one guest who reconnected once.
  const seenUsers = new Set();
  const unreachable = [];
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.status !== 'fulfilled') {
      unreachable.push(reachable[i].name);
      continue;
    }
    for (const sess of r.value.sessions) {
      await pool.query(
        `insert into live_sessions (tenant_id, router_id, username, address, service, seen_at)
              values ($1,$2,$3,$4::inet,$5, now())
         on conflict (tenant_id, username) do update
            set router_id = excluded.router_id, address = excluded.address,
                service = excluded.service, seen_at = now()`,
        [req.tenant.id, r.value.router.id, sess.username, sess.address, sess.service]);
      seenUsers.add(sess.username);

      /**
       * A hotspot username on the router is the voucher code, and seeing it
       * active is proof the guest is actually online — the same fact
       * /radius/post-auth exists to report, but observed directly rather
       * than depending on FreeRADIUS's post-auth section actually calling
       * out to us (it currently does not: the site config only stashes the
       * username into a control attribute and never invokes exec or rest,
       * so voucher_expiry='login' vouchers stayed 'unused' forever no
       * matter how long a guest was connected). This is a second, more
       * reliable path to the same state change, not a replacement for
       * fixing that config — but it works today without touching a system
       * that authenticates every currently-connected customer.
       */
      if (sess.service === 'hotspot') {
        await withTenant(req.tenant.id, (c) => startVoucherClock(c, req.tenant.id, sess.username));
      }
    }
  }

  // Old rows go rather than linger: a stale row here would claim somebody is
  // online on the strength of a reading taken hours ago.
  await pool.query(
    "delete from live_sessions where tenant_id=$1 and seen_at < now() - interval '30 minutes'",
    [req.tenant.id]);

  // And the same lists written into the system's sessions: address, router, and anyone the router no longer lists.
  const { syncOnlineCustomers } = await import('./presence-sync.js');
  const sync = await syncOnlineCustomers(req.tenant.id, { relocate: true }).catch((e) => ({ error: e.message }));

  res.json({
    online: seenUsers.size,
    asked: reachable.length,
    unreachable,
    noCredentials: routers.length - reachable.length,
    added: sync.added ?? 0,
    closed: sync.closed ?? 0,
    moved: sync.moved ?? 0,
    unknown: sync.unknown ?? 0,
  });
}));

/**
 * Who is on the hotspot right now — the Hotspot screen's "online" list,
 * which previously did not exist even though the router-polling machinery
 * behind it (activeSessions/live_sessions) already did. Voucher code is
 * the RADIUS username for a hotspot session, so it is the join key back to
 * who actually bought it.
 */
app.get('/api/hotspot/online', requirePermission('hotspot.view'), wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select l.username as code, l.address, l.router_id, r.name as router_name, l.seen_at,
            v.phone, v.status as voucher_status, p.title as plan_title
       from live_sessions l
       left join routers r on r.id = l.router_id
       left join vouchers v on v.tenant_id = l.tenant_id and v.code = l.username
       left join plans p on p.id = v.plan_id
      where l.tenant_id = $1 and l.service = 'hotspot'
      order by l.seen_at desc`, [req.tenant.id]);
  res.json(rows);
}));

app.get('/api/payments/unmatched', requirePermission('payments.view'), wrap(async (req, res) => {
  const { rows } = await pool.query(
    "select * from payments where tenant_id=$1 and status='unmatched' order by received_at desc", [req.tenant.id]);
  res.json(rows);
}));

/** Try the automatic matching again for the unmatched payments (all, or the ids given). */
app.post('/api/payments/rematch', requirePermission('payments.apply'), wrap(async (req, res) => {
  const { rematchUnmatched } = await import('./payments/apply.js');
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter((x) => typeof x === 'string').slice(0, 500) : null;
  res.json(await rematchUnmatched(req.tenant.id, ids));
}));

/** Apply several unmatched payments to one customer. */
app.post('/api/payments/batch-match', requirePermission('payments.apply'), wrap(async (req, res) => {
  const { batchMatch } = await import('./payments/apply.js');
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter((x) => typeof x === 'string').slice(0, 200) : [];
  if (!ids.length || !req.body?.subscriberId) return res.status(400).json({ error: 'Choose the payments and the customer.' });
  res.json(await batchMatch(req.tenant.id, ids, req.body.subscriberId));
}));

/** Cashier resolves an unmatched payment by pointing it at the right customer. */
app.post('/api/payments/:id/match', requirePermission('payments.apply'), wrap(async (req, res) => {
  const { subscriberId } = req.body;
  const { applyMatched } = await import('./payments/apply.js');
  res.json(await applyMatched(req.tenant.id, req.params.id, subscriberId));
}));

// ── hotspot settings (Hotspot -> Settings) ─────────
app.get('/api/hotspot/settings', requirePermission('hotspot.view'), async (req, res) => {
  const { rows: [s] } = await pool.query('select * from hotspot_settings where tenant_id=$1', [req.tenant.id]);
  res.json(s ?? {});
});

/**
 * Domains documented, repeatedly, as abused to bypass a captive portal for
 * free — generic hosting/CDN platforms where anyone can stand up a page or
 * a redirect under the same domain a walled garden trusts, or public tools
 * (Google Translate, Google Docs viewer) that already act as an open
 * fetch-and-relay proxy for arbitrary URLs. An operator adding
 * "*.example.com" here is trusting every tenant of that platform, not just
 * their own payment gateway — the walled garden matches by host, and has no
 * way to tell "the page we meant" from "a stranger's page on the same
 * domain."
 */
const RISKY_WALLED_GARDEN_HOSTS = [
  'amazonaws.com', 'cloudfront.net', 'googleusercontent.com', 'appspot.com',
  'herokuapp.com', 'workers.dev', 'pages.dev', 'github.io', 'githubusercontent.com',
  'firebaseapp.com', 'web.app', 'azurewebsites.net', 'ngrok.io', 'ngrok-free.app',
  'ngrok.app', 'vercel.app', 'netlify.app', 'translate.google.com', 'translate.googleapis.com',
  'docs.google.com', 'drive.google.com', 'cdn.jsdelivr.net', 'raw.githubusercontent.com',
];

/**
 * A soft check, not a hard block — a tenant might have a real, narrow reason
 * to allow one of these, and refusing outright would be guessing at intent
 * this endpoint has no way to actually know. Surfaced back to the caller as
 * `warnings` so Settings can show it without the save itself failing.
 */
function walledGardenWarnings(hosts) {
  const warnings = [];
  for (const raw of hosts ?? []) {
    const host = String(raw).trim().toLowerCase();
    if (!host) continue;
    const bare = host.replace(/^\*\./, '');
    if (!bare.includes('.') || bare === '*') {
      warnings.push(`"${raw}" is too broad — this would allow almost anything, not just your payment gateway.`);
      continue;
    }
    if (RISKY_WALLED_GARDEN_HOSTS.some((r) => bare === r || bare.endsWith(`.${r}`))) {
      warnings.push(`"${raw}" is a shared hosting/CDN or open-relay domain — anyone can put a page there, `
        + 'not just you, which is a documented way a captive portal gets bypassed for free. Only add it if you '
        + 'specifically need it, and prefer the narrowest hostname that actually works.');
    }
  }
  return warnings;
}

/**
 * Re-fetch the login page onto every already-configured hotspot router for
 * this tenant, so a landing-page edit or a bundle price/visibility change
 * shows up on the captive portal right away instead of only at the next
 * manual Configure.
 *
 * Deliberately only the login-page fetch, not the full Configure push
 * (bridge, RADIUS, DNS proxy, NAT) — those touch live network state and
 * have no business re-running just because someone edited a banner.
 * Fire-and-forget: called without awaiting, catches its own errors, and a
 * router that is offline or has never been Configured (no stored service
 * account yet) is silently skipped rather than surfaced as a failure — the
 * request that triggered this must never wait on or fail because of it.
 */
async function repushHotspotLoginPage(tenantId) {
  try {
    const ros = await import('./routeros.js');
    const secrets = await import('./secrets.js');
    const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();

    const { rows: [t] } = await pool.query('select subdomain from tenants where id=$1', [tenantId]);
    if (!t?.subdomain) return;
    const portal = `${t.subdomain}.${root}`;

    const { rows: routers } = await pool.query(
      `select id, host, api_port, service_user, service_password_enc from routers
        where tenant_id=$1 and role in ('hotspot','both') and service_user is not null`,
      [tenantId]);

    for (const r of routers) {
      const url = `https://${portal}/hotspot/login.html?router=${r.id}`;
      let conn;
      try {
        const unreachable = await loginPageReachable(url);
        if (unreachable) throw new Error(unreachable);
        const password = secrets.decrypt(r.service_password_enc);
        conn = await ros.connect({
          host: String(r.host).split('/')[0], port: r.api_port ?? 8728,
          user: r.service_user, password, timeoutSec: 15,
        });
        const page = await ros.pushHotspotPage(conn, { url });
        console.log('auto-repush login page', r.id, '→ ok:', page.path, `${page.bytes} bytes`);
      } catch (e) {
        console.error('auto-repush login page', r.id, '→ failed:', e.message);
      } finally {
        if (conn) try { ros.close(conn); } catch { /* already gone */ }
      }
    }
  } catch (e) {
    console.error('repushHotspotLoginPage', tenantId, '→', e.message);
  }
}

/**
 * The full hotspot push (runHotspotPush, defined further down — bridge,
 * RADIUS, hotspot server/DHCP/pool, NAT, DNS proxy, walled garden, login
 * page, anti-sharing), automatically, to every already-Configured hotspot
 * router — for hotspot_settings fields runHotspotPush actually reads
 * (multi_device, idle_timeout_sec, bind_mac, hotspot_network, walled_garden,
 * template, banner text), not just the login page repushHotspotLoginPage
 * above covers. Supersedes that call for this one trigger: every step here
 * is documented as idempotent and safe to re-run (the same property that
 * already makes pressing "Configure hotspot" twice safe), and includes
 * pushing the login page itself as one of its own steps.
 *
 * A router with no stored service account (never Configured — nothing to
 * push to yet) is silently skipped, same reasoning as everywhere else this
 * pattern is used; a genuine failure is logged but never surfaces to
 * whichever request triggered the save, which must never wait on or fail
 * because of this.
 */
async function repushHotspotConfigToAllRouters(tenantId) {
  try {
    const { rows: routers } = await pool.query(
      `select id, name from routers
        where tenant_id=$1 and role in ('hotspot','both') and service_user is not null`,
      [tenantId]);
    for (const r of routers) {
      const result = await runHotspotPush(tenantId, r.id, {});
      if (result.needsAdmin) continue; // never Configured — nothing to do unattended
      if (!result.ok) console.error('auto-repush hotspot config', r.name, r.id, '→ failed:', result.error);
      else console.log('auto-repush hotspot config', r.name, r.id, '→ ok:', result.applied.join('; '));
    }
  } catch (e) {
    console.error('repushHotspotConfigToAllRouters', tenantId, '→', e.message);
  }
}

app.put('/api/hotspot/settings', requirePermission('hotspot.edit'), async (req, res) => {
  const f = req.body;
  // A new payment method must be one offered in this ISP's country (one already saved is left alone).
  if (f.payment_method) {
    try {
      const { rows: [cur] } = await pool.query('select payment_method from hotspot_settings where tenant_id=$1', [req.tenant.id]);
      const country = await tenantCountry(req.tenant.id);
      const gw = HOTSPOT_METHOD_GATEWAY[f.payment_method] ?? f.payment_method;
      if (f.payment_method !== cur?.payment_method && !gatewaysFor(country).includes(gw))
        return res.status(400).json({ error: `${AFRICA_GATEWAY_NAMES[gw] ?? gw} is not offered in ${COUNTRIES[country]?.name ?? country}.` });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }
  const warnings = Array.isArray(f.walled_garden) ? walledGardenWarnings(f.walled_garden) : [];
  // The only host a guest's browser ever needs pre-auth is this tenant's own
  // portal — the login page, its status polling, and the STK-push prompt it
  // shows. M-Pesa itself never needs a walled-garden entry: Daraja is called
  // from our backend, not the guest's browser, and the actual approval
  // happens over the phone's own SIM/USSD channel outside this network
  // entirely, so a Safaricom domain here was never doing anything.
  const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();
  const defaultWalledGarden = req.tenant.subdomain ? [`${req.tenant.subdomain}.${root}`] : [];
  const { rows: [s] } = await pool.query(`
    insert into hotspot_settings (tenant_id, ssid, redirect_url, trial_minutes, idle_timeout_sec, bind_mac,
      payment_method, voucher_expiry, code_type, code_length, sms_voucher, auto_login, multi_device,
      template, banner_headline, banner_subtext, walled_garden, hotspot_network, ad_text, banner_url)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
            coalesce($17, $19::text[]),
            coalesce($18, '10.5.50.0/24'),
            $20, $21)
    on conflict (tenant_id) do update set
      ssid=excluded.ssid, redirect_url=excluded.redirect_url, trial_minutes=excluded.trial_minutes,
      idle_timeout_sec=excluded.idle_timeout_sec, bind_mac=excluded.bind_mac,
      payment_method=excluded.payment_method, voucher_expiry=excluded.voucher_expiry,
      code_type=excluded.code_type, code_length=excluded.code_length, sms_voucher=excluded.sms_voucher,
      auto_login=excluded.auto_login, multi_device=excluded.multi_device, template=excluded.template,
      banner_headline=excluded.banner_headline, banner_subtext=excluded.banner_subtext,
      ad_text=excluded.ad_text, banner_url=excluded.banner_url,
      -- Only when the caller actually sent them. Every other screen that saves
      -- these settings posts the whole form back without these two fields, and
      -- excluded.* would quietly wipe the walled garden each time.
      walled_garden=coalesce($17, hotspot_settings.walled_garden),
      hotspot_network=coalesce($18, hotspot_settings.hotspot_network)
    returning *`,
    [req.tenant.id, f.ssid, f.redirect_url, f.trial_minutes, f.idle_timeout_sec, f.bind_mac,
     f.payment_method, f.voucher_expiry, f.code_type, f.code_length, f.sms_voucher, f.auto_login,
     f.multi_device, f.template, f.banner_headline, f.banner_subtext,
     Array.isArray(f.walled_garden) ? f.walled_garden : null,
     f.hotspot_network ?? null, defaultWalledGarden, f.ad_text ?? null, f.banner_url ?? null]);
  repushHotspotConfigToAllRouters(req.tenant.id);
  res.json({ ...s, warnings });
});

/**
 * Just the one field, from the Vouchers screen's own toggle — not folded
 * into the big PUT above, which every other caller already posts the whole
 * settings form back to. Vouchers has never had that form and should not
 * need to fetch and resend fifteen unrelated fields to flip one switch.
 */
/** Where the voucher-code box sits on the login page (top or bottom), from Portal design. Pushes the page to the routers. */
app.patch('/api/hotspot/settings/login-position', requirePermission('hotspot.edit'), wrap(async (req, res) => {
  const position = req.body?.position === 'bottom' ? 'bottom' : 'top';
  const { rows: [s] } = await pool.query(
    `insert into hotspot_settings (tenant_id, login_position) values ($1,$2)
     on conflict (tenant_id) do update set login_position=excluded.login_position
     returning login_position`,
    [req.tenant.id, position]);
  repushHotspotLoginPage(req.tenant.id);
  res.json(s);
}));

app.patch('/api/hotspot/settings/auto-purge', requirePermission('hotspot.edit'), wrap(async (req, res) => {
  const { rows: [s] } = await pool.query(
    `insert into hotspot_settings (tenant_id, auto_purge_vouchers) values ($1,$2)
     on conflict (tenant_id) do update set auto_purge_vouchers=excluded.auto_purge_vouchers
     returning auto_purge_vouchers`,
    [req.tenant.id, !!req.body?.enabled]);
  res.json(s);
}));

/**
 * How long a bought code that nobody has used stays valid — see
 * expireUnusedVouchers in jobs.js. Its own route for the same reason as
 * auto-purge above: the big PUT overwrites every column it lists, so a
 * caller that does not send these would quietly reset them.
 */
app.patch('/api/hotspot/settings/unused-expiry', requirePermission('hotspot.edit'), wrap(async (req, res) => {
  const days = (v) => {
    if (v == null || v === '') return null;
    const x = Math.round(Number(v));
    return Number.isFinite(x) && x >= 1 && x <= 365 ? x : NaN;
  };
  const normal = days(req.body?.days);
  const short = days(req.body?.shortDays);
  if (Number.isNaN(normal) || Number.isNaN(short)) {
    return res.status(400).json({ error: 'Days must be a whole number between 1 and 365, or blank for never.' });
  }
  const { rows: [r] } = await pool.query(
    `insert into hotspot_settings (tenant_id, unused_expire_days, unused_expire_short_days) values ($1,$2,$3)
     on conflict (tenant_id) do update
       set unused_expire_days = excluded.unused_expire_days,
           unused_expire_short_days = excluded.unused_expire_short_days
     returning unused_expire_days, unused_expire_short_days`,
    [req.tenant.id, normal, short]);
  res.json(r);
}));

// ─────────────── email gateway ───────────────

/** Config without the password, plus whether one is stored. Never returns it. */
app.get('/api/email/gateway', wrap(async (req, res) => {
  const mail = await import('./email.js');
  const { rows: [c] } = await pool.query(
    `select host, port, secure, username, from_name, from_email, enabled,
            last_error, last_sent_at, password_enc is not null as has_password
       from tenant_email_config where tenant_id=$1`, [req.tenant.id]);
  res.json({ config: c ?? null, fields: mail.FIELDS });
}));

app.put('/api/email/gateway', requirePermission('settings.edit'), wrap(async (req, res) => {
  const secrets = await import('./secrets.js');
  const mail = await import('./email.js');
  const f = req.body ?? {};

  const missing = mail.missingFields(f);
  if (missing.length) return res.status(400).json({ error: `Missing: ${missing.join(', ')}` });
  if (f.password && !secrets.configured())
    return res.status(400).json({
      error: 'APP_SECRET_KEY is not set on the server, so the SMTP password cannot be stored safely. Generate one with: openssl rand -base64 32',
    });

  // An empty password field means "leave the stored one alone", not "clear it".
  // Re-typing the mailbox password every time the from-name changes is how
  // operators end up disabling the gateway by accident.
  const enc = f.password ? secrets.encrypt(String(f.password)) : null;
  const port = Number(f.port) || 587;

  const { rows: [c] } = await pool.query(
    `insert into tenant_email_config
       (tenant_id, host, port, secure, username, password_enc, from_name, from_email, enabled)
     values ($1,$2,$3,$4,$5,$6,$7,$8,coalesce($9,true))
     on conflict (tenant_id) do update set
       host=excluded.host, port=excluded.port, secure=excluded.secure,
       username=excluded.username, from_name=excluded.from_name,
       from_email=excluded.from_email, enabled=excluded.enabled,
       password_enc=coalesce($6, tenant_email_config.password_enc),
       last_error=null
     returning host, port, secure, username, from_name, from_email, enabled,
               password_enc is not null as has_password`,
    [req.tenant.id, f.host, port, port === 465, f.username || null, enc,
     f.from_name || null, f.from_email, f.enabled]);
  res.json(c);
}));

app.delete('/api/email/gateway', requirePermission('settings.edit'), wrap(async (req, res) => {
  await pool.query('delete from tenant_email_config where tenant_id=$1', [req.tenant.id]);
  res.json({ ok: true });
}));

/**
 * Prove the settings work before anything depends on them.
 *
 * Sends to whoever asks rather than a fixed address: the operator testing this
 * is the one who needs to see it arrive, and "it said OK but nothing came" is
 * the complaint this exists to prevent.
 */
app.post('/api/email/test', wrap(async (req, res) => {
  const mail = await import('./email.js');
  const to = String(req.body?.to ?? '').trim();
  if (!to) return res.status(400).json({ error: 'Enter an address to send the test to' });

  const brand = req.tenant.name || 'Vibelink';
  const out = await mail.send(req.tenant.id, to, `${brand} test email`,
    `This is a test from your ${brand} billing system. If you are reading it, your email gateway works.`);
  if (!out.ok) return res.status(502).json({ error: out.error });
  res.json({ ok: true, sent: to });
}));

app.get('/api/email/history', wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select to_email, subject, status, error, created_at from email_log
      where tenant_id=$1 order by created_at desc limit 50`, [req.tenant.id]);
  res.json(rows);
}));

/** Which payment channels this tenant may choose from — drives the Preferences dropdown. */
app.get('/api/payment-methods', requirePermission('payment_gateways.view'), wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select id, provider, label, shortcode, is_default, enabled_pppoe, enabled_hotspot
       from tenant_payment_config where tenant_id=$1 and scope = 'tenant' order by provider, is_default desc, id`,
    [req.tenant.id]);
  res.json(rows);
}));

// ── SMS gateways ──────────────────────────────────
app.get('/api/sms/gateways', wrap(async (req, res) => {
  const { PROVIDER_FIELDS, missingCredentials } = await import('./sms.js');
  const { rows } = await pool.query(
    'select provider, priority, enabled, credentials from tenant_sms_config where tenant_id=$1 order by priority',
    [req.tenant.id]);
  // How many messages this tenant may still send through the platform
  // owner's own gateway if their own is missing or fails — shown so a
  // tenant with no gateway of their own configured knows why messages are
  // still going out (or why they suddenly stopped, once this reaches 0),
  // rather than it being invisible to them entirely.
  const { rows: [t] } = await pool.query(
    'select platform_sms_balance from tenants where id=$1', [req.tenant.id]);
  // The price of whichever platform gateway this tenant actually falls back
  // to (its own assignment, or the one flagged default) — not just "the"
  // platform price, now that more than one platform gateway can exist.
  const { rows: [pcfg] } = await pool.query(
    `select coalesce(g.price_per_credit, d.price_per_credit) as price_per_credit
       from tenants t
       left join platform_sms_gateways g on g.id = t.platform_sms_gateway_id
       left join platform_sms_gateways d on d.is_default
      where t.id = $1`,
    [req.tenant.id]);
  res.json({
    available: providerNames,
    // The form renders from this, so it cannot ask for a different set of fields
    // than credentialsComplete() checks.
    fields: PROVIDER_FIELDS,
    configured: rows.map(({ credentials, ...g }) => ({
      ...g,
      // Report which secrets exist by name only — never the values.
      credentialKeys: Object.entries(credentials ?? {})
        .filter(([, v]) => String(v ?? '').trim())
        .map(([k]) => k),
      missing: missingCredentials(g.provider, credentials ?? {}),
    })),
    platformBalance: t?.platform_sms_balance ?? 0,
    platformPricePerCredit: Number(pcfg?.price_per_credit ?? 2),
  });
}));

/**
 * Buy more platform SMS credit once a tenant's given balance runs out.
 * Charged to the platform owner's own tenant's own configured Daraja
 * gateway — this is a purchase from the platform, not from this tenant's
 * own payment setup, which may not even exist yet if that's exactly why
 * they need the fallback in the first place.
 */
app.post('/api/sms/buy-credits', wrap(async (req, res) => {

  const { rows: [cfg] } = await pool.query(
    `select coalesce(g.price_per_credit, d.price_per_credit) as price_per_credit
       from tenants t
       left join platform_sms_gateways g on g.id = t.platform_sms_gateway_id
       left join platform_sms_gateways d on d.is_default
      where t.id = $1`,
    [req.tenant.id]);
  const buy = smsPurchase(req.body, cfg?.price_per_credit ?? 2);
  if (buy.error) return res.status(400).json({ error: buy.error });
  const { quantity, amount } = buy;

  const { rows: [owner] } = await pool.query(
    "select tenant_id from staff where is_super_admin and tenant_id is not null limit 1");
  if (!owner) return res.status(503).json({ error: 'Platform billing is not set up yet — ask the platform owner.' });

  let phone = String(req.body?.phone ?? '').trim();
  phone = phone.replace(/[^0-9+]/g, '').replace(/^\+?(?:254)?0?/, '254');
  if (!/^254[17]\d{8}$/.test(phone)) {
    return res.status(400).json({ error: 'That does not look like a Kenyan mobile number' });
  }

  try {
    // The platform's own paybill, not whatever (if anything) the owner's ISP portal collects on for
    // itself — this is a tenant paying the platform, the same money as a platform-collected customer's,
    // just for credits instead of internet.
    const r = await mpesa.stkPush(owner.tenant_id, {
      phone, amount, accountRef: 'SMSCREDIT', description: `${quantity} SMS credits`, platformCollect: true,
    });
    const checkoutId = r.CheckoutRequestID;
    if (!checkoutId) {
      return res.status(502).json({ error: r.errorMessage ?? r.ResponseDescription ?? 'The payment gateway did not respond' });
    }
    // Filed under the platform owner's own tenant_id — that is whose Daraja
    // credentials the push actually went out on, and handleStkResult looks
    // this row up by (provider, checkout_id) alone regardless of whose
    // balance purpose.tenant_id says to credit.
    await pool.query(
      `insert into stk_requests (tenant_id, provider, checkout_id, phone, amount, purpose)
       values ($1,'daraja',$2,$3,$4,$5)
       on conflict (tenant_id, provider, checkout_id) do nothing`,
      [owner.tenant_id, checkoutId, phone, amount, { type: 'sms_credit', tenant_id: req.tenant.id, quantity }]);
    res.json({ checkoutId, amount, quantity });
  } catch (e) {
    res.status(502).json({ error: e.response?.data?.errorMessage ?? e.message });
  }
}));

/**
 * Scoped by purpose.tenant_id, not stk_requests.tenant_id (that row lives
 * under the platform owner's own tenant) — otherwise any signed-in staff
 * could poll another tenant's in-flight purchase by guessing its checkout id.
 */
app.get('/api/sms/buy-credits/:checkoutId', wrap(async (req, res) => {
  const { rows: [r] } = await pool.query(
    `select status, result_desc from stk_requests
      where provider='daraja' and checkout_id=$1 and (purpose->>'tenant_id')=$2`,
    [req.params.checkoutId, req.tenant.id]);
  res.json(r ?? { status: 'unknown' });
}));

// ─────────────── web push ──────────────────
// A staff member's browser subscription for router-down/SLA/payment alerts —
// see push.js for why this exists alongside SMS/WhatsApp rather than
// instead of it.
app.get('/api/push/vapid-public-key', wrap(async (req, res) => {
  const push = await import('./push.js');
  res.json({ key: push.publicKey() });
}));

app.post('/api/push/subscribe', wrap(async (req, res) => {
  const sub = req.body?.subscription;
  if (!sub?.endpoint || !sub?.keys) return res.status(400).json({ error: 'Not a valid push subscription' });
  const push = await import('./push.js');
  await push.saveSubscription(req.tenant.id, req.session.staff_id, sub);
  res.json({ ok: true });
}));

// The phone app's own token (Firebase), sent by the app once someone has signed in on it. See push.js.
app.post('/api/push/native-token', wrap(async (req, res) => {
  const token = String(req.body?.token ?? '').trim();
  if (token.length < 20 || token.length > 4096) return res.status(400).json({ error: 'Not a valid device token' });
  if (!req.session?.staff_id) return res.status(401).json({ error: 'Sign in first' });
  const push = await import('./push.js');
  await push.saveDevice(req.tenant.id, req.session.staff_id, token, req.body?.platform);
  res.json({ ok: true });
}));

app.post('/api/push/unsubscribe', wrap(async (req, res) => {
  const endpoint = String(req.body?.endpoint ?? '');
  if (!endpoint) return res.status(400).json({ error: 'Missing endpoint' });
  const push = await import('./push.js');
  await push.removeSubscription(endpoint);
  res.json({ ok: true });
}));

app.put('/api/sms/gateways/:provider', requirePermission('settings.edit'), wrap(async (req, res) => {
  const { credentials = {}, priority = 1, enabled = true, templates = {} } = req.body;
  const { PROVIDER_FIELDS, missingCredentials } = await import('./sms.js');
  if (!PROVIDER_FIELDS[req.params.provider])
    return res.status(400).json({ error: 'unknown gateway' });

  // Blank fields must not wipe stored secrets — the form shows "leave blank to
  // keep it", so merge rather than replace. Empty strings are dropped first.
  const incoming = Object.fromEntries(
    Object.entries(credentials).filter(([, v]) => String(v ?? '').trim() !== '')
  );

  const { rows: [saved] } = await pool.query(`
    insert into tenant_sms_config (tenant_id, provider, credentials, templates, priority, enabled)
    values ($1,$2,$3,$4,$5,$6)
    on conflict (tenant_id, provider) do update set
      credentials = tenant_sms_config.credentials || excluded.credentials,
      templates = excluded.templates,
      priority = excluded.priority, enabled = excluded.enabled
    returning credentials`,
    [req.tenant.id, req.params.provider, JSON.stringify(incoming), templates, priority, enabled]);

  // Report rather than refuse: a partly-filled gateway is a legitimate work in
  // progress, and send() skips it until it is complete.
  const missing = missingCredentials(req.params.provider, saved.credentials ?? {});
  res.json({ ok: true, complete: missing.length === 0, missing });
}));

/**
 * The stored keys for one SMS/WhatsApp gateway, so the settings form can show
 * them (masked, with show and copy). Same permission as saving them.
 */
app.get('/api/sms/gateways/:provider/credentials', requirePermission('settings.edit'), wrap(async (req, res) => {
  const { rows: [g] } = await pool.query(
    'select credentials from tenant_sms_config where tenant_id=$1 and provider=$2',
    [req.tenant.id, req.params.provider]);
  res.json({ credentials: g?.credentials ?? {} });
}));

app.delete('/api/sms/gateways/:provider', requirePermission('settings.edit'), wrap(async (req, res) => {
  await pool.query('delete from tenant_sms_config where tenant_id=$1 and provider=$2',
    [req.tenant.id, req.params.provider]);
  res.json({ ok: true });
}));

/** Live credit balance for the header chip. credits=0 when credentials are not set. */
app.get('/api/sms/balance', async (req, res) => {
  const { smsBalance } = await import('./sms.js');
  res.json(await smsBalance(req.tenant.id, { force: req.query.force === '1' }));
});

app.post('/api/sms/test', async (req, res) => {
  const { send } = await import('./sms.js');
  await send(req.tenant.id, req.body.phone, 'receipt', { amount: 1, code: 'TEST', expires: 'now' });
  res.json({ ok: true });
});


// ── tickets, leads, messaging, live support, tariffs, IP pools ──
// All scoped by req.tenant.id — the tenant resolver above 404s unknown hosts and
// every query below runs with RLS active (see withTenant in db.js for writes).
/**
 * The technicians' calendar. A booked visit is a ticket with scheduled_at set. Everyone who can see the schedule sees the
 * whole team's visits except a technician without the "manage the schedule" permission, who sees only their own.
 */
app.get('/api/schedule', requirePermission('schedule.view'), wrap(async (req, res) => {
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? '')) ? String(v) : null);
  const manage = !!req.session?.is_super_admin || await hasPermission(req.tenant.id, req.session?.role, 'schedule.manage');
  if (!manage && !req.session?.staff_id) return res.json([]);
  const { rows } = await pool.query(
    `select t.id, t.number, t.subject, t.kind, t.status, t.priority, t.assigned_to, st.name as assignee_name,
            t.scheduled_at, t.scheduled_minutes, t.subscriber_id,
            sub.name as subscriber_name, sub.phone as subscriber_phone, sub.location as subscriber_location
       from tickets t
       left join staff st on st.id = t.assigned_to
       left join subscribers sub on sub.id = t.subscriber_id and sub.tenant_id = t.tenant_id
      where t.tenant_id=$1 and t.scheduled_at is not null
        and t.scheduled_at >= coalesce($2::date, current_date - 7) and t.scheduled_at < coalesce($3::date, current_date + 30)
        and ($4::uuid is null or t.assigned_to = $4)
      order by t.scheduled_at`,
    [req.tenant.id, day(req.query.from), day(req.query.to), manage ? null : req.session.staff_id]);
  res.json(rows);
}));

/**
 * Book (or move) a visit: a start time, how long, and who goes. If that technician already has a visit overlapping the
 * slot the answer is 409 with what they have, and the caller repeats the request with force to double-book. The
 * customer is texted the booking unless told not to (notify: false); a few hours before, jobs.js texts a reminder.
 */
app.post('/api/tickets/:id/schedule', requirePermission('schedule.manage'), wrap(async (req, res) => {
  const at = new Date(req.body?.at);
  const minutes = Math.round(Number(req.body?.minutes ?? 60));
  if (Number.isNaN(at.getTime())) return res.status(400).json({ error: 'Pick a date and a time.' });
  if (!(minutes >= 15 && minutes <= 720)) return res.status(400).json({ error: 'A visit lasts between 15 minutes and 12 hours.' });
  const { rows: [t] } = await pool.query('select id, assigned_to, status from tickets where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  if (!t) return res.status(404).json({ error: 'No such ticket' });
  if (t.status === 'resolved') return res.status(409).json({ error: 'That job is already resolved.' });
  let tech = t.assigned_to;
  if (req.body?.assignedTo) {
    const { rows: [s] } = await pool.query('select id from staff where tenant_id=$1 and id=$2', [req.tenant.id, req.body.assignedTo]);
    if (!s) return res.status(400).json({ error: 'That technician was not found.' });
    tech = s.id;
  }
  if (tech && !req.body?.force) {
    const { rows: clash } = await pool.query(
      `select number, scheduled_at from tickets
        where tenant_id=$1 and id <> $2 and assigned_to = $3 and status <> 'resolved' and scheduled_at is not null
          and scheduled_at < $4::timestamptz + make_interval(mins => $5::int)
          and scheduled_at + make_interval(mins => scheduled_minutes) > $4::timestamptz`,
      [req.tenant.id, t.id, tech, at.toISOString(), minutes]);
    if (clash.length) return res.status(409).json({ error: 'That technician already has a visit then.', conflicts: clash });
  }
  const { rows: [row] } = await pool.query(
    `update tickets set scheduled_at=$3, scheduled_minutes=$4, assigned_to=$5, visit_confirmed_at=null, visit_reminded_at=null
      where tenant_id=$1 and id=$2 returning *`,
    [req.tenant.id, t.id, at.toISOString(), minutes, tech]);
  await pool.query(
    'insert into ticket_notes (tenant_id, ticket_id, author, body, internal) values ($1,$2,$3,$4,true)',
    [req.tenant.id, t.id, req.session?.name ?? 'staff', `Visit booked for ${at.toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short', timeZone: req.tenant.timezone ?? 'Africa/Nairobi' })}, ${minutes} minutes.`]).catch(() => {});
  let notified = false;
  if (req.body?.notify !== false) {
    const visits = await import('./visits.js');
    notified = await visits.textCustomer(req.tenant.id, t.id).catch((e) => { console.error('visit text', e.message); return false; });
    if (notified) await pool.query('update tickets set visit_confirmed_at = now() where id=$1', [t.id]);
  }
  res.json({ ...row, notified });
}));

app.delete('/api/tickets/:id/schedule', requirePermission('schedule.manage'), wrap(async (req, res) => {
  const { rowCount } = await pool.query(
    'update tickets set scheduled_at=null, visit_confirmed_at=null, visit_reminded_at=null where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'No such ticket' });
  res.json({ ok: true });
}));

app.get('/api/tickets', requirePermission('tickets.view'), async (req, res) => {
  const { rows } = await pool.query(
    `select t.*, sp.name as sla_policy_name,
            sub.name as subscriber_name, sub.account_code as subscriber_account, sub.line_label as subscriber_line,
            sub.phone as subscriber_phone, sub.location as subscriber_location
       from tickets t
       left join sla_policies sp on sp.id = t.sla_policy_id
       left join subscribers sub on sub.id = t.subscriber_id and sub.tenant_id = t.tenant_id
      where t.tenant_id=$1
      order by t.created_at desc`,
    [req.tenant.id]);
  res.json(rows);
});
app.post('/api/tickets', async (req, res) => {
  const { subject, subscriberId, priority = 'medium' } = req.body;
  const kind = req.body?.kind === 'install' ? 'install' : 'repair';

  /**
   * sla_policies has always been fully configurable from Settings — name,
   * priority, respond/resolve minutes, who to escalate to — and nothing
   * before this ever matched a real ticket against one. due_at stayed null
   * until an operator typed a date in by hand, which made the whole screen
   * describe a promise nothing here was keeping. One matching enabled
   * policy for this priority is enough to say what "on time" even means;
   * an unconfigured priority just gets no due date, same as today.
   */
  const { rows: [policy] } = await pool.query(
    `select id, resolve_mins from sla_policies
      where tenant_id=$1 and priority=$2 and coalesce(enabled, true)
      order by resolve_mins asc limit 1`,
    [req.tenant.id, priority]);

  const { rows: [t] } = await pool.query(
    `insert into tickets (tenant_id, number, subject, subscriber_id, priority, sla_policy_id, due_at, kind)
     values ($1, 'TK-' || substr(gen_random_uuid()::text,1,6), $2, $3, $4, $5, $6, $7) returning *`,
    [req.tenant.id, subject, subscriberId ?? null, priority,
     policy?.id ?? null, policy ? new Date(Date.now() + policy.resolve_mins * 60000) : null, kind]);
  res.json(t);
});

/**
 * A lead referred by an active customer often names someone who has never
 * been entered as a referrer on their own — picking them straight off the
 * client list (rather than requiring a trip to Referrals first to create
 * them) is often the very first time that relationship exists anywhere in
 * the system. Reuses an existing customer-type referrer row for this
 * subscriber if the Referrals screen (or an earlier lead) already made one;
 * otherwise creates it, seeded from the client's own name, with no
 * commission rate set yet — the operator can give it one later from
 * Referrals without losing the link made here.
 */
async function referrerForSubscriber(tenantId, subscriberId) {
  const { rows: [existing] } = await pool.query(
    'select id from referrers where tenant_id=$1 and subscriber_id=$2', [tenantId, subscriberId]);
  if (existing) return existing.id;

  const { rows: [sub] } = await pool.query(
    'select name, phone from subscribers where id=$1 and tenant_id=$2', [subscriberId, tenantId]);
  if (!sub) return null;

  const { rows: [created] } = await pool.query(
    `insert into referrers (tenant_id, subscriber_id, name, phone, commission_type, commission_rate, notes)
     values ($1,$2,$3,$4,'percent',0,'Added automatically — first named as a referrer from a lead')
     returning id`,
    [tenantId, subscriberId, sub.name, sub.phone]);
  return created.id;
}

/**
 * Every staff member is a referrer by default — anyone on the team can bring in a customer themselves (a
 * technician's own neighbour, a cashier's friend) and be paid for it exactly like an outside referrer, without
 * someone first having to remember to set them up as one. Called when a staff row is created; schema.sql
 * backfills it once for staff that predate this. Deliberately NOT called from winning a lead — being the
 * referrer is who actually brought the customer in, chosen by hand, never inferred from who a lead was
 * assigned to work (that is tracked separately, for Employee of the month, not commission).
 */
async function ensureStaffReferrer(tenantId, staffId, name, phone) {
  const { rows: [existing] } = await pool.query(
    'select id from referrers where tenant_id=$1 and staff_id=$2', [tenantId, staffId]);
  if (existing) return existing.id;
  const { rows: [created] } = await pool.query(
    `insert into referrers (tenant_id, staff_id, name, phone, commission_type, commission_rate, notes)
     values ($1,$2,$3,$4,'percent',5,'Every staff member is a referrer by default — set their own rate here')
     returning id`,
    [tenantId, staffId, name, phone ?? null]);
  return created.id;
}

/**
 * A lead declared won becomes work: an installation ticket is raised for it straight away, assigned to the installer
 * the lead was given (if any), carrying what the technician needs — who to call, what they bought, where they are. The
 * client usually does not exist yet at this point (converting the lead creates them), so the ticket starts without one
 * and gets the client attached when the lead is converted (POST /api/subscribers with leadId). Once per lead: a lead
 * that is reopened and won again does not get a second ticket.
 */
async function raiseInstallTicket(tenantId, lead, authorName) {
  const { rowCount } = await pool.query('select 1 from tickets where tenant_id=$1 and lead_id=$2', [tenantId, lead.id]);
  if (rowCount) return null;
  const { rows: [policy] } = await pool.query(
    `select id, resolve_mins from sla_policies
      where tenant_id=$1 and priority='medium' and coalesce(enabled, true) order by resolve_mins asc limit 1`, [tenantId]);
  const { rows: [t] } = await pool.query(
    `insert into tickets (tenant_id, number, subject, subscriber_id, priority, sla_policy_id, due_at, assigned_to, lead_id, kind)
     values ($1, 'TK-' || substr(gen_random_uuid()::text,1,6), $2, $3, 'medium', $4, $5, $6, $7, 'install')
     returning id, number`,
    [tenantId, `Installation — ${lead.name}`, lead.subscriber_id ?? null, policy?.id ?? null,
     policy ? new Date(Date.now() + policy.resolve_mins * 60000) : null, lead.assigned_to ?? null, lead.id]);
  const { rows: [plan] } = lead.interested_plan_id
    ? await pool.query('select title from plans where id=$1 and tenant_id=$2', [lead.interested_plan_id, tenantId])
    : { rows: [] };
  const lines = [
    `Lead won: ${lead.name}, ${lead.phone}.`,
    plan?.title ? `Package: ${plan.title}.` : 'Package not chosen yet.',
    lead.lat != null && lead.lng != null ? `Pinned location: https://www.google.com/maps?q=${lead.lat},${lead.lng}` : null,
    lead.source ? `Channel: ${lead.source}.` : null,
  ].filter(Boolean);
  await pool.query(
    'insert into ticket_notes (tenant_id, ticket_id, author, body, internal) values ($1,$2,$3,$4,true)',
    [tenantId, t.id, authorName ?? 'system', lines.join('\n')]);
  return t;
}

/**
 * Changes made on the Map (SkyPlan) that land straight in billing: where a customer or lead is, a customer's access point, a lead's
 * progress. Each needs the same permission as doing it on the Clients or Leads screen. See skyplan-edit.js.
 */
const skyplanEdit = (fn) => wrap(async (req, res) => {
  try { res.json(await fn(req)); } catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); throw e; }
});
app.post('/api/skyplan/move/customer', requirePermission('clients.edit'), skyplanEdit(async (req) => {
  const { moveOnMap } = await import('./skyplan-edit.js');
  return moveOnMap(pool, req.tenant.id, { kind: 'customer', id: req.body?.id, lat: req.body?.lat, lng: req.body?.lng });
}));
app.post('/api/skyplan/move/lead', requirePermission('leads.edit'), skyplanEdit(async (req) => {
  const { moveOnMap } = await import('./skyplan-edit.js');
  return moveOnMap(pool, req.tenant.id, { kind: 'lead', id: req.body?.id, lat: req.body?.lat, lng: req.body?.lng });
}));
app.post('/api/skyplan/customer-ap', requirePermission('clients.edit'), skyplanEdit(async (req) => {
  const { setCustomerAp } = await import('./skyplan-edit.js');
  return setCustomerAp(pool, req.tenant.id, { id: req.body?.id, apNodeId: req.body?.apNodeId });
}));
app.post('/api/skyplan/link', requirePermission('links.manage'), skyplanEdit(async (req) => {
  const { editSharedLink } = await import('./skyplan-edit.js');
  return editSharedLink(pool, req.tenant.id, req.body ?? {});
}));
app.post('/api/skyplan/link-members', requirePermission('links.manage'), skyplanEdit(async (req) => {
  const { setLinkMembers } = await import('./skyplan-edit.js');
  return setLinkMembers(pool, req.tenant.id, req.body ?? {});
}));
app.post('/api/skyplan/lead', requirePermission('leads.edit'), skyplanEdit(async (req) => {
  const { updateLeadFromMap } = await import('./skyplan-edit.js');
  return updateLeadFromMap(pool, req.tenant.id, req.session?.name, req.body ?? {});
}));

/** The wireless links and sectors of the SkyPlan design, kept whole (see skyplan-items.js): read for the Map page, saved by its save. */
app.get('/api/skyplan/items', requirePermission('network.view'), wrap(async (req, res) => {
  const { loadDesignItems } = await import('./skyplan-items.js');
  res.json(await loadDesignItems(pool, req.tenant.id));
}));
app.post('/api/skyplan/items', requirePermission('network.edit'), wrap(async (req, res) => {
  const { saveDesignItems } = await import('./skyplan-items.js');
  res.json(await saveDesignItems(pool, req.tenant.id, req.body ?? {}));
}));

/** The correction SkyPlan works out from field signal readings: read for the Map page, saved when someone applies it. */
app.get('/api/network/calibration', requirePermission('network.view'), wrap(async (req, res) => {
  const { getCalibration } = await import('./lead-coverage.js');
  res.json(await getCalibration(pool, req.tenant.id));
}));
app.post('/api/network/calibration', requirePermission('network.edit'), wrap(async (req, res) => {
  const { saveCalibration } = await import('./lead-coverage.js');
  try { res.json(await saveCalibration(pool, req.tenant.id, req.body)); } catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); throw e; }
}));

/**
 * Anti-tunnel hardening (security.manage): which protections the hotspot routers carry against getting out without paying (DNS and ICMP tunnels,
 * IPv6, SNI tricks on the walled garden, VPN ports), and which addresses may reach a router's own management services. Saved here, applied to
 * every hotspot router by the next Configure (this triggers one).
 */
const CIDR = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(\/(\d|[12]\d|3[0-2]))?$/;
const TUNNEL_SUPERNET = () => process.env.TUNNEL_SUPERNET || '10.50.0.0/16';
async function securityFor(tenantId) {
  const { rows: [r] } = await pool.query('select anti_tunnel, admin_cidrs from security_settings where tenant_id=$1', [tenantId]);
  return { options: r?.anti_tunnel ?? {}, adminCidrs: r?.admin_cidrs ?? [] };
}
app.get('/api/security/anti-tunnel', requirePermission('security.manage'), wrap(async (req, res) => {
  const { ANTI_TUNNEL_DEFAULTS } = await import('./routeros.js');
  const s = await securityFor(req.tenant.id);
  res.json({ options: { ...ANTI_TUNNEL_DEFAULTS, ...s.options }, adminCidrs: s.adminCidrs, tunnel: TUNNEL_SUPERNET() });
}));
app.put('/api/security/anti-tunnel', requirePermission('security.manage'), wrap(async (req, res) => {
  const { ANTI_TUNNEL_DEFAULTS } = await import('./routeros.js');
  const src = req.body?.options ?? {};
  const options = {};
  for (const k of Object.keys(ANTI_TUNNEL_DEFAULTS)) options[k] = typeof src[k] === 'boolean' ? src[k] : ANTI_TUNNEL_DEFAULTS[k];
  const cidrs = (Array.isArray(req.body?.adminCidrs) ? req.body.adminCidrs : []).map((x) => String(x).trim()).filter(Boolean);
  const bad = cidrs.find((c) => !CIDR.test(c) || c.split('/')[0].split('.').some((o) => Number(o) > 255));
  if (bad) return res.status(400).json({ error: `"${bad}" is not an address (for example 41.90.1.5 or 41.90.1.0/24).` });
  if (cidrs.length > 20) return res.status(400).json({ error: 'At most 20 addresses.' });
  if (cidrs.includes('0.0.0.0/0') || cidrs.some((c) => c.endsWith('/0'))) return res.status(400).json({ error: 'That would allow everyone. Give your own address.' });
  await pool.query(
    `insert into security_settings (tenant_id, anti_tunnel, admin_cidrs) values ($1,$2,$3)
     on conflict (tenant_id) do update set anti_tunnel = excluded.anti_tunnel, admin_cidrs = excluded.admin_cidrs, updated_at = now()`,
    [req.tenant.id, JSON.stringify(options), cidrs]);
  repushHotspotConfigToAllRouters(req.tenant.id);
  res.json({ options, adminCidrs: cidrs });
}));

/**
 * Close a router's management services (API, Winbox, SSH) to everyone except the tunnel and the owner's own addresses. {apply:false} only
 * shows what would change. Applied, the router undoes it by itself after a few minutes unless billing gets back in through the new rules
 * and cancels that, so a wrong address list cannot lock anyone out.
 */
app.post('/api/routers/:id/management', requirePermission('security.manage'), wrap(async (req, res) => {
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  const { rows: [r] } = await pool.query('select * from routers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!r) return res.status(404).json({ error: 'No such router' });
  const host = String(r.host).split('/')[0];
  const login = await routerLogin(r, req.body, secrets);
  if (!login) return res.status(428).json({ error: 'Configure this router first.', needsAdmin: true });
  const s = await securityFor(req.tenant.id);
  const allow = [TUNNEL_SUPERNET(), ...s.adminCidrs];
  let conn;
  try {
    conn = await step('connect', () => ros.connect({ host, port: r.api_port ?? 8728, user: login.user, password: login.password }));
    if (req.body?.apply !== true) {
      return res.json({ applied: false, allow, plan: await step('read the services', () => ros.managementPlan(conn, { allow })) });
    }
    const out = await step('lock the services', () => ros.lockManagement(conn, { allow }), 30000);
    ros.close(conn); conn = null;
    // Back in through the new rules? Only then is the safety undo cancelled.
    let again;
    try {
      again = await ros.connect({ host, port: r.api_port ?? 8728, user: login.user, password: login.password });
      await ros.confirmManagementLock(again);
    } catch (e) {
      return res.status(502).json({ error: `The router was closed to everything except ${allow.join(', ')}, and billing could not get back in (${e.message}). It will undo this by itself at ${out.revertAt} (router time).`, plan: out.plan });
    } finally { if (again) ros.close(again); }
    res.json({ applied: true, allow, plan: out.plan });
  } catch (e) {
    res.status(502).json({ error: atStep(e, describeRouterError(conn?.__socketError ?? e, host, r.api_port ?? 8728)) });
  } finally {
    if (conn) ros.close(conn);
  }
}));

/**
 * Router chaining monitor (see router-chaining.js): the routers plugged into a hotspot router's ports to extend its signal, found by MAC and
 * watched. Viewing is chaining.view; scanning, adding, renaming, ignoring and removing is chaining.manage.
 */
const chainRoute = (fn, status = 200) => wrap(async (req, res) => {
  try { res.status(status).json(await fn(req)); } catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); throw e; }
});
app.get('/api/router-chaining/enabled', requirePermission('chaining.view'), chainRoute(async (req) => {
  const ch = await import('./router-chaining.js');
  return { enabled: await ch.chainingEnabled(req.tenant.id), notify: await ch.chainingNotify(req.tenant.id) };
}));
// The offline / back-online messages, on or off (the monitor keeps watching either way).
app.put('/api/router-chaining/notify', requirePermission('chaining.manage'), chainRoute(async (req) => (await import('./router-chaining.js')).setChainingNotify(req.tenant.id, !!req.body?.notify)));
app.put('/api/router-chaining/enabled', requirePermission('chaining.manage'), chainRoute(async (req) => (await import('./router-chaining.js')).setChainingEnabled(req.tenant.id, !!req.body?.enabled)));
app.get('/api/router-chaining', requirePermission('chaining.view'), chainRoute(async (req) => (await import('./router-chaining.js')).listChained(req.tenant.id)));
app.get('/api/router-chaining/scans', requirePermission('chaining.view'), chainRoute(async (req) => (await import('./router-chaining.js')).listScans(req.tenant.id)));
app.post('/api/router-chaining/scan', requirePermission('chaining.manage'), chainRoute(async (req) => (await import('./router-chaining.js')).scanRouter(req.tenant.id, req.body?.routerId, { allPorts: !!req.body?.allPorts, importAll: !!req.body?.importAll })));
app.get('/api/router-chaining/:id/history', requirePermission('chaining.view'), chainRoute(async (req) => (await import('./router-chaining.js')).historyOf(req.tenant.id, req.params.id)));
app.post('/api/router-chaining/:id/restart-port', requirePermission('chaining.restart_port'), chainRoute(async (req) => (await import('./router-chaining.js')).restartPort(req.tenant.id, req.params.id)));
app.post('/api/router-chaining', requirePermission('chaining.manage'), chainRoute(async (req) => (await import('./router-chaining.js')).addChained(req.tenant.id, req.body ?? {}), 201));
app.patch('/api/router-chaining/:id', requirePermission('chaining.manage'), chainRoute(async (req) => {
  const c = await (await import('./router-chaining.js')).updateChained(req.tenant.id, req.params.id, req.body ?? {});
  if (!c) throw Object.assign(new Error('No such router in the list'), { status: 404 });
  return c;
}));
app.post('/api/router-chaining/delete-many', requirePermission('chaining.manage'), chainRoute(async (req) => ({
  deleted: await (await import('./router-chaining.js')).deleteManyChained(req.tenant.id, req.body?.ids),
})));
app.delete('/api/router-chaining/:id', requirePermission('chaining.manage'), chainRoute(async (req) => {
  if (!(await (await import('./router-chaining.js')).deleteChained(req.tenant.id, req.params.id))) throw Object.assign(new Error('No such router in the list'), { status: 404 });
  return { ok: true };
}));

/**
 * Shared links: the radio, switch or ONU several customers share, read as a group (see shared-links.js). Viewing is links.view; making,
 * editing, deleting and putting customers on a link is links.manage.
 */
app.get('/api/shared-links', requirePermission('links.view'), wrap(async (req, res) => {
  const { listLinks } = await import('./shared-links.js');
  res.json(await listLinks(pool, req.tenant.id));
}));
app.get('/api/shared-links/:id', requirePermission('links.view'), wrap(async (req, res) => {
  const { linkDetail } = await import('./shared-links.js');
  const d = await linkDetail(pool, req.tenant.id, req.params.id);
  if (!d) return res.status(404).json({ error: 'No such link' });
  res.json(d);
}));
app.post('/api/shared-links', requirePermission('links.manage'), wrap(async (req, res) => {
  const { createLink } = await import('./shared-links.js');
  res.status(201).json(await createLink(pool, req.tenant.id, req.body));
}));
app.patch('/api/shared-links/:id', requirePermission('links.manage'), wrap(async (req, res) => {
  const { updateLink } = await import('./shared-links.js');
  const r = await updateLink(pool, req.tenant.id, req.params.id, req.body);
  if (!r) return res.status(404).json({ error: 'No such link' });
  res.json(r);
}));
app.delete('/api/shared-links/:id', requirePermission('links.manage'), wrap(async (req, res) => {
  const { deleteLink } = await import('./shared-links.js');
  if (!(await deleteLink(pool, req.tenant.id, req.params.id))) return res.status(404).json({ error: 'No such link' });
  res.json({ ok: true });
}));
app.put('/api/shared-links/:id/members', requirePermission('links.manage'), wrap(async (req, res) => {
  const { setMembers } = await import('./shared-links.js');
  const r = await setMembers(pool, req.tenant.id, req.params.id, req.body ?? {});
  if (!r) return res.status(404).json({ error: 'No such link' });
  res.json(r);
}));

/** Line drops per customer in the last day, for the health colours on the Map. */
app.get('/api/customers/drops', requirePermission('clients.view'), wrap(async (req, res) => {
  const { customerDrops } = await import('./lead-coverage.js');
  res.json(await customerDrops(pool, req.tenant.id));
}));

/** SkyPlan (inside the Map page) reports whether each lead can be served. */
app.post('/api/leads/coverage', requirePermission('leads.edit'), wrap(async (req, res) => {
  const { saveLeadCoverage } = await import('./lead-coverage.js');
  res.json({ saved: await saveLeadCoverage(pool, req.tenant.id, req.body?.results) });
}));

/** Contact log on leads and tickets (contact-log.js). Viewing follows leads.view / tickets.view; logging needs contacts.log too. */
app.get('/api/contact-log/meta', wrap(async (req, res) => res.json((await import('./contact-log.js')).meta())));
app.get('/api/contact-log', wrap(async (req, res) => res.json(await (await import('./contact-log.js')).listFor(req))));
app.post('/api/contact-log', requirePermission('contacts.log'), wrap(async (req, res) => res.status(201).json(await (await import('./contact-log.js')).addEntry(req))));
app.get('/api/follow-ups', wrap(async (req, res) => res.json(await (await import('./contact-log.js')).dueFollowUps(req))));
app.get('/api/contact-log/report', wrap(async (req, res) => res.json(await (await import('./contact-log.js')).report(req))));

app.get('/api/leads', requirePermission('leads.view'), async (req, res) => {
  const { rows } = await pool.query(
    `select l.*, r.name as referrer_name, r.staff_id as referrer_staff_id, st.name as assignee_name, cb.name as created_by_name,
            pl.title as plan_title, pl.price as plan_price
       from leads l
       left join plans pl on pl.id = l.interested_plan_id
       left join referrers r on r.id = l.referrer_id
       left join staff st on st.id = l.assigned_to
       left join staff cb on cb.id = l.created_by
      where l.tenant_id=$1
      order by l.created_at desc`,
    [req.tenant.id]);
  res.json(rows);
});
/**
 * "Employee of the month": per staff member, leads assigned and leads won — this month and lifetime — ranked on
 * winning leads they were assigned, a competition, not a payout. Every staff row is included, not just ones with
 * activity, so someone assigned leads that never converted still shows up at zero rather than silently missing
 * from the leaderboard.
 *
 * won_at (not created_at) decides "this month": a lead can be created in one month and won in a later one, and
 * counting it by when it was created credited the wrong month, or none at all, for exactly the leads that took
 * real work to close.
 *
 * Commission is separate and shown for information only, never used to rank this: it belongs to whoever was
 * explicitly named as a lead's referrer (every staff member is one automatically — ensureStaffReferrer — but only
 * earns by being chosen, never just by being assigned the work).
 */
/**
 * How the pipeline is actually doing, beyond the list: where leads come from and which channels convert, why
 * the lost ones were lost, how fast a new lead is reached and how long a win takes, what the open pipeline is
 * worth a month, and how many have gone quiet. Source rows include only leads old enough to have had a chance
 * (every one, here — won and lost are final), so the rate is honest rather than diluted by this week's new ones.
 */
app.get('/api/leads/insights', requirePermission('leads.view'), wrap(async (req, res) => {
  const t = req.tenant.id;
  const [funnel, bySource, lost, speed, stale, value] = await Promise.all([
    pool.query('select status, count(*)::int as n from leads where tenant_id=$1 group by status', [t]),
    pool.query(
      `select coalesce(source, 'unknown') as source, count(*)::int as total,
              count(*) filter (where status='won')::int as won, count(*) filter (where status='lost')::int as lost
         from leads where tenant_id=$1 group by 1 order by total desc`, [t]),
    pool.query(
      `select coalesce(nullif(lost_reason, ''), 'No reason given') as reason, count(*)::int as n
         from leads where tenant_id=$1 and status='lost' group by 1 order by n desc`, [t]),
    pool.query(
      `select avg(extract(epoch from (first_contacted_at - created_at)) / 3600) filter (where first_contacted_at is not null and created_at > now() - interval '90 days') as hours_to_contact,
              avg(extract(epoch from (won_at - created_at)) / 86400) filter (where won_at is not null) as days_to_win
         from leads where tenant_id=$1`, [t]),
    pool.query(
      `select count(*)::int as n from leads
        where tenant_id=$1 and status in ('new', 'contacted') and coalesce(last_activity_at, created_at) < now() - interval '7 days'`, [t]),
    pool.query(
      `select coalesce(sum(p.price), 0) as monthly, count(*)::int as with_plan
         from leads l join plans p on p.id = l.interested_plan_id
        where l.tenant_id=$1 and l.status in ('new', 'contacted')`, [t]),
  ]);
  const num = (v) => (v == null ? null : Number(v));
  res.json({
    funnel: Object.fromEntries(funnel.rows.map((r) => [r.status, r.n])),
    bySource: bySource.rows.map((r) => ({ ...r, rate: r.total ? Math.round((r.won / r.total) * 100) : 0 })),
    lostReasons: lost.rows,
    hoursToContact: num(speed.rows[0]?.hours_to_contact),
    daysToWin: num(speed.rows[0]?.days_to_win),
    stale: stale.rows[0]?.n ?? 0,
    pipelineValue: { monthly: Number(value.rows[0]?.monthly ?? 0), leadsWithPlan: value.rows[0]?.with_plan ?? 0 },
  });
}));

app.get('/api/leads/sales-performance', requirePermission('leads.view'), wrap(async (req, res) => {
  /**
   * Three CTEs, each aggregated down to one row per staff member before anything is joined to `staff` — a plain
   * join of leads straight to referral_commissions (the previous shape of this query) multiplies rows together
   * (N leads × M commission payments for the same person), which silently inflated every count() here for anyone
   * with more than one of either. Aggregating each piece separately first, then joining single rows, cannot fan out.
   */
  const { rows } = await pool.query(
    `with monthly as (
       select subscriber_id, date_trunc('month', received_at) as m, sum(amount) as amt
         from payments
        where tenant_id = $1 and status = 'applied' and subscriber_id is not null
        group by 1, 2
     ),
     sub_value as (
       -- What each subscriber has paid towards their SERVICE PACKAGE: per month, at most one package's price. A first
       -- payment that also covers an installation fee, a top-up or several periods ahead counts only as the package it
       -- bought. A client with no package price set counts what they paid.
       select mo.subscriber_id,
              sum(least(mo.amt, coalesce(nullif(coalesce(s.custom_price, p.price), 0), mo.amt))) as total,
              sum(least(mo.amt, coalesce(nullif(coalesce(s.custom_price, p.price), 0), mo.amt))) filter (where mo.m = date_trunc('month', now())) as this_month
         from monthly mo
         join subscribers s on s.id = mo.subscriber_id
         left join plans p on p.id = s.plan_id
        group by mo.subscriber_id
     ),
     lead_stats as (
       -- brought_* is the whole point of "Employee of the month": not a count of leads, but what the clients this
       -- person actually signed up (leads.subscriber_id, set once a lead becomes a client) have paid the business —
       -- this month, and lifetime.
       -- Credited to the person on the channel: the lead's referrer when that is a staff member. assigned_to is the
       -- technician following up the installation, who is not the one selling.
       select r.staff_id as staff_id,
              count(*) as leads_assigned,
              count(*) filter (where l.status = 'won') as leads_won,
              count(*) filter (where l.status = 'won' and l.won_at >= date_trunc('month', now())) as won_this_month,
              coalesce(sum(sv.total), 0) as brought_total,
              coalesce(sum(sv.this_month), 0) as brought_this_month
         from leads l
         join referrers r on r.id = l.referrer_id
         left join sub_value sv on sv.subscriber_id = l.subscriber_id
        where l.tenant_id = $1 and r.staff_id is not null
        group by r.staff_id
     ),
     comm_stats as (
       -- Separate from the above on purpose: commission is only ever earned by whoever was explicitly named as a
       -- lead's referrer (every staff member is one automatically — ensureStaffReferrer), never by being assigned
       -- the work of chasing it.
       select r.staff_id,
              coalesce(sum(rc.amount), 0) as earned_total,
              coalesce(sum(rc.amount) filter (where rc.created_at >= date_trunc('month', now())), 0) as earned_this_month,
              -- Clients whose first payment earned a commission this month: the sales actually closed, whether or not the
              -- lead they came from was ever marked won (a client can also be added with a referrer and no lead at all).
              count(rc.id) filter (where rc.created_at >= date_trunc('month', now())) as commissions_this_month,
              count(rc.id) as commissions_total
         from referrers r
         left join referral_commissions rc on rc.referrer_id = r.id
        where r.tenant_id = $1 and r.staff_id is not null
        group by r.staff_id
     )
     select st.id, st.name,
            coalesce(ls.leads_assigned, 0) as leads_assigned,
            coalesce(ls.leads_won, 0) as leads_won,
            coalesce(ls.won_this_month, 0) as won_this_month,
            coalesce(ls.brought_this_month, 0) as brought_this_month,
            coalesce(ls.brought_total, 0) as brought_total,
            coalesce(cs.earned_this_month, 0) as earned_this_month,
            coalesce(cs.earned_total, 0) as earned_total,
            coalesce(cs.commissions_this_month, 0) as commissions_this_month,
            coalesce(cs.commissions_total, 0) as commissions_total
       from staff st
       left join lead_stats ls on ls.staff_id = st.id
       left join comm_stats cs on cs.staff_id = st.id
      where st.tenant_id = $1 and st.role <> 'platform_admin'
      order by brought_this_month desc, won_this_month desc, st.name`,
    [req.tenant.id]);
  res.json(rows);
}));

/**
 * Live "Employee of the month"/"of the year" — Team jobs' trophy cards and the Dashboard banner both used to
 * compute this purely from tickets already sitting in the browser store, which meant a salesperson could never
 * win no matter how much revenue they brought in. Both now read this instead — see eotm.js for how a ticket
 * count and revenue brought in are made comparable.
 */
app.get('/api/team/eotm', requirePermission('tickets.view'), wrap(async (req, res) => {
  const now = new Date();
  let start, end;
  if (req.query.period === 'year') {
    start = new Date(now.getFullYear(), 0, 1);
    end = new Date(now.getFullYear() + 1, 0, 1);
  } else if (req.query.period === 'last_month') {
    // A finished month: the winner saved when it closed, not a fresh count that moves as old records change.
    const award = await eotm.monthAward(req.tenant.id, new Date(now.getFullYear(), now.getMonth() - 1, 1));
    return res.json({ leaderboard: award ? [award] : [], winner: award });
  } else {
    start = new Date(now.getFullYear(), now.getMonth(), 1);
    end = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  }
  const board = await eotm.leaderboard(req.tenant.id, start, end);
  res.json({ leaderboard: board, winner: board[0] ?? null });
}));

app.post('/api/leads', requirePermission('leads.create'), async (req, res) => {
  const { name, phone, source, referrerId, referredByClientId, assignedTo, nextFollowUp, lat, lng, interestedPlanId } = req.body;

  if (interestedPlanId) {
    const { rowCount } = await pool.query('select 1 from plans where id=$1 and tenant_id=$2', [interestedPlanId, req.tenant.id]);
    if (!rowCount) return res.status(404).json({ error: 'No such package' });
  }

  let referrer = null;
  if (referrerId) {
    const { rowCount } = await pool.query(
      'select 1 from referrers where id=$1 and tenant_id=$2', [referrerId, req.tenant.id]);
    if (!rowCount) return res.status(404).json({ error: 'No such referrer' });
    referrer = referrerId;
  } else if (referredByClientId) {
    const { rowCount } = await pool.query(
      'select 1 from subscribers where id=$1 and tenant_id=$2', [referredByClientId, req.tenant.id]);
    if (!rowCount) return res.status(404).json({ error: 'No such client' });
    referrer = await referrerForSubscriber(req.tenant.id, referredByClientId);
  }

  if (assignedTo) {
    const { rowCount } = await pool.query(
      'select 1 from staff where id=$1 and tenant_id=$2', [assignedTo, req.tenant.id]);
    if (!rowCount) return res.status(404).json({ error: 'No such staff member' });
  }

  // A lead a staff member brings in from the field is theirs: they are the channel, so they are the referrer
  // (and earn the commission) unless someone else was named. Who goes to install is assigned separately.
  if (!referrer && (source ?? 'manual') === 'field visit' && req.session?.staff_id) {
    const { rows: [me] } = await pool.query('select name, phone from staff where id=$1 and tenant_id=$2', [req.session.staff_id, req.tenant.id]);
    if (me) referrer = await ensureStaffReferrer(req.tenant.id, req.session.staff_id, me.name, me.phone);
  }

  const { rows: [l] } = await pool.query(
    `insert into leads (tenant_id, name, phone, source, referrer_id, assigned_to, next_follow_up, created_by, lat, lng, interested_plan_id, last_activity_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now()) returning *`,
    [req.tenant.id, name, phone, source ?? 'manual', referrer, assignedTo || null, nextFollowUp || null,
     req.session?.staff_id ?? null, lat ?? null, lng ?? null, interestedPlanId || null]);
  res.json(l);
});

app.get('/api/leads/:id/notes', requirePermission('leads.view'), wrap(async (req, res) => {
  const { rowCount } = await pool.query(
    'select 1 from leads where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'not found' });
  const { rows } = await pool.query(
    'select * from lead_notes where tenant_id=$1 and lead_id=$2 order by at', [req.tenant.id, req.params.id]);
  res.json(rows);
}));

app.post('/api/leads/:id/notes', wrap(async (req, res) => {
  const { body } = req.body ?? {};
  if (!String(body ?? '').trim()) return res.status(400).json({ error: 'Write something first' });
  // Same tenant-ownership check as ticket_notes — lead_notes.lead_id is a
  // plain FK to leads(id), not composite, so this is the only thing
  // standing between a staff member on any tenant and writing into another
  // tenant's pipeline.
  const { rowCount } = await pool.query(
    'select 1 from leads where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'not found' });
  const { rows: [n] } = await pool.query(
    `insert into lead_notes (tenant_id, lead_id, author, body) values ($1,$2,$3,$4) returning *`,
    [req.tenant.id, req.params.id, req.session?.name ?? 'system', body]);
  await pool.query('update leads set last_activity_at = now() where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  // Writing something down about a lead that is still 'new' means someone has been in touch: it stops showing as new.
  const { rowCount: moved } = await pool.query(
    "update leads set status='contacted', first_contacted_at = coalesce(first_contacted_at, now()) where id=$1 and tenant_id=$2 and status='new'",
    [req.params.id, req.tenant.id]);
  res.json({ ...n, lead_status: moved ? 'contacted' : undefined });
}));

/**
 * Referrers — staff or outsiders who bring in clients and earn a one-time
 * commission on the client's first payment. clients_referred and totals are
 * computed here rather than trusted from anywhere else, since they're what
 * the list screen is actually for: at a glance, who's earned what.
 */
app.get('/api/referrers', wrap(async (req, res) => {
  const { rows } = await pool.query(
    // Each total is its own subquery. Joining clients and commissions side by side multiplied them together, so a
    // referrer with 3 clients and 2 commissions showed every commission three times (and every client twice).
    `select r.*, sub.account_code as subscriber_account,
            (select count(*) from subscribers s where s.referred_by = r.id) as clients_referred,
            coalesce((select sum(rc.amount) from referral_commissions rc where rc.referrer_id = r.id and rc.status='owed'), 0) as owed,
            coalesce((select sum(rc.amount) from referral_commissions rc where rc.referrer_id = r.id and rc.status='paid'), 0) as paid
       from referrers r
       left join subscribers sub on sub.id = r.subscriber_id
      where r.tenant_id=$1
      order by r.created_at desc`,
    [req.tenant.id]);
  res.json(rows);
}));

app.post('/api/referrers', requirePermission('referrers.manage'), wrap(async (req, res) => {
  const { name, phone, staffId, subscriberId, commissionType = 'percent', commissionRate = 0, notes } = req.body ?? {};
  if (!String(name ?? '').trim()) return res.status(400).json({ error: 'Name is required' });
  if (!['percent', 'fixed'].includes(commissionType)) {
    return res.status(400).json({ error: 'commissionType must be percent or fixed' });
  }
  if (staffId && subscriberId) {
    return res.status(400).json({ error: 'A referrer is staff, an existing customer, or external — not more than one at once' });
  }
  const rate = Number(commissionRate);
  if (!Number.isFinite(rate) || rate < 0) return res.status(400).json({ error: 'Enter a valid commission rate' });
  if (commissionType === 'percent' && rate > 100) {
    return res.status(400).json({ error: 'A percentage commission cannot be over 100%' });
  }

  // Scoped to this tenant, the same guarantee every other foreign key taken
  // bare off a request body carries on this platform.
  if (staffId) {
    const { rowCount } = await pool.query(
      'select 1 from staff where id=$1 and tenant_id=$2', [staffId, req.tenant.id]);
    if (!rowCount) return res.status(404).json({ error: 'No such staff member' });
  }
  if (subscriberId) {
    const { rowCount } = await pool.query(
      'select 1 from subscribers where id=$1 and tenant_id=$2', [subscriberId, req.tenant.id]);
    if (!rowCount) return res.status(404).json({ error: 'No such client' });
  }

  const { rows: [r] } = await pool.query(
    `insert into referrers (tenant_id, staff_id, subscriber_id, name, phone, commission_type, commission_rate, notes)
     values ($1,$2,$3,$4,$5,$6,$7,$8) returning *, 0 as clients_referred, 0 as owed, 0 as paid`,
    [req.tenant.id, staffId || null, subscriberId || null, String(name).trim(), phone || null, commissionType, rate, notes || null]);
  res.json(r);
}));

app.put('/api/referrers/:id', requirePermission('referrers.manage'), wrap(async (req, res) => {
  const { name, phone, commissionType, commissionRate, notes } = req.body ?? {};
  if (commissionType && !['percent', 'fixed'].includes(commissionType)) {
    return res.status(400).json({ error: 'commissionType must be percent or fixed' });
  }
  if (commissionRate !== undefined) {
    const rate = Number(commissionRate);
    if (!Number.isFinite(rate) || rate < 0) return res.status(400).json({ error: 'Enter a valid commission rate' });
    if ((commissionType ?? 'percent') === 'percent' && rate > 100) {
      return res.status(400).json({ error: 'A percentage commission cannot be over 100%' });
    }
  }
  const { rows: [r] } = await pool.query(
    `update referrers set
       name=coalesce(nullif($3,''), name),
       phone=coalesce($4, phone),
       commission_type=coalesce($5, commission_type),
       commission_rate=coalesce($6, commission_rate),
       notes=coalesce($7, notes)
     where id=$1 and tenant_id=$2 returning *`,
    [req.params.id, req.tenant.id, name ?? '', phone ?? null,
     commissionType ?? null, commissionRate ?? null, notes ?? null]);
  if (!r) return res.status(404).json({ error: 'No such referrer' });
  res.json(r);
}));

app.delete('/api/referrers/:id', requirePermission('referrers.manage'), wrap(async (req, res) => {
  // Referred clients keep their history (referred_by -> null on delete, per
  // the FK) and any commission already recorded stays exactly as it was —
  // deleting the referrer is about not offering them for new referrals
  // going forward, not erasing what already happened.
  await pool.query('delete from referrers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  res.json({ ok: true });
}));

/** Everything owed to one referrer — the drawer behind View. */
app.get('/api/referrers/:id/commissions', wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select rc.*, s.name as subscriber_name, s.account_code
       from referral_commissions rc
       join subscribers s on s.id = rc.subscriber_id
      where rc.referrer_id=$1 and rc.tenant_id=$2
      order by rc.created_at desc`,
    [req.params.id, req.tenant.id]);
  res.json(rows);
}));

app.post('/api/referral-commissions/:id/mark-paid', requirePermission('referrers.manage'), wrap(async (req, res) => {
  const { rows: [c] } = await pool.query(
    `update referral_commissions set status='paid', paid_at=now()
      where id=$1 and tenant_id=$2 and status='owed' returning *`,
    [req.params.id, req.tenant.id]);
  if (!c) return res.status(404).json({ error: 'No such owed commission' });
  res.json(c);
}));

// ── expenses ────────────────────────────────
app.get('/api/expenses', requirePermission('expenses.view'), wrap(async (req, res) => {
  const { status } = req.query;
  const { rows } = await pool.query(
    `select e.id, e.tenant_id, e.category, e.description, e.amount, e.paid_to, e.staff_id,
            e.status, e.created_by, e.approved_by, e.paid_at, e.created_at,
            (e.receipt_data is not null) as has_receipt,
            e.supplier_id, e.recurring_bill_id, e.payout_id, e.reference, e.paid_in,
            e.pay_state, e.pay_error, e.pay_method, e.pay_reference, e.pay_requested_by, e.pay_requested_at,
            (select name from staff rq where rq.id = e.pay_requested_by) as pay_requested_by_name,
            sup.paybill as supplier_paybill, sup.till_number as supplier_till, sup.phone as supplier_phone,
            to_char(e.due_date, 'YYYY-MM-DD') as due_date,
            cs.name as created_by_name, ap.name as approved_by_name, sf.name as staff_name,
            sup.name as supplier_name
       from expenses e
       left join staff cs on cs.id = e.created_by
       left join staff ap on ap.id = e.approved_by
       left join staff sf on sf.id = e.staff_id
       left join suppliers sup on sup.id = e.supplier_id
      where e.tenant_id=$1 ${status ? 'and e.status=$2' : ''}
      order by e.created_at desc`,
    status ? [req.tenant.id, status] : [req.tenant.id]);
  res.json(rows);
}));

app.post('/api/expenses', requirePermission('expenses.edit'), wrap(async (req, res) => {
  const { category, description, amount, paidTo, staffId, supplierId, dueDate, reference, spentOn } = req.body ?? {};
  const value = Number(amount);
  if (!category || !(value > 0)) return res.status(400).json({ error: 'category and a positive amount are required' });
  if (staffId) {
    const { rowCount } = await pool.query('select 1 from staff where id=$1 and tenant_id=$2', [staffId, req.tenant.id]);
    if (!rowCount) return res.status(404).json({ error: 'No such staff member' });
  }
  let supplierName = null;
  if (supplierId) {
    const { rows: [sp] } = await pool.query('select name from suppliers where id=$1 and tenant_id=$2', [supplierId, req.tenant.id]);
    if (!sp) return res.status(404).json({ error: 'No such supplier' });
    supplierName = sp.name;
  }
  const due = /^\d{4}-\d{2}-\d{2}$/.test(String(dueDate ?? '')) ? dueDate : null;
  // The day it was actually spent, from the expenses calendar: stored as when it was logged, so it lands on that day everywhere.
  let spentAt = null;
  if (spentOn) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(spentOn))) return res.status(400).json({ error: 'spentOn must be a date' });
    const { rows: [d] } = await pool.query("select ($1::date <= (now() at time zone 'Africa/Nairobi')::date and $1::date > (now() at time zone 'Africa/Nairobi')::date - 1830) as ok", [spentOn]);
    if (!d.ok) return res.status(400).json({ error: 'That date is in the future or too far back.' });
    spentAt = `${spentOn}T12:00:00+03:00`;
  }
  const { rows: [e] } = await pool.query(
    `insert into expenses (tenant_id, category, description, amount, paid_to, staff_id, created_by, supplier_id, due_date, reference, created_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, coalesce($11::timestamptz, now()))
     returning id, tenant_id, category, description, amount, paid_to, staff_id, status, created_by, approved_by, paid_at, created_at,
               supplier_id, reference, to_char(due_date, 'YYYY-MM-DD') as due_date`,
    [req.tenant.id, String(category).trim(), description || null, value, paidTo || supplierName || null, staffId || null,
      req.session?.staff_id ?? null, supplierId || null, due, cleanText(reference), spentAt]);
  res.json(e);
}));

app.put('/api/expenses/:id', requirePermission('expenses.edit'), wrap(async (req, res) => {
  const { category, description, amount, paidTo } = req.body ?? {};
  const { rows: [e] } = await pool.query(
    `update expenses set
       category=coalesce(nullif($3,''), category),
       description=coalesce($4, description),
       amount=coalesce($5, amount),
       paid_to=coalesce($6, paid_to)
     where id=$1 and tenant_id=$2 and status='pending' returning *`,
    [req.params.id, req.tenant.id, category ?? '', description ?? null,
     amount != null ? Number(amount) : null, paidTo ?? null]);
  if (!e) return res.status(404).json({ error: 'No such pending expense' });
  res.json(e);
}));

app.delete('/api/expenses/:id', requirePermission('expenses.edit'), wrap(async (req, res) => {
  const { rowCount } = await pool.query(
    "delete from expenses where id=$1 and tenant_id=$2 and status='pending'", [req.params.id, req.tenant.id]);
  if (!rowCount) return res.status(409).json({ error: 'Only a pending expense can be deleted' });
  res.json({ ok: true });
}));

// Approve marks it ready to pay (or fold into a payroll run as an
// expense_reimbursement line); it does not move money by itself — that
// still needs either a manual "mark paid" here or a payroll run.
app.post('/api/expenses/:id/approve', requirePermission('expenses.approve'), wrap(async (req, res) => {
  const { rows: [e] } = await pool.query(
    `update expenses set status='approved', approved_by=$3
      where id=$1 and tenant_id=$2 and status='pending' returning *`,
    [req.params.id, req.tenant.id, req.session?.staff_id ?? null]);
  if (!e) return res.status(404).json({ error: 'No such pending expense' });
  res.json(e);
}));

app.post('/api/expenses/:id/mark-paid', requirePermission('expenses.approve'), wrap(async (req, res) => {
  // Paid some other way than the Pay button: the M-Pesa transaction code, if there is one, is kept with the expense.
  const code = String(req.body?.mpesaCode ?? '').trim().toUpperCase();
  if (code && !/^[A-Z0-9]{8,12}$/.test(code)) return res.status(400).json({ error: 'That does not look like an M-Pesa transaction code (for example SGH7K2L9QX).' });
  const { rows: [e] } = await pool.query(
    `update expenses set status='paid', paid_at=now(), pay_state=null, pay_error=null, pay_reference=coalesce($3, pay_reference)
      where id=$1 and tenant_id=$2 and status='approved' and pay_state is distinct from 'processing' returning *`,
    [req.params.id, req.tenant.id, code || null]);
  if (!e) return res.status(404).json({ error: 'No such approved expense, or an M-Pesa payment for it is still on its way.' });
  res.json(e);
}));

/**
 * Pay an approved expense straight from the tenant's own M-Pesa paybill: to a supplier's
 * paybill (with its account number) or till, or to a phone (a staff member being
 * reimbursed, or a supplier who takes M-Pesa). It goes out on the tenant's own Daraja
 * app, never the platform's, and needs the initiator set up under Settings → Payment
 * gateways, the same as payroll.
 *
 * The expense is marked 'paid' only when M-Pesa's result says the money moved
 * (daraja.js /b2c-result). Until then it is 'processing' and cannot be sent again, so a
 * double click or a slow answer cannot pay twice; a refusal leaves it approved, with
 * the reason on it, to retry or to mark paid by hand.
 */
async function handleExpensePay(req, res, approving) {
  const { rows: [e] } = await pool.query(
    `select e.*, sup.name as supplier_name, sup.phone as supplier_phone, sup.paybill, sup.till_number, sup.account_ref,
            coalesce(hp.payout_phone, sf.phone) as staff_phone
       from expenses e
       left join suppliers sup on sup.id = e.supplier_id
       left join staff sf on sf.id = e.staff_id
       left join hr_profiles hp on hp.staff_id = e.staff_id
      where e.id=$1 and e.tenant_id=$2`, [req.params.id, req.tenant.id]);
  if (!e) return res.status(404).json({ error: 'No such expense' });
  if (e.status !== 'approved') return res.status(409).json({ error: 'Approve the expense before paying it.' });
  if (e.pay_state === 'processing') return res.status(409).json({ error: 'A payment for this expense is already on its way.' });
  if (approving && e.pay_state !== 'awaiting') return res.status(409).json({ error: 'There is no payment waiting for approval on this expense.' });
  const myId = req.session?.staff_id ?? null;

  const amount = Number(e.amount);
  if (!Number.isInteger(amount) || amount < 1) {
    return res.status(400).json({ error: 'M-Pesa pays whole shillings. Change the amount to a whole number first.' });
  }

  const digits = (s) => String(s ?? '').replace(/[^0-9]/g, '');
  const body = approving ? (e.pay_request ?? {}) : (req.body ?? {});
  const phone = body.phone || (e.staff_id ? e.staff_phone : null) || e.supplier_phone || null;
  const method = body.method
    || (e.staff_id ? 'phone' : e.paybill ? 'paybill' : e.till_number ? 'till' : phone ? 'phone' : null);
  if (!method) {
    return res.status(400).json({ error: 'There is nowhere to send this: give the supplier a paybill, till or phone, or enter a phone number.' });
  }

  const remarks = `${e.category ?? 'Expense'}${e.supplier_name ? ` - ${e.supplier_name}` : ''}`.slice(0, 90);
  let send;
  if (method === 'paybill') {
    const partyB = digits(body.destination || e.paybill);
    const accountRef = String(body.accountRef || e.account_ref || '').trim();
    if (!/^[0-9]{5,7}$/.test(partyB)) return res.status(400).json({ error: 'That paybill number does not look right.' });
    if (!accountRef) return res.status(400).json({ error: 'A paybill payment needs the account number to quote.' });
    send = () => mpesa.b2b(req.tenant.id, { amount, partyB, accountReference: accountRef, remarks });
  } else if (method === 'till') {
    const partyB = digits(body.destination || e.till_number);
    if (!/^[0-9]{5,7}$/.test(partyB)) return res.status(400).json({ error: 'That till number does not look right.' });
    send = () => mpesa.b2b(req.tenant.id, { amount, partyB, remarks });
  } else if (method === 'phone') {
    const msisdn = mpesa.normalise(phone ?? '');
    if (!/^254[17][0-9]{8}$/.test(String(msisdn))) return res.status(400).json({ error: 'That phone number does not look right.' });
    send = () => mpesa.b2c(req.tenant.id, { phone: msisdn, amount, remarks, occasion: e.reference ?? '' });
  } else {
    return res.status(400).json({ error: 'Pay by paybill, till or phone.' });
  }

  if (!approving) {
    // Two owners: this only records the request. Nothing is sent until a different owner approves it.
    const { rows: [asked] } = await pool.query(
      `update expenses set pay_state='awaiting', pay_method=$3, pay_error=null, pay_request=$4,
              pay_requested_by=$5, pay_requested_at=now()
        where id=$1 and tenant_id=$2 and status='approved' and pay_state is distinct from 'processing' returning id`,
      [e.id, req.tenant.id, method, JSON.stringify(body), myId]);
    if (!asked) return res.status(409).json({ error: 'A payment for this expense is already on its way.' });
    return res.json({ ok: true, state: 'awaiting', method });
  }

  // The person who asked for a payment cannot also release it. If nobody else could approve (a sole
  // owner), the request may be released by the same person, so a one-owner business is not locked out.
  if (e.pay_requested_by && e.pay_requested_by === myId) {
    const { rows: [o] } = await pool.query(
      "select count(*)::int as n from staff where tenant_id=$1 and role='owner' and id <> $2", [req.tenant.id, myId]);
    if (o.n > 0) return res.status(403).json({ error: 'You asked for this payment, so another owner has to approve it.' });
  }

  // Claimed before anything is sent: only one request can move it to 'processing'.
  const { rows: [claimed] } = await pool.query(
    `update expenses set pay_state='processing', pay_method=$3, pay_error=null
      where id=$1 and tenant_id=$2 and status='approved' and pay_state = 'awaiting' returning id`,
    [e.id, req.tenant.id, method]);
  if (!claimed) return res.status(409).json({ error: 'A payment for this expense is already on its way.' });

  try {
    const r = await send();
    await pool.query('update expenses set pay_conversation_id=$2 where id=$1', [e.id, r.conversationId]);
    res.json({ ok: true, state: 'processing', method });
  } catch (err) {
    await pool.query("update expenses set pay_state='failed', pay_error=$2 where id=$1", [e.id, String(err.message ?? err).slice(0, 300)]);
    res.status(502).json({ error: err.message ?? 'M-Pesa refused the payment.' });
  }
}

app.post('/api/expenses/:id/pay', requirePermission('expenses.pay'), wrap((req, res) => handleExpensePay(req, res, false)));

// A different owner releases a requested payment; only then does the money move.
app.post('/api/expenses/:id/pay/approve', requirePermission('expenses.pay_approve'), wrap((req, res) => handleExpensePay(req, res, true)));

// Withdraw a request that is still waiting: whoever asked for it, or any approver, may cancel it.
app.post('/api/expenses/:id/pay/cancel', requirePermission('expenses.pay'), wrap(async (req, res) => {
  const { rows: [c] } = await pool.query(
    `update expenses set pay_state=null, pay_request=null, pay_requested_by=null, pay_requested_at=null, pay_error=null
      where id=$1 and tenant_id=$2 and pay_state='awaiting' returning id`, [req.params.id, req.tenant.id]);
  if (!c) return res.status(409).json({ error: 'There is no payment waiting on this expense.' });
  res.json({ ok: true });
}));

const RECEIPT_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'application/pdf']);
// A phone-camera receipt photo comfortably fits under 5MB raw; base64'd
// (~+33%) that's still well inside express.json()'s bumped body limit below.
const RECEIPT_MAX_BYTES = 5 * 1024 * 1024;

app.put('/api/expenses/:id/receipt', requirePermission('expenses.edit'), wrap(async (req, res) => {
  const dataUrl = String(req.body?.dataUrl ?? '');
  const m = /^data:([\w./+-]+);base64,(.+)$/.exec(dataUrl);
  if (!m) return res.status(400).json({ error: 'Not a recognisable file.' });
  const [, mime, b64] = m;
  if (!RECEIPT_MIME.has(mime)) return res.status(400).json({ error: 'Use a PNG, JPEG, WebP or PDF file.' });
  const buf = Buffer.from(b64, 'base64');
  if (buf.length > RECEIPT_MAX_BYTES) {
    return res.status(400).json({ error: `That file is too large — keep it under ${Math.round(RECEIPT_MAX_BYTES / 1024 / 1024)}MB.` });
  }
  const { rowCount } = await pool.query(
    'update expenses set receipt_data=$3, receipt_mime=$4 where id=$1 and tenant_id=$2',
    [req.params.id, req.tenant.id, buf, mime]);
  if (!rowCount) return res.status(404).json({ error: 'No such expense' });
  res.json({ ok: true });
}));

app.get('/api/expenses/:id/receipt', requirePermission('expenses.view'), wrap(async (req, res) => {
  const { rows: [row] } = await pool.query(
    'select receipt_data, receipt_mime from expenses where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!row?.receipt_mime) return res.status(404).end();
  res.type(row.receipt_mime).send(row.receipt_data);
}));

// ── profit and loss ─────────────────────────
/**
 * Money in against money out, month by month, on a cash basis: income is what
 * was actually received (applied payments, split the way the Dashboard splits
 * it — PPPoE is a payment on a client's account, hotspot is a voucher sale),
 * and expenses count when they are PAID, not when they were logged. An
 * unpaid bill is shown separately as still to come rather than dragging a
 * month's profit down before the money has left.
 *
 * Months are Nairobi months. Nairobi has no daylight saving, so a month
 * starts at 00:00 at a fixed +03:00.
 */
app.get('/api/reports/profit-loss', requirePermission('profitloss.view'), wrap(async (req, res) => {
  const count = Math.min(Math.max(parseInt(req.query.months, 10) || 6, 1), 24);

  // The last `count` Nairobi months, oldest first.
  const nowNairobi = new Date(Date.now() + 3 * 3600 * 1000);
  let y = nowNairobi.getUTCFullYear();
  let m = nowNairobi.getUTCMonth();   // 0-based
  const months = [];
  for (let i = 0; i < count; i++) {
    months.unshift(`${y}-${String(m + 1).padStart(2, '0')}`);
    m -= 1;
    if (m < 0) { m = 11; y -= 1; }
  }
  const startsAt = `${months[0]}-01T00:00:00+03:00`;
  const [ly, lm] = months[months.length - 1].split('-').map(Number);
  const endsAt = `${lm === 12 ? ly + 1 : ly}-${String(lm === 12 ? 1 : lm + 1).padStart(2, '0')}-01T00:00:00+03:00`;

  const { rows: income } = await pool.query(
    `select to_char(p.received_at at time zone 'Africa/Nairobi', 'YYYY-MM') as month,
            coalesce(sum(p.amount) filter (where p.service = 'pppoe'), 0) as pppoe,
            coalesce(sum(p.amount) filter (where p.service = 'hotspot'), 0) as hotspot,
            coalesce(sum(p.amount) filter (where p.service is null), 0) as other
       from payments p
      where p.tenant_id = $1 and p.status = 'applied'
        and p.received_at >= $2 and p.received_at < $3
      group by 1`,
    [req.tenant.id, startsAt, endsAt]);

  const { rows: spent } = await pool.query(
    `select to_char(coalesce(e.paid_at, e.created_at) at time zone 'Africa/Nairobi', 'YYYY-MM') as month,
            e.category, sum(e.amount) as amount
       from expenses e
      where e.tenant_id = $1 and e.status = 'paid'
        and coalesce(e.paid_at, e.created_at) >= $2 and coalesce(e.paid_at, e.created_at) < $3
      group by 1, 2`,
    [req.tenant.id, startsAt, endsAt]);

  const { rows: [owed] } = await pool.query(
    `select coalesce(sum(amount), 0) as amount, count(*)::int as n
       from expenses where tenant_id = $1 and status in ('pending','approved')`, [req.tenant.id]);

  const incomeBy = Object.fromEntries(income.map((r) => [r.month, r]));
  const categories = new Set();
  const spendBy = {};
  for (const r of spent) {
    categories.add(r.category);
    (spendBy[r.month] ??= {})[r.category] = Number(r.amount);
  }

  const rows = months.map((month) => {
    const i = incomeBy[month] ?? {};
    const pppoe = Number(i.pppoe ?? 0);
    const hotspot = Number(i.hotspot ?? 0);
    const other = Number(i.other ?? 0);
    const byCategory = spendBy[month] ?? {};
    const expenses = Object.values(byCategory).reduce((n, v) => n + v, 0);
    const total = pppoe + hotspot + other;
    return { month, pppoe, hotspot, other, income: total, expenses, profit: total - expenses, byCategory };
  });

  res.json({
    months, rows, categories: [...categories].sort(),
    stillToPay: { amount: Number(owed.amount), count: owed.n },
  });
}));

// ── suppliers ───────────────────────────────
// Who the business pays. Totals come from the expense log, so a supplier's
// "outstanding" is what has been logged against them but not yet paid.
const SUPPLIER_FIELDS = ['name', 'category', 'contactName', 'phone', 'email', 'paybill', 'tillNumber', 'accountRef', 'kraPin', 'notes'];
const cleanText = (v) => (v == null ? null : (String(v).trim() || null));

app.get('/api/suppliers', requirePermission('suppliers.view'), wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select sp.*, x.paid_total, x.outstanding, x.expense_count, x.last_paid_at
       from suppliers sp
       left join lateral (
         select coalesce(sum(e.amount) filter (where e.status = 'paid'), 0) as paid_total,
                coalesce(sum(e.amount) filter (where e.status in ('pending','approved')), 0) as outstanding,
                count(*)::int as expense_count,
                max(e.paid_at) as last_paid_at
           from expenses e where e.supplier_id = sp.id) x on true
      where sp.tenant_id = $1
      order by sp.active desc, lower(sp.name)`, [req.tenant.id]);
  res.json(rows);
}));

app.post('/api/suppliers', requirePermission('suppliers.edit'), wrap(async (req, res) => {
  const b = req.body ?? {};
  const name = cleanText(b.name);
  if (!name) return res.status(400).json({ error: 'A supplier needs a name' });
  try {
    const { rows: [s] } = await pool.query(
      `insert into suppliers (tenant_id, name, category, contact_name, phone, email, paybill, till_number, account_ref, kra_pin, notes)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning *`,
      [req.tenant.id, name, cleanText(b.category), cleanText(b.contactName), cleanText(b.phone), cleanText(b.email),
        cleanText(b.paybill), cleanText(b.tillNumber), cleanText(b.accountRef), cleanText(b.kraPin), cleanText(b.notes)]);
    res.json(s);
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'You already have a supplier with that name' });
    throw e;
  }
}));

app.put('/api/suppliers/:id', requirePermission('suppliers.edit'), wrap(async (req, res) => {
  const b = req.body ?? {};
  const name = cleanText(b.name);
  if (!name) return res.status(400).json({ error: 'A supplier needs a name' });
  try {
    const { rows: [s] } = await pool.query(
      `update suppliers set name=$3, category=$4, contact_name=$5, phone=$6, email=$7, paybill=$8,
              till_number=$9, account_ref=$10, kra_pin=$11, notes=$12, active=coalesce($13, active)
        where id=$1 and tenant_id=$2 returning *`,
      [req.params.id, req.tenant.id, name, cleanText(b.category), cleanText(b.contactName), cleanText(b.phone),
        cleanText(b.email), cleanText(b.paybill), cleanText(b.tillNumber), cleanText(b.accountRef),
        cleanText(b.kraPin), cleanText(b.notes), typeof b.active === 'boolean' ? b.active : null]);
    if (!s) return res.status(404).json({ error: 'No such supplier' });
    res.json(s);
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'You already have a supplier with that name' });
    throw e;
  }
}));

app.delete('/api/suppliers/:id', requirePermission('suppliers.edit'), wrap(async (req, res) => {
  const { rows: [used] } = await pool.query(
    'select count(*)::int as n from expenses where supplier_id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (used.n > 0) {
    return res.status(409).json({ error: `This supplier has ${used.n} expense${used.n === 1 ? '' : 's'} on record — archive it instead of deleting it.` });
  }
  const { rowCount } = await pool.query('delete from suppliers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!rowCount) return res.status(404).json({ error: 'No such supplier' });
  res.json({ ok: true });
}));

// ── monthly bills ───────────────────────────
// Recurring templates; the daily job (bills.js) turns each into that month's
// pending expense. Deleting one leaves the expenses it already produced.
async function readBillBody(req, res) {
  const b = req.body ?? {};
  const name = cleanText(b.name);
  const category = cleanText(b.category);
  const amount = Number(b.amount);
  const day = Number(b.dayOfMonth);
  if (!name || !category) { res.status(400).json({ error: 'A bill needs a name and a category' }); return null; }
  if (!(amount > 0)) { res.status(400).json({ error: 'Enter a positive amount' }); return null; }
  if (!Number.isInteger(day) || day < 1 || day > 31) { res.status(400).json({ error: 'Day of month must be 1 to 31' }); return null; }
  if (b.supplierId) {
    const { rowCount } = await pool.query('select 1 from suppliers where id=$1 and tenant_id=$2', [b.supplierId, req.tenant.id]);
    if (!rowCount) { res.status(404).json({ error: 'No such supplier' }); return null; }
  }
  return { name, category, amount, day, supplierId: b.supplierId || null, notes: cleanText(b.notes),
           payee: cleanText(b.payee), paidIn: b.paidIn === 'vouchers' ? 'vouchers' : 'money' };
}

app.get('/api/bills', requirePermission('bills.view'), wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select b.*, sp.name as supplier_name,
            (select max(e.bill_month) from expenses e where e.recurring_bill_id = b.id) as last_month
       from recurring_bills b
       left join suppliers sp on sp.id = b.supplier_id
      where b.tenant_id = $1
      order by b.active desc, b.day_of_month, lower(b.name)`, [req.tenant.id]);
  res.json(rows);
}));

/**
 * Which month each bill was paid, for the month-by-month grid. A bill's entry for a month is its expense with that bill_month, so this is
 * only the expense log read from the bills' side. Two years back is plenty and keeps the answer small.
 */
app.get('/api/bills/months', requirePermission('bills.view'), wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select e.id, e.recurring_bill_id as bill_id, to_char(e.bill_month, 'YYYY-MM') as month, e.status, e.amount,
            to_char(e.paid_at at time zone 'Africa/Nairobi', 'YYYY-MM-DD') as paid_on,
            (e.pay_method is not null or e.pay_state is not null) as paid_by_mpesa
       from expenses e
      where e.tenant_id = $1 and e.recurring_bill_id is not null
        and e.bill_month >= date_trunc('month', now() at time zone 'Africa/Nairobi')::date - interval '23 months'`,
    [req.tenant.id]);
  res.json(rows);
}));

const GRID_MARK = 'Marked paid in the monthly grid';

/**
 * Mark one month of a monthly bill paid (or undo it). Creates that month's expense if the daily job never did (an older month, or a bill
 * that was paid before it was entered here), or settles the pending/approved one that is there. An entry paid through M-Pesa cannot be
 * undone from here, and one that is on its way is left alone. Same permission as approving an expense: it records that money was paid.
 */
app.post('/api/bills/:id/month-paid', requirePermission('expenses.approve'), wrap(async (req, res) => {
  const month = String(req.body?.month ?? '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: 'month must look like 2026-10' });
  const first = `${month}-01`;
  const { rows: [range] } = await pool.query(
    `select ($1::date <= date_trunc('month', now() at time zone 'Africa/Nairobi')::date + interval '1 month') as not_far_ahead,
            ($1::date >= date_trunc('month', now() at time zone 'Africa/Nairobi')::date - interval '23 months') as not_too_old`, [first]);
  if (!range.not_far_ahead || !range.not_too_old) return res.status(400).json({ error: 'That month is outside the last two years.' });

  const { rows: [bill] } = await pool.query('select id from recurring_bills where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!bill) return res.status(404).json({ error: 'No such bill' });

  const paid = req.body?.paid !== false;
  const { rows: [have] } = await pool.query(
    'select id, status, reference, pay_method, pay_state from expenses where recurring_bill_id=$1 and bill_month=$2::date and tenant_id=$3',
    [bill.id, first, req.tenant.id]);

  if (!paid) {
    if (!have || have.status !== 'paid') return res.status(404).json({ error: 'That month is not marked paid.' });
    if (have.pay_method || have.pay_state) return res.status(409).json({ error: 'That month was paid through M-Pesa and cannot be undone here.' });
    if (have.reference === GRID_MARK) await pool.query('delete from expenses where id=$1', [have.id]);
    else await pool.query("update expenses set status='approved', paid_at=null where id=$1", [have.id]);
    return res.json({ ok: true });
  }

  if (have?.status === 'paid') return res.json({ ok: true, unchanged: true });
  if (have?.pay_state === 'processing') return res.status(409).json({ error: 'A payment for that month is already on its way.' });

  const paidOn = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.paidOn ?? '')) ? req.body.paidOn : null;
  if (paidOn) {
    const { rows: [d] } = await pool.query("select ($1::date <= (now() at time zone 'Africa/Nairobi')::date) as ok", [paidOn]);
    if (!d.ok) return res.status(400).json({ error: 'The payment date cannot be in the future.' });
  }
  const paidAt = paidOn ? `${paidOn}T12:00:00+03:00` : null;
  const staffId = req.session?.staff_id ?? null;
  if (have) {
    await pool.query(
      `update expenses set status='paid', paid_at=coalesce($2::timestamptz, now()), approved_by=coalesce(approved_by, $3::uuid) where id=$1`,
      [have.id, paidAt, staffId]);
    return res.json({ ok: true });
  }
  await pool.query(
    `insert into expenses (tenant_id, category, description, amount, paid_to, supplier_id, recurring_bill_id, bill_month, due_date,
                           status, approved_by, paid_at, reference, paid_in)
     select b.tenant_id, b.category, b.name, b.amount, coalesce(sp.name, b.payee), b.supplier_id, b.id, $3::date,
            least($3::date + (b.day_of_month - 1), ($3::date + interval '1 month' - interval '1 day')::date),
            'paid', $4::uuid, coalesce($5::timestamptz, now()), $6, b.paid_in
       from recurring_bills b left join suppliers sp on sp.id = b.supplier_id
      where b.id = $1 and b.tenant_id = $2
     on conflict (recurring_bill_id, bill_month) where recurring_bill_id is not null do nothing`,
    [bill.id, req.tenant.id, first, staffId, paidAt, GRID_MARK]);
  res.json({ ok: true });
}));

app.post('/api/bills', requirePermission('bills.edit'), wrap(async (req, res) => {
  const v = await readBillBody(req, res);
  if (!v) return;
  const { rows: [bill] } = await pool.query(
    `insert into recurring_bills (tenant_id, name, category, supplier_id, amount, day_of_month, notes, payee, paid_in)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *`,
    [req.tenant.id, v.name, v.category, v.supplierId, v.amount, v.day, v.notes, v.payee, v.paidIn]);
  // If it is already within three days of its due day this month, the entry
  // should be there now rather than after tomorrow morning's job.
  const made = await generateDueBills({ tenantId: req.tenant.id });
  res.json({ ...bill, generated: made.length });
}));

app.put('/api/bills/:id', requirePermission('bills.edit'), wrap(async (req, res) => {
  // Pausing sends only { active }, so the full-body checks apply to edits only.
  if (Object.keys(req.body ?? {}).length === 1 && typeof req.body.active === 'boolean') {
    const { rows: [bill] } = await pool.query(
      'update recurring_bills set active=$3 where id=$1 and tenant_id=$2 returning *',
      [req.params.id, req.tenant.id, req.body.active]);
    if (!bill) return res.status(404).json({ error: 'No such bill' });
    return res.json(bill);
  }
  const v = await readBillBody(req, res);
  if (!v) return;
  const { rows: [bill] } = await pool.query(
    `update recurring_bills set name=$3, category=$4, supplier_id=$5, amount=$6, day_of_month=$7, notes=$8, payee=$9, paid_in=$10
      where id=$1 and tenant_id=$2 returning *`,
    [req.params.id, req.tenant.id, v.name, v.category, v.supplierId, v.amount, v.day, v.notes, v.payee, v.paidIn]);
  if (!bill) return res.status(404).json({ error: 'No such bill' });
  // An entry copies the bill's supplier on the day it is made. One made before the supplier was chosen kept nobody to pay, so
  // "Pay via M-Pesa" asked for a phone number although the bill now names a supplier. Entries still waiting to be paid follow the bill.
  await pool.query(
    `update expenses e
        set supplier_id = b.supplier_id,
            paid_to = coalesce((select sp.name from suppliers sp where sp.id = b.supplier_id), b.payee, e.paid_to)
       from recurring_bills b
      where b.id = $1 and b.tenant_id = $2 and e.recurring_bill_id = b.id and e.tenant_id = b.tenant_id
        and e.status in ('pending','approved') and e.pay_state is null`,
    [bill.id, req.tenant.id]);
  res.json(bill);
}));

app.delete('/api/bills/:id', requirePermission('bills.edit'), wrap(async (req, res) => {
  const { rowCount } = await pool.query('delete from recurring_bills where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!rowCount) return res.status(404).json({ error: 'No such bill' });
  res.json({ ok: true });
}));

// ── HR ──────────────────────────────────────
app.get('/api/hr/profiles', requirePermission('hr.view'), wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select s.id as staff_id, s.name, s.phone, s.role,
            hp.employee_no, hp.base_salary, hp.salary_frequency, hp.payout_method,
            hp.payout_phone, hp.employment_status, hp.hired_at, hp.badge_expires_at, hp.contract_ends_at
       from staff s
       left join hr_profiles hp on hp.staff_id = s.id
      where s.tenant_id=$1 and s.role <> 'platform_admin'
      order by s.name`,
    [req.tenant.id]);
  res.json(rows);
}));

/**
 * Next employee number in sequence for this tenant — offered rather than
 * required, since a tenant may already run its own numbering (payroll
 * system, physical badge stock printed in advance) that this would only
 * collide with. Only ever looks at its own EMP-NNN pattern, so a tenant
 * using a different scheme is left alone rather than having its numbers
 * reinterpreted.
 */
app.get('/api/hr/profiles/new-employee-no', requirePermission('hr.edit'), wrap(async (req, res) => {
  const { rows: [{ next }] } = await pool.query(
    `select coalesce(max(substring(employee_no from 5)::int), 0) + 1 as next
       from hr_profiles where tenant_id=$1 and employee_no ~ '^EMP-[0-9]+$'`,
    [req.tenant.id]);
  res.json({ employeeNo: `EMP-${String(next).padStart(3, '0')}` });
}));

app.put('/api/hr/profiles/:staffId', requirePermission('hr.edit'), wrap(async (req, res) => {
  const { employeeNo, baseSalary, salaryFrequency, payoutMethod, payoutPhone, employmentStatus, hiredAt, badgeExpiresAt, contractEndsAt } = req.body ?? {};
  if (contractEndsAt && !/^\d{4}-\d{2}-\d{2}$/.test(String(contractEndsAt))) return res.status(400).json({ error: 'The contract end date must be a date.' });
  // The badge and the contract end together: one date, whichever of the two was sent.
  const endsAt = contractEndsAt !== undefined ? (contractEndsAt || null) : badgeExpiresAt !== undefined ? (badgeExpiresAt || null) : undefined;
  const { rowCount: exists } = await pool.query(
    'select 1 from staff where id=$1 and tenant_id=$2', [req.params.staffId, req.tenant.id]);
  if (!exists) return res.status(404).json({ error: 'No such staff member' });
  if (salaryFrequency && !['monthly', 'weekly'].includes(salaryFrequency)) {
    return res.status(400).json({ error: 'salaryFrequency must be monthly or weekly' });
  }
  if (payoutMethod && !['manual', 'mpesa'].includes(payoutMethod)) {
    return res.status(400).json({ error: 'payoutMethod must be manual or mpesa' });
  }
  const { rows: [hp] } = await pool.query(
    `insert into hr_profiles (staff_id, tenant_id, employee_no, base_salary, salary_frequency,
       payout_method, payout_phone, employment_status, hired_at, badge_expires_at)
     values ($1,$2,$3,coalesce($4,0),coalesce($5,'monthly'),coalesce($6,'manual'),$7,coalesce($8,'active'),$9,$10)
     on conflict (staff_id) do update set
       employee_no=coalesce($3, hr_profiles.employee_no),
       base_salary=coalesce($4, hr_profiles.base_salary),
       salary_frequency=coalesce($5, hr_profiles.salary_frequency),
       payout_method=coalesce($6, hr_profiles.payout_method),
       payout_phone=coalesce($7, hr_profiles.payout_phone),
       employment_status=coalesce($8, hr_profiles.employment_status),
       hired_at=coalesce($9, hr_profiles.hired_at),
       badge_expires_at=coalesce($10, hr_profiles.badge_expires_at)
     returning *`,
    [req.params.staffId, req.tenant.id, employeeNo ?? null, baseSalary != null ? Number(baseSalary) : null,
     salaryFrequency ?? null, payoutMethod ?? null, payoutPhone ?? null, employmentStatus ?? null, hiredAt ?? null,
     badgeExpiresAt ?? null]);
  // The contract's last day can also be cleared (an open-ended contract), so it is set on its own, not coalesced.
  if (endsAt !== undefined) {
    await pool.query('update hr_profiles set contract_ends_at=$2, badge_expires_at=$2 where staff_id=$1', [req.params.staffId, endsAt]);
    hp.contract_ends_at = endsAt;
    hp.badge_expires_at = endsAt;
  }
  if (employmentStatus && employmentStatus !== 'active') {
    await pool.query('delete from admin_sessions where staff_id=$1', [req.params.staffId]);
  }
  res.json(hp);
}));

// ── payroll ─────────────────────────────────
/**
 * Draft a run: one salary line per active staff member with an hr_profile,
 * plus every staff-earned commission still owed (referral_commissions rows
 * whose referrer is a staff member, not an external/customer referrer —
 * that money already flows through the exact same referrers.staff_id
 * mechanism the Referrers screen uses; payroll just pulls it in rather than
 * duplicating it in a second table).
 */
app.post('/api/payroll/runs', requirePermission('payroll.create'), wrap(async (req, res) => {
  const { periodStart, periodEnd } = req.body ?? {};
  if (!periodStart || !periodEnd) return res.status(400).json({ error: 'periodStart and periodEnd are required' });

  const { rows: [run] } = await pool.query(
    `insert into payroll_runs (tenant_id, period_start, period_end, created_by)
     values ($1,$2,$3,$4) returning *`,
    [req.tenant.id, periodStart, periodEnd, req.session?.staff_id ?? null]);

  const { rows: salaried } = await pool.query(
    `select staff_id, base_salary from hr_profiles
      where tenant_id=$1 and employment_status='active' and base_salary > 0
        and (contract_ends_at is null or contract_ends_at >= $2::date)`,
    [req.tenant.id, periodStart]);
  for (const s of salaried) {
    await pool.query(
      `insert into payroll_items (run_id, staff_id, type, amount, note) values ($1,$2,'salary',$3,$4)`,
      [run.id, s.staff_id, s.base_salary, `Salary ${periodStart} – ${periodEnd}`]);
  }

  // Excludes a commission already pulled into an earlier run (any
  // payroll_item already pointing at it) rather than adding a third
  // referral_commissions.status value — that column's own check constraint
  // only allows owed/paid, and it stays 'owed' here until the payout it
  // ends up in actually pays out (settleStaffCommissions below), same
  // moment referrers.manage's own manual mark-paid route flips it today.
  const { rows: commissions } = await pool.query(
    `select rc.id, r.staff_id, rc.amount from referral_commissions rc
       join referrers r on r.id = rc.referrer_id
      where rc.tenant_id=$1 and rc.status='owed' and r.staff_id is not null
        and coalesce((select employment_status from hr_profiles h where h.staff_id = r.staff_id), 'active') = 'active'
        and not exists (select 1 from payroll_items pi where pi.type='commission' and pi.source_id = rc.id)`,
    [req.tenant.id]);
  for (const c of commissions) {
    await pool.query(
      `insert into payroll_items (run_id, staff_id, type, amount, source_id, note)
       values ($1,$2,'commission',$3,$4,'Referral commission')`,
      [run.id, c.staff_id, c.amount, c.id]);
  }

  res.json({ ...run, salaryLines: salaried.length, commissionLines: commissions.length });
}));

/** Manual line — bonus, deduction, or an approved expense being reimbursed through this run. */
app.post('/api/payroll/runs/:id/items', requirePermission('payroll.create'), wrap(async (req, res) => {
  const { staffId, type, amount, note, expenseId } = req.body ?? {};
  if (!['bonus', 'deduction', 'expense_reimbursement'].includes(type)) {
    return res.status(400).json({ error: 'type must be bonus, deduction, or expense_reimbursement' });
  }
  const { rows: [run] } = await pool.query(
    "select id from payroll_runs where id=$1 and tenant_id=$2 and status='draft'", [req.params.id, req.tenant.id]);
  if (!run) return res.status(404).json({ error: 'No such draft payroll run' });
  const { rowCount: staffOk } = await pool.query(
    'select 1 from staff where id=$1 and tenant_id=$2', [staffId, req.tenant.id]);
  if (!staffOk) return res.status(404).json({ error: 'No such staff member' });
  // Suspended or terminated staff are not paid while suspended: nothing new is added for them.
  const { rows: [hrRow] } = await pool.query('select employment_status from hr_profiles where staff_id=$1', [staffId]);
  if (hrRow && hrRow.employment_status !== 'active') {
    return res.status(409).json({ error: `This staff member is ${hrRow.employment_status}, so nothing can be added for them in payroll.` });
  }

  let value = Number(amount);
  if (!(value > 0)) return res.status(400).json({ error: 'amount must be a positive number' });
  if (type === 'deduction') value = -value;

  if (type === 'expense_reimbursement') {
    const { rowCount } = await pool.query(
      "select 1 from expenses where id=$1 and tenant_id=$2 and status='approved' and staff_id=$3",
      [expenseId, req.tenant.id, staffId]);
    if (!rowCount) return res.status(404).json({ error: 'No matching approved expense for this staff member' });
  }

  const { rows: [item] } = await pool.query(
    `insert into payroll_items (run_id, staff_id, type, amount, source_id, note)
     values ($1,$2,$3,$4,$5,$6) returning *`,
    [req.params.id, staffId, type, value, type === 'expense_reimbursement' ? expenseId : null, note || null]);
  res.json(item);
}));

/**
 * Fix a line before the run is locked — a mistyped amount, a note that needed correcting. Only `amount` and
 * `note`; `type`/`staff_id`/`source_id` are what a line actually is, not something to quietly reclassify, so
 * changing those means deleting the line and adding the right one instead. Draft-only, same as adding a line:
 * approve() snapshots each staff member's total the moment it locks the run, so an edit after that would drift
 * from a payout that may already be on its way.
 */
app.patch('/api/payroll/runs/:id/items/:itemId', requirePermission('payroll.create'), wrap(async (req, res) => {
  const { rows: [existing] } = await pool.query(
    `select pi.id, pi.type from payroll_items pi
       join payroll_runs pr on pr.id = pi.run_id
      where pi.id=$1 and pi.run_id=$2 and pr.tenant_id=$3 and pr.status='draft'`,
    [req.params.itemId, req.params.id, req.tenant.id]);
  if (!existing) return res.status(404).json({ error: 'No such line on a draft run' });

  const sets = [];
  const vals = [req.params.itemId];
  if (req.body?.amount !== undefined) {
    let value = Number(req.body.amount);
    if (!(value > 0)) return res.status(400).json({ error: 'amount must be a positive number' });
    // The same sign convention insertion uses — a deduction is always stored negative, so editing it still takes
    // a plain positive number, the same as the field the operator actually typed into when the line was created.
    if (existing.type === 'deduction') value = -value;
    vals.push(value);
    sets.push(`amount=$${vals.length}`);
  }
  if (req.body?.note !== undefined) {
    vals.push(req.body.note || null);
    sets.push(`note=$${vals.length}`);
  }
  if (!sets.length) return res.status(400).json({ error: 'nothing to update' });

  const { rows: [item] } = await pool.query(
    `update payroll_items set ${sets.join(', ')} where id=$1 returning *`, vals);
  res.json(item);
}));

/** Remove a line — a bonus/deduction added by mistake, an expense reimbursement that should not have been pulled in. */
app.delete('/api/payroll/runs/:id/items/:itemId', requirePermission('payroll.create'), wrap(async (req, res) => {
  const { rowCount } = await pool.query(
    `delete from payroll_items pi using payroll_runs pr
      where pi.id=$1 and pi.run_id=$2 and pr.id=pi.run_id and pr.tenant_id=$3 and pr.status='draft'`,
    [req.params.itemId, req.params.id, req.tenant.id]);
  if (!rowCount) return res.status(404).json({ error: 'No such line on a draft run' });
  res.json({ ok: true });
}));

/** The run's own period, while it is still a draft — created with the wrong dates, say. */
app.patch('/api/payroll/runs/:id', requirePermission('payroll.create'), wrap(async (req, res) => {
  const { periodStart, periodEnd } = req.body ?? {};
  if (!periodStart && !periodEnd) return res.status(400).json({ error: 'nothing to update' });
  const { rows: [run] } = await pool.query(
    `update payroll_runs set period_start=coalesce($3,period_start), period_end=coalesce($4,period_end)
      where id=$1 and tenant_id=$2 and status='draft' returning *`,
    [req.params.id, req.tenant.id, periodStart || null, periodEnd || null]);
  if (!run) return res.status(404).json({ error: 'No such draft payroll run' });
  res.json(run);
}));

/**
 * Delete a whole run — only ever while it is still a draft, nothing paid or even locked in yet. Once approved,
 * payroll_payouts exist and may already be on their way to Safaricom; undoing that is a cancellation, a different
 * and much more careful operation than deleting a draft, and does not belong on this route.
 */
app.delete('/api/payroll/runs/:id', requirePermission('payroll.create'), wrap(async (req, res) => {
  const { rows: [run] } = await pool.query(
    'select status from payroll_runs where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!run) return res.status(404).json({ error: 'No such payroll run' });
  if (run.status !== 'draft') return res.status(409).json({ error: 'Only a draft run can be deleted — this one has already been approved.' });
  await pool.query('delete from payroll_runs where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  res.json({ ok: true });
}));

app.get('/api/payroll/runs', requirePermission('payroll.create'), wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select pr.*,
            (select coalesce(sum(amount),0) from payroll_items where run_id=pr.id) as total
       from payroll_runs pr where pr.tenant_id=$1 order by pr.created_at desc`,
    [req.tenant.id]);
  res.json(rows);
}));

app.get('/api/payroll/runs/:id', requirePermission('payroll.create'), wrap(async (req, res) => {
  const { rows: [run] } = await pool.query(
    'select * from payroll_runs where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!run) return res.status(404).json({ error: 'No such payroll run' });
  const { rows: items } = await pool.query(
    `select pi.*, s.name as staff_name from payroll_items pi
       join staff s on s.id = pi.staff_id where pi.run_id=$1 order by s.name, pi.type`,
    [req.params.id]);
  const { rows: payouts } = await pool.query(
    `select po.*, s.name as staff_name from payroll_payouts po
       join staff s on s.id = po.staff_id where po.run_id=$1 order by s.name`,
    [req.params.id]);
  res.json({ ...run, items, payouts });
}));

/** Locks the run, computes one payout per staff member (summing their items), snapshots payout method/phone. */
app.post('/api/payroll/runs/:id/approve', requirePermission('payroll.approve'), wrap(async (req, res) => {
  const { rows: [run] } = await pool.query(
    "select * from payroll_runs where id=$1 and tenant_id=$2 and status='draft'", [req.params.id, req.tenant.id]);
  if (!run) return res.status(404).json({ error: 'No such draft payroll run' });

  const { rows: totals } = await pool.query(
    `select pi.staff_id, sum(pi.amount) as amount,
            coalesce(hp.payout_method, 'manual') as method,
            coalesce(hp.payout_phone, s.phone) as phone
       from payroll_items pi
       join staff s on s.id = pi.staff_id
       left join hr_profiles hp on hp.staff_id = pi.staff_id
      where pi.run_id=$1 and coalesce(hp.employment_status, 'active') = 'active'
      group by pi.staff_id, hp.payout_method, hp.payout_phone, s.phone
      having sum(pi.amount) > 0`,
    [req.params.id]);

  for (const t of totals) {
    await pool.query(
      `insert into payroll_payouts (run_id, staff_id, tenant_id, amount, method, phone)
       values ($1,$2,$3,$4,$5,$6)
       on conflict (run_id, staff_id) do nothing`,
      [req.params.id, t.staff_id, req.tenant.id, t.amount, t.method, t.phone]);
  }

  const { rows: [updated] } = await pool.query(
    "update payroll_runs set status='approved', approved_by=$3, approved_at=now() where id=$1 and tenant_id=$2 returning *",
    [req.params.id, req.tenant.id, req.session?.staff_id ?? null]);
  res.json({ ...updated, payoutCount: totals.length });
}));

/**
 * Disburses every pending payout on an approved run — manual payouts flip
 * straight to paid (no gateway involved, the operator has already handled
 * the money outside this system); mpesa payouts call daraja.b2c on the
 * TENANT's own Daraja app (platformCollect deliberately omitted — this is
 * the tenant's own staff paid from the tenant's own money, not a
 * platform-collect scenario). A payout whose b2c call throws (most likely:
 * no B2C-capable Daraja credentials configured) is left 'pending' with the
 * error recorded, for the operator to either fix the gateway and retry, or
 * switch that one payout to manual — never silently retried as something
 * else, same principle as everywhere else money moves in this codebase.
 */
app.post('/api/payroll/runs/:id/disburse', requirePermission('payroll.approve'), wrap(async (req, res) => {
  const { rows: [run] } = await pool.query(
    "select * from payroll_runs where id=$1 and tenant_id=$2 and status in ('approved','processing')",
    [req.params.id, req.tenant.id]);
  if (!run) return res.status(404).json({ error: 'No such approved payroll run' });

  const { rows: pending } = await pool.query(
    "select * from payroll_payouts where run_id=$1 and status='pending'", [req.params.id]);

  const results = [];
  const { rows: held } = await pool.query(
    "select staff_id from hr_profiles where tenant_id=$1 and employment_status <> 'active'", [req.tenant.id]);
  const notActive = new Set(held.map((h) => h.staff_id));
  for (const p of pending) {
    if (notActive.has(p.staff_id)) {
      await pool.query("update payroll_payouts set failed_reason='Suspended or terminated: not paid while suspended' where id=$1", [p.id]);
      results.push({ staffId: p.staff_id, ok: false, error: 'Suspended or terminated — not paid' });
      continue;
    }
    if (p.method === 'manual') {
      await pool.query(
        "update payroll_payouts set status='paid', paid_at=now(), reference=coalesce($2,'manual') where id=$1",
        [p.id, req.body?.reference ?? null]);
      await settleStaffCommissionsForPayout(p.id);
      results.push({ staffId: p.staff_id, ok: true, method: 'manual' });
      continue;
    }
    if (!p.phone) {
      await pool.query(
        "update payroll_payouts set failed_reason='No phone number on file for this staff member' where id=$1", [p.id]);
      results.push({ staffId: p.staff_id, ok: false, error: 'No phone on file' });
      continue;
    }
    try {
      const r = await mpesa.b2c(req.tenant.id, {
        phone: p.phone, amount: p.amount, remarks: 'Payroll',
        occasion: `${run.period_start}-${run.period_end}`,
      });
      await pool.query(
        "update payroll_payouts set status='processing', conversation_id=$2, failed_reason=null where id=$1",
        [p.id, r.conversationId]);
      results.push({ staffId: p.staff_id, ok: true, method: 'mpesa', conversationId: r.conversationId });
    } catch (e) {
      await pool.query('update payroll_payouts set failed_reason=$2 where id=$1', [p.id, e.message]);
      results.push({ staffId: p.staff_id, ok: false, error: e.message });
    }
  }

  // Completed once every payout is paid; still processing while any mpesa
  // payout awaits its webhook, back to the operator's own queue otherwise
  // (a failed one just stays visible on the run, nothing auto-retries it).
  // 'failed' counts as remaining too, deliberately — a run must never read
  // as 'completed' while a payout on it still needs the operator's
  // attention (retry, or switch that one payout to manual).
  const { rows: [{ remaining }] } = await pool.query(
    "select count(*)::int as remaining from payroll_payouts where run_id=$1 and status <> 'paid'",
    [req.params.id]);
  await pool.query('update payroll_runs set status=$2 where id=$1',
    [req.params.id, remaining > 0 ? 'processing' : 'completed']);

  res.json({ results });
}));

app.get('/api/messages/:subscriberId', requirePermission('messaging.view'), async (req, res) => {
  const { rows } = await pool.query(
    'select * from messages where tenant_id=$1 and subscriber_id=$2 order by sent_at', [req.tenant.id, req.params.subscriberId]);
  res.json(rows);
});
app.post('/api/messages', requirePermission('messaging.send'), async (req, res) => {
  const { subscriberId, body, channel = 'sms' } = req.body;

  /**
   * A third path to the same bug.
   *
   * /api/sms/send and /api/sms/bulk were fixed to expand an operator's tags
   * before sending, and this route — the one the Messaging screen's own
   * "Send message" button actually calls for a single client — was not. It
   * sent `body` untouched, so a message composed with {name}{account} on
   * this screen went out as the literal text "{name}{account}", to a real
   * customer, from this exact button.
   *
   * subscriberVars needs the same join sms.SUBSCRIBER_VARS_SQL uses elsewhere
   * — plan, price and router live on other tables — or {plan} and {speed}
   * would come back empty for every customer instead of only the ones with
   * nothing to report.
   */
  let filled = body;
  let phone = null;
  if (channel !== 'live_chat') {
    const sms = await import('./sms.js');
    const { rows: [s] } = await pool.query(
      `select ${sms.SUBSCRIBER_VARS_SQL}
         from subscribers s
         left join plans p on p.id = s.plan_id
         left join routers r on r.id = s.router_id
        where s.id=$1 and s.tenant_id=$2`,
      [subscriberId, req.tenant.id]);
    phone = s?.phone ?? null;
    if (s) {
      // The subscriber's own router decides which paybill the {paybill} tag names (platform or the tenant's own).
      const org = await sms.orgVars(req.tenant.id, s.router_id ?? null, s.connection_type ?? null);
      filled = sms.fill(body, sms.subscriberVars(s, org));
    }
  }

  const { rows: [m] } = await pool.query(
    "insert into messages (tenant_id, subscriber_id, direction, channel, body) values ($1,$2,'out',$3,$4) returning *",
    [req.tenant.id, subscriberId, channel, filled]);

  // send() already works out whether it actually went out (tries every configured gateway, then the
  // platform one, logging each attempt) — this route just never told the caller, so the button always
  // said "Message sent" whether or not anything left the building. null for live_chat: no gateway is
  // involved, so there is nothing to have failed.
  let delivered = null;
  if (channel !== 'live_chat') {
    const { send } = await import('./sms.js');
    const result = await send(req.tenant.id, phone, 'custom', { body: filled });
    delivered = !phone ? null : !!result?.ok;
  }
  res.json({ ...m, delivered });
});

// The chat assistant's switch. Anyone on the live support screen can see it; turning it on or off is chatbot.manage.
app.get('/api/live-support/bot', wrap(async (req, res) => res.json({ enabled: await (await import('./chatbot.js')).botEnabled(req.tenant.id) })));
app.put('/api/live-support/bot', requirePermission('chatbot.manage'), wrap(async (req, res) => res.json(await (await import('./chatbot.js')).setBotEnabled(req.tenant.id, !!req.body?.enabled))));

app.get('/api/live-chats', async (req, res) => {
  const { rows } = await pool.query("select * from live_chats where tenant_id=$1 and status<>'closed' order by started_at", [req.tenant.id]);
  res.json(rows);
});
app.post('/api/live-chats/:id/accept', async (req, res) => {
  const { rows: [c] } = await pool.query(
    "update live_chats set status='active', staff_id=$3 where id=$2 and tenant_id=$1 returning *",
    [req.tenant.id, req.params.id, req.body.staffId]);
  res.json(c);
});

app.get('/api/live-chats/:id/messages', wrap(async (req, res) => {
  const { rows: [chat] } = await pool.query(
    'select id, display_name, visitor_ref, status, started_at, channel from live_chats where id=$1 and tenant_id=$2',
    [req.params.id, req.tenant.id]);
  if (!chat) return res.status(404).json({ error: 'No such conversation' });

  const { rows } = await pool.query(
    `select id, sender, body, created_at from chat_messages
      where chat_id=$1 and id > $2 order by id limit 200`,
    [chat.id, Number(req.query.since) || 0]);
  res.json({ chat, messages: rows });
}));

/** A reply from support. Answering also claims the conversation. */
app.post('/api/live-chats/:id/messages', wrap(async (req, res) => {
  const body = String(req.body?.body ?? '').trim().slice(0, 2000);
  if (!body) return res.status(400).json({ error: 'Type a reply first' });

  const { rows: [chat] } = await pool.query(
    `update live_chats set status = case when status='waiting' then 'active' else status end
      where id=$1 and tenant_id=$2 returning id`,
    [req.params.id, req.tenant.id]);
  if (!chat) return res.status(404).json({ error: 'No such conversation' });

  await pool.query(
    "insert into chat_messages (tenant_id, chat_id, sender, body, staff_id) values ($1,$2,'staff',$3,$4)",
    [req.tenant.id, chat.id, body, req.session?.staff_id ?? null]);
  // A WhatsApp conversation: the reply goes to the customer's WhatsApp.
  await waCloud.relayChatMessage(chat.id, body).catch((e) => console.error('whatsapp relay:', e.message));
  res.json({ ok: true });
}));

// ── Talk to support: an ISP's staff chatting with the platform owner ──
// The conversation is a live chat on the platform owner's own tenant (channel 'isp', visitor_ref = the ISP's tenant id),
// so the owner reads and answers it in Live support or the support bubble; the ISP reads and writes it here.
async function ispSupportTarget(req) {
  const { ownerTenantId } = await import('./charges.js');
  const owner = await ownerTenantId();
  return owner && owner !== req.tenant.id ? owner : null;
}
const openIspChat = async (owner, tenantId) => (await pool.query(
  "select id, status, bot_state from live_chats where tenant_id=$1 and channel='isp' and visitor_ref=$2 and status<>'closed' order by started_at desc limit 1",
  [owner, tenantId])).rows[0] ?? null;

app.get('/api/platform-support', requirePermission('platform_support.chat'), wrap(async (req, res) => {
  const owner = await ispSupportTarget(req);
  if (!owner) return res.json({ available: false });
  const chat = await openIspChat(owner, req.tenant.id);
  // The platform's own Support WhatsApp (Settings → Organisation on the owner's account), for the WhatsApp button.
  const { rows: [o] } = await pool.query('select support_phone from tenants where id=$1', [owner]);
  const { normaliseMsisdn, tenantCountry } = await import('./phone.js');
  const whatsapp = o?.support_phone ? (normaliseMsisdn(o.support_phone, await tenantCountry(owner)) ?? String(o.support_phone).replace(/[^0-9]/g, '')) || null : null;
  const { rows: messages } = chat ? await pool.query(
    `select m.id, m.sender, m.body, m.created_at, s.name as author
       from chat_messages m left join staff s on s.id = m.staff_id
      where m.chat_id=$1 and m.id > $2 order by m.id limit 300`, [chat.id, Number(req.query.since) || 0]) : { rows: [] };
  res.json({ available: true, chatId: chat?.id ?? null, messages, whatsapp });
}));

app.post('/api/platform-support/messages', requirePermission('platform_support.chat'), wrap(async (req, res) => {
  const body = String(req.body?.body ?? '').trim().slice(0, 2000);
  if (!body) return res.status(400).json({ error: 'Type a message first' });
  const owner = await ispSupportTarget(req);
  if (!owner) return res.status(400).json({ error: 'Support chat is not available here' });
  const { rows: [t] } = await pool.query('select name, subdomain from tenants where id=$1', [req.tenant.id]);
  const company = t?.name || t?.subdomain || 'An ISP';
  let chat = await openIspChat(owner, req.tenant.id);
  let turn = !chat;   // a new conversation, or the ISP writing again after support answered: worth a notification
  if (!chat) {
    ({ rows: [chat] } = await pool.query(
      `insert into live_chats (tenant_id, visitor_ref, display_name, channel, token, last_visitor_at)
       values ($1,$2,$3,'isp',$4,now()) returning id, status`,
      [owner, req.tenant.id, company, crypto.randomBytes(16).toString('hex')]));
  } else {
    const { rows: [last] } = await pool.query('select sender from chat_messages where chat_id=$1 order by id desc limit 1', [chat.id]);
    turn = last?.sender !== 'visitor';
  }
  await pool.query("insert into chat_messages (tenant_id, chat_id, sender, body, staff_id) values ($1,$2,'visitor',$3,$4)",
    [owner, chat.id, body, req.session?.staff_id ?? null]);
  await pool.query('update live_chats set last_visitor_at=now(), display_name=$2 where id=$1', [chat.id, company]);
  // Nobody on the team online: the assistant answers (isp-assistant.js). Never allowed to lose the ISP's message.
  await (await import('./isp-assistant.js')).assist({ id: chat.id, tenant_id: owner, bot_state: chat.bot_state }, body, { isNew: !chat.bot_state && turn })
    .catch((e) => console.error('isp assistant:', e.message));
  if (turn) {
    const { notifyOwner } = await import('./jobs.js');
    await notifyOwner(owner, `${company} (${req.session?.name ?? 'staff'}): ${body.slice(0, 140)}`,
      { url: `/live-support?chat=${chat.id}`, title: 'An ISP needs support' }).catch(() => {});
  }
  res.json({ ok: true, chatId: chat.id });
}));

/** The ISP ends the conversation. Writing again starts a new one. */
app.post('/api/platform-support/end', requirePermission('platform_support.chat'), wrap(async (req, res) => {
  const owner = await ispSupportTarget(req);
  const chat = owner ? await openIspChat(owner, req.tenant.id) : null;
  if (!chat) return res.json({ ok: true });
  await pool.query("insert into chat_messages (tenant_id, chat_id, sender, body) values ($1,$2,'bot',$3)",
    [owner, chat.id, `${req.session?.name ?? 'The ISP'} ended the chat.`]);
  await pool.query("update live_chats set status='closed', closed_at=now() where id=$1", [chat.id]);
  res.json({ ok: true });
}));

// ── WhatsApp (Meta Cloud API): the ISP's own number ──
app.get('/api/whatsapp/cloud', requirePermission('whatsapp.manage'), wrap(async (req, res) => {
  const s = await waCloud.status(req.tenant.id);
  // A template waiting for Meta is checked again each time the page opens.
  if (s.connected && s.templateStatus !== 'APPROVED') s.templateStatus = await waCloud.refreshTemplate(req.tenant.id).catch(() => s.templateStatus);
  res.json(s);
}));
app.post('/api/whatsapp/cloud/embedded', requirePermission('whatsapp.manage'), wrap(async (req, res) => {
  res.json(await waCloud.connectEmbedded(req.tenant.id, req.body ?? {}));
}));
app.post('/api/whatsapp/cloud/manual', requirePermission('whatsapp.manage'), wrap(async (req, res) => {
  res.json(await waCloud.connectManual(req.tenant.id, req.body ?? {}));
}));
app.post('/api/whatsapp/cloud/template', requirePermission('whatsapp.manage'), wrap(async (req, res) => {
  res.json({ templateStatus: await waCloud.createTemplate(req.tenant.id) });
}));
app.post('/api/whatsapp/cloud/test', requirePermission('whatsapp.manage'), wrap(async (req, res) => {
  res.json({ ok: true, id: await waCloud.sendTest(req.tenant.id, req.body?.phone) });
}));
app.put('/api/whatsapp/cloud', requirePermission('whatsapp.manage'), wrap(async (req, res) => {
  await waCloud.setEnabled(req.tenant.id, req.body?.enabled !== false);
  res.json(await waCloud.status(req.tenant.id));
}));
app.delete('/api/whatsapp/cloud', requirePermission('whatsapp.manage'), wrap(async (req, res) => {
  await waCloud.disconnect(req.tenant.id);
  res.json({ ok: true });
}));

app.post('/api/live-chats/:id/close', wrap(async (req, res) => {
  await pool.query(
    "update live_chats set status='closed', closed_at=now() where id=$1 and tenant_id=$2",
    [req.params.id, req.tenant.id]);
  res.json({ ok: true });
}));

app.get('/api/tariffs', requirePermission('tariffs.view'), async (req, res) => {
  const { rows } = await pool.query('select * from tariffs where tenant_id=$1 and active order by price', [req.tenant.id]);
  res.json(rows);
});
app.post('/api/tariffs', requirePermission('tariffs.create'), async (req, res) => {
  const { title, price: p, speedDown, speedUp, fairUse } = req.body;
  const { rows: [t] } = await pool.query(
    'insert into tariffs (tenant_id, title, price, speed_down, speed_up, fair_use) values ($1,$2,$3,$4,$5,$6) returning *',
    [req.tenant.id, title, p, speedDown, speedUp, fairUse ?? null]);
  res.json(t);
});

/**
 * The address a router should dial to reach this server.
 *
 * Derived rather than typed. In order of trust:
 *   1. OVPN_PUBLIC_HOST — set it when the tunnel lives on a different name or a
 *      bare IP from the web app.
 *   2. ROOT_DOMAIN — what the production compose file already sets.
 *   3. The hostname this very request arrived on. Caddy passes the original Host
 *      upstream, so in production this is by definition a name that resolves to
 *      this server from the public internet.
 *
 * Never the per-tenant hostname: routers of every tenant dial the one OpenVPN
 * server, and ovpn.<tenant>.vibelink.tech needs DNS nobody has created.
 */
function tunnelHost(req) {
  const explicit = process.env.OVPN_PUBLIC_HOST?.trim();
  if (explicit) return explicit;
  const root = process.env.ROOT_DOMAIN?.trim();
  if (root) return root;
  return req.hostname;
}

/** What the Routers screen needs before it can offer to mint anything. */
app.get('/api/routers/tunnel-info', wrap(async (req, res) => {
  const { SERVER_IP, SUPERNET } = await import('./tunnel.js');
  res.json({
    serverHost: tunnelHost(req),
    // True when we are guessing from the request. The UI says so, because on a
    // laptop this resolves to "localhost", which no router can dial.
    detected: !process.env.OVPN_PUBLIC_HOST && !process.env.ROOT_DOMAIN,
    port: 1194,
    serverIp: SERVER_IP,
    supernet: SUPERNET,
  });
}));

// ── router onboarding via OVPN ────────────────────
// Each tenant owns a /24 out of 10.50.0.0/16 and the router is given the next free
// address inside it. Addresses used to come from a single shared 10.50.0.0/24 and
// were derived from a row count, so tenants collided with each other and a deleted
// router's address was immediately handed to the next one.
app.post('/api/routers/ovpn-script', requireRole('owner'), wrap(async (req, res) => {
  const { ensureSubnet, nextHostIp, prefixOf, SERVER_IP } = await import('./tunnel.js');

  const subnet = await ensureSubnet(req.tenant.id);

  /**
   * The demo tenant (demo-tenant.js) has no router that will ever actually dial in — this button
   * exists there purely for a prospect to look at, not to use. nextHostIp() plus a real insert
   * would claim one more address out of its (finite, 253-host) subnet and leave one more real,
   * permanently hashed credential on file per click — ovpn_clients is deliberately not one of the
   * tables the hourly reset wipes (see that file's own comment on why), so on a demo that gets
   * clicked a lot, nothing would ever reclaim either. A fixed, unconsumed placeholder inside the
   * tenant's real subnet costs nothing and still produces a script that reads exactly like a real
   * one — nothing else downstream needs to know the difference.
   */
  const isDemo = req.tenant.subdomain === DEMO_SUBDOMAIN;
  let nasIp, token, username;
  if (isDemo) {
    nasIp = `${prefixOf(subnet)}.99`;
    token = 'demo-token';
    username = 'router-demo-99';
  } else {
    nasIp = await nextHostIp(req.tenant.id);
    token = crypto.randomBytes(6).toString('hex');
    // Name from the address, so it stays unique and stays put if rows are removed.
    /**
     * Unique across the whole platform, not just this tenant.
     *
     * The name was router-<last octet>, and ovpn_clients is unique per tenant —
     * so every tenant's first router was called "router-2". OpenVPN knows only
     * the username when a client connects, and client-connect.sh looks the
     * address up by that name alone, so it could return another tenant's
     * allocation: the router dialled in, got an address from somebody else's
     * block, and the address shown here never matched the one on the router.
     *
     * Each tenant owns a distinct /24, so the block and the host octet together
     * are unique and still readable — router-3-2 is the second router in
     * 10.50.3.0/24.
     */
    const octets = nasIp.split('.');
    username = `router-${octets[2]}-${octets[3]}`;

    // Stored hashed; the plaintext below is shown once, in the script, and then gone.
    await pool.query(
      `insert into ovpn_clients (tenant_id, username, password_hash, assigned_ip)
       values ($1,$2,crypt($3, gen_salt('bf')),$4)`,
      [req.tenant.id, username, token, nasIp]
    );
  }

  // Detected from the deployment; the caller may still override, because on a
  // bench the server is just an address on the same LAN.
  const host = String(req.body?.serverHost ?? '').trim() || tunnelHost(req);

  /**
   * Dial the address, not the name.
   *
   * The router's own log is unambiguous about why tunnels kept dropping:
   *
   *   billing-ovpn: disconnected <could not resolve name>
   *   billing-ovpn: terminating... - could not resolve name
   *
   * RouterOS re-resolves connect-to on every reconnect, and it treats a failed
   * lookup as a reason to tear the tunnel down rather than retry. So the tunnel
   * was only ever as reliable as DNS on the router — and on a mobile or CGNAT
   * link, that is not reliable at all. Every dropped session, every push that
   * died mid-command, traces back to it.
   *
   * Resolving here removes DNS from the path entirely: the router dials an
   * address, which cannot fail to resolve.
   *
   * The cost is that a router pinned this way does not follow the server to a
   * new address. That is worth stating rather than hiding — it is why the name
   * is kept in the script as a comment, and why the fallback below keeps the
   * hostname when resolution fails here. Moving the server means re-onboarding,
   * which is a known day of work, against a fleet that will not stay up.
   */
  let dialTarget = host;
  let pinnedNote = '';
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    try {
      const { address } = await dns.promises.lookup(host, { family: 4 });
      /**
       * Only pin an address a router could actually dial.
       *
       * This resolves on the server, and a server's resolver does not always
       * answer the way the internet does: a hijacking resolver hands back its
       * own landing page, a split-horizon one hands back a private address,
       * and a development box resolves the name to loopback. Writing any of
       * those into the script would point the whole fleet at somewhere that
       * cannot be reached, which is worse than the DNS problem being fixed —
       * and it would be baked into every router until someone re-onboarded
       * them one at a time.
       *
       * When the answer is not publicly routable, keep the hostname and let
       * the router resolve it as before.
       */
      const priv = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/.test(address);
      if (priv) throw new Error(`${host} resolves to ${address} here, which no router can dial`);
      dialTarget = address;
      pinnedNote = host;
    } catch {
      // Leave the hostname in place. A router that can resolve it still works,
      // and a script that dials nothing at all would be worse.
      pinnedNote = '';
    }
  }

  // RouterOS 6 and 7 spell the cipher differently, and pasting the wrong one
  // fails with a bare "syntax error" pointing at the column, which tells you
  // nothing. v6: aes256. v7: aes256-cbc. Both mean AES-256-CBC, which is what
  // the server offers.
  const v6 = String(req.body?.routerosVersion ?? '7').startsWith('6');
  const cipher = v6 ? 'aes256' : 'aes256-cbc';

  // Must match `auth` in infra/openvpn/server.conf — OpenVPN cannot negotiate the
  // HMAC digest per client, so one wrong value here means the tunnel dies right
  // after authenticating. Default sha1 because the RouterOS 6 OVPN client rejects
  // sha256 outright ("syntax error" on the auth= token, not a runtime failure).
  // HMAC-SHA1 is still sound: the SHA1 collision attacks do not carry over to HMAC.
  const authDigest = (process.env.OVPN_AUTH_DIGEST ?? 'sha1').toLowerCase();
  const svc = isDemo ? null : await serviceLoginFor(req.tenant.id, nasIp);

  const script = [
    /**
     * Remove any tunnel we set up before, then add this one.
     *
     * Without the remove, `add` fails on a router that already has a
     * billing-ovpn interface — "already have interface with such name" — and
     * RouterOS keeps the old client running with the old username. Revoking a
     * credential and pasting a fresh script therefore changed nothing: the
     * router went on dialling in as before, on the old address, and every
     * attempt to fix the mismatch looked like it had simply failed again.
     *
     * `find` matches nothing on a first install, where remove is a no-op.
     */
    /**
     * Give the router working DNS if it has none.
     *
     * Only when the list is empty, so an operator's own resolvers are left
     * alone. The tunnel no longer depends on this, but everything else the
     * router does — fetching the hotspot login page, reaching M-Pesa through
     * the walled garden — still needs a name to resolve.
     */
    ':if ([:len [/ip dns get servers]] = 0) do={/ip dns set servers=1.1.1.1,8.8.8.8}',

    /**
     * Keep the clock right, because a clock that jumps restarts the tunnel.
     *
     * A router with no NTP boots at whatever time it last remembered, and is
     * then corrected — by MikroTik Cloud, or by the first NTP reply it gets —
     * in one jump. Seen in the field as a 3m37s correction, and the tunnel
     * redialled at exactly that moment: RouterOS restarts timed services when
     * the clock moves. The server logs it as a fresh connection dropping the
     * previous session, and any push in flight dies with no explanation at
     * either end.
     *
     * With NTP running the clock is set once, early, and stays right, so there
     * is no jump to restart anything. It also makes the router's own log
     * timestamps comparable with the server's, which is the difference between
     * diagnosing this in one reading and guessing at it for a day.
     */
    ...(v6
      ? ['/system ntp client set enabled=yes primary-ntp=216.239.35.0 secondary-ntp=162.159.200.1']
      : ['/system ntp client set enabled=yes servers=time.google.com,time.cloudflare.com']),
    ...(pinnedNote ? [`# ${pinnedNote} resolves to ${dialTarget} — dialling the address directly,`,
                      '# because a failed DNS lookup makes RouterOS tear the tunnel down.'] : []),
    '/interface ovpn-client remove [find name=billing-ovpn]',
    // One line per command: the backslash continuation this used to emit is
    // fragile when pasted, and it hid which parameter the parser rejected.
    `/interface ovpn-client add name=billing-ovpn connect-to=${dialTarget} port=1194 `
      + `user=${username} password=${token} certificate=none cipher=${cipher} auth=${authDigest} `
      // Explicit, because a management tunnel must never carry customer traffic
      // even if the server one day pushes a route.
      + 'add-default-route=no mode=ip',
    /**
     * Masquerade on the tunnel interface itself, not a subnet.
     *
     * add-default-route=no above means nothing is routed through this
     * interface except the router's own self-generated traffic, so this is
     * inert today — a genuine no-op, not a risk. It exists as a safety net
     * for whatever the router itself needs to originate through the tunnel
     * (an NTP request, a lookup) rather than something arriving from behind
     * it: masquerading subscriber traffic out of this interface would still
     * be wrong for exactly the reason a plain srcnat-by-subnet rule would be
     * — it would hide every customer behind the router's own single address
     * — which is why this is scoped to the interface, not a subnet.
     */
    '/ip firewall nat remove [find where comment="ispVpn tunnel egress (managed)"]',
    '/ip firewall nat remove [find where comment="ispVpn tunnel egress (vibelink)"]',
    '/ip firewall nat add chain=srcnat out-interface=billing-ovpn action=masquerade '
      + 'comment="ispVpn tunnel egress (managed)"',
    ...(svc?.lines ?? []),
    ':log info "Billing OVPN client added - waiting for tunnel IP"',
  ].join('\n');

  res.json({
    script,
    serviceToken: svc?.token,
    nasIp,
    username,
    subnet,
    serverIp: SERVER_IP,
    serverHost: host,
    // What the router will actually dial, so the screen can say so.
    dialTarget,
    routerosVersion: v6 ? '6' : '7',
    defaultApiPort: 8728,
  });
}));

/**
 * Winbox into your own router over the same tunnel it already dials into —
 * a real OpenVPN client peer, not a proxy. Reaches only this tenant's own
 * routers: server.conf turns on client-to-client for this to work at all,
 * and infra/openvpn/client-connect.sh is what actually confines it — see
 * the VIBELINK_TUNNEL_ISOLATION chain there. Nothing on the API side
 * enforces the isolation; it is entirely a property of that firewall chain.
 */
app.post('/api/routers/vpn-access', requireRole('owner'), wrap(async (req, res) => {
  /**
   * Unlike the router-onboarding script above, this one is not text a router pastes and dials —
   * it is a complete, real OpenVPN client profile (the tunnel's own CA cert plus a real,
   * permanently valid credential) that a person imports and actually connects with. Minting a
   * real one for the demo tenant, whose login is public and documented, would hand anyone who
   * signs in a working, unexpiring foothold on the platform's real internal tunnel network —
   * confined to this tenant's own routers by the firewall (see the comment above), but a real
   * peer on real infrastructure regardless, for a tenant nothing about is meant to be real.
   * Refused outright rather than faked, since a "fake but still working" credential here would
   * defeat the entire point.
   */
  if (req.tenant.subdomain === DEMO_SUBDOMAIN) {
    return res.status(403).json({ error: 'VPN access is not available on the demo tenant.' });
  }
  const { ensureSubnet, nextHostIp } = await import('./tunnel.js');

  const { rows: [{ count }] } = await pool.query(
    `select count(*)::int from routers where tenant_id=$1`, [req.tenant.id]);
  if (!count) return res.status(409).json({ error: 'Add a router first — there is nothing to Winbox into yet.' });

  const subnet = await ensureSubnet(req.tenant.id);
  const ip = await nextHostIp(req.tenant.id);
  const token = crypto.randomBytes(9).toString('base64url');
  // staff- prefix (not router-<octet>) so client-connect.sh's log lines and
  // an operator reading `docker compose logs openvpn` can tell the two
  // kinds of peer apart at a glance.
  const username = `staff-${req.session.staff_id}-${Date.now().toString(36)}`;

  await pool.query(
    `insert into ovpn_clients (tenant_id, username, password_hash, assigned_ip, kind, staff_id)
     values ($1,$2,crypt($3, gen_salt('bf')),$4,'staff',$5)`,
    [req.tenant.id, username, token, ip, req.session.staff_id]);

  let ca;
  try {
    ca = (await (await import('node:fs/promises')).readFile('/etc/openvpn/pki/ca.crt', 'utf8')).trim();
  } catch (e) {
    return res.status(500).json({ error: `Could not read the tunnel's CA certificate: ${e.message}` });
  }

  const host = String(req.body?.serverHost ?? '').trim() || tunnelHost(req);
  const authDigest = (process.env.OVPN_AUTH_DIGEST ?? 'sha1').toLowerCase();

  // A standard client config any OpenVPN app can import — Tunnelblick, the
  // official OpenVPN Connect app, or `openvpn --config` directly. Matches
  // server.conf's own settings (cipher, auth digest, no renegotiation)
  // because none of those are negotiated; a mismatch here fails silently
  // with "no shared cipher" the same way it does for a router.
  const config = [
    'client',
    'dev tun',
    'proto tcp-client',
    `remote ${host} 1194`,
    'resolv-retry infinite',
    'nobind',
    'persist-key',
    'persist-tun',
    'remote-cert-tls server',
    'data-ciphers AES-256-CBC',
    'data-ciphers-fallback AES-256-CBC',
    `auth ${authDigest.toUpperCase()}`,
    'reneg-sec 0',
    'verb 3',
    '<auth-user-pass>',
    username,
    token,
    '</auth-user-pass>',
    '<ca>',
    ca,
    '</ca>',
  ].filter(Boolean).join('\n');

  res.json({
    config,
    filename: `${req.tenant.subdomain ?? 'vibelink'}-winbox.ovpn`,
    yourAddress: ip,
    tenantSubnet: subnet,
    note: `Once connected, Winbox to each router's tunnel address (Routers screen shows it) — `
      + 'this peer can reach your own routers only, nothing else on the platform.',
  });
}));

/** Staff VPN peers this tenant has issued, for a "revoke" list — never the password, already hashed and gone. */
app.get('/api/routers/vpn-access', wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select c.id, c.username, host(c.assigned_ip) as ip, c.connected_at, c.created_at,
            s.name as staff_name
       from ovpn_clients c
       left join staff s on s.id = c.staff_id
      where c.tenant_id=$1 and c.kind='staff'
      order by c.created_at desc`, [req.tenant.id]);
  res.json(rows);
}));

app.delete('/api/routers/vpn-access/:id', requireRole('owner'), wrap(async (req, res) => {
  const { rowCount } = await pool.query(
    `delete from ovpn_clients where id=$1 and tenant_id=$2 and kind='staff'`,
    [req.params.id, req.tenant.id]);
  if (!rowCount) return res.status(404).json({ error: 'No such peer' });
  // The connection itself dies on its own: auth.sh is asked again on
  // OpenVPN's periodic re-check and the row is simply gone by then. No
  // separate disconnect step exists to force it sooner.
  res.json({ ok: true, note: 'Revoked — the connection will drop within a few minutes if it is currently active.' });
}));

/**
 * Winbox without a VPN client: the router gets a public port on this server for a few hours, and Winbox connects to host:port.
 * See winbox-proxy.js. Administrators only, since it puts a router's Winbox login on the internet while it is open.
 */
const winboxReply = async (req, res, routerId) => {
  const { winboxState } = await import('./winbox-proxy.js');
  const st = await winboxState(routerId);
  const host = tunnelHost(req);
  res.json({ ...st, host, address: st.open ? `${host}:${st.port}` : null });
};
const ownRouter = async (req) => (await pool.query('select id from routers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id])).rows[0];
app.get('/api/routers/:id/winbox', requireRole('owner'), wrap(async (req, res) => {
  const r = await ownRouter(req);
  if (!r) return res.status(404).json({ error: 'No such router' });
  await winboxReply(req, res, r.id);
}));
app.post('/api/routers/:id/winbox', requireRole('owner'), wrap(async (req, res) => {
  const r = await ownRouter(req);
  if (!r) return res.status(404).json({ error: 'No such router' });
  const { openWinbox } = await import('./winbox-proxy.js');
  try { await openWinbox(r.id, req.body?.hours); } catch (e) { return res.status(409).json({ error: e.message }); }
  await winboxReply(req, res, r.id);
}));
app.delete('/api/routers/:id/winbox', requireRole('owner'), wrap(async (req, res) => {
  const r = await ownRouter(req);
  if (!r) return res.status(404).json({ error: 'No such router' });
  await (await import('./winbox-proxy.js')).closeWinbox(r.id);
  await winboxReply(req, res, r.id);
}));

/**
 * The tunnel username an address implies: 10.50.2.3 is router-2-3.
 *
 * The minting route builds it from the address octets, so the same rule
 * recovers it — which is how a credential whose address has since moved on is
 * still recognised as belonging to this router.
 */
function ovpnUsernameFor(host) {
  const o = String(host).split('/')[0].split('.');
  return o.length === 4 ? `router-${o[2]}-${o[3]}` : '';
}

/**
 * Which login to use for a router: our own account if we have one, otherwise the
 * admin credentials supplied with this request. Shared by every route that talks
 * to a MikroTik, so they cannot drift apart on which takes precedence.
 */
/**
 * billing's own API login, created by the onboarding script itself.
 *
 * A new MikroTik used to need its admin username and password typed in once so Configure could make this account.
 * The script now makes it, with a password minted here; the password travels back to the screen only inside an
 * encrypted token (bound to this tenant and this tunnel address), which POST /api/routers turns into the router's
 * stored login. Without APP_SECRET_KEY nothing is added and the old admin prompt still works.
 */
async function serviceLoginFor(tenantId, nasIp) {
  const secrets = await import('./secrets.js');
  const ros = await import('./routeros.js');
  if (!secrets.configured()) return null;
  const password = secrets.randomPassword();
  const host = String(nasIp).split('/')[0];
  return {
    password,
    lines: [
      "# billing's own login on this router, so it can be set up without your admin password",
      `/user remove [find name=${ros.SERVICE_USER}]`,
      `/user add name=${ros.SERVICE_USER} group=full password=${password} comment="ispBilling login (managed)"`,
      '/ip service set api disabled=no',
    ],
    token: secrets.encrypt(JSON.stringify({ t: String(tenantId), h: host, p: password, at: Date.now() })),
  };
}

/** Store the login from serviceLoginFor's token on a router just added at that same address. */
async function claimServiceLogin(tenantId, routerId, host, token) {
  if (!token) return false;
  const secrets = await import('./secrets.js');
  const ros = await import('./routeros.js');
  let x = null;
  try { x = JSON.parse(secrets.decrypt(String(token)) ?? 'null'); } catch { return false; }
  if (!x?.p || x.t !== String(tenantId) || x.h !== String(host ?? '').split('/')[0]) return false;
  if (Date.now() - Number(x.at) > 30 * 86400000) return false;
  await pool.query(
    'update routers set service_user=$2, service_password_enc=$3, service_created_at=now() where id=$1 and tenant_id=$4',
    [routerId, ros.SERVICE_USER, secrets.encrypt(x.p), tenantId]);
  return true;
}

async function routerLogin(r, body, secrets) {
  const stored = secrets.decrypt(r.service_password_enc);
  if (stored && r.service_user) return { user: r.service_user, password: stored, stored: true };
  const user = String(body?.username ?? '').trim();
  if (user) return { user, password: String(body?.password ?? ''), stored: false };
  return null;
}

/**
 * Open the API session, and do not let a stale service account become a dead end.
 *
 * routerLogin prefers the account we minted, which is right almost always. But
 * the router can lose that account without us knowing — a netinstall, a restore
 * from an old backup, an operator tidying /user, or a re-onboard after Revoke.
 * From then on every push logs in with a password nobody accepts, and because
 * stored credentials exist the operator is never asked for admin ones again.
 * The screen says "the router rejected those credentials" forever, with no
 * button that leads anywhere.
 *
 * So when the stored login is refused: use the admin credentials from this
 * request if they were sent, and otherwise ask for them. The account is minted
 * again from there, which is the same path a new router takes.
 */
/**
 * Does this error mean the socket went away, rather than the router objecting?
 *
 * A push takes tens of seconds and the tunnel does not always survive it: the
 * router redials, the server drops the previous session, and every in-flight
 * connection dies with it. RouterOS never answered, so what surfaces is a
 * timeout or a reset — the same shape as an unreachable router, but recoverable
 * in a way that a rejected command is not.
 */
function lostConnection(e) {
  const code = String(e?.code ?? e?.errno ?? '');
  if (['SOCKTMOUT', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'ERR_STREAM_WRITE_AFTER_END'].includes(code)) return true;
  // "no reply after Ns" is step()'s own deadline firing, not a socket-level
  // exception — and it was not matched here, so the one case tryStep exists
  // for (a redial landing mid-command) got zero retries whenever it surfaced
  // as our timeout instead of a raw ECONNRESET. A command that is still
  // running when we give up on it is exactly a lost connection as far as the
  // operator is concerned.
  return /socket|closed|timed? ?out|no response|no reply/i.test(String(e?.message ?? ''));
}

async function openRouter(ros, { host, port, login, body }) {
  try {
    return { conn: await ros.connect({ host, port, user: login.user, password: login.password }), login };
  } catch (e) {
    const cantLogin = String(e?.code ?? e?.errno ?? '') === 'CANTLOGIN';
    if (!cantLogin || !login.stored) throw e;

    const user = String(body?.username ?? '').trim();
    if (!user) {
      const err = new Error(
        `The ${login.user} account no longer works on this router — it was probably reset or `
        + 'restored. Enter the router’s admin username and password once and it will be created again.');
      err.needsAdmin = true;
      throw err;
    }
    const fallback = { user, password: String(body?.password ?? ''), stored: false };
    return {
      conn: await ros.connect({ host, port, user: fallback.user, password: fallback.password }),
      login: fallback,
    };
  }
}

/**
 * The tenant's own standing with the platform: licence validity, and whatever
 * they owe us.
 *
 * Everything the dashboard needs to decide what to show, computed here so the
 * date arithmetic is not repeated in the browser against a clock we do not
 * control.
 */
app.get('/api/licence', wrap(async (req, res) => {
  const { rows: [row] } = await pool.query(`
    select t.status, t.suspended_reason, t.licence_ends, t.converted_at, t.billing_credit, t.flat_monthly_fee,
           (t.licence_ends - current_date) as days_left,
           (t.licence_ends is not null and t.licence_ends < current_date) as lapsed,
           (select coalesce(sum(c.total), 0) from tenant_charges c
             where c.tenant_id = t.id and c.status in ('open', 'invoiced')) as owed
      from tenants t where t.id = $1`, [req.tenant.id]);

  const daysLeft = row?.days_left == null ? null : Number(row.days_left);
  // Expired the day the date passes, not whenever the nightly job next runs.
  const readOnly = row?.status === 'readonly' || (row?.status === 'suspended' && row?.suspended_reason === 'expired')
    || (['active', 'trial'].includes(row?.status) && !!row?.lapsed);
  const trialEnded = readOnly && !row?.converted_at;
  const credit = Number(row?.billing_credit ?? 0);
  const { activationFeeFor } = await import('./country-prices.js');
  const act = await activationFeeFor(req.tenant.id);   // in the tenant's own country's currency
  // What they actually need to pay now: the activation fee after a trial, otherwise
  // their unpaid statements, less anything already paid ahead.
  // A paying tenant locked out with no statement to pay reinstates with the activation fee too.
  const reinstate = readOnly && !!row?.converted_at && Number(row?.owed ?? 0) === 0;
  const amountDue = trialEnded || reinstate
    ? Math.max(0, (reinstate ? reinstateFee(row?.flat_monthly_fee, act) : act) - credit)
    : Math.max(0, Number(row?.owed ?? 0) - credit);
  res.json({
    status: row?.status ?? 'active',
    readOnly,
    trial: row?.status === 'trial' && !readOnly,
    trialEnded,
    lockAt: readOnly ? null : (row?.licence_ends ? `${new Date(row.licence_ends).toISOString().slice(0, 10)}T10:00:00+03:00` : null),
    activationFee: trialEnded ? act : reinstate ? reinstateFee(row?.flat_monthly_fee, act) : null,
    amountDue,
    licenceEnds: row?.licence_ends ?? null,
    daysLeft,
    // Invoicing belongs to WHMCS. All this reports is how long the licence has
    // left, and whether it is close enough to be worth saying so.
    expiringSoon: daysLeft != null && daysLeft <= 7,
  });
}));

/**
 * Compare the router's RADIUS settings against what this server expects.
 *
 * Also reports the server's own side, so "confirm the IPs and the password" has
 * one answer in one place instead of being reconstructed from three screens.
 */
app.post('/api/routers/:id/radius-check', wrap(async (req, res) => {
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  const { SERVER_IP } = await import('./tunnel.js');

  const { rows: [r] } = await pool.query(
    'select * from routers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!r) return res.status(404).json({ error: 'No such router' });

  const coaPort = Number(process.env.RADIUS_COA_PORT ?? 3799);
  const expected = {
    radiusServer: SERVER_IP,
    authPort: 1812,
    acctPort: 1813,
    coaPort,
    nasAddress: String(r.host).split('/')[0],
    // The secret itself is not returned; the comparison happens server-side.
    secretSetOnServer: Boolean(r.secret),
  };

  // The `nas` view is derived from the routers table, so this is all but
  // guaranteed for a router that exists. It is reported not as a test but as the
  // one address RADIUS will accept from: a router sending from anything else —
  // its LAN address, say, rather than its tunnel address — is dropped without a
  // reply, and that is the failure this whole screen exists to make visible.
  const { rows: [nas] } = await pool.query(
    'select nasname, shortname from nas where nasname = $1', [expected.nasAddress]);

  const login = await routerLogin(r, req.body, secrets);
  if (!login) {
    return res.json({
      expected,
      knownToRadius: Boolean(nas),
      checks: null,
      note: 'Router login needed to read its side.',
    });
  }

  let conn;
  try {
    conn = await ros.connect({ host: expected.nasAddress, port: r.api_port ?? 8728, user: login.user, password: login.password });
    const { checks, ok } = await ros.radiusCheck(conn, {
      serverIp: SERVER_IP, secret: r.secret, coaPort,
    });
    res.json({ expected, knownToRadius: Boolean(nas), ok: ok && Boolean(nas), checks });
  } catch (e) {
    res.status(502).json({
      expected,
      knownToRadius: Boolean(nas),
      error: describeRouterError(conn?.__socketError ?? e, expected.nasAddress, r.api_port ?? 8728),
    });
  } finally {
    if (conn) ros.close(conn);
  }
}));

/**
 * Tunnels that are connected right now, matched against what we think.
 *
 * Exists because of a failure that wasted a lot of time: the router dialled in
 * on 10.50.3.2, the UI said 10.50.2.2, and nothing anywhere pointed out that the
 * two disagreed. Every push then failed with a connection timeout, which reads
 * as "the router is down" rather than "you are calling the wrong number".
 */
/**
 * Is a MikroTik answering yet? Used while a new router's script is being pasted: a plain TCP connection to its API port on
 * its tunnel address, so "waiting" turns into "connected" by itself the moment the tunnel and the API are both up. Nothing is
 * sent and no login is tried.
 *
 * Only private addresses (where tunnels hand out addresses), never a public one: this must not become a way to scan the
 * internet from the server.
 */
app.get('/api/routers/probe', requirePermission('routers.configure'), wrap(async (req, res) => {
  const net = await import('node:net');
  const host = String(req.query.host ?? '').trim().split('/')[0];
  const port = Math.round(Number(req.query.port) || 8728);
  const o = host.split('.').map(Number);
  const privateV4 = net.isIPv4(host) && (o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168) || (o[0] === 100 && o[1] >= 64 && o[1] <= 127));
  if (!privateV4 || port < 1 || port > 65535) return res.status(400).json({ error: 'Only a tunnel (private) address can be checked.' });
  const t0 = Date.now();
  const reachable = await new Promise((done) => {
    const sock = net.connect({ host, port });
    const end = (ok) => { sock.destroy(); done(ok); };
    sock.setTimeout(3000, () => end(false));
    sock.once('connect', () => end(true));
    sock.once('error', () => end(false));
  });
  res.json({ reachable, ms: reachable ? Date.now() - t0 : null });
}));

app.get('/api/routers/tunnels', wrap(async (req, res) => {
  const { liveTunnels } = await import('./tunnel.js');
  const { rows: routers } = await pool.query(
    'select id, name, host, status from routers where tenant_id=$1', [req.tenant.id]);
  const { rows: [t] } = await pool.query(
    'select tunnel_subnet from tenants where id=$1', [req.tenant.id]);

  const mine = t?.tunnel_subnet
    ? String(t.tunnel_subnet).split('/')[0].split('.').slice(0, 3).join('.')
    : '';
  const byHost = new Map(routers.map((r) => [String(r.host).split('/')[0], r]));

  // Only this tenant's block. The status file is server-wide and one tenant must
  // not be shown another's routers.
  const tunnels = (await liveTunnels())
    .filter((t) => !mine || t.address.startsWith(`${mine}.`))
    .map((t) => ({ ...t, router: byHost.get(t.address) ?? null }));

  const live = new Set(tunnels.map((t) => t.address));

  /**
   * Routers being turned away right now.
   *
   * A revoked credential does not stop the router using it — RouterOS retries
   * every few seconds indefinitely — so the fleet looks down and nothing says
   * why. Ten minutes is recent enough to mean "happening now" rather than
   * "happened once last week".
   *
   * Matched to this tenant by the username, which carries the tenant's tunnel
   * block: router-3-2 is in 10.50.3.0/24. A name from before that scheme is
   * shown to nobody rather than to the wrong tenant.
   */
  const { rows: rejected } = await pool.query(
    `select username, count(*)::int tries, max(at) last_try
       from ovpn_auth_failures
      where at > now() - interval '10 minutes'
      group by username order by last_try desc`);
  const mineRejected = mine
    ? rejected.filter((r) => new RegExp(`^router-${mine.split('.')[2]}-`).test(r.username))
    : [];

  res.json({
    tunnels,
    rejected: mineRejected,
    // A router whose address is not connected, when some other address is. That
    // pairing is what makes it a mismatch rather than simply being offline.
    // A router that is answering is not stale, whatever the OpenVPN list says: one on WireGuard is never in it.
    stale: routers
      .filter((r) => r.status !== 'up' && !live.has(String(r.host).split('/')[0]))
      .map((r) => ({ ...r, suggestion: tunnels.find((t) => !t.router)?.address ?? null })),
  });
}));

/**
 * Check the login page is reachable and is actually ours before the router
 * installs it.
 *
 * Caddy served the React bundle for /hotspot/* for a while, so the router
 * fetched 715 bytes of index.html, installed it, reported success, and every
 * guest got a blank white screen. The router cannot tell one HTML file from
 * another; the server can, and it is the one issuing the instruction.
 */
async function loginPageReachable(url) {
  const { MARKER } = await import('./hotspot-portal.js');
  try {
    const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(10000) });
    if (!res.ok) return `the page returned HTTP ${res.status}`;
    const body = await res.text();
    if (!body.includes(MARKER)) {
      return 'that URL does not serve the login page — check the /hotspot/* route reaches the API';
    }
    return null;
  } catch (e) {
    return `the page could not be fetched from this server (${e.message})`;
  }
}

/**
 * Run one push step with a deadline and a name.
 *
 * Two failures this prevents. A RouterOS write that never answers hangs the
 * request forever — the browser sits on "Applying…" with no way to tell a slow
 * link from a dead one, which is what a stuck push actually looked like. And a
 * bare error message ("timeout", "no such item") says nothing about which of a
 * dozen commands produced it.
 *
 * 20 seconds per step: long enough for a slow tunnel to a rural tower, short
 * enough that a failure is reported while the operator is still watching.
 */
const routerJobStep = new AsyncLocalStorage();   // the background job (if any) a router push is running in
async function step(label, fn, ms = 20000) {
  // A push running as a background job says which step it is on, so the dialog can show it while it waits.
  const job = routerJobStep.getStore();
  if (job && !job.done) { job.step = label; job.stepAt = Date.now(); }
  let timer;
  try {
    return await Promise.race([
      fn(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}: no reply after ${ms / 1000}s`)), ms);
      }),
    ]);
  } catch (e) {
    // The label goes on the error object, not only into the message. The push
    // routes report socket errors via conn.__socketError rather than the thrown
    // error, so a message-only label was discarded exactly when it mattered --
    // a mid-push disconnect produced a generic "no response from the router"
    // and never said which command caused it.
    e.step = e.step ?? label;
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** Prefix a router error with the step that produced it, when we know it. */
function atStep(e, message) {
  return e?.step ? `${e.step} — ${message}` : message;
}

/**
 * Push the whole hotspot to one router, in one press.
 *
 * Separate from Configure because the two are wanted at different moments: a
 * PPPoE tower is configured once and left, while a hotspot site gets its
 * captive portal set up, checked, and set up again after someone changes the
 * plan. Bundling them meant re-pushing PPPoE to fix a hotspot.
 *
 * Everything here is idempotent, so the answer to "did that work?" is always to
 * press it again and read the result.
 */
/**
 * Push the whole hotspot to one router — the shared logic behind both the
 * manual "Configure hotspot" button and the automatic re-push whenever a
 * hotspot_settings field this reads from gets saved. Returns a plain result
 * object rather than writing an HTTP response, so both callers can shape
 * their own behavior (an HTTP status vs. a background log line) around the
 * same push.
 *
 * result.needsAdmin is the one outcome an automatic caller must treat as
 * "nothing to do yet," not a failure — a router that has never been
 * Configured has no stored credentials for this to use unattended, and
 * unlike everything else here, minting one requires a human typing the
 * router's real admin password in once.
 */
async function runHotspotPush(tenantId, routerId, opts = {}) {
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  const { SERVER_IP } = await import('./tunnel.js');

  const { rows: [r] } = await pool.query(
    'select * from routers where id=$1 and tenant_id=$2', [routerId, tenantId]);
  if (!r) return { ok: false, status: 404, error: 'No such router' };

  const { rows: [hs] } = await pool.query(
    'select * from hotspot_settings where tenant_id=$1', [tenantId]);
  const { rows: [t] } = await pool.query(
    'select subdomain from tenants where id=$1', [tenantId]);

  const host = String(r.host).split('/')[0];
  const login = await routerLogin(r, opts, secrets);
  if (!login) return {
    ok: false, status: 428, needsAdmin: true,
    error: 'Enter the router’s admin username and password once. A dedicated account is created from it and used for every push after that.',
  };

  // The bridge to build on. Ports are only needed the first time; afterwards the
  // bridge already exists and we attach to it by name.
  const lanPorts = Array.isArray(opts?.lanPorts) ? opts.lanPorts : [];
  const bridgeName = String(opts?.bridge ?? 'bridge-lan').trim() || 'bridge-lan';

  const done = [];
  let conn;
  try {
    conn = await step('connect', () =>
      ros.connect({ host, port: r.api_port ?? 8728, user: login.user, password: login.password }));

    // Same reconnect-once wrapper as Configure. A hotspot push is the longer of
    // the two — it fetches the login page over the tunnel as well — so it is the
    // more likely of the two to have a redial land in the middle of it.
    const tryStep = async (label, fn, ms) => {
      try {
        return await step(label, fn, ms);
      } catch (e) {
        if (!lostConnection(e)) throw e;
        try { ros.close(conn); } catch { /* already gone */ }
        conn = await ros.connect({
          host, port: r.api_port ?? 8728, user: login.user, password: login.password,
        });
        done.push(`the tunnel dropped during ${label} — reconnected and carried on`);
        return await step(label, fn, ms);
      }
    };

    // 40s, not the 20s default. ensureBridge now makes far fewer round trips
    // than it used to — the uplink-safety checks were re-fetching the same
    // bridge and port lists two and three times each — but it is still six or
    // seven queries before anything is written, and a slow rural tunnel can
    // still make that add up.
    const bridge = await tryStep('bridge', () =>
      ros.ensureBridge(conn, { name: bridgeName, ports: lanPorts }), 40000);
    if (bridge.added.length) done.push(`bridged ${bridge.added.join(', ')} into ${bridge.bridge}`);

    // RADIUS first: a hotspot server that comes up before the router knows where
    // to authenticate will refuse every login until the next push.
    // 45s, not the 20s default. This lists the router's RADIUS servers, writes
    // one, removes any duplicates and enables CoA — four round trips over a
    // tunnel that may be on a rural link, and the flat deadline was failing a
    // step that was working, just slowly.
    await tryStep('RADIUS', () => ros.applyRadius(conn, {
      serverIp: SERVER_IP,
      secret: r.secret,
      coaPort: Number(process.env.RADIUS_COA_PORT ?? 3799),
      services: r.role === 'both' ? 'ppp,hotspot' : 'hotspot',
    }), 45000);
    done.push(`RADIUS pointed at ${SERVER_IP}`);

    const built = await tryStep('hotspot server, DHCP and pool', () =>
      ros.applyHotspotServer(conn, {
        bridge: bridge.bridge,
        // Every tenant's routers got the identical 'billing.spot' default
        // otherwise — harmless on a single isolated LAN, but it meant the
        // captive-portal page's own JS could never reliably name "the
        // router's real hotspot host" for anything tenant-specific, and an
        // operator managing several networks saw the same name on all of
        // them. Kept as the literal fallback only for a tenant with no
        // subdomain yet, matching what has always been pushed until now.
        dnsName: t?.subdomain ? `${t.subdomain}.spot` : 'billing.spot',
        network: opts?.hotspotNetwork ?? hs?.hotspot_network ?? '10.5.50.0/24',
      }), 40000);
    done.push(`hotspot on ${bridge.bridge} at ${built.gateway}, pool ${built.pool}`);
    if (built.changed.length) done.push(`created ${built.changed.join(', ')}`);

    // One hs-cookie-<N> profile per distinct hotspot bundle length this
    // tenant sells — see radius.js's ensureHotspotProfiles/
    // hotspotCookieProfile for why a single flat one cannot serve every
    // bundle length safely.
    const { ensureHotspotProfiles } = await import('./radius.js');
    await tryStep('hotspot user profiles', () => ensureHotspotProfiles(conn, pool, tenantId, hs), 40000);
    const multiDevice = hs?.multi_device ?? true;
    done.push(`sessions use hs-cookie-<N> (${multiDevice ? 3 : 1} device`
      + `${multiDevice ? 's' : ''} per code, `
      + `${hs?.bind_mac ?? true ? 'device remembered' : 'code required each time'})`);

    // Masquerade, stated as its own step rather than buried inside building the
    // hotspot. It is the difference between guests having an address and guests
    // having internet, and when it is missing nobody can tell from the result
    // that it was ever meant to happen.
    const nat = await tryStep('NAT', () => ros.applyNat(conn, {
      subnet: opts?.hotspotNetwork ?? hs?.hotspot_network ?? '10.5.50.0/24',
    }));
    done.push(nat.wan
      ? `masquerading guests out ${nat.wan}`
      : 'masquerading guests (uplink not identified, so out of every interface)');

    // Before the walled garden: a guest who cannot resolve a single hostname
    // never gets as far as needing one allowed. This is the usual reason the
    // captive-portal popup does not appear at all — not a page problem, a DNS
    // problem, and one indistinguishable from "nothing is wrong here" by
    // reading the walled garden or the login page alone.
    //
    // hotspotSubnet also rate-limits the guest side of this same open
    // resolver — see applyDnsProxy's own comment on why an open DNS proxy is
    // the standard way a captive portal gets bypassed for free (DNS
    // tunneling, the same trick every "VPN injector" app relies on).
    const dnsProxy = await tryStep('DNS proxy', () => ros.applyDnsProxy(conn, {
      hotspotSubnet: opts?.hotspotNetwork ?? hs?.hotspot_network ?? '10.5.50.0/24',
    }), 40000);
    if (dnsProxy.repaired?.length) done.push(...dnsProxy.repaired);
    done.push(dnsProxy.protected
      ? `DNS proxy open to guests, blocked from ${dnsProxy.wan}, guest DNS rate-limited against tunneling`
      : dnsProxy.enabled
        ? `DNS proxy open to guests — could not confirm the uplink to firewall it, so check this by hand`
        : `could not enable the DNS proxy safely (no uplink identified) — guests will not be able to resolve names, and the popup will not appear`);

    // The tenant's own portal must be reachable before login or a guest cannot
    // buy anything — that is the entire point of the walled garden here.
    const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();
    const portal = t?.subdomain ? `${t.subdomain}.${root}` : null;
    const gardenHosts = [...(hs?.walled_garden ?? []), portal].filter(Boolean);
    const garden = await tryStep('walled garden', () => ros.applyWalledGarden(conn, gardenHosts), 40000);
    done.push(`walled garden allows ${garden.allowed} host${garden.allowed === 1 ? '' : 's'}`
      + (portal ? `, including ${portal}` : ''));
    // A sign-in page behind Cloudflare is the usual reason guests on EVERY router stop reaching it: Cloudflare answers with a different pair of
    // addresses from one resolver and place to the next, and the router can only allow the ones it was told. Say so where it will be read.
    if (portal) {
      try {
        const behind = (await ros.resolveEverywhere(portal)).filter(isCloudflareIp);
        if (behind.length) {
          done.push(`WARNING: ${portal} is behind Cloudflare (it answers with ${behind.join(', ')}). Cloudflare gives different addresses to different guests, so some may not reach the sign-in page. In Cloudflare, set the DNS record for ${portal} to "DNS only" (grey cloud).`);
        }
      } catch { /* a warning only */ }
    }

    // The tenant's own login page, replacing MikroTik's. Non-fatal: a hotspot
    // serving the stock page still sells bundles and still authenticates, so a
    // router that cannot reach the internet to fetch it should not fail the
    // whole push — it should say so and leave everything else in place.
    if (portal) {
      try {
        const url = `https://${portal}/hotspot/login.html?router=${r.id}`;
        const unreachable = await loginPageReachable(url);
        if (unreachable) throw new Error(unreachable);

        const page = await tryStep('login page', () =>
          ros.pushHotspotPage(conn, { url, bridge: bridge.bridge }), 40000);
        done.push(`installed the ${portal} login page at ${page.path} (${page.bytes} bytes)`);
      } catch (e) {
        done.push(`could not install the login page (${e.message}) — the stock MikroTik page stays`);
      }
    }

    const ttl = await tryStep('anti-sharing rule', () => ros.applyAntiSharing(conn, { bridge: bridge.bridge }));
    done.push(ttl.created
      ? 'anti-sharing TTL rule added'
      : 'anti-sharing TTL rule already in place');

    // Protection against getting out without paying (DNS and ICMP tunnels, IPv6, SNI tricks on the walled garden, VPN ports): the choices are
    // under Settings → Security. Not fatal: the hotspot works without it.
    try {
      const { rows: [sec] } = await pool.query('select anti_tunnel from security_settings where tenant_id=$1', [tenantId]);
      const guestNet = opts?.hotspotNetwork ?? hs?.hotspot_network ?? '10.5.50.0/24';
      const tun = await tryStep('anti-tunnel rules', () => ros.applyAntiTunnel(conn, {
        subnet: guestNet, bridge: bridge.bridge, hosts: gardenHosts, options: sec?.anti_tunnel ?? {},
      }), 40000);
      done.push(`anti-tunnel rules: ${tun.added} added, ${tun.updated} fixed, ${tun.removed} removed`);
      for (const n of tun.notes) done.push(n);
    } catch (e) {
      done.push(`anti-tunnel rules not applied (${e.message})`);
    }

    await pool.query(
      `update routers set autoconfig_last_at=now(), autoconfig_last_ok=true,
              autoconfig_last_error=null, status='up', last_seen=now() where id=$1`, [r.id]);

    console.log('hotspot push', r.name, host, '→ ok:', done.join('; '));
    return { ok: true, applied: done, gateway: built.gateway };
  } catch (e) {
    let message = atStep(e, describeRouterError(conn?.__socketError ?? e, host, r.api_port ?? 8728));
    if (!conn) {
      const why = await explainUnreachable(tenantId, host);
      // Replace the guess rather than append to it. The stock text asks whether
      // the tunnel is up and whether the address is the right one; when both can
      // be answered, asking as well only buries the answer.
      if (why) message = `${atStep(e, `Could not reach ${host}:${r.api_port ?? 8728}.`)}${why}`;
    }
    await pool.query(
      'update routers set autoconfig_last_at=now(), autoconfig_last_ok=false, autoconfig_last_error=$2 where id=$1',
      [r.id, message.slice(0, 300)]).catch(() => {});
    // Logged as well as returned. An automatic caller has no response to
    // answer errors through at all, and the manual route below no longer
    // goes through the wrap() handler for this either — a failed push left
    // `docker compose logs api` showing only the startup line otherwise,
    // which reads as "nothing happened" rather than "it failed".
    console.error('hotspot push', r.name, host, '→', message,
      done.length ? `(after: ${done.join('; ')})` : '(nothing applied)');
    // The steps that did land are worth reporting: "it failed" is far less
    // useful than "it failed after the hotspot came up, at the firewall".
    return { ok: false, status: 502, error: message, applied: done };
  } finally {
    if (conn) ros.close(conn);
  }
}

app.post('/api/routers/:id/hotspot', requirePermission('routers.configure'), asBackgroundJob, wrap(async (req, res) => {
  const result = await runHotspotPush(req.tenant.id, req.params.id, req.body);
  if (!result.ok) return res.status(result.status ?? 502).json({
    error: result.error, applied: result.applied, needsAdmin: result.needsAdmin,
  });
  res.json({ ok: true, applied: result.applied, gateway: result.gateway });
}));

/**
 * Ask the router why the captive portal is not appearing.
 *
 * Read-only. Every cause of "the login page does not pop" is visible on the
 * router, so this reports them all at once instead of the operator and I
 * eliminating them one round trip at a time.
 */
/**
 * Leftovers from a previous billing system on this router — read-only preview.
 * See routeros.js's findLegacyRules for what is and is never proposed.
 */
app.post('/api/routers/:id/cleanup-preview', requirePermission('routers.configure'), wrap(async (req, res) => {
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');

  const { rows: [r] } = await pool.query(
    'select * from routers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!r) return res.status(404).json({ error: 'No such router' });

  const host = String(r.host).split('/')[0];
  const login = await routerLogin(r, req.body, secrets);
  if (!login) return res.status(428).json({ error: 'Configure this router first.', needsAdmin: true });

  let conn;
  try {
    conn = await step('connect', () =>
      ros.connect({ host, port: r.api_port ?? 8728, user: login.user, password: login.password }));
    const items = await step('scan for old rules', () => ros.findLegacyRules(conn), 40000);
    res.json({ items });
  } catch (e) {
    res.status(502).json({ error: atStep(e, describeRouterError(conn?.__socketError ?? e, host, r.api_port ?? 8728)) });
  } finally {
    if (conn) ros.close(conn);
  }
}));

/** Remove the rows the operator ticked in the preview, after a backup on the router. */
app.post('/api/routers/:id/cleanup-apply', requirePermission('routers.configure'), wrap(async (req, res) => {
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');

  const keys = Array.isArray(req.body?.keys) ? req.body.keys.filter((k) => typeof k === 'string').slice(0, 500) : [];
  if (!keys.length) return res.status(400).json({ error: 'Nothing was selected.' });

  const { rows: [r] } = await pool.query(
    'select * from routers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!r) return res.status(404).json({ error: 'No such router' });

  const host = String(r.host).split('/')[0];
  const login = await routerLogin(r, req.body, secrets);
  if (!login) return res.status(428).json({ error: 'Configure this router first.', needsAdmin: true });

  let conn;
  try {
    conn = await step('connect', () =>
      ros.connect({ host, port: r.api_port ?? 8728, user: login.user, password: login.password }));
    const out = await step('remove old rules', () => ros.removeLegacyRules(conn, keys), 120000);
    console.log(`cleanup: ${req.tenant.id} router ${r.id} removed ${out.removed}, failed ${out.failed.length}, backup ${out.backup}`);
    res.json(out);
  } catch (e) {
    res.status(502).json({ error: atStep(e, describeRouterError(conn?.__socketError ?? e, host, r.api_port ?? 8728)) });
  } finally {
    if (conn) ros.close(conn);
  }
}));

/**
 * Which login page each hotspot router is serving, and (apply) re-send it to the ones that are behind. Reading is free; sending only
 * rewrites the router's login.html, the same file a landing-page edit already re-sends.
 */
app.post('/api/hotspot/login-pages', requirePermission('routers.configure'), wrap(async (req, res) => {
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  const { PAGE_VERSION } = await import('./hotspot-portal.js');
  const apply = !!req.body?.apply;
  const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();
  const { rows: [t] } = await pool.query('select subdomain from tenants where id=$1', [req.tenant.id]);
  const portal = t?.subdomain ? `${t.subdomain}.${root}` : null;
  const { rows: routers } = await pool.query(
    `select id, name, host, api_port, service_user, service_password_enc from routers
      where tenant_id=$1 and role in ('hotspot','both') order by name`, [req.tenant.id]);
  const out = [];
  for (const r of routers) {
    const row = { id: r.id, name: r.name, state: 'offline', version: null, note: null };
    if (!r.service_user || !r.service_password_enc) { row.state = 'unconfigured'; row.note = 'Press Configure on this router first.'; out.push(row); continue; }
    let conn;
    try {
      conn = await ros.connect({ host: String(r.host).split('/')[0], port: r.api_port ?? 8728, user: r.service_user, password: secrets.decrypt(r.service_password_enc), timeoutSec: 8 });
      const info = await ros.loginPageInfo(conn, PAGE_VERSION);
      row.state = info.state; row.version = info.version;
      if (apply && info.state !== 'current' && portal) {
        const url = `https://${portal}/hotspot/login.html?router=${r.id}`;
        const unreachable = await loginPageReachable(url);
        if (unreachable) row.note = unreachable;
        else {
          const page = await ros.pushHotspotPage(conn, { url });
          row.state = 'updated'; row.note = `${page.bytes} bytes sent`;
        }
      }
    } catch (e) {
      row.state = 'offline'; row.note = e.message;
    } finally {
      if (conn) try { ros.close(conn); } catch { /* already gone */ }
    }
    out.push(row);
  }
  res.json({ current: PAGE_VERSION, applied: apply, routers: out });
}));

app.post('/api/routers/:id/hotspot-check', requirePermission('routers.configure'), wrap(async (req, res) => {
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');

  const { rows: [r] } = await pool.query(
    'select * from routers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!r) return res.status(404).json({ error: 'No such router' });

  const host = String(r.host).split('/')[0];
  const login = await routerLogin(r, req.body, secrets);
  if (!login) return res.status(428).json({ error: 'Configure this router first.', needsAdmin: true });

  let conn;
  try {
    conn = await step('connect', () =>
      ros.connect({ host, port: r.api_port ?? 8728, user: login.user, password: login.password }));
    const report = await step('read the hotspot', () => ros.hotspotCheck(conn), 30000);

    // What the guest's phone would have to fetch, so a wrong or unreachable
    // page can be told apart from a hotspot that is not running at all.
    const { rows: [t] } = await pool.query('select subdomain from tenants where id=$1', [req.tenant.id]);
    const rootDomain = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();
    res.json({ ...report, pageUrl: t?.subdomain ? `https://${t.subdomain}.${rootDomain}/hotspot/login.html` : null });
  } catch (e) {
    res.status(502).json({ error: atStep(e, describeRouterError(conn?.__socketError ?? e, host, r.api_port ?? 8728)) });
  } finally {
    if (conn) ros.close(conn);
  }
}));

/**
 * Live throughput per port.
 *
 * Polled by the browser rather than pushed, and each poll opens and closes its
 * own connection. Holding one open per operator watching a screen would leave
 * sockets on the router whenever a tab is closed or a laptop is shut, and
 * RouterOS has a small connection limit that is unpleasant to exhaust.
 */
/**
 * Two different latencies, deliberately told apart rather than folded into
 * one number: how fast *we* can reach the router (the API connect itself,
 * timed — the same round trip every push/read this router does already
 * makes, over whichever tunnel it's on) versus how the router's own uplink
 * to the real internet is doing (RouterOS pinging out itself, not through
 * us at all). A site can have a perfectly healthy tunnel and a miserable
 * uplink, or the reverse — an operator troubleshooting "this site feels
 * slow" needs to know which one it is before they know who to call.
 */
app.post('/api/routers/:id/ping', requirePermission('routers.view'), wrap(async (req, res) => {
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');

  const { rows: [r] } = await pool.query(
    'select * from routers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!r) return res.status(404).json({ error: 'No such router' });

  const host = String(r.host).split('/')[0];
  const login = await routerLogin(r, req.body, secrets);
  if (!login) return res.status(428).json({ error: 'Configure this router first.', needsAdmin: true });

  let conn;
  try {
    const connectStarted = Date.now();
    conn = await step('connect', () =>
      ros.connect({ host, port: r.api_port ?? 8728, user: login.user, password: login.password }));
    const serverToRouterMs = Date.now() - connectStarted;
    // 8.8.8.8, not this server's own address — the point is the router's
    // uplink to the wider internet, which pinging back through the same
    // tunnel it's asking about would not actually test.
    const routerToInternet = await step('ping 8.8.8.8', () => ros.pingHost(conn, '8.8.8.8', 4), 15000);
    res.json({ serverToRouterMs, routerToInternet, at: new Date().toISOString() });
  } catch (e) {
    res.status(502).json({ error: atStep(e, describeRouterError(conn?.__socketError ?? e, host, r.api_port ?? 8728)) });
  } finally {
    if (conn) ros.close(conn);
  }
}));

/**
 * The Router details page: the router as billing knows it, what it says about itself right now (routeros.js routerDetails), and its recent
 * alerts (offline now, internet links going down and up, chained devices going offline). A router that cannot be reached still answers with
 * what billing knows and the alerts, plus why it could not be read.
 */
app.post('/api/routers/:id/details', requirePermission('routers.view'), wrap(async (req, res) => {
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  const { rows: [r] } = await pool.query('select * from routers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!r) return res.status(404).json({ error: 'No such router' });

  const alerts = [];
  if (r.status !== 'up') alerts.push({ at: r.offline_since ?? null, level: 'down', text: `The router is ${r.status === 'down' ? 'offline' : r.status}.` });
  const { rows: wan } = await pool.query(
    'select iface, up, at from wan_link_events where router_id=$1 and tenant_id=$2 order by at desc limit 10', [r.id, req.tenant.id]).catch(() => ({ rows: [] }));
  for (const w of wan) alerts.push({ at: w.at, level: w.up ? 'ok' : 'down', text: `Internet link ${w.iface} ${w.up ? 'came back' : 'went down'}.` });
  const { rows: chain } = await pool.query(
    `select e.at, e.event, coalesce(c.name, c.hostname, c.mac) as who, c.port
       from chained_events e join chained_routers c on c.id = e.chained_id
      where c.router_id=$1 and e.tenant_id=$2 and e.event in ('Offline','Back online','Port restarted','Port restart failed')
      order by e.at desc limit 10`, [r.id, req.tenant.id]).catch(() => ({ rows: [] }));
  for (const c of chain) alerts.push({ at: c.at, level: c.event === 'Back online' ? 'ok' : c.event === 'Port restarted' ? 'info' : 'down', text: `${c.who}${c.port ? ` (${c.port})` : ''}: ${c.event.toLowerCase()}.` });
  alerts.sort((a, b) => new Date(b.at ?? Date.now()) - new Date(a.at ?? Date.now()));

  const router = {
    id: r.id, name: r.name, host: String(r.host ?? '').split('/')[0], role: r.role, status: r.status, offlineSince: r.offline_since ?? null,
    apiPort: r.api_port ?? 8728, serviceUser: r.service_user ?? null,
  };
  const host = router.host;
  const login = await routerLogin(r, req.body, secrets);
  if (!login) return res.json({ router, info: null, error: 'This router has not been configured from billing yet, so it cannot be read.', alerts: alerts.slice(0, 15) });
  let conn;
  try {
    conn = await step('connect', () => ros.connect({ host, port: r.api_port ?? 8728, user: login.user, password: login.password }));
    const info = await step('read the router', () => ros.routerDetails(conn), 30000);
    res.json({ router, info, error: null, readAt: new Date().toISOString(), alerts: alerts.slice(0, 15) });
  } catch (e) {
    res.json({ router, info: null, error: atStep(e, describeRouterError(conn?.__socketError ?? e, host, r.api_port ?? 8728)), alerts: alerts.slice(0, 15) });
  } finally {
    if (conn) ros.close(conn);
  }
}));

/** Live CPU/memory/uptime/version off the router itself — see routeros.js's systemInfo. */
app.post('/api/routers/:id/system-info', requirePermission('routers.view'), wrap(async (req, res) => {
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');

  const { rows: [r] } = await pool.query(
    'select * from routers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!r) return res.status(404).json({ error: 'No such router' });

  const host = String(r.host).split('/')[0];
  const login = await routerLogin(r, req.body, secrets);
  if (!login) return res.status(428).json({ error: 'Configure this router first.', needsAdmin: true });

  let conn;
  try {
    conn = await step('connect', () =>
      ros.connect({ host, port: r.api_port ?? 8728, user: login.user, password: login.password }));
    const info = await step('read system info', () => ros.systemInfo(conn));
    res.json(info);
  } catch (e) {
    res.status(502).json({ error: atStep(e, describeRouterError(conn?.__socketError ?? e, host, r.api_port ?? 8728)) });
  } finally {
    if (conn) ros.close(conn);
  }
}));

/**
 * More than one internet link on a router (wan-balance.js): failover, or sharing the load with failover. Its own permission,
 * routers.balance, because a mistake here takes every customer on the router offline.
 *
 *   POST   /api/routers/:id/wan-links      what the router has now: its interfaces, the links it already uses, and the setup if one is on
 *   POST   /api/routers/:id/wan-balance    { mode, links, apply }. Without apply it only answers what would change.
 *   DELETE /api/routers/:id/wan-balance    take the setup off and put the router's own default route back
 */
async function wanRouter(req, res) {
  const secrets = await import('./secrets.js');
  const { rows: [r] } = await pool.query('select * from routers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!r) { res.status(404).json({ error: 'No such router' }); return null; }
  const login = await routerLogin(r, req.body, secrets);
  if (!login) { res.status(428).json({ error: 'Configure this router first.', needsAdmin: true }); return null; }
  return { r, login, host: String(r.host).split('/')[0], port: r.api_port ?? 8728 };
}

app.post('/api/routers/:id/wan-links', requirePermission('routers.balance'), wrap(async (req, res) => {
  const ros = await import('./routeros.js');
  const wb = await import('./wan-balance.js');
  const t = await wanRouter(req, res);
  if (!t) return;
  let conn;
  try {
    conn = await step('connect', () => ros.connect({ host: t.host, port: t.port, user: t.login.user, password: t.login.password }));
    const st = await step('read the links', () => wb.read(conn), 30000);
    const live = wb.live(st);
    // Statistics come from what the watcher has stored, not from the router. Absent until its tables exist.
    const stats = live.active && t.r.wan_balance?.config
      ? await (await import('./wan-watch.js')).wanStats(t.r).catch((e) => { console.warn('wan stats:', e.message); return null; }) : null;
    res.json({
      version: st.version, interfaces: wb.interfaces(st), candidates: wb.candidates(st), probes: wb.DEFAULT_PROBES, probes2: wb.DEFAULT_PROBES2,
      saved: live.active ? (t.r.wan_balance?.config ?? null) : null, live, stats,
    });
  } catch (e) {
    res.status(502).json({ error: atStep(e, describeRouterError(conn?.__socketError ?? e, t.host, t.port)) });
  } finally {
    if (conn) ros.close(conn);
  }
}));

app.post('/api/routers/:id/wan-balance', requirePermission('routers.balance'), wrap(async (req, res) => {
  const ros = await import('./routeros.js');
  const wb = await import('./wan-balance.js');
  const t = await wanRouter(req, res);
  if (!t) return;
  const cfg = wb.normalise(req.body);
  const open = () => ros.connect({ host: t.host, port: t.port, user: t.login.user, password: t.login.password });
  let conn; let started = false;
  try {
    conn = await step('connect', open);
    const st = await step('read the links', () => wb.read(conn), 30000);
    const review = wb.check(st, cfg);
    if (req.body?.apply !== true) return res.json({ applied: false, ...review, plan: wb.describe(st, cfg) });
    if (review.blockers.length) return res.status(400).json({ error: review.blockers[0], ...review });
    // The setup is recorded on the router's row; without the column there is nowhere to keep what to put back.
    try { await pool.query('select wan_balance from routers where id=$1', [t.r.id]); }
    catch { return res.status(500).json({ error: 'The database is missing the routers.wan_balance column. Run the SQL that came with this update, then try again.' }); }

    started = true;
    const out = await step('set up the links', () => wb.apply(conn, cfg, { previousUndo: t.r.wan_balance?.undo ?? null }), 120000);
    ros.close(conn); conn = null;

    // Back in through the new routes? Only then is the router's own undo cancelled. The tunnel can take a while to settle after its
    // route changed, so this keeps trying for about a minute.
    let live = null; let lastError = null;
    for (let i = 0; i < 12 && !live; i++) {
      await ros.sleep(5000);
      let again;
      try {
        again = await ros.connect({ host: t.host, port: t.port, user: t.login.user, password: t.login.password, timeoutSec: 6 });
        await wb.confirm(again);
        live = wb.live(await wb.read(again));
      } catch (e) { lastError = e; } finally { if (again) ros.close(again); }
    }
    if (!live) {
      await pool.query('update routers set wan_balance=null where id=$1 and tenant_id=$2', [t.r.id, req.tenant.id]);
      return res.status(502).json({ error: `The links were set up, but billing could not reach the router afterwards (${lastError?.message ?? 'no answer'}). The router undoes the whole setup by itself at ${out.revertAt} (router time). Nothing more is needed; check the gateways and try again after that.` });
    }
    await pool.query('update routers set wan_balance=$3 where id=$1 and tenant_id=$2',
      [t.r.id, req.tenant.id, JSON.stringify({ config: out.config, undo: out.undo, applied_at: new Date().toISOString(), applied_by: req.session?.staff_id ?? null })]);
    res.json({ applied: true, live, notes: out.notes, warnings: out.warnings });
  } catch (e) {
    if (started) await pool.query('update routers set wan_balance=null where id=$1 and tenant_id=$2', [t.r.id, req.tenant.id]).catch(() => {});
    if (e.refused) return res.status(400).json({ error: e.message });
    const why = atStep(e, describeRouterError(conn?.__socketError ?? e, t.host, t.port));
    res.status(502).json({ error: started ? `${why}. Whatever was written has been taken off again, or the router takes it off by itself within 5 minutes.` : why });
  } finally {
    if (conn) ros.close(conn);
  }
}));

app.delete('/api/routers/:id/wan-balance', requirePermission('routers.balance'), wrap(async (req, res) => {
  const ros = await import('./routeros.js');
  const wb = await import('./wan-balance.js');
  const t = await wanRouter(req, res);
  if (!t) return;
  let conn;
  try {
    conn = await step('connect', () => ros.connect({ host: t.host, port: t.port, user: t.login.user, password: t.login.password }));
    const out = await step('remove the link setup', () => wb.remove(conn, t.r.wan_balance?.undo ?? null), 60000);
    await pool.query('update routers set wan_balance=null where id=$1 and tenant_id=$2', [t.r.id, req.tenant.id]).catch(() => {});
    res.json({ ok: true, ...out });
  } catch (e) {
    res.status(502).json({ error: atStep(e, describeRouterError(conn?.__socketError ?? e, t.host, t.port)) });
  } finally {
    if (conn) ros.close(conn);
  }
}));

app.post('/api/routers/:id/traffic', requirePermission('routers.configure'), wrap(async (req, res) => {
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');

  const { rows: [r] } = await pool.query(
    'select * from routers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!r) return res.status(404).json({ error: 'No such router' });

  const host = String(r.host).split('/')[0];
  const login = await routerLogin(r, req.body, secrets);
  if (!login) return res.status(428).json({ error: 'Configure this router first.', needsAdmin: true });

  let conn;
  try {
    conn = await step('connect', () =>
      ros.connect({ host, port: r.api_port ?? 8728, user: login.user, password: login.password }));
    const ports = await step('read traffic', () => ros.portTraffic(conn), 15000);
    res.json({ ports, at: new Date().toISOString() });
  } catch (e) {
    res.status(502).json({ error: atStep(e, describeRouterError(conn?.__socketError ?? e, host, r.api_port ?? 8728)) });
  } finally {
    if (conn) ros.close(conn);
  }
}));

/**
 * Devices connected to this router's hotspot, split into two lists: not
 * locked yet (nearbyDevices — a guest's phone, or a TV nobody has pinned
 * down) and already locked to a fixed IP (boundDevices). bindDeviceByMac/
 * unbindDeviceByMac already existed and worked — they're what the public
 * hotspot voucher flow uses to get a TV online with no login page at all —
 * but nothing let an operator do this directly for a device that isn't
 * going through a voucher purchase at all (a customer's own smart TV,
 * printer, or anything else worth always finding at the same address).
 */
app.get('/api/routers/:id/devices', requirePermission('routers.configure'), wrap(async (req, res) => {
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');

  const { rows: [r] } = await pool.query(
    'select * from routers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!r) return res.status(404).json({ error: 'No such router' });

  const host = String(r.host).split('/')[0];
  const login = await routerLogin(r, req.body, secrets);
  if (!login) return res.status(428).json({ error: 'Configure this router first.', needsAdmin: true });

  let conn;
  try {
    conn = await step('connect', () =>
      ros.connect({ host, port: r.api_port ?? 8728, user: login.user, password: login.password }));
    const [nearby, locked] = await Promise.all([
      step('nearby devices', () => ros.nearbyDevices(conn), 15000),
      step('locked devices', () => ros.boundDevices(conn), 15000),
    ]);
    res.json({ nearby, locked });
  } catch (e) {
    res.status(502).json({ error: atStep(e, describeRouterError(conn?.__socketError ?? e, host, r.api_port ?? 8728)) });
  } finally {
    if (conn) ros.close(conn);
  }
}));

app.post('/api/routers/:id/devices/lock', requirePermission('routers.configure'), wrap(async (req, res) => {
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  const { mac, downKbps, upKbps, label } = req.body ?? {};
  if (!mac) return res.status(400).json({ error: 'mac is required' });

  const { rows: [r] } = await pool.query(
    'select * from routers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!r) return res.status(404).json({ error: 'No such router' });

  const host = String(r.host).split('/')[0];
  const login = await routerLogin(r, req.body, secrets);
  if (!login) return res.status(428).json({ error: 'Configure this router first.', needsAdmin: true });

  let conn;
  try {
    conn = await step('connect', () =>
      ros.connect({ host, port: r.api_port ?? 8728, user: login.user, password: login.password }));
    const result = await step('lock device', () => ros.bindDeviceByMac(conn, {
      mac, downKbps: Number(downKbps) || 2000, upKbps: Number(upKbps) || 1000, comment: label ?? '',
    }), 20000);
    res.json(result);
  } catch (e) {
    res.status(502).json({ error: atStep(e, describeRouterError(conn?.__socketError ?? e, host, r.api_port ?? 8728)) });
  } finally {
    if (conn) ros.close(conn);
  }
}));

app.post('/api/routers/:id/devices/unlock', requirePermission('routers.configure'), wrap(async (req, res) => {
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  const { mac } = req.body ?? {};
  if (!mac) return res.status(400).json({ error: 'mac is required' });

  const { rows: [r] } = await pool.query(
    'select * from routers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!r) return res.status(404).json({ error: 'No such router' });

  const host = String(r.host).split('/')[0];
  const login = await routerLogin(r, req.body, secrets);
  if (!login) return res.status(428).json({ error: 'Configure this router first.', needsAdmin: true });

  let conn;
  try {
    conn = await step('connect', () =>
      ros.connect({ host, port: r.api_port ?? 8728, user: login.user, password: login.password }));
    await step('unlock device', () => ros.unbindDeviceByMac(conn, { mac }), 20000);
    res.json({ ok: true });
  } catch (e) {
    res.status(502).json({ error: atStep(e, describeRouterError(conn?.__socketError ?? e, host, r.api_port ?? 8728)) });
  } finally {
    if (conn) ros.close(conn);
  }
}));

/**
 * Read the PPPoE and hotspot accounts off a router, and optionally create
 * clients from them.
 *
 * Two steps on purpose. GET-like preview first, because importing several
 * hundred customers is not something to trigger by misclicking, and the
 * operator needs to see what is about to be created and which already exist.
 *
 * Names that already exist as a pppoe_user are reported and skipped rather than
 * updated: the database is authoritative once a customer is billed from here,
 * and quietly overwriting a password from a router that has drifted would cut
 * that customer off.
 *
 * A /ppp/secret with no password used to be skipped outright — nothing to
 * authenticate it with, and inventing a password for an account nobody can
 * confirm is real risks billing a stale entry from someone who left months
 * ago. /ppp/active (live right now) is what turns that risk into a fact:
 * a no-password secret that the router currently shows connected, or a live
 * PPPoE session with no /ppp/secret entry at all (a router relying purely on
 * RADIUS), is unambiguously a real customer. Both get a freshly generated
 * password here — RADIUS (radius.js's syncSubscriberCredentials), not the
 * router's own /ppp/secret, is what actually authenticates a subscriber once
 * billed from this platform, so the router's local secret being empty or
 * missing entirely is not a blocker once we know the account is live.
 *
 * Active hotspot sessions come from the same /ppp/active,/ip/hotspot/active
 * read (routeros.js's activeSessions) and are matched by MAC — a hotspot
 * login commonly has no stable username at all, but the device does.
 */
/**
 * The sorting logic behind import-secrets, pulled out on its own: pure data
 * in, categorized data out, no router or DB I/O — so it can be tested
 * directly against fixed router-shaped rows instead of only through a live
 * RouterOS socket, which is exactly the class of bug (an ordering/reference
 * mistake with no easy manual repro) this file has already shipped once.
 */
function categorizeImport(found, sessions, knownPppoe, knownMac) {
  const activeByUser = new Map(
    sessions.filter((s) => s.service === 'pppoe').map((s) => [s.username, s]));

  const importable = found.filter((f) => f.password && !knownPppoe.has(f.name));
  const already = found.filter((f) => knownPppoe.has(f.name)).map((f) => f.name);

  const noPasswordAll = found.filter((f) => !f.password && !knownPppoe.has(f.name));
  const noPasswordActive = noPasswordAll.filter((f) => activeByUser.has(f.name));
  const noPassword = noPasswordAll.filter((f) => !activeByUser.has(f.name)).map((f) => f.name);

  const secretNames = new Set(found.map((f) => f.name));
  const orphanActive = sessions.filter((s) =>
    s.service === 'pppoe' && !secretNames.has(s.username) && !knownPppoe.has(s.username));

  const seenMac = new Set();
  const hotspotImportable = sessions.filter((s) => {
    if (s.service !== 'hotspot' || !s.mac || knownMac.has(s.mac) || seenMac.has(s.mac)) return false;
    seenMac.add(s.mac);
    return true;
  });

  return { importable, already, noPassword, noPasswordActive, orphanActive, hotspotImportable, activeByUser };
}

/**
 * The router's own hotspot users (IP → Hotspot → Users), sorted. Pure, like categorizeImport above.
 * These are voucher-style logins: a name (and a password), usually with a limit on total time. One that has time left is
 * worth bringing across; one that is used up, switched off or already here is not.
 */
/** "2 HOUR UNLIMITED" → 7200, "1 HOUR" → 3600, "6 HOURS" → 21600, "30 MIN" → 1800, "1 DAY" → 86400. Null when no time is named. */
function durationFromName(name) {
  const m = /(\d+)\s*(MINUTES?|MINS?|M|HOURS?|HRS?|H|DAYS?|D|WEEKS?|W)\b/i.exec(String(name ?? ''));
  if (!m) return null;
  const n = Number(m[1]);
  const u = m[2].toUpperCase();
  const per = u.startsWith('M') ? 60 : u.startsWith('H') ? 3600 : u.startsWith('D') ? 86400 : 604800;
  return n > 0 ? n * per : null;
}

/** A phone number written in a hotspot user's comment ("254721407772 |", "0721 407 772") → 2547… , or null. */
function phoneFromComment(comment) {
  // Spaces and dashes inside a number are closed up first ("0721 407 772"), then the first number-like word is used.
  const closed = String(comment ?? '').replace(/(\d)[ -]+(?=\d)/g, '$1');
  const digits = closed.replace(/[^\d+]/g, ' ').trim().split(/\s+/)[0]?.replace(/^\+/, '') ?? '';
  if (/^254\d{9}$/.test(digits)) return digits;
  if (/^0\d{9}$/.test(digits)) return '254' + digits.slice(1);
  if (/^[17]\d{8}$/.test(digits)) return '254' + digits;
  return null;
}

/**
 * A MikroTik rate-limit ("rx/tx", optionally followed by burst values) → kbps. rx is what the router receives from the
 * client (their upload), tx what it sends (their download); a single value applies to both. Null when unreadable.
 */
function rateFromProfile(limit) {
  if (!limit) return null;
  const one = (t) => {
    const m = /^(\d+(?:\.\d+)?)([kKmMgG]?)$/.exec(String(t ?? '').trim());
    if (!m) return null;
    const n = Number(m[1]);
    const kbps = m[2] === '' ? n / 1000 : /k/i.test(m[2]) ? n : /m/i.test(m[2]) ? n * 1000 : n * 1000000;
    return Math.round(kbps);
  };
  const [first, second] = String(limit).split(/\s+/)[0].split('/');
  const up = one(first);
  const down = second != null ? one(second) : up;
  return up && down ? { upKbps: up, downKbps: down } : null;
}

/**
 * The PPPoE package a router's PPP secret belongs to, from its profile: a package named like the profile, then one
 * whose RADIUS profile is that name, then one with the same speed as the profile's rate-limit. Null when none fit.
 */
function planForPpp(profileName, rateLimit, plans) {
  const pppoe = plans.filter((p) => p.service === 'pppoe');
  const norm = (x) => String(x ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (profileName) {
    const byTitle = pppoe.find((p) => norm(p.title) === norm(profileName));
    if (byTitle) return byTitle;
    const byProfile = pppoe.find((p) => p.radius_profile && norm(p.radius_profile) === norm(profileName));
    if (byProfile) return byProfile;
  }
  const rate = rateFromProfile(rateLimit);
  if (rate) {
    const bySpeed = pppoe.find((p) => p.rate_up === rate.upKbps && p.rate_down === rate.downKbps);
    if (bySpeed) return bySpeed;
  }
  return null;
}

function categorizeHotspotUsers(users, knownCodes) {
  const out = { importable: [], already: [], usedUp: [], noLimit: [], disabled: [], all: [] };
  const seen = new Set();
  for (const u of users) {
    if (u.dynamic || u.name === 'default-trial' || seen.has(u.name)) continue;
    seen.add(u.name);
    if (u.disabled) { out.disabled.push(u.name); continue; }
    if (knownCodes.has(u.name)) { out.already.push(u.name); continue; }
    // Whatever its time, every new enabled user can come across as a permanent access code.
    out.all.push({
      name: u.name, password: u.password, comment: u.comment, profile: u.profile, phone: phoneFromComment(u.comment),
      rate: rateFromProfile(u.profileRateLimit), devices: u.profileSharedUsers,
    });
    // The time it is allowed: its own limit, else its profile's, else a time named in the profile ("2 HOUR …").
    const allowed = u.limitUptimeSec || u.profileLimitSec || durationFromName(u.profile);
    if (!allowed) { out.noLimit.push(u); continue; }                   // nothing says how long: sized by a plan the operator picks
    const left = allowed - u.uptimeSec;
    // Under 20 minutes left is not worth bringing across: it would run out before anyone noticed it had moved.
    if (left < 20 * 60) { out.usedUp.push(u.name); continue; }
    out.importable.push({
      name: u.name, password: u.password, mac: u.mac, comment: u.comment, phone: phoneFromComment(u.comment), profile: u.profile,
      fresh: u.uptimeSec === 0,                                         // never used: the clock starts at first login
      // Rounded to whole hours (see hotspotGrantSeconds), never more than it was allowed.
      leftMinutes: Math.ceil(left / 60),
      remainingMinutes: Math.ceil(hotspotGrantSeconds(left, allowed) / 60), remainingSeconds: hotspotGrantSeconds(left, allowed),
    });
  }
  return out;
}

/**
 * The active hotspot plan whose duration comes closest to covering
 * `remainingMinutes` without falling short of it — rounding up to the next
 * real plan rather than shortchanging a migrated guest a single minute of
 * time they already had. Falls back to the longest plan available when even
 * that isn't enough, and to null when there is no hotspot plan at all
 * (nothing sane to hand out) — the caller skips the voucher and imports the
 * guest with no time carried over rather than guessing.
 */
/**
 * The time a hotspot guest brought in from elsewhere gets: under 20 minutes is not brought across at all; otherwise whole
 * hours, one for every hour started past the first 20 minutes (20-79 min left gives 1 hour, 80-139 gives 2, and so on),
 * never more than the package itself (capSec). 0 means leave them out.
 */
function hotspotGrantSeconds(leftSec, capSec) {
  if (!(leftSec >= 20 * 60)) return 0;
  const grant = (Math.floor((leftSec - 20 * 60) / 3600) + 1) * 3600;
  return capSec > 0 ? Math.min(grant, capSec) : grant;
}

function closestHotspotPlan(plans, remainingMinutes) {
  const hotspot = plans.filter((p) => p.service === 'hotspot').sort((a, b) => a.duration_min - b.duration_min);
  if (!hotspot.length) return null;
  return hotspot.find((p) => p.duration_min >= remainingMinutes) ?? hotspot[hotspot.length - 1];
}

/**
 * Remove the router's own copies of logins that billing already holds (see removeLocalCopies in routeros.js). Without apply it only
 * reports what it would do. Uses the router's service login, never an admin password.
 */
app.post('/api/routers/:id/clean-local-copies', requirePermission('routers.configure'), wrap(async (req, res) => {
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  const apply = req.body?.apply === true;
  const { rows: [r] } = await pool.query('select * from routers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!r) return res.status(404).json({ error: 'No such router' });
  if (!r.service_user || !r.service_password_enc) return res.status(428).json({ error: 'Configure this router first.' });

  const { rows: ac } = await pool.query('select username as n from hotspot_access_codes where tenant_id=$1', [req.tenant.id]);
  const { rows: vc } = await pool.query('select code as n from vouchers where tenant_id=$1', [req.tenant.id]);
  const { rows: pp } = await pool.query("select pppoe_user as n from subscribers where tenant_id=$1 and service='pppoe' and pppoe_user is not null", [req.tenant.id]);

  let conn;
  try {
    conn = await ros.connect({ host: String(r.host).split('/')[0], port: r.api_port ?? 8728, user: r.service_user, password: secrets.decrypt(r.service_password_enc), timeoutSec: 10 });
    const out = await ros.removeLocalCopies(conn, {
      hotspotNames: [...ac, ...vc].map((x) => x.n), pppNames: pp.map((x) => x.n), apply,
    });
    res.json(out);
  } catch (e) {
    res.status(502).json({ error: `Could not read the router: ${e.message}` });
  } finally {
    if (conn) ros.close(conn);
  }
}));

app.post('/api/routers/:id/import-secrets', requirePermission('routers.configure'), wrap(async (req, res) => {
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  const radius = await import('./radius.js');
  const apply = req.body?.apply === true;

  const { rows: [r] } = await pool.query(
    'select * from routers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!r) return res.status(404).json({ error: 'No such router' });

  const host = String(r.host).split('/')[0];
  const login = await routerLogin(r, req.body, secrets);
  if (!login) return res.status(428).json({ error: 'Configure this router first.', needsAdmin: true });

  let conn;
  try {
    conn = await step('connect', () =>
      ros.connect({ host, port: r.api_port ?? 8728, user: login.user, password: login.password }));
    const found = await step('read /ppp/secret', () => ros.pppSecrets(conn), 30000);
    const pppProf = await step('read ppp profiles', () => ros.pppProfiles(conn), 15000);
    const sessions = await step('read active sessions', () => ros.activeSessions(conn), 30000);
    // Best-effort and only ever consulted for hotspot guests — a router with
    // no hotspot server, or one whose profile has no session-timeout set at
    // all (untimed access), simply yields an empty map, and every hotspot
    // import below imports with no remaining time carried over rather than
    // failing the whole run over it.
    const remaining = await step('read hotspot session time', () => ros.hotspotSessionRemaining(conn), 15000);
    const hsRead = await step('read hotspot users', () => ros.hotspotUsers(conn), 20000);
    const hsUsers = hsRead.users;
    ros.close(conn);
    conn = null;

    const { rows: existingSubs } = await pool.query(
      'select pppoe_user, locked_mac from subscribers where tenant_id=$1', [req.tenant.id]);
    const knownPppoe = new Set(existingSubs.map((x) => x.pppoe_user).filter(Boolean));
    const knownMac = new Set(existingSubs.map((x) => x.locked_mac).filter(Boolean));

    const { importable, already, noPassword, noPasswordActive, orphanActive, hotspotImportable: hotspotAll, activeByUser } =
      categorizeImport(found, sessions, knownPppoe, knownMac);
    // Live hotspot guests with under 20 minutes of their session left are left out (same rule as the router's own users).
    const shortSession = (x) => { const m = remaining.get(x.mac); return m != null && m < 20; };
    const hotspotImportable = hotspotAll.filter((x) => !shortSession(x));
    const hotspotShort = hotspotAll.length - hotspotImportable.length;

    const { rows: plans } = await pool.query(
      "select id, title, duration_min, service, rate_up, rate_down, radius_profile from plans where tenant_id=$1 and active", [req.tenant.id]);

    const { rows: knownVouchers } = await pool.query(
      'select code from vouchers where tenant_id=$1 union select username from hotspot_access_codes where tenant_id=$1', [req.tenant.id]);
    const knownCodes = new Set([...knownVouchers.map((x) => x.code), ...knownPppoe]);
    const hsSorted = categorizeHotspotUsers(hsUsers, knownCodes);
    // A hotspot user goes on the bundle named like its profile; failing that, the closest one for the time it has left.
    const hsPlanFor = (u) => plans.find((p) => p.service === 'hotspot' && u.profile && p.title.trim().toLowerCase() === String(u.profile).trim().toLowerCase())
      ?? closestHotspotPlan(plans, u.remainingMinutes);

    // What the PPPoE clients being brought in get: new addresses from the billing pool, a MAC lock to the device they are on,
    // and the package their profile names. All on unless switched off in the dialog.
    const opts = { newIp: req.body?.newIp !== false, lockMac: req.body?.lockMac !== false, autoPlan: req.body?.autoPlan !== false };
    // What to bring in: PPPoE accounts, hotspot users and guests, or both (the default).
    const what = ['pppoe', 'hotspot'].includes(req.body?.what) ? req.body.what : 'both';
    const wantPpp = what !== 'hotspot';
    const wantHs = what !== 'pppoe';
    const planOf = (f) => (opts.autoPlan ? planForPpp(f.profile, pppProf.get(f.profile)?.rateLimit, plans) : null);
    const macOf = (f) => (opts.lockMac ? (activeByUser.get(f.name)?.mac ?? f.callerId ?? null) : null);

    if (!apply) {
      return res.json({
        preview: true,
        total: found.length,
        importable: importable.map((f) => ({ name: f.name, remoteAddress: f.remoteAddress, profile: f.profile ?? null, plan: planOf(f)?.title ?? null, mac: macOf(f), online: activeByUser.has(f.name) })),
        already,
        noPassword,
        importableActive: [
          ...noPasswordActive.map((f) => ({ name: f.name, address: activeByUser.get(f.name)?.address ?? null })),
          ...orphanActive.map((s) => ({ name: s.username, address: s.address })),
        ],
        // Each guest's own remaining time, plus which real plan they'd be
        // handed a voucher for on apply — shown up front so an operator sees
        // exactly what each import will grant before committing to it, not
        // just after.
        hotspotUsers: {
          importable: hsSorted.importable.map((u) => {
            const plan = hsPlanFor(u);
            return {
              name: u.name, fresh: u.fresh, remainingMinutes: u.remainingMinutes, leftMinutes: u.leftMinutes, phone: u.phone, profile: u.profile ?? null,
              suggestedPlan: plan ? { id: plan.id, title: plan.title, durationMin: plan.duration_min } : null,
            };
          }),
          already: hsSorted.already.length, usedUp: hsSorted.usedUp.length, disabled: hsSorted.disabled.length,
          noLimit: hsSorted.noLimit.map((u) => u.name),
          total: hsUsers.length, error: hsRead.error,
          // Everything new that can come across as a permanent access code, with why one cannot (a login must be 2-12 letters or digits).
          access: hsSorted.all.map((u) => ({
            name: u.name, label: (u.comment || '').trim() || u.name, profile: u.profile ?? null, phone: u.phone,
            speed: u.rate ? `${u.rate.downKbps / 1000}/${u.rate.upKbps / 1000} Mbps` : null, devices: u.devices ?? 1,
            problem: !/^[A-Za-z0-9]{2,12}$/.test(u.name) ? 'name must be 2-12 letters or digits'
              : u.password && !/^[A-Za-z0-9]{2,12}$/.test(u.password) ? 'password must be 2-12 letters or digits' : null,
          })),
          // For users saved by hand with no time limit of their own: the plans an operator can put them on.
          plans: plans.filter((p) => p.service === 'hotspot').sort((a, b) => a.duration_min - b.duration_min)
            .map((p) => ({ id: p.id, title: p.title, durationMin: p.duration_min })),
        },
        hotspotShort,
        hotspotImportable: hotspotImportable.map((s) => {
          const remainingMinutes = remaining.get(s.mac) ?? null;
          const grantMinutes = remainingMinutes != null ? hotspotGrantSeconds(remainingMinutes * 60) / 60 : null;
          const plan = grantMinutes ? closestHotspotPlan(plans, grantMinutes) : null;
          return {
            mac: s.mac, address: s.address, username: s.username,
            remainingMinutes,
            grantMinutes: plan ? Math.min(grantMinutes, plan.duration_min) : grantMinutes,
            suggestedPlan: plan ? { id: plan.id, title: plan.title, durationMin: plan.duration_min } : null,
          };
        }),
      });
    }

    const genPass = () => String(Math.floor(1000000 + Math.random() * 9000000));
    const created = [];
    const hotspotCreated = [];
    const failed = [];

    // PPPoE clients, from their secrets (real password kept) and from sessions that are live with no usable secret (a fresh
    // password is minted: RADIUS is what authenticates them from here). Each one:
    //   - gets its package from its profile (planForPpp) so it is billed and speed-limited from the first day,
    //   - is locked to the device (MAC) it is dialling in from,
    //   - and, unless switched off, is given a new address from the billing pool instead of keeping the router's own, then
    //     dropped so it reconnects on it.
    const pppFresh = [
      ...noPasswordActive.map((f) => ({ name: f.name, password: null, comment: f.comment, profile: f.profile, callerId: f.callerId, remoteAddress: null, address: activeByUser.get(f.name)?.address ?? null })),
      ...orphanActive.map((s) => ({ name: s.username, password: null, comment: null, profile: null, callerId: null, remoteAddress: null, address: s.address })),
    ];
    const reconnect = [];
    for (const f of wantPpp ? [...importable.map((x) => ({ ...x, address: activeByUser.get(x.name)?.address ?? null })), ...pppFresh] : []) {
      try {
        const password = f.password || genPass();
        const plan = planOf(f);
        const mac = macOf(f);
        // Keeping the router's own address only when asked to: otherwise the allocator hands out one from the pool.
        const keepIp = opts.newIp ? null : (f.remoteAddress || f.address || null);
        const { rows: [sub] } = await pool.query(
          `insert into subscribers (tenant_id, account_code, name, phone, service,
             pppoe_user, pppoe_pass, router_id, static_ip, plan_id, locked_mac)
           values ($1,$2,$3,$4,'pppoe',$5,$6,$7,$8,$9,$10) returning id`,
          [req.tenant.id, f.name, (f.comment || '').trim() || f.name, '', f.name, password, r.id, keepIp, plan?.id ?? null, mac]);
        await radius.syncSubscriberCredentials(pool, req.tenant.id, sub.id);
        created.push(f.name);
        if (opts.newIp && f.address) {
          const { rows: [now] } = await pool.query('select host(static_ip) as ip from subscribers where id=$1', [sub.id]);
          if (now?.ip && now.ip !== String(f.address).split('/')[0]) reconnect.push(f.name);   // on a different address now: redial
        }
      } catch (e) {
        failed.push({ name: f.name, error: e.message });
      }
    }
    for (const name of reconnect) {
      try { await radius.disconnectSubscriberSession(pool, r.host, r.secret, name); } catch { /* it picks the new address up on its next dial */ }
    }

    // Active hotspot sessions, matched by device MAC rather than a username
    // a hotspot login commonly does not have. These are pay-as-you-go
    // hotspot guests, not PPPoE lines — they belong on Hotspot → Vouchers,
    // not the Clients screen, so this issues each one a real voucher
    // (issueVoucherAccess, the same path a paid purchase goes through)
    // instead of a subscribers row Clients would never show and that would
    // have no plan, no expiry, and no way to actually authenticate again.
    //
    // The voucher's duration comes from closestHotspotPlan against however
    // much of their current session they had left — the point of reading
    // that at all — so migrating a router into billing does not reset a
    // guest who paid for (say) 20 more minutes back to zero. Best-effort
    // per guest: one row failing to bind on the router must not undo every
    // other guest imported in the same run.
    for (const s of wantHs ? hotspotImportable : []) {
      try {
        const remainingMinutes = remaining.get(s.mac) ?? null;
        // Whole hours for the time left (see hotspotGrantSeconds), on the closest plan that covers it.
        const grant = remainingMinutes != null ? hotspotGrantSeconds(remainingMinutes * 60) : 0;
        const plan = grant ? closestHotspotPlan(plans, grant / 60) : null;
        if (!plan) throw new Error('No active hotspot plan long enough to carry this guest\'s remaining time.');
        const secs = Math.min(grant, plan.duration_min * 60);

        const v = await radius.issueVoucherAccess(pool, req.tenant.id, plan.id, null, s.mac, { expiresInSeconds: secs, sessionSeconds: secs });
        await pool.query('update vouchers set router_id=$2 where id=$1', [v.id, r.id]);
        const apply2 = await import('./payments/apply.js');
        await apply2.bindDeviceOnRouter(r.id, s.mac, plan.id, `${v.code} — migrated`);
        await pool.query(
          `insert into voucher_devices (voucher_id, mac, router_id, label) values ($1,$2,$3,$4)
           on conflict (voucher_id, mac) do nothing`,
          [v.id, s.mac, r.id, s.username || null]);
        hotspotCreated.push(s.mac);
      } catch (e) {
        failed.push({ name: s.mac, error: e.message });
      }
    }

    // The router's own hotspot users: each keeps its own name and password as the voucher, with the time it has left
    // (or, never used, its whole allowance from first login), on the closest plan that covers it. Best effort per user.
    const hotspotUsersCreated = [];
    const accessCodesCreated = [];
    const asAccess = req.body?.hotspotAs === 'access';
    if (asAccess && wantHs) {
      // Permanent access codes (Hotspot → Access codes): the router user's own name and password, no end time, one device,
      // the speed of the closest bundle when its profile names a time, else the default access speed.
      const pick = new Set(Array.isArray(req.body?.pick) ? req.body.pick : []);
      const { withTenant } = await import('./db.js');
      for (const u of hsSorted.all) {
        if (!pick.has(u.name)) continue;
        try {
          const password = u.password || u.name;
          if (!/^[A-Za-z0-9]{2,12}$/.test(u.name) || !/^[A-Za-z0-9]{2,12}$/.test(password)) throw new Error('name and password must be 2-12 letters or digits');
          const { rows: [taken] } = await pool.query('select 1 from radcheck where tenant_id=$1 and username=$2 limit 1', [req.tenant.id, u.name]);
          if (taken) throw new Error('already used by another login');
          // Taken from the user's own profile (the Profile column): its speed and its shared-users limit. A profile with
          // no rate-limit falls back to the bundle of the same name, then to the closest bundle for a time in its name.
          const byName = plans.find((p) => p.service === 'hotspot' && u.profile && p.title.trim().toLowerCase() === String(u.profile).trim().toLowerCase());
          const allowed = durationFromName(u.profile);
          const plan = u.rate ? null : (byName ?? (allowed ? closestHotspotPlan(plans, Math.ceil(allowed / 60)) : null));
          const devices = Math.min(50, Math.max(1, Math.round(u.devices || 1)));
          const label = [u.profile, (u.comment || '').trim() || null].filter(Boolean).join(' · ') || u.name;
          const { rows: [row] } = await pool.query(
            `insert into hotspot_access_codes (tenant_id, label, username, password, max_devices, plan_id, rate_down_kbps, rate_up_kbps)
             values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
            [req.tenant.id, label.slice(0, 80), u.name, password, devices, plan?.id ?? null, u.rate?.downKbps ?? null, u.rate?.upKbps ?? null]);
          await withTenant(req.tenant.id, (c) => radius.ensureAccessCodeRadius(c, req.tenant.id, row.id));
          accessCodesCreated.push(u.name);
        } catch (e) {
          failed.push({ name: u.name, error: e.message });
        }
      }
      if (accessCodesCreated.length) repushHotspotConfigToAllRouters(req.tenant.id);
    }
    for (const u of asAccess || !wantHs ? [] : hsSorted.importable) {
      try {
        const plan = hsPlanFor(u);
        if (!plan) throw new Error('No active hotspot plan long enough for the time this user has left.');
        const v = await radius.issueVoucherAccess(pool, req.tenant.id, plan.id, u.phone ?? null, null, {
          startOnLogin: u.fresh, code: u.name,   // password stays the code: the login page sends only the code
          ...(u.fresh ? { sessionSeconds: u.remainingSeconds } : { expiresInSeconds: u.remainingSeconds, sessionSeconds: u.remainingSeconds }),
        });
        await pool.query('update vouchers set router_id=$2 where id=$1', [v.id, r.id]);
        hotspotUsersCreated.push(u.name);
      } catch (e) {
        failed.push({ name: u.name, error: e.message });
      }
    }

    // Users with no time limit of their own (typical of ones typed in by hand): onto the plan the operator chose, with the
    // name and password they already have. The plan's own time runs from their first login.
    const noLimitPlan = plans.find((p) => p.service === 'hotspot' && p.id === req.body?.noLimitPlanId);
    if (noLimitPlan && !asAccess && wantHs) {
      for (const u of hsSorted.noLimit) {
        try {
          const v = await radius.issueVoucherAccess(pool, req.tenant.id, noLimitPlan.id, phoneFromComment(u.comment), null, {
            startOnLogin: true, code: u.name,   // password stays the code: the login page sends only the code
          });
          await pool.query('update vouchers set router_id=$2 where id=$1', [v.id, r.id]);
          hotspotUsersCreated.push(u.name);
        } catch (e) {
          failed.push({ name: u.name, error: e.message });
        }
      }
    }

    // Every imported PPPoE client has an empty phone — /ppp/secret holds
    // none. Said plainly, because payments are matched on the phone number
    // and an import that looks complete but silently breaks matching is
    // worse than one that admits what it left undone.
    res.json({
      imported: created.length + hotspotCreated.length + hotspotUsersCreated.length + accessCodesCreated.length,
      created, hotspotCreated, hotspotUsersCreated, accessCodesCreated, already, noPassword, failed,
      pppReconnected: reconnect.length,
      needPhone: created.length,
    });
  } catch (e) {
    res.status(502).json({
      error: atStep(e, describeRouterError(conn?.__socketError ?? e, host, r.api_port ?? 8728)),
    });
  } finally {
    if (conn) ros.close(conn);
  }
}));

/** The router's own ports, so the operator can pick which are LAN. */
app.post('/api/routers/:id/interfaces', requirePermission('routers.configure'), wrap(async (req, res) => {
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');

  const { rows: [r] } = await pool.query(
    'select * from routers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!r) return res.status(404).json({ error: 'No such router' });

  const login = await routerLogin(r, req.body, secrets);
  if (!login) return res.status(428).json({ error: 'Router login needed first.', needsAdmin: true });

  const host = String(r.host).split('/')[0];
  let conn;
  try {
    // Not a plain ros.connect() — this is the same stale-service-account
    // recovery every other push already uses (openRouter's own comment
    // explains why). Without it, a router whose stored account no longer
    // works (a re-onboard, a factory reset) never reached the "ask for
    // admin credentials again" path at all: it just failed here, on the
    // very first step of Configure, with the generic "rejected those
    // credentials" message and no way forward — confirmed live.
    ({ conn } = await openRouter(ros, { host, port: r.api_port ?? 8728, login, body: req.body }));
    const [lan, bridgeList, info] = await Promise.all([
      ros.lanCandidates(conn), ros.bridges(conn), ros.identify(conn),
    ]);
    res.json({ lan, bridges: bridgeList, ...info });
  } catch (e) {
    if (e.needsAdmin) return res.status(428).json({ error: e.message, needsAdmin: true });
    res.status(502).json({ error: describeRouterError(conn?.__socketError ?? e, host, r.api_port ?? 8728) });
  } finally {
    if (conn) ros.close(conn);
  }
}));

/**
 * Configure a MikroTik over its API: RADIUS, CoA, PPPoE and hotspot, in one go.
 *
 * First run needs the operator's own admin login, used once to create our
 * service account and then discarded. Every run after that uses that account,
 * so changing the admin password does not break anything.
 *
 * Reachable only because the API container shares the tunnel namespace — the
 * router's address here is its tunnel address, never a public one.
 */
/**
 * A router push run in the background (?background=1): answered "started" at once, then whatever the handler replies is
 * kept for GET /api/router-jobs/:id. A push over a tunnel takes a minute or more, and a request held open that long
 * through Cloudflare and Caddy came back as a bare 502 even when the push itself went fine.
 */
const routerJobs = new Map();
function asBackgroundJob(req, res, next) {
  return routerJobStep.run(null, () => asBackgroundJobInner(req, res, next));
}
function asBackgroundJobInner(req, res, next) {
  if (req.query.background !== '1') return next();
  for (const [k, j] of routerJobs) if (Date.now() - j.at > 3600000) routerJobs.delete(k);
  const id = crypto.randomUUID();
  const job = { tenantId: String(req.tenant?.id ?? ''), done: false, status: 200, body: null, at: Date.now() };
  routerJobs.set(id, job);
  res.status(202).json({ job: id });
  // The real reply has gone. From here on the handler's answer is recorded instead of sent.
  const record = (body) => { if (!job.done) { job.body = body ?? null; job.done = true; } return res; };
  Object.defineProperty(res, 'headersSent', { configurable: true, get: () => job.done });
  res.status = (code) => { job.status = code; return res; };
  res.json = record;
  res.send = record;
  res.end = () => record(null);
  res.set = () => res;
  res.setHeader = () => res;
  res.header = () => res;
  res.type = () => res;
  routerJobStep.run(job, next);
}
app.get('/api/router-jobs/:id', (req, res) => {
  const job = routerJobs.get(req.params.id);
  if (!job || job.tenantId !== String(req.tenant?.id ?? '')) return res.status(404).json({ error: 'That push is no longer known to the server (it may have restarted). Send it again.' });
  res.json({ done: job.done, status: job.status, body: job.body, step: job.step ?? null, stepSec: job.stepAt ? Math.round((Date.now() - job.stepAt) / 1000) : null });
});

app.post('/api/routers/:id/autoconfig', requirePermission('routers.configure'), asBackgroundJob, wrap(async (req, res) => {
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  const { SERVER_IP } = await import('./tunnel.js');

  if (!secrets.configured())
    return res.status(400).json({
      error: 'APP_SECRET_KEY is not set on the server, so the router password cannot be stored safely. Generate one with: openssl rand -base64 32',
    });

  const { rows: [r] } = await pool.query(
    'select * from routers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!r) return res.status(404).json({ error: 'No such router' });

  const host = String(r.host).split('/')[0];
  let login = await routerLogin(r, req.body, secrets);
  if (!login)
    return res.status(428).json({
      error: 'Enter the router’s admin username and password once. A dedicated account is created from it and used for every push after that.',
      needsAdmin: true,
    });

  const done = [];
  let conn;
  try {
    // `login` is reassigned when the stored account turns out to be gone, so
    // the mint step below sees that we arrived on admin credentials.
    ({ conn, login } = await step('connect', () =>
      openRouter(ros, { host, port: r.api_port ?? 8728, login, body: req.body })));

    /**
     * Every step, with one reconnect if the tunnel drops under it.
     *
     * The OpenVPN log shows the router redialling every few minutes, and the
     * server drops the previous session when it does: "new connection by client
     * router-2-2 will cause previous active sessions to be dropped". Whatever
     * command was in flight at that moment gets no answer, so the push failed at
     * RADIUS one time, the bridge the next, the hotspot the time after —
     * wherever the reconnect happened to land. Nothing was wrong with the step
     * that got the blame.
     *
     * Reopening and running it again is safe because every step here is
     * idempotent by design; that property was built for the operator pressing
     * Send again and serves just as well here. One retry, not a loop — a router
     * that is genuinely gone should fail quickly and say so.
     *
     * The steps close over `conn`, so reassigning it is all the retry needs to
     * pick up the new socket.
     */
    const tryStep = async (label, fn, ms) => {
      try {
        return await step(label, fn, ms);
      } catch (e) {
        if (!lostConnection(e)) throw e;
        try { ros.close(conn); } catch { /* already gone */ }
        conn = await ros.connect({
          host, port: r.api_port ?? 8728, user: login.user, password: login.password,
        });
        done.push(`the tunnel dropped during ${label} — reconnected and carried on`);
        return await step(label, fn, ms);
      }
    };

    const info = await tryStep('identify', () => ros.identify(conn));

    // Mint our own account if we arrived on someone else's credentials.
    if (!login.stored) {
      const servicePassword = secrets.randomPassword();
      const { created } = await ros.ensureServiceUser(conn, { password: servicePassword });
      await pool.query(
        `update routers set service_user=$2, service_password_enc=$3, service_created_at=now()
          where id=$1`,
        [r.id, ros.SERVICE_USER, secrets.encrypt(servicePassword)]);
      done.push(created ? `created the ${ros.SERVICE_USER} account` : `took over the existing ${ros.SERVICE_USER} account`);
    }

    const radius = await tryStep('RADIUS', () => ros.applyRadius(conn, {
      serverIp: SERVER_IP,
      secret: r.secret,
      coaPort: Number(process.env.RADIUS_COA_PORT ?? 3799),
      services: r.role === 'both' ? 'ppp,hotspot' : r.role,
    }), 45000);
    done.push(`pointed RADIUS at ${SERVER_IP} and enabled CoA`);
    if (radius.replaced) done.push(`removed ${radius.replaced} stale RADIUS entr${radius.replaced === 1 ? 'y' : 'ies'}`);

    if (r.role === 'both' || r.role === 'pppoe') {
      await tryStep('PPP accounting', () => ros.applyPpp(conn));
      done.push('enabled PPPoE accounting with 5-minute interim updates');

      // Building a bridge unasked could swallow the uplink and take the site
      // offline, so a fresh router with nothing chosen still skips this
      // entirely. But an already-configured router — every real LAN port
      // already bridged — has nothing left for the picker to offer at all
      // (it deliberately excludes ports already in a bridge), so lanPorts
      // comes back empty on every single "Reconfigure" from then on. That
      // used to skip the PPPoE server/pool refresh below forever, on every
      // router that had ever been successfully set up — exactly the routers
      // "Reconfigure" exists to refresh. An existing managed bridge found
      // here is what tells the two situations apart.
      const lanPorts = Array.isArray(req.body?.lanPorts) ? req.body.lanPorts : null;
      const bridgeName = String(req.body?.bridge ?? 'bridge-lan').trim() || 'bridge-lan';
      const existingBridge = (await conn.write('/interface/bridge/print', [`?name=${bridgeName}`]))[0];
      if (lanPorts?.length || existingBridge) {
        let bridge;
        if (lanPorts?.length) {
          // 40s: see the note on the same call in the hotspot push above. This is
          // the site that actually failed — RADIUS and PPP accounting both landed,
          // then "bridge: no reply after 20s" on a router that was fine, just slow
          // to answer the uplink-safety checks this step now makes.
          bridge = await tryStep('bridge', () =>
            ros.ensureBridge(conn, { name: bridgeName, ports: lanPorts }), 40000);
          done.push(bridge.added.length
            ? `bridged ${bridge.added.join(', ')} into ${bridge.bridge}`
            : `${bridge.bridge} already had those ports`);
          if (bridge.skipped.length) done.push(`left alone: ${bridge.skipped.join(', ')}`);
        } else {
          bridge = { bridge: bridgeName };
          done.push(`${bridgeName} already configured — refreshing PPPoE server and pool against it`);
        }
        // A breather after bridge creation, which makes RouterOS recompute its
        // whole interface/STP state — firing the next heavy step immediately
        // after was part of what spiked CPU to 100% and dropped the tunnel
        // mid-push on weaker boards.
        await ros.sleep(500);

        /**
         * The pool the operator configured under Networks, not a built-in one.
         *
         * A tenant who defines 192.168.0.0/16 there and then finds their
         * subscribers on 10.100.x has been ignored — the page exists to decide
         * this and the push was not reading it. Prefer a pool tied to this
         * router, then any pool for the service, and fall back to the default
         * only when they have defined none.
         *
         * purpose='normal' is not optional: a router with an 'expired' pool
         * too (ensureExpiredPool's own walled-garden range) had two rows
         * tied on the only ordering this had, router_id = $2 — LIMIT 1 then
         * picked whichever came first in physical storage, arbitrarily. A
         * push that happened to land on the expired pool set the router's
         * actual gateway/NAT/pppoe_pool to a /20 meant for cutting people
         * off, not the real subscriber range.
         */
        const { rows: [confPool] } = await pool.query(
          `select cidr from ip_pools
            where tenant_id=$1 and service='pppoe' and purpose='normal'
              and (router_id = $2 or router_id is null)
            order by (router_id = $2) desc nulls last, (connection_type is null) desc
            limit 1`, [req.tenant.id, r.id]);

        // A cidr has to become a usable range: .1 is the gateway, and the
        // broadcast address cannot be handed to a subscriber.
        const poolFromCidr = (cidr) => {
          if (!cidr) return null;
          const [base, bits] = String(cidr).split('/');
          const o = base.split('.').map(Number);
          const toInt = (a) => ((a[0] << 24) | (a[1] << 16) | (a[2] << 8) | a[3]) >>> 0;
          const toStr = (n) => [24, 16, 8, 0].map((sh) => (n >>> sh) & 255).join('.');
          const mask = (0xffffffff << (32 - Number(bits))) >>> 0;
          const net = (toInt(o) & mask) >>> 0;
          const broadcast = (net | (~mask >>> 0)) >>> 0;
          if (broadcast - net < 3) return null;
          return { gateway: toStr(net + 1), range: `${toStr(net + 2)}-${toStr(broadcast - 1)}` };
        };
        // Checked here as well as when the pool is saved: pools created before
        // that check existed are still in the database, and this is the last
        // point at which the range can be stopped from reaching a router.
        const unsafe = tunnelConflict(confPool?.cidr, req.tenant.tunnel_subnet, SERVER_IP);
        if (unsafe) throw new Error(unsafe);

        const chosen = poolFromCidr(confPool?.cidr);
        if (chosen) done.push(`using the ${confPool.cidr} pool from Networks`);

        const pppoe = await tryStep('PPPoE server and profile', () =>
          ros.applyPppoeServer(conn, {
            bridge: bridge.bridge,
            gateway: req.body?.gateway ?? chosen?.gateway,
            // NAT covers the pool subscribers are given from here.
            natSubnet: confPool?.cidr ?? null,
          }), 40000);
        done.push(confPool
          ? `PPPoE server on ${pppoe.bridge}; addresses come from ${confPool.cidr} here, not from the router`
          : `PPPoE server on ${pppoe.bridge} — no PPPoE pool defined under Networks, so no gateway address `
            + 'or NAT was pushed to the router at all; add one under Networks and Configure again');
        await ros.sleep(500);

        // Recorded so RADIUS can refuse a static IP this router cannot serve.
        // Sending one outside the pool makes the router authenticate the
        // subscriber and then drop the session a second later.
        await pool.query('update routers set pppoe_pool=$2 where id=$1',
          [r.id, confPool?.cidr ?? null]);

        // Masquerade for every pool this router can hand out, not only the one
        // the PPPoE server above is built from. A second pool otherwise gives
        // subscribers an address, a gateway and DNS — and no internet, which
        // looks nothing like a missing NAT rule.
        const { rows: natPools } = await pool.query(
          `select cidr from ip_pools
            where tenant_id=$1 and purpose='normal' and (router_id = $2 or router_id is null)`,
          [req.tenant.id, r.id]);
        for (const p of natPools) {
          if (String(p.cidr) === String(confPool?.cidr)) continue;   // applyPppoeServer did this one
          if (tunnelConflict(p.cidr, req.tenant.tunnel_subnet, SERVER_IP)) continue;   // never NAT the tunnel range
          try {
            const n = await ros.applyNat(conn, { subnet: p.cidr });
            if (n.created) done.push(`masquerade added for pool ${p.cidr}`);
          } catch (e) {
            done.push(`could not add masquerade for pool ${p.cidr}: ${e.message}`);
          }
        }

        // The expired-customers range — auto-created for this router if it
        // does not already have one (ensureExpiredPool covers both a
        // brand-new router and one that predates auto-provisioning).
        // System-managed: never offered under Networks.
        const expiredPool = await ensureExpiredPool(req.tenant.id, r.id, r.name);
        if (expiredPool) {
          const blocked = await tryStep('expired-customers firewall block', () =>
            ros.applyExpiredPool(conn, { cidr: expiredPool.cidr }), 20000);
          done.push(blocked.done?.length
            ? `expired customers (${expiredPool.cidr}) blocked at the firewall: ${blocked.done.join('; ')}`
            : `expired customers (${expiredPool.cidr}) already blocked at the firewall`);
        } else {
          done.push('could not auto-create an expired-customers pool — every candidate range is taken; '
            + 'suspended/expired accounts fall back to a near-zero speed limit instead of a firewall block');
        }
      }
    }
    {
      // Radio-management ranges for this router: reachable, but with no way out.
      const { rows: radioPools } = await pool.query(
        "select cidr, iface from ip_pools where tenant_id=$1 and router_id=$2 and purpose='mgmt'", [req.tenant.id, r.id]);
      for (const rp of radioPools) {
        const x = await tryStep(`radio management pool ${rp.cidr}`, () => ros.applyRadioPool(conn, { cidr: rp.cidr, iface: rp.iface }), 20000);
        done.push(x.done?.length ? `radio pool ${rp.cidr}: ${x.done.join('; ')}` : `radio pool ${rp.cidr} already set up (reachable, no internet)`);
      }
    }
    /**
     * Queues: wiped and written fresh from the database. Refresh means "make the
     * router match what this system knows", so nothing is left over from before —
     * customers, contention pools and members, and the caps on bound hotspot
     * devices are all rebuilt. Simple queues only; the queue tree and queue types
     * are not touched.
     *
     * Not fatal. Everything above is what keeps customers online; a queue problem
     * is reported in the result but must not mark the whole push failed.
     */
    try {
      const { syncRouterQueues } = await import('./router-queues.js');
      const lines = await tryStep('queues', () => syncRouterQueues(conn, {
        tenantId: req.tenant.id, routerId: r.id, role: r.role, wipe: true,
      }), 300000);
      done.push(...lines);
    } catch (e) {
      done.push(`could not rebuild queues: ${e.message}`);
    }

    /**
     * Hotspot settings — DHCP, the hotspot server itself, its user profile,
     * the DNS proxy, the walled garden, the login page — used to be pushed
     * from here too, on every Configure/Refresh, for any router with role
     * hotspot or both, duplicating the dedicated Hotspot button
     * (/api/routers/:id/hotspot above) with its own separate copy of the
     * same steps. The two could drift, and a plain Configure silently
     * rewrote a guest-facing setup the operator only meant to touch through
     * the Hotspot action. Hotspot config is pushed from exactly one place
     * now — the Hotspot button — never as a side effect of Configure.
     */

    await pool.query(
      `update routers set autoconfig_last_at=now(), autoconfig_last_ok=true, autoconfig_last_error=null,
              ros_version=$2, ros_identity=$3, status='up', last_seen=now()
        where id=$1`,
      [r.id, info.version, info.identity]);

    console.log('configure push', r.name, host, '→ ok:', done.join('; '));
    res.json({ ok: true, applied: done, ...info });
  } catch (e) {
    // 428 means "I need something from you", and the screen answers it by
    // asking for the admin password. Reporting it as a 502 would show the same
    // dead end this exists to remove.
    if (e.needsAdmin) return res.status(428).json({ error: e.message, needsAdmin: true, applied: done });

    let message = atStep(e, describeRouterError(conn?.__socketError ?? e, host, r.api_port ?? 8728));
    if (!conn) {
      const why = await explainUnreachable(req.tenant.id, host);
      // Replace the guess rather than append to it. The stock text asks whether
      // the tunnel is up and whether the address is the right one; when both can
      // be answered, asking as well only buries the answer.
      if (why) message = `${atStep(e, `Could not reach ${host}:${r.api_port ?? 8728}.`)}${why}`;
    }
    await pool.query(
      'update routers set autoconfig_last_at=now(), autoconfig_last_ok=false, autoconfig_last_error=$2 where id=$1',
      [r.id, message.slice(0, 300)]);
    console.error('configure push', r.name, host, '→', message,
      done.length ? `(after: ${done.join('; ')})` : '(nothing applied)');
    res.status(502).json({ error: message, applied: done });
  } finally {
    if (conn) ros.close(conn);
  }
}));

/**
 * Turn a node-routeros failure into something worth reading.
 *
 * RosException carries the cause in `errno`, not in `message`: for a socket-level
 * failure that is a raw libuv number with no matching entry in the library's
 * message table, so `message` comes back as an empty string and the operator is
 * shown a blank error. The number is also platform-specific — ECONNREFUSED is
 * -4078 on Windows and -111 on Linux — so translate it rather than matching it.
 */
/**
 * Turn a connection failure into the answer, not a question.
 *
 * describeRouterError asks whether the tunnel is up and whether the address is
 * the tunnel one. Both are knowable: OpenVPN's status file says exactly which
 * routers are connected and on what address. Asking the operator to go and check
 * has cost several rounds of this already.
 */
async function explainUnreachable(tenantId, host) {
  try {
    const { liveTunnels } = await import('./tunnel.js');
    const { rows: [t] } = await pool.query(
      'select tunnel_subnet from tenants where id=$1', [tenantId]);
    const prefix = t?.tunnel_subnet
      ? String(t.tunnel_subnet).split('/')[0].split('.').slice(0, 3).join('.')
      : null;

    const all = await liveTunnels();
    const mine = prefix ? all.filter((x) => x.address.startsWith(`${prefix}.`)) : all;

    if (mine.some((x) => x.address === host)) {
      return ` The tunnel to ${host} is up, so the router is reachable but its API did not answer —`
        + ' check /ip service that "api" is enabled and not restricted by address.';
    }
    if (!mine.length) {
      return ' No router is connected to the tunnel at all right now, so this address cannot answer.';
    }
    return ` Nothing is connected on ${host}. Connected right now: `
      + `${mine.map((x) => x.address).join(', ')}. Use the banner on this page to adopt the right one.`;
  } catch {
    // Diagnostics must never replace the real error with one of their own.
    return '';
  }
}

function describeRouterError(e, host, port) {
  let code = e?.code ?? e?.errno;
  if (typeof code === 'number') {
    try { code = util.getSystemErrorName(code); } catch { code = String(code); }
  }
  code = String(code ?? '');

  if (code === 'CANTLOGIN')
    return 'The router rejected those credentials. Check the username and password, and that the account has full rights.';
  if (code === 'ECONNREFUSED')
    return `Nothing is listening on ${host}:${port}. Enable the API service on the router: /ip service enable api`;
  if (code === 'SOCKTMOUT' || code === 'ETIMEDOUT')
    return `No response from ${host}:${port}. Is the tunnel up, and is the NAS address the router's tunnel address rather than its LAN one?`;
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH')
    return `No route to ${host}. The tunnel is probably down.`;
  if (code === 'ECONNRESET')
    return `${host} closed the connection. On RouterOS 7 check that the plain API service is enabled, not only api-ssl.`;

  // Never return an empty string: a blank error is worse than a clumsy one.
  return e?.message?.trim() || (code ? `${code} talking to ${host}:${port}` : `Could not configure ${host}:${port}`);
}

/** Rename a router, correct its NAS address, secret, API port or role. */
/**
 * Just the RADIUS step — used when a router's own shared secret changes, so
 * the router and this server agree on it again immediately rather than only
 * at the next manual Configure/autoconfig (which a secret change alone
 * gives no other reason to run). Works for any role: unlike the hotspot-only
 * push above, RADIUS itself is not hotspot-specific, so this is safe to
 * call for a PPPoE-only router too. Skips a router with no stored service
 * account — nothing to push to yet — the same as every other auto-push here.
 */
async function repushRadiusSecret(tenantId, routerId) {
  let conn;
  try {
    const { rows: [r] } = await pool.query(
      `select id, name, host, api_port, secret, role, service_user, service_password_enc from routers
        where id=$1 and tenant_id=$2 and service_user is not null`, [routerId, tenantId]);
    if (!r) return;

    const ros = await import('./routeros.js');
    const secrets = await import('./secrets.js');
    const { SERVER_IP } = await import('./tunnel.js');
    const password = secrets.decrypt(r.service_password_enc);
    conn = await ros.connect({
      host: String(r.host).split('/')[0], port: r.api_port ?? 8728,
      user: r.service_user, password, timeoutSec: 15,
    });
    await ros.applyRadius(conn, {
      serverIp: SERVER_IP, secret: r.secret,
      coaPort: Number(process.env.RADIUS_COA_PORT ?? 3799),
      services: r.role === 'pppoe' ? 'ppp' : r.role === 'both' ? 'ppp,hotspot' : 'hotspot',
    });
    console.log('auto-repush RADIUS secret', r.name, routerId, '→ ok');
  } catch (e) {
    console.error('auto-repush RADIUS secret', routerId, '→ failed:', e.message);
  } finally {
    if (conn) { const ros = await import('./routeros.js'); try { ros.close(conn); } catch { /* already gone */ } }
  }
}

/**
 * Just the router's position on the Map screen — dragging its pin there needs a
 * plain PATCH, not the full PUT /api/routers/:id below (which treats an empty
 * field on any of its several other settings as "leave that alone", a contract
 * that doesn't fit a two-field drag-and-drop write).
 */
app.patch('/api/routers/:id/location', requirePermission('routers.edit'), wrap(async (req, res) => {
  const lat = coord(req.body?.lat, 90);
  const lng = coord(req.body?.lng, 180);
  if (lat === null || lng === null) return res.status(400).json({ error: 'That is not a place on the map.' });
  const { rows: [r] } = await pool.query(
    'update routers set lat=$3, lng=$4 where id=$1 and tenant_id=$2 returning id, lat::float8 as lat, lng::float8 as lng',
    [req.params.id, req.tenant.id, lat, lng]);
  if (!r) return res.status(404).json({ error: 'No such router' });
  res.json(r);
}));

app.put('/api/routers/:id', requirePermission('routers.edit'), wrap(async (req, res) => {
  const { name, host, secret, apiPort, role, nasIdentifier, upstreamProvider, collectionMode } = req.body ?? {};
  if (collectionMode !== undefined) {
    if (!['default', 'platform', 'own'].includes(collectionMode)) return res.status(400).json({ error: 'Collection must be default, platform or own.' });
    if (collectionMode === 'platform' && !req.tenant.platform_collect_enabled) {
      return res.status(400).json({ error: 'Turn on "Platform collects on my behalf" first (Settings → Gateways), then a site can use it.' });
    }
  }
  // A typed-in value overrides auto-detection until the operator clears the
  // field again — clearing it (empty string, not "unset") hands it back to
  // the background sweep rather than leaving it permanently blank.
  const upstreamSet = upstreamProvider !== undefined;
  const upstreamValue = String(upstreamProvider ?? '').trim();
  const { rows: [r] } = await pool.query(
    `update routers set
       name              = coalesce(nullif($3,''), name),
       host              = coalesce(nullif($4,'')::inet, host),
       secret            = coalesce(nullif($5,''), secret),
       api_port          = coalesce($6, api_port),
       role              = coalesce(nullif($7,''), role),
       nas_identifier    = coalesce(nullif($8,''), nas_identifier),
       upstream_provider = case when $9::boolean then nullif($10,'') else upstream_provider end,
       upstream_source   = case when $9::boolean then (case when $10 = '' then 'auto' else 'manual' end) else upstream_source end,
       collection_mode   = coalesce($11, collection_mode)
     where id=$1 and tenant_id=$2
     returning *`,
    [req.params.id, req.tenant.id, name ?? '', host ?? '', secret ?? '',
     apiPort ? Number(apiPort) : null, role ?? '', nasIdentifier ?? '',
     upstreamSet, upstreamValue, collectionMode ?? null]);
  if (!r) return res.status(404).json({ error: 'No such router' });
  if (secret) repushRadiusSecret(req.tenant.id, r.id);
  res.json(r);
}));

/**
 * On-demand refresh, for right after a router comes online instead of
 * waiting for the next background sweep (detectUpstreamProviders, jobs.js) —
 * same detection logic, reusing the service credentials Configure already
 * stored. Never runs against a manual override; the operator clears the
 * field first if they want auto-detection to take it back.
 */
app.post('/api/routers/:id/detect-upstream', requirePermission('routers.configure'), wrap(async (req, res) => {
  const { rows: [r] } = await pool.query(
    `select id, host, api_port, service_user, service_password_enc, upstream_source
       from routers where id=$1 and tenant_id=$2`, [req.params.id, req.tenant.id]);
  if (!r) return res.status(404).json({ error: 'No such router' });
  if (!r.service_user || !r.service_password_enc)
    return res.status(409).json({ error: 'Run Configure on this router first — detection needs its service credentials.' });
  if (r.upstream_source === 'manual')
    return res.status(409).json({ error: 'This router has a manually-set upstream. Clear it first to let detection take over.' });

  const { detectRouterUpstream } = await import('./upstream.js');
  const { decrypt } = await import('./secrets.js');
  const result = await detectRouterUpstream(r, decrypt(r.service_password_enc));
  if (!result)
    return res.status(422).json({ error: 'Could not detect an upstream — the router may be behind CGNAT, unreachable, or its IP Cloud is disabled.' });

  const { rows: [updated] } = await pool.query(
    `update routers set upstream_provider=$3, upstream_source='auto',
            upstream_checked_at=now(), upstream_public_ip=$4
       where id=$1 and tenant_id=$2 returning *`,
    [req.params.id, req.tenant.id, result.provider, result.ip]);
  res.json(updated);
}));

/**
 * Remove a router.
 *
 * Refuses while subscribers still point at it: subscribers.router_id is what
 * activateSubscriber() follows to find the NAS to send CoA to, and orphaning it
 * would silently stop enforcement for those customers rather than fail loudly.
 * Their tunnel credentials go too, so a deleted router cannot dial back in.
 */
app.delete('/api/routers/:id', requirePermission('routers.delete'), wrap(async (req, res) => {
  const { rows: [r] } = await pool.query(
    'select * from routers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!r) return res.status(404).json({ error: 'No such router' });

  const { rows: [{ count }] } = await pool.query(
    'select count(*)::int from subscribers where router_id=$1', [r.id]);

  /*
   * The guard is a default, not a rule.
   *
   * Refusing outright was wrong: duplicate rows for one physical router could not
   * be cleared without first moving customers off rows that should never have
   * existed. force=1 deletes anyway and detaches the customers instead of
   * deleting them.
   *
   * What that costs is worth being precise about. Their radcheck and radreply
   * entries are keyed by username, so authentication and their speed keep
   * working. What breaks is CoA: activateSubscriber follows router_id to find the
   * NAS, so with none, a mid-session change waits for the subscriber to
   * reconnect. Give them a router again and it resumes.
   */
  const force = req.query.force === '1' || req.body?.force === true;
  if (count > 0 && !force)
    return res.status(409).json({
      error: count === 1
        ? '1 subscriber still uses this router. Move them to another one, or delete anyway.'
        : `${count} subscribers still use this router. Move them to another one, or delete anyway.`,
      subscribers: count,
      canForce: true,
    });

  if (count > 0) {
    await pool.query('update subscribers set router_id=null where router_id=$1', [r.id]);
  }

  /**
   * Take the tunnel credential with the router, including a stale one.
   *
   * Deleting matched the router's current NAS address only, so a credential
   * minted for it earlier — after an address change, or a re-onboard that moved
   * it from .2 to .3 — was left behind holding an address and appearing in the
   * list under a router that no longer exists. That is how the screen came to
   * show router-2-3 as issued with no routers at all.
   *
   * A credential carrying a live tunnel is never touched, whatever the router
   * rows say. Revoking one disconnects a router that cannot then be reached to
   * put it right, and a delete in the UI should not be able to cause a site
   * visit. Those are reported instead.
   */
  const { rows: mine } = await pool.query(
    `select id, username, host(assigned_ip) ip from ovpn_clients
      where tenant_id=$1 and (assigned_ip = $2 or username = $3)`,
    [req.tenant.id, r.host, ovpnUsernameFor(r.host)]);

  let connected = new Set();
  try {
    const { liveTunnels } = await import('./tunnel.js');
    connected = new Set((await liveTunnels()).map((t) => t.address));
  } catch { /* no status file — treat nothing as live rather than guessing */ }

  const revoked = [];
  const kept = [];
  for (const c of mine) {
    if (connected.has(c.ip)) { kept.push(c.username); continue; }
    await pool.query('delete from ovpn_clients where id=$1 and tenant_id=$2', [c.id, req.tenant.id]);
    revoked.push(c.username);
  }

  await pool.query('delete from wg_peers where tenant_id=$1 and router_id=$2', [req.tenant.id, r.id]);
  // The auto-created expired-customers pool is this router's alone — never
  // offered under Networks, so detaching it would leave a locked, invisible
  // row nobody could ever see or remove again, permanently eating one of
  // the sixteen candidate ranges autoExpiredCidr can hand out. Drop it
  // outright rather than orphaning it.
  await pool.query("delete from ip_pools where tenant_id=$1 and router_id=$2 and purpose='expired'",
    [req.tenant.id, r.id]);
  // ip_pools.router_id has no ON DELETE, so a pool assigned to this router blocked
  // the delete outright with a raw foreign-key error. Detach rather than drop: the
  // address range is still the operator's to reassign.
  await pool.query('update ip_pools set router_id=null where tenant_id=$1 and router_id=$2',
    [req.tenant.id, r.id]);
  await pool.query('delete from routers where id=$1 and tenant_id=$2', [r.id, req.tenant.id]);
  res.json({ ok: true, freed: r.host, detached: count, revoked, kept });
}));

/**
 * One row per meaningful move a gadget makes — issued to a tech, returned,
 * installed, sent for repair, adjusted, or just edited. Best-effort: a
 * failure here should never take down the actual inventory change it's
 * describing.
 */
async function logInventoryMovement(tenantId, itemId, action, extra = {}) {
  try {
    await pool.query(
      `insert into inventory_movements (tenant_id, item_id, action, from_location, to_location, staff_id, subscriber_id, quantity, note)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [tenantId, itemId, action, extra.fromLocation ?? null, extra.toLocation ?? null,
       extra.staffId ?? null, extra.subscriberId ?? null, extra.quantity ?? 1, extra.note ?? null]);
  } catch (e) { console.error('logInventoryMovement', e.message); }
}

// ── inventory: physical gadgets, whether ours or a client's own ──
app.get('/api/inventory', requirePermission('inventory.view'), wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select i.*, s.name as subscriber_name, s.account_code as subscriber_account_code,
            r.name as router_name, st.name as assigned_staff_name
       from inventory_items i
       left join subscribers s on s.id = i.subscriber_id
       left join routers r on r.id = i.router_id
       left join staff st on st.id = i.assigned_staff_id
      where i.tenant_id=$1
      order by i.created_at desc`,
    [req.tenant.id]);
  res.json(rows);
}));

app.get('/api/inventory/:id/movements', requirePermission('inventory.view'), wrap(async (req, res) => {
  const { rows: [item] } = await pool.query(
    'select 1 from inventory_items where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!item) return res.status(404).json({ error: 'not found' });
  const { rows } = await pool.query(
    `select m.*, st.name as staff_name, s.name as subscriber_name
       from inventory_movements m
       left join staff st on st.id = m.staff_id
       left join subscribers s on s.id = m.subscriber_id
      where m.item_id=$1 order by m.created_at desc limit 50`,
    [req.params.id]);
  res.json(rows);
}));

// The only categories with no individual identity worth tracking — a length
// of cable or a bag of connectors is a count, not a set of accountable
// units. Everything else must carry a MAC or a serial, which in practice
// means it can only ever be added one at a time (quantity 1): a single row
// can hold one identifier, never one per unit in a batch.
const UNSERIALIZED_CATEGORIES = new Set(['Cable', 'Connector']);

/**
 * Adding stock never decides ownership or where it ends up — a gadget just
 * received is in the warehouse and unowned by anyone in particular yet;
 * "has the client paid for it" and "installed where" are both Issue-time
 * questions (POST /api/inventory/:id/issue), not add-time ones. Every
 * created row defaults to the company's own, in the warehouse.
 *
 * Quantity decides the shape, same as before, but a multi-unit batch of an
 * individually-identified category (anything but Cable/Connector) no
 * longer gets rejected outright — it creates one row per unit instead of
 * one row with a count, since "10 routers" is 10 accountable gadgets, each
 * needing its own MAC or serial, not an anonymous quantity of 10. They
 * share a name for display grouping; each is its own record from here on,
 * addressable and issuable individually by its own MAC.
 */
app.post('/api/inventory', requirePermission('inventory.create'), wrap(async (req, res) => {
  const { name, category, macAddress, serialNumber, units, status, notes, quantity, unit } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Name is required' });

  const qty = Math.max(1, Math.trunc(Number(quantity)) || 1);
  const isBulk = qty > 1;
  const exempt = UNSERIALIZED_CATEGORIES.has(category);

  // A true bulk consumable — one row, a count, no per-unit identity.
  if (isBulk && exempt) {
    const { rows: [item] } = await pool.query(
      `insert into inventory_items (tenant_id, name, category, owned_by_tenant, status, notes, tracking, quantity, unit, location)
       values ($1,$2,$3,true,$4,$5,'bulk',$6,$7,'warehouse') returning id`,
      [req.tenant.id, name.trim(), category || null, status || 'in_stock', notes || null, qty, unit?.trim() || null]);
    await logInventoryMovement(req.tenant.id, item.id, 'created', { toLocation: 'warehouse', quantity: qty });
    return res.json({ id: item.id, ok: true });
  }

  // Several identical, individually accountable units added in one go.
  if (isBulk && !exempt) {
    const list = Array.isArray(units) ? units : [];
    if (list.length !== qty) return res.status(400).json({ error: `Provide a MAC or serial for each of the ${qty} units.` });
    for (const u of list) {
      if (!u?.macAddress?.trim() && !u?.serialNumber?.trim())
        return res.status(400).json({ error: 'Every unit needs a MAC address or serial number.' });
    }
    const c = await pool.connect();
    const createdIds = [];
    try {
      await c.query('begin');
      for (const u of list) {
        const { rows: [item] } = await c.query(
          `insert into inventory_items (tenant_id, name, category, mac_address, serial_number,
             owned_by_tenant, status, notes, tracking, quantity, location)
           values ($1,$2,$3,$4,$5,true,$6,$7,'serialized',1,'warehouse') returning id`,
          [req.tenant.id, name.trim(), category || null, u.macAddress?.trim().toUpperCase() || null,
           u.serialNumber?.trim() || null, status || 'in_stock', notes || null]);
        createdIds.push(item.id);
      }
      await c.query('commit');
    } catch (e) {
      await c.query('rollback');
      if (e.code === '23505') return res.status(409).json({ error: 'One of those MAC addresses is already in inventory.' });
      throw e;
    } finally {
      c.release();
    }
    for (const id of createdIds) await logInventoryMovement(req.tenant.id, id, 'created', { toLocation: 'warehouse', quantity: 1 });
    return res.json({ ids: createdIds, ok: true });
  }

  // A single, individually identified gadget — the original case.
  if (!exempt && !macAddress?.trim() && !serialNumber?.trim()) {
    return res.status(400).json({ error: 'Record a MAC address or serial number for this gadget.' });
  }
  try {
    const { rows: [item] } = await pool.query(
      `insert into inventory_items (tenant_id, name, category, mac_address, serial_number,
         owned_by_tenant, status, notes, tracking, quantity, location)
       values ($1,$2,$3,$4,$5,true,$6,$7,'serialized',1,'warehouse') returning id`,
      [req.tenant.id, name.trim(), category || null, macAddress?.trim().toUpperCase() || null,
       serialNumber?.trim() || null, status || 'in_stock', notes || null]);
    await logInventoryMovement(req.tenant.id, item.id, 'created', { toLocation: 'warehouse', quantity: 1 });
    res.json({ id: item.id, ok: true });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'That MAC address is already in inventory.' });
    throw e;
  }
}));

app.put('/api/inventory/:id', requirePermission('inventory.edit'), wrap(async (req, res) => {
  const { name, category, macAddress, serialNumber, ownedByTenant, subscriberId, routerId,
          status, notes, quantity, unit } = req.body;

  const { rows: [before] } = await pool.query(
    'select * from inventory_items where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!before) return res.status(404).json({ error: 'not found' });

  const qty = quantity !== undefined ? Math.max(1, Math.trunc(Number(quantity)) || 1) : before.quantity;
  const isBulk = qty > 1;
  const effectiveCategory = category !== undefined ? category : before.category;
  const exempt = UNSERIALIZED_CATEGORIES.has(effectiveCategory);
  const effectiveMac = macAddress !== undefined ? macAddress : before.mac_address;
  const effectiveSerial = serialNumber !== undefined ? serialNumber : before.serial_number;

  if (isBulk && !exempt) {
    return res.status(400).json({
      error: `Only ${[...UNSERIALIZED_CATEGORIES].join('/')} can be a quantity line — add ${effectiveCategory || 'this'} one at a time with its own MAC or serial.`,
    });
  }
  if (!isBulk && !exempt && !effectiveMac?.trim() && !effectiveSerial?.trim()) {
    return res.status(400).json({ error: 'Record a MAC address or serial number for this gadget.' });
  }

  if (!isBulk && subscriberId) {
    const { rowCount } = await pool.query(
      'select 1 from subscribers where id=$1 and tenant_id=$2', [subscriberId, req.tenant.id]);
    if (!rowCount) return res.status(404).json({ error: 'No such client' });
  }
  if (!isBulk && routerId) {
    const { rowCount } = await pool.query(
      'select 1 from routers where id=$1 and tenant_id=$2', [routerId, req.tenant.id]);
    if (!rowCount) return res.status(404).json({ error: 'No such router' });
  }

  // The edit form no longer carries a client/site link at all — that's set
  // by the dedicated Issue action now, not by editing a stock line — so an
  // absent key here means "leave it alone," not "clear it." Only an
  // explicitly-sent value (including an explicit empty string, to
  // unassign) actually changes it.
  const newSubscriberId = isBulk ? null : (subscriberId !== undefined ? (subscriberId || null) : before.subscriber_id);
  const newRouterId = isBulk ? null : (routerId !== undefined ? (routerId || null) : before.router_id);
  const newLocation = newSubscriberId
    ? 'premises'
    : (newSubscriberId !== (before.subscriber_id ?? null) ? 'warehouse' : before.location);

  // "Installed" without anyone or anywhere named on the record is exactly the hole this closes: status
  // and location used to be entirely separate, so this form could mark something Installed with nothing
  // to say who has it. Either a client (a normal install) or a router (equipment that's the company's
  // own — a bridge for the hotspot at a site, not any one customer's) satisfies it. Issue (below) is the
  // normal way in and does this check too, but a straight edit must not be a back door around it.
  if ((status || before.status) === 'installed' && !newSubscriberId && !newRouterId) {
    return res.status(400).json({ error: 'Select the client this is installed for, or the router/site it belongs to, before marking it Installed.' });
  }

  try {
    const { rows: [item] } = await pool.query(
      `update inventory_items set
         name = coalesce($3, name),
         category = $4,
         mac_address = $5,
         serial_number = $6,
         owned_by_tenant = coalesce($7, owned_by_tenant),
         subscriber_id = $8,
         router_id = $9,
         status = coalesce($10, status),
         notes = $11,
         tracking = $12,
         quantity = $13,
         unit = $14,
         location = $15,
         updated_at = now()
       where id=$1 and tenant_id=$2 returning id`,
      [req.params.id, req.tenant.id, name?.trim() || null, category || null,
       isBulk ? null : macAddress?.trim().toUpperCase() || null,
       isBulk ? null : serialNumber?.trim() || null,
       typeof ownedByTenant === 'boolean' ? ownedByTenant : null,
       newSubscriberId,
       newRouterId,
       status || null, notes || null, isBulk ? 'bulk' : 'serialized',
       qty,
       isBulk ? unit?.trim() || null : null,
       newLocation]);
    if (!item) return res.status(404).json({ error: 'not found' });
    if (newSubscriberId && newSubscriberId !== (before.subscriber_id ?? null)) {
      await logInventoryMovement(req.tenant.id, item.id, 'installed', {
        fromLocation: before.location, toLocation: 'premises', subscriberId: newSubscriberId,
      });
    } else if (newLocation !== before.location) {
      await logInventoryMovement(req.tenant.id, item.id, 'updated', { fromLocation: before.location, toLocation: newLocation });
    }
    res.json({ ok: true });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'That MAC address is already in inventory.' });
    throw e;
  }
}));

/**
 * Received more, or used some, without opening the full edit form — the
 * common case for a consumable/spare that gets touched every few days.
 * Clamped at zero rather than allowed negative: stock leaving faster than
 * it was ever recorded coming in is a data-entry mistake worth surfacing,
 * not a number worth storing.
 */
app.post('/api/inventory/:id/adjust-quantity', requirePermission('inventory.edit'), wrap(async (req, res) => {
  const delta = Number(req.body?.delta);
  if (!Number.isFinite(delta) || delta === 0) return res.status(400).json({ error: 'Provide a non-zero delta' });
  const { rows: [item] } = await pool.query(
    `update inventory_items set quantity = greatest(0, quantity + $3), updated_at = now()
     where id=$1 and tenant_id=$2 returning quantity`,
    [req.params.id, req.tenant.id, Math.trunc(delta)]);
  if (!item) return res.status(404).json({ error: 'not found' });
  await logInventoryMovement(req.tenant.id, req.params.id, 'adjusted', { quantity: Math.abs(Math.trunc(delta)), note: delta > 0 ? 'received' : 'used' });
  res.json({ ok: true, quantity: item.quantity });
}));

/**
 * Hand a gadget (or some units of a bulk stock line) to a technician's van.
 *
 * A bulk line is the interesting case: the units sitting in the warehouse
 * are interchangeable until the moment one actually leaves, which is
 * exactly when its real MAC/serial becomes worth recording — ISPBox's own
 * model for this ("assign a serial to a service on install; it stays on
 * the client's record for its whole life") is the same idea one step
 * earlier, at issue rather than install. Only meaningful for a single unit:
 * a MAC/serial issuing five identical cable drums makes no sense, so it's
 * only accepted when quantity is exactly 1.
 */
app.post('/api/inventory/:id/issue', requirePermission('inventory.edit'), wrap(async (req, res) => {
  const { staffId, quantity, macAddress, serialNumber, note, subscriberId, routerId, ownedByTenant } = req.body;
  if (!staffId) return res.status(400).json({ error: 'Pick a technician' });
  // "Has the client paid for it, or does it remain ours?" only actually
  // means anything once it's going to a specific client — issuing to a
  // van, with no client picked yet, leaves ownership exactly as it always
  // defaults: the company's.
  const clientOwns = subscriberId ? ownedByTenant === false : false;
  const { rowCount: staffOk } = await pool.query(
    'select 1 from staff where id=$1 and tenant_id=$2', [staffId, req.tenant.id]);
  if (!staffOk) return res.status(404).json({ error: 'No such staff member' });

  // Where it's going, decided at issue time rather than when it was first
  // added as stock — a freshly received gadget has nowhere installed yet;
  // that only becomes known once a technician actually takes it out.
  if (subscriberId) {
    const { rowCount } = await pool.query(
      'select 1 from subscribers where id=$1 and tenant_id=$2', [subscriberId, req.tenant.id]);
    if (!rowCount) return res.status(404).json({ error: 'No such client' });
  }
  if (routerId) {
    const { rowCount } = await pool.query(
      'select 1 from routers where id=$1 and tenant_id=$2', [routerId, req.tenant.id]);
    if (!rowCount) return res.status(404).json({ error: 'No such router' });
  }
  // "premises" here means "actually deployed," not literally a customer's address — a router picked with
  // no client is company-owned equipment going in as a hotspot bridge or similar site gear, and is just
  // as much an install as one handed to a specific client. Neither picked leaves it with the technician.
  const destination = (subscriberId || routerId) ? 'premises' : 'van';

  const { rows: [item] } = await pool.query(
    'select * from inventory_items where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!item) return res.status(404).json({ error: 'not found' });

  if (item.tracking === 'bulk') {
    const qty = Math.trunc(Number(quantity)) || 1;
    if (qty < 1) return res.status(400).json({ error: 'Issue at least 1' });
    if (qty > item.quantity) return res.status(409).json({ error: `Only ${item.quantity} in stock.` });
    if (qty > 1 && (macAddress || serialNumber)) {
      return res.status(400).json({ error: 'A MAC or serial can only be recorded when issuing exactly 1 unit.' });
    }
    // Issuing exactly one unit is the moment it stops being an anonymous
    // count and becomes a specific, accountable gadget — both identifiers
    // are required here, not optional, so a unit can never leave the shelf
    // without something to hold whoever's carrying it accountable for it.
    if (qty === 1 && (!macAddress?.trim() || !serialNumber?.trim())) {
      return res.status(400).json({ error: 'Record both the MAC address and serial number of the unit being issued.' });
    }

    await pool.query('update inventory_items set quantity = quantity - $2, updated_at = now() where id=$1', [item.id, qty]);
    await logInventoryMovement(req.tenant.id, item.id, destination === 'premises' ? 'installed' : 'issued', {
      toLocation: destination, staffId, subscriberId: subscriberId || null, quantity: qty, note,
    });

    let createdId = null;
    if (qty === 1) {
      try {
        const { rows: [child] } = await pool.query(
          `insert into inventory_items (tenant_id, name, category, mac_address, serial_number,
             owned_by_tenant, status, tracking, quantity, location, assigned_staff_id, subscriber_id, router_id)
           values ($1,$2,$3,$4,$5,$6,$11,'serialized',1,$7,$8,$9,$10) returning id`,
          [req.tenant.id, item.name, item.category, macAddress?.trim().toUpperCase() || null,
           serialNumber?.trim() || null, destination === 'premises' ? !clientOwns : item.owned_by_tenant,
           destination, staffId, subscriberId || null, routerId || null,
           destination === 'premises' ? 'installed' : 'in_stock']);
        createdId = child.id;
        await logInventoryMovement(req.tenant.id, child.id, 'created', { toLocation: destination, staffId, subscriberId: subscriberId || null, note: `Issued from "${item.name}" stock` });
      } catch (e) {
        if (e.code !== '23505') throw e;
        // MAC collision on the child row: the bulk deduction and movement
        // log already succeeded and are correct regardless, so this is
        // reported rather than rolled back — the unit did leave the shelf.
        return res.json({ ok: true, quantity: item.quantity - qty, warning: 'Issued, but that MAC is already in inventory — the unit was not given its own record.' });
      }
    }
    return res.json({ ok: true, quantity: item.quantity - qty, createdId });
  }

  // A gadget that was never given both identifiers at creation has nothing
  // to hold whoever's carrying it accountable for it — same rule as issuing
  // a single unit out of bulk stock, just checked against what's already on
  // the record instead of what's typed in now.
  if (!item.mac_address || !item.serial_number) {
    return res.status(400).json({ error: 'This gadget is missing a MAC address or serial number — add both (Edit) before issuing it.' });
  }

  await pool.query(
    `update inventory_items set location=$2, assigned_staff_id=$3, subscriber_id=$4, router_id=coalesce($5, router_id),
       owned_by_tenant = case when $2='premises' then $6 else owned_by_tenant end,
       status = case when $2='premises' then 'installed' else status end,
       updated_at=now() where id=$1`,
    [item.id, destination, staffId, subscriberId || null, routerId || null, !clientOwns]);
  await logInventoryMovement(req.tenant.id, item.id, destination === 'premises' ? 'installed' : 'issued', {
    fromLocation: item.location, toLocation: destination, staffId, subscriberId: subscriberId || null, note,
  });
  res.json({ ok: true });
}));

/** Back from a technician's van (or the repair bench) to the warehouse shelf. */
app.post('/api/inventory/:id/return', requirePermission('inventory.edit'), wrap(async (req, res) => {
  const { rows: [item] } = await pool.query(
    'select * from inventory_items where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!item) return res.status(404).json({ error: 'not found' });
  await pool.query(
    `update inventory_items set location='warehouse', assigned_staff_id=null, subscriber_id=null, updated_at=now() where id=$1`,
    [item.id]);
  await logInventoryMovement(req.tenant.id, item.id, 'returned', { fromLocation: item.location, toLocation: 'warehouse', note: req.body?.note || null });
  res.json({ ok: true });
}));

/**
 * Swap a faulty gadget out for a working one from the warehouse, in one
 * step — the replacement inherits exactly where the faulty one was (the
 * same client's premises, or the same technician's van) and who it belongs
 * to, while the faulty one moves to the repair bench rather than
 * disappearing from the record. Two separate calls (Return the faulty one,
 * then Issue a replacement) would work too, but would leave the client
 * connectionless in between and lose the "this one replaced that one"
 * link this keeps in the movement history of both.
 */
app.post('/api/inventory/:id/replace', requirePermission('inventory.edit'), wrap(async (req, res) => {
  const { replacementId, note, oldMacAddress, oldSerialNumber } = req.body;
  if (!replacementId) return res.status(400).json({ error: 'Pick a replacement unit' });

  const { rows: [faulty] } = await pool.query(
    'select * from inventory_items where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!faulty) return res.status(404).json({ error: 'not found' });
  if (faulty.status !== 'faulty') return res.status(400).json({ error: 'Only a gadget marked faulty can be replaced this way.' });
  if (!['premises', 'van'].includes(faulty.location)) {
    return res.status(400).json({ error: "This gadget isn't currently deployed anywhere — use Issue instead of Replace." });
  }
  // The faulty unit being taken out has to be traceable, the same rule Issue already holds a fresh unit
  // to — a record with nowhere and no name behind it is how "we swapped something" turns into nobody
  // being able to say which physical box came back. Whatever it already has on file is enough; anything
  // typed here fills in what was missing.
  const newOldMac = oldMacAddress?.trim().toUpperCase() || faulty.mac_address || null;
  const newOldSerial = oldSerialNumber?.trim() || faulty.serial_number || null;
  if (!newOldMac && !newOldSerial) {
    return res.status(400).json({ error: 'Record the MAC address or serial number of the unit being taken out before replacing it.' });
  }

  const { rows: [replacement] } = await pool.query(
    'select * from inventory_items where id=$1 and tenant_id=$2', [replacementId, req.tenant.id]);
  if (!replacement) return res.status(404).json({ error: 'No such replacement unit' });
  if (replacement.tracking !== 'serialized') return res.status(400).json({ error: 'The replacement must be an individually tracked gadget, not a bulk stock line.' });
  if (replacement.location !== 'warehouse') return res.status(409).json({ error: 'The replacement must currently be sitting in the warehouse.' });
  if (replacement.status === 'faulty') return res.status(400).json({ error: 'The replacement is itself marked faulty.' });

  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query(
      `update inventory_items set location=$2, subscriber_id=$3, router_id=$4, assigned_staff_id=$5,
         owned_by_tenant=$6, status=$7, updated_at=now() where id=$1`,
      [replacement.id, faulty.location, faulty.subscriber_id, faulty.router_id, faulty.assigned_staff_id, faulty.owned_by_tenant,
       faulty.location === 'premises' ? 'installed' : 'in_stock']);
    await c.query(
      `update inventory_items set location='repair_bench', subscriber_id=null, router_id=null, assigned_staff_id=null,
         mac_address=$2, serial_number=$3, updated_at=now() where id=$1`,
      [faulty.id, newOldMac, newOldSerial]);
    await c.query('commit');
  } catch (e) {
    await c.query('rollback');
    throw e;
  } finally {
    c.release();
  }

  const swapNote = note?.trim() || null;
  await logInventoryMovement(req.tenant.id, replacement.id, 'replaced', {
    fromLocation: 'warehouse', toLocation: faulty.location, subscriberId: faulty.subscriber_id, staffId: faulty.assigned_staff_id,
    note: swapNote || `Replacing faulty ${faulty.name} (${newOldMac || newOldSerial})`,
  });
  await logInventoryMovement(req.tenant.id, faulty.id, 'replaced', {
    fromLocation: faulty.location, toLocation: 'repair_bench',
    note: swapNote || `Replaced by ${replacement.name} (${replacement.mac_address || replacement.serial_number || replacement.id})`,
  });

  res.json({ ok: true, replacementId: replacement.id, faultyId: faulty.id });
}));

app.delete('/api/inventory/:id', requirePermission('inventory.delete'), wrap(async (req, res) => {
  const { rowCount } = await pool.query(
    'delete from inventory_items where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!rowCount) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
}));

// ── router onboarding via WireGuard ───────────────
// Preferred over OVPN on RouterOS 7: in-kernel, and far faster than RouterOS's
// single-threaded OpenVPN. RouterOS 6 has no WireGuard — use the OVPN route there.
app.post('/api/routers/wg-peer', requireRole('owner'), wrap(async (req, res) => {
  // Same reasoning as /api/routers/vpn-access — a WireGuard private key is a real,
  // permanently valid credential any generic WireGuard client can use, not text
  // scoped to a MikroTik the way the OVPN onboarding script is. Refused outright
  // on the demo tenant, whose login is public, rather than minted and left on file.
  if (req.tenant.subdomain === DEMO_SUBDOMAIN) {
    return res.status(403).json({ error: 'WireGuard onboarding is not available on the demo tenant.' });
  }
  const wg = await import('./wireguard.js');
  const { name, routerId } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Name the router' });

  const endpoint = process.env.WG_ENDPOINT;
  const serverPublicKey = process.env.WG_SERVER_PUBLIC_KEY;
  if (!endpoint || !serverPublicKey)
    return res.status(400).json({
      error: 'WG_ENDPOINT and WG_SERVER_PUBLIC_KEY are not set. See docs/NETWORK-SETUP.md.',
    });

  /**
   * Refused up front for a router already known to be on RouterOS 6.
   *
   * WireGuard genuinely does not exist on RouterOS 6 — there is no version of
   * the script that would work there, unlike the other RouterOS-6-shaped
   * failures in this file, which are a missing property to work around rather
   * than a missing feature. Minting a peer and a script the router cannot use
   * costs a wasted key and a confusing failure on the router end for nothing
   * this side could not have known in advance, for any router whose version we
   * have already recorded from a previous Configure push.
   *
   * A router being onboarded for the first time has no recorded version yet —
   * there is nothing to check, so nothing is refused, and the script's own
   * "RouterOS 7 only — check with /system resource print" comment is what
   * carries the warning until the router has actually identified itself.
   */
  if (routerId) {
    const { rows: [existing] } = await pool.query(
      'select ros_version from routers where id=$1 and tenant_id=$2', [routerId, req.tenant.id]);
    if (existing?.ros_version && /^6\b/.test(existing.ros_version)) {
      return res.status(409).json({
        error: `This router last identified itself as RouterOS ${existing.ros_version}, which has `
          + 'no WireGuard. Use "+ Onboard via OVPN" for it instead.',
      });
    }
  }

  const { peer, privateKey, presharedKey, assignedIp } =
    await wg.createPeer(req.tenant.id, { name, routerId: routerId ?? null });
  const svc = await serviceLoginFor(req.tenant.id, assignedIp);

  // The router is about to be handed a script that dials this peer — the
  // server's own wg0 has to already know about it, or the handshake just
  // never completes with nothing anywhere to point at. See syncServer()'s
  // own comment for why the reload half can still come back false.
  const sync = await wg.syncServer().catch((e) => ({ written: false, reloaded: false, reason: e.message }));

  res.json({
    peerId: peer.id,
    assignedIp,
    publicKey: peer.public_key,
    // Shown once. The server keeps only the public key; if this is lost the peer
    // must be recreated rather than recovered.
    script: [wg.mikrotikScript({ privateKey, presharedKey, assignedIp, endpoint, serverPublicKey }), ...(svc ? ['', ...svc.lines] : [])].join('\n'),
    serviceToken: svc?.token,
    note: 'The private key is shown once and is not stored. Apply it before closing this.',
    sync,
  });
}));

/**
 * Onboard with failover: WireGuard as the preferred transport, OVPN as a
 * standby the router itself switches to if WireGuard's handshake ever goes
 * stale (see wireguard.js's failoverScript) — for a site whose WAN blocks or
 * mangles WireGuard's UDP port, which happens on some carrier/CGNAT links,
 * without leaving that router permanently on the slower, single-threaded
 * OVPN path once WireGuard is reachable again.
 *
 * Both transports are minted for the *same* tunnel address — RADIUS CoA and
 * the watchdog only ever know a router by that one address, so which
 * interface is actually carrying it at a given moment has to stay invisible
 * to everything on this side.
 */
app.post('/api/routers/failover-script', requireRole('owner'), wrap(async (req, res) => {
  const wg = await import('./wireguard.js');
  const { ensureSubnet, nextHostIp, SERVER_IP } = await import('./tunnel.js');
  const { name, routerId } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Name the router' });

  const endpoint = process.env.WG_ENDPOINT;
  const serverPublicKey = process.env.WG_SERVER_PUBLIC_KEY;
  if (!endpoint || !serverPublicKey) {
    return res.status(400).json({
      error: 'WG_ENDPOINT and WG_SERVER_PUBLIC_KEY are not set. See docs/NETWORK-SETUP.md.',
    });
  }
  if (routerId) {
    const { rows: [existing] } = await pool.query(
      'select ros_version from routers where id=$1 and tenant_id=$2', [routerId, req.tenant.id]);
    if (existing?.ros_version && /^6\b/.test(existing.ros_version)) {
      return res.status(409).json({
        error: `This router last identified itself as RouterOS ${existing.ros_version}, which has `
          + 'no WireGuard, so it cannot fail over to OVPN from a WireGuard primary. Use '
          + '"+ Onboard via OVPN" for it instead.',
      });
    }
  }

  await ensureSubnet(req.tenant.id);
  const nasIp = await nextHostIp(req.tenant.id);

  const { peer, privateKey, presharedKey, assignedIp } =
    await wg.createPeer(req.tenant.id, { name, routerId: routerId ?? null, ip: nasIp });

  const octets = nasIp.split('.');
  const ovpnUsername = `router-${octets[2]}-${octets[3]}`;
  const ovpnToken = crypto.randomBytes(6).toString('hex');
  await pool.query(
    `insert into ovpn_clients (tenant_id, username, password_hash, assigned_ip)
     values ($1,$2,crypt($3, gen_salt('bf')),$4)`,
    [req.tenant.id, ovpnUsername, ovpnToken, nasIp]);

  const sync = await wg.syncServer().catch((e) => ({ written: false, reloaded: false, reason: e.message }));

  const host = String(req.body?.serverHost ?? '').trim() || tunnelHost(req);
  const v6 = false; // a RouterOS 6 router was already refused above
  const authDigest = (process.env.OVPN_AUTH_DIGEST ?? 'sha1').toLowerCase();
  const svc = await serviceLoginFor(req.tenant.id, nasIp);

  const script = [
    wg.mikrotikScript({ privateKey, presharedKey, assignedIp, endpoint, serverPublicKey }),
    '',
    '# OVPN standby — added disabled; billing-failover enables it only if',
    '# billing-wg\'s handshake goes stale.',
    '/interface ovpn-client remove [find name=billing-ovpn]',
    `/interface ovpn-client add name=billing-ovpn connect-to=${host} port=1194 `
      + `user=${ovpnUsername} password=${ovpnToken} certificate=none cipher=aes256-cbc auth=${authDigest} `
      + 'add-default-route=no mode=ip disabled=yes',
    '/ip firewall nat remove [find where comment="ispVpn tunnel egress (managed)"]',
    '/ip firewall nat add chain=srcnat out-interface=billing-ovpn action=masquerade '
      + 'comment="ispVpn tunnel egress (managed)"',
    '',
    wg.failoverScript(),
    '',
    ...(svc ? [...svc.lines, ''] : []),
    ':log info "billing WireGuard/OVPN failover configured"',
  ].join('\n');

  res.json({
    peerId: peer.id,
    assignedIp,
    publicKey: peer.public_key,
    ovpnUsername,
    script,
    serviceToken: svc?.token,
    note: 'The WireGuard private key and OVPN password are shown once and are not stored. '
      + 'Apply the script before closing this.',
    sync,
  });
}));

/**
 * Re-issue the tunnel setup script for a router that already has one — for
 * exactly the "someone factory-reset it by mistake" case. The router lost
 * its WireGuard (and, for a failover router, OVPN) config locally, but this
 * side still has the router's own row, its wg_peers row, and its assigned
 * tunnel address. The private key itself can never be recovered — createPeer
 * never stores it — so this mints a fresh keypair, but for the *same*
 * wg_peers row and the *same* address, rather than allocating a new one the
 * way "+ Onboard" does. RADIUS CoA and the watchdog only ever know this
 * router by that address, so keeping it unchanged is what makes this a
 * recovery rather than a router swap that leaves an orphaned peer behind.
 */
app.post('/api/routers/:id/reonboard-tunnel', requireRole('owner'), wrap(async (req, res) => {
  const wg = await import('./wireguard.js');
  const { rows: [r] } = await pool.query(
    'select id, name, ros_version from routers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!r) return res.status(404).json({ error: 'No such router' });
  if (r.ros_version && /^6\b/.test(r.ros_version)) {
    return res.status(409).json({
      error: `This router last identified itself as RouterOS ${r.ros_version}, which has no WireGuard.`,
    });
  }

  const { rows: [peer] } = await pool.query(
    'select id, assigned_ip from wg_peers where tenant_id=$1 and router_id=$2', [req.tenant.id, r.id]);
  if (!peer) {
    return res.status(404).json({
      error: 'This router has no WireGuard tunnel on file to re-issue. Use "+ Onboard via WireGuard" to set one up fresh.',
    });
  }

  const endpoint = process.env.WG_ENDPOINT;
  const serverPublicKey = process.env.WG_SERVER_PUBLIC_KEY;
  if (!endpoint || !serverPublicKey) {
    return res.status(400).json({
      error: 'WG_ENDPOINT and WG_SERVER_PUBLIC_KEY are not set. See docs/NETWORK-SETUP.md.',
    });
  }

  const { privateKey, publicKey } = wg.keypair();
  const presharedKey = wg.presharedKey();
  await pool.query('update wg_peers set public_key=$2, preshared_key=$3 where id=$1',
    [peer.id, publicKey, presharedKey]);

  const sync = await wg.syncServer().catch((e) => ({ written: false, reloaded: false, reason: e.message }));

  // A failover-provisioned router also has an ovpn_clients row on the same
  // address — same "found, so include it" test the rest of this file uses
  // to tell a plain WireGuard router from one with a standby, rather than a
  // stored flag that could drift from reality.
  const assignedIp = peer.assigned_ip;
  const { rows: [ovpnClient] } = await pool.query(
    'select username from ovpn_clients where tenant_id=$1 and assigned_ip=$2', [req.tenant.id, assignedIp]);

  // Confirmed live: pasting mikrotikScript's own `add name=billing-wg ...`
  // into a router that already has that interface does nothing useful —
  // RouterOS refuses a second interface with the same name, errors on just
  // that one line, and the private key underneath it is never actually
  // replaced. Nothing about the paste looks wrong (every other line still
  // runs), so the router keeps dialing with its old key indefinitely while
  // the server waits for a new one that never arrives. Clearing the old
  // tunnel first — same `remove [find ...]`-then-`add` idiom already used
  // for billing-ovpn below, a no-op if nothing matches — is what makes a
  // re-onboard actually re-onboard.
  const cleanup = [
    '# Clears the previous tunnel before re-adding it — see reonboard-tunnel',
    '# in server.js for why a plain add-only script does not work here.',
    '/ip firewall filter remove [find comment="billing server"]',
    '/ip route remove [find gateway=billing-wg]',
    '/ip address remove [find interface=billing-wg]',
    '/interface wireguard peers remove [find interface=billing-wg]',
    '/interface wireguard remove [find name=billing-wg]',
    '',
  ].join('\n');

  let script = cleanup + wg.mikrotikScript({ privateKey, presharedKey, assignedIp, endpoint, serverPublicKey });
  if (ovpnClient) {
    const ovpnToken = crypto.randomBytes(6).toString('hex');
    await pool.query(
      `update ovpn_clients set password_hash=crypt($2, gen_salt('bf')) where tenant_id=$1 and username=$3`,
      [req.tenant.id, ovpnToken, ovpnClient.username]);
    const host = tunnelHost(req);
    const authDigest = (process.env.OVPN_AUTH_DIGEST ?? 'sha1').toLowerCase();
    script = [
      script,
      '',
      '# OVPN standby — added disabled; billing-failover enables it only if',
      '# billing-wg\'s handshake goes stale.',
      '/interface ovpn-client remove [find name=billing-ovpn]',
      `/interface ovpn-client add name=billing-ovpn connect-to=${host} port=1194 `
        + `user=${ovpnClient.username} password=${ovpnToken} certificate=none cipher=aes256-cbc auth=${authDigest} `
        + 'add-default-route=no mode=ip disabled=yes',
      '/ip firewall nat remove [find where comment="ispVpn tunnel egress (managed)"]',
      '/ip firewall nat add chain=srcnat out-interface=billing-ovpn action=masquerade '
        + 'comment="ispVpn tunnel egress (managed)"',
      '',
      wg.failoverScript(),
      '',
      ':log info "billing WireGuard/OVPN failover re-onboarded"',
    ].join('\n');
  }

  const svc = await serviceLoginFor(req.tenant.id, assignedIp);
  if (svc) {
    script = [script, '', ...svc.lines].join('\n');
    const secrets = await import('./secrets.js');
    const ros = await import('./routeros.js');
    await pool.query('update routers set service_user=$2, service_password_enc=$3, service_created_at=now() where id=$1',
      [r.id, ros.SERVICE_USER, secrets.encrypt(svc.password)]);
  }

  res.json({
    assignedIp,
    publicKey,
    script,
    failover: !!ovpnClient,
    note: `The private key is shown once and is not stored. Apply it before closing this — `
      + `it replaces ${r.name}'s previous tunnel keys, so the old ones stop working the moment this is pasted.`,
    sync,
  });
}));

/**
 * Ships a failover-logic change (a staleAfter/confirmChecks tuning, say) to a
 * router that already has WireGuard+OVPN failover onboarded, without touching
 * its tunnel keys at all — routeros.js's pushFailoverScript over the live API
 * connection, not a paste-in script. reonboard-tunnel above is for a router
 * that lost its own config; this is for one that didn't, just running logic
 * this platform has since improved.
 */
app.post('/api/routers/:id/refresh-failover', requireRole('owner'), wrap(async (req, res) => {
  const { rows: [r] } = await pool.query(
    'select id, name, host, api_port, service_user, service_password_enc from routers where id=$1 and tenant_id=$2',
    [req.params.id, req.tenant.id]);
  if (!r) return res.status(404).json({ error: 'No such router' });
  if (!r.service_user || !r.service_password_enc) {
    return res.status(409).json({ error: 'Run Configure on this router first — pushing needs its service credentials.' });
  }
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  let conn;
  try {
    const password = secrets.decrypt(r.service_password_enc);
    if (!password) return res.status(409).json({ error: 'Could not read this router\'s stored credentials.' });
    conn = await ros.connect({ host: String(r.host).split('/')[0], port: r.api_port ?? 8728, user: r.service_user, password });
    const result = await ros.pushFailoverScript(conn, {});
    res.json(result);
  } finally {
    if (conn) ros.close(conn);
  }
}));

app.get('/api/routers/wg-peers', wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select p.id, p.name, p.assigned_ip, p.enabled, p.last_handshake, p.rx_bytes, p.tx_bytes,
            r.name as router_name
     from wg_peers p left join routers r on r.id = p.router_id
     where p.tenant_id=$1 order by p.assigned_ip`, [req.tenant.id]);
  res.json(rows);
}));

app.delete('/api/routers/wg-peers/:id', requireRole('owner'), wrap(async (req, res) => {
  await pool.query('delete from wg_peers where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  const wg = await import('./wireguard.js');
  const sync = await wg.syncServer().catch((e) => ({ written: false, reloaded: false, reason: e.message }));
  res.json({ ok: true, sync });
}));

/**
 * The operator's own network, drawn on the map: fibre (OLT, splitters, closures,
 * drops), wireless (access points, backhaul radios, stations) and general site
 * infrastructure (towers, poles, cabinets, power) — and the cables and links
 * between them. A link end is 'n:<node id>', 'r:<router id>' or 'c:<subscriber id>'
 * — the last one lets a wireless link (or a fibre drop) end straight on the
 * customer it actually serves, instead of only on drawn equipment.
 */
const NET_KINDS = ['olt', 'splitter', 'closure', 'onu', 'ap', 'ptp', 'station', 'tower', 'pole', 'cabinet', 'power', 'switch'];
// 'n:<node id>', 'r:<router id>', 'c:<subscriber id>', or 'p:<lat>,<lng>' — open ground where a cable starts or stops.
const NET_REF = /^(?:[nrc]:[0-9a-fA-F-]{36}|p:-?\d{1,3}(?:\.\d+)?,-?\d{1,3}(?:\.\d+)?)$/;
const netDetails = (d) => {
  const out = {};
  if (d && typeof d === 'object' && !Array.isArray(d)) {
    for (const [k, v] of Object.entries(d).slice(0, 12)) {
      if (typeof v === 'string' || typeof v === 'number') out[String(k).slice(0, 40)] = String(v).slice(0, 200);
    }
  }
  return out;
};
const NET_NODE_COLS = 'id, kind, name, lat::float8 as lat, lng::float8 as lng, details, status, offline_since, last_seen, watch_router_id';
const netCoord = (v, max) => { const n = Number(v); return Number.isFinite(n) && Math.abs(n) <= max ? n : null; };
const netPath = (p) => (Array.isArray(p) ? p.slice(0, 500) : [])
  .map((pt) => [netCoord(pt?.[0], 90), netCoord(pt?.[1], 180)]).filter(([a, b]) => a !== null && b !== null);

/**
 * The audit log. An ISP sees its own; the platform owner can also ask for every tenant's (scope=all) or just the
 * platform-level actions (scope=platform). Filters: days (default 14, up to 400), q (searches who/what/where), result
 * (ok | failed), limit (up to 1000).
 */
app.get('/api/audit', requirePermission('audit.view'), wrap(async (req, res) => {
  const owner = !!req.session?.is_super_admin;
  const scope = String(req.query.scope ?? 'mine');
  const days = Math.max(1, Math.min(400, Number(req.query.days) || 14));
  const limit = Math.max(1, Math.min(1000, Number(req.query.limit) || 300));
  const where = ["at > now() - ($1 || ' days')::interval"];
  const vals = [String(days)];
  if (!(owner && scope === 'all')) {
    if (owner && scope === 'platform') where.push('platform');
    else { vals.push(req.tenant.id); where.push(`tenant_id=$${vals.length}`); }
  }
  if (req.query.result === 'ok') where.push('status < 400');
  if (req.query.result === 'failed') where.push('status >= 400');
  if (req.query.q) {
    vals.push(`%${String(req.query.q).slice(0, 80)}%`);
    where.push(`(actor ilike $${vals.length} or action ilike $${vals.length} or path ilike $${vals.length} or tenant_name ilike $${vals.length})`);
  }
  vals.push(limit);
  const { rows } = await pool.query(
    `select id, at, tenant_id, tenant_name, actor, role, platform, method, path, action, status, ip, detail
       from audit_log where ${where.join(' and ')} order by at desc limit $${vals.length}`, vals);
  res.json(rows);
}));

/** Everything that has gone wrong lately: unmatched payments, failed prompts and messages, routers, SmartOLT, sign-ins. */
app.get('/api/issues', requirePermission('issues.view'), wrap(async (req, res) => {
  res.json(await issuesFor(req.tenant.id, { superAdmin: !!req.session?.is_super_admin, days: req.query.days }));
}));

/** API keys (for SkyPlan). The key itself is returned once, on creation; only its hash is stored. */
app.get('/api/api-keys', requirePermission('apikeys.manage'), wrap(async (req, res) => {
  const { rows } = await pool.query(
    'select id, name, key_last4, can_write, created_at, last_used_at, revoked_at from api_keys where tenant_id=$1 order by created_at desc',
    [req.tenant.id]);
  res.json(rows);
}));

app.post('/api/api-keys', requirePermission('apikeys.manage'), wrap(async (req, res) => {
  const name = String(req.body?.name ?? '').trim().slice(0, 80);
  if (!name) return res.status(400).json({ error: 'Give the key a name.' });
  const { key, hash, last4 } = newKey();
  const { rows: [k] } = await pool.query(
    `insert into api_keys (tenant_id, name, key_hash, key_last4, can_write, created_by) values ($1,$2,$3,$4,$5,$6)
     returning id, name, key_last4, can_write, created_at`,
    [req.tenant.id, name, hash, last4, !!req.body?.canWrite, req.session?.email ?? null]);
  res.status(201).json({ ...k, key });
}));

app.delete('/api/api-keys/:id', requirePermission('apikeys.manage'), wrap(async (req, res) => {
  const { rowCount } = await pool.query(
    'update api_keys set revoked_at = now() where tenant_id=$1 and id=$2 and revoked_at is null', [req.tenant.id, req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
}));

app.get('/api/network', requirePermission('network.view'), wrap(async (req, res) => {
  const { rows: nodes } = await pool.query(
    `select ${NET_NODE_COLS} from network_nodes where tenant_id=$1 order by created_at`, [req.tenant.id]);
  const { rows: links } = await pool.query(
    'select id, kind, from_ref, to_ref, path, label, details from network_links where tenant_id=$1 order by created_at', [req.tenant.id]);
  res.json({ nodes, links });
}));

app.post('/api/network/nodes', requirePermission('network.edit'), wrap(async (req, res) => {
  const { kind, name } = req.body ?? {};
  const lat = netCoord(req.body?.lat, 90);
  const lng = netCoord(req.body?.lng, 180);
  if (!NET_KINDS.includes(kind)) return res.status(400).json({ error: 'Unknown kind of node.' });
  if (!String(name ?? '').trim()) return res.status(400).json({ error: 'Give it a name.' });
  if (lat === null || lng === null) return res.status(400).json({ error: 'A location on the map is needed.' });
  let watch = req.body?.watchRouterId || null;
  if (watch) {
    const { rowCount } = await pool.query('select 1 from routers where tenant_id=$1 and id=$2', [req.tenant.id, watch]);
    if (!rowCount) watch = null;
  }
  const { rows: [n] } = await pool.query(
    `insert into network_nodes (tenant_id, kind, name, lat, lng, details, watch_router_id) values ($1,$2,$3,$4,$5,$6,$7)
     returning ${NET_NODE_COLS}`,
    [req.tenant.id, kind, String(name).trim().slice(0, 120), lat, lng, netDetails(req.body?.details), watch]);
  res.status(201).json(n);
}));

app.patch('/api/network/nodes/:id', requirePermission('network.edit'), wrap(async (req, res) => {
  const sets = [];
  const vals = [];
  const add = (col, v) => { vals.push(v); sets.push(`${col}=$${vals.length + 2}`); };
  if (req.body?.name !== undefined) {
    if (!String(req.body.name).trim()) return res.status(400).json({ error: 'Give it a name.' });
    add('name', String(req.body.name).trim().slice(0, 120));
  }
  if (req.body?.lat !== undefined || req.body?.lng !== undefined) {
    const lat = netCoord(req.body.lat, 90);
    const lng = netCoord(req.body.lng, 180);
    if (lat === null || lng === null) return res.status(400).json({ error: 'That is not a place on the map.' });
    add('lat', lat); add('lng', lng);
  }
  const rewatch = req.body?.details !== undefined || req.body?.watchRouterId !== undefined;
  if (req.body?.details !== undefined) add('details', netDetails(req.body.details));
  if (req.body?.watchRouterId !== undefined) {
    let watch = req.body.watchRouterId || null;
    if (watch) {
      const { rowCount } = await pool.query('select 1 from routers where tenant_id=$1 and id=$2', [req.tenant.id, watch]);
      if (!rowCount) watch = null;
    }
    add('watch_router_id', watch);
  }
  // A different address or watcher starts the count again.
  if (rewatch) sets.push("status='unknown'", 'ping_fails=0', 'offline_since=null', 'offline_notified=false');
  if (!sets.length) return res.status(400).json({ error: 'nothing to update' });
  const { rows: [n] } = await pool.query(
    `update network_nodes set ${sets.join(', ')} where tenant_id=$1 and id=$2
     returning ${NET_NODE_COLS}`,
    [req.tenant.id, req.params.id, ...vals]);
  if (!n) return res.status(404).json({ error: 'not found' });
  res.json(n);
}));

app.delete('/api/network/nodes/:id', requirePermission('network.edit'), wrap(async (req, res) => {
  await pool.query('delete from network_links where tenant_id=$1 and (from_ref=$2 or to_ref=$2)', [req.tenant.id, `n:${req.params.id}`]);
  const { rowCount } = await pool.query('delete from network_nodes where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
}));

app.post('/api/network/links', requirePermission('network.edit'), wrap(async (req, res) => {
  const { kind, from, to } = req.body ?? {};
  if (!['fibre', 'wireless', 'ethernet'].includes(kind)) return res.status(400).json({ error: 'A link is fibre, wireless or ethernet.' });
  if (!NET_REF.test(String(from)) || !NET_REF.test(String(to)) || from === to) {
    return res.status(400).json({ error: 'A link needs two different ends.' });
  }
  // Both ends must be this tenant's own.
  for (const ref of [from, to]) {
    const [type, id] = ref.split(':');
    if (type === 'p') {
      const [la, ln] = id.split(',').map(Number);
      if (netCoord(la, 90) === null || netCoord(ln, 180) === null) return res.status(400).json({ error: 'That is not a place on the map.' });
      continue;
    }
    const table = type === 'n' ? 'network_nodes' : type === 'c' ? 'subscribers' : 'routers';
    const { rowCount } = await pool.query(`select 1 from ${table} where tenant_id=$1 and id=$2`, [req.tenant.id, id]);
    if (!rowCount) return res.status(400).json({ error: 'One end of that link no longer exists.' });
  }
  const { rows: [l] } = await pool.query(
    `insert into network_links (tenant_id, kind, from_ref, to_ref, path, label, details) values ($1,$2,$3,$4,$5,$6,$7)
     returning id, kind, from_ref, to_ref, path, label, details`,
    [req.tenant.id, kind, from, to, JSON.stringify(netPath(req.body?.path)), String(req.body?.label ?? '').trim().slice(0, 120) || null, netDetails(req.body?.details)]);
  res.status(201).json(l);
}));

app.patch('/api/network/links/:id', requirePermission('network.edit'), wrap(async (req, res) => {
  const sets = [];
  const vals = [];
  const add = (col, v) => { vals.push(v); sets.push(`${col}=$${vals.length + 2}`); };
  if (req.body?.label !== undefined) add('label', String(req.body.label).trim().slice(0, 120) || null);
  if (req.body?.details !== undefined) add('details', netDetails(req.body.details));
  if (req.body?.path !== undefined) add('path', JSON.stringify(netPath(req.body.path)));
  if (!sets.length) return res.status(400).json({ error: 'nothing to update' });
  const { rows: [l] } = await pool.query(
    `update network_links set ${sets.join(', ')} where tenant_id=$1 and id=$2
     returning id, kind, from_ref, to_ref, path, label, details`,
    [req.tenant.id, req.params.id, ...vals]);
  if (!l) return res.status(404).json({ error: 'not found' });
  res.json(l);
}));

app.delete('/api/network/links/:id', requirePermission('network.edit'), wrap(async (req, res) => {
  const { rowCount } = await pool.query('delete from network_links where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
}));

/**
 * Where the map's satellite pictures come from. Free Esri imagery is the default, but
 * it has gaps and stops early in places; set MAPBOX_TOKEN or MAPTILER_KEY on the server
 * and the map uses that provider instead. These are the public, browser-side kinds of
 * key (Mapbox "pk." tokens, MapTiler keys) — meant to be seen by the page, and best
 * restricted to the site's own address in the provider's dashboard.
 */
app.get('/api/map-config', wrap(async (_req, res) => {
  const mapbox = String(process.env.MAPBOX_TOKEN ?? '').trim();
  const maptiler = String(process.env.MAPTILER_KEY ?? '').trim();
  if (mapbox.startsWith('pk.')) {
    return res.json({ satellite: {
      provider: 'mapbox',
      url: `https://api.mapbox.com/styles/v1/mapbox/satellite-streets-v12/tiles/256/{z}/{x}/{y}@2x?access_token=${encodeURIComponent(mapbox)}`,
      attribution: '&copy; Mapbox &copy; Maxar &copy; OpenStreetMap',
      maxNativeZoom: 20, labels: false,
    } });
  }
  if (maptiler) {
    return res.json({ satellite: {
      provider: 'maptiler',
      url: `https://api.maptiler.com/tiles/satellite-v2/{z}/{x}/{y}.jpg?key=${encodeURIComponent(maptiler)}`,
      attribution: '&copy; MapTiler &copy; OpenStreetMap contributors',
      maxNativeZoom: 20, labels: true,
    } });
  }
  res.json({ satellite: null });
}));

/**
 * SmartOLT — see smartolt.js. Viewing needs smartolt.view; connecting, syncing, rebooting,
 * enabling/disabling, linking and authorising need smartolt.manage.
 */
const smartolt = () => import('./smartolt.js');
const soFail = (res, e, code = 502) => res.status(code).json({ error: e.message });

app.get('/api/smartolt/status', requirePermission('smartolt.view'), wrap(async (req, res) => {
  const { rows: [c] } = await pool.query('select * from smartolt_config where tenant_id=$1', [req.tenant.id]);
  if (!c) return res.json({ configured: false, enabled: false });
  const { rows: [n] } = await pool.query(
    "select count(*)::int as total, count(*) filter (where status='online')::int as online, count(*) filter (where wan_tr069_at is not null)::int as tr069 from smartolt_onus where tenant_id=$1", [req.tenant.id]);
  res.json({
    configured: true, enabled: c.enabled, subdomain: c.subdomain, key_last4: c.api_key_last4, auto_disable: c.auto_disable,
    last_statuses_at: c.last_statuses_at, last_details_at: c.last_details_at, last_error: c.last_error, last_error_at: c.last_error_at,
    onus: n.total, online: n.online, sample_onu: c.sample_onu ?? null, tr069_profile: c.tr069_profile ?? null,
    auto_tr069: !!c.auto_tr069, onus_tr069: n.tr069 ?? 0,
  });
}));

app.put('/api/smartolt/config', requirePermission('smartolt.manage'), wrap(async (req, res) => {
  const { parseSubdomain } = await smartolt();
  const secrets = await import('./secrets.js');
  const sub = parseSubdomain(req.body?.subdomain);
  if (!sub) return res.status(400).json({ error: 'Enter your SmartOLT address, like yourcompany.smartolt.com.' });
  const key = String(req.body?.apiKey ?? '').trim();
  const { rows: [have] } = await pool.query('select api_key_enc from smartolt_config where tenant_id=$1', [req.tenant.id]);
  if (!key && !have?.api_key_enc) return res.status(400).json({ error: 'Paste the API key from SmartOLT (Settings → API).' });
  if (key && !secrets.configured()) return res.status(500).json({ error: 'This server has no APP_SECRET_KEY, so it cannot store the key safely.' });
  await pool.query(
    `insert into smartolt_config (tenant_id, subdomain, api_key_enc, api_key_last4, enabled, auto_disable, auto_tr069)
     values ($1,$2,$3,$4,$5,$6,$7)
     on conflict (tenant_id) do update set subdomain=excluded.subdomain,
       api_key_enc = coalesce($3, smartolt_config.api_key_enc), api_key_last4 = coalesce($4, smartolt_config.api_key_last4),
       enabled=excluded.enabled, auto_disable=excluded.auto_disable, auto_tr069=excluded.auto_tr069, last_error=null`,
    [req.tenant.id, sub, key ? secrets.encrypt(key) : null, key ? key.slice(-4) : null, req.body?.enabled !== false, !!req.body?.autoDisable, !!req.body?.autoTr069]);
  res.json({ ok: true });
}));

app.delete('/api/smartolt/config', requirePermission('smartolt.manage'), wrap(async (req, res) => {
  await pool.query('delete from smartolt_config where tenant_id=$1', [req.tenant.id]);
  await pool.query('delete from smartolt_onus where tenant_id=$1', [req.tenant.id]);
  await pool.query('delete from smartolt_olts where tenant_id=$1', [req.tenant.id]);
  await pool.query('delete from smartolt_alerts where tenant_id=$1', [req.tenant.id]);
  res.json({ ok: true });
}));

app.post('/api/smartolt/test', requirePermission('smartolt.manage'), wrap(async (req, res) => {
  const m = await smartolt();
  const sub = m.parseSubdomain(req.body?.subdomain);
  if (!sub) return res.status(400).json({ error: 'Enter your SmartOLT address, like yourcompany.smartolt.com.' });
  let apiKey = String(req.body?.apiKey ?? '').trim();
  if (!apiKey) apiKey = (await m.loadConfig(req.tenant.id))?.apiKey ?? '';
  if (!apiKey) return res.status(400).json({ error: 'Paste the API key first.' });
  try { res.json(await m.testConnection({ subdomain: sub, apiKey })); } catch (e) { soFail(res, e, 400); }
}));

app.post('/api/smartolt/sync', requirePermission('smartolt.manage'), wrap(async (req, res) => {
  const m = await smartolt();
  const { rows: [c] } = await pool.query('select last_details_at from smartolt_config where tenant_id=$1 and enabled', [req.tenant.id]);
  if (!c) return res.status(400).json({ error: 'SmartOLT is not connected.' });
  // SmartOLT allows about 15 full lists an hour; one a few minutes is plenty by hand.
  if (c.last_details_at && Date.now() - new Date(c.last_details_at) < 3 * 60000) {
    return res.status(429).json({ error: 'It was refreshed a moment ago — wait a couple of minutes before asking again.' });
  }
  try { res.json({ ok: true, ...(await m.syncTenant(req.tenant.id, 'full')) }); } catch (e) { soFail(res, e); }
}));

app.get('/api/smartolt/overview', requirePermission('smartolt.view'), wrap(async (req, res) => {
  const t = req.tenant.id;
  const { rows: [tot] } = await pool.query(
    `select count(*)::int as total,
            count(*) filter (where status='online')::int as online,
            count(*) filter (where status='offline')::int as offline,
            count(*) filter (where status='los')::int as los,
            count(*) filter (where status='power_fail')::int as power_fail,
            count(*) filter (where admin_status='disabled')::int as disabled,
            count(*) filter (where signal_dbm < -27 or lower(coalesce(signal_class,'')) in ('warning','critical'))::int as weak,
            count(*) filter (where subscriber_id is null)::int as unlinked
       from smartolt_onus where tenant_id=$1`, [t]);
  const { rows: olts } = await pool.query(
    `select o.olt_id, coalesce(o.name, o.olt_id) as name, o.ip, o.hardware,
            count(n.*)::int as onus, count(n.*) filter (where n.status='online')::int as online
       from smartolt_olts o left join smartolt_onus n on n.tenant_id=o.tenant_id and n.olt_id=o.olt_id
      where o.tenant_id=$1 group by o.olt_id, o.name, o.ip, o.hardware order by 2`, [t]);
  const { rows: longOffline } = await pool.query(
    `select n.external_id, n.name, n.sn, n.olt_name, n.status, n.offline_since, s.name as client_name, s.id as client_id
       from smartolt_onus n left join subscribers s on s.id = n.subscriber_id
      where n.tenant_id=$1 and n.status <> 'online' and n.offline_since < now() - interval '24 hours'
      order by n.offline_since limit 25`, [t]);
  const { rows: weak } = await pool.query(
    `select n.external_id, n.name, n.sn, n.olt_name, n.signal_dbm, n.signal_class, n.distance_m, s.name as client_name, s.id as client_id
       from smartolt_onus n left join subscribers s on s.id = n.subscriber_id
      where n.tenant_id=$1 and n.status='online' and (n.signal_dbm < -27 or lower(coalesce(n.signal_class,'')) in ('warning','critical'))
      order by n.signal_dbm nulls last limit 25`, [t]);
  const { rows: alerts } = await pool.query('select key, since, notified from smartolt_alerts where tenant_id=$1 order by since', [t]);
  res.json({ totals: tot, olts, longOffline, weak, alerts });
}));

app.get('/api/smartolt/summary', requirePermission('smartolt.view'), wrap(async (req, res) => {
  const { rows: [c] } = await pool.query('select enabled from smartolt_config where tenant_id=$1', [req.tenant.id]);
  if (!c?.enabled) return res.json({ enabled: false });
  const { rows: [n] } = await pool.query(
    `select count(*)::int as total, count(*) filter (where status='online')::int as online,
            count(*) filter (where status='los')::int as los, count(*) filter (where status='offline')::int as offline,
            count(*) filter (where status='power_fail')::int as power_fail
       from smartolt_onus where tenant_id=$1`, [req.tenant.id]);
  const { rows: [w] } = await pool.query('select count(*)::int as waiting from smartolt_unconfigured where tenant_id=$1', [req.tenant.id]);
  res.json({ enabled: true, ...n, waiting: w.waiting });
}));

app.get('/api/smartolt/onus', requirePermission('smartolt.view'), wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select n.external_id, n.sn, n.name, n.olt_id, n.olt_name, n.board, n.port, n.onu_no, n.onu_type, n.zone, n.odb, n.status,
            n.signal_class, n.signal_dbm::float8 as signal_dbm, n.distance_m::float8 as distance_m, n.admin_status, n.disabled_by_us,
            n.offline_since, n.updated_at, n.subscriber_id as client_id, s.name as client_name, s.account_code
       from smartolt_onus n left join subscribers s on s.id = n.subscriber_id
      where n.tenant_id=$1 order by n.name nulls last limit 10000`, [req.tenant.id]);
  res.json(rows);
}));

app.get('/api/smartolt/onu-for/:subscriberId', requirePermission('smartolt.view'), wrap(async (req, res) => {
  const { rows: [c] } = await pool.query('select enabled, auto_disable from smartolt_config where tenant_id=$1', [req.tenant.id]);
  if (!c?.enabled) return res.json({ enabled: false, onu: null });
  const { rows: [onu] } = await pool.query(
    `select external_id, sn, name, olt_name, board, port, onu_no, onu_type, zone, status, signal_class, signal_dbm::float8 as signal_dbm,
            distance_m::float8 as distance_m, admin_status, disabled_by_us, offline_since, updated_at
       from smartolt_onus where tenant_id=$1 and subscriber_id=$2 limit 1`, [req.tenant.id, req.params.subscriberId]);
  const { rows: [sub] } = await pool.query('select onu_sn from subscribers where tenant_id=$1 and id=$2', [req.tenant.id, req.params.subscriberId]);
  res.json({ enabled: true, autoDisable: c.auto_disable, onu: onu ?? null, savedSerial: sub?.onu_sn ?? null });
}));

app.post('/api/smartolt/onus/:externalId/action', requirePermission('smartolt.manage'), wrap(async (req, res) => {
  const m = await smartolt();
  const action = String(req.body?.action ?? '');
  try {
    await m.onuAction(req.tenant.id, req.params.externalId, action);
  } catch (e) { return soFail(res, e); }
  const { rows: [o] } = await pool.query(
    `select n.sn, s.id as sid, s.account_code from smartolt_onus n left join subscribers s on s.id=n.subscriber_id
      where n.tenant_id=$1 and n.external_id=$2`, [req.tenant.id, req.params.externalId]);
  if (o?.sid) await logActivity(req, o.sid, o.account_code, `ONU ${action}`, o.sn ?? null);
  res.json({ ok: true });
}));

/** Tie an ONU to a client (or, with no subscriberId, cut the tie for good). */
app.post('/api/smartolt/onus/:externalId/link', requirePermission('smartolt.manage'), wrap(async (req, res) => {
  const sid = req.body?.subscriberId || null;
  const { rows: [onu] } = await pool.query('select sn, subscriber_id from smartolt_onus where tenant_id=$1 and external_id=$2', [req.tenant.id, req.params.externalId]);
  if (!onu) return res.status(404).json({ error: 'That ONU is not in the list.' });
  if (sid) {
    const { rowCount } = await pool.query('select 1 from subscribers where tenant_id=$1 and id=$2', [req.tenant.id, sid]);
    if (!rowCount) return res.status(400).json({ error: 'No such client.' });
    // one ONU per client line
    await pool.query('update smartolt_onus set subscriber_id=null where tenant_id=$1 and subscriber_id=$2 and external_id <> $3', [req.tenant.id, sid, req.params.externalId]);
    await pool.query('update smartolt_onus set subscriber_id=$3, link_locked=false where tenant_id=$1 and external_id=$2', [req.tenant.id, req.params.externalId, sid]);
    if (onu.sn) await pool.query('update subscribers set onu_sn=$3 where tenant_id=$1 and id=$2', [req.tenant.id, sid, onu.sn]);
  } else {
    await pool.query('update smartolt_onus set subscriber_id=null, link_locked=true where tenant_id=$1 and external_id=$2', [req.tenant.id, req.params.externalId]);
    if (onu.subscriber_id) await pool.query('update subscribers set onu_sn=null where tenant_id=$1 and id=$2 and lower(onu_sn)=lower($3)', [req.tenant.id, onu.subscriber_id, onu.sn ?? '']);
  }
  res.json({ ok: true });
}));

/** From a client's page: "this client's ONU has serial …". Links now if SmartOLT already lists it, and at every refresh after. */
app.post('/api/smartolt/link-by-serial', requirePermission('smartolt.manage'), wrap(async (req, res) => {
  const sid = req.body?.subscriberId;
  const sn = String(req.body?.sn ?? '').trim();
  const { rows: [sub] } = await pool.query('select id from subscribers where tenant_id=$1 and id=$2', [req.tenant.id, sid]);
  if (!sub) return res.status(404).json({ error: 'No such client.' });
  await pool.query('update subscribers set onu_sn=$3 where tenant_id=$1 and id=$2', [req.tenant.id, sid, sn || null]);
  await pool.query('update smartolt_onus set subscriber_id=null where tenant_id=$1 and subscriber_id=$2', [req.tenant.id, sid]);
  let linked = false;
  if (sn) {
    const { rowCount } = await pool.query(
      'update smartolt_onus set subscriber_id=$2, link_locked=false where tenant_id=$1 and lower(sn)=lower($3)', [req.tenant.id, sid, sn]);
    linked = rowCount > 0;
  }
  res.json({ ok: true, linked });
}));

/** One click: link every unlinked ONU to its client by serial, PPPoE user, account number or name. */
app.post('/api/smartolt/match', requirePermission('smartolt.manage'), wrap(async (req, res) => {
  const m = await smartolt();
  const { rows: [c] } = await pool.query('select last_details_at from smartolt_config where tenant_id=$1 and enabled', [req.tenant.id]);
  if (!c) return res.status(400).json({ error: 'SmartOLT is not connected.' });
  // A fresh list first when ours is stale (it also brings in each ONU's PPPoE login) — SmartOLT limits how often that can be asked.
  let synced = true;
  let syncError = null;
  if (!c.last_details_at || Date.now() - new Date(c.last_details_at) > 10 * 60000) {
    try { await m.syncTenant(req.tenant.id, 'full'); } catch (e) { synced = false; syncError = e.message; }
  }
  const result = await m.matchOnus(req.tenant.id, { loose: true });
  res.json({ ...result, synced, syncError });
}));

app.get('/api/smartolt/unconfigured', requirePermission('smartolt.manage'), wrap(async (req, res) => {
  const m = await smartolt();
  try { res.json(await m.unconfiguredOnus(req.tenant.id)); } catch (e) { soFail(res, e); }
}));

app.get('/api/smartolt/lookup/:what', requirePermission('smartolt.manage'), wrap(async (req, res) => {
  const m = await smartolt();
  try { res.json(await m.lookup(req.tenant.id, req.params.what)); } catch (e) { res.json([]); }
}));

app.get('/api/smartolt/vlans/:oltId', requirePermission('smartolt.manage'), wrap(async (req, res) => {
  const m = await smartolt();
  try { res.json(await m.oltVlans(req.tenant.id, req.params.oltId)); } catch (e) { res.json([]); }
}));

app.get('/api/smartolt/provision/:id', requirePermission('smartolt.manage'), wrap(async (req, res) => {
  const m = await smartolt();
  const j = m.getProvision(req.tenant.id, req.params.id);
  if (!j) return res.status(404).json({ error: 'Nothing to show for that any more.' });
  res.json(j);
}));

/**
 * Authorise an ONU and set it up: the client's PPPoE login and the WiFi name and password go onto the ONU, its VLANs are
 * attached, and the customer is sent a message with the WiFi details once it is done. Authorising itself is answered
 * straight away; the rest carries on in the background and is followed through /provision/:id.
 */
app.post('/api/smartolt/authorize', requirePermission('smartolt.manage'), wrap(async (req, res) => {
  const m = await smartolt();
  const b = req.body ?? {};
  try {
    let sub = null;
    if (b.subscriberId) {
      const { rows: [s] } = await pool.query(
        'select id, name, phone, pppoe_user, pppoe_pass from subscribers where tenant_id=$1 and id=$2', [req.tenant.id, b.subscriberId]);
      if (!s) return res.status(404).json({ error: 'No such client.' });
      sub = s;
    }
    let wifi = null;
    if (String(b.wifiSsid ?? '').trim() || b.wifiPassword) {
      wifi = { ssid: String(b.wifiSsid ?? '').trim(), password: String(b.wifiPassword ?? ''), band5: !!b.wifi5 };
      if (!wifi.ssid || wifi.ssid.length > 32) return res.status(400).json({ error: 'The WiFi name must be 1 to 32 characters.' });
      if (wifi.password.length < 8 || wifi.password.length > 63) return res.status(400).json({ error: 'The WiFi password must be 8 to 63 characters.' });
    }
    const jobId = await m.provisionOnu(req.tenant.id, b, {
      pppoe: b.pushPppoe !== false && sub?.pppoe_user ? { user: sub.pppoe_user, pass: sub.pppoe_pass } : null,
      wifi,
      phone: sub?.phone,
      customerName: sub?.name,
      notify: b.sendSms !== false,
    });
    if (sub && b.sn) {
      await pool.query('update subscribers set onu_sn=$3 where tenant_id=$1 and id=$2', [req.tenant.id, sub.id, String(b.sn).trim()]);
    }
    res.json({ ok: true, jobId });
  } catch (e) { soFail(res, e); }
}));

/** ONUs with a place: their own coordinates, else the client's. */
app.get('/api/smartolt/map', requirePermission('smartolt.view'), wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select n.external_id as id, n.name, n.sn, n.status, n.signal_dbm::float8 as signal_dbm, n.olt_name,
            coalesce(n.lat, s.lat)::float8 as lat, coalesce(n.lng, s.lng)::float8 as lng, s.name as client_name
       from smartolt_onus n left join subscribers s on s.id = n.subscriber_id
      where n.tenant_id=$1 and coalesce(n.lat, s.lat) is not null and coalesce(n.lng, s.lng) is not null limit 5000`, [req.tenant.id]);
  res.json(rows);
}));

/**
 * TR-069 (see tr069.js): customer routers/ONUs that call our own ACS directly, rather than through SmartOLT.
 * Viewing needs tr069.view; changing anything on a device needs tr069.manage.
 */
const tr069 = () => import('./tr069.js');
const tr069Fail = (res, e, code = 502) => res.status(code).json({ error: e.message });

app.get('/api/tr069/devices', requirePermission('tr069.view'), wrap(async (req, res) => {
  const m = await tr069();
  try { res.json(await m.tenantDevices(req.tenant.id)); } catch (e) { tr069Fail(res, e); }
}));

app.get('/api/tr069/unmatched', requirePermission('tr069.manage'), wrap(async (req, res) => {
  const m = await tr069();
  // Only the waiting devices on this ISP's own network (the platform owner: all of them). See tr069.js unmatchedDevices.
  try { res.json(await m.unmatchedDevices(req.tenant.id, { all: !!req.session?.is_super_admin })); } catch (e) { tr069Fail(res, e); }
}));

app.post('/api/tr069/match', requirePermission('tr069.manage'), wrap(async (req, res) => {
  const m = await tr069();
  try { res.json(await m.matchDevices(req.tenant.id)); } catch (e) { tr069Fail(res, e); }
}));

app.post('/api/tr069/devices/:id/link', requirePermission('tr069.manage'), wrap(async (req, res) => {
  const m = await tr069();
  const subscriberId = req.body?.subscriberId;
  if (!subscriberId) return res.status(400).json({ error: 'Choose a client.' });
  try { await m.linkDevice(req.tenant.id, req.params.id, subscriberId); res.json({ ok: true }); } catch (e) { tr069Fail(res, e, 400); }
}));

app.post('/api/tr069/unmatched/:genieacsId/claim', requirePermission('tr069.manage'), wrap(async (req, res) => {
  const m = await tr069();
  const subscriberId = req.body?.subscriberId;
  if (!subscriberId) return res.status(400).json({ error: 'Choose a client.' });
  try { await m.claimUnmatched(req.tenant.id, req.params.genieacsId, subscriberId, { all: !!req.session?.is_super_admin }); res.json({ ok: true }); } catch (e) { tr069Fail(res, e, 400); }
}));

app.delete('/api/tr069/unmatched/:genieacsId', requirePermission('tr069.manage'), wrap(async (req, res) => {
  const m = await tr069();
  try { await m.deleteUnmatched(req.tenant.id, req.params.genieacsId, { all: !!req.session?.is_super_admin }); res.json({ ok: true }); } catch (e) { tr069Fail(res, e, 400); }
}));

app.delete('/api/tr069/devices/:id', requirePermission('tr069.manage'), wrap(async (req, res) => {
  const m = await tr069();
  try { await m.deleteDevice(req.tenant.id, req.params.id); res.json({ ok: true }); } catch (e) { tr069Fail(res, e, 400); }
}));

app.get('/api/tr069/devices/:id/hosts', requirePermission('tr069.view'), wrap(async (req, res) => {
  const m = await tr069();
  try { res.json(await m.connectedHosts(req.tenant.id, req.params.id, { fresh: req.query.fresh === '1' })); } catch (e) { tr069Fail(res, e, 400); }
}));

app.post('/api/tr069/devices/:id/wifi', requirePermission('tr069.manage'), wrap(async (req, res) => {
  const m = await tr069();
  const { ssid, password, band5 } = req.body ?? {};
  if (!String(ssid ?? '').trim() || String(password ?? '').length < 8) {
    return res.status(400).json({ error: 'Give a WiFi name and a password of at least 8 characters.' });
  }
  try { await m.setWifi(req.tenant.id, req.params.id, { ssid: ssid.trim(), password, band5: !!band5 }); res.json({ ok: true }); }
  catch (e) { tr069Fail(res, e, 400); }
}));

app.post('/api/tr069/devices/:id/pppoe', requirePermission('tr069.manage'), wrap(async (req, res) => {
  const m = await tr069();
  const { username, password } = req.body ?? {};
  if (!String(username ?? '').trim()) return res.status(400).json({ error: 'Give the PPPoE username.' });
  try { await m.setPppoe(req.tenant.id, req.params.id, { username: username.trim(), password: password ?? '' }); res.json({ ok: true }); }
  catch (e) { tr069Fail(res, e, 400); }
}));

app.post('/api/tr069/devices/:id/reboot', requirePermission('tr069.manage'), wrap(async (req, res) => {
  const m = await tr069();
  try { await m.reboot(req.tenant.id, req.params.id); res.json({ ok: true }); } catch (e) { tr069Fail(res, e, 400); }
}));

app.post('/api/tr069/devices/:id/factory-reset', requirePermission('tr069.manage'), wrap(async (req, res) => {
  const m = await tr069();
  try { await m.factoryReset(req.tenant.id, req.params.id); res.json({ ok: true }); } catch (e) { tr069Fail(res, e, 400); }
}));

app.post('/api/tr069/devices/:id/refresh', requirePermission('tr069.manage'), wrap(async (req, res) => {
  const m = await tr069();
  try { await m.refresh(req.tenant.id, req.params.id); res.json({ ok: true }); } catch (e) { tr069Fail(res, e, 400); }
}));

/** The serial a client's TR-069 device will match on, the next time the ACS's device list is synced. */
app.put('/api/subscribers/:id/tr069-serial', requirePermission('clients.edit'), wrap(async (req, res) => {
  const serial = String(req.body?.serial ?? '').trim() || null;
  const { rowCount } = await pool.query(
    'update subscribers set tr069_serial=$3 where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id, serial]);
  if (!rowCount) return res.status(404).json({ error: 'No such client.' });
  res.json({ ok: true, serial });
}));

app.get('/api/routers', async (req, res) => {
  const { rows } = await pool.query('select * from routers where tenant_id=$1 order by name', [req.tenant.id]);
  res.json(rows);
});

/** Confirm the router after the OVPN tunnel is up: nickname, NAS secret, API port (default 8728). */
app.post('/api/routers', requireRole('owner'), wrap(async (req, res) => {
  const { name, nasIdentifier, host, secret, apiPort = 8728, role = 'both', wgPeerId, serviceToken } = req.body;

  // Nobody needs to invent this. It is a shared secret between us and one router,
  // it is never typed by a human now that Configure pushes it, and a chosen one
  // is only ever weaker than a random one.
  const { randomPassword } = await import('./secrets.js');
  const nasSecret = String(secret ?? '').trim() || randomPassword(24);

  const { rows: [r] } = await pool.query(
    `insert into routers (tenant_id, name, host, api_port, nas_identifier, role, secret)
     values ($1,$2,$3,$4,$5,$6,$7) returning *`,
    [req.tenant.id, name, host, apiPort, nasIdentifier ?? host, role, nasSecret]);

  // The peer this router's WireGuard/failover onboarding minted, before
  // this row existed to point at — the WireGuard peers list showed
  // "Unassigned" for every onboarded router until this ran, even once its
  // tunnel worked perfectly.
  if (wgPeerId) {
    await pool.query('update wg_peers set router_id=$1 where id=$2 and tenant_id=$3',
      [r.id, wgPeerId, req.tenant.id]);
  }
  // The billing login its onboarding script created, so Configure needs no admin username or password.
  await claimServiceLogin(req.tenant.id, r.id, host, serviceToken).catch(() => false);

  // Every router shares one physical WAN and cannot route another site's
  // expired-pool range — the operator has to set one aside per router anyway
  // — so it may as well already exist rather than depend on remembering to
  // add it before the firewall block does anything. Soft-fails: a tenant who
  // has somehow claimed all sixteen candidate blocks still gets their router.
  // Not offered under Networks — this pool is system-managed, never edited
  // or deleted by hand; ensureExpiredPool below covers a router created
  // before this ran, or whose auto-created pool was ever removed.
  try {
    const cidr = await autoExpiredCidr(req.tenant.id);
    if (cidr) {
      await pool.query(
        `insert into ip_pools (tenant_id, name, cidr, router_id, service, purpose, locked)
         values ($1,$2,$3,$4,'pppoe','expired',true)`,
        [req.tenant.id, `${name} — expired customers`, cidr, r.id]);
    }
  } catch (e) {
    console.warn('auto expired-pool for router', r.id, e.message);
  }

  res.json(r);
}));

/**
 * The next free /20 (4096 addresses) out of a block set aside purely for
 * auto-created expired-customer pools — a tenant's own address plan lives
 * under Networks and is never touched here, so this can never collide with
 * ranges they chose themselves. Sixteen /20s fit in 10.250.0.0/16, which is
 * sixteen routers before a tenant would need to set one up by hand instead.
 */
async function autoExpiredCidr(tenantId) {
  const { rows: existing } = await pool.query('select cidr from ip_pools where tenant_id=$1', [tenantId]);
  const { rows: [t] } = await pool.query('select tunnel_subnet from tenants where id=$1', [tenantId]);
  const { rows: [hs] } = await pool.query(
    'select hotspot_network from hotspot_settings where tenant_id=$1', [tenantId]);
  const { SERVER_IP } = await import('./tunnel.js');

  for (let i = 0; i < 16; i++) {
    const cidr = `10.250.${i * 16}.0/20`;
    if (existing.some((e) => poolsOverlap(e.cidr, cidr))) continue;
    if (tunnelConflict(cidr, t?.tunnel_subnet, SERVER_IP)) continue;
    if (hs?.hotspot_network && poolsOverlap(hs.hotspot_network, cidr)) continue;
    return cidr;
  }
  return null;   // every candidate block taken — an operator has to set one up by hand
}

/**
 * A router that predates auto-provisioning (or whose auto-created pool was
 * ever removed) has no expired-customers range to block — this backfills
 * one the next time Configure runs, the same shape POST /api/routers already
 * does for a brand-new router, so "return the expired pool" reaches routers
 * that already existed rather than only new ones.
 */
async function ensureExpiredPool(tenantId, routerId, routerName) {
  const { rows: [existing] } = await pool.query(
    `select cidr from ip_pools
      where tenant_id=$1 and service='pppoe' and purpose='expired'
        and (router_id = $2 or router_id is null)
      order by (router_id = $2) desc nulls last
      limit 1`, [tenantId, routerId]);
  if (existing) return existing;

  const cidr = await autoExpiredCidr(tenantId);
  if (!cidr) return null;
  const { rows: [created] } = await pool.query(
    `insert into ip_pools (tenant_id, name, cidr, router_id, service, purpose, locked)
     values ($1,$2,$3,$4,'pppoe','expired',true) returning cidr`,
    [tenantId, `${routerName} — expired customers`, cidr, routerId]);
  return created;
}

/**
 * Revoke a tunnel credential.
 *
 * Minting an OVPN script and never finishing onboarding leaves a credential that
 * nothing else can remove — deleting a router only clears the one matching its
 * address, and these have no router. They also hold an address out of the
 * tenant's /24 until they go.
 */
app.delete('/api/ovpn-clients/:id', wrap(async (req, res) => {
  const { rows: [c] } = await pool.query(
    'delete from ovpn_clients where id=$1 and tenant_id=$2 returning username, assigned_ip',
    [req.params.id, req.tenant.id]);
  if (!c) return res.status(404).json({ error: 'No such tunnel credential' });
  res.json({ ok: true, freed: c.assigned_ip, username: c.username });
}));

/**
 * Prove the CoA path works before trusting it with a paying customer.
 *
 * CoA fails silently in production: auth and accounting leave a trail, but a CoA
 * that never lands only means speed changes wait for the next reconnect.
 *
 * The test targets a *live session* when there is one. It used to invent a
 * username instead, on the assumption that a NAK would come back and prove the
 * round trip — but RouterOS ignores a CoA for a session it does not have, with no
 * reply at all. So on a router with nobody connected the test reported "no
 * answer" no matter how correct the setup was, which sent operators hunting for
 * a fault that did not exist.
 */
app.post('/api/routers/:id/test-coa', requirePermission('routers.configure'), wrap(async (req, res) => {
  const { rows: [r] } = await pool.query(
    'select * from routers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!r) return res.status(404).json({ error: 'No such router' });

  const coaClient = await import('./coa.js');
  const host = String(r.host).split('/')[0];

  // A session actually on this NAS right now.
  const { rows: [live] } = await pool.query(
    `select a.username, a.acctsessionid,
            (select value from radreply
              where username = a.username and attribute = 'Mikrotik-Rate-Limit'
              limit 1) as rate
       from radacct a
      where host(a.nasipaddress) = $1 and a.acctstoptime is null
      order by a.acctstarttime desc limit 1`,
    [host]);

  const username = req.body?.username?.trim() || live?.username;
  if (!username) {
    // Say so plainly instead of sending a packet that cannot be answered.
    await pool.query('update routers set coa_last_at = now() where id = $1', [r.id]);
    return res.json({
      ok: false,
      reachable: null,
      inconclusive: true,
      detail: 'Nobody is connected through this router, so there is no session to change. '
        + 'RouterOS ignores a Change-of-Authorization for a session it does not have — it does not '
        + 'refuse it, it simply never replies — so this cannot be tested until a subscriber connects. '
        + 'Come back once someone is online.',
    });
  }

  // Re-send the rate they already have: a real CoA that proves the path without
  // changing anyone's speed as a side effect of pressing a test button.
  const rate = req.body?.rate?.trim() || live?.rate || '1024k/1024k';

  const result = await coaClient.send({
    host: r.host, secret: r.secret, username, rate,
    sessionId: live?.acctsessionid, timeoutMs: 2000, retries: 1,
  });

  // A NAK still proves the round trip: the router answered and agreed on the secret.
  const reachable = result.ok || result.code === coaClient.codes.COA_NAK;

  await pool.query(
    `update routers set coa_last_at = now(), coa_last_ok = $2, coa_last_error = $3 where id = $1`,
    [r.id, reachable, reachable ? null : String(result.error ?? '').slice(0, 300)]);
  res.json({
    ok: result.ok,
    reachable,
    username,
    detail: result.ok
      ? `Router accepted a live change for ${username} (CoA-ACK).`
      : reachable
        ? 'Router answered and the shared secret matches, but rejected the change. The CoA path itself works.'
        : `${result.error}. Check "/radius incoming print" shows accept=yes, and that the secret in "/radius print detail" matches this router's.`,
  });
}));

/**
 * Free addresses a subscriber on this router could be given.
 *
 * Any prefix length, not just /24: the offsets come from inet arithmetic on the
 * pool's own cidr, so a /22 or /16 enumerates correctly instead of quietly
 * assuming 254 hosts. Capped, because a /16 is 65k addresses and nobody picks
 * from that in a dropdown.
 *
 * Network and broadcast are skipped, and anything already assigned is left out.
 */
app.put('/api/ip-pools/:id', wrap(async (req, res) => {
  const { name, cidr, routerId, service, purpose } = req.body ?? {};
  if (purpose !== undefined && !['normal', 'mgmt'].includes(purpose)) {
    return res.status(400).json({ error: 'purpose must be normal or radio' });
  }

  const { rows: [existing] } = await pool.query(
    'select locked, router_id, service from ip_pools where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!existing) return res.status(404).json({ error: 'No such pool' });
  // Unassigning a locked pool's router is how the "can't be deleted" guard
  // gets sidestepped — set it, unset it, then delete an unlocked orphan. The
  // router_id itself simply cannot move for a locked pool; everything else
  // about it (name, range) is still editable.
  const routerIdInput = existing.locked ? undefined : routerId;

  const { rows: [p] } = await pool.query(
    `update ip_pools set
       name      = coalesce(nullif($3,''), name),
       cidr      = coalesce(nullif($4,'')::cidr, cidr),
       -- '' clears the assignment; absent leaves it alone.
       router_id = case when $5::text is null then router_id
                        when $5 = '' then null else $5::uuid end,
       service   = coalesce(nullif($6,''), service),
       purpose   = coalesce(nullif($7,''), purpose),
       connection_type = case when $8::text is null then connection_type when $8 = '' then null else $8 end,
       iface     = case when $9::text is null then iface when $9 = '' then null else $9 end
     where id=$1 and tenant_id=$2 returning *`,
    [req.params.id, req.tenant.id, name ?? '', cidr ?? '',
     routerIdInput === undefined ? null : String(routerIdInput), service ?? '', purpose ?? '',
     ['fibre', 'wireless', ''].includes(req.body?.connectionType) ? req.body.connectionType : null,
     req.body?.iface === undefined ? null : String(req.body.iface).trim().slice(0, 40)]);

  // Either end of a changed assignment needs the router it now applies (or
  // no longer applies) to told, not just the pool's own new router_id.
  if (p.purpose === 'mgmt' && p.router_id) {
    pushRadioPools(req.tenant.id, p.router_id);
  } else if (existing.service === 'pppoe' || p.service === 'pppoe') {
    const targets = new Set();
    if (p.service === 'pppoe') { if (p.router_id) targets.add(p.router_id); else targets.add(null); }
    if (existing.service === 'pppoe' && existing.router_id !== p.router_id) {
      if (existing.router_id) targets.add(existing.router_id); else targets.add(null);
    }
    for (const routerId of targets) {
      if (routerId) repushPppoePool(req.tenant.id, routerId);
      else repushPppoePoolToFallbackRouters(req.tenant.id);
    }
  }
  res.json(p);
}));

/**
 * Remove a pool.
 *
 * Refuses while subscribers hold addresses inside it: those are live customers,
 * and deleting the range they came from leaves nothing to reconcile against when
 * working out which addresses are free.
 */
app.delete('/api/ip-pools/:id', wrap(async (req, res) => {
  const { rows: [p] } = await pool.query(
    'select * from ip_pools where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!p) return res.status(404).json({ error: 'No such pool' });

  if (p.locked && p.router_id) {
    return res.status(409).json({
      error: 'This pool was created automatically for its router and can\'t be deleted directly. '
        + 'Delete the router (or unassign it there) to free this pool up.',
    });
  }

  const holdCol = p.purpose === 'mgmt' ? 'mgmt_ip' : 'static_ip';
  const { rows: [{ count }] } = await pool.query(
    `select count(*)::int from subscribers
      where tenant_id=$1 and ${holdCol} is not null and ${holdCol} << $2::cidr`,
    [req.tenant.id, p.cidr]);
  if (count > 0)
    return res.status(409).json({
      error: count === 1
        ? '1 client holds an address in this pool. Move them before deleting it.'
        : `${count} clients hold addresses in this pool. Move them before deleting it.`,
    });

  await pool.query('delete from ip_pools where id=$1 and tenant_id=$2', [p.id, req.tenant.id]);
  res.json({ ok: true, freed: p.cidr });
}));

/** Addresses in one pool and who holds them, for the pool detail view. */
app.get('/api/ip-pools/:id/usage', wrap(async (req, res) => {
  const { rows: [p] } = await pool.query(
    'select * from ip_pools where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!p) return res.status(404).json({ error: 'No such pool' });

  const useCol = p.purpose === 'mgmt' ? 'mgmt_ip' : 'static_ip';
  const { rows: taken } = await pool.query(
    `select host(${useCol}) as ip, name, account_code, status
       from subscribers
      where tenant_id=$1 and ${useCol} is not null and ${useCol} << $2::cidr
      order by ${useCol}`, [req.tenant.id, p.cidr]);

  const { rows: [size] } = await pool.query(
    'select (broadcast($1::cidr) - network($1::cidr) - 1)::bigint as hosts', [p.cidr]);

  res.json({
    pool: p,
    hosts: Number(size.hosts),
    used: taken.length,
    free: Math.max(0, Number(size.hosts) - taken.length),
    taken,
  });
}));

app.get('/api/routers/:id/free-ips', wrap(async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 300, 1000);
  const { rows } = await pool.query(`
    with pools as (
      -- Not the expired-customers pool: that range exists to be firewalled
      -- off, not offered as a normal client's assigned address.
      select cidr from ip_pools
       where tenant_id = $1
         and (router_id = $2 or router_id is null)
         and service = 'pppoe'
         and purpose = $4
         and ($4 = 'mgmt'
              or ($5::text is null and (connection_type is null or not exists (
                    select 1 from ip_pools w where w.tenant_id = $1 and w.purpose = 'normal' and w.service = 'pppoe'
                       and w.connection_type is null and (w.router_id = $2 or w.router_id is null))))
              or ($5::text is not null and (connection_type = $5 or (connection_type is null and not exists (
                    select 1 from ip_pools w where w.tenant_id = $1 and w.purpose = 'normal' and w.service = 'pppoe'
                       and w.connection_type = $5 and (w.router_id = $2 or w.router_id is null))))))
    )
    select host(network(p.cidr) + i) as ip, text(p.cidr) as pool
      from pools p,
           lateral generate_series(
             1,
             greatest(least(broadcast(p.cidr) - network(p.cidr) - 1, $3::bigint), 0)
           ) as i
     where not exists (
       -- host() on both sides: inet equality compares the prefix length as well,
       -- so a stored 10.44.0.1/32 never matches a generated 10.44.0.1/22 and
       -- every taken address was being offered again.
       select 1 from subscribers s
        where s.tenant_id = $1 and host(case when $4 = 'mgmt' then s.mgmt_ip else s.static_ip end) = host(network(p.cidr) + i))
     order by 1
     limit $3`, [req.tenant.id, req.params.id, limit, req.query.kind === 'mgmt' ? 'mgmt' : 'normal',
       ['fibre', 'wireless'].includes(req.query.conn) ? req.query.conn : null]);

  res.json({ addresses: rows.map((r) => r.ip), pools: [...new Set(rows.map((r) => r.pool))] });
}));

/**
 * Never returns the expired-customers pool — it's auto-created and pushed
 * by Configure, not something an operator sets up or edits, and showing it
 * next to the ranges they actually manage only invited someone to rename,
 * narrow, or delete the one thing quietly doing the firewall block.
 */
app.get('/api/ip-pools', async (req, res) => {
  const { rows } = await pool.query(
    `select p.*, r.name as router_name,
       case when p.purpose = 'mgmt'
            then (select count(*) from subscribers s where s.tenant_id=p.tenant_id and s.mgmt_ip is not null and s.mgmt_ip <<= p.cidr)
            else (select count(*) from subscribers s where s.router_id=p.router_id) end used
     from ip_pools p left join routers r on r.id=p.router_id
     where p.tenant_id=$1 and p.purpose != 'expired'`, [req.tenant.id]);
  res.json(rows);
});
/**
 * Two pools must never overlap.
 *
 * PPPoE addresses are allocated here and hotspot addresses by the router's own
 * DHCP. If the ranges intersect, both can hand the same address to different
 * customers, and the symptom is intermittent: two people work fine until they
 * are online at once, then neither does. Nothing in either subsystem can detect
 * that afterwards, so it is refused at the point of creation.
 */
function poolsOverlap(a, b) {
  const parse = (cidr) => {
    const [base, bits] = String(cidr).split('/');
    const o = String(base).split('.').map(Number);
    if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const width = Number(bits);
    if (!Number.isInteger(width) || width < 0 || width > 32) return null;
    const int = ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
    const mask = width === 0 ? 0 : (0xffffffff << (32 - width)) >>> 0;
    const net = (int & mask) >>> 0;
    return { net, bcast: (net | (~mask >>> 0)) >>> 0 };
  };
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return false;
  return x.net <= y.bcast && y.net <= x.bcast;
}

/**
 * A range that would swallow the management tunnel.
 *
 * Every one of these ranges ends up as an address on a bridge, and an address
 * on a bridge creates a connected route. If that route covers the router's own
 * tunnel address or this server's, it beats the tunnel's own route: the router
 * stops being able to reach us the instant the push lands, and no later push
 * can undo it because there is nothing left to push through. Recovering it
 * means someone standing in front of the router.
 *
 * Worth refusing outright rather than warning about. The operator loses a
 * range they can trivially change; the alternative is a site off the air and a
 * drive out to it.
 */
function tunnelConflict(cidr, tunnelSubnet, serverIp) {
  if (!cidr) return null;
  if (tunnelSubnet && poolsOverlap(cidr, tunnelSubnet)) {
    return `${cidr} covers the management tunnel (${tunnelSubnet}). Putting that address on a `
      + 'router would cut its connection to this server, and it could only be fixed on site. '
      + 'Pick a range outside the tunnel.';
  }
  if (serverIp && poolsOverlap(cidr, `${serverIp}/32`)) {
    return `${cidr} covers this server's own tunnel address (${serverIp}). A router given that `
      + 'range would lose contact with us and could only be fixed on site.';
  }
  return null;
}

/** Same cidr->{gateway,range} arithmetic the full Configure push uses (server.js's autoconfig route). */
function poolFromCidr(cidr) {
  if (!cidr) return null;
  const [base, bits] = String(cidr).split('/');
  const o = base.split('.').map(Number);
  const toInt = (a) => ((a[0] << 24) | (a[1] << 16) | (a[2] << 8) | a[3]) >>> 0;
  const toStr = (n) => [24, 16, 8, 0].map((sh) => (n >>> sh) & 255).join('.');
  const mask = (0xffffffff << (32 - Number(bits))) >>> 0;
  const net = (toInt(o) & mask) >>> 0;
  const broadcast = (net | (~mask >>> 0)) >>> 0;
  if (broadcast - net < 3) return null;
  return { gateway: toStr(net + 1), range: `${toStr(net + 2)}-${toStr(broadcast - 1)}` };
}

/**
 * Re-apply just the PPPoE pool/gateway/NAT to a router when the Networks IP
 * Pool feeding it changes — so a corrected range takes effect immediately
 * instead of only at the next manual Configure, and a subscriber's address
 * (framedAddress in radius.js, which trusts routers.pppoe_pool) stops being
 * silently rejected and reassigned against a range the router was never
 * actually told about.
 *
 * Only the addressing steps, not a full Configure (bridge, RADIUS, hotspot,
 * DNS proxy, walled garden, login page) — those have nothing to do with a
 * pool range changing. Skips a router with no stored service account
 * (never Configured — nothing to push to yet) or one whose PPPoE server was
 * never set up, rather than starting one from scratch unattended.
 */
/** Apply a router's radio-management pools (reachable, no internet). Best effort; the Configure push does the same. */
async function pushRadioPools(tenantId, routerId) {
  let conn;
  const ros = await import('./routeros.js');
  try {
    const { rows: pools } = await pool.query(
      "select cidr, iface from ip_pools where tenant_id=$1 and router_id=$2 and purpose='mgmt'", [tenantId, routerId]);
    if (!pools.length) return;
    const { rows: [r] } = await pool.query(
      'select id, host, api_port, service_user, service_password_enc from routers where id=$1 and tenant_id=$2 and service_user is not null',
      [routerId, tenantId]);
    if (!r) return;
    const secrets = await import('./secrets.js');
    conn = await ros.connect({ host: String(r.host).split('/')[0], port: r.api_port ?? 8728, user: r.service_user, password: secrets.decrypt(r.service_password_enc), timeoutSec: 15 });
    for (const p of pools) await ros.applyRadioPool(conn, { cidr: p.cidr, iface: p.iface });
    console.log('radio pools applied on router', routerId);
  } catch (e) {
    console.error('radio pool push', routerId, '→ failed:', e.message);
  } finally {
    if (conn) { try { ros.close(conn); } catch { /* already gone */ } }
  }
}

async function repushPppoePool(tenantId, routerId) {
  let conn;
  try {
    const { rows: [r] } = await pool.query(
      `select id, host, secret, api_port, service_user, service_password_enc from routers
        where id=$1 and tenant_id=$2 and service_user is not null`, [routerId, tenantId]);
    if (!r) return;

    // purpose='normal': same fix as the manual Configure route above — a
    // router with both a subscriber pool and an ensureExpiredPool
    // walled-garden range for 'pppoe' had no way to tell them apart here,
    // and LIMIT 1 with no purpose filter could pick either arbitrarily.
    const { rows: [confPool] } = await pool.query(
      `select cidr from ip_pools where tenant_id=$1 and router_id=$2 and service='pppoe' and purpose='normal' order by (connection_type is null) desc limit 1`,
      [tenantId, routerId]);

    const { rows: [t] } = await pool.query('select tunnel_subnet from tenants where id=$1', [tenantId]);
    const { SERVER_IP } = await import('./tunnel.js');
    const unsafe = tunnelConflict(confPool?.cidr, t?.tunnel_subnet, SERVER_IP);
    if (unsafe) { console.error('auto-repush pppoe pool', routerId, '→ refused:', unsafe); return; }

    const ros = await import('./routeros.js');
    const secrets = await import('./secrets.js');
    const password = secrets.decrypt(r.service_password_enc);
    conn = await ros.connect({
      host: String(r.host).split('/')[0], port: r.api_port ?? 8728,
      user: r.service_user, password, timeoutSec: 15,
    });

    // No PPPoE server on this router yet means it has never been through the
    // full Configure — same "nothing to push to yet" reasoning as the
    // missing-service-account check above, just discovered a step later.
    const existing = (await conn.write('/interface/pppoe-server/server/print', []))[0];
    if (!existing) { console.warn('auto-repush pppoe pool', routerId, '→ skipped: no PPPoE server configured yet'); return; }

    const chosen = poolFromCidr(confPool?.cidr);
    await ros.applyPppoeServer(conn, {
      bridge: existing.interface, gateway: chosen?.gateway ?? null, natSubnet: confPool?.cidr ?? null,
    });
    await pool.query('update routers set pppoe_pool=$2 where id=$1', [routerId, confPool?.cidr ?? null]);
    console.log('auto-repush pppoe pool', routerId, '→ ok:', confPool?.cidr ?? '(cleared)');

    // Narrowing (or moving) the range does not relocate anyone already
    // holding an address outside it — the Networks screen says so, but
    // saying so is not the same as anyone actually going and fixing them.
    // Left alone, those subscribers keep the stale radreply.Framed-IP-
    // Address forever: FreeRADIUS just answers with whatever's already on
    // file, it never recomputes on its own, so nothing looks wrong here
    // until the customer's router logs "could not determine remote
    // address" on their next reconnect and support has no idea why. Catch
    // it right here instead: reassign each of them from the new pool and
    // force the redial that makes it stick, the same fix an operator would
    // otherwise have to find and apply by hand, one ticket at a time.
    if (confPool?.cidr) {
      const { rows: affected } = await pool.query(
        `select s.id, s.pppoe_user from subscribers s
          where s.tenant_id=$1 and s.router_id=$2 and s.static_ip is not null
            and not (s.static_ip <<= $3::cidr)
            and not exists (select 1 from ip_pools np where np.tenant_id=$1 and np.purpose='normal' and np.service='pppoe'
                              and (np.router_id=$2 or np.router_id is null) and s.static_ip <<= np.cidr)`,
        [tenantId, routerId, confPool.cidr]);
      if (affected.length) {
        const radius = await import('./radius.js');
        const { withTenant } = await import('./db.js');
        for (const s of affected) {
          try {
            await withTenant(tenantId, (c) => radius.syncSubscriberCredentials(c, tenantId, s.id));
            if (s.pppoe_user) await radius.disconnectSubscriberSession(pool, r.host, r.secret, s.pppoe_user);
          } catch (e) {
            console.error('auto-repush pppoe pool', routerId, '→ resync failed for', s.id, ':', e.message);
          }
        }
        console.log('auto-repush pppoe pool', routerId, `→ resynced ${affected.length} subscriber(s) outside the new range`);
      }
    }
  } catch (e) {
    console.error('auto-repush pppoe pool', routerId, '→ failed:', e.message);
  } finally {
    if (conn) { const ros = await import('./routeros.js'); try { ros.close(conn); } catch { /* already gone */ } }
  }
}

/**
 * Every PPPoE-capable, already-Configured router that has no pool of its
 * own for this service — the same "or router_id is null" fallback the
 * Configure push itself uses (see poolFor in radius.js and the query this
 * mirrors above) — so a change to the tenant-wide default pool reaches
 * every router actually relying on it, not just one.
 */
async function repushPppoePoolToFallbackRouters(tenantId) {
  const { rows: routers } = await pool.query(
    `select r.id from routers r
      where r.tenant_id=$1 and r.role in ('pppoe','both') and r.service_user is not null
        and not exists (
          select 1 from ip_pools p where p.tenant_id=$1 and p.router_id=r.id and p.service='pppoe')`,
    [tenantId]);
  for (const r of routers) await repushPppoePool(tenantId, r.id);
}

app.post('/api/ip-pools', wrap(async (req, res) => {
  const { name, cidr, routerId, service = 'pppoe', purpose = 'normal' } = req.body;
  if (!name || !cidr) return res.status(400).json({ error: 'A pool needs a name and a range' });
  if (!['normal', 'mgmt'].includes(purpose)) return res.status(400).json({ error: 'purpose must be normal or radio' });
  if (purpose === 'mgmt' && !routerId) return res.status(400).json({ error: 'A device-management pool belongs to one router: pick it.' });
  const connectionType = purpose === 'normal' && ['fibre', 'wireless'].includes(req.body.connectionType) ? req.body.connectionType : null;
  const iface = purpose === 'mgmt' ? (String(req.body.iface ?? '').trim().slice(0, 40) || null) : null;

  const { rows: existing } = await pool.query(
    'select name, cidr, service from ip_pools where tenant_id=$1', [req.tenant.id]);

  const clash = existing.find((e) => poolsOverlap(e.cidr, cidr));
  if (clash) {
    return res.status(409).json({
      error: `${cidr} overlaps "${clash.name}" (${clash.cidr}, ${clash.service}). `
        + 'PPPoE and hotspot must use separate ranges, or the same address can be given '
        + 'to two customers.',
    });
  }

  // And against the tunnel, which is not a pool at all but is the one range
  // that must never appear on a router's bridge.
  {
    const { SERVER_IP } = await import('./tunnel.js');
    const { rows: [t] } = await pool.query(
      'select tunnel_subnet from tenants where id=$1', [req.tenant.id]);
    const clashes = tunnelConflict(cidr, t?.tunnel_subnet, SERVER_IP);
    if (clashes) return res.status(409).json({ error: clashes });
  }

  // Also against the hotspot LAN, which is not an ip_pools row but is handed
  // out by the router's DHCP all the same.
  const { rows: [hs] } = await pool.query(
    'select hotspot_network from hotspot_settings where tenant_id=$1', [req.tenant.id]);
  if (service === 'pppoe' && hs?.hotspot_network && poolsOverlap(hs.hotspot_network, cidr)) {
    return res.status(409).json({
      error: `${cidr} overlaps the hotspot LAN (${hs.hotspot_network}). `
        + 'Change one of them so PPPoE and hotspot addresses cannot collide.',
    });
  }

  const { rows: [p] } = await pool.query(
    'insert into ip_pools (tenant_id, name, cidr, router_id, service, purpose, connection_type, iface) values ($1,$2,$3,$4,$5,$6,$7,$8) returning *',
    [req.tenant.id, name, cidr, routerId ?? null, service, purpose, connectionType, iface]);

  if (purpose === 'mgmt') {
    pushRadioPools(req.tenant.id, routerId);
  } else if (service === 'pppoe') {
    if (routerId) repushPppoePool(req.tenant.id, routerId);
    else repushPppoePoolToFallbackRouters(req.tenant.id);
  }
  res.json(p);
}));

// ══════════════════════════════════════════════════════════════════════════
// Everything below backs a screen in the admin UI. The original design shipped
// the routes above; these were added when the remaining screens were wired up.
// ══════════════════════════════════════════════════════════════════════════

// ── subscribers (Clients screen) ──────────────────
/**
 * Mint credentials for a new client: a free 5-digit account number and a 7-digit
 * password.
 *
 * Digits only, because both get read down a phone line and typed into a router
 * by people who are not looking at a screen. "Is that a lowercase L or a one?"
 * costs a support call every time.
 *
 * The account number is allocated here rather than in the browser because it has
 * to be unique within the tenant, and only the database knows what is taken.
 */
const digits = (n) => {
  const lo = 10 ** (n - 1);
  return String(lo + crypto.randomInt(0, 9 * lo));
};

/**
 * A free 5-digit account number, allocated once here so the uniqueness check
 * and the shape of the number are never duplicated — or skipped — anywhere
 * else that needs one.
 */
/**
 * Whether `code` is already taken — scoped to just this tenant normally, but
 * widened to every platform-collect-enabled tenant when `crossTenant` is set.
 *
 * Only a platform-collected tenant needs the wider check: those are the only
 * ones sharing the platform owner's own paybill, where a customer dialing it
 * directly types a bare, unprefixed account number — /webhooks/daraja/confirm
 * disambiguates that by searching for a unique match across every
 * platform-collected tenant, and two tenants issuing the same account code
 * to different customers is exactly the collision that search cannot resolve
 * (it lands unmatched instead of being applied to either customer). A tenant
 * that never turns platform-collect on has no such paybill to share and
 * keeps the narrower, per-tenant-only check it always had.
 */
async function accountCodeTaken(tenantId, code, crossTenant) {
  if (crossTenant) {
    const { rowCount } = await pool.query(
      `select 1 from subscribers s join tenants t on t.id = s.tenant_id
        where t.platform_collect_enabled and upper(s.account_code) = upper($1)`,
      [code]);
    return rowCount > 0;
  }
  const { rowCount } = await pool.query(
    'select 1 from subscribers where tenant_id=$1 and upper(account_code)=upper($2)', [tenantId, code]);
  return rowCount > 0;
}

/**
 * The tenant's own account number pattern (Settings → Preferences), or null
 * when it is off — the default, which keeps random 5-digit numbers.
 */
function cleanAccountFormat(f) {
  const prefix = String(f?.prefix ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  const start = Math.max(0, Math.min(99999999, Math.floor(Number(f?.start) || 0)));
  const digits = Math.min(8, Math.max(1, Math.floor(Number(f?.digits) || 3)));
  return { enabled: !!f?.enabled, prefix, start, digits };
}
async function accountFormatFor(tenantId) {
  const { rows: [t] } = await pool.query('select account_format from tenants where id=$1', [tenantId]);
  return t?.account_format ? cleanAccountFormat(t.account_format) : { enabled: false, prefix: '', start: 1, digits: 3 };
}
/**
 * The lowest free number in the pattern, from the start number up: a gap left
 * by a deleted client (CDN1…CDN250 with CDN7 missing gives CDN7) is filled
 * before the sequence grows. Compared by number, so CDN007 and CDN7 count as
 * the same. A number whose wallet still holds money is not reused, or the new
 * client would inherit someone else's balance.
 */
async function nextPatternedCode(tenantId, fmt, crossTenant) {
  const re = `^${fmt.prefix}([0-9]+)$`;
  const { rows } = await pool.query(
    `select substring(upper(account_code) from $2)::bigint as n from subscribers where tenant_id=$1 and upper(account_code) ~ $2
     union
     select substring(upper(account_code) from $2)::bigint from account_wallets where tenant_id=$1 and balance <> 0 and upper(account_code) ~ $2`,
    [tenantId, re]);
  const used = new Set(rows.map((r) => Number(r.n)));
  let n = fmt.start;
  // Only numbers not already in use count as tries, so a long sequence never runs out.
  for (let tries = 0; tries < 200; n++) {
    if (used.has(n)) continue;
    tries++;
    const code = `${fmt.prefix}${String(n).padStart(fmt.digits, '0')}`;
    if (code.length > 12) return null;
    if (!(await accountCodeTaken(tenantId, code, crossTenant))) return code;
  }
  return null;
}

async function allocateAccountCode(tenantId, crossTenant = false) {
  const fmt = await accountFormatFor(tenantId).catch(() => null);
  if (fmt?.enabled) {
    const code = await nextPatternedCode(tenantId, fmt, crossTenant);
    if (code) return code;
    // Pattern exhausted (too long): fall back to a random number rather than fail.
  }
  for (let attempt = 0; attempt < 40; attempt++) {
    const candidate = digits(5);
    if (!(await accountCodeTaken(tenantId, candidate, crossTenant))) return candidate;
  }
  // 90,000 possibilities: only a tenant with most of them already in use gets
  // here, and returning a duplicate would fail on insert anyway.
  return null;
}

app.get('/api/settings/account-format', requirePermission('settings.view'), wrap(async (req, res) => {
  const fmt = await accountFormatFor(req.tenant.id);
  const next = fmt.enabled ? await nextPatternedCode(req.tenant.id, fmt, req.tenant.platform_collect_enabled) : null;
  res.json({ ...fmt, savedEnabled: fmt.enabled, next });
}));

app.put('/api/settings/account-format', requirePermission('settings.edit'), wrap(async (req, res) => {
  const fmt = cleanAccountFormat(req.body ?? {});
  if (fmt.enabled) {
    const len = fmt.prefix.length + fmt.digits;
    if (len < 4) return res.status(400).json({ error: fmt.prefix ? 'Too short: prefix and digits together must make at least 4 characters.' : 'Type a prefix such as CDN, or use at least 4 digits.' });
    if (len > 12) return res.status(400).json({ error: 'Too long: prefix and digits together must make at most 12 characters.' });
    if (!fmt.prefix && fmt.digits >= 10) return res.status(400).json({ error: 'Without a prefix, use at most 9 digits so it cannot look like a phone number.' });
    if (['SMSCREDIT', 'HOTSPOT', 'JOIN'].some((r) => fmt.prefix.startsWith(r))) return res.status(400).json({ error: 'That prefix is reserved for the system — choose another.' });
  }
  await pool.query('update tenants set account_format=$2 where id=$1', [req.tenant.id, JSON.stringify(fmt)]);
  const next = fmt.enabled ? await nextPatternedCode(req.tenant.id, fmt, req.tenant.platform_collect_enabled) : null;
  res.json({ ...fmt, savedEnabled: fmt.enabled, next });
}));

app.get('/api/subscribers/new-credentials', requirePermission('clients.view'), wrap(async (req, res) => {
  const account = await allocateAccountCode(req.tenant.id, req.tenant.platform_collect_enabled);
  if (!account) return res.status(409).json({ error: 'Could not find a free 5-digit account number.' });
  res.json({ account, password: digits(7) });
}));

/**
 * A coordinate, or null.
 *
 * The Add client form ships with a default latitude and longitude filled in, so
 * a blank string and an out-of-range number both arrive routinely. Storing
 * either would put pins in the sea; null means "we do not know", which is
 * honest and shows nothing on the map.
 */
function coord(value, limit) {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && Math.abs(n) <= limit ? n : null;
}

/**
 * A row in the Activity log tab. Best-effort and fire-and-forget — a client
 * mutation succeeding is what matters; failing to record that it happened is
 * not worth failing the request over.
 */
async function logActivity(req, subscriberId, accountCode, action, detail = null) {
  try {
    await pool.query(
      `insert into activity_log (tenant_id, subscriber_id, account_code, actor, action, detail)
       values ($1,$2,$3,$4,$5,$6)`,
      [req.tenant.id, subscriberId, accountCode, req.session?.name ?? 'system', action, detail]);
  } catch (e) { console.error('logActivity', e.message); }
}

app.post('/api/subscribers', requirePermission('clients.create'), wrap(async (req, res) => {
  const { accountCode, name, phone, phoneAlt, service = 'pppoe', planId, routerId,
          pppoeUser, pppoePass, staticIp, autopay, location, lat, lng, lineLabel, referredBy,
          email, category, identification, billingType, leadId } = req.body;
  if (!name || !phone) return res.status(400).json({ error: 'name and phone are required' });
  // KopoKopo is hotspot-only by policy everywhere else in this codebase
  // (kopokopo_hotspot_only db constraint, till-based flow, settings screen's
  // own note) — autopay is a separate column that constraint can't reach.
  if (autopay === 'kopokopo') {
    return res.status(400).json({ error: 'KopoKopo cannot be used for autopay — it is hotspot-only.' });
  }
  // Same shape the edit route already enforces (PUT /api/subscribers/:id,
  // further down) — letters allowed alongside digits, since a hand-typed
  // username may already match an existing router scheme or a customer's
  // own choice, not only the digits-only auto-generated default. Checked
  // here too so creation cannot produce a pppoe_user that a later edit
  // would then reject as invalid.
  if (pppoeUser != null && String(pppoeUser).trim() !== ''
      && !/^[A-Za-z0-9]{2,12}$/.test(String(pppoeUser))) {
    return res.status(400).json({ error: 'PPPoE username must be 2-12 letters/digits' });
  }
  if (pppoePass != null && String(pppoePass).trim() !== ''
      && !/^[A-Za-z0-9]{2,12}$/.test(String(pppoePass))) {
    return res.status(400).json({ error: 'PPPoE password must be 2-12 letters/digits' });
  }

  /**
   * Catch the same customer being added twice.
   *
   * A number may legitimately hold several lines — a household taking a second
   * connection, a business with two sites — so this is a warning with a way
   * past it rather than a prohibition. Refusing outright makes a real case
   * impossible; allowing it silently is how a customer pays one account while
   * the other quietly expires.
   */
  const label = String(lineLabel ?? '').trim() || null;

  /**
   * Fell back to the phone number once, silently, whenever the operator
   * saved without pressing Generate — the account number field has no
   * required attribute, and its placeholder text looks identical to a real
   * value at a glance. That put a 10-digit phone number where the paybill
   * account is meant to be a short code, and everything downstream that
   * assumes that shape — the similarity match in payments/apply.js (plain
   * trigram similarity(), which works fine on letters too — nothing there
   * actually required digits-only), the account-collision reasoning in
   * schema.sql — was built on an invariant the API never actually enforced.
   *
   * Letters are allowed here (account_code is just `text`, no schema
   * constraint ever required digits), and it's checked for account-number
   * *shape* rather than a plain length range: an all-digit string 10 or
   * longer is what an M-Pesa/Safaricom number looks like (07XXXXXXXX,
   * 2547XXXXXXXX) and is rejected outright regardless of length, so a
   * longer alphanumeric code can never reopen the exact bug this guarded
   * against. A syntactically valid submission is trusted otherwise (an
   * operator correcting or choosing their own number is not this bug);
   * anything else, including no value at all, gets a real allocated code
   * instead of the raw phone number.
   */
  const submitted = String(accountCode ?? '').trim();
  const looksLikeAccountCode = /^[A-Za-z0-9]{4,12}$/.test(submitted) && !/^\d{10,}$/.test(submitted);
  const account = looksLikeAccountCode ? submitted
    : await allocateAccountCode(req.tenant.id, req.tenant.platform_collect_enabled);
  if (!account) return res.status(409).json({ error: 'Could not find a free account number.' });

  /**
   * A hand-picked code is trusted for shape, not for collisions — a
   * platform-collected tenant sharing the platform's own paybill with other
   * such tenants needs this checked against ALL of them, not just itself,
   * or two tenants' customers end up with the identical bare account number
   * on the one paybill every direct-dial payment there is disambiguated by
   * (see /webhooks/daraja/confirm). The narrower per-tenant check still
   * happens later via the same-account "add a line" flow below and the
   * table's own unique constraint; this only adds the wider one.
   */
  if (req.tenant.platform_collect_enabled && looksLikeAccountCode) {
    const { rows: elsewhere } = await pool.query(
      `select t.name from subscribers s join tenants t on t.id = s.tenant_id
        where t.platform_collect_enabled and s.tenant_id <> $1 and s.account_code = $2`,
      [req.tenant.id, account]);
    if (elsewhere.length) {
      return res.status(409).json({
        error: `Account ${account} is already used by a customer at ${elsewhere[0].name}, another platform-collect `
          + 'tenant on the same shared paybill. Pick a different number so a direct-dial payment can tell you apart.',
      });
    }
  }

  /**
   * Several lines under one account.
   *
   * A customer with two connections is one person paying one account number,
   * not two strangers who share a phone. The tag is what tells them apart —
   * "Shop", "Flat 3" — so it is required for the second and later lines and
   * pointless on the first.
   */
  const { rows: sameAccount } = await pool.query(
    'select line_label from subscribers where tenant_id=$1 and account_code=$2',
    [req.tenant.id, account]);

  if (sameAccount.length && !label) {
    return res.status(409).json({
      error: `Account ${account} already has a line. Give this one a tag — "Shop", "Flat 3" — `
        + 'so the two can be told apart.',
      needsLineLabel: true,
    });
  }
  if (label && sameAccount.some((x) => (x.line_label ?? '') === label)) {
    return res.status(409).json({ error: `Account ${account} already has a line tagged "${label}".` });
  }

  // A repeated phone on a *different* account is still worth querying: that is
  // the same customer entered twice, which is the mistake this catches.
  if (!sameAccount.length && !req.body?.allowDuplicatePhone) {
    const { rows: existing } = await pool.query(
      'select name, account_code from subscribers where tenant_id=$1 and phone=$2',
      [req.tenant.id, phone]);
    if (existing.length) {
      return res.status(409).json({
        error: `${phone} already belongs to ${existing.map((x) => `${x.name} (${x.account_code})`).join(', ')}. `
          + 'Use that account number to add another line to them, or tick "different customer".',
        duplicatePhone: true,
      });
    }
  }
  // Scoped the same as every other foreign key taken bare off the request —
  // a referrer id has to actually belong to this tenant, not just exist.
  let referrerId = null;
  if (referredBy) {
    const { rowCount } = await pool.query(
      'select 1 from referrers where id=$1 and tenant_id=$2', [referredBy, req.tenant.id]);
    if (!rowCount) return res.status(404).json({ error: 'No such referrer' });
    referrerId = referredBy;
  }
  // Installation fee: the business's standard one (Settings → Preferences) unless the form changed it; 0 waives it.
  // Settled before anything is created: changing it from the standard is a billing decision (the same one as raising an
  // invoice by hand), so someone who cannot raise invoices is refused up front rather than after the client exists.
  let installFee = 0;
  {
    const { rows: [cfg] } = await pool.query(
      "select prefs->>'installationFee' as fee from app_settings where tenant_id=$1", [req.tenant.id]).catch(() => ({ rows: [] }));
    const standard = Number(cfg?.fee) > 0 ? Number(cfg.fee) : 0;
    const given = req.body?.installationFee;
    const asked = given === undefined || given === null || given === '' ? standard : Number(given);
    if (!Number.isFinite(asked) || asked < 0 || asked > 1_000_000) return res.status(400).json({ error: 'The installation fee must be zero or more.' });
    if (asked !== standard && !req.session?.is_super_admin && !(await hasPermission(req.tenant.id, req.session?.role, 'clients.invoices'))) {
      return res.status(403).json({ error: 'Only someone who can raise invoices can change the installation fee.' });
    }
    installFee = asked;
  }
  // Converting a won lead into a client — validated up front so the whole
  // request fails cleanly instead of creating the subscriber and then
  // silently failing to link it back.
  if (leadId) {
    const { rowCount } = await pool.query(
      'select 1 from leads where id=$1 and tenant_id=$2', [leadId, req.tenant.id]);
    if (!rowCount) return res.status(404).json({ error: 'No such lead' });
  }

  /**
   * A brand-new PPPoE line gets a welcome window until midnight tonight —
   * not the open-ended free access an unset expires_at actually meant until
   * now (nothing here ever expires a null; jobs.js's expireAndSuspend only
   * ever matches expires_at < now()). The operator's own agreed policy: a
   * customer gets today free as a welcome/grace gesture, not forever, and a
   * real payment before or after midnight extends it normally from there —
   * settleSubscriber (apply.js) already bases the new expiry on
   * max(now, expires_at), so paying today simply adds their plan's period on
   * top of this same midnight rather than needing any special-casing here.
   * Hotspot accounts are untouched: they are governed by voucher expiry, not
   * this column.
   */
  const { ceilToMidnight } = await import('./payments/apply.js');
  const welcomeExpiry = service === 'pppoe' ? ceilToMidnight(new Date()) : null;

  const { rows: [s] } = await pool.query(
    `insert into subscribers (tenant_id, account_code, name, phone, phone_alt, service, plan_id,
       router_id, pppoe_user, pppoe_pass, static_ip, autopay, location, lat, lng, line_label, referred_by,
       email, category, identification, billing_type, expires_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) returning *`,
    [req.tenant.id, account, name, phone, phoneAlt || null, service, planId ?? null,
     routerId ?? null, pppoeUser ?? null, pppoePass ?? null, staticIp ?? null, autopay ?? null,
     location || null, coord(lat, 90), coord(lng, 180), label, referrerId,
     email || null, category || null, identification || null, billingType || null, welcomeExpiry]);
  await logActivity(req, s.id, s.account_code, sameAccount.length ? 'Service added' : 'Account created',
    label ? `Line "${label}"` : null);

  // Converting a won lead: its installation ticket (raised when it was won) gets this client attached.
  let installTicketId = null;
  if (leadId) {
    // Becoming a client is the win: the lead is marked won (once), so the sales figures count it.
    await pool.query(
      "update leads set subscriber_id=$2, status = case when status = 'won' then status else 'won' end, won_at = coalesce(won_at, now()) where id=$1 and tenant_id=$3",
      [leadId, s.id, req.tenant.id]);
    await pool.query('update tickets set subscriber_id=$3 where tenant_id=$1 and lead_id=$2 and subscriber_id is null', [req.tenant.id, leadId, s.id]);
    const { rows: [tk] } = await pool.query('select id from tickets where tenant_id=$1 and lead_id=$2 limit 1', [req.tenant.id, leadId]);
    installTicketId = tk?.id ?? null;
  }

  // One-time installation fee, as an ordinary open invoice due today: it shows in Invoices, can be paid from the pay
  // link, and is nothing to do with the package price (commission stays on the package).
  if (installFee > 0) {
    await pool.query(
      `insert into invoices (tenant_id, subscriber_id, number, amount, paid, status, due_date, reason)
       values ($1, $2,
               'INV' || to_char(now(),'YYMMDD') ||
                 lpad((select count(*) + 1 from invoices where tenant_id=$1 and number like 'INV' || to_char(now(),'YYMMDD') || '%')::text, 3, '0'),
               $3, 0, 'open', current_date, 'Installation fee')`,
      [req.tenant.id, s.id, installFee]);
  }

  // Before responding, not after: the operator's next move is to hand over the
  // credentials and have the customer dial in, and RADIUS has to know them by then.
  if (s.pppoe_user) {
    const radius = await import('./radius.js');
    await radius.syncSubscriberCredentials(pool, req.tenant.id, s.id);
  }

  // Every customer gets a portal login at registration rather than waiting for
  // someone to press a button later. A portal account that only exists once
  // support creates it is one the customer never discovers they have.
  //
  // The readable copy is skipped when APP_SECRET_KEY is unset. Storing it in
  // clear instead would be worse than not storing it, and failing the whole
  // creation over it would be worse still — being able to add a customer must
  // not depend on an optional convenience being configured.
  const secrets = await import('./secrets.js');
  // A further line on an existing account signs in with that account's password, so it takes a
  // copy of the hash already there instead of minting a second password for the same login.
  const { rows: [sibling] } = sameAccount.length
    ? await pool.query(
      'select portal_password_hash, portal_password_enc from subscribers where tenant_id=$1 and account_code=$2 and id <> $3 and portal_password_hash is not null limit 1',
      [req.tenant.id, s.account_code, s.id])
    : { rows: [] };
  let portalPassword = null;
  if (sibling) {
    await pool.query('update subscribers set portal_password_hash=$2, portal_password_enc=$3 where id=$1',
      [s.id, sibling.portal_password_hash, sibling.portal_password_enc]);
    try { portalPassword = sibling.portal_password_enc ? secrets.decrypt(sibling.portal_password_enc) : null; } catch { /* unreadable */ }
  } else {
    portalPassword = String(100000 + crypto.randomInt(0, 900000));
    await pool.query(
      'update subscribers set portal_password_hash=$2, portal_password_enc=$3 where id=$1',
      [s.id, await auth.hashPassword(portalPassword),
       secrets.configured() ? secrets.encrypt(portalPassword) : null]);
  }

  res.json({ ...s, portal_password: portalPassword, install_ticket_id: installTicketId });

  // After responding: a customer is created whether or not their phone is
  // reachable, and the operator should not wait on an SMS gateway to find out.
  notifySubscriber(req.tenant.id, s.id, 'welcome', portalPassword ? { portal_password: portalPassword } : {}).catch(() => {});
}));

/**
 * Clients → Import from a file: up to 100 rows a call, already read and matched in the browser (client-import.js has the
 * row shape). PPPoE rows become clients with their own login, account number and expiry; hotspot rows with time left become
 * a voucher tied to the device. Wallet balances come across only for someone who may edit clients.
 */
app.post('/api/subscribers/import', requirePermission('clients.import'), wrap(async (req, res) => {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : null;
  const imp = await import('./client-import.js');
  if (!rows?.length) return res.status(400).json({ error: 'No rows to import' });
  if (rows.length > imp.MAX_ROWS) return res.status(400).json({ error: `At most ${imp.MAX_ROWS} rows at a time` });
  const wallet = req.body?.wallet === true
    && (req.session?.is_super_admin || await hasPermission(req.tenant.id, req.session?.role, 'clients.edit'));
  const results = await imp.importClientRows({
    pool, auth,
    radius: await import('./radius.js'),
    secrets: await import('./secrets.js'),
    ros: await import('./routeros.js'),
    allocateAccountCode,
    logActivity: (id, account, action, detail) => logActivity(req, id, account, action, detail),
  }, req.tenant, rows, { routerId: req.body?.routerId || null, wallet });
  res.json({ results, wallet });
}));

/**
 * Send one templated message to a subscriber, on every number they gave us.
 *
 * A household shares the connection but not the handset — the person who pays is
 * often not the one who notices it is down — so both numbers get everything.
 */
async function notifySubscriber(tenantId, subscriberId, template, extra = {}) {
  const sms = await import('./sms.js');
  const { rows: [s] } = await pool.query(
    `select ${sms.SUBSCRIBER_VARS_SQL}
       from subscribers s
       left join plans p on p.id = s.plan_id
       left join routers r on r.id = s.router_id
      where s.id = $1 and s.tenant_id = $2`, [subscriberId, tenantId]);
  if (!s) return;

  const vars = { ...sms.subscriberVars(s, await sms.orgVars(tenantId, s.router_id ?? null, s.connection_type ?? null)), ...extra };
  // A new customer's first portal password, with the account they sign in with (the account number itself, as the portal expects it).
  if (extra.portal_password) vars.portal_login = ` Portal${vars.portal ? ` ${vars.portal}` : ''} login: ${s.account_code} / ${extra.portal_password}`;
  // Duplicates would text the same handset twice when both fields match.
  const numbers = [...new Set([s.phone, s.phone_alt].filter(Boolean))];
  for (const n of numbers) await sms.send(tenantId, n, template, vars).catch(() => {});
}

/**
 * Add or subtract from a wallet, with a reason — not the same thing as the
 * plain "Wallet balance" field on the Edit-client modal (PATCH /:id below,
 * `credit`), which overwrites the number outright with no before/after and
 * no lock against a payment landing on the same account mid-edit. This is
 * for the case that actually needs care: a goodwill refund, correcting an
 * operator's mistake, deducting for damaged equipment — anywhere "what
 * changed and why" matters as much as the new number.
 */
/** The speed tests a customer ran themselves (speedtest.js), newest first. */
app.get('/api/subscribers/:id/speed-tests', requirePermission('clients.view'), wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select id, down_mbps, up_mbps, ping_ms, jitter_ms, plan_down_kbps, source, created_at from speed_tests
      where tenant_id=$1 and subscriber_id=$2 order by created_at desc limit 50`, [req.tenant.id, req.params.id]).catch(() => ({ rows: [] }));
  res.json(rows);
}));

app.post('/api/subscribers/:id/wallet-adjustment', requirePermission('clients.wallet_adjust'), wrap(async (req, res) => {
  // Either { balance } — the wallet becomes exactly that (0 clears it) — or the older
  // { amount }, a signed amount added to whatever is there.
  const settingBalance = req.body?.balance !== undefined && req.body?.balance !== null && req.body?.balance !== '';
  const newBalance = Number(req.body?.balance);
  const amount = Number(req.body?.amount);
  const reason = String(req.body?.reason ?? '').trim();
  if (settingBalance) {
    if (!Number.isFinite(newBalance)) return res.status(400).json({ error: 'The balance must be a number.' });
  } else if (!Number.isFinite(amount) || amount === 0) {
    return res.status(400).json({ error: 'Enter a non-zero amount to add or subtract.' });
  }
  if (!reason) return res.status(400).json({ error: 'A reason is required for a manual wallet adjustment.' });

  const { rows: [sub] } = await pool.query(
    'select id, account_code from subscribers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!sub) return res.status(404).json({ error: 'not found' });

  const { before, after } = await withTenant(req.tenant.id, async (c) => {
    // Same lock-via-upsert idiom settleSubscriber uses in apply.js: the
    // UPDATE branch takes the same row lock `for update` would, so this can
    // never race a payment landing on the same account mid-adjustment.
    const { rows: [wallet] } = await c.query(
      `insert into account_wallets (tenant_id, account_code, balance)
       values ($1,$2,0)
       on conflict (tenant_id, account_code) do update set balance = account_wallets.balance
       returning balance`,
      [req.tenant.id, sub.account_code]);
    const before = Number(wallet.balance);
    const after = settingBalance ? newBalance : before + amount;
    await c.query(
      'update account_wallets set balance=$3, updated_at=now() where tenant_id=$1 and account_code=$2',
      [req.tenant.id, sub.account_code, after]);
    return { before, after };
  });

  await logActivity(req, sub.id, sub.account_code, 'Wallet adjusted',
    settingBalance
      ? `Set to KES ${after.toFixed(2)} (was ${before.toFixed(2)}) — ${reason}`
      : `${amount > 0 ? '+' : ''}KES ${amount.toFixed(2)} (${before.toFixed(2)} → ${after.toFixed(2)}) — ${reason}`);

  res.json({ wallet_balance: after });
}));

/**
 * Change a client's account number — the number they type as the paybill account, and their portal login.
 *
 * It is the account's key: every line under it, its pooled wallet and its activity history all carry it, so
 * they are all moved together in one transaction. It must be new (no other account uses it, in any case) and
 * plain letters and digits, like the ones the system generates. The old number stops matching payments: a
 * payment made with it will arrive unmatched, so the client has to be told the new one.
 */
app.post('/api/subscribers/:id/account-code', requirePermission('clients.edit'), wrap(async (req, res) => {
  const next = String(req.body?.accountCode ?? '').trim();
  if (!/^[A-Za-z0-9]{1,16}$/.test(next)) {
    return res.status(400).json({ error: 'The account number must be 1 to 16 letters or digits, with no spaces or symbols.' });
  }
  if (['SMSCREDIT', 'HOTSPOT'].includes(next.toUpperCase())) {
    return res.status(400).json({ error: 'That is reserved for the system — choose another.' });
  }
  const { rows: [sub] } = await pool.query('select id, account_code from subscribers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!sub) return res.status(404).json({ error: 'not found' });
  const old = sub.account_code;
  if (next === old) return res.status(400).json({ error: 'That is already their account number.' });

  const c = await pool.connect();
  try {
    await c.query('begin');
    const { rows: [clash] } = await c.query(
      `select name from subscribers where tenant_id=$1 and lower(account_code)=lower($2) and lower(account_code) <> lower($3) limit 1`,
      [req.tenant.id, next, old]);
    if (clash) {
      await c.query('rollback');
      return res.status(409).json({ error: `${clash.name} already has the account number ${next}.` });
    }
    const { rows: [wallet] } = await c.query('select 1 from account_wallets where tenant_id=$1 and lower(account_code)=lower($2) and lower(account_code) <> lower($3)', [req.tenant.id, next, old]);
    if (wallet) {
      await c.query('rollback');
      return res.status(409).json({ error: `${next} is still in use on another account's wallet.` });
    }
    const { rowCount } = await c.query('update subscribers set account_code=$3 where tenant_id=$1 and account_code=$2', [req.tenant.id, old, next]);
    await c.query('update account_wallets set account_code=$3, updated_at=now() where tenant_id=$1 and account_code=$2', [req.tenant.id, old, next]);
    await c.query('update activity_log set account_code=$3 where tenant_id=$1 and account_code=$2', [req.tenant.id, old, next]);
    await c.query('commit');
    await logActivity(req, sub.id, next, 'Account number changed', `${old} → ${next} (${rowCount} line${rowCount === 1 ? '' : 's'})`);
    res.json({ ok: true, old, accountCode: next, lines: rowCount });
  } catch (e) {
    await c.query('rollback').catch(() => {});
    if (e.code === '23505') return res.status(409).json({ error: 'That account number is already taken.' });
    throw e;
  } finally {
    c.release();
  }
}));

/**
 * A line moved to a dearer package part-way through a paid period. Always charged (it used to be optional).
 * The days still left were paid for at the old price, so the difference for those days is owed: it comes out of the wallet, and whatever
 * the wallet cannot cover is taken as days off the expiry, valued at the new package's daily price. A move to a cheaper or equally priced
 * package changes nothing. `before` is the line as it was ({ plan_id, custom_price }), `after` the row once the package was changed.
 * Never allowed to fail the package change itself: on any error the change stands and nothing is charged.
 */
async function chargePlanChange(req, before, after) {
  try {
    if (!before?.plan_id || !after?.plan_id || before.plan_id === after.plan_id) return null;
    if (!['active', 'grace'].includes(after.status) || !after.expires_at) return null;
    // Always charged: no longer a per-tenant choice.
    const { rows: plans } = await pool.query('select id, title, price, duration_min from plans where tenant_id=$1 and id = any($2::uuid[])', [req.tenant.id, [before.plan_id, after.plan_id]]);
    const oldPlan = plans.find((p) => p.id === before.plan_id);
    const newPlan = plans.find((p) => p.id === after.plan_id);
    if (!oldPlan || !newPlan) return null;
    const daily = (price, plan) => Number(price) / Math.max(Number(plan.duration_min) / 1440, 1 / 24);
    const oldDaily = daily(before.custom_price ?? oldPlan.price, oldPlan);
    const newDaily = daily(after.custom_price ?? newPlan.price, newPlan);
    const daysLeft = (new Date(after.expires_at).getTime() - Date.now()) / 86400000;
    if (!(daysLeft > 0) || !(newDaily > oldDaily)) return null;
    const due = Math.round(daysLeft * (newDaily - oldDaily) * 100) / 100;
    if (due < 1) return null;

    const { withTenant } = await import('./db.js');
    const out = await withTenant(req.tenant.id, async (c) => {
      // The same lock a payment settling on this account takes (see applyWalletChange).
      const { rows: [wallet] } = await c.query(
        `insert into account_wallets (tenant_id, account_code, balance) values ($1,$2,0)
         on conflict (tenant_id, account_code) do update set balance = account_wallets.balance returning balance`,
        [req.tenant.id, after.account_code]);
      const balance = Number(wallet.balance);
      const fromWallet = Math.min(Math.max(balance, 0), due);
      if (fromWallet > 0) {
        await c.query('update account_wallets set balance=$3, updated_at=now() where tenant_id=$1 and account_code=$2', [req.tenant.id, after.account_code, balance - fromWallet]);
      }
      // Whole days, so the expiry keeps its time of day.
      const daysReduced = Math.round((due - fromWallet) / newDaily);
      let expiresAt = after.expires_at;
      if (daysReduced > 0) {
        expiresAt = new Date(Math.max(new Date(after.expires_at).getTime() - daysReduced * 86400000, Date.now()));
        await c.query('update subscribers set expires_at=$3 where tenant_id=$1 and id=$2', [req.tenant.id, after.id, expiresAt]);
      }
      return { due, walletCharged: Math.round(fromWallet * 100) / 100, walletBalance: Math.round((balance - fromWallet) * 100) / 100, daysReduced, expiresAt };
    });
    const parts = [];
    if (out.walletCharged > 0) parts.push(`KES ${out.walletCharged} from the wallet`);
    if (out.daysReduced > 0) parts.push(`${out.daysReduced} day${out.daysReduced === 1 ? '' : 's'} off the expiry`);
    await logActivity(req, after.id, after.account_code, 'Package change charged',
      `${oldPlan.title} to ${newPlan.title}: KES ${out.due} for the ${Math.round(daysLeft)} days left${parts.length ? ` (${parts.join(', ')})` : ''}`);
    return { ...out, from: oldPlan.title, to: newPlan.title };
  } catch (e) {
    console.warn('package change charge skipped:', e?.message ?? e);
    return null;
  }
}

app.patch('/api/subscribers/:id', requirePermission('clients.edit'), wrap(async (req, res) => {
  const allowed = ['name', 'phone', 'phone_alt', 'status', 'plan_id', 'router_id', 'static_ip',
                   'autopay', 'expires_at', 'pppoe_user', 'pppoe_pass', 'location', 'lat', 'lng',
                   'email', 'category', 'identification', 'billing_type', 'tags', 'customer_ref', 'custom_price', 'connection_type', 'ap_node_id', 'mgmt_ip', 'shared_link_id'];
  const sets = Object.keys(req.body).filter((k) => allowed.includes(k));
  const settingCredit = 'credit' in req.body;
  if (!sets.length && !settingCredit) return res.status(400).json({ error: 'nothing to update' });

  if (req.body.autopay === 'kopokopo') {
    return res.status(400).json({ error: 'KopoKopo cannot be used for autopay — it is hotspot-only.' });
  }

  /**
   * Wallet balance is pooled per account_code (account_wallets), not a
   * column on this subscriber row — every line under the same account
   * shares it. Setting it here means "set the whole account's wallet to
   * this", same as editing used to look like it did per-line.
   */
  let walletBalance = null;
  if (settingCredit) {
    const c = Number(req.body.credit);
    if (!Number.isFinite(c)) return res.status(400).json({ error: 'Balance must be a number' });
    const { rows: [target] } = await pool.query(
      'select account_code from subscribers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
    if (!target) return res.status(404).json({ error: 'not found' });
    const { rows: [w] } = await pool.query(
      `insert into account_wallets (tenant_id, account_code, balance, updated_at)
       values ($1,$2,$3,now())
       on conflict (tenant_id, account_code) do update set balance=$3, updated_at=now()
       returning balance`,
      [req.tenant.id, target.account_code, c]);
    walletBalance = Number(w.balance);
  }
  if (!sets.length) {
    const { rows: [s] } = await pool.query('select * from subscribers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
    await logActivity(req, s.id, s.account_code, 'Edited', 'credit');
    return res.json({ ...s, wallet_balance: walletBalance });
  }

  // Same rule as on create: an unusable coordinate becomes null rather than a
  // numeric cast error, or a pin somewhere out at sea.
  if ('lat' in req.body) req.body.lat = coord(req.body.lat, 90);
  if ('lng' in req.body) req.body.lng = coord(req.body.lng, 180);

  // The generator itself still mints digits only (dictated over the phone,
  // typed into a router by someone not looking at a screen) — but an edit
  // here is typed by staff at a keyboard, matching credentials that may
  // already exist elsewhere (a router secret set up before this system, a
  // scheme a customer picked themselves), so letters are allowed too.
  if (req.body.pppoe_user != null && !/^[A-Za-z0-9]{2,12}$/.test(String(req.body.pppoe_user))) {
    return res.status(400).json({ error: 'PPPoE username must be 2-12 letters/digits' });
  }
  if (req.body.pppoe_pass != null && !/^[A-Za-z0-9]{2,12}$/.test(String(req.body.pppoe_pass))) {
    return res.status(400).json({ error: 'PPPoE password must be 2-12 letters/digits' });
  }

  // A bare date ("2026-10-01") is a day in Nairobi. Read as UTC it lands at
  // 03:00 there, which is how expiries kept ending up three hours past midnight.
  if (typeof req.body.expires_at === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(req.body.expires_at)) {
    req.body.expires_at = new Date(`${req.body.expires_at}T00:00:00+03:00`).toISOString();
  }

  // How this customer is reached (fibre, point-to-multipoint or a dedicated point-to-point radio) and which access
  // point serves them. Empty clears either.
  if ('connection_type' in req.body) {
    const v = req.body.connection_type || null;
    if (v !== null && !['fibre', 'pmp', 'ptp'].includes(v)) return res.status(400).json({ error: 'Connection type is fibre, pmp or ptp.' });
    req.body.connection_type = v;
  }
  // The management address of the customer's radio or ONU: from a device-management pool, and held by one service only.
  if ('mgmt_ip' in req.body) {
    const v = String(req.body.mgmt_ip ?? '').trim() || null;
    if (v !== null) {
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(v)) return res.status(400).json({ error: 'That is not an IP address.' });
      const { rowCount: inPool } = await pool.query(
        "select 1 from ip_pools where tenant_id=$1 and purpose='mgmt' and $2::inet <<= cidr", [req.tenant.id, v]);
      if (!inPool) return res.status(400).json({ error: 'That address is not in a device-management pool. Add the range under Networks first.' });
      const { rows: [held] } = await pool.query(
        'select name, line_label from subscribers where tenant_id=$1 and host(mgmt_ip)=$2 and id<>$3', [req.tenant.id, v, req.params.id]);
      if (held) return res.status(409).json({ error: `${v} is already the radio of ${held.line_label || held.name}.` });
    }
    req.body.mgmt_ip = v;
  }
  if ('ap_node_id' in req.body) {
    const v = req.body.ap_node_id || null;
    if (v !== null) {
      const { rowCount } = await pool.query('select 1 from network_nodes where id=$1 and tenant_id=$2', [v, req.tenant.id]).catch(() => ({ rowCount: 0 }));
      if (!rowCount) return res.status(400).json({ error: 'That access point is not on your map.' });
    }
    req.body.ap_node_id = v;
  }
  if ('shared_link_id' in req.body) {
    // The switch, station or ONU a customer connects through. Not an access point: a customer with their own dish is not sharing.
    const v = req.body.shared_link_id || null;
    if (v !== null) {
      const { rows: [l] } = await pool.query('select kind from shared_links where id=$1 and tenant_id=$2', [v, req.tenant.id]).catch(() => ({ rows: [] }));
      if (!l) return res.status(400).json({ error: 'That is not one of your shared links.' });
      if (l.kind === 'ap' || l.kind === 'radio') return res.status(400).json({ error: 'Customers are put on a switch, a station or a fibre ONU. A customer with their own dish connects to the access point above instead.' });
    }
    req.body.shared_link_id = v;
  }

  // A price agreed for this customer alone. Empty clears it, back to the plan's own price.
  if ('custom_price' in req.body) {
    const v = req.body.custom_price;
    if (v === '' || v == null) req.body.custom_price = null;
    else if (!Number.isFinite(Number(v)) || Number(v) < 0 || Number(v) > 10_000_000) {
      return res.status(400).json({ error: 'Price must be a number, zero or more' });
    } else req.body.custom_price = Number(v);
  }

  // A username change leaves the old radcheck row behind, still valid. Anyone
  // holding the previous credentials would keep getting online after support
  // "changed" them, which is exactly what changing them is meant to prevent.
  let previousUser = null;
  let previousRouter = null;
  if (req.body.pppoe_user != null || 'router_id' in req.body) {
    const { rows: [old] } = await pool.query(
      'select pppoe_user, router_id from subscribers where id=$1 and tenant_id=$2',
      [req.params.id, req.tenant.id]);
    previousUser = req.body.pppoe_user != null ? (old?.pppoe_user ?? null) : null;
    previousRouter = old?.router_id ?? null;
  }
  // The package and price as they are now, for the package-change charge below.
  let beforePlan = null;
  if (sets.includes('plan_id')) {
    ({ rows: [beforePlan] } = await pool.query('select plan_id, custom_price from subscribers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]));
  }
  let s;
  try {
    ({ rows: [s] } = await pool.query(
      `update subscribers set ${sets.map((k, i) => `${k}=$${i + 3}`).join(', ')}
       where tenant_id=$1 and id=$2 returning *`,
      [req.tenant.id, req.params.id, ...sets.map((k) => req.body[k])]));
  } catch (e) {
    // subscribers_pppoe_user_unique: two customers cannot dial in as the same name.
    if (e.code === '23505' && sets.includes('pppoe_user')) {
      return res.status(409).json({ error: `The PPPoE username ${req.body.pppoe_user} is already used by another customer.` });
    }
    throw e;
  }
  if (!s) return res.status(404).json({ error: 'not found' });

  // Before RADIUS is rewritten below, so a shortened expiry reaches it in the same pass. Not when the same edit sets the expiry by hand.
  const planCharge = beforePlan && !sets.includes('expires_at') ? await chargePlanChange(req, beforePlan, s) : null;
  if (planCharge) s.expires_at = planCharge.expiresAt;

  // A plan change moves the rate limit, which lives in radreply; a credential
  // change moves the password. Without this the subscriber keeps the old value
  // until some later payment happens to rewrite it.
  const touchedRadius = ['plan_id', 'pppoe_user', 'pppoe_pass'].some((k) => sets.includes(k));
  if (touchedRadius && s.pppoe_user) {
    const radius = await import('./radius.js');
    if (previousUser && previousUser !== s.pppoe_user) {
      await radius.forgetSubscriberCredentials(pool, previousUser, req.tenant.id);
    }
    await radius.syncSubscriberCredentials(pool, req.tenant.id, s.id);

    // New credentials only apply at the next login, so a session already up
    // under the old ones would carry on untouched. Drop it: the customer's
    // router then redials, and only succeeds once it holds the new details.
    if (sets.includes('pppoe_user') || sets.includes('pppoe_pass')) {
      const { rows: [r] } = await pool.query('select host, secret from routers where id=$1', [s.router_id]);
      if (r?.host) {
        await radius.disconnectSubscriberSession(pool, r.host, r.secret, previousUser ?? s.pppoe_user)
          .catch((e) => console.warn('credential change: disconnect failed —', e?.message ?? e));
      }
    }
  }

  /**
   * A static IP edit has to reach the router immediately, not just radreply —
   * CoA cannot hand a new Framed-IP-Address to a session already up (that
   * attribute only applies at the start of a session), so a subscriber
   * currently connected would otherwise keep their old address until they
   * happened to reconnect on their own, which defeats the entire point of
   * changing it here. activateSubscriber recomputes and writes the new
   * address; the disconnect right after forces the redial that actually
   * picks it up, within the same couple of seconds CoA normally takes.
   */
  if (sets.includes('static_ip') && s.pppoe_user) {
    const radius = await import('./radius.js');
    const { withTenant } = await import('./db.js');
    await withTenant(req.tenant.id, (c) => radius.activateSubscriber(c, req.tenant.id, s.id))
      .catch((e) => console.warn('static IP change: radius not updated —', e?.message ?? e));
    const { rows: [r] } = await pool.query('select host, secret from routers where id=$1', [s.router_id]);
    if (r?.host) {
      await radius.disconnectSubscriberSession(pool, r.host, r.secret, s.pppoe_user)
        .catch((e) => console.warn('static IP change: disconnect failed —', e?.message ?? e));
    }
  }

  /**
   * A new package has to reach the line that is online right now, not only the
   * next time they dial in: activateSubscriber sends the CoA with the new rate
   * and refreshes the customer's queue. Only for a line entitled to service —
   * it also lifts any block on the account, which must not happen to someone
   * who is expired or suspended.
   */
  if (sets.includes('plan_id') && !sets.includes('static_ip') && s.pppoe_user && ['active', 'grace'].includes(s.status)) {
    const radius = await import('./radius.js');
    const { withTenant } = await import('./db.js');
    await withTenant(req.tenant.id, (c) => radius.activateSubscriber(c, req.tenant.id, s.id))
      .catch((e) => console.warn('plan change: live session not updated —', e?.message ?? e));
  }

  // Which fields, not their values — a credential or balance change belongs
  // in the log as the fact that it happened, not as a second place a
  // password or a customer's new balance sits in plain text.
  await logActivity(req, s.id, s.account_code, 'Edited', [...sets, ...(settingCredit ? ['credit'] : [])].join(', '));

  // Whatever was edited, the router's queues are brought in line a few seconds from now — and the
  // old router too when the customer moved between towers.
  {
    const { queueRouterSync } = await import('./router-queues.js');
    queueRouterSync(req.tenant.id, s.router_id);
    if (previousRouter && previousRouter !== s.router_id) queueRouterSync(req.tenant.id, previousRouter);
  }

  res.json({ ...s, ...(settingCredit ? { wallet_balance: walletBalance } : {}), ...(planCharge ? { wallet_balance: planCharge.walletBalance, planCharge } : {}) });
}));

/**
 * Free a PPPoE line to lock onto whichever router dials in next.
 *
 * A line gets locked to its first router's MAC automatically (see the
 * lockNewPppoeMacs job) so a shared password stops working from anywhere
 * else. That is exactly wrong the moment the customer's own equipment
 * changes for a legitimate reason — a tech swapping a dead router, the
 * customer buying a new one — so an admin has to be able to say "this next
 * MAC is fine" without waiting for someone to invent a workaround.
 */
app.post('/api/subscribers/:id/clear-mac-lock', wrap(async (req, res) => {
  const { rows: [s] } = await pool.query(
    'update subscribers set locked_mac=null where id=$1 and tenant_id=$2 returning pppoe_user, account_code',
    [req.params.id, req.tenant.id]);
  if (!s) return res.status(404).json({ error: 'not found' });

  if (s.pppoe_user) {
    const radius = await import('./radius.js');
    await radius.clearPppoeMacLock(pool, req.tenant.id, s.pppoe_user)
      .catch((e) => console.warn('clear-mac-lock: radius not updated —', e?.message ?? e));
  }
  await logActivity(req, req.params.id, s.account_code, 'MAC lock cleared');
  res.json({ ok: true });
}));

/**
 * Read back everything a customer needs to get online or sign in.
 *
 * Separate from GET /api/subscribers on purpose: the list is loaded constantly by
 * every screen, and putting passwords in it would spray them through logs, caches
 * and the browser devtools of anyone who happens to have Clients open. This is a
 * deliberate act with its own request.
 *
 * The portal password is only readable for customers whose password was set after
 * the encrypted column existed. Older ones have a hash and nothing else, so they
 * report as unreadable rather than pretending to be missing.
 */
app.get('/api/subscribers/:id/credentials', requireRole('owner'), wrap(async (req, res) => {
  const secrets = await import('./secrets.js');
  const { rows: [s] } = await pool.query(
    `select account_code, pppoe_user, pppoe_pass, portal_password_enc, portal_password_hash
       from subscribers where id=$1 and tenant_id=$2`, [req.params.id, req.tenant.id]);
  if (!s) return res.status(404).json({ error: 'not found' });

  let portalPassword = null;
  if (s.portal_password_enc) {
    // A key rotation makes old ciphertext undecryptable. That is a bad reason to
    // fail the whole request when the PPPoE half is still perfectly readable.
    try { portalPassword = secrets.decrypt(s.portal_password_enc); } catch { /* unreadable */ }
  }

  res.json({
    account: s.account_code,
    pppoeUser: s.pppoe_user,
    pppoePassword: s.pppoe_pass,
    portalPassword,
    portalPasswordSet: Boolean(s.portal_password_hash),
  });
}));

/**
 * Data used per day, for the last 30 days — the Statistics tab's staff-
 * facing counterpart to /portal/usage above, scoped by tenant/session
 * rather than a customer's own portal cookie.
 */
/**
 * Data used by one PPPoE client, per day, for the last 12 months: exact figures from usage_daily (see accumulateUsage in
 * jobs.js) from when tracking began, and before that the accounting totals counted on the day each connection started
 * (flagged approx, since a connection that ran for days lands on one day). The screen groups it by month.
 */
app.get('/api/subscribers/:id/usage-history', requirePermission('clients.view'), wrap(async (req, res) => {
  const { rows: [s] } = await pool.query('select id, pppoe_user from subscribers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!s) return res.status(404).json({ error: 'No such subscriber' });
  let tracked = [];
  try {
    ({ rows: tracked } = await pool.query(
      `select to_char(day, 'YYYY-MM-DD') as day, down_bytes as down, up_bytes as up from usage_daily
        where tenant_id=$1 and subscriber_id=$2 and day >= (now() at time zone 'Africa/Nairobi')::date - 366 order by day`,
      [req.tenant.id, s.id]));
  } catch (e) { if (e.code !== '42P01') throw e; }   // tracking table not created yet
  const trackedSince = tracked[0]?.day ?? null;
  let approx = [];
  if (s.pppoe_user) {
    ({ rows: approx } = await pool.query(
      `select to_char((acctstarttime at time zone 'Africa/Nairobi')::date, 'YYYY-MM-DD') as day,
              sum(coalesce(acctoutputoctets, 0)) as down, sum(coalesce(acctinputoctets, 0)) as up, true as approx
         from radacct
        where username=$1 and acctstarttime >= now() - interval '13 months'
          and ($2::date is null or (acctstarttime at time zone 'Africa/Nairobi')::date < $2::date)
        group by 1 order by 1`,
      [s.pppoe_user, trackedSince]));
  }
  const days = [...approx, ...tracked.map((d) => ({ ...d, approx: false }))].map((d) => ({
    day: d.day, down: Number(d.down), up: Number(d.up), approx: !!d.approx,
  }));
  res.json({ days, trackedSince });
}));

/**
 * Everything this client has been sent, newest first: every SMS from the SMS log (receipts, reminders and the rest of
 * the automatic ones, not only those typed on the Messaging screen), every email from the email log, and any chat or
 * WhatsApp messages. SMS are matched to the client by phone number (either of theirs, last nine digits); a message
 * typed on the Messaging screen is also in the SMS log, so it is only taken from messages when the log has no copy.
 */
// Every payment applied to one line. The client's Billing tab used to be filtered out of the Payments screen's list, which keeps only the
// newest 500 per channel: with hundreds of hotspot sales a day on the same paybill, a PPPoE payment fell off that list within a day or two
// and the client's page showed nothing for it although it had been applied.
app.get('/api/subscribers/:id/payments', requirePermission('payments.view'), wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select id, subscriber_id, provider, provider_ref, amount, status, payer_name, raw_account, received_at, applied_at
       from payments where tenant_id=$1 and subscriber_id=$2
      order by received_at desc limit 300`, [req.tenant.id, req.params.id]);
  res.json(rows);
}));

app.get('/api/subscribers/:id/communications', requirePermission('messaging.view'), wrap(async (req, res) => {
  const { rows } = await pool.query(
    `with s as (
       select regexp_replace(coalesce(phone,''), '\\D', '', 'g') as p1, regexp_replace(coalesce(phone_alt,''), '\\D', '', 'g') as p2, email
         from subscribers where id=$2 and tenant_id=$1
     )
     select 'sms' as channel, 'out' as direction, l.body, l.status, l.at as at
       from sms_log l, s
      where l.tenant_id=$1 and l.status <> 'rejected'
        and ((length(s.p1) >= 9 and right(regexp_replace(l.phone, '\\D', '', 'g'), 9) = right(s.p1, 9))
          or (length(s.p2) >= 9 and right(regexp_replace(l.phone, '\\D', '', 'g'), 9) = right(s.p2, 9)))
     union all
     select 'email', 'out', coalesce(e.subject, '(no subject)'), e.status, e.created_at
       from email_log e, s
      where e.tenant_id=$1 and s.email is not null and lower(e.to_email) = lower(s.email)
     union all
     select m.channel, m.direction, m.body, 'sent', m.sent_at
       from messages m, s
      where m.tenant_id=$1 and m.subscriber_id=$2
        and not (m.channel = 'sms' and m.direction = 'out' and exists (
              select 1 from sms_log l2 where l2.tenant_id=$1 and l2.body = m.body
                 and abs(extract(epoch from (l2.at - m.sent_at))) < 300
                 and ((length(s.p1) >= 9 and right(regexp_replace(l2.phone, '\\D', '', 'g'), 9) = right(s.p1, 9))
                   or (length(s.p2) >= 9 and right(regexp_replace(l2.phone, '\\D', '', 'g'), 9) = right(s.p2, 9)))))
     order by at desc limit 500`,
    [req.tenant.id, req.params.id]);
  res.json(rows);
}));

app.get('/api/subscribers/:id/usage', requirePermission('clients.view'), wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select date(started_at) as day,
            sum(coalesce(bytes_in,0) + coalesce(bytes_out,0)) as bytes
       from sessions
      where tenant_id=$1 and subscriber_id=$2
        and started_at >= now() - interval '30 days'
      group by date(started_at)
      order by day`, [req.tenant.id, req.params.id]);
  res.json(rows.map((r) => ({ day: r.day, mb: Math.round(Number(r.bytes) / (1024 * 1024)) })));
}));

/**
 * The customer's own queue on the router: how much it has carried and what it is
 * carrying now, plus the shared tariff above it when there is one. Read live, on
 * demand, so nothing is stored — RADIUS accounting (the Usage tab) is the record.
 */
app.get('/api/subscribers/:id/queue', requirePermission('clients.view'), wrap(async (req, res) => {
  const { rows: [s] } = await pool.query(
    `select s.pppoe_user, s.service, r.host, r.api_port, r.service_user, r.service_password_enc
       from subscribers s left join routers r on r.id = s.router_id
      where s.id=$1 and s.tenant_id=$2`, [req.params.id, req.tenant.id]);
  if (!s) return res.status(404).json({ error: 'No such subscriber' });
  if (s.service !== 'pppoe' || !s.pppoe_user) {
    return res.status(400).json({ error: 'Queues are only kept for PPPoE lines.' });
  }
  if (!s.host || !s.service_user || !s.service_password_enc) {
    return res.status(428).json({ error: 'This router has not been Configured yet.' });
  }

  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  let conn;
  try {
    const password = secrets.decrypt(s.service_password_enc);
    conn = await ros.connect({
      host: String(s.host).split('/')[0], port: s.api_port ?? 8728,
      user: s.service_user, password, timeoutSec: 8,
    });
    res.json({ ...(await ros.subscriberQueueTraffic(conn, s.pppoe_user)), at: new Date().toISOString() });
  } catch {
    res.status(502).json({ error: 'The router could not be reached.' });
  } finally {
    if (conn) ros.close(conn);
  }
}));

/**
 * What's happened on this line — status changes, edits, credential resets —
 * for the Activity log tab. Matched by account_code too, not just
 * subscriber_id: a deleted line's own log rows have subscriber_id cleared
 * (see the delete route) but stay filed under the account they belonged to.
 */
/**
 * Right-now throughput for one PPPoE line, polled by the Live data tab.
 *
 * Hotspot has no equivalent single interface per guest to monitor (shared
 * bridge, per-IP queues at best) so this is PPPoE-only for now, same as the
 * MAC lock and welcome-expiry features before it.
 */
app.get('/api/subscribers/:id/live-traffic', requirePermission('clients.view'), wrap(async (req, res) => {
  const { rows: [s] } = await pool.query(
    `select s.pppoe_user, s.service, r.host, r.api_port, r.service_user, r.service_password_enc
       from subscribers s left join routers r on r.id = s.router_id
      where s.id=$1 and s.tenant_id=$2`, [req.params.id, req.tenant.id]);
  if (!s) return res.status(404).json({ error: 'No such subscriber' });
  if (s.service !== 'pppoe' || !s.pppoe_user) {
    return res.status(400).json({ error: 'Live data is only available for PPPoE lines right now.' });
  }
  if (!s.host || !s.service_user || !s.service_password_enc) {
    return res.status(428).json({ error: 'This router has not been Configured yet.' });
  }

  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  let conn;
  try {
    const password = secrets.decrypt(s.service_password_enc);
    conn = await ros.connect({
      host: String(s.host).split('/')[0], port: s.api_port ?? 8728,
      user: s.service_user, password, timeoutSec: 8,
    });
    const t = await ros.subscriberTraffic(conn, s.pppoe_user);
    if (!t) return res.status(503).json({ error: 'This customer is not currently connected.' });
    res.json({ ...t, at: new Date().toISOString() });
  } catch (e) {
    res.status(502).json({ error: 'This customer is not currently connected, or the router could not be reached.' });
  } finally {
    if (conn) ros.close(conn);
  }
}));

/**
 * "Online but no internet": ask the router about this one line and turn the answers into plain findings, worst first.
 * The account itself comes first (an expired or suspended customer stays connected but is sent to the pay page, which
 * looks exactly like no internet), then the router's session, whether the router itself has internet, whether the
 * customer's device answers, and whether anything is moving.
 */
app.get('/api/subscribers/:id/diagnose', requirePermission('clients.view'), wrap(async (req, res) => {
  const { rows: [s] } = await pool.query(
    `select s.pppoe_user, s.service, s.status, s.expires_at, r.name as router_name, r.host, r.api_port, r.service_user, r.service_password_enc
       from subscribers s left join routers r on r.id = s.router_id
      where s.id=$1 and s.tenant_id=$2`, [req.params.id, req.tenant.id]);
  if (!s) return res.status(404).json({ error: 'No such subscriber' });
  if (s.service !== 'pppoe' || !s.pppoe_user) return res.status(400).json({ error: 'The diagnosis is for PPPoE lines.' });

  const findings = [];
  const add = (level, text) => findings.push({ level, text });
  const expired = s.expires_at && new Date(s.expires_at) < new Date();
  if (s.status === 'suspended' || s.status === 'paused') {
    add('bad', `The account is ${s.status}. The router can show them as connected, but they are sent to the pay page, which looks like no internet. Resume the account or take a payment.`);
  } else if (s.status === 'expired' || expired) {
    add('bad', `The package expired on ${new Date(s.expires_at).toLocaleDateString('en-KE', { day: 'numeric', month: 'short', year: 'numeric' })}. They stay connected but cannot browse until they pay or you extend them.`);
  }

  let d = null;
  if (!s.host || !s.service_user || !s.service_password_enc) {
    add('warn', 'This router has not been Configured yet, so it cannot be asked.');
  } else {
    const ros = await import('./routeros.js');
    const secrets = await import('./secrets.js');
    let conn;
    try {
      conn = await ros.connect({
        host: String(s.host).split('/')[0], port: s.api_port ?? 8728,
        user: s.service_user, password: secrets.decrypt(s.service_password_enc), timeoutSec: 8,
      });
      d = await ros.diagnoseLine(conn, s.pppoe_user);
    } catch (e) {
      add('warn', `Could not reach ${s.router_name ?? 'the router'}: ${e.message}`);
    } finally {
      if (conn) ros.close(conn);
    }
  }

  if (d) {
    if (!d.session) {
      add('bad', `Not connected on ${s.router_name ?? 'the router'} right now. Check the customer's router or ONU is on, then the cable.`);
    } else {
      if (d.uplink && d.uplink.received === 0) {
        add('bad', `${s.router_name ?? 'The router'} itself cannot reach the internet, so every customer on it is affected. Check its uplink.`);
      }
      if (d.ping && d.ping.received === 0) {
        add('warn', `The router cannot reach the customer's device at ${d.session.address}. The line is up but nothing answers: check the ONU or CPE power and cable, restart it, or look at the fibre signal.`);
      } else if (d.ping) {
        add('ok', `The customer's device answers the router (${d.ping.avgMs ?? '?'} ms).`);
      }
      const idle = d.traffic && d.traffic.downKbps < 5 && d.traffic.upKbps < 5;
      if (idle && d.ping && d.ping.received > 0) {
        add('warn', 'Connected and reachable but almost nothing is moving. This is usually the own router or WiFi of the customer: wrong DNS, DHCP not handing out addresses, or the WiFi bridged wrongly. Ask them to restart it, then check its DNS and DHCP.');
      }
      if (!findings.some((f) => f.level === 'bad' || f.level === 'warn')) {
        add('ok', 'The line looks healthy from the router: connected, answering, and the router has internet. If they still cannot browse, the fault is on their side (WiFi, DNS or the device).');
      }
    }
  }

  const order = { bad: 0, warn: 1, ok: 2 };
  findings.sort((a, b) => order[a.level] - order[b.level]);
  res.json({ findings, session: d?.session ?? null, traffic: d?.traffic ?? null, ping: d?.ping ?? null, uplink: d?.uplink ?? null, at: new Date().toISOString() });
}));

app.get('/api/subscribers/:id/activity', requirePermission('clients.view'), wrap(async (req, res) => {
  const { rows: [s] } = await pool.query(
    'select account_code from subscribers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!s) return res.status(404).json({ error: 'not found' });
  const { rows } = await pool.query(
    `select actor, action, detail, created_at from activity_log
      where tenant_id=$1 and account_code=$2
      order by created_at desc limit 100`,
    [req.tenant.id, s.account_code]);
  res.json(rows);
}));

/**
 * Give a customer a fresh portal password.
 *
 * Six digits, for the same reason the rest are: it gets read out over the phone
 * by support. Returned once in the clear and stored only as a hash, so this is
 * the only moment anyone can see it — including us.
 */
app.post('/api/subscribers/:id/portal-password', requirePermission('clients.reset_portal_password'), wrap(async (req, res) => {
  // An operator may set one the customer has chosen; omitting it generates one.
  const chosen = String(req.body?.password ?? '').trim();
  if (chosen && !/^\d{6,12}$/.test(chosen)) {
    return res.status(400).json({ error: 'Portal password must be 6-12 digits' });
  }
  const password = chosen || String(100000 + crypto.randomInt(0, 900000));
  const secrets = await import('./secrets.js');
  const hash = await auth.hashPassword(password);
  const { rows: [s] } = await pool.query(
    'select name, phone, account_code from subscribers where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!s) return res.status(404).json({ error: 'not found' });
  // The account's password, on every line of it: a customer signs in with the account number,
  // and a reset that touched one line left the sign-in reading another's old hash.
  await pool.query(
    'update subscribers set portal_password_hash=$3, portal_password_enc=$4 where tenant_id=$1 and account_code=$2',
    [req.tenant.id, s.account_code, hash, secrets.configured() ? secrets.encrypt(password) : null]);
  const company = req.tenant.name ?? 'your provider';

  await logActivity(req, req.params.id, s.account_code, 'Portal password reset');
  res.json({ password, account: s.account_code });

  // Texted as well as shown: the operator generating it is rarely the person who
  // needs it, and reading a code back over the phone is how it gets mistyped.
  notifySubscriber(req.tenant.id, req.params.id, 'custom', {
    // The name itself, not a {company} token: a custom body is sent as written.
    body: `Your ${company} account portal: login ${s.account_code}, password ${password}`,
  }).catch(() => {});
}));

/**
 * Pause, suspend, or put a subscriber back on.
 *
 * These were one button writing status='suspended', so an operator could not
 * tell someone they had stopped deliberately from someone the system cut off for
 * not paying — and the nightly sweep would happily "expire" a paused customer.
 *
 *   pause    deliberate, by an admin. Automation leaves it alone.
 *   suspend  a block. A payment clears it.
 *   resume   back to active, and the plan's speed is reapplied.
 *
 * Admin-only, and never exposed to the customer.
 */
app.post('/api/subscribers/:id/access', requirePermission('clients.suspend'), wrap(async (req, res) => {
  const action = String(req.body?.action ?? '');
  const target = { pause: 'paused', suspend: 'suspended', resume: 'active' }[action];
  if (!target) return res.status(400).json({ error: 'action must be pause, suspend or resume' });

  /**
   * A pause used to freeze the status but not the clock: expires_at kept
   * counting down underneath it, so a customer paused for a week came back to
   * find a week of their remaining days had quietly burned away regardless.
   *
   * paused_at records when the pause started; on resume, that elapsed stretch
   * is added back onto expires_at before it is cleared, so paused time is
   * never billed. A pause resumed by another pause (already paused, paused
   * again) leaves paused_at untouched — the clock was already stopped.
   */
  const { rows: [s] } = await pool.query(
    `update subscribers set
       status = $3,
       paused_at = case
         when $3 = 'paused' and status <> 'paused' then now()
         when $3 = 'paused' then paused_at
         else null
       end,
       expires_at = case
         when $3 = 'active' and paused_at is not null
           then expires_at + (now() - paused_at)
         else expires_at
       end
     where id=$1 and tenant_id=$2 returning *`,
    [req.params.id, req.tenant.id, target]);
  if (!s) return res.status(404).json({ error: 'not found' });

  const { withTenant } = await import('./db.js');
  const radius = await import('./radius.js');
  await withTenant(req.tenant.id, async (c) => {
    if (target === 'active') await radius.activateSubscriber(c, req.tenant.id, s.id);
    // Both off-states use the walled garden: the session drops to a crawl rather
    // than vanishing, so the customer gets a portal page instead of silence.
    else await radius.walledGarden(c, req.tenant.id, s.id);
  }).catch((e) => console.warn('access change: radius not updated —', e?.message ?? e));

  await logActivity(req, s.id, s.account_code, { pause: 'Paused', suspend: 'Suspended', resume: 'Resumed' }[action]);
  { const { queueRouterSync } = await import('./router-queues.js'); queueRouterSync(req.tenant.id, s.router_id); }
  res.json(s);
}));

app.delete('/api/subscribers/:id', requirePermission('clients.delete'), wrap(async (req, res) => {
  // Read the username first: once the row is gone there is nothing to link the
  // RADIUS credentials back to, and a deleted customer whose credentials still
  // authenticate is a customer still getting free service.
  const { rows: [s] } = await pool.query(
    'select pppoe_user, account_code, line_label, router_id from subscribers where tenant_id=$1 and id=$2',
    [req.tenant.id, req.params.id]);
  if (!s) return res.status(404).json({ error: 'No such client' });

  const { rowCount } = await pool.query(
    'delete from subscribers where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  // Reported rather than assumed. This route answered ok:true unconditionally,
  // so a delete blocked by a foreign key looked like it had worked and the row
  // reappeared on the next refresh.
  if (!rowCount) return res.status(409).json({ error: 'Client could not be deleted' });

  // Same cleanup a deleted network node already gets — a wireless link drawn straight to this
  // customer (see NET_REF's 'c:' ref) would otherwise dangle, pointing at a row that is now gone.
  await pool.query('delete from network_links where tenant_id=$1 and (from_ref=$2 or to_ref=$2)', [req.tenant.id, `c:${req.params.id}`]);

  if (s.pppoe_user) {
    const radius = await import('./radius.js');
    await radius.forgetSubscriberCredentials(pool, s.pppoe_user, req.tenant.id);
  }
  // subscriber_id is already gone by the time this runs (on delete set null),
  // so the row is filed under account_code alone — still findable from the
  // account's Activity log even though the line itself no longer exists.
  await logActivity(req, null, s.account_code, 'Service deleted', s.line_label ? `Line "${s.line_label}"` : null);
  { const { queueRouterSync } = await import('./router-queues.js'); queueRouterSync(req.tenant.id, s.router_id); }
  res.json({ ok: true });
}));

// ── money (Payments screen) ───────────────────────
/**
 * The M-Pesa organisation balance on the Payments screen.
 *
 * Safaricom only answers a balance query asynchronously (see accountBalance in
 * payments/daraja.js), so this never waits on it: GET returns the newest balance
 * we have with whether a fresh one is still on its way, and POST /refresh fires
 * a new query. The last good figure is kept even when a later refresh fails, so
 * a bad afternoon at Safaricom does not blank the tile.
 */
app.get('/api/payments/org-balance', requirePermission('payments.view'), wrap(async (req, res) => {
  const { rows: [ok] } = await pool.query(
    `select utility, working, accounts, shortcode, source, coalesce(as_of, received_at) as received_at
       from mpesa_balances
      where tenant_id=$1 and status='ok'
        and shortcode in (select shortcode from tenant_payment_config where tenant_id=$1 and scope='tenant' and shortcode is not null)
      order by coalesce(as_of, received_at) desc limit 1`, [req.tenant.id]);
  const { rows: [last] } = await pool.query(
    `select status, error, requested_at from mpesa_balances
      where tenant_id=$1
        and shortcode in (select shortcode from tenant_payment_config where tenant_id=$1 and scope='tenant' and shortcode is not null)
      order by requested_at desc limit 1`, [req.tenant.id]);
  const pending = last?.status === 'pending' && Date.now() - new Date(last.requested_at).getTime() < 3 * 60 * 1000;

  let cfg = null;
  try { cfg = await config(req.tenant.id, 'daraja'); } catch { cfg = null; }
  const canQuery = !!(cfg?.credentials?.initiator_name && cfg?.credentials?.initiator_password);

  res.json({
    balance: ok ? {
      utility: ok.utility == null ? null : Number(ok.utility),
      working: ok.working == null ? null : Number(ok.working),
      accounts: ok.accounts ?? [],
      shortcode: ok.shortcode,
      source: ok.source,
      receivedAt: ok.received_at,
    } : null,
    pending,
    lastError: last?.status === 'failed' ? last.error : null,
    configured: !!cfg,
    canQuery,
  });
}));

app.post('/api/payments/org-balance/refresh', requirePermission('payments.view'), wrap(async (req, res) => {
  const { rows: [inFlight] } = await pool.query(
    `select 1 from mpesa_balances where tenant_id=$1 and status='pending'
        and requested_at > now() - interval '3 minutes'`, [req.tenant.id]);
  if (inFlight) return res.json({ pending: true });

  let asked;
  try {
    asked = await mpesa.accountBalance(req.tenant.id);
  } catch (e) {
    return res.status(400).json({ error: e?.response?.data?.errorMessage ?? e.message });
  }
  await pool.query(
    'insert into mpesa_balances (tenant_id, shortcode, conversation_id) values ($1,$2,$3)',
    [req.tenant.id, asked.shortcode, asked.conversationId ?? null]);
  res.json({ pending: true });
}));

/**
 * The platform's own paybill balance, for the platform console only: the same read as an ISP's, but of the paybill
 * kept under Payment gateways in /admin, not of anything the platform owner's own ISP portal has.
 */
// Licence prices per country (country-prices.js), for the platform owner.
app.get('/api/platform/country-prices', superAdminOnly, wrap(async (_req, res) => {
  const { allPrices, platformLicenceGateway } = await import('./country-prices.js');
  const all = await allPrices();
  const { rows: counts } = await pool.query(
    "select country, count(*)::int as n from tenants where deleted_at is null group by country").catch(() => ({ rows: [] }));
  const n = Object.fromEntries(counts.map((r) => [String(r.country).trim(), r.n]));
  const rows = [];
  for (const p of Object.values(all)) {
    const gw = p.country === 'KE' ? null : await platformLicenceGateway(p.country);
    rows.push({ ...p, tenants: n[p.country] ?? 0, payWith: p.country === 'KE' ? 'mpesa' : gw?.provider ?? null });
  }
  res.json(rows);
}));
app.put('/api/platform/country-prices/:country', superAdminOnly, wrap(async (req, res) => {
  const { COUNTRIES } = await import('./phone.js');
  const code = String(req.params.country).toUpperCase();
  if (!COUNTRIES[code]) return res.status(404).json({ error: 'Unknown country' });
  const b = req.body ?? {};
  const n = (k, min = 0) => { const v = Number(b[k]); return Number.isFinite(v) && v >= min ? v : null; };
  const vals = [n('pppoeRate'), n('hotspotPct'), n('tier1UpTo', 1), n('tier1Fee'), n('tier2UpTo', 1), n('tier2Fee'), n('tier3Fee'), n('activation')];
  if (vals.some((v) => v == null)) return res.status(400).json({ error: 'Every figure must be a number, zero or more.' });
  if (vals[1] > 100) return res.status(400).json({ error: 'The hotspot share is a percentage: 100 or less.' });
  if (vals[4] <= vals[2]) return res.status(400).json({ error: 'The second band must start above the first.' });
  const currency = String(b.currency || COUNTRIES[code].currency).trim().toUpperCase().slice(0, 3);
  await pool.query(
    `insert into platform_country_prices (country, currency, pppoe_rate, hotspot_pct, tier1_up_to, tier1_fee, tier2_up_to, tier2_fee, tier3_fee, activation_fee, updated_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())
     on conflict (country) do update set currency=excluded.currency, pppoe_rate=excluded.pppoe_rate, hotspot_pct=excluded.hotspot_pct,
       tier1_up_to=excluded.tier1_up_to, tier1_fee=excluded.tier1_fee, tier2_up_to=excluded.tier2_up_to, tier2_fee=excluded.tier2_fee,
       tier3_fee=excluded.tier3_fee, activation_fee=excluded.activation_fee, updated_at=now()`,
    [code, currency, ...vals]);
  const { clearPriceCache } = await import('./country-prices.js');
  clearPriceCache();
  // New ISPs in this country start on these rates; existing ones keep theirs unless asked to move them too.
  let moved = 0;
  if (b.applyToExisting === true) {
    ({ rowCount: moved } = await pool.query(
      'update tenants set pppoe_client_rate=$2, hotspot_commission_pct=$3 where country=$1 and flat_monthly_fee is null', [code, vals[0], vals[1]]));
  }
  res.json({ ok: true, moved });
}));
// A licence payment that came by bank transfer, cash or anything without an automatic confirmation.
app.post('/api/platform/tenant-payments', superAdminOnly, wrap(async (req, res) => {
  const tenantId = String(req.body?.tenantId ?? '');
  const amount = Number(req.body?.amount);
  const reference = String(req.body?.reference ?? '').trim().slice(0, 80);
  if (!tenantId) return res.status(400).json({ error: 'Choose the ISP.' });
  if (!(amount > 0)) return res.status(400).json({ error: 'Enter the amount received.' });
  if (!reference) return res.status(400).json({ error: 'Enter a reference (the bank reference or a note), so it is never counted twice.' });
  const { rows: [t] } = await pool.query('select id from tenants where id=$1', [tenantId]);
  if (!t) return res.status(404).json({ error: 'No such ISP.' });
  const { applyTenantPayment } = await import('./charges.js');
  const r = await applyTenantPayment(tenantId, amount, { method: 'manual', reference: `manual:${reference}`, phone: null });
  res.json({ ok: true, ...r });
}));

// The public page's content, for the platform owner to edit. Stored whole; the page merges it over its defaults.
/**
 * The platform's own mail gateway (/admin → Platform email). Sends for ISPs that have no email of their own (reminders and
 * receipts, up to the free daily limit) and password resets and sign-in links when an ISP's own email does not work.
 * The password is stored encrypted and never returned.
 */
app.get('/api/platform/email', superAdminOnly, wrap(async (_req, res) => {
  const mail = await import('./email.js');
  const { rows } = await pool.query(
    `select purpose, host, port, secure, username, from_name, from_email, enabled, last_error, last_sent_at, updated_at,
            password_enc is not null as has_password from platform_email_gateways`).catch(() => ({ rows: [] }));
  const gateways = Object.fromEntries(mail.PLATFORM_PURPOSES.map((p) => [p, rows.find((r) => r.purpose === p) ?? null]));
  res.json({ gateways, envSet: !!process.env.PLATFORM_SMTP_HOST, dailyLimit: mail.PLATFORM_DAILY_LIMIT });
}));
const platformPurpose = async (req, res) => {
  const mail = await import('./email.js');
  if (mail.PLATFORM_PURPOSES.includes(req.params.purpose)) return req.params.purpose;
  res.status(404).json({ error: 'Unknown gateway.' });
  return null;
};
app.put('/api/platform/email/:purpose', superAdminOnly, wrap(async (req, res) => {
  const purpose = await platformPurpose(req, res);
  if (!purpose) return;
  const secrets = await import('./secrets.js');
  const f = req.body ?? {};
  const host = String(f.host ?? '').trim();
  const fromEmail = String(f.from_email ?? '').trim();
  if (!host) return res.status(400).json({ error: 'Enter the SMTP host, e.g. mail.vibelink.tech.' });
  if (!/^\S+@\S+\.\S+$/.test(fromEmail)) return res.status(400).json({ error: 'Enter the from address, e.g. support@vibelink.tech.' });
  if (f.password && !secrets.configured()) {
    return res.status(400).json({ error: 'APP_SECRET_KEY is not set on the server, so the SMTP password cannot be stored safely.' });
  }
  const port = Number(f.port) || 587;
  const enc = f.password ? secrets.encrypt(String(f.password)) : null;
  const { rows: [c] } = await pool.query(
    `insert into platform_email_gateways (purpose, host, port, secure, username, password_enc, from_name, from_email, enabled, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, coalesce($9, true), now())
     on conflict (purpose) do update set host=excluded.host, port=excluded.port, secure=excluded.secure, username=excluded.username,
       password_enc=coalesce($6, platform_email_gateways.password_enc), from_name=excluded.from_name, from_email=excluded.from_email,
       enabled=excluded.enabled, last_error=null, updated_at=now()
     returning purpose, host, port, secure, username, from_name, from_email, enabled, last_error, last_sent_at, updated_at,
               password_enc is not null as has_password`,
    [purpose, host, port, port === 465, String(f.username ?? '').trim() || null, enc, String(f.from_name ?? '').trim() || null, fromEmail,
      typeof f.enabled === 'boolean' ? f.enabled : null]);
  res.json({ gateway: c });
}));
app.delete('/api/platform/email/:purpose', superAdminOnly, wrap(async (req, res) => {
  const purpose = await platformPurpose(req, res);
  if (!purpose) return;
  await pool.query('delete from platform_email_gateways where purpose=$1', [purpose]);
  res.json({ ok: true });
}));
app.post('/api/platform/email/:purpose/test', superAdminOnly, wrap(async (req, res) => {
  const purpose = await platformPurpose(req, res);
  if (!purpose) return;
  const to = String(req.body?.to ?? '').trim();
  if (!/^\S+@\S+\.\S+$/.test(to)) return res.status(400).json({ error: 'Enter an address to send the test to.' });
  const mail = await import('./email.js');
  const out = await mail.sendPlatformTest(to, purpose);
  if (!out.ok) return res.status(502).json({ error: out.error });
  res.json({ ok: true, sent: to });
}));

app.get('/api/platform/site', superAdminOnly, wrap(async (_req, res) => {
  const { rows: [row] } = await pool.query('select content, updated_at, updated_by from platform_site where id = 1');
  res.json({ content: row?.content ?? null, updatedAt: row?.updated_at ?? null, updatedBy: row?.updated_by ?? null });
}));
app.put('/api/platform/site', superAdminOnly, wrap(async (req, res) => {
  const content = req.body?.content;
  if (!content || typeof content !== 'object' || Array.isArray(content)) return res.status(400).json({ error: 'Nothing to save.' });
  const text = JSON.stringify(content);
  if (text.length > 200000) return res.status(413).json({ error: 'That is too much text for the page (over 200 KB).' });
  const by = req.session?.name ?? req.session?.email ?? null;
  const { rows: [row] } = await pool.query(
    `insert into platform_site (id, content, updated_at, updated_by) values (1, $1, now(), $2)
     on conflict (id) do update set content = excluded.content, updated_at = now(), updated_by = excluded.updated_by
     returning updated_at, updated_by`, [text, by]);
  res.json({ ok: true, updatedAt: row.updated_at, updatedBy: row.updated_by });
}));

app.get('/api/platform/org-balance', superAdminOnly, wrap(async (req, res) => {
  let cfg = null;
  try { cfg = (await platformCollectConfig(req.tenant.id, 'daraja')) ?? (await config(req.tenant.id, 'daraja')); } catch { cfg = null; }
  const code = cfg?.shortcode ?? null;
  const { rows: [ok] } = code ? await pool.query(
    `select utility, working, accounts, shortcode, source, coalesce(as_of, received_at) as received_at
       from mpesa_balances where tenant_id=$1 and shortcode=$2 and status='ok'
      order by coalesce(as_of, received_at) desc limit 1`, [req.tenant.id, code]) : { rows: [] };
  const { rows: [last] } = code ? await pool.query(
    `select status, error, requested_at from mpesa_balances where tenant_id=$1 and shortcode=$2
      order by requested_at desc limit 1`, [req.tenant.id, code]) : { rows: [] };
  const pending = last?.status === 'pending' && Date.now() - new Date(last.requested_at).getTime() < 3 * 60 * 1000;
  res.json({
    balance: ok ? {
      utility: ok.utility == null ? null : Number(ok.utility),
      working: ok.working == null ? null : Number(ok.working),
      accounts: ok.accounts ?? [],
      shortcode: ok.shortcode,
      source: ok.source,
      receivedAt: ok.received_at,
    } : null,
    pending,
    lastError: last?.status === 'failed' ? last.error : null,
    configured: !!cfg,
    canQuery: !!(cfg?.credentials?.initiator_name && cfg?.credentials?.initiator_password),
  });
}));

app.post('/api/platform/org-balance/refresh', superAdminOnly, wrap(async (req, res) => {
  const { rows: [inFlight] } = await pool.query(
    `select 1 from mpesa_balances where tenant_id=$1 and status='pending' and requested_at > now() - interval '3 minutes'`, [req.tenant.id]);
  if (inFlight) return res.json({ pending: true });
  let asked;
  try {
    asked = await mpesa.accountBalance(req.tenant.id, { platform: true });
  } catch (e) {
    return res.status(400).json({ error: e?.response?.data?.errorMessage ?? e.message });
  }
  await pool.query('insert into mpesa_balances (tenant_id, shortcode, conversation_id) values ($1,$2,$3)',
    [req.tenant.id, asked.shortcode, asked.conversationId ?? null]);
  res.json({ pending: true });
}));

app.get('/api/payments', requirePermission('payments.view'), wrap(async (req, res) => {
  const { rows } = await pool.query(`
    select * from (
      select pay.*,
             -- Which bundle a hotspot sale actually paid for — a payment
             -- carried only voucher_id, which named nothing a person could
             -- read on this screen.
             -- The voucher is cleaned up a day after it runs out; the payment keeps its code and package (to_jsonb: works before
             -- the columns exist too).
             coalesce(v.code, to_jsonb(pay)->>'voucher_code') as voucher_code, coalesce(p.title, to_jsonb(pay)->>'plan_title') as plan_title,
             p.rate_down, p.rate_up,
             -- Payments recorded before the payer's number was kept fall back to the number the STK prompt was sent to.
             coalesce(pay.payer_phone, (select sr.phone from stk_requests sr
                                         where sr.tenant_id = pay.tenant_id and sr.checkout_id = pay.payload->>'checkoutId' limit 1)) as payer_phone,
             -- Whose PPPoE account this actually applied to — a payment matched
             -- by account number carried only subscriber_id, so confirming a
             -- specific customer's payment landed meant a database query.
             s.name as customer_name,
             -- The 500-row cap used to apply across every provider mixed together —
             -- a tenant whose hotspot (KopoKopo) volume dwarfs their PPPoE paybill
             -- (Daraja) volume had the cap fill up entirely with KopoKopo rows, so
             -- filtering the screen to "M-Pesa Paybill" could show as few as a
             -- handful of transactions even with thousands actually recorded: they
             -- were real, just crowded out of the list before the filter ever ran.
             -- Ranking within each provider instead means every channel keeps its
             -- own 500 most recent, regardless of how busy any other channel is.
             -- Read per channel with an index (the newest 500 of each), not by ranking every payment the tenant has ever had: that sorted the whole table on
             -- every load and took seconds for a tenant with thousands of payments.
             -- Hotspot sale or PPPoE payment, the same rule the by-site report uses.
             case when pay.voucher_id is not null then 'hotspot'
                  when pay.subscriber_id is not null then 'pppoe'
                  else coalesce(pay.service, 'pppoe') end as kind,
             1 as rn
        from (select distinct provider from payments where tenant_id=$1) pr
        cross join lateral (select * from payments where tenant_id=$1 and provider = pr.provider order by received_at desc limit 500) pay
        left join vouchers v on v.id = pay.voucher_id
        left join plans p on p.id = v.plan_id
        left join subscribers s on s.id = pay.subscriber_id
       where pay.tenant_id=$1
    ) x
    order by received_at desc
    limit 2000`, [req.tenant.id]);        // the 2,000 most recent overall, however many channels there are
  res.json(rows);
}));

/**
 * Transactions by date, for All transactions: the last 4 months unless ?months= asks for more, up to 24. Read by date rather than
 * as "the newest 2,000": a busy paybill passes that in a few weeks. Nothing is ever deleted; this is just the window the screen
 * browses. `kind` splits hotspot sales from PPPoE payments, the same rule the by-site report uses. At most 100,000 rows at once.
 */
const HISTORY_MAX_ROWS = 100000;
app.get('/api/payments/history', requirePermission('payments.view'), wrap(async (req, res) => {
  const months = Math.min(24, Math.max(1, Math.round(Number(req.query.months) || 4)));
  const { rows } = await pool.query(`
    select pay.id, pay.provider, pay.provider_ref, pay.amount, pay.payer_name, pay.raw_account, pay.status, pay.received_at,
           pay.subscriber_id, pay.voucher_id,
           coalesce(pay.payer_phone, (select sr.phone from stk_requests sr
                                       where sr.tenant_id = pay.tenant_id and sr.checkout_id = pay.payload->>'checkoutId' limit 1)) as payer_phone,
           coalesce(v.code, to_jsonb(pay)->>'voucher_code') as voucher_code, coalesce(p.title, to_jsonb(pay)->>'plan_title') as plan_title,
           p.rate_down, p.rate_up, s.name as customer_name,
           case when pay.voucher_id is not null then 'hotspot'
                when pay.subscriber_id is not null then 'pppoe'
                else coalesce(pay.service, 'pppoe') end as kind
      from payments pay
      left join vouchers v on v.id = pay.voucher_id
      left join plans p on p.id = v.plan_id
      left join subscribers s on s.id = pay.subscriber_id
     where pay.tenant_id = $1 and pay.received_at >= now() - make_interval(months => $2::int)
     order by pay.received_at desc
     limit ${HISTORY_MAX_ROWS}`, [req.tenant.id, months]);
  res.set('X-History-Capped', rows.length >= HISTORY_MAX_ROWS ? '1' : '0');
  res.json(rows);
}));

/**
 * Dashboard's "Collected today", "PPPoE income today" and the "Collections by
 * channel · last 7 days" chart — a real date-ranged query, the same fix the
 * Hotspot Revenue screen already got (see the comment just below). Those
 * tiles used to be computed client-side from /api/payments above, which caps
 * at the 500 most recent payments of every kind — fine for a quiet tenant,
 * silently wrong the moment daily volume passes 500: "today" itself starts
 * losing its own earlier transactions, and any day further back than that
 * simply has no rows left in the capped list at all, showing as zero. Both
 * read as "revenue is dropping" when the real numbers are climbing.
 *
 * Day boundaries are Nairobi midnight (nairobiMidnight), not whatever
 * Postgres's own session timezone happens to default to — same reasoning
 * apply.js's ceilToMidnight already gives for why this isn't left to the
 * database to decide.
 */
/**
 * The hotspot half of the dashboard's Active and Online tiles, counted here rather than in the browser.
 *
 * The tiles used to count the vouchers list, which is capped at the newest 1000: a busy site's
 * printed batches and a week of sales push still-running bundles off the end, so the numbers
 * fell short whenever there was a lot of history. Counted in the database it is exact.
 *
 *   active   bundles running now (in use and not expired), plus paid ones not yet signed in to,
 *            which is what the tile means by "paid and valid"
 *   online   of the running ones, those with a RADIUS session seen in the last 15 minutes or the
 *            router's own report in the last 5, plus permanent access codes in use right now.
 *            A TV bound to a bundle is not counted here: it never appears in RADIUS, so there is
 *            no way to tell it is on, and counting it as online for as long as the bundle is valid
 *            is what made the figure too high.
 *   devices  TVs and consoles bound to a running bundle, reported on their own
 */
app.get('/api/dashboard/hotspot', requirePermission('hotspot.view'), wrap(async (req, res) => {
  const { rows: [r] } = await pool.query(
    `select
       (select count(*) from vouchers v
         where v.tenant_id=$1 and v.status='in_use' and (v.expires_at is null or v.expires_at > now()))::int as running,
       (select count(*) from vouchers v
         where v.tenant_id=$1 and v.status='unused'
           and exists (select 1 from payments p where p.voucher_id = v.id and p.status='applied'))::int as paid_unused,
       (select count(*) from vouchers v
         where v.tenant_id=$1 and v.status='in_use' and (v.expires_at is null or v.expires_at > now())
           and (exists (select 1 from radacct a
                          join routers r on r.tenant_id = v.tenant_id and host(r.host) = host(a.nasipaddress)
                         where a.username in (v.code, upper(v.mac::text)) and a.acctstoptime is null
                           and coalesce(a.acctupdatetime, a.acctstarttime) > now() - interval '15 minutes')
             or exists (select 1 from live_sessions l
                         where l.tenant_id = v.tenant_id and l.username = v.code
                           and l.seen_at > now() - interval '5 minutes')))::int as running_online,
       (select count(*) from hotspot_access_codes ac
         where ac.tenant_id=$1 and ac.enabled
           and (exists (select 1 from radacct a
                          join routers r on r.tenant_id = ac.tenant_id and host(r.host) = host(a.nasipaddress)
                         where a.username = ac.username and a.acctstoptime is null
                           and coalesce(a.acctupdatetime, a.acctstarttime) > now() - interval '15 minutes')
             or exists (select 1 from live_sessions l
                         where l.tenant_id = ac.tenant_id and l.username = ac.username
                           and l.seen_at > now() - interval '5 minutes')))::int as access_online,
       (select count(distinct d.mac) from voucher_devices d join vouchers v on v.id = d.voucher_id
         where v.tenant_id=$1 and d.unbound_at is null and v.status='in_use'
           and (v.expires_at is null or v.expires_at > now()))::int as devices`,
    [req.tenant.id]);
  res.json({
    active: r.running + r.paid_unused,
    online: r.running_online + r.access_online,
    devices: r.devices,
  });
}));

app.get('/api/dashboard/collections', requirePermission('payments.view'), wrap(async (req, res) => {
  const now = new Date();
  const todayStart = nairobiMidnight(now, 0);
  const tomorrowStart = nairobiMidnight(now, 1);
  const windowStart = nairobiMidnight(now, -6);   // today plus the 6 days before it — 7 days total

  const { rows } = await pool.query(
    `select received_at, provider, amount, service
       from payments
      where tenant_id=$1 and status='applied' and received_at >= $2 and received_at < $3`,
    [req.tenant.id, windowStart, tomorrowStart]);

  let todayTotal = 0;
  let todayPppoe = 0;
  const todayProviders = new Set();
  const byDay = new Map();   // Nairobi 'YYYY-MM-DD' -> { provider: total }
  // The same days split by what was paid for — hotspot vouchers vs PPPoE
  // accounts — for the breakdown shown when a bar on the dashboard is clicked.
  const byServiceDay = new Map();   // Nairobi 'YYYY-MM-DD' -> { hotspot|pppoe|other: { amount, count } }

  for (const p of rows) {
    const amount = Number(p.amount ?? 0);
    const day = fmtNairobiIso(p.received_at);
    const bucket = byDay.get(day) ?? {};
    bucket[p.provider] = (bucket[p.provider] ?? 0) + amount;
    byDay.set(day, bucket);
    const svc = byServiceDay.get(day) ?? {};
    const kind = p.service === 'pppoe' || p.service === 'hotspot' ? p.service : 'other';
    svc[kind] = { amount: (svc[kind]?.amount ?? 0) + amount, count: (svc[kind]?.count ?? 0) + 1 };
    byServiceDay.set(day, svc);

    if (new Date(p.received_at) >= todayStart) {
      todayTotal += amount;
      todayProviders.add(p.provider);
      // p.service, not "has a subscriber_id and no voucher_id" — a voucher purged
      // by the nightly job (24h after it expires — routine, same-day-or-next for
      // most hotspot vouchers) sets voucher_id back to null, which used to make a
      // genuine hotspot payment look exactly like a PPPoE one here.
      if (p.service === 'pppoe') todayPppoe += amount;
    }
  }

  const days = [];
  for (let i = 6; i >= 0; i--) {
    const iso = fmtNairobiIso(nairobiMidnight(now, -i));
    days.push({ iso, byProvider: byDay.get(iso) ?? {}, byService: byServiceDay.get(iso) ?? {} });
  }

  // "Collected this month" (Payments screen) — a separate query rather than folding
  // into the 7-day window above, since a month can run past 30 days and the point
  // of all this is specifically to stop trusting a capped/windowed list for a total
  // that claims to cover a whole month.
  const { rows: [monthRow] } = await pool.query(
    `select coalesce(sum(amount), 0)::float8 as total, count(*)::int as count
       from payments
      where tenant_id=$1 and status='applied' and received_at >= $2 and received_at < $3`,
    [req.tenant.id, nairobiMonthStart(now), tomorrowStart]);

  // "Collections tracking · last 4 months" (Payments screen) — same story as
  // everything above: was summed client-side from store.mpesaTx, which a tenant
  // doing over 500 payments in a single MONTH (never mind four) blows through
  // before the chart even gets to the second bar.
  const nowNairobi = new Date(now.getTime() + 3 * 3600 * 1000);
  let ly = nowNairobi.getUTCFullYear();
  let lm = nowNairobi.getUTCMonth();   // 0-based
  const last4Ym = [];
  for (let i = 0; i < 4; i++) {
    last4Ym.unshift(`${ly}-${String(lm + 1).padStart(2, '0')}`);
    lm -= 1;
    if (lm < 0) { lm = 11; ly -= 1; }
  }
  const { rows: monthlyRows } = await pool.query(
    `select to_char(received_at at time zone 'Africa/Nairobi', 'YYYY-MM') as ym,
            coalesce(sum(amount), 0)::float8 as total
       from payments
      where tenant_id=$1 and status='applied' and received_at >= $2 and received_at < $3
      group by 1`,
    [req.tenant.id, nairobiMonthStart(new Date(`${last4Ym[0]}-01T12:00:00Z`)), tomorrowStart]);
  const monthlyByYm = Object.fromEntries(monthlyRows.map((r) => [r.ym, r.total]));
  const last4Months = last4Ym.map((ym) => {
    const [y, m] = ym.split('-').map(Number);
    return { year: y, month: m - 1, total: monthlyByYm[ym] ?? 0 };
  });

  res.json({
    today: { total: todayTotal, pppoe: todayPppoe, channels: todayProviders.size },
    days,
    monthToDate: { total: monthRow.total, count: monthRow.count },
    last4Months,
  });
}));

/**
 * Hotspot Revenue screen's actual numbers — a real date-ranged query, not a
 * client-side filter over /api/payments above. That endpoint caps at the
 * 500 most recent payments *of every kind* (PPPoE renewals included), so a
 * tenant with real volume had hotspot sales crowded out of the very data
 * this screen was computing "Hotspot revenue" from — undercounting, and
 * silently worse the longer the selected period claimed to cover. The
 * period selector itself never actually filtered anything either: every
 * period showed the same totals, just under a different label.
 *
 * A second, separate undercount lived here too, past that first fix: an
 * inner join on vouchers, which drops a payment from this report entirely
 * (not just miscounts it) the moment its voucher gets auto-purged — see the
 * comment inline below.
 */
app.get('/api/hotspot/revenue', wrap(async (req, res) => {
  const since = {
    '7d': "now() - interval '7 days'",
    '30d': "now() - interval '30 days'",
    '4m': "now() - interval '4 months'",
    year: "date_trunc('year', now())",
  }[req.query.period] ?? "now() - interval '4 months'";

  // The total/count/avg below deliberately do NOT join vouchers — a voucher
  // purged by the nightly job (jobs.js's purgeExpiredVouchers, 24h after it
  // expires, on by default) sets payments.voucher_id back to null, and an
  // inner join on that column would silently drop the payment from this
  // report entirely rather than merely miscount it. payments.service is
  // set once at apply time and survives the purge, so the real total here
  // no longer shrinks the longer ago a period reaches — only byPlan below
  // still needs the join (a purged voucher's own plan_id genuinely isn't
  // recoverable from anywhere else), so it alone stays a best-effort figure.
  const { rows: [totals] } = await pool.query(
    `select coalesce(sum(amount), 0)::float8 as total, count(*)::int as count
       from payments
      where tenant_id=$1 and status='applied' and service='hotspot'
        and received_at >= ${since}`,
    [req.tenant.id]);

  const { rows: sales } = await pool.query(`
    select v.plan_id, pay.amount
      from payments pay
      join vouchers v on v.id = pay.voucher_id
     where pay.tenant_id=$1 and pay.status='applied' and pay.service='hotspot'
       and pay.received_at >= ${since}`,
    [req.tenant.id]);

  const { rows: plans } = await pool.query(
    `select id, title, price from plans where tenant_id=$1 and service='hotspot'`, [req.tenant.id]);

  const byPlan = new Map(plans.map((p) => [p.id, { title: p.title, price: p.price, sold: 0, revenue: 0 }]));
  for (const s of sales) {
    const row = byPlan.get(s.plan_id);
    if (row) { row.sold += 1; row.revenue += Number(s.amount ?? 0); }
  }

  res.json({
    total: totals.total, count: totals.count,
    avg: totals.count ? Math.round(totals.total / totals.count) : 0,
    byPlan: [...byPlan.values()].sort((a, b) => b.revenue - a.revenue),
  });
}));

/**
 * The Hotspot screen's own Dashboard tab — "Sold today" / "Revenue today" —
 * a third spot with the same bug the main Dashboard and the line above it
 * already had fixed: derived client-side from store.vouchers (capped at
 * 1000, GET /api/vouchers) and store.mpesaTx (capped at 500, GET
 * /api/payments), both of which a genuinely busy hotspot blows through
 * before a single day is out. Real count/sum queries, no cap, bucketed by
 * Nairobi midnight the same way GET /api/dashboard/collections is.
 */
/**
 * Who is behind a device address, a phone number or a code, for support. A phone the router signed in by its address shows up in the router's
 * active list under that address, not under the code, and RouterOS gives no way to show the code there. Paste the address (or part of one) here
 * and get the voucher or access code it belongs to, with the customer's phone, plan and expiry.
 */
/**
 * Everyone connected on the hotspot routers right now, with the code behind each one. A phone the router signed in by its device address
 * appears in the router's own list under that address; here each one is matched back to the voucher or access code it belongs to, so a
 * support call can find its customer without looking addresses up one at a time. Fed by the same router read the presence sync does.
 */
app.get('/api/hotspot/online', requirePermission('hotspot.view'), wrap(async (req, res) => {
  const t = req.tenant.id;
  const { rows: sessions } = await pool.query(
    `select ls.username, host(ls.address) as ip, r.name as router, ls.seen_at
       from live_sessions ls left join routers r on r.id = ls.router_id
      where ls.tenant_id=$1 and ls.service='hotspot' and ls.seen_at > now() - interval '3 minutes'
      order by ls.seen_at desc limit 1000`, [t]);
  const isMac = (u) => /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/i.test(u);
  const macs = [...new Set(sessions.filter((s) => isMac(s.username)).map((s) => s.username.toUpperCase()))];
  const typed = [...new Set(sessions.filter((s) => !isMac(s.username)).map((s) => s.username))];

  const voucherCols = `v.code, v.status, v.expires_at, v.phone, p.title as plan`;
  const byCode = new Map();
  const byMac = new Map();
  const put = (map, key, info, overwrite = false) => { if (overwrite || !map.has(key)) map.set(key, info); };

  if (typed.length) {
    const { rows: vs } = await pool.query(
      `select ${voucherCols} from vouchers v left join plans p on p.id = v.plan_id where v.tenant_id=$1 and v.code = any($2::text[])`, [t, typed]);
    for (const v of vs) put(byCode, v.code, { kind: 'Voucher', code: v.code, phone: v.phone, plan: v.plan, expires_at: v.expires_at });
    const { rows: acs } = await pool.query(
      'select username, label from hotspot_access_codes where tenant_id=$1 and username = any($2::text[])', [t, typed]);
    for (const a of acs) put(byCode, a.username, { kind: 'Access code', code: a.username, label: a.label });
  }
  if (macs.length) {
    // A running voucher first, then the devices added to a voucher, then access codes (remembered, locked, TV / console).
    const { rows: vm } = await pool.query(
      `select upper(v.mac::text) as mac, ${voucherCols} from vouchers v left join plans p on p.id = v.plan_id
        where v.tenant_id=$1 and upper(v.mac::text) = any($2::text[]) and v.status = 'in_use' order by v.created_at`, [t, macs]);
    for (const v of vm) put(byMac, v.mac, { kind: 'Voucher', code: v.code, phone: v.phone, plan: v.plan, expires_at: v.expires_at }, true);
    const { rows: vd } = await pool.query(
      `select upper(d.mac::text) as mac, ${voucherCols} from voucher_devices d join vouchers v on v.id = d.voucher_id left join plans p on p.id = v.plan_id
        where v.tenant_id=$1 and upper(d.mac::text) = any($2::text[]) and v.status = 'in_use' order by d.added_at`, [t, macs]);
    for (const v of vd) put(byMac, v.mac, { kind: 'Voucher', code: v.code, phone: v.phone, plan: v.plan, expires_at: v.expires_at });
    const { rows: am } = await pool.query(
      `select m.mac, ac.username, ac.label from (
          select tenant_id, username, upper(mac) as mac from access_code_auto_macs
          union select tenant_id, username, upper(mac) from hotspot_access_code_macs
          union select tenant_id, username, upper(mac) from access_code_devices) m
        join hotspot_access_codes ac on ac.tenant_id = m.tenant_id and ac.username = m.username
        where m.tenant_id=$1 and m.mac = any($2::text[])`, [t, macs]);
    for (const a of am) put(byMac, a.mac, { kind: 'Access code', code: a.username, label: a.label });
  }

  res.json(sessions.map((s) => {
    const mac = isMac(s.username);
    const info = mac ? byMac.get(s.username.toUpperCase()) : byCode.get(s.username);
    return {
      signed_in_as: s.username, by_address: mac, ip: s.ip, router: s.router, seen_at: s.seen_at,
      code: info?.code ?? (mac ? null : s.username), kind: info?.kind ?? null, label: info?.label ?? null,
      phone: info?.phone ?? null, plan: info?.plan ?? null, expires_at: info?.expires_at ?? null,
    };
  }));
}));

app.get('/api/hotspot/find', requirePermission('hotspot.view'), wrap(async (req, res) => {
  const q = String(req.query.q ?? '').trim();
  if (q.length < 3) return res.json([]);
  const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
  const t = req.tenant.id;
  const { rows: vouchers } = await pool.query(
    `select 'voucher' as kind, v.code, null::text as label, v.status, v.expires_at, v.phone, p.title as plan,
            concat_ws(', ', upper(v.mac::text), (select string_agg(upper(d.mac::text), ', ') from voucher_devices d where d.voucher_id = v.id and d.mac is distinct from v.mac)) as devices
       from vouchers v left join plans p on p.id = v.plan_id
      where v.tenant_id=$1 and (v.code ilike $2 or v.phone ilike $2 or v.mac::text ilike $2
            or exists (select 1 from voucher_devices d where d.voucher_id = v.id and d.mac::text ilike $2))
      order by v.created_at desc limit 20`, [t, like]);
  const { rows: codes } = await pool.query(
    `select 'access code' as kind, ac.username as code, ac.label, case when ac.enabled then 'active' else 'off' end as status, null::timestamptz as expires_at,
            null::text as phone, null::text as plan,
            (select string_agg(m.mac || ' (' || m.how || ')', ', ') from (
               select mac, 'remembered' as how from access_code_auto_macs where tenant_id = ac.tenant_id and username = ac.username
               union select mac, 'locked' from hotspot_access_code_macs where tenant_id = ac.tenant_id and username = ac.username
               union select mac, 'TV / console' from access_code_devices where tenant_id = ac.tenant_id and username = ac.username) m) as devices
       from hotspot_access_codes ac
      where ac.tenant_id=$1 and (ac.username ilike $2 or ac.label ilike $2
            or exists (select 1 from access_code_auto_macs a where a.tenant_id = ac.tenant_id and a.username = ac.username and a.mac ilike $2)
            or exists (select 1 from hotspot_access_code_macs a where a.tenant_id = ac.tenant_id and a.username = ac.username and a.mac ilike $2)
            or exists (select 1 from access_code_devices a where a.tenant_id = ac.tenant_id and a.username = ac.username and a.mac ilike $2))
      order by ac.username limit 20`, [t, like]);
  res.json([...codes, ...vouchers]);
}));

app.get('/api/hotspot/today', requirePermission('hotspot.view'), wrap(async (req, res) => {
  const now = new Date();
  const todayStart = nairobiMidnight(now, 0);
  const tomorrowStart = nairobiMidnight(now, 1);

  const { rows: [rev] } = await pool.query(
    `select coalesce(sum(amount), 0)::float8 as revenue
       from payments
      where tenant_id=$1 and status='applied' and service='hotspot'
        and received_at >= $2 and received_at < $3`,
    [req.tenant.id, todayStart, tomorrowStart]);

  const { rows: [sold] } = await pool.query(
    `select count(*)::int as sold
       from vouchers
      where tenant_id=$1 and created_at >= $2 and created_at < $3`,
    [req.tenant.id, todayStart, tomorrowStart]);

  res.json({ revenue: rev.revenue, sold: sold.sold });
}));

/**
 * Payment monitoring by site — how much each physical router has actually
 * collected, PPPoE and hotspot combined.
 *
 * PPPoE attributes through the subscriber's own router_id, set once at
 * signup/assignment and stable for the life of the line. Hotspot attributes
 * through vouchers.router_id, set from the login page's own ?router= at
 * purchase time (only from the point that was wired up — see schema.sql's
 * comment on the column; a voucher bought before that has nothing to
 * attribute and lands in the "Unassigned" row rather than being silently
 * dropped from the total).
 *
 * Only 'applied' payments — a pending or failed STK attempt collected
 * nothing, and unmatched ones have no subscriber or voucher to attribute
 * through in the first place.
 */
app.get('/api/payments/by-site', requirePermission('payments.view'), wrap(async (req, res) => {
  /**
   * Every applied payment in the period, counted once and attributed to a site where one can be told: a voucher's
   * router for hotspot sales, the client's router for PPPoE. A payment that cannot be attributed (no voucher or client
   * attached, or no router on them) lands in the Unassigned row instead of vanishing, so the rows always add up to what
   * All transactions shows for the same dates. Days are the tenant's own calendar days. The platform's own SMS-credit
   * sales are not site income and are left out.
   */
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? '')) ? String(v) : null);
  const tz = String(req.tenant.timezone ?? 'Africa/Nairobi').split(' ')[0];
  const { rows } = await pool.query(`
    with p as (
      select pay.amount,
             (pay.received_at at time zone $4)::date as day,
             coalesce(s.router_id, v.router_id) as router_id,
             case when pay.voucher_id is not null then 'hotspot'
                  when pay.subscriber_id is not null then 'pppoe'
                  else coalesce(pay.service, 'pppoe') end as kind
        from payments pay
        left join subscribers s on s.id = pay.subscriber_id
        left join vouchers v on v.id = pay.voucher_id
       where pay.tenant_id = $1 and pay.status = 'applied'
         and coalesce(pay.payload->>'type', '') not in ('sms_credit', 'sms_credit_relay')
         and (pay.received_at at time zone $4)::date between coalesce($2::date, date_trunc('month', now() at time zone $4)::date)
                                                          and coalesce($3::date, (now() at time zone $4)::date)
    )
    select to_char(p.day, 'YYYY-MM-DD') as day, p.router_id, r.name as router_name,
           coalesce(sum(p.amount) filter (where p.kind = 'pppoe'), 0) as pppoe_amount,
           count(*) filter (where p.kind = 'pppoe')::int as pppoe_count,
           coalesce(sum(p.amount) filter (where p.kind <> 'pppoe'), 0) as hotspot_amount,
           count(*) filter (where p.kind <> 'pppoe')::int as hotspot_count
      from p left join routers r on r.id = p.router_id
     group by p.day, p.router_id, r.name
     order by p.day`, [req.tenant.id, day(req.query.from), day(req.query.to), tz]);
  res.json(rows);
}));

app.get('/api/invoices', wrap(async (req, res) => {
  const { rows } = await pool.query(
    'select * from invoices where tenant_id=$1 order by due_date desc limit 500', [req.tenant.id]);
  res.json(rows);
}));

/**
 * A "paid" invoice at creation is for recording something already settled —
 * a cash payment taken on-site, a historical invoice being backfilled — not
 * a new charge waiting to be collected. paid is set to the full amount
 * rather than left at 0, since a paid invoice showing "0 of 5000 paid"
 * would read as still owed everywhere the amount/paid pair is displayed.
 */
app.post('/api/invoices', requirePermission('clients.invoices'), wrap(async (req, res) => {
  const { subscriberId, amount, dueDate, reason, planId, paid } = req.body;
  if (!reason || !String(reason).trim()) {
    return res.status(400).json({ error: 'Say what this invoice is for' });
  }
  const isPaid = !!paid;
  const { rows: [i] } = await pool.query(
    `insert into invoices (tenant_id, subscriber_id, plan_id, number, amount, paid, status, due_date, reason)
     values ($1, $2, $3,
             -- No random suffix, no dashes: INV + the date + a per-day
             -- sequence number, so two invoices raised the same day read as
             -- 001/002 rather than an unreadable hex tail nobody could ever
             -- read back over the phone.
             'INV' || to_char(now(),'YYMMDD') ||
               lpad((
                 select count(*) + 1 from invoices
                  where tenant_id=$1 and number like 'INV' || to_char(now(),'YYMMDD') || '%'
               )::text, 3, '0'),
             $4, $5, $6, $7, $8)
     returning *`,
    [req.tenant.id, subscriberId ?? null, planId ?? null, amount,
     isPaid ? amount : 0, isPaid ? 'paid' : 'open', dueDate, String(reason).trim()]);
  res.json(i);
}));

app.put('/api/invoices/:id', requirePermission('clients.invoices'), wrap(async (req, res) => {
  const { amount, dueDate, reason, status } = req.body;
  const { rows: [existing] } = await pool.query(
    'select * from invoices where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!existing) return res.status(404).json({ error: 'No such invoice' });
  if (status && !['open', 'partial', 'paid', 'void'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }
  const { rows: [i] } = await pool.query(
    `update invoices set
       amount = coalesce($3, amount),
       due_date = coalesce($4, due_date),
       reason = coalesce(nullif($5, ''), reason),
       -- Marking an invoice paid by hand (a cash payment, a correction) sets
       -- paid to the full amount too — the same reasoning as create above,
       -- so status and the amount/paid pair never disagree with each other.
       paid = case when $6 = 'paid' then coalesce($3, amount) else paid end,
       status = coalesce(nullif($6, ''), status)
     where id=$1 and tenant_id=$2
     returning *`,
    [req.params.id, req.tenant.id, amount ?? null, dueDate ?? null, reason ?? '', status ?? '']);
  res.json(i);
}));

/**
 * Refused once a real payment has landed against it — deleting the invoice
 * would leave that payments row pointing at nothing, and the money already
 * collected with no record of what it was for. void the invoice instead
 * (PUT status=void) if it needs to stop counting toward what's owed.
 */
app.delete('/api/invoices/:id', requirePermission('clients.invoices'), wrap(async (req, res) => {
  const { rows: [existing] } = await pool.query(
    'select paid from invoices where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!existing) return res.status(404).json({ error: 'No such invoice' });
  if (Number(existing.paid) > 0) {
    return res.status(409).json({
      error: 'This invoice has a payment applied to it — void it instead of deleting, so that payment stays accounted for.',
    });
  }
  await pool.query('delete from invoices where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  res.json({ ok: true });
}));

/**
 * Cashier types in an M-Pesa code by hand, or pastes a statement line.
 * Goes through the same applyPayment funnel as the webhooks, so matching,
 * receipting and idempotency all behave identically.
 */
app.post('/api/payments/manual', requirePermission('payments.apply'), wrap(async (req, res) => {
  const { code, amount, phone, name, account } = req.body;
  if (!code || !amount) return res.status(400).json({ error: 'M-Pesa code and amount are required' });
  const { applyPayment } = await import('./payments/apply.js');
  const out = await applyPayment(req.tenant.id, {
    provider: 'manual_till',
    ref: String(code).trim().toUpperCase(),
    amount: Number(amount),
    phone: phone ? String(phone).replace(/^\+?(?:254)?0?/, '254') : null,
    name: name ?? null,
    rawAccount: account ?? null,
    payload: { source: 'manual', by: req.session?.email ?? 'unknown' },
  });
  res.json(out);
}));

/**
 * Push an STK prompt to a handset from the admin side.
 *
 * The outbound push works with nothing but credentials — the phone rings. The
 * *result* arrives on a webhook, so unless BASE_URL is publicly reachable the
 * request stays 'pending' forever and no payment is applied. We say so in the
 * response rather than letting that look like a failure.
 */
app.post('/api/payments/stk', requirePermission('payments.stk'), wrap(async (req, res) => {
  const { provider = 'daraja', subscriberId, phone, amount, planId } = req.body;
  if (!amount || Number(amount) <= 0) return res.status(400).json({ error: 'Enter an amount' });

  let msisdn = phone;
  let accountRef = req.body.accountRef;
  let subRouterId = null;
  if (subscriberId) {
    const { rows: [s] } = await pool.query(
      'select phone, account_code, router_id from subscribers where tenant_id=$1 and id=$2',
      [req.tenant.id, subscriberId]);
    if (!s) return res.status(404).json({ error: 'subscriber not found' });
    msisdn = msisdn || s.phone;
    accountRef = accountRef || s.account_code;
    subRouterId = s.router_id;
  }
  if (!msisdn) return res.status(400).json({ error: 'No phone number to push to' });
  msisdn = (await msisdnFor(req.tenant.id, msisdn)) ?? String(msisdn).replace(/^\+?(?:254)?0?/, '254');

  const base = process.env.BASE_URL ?? '';
  const callbackReachable = /^https?:\/\//.test(base) && !/localhost|127\.0\.0\.1/.test(base);

  try {
    let checkoutId;
    if (provider === 'kopokopo') {
      const cfg = await import('./db.js').then((m) => m.config(req.tenant.id, 'kopokopo'));
      if (!cfg) return res.status(400).json({ error: 'No kopokopo gateway configured. Add one under Settings → Payment gateways.' });
      if (!planId) return res.status(400).json({ error: 'KopoKopo is hotspot-only — pick a hotspot bundle' });
      const kk = await import('./payments/kopokopo.js');
      checkoutId = await kk.stkPush(req.tenant.id, { phone: msisdn, amount: Number(amount), planId, mac: null, service: 'hotspot' });
    } else {
      // stkPushForSubscriber, not a direct mpesa.stkPush call — this route
      // used to require a Daraja gateway of this tenant's own even when
      // platform-collect was enabled and set up, the same fallback every
      // other charge on the platform (PPPoE renewal, the customer portal)
      // already gets. A tenant like this one, relying entirely on
      // platform-collect, could never charge a subscriber from here at all —
      // "No daraja gateway configured" on an account that was never meant to
      // need one.
      const r = await stkPushForSubscriber(req.tenant.id, {
        phone: msisdn, amount: Number(amount), accountCode: accountRef || 'TOPUP',
        description: 'Account top-up', purpose: { subscriber_id: subscriberId ?? null }, routerId: subRouterId,
      });
      checkoutId = r.checkoutId;
      if (!checkoutId) return res.status(502).json({ error: 'Gateway did not return a checkout id' });
    }
    res.json({
      checkoutId,
      phone: msisdn,
      callbackReachable,
      note: callbackReachable
        ? 'Prompt sent. The result will arrive on the webhook.'
        : `Prompt sent, but BASE_URL is "${base || 'unset'}" so ${provider} cannot reach this server. The handset will show the prompt; the confirmation will not come back and the request stays pending.`,
    });
  } catch (e) {
    res.status(502).json({ error: e.response?.data?.errorMessage ?? e.message });
  }
}));

/** Poll an STK request the admin fired. */
app.get('/api/payments/stk/:checkoutId', requirePermission('payments.view'), wrap(async (req, res) => {
  const { rows: [r] } = await pool.query(
    'select checkout_id, provider, phone, amount, status, result_code, result_desc, created_at from stk_requests where tenant_id=$1 and checkout_id=$2',
    [req.tenant.id, req.params.checkoutId]);
  res.json(r ?? { status: 'unknown' });
}));

/** The codes that were put to M-Pesa lately, and what came of each. An answer can arrive after the Reconcile window has closed. */
app.get('/api/payments/confirmations', requirePermission('payments.view'), wrap(async (req, res) => {
  const dv = await import('./payments/daraja-verify.js');
  await dv.expireConfirmations().catch(() => {});
  const { rows } = await pool.query(
    `select c.id, c.code, c.status, c.detail, c.amount, c.payer, c.account, c.created_at, c.resolved_at, st.name as asked_by
       from mpesa_confirmations c left join staff st on st.id = c.requested_by
      where c.tenant_id = $1 order by c.created_at desc limit 40`, [req.tenant.id]);
  res.json({ can: await dv.canConfirm(req.tenant.id), rows });
}));
/**
 * Import an M-Pesa organisation statement (read in the browser by lib/mpesaStatement.js): every customer payment on it
 * that is not already in the ledger goes through the same applyPayment funnel as a paybill confirmation, so it is
 * matched to its account, renews it and sends the receipt. This is how payments that never reached us (C2B URLs not
 * registered, a webhook outage) are caught up. Sent in batches by the browser so no request runs long.
 * Codes already recorded, from any channel (STK, paybill, typed in by hand), are skipped, so importing the same
 * statement twice changes nothing.
 */
app.post('/api/payments/import-statement', requirePermission('payments.apply'), wrap(async (req, res) => {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows.slice(0, 300) : [];
  if (!rows.length) return res.status(400).json({ error: 'No payments in the statement.' });
  const { applyPayment } = await import('./payments/apply.js');
  const out = { applied: 0, unmatched: 0, duplicate: 0, skipped: 0, amountApplied: 0, lines: [] };
  for (const r of rows) {
    const ref = String(r?.receipt ?? '').trim().toUpperCase();
    const amount = Number(r?.amount);
    if (!/^[A-Z0-9]{10}$/.test(ref) || !(amount > 0) || amount > 1000000) { out.skipped++; continue; }
    const { rows: [have] } = await pool.query('select 1 from payments where tenant_id=$1 and upper(provider_ref)=$2 limit 1', [req.tenant.id, ref]);
    if (have) { out.duplicate++; continue; }
    const digits = String(r?.phone ?? '').replace(/[^0-9]/g, '');
    const phone = digits.length >= 9 ? digits.replace(/^(?:254|0)?/, '254') : null;
    try {
      const result = await applyPayment(req.tenant.id, {
        provider: 'daraja', ref, amount, phone,
        name: r?.name ? String(r.name).slice(0, 120) : null,
        rawAccount: r?.account ? String(r.account).slice(0, 40) : null,
        payload: { source: 'statement', completed: r?.completed ?? null, details: r?.details ?? null, by: req.session?.email ?? 'unknown' },
      });
      if (result?.duplicate) out.duplicate++;
      else if (result?.unmatched) { out.unmatched++; out.lines.push({ ref, amount, account: r?.account ?? null, outcome: 'not matched to an account: under Unmatched' }); }
      else { out.applied++; out.amountApplied += amount; }
    } catch (e) {
      out.skipped++; out.lines.push({ ref, amount, outcome: `not applied: ${e.message}` });
    }
  }
  res.json(out);
}));

/** Paste a block of forwarded M-Pesa SMS; each parseable line is applied. */
app.post('/api/payments/reconcile', requirePermission('payments.apply'), wrap(async (req, res) => {
  const { text } = req.body;
  if (!text?.trim()) return res.status(400).json({ error: 'Paste the statement text first' });
  const { parseMpesaSms } = await import('./payments/manual.js');
  const { applyPayment } = await import('./payments/apply.js');

  const results = { parsed: 0, applied: 0, unmatched: 0, duplicate: 0, skipped: 0, lines: [] };
  const plain = (s) => String(s).replace(/\s+/g, ' ').trim();
  // A plain row also works: "CODE amount phone" (spaces, commas or tabs), for a list copied from the M-Pesa statement.
  const asRow = (line) => {
    const m = /^([A-Z0-9]{10})[\s,;\t]+(?:KES|Ksh)?\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)[\s,;\t]+(\+?[0-9]{9,13})\b/i.exec(line);
    if (!m) return null;
    const digits = m[3].replace(/[^0-9]/g, '');
    return { ref: m[1].toUpperCase(), amount: Number(m[2].replace(/,/g, '')), name: null, rawAccount: null,
             phone: digits.length === 9 ? '254' + digits : digits.replace(/^0/, '254') };
  };
  // Confirm each code with Safaricom first (payments/daraja-verify.js). Nothing is applied on the pasted line's word alone: the amount
  // and the payer are Safaricom's, and a code that was not paid to this account's paybill is refused.
  if (req.body?.verify === true) {
    const dv = await import('./payments/daraja-verify.js');
    const can = await dv.canConfirm(req.tenant.id);
    if (!can.ok) return res.status(400).json({ error: can.why });
    await dv.expireConfirmations().catch(() => {});
    const out = { verified: true, parsed: 0, applied: 0, unmatched: 0, duplicate: 0, skipped: 0, waiting: 0, refused: 0, lines: [] };
    const ids = []; const seen = new Set();
    for (const raw of String(text).split(/\r?\n/).slice(0, 500)) {
      const line = plain(raw);
      if (!line) continue;
      // Besides a forwarded message or "CODE amount phone", a bare code is enough here, optionally with the customer's account number
      // after it: Safaricom supplies the amount and the payer.
      const bare = /^([A-Z0-9]{10})(?:[\s,;\t]+([A-Za-z0-9\-_/.]{1,40}))?$/i.exec(line);
      const tx = parseMpesaSms(line) ?? asRow(line) ?? (bare ? { ref: bare[1].toUpperCase(), rawAccount: bare[2] ?? null, phone: null } : null);
      if (!tx) { out.skipped++; out.lines.push({ line: line.slice(0, 60), outcome: 'unreadable' }); continue; }
      const ref = String(tx.ref).toUpperCase();
      if (seen.has(ref)) continue;
      seen.add(ref);
      out.parsed++;
      const { rows: [have] } = await pool.query('select 1 from payments where tenant_id=$1 and upper(provider_ref)=$2 limit 1', [req.tenant.id, ref]);
      if (have) { out.duplicate++; out.lines.push({ ref, outcome: 'already recorded' }); continue; }
      if (ids.length >= 40) { out.refused++; out.lines.push({ ref, outcome: 'not asked: at most 40 codes at a time. Paste the rest again.' }); continue; }
      try {
        ids.push(await dv.requestConfirmation(req.tenant.id, { code: ref, account: tx.rawAccount ?? null, phone: tx.phone ?? null, staffId: req.session?.staff_id ?? null }));
      } catch (e) {
        out.refused++; out.lines.push({ ref, outcome: e.message });
      }
    }
    for (const r of await dv.awaitConfirmations(ids)) {
      if (r.status === 'pending') { out.waiting++; out.lines.push({ ref: r.code, outcome: 'still waiting for M-Pesa. It is applied by itself when the answer comes; see the list under Reconcile statement.' }); continue; }
      if (r.status === 'applied') out.applied++;
      else if (r.status === 'unmatched') out.unmatched++;
      else if (r.status === 'duplicate') out.duplicate++;
      else out.refused++;
      out.lines.push({ ref: r.code, amount: r.amount, outcome: r.detail });
    }
    return res.json(out);
  }
  for (const raw of String(text).split(/\r?\n/)) {
    const line = plain(raw);
    if (!line) continue;
    const tx = parseMpesaSms(line) ?? asRow(line);
    if (!tx) { results.skipped++; results.lines.push({ line: line.slice(0, 60), outcome: 'unreadable' }); continue; }
    results.parsed++;
    // The same M-Pesa code may already be on file under another channel (the paybill's own confirmation, a till): never apply it twice.
    const { rows: [have] } = await pool.query('select 1 from payments where tenant_id=$1 and provider_ref=$2 limit 1', [req.tenant.id, tx.ref]);
    if (have) { results.duplicate++; results.lines.push({ ref: tx.ref, amount: tx.amount, outcome: 'already recorded' }); continue; }
    const out = await applyPayment(req.tenant.id, { ...tx, provider: 'manual_till', payload: { sms: line, source: 'recovered' } });
    if (out.duplicate) { results.duplicate++; results.lines.push({ ref: tx.ref, amount: tx.amount, outcome: 'already recorded' }); }
    else if (out.unmatched) { results.unmatched++; results.lines.push({ ref: tx.ref, amount: tx.amount, outcome: 'needs a person' }); }
    else if (out.applied) { results.applied++; results.lines.push({ ref: tx.ref, amount: tx.amount, outcome: 'applied, voucher or credit issued' }); }
    else results.lines.push({ ref: tx.ref, amount: tx.amount, outcome: 'recorded' });
  }
  res.json(results);
}));

/**
 * Push an M-Pesa STK prompt to a PPPoE customer's own phone, from the admin
 * side — for the customer who calls in to pay but has no working portal, or
 * an operator collecting on the spot.
 *
 * Daraja (paybill) only, deliberately — never KopoKopo. KopoKopo is gated
 * to hotspot everywhere else in this codebase (the till-based flow, the
 * settings screen's own "hotspot only" note, the database's
 * kopokopo_hotspot_only constraint); this is the same rule applied to the
 * one place a PPPoE STK push is actually initiated by staff rather than
 * the customer's own payment-method choice.
 */
app.post('/api/subscribers/:id/stk', requirePermission('payments.stk'), wrap(async (req, res) => {
  const { rows: [s] } = await pool.query(
    `select s.name, s.phone, s.account_code, s.router_id, coalesce(s.custom_price, p.price) as plan_price
       from subscribers s left join plans p on p.id = s.plan_id
      where s.id=$1 and s.tenant_id=$2`, [req.params.id, req.tenant.id]);
  if (!s) return res.status(404).json({ error: 'not found' });
  if (!s.phone) return res.status(400).json({ error: 'This customer has no phone number on file.' });

  const amount = Number(req.body?.amount) || Number(s.plan_price);
  if (!(amount > 0)) return res.status(400).json({ error: 'Enter an amount, or set a plan for this customer first.' });

  try {
    const { checkoutId } = await stkPushForSubscriber(req.tenant.id, {
      phone: mpesa.normalise(s.phone), amount, accountCode: s.account_code,
      description: `${s.name} — ${s.account_code}`,
      purpose: { subscriber_id: req.params.id }, routerId: s.router_id,
    });
    res.json({ ok: true, phone: s.phone, amount, checkoutId });
  } catch (e) {
    // Never an empty answer: a connection failure (an AggregateError with no message of its own) used to reach the screen as "502 on …".
    const d = e.response?.data;
    const msg = d?.errorMessage ?? d?.ResponseDescription ?? d?.error_message
      ?? (e.message || [e.code, e.errors?.map((x) => x.code || x.message).filter(Boolean).join(', ')].filter(Boolean).join(': '))
      ?? '';
    console.error('stk to subscriber failed:', req.tenant.id, e.response?.status ?? '', e.code ?? '', msg, d ? JSON.stringify(d).slice(0, 300) : '');
    res.status(e.status && e.status < 500 ? e.status : 502).json({
      error: msg ? `M-Pesa said: ${msg}` : 'Could not reach M-Pesa (no answer from Safaricom). Try again in a minute.',
    });
  }
}));

/** Give affected subscribers free days back after an outage. */
app.post('/api/subscribers/compensate', requirePermission('clients.compensate'), wrap(async (req, res) => {
  const { ids = [], days = 1 } = req.body;
  if (!ids.length) return res.status(400).json({ error: 'no subscribers selected' });
  const n = Number(days) || 1;
  // Whole days from the later of now and the current expiry — and for PPPoE,
  // on to Nairobi midnight like every other expiry. A lapsed customer used to
  // get "now plus N days", ending at whatever time of day this was clicked.
  const { ceilToMidnight } = await import('./payments/apply.js');
  const { rows: current } = await pool.query(
    'select id, service, expires_at from subscribers where tenant_id=$1 and id = any($2::uuid[])',
    [req.tenant.id, ids]);
  const rows = [];
  for (const c of current) {
    const base = Math.max(Date.now(), c.expires_at ? new Date(c.expires_at).getTime() : 0);
    let next = new Date(base + n * 86400000);
    if (c.service === 'pppoe') next = ceilToMidnight(next);
    const { rows: [u] } = await pool.query(
      'update subscribers set expires_at=$3 where tenant_id=$1 and id=$2 returning id, name, expires_at, account_code',
      [req.tenant.id, c.id, next]);
    rows.push(u);
  }
  for (const r of rows) await logActivity(req, r.id, r.account_code, 'Extended', `${n} day${n === 1 ? '' : 's'}`);
  res.json({ compensated: rows.length, days: n, rows });
}));

/** Report which required credentials a payment channel is still missing. */
app.post('/api/payment-methods/:provider/test', requireRole('owner'), wrap(async (req, res) => {
  const required = {
    daraja: ['consumer_key', 'consumer_secret', 'passkey'],
    kopokopo: ['client_id', 'client_secret'],
    bankstk: ['bank', 'account', 'token'],
    manual_till: [],
    ...AFRICA_REQUIRED,
  }[req.params.provider];
  if (!required) return res.status(400).json({ error: 'unknown channel' });

  // The row whose Test was pressed: one of this tenant's own, or (platform owner only) a platform gateway.
  const wanted = req.body?.gatewayId;
  const { rows: [cfg] } = wanted
    ? await pool.query(
      `select id, shortcode, credentials from tenant_payment_config
        where id=$1 and provider=$2 and ((tenant_id=$3 and scope='tenant') or (scope='platform' and $4::boolean))`,
      [wanted, req.params.provider, req.tenant.id, !!req.session?.is_super_admin])
    : await pool.query(
    // A tenant can hold more than one gateway per provider now (e.g. an
    // ordinary Daraja paybill plus a dedicated platform-collect one) — this
    // tests the default, same as config() would pick for an ordinary charge.
    'select id, shortcode, credentials from tenant_payment_config where tenant_id=$1 and provider=$2 and scope = \'tenant\' order by is_default desc, id limit 1',
    [req.tenant.id, req.params.provider]);
  if (!cfg) return res.status(404).json({ error: 'Not configured yet — save credentials first.' });

  const creds = cfg.credentials ?? {};
  const missing = required.filter((k) => !String(creds[k] ?? '').trim());
  if (!cfg.shortcode) missing.unshift('shortcode');
  if (missing.length) {
    return res.json({ ok: false, shortcode: cfg.shortcode, missing, note: 'Incomplete configuration' });
  }

  /**
   * Fields being present is not the same as Safaricom/KopoKopo accepting
   * them — this used to be the whole test, and a paybill could show
   * "complete" for weeks with consumer credentials that were simply wrong,
   * only surfacing at Register URLs with a bare "Invalid Access Token" and
   * no earlier warning. An OAuth token request costs nothing and touches no
   * real customer, unlike an STK push, so it is safe to do live here.
   */
  if (req.params.provider === 'daraja' || req.params.provider === 'kopokopo') {
    const mod = req.params.provider === 'daraja' ? mpesa : kk;
    const auth = await mod.testAuth(req.tenant.id);
    return res.json({
      ok: auth.ok, shortcode: cfg.shortcode, missing: [],
      note: auth.ok ? (auth.note ?? 'Credentials accepted') : typeof auth.error === 'string' && req.params.provider === 'daraja' ? auth.error : `Safaricom/KopoKopo rejected these credentials: ${JSON.stringify(auth.error)}`,
    });
  }

  if (AFRICA_PROVIDERS.includes(req.params.provider)) {
    const problem = await testAfricaCredentials(req.params.provider, cfg.id, creds);
    return res.json({
      ok: !problem, shortcode: cfg.shortcode, missing: [],
      note: problem ? `The provider rejected these credentials: ${problem}` : 'Credentials accepted',
    });
  }

  res.json({ ok: true, shortcode: cfg.shortcode, missing: [], note: 'All required credentials present' });
}));

/** The confirmation URL a tenant pastes into Flutterwave / Paystack / AzamPay / Yo! so payments reach us. */
app.get('/api/payment-gateways/:id/webhook-url', requirePermission('payment_gateways.edit'), wrap(async (req, res) => {
  const { rows: [g] } = await pool.query(
    'select id, provider, credentials from tenant_payment_config where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!g || !AFRICA_PROVIDERS.includes(g.provider)) return res.status(404).json({ error: 'not found' });
  res.json({ url: await africaWebhookUrl(g), provider: g.provider });
}));

app.get('/api/settlements', requirePermission('payments.view'), wrap(async (req, res) => {
  const { rows } = await pool.query(
    'select * from settlements where tenant_id=$1 order by created_at desc', [req.tenant.id]);
  res.json(rows);
}));

/** Cancel a payout Safaricom never confirmed: it goes back to be paid again. Only after 15 minutes. */
app.post('/api/settlements/:id/cancel', requirePermission('payments.request_payout'), wrap(async (req, res) => {
  const { cancelPayout } = await import('./jobs.js');
  try {
    const r = await cancelPayout(req.params.id, { tenantId: req.tenant.id, by: req.session?.name ?? 'staff', minAgeMinutes: 15 });
    res.json({ ok: true, ...r });
  } catch (e) { res.status(e.status ?? 500).json({ error: e.message }); }
}));

/** Payouts sent to Safaricom that have not been confirmed, across every tenant. */
app.get('/api/platform/settlements/in-flight', superAdminOnly, wrap(async (_req, res) => {
  const { rows } = await pool.query(
    `select s.id, s.tenant_id, t.name as tenant, s.amount, s.fee, s.method, s.conversation_id,
            coalesce(s.sent_at, s.created_at) as since, t.settlement_phone
       from settlements s join tenants t on t.id = s.tenant_id
      where s.status='processing' order by 6`);
  res.json(rows);
}));

/**
 * Every completed (or failed) payout to a tenant — the historical counterpart to /in-flight above,
 * which only ever shows what's still stuck. What the platform has actually paid OUT, tenant by
 * tenant: money collected on their behalf (platform_collect_enabled) and settled to their own bank
 * or till.
 */
app.get('/api/platform/payouts', superAdminOnly, wrap(async (req, res) => {
  const tenantId = req.query.tenantId ? String(req.query.tenantId) : null;
  const { rows } = await pool.query(
    `select s.id, s.tenant_id, t.name as tenant, s.amount, s.fee, s.method, s.status, s.reference, s.note,
            coalesce(s.settled_at, s.created_at) as at
       from settlements s join tenants t on t.id = s.tenant_id
      where s.status in ('paid','failed') and ($1::uuid is null or s.tenant_id=$1)
      order by at desc
      limit 500`,
    [tenantId]);
  res.json(rows);
}));

/**
 * Every payment a tenant has made TO the platform — the other direction from payouts above: their
 * own licence/statement fees, settled through applyTenantPayment (charges.js). What actually pays
 * down a tenant_charges statement, not what the statement itself says is owed.
 */
app.get('/api/platform/pay-ins', superAdminOnly, wrap(async (req, res) => {
  const tenantId = req.query.tenantId ? String(req.query.tenantId) : null;
  const { rows } = await pool.query(
    `select p.id, p.tenant_id, t.name as tenant, p.amount, p.method, p.reference, p.phone, p.created_at as at
       from tenant_payments p join tenants t on t.id = p.tenant_id
      where $1::uuid is null or p.tenant_id=$1
      order by p.created_at desc
      limit 500`,
    [tenantId]);
  res.json(rows);
}));

/**
 * A third kind of platform income, alongside payouts/pay-ins above: a tenant buying more SMS credit
 * (see /api/sms/buy-credits and daraja.js's 'sms_credit' purpose). The money lands as a regular
 * `payments` row under the platform OWNER's own tenant_id — that is whose Daraja credentials the STK
 * push actually went out on — with the real buyer named in payload.for_tenant, so it is looked up
 * there rather than by tenant_id directly.
 */
app.get('/api/platform/sms-revenue', superAdminOnly, wrap(async (req, res) => {
  const { rows } = await pool.query(
    // A sale relayed from a sibling deployment (vibelink.co.ke) has no tenant here: it is named by where it came from.
    `select p.id, (p.payload->>'for_tenant')::uuid as tenant_id,
            coalesce(t.name, case when p.payload->>'type' = 'sms_credit_relay' then 'vibelink.' || coalesce(p.payload->>'source', 'co.ke') end, 'Unknown tenant') as tenant,
            (p.payload->>'quantity')::int as quantity, p.amount, p.payer_phone as phone, p.provider_ref as reference,
            p.applied_at as at
       from payments p
       left join tenants t on t.id = (p.payload->>'for_tenant')::uuid
      where p.payload->>'type' in ('sms_credit', 'sms_credit_relay')
      order by p.applied_at desc
      limit 500`);
  res.json(rows);
}));

/**
 * What a platform-collect tenant has had come in, what has actually been paid out to them, and what
 * is still sitting with the platform waiting to go — the running total behind the single 'pending'
 * settlements row each tenant accrues into (accrueSettlement, payments/apply.js) plus whatever is
 * mid-flight with Safaricom ('processing') or already confirmed ('paid'). 'cancelled'/'failed' rows
 * are excluded on purpose: that money was already folded back into a fresh pending row (cancelPayout,
 * jobs.js), so counting them too would double it.
 *
 * `settled` is the gross amount accrued for a paid settlement, not what actually reached the tenant's
 * phone/till/bank — a 'tiered' settlement_fee_mode tenant has Safaricom's own B2C fee deducted first
 * (sendPayout, jobs.js), so `settled_fees` is broken out separately: settled - settled_fees is the real
 * net amount sent.
 */
app.get('/api/platform/tenant-balances', superAdminOnly, wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select t.id as tenant_id, t.name as tenant,
            coalesce(sum(s.amount) filter (where s.status = 'paid'), 0) as settled,
            coalesce(sum(s.fee) filter (where s.status = 'paid'), 0) as settled_fees,
            coalesce(sum(s.amount) filter (where s.status in ('pending', 'processing')), 0) as remaining,
            coalesce(sum(s.amount) filter (where s.status in ('paid', 'pending', 'processing')), 0) as collected
       from tenants t
       left join settlements s on s.tenant_id = t.id
      where t.platform_collect_enabled and t.deleted_at is null
      group by t.id, t.name
     having coalesce(sum(s.amount) filter (where s.status in ('paid', 'pending', 'processing')), 0) > 0
      order by t.name`);
  res.json(rows);
}));

app.post('/api/platform/settlements/:id/cancel', superAdminOnly, wrap(async (req, res) => {
  const { cancelPayout } = await import('./jobs.js');
  try {
    const r = await cancelPayout(req.params.id, { by: req.session?.name ?? 'platform owner' });
    res.json({ ok: true, ...r });
  } catch (e) { res.status(e.status ?? 500).json({ error: e.message }); }
}));

/** It did reach the tenant (seen in the M-Pesa portal): record it as paid, with the receipt. */
app.post('/api/platform/settlements/:id/mark-paid', superAdminOnly, wrap(async (req, res) => {
  const receipt = String(req.body?.receipt ?? '').trim();
  if (!receipt) return res.status(400).json({ error: 'Enter the M-Pesa receipt number.' });
  const { rowCount } = await pool.query(
    `update settlements set status='paid', settled_at=now(), reference=$2, note=$3 where id=$1 and status='processing'`,
    [req.params.id, receipt, `Marked paid by ${req.session?.name ?? 'platform owner'} — confirmed in the M-Pesa portal`]);
  if (!rowCount) return res.status(400).json({ error: 'That payout is not waiting any more.' });
  res.json({ ok: true });
}));

/**
 * On-demand payout, instead of waiting for the 2am settleTenants sweep — see
 * jobs.js's payoutTenantNow for the actual B2C call and its failure modes
 * (nothing pending, below the KES 100 minimum, no settlement_phone set, or
 * the platform payout account missing). Those all come back as a normal
 * 400/503 with a message meant to be shown directly, not logged.
 */
app.post('/api/settlements/payout', requirePermission('payments.request_payout'), wrap(async (req, res) => {
  try {
    const result = await payoutTenantNow(req.tenant.id, req.body?.amount);
    res.json(result);
  } catch (e) {
    // This catch previously swallowed everything silently — a failed payout
    // showed up only in the browser's response body, nowhere in server logs,
    // which is exactly the gap that made a real Safaricom rejection here
    // indistinguishable from a session/auth problem without opening
    // DevTools. e.response?.data carries Safaricom's own error body when
    // this came from an axios call (b2c()), which e.message alone does not.
    console.error('POST /api/settlements/payout →', req.tenant.id, e.status ?? 500, e.message,
      e.response?.data ? JSON.stringify(e.response.data) : '');
    res.status(e.status ?? 500).json({ error: e.message });
  }
}));

// ── catalogue: plans and tariffs ──────────────────
app.get('/api/plans', requirePermission('tariffs.view'), wrap(async (req, res) => {
  const { service } = req.query;
  const { rows } = await pool.query(
    `select p.*, coalesce(
              (select array_agg(ps.router_id) from plan_sites ps where ps.plan_id = p.id),
              '{}') as site_ids
       from plans p
      where p.tenant_id=$1 and p.active ${service ? 'and p.service=$2' : ''}
      order by p.price`,
    service ? [req.tenant.id, service] : [req.tenant.id]);
  res.json(rows);
}));

app.post('/api/plans', requirePermission('tariffs.create'), wrap(async (req, res) => {
  const { service = 'hotspot', title, price: p, durationMin, devices = 1,
          rateDown, rateUp, dataCapMb, radiusProfile, routerIds, visible, contentionRatio, deviceClass, audience } = req.body;
  const { rows: [row] } = await pool.query(
    `insert into plans (tenant_id, service, title, price, duration_min, devices,
       rate_down, rate_up, data_cap_mb, radius_profile, visible, contention_ratio, device_class, audience)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) returning *`,
    [req.tenant.id, service, title, p, durationMin, devices,
     rateDown ?? 0, rateUp ?? 0, dataCapMb ?? null, radiusProfile ?? `${service}-${title}`,
     visible ?? true, contentionRatio ?? 1, deviceClass === 'tv' ? 'tv' : 'normal', ['ftth', 'fttb'].includes(audience) ? audience : 'all']);

  const sites = Array.isArray(routerIds) ? routerIds.filter(Boolean) : [];
  if (sites.length) {
    await pool.query(
      `insert into plan_sites (plan_id, router_id)
       select $1, r.id from routers r where r.tenant_id=$2 and r.id = any($3::uuid[])`,
      [row.id, req.tenant.id, sites]);
  }
  // The login page bakes in the top hotspot bundles at fetch time, so a new
  // one is invisible on the captive portal until this runs.
  if (service === 'hotspot') {
    repushHotspotLoginPage(req.tenant.id);
    // A new plan is a new router profile (hs-cookie-<minutes>[-d<devices>]). Without it on the router, codes of this plan are
    // accepted by RADIUS and then refused by the router, which does not know the profile. Create it on every hotspot router now,
    // not at the next Configure.
    syncPlanDeviceProfile(req.tenant.id, row).then((r) => { if (!r.synced) console.warn('new plan profile not on:', (r.failed ?? []).join(', ')); })
      .catch((e) => console.warn('new plan profile:', e.message));
  }
  res.json({ ...row, site_ids: sites });
}));

/**
 * A hotspot plan's device count (or length) decides which router profile its codes log in under (hs-cookie-<minutes>[-d<n>]),
 * and that profile's shared-users is what lets a second device in. Changing the count on a plan therefore has to do two
 * things in order, or codes already sold keep refusing the second device (or are cut off by a profile the router lacks):
 * make sure the profile exists on every hotspot router, then move the plan's live codes onto it. If any router cannot be
 * reached the codes are left on their current profile and the caller is told, rather than risk pointing them at a
 * profile that router does not have.
 */
async function syncPlanDeviceProfile(tenantId, plan) {
  const { hotspotCookieProfile, ensureHotspotProfiles } = await import('./radius.js');
  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  const { rows: routers } = await pool.query(
    `select id, name, host, api_port, service_user, service_password_enc from routers
      where tenant_id=$1 and role in ('hotspot','both') and service_user is not null and service_password_enc is not null`, [tenantId]);
  const { rows: [hs] } = await pool.query('select multi_device, idle_timeout_sec, bind_mac from hotspot_settings where tenant_id=$1', [tenantId]);
  const failed = [];
  for (const rt of routers) {
    let conn;
    try {
      conn = await ros.connect({
        host: String(rt.host).split('/')[0], port: rt.api_port ?? 8728,
        user: rt.service_user, password: secrets.decrypt(rt.service_password_enc), timeoutSec: 8,
      });
      await ensureHotspotProfiles(conn, pool, tenantId, hs);
    } catch (e) {
      failed.push(rt.name);
    } finally {
      if (conn) ros.close(conn);
    }
  }
  if (failed.length) return { synced: false, failed };
  await pool.query(
    `update radreply set value = $3
      where tenant_id = $1 and attribute = 'Mikrotik-Group'
        and username in (select code from vouchers where plan_id = $2 and status <> 'expired')`,
    [tenantId, plan.id, hotspotCookieProfile(plan.duration_min, plan.devices)]);
  return { synced: true, failed: [] };
}

app.put('/api/plans/:id', requirePermission('tariffs.edit'), wrap(async (req, res) => {
  const { rows: [before] } = await pool.query('select devices, duration_min, service from plans where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  const { title, price: p, durationMin, devices, rateDown, rateUp, dataCapMb, routerIds, visible, contentionRatio, deviceClass, audience } = req.body ?? {};
  const { rows: [row] } = await pool.query(
    `update plans set
       title        = coalesce(nullif($3,''), title),
       price        = coalesce($4, price),
       duration_min = coalesce($5, duration_min),
       devices      = coalesce($6, devices),
       rate_down    = coalesce($7, rate_down),
       rate_up      = coalesce($8, rate_up),
       -- Explicit null clears the cap, so distinguish "not sent" from "cleared".
       data_cap_mb  = case when $9::text = 'keep' then data_cap_mb else $10::bigint end,
       visible      = coalesce($11, visible),
       contention_ratio = coalesce($12, contention_ratio),
       device_class = coalesce($13, device_class),
       audience     = coalesce($14, audience),
       updated_at   = now()
     where id=$1 and tenant_id=$2 returning *`,
    [req.params.id, req.tenant.id, title ?? '', p ?? null, durationMin ?? null,
     devices ?? null, rateDown ?? null, rateUp ?? null,
     dataCapMb === undefined ? 'keep' : 'set', dataCapMb ?? null,
     visible ?? null, contentionRatio ?? null, deviceClass === 'tv' || deviceClass === 'normal' ? deviceClass : null,
     ['all', 'ftth', 'fttb'].includes(audience) ? audience : null]);
  if (!row) return res.status(404).json({ error: 'No such plan' });
  // The device count or length changed on a hotspot plan: bring the routers and the codes already sold along with it.
  let profileSync = null;
  if (row.service === 'hotspot' && before && (Number(before.devices) !== Number(row.devices) || Number(before.duration_min) !== Number(row.duration_min))) {
    profileSync = await syncPlanDeviceProfile(req.tenant.id, row).catch((e) => ({ synced: false, failed: [], error: e.message }));
  }

  // routerIds undefined means "field wasn't sent" — leave the sites alone.
  // An explicit array (including []) replaces the set wholesale: [] is how
  // the form says "share with every site again."
  let siteIds;
  if (routerIds !== undefined) {
    const sites = Array.isArray(routerIds) ? routerIds.filter(Boolean) : [];
    await pool.query('delete from plan_sites where plan_id=$1', [row.id]);
    if (sites.length) {
      await pool.query(
        `insert into plan_sites (plan_id, router_id)
         select $1, r.id from routers r where r.tenant_id=$2 and r.id = any($3::uuid[])`,
        [row.id, req.tenant.id, sites]);
    }
    siteIds = sites;
  } else {
    const { rows: siteRows } = await pool.query(
      'select router_id from plan_sites where plan_id=$1', [row.id]);
    siteIds = siteRows.map((r) => r.router_id);
  }
  if (row.service === 'hotspot') repushHotspotLoginPage(req.tenant.id);
  res.json({ ...row, site_ids: siteIds, profileSync });
}));

/**
 * Delete a plan for real, or say precisely why it cannot go.
 *
 * This flipped `active=false` and answered ok. The plan left the list, so it
 * looked deleted, and the row stayed in the database for ever — which is not
 * what anybody pressing Delete believes is happening.
 *
 * Three things reference a plan, and they are not equal. Customers on it are
 * the operator's to move, so refuse and say how many. Invoices and vouchers are
 * records of money: deleting the plan would blank the plan on a bill that was
 * already sent. That row has to stay, and the honest thing is to say so rather
 * than either lying about a delete or destroying a receipt.
 */
app.delete('/api/plans/:id', requirePermission('tariffs.delete'), wrap(async (req, res) => {
  const { rows: [p] } = await pool.query(
    'select id, title, service from plans where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  if (!p) return res.status(404).json({ error: 'No such plan' });

  const { rows: [use] } = await pool.query(`
    select (select count(*) from subscribers where tenant_id=$1 and plan_id=$2)::int subs,
           (select count(*) from vouchers    where tenant_id=$1 and plan_id=$2)::int vouchers,
           (select count(*) from invoices    where tenant_id=$1 and plan_id=$2)::int invoices`,
    [req.tenant.id, p.id]);

  if (use.subs) {
    return res.status(409).json({
      error: `${use.subs} client${use.subs === 1 ? ' is' : 's are'} on "${p.title}". Move them to `
        + 'another plan first, then delete it.',
    });
  }

  if (use.invoices || use.vouchers) {
    // Kept, and said so. Hiding it and reporting success is how the operator
    // ends up believing the database is smaller than it is.
    await pool.query('update plans set active=false where tenant_id=$1 and id=$2',
      [req.tenant.id, p.id]);
    if (p.service === 'hotspot') repushHotspotLoginPage(req.tenant.id);
    return res.json({
      ok: true,
      kept: true,
      message: `"${p.title}" is off the list, but the record itself has to stay: it is named on `
        + `${use.invoices} invoice${use.invoices === 1 ? '' : 's'} and ${use.vouchers} `
        + `voucher${use.vouchers === 1 ? '' : 's'}. Deleting it would blank the plan on bills `
        + 'that have already been issued.',
    });
  }

  const { rowCount } = await pool.query(
    'delete from plans where tenant_id=$1 and id=$2', [req.tenant.id, p.id]);
  if (!rowCount) return res.status(409).json({ error: 'The plan could not be deleted' });
  if (p.service === 'hotspot') repushHotspotLoginPage(req.tenant.id);
  res.json({ ok: true, deleted: 1 });
}));

app.put('/api/tariffs/:id', requirePermission('tariffs.edit'), wrap(async (req, res) => {
  const { title, price: p, speedDown, speedUp, fairUse } = req.body;
  const { rows: [t] } = await pool.query(
    `update tariffs set title=coalesce($3,title), price=coalesce($4,price),
       speed_down=coalesce($5,speed_down), speed_up=coalesce($6,speed_up), fair_use=$7
     where tenant_id=$1 and id=$2 returning *`,
    [req.tenant.id, req.params.id, title ?? null, p ?? null, speedDown ?? null, speedUp ?? null, fairUse ?? null]);
  if (!t) return res.status(404).json({ error: 'not found' });
  res.json(t);
}));

// Deleted, not deactivated. Nothing in the schema references a tariff, so
// there is no history to protect and no reason to keep a row the operator has
// asked to be rid of. It used to flip `active=false`, which emptied the screen
// and left the row behind forever.
app.delete('/api/tariffs/:id', requirePermission('tariffs.delete'), wrap(async (req, res) => {
  const { rowCount } = await pool.query(
    'delete from tariffs where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'No such tariff' });
  res.json({ ok: true, deleted: rowCount });
}));

// ── vouchers (Hotspot -> Vouchers) ────────────────
/**
 * status='in_use' means a voucher's clock has started and it has not yet
 * expired — a customer who is "active," in the sense of having paid and
 * still being entitled to connect. It says nothing about whether they are
 * connected *right now*: a guest who walked off with a live voucher still
 * reads in_use for the rest of its duration. The Hotspot dashboard's "Live
 * sessions" table used in_use as a proxy for online, so an operator saw
 * every currently-valid code as "connected," not only the ones actually on
 * the network — the same distinction /api/subscribers already draws
 * between an active subscription and being online, applied here the same
 * way: radacct for an open, recently-updated session, live_sessions for
 * what a router answered when last asked.
 */
/**
 * Data moved through this tenant's routers in the last 24 hours, and per hour for
 * the chart. Counted from the moment this was switched on, so the first day shows
 * `since` — the start of what has been counted so far.
 */
app.get('/api/usage/24h', wrap(async (req, res) => {
  let t = { bytes_in: 0, bytes_out: 0, hotspot: 0, since: null };
  let hours = [];
  try {
    try {
      ({ rows: [t] } = await pool.query(
        `select coalesce(sum(bytes_in), 0) as bytes_in, coalesce(sum(bytes_out), 0) as bytes_out,
                coalesce(sum(hotspot_bytes), 0) as hotspot, min(bucket) as since
           from usage_buckets where tenant_id = $1 and bucket >= now() - interval '24 hours'`, [req.tenant.id]));
    } catch (e) {
      if (e.code !== '42703') throw e;
      // hotspot_bytes is not there yet — the migration has not run since it was added.
      ({ rows: [t] } = await pool.query(
        `select coalesce(sum(bytes_in), 0) as bytes_in, coalesce(sum(bytes_out), 0) as bytes_out,
                0 as hotspot, min(bucket) as since
           from usage_buckets where tenant_id = $1 and bucket >= now() - interval '24 hours'`, [req.tenant.id]));
    }
    ({ rows: hours } = await pool.query(
      `select date_trunc('hour', bucket) as hour, sum(bytes_in + bytes_out) as bytes
         from usage_buckets where tenant_id = $1 and bucket >= now() - interval '24 hours'
        group by 1 order by 1`, [req.tenant.id]));
  } catch (e) {
    if (e.code !== '42P01') throw e;        // table not created yet: nothing counted
  }
  res.json({
    bytes_in: Number(t.bytes_in), bytes_out: Number(t.bytes_out),
    total: Number(t.bytes_in) + Number(t.bytes_out), hotspot: Number(t.hotspot), since: t.since,
    hours: hours.map((h) => ({ hour: h.hour, bytes: Number(h.bytes) })),
  });
}));

app.get('/api/vouchers', requirePermission('hotspot.view'), wrap(async (req, res) => {
  const { rows } = await pool.query(`
    select v.*,
           /**
            * A device added through "Adding a TV or console?" never touches
            * RADIUS at all — it is a static ip-binding on the router, not a
            * hotspot login, so radacct and live_sessions (both keyed on the
            * code as a RADIUS username) never see it and it always read as
            * offline here despite genuinely having a live, working
            * connection. There is no traffic-based signal available for an
            * ip-bound device without polling its router on every list load,
            * so this treats "bound, and the voucher itself is still valid"
            * as the online signal for that case — which is the honest
            * answer to what an operator actually wants to know: is this
            * customer's access currently live, not literally "sent a packet
            * in the last few minutes."
            */
           (a.framedipaddress is not null or live.username is not null
             or (dev.mac is not null and v.status = 'in_use'
                 and (v.expires_at is null or v.expires_at > now()))) as online,
           dev.mac as device_mac, dev.label as device_label,
           -- Which bundle this code actually was, and at what speed — a
           -- voucher only ever carried plan_id, an id an operator cannot
           -- read, so the table had no way to say what somebody bought.
           p.title as plan_title, p.rate_down, p.rate_up, p.data_cap_mb,
           -- What this visitor has actually used, read from RADIUS accounting (the code
           -- they typed, and the device's own MAC login) rather than the stored counter,
           -- which only ever moved for capped bundles.
           round((coalesce(vu.bytes, 0) + coalesce((select sum(vd.bytes_up + vd.bytes_down) from voucher_devices vd where vd.voucher_id = v.id), 0)) / 1048576.0, 1) as data_used_mb,
           -- The M-Pesa/KopoKopo reference that paid for this code, for the
           -- same reason a receipt names the transaction it came from.
           pay.provider_ref as mpesa_ref, pay.provider as pay_provider
      -- The newest 1,000 first, then the per-voucher lookups for those only (they ran for every voucher before the limit).
      from (select * from vouchers where tenant_id=$1 order by created_at desc limit 1000) v
      left join plans p on p.id = v.plan_id
      left join payments pay on pay.voucher_id = v.id
      left join lateral (
        select framedipaddress from radacct
         where username = v.code
           and acctstoptime is null
           and coalesce(acctupdatetime, acctstarttime) > now() - interval '15 minutes'
         order by acctstarttime desc limit 1) a on true
      left join lateral (
        select username from live_sessions
         where tenant_id = v.tenant_id and username = v.code
           and seen_at > now() - interval '5 minutes') live on true
      left join lateral (
        select mac, label from voucher_devices where voucher_id = v.id
         order by added_at desc limit 1) dev on true
      left join lateral (
        select sum(coalesce(ra.acctinputoctets, 0) + coalesce(ra.acctoutputoctets, 0)) as bytes
          from radacct ra
         where ra.username in (v.code, upper(v.mac::text))
           and exists (select 1 from routers rr where rr.tenant_id = v.tenant_id and rr.host = ra.nasipaddress)
           and (v.starts_at is null or ra.acctstarttime >= v.starts_at - interval '1 minute')) vu on true
     where v.tenant_id=$1
     order by v.created_at desc
     limit 1000`, [req.tenant.id]);
  res.json(rows);
}));

/** Generate a batch by hand — the usual path is a payment landing in apply.js. */
app.post('/api/vouchers', requirePermission('hotspot.vouchers'), wrap(async (req, res) => {
  const { planId, count = 1, batch } = req.body;
  const { issueVoucherAccess } = await import('./radius.js');
  const { withTenant } = await import('./db.js');
  const made = await withTenant(req.tenant.id, async (c) => {
    const out = [];
    for (let i = 0; i < Math.min(Number(count) || 1, 500); i++) {
      const v = await issueVoucherAccess(c, req.tenant.id, planId, null, null, { startOnLogin: true });
      if (batch) await c.query('update vouchers set batch=$2 where id=$1', [v.id, batch]);
      out.push(v);
    }
    return out;
  });
  res.json(made);
}));

// Loyalty points for hotspot visitors (see loyalty.js).
registerLoyalty(app, { pool, requirePermission, wrap });
// Ctrl K: search what the screens have not loaded (search.js). Each kind is checked against the staff member's role.
registerSearch(app, { pool, wrap });
// The "Today" home screen's figures (today.js), each part by the staff member's role.
registerToday(app, { pool, wrap });
// Customer experience scores (experience.js).
registerExperience(app, { pool, requirePermission, wrap });
// Online sign-up, staff side (signup.js). The public /join routes are registered with the other public pages.
registerSignup(app, { pool, tenantByHost, wrap, requirePermission, limiter: pollLimiter, stkLimiter, msisdnFor, stkPushForSubscriber, staffOnly: true });
// Hotspot visitor wallets, staff side (visitor-wallet.js).
registerVisitorWallet(app, { pool, requirePermission, wrap });

/**
 * Text vouchers to a number typed in: the codes just generated for somebody who is not here, or a few picked from
 * the list. A single code is sent with a tap-to-connect link; several go out a few to a message, so a long list is
 * not one huge text. Spends the tenant's SMS balance like any other message. Answers how many messages went out.
 */
app.post('/api/vouchers/send-sms', requirePermission('hotspot.vouchers'), wrap(async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter((x) => typeof x === 'string').slice(0, 200) : [];
  const phone = String(req.body?.phone ?? '').trim();
  const digits = phone.replace(/[^0-9]/g, '');
  if (!ids.length) return res.status(400).json({ error: 'Pick at least one code.' });
  if (digits.length < 9 || digits.length > 13) return res.status(400).json({ error: 'Enter a valid phone number.' });

  const { rows } = await pool.query(
    `select v.code, p.title as plan from vouchers v left join plans p on p.id = v.plan_id
      where v.tenant_id = $1 and v.id = any($2::uuid[]) order by v.created_at, v.code`,
    [req.tenant.id, ids]);
  if (!rows.length) return res.status(404).json({ error: 'Those codes were not found.' });

  const sms = await import('./sms.js');
  const org = await sms.orgVars(req.tenant.id);
  const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();
  const loginLink = req.tenant.subdomain ? `https://${req.tenant.subdomain}.${root}/hotspot/login.html` : null;
  const company = org.company || req.tenant.name || 'WiFi';

  const messages = [];
  if (rows.length === 1) {
    const [v] = rows;
    messages.push(`${company} WiFi: your code is ${v.code}${v.plan ? ` (${v.plan})` : ''}.${loginLink ? ` Tap to connect: ${loginLink}?code=${v.code}` : ' Type it on the login page to connect.'}`);
  } else {
    const plans = [...new Set(rows.map((r) => r.plan).filter(Boolean))];
    for (let i = 0; i < rows.length; i += 4) {
      const chunk = rows.slice(i, i + 4).map((r) => r.code).join(', ');
      messages.push(`${company} WiFi codes${plans.length === 1 ? ` (${plans[0]})` : ''}: ${chunk}.${loginLink ? ` Type one here to connect: ${loginLink}` : ' Type one on the login page to connect.'}`);
    }
  }

  let sent = 0;
  for (const body of messages) {
    const r = await sms.send(req.tenant.id, phone, 'custom', { ...org, body }).catch(() => null);
    if (r?.ok === true) sent++;
  }
  res.json({ ok: sent > 0, messages: messages.length, sent, codes: rows.length });
}));

/**
 * Kick every device bound to one of these vouchers via the picker (a TV/
 * console let in through the ip-binding bypass, never through RADIUS at
 * all) before the voucher rows disappear — same reasoning as
 * forgetVoucherAccess just below, and the same unbind jobs.js's
 * expireAndSuspend already uses for a natural expiry. Deleting the voucher
 * row alone leaves a bypassed MAC exactly as browsing as it was the moment
 * before: RouterOS decided that MAC gets through the instant it first saw
 * the ip-binding, and keeps forwarding its traffic under that decision
 * until something explicitly tells the router to stop — no code in our
 * database naming that MAC is not the same thing as telling the router.
 * Best-effort like every other unbind in this codebase: an unreachable
 * router must not block the delete the operator actually asked for.
 */
async function unbindVoucherDevices(tenantId, voucherIds) {
  if (!voucherIds.length) return;
  const { rows: devices } = await pool.query(
    `select dv.mac, r.host, r.api_port, r.service_user, r.service_password_enc
       from voucher_devices dv
       join routers r on r.id = dv.router_id
      where dv.voucher_id = any($1::uuid[]) and r.tenant_id = $2
        and r.service_user is not null and r.service_password_enc is not null`,
    [voucherIds, tenantId]);
  if (!devices.length) return;

  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  for (const d of devices) {
    let conn;
    try {
      const password = secrets.decrypt(d.service_password_enc);
      conn = await ros.connect({
        host: String(d.host).split('/')[0], port: d.api_port ?? 8728,
        user: d.service_user, password, timeoutSec: 8,
      });
      await ros.unbindDeviceByMac(conn, { mac: d.mac });
    } catch (e) {
      console.warn('unbindVoucherDevices: failed for', d.mac, '—', e.message);
    } finally {
      if (conn) ros.close(conn);
    }
  }
}

/**
 * Delete vouchers, and the access they carry.
 *
 * A voucher's code is a RADIUS username: issuing one writes radcheck and
 * radreply rows keyed by the code. Deleting only the voucher row left those
 * behind, so the code still authenticated — the voucher was gone from every
 * screen and the guest holding it stayed online indefinitely, with nothing in
 * the UI to explain who they were.
 *
 * The codes have to be read before the rows go, because afterwards there is
 * nothing left to say which credentials belonged to them.
 */
app.post('/api/vouchers/delete', requirePermission('hotspot.delete'), wrap(async (req, res) => {
  const { ids = [] } = req.body;
  const { rows: doomed } = await pool.query(
    'select code, mac from vouchers where tenant_id=$1 and id = any($2::uuid[])', [req.tenant.id, ids]);

  await unbindVoucherDevices(req.tenant.id, ids);

  const { rowCount } = await pool.query(
    'delete from vouchers where tenant_id=$1 and id = any($2::uuid[])', [req.tenant.id, ids]);

  const { forgetVoucherAccess } = await import('./radius.js');
  const revoked = await forgetVoucherAccess(pool, doomed.map((v) => v.code), req.tenant.id, doomed.map((v) => v.mac));
  res.json({ deleted: rowCount, revoked });
}));

/** Free a voucher from the device it is tied to, so the customer can use it on another device. */
app.post('/api/vouchers/clear-device', requirePermission('hotspot.vouchers'), wrap(async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter((x) => typeof x === 'string').slice(0, 500) : [];
  if (!ids.length) return res.status(400).json({ error: 'no vouchers selected' });
  const { clearVoucherDevices } = await import('./radius.js');
  const { withTenant } = await import('./db.js');
  const out = await withTenant(req.tenant.id, (c) => clearVoucherDevices(c, req.tenant.id, ids));
  const { disconnectVoucherSession } = await import('./radius.js');
  for (const k of out.toKick) {
    await disconnectVoucherSession(pool, k.host, k.secret, k.code).then(() => { out.kicked += 1; }).catch(() => {});
  }
  delete out.toKick;
  res.json(out);
}));

/** Extra time for the selected vouchers (after an outage). */
app.post('/api/vouchers/compensate', requirePermission('hotspot.compensate'), wrap(async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.slice(0, 5000) : [];
  const hours = Number(req.body?.hours);
  if (!ids.length) return res.status(400).json({ error: 'no vouchers selected' });
  if (!(hours > 0) || hours > 24 * 365) return res.status(400).json({ error: 'hours must be a positive number' });
  const { extendVouchers } = await import('./radius.js');
  const { withTenant } = await import('./db.js');
  const out = await withTenant(req.tenant.id, (c) => extendVouchers(c, req.tenant.id, ids, Math.round(hours * 60)));
  res.json(out);
}));

app.post('/api/vouchers/purge-expired', requirePermission('hotspot.delete'), wrap(async (req, res) => {
  const { rows: doomed } = await pool.query(
    "select id, code, mac from vouchers where tenant_id=$1 and status='expired'", [req.tenant.id]);

  await unbindVoucherDevices(req.tenant.id, doomed.map((v) => v.id));

  const { rowCount } = await pool.query(
    "delete from vouchers where tenant_id=$1 and status='expired'", [req.tenant.id]);
  const { forgetVoucherAccess } = await import('./radius.js');
  const revoked = await forgetVoucherAccess(pool, doomed.map((v) => v.code), req.tenant.id, doomed.map((v) => v.mac));
  res.json({ deleted: rowCount, revoked });
}));

/**
 * Permanent, staff-issued hotspot logins — "Lounge WiFi", "Staff WiFi" — as
 * distinct from a voucher: no expiry, no purchase behind them, sharable by
 * design via their own max_devices cap (RouterOS shared-users, via a
 * dedicated hs-shared-<N> profile — see ensureHotspotProfiles/
 * ensureAccessCodeRadius in radius.js) rather than the tenant-wide
 * hotspot_settings.multi_device toggle vouchers use.
 */
app.get('/api/hotspot/access-codes', requirePermission('hotspot.view'), wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select ac.*, p.title as plan_title, p.rate_up, p.rate_down,
            -- Devices on this code right now. radacct has no tenant column, so its
            -- sessions are tied to this tenant through the router they came in on;
            -- the greatest of that and the router's own poll, since both describe
            -- the same sessions and adding them would count a device twice.
            greatest(
              (select count(distinct coalesce(a.callingstationid, a.acctuniqueid))
                 from radacct a
                 join routers r on r.host = a.nasipaddress and r.tenant_id = ac.tenant_id
                where a.username = ac.username and a.acctstoptime is null
                  and coalesce(a.acctupdatetime, a.acctstarttime) > now() - interval '15 minutes'),
              (select count(*) from live_sessions l
                where l.tenant_id = ac.tenant_id and l.username = ac.username
                  and l.seen_at > now() - interval '5 minutes')
            )::int as online,
            (select count(*) from hotspot_access_code_macs m where m.tenant_id = ac.tenant_id and m.username = ac.username)::int as locked_count
       from hotspot_access_codes ac
       left join plans p on p.id = ac.plan_id
      where ac.tenant_id=$1
      order by ac.created_at desc`,
    [req.tenant.id]);
  res.json(rows);
}));

/** The one speed every access code follows, if one is set. */
app.get('/api/hotspot/access-codes-speed', requirePermission('hotspot.view'), wrap(async (req, res) => {
  const { rows: [h] } = await pool.query('select access_down_kbps, access_up_kbps from hotspot_settings where tenant_id=$1', [req.tenant.id]);
  const { rows: [n] } = await pool.query('select count(*)::int as n from hotspot_access_codes where tenant_id=$1', [req.tenant.id]);
  res.json({ downKbps: h?.access_down_kbps ?? null, upKbps: h?.access_up_kbps ?? null, codes: n.n });
}));

/**
 * One speed for all access codes. Saved as the tenant's speed for access codes, and every existing code is put on it:
 * a speed of its own or a bundle picked for a code is cleared so it follows this instead. Codes made later with no
 * speed chosen follow it too. Devices already connected keep their old speed until they reconnect.
 */
app.post('/api/hotspot/access-codes-speed', requirePermission('hotspot.vouchers'), wrap(async (req, res) => {
  const down = Math.round(Number(req.body?.speedDownMbps) * 1000);
  const up = Math.round(Number(req.body?.speedUpMbps) * 1000);
  if (!(down >= 64 && down <= 1000000 && up >= 64 && up <= 1000000)) {
    return res.status(400).json({ error: 'Give both a download and an upload speed, between 0.1 and 1000 Mbps.' });
  }
  await pool.query(
    `insert into hotspot_settings (tenant_id, access_down_kbps, access_up_kbps) values ($1,$2,$3)
     on conflict (tenant_id) do update set access_down_kbps = excluded.access_down_kbps, access_up_kbps = excluded.access_up_kbps`,
    [req.tenant.id, down, up]);
  // Disabled codes are excluded: their RADIUS row was already removed
  // (forgetAccessCode), and re-running ensureAccessCodeRadius on them here
  // would silently switch a paused code back on the moment someone applies
  // a platform-wide speed change, which is not what "disabled" is supposed
  // to mean. They keep whatever speed they had; it takes effect again if
  // and when they're re-enabled.
  const { rows } = await pool.query(
    `update hotspot_access_codes set plan_id = null, rate_down_kbps = null, rate_up_kbps = null
      where tenant_id=$1 and enabled returning id`, [req.tenant.id]);
  const { withTenant } = await import('./db.js');
  const radius = await import('./radius.js');
  await withTenant(req.tenant.id, async (c) => { for (const r of rows) await radius.ensureAccessCodeRadius(c, req.tenant.id, r.id); });
  res.json({ ok: true, updated: rows.length, downKbps: down, upKbps: up });
}));

app.post('/api/hotspot/access-codes', requirePermission('hotspot.vouchers'), wrap(async (req, res) => {
  const { label, username, password, maxDevices, planId, speedDownMbps, speedUpMbps, lockMac } = req.body;
  if (!String(label ?? '').trim()) return res.status(400).json({ error: 'Give this code a label' });
  // A speed typed in, in Mbps (decimals allowed: 0.5 = 512 kbps). Both or neither.
  const hasSpeed = (speedDownMbps ?? '') !== '' || (speedUpMbps ?? '') !== '';
  let downKbps = null;
  let upKbps = null;
  if (hasSpeed) {
    downKbps = Math.round(Number(speedDownMbps) * 1000);
    upKbps = Math.round(Number(speedUpMbps) * 1000);
    if (!(downKbps >= 64 && downKbps <= 1000000 && upKbps >= 64 && upKbps <= 1000000)) {
      return res.status(400).json({ error: 'Give both a download and an upload speed, between 0.1 and 1000 Mbps.' });
    }
  }
  // As short as two characters: a code for a lounge or a staff room that people
  // type by hand. Short means guessable, which is the operator's call to make.
  if (!/^[A-Za-z0-9]{2,12}$/.test(String(username ?? ''))) {
    return res.status(400).json({ error: 'Username must be 2-12 letters/digits' });
  }
  if (!/^[A-Za-z0-9]{2,12}$/.test(String(password ?? ''))) {
    return res.status(400).json({ error: 'Password must be 2-12 letters/digits' });
  }
  // A code's login lives in the same RADIUS table as every voucher and PPPoE
  // customer. Writing it over one of theirs would change that person's password,
  // and the odds of a clash are far higher with two characters than with eight.
  const { rows: [taken] } = await pool.query(
    'select 1 from radcheck where tenant_id=$1 and username=$2 limit 1', [req.tenant.id, username]);
  if (taken) {
    // Is the name really in use, or only left behind (rows of a voucher, customer or access code that no longer exists)? Say who has it;
    // clear it only when nothing owns it, so a real login is never overwritten.
    const { rows: [owner] } = await pool.query(
      `select case
                when exists (select 1 from vouchers where tenant_id=$1 and code=$2) then 'a voucher with that code'
                when exists (select 1 from subscribers where tenant_id=$1 and pppoe_user=$2) then 'a customer with that PPPoE username'
                when exists (select 1 from hotspot_access_codes where tenant_id=$1 and username=$2) then 'another access code'
                else null end as who`, [req.tenant.id, username]);
    if (owner?.who) return res.status(409).json({ error: `That username is already used by ${owner.who} — pick another.` });
    await pool.query('delete from radcheck where tenant_id=$1 and username=$2', [req.tenant.id, username]);
    await pool.query('delete from radreply where tenant_id=$1 and username=$2', [req.tenant.id, username]);
  }
  const devices = Math.round(Number(maxDevices));
  if (!Number.isFinite(devices) || devices < 1 || devices > 50) {
    return res.status(400).json({ error: 'Max devices must be between 1 and 50' });
  }
  let row;
  try {
    ({ rows: [row] } = await pool.query(
      `insert into hotspot_access_codes (tenant_id, label, username, password, max_devices, plan_id, rate_down_kbps, rate_up_kbps, lock_mac)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *`,
      [req.tenant.id, label.trim(), username, password, devices, hasSpeed ? null : (planId || null), downKbps, upKbps, !!lockMac]));
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'That username is already in use — pick another.' });
    throw e;
  }
  const { withTenant } = await import('./db.js');
  const radius = await import('./radius.js');
  await withTenant(req.tenant.id, (c) => radius.ensureAccessCodeRadius(c, req.tenant.id, row.id));
  // Best-effort: the router-side hs-shared-<N> profile this code's Mikrotik-
  // Group names is only actually created on the next Configure/heal cycle —
  // pushing now means a router already Configured picks it up immediately
  // rather than the code silently failing to log anyone in until then.
  repushHotspotConfigToAllRouters(req.tenant.id);
  res.json(row);
}));

/**
 * Pause/resume a code, or change its device cap or speed, without deleting
 * and recreating it (which would mean a new username/password every time).
 *
 * Disabling removes its RADIUS credentials outright (forgetAccessCode) —
 * the same as a delete, minus actually losing the row — so a paused code
 * really does stop working immediately rather than merely being hidden.
 * Re-enabling writes them back with whatever speed/device cap it currently
 * has. Editing speed on an already-disabled code just updates the row; it
 * takes effect the next time it's enabled, not before.
 */
app.patch('/api/hotspot/access-codes/:id', requirePermission('hotspot.vouchers'), wrap(async (req, res) => {
  const { rows: [existing] } = await pool.query(
    'select * from hotspot_access_codes where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  if (!existing) return res.status(404).json({ error: 'not found' });

  const sets = [];
  const vals = [req.tenant.id, req.params.id];
  const set = (col, val) => { vals.push(val); sets.push(`${col}=$${vals.length}`); };

  if ('enabled' in req.body) set('enabled', !!req.body.enabled);
  if ('lockMac' in req.body) set('lock_mac', !!req.body.lockMac);

  if ('maxDevices' in req.body) {
    const devices = Math.round(Number(req.body.maxDevices));
    if (!Number.isFinite(devices) || devices < 1 || devices > 50) {
      return res.status(400).json({ error: 'Max devices must be between 1 and 50' });
    }
    set('max_devices', devices);
  }

  if ('planId' in req.body || 'speedDownMbps' in req.body || 'speedUpMbps' in req.body) {
    const hasSpeed = (req.body.speedDownMbps ?? '') !== '' || (req.body.speedUpMbps ?? '') !== '';
    if (hasSpeed) {
      const downKbps = Math.round(Number(req.body.speedDownMbps) * 1000);
      const upKbps = Math.round(Number(req.body.speedUpMbps) * 1000);
      if (!(downKbps >= 64 && downKbps <= 1000000 && upKbps >= 64 && upKbps <= 1000000)) {
        return res.status(400).json({ error: 'Give both a download and an upload speed, between 0.1 and 1000 Mbps.' });
      }
      set('rate_down_kbps', downKbps);
      set('rate_up_kbps', upKbps);
      set('plan_id', null);
    } else {
      set('plan_id', req.body.planId || null);
      set('rate_down_kbps', null);
      set('rate_up_kbps', null);
    }
  }

  if (!sets.length) return res.status(400).json({ error: 'nothing to update' });

  const { rows: [row] } = await pool.query(
    `update hotspot_access_codes set ${sets.join(', ')} where tenant_id=$1 and id=$2 returning *`, vals);

  const radius = await import('./radius.js');
  if (row.enabled) {
    const { withTenant } = await import('./db.js');
    await withTenant(req.tenant.id, async (c) => {
      await radius.ensureAccessCodeRadius(c, req.tenant.id, row.id);
      // Locked to devices: the devices that sign in by themselves start over, so only the ones the lock learns can use the code.
      if (row.lock_mac && !existing.lock_mac) await radius.dropAccessCodeAutoMacs(c, req.tenant.id, row.username);
      else await radius.refreshAccessCodeAutoMacs(c, req.tenant.id, row.username);
    });
  } else {
    await radius.forgetAccessCode(pool, req.tenant.id, row.username);
    unbindAccessCodeDevices(req.tenant.id, row.username).catch(() => {});
  }
  repushHotspotConfigToAllRouters(req.tenant.id);
  res.json(row);
}));

/** Lock every access code to its devices, or turn the lock off for all of them (one button). */
app.post('/api/hotspot/access-codes-lock', requirePermission('hotspot.vouchers'), wrap(async (req, res) => {
  const lock = req.body?.lock === true;
  const { rowCount } = await pool.query(
    'update hotspot_access_codes set lock_mac=$2 where tenant_id=$1 and lock_mac is distinct from $2', [req.tenant.id, lock]);
  if (lock) await (await import('./radius.js')).dropAccessCodeAutoMacs(pool, req.tenant.id);
  res.json({ ok: true, locked: lock, changed: rowCount });
}));

/** Forget every device saved against this organisation's access codes, so each code starts learning its devices again. */
app.delete('/api/hotspot/access-codes-macs', requirePermission('hotspot.vouchers'), wrap(async (req, res) => {
  const { rowCount } = await pool.query('delete from hotspot_access_code_macs where tenant_id=$1', [req.tenant.id]);
  await (await import('./radius.js')).dropAccessCodeAutoMacs(pool, req.tenant.id);
  res.json({ ok: true, removed: rowCount });
}));

/** TVs and consoles added to an access code from the Add TV / console page. */
app.get('/api/hotspot/access-codes/:id/devices', requirePermission('hotspot.view'), wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select d.mac, d.label, d.added_at from access_code_devices d
       join hotspot_access_codes ac on ac.tenant_id = d.tenant_id and ac.username = d.username
      where ac.tenant_id=$1 and ac.id=$2 order by d.added_at`, [req.tenant.id, req.params.id]);
  res.json(rows);
}));

app.delete('/api/hotspot/access-codes/:id/devices', requirePermission('hotspot.vouchers'), wrap(async (req, res) => {
  const { rows: [ac] } = await pool.query('select username from hotspot_access_codes where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  if (!ac) return res.status(404).json({ error: 'not found' });
  const mac = String(req.query.mac ?? '').toUpperCase() || null;
  await unbindAccessCodeDevices(req.tenant.id, ac.username, mac);
  res.json({ ok: true });
}));

/** The devices an access code is locked to (the first ones that logged in with it). */
app.get('/api/hotspot/access-codes/:id/macs', requirePermission('hotspot.view'), wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select m.mac, m.first_seen from hotspot_access_code_macs m
       join hotspot_access_codes ac on ac.tenant_id = m.tenant_id and ac.username = m.username
      where ac.tenant_id=$1 and ac.id=$2 order by m.first_seen`, [req.tenant.id, req.params.id]);
  res.json(rows);
}));

/** Forget one device (?mac=…) or all of them, so others can take the places. Anyone connected stays on until they reconnect. */
app.delete('/api/hotspot/access-codes/:id/macs', requirePermission('hotspot.vouchers'), wrap(async (req, res) => {
  const mac = String(req.query.mac ?? '').toUpperCase();
  const { rowCount } = await pool.query(
    `delete from hotspot_access_code_macs m using hotspot_access_codes ac
      where ac.tenant_id=$1 and ac.id=$2 and m.tenant_id = ac.tenant_id and m.username = ac.username
        and ($3 = '' or m.mac = $3)`, [req.tenant.id, req.params.id, mac]);
  const { rows: [owner] } = await pool.query('select username from hotspot_access_codes where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  if (owner) await (await import('./radius.js')).dropAccessCodeAutoMacs(pool, req.tenant.id, owner.username, mac || null);
  res.json({ removed: rowCount });
}));

app.delete('/api/hotspot/access-codes/:id', requirePermission('hotspot.delete'), wrap(async (req, res) => {
  const { rows: [row] } = await pool.query(
    'delete from hotspot_access_codes where tenant_id=$1 and id=$2 returning username',
    [req.tenant.id, req.params.id]);
  if (!row) return res.status(404).json({ error: 'not found' });
  await pool.query('delete from hotspot_access_code_macs where tenant_id=$1 and username=$2', [req.tenant.id, row.username]);
  unbindAccessCodeDevices(req.tenant.id, row.username).catch(() => {});
  const radius = await import('./radius.js');
  await radius.forgetAccessCode(pool, req.tenant.id, row.username);
  res.json({ ok: true });
}));

// ── staff (Staff & roles) ─────────────────────────
app.get('/api/staff', wrap(async (req, res) => {
  const { role } = req.query;
  // platform_admin is our own standing maintenance login — never shown to the tenant.
  // Never password_hash either — nothing on this screen has a use for it,
  // and there's no reason to put a password hash on the wire on every load.
  const { rows } = await pool.query(
    `select id, tenant_id, name, phone, email, role, username, last_seen, is_super_admin, verification_token
       from staff where tenant_id=$1 and role<>'platform_admin' ${role ? 'and role=$2' : ''} order by name`,
    role ? [req.tenant.id, role] : [req.tenant.id]);
  res.json(rows);
}));

/**
 * Everything the "Staff ID" badge needs, including the photo — kept off the
 * plain list above (photo_data is a data: URI, easily a few hundred KB) so
 * loading the whole staff list never has to carry every photo along with
 * it just to render names in a table.
 */
/** The signed-in staff member's own ID card (MyStaffId in the office, field and sales apps). Same fields as below, plus whether it is valid. */
app.get('/api/me/id-card', requirePermission('staff.own_id'), wrap(async (req, res) => {
  if (!req.session?.staff_id) return res.status(404).json({ error: 'No staff ID for this login' });
  const { rows: [s] } = await pool.query(
    `select s.name, s.role, s.photo_data, s.verification_token, coalesce(hr.employment_status, 'active') as employment_status,
            hr.employee_no, hr.hired_at, hr.badge_expires_at, (select case when logo_mime is null then null else 'data:' || logo_mime || ';base64,' || encode(logo, 'base64') end from tenants where id = s.tenant_id) as logo_data
       from staff s left join hr_profiles hr on hr.staff_id = s.id
      where s.id=$1 and s.tenant_id=$2`, [req.session.staff_id, req.tenant.id]);
  if (!s) return res.status(404).json({ error: 'not found' });
  const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();
  res.json({
    name: s.name, role: s.role, photoData: s.photo_data, company: req.tenant.name, companyPhone: req.tenant.support_phone,
    logoData: s.logo_data ? s.logo_data.replace(/\s+/g, '') : null,
    employeeNo: s.employee_no, issuedAt: s.hired_at, expiresAt: s.badge_expires_at, active: s.employment_status === 'active',
    verifyUrl: `https://${req.tenant.subdomain}.${root}/verify-staff/${s.verification_token}`,
  });
}));

app.get('/api/staff/:id/id-card', requirePermission('staff.view'), wrap(async (req, res) => {
  const { rows: [s] } = await pool.query(
    `select s.name, s.role, s.phone, s.photo_data, s.verification_token,
            hr.employee_no, hr.hired_at, hr.badge_expires_at, (select case when logo_mime is null then null else 'data:' || logo_mime || ';base64,' || encode(logo, 'base64') end from tenants where id = s.tenant_id) as logo_data
       from staff s
       left join hr_profiles hr on hr.staff_id = s.id
      where s.id=$1 and s.tenant_id=$2`,
    [req.params.id, req.tenant.id]);
  if (!s) return res.status(404).json({ error: 'not found' });
  const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();
  res.json({
    name: s.name, role: s.role, phone: s.phone, photoData: s.photo_data,
    logoData: s.logo_data ? s.logo_data.replace(/\s+/g, '') : null,
    company: req.tenant.name, companyPhone: req.tenant.support_phone,
    employeeNo: s.employee_no, issuedAt: s.hired_at, expiresAt: s.badge_expires_at,
    verifyUrl: `https://${req.tenant.subdomain}.${root}/verify-staff/${s.verification_token}`,
  });
}));

/**
 * Invite a new staff member — a plain insert, never an update.
 *
 * This used to upsert on (tenant_id, phone): a phone number that collided
 * with an *existing* staff member's — including, once, the tenant's own
 * owner account — silently overwrote that person's name, email and role
 * with whatever the new invite typed in, rather than creating a second
 * row. There is no legitimate "re-invite to update someone" flow in the
 * product that ever relied on that (createStaff is only ever called from
 * the invite form, never as an edit) — it was pure risk with nothing to
 * show for it. A collision on phone, email or username is now rejected
 * outright, by name, before anything is written.
 */
app.post('/api/staff', requirePermission('staff.create'), wrap(async (req, res) => {
  const { name, phone, email, role = 'support' } = req.body;
  if (!name || !phone) return res.status(400).json({ error: 'name and phone are required' });
  // Only a real role, and only an owner can make another owner — otherwise anyone
  // allowed to add staff (a manager, say) could invite themselves an owner.
  if (!ROLES.includes(role)) return res.status(400).json({ error: 'Unknown role.' });
  if (role === 'owner' && req.session?.role !== 'owner' && !req.session?.is_super_admin) {
    return res.status(403).json({ error: 'Only an owner can add another owner.' });
  }

  const { rows: [phoneClash] } = await pool.query(
    'select name from staff where tenant_id=$1 and phone=$2', [req.tenant.id, phone]);
  if (phoneClash) return res.status(409).json({ error: `${phoneClash.name} already uses that phone number.` });

  if (email) {
    const { rows: [emailClash] } = await pool.query(
      'select name from staff where lower(email)=lower($1)', [email]);
    if (emailClash) return res.status(409).json({ error: `${emailClash.name} already uses that email address.` });
  }

  let s;
  try {
    ({ rows: [s] } = await pool.query(
      `insert into staff (tenant_id, name, phone, email, role) values ($1,$2,$3,$4,$5) returning *`,
      [req.tenant.id, name, phone, email ?? null, role]));
  } catch (e) {
    // The pre-checks above cover the common case; this is the race-condition
    // backstop for two invites landing at the same instant.
    if (e.code === '23505') return res.status(409).json({ error: 'That phone number, email or username is already in use.' });
    throw e;
  }

  if (!['owner', 'manager'].includes(s.role)) {
    const { attendanceSettings } = await import('./attendance.js');
    const { defaultContractEnd } = await attendanceSettings(req.tenant.id);
    if (defaultContractEnd) {
      await pool.query(
        `insert into hr_profiles (staff_id, tenant_id, contract_ends_at, badge_expires_at, hired_at) values ($1,$2,$3,$3, current_date)
         on conflict (staff_id) do update set contract_ends_at=excluded.contract_ends_at, badge_expires_at=excluded.badge_expires_at`,
        [s.id, req.tenant.id, defaultContractEnd]).catch((e) => console.error('default contract end', e.message));
    }
  }
  // Every staff member is a referrer from the moment they exist — see ensureStaffReferrer's own comment.
  await ensureStaffReferrer(req.tenant.id, s.id, s.name, s.phone).catch((e) => console.error('ensureStaffReferrer', e.message));

  // The row existing was previously the whole "invite" — nothing was ever
  // sent to the person it names, so they had no password, no username, and
  // no way to discover either fact short of being told by hand. SMS always
  // (phone is the one field this route actually requires); email too if
  // one was given. Best-effort: the account is real either way, and a
  // delivery hiccup shouldn't fail the invite itself.
  const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();
  const brand = req.tenant.name || 'Vibelink';
  auth.createLoginToken(s.id, 'invite').then(async (token) => {
    const link = `https://${req.tenant.subdomain}.${root}/accept-invite?token=${token}`;
    const sms = await import('./sms.js');
    await sms.send(req.tenant.id, s.phone, 'custom',
      { body: `You've been added to ${brand}'s team. Set up your login: ${link} (valid 3 days)` }).catch(() => {});
    if (s.email) {
      const email = await import('./email.js');
      const t = await email.template(req.tenant.id, 'staff_invite');
      const vars = { company: brand, name: s.name ?? '', link };
      await email.sendSystem(req.tenant.id, s.email, email.fill(t.subject, vars), email.fill(t.body, vars)).catch(() => {});
    }
  }).catch(() => {});

  res.json(s);
}));

/**
 * Edit an existing staff member — name, phone, email, username, role.
 *
 * Same collision safety as the invite route, checked against every other
 * row (not itself), and the same protection the delete route already has
 * against an owner's role being changed by anyone but the platform owner —
 * this is exactly the gap a colliding invite exploited by accident once
 * already (see the comment on the invite route above), so an edit gets the
 * same guard rather than reopening it through a different door.
 */
app.put('/api/staff/:id', requirePermission('staff.edit'), wrap(async (req, res) => {
  const { name, phone, email, username, role, photoData } = req.body;

  const { rows: [target] } = await pool.query(
    'select * from staff where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!target) return res.status(404).json({ error: 'No such member of staff' });

  // A generous ceiling on the data: URI itself (base64 runs ~4/3 the raw
  // bytes), not a real limit on photo resolution — the ID card modal
  // already downsizes to a small square before this ever reaches here.
  // Catches a caller that skipped that resize rather than a legitimate one.
  if (photoData != null && photoData !== '' && photoData.length > 600_000) {
    return res.status(400).json({ error: 'That photo is too large — try a smaller image.' });
  }

  if ((target.role === 'owner' || target.role === 'platform_admin') && role && role !== target.role && !req.session.is_super_admin) {
    return res.status(403).json({ error: "Only the platform owner can change an owner's role." });
  }
  if (role && role !== target.role) {
    if (!ROLES.includes(role)) return res.status(400).json({ error: 'Unknown role.' });
    if (role === 'owner' && req.session?.role !== 'owner' && !req.session?.is_super_admin) {
      return res.status(403).json({ error: 'Only an owner can make someone an owner.' });
    }
  }

  if (phone && phone !== target.phone) {
    const { rows: [clash] } = await pool.query(
      'select name from staff where tenant_id=$1 and phone=$2 and id<>$3', [req.tenant.id, phone, target.id]);
    if (clash) return res.status(409).json({ error: `${clash.name} already uses that phone number.` });
  }
  if (email !== undefined && email && email.toLowerCase() !== (target.email ?? '').toLowerCase()) {
    const { rows: [clash] } = await pool.query(
      'select name from staff where lower(email)=lower($1) and id<>$2', [email, target.id]);
    if (clash) return res.status(409).json({ error: `${clash.name} already uses that email address.` });
  }
  if (username !== undefined && username && username.toLowerCase() !== (target.username ?? '').toLowerCase()) {
    const { rows: [clash] } = await pool.query(
      'select name from staff where lower(username)=lower($1) and id<>$2', [username, target.id]);
    if (clash) return res.status(409).json({ error: `${clash.name} already uses that username.` });
  }

  try {
    const { rows: [updated] } = await pool.query(
      `update staff set
         name = coalesce($3, name),
         phone = coalesce($4, phone),
         email = $5,
         username = $6,
         role = coalesce($7, role),
         photo_data = $8
       where id=$1 and tenant_id=$2
       returning id, tenant_id, name, phone, email, role, username, last_seen, is_super_admin, verification_token`,
      [req.params.id, req.tenant.id, name?.trim() || null, phone?.trim() || null,
       email !== undefined ? (email?.trim() || null) : target.email,
       username !== undefined ? (username?.trim() || null) : target.username,
       role || null,
       photoData !== undefined ? (photoData || null) : target.photo_data]);
    res.json(updated);
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'That phone number, email or username is already in use.' });
    throw e;
  }
}));

/**
 * Reset a staff member's own password from Staff & roles — previously the
 * only way to do this at all was the platform-owner-only tenant management
 * screen, unusable by the tenant's own admins for their own team.
 *
 * Generated rather than accepted from the request, same reasoning as the
 * platform-owner equivalent above: nobody should be typing in a password
 * for someone else, and it is never stored anywhere but hashed. Returned
 * once so it can be read out or copied to the person it belongs to.
 */
app.post('/api/staff/:id/password', requirePermission('staff.edit'), wrap(async (req, res) => {
  const { rows: [target] } = await pool.query(
    'select id, name, phone, email, username, role from staff where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!target) return res.status(404).json({ error: 'No such member of staff' });
  // Taking over an owner's login is an owner's call, same as every other change to an owner.
  if (target.role === 'owner' && req.session?.role !== 'owner' && !req.session?.is_super_admin) {
    return res.status(403).json({ error: "Only an owner can reset another owner's password." });
  }

  const fresh = generatePassword(12);
  await pool.query('update staff set password_hash=$2 where id=$1', [target.id, await auth.hashPassword(fresh)]);
  // A reset that leaves their old sessions alive has not actually taken the
  // account back — matters just as much for a staff member as for a tenant.
  await pool.query('delete from admin_sessions where staff_id=$1', [target.id]);

  // The plain form: the new password comes back to whoever pressed it, to read out or copy.
  if (!req.body?.notify) return res.json({ password: fresh });

  // Reset and tell them: the new password goes straight to the staff member by SMS, and by email when they
  // have one, so nobody has to relay it. Best-effort per channel; the password is handed back to the admin
  // only when NOTHING reached the person, so a reset never leaves them locked out with no way to learn it.
  const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();
  const brand = req.tenant.name || 'Vibelink';
  const link = `https://${req.tenant.subdomain}.${root}`;
  const login = target.username ?? target.email ?? target.phone;
  const smsMod = await import('./sms.js');
  const smsOk = target.phone
    ? await smsMod.send(req.tenant.id, target.phone, 'custom', {
      body: `${brand}: an administrator reset your password. Sign in at ${link} with ${login} and password ${fresh} — change it after you sign in.`,
    }).then((r) => r?.ok === true).catch(() => false)
    : false;
  let emailOk = null;
  if (target.email) {
    const emailMod = await import('./email.js');
    const t = await emailMod.template(req.tenant.id, 'staff_password_reset');
    const vars = { company: brand, name: target.name ?? '', link, username: login, password: fresh };
    emailOk = await emailMod.sendSystem(req.tenant.id, target.email, emailMod.fill(t.subject, vars), emailMod.fill(t.body, vars))
      .then(() => true).catch(() => false);
  }
  res.json({ notified: { sms: smsOk, email: emailOk }, ...(smsOk || emailOk ? {} : { password: fresh }) });
}));

/**
 * The permission matrix Staff -> "Roles & permissions" edits. Previously a
 * local useState with nothing to load from or save to — every checkbox
 * there was decoration, and no route anywhere checked a role against it.
 * requirePermission() (permissions.js), now applied to a first real set of
 * routes, is what makes a checkbox here actually do something.
 */
app.get('/api/permissions', requirePermission('staff.view'), wrap(async (req, res) => {
  res.json({ matrix: await loadPermissions(req.tenant.id), meta: PERMISSION_META });
}));

app.put('/api/permissions', requirePermission('staff.manage_permissions'), wrap(async (req, res) => {
  const matrix = req.body?.matrix;
  if (!matrix || typeof matrix !== 'object') return res.status(400).json({ error: 'matrix is required' });
  await savePermissions(req.tenant.id, matrix);
  res.json({ matrix: await loadPermissions(req.tenant.id) });
}));

app.delete('/api/staff/:id', requirePermission('staff.delete'), wrap(async (req, res) => {
  // Never your own login. An owner who deletes it locks the tenant out of its
  // own portal, and the only way back is through us — nothing the person who
  // did it can undo. Refused rather than confirmed.
  if (req.params.id === req.session.staff_id) {
    return res.status(409).json({ error: 'You cannot delete your own login. Ask a colleague to do it.' });
  }

  const { rows: [target] } = await pool.query(
    'select role from staff where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  if (!target) return res.status(404).json({ error: 'No such member of staff' });

  /**
   * The owner login is not another member of staff's to remove.
   *
   * Every other role can be deleted by an owner running their own team, but an
   * owner account is the tenant's root of access — the one login the platform
   * relies on to reach them at all if something goes wrong. Letting any other
   * staff account delete it, even another owner, turns one compromised or
   * disgruntled login into a tenant that has locked itself out. Only the
   * platform owner, who can also reissue it, may remove one.
   */
  if ((target.role === 'owner' || target.role === 'platform_admin') && !req.session.is_super_admin) {
    return res.status(403).json({
      error: 'Only the platform owner can remove an owner login. Contact support if this account needs to go.',
    });
  }

  const { rowCount } = await pool.query(
    'delete from staff where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'No such member of staff' });
  res.json({ ok: true });
}));

// ── tickets and leads: status changes ─────────────
app.patch('/api/tickets/:id', requirePermission('tickets.edit'), wrap(async (req, res) => {
  const allowed = ['status', 'priority', 'assigned_to', 'subject', 'description', 'due_at', 'kind'];
  const sets = Object.keys(req.body).filter((k) => allowed.includes(k));
  if (!sets.length) return res.status(400).json({ error: 'nothing to update' });
  // Closing a job needs a photo of the finished work, taken in the field app, unless this role works from the office.
  if (sets.includes('status') && req.body.status === 'resolved') {
    const skip = req.session?.is_super_admin || await hasPermission(req.tenant.id, req.session?.role, 'tickets.close_without_photo');
    if (!skip) {
      const { rows: [after] } = await pool.query(
        "select 1 from ticket_photos where tenant_id=$1 and ticket_id=$2 and kind='after' limit 1", [req.tenant.id, req.params.id]);
      if (!after) return res.status(409).json({ error: 'Closing a job needs an "after" photo taken in the field app.' });
    }
  }
  // Starting work (open → in progress) is done while clocked in, and records who started it and when.
  if (sets.includes('status') && req.body.status === 'in_progress') {
    const off = await attendance.mustBeOn(req);
    if (off) return res.status(409).json({ error: off, needsClockIn: true });
    // One job at a time, oldest first, for whoever the ticket is (or is about to be) assigned to.
    const { rows: [cur] } = await pool.query('select assigned_to from tickets where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
    const who = sets.includes('assigned_to') ? (req.body.assigned_to || null) : (cur?.assigned_to ?? req.session?.staff_id ?? null);
    const { ticketQueueBlock } = await import('./ticket-queue.js');
    const held = await ticketQueueBlock(req, req.params.id, who);
    if (held) return res.status(409).json({ error: held });
  }
  // Pushing the deadline out (or reopening a ticket) after checkSlaBreaches
  // already fired should let a genuinely new breach notify again, rather
  // than staying silently suppressed by a flag from before the edit.
  const resetNotified = sets.includes('due_at') || sets.includes('status');
  // Read before the update, so a genuinely new assignment (not just re-saving the same person) can be told apart
  // from one that was already theirs — the single choke point every assignment (the quick dropdown, the edit
  // form) goes through, so this is the one place that needs to notice it.
  const { rows: [before] } = sets.includes('assigned_to')
    ? await pool.query('select assigned_to from tickets where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id])
    : { rows: [null] };
  const vals = [req.tenant.id, req.params.id, ...sets.map((k) => req.body[k])];
  const setClauses = sets.map((k, i) => `${k}=$${i + 3}`);
  if (sets.includes('status')) {
    // "Employee of the month" (Team jobs) ranks on jobs actually finished this month — resolved_at is when a
    // ticket first turned 'resolved', same idea as leads.won_at just above: set once, cleared if it is reopened,
    // so a ticket resolved again later counts again, in the month it is actually finished.
    setClauses.push(`resolved_at = case when $${sets.indexOf('status') + 3}::text = 'resolved' then coalesce(resolved_at, now()) else null end`);
    setClauses.push(`started_at = case when $${sets.indexOf('status') + 3}::text = 'in_progress' then coalesce(started_at, now()) else started_at end`);
    if (req.session?.staff_id && req.body.status === 'in_progress') setClauses.push(`started_by = coalesce(started_by, '${String(req.session.staff_id).replace(/[^0-9a-f-]/gi, '')}'::uuid)`);
  }
  const { rows: [t] } = await pool.query(
    `update tickets set ${setClauses.join(', ')}, updated_at=now()
     ${resetNotified ? ', sla_breach_notified=false' : ''}
     where tenant_id=$1 and id=$2 returning *`,
    vals);
  if (!t) return res.status(404).json({ error: 'not found' });
  res.json(t);
  if (sets.includes('assigned_to') && t.assigned_to && t.assigned_to !== before?.assigned_to) {
    const { notifyAssignment } = await import('./jobs.js');
    notifyAssignment(req.tenant.id, t.assigned_to, t).catch((e) => console.error('notifyAssignment', e.message));
  }
}));

app.delete('/api/tickets/:id', requirePermission('tickets.delete'), wrap(async (req, res) => {
  await pool.query('delete from tickets where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  res.json({ ok: true });
}));

/**
 * One click for a plan-change-request ticket: apply the requested plan,
 * resolve the ticket, and assign it to whoever approved it — the standard
 * shape for this kind of request (see the ITSM/telecom change-workflow
 * research this was built from): the approver becomes the owner of record,
 * and approving is the same action as resolving rather than two separate
 * steps someone can forget the second half of.
 *
 * Refuses anything that isn't actually a pending plan-change request —
 * requested_plan_id is only ever set by /portal/request-plan-change, so a
 * ticket without one has nothing here to safely apply.
 */
app.post('/api/tickets/:id/approve-plan-change', wrap(async (req, res) => {
  const { rows: [t] } = await pool.query(
    'select * from tickets where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  if (!t) return res.status(404).json({ error: 'No such ticket' });
  if (!t.requested_plan_id) return res.status(400).json({ error: 'This ticket has no plan change to approve.' });
  if (!t.subscriber_id) return res.status(400).json({ error: 'This ticket has no client attached.' });
  if (t.status === 'resolved') return res.status(409).json({ error: 'Already resolved.' });

  const { rows: [plan] } = await pool.query(
    'select id, title from plans where id=$1 and tenant_id=$2', [t.requested_plan_id, req.tenant.id]);
  if (!plan) return res.status(404).json({ error: 'That plan no longer exists.' });

  const { rows: [beforePlan] } = await pool.query('select plan_id, custom_price from subscribers where id=$1 and tenant_id=$2', [t.subscriber_id, req.tenant.id]);
  const { rows: [sub] } = await pool.query(
    'update subscribers set plan_id=$1 where id=$2 and tenant_id=$3 returning *',
    [plan.id, t.subscriber_id, req.tenant.id]);
  if (!sub) return res.status(404).json({ error: 'That client no longer exists.' });
  const planCharge = await chargePlanChange(req, beforePlan, sub);

  // Same as PATCH /api/subscribers/:id's own plan_id handling — the rate
  // limit lives in radreply and does not move on its own.
  if (sub.pppoe_user) {
    const radius = await import('./radius.js');
    await radius.syncSubscriberCredentials(pool, req.tenant.id, t.subscriber_id)
      .catch((e) => console.warn('approve-plan-change: radius not updated —', e?.message ?? e));
  }

  const { rows: [updated] } = await pool.query(
    `update tickets set status='resolved', assigned_to=$3, updated_at=now()
      where id=$1 and tenant_id=$2 returning *`,
    [req.params.id, req.tenant.id, req.session.staff_id]);
  await pool.query(
    `insert into ticket_notes (tenant_id, ticket_id, author, body, internal)
     values ($1,$2,$3,$4,false)`,
    [req.tenant.id, req.params.id, req.session.name ?? 'Support',
     `Approved — switched to ${plan.title}.${planCharge ? ` Charged KES ${planCharge.due} for the days left${planCharge.walletCharged > 0 ? `, KES ${planCharge.walletCharged} from the wallet` : ''}${planCharge.daysReduced > 0 ? `, ${planCharge.daysReduced} day${planCharge.daysReduced === 1 ? '' : 's'} off the expiry` : ''}.` : ''}`]);

  res.json(updated);
}));

app.patch('/api/leads/:id', requirePermission('leads.edit'), wrap(async (req, res) => {
  // referred_by_client_id is not a real column — resolved to a referrer_id
  // (finding or creating a customer-type referrer for that subscriber, same
  // as the create route) before it ever reaches the update below.
  if (req.body.referred_by_client_id) {
    const { rowCount } = await pool.query(
      'select 1 from subscribers where id=$1 and tenant_id=$2', [req.body.referred_by_client_id, req.tenant.id]);
    if (!rowCount) return res.status(404).json({ error: 'No such client' });
    req.body.referrer_id = await referrerForSubscriber(req.tenant.id, req.body.referred_by_client_id);
  }

  const allowed = ['status', 'name', 'phone', 'source', 'referrer_id', 'assigned_to', 'next_follow_up', 'interested_plan_id', 'lost_reason'];
  const sets = Object.keys(req.body).filter((k) => allowed.includes(k));
  if (!sets.length) return res.status(400).json({ error: 'nothing to update' });

  if (sets.includes('referrer_id') && req.body.referrer_id) {
    const { rowCount } = await pool.query(
      'select 1 from referrers where id=$1 and tenant_id=$2', [req.body.referrer_id, req.tenant.id]);
    if (!rowCount) return res.status(404).json({ error: 'No such referrer' });
  }
  if (sets.includes('assigned_to') && req.body.assigned_to) {
    const { rowCount } = await pool.query(
      'select 1 from staff where id=$1 and tenant_id=$2', [req.body.assigned_to, req.tenant.id]);
    if (!rowCount) return res.status(404).json({ error: 'No such staff member' });
  }
  if (sets.includes('interested_plan_id') && req.body.interested_plan_id) {
    const { rowCount } = await pool.query(
      'select 1 from plans where id=$1 and tenant_id=$2', [req.body.interested_plan_id, req.tenant.id]);
    if (!rowCount) return res.status(404).json({ error: 'No such package' });
  }

  /**
   * Commission belongs only to whoever was explicitly named as the referrer — never inferred from who a lead
   * happened to be assigned to. Closing a lead and referring the customer who became it are different things:
   * being assigned it is work, tracked (and competed on) as "Employee of the month" below; being the referrer is
   * a real person, chosen deliberately, who brought the customer in — every staff member already has a referrer
   * record of their own (ensureStaffReferrer, staff.js) precisely so they can be picked here when that is genuinely
   * them, without turning "whoever it was assigned to" into automatic pay.
   *
   * What this DOES still track: won_at, the moment a lead first turns 'won' — what "Employee of the month" (the
   * leads-won leaderboard, not a commission figure) actually ranks on. Set once; re-saving a lead that is already
   * won, or any other status change, leaves it alone. Reopening a lead (moving it off 'won') clears it, so a
   * reopened-then-rewon lead counts again, in the month it is actually won.
   */
  // Whether this save is the one that makes it won — read first, since the update below overwrites it.
  const { rows: [wonBefore] } = sets.includes('status') && req.body.status === 'won'
    ? await pool.query('select status from leads where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id])
    : { rows: [] };
  const vals = [req.tenant.id, req.params.id, ...sets.map((k) => req.body[k])];
  const setClauses = sets.map((k, i) => `${k}=$${i + 3}`);
  if (sets.includes('status')) {
    // Only when status is actually part of this update — the same $n placeholder status itself already got above.
    setClauses.push(`won_at = case when $${sets.indexOf('status') + 3}::text = 'won' then coalesce(won_at, now()) else null end`);
    // The first time anyone reached them: moving off 'new' for the first time is the best signal there is.
    setClauses.push(`first_contacted_at = case when $${sets.indexOf('status') + 3}::text <> 'new' then coalesce(first_contacted_at, now()) else first_contacted_at end`);
    // A reason belongs to a lost lead only: reopening it drops the old one (unless a new one came with this save).
    if (!sets.includes('lost_reason')) {
      setClauses.push(`lost_reason = case when $${sets.indexOf('status') + 3}::text = 'lost' then lost_reason else null end`);
    }
  }
  // A follow-up date on a lead that is still 'new' means it has been dealt with: it becomes 'contacted' (unless the same save sets a stage).
  if (!sets.includes('status') && sets.includes('next_follow_up') && req.body.next_follow_up) {
    setClauses.push("first_contacted_at = case when status = 'new' then coalesce(first_contacted_at, now()) else first_contacted_at end");
    setClauses.push("status = case when status = 'new' then 'contacted' else status end");
  }
  setClauses.push('last_activity_at = now()');

  const { rows: [l] } = await pool.query(
    `update leads set ${setClauses.join(', ')}
     where tenant_id=$1 and id=$2 returning *`,
    vals);
  if (!l) return res.status(404).json({ error: 'not found' });
  // Won for the first time: raise the installation ticket. A failure here must not undo the lead being won.
  let installTicket = null;
  if (wonBefore && wonBefore.status !== 'won') {
    installTicket = await raiseInstallTicket(req.tenant.id, l, req.session?.name).catch((e) => { console.error('raiseInstallTicket', e.message); return null; });
  }
  res.json({ ...l, install_ticket_id: installTicket?.id ?? null, install_ticket_number: installTicket?.number ?? null });
}));

app.delete('/api/leads/:id', requirePermission('leads.delete'), wrap(async (req, res) => {
  await pool.query('delete from leads where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  res.json({ ok: true });
}));

// ── service outages ───────────────────────────────
app.get('/api/outages', wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select o.*, r.name as router_name from outages o
     left join routers r on r.id = o.router_id
     where o.tenant_id=$1 order by o.started_at desc`, [req.tenant.id]);
  res.json(rows);
}));

/** Declaring an outage also SMSes every subscriber on the affected router. */
app.post('/api/outages', wrap(async (req, res) => {
  const { site, routerId, cause, eta, note } = req.body;
  if (!site) return res.status(400).json({ error: 'site is required' });
  const { rows: [o] } = await pool.query(
    `insert into outages (tenant_id, site, router_id, cause, eta, note)
     values ($1,$2,$3,$4,$5,$6) returning *`,
    [req.tenant.id, site, routerId ?? null, cause ?? null, eta ?? null, note ?? null]);
  res.json(o);

  if (routerId) {
    const { send } = await import('./sms.js');
    const { rows: affected } = await pool.query(
      "select distinct phone from subscribers where tenant_id=$1 and router_id=$2 and status in ('active','grace') and phone is not null",
      [req.tenant.id, routerId]);
    for (const s of affected) {
      await send(req.tenant.id, s.phone, 'outage', { site, eta: eta ?? 'shortly', company: req.tenant.name ?? '' }).catch(() => {});
    }
  }
}));

app.patch('/api/outages/:id', wrap(async (req, res) => {
  const { status } = req.body;
  const { rows: [o] } = await pool.query(
    `update outages set status=$3, resolved_at = case when $3='resolved' then now() else null end
     where tenant_id=$1 and id=$2 returning *`,
    [req.tenant.id, req.params.id, status ?? 'resolved']);
  if (!o) return res.status(404).json({ error: 'not found' });
  res.json(o);
}));

// ── SLA policies ──────────────────────────────────
app.get('/api/sla-policies', wrap(async (req, res) => {
  const { rows } = await pool.query(
    'select * from sla_policies where tenant_id=$1 order by name', [req.tenant.id]);
  res.json(rows);
}));

app.post('/api/sla-policies', wrap(async (req, res) => {
  const { name, priority = 'high', respondMins = 60, resolveMins = 480, uptime = 99.5 } = req.body;
  if (!name) return res.status(400).json({ error: 'name is required' });
  const { rows: [p] } = await pool.query(
    `insert into sla_policies (tenant_id, name, priority, respond_mins, resolve_mins, uptime)
     values ($1,$2,$3,$4,$5,$6)
     on conflict (tenant_id, name) do update set priority=excluded.priority,
       respond_mins=excluded.respond_mins, resolve_mins=excluded.resolve_mins, uptime=excluded.uptime
     returning *`,
    [req.tenant.id, name, priority, respondMins, resolveMins, uptime]);
  res.json(p);
}));

app.delete('/api/sla-policies/:id', wrap(async (req, res) => {
  await pool.query('delete from sla_policies where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  res.json({ ok: true });
}));

// ── knowledge base ────────────────────────────────
app.get('/api/kb-articles', requirePermission('kb.view'), wrap(async (req, res) => {
  const { rows } = await pool.query(
    'select * from kb_articles where tenant_id=$1 order by updated_at desc', [req.tenant.id]);
  res.json(rows);
}));

app.post('/api/kb-articles', requirePermission('kb.edit'), wrap(async (req, res) => {
  const { title, category, body = '', published = true } = req.body;
  if (!title) return res.status(400).json({ error: 'title is required' });
  const { rows: [a] } = await pool.query(
    `insert into kb_articles (tenant_id, title, category, body, published)
     values ($1,$2,$3,$4,$5) returning *`,
    [req.tenant.id, title, category ?? null, body, published]);
  res.json(a);
}));

/**
 * Edit an article.
 *
 * There was create and delete and nothing in between, so correcting a typo
 * meant deleting the article and writing it again — losing its id, and with it
 * any link a customer or the support bot had to it.
 */
app.put('/api/kb-articles/:id', requirePermission('kb.edit'), wrap(async (req, res) => {
  const { title, category, body, published } = req.body ?? {};
  const { rows: [a] } = await pool.query(
    `update kb_articles set
       title     = coalesce(nullif($3,''), title),
       category  = coalesce(nullif($4,''), category),
       body      = coalesce($5, body),
       published = coalesce($6, published)
     where id=$1 and tenant_id=$2 returning *`,
    [req.params.id, req.tenant.id, title ?? '', category ?? '', body ?? null,
     typeof published === 'boolean' ? published : null]);
  if (!a) return res.status(404).json({ error: 'No such article' });
  res.json(a);
}));

app.delete('/api/kb-articles/:id', requirePermission('kb.delete'), wrap(async (req, res) => {
  await pool.query('delete from kb_articles where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  res.json({ ok: true });
}));

// ── site payment profiles ─────────────────────────
// Same trust level as the payment-methods routes just below — a site
// profile decides which of the tenant's paybills a router's payments
// actually settle into, which is a payment-configuration change even
// though it lives on its own screen.
app.get('/api/site-profiles', requirePermission('site_profiles.view'), wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select p.*, r.name as router_name, tpc.label as payment_config_label, tpc.shortcode as payment_config_shortcode
     from site_profiles p
     left join routers r on r.id = p.router_id
     left join tenant_payment_config tpc on tpc.id = p.payment_config_id
     where p.tenant_id=$1 order by p.site`, [req.tenant.id]);
  res.json(rows);
}));

app.post('/api/site-profiles', requirePermission('site_profiles.edit'), wrap(async (req, res) => {
  const { site, routerId, provider, shortcode, accountPrefix, paymentConfigId } = req.body;
  if (!site || !shortcode) return res.status(400).json({ error: 'site and shortcode are required' });
  const connectionType = ['fibre', 'wireless'].includes(req.body.connectionType) ? req.body.connectionType : null;
  const { rows: [p] } = await pool.query(
    `insert into site_profiles (tenant_id, site, router_id, provider, shortcode, account_prefix, payment_config_id, connection_type)
     values ($1,$2,$3,$4,$5,$6,$7,$8)
     on conflict (tenant_id, site) do update set router_id=excluded.router_id,
       provider=excluded.provider, shortcode=excluded.shortcode, account_prefix=excluded.account_prefix,
       payment_config_id=excluded.payment_config_id, connection_type=excluded.connection_type
     returning *`,
    [req.tenant.id, site, routerId ?? null, provider ?? 'daraja', shortcode, accountPrefix ?? null, paymentConfigId ?? null, connectionType]);
  res.json(p);
}));

// Edit a profile in place (the POST above is an upsert by site name, so renaming a site through it would leave the old one behind).
app.put('/api/site-profiles/:id', requirePermission('site_profiles.edit'), wrap(async (req, res) => {
  const { site, routerId, provider, shortcode, accountPrefix, paymentConfigId } = req.body;
  if (!site || !shortcode) return res.status(400).json({ error: 'site and shortcode are required' });
  const connectionType = ['fibre', 'wireless'].includes(req.body.connectionType) ? req.body.connectionType : null;
  try {
    const { rowCount } = await pool.query(
      `update site_profiles set site=$3, router_id=$4, provider=$5, shortcode=$6, account_prefix=$7, payment_config_id=$8, connection_type=$9
        where tenant_id=$1 and id=$2`,
      [req.tenant.id, req.params.id, site, routerId ?? null, provider ?? 'daraja', shortcode, accountPrefix ?? null, paymentConfigId ?? null, connectionType]);
    if (!rowCount) return res.status(404).json({ error: 'not found' });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'Another profile already uses that site name.' });
    throw e;
  }
  const { rows: [p] } = await pool.query(
    `select p.*, r.name as router_name, tpc.label as payment_config_label, tpc.shortcode as payment_config_shortcode
       from site_profiles p
       left join routers r on r.id = p.router_id
       left join tenant_payment_config tpc on tpc.id = p.payment_config_id
      where p.tenant_id=$1 and p.id=$2`, [req.tenant.id, req.params.id]);
  res.json(p);
}));

app.delete('/api/site-profiles/:id', requirePermission('site_profiles.edit'), wrap(async (req, res) => {
  await pool.query('delete from site_profiles where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  res.json({ ok: true });
}));

// ── payment credentials (Payment methods screen) ──
/**
 * Upsert-by-(provider, shortcode) — the original single-gateway-per-provider
 * form still posts here. The original `on conflict (tenant_id, provider)`
 * target stopped matching anything the day "several paybills per provider"
 * dropped that plain unique constraint in favour of `tpc_tenant_provider_shortcode`
 * (schema.sql, tenant_id+provider+coalesce(shortcode,'')), so this always threw
 * "no unique or exclusion constraint matching the ON CONFLICT specification"
 * once actually exercised. Target the index that still exists.
 */
app.put('/api/payment-methods/:provider', requirePermission('payment_gateways.edit'), wrap(async (req, res) => {
  const { shortcode, credentials = {}, enabledPppoe = false, enabledHotspot = false } = req.body;
  if (req.params.provider === 'kopokopo' && enabledPppoe)
    return res.status(400).json({ error: 'KopoKopo is hotspot-only' });
  await pool.query(
    `insert into tenant_payment_config (tenant_id, provider, shortcode, credentials, enabled_pppoe, enabled_hotspot)
     values ($1,$2,$3,$4,$5,$6)
     on conflict (tenant_id, provider, coalesce(shortcode, '')) do update set
       credentials=excluded.credentials, enabled_pppoe=excluded.enabled_pppoe,
       enabled_hotspot=excluded.enabled_hotspot`,
    [req.tenant.id, req.params.provider, shortcode ?? null, credentials, enabledPppoe, enabledHotspot]);
  res.json({ ok: true });
}));

/** Add another named paybill for a provider a tenant already has one configured for. */
app.post('/api/payment-methods', requirePermission('payment_gateways.edit'), wrap(async (req, res) => {
  const { provider, label, shortcode, credentials = {}, enabledPppoe = false, enabledHotspot = false } = req.body;
  if (!provider) return res.status(400).json({ error: 'provider is required' });
  if (provider === 'kopokopo' && enabledPppoe)
    return res.status(400).json({ error: 'KopoKopo is hotspot-only' });
  const { rows: [row] } = await pool.query(
    `insert into tenant_payment_config (tenant_id, provider, label, shortcode, credentials, enabled_pppoe, enabled_hotspot)
     values ($1,$2,$3,$4,$5,$6,$7)
     on conflict (tenant_id, provider, coalesce(shortcode, '')) do update set
       label=excluded.label, credentials=excluded.credentials,
       enabled_pppoe=excluded.enabled_pppoe, enabled_hotspot=excluded.enabled_hotspot
     returning id, provider, label, shortcode, is_default, enabled_pppoe, enabled_hotspot`,
    [req.tenant.id, provider, label ?? null, shortcode ?? null, credentials, enabledPppoe, enabledHotspot]);
  res.json(row);
}));

app.post('/api/payment-methods/:id/default', requirePermission('payment_gateways.edit'), wrap(async (req, res) => {
  const { rows: [row] } = await pool.query(
    'select provider from tenant_payment_config where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  if (!row) return res.status(404).json({ error: 'not found' });
  // tpc_one_default_per_provider is a partial unique index — clear the old
  // default first, in the same transaction, so setting a new one never trips it.
  const { withTenant } = await import('./db.js');
  await withTenant(req.tenant.id, async (c) => {
    await c.query('update tenant_payment_config set is_default=false where tenant_id=$1 and provider=$2',
      [req.tenant.id, row.provider]);
    await c.query('update tenant_payment_config set is_default=true where tenant_id=$1 and id=$2',
      [req.tenant.id, req.params.id]);
  });
  res.json({ ok: true });
}));

app.delete('/api/payment-methods/:id', requirePermission('payment_gateways.edit'), wrap(async (req, res) => {
  await pool.query('delete from tenant_payment_config where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  res.json({ ok: true });
}));

// ── OVPN clients (Routers screen) ─────────────────
/**
 * Tunnel credentials, and whether each one is carrying a router right now.
 *
 * "In use by" was worked out by matching the credential's address against the
 * NAS address of a router row, so a credential the app had not been told about
 * was labelled "no router — safe to revoke". That label was wrong in the one
 * case where it matters: a router dialling in on that very credential, right
 * then, whose row in the app happens to point at a different address. Pressing
 * Revoke there cuts the live tunnel and the router cannot be reached to fix it.
 *
 * The OpenVPN status file says which addresses are actually connected. That is
 * the fact, and it beats an inference drawn from a row someone typed.
 */
app.get('/api/ovpn-clients', wrap(async (req, res) => {
  const { liveTunnels } = await import('./tunnel.js');
  const { rows } = await pool.query(
    'select id, username, assigned_ip, connected_at, created_at from ovpn_clients where tenant_id=$1 order by username',
    [req.tenant.id]);

  let connected = new Set();
  try {
    connected = new Set((await liveTunnels()).map((t) => t.address));
  } catch {
    // No status file yet, or unreadable. Better to show the list without the
    // live column than to fail the whole screen over a diagnostic.
  }

  res.json(rows.map((r) => ({
    ...r,
    connectedNow: connected.has(String(r.assigned_ip).split('/')[0]),
  })));
}));

// ── SMS history and bulk send (Messaging screen) ──
app.get('/api/sms/history', requirePermission('messaging.view'), wrap(async (req, res) => {
  const { rows } = await pool.query(
    'select * from sms_log where tenant_id=$1 order by at desc limit 500', [req.tenant.id]);
  res.json(rows);
}));

/** Send one SMS to an arbitrary number — voucher resends, one-off notices. */
app.post('/api/sms/send', requirePermission('messaging.send'), wrap(async (req, res) => {
  const { phone, body } = req.body;
  if (!phone || !body?.trim()) return res.status(400).json({ error: 'phone and body are required' });
  const sms = await import('./sms.js');

  /**
   * Tags work here too, when the number belongs to somebody we know.
   *
   * A one-off to an arbitrary number can still fill the company details, and
   * looking the number up means resending a reminder by hand produces the same
   * message the automatic one would. Unmatched numbers get the org tags filled
   * and the rest emptied, which is the existing behaviour for a token with no
   * value — never the literal braces.
   */
  const { rows: [s] } = await pool.query(
    `select ${sms.SUBSCRIBER_VARS_SQL}
       from subscribers s
       left join plans p on p.id = s.plan_id
       left join routers r on r.id = s.router_id
      where s.tenant_id=$1 and (s.phone=$2 or s.phone_alt=$2) limit 1`,
    [req.tenant.id, phone]);
  // Looked up after the subscriber so their router can decide which paybill the {paybill} tag names.
  const org = await sms.orgVars(req.tenant.id, s?.router_id ?? null, s?.connection_type ?? null);

  const vars = s ? sms.subscriberVars(s, org) : { ...org };
  await sms.send(req.tenant.id, phone, 'custom', { ...vars, body: sms.fill(body, vars) });
  res.json({ ok: true, personalised: !!s });
}));

/** Bulk SMS. Audience is resolved server-side so the browser never sends a phone list. */
/**
 * Messaging → Holiday greetings: the ISP's settings, the coming holidays of its country with the greeting each would
 * send, how many people that reaches, and what was sent. Sending itself is the hourly job (holidays.js).
 */
async function holidayGreetingsView(tenantId, isPlatform) {
  const h = await import('./holidays.js');
  const { COUNTRIES } = await import('./phone.js');
  const { rows: [t] } = await pool.query('select country, timezone, holiday_greetings from tenants where id=$1', [tenantId]);
  const country = String(t?.country ?? 'KE').trim().toUpperCase();
  const today = h.localNow(t?.timezone).date;
  const end = new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10);
  const { rows: log } = await pool.query(
    "select id, holiday_id, holiday_name, year, sent, at from holiday_greetings_log where tenant_id=$1 and kind='customers' order by at desc limit 12", [tenantId]);
  const sentKey = new Map(log.map((l) => [`${l.holiday_id}:${l.year}`, l.sent]));
  const upcoming = h.holidaysBetween(country, today, end).slice(0, 16).map((x) => ({
    ...x, defaultText: h.defaultGreeting(x.id, x.name), sent: sentKey.get(`${x.id}:${x.year}`) ?? null,
  }));
  const { rows: [c] } = await pool.query(
    `select count(distinct right(regexp_replace(phone, '\\D', '', 'g'), 9)) filter (where status = 'active') as active,
            count(distinct right(regexp_replace(phone, '\\D', '', 'g'), 9)) as everyone
       from subscribers where tenant_id=$1 and phone is not null`, [tenantId]);
  const { rows: [hs] } = await pool.query(
    `select count(distinct right(regexp_replace(phone, '\\D', '', 'g'), 9)) as n from vouchers
      where tenant_id=$1 and phone is not null and created_at > now() - interval '60 days'`, [tenantId]);
  return {
    settings: h.cleanSettings(t?.holiday_greetings), country, countryName: COUNTRIES[country]?.name ?? country,
    upcoming, log, platform: !!isPlatform,
    counts: { active: Number(c?.active ?? 0), all: Number(c?.everyone ?? 0), hotspot: Number(hs?.n ?? 0) },
  };
}
app.get('/api/holiday-greetings', requirePermission('messaging.send_bulk'), wrap(async (req, res) => {
  res.json(await holidayGreetingsView(req.tenant.id, !!req.session?.is_super_admin));
}));
app.put('/api/holiday-greetings', requirePermission('messaging.send_bulk'), wrap(async (req, res) => {
  const h = await import('./holidays.js');
  const { rows: [t] } = await pool.query('select holiday_greetings from tenants where id=$1', [req.tenant.id]);
  const next = h.cleanSettings(req.body ?? {});
  // Greeting the platform's ISPs is the platform owner's switch alone.
  const was = h.cleanSettings(t?.holiday_greetings);
  if (!req.session?.is_super_admin) next.isps = was.isps;
  // Set in the admin console only, so a save from this page keeps them.
  next.ispText = was.ispText;
  next.site = was.site;
  await pool.query('update tenants set holiday_greetings=$2 where id=$1', [req.tenant.id, JSON.stringify(next)]);
  res.json(await holidayGreetingsView(req.tenant.id, !!req.session?.is_super_admin));
}));
/** The platform's greeting for today, when it is a holiday in this ISP's country and the platform greets its ISPs. */
app.get('/api/holiday-today', wrap(async (req, res) => {
  const h = await import('./holidays.js');
  const { ownerTenantId } = await import('./charges.js');
  const { rows: [t] } = await pool.query('select country, timezone from tenants where id=$1', [req.tenant.id]);
  const today = h.holidayToday(t?.country ?? 'KE', t?.timezone);
  if (!today) return res.json({});
  const country = String(t?.country ?? 'KE').trim().toUpperCase();
  // Always: the day's wish, for the dashboard's own greeting ("Good afternoon, Peter. Happy Boxing Day!").
  const local = { id: today.id, date: today.date, name: today.name, country, wish: h.ispWish(today) };
  const owner = await ownerTenantId().catch(() => null);
  if (!owner) return res.json({ local });   // the platform's own portal sees the card too, so the owner can see what ISPs see
  const { rows: [p] } = await pool.query('select name, holiday_greetings from tenants where id=$1', [owner]);
  if (!h.cleanSettings(p?.holiday_greetings).isps) return res.json({ local });
  res.json({ local, id: today.id, date: today.date, name: today.name, country, title: `${h.ispWish(today)}!`, message: h.ispGreeting(today, p?.name, h.cleanSettings(p?.holiday_greetings).ispText) });
}));

/**
 * Admin console → Holiday greetings: the platform greeting its ISPs on their countries' holidays (an email to each
 * owner and a floating card on their dashboard). Kept on the platform owner's own tenant row, beside its customer settings.
 */
async function platformHolidayView() {
  const h = await import('./holidays.js');
  const { COUNTRIES } = await import('./phone.js');
  const { ownerTenantId } = await import('./charges.js');
  const owner = await ownerTenantId();
  const { rows: [p] } = await pool.query('select name, country, holiday_greetings from tenants where id=$1', [owner]);
  const cfg = h.cleanSettings(p?.holiday_greetings);
  const { rows: per } = await pool.query(
    "select upper(trim(coalesce(country, 'KE'))) as country, count(*)::int as n from tenants where deleted_at is null and status in ('active','trial') group by 1 order by 2 desc");
  const today = new Date().toISOString().slice(0, 10);
  const end = new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10);
  const countries = per.map((c) => ({
    country: c.country, name: COUNTRIES[c.country]?.name ?? c.country, isps: c.n,
    next: h.holidaysBetween(c.country, today, end).slice(0, 4),
  }));
  const { rows: log } = await pool.query(
    `select l.id, l.holiday_name, l.sent, l.at, t.name as tenant from holiday_greetings_log l join tenants t on t.id = l.tenant_id
      where l.kind = 'isp' order by l.at desc limit 30`);
  const sample = h.holidaysBetween(p?.country ?? 'KE', today, end)[0] ?? { id: 'christmas', name: 'Christmas' };
  return {
    enabled: cfg.isps, site: cfg.site, ispText: cfg.ispText, defaultText: h.ISP_DEFAULT_TEXT, brand: p?.name ?? 'Vibelink',
    countries, log,
    preview: { ...sample, country: p?.country ?? 'KE', title: `${h.ispWish(sample)}!`, message: h.ispGreeting(sample, p?.name, cfg.ispText) },
  };
}
app.get('/api/platform/holiday-greetings', superAdminOnly, wrap(async (_req, res) => {
  res.json(await platformHolidayView());
}));
app.put('/api/platform/holiday-greetings', superAdminOnly, wrap(async (req, res) => {
  const h = await import('./holidays.js');
  const { ownerTenantId } = await import('./charges.js');
  const owner = await ownerTenantId();
  const { rows: [p] } = await pool.query('select holiday_greetings from tenants where id=$1', [owner]);
  const next = h.cleanSettings({ ...(p?.holiday_greetings ?? {}), isps: !!req.body?.enabled, ispText: req.body?.ispText ?? '',
    site: req.body?.site === undefined ? p?.holiday_greetings?.site : !!req.body.site });
  await pool.query('update tenants set holiday_greetings=$2 where id=$1', [owner, JSON.stringify(next)]);
  res.json(await platformHolidayView());
}));

app.post('/api/sms/bulk', requirePermission('messaging.send_bulk'), wrap(async (req, res) => {
  const { audience = 'all', routerId, planId, body } = req.body;
  if (!body?.trim()) return res.status(400).json({ error: 'body is required' });

  /**
   * Hotspot visitors who have an active voucher right now: their clock has started and has not run out. Reached by
   * the phone that bought the code, once per person however many codes they hold, with their own code, expiry and
   * loyalty points available as tags. The credit is checked first, so a send that cannot be paid for does not
   * half-go out.
   */
  if (audience === 'hotspot') {
    const sms = await import('./sms.js');
    const { pointsFor, normPhone } = await import('./loyalty.js');
    const { rows: vs } = await pool.query(
      `select v.phone, v.code, v.expires_at, p.title as plan
         from vouchers v left join plans p on p.id = v.plan_id
        where v.tenant_id=$1 and v.phone is not null and v.status='in_use'
          and (v.expires_at is null or v.expires_at > now())
          and ($2::uuid is null or v.router_id = $2) and ($3::uuid is null or v.plan_id = $3)
        order by v.expires_at desc nulls last`,
      [req.tenant.id, routerId || null, planId || null]);
    const seenP = new Set();
    const people = vs.filter((v) => { const k = normPhone(v.phone); return k && !seenP.has(k) && seenP.add(k); });
    if (!people.length) return res.json({ queued: 0 });

    const parts = Math.max(1, Math.ceil(body.length / 160));
    const needed = people.length * parts;
    const bal = await sms.smsBalance(req.tenant.id).catch(() => null);
    const { rows: [tt] } = await pool.query('select platform_sms_balance from tenants where id=$1', [req.tenant.id]);
    if (bal && !bal.error) {
      const available = (bal.configured ? Number(bal.credits) : 0) + Number(tt?.platform_sms_balance ?? 0);
      if (available < needed) {
        return res.status(402).json({ error: `Not enough SMS credit: this needs about ${needed} and you have ${available}. Nothing was sent.` });
      }
    }

    const points = await pointsFor(pool, req.tenant.id, people.map((v) => v.phone));
    res.json({ queued: people.length });
    const org = await sms.orgVars(req.tenant.id);
    for (const v of people) {
      const vars = {
        ...org, code: v.code, plan: v.plan ?? '', points: String(points.get(normPhone(v.phone)) ?? 0),
        expires: v.expires_at ? fmtNairobi(v.expires_at, { dateStyle: 'medium', timeStyle: 'short' }) : '',
      };
      vars.body = sms.fill(body, vars);
      await sms.send(req.tenant.id, v.phone, 'custom', vars).catch(() => {});
    }
    return undefined;
  }

  const filters = {
    all: ['', []],
    router: ['and router_id=$2', [routerId]],
    package: ['and plan_id=$2', [planId]],
    expiring: ["and status='active' and expires_at between now() and now() + interval '3 days'", []],
    expired: ["and status='expired'", []],
  };
  const [clause, extra] = filters[audience] ?? filters.all;
  const sms = await import('./sms.js');
  // Joined so every placeholder can be filled — plan, price and speed live on
  // plans, and the router name on routers.
  const { rows } = await pool.query(
    `select ${sms.SUBSCRIBER_VARS_SQL}
       from subscribers s
       left join plans p on p.id = s.plan_id
       left join routers r on r.id = s.router_id
      where s.tenant_id=$1 ${clause.replace(/\b(router_id|plan_id|status|expires_at)\b/g, 's.$1')}`,
    [req.tenant.id, ...extra]);

  // A customer with several PPPoE lines sharing one phone (house + shop,
  // say) must get this broadcast once, not once per matching line.
  const seen = new Set();
  const recipients = rows.filter((s) => s.phone && !seen.has(s.phone) && seen.add(s.phone));

  res.json({ queued: recipients.length });

  // One lookup per router for the run (each router can name its own paybill), not one per recipient.
  const orgByRouter = new Map();
  for (const s of recipients) {
    const key = `${s.router_id ?? ''}:${connGroup(s.connection_type) ?? ''}`;
    if (!orgByRouter.has(key)) orgByRouter.set(key, await sms.orgVars(req.tenant.id, s.router_id ?? null, s.connection_type ?? null));
    const org = orgByRouter.get(key);
    // Expanded per recipient — the whole point of the tags is that each person
    // gets their own name, account and expiry rather than a form letter.
    const vars = sms.subscriberVars(s, org);
    vars.body = sms.fill(body, vars);
    for (const n of [...new Set([s.phone, s.phone_alt].filter(Boolean))]) {
      await sms.send(req.tenant.id, n, 'custom', vars).catch(() => {});
    }
  }
}));

/** The tokens a template may contain, for the message composer to offer. */
/**
 * The message templates this tenant sends.
 *
 * Editing them was impossible: the wording lived in a constant in the browser
 * bundle, so an ISP could not change what their own customers receive without
 * us shipping a release. The defaults stay as the fallback for anything they
 * have not overridden.
 */
/** Which days before expiry the reminder SMS goes out (7, 3 and/or 1). null = the original schedule: every day in the last 3. */
app.get('/api/reminders/settings', wrap(async (req, res) => {
  const { rows: [t] } = await pool.query('select reminder_days from tenants where id=$1', [req.tenant.id]);
  res.json({ days: t?.reminder_days ?? null });
}));
app.put('/api/reminders/settings', requirePermission('settings.edit'), wrap(async (req, res) => {
  const raw = req.body?.days;
  let days = null;
  if (raw !== null && raw !== undefined) {
    if (!Array.isArray(raw)) return res.status(400).json({ error: 'days must be a list' });
    days = [...new Set(raw.map(Number))].filter((d) => [7, 3, 1].includes(d)).sort((a, b) => b - a);
    if (days.length !== new Set(raw.map(Number)).size) return res.status(400).json({ error: 'Choose from 7, 3 and 1 days.' });
  }
  await pool.query('update tenants set reminder_days=$2 where id=$1', [req.tenant.id, days]);
  res.json({ days });
}));

app.get('/api/sms/templates', wrap(async (req, res) => {
  const { DEFAULTS, PLACEHOLDERS } = await import('./sms.js');
  const { rows: [t] } = await pool.query('select sms_templates from tenants where id=$1', [req.tenant.id]);
  res.json({
    defaults: DEFAULTS,
    templates: t?.sms_templates ?? {},
    placeholders: PLACEHOLDERS,
  });
}));

app.put('/api/sms/templates', requirePermission('settings.edit'), wrap(async (req, res) => {
  const templates = req.body?.templates;
  if (!templates || typeof templates !== 'object') {
    return res.status(400).json({ error: 'Nothing to save' });
  }
  // On the tenant itself, not any one gateway: the wording is theirs, and has to be settable whether or
  // not they have a gateway of their own at all — a platform-collect tenant sending entirely through the
  // platform's own gateway previously had nowhere to save this, since there was no gateway row to attach
  // it to.
  await pool.query('update tenants set sms_templates=$2 where id=$1', [req.tenant.id, templates]);
  res.json({ ok: true, templates });
}));

app.get('/api/sms/placeholders', wrap(async (_req, res) => {
  const { PLACEHOLDERS } = await import('./sms.js');
  res.json(PLACEHOLDERS);
}));

/** Same idea as /api/sms/templates above, for the system emails email.js sends. */
app.get('/api/email/templates', wrap(async (req, res) => {
  const { DEFAULTS, PLACEHOLDERS } = await import('./email.js');
  const { rows: [t] } = await pool.query('select email_templates from tenants where id=$1', [req.tenant.id]);
  res.json({
    defaults: DEFAULTS,
    templates: t?.email_templates ?? {},
    placeholders: PLACEHOLDERS,
  });
}));

app.put('/api/email/templates', requirePermission('settings.edit'), wrap(async (req, res) => {
  const templates = req.body?.templates;
  if (!templates || typeof templates !== 'object') {
    return res.status(400).json({ error: 'Nothing to save' });
  }
  // Same reasoning as /api/sms/templates just above: on the tenant itself, settable with no SMTP
  // config of their own required at all.
  await pool.query('update tenants set email_templates=$2 where id=$1', [req.tenant.id, templates]);
  res.json({ ok: true, templates });
}));

// ── tenants and platform billing (owner screens) ──
// Hiding these in the sidebar is not access control: every tenant's revenue is
// behind them, so the routes check the session themselves.
// A function declaration, not a const: routes registered further up the file use it, and a const would not
// exist yet when they are registered.
function superAdminOnly(req, res, next) {
  return req.session?.is_super_admin ? next() : res.status(403).json({ error: 'platform owner only' });
}

/**
 * Safaricom's B2C tariff, editable rather than hardcoded — see schema.sql's
 * seed comment on b2c_fee_tiers. Platform-owner only: this is what
 * jobs.js's payoutRow charges a 'tiered'-mode tenant, so a wrong number here
 * has the same blast radius as a wrong number in the code, just correctable
 * without a deploy.
 */
app.get('/api/platform/b2c-fee-tiers', superAdminOnly, wrap(async (_req, res) => {
  const { rows } = await pool.query('select * from b2c_fee_tiers order by min_amount');
  res.json(rows);
}));

app.put('/api/platform/b2c-fee-tiers', superAdminOnly, wrap(async (req, res) => {
  const tiers = Array.isArray(req.body?.tiers) ? req.body.tiers : null;
  if (!tiers || !tiers.length) return res.status(400).json({ error: 'Provide at least one tier' });
  for (const t of tiers) {
    if (!(Number(t.minAmount) >= 0) || !(Number(t.fee) >= 0))
      return res.status(400).json({ error: 'Each tier needs a non-negative minAmount and fee' });
  }
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query('delete from b2c_fee_tiers');
    for (const t of tiers) {
      await c.query(
        'insert into b2c_fee_tiers (min_amount, max_amount, fee) values ($1,$2,$3)',
        [Number(t.minAmount), t.maxAmount === '' || t.maxAmount == null ? null : Number(t.maxAmount), Number(t.fee)]);
    }
    await c.query('commit');
    res.json({ ok: true });
  } catch (e) {
    await c.query('rollback');
    if (e.code === '23505') return res.status(409).json({ error: 'Two tiers share the same minimum amount.' });
    throw e;
  } finally {
    c.release();
  }
}));

// ── website clients (domain / hosting billed by the platform owner) ──
const webRoute = (fn, status = 200) => wrap(async (req, res) => {
  try {
    res.status(status).json(await fn(req, await import('./web-services.js')));
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message });
    throw e;
  }
});
app.get('/api/platform/web', superAdminOnly, webRoute((_req, w) => w.overview()));
app.post('/api/platform/web/clients', superAdminOnly, webRoute((req, w) => w.createClient(req.body ?? {}), 201));
app.patch('/api/platform/web/clients/:id', superAdminOnly, webRoute((req, w) => w.updateClient(req.params.id, req.body ?? {})));
app.post('/api/platform/web/clients/:id/services', superAdminOnly, webRoute((req, w) => w.addService(req.params.id, req.body ?? {}), 201));
app.patch('/api/platform/web/services/:id', superAdminOnly, webRoute((req, w) => w.updateService(req.params.id, req.body ?? {})));
app.post('/api/platform/web/services/:id/invoice', superAdminOnly, webRoute((req, w) => w.raiseInvoice(req.params.id), 201));
app.post('/api/platform/web/clients/:id/payments', superAdminOnly, webRoute((req, w) => w.recordPayment(req.params.id, req.body?.amount, { method: req.body?.method || 'manual', reference: req.body?.reference, note: req.body?.note }), 201));
app.post('/api/platform/web/clients/:id/suspend', superAdminOnly, webRoute((req, w) => w.setSuspended(req.params.id, !!req.body?.suspend)));
app.post('/api/platform/web/invoices/:id/void', superAdminOnly, webRoute((req, w) => w.voidInvoice(req.params.id)));
app.post('/api/platform/web/invoices/:id/remind', superAdminOnly, webRoute((req, w) => w.remindInvoice(req.params.id)));

app.get('/api/tenants', superAdminOnly, wrap(async (_req, res) => {
  const { rows } = await pool.query(`
    select t.*,
      (select count(*) from subscribers s where s.tenant_id=t.id and s.status='active') devices,
      (select coalesce(sum(amount),0) from payments p
        where p.tenant_id=t.id and p.status='applied'
          and p.received_at >= date_trunc('month', now())) collected
    from tenants t order by t.created_at desc`);
  // The key's hash never leaves the server; the screen only needs to know one exists.
  res.json(rows.map(({ instance_key_hash: hash, ...t }) => ({ ...t, has_instance_key: !!hash })));
}));

/**
 * Every tenant, and whether they are in trouble.
 *
 * Built to answer one question in one screen: which of these needs attention
 * today. The tenant list already shows who exists and what they pay; none of it
 * says whose towers are down, who has stopped collecting, or who has nobody
 * connected — which is what turns into a support call or a cancellation.
 *
 * One query rather than one per tenant. A per-tenant loop is fine at five ISPs
 * and unusable at two hundred, and this is the screen most likely to be left
 * open on a second monitor.
 */
app.get('/api/platform/overview', superAdminOnly, wrap(async (_req, res) => {
  const { rows } = await pool.query(`
    select
      t.id, t.name, t.subdomain, t.billing_ref, t.status, t.licence_ends,
      t.plan_type, t.plan_amount, t.created_at,

      (select count(*) from subscribers s where s.tenant_id = t.id) subscribers,
      (select count(*) from subscribers s
        where s.tenant_id = t.id and s.status = 'active') active_subscribers,

      (select count(*) from routers r where r.tenant_id = t.id) routers,
      (select count(*) from routers r
        where r.tenant_id = t.id and r.status = 'down') routers_down,
      (select max(r.last_seen) from routers r where r.tenant_id = t.id) router_last_seen,

      -- Sessions still open. Zero across a tenant with customers is the shape of
      -- an outage nobody has reported yet.
      (select count(*) from radacct a
        where a.acctstoptime is null
          and a.username in (select pppoe_user from subscribers
                              where tenant_id = t.id and pppoe_user is not null)) online,

      (select coalesce(sum(p.amount), 0) from payments p
        where p.tenant_id = t.id and p.status = 'applied'
          and p.received_at >= date_trunc('month', now())) collected_this_month,
      (select max(p.received_at) from payments p
        where p.tenant_id = t.id and p.status = 'applied') last_payment_at

    from tenants t
    order by t.created_at desc`);

  res.json(rows);
}));

/**
 * Which upstreams the whole platform's routers actually depend on.
 *
 * A router's upstream is set per-router (not per-tenant) because a tenant with
 * several sites often mixes carriers site by site — the useful question is
 * "how many of our 350 MikroTiks sit behind Safaricom" not "how many tenants
 * mention Safaricom somewhere". Unset routers are counted separately rather
 * than dropped, since a large "not recorded" bucket is itself the signal that
 * this needs backfilling before the numbers can be trusted.
 */
app.get('/api/platform/upstream-breakdown', superAdminOnly, wrap(async (_req, res) => {
  const { rows: byProvider } = await pool.query(`
    select
      coalesce(nullif(trim(r.upstream_provider), ''), '(not recorded)') as provider,
      count(*)::int as routers,
      count(distinct r.tenant_id)::int as tenants,
      count(*) filter (where r.status = 'down')::int as down
    from routers r
    group by 1
    order by routers desc`);

  const { rows: [totals] } = await pool.query(
    `select count(*)::int as routers, count(distinct tenant_id)::int as tenants from routers`);

  res.json({ totals, byProvider });
}));

/**
 * How the server itself is doing.
 *
 * An ISP's dashboard shows their routers and their customers, and says nothing
 * about the machine all of it depends on. When the VPS runs out of disk or the
 * database stops answering, every screen degrades in ways that look like
 * unrelated faults — payments not landing, pushes timing out — and nobody
 * thinks to check the host until late.
 *
 * Owner-only: it describes the platform, not a tenant, and disk figures are
 * nobody else's business.
 */

/**
 * radiusd and radacct-purge, straight from supervisord's own view — not
 * inferred the way services.radius above has to be (radpostauth activity is
 * a proxy; a process can be dead with nothing having tried to authenticate
 * yet to reveal it). Reachable at all only because this container shares its
 * network namespace with freeradius (network_mode: service:net on both, see
 * docker-compose.prod.yml) — 127.0.0.1:9001 is that container's own
 * loopback, not a route across the network.
 *
 * supervisord speaks XML-RPC only; hand-rolled here rather than pulling in a
 * full XML-RPC client for the one method this needs against a server we
 * control and whose response shape is fixed.
 */
async function freeradiusSupervisorStatus() {
  try {
    const { data } = await axios.post('http://127.0.0.1:9001/RPC2',
      '<?xml version="1.0"?><methodCall><methodName>supervisor.getAllProcessInfo</methodName><params></params></methodCall>',
      { headers: { 'content-type': 'text/xml' }, timeout: 3000 });
    const processes = [...String(data).matchAll(/<struct>([\s\S]*?)<\/struct>/g)].map((m) => {
      const struct = m[1];
      const field = (key) => struct.match(new RegExp(`<name>${key}</name>\\s*<value><string>([^<]*)</string>`))?.[1];
      return { name: field('name'), state: field('statename') };
    });
    return {
      ok: processes.length > 0 && processes.every((p) => p.state === 'RUNNING'),
      processes,
    };
  } catch (e) {
    return { ok: false, detail: e.message, processes: [] };
  }
}

app.get('/api/platform/health', superAdminOnly, wrap(async (_req, res) => {
  const os = await import('node:os');
  const fsp = await import('node:fs/promises');

  const load = os.loadavg();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();

  // Timed rather than assumed reachable: a database answering slowly is the
  // shape of trouble that precedes it not answering at all.
  const startedAt = Date.now();
  let db = { ok: false, ms: null, error: null };
  try {
    await pool.query('select 1');
    db = { ok: true, ms: Date.now() - startedAt, error: null };
  } catch (e) {
    db = { ok: false, ms: Date.now() - startedAt, error: e.message };
  }

  // Disk, from statfs where the platform provides it. Not available everywhere,
  // and a missing figure is reported as unknown rather than guessed at.
  let disk = null;
  try {
    const st = await fsp.statfs('/');
    disk = {
      totalBytes: st.blocks * st.bsize,
      freeBytes: st.bavail * st.bsize,
    };
  } catch { disk = null; }

  const { rows: [counts] } = await pool.query(`
    select
      (select count(*) from tenants)                          tenants,
      (select count(*) from routers where status='up')        routers_up,
      (select count(*) from routers where status='down')      routers_down,
      (select count(*) from radacct where acctstoptime is null) sessions_open`);

  // The tunnel: how many routers are actually dialled in right now.
  let tunnels = null;
  try {
    const { liveTunnels } = await import('./tunnel.js');
    tunnels = (await liveTunnels()).length;
  } catch { tunnels = null; }

  /**
   * OpenVPN and FreeRADIUS, checked rather than assumed.
   *
   * These are the two services whose failure is invisible from the app: routers
   * quietly stop dialling in, customers quietly stop authenticating, and every
   * screen keeps working. OpenVPN is judged by whether it is still writing its
   * status file; RADIUS by whether anything has authenticated recently, which
   * is the only signal available from here without speaking the protocol.
   */
  const services = {};
  try {
    const fsp2 = await import('node:fs/promises');
    const st = await fsp2.stat(process.env.OVPN_STATUS_FILE ?? '/run/openvpn/status.log');
    const ageSec = Math.round((Date.now() - st.mtimeMs) / 1000);
    // OpenVPN rewrites it every 10 seconds; a minute stale means it has stopped.
    services.openvpn = { ok: ageSec < 60, detail: `status file ${ageSec}s old` };
  } catch (e) {
    services.openvpn = { ok: false, detail: 'no status file — the tunnel service may be down' };
  }
  try {
    const { rows: [r] } = await pool.query(
      "select max(authdate) last from radpostauth where authdate > now() - interval '24 hours'");
    services.radius = r?.last
      ? { ok: true, detail: `last authentication ${new Date(r.last).toISOString()}` }
      : { ok: null, detail: 'no authentications in 24h — quiet, or not reaching us' };
  } catch (e) {
    services.radius = { ok: false, detail: e.message };
  }
  services.supervisor = await freeradiusSupervisorStatus();

  res.json({
    at: new Date().toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
    hostUptimeSeconds: Math.round(os.uptime()),
    // On Linux this is runnable processes per core; over 1.0 per core means
    // work is queueing rather than merely being busy.
    load: { one: load[0], five: load[1], fifteen: load[2], cores: os.cpus().length },
    memory: { totalBytes: totalMem, freeBytes: freeMem, processBytes: process.memoryUsage().rss },
    disk,
    db,
    tunnels,
    services,
    counts,
  });
}));

/**
 * Restart the API, which is as far as a reboot button should go.
 *
 * Deliberately not the machine. A VPS reboot from inside a web request takes
 * down the database, the tunnel and every router session with no way to report
 * whether it came back — and the one thing an operator cannot do after pressing
 * it is read the result. Restarting this process fixes the case a reboot is
 * usually reached for (a wedged API) and leaves the rest running.
 *
 * Docker's restart policy brings the process straight back.
 */
app.post('/api/platform/restart', superAdminOnly, wrap(async (_req, res) => {
  console.warn('restart requested from the platform monitor');
  res.json({ ok: true, note: 'The API is restarting. This page will reconnect in a few seconds.' });
  // After the response, so the caller is told before the process goes.
  setTimeout(() => process.exit(0), 250);
}));

app.post('/api/tenants', superAdminOnly, wrap(async (req, res) => {
  const { name, subdomain, flatMonthlyFee = null, supportPhone, hosting = 'platform' } = req.body;
  if (!['platform', 'self'].includes(hosting)) return res.status(400).json({ error: 'hosting must be platform or self' });
  if (!name || !subdomain) return res.status(400).json({ error: 'name and subdomain are required' });
  if (String(subdomain).trim().toLowerCase() === DEMO_SUBDOMAIN) return res.status(400).json({ error: `"${DEMO_SUBDOMAIN}" is reserved for the sales demo, which has its own database.` });
  const flat = flatMonthlyFee === null || flatMonthlyFee === '' ? null : Number(flatMonthlyFee);
  if (flat !== null && !(flat >= 0)) return res.status(400).json({ error: 'The flat monthly fee must be zero or more.' });
  // A self-hosted tenant is billed a flat fee: there is no revenue on this platform to tier on.
  // A platform-hosted tenant left blank is auto-charged by their own revenue tier (see charges.js).
  if (hosting === 'self' && flat === null) return res.status(400).json({ error: 'A self-hosted tenant needs a flat monthly fee.' });
  // Self-hosted tenants are agreed customers, not trials: active now, licensed for the
  // first month, with billing starting the first full month after.
  const { rows: [t] } = await pool.query(
    `insert into tenants (name, subdomain, flat_monthly_fee, support_phone, hosting,
                          status, converted_at, licence_ends)
     values ($1,$2,$3,$4,$5,
             'active', now(), $6::date)
     returning *`,
    [name, subdomain, flat, supportPhone ?? null, hosting, signupLicenceEnds()]);

  // Nothing is set up on the platform for a self-hosted tenant: no help articles,
  // no support login. Their software runs on their own server.
  if (hosting === 'self') return res.json({ ...t, instance_key_hash: undefined });

  // Starter help articles, so a new ISP is not answering the same four
  // questions from an empty page. Non-fatal: failing to seed content must not
  // fail creating the tenant.
  const { seedTenant } = await import('./seed-tenant.js');
  await seedTenant(t.id).catch((e) => console.error('seedTenant', t.id, e.message));

  // A standing maintenance login for us, invisible to the tenant and not
  // removable by them — see the platform_admin guards on GET/DELETE /api/staff.
  const maintPassword = crypto.randomBytes(6).toString('base64url');
  await pool.query(
    `insert into staff (tenant_id, name, phone, role, username, password_hash)
     values ($1, 'Vibelink support', 'platform-admin', 'platform_admin', $2, $3)`,
    [t.id, `admin-${t.subdomain}`, await auth.hashPassword(maintPassword)])
    .catch((e) => console.error('platform_admin seed', t.id, e.message));

  res.json(t);
}));

/**
 * Make a licence key for a self-hosted tenant. Shown once, here, and never again:
 * only its hash is kept. Making another replaces it — the old key stops working
 * the moment this returns, so the tenant's server must be given the new one.
 */
app.post('/api/tenants/:id/instance-key', superAdminOnly, wrap(async (req, res) => {
  const key = crypto.randomBytes(32).toString('hex');
  const hash = crypto.createHash('sha256').update(key).digest('hex');
  const { rows: [t] } = await pool.query(
    "update tenants set instance_key_hash = $2 where id = $1 and hosting = 'self' returning id, name", [req.params.id, hash]);
  if (!t) return res.status(404).json({ error: 'No such self-hosted tenant' });
  res.json({ key, name: t.name });
}));

// ── the tenant's own licence and billing ────
/**
 * A tenant paying the platform: what is owed, and two ways to pay it —
 * the platform paybill quoting the tenant's reference (matched in the C2B
 * webhook), or an M-Pesa prompt they send to their own phone from here.
 *
 * These stay open when the licence has expired: that is exactly when they are
 * needed. They are staff-only, and touch nothing a customer or hotspot
 * visitor uses — those routes are separate and are never restricted by a
 * licence.
 */
app.get('/api/billing', requirePermission('billing.view'), wrap(async (req, res) => {
  res.json(await billingSummary(req.tenant.id));
}));

/**
 * Send a tenant an M-Pesa prompt for what they owe (or an amount they choose).
 * Shared by the dashboard route and by a self-hosted server paying on its
 * tenant's behalf. Returns { status, json } for the caller to send.
 */
async function promptTenantFee(tenantId, body) {
  const summary = await billingSummary(tenantId);
  if (!summary.canPrompt) {
    return {
      status: 503,
      json: { error: summary.country === 'KE'
        ? 'M-Pesa prompts are not set up yet — pay to the paybill shown instead, or contact support.'
        : `Online licence payments are not switched on for ${summary.countryName ?? 'your country'} yet. Contact us to pay by bank transfer.` },
    };
  }

  // The method the ISP picked on its Licence page, or the default (the first) when it did not say.
  const choice = summary.payOptions.find((o) => o.id === String(body?.method ?? '')) ?? summary.payOptions[0];

  // A platform gateway (Flutterwave, Paystack, Chapa, PayChangu), charged in the ISP's own currency. The payment
  // comes back through the same tenant_fee path as an M-Pesa one (daraja.js handleStkResult → applyTenantPayment).
  if (choice.provider !== 'mpesa') {
    const { africaStk } = await import('./payments/africa.js');
    const { rows: [gw] } = await pool.query("select * from tenant_payment_config where id=$1 and scope='platform'", [choice.id]);
    if (!gw) return { status: 503, json: { error: 'Online licence payments are not switched on for your country yet. Contact us to pay by bank transfer.' } };
    const amount = body?.amount == null || body.amount === '' ? summary.amountDue : Number(body.amount);
    if (!(amount >= 1)) return { status: 400, json: { error: summary.amountDue > 0 ? 'Enter the amount to pay.' : 'Nothing is due right now. Enter an amount to pay ahead.' } };
    const { rows: [owner] } = await pool.query(
      "select email, name from staff where tenant_id=$1 and role='owner' and email is not null limit 1", [tenantId]).catch(() => ({ rows: [] }));
    try {
      const out = await africaStk(gw.tenant_id, gw, {
        phone: body?.phone, amount, accountRef: summary.billingRef, description: 'Licence',
        email: owner?.email, name: owner?.name ?? summary.tenant,
        country: summary.country, currency: summary.currency,
        purpose: { type: 'tenant_fee', tenant_id: tenantId },
      });
      return { status: 200, json: out };
    } catch (e) {
      return { status: e.status ?? 502, json: { error: e.response?.data?.message ?? e.message } };
    }
  }

  // 07xx, +2547xx and 2547xx all arrive; Daraja wants the last form.
  const phone = String(body?.phone ?? '').replace(/[^0-9+]/g, '').replace(/^\+?(?:254)?0?/, '254');
  if (!/^254[17]\d{8}$/.test(phone)) return { status: 400, json: { error: 'That does not look like a Kenyan mobile number.' } };

  const amount = body?.amount == null || body.amount === '' ? summary.amountDue : Number(body.amount);
  if (!(amount >= 10)) {
    return { status: 400, json: { error: summary.amountDue > 0 ? 'The smallest payment is KES 10.' : 'Nothing is due right now. Enter an amount of at least KES 10 to pay ahead.' } };
  }
  if (amount > 250000) return { status: 400, json: { error: 'M-Pesa allows at most KES 250,000 in one prompt.' } };

  const owner = await ownerTenantId();
  const data = await mpesa.stkPush(owner, {
    phone, amount, accountRef: summary.billingRef, description: 'Licence', platformCollect: true,
  });
  const checkoutId = data?.CheckoutRequestID ?? null;
  if (!checkoutId) return { status: 502, json: { error: 'M-Pesa did not accept the request. Try again in a moment.' } };
  await pool.query(
    `insert into stk_requests (tenant_id, provider, checkout_id, phone, amount, purpose)
     values ($1, 'daraja', $2, $3, $4, $5)
     on conflict (tenant_id, provider, checkout_id) do nothing`,
    [owner, checkoutId, phone, Math.round(amount), { type: 'tenant_fee', tenant_id: tenantId }]);
  return { status: 200, json: { checkoutId } };
}

/** Has the prompt been answered? Only for this tenant's own requests. */
async function tenantPromptStatus(tenantId, checkoutId) {
  // A Flutterwave or Paystack licence payment still pending: ask the provider, so it confirms even without its webhook.
  const { rows: [pend] } = await pool.query(
    `select * from stk_requests
      where checkout_id = $1 and purpose->>'type' = 'tenant_fee' and purpose->>'tenant_id' = $2
        and status = 'pending' and provider in ('flutterwave', 'paystack', 'chapa', 'paychangu')`,
    [checkoutId, tenantId]);
  if (pend) {
    const { checkPending } = await import('./payments/africa.js');
    await checkPending(pend).catch((e) => console.error('licence payment check:', e.message));
  }
  const { rows: [r] } = await pool.query(
    `select status, result_desc from stk_requests
      where checkout_id = $1 and purpose->>'type' = 'tenant_fee' and purpose->>'tenant_id' = $2`,
    [checkoutId, tenantId]);
  return r ? { status: r.status, message: r.result_desc } : null;
}

app.post('/api/billing/pay', requirePermission('billing.pay'), stkLimiter, wrap(async (req, res) => {
  const r = await promptTenantFee(req.tenant.id, req.body);
  res.status(r.status).json(r.json);
}));

app.get('/api/billing/pay/:checkoutId', requirePermission('billing.view'), wrap(async (req, res) => {
  const r = await tenantPromptStatus(req.tenant.id, req.params.checkoutId);
  if (!r) return res.status(404).json({ error: 'No such request' });
  res.json(r);
}));

// ── tenant charges (platform owner) ─────────
/**
 * What each tenant owes the platform for a month: a percentage of hotspot
 * revenue plus a rate per active PPPoE client, at the tenant's own rates.
 * Closed months are the stored statements; the current month is live. See
 * charges.js. Nothing here touches a tenant's payouts — those are paid in full.
 */
app.get('/api/platform/charges', superAdminOnly, wrap(async (req, res) => {
  const key = String(req.query.month ?? currentMonthKey());
  let rows;
  try { rows = await chargesFor(key); } catch (e) { return res.status(400).json({ error: e.message }); }
  const sum = (k) => rows.reduce((n, r) => n + Number(r[k] ?? 0), 0);
  res.json({
    month: key,
    current: key === currentMonthKey(),
    rows,
    totals: {
      hotspotRevenue: sum('hotspot_revenue'), hotspotFee: sum('hotspot_fee'),
      pppoeActive: sum('pppoe_active'), pppoeFee: sum('pppoe_fee'), total: sum('total'),
    },
  });
}));

/**
 * The platform's own revenue picture, for the SaaS revenue page: what was billed to tenants each month
 * against what actually came in, SMS credit sales as a second income stream, what is still unpaid and for
 * how long, and the usual recurring-revenue ratios. "Billed" is the stored statements for closed months and
 * the live estimate for the current one (chargesFor). "Received" is cash from tenants (tenant_payments,
 * which also covers activation fees) by the Nairobi month it landed in — a different thing from billed, since
 * a tenant can pay ahead or late.
 */
app.get('/api/platform/revenue-overview', superAdminOnly, wrap(async (req, res) => {
  const count = 12;
  const nowKey = currentMonthKey();
  const keys = [];
  for (let k = nowKey, i = 0; i < count; i++, k = previousMonthKey(k)) keys.unshift(k);
  const first = keys[0];
  const w = monthWindow(first);

  const [{ rows: billedRows }, { rows: receivedRows }, { rows: smsRows }, { rows: openRows }, live] = await Promise.all([
    pool.query(
      `select to_char(month, 'YYYY-MM') as m, sum(total) as billed, sum(total) filter (where status = 'paid') as paid, count(*)::int as n
         from tenant_charges where month >= $1::date group by 1`, [w.month]),
    pool.query(
      `select to_char(created_at at time zone 'Africa/Nairobi', 'YYYY-MM') as m, sum(amount) as received
         from tenant_payments where created_at >= $1::timestamptz group by 1`, [w.start]),
    pool.query(
      `select to_char(applied_at at time zone 'Africa/Nairobi', 'YYYY-MM') as m, sum(amount) as sms
         from payments where payload->>'type' in ('sms_credit', 'sms_credit_relay') and applied_at >= $1::timestamptz group by 1`, [w.start]),
    pool.query(
      `select c.tenant_id, t.name as tenant, sum(c.total) as owed, count(*)::int as statements,
              to_char(min(c.month), 'YYYY-MM') as oldest, t.billing_credit
         from tenant_charges c join tenants t on t.id = c.tenant_id
        where c.status in ('open', 'invoiced') and c.total > 0 and t.deleted_at is null
        group by c.tenant_id, t.name, t.billing_credit order by min(c.month), sum(c.total) desc`),
    chargesFor(nowKey),
  ]);

  const by = (rows, k) => Object.fromEntries(rows.map((r) => [r.m, Number(r[k])]));
  const billedBy = by(billedRows, 'billed');
  const paidBy = by(billedRows, 'paid');
  const receivedBy = by(receivedRows, 'received');
  const smsBy = by(smsRows, 'sms');
  const liveTotal = live.reduce((n, r) => n + Number(r.total ?? 0), 0);

  const series = keys.map((m) => ({
    month: m,
    billed: m === nowKey ? liveTotal : (billedBy[m] ?? 0),
    billedPaid: paidBy[m] ?? 0,
    received: receivedBy[m] ?? 0,
    sms: smsBy[m] ?? 0,
    current: m === nowKey,
  }));

  // Ratios from CLOSED months only — the current one is an estimate that grows all month.
  const closed = series.filter((s) => !s.current);
  const last = closed[closed.length - 1];
  const lastStatements = billedRows.find((r) => r.m === last?.month)?.n ?? 0;
  const lastThree = closed.slice(-3);
  const billed3 = lastThree.reduce((n, s) => n + s.billed, 0);
  const paid3 = lastThree.reduce((n, s) => n + s.billedPaid, 0);
  const prev = closed[closed.length - 2];

  const thisMonthIndex = (m) => (Number(nowKey.slice(0, 4)) * 12 + Number(nowKey.slice(5))) - (Number(m.slice(0, 4)) * 12 + Number(m.slice(5)));
  // Per statement, not per tenant: a statement is drawn on the 1st for the month before, so one for last
  // month is simply current; older ones are late by however many months have passed since.
  const { rows: openByMonth } = await pool.query(
    `select to_char(c.month, 'YYYY-MM') as m, sum(c.total) as owed
       from tenant_charges c join tenants t on t.id = c.tenant_id
      where c.status in ('open', 'invoiced') and c.total > 0 and t.deleted_at is null group by 1`);
  const buckets = { current: 0, one: 0, twoPlus: 0 };
  for (const r of openByMonth) {
    const age = thisMonthIndex(r.m);
    const owed = Number(r.owed);
    if (age <= 1) buckets.current += owed; else if (age === 2) buckets.one += owed; else buckets.twoPlus += owed;
  }

  // Churn: tenants with a statement in the month before the last closed one but none in the last — they
  // stopped being billed (suspended, removed, or no longer active). New: the reverse.
  const [{ rows: churnRows }, { rows: newRows }] = prev && last ? await Promise.all([
    pool.query(
      `select t.name from tenant_charges p join tenants t on t.id = p.tenant_id
        where to_char(p.month, 'YYYY-MM') = $1
          and not exists (select 1 from tenant_charges c where c.tenant_id = p.tenant_id and to_char(c.month, 'YYYY-MM') = $2)
        order by t.name`, [prev.month, last.month]),
    pool.query(
      `select count(*)::int as n from tenant_charges c
        where to_char(c.month, 'YYYY-MM') = $2
          and not exists (select 1 from tenant_charges p where p.tenant_id = c.tenant_id and to_char(p.month, 'YYYY-MM') = $1)`,
      [prev.month, last.month]),
  ]) : [{ rows: [] }, { rows: [{ n: 0 }] }];
  const prevStatements = billedRows.find((r) => r.m === prev?.month)?.n ?? 0;

  // Next month, as far as it can be known now: each billable tenant's fixed fee, else what their latest
  // statement came to. Revenue-share and tiered tenants can still move with their own revenue.
  const owner = await ownerTenantId();
  const { rows: [fc] } = await pool.query(
    `select coalesce(sum(coalesce(t.flat_monthly_fee,
              (select c.total from tenant_charges c where c.tenant_id = t.id order by c.month desc limit 1), 0)), 0) as total,
            count(*)::int as n
       from tenants t
      where t.status in ('active', 'readonly') and t.converted_at is not null and t.subdomain <> 'demo'
        and t.deleted_at is null and t.id is distinct from $1::uuid`, [owner]);   // an expired tenant is not billed next month

  // The last closed month's billing by how each tenant is charged.
  const { rows: modeRows } = last ? await pool.query(
    `select case when t.flat_monthly_fee is not null then 'fixed' else t.billing_mode end as model,
            sum(c.total) as total, count(*)::int as tenants
       from tenant_charges c join tenants t on t.id = c.tenant_id
      where to_char(c.month, 'YYYY-MM') = $1 group by 1 order by 2 desc`, [last.month]) : { rows: [] };

  res.json({
    byModel: modeRows.map((r) => ({ model: r.model, total: Number(r.total), tenants: r.tenants })),
    churn: {
      lost: churnRows.map((r) => r.name),
      gained: newRows[0]?.n ?? 0,
      rate: prevStatements > 0 ? (churnRows.length / prevStatements) * 100 : null,
    },
    forecast: { nextMonth: Number(fc?.total ?? 0), tenants: fc?.n ?? 0 },
    series,
    kpis: {
      mrr: last?.billed ?? 0,
      mrrChangePct: prev?.billed > 0 ? ((last.billed - prev.billed) / prev.billed) * 100 : null,
      arr: (last?.billed ?? 0) * 12,
      arpa: lastStatements > 0 ? (last.billed / lastStatements) : 0,
      payingTenants: lastStatements,
      collectionRate: billed3 > 0 ? (paid3 / billed3) * 100 : null,
      outstanding: openRows.reduce((n, r) => n + Number(r.owed), 0),
    },
    aging: buckets,
    overdue: openRows.map((r) => ({ tenantId: r.tenant_id, tenant: r.tenant, owed: Number(r.owed), statements: r.statements, oldest: r.oldest, credit: Number(r.billing_credit) })),
  });
}));

/** Draw the statements for a closed month now (the daily job does this on the 1st). */
app.post('/api/platform/charges/generate', superAdminOnly, wrap(async (req, res) => {
  const key = String(req.body?.month ?? '');
  try { monthWindow(key); } catch (e) { return res.status(400).json({ error: e.message }); }
  if (key >= currentMonthKey()) return res.status(400).json({ error: 'A month can only be closed once it has ended.' });
  res.json({ created: await snapshotCharges(key) });
}));

/** Track where a statement stands: open, invoiced, paid or waived. */
app.post('/api/platform/charges/:id/status', superAdminOnly, wrap(async (req, res) => {
  const status = req.body?.status;
  if (!['open', 'invoiced', 'paid', 'waived'].includes(status)) {
    return res.status(400).json({ error: 'Status must be open, invoiced, paid or waived.' });
  }
  const { rows: [c] } = await pool.query(
    'update tenant_charges set status=$2, note=coalesce($3, note) where id=$1 returning *',
    [req.params.id, status, req.body?.note ?? null]);
  if (!c) return res.status(404).json({ error: 'No such statement' });
  res.json(c);
}));

/**
 * Set the usage-billing rates (hotspot_commission_pct, pppoe_client_rate) for every tenant at
 * once — for the admin who wants one rate across the board rather than visiting each tenant's
 * own Edit screen. Only touches tenants on 'revenue' billing_mode; a 'tiered' tenant has no use
 * for these rates (see charges.js). `alsoNew` additionally changes the column default, so a
 * tenant that signs up after this keeps the new rate too.
 */
app.post('/api/tenants/bulk-rate', superAdminOnly, wrap(async (req, res) => {
  const has = (k) => req.body?.[k] !== undefined && req.body?.[k] !== null && req.body?.[k] !== '';
  const pppoe = has('pppoeClientRate') ? Number(req.body.pppoeClientRate) : null;
  const hotspot = has('hotspotCommissionPct') ? Number(req.body.hotspotCommissionPct) : null;
  if (pppoe === null && hotspot === null) return res.status(400).json({ error: 'Enter a PPPoE rate, a hotspot percentage, or both.' });
  if (pppoe !== null && !(pppoe >= 0 && pppoe <= 100000)) return res.status(400).json({ error: 'The PPPoE rate must be zero or more.' });
  if (hotspot !== null && !(hotspot >= 0 && hotspot <= 100)) return res.status(400).json({ error: 'The hotspot percentage must be between 0 and 100.' });

  const sets = [];
  const vals = [];
  if (pppoe !== null) { vals.push(pppoe); sets.push(`pppoe_client_rate=$${vals.length}`); }
  if (hotspot !== null) { vals.push(hotspot); sets.push(`hotspot_commission_pct=$${vals.length}`); }
  const { rowCount } = await pool.query(`update tenants set ${sets.join(', ')} where deleted_at is null and billing_mode = 'revenue'`, vals);
  if (req.body?.alsoNew) {
    // validated numbers, formatted here — DDL cannot take a parameter
    if (pppoe !== null) await pool.query(`alter table tenants alter column pppoe_client_rate set default ${pppoe.toFixed(2)}`);
    if (hotspot !== null) await pool.query(`alter table tenants alter column hotspot_commission_pct set default ${hotspot.toFixed(2)}`);
  }
  res.json({ ok: true, updated: rowCount, pppoeClientRate: pppoe, hotspotCommissionPct: hotspot, alsoNew: !!req.body?.alsoNew });
}));

/**
 * A licence date the platform owner sets or extends by hand stands until it passes: the unpaid-statement lock (jobs.js
 * expireTenantLicences) used to put it straight back to yesterday on its next run, which is why manual extensions kept
 * "expiring". Best effort — without the column (schema not applied yet) the extension itself still happens.
 */
const holdLicenceDate = (tenantId) => pool.query(
  'update tenants set lock_exempt_until = licence_ends where id = $1 and licence_ends >= current_date', [tenantId]).catch(() => {});

app.patch('/api/tenants/:id', superAdminOnly, wrap(async (req, res) => {
  const allowed = ['status', 'plan_type', 'plan_amount', 'revshare_pct', 'licence_ends', 'support_phone',
                   'platform_collect_enabled', 'settlement_phone', 'settlement_commission_pct', 'settlement_fee_mode',
                   'settlement_frequency', 'settlement_time', 'flat_monthly_fee', 'billing_mode',
                   'hotspot_commission_pct', 'pppoe_client_rate',
                   'max_concurrent_clients', 'skyplan_enabled'];
  const sets = Object.keys(req.body).filter((k) => allowed.includes(k));
  if (!sets.length) return res.status(400).json({ error: 'nothing to update' });
  // null means unlimited — the RADIUS-side check (sites-available/billing) skips
  // the cap entirely when it reads null, same convention as the MAC-lock check.
  if ('max_concurrent_clients' in req.body && req.body.max_concurrent_clients !== null) {
    const v = Number(req.body.max_concurrent_clients);
    if (!Number.isInteger(v) || v < 0) return res.status(400).json({ error: 'The concurrent client cap must be zero or more, or left blank for unlimited.' });
  }
  // What the platform charges this tenant, and how often it pays them out.
  // null leaves them auto-charged by their own monthly revenue tier (see charges.js); a number
  // overrides that with a fixed amount, the same escape hatch usage-based charging used to be.
  if ('flat_monthly_fee' in req.body && req.body.flat_monthly_fee !== null) {
    const v = Number(req.body.flat_monthly_fee);
    if (!(v >= 0 && v <= 10000000)) return res.status(400).json({ error: 'The flat monthly fee must be zero or more.' });
  }
  if ('settlement_time' in req.body && !/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(String(req.body.settlement_time))) {
    return res.status(400).json({ error: 'Payout time must look like 00:00 or 06:30.' });
  }
  if ('settlement_frequency' in req.body && !['daily', 'weekly', 'manual'].includes(req.body.settlement_frequency)) {
    return res.status(400).json({ error: 'Settlement frequency must be daily, weekly or manual.' });
  }
  if ('billing_mode' in req.body && !['revenue', 'tiered'].includes(req.body.billing_mode)) {
    return res.status(400).json({ error: 'Billing mode must be revenue or tiered.' });
  }
  if ('hotspot_commission_pct' in req.body) {
    const v = Number(req.body.hotspot_commission_pct);
    if (!(v >= 0 && v <= 100)) return res.status(400).json({ error: 'The hotspot commission must be between 0 and 100.' });
  }
  if ('pppoe_client_rate' in req.body) {
    const v = Number(req.body.pppoe_client_rate);
    if (!(v >= 0 && v <= 100000)) return res.status(400).json({ error: 'The PPPoE rate must be zero or more.' });
  }
  const { rows: [t] } = await pool.query(
    `update tenants set ${sets.map((k, i) => `${k}=$${i + 2}`).join(', ')} where id=$1 returning *`,
    [req.params.id, ...sets.map((k) => req.body[k])]);
  if (!t) return res.status(404).json({ error: 'not found' });
  if (sets.includes('licence_ends')) await holdLicenceDate(t.id);
  // Suspended from here is the platform owner's own decision (a full stop the nightly job never lifts); any other status
  // clears the reason. Expired-licence suspensions are made by that job, with reason 'expired'.
  if (sets.includes('status')) {
    const reason = t.status === 'suspended' ? 'manual' : null;
    await pool.query('update tenants set suspended_reason=$2 where id=$1', [t.id, reason]).catch(() => {});
    t.suspended_reason = reason;
  }
  res.json(t);
}));

/**
 * Turn a tenant into a paying customer: active, with a licence for this many
 * days (30 by default). This is what ends a trial and starts the billing clock —
 * their first statement is the first full month after today. Adding days or
 * setting a date (below) changes how long they have, but never starts billing.
 */
app.post('/api/tenants/:id/activate', superAdminOnly, wrap(async (req, res) => {
  const days = Number(req.body?.days ?? 30);
  if (!Number.isFinite(days) || days < 1 || days > 3650) {
    return res.status(400).json({ error: 'days must be between 1 and 3650' });
  }
  const { rows: [t] } = await pool.query(
    `update tenants set status = 'active', converted_at = coalesce(converted_at, now()),
            -- Added on top of whatever is left. The days asked for, but never short of the end of
            -- the month after next counted from today, so the first statement (due on the 1st of
            -- that month) does not arrive after the licence ends.
            licence_ends = (greatest(coalesce(licence_ends, current_date), current_date)
              + greatest($2::int, (date_trunc('month', current_date) + interval '3 months' - interval '1 day')::date - current_date)
                * interval '1 day')::date
      where id = $1 returning id, name, status, licence_ends, converted_at`,
    [req.params.id, Math.round(days)]);
  if (!t) return res.status(404).json({ error: 'not found' });
  await holdLicenceDate(t.id);
  res.json(t);
}));

/**
 * Add or remove licence days.
 *
 * Billing lives in WHMCS now, so this is the switch that carries its decisions
 * across: a payment there means days here. Relative rather than absolute because
 * that is how it is actually used — "give them another month", "take back the
 * week they did not pay for" — and it counts from today when a licence has
 * already lapsed, so an expired tenant gets the full extension rather than days
 * swallowed by the gap.
 */
app.post('/api/tenants/:id/licence', superAdminOnly, wrap(async (req, res) => {
  const days = Number(req.body?.days);
  if (!Number.isFinite(days) || days === 0)
    return res.status(400).json({ error: 'days must be a non-zero number' });

  const { rows: [t] } = await pool.query(
    `update tenants set licence_ends =
       greatest(coalesce(licence_ends, current_date), current_date) + ($2 || ' days')::interval
     where id=$1 returning id, name, licence_ends`,
    [req.params.id, days]);
  if (!t) return res.status(404).json({ error: 'not found' });

  // Days back on the clock should restore access without waiting for anything.
  if (days > 0) {
    await pool.query(
      "update tenants set status='active', suspended_reason=null where id=$1 and status in ('readonly','suspended')",
      [t.id]);
    await holdLicenceDate(t.id);
  }
  res.json(t);
}));

/**
 * List every staff login for a tenant, for account recovery.
 *
 * Never returns password_hash — the operator has no use for the hash itself,
 * only the ability to reset it below.
 */
/**
 * The platform owner's own SMS gateway(s) — a tenant with none of their own
 * configured (or an exhausted one) falls back to sending through whichever
 * of these it is assigned (tenants.platform_sms_gateway_id), or the one
 * flagged default when it has no specific assignment. More than one row
 * exists so tenants can be split across sender IDs (e.g. two approved
 * sender names under the same provider account) rather than every tenant
 * sharing one; credentials only ever come back as which keys are set,
 * matching how a tenant's own SMS gateway settings already behave.
 */
/**
 * Sibling Vibelink deployments that relay SMS through this platform's own
 * gateway(s) — see sendViaPlatformGateway/gatewayForSource in sms.js. Just
 * the one today; a fixed list rather than a discoverable/dynamic one because
 * onboarding a new sibling deployment is already a manual, code-level step
 * (its own PLATFORM_SMS_RELAY_KEY, its own env vars pointed at this
 * platform), not something that shows up here on its own.
 */
const KNOWN_RELAY_SOURCES = [
  { source: 'co.ke', label: 'billing.vibelink.co.ke' },
];

app.get('/api/platform/sms-gateways', superAdminOnly, wrap(async (req, res) => {
  const { PROVIDER_FIELDS, missingCredentials } = await import('./sms.js');
  const { rows } = await pool.query(
    `select id, name, provider, credentials, price_per_credit, is_default
       from platform_sms_gateways order by is_default desc, name`);
  const { rows: assigned } = await pool.query(
    'select source, gateway_id from platform_sms_relay_sources');
  const bySource = new Map(assigned.map((r) => [r.source, r.gateway_id]));
  res.json({
    gateways: rows.map(({ credentials, ...g }) => ({
      ...g,
      pricePerCredit: Number(g.price_per_credit),
      isDefault: g.is_default,
      credentialKeys: Object.entries(credentials ?? {})
        .filter(([, v]) => String(v ?? '').trim())
        .map(([k]) => k),
      missing: missingCredentials(g.provider, credentials ?? {}),
    })),
    fields: PROVIDER_FIELDS,
    relaySources: KNOWN_RELAY_SOURCES.map((s) => ({ ...s, gatewayId: bySource.get(s.source) ?? null })),
  });
}));

/** Which platform gateway a sibling deployment's relayed SMS sends through — null clears it back to whichever is flagged default. */
app.put('/api/platform/sms-relay-sources/:source', superAdminOnly, wrap(async (req, res) => {
  if (!KNOWN_RELAY_SOURCES.some((s) => s.source === req.params.source)) {
    return res.status(404).json({ error: 'Unknown relay source' });
  }
  const gatewayId = req.body?.gatewayId || null;
  if (gatewayId) {
    const { rows: [g] } = await pool.query('select id from platform_sms_gateways where id=$1', [gatewayId]);
    if (!g) return res.status(404).json({ error: 'No such gateway' });
    await pool.query(
      `insert into platform_sms_relay_sources (source, gateway_id) values ($1,$2)
       on conflict (source) do update set gateway_id = excluded.gateway_id`,
      [req.params.source, gatewayId]);
  } else {
    await pool.query('delete from platform_sms_relay_sources where source=$1', [req.params.source]);
  }
  res.json({ ok: true });
}));

/** The real balance on one of the platform owner's gateway accounts — cached 5 minutes, same as a tenant's own. */
app.get('/api/platform/sms-gateways/:id/balance', superAdminOnly, wrap(async (req, res) => {
  const { platformSmsBalance } = await import('./sms.js');
  res.json(await platformSmsBalance({ force: req.query.force === '1', gatewayId: req.params.id }));
}));

app.post('/api/platform/sms-gateways', superAdminOnly, wrap(async (req, res) => {
  const { name, provider, credentials = {}, pricePerCredit, isDefault } = req.body ?? {};
  const { PROVIDER_FIELDS } = await import('./sms.js');
  if (!String(name ?? '').trim()) return res.status(400).json({ error: 'Name is required' });
  if (!PROVIDER_FIELDS[provider]) return res.status(400).json({ error: 'unknown gateway' });

  const { rows: [{ count }] } = await pool.query('select count(*)::int from platform_sms_gateways');
  // The very first gateway is always the default — there is never a moment
  // with gateways configured but none of them being what a tenant with no
  // assignment actually falls back to.
  const makeDefault = isDefault || count === 0;
  if (makeDefault) await pool.query('update platform_sms_gateways set is_default = false');

  const { rows: [row] } = await pool.query(
    `insert into platform_sms_gateways (name, provider, credentials, price_per_credit, is_default)
     values ($1, $2, $3, coalesce($4::numeric, 2), $5) returning id`,
    [name.trim(), provider, credentials, pricePerCredit != null ? Number(pricePerCredit) : null, makeDefault]);
  res.json({ ok: true, id: row.id });
}));

/** A platform SMS gateway's stored keys, for the edit form. Platform owner only. */
app.get('/api/platform/sms-gateways/:id/credentials', superAdminOnly, wrap(async (req, res) => {
  const { rows: [g] } = await pool.query(
    'select credentials from platform_sms_gateways where id=$1', [req.params.id]);
  if (!g) return res.status(404).json({ error: 'not found' });
  res.json({ credentials: g.credentials ?? {} });
}));

app.put('/api/platform/sms-gateways/:id', superAdminOnly, wrap(async (req, res) => {
  const { name, provider, credentials = {}, pricePerCredit, isDefault } = req.body ?? {};
  const { PROVIDER_FIELDS } = await import('./sms.js');
  if (provider != null && !PROVIDER_FIELDS[provider]) return res.status(400).json({ error: 'unknown gateway' });

  // Blank fields keep whatever secret is already stored, same as a
  // tenant's own SMS gateway form — the operator never has to re-type an
  // API key just to change one other field.
  const incoming = Object.fromEntries(
    Object.entries(credentials).filter(([, v]) => String(v ?? '').trim() !== ''));

  if (isDefault) await pool.query('update platform_sms_gateways set is_default = false where id <> $1', [req.params.id]);

  const { rowCount } = await pool.query(
    `update platform_sms_gateways set
       name = coalesce($2, name),
       provider = coalesce($3, provider),
       credentials = credentials || $4::jsonb,
       price_per_credit = coalesce($5::numeric, price_per_credit),
       is_default = case when $6 then true else is_default end
     where id = $1`,
    [req.params.id, name?.trim() || null, provider ?? null, incoming,
     pricePerCredit != null ? Number(pricePerCredit) : null, !!isDefault]);
  if (!rowCount) return res.status(404).json({ error: 'No such gateway' });
  res.json({ ok: true });
}));

app.delete('/api/platform/sms-gateways/:id', superAdminOnly, wrap(async (req, res) => {
  const { rows: [g] } = await pool.query('delete from platform_sms_gateways where id=$1 returning is_default', [req.params.id]);
  if (!g) return res.status(404).json({ error: 'No such gateway' });
  // Deleting the default leaves nothing for an unassigned tenant to fall
  // back to — promote whatever is left rather than silently going dark.
  if (g.is_default) {
    await pool.query(
      `update platform_sms_gateways set is_default = true
        where id = (select id from platform_sms_gateways order by name limit 1)`);
  }
  res.json({ ok: true });
}));

/*
 * Low SMS balance alerts for tenants on the platform gateway (sms-low-alert.js): the switch and threshold, who is low now, and
 * "send now" for some or all of them. Platform owner only.
 */
app.get('/api/platform/sms-low-alert', superAdminOnly, wrap(async (_req, res) => {
  const m = await import('./sms-low-alert.js');
  const s = await m.getLowAlertSettings();
  res.json({ ...s, low: s.ready ? await m.lowTenants(s.threshold) : [] });
}));
app.put('/api/platform/sms-low-alert', superAdminOnly, wrap(async (req, res) => {
  const m = await import('./sms-low-alert.js');
  if (!(await m.getLowAlertSettings()).ready) return res.status(409).json({ error: 'Run the low-balance alert SQL on this server first.' });
  res.json(await m.setLowAlertSettings({ enabled: req.body?.enabled, threshold: req.body?.threshold }));
}));
app.post('/api/platform/sms-low-alert/send', superAdminOnly, wrap(async (req, res) => {
  const m = await import('./sms-low-alert.js');
  const s = await m.getLowAlertSettings();
  if (!s.ready) return res.status(409).json({ error: 'Run the low-balance alert SQL on this server first.' });
  const ids = Array.isArray(req.body?.tenantIds) && req.body.tenantIds.length
    ? req.body.tenantIds.map(String).slice(0, 500)
    : (await m.lowTenants(s.threshold)).map((t) => t.id);
  const sent = [];
  for (const id of ids) sent.push(await m.sendLowAlert(id).catch((e) => ({ id, error: e.message })));
  res.json({ sent });
}));

/** Which platform gateway a tenant falls back to — null clears it back to whichever is flagged default. */
app.put('/api/tenants/:id/sms-gateway', superAdminOnly, wrap(async (req, res) => {
  const gatewayId = req.body?.gatewayId || null;
  const { rowCount } = await pool.query(
    'update tenants set platform_sms_gateway_id=$2 where id=$1', [req.params.id, gatewayId]);
  if (!rowCount) return res.status(404).json({ error: 'No such tenant' });
  res.json({ ok: true });
}));

/**
 * Top up (or set) how many messages a tenant may send through the platform
 * gateway before it stops — deliberately a small, explicit balance per
 * tenant rather than a switch, so one tenant's volume can never quietly
 * become the platform owner's own bill without them having chosen it.
 */
app.post('/api/tenants/:id/sms-balance', superAdminOnly, wrap(async (req, res) => {
  const { delta, set, cost, paidTo } = req.body ?? {};
  const { rows: [t] } = await pool.query(
    set != null
      ? 'update tenants set platform_sms_balance=$2 where id=$1 returning platform_sms_balance'
      : 'update tenants set platform_sms_balance=greatest(platform_sms_balance + $2, 0) where id=$1 returning platform_sms_balance',
    [req.params.id, set != null ? Number(set) : Number(delta) || 0]);
  if (!t) return res.status(404).json({ error: 'No such tenant' });

  // Optional: this top-up was a real purchase from the upstream SMS
  // provider, not just a correction or goodwill credit — log it as an
  // expense on the platform owner's own tenant so it shows up in that
  // tenant's Expenses log like any other cost of running the business.
  const costValue = Number(cost);
  if (costValue > 0) {
    const { rows: [owner] } = await pool.query(
      "select tenant_id from staff where is_super_admin and tenant_id is not null limit 1");
    if (owner) {
      await pool.query(
        `insert into expenses (tenant_id, category, description, amount, paid_to, status, created_by, paid_at)
         values ($1,'SMS',$2,$3,$4,'paid',$5,now())`,
        [owner.tenant_id, `SMS credit top-up for tenant ${req.params.id}`, costValue,
         paidTo || 'SMS gateway provider', req.session?.staff_id ?? null]);
    }
  }
  res.json({ platform_sms_balance: t.platform_sms_balance });
}));

app.get('/api/tenants/:id/staff', superAdminOnly, wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select id, name, phone, email, username, role, is_super_admin, last_seen
       from staff where tenant_id=$1 order by (role='owner') desc, name`,
    [req.params.id]);
  res.json(rows);
}));

/**
 * Reset a tenant staff member's sign-in details.
 *
 * Operators lock themselves out and there was nobody who could help — no reset
 * path existed at all, so the only recovery was editing the database by hand.
 * The password is returned once so it can be read down the phone, and stored
 * only as a hash. Works for any staff row on the tenant, not just the owner —
 * a cashier or technician can forget their login just as easily.
 */
app.post('/api/tenants/:id/staff/:staffId', superAdminOnly, wrap(async (req, res) => {
  const { email, username, password } = req.body ?? {};

  const { rows: [target] } = await pool.query(
    'select id from staff where id=$1 and tenant_id=$2', [req.params.staffId, req.params.id]);
  if (!target) return res.status(404).json({ error: 'No such staff account on that tenant.' });

  // Both are unique across the whole platform, so a clash has to be caught here
  // rather than surfacing as a constraint violation the operator cannot read.
  if (email) {
    const { rowCount } = await pool.query(
      'select 1 from staff where lower(email)=lower($1) and id<>$2', [String(email).trim(), target.id]);
    if (rowCount) return res.status(409).json({ error: 'Another account already uses that email.' });
  }
  const user = username ? String(username).trim().replace(/[^A-Za-z0-9._-]/g, '') : null;
  if (user) {
    const { rowCount } = await pool.query(
      'select 1 from staff where lower(username)=lower($1) and id<>$2', [user, target.id]);
    if (rowCount) return res.status(409).json({ error: `The username "${user}" is taken.` });
  }

  // Generated when asked for rather than accepted from the form: nobody should
  // be choosing another person's password, and it is never stored in the clear.
  const fresh = password === true ? generatePassword(12) : null;
  const hash = fresh ? await auth.hashPassword(fresh) : null;

  const { rows: [s] } = await pool.query(
    `update staff set
       email = coalesce(nullif($2,''), email),
       username = coalesce($3, username),
       password_hash = coalesce($4, password_hash)
     where id=$1 returning email, username`,
    [target.id, email ? String(email).trim() : '', user, hash]);

  // Signing them out everywhere: a reset that leaves old sessions alive has not
  // actually taken the account back.
  if (fresh) await pool.query('delete from admin_sessions where staff_id=$1', [target.id]);

  res.json({ email: s.email, username: s.username, password: fresh });
}));

// ── fair use policy ───────────────────────────────
app.get('/api/fup-policies', wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select f.*, p.title as plan_title from fup_policies f
     left join plans p on p.id = f.plan_id
     where f.tenant_id=$1 order by f.name`, [req.tenant.id]);
  res.json(rows);
}));

const fupBody = (b) => ({
  name: b.name,
  appliesTo: b.planId ? 'plan' : 'all',
  planId: b.planId || null,
  dataCapGb: Number(b.dataCapGb),
  windowPeriod: b.windowPeriod ?? 'monthly',
  throttleDown: Math.round(Number(b.throttleDown) || 0),
  throttleUp: Math.round(Number(b.throttleUp) || 0),
  notifyAtPct: Number(b.notifyAtPct) || 80,
  enabled: b.enabled !== false,
});

app.post('/api/fup-policies', wrap(async (req, res) => {
  const f = fupBody(req.body);
  if (!f.name?.trim()) return res.status(400).json({ error: 'Name the policy' });
  if (!Number.isFinite(f.dataCapGb) || f.dataCapGb <= 0)
    return res.status(400).json({ error: 'Data cap must be a positive number of GB' });
  // RouterOS reads a rate of 0 as "no limit", the opposite of a throttle.
  if (!(f.throttleDown > 0) || !(f.throttleUp > 0))
    return res.status(400).json({ error: 'Set the speed to throttle to, for download and upload' });
  const { rows: [row] } = await pool.query(
    `insert into fup_policies (tenant_id, name, applies_to, plan_id, data_cap_gb,
       window_period, throttle_down, throttle_up, notify_at_pct, enabled)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *`,
    [req.tenant.id, f.name, f.appliesTo, f.planId, f.dataCapGb, f.windowPeriod,
     f.throttleDown, f.throttleUp, f.notifyAtPct, f.enabled]);
  res.json(row);
}));

app.put('/api/fup-policies/:id', wrap(async (req, res) => {
  const f = fupBody(req.body);
  if (!(f.throttleDown > 0) || !(f.throttleUp > 0))
    return res.status(400).json({ error: 'Set the speed to throttle to, for download and upload' });
  const { rows: [row] } = await pool.query(
    `update fup_policies set name=$3, applies_to=$4, plan_id=$5, data_cap_gb=$6,
       window_period=$7, throttle_down=$8, throttle_up=$9, notify_at_pct=$10, enabled=$11
     where tenant_id=$1 and id=$2 returning *`,
    [req.tenant.id, req.params.id, f.name, f.appliesTo, f.planId, f.dataCapGb,
     f.windowPeriod, f.throttleDown, f.throttleUp, f.notifyAtPct, f.enabled]);
  if (!row) return res.status(404).json({ error: 'not found' });
  res.json(row);
}));

app.delete('/api/fup-policies/:id', wrap(async (req, res) => {
  await pool.query('delete from fup_policies where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  res.json({ ok: true });
}));

/** Live usage against each cap, for the FUP screen. */
app.get('/api/fup-usage', wrap(async (req, res) => {
  const { usageReport } = await import('./fup.js');
  res.json(await usageReport(req.tenant.id));
}));

/**
 * MRR, churn and revenue — the real-time-dashboard metrics every ISP
 * platform reviewed for this feature (Sonar's "MRR, churn and network
 * health on one dashboard") leads with, none of which existed anywhere in
 * this app before. MRR is normalised to a monthly-equivalent figure per
 * plan (duration_min lets a plan be weekly/quarterly/whatever and still
 * roll up honestly) rather than just summing sticker prices, which would
 * overstate a base with non-monthly plans on it.
 */
app.get('/api/analytics/mrr', requirePermission('analytics.view'), wrap(async (req, res) => {
  const { rows: [mrrRow] } = await pool.query(
    `select coalesce(sum(coalesce(s.custom_price, p.price) * (43200.0 / greatest(p.duration_min, 1))), 0) as mrr,
            count(*) as active_count
       from subscribers s join plans p on p.id = s.plan_id
      where s.tenant_id=$1 and s.status in ('active','grace')`,
    [req.tenant.id]);

  const { rows: [monthRow] } = await pool.query(
    `select
       (select count(*) from subscribers where tenant_id=$1 and created_at >= date_trunc('month', now())) as new_this_month,
       (select count(*) from subscribers where tenant_id=$1 and status in ('expired','suspended')
          and expires_at >= date_trunc('month', now())) as churned_this_month,
       (select coalesce(sum(amount), 0) from payments
         where tenant_id=$1 and status='applied' and received_at >= date_trunc('month', now())) as revenue_this_month`,
    [req.tenant.id]);

  const { rows: [baseRow] } = await pool.query(
    `select count(*) filter (where status in ('active','grace')) as retained,
            count(*) filter (where status in ('expired','suspended')) as lost
       from subscribers where tenant_id=$1`,
    [req.tenant.id]);

  const base = Number(baseRow.retained) + Number(baseRow.lost);
  res.json({
    mrr: Math.round(Number(mrrRow.mrr)),
    activeCount: Number(mrrRow.active_count),
    newThisMonth: Number(monthRow.new_this_month),
    churnedThisMonth: Number(monthRow.churned_this_month),
    revenueThisMonth: Number(monthRow.revenue_this_month),
    // Snapshot churn — current lost/base, not a rolling cohort measure —
    // for the same reason ARPU below is a snapshot: there is no
    // status-history table to compute a true monthly cohort rate from yet.
    churnRatePct: base ? Math.round((Number(baseRow.lost) / base) * 1000) / 10 : 0,
    arpu: mrrRow.active_count > 0 ? Math.round(Number(mrrRow.mrr) / Number(mrrRow.active_count)) : 0,
  });
}));

/**
 * Per-router live load, split PPPoE/hotspot: how many belong to each router right
 * now, and how many of those are actually connected this moment — not the client-side
 * "Load per router" card above it, which just counts store.clients (capped at 200
 * rows by GET /api/subscribers) and cannot tell online from merely-on-the-books.
 *
 * "Online" is computed the exact same way each service's own screen already does —
 * PPPoE: GET /api/subscribers' own radacct/live_sessions check. Hotspot: GET
 * /api/vouchers' own check, plus a bypass-bound device (a TV/console with no RADIUS
 * login of its own) counting as online while its voucher is still valid, for the
 * same reason that screen treats it that way. A hotspot "total" here means
 * currently-valid vouchers on that router (status='in_use', not expired) — the
 * live figure, not "every code this router has ever sold."
 */
app.get('/api/analytics/router-load', requirePermission('analytics.view'), wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select r.id, r.name, r.status as router_status,
            coalesce(pp.total, 0)::int as pppoe_total, coalesce(pp.online, 0)::int as pppoe_online,
            coalesce(hs.total, 0)::int as hotspot_total, coalesce(hs.online, 0)::int as hotspot_online
       from routers r
       left join lateral (
         select count(*) as total,
                count(*) filter (where (a.framedipaddress is not null or live.username is not null)) as online
           from subscribers s
           left join lateral (
             select framedipaddress from radacct
              where username = s.pppoe_user and acctstoptime is null
                and coalesce(acctupdatetime, acctstarttime) > now() - interval '15 minutes'
              order by acctstarttime desc limit 1) a on true
           left join lateral (
             select username from live_sessions
              where tenant_id = s.tenant_id and username = s.pppoe_user
                and seen_at > now() - interval '5 minutes') live on true
          where s.router_id = r.id and s.service = 'pppoe' and s.pppoe_user is not null
       ) pp on true
       left join lateral (
         select count(*) as total,
                count(*) filter (where (a.framedipaddress is not null or live.username is not null
                  or (dev.mac is not null))) as online
           from vouchers v
           left join lateral (
             select framedipaddress from radacct
              where username = v.code and acctstoptime is null
                and coalesce(acctupdatetime, acctstarttime) > now() - interval '15 minutes'
              order by acctstarttime desc limit 1) a on true
           left join lateral (
             select username from live_sessions
              where tenant_id = v.tenant_id and username = v.code
                and seen_at > now() - interval '5 minutes') live on true
           left join lateral (
             select mac from voucher_devices where voucher_id = v.id order by added_at desc limit 1) dev on true
          where v.router_id = r.id and v.status = 'in_use' and (v.expires_at is null or v.expires_at > now())
       ) hs on true
      where r.tenant_id = $1
      order by r.name`,
    [req.tenant.id]);
  res.json(rows);
}));

/** Run enforcement now rather than waiting for the quarter-hour cron. */
app.post('/api/fup-enforce', wrap(async (req, res) => {
  const { enforceForTenant } = await import('./fup.js');
  res.json(await enforceForTenant(req.tenant.id));
}));

/** Lift a fair-use throttle early — a goodwill top-up for the rest of the window. */
app.post('/api/fup-usage/:subscriberId/restore', wrap(async (req, res) => {
  const { clearFupThrottle } = await import('./radius.js');
  const { withTenant } = await import('./db.js');
  const ok = await withTenant(req.tenant.id, (c) => clearFupThrottle(c, req.tenant.id, req.params.subscriberId));
  await pool.query(
    `update fup_state set throttled=false, warned=false
     where tenant_id=$1 and subscriber_id=$2 and window_start >= date_trunc('day', now())::date`,
    [req.tenant.id, req.params.subscriberId]);
  res.json({ ok, restored: ok });
}));

// ── SLA edit ──────────────────────────────────────
app.put('/api/sla-policies/:id', wrap(async (req, res) => {
  const { name, priority, respondMins, resolveMins, uptime, businessHours, escalateTo, enabled } = req.body;
  const { rows: [p] } = await pool.query(
    `update sla_policies set name=coalesce($3,name), priority=coalesce($4,priority),
       respond_mins=coalesce($5,respond_mins), resolve_mins=coalesce($6,resolve_mins),
       uptime=coalesce($7,uptime), business_hours=$8, escalate_to=$9,
       enabled=coalesce($10,enabled)
     where tenant_id=$1 and id=$2 returning *`,
    [req.tenant.id, req.params.id, name ?? null, priority ?? null, respondMins ?? null,
     resolveMins ?? null, uptime ?? null, businessHours ?? null, escalateTo || null,
     typeof enabled === 'boolean' ? enabled : null]);
  if (!p) return res.status(404).json({ error: 'not found' });
  res.json(p);
}));

// ── ticket detail and notes ───────────────────────
app.get('/api/tickets/:id', requirePermission('tickets.view'), wrap(async (req, res) => {
  const { rows: [t] } = await pool.query(
    `select tk.*, s.name as subscriber_name, s.phone as subscriber_phone, st.name as assignee_name,
            sp.name as sla_policy_name, rp.title as requested_plan_title
     from tickets tk
     left join subscribers s on s.id = tk.subscriber_id
     left join staff st on st.id = tk.assigned_to
     left join sla_policies sp on sp.id = tk.sla_policy_id
     left join plans rp on rp.id = tk.requested_plan_id
     where tk.tenant_id=$1 and tk.id=$2`, [req.tenant.id, req.params.id]);
  if (!t) return res.status(404).json({ error: 'not found' });
  // ticket_notes.ticket_id is a plain FK to tickets(id), not composite on
  // (tenant_id, id) — without this filter, a note written into another
  // tenant's ticket (see the insert below, which had the same gap) would
  // read back here as if it were this tenant's own.
  const { rows: notes } = await pool.query(
    'select * from ticket_notes where tenant_id=$1 and ticket_id=$2 order by at', [req.tenant.id, req.params.id]);
  // What the technician did in the field app: photos (the images are served by /api/field/photos/:id) and the
  // equipment recorded, with any the office has to check.
  const { rows: photos } = await pool.query(
    'select id, kind, taken_at from ticket_photos where tenant_id=$1 and ticket_id=$2 order by taken_at', [req.tenant.id, req.params.id]);
  const { rows: equipment } = await pool.query(
    `select id, name, category, serial_number, mac_address, quantity, deducted, needs_review, review_reason, created_at
       from job_equipment where tenant_id=$1 and ticket_id=$2 order by created_at`, [req.tenant.id, req.params.id]);
  res.json({ ...t, notes, photos, equipment });
}));

app.post('/api/tickets/:id/notes', wrap(async (req, res) => {
  const { body, internal = true } = req.body;
  if (!body?.trim()) return res.status(400).json({ error: 'Write something first' });
  // The ticket named in the URL must actually belong to this tenant before
  // anything is written against it — this used to insert straight from
  // req.params.id with no check at all, so any authenticated staff member
  // on any tenant who knew or was given another tenant's ticket id could
  // write a note into that tenant's support queue and silently bump its
  // updated_at, and that tenant would then read the forged note back as
  // their own (see the select above).
  const { rows: [owned] } = await pool.query(
    'select 1 from tickets where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  if (!owned) return res.status(404).json({ error: 'not found' });
  const { rows: [n] } = await pool.query(
    `insert into ticket_notes (tenant_id, ticket_id, author, body, internal)
     values ($1,$2,$3,$4,$5) returning *`,
    [req.tenant.id, req.params.id, req.session?.name ?? 'system', body, internal]);
  await pool.query('update tickets set updated_at=now() where id=$1 and tenant_id=$2', [req.params.id, req.tenant.id]);
  res.json(n);
}));

// ── tenant delete (platform owner) ────────────────
/**
 * What stands in the way of erasing a tenant: money that is owed either way, or in flight. Erasing a tenant
 * also erases its payout and payment records, so these must be settled first (or knowingly overridden).
 */
async function tenantDeleteCheck(id) {
  const { rows: [t] } = await pool.query('select id, name, subdomain, status, deleted_at, billing_credit from tenants where id=$1', [id]);
  if (!t) return null;
  const { rows: [p] } = await pool.query(
    `select count(*) filter (where status='processing')::int as processing_n,
            coalesce(sum(amount) filter (where status='processing'), 0) as processing_kes,
            coalesce(sum(amount) filter (where status='pending'), 0) as pending_kes
       from settlements where tenant_id=$1`, [id]);
  const { rows: [owed] } = await pool.query(
    "select coalesce(sum(total), 0) as kes from tenant_charges where tenant_id=$1 and status in ('open', 'invoiced')", [id]);
  const kes = (n) => Number(n).toLocaleString('en-KE');
  const blockers = [];
  if (p.processing_n) blockers.push({ kind: 'processing', text: `${p.processing_n} payout${p.processing_n === 1 ? '' : 's'} (KES ${kes(p.processing_kes)}) sent to Safaricom and not confirmed` });
  if (Number(p.pending_kes) > 0) blockers.push({ kind: 'pending', text: `KES ${kes(p.pending_kes)} collected for them and not yet paid out` });
  if (Number(owed.kes) > 0) blockers.push({ kind: 'owes', text: `KES ${kes(owed.kes)} of your statements to them are unpaid` });
  if (Number(t.billing_credit) > 0) blockers.push({ kind: 'credit', text: `KES ${kes(t.billing_credit)} of prepaid credit on their account` });
  return { tenant: t, blockers };
}

app.get('/api/tenants/:id/delete-check', superAdminOnly, wrap(async (req, res) => {
  const c = await tenantDeleteCheck(req.params.id);
  if (!c) return res.status(404).json({ error: 'not found' });
  res.json({ blockers: c.blockers });
}));

/**
 * Remove a tenant: suspended and hidden, everything kept. Its address answers "not available", its staff are
 * signed out, background jobs and payouts skip it. Restore undoes it; Delete permanently (below) erases it.
 */
app.post('/api/tenants/:id/remove', superAdminOnly, wrap(async (req, res) => {
  if (req.params.id === req.tenant.id) return res.status(400).json({ error: 'You cannot remove the tenant you are signed in to.' });
  const { rows: [t] } = await pool.query(
    `update tenants set status='suspended', deleted_at=now(), deleted_by=$2 where id=$1 and deleted_at is null returning id, name, subdomain`,
    [req.params.id, req.session?.name ?? 'platform owner']);
  if (!t) return res.status(404).json({ error: 'not found, or already removed' });
  await pool.query('delete from admin_sessions where tenant_id=$1', [req.params.id]);
  res.json({ ok: true, ...t });
}));

app.post('/api/tenants/:id/restore', superAdminOnly, wrap(async (req, res) => {
  const { rows: [t] } = await pool.query(
    "update tenants set deleted_at=null, deleted_by=null where id=$1 and deleted_at is not null returning id, name, subdomain, status", [req.params.id]);
  if (!t) return res.status(404).json({ error: 'not found, or not removed' });
  res.json({ ok: true, ...t });   // still suspended: reactivate it from Edit when ready
}));

/** The only way to erase a tenant: it must already be removed, you type its address, and money in flight blocks it unless overridden. */
app.post('/api/tenants/:id/purge', superAdminOnly, wrap(async (req, res) => {
  if (req.params.id === req.tenant.id) return res.status(400).json({ error: 'You cannot delete the tenant you are signed in to.' });
  const c = await tenantDeleteCheck(req.params.id);
  if (!c) return res.status(404).json({ error: 'not found' });
  if (!c.tenant.deleted_at) return res.status(400).json({ error: 'Remove it first — a tenant is only erased after it has been removed.' });
  if (String(req.body?.confirm ?? '') !== c.tenant.subdomain) return res.status(400).json({ error: 'Type the tenant\'s address exactly to confirm.' });
  if (c.blockers.length && !req.body?.force) {
    return res.status(409).json({ error: 'There is money still to settle with this tenant.', blockers: c.blockers });
  }
  const { rows: [t] } = await pool.query('delete from tenants where id=$1 returning name, subdomain', [req.params.id]);
  res.json({ ok: true, ...t });
}));

/** Kept only so an old screen gets a clear answer. */
app.delete('/api/tenants/:id', superAdminOnly, wrap(async (_req, res) => {
  res.status(400).json({ error: 'Use Remove first; a removed tenant can then be deleted permanently.' });
}));

// ── payment gateways: several per provider ────────
app.get('/api/payment-gateways', requirePermission('payment_gateways.view'), wrap(async (req, res) => {
  // The platform's own paybill is listed only to the platform owner, and only when asked for.
  const scope = req.query.scope === 'platform' && req.session?.is_super_admin ? 'platform' : 'tenant';
  const { rows } = await pool.query(
    `select id, provider, label, shortcode, is_default, is_platform_collect, enabled_pppoe, enabled_hotspot,
            last_callback_at, credentials
     from tenant_payment_config where tenant_id=$1 and scope=$2
     order by provider, is_default desc, label nulls last`, [req.tenant.id, scope]);
  // Report which secrets are set without ever sending them back to the browser.
  res.json(rows.map(({ credentials, ...g }) => ({
    ...g,
    // Where a direct-settlement gateway pays out is not a secret, and the form needs it to show what is saved.
    ...(g.provider === 'piggyback_till' ? { dest: { dest_type: credentials?.dest_type ?? 'till', bank: credentials?.bank ?? '', account: credentials?.account ?? '' } } : {}),
    credentialKeys: Object.entries(credentials ?? {})
      .filter(([, v]) => String(v ?? '').trim())
      .map(([k]) => k),
  })));
}));

/**
 * The platform owner's own ISP portal decides how it collects, like any other ISP: through the platform's paybill, or
 * its own. (Every other ISP's setting is changed by the platform owner under ISP tenants.) With a paybill of its own
 * saved, that paybill is used either way.
 */
app.put('/api/payment-gateways/collection', requirePermission('payment_gateways.edit'), wrap(async (req, res) => {
  if (!req.session?.is_super_admin) return res.status(403).json({ error: 'Your collection method is set by the platform owner.' });
  await pool.query('update tenants set platform_collect_enabled=$2 where id=$1', [req.tenant.id, !!req.body?.platform]);
  res.json({ ok: true, platform: !!req.body?.platform });
}));

app.post('/api/payment-gateways', requirePermission('payment_gateways.edit'), wrap(async (req, res) => {
  const { provider, label, shortcode, credentials = {}, enabledPppoe = false, enabledHotspot = false, isDefault } = req.body;
  // The platform's own paybill (platform owner only): kept apart from the owner's ISP gateways.
  const platform = req.body.platform === true && !!req.session?.is_super_admin;
  if (!provider || !shortcode) return res.status(400).json({ error: 'Channel and shortcode are required' });
  if (provider === 'kopokopo' && enabledPppoe)
    return res.status(400).json({ error: 'KopoKopo is hotspot-only' });
  // An ISP adds only the gateways of its own country, and a gateway outside Kenya always takes that country.
  let code = shortcode;
  if (!platform) {
    const country = await tenantCountry(req.tenant.id);
    if (!gatewaysFor(country).includes(provider))
      return res.status(400).json({ error: `${AFRICA_GATEWAY_NAMES[provider] ?? provider} is not offered in ${COUNTRIES[country]?.name ?? country}.` });
    if (AFRICA_PROVIDERS.includes(provider)) code = country;
  }

  const { rows: [existing] } = await pool.query(
    "select 1 from tenant_payment_config where tenant_id=$1 and provider=$2 and scope = 'tenant' limit 1", [req.tenant.id, provider]);
  const makeDefault = platform ? false : (isDefault ?? !existing);   // first one in is the default

  const c = await pool.connect();
  try {
    await c.query('begin');
    if (makeDefault)
      await c.query("update tenant_payment_config set is_default=false where tenant_id=$1 and provider=$2 and scope = 'tenant'",
        [req.tenant.id, provider]);
    const { rows: [g] } = await c.query(
      `insert into tenant_payment_config (tenant_id, provider, label, shortcode, credentials,
         enabled_pppoe, enabled_hotspot, is_default, scope)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`,
      [req.tenant.id, provider, label ?? null, code, credentials, enabledPppoe, enabledHotspot, makeDefault, platform ? 'platform' : 'tenant']);
    await c.query('commit');
    res.json({ id: g.id, ok: true });
  } catch (e) {
    await c.query('rollback');
    if (e.code === '23505') return res.status(409).json({ error: `That shortcode is already saved for this channel — edit the existing one instead of adding it again. (rule: ${e.constraint ?? 'unknown'})` });
    throw e;
  } finally {
    c.release();
  }
}));

/**
 * Reveal one gateway's stored credentials.
 *
 * The list deliberately reports only which keys are set, so after saving, an
 * operator saw empty boxes and could not tell whether it had worked. Rather than
 * returning secrets on every page load, this is a deliberate action — the same
 * shape as the router's RADIUS secret.
 */
app.get('/api/payment-gateways/:id/credentials', requirePermission('payment_gateways.edit'), wrap(async (req, res) => {
  const { rows: [g] } = await pool.query(
    'select credentials from tenant_payment_config where id=$1 and tenant_id=$2',
    [req.params.id, req.tenant.id]);
  if (!g) return res.status(404).json({ error: 'not found' });
  res.json({ credentials: g.credentials ?? {} });
}));

/**
 * Tell Safaricom where to send C2B payments for this paybill.
 *
 * Without this, a customer pays and the confirmation never reaches us: Daraja
 * posts to whatever URL was registered, which for a new shortcode is nothing at
 * all. registerC2B existed since the import and had no way to be called.
 */
app.post('/api/payment-gateways/:id/register-urls', requirePermission('payment_gateways.edit'), wrap(async (req, res) => {
  const { rows: [g] } = await pool.query(
    'select * from tenant_payment_config where id=$1 and tenant_id=$2',
    [req.params.id, req.tenant.id]);
  if (!g) return res.status(404).json({ error: 'not found' });
  if (g.provider !== 'daraja')
    return res.status(400).json({ error: 'Only M-Pesa paybills register callback URLs this way.' });

  const base = process.env.BASE_URL ?? '';
  if (!/^https:\/\//.test(base))
    return res.status(400).json({
      error: `BASE_URL is "${base || 'unset'}". Safaricom will not accept a callback URL that is not public HTTPS.`,
    });

  try {
    // Registers this specific gateway's own shortcode/credentials — not
    // whichever one config()'s is_default pick would return, which used to
    // silently register the wrong paybill for any tenant holding more than
    // one Daraja config (a real gap now that a tenant can hold both an
    // ordinary paybill and a dedicated platform-collect one).
    const out = await mpesa.registerC2BForConfig(g);
    res.json({
      ok: true,
      confirmation: `${base}/webhooks/daraja/confirm`,
      validation: `${base}/webhooks/daraja/validate`,
      response: out,
    });
  } catch (e) {
    // Safaricom puts the real reason in the body, not the status text.
    const detail = e?.response?.data;
    // A connection that never got an answer (an AggregateError, whose message is empty) used to reach the screen as a bare "502 on …".
    const net = [e?.code, ...(e?.errors ?? []).map((x) => `${x.code ?? ''} ${x.address ?? ''}`.trim())].filter(Boolean).join(', ');
    const msg = detail?.errorMessage ?? detail?.ResponseDescription
      ?? (typeof detail === 'string' && detail.trim() ? detail.trim().slice(0, 200) : null)
      ?? (e?.response ? `Safaricom answered HTTP ${e.response.status} with no reason` : null)
      ?? (e?.message || null)
      ?? `Could not reach Safaricom (${net || 'no answer'}). Try again in a minute; if it keeps happening the server cannot reach api.safaricom.co.ke.`;
    console.error('register urls failed:', req.tenant.id, g.shortcode, e?.response?.status ?? '', net, msg);
    res.status(502).json({
      error: msg,
      response: detail ?? null,
    });
  }
}));

app.put('/api/payment-gateways/:id', requirePermission('payment_gateways.edit'), wrap(async (req, res) => {
  const { label, shortcode, credentials, enabledPppoe, enabledHotspot } = req.body;

  // Checked before the update runs, not after: the CHECK constraint would
  // otherwise reject the query first and this route would never get to send
  // back the clear "hotspot-only" message — the caller just saw a raw 500.
  if (enabledPppoe) {
    const { rows: [existing] } = await pool.query(
      'select provider from tenant_payment_config where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
    if (existing?.provider === 'kopokopo')
      return res.status(400).json({ error: 'KopoKopo is hotspot-only' });
  }
  // An ISP's gateway outside Kenya stays on the ISP's own country.
  let code = shortcode ?? null;
  if (code != null) {
    const { rows: [cur] } = await pool.query('select provider, scope from tenant_payment_config where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
    if (cur?.scope === 'tenant' && AFRICA_PROVIDERS.includes(cur.provider)) code = await tenantCountry(req.tenant.id);
  }

  const { rows: [g] } = await pool.query(
    `update tenant_payment_config set
       label = coalesce($3, label),
       shortcode = coalesce($4, shortcode),
       -- merge so blank fields in the form do not wipe stored secrets
       credentials = credentials || coalesce($5::jsonb, '{}'::jsonb),
       enabled_pppoe = coalesce($6, enabled_pppoe),
       enabled_hotspot = coalesce($7, enabled_hotspot)
     where tenant_id=$1 and id=$2 returning id, provider`,
    [req.tenant.id, req.params.id, label ?? null, code,
     credentials ? JSON.stringify(credentials) : null,
     typeof enabledPppoe === 'boolean' ? enabledPppoe : null,
     typeof enabledHotspot === 'boolean' ? enabledHotspot : null]);
  if (!g) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
}));

app.post('/api/payment-gateways/:id/default', requirePermission('payment_gateways.edit'), wrap(async (req, res) => {
  const { rows: [g] } = await pool.query(
    'select provider from tenant_payment_config where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  if (!g) return res.status(404).json({ error: 'not found' });
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query('update tenant_payment_config set is_default=false where tenant_id=$1 and provider=$2',
      [req.tenant.id, g.provider]);
    await c.query('update tenant_payment_config set is_default=true where id=$1', [req.params.id]);
    await c.query('commit');
    res.json({ ok: true });
  } catch (e) {
    await c.query('rollback');
    throw e;
  } finally {
    c.release();
  }
}));

/**
 * A platform-collected tenant's own settlement destination — self-service,
 * not something the platform owner types in on their behalf (Tenants.jsx
 * still carries commission/fee-mode, which stay platform-controlled). Only
 * meaningful once platform_collect_enabled is set, but not gated on it: a
 * tenant expecting to be switched on shortly may as well have it waiting.
 *
 * Three shapes, one at a time — jobs.js's payoutRow reads only the columns
 * for whichever settlement_method is current, so switching method here and
 * only filling in the new one's fields is enough; the old method's columns
 * are left as-is rather than blanked; they simply stop being read.
 */
app.patch('/api/settings/settlement-method', requirePermission('payments.edit'), wrap(async (req, res) => {
  const method = req.body?.method;

  if (method === 'phone') {
    let phone = String(req.body?.phone ?? '').trim();
    if (!phone) return res.status(400).json({ error: 'Enter an M-Pesa number.' });
    phone = phone.replace(/[^0-9+]/g, '').replace(/^\+?(?:254)?0?/, '254');
    if (!/^254[17]\d{8}$/.test(phone)) {
      return res.status(400).json({ error: 'That does not look like a Kenyan mobile number.' });
    }
    await pool.query("update tenants set settlement_method='phone', settlement_phone=$2 where id=$1",
      [req.tenant.id, phone]);
    return res.json({ settlementMethod: 'phone', settlementPhone: phone });
  }

  if (method === 'till') {
    const till = String(req.body?.till ?? '').trim();
    if (!/^\d{5,7}$/.test(till)) return res.status(400).json({ error: 'Enter a valid till/paybill number.' });
    await pool.query("update tenants set settlement_method='till', settlement_till=$2 where id=$1",
      [req.tenant.id, till]);
    return res.json({ settlementMethod: 'till', settlementTill: till });
  }

  if (method === 'bank') {
    const bankName = String(req.body?.bankName ?? '').trim();
    const bankPaybill = String(req.body?.bankPaybill ?? '').trim();
    const accountNumber = String(req.body?.accountNumber ?? '').trim();
    if (!bankName) return res.status(400).json({ error: 'Choose a bank.' });
    if (!/^\d{5,7}$/.test(bankPaybill)) return res.status(400).json({ error: "Enter the bank's paybill number." });
    if (!accountNumber) return res.status(400).json({ error: 'Enter your account number at that bank.' });
    await pool.query(
      `update tenants set settlement_method='bank', settlement_bank_name=$2,
         settlement_bank_paybill=$3, settlement_account_number=$4 where id=$1`,
      [req.tenant.id, bankName, bankPaybill, accountNumber]);
    return res.json({ settlementMethod: 'bank', settlementBankName: bankName, settlementBankPaybill: bankPaybill, settlementAccountNumber: accountNumber });
  }

  res.status(400).json({ error: 'Unknown settlement method.' });
}));

/** How often the platform pays this tenant out what it has collected: daily, weekly (Mondays) or manual. */
app.patch('/api/settings/settlement-frequency', requirePermission('payments.edit'), wrap(async (req, res) => {
  const frequency = req.body?.frequency;
  if (!['daily', 'weekly', 'manual'].includes(frequency)) {
    return res.status(400).json({ error: 'Choose daily, weekly or manual.' });
  }
  await pool.query('update tenants set settlement_frequency=$2 where id=$1', [req.tenant.id, frequency]);
  res.json({ settlementFrequency: frequency });
}));

/** What time of day (Nairobi) this tenant's payout goes out — midnight unless they choose. */
/** M-Pesa validation: refuse payments to an account number that belongs to no client (see payments/daraja.js). */
app.get('/api/settings/mpesa-validation', requirePermission('payment_gateways.view'), wrap(async (req, res) => {
  const { rows: [t] } = await pool.query('select mpesa_validation from tenants where id=$1', [req.tenant.id]);
  const { rows: [r] } = await pool.query(
    `select count(*)::int n from audit_log where tenant_id=$1 and path='/webhooks/daraja/validate' and at > now() - interval '30 days'`, [req.tenant.id]);
  const { rows: gws } = await pool.query("select shortcode from tenant_payment_config where tenant_id=$1 and provider='daraja'", [req.tenant.id]);
  res.json({ enabled: !!t?.mpesa_validation, refused30d: r.n, shortcodes: gws.map((g) => g.shortcode), validationUrl: `${process.env.BASE_URL ?? ''}/webhooks/daraja/validate` });
}));
app.put('/api/settings/mpesa-validation', requirePermission('payment_gateways.edit'), wrap(async (req, res) => {
  await pool.query('update tenants set mpesa_validation=$2 where id=$1', [req.tenant.id, !!req.body?.enabled]);
  res.json({ ok: true, enabled: !!req.body?.enabled });
}));

app.patch('/api/settings/settlement-time', requirePermission('payments.edit'), wrap(async (req, res) => {
  const time = String(req.body?.time ?? '');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    return res.status(400).json({ error: 'Choose a time like 00:00 or 06:30.' });
  }
  await pool.query('update tenants set settlement_time=$2 where id=$1', [req.tenant.id, time]);
  res.json({ settlementTime: time });
}));

/**
 * Only meaningful on the platform-owner's own tenant — daraja.js's
 * resolveConfig() only ever looks this up against whichever tenant the
 * is_super_admin staff row belongs to, so flipping it on any other tenant's
 * gateway would have no effect at all. Gated on is_super_admin rather than
 * that being enforced structurally, since nothing stops a request for a
 * tenant that isn't the owner — it would just be a no-op, and this avoids
 * the confusion of a toggle that appears to work but silently does nothing.
 */
app.post('/api/payment-gateways/:id/platform-collect', requirePermission('payment_gateways.edit'), wrap(async (req, res) => {
  if (!req.session.is_super_admin)
    return res.status(403).json({ error: 'Only the platform owner can designate a platform-collect paybill.' });
  const { rows: [g] } = await pool.query(
    'select provider from tenant_payment_config where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
  if (!g) return res.status(404).json({ error: 'not found' });
  const on = req.body?.on !== false;
  const c = await pool.connect();
  try {
    await c.query('begin');
    if (on) {
      await c.query('update tenant_payment_config set is_platform_collect=false where tenant_id=$1 and provider=$2',
        [req.tenant.id, g.provider]);
      await c.query('update tenant_payment_config set is_platform_collect=true where id=$1', [req.params.id]);
    } else {
      await c.query('update tenant_payment_config set is_platform_collect=false where id=$1', [req.params.id]);
    }
    await c.query('commit');
    res.json({ ok: true });
  } catch (e) {
    await c.query('rollback');
    throw e;
  } finally {
    c.release();
  }
}));

app.delete('/api/payment-gateways/:id', requirePermission('payment_gateways.edit'), wrap(async (req, res) => {
  const { rows: [g] } = await pool.query(
    'delete from tenant_payment_config where tenant_id=$1 and id=$2 returning provider, is_default',
    [req.tenant.id, req.params.id]);
  if (!g) return res.status(404).json({ error: 'not found' });
  // Never leave a provider without a default.
  if (g.is_default)
    await pool.query(
      `update tenant_payment_config set is_default=true
       where id = (select id from tenant_payment_config
                   where tenant_id=$1 and provider=$2 order by id limit 1)`,
      [req.tenant.id, g.provider]);
  res.json({ ok: true });
}));

// ── automation switches ───────────────────────────
const AUTOMATION_JOBS = [
  { job: 'expireAndSuspend', name: 'Expire & suspend', cron: '*/5 * * * *', detail: 'Grace → walled garden → expired, and expires stale vouchers' },
  { job: 'generateInvoices', name: 'Generate invoices', cron: '0 6 * * *', detail: 'Raises an invoice 3 days before a line expires' },
  { job: 'autoCharge', name: 'Auto-charge', cron: '0 8,12,18 * * *', detail: 'Fires STK for every account with a saved mandate' },
  { job: 'remind', name: 'Payment reminders', cron: '0 9 * * *', detail: 'SMS (and email, when the client has an address) before a line expires: every day of the last 3 by default, or the days chosen under Settings → Templates (7, 3, 1)' },
  { job: 'notifyExpired', name: 'Expired notice', cron: '*/5 * * * *', detail: 'One SMS (and email) when a line is cut off for not paying, with the Paybill and account to reconnect' },
  { job: 'enforceFup', name: 'Fair-use enforcement', cron: '*/15 * * * *', detail: 'Totals session bytes against each cap, warns, then throttles' },
  { job: 'watchdog', name: 'Router watchdog', cron: '*/1 * * * *', detail: 'Pings every NAS and flags the ones that stop answering' },
  { job: 'ownerBrief', name: 'Owner brief', cron: '0 20 * * *', detail: 'Evening SMS: collected, new clients, routers down' },
  { job: 'expireTenantLicences', name: 'Tenant licences', cron: '*/10 * * * *', detail: 'Read-only once the licence date passes; full access again when it is extended' },
  { job: 'lockNewPppoeMacs', name: 'PPPoE MAC lock', cron: '*/5 * * * *', detail: 'Locks a fresh line to the first router it actually dials in from' },
  /**
   * Two jobs that have been running all along without appearing here.
   *
   * Both were added after this list was written and never added to it, so the
   * screen showed eight of the ten that run. Work was happening that the
   * operator could neither see nor stop — and when the list later looked
   * shorter than remembered, it read as automation having been taken away.
   *
   * healRouters is per tenant and switches off like the rest. closeStaleSessions
   * works on radacct, which has no tenant column, so one run covers the whole
   * platform: it is shown with what it does and no switch, rather than a switch
   * that would quietly do nothing.
   */
  { job: 'healRouters', name: 'Router self-healing', cron: '*/10 * * * *', detail: 'Re-pushes RADIUS and the hotspot profile to a router that has drifted or been reset' },
  { job: 'autoProvisionNewRouters', name: 'Router auto-provisioning', cron: '*/2 * * * *', detail: 'Pushes RADIUS and accounting the first time a newly onboarded router\'s tunnel comes up, before anyone presses Configure' },
  { job: 'syncOnlineCustomers', name: 'Sync online customers', cron: '*/30 * * * * *', detail: 'Every 30 seconds, reads who each router says is connected and records it, so a customer who was already online is shown with the right address without having to disconnect and reconnect' },
  { job: 'syncTr069Devices', name: 'TR-069 devices', cron: '*/2 * * * *', detail: 'Reads the ACS’s device list, links a newly-seen device to whichever client’s serial matches, and gives a freshly-linked device its first WiFi/PPPoE' },
  { job: 'sendVisitReminders', name: 'Visit reminders', cron: '*/10 * * * *', detail: 'A few hours before a booked technician visit, texts the customer a reminder and the technician where to go' },
  { job: 'accumulateUsage', name: 'Daily data usage', cron: '*/5 * * * *', detail: 'Adds what each PPPoE session has moved since the last pass to the client\'s usage for today, so the Statistics tab shows exact data per day and per month' },
  { job: 'refreshWalledGardens', name: 'Walled garden refresh', cron: '*/15 * * * *', detail: 'Looks the sign-in page\'s address up again (from several resolvers) and updates each hotspot router only if it changed, so guests can still reach the sign-in page after the portal host moves or is put behind Cloudflare' },
  { job: 'syncHotspotLoginPages', name: 'Sign-in page sync', cron: '*/10 * * * *', detail: 'Compares each hotspot router sign-in page with the one the server serves now and re-sends it when it is old, stock, missing or different, so guests never see a stale page' },
  { job: 'webServiceBilling', name: 'Website client billing', cron: '0 6 * * *', detail: 'Raises the invoices for the domain, hosting and maintenance of website clients 30 days before an annual renewal (5 before a monthly one), and sends payment reminders by SMS: 3 days before, on the due date, then weekly while unpaid' },
  { job: 'watchChainedRouters', name: 'Router chaining monitor', cron: '*/2 * * * *', detail: 'Reads each hotspot router\'s bridge, picks up routers plugged into its ports to extend the signal by their MAC, and watches them; two misses in a row mark one down and you get a single message however many went down together' },
  { job: 'checkLinkDevices', name: 'Radio and switch pings', cron: '*/2 * * * *', detail: 'Pings each shared radio, switch or ONU that has an address from the router it is locked to; two misses in a row mark it down on Shared links and on SkyPlan' },
  { job: 'checkOnlineLines', name: 'Online but no internet', cron: '*/10 * * * *', detail: 'Compares each online PPPoE line\'s traffic with the last pass; a line that is connected, moving nothing and not answering a ping from the router is flagged in the clients list' },
  { job: 'syncRouterQueues', name: 'Router queues', cron: '*/2 * * * *', detail: 'Every two minutes, brings the customer queues of each PPPoE router in line with the database, puts back a missing local-address on its PPP profile and clears block-list entries left behind by sessions that ended (or on the session of a paid-up customer); Refresh wipes the queue list and writes it fresh' },
  { job: 'settleTenants', name: 'Platform settlement payout', cron: '* * * * *', detail: 'Pays a platform-collect tenant everything collected for them, in full, at their own payout time (Nairobi, midnight by default): daily, weekly on Mondays, or only when they request it' },
  { job: 'generateMonthEndCharges', name: 'Tenant statements — month end', cron: '55 * 28-31 * *', detail: 'On the last day of the month at 23:55 Nairobi, raises each tenant statement for the month that is ending, so it is payable from the 30th/31st instead of waiting for the 1st' },
  { job: 'generateMonthlyCharges', name: 'Tenant monthly statements', cron: '0 1 * * *', detail: 'Once a month has ended, works out each tenant\'s charge — a percentage of hotspot revenue plus a rate per active PPPoE client — and tells the platform owner' },
  { job: 'closeStaleSessions', name: 'Close dead sessions', cron: '*/5 * * * *', system: true, detail: 'Ends sessions a router stopped accounting for, so a customer who dropped off does not read as online for ever' },
  /**
   * Same gap this list's own comment above already describes, caught by
   * scripts/check-jobs.mjs rather than by memory this time: both had been
   * running, unlisted, since before any of the jobs above them were added
   * here at all.
   */
  { job: 'dbBackup', name: 'Database backup', cron: '0 3 * * *', system: true, detail: 'Nightly pg_dump to R2 — daily kept a week, Sunday\'s kept two months' },
  { job: 'dormantSweep', name: 'Dormant clients', cron: '0 4 * * *', detail: 'Marks a client dormant after 3 months blocked, then deletes them past 5 months and 30 days after the notice — never one with wallet credit, an unpaid invoice, or one online in the last 30 days' },
  { job: 'generateMonthlyBills', name: 'Monthly bills', cron: '15 6 * * *', detail: 'Adds each active monthly bill to the expense log three days before it is due, and texts the owner which are coming up' },
  { job: 'purgeExpiredVouchers', name: 'Purge expired vouchers', cron: '30 3 * * *', detail: 'Deletes a voucher a day after it expired, if Hotspot → Settings has the auto-purge toggle on' },
  { job: 'expireUnusedVouchers', name: 'Expire unused codes', cron: '*/30 * * * *', detail: 'Stops a bought code that nobody has used after the number of days set on Hotspot → Vouchers (one figure for plans under a day, one for the rest)' },
  { job: 'dataRetention', name: 'Old data clean-up', cron: '45 3 * * *', detail: 'Clears login attempts older than 30 days and finished accounting/session records older than 180 days' },
  { job: 'checkSlaBreaches', name: 'SLA breach alerts', cron: '*/5 * * * *', detail: 'Texts whoever an SLA policy names to escalate to (or the owner) the moment a ticket passes its resolve-by time' },
  { job: 'enforceHotspotDataCaps', name: 'Hotspot data caps', cron: '*/15 * * * *', detail: 'Tracks usage against a plan’s data cap and cuts a voucher off the moment it’s hit' },
  { job: 'expireStuckStkRequests', name: 'Time out stuck M-Pesa prompts', cron: '*/3 * * * *', detail: 'Marks an STK push as timed out if the gateway never calls back, so a guest is not left staring at "check your phone" forever' },
  { job: 'pollWireguardStatus', name: 'WireGuard status', cron: '*/1 * * * *', system: true, detail: 'Reads handshake/traffic stats from the wireguard container and updates each peer' },
];

/**
 * What automation has done lately.
 *
 * Both the dashboard and the Automation screen showed a hardcoded zero for the
 * last 24 hours, which reads as "nothing is running" on a system that has been
 * working all night.
 *
 * Not tenant-scoped, because the jobs are not: one run of expireAndSuspend
 * covers every tenant at once. Only counts and job names are returned — nothing
 * here says anything about another tenant's customers or money.
 */
app.get('/api/automation/runs', superAdminOnly, wrap(async (_req, res) => {
  const { rows } = await pool.query(`
    select job,
           count(*)::int                             runs,
           count(*) filter (where not ok)::int       failures,
           max(ran_at)                               last_run,
           round(avg(ms))::int                       avg_ms
      from job_runs
     where ran_at > now() - interval '24 hours'
     group by job
     order by job`);

  res.json({
    since: '24 hours',
    total: rows.reduce((n, r) => n + r.runs, 0),
    failures: rows.reduce((n, r) => n + r.failures, 0),
    jobs: rows,
  });
}));

/**
 * The last few job runs, newest first.
 *
 * The dashboard had a "Live automation feed" that was a hardcoded sentence
 * saying nothing had run yet — on a system where a job fires every minute. It
 * read as though automation had been switched off, or removed.
 */
app.get('/api/automation/recent', superAdminOnly, wrap(async (_req, res) => {
  const { rows } = await pool.query(
    `select job, ok, error, ms, ran_at from job_runs order by ran_at desc limit 40`);
  res.json(rows);
}));

app.get('/api/automation', superAdminOnly, wrap(async (req, res) => {
  const { rows } = await pool.query(
    'select job, enabled, updated_at from automation_jobs where tenant_id=$1', [req.tenant.id]);
  const state = Object.fromEntries(rows.map((r) => [r.job, r]));
  res.json(AUTOMATION_JOBS.map((j) => ({
    ...j,
    enabled: state[j.job]?.enabled ?? true,     // absent means on
    updatedAt: state[j.job]?.updated_at ?? null,
  })));
}));

app.put('/api/automation/:job', superAdminOnly, wrap(async (req, res) => {
  const known = AUTOMATION_JOBS.find((j) => j.job === req.params.job);
  if (!known) return res.status(404).json({ error: 'unknown job' });
  // A platform-wide job cannot be switched off by one tenant. Refusing is
  // honest; storing the flag would leave a switch that reads "stopped" while
  // the job carries on.
  if (known.system) {
    return res.status(409).json({
      error: `${known.name} runs for the whole platform, so it cannot be switched off for one account.`,
    });
  }
  const enabled = req.body.enabled !== false;
  await pool.query(
    `insert into automation_jobs (tenant_id, job, enabled) values ($1,$2,$3)
     on conflict (tenant_id, job) do update set enabled=excluded.enabled, updated_at=now()`,
    [req.tenant.id, req.params.job, enabled]);
  res.json({ job: req.params.job, enabled });
}));

// ── organisation settings (Settings screen) ───────
/**
 * Your own account: who you are, and your password.
 *
 * Neither could be changed from inside the product. Staff details were editable
 * only through the platform owner, so an operator who mistyped their name at
 * signup lived with it, and anyone who thought their password was known had to
 * ask us to reset it — which means telling somebody a password, the thing
 * passwords exist to avoid.
 */
app.patch('/api/me', wrap(async (req, res) => {
  const name = String(req.body?.name ?? '').trim();
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  const phone = String(req.body?.phone ?? '').trim();

  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return res.status(400).json({ error: 'That is not a valid email address.' });
  }
  // Email identifies the account at sign-in, so a duplicate would make one of
  // the two unreachable.
  if (email) {
    const { rows: [taken] } = await pool.query(
      'select 1 from staff where lower(email)=lower($1) and id<>$2', [email, req.session.staff_id]);
    if (taken) return res.status(409).json({ error: 'Another account already uses that email.' });
  }

  const { rows: [me] } = await pool.query(
    `update staff set name=coalesce(nullif($2,''), name),
            email=coalesce(nullif($3,''), email),
            phone=coalesce(nullif($4,''), phone)
      where id=$1 and tenant_id=$5
      returning name, email, phone, username, role`,
    [req.session.staff_id, name, email, phone, req.tenant.id]);
  if (!me) return res.status(404).json({ error: 'Account not found' });
  res.json(me);
}));

app.post('/api/me/password', wrap(async (req, res) => {
  const current = String(req.body?.current ?? '');
  const next = String(req.body?.next ?? '');

  {
    const pwProblem = passwordProblem(next);
    if (pwProblem) return res.status(400).json({ error: pwProblem });
  }

  const { rows: [acct] } = await pool.query(
    'select password_hash from staff where id=$1 and tenant_id=$2',
    [req.session.staff_id, req.tenant.id]);
  if (!acct) return res.status(404).json({ error: 'Account not found' });

  // The current password is required even though the session proves who they
  // are: a session is often a laptop somebody walked away from, and changing
  // the password is what locks the real owner out.
  if (!(await auth.verifyPassword(current, acct.password_hash))) {
    return res.status(403).json({ error: 'That is not your current password.' });
  }

  await pool.query('update staff set password_hash=$2 where id=$1',
    [req.session.staff_id, await auth.hashPassword(next)]);
  res.json({ ok: true });
}));

/**
 * "What's new" feed — see schema.sql's platform_updates. Read by every
 * tenant; unread is computed here (against tenants.last_update_seen_at)
 * rather than left to the frontend, so a tenant that never opened it before
 * still gets a correct count on the very first load.
 */
app.get('/api/platform/updates', wrap(async (req, res) => {
  const { rows: updates } = await pool.query(
    'select * from platform_updates order by created_at desc limit 30');
  const seenAt = req.tenant.last_update_seen_at ? new Date(req.tenant.last_update_seen_at) : null;
  const unread = updates.filter((u) => !seenAt || new Date(u.created_at) > seenAt).length;
  res.json({ updates, unread });
}));

app.post('/api/platform/updates', superAdminOnly, wrap(async (req, res) => {
  const { title, body } = req.body;
  if (!title?.trim() || !body?.trim()) return res.status(400).json({ error: 'Title and body are required' });
  const { rows: [u] } = await pool.query(
    'insert into platform_updates (title, body) values ($1,$2) returning *',
    [title.trim(), body.trim()]);
  res.json(u);
}));

app.delete('/api/platform/updates/:id', superAdminOnly, wrap(async (req, res) => {
  await pool.query('delete from platform_updates where id=$1', [req.params.id]);
  res.json({ ok: true });
}));

app.post('/api/updates/seen', wrap(async (req, res) => {
  await pool.query('update tenants set last_update_seen_at=now() where id=$1', [req.tenant.id]);
  res.json({ ok: true });
}));

app.get('/api/settings', requirePermission('settings.view'), wrap(async (req, res) => {
  const { rows: [extra] } = await pool.query('select * from app_settings where tenant_id=$1', [req.tenant.id]);
  const { id, name, subdomain, currency, timezone, kra_pin, support_phone, licence_ends, status, country } = req.tenant;
  res.json({
    org: { id, name, subdomain, currency, country: country ?? 'KE', timezone, kra_pin, support_phone, licence_ends, status },
    smtp: extra?.smtp ?? {},
    prefs: extra?.prefs ?? {},
    alertPhone: extra?.alert_phone ?? null,
    salesPhone: extra?.sales_phone ?? null,
    eotmRewardAmount: extra?.eotm_reward_amount ?? 0,
  });
}));

app.put('/api/settings', requirePermission('settings.edit'), wrap(async (req, res) => {
  const { org, smtp, prefs, alertPhone, salesPhone, eotmRewardAmount } = req.body;

  // What "Employee of the month" is worth, in KES — 0 (the default) means the congratulations SMS still goes out
  // (jobs.js's employeeOfTheMonth) but no expense is raised for it. Owner-set, same trust level as a payout amount.
  if (eotmRewardAmount !== undefined) {
    const amount = Math.max(0, Math.round(Number(eotmRewardAmount) || 0));
    await pool.query(
      `insert into app_settings (tenant_id, eotm_reward_amount) values ($1, $2)
       on conflict (tenant_id) do update set eotm_reward_amount = excluded.eotm_reward_amount`,
      [req.tenant.id, amount]);
  }

  // Where router alerts go. Stored on app_settings rather than staff, because
  // it is a rota decision, not a person's contact detail.
  if (alertPhone !== undefined) {
    await pool.query(
      `insert into app_settings (tenant_id, alert_phone) values ($1, nullif($2,''))
       on conflict (tenant_id) do update set alert_phone = excluded.alert_phone`,
      [req.tenant.id, String(alertPhone ?? '').trim()]);
  }
  // Same rota-decision reasoning as alertPhone, for a prospective customer
  // (a live chat, a website lead) rather than a technical fault — see
  // jobs.js's notifySales for the fallback chain when this is unset.
  if (salesPhone !== undefined) {
    await pool.query(
      `insert into app_settings (tenant_id, sales_phone) values ($1, nullif($2,''))
       on conflict (tenant_id) do update set sales_phone = excluded.sales_phone`,
      [req.tenant.id, String(salesPhone ?? '').trim()]);
  }
  if (org) {
    await pool.query(
      `update tenants set name=coalesce($2,name), currency=coalesce($3,currency),
         timezone=coalesce($4,timezone), kra_pin=coalesce($5,kra_pin),
         support_phone=coalesce($6,support_phone)
       where id=$1`,
      [req.tenant.id, org.name ?? null, org.currency ?? null, org.timezone ?? null,
       org.kra_pin ?? null, org.support_phone ?? null]);
    // The country decides how phone numbers are read and which payment methods fit, so it is validated against the
    // countries we know rather than stored as typed.
    if (org.country && COUNTRIES[String(org.country).toUpperCase()]) {
      await pool.query('update tenants set country=$2 where id=$1', [req.tenant.id, String(org.country).toUpperCase()])
        .catch(() => {});   // column not created yet on this server
      forgetTenantCountry(req.tenant.id);
    }
  }
  if (smtp || prefs) {
    await pool.query(
      `insert into app_settings (tenant_id, smtp, prefs) values ($1, coalesce($2, '{}'::jsonb), $3)
       on conflict (tenant_id) do update set
         smtp = coalesce($2, app_settings.smtp), prefs = coalesce($3, app_settings.prefs)`,
      [req.tenant.id, smtp ?? null, prefs ?? null]);
  }
  res.json({ ok: true });
}));

const FAVICON_MIME = new Set(['image/png', 'image/x-icon', 'image/vnd.microsoft.icon', 'image/svg+xml', 'image/jpeg', 'image/webp']);
// 50KB raw, comfortably under express.json()'s default 100kb request-body cap
// once base64'd (~+33%) and wrapped in JSON — a favicon has no business being
// bigger than this, and failing here with a clear message beats the body
// parser itself rejecting the request with a bare 413 before this ever runs.
const FAVICON_MAX_BYTES = 50 * 1024;

/**
 * A tenant's own browser-tab icon, everywhere their staff and their guests
 * see this platform — the sign-in screen, the dashboard, the hotspot login
 * page. One shared favicon.svg for every ISP was the last piece of branding
 * that still said "this is the platform," not "this is my ISP," once every
 * page/title/notice already read the tenant's own name.
 */
app.put('/api/settings/favicon', requireRole('owner'), wrap(async (req, res) => {
  const dataUrl = String(req.body?.dataUrl ?? '');
  const m = /^data:([\w./+-]+);base64,(.+)$/.exec(dataUrl);
  if (!m) return res.status(400).json({ error: 'Not a recognisable image file.' });
  const [, mime, b64] = m;
  if (!FAVICON_MIME.has(mime)) {
    return res.status(400).json({ error: 'Use a PNG, ICO, SVG, JPEG or WebP file.' });
  }
  const buf = Buffer.from(b64, 'base64');
  if (buf.length > FAVICON_MAX_BYTES) {
    return res.status(400).json({ error: `That file is too large — keep it under ${Math.round(FAVICON_MAX_BYTES / 1024)}KB.` });
  }
  await pool.query('update tenants set favicon=$2, favicon_mime=$3 where id=$1', [req.tenant.id, buf, mime]);
  res.json({ ok: true });
}));

/** The company logo: on staff ID cards (on the phone and printed). PNG, JPEG, WebP or SVG, up to 500KB. */
const LOGO_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml']);
app.put('/api/settings/logo', requireRole('owner'), wrap(async (req, res) => {
  const m = /^data:([\w./+-]+);base64,(.+)$/.exec(String(req.body?.dataUrl ?? ''));
  if (!m) return res.status(400).json({ error: 'Not a recognisable image file.' });
  if (!LOGO_MIME.has(m[1])) return res.status(400).json({ error: 'Use a PNG, JPEG, WebP or SVG file.' });
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 500 * 1024) return res.status(400).json({ error: 'That file is too large — keep it under 500KB.' });
  await pool.query('update tenants set logo=$2, logo_mime=$3 where id=$1', [req.tenant.id, buf, m[1]]);
  res.json({ ok: true });
}));
app.delete('/api/settings/logo', requireRole('owner'), wrap(async (req, res) => {
  await pool.query('update tenants set logo=null, logo_mime=null where id=$1', [req.tenant.id]);
  res.json({ ok: true });
}));

app.delete('/api/settings/favicon', requireRole('owner'), wrap(async (req, res) => {
  await pool.query('update tenants set favicon=null, favicon_mime=null where id=$1', [req.tenant.id]);
  res.json({ ok: true });
}));

const price = async (planId) =>
  (await pool.query('select price from plans where id=$1', [planId])).rows[0].price;
const till = async (tenantId) =>
  (await pool.query("select shortcode from tenant_payment_config where tenant_id=$1 and provider='manual_till'", [tenantId])).rows[0]?.shortcode;

// Final error handler. Everything above funnels here via next(err), including the
// async rejections caught by the wrapper installed at the top of this file.
app.use((err, req, res, _next) => {
  const msg = describe(err);
  console.error(req.method, req.path, '→', msg);
  if (!res.headersSent) res.status(err.status ?? 500).json({ error: msg });
});

// Last line of defence: a stray rejection should be logged, not fatal.
process.on('unhandledRejection', (e) => console.error('unhandled rejection:', describe(e)));

// Best-effort, fire-and-forget: the sync file wg-sync-loop.sh reads (see its own
// comment on why a missing one used to mean "wipe every peer" rather than "wait")
// otherwise only gets (re)written the next time some router event happens to call
// syncServer() itself — a fresh deploy or a wireguard container recreate could sit
// with no sync file, and no peer able to actually reach the live interface, for
// however long it takes before that next event, purely by chance. Every api start
// closes that gap immediately instead of leaving it to chance.
if (DEMO_ONLY) {
  // The demo API (demo-mode.js): its own database, rebuilt and seeded before it takes a request. None of the real background jobs,
  // tunnels or router access run here.
  try {
    await (await import('./demo-db.js')).startDemo();
  } catch (e) {
    console.error('demo API could not start:', e.message);
    process.exit(1);
  }
} else {
  import('./wireguard.js').then((wg) => wg.syncServer())
    .then((r) => console.log('wireguard syncServer on startup:', r))
    .catch((e) => console.error('wireguard syncServer on startup failed:', e.message));

  startJobs();
  import('./winbox-proxy.js').then((m) => m.startWinboxProxy()).catch((e) => console.error('winbox-proxy:', e.message));
}
// Caddy keeps idle upstream connections for 2 minutes; Node closed them after 5 seconds, so a POST (Configure, a push)
// sometimes went down a connection Node had just closed and Caddy, which never retries a POST, answered a bare 502.
// Node now keeps them longer than Caddy does. A push over a slow tunnel can also run past Node's 5-minute request cap.
const httpServer = app.listen(process.env.PORT ?? 8080, () => console.log('billing api up'));
httpServer.keepAliveTimeout = 130000;
httpServer.headersTimeout = 131000;
httpServer.requestTimeout = 15 * 60000;
