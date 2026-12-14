import React, { useEffect, useState } from 'react';
import { color, font } from '../theme/tokens';
import { useStore } from '../state/store';
import { api } from '../api/client';
import { Badge, Button, Card, Drawer, Field, Input, Screen, Select, Table, Tabs } from '../ui/primitives';

/**
 * Leave (Staff → Leave): ask for leave, see the balance, and (leave.approve) approve or decline the team's requests.
 * The rules are the staff policy's: 21 days a year, 7 days' notice for annual leave, someone named to cover.
 */
const TONE = { pending: 'pending', approved: 'active', declined: 'suspended', cancelled: 'default' };
const LABEL = { annual: 'Annual', sick: 'Sick', maternity: 'Maternity', paternity: 'Paternity', pre_adoptive: 'Pre-adoptive', compassionate: 'Compassionate', unpaid: 'Unpaid' };
const d = (v) => (v ? new Date(`${String(v).slice(0, 10)}T12:00:00`).toLocaleDateString('en-KE', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) : '');
/** "17–20 Dec 2026", "30 Dec 2026 – 2 Jan 2027", or one day. */
const range = (r) => {
  const a = new Date(`${String(r.start_date).slice(0, 10)}T12:00:00`); const b = new Date(`${String(r.end_date).slice(0, 10)}T12:00:00`);
  const full = (x) => x.toLocaleDateString('en-KE', { day: 'numeric', month: 'short', year: 'numeric' });
  if (+a === +b) return full(a);
  if (a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth()) return `${a.getDate()}–${full(b)}`;
  return `${full(a)} – ${full(b)}`;
};
const today = () => { const x = new Date(); x.setMinutes(x.getMinutes() - x.getTimezoneOffset()); return x.toISOString().slice(0, 10); };

