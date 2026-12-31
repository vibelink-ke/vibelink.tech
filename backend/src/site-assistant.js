import { pool } from './db.js';

/**
 * The assistant on the platform's own website (the root domain): a prospective ISP asking about Vibelink. It answers
 * only while nobody on the platform owner's team is online, from what the website itself says: the saved edit in the
 * admin console (platform_site), or these defaults, which mirror frontend/src/site/siteContent.js. So a price changed
 * on the website is the price the assistant quotes. When it is not sure, it leaves the question for the team.
 */
const DEFAULTS = {
  contact: { phone: '0112 009 226', whatsapp: '254112009226', email: 'sales@vibelink.co.ke' },
  screens: { demo: { show: true, address: 'demo.vibelink.tech' } },
  pricing: {
    subtitle: 'Nothing is charged until the 5th of the month after you register, then a one-off KES 1,000 activation and the monthly fee.',
    usageCards: [
      { big: 'KES 15', title: 'per active PPPoE customer, each month' },
      { big: '3%', title: 'of your hotspot sales' },
      { big: 'KES 1,000', title: 'one-off activation' },
    ],
    tiers: [
      { price: 1000, when: 'Under KES 10,000 collected a month' },
      { price: 2000, when: 'KES 10,000 to 20,000 collected a month' },
      { price: 3000, when: 'Over KES 20,000 collected a month' },
    ],
    footnote: 'Standard rates. If your business fits neither, ask us for a flat monthly fee.',
  },
  countries: { items: ['Kenya', 'Uganda', 'Tanzania', 'Rwanda', 'Ghana', 'Nigeria', 'Zambia', 'South Africa'].map((name) => ({ name })) },
  steps: { items: [
    { title: 'Register', text: 'Pick a name and a subdomain. It takes a minute.' },
    { title: 'Add a router', text: 'Paste one script into your MikroTik. It connects and sets itself up.' },
    { title: 'Add customers', text: 'Or import the PPPoE accounts already on the router.' },
    { title: 'Get paid', text: 'Connect M-Pesa and let the matching run.' },
  ] },
  faq: { items: [] },
};

async function site() {
  const row = await pool.query('select content from platform_site where id = 1').then((r) => r.rows[0]).catch(() => null);
  const saved = row?.content ?? {};
  const out = {};
  for (const k of Object.keys(DEFAULTS)) out[k] = { ...DEFAULTS[k], ...(saved[k] && typeof saved[k] === 'object' ? saved[k] : {}) };
  return out;
}

