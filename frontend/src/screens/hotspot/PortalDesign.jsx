import React, { useState } from 'react';
import { color, radius } from '../../theme/tokens';
import { useStore } from '../../state/store';
import { api } from '../../api/client';
import { Button, Card, Field, Input, Screen } from '../../ui/primitives';
import { BASE_TEMPLATES } from './templates';

/** A phone-sized render of the captive portal in the selected template's palette. */
function PortalPreview({ t, plans, banner }) {
  // Every template has a look of its own (backend/src/hotspot-skins.js), so each is previewed as the real page: this ISP's bundles
  // (not buyable in the preview), the headline being typed, at phone size and scaled down to fit.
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
