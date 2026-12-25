import React, { useEffect, useState } from 'react';
import { color, font } from '../theme/tokens';
import { useStore } from '../state/store';
import { api } from '../api/client';
import { Badge, Button, Card, Field, Table, Textarea, Toggle } from '../ui/primitives';
import HolidayBanner from '../app/HolidayBanner';

const dayLabel = (d) => new Date(`${d}T12:00:00`).toLocaleDateString('en-KE', { day: 'numeric', month: 'short', year: 'numeric' });

/**
 * Admin console → Holiday greetings. The platform greets the ISPs that use it on each public holiday of their own
 * country: their owner gets an email, and everyone on their dashboard sees a floating, holiday-themed card.
 */
export default function PlatformHolidays() {
  const store = useStore();
  const [d, setD] = useState(null);
  const [enabled, setEnabled] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(null);

  const take = (r) => { setD(r); setEnabled(r.enabled); setText(r.ispText); };
  useEffect(() => { api.platformHolidays().then(take).catch((e) => store.toast(e.message)); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);
  if (!d) return <Card><span style={{ color: color.muted, fontSize: 13 }}>Loading…</span></Card>;

  const save = async () => {
    setBusy(true);
    try {
      take(await api.savePlatformHolidays({ enabled, ispText: text }));
      store.toast(enabled ? 'Holiday greetings to ISPs are on' : 'Holiday greetings to ISPs are off');
    } catch (e) {
      store.toast(`Could not save: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };
  const showPreview = () => {
    const wish = d.preview.title.replace(/!$/, '');
    const message = (text || d.defaultText).replace(/\{wish\}/g, wish).replace(/\{holiday\}/g, d.preview.name).replace(/\{brand\}/g, d.brand);
    setPreview(null);
    setTimeout(() => setPreview({ ...d.preview, message }), 30);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <Card title="Greet the ISPs using the platform" subtitle="On each public holiday in an ISP's own country, its owner gets an email from you, and everyone on its dashboard sees a floating greeting themed for the day.">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <Toggle checked={enabled} onChange={setEnabled} label="Send holiday greetings to ISPs"
            detail={enabled ? 'On: sent from 09:00 in each ISP\'s own timezone, once per holiday' : 'Off: ISPs get no greeting'} />
          <Field label="Message" hint="{wish} becomes Merry Christmas, Eid Mubarak, Happy Jamhuri Day…; {holiday} the holiday's name; {brand} your name. Leave empty for the written one.">
            <Textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder={d.defaultText} />
          </Field>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button variant="primary" onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Save'}</Button>
            <Button onClick={showPreview}>Preview the greeting</Button>
          </div>
        </div>
      </Card>

      <Card title="Where your ISPs are" subtitle="The next holidays each ISP will be greeted on">
        <Table
          toolbar="never"
          rowKey={(c) => c.country}
          rows={d.countries}
          empty="No active ISPs yet"
          columns={[
            { key: 'name', label: 'Country', render: (c) => <strong>{c.name}</strong> },
            { key: 'isps', label: 'ISPs', align: 'right', render: (c) => c.isps },
            { key: 'next', label: 'Next holidays', render: (c) => (
              <span style={{ fontSize: 12.5 }}>
                {c.next.length ? c.next.map((h) => `${h.name} (${dayLabel(h.date)}${h.approximate ? ' ±1' : ''})`).join(' · ') : '—'}
              </span>
            ) },
          ]}
        />
      </Card>

      <Card title="Sent">
        <Table
          toolbar="never"
          rowKey={(l) => l.id}
          rows={d.log}
          empty="Nothing sent yet"
          columns={[
            { key: 'at', label: 'When', render: (l) => new Date(l.at).toLocaleString('en-KE') },
            { key: 'tenant', label: 'ISP', render: (l) => <strong>{l.tenant}</strong> },
            { key: 'holiday', label: 'Holiday', render: (l) => l.holiday_name },
            { key: 'sent', label: 'Emails', align: 'right', render: (l) => (l.sent > 0 ? l.sent : <Badge tone="failed">no owner email</Badge>) },
          ]}
        />
        <div style={{ marginTop: 8, fontSize: 12, color: color.muted, fontFamily: font.sans }}>
          The dashboard greeting needs no sending: it shows to an ISP's staff all day on the holiday.
        </div>
      </Card>

      {preview && <HolidayBanner preview={preview} onClose={() => setPreview(null)} />}
    </div>
  );
}
