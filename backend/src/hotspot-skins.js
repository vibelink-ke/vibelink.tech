/**
 * A look of its own for each hotspot template (hotspot-portal.js), on top of its colours: the type, the shape of the bundles, the header, the
 * buttons. Same markup, same ids and same script on every one: only CSS differs, so buying and signing in work the same everywhere.
 *
 * Everything here has to work inside the small browser a phone opens for a Wi-Fi sign-in, before the guest has paid: no web fonts, no images
 * from anywhere (a guest cannot reach them yet), so the type is each phone's own (serif, monospace, condensed, rounded) and every shape is
 * CSS (gradients, masks, borders) or a tiny inline SVG. Only the chosen template's rules are sent, and none of it moves for anyone who has
 * asked their phone for less motion.
 *
 * The ideas: a till receipt, price tags on a market stall, a magazine advert, a ticket stub, a neo-brutalist poster, frosted glass, soft
 * 3-D (neumorphism), a trail timeline, a terminal, a bar's menu board, Swiss minimalism, a royal invitation, and so on, one per template.
 */

const SERIF = 'Georgia,"Times New Roman","Noto Serif",serif';
const DIDONE = 'Didot,"Bodoni 72","Bodoni MT",Georgia,"Noto Serif",serif';
const BOOK = '"Palatino Linotype",Palatino,"Book Antiqua",Georgia,"Noto Serif",serif';
const SLAB = 'Rockwell,"Roboto Slab","Zilla Slab","Courier New",Georgia,serif';
const MONO = 'ui-monospace,"SFMono-Regular",Menlo,Consolas,"Roboto Mono","Droid Sans Mono",monospace';
const COND = '"Avenir Next Condensed","Roboto Condensed","sans-serif-condensed","Arial Narrow",sans-serif';
const ROUND = 'ui-rounded,"SF Pro Rounded","Nunito","Varela Round","Trebuchet MS",system-ui,sans-serif';
const HUMAN = '"Trebuchet MS","Avenir Next",Avenir,"Segoe UI",Roboto,sans-serif';
const SWISS = '"Helvetica Neue",Helvetica,Arial,Roboto,sans-serif';

const svg = (s) => `url("data:image/svg+xml,${encodeURIComponent(s)}")`;

