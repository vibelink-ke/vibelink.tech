import { pool } from './db.js';

/**
 * The assistant on "Talk to support" (an ISP's staff chatting with the platform owner). It answers only while nobody on
 * the platform owner's team is online, with step-by-step help for the questions ISPs ask most, and hands the
 * conversation to the team when it cannot help. Rule-based, like the customer assistant (chatbot.js): it never makes
 * anything up, it points to the page that does the job.
 */

const TEAM_ONLINE_MINUTES = 3;

/** Someone on the platform owner's team has the app open (the presence heartbeat keeps staff.last_seen current). */
export async function teamOnline(ownerTenantId) {
  const { rows: [r] } = await pool.query(
    `select exists(select 1 from staff where tenant_id=$1 and last_seen > now() - make_interval(mins => $2)) as any`,
    [ownerTenantId, TEAM_ONLINE_MINUTES]);
  return !!r?.any;
}

const say = (chat, body) => pool.query(
  "insert into chat_messages (tenant_id, chat_id, sender, body) values ($1,$2,'bot',$3)", [chat.tenant_id, chat.id, body]);

const SW = /\b(habari|nini|vipi|sijui|naomba|nisaidie|tafadhali|haifanyi|haiwezi|imekataa|wateja|malipo|pesa|kulipa|lipa)\b/i;

