/**
 * "Employee of the month", combined across every role rather than technicians alone.
 *
 * A technician's contribution is a count of tickets resolved; a salesperson's is
 * revenue their clients have actually paid in; office/support staff who resolve
 * tickets score exactly like a technician does — there is deliberately no third
 * metric invented for them (see the conversation this shipped from). Those two
 * units cannot be compared directly (10 tickets vs KES 40,000 means nothing set
 * against each other), so each person is scored as a fraction of their own lane's
 * best performer for the period, and the two lanes are then compared on that
 * normalized score — whoever is relatively furthest ahead of their own peers wins,
 * regardless of which lane they were in.
 *
 * Both jobs.js's monthly cron (the actual award: SMS, push, reward expense) and
 * server.js's live leaderboard routes (Team jobs / Dashboard, still in progress
 * for the current month) share this so the two never disagree about who's ahead.
 */
import { pool } from './db.js';

async function jobsLane(tenantId, start, end) {
  const { rows } = await pool.query(
    `select assigned_to as staff_id, count(*)::int as n, max(resolved_at) as last_at
       from tickets
      where tenant_id=$1 and assigned_to is not null and status='resolved'
        and resolved_at >= $2 and resolved_at < $3
      group by assigned_to`,
    [tenantId, start, end]);
  return rows;
}

async function salesLane(tenantId, start, end) {
  const { rows } = await pool.query(
    // Credited to whoever brought the lead in (its referrer, when that is a staff member) — assigned_to is the
    // technician following up the installation, which is not selling.
    // Package fees only: per client, what they paid in the period capped at one package's price, so an installation
    // fee, a top-up or periods paid ahead do not count as selling.
    `select r.staff_id as staff_id,
            coalesce(sum(least(w.amt, coalesce(nullif(coalesce(s.custom_price, pl.price), 0), w.amt))), 0) as n,
            max(w.last_at) as last_at
       from leads l
       join referrers r on r.id = l.referrer_id
       join subscribers s on s.id = l.subscriber_id
       left join plans pl on pl.id = s.plan_id
       join (select subscriber_id, sum(amount) as amt, max(received_at) as last_at from payments
              where tenant_id=$1 and status='applied' and received_at >= $2 and received_at < $3
              group by subscriber_id) w on w.subscriber_id = l.subscriber_id
      where l.tenant_id=$1 and r.staff_id is not null
      group by r.staff_id
     having sum(w.amt) > 0`,
    [tenantId, start, end]);
  return rows;
}

/** Every staff member's best lane for the period, ranked by that normalized score. */
export async function leaderboard(tenantId, start, end) {
  const [jobs, sales, { rows: staff }] = await Promise.all([
    jobsLane(tenantId, start, end),
    salesLane(tenantId, start, end),
    pool.query('select id, name from staff where tenant_id=$1', [tenantId]),
  ]);
  const nameById = Object.fromEntries(staff.map((s) => [s.id, s.name]));
  const maxJobs = Math.max(0, ...jobs.map((r) => r.n));
  const maxSales = Math.max(0, ...sales.map((r) => Number(r.n)));

  // How far ahead of the next person in their own lane (1 = level, or nobody else in it). Each lane's leader
  // always scores exactly 1, so without this the top technician and the top salesperson tied every month and
  // the winner came down to row order — which is what made the name keep changing.
  const runnerUp = (vals, v) => { const rest = vals.filter((x) => x < v); return rest.length ? Math.max(...rest) : v; };
  const jobVals = jobs.map((r) => r.n);
  const saleVals = sales.map((r) => Number(r.n));
  const lead = (vals, v) => { const r = runnerUp(vals, v); return r > 0 ? v / r : 1; };

  const entries = [
    ...jobs.map((r) => ({ staffId: r.staff_id, metric: 'jobs', value: r.n, score: maxJobs ? r.n / maxJobs : 0,
      lead: lead(jobVals, r.n), lastAt: r.last_at })),
    ...sales.map((r) => ({ staffId: r.staff_id, metric: 'sales', value: Number(r.n), score: maxSales ? Number(r.n) / maxSales : 0,
      lead: lead(saleVals, Number(r.n)), lastAt: r.last_at })),
  ].filter((e) => nameById[e.staffId]);

  // A staff member can appear in both lanes (a salesperson who also closes tickets) —
  // keep only their best-scoring one, so the board shows one row per person.
  const best = new Map();
  for (const e of entries) {
    const cur = best.get(e.staffId);
    if (!cur || order(e, cur) < 0) best.set(e.staffId, e);
  }
  return [...best.values()]
    .map((e) => ({ ...e, name: nameById[e.staffId] }))
    .sort(order);
}

/**
 * Ranking, fixed so the same figures always give the same order: higher score; then the bigger lead over
 * their own lane's runner-up; then whoever got there first (their last job / payment of the period came
 * earlier); then name. The database returns grouped rows in no particular order, so a tie must never be
 * left to it.
 */
function order(a, b) {
  if (b.score !== a.score) return b.score - a.score;
  if (b.lead !== a.lead) return b.lead - a.lead;
  const ta = a.lastAt ? new Date(a.lastAt).getTime() : Infinity;
  const tb = b.lastAt ? new Date(b.lastAt).getTime() : Infinity;
  if (ta !== tb) return ta - tb;
  return String(a.name ?? a.staffId).localeCompare(String(b.name ?? b.staffId));
}

/** The single winner for the period, or null if nobody had any qualifying activity. */
export async function winner(tenantId, start, end) {
  const board = await leaderboard(tenantId, start, end);
  return board[0] ?? null;
}

/**
 * A finished month's winner, decided once and kept. Recomputing it later gave a different name whenever last
 * month's figures moved — a ticket reopened (which clears resolved_at), a payment applied or reversed late, a
 * client's package price changed. The first time a finished month is asked for (the 1st-of-month job, or the
 * Dashboard banner if someone opens it before that runs) it is saved, and every later read returns that.
 * Works without the table too (before its SQL has been run): it just falls back to computing live.
 */
export async function monthAward(tenantId, monthStart) {
  const start = new Date(monthStart.getFullYear(), monthStart.getMonth(), 1);
  const end = new Date(start.getFullYear(), start.getMonth() + 1, 1);
  const month = `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, '0')}-01`;
  const saved = async () => {
    const { rows: [r] } = await pool.query(
      `select a.staff_id, a.metric, a.value, s.name from eotm_awards a
         left join staff s on s.id = a.staff_id and s.tenant_id = a.tenant_id
        where a.tenant_id=$1 and a.month=$2`, [tenantId, month]);
    return r ? { staffId: r.staff_id, metric: r.metric, value: Number(r.value), name: r.name ?? 'Former staff member', saved: true } : null;
  };
  try {
    const have = await saved();
    if (have) return have;
  } catch (e) {
    if (e.code === '42P01') return winner(tenantId, start, end); // table not created yet
    throw e;
  }
  const top = await winner(tenantId, start, end);
  if (!top) return null;
  await pool.query(
    `insert into eotm_awards (tenant_id, month, staff_id, metric, value) values ($1, $2, $3, $4, $5)
     on conflict (tenant_id, month) do nothing`, [tenantId, month, top.staffId, top.metric, top.value]);
  return (await saved()) ?? top; // another request may have saved first — theirs stands
}
