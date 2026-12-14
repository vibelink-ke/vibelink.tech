import { pool } from './db.js';
import { send, orgVars } from './sms.js';

/**
 * Keeps a customer told about their ticket, by SMS (and WhatsApp where set up), at every step:
 *   opened    we have the request
 *   assigned  who is coming: the technician's name, phone and a link to check they are genuine staff
 *   started   work has begun
 *   resolved  it is fixed
 *
 * Run every minute from jobs.js rather than from each place a ticket changes: tickets are raised and moved from the
 * office, the customer portal, the field app, live chat and the outage tools, and this one check sees all of them.
 * tickets.customer_stage is the last step the customer was told about; a ticket whose current step differs gets the
 * message for the step it is on now (a ticket opened and assigned within the same minute gets one message, the
 * assignment, which carries the ticket number too). Each wording is an SMS template (Settings → Templates); clearing
 * one to blank stops that message.
 */
const STEPS = { opened: 'ticket_opened', assigned: 'ticket_assigned', started: 'ticket_started', resolved: 'ticket_resolved' };

const stepOf = (t) => (t.status === 'resolved' ? 'resolved'
  : t.status === 'in_progress' ? `started:${t.assigned_to ?? ''}`
    : t.assigned_to ? `assigned:${t.assigned_to}` : 'opened');

export async function notifyTicketCustomers() {
  const { rows } = await pool.query(
    `select t.id, t.tenant_id, t.number, t.subject, t.status, t.assigned_to, t.scheduled_at, t.customer_stage, t.created_at,
            s.name as customer_name, s.phone as customer_phone, s.router_id,
            st.name as tech_name, st.phone as tech_phone, st.verification_token,
            tn.subdomain, tn.timezone, tn.sms_templates
       from tickets t
       join subscribers s on s.id = t.subscriber_id
       join tenants tn on tn.id = t.tenant_id
       left join staff st on st.id = t.assigned_to
      where t.updated_at > now() - interval '3 days'
        and s.phone is not null
      limit 2000`);
  let sent = 0;
  for (const t of rows) {
    const step = stepOf(t);
    if (t.customer_stage === step) continue;
    // Tickets from before this existed are brought up to date quietly, not messaged about all at once.
    if (t.customer_stage === null && new Date(t.created_at) < new Date(Date.now() - 30 * 60000)) {
      await pool.query('update tickets set customer_stage=$2, customer_stage_at=now() where id=$1', [t.id, step]);
      continue;
    }
    // Mark first, so a slow or failing gateway never sends the same step twice.
    const { rowCount } = await pool.query(
      'update tickets set customer_stage=$2, customer_stage_at=now() where id=$1 and customer_stage is not distinct from $3', [t.id, step, t.customer_stage]);
    if (!rowCount) continue;
    const template = STEPS[step.split(':')[0]];
    if (t.sms_templates && Object.prototype.hasOwnProperty.call(t.sms_templates, template) && !String(t.sms_templates[template] ?? '').trim()) continue;
    try {
      const org = await orgVars(t.tenant_id, t.router_id).catch(() => ({}));
      const tz = String(t.timezone || 'Africa/Nairobi').split(' ')[0];
      const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();
      const visit = t.scheduled_at && step.startsWith('assigned')
        ? ` Visit: ${new Date(t.scheduled_at).toLocaleString('en-KE', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: tz })}.`
        : '';
      await send(t.tenant_id, t.customer_phone, template, {
        company: org.company ?? '',
        support_phone: org.supportPhone ?? '',
        name: String(t.customer_name ?? '').split(' ')[0],
        number: t.number,
        subject: t.subject,
        tech: t.tech_name ?? 'our technician',
        tech_phone: t.tech_phone ?? '',
        verify_link: t.verification_token && t.subdomain ? `https://${t.subdomain}.${root}/verify-staff/${t.verification_token}` : '',
        visit_line: visit,
      });
      sent += 1;
    } catch (e) {
      console.error('ticket customer sms failed', t.tenant_id, t.number, e.message);
    }
  }
  return sent;
}
