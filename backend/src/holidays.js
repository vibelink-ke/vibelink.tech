import { pool } from './db.js';

/**
 * Public holidays in the countries the platform serves, and a greeting written for each. Used to send customers a
 * holiday SMS from their ISP (Messaging → Holiday greetings) and, on the platform, to greet the ISPs themselves.
 *
 * Fixed dates are listed per country; Easter (Western and Ethiopian Orthodox) is worked out for the year; the two
 * Eids follow the moon, so their dates are a table that is approximate by a day — the ISP sees every date before it
 * goes and can switch any holiday off.
 */

/** Western Easter Sunday for a year (Gregorian computus). */
function easter(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(y, month - 1, day));
}
/** Ethiopian (Orthodox) Easter: the Julian computus, moved onto the Gregorian calendar (+13 days, 1900–2099). */
function orthodoxEaster(y) {
  const a = y % 4, b = y % 7, c = y % 19, d = (19 * c + 15) % 30, e = (2 * a + 4 * b - d + 34) % 7;
  const month = Math.floor((d + e + 114) / 31), day = ((d + e + 114) % 31) + 1;
  return new Date(Date.UTC(y, month - 1, day + 13));
}
const plusDays = (dt, n) => new Date(dt.getTime() + n * 86400000);
const ymd = (dt) => dt.toISOString().slice(0, 10);

/** Eid al-Fitr and Eid al-Adha (approximate: the actual day depends on the moon sighting). */
const EIDS = {
  2026: { fitr: '2026-03-20', adha: '2026-05-27' },
  2027: { fitr: '2027-03-10', adha: '2027-05-17' },
  2028: { fitr: '2028-02-27', adha: '2028-05-05' },
  2029: { fitr: '2029-02-14', adha: '2029-04-24' },
  2030: { fitr: '2030-02-04', adha: '2030-04-13' },
};

// [id, name, 'MM-DD' | 'easter-2' | 'easter+1' | 'oeaster' | 'eid_fitr' | 'eid_adha']
const COMMON = [['new_year', 'New Year', '01-01'], ['labour', 'Labour Day', '05-01']];
const XMAS = [['christmas', 'Christmas', '12-25']];
const BOXING = [['boxing', 'Boxing Day', '12-26']];
const EASTER = [['good_friday', 'Good Friday', 'easter-2'], ['easter_monday', 'Easter Monday', 'easter+1']];
const EID_FITR = [['eid_fitr', 'Eid al-Fitr', 'eid_fitr']];
const EID_ADHA = [['eid_adha', 'Eid al-Adha', 'eid_adha']];

