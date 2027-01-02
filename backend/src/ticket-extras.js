/**
 * Ticket categories, escalation and customer satisfaction ratings.
 *
 * Category: one of a short fixed list so tickets can be counted by kind. A ticket raised without one (the portal,
 * the chat assistant, SmartOLT) is sorted by keywords in its subject and description; staff can change it.
 *
 * Status 'waiting' = waiting for the customer. It still counts as open everywhere (every open-ticket check in the
 * code is "status <> 'resolved'"), it only says the ball is in the customer's court.
 *
 * Escalation is a flag (escalated_at), not a status, so escalating never takes a job away from the technician working
 * it: staff escalate by hand, and the SLA job escalates a ticket the moment it passes its resolve-by time.
 *
 * Rating: once a ticket is resolved the customer can give it 1 to 5 stars (and a comment) from the portal, once.
 */
import { pool } from './db.js';

export const STATUSES = ['open', 'in_progress', 'waiting', 'resolved'];

export const CATEGORIES = {
  no_internet:    'No internet',
  slow:           'Slow internet',
  router:         'Router problem',
  wifi:           'Wi-Fi problem',
  payment:        'Payment problem',
  installation:   'Installation request',
  package_change: 'Package change',
  other:          'Other',
};

// First match wins, so the most specific kinds come first.
const RULES = [
  ['installation', /\b(install(ation)?|new connection|connect me|relocat|moving|shift(ing)? (house|to))\b/i],
  ['package_change', /\b(upgrade|downgrade|change (my )?(package|plan)|switch (my )?(package|plan)|package change|plan change)\b/i],
  ['payment', /\b(pa(id|y|yment)|mpesa|m-pesa|paybill|till|receipt|charged|deducted|refund|invoice|balance|wallet)\b/i],
  ['wifi', /\b(wi-?fi|ssid|wireless password|hotspot name|signal in the house|range)\b/i],
  ['router', /\b(router|onu|ont|modem|cpe|red light|los|power light|adapter|reset button)\b/i],
  ['slow', /\b(slow|lag|buffer|speed|ping|latency|drops? (often|a lot)|intermittent)\b/i],
  ['no_internet', /\b(no internet|offline|down|not working|cannot connect|can'?t connect|dead|disconnected|no connection|no network)\b/i],
];

export function categorize(text) {
  const s = String(text ?? '');
  for (const [cat, re] of RULES) if (re.test(s)) return cat;
  return 'other';
}

export const validCategory = (c) => (c && Object.hasOwn(CATEGORIES, c) ? c : null);

export const meta = () => ({ statuses: STATUSES, categories: CATEGORIES });

/** Called after any ticket is inserted without a category: sort it by its own words. */
export async function autoCategorize(tenantId, ticketId) {
  const { rows: [t] } = await pool.query(
    `select t.subject, t.description,
            (select string_agg(body, ' ') from ticket_notes n where n.ticket_id=t.id and not n.internal) as notes
       from tickets t where t.id=$1 and t.tenant_id=$2 and t.category is null`, [ticketId, tenantId]);
  if (!t) return null;
  const cat = categorize(`${t.subject} ${t.description ?? ''} ${t.notes ?? ''}`);
  await pool.query('update tickets set category=$3 where id=$1 and tenant_id=$2 and category is null', [ticketId, tenantId, cat]);
  return cat;
}

/** Staff escalate (or de-escalate) a ticket; escalating tells whoever its SLA policy names, or the owner. */
export async function setEscalated(req, on) {
  const { rows: [t] } = await pool.query(
    `update tickets set escalated_at = case when $3 then coalesce(escalated_at, now()) else null end,
            escalated_by = case when $3 then $4::uuid else null end, updated_at=now()
      where tenant_id=$1 and id=$2 returning *`,
    [req.tenant.id, req.params.id, !!on, req.session?.staff_id ?? null]);
  if (!t) return null;
  await pool.query(
    "insert into ticket_notes (tenant_id, ticket_id, author, body, internal) values ($1,$2,$3,$4,true)",
    [req.tenant.id, t.id, req.session?.name ?? 'staff', on ? 'Escalated.' : 'Escalation cleared.']).catch(() => {});
  if (on) {
    const { escalateNotify } = await import('./jobs.js');
    escalateNotify(t, `Escalated: ${t.number} "${t.subject}" (${t.priority}) needs attention.`).catch((e) => console.error('escalate notify:', e.message));
  }
  return t;
}

/** The customer's rating of a resolved ticket, from the portal. One rating per ticket. */
export async function rateFromPortal(s, number, rating, comment) {
  const n = Number(rating);
  if (!Number.isInteger(n) || n < 1 || n > 5) throw Object.assign(new Error('Pick 1 to 5 stars.'), { httpStatus: 400 });
  const { rows: [t] } = await pool.query(
    `update tickets set csat_rating=$4, csat_comment=$5, csat_at=now()
      where tenant_id=$1 and subscriber_id=$2 and number=$3 and status='resolved' and csat_rating is null
      returning id, number, csat_rating`,
    [s.tenant_id, s.subscriber_id, String(number ?? ''), n, String(comment ?? '').trim().slice(0, 500) || null]);
  if (!t) throw Object.assign(new Error('That ticket is not resolved yet, or it already has a rating.'), { httpStatus: 409 });
  return t;
}

/** Numbers for the Tickets screen: ratings over the last 30 days, and open tickets by category. */
export async function stats(req) {
  const { rows: [csat] } = await pool.query(
    `select round(avg(csat_rating)::numeric, 1) as avg, count(*)::int as n,
            count(*) filter (where csat_rating <= 2)::int as unhappy
       from tickets where tenant_id=$1 and csat_at > now() - interval '30 days'`, [req.tenant.id]);
  const { rows: byCategory } = await pool.query(
    `select coalesce(category, 'other') as category, count(*)::int as n
       from tickets where tenant_id=$1 and status <> 'resolved' group by 1 order by 2 desc`, [req.tenant.id]);
  const { rows: [res] } = await pool.query(
    `select round(avg(extract(epoch from (resolved_at - created_at)) / 3600)::numeric, 1) as hours
       from tickets where tenant_id=$1 and resolved_at > now() - interval '30 days'`, [req.tenant.id]);
  return { csat: { avg: csat?.avg == null ? null : Number(csat.avg), count: csat?.n ?? 0, unhappy: csat?.unhappy ?? 0 }, byCategory, avgResolveHours: res?.hours == null ? null : Number(res.hours) };
}
