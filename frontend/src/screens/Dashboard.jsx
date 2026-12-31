import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { CountUp, Shimmer } from '../ui/motion';
import { color, font, radius, kes, cur } from '../theme/tokens';
import { useStore } from '../state/store';
import { api } from '../api/client';
import { Button } from '../ui/primitives';

const RANGES = ['Today', 'Yesterday', 'Last 7 days', 'Last 30 days', 'This month'];

const CHANNELS = [
  { label: 'Paybill C2B — PPPoE', swatch: '#1652d9', providers: ['daraja'] },
  { label: 'KopoKopo STK — hotspot', swatch: '#4c8dff', providers: ['kopokopo'] },
  { label: 'Bank STK push', swatch: '#c9a227', providers: ['bankstk'] },
  { label: 'Till / paybill (no API)', swatch: '#c3ccc6', providers: ['manual_till'] },
  { label: 'Mobile money and cards (Africa)', swatch: '#7a4cff', providers: ['flutterwave', 'paystack', 'azampay', 'yopayments', 'chapa', 'paychangu', 'mtnmomo', 'airtel', 'mpesatz', 'pesapal'] },
];

const card = {
  background: color.cardBg,
  border: `1px solid ${color.line}`,
  borderRadius: radius.lg,
  padding: '18px 20px',
  display: 'flex',
  flexDirection: 'column',
  minWidth: 0,
};

function Tile({ label, value, hint, onClick, valueColor }) {
  const loading = useStore().loading;
  return (
    <div
      onClick={onClick}
      style={{
        ...card,
        padding: '16px 18px',
        gap: 8,
        cursor: onClick ? 'pointer' : 'default',
      }}
    >
      <span style={{ fontSize: 11.5, fontWeight: 600, letterSpacing: '.06em', color: color.muted }}>{label}</span>
      <span style={{ fontFamily: font.mono, fontSize: 26, fontWeight: 500, letterSpacing: '-.02em', color: valueColor ?? color.ink }}>
        {loading ? <Shimmer w="64%" h={26} /> : <CountUp value={value} />}
      </span>
      {loading ? <Shimmer w="80%" h={11} /> : <span style={{ fontSize: 12.5, color: color.neutralInk }}>{hint}</span>}
    </div>
  );
}

