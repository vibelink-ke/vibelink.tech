import React, { useEffect, useMemo, useRef, useState } from 'react';
import { readStatement } from '../lib/mpesaStatement';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { color, font, radius, kes, cur } from '../theme/tokens';
import { useStore } from '../state/store';
import { useAction, ActionResult } from '../ui/action';
import { api } from '../api/client';
import { exportTable, downloadInvoice } from '../lib/export';
import { useInvoicePay } from '../ui/invoicePay';
import ExportMenu from '../ui/ExportMenu';
import { Badge, Button, Empty, Field, Input, Modal, Screen, Select, Table, Textarea } from '../ui/primitives';

const TABS = [
  { id: 'unmatched', label: 'Unmatched' },
  { id: 'failed', label: 'Failed STK' },
  { id: 'all', label: 'All transactions' },
  { id: 'invoices', label: 'Invoices' },
  { id: 'reports', label: 'M-Pesa report' },
  { id: 'sites', label: 'By site' },
  { id: 'settlements', label: 'Settlements' },
];

const card = {
  background: color.cardBg,
  border: `1px solid ${color.line}`,
  borderRadius: radius.lg,
  padding: '16px 18px',
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
  minWidth: 0,
};

const Row = ({ k, v }) => (
  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 13.5 }}>
    <span style={{ color: color.muted }}>{k}</span>
    <span style={{ fontWeight: 600 }}>{v}</span>
  </div>
);

const Tile = ({ label, value, hint, dim, onClick }) => (
  <div style={onClick ? { ...card, cursor: 'pointer' } : card} onClick={onClick}>
    <span style={{ fontSize: 11.5, fontWeight: 600, letterSpacing: '.06em', color: color.muted }}>{label}</span>
    <span style={{ fontFamily: font.mono, fontSize: 24, color: dim ? color.neutralInk : color.ink }}>{value}</span>
    <span style={{ fontSize: 12.5, color: color.neutralInk }}>{hint}</span>
  </div>
);