const CALENDAR = {
  KE: [...COMMON, ...XMAS, ...BOXING, ...EASTER, ...EID_FITR,
    ['madaraka', 'Madaraka Day', '06-01'], ['mashujaa', 'Mashujaa Day', '10-20'], ['jamhuri', 'Jamhuri Day', '12-12']],
  UG: [...COMMON, ...XMAS, ...BOXING, ...EASTER, ...EID_FITR, ...EID_ADHA,
    ['womens_day', "Women's Day", '03-08'], ['martyrs', "Martyrs' Day", '06-03'], ['heroes', "Heroes' Day", '06-09'],
    ['independence', 'Independence Day', '10-09']],
  TZ: [...COMMON, ...XMAS, ...BOXING, ...EASTER, ...EID_FITR, ...EID_ADHA,
    ['union', 'Union Day', '04-26'], ['saba_saba', 'Saba Saba', '07-07'], ['nane_nane', 'Nane Nane', '08-08'],
    ['independence', 'Independence Day', '12-09']],
  RW: [...COMMON, ...XMAS, ...BOXING, ...EASTER, ...EID_FITR,
    ['heroes', "Heroes' Day", '02-01'], ['independence', 'Independence Day', '07-01'], ['liberation', 'Liberation Day', '07-04']],
  GH: [...COMMON, ...XMAS, ...BOXING, ...EASTER, ...EID_FITR, ...EID_ADHA,
    ['independence', 'Independence Day', '03-06'], ['founders', "Founders' Day", '08-04']],
  NG: [...COMMON, ...XMAS, ...BOXING, ...EASTER, ...EID_FITR, ...EID_ADHA,
    ['democracy', 'Democracy Day', '06-12'], ['independence', 'Independence Day', '10-01']],
  ZM: [...COMMON, ...XMAS, ...EASTER,
    ['womens_day', "Women's Day", '03-08'], ['youth', 'Youth Day', '03-12'], ['africa_day', 'Africa Day', '05-25'],
    ['independence', 'Independence Day', '10-24']],
  ZA: [['new_year', 'New Year', '01-01'], ...XMAS, ...EASTER.slice(0, 1), ['family_day', 'Family Day', 'easter+1'],
    ['freedom', 'Freedom Day', '04-27'], ['workers', "Workers' Day", '05-01'], ['youth', 'Youth Day', '06-16'],
    ['womens_day', "Women's Day", '08-09'], ['heritage', 'Heritage Day', '09-24'], ['reconciliation', 'Day of Reconciliation', '12-16'],
    ['goodwill', 'Day of Goodwill', '12-26']],
  MW: [...COMMON, ...XMAS, ...BOXING, ...EASTER, ...EID_FITR,
    ['chilembwe', 'John Chilembwe Day', '01-15'], ['martyrs', "Martyrs' Day", '03-03'], ['kamuzu', 'Kamuzu Day', '05-14'],
    ['independence', 'Independence Day', '07-06']],
  ET: [['genna', 'Genna (Ethiopian Christmas)', '01-07'], ['timket', 'Timket', '01-19'], ['adwa', 'Adwa Victory Day', '03-02'],
    ['fasika', 'Fasika (Easter)', 'oeaster'], ['labour', 'Labour Day', '05-01'], ['enkutatash', 'Enkutatash (Ethiopian New Year)', '09-11'],
    ['meskel', 'Meskel', '09-27'], ...EID_FITR, ...EID_ADHA],
  CM: [...COMMON, ...XMAS, ...EASTER.slice(0, 1), ...EID_FITR, ...EID_ADHA,
    ['youth', 'Youth Day', '02-11'], ['national_day', 'National Day', '05-20']],
  SN: [...COMMON, ...XMAS, ...EASTER.slice(1), ...EID_FITR, ...EID_ADHA,
    ['independence', 'Independence Day', '04-04']],
};

/** The holiday's date in a given year, as YYYY-MM-DD, or null when not known (an Eid beyond the table). */
function dateIn(rule, y) {
  if (/^\d\d-\d\d$/.test(rule)) return `${y}-${rule}`;
  if (rule === 'easter-2') return ymd(plusDays(easter(y), -2));
  if (rule === 'easter+1') return ymd(plusDays(easter(y), 1));
  if (rule === 'oeaster') return ymd(orthodoxEaster(y));
  if (rule === 'eid_fitr' || rule === 'eid_adha') return EIDS[y]?.[rule === 'eid_fitr' ? 'fitr' : 'adha'] ?? null;
  return null;
}

/** The written greeting for a holiday; {company} and {first_name} are filled per customer when sent. */
export function defaultGreeting(id, name) {
  switch (id) {
    case 'christmas': return 'Merry Christmas, {first_name}! Thank you for staying connected with {company} this year. Wishing you and your family joy and peace.';
    case 'new_year': return 'Happy New Year, {first_name}! Thank you for choosing {company}. We wish you a prosperous year ahead, fully connected.';
    case 'boxing': case 'goodwill': return `Happy ${name}, {first_name}! Enjoy the festive season. Warm wishes from all of us at {company}.`;
    case 'eid_fitr': case 'eid_adha': return 'Eid Mubarak, {first_name}! Wishing you and your loved ones peace and blessings. From all of us at {company}.';
    case 'good_friday': return 'Wishing you a peaceful Good Friday, {first_name}. From all of us at {company}.';
    case 'easter_monday': case 'family_day': case 'fasika': return 'Happy Easter, {first_name}! Wishing you and your family a blessed holiday. From all of us at {company}.';
    case 'genna': return 'Melkam Genna, {first_name}! Wishing you a joyful Christmas. From all of us at {company}.';
    case 'enkutatash': return 'Melkam Addis Amet, {first_name}! Happy Ethiopian New Year from all of us at {company}.';
    case 'labour': case 'workers': return `Happy ${name}, {first_name}! Thank you for all your hard work. From all of us at {company}.`;
    default: return `Happy ${name}, {first_name}! Warm wishes from all of us at {company}. Thank you for staying connected with us.`;
  }
}

