import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import { color } from '../theme/tokens';
import { useStore } from '../state/store';
import { Button, Card, Field, Input, Textarea } from '../ui/primitives';
import { SITE_DEFAULTS, mergeSite } from '../site/siteContent';
import Landing from './Landing';

/**
 * The platform owner's editor for the public page on the root domain (admin console → Website).
 *
 * Every section of the page is a card here; lists can be added to, removed from and reordered. The preview on the
 * right is the real page rendering the draft, so what is seen is what Save puts live. Nothing changes on the public
 * page until Save; "Back to defaults" only changes the draft.
 */

const clone = (v) => JSON.parse(JSON.stringify(v));
const setIn = (obj, path, value) => {
  const out = clone(obj);
  let o = out;
  for (let i = 0; i < path.length - 1; i += 1) o = o[path[i]];
  o[path[path.length - 1]] = value;
  return out;
};
const getIn = (obj, path) => path.reduce((o, k) => (o == null ? o : o[k]), obj);

function Text({ draft, set, path, label, area, hint, type }) {
  const v = getIn(draft, path) ?? '';
  const onChange = (e) => set(path, type === 'number' ? (e.target.value === '' ? null : Number(e.target.value)) : e.target.value);
  return (
    <Field label={label} hint={hint}>
      {area ? <Textarea rows={3} value={v} onChange={onChange} /> : <Input type={type} value={v ?? ''} onChange={onChange} />}
    </Field>
  );
}

function Toggle({ draft, set, path, label }) {
  return (
    <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13.5, cursor: 'pointer' }}>
      <input type="checkbox" checked={getIn(draft, path) !== false} onChange={(e) => set(path, e.target.checked)} />
      {label}
    </label>
  );
}