const money = (n) => `${cur()} ${kes(n)}`;
const when = (d) => (d ? new Date(d).toLocaleString('en-KE', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');
// Daraja can report a hashed/tokenized value in place of the real MSISDN on a C2B
// confirmation (see payments/apply.js) — a real Kenyan number is at most 12 digits
// once normalised (254 + 9), so anything longer is that token, not a phone number
// worth showing (or dialling, or copying) on this screen.
const phone = (p) => (p && String(p).length <= 12 ? p : '—');
// Full local timestamp, seconds included — matches the paybill provider's own portal
// (which is what an operator reconciles against), unlike the day/hour/minute `when()`
// used elsewhere on this screen for a quick glance.
const whenFull = (d) => {
  if (!d) return '—';
  const t = new Date(d);
  const pad = (n) => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}`;
};

/** Pick a client for a payment: type part of a name, account, phone or login to narrow the list. */
function ClientPicker({ clients, value, onChange }) {
  const [q, setQ] = useState('');
  const shown = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const hay = (c) => [c.name, c.account_code, c.phone, c.pppoe_username, c.username, c.email].filter(Boolean).join(' ').toLowerCase();
    const hit = words.length ? clients.filter((c) => { const h = hay(c); return words.every((w) => h.includes(w)); }) : clients;
    // The chosen client stays in the list even when the search no longer matches it.
    const chosen = clients.find((c) => c.id === value);
    return chosen && !hit.includes(chosen) ? [chosen, ...hit] : hit;
  }, [clients, q, value]);
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
      <span style={{ fontSize: 12, fontWeight: 500, color: color.inkSoft }}>Apply to client</span>
      <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by name, account, phone or login" autoFocus />
      <Select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        options={[
          { value: '', label: !clients.length ? 'No clients loaded' : shown.length ? `Select a client… (${shown.length}${q ? ' match' + (shown.length === 1 ? '' : 'es') : ''})` : 'No client matches that search' },
          ...shown.map((c) => ({ value: c.id, label: `${c.name} · ${c.account_code}${c.phone ? ' · ' + c.phone : ''}` })),
        ]}
      />
    </label>
  );
}

export default function Payments() {
  const store = useStore();
  const pay = useInvoicePay(store);
  const [tab, setTab] = useState('unmatched');
  const [resolving, setResolving] = useState(null);
  const [picked, setPicked] = useState([]);          // ids of the unmatched payments ticked for a batch
  const [batchOpen, setBatchOpen] = useState(false);
  const [assignTo, setAssignTo] = useState('');
  const [busy, setBusy] = useState(false);

  // Coming from the top-bar search ("?open=<payment id>"): jump to Unmatched and open it, same as clicking Resolve.
  const [params, setParams] = useSearchParams();
  const openId = params.get('open');
  useEffect(() => {
    if (!openId) return;
    // The list loads asynchronously after this screen mounts, so the match may not be here yet on the first pass —
    // keep watching store.unmatched until it shows up, rather than giving up on an empty list.
    const p = (store.unmatched ?? []).find((x) => x.id === openId);
    if (!p) return;
    setTab('unmatched');
    setResolving(p);
    setAssignTo('');
    setParams((sp) => { sp.delete('open'); return sp; }, { replace: true });
  }, [openId, store.unmatched]); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * Coming from a chart click (Dashboard's "Collections by channel", or the "Collections tracking" chart just below):
   * switches to All transactions and narrows the list to that day, channel or month. Captured once into local state
   * (not left in the URL) so "Reset filters" has something to clear back to.
   */
  const [chartFilter, setChartFilter] = useState(null);   // { day } | { channel: [...] } | { month, year }
  useEffect(() => {
    const tabParam = params.get('tab');
    const day = params.get('day');
    const channel = params.get('channel');
    const month = params.get('month');
    const year = params.get('year');
    if (!tabParam && !day && !channel && !month) return;
    if (tabParam) setTab(tabParam);
    if (day) setChartFilter({ day });
    else if (channel) setChartFilter({ channel: channel.split(',') });
    else if (month) setChartFilter({ month: Number(month), year: Number(year) });
    setParams((sp) => { ['tab', 'day', 'channel', 'month', 'year'].forEach((k) => sp.delete(k)); return sp; }, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // "Collected this month" — a real date-ranged query (GET /api/dashboard/collections),
  // not summed from store.mpesaTx below, which caps at the 500 most recent payments of
  // every kind. A previous fix here added the date filter but left that cap in place —
  // "500 payments" in the hint was the tell that this was still quietly undercounting
  // any month with real volume, the same bug the Dashboard's own tiles already had fixed.
  const [collections, setCollections] = useState(null);
  useEffect(() => {
    const load = () => api.dashboardCollections().then(setCollections).catch(() => {});
    load();
    const id = setInterval(() => { if (!document.hidden) load(); }, 60000);
    return () => clearInterval(id);
  }, []);

  // The M-Pesa organisation balance. Safaricom only answers a balance query a
  // little later, so this shows the last figure we have, says when it was read,
  // and while a fresh one is on its way looks again every few seconds. It syncs
  // itself when the figure is missing or over half an hour old (once per visit,
  // so opening this screen is never a stream of Safaricom calls); the tile is
  // also a button for reading it on demand.
  const [orgBal, setOrgBal] = useState(null);
  const [orgBusy, setOrgBusy] = useState(false);
  const orgAutoAsked = useRef(false);
  const loadOrgBal = () => api.orgBalance().then(setOrgBal).catch(() => {});
  const refreshOrgBal = async () => {
    setOrgBusy(true);
    try {
      await api.refreshOrgBalance();
      await loadOrgBal();
    } catch (e) {
      store.toast(`Could not read the balance: ${e.message}`);
    } finally {
      setOrgBusy(false);
    }
  };
  useEffect(() => { loadOrgBal(); }, []);
  useEffect(() => {
    if (!orgBal?.pending) return undefined;
    const id = setInterval(loadOrgBal, 4000);
    return () => clearInterval(id);
  }, [orgBal?.pending]);
  useEffect(() => {
    if (!orgBal || orgAutoAsked.current || orgBal.pending || !orgBal.canQuery) return;
    const at = orgBal.balance?.receivedAt;
    const age = at ? Date.now() - new Date(at).getTime() : Infinity;
    if (age > 30 * 60 * 1000) {
      orgAutoAsked.current = true;
      refreshOrgBal();
    }
  }, [orgBal]);
  const orgHint = (() => {
    if (!orgBal) return 'reading…';
    if (orgBal.pending || orgBusy) return 'asking Safaricom…';
    const b = orgBal.balance;
    if (b) {
      const working = b.working != null ? ` · working ${money(b.working)}` : '';
      const failed = orgBal.lastError ? ' · latest refresh failed' : '';
      const tap = orgBal.canQuery ? ' · tap to refresh' : '';
      // Safaricom sends the paybill balance with every payment, so without a
      // balance query it is exactly as fresh as the last payment — said so, since
      // a payout made since then is not in it.
      if (b.source === 'c2b') return `utility acct · as of the last payment, ${when(b.receivedAt)}${failed}${tap}`;
      const t = new Date(b.receivedAt).toLocaleTimeString('en-KE', { hour: '2-digit', minute: '2-digit' });
      return `utility acct${working} · read ${t}${failed}${tap}`;
    }
    if (!orgBal.configured) return 'no M-Pesa gateway set up yet';
    if (orgBal.canQuery) return orgBal.lastError ? `last try failed: ${orgBal.lastError}` : 'tap to read it from Safaricom';
    return 'appears with the next payment on your paybill';
  })();

  const unmatched = store.unmatched ?? [];
  // The last four months by date (GET /api/payments/history), not just the newest 2,000 the store holds. Until it arrives the
  // store's own list stands in, so the tab is never empty.
  const [history, setHistory] = useState(null);
  const [histMonths, setHistMonths] = useState(4);
  const [kindFilter, setKindFilter] = useState('all');   // under M-Pesa Paybill: hotspot sales or PPPoE payments
  // 4 months load with the tab; 6, 12 or 24 (transactions are kept at least that long) are fetched when picked.
  const [histLoaded, setHistLoaded] = useState(0);
  const [histLoading, setHistLoading] = useState(false);
  const loadHistory = (months = Math.max(4, histMonths)) => {
    setHistLoading(true);
    return api.paymentsHistory(months).then((rows) => { setHistory(rows); setHistLoaded(months); }).catch(() => {}).finally(() => setHistLoading(false));
  };
  useEffect(() => { if (tab === 'all') loadHistory(); }, [tab]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (tab === 'all' && histLoaded && histMonths > histLoaded) loadHistory(histMonths); }, [histMonths]);   // eslint-disable-line react-hooks/exhaustive-deps
  const all = history ?? store.mpesaTx ?? [];
  const invoices = store.invoices ?? [];
  const settlements = store.settlements ?? [];
  const pendingSettlement = settlements
    .filter((s) => s.status === 'pending' || s.status === 'processing')
    .reduce((a, s) => a + Number(s.amount ?? 0), 0);
  const pendingRow = settlements.find((s) => s.status === 'pending');
  const pendingRowAmount = Number(pendingRow?.amount ?? 0);
  const hasPendingPayout = !!pendingRow;
  const [payoutBusy, setPayoutBusy] = useState(false);
  // A payout Safaricom has not confirmed after a quarter of an hour can be taken back.
  const cancelPayout = async (row) => {
    if (!window.confirm(
      `Cancel this payout of ${cur()} ${kes(row.amount)}?\n\nSafaricom accepted it but never confirmed it. Cancelling puts the money back to be paid again — `
      + 'so only do this if it has NOT reached your phone. If it already arrived, cancelling would let it be paid a second time.')) return;
    try {
      await api.cancelSettlement(row.id);
      api.settlements().then((l) => store.setCollection('settlements', l)).catch(() => {});
      store.toast('Payout cancelled — the money is back in your pending balance');
    } catch (e) {
      store.toast(e.message);
    }
  };
  // Blank means "the whole pending balance" — most tenants just want that,
  // so this is opt-in rather than pre-filled with a number they'd have to
  // clear first.
  const [payoutAmount, setPayoutAmount] = useState('');

  const requestPayout = async () => {
    const amount = payoutAmount.trim() ? Number(payoutAmount) : undefined;
    if (amount != null && (!(amount > 0) || amount > pendingRowAmount)) {
      return store.toast(`Enter an amount up to the pending ${cur()} ${kes(pendingRowAmount)}`);
    }
    setPayoutBusy(true);
    try {
      const r = await api.requestSettlementPayout(amount);
      setPayoutAmount('');
      await store.reload();
      store.toast(`Payout of ${cur()} ${kes(r.amount)} queued — it lands once M-Pesa confirms it`);
    } catch (e) {
      store.toast(e.message);
    } finally {
      setPayoutBusy(false);
    }
  };

  const collected = collections?.monthToDate?.total ?? 0;
  const collectedCount = collections?.monthToDate?.count ?? 0;
  const openInvoices = invoices.filter((i) => i.status === 'open' || i.status === 'partial');
  const outstanding = openInvoices.reduce((a, i) => a + (Number(i.amount ?? 0) - Number(i.paid ?? 0)), 0);
  const matchRate = all.length ? Math.round(((all.length - unmatched.length) / all.length) * 100) : null;

  // Real per-month totals (GET /api/dashboard/collections' last4Months), not summed
  // client-side from store.mpesaTx — a tenant doing over 500 payments in a single
  // month (this one does over 1,700) blows through that cap before the chart even
  // gets to its second bar.
  const months = useMemo(() => {
    const out = (collections?.last4Months ?? []).map((m) => {
      const label = new Date(Date.UTC(m.year, m.month, 15)).toLocaleDateString('en-KE', { month: 'short', timeZone: 'UTC' });
      return { label, month: m.month, year: m.year, total: m.total };
    });
    const peak = Math.max(1, ...out.map((m) => m.total));
    return out.map((m) => ({ ...m, pct: (m.total / peak) * 100 }));
  }, [collections]);

  // The channels actually present, so the filter only ever offers real choices — a tenant with no
  // KopoKopo activity never sees a KopoKopo button that would just show an empty table.
  const CHANNEL_LABELS = {
    daraja: 'M-Pesa Paybill', kopokopo: 'KopoKopo', bankstk: 'Bank STK', manual_till: 'Till (manual)',
    flutterwave: 'Flutterwave', paystack: 'Paystack', azampay: 'AzamPay', yopayments: 'Yo! Payments', chapa: 'Chapa', paychangu: 'PayChangu',
    mtnmomo: 'MTN MoMo', airtel: 'Airtel Money', mpesatz: 'Vodacom M-Pesa', pesapal: 'Pesapal',
    piggyback_till: 'Till / Bank',
  };
  const channelsPresent = useMemo(
    () => [...new Set(all.map((p) => p.provider).filter(Boolean))].sort(),
    [all]);
  const [channelFilter, setChannelFilter] = useState('all');

  // What the All-transactions table actually shows: everything, unless a chart click narrowed it to one day,
  // channel or month (chartFilter, set above from the query string a chart click navigated here with), and/or
  // the channel buttons above the table narrowed it to one gateway (KopoKopo vs Paybill vs any other).
  // Paybill is the only channel with a hotspot / PPPoE split to show. A tenant whose only channel is the paybill sees it
  // without having to pick the channel first.
  const paybillView = channelFilter === 'daraja' || (channelsPresent.length === 1 && channelsPresent[0] === 'daraja');
  const inWindow = useMemo(() => {
    if (histMonths >= histLoaded && histLoaded) return all;
    const since = Date.now() - histMonths * 30.44 * 86400000;
    return all.filter((p) => new Date(p.received_at ?? 0).getTime() >= since);
  }, [all, histMonths, histLoaded]);
  const filteredBase = useMemo(() => {
    const byChart = !chartFilter ? inWindow
      : chartFilter.day ? inWindow.filter((p) => (p.received_at ?? '').slice(0, 10) === chartFilter.day)
      : chartFilter.channel ? inWindow.filter((p) => chartFilter.channel.includes(p.provider))
      : chartFilter.month != null ? inWindow.filter((p) => {
          const t = new Date(p.received_at ?? 0);
          return t.getMonth() === chartFilter.month && t.getFullYear() === chartFilter.year;
        })
      : inWindow;
    if (paybillView) return byChart.filter((p) => p.provider === 'daraja');
    return channelFilter === 'all' ? byChart : byChart.filter((p) => p.provider === channelFilter);
  }, [inWindow, chartFilter, channelFilter, paybillView]);
  const kindStats = useMemo(() => {
    const out = { all: { n: 0, sum: 0 }, hotspot: { n: 0, sum: 0 }, pppoe: { n: 0, sum: 0 } };
    for (const p of filteredBase) {
      const k = p.kind === 'hotspot' ? 'hotspot' : 'pppoe';
      out.all.n += 1; out.all.sum += Number(p.amount ?? 0);
      out[k].n += 1; out[k].sum += Number(p.amount ?? 0);
    }
    return out;
  }, [filteredBase]);
  const filteredAll = useMemo(
    () => (paybillView && kindFilter !== 'all' ? filteredBase.filter((p) => (p.kind === 'hotspot' ? 'hotspot' : 'pppoe') === kindFilter) : filteredBase),
    [filteredBase, paybillView, kindFilter]);

  // The M-Pesa Paybill table's own ID column, chronological from that channel's first-ever transaction —
  // fixed per payment, not a position in whatever's currently on screen. Built off `all` (every Daraja
  // payment loaded), not `filteredAll`, so narrowing the view with a chart click or a search never
  // renumbers a transaction that already has an ID.
  const darajaRank = useMemo(() => {
    const ordered = all
      .filter((p) => p.provider === 'daraja')
      .slice()
      .sort((a, b) => new Date(a.received_at ?? 0) - new Date(b.received_at ?? 0));
    return new Map(ordered.map((p, i) => [p.id, i + 1]));
  }, [all]);

  const [stkForm, setStkForm] = useState(null);
  const [stkResult, setStkResult] = useState(null);
  const stkPoll = useRef(null);

  useEffect(() => () => clearInterval(stkPoll.current), []);

  // Loaded on demand, not with the rest of the store's global collections —
  // this is a report, not something every screen needs on hand, and it is
  // cheap enough to just refetch each time the tab is opened.
  const [bySite, setBySite] = useState([]);
  const [siteLoading, setSiteLoading] = useState(false);
  const [siteRange, setSiteRange] = useState('month');
  const [siteFrom, setSiteFrom] = useState('');
  const [siteTo, setSiteTo] = useState('');
  // The dates the By site tab is showing, as local calendar days.
  const siteSpan = useMemo(() => {
    const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const now = new Date();
    const day = (n) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - n);
    if (siteRange === 'today') return { from: ymd(now), to: ymd(now) };
    if (siteRange === 'yesterday') return { from: ymd(day(1)), to: ymd(day(1)) };
    if (siteRange === '7d') return { from: ymd(day(6)), to: ymd(now) };
    if (siteRange === '30d') return { from: ymd(day(29)), to: ymd(now) };
    if (siteRange === 'lastmonth') return { from: ymd(new Date(now.getFullYear(), now.getMonth() - 1, 1)), to: ymd(new Date(now.getFullYear(), now.getMonth(), 0)) };
    if (siteRange === 'custom') return { from: siteFrom || ymd(now), to: siteTo || ymd(now) };
    return { from: ymd(new Date(now.getFullYear(), now.getMonth(), 1)), to: ymd(now) };
  }, [siteRange, siteFrom, siteTo]);
  useEffect(() => {
    if (tab !== 'sites') return;
    let cancelled = false;
    setSiteLoading(true);
    api.paymentsBySite(siteSpan.from, siteSpan.to)
      .then((rows) => { if (!cancelled) setBySite(rows); })
      .catch(() => { if (!cancelled) store.toast('Could not load payments by site'); })
      .finally(() => { if (!cancelled) setSiteLoading(false); });
    return () => { cancelled = true; };
  }, [tab, siteSpan.from, siteSpan.to]);

  /**
   * Fire the prompt, then poll stk_requests until the callback lands. Without a
   * publicly reachable BASE_URL the callback never arrives, so the poll is capped
   * and says so rather than spinning forever.
   */
  const pushStk = async () => {
    if (!stkForm.amount) return store.toast('Enter an amount');
    if (!stkForm.subscriberId && !stkForm.phone.trim()) return store.toast('Pick a client or type a number');
    try {
      const r = await api.pushStk({
        provider: stkForm.provider,
        subscriberId: stkForm.subscriberId || null,
        phone: stkForm.phone || null,
        amount: Number(stkForm.amount),
        planId: stkForm.planId || null,
      });
      setStkResult({ ...r, status: 'pending', elapsed: 0 });
      store.toast(r.note);

      clearInterval(stkPoll.current);
      stkPoll.current = setInterval(async () => {
        try {
          const s = await api.stkStatus(r.checkoutId);
          setStkResult((prev) => {
            const elapsed = (prev?.elapsed ?? 0) + 3;
            if (s.status && s.status !== 'pending') {
              clearInterval(stkPoll.current);
              store.reload();
              return { ...prev, ...s, elapsed };
            }
            if (elapsed >= 90) clearInterval(stkPoll.current);
            return { ...prev, ...s, elapsed };
          });
        } catch {
          /* keep polling */
        }
      }, 3000);
    } catch (e) {
      store.toast(`STK failed: ${e.message}`);
    }
  };

  const [invoiceForm, setInvoiceForm] = useState(null);
  const [invoiceView, setInvoiceView] = useState(null);
  const [selectedInvoices, setSelectedInvoices] = useState(() => new Set());
  const [recordForm, setRecordForm] = useState(null);
  const [reconcileText, setReconcileText] = useState(null);
  // Ask M-Pesa about each code before applying it. Remembered on this browser, since whoever wants it wants it every time.
  // From the search window: "Reconcile a statement" (?reconcile=1) or "Confirm <code> with M-Pesa" (?reconcile=CODE).
  const reconcileParam = params.get('reconcile');
  useEffect(() => {
    if (!reconcileParam) return;
    setReconcileText(reconcileParam === '1' ? '' : `${reconcileParam} `);
    const next = new URLSearchParams(params); next.delete('reconcile'); setParams(next, { replace: true });
  }, [reconcileParam]); // eslint-disable-line react-hooks/exhaustive-deps
  const [reconcileVerify, setReconcileVerify] = useState(() => { try { return localStorage.getItem('reconcileVerify') === '1'; } catch { return false; } });
  const [confirmations, setConfirmations] = useState(null);   // { can, rows }: codes put to M-Pesa lately
  useEffect(() => {
    if (reconcileText === null) return;
    api.mpesaConfirmations().then(setConfirmations).catch(() => setConfirmations(null));
  }, [reconcileText === null]);   // eslint-disable-line react-hooks/exhaustive-deps

  const createInvoice = async () => {
    if (!invoiceForm.amount) return store.toast('Enter an amount');
    if (!invoiceForm.reason?.trim()) return store.toast('Say what this invoice is for');
    try {
      if (invoiceForm.id) {
        const saved = await api.updateInvoice(invoiceForm.id, {
          amount: Number(invoiceForm.amount),
          dueDate: invoiceForm.dueDate || undefined,
          reason: invoiceForm.reason.trim(),
          status: invoiceForm.paid ? 'paid' : (invoiceForm.status === 'paid' ? 'open' : invoiceForm.status),
        });
        store.setCollection('invoices', (xs) => xs.map((x) => (x.id === saved.id ? saved : x)));
        store.toast(`${saved.number} updated`);
      } else {
        const made = await api.createInvoice({
          subscriberId: invoiceForm.subscriberId || null,
          planId: invoiceForm.planId || null,
          amount: Number(invoiceForm.amount),
          dueDate: invoiceForm.dueDate || new Date().toISOString().slice(0, 10),
          reason: invoiceForm.reason.trim(),
          paid: invoiceForm.paid,
        });
        store.setCollection('invoices', (xs) => [made, ...xs]);
        store.toast(`${made.number} raised for ${cur()} ${kes(made.amount)}`);
      }
      setInvoiceForm(null);
      setTab('invoices');
    } catch (e) {
      store.toast(`Could not save: ${e.message}`);
    }
  };

  const deleteInvoice = async (inv) => {
    if (!window.confirm(`Delete invoice ${inv.number}? This cannot be undone.`)) return;
    try {
      await api.deleteInvoice(inv.id);
      store.setCollection('invoices', (xs) => xs.filter((x) => x.id !== inv.id));
      store.toast(`${inv.number} deleted`);
    } catch (e) {
      store.toast(`Could not delete: ${e.message}`);
    }
  };

  // One invoice at a time, same as a single delete — an invoice with a payment on it refuses on
  // its own, so a batch that happens to include one just reports that one as a failure rather than
  // silently skipping it.
  const bulkDeleteInvoices = async () => {
    const ids = [...selectedInvoices];
    if (!ids.length) return;
    if (!window.confirm(`Delete ${ids.length} invoice${ids.length > 1 ? 's' : ''}? This cannot be undone. One with a payment applied to it will be skipped.`)) return;
    const results = await Promise.allSettled(ids.map((id) => api.deleteInvoice(id)));
    const gone = new Set(ids.filter((_, i) => results[i].status === 'fulfilled'));
    store.setCollection('invoices', (xs) => xs.filter((x) => !gone.has(x.id)));
    setSelectedInvoices(new Set());
    const failed = ids.length - gone.size;
    store.toast(failed
      ? `Deleted ${gone.size}, ${failed} skipped (has a payment applied — void it instead)`
      : `Deleted ${gone.size} invoice${gone.size > 1 ? 's' : ''}`);
  };

  const recordPayment = async () => {
    if (!recordForm.code || !recordForm.amount) return store.toast('M-Pesa code and amount are required');
    try {
      const out = await api.recordPayment(recordForm);
      await store.reload();
      store.toast(
        out.duplicate ? 'Already recorded — that code is in the ledger'
        : out.unmatched ? 'Recorded, but it needs matching — see Unmatched'
        : 'Payment recorded and applied'
      );
      setRecordForm(null);
    } catch (e) {
      store.toast(`Could not record: ${e.message}`);
    }
  };

  const action = useAction();

  const reconcile = async () => {
    if (!reconcileText?.trim()) return store.toast('Paste the statement first');
    try {
      // Five numbers in a toast that vanishes is a report nobody can read
      // twice, and this is the one action whose result decides what an operator
      // does next — chase the unmatched, or re-read the unreadable lines.
      await action.run('Reconciling the statement', async () => {
        const r = await api.reconcileStatement(reconcileText, reconcileVerify);
        await store.reload();
        return r;
      }, {
        working: reconcileVerify ? 'Asking M-Pesa about each code. This can take up to half a minute…' : 'Reading each line and matching it to an account…',
        describe: (r) => ({
          lines: [
            `${r.parsed} line(s) understood`,
            `${r.applied} applied to an account`,
            `${r.unmatched} could not be matched — these need a person`,
            `${r.duplicate} already recorded`,
            `${r.skipped} unreadable`,
            ...(r.verified ? [`${r.refused} not confirmed by M-Pesa, so not applied`, `${r.waiting} still waiting for M-Pesa's answer`] : []),
            ...(r.lines ?? []).slice(0, 25).map((l) => (l.ref ? `${l.ref}  KES ${l.amount}: ${l.outcome}` : `"${l.line}": ${l.outcome}`)),
          ],
        }),
      });
      setReconcileText(null);
    } catch {
      // Reported in the dialog.
    }
  };

  /**
   * An M-Pesa statement file (CSV from the M-Pesa org portal): read here, then sent in batches so a long statement
   * never runs into a request timeout. Payments already recorded are skipped by the server.
   */
  const importStatementFile = async (file) => {
    if (!file) return;
    const read = readStatement(await file.text());
    if (read.error) return store.toast(read.error);
    if (!read.rows.length) return store.toast('No customer payments found in that statement.');
    if (!window.confirm(`${read.rows.length} customer payment(s), KES ${Math.round(read.total).toLocaleString('en-KE')} in all. Any not already recorded will be applied to their accounts now, and those customers get their usual receipt SMS. Continue?`)) return;
    try {
      await action.run('Importing the M-Pesa statement', async () => {
        const sum = { applied: 0, unmatched: 0, duplicate: 0, skipped: read.skipped, amountApplied: 0, lines: [] };
        for (let i = 0; i < read.rows.length; i += 40) {
          const r = await api.importStatement(read.rows.slice(i, i + 40));
          for (const k of ['applied', 'unmatched', 'duplicate', 'skipped', 'amountApplied']) sum[k] += r[k] ?? 0;
          sum.lines.push(...(r.lines ?? []));
        }
        await store.reload();
        return sum;
      }, {
        working: `Applying ${read.rows.length} payment(s)…`,
        describe: (r) => ({
          lines: [
            `${r.applied} applied to an account (KES ${Math.round(r.amountApplied).toLocaleString('en-KE')})`,
            `${r.duplicate} already recorded, left alone`,
            `${r.unmatched} could not be matched — they are under Unmatched for a person`,
            `${r.skipped} not customer payments, or unreadable`,
            ...r.lines.slice(0, 25).map((l) => `${l.ref}  KES ${l.amount}${l.account ? ` (account ${l.account})` : ''}: ${l.outcome}`),
          ],
        }),
      });
      setReconcileText(null);
    } catch {
      // Reported in the dialog.
    }
  };

  const exportReport = async (format = 'csv') => {
    const rows = [
      ['code', 'amount', 'payer_name', 'payer_phone', 'typed_account', 'channel', 'status', 'received_at'],
      ...all.map((p) => [p.provider_ref, p.amount, p.payer_name, p.payer_phone, p.raw_account, p.provider, p.status, p.received_at]),
    ];
    const n = await exportTable(format, 'mpesa-report', rows, { title: 'M-Pesa report' });
    store.toast(n ? `Exported ${n} transaction(s)` : 'Nothing to export yet');
  };

  const rematch = async (ids) => {
    setBusy(true);
    try {
      // In batches of 40, one after another: a few thousand ids in one request is too large to send, and one long request would time out.
      const all = (ids && ids.length ? ids : unmatched.map((p) => p.id));
      const r = { matched: 0, still: 0, failed: [] };
      for (let i = 0; i < all.length; i += 40) {
        const part = await api.rematchPayments(all.slice(i, i + 40));
        r.matched += part.matched; r.still += part.still; r.failed.push(...(part.failed ?? []));
        store.toast(`Matching… ${Math.min(i + 40, all.length)} of ${all.length}`);
      }
      const fresh = await api.unmatchedPayments().catch(() => null);
      if (Array.isArray(fresh)) store.setUnmatched(() => fresh);
      setPicked([]);
      store.toast(`${r.matched} matched and applied, ${r.still} still need a person${r.failed?.length ? `, ${r.failed.length} failed` : ''}`);
    } catch (e) {
      store.toast(`Could not re-run matching: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  const applyBatch = async () => {
    if (!assignTo) return store.toast('Pick a client to apply these payments to');
    setBusy(true);
    try {
      const r = { applied: 0, failed: [] };
      for (let i = 0; i < picked.length; i += 40) {
        const part = await api.batchMatchPayments(picked.slice(i, i + 40), assignTo);
        r.applied += part.applied; r.failed.push(...(part.failed ?? []));
      }
      const ok = new Set(picked.filter((id) => !(r.failed ?? []).some((f) => f.id === id)));
      store.setUnmatched((u) => u.filter((p) => !ok.has(p.id)));
      setPicked((r.failed ?? []).map((f) => f.id));
      store.toast(`${r.applied} applied${r.failed?.length ? `, ${r.failed.length} failed: ${r.failed[0].error}` : ''}`);
      setBatchOpen(false);
      setAssignTo('');
    } catch (e) {
      store.toast(`Could not apply: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  const resolve = async () => {
    if (!assignTo) return store.toast('Pick a client to apply this payment to');
    setBusy(true);
    try {
      await api.matchPayment(resolving.id, assignTo);
      store.setUnmatched((u) => u.filter((p) => p.id !== resolving.id));
      store.toast('Payment matched and applied');
      setResolving(null);
      setAssignTo('');
    } catch (e) {
      store.toast(`Could not match: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen
      title="Payments"
      subtitle="Confirmed payments are matched and applied automatically. Anything ambiguous waits here."
      actions={
        <>
          <Button variant="primary" onClick={() => setInvoiceForm({ subscriberId: '', planId: '', amount: '', dueDate: '', reason: '', paid: false })}>
            + Create invoice
          </Button>
          <Button
            style={{ fontWeight: 600 }}
            onClick={() => { setStkResult(null); setStkForm({ provider: 'daraja', subscriberId: '', phone: '', amount: '', planId: '' }); }}
          >
            Charge via STK
          </Button>
          <Button style={{ fontWeight: 600 }} onClick={() => setRecordForm({ code: '', amount: '', phone: '', name: '', account: '' })}>
            Record payment
          </Button>
          <Button onClick={() => setReconcileText('')}>Reconcile statement</Button>
          <ExportMenu onExport={exportReport} label="Export M-Pesa report" />
        </>
      }
    >
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 14 }}>
        <Tile label="COLLECTED THIS MONTH" value={money(collected)} hint={collectedCount ? `${collectedCount} payments` : 'no collections yet'} />
        <Tile label="OUTSTANDING" value={money(outstanding)} dim hint={`${openInvoices.length} open invoices`} />
        {/* Every ISP has this tile. Only the platform owner's own portal hides it when it has no paybill of its own: the platform's balance is in /admin. */}
        {!(store.session?.superAdmin && orgBal && !orgBal.configured) && (
          <Tile
            label="ORG BALANCE (M-PESA)"
            value={orgBal?.balance?.utility != null ? money(orgBal.balance.utility) : '—'}
            hint={orgHint}
            onClick={orgBal?.canQuery && !orgBal.pending && !orgBusy ? refreshOrgBal : undefined}
          />
        )}
        <Tile label="AUTO-MATCH RATE" value={matchRate === null ? '—' : `${matchRate}%`} hint={`${unmatched.length} need a human`} />
        {settlements.length > 0 && (
          <Tile
            label="PENDING SETTLEMENT"
            value={money(pendingSettlement)}
            hint={pendingSettlement ? 'collected on your behalf, paid out on your schedule' : 'nothing outstanding'}
          />
        )}
      </div>

      <div style={{ ...card, padding: '18px 20px', gap: 18 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
          <span style={{ fontSize: 14.5, fontWeight: 600 }}>Collections tracking · last 4 months</span>
          <div style={{ display: 'flex', gap: 16 }}>
            {[['PPPoE', '#1652d9'], ['Hotspot', '#4c8dff'], ['Target', '#c9a227']].map(([l, c]) => (
              <span key={l} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: '#4a524c' }}>
                <span style={{ width: 9, height: 9, borderRadius: 2, background: c }} />
                {l}
              </span>
            ))}
          </div>
        </div>
        <div className="vl-chart" style={{ display: 'flex', alignItems: 'flex-end', gap: 26, height: 220, paddingTop: 6 }}>
          {months.map((m) => (
            <div
              key={m.label}
              onClick={() => { setTab('all'); setChartFilter({ month: m.month, year: m.year }); }}
              title={`See ${m.label}'s transactions`}
              style={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', height: '100%', gap: 6, cursor: m.total > 0 ? 'pointer' : 'default' }}
            >
              <span style={{ fontFamily: font.mono, fontSize: 11.5, color: '#4a524c', textAlign: 'center' }}>{kes(m.total)}</span>
              <div style={{ display: 'flex', alignItems: 'flex-end', gap: 5, height: '100%' }}>
                <div className="vl-bar-v" style={{ flex: 1, height: `${m.pct}%`, background: '#1652d9', borderRadius: '4px 4px 0 0' }} />
                <div className="vl-bar-v" style={{ flex: 1, height: `${m.pct * 0.4}%`, background: '#4c8dff', borderRadius: '4px 4px 0 0' }} />
                <div className="vl-bar-v" style={{ flex: 1, height: `${Math.min(100, m.pct * 1.2)}%`, background: '#c9a227', borderRadius: '4px 4px 0 0', opacity: 0.55 }} />
              </div>
              <span style={{ fontSize: 11.5, color: color.muted, textAlign: 'center', borderTop: '1px solid #eef0ec', paddingTop: 6 }}>
                {m.label}
              </span>
            </div>
          ))}
        </div>
      </div>

      <div style={{ background: '#fff', border: `1px solid ${color.line}`, borderRadius: radius.lg, overflow: 'hidden' }}>
        <div style={{ display: 'flex', borderBottom: `1px solid ${color.line}`, overflowX: 'auto' }}>
          {TABS.map((t) => {
            const on = t.id === tab;
            const n = t.id === 'unmatched' ? unmatched.length : t.id === 'invoices' ? openInvoices.length
              : t.id === 'settlements' ? settlements.filter((s) => s.status !== 'paid' && s.status !== 'cancelled').length || null : null;
            return (
              <div
                key={t.id}
                onClick={() => setTab(t.id)}
                style={{
                  position: 'relative',
                  padding: '13px 18px',
                  fontSize: 13.5,
                  fontWeight: 600,
                  cursor: 'pointer',
                  color: on ? color.ink : color.neutralInk,
                  whiteSpace: 'nowrap',
                }}
              >
                {on && <span className="vl-tab-underline" style={{ position: 'absolute', left: 0, right: 0, bottom: -1, height: 2, background: color.green }} />}
                <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  {t.label}
                  {n !== null && (
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        minWidth: 18,
                        height: 18,
                        padding: '0 5px',
                        borderRadius: radius.pill,
                        background: color.tileBg,
                        color: color.neutralInk,
                        fontSize: 11,
                      }}
                    >
                      {n}
                    </span>
                  )}
                </span>
              </div>
            );
          })}
        </div>

        {/* Keyed on the tab so each switch plays the rise-in (theme/interactions.css). */}
        <div key={tab} className="vl-tab-in" style={{ padding: '16px 20px' }}>
          {tab === 'unmatched' && unmatched.length > 0 && (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 }}>
              <Button size="sm" onClick={() => rematch(null)} disabled={busy}>{busy ? 'Working…' : `Re-run matching (${unmatched.length})`}</Button>
              <Button size="sm" onClick={() => setPicked(picked.length === unmatched.length ? [] : unmatched.map((p) => p.id))}>
                {picked.length === unmatched.length ? 'Clear selection' : 'Select all'}
              </Button>
              {picked.length > 0 && (
                <>
                  <Button size="sm" onClick={() => rematch(picked)} disabled={busy}>Re-run matching on {picked.length} selected</Button>
                  <Button size="sm" variant="primary" onClick={() => { setAssignTo(''); setBatchOpen(true); }}>Apply {picked.length} selected to one client</Button>
                </>
              )}
            </div>
          )}
          {tab === 'unmatched' && (
            <Table
              rowKey={(r) => r.id}
              empty="Nothing waiting — every payment matched automatically"
              rows={unmatched}
              columns={[
                { key: 'pick', label: '', render: (r) => (
                  <input type="checkbox" checked={picked.includes(r.id)} onChange={(e) => setPicked((cur) => (e.target.checked ? [...cur, r.id] : cur.filter((x) => x !== r.id)))} />
                ) },
                { key: 'provider_ref', label: 'M-Pesa code', render: (r) => <span style={{ fontFamily: font.mono }}>{r.provider_ref}</span> },
                { key: 'amount', label: 'Amount', align: 'right', render: (r) => money(r.amount) },
                { key: 'payer', label: 'From', render: (r) => (
                  <div style={{ display: 'flex', flexDirection: 'column' }}>
                    <span>{r.payer_name ?? '—'}</span>
                    <span style={{ fontFamily: font.mono, fontSize: 11.5, color: color.muted }}>{phone(r.payer_phone)}</span>
                  </div>
                ) },
                { key: 'raw_account', label: 'Typed account', render: (r) => <span style={{ fontFamily: font.mono }}>{r.raw_account ?? '—'}</span> },
                { key: 'provider', label: 'Channel' },
                { key: 'received_at', label: 'Received', render: (r) => when(r.received_at) },
                {
                  key: 'act',
                  label: '',
                  align: 'right',
                  render: (r) => (
                    <Button size="sm" variant="primary" onClick={() => { setResolving(r); setAssignTo(''); }}>
                      Resolve
                    </Button>
                  ),
                },
              ]}
            />
          )}

          {tab === 'failed' && (
            <Table
              rowKey={(r) => r.id}
              empty="No failed STK pushes"
              rows={all.filter((p) => p.status === 'failed')}
              columns={[
                { key: 'provider_ref', label: 'Ref' },
                { key: 'amount', label: 'Amount', align: 'right', render: (r) => money(r.amount) },
                { key: 'payer_phone', label: 'Phone', render: (r) => phone(r.payer_phone) },
                { key: 'received_at', label: 'When', render: (r) => when(r.received_at) },
              ]}
            />
          )}

          {tab === 'all' && (
            <>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 }}>
                <span style={{ fontSize: 12.5, color: color.muted, marginRight: 4 }}>Showing</span>
                {[[1, 'Last month'], [2, '2 months'], [3, '3 months'], [4, '4 months'], [6, '6 months'], [12, '12 months'], [24, '24 months']].map(([n, label]) => (
                  <span
                    key={n}
                    onClick={() => setHistMonths(n)}
                    style={{
                      padding: '5px 12px', borderRadius: 999, fontSize: 12.5, fontWeight: 600, cursor: 'pointer',
                      border: `1px solid ${histMonths === n ? color.green : color.line}`,
                      background: histMonths === n ? color.green : '#fff',
                      color: histMonths === n ? '#fff' : color.ink,
                    }}
                  >{label}</span>
                ))}
                <span onClick={() => loadHistory()} style={{ color: color.green, fontSize: 12.5, fontWeight: 600, cursor: 'pointer', marginLeft: 6 }}>Refresh</span>
                {histLoading && <span style={{ fontSize: 12, color: color.muted }}>Loading {histMonths} months…</span>}
                {!histLoading && history && history.length >= 100000 && (
                  <span style={{ fontSize: 12, color: color.rust }}>Showing the newest 100,000. Pick a shorter period to see all of it.</span>
                )}
              </div>
              {paybillView && (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 10 }}>
                  {[['all', 'All paybill'], ['hotspot', 'Hotspot'], ['pppoe', 'PPPoE']].map(([k, label]) => (
                    <span
                      key={k}
                      onClick={() => setKindFilter(k)}
                      style={{
                        padding: '5px 12px', borderRadius: 999, fontSize: 12.5, fontWeight: 600, cursor: 'pointer',
                        border: `1px solid ${kindFilter === k ? color.green : color.line}`,
                        background: kindFilter === k ? color.green : '#fff',
                        color: kindFilter === k ? '#fff' : color.ink,
                      }}
                    >
                      {label} · {kindStats[k].n.toLocaleString('en-KE')} · {money(kindStats[k].sum)}
                    </span>
                  ))}
                </div>
              )}
              {channelsPresent.length > 1 && (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 10 }}>
                  {['all', ...channelsPresent].map((ch) => (
                    <span
                      key={ch}
                      onClick={() => { setChannelFilter(ch); setKindFilter('all'); }}
                      style={{
                        padding: '5px 12px', borderRadius: 999, fontSize: 12.5, fontWeight: 600, cursor: 'pointer',
                        border: `1px solid ${channelFilter === ch ? color.green : color.line}`,
                        background: channelFilter === ch ? color.green : '#fff',
                        color: channelFilter === ch ? '#fff' : color.ink,
                      }}
                    >
                      {ch === 'all' ? 'All channels' : CHANNEL_LABELS[ch] ?? ch}
                    </span>
                  ))}
                </div>
              )}
              {chartFilter && (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '9px 13px', marginBottom: 10, background: color.subtleBg, border: `1px solid ${color.line}`, borderRadius: radius.md, fontSize: 12.5 }}>
                  <span>
                    Filtered to {chartFilter.day ? new Date(chartFilter.day).toLocaleDateString('en-KE', { day: '2-digit', month: 'short', year: 'numeric' }) : chartFilter.channel ? chartFilter.channel.join(', ') : `${new Date(chartFilter.year, chartFilter.month).toLocaleDateString('en-KE', { month: 'long', year: 'numeric' })}`}
                    {' '}· {filteredAll.length} of {all.length}
                  </span>
                  <span onClick={() => setChartFilter(null)} style={{ color: color.green, fontWeight: 600, cursor: 'pointer' }}>Clear</span>
                </div>
              )}
              <Table
              rowKey={(r) => r.id}
              empty="No transactions recorded yet"
              rows={filteredAll}
              columns={paybillView ? [
                // Mirrors the M-Pesa Paybill portal's own transaction list (ID, Status, Amount,
                // Transaction ID, Transaction time, Reference) — what an operator reconciling
                // against that portal actually expects to see, rather than columns (Customer,
                // Bundle) that only make sense for hotspot sales.
                { key: 'id', label: 'ID', render: (r) => darajaRank.get(r.id) ?? '—' },
                { key: 'status', label: 'Status', render: (r) => <Badge tone={r.status}>{r.status}</Badge> },
                { key: 'amount', label: 'Amount', align: 'right', render: (r) => money(r.amount) },
                { key: 'provider_ref', label: 'Transaction ID', render: (r) => <span style={{ fontFamily: font.mono }}>{r.provider_ref}</span> },
                { key: 'received_at', label: 'Transaction time', render: (r) => whenFull(r.received_at) },
                { key: 'raw_account', label: 'Reference', render: (r) => <span style={{ fontFamily: font.mono }}>{r.raw_account ?? '—'}</span> },
                {
                  key: 'first_name', label: 'First name',
                  // The person who paid, as M-Pesa names them (the name on the paying phone), not the client it was applied to.
                  render: (r) => {
                    const n = String(r.payer_name || '').trim().split(/s+/)[0];
                    return n ? n.charAt(0).toUpperCase() + n.slice(1).toLowerCase() : <span style={{ color: color.muted }}>—</span>;
                  },
                },
                { key: 'kind', label: 'Type', render: (r) => (r.kind === 'hotspot' ? 'Hotspot' : 'PPPoE') },
              ] : [
                { key: 'provider_ref', label: 'M-Pesa ref', render: (r) => <span style={{ fontFamily: font.mono }}>{r.provider_ref}</span> },
                { key: 'amount', label: 'Amount', align: 'right', render: (r) => money(r.amount) },
                {
                  key: 'customer',
                  label: 'Customer / voucher',
                  // The account this actually applied to, not who M-Pesa said
                  // paid — a shared or family phone means those can differ.
                  // A guest hotspot payment has no account: show the voucher code it was issued instead.
                  render: (r) => r.customer_name ? r.customer_name.trim().split(/\s+/)[0]
                    : r.voucher_code ? <span style={{ fontFamily: font.mono }}>{r.voucher_code}</span>
                    : '—',
                },
                { key: 'payer_phone', label: 'Phone', render: (r) => phone(r.payer_phone) },
                {
                  key: 'plan',
                  label: 'Bundle',
                  render: (r) => r.plan_title
                    ? <span>{r.plan_title}{r.rate_down ? <span style={{ color: color.neutralInk }}> · {Math.round(r.rate_down / 1000)}/{Math.round(r.rate_up / 1000)} Mbps</span> : null}</span>
                    : '—',
                },
                { key: 'provider', label: 'Channel' },
                { key: 'status', label: 'Status', render: (r) => <Badge tone={r.status}>{r.status}</Badge> },
                { key: 'received_at', label: 'Received', render: (r) => when(r.received_at) },
              ]}
              />
            </>
          )}

          {tab === 'invoices' && (
            <>
              {selectedInvoices.size > 0 && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
                  <span style={{ fontSize: 13, color: '#4a524c' }}>{selectedInvoices.size} selected</span>
                  <Button size="sm" onClick={() => setSelectedInvoices(new Set())}>Clear</Button>
                  <Button
                    size="sm"
                    style={{ background: color.rust, borderColor: color.rust, color: '#fff', fontWeight: 600 }}
                    onClick={bulkDeleteInvoices}
                  >
                    Delete selected
                  </Button>
                </div>
              )}
            <Table
              rowKey={(r) => r.id}
              empty="No invoices raised yet — they generate automatically 3 days before expiry"
              rows={invoices}
              select={{ id: (r) => r.id, selected: selectedInvoices, setSelected: setSelectedInvoices }}
              columns={[
                { key: 'number', label: 'Invoice', render: (r) => <span style={{ fontFamily: font.mono }}>{r.number}</span> },
                { key: 'reason', label: 'Reason', render: (r) => r.reason || '—' },
                { key: 'amount', label: 'Amount', align: 'right', render: (r) => money(r.amount) },
                { key: 'paid', label: 'Paid', align: 'right', render: (r) => money(r.paid) },
                { key: 'due_date', label: 'Due', render: (r) => (r.due_date ? new Date(r.due_date).toLocaleDateString('en-KE') : '—') },
                { key: 'status', label: 'Status', render: (r) => <Badge tone={r.status}>{r.status}</Badge> },
                {
                  key: 'actions', label: '', align: 'right',
                  render: (r) => (
                    <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                      <Button onClick={() => setInvoiceView(r)}>View</Button>
                      <Button
                        onClick={() => setInvoiceForm({
                          id: r.id, subscriberId: r.subscriber_id ?? '', planId: r.plan_id ?? '',
                          amount: String(r.amount), dueDate: (r.due_date ?? '').slice(0, 10),
                          reason: r.reason ?? '', status: r.status, paid: r.status === 'paid',
                        })}
                      >
                        Edit
                      </Button>
                      <Button onClick={() => deleteInvoice(r)}>Delete</Button>
                    </div>
                  ),
                },
              ]}
            />
            </>
          )}

          {tab === 'reports' && (
            <Empty
              action={
                <div style={{ display: 'flex', gap: 8 }}>
                  <ExportMenu onExport={exportReport} />
                  <Button variant="primary" onClick={() => setReconcileText('')}>Paste statement</Button>
                </div>
              }
            >
              {all.length
                ? `${all.length} transaction(s) on file — export or reconcile a statement against them`
                : 'M-Pesa reconciliation report — nothing to reconcile yet'}
            </Empty>
          )}

          {tab === 'sites' && (
            <>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
                {[['today', 'Today'], ['yesterday', 'Yesterday'], ['7d', 'Last 7 days'], ['30d', 'Last 30 days'], ['month', 'This month'], ['lastmonth', 'Last month'], ['custom', 'Pick dates']].map(([k, label]) => (
                  <span
                    key={k}
                    onClick={() => setSiteRange(k)}
                    style={{
                      padding: '5px 12px', borderRadius: 999, fontSize: 12.5, fontWeight: 600, cursor: 'pointer',
                      border: `1px solid ${siteRange === k ? color.green : color.line}`,
                      background: siteRange === k ? color.green : '#fff', color: siteRange === k ? '#fff' : color.ink,
                    }}
                  >
                    {label}
                  </span>
                ))}
                {siteRange === 'custom' && (
                  <>
                    <Input type="date" value={siteFrom} onChange={(e) => setSiteFrom(e.target.value)} style={{ width: 150 }} />
                    <span style={{ color: color.muted }}>to</span>
                    <Input type="date" value={siteTo} onChange={(e) => setSiteTo(e.target.value)} style={{ width: 150 }} />
                  </>
                )}
                <span style={{ marginLeft: 'auto', fontSize: 12.5, color: color.muted }}>{siteSpan.from} – {siteSpan.to}</span>
              </div>
              {siteLoading ? (
                <Empty>Loading…</Empty>
              ) : bySite.length === 0 ? (
                <Empty>No applied payments in these dates.</Empty>
              ) : (() => {
                const siteName = (r) => r.router_name ?? 'Unassigned';
                const sites = new Map();
                const dayMap = new Map();
                for (const r of bySite) {
                  const k = r.router_id ?? 'unassigned';
                  const s = sites.get(k) ?? { key: k, name: siteName(r), pppoe: 0, pppoeN: 0, hotspot: 0, hotspotN: 0 };
                  s.pppoe += Number(r.pppoe_amount); s.pppoeN += r.pppoe_count; s.hotspot += Number(r.hotspot_amount); s.hotspotN += r.hotspot_count;
                  sites.set(k, s);
                  const d = dayMap.get(r.day) ?? { day: r.day, pppoe: 0, hotspot: 0, bySite: new Map() };
                  d.pppoe += Number(r.pppoe_amount); d.hotspot += Number(r.hotspot_amount);
                  d.bySite.set(k, (d.bySite.get(k) ?? 0) + Number(r.pppoe_amount) + Number(r.hotspot_amount));
                  dayMap.set(r.day, d);
                }
                const siteList = [...sites.values()].sort((a, b) => (b.pppoe + b.hotspot) - (a.pppoe + a.hotspot));
                const dayList = [...dayMap.values()].sort((a, b) => b.day.localeCompare(a.day));
                const tot = siteList.reduce((a, s) => ({ pppoe: a.pppoe + s.pppoe, pppoeN: a.pppoeN + s.pppoeN, hotspot: a.hotspot + s.hotspot, hotspotN: a.hotspotN + s.hotspotN }), { pppoe: 0, pppoeN: 0, hotspot: 0, hotspotN: 0 });
                const th = { padding: '8px 10px', fontSize: 11.5, color: color.muted, fontWeight: 600, textAlign: 'right', whiteSpace: 'nowrap' };
                const td = { padding: '8px 10px', fontSize: 13, textAlign: 'right', borderTop: `1px solid ${color.line}`, whiteSpace: 'nowrap' };
                return (
                  <div style={{ display: 'grid', gap: 22 }}>
                    <div style={{ overflowX: 'auto' }}>
                      <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 6 }}>By site</div>
                      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                        <thead><tr>
                          <th style={{ ...th, textAlign: 'left' }}>SITE</th><th style={th}>PPPOE</th><th style={th}>PPPOE #</th>
                          <th style={th}>HOTSPOT</th><th style={th}>HOTSPOT #</th><th style={th}>TOTAL</th>
                        </tr></thead>
                        <tbody>
                          {siteList.map((s) => (
                            <tr key={s.key}>
                              <td style={{ ...td, textAlign: 'left', color: s.key === 'unassigned' ? color.muted : color.ink }}>{s.name}</td>
                              <td style={td}>{money(s.pppoe)}</td><td style={td}>{s.pppoeN}</td>
                              <td style={td}>{money(s.hotspot)}</td><td style={td}>{s.hotspotN}</td>
                              <td style={{ ...td, fontWeight: 700 }}>{money(s.pppoe + s.hotspot)}</td>
                            </tr>
                          ))}
                          <tr>
                            <td style={{ ...td, textAlign: 'left', fontWeight: 700 }}>All sites</td>
                            <td style={{ ...td, fontWeight: 700 }}>{money(tot.pppoe)}</td><td style={{ ...td, fontWeight: 700 }}>{tot.pppoeN}</td>
                            <td style={{ ...td, fontWeight: 700 }}>{money(tot.hotspot)}</td><td style={{ ...td, fontWeight: 700 }}>{tot.hotspotN}</td>
                            <td style={{ ...td, fontWeight: 700 }}>{money(tot.pppoe + tot.hotspot)}</td>
                          </tr>
                        </tbody>
                      </table>
                      <div style={{ fontSize: 11.5, color: color.muted, paddingTop: 6 }}>
                        Every applied payment in these dates is counted once. A payment with no site (no router on the client, or a voucher bought before routers were recorded) is under Unassigned.
                      </div>
                    </div>

                    <div style={{ overflowX: 'auto' }}>
                      <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 6 }}>Day by day</div>
                      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                        <thead><tr>
                          <th style={{ ...th, textAlign: 'left' }}>DAY</th>
                          {siteList.map((s) => <th key={s.key} style={th}>{s.name.toUpperCase()}</th>)}
                          <th style={th}>PPPOE</th><th style={th}>HOTSPOT</th><th style={th}>TOTAL</th>
                        </tr></thead>
                        <tbody>
                          {dayList.map((d) => (
                            <tr key={d.day}>
                              <td style={{ ...td, textAlign: 'left' }}>{new Date(`${d.day}T12:00:00`).toLocaleDateString('en-KE', { weekday: 'short', day: 'numeric', month: 'short' })}</td>
                              {siteList.map((s) => <td key={s.key} style={{ ...td, color: d.bySite.get(s.key) ? color.ink : color.muted }}>{d.bySite.get(s.key) ? kes(d.bySite.get(s.key)) : '—'}</td>)}
                              <td style={td}>{kes(d.pppoe)}</td><td style={td}>{kes(d.hotspot)}</td>
                              <td style={{ ...td, fontWeight: 700 }}>{money(d.pppoe + d.hotspot)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                );
              })()}
            </>
          )}

          {tab === 'settlements' && (
            <>
              {hasPendingPayout && (
                <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 8, marginBottom: 10 }}>
                  <Input
                    type="number"
                    value={payoutAmount}
                    onChange={(e) => setPayoutAmount(e.target.value)}
                    placeholder={`Full amount (${cur()} ${kes(pendingRowAmount)})`}
                    style={{ width: 210 }}
                  />
                  <Button variant="primary" onClick={requestPayout} disabled={payoutBusy}>
                    {payoutBusy ? 'Requesting…' : 'Request payout now'}
                  </Button>
                </div>
              )}
              <Table
              rowKey={(r) => r.id}
              empty="No settlements yet — this fills in once platform collection is switched on and customers start paying"
              rows={settlements}
              columns={[
                { key: 'amount', label: 'Accrued', align: 'right', render: (r) => money(r.amount) },
                {
                  key: 'fee', label: 'B2C fee', align: 'right',
                  render: (r) => (Number(r.fee) > 0 ? <span style={{ color: color.amberInk }}>−{money(r.fee)}</span> : '—'),
                },
                {
                  key: 'net', label: 'Net paid', align: 'right',
                  render: (r) => <strong>{money(Number(r.amount) - Number(r.fee ?? 0))}</strong>,
                },
                {
                  key: 'status', label: 'Status',
                  render: (r) => (
                    <div>
                      <Badge tone={r.status}>{r.status}</Badge>
                      {r.note && <div style={{ fontSize: 11.5, color: color.muted, maxWidth: 240, marginTop: 3 }}>{r.note}</div>}
                    </div>
                  ),
                },
                { key: 'method', label: 'Method', render: (r) => r.method ?? '—' },
                { key: 'reference', label: 'Reference', render: (r) => <span style={{ fontFamily: font.mono }}>{r.reference ?? '—'}</span> },
                { key: 'created_at', label: 'Accrued since', render: (r) => when(r.created_at) },
                { key: 'settled_at', label: 'Paid out', render: (r) => when(r.settled_at) },
                {
                  key: 'cancel', label: '', align: 'right',
                  render: (r) => (r.status === 'processing' && Date.now() - new Date(r.sent_at ?? r.created_at).getTime() > 15 * 60000
                    ? <Button size="sm" onClick={() => cancelPayout(r)} style={{ color: color.rust }}>Cancel</Button>
                    : null),
                },
              ]}
              />
            </>
          )}
        </div>
      </div>

      <Modal
        open={batchOpen}
        title={`Apply ${picked.length} payment${picked.length === 1 ? '' : 's'} to one client`}
        onClose={() => setBatchOpen(false)}
        footer={
          <>
            <Button onClick={() => setBatchOpen(false)}>Cancel</Button>
            <Button variant="primary" onClick={applyBatch} disabled={busy}>{busy ? 'Applying…' : 'Apply all'}</Button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ background: color.tileBg, borderRadius: radius.md, padding: 12, fontSize: 13 }}>
            {money(unmatched.filter((p) => picked.includes(p.id)).reduce((a, p) => a + Number(p.amount), 0))} in total, applied one after the other (an expired service is renewed first).
          </div>
          <ClientPicker clients={store.clients} value={assignTo} onChange={setAssignTo} />
        </div>
      </Modal>
      <Modal
        open={!!resolving}
        title={`Resolve ${resolving?.provider_ref ?? ''}`}
        onClose={() => setResolving(null)}
        footer={
          <>
            <Button onClick={() => setResolving(null)}>Cancel</Button>
            <Button variant="primary" onClick={resolve} disabled={busy}>
              {busy ? 'Applying…' : 'Apply payment'}
            </Button>
          </>
        }
      >
        {resolving && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ background: color.tileBg, borderRadius: radius.md, padding: 12, fontSize: 13, display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span><strong>{money(resolving.amount)}</strong> from {resolving.payer_name ?? 'unknown'}</span>
              <span style={{ fontFamily: font.mono, fontSize: 12, color: color.muted }}>
                {phone(resolving.payer_phone)} · typed "{resolving.raw_account ?? ''}"
              </span>
            </div>
            <ClientPicker clients={store.clients} value={assignTo} onChange={setAssignTo} />
          </div>
        )}
      </Modal>

      <Modal
        open={!!stkForm}
        title="Charge via STK push"
        width={560}
        onClose={() => { clearInterval(stkPoll.current); setStkForm(null); }}
        footer={
          <>
            <Button onClick={() => { clearInterval(stkPoll.current); setStkForm(null); }}>Close</Button>
            <Button variant="primary" onClick={pushStk} disabled={stkResult?.status === 'pending'}>
              {stkResult?.status === 'pending' ? 'Waiting…' : 'Send prompt'}
            </Button>
          </>
        }
      >
        {stkForm && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <Field label="Channel" hint={stkForm.provider === 'kopokopo' ? 'Hotspot bundles only' : 'Paybill STK'}>
              <Select
                value={stkForm.provider}
                onChange={(e) => setStkForm((s) => ({ ...s, provider: e.target.value }))}
                options={[
                  { value: 'daraja', label: 'M-Pesa Paybill (Daraja)' },
                  { value: 'kopokopo', label: 'KopoKopo (hotspot)' },
                ]}
              />
            </Field>
            <Field label={`Amount (${cur()})`}>
              <Input type="number" value={stkForm.amount} onChange={(e) => setStkForm((s) => ({ ...s, amount: e.target.value }))} />
            </Field>

            <Field label="Client" span={2} hint="Or leave blank and type a number below">
              <Select
                value={stkForm.subscriberId}
                onChange={(e) => setStkForm((s) => ({ ...s, subscriberId: e.target.value }))}
                options={[
                  { value: '', label: 'Not a saved client' },
                  ...store.clients.map((c) => ({ value: c.id, label: `${c.name} · ${c.phone}` })),
                ]}
              />
            </Field>

            {!stkForm.subscriberId && (
              <Field label="Phone" span={2}>
                <Input
                  value={stkForm.phone}
                  onChange={(e) => setStkForm((s) => ({ ...s, phone: e.target.value }))}
                  placeholder="07xx xxx xxx"
                  style={{ fontFamily: font.mono }}
                />
              </Field>
            )}

            {stkForm.provider === 'kopokopo' && (
              <Field label="Hotspot bundle" span={2} hint="KopoKopo needs a plan; the voucher is issued on success">
                <Select
                  value={stkForm.planId}
                  onChange={(e) => setStkForm((s) => ({ ...s, planId: e.target.value }))}
                  options={[
                    { value: '', label: store.hsPlans?.length ? 'Select a bundle…' : 'No hotspot bundles yet' },
                    ...(store.hsPlans ?? []).map((p) => ({ value: p.id, label: `${p.title} · ${cur()} ${p.price}` })),
                  ]}
                />
              </Field>
            )}

            {stkResult && (
              <div
                style={{
                  gridColumn: '1 / -1',
                  background: stkResult.status === 'success' ? '#eef7f2' : ['failed', 'timeout'].includes(stkResult.status) ? '#fdf1ec' : color.tileBg,
                  border: `1px solid ${['failed', 'timeout'].includes(stkResult.status) ? '#f0d8ce' : color.line}`,
                  borderRadius: 9,
                  padding: '11px 13px',
                  fontSize: 12.5,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 5,
                }}
              >
                <span style={{ fontFamily: font.mono, fontSize: 11.5, color: color.muted }}>{stkResult.checkoutId}</span>
                <span>
                  <strong>{stkResult.status}</strong>
                  {stkResult.result_desc ? ` — ${stkResult.result_desc}` : ''}
                  {stkResult.status === 'pending' && ` · waited ${stkResult.elapsed ?? 0}s`}
                </span>
                {!stkResult.callbackReachable && (
                  <span style={{ color: color.amberInk }}>{stkResult.note}</span>
                )}
              </div>
            )}
          </div>
        )}
      </Modal>

      <Modal
        open={!!invoiceForm}
        title={invoiceForm?.id ? `Edit ${invoiceForm.number ?? 'invoice'}` : 'Create invoice'}
        onClose={() => setInvoiceForm(null)}
        footer={
          <>
            <Button onClick={() => setInvoiceForm(null)}>Cancel</Button>
            <Button variant="primary" onClick={createInvoice}>{invoiceForm?.id ? 'Save changes' : 'Raise invoice'}</Button>
          </>
        }
      >
        {invoiceForm && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {!invoiceForm.id && (
              <>
                <Field label="Client">
                  <Select
                    value={invoiceForm.subscriberId}
                    onChange={(e) => setInvoiceForm((s) => ({ ...s, subscriberId: e.target.value }))}
                    options={[
                      { value: '', label: 'Not client-specific' },
                      ...store.clients.map((c) => ({ value: c.id, label: `${c.name} · ${c.account_code}` })),
                    ]}
                  />
                </Field>
                <Field label="Plan" hint="Optional — links this invoice to a specific bundle">
                  <Select
                    value={invoiceForm.planId}
                    onChange={(e) => setInvoiceForm((s) => ({ ...s, planId: e.target.value }))}
                    options={[
                      { value: '', label: 'Not plan-specific' },
                      ...(store.plans ?? []).map((p) => ({ value: p.id, label: `${p.title} (${p.service})` })),
                    ]}
                  />
                </Field>
              </>
            )}
            <Field label="Reason" hint="What this invoice is for — shown to whoever looks at it later">
              <Textarea
                value={invoiceForm.reason}
                onChange={(e) => setInvoiceForm((s) => ({ ...s, reason: e.target.value }))}
                rows={3}
                placeholder="e.g. Router relocation callout fee, or Equipment deposit"
              />
            </Field>
            <Field label={`Amount (${cur()})`}>
              <Input type="number" value={invoiceForm.amount} onChange={(e) => setInvoiceForm((s) => ({ ...s, amount: e.target.value }))} />
            </Field>
            <Field label="Due date" hint={invoiceForm.id ? undefined : 'Defaults to today'}>
              <Input type="date" value={invoiceForm.dueDate} onChange={(e) => setInvoiceForm((s) => ({ ...s, dueDate: e.target.value }))} />
            </Field>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
              <input
                type="checkbox"
                checked={!!invoiceForm.paid}
                onChange={(e) => setInvoiceForm((s) => ({ ...s, paid: e.target.checked }))}
              />
              {invoiceForm.id
                ? 'Mark as paid (unticking returns it to open)'
                : 'Already paid — record it as settled rather than something still owed'}
            </label>
          </div>
        )}
      </Modal>

      <Modal
        open={!!invoiceView}
        title="Invoice"
        onClose={() => setInvoiceView(null)}
        footer={
          invoiceView && (
            <>
              {['open', 'partial'].includes(invoiceView.status) && Number(invoiceView.amount) - Number(invoiceView.paid) > 0 && (
                <Button variant="primary" onClick={() => { setInvoiceView(null); pay.open(invoiceView); }}>
                  Click to pay
                </Button>
              )}
              <Button
                onClick={() => {
                  const client = store.clients.find((c) => c.id === invoiceView.subscriber_id);
                  const plan = (store.plans ?? []).find((p) => p.id === (invoiceView.plan_id ?? client?.plan_id));
                  downloadInvoice(`Invoice ${invoiceView.number}.pdf`, {
                    company: store.session?.company, number: invoiceView.number,
                    subscriberName: client?.name, accountCode: client?.account_code,
                    planTitle: invoiceView.reason || plan?.title, amount: invoiceView.amount, paid: invoiceView.paid,
                    dueDate: invoiceView.due_date ? new Date(invoiceView.due_date).toLocaleDateString('en-KE') : '—',
                    status: invoiceView.status, link: `${window.location.origin}/invoice/${invoiceView.id}`,
                  });
                }}
              >
                Download PDF
              </Button>
              <Button onClick={() => setInvoiceView(null)}>Close</Button>
            </>
          )
        }
      >
        {invoiceView && (() => {
          const client = store.clients.find((c) => c.id === invoiceView.subscriber_id);
          const plan = (store.plans ?? []).find((p) => p.id === (invoiceView.plan_id ?? client?.plan_id));
          const outstanding = Number(invoiceView.amount) - Number(invoiceView.paid);
          return (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 0, border: `1px solid ${color.line}`, borderRadius: radius.lg, overflow: 'hidden' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', padding: '16px 18px', background: color.cardBg }}>
                <div>
                  <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: '.08em', color: color.muted, textTransform: 'uppercase' }}>
                    {store.session?.company}
                  </span>
                  <div style={{ fontSize: 18, fontWeight: 700, marginTop: 2 }}>{invoiceView.number}</div>
                </div>
                <Badge tone={invoiceView.status}>{invoiceView.status}</Badge>
              </div>

              <div style={{ padding: '14px 18px', borderTop: `1px solid ${color.line}`, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span style={{ fontSize: 11, fontWeight: 600, letterSpacing: '.06em', color: color.muted, textTransform: 'uppercase' }}>Billed to</span>
                <span style={{ fontSize: 14, fontWeight: 600 }}>{client?.name || 'Walk-in / no account'}</span>
                {client?.account_code && <span style={{ fontSize: 12.5, color: color.muted }}>Account {client.account_code}</span>}
              </div>

              <div style={{ display: 'flex', justifyContent: 'space-between', padding: '10px 18px', background: color.cardBg, borderTop: `1px solid ${color.line}`, fontSize: 11.5, fontWeight: 700, color: color.muted, textTransform: 'uppercase', letterSpacing: '.04em' }}>
                <span>Description</span>
                <span>Amount</span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', padding: '12px 18px', borderTop: `1px solid ${color.line}`, fontSize: 13.5 }}>
                <span>{invoiceView.reason || plan?.title || 'Service'}</span>
                <span style={{ fontFamily: font.mono }}>{money(invoiceView.amount)}</span>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '14px 18px', borderTop: `1px solid ${color.line}` }}>
                <Row k="Paid so far" v={money(invoiceView.paid)} />
                <Row k="Balance due" v={<span style={{ color: outstanding > 0 ? color.rust : color.green }}>{money(outstanding)}</span>} />
                <Row k="Due date" v={invoiceView.due_date ? new Date(invoiceView.due_date).toLocaleDateString('en-KE') : '—'} />
                <Row k="Raised" v={invoiceView.created_at ? new Date(invoiceView.created_at).toLocaleString('en-KE') : '—'} />
              </div>
            </div>
          );
        })()}
      </Modal>

      <Modal
        open={!!recordForm}
        title="Record payment"
        onClose={() => setRecordForm(null)}
        footer={
          <>
            <Button onClick={() => setRecordForm(null)}>Cancel</Button>
            <Button variant="primary" onClick={recordPayment}>Record</Button>
          </>
        }
      >
        {recordForm && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <div style={{ gridColumn: '1 / -1', fontSize: 12.5, color: color.neutralInk }}>
              Goes through the same matching funnel as the webhooks, so it will auto-apply
              if the account or phone is recognised.
            </div>
            <Field label="M-Pesa code">
              <Input
                value={recordForm.code}
                onChange={(e) => setRecordForm((s) => ({ ...s, code: e.target.value.toUpperCase() }))}
                placeholder="SJ71M4PL8Q"
                style={{ fontFamily: font.mono }}
              />
            </Field>
            <Field label={`Amount (${cur()})`}>
              <Input type="number" value={recordForm.amount} onChange={(e) => setRecordForm((s) => ({ ...s, amount: e.target.value }))} />
            </Field>
            <Field label="Payer phone">
              <Input value={recordForm.phone} onChange={(e) => setRecordForm((s) => ({ ...s, phone: e.target.value }))} placeholder="07xx xxx xxx" />
            </Field>
            <Field label="Payer name">
              <Input value={recordForm.name} onChange={(e) => setRecordForm((s) => ({ ...s, name: e.target.value }))} />
            </Field>
            <Field label="Account typed by the customer" span={2}>
              <Input value={recordForm.account} onChange={(e) => setRecordForm((s) => ({ ...s, account: e.target.value }))} placeholder="ZN-1042" />
            </Field>
          </div>
        )}
      </Modal>

      <Modal
        open={reconcileText !== null}
        title="Reconcile statement"
        width={620}
        onClose={() => setReconcileText(null)}
        footer={
          <>
            <Button onClick={() => setReconcileText(null)}>Cancel</Button>
            <Button variant="primary" onClick={reconcile}>Reconcile</Button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <span style={{ fontSize: 12.5, color: color.neutralInk }}>
            Paste forwarded M-Pesa messages, one per line, or a plain list of "CODE amount phone" (for example
            UJC3IALXI1, 20, 0702222048). Each is parsed and applied, and a hotspot payment gets its voucher and SMS the normal way;
            codes already in the ledger, from any channel, are skipped.
          </span>
          <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 13, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={reconcileVerify}
              onChange={(e) => { setReconcileVerify(e.target.checked); try { localStorage.setItem('reconcileVerify', e.target.checked ? '1' : '0'); } catch { /* private window */ } }}
              style={{ marginTop: 3 }}
            />
            <span>
              Confirm each code with M-Pesa before applying it
              <div style={{ fontSize: 12, color: color.neutralInk, lineHeight: 1.5 }}>
                A code is applied only if M-Pesa says it was paid to your paybill, and for the amount M-Pesa gives. With this on, a line can be just the code,
                or the code and the customer's account number (for example UKCAC1X7XH 858738). Paybill payments only; a till or KopoKopo code cannot be checked this way.
              </div>
              {reconcileVerify && confirmations?.can && !confirmations.can.ok && (
                <div style={{ fontSize: 12, color: color.rust, lineHeight: 1.5, marginTop: 4 }}>{confirmations.can.why}</div>
              )}
            </span>
          </label>
          <div style={{ border: `1px dashed ${color.line}`, borderRadius: 8, padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ fontSize: 13, fontWeight: 600 }}>Import an M-Pesa statement file</span>
            <span style={{ fontSize: 12, color: color.neutralInk, lineHeight: 1.5 }}>
              From the M-Pesa org portal, export the paybill's statement as CSV and choose it here. Every customer payment on it that is not
              already recorded is applied to its account, matched by the account number the customer typed. Use it to catch up payments that
              never reached the system. Safe to repeat: codes already recorded are skipped.
            </span>
            <input type="file" accept=".csv,text/csv" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; importStatementFile(f); }} />
          </div>
          <span style={{ fontSize: 12, color: color.neutralInk }}>Or paste messages or codes:</span>
          <Textarea
            value={reconcileText ?? ''}
            onChange={(e) => setReconcileText(e.target.value)}
            rows={10}
            style={{ fontFamily: font.mono, fontSize: 12 }}
            placeholder={'SJ71M4PL8Q Confirmed. You have received Ksh2,500.00 from JOHN M NJUGUNA 0722118340 on 1/8/26 for account ZN-1042'}
          />
          {confirmations?.rows?.length > 0 && (
            <div>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>Codes put to M-Pesa lately</div>
              <div style={{ maxHeight: 160, overflowY: 'auto', fontSize: 12, lineHeight: 1.6 }}>
                {confirmations.rows.map((c) => (
                  <div key={c.id} style={{ color: c.status === 'applied' ? color.ink : c.status === 'pending' ? color.neutralInk : color.rust }}>
                    <span style={{ fontFamily: font.mono }}>{c.code}</span>{' '}
                    {c.status === 'pending' ? 'waiting for M-Pesa' : c.detail}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </Modal>

      <ActionResult state={action.state} onClose={action.dismiss} />
      {pay.modal}
    </Screen>
  );
}
