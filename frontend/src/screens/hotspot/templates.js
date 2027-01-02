/** Captive-portal templates. Each also has a look of its own on the real page (backend/src/hotspot-skins.js), which the preview shows. */
export const BASE_TEMPLATES = [
  {
    id: 'kadogo', name: 'Kadogo', bg: '#12211d', accent: '#2fbf8f', tile: '#23332e', line: '#3c4f48',
    text: '#eaf3ef', muted: '#8fa79c', isList: true, hasBigCta: true,
    desc: 'Dark, price-first rows: the price is a big block you tap', bestFor: 'Best for KES 10–50 walk-up buyers',
  },
  {
    id: 'duka', name: 'Duka', bg: '#ffffff', accent: '#0f7a5f', tile: '#eef1ee', line: '#c9cec6',
    text: '#161a17', muted: '#8a9186', isList: true, hasCodeBox: true, hasBanner: true,
    desc: 'A till receipt: monospace, torn edges, dotted price lines', bestFor: 'Best for shops selling printed codes',
  },
  {
    id: 'soko', name: 'Soko', bg: '#f7f8f5', accent: '#0f7a5f', tile: '#e6eae6', line: '#c9cec6',
    text: '#161a17', muted: '#8a9186', isGrid: true, hasBigCta: true,
    desc: 'Market price tags: punched tags, huge prices in a grid', bestFor: 'Best when you run 6+ plans',
  },
  {
    id: 'sponsored', name: 'Sponsored', bg: '#ffffff', accent: '#c9a227', tile: '#eef1ee', line: '#c9cec6',
    text: '#161a17', muted: '#8a9186', hasBanner: true, isList: true,
    desc: 'Magazine advert: serif italics, framed "Brought to you by" slot', bestFor: 'Best for advertiser-funded hotspots',
  },
  {
    id: 'mwanga', name: 'Mwanga', bg: '#ffffff', accent: '#a5451f', tile: '#f7e2dc', line: '#d9b6aa',
    text: '#161a17', muted: '#7d5b50', isList: true, hasBigCta: true,
    desc: 'Big chunky buttons: every bundle is one solid button', bestFor: 'Best for older phones and first-time buyers',
  },
  {
    id: 'rahisi', name: 'Rahisi', bg: '#f4f4f2', accent: '#12211d', tile: '#e4e4e0', line: '#b9b9b3',
    text: '#161a17', muted: '#7a7a74', isList: true,
    desc: 'Easy to read: large type, tick circles, strong contrast', bestFor: 'Best for low vision and older customers',
  },
  {
    id: 'kijani', name: 'Kijani', bg: '#eef4f1', accent: '#0f7a5f', tile: '#dfeae4', line: '#b6c9c0',
    text: '#12211d', muted: '#6d8579', hasBanner: true, isGrid: true,
    desc: 'Leaves: leaf-cut tiles and a leaf logo, soft greens', bestFor: 'Best for established ISP brands',
  },
  {
    id: 'bingwa', name: 'Bingwa', bg: '#1b2430', accent: '#c9a227', tile: '#2a3542', line: '#42505f',
    text: '#eef2f6', muted: '#93a3b3', isList: true, hasBigCta: true,
    desc: 'Champion tiers: monthly bundle as a big "Best value" card', bestFor: 'Best for business and monthly buyers',
  },
  {
    id: 'aurora', name: 'Aurora', bg: 'linear-gradient(160deg,#0b1e2d 0%,#12333f 55%,#0f4c5c 100%)',
    accent: '#22d3ee', tile: '#123244', line: '#2b4a58', text: '#eef6f7', muted: '#9fc1c9',
    isList: true, hasBigCta: true, hasBanner: true,
    desc: 'Aurora: drifting background, glowing card, gradient title', bestFor: 'Best for urban, youth-focused hotspots',
  },
  {
    id: 'citrus', name: 'Citrus', bg: 'linear-gradient(160deg,#fff7ed 0%,#ffe8d6 100%)',
    accent: '#ff6b35', tile: '#fff1e4', line: '#f3d9c4', text: '#241c14', muted: '#8a6a52',
    isGrid: true, hasBanner: true,
    desc: 'Stickers: tilted outlined tiles, price on a round sticker', bestFor: 'Best for cafes and lifestyle brands',
  },
  {
    id: 'noir', name: 'Noir', bg: '#0a0a0a', accent: '#d4af37', tile: '#1c1c1c', line: '#333333',
    text: '#f5f5f0', muted: '#a3a396', isList: true, hasBanner: true,
    desc: 'Art deco: thin gold frame, spaced capitals, italic prices', bestFor: 'Best for premium or luxury-branded hotspots',
  },
  {
    id: 'blush', name: 'Blush', bg: 'linear-gradient(160deg,#fff0f3 0%,#ffe0e9 100%)',
    accent: '#e0567c', tile: '#ffe8ee', line: '#f2c3d1', text: '#3a1f26', muted: '#8c6570',
    isGrid: true, hasBanner: true,
    desc: 'Soft 3-D: pillowy pink tiles that press in on tap', bestFor: 'Best for boutiques, salons and lifestyle spots',
  },
  {
    id: 'ocean', name: 'Ocean', bg: 'linear-gradient(160deg,#03182e 0%,#0a3d62 60%,#1e6091 100%)',
    accent: '#38bdf8', tile: '#0d2f4d', line: '#1e4b6e', text: '#eaf6ff', muted: '#8fb8d1',
    isList: true, hasBigCta: true, hasBanner: true,
    desc: 'Waves: deep-sea header ending in a wave, bubble prices', bestFor: 'Best for coastal or marine-themed spots',
  },
  {
    id: 'mango', name: 'Mango', bg: '#fff8e1', accent: '#ffb300', tile: '#fff1c2', line: '#f0dca0',
    text: '#3a2a00', muted: '#8a7245', isList: true, hasCodeBox: true,
    desc: 'Neo-brutalist: thick black outlines, hard shadows, bold caps', bestFor: 'Best for daytime, high-visibility signage',
  },
  {
    id: 'slate', name: 'Slate', bg: '#eef1f4', accent: '#3b5875', tile: '#e0e6ea', line: '#c3ccd3',
    text: '#1c2733', muted: '#71818f', isList: true,
    desc: 'Price table: dark title bar, column heads, striped rows', bestFor: 'Best for corporate and enterprise clients',
  },
  {
    id: 'forest', name: 'Forest', bg: 'linear-gradient(160deg,#08210f 0%,#123a1e 60%,#1d5a30 100%)',
    accent: '#4ade80', tile: '#153a1e', line: '#2b5c39', text: '#eef7ee', muted: '#8fbf9c',
    isList: true, hasBigCta: true, hasBanner: true,
    desc: 'Trail: bundles as stops on a line, mountain over the title', bestFor: 'Best for eco-lodges and rural ISPs',
  },
  {
    id: 'candy', name: 'Candy', bg: 'linear-gradient(135deg,#ff6ec4 0%,#7873f5 100%)',
    accent: '#ff2d95', tile: '#f7e9fb', line: '#e6c9ef', text: '#241436', muted: '#8a6f96',
    isGrid: true, hasBanner: true,
    desc: 'Jelly sweets: each tile its own glossy colour, springy', bestFor: 'Best for youth hangouts and gaming spots',
  },
  // New layouts, not only new colours (same flags as hotspot-portal.js's TEMPLATES): hasHero a coloured header band, isFeatured a "Popular"
  // bundle, isPills rounded bundle rows, cols3 a three-column grid, glass a frosted card, centered centred titles, bigPrice large prices.
  {
    id: 'sunrise', name: 'Sunrise', bg: 'linear-gradient(160deg,#fff5eb 0%,#ffe1c7 100%)', accent: '#d9480f', tile: '#ffffff', line: '#f2d2b6',
    text: '#2b1a0e', muted: '#8a6a52', isList: true, hasBigCta: true, hasHero: true, isFeatured: true,
    desc: 'Sunrise: a rising sun behind the title, "Popular" glowing', bestFor: 'Best for nudging buyers to a mid-price bundle',
  },
  {
    id: 'midnight', name: 'Midnight', bg: 'linear-gradient(160deg,#0f0c29 0%,#302b63 55%,#24243e 100%)', accent: '#a78bfa', tile: 'rgba(255,255,255,.08)', line: 'rgba(255,255,255,.18)',
    text: '#f1efff', muted: '#b9b3e6', isGrid: true, glass: true, isFeatured: true, bigPrice: true,
    desc: 'Night sky: stars behind frosted glass, gradient prices', bestFor: 'Best for night spots and lounges',
  },
  {
    id: 'safari', name: 'Safari', bg: '#f6efe3', accent: '#9a5517', tile: '#fffaf2', line: '#e3d3bb',
    text: '#2e2416', muted: '#857256', isList: true, isPills: true, hasBanner: true,
    desc: 'Safari pass: each bundle a ticket stub with cut-out notches', bestFor: 'Best for lodges, camps and rural towns',
  },
  {
    id: 'neon', name: 'Neon', bg: '#05070d', accent: '#00e5a0', tile: '#0b1020', line: '#1d2a44',
    text: '#e6f1ff', muted: '#8fa3c0', isGrid: true, cols3: true, bigPrice: true,
    desc: 'Terminal: monospace, blinking cursor, glowing 3-column tiles', bestFor: 'Best for gaming spots and many short bundles',
  },
  {
    id: 'minimal', name: 'Minimal', bg: '#ffffff', accent: '#111111', tile: '#ffffff', line: '#e2e2e2',
    text: '#111111', muted: '#777777', isList: true, isPills: true, centered: true,
    desc: 'Swiss minimal: big light headline, thin rules, outlined buttons', bestFor: 'Best for clean, premium brands',
  },
  {
    id: 'royal', name: 'Royal', bg: 'linear-gradient(160deg,#f3eefe 0%,#e6dcfb 100%)', accent: '#6d28d9', tile: '#ffffff', line: '#d9ccf5',
    text: '#21143d', muted: '#7a6a9c', isGrid: true, hasHero: true, isFeatured: true,
    desc: 'Royal invitation: crown, book serif, double-framed tiles', bestFor: 'Best for hotels and conference venues',
  },
  {
    id: 'lagoon', name: 'Lagoon', bg: 'linear-gradient(160deg,#0e7490 0%,#155e75 50%,#164e63 100%)', accent: '#5eead4', tile: 'rgba(255,255,255,.08)', line: 'rgba(255,255,255,.2)',
    text: '#ecfeff', muted: '#a5d8e0', isList: true, glass: true, isPills: true, hasBigCta: true,
    desc: 'Lagoon: bubbles rising behind frosted teal pills', bestFor: 'Best for beaches, pools and resorts',
  },
  {
    id: 'ember', name: 'Ember', bg: '#1a0f0a', accent: '#ff7a45', tile: '#241510', line: '#4a2c20',
    text: '#fff3ea', muted: '#c4a593', isGrid: true, hasHero: true, isFeatured: true, bigPrice: true,
    desc: 'Bar menu board: wooden frame, flame, dotted price lines', bestFor: 'Best for bars, grills and late-night spots',
  },
  // The modern layout (hotspot-portal.js modern: true): gradient header, bundle cards first, pay in a slide-up sheet, voucher code in its
  // own card below. Previewed as the real page (PortalDesign shows it in a frame), since its layout is its own.
  {
    id: 'wimbi', name: 'Wimbi (new)', bg: '#eef3f1', accent: '#0f7a5f', tile: '#ffffff', line: '#dde5e1', text: '#10201b', muted: '#6b7a73',
    modern: true, isGrid: true, isFeatured: true,
    desc: 'App cards: green gradient header, two-column cards, slide-up pay', bestFor: 'Best all-round, works for any hotspot',
  },
  {
    id: 'nyota', name: 'Nyota (new)', bg: '#0b1220', accent: '#7c9cff', tile: '#131c31', line: '#24304a', text: '#e8eefc', muted: '#8d9bbd',
    modern: true, isGrid: true, isFeatured: true,
    desc: 'Starry dark: one wide card per bundle, glowing "Popular"', bestFor: 'Best for lounges, gaming and night spots',
  },
  {
    id: 'jua', name: 'Jua (new)', bg: '#fff6ee', accent: '#d9480f', tile: '#ffffff', line: '#f1dccb', text: '#2a160a', muted: '#8a6a52',
    modern: true, isGrid: true, isFeatured: true,
    desc: 'Sunset tiles: full orange tiles, sun rays in the header', bestFor: 'Best for cafés, shops and busy walk-in spots',
  },
];
