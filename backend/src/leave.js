/**
 * Leave requests (the staff policy's "Leave requests" section, and the Employment Act's minimums). /api/leave/*.
 *
 *   GET   /api/leave/me              my balance and my requests
 *   GET   /api/leave/colleagues      names, for choosing who covers
 *   POST  /api/leave                 { type, start, end, reason?, coverStaffId?, hasCertificate? }
 *   POST  /api/leave/:id/cancel      my own, while pending or not yet started
 *   GET   /api/leave                 (leave.approve) everyone's requests, with clashes
 *   POST  /api/leave/:id/decide      (leave.approve) { approve: true | false, note? }
 *
 * Days are working days, Monday to Saturday (Sunday is the rest day); public holidays are not taken off automatically.
 * Annual leave builds up at 1.75 days for each month worked (21 a year, s.28) from the hire date in HR, or the date the
 * login was made. Annual leave needs 7 days' notice; less needs a reason and is marked short notice for the approver.
 */
import { pool } from './db.js';

const TYPES = {
  annual: { label: 'Annual leave' },
  sick: { label: 'Sick leave' },
  maternity: { label: 'Maternity leave', maxCalendarDays: 92 },
  paternity: { label: 'Paternity leave', maxCalendarDays: 14 },
  pre_adoptive: { label: 'Pre-adoptive leave', maxCalendarDays: 31 },
  compassionate: { label: 'Compassionate leave', maxWorkingDays: 3 },
  unpaid: { label: 'Unpaid leave' },
};
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const tzOf = (tenant) => String(tenant?.timezone || 'Africa/Nairobi').split(' ')[0];

/** Working days (Monday–Saturday) from a to b inclusive. */
async function workingDays(a, b) {
  const { rows: [r] } = await pool.query(
    "select count(*)::int as n from generate_series($1::date, $2::date, interval '1 day') d where extract(isodow from d) < 7", [a, b]);
  return r.n;
}

/** Annual leave earned so far, taken (approved), and what is left. */
export async function leaveBalance(tenantId, staffId) {
  const { rows: [s] } = await pool.query(
    `select coalesce(h.hired_at::date, st.created_at::date) as since,
            (extract(year from age(now(), coalesce(h.hired_at::date, st.created_at::date))) * 12
             + extract(month from age(now(), coalesce(h.hired_at::date, st.created_at::date))))::int as months
       from staff st left join hr_profiles h on h.staff_id = st.id where st.id=$1 and st.tenant_id=$2`, [staffId, tenantId]);
  const { rows: [t] } = await pool.query(
    `select coalesce(sum(days) filter (where type='annual' and status='approved'), 0)::numeric as annual,
            coalesce(sum(days) filter (where type='annual' and status='pending'), 0)::numeric as pending,
            coalesce(sum(days) filter (where type='sick' and status='approved' and start_date >= now() - interval '12 months'), 0)::numeric as sick
       from leave_requests where tenant_id=$1 and staff_id=$2`, [tenantId, staffId]);
  const earned = Math.floor((s?.months ?? 0) * 1.75 * 2) / 2;   // to the half day
  const taken = Number(t.annual);
  return { since: s?.since ?? null, monthsWorked: s?.months ?? 0, earned, taken, pending: Number(t.pending), left: Math.round((earned - taken) * 2) / 2, sickLast12Months: Number(t.sick) };
}

