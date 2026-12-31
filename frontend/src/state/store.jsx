import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api } from '../api/client';
import { clearSnapshots, readSnapshot, saveSnapshot } from './snapshot';
import { isPlatformHost } from '../app/host';
import { setCurrency } from '../theme/tokens';

/**
 * The single app store. This is the React equivalent of the DCLogic `state`
 * object in BILLING.SYSTEM.dc.html: same slice names, but every collection is
 * loaded from the backend instead of being a literal.
 */

/**
 * Exported so a harness can supply the whole store directly.
 *
 * scripts/check-screens-live.mjs renders every screen against realistic rows,
 * which is the only way to catch the faults that matter here: a screen reading
 * a field the API does not send, or handing React an object. Both look perfect
 * against an empty store, and both have reached production — a blank Hotspot
 * page and a blank Messaging page.
 *
 * The provider below is unchanged and is still the only thing the app uses.
 */
export const StoreContext = createContext(null);

/** Collections fetched once on mount, keyed by the name the screens use. */
const COLLECTIONS = {
  clients: api.subscribers,
  tickets: api.tickets,
  leads: api.leads,
  referrers: api.referrers,
  tariffs: api.tariffs,
  routers: api.routers,
  ipPools: api.ipPools,
  liveQueue: api.liveChats,
  // `plans` backs subscribers.plan_id; `tariffs` is the separate pricing-tier table
  // behind the Internet tariffs screen. They are different tables in schema.sql.
  plans: () => api.plans(),
  hsPlans: api.hotspotPlans,
  invoices: api.invoices,
  mpesaTx: api.payments,
  vouchers: api.vouchers,
  accessCodes: api.hotspotAccessCodes,
  staff: api.staff,
  outages: api.outages,
  slaPolicies: api.slaPolicies,
  fupPolicies: api.fupPolicies,
  articles: api.articles,
  tenants: api.tenants,
  settlements: api.settlements,
  smsHistory: api.smsHistory,
  siteProfiles: api.siteProfiles,
  technicians: api.technicians,
  salesReps: api.salesReps,
  ovpnClients: api.ovpnClients,
  inventory: api.inventory,
  expenses: api.expenses,
};

const EMPTY = Object.fromEntries(Object.keys(COLLECTIONS).map((k) => [k, []]));

// What the dashboard and the sidebar counts read: asked for first, and the dashboard shows as soon as they are in.
const FIRST = new Set(['clients', 'tickets', 'mpesaTx', 'vouchers', 'routers', 'liveQueue', 'leads', 'plans', 'hsPlans']);
// What changes minute to minute: the 30-second refresh asks only for these; everything else every 5 minutes.
const LIVE = new Set(['clients', 'tickets', 'mpesaTx', 'vouchers', 'routers', 'liveQueue', 'leads', 'invoices', 'accessCodes', 'outages']);

/** Promise.allSettled, but at most `limit` running at once: a small server answers a few requests quickly rather than 35 slowly. */
async function settleLimited(fns, limit) {
  const out = new Array(fns.length);
  let next = 0;
  const worker = async () => {
    while (next < fns.length) {
      const i = next++;
      try { out[i] = { status: 'fulfilled', value: await fns[i]() }; } catch (e) { out[i] = { status: 'rejected', reason: e }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, fns.length) }, worker));
  return out;
}

