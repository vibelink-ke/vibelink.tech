import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { pool } from './db.js';
import { loadPermissions } from './permissions.js';

const scrypt = promisify(crypto.scrypt);

const SESSION_COOKIE = 'billing_session';
const SESSION_DAYS = 30;
const SHORT_SESSION_HOURS = 12;   // "Keep me signed in" unchecked

/* ── password hashing ─────────────────────────────────────── */

/** scrypt with a per-password salt. Format: scrypt$N$salt$hash, all base64. */
export async function hashPassword(plain) {
  const salt = crypto.randomBytes(16);
  const N = 16384;
  const key = await scrypt(plain, salt, 64, { N, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return ['scrypt', N, salt.toString('base64'), key.toString('base64')].join('$');
}

/** Constant-time verify. Returns false rather than throwing on a malformed hash. */
export async function verifyPassword(plain, stored) {
  if (!stored) return false;
  const [scheme, N, saltB64, keyB64] = String(stored).split('$');
  if (scheme !== 'scrypt') return false;
  try {
    const salt = Buffer.from(saltB64, 'base64');
    const expected = Buffer.from(keyB64, 'base64');
    const actual = await scrypt(plain, salt, expected.length, { N: Number(N), r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/* ── sessions ─────────────────────────────────────────────── */

/**
 * Whether this staff member may use their account at all: not when HR marks them suspended or terminated, or their
 * contract's last day has passed. The owner (the account holder) and the platform owner are never shut out this way.
 * Returns the reason to show, or null.
 */
export function accessBlock(row) {
  if (!row || row.is_super_admin || row.role === 'owner' || row.role === 'platform_admin') return null;
  if (row.employment_status === 'suspended') return 'Your account is suspended. Speak to your manager.';
  if (row.employment_status === 'terminated') return 'Your employment has ended, so this account is closed.';
  if (row.contract_ended) return `Your contract ended on ${String(row.contract_ends_at).slice(0, 10)}, so this account is closed. Speak to your manager if it is being renewed.`;
  return null;
}

export async function staffAccessBlock(staffId) {
  const { rows: [r] } = await pool.query(
    `select st.role, st.is_super_admin, h.employment_status, h.contract_ends_at::text as contract_ends_at,
            (h.contract_ends_at is not null and h.contract_ends_at < (now() at time zone 'Africa/Nairobi')::date) as contract_ended
       from staff st left join hr_profiles h on h.staff_id = st.id where st.id = $1`, [staffId]);
  return accessBlock(r);
}

export async function createSession(staffId, tenantId, { remember = true } = {}) {
  // Every way of signing in (password, code, fingerprint, magic link) ends here, so this is the one gate.
  const blocked = await staffAccessBlock(staffId);
  if (blocked) throw Object.assign(new Error(blocked), { status: 403, httpStatus: 403 });
  const token = crypto.randomBytes(32).toString('base64url');
  const ms = remember ? SESSION_DAYS * 864e5 : SHORT_SESSION_HOURS * 36e5;
  const expiresAt = new Date(Date.now() + ms);
  await pool.query(
    'insert into admin_sessions (token, staff_id, tenant_id, expires_at) values ($1,$2,$3,$4)',
    [token, staffId, tenantId, expiresAt]
  );
  return { token, expiresAt };
}

export async function readSession(token) {
  if (!token) return null;
  const { rows: [row] } = await pool.query(
    `select s.token, s.tenant_id, st.id as staff_id, st.name, st.email, st.username,
            st.role, st.is_super_admin,
            h.employment_status, h.contract_ends_at::text as contract_ends_at,
            (h.contract_ends_at is not null and h.contract_ends_at < (now() at time zone 'Africa/Nairobi')::date) as contract_ended,
            t.name as company, t.subdomain, t.status as tenant_status, t.suspended_reason as tenant_suspended_reason,
            (t.licence_ends is not null and t.licence_ends < current_date) as licence_lapsed,
            t.platform_collect_enabled, t.settlement_method, t.settlement_frequency, t.settlement_time, t.settlement_phone,
            t.settlement_till, t.settlement_bank_name, t.settlement_bank_paybill, t.settlement_account_number
     from admin_sessions s
     join staff st on st.id = s.staff_id
     join tenants t on t.id = s.tenant_id
     left join hr_profiles h on h.staff_id = st.id
     where s.token = $1 and s.expires_at > now()`,
    [token]
  );
  return row ?? null;
}

export const destroySession = (token) =>
  pool.query('delete from admin_sessions where token = $1', [token]);

/* ── handing a session to another subdomain ───────────────── */

const HANDOFF_SECONDS = 60;

/** One-use ticket the apex gives out so a tenant's own hostname can adopt the session. */
export async function createHandoff(sessionToken) {
  const token = crypto.randomBytes(32).toString('base64url');
  await pool.query(
    `insert into session_handoffs (token, session_token, expires_at)
     values ($1, $2, now() + ($3 || ' seconds')::interval)`,
    [token, sessionToken, HANDOFF_SECONDS]
  );
  return token;
}

/**
 * Redeem a ticket, at most once.
 *
 * The update is the guard: `used_at is null` inside the statement means two
 * simultaneous requests cannot both come away with the session, without needing
 * a transaction around a read.
 */
export async function consumeHandoff(token) {
  if (!token) return null;
  const { rows: [row] } = await pool.query(
    `update session_handoffs set used_at = now()
      where token = $1 and used_at is null and expires_at > now()
      returning session_token`,
    [token]
  );
  return row?.session_token ?? null;
}

export const pruneHandoffs = () =>
  pool.query('delete from session_handoffs where expires_at < now()').catch(() => {});

/* ── password reset / magic-link sign-in ─────────────────────── */

const RESET_MINUTES = 30;
const MAGIC_MINUTES = 15;
// An invite isn't urgent the way a password reset is — the person may not
// see the SMS/email for a day or two — so it gets far longer to be redeemed.
const INVITE_MINUTES = 60 * 24 * 3;

/** Minted for a staff row before any session exists — that is what it is for. */
export async function createLoginToken(staffId, purpose) {
  const token = crypto.randomBytes(24).toString('base64url');
  const minutes = purpose === 'magic' ? MAGIC_MINUTES : purpose === 'invite' ? INVITE_MINUTES : RESET_MINUTES;
  await pool.query(
    `insert into login_tokens (token, staff_id, purpose, expires_at)
     values ($1, $2, $3, now() + ($4 || ' minutes')::interval)`,
    [token, staffId, purpose, minutes]
  );
  return token;
}

/**
 * Check whether a token is still redeemable without spending it — used
 * before asking for the rest of a form (a username, which might turn out
 * to be taken) so a fixable mistake doesn't burn a one-time invite link.
 */
export async function peekLoginToken(token, purpose) {
  if (!token) return null;
  const { rows: [row] } = await pool.query(
    `select staff_id from login_tokens where token=$1 and purpose=$2 and used_at is null and expires_at > now()`,
    [token, purpose]
  );
  return row?.staff_id ?? null;
}

/** Redeem at most once, and only for the purpose it was minted for. */
export async function consumeLoginToken(token, purpose) {
  if (!token) return null;
  const { rows: [row] } = await pool.query(
    `update login_tokens set used_at = now()
      where token = $1 and purpose = $2 and used_at is null and expires_at > now()
      returning staff_id`,
    [token, purpose]
  );
  return row?.staff_id ?? null;
}

export const pruneLoginTokens = () =>
  pool.query('delete from login_tokens where expires_at < now()').catch(() => {});

/** Opportunistic cleanup so expired rows do not accumulate. */
export const pruneSessions = () =>
  pool.query('delete from admin_sessions where expires_at < now()').catch(() => {});

/* ── cookie plumbing ──────────────────────────────────────── */

export function setSessionCookie(res, token, expiresAt) {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Expires=${expiresAt.toUTCString()}`,
  ];
  // Secure would break plain-http local development; set it everywhere else.
  if (process.env.NODE_ENV === 'production') parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(res) {
  res.append('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

/** Minimal cookie parse — avoids pulling in cookie-parser for one value. */
export function sessionToken(req) {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const pair of raw.split(';')) {
    const i = pair.indexOf('=');
    if (i === -1) continue;
    if (pair.slice(0, i).trim() === SESSION_COOKIE) return decodeURIComponent(pair.slice(i + 1).trim());
  }
  return null;
}

/**
 * Shape handed to the browser. Never includes the hash or the token.
 *
 * perms is this session's role resolved against the tenant's actual
 * (possibly customized) matrix — requirePermission already checks this
 * server-side on every route, but until now nothing told the frontend
 * what the result would be, so a nav item or a widget could only ever
 * gate itself on a hardcoded role check, silently ignoring anything a
 * tenant changed under Staff & Roles. A super-admin session gets every
 * key true, matching requirePermission's own is_super_admin bypass.
 */
const smartoltEnabled = async (tenantId) => {
  try {
    const { rows: [r] } = await pool.query('select enabled from smartolt_config where tenant_id=$1', [tenantId]);
    return !!r?.enabled;
  } catch { return false; }   // before the migration has run
};

/**
 * SkyPlan as the Map: included with the licence. On for the platform owner, for every paying ISP (active status, licence
 * not lapsed), and for any other ISP it has been switched on for by hand (a trial being shown it, a gift).
 */
const skyplanEnabled = async (s) => {
  if (s.is_super_admin) return true;
  if (s.tenant_status === 'active' && !s.licence_lapsed) return true;
  try {
    const { rows: [r] } = await pool.query('select skyplan_enabled from tenants where id=$1', [s.tenant_id]);
    return !!r?.skyplan_enabled;
  } catch { return false; }   // before the migration has run
};

export const publicSession = async (s) => ({
  // The signed-in staff member's own id — "My jobs" (FieldTech.jsx) and the sidebar's own-jobs count key off this
  // (t.assigned_to === session.id). It was never sent to the browser at all, so both always matched nothing,
  // for every staff member on every tenant, not only the owner.
  id: s.staff_id,
  email: s.email,
  username: s.username,
  name: s.name,
  role: s.role,
  company: s.company,
  subdomain: s.subdomain,
  superAdmin: s.is_super_admin,
  perms: s.is_super_admin
    ? Object.fromEntries(Object.keys(await loadPermissions(s.tenant_id)).map((k) => [k, true]))
    : Object.fromEntries(
        Object.entries(await loadPermissions(s.tenant_id)).map(([k, byRole]) => [k, !!byRole[s.role]])
      ),
  platformCollectEnabled: s.platform_collect_enabled,
  // Which optional integrations this tenant has switched on, so the app can show or hide their pages.
  features: { smartolt: await smartoltEnabled(s.tenant_id), skyplan: await skyplanEnabled(s) },
  // Known the moment they sign in, so an expired tenant lands on the licence page
  // rather than on a dashboard that then redirects.
  // Judged from the date itself, not only the stored status: the status is updated
  // by a job, and an expired licence must not wait for it.
  licenceExpired: s.tenant_status === 'readonly'
    || (s.tenant_status === 'suspended' && s.tenant_suspended_reason === 'expired')
    || (['active', 'trial'].includes(s.tenant_status) && !!s.licence_lapsed),
  settlementMethod: s.settlement_method,
  settlementFrequency: s.settlement_frequency,
  settlementTime: String(s.settlement_time ?? '00:00').slice(0, 5),
  settlementPhone: s.settlement_phone,
  settlementTill: s.settlement_till,
  settlementBankName: s.settlement_bank_name,
  settlementBankPaybill: s.settlement_bank_paybill,
  settlementAccountNumber: s.settlement_account_number,
});