function Mine() {
  const store = useStore();
  const [data, setData] = useState(null);
  const [people, setPeople] = useState([]);
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = () => api.leaveMine().then(setData).catch((e) => store.toast(e.message));
  useEffect(() => { load(); api.leaveColleagues().then(setPeople).catch(() => {}); }, []);   // eslint-disable-line react-hooks/exhaustive-deps

  const send = async () => {
    setBusy(true);
    try {
      const out = await api.requestLeave(form);
      store.toast(`Asked for ${out.days} working day${out.days === 1 ? '' : 's'}${out.shortNotice ? ' (short notice)' : ''} — waiting for approval`);
      setForm(null);
      await load();
    } catch (e) { store.toast(e.message); } finally { setBusy(false); }
  };
  const cancel = async (r) => {
    if (!window.confirm('Cancel this leave request?')) return;
    try { await api.cancelLeave(r.id); store.toast('Cancelled'); await load(); } catch (e) { store.toast(e.message); }
  };

  if (data?.none) return <Card title="Leave">Leave is for staff logins.</Card>;
  const b = data?.balance;
  const notice = form?.type === 'annual' && form.start && (new Date(form.start) - new Date(today())) / 864e5 < 7;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <Card
        title="My leave"
        subtitle={b ? `Annual leave builds up at 1.75 days a month worked (21 a year), counted from ${d(b.since)}.` : 'Loading…'}
        actions={<Button variant="primary" onClick={() => setForm({ type: 'annual', start: '', end: '', reason: '', coverStaffId: '', hasCertificate: false })}>Ask for leave</Button>}
      >
        {b && (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 10 }}>
            {[['Annual days left', b.left, b.left < 0 ? color.rust : color.ink], ['Earned so far', b.earned], ['Taken', b.taken], ['Waiting for approval', b.pending], ['Sick days, last 12 months', b.sickLast12Months]].map(([k, v, c]) => (
              <div key={k} style={{ border: `1px solid ${color.line}`, borderRadius: 10, padding: '10px 12px' }}>
                <div style={{ fontSize: 11.5, color: color.muted }}>{k}</div>
                <div style={{ fontSize: 22, fontWeight: 700, fontFamily: font.mono, color: c ?? color.ink }}>{v}</div>
              </div>
            ))}
          </div>
        )}
      </Card>
      <Card title="My requests">
        <Table
          rowKey={(r) => r.id}
          rows={data?.requests ?? []}
          empty="No leave asked for yet"
          columns={[
            { key: 'type', label: 'Kind', render: (r) => LABEL[r.type] ?? r.type },
            { key: 'when', label: 'When', render: (r) => <span style={{ whiteSpace: 'nowrap' }}>{range(r)}</span> },
            { key: 'days', label: 'Days', align: 'right', render: (r) => <span style={{ fontFamily: font.mono }}>{Number(r.days)}</span> },
            { key: 'cover', label: 'Cover', render: (r) => r.cover_name ?? '—' },
            { key: 'status', label: 'Status', render: (r) => <Badge tone={TONE[r.status]}>{r.status}</Badge> },
            { key: 'note', label: 'Note', render: (r) => <span style={{ fontSize: 12, color: color.muted }}>{[r.decision_note, r.decided_by_name ? `by ${r.decided_by_name}` : null].filter(Boolean).join(' · ')}</span> },
            { key: 'act', label: '', align: 'right', render: (r) => ((r.status === 'pending' || (r.status === 'approved' && String(r.start_date).slice(0, 10) > today())) ? <Button size="sm" onClick={() => cancel(r)}>Cancel</Button> : null) },
          ]}
        />
      </Card>

      <Drawer
        open={!!form}
        title="Ask for leave"
        subtitle="Your manager approves it in the app. Annual leave needs 7 days' notice and someone named to cover your work."
        onClose={() => setForm(null)}
        width={480}
        actions={[{ label: busy ? 'Sending…' : 'Send request', tone: 'primary', onClick: send, disabled: busy }]}
      >
        {form && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <Field label="Kind of leave">
              <Select
                value={form.type}
                onChange={(e) => setForm((f) => ({ ...f, type: e.target.value }))}
                options={[
                  { value: 'annual', label: 'Annual leave' }, { value: 'sick', label: 'Sick leave (with a medical certificate)' },
                  { value: 'compassionate', label: 'Compassionate (up to 3 days)' }, { value: 'maternity', label: 'Maternity (3 months)' },
                  { value: 'paternity', label: 'Paternity (2 weeks)' }, { value: 'pre_adoptive', label: 'Pre-adoptive (1 month)' }, { value: 'unpaid', label: 'Unpaid leave' },
                ]}
              />
            </Field>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <Field label="First day"><Input type="date" value={form.start} onChange={(e) => setForm((f) => ({ ...f, start: e.target.value, end: f.end && f.end >= e.target.value ? f.end : e.target.value }))} /></Field>
              <Field label="Last day"><Input type="date" min={form.start} value={form.end} onChange={(e) => setForm((f) => ({ ...f, end: e.target.value }))} /></Field>
            </div>
            <Field label="Who covers your work" hint={['annual', 'unpaid'].includes(form.type) ? 'Required for this kind of leave' : 'If someone does'}>
              <Select value={form.coverStaffId} onChange={(e) => setForm((f) => ({ ...f, coverStaffId: e.target.value }))} options={[{ value: '', label: 'Choose…' }, ...people.map((p) => ({ value: p.id, label: `${p.name} (${p.role})` }))]} />
            </Field>
            <Field label={notice ? 'Reason (needed: less than 7 days\' notice)' : 'Reason or note'}>
              <Input value={form.reason} onChange={(e) => setForm((f) => ({ ...f, reason: e.target.value }))} placeholder={notice ? 'Why it cannot wait 7 days' : 'Optional'} />
            </Field>
            {form.type === 'sick' && (
              <label style={{ display: 'flex', gap: 8, fontSize: 13, alignItems: 'center' }}>
                <input type="checkbox" checked={form.hasCertificate} onChange={(e) => setForm((f) => ({ ...f, hasCertificate: e.target.checked }))} />
                I have a medical certificate and will hand it to the office (needed for paid sick leave)
              </label>
            )}
            {notice && <div style={{ fontSize: 12.5, color: color.amberInk }}>This is less than 7 days away, so it goes to your manager marked as short notice.</div>}
          </div>
        )}
      </Drawer>
    </div>
  );
}