const SKINS = {
  // Dark, one tap, cheapest first: the price is the first thing read, as a solid block at the start of each row.
  kadogo: `
  body.s-kadogo { font-family:${ROUND}; }
  body.s-kadogo h1 { font-size:25px; letter-spacing:-.02em; }
  body.s-kadogo .plans { border-top:0; padding-top:0; display:flex; flex-direction:column; gap:8px; }
  body.s-kadogo li.plan.bigcta.buy { gap:12px; padding:8px 10px 8px 8px; border:1px solid var(--line); border-radius:16px; background:rgba(255,255,255,.03); }
  body.s-kadogo li.plan.bigcta .price { order:-1; min-width:84px; padding:12px 6px; border-radius:12px; text-align:center; font-size:18px; font-weight:900;
    background:var(--green); color:var(--btnInk); }
  body.s-kadogo li.plan .plan-name strong { font-size:15px; }
  body.s-kadogo li.plan.featured { border-color:var(--green); }
  body.s-kadogo button { border-radius:14px; padding:13px; font-size:15px; }`,

  // A till receipt: monospace, torn paper edges, dotted leaders from bundle to price, "thank you" at the foot.
  duka: `
  body.s-duka { background:#e7eae5; font-family:${MONO}; }
  body.s-duka .card { position:relative; border:0; border-radius:0; padding:24px 16px 26px; margin:14px 0 20px; box-shadow:0 12px 26px rgba(0,0,0,.12); }
  body.s-duka .card::before, body.s-duka .card::after { content:''; position:absolute; left:0; right:0; height:10px;
    background:linear-gradient(45deg,transparent 33.33%,#fff 33.33%,#fff 66.66%,transparent 66.66%),linear-gradient(-45deg,transparent 33.33%,#fff 33.33%,#fff 66.66%,transparent 66.66%);
    background-size:20px 40px; }
  body.s-duka .card::before { top:-10px; background-position:0 0; transform:scaleY(-1); }
  body.s-duka .card::after { bottom:-10px; background-position:0 -20px; }
  body.s-duka h1 { text-align:center; text-transform:uppercase; letter-spacing:.12em; font-size:19px; }
  body.s-duka .sub { text-align:center; padding-bottom:10px; border-bottom:2px dashed #b9beb6; }
  body.s-duka .plans-title { text-align:center; text-transform:uppercase; letter-spacing:.3em; color:var(--ink); }
  body.s-duka .plans { border-top:2px dashed #b9beb6; }
  body.s-duka .plan { align-items:baseline; border-bottom:0; padding:9px 0; }
  body.s-duka .plan-name { order:1; flex:0 1 auto; }
  body.s-duka .plan::after { content:''; order:2; flex:1 1 16px; align-self:center; border-bottom:2px dotted #b9beb6; }
  body.s-duka .price { order:3; font-weight:700; }
  body.s-duka .buy { order:4; min-width:0; padding:5px 9px; border-radius:2px; background:#161a17; color:#fff; text-transform:uppercase; font-family:inherit; font-size:12px; }
  body.s-duka .codebox { border:2px dashed #161a17; border-radius:4px; background:repeating-linear-gradient(135deg,#f4f5f2 0 8px,#fff 8px 16px); }
  body.s-duka input, body.s-duka button { border-radius:2px; font-family:inherit; }
  body.s-duka button { text-transform:uppercase; letter-spacing:.08em; }
  body.s-duka .foot { border-top:2px dashed #b9beb6; }
  body.s-duka .foot::before { content:'*** THANK YOU · KARIBU TENA ***'; width:100%; text-align:center; letter-spacing:.1em; color:var(--ink); }`,

  // Price tags on a market stall: a punched hole, a coloured top, the price big and first.
  soko: `
  body.s-soko { font-family:${COND}; }
  body.s-soko h1 { font-size:27px; font-weight:800; text-transform:uppercase; letter-spacing:.01em; }
  body.s-soko .plans.grid { gap:12px; }
  body.s-soko .plans.grid .plan { position:relative; align-items:center; text-align:center; gap:2px; padding:24px 8px 12px; border:0; border-top:7px solid var(--green);
    border-radius:4px 4px 16px 16px; background:#fff; box-shadow:0 2px 0 rgba(0,0,0,.05),0 8px 18px rgba(0,0,0,.07); }
  body.s-soko .plans.grid .plan::before { content:''; position:absolute; top:8px; left:50%; width:11px; height:11px; margin-left:-5.5px; border-radius:50%;
    background:var(--bg); box-shadow:inset 0 1px 3px rgba(0,0,0,.3); }
  body.s-soko .plans.grid .price { order:-1; align-self:center; font-size:27px; font-weight:900; color:var(--green); line-height:1.1; }
  body.s-soko .plans.grid .plan-name { text-align:center; }
  body.s-soko .plan strong { text-transform:uppercase; font-size:14px; letter-spacing:.04em; }
  body.s-soko .plans.grid .plan.featured { box-shadow:0 0 0 2px var(--green),0 8px 18px rgba(0,0,0,.08); }`,

  // A magazine advert: serif italic headline over a double rule, a framed "brought to you by" slot, small capitals and gold hairlines.
  sponsored: `
  body.s-sponsored { font-family:${SERIF}; }
  body.s-sponsored h1 { font-size:29px; font-style:italic; text-align:center; padding-bottom:8px; border-bottom:3px double var(--green); }
  body.s-sponsored .sub { text-align:center; font-style:italic; margin-top:8px; }
  body.s-sponsored .banner { position:relative; padding:14px 12px 12px; border:1px solid var(--green); border-radius:0; background:#fffbea; color:#5c4a0f; font-size:14px; font-style:italic; }
  body.s-sponsored .banner::before { content:'BROUGHT TO YOU BY'; display:block; margin-bottom:6px; font:700 9.5px/1 ${SWISS}; font-style:normal; letter-spacing:.24em; color:#8a6d12; }
  body.s-sponsored .plans { border-top:1px solid var(--green); }
  body.s-sponsored .plan { border-bottom:1px solid rgba(201,162,39,.35); padding:11px 0; }
  body.s-sponsored .plan strong { font-variant:small-caps; font-size:17px; letter-spacing:.03em; }
  body.s-sponsored .price { font-size:18px; font-style:italic; }
  body.s-sponsored .buy { background:transparent; color:#7a5f0c; border:1px solid var(--green); border-radius:0; font:600 11px/1.4 ${SWISS}; letter-spacing:.14em; text-transform:uppercase; }
  body.s-sponsored button { border-radius:0; }`,

  // Big buttons: every bundle is one solid, chunky button you cannot miss, pressed down on tap.
  mwanga: `
  body.s-mwanga h1 { font-size:27px; font-weight:900; letter-spacing:-.02em; }
  body.s-mwanga .plans { border-top:0; padding-top:2px; display:flex; flex-direction:column; gap:11px; }
  body.s-mwanga li.plan.bigcta.buy, body.s-mwanga li.plan.bigcta.buy:hover { min-height:64px; padding:12px 16px; border-radius:18px; background:var(--green); color:var(--btnInk);
    box-shadow:0 5px 0 rgba(0,0,0,.22); }
  body.s-mwanga li.plan.bigcta.buy:active { transform:translateY(4px); box-shadow:0 1px 0 rgba(0,0,0,.22); }
  body.s-mwanga li.plan.bigcta .price, body.s-mwanga li.plan .chev { color:inherit; }
  body.s-mwanga li.plan .price { font-size:21px; font-weight:900; }
  body.s-mwanga li.plan .meta { color:inherit; opacity:.82; }
  body.s-mwanga li.plan .plan-name strong { font-size:16px; }
  body.s-mwanga li.plan.featured { box-shadow:0 5px 0 rgba(0,0,0,.22),0 0 0 3px var(--card),0 0 0 5px var(--green); }
  body.s-mwanga button { border-radius:16px; padding:14px; font-size:15.5px; box-shadow:0 4px 0 rgba(0,0,0,.2); }`,

  // Easy to read: large type, strong contrast, a tick-box per bundle, underlined links. For anyone who finds small phone text hard.
  rahisi: `
  body.s-rahisi { font-size:16px; }
  body.s-rahisi h1 { font-size:26px; }
  body.s-rahisi .sub { font-size:15.5px; color:#45453f; }
  body.s-rahisi label { font-size:15px; color:#2d2d29; font-weight:600; }
  body.s-rahisi .plans { border-top:2px solid var(--ink); }
  body.s-rahisi .plan { gap:12px; padding:15px 2px; border-bottom:2px solid #d2d2cc; }
  body.s-rahisi .plan::before { content:''; flex:0 0 24px; height:24px; border-radius:50%; border:2.5px solid var(--ink); background:#fff; }
  body.s-rahisi .plan strong { font-size:18px; }
  body.s-rahisi .meta { font-size:14.5px; color:#4f4f49; white-space:normal; }
  body.s-rahisi .price { font-size:18px; font-weight:800; }
  body.s-rahisi .buy { padding:12px 16px; font-size:16px; border-radius:6px; min-width:92px; }
  body.s-rahisi input { padding:13px 12px; font-size:19px; border:2px solid #6b6b66; border-radius:6px; }
  body.s-rahisi button { padding:15px; font-size:17px; border-radius:6px; }
  body.s-rahisi a { text-decoration:underline; text-underline-offset:3px; }
  body.s-rahisi .hint { font-size:14px; }`,

  // Leaves: tiles with leaf-cut corners and a leaf in the corner of each, soft greens.
  kijani: `
  body.s-kijani { font-family:${ROUND}; }
  body.s-kijani .card { border-radius:30px 8px 30px 8px; }
  body.s-kijani h1 { font-size:24px; }
  body.s-kijani h1::before { content:''; display:inline-block; width:24px; height:24px; margin-right:8px; vertical-align:-4px;
    background:${svg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M20 4C9 4 4 9 4 17c0 1 .2 2 .5 3C6 13 10 10 16 8c-5 3-8 7-9 12 9 0 13-6 13-16z" fill="#0f7a5f"/></svg>')} center/contain no-repeat; }
  body.s-kijani .banner { border:0; border-radius:18px 4px 18px 4px; background:#dfeae4; color:#12211d; }
  body.s-kijani .plans.grid { gap:12px; }
  body.s-kijani .plans.grid .plan { position:relative; overflow:hidden; border:0; border-radius:26px 6px 26px 6px; background:#fff; padding:14px 12px; box-shadow:0 5px 16px rgba(15,122,95,.13); }
  body.s-kijani .plans.grid .plan::after { content:''; position:absolute; right:-16px; bottom:-16px; width:58px; height:58px; border-radius:50% 0 50% 50%;
    background:rgba(15,122,95,.1); transform:rotate(45deg); pointer-events:none; }
  body.s-kijani .price { font-size:20px; font-weight:800; color:var(--green); }
  body.s-kijani .buy { width:100%; border-radius:16px 4px 16px 4px; }
  body.s-kijani button, body.s-kijani input { border-radius:16px 4px 16px 4px; }`,

  // Champion tiers: the longest bundle on top as a big "Best value" card, the rest as slim rows with a gold edge.
  bingwa: `
  body.s-bingwa h1 { font-size:24px; text-transform:uppercase; letter-spacing:.08em; color:var(--green); }
  body.s-bingwa .plans { border-top:0; padding-top:8px; display:flex; flex-direction:column; gap:9px; }
  body.s-bingwa li.plan.bigcta.buy { position:relative; padding:13px 12px; border:1px solid #42505f; border-left:5px solid var(--green); border-radius:6px; background:#222d3a; }
  body.s-bingwa li.plan.bigcta.buy:first-child { padding:24px 14px 20px; border:2px solid var(--green); background:linear-gradient(135deg,#2e3a48,#1b2430); }
  body.s-bingwa li.plan.bigcta.buy:first-child::before { content:'BEST VALUE'; position:absolute; top:-10px; left:12px; padding:3px 9px; border-radius:3px;
    font-size:10px; font-weight:800; letter-spacing:.14em; background:var(--green); color:var(--btnInk); }
  body.s-bingwa li.plan:first-child .plan-name strong { font-size:21px; }
  body.s-bingwa li.plan.bigcta .price { font-family:${SERIF}; font-size:19px; color:var(--green); }
  body.s-bingwa li.plan:first-child .price { font-size:27px; }
  body.s-bingwa button { border-radius:6px; text-transform:uppercase; letter-spacing:.08em; }`,

  // Aurora: the background drifts, the card glows at its edge, the headline is a gradient.
  aurora: `
  body.s-aurora { background-size:220% 220%; animation:s-drift 16s ease-in-out infinite alternate; }
  @keyframes s-drift { from { background-position:0% 0%; } to { background-position:100% 100%; } }
  body.s-aurora .card { border:0; box-shadow:0 0 0 1px rgba(34,211,238,.35),0 0 44px rgba(34,211,238,.18),0 24px 60px rgba(0,0,0,.45); }
  body.s-aurora h1 { font-size:27px; letter-spacing:-.02em; background:linear-gradient(90deg,#22d3ee,#a78bfa,#34d399); -webkit-background-clip:text; background-clip:text; color:transparent; }
  body.s-aurora .banner { border:1px solid rgba(34,211,238,.3); background:rgba(34,211,238,.06); color:#bdeff7; }
  body.s-aurora .plans { border-top:0; padding-top:2px; display:flex; flex-direction:column; gap:9px; }
  body.s-aurora li.plan.bigcta.buy { padding:13px 14px; border:1px solid rgba(34,211,238,.25); border-radius:16px; background:rgba(34,211,238,.06); }
  body.s-aurora li.plan.bigcta.buy:hover { background:rgba(34,211,238,.1); box-shadow:0 0 20px rgba(34,211,238,.3); }
  body.s-aurora li.plan.bigcta .price { font-size:18px; color:#67e8f9; text-shadow:0 0 12px rgba(34,211,238,.6); }
  body.s-aurora .card button { background:linear-gradient(90deg,#22d3ee,#818cf8); color:#041c24; border-radius:14px; }`,

  // Stickers: tilted tiles with a thick outline and a hard shadow, the price on a round yellow sticker.
  citrus: `
  body.s-citrus { font-family:${HUMAN}; }
  body.s-citrus h1 { display:inline-block; margin:4px 0 8px; padding:4px 12px; font-size:26px; font-weight:900; color:#fff; background:var(--green);
    border-radius:10px; transform:rotate(-2deg); box-shadow:3px 3px 0 #241c14; }
  body.s-citrus .banner { border:2px solid #241c14; border-radius:14px; background:#fff3c4; color:#241c14; font-weight:600; }
  body.s-citrus .plans.grid { gap:16px; padding:8px 4px 4px; }
  body.s-citrus .plans.grid .plan { position:relative; border:2.5px solid #241c14; border-radius:18px; background:#fff; box-shadow:4px 4px 0 #ffb38f; transform:rotate(-1.3deg); }
  body.s-citrus .plans.grid .plan:nth-child(even) { transform:rotate(1.3deg); }
  body.s-citrus .plans.grid .price { position:absolute; top:-12px; right:-6px; padding:5px 10px; border:2px solid #241c14; border-radius:999px; background:#ffd23f;
    font-weight:900; transform:rotate(7deg); }
  body.s-citrus .plans.grid .plan-name { padding-top:10px; }
  body.s-citrus .buy { width:100%; border:2px solid #241c14; border-radius:12px; box-shadow:2px 2px 0 #241c14; }
  body.s-citrus button, body.s-citrus input { border-radius:14px; }
  body.s-citrus .card button { border:2px solid #241c14; box-shadow:3px 3px 0 #241c14; }`,

  // Art deco luxury: a thin gold double frame, spaced capitals, a diamond under the title, italic prices, hairlines.
  noir: `
  body.s-noir { font-family:${DIDONE}; }
  body.s-noir .card { margin-top:18px; padding:26px 18px; border:1px solid rgba(212,175,55,.55); border-radius:2px; outline:1px solid rgba(212,175,55,.25); outline-offset:5px; }
  body.s-noir h1 { text-align:center; font-size:20px; font-weight:400; letter-spacing:.3em; text-transform:uppercase; color:var(--green); }
  body.s-noir h1::after { content:'\\25C6'; display:block; margin:8px 0 2px; font-size:10px; letter-spacing:0; }
  body.s-noir .sub { text-align:center; font-style:italic; letter-spacing:.04em; color:#b5ad98; }
  body.s-noir .banner { border:0; border-top:1px solid rgba(212,175,55,.35); border-bottom:1px solid rgba(212,175,55,.35); border-radius:0; background:none; font-style:italic; color:#cfc6ad; }
  body.s-noir .plans { border-top:1px solid rgba(212,175,55,.45); }
  body.s-noir .plan { padding:13px 0; border-bottom:1px solid rgba(212,175,55,.2); }
  body.s-noir .plan strong { font-weight:400; font-size:13px; letter-spacing:.16em; text-transform:uppercase; }
  body.s-noir .price { font-size:19px; font-weight:400; font-style:italic; color:var(--green); }
  body.s-noir .buy { background:transparent; color:var(--green); border:1px solid var(--green); border-radius:0; font-family:inherit; font-size:10.5px; letter-spacing:.2em; text-transform:uppercase; }
  body.s-noir .buy:hover { background:var(--green); color:#0a0a0a; }
  body.s-noir button { border-radius:0; font-family:inherit; font-weight:500; letter-spacing:.22em; text-transform:uppercase; }
  body.s-noir input { border-radius:0; }`,

  // Soft 3-D (neumorphism): pillowy tiles that seem pressed out of the card, pressed in on tap, sunk-in fields.
  blush: `
  body.s-blush { font-family:${ROUND}; }
  body.s-blush .card { padding:20px 16px; border:0; border-radius:30px; background:#ffeef3; box-shadow:14px 14px 30px rgba(224,86,124,.2),-10px -10px 26px rgba(255,255,255,.9); }
  body.s-blush h1 { text-align:center; font-size:25px; font-weight:800; color:#c2335e; }
  body.s-blush .sub { text-align:center; }
  body.s-blush .banner { border:0; border-radius:16px; background:#ffeef3; box-shadow:inset 3px 3px 8px rgba(224,86,124,.18),inset -3px -3px 8px #fff; color:#8c3a52; }
  body.s-blush .plans.grid { gap:14px; padding:4px; }
  body.s-blush .plans.grid .plan { border:0; border-radius:24px; background:#ffeef3; box-shadow:6px 6px 14px rgba(224,86,124,.2),-6px -6px 14px #fff; }
  body.s-blush .plans.grid .plan:active { box-shadow:inset 4px 4px 10px rgba(224,86,124,.22),inset -4px -4px 10px #fff; }
  body.s-blush .plans.grid .plan.featured { box-shadow:6px 6px 14px rgba(224,86,124,.2),-6px -6px 14px #fff,inset 0 0 0 2px var(--green); }
  body.s-blush .price { font-size:19px; font-weight:800; color:#c2335e; }
  body.s-blush .buy { width:100%; border-radius:999px; box-shadow:0 6px 14px rgba(224,86,124,.35); }
  body.s-blush input { border:0; border-radius:16px; background:#ffeef3; box-shadow:inset 3px 3px 8px rgba(224,86,124,.18),inset -3px -3px 8px #fff; }
  body.s-blush button { border-radius:999px; box-shadow:0 6px 14px rgba(224,86,124,.3); }
  body.s-blush .pay, body.s-blush .reveal { background:#ffeef3; border:0; box-shadow:inset 3px 3px 8px rgba(224,86,124,.15),inset -3px -3px 8px #fff; }`,

  // Waves: a deep-sea header that ends in a wave, prices in bubbles.
  ocean: `
  body.s-ocean .card { position:relative; overflow:hidden; padding-bottom:30px; }
  body.s-ocean h1 { margin:-16px -14px 0; padding:22px 16px 2px; font-size:25px; background:#0e4a7a; }
  body.s-ocean .sub { margin:0 -14px 14px; padding:0 16px 34px; color:#bfe3ff;
    background:${svg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 30" preserveAspectRatio="none"><path d="M0 14 Q50 0 100 14 T200 14 T300 14 T400 14 V30 H0Z" fill="#0a2540"/></svg>')} bottom/100% 22px no-repeat, #0e4a7a; }
  body.s-ocean .card::after { content:''; position:absolute; left:0; right:0; bottom:0; height:22px; pointer-events:none;
    background:${svg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 30" preserveAspectRatio="none"><path d="M0 16 Q50 30 100 16 T200 16 T300 16 T400 16 V30 H0Z" fill="#38bdf8" fill-opacity=".25"/></svg>')} bottom/100% 100% no-repeat; }
  body.s-ocean .banner { border:1px solid rgba(56,189,248,.3); background:rgba(56,189,248,.08); color:#bfe3ff; border-radius:999px; }
  body.s-ocean .plans { border-top:0; padding-top:0; display:flex; flex-direction:column; gap:8px; }
  body.s-ocean li.plan.bigcta.buy { padding:11px 12px; border-radius:14px; background:rgba(56,189,248,.07); }
  body.s-ocean li.plan.bigcta .price { padding:7px 13px; border-radius:999px; background:radial-gradient(circle at 30% 25%,rgba(255,255,255,.35),rgba(56,189,248,.25) 60%); color:#e0f4ff; font-weight:800; }
  body.s-ocean button { border-radius:999px; }`,

  // Neo-brutalist: thick black outlines, hard offset shadows, heavy capitals, buttons that press flat.
  mango: `
  body.s-mango { font-family:"Arial Black","Helvetica Neue",Arial,Roboto,sans-serif; }
  body.s-mango .card { margin:14px 8px 8px 0; padding:18px 16px; border:3px solid #1a1a1a; border-radius:6px; box-shadow:8px 8px 0 #1a1a1a; }
  body.s-mango h1 { font-size:30px; font-weight:900; line-height:1; text-transform:uppercase; letter-spacing:-.02em; }
  body.s-mango .sub { color:#3a2a00; font-family:${SWISS}; }
  body.s-mango .codebox { border:3px solid #1a1a1a; border-radius:4px; background:#ffe27a; box-shadow:5px 5px 0 #1a1a1a; }
  body.s-mango label { color:#1a1a1a; font-weight:700; text-transform:uppercase; letter-spacing:.06em; }
  body.s-mango input { border:2.5px solid #1a1a1a; border-radius:4px; background:#fff; }
  body.s-mango button, body.s-mango .buy { border:2.5px solid #1a1a1a; border-radius:4px; box-shadow:4px 4px 0 #1a1a1a; color:#1a1a1a; font-weight:900; text-transform:uppercase; }
  body.s-mango button:active, body.s-mango .buy:active { transform:translate(4px,4px); box-shadow:none; }
  body.s-mango .plans { border-top:3px solid #1a1a1a; }
  body.s-mango .plan { border-bottom:2px solid #1a1a1a; padding:11px 0; }
  body.s-mango .plan strong { text-transform:uppercase; }
  body.s-mango .meta { color:#5a4a1a; font-family:${SWISS}; }
  body.s-mango .price { font-size:19px; font-weight:900; }
  body.s-mango .codebox a, body.s-mango .codebox .hint { color:#1a1a1a; }
  body.s-mango #reconnectBtn { color:#1a1a1a !important; border:2px solid #1a1a1a !important; background:#fff !important; }`,

  // A price table: a dark title bar, column heads, striped rows with figures lined up.
  slate: `
  body.s-slate { font-variant-numeric:tabular-nums; }
  body.s-slate .card { border-radius:6px; border-color:#c3ccd3; }
  body.s-slate h1 { margin:-16px -14px 0; padding:16px 14px 2px; border-radius:6px 6px 0 0; background:#1c2733; color:#fff; font-size:17px; font-weight:600; }
  body.s-slate .sub { margin:0 -14px 14px; padding:0 14px 14px; background:#1c2733; color:#aebbc7; }
  body.s-slate .plans-title { display:none; }
  body.s-slate .plans { position:relative; margin-top:8px; padding:0; border:1px solid #c3ccd3; border-radius:6px; overflow:hidden; }
  body.s-slate .plans::before { content:'BUNDLE'; display:block; padding:8px 10px; background:#e0e6ea; font-size:10.5px; font-weight:700; letter-spacing:.12em; color:#3b5875; }
  body.s-slate .plans::after { content:'PRICE'; position:absolute; top:8px; right:104px; font-size:10.5px; font-weight:700; letter-spacing:.12em; color:#3b5875; }
  body.s-slate .plan { padding:9px 10px; border-bottom:1px solid #e0e6ea; }
  body.s-slate .plan:nth-child(even) { background:#f5f7f9; }
  body.s-slate .plan.featured { background:#eaf0f6; border-radius:0; }
  body.s-slate .price { min-width:74px; text-align:right; font-weight:700; }
  body.s-slate .buy { min-width:82px; border-radius:4px; }
  body.s-slate button, body.s-slate input { border-radius:4px; }`,

  // A trail: bundles as stops along a line through the forest, a mountain over the title.
  forest: `
  body.s-forest { font-family:${HUMAN}; }
  body.s-forest h1 { font-size:24px; padding-top:38px;
    background:${svg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 90 32"><path d="M0 32 L22 8 L34 20 L48 2 L70 24 L78 16 L90 32Z" fill="#4ade80" fill-opacity=".55"/><path d="M44 7 L48 2 L52 7Z" fill="#eef7ee"/></svg>')} left top/84px 30px no-repeat; }
  body.s-forest .banner { border:1px solid rgba(74,222,128,.3); background:rgba(74,222,128,.06); color:#cdebd3; }
  body.s-forest .plans { position:relative; border-top:0; padding:4px 0 0 24px; }
  body.s-forest .plans::before { content:''; position:absolute; left:8px; top:14px; bottom:14px; width:2px; border-radius:2px; background:linear-gradient(var(--green),rgba(74,222,128,.1)); }
  body.s-forest li.plan.bigcta.buy { position:relative; padding:12px 8px; border-bottom:1px dashed rgba(74,222,128,.2); }
  body.s-forest li.plan::before { content:''; position:absolute; left:-21px; top:50%; width:12px; height:12px; margin-top:-6px; border-radius:50%; background:#0f2d17; border:2px solid var(--green); }
  body.s-forest li.plan.featured::before { background:var(--green); box-shadow:0 0 0 4px rgba(74,222,128,.2); }
  body.s-forest li.plan.bigcta .price { font-size:18px; font-weight:800; }
  body.s-forest button { border-radius:10px; }`,

  // Jelly sweets: every tile its own glossy colour, prices in white, a springy arrival.
  candy: `
  body.s-candy { font-family:${ROUND}; }
  body.s-candy .card { border:0; border-radius:32px; box-shadow:0 20px 44px rgba(60,20,120,.3); }
  body.s-candy h1 { text-align:center; font-size:28px; font-weight:900; color:#ff2d95; }
  body.s-candy .sub { text-align:center; }
  body.s-candy .banner { border:0; border-radius:999px; background:#fde7f4; color:#8a1457; font-weight:600; }
  body.s-candy .plans.grid { gap:12px; }
  body.s-candy .plans.grid .plan { border:0; border-radius:26px; padding:16px 12px; color:#fff; background:linear-gradient(135deg,#ff6ec4,#ff2d95);
    box-shadow:0 10px 20px rgba(255,45,149,.3),inset 0 -4px 0 rgba(0,0,0,.12),inset 0 4px 0 rgba(255,255,255,.35);
    animation:s-jelly .7s cubic-bezier(.3,1.7,.5,1) backwards; }
  body.s-candy .plans.grid .plan:nth-child(4n+2) { background:linear-gradient(135deg,#a78bfa,#7873f5); box-shadow:0 10px 20px rgba(120,115,245,.3),inset 0 -4px 0 rgba(0,0,0,.12),inset 0 4px 0 rgba(255,255,255,.35); }
  body.s-candy .plans.grid .plan:nth-child(4n+3) { background:linear-gradient(135deg,#ffb86b,#ff7a45); box-shadow:0 10px 20px rgba(255,122,69,.3),inset 0 -4px 0 rgba(0,0,0,.12),inset 0 4px 0 rgba(255,255,255,.35); }
  body.s-candy .plans.grid .plan:nth-child(4n+4) { background:linear-gradient(135deg,#5eead4,#14b8a6); box-shadow:0 10px 20px rgba(20,184,166,.3),inset 0 -4px 0 rgba(0,0,0,.12),inset 0 4px 0 rgba(255,255,255,.35); }
  @keyframes s-jelly { 0% { opacity:0; transform:scale(.6); } 100% { opacity:1; transform:scale(1); } }
  body.s-candy .plan .meta { color:rgba(255,255,255,.88); }
  body.s-candy .plan .price { color:#fff; font-size:23px; font-weight:900; }
  body.s-candy .plan .buy { width:100%; background:#fff; color:#241436; border-radius:999px; }
  body.s-candy .plan .badge { background:#fff; color:#ff2d95; }
  body.s-candy button { border-radius:999px; }
  body.s-candy input { border-radius:16px; }`,

  // Sunrise: a sun rising behind the title, warm rows, the popular one glowing.
  sunrise: `
  body.s-sunrise { font-family:${ROUND}; }
  body.s-sunrise.t-hero h1 { padding-top:78px; text-align:center; font-size:25px; color:#fff; text-shadow:0 1px 8px rgba(120,30,0,.35);
    background:radial-gradient(circle at 50% 44px,#ffe08a 0 24px,rgba(255,224,138,.45) 25px 36px,rgba(255,224,138,.18) 37px 52px,transparent 53px),linear-gradient(180deg,#f59f00,#e8590c 70%,#d9480f); }
  body.s-sunrise.t-hero .sub { text-align:center; color:#fff; opacity:.95; }
  body.s-sunrise .plans { border-top:0; display:flex; flex-direction:column; gap:7px; }
  body.s-sunrise li.plan.bigcta.buy { padding:12px 12px; border-radius:14px; background:#fff7ef; border:1px solid #f2d2b6; }
  body.s-sunrise li.plan.featured { background:linear-gradient(90deg,#ffe1c7,#fff7ef); border-color:var(--green); box-shadow:inset 5px 0 0 var(--green); }
  body.s-sunrise li.plan.bigcta .price { font-size:19px; font-weight:800; }
  body.s-sunrise button { border-radius:14px; }`,

  // Night sky: stars behind frosted glass, prices in a violet-pink gradient, centred tiles.
  midnight: `
  body.s-midnight { background:radial-gradient(1px 1px at 12% 18%,#fff,transparent),radial-gradient(1px 1px at 72% 12%,#fff,transparent),
    radial-gradient(1.5px 1.5px at 38% 64%,#fff,transparent),radial-gradient(1px 1px at 86% 48%,#e9e4ff,transparent),radial-gradient(1px 1px at 8% 82%,#fff,transparent),
    radial-gradient(1.5px 1.5px at 58% 36%,#ddd6fe,transparent),radial-gradient(1px 1px at 92% 88%,#fff,transparent),radial-gradient(1px 1px at 28% 40%,#fff,transparent),
    linear-gradient(160deg,#0f0c29 0%,#302b63 55%,#24243e 100%); background-attachment:fixed; }
  body.s-midnight h1 { text-align:center; font-size:27px; font-weight:300; letter-spacing:.02em; }
  body.s-midnight .sub { text-align:center; color:#b9b3e6; }
  body.s-midnight .plans.grid { gap:10px; border:0; }
  body.s-midnight .plans.grid .plan { align-items:center; text-align:center; border:1px solid rgba(255,255,255,.14); border-radius:20px; background:rgba(255,255,255,.06);
    -webkit-backdrop-filter:blur(8px); backdrop-filter:blur(8px); }
  body.s-midnight .plans.grid .plan-name { text-align:center; }
  body.s-midnight .meta { color:#b9b3e6; }
  body.s-midnight.t-bigprice .price { align-self:center; font-size:27px; letter-spacing:-.02em; background:linear-gradient(90deg,#c4b5fd,#f0abfc); -webkit-background-clip:text; background-clip:text; color:transparent; }
  body.s-midnight .buy, body.s-midnight .card button { background:linear-gradient(90deg,#a78bfa,#f0abfc); color:#1c1840; border-radius:14px; }
  body.s-midnight .buy { width:100%; }`,

  // A safari pass: every bundle a ticket stub with cut-out notches and a torn-off line before the price, slab type.
  safari: `
  body.s-safari { font-family:${SLAB}; }
  body.s-safari .card { background:#f3e6d0; }
  body.s-safari h1 { font-size:24px; text-transform:uppercase; letter-spacing:.04em; }
  body.s-safari h1::before { content:'\\2726  WIFI PASS  \\2726'; display:block; margin-bottom:4px; font-size:10px; letter-spacing:.32em; color:var(--green); }
  body.s-safari .banner { border:1px dashed #c9a97e; background:#fbf3e4; color:#6b4f2a; border-radius:6px; }
  body.s-safari .plans.pills .plan, body.s-safari .plans.pills .plan:last-child { margin-bottom:10px; padding:13px 14px 13px 18px; border:0; border-radius:8px; background:#fff;
    -webkit-mask:radial-gradient(circle 11px at 0 50%,#0000 98%,#000) left/51% 100% no-repeat,radial-gradient(circle 11px at 100% 50%,#0000 98%,#000) right/51% 100% no-repeat;
    mask:radial-gradient(circle 11px at 0 50%,#0000 98%,#000) left/51% 100% no-repeat,radial-gradient(circle 11px at 100% 50%,#0000 98%,#000) right/51% 100% no-repeat; }
  body.s-safari .plans.pills .plan.featured { background:#fdf0dc; }
  body.s-safari .plan strong { text-transform:uppercase; letter-spacing:.06em; }
  body.s-safari .price { padding-left:12px; border-left:2px dashed #e3d3bb; font-size:17px; color:var(--green); }
  body.s-safari .plans.pills .buy { border-radius:5px; font-family:inherit; }
  body.s-safari button, body.s-safari input { border-radius:6px; }`,

  // A terminal: monospace, a prompt and a blinking cursor in the title, scan lines, glowing figures, corner brackets on each tile.
  neon: `
  body.s-neon { font-family:${MONO}; background:repeating-linear-gradient(0deg,rgba(0,229,160,.035) 0 1px,transparent 1px 3px),#05070d; }
  body.s-neon .card { border:1px solid #1d2a44; border-radius:4px; box-shadow:0 0 0 1px rgba(0,229,160,.12),0 0 34px rgba(0,229,160,.08); }
  body.s-neon h1 { font-size:19px; color:var(--green); text-shadow:0 0 10px rgba(0,229,160,.6); }
  body.s-neon h1::before { content:'> '; }
  body.s-neon h1::after { content:'_'; animation:s-blink 1s steps(1) infinite; }
  @keyframes s-blink { 50% { opacity:0; } }
  body.s-neon .plans.grid .plan { border:1px solid #1d2a44; border-radius:2px;
    background:linear-gradient(var(--green),var(--green)) left top/10px 2px no-repeat,linear-gradient(var(--green),var(--green)) left top/2px 10px no-repeat,
      linear-gradient(var(--green),var(--green)) right bottom/10px 2px no-repeat,linear-gradient(var(--green),var(--green)) right bottom/2px 10px no-repeat,#0b1020; }
  body.s-neon .price { text-shadow:0 0 8px rgba(0,229,160,.6); }
  body.s-neon .buy { background:transparent; color:var(--green); border:1px solid var(--green); border-radius:2px; text-transform:uppercase; font-family:inherit; }
  body.s-neon .buy:hover { background:var(--green); color:#05070d; }
  body.s-neon input { background:#05070d; color:var(--green); border:1px solid #1d2a44; border-radius:2px; font-family:inherit; }
  body.s-neon button { border-radius:2px; text-transform:uppercase; letter-spacing:.1em; font-family:inherit; }`,

  // Swiss minimal: a big light headline on the left, figures in thin oversized type, rules instead of boxes, outlined buttons.
  minimal: `
  body.s-minimal { font-family:${SWISS}; }
  body.s-minimal .card { border:0; padding:26px 10px; }
  body.s-minimal.t-centered h1 { text-align:left; font-size:36px; font-weight:300; line-height:1.04; letter-spacing:-.035em; }
  body.s-minimal.t-centered .sub { text-align:left; margin-bottom:24px; font-size:14px; color:#777; }
  body.s-minimal.t-centered .plans-title { text-align:left; font-size:10.5px; letter-spacing:.24em; text-transform:uppercase; color:#111; }
  body.s-minimal .plans.pills .plan, body.s-minimal .plans.pills .plan:last-child { margin:0; padding:14px 0; border:0; border-top:1px solid #111; border-radius:0; box-shadow:none; }
  body.s-minimal .plans.pills .plan:last-child { border-bottom:1px solid #111; }
  body.s-minimal .plan strong { font-size:15px; font-weight:500; }
  body.s-minimal .price { font-size:27px; font-weight:200; letter-spacing:-.03em; }
  body.s-minimal .plan.featured .price { font-weight:500; }
  body.s-minimal .plans.pills .buy { min-width:0; padding:8px 12px; border:1px solid #111; border-radius:0; background:transparent; color:#111; }
  body.s-minimal .plans.pills .buy:hover { background:#111; color:#fff; }
  body.s-minimal button { border-radius:0; }
  body.s-minimal input { padding-left:0; border:0; border-bottom:1px solid #111; border-radius:0; background:transparent; }`,

  // A royal invitation: a crown over the title, book serif, tiles framed twice like an invitation card.
  royal: `
  body.s-royal { font-family:${BOOK}; }
  body.s-royal.t-hero h1 { padding-top:18px; text-align:center; font-size:24px; letter-spacing:.02em; }
  body.s-royal.t-hero h1::before { content:'\\265B'; display:block; margin-bottom:4px; font-size:30px; line-height:1; }
  body.s-royal.t-hero .sub { text-align:center; font-style:italic; }
  body.s-royal .plans.grid { gap:12px; }
  body.s-royal .plans.grid .plan { align-items:center; text-align:center; padding:16px 12px; border:1px solid #d9ccf5; border-radius:4px; outline:1px solid #d9ccf5; outline-offset:-6px; background:#fff; }
  body.s-royal .plans.grid .plan.featured { background:#faf7ff; border-color:var(--green); outline-color:var(--green); }
  body.s-royal .plans.grid .plan-name { text-align:center; }
  body.s-royal .plans.grid .price { align-self:center; font-size:21px; font-style:italic; color:var(--green); }
  body.s-royal .buy { width:100%; border-radius:999px; font-family:inherit; letter-spacing:.06em; }`,

  // A lagoon: bubbles rising behind frosted glass, each bundle a pill with a bubble at its start.
  lagoon: `
  body.s-lagoon::before { content:''; position:fixed; inset:0; z-index:0; pointer-events:none;
    background:radial-gradient(circle at 14% 80%,rgba(255,255,255,.14) 0 13px,transparent 14px),radial-gradient(circle at 82% 60%,rgba(255,255,255,.1) 0 21px,transparent 22px),
      radial-gradient(circle at 58% 90%,rgba(255,255,255,.1) 0 8px,transparent 9px),radial-gradient(circle at 32% 30%,rgba(255,255,255,.09) 0 11px,transparent 12px),
      radial-gradient(circle at 90% 15%,rgba(255,255,255,.08) 0 6px,transparent 7px);
    background-size:100% 100vh; background-repeat:repeat; animation:s-rise 18s linear infinite; }
  @keyframes s-rise { from { background-position:0 0; } to { background-position:0 -100vh; } }
  body.s-lagoon .card { position:relative; z-index:1; }
  body.s-lagoon h1 { font-size:25px; }
  body.s-lagoon .plans.pills li.plan.bigcta.buy { gap:12px; padding:9px 16px 9px 9px; }
  body.s-lagoon li.plan::before { content:''; flex:0 0 34px; height:34px; border-radius:50%; background:radial-gradient(circle at 35% 30%,rgba(255,255,255,.75),#5eead4 55%,#0e7490); }
  body.s-lagoon li.plan.bigcta .price { font-size:18px; font-weight:800; }
  body.s-lagoon button, body.s-lagoon input { border-radius:999px; }`,

  // A bar's menu board: a wooden frame, a flame in the header, dishes with dotted leaders to italic prices.
  ember: `
  body.s-ember { font-family:${SERIF}; }
  body.s-ember .card { border:7px solid #3a2216; border-radius:10px; box-shadow:inset 0 0 0 1px #5a3524,0 18px 40px rgba(0,0,0,.5);
    background:radial-gradient(circle at 50% 0,rgba(255,122,69,.1),transparent 60%),#241510; }
  body.s-ember.t-hero h1 { margin:-16px -14px 0; padding:22px 14px 2px; font-style:italic; font-size:25px; text-align:center; background:linear-gradient(0deg,#d9480f,#ff7a45 60%,#ffb86b); }
  body.s-ember.t-hero h1::before { content:''; display:block; width:26px; height:32px; margin:0 auto 4px;
    background:${svg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 30"><path d="M12 0C13 7 20 10 20 19a8 8 0 0 1-16 0c0-5 3-7 4-11 1 3 2 4 4 5 1-4 0-8 0-13z" fill="#fff3ea"/></svg>')} center/contain no-repeat; }
  body.s-ember.t-hero .sub { margin:0 -14px 14px; padding:0 14px 14px; text-align:center; font-style:italic; background:#d9480f; }
  body.s-ember .plans-title { text-align:center; font-style:italic; font-size:15px; color:#ffb86b; }
  body.s-ember .plans.grid { display:block; border-top:1px solid #4a2c20; padding-top:4px; }
  body.s-ember .plans.grid .plan { flex-direction:row; align-items:baseline; gap:8px; padding:11px 0; border:0; border-bottom:1px solid rgba(74,44,32,.6); border-radius:0; background:none; }
  body.s-ember .plans.grid .plan-name { order:1; width:auto; flex:0 1 auto; }
  body.s-ember .plans.grid .plan::after { content:''; order:2; flex:1 1 16px; align-self:center; border-bottom:2px dotted #5a3524; }
  body.s-ember.t-bigprice .plans.grid .price { order:3; align-self:baseline; font-size:20px; font-style:italic; font-weight:700; color:#ffb86b; }
  body.s-ember .plans.grid .buy { order:4; min-width:0; padding:5px 11px; background:transparent; color:#ffb86b; border:1px solid #ff7a45; border-radius:999px; font-family:inherit; }
  body.s-ember .plan strong { font-size:16px; }
  body.s-ember .plans.grid .plan.featured { box-shadow:none; border-color:rgba(74,44,32,.6); }
  body.s-ember .plans.grid .plan.featured strong::after { content:' \\2605'; color:#ffb86b; }
  body.s-ember button { border-radius:999px; font-family:inherit; }`,

  // Wimbi: the app-card layout as it is (a two-column grid of cards with a Buy strip), with a fine wave line across the header.
  wimbi: `
  body.s-wimbi.t-modern .plans li.m-plan.featured { background:var(--card); }
  body.s-wimbi .m-hero { background:${svg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 40" preserveAspectRatio="none"><path d="M0 24 Q50 8 100 24 T200 24 T300 24 T400 24" fill="none" stroke="#fff" stroke-opacity=".25" stroke-width="2"/></svg>')} bottom 12px left/100% 30px no-repeat, var(--hero); }`,

  // Nyota: one wide card per bundle, price to the right, a starry header, the popular one glowing.
  nyota: `
  body.s-nyota .m-hero { background:radial-gradient(1.5px 1.5px at 18% 28%,#fff,transparent),radial-gradient(1px 1px at 64% 18%,#fff,transparent),radial-gradient(1.5px 1.5px at 80% 62%,#fff,transparent),
    radial-gradient(1px 1px at 38% 74%,#fff,transparent),radial-gradient(1px 1px at 52% 44%,#dbe4ff,transparent),radial-gradient(1px 1px at 8% 60%,#fff,transparent),var(--hero); }
  body.s-nyota .m-hero::before, body.s-nyota .m-hero::after { display:none; }
  body.s-nyota.t-modern .plans { grid-template-columns:1fr; gap:10px; }
  body.s-nyota.t-modern li.m-plan, body.s-nyota.t-modern li.m-plan:last-child { display:grid; grid-template-columns:1fr auto; grid-template-areas:"dur price" "meta cta";
    align-items:center; gap:4px 12px; padding:15px 16px; border-radius:16px; background:linear-gradient(135deg,#131c31,#1a2748); border:1px solid #24304a; }
  body.s-nyota .m-dur { grid-area:dur; font-size:13px; color:#c9d4f5; }
  body.s-nyota.t-modern .m-price { grid-area:price; justify-self:end; font-size:24px; color:#fff; }
  body.s-nyota .m-meta { grid-area:meta; }
  body.s-nyota .m-cta { grid-area:cta; align-self:center; margin:0; padding:8px 20px; border-radius:999px; }
  body.s-nyota.t-modern .plans li.m-plan.featured { background:linear-gradient(135deg,#131c31,#1a2748); }
  body.s-nyota.t-modern li.m-plan.featured { border:1px solid var(--green); box-shadow:0 0 0 1px var(--green),0 0 26px rgba(124,156,255,.35); }
  body.s-nyota.t-modern .m-plan .badge { left:14px; right:auto; }`,

  // Jua: full-colour tiles in sunset oranges with white type, sun rays across the header.
  jua: `
  body.s-jua .m-hero { background:repeating-conic-gradient(from 0deg at 88% -10%,rgba(255,255,255,.12) 0 7deg,transparent 7deg 18deg),var(--hero); }
  body.s-jua.t-modern li.m-plan, body.s-jua.t-modern li.m-plan:last-child { border:0; color:#fff; background:linear-gradient(160deg,#f76707,#e8590c); box-shadow:0 8px 18px rgba(217,72,15,.25); }
  body.s-jua.t-modern li.m-plan:nth-child(3n+2) { background:linear-gradient(160deg,#f59f00,#f76707); }
  body.s-jua.t-modern li.m-plan:nth-child(3n+3) { background:linear-gradient(160deg,#e8590c,#c2410c); }
  body.s-jua.t-modern .plans li.m-plan.featured { background:linear-gradient(160deg,#e8590c,#c2410c); }
  body.s-jua .m-dur, body.s-jua .m-meta { color:rgba(255,255,255,.88); }
  body.s-jua.t-modern .m-price { color:#fff; font-size:27px; }
  body.s-jua .m-cta { background:#fff; color:#c2410c; }
  body.s-jua.t-modern li.m-plan.featured { border:0; padding:14px 13px 13px; box-shadow:0 0 0 3px #fff,0 0 0 5px #d9480f,0 10px 22px rgba(217,72,15,.3); }
  body.s-jua.t-modern .m-plan .badge { background:#fff; color:#c2410c; }`,
};

/** The CSS of one template's look, or nothing for a template without one (sleek, dark, bold, plain keep their plain look). */
export function skinCss(id) {
  const css = SKINS[id];
  if (!css) return '';
  return `${css}
  @media (prefers-reduced-motion: reduce) { body.skin, body.skin::before, body.skin *, body.skin *::before, body.skin *::after { animation:none !important; } }`;
}

export const hasSkin = (id) => Boolean(SKINS[id]);
