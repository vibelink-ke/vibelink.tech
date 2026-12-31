import React, { useEffect, useState } from 'react';
import { SITE_DEFAULTS, mergeSite, safeHref } from '../site/siteContent';
import PortalChatBubble from '../app/PortalChatBubble';

/**
 * The public page of the platform, shown on the root domain only (an ISP registers here, then works on their own
 * subdomain). Every word on it comes from site content: the defaults in site/siteContent.js, overlaid with whatever
 * the platform owner last saved in the admin console's Website tab. Given `content`, it renders that instead and
 * fetches nothing, which is how the editor shows a live preview.
 */

const B = { sky: '#0ea5e9', deep: '#0369a1', teal: '#0e7490', ink: '#0f172a', slate: '#475569', line: '#e2e8f0', mist: '#f1f5f9' };

const kes = (n) => 'KES ' + Math.round(Number(n) || 0).toLocaleString('en-KE');

/** What the platform charges in each billing mode, worked out for a given ISP from the rates on the page. */
function platformFee({ pppoe, avgFee, hotspot }, pricing) {
  const usage = Math.round(hotspot * (Number(pricing.hotspotPercent) || 0) / 100 + pppoe * (Number(pricing.pppoeRate) || 0));
  const takings = pppoe * avgFee + hotspot;
  const tiers = [...(pricing.tiers ?? [])].sort((a, b) => (a.upTo ?? Infinity) - (b.upTo ?? Infinity));
  const band = tiers.find((t) => t.upTo == null || takings <= Number(t.upTo)) ?? tiers[tiers.length - 1];
  return { usage, tier: Number(band?.price) || 0, takings };
}

