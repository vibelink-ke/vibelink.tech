/**
 * Staff attendance: clocking in and out, for everyone. /api/attendance/*.
 *
 * One record per working stretch, in field_shifts: a technician's shift started in the field app and an office clock-in
 * from the top bar are the same thing, so a person is either on or off, wherever they started it. The first clock-in of
 * a local day is checked against the start time for that person's team (attendance_settings) and the minutes late are
 * kept on the record. A record left open is closed by autoCloseShifts after a working day and marked for a manager.
 *
 *   GET   /api/attendance/me            my state: on or off, since when, late today, lates this month
 *   POST  /api/attendance/clock         { action: 'in' | 'out', lat?, lng?, note? }
 *   GET   /api/attendance/report        (attendance.view) every record in a range, and a summary per person
 *   PATCH /api/attendance/:id           (attendance.manage) correct a record: start, end, note
 *   GET   /api/attendance/settings      (attendance.view)
 *   PUT   /api/attendance/settings      (attendance.manage)
 */
import { pool } from './db.js';
import { leaveDaysIn } from './leave.js';

const DEFAULTS = { defaultContractEnd: null, officeStart: '08:00', officeSaturdayStart: '09:00', fieldStart: '08:00', graceMinutes: 10, dayHours: 9, lateWarnAfter: 3, requireClockIn: true, notifyClock: 'sms' };
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const tzOf = (tenant) => String(tenant?.timezone || 'Africa/Nairobi').split(' ')[0];
const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const okLat = (v) => Number.isFinite(v) && v >= -90 && v <= 90;
const okLng = (v) => Number.isFinite(v) && v >= -180 && v <= 180;
/** Office or field: who is held to which start time. A technician keeps field hours wherever they clock in. */
const teamOf = (role) => (role === 'technician' ? 'field' : 'office');

export async function attendanceSettings(tenantId) {
  const { rows: [s] } = await pool.query('select * from attendance_settings where tenant_id=$1', [tenantId]).catch(() => ({ rows: [] }));
  if (!s) return { ...DEFAULTS };
  const t = (v, d) => (v ? String(v).slice(0, 5) : d);
  return {
    officeStart: t(s.office_start, DEFAULTS.officeStart),
    officeSaturdayStart: t(s.office_saturday_start, DEFAULTS.officeSaturdayStart),
    fieldStart: t(s.field_start, DEFAULTS.fieldStart),
    graceMinutes: Number(s.grace_minutes ?? DEFAULTS.graceMinutes),
    dayHours: Number(s.day_hours ?? DEFAULTS.dayHours),
    lateWarnAfter: Number(s.late_warn_after ?? DEFAULTS.lateWarnAfter),
    requireClockIn: s.require_clock_in !== false,
    notifyClock: ['sms', 'push', 'off'].includes(s.notify_clock) ? s.notify_clock : DEFAULTS.notifyClock,
    defaultContractEnd: s.default_contract_end ? new Date(s.default_contract_end).toISOString().slice(0, 10) : null,
  };
}

/**
 * Marks how late the open record is, once. Only the first clock-in of the person's local day counts (coming back from
 * lunch is not lateness), Sundays are not working days, and arriving within the grace minutes is on time.
 * Called after every clock-in, here and from the field app's shift start.
 */
/** Whether this login has to be clocked in to work: every staff member except the owner, unless the tenant turned it off. */
export const mustClockIn = (session, settings) => !!session?.staff_id && !session.is_super_admin && !['owner', 'platform_admin'].includes(session.role) && settings.requireClockIn;

/**
 * Tells the admins (owner and managers) that someone clocked in or out: a push notification to each of their devices and,
 * unless the tenant chose push only, one SMS to the alert phone (or the owner). Never awaited by the clock-in itself.
 */
