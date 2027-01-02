import { pool } from './db.js';

/**
 * The real permission matrix — expanded from Staff.jsx's original ten
 * broad keys into one view/edit/delete row per page, matching what the
 * "Roles & permissions" tab now actually controls. Owner is always true
 * everywhere here on purpose: it's the one role every tenant is guaranteed
 * to have, and a tenant that locks itself out of its own owner account has
 * no other way back in.
 */
export const ROLES = ['owner', 'manager', 'cashier', 'technician', 'support', 'sales'];

const all = (owner = true) => ({ owner, manager: false, cashier: false, technician: false, support: false, sales: false });

export const DEFAULT_PERMISSIONS = {
  'clients.view':    { owner: true, cashier: true,  technician: true,  support: true,  sales: true },
  'clients.create':  { owner: true, cashier: true,  technician: false, support: false, sales: true },
  'clients.edit':    { owner: true, cashier: false, technician: false, support: true,  sales: false },
  'clients.import':  { owner: true, cashier: false, technician: false, support: false, sales: false },
  'clients.suspend': { owner: true, cashier: true,  technician: false, support: false, sales: false },
  'clients.delete':  { owner: true, cashier: false, technician: false, support: false, sales: false },
  // Real money moving with no payment behind it — same trust level as
  // payments.apply, not clients.edit (which a cashier can't touch either).
  'clients.wallet_adjust': { owner: true, cashier: true,  technician: false, support: false, sales: false },
  // Every PPPoE account's positive wallet to 0 in one go. Owner only: it wipes credit across the whole client base.
  'clients.wallet_clear_all': { owner: true, cashier: false, technician: false, support: false, sales: false },
  // Extends service for free, in bulk, across however many accounts are
  // named — a bigger blast radius than one wallet adjustment on one
  // account, so owner-only by default rather than matching wallet_adjust.
  'clients.compensate': { owner: true, cashier: false, technician: false, support: false, sales: false },
  // A customer's own login credential, not their account data — the same
  // trust level as viewing one (owner-only, same as the credentials read
  // this sits beside), not general clients.edit.
  // Drops a customer's connection and re-syncs their login and speed so their router dials back in fresh: harmless to the account,
  // so every staff role that works with customers has it. A customer can do the same for their own line from their portal.
  'clients.refresh_network': { owner: true, cashier: true,  technician: true,  support: true,  sales: false },
  'clients.reset_portal_password': { owner: true, cashier: false, technician: false, support: false, sales: false },
  // Financial documents — same trust level as applying a payment.
  'clients.invoices': { owner: true, cashier: true,  technician: false, support: false, sales: false },
  // Credit an invoice down (a credit note with a reason). Owner only by default: it reduces revenue.
  'invoices.credit_note': { owner: true, cashier: false, technician: false, support: false, sales: false },

  'routers.view':      { owner: true, cashier: false, technician: true,  support: false, sales: false },
  'routers.edit':      { owner: true, cashier: false, technician: true,  support: false, sales: false },
  'routers.configure': { owner: true, cashier: false, technician: true,  support: false, sales: false },
  'routers.delete':    all(),
  // Load sharing and failover across internet links: a wrong gateway takes every customer on the router offline, so not the technician's by default.
  'routers.balance':   { owner: true, cashier: false, technician: false, support: false, sales: false },

  'tariffs.view':    { owner: true, cashier: true,  technician: true,  support: true,  sales: true },
  'tariffs.create':  all(),
  'tariffs.edit':    all(),
  'tariffs.delete':  all(),

  'hotspot.view':     { owner: true, cashier: true,  technician: true,  support: true,  sales: false },
  'hotspot.edit':     { owner: true, cashier: false, technician: true,  support: false, sales: false },
  'hotspot.vouchers': { owner: true, cashier: true,  technician: true,  support: false, sales: false },
  'hotspot.delete':   { owner: true, cashier: false, technician: true,  support: false, sales: false },
  'hotspot.compensate': { owner: true, cashier: false, technician: false, support: false, sales: false },
  // Photo and video adverts on the hotspot login page: what every guest sees, so the same people who edit the page.
  'hotspot.ads':      { owner: true, cashier: false, technician: true,  support: false, sales: false },
  // The map's drawn network (fibre and wireless): anyone who works the network can see it; drawing is for those who build it.
  'network.view': { owner: true, cashier: true,  technician: true,  support: true,  sales: false },
  'network.edit': { owner: true, cashier: false, technician: true,  support: false, sales: false },
  // API keys for SkyPlan: whoever holds one can read (and, if made so, change) the whole network design, so it is the owner's.
  'apikeys.manage': { owner: true, cashier: false, technician: false, support: false, sales: false },
  'security.manage': { owner: true, cashier: false, technician: false, support: false, sales: false },
  'links.view':      { owner: true, cashier: false, technician: true,  support: true,  sales: false },
  'chaining.view':   { owner: true, cashier: false, technician: true,  support: true,  sales: false },
  'chaining.manage': { owner: true, cashier: false, technician: true,  support: false, sales: false },
  'chaining.restart_port': { owner: true, cashier: false, technician: true, support: false, sales: false },
  // The chat assistant that answers visitors who paid and have no code: turning it on or off.
  'chatbot.manage':  { owner: true, cashier: false, technician: false, support: true,  sales: false },
  // Contact log on leads and tickets: recording a call/SMS/visit and its outcome, and seeing everyone's follow-ups and the team report.
  'contacts.log':      { owner: true, cashier: false, technician: true, support: true, sales: true },
  'contacts.view_all': { owner: true, cashier: false, technician: false, support: true, sales: false },
  'links.manage':    { owner: true, cashier: false, technician: true,  support: false, sales: false },
  // SmartOLT: seeing the ONUs, and acting on them (reboot, enable/disable, authorise, connecting the account).
  'smartolt.view':   { owner: true, cashier: false, technician: true,  support: true,  sales: false },
  'smartolt.manage': { owner: true, cashier: false, technician: true,  support: false, sales: false },
  // TR-069: seeing customer devices (routers/ONUs on our own ACS), and acting on them (WiFi, PPPoE, reboot, reset, link).
  'tr069.view':   { owner: true, cashier: false, technician: true,  support: true,  sales: false },
  'tr069.manage': { owner: true, cashier: false, technician: true,  support: false, sales: false },
  // OLTs of any make (olts.js): anyone who works the network can see them and check one; adding and changing them is for technicians.
  'olts.view':    { owner: true, cashier: false, technician: true,  support: true,  sales: false },
  'olts.manage':  { owner: true, cashier: false, technician: true,  support: false, sales: false },

  'tickets.view':    { owner: true, cashier: true,  technician: true,  support: true,  sales: false },
  'tickets.edit':    { owner: true, cashier: false, technician: true,  support: true,  sales: false },
  // The field technician app (/field): jobs, photos, customer look-up, shift. Money is never part of it.
  // The technicians' calendar: seeing it (a technician sees their own visits), and booking, moving and cancelling visits.
  'schedule.view':   { owner: true, cashier: false, technician: true,  support: true,  sales: false },
  'schedule.manage': { owner: true, cashier: false, technician: false, support: true,  sales: false },
  'field.use':       { owner: true, cashier: false, technician: true,  support: false, sales: false },
  // The sales team app (/sales): a rep's own leads, coverage checks, door-to-door visits and the team board.
  'sales.use':       { owner: true, cashier: false, technician: false, support: false, sales: true },
  // Every rep's month against their target, commission included, and setting the targets.
  'sales.team':      { owner: true, cashier: false, technician: false, support: false, sales: false },
  // Where the team is right now (only while they are on shift).
  'field.locations': { owner: true, cashier: false, technician: false, support: false, sales: false },
  // Changing a customer's WiFi name and password from the technician app.
  'field.change_wifi': { owner: true, cashier: false, technician: true, support: false, sales: false },
  'field.update_location': { owner: true, cashier: false, technician: true, support: false, sales: false },
  'field.view_credentials': { owner: true, cashier: false, technician: true, support: false, sales: false },
  // Closing a ticket normally needs a photo of the finished work; these roles work from the office.
  'tickets.close_without_photo': { owner: true, cashier: true, technician: false, support: true, sales: false },
  // One job at a time, oldest first (ticket-queue.js): roles with this may start any ticket regardless. Office support juggles calls.
  'tickets.skip_queue': { owner: true, cashier: false, technician: false, support: true, sales: false },
  'tickets.delete':  all(),
  // Flag a ticket as escalated (texts whoever its SLA policy names, or the owner).
  'tickets.escalate': { owner: true, cashier: false, technician: true, support: true, sales: false },
  // The whole team's job board — every ticket, who it is assigned to, how far along it is. Owner-level: a
  // technician's or support agent's own queue (tickets.view) is theirs to see; watching everyone's workload
  // at once is a management view, same trust level as routers.delete or staff.manage_permissions.
  'tickets.view_team': all(),

  // Revenue/MRR reporting — same trust level as payments.view, since it's
  // the same underlying money figures rolled up rather than itemized.
  'analytics.view': { owner: true, cashier: true, technician: false, support: false, sales: false },

  // Gates only the Dashboard's own revenue tiles (collected today, PPPoE
  // income, the collections chart, KES-at-risk) — everything else on the
  // page (online count, tickets, automation feed) stays visible to anyone
  // who can reach the Dashboard at all. Same default as payments.view: it
  // is the same class of figure, just surfaced on a different screen.
  'dashboard.finance': { owner: true, cashier: true, technician: false, support: false, sales: false },

  'leads.view':      { owner: true, cashier: false, technician: false, support: false, sales: true },
  'leads.create':    { owner: true, cashier: false, technician: true, support: false, sales: true },
  'leads.edit':      { owner: true, cashier: false, technician: false, support: false, sales: true },
  'leads.delete':    all(),
  // The public sign-up page: opening it and setting the installation fee is the owner's call.
  'signup.manage':   all(),
  // The wording of the agreement customers sign at installation.
  'agreements.manage': all(),

  'messaging.view':      { owner: true, cashier: true,  technician: false, support: true,  sales: false },
  'messaging.send':      { owner: true, cashier: false, technician: false, support: true,  sales: false },
  // Bulk is its own key, not folded into messaging.send — one bad template
  // sent to one customer is a mistake; the same mistake sent to the whole
  // base is an incident, so it gets its own, narrower default.
  'messaging.send_bulk': { owner: true, cashier: false, technician: false, support: false, sales: false },

  'kb.view':         { owner: true, cashier: true,  technician: true,  support: true,  sales: true },
  'kb.edit':         { owner: true, cashier: false, technician: true,  support: true,  sales: false },
  'kb.delete':       all(),

  'payments.view':   { owner: true, cashier: true,  technician: false, support: false, sales: false },
  'payments.apply':  { owner: true, cashier: true,  technician: false, support: false, sales: false },
  'payments.edit':   all(),
  'payments.request_payout': { owner: true, cashier: true,  technician: false, support: false, sales: false },
  // Pushes a real M-Pesa prompt to an arbitrary handset — same trust level
  // as applying a payment, not something a technician or support role needs.
  'payments.stk': { owner: true, cashier: true,  technician: false, support: false, sales: false },

  // Its own page/keys, not folded into payments.* — a tenant may want a
  // cashier who can view and apply day-to-day payments without also being
  // able to see or change gateway API credentials (view) or which paybill
  // a router settles into (edit), so this needs to be grantable
  // independently rather than riding along with the general Payments page.
  'payment_gateways.view': { owner: true, cashier: true,  technician: false, support: false, sales: false },
  'payment_gateways.edit': all(),

  // Which of the tenant's paybills a given router's payments actually
  // settle into — same reasoning as payment_gateways above: a payment-
  // routing decision, not general payments viewing, so it gets its own
  // page in the matrix rather than sharing payments.*.
  'site_profiles.view': { owner: true, cashier: true,  technician: false, support: false, sales: false },
  'site_profiles.edit': all(),

  // A referral commission is a real payout — the same trust level as
  // payments.request_payout, deliberately not leads.edit: a sales rep who
  // manages their own referral sources should not also be the one who
  // authorizes paying them.
  'referrers.manage': { owner: true, cashier: true,  technician: false, support: false, sales: false },

  // Hotspot loyalty points: seeing the balances is for anyone who serves customers; changing the rules, redeeming and
  // adjusting points spends the business's money, so it is owner-level by default.
  'loyalty.view':   { owner: true, cashier: true,  technician: false, support: true,  sales: false },
  'loyalty.manage': all(),

  // Hotspot visitor wallets (money visitors paid ahead): seeing them is for anyone who serves customers; changing the rules or
  // a balance by hand is the business's money, so it is owner-level by default.
  'visitor_wallets.view':   { owner: true, cashier: true,  technician: false, support: true,  sales: false },
  'visitor_wallets.manage': all(),

  'staff.view':               all(),
  'staff.create':             all(),
  'staff.edit':               all(),
  'staff.delete':             all(),
  // Separate from staff.edit on purpose — someone allowed to fix a
  // colleague's phone number is not automatically someone who should be
  // able to grant themselves (or anyone else) more access than they have.
  'staff.manage_permissions': all(),

  // The audit log names people and what they changed, so it is owner-level; the issues list (what failed or
  // did not match) is operational, so the people who fix those things see it too.
  'audit.view':  all(),
  'issues.view': { owner: true, cashier: true,  technician: true,  support: true,  sales: false },

  'settings.view':   { owner: true, cashier: true,  technician: false, support: false, sales: false },
  'settings.edit':   all(),
  // Connecting a WhatsApp number speaks for the business to every customer: owner-level by default.
  'whatsapp.manage': all(),
  // Asking the platform for help: anyone on the team can by default.
  'platform_support.chat': { owner: true, manager: true, cashier: true, technician: true, support: true, sales: true },

  // A technician is the one actually carrying/installing the gadget, so
  // create/edit is theirs by default; deleting a record (as opposed to
  // marking it retired/returned) is owner-only, same reasoning as
  // clients.delete — a record vanishing outright is harder to notice went
  // wrong than one that just changed status.
  'inventory.view':   { owner: true, cashier: false, technician: true,  support: false, sales: false },
  'inventory.create': { owner: true, cashier: false, technician: true,  support: false, sales: false },
  'inventory.edit':   { owner: true, cashier: false, technician: true,  support: false, sales: false },
  'inventory.delete': all(),

  'expenses.view':    { owner: true, cashier: true,  technician: false, support: false, sales: false },
  'expenses.edit':    { owner: true, cashier: true,  technician: false, support: false, sales: false },
  // Approving your own logged expense for payment is the same trust level
  // as payments.apply, not expenses.edit — a cashier can log a fuel receipt,
  // only an owner signs off on it actually getting paid.
  'expenses.approve': { owner: true, cashier: false, technician: false, support: false, sales: false },
  // Sends the money: an approved expense is paid out of the M-Pesa paybill. Separate from approving it.
  'expenses.pay': { owner: true, cashier: false, technician: false, support: false, sales: false },
  'expenses.pay_approve': { owner: true, cashier: false, technician: false, support: false, sales: false },
  // Suppliers and monthly bills sit beside the expense log and follow it:
  // the same people who can log an expense can manage who they pay and what
  // recurs. Approving and paying what a bill produces is still expenses.approve.
  'suppliers.view': { owner: true, cashier: true,  technician: false, support: false, sales: false },
  'suppliers.edit': { owner: true, cashier: true,  technician: false, support: false, sales: false },
  'bills.view':     { owner: true, cashier: true,  technician: false, support: false, sales: false },
  'bills.edit':     { owner: true, cashier: true,  technician: false, support: false, sales: false },
  // What the business earns and keeps is the owner's to see; a cashier who
  // logs expenses does not automatically get the whole profit picture.
  'profitloss.view': { owner: true, cashier: false, technician: false, support: false, sales: false },
  // The tenant's own licence: what they owe the platform, and paying it. Owner only —
  // it is the account holder's money and the account holder's licence.
  'billing.view': { owner: true, cashier: false, technician: false, support: false, sales: false },
  'billing.pay':  { owner: true, cashier: false, technician: false, support: false, sales: false },

  // Clocking in and out is everyone's: the attendance register is only as good as the people on it.
  'attendance.clock':  { owner: true, cashier: true,  technician: true,  support: true,  sales: true },
  'attendance.view':   { owner: true, cashier: false, technician: false, support: false, sales: false },
  'attendance.manage': { owner: true, cashier: false, technician: false, support: false, sales: false },
  'leave.request': { owner: true, cashier: true,  technician: true,  support: true,  sales: true },
  'leave.approve': { owner: true, cashier: false, technician: false, support: false, sales: false },
  'documents.sign':   { owner: true, cashier: true,  technician: true,  support: true,  sales: true },
  'staff.own_id':     { owner: true, cashier: true,  technician: true,  support: true,  sales: true },
  'documents.manage': { owner: true, cashier: false, technician: false, support: false, sales: false },
  'hr.view': { owner: true, cashier: false, technician: false, support: false, sales: false },
  'hr.edit': { owner: true, cashier: false, technician: false, support: false, sales: false },
  // Drafting a payroll run (who's on it, salary/commission/bonus lines) is
  // separate from approving and actually disbursing it — the same
  // propose-then-approve split as expenses.edit/expenses.approve, but
  // owner-only on both ends here since this moves real salary money, not
  // one line at a time.
  'payroll.create':  { owner: true, cashier: false, technician: false, support: false, sales: false },
  'payroll.approve': { owner: true, cashier: false, technician: false, support: false, sales: false },
  // Clearing out what was never paid: an approved or rejected expense, or a payroll run whose period is over and
  // that nobody was paid from. Owner only — a record of money owed disappearing is the owner's call.
  'expenses.delete': { owner: true, cashier: false, technician: false, support: false, sales: false },
  'payroll.delete':  { owner: true, cashier: false, technician: false, support: false, sales: false },
};

