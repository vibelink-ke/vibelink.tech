import pg from 'pg';
import { servesSubdomain } from './demo-mode.js';
// Each connection is a Postgres process with its own memory, so a small server keeps it at 20 (DB_POOL_MAX to change).
// The app spreads its requests instead (the store asks for at most 6 lists at a time).
export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: Number(process.env.DB_POOL_MAX) || 20 });

/** Run fn inside a transaction scoped to one tenant (RLS applies). */
export async function withTenant(tenantId, fn) {
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
    const out = await fn(c);
    await c.query('commit');
    return out;
  } catch (e) {
    await c.query('rollback');
    throw e;
  } finally {
    c.release();
  }
}

export async function tenantByShortcode(provider, shortcode) {
  const { rows } = await pool.query(
    'select tenant_id from tenant_payment_config where provider=$1 and shortcode=$2 limit 1',
    [provider, shortcode]
  );
  return rows[0]?.tenant_id ?? null;
}

export async function tenantByHost(host) {
  const name = String(host || '').toLowerCase().trim();
  const root = (process.env.ROOT_DOMAIN ?? 'vibelink.tech').toLowerCase();

  /**
   * The root domain belongs to no tenant.
   *
   * This matched on the first label alone, so vibelink.tech resolved to the
   * tenant whose subdomain happens to be "vibelink" — the platform's own front
   * door quietly served one ISP's captive portal and portal login to anyone who
   * visited it. Any tenant named after the root domain inherits the marketing
   * site, which is nobody's intention and not something a tenant chose.
   *
   * The subdomain has to be a label *under* the root, not the root itself.
   */
  if (!name || name === root || name === `www.${root}`) return null;

  const sub = name.split('.')[0];
  // The demo lives in its own database behind its own API (demo-mode.js): this API never answers for it, and that one for nothing else.
  if (!servesSubdomain(sub)) return null;
  // A removed tenant is no tenant here: its address answers "unknown tenant". (Before the migration that
  // adds deleted_at has run, fall back to the plain lookup rather than take every site down.)
  try {
    const { rows } = await pool.query('select * from tenants where subdomain=$1 and deleted_at is null', [sub]);
    return rows[0] ?? null;
  } catch (e) {
    if (e.code !== '42703') throw e;
    const { rows } = await pool.query('select * from tenants where subdomain=$1', [sub]);
    return rows[0] ?? null;
  }
}

/**
 * The gateway to charge through for a provider.
 * A tenant may hold several paybills/tills per provider, so prefer the one
 * flagged default and fall back to the oldest configured row.
 */
export async function config(tenantId, provider) {
  const { rows } = await pool.query(
    `select * from tenant_payment_config
     where tenant_id=$1 and provider=$2 and scope = 'tenant'
     order by is_default desc, id
     limit 1`,
    [tenantId, provider]
  );
  return rows[0] ?? null;
}

/**
 * config(), but a customer's router gets first say when the tenant has
 * actually assigned one of their own paybills to that site (site_profiles.
 * payment_config_id) — otherwise identical to config(). A tenant running
 * one paybill never sets this on any router, so this is a no-op fallback
 * to config() for the common case; it only changes behaviour once an
 * operator has deliberately picked a specific paybill for a specific site
 * under Site payment profiles.
 */
export async function configForRouter(tenantId, provider, routerId, connectionType = null) {
  if (routerId) {
    const { rows: [viaSite] } = await pool.query(
      `select tpc.* from site_profiles sp
         join tenant_payment_config tpc on tpc.id = sp.payment_config_id
        where sp.router_id=$1 and sp.tenant_id=$2 and tpc.provider=$3
          and (sp.connection_type is null or sp.connection_type = $4)
        order by (sp.connection_type is not null) desc, sp.site limit 1`,
      [routerId, tenantId, provider, connGroup(connectionType)]
    );
    if (viaSite) return viaSite;
  }
  return config(tenantId, provider);
}

/** fibre | wireless | null — a PMP or P2P customer is wireless. */
export const connGroup = (t) => (t === 'pmp' || t === 'ptp' ? 'wireless' : t === 'fibre' ? 'fibre' : null);

/**
 * The site payment profile that applies to a customer on this router: one made for their connection type wins over
 * one for every customer at the site.
 */
export async function siteProfileFor(tenantId, routerId, connectionType = null) {
  if (!routerId) return null;
  const { rows: [sp] } = await pool.query(
    `select * from site_profiles where tenant_id=$1 and router_id=$2
        and (connection_type is null or connection_type = $3)
      order by (connection_type is not null) desc, site limit 1`,
    [tenantId, routerId, connGroup(connectionType)]
  ).catch(() => ({ rows: [] }));
  return sp ?? null;
}

/**
 * The platform owner's dedicated paybill for collect-and-settle (see
 * tenant_payment_config.is_platform_collect) — deliberately separate from
 * config()'s pick, which is whatever that same tenant uses for its own
 * ordinary SaaS billing. Callers fall back to config() when this returns
 * null, so setting one up is optional, not a breaking requirement.
 */
export async function platformCollectConfig(tenantId, provider) {
  const { rows } = await pool.query(
    `select * from tenant_payment_config where tenant_id=$1 and provider=$2 and (scope = 'platform' or is_platform_collect)
      order by (scope = 'platform') desc, is_platform_collect desc, id limit 1`,
    [tenantId, provider]
  );
  return rows[0] ?? null;
}

/**
 * What Safaricom actually charges for a B2C payout of this size — used only
 * when a tenant's settlement_fee_mode is 'tiered' (jobs.js's payoutRow), to
 * pass that cost on to them rather than have the platform absorb it. Table
 * is editable (Settings → B2C fee tiers, platform-owner only) since Safaricom
 * updates this tariff periodically.
 */
export async function b2cFee(amount) {
  const { rows: [tier] } = await pool.query(
    `select fee from b2c_fee_tiers
     where min_amount <= $1 and (max_amount is null or $1 <= max_amount)
     order by min_amount desc limit 1`,
    [amount]
  );
  return Number(tier?.fee ?? 0);
}

/** True unless the tenant has explicitly switched this cron job off. */
export async function jobEnabled(tenantId, job) {
  const { rows } = await pool.query(
    'select enabled from automation_jobs where tenant_id=$1 and job=$2', [tenantId, job]);
  return rows[0]?.enabled ?? true;
}

/** SQL fragment: tenants that have NOT disabled `job`. Use as `tenant_id in (...)`. */
export const enabledTenants = `
  select t.id from tenants t
  left join automation_jobs a on a.tenant_id = t.id and a.job = $1
  where coalesce(a.enabled, true) and t.deleted_at is null`;