export async function notifyClock(tenant, staffId, action) {
  try {
    const s = await attendanceSettings(tenant.id);
    if (s.notifyClock === 'off') return;
    const tz = tzOf(tenant);
    const { rows: [r] } = await pool.query(
      `select st.name, f.started_at, f.ended_at, f.late_minutes, f.kind
         from staff st left join lateral (select * from field_shifts x where x.staff_id = st.id order by x.started_at desc limit 1) f on true
        where st.id=$1 and st.tenant_id=$2`, [staffId, tenant.id]);
    if (!r) return;
    const at = (v) => new Date(v).toLocaleTimeString('en-KE', { hour: '2-digit', minute: '2-digit', timeZone: tz });
    let body;
    if (action === 'in') {
      body = `${r.name} clocked in at ${at(r.started_at)}${r.late_minutes > 0 ? ` (${r.late_minutes} min late)` : ' (on time)'}${r.kind === 'field' ? ' from the field app' : ''}.`;
    } else {
      const mins = Math.max(0, Math.round((new Date(r.ended_at ?? Date.now()) - new Date(r.started_at)) / 60000));
      body = `${r.name} clocked out at ${at(r.ended_at ?? new Date())} after ${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, '0')}m.`;
    }
    const { rows: admins } = await pool.query(
      "select id from staff where tenant_id=$1 and role in ('owner','manager') and id <> $2", [tenant.id, staffId]);
    const push = await import('./push.js');
    for (const a of admins) await push.sendPush(tenant.id, { title: 'Attendance', body, url: '/attendance', staffId: a.id }).catch(() => {});
    if (s.notifyClock === 'sms') {
      const { rows: [pick] } = await pool.query(
        `select coalesce((select nullif(alert_phone,'') from app_settings where tenant_id=$1),
                         (select phone from staff where tenant_id=$1 and role='owner' and phone is not null and id <> $2 limit 1)) as phone`, [tenant.id, staffId]);
      if (pick?.phone) {
        const { send } = await import('./sms.js');
        await send(tenant.id, pick.phone, 'custom', { body });
      }
    }
  } catch (e) {
    console.error('clock notice failed', tenant?.id, e.message);
  }
}

/**
 * Nothing is changed in the system by someone who has not clocked in (the policy: every staff member clocks in and out).
 * Reading is left alone so a page can still load behind the clock-in screen; signing in, clocking in, the field app's
 * shift start, leave and documents are how a person gets going, so they stay open.
 */
const OPEN_WHEN_OFF = ['/api/auth', '/api/attendance', '/api/field/shift', '/api/field/location', '/api/leave', '/api/staff-docs',
  '/api/push', '/api/licence', '/api/billing', '/api/notifications', '/api/updates', '/api/presence'];
export function clockGuard() {
  return async (req, res, next) => {
    try {
      if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
      if (!req.session || !req.path.startsWith('/api/') || OPEN_WHEN_OFF.some((p) => req.path.startsWith(p))) return next();
      const s = await attendanceSettings(req.tenant.id);
      if (!mustClockIn(req.session, s)) return next();
      const { rowCount } = await pool.query('select 1 from field_shifts where tenant_id=$1 and staff_id=$2 and ended_at is null', [req.tenant.id, req.session.staff_id]);
      if (rowCount) return next();
      return res.status(409).json({ error: 'Clock in first — nothing can be changed until you have clocked in.', needsClockIn: true });
    } catch (e) { return next(e); }
  };
}

/**
 * Contracts running out: the admins are told 30, 14, 7, 3 and 1 day(s) before a contract's last day, and on the day,
 * by notification and one SMS to the alert phone (or the owner). Runs once each morning from jobs.js.
 */
