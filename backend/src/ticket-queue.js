import { pool } from './db.js';
import { hasPermission } from './permissions.js';

/**
 * One job at a time, first come first served. A staff member cannot start (or take) a ticket while another ticket of theirs is
 * still in progress, or while an older ticket assigned to them has not been started yet. They finish (resolve) what they are on,
 * and work their own list oldest first. Owners, managers and anyone given "tickets.skip_queue" in the permission matrix are not held
 * to it, and a manager can still reassign an old ticket to free someone up.
 *
 * Returns the message to show, or null when the ticket may be started.
 */
export async function ticketQueueBlock(req, ticketId, staffId) {
  const s = req.session;
  if (!staffId) return null;
  if (s?.is_super_admin || ['owner', 'platform_admin'].includes(s?.role)) return null;
  if (await hasPermission(req.tenant.id, s?.role, 'tickets.skip_queue')) return null;
  const { rows: [busy] } = await pool.query(
    `select number, subject from tickets
      where tenant_id=$1 and assigned_to=$2 and status='in_progress' and id <> $3
      order by started_at nulls last, created_at limit 1`, [req.tenant.id, staffId, ticketId]);
  if (busy) return `Finish and close ticket ${busy.number} (${busy.subject}) first. One job at a time.`;
  const { rows: [older] } = await pool.query(
    `select o.number, o.subject from tickets o, tickets t
      where t.tenant_id=$1 and t.id=$3 and o.tenant_id=$1 and o.assigned_to=$2 and o.status='open' and o.id <> t.id
        and o.created_at < t.created_at
      order by o.created_at limit 1`, [req.tenant.id, staffId, ticketId]);
  if (older) return `Ticket ${older.number} (${older.subject}) is older and still waiting. First come, first served: start that one first.`;
  return null;
}
