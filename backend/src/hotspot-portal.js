/**
 * The captive-portal login page served to hotspot guests.
 *
 * Rendered here rather than shipped as a static file because it is per tenant:
 * the company name, the plans and their prices all come from the database, and a
 * file on the router cannot know any of that.
 *
 * The router does not proxy this. RouterOS fetches it once and serves it from
 * its own storage, so everything must be inline — no stylesheet, no script file,
 * no font, no image URL. A guest has not logged in yet, so the only hosts their
 * browser can reach are the router itself and whatever the walled garden allows.
 *
 * The $(...) tokens are MikroTik's. RouterOS substitutes them when it serves the
 * page: $(link-login-only) is the form target, $(error) is the message from a
 * failed attempt, $(link-orig) is where the guest was heading. They must survive
 * into the output untouched, which is why nothing here escapes them.
 */

/**
 * Proof that a downloaded page is this page.
 *
 * Caddy served the React bundle for /hotspot/* for a while, so the router
 * fetched 715 bytes of index.html and installed it as the login page — a blank
 * white screen for every guest, and a push that reported success. A size check
 * cannot tell those apart; a marker can.
 */
import { createHash } from 'node:crypto';
import { hasSkin, skinCss } from './hotspot-skins.js';
export const MARKER = 'vibelink-hotspot-login';
// Bump when the page changes in a way a guest would miss on an old copy: Routers → Login pages shows which routers are behind.
export const PAGE_VERSION = 20;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// The page being rendered right now: the render is synchronous, so a module-level value is safe.
let pageCurrency = 'KES';
const money = (n) => `${pageCurrency} ${Number(n ?? 0).toLocaleString('en-KE')}`;

/** Minutes to something a person reads: 60 -> "1 hour", 1440 -> "1 day". */
function duration(min) {
  const m = Number(min) || 0;
  if (m >= 43200) return `${Math.round(m / 43200)} month${m >= 86400 ? 's' : ''}`;
  if (m >= 1440) return `${Math.round(m / 1440)} day${m >= 2880 ? 's' : ''}`;
  if (m >= 60) return `${Math.round(m / 60)} hour${m >= 120 ? 's' : ''}`;
  return `${m} minutes`;
}

/**
 * Look, chosen in Hotspot -> Settings or the newer Portal design screen.
 *
 * sleek/dark/bold/plain are colour-only — always the same list of bundle
 * cards, one "Buy" button per bundle. kadogo..candy carry the structural
 * flags from frontend/src/screens/hotspot/templates.js's BASE_TEMPLATES too
 * (grid/bigCta/codeBox/banner below, transcribed by hand — the frontend and
 * this backend render engine are separate deployments with no shared import
 * path, so there is no single source of truth to import from):
 *
 *   grid    bundles as a two-column grid of self-contained tiles, not rows
 *   bigCta  the whole bundle row is the tap target (no separate Buy button) —
 *           "one tap" and "oversized tap targets" in their descriptions
 *   codeBox the voucher-code sign-in form gets a highlighted box, not a bare form
 *   banner  a small trust/contact strip under the headline
 *
 * bg and card are equal for most of these because templates.js authored them
 * as one flat surface, not the page-behind-a-card look sleek/dark/bold/plain
 * use — aurora/citrus are the exception: bg is a gradient string and card a
 * flat surface a shade off it, for a page-behind-a-card look of their own.
 */
const TEMPLATES = {
  sleek:  { bg: '#f5f6f3', card: '#ffffff', ink: '#161a17', accent: '#0f7a5f', radius: '14px' },
  dark:   { bg: '#12171a', card: '#1b2227', ink: '#eef2f0', accent: '#2fbf8f', radius: '14px' },
  bold:   { bg: '#0f7a5f', card: '#ffffff', ink: '#161a17', accent: '#0b5c47', radius: '18px' },
  plain:  { bg: '#ffffff', card: '#ffffff', ink: '#111111', accent: '#1b6fd6', radius: '6px' },
  kadogo:    { bg: '#12211d', card: '#12211d', ink: '#eaf3ef', accent: '#2fbf8f', radius: '14px', bigCta: true },
  duka:      { bg: '#ffffff', card: '#ffffff', ink: '#161a17', accent: '#0f7a5f', radius: '14px', codeBox: true, banner: true },
  soko:      { bg: '#f7f8f5', card: '#f7f8f5', ink: '#161a17', accent: '#0f7a5f', radius: '14px', grid: true, bigCta: true },
  sponsored: { bg: '#ffffff', card: '#ffffff', ink: '#161a17', accent: '#c9a227', radius: '14px', banner: true },
  mwanga:    { bg: '#ffffff', card: '#ffffff', ink: '#161a17', accent: '#a5451f', radius: '14px', bigCta: true },
  rahisi:    { bg: '#f4f4f2', card: '#f4f4f2', ink: '#161a17', accent: '#12211d', radius: '14px' },
  kijani:    { bg: '#eef4f1', card: '#eef4f1', ink: '#12211d', accent: '#0f7a5f', radius: '14px', grid: true, banner: true },
  // Monthly (longest-duration) plans front and center, matching "monthly
  // plans up front" — the one template where order isn't just cheapest first.
  bingwa:    { bg: '#1b2430', card: '#1b2430', ink: '#eef2f6', accent: '#c9a227', radius: '14px', bigCta: true, monthlyFirst: true },
  // bg/card below are CSS values, not just colors — a linear-gradient() string
  // substitutes straight into the --bg/--card custom properties and RouterOS's
  // WebView renders it like any other CSS background, no image file needed.
  aurora:    { bg: 'linear-gradient(160deg,#0b1e2d 0%,#12333f 55%,#0f4c5c 100%)', card: '#0e2431', ink: '#eef6f7', accent: '#22d3ee', radius: '20px', bigCta: true, banner: true },
  citrus:    { bg: 'linear-gradient(160deg,#fff7ed 0%,#ffe8d6 100%)', card: '#ffffff', ink: '#241c14', accent: '#ff6b35', radius: '18px', grid: true, banner: true },
  noir:      { bg: '#0a0a0a', card: '#141414', ink: '#f5f5f0', accent: '#d4af37', radius: '10px', banner: true },
  blush:     { bg: 'linear-gradient(160deg,#fff0f3 0%,#ffe0e9 100%)', card: '#ffffff', ink: '#3a1f26', accent: '#e0567c', radius: '20px', grid: true, banner: true },
  ocean:     { bg: 'linear-gradient(160deg,#03182e 0%,#0a3d62 60%,#1e6091 100%)', card: '#0a2540', ink: '#eaf6ff', accent: '#38bdf8', radius: '16px', bigCta: true, banner: true },
  mango:     { bg: '#fff8e1', card: '#ffffff', ink: '#3a2a00', accent: '#ffb300', radius: '14px', codeBox: true },
  slate:     { bg: '#eef1f4', card: '#ffffff', ink: '#1c2733', accent: '#3b5875', radius: '10px' },
  forest:    { bg: 'linear-gradient(160deg,#08210f 0%,#123a1e 60%,#1d5a30 100%)', card: '#0f2d17', ink: '#eef7ee', accent: '#4ade80', radius: '16px', bigCta: true, banner: true },
  candy:     { bg: 'linear-gradient(135deg,#ff6ec4 0%,#7873f5 100%)', card: '#ffffff', ink: '#241436', accent: '#ff2d95', radius: '22px', grid: true, banner: true },
  /*
   * Layouts added on top of the colour schemes (frontend templates.js carries the same flags for the preview):
   *   hero      the headline sits in a band of the accent colour across the top of the card
   *   featured  the middle bundle is marked "Popular" and outlined
   *   pills     bundles are rounded, fully bordered rows with space between them
   *   cols3     bundles as a three-column grid (two on very narrow phones)
   *   glass     a frosted, see-through card over a gradient background
   *   centered  headline and titles centred
   *   bigPrice  prices large and bold
   */
  sunrise:   { bg: 'linear-gradient(160deg,#fff5eb 0%,#ffe1c7 100%)', card: '#ffffff', ink: '#2b1a0e', accent: '#d9480f', radius: '18px', bigCta: true, hero: true, featured: true },
  midnight:  { bg: 'linear-gradient(160deg,#0f0c29 0%,#302b63 55%,#24243e 100%)', card: '#1c1840', ink: '#f1efff', accent: '#a78bfa', radius: '20px', grid: true, glass: true, featured: true, bigPrice: true },
  safari:    { bg: '#f6efe3', card: '#fffaf2', ink: '#2e2416', accent: '#9a5517', radius: '16px', pills: true, banner: true },
  neon:      { bg: '#05070d', card: '#0b1020', ink: '#e6f1ff', accent: '#00e5a0', radius: '12px', grid: true, cols3: true, bigPrice: true },
  minimal:   { bg: '#ffffff', card: '#ffffff', ink: '#111111', accent: '#111111', radius: '12px', centered: true, pills: true },
  royal:     { bg: 'linear-gradient(160deg,#f3eefe 0%,#e6dcfb 100%)', card: '#ffffff', ink: '#21143d', accent: '#6d28d9', radius: '18px', grid: true, hero: true, featured: true },
  lagoon:    { bg: 'linear-gradient(160deg,#0e7490 0%,#155e75 50%,#164e63 100%)', card: '#0f4c5c', ink: '#ecfeff', accent: '#5eead4', radius: '18px', glass: true, pills: true, bigCta: true },
  ember:     { bg: '#1a0f0a', card: '#241510', ink: '#fff3ea', accent: '#ff7a45', radius: '14px', grid: true, hero: true, featured: true, bigPrice: true },
  /*
   * modern: the 2027 layout. A full-width gradient header (heroBg) with the company, headline and three quick facts; bundles first, as
   * two-column cards with a big price and a Buy button; paying opens as a sheet that slides up from the bottom; the voucher-code sign-in
   * (and every other way back in) sits in its own "Have a voucher code?" card under the bundles, with a jump link in the header.
   * Same form, same ids, same script as every other template: only the markup around them and the CSS differ.
   */
  wimbi:     { bg: '#eef3f1', card: '#ffffff', ink: '#10201b', accent: '#0f7a5f', radius: '18px', modern: true, featured: true,
               heroBg: 'linear-gradient(135deg,#0b5c47 0%,#0f7a5f 45%,#1fae84 100%)' },
  nyota:     { bg: '#0b1220', card: '#131c31', ink: '#e8eefc', accent: '#7c9cff', radius: '18px', modern: true, featured: true,
               heroBg: 'linear-gradient(135deg,#1e3a8a 0%,#4338ca 55%,#7c3aed 100%)' },
  jua:       { bg: '#fff6ee', card: '#ffffff', ink: '#2a160a', accent: '#d9480f', radius: '18px', modern: true, featured: true,
               heroBg: 'linear-gradient(135deg,#e8590c 0%,#f76707 50%,#f59f00 100%)' },
};

/** Template ids the page knows, for the design preview (server.js /hotspot/login?design=). */
export const templateIds = () => Object.keys(TEMPLATES);

/**
 * White button text on kadogo's mint and sponsored/bingwa's gold measured
 * under 2.5:1 contrast — well below WCAG's 4.5:1 floor for body text, and
 * still short even of the 3:1 floor that applies to large/bold UI text —
 * on the two buttons (Connect, Send M-Pesa request) that matter most on
 * this entire page. Hardcoding a fixed white next to a per-template accent
 * was never going to hold for every accent that gets added later, so this
 * computes it instead: relative luminance (WCAG's own formula) against
 * both black and white ink, and picks whichever actually contrasts more —
 * correct for the two failing accents above without needing to also predict
 * which way any future accent will lean.
 */
function bestInkOn(hex) {
  const n = parseInt(hex.replace('#', ''), 16);
  const chan = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const r = chan((n >> 16) & 255), g = chan((n >> 8) & 255), b = chan(n & 255);
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const onWhite = 1.05 / (lum + 0.05);
  const onBlack = (lum + 0.05) / 0.05;
  return onWhite >= onBlack ? '#ffffff' : '#161a17';
}

/**
 * The login page. The voucher-code block is marked in the markup (LOGIN-START/LOGIN-END) so it can be placed above the bundles
 * (the default) or below them and the payment box (loginPosition 'bottom', set under Hotspot → Portal design) without
 * touching the page's script: everything on it is found by id, wherever it sits.
 */
export function loginPage(opts = {}) {
  const html = loginPageRaw(opts);
  // modern templates: bundles first, then the whole sign-in block (code, reconnect, M-Pesa code, phone, username) as one card.
  if (TEMPLATES[opts?.template]?.modern && !opts?.tvMode) {
    const s = html.indexOf('<!--LOGIN-START-->');
    const e = html.indexOf('<!--LOGIN-END-->');
    const d = html.indexOf('<!--LOGIN-AFTER-->');
    if (s < 0 || e < 0 || d < e) return html;
    const block = html.slice(s, e + '<!--LOGIN-END-->'.length);
    const card = `<section class="m-code" id="codeCard"><h2>Have a voucher code?</h2><p class="m-lead">Type it here, or sign in with the phone number you paid with.</p>${block}</section>`;
    return html.slice(0, s) + html.slice(e + '<!--LOGIN-END-->'.length, d) + card + html.slice(d);
  }
  if (opts?.loginPosition !== 'bottom') return html;
  const START = '<!--LOGIN-START-->';
  const END = '<!--LOGIN-END-->';
  const AFTER = '<!--LOGIN-AFTER-->';
  const a = html.indexOf(START);
  const b = html.indexOf(END);
  const dest = html.indexOf(AFTER);
  if (a < 0 || b < 0 || dest < 0 || dest < b) return html;   // not this template's layout: leave the page as it is
  let block = html.slice(a, b + END.length);

  // The "paid but no SMS" box (find a code from the M-Pesa confirmation) goes where the voucher box was, open, so someone who
  // has already paid sees it first; the voucher box itself moves to the bottom. Its toggle link below is hidden, because the
  // box is no longer something to open. The script still finds the link by id, so it is hidden and not removed.
  let top = '';
  const ma = block.indexOf('<!--MPESA-START-->');
  const mb = block.indexOf('<!--MPESA-END-->');
  if (ma >= 0 && mb > ma) {
    const mpesa = block.slice(ma, mb + '<!--MPESA-END-->'.length).replace('class="reveal" id="mpesaBox"', 'class="reveal on" id="mpesaBox"');
    block = block.slice(0, ma) + block.slice(mb + '<!--MPESA-END-->'.length);
    block = block.replace('id="mpesaOpen">', 'id="mpesaOpen" style="display:none">');
    top = mpesa;
  }
  // The "I already have an active bundle" button goes first, at the very top.
  const ra = block.indexOf('<!--RECON-START-->');
  const rb = block.indexOf('<!--RECON-END-->');
  if (ra >= 0 && rb > ra) {
    top = block.slice(ra, rb + '<!--RECON-END-->'.length) + top;
    block = block.slice(0, ra) + block.slice(rb + '<!--RECON-END-->'.length);
  }
  // The username and password link belongs right under the M-Pesa box, wherever the voucher box is.
  const ua = block.indexOf('<!--UPT-START-->');
  const ub = block.indexOf('<!--UPT-END-->');
  if (ua >= 0 && ub > ua) {
    top += block.slice(ua, ub + '<!--UPT-END-->'.length);
    block = block.slice(0, ua) + block.slice(ub + '<!--UPT-END-->'.length);
  }
  return html.slice(0, a) + top + html.slice(b + END.length, dest) + block + html.slice(dest);
}

