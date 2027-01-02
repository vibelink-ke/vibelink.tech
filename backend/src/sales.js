/**
 * The sales team app's API: /api/sales/*. The phone app for an ISP's sales reps, beside the technician app.
 *
 *   me           my month: leads brought in, contacted, won, conversion, commission, target, follow-ups due, rank
 *   leads        my leads (ones I brought in, or was given), each with its notes; add one with a coverage check
 *   coverage     is this spot covered, and which packages can be sold there
 *   visits       door-to-door: every door knocked, where, and how it went
 *   leaderboard  the team this month
 *   team         (sales.team) every rep's month against their target, and setting targets
 *
 * A rep only ever sees and changes their own leads. A lead a rep brings in is credited to them as its referrer, so the
 * commission the office already pays on a referred customer's first payment (referral_commissions) is theirs.
 */
import { coverageAt, signupSettings } from './signup.js';

const STATUSES = new Set(['new', 'contacted', 'won', 'lost']);
const OUTCOMES = new Set(['interested', 'not_home', 'not_interested', 'has_provider', 'call_back', 'signed_up']);
const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const okLat = (v) => Number.isFinite(v) && v >= -90 && v <= 90;
const okLng = (v) => Number.isFinite(v) && v >= -180 && v <= 180;
const digits = (p) => String(p ?? '').replace(/\D/g, '');

