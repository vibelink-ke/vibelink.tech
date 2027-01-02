import React, { lazy, Suspense, useEffect } from 'react';
import { PageShimmer, installPressGlow, installScrollShadow } from './ui/motion';
import './theme/glass.css';
import './theme/pages.css';
import './theme/interactions.css';
import Footer from './app/Footer';
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import Sidebar from './app/Sidebar';
import Topbar from './app/Topbar';
import Toast from './app/Toast';
import UpdateAvailableBanner from './app/UpdateAvailableBanner';
import HolidayBanner from './app/HolidayBanner';
import SupportBubble from './app/SupportBubble';
import AuthGate from './app/AuthGate';
import ResetPassword from './app/ResetPassword';
import AcceptInvite from './app/AcceptInvite';
import { isPlatformHost } from './app/host';
import LicenceBanner from './app/LicenceBanner';
import ClockInGate from './app/ClockInGate';
import LicenceLocked from './screens/LicenceLocked';
import CustomerPortal from './screens/CustomerPortal';
import VerifyStaff from './screens/VerifyStaff';
import InvoiceView from './screens/InvoiceView';
import WebClientPortal from './screens/WebClientPortal';
import { useMediaQuery } from './app/useMediaQuery';
import { useStore } from './state/store';
import { api } from './api/client';
import { color, font } from './theme/tokens';

import Dashboard from './screens/Dashboard';
import Experience from './screens/Experience';
import Clients from './screens/Clients';
import ClientDetail from './screens/ClientDetail';
import AddClient from './screens/AddClient';
import Networks from './screens/Networks';
import Tariffs from './screens/Tariffs';
import Routers from './screens/Routers';
import RouterDetails from './screens/RouterDetails';
import Tickets from './screens/Tickets';
import Schedule from './screens/Schedule';
import PaymentsHub from './screens/PaymentsHub';
import PaymentMethods from './screens/PaymentMethods';
import Settings from './screens/Settings';
import ErrorBoundary from './ui/boundary';

/**
 * Screens fetched when first opened, not on every load.
 *
 * The whole app was one 604 kB bundle, so opening Clients also downloaded the
 * map library, the platform monitor and every screen a tenant may never touch.
 * On a phone on mobile data that is the difference between a slow app and a
 * usable one.
 *
 * What an operator uses hourly — clients, payments, routers — stays in the main
 * bundle: splitting those would trade a slow first load for a pause every time
 * they move between them.
 */
const Landing = lazy(() => import('./screens/Landing'));
const HolidayDecor = lazy(() => import('./ui/HolidayDecor'));
const Licence = lazy(() => import('./screens/Licence'));
const Hotspot = lazy(() => import('./screens/Hotspot'));
const Fup = lazy(() => import('./screens/Fup'));
const MapScreen = lazy(() => import('./screens/MapHub'));
const Installations = lazy(() => import('./screens/Installations'));
const SmartOlt = lazy(() => import('./screens/SmartOlt'));
const Tr069 = lazy(() => import('./screens/Tr069'));
const Olts = lazy(() => import('./screens/Olts'));
const AuditLog = lazy(() => import('./screens/AuditLog'));
const Issues = lazy(() => import('./screens/Issues'));
const PlatformMonitor = lazy(() => import('./screens/PlatformMonitor'));
const Analytics = lazy(() => import('./screens/Analytics'));
// Leads, My jobs and Team jobs live under one page now (Work.jsx) — no longer imported separately here.
const Work = lazy(() => import('./screens/Work'));
const Messaging = lazy(() => import('./screens/Messaging'));
const LiveSupport = lazy(() => import('./screens/LiveSupport'));
const Outages = lazy(() => import('./screens/Outages'));
const SharedLinks = lazy(() => import('./screens/SharedLinks'));
const Sla = lazy(() => import('./screens/Sla'));
const KnowledgeBase = lazy(() => import('./screens/KnowledgeBase'));
const Inventory = lazy(() => import('./screens/Inventory'));
const Automation = lazy(() => import('./screens/Automation'));
const Tenants = lazy(() => import('./screens/Tenants'));
const WebClients = lazy(() => import('./screens/WebClients'));
const AdminConsole = lazy(() => import('./screens/AdminConsole'));
const SaasRevenue = lazy(() => import('./screens/SaasRevenue'));
const Staff = lazy(() => import('./screens/Staff'));
const Hr = lazy(() => import('./screens/Hr'));
const AttendancePage = lazy(() => import('./screens/AttendancePage'));
const StaffDocuments = lazy(() => import('./screens/StaffDocuments'));
const FieldApp = lazy(() => import('./screens/field/FieldApp'));
const SalesApp = lazy(() => import('./screens/sales/SalesApp'));
const FieldTeam = lazy(() => import('./screens/FieldTeam'));