/**
 * A manager runs the business day to day: everything an owner can do except the
 * account holder's own money and the keys to the account — the licence and
 * billing, profit & loss, payouts, payment-gateway credentials, payroll, deleting
 * staff, and changing who is allowed what. Those stay owner-only unless the
 * owner grants them in Staff & Roles.
 */
const MANAGER_WITHOUT = new Set([
  'billing.view', 'billing.pay', 'profitloss.view', 'payments.request_payout', 'payment_gateways.edit',
  'payroll.create', 'payroll.approve', 'staff.delete', 'staff.manage_permissions', 'expenses.delete', 'payroll.delete', 'clients.wallet_clear_all',
]);
for (const [key, row] of Object.entries(DEFAULT_PERMISSIONS)) {
  row.manager = row.owner !== false && !MANAGER_WITHOUT.has(key);
}

export const PERMISSION_META = [
  { key: 'clients.view',    page: 'Clients',          action: 'View' },
  { key: 'clients.create',  page: 'Clients',          action: 'Create' },
  { key: 'clients.edit',    page: 'Clients',          action: 'Edit' },
  { key: 'clients.import',  page: 'Clients',          action: 'Import clients from a file (with their logins, expiry dates and balances)' },
  { key: 'clients.suspend', page: 'Clients',          action: 'Pause / suspend / resume' },
  { key: 'clients.delete',  page: 'Clients',          action: 'Delete' },
  { key: 'clients.wallet_adjust', page: 'Clients',    action: 'Adjust wallet balance' },
  { key: 'clients.wallet_clear_all', page: 'Clients', action: 'Clear every positive balance to 0' },
  { key: 'clients.compensate', page: 'Clients',       action: 'Compensate (extend free, in bulk)' },
  { key: 'clients.refresh_network', page: 'Clients', action: "Refresh a customer's network (reconnect their line)" },
  { key: 'clients.reset_portal_password', page: 'Clients', action: "Reset a customer's portal password" },
  { key: 'clients.invoices', page: 'Clients',         action: 'Create / edit / delete invoices' },
  { key: 'invoices.credit_note', page: 'Clients',     action: 'Issue a credit note against an invoice' },
  { key: 'routers.view',      page: 'Routers',         action: 'View' },
  { key: 'routers.edit',      page: 'Routers',         action: 'Edit' },
  { key: 'routers.configure', page: 'Routers',         action: 'Push config to a router' },
  { key: 'routers.delete',    page: 'Routers',         action: 'Delete' },
  { key: 'routers.balance',   page: 'Routers',         action: 'Internet links: load sharing and failover' },
  { key: 'tariffs.view',   page: 'Internet tariffs', action: 'View' },
  { key: 'tariffs.create', page: 'Internet tariffs', action: 'Create' },
  { key: 'tariffs.edit',   page: 'Internet tariffs', action: 'Edit' },
  { key: 'tariffs.delete', page: 'Internet tariffs', action: 'Delete' },
  { key: 'hotspot.view',     page: 'Hotspot', action: 'View' },
  { key: 'hotspot.edit',     page: 'Hotspot', action: 'Edit settings' },
  { key: 'hotspot.vouchers', page: 'Hotspot', action: 'Generate vouchers' },
  { key: 'hotspot.delete',   page: 'Hotspot', action: 'Delete / void vouchers' },
  { key: 'hotspot.compensate', page: 'Hotspot', action: 'Compensate vouchers (add time)' },
  { key: 'hotspot.ads', page: 'Hotspot', action: 'Add, change and remove login page adverts' },
  { key: 'network.view', page: 'Map', action: 'View the network drawn on the map' },
  { key: 'network.edit', page: 'Map', action: 'Draw / edit the network (fibre and wireless)' },
  { key: 'apikeys.manage', page: 'Settings', action: 'Make and revoke API keys (SkyPlan)' },
  { key: 'chaining.view', page: 'Router chaining', action: 'View' },
  { key: 'chaining.manage', page: 'Router chaining', action: 'Scan, add, rename, ignore and remove chained routers' },
  { key: 'chaining.restart_port', page: 'Router chaining', action: 'Restart the router port a chained device is plugged into (cuts everything on that port for a few seconds)' },
  { key: 'chatbot.manage', page: 'Live support', action: 'Turn the chat assistant on or off' },
  { key: 'links.view', page: 'Shared links', action: 'View' },
  { key: 'links.manage', page: 'Shared links', action: 'Add, edit and delete links, and put customers on them' },
  { key: 'security.manage', page: 'Settings', action: 'Anti-tunnel protection and closing routers\' management access' },
  { key: 'smartolt.view', page: 'SmartOLT', action: 'View ONUs and their status' },
  { key: 'smartolt.manage', page: 'SmartOLT', action: 'Connect, reboot, enable/disable, link and authorise ONUs' },
  { key: 'tr069.view', page: 'TR-069', action: 'View customer devices and their status' },
  { key: 'tr069.manage', page: 'TR-069', action: 'Set WiFi/PPPoE, reboot, factory reset and link devices' },
  { key: 'olts.view', page: 'OLTs', action: 'View OLTs, their status and clients' },
  { key: 'olts.manage', page: 'OLTs', action: 'Add, change and remove OLTs, set up SNMP, and link ONUs to clients' },
  { key: 'tickets.view',   page: 'Tickets', action: 'View' },
  { key: 'tickets.edit',   page: 'Tickets', action: 'Edit / assign' },
  { key: 'schedule.view',  page: 'Schedule', action: 'View the schedule (technicians see their own visits)' },
  { key: 'schedule.manage', page: 'Schedule', action: 'Book, move and cancel visits' },
  { key: 'field.use',      page: 'Field app', action: 'Use the technician app' },
  { key: 'sales.use',      page: 'Sales app', action: 'Use the sales team app' },
  { key: 'sales.team',     page: 'Sales app', action: "See every rep's results and commission, and set targets" },
  { key: 'field.locations', page: 'Field app', action: 'See where technicians are' },
  { key: 'field.update_location', page: 'Field app', action: "Update a customer's location from the field" },
  { key: 'field.change_wifi', page: 'Field app', action: "Change a customer's WiFi name and password" },
  { key: 'field.view_credentials', page: 'Field app', action: "See a customer's PPPoE username and password (read-only)" },
  { key: 'tickets.close_without_photo', page: 'Tickets', action: 'Close a job without a photo' },
  { key: 'tickets.skip_queue', page: 'Tickets', action: 'Start a ticket while another is in progress or an older one is waiting (otherwise one job at a time, oldest first)' },
  { key: 'tickets.delete', page: 'Tickets', action: 'Delete' },
  { key: 'tickets.escalate', page: 'Tickets', action: 'Escalate a ticket' },
  { key: 'tickets.view_team', page: 'Tickets', action: 'See every job across the team (Team jobs)' },
  { key: 'analytics.view', page: 'Analytics', action: 'View' },
  { key: 'dashboard.finance', page: 'Dashboard', action: 'View revenue figures' },
  { key: 'leads.view',     page: 'Leads', action: 'View' },
  { key: 'leads.create',   page: 'Leads', action: 'Create' },
  { key: 'leads.edit',     page: 'Leads', action: 'Edit' },
  { key: 'leads.delete',   page: 'Leads', action: 'Delete' },
  { key: 'contacts.log', page: 'Leads & tickets', action: 'Log a contact (call, SMS, visit…) with its outcome and next step' },
  { key: 'contacts.view_all', page: 'Leads & tickets', action: "See everyone's follow-ups and the team contact report" },
  { key: 'signup.manage',  page: 'Leads', action: 'Open online sign-up and set the installation fee' },
  { key: 'agreements.manage', page: 'Installations', action: 'Edit the service agreement wording' },
  { key: 'messaging.view',      page: 'Messaging', action: 'View history' },
  { key: 'messaging.send',      page: 'Messaging', action: 'Send' },
  { key: 'messaging.send_bulk', page: 'Messaging', action: 'Send bulk' },
  { key: 'kb.view',   page: 'Knowledge base', action: 'View' },
  { key: 'kb.edit',   page: 'Knowledge base', action: 'Edit / publish' },
  { key: 'kb.delete', page: 'Knowledge base', action: 'Delete' },
  { key: 'payments.view',  page: 'Payments', action: 'View' },
  { key: 'payments.apply', page: 'Payments', action: 'Apply / match' },
  { key: 'payments.edit',  page: 'Payments', action: 'Change settlement payout destination' },
  { key: 'payments.request_payout', page: 'Payments', action: 'Request settlement payout' },
  { key: 'payments.stk', page: 'Payments',            action: 'Push STK to a handset' },
  { key: 'payment_gateways.view', page: 'Payment gateways', action: 'View' },
  { key: 'payment_gateways.edit', page: 'Payment gateways', action: 'Add / edit / delete / reveal credentials' },
  { key: 'site_profiles.view', page: 'Site payment profiles', action: 'View' },
  { key: 'site_profiles.edit', page: 'Site payment profiles', action: 'Create / edit / delete' },
  { key: 'referrers.manage', page: 'Referrers',        action: 'Create / edit / delete / mark commission paid' },
  { key: 'staff.view',               page: 'Staff & roles', action: 'View' },
  { key: 'staff.create',             page: 'Staff & roles', action: 'Invite' },
  { key: 'staff.edit',               page: 'Staff & roles', action: 'Edit' },
  { key: 'staff.delete',             page: 'Staff & roles', action: 'Delete' },
  { key: 'staff.manage_permissions', page: 'Staff & roles', action: 'Change the permission matrix' },
  { key: 'audit.view',  page: 'Audit log', action: 'View who did what' },
  { key: 'loyalty.view',   page: 'Loyalty', action: 'View points and rewards' },
  { key: 'loyalty.manage', page: 'Loyalty', action: 'Change the rules, redeem and adjust points' },
  { key: 'visitor_wallets.view',   page: 'Visitor wallets', action: 'View wallets and their history' },
  { key: 'visitor_wallets.manage', page: 'Visitor wallets', action: 'Turn the wallet on or off, set limits and adjust a balance' },
  { key: 'issues.view', page: 'Issues',    action: 'View failed and unmatched things' },
  { key: 'settings.view', page: 'Settings', action: 'View' },
  { key: 'settings.edit', page: 'Settings', action: 'Edit' },
  { key: 'whatsapp.manage', page: 'WhatsApp', action: 'Connect, test or disconnect the WhatsApp number' },
  { key: 'platform_support.chat', page: 'Talk to support', action: 'Chat with the platform support team' },
  { key: 'inventory.view',   page: 'Inventory', action: 'View' },
  { key: 'inventory.create', page: 'Inventory', action: 'Create' },
  { key: 'inventory.edit',   page: 'Inventory', action: 'Edit' },
  { key: 'inventory.delete', page: 'Inventory', action: 'Delete' },
  { key: 'expenses.view',    page: 'Expenses', action: 'View' },
  { key: 'expenses.edit',    page: 'Expenses', action: 'Create / edit' },
  { key: 'expenses.approve', page: 'Expenses', action: 'Approve for payment' },
  { key: 'expenses.pay', page: 'Expenses', action: 'Request an M-Pesa payment' },
  { key: 'expenses.pay_approve', page: 'Expenses', action: 'Approve an M-Pesa payment (not your own)' },
  { key: 'expenses.delete', page: 'Expenses', action: 'Delete an unpaid approved or rejected expense' },
  { key: 'suppliers.view',   page: 'Suppliers', action: 'View' },
  { key: 'suppliers.edit',   page: 'Suppliers', action: 'Create / edit' },
  { key: 'bills.view',       page: 'Monthly bills', action: 'View' },
  { key: 'bills.edit',       page: 'Monthly bills', action: 'Create / edit' },
  { key: 'profitloss.view',  page: 'Profit & loss', action: 'View' },
  { key: 'billing.view',     page: 'Licence & billing', action: 'View' },
  { key: 'billing.pay',      page: 'Licence & billing', action: 'Pay' },
  { key: 'attendance.clock',  page: 'Attendance', action: 'Clock in and out' },
  { key: 'attendance.view',   page: 'Attendance', action: "See everyone's attendance, lateness and hours" },
  { key: 'attendance.manage', page: 'Attendance', action: 'Correct attendance records and set start times' },
  { key: 'leave.request', page: 'Leave', action: 'Ask for leave and see own balance' },
  { key: 'leave.approve', page: 'Leave', action: "Approve or decline the team's leave" },
  { key: 'staff.own_id', page: 'Staff & roles', action: 'Show own staff ID on the phone' },
  { key: 'documents.sign', page: 'Documents', action: 'Read and sign staff documents, and download own signed copies' },
  { key: 'documents.manage', page: 'Documents', action: "Write staff documents and contracts, and see everyone's signatures" },
  { key: 'hr.view', page: 'HR', action: 'View staff pay/employment details' },
  { key: 'hr.edit', page: 'HR', action: 'Edit staff pay/employment details' },
  { key: 'payroll.create',  page: 'HR', action: 'Draft a payroll run' },
  { key: 'payroll.approve', page: 'HR', action: 'Approve / disburse a payroll run' },
  { key: 'payroll.delete',  page: 'HR', action: 'Delete an unpaid run after its period' },
];