export async function contractReminders() {
  const { rows } = await pool.query(
    `select h.tenant_id, h.staff_id, st.name, h.contract_ends_at::text as ends,
            (h.contract_ends_at - (now() at time zone coalesce(split_part(t.timezone, ' ', 1), 'Africa/Nairobi'))::date) as left_days
       from hr_profiles h join staff st on st.id = h.staff_id join tenants t on t.id = h.tenant_id
      where h.contract_ends_at is not null and coalesce(h.employment_status, 'active') = 'active'`);
  const { send } = await import('./sms.js');
  const push = await import('./push.js');
  for (const r of rows) {
    const d = Number(r.left_days);
    if (![30, 14, 7, 3, 1, 0].includes(d)) continue;
    const body = d === 0
      ? `${r.name}'s contract ends today (${r.ends}). From tomorrow they cannot sign in unless HR extends it.`
      : `${r.name}'s contract ends in ${d} day${d === 1 ? '' : 's'} (${r.ends}). Renew it in HR & payroll, or they lose access after that day.`;
    try {
      const { rows: admins } = await pool.query("select id from staff where tenant_id=$1 and role in ('owner','manager')", [r.tenant_id]);
      for (const a of admins) await push.sendPush(r.tenant_id, { title: 'Contract ending', body, url: '/attendance', staffId: a.id }).catch(() => {});
      const { rows: [pick] } = await pool.query(
        `select coalesce((select nullif(alert_phone,'') from app_settings where tenant_id=$1),
                         (select phone from staff where tenant_id=$1 and role='owner' and phone is not null limit 1)) as phone`, [r.tenant_id]);
      if (pick?.phone) await send(r.tenant_id, pick.phone, 'custom', { body });
    } catch (e) { console.error('contract reminder failed', r.tenant_id, e.message); }
  }
}

export async function stampLate(tenant, staffId, role) {
  const tz = tzOf(tenant);
  const s = await attendanceSettings(tenant.id);
  const { rows: [open] } = await pool.query(
    `select id, late_minutes, (extract(hour from started_at at time zone $3) * 60 + extract(minute from started_at at time zone $3))::int as local_min,
            extract(isodow from started_at at time zone $3)::int as dow,
            exists (select 1 from field_shifts o where o.tenant_id=$1 and o.staff_id=$2 and o.id <> f.id
                     and (o.started_at at time zone $3)::date = (f.started_at at time zone $3)::date) as earlier
       from field_shifts f where tenant_id=$1 and staff_id=$2 and ended_at is null`, [tenant.id, staffId, tz]);
  if (!open || open.late_minutes !== null) return;
  let late = 0;
  if (!open.earlier && open.dow !== 7) {
    const start = teamOf(role) === 'field' ? s.fieldStart : open.dow === 6 ? s.officeSaturdayStart : s.officeStart;
    const [h, m] = start.split(':').map(Number);
    const mins = open.local_min - (h * 60 + m);
    late = mins > s.graceMinutes ? mins : 0;
  }
  await pool.query('update field_shifts set late_minutes=$2 where id=$1', [open.id, late]);
}

/**
 * Closes records nobody closed: open longer than a working day plus 6 hours. The end is set to the start plus the
 * working day (not "now"), so a forgotten clock-out does not count as a 20-hour day, and it is marked for a manager.
 */
export async function autoCloseShifts() {
  const { rows } = await pool.query(
    `update field_shifts f set ended_at = f.started_at + make_interval(hours => coalesce(s.day_hours, $1)), closed_by='auto'
       from (select f2.id, a.day_hours from field_shifts f2 left join attendance_settings a on a.tenant_id = f2.tenant_id
              where f2.ended_at is null) s
      where f.id = s.id and f.started_at < now() - make_interval(hours => coalesce(s.day_hours, $1) + 6)
      returning f.tenant_id, f.staff_id`, [DEFAULTS.dayHours]);
  for (const r of rows) await pool.query('delete from staff_locations where tenant_id=$1 and staff_id=$2', [r.tenant_id, r.staff_id]).catch(() => {});
  return rows.length;
}