export default function Landing({ onRegister, content }) {
  const [saved, setSaved] = useState(null);
  const [ready, setReady] = useState(!!content);
  const [mode, setMode] = useState('usage');
  const [menu, setMenu] = useState(false);
  const [calc, setCalc] = useState({ pppoe: '120', avgFee: '2000', hotspot: '30000' });

  // The saved edit, if any. Shown on defaults after a short wait so a slow answer never leaves the page blank.
  useEffect(() => {
    if (content) return undefined;
    let live = true;
    const t = setTimeout(() => live && setReady(true), 1200);
    fetch('/api/public/site').then((r) => (r.ok ? r.json() : null)).then((j) => { if (live) { setSaved(j?.content ?? null); setReady(true); } })
      .catch(() => live && setReady(true));
    return () => { live = false; clearTimeout(t); };
  }, [content]);

  // Set here rather than in index.html: that file is also served to every tenant's sign-in page.
  useEffect(() => {
    if (content) return undefined;
    const link = document.createElement('link');
    link.rel = 'canonical';
    link.href = `https://${window.location.hostname.replace(/^www\./, '')}/`;
    document.head.appendChild(link);
    return () => link.remove();
  }, [content]);

  const S = content ? mergeSite(content) : mergeSite(saved ?? SITE_DEFAULTS);
  const show = S.show ?? {};
  const c = S.contact;
  const phoneDigits = String(c.phone || '').replace(/\D/g, '');
  const phoneLink = `tel:${phoneDigits.startsWith('0') ? `+254${phoneDigits.slice(1)}` : `+${phoneDigits}`}`;
  const whatsapp = `https://wa.me/${String(c.whatsapp || '').replace(/\D/g, '')}`;
  const demoUrl = S.screens.demo?.address ? `https://${String(S.screens.demo.address).replace(/^https?:\/\//, '')}` : null;
  const register = () => (onRegister ? onRegister() : null);

  const num = (v) => Math.max(0, Number(v) || 0);
  const fee = platformFee({ pppoe: num(calc.pppoe), avgFee: num(calc.avgFee), hotspot: num(calc.hotspot) }, S.pricing);
  const cheaper = fee.usage <= fee.tier ? 'usage' : 'tier';
  const best = Math.min(fee.usage, fee.tier);

  if (!ready) return <div style={{ minHeight: 'calc(100vh / var(--z, 1))', background: '#fff' }} />;

  const wrap = { maxWidth: 1200, margin: '0 auto', padding: '0 24px' };
  const heading = { fontSize: 34, fontWeight: 800, margin: '0 0 10px', letterSpacing: '-.02em', color: B.ink, textAlign: 'center' };
  const lead = { color: B.slate, textAlign: 'center', maxWidth: 680, margin: '0 auto 34px' };
  const btn = { border: 0, borderRadius: 10, padding: '14px 26px', fontSize: 16, fontWeight: 700, cursor: 'pointer', fontFamily: 'inherit', textDecoration: 'none', display: 'inline-block' };
  const ghost = { ...btn, background: 'transparent', color: '#fff', border: '2px solid rgba(255,255,255,.8)' };
  const card = { background: '#fff', border: `1px solid ${B.line}`, borderRadius: 16, padding: 24, boxShadow: '0 6px 20px -12px rgba(15,23,42,.18)' };
  const navLinks = [
    show.whatsNew && ['#new', 'What\'s new'], show.pricing && ['#pricing', 'Pricing'],
    show.countries && ['#countries', 'Countries'], show.faq && ['#faq', 'Questions'],
  ].filter(Boolean);

  return (
    <div style={{ minHeight: 'calc(100vh / var(--z, 1))', background: '#fff', color: B.ink, fontFamily: "'Inter', system-ui, sans-serif", fontSize: 16, lineHeight: 1.6 }}>
      <style>{`
        .vl-grid3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 22px; }
        .vl-grid2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 22px; }
        .vl-grid4 { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 22px; }
        .vl-burger { display: none; }
        section[id] { scroll-margin-top: 76px; }
        .vl-card-lift { transition: transform .15s ease, box-shadow .15s ease; }
        .vl-card-lift:hover { transform: translateY(-3px); box-shadow: 0 16px 30px -18px rgba(15,23,42,.35); }
        @media (max-width: 880px) {
          .vl-grid3, .vl-grid2, .vl-grid4 { grid-template-columns: minmax(0, 1fr); }
          .vl-h1 { font-size: 36px !important; }
          .vl-hide { display: none !important; }
          .vl-burger { display: inline-flex; }
        }
      `}</style>

      {show.announcement && S.announcement?.show !== false && S.announcement?.text && (
        <a href={safeHref(S.announcement.link)} style={{ display: 'block', background: B.ink, color: '#e0f2fe', textAlign: 'center', padding: '9px 16px', fontSize: 14.5, fontWeight: 600, textDecoration: 'none' }}>
          {S.announcement.text} <span aria-hidden="true" style={{ color: B.sky }}>→</span>
        </a>
      )}

      {/* top bar */}
      <header style={{ position: 'sticky', top: 0, zIndex: 20, background: 'rgba(255,255,255,.96)', backdropFilter: 'blur(8px)', borderBottom: `1px solid ${B.line}` }}>
        <div style={{ ...wrap, height: 66, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 9, fontSize: 24, fontWeight: 800, color: B.deep }}>
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke={B.sky} strokeWidth="2.4" strokeLinecap="round">
              <path d="M2 9a15 15 0 0 1 20 0" /><path d="M5.5 12.8a10 10 0 0 1 13 0" /><path d="M9 16.5a5 5 0 0 1 6 0" /><circle cx="12" cy="20" r="1" fill={B.sky} />
            </svg>
            Vibelink
          </span>
          <span style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
            {navLinks.map(([href, label]) => (
              <a key={href} className="vl-hide" href={href} style={{ color: B.slate, textDecoration: 'none', fontWeight: 600 }}>{label}</a>
            ))}
            <button type="button" onClick={register} style={{ ...btn, background: B.deep, color: '#fff', padding: '10px 16px', fontSize: 15, whiteSpace: 'nowrap' }}>{S.hero.primaryCta}</button>
            {navLinks.length > 0 && (
              <button type="button" className="vl-burger" aria-label="Menu" onClick={() => setMenu((m) => !m)}
                      style={{ border: `1px solid ${B.line}`, background: '#fff', borderRadius: 8, width: 40, height: 40, alignItems: 'center', justifyContent: 'center', cursor: 'pointer', fontSize: 18 }}>☰</button>
            )}
          </span>
        </div>
        {menu && (
          <nav style={{ borderTop: `1px solid ${B.line}`, padding: '8px 24px 14px', display: 'grid', gap: 6 }}>
            {navLinks.map(([href, label]) => (
              <a key={href} href={href} onClick={() => setMenu(false)} style={{ color: B.ink, textDecoration: 'none', fontWeight: 600, padding: '6px 0' }}>{label}</a>
            ))}
          </nav>
        )}
      </header>

      {/* hero */}
      <section style={{ background: `radial-gradient(1200px 500px at 15% -10%, rgba(255,255,255,.25), transparent), linear-gradient(135deg, ${B.sky} 0%, ${B.teal} 100%)`, color: '#fff' }}>
        <div style={{ ...wrap, padding: '84px 24px 72px', textAlign: 'center' }}>
          <h1 className="vl-h1" style={{ fontSize: 56, lineHeight: 1.08, fontWeight: 800, margin: '0 auto 18px', maxWidth: 840, letterSpacing: '-.03em' }}>{S.hero.title}</h1>
          <p style={{ fontSize: 20, maxWidth: 700, margin: '0 auto 30px', opacity: .95 }}>{S.hero.subtitle}</p>
          <div style={{ display: 'flex', gap: 14, justifyContent: 'center', flexWrap: 'wrap' }}>
            <button type="button" onClick={register} style={{ ...btn, background: '#fff', color: B.deep }}>{S.hero.primaryCta}</button>
            {demoUrl && S.hero.secondaryCta && <a href={demoUrl} target="_blank" rel="noreferrer" style={ghost}>{S.hero.secondaryCta}</a>}
          </div>
          {S.hero.note && <p style={{ marginTop: 18, fontSize: 15, opacity: .9 }}>{S.hero.note}</p>}

          {(S.hero.facts ?? []).length > 0 && (
            <div className="vl-grid4" style={{ marginTop: 48, textAlign: 'left' }}>
              {S.hero.facts.map((f, i) => (
                <div key={i} style={{ background: 'rgba(255,255,255,.14)', border: '1px solid rgba(255,255,255,.28)', borderRadius: 14, padding: '16px 18px' }}>
                  <div style={{ fontSize: 20, fontWeight: 800 }}>{f.title}</div>
                  <div style={{ fontSize: 14.5, opacity: .92 }}>{f.text}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* features */}
      <section style={{ ...wrap, padding: '72px 24px 40px' }}>
        <h2 style={heading}>{S.features.title}</h2>
        {S.features.subtitle && <p style={lead}>{S.features.subtitle}</p>}
        <div className="vl-grid3">
          {(S.features.items ?? []).map((f, i) => (
            <div key={i} className="vl-card-lift" style={card}>
              <div style={{ fontSize: 20, fontWeight: 800, marginBottom: 10 }}>{f.title}</div>
              <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'grid', gap: 8 }}>
                {(f.bullets ?? []).filter(Boolean).map((b, j) => (
                  <li key={j} style={{ display: 'flex', gap: 9, color: B.slate, fontSize: 15 }}>
                    <span style={{ color: B.sky, fontWeight: 800 }}>✓</span>{b}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </section>

      {/* what's new */}
      {show.whatsNew && (S.whatsNew.items ?? []).length > 0 && (
        <section id="new" style={{ ...wrap, padding: '40px 24px 56px' }}>
          <h2 style={heading}>{S.whatsNew.title}</h2>
          {S.whatsNew.subtitle && <p style={lead}>{S.whatsNew.subtitle}</p>}
          <div className="vl-grid3">
            {S.whatsNew.items.map((n, i) => (
              <div key={i} className="vl-card-lift" style={{ ...card, borderTop: `4px solid ${B.sky}` }}>
                <div style={{ fontSize: 12, fontWeight: 800, letterSpacing: '.08em', color: B.sky, textTransform: 'uppercase', marginBottom: 6 }}>New</div>
                <div style={{ fontSize: 18.5, fontWeight: 800, marginBottom: 6 }}>{n.title}</div>
                <div style={{ color: B.slate, fontSize: 15 }}>{n.text}</div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* screens */}
      {show.screens && (
        <section style={{ background: B.mist, padding: '60px 0' }}>
          <div style={wrap}>
            <h2 style={heading}>{S.screens.title}</h2>
            {S.screens.subtitle && <p style={{ ...lead, marginBottom: 28 }}>{S.screens.subtitle}</p>}
            <div className="vl-grid2">
              {(S.screens.images ?? []).filter((im) => im.src).map((im, i) => (
                <figure key={i} style={{ margin: 0 }}>
                  <img src={safeHref(im.src)} alt={`${im.caption || 'App'} screen`} loading="lazy" width="1440" height="900"
                       style={{ display: 'block', width: '100%', height: 'auto', borderRadius: 14, border: `1px solid ${B.line}`, boxShadow: '0 14px 30px -18px rgba(15,23,42,.35)' }} />
                  {im.caption && <figcaption style={{ marginTop: 8, color: B.slate, fontSize: 15, textAlign: 'center' }}>{im.caption}</figcaption>}
                </figure>
              ))}
            </div>
            {S.screens.demo?.show && demoUrl && (
              <div style={{ ...card, marginTop: 28, display: 'flex', flexWrap: 'wrap', gap: 18, alignItems: 'center', justifyContent: 'space-between' }}>
                <div>
                  <div style={{ fontWeight: 800, fontSize: 18 }}>Live demo ISP</div>
                  <div style={{ color: B.slate, fontSize: 15 }}>Full of made-up routers and customers. Resets every hour, so click anything.</div>
                </div>
                <div style={{ fontSize: 15 }}>
                  <div><b>Address:</b> <a href={demoUrl} target="_blank" rel="noreferrer" style={{ color: B.deep }}>{S.screens.demo.address}</a></div>
                  {(S.screens.demo.email || S.screens.demo.password) && (
                    <div><b>Email:</b> {S.screens.demo.email} · <b>Password:</b> {S.screens.demo.password}</div>
                  )}
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      {/* pricing */}
      {show.pricing && (
        <section id="pricing" style={{ ...wrap, padding: '72px 24px 30px' }}>
          <h2 style={heading}>{S.pricing.title}</h2>
          {S.pricing.subtitle && <p style={{ ...lead, marginBottom: 24 }}>{S.pricing.subtitle}</p>}
          <div style={{ display: 'flex', justifyContent: 'center', gap: 8, marginBottom: 28 }}>
            {[['usage', 'Pay by use'], ['tier', 'Flat tier']].map(([k, label]) => (
              <button key={k} type="button" onClick={() => setMode(k)}
                      style={{ ...btn, padding: '10px 22px', fontSize: 15, borderRadius: 999, background: mode === k ? B.deep : B.mist, color: mode === k ? '#fff' : B.slate }}>
                {label}
              </button>
            ))}
          </div>
          <div className="vl-grid3">
            {mode === 'usage'
              ? (S.pricing.usageCards ?? []).map((u, i) => (
                <div key={i} style={{ ...card, textAlign: 'center' }}>
                  <div style={{ fontSize: 42, fontWeight: 800, color: B.deep }}>{u.big}</div>
                  <div style={{ fontWeight: 700, marginBottom: 6 }}>{u.title}</div>
                  <div style={{ color: B.slate, fontSize: 15 }}>{u.text}</div>
                </div>
              ))
              : (S.pricing.tiers ?? []).map((t, i) => (
                <div key={i} style={{ ...card, textAlign: 'center' }}>
                  <div style={{ fontSize: 42, fontWeight: 800, color: B.deep }}>{kes(t.price)}</div>
                  <div style={{ fontWeight: 700, marginBottom: 6 }}>a month</div>
                  <div style={{ color: B.slate, fontSize: 15 }}>{t.when}</div>
                </div>
              ))}
          </div>
          {S.pricing.footnote && <p style={{ color: B.slate, fontSize: 14.5, textAlign: 'center', marginTop: 14 }}>{S.pricing.footnote}</p>}

          <div style={{ ...card, marginTop: 34, padding: '28px 30px' }}>
            <h3 style={{ fontSize: 24, fontWeight: 800, margin: '0 0 4px' }}>Work out what it would cost you</h3>
            <p style={{ margin: '0 0 18px', color: B.slate }}>Type in your own numbers. Nothing is saved.</p>
            <div className="vl-grid3" style={{ marginBottom: 20 }}>
              {[['pppoe', 'Active PPPoE customers'], ['avgFee', 'Average monthly fee (KES)'], ['hotspot', 'Hotspot sales a month (KES)']].map(([k, label]) => (
                <label key={k} style={{ display: 'grid', gap: 5, fontSize: 14.5, fontWeight: 700 }}>
                  {label}
                  <input type="number" min="0" value={calc[k]} onChange={(e) => setCalc((x) => ({ ...x, [k]: e.target.value }))}
                         style={{ font: 'inherit', fontWeight: 500, padding: '11px 13px', border: `1.5px solid ${B.line}`, borderRadius: 10 }} />
                </label>
              ))}
            </div>
            <div className="vl-grid2">
              {[['usage', 'Pay by use', fee.usage], ['tier', 'Flat tier', fee.tier]].map(([k, label, amount]) => (
                <div key={k} style={{ padding: '14px 18px', borderRadius: 12, background: cheaper === k ? '#e0f2fe' : B.mist, border: cheaper === k ? `2px solid ${B.sky}` : '2px solid transparent' }}>
                  <div style={{ fontSize: 14, color: B.slate }}>{label}{cheaper === k ? ' · the lower of the two' : ''}</div>
                  <div style={{ fontSize: 30, fontWeight: 800 }}>{kes(amount)} <span style={{ fontSize: 15, fontWeight: 500, color: B.slate }}>a month</span></div>
                </div>
              ))}
            </div>
            <p style={{ margin: '14px 0 0', color: B.slate, fontSize: 15 }}>
              On about {kes(fee.takings)} collected a month, that is roughly {fee.takings ? (best / fee.takings * 100).toFixed(1) : '0'}% of what you take in.
            </p>
          </div>
        </section>
      )}

      {/* countries */}
      {show.countries && (
        <section id="countries" style={{ background: B.mist, padding: '64px 0', marginTop: 40 }}>
          <div style={wrap}>
            <h2 style={heading}>{S.countries.title}</h2>
            {S.countries.subtitle && <p style={{ ...lead, marginBottom: 30 }}>{S.countries.subtitle}</p>}
            <div className="vl-grid2">
              {(S.countries.items ?? []).map((k, i) => (
                <div key={i} style={{ ...card, padding: '16px 20px' }}>
                  <div style={{ fontWeight: 800 }}>{k.name} <span style={{ color: B.slate, fontWeight: 600, fontSize: 14 }}>· {k.currency}</span></div>
                  <div style={{ color: B.slate, fontSize: 15 }}>{k.how}</div>
                </div>
              ))}
            </div>
            <p style={{ textAlign: 'center', marginTop: 24 }}>
              Somewhere else in Africa? <a href={safeHref(`mailto:${c.email}?subject=Vibelink%20in%20my%20country`)} style={{ color: B.deep, fontWeight: 700 }}>Tell us the country</a>.
            </p>
          </div>
        </section>
      )}

      {/* getting started */}
      {show.steps && (
        <section style={{ ...wrap, padding: '64px 24px' }}>
          <h2 style={{ ...heading, marginBottom: 32 }}>{S.steps.title}</h2>
          <div className="vl-grid4">
            {(S.steps.items ?? []).map((st, i) => (
              <div key={i} style={{ ...card, textAlign: 'center' }}>
                <div style={{ width: 44, height: 44, borderRadius: '50%', background: B.sky, color: '#fff', fontWeight: 800, fontSize: 20, display: 'grid', placeItems: 'center', margin: '0 auto 10px' }}>{i + 1}</div>
                <div style={{ fontWeight: 800, fontSize: 18 }}>{st.title}</div>
                <div style={{ color: B.slate, fontSize: 15 }}>{st.text}</div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* faq */}
      {show.faq && (
        <section id="faq" style={{ ...wrap, padding: '0 24px 64px' }}>
          <h2 style={{ ...heading, marginBottom: 24 }}>{S.faq.title}</h2>
          <div style={{ maxWidth: 800, margin: '0 auto', display: 'grid', gap: 10 }}>
            {(S.faq.items ?? []).map((f, i) => (
              <details key={i} style={{ ...card, padding: '14px 20px' }}>
                <summary style={{ fontWeight: 700, cursor: 'pointer', fontSize: 17 }}>{f.q}</summary>
                <p style={{ margin: '8px 0 0', color: B.slate }}>{f.a}</p>
              </details>
            ))}
          </div>
        </section>
      )}

      {/* closing */}
      <section style={{ background: `linear-gradient(135deg, ${B.teal} 0%, ${B.sky} 100%)`, color: '#fff', textAlign: 'center' }}>
        <div style={{ ...wrap, padding: '64px 24px' }}>
          <h2 style={{ fontSize: 38, fontWeight: 800, margin: '0 0 10px', letterSpacing: '-.02em' }}>{S.closing.title}</h2>
          {S.closing.subtitle && <p style={{ fontSize: 18, opacity: .95, margin: '0 0 26px' }}>{S.closing.subtitle}</p>}
          <div style={{ display: 'flex', gap: 14, justifyContent: 'center', flexWrap: 'wrap' }}>
            <button type="button" onClick={register} style={{ ...btn, background: '#fff', color: B.deep }}>{S.hero.primaryCta}</button>
            {c.phone && <a href={phoneLink} style={ghost}>Call {c.phone}</a>}
            {c.whatsapp && <a href={whatsapp} target="_blank" rel="noreferrer" style={ghost}>WhatsApp</a>}
          </div>
        </div>
      </section>

      <footer style={{ background: B.ink, color: '#cbd5e1' }}>
        <div style={{ ...wrap, padding: '24px', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, fontSize: 14 }}>
          <span>
            © {new Date().getFullYear()} {c.company} ·{' '}
            <a href="#cookies" style={{ color: 'inherit' }}
               onClick={(e) => { e.preventDefault(); window.dispatchEvent(new Event('vibelink:cookie-settings')); }}>
              Cookie settings
            </a>
          </span>
          <span>{c.location}{c.email ? <> · <a href={safeHref(`mailto:${c.email}`)} style={{ color: 'inherit' }}>{c.email}</a></> : null}</span>
        </div>
      </footer>
      {/* Talk to us: the round chat button. Not in the admin console's preview of the page (content is passed there). */}
      {!content && <PortalChatBubble me={null} intro="Questions about Vibelink? Ask here: pricing, getting started, the demo, routers or payments. We usually reply within minutes; when we are offline, our assistant answers straight away." />}
    </div>
  );
}