export function registerSales(app, { pool, requirePermission, hasPermission, wrap, ensureStaffReferrer }) {
  const use = requirePermission('sales.use');
  const team = requirePermission('sales.team');
  const me = (req) => req.session?.staff_id ?? null;
  const manages = async (req) => !!req.session?.is_super_admin || await hasPermission(req.tenant.id, req.session?.role, 'sales.team');
  // Stored as e.g. 'Africa/Nairobi', sometimes with a label after it: only the zone name means anything to the database.
  const tz = (req) => String(req.tenant?.timezone || 'Africa/Nairobi').split(' ')[0];
  // The start of this month in the tenant's own time, as a timestamp.
  const monthStart = (req) => pool.query("select date_trunc('month', now() at time zone $1) at time zone $1 as s", [tz(req)]).then((r) => r.rows[0].s);

  /** The referrer rows standing for this rep (normally one), so their leads and commission can be found. */
  const myReferrers = async (req) => (await pool.query(
    'select id from referrers where tenant_id=$1 and staff_id=$2', [req.tenant.id, me(req)])).rows.map((r) => r.id);

  const MINE = `(l.created_by = $2 or l.assigned_to = $2 or l.referrer_id = any($3::uuid[]))`;

  /** One rep's month, the same sums for "me" and for the team page. */
  async function monthFor(tenantId, staffId, refs, start) {
    const { rows: [m] } = await pool.query(
      `select count(*) filter (where l.created_at >= $4)::int as added,
              count(*) filter (where l.first_contacted_at >= $4)::int as contacted,
              count(*) filter (where l.status = 'won' and l.won_at >= $4)::int as won,
              count(*) filter (where l.status in ('new','contacted'))::int as open,
              count(*) filter (where l.status in ('new','contacted') and l.next_follow_up < now() + interval '1 day')::int as due
         from leads l where l.tenant_id = $1 and (l.created_by = $2 or l.assigned_to = $2 or l.referrer_id = any($3::uuid[]))`,
      [tenantId, staffId, refs, start]);
    const { rows: [c] } = await pool.query(
      `select coalesce(sum(amount) filter (where created_at >= $3), 0) as month,
              coalesce(sum(amount) filter (where status = 'owed'), 0) as owed,
              coalesce(sum(amount) filter (where status = 'paid'), 0) as paid
         from referral_commissions where tenant_id = $1 and referrer_id = any($2::uuid[])`, [tenantId, refs, start]);
    const visits = await pool.query(
      'select count(*)::int as n, count(*) filter (where at >= now() - interval \'1 day\')::int as today from sales_visits where tenant_id=$1 and staff_id=$2 and at >= $3',
      [tenantId, staffId, start]).then((r) => r.rows[0]).catch(() => ({ n: 0, today: 0 }));
    return {
      added: m.added, contacted: m.contacted, won: m.won, open: m.open, due: m.due,
      conversion: m.added ? Math.round((m.won / m.added) * 100) : 0,
      commission: { month: Number(c.month), owed: Number(c.owed), paid: Number(c.paid) },
      visits: visits.n, visitsToday: visits.today,
    };
  }

  // A target is filed under the 1st of the month in the tenant's own time.
  const targetFor = (tenantId, staffId, start, zone = 'Africa/Nairobi') => pool.query(
    'select leads, wins from sales_targets where tenant_id=$1 and staff_id=$2 and month = (($3::timestamptz) at time zone $4)::date',
    [tenantId, staffId, start, zone]).then((r) => r.rows[0] ?? null).catch(() => null);

  /** Everyone on the sales side this month: reps (role sales) and anyone else who brought leads in. */
  async function board(req, start) {
    const { rows: people } = await pool.query(
      `select s.id, s.name, s.role from staff s
        where s.tenant_id = $1 and coalesce(s.active, true)
          and (s.role = 'sales' or exists (select 1 from leads l where l.tenant_id = $1 and l.created_by = s.id and l.created_at >= $2)
               or exists (select 1 from referrers r join leads l on l.referrer_id = r.id where r.staff_id = s.id and l.created_at >= $2))`,
      [req.tenant.id, start]).catch(async () => (await pool.query(
        "select id, name, role from staff where tenant_id=$1 and role='sales'", [req.tenant.id])));
    const out = [];
    for (const p of people) {
      const refs = (await pool.query('select id from referrers where tenant_id=$1 and staff_id=$2', [req.tenant.id, p.id])).rows.map((r) => r.id);
      out.push({ id: p.id, name: p.name, role: p.role, ...(await monthFor(req.tenant.id, p.id, refs, start)), target: await targetFor(req.tenant.id, p.id, start, tz(req)) });
    }
    return out.sort((a, b) => b.won - a.won || b.added - a.added || a.name.localeCompare(b.name));
  }

  app.get('/api/sales/me', use, wrap(async (req, res) => {
    const start = await monthStart(req);
    const refs = await myReferrers(req);
    const ranked = await board(req, start);
    const rank = ranked.findIndex((r) => r.id === me(req));
    res.json({
      name: req.session.name, role: req.session.role, canManageTeam: await manages(req),
      month: await monthFor(req.tenant.id, me(req), refs, start),
      target: await targetFor(req.tenant.id, me(req), start, tz(req)),
      rank: rank >= 0 ? rank + 1 : null, teamSize: ranked.length,
      currency: String(req.tenant.currency ?? 'KES').trim(),
    });
  }));

  app.get('/api/sales/leads', use, wrap(async (req, res) => {
    const refs = await myReferrers(req);
    const { rows } = await pool.query(
      `select l.id, l.name, l.phone, l.status, l.source, l.created_at, l.next_follow_up, l.lat, l.lng, l.address, l.coverage,
              l.lost_reason, l.won_at, l.last_activity_at, p.title as plan, l.interested_plan_id,
              (select json_agg(json_build_object('body', n.body, 'at', n.at, 'author', n.author) order by n.at desc)
                 from lead_notes n where n.lead_id = l.id) as notes
         from leads l left join plans p on p.id = l.interested_plan_id
        where l.tenant_id = $1 and ${MINE}
        order by (l.status in ('new','contacted')) desc, l.next_follow_up nulls last, l.created_at desc
        limit 500`, [req.tenant.id, me(req), refs]);
    res.json(rows);
  }));

  /**
   * Every package a rep can talk about: all active home and business (PPPoE) packages, and the hotspot packages guests can see.
   * `service` (pppoe | hotspot), `audience` (all | ftth | fttb) and `minutes` (a hotspot package's length) let the app group them.
   */
  const planOut = (p) => ({
    id: p.id, title: p.title, price: Number(p.price), mbps: p.rate_down ? Math.round(Number(p.rate_down) / 100) / 10 : null,
    service: p.service ?? 'pppoe', audience: p.audience ?? 'all', minutes: p.duration_min != null ? Number(p.duration_min) : null,
  });
  app.get('/api/sales/plans', use, wrap(async (req, res) => {
    const { rows } = await pool.query(
      `select id, title, price, rate_down, service, audience, duration_min from plans
        where tenant_id=$1 and active and (service = 'pppoe' or coalesce(visible, true))
        order by service desc, price limit 200`,
      [req.tenant.id]).catch(() => ({ rows: [] }));
    res.json(rows.map(planOut));
  }));

  /** Is this spot covered, and what can be sold there. */
  app.post('/api/sales/coverage', use, wrap(async (req, res) => {
    const lat = num(req.body?.lat); const lng = num(req.body?.lng);
    if (!okLat(lat) || !okLng(lng)) return res.status(400).json({ error: 'No location yet. Allow location, or wait for the GPS.' });
    const cov = await coverageAt(pool, req.tenant.id, { lat, lng }, await signupSettings(pool, req.tenant.id));
    const { rows: plans } = await pool.query(
      `select id, title, price, rate_down, service, audience, duration_min from plans p
        where tenant_id=$1 and service='pppoe' and active
          and (not exists (select 1 from plan_sites ps where ps.plan_id = p.id)
               or exists (select 1 from plan_sites ps where ps.plan_id = p.id and ps.router_id::text = $2))
        order by price limit 100`, [req.tenant.id, cov.routerId ? String(cov.routerId) : '']).catch(() => ({ rows: [] }));
    res.json({ ...cov, plans: plans.map(planOut) });
  }));

  /** A package id only if it is one of this ISP's own packages. */
  const ownPlan = async (tenantId, id) => {
    if (!id || !/^[0-9a-f-]{36}$/i.test(String(id))) return null;
    const { rows: [p] } = await pool.query('select id from plans where id=$1 and tenant_id=$2', [id, tenantId]);
    return p?.id ?? null;
  };

  app.post('/api/sales/leads', use, requirePermission('leads.create'), wrap(async (req, res) => {
    const b = req.body ?? {};
    const name = String(b.name ?? '').trim().slice(0, 120);
    const phone = String(b.phone ?? '').trim().slice(0, 30);
    if (!name) return res.status(400).json({ error: 'Enter their name.' });
    if (digits(phone).length < 9) return res.status(400).json({ error: 'Enter a phone number we can reach them on.' });
    // Someone already on file under this number: say who has it, rather than two reps chasing one house.
    const tail = digits(phone).slice(-9);
    const { rows: [dup] } = await pool.query(
      `select l.id, l.name, l.status, s.name as rep from leads l left join staff s on s.id = coalesce(l.created_by, l.assigned_to)
        where l.tenant_id=$1 and right(regexp_replace(l.phone, '\\D', '', 'g'), 9) = $2 and l.status <> 'lost' limit 1`, [req.tenant.id, tail]);
    if (dup && !b.force) return res.status(409).json({ error: `${dup.name} is already a lead (${dup.status})${dup.rep ? `, with ${dup.rep}` : ''}.`, duplicate: dup });
    const lat = num(b.lat); const lng = num(b.lng);
    const placed = okLat(lat) && okLng(lng);
    let cov = null;
    if (placed) cov = await coverageAt(pool, req.tenant.id, { lat, lng }, await signupSettings(pool, req.tenant.id)).catch(() => null);
    const referrerId = await ensureStaffReferrer(req.tenant.id, me(req), req.session.name, null);
    const next = b.nextFollowUp ? new Date(b.nextFollowUp) : null;
    const planId = await ownPlan(req.tenant.id, b.planId);
    const { rows: [l] } = await pool.query(
      `insert into leads (tenant_id, name, phone, source, referrer_id, created_by, last_activity_at, lat, lng, address, interested_plan_id,
                          coverage, coverage_detail, coverage_at, next_follow_up)
       values ($1,$2,$3,'sales app',$4,$5, now(),$6,$7,$8,$9,$10,$11, case when $10::text is null then null else now() end, $12)
       returning id, name, phone, status`,
      [req.tenant.id, name, phone, referrerId, me(req), placed ? lat : null, placed ? lng : null, String(b.address ?? '').trim().slice(0, 200) || null,
       planId, cov ? (cov.covered ? 'serviceable' : 'none') : null,
       cov ? { kind: cov.kind, distance_m: cov.distance, nearest_m: cov.nearest, from: 'sales app' } : null,
       next && !Number.isNaN(next.getTime()) ? next : null]);
    const note = String(b.note ?? '').trim();
    if (note) await pool.query('insert into lead_notes (tenant_id, lead_id, author, body) values ($1,$2,$3,$4)', [req.tenant.id, l.id, req.session.name, note.slice(0, 2000)]);
    res.json({ ...l, coverage: cov });
  }));

  /** Move one of my leads along: stage, follow-up date, a note, the package they want. */
  app.patch('/api/sales/leads/:id', use, wrap(async (req, res) => {
    const refs = await myReferrers(req);
    const { rows: [l] } = await pool.query(`select l.* from leads l where l.tenant_id=$1 and l.id=$4 and ${MINE}`, [req.tenant.id, me(req), refs, req.params.id]);
    if (!l) return res.status(404).json({ error: 'That lead is not one of yours.' });
    const b = req.body ?? {};
    const sets = ['last_activity_at = now()'];
    const vals = [req.tenant.id, l.id];
    const add = (sql, v) => { vals.push(v); sets.push(sql.replace('?', `$${vals.length}`)); };
    if (b.status !== undefined) {
      if (!STATUSES.has(b.status)) return res.status(400).json({ error: 'Unknown stage.' });
      if (b.status === 'lost' && !String(b.lostReason ?? '').trim()) return res.status(400).json({ error: 'Say why it was lost — it helps the next pitch.' });
      add('status = ?', b.status);
      if (b.status !== 'new' && !l.first_contacted_at) sets.push('first_contacted_at = now()');
      if (b.status === 'won' && l.status !== 'won') sets.push('won_at = now()');
      if (b.status !== 'won') sets.push('won_at = null');
      add('lost_reason = ?', b.status === 'lost' ? String(b.lostReason).trim().slice(0, 300) : null);
    }
    if (b.nextFollowUp !== undefined) {
      const d = b.nextFollowUp ? new Date(b.nextFollowUp) : null;
      add('next_follow_up = ?', d && !Number.isNaN(d.getTime()) ? d : null);
    }
    if (b.planId !== undefined) add('interested_plan_id = ?', await ownPlan(req.tenant.id, b.planId));
    await pool.query(`update leads set ${sets.join(', ')} where tenant_id=$1 and id=$2`, vals);
    const note = String(b.note ?? '').trim();
    if (note) await pool.query('insert into lead_notes (tenant_id, lead_id, author, body) values ($1,$2,$3,$4)', [req.tenant.id, l.id, req.session.name, note.slice(0, 2000)]);
    res.json({ ok: true });
  }));

  // ── my sign-up link and commission statement ──────────────────────────────
  /**
   * The rep's own link to the online sign-up page (/join?rep=CODE). Someone who signs up through it is credited to the
   * rep as their referrer (signup.js), so the lead appears in the rep's list and their first payment earns the rep's
   * commission. The code is the start of the rep's referrer id, which is only ever matched inside this tenant.
   */
  app.get('/api/sales/link', use, wrap(async (req, res) => {
    const referrerId = await ensureStaffReferrer(req.tenant.id, me(req), req.session.name, null);
    const code = String(referrerId).replace(/-/g, '').slice(0, 8);
    const s = await signupSettings(pool, req.tenant.id);
    res.json({ code, url: `https://${req.hostname}/join?rep=${code}`, open: !!s.enabled, company: req.tenant.name ?? null });
  }));

  app.get('/api/sales/commissions', use, wrap(async (req, res) => {
    const refs = await myReferrers(req);
    const { rows } = await pool.query(
      `select rc.id, rc.amount, rc.basis_amount, rc.status, rc.created_at, rc.paid_at, s.name, s.account_code
         from referral_commissions rc left join subscribers s on s.id = rc.subscriber_id
        where rc.tenant_id = $1 and rc.referrer_id = any($2::uuid[])
        order by rc.created_at desc limit 300`, [req.tenant.id, refs]);
    const sum = (st) => rows.filter((r) => !st || r.status === st).reduce((n, r) => n + Number(r.amount), 0);
    res.json({ rows, owed: sum('owed'), paid: sum('paid'), total: sum(null), currency: String(req.tenant.currency ?? 'KES').trim() });
  }));

  // ── installation follow-up ────────────────────────────────────────────────
  /**
   * A rep's won customers, for VIEW_DAYS from the day the lead was won: how the installation is going (the install
   * job raised from the lead, its technician and booked time) and, once the office has made the account, the customer's
   * service state and whether the first payment (which earns the rep's commission) has come in. After that window the
   * customer is the office's: it is no longer listed, and its notes route refuses it.
   */
  const VIEW_DAYS = 14;
  const WON_SINCE = `coalesce(l.won_at, l.last_activity_at, l.created_at)`;

  app.get('/api/sales/installs', use, wrap(async (req, res) => {
    const refs = await myReferrers(req);
    const { rows } = await pool.query(
      `select l.id, l.name, l.phone, l.address, l.lat, l.lng, ${WON_SINCE} as won_at,
              greatest(0, ${VIEW_DAYS} - floor(extract(epoch from now() - ${WON_SINCE}) / 86400))::int as days_left,
              p.title as plan_wanted,
              (select json_build_object('number', t.number, 'status', t.status, 'scheduled_at', t.scheduled_at, 'resolved_at', t.resolved_at,
                       'technician', st.name, 'created_at', t.created_at,
                       'notes', (select json_agg(json_build_object('body', n.body, 'at', n.at, 'author', n.author) order by n.at desc)
                                   from (select * from ticket_notes n where n.ticket_id = t.id order by n.at desc limit 5) n))
                 from tickets t left join staff st on st.id = t.assigned_to
                where t.tenant_id = l.tenant_id and t.lead_id = l.id and t.kind = 'install'
                order by t.created_at desc limit 1) as job,
              (select json_build_object('account_code', s.account_code, 'name', s.name, 'phone', s.phone, 'status', s.status,
                       'plan', sp.title, 'expires_at', s.expires_at, 'created_at', s.created_at,
                       'online', exists (select 1 from radacct a where a.username = s.pppoe_user and a.acctstoptime is null
                                          and coalesce(a.acctupdatetime, a.acctstarttime) > now() - interval '15 minutes'),
                       'first_paid_at', (select min(pay.received_at) from payments pay
                                          where pay.tenant_id = s.tenant_id and pay.subscriber_id = s.id and pay.status = 'applied'))
                 from subscribers s left join plans sp on sp.id = s.plan_id
                where s.id = l.subscriber_id and s.tenant_id = l.tenant_id) as customer,
              (select json_agg(json_build_object('body', n.body, 'at', n.at, 'author', n.author) order by n.at desc)
                 from (select * from lead_notes n where n.lead_id = l.id order by n.at desc limit 5) n) as notes
         from leads l left join plans p on p.id = l.interested_plan_id
        where l.tenant_id = $1 and ${MINE} and l.status = 'won'
          and ${WON_SINCE} > now() - interval '${VIEW_DAYS} days'
        order by ${WON_SINCE} desc limit 200`, [req.tenant.id, me(req), refs]);
    res.json({ days: VIEW_DAYS, rows });
  }));

  /** A follow-up note on one of my installs: kept on the lead, and put on the install job so the office sees it. */
  app.post('/api/sales/installs/:id/note', use, wrap(async (req, res) => {
    const body = String(req.body?.note ?? '').trim().slice(0, 2000);
    if (!body) return res.status(400).json({ error: 'Write the note first.' });
    const refs = await myReferrers(req);
    const { rows: [l] } = await pool.query(
      `select l.id from leads l where l.tenant_id=$1 and l.id=$4 and ${MINE} and l.status = 'won'
          and ${WON_SINCE} > now() - interval '${VIEW_DAYS} days'`, [req.tenant.id, me(req), refs, req.params.id]);
    if (!l) return res.status(404).json({ error: `That customer is not one of your installs from the last ${VIEW_DAYS} days.` });
    const author = `${req.session.name} (sales)`;
    await pool.query('insert into lead_notes (tenant_id, lead_id, author, body) values ($1,$2,$3,$4)', [req.tenant.id, l.id, author, body]);
    const { rows: [t] } = await pool.query(
      "select id from tickets where tenant_id=$1 and lead_id=$2 and kind='install' order by created_at desc limit 1", [req.tenant.id, l.id]);
    if (t) {
      await pool.query('insert into ticket_notes (tenant_id, ticket_id, author, body, internal) values ($1,$2,$3,$4,true)', [req.tenant.id, t.id, author, body]);
      await pool.query('update tickets set updated_at = now() where id=$1', [t.id]).catch(() => {});
    }
    res.json({ ok: true, onJob: !!t });
  }));

  // ── door to door ──────────────────────────────────────────────────────────
  app.post('/api/sales/visits', use, wrap(async (req, res) => {
    const b = req.body ?? {};
    const lat = num(b.lat); const lng = num(b.lng);
    if (!okLat(lat) || !okLng(lng)) return res.status(400).json({ error: 'No location yet. Allow location, or wait for the GPS.' });
    if (!OUTCOMES.has(b.outcome)) return res.status(400).json({ error: 'Pick how it went.' });
    const { rows: [v] } = await pool.query(
      `insert into sales_visits (tenant_id, staff_id, lat, lng, accuracy, outcome, note, lead_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8) returning id, at`,
      [req.tenant.id, me(req), lat, lng, num(b.accuracy), b.outcome, String(b.note ?? '').trim().slice(0, 500) || null, b.leadId || null]);
    res.json(v);
  }));

  app.get('/api/sales/visits', use, wrap(async (req, res) => {
    const days = Math.min(31, Math.max(1, Number(req.query.days) || 1));
    const { rows } = await pool.query(
      `select id, lat, lng, outcome, note, lead_id, at from sales_visits
        where tenant_id=$1 and staff_id=$2 and at >= now() - ($3 || ' days')::interval order by at desc limit 500`,
      [req.tenant.id, me(req), String(days)]);
    res.json(rows);
  }));

  // ── the team ──────────────────────────────────────────────────────────────
  app.get('/api/sales/leaderboard', use, wrap(async (req, res) => {
    const rows = await board(req, await monthStart(req));
    // Reps see each other's counts, not each other's commission.
    const full = await manages(req);
    res.json(rows.map((r) => (full ? r : { ...r, commission: undefined })));
  }));

  app.put('/api/sales/targets/:staffId', team, wrap(async (req, res) => {
    const leads = Math.max(0, Math.round(Number(req.body?.leads) || 0));
    const wins = Math.max(0, Math.round(Number(req.body?.wins) || 0));
    const { rows: [s] } = await pool.query('select id from staff where tenant_id=$1 and id=$2', [req.tenant.id, req.params.staffId]);
    if (!s) return res.status(404).json({ error: 'No such person on your team.' });
    const start = await monthStart(req);
    await pool.query(
      `insert into sales_targets (tenant_id, staff_id, month, leads, wins) values ($1,$2,(($3::timestamptz) at time zone $6)::date,$4,$5)
       on conflict (tenant_id, staff_id, month) do update set leads = excluded.leads, wins = excluded.wins`,
      [req.tenant.id, s.id, start, leads, wins, tz(req)]);
    res.json({ ok: true });
  }));
}