function loginPageRaw({
  company = 'WiFi', plans = [], supportPhone = null, portalUrl = null, preview = false, loyalty = false, wallet = false,
  headline = null, subtext = null, forRouter = false, template = 'sleek', tvMode = false,
  redirectUrl = null, prefillCode = null, routerId = null, hotspotDns = 'billing.spot',
  hotspotGateway = null, adText = null, adUrl = null, deviceMac = null, currency = 'KES', ads = [],
}) {
  pageCurrency = String(currency || 'KES').trim().slice(0, 3).toUpperCase() || 'KES';
  // The support number in international form for a WhatsApp link (a local 0… number takes the country code of the
  // currency the page charges in).
  const CC = { KES: '254', UGX: '256', TZS: '255', RWF: '250', GHS: '233', NGN: '234', ZMW: '260', ZAR: '27', MWK: '265', ETB: '251', XAF: '237', XOF: '225' };
  const supportDigits = String(supportPhone ?? '').replace(/[^0-9]/g, '');
  const waNumber = !supportDigits ? '' : supportDigits.startsWith('0') ? (CC[pageCurrency] ?? '254') + supportDigits.slice(1) : supportDigits;
  const t = TEMPLATES[template] ?? TEMPLATES.sleek;
  const btnInk = bestInkOn(t.accent);
  const M = !!t.modern && !tvMode;
  // bingwa fronts its longest-duration (monthly) plans; every other template
  // keeps whatever order the caller already sorted by (price ascending).
  const orderedPlans = t.monthlyFirst
    ? [...plans].sort((a, b) => (b.duration_min ?? 0) - (a.duration_min ?? 0))
    : plans;
  // Where the page should send its purchase requests. Empty on the preview,
  // where the page is already being served by the billing system itself.
  const apiBase = portalUrl ?? '';
  // $(link-orig) only means something when the guest was genuinely
  // intercepted mid-request; a guest who opened the portal directly has
  // nothing there to return to and it ends up pointing at the login page
  // itself, which reads exactly like the redirect not happening. Our own
  // confirmation page always resolves, so it is the default rather than
  // link-orig — an operator-set redirectUrl still wins over both.
  const fallbackDst = apiBase ? `${apiBase}/hotspot/connected` : '$(link-orig)';
  /**
   * An operator typing a redirect into Hotspot -> Settings has no reason to
   * know it needs a scheme — "google.com" reads as a complete address to
   * anyone who isn't thinking about how a browser resolves it. Submitted
   * bare as `dst`, RouterOS's own $(link-login-only) target treats it as a
   * path relative to the router's own hotspot address, not an external
   * site — the guest gets redirected to something like
   * http://<router-ip>/google.com, a 404 on a box with nothing there,
   * which reads exactly like "the redirect after login doesn't work" and
   * nothing about it says why. Normalizing to https:// here is the only
   * point that can catch this — hotspot_settings itself stores whatever was
   * typed, unvalidated.
   */
  const normalizedRedirect = redirectUrl?.trim()
    ? (/^https?:\/\//i.test(redirectUrl.trim()) ? redirectUrl.trim() : `https://${redirectUrl.trim()}`)
    : null;

  // Same bare-domain problem as redirectUrl above, for the operator's ad link.
  const normalizedAdUrl = adUrl?.trim()
    ? (/^https?:\/\//i.test(adUrl.trim()) ? adUrl.trim() : `https://${adUrl.trim()}`)
    : null;

  /**
   * The failed-login message, and only for the copy the router will serve.
   *
   * `error` is defined by RouterOS only when a login has just failed. Referring
   * to it bare stopped the template dead at that point: the header rendered and
   * the form, the bundles and the script after it were all discarded — a page
   * that looked deliberately minimal rather than broken.
   *
   * $(if ...) is the documented way to reference it and is what the stock page
   * uses. It is omitted entirely from the copy a person opens in a browser,
   * where nothing substitutes it and the raw markup would be shown as text.
   */
  const errorBlock = forRouter
    ? '$(if error)<p class="err">$(error)</p>$(endif)'
    : '';

  // RouterOS's own $(mac) — the guest's device, not a real value in the
  // preview or the copy a person opens directly, same reasoning as $(error).
  const macToken = forRouter ? '$(mac)' : '';
  /**
   * A failed attempt just bounced back here with $(error) set — auto-login
   * would otherwise immediately resubmit the same voucher and loop.
   *
   * This used to be substituted as a bare, unquoted JS boolean —
   * `$(if error)true$(else)false$(endif)` spliced directly into `var
   * hadError = ...;` with no quotes around it. If RouterOS ever failed to
   * evaluate that conditional for any reason (a quirk of $(if)/$(endif)
   * inside a <script> block rather than HTML body, a version difference,
   * anything), the literal, un-substituted text landed in the page exactly
   * as written and browsers threw "Unexpected token 'if'" trying to parse
   * it as JavaScript — which is fatal to the *entire* inline script, not
   * just this line: every button on the page (Buy, Talk to support,
   * Connect) silently stopped doing anything, because none of the code
   * defining their click handlers ever ran at all.
   *
   * Wrapped in quotes now instead, the same way mac and prefillCode already
   * are below — a single $(if error)yes$(endif) block (no $(else) needed;
   * RouterOS omits the block entirely when the condition is false) that
   * becomes a quoted string either way. Un-substituted, it is still a
   * harmless string literal, not a syntax error: "$(if error)yes$(endif)"
   * is valid JS, it just isn't "yes", so hadError degrades to false instead
   * of taking the whole script down with it.
   */
  const hadErrorToken = forRouter ? '$(if error)yes$(endif)' : '';
  // Each bundle carries its own button. A single "buy" link elsewhere on the
  // page made the guest choose twice — once here and again on another screen —
  // and the price they had just read was no longer in front of them.
  //
  // Price and Buy are two separate elements, not one button doing both jobs —
  // the price used to be the button itself, so a guest scanning bundles by
  // price had nothing to actually read: every number on the page was already
  // a tappable "buy this now," which reads as more decisive than "how much
  // is this" is meant to be. Price sits still now; Buy is its own explicit
  // action next to it.
  const popular = t.featured && orderedPlans.length >= 3 ? Math.floor((orderedPlans.length - 1) / 2) : -1;
  const planCards = orderedPlans.length
    ? orderedPlans.map((p, i) => {
        const planId = esc(p.id ?? '');
        const title = esc(p.title);
        const feat = i === popular ? ' featured' : '';
        const badge = i === popular ? '<span class="badge">Popular</span>' : '';
        const meta = `${esc(duration(p.duration_min))} · ${esc(String(p.rate_down / 1000))} Mbps`;
        const price = esc(money(p.price));
        // bigCta: the whole row is the tap target (class="buy" straight on
        // the <li>, same data-plan/data-title the click handler below already
        // reads off whatever element was actually clicked) — no separate
        // button squeezed onto the row, which is the entire point of "one
        // tap" and "oversized tap targets" in these templates' descriptions.
        if (M) {
          return `
      <li class="plan m-plan buy${feat}" data-plan="${planId}" data-title="${title}">${badge}
        <span class="m-dur">${title}</span>
        <span class="price m-price">${price}</span>
        <span class="m-meta">${meta}</span>
        <span class="m-cta">Buy</span>
      </li>`;
        }
        if (t.bigCta) {
          return `
      <li class="plan bigcta buy${feat}" data-plan="${planId}" data-title="${title}">
        <div class="plan-name">${badge}
          <strong>${title}</strong>
          <span class="meta">${meta}</span>
        </div>
        <span class="price">${price}</span>
        <span class="chev" aria-hidden="true">&rsaquo;</span>
      </li>`;
        }
        return `
      <li class="plan${feat}">
        <div class="plan-name">${badge}
          <strong>${title}</strong>
          <span class="meta">${meta}</span>
        </div>
        <span class="price">${price}</span>
        <button type="button" class="buy" data-plan="${planId}"
                data-title="${title}">Buy</button>
      </li>`;
      }).join('')
    : '<li class="plan"><span class="meta">No bundles are on sale right now.</span></li>';

  // grid: bundles as a two-column grid of self-contained tiles instead of a
  // vertical list of rows — soko and kijani's "6+ plans"/"brand-led" look.
  const plansClass = ['plans', t.grid && 'grid', t.cols3 && 'cols3', t.pills && 'pills'].filter(Boolean).join(' ');
  // Whole-page layout flags, as classes on <body>. The header band is left off on a TV, whose card is padded differently.
  // Each template's own look (hotspot-skins.js): type, shapes and header on top of its colours. Not on a TV, which has its own sizing.
  const skinned = !tvMode && hasSkin(template);
  const bodyClass = [M && 't-modern', t.hero && !tvMode && 't-hero', t.glass && 't-glass', t.centered && 't-centered', t.bigPrice && 't-bigprice',
    skinned && 'skin', skinned && `s-${template}`].filter(Boolean).join(' ');

  // codeBox: the voucher sign-in form gets a highlighted box instead of
  // sitting as a bare form — duka's "voucher-code box above the fold". The
  // form itself does not move; it was already the first thing after the
  // headline for every template.
  const codeBoxOpen = t.codeBox ? '<div class="codebox">' : '';
  const codeBoxClose = t.codeBox ? '</div>' : '';

  // banner: a small trust/contact strip under the headline — sponsored, duka,
  // kijani and the rest's "banner/promo slot". adText is Hotspot -> Settings'
  // actual ad-content field (Portal Design's "Banner / advert" fields); when
  // an operator has set one, it always shows regardless of the template's own
  // default banner flag — they typed it in on purpose, so a template that
  // doesn't normally carry a banner slot shouldn't silently drop it. Templates
  // that do default to a banner but have no ad configured fall back to the
  // one thing already true of every hotspot (M-Pesa checkout) plus the
  // support number when one is set, rather than showing an empty box.
  const bannerBlock = (t.banner || adText)
    ? `<div class="banner">${adText
        ? (normalizedAdUrl
            ? `<a href="${esc(normalizedAdUrl)}" target="_blank" rel="noopener">${esc(adText)}</a>`
            : esc(adText))
        : (supportPhone
            ? `Need help? <a href="tel:${esc(supportPhone)}">${esc(supportPhone)}</a> · Secure M-Pesa checkout`
            : 'Secure M-Pesa checkout &middot; instant activation')}</div>`
    : '';

  // Photo and video adverts (Hotspot → Adverts, hotspot-ads.js): one after another above the bundles. The files come from this
  // API's own address (apiBase), which the walled garden already lets an unpaid guest reach. Videos are muted and inline, or a
  // phone will not start them on its own.
  const adItems = (Array.isArray(ads) ? ads : []).filter((a) => a && /^[0-9a-f-]{36}$/i.test(String(a.id)));
  const adsBlock = adItems.length && !tvMode ? `<div class="ads" id="ads" data-n="${adItems.length}">${adItems.map((a, i) => {
    const src = `${esc(apiBase)}/hotspot/ad/${a.id}?v=${encodeURIComponent(String(a.v ?? ''))}`;
    const media = a.kind === 'video'
      ? `<video src="${src}" muted playsinline loop preload="${i === 0 ? 'auto' : 'none'}"${i === 0 ? ' autoplay' : ''}></video>`
      : `<img src="${src}" alt="${esc(a.title ?? 'Advert')}"${i === 0 ? '' : ' loading="lazy"'}>`;
    const cap = a.title ? `<span class="ad-t">${esc(a.title)}</span>` : '';
    const inner = `${media}${cap}`;
    return `<div class="ad${i === 0 ? ' on' : ''}" data-kind="${a.kind}">${a.link_url
      ? `<a href="${esc(apiBase)}/hotspot/ad/${a.id}/go" target="_blank" rel="noopener">${inner}</a>` : inner}</div>`;
  }).join('')}${adItems.length > 1 ? `<div class="ad-dots">${adItems.map((_, i) => `<i${i === 0 ? ' class="on"' : ''}></i>`).join('')}</div>` : ''}</div>` : '';

  // No banner on the preview. The page is shown to operators to judge how it
  // looks, and a notice explaining itself is the first thing they asked to have
  // removed. The invented bundles are inert there anyway: they carry no id, so
  // the buttons say so rather than starting a payment that cannot complete.
  const previewNote = '';

  const help = supportPhone
    ? `<p class="hint">Need help? Call <a href="tel:${esc(supportPhone)}">${esc(supportPhone)}</a></p>`
    : '';

  /**
   * RouterOS serves this copy inside the OS's own "Sign in to Wi-Fi" pop-up
   * — a restricted WebView that, on enough phones, either blocks JavaScript
   * outright or kills the pop-up mid-script the moment the OS's own
   * connectivity probe succeeds. Buy is a JS click handler, so on that class
   * of device it looked like the button "did nothing" — the guest already
   * had a working escape hatch (the link below, plain navigation, no JS
   * needed), they just had no reason to notice or use it before trying Buy
   * first. A meta-refresh needs no JavaScript at all to fire, so it reaches
   * every guest regardless of what their WebView allows, and bounces them
   * straight to a real browser tab of the exact same page before they ever
   * see a Buy button that might not work. router is preserved so the sale
   * still attributes to this site.
   */
  //
  // siteRouter, deliberately not router=: that param is what server.js reads
  // as "RouterOS itself fetched this," which is exactly the thing that must
  // stay false on the page this redirects to — router=<id> here would send
  // guests bouncing between the two copies forever. siteRouter only ever
  // carries the attribution id through.
  // Not when the router has just refused a code: this copy is the one that carries the error message, and bouncing to the hosted copy at once
  // would wipe it before the guest could read it. The error stays on this copy; the next fresh visit redirects as usual.
  const routerRedirect = forRouter && apiBase
    ? `$(if error)$(else)<meta http-equiv="refresh" content="0;url=${esc(apiBase)}/hotspot/login.html?${routerId ? `siteRouter=${encodeURIComponent(routerId)}&amp;` : ''}mac=$(mac)">$(endif)`
    : '';

  return `<!DOCTYPE html>
<!-- ${MARKER} v${PAGE_VERSION} -->
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${routerRedirect}
<title>${esc(company)} WiFi</title>
${apiBase ? `<link rel="icon" href="${esc(apiBase)}/api/public/favicon">` : ''}
<style>
  :root { --ink:${t.ink}; --muted:#8a9186; --line:rgba(128,128,128,.25);
          --green:${t.accent}; --greenDark:${t.accent}; --bg:${t.bg};
          --card:${t.card}; --rad:${t.radius}; --btnInk:${btnInk}; --hero:${t.heroBg ?? t.accent}; }
  * { box-sizing: border-box; }
  /* align-items:center vertically centers the card in the viewport — on a
     phone's tall aspect ratio that leaves a huge, dead-looking blank gap
     above and below it instead of a page that reads as designed for a
     phone. Anchoring to the top with breathing room fixes that; 100dvh
     (falls back to 100vh on browsers that don't know it — an invalid
     custom value is ignored, not an error) also avoids the extra scroll
     gap mobile Chrome adds when 100vh includes the address bar's height. */
  body { margin:0; min-height:100vh; min-height:100dvh; display:flex; align-items:flex-start; justify-content:center;
         background:var(--bg); color:var(--ink); padding:12px;
         font:13.5px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
  .card { width:100%; max-width:${tvMode ? '620px' : '440px'}; margin-top:${tvMode ? '0' : 'max(2vh, 6px)'};
          background:var(--card); border:1px solid var(--line); border-radius:var(--rad);
          padding:${tvMode ? '40px 34px' : '16px 14px'}; }
  /* Television: read from a sofa, and typed with a remote. Everything scales up
     and the code box gets wide, spaced characters so a wrong digit is obvious
     from across the room. A TV's screen is short and wide rather than tall, so
     the top-anchoring above (tuned for phones) isn't needed here — centered
     reads better on a landscape screen from a couch. */
  ${tvMode ? `
  body { font-size:20px; align-items:center; }
  h1 { font-size:34px !important; }
  .sub { font-size:19px !important; }
  input { font-size:30px !important; letter-spacing:.35em; text-align:center; padding:18px !important; }
  button { font-size:22px !important; padding:18px !important; }
  .plan strong { font-size:21px; }
  .meta, .hint { font-size:16px !important; }
  ` : ''}
  h1 { margin:0 0 2px; font-size:18px; }
  .sub { margin:0 0 10px; color:var(--muted); font-size:12.5px; }
  label { display:block; font-size:12px; color:var(--muted); margin:8px 0 4px; }
  /* Background is a fixed light color regardless of template, so the text
     color has to be fixed dark too — using var(--ink) here made typed text
     on the 'dark' template (near-white ink) nearly invisible against this
     always-light field. */
  input { width:100%; padding:8px 10px; font-size:16px; border:1px solid var(--line);
          border-radius:8px; background:#fafbf9; color:#161a17; }
  /* 16px+ on inputs is deliberate: anything smaller makes iOS Safari zoom in on
     focus, which shoves the form off screen on the phones most guests use. */
  button { width:100%; margin-top:10px; padding:10px; font-size:14px; font-weight:600;
           color:var(--btnInk); background:var(--green); border:0; border-radius:9px; cursor:pointer; }
  .plans { list-style:none; margin:12px 0 0; padding:10px 0 0; border-top:1px solid var(--line); }
  .plans-title { font-size:12px; color:var(--muted); margin:0 0 6px; }
  /* Three parts now, not two: name (grows to fill the row), then price and
     Buy sitting together at the end — price is no longer the button, so
     space-between alone would strand it in the middle of the row instead of
     next to the action it describes. */
  .plan { display:flex; align-items:center; gap:10px;
          padding:7px 0; border-bottom:1px solid var(--line); }
  .plan:last-child { border-bottom:0; }
  .plan-name { min-width:0; flex:1 1 auto; }
  .plan-name strong { display:block; font-size:13.5px; }
  .meta { display:block; color:var(--muted); font-size:11.5px; white-space:nowrap; }
  .price { font-weight:600; white-space:nowrap; flex:0 0 auto; }
  /* width:auto and margin-top:0 undo the global button rule above, which exists
     for Connect. Without them every price button stretched to the full width of
     the card and squeezed the bundle name into a two-line column. */
  .buy { width:auto; margin-top:0; padding:6px 11px; font-size:13px; font-weight:600;
         white-space:nowrap; color:var(--btnInk); background:var(--green); border:0;
         border-radius:8px; cursor:pointer; min-width:84px; }
  .buy:hover { background:var(--greenDark); }
  /* bigCta templates: the row itself is the button (no separate .buy button
     rendered inside it), so it needs its own tap affordance and a bigger
     hit area than a plain list row. */
  li.plan.bigcta { cursor:pointer; padding:11px 4px; }
  /* bigCta rows carry class="buy" too (see planCards above) purely so the
     click handler's existing 'was this a buy tap' check keeps working —
     .buy's solid accent background/text-color rules are NOT wanted here:
     applied to the whole row they turned every bigCta bundle into a block
     of solid accent color, and --muted's subtext (tuned for sitting on
     --card/--bg) read at a barely-legible ~2:1 contrast on top of it. */
  li.plan.bigcta.buy { background:none; color:var(--ink); border-radius:0; }
  li.plan.bigcta.buy:hover, li.plan.bigcta.buy:active { background:rgba(127,127,127,.08); }
  li.plan.bigcta .price { color:var(--green); }
  .plan .chev { color:var(--muted); font-size:22px; flex:0 0 auto; line-height:1; }
  /* grid: bundles as self-contained tiles, two per row, instead of full-width
     rows separated by a bottom border. */
  .plans.grid { display:grid; grid-template-columns:1fr 1fr; gap:8px;
                border-top:0; padding-top:0; }
  .plans.grid .plan { flex-direction:column; align-items:flex-start; gap:6px;
                       border:1px solid var(--line); border-radius:10px;
                       padding:9px; }
  .plans.grid .plan-name { width:100%; }
  .plans.grid .price { align-self:flex-start; }
  /* A whole tappable tile doesn't need the ">" affordance the list layout uses. */
  .plans.grid .chev { display:none; }
  .codebox { margin:0 0 4px; padding:10px 10px 2px; border-radius:12px;
             background:var(--card); border:2px solid var(--green); }
  .banner { margin:0 0 10px; padding:7px 10px; border-radius:10px; font-size:12.5px;
            text-align:center; background:var(--card); border:1px dashed var(--line);
            color:var(--muted); }
  .banner a { font-weight:600; }
  .pay { margin-top:10px; padding:10px; border:1px solid var(--line); border-radius:10px;
         background:var(--bg); display:none; }
  .pay.on { display:block; }
  .pay h2 { margin:0 0 4px; font-size:15px; }
  /* Shared by the M-Pesa-code-recovery box below the login form — same
     reveal-panel shape as .pay/.chat, distinct name since it isn't either
     of those specific panels. */
  .reveal { margin-top:8px; padding:10px; border:1px solid var(--line); border-radius:10px;
            background:var(--bg); display:none; }
  .reveal.on { display:block; }
  /* The M-Pesa code box: kept small, it is a side door and not the main thing on the page. */
  #mpesaBox { margin-top:6px; padding:8px; }
  #mpesaBox label { margin:0 0 3px; font-size:11.5px; }
  #mpesaBox input { padding:6px 9px; }
  #mpesaBox button { margin-top:6px; padding:8px; font-size:13px; }
  #mpesaBox .hint { margin:4px 0 0; }
  .code { margin-top:10px; padding:12px; border-radius:9px; text-align:center;
          background:#e8f3ee; border:1px solid #b9dccd; }
  .code b { display:block; font-size:26px; letter-spacing:.12em; font-family:monospace; }
  .chat-open { width:auto; margin:10px auto 0; display:block; padding:6px 12px; font-size:12.5px;
               background:transparent; color:var(--green); border:1px solid var(--green); }
  .chat { margin-top:10px; padding:10px; border:1px solid var(--line); border-radius:10px;
          background:var(--bg); display:none; }
  .chat.on { display:block; }
  /* Talk to support: a round button pinned to the corner of the screen and the chat panel it opens. */
  .sb-btn { position:fixed; right:18px; bottom:18px; z-index:60; width:58px; height:58px; margin:0; padding:0 !important; border:none; border-radius:50%;
            display:grid; place-items:center; cursor:pointer; background:radial-gradient(circle at 35% 30%,#2b3440,#12171d);
            box-shadow:0 8px 22px rgba(10,14,20,.35); transition:transform .15s ease; }
  .sb-btn:hover { transform:scale(1.06); }
  .sb-btn .sb-close { color:#fff; font-size:26px; line-height:1; display:none; }
  .sb-btn.open svg { display:none; } .sb-btn.open .sb-close { display:block; }
  .sb-panel { position:fixed; right:12px; bottom:88px; z-index:61; width:min(360px, calc(100vw - 24px)); max-height:min(520px, calc(100vh - 110px));
              display:none; flex-direction:column; overflow:hidden; text-align:left; color:#161a17; background:#fff;
              border:1px solid #e4e6e1; border-radius:16px; box-shadow:0 18px 48px rgba(16,24,40,.25); }
  .sb-panel.on { display:flex; animation:vl-pop .2s ease-out; }
  .sb-head { display:flex; align-items:center; gap:8px; padding:12px 14px; background:#1b2129; color:#fff; }
  .sb-head .sb-t { flex:1; display:flex; flex-direction:column; min-width:0; }
  .sb-head .sb-t b { font-size:14.5px; } .sb-head .sb-t span { font-size:11.5px; opacity:.75; }
  .sb-head button { width:auto; margin:0; padding:4px 9px !important; font-size:12px !important; border-radius:8px; cursor:pointer;
                    background:rgba(255,255,255,.12); color:#fff; border:1px solid rgba(255,255,255,.25); }
  .sb-head .sb-x { background:none; border:none; font-size:22px !important; line-height:1; padding:0 4px !important; }
  .sb-tools { padding:10px 12px; border-bottom:1px solid #e4e6e1; }
  .sb-wa { display:flex; align-items:center; justify-content:center; gap:7px; padding:9px 10px; border-radius:10px;
           background:#25d366; color:#fff !important; font-weight:600; font-size:13.5px; text-decoration:none !important; }
  .sb-body { flex:1; overflow-y:auto; padding:12px; background:#fafbf9; }
  .sb-body .log { max-height:none; }
  .sb-send { display:flex; gap:8px; } .sb-send input { flex:1; min-width:0; } .sb-send button { width:auto; margin:0; }
  .log { max-height:190px; overflow-y:auto; display:flex; flex-direction:column; gap:7px;
         margin:0 0 10px; }
  .msg { padding:7px 10px; border-radius:9px; font-size:13.5px; max-width:85%; white-space:pre-line; }
  .msg.them { background:#fff; border:1px solid var(--line); align-self:flex-start; }
  .msg.me { background:var(--green); color:var(--btnInk); align-self:flex-end; }
  .hint { margin:6px 0 0; font-size:12px; color:var(--muted); text-align:center; }
  .foot { margin:14px 0 0; padding-top:8px; border-top:1px solid var(--line); display:flex; justify-content:space-between;
          flex-wrap:wrap; gap:4px 12px; font-size:12px; color:var(--muted); }
  .note { margin:0 0 10px; padding:7px 9px; border-radius:8px; font-size:13px;
          color:#7d5c11; background:#fdf3dc; border:1px solid #ecd9a8; }
  .err:empty { display:none; }
  .err { margin:0 0 8px; padding:7px 9px; border-radius:8px; font-size:13.5px;
         color:#8a2d16; background:#fdece5; border:1px solid #f3c7b6; }
  a { color:var(--green); }
  /* A quiet inline note was easy to miss on a phone screen that had just
     been handed off to M-Pesa and back — a guest who glanced away for the
     PIN prompt came back to text that had already changed, with nothing
     drawing the eye to it. This sits over everything until dismissed or
     timed out, the same weight a "payment successful" moment deserves. */
  .popup-overlay { position:fixed; inset:0; background:rgba(15,20,17,.5);
                    display:flex; align-items:center; justify-content:center;
                    padding:20px; z-index:50; }
  .popup { width:100%; max-width:360px; background:var(--card); border-radius:var(--rad);
           padding:26px 22px; text-align:center; box-shadow:0 20px 50px rgba(0,0,0,.25); }
  .popup .icon { width:52px; height:52px; margin:0 auto 12px; border-radius:50%;
                 display:flex; align-items:center; justify-content:center; font-size:26px; }
  .popup.success .icon { background:#e8f3ee; color:var(--green);
                          animation:pop-in .35s cubic-bezier(.2,1.4,.4,1); }
  .popup.notice .icon { background:#fdf3dc; color:#a9790f; }
  /* Waiting on M-Pesa: a spinning ring instead of a static glyph, so "we are
     doing something" reads at a glance rather than needing the words below
     it to be read first — the same reason a spinner beats a bare "Loading". */
  .popup.pending .icon { background:#eef1ed; padding:0; }
  .popup.pending .icon::after {
    content:''; width:26px; height:26px; border-radius:50%;
    border:3px solid var(--line); border-top-color:var(--green);
    animation:spin .8s linear infinite;
  }
  @keyframes spin { to { transform:rotate(360deg); } }
  @keyframes pop-in { 0% { transform:scale(0); } 70% { transform:scale(1.15); } 100% { transform:scale(1); } }
  .popup h3 { margin:0 0 6px; font-size:18px; }
  .popup p { margin:0; color:var(--muted); font-size:14.5px; }
  .popup button { margin-top:16px; }
  /* The wallet line that scrolls across the top of the card. It stands still for anyone who has asked their phone for less motion. */
  .wticker { display:block; overflow:hidden; white-space:nowrap; margin:0 0 12px; padding:7px 0; border-radius:8px;
             font-size:13.5px; font-weight:600; text-decoration:none; color:inherit; border:1px solid currentColor; }
  .wticker span { display:inline-block; padding-left:100%; animation:wticker 16s linear infinite; }
  @keyframes wticker { from { transform:translateX(0); } to { transform:translateX(-100%); } }
  @media (prefers-reduced-motion: reduce) { .wticker { white-space:normal; padding:7px 10px; text-align:center; } .wticker span { padding-left:0; animation:none; } }
  /* Layout flags (see TEMPLATES). */
  .t-hero .card { overflow:hidden; }
  .t-hero h1 { margin:-16px -14px 0; padding:20px 14px 2px; background:var(--green); color:var(--btnInk); font-size:21px; }
  .t-hero .wticker + h1 { margin-top:0; border-radius:10px 10px 0 0; }
  .t-hero .sub { margin:0 -14px 12px; padding:0 14px 14px; background:var(--green); color:var(--btnInk); opacity:.9; }
  .t-glass .card { background:rgba(255,255,255,.08); border-color:rgba(255,255,255,.18);
                   -webkit-backdrop-filter:blur(14px); backdrop-filter:blur(14px); box-shadow:0 20px 50px rgba(0,0,0,.28); }
  .t-glass .pay, .t-glass .reveal, .t-glass .chat { background:rgba(0,0,0,.18); }
  .t-centered h1, .t-centered .sub, .t-centered .plans-title { text-align:center; }
  .t-bigprice .price { font-size:19px; font-weight:800; color:var(--green); }
  .badge { display:inline-block; margin:0 0 3px; padding:2px 7px; border-radius:999px; font-size:10px; font-weight:700;
           letter-spacing:.04em; text-transform:uppercase; background:var(--green); color:var(--btnInk); }
  .plans.grid .plan.featured, .plans.pills .plan.featured { border-color:var(--green); box-shadow:inset 0 0 0 1px var(--green); }
  .plans:not(.grid):not(.pills) .plan.featured { background:rgba(127,127,127,.08); border-radius:8px; padding-left:6px; padding-right:6px; }
  .plans.pills { border-top:0; padding-top:0; }
  .plans.pills .plan, .plans.pills .plan:last-child { border:1px solid var(--line); border-radius:999px; padding:8px 8px 8px 16px; margin-bottom:7px; }
  .plans.pills li.plan.bigcta.buy { border-radius:999px; padding-right:14px; }
  .plans.pills .buy { border-radius:999px; }
  .plans.grid.cols3 { grid-template-columns:repeat(3,1fr); }
  .plans.grid.cols3 .meta { white-space:normal; }
  .plans.grid.cols3 .buy { min-width:0; width:100%; }
  @media (max-width:360px) { .plans.grid.cols3 { grid-template-columns:1fr 1fr; } }
  /* Motion. The card settles in, its parts and the bundles arrive one after another, panels slide open, chat messages pop in, a wrong code
     shakes, buttons answer a tap. All of it plays once (fill "backwards", so nothing is left transformed afterwards) and none of it runs for
     anyone who has asked their phone for less motion. Plain CSS, so it works in the small browser a phone opens for a Wi-Fi login. */
  @keyframes vl-rise { from { opacity:0; transform:translateY(14px); } }
  @keyframes vl-drop { from { opacity:0; transform:translateY(-8px); } }
  @keyframes vl-fade { from { opacity:0; } }
  @keyframes vl-pop { 0% { opacity:0; transform:scale(.9); } 65% { opacity:1; transform:scale(1.03); } 100% { transform:scale(1); } }
  @keyframes vl-shake { 0%, 100% { transform:none; } 20%, 60% { transform:translateX(-6px); } 40%, 80% { transform:translateX(6px); } }
  @keyframes vl-glow { 0%, 100% { box-shadow:inset 0 0 0 1px var(--green); } 50% { box-shadow:inset 0 0 0 1px var(--green), 0 0 0 4px rgba(127,127,127,.14); } }
  .card { animation:vl-rise .45s cubic-bezier(.2,.8,.2,1) backwards; }
  .card > * { animation:vl-rise .42s cubic-bezier(.2,.8,.2,1) backwards; }
  .card > :nth-child(1) { animation-delay:.05s; } .card > :nth-child(2) { animation-delay:.1s; }
  .card > :nth-child(3) { animation-delay:.15s; } .card > :nth-child(4) { animation-delay:.2s; }
  .card > :nth-child(5) { animation-delay:.25s; } .card > :nth-child(6) { animation-delay:.3s; }
  .card > :nth-child(7) { animation-delay:.35s; } .card > :nth-child(n+8) { animation-delay:.4s; }
  .plans .plan { animation:vl-rise .38s cubic-bezier(.2,.8,.2,1) backwards; }
  .plans .plan:nth-child(1) { animation-delay:.2s; } .plans .plan:nth-child(2) { animation-delay:.26s; }
  .plans .plan:nth-child(3) { animation-delay:.32s; } .plans .plan:nth-child(4) { animation-delay:.38s; }
  .plans .plan:nth-child(5) { animation-delay:.44s; } .plans .plan:nth-child(6) { animation-delay:.5s; }
  .plans .plan:nth-child(7) { animation-delay:.56s; } .plans .plan:nth-child(n+8) { animation-delay:.62s; }
  .plans.grid .plan.featured, .plans.pills .plan.featured { animation:vl-rise .38s cubic-bezier(.2,.8,.2,1) .2s backwards, vl-glow 2.6s ease-in-out 1s 3; }
  .card .pay.on, .card .reveal.on, .card .chat.on { animation:vl-drop .28s cubic-bezier(.2,.8,.2,1); }
  .card .err:not(:empty) { animation:vl-shake .42s ease; }
  .card .code, .card .codebox { animation:vl-pop .42s cubic-bezier(.2,1.3,.4,1) backwards; }
  .msg { animation:vl-pop .26s cubic-bezier(.2,1.2,.4,1) backwards; }
  .msg.them { transform-origin:left bottom; } .msg.me { transform-origin:right bottom; }
  .popup-overlay { animation:vl-fade .2s ease; }
  .popup { animation:vl-pop .34s cubic-bezier(.2,1.3,.4,1); }
  button, .buy, .plan { transition:transform .14s ease, box-shadow .18s ease, filter .18s ease, background-color .18s ease; }
  button:active, .buy:active { transform:scale(.97); }
  input { transition:border-color .18s ease, box-shadow .18s ease; }
  input:focus { outline:none; border-color:var(--green); box-shadow:0 0 0 3px rgba(127,127,127,.18); }
  @media (hover:hover) {
    button:hover, .buy:hover { transform:translateY(-1px); filter:brightness(1.06); box-shadow:0 6px 16px rgba(0,0,0,.14); }
    li.plan.bigcta.buy:hover { box-shadow:none; filter:none; }
    .plans.grid .plan:hover, .plans.pills .plan:hover { transform:translateY(-2px); box-shadow:0 8px 20px rgba(0,0,0,.1); }
  }
  @media (prefers-reduced-motion: reduce) {
    .card, .card > *, .plans .plan, .card .pay.on, .card .reveal.on, .card .chat.on, .card .err, .card .code, .card .codebox,
    .msg, .popup, .popup-overlay, .plans .plan.featured { animation:none !important; }
    button, .buy, .plan, input { transition:none !important; }
    button:hover, button:active, .buy:hover, .buy:active, .plans .plan:hover { transform:none !important; }
  }
  /* ── modern layout (templates with modern: true) ── */
  body.t-modern { padding:0 0 84px; font-size:14.5px; }
  .t-modern .card { margin-top:0; max-width:480px; border:0; border-radius:0; background:transparent; padding:0 14px 18px; }
  @media (min-width:520px) {
    body.t-modern { padding:28px 12px; }
    .t-modern .card { background:var(--card); border-radius:28px; padding:0 20px 20px; overflow:hidden; box-shadow:0 30px 70px rgba(0,0,0,.14); }
    .t-modern .m-hero { margin:0 -20px 18px; border-radius:0 0 28px 28px; }
  }
  .m-hero { position:relative; overflow:hidden; margin:0 -14px 16px; padding:20px 20px 24px; background:var(--hero); color:#fff; border-radius:0 0 28px 28px; }
  .m-hero::before, .m-hero::after { content:''; position:absolute; border-radius:50%; background:rgba(255,255,255,.1); pointer-events:none; }
  .m-hero::before { width:220px; height:220px; right:-70px; top:-90px; }
  .m-hero::after { width:140px; height:140px; right:40px; bottom:-90px; background:rgba(255,255,255,.07); }
  .m-brand { position:relative; display:flex; align-items:center; gap:10px; font-size:15px; font-weight:700; }
  .m-logo { width:38px; height:38px; border-radius:12px; display:grid; place-items:center; background:rgba(255,255,255,.18); }
  .t-modern .m-hero h1 { position:relative; margin:20px 0 6px; font-size:27px; line-height:1.12; letter-spacing:-.02em; color:#fff; }
  .t-modern .m-hero .sub { position:relative; margin:0 0 14px; color:rgba(255,255,255,.9); font-size:14.5px; }
  .m-chips { position:relative; display:flex; flex-wrap:wrap; gap:6px; }
  .m-chips span { padding:5px 11px; border-radius:999px; background:rgba(255,255,255,.17); font-size:12px; font-weight:600; }
  .m-have { position:relative; display:inline-block; margin-top:16px; padding:10px 14px; border-radius:12px; background:#fff; color:#10201b !important;
            font-size:13.5px; font-weight:700; text-decoration:none; box-shadow:0 6px 18px rgba(0,0,0,.15); }
  .m-section { display:flex; align-items:baseline; justify-content:space-between; gap:10px; margin:4px 2px 10px; }
  .m-section h2 { margin:0; font-size:18px; letter-spacing:-.01em; }
  .m-section span { font-size:12px; color:var(--muted); }
  .t-modern .plans { display:grid; grid-template-columns:1fr 1fr; gap:10px; margin:0; padding:0; border:0; }
  .t-modern li.m-plan, .t-modern li.m-plan:last-child { position:relative; display:flex; flex-direction:column; align-items:flex-start; gap:3px;
            min-width:0; width:auto; margin:0; padding:14px 13px 13px; white-space:normal; cursor:pointer; text-align:left;
            color:var(--ink); background:var(--card); border:1px solid var(--line); border-radius:18px; box-shadow:0 4px 14px rgba(0,0,0,.05); }
  .t-modern li.m-plan.featured { border:2px solid var(--green); padding:13px 12px 12px; background:var(--card); }
  .t-modern .m-plan .badge { position:absolute; top:-9px; right:12px; margin:0; }
  .m-dur { font-size:12px; font-weight:700; letter-spacing:.05em; text-transform:uppercase; color:var(--muted); }
  .t-modern .m-price { font-size:23px; font-weight:800; letter-spacing:-.02em; color:var(--ink); }
  .m-meta { font-size:12px; color:var(--muted); }
  .m-cta { align-self:stretch; margin-top:9px; padding:9px; border-radius:12px; text-align:center; font-size:13.5px; font-weight:700;
           background:var(--green); color:var(--btnInk); }
  @media (hover:hover) { .t-modern li.m-plan:hover { transform:translateY(-2px); box-shadow:0 12px 26px rgba(0,0,0,.1); filter:none; } }
  .t-modern .card input { padding:12px 14px; border-radius:12px; }
  .t-modern .card button { padding:13px; border-radius:12px; font-size:15px; }
  .t-modern .card button.m-x { position:absolute; top:12px; right:12px; width:34px; height:34px; margin:0; padding:0; border-radius:50%;
           font-size:21px; line-height:1; color:var(--ink); background:rgba(127,127,127,.16); }
  .m-code { margin-top:18px; padding:16px; border-radius:20px; background:var(--card); border:1px solid var(--line); scroll-margin-top:12px; }
  .m-code h2 { margin:0 0 2px; font-size:17px; }
  .m-lead { margin:0 0 6px; font-size:13px; color:var(--muted); }
  /* Paying: a sheet that slides up over the page, the rest dimmed behind it. */
  /* Above the support button (60/61), under the payment popup. */
  .t-modern .popup-overlay { z-index:70; }
  .t-modern .pay { position:fixed; left:0; right:0; bottom:0; z-index:65; max-width:480px; margin:0 auto; border:0;
           border-radius:24px 24px 0 0; padding:24px 18px calc(20px + env(safe-area-inset-bottom)); background:var(--card);
           box-shadow:0 0 0 100vmax rgba(8,12,10,.5), 0 -10px 30px rgba(0,0,0,.2); max-height:88vh; overflow-y:auto; }
  .t-modern .pay::before { content:''; display:block; width:42px; height:4px; margin:-12px auto 14px; border-radius:2px; background:var(--line); }
  .t-modern .pay h2 { font-size:18px; padding-right:40px; }
  .t-modern .card .pay.on { animation:m-sheet .32s cubic-bezier(.2,.8,.2,1); }
  @keyframes m-sheet { from { transform:translateY(100%); } }
  .t-modern .foot { border-top:0; justify-content:center; }
  @media (prefers-reduced-motion: reduce) { .t-modern .card .pay.on { animation:none; } }
  /* Adverts: one at a time, the rest hidden, dots under them when there are several. */
  .ads { position:relative; margin:0 0 14px; border-radius:var(--radius, 14px); overflow:hidden; background:#000; }
  .ads .ad { display:none; position:relative; }
  .ads .ad.on { display:block; }
  .ads .ad a { display:block; color:inherit; text-decoration:none; }
  .ads img, .ads video { display:block; width:100%; max-height:240px; object-fit:cover; background:#000; }
  .ads .ad-t { position:absolute; left:0; right:0; bottom:0; padding:18px 12px 8px; font-size:13px; font-weight:600; color:#fff;
               background:linear-gradient(transparent, rgba(0,0,0,.65)); }
  .ads .ad-dots { position:absolute; top:8px; right:10px; display:flex; gap:5px; }
  .ads .ad-dots i { width:7px; height:7px; border-radius:50%; background:rgba(255,255,255,.45); }
  .ads .ad-dots i.on { background:#fff; }
  .t-modern .ads { margin:0 0 16px; border-radius:18px; box-shadow:0 6px 20px rgba(0,0,0,.08); }
  /* This template's own look. */
  ${skinned ? skinCss(template) : ''}
</style>
</head>
<body class="${bodyClass}">
  <div class="card">
    ${M ? `<header class="m-hero">
      <div class="m-brand"><span class="m-logo"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M2 8.5a15 15 0 0 1 20 0"/><path d="M5 12a10 10 0 0 1 14 0"/><path d="M8.5 15.5a5 5 0 0 1 7 0"/><circle cx="12" cy="19" r="1.3" fill="currentColor" stroke="none"/></svg></span><span>${esc(company)}</span></div>
      <h1>${esc(headline || 'Fast WiFi, right here')}</h1>
      <p class="sub">${esc(subtext || 'Pick a bundle, pay with ' + (pageCurrency === 'KES' ? 'M-Pesa' : 'mobile money') + ' and you are online in seconds.')}</p>
      <div class="m-chips"><span>&#9889; Instant access</span><span>${pageCurrency === 'KES' ? 'M-Pesa' : 'Mobile money'}</span><span>&#128274; Secure</span></div>
      <a class="m-have" href="#codeCard">Have a voucher code? Sign in &darr;</a>
    </header>` : ''}
    ${wallet ? `<a class="wticker" href="${esc(apiBase)}/hotspot/wallet?${routerId ? `router=${encodeURIComponent(routerId)}&` : ''}mac=${macToken || esc(deviceMac ?? '')}" aria-label="My wallet"><span>Pay now, use it later: keep money in your wallet and buy bundles from it with no M-Pesa prompt.</span></a>` : ''}
    <!-- Both come from Hotspot -> Settings, so the operator can change what a
         guest reads without anyone touching this file. Falling back to the
         company name and a plain instruction means an operator who sets neither
         still gets a sensible page. -->
    ${M ? '' : `<h1>${esc(headline || company)}</h1>
    <p class="sub">${esc(subtext || 'Enter your voucher code to get online')}</p>`}
    ${bannerBlock}
    ${adsBlock}
    ${previewNote}
    ${errorBlock}

    <!--
      One field, not two.

      A hotspot guest has no account. They buy a voucher and type the code, and
      issueVoucherAccess stores that code as both the RADIUS username and its
      Cleartext-Password — so asking for a username and a password separately
      demanded a distinction that does not exist and left people guessing what
      to put where.

      The router's login form still wants both fields, so the code is copied
      into a hidden password on submit. The script is inline and tiny because
      the page is served by the router to a guest who cannot reach anything
      else; an external file would simply not load.
    -->
    <!--LOGIN-START-->${codeBoxOpen}
    <form id="loginForm" action="$(link-login-only)" method="post" onsubmit="event.preventDefault(); handleLoginSubmit(); return false;">
      <!--
        Where the guest lands once connected. An operator's configured
        redirect (Hotspot -> Settings -> "Redirect after login") is a fixed
        destination they chose, so it wins when set; our own confirmation
        page is the fallback rather than $(link-orig) — see fallbackDst above
        for why link-orig is not reliable enough to depend on by default.
      -->
      <input type="hidden" name="dst" value="${normalizedRedirect ? esc(normalizedRedirect) : fallbackDst}">
      <div id="codeMode">
        <label for="username">Voucher code</label>
        <input id="username" name="username" type="text" inputmode="numeric"
               autocomplete="one-time-code" autocapitalize="characters" autocorrect="off"
               spellcheck="false" placeholder="Type the code from your voucher">
        <p class="hint" id="codeHint" style="color:#b85c1a"></p>
      </div>
      <!--
        A separate mode, not a second always-visible pair of fields — every
        voucher's password is the same as its code (see the note above), so
        showing both by default just doubled the typing for no reason. This
        exists for the rarer case of credentials that were actually issued
        as a distinct username/password pair (staff set up by hand, or a
        router's own local user), toggled in and out of view rather than
        shown alongside the code field.
      -->
      <div id="userPassMode" style="display:none">
        <label for="upUser">Username</label>
        <input id="upUser" type="text" autocapitalize="none" autocorrect="off" spellcheck="false">
        <label for="upPass">Password</label>
        <input id="upPass" type="text" autocapitalize="none" autocorrect="off" spellcheck="false">
      </div>
      <input id="password" name="password" type="hidden">
      <button type="submit">Connect</button>
    </form>
    <!--RECON-START-->
    <div style="margin-top:8px">
      <button type="button" id="reconnectBtn" style="background:transparent;color:var(--green);border:1px solid var(--green);margin-top:0;padding:5px 8px;font-size:12px;font-weight:600;border-radius:8px">I already have an active bundle: connect me</button>
      <p class="hint" id="reconnectNote" style="margin-top:4px"></p>
    </div>
    <!--RECON-END-->
    <p class="hint">
      <a href="javascript:void(0)" id="mpesaOpen">Paid but got no SMS? Use your M-Pesa code</a>
    </p>
    <!--UPT-START-->
    <p class="hint" style="font-size:14px;margin-top:6px">
      <a href="#" id="userPassToggle" onclick="return toggleUserPass();" style="display:inline-block;padding:8px 4px;font-size:14px;font-weight:600">Have a username and password instead?</a>
    </p>
    <script>
      function toggleUserPass() {
        var up = document.getElementById('userPassMode');
        var code = document.getElementById('codeMode');
        var link = document.getElementById('userPassToggle');
        if (!up || !code || !link) return false;
        var toCode = up.style.display !== 'none';
        up.style.display = toCode ? 'none' : 'block';
        code.style.display = toCode ? 'block' : 'none';
        link.textContent = toCode ? 'Have a username and password instead?' : 'Have a voucher code instead?';
        try { (toCode ? code : up).scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) { /* the form is simply where it is */ }
        return false;
      }
    </script>
    <!--UPT-END-->
    <p class="hint" style="font-size:14px">
      <a href="javascript:void(0)" id="phoneOpen" style="display:inline-block;padding:8px 4px;font-size:14px;font-weight:600">Paid with M-Pesa? Sign in with your phone number</a>
    </p>
    <!--
      Recovers a voucher from the one thing a guest still has even when the
      SMS never arrived: Safaricom's own confirmation, which always carries
      the M-Pesa transaction code. /hotspot/voucher-by-mpesa looks that up
      against payments.provider_ref (the same value applyPayment already
      keys on) and hands back the voucher code, which is then submitted
      exactly like one typed in by hand.
    -->
    <!--MPESA-START--><div class="reveal" id="mpesaBox">
      <label for="mpesaCode">M-Pesa transaction code</label>
      <input id="mpesaCode" type="text" placeholder="e.g. SFH7XXXXXX"
             autocapitalize="characters" autocorrect="off" spellcheck="false">
      <button type="button" id="mpesaGo">Find my code</button>
      <p class="hint" id="mpesaNote"></p>
    </div><!--MPESA-END-->
    <!-- The number that paid, then a six-digit code texted to it (see phone-login.js): the code is
         what proves the number is theirs. -->
    <div class="reveal" id="phoneBox">
      <div id="phoneStep1">
        <label for="phoneNumber">Phone number you paid with</label>
        <input id="phoneNumber" type="tel" inputmode="tel" placeholder="07xx xxx xxx" autocomplete="tel" maxlength="20">
        <button type="button" id="phoneSend">Text me a code</button>
      </div>
      <div id="phoneStep2" style="display:none">
        <label for="phoneOtp">6-digit code we texted you</label>
        <input id="phoneOtp" type="text" inputmode="numeric" placeholder="6-digit code" autocomplete="one-time-code" maxlength="6">
        <button type="button" id="phoneVerify">Sign in</button>
      </div>
      <p class="hint" id="phoneNote"></p>
    </div>
    ${codeBoxClose}<!--LOGIN-END-->

    ${M ? `<div class="m-section"><h2>Choose a bundle</h2><span>${orderedPlans.length} on offer</span></div>` : '<p class="plans-title">Buy a bundle</p>'}
    <ul class="${plansClass}">${planCards}</ul>

    <!-- Buying happens here rather than on another page. A guest on the walled
         garden can reach this router and their own bank's USSD, and not much
         else; sending them elsewhere to pay is where they give up. -->
    <div class="pay" id="pay">
      ${M ? '<button type="button" class="m-x" aria-label="Close" onclick="document.getElementById(\'pay\').classList.remove(\'on\')">&times;</button>' : ''}
      <h2 id="payTitle">Buy a bundle</h2>
      <p class="hint" style="text-align:left;margin:0 0 8px">
        Enter the M-Pesa number to pay from. The code arrives by SMS.
      </p>
      <input id="payPhone" type="tel" inputmode="tel" placeholder="07xx xxx xxx"
             autocomplete="tel">
      <button type="button" id="payGo">Send M-Pesa request</button>
      <p class="hint" id="payNote"></p>
      <div class="code" id="payCode" style="display:none">
        Your code
        <b id="payCodeValue"></b>
        Type it above to get online.
      </div>
      <!-- Shown only if the in-place auto-submit below did not actually get
           the guest online within a few seconds — see the fallback timer in
           poll(). A fresh page load, not another form.submit() attempt: it
           reuses the exact same auto-login path the SMS's tap-to-connect
           link already relies on ($(...) tokens re-resolved fresh by
           RouterOS on that new request), rather than retrying whatever
           already failed once on this same page load. -->
      <button type="button" id="connectNow" style="display:none">Connect now</button>
    </div>
    <!--LOGIN-AFTER-->
    <!-- Support, before paying. A guest whose code will not work cannot buy
         their way to an answer, and the operator would rather hear it now than
         from somebody who gave up and left. -->
    <!--
      No longer gated on multiDevice. /hotspot/devices lists MACs seen on
      the network and lets the guest pick the TV off that list rather than
      typing a code onto it with a remote — useful for the very first
      device on any code, not only an extra one on a sharing-enabled code.
      The route itself still caps how many devices a code can carry (1
      without sharing, 3 with it), so this is safe to offer unconditionally;
      only once the guest already has a working code, which the page itself
      asks for, so nothing here needs to know it in advance.
    -->
    <p class="hint"><a href="${esc(apiBase)}/hotspot/devices${routerId ? `?router=${encodeURIComponent(routerId)}` : ''}" style="display:block;padding:12px;border:1px solid currentColor;border-radius:10px;font-weight:600;text-decoration:none;text-align:center">Add TV / console</a><span style="display:block;margin-top:6px">Pay for a TV or console package, or activate a TV voucher.</span></p>
    ${wallet ? `<p class="hint"><a href="${esc(apiBase)}/hotspot/wallet?${routerId ? `router=${encodeURIComponent(routerId)}&` : ''}mac=${macToken || esc(deviceMac ?? '')}" style="display:block;padding:12px;border:1px solid currentColor;border-radius:10px;font-weight:600;text-decoration:none;text-align:center">My wallet</a></p>` : ''}
    ${loyalty ? `<button type="button" class="chat-open" id="loyOpen">My loyalty points</button>
    <div class="chat" id="loyPanel">
      <div id="loyStep1">
        <p class="hint" style="margin:0 0 10px">Enter the phone number you paid with. We will text you a code.</p>
        <input id="loyPhone" type="tel" inputmode="tel" placeholder="Your phone number, e.g. 0712 345 678" autocomplete="tel" maxlength="20">
        <button type="button" id="loySend" style="margin-top:8px">Send me a code</button>
      </div>
      <div id="loyStep2" style="display:none">
        <p class="hint" style="margin:0 0 10px">Enter the 6-digit code we texted you.</p>
        <input id="loyOtp" type="text" inputmode="numeric" placeholder="6-digit code" autocomplete="one-time-code" maxlength="6">
        <button type="button" id="loyVerify" style="margin-top:8px">Check my points</button>
      </div>
      <div id="loyStep3" style="display:none">
        <p class="hint" style="margin:0 0 10px" id="loyPoints"></p>
        <div id="loyRewards" style="display:flex;flex-direction:column;gap:8px"></div>
      </div>
      <p class="hint" id="loyNote"></p>
    </div>` : ''}
    ${help}
    <!-- The old "Using a TV or set-top box?" link (a bigger-text version of
         this same code-entry form, for reading across a room) is gone —
         "Adding a TV or console?" above replaces it: pick the device, pick a
         bundle, pay, nothing to type on the TV at all, which is strictly
         better than a bigger font on a form the TV still could not fill in
         itself. tvMode/?tv=1 stays reachable directly for anyone who still
         wants it; nothing on this page links to it any more. -->
    <div class="foot"><span>${new Date().getFullYear()} © ${esc(company)}</span><span>Designed and developed by Vibelink</span></div>
  </div>

  <button type="button" class="sb-btn" id="chatOpen" aria-label="Talk to support" title="Talk to support"><svg width="30" height="30" viewBox="0 0 32 32" aria-hidden="true"><path d="M16 4.5c-6.9 0-12 4.6-12 10.4 0 3.2 1.6 6 4.2 7.9l-.9 4.4 4.6-2.5c1.3.4 2.7.6 4.1.6 6.9 0 12-4.6 12-10.4S22.9 4.5 16 4.5z" fill="#fff"/><path d="M11.2 16.6c1.2 1.6 2.9 2.4 4.8 2.4s3.6-.8 4.8-2.4" fill="none" stroke="#1b2129" stroke-width="2" stroke-linecap="round"/></svg><span class="sb-close">&times;</span></button>
  <div class="sb-panel" id="chat" role="dialog" aria-label="Talk to support">
    <div class="sb-head"><div class="sb-t"><b>Talk to support</b><span>${esc(company)}</span></div><button type="button" id="chatEnd" style="display:none">End chat</button><button type="button" class="sb-x" id="chatClose" aria-label="Close">&times;</button></div>
    ${waNumber ? `<div class="sb-tools"><a class="sb-wa" href="https://wa.me/${waNumber}?text=${encodeURIComponent('Hello ' + company + ', I need help with my internet.')}" target="_blank" rel="noopener"><svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="#fff"><path d="M12 2.2A9.8 9.8 0 0 0 3.6 17l-1.3 4.8 4.9-1.3A9.8 9.8 0 1 0 12 2.2zm0 17.9c-1.5 0-3-.4-4.2-1.2l-.3-.2-2.9.8.8-2.8-.2-.3A8.1 8.1 0 1 1 12 20.1zm4.5-6.1c-.2-.1-1.5-.7-1.7-.8-.2-.1-.4-.1-.6.1l-.8 1c-.1.2-.3.2-.5.1a6.7 6.7 0 0 1-3.3-2.9c-.3-.4.3-.4.7-1.4.1-.2 0-.3 0-.5l-.8-1.8c-.2-.5-.4-.4-.6-.4h-.5c-.2 0-.5.1-.7.3-.2.3-.9.9-.9 2.2s.9 2.5 1.1 2.7c.1.2 1.8 2.8 4.4 3.9 1.6.7 2.3.8 3.1.6.5-.1 1.5-.6 1.7-1.2.2-.6.2-1.1.2-1.2-.1-.1-.3-.2-.6-.3z"/></svg> WhatsApp us</a></div>` : ''}
    <div class="sb-body">
        <div id="chatForm">
          <p class="hint" style="margin:0 0 10px">Tell us who you are so support can follow up with you.</p>
          <input id="chatName" type="text" placeholder="Your name" autocomplete="name" maxlength="60">
          <input id="chatPhone" type="tel" inputmode="tel" placeholder="Your phone number, e.g. 0712 345 678" autocomplete="tel" maxlength="20" style="margin-top:8px">
          <button type="button" id="chatStart" style="margin-top:8px">Start chat</button>
        </div>
        <div id="chatBody" style="display:none">
          <div class="log" id="chatLog"></div>
          <div class="sb-send"><input id="chatText" type="text" placeholder="Type your message" autocomplete="off"><button type="button" id="chatSend">Send</button></div>
        </div>
      <p class="hint" id="chatNote"></p>
    </div>
  </div>

  <div class="popup-overlay" id="popupOverlay" style="display:none">
    <div class="popup" id="popup">
      <div class="icon" id="popupIcon"></div>
      <h3 id="popupTitle"></h3>
      <p id="popupBody"></p>
    </div>
  </div>

  ${adItems.length > 1 ? `<script>
  (function () {
    try {
      var box = document.getElementById('ads'); if (!box) return;
      var slides = box.querySelectorAll('.ad'), dots = box.querySelectorAll('.ad-dots i'), i = 0;
      function show(n) {
        for (var k = 0; k < slides.length; k++) {
          var on = k === n; slides[k].className = on ? 'ad on' : 'ad';
          if (dots[k]) dots[k].className = on ? 'on' : '';
          var v = slides[k].querySelector('video');
          if (v) { if (on) { v.preload = 'auto'; var p = v.play(); if (p && p.catch) p.catch(function () {}); } else { v.pause(); } }
        }
      }
      function next() { i = (i + 1) % slides.length; show(i); setTimeout(next, slides[i].getAttribute('data-kind') === 'video' ? 15000 : 7000); }
      setTimeout(next, slides[0].getAttribute('data-kind') === 'video' ? 15000 : 7000);
    } catch (e) {}
  })();
  </script>` : ''}
  <script>
  /**
   * Rebuilt as independent, self-contained sections rather than one script
   * that runs top to bottom — the exact shape of two bugs already found in
   * this file's own history (the unquoted $(if error) block, the TV/set-top
   * link). Either one worked by making some earlier line throw, which
   * silently skipped every addEventListener after it in the same function:
   * a JS error nobody sees (RouterOS serves this with no console attached),
   * on a page where "the button does nothing" and "a wall of buttons all
   * stopped working at once" look identical from the guest's side. Auto-
   * login, Buy, and Talk to support each run inside their own try/catch now,
   * so a failure in one can never prevent the others' listeners from
   * attaching — the actual guarantee this needs, not just this particular
   * bug fixed again.
   */

  // Absolute, not relative. The router serves this page from its own hotspot
  // DNS name (billing.spot), so a relative URL would post to the router
  // itself — which knows nothing about bundles. This host is in the walled
  // garden, so it is reachable before the guest has paid; that is the whole
  // point of putting it there.
  var API = ${JSON.stringify(apiBase)};
  // Which physical router served this page — set at Configure time (see
  // server.js's ?router= on the pushed login URL) so a sale can be
  // attributed to a site for reporting. Null for a page opened directly in
  // a browser, or one cached from before this existed; /hotspot/buy treats
  // it as optional either way.
  var ROUTER_ID = ${JSON.stringify(routerId)};
  // The router's own hotspot DNS name — see submitHotspotLogin below. Not
  // the tenant's real domain: this only resolves on the guest's own LAN,
  // straight to RouterOS's own login handler, in plain HTTP.
  var HOTSPOT_DNS = ${JSON.stringify(hotspotDns)};
  // The router's own LAN gateway IP — preferred over HOTSPOT_DNS above
  // whenever we have it, since a guest whose device sends every DNS lookup
  // to a public resolver instead of the router's own (Android's "Private
  // DNS" and similar) can never resolve HOTSPOT_DNS at all; an IP needs no
  // lookup. null only for a malformed/unreadable network setting.
  var HOTSPOT_GATEWAY = ${JSON.stringify(hotspotGateway)};
  // This phone's own address (filled in by the router), sent with a purchase so the paid voucher can sign this same phone in by itself.
  var DEVICE_MAC = ${JSON.stringify(macToken || deviceMac || '')};

  /**
   * A quiet inline note next to the pay button was easy to miss — a guest
   * who hands their phone to M-Pesa for the PIN prompt and comes back finds
   * text that already changed, nothing drawing the eye to it. This covers
   * the screen instead, for a moment, the way a real "payment successful"
   * confirmation should. kind picks the icon/color: "success" (green check)
   * "notice" (amber, session-ended), or "pending" (a spinner, no glyph —
   * dismissing on tap is disabled for it below, since it is describing work
   * still in flight, not something to wave away). Auto-hides after ms unless
   * ms is 0, in which case it waits for the tap anywhere to dismiss — used
   * for success, where the guest is about to be connected and dismissing
   * early would just hide useful status text. Shared by both sections below,
   * but defined at the top level and defensive on its own: a popup that
   * fails to show is not worth taking either section down over.
   */
  function popup(kind, title, body, ms) {
    try {
      var overlay = document.getElementById('popupOverlay');
      var box = document.getElementById('popup');
      box.className = 'popup ' + kind;
      document.getElementById('popupIcon').textContent = kind === 'success' ? '✓' : kind === 'pending' ? '' : '!';
      document.getElementById('popupTitle').textContent = title;
      document.getElementById('popupBody').textContent = body;
      overlay.style.display = 'flex';
      // A guest tapping away mid-payment to check something reads as "close
      // this, it is done" the same as it does for the other two kinds — for
      // pending specifically that would hide the only sign anything is
      // still happening, so this is the one kind that stays up regardless.
      overlay.onclick = kind === 'pending' ? null : function () { overlay.style.display = 'none'; };
      if (ms) setTimeout(function () { overlay.style.display = 'none'; }, ms);
    } catch (e) { /* a missing popup is not worth breaking whatever called it */ }
  }

  /**
   * $(link-login-only) only ever becomes a real URL when RouterOS itself
   * serves this exact markup — it substitutes the token as it hands the page
   * to a guest. The meta-refresh at the top of this page (routerRedirect)
   * fetches this same markup straight from us instead, specifically to
   * escape a broken WebView, and we are not RouterOS: the token reaches the
   * browser untouched, so a plain form.submit() posts to the literal string
   * "$(link-login-only)", resolved as a relative URL against this page — a
   * guest landed on billing.<domain>/hotspot/$(link-login-only), a 404/405
   * from our own Express app, instead of ever reaching the router.
   *
   * The visible "Connect" button's form submit routes through here too, not
   * just the background auto-login paths below — it used to call
   * form.submit() directly, so anyone who opened this page any way other
   * than RouterOS actually proxying the walled-garden fetch (a bookmark, a
   * shared link, the same broken-WebView case routerRedirect already works
   * around) hit exactly that dead POST on manual submit as well.
   *
   * The fallback goes straight to HOTSPOT_DNS — the router's own hotspot DNS
   * name (applyHotspotServer in routeros.js, "\${subdomain}.spot") — a real
   * plain-HTTP server RouterOS runs itself, reachable directly on the
   * guest's own LAN with no interception needed. A third-party host relying
   * on the walled-garden NAT rules to transparently redirect unauthenticated
   * traffic was tried first and abandoned: modern browsers opportunistically
   * retry plain HTTP as HTTPS, and RouterOS's HTTPS interception terminates
   * that with its own self-signed certificate, which throws a security
   * interstitial instead of ever reaching a login handler. Going directly to
   * the router's real HTTP server sidesteps that entirely.
   */
  function submitHotspotLoginPair(user, pass) {
    try {
      var form = document.getElementById('loginForm');
      if (String(form.getAttribute('action') || '').indexOf('\$(') === 0) {
        // RouterOS's own login handler only ever parses this from a POST
        // body — login-by is http-pap, not http-chap (routeros.js pins it,
        // so no challenge/hash dance is needed), but a GET with the same
        // fields in the query string still isn't a POST, and got no further
        // than window.location.href='http://...&username=...' did on its
        // own. A second, real <form> built and submitted here performs a
        // genuine top-level POST navigation to the router's own server,
        // exactly as if the guest had typed the code into a form whose
        // action already pointed there — no fetch/XHR involved, so no CORS
        // question ever comes up either.
        var dst = document.querySelector('input[name="dst"]').value;
        var f = document.createElement('form');
        f.method = 'post';
        f.action = 'http://' + (HOTSPOT_GATEWAY || HOTSPOT_DNS) + '/login';
        [['username', user], ['password', pass], ['dst', dst]].forEach(function (pair) {
          var input = document.createElement('input');
          input.type = 'hidden';
          input.name = pair[0];
          input.value = pair[1];
          f.appendChild(input);
        });
        document.body.appendChild(f);
        f.submit();
        return;
      }
      document.getElementById('username').value = user;
      document.getElementById('password').value = pass;
      form.submit();
    } catch (e) { /* nothing left to try but leave the code visible on screen */ }
  }

  // Every voucher's password is the same as its code (see the note by the
  // form above) — this is just the common case of the pair-submit above.
  function submitHotspotLogin(code) { submitHotspotLoginPair(code, code); }

  /**
   * Reads whichever fields are actually visible right now (userPassToggle
   * below swaps which div is shown) rather than assuming code mode — a
   * guest who switched to username/password and then hit Enter must not
   * silently submit the empty code field underneath it.
   */
  function handleLoginSubmit() {
    var userPassOn = document.getElementById('userPassMode').style.display !== 'none';
    if (userPassOn) {
      var u = document.getElementById('upUser').value.trim();
      var p = document.getElementById('upPass').value.trim();
      if (!u || !p) return;
      submitHotspotLoginPair(u, p);
    } else {
      var code = document.getElementById('username').value.trim();
      if (!code) return;
      // The wrong thing is often typed into this box: a phone number, or the M-Pesa receipt code from the payment SMS. Say so, or
      // (for the receipt) go and find the voucher, instead of letting the router answer a bare "invalid username or password".
      var hint = document.getElementById('codeHint');
      var plain = code.split(' ').join('');
      // A whole M-Pesa confirmation pasted in (the code is the first word, then "Confirmed"): take the code out of it.
      var firstWord = code.split(' ')[0];
      if (code.indexOf('Confirmed') !== -1 && /^[A-Za-z0-9]{10}$/.test(firstWord)) { plain = firstWord; }
      if (/^([+]?254|0)[17][0-9]{8}$/.test(plain)) {
        if (hint) hint.textContent = 'That is a phone number, not a voucher code. Type the code from your voucher, or tap "Paid with M-Pesa? Sign in with your phone number" below.';
        return;
      }
      if (/^[A-Za-z][A-Za-z0-9]{9}$/.test(plain) && /[0-9]/.test(plain)) {
        if (hint) hint.textContent = 'That looks like an M-Pesa code. Looking up your voucher...';
        fetch(API + '/hotspot/voucher-by-mpesa?code=' + encodeURIComponent(plain.toUpperCase()))
          .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
          .then(function (res) {
            if (res.ok && res.d && res.d.code) { if (hint) hint.textContent = 'Found it, connecting...'; submitHotspotLogin(res.d.code); }
            else { if (hint) hint.textContent = ''; submitHotspotLogin(code); }
          })
          .catch(function () { if (hint) hint.textContent = ''; submitHotspotLogin(code); });
        return;
      }
      if (hint) hint.textContent = '';
      submitHotspotLogin(code);
    }
  }

  /**
   * Recognise a device that already paid, without depending on the router's
   * own add-mac-cookie table — that one lives in RAM and is exactly what a
   * power outage wipes, which is the whole reason a customer who is still
   * well within their paid time lands back on this page instead of being
   * waved straight through. Skipped after a just-failed attempt
   * ($(if error)), so a wrong code cannot loop into auto-resubmitting
   * itself forever.
   */
  try {
    var mac = ${JSON.stringify(macToken)};
    var hadError = ${JSON.stringify(hadErrorToken)} === 'yes';
    if (hadError) {
      // A wrong code: keep the router's message on screen until the guest taps it away, not just as a line near the top that is easy to miss.
      var shownErr = document.querySelector('.err');
      popup('notice', 'That did not work', (shownErr && shownErr.textContent.trim()) || 'Check the code and try again.', 0);
    }
    // The SMS a guest gets on payment carries the code as text and as a tap
    // link to this page with ?code=... attached — for someone who would
    // rather tap than type it back in on a small keyboard. Takes priority
    // over the MAC lookup below: it names an exact voucher, nothing to look
    // up first.
    var prefillCode = ${JSON.stringify(prefillCode ?? '')};
    if (prefillCode && !hadError) {
      submitHotspotLogin(prefillCode);
    } else if (mac && mac.indexOf('\$') !== 0 && !hadError) {
      // The server now signs this device in itself (it no longer hands the code back); the page below then notices and says so.
      fetch(API + '/hotspot/voucher-for-mac?mac=' + encodeURIComponent(mac) + (ROUTER_ID ? '&router=' + encodeURIComponent(ROUTER_ID) : ''))
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (d && d.code) submitHotspotLogin(d.code);   // an older server that still answers with the code
        })
        .catch(function () { /* stay on the manual form — nothing to recover from here */ });
    }
  } catch (e) { /* falls back to the plain sign-in form, already on screen */ }

  // ── buy a bundle ───────────────────────────────────────────────────
  try {
    var pay = document.getElementById('pay');
    var payTitle = document.getElementById('payTitle');
    var payPhone = document.getElementById('payPhone');
    var payGo = document.getElementById('payGo');
    var payNote = document.getElementById('payNote');
    var payCode = document.getElementById('payCode');
    var payCodeValue = document.getElementById('payCodeValue');
    var pickedPlanId = null;
    var payPollTimer = null;

    document.querySelectorAll('.buy').forEach(function (b) {
      b.addEventListener('click', function () {
        pickedPlanId = b.getAttribute('data-plan');
        // The preview's bundles are illustrations and carry no id. Saying so
        // beats a button that swallows the click and looks broken.
        if (!pickedPlanId) {
          pay.classList.add('on');
          payTitle.textContent = b.getAttribute('data-title');
          payNote.textContent = 'This is an example bundle. On your own subdomain this sends the M-Pesa prompt.';
          payPhone.style.display = 'none';
          payGo.style.display = 'none';
          return;
        }
        payPhone.style.display = '';
        payGo.style.display = '';
        payTitle.textContent = 'Buy ' + b.getAttribute('data-title');
        pay.classList.add('on');
        payNote.textContent = '';
        payCode.style.display = 'none';
        payPhone.focus();
      });
    });

    /**
     * Nothing watched a voucher after it was shown as paid — a guest who kept
     * this tab open just quietly lost internet with no explanation once time
     * ran out, and had to work out on their own that reloading would get them
     * back to a sign-in form. This polls the same status this page's own
     * server-side sweep updates on every read, and the instant it sees
     * anything other than in_use, shows a plain "your time has ended" notice
     * and then sends them to a fresh copy of the sign-in page — RouterOS
     * itself has already stopped treating them as authenticated by then, so
     * that fresh load is what actually puts the sign-in form back in front
     * of them, same as a reload would, just with an explicit reason shown
     * first instead of the page just silently changing under them.
     */
    function watchVoucher(code) {
      var watchTimer = setInterval(function () {
        fetch(API + '/hotspot/voucher-status?code=' + encodeURIComponent(code))
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (d.status && d.status !== 'in_use') {
              clearInterval(watchTimer);
              popup('notice', 'Your time has ended', 'Taking you back to sign in…', 0);
              setTimeout(function () { window.location.href = API + '/hotspot/login.html'; }, 1800);
            }
          })
          .catch(function () { /* keep watching; a dropped check is not expiry */ });
      }, 30000);
    }

    function pollPayment(checkoutId) {
      fetch(API + '/hotspot/buy/' + encodeURIComponent(checkoutId))
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (d.code) {
            clearInterval(payPollTimer);
            payNote.textContent = 'Paid. Connecting…';
            payCodeValue.textContent = d.code;
            payCode.style.display = 'block';
            document.getElementById('username').value = d.code;
            watchVoucher(d.code);
            // 0 = stays up until tapped, not timed out — this is the moment
            // that matters most on the whole page, and the guest is about
            // to be sent through the auto-connect below regardless.
            popup('success', 'Payment successful', 'Your code is ' + d.code + '. Connecting you now…', 0);
            // form.submit() does not fire the 'submit' event, so the form's
            // own onsubmit — which copies the code into the hidden password
            // field — never runs: submitting with the password still empty
            // sends the router a login RouterOS silently rejects the same
            // way a wrong password would. Doing that copy here, the same as
            // onsubmit does, before calling submit() avoids depending on an
            // event .submit() never dispatches.
            setTimeout(function () { submitHotspotLogin(d.code); }, 1200);
            /**
             * A successful hotspot login navigates the guest away from this
             * page entirely — RouterOS redirects to dst the instant it
             * accepts the credentials. So if this script is still running
             * several seconds later, the submit above did not actually get
             * them online, whatever the reason (a $(...) token RouterOS
             * resolved differently for this request than for the original
             * page load, a slow router, anything). Rather than leave a paid
             * guest staring at a page that looks stuck, a fresh load of this
             * same page with the code attached goes through the exact path
             * the SMS's own tap-to-connect link already uses successfully —
             * new request, tokens resolved fresh, same auto-login above.
             */
            setTimeout(function () {
              var btn = document.getElementById('connectNow');
              btn.style.display = 'block';
              btn.addEventListener('click', function () {
                window.location.href = API + '/hotspot/login.html?code=' + encodeURIComponent(d.code);
              });
            }, 2500);
            return;
          }
          if (d.status === 'failed' || d.status === 'cancelled' || d.status === 'timeout') {
            clearInterval(payPollTimer);
            payGo.disabled = false;
            var failMsg = d.detail || 'The payment did not go through.';
            payNote.textContent = failMsg;
            // The pending spinner was the only thing on screen while this was
            // in flight — leaving it up after a failure reads as still
            // waiting on a payment that has already died.
            document.getElementById('popupOverlay').style.display = 'none';
            popup('notice', 'Payment did not go through', failMsg, 12000);
          }
        })
        .catch(function () { /* keep polling; a dropped request is not a failure */ });
    }

    payGo.addEventListener('click', function () {
      if (!pickedPlanId) return;
      payGo.disabled = true;
      payNote.textContent = 'Sending…';
      popup('pending', 'Sending request…', 'Asking Safaricom to prompt your phone.', 0);
      fetch(API + '/hotspot/buy', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ planId: pickedPlanId, phone: payPhone.value, routerId: ROUTER_ID, mac: (DEVICE_MAC && DEVICE_MAC.indexOf('$') !== 0) ? DEVICE_MAC : '' }),
      })
        .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
        .then(function (res) {
          payGo.disabled = false;
          if (!res.ok) {
            var msg = res.d.error || 'Could not start the payment.';
            payNote.textContent = msg;
            document.getElementById('popupOverlay').style.display = 'none';
            popup('notice', 'Could not start payment', msg, 12000);
            return;
          }
          if (res.d.redirectUrl) {
            payNote.textContent = '';
            var link = document.createElement('a');
            link.href = res.d.redirectUrl; link.target = '_blank'; link.rel = 'noopener';
            link.textContent = 'Tap here to approve the payment';
            payNote.appendChild(link);
            popup('pending', 'Approve the payment', 'Tap the link under the button to approve it.', 0);
          } else if (res.d.note) {
            payNote.textContent = res.d.note + '.';
            popup('pending', 'Check your phone', res.d.note + '.', 0);
          } else {
            payNote.textContent = 'Check your phone and enter your M-Pesa PIN.';
            popup('pending', 'Check your phone', 'Enter your M-Pesa PIN to finish paying.', 0);
          }
          clearInterval(payPollTimer);
          payPollTimer = setInterval(function () { pollPayment(res.d.checkoutId); }, 3000);
        })
        .catch(function () {
          payGo.disabled = false;
          payNote.textContent = 'Could not reach the billing system from here.';
        });
    });
  } catch (e) { /* Buy stays unresponsive; Talk to support below is unaffected */ }

  // ── loyalty points ─────────────────────────────────────────────────
  try {
    var loyOpen = document.getElementById('loyOpen');
    if (loyOpen) {
      var loyPanel = document.getElementById('loyPanel');
      var loyNote = document.getElementById('loyNote');
      var loyPhoneVal = '', loyToken = '';
      var loyPost = function (path, body) {
        return fetch(API + '/hotspot/loyalty/' + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }).then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); });
      };
      var loyShow = function (n) {
        ['loyStep1', 'loyStep2', 'loyStep3'].forEach(function (id, i) {
          document.getElementById(id).style.display = (i + 1 === n) ? 'block' : 'none';
        });
      };
      loyOpen.addEventListener('click', function () { loyPanel.classList.toggle('on'); });

      document.getElementById('loySend').addEventListener('click', function () {
        loyPhoneVal = document.getElementById('loyPhone').value.trim();
        var digits = loyPhoneVal.replace(/[^0-9]/g, '');
        if (digits.length < 9 || digits.length > 13) { loyNote.textContent = 'Please enter a valid phone number.'; return; }
        loyNote.textContent = 'Sending…';
        loyPost('otp', { phone: loyPhoneVal }).then(function (res) {
          if (!res.ok) { loyNote.textContent = (res.d && res.d.error) || 'Could not send the code.'; return; }
          loyNote.textContent = (res.d && res.d.message) || 'If that number has points, a code is on its way.';
          loyShow(2);
        }).catch(function () { loyNote.textContent = 'Could not reach the server. Try again.'; });
      });

      document.getElementById('loyVerify').addEventListener('click', function () {
        var otp = document.getElementById('loyOtp').value.trim();
        if (otp.length < 6) { loyNote.textContent = 'Enter the 6-digit code.'; return; }
        loyNote.textContent = 'Checking…';
        loyPost('verify', { phone: loyPhoneVal, otp: otp }).then(function (res) {
          if (!res.ok) { loyNote.textContent = (res.d && res.d.error) || 'That code is not right.'; return; }
          loyToken = res.d.token;
          loyShow(3);
          loyNote.textContent = '';
          renderLoyRewards(res.d.points, res.d.rewards || []);
        }).catch(function () { loyNote.textContent = 'Could not reach the server. Try again.'; });
      });

      var renderLoyRewards = function (points, rewards) {
        document.getElementById('loyPoints').textContent = 'You have ' + points + ' loyalty point' + (points === 1 ? '' : 's') + '.';
        var box = document.getElementById('loyRewards');
        box.textContent = '';
        if (!rewards.length) { box.textContent = 'There are no rewards to redeem yet.'; return; }
        rewards.forEach(function (rw) {
          var row = document.createElement('div');
          row.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:10px';
          var label = document.createElement('span');
          label.textContent = 'Free ' + rw.title + ' — ' + rw.points_cost + ' points';
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.textContent = 'Redeem';
          btn.style.width = 'auto';
          btn.disabled = rw.points_cost > points;
          btn.addEventListener('click', function () {
            btn.disabled = true;
            loyNote.textContent = 'Getting your code…';
            loyPost('redeem', { token: loyToken, rewardId: rw.id }).then(function (res) {
              if (!res.ok) { loyNote.textContent = (res.d && res.d.error) || 'Could not redeem.'; btn.disabled = false; return; }
              loyNote.textContent = 'Your code is ' + res.d.code + ' — connecting…';
              document.getElementById('loyPoints').textContent = 'Points left: ' + res.d.remaining + '.';
              submitHotspotLogin(res.d.code);
            }).catch(function () { loyNote.textContent = 'Could not reach the server. Try again.'; btn.disabled = false; });
          });
          row.appendChild(label);
          row.appendChild(btn);
          box.appendChild(row);
        });
      };
    }
  } catch (e) { /* the points panel stays unresponsive; the rest of the page is unaffected */ }

  // ── talk to support ────────────────────────────────────────────────
  try {
    var chatPanel = document.getElementById('chat');
    var chatLog = document.getElementById('chatLog');
    var chatText = document.getElementById('chatText');
    var chatNote = document.getElementById('chatNote');
    var chatId = null, chatToken = null, chatLastId = 0, chatPollTimer = null;

    function appendMessage(sender, body) {
      var el = document.createElement('div');
      el.className = 'msg ' + (sender === 'staff' ? 'them' : 'me');
      el.textContent = body;
      chatLog.appendChild(el);
      chatLog.scrollTop = chatLog.scrollHeight;
    }

    function pollChat() {
      if (!chatId) return;
      fetch(API + '/chat/' + chatId + '?token=' + encodeURIComponent(chatToken) + '&since=' + chatLastId)
        .then(function (r) { return r.json(); })
        .then(function (d) {
          (d.messages || []).forEach(function (m) {
            chatLastId = m.id;
            // Only the other side: our own were shown the moment they were sent.
            if (m.sender === 'staff' || m.sender === 'bot') appendMessage('staff', m.body);
          });
          if (d.status === 'closed') {
            clearInterval(chatPollTimer);
            chatEndBtn.style.display = 'none';
            chatNote.textContent = 'Support closed this conversation.';
          }
        })
        .catch(function () { /* a dropped poll is not the end of the chat */ });
    }

    var chatOpenBtn = document.getElementById('chatOpen');
    var chatEndBtn = document.getElementById('chatEnd');
    function setChatOpen(on) {
      chatPanel.classList.toggle('on', on);
      chatOpenBtn.classList.toggle('open', on);
    }
    chatOpenBtn.addEventListener('click', function () { setChatOpen(!chatPanel.classList.contains('on')); });
    document.getElementById('chatClose').addEventListener('click', function () { setChatOpen(false); });
    // End the conversation: support sees it ended, and the form comes back for a new one.
    chatEndBtn.addEventListener('click', function () {
      if (!chatId || !window.confirm('End this chat?')) return;
      var id = chatId, tok = chatToken;
      clearInterval(chatPollTimer);
      chatId = null; chatToken = null; chatLastId = 0;
      chatLog.innerHTML = '';
      chatEndBtn.style.display = 'none';
      document.getElementById('chatBody').style.display = 'none';
      document.getElementById('chatForm').style.display = 'block';
      chatNote.textContent = 'Chat ended. You can start a new one any time.';
      fetch(API + '/chat/' + id + '/end', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: tok }) })
        .catch(function () { /* support closes it by hand if this never arrives */ });
    });

    // The visitor says who they are first, so support has a name and a number to follow up on.
    document.getElementById('chatStart').addEventListener('click', function () {
      if (chatId) return;
      var name = document.getElementById('chatName').value.trim();
      var phone = document.getElementById('chatPhone').value.trim();
      var digits = phone.replace(/[^0-9]/g, '');
      if (name.length < 2) { chatNote.textContent = 'Please enter your name.'; return; }
      if (digits.length < 9 || digits.length > 13) { chatNote.textContent = 'Please enter a valid phone number.'; return; }
      chatNote.textContent = 'Connecting…';
      fetch(API + '/chat/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: name, phone: phone, mac: (DEVICE_MAC && DEVICE_MAC.indexOf('$') !== 0) ? DEVICE_MAC : '', routerId: ROUTER_ID }),
      })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (!d.chatId) { chatNote.textContent = d.error || 'Support is not available.'; return; }
          chatId = d.chatId; chatToken = d.token;
          document.getElementById('chatForm').style.display = 'none';
          document.getElementById('chatBody').style.display = 'block';
          chatNote.textContent = 'Someone will reply here.';
          chatEndBtn.style.display = '';
          chatPollTimer = setInterval(pollChat, 3000);
        })
        .catch(function () { chatNote.textContent = 'Could not reach support from here.'; });
    });

    function sendChat() {
      var body = chatText.value.trim();
      if (!body || !chatId) return;
      chatText.value = '';
      appendMessage('visitor', body);
      fetch(API + '/chat/' + chatId + '/message', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: chatToken, body: body }),
      }).catch(function () { chatNote.textContent = 'That message did not send.'; });
    }
    document.getElementById('chatSend').addEventListener('click', sendChat);
    chatText.addEventListener('keydown', function (e) { if (e.key === 'Enter') sendChat(); });
  } catch (e) { /* Talk to support stays unresponsive; Buy above is unaffected */ }

  /**
   * The two login-page fallbacks: swap to a username/password pair for
   * credentials that were actually issued as a distinct pair rather than a
   * single code, and recover a voucher from the M-Pesa transaction code
   * alone when the SMS carrying it never arrived. Own try/catch so a
   * failure in either leaves the ordinary code field (and Buy/Talk to
   * support above) fully working.
   */
  try {
    var codeModeEl = document.getElementById('codeMode');
    var userPassModeEl = document.getElementById('userPassMode');
    var userPassToggleBtn = document.getElementById('userPassToggle');
    // (the toggle itself is toggleUserPass(), defined beside the link)

    var mpesaBox = document.getElementById('mpesaBox');
    var mpesaNote = document.getElementById('mpesaNote');
    document.getElementById('mpesaOpen').addEventListener('click', function () {
      mpesaBox.classList.toggle('on');
    });
    document.getElementById('mpesaGo').addEventListener('click', function () {
      var code = document.getElementById('mpesaCode').value.trim();
      if (!code) { mpesaNote.textContent = 'Type the M-Pesa transaction code from your confirmation SMS.'; return; }
      mpesaNote.textContent = 'Looking…';
      fetch(API + '/hotspot/voucher-by-mpesa?code=' + encodeURIComponent(code))
        .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
        .then(function (res) {
          if (!res.ok || !res.d.code) {
            mpesaNote.textContent = (res.d && res.d.error) || 'No payment found for that code.';
            return;
          }
          mpesaNote.textContent = 'Found it — connecting…';
          submitHotspotLogin(res.d.code);
        })
        .catch(function () { mpesaNote.textContent = 'Could not reach the server. Try again.'; });
    });

    // Sign in with the phone number that paid: text a code to it, then use the bundle it bought.
    var phoneBox = document.getElementById('phoneBox');
    var phoneNote = document.getElementById('phoneNote');
    function phonePost(path, body) {
      return fetch(API + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
        .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); });
    }
    document.getElementById('phoneOpen').addEventListener('click', function () { phoneBox.classList.toggle('on'); });
    document.getElementById('phoneSend').addEventListener('click', function () {
      var phone = document.getElementById('phoneNumber').value.trim();
      if (!phone) { phoneNote.textContent = 'Type the phone number you paid with.'; return; }
      phoneNote.textContent = 'Sending…';
      phonePost('/hotspot/phone-login/otp', { phone: phone })
        .then(function (res) {
          if (!res.ok) { phoneNote.textContent = (res.d && res.d.error) || 'Could not send a code.'; return; }
          phoneNote.textContent = (res.d && res.d.message) || 'If that number has a bundle running, a code has been sent to it.';
          document.getElementById('phoneStep2').style.display = 'block';
        })
        .catch(function () { phoneNote.textContent = 'Could not reach the server. Try again.'; });
    });
    document.getElementById('phoneVerify').addEventListener('click', function () {
      var phone = document.getElementById('phoneNumber').value.trim();
      var otp = document.getElementById('phoneOtp').value.trim();
      if (!otp) { phoneNote.textContent = 'Type the 6-digit code from the SMS.'; return; }
      phoneNote.textContent = 'Checking…';
      phonePost('/hotspot/phone-login/verify', { phone: phone, otp: otp })
        .then(function (res) {
          if (!res.ok || !res.d.code) { phoneNote.textContent = (res.d && res.d.error) || 'That did not work.'; return; }
          phoneNote.textContent = 'Signed in — connecting…';
          submitHotspotLogin(res.d.code);
        })
        .catch(function () { phoneNote.textContent = 'Could not reach the server. Try again.'; });
    });
  } catch (e) { /* toggle/recovery stay unresponsive; the voucher-code field above still works */ }

  // A guest can be signed in by their device a moment after this page loaded (the phone dropped and rejoined), and the page they
  // are looking at would still show the price list, which reads as "pay again". While the page is open, ask the router whether this
  // phone is signed in now and, if so, say so. Only for the copy served by the router itself (plain http); it never touches the
  // login form, and it stops after 20 minutes.
  (function watchConnected() {
    if (location.protocol !== 'http:') return;
    var stop = false;
    var started = Date.now();
    function connected() {
      if (stop) return;
      stop = true;
      var card = document.querySelector('.card');
      if (!card) return;
      var dst = '';
      try { dst = document.querySelector('input[name="dst"]').value; } catch (e) { dst = ''; }
      if (dst.indexOf('http') !== 0) dst = '';
      card.innerHTML = '<h1>You are connected</h1><p class="sub">Your internet is on. You can close this page and carry on.</p>'
        + (dst ? '<a href="' + dst + '"><button type="button">Continue</button></a>' : '');
    }
    function check() {
      if (stop || document.hidden) return;
      if (Date.now() - started > 20 * 60 * 1000) { stop = true; return; }
      fetch('/status?t=' + Date.now(), { cache: 'no-store' })
        .then(function (r) { return r.text().then(function (t) { return { ok: r.ok, u: r.url, t: t }; }); })
        .then(function (x) {
          var low = x.t.toLowerCase();
          // the router's status page, not our login page and not an error page
          if (x.ok && x.t.indexOf('id="loginForm"') === -1 && x.u.indexOf('/login') === -1 && (low.indexOf('uptime') !== -1 || low.indexOf('log off') !== -1 || low.indexOf('logout') !== -1)) connected();
        })
        .catch(function () { /* the router could not be asked; try again next time */ });
    }
    setTimeout(function () { setInterval(check, 4000); }, 3000);
  })();

  // "I already have an active bundle": ask the system whether this phone already has a running voucher and, if so, sign it in with
  // that voucher, no typing. Works on the router's copy of the page, which knows the phone's address.
  (function reconnectButton() {
    var btn = document.getElementById('reconnectBtn');
    if (!btn) return;
    btn.addEventListener('click', function () {
      var note = document.getElementById('reconnectNote');
      var mac = (typeof DEVICE_MAC !== 'undefined') ? DEVICE_MAC : '';
      if (!mac || mac.indexOf('$') === 0) { note.textContent = 'Open this page from the Wi-Fi login screen, then try again.'; return; }
      btn.disabled = true;
      note.textContent = 'Looking for your active bundle...';
      fetch(API + '/hotspot/voucher-for-mac?mac=' + encodeURIComponent(mac) + (ROUTER_ID ? '&router=' + encodeURIComponent(ROUTER_ID) : ''))
        .then(function (r) { return r.json(); })
        .then(function (d) {
          btn.disabled = false;
          if (d && d.connected) { note.textContent = 'Found your bundle. You are being connected...'; }
          else if (d && d.code) { note.textContent = 'Found it, connecting...'; submitHotspotLogin(d.code); }
          else note.textContent = 'No active bundle found for this phone. Type your voucher code, use your M-Pesa code, or buy a bundle below.';
        })
        .catch(function () { btn.disabled = false; note.textContent = 'Could not reach the server. Try again.'; });
    });
  })();
  </script>
</body>
</html>`;
}

/**
 * "Adding a TV or console?" — reached from an already-connected phone, for a
 * TV or console that has some browser but no way to type a 6-digit code onto
 * a screen with a remote.
 *
 * Pick the device, pick a bundle, pay — nothing is typed onto the TV at any
 * point, because the device is bound on its router the instant the payment
 * applies (see apply.js's bindDeviceOnRouter), the same ip-binding/queue
 * mechanism the old "already bought a code" flow used, just reached without
 * ever needing a code to exist first. See /hotspot/tv-options and
 * /hotspot/tv-buy in server.js.
 *
 * A second, collapsed section still covers the older case — a code already
 * bought, on a multi-device plan, adding one more device to it — since that
 * is a different transaction (no new payment) and /hotspot/nearby-devices
 * still exists for exactly that.
 *
 * Served directly to the guest's own already-online browser, not fetched
 * and cached by the router the way the login page is, so none of RouterOS's
 * $(...) substitution applies here.
 */
export function devicesPage({ company = 'WiFi', apiBase = '', routerId = null, currency = 'KES' }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Add a device — ${esc(company)}</title>
${apiBase ? `<link rel="icon" href="${esc(apiBase)}/api/public/favicon">` : ''}
<style>
  :root { --ink:#161a17; --muted:#8a9186; --line:rgba(128,128,128,.25); --green:#0f7a5f; --bg:#f5f6f3; --card:#fff; }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; background:var(--bg); color:var(--ink); padding:20px;
         font:13.5px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
  .card { max-width:440px; margin:0 auto 10px; background:var(--card); border:1px solid var(--line);
          border-radius:14px; padding:22px; }
  h1 { margin:0 0 3px; font-size:18px; }
  h2 { margin:0 0 4px; font-size:15px; }
  .sub { margin:0 0 10px; color:var(--muted); font-size:13px; }
  input { width:100%; padding:8px 10px; font-size:16px; border:1px solid var(--line);
          border-radius:9px; background:#fafbf9; color:#161a17; }
  button { width:100%; margin-top:8px; padding:10px; font-size:14.5px; font-weight:600;
           color:#fff; background:var(--green); border:0; border-radius:9px; cursor:pointer; }
  button:disabled { opacity:.6; cursor:default; }
  .device, .plan { display:flex; justify-content:space-between; align-items:center; gap:12px;
            padding:8px 9px; border:1px solid var(--line); border-radius:10px; margin-top:6px; cursor:pointer; }
  .device.on, .plan.on { border-color:var(--green); background:#eef7f1; }
  .device-name, .plan-name { font-weight:600; font-size:14.5px; }
  .device-meta, .plan-meta { color:var(--muted); font-size:13px; }
  .plan-price { font-weight:700; color:var(--green); font-size:14.5px; white-space:nowrap; }
  .label { margin:10px 0 0; font-size:12px; font-weight:600; color:var(--muted); }
  .hint { margin:6px 0 0; font-size:12.5px; color:var(--muted); text-align:center; }
  .err { margin:10px 0 0; padding:9px 11px; border-radius:8px; font-size:14px;
         color:#8a2d16; background:#fdece5; border:1px solid #f3c7b6; }
  .toggle { text-align:center; font-size:15px; color:var(--muted); }
  .toggle a { display:inline-block; padding:8px 4px; color:var(--green); font-size:16px; font-weight:700; text-decoration:underline; }
  .add { width:auto; margin-top:0; padding:8px 14px; font-size:13.5px; }
  /* Same popup as the sign-in page — see its stylesheet for why this
     replaces a quiet inline note for a moment that matters this much. */
  .popup-overlay { position:fixed; inset:0; background:rgba(15,20,17,.5);
                    display:flex; align-items:center; justify-content:center;
                    padding:20px; z-index:50; }
  .popup { width:100%; max-width:360px; background:var(--card); border-radius:14px;
           padding:26px 22px; text-align:center; box-shadow:0 20px 50px rgba(0,0,0,.25); }
  .popup .icon { width:52px; height:52px; margin:0 auto 12px; border-radius:50%;
                 display:flex; align-items:center; justify-content:center; font-size:26px; }
  .popup.success .icon { background:#e8f3ee; color:var(--green); }
  .popup h3 { margin:0 0 6px; font-size:18px; }
  .popup p { margin:0; color:var(--muted); font-size:14.5px; }
</style>
</head>
<body>
  <div class="card">
    <h1>Add a device</h1>
    <p class="sub">Pick your TV or console, choose a TV package, and pay — nothing to type on it.</p>
    <div id="loading" class="hint">Looking for devices on this network…</div>
    <div id="err0"></div>
    <div id="buyForm" style="display:none">
      <p class="label" id="deviceLabel">Which device is it?</p>
      <input id="deviceFilter" type="text" placeholder="Type a name or part of the MAC to filter…" autocomplete="off" style="display:none">
      <div id="devices"></div>
      <p class="label" id="planLabel">Choose a bundle</p>
      <div id="plans"></div>
      <p class="label">Name this device <span style="font-weight:400">(optional)</span></p>
      <input id="deviceName" type="text" placeholder="e.g. Living room TV" maxlength="60" autocomplete="off">
      <p class="label">Your phone number (M-Pesa)</p>
      <input id="phone" type="tel" inputmode="tel" placeholder="07xx xxx xxx" autocomplete="tel">
      <button id="pay">Pay with M-Pesa</button>
      <p class="hint" id="payNote"></p>
    </div>
  </div>

  <div class="card toggle" id="oldFlow">
    <a href="#" id="haveCode">Have a voucher code? Activate it on your TV or console</a>
  </div>

  <div class="card" id="step1" style="display:none">
    <h2>Activate a voucher on a device</h2>
    <p class="sub">Enter a voucher code (or an access code and its password), then pick the TV or console from the list.</p>
    <input id="code" placeholder="Voucher code, or access code username" autocomplete="off">
    <input id="codePass" type="text" placeholder="Password (only for an access code)" autocomplete="off" style="margin-top:8px">
    <button id="find">Find devices</button>
    <div id="err1"></div>
    <input id="oldDeviceFilter" type="text" placeholder="Type a name or part of the MAC to filter…" autocomplete="off" style="display:none">
    <div id="list" style="display:none"></div>
  </div>

  <div class="popup-overlay" id="popupOverlay" style="display:none">
    <div class="popup success" id="popup">
      <div class="icon">✓</div>
      <h3 id="popupTitle"></h3>
      <p id="popupBody"></p>
    </div>
  </div>

  <script>
  (function () {
    var API = ${JSON.stringify(apiBase)};
    // Carried straight through to /hotspot/tv-options and /hotspot/tv-buy —
    // see that route's own comment for why this is what keeps a guest at one
    // site from ever seeing another site's devices.
    var ROUTER_ID = ${JSON.stringify(routerId)};
    var devices = [], plans = [];
    var pickedDevice = null, pickedPlan = null;

    // Device vendor/hostname come off the router's own ARP/lease table, and
    // a hostname is whatever the device itself announced when it joined —
    // guest-controlled, not tenant-controlled, unlike a plan title. Escaped
    // before going into innerHTML so a device cannot inject markup by
    // setting its own hostname to something like "<img onerror=...>".
    // Same popup as the sign-in page — see its script for why this replaces
    // a quiet inline note for the one moment on this page that matters most.
    function popup(title, body) {
      document.getElementById('popupTitle').textContent = title;
      document.getElementById('popupBody').textContent = body;
      var overlay = document.getElementById('popupOverlay');
      overlay.style.display = 'flex';
      overlay.onclick = function () { overlay.style.display = 'none'; };
    }

    function esc(s) {
      return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
      });
    }

    fetch(API + '/hotspot/tv-options' + (ROUTER_ID ? '?router=' + encodeURIComponent(ROUTER_ID) : ''))
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (res) {
        document.getElementById('loading').style.display = 'none';
        if (!res.ok) { document.getElementById('err0').innerHTML = '<p class="err">' + (res.d.error || 'Could not reach the billing system.') + '</p>'; return; }
        devices = res.d.devices || [];
        plans = res.d.plans || [];
        if (!devices.length) {
          document.getElementById('err0').innerHTML = '<p class="hint">No devices seen on this network yet — make sure the TV is connected to the WiFi first, then reload this page.</p>';
          return;
        }
        if (!plans.length) {
          document.getElementById('err0').innerHTML = '<p class="hint">No bundles are on sale right now.</p>';
          return;
        }
        renderDevices();
        renderPlans();
        document.getElementById('buyForm').style.display = 'block';
      })
      .catch(function () {
        document.getElementById('loading').style.display = 'none';
        document.getElementById('err0').innerHTML = '<p class="err">Could not reach the billing system from here.</p>';
      });

    // Above a handful of devices, a busy site's guest list gets long enough
    // that scrolling past a dozen "Unknown device" rows to find one TV is
    // its own kind of hard-to-use — a filter the guest can type into (a
    // vendor name, or the last few digits of the MAC printed on the box)
    // beats scanning silently. Hidden below that count: an extra input on
    // a two- or three-device list only gets in the way.
    // The list arrives closest-first (the server pings each device). Until someone searches only
    // the nearest few are shown: on a busy site the other dozens are not theirs, and scrolling past
    // them is what made this hard. Everything stays searchable. Once a device is picked the rest
    // are hidden, with a way back.
    var TOP = 5;
    var locked = null;
    function deviceName(d) { return esc(d.knownLabel || d.vendor || d.hostname || 'Unknown device'); }
    function deviceMeta(d) { return esc([d.hostname && d.vendor ? d.hostname : null, d.address].filter(Boolean).join(' · ')) || esc(d.mac); }

    function renderDevices(filter) {
      var q = (filter || '').trim().toLowerCase();
      var filterBox = document.getElementById('deviceFilter');
      var el = document.getElementById('devices');

      if (locked !== null && devices[locked]) {
        var d0 = devices[locked];
        filterBox.style.display = 'none';
        el.innerHTML = '<div class="device on"><div><div class="device-name">' + deviceName(d0) + '</div>' +
          '<div class="device-meta">' + deviceMeta(d0) + '</div></div></div>' +
          '<p class="hint"><a href="#" id="changeDevice">Not this one? Choose another</a></p>';
        document.getElementById('changeDevice').addEventListener('click', function (ev) {
          ev.preventDefault();
          locked = null; pickedDevice = null; filterBox.value = '';
          renderDevices();
        });
        return;
      }

      filterBox.style.display = devices.length > TOP ? 'block' : 'none';
      devices.forEach(function (d, i) { d.__i = i; });
      var matches = devices.filter(function (d) {
        if (!q) return true;
        var hay = [d.knownLabel, d.vendor, d.hostname, d.mac, d.address].filter(Boolean).join(' ').toLowerCase();
        return hay.indexOf(q) !== -1;
      });
      var shown = q ? matches.slice(0, 12) : matches.slice(0, TOP);

      if (!shown.length) {
        el.innerHTML = '<p class="hint">No device matches "' + esc(filter) + '".</p>';
        return;
      }
      el.innerHTML = shown.map(function (d) {
        return '<div class="device" data-i="' + d.__i + '"><div><div class="device-name">' + deviceName(d) + '</div>' +
          '<div class="device-meta">' + deviceMeta(d) + '</div></div></div>';
      }).join('') + (!q && devices.length > TOP
        ? '<p class="hint">Showing the ' + TOP + ' closest of ' + devices.length + ' devices. Type a name or part of the MAC to search the rest.</p>'
        : (q && matches.length > 12 ? '<p class="hint">Showing the first 12 of ' + matches.length + ' matches. Type a little more to narrow it.</p>' : ''));
      el.querySelectorAll('.device').forEach(function (row) {
        row.addEventListener('click', function () {
          var i = Number(row.getAttribute('data-i'));
          pickedDevice = devices[i];
          // Pre-filled, not locked: a returning device shows the name it already has so the guest
          // is not asked to retype it, but the field stays editable.
          document.getElementById('deviceName').value = pickedDevice.knownLabel || '';
          locked = i;
          renderDevices();
        });
      });
      if (shown.length === 1) el.querySelector('.device').click();
    }
    document.getElementById('deviceFilter').addEventListener('input', function (e) { renderDevices(e.target.value); });

    function renderPlans() {
      var el = document.getElementById('plans');
      el.innerHTML = plans.map(function (p, i) {
        return '<div class="plan" data-i="' + i + '"><div><div class="plan-name">' + esc(p.title) + '</div>' +
          '<div class="plan-meta">' + duration(p.duration_min) + ' · ' + (p.rate_down / 1000) + ' Mbps</div></div>' +
          '<div class="plan-price">${esc(String(currency || 'KES').trim().slice(0, 3))} ' + Number(p.price) + '</div></div>';
      }).join('');
      el.querySelectorAll('.plan').forEach(function (row) {
        row.addEventListener('click', function () {
          el.querySelectorAll('.plan').forEach(function (r) { r.classList.remove('on'); });
          row.classList.add('on');
          pickedPlan = plans[Number(row.getAttribute('data-i'))];
        });
      });
      el.querySelector('.plan').click();
    }

    function duration(min) {
      var m = Number(min) || 0;
      if (m >= 1440) return Math.round(m / 1440) + ' day' + (m >= 2880 ? 's' : '');
      if (m >= 60) return Math.round(m / 60) + ' hour' + (m >= 120 ? 's' : '');
      return m + ' minutes';
    }

    document.getElementById('pay').addEventListener('click', function () {
      var note = document.getElementById('payNote');
      var phone = document.getElementById('phone').value.trim();
      if (!pickedDevice) { note.textContent = 'Pick which device this is for.'; return; }
      if (!pickedPlan) { note.textContent = 'Pick a bundle.'; return; }
      if (!phone) { note.textContent = 'Enter the M-Pesa number to pay from.'; return; }
      var btn = document.getElementById('pay');
      btn.disabled = true;
      note.textContent = 'Sending…';
      fetch(API + '/hotspot/tv-buy', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mac: pickedDevice.mac, routerId: pickedDevice.routerId, planId: pickedPlan.id,
          phone: phone, label: document.getElementById('deviceName').value.trim(),
        }),
      })
        .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
        .then(function (res) {
          if (!res.ok) { btn.disabled = false; note.textContent = res.d.error || 'Could not start the payment.'; return; }
          if (res.d.redirectUrl) {
            note.textContent = '';
            var tvLink = document.createElement('a');
            tvLink.href = res.d.redirectUrl; tvLink.target = '_blank'; tvLink.rel = 'noopener';
            tvLink.textContent = 'Tap here to approve the payment';
            note.appendChild(tvLink);
          } else {
            note.textContent = res.d.note ? res.d.note + '.' : 'Check your phone and enter your M-Pesa PIN.';
          }
          poll(res.d.checkoutId);
        })
        .catch(function () { btn.disabled = false; note.textContent = 'Could not reach the billing system from here.'; });
    });

    function poll(checkoutId) {
      var note = document.getElementById('payNote');
      var timer = setInterval(function () {
        fetch(API + '/hotspot/buy/' + encodeURIComponent(checkoutId))
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (d.code) {
              clearInterval(timer);
              note.textContent = 'Paid — connecting that device now.';
              popup('Payment successful', 'Connecting that device now — it may take a few seconds to come online.');
              return;
            }
            if (d.status === 'failed' || d.status === 'cancelled' || d.status === 'timeout') {
              clearInterval(timer);
              document.getElementById('pay').disabled = false;
              note.textContent = d.detail || 'The payment did not go through.';
            }
          })
          .catch(function () { /* keep polling; a dropped request is not a failure */ });
      }, 3000);
    }

    // ── the older, code-first flow: adding an extra device to a code that
    // already allows more than one ──────────────────────────────────────
    var code = '';
    document.getElementById('haveCode').addEventListener('click', function (e) {
      e.preventDefault();
      document.getElementById('oldFlow').style.display = 'none';
      document.getElementById('step1').style.display = 'block';
    });

    document.getElementById('find').addEventListener('click', function () {
      code = document.getElementById('code').value.trim();
      if (!code) return;
      var err = document.getElementById('err1');
      err.innerHTML = '';
      fetch(API + '/hotspot/nearby-devices?code=' + encodeURIComponent(code) + '&password=' + encodeURIComponent(document.getElementById('codePass').value.trim()) + (ROUTER_ID ? '&router=' + encodeURIComponent(ROUTER_ID) : ''))
        .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
        .then(function (res) {
          if (!res.ok) { err.innerHTML = '<p class="err">' + (res.d.error || 'Could not check that code.') + '</p>'; return; }
          oldDevices = res.d.devices || [];
          oldSlotsLeft = res.d.slotsLeft;
          renderOldList();
        })
        .catch(function () { err.innerHTML = '<p class="err">Could not reach the billing system from here.</p>'; });
    });

    var oldDevices = [], oldSlotsLeft = 0;
    function renderOldList(filter) {
      var q = (filter || '').trim().toLowerCase();
      var filterBox = document.getElementById('oldDeviceFilter');
      var list = document.getElementById('list');
      list.style.display = 'block';
      if (!oldSlotsLeft) {
        filterBox.style.display = 'none';
        list.innerHTML = '<p class="hint">This code already has as many devices as it can take.</p>';
        return;
      }
      if (!oldDevices.length) {
        filterBox.style.display = 'none';
        list.innerHTML = '<p class="hint">No other devices seen on this network yet — make sure the TV is connected to the WiFi first.</p>';
        return;
      }
      filterBox.style.display = oldDevices.length > 5 ? 'block' : 'none';
      // Closest five until someone searches; the rest stay searchable.
      var matchedOld = oldDevices.filter(function (d, i) {
        d.__i = i;
        if (!q) return true;
        var hay = [d.vendor, d.hostname, d.mac, d.address].filter(Boolean).join(' ').toLowerCase();
        return hay.indexOf(q) !== -1;
      });
      var shown = q ? matchedOld.slice(0, 12) : matchedOld.slice(0, 5);
      if (!shown.length) {
        list.innerHTML = '<p class="hint">No device matches "' + esc(filter) + '".</p>';
        return;
      }
      list.innerHTML = shown.map(function (d) {
        var name = esc(d.vendor || d.hostname || 'Unknown device');
        var meta = esc([d.hostname && d.vendor ? d.hostname : null, d.address].filter(Boolean).join(' · '));
        return '<div class="device"><div><div class="device-name">' + name + '</div>' +
          '<div class="device-meta">' + (meta || esc(d.mac)) + '</div></div>' +
          '<button class="add" data-i="' + d.__i + '">Add</button></div>';
      }).join('') + (!q && oldDevices.length > 5
        ? '<p class="hint">Showing the 5 closest of ' + oldDevices.length + ' devices. Type a name or part of the MAC to search the rest.</p>'
        : '') + '<p class="hint" id="bindNote"></p>';
      list.querySelectorAll('.add').forEach(function (btn) {
        btn.addEventListener('click', function () { bind(oldDevices[Number(btn.getAttribute('data-i'))].mac, btn); });
      });
    }
    document.getElementById('oldDeviceFilter').addEventListener('input', function (e) { renderOldList(e.target.value); });

    function bind(mac, btn, nameIn, move) {
      var name = nameIn != null ? nameIn : (window.prompt('Name this device (optional) — e.g. "Living room TV"', '') || '');
      btn.disabled = true;
      btn.textContent = 'Adding…';
      var note = document.getElementById('bindNote');
      fetch(API + '/hotspot/nearby-devices/bind', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: code, password: document.getElementById('codePass').value.trim(), mac: mac, label: name.trim(), routerId: ROUTER_ID, move: !!move }),
      })
        .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
        .then(function (res) {
          if (!res.ok && res.d.canMove && !move) {
            // A one-device bundle: offer to move it to this device (the one using it now is signed out).
            if (window.confirm(res.d.error)) { bind(mac, btn, name, true); return; }
            note.textContent = 'Nothing was changed.'; btn.disabled = false; btn.textContent = 'Add'; return;
          }
          if (!res.ok) { note.textContent = res.d.error || 'Could not add that device.'; btn.disabled = false; btn.textContent = 'Add'; return; }
          btn.textContent = 'Added';
          note.textContent = res.d.moved
            ? 'Done — this bundle now belongs to that device and is online. Your phone has been signed out of it.'
            : "Done — that device is online now, no code or browser needed on it.";
        })
        .catch(function () { note.textContent = 'Could not reach the billing system from here.'; btn.disabled = false; btn.textContent = 'Add'; });
    }
  }());
  </script>
</body>
</html>`;
}

/** Adds a short hash of the rendered page to its marker line, so a router's copy can be compared with what the server would serve now. */
export function stampPage(html) {
  const h = createHash('sha1').update(String(html)).digest('hex').slice(0, 10);
  return String(html).replace(`<!-- ${MARKER} v${PAGE_VERSION} -->`, `<!-- ${MARKER} v${PAGE_VERSION} h:${h} -->`);
}