export default function App() {
  const { dark, glass, session, signIn, reload } = useStore();
  // A ring of light from any button as it is pressed, app-wide (ui/motion.jsx).
  useEffect(() => installPressGlow(), []);
  // The top bar casts a shadow once the page scrolls under it.
  useEffect(() => installScrollShadow(), []);
  const isMobile = useMediaQuery('(max-width: 900px)');
  const { pathname } = useLocation();
  const navigate = useNavigate();

  // A session that resolves while sitting on a deep page (it expired on
  // /clients, or the tab was reopened there) should not sign back in on
  // that same URL — the operator asked to sign in, not to stay put.
  const signInToDashboard = (s, message) => {
    signIn(s, message);
    navigate('/', { replace: true });
  };

  /**
   * Fetch again whenever a screen is opened.
   *
   * Screens read from one store that was loaded when the app started, so
   * opening Clients after taking a payment showed the figures as they were
   * however long ago — correct at the time, wrong now, and indistinguishable
   * from the two. The periodic refresh closed that to thirty seconds; landing
   * on a screen closes it to nothing, which is when it matters, because opening
   * a page is exactly the moment somebody wants to know what it says.
   *
   * Quiet, so screens do not flash their skeletons on every navigation, and
   * keyed on the path so it fires once per screen rather than on every render.
   */
  useEffect(() => {
    if (session) reload({ quiet: true });
  }, [pathname, session, reload]);

  // Browser tab shows the tenant's own company, so someone running two ISPs in
  // two tabs can tell them apart.
  useEffect(() => {
    // The marketing page keeps the descriptive title from index.html — it is
    // what search results show.
    if (isPlatformHost()) return;
    document.title = session?.company ? `${session.company} · Vibelink` : 'Vibelink';
  }, [session?.company]);

  /**
   * The sign-in card itself, before any of that — a staff member typing
   * their password on jovex.vibelink.tech/login was looking at "Vibelink"
   * the whole time, the platform running underneath their own ISP rather
   * than the ISP itself. There is no session yet to read a company name
   * from, but the hostname alone already says which tenant this is, the
   * same fact /hotspot/login already uses to brand the captive portal
   * pre-login — /api/public/brand exists for exactly this, and it fails
   * closed to the undefined default (AuthGate's own "Vibelink") on the
   * platform's marketing domain, where there is no tenant to name at all.
   *
   * The browser-tab icon rides along on the same call. Unlike the sign-in
   * card's name, the icon has to apply everywhere on this hostname, signed
   * in or not — index.html's static favicon.svg was the last thing on any
   * tenant's pages that still said "the platform," not "this ISP," once the
   * title, the sign-in card and every notification already carried their
   * own name. Fetched once per app load rather than gated on session, since
   * the hostname it depends on cannot change mid-session anyway.
   */
  const [tenantBrand, setTenantBrand] = React.useState(null);
  // This address belongs to no ISP (never had one, or the account was deleted).
  const [siteGone, setSiteGone] = React.useState(false);
  useEffect(() => {
    if (isPlatformHost()) return undefined;
    let cancelled = false;
    api.publicBrand().then((b) => {
      if (cancelled) return;
      setTenantBrand(b?.name ?? null);
      if (b?.hasFavicon) {
        let link = document.querySelector('link[rel="icon"]');
        if (!link) {
          link = document.createElement('link');
          link.rel = 'icon';
          document.head.appendChild(link);
        }
        // index.html's own tag declares type="image/svg+xml" for the
        // platform default — left in place, that mismatched type on
        // whatever mime a tenant actually uploaded (PNG, ICO, JPEG…) is
        // enough for some browsers to ignore the icon entirely. Removing it
        // leaves the response's real Content-Type to say what it is.
        link.removeAttribute('type');
        link.href = '/api/public/favicon';
      }
    }).catch((e) => {
      // Only a clear "no such tenant" answer counts — a network blip must not blank the site.
      if (!cancelled && e?.status === 404 && e?.body?.error === 'unknown tenant') setSiteGone(true);
    });
    return () => { cancelled = true; };
  }, []);

  // Customers get their own page, before any staff session is considered. It is
  // a different audience on the same hostname: no sidebar, no admin store, and a
  // cookie the admin routes do not accept. Checked first so a subscriber never
  // sees the staff sign-in card.
  // A deleted (or never existing) ISP's address still reaches this app — the certificate and the
  // wildcard DNS are still there — so say so, rather than showing a sign-in that can never work.
  if (siteGone) {
    const parent = window.location.hostname.split('.').slice(1).join('.');
    return (
      <div style={{ minHeight: 'calc(100vh / var(--z, 1))', display: 'grid', placeItems: 'center', background: '#f5f6f3', padding: 24, fontFamily: "'Inter', system-ui, sans-serif", color: '#161a17' }}>
        <div style={{ maxWidth: 440, textAlign: 'center' }}>
          <h1 style={{ fontSize: 22, margin: '0 0 10px', fontWeight: 600 }}>This site is not available</h1>
          <p style={{ color: '#5a635c', fontSize: 14.5, lineHeight: 1.55, margin: '0 0 18px' }}>
            {window.location.hostname} is not an active account. If you think this is a mistake, please contact your internet provider.
          </p>
          {parent && parent.includes('.') && <a href={`https://${parent}`}>Go to {parent}</a>}
        </div>
      </div>
    );
  }

  if (pathname.startsWith('/customer')) return <CustomerPortal />;

  // A staff ID badge's QR code lands here — a stranger scanning it has no
  // session and never will, so this has to be reachable the same way the
  // customer portal above is.
  if (pathname.startsWith('/verify-staff/')) return <VerifyStaff />;

  // A shared invoice link (SMS/WhatsApp/email) — same reasoning: reachable by
  // whoever holds the link, with no portal session at all.
  if (pathname.startsWith('/invoice/')) return <InvoiceView />;

  // A website client's own page (the link in their messages): services, invoices, Pay now. No session.
  if (pathname.startsWith('/web/')) return <WebClientPortal />;

  // Reachable with no session at all — that is the point of a password
  // reset — so this has to come before the session gate below, not after it.
  if (pathname === '/reset-password') return <ResetPassword />;
  if (pathname === '/accept-invite') return <AcceptInvite />;

  // undefined = the session check has not come back yet. Rendering nothing for
  // that tick avoids flashing the sign-in card at an already-authenticated user.
  if (session === undefined) return null;

  /**
   * The platform's own domain is the marketing site, not a portal.
   *
   * Nobody's customers live here, so there is nothing to sign into: an ISP
   * registers on this domain once and works on their own subdomain every day
   * after. Showing a sign-in card here would reject everyone who tried it.
   */
  if (isPlatformHost()) {
    // <root domain>/admin: the platform owner's console. Sign-in only, and only for the platform owner.
    if (pathname === '/admin' || pathname.startsWith('/admin/')) {
      if (session === null) {
        return (
          <AuthGate
            onSignedIn={(s, m) => { signIn(s, m); navigate('/admin', { replace: true }); }}
            only="login"
            brandName="Vibelink Admin"
            consoleLogin
          />
        );
      }
      return (
        <Suspense fallback={null}>
          <AdminConsole />
        </Suspense>
      );
    }
    if (pathname === '/signup' || pathname === '/register') {
      return <AuthGate onSignedIn={signIn} only="signup" />;
    }

    /**
     * The marketing site, whether or not there is a session.
     *
     * Anyone arriving at vibelink.tech has looked up the company, so that is
     * what they get. Redirecting a signed-in visitor to their portal was wrong
     * for the same reason rendering the app here was: somebody searching for
     * the product should see the product's page, not whichever account happens
     * to be signed in on that browser.
     *
     * Signing in happens on a subdomain — the platform owner's own portal is
     * billing.vibelink.tech like any other tenant's.
     */
    return (
      <Suspense fallback={null}>
        <Landing onRegister={() => { window.location.href = '/signup'; }} />
        <HolidayDecor />
      </Suspense>
    );
  }

  // A tenant's own subdomain: sign in only. Registering a second account from
  // inside a working portal splits an operator's customers across two of them.
  if (session === null) {
    return (
      <AuthGate
        onSignedIn={signInToDashboard}
        only="login"
        {...(tenantBrand ? { brandName: tenantBrand } : {})}
      />
    );
  }

  // An expired licence locks staff out completely: nothing but the licence page.
  // (The platform owner is never locked out.)
  if (session.licenceExpired && !session.superAdmin) return <LicenceLocked />;

  // The sales team app, at /sales for anyone allowed to use it. A sales login opens on it, and can still reach the
  // office pages its role allows (Leads, Clients) from the address bar or 'Back to the office'.
  if (pathname.startsWith('/sales') && (session.perms?.['sales.use'] || session.superAdmin)) {
    return <ClockInGate><Suspense fallback={null}><SalesApp /></Suspense></ClockInGate>;
  }
  if (session.role === 'sales' && !session.superAdmin && session.perms?.['sales.use'] && pathname === '/') {
    return <Navigate to="/sales" replace />;
  }

  // The technician app. A technician login gets nothing else: no office pages, and none of their data
  // is loaded. Anyone else who may use it (the owner, checking on it) reaches it at /field.
  const technicianOnly = session.role === 'technician' && !session.superAdmin;
  if (technicianOnly || (pathname.startsWith('/field') && !pathname.startsWith('/field-team') && session.perms?.['field.use'])) {
    if (technicianOnly && !session.perms?.['field.use']) {
      return <div style={{ padding: 24, fontFamily: font.sans }}>Your login is not set up for the field app. Ask the office to turn on “Use the technician app” for your role.</div>;
    }
    return <Suspense fallback={null}><FieldApp /></Suspense>;
  }

  return (
    <ClockInGate>
    {/* `om-dark` is the mockup's rootClass: it inverts the whole tree, and
        global.css inverts media back so photos stay right side up. */}
    <div
      className={['vl-ui', dark && 'om-dark', glass && 'vl-glass'].filter(Boolean).join(' ') || undefined}
      style={{
        display: 'flex',
        minHeight: 'calc(100vh / var(--z, 1))',
        fontFamily: font.sans,
        color: color.ink,
      }}
    >
      <Sidebar />
      <main style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <Topbar />
        <LicenceBanner />
        {/* 26px of padding either side costs a seventh of a 375px screen, and the
            content is what people came for. Tables and wide cards scroll inside
            themselves rather than pushing the page sideways. */}
        <div
          style={{
            padding: isMobile ? '14px 12px' : 26,
            display: 'flex',
            flexDirection: 'column',
            gap: isMobile ? 14 : 20,
            minWidth: 0,
            overflowX: 'hidden',
          }}
        >
          {/* Lazy screens need this or a route renders nothing while its chunk
              downloads. Deliberately blank rather than a spinner: on a fast
              connection the chunk arrives in a frame or two and a spinner that
              flashes reads as jank. */}
          {/* Keyed on the path so navigating away clears a previous crash. */}
          <ErrorBoundary resetKey={pathname}>
          {/* Shimmer placeholders, but only after 200 ms: on a fast connection the chunk lands first and nothing flashes. */}
          <Suspense fallback={<PageShimmer />}>
            {/* Keyed per section so each move to another page plays its entrance (theme/pages.css). */}
            <div key={pathname.split('/')[1] || 'home'} className="vl-page" style={{ display: 'contents' }}>
            <Routes>
            <Route path="/" element={<Dashboard />} />
            <Route path="/dashboard" element={<Navigate to="/" replace />} />
            <Route path="/clients" element={<Clients />} />
            <Route path="/clients/new" element={<AddClient />} />
            <Route path="/clients/:id" element={<ClientDetail />} />
            <Route path="/hotspot/*" element={<Hotspot />} />
            <Route path="/networks" element={<Networks />} />
            <Route path="/shared-links" element={<SharedLinks />} />
            <Route path="/tariffs" element={<Tariffs />} />
            <Route path="/fair-use" element={<Fup />} />
            <Route path="/routers" element={<Routers />} />
            <Route path="/routers/:id" element={<RouterDetails />} />
            <Route path="/inventory" element={<Inventory />} />
            <Route path="/map" element={<MapScreen />} />
            <Route path="/installations" element={<Installations />} />
            <Route path="/smartolt" element={<SmartOlt />} />
            <Route path="/tr069" element={<Tr069 />} />
            <Route path="/olts" element={<Olts />} />
            <Route path="/audit" element={<AuditLog />} />
            <Route path="/issues" element={<Issues />} />
            <Route path="/platform" element={<PlatformMonitor />} />
            <Route path="/analytics" element={<Analytics />} />
            <Route path="/experience" element={<Experience />} />

            <Route path="/tickets" element={<Tickets />} />
            <Route path="/schedule" element={<Schedule />} />
            <Route path="/work/*" element={<Work />} />
            {/* Old links (bookmarks, anything still pointing at the three separate pages) land on the right tab. */}
            <Route path="/leads" element={<Navigate to="/work" replace />} />
            <Route path="/field-tech" element={<Navigate to="/work/my-jobs" replace />} />
            <Route path="/team-jobs" element={<Navigate to="/work/team-jobs" replace />} />
            <Route path="/messaging" element={<Messaging />} />
            <Route path="/live-support" element={<LiveSupport />} />
            <Route path="/outages" element={<Outages />} />
            <Route path="/sla" element={<Sla />} />
            <Route path="/knowledge-base" element={<KnowledgeBase />} />

            <Route path="/payments/*" element={<PaymentsHub />} />
            <Route path="/payment-methods" element={<PaymentMethods />} />
            <Route path="/site-profiles" element={<Navigate to="/payments/sites" replace />} />
            <Route path="/automation" element={<Automation />} />
            <Route path="/expenses" element={<Navigate to="/payments/expenses" replace />} />
            <Route path="/hr" element={<Hr />} />
            <Route path="/attendance" element={<AttendancePage />} />
            <Route path="/leave" element={<Navigate to="/attendance?tab=leave" replace />} />
            <Route path="/documents" element={<StaffDocuments />} />
            <Route path="/my-id" element={<Navigate to="/documents?tab=id" replace />} />

            <Route path="/tenants" element={<Tenants />} />
            <Route path="/saas-revenue" element={<SaasRevenue />} />
            <Route path="/web-clients" element={<WebClients />} />

            <Route path="/field-team" element={<FieldTeam />} />
            <Route path="/staff" element={<Staff />} />
            <Route path="/settings" element={<Settings />} />
            <Route path="/licence" element={<Licence />} />

            <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
            </div>
          </Suspense>
          </ErrorBoundary>
        </div>
        <Footer company={session.company} />
      </main>
      <Toast />
      <UpdateAvailableBanner />
      <HolidayBanner />
      <SupportBubble />
    </div>
    </ClockInGate>
  );
}
