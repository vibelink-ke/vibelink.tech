/**
 * Contact log: every call, SMS, WhatsApp, visit or email with a lead or a ticket's customer, as a structured record rather than a free-text note.
 *
 * Each entry says who made the contact (the signed-in staff member, never typed), how (channel and direction), what came of it (an outcome code
 * from a short fixed list, so it can be counted), what the customer said in their own words, and what happens next and when. ISP CRMs
 * (Splynx's lead pipeline, Sonar's logged call activities) and contact-centre "disposition codes" all work this way: a small predefined set of
 * outcomes picked at wrap-up, plus a next step with a date, is what makes follow-up and reporting possible at all.
 *
 * What it changes besides the entry itself:
 *   lead    first contact time, last activity, New → Contacted, and its follow-up date when a next step is given
 *   ticket  an internal note with the same summary, so the ticket's own history (and the technician app) shows the call
 */
import { pool } from './db.js';
import { hasPermission } from './permissions.js';

export const CHANNELS = ['call', 'sms', 'whatsapp', 'visit', 'email', 'chat', 'other'];

// Outcome codes. `lead` / `ticket` say where each is offered; `reached` whether the customer was actually spoken to.
export const OUTCOMES = {
  no_answer:        { label: 'No answer', lead: true, ticket: true, reached: false },
  busy:             { label: 'Busy / cut the call', lead: true, ticket: true, reached: false },
  switched_off:     { label: 'Phone off / unreachable', lead: true, ticket: true, reached: false },
  wrong_number:     { label: 'Wrong number', lead: true, ticket: true, reached: false },
  call_back:        { label: 'Asked us to call back', lead: true, ticket: true, reached: true },
  interested:       { label: 'Interested', lead: true, reached: true },
  wants_install:    { label: 'Wants installation', lead: true, reached: true },
  survey_booked:    { label: 'Site survey booked', lead: true, reached: true },
  price_concern:    { label: 'Price is a concern', lead: true, reached: true },
  thinking:         { label: 'Still deciding', lead: true, reached: true },
  has_provider:     { label: 'Has another provider', lead: true, reached: true },
  no_coverage:      { label: 'Outside our coverage', lead: true, reached: true },
  not_interested:   { label: 'Not interested', lead: true, reached: true },
  paid:             { label: 'Paid / committed', lead: true, reached: true },
  issue_confirmed:  { label: 'Problem confirmed', ticket: true, reached: true },
  troubleshot:      { label: 'Guided them through a fix', ticket: true, reached: true },
  needs_visit:      { label: 'Needs a technician visit', ticket: true, reached: true },
  visit_booked:     { label: 'Visit booked', ticket: true, reached: true },
  fixed_confirmed:  { label: 'Customer confirms it works', ticket: true, reached: true },
  still_faulty:     { label: 'Still not working', ticket: true, reached: true },
  waiting_customer: { label: 'Waiting on the customer', ticket: true, reached: true },
  escalated:        { label: 'Escalated', ticket: true, reached: true },
  other:            { label: 'Other', lead: true, ticket: true, reached: true },
};

// The customer's mood, as the staff member read it. Optional.
export const SENTIMENTS = ['positive', 'neutral', 'negative'];

const allowed = async (req, key) => !!req.session?.is_super_admin || hasPermission(req.tenant.id, req.session?.role, key);

/** The entity an entry belongs to, checked against this business. */
async function target(tenantId, { leadId, ticketId }) {
  if (leadId) {
    const { rows: [l] } = await pool.query('select id, status from leads where id=$1 and tenant_id=$2', [leadId, tenantId]);
    return l ? { kind: 'lead', row: l } : null;
  }
  if (ticketId) {
    const { rows: [t] } = await pool.query('select id, status, subscriber_id from tickets where id=$1 and tenant_id=$2', [ticketId, tenantId]);
    return t ? { kind: 'ticket', row: t } : null;
  }
  return null;
}

export async function listFor(req) {
  const leadId = req.query.leadId || null;
  const ticketId = req.query.ticketId || null;
  if (!(await allowed(req, leadId ? 'leads.view' : 'tickets.view'))) throw Object.assign(new Error('Not allowed'), { httpStatus: 403 });
  const t = await target(req.tenant.id, { leadId, ticketId });
  if (!t) throw Object.assign(new Error('Not found'), { httpStatus: 404 });
  const { rows } = await pool.query(
    `select c.*, coalesce(s.name, c.staff_name) as staff_name from contact_log c left join staff s on s.id = c.staff_id
      where c.tenant_id=$1 and ${t.kind === 'lead' ? 'c.lead_id' : 'c.ticket_id'} = $2 order by c.at desc limit 200`,
    [req.tenant.id, t.row.id]);
  return rows;
}

