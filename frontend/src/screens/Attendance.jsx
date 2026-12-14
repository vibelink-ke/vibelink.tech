import React, { useEffect, useState } from 'react';
import { color, font } from '../theme/tokens';
import { useStore } from '../state/store';
import { api } from '../api/client';
import { Badge, Button, Card, Drawer, Field, Input, Select, Table } from '../ui/primitives';

/**
 * The attendance register (HR → Attendance): who clocked in when, who was late, hours and extra hours, and the start
 * times lateness is measured against. A technician's field-app shift and an office clock-in are the same record.
 */
const hm = (min) => { const m = Math.max(0, Math.round(Number(min) || 0)); return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`; };
const time = (iso) => (iso ? new Date(iso).toLocaleTimeString('en-KE', { hour: '2-digit', minute: '2-digit' }) : '—');
const dayLabel = (d) => new Date(`${d}T12:00:00`).toLocaleDateString('en-KE', { weekday: 'short', day: 'numeric', month: 'short' });
const short = (d) => new Date(`${String(d).slice(0, 10)}T12:00:00`).toLocaleDateString('en-KE', { day: 'numeric', month: 'short', year: '2-digit' });
const toLocalInput = (iso) => { if (!iso) return ''; const d = new Date(iso); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; };

export default function Attendance() {
  const store = useStore();
  const canManage = !!(store.session?.perms?.['attendance.manage'] || store.session?.superAdmin);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [person, setPerson] = useState(null);     // a staff row whose records are open
  const [fix, setFix] = useState(null);           // a record being corrected
  const [settings, setSettings] = useState(null); // the start-times form
  const [busy, setBusy] = useState(false);

  const load = async (f = from, t = to) => {
    setError(null);
    try {
      const out = await api.attendanceReport({ from: f, to: t });
      setData(out);
      if (!f) setFrom(out.from);
      if (!t) setTo(out.to);
    } catch (e) { setError(e.message); }
  };
  useEffect(() => { load(); }, []);   // eslint-disable-line react-hooks/exhaustive-deps

  const saveFix = async () => {
    setBusy(true);
    try {
      await api.attendanceEdit(fix.id, {
        startedAt: fix.start ? new Date(fix.start).toISOString() : null,
        endedAt: fix.end ? new Date(fix.end).toISOString() : null,
        note: fix.note,
      });
      store.toast('Record corrected');
      setFix(null);
      await load();
    } catch (e) { store.toast(e.message); } finally { setBusy(false); }
  };
  const saveSettings = async () => {
    setBusy(true);
    try {
      await api.saveAttendanceSettings(settings);
      store.toast('Start times saved');
      setSettings(null);
      await load();
    } catch (e) { store.toast(e.message); } finally { setBusy(false); }
  };

  const s = data?.settings;
  const records = person ? (data?.records ?? []).filter((r) => r.staff_id === person.staffId) : [];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <Card
        title="Attendance"
        subtitle={s ? `Office starts ${s.officeStart} (Saturday ${s.officeSaturdayStart}), field team ${s.fieldStart}; late after ${s.graceMinutes} min; a working day is ${s.dayHours} h. ${data.workingDays} working days in this range (Monday–Saturday, up to today).` : 'Loading…'}
        actions={canManage && s ? <Button size="sm" onClick={() => setSettings({ ...s })}>Start times</Button> : null}
      >
        <div style={{ display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap', marginBottom: 12 }}>
          <Field label="From"><Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
          <Field label="To"><Input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></Field>
          <Button onClick={() => load(from, to)}>Show</Button>
        </div>
        {error && <div style={{ color: color.rust, fontSize: 13 }}>{error}</div>}
        {data && (() => {
          const tiles = [
            ['Clocked in now', data.summary.filter((r) => r.onNow).length, color.ink],
            ['On leave today', data.summary.filter((r) => r.onLeaveUntil).length, color.amberInk],
            ['Suspended', data.summary.filter((r) => r.employmentStatus === 'suspended').length, color.rust],
            ['Contracts ending in 30 days', data.summary.filter((r) => r.contractDaysLeft !== null && r.contractDaysLeft !== undefined && r.contractDaysLeft >= 0 && r.contractDaysLeft <= 30).length, color.amberInk],
            ['Leave waiting for approval', data.summary.reduce((n, r) => n + (r.leaveWaiting ?? 0), 0), color.ink],
          ];
          return (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, marginBottom: 12 }}>
              {tiles.map(([k, v, c]) => (
                <div key={k} style={{ border: `1px solid ${color.line}`, borderRadius: 10, padding: '10px 12px' }}>
                  <div style={{ fontSize: 11.5, color: color.muted }}>{k}</div>
                  <div style={{ fontSize: 22, fontWeight: 700, fontFamily: font.mono, color: v ? c : color.muted }}>{v}</div>
                </div>
              ))}
            </div>
          );
        })()}
        {data && (
          <Table
            rowKey={(r) => r.staffId}
            onRowClick={(r) => setPerson(r)}
            rows={data.summary}
            empty="No staff yet"
            columns={[
              { key: 'name', label: 'Name', render: (r) => <span style={{ fontWeight: 600 }}>{r.name}</span> },
              { key: 'role', label: 'Role', render: (r) => <span style={{ textTransform: 'capitalize' }}>{r.role}</span> },
              {
                key: 'status', label: 'Status',
                render: (r) => (r.employmentStatus === 'suspended' ? <Badge tone="suspended">Suspended</Badge>
                  : r.employmentStatus === 'terminated' ? <Badge tone="default">Terminated</Badge>
                    : r.onLeaveUntil ? <Badge tone="pending">On leave to {short(r.onLeaveUntil)}</Badge>
                      : r.contractDaysLeft !== null && r.contractDaysLeft !== undefined && r.contractDaysLeft < 0 ? <Badge tone="suspended">Contract ended</Badge>
                        : <span style={{ fontSize: 12, color: color.muted, whiteSpace: 'nowrap' }}>Active{r.nextLeave ? ` · leave ${short(r.nextLeave)}` : ''}{r.leaveWaiting ? ` · ${r.leaveWaiting} waiting` : ''}</span>),
              },
              {
                key: 'contract', label: 'Contract ends', align: 'right',
                render: (r) => (r.contractEndsAt ? (
                  <span style={{ whiteSpace: 'nowrap', fontFamily: font.mono, fontSize: 12.5, color: r.contractDaysLeft < 0 ? color.rust : r.contractDaysLeft <= 7 ? color.rust : r.contractDaysLeft <= 30 ? color.amberInk : color.ink, fontWeight: r.contractDaysLeft <= 7 ? 700 : 400 }}>
                    {short(r.contractEndsAt)} · {r.contractDaysLeft < 0 ? 'ended' : r.contractDaysLeft === 0 ? 'today' : `${r.contractDaysLeft}d`}
                  </span>
                ) : <span style={{ fontSize: 12, color: color.muted }}>Open-ended</span>),
              },
              { key: 'now', label: 'Now', render: (r) => (r.onNow ? <Badge tone="active">Clocked in</Badge> : r.onLeave ? <Badge tone="pending">On leave</Badge> : <span style={{ color: color.muted, fontSize: 12 }}>Off</span>) },
              { key: 'days', label: 'Days in', align: 'right', render: (r) => <span style={{ fontFamily: font.mono }}>{r.daysPresent}</span> },
              { key: 'leave', label: 'Leave', align: 'right', render: (r) => <span style={{ fontFamily: font.mono, color: r.leaveDays ? color.ink : color.muted }}>{r.leaveDays ?? 0}</span> },
              { key: 'missed', label: 'Days not in', align: 'right', render: (r) => <span style={{ fontFamily: font.mono, color: r.daysMissed ? color.amberInk : color.muted }}>{r.daysMissed}</span> },
              {
                key: 'late', label: 'Late', align: 'right',
                render: (r) => (
                  <span style={{ fontFamily: font.mono, color: r.warn ? color.rust : r.lates ? color.amberInk : color.muted, fontWeight: r.warn ? 700 : 400, whiteSpace: 'nowrap' }}>
                    {r.lates}{r.lates ? ` · ${hm(r.lateMinutes)}` : ''}
                  </span>
                ),
              },
              { key: 'hours', label: 'Hours', align: 'right', render: (r) => <span style={{ fontFamily: font.mono, whiteSpace: 'nowrap' }}>{hm(r.minutes)}</span> },
              { key: 'extra', label: 'Beyond a day', align: 'right', render: (r) => <span style={{ fontFamily: font.mono, color: r.overtimeMinutes ? color.ink : color.muted }}>{hm(r.overtimeMinutes)}</span> },
              { key: 'flags', label: '', render: (r) => (
                <span style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                  {r.warn && <Badge tone="suspended">Warning due</Badge>}
                  {r.autoClosed > 0 && <Badge tone="pending">{r.autoClosed}× no clock-out</Badge>}
                </span>
              ) },
            ]}
          />
        )}
        <div style={{ fontSize: 12, color: color.muted, marginTop: 10, lineHeight: 1.5 }}>
          Staff policy: {s?.lateWarnAfter ?? 3} unexplained late arrivals in a month earn a written warning. "Beyond a day" is time worked past {s?.dayHours ?? 9} hours in a day; overtime is only paid when a supervisor asked for it.
          Days on approved leave are not counted as days not in. A clock-in nobody closed is closed after the working day and shows as "not clocked out" until corrected.
        </div>
      </Card>

      <Drawer open={!!person} title={person?.name ?? ''} subtitle={person ? `${data?.from} to ${data?.to}` : ''} onClose={() => setPerson(null)}>
        {person && (
          <Table
            rowKey={(r) => r.id}
            rows={records}
            empty="No clock-ins in this range"
            columns={[
              { key: 'day', label: 'Day', render: (r) => dayLabel(r.day) },
              { key: 'in', label: 'In', render: (r) => <span style={{ fontFamily: font.mono }}>{time(r.started_at)}</span> },
              { key: 'out', label: 'Out', render: (r) => <span style={{ fontFamily: font.mono }}>{r.ended_at ? time(r.ended_at) : 'still in'}</span> },
              { key: 'h', label: 'Hours', align: 'right', render: (r) => <span style={{ fontFamily: font.mono }}>{hm(r.minutes)}</span> },
              { key: 'where', label: 'Where', render: (r) => (r.kind === 'field' ? 'Field app' : 'Office') },
              { key: 'late', label: 'Late', render: (r) => (r.late_minutes > 0 ? <Badge tone="pending">{hm(r.late_minutes)}</Badge> : '') },
              { key: 'note', label: 'Note', render: (r) => <span style={{ fontSize: 12, color: color.muted }}>{[r.closed_by === 'auto' ? 'Not clocked out (closed automatically)' : r.closed_by?.startsWith('corrected') ? r.closed_by : null, r.note].filter(Boolean).join(' · ')}</span> },
              ...(canManage ? [{ key: 'act', label: '', align: 'right', render: (r) => <Button size="sm" onClick={(e) => { e.stopPropagation(); setFix({ id: r.id, start: toLocalInput(r.started_at), end: toLocalInput(r.ended_at), note: r.note ?? '' }); }}>Correct</Button> }] : []),
            ]}
          />
        )}
      </Drawer>

      <Drawer
        open={!!fix}
        title="Correct a record"
        subtitle="For a forgotten clock-out or a wrong time. The record keeps a note that it was corrected, and by whom."
        onClose={() => setFix(null)}
        width={460}
        actions={[{ label: busy ? 'Saving…' : 'Save', tone: 'primary', onClick: saveFix, disabled: busy }]}
      >
        {fix && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <Field label="Clocked in"><Input type="datetime-local" value={fix.start} onChange={(e) => setFix((f) => ({ ...f, start: e.target.value }))} /></Field>
            <Field label="Clocked out" hint="Empty = still clocked in"><Input type="datetime-local" value={fix.end} onChange={(e) => setFix((f) => ({ ...f, end: e.target.value }))} /></Field>
            <Field label="Reason"><Input value={fix.note} onChange={(e) => setFix((f) => ({ ...f, note: e.target.value }))} placeholder="e.g. forgot to clock out, left at 17:10" /></Field>
          </div>
        )}
      </Drawer>

      <Drawer
        open={!!settings}
        title="Start times"
        subtitle="Lateness is measured against these. Sundays are not working days."
        onClose={() => setSettings(null)}
        width={460}
        actions={[{ label: busy ? 'Saving…' : 'Save', tone: 'primary', onClick: saveSettings, disabled: busy }]}
      >
        {settings && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <Field label="Office, Monday–Friday"><Input type="time" value={settings.officeStart} onChange={(e) => setSettings((x) => ({ ...x, officeStart: e.target.value }))} /></Field>
            <Field label="Office, Saturday"><Input type="time" value={settings.officeSaturdayStart} onChange={(e) => setSettings((x) => ({ ...x, officeSaturdayStart: e.target.value }))} /></Field>
            <Field label="Technicians, Monday–Saturday"><Input type="time" value={settings.fieldStart} onChange={(e) => setSettings((x) => ({ ...x, fieldStart: e.target.value }))} /></Field>
            <Field label="Late after (minutes)"><Input type="number" min="0" max="120" value={settings.graceMinutes} onChange={(e) => setSettings((x) => ({ ...x, graceMinutes: e.target.value }))} /></Field>
            <Field label="Working day (hours)"><Input type="number" min="1" max="16" value={settings.dayHours} onChange={(e) => setSettings((x) => ({ ...x, dayHours: e.target.value }))} /></Field>
            <Field label="Warning after (lates a month)"><Input type="number" min="1" max="31" value={settings.lateWarnAfter} onChange={(e) => setSettings((x) => ({ ...x, lateWarnAfter: e.target.value }))} /></Field>
            <Field label="Tell the managers when someone clocks in or out" span={2}>
              <Select
                value={settings.notifyClock}
                onChange={(e) => setSettings((x) => ({ ...x, notifyClock: e.target.value }))}
                options={[
                  { value: 'sms', label: 'Notification and an SMS to the alert phone (or the owner)' },
                  { value: 'push', label: 'Notification only (no SMS cost)' },
                  { value: 'off', label: 'Do not tell them' },
                ]}
              />
            </Field>
            <Field label="Default contract and badge end for new staff (owners and managers excepted)" span={2}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <Input type="date" value={settings.defaultContractEnd ?? ''} onChange={(e) => setSettings((x) => ({ ...x, defaultContractEnd: e.target.value }))} style={{ maxWidth: 180 }} />
                <Button
                  size="sm"
                  disabled={!settings.defaultContractEnd}
                  onClick={async () => {
                    if (!window.confirm(`Set the contract and badge end of every current staff member (not owners or managers) to ${settings.defaultContractEnd}? After that day they cannot sign in until HR extends it.`)) return;
                    try { const out = await api.applyContractEnd(settings.defaultContractEnd); store.toast(`Set for ${out.updated} staff`); await load(); } catch (e) { store.toast(e.message); }
                  }}
                >
                  Apply to current staff
                </Button>
              </div>
            </Field>
            <label style={{ gridColumn: '1 / -1', display: 'flex', gap: 8, fontSize: 13, alignItems: 'flex-start', cursor: 'pointer' }}>
              <input type="checkbox" checked={settings.requireClockIn} onChange={(e) => setSettings((x) => ({ ...x, requireClockIn: e.target.checked }))} style={{ marginTop: 3 }} />
              <span>Everyone must clock in before working. Until they do, they see a Clock in screen and cannot change anything (the owner is never held to this).</span>
            </label>
          </div>
        )}
      </Drawer>
    </div>
  );
}