/** A list of items, each edited by `fields`, with add / remove / move up / move down. */
function List({ draft, set, path, blank, itemLabel, fields }) {
  const items = getIn(draft, path) ?? [];
  const move = (i, d) => {
    const next = [...items];
    const j = i + d;
    if (j < 0 || j >= next.length) return;
    [next[i], next[j]] = [next[j], next[i]];
    set(path, next);
  };
  const small = { padding: '3px 9px', fontSize: 12 };
  return (
    <div style={{ display: 'grid', gap: 10 }}>
      {items.map((it, i) => (
        <div key={i} style={{ border: `1px solid ${color.line}`, borderRadius: 10, padding: 12, display: 'grid', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <strong style={{ fontSize: 12.5, flex: 1, color: color.muted }}>{itemLabel} {i + 1}</strong>
            <Button style={small} disabled={i === 0} onClick={() => move(i, -1)} title="Move up">↑</Button>
            <Button style={small} disabled={i === items.length - 1} onClick={() => move(i, 1)} title="Move down">↓</Button>
            <Button style={{ ...small, color: color.rust }} onClick={() => set(path, items.filter((_, k) => k !== i))}>Remove</Button>
          </div>
          {fields(i)}
        </div>
      ))}
      <Button onClick={() => set(path, [...items, clone(blank)])} style={{ justifySelf: 'start' }}>+ Add {itemLabel.toLowerCase()}</Button>
    </div>
  );
}

/** One line per bullet, so a feature's bullet points are edited as plain text. */
function Lines({ draft, set, path, label }) {
  const v = (getIn(draft, path) ?? []).join('\n');
  return (
    <Field label={label} hint="One per line">
      <Textarea rows={3} value={v} onChange={(e) => set(path, e.target.value.split('\n'))} />
    </Field>
  );
}

function Section({ title, open, onToggle, children, visible }) {
  return (
    <Card
      title={<button type="button" onClick={onToggle} style={{ all: 'unset', cursor: 'pointer', fontWeight: 600 }}>{open ? '▾' : '▸'} {title}</button>}
      actions={visible}
    >
      {open && <div style={{ display: 'grid', gap: 12 }}>{children}</div>}
    </Card>
  );
}

export default function SiteEditor() {
  const store = useStore();
  const [draft, setDraft] = useState(null);
  const [savedJson, setSavedJson] = useState(null);
  const [meta, setMeta] = useState({});
  const [open, setOpen] = useState({ hero: true });
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState(null);

  const load = () => api.platformSite()
    .then((r) => {
      const d = mergeSite(r?.content ?? null);
      setDraft(d);
      setSavedJson(JSON.stringify(d));
      setMeta({ updatedAt: r?.updatedAt, updatedBy: r?.updatedBy, stored: !!r?.content });
      setLoadError(null);
    })
    .catch((e) => { setLoadError(e.message); setDraft((d) => d ?? clone(SITE_DEFAULTS)); });
  useEffect(() => { load(); }, []);

  const dirty = useMemo(() => draft && JSON.stringify(draft) !== savedJson, [draft, savedJson]);
  useEffect(() => {
    if (!dirty) return undefined;
    const warn = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  if (!draft) return <div style={{ color: color.muted }}>Loading the website…</div>;

  const set = (path, value) => setDraft((d) => setIn(d, path, value));
  const P = { draft, set };
  const sec = (key, title, children, showKey) => (
    <Section key={key} title={title} open={!!open[key]} onToggle={() => setOpen((o) => ({ ...o, [key]: !o[key] }))}
      visible={showKey ? <Toggle {...P} path={['show', showKey]} label="Show on page" /> : null}>
      {children}
    </Section>
  );

  const save = async () => {
    setBusy(true);
    try {
      const r = await api.savePlatformSite(draft);
      setSavedJson(JSON.stringify(draft));
      setMeta({ updatedAt: r?.updatedAt, updatedBy: r?.updatedBy, stored: true });
      store.toast('Website saved — it is live now');
    } catch (e) {
      store.toast(`Could not save: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  const root = window.location.hostname.replace(/^www\./, '');

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <div style={{ flex: 1, minWidth: 240 }}>
          <h1 style={{ margin: 0, fontSize: 20 }}>Website</h1>
          <span style={{ fontSize: 13, color: color.muted }}>
            The public page at <a href={`https://${root}/`} target="_blank" rel="noreferrer" style={{ color: color.green }}>{root}</a>.{' '}
            {meta.stored
              ? `Last saved ${meta.updatedAt ? new Date(meta.updatedAt).toLocaleString('en-KE') : ''}${meta.updatedBy ? ` by ${meta.updatedBy}` : ''}.`
              : 'Showing the built-in wording; nothing saved yet.'}
          </span>
        </div>
        <Button onClick={() => { if (window.confirm('Put every section back to the built-in wording? This only changes the draft until you save.')) setDraft(clone(SITE_DEFAULTS)); }}>Back to defaults</Button>
        <Button disabled={!dirty || busy} onClick={() => { setDraft(JSON.parse(savedJson)); }}>Discard changes</Button>
        <Button variant="primary" disabled={!dirty || busy} onClick={save}>{busy ? 'Saving…' : dirty ? 'Save and publish' : 'Saved'}</Button>
      </div>
      {loadError && (
        <div style={{ fontSize: 13, color: color.rust }}>
          Could not load the saved website ({loadError}). You are editing the built-in wording. If this says the table is missing, the database step has not been run yet.
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(340px, 480px) minmax(0, 1fr)', gap: 16, alignItems: 'start' }}>
        <div style={{ display: 'grid', gap: 12 }}>
          {sec('contact', 'Contact details', <>
            <Text {...P} path={['contact', 'phone']} label="Phone" />
            <Text {...P} path={['contact', 'whatsapp']} label="WhatsApp number" hint="International form, digits only, e.g. 254112009226" />
            <Text {...P} path={['contact', 'email']} label="Sales email" />
            <Text {...P} path={['contact', 'location']} label="Location (footer)" />
            <Text {...P} path={['contact', 'company']} label="Company name (footer)" />
          </>)}

          {sec('announcement', 'Announcement bar', <>
            <Text {...P} path={['announcement', 'text']} label="Text" area />
            <Text {...P} path={['announcement', 'link']} label="Link" hint="#new, #pricing, a full https:// address, or leave as #" />
          </>, 'announcement')}

          {sec('hero', 'Top of the page', <>
            <Text {...P} path={['hero', 'title']} label="Headline" area />
            <Text {...P} path={['hero', 'subtitle']} label="Sub-headline" area />
            <Text {...P} path={['hero', 'primaryCta']} label="Main button" />
            <Text {...P} path={['hero', 'secondaryCta']} label="Demo button" hint="Opens the demo address set under Screens" />
            <Text {...P} path={['hero', 'note']} label="Small print under the buttons" />
            <List {...P} path={['hero', 'facts']} itemLabel="Fact" blank={{ title: '', text: '' }} fields={(i) => <>
              <Text {...P} path={['hero', 'facts', i, 'title']} label="Big text" />
              <Text {...P} path={['hero', 'facts', i, 'text']} label="Small text" />
            </>} />
          </>)}

          {sec('features', 'Features', <>
            <Text {...P} path={['features', 'title']} label="Heading" />
            <Text {...P} path={['features', 'subtitle']} label="Intro" />
            <List {...P} path={['features', 'items']} itemLabel="Feature" blank={{ title: '', bullets: [''] }} fields={(i) => <>
              <Text {...P} path={['features', 'items', i, 'title']} label="Title" />
              <Lines {...P} path={['features', 'items', i, 'bullets']} label="Bullet points" />
            </>} />
          </>)}

          {sec('whatsNew', 'New this season', <>
            <Text {...P} path={['whatsNew', 'title']} label="Heading" />
            <Text {...P} path={['whatsNew', 'subtitle']} label="Intro" />
            <List {...P} path={['whatsNew', 'items']} itemLabel="Item" blank={{ title: '', text: '' }} fields={(i) => <>
              <Text {...P} path={['whatsNew', 'items', i, 'title']} label="Title" />
              <Text {...P} path={['whatsNew', 'items', i, 'text']} label="Text" area />
            </>} />
          </>, 'whatsNew')}

          {sec('screens', 'Screens and demo', <>
            <Text {...P} path={['screens', 'title']} label="Heading" />
            <Text {...P} path={['screens', 'subtitle']} label="Intro" />
            <List {...P} path={['screens', 'images']} itemLabel="Screenshot" blank={{ src: '', caption: '' }} fields={(i) => <>
              <Text {...P} path={['screens', 'images', i, 'src']} label="Image address" hint="/screens/dashboard.png, /screens/clients.png, /screens/routers.png, or a full https:// address" />
              <Text {...P} path={['screens', 'images', i, 'caption']} label="Caption" />
            </>} />
            <Toggle {...P} path={['screens', 'demo', 'show']} label="Show the live demo box" />
            <Text {...P} path={['screens', 'demo', 'address']} label="Demo address" />
            <Text {...P} path={['screens', 'demo', 'email']} label="Demo email" />
            <Text {...P} path={['screens', 'demo', 'password']} label="Demo password" hint="Shown publicly on the page: only ever the demo account's" />
          </>, 'screens')}

          {sec('pricing', 'Pricing', <>
            <Text {...P} path={['pricing', 'title']} label="Heading" />
            <Text {...P} path={['pricing', 'subtitle']} label="Intro" area />
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <Text {...P} path={['pricing', 'pppoeRate']} type="number" label="KES per PPPoE customer" hint="Used by the calculator" />
              <Text {...P} path={['pricing', 'hotspotPercent']} type="number" label="% of hotspot sales" hint="Used by the calculator" />
            </div>
            <strong style={{ fontSize: 13 }}>Pay by use cards</strong>
            <List {...P} path={['pricing', 'usageCards']} itemLabel="Card" blank={{ big: '', title: '', text: '' }} fields={(i) => <>
              <Text {...P} path={['pricing', 'usageCards', i, 'big']} label="Big figure" />
              <Text {...P} path={['pricing', 'usageCards', i, 'title']} label="Title" />
              <Text {...P} path={['pricing', 'usageCards', i, 'text']} label="Text" area />
            </>} />
            <strong style={{ fontSize: 13 }}>Flat tiers</strong>
            <List {...P} path={['pricing', 'tiers']} itemLabel="Tier" blank={{ price: 0, upTo: null, when: '' }} fields={(i) => <>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <Text {...P} path={['pricing', 'tiers', i, 'price']} type="number" label="KES a month" />
                <Text {...P} path={['pricing', 'tiers', i, 'upTo']} type="number" label="Up to (KES collected)" hint="Empty = no upper limit" />
              </div>
              <Text {...P} path={['pricing', 'tiers', i, 'when']} label="Who it is for" />
            </>} />
            <Text {...P} path={['pricing', 'footnote']} label="Footnote" area />
          </>, 'pricing')}

          {sec('countries', 'Countries', <>
            <Text {...P} path={['countries', 'title']} label="Heading" />
            <Text {...P} path={['countries', 'subtitle']} label="Intro" area />
            <List {...P} path={['countries', 'items']} itemLabel="Country" blank={{ name: '', currency: '', how: '' }} fields={(i) => <>
              <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 10 }}>
                <Text {...P} path={['countries', 'items', i, 'name']} label="Country" />
                <Text {...P} path={['countries', 'items', i, 'currency']} label="Currency" />
              </div>
              <Text {...P} path={['countries', 'items', i, 'how']} label="How customers pay" area />
            </>} />
          </>, 'countries')}

          {sec('steps', 'Getting started', <>
            <Text {...P} path={['steps', 'title']} label="Heading" />
            <List {...P} path={['steps', 'items']} itemLabel="Step" blank={{ title: '', text: '' }} fields={(i) => <>
              <Text {...P} path={['steps', 'items', i, 'title']} label="Title" />
              <Text {...P} path={['steps', 'items', i, 'text']} label="Text" />
            </>} />
          </>, 'steps')}

          {sec('faq', 'Questions', <>
            <Text {...P} path={['faq', 'title']} label="Heading" />
            <List {...P} path={['faq', 'items']} itemLabel="Question" blank={{ q: '', a: '' }} fields={(i) => <>
              <Text {...P} path={['faq', 'items', i, 'q']} label="Question" />
              <Text {...P} path={['faq', 'items', i, 'a']} label="Answer" area />
            </>} />
          </>, 'faq')}

          {sec('closing', 'Closing banner', <>
            <Text {...P} path={['closing', 'title']} label="Heading" />
            <Text {...P} path={['closing', 'subtitle']} label="Text" area />
          </>)}
        </div>

        <div style={{ position: 'sticky', top: 12 }}>
          <div style={{ fontSize: 12, color: color.muted, marginBottom: 6 }}>Preview{dirty ? ' · unsaved changes' : ''}</div>
          <div style={{ border: `1px solid ${color.line}`, borderRadius: 12, overflow: 'hidden', height: 'calc(calc(100vh / var(--z, 1)) - 170px)', background: '#fff' }}>
            <div style={{ height: '100%', overflow: 'auto' }}>
              <div style={{ zoom: 0.5 }}>
                <Landing content={draft} />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