/** The full matrix for a tenant — defaults with any saved overrides applied on top. */
export async function loadPermissions(tenantId) {
  const matrix = JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS));
  const { rows } = await pool.query(
    'select role, perm_key, allowed from role_permissions where tenant_id=$1', [tenantId]);
  for (const r of rows) {
    if (!matrix[r.perm_key]) matrix[r.perm_key] = {};
    matrix[r.perm_key][r.role] = r.allowed;
  }
  return matrix;
}

export async function savePermissions(tenantId, matrix) {
  const c = await pool.connect();
  try {
    await c.query('begin');
    for (const [key, byRole] of Object.entries(matrix)) {
      if (!DEFAULT_PERMISSIONS[key]) continue;   // ignore anything not a real key
      for (const role of ROLES) {
        if (!(role in byRole)) continue;
        // Owner is never actually stored as deniable — see the comment on
        // DEFAULT_PERMISSIONS on why a tenant can never lock itself out of
        // its own owner role.
        if (role === 'owner') continue;
        await c.query(
          `insert into role_permissions (tenant_id, role, perm_key, allowed)
           values ($1,$2,$3,$4)
           on conflict (tenant_id, role, perm_key) do update set allowed=excluded.allowed`,
          [tenantId, role, key, !!byRole[role]]);
      }
    }
    await c.query('commit');
  } catch (e) {
    await c.query('rollback');
    throw e;
  } finally {
    c.release();
  }
}

/** True if `role` (or a platform-owner session) has `key`, defaults included. */
export async function hasPermission(tenantId, role, key) {
  if (role === 'owner') return true;
  const { rows: [row] } = await pool.query(
    'select allowed from role_permissions where tenant_id=$1 and role=$2 and perm_key=$3',
    [tenantId, role, key]);
  if (row) return row.allowed;
  return !!DEFAULT_PERMISSIONS[key]?.[role];
}

/**
 * Express middleware gate, parallel to requireRole() but checked against
 * the actual saved/overridable matrix instead of a fixed role list.
 * is_super_admin always passes, same as requireRole.
 */
export function requirePermission(key) {
  return async (req, res, next) => {
    if (req.session?.is_super_admin) return next();
    try {
      const ok = await hasPermission(req.tenant.id, req.session?.role, key);
      if (ok) return next();
      res.status(403).json({ error: `Your role does not have "${key}" permission.` });
    } catch (e) {
      next(e);
    }
  };
}
