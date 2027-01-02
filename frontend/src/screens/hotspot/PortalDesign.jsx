import React, { useState } from 'react';
import { color, font, radius, kes, cur } from '../../theme/tokens';
import { useStore } from '../../state/store';
import { api } from '../../api/client';
import { Button, Card, Field, Input, Screen } from '../../ui/primitives';
import { BASE_TEMPLATES } from './templates';

/** A phone-sized render of the captive portal in the selected template's palette. */
function PortalPreview({ t, plans, banner }) {
  // The new templates have a layout of their own, so they are previewed as the real page: this ISP's bundles (not buyable in the preview),
  // the headline being typed, at phone size and scaled down to fit.
  if (t.modern) {
    const q = new URLSearchParams({ design: t.id, ...(banner.headline ? { h: banner.headline } : {}), ...(banner.subtext ? { s: banner.subtext } : {}) });
    return (
      <div style={{ width: 262, height: 540, flex: '0 0 262px', overflow: 'hidden', borderRadius: 22, border: `1px solid ${t.line}`, background: t.bg }}>
        <iframe
          title={`${t.name} preview`}
          src={`/hotspot/login.html?${q}`}
          style={{ width: 375, height: 772, border: 0, transform: 'scale(.7)', transformOrigin: '0 0' }}
        />
      </div>
    );
  }
  const demo = plans.length
    ? plans
    : [
        { id: 'a', title: '1 hour', price: 20, sub: 'unlimited' },
        { id: 'b', title: '3 hours', price: 50, sub: 'unlimited' },
        { id: 'c', title: '24 hours', price: 100, sub: '1 device' },
      ];

  const shown = demo.slice(0, t.isGrid ? 6 : 4);
  const popular = t.isFeatured && shown.length >= 3 ? Math.floor((shown.length - 1) / 2) : -1;
  const Bundle = ({ p, i }) => (
    <div
      style={{
        background: t.tile,
        border: `1px solid ${i === popular ? t.accent : t.line}`,
        boxShadow: i === popular ? `inset 0 0 0 1px ${t.accent}` : undefined,
        borderRadius: t.isPills ? 999 : 10,
        padding: t.isPills ? '8px 14px' : '10px 12px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start' }}>
        {i === popular && <span style={{ fontSize: 8.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.04em', padding: '1px 6px', borderRadius: 999, background: t.accent, color: t.bg.startsWith('#') ? t.bg : '#fff', marginBottom: 2 }}>Popular</span>}
        <span style={{ fontSize: 12.5, fontWeight: 600, color: t.text }}>{p.title}</span>
        <span style={{ fontSize: 10.5, color: t.muted }}>{p.sub ?? 'unlimited'}</span>
      </div>
      <span style={{ fontFamily: font.mono, fontSize: t.bigPrice ? 15 : 12.5, color: t.accent, fontWeight: t.bigPrice ? 800 : 600 }}>
        {cur()} {kes(p.price)}
      </span>
    </div>
  );

  return (
    <div
      style={{
        width: 260,
        flex: '0 0 260px',
        background: t.bg,
        border: `1px solid ${t.line}`,
        borderRadius: 18,
        padding: 14,
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        minHeight: 420,
      }}
    >
      <div style={t.hasHero ? { margin: '-14px -14px 0', padding: '16px 14px 12px', background: t.accent, borderRadius: '17px 17px 0 0' }
        : t.glass ? { background: 'rgba(255,255,255,.08)', border: '1px solid rgba(255,255,255,.18)', borderRadius: 12, padding: 10 } : undefined}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: t.centered ? 'center' : undefined }}>
          {!t.hasHero && <div style={{ width: 22, height: 22, borderRadius: 6, background: t.accent }} />}
          <span style={{ fontSize: t.hasHero ? 15 : 13, fontWeight: 700, color: t.hasHero ? '#fff' : t.text }}>
            {banner.headline || 'Your WiFi'}
          </span>
        </div>
        <div style={{ fontSize: 11, color: t.hasHero ? 'rgba(255,255,255,.9)' : t.muted, textAlign: t.centered ? 'center' : undefined, marginTop: 4 }}>
          {banner.subtext || 'Pick a bundle and pay with M-Pesa'}
        </div>
      </div>

      {(t.hasBanner || banner.adText) && (
        <div
          style={{
            minHeight: 56,
            borderRadius: 8,
            background: t.tile,
            border: `1px dashed ${t.line}`,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            textAlign: 'center',
            padding: '6px 10px',
            fontSize: 10.5,
            color: t.muted,
          }}
        >
          {banner.adText || 'Banner / advert slot'}
        </div>
      )}

      {t.hasCodeBox && (
        <div style={{ display: 'flex', gap: 6 }}>
          <div
            style={{
              flex: 1,
              border: `1px solid ${t.line}`,
              borderRadius: 8,
              padding: '7px 9px',
              fontSize: 11,
              color: t.muted,
              background: t.tile,
            }}
          >
            Enter voucher code
          </div>
          <div style={{ background: t.accent, borderRadius: 8, padding: '7px 11px', fontSize: 11, fontWeight: 600, color: t.bg }}>Go</div>
        </div>
      )}

      <div
        style={
          t.isGrid
            ? { display: 'grid', gridTemplateColumns: t.cols3 ? '1fr 1fr 1fr' : '1fr 1fr', gap: 7 }
            : { display: 'flex', flexDirection: 'column', gap: 7 }
        }
      >
        {shown.map((p, i) => (
          <Bundle key={p.id} p={p} i={i} />
        ))}
      </div>

      {t.hasBigCta && (
        <div
          style={{
            marginTop: 'auto',
            background: t.accent,
            borderRadius: 10,
            padding: '11px 12px',
            textAlign: 'center',
            fontSize: 13,
            fontWeight: 700,
            color: t.bg,
          }}
        >
          Buy with M-Pesa
        </div>
      )}
    </div>
  );
}

export default function PortalDesign() {
  const store = useStore();
  const [applied, setApplied] = useState(store.hotspotSettings?.template ?? 'kadogo');
  const [preview, setPreview] = useState(applied);
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState({
    headline: store.hotspotSettings?.banner_headline ?? '',
    subtext: store.hotspotSettings?.banner_subtext ?? '',
    adText: store.hotspotSettings?.ad_text ?? '',
    adUrl: store.hotspotSettings?.banner_url ?? '',
  });

  const t = BASE_TEMPLATES.find((x) => x.id === preview) ?? BASE_TEMPLATES[0];

  // This used to only flip local state and toast — nothing was ever sent to
  // the server, so the captive portal guests actually see kept whatever
  // template was last saved from the plain Settings screen, and a refresh
  // of this page silently reverted the "LIVE" badge back to that. Saving
  // through the same PUT /api/hotspot/settings the Settings screen uses
  // both persists it and (via the server's own repush-on-save) re-fetches
  // the login page onto every already-Configured router right away.
  const apply = async () => {
    setBusy(true);
    try {
      const saved = await api.saveHotspotSettings({
        ...store.hotspotSettings,
        template: preview,
        banner_headline: banner.headline,
        banner_subtext: banner.subtext,
        ad_text: banner.adText,
        banner_url: banner.adUrl,
      });
      store.setHotspotSettings(saved ?? {
        ...store.hotspotSettings, template: preview, banner_headline: banner.headline,
        banner_subtext: banner.subtext, ad_text: banner.adText, banner_url: banner.adUrl,
      });
      setApplied(preview);
      store.toast(`${t.name} applied to the captive portal`);
    } catch (e) {
      store.toast(`Could not apply: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen
      actions={
        <Button variant="primary" onClick={apply} disabled={busy}>
          {busy ? 'Applying…' : `Apply ${t.name}`}
        </Button>
      }
    >
      <div style={{ display: 'flex', gap: 14, alignItems: 'flex-start', flexWrap: 'wrap' }}>
        <div style={{ flex: '1 1 420px', display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }}>
          <Card title="Templates" subtitle={`${BASE_TEMPLATES.length} starting points, each tuned for a different buyer`}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 10 }}>
              {BASE_TEMPLATES.map((tpl) => {
                const on = tpl.id === preview;
                const live = tpl.id === applied;
                return (
                  <div
                    key={tpl.id}
                    onClick={() => setPreview(tpl.id)}
                    style={{
                      border: `1.5px solid ${on ? color.green : color.line}`,
                      borderRadius: radius.lg,
                      padding: 12,
                      cursor: 'pointer',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                      background: on ? '#f4faf7' : '#fff',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <span style={{ fontSize: 13.5, fontWeight: 600 }}>{tpl.name}</span>
                      {live && (
                        <span style={{ fontSize: 10.5, fontWeight: 600, color: color.green, background: '#e2ebe5', padding: '2px 7px', borderRadius: radius.pill }}>
                          LIVE
                        </span>
                      )}
                    </div>
                    <div style={{ display: 'flex', gap: 4 }}>
                      {[tpl.bg, tpl.accent, tpl.tile, tpl.line, tpl.text].map((c, i) => (
                        <span key={i} style={{ width: 18, height: 18, borderRadius: 4, background: c, border: '1px solid rgba(0,0,0,.08)' }} />
                      ))}
                    </div>
                    <span style={{ fontSize: 11.5, color: color.neutralInk }}>{tpl.desc}</span>
                    <span style={{ fontSize: 11, color: color.muted }}>{tpl.bestFor}</span>
                  </div>
                );
              })}
            </div>
          </Card>

          <Card title="Voucher box" subtitle="Where guests type their code on the login page">
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              {[['top', 'Above the bundles'], ['bottom', 'At the bottom']].map(([key, label]) => (
                <Button
                  key={key}
                  size="sm"
                  variant={(store.hotspotSettings?.login_position ?? 'top') === key ? 'primary' : undefined}
                  onClick={async () => {
                    try {
                      await api.setLoginPosition(key);
                      store.setHotspotSettings({ ...store.hotspotSettings, login_position: key });
                      store.toast(key === 'bottom' ? 'Voucher box moved to the bottom of the login page' : 'Voucher box moved back above the bundles');
                    } catch (e) {
                      store.toast(`Could not change it: ${e.message}`);
                    }
                  }}
                >
                  {label}
                </Button>
              ))}
            </div>
          </Card>

          <Card title="Banner copy" subtitle="Shown at the top of the portal">
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <Field label="Headline">
                <Input value={banner.headline} onChange={(e) => setBanner((b) => ({ ...b, headline: e.target.value }))} placeholder="Your WiFi" />
              </Field>
              <Field label="Sub-text">
                <Input value={banner.subtext} onChange={(e) => setBanner((b) => ({ ...b, subtext: e.target.value }))} placeholder="Pick a bundle and pay with M-Pesa" />
              </Field>
            </div>
          </Card>

          {/* Only Duka/Sponsored/Kijani/Aurora/Citrus/... show a banner slot by
              default (each template's own `banner` flag) — but text typed in
              here shows on every template regardless, since the operator set
              it on purpose. Optional link, same bare-domain normalizing as
              Redirect after login, happens on the backend (loginPage). */}
          <Card title="Banner / advert" subtitle="An ad or promo strip under the headline, on any template">
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <Field label="Advert text">
                <Input
                  value={banner.adText}
                  onChange={(e) => setBanner((b) => ({ ...b, adText: e.target.value }))}
                  placeholder="e.g. Refer a friend, both get 1GB free"
                />
              </Field>
              <Field label="Link (optional)">
                <Input
                  value={banner.adUrl}
                  onChange={(e) => setBanner((b) => ({ ...b, adUrl: e.target.value }))}
                  placeholder="e.g. wa.me/2547xxxxxxxx"
                />
              </Field>
            </div>
          </Card>
        </div>

        <Card title="Preview" subtitle={t.name} style={{ flex: '0 0 auto' }}>
          <PortalPreview t={t} plans={store.hsPlans ?? []} banner={banner} />
        </Card>
      </div>
    </Screen>
  );
}