const say = (chat, body) => pool.query("insert into chat_messages (tenant_id, chat_id, sender, body) values ($1,$2,'bot',$3)", [chat.tenant_id, chat.id, body]);
const root = () => (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();

const STOP = new Set('the a an and or of to in on for is are do does i you we it my your our can how what with be at by from this that there have has any not no'.split(' '));
const words = (s) => String(s ?? '').toLowerCase().match(/[a-z0-9]+/g)?.filter((w) => w.length > 2 && !STOP.has(w)) ?? [];

const TOPICS = [
  {
    re: /\b(price|prices|pricing|cost|costs|charge|charges|how much|fee|fees|pay you|bei|gharama|monthly|subscription)\b/i,
    answer: (S) => {
      const p = S.pricing;
      const cards = (p.usageCards ?? []).map((c) => `• ${c.big} ${c.title}`).join('\n');
      const tiers = (p.tiers ?? []).length ? `\n\nOr a fixed monthly fee by how much you collect:\n${p.tiers.map((t) => `• KES ${Number(t.price).toLocaleString('en-KE')}: ${t.when}`).join('\n')}` : '';
      return `Pricing:\n${cards}${tiers}\n\n${p.subtitle ?? ''}${p.footnote ? `\n${p.footnote}` : ''}`.trim();
    },
  },
  {
    re: /\b(register|sign ?up|signup|start|get started|trial|free|open an account|create an account|join|jisajili)\b/i,
    answer: (S) => `Getting started:\n${(S.steps.items ?? []).map((s, i) => `${i + 1}. ${s.title}: ${s.text}`).join('\n')}\n\nRegister here: https://${root()}/signup`,
  },
  {
    re: /\b(demo|try it|try first|test it|see it|screens|screenshots)\b/i,
    answer: (S) => (S.screens?.demo?.show !== false && S.screens?.demo?.address
      ? `You can click around the live demo, with made-up customers: https://${String(S.screens.demo.address).replace(/^https?:\/\//, '')}\nThe sign-in for it is shown on the website, under "See the real screens".`
      : 'The website shows the real screens under "See the real screens". Ask here and the team can walk you through it.'),
  },
  {
    re: /\b(country|countries|uganda|tanzania|rwanda|ghana|nigeria|zambia|south africa|malawi|ethiopia|cameroon|currency|outside kenya)\b/i,
    answer: (S) => `We serve ${(S.countries.items ?? []).map((c) => c.name).join(', ')}. Each ISP picks its country, so phone numbers, prices and payment methods follow it. The website's "Countries" section lists how customers pay in each.`,
  },
  {
    re: /\b(mikrotik|router|routers|radius|public ip|tunnel|winbox)\b/i,
    answer: () => 'It works with MikroTik. You paste one script into the router and it connects out to us over a tunnel, so no public IP and no port forwarding. PPPoE, hotspot, RADIUS and the firewall rules are set up for you.',
  },
  {
    re: /\b(mpesa|m-pesa|paybill|till|stk|mobile money|payments?|daraja|reconcil\w*|match\w*)\b/i,
    answer: () => 'Customers pay by M-Pesa (paybill, till or a prompt to their phone) or mobile money outside Kenya. Payments are matched to the right customer automatically, and anything that does not match is put in front of you. Hotspot money goes straight to your own till.',
  },
  {
    re: /\b(hotspot|voucher|vouchers|pppoe|portal|captive)\b/i,
    answer: () => 'Both hotspot and PPPoE: hotspot visitors buy bundles by M-Pesa on the login page and get connected straight away; PPPoE customers get invoices, SMS reminders and a portal to pay from. Speed changes and cut-offs apply on the router at once.',
  },
  {
    re: /\b(contact|call|phone|whatsapp|email|talk|person|human|someone|sales)\b/i,
    answer: (S) => `You can reach the team on ${S.contact.phone ? `${S.contact.phone} (call)` : 'the number on the website'}${S.contact.whatsapp ? ', on WhatsApp with the button at the top of this chat' : ''}${S.contact.email ? `, or at ${S.contact.email}` : ''}. Leave your question here too and they will answer when they are back.`,
  },
];

/** A website visitor's chat: the hello when it opens, then an answer per message, only while the team is offline. */
export async function siteAssist(chat, text, { first = false } = {}) {
  const S = await site();
  const state = { handed: false, ...(chat.bot_state ?? {}) };
  try {
    if (first) {
      await say(chat, "Hi! I'm Vibelink's assistant. Our team isn't online right now, so I'll answer what I can, and they will reply here when they're back.\nAsk me about pricing, getting started, the demo, routers, payments or countries.");
      return;
    }
    const t = String(text ?? '').trim();
    if (/^(hi+|hello|hey|habari\w*|mambo|good (morning|afternoon|evening)|thanks?|thank you|asante\w*|ok(ay)?|sawa)[\s!.,]*$/i.test(t)) return;
    // The website's own questions and answers first: they are what the owner wrote.
    const asked = new Set(words(t));
    let best = null;
    for (const f of S.faq.items ?? []) {
      const hits = words(f.q).filter((w) => asked.has(w)).length;
      if (hits >= 2 && (!best || hits > best.hits)) best = { hits, f };
    }
    if (best) { await say(chat, best.f.a); return; }
    const topic = TOPICS.find((x) => x.re.test(t));
    if (topic) { await say(chat, topic.answer(S)); return; }
    if (!state.handed) {
      state.handed = true;
      await say(chat, "I don't have a sure answer for that, so I've left it for the team. They'll reply here when they're back. You can also WhatsApp us with the button at the top.");
    }
  } finally {
    await pool.query('update live_chats set bot_state=$2 where id=$1', [chat.id, JSON.stringify(state)]).catch(() => {});
  }
}

/** What the website says, merged over the defaults (for /chat/info's WhatsApp number). */
export const siteContent = site;
