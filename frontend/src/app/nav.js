/**
 * Sidebar structure, transcribed from the <aside> in BILLING.SYSTEM.dc.html.
 * `count` picks the monospace figure the mockup shows on the right of a row.
 */
export const NAV_SECTIONS = [
  {
    heading: 'OPERATIONS',
    items: [
      { to: '/', label: 'Dashboard', end: true },
      { to: '/clients', label: 'Clients', count: (s) => s.clients.length },
      { to: '/hotspot', label: 'Hotspot', count: (s) => s.vouchers.length },
      { to: '/networks', label: 'Networks' },
      { to: '/shared-links', label: 'Shared links', perm: 'links.view' },
      // The fibre side under one entry: OLTs of any make, SmartOLT and TR-069 devices. The same three pages also have tabs
      // between them (screens/OltTabs.jsx).
      {
        label: 'OLTs',
        children: [
          { to: '/olts', label: 'All OLTs', perm: 'olts.view' },
          // Only for tenants who have connected SmartOLT — plus whoever may set it up.
          { to: '/smartolt', label: 'SmartOLT', perm: 'smartolt.view', feature: 'smartolt', setupPerm: 'smartolt.manage' },
          { to: '/tr069', label: 'TR-069 devices', perm: 'tr069.view' },
        ],
      },
      { to: '/tariffs', label: 'Internet tariffs' },
      { to: '/fair-use', label: 'Fair use policy', count: (s) => s.fupPolicies.length },
      { to: '/routers', label: 'Routers', count: (s) => s.routers.length },
      { to: '/inventory', label: 'Inventory', count: (s) => s.inventory.length },
      { to: '/map', label: 'Map' },
      { to: '/installations', label: 'Installations' },
      // Field team (live positions) and the technician app are one entry: the team page opens the app. Someone with
      // only the app still gets its own line.
      { to: '/field-team', label: 'Field', perm: 'field.locations' },
      { to: '/field', label: 'Field app', perm: 'field.use', hideIfPerm: 'field.locations' },
      { to: '/sales', label: 'Sales app', perm: 'sales.use' },
      { to: '/analytics', label: 'Analytics', perm: 'analytics.view' },
      { to: '/experience', label: 'Customer experience', perm: 'clients.view' },
    ],
  },
  {
    heading: 'SUPPORT',
    items: [
      // Tickets, Live support, Service outages and SLA management collapse
      // under one "Support" group instead of sitting as four separate rows —
      // the same pages, just nested rather than each claiming its own line
      // in an already-long sidebar.
      {
        label: 'Support',
        children: [
          { to: '/tickets', label: 'Tickets', count: (s) => s.tickets.length },
          { to: '/schedule', label: 'Schedule', perm: 'schedule.view' },
          { to: '/live-support', label: 'Live support', dot: true },
          { to: '/outages', label: 'Service outages', count: (s) => s.outages.length },
          { to: '/sla', label: 'SLA management', count: (s) => s.slaPolicies.length },
        ],
      },
      // Referrals lives inside Leads itself now (a "Referrers" tab on the
      // same screen) rather than as a separate page — a referrer is where a
      // lead's "referral" channel actually points, not a separate concern,
      // so one count covers both.
      // Leads, My jobs and Team jobs together, on their own tabs — see Work.jsx. The badge counts leads (its
      // default, first tab), the same way Hotspot's own nav entry counts vouchers, its most-visited tab.
      { to: '/work', label: 'Leads & jobs', count: (s) => s.leads.length + s.referrers.length },
      { to: '/messaging', label: 'Messaging' },
      { to: '/knowledge-base', label: 'Knowledge base', count: (s) => s.articles.length },
    ],
  },
  {
    heading: 'MONEY',
    items: [
      // Payments, Site payment profiles and Expenses are tabs of one page (PaymentsHub.jsx).
      { to: '/payments', label: 'Payments', badge: (s) => s.unmatched.length },
    ],
  },
  {
    heading: 'STAFF',
    items: [
      { to: '/attendance', label: 'Attendance', perm: 'leave.request' },
      { to: '/documents', label: 'Documents', perm: 'documents.sign' },
      { to: '/hr', label: 'HR & payroll' },
    ],
  },
  {
    heading: 'PLATFORM OWNER',
    ownerOnly: true,
    items: [
      { to: '/platform', label: 'Platform monitor' },
      { to: '/tenants', label: 'ISP tenants', count: (s) => s.tenants.length },
      { to: '/saas-revenue', label: 'SaaS revenue' },
      { to: '/web-clients', label: 'Website clients' },
      { to: '/automation', label: 'Automation' },
    ],
  },
  {
    heading: 'SYSTEM',
    items: [
      { to: '/staff', label: 'Staff & roles', count: (s) => s.staff.length },
      { to: '/licence', label: 'Licence & billing', perm: 'billing.view' },
      { to: '/issues', label: 'Issues', perm: 'issues.view' },
      { to: '/audit', label: 'Audit log', perm: 'audit.view' },
      { to: '/settings', label: 'Settings' },
    ],
  },
];