export function registerLeave(app, { requirePermission, hasPermission, wrap }) {
  const ask = requirePermission('leave.request');
  const approve = requirePermission('leave.approve');
  const me = (req) => req.session?.staff_id ?? null;

  const SELECT = `
    select l.*, st.name as staff_name, st.role as staff_role, c.name as cover_name, d.name as decided_by_name
      from leave_requests l join staff st on st.id = l.staff_id
      left join staff c on c.id = l.cover_staff_id left join staff d on d.id = l.decided_by`;

  /** Someone else away at the same time: the cover, and anyone in the same role (the policy's "no two technicians off at once"). */
  async function clashes(tenantId, r) {
    const { rows } = await pool.query(
      `select st.name, st.role, l.start_date, l.end_date, l.staff_id = $5 as is_cover
         from leave_requests l join staff st on st.id = l.staff_id
        where l.tenant_id=$1 and l.status='approved' and l.id <> $2 and l.staff_id <> $6
          and l.start_date <= $4::date and l.end_date >= $3::date
          and (l.staff_id = $5 or st.role = $7)`,
      [tenantId, r.id ?? '00000000-0000-0000-0000-000000000000', r.start_date, r.end_date, r.cover_staff_id ?? '00000000-0000-0000-0000-000000000000', r.staff_id, r.staff_role]);
    const day = (v) => new Date(v).toLocaleDateString('en-KE', { day: 'numeric', month: 'short', timeZone: 'UTC' });
    return rows.map((x) => `${x.name}${x.is_cover ? ' (the cover)' : ` (${x.role})`} is on leave ${day(x.start_date)} to ${day(x.end_date)}`);
  }

  app.get('/api/leave/me', ask, wrap(async (req, res) => {
    if (!me(req)) return res.json({ none: true, requests: [] });
    const { rows } = await pool.query(`${SELECT} where l.tenant_id=$1 and l.staff_id=$2 order by l.start_date desc limit 100`, [req.tenant.id, me(req)]);
    res.json({ balance: await leaveBalance(req.tenant.id, me(req)), requests: rows, types: TYPES });
  }));

  app.get('/api/leave/colleagues', ask, wrap(async (req, res) => {
    const { rows } = await pool.query(
      `select st.id, st.name, st.role from staff st left join hr_profiles h on h.staff_id = st.id
        where st.tenant_id=$1 and st.id <> $2 and not coalesce(st.is_super_admin, false) and st.role <> 'platform_admin' and coalesce(h.employment_status, 'active') = 'active'
        order by st.name`, [req.tenant.id, me(req) ?? '00000000-0000-0000-0000-000000000000']);
    res.json(rows);
  }));

  app.post('/api/leave', ask, wrap(async (req, res) => {
    if (!me(req)) return res.status(400).json({ error: 'Only a staff login can ask for leave.' });
    const b = req.body ?? {};
    const type = String(b.type ?? '');
    if (!TYPES[type]) return res.status(400).json({ error: 'Choose the kind of leave.' });
    const start = String(b.start ?? ''); const end = String(b.end ?? '');
    if (!DAY.test(start) || !DAY.test(end) || end < start) return res.status(400).json({ error: 'Give a first and a last day, the last on or after the first.' });
    const reason = String(b.reason ?? '').trim().slice(0, 500) || null;
    const days = await workingDays(start, end);
    if (!days) return res.status(400).json({ error: 'Those dates have no working days in them.' });
    const { rows: [cal] } = await pool.query('select ($2::date - $1::date + 1)::int as n, ($1::date - (now() at time zone $3)::date)::int as ahead', [start, end, tzOf(req.tenant)]);
    const rule = TYPES[type];
    if (rule.maxCalendarDays && cal.n > rule.maxCalendarDays) return res.status(400).json({ error: `${rule.label} is at most ${rule.maxCalendarDays} days.` });
    if (rule.maxWorkingDays && days > rule.maxWorkingDays) return res.status(400).json({ error: `${rule.label} is at most ${rule.maxWorkingDays} working days.` });
    const shortNotice = type === 'annual' && cal.ahead < 7;
    if (shortNotice && !reason) return res.status(400).json({ error: 'Annual leave needs 7 days\' notice. For less, give the reason so your manager can decide.' });
    if (type !== 'sick' && cal.ahead < 0) return res.status(400).json({ error: 'Only sick leave can be recorded for days already past.' });
    if (type === 'annual') {
      const bal = await leaveBalance(req.tenant.id, me(req));
      if (days > bal.left - bal.pending) return res.status(400).json({ error: `That is ${days} working days, but you have ${bal.left - bal.pending} left (after requests still waiting). Ask for fewer days, or unpaid leave for the rest.` });
    }
    const { rowCount: overlap } = await pool.query(
      "select 1 from leave_requests where tenant_id=$1 and staff_id=$2 and status in ('pending','approved') and start_date <= $4::date and end_date >= $3::date",
      [req.tenant.id, me(req), start, end]);
    if (overlap) return res.status(409).json({ error: 'You already have leave asked for or approved on some of those days.' });
    let cover = b.coverStaffId ? String(b.coverStaffId) : null;
    if (cover) {
      const { rowCount } = await pool.query('select 1 from staff where tenant_id=$1 and id=$2 and id <> $3', [req.tenant.id, cover, me(req)]);
      if (!rowCount) cover = null;
    }
    if (!cover && ['annual', 'unpaid'].includes(type)) return res.status(400).json({ error: 'Name who covers your work while you are away.' });
    const { rows: [r] } = await pool.query(
      `insert into leave_requests (tenant_id, staff_id, type, start_date, end_date, days, reason, cover_staff_id, has_certificate, short_notice)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
      [req.tenant.id, me(req), type, start, end, days, reason, cover, !!b.hasCertificate, shortNotice]);
    res.json({ ok: true, id: r.id, days, shortNotice });
  }));

  app.post('/api/leave/:id/cancel', ask, wrap(async (req, res) => {
    const { rows: [r] } = await pool.query(
      `update leave_requests set status='cancelled', decided_at=now()
        where tenant_id=$1 and id=$2 and staff_id=$3 and (status='pending' or (status='approved' and start_date > (now() at time zone $4)::date))
        returning id`, [req.tenant.id, req.params.id, me(req), tzOf(req.tenant)]);
    if (!r) return res.status(409).json({ error: 'Only a request still waiting, or leave that has not started, can be cancelled.' });
    res.json({ ok: true });
  }));

  app.get('/api/leave', approve, wrap(async (req, res) => {
    const { rows } = await pool.query(
      `${SELECT} where l.tenant_id=$1 and (l.status='pending' or l.end_date >= (now() at time zone $2)::date - 60)
        order by (l.status='pending') desc, l.start_date desc limit 500`, [req.tenant.id, tzOf(req.tenant)]);
    for (const r of rows) {
      if (r.status === 'pending') r.clashes = await clashes(req.tenant.id, r);
      if (r.type === 'annual' && r.status === 'pending') r.balance = await leaveBalance(req.tenant.id, r.staff_id);
    }
    res.json(rows);
  }));

  app.post('/api/leave/:id/decide', approve, wrap(async (req, res) => {
    const ok = req.body?.approve === true;
    const note = String(req.body?.note ?? '').trim().slice(0, 300) || null;
    if (!ok && !note) return res.status(400).json({ error: 'Give the reason for declining, so the person knows.' });
    const { rows: [r] } = await pool.query("select * from leave_requests where tenant_id=$1 and id=$2 and status='pending'", [req.tenant.id, req.params.id]);
    if (!r) return res.status(409).json({ error: 'This request has already been decided or cancelled.' });
    if (r.staff_id === me(req) && !req.session?.is_super_admin && req.session?.role !== 'owner') return res.status(403).json({ error: 'Your own leave is approved by someone else.' });
    await pool.query('update leave_requests set status=$3, decided_by=$4, decided_at=now(), decision_note=$5 where tenant_id=$1 and id=$2',
      [req.tenant.id, r.id, ok ? 'approved' : 'declined', me(req), note]);
    res.json({ ok: true });
  }));

  void hasPermission;
}

/** Working days each person spends on approved leave inside a range: the attendance register does not count them as missed. */
export async function leaveDaysIn(tenantId, from, to, tz) {
  const { rows } = await pool.query(
    `select l.staff_id, count(distinct d)::int as n,
            bool_or((now() at time zone $4)::date between l.start_date and l.end_date) as on_leave_now
       from leave_requests l
       cross join lateral generate_series(greatest(l.start_date, $2::date), least(l.end_date, $3::date, (now() at time zone $4)::date), interval '1 day') d
      where l.tenant_id=$1 and l.status='approved' and extract(isodow from d) < 7
      group by l.staff_id`, [tenantId, from, to, tz]).catch(() => ({ rows: [] }));
  return new Map(rows.map((r) => [r.staff_id, r]));
}