export async function addEntry(req) {
  const b = req.body ?? {};
  const t = await target(req.tenant.id, { leadId: b.leadId, ticketId: b.ticketId });
  if (!t) throw Object.assign(new Error('Pick the lead or ticket this contact was about.'), { httpStatus: 400 });
  if (!(await allowed(req, t.kind === 'lead' ? 'leads.view' : 'tickets.view'))) throw Object.assign(new Error('Not allowed'), { httpStatus: 403 });
  const channel = CHANNELS.includes(b.channel) ? b.channel : 'call';
  const direction = b.direction === 'in' ? 'in' : 'out';
  const o = OUTCOMES[b.outcome];
  if (!o || !o[t.kind]) throw Object.assign(new Error('Choose what came of the contact.'), { httpStatus: 400 });
  const response = String(b.response ?? '').trim().slice(0, 2000) || null;
  const nextAction = String(b.nextAction ?? '').trim().slice(0, 200) || null;
  const nextAt = b.nextAt ? new Date(b.nextAt) : null;
  if (nextAt && Number.isNaN(nextAt.getTime())) throw Object.assign(new Error('The follow-up date is not a date.'), { httpStatus: 400 });
  const minutes = Number(b.durationMin);
  const durationMin = Number.isFinite(minutes) && minutes > 0 ? Math.min(600, Math.round(minutes)) : null;
  const sentiment = SENTIMENTS.includes(b.sentiment) ? b.sentiment : null;

  const { rows: [me] } = await pool.query('select name from staff where id=$1 and tenant_id=$2', [req.session?.staff_id ?? null, req.tenant.id]);
  const staffName = me?.name ?? req.session?.name ?? 'staff';
  const { rows: [entry] } = await pool.query(
    `insert into contact_log (tenant_id, lead_id, ticket_id, subscriber_id, staff_id, staff_name, channel, direction, outcome, reached,
                              response, sentiment, duration_min, next_action, next_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) returning *`,
    [req.tenant.id, t.kind === 'lead' ? t.row.id : null, t.kind === 'ticket' ? t.row.id : null, t.kind === 'ticket' ? t.row.subscriber_id : null,
     req.session?.staff_id ?? null, staffName, channel, direction, b.outcome, !!o.reached, response, sentiment, durationMin, nextAction, nextAt]);

  const summary = `${direction === 'in' ? 'Inbound' : 'Outbound'} ${channel} by ${staffName}: ${o.label}${response ? `. Customer said: "${response}"` : ''}`
    + `${nextAt ? `. Next: ${nextAction || 'follow up'} on ${nextAt.toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''}.`;
  if (t.kind === 'lead') {
    await pool.query(
      `update leads set first_contacted_at = coalesce(first_contacted_at, now()), last_activity_at = now(),
              status = case when status = 'new' then 'contacted' else status end,
              next_follow_up = case when $3::timestamptz is not null then $3::timestamptz else next_follow_up end
        where id=$1 and tenant_id=$2`, [t.row.id, req.tenant.id, nextAt]);
  } else {
    await pool.query('insert into ticket_notes (tenant_id, ticket_id, author, body, internal) values ($1,$2,$3,$4,true)',
      [req.tenant.id, t.row.id, staffName, summary]);
    await pool.query('update tickets set updated_at=now() where id=$1 and tenant_id=$2', [t.row.id, req.tenant.id]);
  }
  return { ...entry, staff_name: staffName };
}

/**
 * Follow-ups that are due: the latest contact on each open lead or ticket whose next step is due by the end of today (Nairobi), plus leads with
 * a follow-up date set the older way. Someone without contacts.view_all sees only their own (made by them, or assigned to them).
 */
export async function dueFollowUps(req) {
  const all = req.query.scope === 'all' && await allowed(req, 'contacts.view_all');
  const me = req.session?.staff_id ?? null;
  const canLeads = await allowed(req, 'leads.view');
  const canTickets = await allowed(req, 'tickets.view');
  const out = [];
  if (canLeads) {
    const { rows } = await pool.query(
      `select 'lead' as kind, l.id, l.name as title, l.phone, l.status, st.name as assignee,
              coalesce(c.next_at, l.next_follow_up) as due_at, c.next_action, c.outcome as last_outcome, c.at as last_at, c.staff_name as last_by,
              (select count(*) from contact_log x where x.lead_id = l.id)::int as attempts
         from leads l
         left join staff st on st.id = l.assigned_to
         left join lateral (select * from contact_log c where c.lead_id = l.id order by c.at desc limit 1) c on true
        where l.tenant_id=$1 and l.status not in ('won','lost')
          and coalesce(c.next_at, l.next_follow_up) is not null
          and coalesce(c.next_at, l.next_follow_up) < (date_trunc('day', now() at time zone 'Africa/Nairobi') + interval '1 day') at time zone 'Africa/Nairobi'
          and ($2::boolean or l.assigned_to = $3 or c.staff_id = $3 or l.created_by = $3)
        order by 7 asc limit 200`, [req.tenant.id, all, me]);
    out.push(...rows);
  }
  if (canTickets) {
    const { rows } = await pool.query(
      `select 'ticket' as kind, t.id, t.number || ' · ' || t.subject as title, s.phone, t.status, st.name as assignee,
              c.next_at as due_at, c.next_action, c.outcome as last_outcome, c.at as last_at, c.staff_name as last_by,
              (select count(*) from contact_log x where x.ticket_id = t.id)::int as attempts
         from tickets t
         join lateral (select * from contact_log c where c.ticket_id = t.id order by c.at desc limit 1) c on true
         left join subscribers s on s.id = t.subscriber_id
         left join staff st on st.id = t.assigned_to
        where t.tenant_id=$1 and t.status <> 'resolved' and c.next_at is not null
          and c.next_at < (date_trunc('day', now() at time zone 'Africa/Nairobi') + interval '1 day') at time zone 'Africa/Nairobi'
          and ($2::boolean or t.assigned_to = $3 or c.staff_id = $3)
        order by 7 asc limit 200`, [req.tenant.id, all, me]);
    out.push(...rows);
  }
  return out.sort((a, b) => new Date(a.due_at) - new Date(b.due_at)).map((r) => ({ ...r, overdue: new Date(r.due_at).getTime() < Date.now() }));
}

/** Who contacted whom over the last N days, with how many were reached and what came of it. contacts.view_all only. */
export async function report(req) {
  if (!(await allowed(req, 'contacts.view_all'))) throw Object.assign(new Error('Not allowed'), { httpStatus: 403 });
  const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
  const { rows: staff } = await pool.query(
    `select coalesce(s.name, c.staff_name) as staff, count(*)::int as contacts,
            count(*) filter (where c.reached)::int as reached,
            count(distinct c.lead_id)::int as leads, count(distinct c.ticket_id)::int as tickets,
            count(*) filter (where c.outcome in ('wants_install','survey_booked','paid'))::int as positive,
            count(*) filter (where c.outcome in ('fixed_confirmed'))::int as fixed
       from contact_log c left join staff s on s.id = c.staff_id
      where c.tenant_id=$1 and c.at > now() - make_interval(days => $2)
      group by 1 order by 2 desc`, [req.tenant.id, days]);
  const { rows: outcomes } = await pool.query(
    `select outcome, count(*)::int as n from contact_log where tenant_id=$1 and at > now() - make_interval(days => $2) group by 1 order by 2 desc`,
    [req.tenant.id, days]);
  // Leads nobody has contacted yet, and how long the rest waited for their first contact.
  const { rows: [speed] } = await pool.query(
    `select count(*) filter (where first_contacted_at is null and status = 'new')::int as never_contacted,
            round(avg(extract(epoch from first_contacted_at - created_at) / 3600) filter (where first_contacted_at is not null and created_at > now() - make_interval(days => $2)))::int as avg_hours_to_first_contact
       from leads where tenant_id=$1`, [req.tenant.id, days]);
  return { days, staff, outcomes: outcomes.map((x) => ({ ...x, label: OUTCOMES[x.outcome]?.label ?? x.outcome })), ...speed };
}

export const meta = () => ({ channels: CHANNELS, outcomes: OUTCOMES, sentiments: SENTIMENTS });
