import React, { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { color, font, radius } from '../theme/tokens';
import { useStore } from '../state/store';
import { api } from '../api/client';
import { Badge, Bar, Button, Card, Drawer, Field, Grid, Input, KV, Modal, Screen, Select, Stat, Table, Tabs, Textarea } from '../ui/primitives';
import BookVisit from './BookVisit';
import { ContactLog, FollowUps } from './ContactLog';

const PRIORITIES = ['low', 'medium', 'high', 'critical'];
const STATUSES = ['open', 'in_progress', 'waiting', 'resolved'];
const STATUS_LABEL = { open: 'Open', in_progress: 'In progress', waiting: 'Waiting for customer', resolved: 'Resolved' };
const statusOptions = STATUSES.map((s) => ({ value: s, label: STATUS_LABEL[s] }));
// Same list as backend ticket-extras.js CATEGORIES.
const CATEGORIES = {
  no_internet: 'No internet', slow: 'Slow internet', router: 'Router problem', wifi: 'Wi-Fi problem',
  payment: 'Payment problem', installation: 'Installation request', package_change: 'Package change', other: 'Other',
};
const categoryOptions = Object.entries(CATEGORIES).map(([value, label]) => ({ value, label }));
const stars = (n) => '★★★★★'.slice(0, n) + '☆☆☆☆☆'.slice(0, 5 - n);

const prioTone = (p) =>
  p === 'high' || p === 'critical'
    ? { bg: color.rustBg, fg: color.rust }
    : p === 'medium'
    ? { bg: color.amberBg, fg: color.amberInk }
    : { bg: color.tileBg, fg: color.neutralInk };

const barTone = (s) => (s === 'resolved' ? color.mint : s === 'in_progress' || s === 'waiting' ? color.amber : color.green);
const pctFor = (s) => (s === 'resolved' ? 100 : s === 'waiting' ? 75 : s === 'in_progress' ? 55 : 10);
const when = (d) => (d ? new Date(d).toLocaleString('en-KE', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');

/** How long a ticket has been waiting, short. */
const waited = (iso) => {
  const mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (mins < 60) return `${mins} min`;
  if (mins < 1440) return `${Math.floor(mins / 60)} h`;
  return `${Math.floor(mins / 1440)} d`;
};
const overdue = (t) => t.due_at && t.status !== 'resolved' && new Date(t.due_at) < new Date();

export default function Tickets() {
  const store = useStore();
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ subject: '', subscriberId: '', assignTo: '', priority: 'medium', kind: 'repair', description: '', category: '' });
  const [tstats, setTstats] = useState(null);   // ratings and open-by-category (GET /api/tickets/stats)
  useEffect(() => { api.ticketStats().then(setTstats).catch(() => {}); }, []);
  const [booking, setBooking] = useState(null);   // the ticket whose visit is being booked
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState('open');

  const [detail, setDetail] = useState(null);   // full ticket + notes
  const [editing, setEditing] = useState(null);
  const [note, setNote] = useState('');

  const tickets = store.tickets ?? [];
  const staff = store.staff ?? [];
  const set = (k) => (e) => setF((s) => ({ ...s, [k]: e.target.value }));

  const stats = {
    open: tickets.filter((t) => t.status !== 'resolved').length,
    unassigned: tickets.filter((t) => !t.assigned_to && t.status !== 'resolved').length,
    breaching: tickets.filter((t) => (t.priority === 'high' || t.priority === 'critical') && t.status !== 'resolved').length,
    overdue: tickets.filter(overdue).length,
    waiting: tickets.filter((t) => t.status === 'waiting').length,
    escalated: tickets.filter((t) => t.escalated_at && t.status !== 'resolved').length,
  };

  // First come, first served: work still to do is listed oldest raised first, and each open ticket shows its place in the queue.
  // Resolved and All stay newest first (history, not a queue).
  const queue = tickets.filter((t) => t.status !== 'resolved').sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  const place = new Map(queue.map((t, i) => [t.id, i + 1]));
  const visible = tickets.filter((t) =>
    filter === 'all' ? true : filter === 'open' ? t.status !== 'resolved' : filter === 'overdue' ? overdue(t)
      : filter === 'escalated' ? (t.escalated_at && t.status !== 'resolved') : t.status === filter
  ).sort((a, b) => (filter === 'resolved' || filter === 'all'
    ? new Date(b.created_at) - new Date(a.created_at)
    : new Date(a.created_at) - new Date(b.created_at)));

  const create = async () => {
    if (!f.subject.trim()) return store.toast('Give the ticket a subject');
    setBusy(true);
    try {
      const created = await api.createTicket({ subject: f.subject, subscriberId: f.subscriberId || null, priority: f.priority, kind: f.kind, category: f.category || null, description: f.description });
      if (f.description.trim()) await api.updateTicket(created.id, { description: f.description });
      // From a won lead the installer it was assigned to is the one to send.
      if (f.assignTo) await api.updateTicket(created.id, { assigned_to: f.assignTo });
      store.setCollection('tickets', (ts) => [{ ...created, description: f.description || null, assigned_to: f.assignTo || created.assigned_to }, ...ts]);
      store.toast(`${created.number} raised`);
      setOpen(false);
      setF({ subject: '', subscriberId: '', assignTo: '', priority: 'medium', kind: 'repair', description: '', category: '' });
    } catch (e) {
      store.toast(`Could not raise the ticket: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  /** Optimistic field change straight from the table. */
  const quickPatch = (t, patch, label) => async () => {
    const before = { ...t };
    store.setCollection('tickets', (ts) => ts.map((x) => (x.id === t.id ? { ...x, ...patch } : x)));
    try {
      const updated = await api.updateTicket(t.id, patch);
      store.setCollection('tickets', (ts) => ts.map((x) => (x.id === t.id ? updated : x)));
      if (label) store.toast(label);
    } catch (e) {
      store.setCollection('tickets', (ts) => ts.map((x) => (x.id === t.id ? before : x)));
      store.toast(`Could not update: ${e.message}`);
    }
  };

  const openDetail = async (t) => {
    setDetail({ ...t, notes: [], loading: true });
    try {
      setDetail(await api.ticket(t.id));
    } catch (e) {
      store.toast(`Could not load: ${e.message}`);
      setDetail(null);
    }
  };

  // Coming from the top-bar search ("?open=<ticket id>"): open its detail drawer directly.
  const [params, setParams] = useSearchParams();
  const openId = params.get('open');
  useEffect(() => {
    if (!openId) return;
    // tickets loads asynchronously after mount — keep watching it rather than giving up on an empty list.
    const t = tickets.find((x) => x.id === openId);
    if (!t) return;
    openDetail(t);
    setParams((sp) => { sp.delete('open'); return sp; }, { replace: true });
  }, [openId, tickets]); // eslint-disable-line react-hooks/exhaustive-deps

  // Coming from a won lead or a freshly added client ("?new=1&client=…&subject=…"): the raise dialog opens with the
  // client already chosen, so nobody has to find them again in the list.
  useEffect(() => {
    if (params.get('new') !== '1') return;
    setF((s) => ({
      ...s,
      subject: params.get('subject') ?? '',
      subscriberId: params.get('client') ?? '',
      assignTo: params.get('assign') ?? '',
      ...(params.get('kind') === 'install' && 'kind' in s ? { kind: 'install' } : {}),
    }));
    setOpen(true);
    setParams((sp) => { ['new', 'client', 'subject', 'kind', 'assign'].forEach((k) => sp.delete(k)); return sp; }, { replace: true });
  }, [params]); // eslint-disable-line react-hooks/exhaustive-deps

  const [approving, setApproving] = useState(false);
  const approvePlanChange = async (t) => {
    setApproving(true);
    try {
      const updated = await api.approvePlanChange(t.id);
      setDetail((d) => ({ ...d, ...updated }));
      store.setCollection('tickets', (ts) => ts.map((x) => (x.id === updated.id ? { ...x, ...updated } : x)));
      store.toast(`Switched to ${t.requested_plan_title} and resolved`);
    } catch (e) {
      store.toast(`Could not approve: ${e.message}`);
    } finally {
      setApproving(false);
    }
  };

  const addNote = async () => {
    if (!note.trim()) return;
    try {
      const n = await api.addTicketNote(detail.id, note);
      setDetail((d) => ({ ...d, notes: [...(d.notes ?? []), n] }));
      setNote('');
      store.toast('Note added');
    } catch (e) {
      store.toast(`Could not add the note: ${e.message}`);
    }
  };

  const saveEdit = async () => {
    try {
      const updated = await api.updateTicket(editing.id, {
        subject: editing.subject,
        priority: editing.priority,
        status: editing.status,
        assigned_to: editing.assigned_to || null,
        description: editing.description || null,
        due_at: editing.due_at || null,
        category: editing.category || null,
      });
      store.setCollection('tickets', (ts) => ts.map((x) => (x.id === updated.id ? updated : x)));
      if (detail?.id === updated.id) setDetail((d) => ({ ...d, ...updated }));
      store.toast(`${updated.number} updated`);
      setEditing(null);
    } catch (e) {
      store.toast(`Could not save: ${e.message}`);
    }
  };

  const remove = async (t) => {
    try {
      await api.deleteTicket(t.id);
      store.setCollection('tickets', (ts) => ts.filter((x) => x.id !== t.id));
      store.toast(`${t.number} deleted`);
    } catch (e) {
      store.toast(`Could not delete: ${e.message}`);
    }
  };

  const staffName = (id) => staff.find((s) => s.id === id)?.name;

  const escalate = async (t, on) => {
    try {
      const updated = await api.escalateTicket(t.id, on);
      store.setCollection('tickets', (ts) => ts.map((x) => (x.id === updated.id ? { ...x, ...updated } : x)));
      setDetail((d) => (d && d.id === updated.id ? { ...d, ...updated } : d));
      store.toast(on ? `${t.number} escalated` : 'Escalation cleared');
    } catch (e) {
      store.toast(`Could not escalate: ${e.message}`);
    }
  };

  return (
    <Screen
      title="Tickets"
      subtitle="Faults raised by clients or opened automatically by the outage and install-follow-up rules."
      actions={
        <Button variant="primary" onClick={() => setOpen(true)}>
          + Raise ticket
        </Button>
      }
    >
      <Grid min={200} gap={14}>
        <Stat label="Open" value={stats.open} hint="not yet resolved" />
        <Stat label="Unassigned" value={stats.unassigned} tone={stats.unassigned ? color.amberInk : undefined} hint="need an owner" />
        <Stat label="High priority" value={stats.breaching} tone={stats.breaching ? color.rust : undefined} hint="at risk of breaching SLA" />
        <Stat label="Overdue" value={stats.overdue} tone={stats.overdue ? color.rust : undefined} hint="past their due date" />
        <Stat
          label="Customer rating"
          value={tstats?.csat?.avg != null ? `${tstats.csat.avg} / 5` : '—'}
          tone={tstats?.csat?.avg != null && tstats.csat.avg < 3.5 ? color.rust : undefined}
          hint={tstats?.csat?.count ? `${tstats.csat.count} rating${tstats.csat.count === 1 ? '' : 's'} in 30 days${tstats.csat.unhappy ? ` · ${tstats.csat.unhappy} unhappy` : ''}` : 'customers rate resolved tickets in the portal'}
        />
        <Stat label="Avg time to resolve" value={tstats?.avgResolveHours != null ? `${tstats.avgResolveHours} h` : '—'} hint="last 30 days" />
      </Grid>
      {tstats?.byCategory?.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {tstats.byCategory.map((c) => (
            <Badge key={c.category} tone={{ bg: color.tileBg, fg: color.neutralInk }}>{CATEGORIES[c.category] ?? c.category}: {c.n} open</Badge>
          ))}
        </div>
      )}

      <FollowUps kind="ticket" onOpen={(r) => openDetail({ id: r.id })} />

      <Tabs
        value={filter}
        onChange={setFilter}
        tabs={[
          { id: 'open', label: `Open (${stats.open})` },
          { id: 'in_progress', label: 'In progress' },
          { id: 'waiting', label: `Waiting for customer (${stats.waiting})` },
          { id: 'escalated', label: `Escalated (${stats.escalated})` },
          { id: 'overdue', label: `Overdue (${stats.overdue})` },
          { id: 'resolved', label: 'Resolved' },
          { id: 'all', label: 'All' },
        ]}
      />

      <Card title="Tickets" subtitle={`${visible.length} shown`}>
        <Table
          rowKey={(t) => t.id}
          empty={tickets.length ? 'Nothing in this view' : 'No tickets — nothing is broken right now'}
          rows={visible}
          columns={[
            {
              key: 'number',
              label: 'Ref',
              render: (t) => (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                  <span style={{ fontFamily: font.mono, fontSize: 12 }}>{t.number}</span>
                  {place.has(t.id) && (
                    <span title="First come, first served: its place in the queue of tickets still to do" style={{ fontSize: 11, color: place.get(t.id) === 1 ? color.green : color.muted, fontWeight: place.get(t.id) === 1 ? 700 : 400 }}>
                      #{place.get(t.id)} in line · {waited(t.created_at)}
                    </span>
                  )}
                </div>
              ),
            },
            {
              key: 'subject',
              label: 'Subject',
              render: (t) => (
                <span onClick={() => openDetail(t)} style={{ display: 'flex', alignItems: 'center', gap: 7, cursor: 'pointer' }}>
                  <span style={{ fontWeight: 600, color: color.green }}>{t.subject}</span>
                  {t.kind === 'install' && <Badge tone={{ bg: '#e3ecfb', fg: '#2f5fb3' }}>Install</Badge>}
                  {t.escalated_at && t.status !== 'resolved' && <Badge tone={{ bg: color.rustBg, fg: color.rust }}>Escalated</Badge>}
                  {t.csat_rating && <span title={t.csat_comment ?? 'Customer rating'} style={{ color: '#d9a21b', fontSize: 12 }}>{stars(t.csat_rating)}</span>}
                  {t.source === 'portal' && (
                    <span
                      title="Raised by the customer themselves, not staff"
                      style={{
                        fontSize: 10.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.03em',
                        padding: '2px 6px', borderRadius: radius.pill, background: color.rust, color: '#fff',
                      }}
                    >
                      Customer
                    </span>
                  )}
                </span>
              ),
            },
            {
              key: 'client',
              label: 'Client',
              render: (t) => (t.subscriber_name ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                  <span style={{ fontWeight: 600 }}>
                    {t.subscriber_name}{t.subscriber_line ? ` — ${t.subscriber_line}` : ''}
                  </span>
                  <span style={{ fontSize: 11.5, color: color.muted }}>
                    {[t.subscriber_account, t.subscriber_location].filter(Boolean).join(' · ')}
                  </span>
                </div>
              ) : <span style={{ color: color.muted }}>—</span>),
            },
            { key: 'category', label: 'Category', render: (t) => <span style={{ fontSize: 12.5 }}>{CATEGORIES[t.category] ?? '—'}</span> },
            { key: 'priority', label: 'Priority', render: (t) => <Badge tone={prioTone(t.priority)}>{t.priority}</Badge> },
            {
              key: 'assigned_to',
              label: 'Assignee',
              width: 150,
              render: (t) => (
                <select
                  value={t.assigned_to ?? ''}
                  onChange={(e) => quickPatch(t, { assigned_to: e.target.value || null }, 'Assignee updated')()}
                  style={{ padding: '4px 8px', border: `1px solid ${color.line}`, borderRadius: radius.sm, background: '#fff', fontSize: 12.5, maxWidth: 140 }}
                >
                  <option value="">Unassigned</option>
                  {staff.map((s) => (
                    <option key={s.id} value={s.id}>{s.name}</option>
                  ))}
                </select>
              ),
            },
            {
              key: 'status',
              label: 'Status',
              width: 140,
              render: (t) => (
                <select
                  value={t.status}
                  onChange={(e) => quickPatch(t, { status: e.target.value }, `${t.number} → ${STATUS_LABEL[e.target.value]}`)()}
                  style={{ padding: '4px 8px', border: `1px solid ${color.line}`, borderRadius: radius.sm, background: '#fff', fontSize: 12.5 }}
                >
                  {STATUSES.map((s) => (
                    <option key={s} value={s}>{STATUS_LABEL[s]}</option>
                  ))}
                </select>
              ),
            },
            {
              key: 'due_at',
              label: 'Due',
              render: (t) =>
                t.due_at ? (
                  <span style={{ color: overdue(t) ? color.rust : color.ink, fontWeight: overdue(t) ? 600 : 400 }}>
                    {when(t.due_at)}
                  </span>
                ) : (
                  <span style={{ color: color.muted }}>—</span>
                ),
            },
            { key: 'progress', label: 'Progress', width: 110, render: (t) => <Bar pct={pctFor(t.status)} tone={barTone(t.status)} /> },
            {
              key: 'act',
              label: '',
              align: 'right',
              render: (t) => (
                <span style={{ whiteSpace: 'nowrap' }}>
                  <span onClick={() => openDetail(t)} style={{ color: '#4a524c', fontSize: 12.5, fontWeight: 600, cursor: 'pointer', marginRight: 10 }}>View</span>
                  <span onClick={() => setEditing({ ...t, due_at: t.due_at ? String(t.due_at).slice(0, 10) : '' })} style={{ color: color.green, fontSize: 12.5, fontWeight: 600, cursor: 'pointer', marginRight: 10 }}>Edit</span>
                  <span onClick={() => remove(t)} style={{ color: color.rust, fontSize: 12.5, fontWeight: 600, cursor: 'pointer' }}>Delete</span>
                </span>
              ),
            },
          ]}
        />
      </Card>

      <BookVisit
        open={!!booking}
        ticket={booking}
        onClose={() => setBooking(null)}
        onSaved={(out) => setDetail((d) => (d && d.id === out.id ? { ...d, ...out } : d))}
      />

      {/* ── detail ── */}
      <Drawer open={!!detail} title={detail?.number} onClose={() => setDetail(null)} width={460}>
        {detail && (
          <>
            <span style={{ fontSize: 15, fontWeight: 600 }}>{detail.subject}</span>
            {detail.description && (
              <p style={{ margin: 0, fontSize: 13, lineHeight: 1.55, color: color.neutralInk, whiteSpace: 'pre-wrap' }}>
                {detail.description}
              </p>
            )}
            <KV k="Status" v={STATUS_LABEL[detail.status] ?? detail.status} />
            <KV k="Category" v={CATEGORIES[detail.category] ?? 'Not set'} />
            {detail.escalated_at && <KV k="Escalated" v={when(detail.escalated_at)} />}
            {detail.csat_rating && (
              <KV k="Customer rating" v={`${stars(detail.csat_rating)}${detail.csat_comment ? ` · "${detail.csat_comment}"` : ''}`} />
            )}
            {store.session?.perms?.['tickets.escalate'] && detail.status !== 'resolved' && (
              <Button size="sm" variant={detail.escalated_at ? undefined : 'danger'} style={{ alignSelf: 'flex-start' }} onClick={() => escalate(detail, !detail.escalated_at)}>
                {detail.escalated_at ? 'Clear escalation' : 'Escalate'}
              </Button>
            )}
            {detail.started_at && <KV k="Work started" v={when(detail.started_at)} />}
            {store.session?.perms?.['tickets.edit'] && detail.status === 'open' && (
              <Button
                size="sm"
                variant="primary"
                style={{ alignSelf: 'flex-start' }}
                onClick={async () => {
                  try {
                    const updated = await api.updateTicket(detail.id, { status: 'in_progress' });
                    store.setCollection('tickets', (ts) => ts.map((x) => (x.id === detail.id ? updated : x)));
                    setDetail((d) => ({ ...d, ...updated }));
                    store.toast('Work started');
                  } catch (e) { store.toast(e.message); }
                }}
              >
                Start work
              </Button>
            )}
            <KV k="Priority" v={detail.priority} />
            <KV k="Assignee" v={detail.assignee_name ?? staffName(detail.assigned_to) ?? 'Unassigned'} />
            <KV k="Client" v={detail.subscriber_name ?? 'Not client-specific'} />
            {detail.subscriber_phone && <KV k="Phone" v={detail.subscriber_phone} />}
            <KV k="Raised" v={when(detail.created_at)} />
            <KV k="Last touched" v={when(detail.updated_at)} />
            <KV k="Due" v={detail.due_at ? when(detail.due_at) : 'No due date'} />
            <KV k="Visit" v={detail.scheduled_at ? `${when(detail.scheduled_at)} · ${detail.scheduled_minutes ?? 60} min` : 'Not booked'} />
            {store.session?.perms?.['schedule.manage'] && detail.status !== 'resolved' && (
              <Button size="sm" onClick={() => setBooking(detail)} style={{ alignSelf: 'flex-start' }}>
                {detail.scheduled_at ? 'Move the visit' : 'Schedule a visit'}
              </Button>
            )}
            <KV k="SLA policy" v={detail.sla_policy_name ?? `No policy configured for "${detail.priority}"`} />

            {detail.requested_plan_id && (
              <div
                style={{
                  background: '#f6f4ff', border: `1px solid ${color.line}`, borderRadius: radius.md,
                  padding: '11px 13px', display: 'flex', flexDirection: 'column', gap: 8,
                }}
              >
                <span style={{ fontSize: 13 }}>
                  Requesting a switch to <strong>{detail.requested_plan_title ?? 'a plan'}</strong>
                </span>
                {detail.status === 'resolved' ? (
                  <span style={{ fontSize: 12, color: color.muted }}>Already resolved.</span>
                ) : (
                  <Button variant="primary" onClick={() => approvePlanChange(detail)} disabled={approving} style={{ alignSelf: 'flex-start' }}>
                    {approving ? 'Applying…' : 'Approve — switch plan now'}
                  </Button>
                )}
              </div>
            )}

            {((detail.photos ?? []).length > 0 || (detail.equipment ?? []).length > 0) && (
              <div style={{ borderTop: `1px solid ${color.line}`, paddingTop: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
                <span style={{ fontSize: 11.5, fontWeight: 600, letterSpacing: '.06em', color: color.muted }}>FIELD WORK</span>
                {(detail.equipment ?? []).map((e) => (
                  <div key={e.id} style={{ background: e.needs_review ? '#fbf0d9' : color.tileBg, borderRadius: 8, padding: '9px 11px', fontSize: 12.5 }}>
                    <b>{e.name ?? e.category ?? 'Device'}</b>{e.quantity > 1 ? ` × ${e.quantity}` : ''}
                    {(e.serial_number || e.mac_address) && <div style={{ fontFamily: 'monospace' }}>{[e.serial_number, e.mac_address].filter(Boolean).join(' · ')}</div>}
                    <div style={{ color: e.needs_review ? color.amberInk : color.muted }}>
                      {e.needs_review ? `Needs checking: ${e.review_reason}` : e.deducted ? 'Taken off stock' : 'Recorded'}
                    </div>
                  </div>
                ))}
                {(detail.photos ?? []).length > 0 && (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(84px, 1fr))', gap: 6 }}>
                    {detail.photos.map((p) => (
                      <a key={p.id} href={`/api/field/photos/${p.id}`} target="_blank" rel="noreferrer" title={`${p.kind} · ${when(p.taken_at)}`}>
                        <img src={`/api/field/photos/${p.id}`} alt={p.kind} loading="lazy" style={{ width: '100%', aspectRatio: '1', objectFit: 'cover', borderRadius: 6, display: 'block' }} />
                      </a>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div style={{ borderTop: `1px solid ${color.line}`, paddingTop: 12 }}>
              <ContactLog ticketId={detail.id} phone={detail.subscriber_phone}
                onLogged={async () => { try { const d = await api.ticket(detail.id); setDetail((x) => (x && x.id === d.id ? { ...x, ...d } : x)); } catch { /* the note shows on the next open */ } }} />
            </div>

            <div style={{ borderTop: `1px solid ${color.line}`, paddingTop: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <span style={{ fontSize: 11.5, fontWeight: 600, letterSpacing: '.06em', color: color.muted }}>
                NOTES ({detail.notes?.length ?? 0})
              </span>
              {(detail.notes ?? []).length === 0 ? (
                <span style={{ fontSize: 12.5, color: color.muted }}>Nothing recorded yet.</span>
              ) : (
                detail.notes.map((n) => (
                  <div key={n.id} style={{ background: color.tileBg, borderRadius: 8, padding: '9px 11px', display: 'flex', flexDirection: 'column', gap: 3 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: color.muted }}>
                      <span>{n.author ?? 'system'}</span>
                      <span>{when(n.at)}</span>
                    </div>
                    <span style={{ fontSize: 12.5, whiteSpace: 'pre-wrap' }}>{n.body}</span>
                  </div>
                ))
              )}
              <Textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} placeholder="Add an internal note…" />
              <Button variant="primary" onClick={addNote} style={{ alignSelf: 'flex-start' }}>
                Add note
              </Button>
            </div>
          </>
        )}
      </Drawer>

      {/* ── edit ── */}
      <Modal
        open={!!editing}
        title={`Edit ${editing?.number ?? ''}`}
        width={560}
        onClose={() => setEditing(null)}
        footer={
          <>
            <Button onClick={() => setEditing(null)}>Cancel</Button>
            <Button variant="primary" onClick={saveEdit}>Save changes</Button>
          </>
        }
      >
        {editing && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <Field label="Subject" span={2}>
              <Input value={editing.subject ?? ''} onChange={(e) => setEditing((s) => ({ ...s, subject: e.target.value }))} />
            </Field>
            <Field label="Priority">
              <Select value={editing.priority} onChange={(e) => setEditing((s) => ({ ...s, priority: e.target.value }))} options={PRIORITIES} />
            </Field>
            <Field label="Status">
              <Select value={editing.status} onChange={(e) => setEditing((s) => ({ ...s, status: e.target.value }))} options={statusOptions} />
            </Field>
            <Field label="Category">
              <Select value={editing.category ?? ''} onChange={(e) => setEditing((s) => ({ ...s, category: e.target.value }))} options={[{ value: '', label: 'Not set' }, ...categoryOptions]} />
            </Field>
            <Field label="Assignee">
              <Select
                value={editing.assigned_to ?? ''}
                onChange={(e) => setEditing((s) => ({ ...s, assigned_to: e.target.value }))}
                options={[{ value: '', label: staff.length ? 'Unassigned' : 'No staff yet' }, ...staff.map((s) => ({ value: s.id, label: s.name }))]}
              />
            </Field>
            <Field label="Due date">
              <Input type="date" value={editing.due_at ?? ''} onChange={(e) => setEditing((s) => ({ ...s, due_at: e.target.value }))} />
            </Field>
            <Field label="Description" span={2}>
              <Textarea value={editing.description ?? ''} onChange={(e) => setEditing((s) => ({ ...s, description: e.target.value }))} rows={4} />
            </Field>
          </div>
        )}
      </Modal>

      {/* ── raise ── */}
      <Modal
        open={open}
        title="Raise ticket"
        onClose={() => setOpen(false)}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>Cancel</Button>
            <Button variant="primary" onClick={create} disabled={busy}>
              {busy ? 'Raising…' : 'Raise ticket'}
            </Button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <Field label="Subject">
            <Input value={f.subject} onChange={set('subject')} placeholder="No link at Kimumu tower" />
          </Field>
          <Field label="Client">
            <Select
              value={f.subscriberId}
              onChange={set('subscriberId')}
              options={[
                { value: '', label: 'Not client-specific' },
                ...(store.clients ?? []).map((c) => ({ value: c.id, label: `${c.name} · ${c.account_code}` })),
              ]}
            />
          </Field>
          <Field label="Priority">
            <Select value={f.priority} onChange={set('priority')} options={PRIORITIES} />
          </Field>
          <Field label="Category" hint="Left on automatic, it is worked out from the subject and description">
            <Select value={f.category} onChange={set('category')} options={[{ value: '', label: 'Automatic' }, ...categoryOptions]} />
          </Field>
          <Field label="Job type" hint="An install is a new customer to connect; the technician also saves their location and takes photos">
            <Select value={f.kind} onChange={set('kind')} options={[{ value: 'repair', label: 'Repair — a fault to fix' }, { value: 'install', label: 'Install — a new customer' }]} />
          </Field>
          <Field label="Description">
            <Textarea value={f.description} onChange={set('description')} rows={4} placeholder="What did the client report?" />
          </Field>
        </div>
      </Modal>
    </Screen>
  );
}