// Each topic: what it matches, and the answer. Answers name the page and the steps; they never promise what the
// assistant cannot see.
const TOPICS = [
  {
    key: 'router_add',
    re: /\b(add|connect|new|install|setup|set up|script|ongeza|weka)\b.*\b(router|mikrotik)\b|\b(router|mikrotik)\b.*\b(add|connect|script|setup|set up)\b/i,
    en: 'To add a MikroTik router:\n1. Open Routers and add a router.\n2. Copy the script it shows.\n3. In Winbox, open New Terminal on the router and paste the script.\n4. Tick PPPoE, Hotspot or both. The router connects over the tunnel and sets itself up; no router password is needed.\n5. Wait a minute and refresh Routers: it should show as online.',
    sw: 'Kuongeza router ya MikroTik:\n1. Fungua Routers kisha ongeza router.\n2. Nakili script inayoonyeshwa.\n3. Kwenye Winbox, fungua New Terminal kwenye router na ubandike script.\n4. Chagua PPPoE, Hotspot au zote. Router itaunganishwa yenyewe kupitia tunnel.\n5. Subiri dakika moja kisha onyesha upya Routers: itaonekana online.',
  },
  {
    key: 'router_offline',
    re: /\b(router|mikrotik)\b.*\b(offline|down|not (connecting|showing|online)|disconnected|red)\b|\b(offline|down)\b.*\brouter\b/i,
    en: 'If a router shows offline:\n1. Check the router has internet itself (ping 8.8.8.8 from Winbox → New Terminal).\n2. In Routers, open the router: it shows when it was last seen and what the router says.\n3. If the router was reset or its settings changed, paste the setup script again from Routers.\n4. If many routers went offline at the same time, it is likely on our side: the team will check as soon as they are back.',
    sw: 'Router ikionyesha offline:\n1. Hakikisha router yenyewe ina internet (ping 8.8.8.8 kwenye Winbox → New Terminal).\n2. Kwenye Routers, fungua router: inaonyesha ilionekana mara ya mwisho lini.\n3. Kama router ilirudishwa mwanzo (reset), bandika script tena kutoka Routers.\n4. Router nyingi zikizima kwa wakati mmoja, huenda tatizo ni kwetu: timu itaangalia.',
  },
  {
    key: 'customers_down',
    re: /\b(clients?|customers?|wateja|users?)\b.*\b(can'?t|cannot|not|no)\b.*\b(connect|internet|browse|login|log in)\b|\b(pppoe)\b.*\b(not|fail|drop)/i,
    en: 'If customers cannot connect:\n1. Routers: check their router is online.\n2. Clients: open one affected client and check the account is active and not expired or suspended.\n3. If they paid but still show expired, check Payments → Unmatched: the payment may be waiting to be matched to their account.\n4. If every customer on one router is affected, restart the PPPoE or hotspot service on that router, or paste the setup script again.',
    sw: 'Wateja wakishindwa kuunganishwa:\n1. Routers: hakikisha router yao iko online.\n2. Clients: fungua mteja mmoja uone kama akaunti iko active, haijaisha muda wala kusimamishwa.\n3. Kama walilipa lakini bado imeisha muda, angalia Payments → Unmatched.\n4. Wateja wote wa router moja wakiathirika, anzisha upya huduma ya PPPoE au hotspot kwenye router hiyo.',
  },
  {
    key: 'payment_missing',
    re: /\b(payment|paid|mpesa|m-pesa|malipo|pesa|amelipa|walilipa|wamelipa)\b.*\b(not|missing|didn'?t|reflect|show|haijaingia|hayajaingia|haionekani|hayaonekani|haijafika|hayajafika)|\bunmatched\b/i,
    en: 'If a customer paid but it does not show:\n1. Payments → Unmatched: payments that came in but did not match an account wait here. Open one and pick the right client.\n2. Payments → Failed STK: prompts the customer did not finish.\n3. Payments → All transactions: search the M-Pesa code.\n4. Most unmatched payments are a wrong account number. Tell customers to use the account number shown in their portal.',
    sw: 'Mteja akilipa na malipo yasionekane:\n1. Payments → Unmatched: malipo yasiyolingana na akaunti yanasubiri hapa. Fungua kisha chagua mteja sahihi.\n2. Payments → Failed STK: maombi ambayo mteja hakumaliza.\n3. Payments → All transactions: tafuta code ya M-Pesa.\n4. Mara nyingi ni namba ya akaunti isiyo sahihi.',
  },
  {
    key: 'gateway',
    re: /\b(daraja|paybill|till|gateway|stk|kopokopo|flutterwave|paystack|mtn|airtel|pesapal|azampay)\b/i,
    en: 'Payment gateways are under Settings → Payment gateways. The page shows the methods for your country, best first:\n1. Pick a method and add it.\n2. Paste the keys from the provider (for Daraja: consumer key, consumer secret and passkey).\n3. Press Test to check the keys.\n4. Tick whether it takes PPPoE, hotspot or both.\nNo API of your own? In Kenya, "Till / Bank" lets the platform send the prompt and the money still goes straight to your till.',
    sw: 'Njia za malipo ziko Settings → Payment gateways. Ukurasa unaonyesha njia za nchi yako:\n1. Chagua njia na uiongeze.\n2. Bandika funguo (keys) kutoka kwa mtoa huduma.\n3. Bonyeza Test kuhakikisha.\n4. Chagua kama ni ya PPPoE, hotspot au zote.\nHuna API? Kenya, "Till / Bank" inatuma ombi na pesa inaenda moja kwa moja kwa till yako.',
  },
  {
    key: 'sms',
    re: /\b(sms|messages?|ujumbe|sender id|bulk)\b/i,
    en: 'SMS:\n1. Settings → SMS gateways: use your own provider, or the platform\'s gateway.\n2. On the platform gateway, your balance and "buy credit" are on the same tab; credit is paid by M-Pesa.\n3. If messages stop, check the balance first, then the delivery log under Messaging.\n4. Wording is under Settings → Message templates.',
    sw: 'SMS:\n1. Settings → SMS gateways: tumia mtoa huduma wako au wa platform.\n2. Kwa gateway ya platform, salio na kununua credit viko hapo hapo; unalipa kwa M-Pesa.\n3. SMS zikikoma, angalia salio kwanza, kisha Messaging.\n4. Maneno ya ujumbe yako Settings → Message templates.',
  },
  {
    key: 'licence',
    re: /\b(licen[cs]e|subscription|invoice from you|our bill|bill|charges?|fee|read.?only|expired account|renew|pay (you|vibelink|the platform)|ada|kulipia system)\b/i,
    en: 'Your licence and bills are under Licence & billing:\n1. It shows what is due and how it was worked out (active PPPoE customers and hotspot sales).\n2. Press Pay now to pay by M-Pesa or your country\'s method.\n3. Once paid, a read-only account opens again within a minute or two.\nIf a figure looks wrong, say which month and the team will check it.',
    sw: 'Leseni na bili ziko Licence & billing:\n1. Inaonyesha kiasi kinachodaiwa na kilivyohesabiwa.\n2. Bonyeza Pay now kulipa kwa M-Pesa.\n3. Ukishalipa, akaunti inafunguka tena ndani ya dakika moja au mbili.\nKama kiasi si sahihi, taja mwezi na timu itaangalia.',
  },
  {
    key: 'hotspot',
    re: /\b(hotspot|voucher|vocha|login page|captive|portal|bundle)\b/i,
    en: 'Hotspot:\n1. Hotspot → settings: payment method, voucher rules and the login page.\n2. Internet tariffs: the packages and prices visitors see.\n3. Vouchers can be made in bulk and printed from the Hotspot page.\n4. If the login page does not open on a phone, paste the router setup script again: it sets the walled garden for you.',
    sw: 'Hotspot:\n1. Hotspot → settings: njia ya malipo, sheria za vocha na ukurasa wa kuingia.\n2. Internet tariffs: vifurushi na bei.\n3. Vocha zinaweza kutengenezwa kwa wingi na kuchapishwa.\n4. Ukurasa wa kuingia usipofunguka, bandika script ya router tena.',
  },
  {
    key: 'clients',
    re: /\b(import|add|new|register)\b.*\b(clients?|customers?|pppoe|users?|wateja)\b/i,
    en: 'Clients:\n1. Clients → add a client: name, phone, package and router.\n2. Already have PPPoE accounts on the router? Import them from the router instead of typing them.\n3. Each client gets an account number they pay with.',
    sw: 'Wateja:\n1. Clients → ongeza mteja: jina, simu, kifurushi na router.\n2. Una akaunti za PPPoE kwenye router tayari? Zilete (import) kutoka kwa router.\n3. Kila mteja anapata namba ya akaunti ya kulipia.',
  },
  {
    key: 'whatsapp',
    re: /\bwhats ?app\b/i,
    en: 'To send messages from your own WhatsApp number: Settings → WhatsApp. Open "Step-by-step guide" there; it walks through Meta\'s setup. Customers\' WhatsApp replies then come into Live support.',
    sw: 'Kutuma ujumbe kwa namba yako ya WhatsApp: Settings → WhatsApp. Fungua "Step-by-step guide" hapo. Majibu ya wateja yataingia Live support.',
  },
  {
    key: 'staff',
    re: /\b(staff|cashier|technician|employee|role|permission|access|wafanyakazi)\b/i,
    en: 'Staff & roles: invite each person with their own login and role. The permission matrix there sets exactly what each role can see and do.',
    sw: 'Staff & roles: alika kila mtu na login yake na cheo (role). Jedwali la ruhusa linaamua kila cheo kinaona na kufanya nini.',
  },
  {
    key: 'login',
    re: /\b(password|login|log in|sign in|2fa|two.?step|authenticator|code|locked)\b/i,
    en: 'Sign-in help:\n1. Forgot password: use "Forgot password" on the sign-in page.\n2. Lost the two-step code phone: the account owner can reset it for a staff member under Staff & roles.\n3. If the owner is locked out, write here and the team will verify you and help.',
    sw: 'Kuingia:\n1. Umesahau nenosiri: tumia "Forgot password" kwenye ukurasa wa kuingia.\n2. Umepoteza simu ya code: mmiliki wa akaunti anaweza kuirudisha kwenye Staff & roles.\n3. Mmiliki akifungiwa nje, andika hapa na timu itakusaidia.',
  },
];

const GREETING = /^(hi+|hello|hey|habari\w*|mambo|sasa|niaje|hujambo|good (morning|afternoon|evening))[\s!.,]*$/i;
const THANKS = /^(thanks?|thank you|asante\w*|ok(ay)?|sawa|fine|done)[\s!.,]*$/i;
const WANTS_PERSON = /\b(person|human|agent|someone|somebody|call me|talk to|mtu|binadamu)\b/i;

/**
 * An ISP's message arrived on a support chat. Answers only when nobody from the team is online.
 * chat = { id, tenant_id (the platform owner's tenant), bot_state }.
 */
export async function assist(chat, text, { isNew }) {
  if (await teamOnline(chat.tenant_id)) return;
  const state = { greeted: false, handed: false, topics: [], ...(chat.bot_state ?? {}) };
  const sw = SW.test(text);
  const t = String(text ?? '').trim();
  try {
    if (!state.greeted) {
      state.greeted = true;
      await say(chat, sw
        ? 'Habari! Timu yetu haipo mtandaoni kwa sasa. Mimi ni msaidizi: nitajaribu kukusaidia, na timu itajibu hapa ikirudi.'
        : "Hi! Our team isn't online right now. I'm the assistant: I'll try to help, and the team will reply here when they're back.");
      if (isNew && GREETING.test(t)) {
        await say(chat, sw
          ? 'Niambie tatizo lako, kwa mfano: router iko offline, malipo hayaonekani, SMS hazitumwi, au jinsi ya kulipia leseni.'
          : 'Tell me what you need, for example: a router is offline, a payment is not showing, SMS are not sending, or how to pay the licence.');
        return;
      }
    }
    if (THANKS.test(t)) return;
    if (WANTS_PERSON.test(t)) {
      if (!state.handed) {
        state.handed = true;
        await say(chat, sw ? 'Sawa. Nimeiarifu timu; watajibu hapa wakirudi. Unaweza pia kutuma WhatsApp kwa kitufe kilicho juu.'
          : "Okay. I've told the team; they will answer here when they're back. You can also message us on WhatsApp with the button at the top.");
      }
      return;
    }
    const hit = TOPICS.find((x) => x.re.test(t));
    if (hit) {
      if (!state.topics.includes(hit.key)) state.topics.push(hit.key);
      await say(chat, sw ? hit.sw : hit.en);
      await say(chat, sw ? 'Je, hilo limesaidia? Kama bado, eleza zaidi na timu itaangalia.' : "Did that help? If not, tell me more and the team will look at it.");
      return;
    }
    if (!state.handed) {
      state.handed = true;
      await say(chat, sw
        ? 'Sina jibu la uhakika kwa hilo. Nimeiacha kwa timu; watajibu hapa wakirudi, na utaona alama nyekundu kwenye kitufe cha msaada.'
        : "I don't have a sure answer for that. I've left it for the team; they'll reply here when they're back, and you'll see a red badge on the support button.");
    }
  } finally {
    await pool.query('update live_chats set bot_state=$2 where id=$1', [chat.id, JSON.stringify(state)]);
  }
}
