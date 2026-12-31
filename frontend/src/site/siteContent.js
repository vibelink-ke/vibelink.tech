/**
 * Everything the public page on the root domain says, as data. The defaults below are what it shows until the platform
 * owner saves an edit in the admin console (Website tab); a saved edit is stored whole on the server and merged over
 * these section by section, so a section added here later still appears on a site that was saved before it existed.
 */

export const SITE_DEFAULTS = {
  contact: {
    phone: '0112 009 226',
    whatsapp: '254112009226',
    email: 'sales@vibelink.co.ke',
    location: 'Kabarnet, Baringo County, Kenya',
    company: 'Vibelink Telecommunications Ltd',
  },
  announcement: {
    show: true,
    text: 'New: add a MikroTik in one window. Paste the script and PPPoE or Hotspot installs itself.',
    link: '#new',
  },
  hero: {
    title: 'Run your ISP from one screen, and get paid on time',
    subtitle: 'Billing for hotspot and PPPoE internet providers: invoices, M-Pesa and mobile-money matching, router control and a portal your customers can pay from.',
    primaryCta: 'Register free',
    secondaryCta: 'Try the demo',
    note: 'No card needed. Free until the 5th of the month after you register.',
    facts: [
      { title: 'MikroTik', text: 'PPPoE and hotspot installed for you over a tunnel' },
      { title: '5 ways to take M-Pesa', text: 'paybill, till, STK, KopoKopo, bank' },
      { title: '8 countries', text: 'Kenya and seven more, in their own currency' },
      { title: 'Built by an ISP', text: 'in Kabarnet, Baringo, and used there daily' },
    ],
  },
  features: {
    title: 'Everything an ISP needs to run and grow',
    subtitle: 'From the invoice to the router, in one place.',
    items: [
      { title: 'Automated billing', bullets: ['Invoices and renewals raised on their own', 'Reminders by SMS before a line expires', 'Part payments, top-ups and wallet credit'] },
      { title: 'Hotspot and PPPoE', bullets: ['Add a router by pasting one script', 'Speed changes and cut-offs applied at once', 'Fair-use caps that apply themselves'] },
      { title: 'Customer portal', bullets: ['Customers see their balance and invoices', 'Pay with M-Pesa from the same page', 'A speed test measured on their own router'] },
      { title: 'Money that matches', bullets: ['M-Pesa matched to the right account', 'Unmatched payments put in front of you', 'Hotspot money goes straight to your own till'] },
      { title: 'Your team', bullets: ['A login for each cashier and technician', 'A field app with jobs, photos and shifts', 'Installation agreements signed on the phone'] },
      { title: 'Reports', bullets: ['Collections by day, site and channel', 'Who is online on each router, and who owes', 'Customers at risk of leaving, flagged early'] },
    ],
  },
  whatsNew: {
    title: 'New this season',
    subtitle: 'Recent additions, already in every account.',
    items: [
      { title: 'Routers that set themselves up', text: 'Paste the script into a MikroTik, tick PPPoE, Hotspot or both, and it installs on the LAN ports by itself. No router password to type.' },
      { title: 'A wallet for hotspot visitors', text: 'Visitors keep money in a wallet, buy bundles without an M-Pesa prompt each time, send bundles to friends and install it like an app.' },
      { title: 'Speed tests that mean something', text: 'Customers test from the portal, measured on their own router against the speed they pay for.' },
      { title: 'Online sign-up with a coverage check', text: 'New customers check coverage at their location, apply, and land in your leads with the right site.' },
      { title: 'Customer experience score', text: 'Reconnects, short sessions, slow tests and tickets combined, so you see who is unhappy before they leave.' },
      { title: 'Search everything with Ctrl K', text: 'Find a customer, payment, router or ticket from any screen.' },
    ],
  },
  screens: {
    title: 'See the real screens',
    subtitle: 'Made-up customers, the real app. Or open the live demo and click around.',
    images: [
      { src: '/screens/dashboard.png', caption: 'Dashboard' },
      { src: '/screens/clients.png', caption: 'Clients' },
    ],
    demo: { show: true, address: 'demo.vibelink.tech', email: 'demo@vibelink.tech', password: 'demo@123' },
  },
  pricing: {
    title: 'Simple, transparent pricing',
    subtitle: 'Pick how you are billed, and ask us to change it any time. Nothing is charged until the 5th of the month after you register, then a one-off KES 1,000 activation and the monthly fee below.',
    pppoeRate: 15,
    hotspotPercent: 3,
    usageCards: [
      { big: 'KES 15', title: 'per active PPPoE customer, each month', text: 'Only customers active that month count. A suspended customer does not.' },
      { big: '3%', title: 'of your hotspot sales', text: 'Taken from the vouchers you sell that month. Nothing in a month with no sales.' },
      { big: 'KES 1,000', title: 'one-off activation', text: 'Paid once, when your free period ends. No contract and no card; leave whenever you like.' },
    ],
    tiers: [
      { price: 1000, upTo: 10000, when: 'Under KES 10,000 collected a month' },
      { price: 2000, upTo: 20000, when: 'KES 10,000 to 20,000 collected a month' },
      { price: 3000, upTo: null, when: 'Over KES 20,000 collected a month' },
    ],
    footnote: 'Standard rates. If your business fits neither, ask us for a flat monthly fee.',
  },
  countries: {
    title: 'Built for Africa, one country at a time',
    subtitle: 'Each ISP picks its country, so phone numbers, prices and payment methods follow it. Kenya has been running for a long time; the others are newer, so tell us when you register and we will help you switch on and test your payments.',
    items: [
      { name: 'Kenya', currency: 'KES', how: 'M-Pesa paybill and till, STK push, KopoKopo, bank STK push' },
      { name: 'Uganda', currency: 'UGX', how: 'MTN MoMo and Airtel Money direct, or through Yo! Payments, Pesapal or Flutterwave' },
      { name: 'Tanzania', currency: 'TZS', how: 'Vodacom M-Pesa and Airtel Money direct; Tigo Pesa and Halopesa through AzamPay, Pesapal or Flutterwave' },
      { name: 'Rwanda', currency: 'RWF', how: 'MTN MoMo and Airtel Money direct, or through Pesapal or Flutterwave' },
      { name: 'Ghana', currency: 'GHS', how: 'MTN MoMo direct; Telecel and AirtelTigo through Paystack or Flutterwave' },
      { name: 'Nigeria', currency: 'NGN', how: 'Card, bank transfer and USSD through Paystack or Flutterwave' },
      { name: 'Zambia', currency: 'ZMW', how: 'MTN MoMo and Airtel Money direct, or through Pesapal or Flutterwave' },
      { name: 'South Africa', currency: 'ZAR', how: 'Card and bank payments through Paystack or Flutterwave' },
    ],
  },
  steps: {
    title: 'Getting started takes four steps',
    items: [
      { title: 'Register', text: 'Pick a name and a subdomain. It takes a minute.' },
      { title: 'Add a router', text: 'Paste one script into your MikroTik. It connects and sets itself up.' },
      { title: 'Add customers', text: 'Or import the PPPoE accounts already on the router.' },
      { title: 'Get paid', text: 'Connect M-Pesa and let the matching run.' },
    ],
  },
  faq: {
    title: 'Questions people ask first',
    items: [
      { q: 'Do I need a public IP address for my routers?', a: 'No. The router connects out to us over a tunnel, so there is no port forwarding and nothing to open on your side. You paste one script into a MikroTik and it dials in.' },
      { q: 'Which routers does it work with?', a: 'MikroTik. We set up RADIUS, PPPoE, hotspot, DHCP and the firewall rules for you.' },
      { q: 'Can customers pay a way you do not support?', a: 'Yes. Cash, a till with no API or a bank deposit can be recorded by hand against the customer and goes through the same matching as an automatic payment.' },
      { q: 'Whose customers are they?', a: 'Yours. Their details and payments sit in your own account on your own address. We do not contact them.' },
      { q: 'What does it cost to start?', a: 'Nothing up front. Register and use it free until the 5th of the month after you sign up. Then there is a one-off KES 1,000 activation, and you are billed each month as shown above. No card is needed.' },
      { q: 'Is there somebody to ring if it goes wrong?', a: 'Yes. We run an ISP ourselves and use this every day. Call or WhatsApp us on the number below.' },
    ],
  },
  closing: {
    title: 'Ready to run your ISP properly?',
    subtitle: 'Register in a minute, add a router, and start getting paid. Or talk to us first.',
  },
  show: { announcement: true, whatsNew: true, screens: true, pricing: true, countries: true, steps: true, faq: true },
};

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

/** Saved content over the defaults: objects merge key by key, lists and plain values are taken whole when saved. */
export function mergeSite(saved, base = SITE_DEFAULTS) {
  if (!isObj(saved)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(saved)) {
    if (!(k in base)) continue;
    out[k] = isObj(base[k]) && isObj(v) ? mergeSite(v, base[k]) : v ?? base[k];
  }
  return out;
}

/** Only ordinary links: a page anyone can edit through the console must never carry a javascript: address. */
export function safeHref(v) {
  const s = String(v ?? '').trim();
  return /^(https?:\/\/|mailto:|tel:|#|\/(?!\/))/i.test(s) ? s : '#';
}