function Team() {
  const store = useStore();
  const [rows, setRows] = useState(null);
  const load = () => api.leaveAll().then(setRows).catch((e) => store.toast(e.message));
  useEffect(() => { load(); }, []);   // eslint-disable-line react-hooks/exhaustive-deps
  const decide = async (r, ok) => {
    const note = ok ? (window.prompt('Note for the person (optional)') ?? '') : window.prompt('Reason for declining (they will see it)');
    if (!ok && !note) return;
    try { await api.decideLeave(r.id, { approve: ok, note }); store.toast(ok ? 'Approved' : 'Declined'); await load(); } catch (e) { store.toast(e.message); }
  };
  return (
    <Card title="Team leave" subtitle="Waiting requests first, then the last 60 days and everything ahead.">
      <Table
        rowKey={(r) => r.id}
        rows={rows ?? []}
        empty={rows ? 'No leave requests' : 'Loading…'}
        columns={[
          { key: 'who', label: 'Who', render: (r) => <span style={{ fontWeight: 600 }}>{r.staff_name}</span> },
          { key: 'type', label: 'Kind', render: (r) => LABEL[r.type] ?? r.type },
          { key: 'when', label: 'When', render: (r) => <span style={{ whiteSpace: 'nowrap' }}>{range(r)}</span> },
          { key: 'days', label: 'Days', align: 'right', render: (r) => <span style={{ fontFamily: font.mono }}>{Number(r.days)}</span> },
          { key: 'cover', label: 'Cover', render: (r) => r.cover_name ?? '—' },
          {
            key: 'check', label: 'Check',
            render: (r) => (
              <div style={{ fontSize: 12, lineHeight: 1.45, minWidth: 220 }}>
                {r.short_notice && <div style={{ color: color.amberInk }}>Short notice{r.reason ? `: ${r.reason}` : ''}</div>}
                {!r.short_notice && r.reason && <div style={{ color: color.muted }}>{r.reason}</div>}
                {r.type === 'sick' && <div style={{ color: r.has_certificate ? color.muted : color.amberInk }}>{r.has_certificate ? 'Has a medical certificate' : 'No medical certificate yet'}</div>}
                {r.balance && <div style={{ color: color.muted }}>{r.balance.left} annual days left before this</div>}
                {(r.clashes ?? []).map((c) => <div key={c} style={{ color: color.rust }}>{c}</div>)}
              </div>
            ),
          },
          { key: 'status', label: 'Status', render: (r) => <Badge tone={TONE[r.status]}>{r.status}</Badge> },
          {
            key: 'act', label: '', align: 'right',
            render: (r) => (r.status === 'pending' ? (
              <span style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                <Button size="sm" variant="primary" onClick={() => decide(r, true)}>Approve</Button>
                <Button size="sm" onClick={() => decide(r, false)}>Decline</Button>
              </span>
            ) : <span style={{ fontSize: 12, color: color.muted }}>{r.decided_by_name ?? ''}</span>),
          },
        ]}
      />
    </Card>
  );
}

/** My leave and (leave.approve) the team's requests: the Leave tab of Staff → Attendance. */
export function LeaveBody() {
  const store = useStore();
  const canApprove = !!(store.session?.perms?.['leave.approve'] || store.session?.superAdmin);
  const [tab, setTab] = useState('mine');
  return (
    <>
      {canApprove && <Tabs tabs={[{ id: 'mine', label: 'My leave' }, { id: 'team', label: 'Team requests' }]} value={tab} onChange={setTab} />}
      {canApprove && tab === 'team' ? <Team /> : <Mine />}
    </>
  );
}

export default function Leave() {
  return (
    <Screen title="Leave" subtitle="Ask for leave and see your balance. Managers approve the team's requests here.">
      <LeaveBody />
    </Screen>
  );
}
