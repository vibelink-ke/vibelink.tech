/**
 * Router health: CPU, memory and uptime for every reachable router, every five minutes.
 *
 * The watchdog (jobs.js) already says whether a router answers at all. This reads /system/resource over the API on
 * the routers that do, keeps the latest figures on the router row (for the Routers list) and a sample for history
 * (the chart on the router's page, kept 14 days), and tells the owner when:
 *   - CPU stays at or above the limit for three readings in a row (15 minutes, so a short spike is not an alert),
 *   - memory in use is at or above its limit for three readings in a row,
 *   - the router restarted (its uptime went backwards).
 * Each high alert is sent once, and once more when it is back to normal. The limits are per ISP, in Settings
 * (app_settings.prefs routerCpuAlertPct / routerMemAlertPct), 90% by default.
 */
import { pool, enabledTenants } from './db.js';

const SAMPLES_IN_A_ROW = 3;
const DEFAULT_LIMIT = 90;

const clampPct = (v, d) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 50 && n <= 100 ? Math.round(n) : d;
};

export async function limitsFor(tenantId) {
  const { rows: [r] } = await pool.query(
    `select prefs->>'routerCpuAlertPct' as cpu, prefs->>'routerMemAlertPct' as mem from app_settings where tenant_id=$1`, [tenantId]);
  return { cpuPct: clampPct(r?.cpu, DEFAULT_LIMIT), memPct: clampPct(r?.mem, DEFAULT_LIMIT) };
}

export async function setLimits(tenantId, { cpuPct, memPct }) {
  const next = { routerCpuAlertPct: clampPct(cpuPct, DEFAULT_LIMIT), routerMemAlertPct: clampPct(memPct, DEFAULT_LIMIT) };
  await pool.query(
    `insert into app_settings (tenant_id, prefs) values ($1, $2::jsonb)
     on conflict (tenant_id) do update set prefs = app_settings.prefs || excluded.prefs`, [tenantId, JSON.stringify(next)]);
  return limitsFor(tenantId);
}

function parseUptime(s) {
  if (!s) return null;
  const units = { w: 604800, d: 86400, h: 3600, m: 60, s: 1 };
  let total = 0, any = false;
  for (const [, n, u] of String(s).matchAll(/(\d+)([wdhms])/g)) { total += Number(n) * units[u]; any = true; }
  return any ? total : null;
}

/** Pure: given the last readings (newest first, including this one) and the limit, is it high now / was it already flagged. */
export function sustainedHigh(values, limit) {
  const recent = values.slice(0, SAMPLES_IN_A_ROW);
  return recent.length === SAMPLES_IN_A_ROW && recent.every((v) => v != null && v >= limit);
}

export async function sampleRouterHealth() {
  const { rows } = await pool.query(
    `select id, tenant_id, name, host, api_port, service_user, service_password_enc, uptime_sec,
            health_cpu_alerted, health_mem_alerted
       from routers
      where status='up' and service_user is not null and service_password_enc is not null
        and tenant_id in (${enabledTenants})`, ['routerHealth']);
  if (!rows.length) return;

  const ros = await import('./routeros.js');
  const secrets = await import('./secrets.js');
  const { notifyOwner } = await import('./jobs.js');
  const limits = new Map();

  for (const r of rows) {
    let conn;
    try {
      const password = secrets.decrypt(r.service_password_enc);
      if (!password) continue;
      conn = await ros.connect({ host: String(r.host).split('/')[0], port: r.api_port ?? 8728, user: r.service_user, password });
      const [res] = await conn.write('/system/resource/print', []);
      const cpu = res?.['cpu-load'] == null ? null : Number(res['cpu-load']);
      const total = Number(res?.['total-memory']);
      const free = Number(res?.['free-memory']);
      const mem = total > 0 && Number.isFinite(free) ? Math.round(((total - free) / total) * 1000) / 10 : null;
      const uptime = parseUptime(res?.uptime);

      await pool.query(
        `update routers set cpu_load=$2, mem_used_pct=$3, uptime_sec=$4, health_at=now(),
                ros_version=coalesce($5, ros_version) where id=$1`,
        [r.id, cpu, mem, uptime, res?.version ?? null]);
      await pool.query(
        'insert into router_health_samples (tenant_id, router_id, cpu_load, mem_used_pct, uptime_sec) values ($1,$2,$3,$4,$5)',
        [r.tenant_id, r.id, cpu, mem, uptime]);

      if (!limits.has(r.tenant_id)) limits.set(r.tenant_id, await limitsFor(r.tenant_id));
      const lim = limits.get(r.tenant_id);
      const { rows: last } = await pool.query(
        `select cpu_load, mem_used_pct from router_health_samples where router_id=$1 order by at desc limit ${SAMPLES_IN_A_ROW}`, [r.id]);

      // Restarted: uptime went backwards since the last reading (and is under an hour, so a clock glitch is not one).
      if (r.uptime_sec != null && uptime != null && uptime < Number(r.uptime_sec) && uptime < 3600) {
        await notifyOwner(r.tenant_id, `${r.name} restarted about ${Math.max(1, Math.round(uptime / 60))} minutes ago.`);
      }

      const cpuHigh = sustainedHigh(last.map((x) => (x.cpu_load == null ? null : Number(x.cpu_load))), lim.cpuPct);
      if (cpuHigh && !r.health_cpu_alerted) {
        await pool.query('update routers set health_cpu_alerted=true where id=$1', [r.id]);
        await notifyOwner(r.tenant_id, `${r.name} CPU has been at ${cpu}% for 15 minutes (limit ${lim.cpuPct}%). Customers on it may see slow speeds.`);
      } else if (!cpuHigh && r.health_cpu_alerted && cpu != null && cpu < lim.cpuPct) {
        await pool.query('update routers set health_cpu_alerted=false where id=$1', [r.id]);
        await notifyOwner(r.tenant_id, `${r.name} CPU is back to normal (${cpu}%).`);
      }

      const memHigh = sustainedHigh(last.map((x) => (x.mem_used_pct == null ? null : Number(x.mem_used_pct))), lim.memPct);
      if (memHigh && !r.health_mem_alerted) {
        await pool.query('update routers set health_mem_alerted=true where id=$1', [r.id]);
        await notifyOwner(r.tenant_id, `${r.name} memory is ${mem}% used (limit ${lim.memPct}%). A restart may be needed soon.`);
      } else if (!memHigh && r.health_mem_alerted && mem != null && mem < lim.memPct) {
        await pool.query('update routers set health_mem_alerted=false where id=$1', [r.id]);
        await notifyOwner(r.tenant_id, `${r.name} memory is back to normal (${mem}% used).`);
      }
    } catch (e) {
      console.warn('routerHealth:', r.host, '-', e.message);
    } finally {
      if (conn) ros.close(conn);
    }
  }
  await pool.query("delete from router_health_samples where at < now() - interval '14 days'").catch(() => {});
}

/** Samples for one router's chart, oldest first. hours: 1 to 336 (14 days), default 24. */
export async function history(req) {
  const hours = Math.min(336, Math.max(1, Number(req.query.hours) || 24));
  const { rows } = await pool.query(
    `select at, cpu_load, mem_used_pct, uptime_sec from router_health_samples
      where tenant_id=$1 and router_id=$2 and at > now() - make_interval(hours => $3)
      order by at`, [req.tenant.id, req.params.id, hours]);
  return { hours, samples: rows, limits: await limitsFor(req.tenant.id) };
}