/** 1234567890 -> "1.15 GB" */
const fmtBytes = (n) => {
  const b = Number(n) || 0;
  if (b >= 1024 ** 4) return `${(b / 1024 ** 4).toFixed(2)} TB`;
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(2)} GB`;
  if (b >= 1024 ** 2) return `${(b / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.round(b / 1024)} KB`;
};

const greeting = (h = new Date().getHours()) =>
  h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';

/** "Good afternoon, Peter", and on a holiday (or over the festive season) the wish for it. */
function HeaderGreeting({ name }) {
  const [wish, setWish] = useState(null);
  useEffect(() => {
    let live = true;
    api.holidayToday().then((r) => { if (live && r?.local?.wish) setWish({ text: `${r.local.wish}!`, id: r.local.id }); }).catch(() => {});
    return () => { live = false; };
  }, []);
  const first = String(name ?? '').trim().split(/\s+/)[0];
  const d = new Date();
  const festive = (d.getMonth() === 11 && d.getDate() >= 20) || (d.getMonth() === 0 && d.getDate() <= 3);
  const line = wish?.text ?? (festive ? 'Happy holidays!' : null);
  const icon = !line ? '' : wish && ['eid_fitr', 'eid_adha'].includes(wish.id) ? ' 🌙' : wish && wish.id === 'new_year' ? ' 🎆' : festive ? ' 🎄' : ' 🎉';
  return (
    <h1 style={{ margin: 0, fontSize: 24, fontWeight: 600, letterSpacing: '-.02em' }}>
      {line && <style>{'@keyframes dgWish{0%{background-position:0% 50%}100%{background-position:200% 50%}}'}</style>}
      {greeting()}{first ? `, ${first}` : ''}
      {line && (
        <>
          <span style={{ marginLeft: 10, fontWeight: 700, background: 'linear-gradient(90deg,#e11d48,#f59e0b,#16a34a,#e11d48)', backgroundSize: '200% auto', WebkitBackgroundClip: 'text', backgroundClip: 'text', color: 'transparent', animation: 'dgWish 4s linear infinite' }}>
            {line}
          </span>{icon}
        </>
      )}
    </h1>
  );
}

export default function Dashboard() {
  // Its own request: the dashboard should still render if the run log cannot
  // be read, since everything else on it comes from elsewhere.
  // Data moved through the routers in the last 24 hours, refreshed every minute.
  const [usage, setUsage] = useState(null);
  // Today's figures (backend today.js): money in against yesterday by now, who expires today, sites offline, what needs a person.
  const [day, setDay] = useState(null);
  useEffect(() => {
    const load = () => api.today().then(setDay).catch(() => {});
    load();
    const id = setInterval(() => { if (!document.hidden) load(); }, 60000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => {
    const load = () => api.usage24h().then(setUsage).catch(() => {});
    load();   // the first read regardless of tab visibility; only the repeats wait for the tab to be showing
    const id = setInterval(() => { if (!document.hidden) load(); }, 60000);
    return () => clearInterval(id);
  }, []);
  // SmartOLT (only for tenants who have it): ONUs waiting to be authorised, and ONUs with no light.
  const { session: soSession } = useStore();   // (the main `store` below is declared after this)
  const smartoltOn = !!soSession?.features?.smartolt && !!soSession?.perms?.['smartolt.view'];
  const [so, setSo] = useState(null);
  useEffect(() => {
    if (!smartoltOn) return undefined;
    const load = () => api.smartoltSummary().then(setSo).catch(() => {});
    load();
    const id = setInterval(() => { if (!document.hidden) load(); }, 60000);
    return () => clearInterval(id);
  }, [smartoltOn]);
  const [runs, setRuns] = useState(null);
  useEffect(() => { api.automationRuns().then(setRuns).catch(() => {}); }, []);
  // Null until the first answer, so "reading" and "nothing ran" stay distinct.
  const [recent, setRecent] = useState(null);
  useEffect(() => { api.automationRecent().then(setRecent).catch(() => setRecent([])); }, []);

  // Company-wide recognition, not just the fuller Leads -> Performance
  // leaderboard's own business — top of the Dashboard is where everyone
  // actually looks, not just whoever opens Leads.
  const [topPerformer, setTopPerformer] = useState(null);
  useEffect(() => {
    api.salesPerformance()
      .then((rows) => setTopPerformer([...rows].sort((a, b) => Number(b.earned_this_month) - Number(a.earned_this_month))[0] ?? null))
      .catch(() => setTopPerformer(null));
  }, []);

  const store = useStore();
  const navigate = useNavigate();
  const [range, setRange] = useState('Today');
  const [menuOpen, setMenuOpen] = useState(false);
  // Gates just the raw revenue figures on this page (collected/PPPoE
  // income tiles, the collections chart, KES-at-risk) — everything else
  // here (online count, tickets, automation) stays visible to anyone who
  // can reach the Dashboard at all. Undefined session (still loading)
  // fails closed rather than flashing money figures before perms arrive.
  const canSeeFinance = !!store.session?.perms?.['dashboard.finance'];

  // Collected today / PPPoE today / the 7-day-by-channel chart, below — a real
  // date-ranged query (GET /api/dashboard/collections), not derived from
  // store.mpesaTx. That list caps at the 500 most recent payments of every
  // kind, which a tenant with real volume blows through in well under a day —
  // "today" starts losing its own earlier transactions, and any day further
  // back than that has no rows left in the capped list at all, reading as
  // revenue crashing to zero when it was actually climbing.
  const [collections, setCollections] = useState(null);
  // The hotspot half of Active and Online, counted by the server (see /api/dashboard/hotspot): the
  // vouchers list this used to count is capped at the newest 1000.
  const [hsCounts, setHsCounts] = useState(null);
  useEffect(() => {
    const load = () => api.dashboardHotspot().then(setHsCounts).catch(() => setHsCounts(null));
    load();
    const id = setInterval(() => { if (!document.hidden) load(); }, 60000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => {
    const load = () => api.dashboardCollections().then(setCollections).catch(() => {});
    load();
    const id = setInterval(() => { if (!document.hidden) load(); }, 60000);
    return () => clearInterval(id);
  }, []);


  const today = useMemo(
    () =>
      new Date().toLocaleDateString('en-KE', {
        weekday: 'long',
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      }),
    []
  );

  // Fetched here rather than added to the shared collections: it is the tenant's
  // own standing with us, and only this screen shows it.
  const [licence, setLicence] = useState(null);
  useEffect(() => {
    let live = true;
    api.licence().then((l) => { if (live) setLicence(l); }).catch(() => {});
    return () => { live = false; };
  }, []);

  const clients = store.clients ?? [];

  // New PPPoE services (subscriber rows) created this calendar month, Nairobi
  // time, against last month. Month boundaries are read in Nairobi rather than
  // the browser's own zone so a line added at 00:30 on the 1st counts toward
  // the new month for everyone, wherever the dashboard happens to be open.
  const newServices = useMemo(() => {
    const ym = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' }).slice(0, 7);
    const thisYm = ym(new Date());
    const [y, m] = thisYm.split('-').map(Number);
    const lastYm = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
    let cur = 0;
    let prev = 0;
    for (const c of clients) {
      if (!c.created_at) continue;
      const k = ym(c.created_at);
      if (k === thisYm) cur += 1;
      else if (k === lastYm) prev += 1;
    }
    return { cur, prev };
  }, [clients]);
  /**
   * "Active" is entitlement, not connection: a PPPoE subscription in good
   * standing, or a hotspot code that is activated and not yet expired
   * (status='in_use' — the field really does read "in_use," which is the
   * closest thing vouchers have to "active"). Either can be true while the
   * customer's device is not currently on the network — someone who paid
   * this morning and has not connected yet is active, not online.
   */
  const hotspotActive = (store.vouchers ?? []).filter((v) => v.status === 'in_use');
  const active = [...clients.filter((c) => c.status === 'active'), ...hotspotActive];
  /*
   * Connected right now, which is not the same as having an active
   * subscription — and the tile said ONLINE NOW while counting the latter. One
   * customer with a paid-up line read as one customer online, on a night when
   * the router was not even reachable.
   */
  const pppoeOnline = clients.filter((c) => c.online);
  /**
   * /api/subscribers — clients above — is PPPoE only; a hotspot guest never
   * gets a subscribers row at all, they exist only as a voucher. The hint
   * text below already claimed to split "N PPPoE · M hotspot", but the
   * hotspot half read status='in_use' — active, not online — so every
   * still-valid code counted as connected, guest present or not. vouchers
   * now carries a real `online` flag (the same radacct/live_sessions check
   * /api/subscribers already used for PPPoE), so this can finally ask
   * "connected right now" instead of "activated at some point."
   */
  const hotspotOnline = hotspotActive.filter((v) => v.online);
  const online = [...pppoeOnline, ...hotspotOnline];
  // The server's exact count when it answered; the capped list only as a fallback.
  const hotspotOnlineN = hsCounts ? hsCounts.online : hotspotOnline.length;
  const hotspotActiveN = hsCounts ? hsCounts.active : hotspotActive.length;
  const onlineN = pppoeOnline.length + hotspotOnlineN;
  const activeN = clients.filter((c) => c.status === 'active').length + hotspotActiveN;

  // "Collected today" / PPPoE-only / channels used — from the real date-ranged
  // query above (collections), not summed from store.mpesaTx, which quietly
  // drops rows once a tenant's daily volume passes the /api/payments cap.
  const collected = collections?.today?.total ?? 0;
  // PPPoE only: a payment applied to a subscriber's account, not a hotspot
  // voucher sale — subscriber_id/voucher_id are mutually exclusive on a
  // payment row, split the same way the backend query itself splits them.
  const collectedPppoeToday = collections?.today?.pppoe ?? 0;
  // The "last 7 days" chart heading was once paired with an unrelated
  // "today" total — this sums the same 7 real days the chart below draws.
  const collected7d = (collections?.days ?? [])
    .reduce((a, d) => a + Object.values(d.byProvider ?? {}).reduce((x, v) => x + v, 0), 0);
  // How many distinct payment channels actually collected something today,
  // not how many individual transactions came in — "across 6 payments" read
  // like six separate gateways when it was six M-Pesa STK receipts on one till.
  const channelsUsed = collections?.today?.channels ?? 0;

  /**
   * The chart under "Collections by channel · last 7 days" never actually
   * drew anything — each day column was a flat 1px line and a label, sized
   * from nothing, so the chart looked identical whether collections were
   * zero or ten thousand shillings. Real per-day, per-channel totals for
   * the trailing 7 (Nairobi) days the backend already bucketed, stacked in
   * the same order CHANNELS lists them.
   */
  const chartDays = useMemo(() => (collections?.days ?? []).map((d) => {
    const segments = CHANNELS.map((c) => ({
      swatch: c.swatch,
      total: c.providers.reduce((a, prov) => a + Number(d.byProvider?.[prov] ?? 0), 0),
    }));
    // d.iso is the Nairobi calendar date the backend already bucketed by — read as a plain UTC
    // date purely to get its weekday name, not to re-derive the boundary itself.
    const label = new Date(`${d.iso}T00:00:00Z`).toLocaleDateString('en-KE', { weekday: 'short', timeZone: 'UTC' });
    return { label, iso: d.iso, total: segments.reduce((a, s) => a + s.total, 0), segments, byService: d.byService ?? {} };
  }), [collections]);
  const chartPeak = Math.max(1, ...chartDays.map((d) => d.total));
  // Clicking a bar opens that day's hotspot / PPPoE split under the chart; clicking it again closes it.
  const [openDayIso, setOpenDayIso] = useState(null);
  const openDay = chartDays.find((d) => d.iso === openDayIso) ?? null;

  const expiring = useMemo(() => {
    const limit = Date.now() + 72 * 3600 * 1000;
    return clients.filter((c) => c.expires_at && new Date(c.expires_at).getTime() <= limit && c.status !== 'suspended');
  }, [clients]);

  // wallet_balance is pooled per account_code — two expiring lines on the
  // same account would otherwise count that one shared balance twice.
  const atRisk = [...new Map(expiring.map((c) => [c.account_code, c])).values()]
    .reduce((a, c) => a + Number(c.wallet_balance ?? 0), 0);
  const openTickets = (store.tickets ?? []).filter((t) => t.status !== 'resolved').length;
  // A customer's own report (source='portal' — "report a problem", a plan
  // change request) getting lost inside the general open-ticket count is
  // worse than a staff-raised one: nobody else necessarily knows it exists
  // yet, unlike a ticket a staff member just raised themselves.
  const newFromCustomers = (store.tickets ?? []).filter((t) => t.source === 'portal' && t.status === 'open').length;

  /**
   * Last month's Employee of the month, on the dashboard for everyone to see — not just on Team jobs, which most
   * roles never open. Shown for the first week of the new month only (the recognition is worth a moment, not a
   * permanent fixture crowding out today's numbers). Combines tickets resolved with sales revenue brought in,
   * normalized so a salesperson can win this too — see /api/team/eotm (eotm.js).
   */
  const [lastMonthMvp, setLastMonthMvp] = useState(null);
  useEffect(() => {
    if (new Date().getDate() > 7) return;
    const monthLabel = new Date(new Date().getFullYear(), new Date().getMonth() - 1, 1)
      .toLocaleDateString('en-KE', { month: 'long' });
    api.eotm('last_month')
      .then((d) => setLastMonthMvp(d.winner ? { ...d.winner, month: monthLabel } : null))
      .catch(() => setLastMonthMvp(null));
  }, []);
  const mvpAchievement = lastMonthMvp && (lastMonthMvp.metric === 'sales'
    ? `${cur()} ${Math.round(lastMonthMvp.value).toLocaleString('en-KE')} brought in`
    : `${lastMonthMvp.value} job${lastMonthMvp.value === 1 ? '' : 's'} finished`);

  const exportCsv = () => {
    const rows = [
      ['metric', 'value'],
      ['range', range],
      ...(canSeeFinance ? [['collected', collected]] : []),
      ['online', activeN],
      ['unmatched', store.unmatched.length],
    ];
    const blob = new Blob([rows.map((r) => r.join(',')).join('\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `dashboard-${range.toLowerCase().replace(/\s+/g, '-')}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
    store.toast('Dashboard exported');
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 20, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <HeaderGreeting name={store.session?.name} />
          <p style={{ margin: 0, fontSize: 13.5, color: color.neutralInk }}>
            {today} · everything below runs on autopilot
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <div style={{ position: 'relative' }}>
            <Button onClick={() => setMenuOpen((o) => !o)}>{range} ▾</Button>
            {menuOpen && (
              <div
                style={{
                  position: 'absolute',
                  top: 38,
                  right: 0,
                  zIndex: 30,
                  minWidth: 170,
                  background: '#fff',
                  border: `1px solid ${color.line}`,
                  borderRadius: 10,
                  padding: 5,
                  boxShadow: '0 14px 32px rgba(18,23,21,.14)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 1,
                }}
              >
                {RANGES.map((r) => (
                  <div
                    key={r}
                    onClick={() => {
                      setRange(r);
                      setMenuOpen(false);
                      store.toast('Dashboard range: ' + r);
                    }}
                    style={{ padding: '8px 11px', borderRadius: 7, fontSize: 13, cursor: 'pointer' }}
                  >
                    {r}
                  </div>
                ))}
              </div>
            )}
          </div>
          <Button onClick={exportCsv}>Export</Button>
        </div>
      </div>

      {lastMonthMvp && (
        <div
          style={{
            display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap',
            padding: '14px 18px', borderRadius: radius.lg,
            background: 'linear-gradient(90deg, #eafaf1 0%, #f4fdf8 100%)', border: `1px solid #bfe8d2`,
          }}
        >
          <span style={{ fontSize: 26, lineHeight: 1 }}>🏆</span>
          <span style={{ fontSize: 14, color: color.ink }}>
            <b>Employee of the month</b> for {lastMonthMvp.month}: <b>{lastMonthMvp.name}</b> — {mvpAchievement}
          </span>
          <Button
            onClick={async () => {
              const { downloadCertificate } = await import('../lib/export');
              await downloadCertificate(`employee-of-the-month-${lastMonthMvp.month.toLowerCase().replace(/\s+/g, '-')}.pdf`, {
                company: store.session?.company,
                title: `Employee of the Month — ${lastMonthMvp.month}`,
                name: lastMonthMvp.name,
                category: lastMonthMvp.metric === 'sales' ? 'Top performer — Sales team' : 'Top performer — Technical team',
                subtitle: 'In recognition of outstanding work',
                signerName: store.session?.name,
                // "Director" reads better on a signed certificate than the internal role
                // name "owner" — every other role is shown as-is, just capitalized.
                signerTitle: store.session?.role
                  ? (store.session.role === 'owner' ? 'Director' : store.session.role[0].toUpperCase() + store.session.role.slice(1))
                  : undefined,
                logoUrl: '/api/public/favicon',
              });
            }}
            style={{ marginLeft: 'auto' }}
          >
            🖨 Certificate
          </Button>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 14 }}>
        {canSeeFinance && (
          <>
            <Tile
              label="COLLECTED TODAY"
              value={`${cur()} ${kes(collected)}`}
              hint={(() => {
                // Against yesterday up to this same time of day, so a morning is not compared with a whole day.
                const y = day?.moneyYesterdaySoFar;
                const t = day?.money?.today;
                const pct = y > 0 && t != null ? Math.round(((t - y) / y) * 100) : null;
                const channels = collected ? `across ${channelsUsed} channel${channelsUsed === 1 ? '' : 's'}` : 'no collections yet';
                if (pct == null) return channels;
                return (
                  <>
                    <span style={{ color: pct < 0 ? color.rust : color.green, fontWeight: 600 }}>{pct >= 0 ? '+' : '−'}{Math.abs(pct)}% on yesterday by now</span>
                    {' · '}{channels}
                  </>
                );
              })()}
            />
            <Tile
              label="PPPOE INCOME TODAY"
              value={`${cur()} ${kes(collectedPppoeToday)}`}
              hint={collected ? `${Math.round((collectedPppoeToday / collected) * 100)}% of today's total` : 'no collections yet'}
            />
          </>
        )}
        <Tile
          label="ONLINE NOW"
          value={onlineN}
          hint={`${pppoeOnline.length} PPPoE · ${hotspotOnlineN} hotspot connected right now`}
        />
        <Tile
          label="ACTIVE"
          value={activeN}
          hint="paid & valid — online or not"
        />
        {day?.expiring && (
          <Tile
            label="EXPIRE TODAY"
            value={day.expiring.count}
            hint={day.expiredYesterday ? `${day.expiredYesterday} expired yesterday, not renewed` : 'not yet renewed'}
            onClick={() => navigate('/clients')}
          />
        )}
        {day?.sitesDown && (
          <Tile
            label="SITES OFFLINE"
            value={day.sitesDown.length}
            valueColor={day.sitesDown.length ? color.rust : undefined}
            hint={day.sitesDown.length ? `${day.sitesDown[0].name}${day.sitesDown.length > 1 ? ` and ${day.sitesDown.length - 1} more` : ''} →` : `all ${day.sitesTotal} online`}
            onClick={() => navigate('/routers')}
          />
        )}
        {day?.tickets && (
          <Tile
            label="OPEN TICKETS"
            value={day.tickets.open}
            valueColor={day.tickets.old ? color.amberInk : undefined}
            hint={day.tickets.old ? `${day.tickets.old} over 24 h →` : 'none waiting long'}
            onClick={() => navigate('/tickets')}
          />
        )}
        <Tile
          label="NEW SERVICES THIS MONTH"
          value={newServices.cur}
          hint={`${newServices.prev} last month`}
          onClick={() => navigate('/clients')}
        />
        {so?.enabled && (
          <>
            <Tile
              label="ONUS WAITING"
              value={so.waiting}
              valueColor={so.waiting ? color.amberInk : undefined}
              hint={so.waiting ? 'found by SmartOLT, to authorise →' : 'nothing waiting to be authorised'}
              onClick={() => navigate('/smartolt?tab=authorise')}
            />
            <Tile
              label="ONUS ON LOS"
              value={so.los}
              valueColor={so.los ? color.rust : undefined}
              hint={so.los ? `no light${so.offline ? ` · ${so.offline} more offline` : ''} →` : `${so.online} of ${so.total} online`}
              onClick={() => navigate('/smartolt?tab=onus&show=los')}
            />
          </>
        )}
        {/* Counted from the growth of every accounting session, so it is what actually
            moved, not an estimate. The first day shows when counting began. */}
        <Tile
          label="DATA USED (24H)"
          value={usage ? fmtBytes(usage.total) : '—'}
          hint={!usage ? 'counting…'
            : !usage.total ? 'nothing recorded yet'
              : `${fmtBytes(usage.hotspot ?? 0)} hotspot · ${fmtBytes(usage.total - (usage.hotspot ?? 0))} PPPoE${
                usage.since && new Date(usage.since) > new Date(Date.now() - 23.5 * 3600 * 1000)
                  ? ` · since ${new Date(usage.since).toLocaleTimeString('en-KE', { hour: '2-digit', minute: '2-digit' })}`
                  : ''}`}
        />
        {/* From the job run log. This was a hardcoded zero, so the tile said
            nothing had happened however much had. */}
        {/* Job runs, said plainly. This counted background executions — the
            watchdog alone is 1,440 a day — under a label promising
            "activations, suspends, SMS, receipts", so the number looked like
            work done for customers when it is the scheduler ticking. */}
        {store.isPlatformOwner && (
          <Tile
            label="AUTOMATION RUNS (24H)"
            value={runs?.total ?? '—'}
            valueColor={runs?.failures ? color.rust : undefined}
            hint={runs
              ? (runs.failures ? `${runs.failures} failed` : 'background jobs, all succeeded')
              : 'background jobs'}
            onClick={() => navigate('/automation')}
          />
        )}
        <Tile
          label="NEEDS A HUMAN"
          value={store.unmatched.length}
          valueColor={store.unmatched.length ? color.rust : color.neutralInk}
          hint="unmatched payments →"
          onClick={() => navigate('/payments')}
        />
      </div>

      {day && (() => {
        // What needs a person today, worst first, plus a low SMS balance (the same balance the top bar shows).
        const sms = store.smsCredits;
        const smsLeft = sms == null ? null : sms.configured ? (sms.credits ?? 0) : (store.smsGateways?.platformBalance ?? 0);
        const items = [...(day.attention ?? [])];
        if (smsLeft != null && smsLeft < 200) items.push({ level: smsLeft < 50 ? 'high' : 'medium', text: `SMS balance: ${smsLeft} left`, to: '/settings?tab=sms' });
        // One line per account: a customer with two lines expiring today is one call, not two.
        const byAccount = new Map();
        for (const c of day.expiring?.first ?? []) {
          const k = c.account_code ?? c.id;
          const x = byAccount.get(k) ?? { ...c, lines: 0 };
          x.lines += 1; byAccount.set(k, x);
        }
        const expiring = [...byAccount.values()];
        const dot = { high: color.rust, medium: color.amberInk, low: color.green };
        const row = { display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', border: `1px solid ${color.line}`, borderRadius: radius.md, background: color.cardBg, cursor: 'pointer', fontSize: 13.5 };
        const head = { fontSize: 11.5, fontWeight: 600, letterSpacing: '.06em', color: color.muted, marginBottom: 6 };
        if (!items.length && !expiring.length) return null;
        return (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 14 }}>
            <div>
              <div style={head}>NEEDS A PERSON</div>
              <div style={{ display: 'grid', gap: 6 }}>
                {items.length === 0 && <div style={{ fontSize: 13, color: color.muted }}>Nothing waiting.</div>}
                {items.map((a, i) => (
                  <div key={i} role="button" tabIndex={0} onClick={() => navigate(a.to)} onKeyDown={(e) => { if (e.key === 'Enter') navigate(a.to); }} style={row}>
                    <span aria-hidden="true" style={{ width: 9, height: 9, borderRadius: '50%', background: dot[a.level] ?? color.muted, flex: 'none' }} />
                    <span style={{ flex: 1 }}>{a.text}</span>
                    <span style={{ color: color.green, fontWeight: 600, fontSize: 12.5 }}>Open</span>
                  </div>
                ))}
              </div>
            </div>
            {expiring.length > 0 && (
              <div>
                <div style={head}>EXPIRING TODAY</div>
                <div style={{ display: 'grid', gap: 6 }}>
                  {expiring.map((c) => (
                    <div key={c.account_code ?? c.id} role="button" tabIndex={0} onClick={() => navigate(`/clients/${c.id}`)} onKeyDown={(e) => { if (e.key === 'Enter') navigate(`/clients/${c.id}`); }} style={{ ...row, justifyContent: 'space-between' }}>
                      <span>{c.name}{c.lines > 1 ? <span style={{ color: color.muted }}> · {c.lines} lines</span> : null}</span>
                      <span style={{ fontFamily: font.mono, color: color.muted }}>{c.account_code}</span>
                    </div>
                  ))}
                  {day.expiring.count > (day.expiring.first?.length ?? 0) && (
                    <span style={{ fontSize: 12.5, color: color.muted }}>and {day.expiring.count - day.expiring.first.length} more</span>
                  )}
                </div>
              </div>
            )}
          </div>
        );
      })()}

      {(canSeeFinance || store.isPlatformOwner) && (
      <div style={{ display: 'grid', gridTemplateColumns: canSeeFinance && store.isPlatformOwner ? 'minmax(0, 1.55fr) minmax(0, 1fr)' : '1fr', gap: 14 }}>
        {canSeeFinance && (
          <div style={{ ...card, gap: 18 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontSize: 14.5, fontWeight: 600 }}>Collections by channel · last 7 days</span>
              <span style={{ fontFamily: font.mono, fontSize: 12, color: color.neutralInk }}>{cur()} {kes(collected7d)}</span>
            </div>
            <div className="vl-chart" style={{ display: 'flex', alignItems: 'flex-end', gap: 14, height: 170 }}>
              {chartDays.map((day, i) => (
                <div
                  key={i}
                  onClick={() => day.total > 0 && setOpenDayIso((prev) => (prev === day.iso ? null : day.iso))}
                  title={day.total > 0 ? `${cur()} ${kes(day.total)} — click for hotspot and PPPoE` : undefined}
                  style={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', gap: 3, height: '100%', cursor: day.total > 0 ? 'pointer' : 'default', opacity: openDayIso && openDayIso !== day.iso ? 0.45 : 1, transition: 'opacity .15s' }}
                >
                  {day.total > 0 ? (
                    <>
                      <span style={{ textAlign: 'center', fontSize: 10.5, fontFamily: font.mono, color: color.neutralInk }}>{kes(day.total)}</span>
                      <div
                        className="vl-bar-v"
                        style={{
                          height: `${Math.max(2, (day.total / chartPeak) * 100)}%`,
                          display: 'flex', flexDirection: 'column-reverse',
                          borderRadius: '3px 3px 0 0', overflow: 'hidden',
                        }}
                      >
                        {day.segments.filter((s) => s.total > 0).map((s, si) => (
                          <div key={si} style={{ background: s.swatch, height: `${(s.total / day.total) * 100}%` }} />
                        ))}
                      </div>
                    </>
                  ) : (
                    <div style={{ height: 1, background: '#c3ccc6' }} />
                  )}
                  <span style={{ textAlign: 'center', fontSize: 11, color: color.muted, paddingTop: 5 }}>{day.label}</span>
                </div>
              ))}
            </div>
            {openDay && (() => {
              const rows = [
                { key: 'hotspot', label: 'Hotspot', swatch: '#f59e0b' },
                { key: 'pppoe', label: 'PPPoE', swatch: '#3b82f6' },
                { key: 'other', label: 'Other', swatch: '#9ca3af' },
              ].filter((r) => r.key !== 'other' || openDay.byService.other?.amount > 0);
              const longDate = new Date(`${openDay.iso}T00:00:00Z`).toLocaleDateString('en-KE', { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'UTC' });
              return (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10, border: '1px solid rgba(127,127,127,.25)', borderRadius: 8, padding: '12px 14px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                    <span style={{ fontSize: 13, fontWeight: 600 }}>{longDate} · {cur()} {kes(openDay.total)}</span>
                    <span onClick={() => setOpenDayIso(null)} title="Close" style={{ cursor: 'pointer', fontSize: 15, color: color.muted, padding: '0 4px' }}>✕</span>
                  </div>
                  {rows.map((r) => {
                    const v = openDay.byService[r.key] ?? { amount: 0, count: 0 };
                    const pct = openDay.total > 0 ? Math.round((v.amount / openDay.total) * 100) : 0;
                    return (
                      <div key={r.key} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
                          <span style={{ width: 9, height: 9, borderRadius: 2, background: r.swatch }} />
                          <span style={{ flex: 1 }}>{r.label} <span style={{ color: color.muted }}>· {v.count} payment{v.count === 1 ? '' : 's'}</span></span>
                          <span style={{ fontFamily: font.mono }}>{cur()} {kes(v.amount)}</span>
                          <span style={{ fontFamily: font.mono, color: color.muted, width: 38, textAlign: 'right' }}>{pct}%</span>
                        </div>
                        <div style={{ height: 6, borderRadius: 3, background: 'rgba(127,127,127,.18)', overflow: 'hidden' }}>
                          <div className="vl-bar-h" style={{ width: `${pct}%`, height: '100%', background: r.swatch }} />
                        </div>
                      </div>
                    );
                  })}
                  <span onClick={() => navigate(`/payments?tab=all&day=${openDay.iso}`)} style={{ alignSelf: 'flex-start', fontSize: 12.5, color: '#3b82f6', cursor: 'pointer' }}>
                    See these transactions →
                  </span>
                </div>
              );
            })()}
            <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap', borderTop: '1px solid #eef0ec', paddingTop: 12 }}>
              {CHANNELS.map((c) => (
                <span
                  key={c.label}
                  onClick={() => navigate(`/payments?tab=all&channel=${c.providers.join(',')}`)}
                  title={`See ${c.label} transactions`}
                  style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12.5, color: '#4a524c', cursor: 'pointer' }}
                >
                  <span style={{ width: 9, height: 9, borderRadius: 2, background: c.swatch }} />
                  {c.label}
                </span>
              ))}
            </div>
          </div>
        )}

        {store.isPlatformOwner && (
          <div style={{ ...card, gap: 14 }}>
            <span style={{ fontSize: 14.5, fontWeight: 600 }}>Live automation feed</span>
            {/* Real rows from job_runs. This was a fixed sentence saying nothing
                had run yet, on a system where a job fires every minute — which
                reads as automation having been switched off or taken away. */}
            {recent === null ? (
              <div style={{ padding: '26px 0', textAlign: 'center', fontSize: 12.5, color: color.muted }}>
                Reading the log…
              </div>
            ) : recent.length === 0 ? (
              <div style={{ padding: '26px 0', textAlign: 'center', fontSize: 12.5, color: color.muted }}>
                Nothing has run in the last day. If that is unexpected, the API container may have
                restarted recently — the schedule starts with it.
              </div>
            ) : (
              <div style={{ display: 'grid', gap: 6, maxHeight: 320, overflowY: 'auto' }}>
                {recent.map((r, i) => (
                  <div
                    key={`${r.job}-${r.ran_at}-${i}`}
                    style={{ display: 'flex', gap: 10, alignItems: 'baseline', fontSize: 12.5 }}
                  >
                    <span style={{ color: r.ok ? color.green : color.rust, fontWeight: 700 }}>
                      {r.ok ? '✓' : '✕'}
                    </span>
                    <span style={{ fontWeight: 600 }}>{r.job}</span>
                    <span style={{ color: color.muted }}>
                      {r.error ? r.error.slice(0, 60) : `${r.ms ?? 0} ms`}
                    </span>
                    <span style={{ marginLeft: 'auto', color: color.muted, fontFamily: font.mono, fontSize: 11.5 }}>
                      {new Date(r.ran_at).toLocaleTimeString('en-KE', { hour: '2-digit', minute: '2-digit' })}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 14 }}>
        <div style={{ ...card, gap: 12 }}>
          <span style={{ fontSize: 14.5, fontWeight: 600 }}>Expiring next 72 hours</span>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
            <span style={{ fontFamily: font.mono, fontSize: 30, fontWeight: 500 }}>{expiring.length}</span>
            <span style={{ fontSize: 13, color: color.neutralInk }}>accounts{canSeeFinance ? ` · ${cur()} ${kes(atRisk)} at risk` : ''}</span>
          </div>
          <div style={{ height: 8, borderRadius: radius.pill, background: '#eef0ec', overflow: 'hidden', display: 'flex' }}>
            {expiring.length > 0 && (
              <>
                <div style={{ width: '62%', background: color.green }} />
                <div style={{ width: '24%', background: color.amber }} />
                <div style={{ width: '14%', background: '#c05a2e' }} />
              </>
            )}
          </div>
          <span style={{ fontSize: 12.5, color: color.neutralInk }}>
            {expiring.length ? `${expiring.length} account(s) need renewal` : 'No accounts expiring yet'}
          </span>
        </div>

        {topPerformer && Number(topPerformer.earned_this_month) > 0 && (
          <div
            style={{
              ...card, gap: 6, cursor: 'pointer',
              background: 'linear-gradient(135deg, #eef7f0, #f8fbf3)',
              border: `1px solid ${color.green}44`,
            }}
            onClick={() => navigate('/leads?tab=performance')}
          >
            {/* Top commission earner, not the Employee of the Month banner above (which combines every role) —
                a different, deliberately narrower question: who is earning the most from leads named as their
                referral this month, commission only. See /api/leads/sales-performance's own comment. */}
            <span style={{ fontSize: 11.5, fontWeight: 600, letterSpacing: '.06em', color: color.green }}>
              💰 TOP COMMISSION EARNER
            </span>
            <span style={{ fontSize: 20, fontWeight: 700 }}>{topPerformer.name}</span>
            <span style={{ fontSize: 12.5, color: color.neutralInk }}>
              {(() => {
                // Sales closed this month: leads marked won, or clients whose first payment earned this commission, whichever is more.
                const closed = Math.max(Number(topPerformer.won_this_month) || 0, Number(topPerformer.commissions_this_month) || 0);
                return `${closed} sale${closed === 1 ? '' : 's'} closed`;
              })()}
              · {kes(topPerformer.earned_this_month)} earned this month
            </span>
          </div>
        )}

        <div
          style={{
            ...card, gap: 12,
            // Same card, but a customer waiting on a reply nobody has seen
            // yet gets a border that actually stands out against the rest
            // of a dashboard that's otherwise all neutral tones.
            border: newFromCustomers > 0 ? `1px solid ${color.rust}` : card.border,
          }}
        >
          <span style={{ fontSize: 14.5, fontWeight: 600 }}>Support inbox</span>
          {newFromCustomers > 0 && (
            <button
              onClick={() => navigate('/tickets')}
              style={{
                display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                fontSize: 13, fontWeight: 700, color: '#fff', background: color.rust,
                border: 'none', borderRadius: radius.md, padding: '8px 11px', cursor: 'pointer',
                font: 'inherit', textAlign: 'left', width: '100%',
              }}
            >
              <span>New from customers</span>
              <span style={{ fontFamily: font.mono }}>{newFromCustomers}</span>
            </button>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13 }}>
              <span>Open tickets</span>
              <span style={{ fontFamily: font.mono }}>{openTickets}</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13 }}>
              <span>Auto-resolved by bot today</span>
              <span style={{ fontFamily: font.mono, color: color.neutralInk }}>0</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13 }}>
              <span>Avg. first response</span>
              <span style={{ fontFamily: font.mono }}>—</span>
            </div>
          </div>
        </div>

        {/* Licence standing. The invoice card is deliberately absent most of the
            month: it appeared permanently at KES 0, which trained everyone to
            ignore the one place that will later say they owe money. */}
        <div className="no-invert" style={{ ...card, background: '#0f1a17', borderColor: '#0f1a17', color: '#e6ece8', gap: 10 }}>
          <span style={{ fontSize: 14.5, fontWeight: 600 }}>Licence</span>
          {licence?.licenceEnds ? (
            <>
              <span style={{ fontFamily: font.mono, fontSize: 24, fontWeight: 500 }}>
                {new Date(licence.licenceEnds).toLocaleDateString('en-KE', { day: 'numeric', month: 'short', year: 'numeric' })}
              </span>
              <span style={{ fontSize: 12.5, color: licence.daysLeft <= 5 ? '#f0a58a' : '#93a09a' }}>
                {licence.daysLeft > 0
                  ? `valid for ${licence.daysLeft} more day${licence.daysLeft === 1 ? '' : 's'}`
                  : 'expired'}
              </span>
            </>
          ) : (
            <span style={{ fontSize: 12.5, color: '#93a09a' }}>No expiry set</span>
          )}

          {licence?.expiringSoon && (
            <span style={{ fontSize: 12.5, color: '#f0a58a', borderTop: '1px solid #1e2c27', paddingTop: 10 }}>
              Renew soon to avoid the account going read-only.
            </span>
          )}

          {licence?.readOnly && (
            <span style={{ fontSize: 12.5, color: '#f0a58a', borderTop: '1px solid #1e2c27', paddingTop: 10 }}>
              Licence expired — you can view everything but not make changes.
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