export function registerAttendance(app, { requirePermission, hasPermission, wrap }) {
  const clock = requirePermission('attendance.clock');
  const view = requirePermission('attendance.view');
  const manage = requirePermission('attendance.manage');
  const me = (req) => req.session?.staff_id ?? null;

  async function myState(req) {
    const tz = tzOf(req.tenant);
    const s = await attendanceSettings(req.tenant.id);
    const { rows: [open] } = await pool.query(
      'select id, started_at, kind, late_minutes from field_shifts where tenant_id=$1 and staff_id=$2 and ended_at is null', [req.tenant.id, me(req)]);
    const { rows: [m] } = await pool.query(
      `select count(*) filter (where late_minutes > 0)::int as lates,
              coalesce(sum(extract(epoch from (coalesce(ended_at, now()) - started_at)) / 60)
                filter (where (started_at at time zone $3)::date = (now() at time zone $3)::date), 0)::int as today_minutes,
              max(late_minutes) filter (where (started_at at time zone $3)::date = (now() at time zone $3)::date) as late_today
         from field_shifts where tenant_id=$1 and staff_id=$2 and started_at >= date_trunc('month', now() at time zone $3) at time zone $3`,
      [req.tenant.id, me(req), tz]);
    return {
      active: !!open, since: open?.started_at ?? null, kind: open?.kind ?? null,
      lateToday: Number(m.late_today ?? 0), todayMinutes: m.today_minutes, monthLates: m.lates, lateWarnAfter: s.lateWarnAfter,
      team: teamOf(req.session?.role),
      required: mustClockIn(req.session, s),
    };
  }

  app.get('/api/attendance/me', clock, wrap(async (req, res) => {
    if (!me(req)) return res.json({ active: false, none: true });
    res.json(await myState(req));
  }));

  app.post('/api/attendance/clock', clock, wrap(async (req, res) => {
    if (!me(req)) return res.status(400).json({ error: 'Only a staff login can clock in.' });
    const action = String(req.body?.action ?? '');
    const lat = num(req.body?.lat); const lng = num(req.body?.lng);
    const where = okLat(lat) && okLng(lng) ? [lat, lng] : [null, null];
    const note = String(req.body?.note ?? '').trim().slice(0, 300) || null;
    if (action === 'in') {
      await pool.query(
        `insert into field_shifts (tenant_id, staff_id, kind, start_lat, start_lng, note) values ($1,$2,'office',$3,$4,$5)
         on conflict (staff_id) where ended_at is null do nothing`, [req.tenant.id, me(req), ...where, note]);
      const fresh = !(await pool.query('select 1 from field_shifts where tenant_id=$1 and staff_id=$2 and ended_at is null and started_at < now() - interval \'5 seconds\'', [req.tenant.id, me(req)])).rowCount;
      await stampLate(req.tenant, me(req), req.session?.role);
      if (fresh) notifyClock(req.tenant, me(req), 'in');
    } else if (action === 'out') {
      await pool.query(
        `update field_shifts set ended_at=now(), closed_by='self', end_lat=$3, end_lng=$4, note=coalesce($5, note)
          where tenant_id=$1 and staff_id=$2 and ended_at is null`, [req.tenant.id, me(req), ...where, note]);
      // Off means off the map too, the same as ending a shift in the field app.
      await pool.query('delete from staff_locations where tenant_id=$1 and staff_id=$2', [req.tenant.id, me(req)]);
      notifyClock(req.tenant, me(req), 'out');
    } else {
      return res.status(400).json({ error: 'action must be in or out' });
    }
    res.json(await myState(req));
  }));

  app.get('/api/attendance/report', view, wrap(async (req, res) => {
    const tz = tzOf(req.tenant);
    const s = await attendanceSettings(req.tenant.id);
    const day = (v, d) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? '')) ? String(v) : d);
    const { rows: [today] } = await pool.query("select to_char(now() at time zone $1, 'YYYY-MM-DD') as d, to_char(date_trunc('month', now() at time zone $1), 'YYYY-MM-DD') as m", [tz]);
    const from = day(req.query.from, today.m);
    const to = day(req.query.to, today.d);
    const { rows } = await pool.query(
      `select f.id, f.staff_id, st.name, st.role, f.kind, f.started_at, f.ended_at, f.late_minutes, f.closed_by, f.note,
              to_char(f.started_at at time zone $4, 'YYYY-MM-DD') as day,
              (extract(epoch from (coalesce(f.ended_at, now()) - f.started_at)) / 60)::int as minutes
         from field_shifts f join staff st on st.id = f.staff_id
        where f.tenant_id=$1 and (f.started_at at time zone $4)::date between $2::date and $3::date
        order by f.started_at desc limit 5000`, [req.tenant.id, from, to, tz]);
    // Working days (Monday to Saturday) in the range, up to today: a day with no clock-in at all is a day not clocked in.
    const { rows: [wd] } = await pool.query(
      `select count(*)::int as n from generate_series($1::date, least($2::date, (now() at time zone $3)::date), interval '1 day') d
        where extract(isodow from d) < 7`, [from, to, tz]);
    const people = new Map();
    for (const r of rows) {
      const p = people.get(r.staff_id) ?? { staffId: r.staff_id, name: r.name, role: r.role, days: new Map(), lates: 0, lateMinutes: 0, autoClosed: 0, open: false };
      const d = p.days.get(r.day) ?? 0;
      p.days.set(r.day, d + r.minutes);
      if (r.late_minutes > 0) { p.lates += 1; p.lateMinutes += r.late_minutes; }
      if (r.closed_by === 'auto') p.autoClosed += 1;
      if (!r.ended_at) p.open = true;
      people.set(r.staff_id, p);
    }
    const dayMin = s.dayHours * 60;
    const summary = [...people.values()].map((p) => {
      const minutes = [...p.days.values()].reduce((a, b) => a + b, 0);
      const overtime = [...p.days.values()].reduce((a, b) => a + Math.max(0, b - dayMin), 0);
      return {
        staffId: p.staffId, name: p.name, role: p.role, daysPresent: p.days.size, daysMissed: Math.max(0, wd.n - p.days.size),
        lates: p.lates, lateMinutes: p.lateMinutes, minutes, overtimeMinutes: overtime, autoClosed: p.autoClosed, onNow: p.open,
        warn: p.lates >= s.lateWarnAfter,
      };
    }).sort((a, b) => b.lates - a.lates || a.name.localeCompare(b.name));
    // Staff who never clocked in at all in the range still belong on the list.
    const { rows: everyone } = await pool.query(
      `select st.id, st.name, st.role from staff st left join hr_profiles h on h.staff_id = st.id
        where st.tenant_id=$1 and not coalesce(st.is_super_admin, false) and st.role <> 'platform_admin' and coalesce(h.employment_status, 'active') <> 'terminated'
        order by st.name`, [req.tenant.id]).catch(() => ({ rows: [] }));
    for (const st of everyone) {
      if (!people.has(st.id)) summary.push({ staffId: st.id, name: st.name, role: st.role, daysPresent: 0, daysMissed: wd.n, lates: 0, lateMinutes: 0, minutes: 0, overtimeMinutes: 0, autoClosed: 0, onNow: false, warn: false });
    }
    // Approved leave is not a missed day.
    const leave = await leaveDaysIn(req.tenant.id, from, to, tz);
    for (const x of summary) {
      const l = leave.get(x.staffId);
      x.leaveDays = l?.n ?? 0;
      x.onLeave = !!l?.on_leave_now;
      x.daysMissed = Math.max(0, x.daysMissed - x.leaveDays);
    }
    const { rows: info } = await pool.query(
      `select st.id, coalesce(h.employment_status, 'active') as employment_status, h.contract_ends_at::text as contract_ends_at,
              (h.contract_ends_at - (now() at time zone $2)::date) as contract_days_left,
              (select max(l.end_date)::text from leave_requests l where l.staff_id = st.id and l.status = 'approved'
                and (now() at time zone $2)::date between l.start_date and l.end_date) as on_leave_until,
              (select min(l.start_date)::text from leave_requests l where l.staff_id = st.id and l.status = 'approved'
                and l.start_date > (now() at time zone $2)::date) as next_leave,
              (select count(*)::int from leave_requests l where l.staff_id = st.id and l.status = 'pending') as leave_waiting
         from staff st left join hr_profiles h on h.staff_id = st.id where st.tenant_id = $1`, [req.tenant.id, tz]).catch(() => ({ rows: [] }));
    const byId = new Map(info.map((r) => [r.id, r]));
    for (const x of summary) {
      const i = byId.get(x.staffId);
      if (!i) continue;
      x.employmentStatus = i.employment_status;
      x.contractEndsAt = i.contract_ends_at;
      x.contractDaysLeft = i.contract_days_left === null ? null : Number(i.contract_days_left);
      x.onLeaveUntil = i.on_leave_until;
      x.nextLeave = i.next_leave;
      x.leaveWaiting = i.leave_waiting ?? 0;
    }
    res.json({ from, to, workingDays: wd.n, settings: s, summary, records: rows });
  }));

  app.patch('/api/attendance/:id', manage, wrap(async (req, res) => {
    const { rows: [r] } = await pool.query('select * from field_shifts where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
    if (!r) return res.status(404).json({ error: 'No such record' });
    const when = (v) => { if (v === undefined) return undefined; if (v === null || v === '') return null; const d = new Date(v); return Number.isNaN(d.getTime()) ? 'bad' : d.toISOString(); };
    const start = when(req.body?.startedAt); const end = when(req.body?.endedAt);
    if (start === 'bad' || end === 'bad' || start === null) return res.status(400).json({ error: 'Give a valid start and end time.' });
    const s2 = start ?? new Date(r.started_at).toISOString();
    const e2 = end === undefined ? r.ended_at : end;
    if (e2 && new Date(e2) <= new Date(s2)) return res.status(400).json({ error: 'The end must be after the start.' });
    const note = req.body?.note === undefined ? r.note : (String(req.body.note).trim().slice(0, 300) || null);
    const who = `corrected by ${req.session?.name ?? 'a manager'}`;
    const { rows: [u] } = await pool.query(
      `update field_shifts set started_at=$3, ended_at=$4, note=$5, closed_by=case when $4::timestamptz is null then closed_by else $6 end,
              late_minutes = case when $3::timestamptz <> started_at then null else late_minutes end
        where tenant_id=$1 and id=$2 returning *`, [req.tenant.id, r.id, s2, e2, note, who]);
    if (u.late_minutes === null) {
      const { rows: [st] } = await pool.query('select role from staff where id=$1', [u.staff_id]);
      // stampLate only looks at an open record; a closed one is worked out here the same way.
      const tz = tzOf(req.tenant); const set = await attendanceSettings(req.tenant.id);
      const { rows: [x] } = await pool.query(
        `select (extract(hour from started_at at time zone $2) * 60 + extract(minute from started_at at time zone $2))::int as local_min, extract(isodow from started_at at time zone $2)::int as dow,
                exists (select 1 from field_shifts o where o.tenant_id=f.tenant_id and o.staff_id=f.staff_id and o.id<>f.id and o.started_at < f.started_at
                         and (o.started_at at time zone $2)::date = (f.started_at at time zone $2)::date) as earlier
           from field_shifts f where id=$1`, [u.id, tz]);
      let late = 0;
      if (!x.earlier && x.dow !== 7) {
        const startAt = teamOf(st?.role) === 'field' ? set.fieldStart : x.dow === 6 ? set.officeSaturdayStart : set.officeStart;
        const [h, m] = startAt.split(':').map(Number);
        const mins = x.local_min - (h * 60 + m);
        late = mins > set.graceMinutes ? mins : 0;
      }
      await pool.query('update field_shifts set late_minutes=$2 where id=$1', [u.id, late]);
    }
    res.json({ ok: true });
  }));

  app.get('/api/attendance/settings', view, wrap(async (req, res) => res.json(await attendanceSettings(req.tenant.id))));

  app.put('/api/attendance/settings', manage, wrap(async (req, res) => {
    const b = req.body ?? {};
    const cur = await attendanceSettings(req.tenant.id);
    const t = (v, d) => (v === undefined ? d : HHMM.test(String(v)) ? String(v) : 'bad');
    const n = (v, d, lo, hi) => { if (v === undefined || v === '') return d; const x = Number(v); return Number.isInteger(x) && x >= lo && x <= hi ? x : 'bad'; };
    const next = {
      officeStart: t(b.officeStart, cur.officeStart), officeSaturdayStart: t(b.officeSaturdayStart, cur.officeSaturdayStart),
      fieldStart: t(b.fieldStart, cur.fieldStart), graceMinutes: n(b.graceMinutes, cur.graceMinutes, 0, 120),
      dayHours: n(b.dayHours, cur.dayHours, 1, 16), lateWarnAfter: n(b.lateWarnAfter, cur.lateWarnAfter, 1, 31),
      requireClockIn: b.requireClockIn === undefined ? cur.requireClockIn : !!b.requireClockIn,
      notifyClock: b.notifyClock === undefined ? cur.notifyClock : (['sms', 'push', 'off'].includes(b.notifyClock) ? b.notifyClock : 'bad'),
      defaultContractEnd: b.defaultContractEnd === undefined ? cur.defaultContractEnd : (!b.defaultContractEnd ? null : /^\d{4}-\d{2}-\d{2}$/.test(String(b.defaultContractEnd)) ? String(b.defaultContractEnd) : 'bad'),
    };
    if (Object.values(next).includes('bad')) return res.status(400).json({ error: 'Times are HH:MM (e.g. 08:00); grace 0–120 minutes, working day 1–16 hours, warning after 1–31 lates.' });
    await pool.query(
      `insert into attendance_settings (tenant_id, office_start, office_saturday_start, field_start, grace_minutes, day_hours, late_warn_after, require_clock_in, notify_clock, default_contract_end, updated_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())
       on conflict (tenant_id) do update set office_start=excluded.office_start, office_saturday_start=excluded.office_saturday_start,
         field_start=excluded.field_start, grace_minutes=excluded.grace_minutes, day_hours=excluded.day_hours,
         late_warn_after=excluded.late_warn_after, require_clock_in=excluded.require_clock_in, notify_clock=excluded.notify_clock, default_contract_end=excluded.default_contract_end, updated_at=now()`,
      [req.tenant.id, next.officeStart, next.officeSaturdayStart, next.fieldStart, next.graceMinutes, next.dayHours, next.lateWarnAfter, next.requireClockIn, next.notifyClock, next.defaultContractEnd]);
    res.json(next);
  }));

  app.post('/api/attendance/apply-contract-end', requirePermission('hr.edit'), wrap(async (req, res) => {
    const date = String(req.body?.date ?? '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Choose the date first.' });
    const { rows } = await pool.query(
      `insert into hr_profiles (staff_id, tenant_id, contract_ends_at, badge_expires_at)
       select st.id, st.tenant_id, $2::date, $2::date from staff st
        where st.tenant_id = $1 and st.role not in ('owner', 'manager', 'platform_admin') and not coalesce(st.is_super_admin, false)
       on conflict (staff_id) do update set contract_ends_at = excluded.contract_ends_at, badge_expires_at = excluded.badge_expires_at
       where hr_profiles.employment_status <> 'terminated'
       returning staff_id`, [req.tenant.id, date]);
    res.json({ ok: true, updated: rows.length });
  }));

  /** Starting work on a ticket needs the person to be clocked in (the owner, working from anywhere, is exempt). */
  return {
    async mustBeOn(req) {
      if (req.session?.is_super_admin || req.session?.role === 'owner' || !me(req)) return null;
      const { rowCount } = await pool.query('select 1 from field_shifts where tenant_id=$1 and staff_id=$2 and ended_at is null', [req.tenant.id, me(req)]);
      return rowCount ? null : 'Clock in first — work can only be started while you are clocked in.';
    },
    hasPermission,
  };
}