/** Every holiday of a country between two dates (inclusive), soonest first: [{ id, name, date, year }]. */
export function holidaysBetween(country, fromYmd, toYmd) {
  const list = CALENDAR[String(country || 'KE').toUpperCase()] ?? CALENDAR.KE;
  const out = [];
  for (let y = Number(fromYmd.slice(0, 4)); y <= Number(toYmd.slice(0, 4)); y++) {
    for (const [id, name, rule] of list) {
      const date = dateIn(rule, y);
      if (date && date >= fromYmd && date <= toYmd) out.push({ id, name, date, year: y, approximate: rule.startsWith('eid') });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/** Today's date and hour in a timezone. */
export function localNow(timezone = 'Africa/Nairobi') {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone || 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date()).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

/**
 * The holiday to wish for today: the day itself, and New Year from New Year's Eve (31 December) until 3 January. This is what the
 * dashboard greeting and the page decorations (hotspot login page, customer portal, website) show. The holiday SMS to customers does
 * not use it: that still goes once, on the day itself (sendTenantGreeting).
 */
export function holidayToday(country, timezone) {
  const { date } = localNow(timezone);
  const exact = holidaysBetween(country, date, date)[0];
  if (exact) return exact;
  const md = date.slice(5);
  if (md === '12-31' || (md >= '01-02' && md <= '01-03')) {
    const y = Number(date.slice(0, 4)) + (md === '12-31' ? 1 : 0);
    return holidaysBetween(country, `${y}-01-01`, `${y}-01-01`).find((h) => h.id === 'new_year') ?? null;
  }
  return null;
}

/** A tenant's holiday greeting settings, with defaults. Off until the ISP switches it on. */
export function cleanSettings(s) {
  const hour = Math.min(20, Math.max(6, Math.floor(Number(s?.hour) || 9)));
  const audience = ['active', 'all'].includes(s?.audience) ? s.audience : 'active';
  return {
    enabled: !!s?.enabled,
    hour,
    audience,
    hotspot: !!s?.hotspot,
    // Decorate the hotspot sign-in page and the customer portal on holidays (on unless switched off).
    pages: s?.pages !== false,
    // Platform only: decorate the public website on the visitor's holidays (on unless switched off).
    site: s?.site !== false,
    skip: Array.isArray(s?.skip) ? s.skip.map(String).slice(0, 60) : [],
    texts: s?.texts && typeof s.texts === 'object'
      ? Object.fromEntries(Object.entries(s.texts).filter(([, v]) => String(v ?? '').trim()).map(([k, v]) => [String(k), String(v).slice(0, 480)]))
      : {},
    // Platform only: greet the ISPs that use the software.
    isps: !!s?.isps,
    // Platform only: the owner's own wording for ISPs ({holiday} and {wish} are filled in), or empty for the written one.
    ispText: String(s?.ispText ?? '').trim().slice(0, 400),
  };
}

/**
 * Send today's greeting to this tenant's customers, once per holiday per year. Runs hourly; does nothing before the
 * tenant's chosen hour, on a day that is not a holiday in its country, or when it was already sent.
 */
export async function sendTenantGreeting(t) {
  const cfg = cleanSettings(t.holiday_greetings);
  if (!cfg.enabled) return null;
  const now = localNow(t.timezone);
  if (now.hour < cfg.hour) return null;
  const h = holidaysBetween(t.country ?? 'KE', now.date, now.date)[0];
  if (!h || cfg.skip.includes(h.id)) return null;

  // Claimed first, so two job runs (or two api containers) can never both send it.
  const { rows: [claim] } = await pool.query(
    `insert into holiday_greetings_log (tenant_id, holiday_id, year, kind) values ($1,$2,$3,'customers')
     on conflict do nothing returning id`, [t.id, h.id, h.year]);
  if (!claim) return null;

  const sms = await import('./sms.js');
  const { rows } = await pool.query(
    `select ${sms.SUBSCRIBER_VARS_SQL}
       from subscribers s left join plans p on p.id = s.plan_id left join routers r on r.id = s.router_id
      where s.tenant_id=$1 and s.phone is not null ${cfg.audience === 'active' ? "and s.status = 'active'" : ''}`, [t.id]);
  const seen = new Set();
  const people = rows.filter((s) => { const k = String(s.phone).replace(/\D/g, '').slice(-9); return k && !seen.has(k) && seen.add(k); });
  let hotspot = [];
  if (cfg.hotspot) {
    const { rows: hs } = await pool.query(
      `select distinct on (right(regexp_replace(phone, '\\D', '', 'g'), 9)) phone from vouchers
        where tenant_id=$1 and phone is not null and created_at > now() - interval '60 days'`, [t.id]);
    hotspot = hs.filter((v) => { const k = String(v.phone).replace(/\D/g, '').slice(-9); return k && !seen.has(k) && seen.add(k); });
  }

  const text = cfg.texts[h.id] ?? defaultGreeting(h.id, h.name);
  const org = await sms.orgVars(t.id);
  let sent = 0;
  for (const s of people) {
    const vars = sms.subscriberVars(s, org);
    vars.body = sms.fill(text, { ...vars, company: org.company ?? t.name ?? '' });
    if (await sms.send(t.id, s.phone, 'custom', vars).then(() => true).catch(() => false)) sent++;
  }
  for (const v of hotspot) {
    const vars = { ...org, name: '', first_name: '' };
    vars.body = sms.fill(text, { ...vars, company: org.company ?? t.name ?? '' }).replace(/,\s*([!.])/g, '$1').replace(/\s+,/g, ',').replace(/\s{2,}/g, ' ');
    if (await sms.send(t.id, v.phone, 'custom', vars).then(() => true).catch(() => false)) sent++;
  }
  await pool.query('update holiday_greetings_log set sent = $2, holiday_name = $3 where id = $1', [claim.id, sent, h.name]);
  return { holiday: h.name, sent };
}

/** The platform's greeting to an ISP on one of its country's holidays. */
/** "Merry Christmas", "Eid Mubarak", "Happy Easter", "Happy Jamhuri Day"… */
export function ispWish(h) {
  return ['christmas'].includes(h.id) ? 'Merry Christmas' : ['genna'].includes(h.id) ? 'Melkam Genna'
    : ['eid_fitr', 'eid_adha'].includes(h.id) ? 'Eid Mubarak'
    : ['easter_monday', 'family_day', 'fasika'].includes(h.id) ? 'Happy Easter'
    : h.id === 'new_year' ? 'Happy New Year' : h.id === 'enkutatash' ? 'Melkam Addis Amet' : `Happy ${h.name}`;
}
export const ISP_DEFAULT_TEXT = '{wish} from all of us at {brand}! Thank you for running your ISP with us. We wish you, your team and your customers a wonderful {holiday}.';
export function ispGreeting(h, brand, custom = '') {
  return String(custom || ISP_DEFAULT_TEXT)
    .replace(/\{wish\}/g, ispWish(h)).replace(/\{holiday\}/g, h.name).replace(/\{brand\}/g, brand || 'Vibelink');
}

/**
 * Platform only, when its owner switched it on: email each ISP's owner the platform's greeting on their country's
 * holidays, from 09:00 their time, once per holiday. Their staff also see it on the dashboard (/api/holiday-today).
 */
export async function greetIsps() {
  const { ownerTenantId } = await import('./charges.js');
  const owner = await ownerTenantId().catch(() => null);
  if (!owner) return;
  const { rows: [p] } = await pool.query('select name, holiday_greetings from tenants where id=$1', [owner]);
  if (!cleanSettings(p?.holiday_greetings).isps) return;
  const { rows: tenants } = await pool.query(
    "select id, name, country, timezone from tenants where id <> $1 and deleted_at is null and status in ('active','trial')", [owner]);
  const email = await import('./email.js');
  for (const t of tenants) {
    const now = localNow(t.timezone);
    if (now.hour < 9) continue;
    const h = holidaysBetween(t.country ?? 'KE', now.date, now.date)[0];
    if (!h) continue;
    const { rows: [claim] } = await pool.query(
      `insert into holiday_greetings_log (tenant_id, holiday_id, holiday_name, year, kind) values ($1,$2,$3,$4,'isp')
       on conflict do nothing returning id`, [t.id, h.id, h.name, h.year]);
    if (!claim) continue;
    const { rows: owners } = await pool.query(
      "select email, name from staff where tenant_id=$1 and role='owner' and email is not null", [t.id]);
    let sent = 0;
    for (const o of owners) {
      const first = String(o.name ?? '').trim().split(/\s+/)[0] || 'there';
      const out = await email.send(owner, o.email, `${ispWish(h)} from ${p?.name || 'Vibelink'}`,
        `Hello ${first},\n\n${ispGreeting(h, p?.name, cleanSettings(p?.holiday_greetings).ispText)}\n\nThe ${p?.name || 'Vibelink'} team`).catch(() => null);
      if (out?.ok !== false) sent++;
    }
    await pool.query('update holiday_greetings_log set sent=$2 where id=$1', [claim.id, sent]);
  }
}

// ── Holiday decorations on public pages ──────────────────────────────────────
// A garland of flowers (or baubles, stars, lanterns…) hanging across the top of the hotspot sign-in page, the customer
// portal and the public website, with a greeting sign swinging under it. Plain HTML and CSS, with no script but a close
// button, so the very same markup works in a router's copy of the sign-in page and inside the React pages.

const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** The country's flag emoji, from its two-letter code. */
export function flagEmoji(country) {
  const c = String(country ?? '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(c) ? String.fromCodePoint(...[...c].map((ch) => 0x1f1a5 + ch.charCodeAt(0))) : '🌍';
}

/** What hangs from the garland, and the sign's colours, for each kind of holiday. */
export function decorTheme(id, country) {
  if (['christmas', 'genna'].includes(id)) return { hang: ['🎄', '🔔', '⭐', '🎁', '❄️', '🌺'], bg: 'linear-gradient(135deg,#b91c1c,#166534)', rope: '#14532d', ink: '#fff', accent: '#fde68a' };
  if (['boxing', 'goodwill'].includes(id)) return { hang: ['🎁', '🎀', '🌺', '⭐', '🌸'], bg: 'linear-gradient(135deg,#be123c,#7c2d12)', rope: '#7c2d12', ink: '#fff', accent: '#fde68a' };
  if (['new_year', 'enkutatash'].includes(id)) return { hang: ['🎆', '✨', '🎈', '⭐', '🎉', '🌼'], bg: 'linear-gradient(135deg,#1e1b4b,#7c3aed 60%,#d97706)', rope: '#a16207', ink: '#fff', accent: '#fde68a' };
  if (['eid_fitr', 'eid_adha'].includes(id)) return { hang: ['🌙', '⭐', '🏮', '✨', '🌸'], bg: 'linear-gradient(135deg,#064e3b,#047857 55%,#b45309)', rope: '#a16207', ink: '#fff', accent: '#fde68a' };
  if (['good_friday', 'easter_monday', 'family_day', 'fasika'].includes(id)) return { hang: ['🌷', '🐣', '🌸', '🕊️', '🌼', '🥚'], bg: 'linear-gradient(135deg,#6d28d9,#db2777 60%,#f59e0b)', rope: '#7c3aed', ink: '#fff', accent: '#fef3c7' };
  if (['labour', 'workers'].includes(id)) return { hang: ['🌻', '🌼', '🛠️', '🌺', '⭐'], bg: 'linear-gradient(135deg,#1d4ed8,#0f766e)', rope: '#1e3a8a', ink: '#fff', accent: '#fde68a' };
  // Independence, national and heroes' days: flowers and the country's own flag.
  const flag = flagEmoji(country);
  return { hang: [flag, '🌺', '🌸', '🌼', flag, '🌻'], bg: 'linear-gradient(135deg,#111827,#991b1b 50%,#15803d)', rope: '#374151', ink: '#fff', accent: '#fde68a' };
}

/** The greeting a visitor sees: "Merry Christmas!" and "<brand> wishes you a wonderful Christmas." */
export function visitorGreeting(h, brand) {
  const wish = ispWish(h);
  const thing = h.id === 'new_year' ? 'New Year' : ['eid_fitr', 'eid_adha'].includes(h.id) ? 'Eid' : h.name;
  return { title: `${wish}!`, message: `${brand || 'We'} ${brand ? 'wishes' : 'wish'} you and your loved ones a wonderful ${thing}.` };
}

/**
 * The decoration's markup. id/date name the holiday (closing it hides it on that browser for the rest of the day);
 * the sign rolls up on its own after a few seconds so it never sits over a sign-in form, leaving the garland.
 */
export function decorHtml({ id, date, name, country, title, message }) {
  const t = decorTheme(id, country);
  const key = `vibelink_hd_${id}_${date}`;
  const n = 15;
  const strands = Array.from({ length: n }, (_, i) => {
    const left = ((i + 0.5) * 100) / n;
    // Longer strands in the middle and at the ends, like a real garland; the curve dips in the middle.
    const sag = Math.round(Math.sin((Math.PI * (i + 0.5)) / n) * 16);
    const len = 14 + ((i * 7) % 4) * 9;
    const icon = t.hang[i % t.hang.length];
    return `<span class="vhd-s${i % 2 ? ' vhd-o' : ''}" style="left:${left.toFixed(2)}%;top:${sag}px;height:${len}px;animation-delay:-${((i * 0.37) % 2.4).toFixed(2)}s"><i>${icon}</i></span>`;
  }).join('');
  return `<div id="vhd" class="vhd" data-key="${escHtml(key)}" aria-label="${escHtml(title)}">
<style>
.vhd{position:absolute;left:0;right:0;top:0;height:240px;overflow:hidden;z-index:2147483000;pointer-events:none;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif}
.vhd-rope{position:absolute;left:-2%;right:-2%;top:-26px;height:46px;border-bottom:2px solid ${t.rope};border-radius:0 0 50% 50%/0 0 100% 100%;opacity:.85}
.vhd-s{position:absolute;width:2px;margin-left:-1px;background:${t.rope};transform-origin:top center;animation:vhdSway 2.6s ease-in-out infinite alternate}
.vhd-s i{position:absolute;left:50%;bottom:-20px;transform:translateX(-50%);font-style:normal;font-size:22px;line-height:1;filter:drop-shadow(0 2px 2px rgba(0,0,0,.25))}
.vhd-sign{position:absolute;left:50%;top:22px;width:min(330px,86vw);margin-left:calc(min(330px,86vw)/-2);transform-origin:top center;pointer-events:auto;
  animation:vhdDrop .9s cubic-bezier(.2,1.4,.4,1) both,vhdSwing 3.2s ease-in-out .9s 2 alternate,vhdRoll .7s ease-in 9s forwards}
.vhd-sign:before,.vhd-sign:after{content:'';position:absolute;top:-22px;width:2px;height:24px;background:${t.rope}}
.vhd-sign:before{left:22%}.vhd-sign:after{right:22%}
.vhd-card{position:relative;background:${t.bg};color:${t.ink};border-radius:14px;padding:12px 34px 12px 16px;box-shadow:0 12px 30px rgba(0,0,0,.28);overflow:hidden;text-align:center;border:2px solid ${t.accent}}
.vhd-card:after{content:'';position:absolute;top:0;left:-60%;width:40%;height:100%;background:linear-gradient(100deg,transparent,rgba(255,255,255,.35),transparent);animation:vhdShine 3.5s ease-in-out 1s infinite}
.vhd-t{font-size:18px;font-weight:800;letter-spacing:.2px;color:${t.accent};text-shadow:0 1px 2px rgba(0,0,0,.3)}
.vhd-m{font-size:13px;line-height:1.4;margin-top:3px;opacity:.95}
.vhd-x{position:absolute;top:6px;right:8px;border:0;background:rgba(255,255,255,.2);color:#fff;width:22px;height:22px;border-radius:50%;font-size:14px;line-height:22px;padding:0;cursor:pointer}
@keyframes vhdSway{from{transform:rotate(-7deg)}to{transform:rotate(7deg)}}
@keyframes vhdDrop{from{transform:translateY(-140px) rotate(-8deg);opacity:0}to{transform:none;opacity:1}}
@keyframes vhdSwing{0%{transform:rotate(0)}50%{transform:rotate(2.5deg)}100%{transform:rotate(-2.5deg)}}
@keyframes vhdRoll{to{transform:translateY(-160px) scale(.9);opacity:0;visibility:hidden}}
@keyframes vhdShine{0%{left:-60%}60%,100%{left:130%}}
@media (max-width:560px){.vhd-o{display:none}.vhd-s i{font-size:19px}.vhd-t{font-size:16px}}
@media (prefers-reduced-motion:reduce){.vhd-s,.vhd-sign,.vhd-card:after{animation:none}.vhd-sign{animation:vhdRoll .3s ease-in 9s forwards}}
</style>
<div class="vhd-rope"></div>${strands}
<div class="vhd-sign" role="status"><div class="vhd-card"><button type="button" class="vhd-x" data-vhd-close aria-label="Close" onclick="try{localStorage.setItem('${key}','1')}catch(e){};var d=document.getElementById('vhd');if(d)d.parentNode.removeChild(d)">&times;</button>
<div class="vhd-t">${escHtml(title)}</div><div class="vhd-m">${escHtml(message)}</div></div></div>
<script>try{if(localStorage.getItem('${key}')){var v=document.getElementById('vhd');v.parentNode.removeChild(v)}}catch(e){}</script>
</div>`;
}

/** Today's holiday decoration for a tenant's public pages, or null (not a holiday there, or switched off). */
export function tenantDecor(t) {
  if (!t || !cleanSettings(t.holiday_greetings).pages) return null;
  const today = holidayToday(t.country ?? 'KE', t.timezone);
  if (!today) return null;
  const country = String(t.country ?? 'KE').trim().toUpperCase();
  return { id: today.id, date: today.date, name: today.name, country, ...visitorGreeting(today, t.name) };
}

/** True when we know this country's holidays. */
export function knownCountry(c) {
  return !!CALENDAR[String(c ?? '').trim().toUpperCase()];
}

/** The decoration a page would show on one of the country's holidays (?holiday=<id>), to look at it on any day. */
export function previewDecor(t, id) {
  if (!id) return null;
  const country = String(t?.country ?? 'KE').trim().toUpperCase();
  const from = localNow(t?.timezone).date;
  const to = `${Number(from.slice(0, 4)) + 1}${from.slice(4)}`;
  const h = holidaysBetween(country, from, to).find((x) => x.id === String(id));
  return h ? { id: h.id, date: `preview-${h.date}`, name: h.name, country, ...visitorGreeting(h, t?.name) } : null;
}
