import React, { useEffect, useState } from 'react';
import { color, radius } from '../theme/tokens';
import { useStore } from '../state/store';
import { api } from '../api/client';
import { Badge, Button, Card, Field, Input, Select, Table, Textarea } from '../ui/primitives';

/**
 * Contact log for a lead or a ticket (backend: contact-log.js): who contacted the customer, how, what came of it, what they said, and the next
 * step. Shared by the lead drawer and the ticket drawer; FollowUps and ContactReport below sit on the Leads and Tickets screens.
 */

const CHANNEL_LABEL = { call: 'Call', sms: 'SMS', whatsapp: 'WhatsApp', visit: 'Visit', email: 'Email', chat: 'Chat', other: 'Other' };
const CHANNEL_ICON = { call: '📞', sms: '✉', whatsapp: '💬', visit: '🏠', email: '@', chat: '💭', other: '•' };
const MOOD = { positive: '🙂 Positive', neutral: '😐 Neutral', negative: '🙁 Unhappy' };

let metaCache = null;
async function loadMeta() {
  if (!metaCache) metaCache = await api.contactMeta();
  return metaCache;
}

const when = (d) => (d ? new Date(d).toLocaleString('en-KE', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
const ago = (d) => {
  const m = Math.round((Date.now() - new Date(d).getTime()) / 60000);
  if (m < 60) return `${Math.max(m, 0)}m ago`;
  if (m < 1440) return `${Math.round(m / 60)}h ago`;
  return `${Math.round(m / 1440)}d ago`;
};
// A date-time input's value for "in N days at 10:00", or in N hours.
const inputAt = (d) => {
  const z = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
  return z.toISOString().slice(0, 16);
};
const presetAt = (kind) => {
  const d = new Date();
  if (kind === '2h') d.setHours(d.getHours() + 2);
  else { d.setDate(d.getDate() + (kind === '1d' ? 1 : kind === '3d' ? 3 : 7)); d.setHours(10, 0, 0, 0); }
  return inputAt(d);
};
// Not reached: suggest trying again later today. Reached and still open: tomorrow.
const NOT_REACHED = new Set(['no_answer', 'busy', 'switched_off']);
const CLOSED = new Set(['not_interested', 'no_coverage', 'wrong_number', 'paid', 'fixed_confirmed', 'has_provider']);

export function ContactLog({ leadId, ticketId, phone, onLogged }) {
  const store = useStore();
  const kind = leadId ? 'lead' : 'ticket';
  const canLog = !!store.session?.perms?.['contacts.log'] || !!store.session?.is_super_admin;
  const [meta, setMeta] = useState(null);
  const [rows, setRows] = useState(null);
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    try { setRows(await api.contactLog(leadId ? { leadId } : { ticketId })); } catch (e) { setRows([]); store.toast(`Could not load the contact log: ${e.message}`); }
  };
  useEffect(() => { loadMeta().then(setMeta).catch(() => {}); setRows(null); setForm(null); load(); }, [leadId, ticketId]);

  const outcomes = meta ? Object.entries(meta.outcomes).filter(([, o]) => o[kind]) : [];
  const start = (channel = 'call') => setForm({ channel, direction: 'out', outcome: '', response: '', sentiment: '', durationMin: '', nextAction: '', nextAt: '' });
  const pickOutcome = (outcome) => setForm((f) => ({
    ...f, outcome,
    // A sensible next step to start from; it can be changed or cleared.
    nextAt: f.nextAt || (CLOSED.has(outcome) ? '' : presetAt(NOT_REACHED.has(outcome) ? '2h' : '1d')),
    nextAction: f.nextAction || (CLOSED.has(outcome) ? '' : NOT_REACHED.has(outcome) ? 'Try calling again' : outcome === 'call_back' ? 'Call back as asked' : ''),
  }));
  const save = async () => {
    if (!form.outcome) { store.toast('Choose what came of the contact'); return; }
    setBusy(true);
    try {
      const e = await api.addContact({
        ...(leadId ? { leadId } : { ticketId }), channel: form.channel, direction: form.direction, outcome: form.outcome,
        response: form.response, sentiment: form.sentiment || null, durationMin: form.durationMin || null,
        nextAction: form.nextAction, nextAt: form.nextAt ? new Date(form.nextAt).toISOString() : null,
      });
      setRows((r) => [e, ...(r ?? [])]);
      setForm(null);
      store.toast('Contact logged');
      onLogged?.(e);
      if (leadId) store.setCollection('leads', (ls) => ls.map((x) => (x.id === leadId
        ? { ...x, status: x.status === 'new' ? 'contacted' : x.status, last_activity_at: e.at, ...(e.next_at ? { next_follow_up: e.next_at } : {}) } : x)));
    } catch (err) {
      store.toast(`Could not log it: ${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const tries = rows?.length ?? 0;
  const reached = rows?.filter((r) => r.reached).length ?? 0;
  const label = (code) => meta?.outcomes?.[code]?.label ?? code;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 11.5, fontWeight: 600, letterSpacing: '.06em', color: color.muted, textTransform: 'uppercase' }}>
          Contact log {rows ? `(${tries} contact${tries === 1 ? '' : 's'}, ${reached} reached)` : ''}
        </span>
        {canLog && !form && (
          <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {phone && <a href={`tel:${phone}`} onClick={() => start('call')} style={{ textDecoration: 'none' }}><Button size="sm">📞 Call &amp; log</Button></a>}
            <Button size="sm" variant="primary" onClick={() => start('call')}>+ Log contact</Button>
          </span>
        )}
      </div>

      {form && (
        <div style={{ border: `1px solid ${color.line}`, borderRadius: radius.md, padding: 12, display: 'grid', gap: 10 }}>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {(meta?.channels ?? Object.keys(CHANNEL_LABEL)).map((c) => (
              <Button key={c} size="sm" variant={form.channel === c ? 'primary' : undefined} onClick={() => setForm({ ...form, channel: c })}>
                {CHANNEL_ICON[c]} {CHANNEL_LABEL[c] ?? c}
              </Button>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            {[['out', 'We contacted them'], ['in', 'They contacted us']].map(([d, l]) => (
              <Button key={d} size="sm" variant={form.direction === d ? 'primary' : undefined} onClick={() => setForm({ ...form, direction: d })}>{l}</Button>
            ))}
          </div>
          <Field label="What came of it">
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {outcomes.map(([code, o]) => (
                <Button key={code} size="sm" variant={form.outcome === code ? 'primary' : undefined} onClick={() => pickOutcome(code)}
                  style={{ opacity: o.reached ? 1 : 0.85 }}>
                  {o.label}
                </Button>
              ))}
            </div>
          </Field>
          <Field label="What the customer said" hint="Their words, objections or questions: whoever calls next starts from here">
            <Textarea rows={3} value={form.response} onChange={(e) => setForm({ ...form, response: e.target.value })} placeholder="e.g. Wants 10 Mbps but says KES 2,500 is too much; asked about a cheaper plan" />
          </Field>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10 }}>
            <Field label="Customer's mood">
              <Select value={form.sentiment} onChange={(e) => setForm({ ...form, sentiment: e.target.value })}
                options={[{ value: '', label: 'Not noted' }, ...Object.entries(MOOD).map(([value, l]) => ({ value, label: l }))]} />
            </Field>
            {form.channel === 'call' && (
              <Field label="Call length (minutes)">
                <Input type="number" min="0" value={form.durationMin} onChange={(e) => setForm({ ...form, durationMin: e.target.value })} />
              </Field>
            )}
          </div>
          <Field label="Next step" hint="Shows on the Follow-ups list when it is due">
            <div style={{ display: 'grid', gap: 6 }}>
              <Input value={form.nextAction} onChange={(e) => setForm({ ...form, nextAction: e.target.value })} placeholder="e.g. Send the 10 Mbps quote on WhatsApp" />
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                <Input type="datetime-local" value={form.nextAt} onChange={(e) => setForm({ ...form, nextAt: e.target.value })} style={{ maxWidth: 220 }} />
                {[['2h', 'In 2 hours'], ['1d', 'Tomorrow'], ['3d', 'In 3 days'], ['7d', 'Next week']].map(([k, l]) => (
                  <Button key={k} size="sm" onClick={() => setForm({ ...form, nextAt: presetAt(k) })}>{l}</Button>
                ))}
                {form.nextAt && <Button size="sm" onClick={() => setForm({ ...form, nextAt: '' })}>No follow-up</Button>}
              </div>
            </div>
          </Field>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <Button onClick={() => setForm(null)}>Cancel</Button>
            <Button variant="primary" onClick={save} disabled={busy || !form.outcome}>{busy ? 'Saving…' : 'Save contact'}</Button>
          </div>
        </div>
      )}

      {rows === null ? (
        <span style={{ fontSize: 12.5, color: color.muted }}>Loading…</span>
      ) : !rows.length ? (
        <span style={{ fontSize: 12.5, color: color.muted }}>Nobody has contacted this {kind === 'lead' ? 'lead' : 'customer'} yet.</span>
      ) : (
        rows.map((r) => (
          <div key={r.id} style={{ background: color.tileBg, borderRadius: 8, padding: '9px 11px', display: 'grid', gap: 4 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <span style={{ fontSize: 12.5 }}>
                {CHANNEL_ICON[r.channel] ?? '•'} <b>{r.staff_name ?? 'Staff'}</b> {r.direction === 'in' ? 'heard from them by' : 'contacted them by'} {(CHANNEL_LABEL[r.channel] ?? r.channel).toLowerCase()}
                {r.duration_min ? ` · ${r.duration_min} min` : ''}
              </span>
              <span style={{ fontSize: 11, color: color.muted }} title={when(r.at)}>{ago(r.at)}</span>
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              <Badge tone={r.reached ? (CLOSED.has(r.outcome) ? 'default' : 'active') : 'pending'}>{label(r.outcome)}</Badge>
              {r.sentiment && <span style={{ fontSize: 11.5, color: color.muted }}>{MOOD[r.sentiment]}</span>}
            </div>
            {r.response && <span style={{ fontSize: 12.5, whiteSpace: 'pre-wrap' }}>“{r.response}”</span>}
            {r.next_at && (
              <span style={{ fontSize: 11.5, color: new Date(r.next_at) < new Date() ? color.rust : color.muted }}>
                Next: {r.next_action || 'follow up'} · {when(r.next_at)}
              </span>
            )}
          </div>
        ))
      )}
    </div>
  );
}

/** Follow-ups due today or overdue, from the contact log (and leads' own follow-up dates). Mine by default; everyone's with contacts.view_all. */
export function FollowUps({ kind, onOpen }) {
  const store = useStore();
  const canAll = !!store.session?.perms?.['contacts.view_all'] || !!store.session?.is_super_admin;
  const [scope, setScope] = useState('mine');
  const [rows, setRows] = useState(null);
  const [meta, setMeta] = useState(metaCache);
  useEffect(() => { loadMeta().then(setMeta).catch(() => {}); }, []);
  useEffect(() => {
    setRows(null);
    api.followUps(scope).then((r) => setRows(kind ? r.filter((x) => x.kind === kind) : r)).catch(() => setRows([]));
  }, [scope, kind]);
  const overdue = rows?.filter((r) => r.overdue).length ?? 0;
  return (
    <Card
      title={`Follow-ups due${rows ? ` (${rows.length})` : ''}`}
      subtitle={rows?.length ? `${overdue} overdue · today's and late next steps from the contact log` : 'Next steps set when logging a contact show up here when they are due'}
      actions={canAll ? (
        <span style={{ display: 'flex', gap: 6 }}>
          <Button size="sm" variant={scope === 'mine' ? 'primary' : undefined} onClick={() => setScope('mine')}>Mine</Button>
          <Button size="sm" variant={scope === 'all' ? 'primary' : undefined} onClick={() => setScope('all')}>Everyone</Button>
        </span>
      ) : undefined}
    >
      {rows === null ? <span style={{ fontSize: 13, color: color.muted }}>Loading…</span> : !rows.length ? (
        <span style={{ fontSize: 13, color: color.muted }}>Nothing due. 🎉</span>
      ) : (
        <Table
          rowKey={(r) => `${r.kind}:${r.id}`}
          rows={rows}
          onRowClick={onOpen ? (r) => onOpen(r) : undefined}
          columns={[
            { key: 'due', label: 'Due', render: (r) => <span style={{ color: r.overdue ? color.rust : undefined, fontWeight: r.overdue ? 600 : 400 }}>{r.overdue ? `Overdue · ${when(r.due_at)}` : when(r.due_at)}</span> },
            { key: 'title', label: kind === 'ticket' ? 'Ticket' : kind === 'lead' ? 'Lead' : 'Lead / ticket', render: (r) => <span><b>{r.title}</b>{r.phone ? <span style={{ color: color.muted }}> · {r.phone}</span> : null}</span> },
            { key: 'next', label: 'Next step', render: (r) => r.next_action || 'Follow up' },
            { key: 'last', label: 'Last contact', render: (r) => (r.last_at ? `${meta?.outcomes?.[r.last_outcome]?.label ?? r.last_outcome ?? ''} · ${r.last_by ?? ''} · ${ago(r.last_at)}` : 'Not contacted yet') },
            { key: 'tries', label: 'Attempts', render: (r) => r.attempts },
            { key: 'who', label: 'Assigned', render: (r) => r.assignee || '—' },
          ]}
        />
      )}
    </Card>
  );
}

/** Who contacted whom over the last N days: contacts, how many reached, good outcomes, and how fast new leads get their first call. */
export function ContactReport() {
  const store = useStore();
  const can = !!store.session?.perms?.['contacts.view_all'] || !!store.session?.is_super_admin;
  const [days, setDays] = useState(30);
  const [rep, setRep] = useState(null);
  useEffect(() => { if (can) { setRep(null); api.contactReport(days).then(setRep).catch(() => setRep({ staff: [], outcomes: [] })); } }, [days, can]);
  if (!can) return null;
  return (
    <Card
      title="Team contact report"
      subtitle={rep ? `${rep.never_contacted ?? 0} new lead(s) never contacted${rep.avg_hours_to_first_contact != null ? ` · first contact takes ${rep.avg_hours_to_first_contact}h on average` : ''}` : 'Loading…'}
      actions={<Select value={String(days)} onChange={(e) => setDays(Number(e.target.value))} style={{ width: 130 }}
        options={[{ value: '7', label: 'Last 7 days' }, { value: '30', label: 'Last 30 days' }, { value: '90', label: 'Last 90 days' }]} />}
    >
      {!rep ? null : !rep.staff.length ? <span style={{ fontSize: 13, color: color.muted }}>No contacts logged in this period.</span> : (
        <div style={{ display: 'grid', gap: 12 }}>
          <Table
            rowKey={(r) => r.staff}
            rows={rep.staff}
            columns={[
              { key: 'staff', label: 'Staff', render: (r) => <b>{r.staff}</b> },
              { key: 'contacts', label: 'Contacts', render: (r) => r.contacts },
              { key: 'reached', label: 'Reached', render: (r) => `${r.reached} (${r.contacts ? Math.round((r.reached / r.contacts) * 100) : 0}%)` },
              { key: 'leads', label: 'Leads', render: (r) => r.leads },
              { key: 'tickets', label: 'Tickets', render: (r) => r.tickets },
              { key: 'positive', label: 'Wants install / paid', render: (r) => r.positive },
              { key: 'fixed', label: 'Fixes confirmed', render: (r) => r.fixed },
            ]}
          />
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {rep.outcomes.map((o) => <Badge key={o.outcome} tone="default">{o.label}: {o.n}</Badge>)}
          </div>
        </div>
      )}
    </Card>
  );
}
