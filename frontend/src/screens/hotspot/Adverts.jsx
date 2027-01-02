import React, { useEffect, useRef, useState } from 'react';
import { color, font } from '../../theme/tokens';
import { useStore } from '../../state/store';
import { api } from '../../api/client';
import { Badge, Button, Card, Empty, Field, Grid, Input, Screen, Stat, Toggle } from '../../ui/primitives';

/**
 * Photo and video adverts on the hotspot login page (backend/src/hotspot-ads.js). Every active one shows above the bundles, one
 * after another; guests who have not paid yet can still see them, because the files come from this system's own address.
 */
const MAX = { image: 2 * 1024 * 1024, video: 12 * 1024 * 1024 };
const mb = (n) => `${(Number(n) / 1024 / 1024).toFixed(1)} MB`;

const readAsDataUrl = (file) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = () => reject(new Error('Could not read that file.'));
  r.readAsDataURL(file);
});

function AdMedia({ ad }) {
  const src = `/hotspot/ad/${ad.id}?v=${encodeURIComponent(ad.updated_at ?? '')}`;
  const style = { width: '100%', height: 150, objectFit: 'cover', display: 'block', background: '#000', borderRadius: 8 };
  return ad.kind === 'video'
    ? <video src={src} muted playsInline loop controls preload="metadata" style={style} />
    : <img src={src} alt={ad.title ?? 'Advert'} style={style} />;
}