export function StoreProvider({ children }) {
  const navigate = useNavigate();
  const [data, setData] = useState(EMPTY);
  const dataRef = useRef(EMPTY);
  useEffect(() => { dataRef.current = data; }, [data]);
  const [unmatched, setUnmatched] = useState([]);
  const [hotspotSettings, setHotspotSettings] = useState({});
  const [smsGateways, setSmsGateways] = useState({ available: [], configured: [] });
  // null = not read yet. Distinct from a real zero balance, which is worth alarming
  // about — the chip shows "—" until we actually know.
  const [smsCredits, setSmsCredits] = useState(null);
  const [paymentMethods, setPaymentMethods] = useState([]);
  const [settings, setSettings] = useState({ org: {}, smtp: {}, prefs: {} });
  const [updates, setUpdates] = useState({ items: [], unread: 0 });

  const [loading, setLoading] = useState(true);
  const [errors, setErrors] = useState({});

  // null = signed out, undefined = not checked yet (avoids flashing the gate).
  const [session, setSession] = useState(undefined);

  // Any request answered "licence expired" locks the app at once.
  useEffect(() => {
    const lock = () => setSession((s) => (s && !s.licenceExpired ? { ...s, licenceExpired: true } : s));
    window.addEventListener('vibelink:licence-expired', lock);
    return () => window.removeEventListener('vibelink:licence-expired', lock);
  }, []);

  // UI-only state, mirroring the mockup's non-data state fields.
  // The mobile nav drawer. Lives here because the Topbar opens it and the
  // Sidebar closes it, and they are siblings.
  const [navOpen, setNavOpen] = useState(false);

  // Remembered across reloads. It was plain useState, so every refresh threw the
  // choice away and snapped back to light.
  const [dark, setDark] = useState(() => {
    try {
      const saved = localStorage.getItem('vibelink.dark');
      if (saved !== null) return saved === '1';
      // Never chosen: follow the operating system rather than assuming light.
      return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
    } catch {
      return false;   // private browsing can throw on localStorage
    }
  });
  // Glass theme (theme/glass.css): frosted cards over a soft colourful background. Everyone's look unless
  // they press Plain on this device (a new key: the first version saved "off" for everyone who never chose).
  const [glass, setGlass] = useState(() => {
    try { return localStorage.getItem('vibelink.look') !== 'plain'; } catch { return true; }
  });
  useEffect(() => {
    try { localStorage.setItem('vibelink.look', glass ? 'glass' : 'plain'); } catch { /* private mode */ }
  }, [glass]);
  const [role, setRole] = useState('owner');
  const [searchQuery, setSearchQuery] = useState('');
  const [toastMsg, setToastMsg] = useState('');
  // Present only for a toast that should be clicked through to somewhere —
  // a plain informational toast ("Saved") has none. Kept alongside the
  // message rather than folded into it so Toast.jsx can render the two
  // differently (clickable vs not) without parsing the string.
  const [toastAction, setToastAction] = useState(null);
  const toastTimer = useRef(null);

  const toast = useCallback((msg, action = null) => {
    setToastMsg(msg);
    setToastAction(() => action);
    clearTimeout(toastTimer.current);
    // A toast worth clicking through to (a new customer ticket, a live chat
    // waiting) stays on screen until clicked or dismissed — the entire
    // point is that nobody may be looking right now, so timing it out on a
    // clock is how the one moment it mattered gets missed. A plain
    // confirmation ("Saved") still clears itself quickly.
    if (!action) toastTimer.current = setTimeout(() => setToastMsg(''), 2600);
  }, []);

  const dismissToast = useCallback(() => {
    clearTimeout(toastTimer.current);
    setToastMsg('');
    setToastAction(null);
  }, []);

  useEffect(() => () => clearTimeout(toastTimer.current), []);

  /**
   * A toast for a customer's own ticket, plan-change request, or live chat —
   * "Report a problem"/"Chat with support" on the portal, or a plan-change
   * request (also just a ticket, tagged by its subject) — the moment it
   * first shows up in a poll, not just a quiet highlight someone has to
   * notice on the Dashboard themselves.
   *
   * `seen` is a plain in-memory Set, not localStorage: it exists only to
   * stop the very first load (every already-open item, all "new" at once)
   * from toasting for each one, and to stop the 30-second poll re-toasting
   * something already announced. Losing it on a hard refresh is fine — the
   * Dashboard's own "New from customers" row is the durable record; this is
   * only ever the moment-it-happened nudge.
   */
  /**
   * A short two-note chime for new customer activity — no audio file to
   * ship or fail to load, just the Web Audio oscillator every browser
   * already has. Lazily creates one AudioContext and reuses it: browsers
   * cap how many can exist, and each one starts "suspended" until a user
   * gesture resumes it anyway, so there is no point making a fresh one per
   * chime. A tab that has never seen a click/keypress yet (autoplay policy)
   * simply stays silent rather than throwing — the toast and, on tech,
   * the SMS/push pair still carry the alert either way.
   */
  const chimeCtx = useRef(null);
  const playChime = useCallback(() => {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = chimeCtx.current ?? (chimeCtx.current = new Ctx());
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      const now = ctx.currentTime;
      [880, 1320].forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        const start = now + i * 0.11;
        gain.gain.setValueAtTime(0, start);
        gain.gain.linearRampToValueAtTime(0.18, start + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.001, start + 0.22);
        osc.connect(gain).connect(ctx.destination);
        osc.start(start);
        osc.stop(start + 0.24);
      });
    } catch { /* best-effort — a missed chime is not worth surfacing an error over */ }
  }, []);

  const seenActivityIds = useRef(null);
  const notifyNewCustomerActivity = useCallback((tickets, liveQueue) => {
    const isNewPortalTicket = (t) => t.source === 'portal' && t.status === 'open';
    const isWaitingChat = (c) => c.status === 'waiting';

    const current = new Set([
      ...(tickets ?? []).filter(isNewPortalTicket).map((t) => `ticket:${t.id}`),
      ...(liveQueue ?? []).filter(isWaitingChat).map((c) => `chat:${c.id}`),
    ]);

    if (!seenActivityIds.current) {
      // First load: remember what's already there, but nothing to announce —
      // an operator opening the app is not "3 new tickets just arrived."
      seenActivityIds.current = current;
      return;
    }

    for (const t of tickets ?? []) {
      const key = `ticket:${t.id}`;
      if (!isNewPortalTicket(t) || seenActivityIds.current.has(key)) continue;
      const isPlanChange = t.subject?.startsWith('Plan change request:');
      toast(
        isPlanChange ? `Plan change requested: ${t.subject.replace('Plan change request: ', '')}` : `New ticket: ${t.subject}`,
        { onClick: () => navigate('/tickets') },
      );
      playChime();
    }
    for (const c of liveQueue ?? []) {
      const key = `chat:${c.id}`;
      if (!isWaitingChat(c) || seenActivityIds.current.has(key)) continue;
      toast(`${c.display_name || 'A visitor'} started a chat`, { onClick: () => navigate(`/live-support?chat=${c.id}`) });
      playChime();
    }

    seenActivityIds.current = current;
  }, [toast, navigate, playChime]);

  /**
   * Fetch everything in parallel; a failing slice stays empty and is recorded.
   *
   * `quiet` skips the loading flag. The periodic refresh below uses it: without
   * it every screen would drop to its skeleton on a timer, which looks like the
   * app breaking rather than keeping itself current.
   */
  const reload = useCallback(async ({ quiet = false, live = false } = {}) => {
    // Locked out: every one of these would be refused, so do not ask.
    if (session?.licenceExpired) { setLoading(false); return; }
    // A technician uses the field app, which fetches its own (money-free) data; the office collections
    // are neither needed nor allowed.
    if (session?.role === 'technician' && !session.superAdmin) { setLoading(false); return; }
    if (!quiet) setLoading(true);
    // `tenants` is /api/tenants, superAdminOnly on the backend (see
    // server.js) — every tenant's own dashboard fetched it anyway, on every
    // mount, path change and 30-second poll, purely to feed the one screen
    // (Tenants.jsx) that only a platform owner can even reach. For anyone
    // else that was a guaranteed 403 on a timer, forever, for a collection
    // never once read. Same condition as isPlatformOwner below.
    // Only on the platform's own console (<root domain>/admin): a portal on a tenant address, the platform
    // owner's own included, is an ordinary ISP portal.
    const isPlatformOwner = isPlatformHost() && !!session?.superAdmin && session?.role === 'owner';
    const entries = Object.entries(COLLECTIONS).filter(([key]) => key !== 'tenants' || isPlatformOwner);
    // The 30-second refresh (live) asks only for what changes minute to minute. The dashboard's own lists go first,
    // at most 6 requests at a time, and the dashboard shows as soon as they are in; the rest fill in behind them.
    const wanted = live ? entries.filter(([key]) => LIVE.has(key)) : entries;
    const first = wanted.filter(([key]) => FIRST.has(key));
    const rest = wanted.filter(([key]) => !FIRST.has(key));
    const ordered = [...first, ...rest];
    const firstSettled = await settleLimited(first.map(([, fn]) => fn), 6);
    if (!quiet) {
      const partial = { ...dataRef.current };
      firstSettled.forEach((r, i) => { if (r.status === 'fulfilled') partial[first[i][0]] = Array.isArray(r.value) ? r.value : []; });
      dataRef.current = partial;
      setData(partial);
      setLoading(false);
    }
    const settledP = settleLimited(rest.map(([, fn]) => fn), 4).then((r) => [...firstSettled, ...r]);
    const extrasP = Promise.allSettled([
      api.unmatchedPayments(),
      api.hotspotSettings(),
      api.smsGateways(),
      api.smsBalance(),
      api.paymentMethods(),
      api.settings(),
      api.platformUpdates(),
    ]);
    const settled = await settledP;
    // Starts from EMPTY, not {}: a skipped collection (tenants, for anyone
    // but a platform owner) needs to land on its usual [] rather than
    // undefined — every screen already reads its slice as `store.x ?? []`,
    // but there is no reason to make that guard load-bearing for a key that
    // was never actually fetched.
    const next = live ? { ...dataRef.current } : { ...EMPTY };
    const errs = {};
    settled.forEach((r, i) => {
      const key = ordered[i][0];
      if (r.status === 'fulfilled') next[key] = Array.isArray(r.value) ? r.value : [];
      else {
        next[key] = [];
        errs[key] = r.reason?.message ?? 'failed';
      }
    });

    const extras = await extrasP;
    const val = (i, fallback) => (extras[i].status === 'fulfilled' ? extras[i].value ?? fallback : fallback);

    notifyNewCustomerActivity(next.tickets, next.liveQueue);
    dataRef.current = next;
    setData(next);
    setUnmatched(val(0, []));
    setHotspotSettings(val(1, {}));
    setSmsGateways(val(2, { available: [], configured: [] }));
    setSmsCredits(val(3, null));
    setPaymentMethods(val(4, []));
    const loadedSettings = val(5, { org: {}, smtp: {}, prefs: {} });
    setCurrency(loadedSettings?.org?.currency);   // before any screen renders with the new data
    setSettings(loadedSettings);
    const updatesVal = val(6, { updates: [], unread: 0 });
    setUpdates({ items: updatesVal.updates ?? [], unread: updatesVal.unread ?? 0 });
    setErrors((prev) => {
      if (!live) return errs;
      const merged = { ...prev };
      for (const [key] of ordered) delete merged[key];
      return { ...merged, ...errs };
    });
    setLoading(false);
    saveSnapshot(session, { data: next, unmatched: val(0, []), settings: loadedSettings });
  }, [session, notifyNewCustomerActivity]);

  /**
   * Opening the "What's new" feed clears the badge for the whole tenant, not
   * just this browser tab — see platform_updates/last_update_seen_at in
   * schema.sql. Optimistic: the badge disappears immediately rather than
   * waiting on the round trip, since there is nothing to roll back if it fails.
   */
  const markUpdatesSeen = useCallback(async () => {
    setUpdates((u) => ({ ...u, unread: 0 }));
    try {
      await api.markUpdatesSeen();
    } catch { /* the next reload() will just show it as unread again */ }
  }, []);

  /**
   * Keep every screen current without anyone pressing anything.
   *
   * Screens read from this one store, so a single refresh updates all of them:
   * a payment that lands, a router that drops, a session that ends. Thirty
   * seconds is frequent enough that a wall display is worth looking at, and
   * slow enough that it costs one request set per screen per minute.
   *
   * Paused while the tab is hidden. A dozen forgotten tabs polling all day is
   * how a small VPS ends up with a load average nobody can explain.
   */
  useEffect(() => {
    if (!session || session.licenceExpired) return undefined;
    let ticks = 0;
    const tick = () => {
      if (document.visibilityState === 'visible') {
        // Every 30 s the live lists; every 10th time (5 minutes) everything.
        reload({ quiet: true, live: ticks++ % 10 !== 0 });
        // "Is anyone online" for /chat/start's auto-reply decision is only
        // as good as this — without it, staff.last_seen only ever moved at
        // login, so someone who signed in eight hours ago and stepped away
        // still read as "online" for the rest of their session.
        api.heartbeat().catch(() => {});
      }
    };
    const id = setInterval(tick, 30000);
    // Catch up immediately on returning to the tab rather than waiting out the
    // rest of the interval on stale figures.
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [session, reload]);

  // Resolve the session first; only load tenant data once we know who is asking.
  useEffect(() => {
    let cancelled = false;
    api
      .session()
      .then((s) => !cancelled && setSession(s ?? null))
      .catch(() => !cancelled && setSession(null));
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (session) {
      // Instant start: draw the last figures this same person saw (state/snapshot.js) and fetch the
      // real ones quietly behind them, instead of a blank screen until every list has answered.
      const usable = !session.licenceExpired && !(session.role === 'technician' && !session.superAdmin);
      const snap = usable ? readSnapshot(session) : null;
      if (snap) {
        setData({ ...EMPTY, ...snap.data });
        setUnmatched(Array.isArray(snap.unmatched) ? snap.unmatched : []);
        setCurrency(snap.settings?.org?.currency);
        setSettings((s) => ({ ...s, ...snap.settings }));
        setLoading(false);
        reload({ quiet: true });
      } else reload();
    } else if (session === null) {
      clearSnapshots();
      setLoading(false);
    }
  }, [session, reload]);

  /**
   * Every collection loaded once when the session resolved and never again
   * on its own — the 30-second poll above eventually catches up, but
   * clicking from one page to the next inside that window kept showing
   * whatever was true up to half a minute ago. A payment applied on
   * Payments was invisible on Clients until either that poll fired or a
   * hard reload forced it, which is what "I have to refresh every page"
   * was: not a bug in any one screen, every screen sharing state that only
   * a background timer ever refreshed.
   *
   * Skips the very first location (the session effect above already
   * covers that load) and re-fires on every path change after, quiet so
   * navigating doesn't flash a loading state over the page that's about
   * to render anyway.
   */
  const location = useLocation();
  const lastPath = useRef(location.pathname);
  useEffect(() => {
    if (!session) return;
    if (lastPath.current === location.pathname) return;
    lastPath.current = location.pathname;
    reload({ quiet: true });
  }, [location.pathname, session, reload]);

  const signIn = useCallback(
    (s, message) => {
      setSession(s);
      if (message) toast(message);
    },
    [toast]
  );

  const signOut = useCallback(async (reason) => {
    try {
      await api.logout();
    } finally {
      setSession(null);
      setData(EMPTY);
      setUnmatched([]);
      clearSnapshots();
      // A string, not the click event a button handler would pass.
      toast(typeof reason === 'string' && reason ? reason : 'Signed out');
    }
  }, [toast]);

  /**
   * Sign out after six minutes with nobody using it.
   *
   * This screen is usually open on a shared machine at a shop counter, and it
   * shows every customer's phone number and can cut anyone off. Walking away
   * from it should not leave that open to whoever picks it up next.
   *
   * Real activity only: a keystroke, a click, a scroll, a touch. The periodic
   * refresh above deliberately does not count — a tab left open on a shelf
   * would otherwise keep itself signed in forever, which is the exact case
   * this is for.
   *
   * A phone is the harder case. Locking the screen or switching to another app
   * freezes the page's timers, so a plain countdown never fires — the person
   * comes back an hour later and is still signed in. So the last moment of
   * activity is written down (in localStorage, so it also survives the browser
   * being closed and reopened), and compared with the clock whenever the page
   * wakes: on returning to it, on opening it, and on a slow tick while it is
   * showing.
   */
  useEffect(() => {
    if (!session || session.licenceExpired) return undefined;
    // A technician's phone is in a pocket for hours between jobs; the phone's own lock is the protection.
    if (session.role === 'technician' && !session.superAdmin) return undefined;

    const LIMIT = 6 * 60 * 1000;
    const KEY = 'vibelink:last-active';
    const read = () => { try { return Number(localStorage.getItem(KEY)) || 0; } catch { return 0; } };
    const write = (t) => { try { localStorage.setItem(KEY, String(t)); } catch { /* private mode */ } };

    let signedOut = false;
    const check = () => {
      if (signedOut) return;
      const last = read();
      if (last && Date.now() - last > LIMIT) {
        signedOut = true;
        write(0);
        signOut('Signed out after 6 minutes of inactivity');
      }
    };

    // Opened (or reopened) after being away longer than the limit: sign out before anything shows.
    check();
    if (signedOut) return undefined;
    write(Date.now());

    // Written at most every few seconds: a scroll fires constantly and storage is not free.
    let lastWrite = Date.now();
    const touch = () => {
      const now = Date.now();
      if (now - lastWrite > 3000) { lastWrite = now; write(now); }
    };
    const wake = () => { if (document.visibilityState === 'visible') check(); };

    const events = ['pointerdown', 'mousedown', 'keydown', 'wheel', 'touchstart', 'touchmove', 'scroll', 'click'];
    // passive: these fire constantly during a scroll and must never delay it.
    for (const e of events) window.addEventListener(e, touch, { passive: true, capture: true });
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('focus', wake);
    window.addEventListener('pageshow', wake);
    const tick = setInterval(check, 15000);

    return () => {
      // Signed out (or the session changed): the next sign-in starts fresh.
      write(0);
      clearInterval(tick);
      for (const e of events) window.removeEventListener(e, touch, { capture: true });
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('focus', wake);
      window.removeEventListener('pageshow', wake);
    };
  }, [session, signOut]);

  /**
   * Live SMS credits. Polls our own API every 3s; the server answers from a cache
   * that `send()` invalidates, so the number moves the moment a message goes out
   * without asking the provider on every tick. Paused while the tab is hidden.
   */
  useEffect(() => {
    if (!session || session.licenceExpired) return undefined;
    if (session.role === 'technician' && !session.superAdmin) return undefined;
    let stop = false;

    const tick = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const next = await api.smsBalance();
        if (stop) return;
        setSmsCredits((prev) =>
          prev?.credits === next?.credits &&
          prev?.configured === next?.configured &&
          prev?.provider === next?.provider
            ? prev            // unchanged: keep the same object so consumers do not re-render
            : next
        );
      } catch {
        /* transient — the next tick will retry */
      }
    };

    const id = setInterval(tick, 3000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      stop = true;
      clearInterval(id);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [session]);

  // Dark mode uses the mockup's invert-filter approach; the root class is what
  // paints the page background behind the inverted tree.
  useEffect(() => {
    document.documentElement.classList.toggle('om-dark-root', dark);
    try { localStorage.setItem('vibelink.dark', dark ? '1' : '0'); } catch { /* ignore */ }
  }, [dark]);

  /** Optimistically replace one collection (used after create/delete calls). */
  const setCollection = useCallback((key, updater) => {
    setData((d) => ({ ...d, [key]: typeof updater === 'function' ? updater(d[key] ?? []) : updater }));
  }, []);

  const value = useMemo(
    () => ({
      ...data,
      unmatched,
      hotspotSettings,
      smsGateways,
      smsCredits,
      paymentMethods,
      settings,
      setSettings,
      updates,
      markUpdatesSeen,
      loading,
      errors,
      session,
      signIn,
      signOut,
      dark,
      glass,
      setGlass,
      navOpen,
      setNavOpen,
      setDark,
      role,
      setRole,
      // Platform-owner screens follow the signed-in account, not a UI toggle.
      // Both conditions matter: superAdmin alone would show this to any staff
      // role on the one tenant that happens to be flagged super-admin, not
      // just the company owner who holds that account. The backend enforces
      // this too — see superAdminOnly in server.js.
      isPlatformOwner: isPlatformHost() && !!session?.superAdmin && session?.role === 'owner',
      // Staff who may take service away from a customer. Suspend is destructive
      // enough that a support agent should not have it to hand.
      isAdmin: ['owner', 'admin'].includes(session?.role ?? role),
      searchQuery,
      setSearchQuery,
      toastMsg,
      toastAction,
      toast,
      dismissToast,
      reload,
      setCollection,
      setUnmatched,
      setHotspotSettings,
      setSmsCredits,
    }),
    [
      data, unmatched, hotspotSettings, smsGateways, smsCredits, paymentMethods, settings, updates,
      loading, errors, session, signIn, signOut, dark, glass, navOpen, role, searchQuery, toastMsg, toastAction, toast,
      dismissToast, reload, setCollection, markUpdatesSeen,
    ]
  );

  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

export function useStore() {
  const ctx = useContext(StoreContext);
  if (!ctx) throw new Error('useStore must be used inside <StoreProvider>');
  return ctx;
}
