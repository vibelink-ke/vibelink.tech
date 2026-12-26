import React, { useEffect, useState } from 'react';
import { color, font } from '../theme/tokens';
import { useStore } from '../state/store';
import { api } from '../api/client';
import { Badge, Button, Card, Field, Select, Table, Textarea, Toggle } from '../ui/primitives';

const dayLabel = (d) => new Date(`${d}T12:00:00`).toLocaleDateString('en-KE', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });

/**
 * Messaging → Holiday greetings. The holidays of this ISP's country come with a greeting already written; when it is
 * switched on, each one goes to customers by SMS on the day, at the chosen hour. Every text can be changed, and any
 * holiday switched off.
 */
export default function HolidayGreetings() {
  const store = useStore();
  const [d, setD] = useState(null);
  const [cfg, setCfg] = useState(null);
  const [editing, setEditing] = useState(null);   // holiday id
  const [busy, setBusy] = useState(false);

  const load = () => api.holidayGreetings().then((r) => { setD(r); setCfg(r.settings); }).catch((e) => store.toast(e.message));
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);
  if (!d || !cfg) return <Card><span style={{ color: color.muted, fontSize: 13 }}>Loading…</span></Card>;

  const save = async (next = cfg) => {
    setBusy(true);
    try {
      const r = await api.saveHolidayGreetings(next);
      setD(r); setCfg(r.settings); setEditing(null);
      store.toast('Holiday greetings saved');
    } catch (e) {
      store.toast(`Could not save: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };
  const textOf = (h) => cfg.texts?.[h.id] ?? h.defaultText;
  const reach = (cfg.audience === 'all' ? d.counts.all : d.counts.active) + (cfg.hotspot ? d.counts.hotspot : 0);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <Card
        title="Holiday greetings"
        subtitle={`Send your customers a greeting by SMS on each public holiday in ${d.countryName}. The messages are written for you; change any of them below.`}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <Toggle
            checked={!!cfg.enabled}
            onChange={(v) => setCfg((c) => ({ ...c, enabled: v }))}
            label="Send holiday greetings automatically"
            detail={cfg.enabled ? `About ${reach.toLocaleString()} message(s) per holiday, from your SMS credit` : 'Off: nothing is sent'}
          />
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
            <Field label="Send to">
              <Select value={cfg.audience} onChange={(e) => setCfg((c) => ({ ...c, audience: e.target.value }))}
                options={[
                  { value: 'active', label: `Active customers (${d.counts.active.toLocaleString()})` },
                  { value: 'all', label: `All customers (${d.counts.all.toLocaleString()})` },
                ]} />
            </Field>
            <Field label="Time of day">
              <Select value={String(cfg.hour)} onChange={(e) => setCfg((c) => ({ ...c, hour: Number(e.target.value) }))}
                options={[6, 7, 8, 9, 10, 11, 12, 14, 16, 18].map((h) => ({ value: String(h), label: `${String(h).padStart(2, '0')}:00` }))} />
            </Field>
          </div>
          <Toggle
            checked={!!cfg.hotspot}
            onChange={(v) => setCfg((c) => ({ ...c, hotspot: v }))}
            label={`Also hotspot buyers of the last 60 days (${d.counts.hotspot.toLocaleString()})`}
            detail="Each phone number gets one message, however many accounts or vouchers it has"
          />
          <Toggle
            checked={cfg.pages !== false}
            onChange={(v) => setCfg((c) => ({ ...c, pages: v }))}
            label="Decorate your hotspot page and customer portal on holidays"
            detail={cfg.pages !== false
              ? 'Visitors see a garland of flowers and a greeting from you across the top of the page, all day. No SMS credit used'
              : 'Off: the pages look as usual'}
          />
          {cfg.pages !== false && d.upcoming[0] && (
            <span style={{ fontSize: 12.5, color: color.neutralInk }}>
              See how it looks for {d.upcoming[0].name}:{' '}
              <a href={`/hotspot/login?holiday=${d.upcoming[0].id}`} target="_blank" rel="noreferrer" style={{ color: color.green, fontWeight: 600 }}>hotspot page</a>
              {' · '}
              <a href={`/customer?holiday=${d.upcoming[0].id}`} target="_blank" rel="noreferrer" style={{ color: color.green, fontWeight: 600 }}>customer portal</a>
            </span>
          )}
          {d.platform && (
            <span style={{ fontSize: 12.5, color: color.neutralInk }}>
              Greetings to the ISPs using the platform are set in the admin console, under <a href="/admin/holidays" style={{ color: color.green, fontWeight: 600 }}>Holiday greetings</a>.
            </span>
          )}
          <div>
            <Button variant="primary" onClick={() => save()} disabled={busy}>{busy ? 'Saving…' : 'Save'}</Button>
          </div>
        </div>
      </Card>

      <Card title="Coming up" subtitle="The next public holidays and what each customer will receive. {first_name} and {company} are filled in per customer.">
        <Table
          toolbar="never"
          rowKey={(h) => `${h.id}-${h.date}`}
          rows={d.upcoming}
          empty="No holidays in the next year"
          columns={[
            { key: 'date', label: 'Date', render: (h) => <span style={{ whiteSpace: 'nowrap' }}>{dayLabel(h.date)}{h.approximate ? <span style={{ color: color.muted }} title="Depends on the moon sighting"> ±1 day</span> : null}</span> },
            { key: 'name', label: 'Holiday', render: (h) => <strong>{h.name}</strong> },
            {
              key: 'text', label: 'Message', render: (h) => (editing === h.id ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 280 }}>
                  <Textarea rows={3} value={textOf(h)} onChange={(e) => setCfg((c) => ({ ...c, texts: { ...c.texts, [h.id]: e.target.value } }))} />
                  <div style={{ display: 'flex', gap: 6 }}>
                    <Button size="sm" variant="primary" onClick={() => save()} disabled={busy}>Save</Button>
                    <Button size="sm" onClick={() => { setCfg((c) => { const t = { ...c.texts }; delete t[h.id]; return { ...c, texts: t }; }); }}>Use the written one</Button>
                    <Button size="sm" onClick={() => { setEditing(null); setCfg(d.settings); }}>Cancel</Button>
                  </div>
                </div>
              ) : (
                <span style={{ fontSize: 12.5, color: cfg.skip.includes(h.id) ? color.muted : color.ink, textDecoration: cfg.skip.includes(h.id) ? 'line-through' : 'none' }}>
                  {textOf(h)} <span style={{ color: color.muted, fontFamily: font.mono, fontSize: 11 }}>({Math.max(1, Math.ceil(textOf(h).length / 150))} SMS)</span>
                </span>
              )),
            },
            {
              key: 'act', label: '', align: 'right', render: (h) => (
                <span style={{ display: 'inline-flex', gap: 10, whiteSpace: 'nowrap', fontSize: 12.5, fontWeight: 600 }}>
                  {h.sent != null ? <Badge tone="active">sent to {h.sent}</Badge> : null}
                  <span style={{ cursor: 'pointer', color: color.green }} onClick={() => setEditing(h.id)}>Edit</span>
                  <span style={{ cursor: 'pointer', color: '#4a524c' }}
                    onClick={() => save({ ...cfg, skip: cfg.skip.includes(h.id) ? cfg.skip.filter((x) => x !== h.id) : [...cfg.skip, h.id] })}>
                    {cfg.skip.includes(h.id) ? 'Turn on' : 'Skip'}
                  </span>
                </span>
              ),
            },
          ]}
        />
      </Card>

      {d.log.length > 0 && (
        <Card title="Sent">
          <Table
            toolbar="never"
            rowKey={(l) => l.id}
            rows={d.log}
            columns={[
              { key: 'at', label: 'When', render: (l) => new Date(l.at).toLocaleString('en-KE') },
              { key: 'name', label: 'Holiday', render: (l) => l.holiday_name ?? l.holiday_id },
              { key: 'sent', label: 'Messages', align: 'right', render: (l) => l.sent },
            ]}
          />
        </Card>
      )}
    </div>
  );
}