export default function Adverts() {
  const store = useStore();
  const canEdit = !!store.session?.perms?.['hotspot.ads'];
  const [ads, setAds] = useState(null);
  const [form, setForm] = useState({ title: '', linkUrl: '' });
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef(null);

  const load = () => api.hotspotAds().then(setAds).catch((e) => { setAds([]); store.toast(e.message); });
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (e) => {
    const f = e.target.files?.[0];
    if (!f) return setFile(null);
    const kind = f.type.startsWith('video/') ? 'video' : f.type.startsWith('image/') ? 'image' : null;
    if (!kind) { e.target.value = ''; return store.toast('Choose a photo (JPG, PNG, WebP, GIF) or a video (MP4, WebM).'); }
    if (f.size > MAX[kind]) {
      e.target.value = '';
      return store.toast(kind === 'video' ? `That video is ${mb(f.size)}. Keep it under 12 MB: 15 to 30 seconds is best.` : `That photo is ${mb(f.size)}. Keep it under 2 MB.`);
    }
    setFile(f);
  };

  const upload = async () => {
    if (!file) return store.toast('Choose a photo or video first.');
    setBusy(true);
    try {
      const dataUrl = await readAsDataUrl(file);
      await api.createHotspotAd({ dataUrl, title: form.title, linkUrl: form.linkUrl });
      store.toast('Advert added. It shows on the login page now.');
      setForm({ title: '', linkUrl: '' }); setFile(null);
      if (inputRef.current) inputRef.current.value = '';
      load();
    } catch (e) { store.toast(e.message); } finally { setBusy(false); }
  };

  const patch = async (ad, body, msg) => {
    try { await api.updateHotspotAd(ad.id, body); if (msg) store.toast(msg); load(); } catch (e) { store.toast(e.message); }
  };
  const editText = (ad) => {
    const title = window.prompt('Caption shown over the advert (leave blank for none):', ad.title ?? '');
    if (title === null) return;
    const linkUrl = window.prompt('Link opened when a guest taps it (leave blank for none). Guests can only open it once they are online, unless the site is in your walled garden.', ad.link_url ?? '');
    if (linkUrl === null) return;
    patch(ad, { title, linkUrl }, 'Saved');
  };
  const move = (i, dir) => {
    const list = [...(ads ?? [])];
    const j = i + dir;
    if (j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
    Promise.all(list.map((a, k) => (a.sort === k ? null : api.updateHotspotAd(a.id, { sort: k })))).then(load).catch((e) => store.toast(e.message));
  };
  const remove = async (ad) => {
    if (!window.confirm(`Delete this ${ad.kind === 'video' ? 'video' : 'photo'} advert? It disappears from the login page and its numbers are lost.`)) return;
    try { await api.deleteHotspotAd(ad.id); store.toast('Advert deleted'); load(); } catch (e) { store.toast(e.message); }
  };

  const active = (ads ?? []).filter((a) => a.active);
  const views = (ads ?? []).reduce((n, a) => n + Number(a.views ?? 0), 0);
  const clicks = (ads ?? []).reduce((n, a) => n + Number(a.clicks ?? 0), 0);

  return (
    <Screen title="Adverts" subtitle="Photos and short videos shown on the hotspot login page, above the bundles. Guests see them before they pay.">
      <Grid min={180} gap={12}>
        <Stat label="Showing now" value={active.length} hint={`of ${ads?.length ?? 0} adverts`} />
        <Stat label="Views" value={views.toLocaleString()} hint="times an advert was loaded" />
        <Stat label="Taps" value={clicks.toLocaleString()} hint={views ? `${((clicks / views) * 100).toFixed(1)}% of views` : 'on adverts with a link'} />
      </Grid>

      {canEdit && (
        <Card title="Add an advert" subtitle="A photo up to 2 MB, or a video up to 12 MB. Videos play muted, so let the picture tell the story.">
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <Field label="Photo or video" span={2} hint={file ? `${file.name} · ${mb(file.size)}` : 'Wide pictures (about 16:9) fit best'}>
              <input ref={inputRef} type="file" accept="image/jpeg,image/png,image/webp,image/gif,video/mp4,video/webm" onChange={pick} style={{ fontSize: 13 }} />
            </Field>
            <Field label="Caption" hint="Optional: shown over the bottom of the advert">
              <Input value={form.title} onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))} maxLength={80} placeholder="Fresh bread at Mama Njeri's" />
            </Field>
            <Field label="Link" hint="Optional: opened when a guest taps it">
              <Input value={form.linkUrl} onChange={(e) => setForm((f) => ({ ...f, linkUrl: e.target.value }))} placeholder="example.co.ke" />
            </Field>
          </div>
          <div style={{ marginTop: 12 }}>
            <Button variant="primary" onClick={upload} disabled={busy || !file}>{busy ? 'Uploading…' : 'Add advert'}</Button>
          </div>
        </Card>
      )}

      <Card title="Your adverts" subtitle="Shown in this order, one after another: photos for 7 seconds, videos for 15.">
        {ads === null ? <Empty>Loading…</Empty> : !ads.length ? <Empty>No adverts yet.</Empty> : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 14 }}>
            {ads.map((ad, i) => (
              <div key={ad.id} style={{ border: `1px solid ${color.line}`, borderRadius: 10, padding: 10, display: 'flex', flexDirection: 'column', gap: 8, opacity: ad.active ? 1 : 0.6 }}>
                <AdMedia ad={ad} />
                <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                  <Badge tone={ad.active ? 'active' : 'default'}>{ad.active ? 'Showing' : 'Hidden'}</Badge>
                  <span style={{ fontSize: 12, color: color.muted }}>{ad.kind === 'video' ? 'Video' : 'Photo'} · {mb(ad.bytes)}</span>
                </div>
                <div style={{ fontSize: 13, fontWeight: 600 }}>{ad.title || <span style={{ color: color.muted, fontWeight: 400 }}>No caption</span>}</div>
                {ad.link_url && <div style={{ fontSize: 12, fontFamily: font.mono, color: color.muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{ad.link_url}</div>}
                <div style={{ fontSize: 12.5, color: color.muted }}>{Number(ad.views).toLocaleString()} views · {Number(ad.clicks).toLocaleString()} taps</div>
                {canEdit && (
                  <>
                    <Toggle checked={ad.active} onChange={(v) => patch(ad, { active: v }, v ? 'Showing on the login page' : 'Hidden')} label="Show on the login page" />
                    <div style={{ display: 'flex', gap: 12, fontSize: 12.5, fontWeight: 600 }}>
                      <span onClick={() => editText(ad)} style={{ color: color.green, cursor: 'pointer' }}>Edit</span>
                      {i > 0 && <span onClick={() => move(i, -1)} style={{ color: color.green, cursor: 'pointer' }}>Move up</span>}
                      {i < ads.length - 1 && <span onClick={() => move(i, 1)} style={{ color: color.green, cursor: 'pointer' }}>Move down</span>}
                      <span onClick={() => remove(ad)} style={{ color: color.rust, cursor: 'pointer', marginLeft: 'auto' }}>Delete</span>
                    </div>
                  </>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>
      <p style={{ fontSize: 12.5, color: color.muted, margin: 0 }}>
        <a href="/hotspot/login.html" target="_blank" rel="noreferrer" style={{ color: color.green, fontWeight: 600 }}>Open your login page</a> to see them. Routers pick up a change within about 10 minutes.
      </p>
    </Screen>
  );
}
