/**
 * Instant start: the last data this person loaded, kept on the device so the
 * next visit draws the dashboard straight away while the real figures load
 * behind it (a second or two later every screen is current again).
 *
 * Only ever shown after the server has confirmed the session, and only to the
 * same person on the same portal with the same role and permissions, so a
 * snapshot can never show anyone data they could not already see. Anything
 * that works like a password is left out: vouchers and access codes entirely,
 * and any field whose name looks like a password, secret, token or key is
 * stripped from every row (router records keep their name and status, not
 * their passwords or keys). Wiped on sign-out and whenever the browser turns
 * out to be signed out.
 */

const PREFIX = 'vibelink.snap.';
const VERSION = 1;
const MAX_CHARS = 3_500_000;   // well inside the ~5 MB a browser allows per site
const MAX_AGE_MS = 3 * 24 * 3600 * 1000;
// A voucher or access code IS the credential (its code field), so those two are never saved at all.
const SKIP = new Set(['vouchers', 'accessCodes']);
const SECRETISH = /pass|secret|token|apikey|_key$|^key$|private|pin$|^pin|otp|credential/i;

function hash(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

const keyFor = (session) => {
  if (!session?.id) return null;
  const perms = Object.keys(session.perms ?? {}).filter((k) => session.perms[k]).sort().join(',');
  return `${PREFIX}${window.location.host}.${session.id}.${hash(`${session.role}|${session.superAdmin ? 1 : 0}|${perms}`)}`;
};

const clean = (row) => {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) if (!SECRETISH.test(k)) out[k] = v;
  return out;
};

export function clearSnapshots() {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k?.startsWith(PREFIX)) localStorage.removeItem(k);
    }
  } catch { /* private mode */ }
}

let lastSaved = 0;
export function saveSnapshot(session, { data, unmatched, settings }, { force = false } = {}) {
  const key = keyFor(session);
  if (!key) return;
  const now = Date.now();
  if (!force && now - lastSaved < 120_000) return;   // every couple of minutes is plenty
  lastSaved = now;
  try {
    const collections = {};
    for (const [k, rows] of Object.entries(data ?? {})) {
      if (SKIP.has(k) || !Array.isArray(rows)) continue;
      collections[k] = rows.map(clean);
    }
    const body = JSON.stringify({
      v: VERSION,
      at: now,
      data: collections,
      unmatched: Array.isArray(unmatched) ? unmatched.map(clean) : [],
      settings: { org: settings?.org ?? {}, prefs: settings?.prefs ?? {} },
    });
    clearSnapshots();   // one per browser: the newest sign-in only
    if (body.length <= MAX_CHARS) localStorage.setItem(key, body);
  } catch { /* full or private mode: just start the slow way next time */ }
}

export function readSnapshot(session) {
  const key = keyFor(session);
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const snap = JSON.parse(raw);
    if (snap?.v !== VERSION || !(Date.now() - snap.at < MAX_AGE_MS)) return null;
    return snap;
  } catch { return null; }
}
