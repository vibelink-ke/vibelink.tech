/**
 * The sales demo never shares a database with real tenants.
 *
 * It runs as its own API process (the `api-demo` service) on its own Postgres (`db-demo`), on a network of its own with no way out
 * to the internet. Caddy sends demo.<root> there and every other address to the real API. Each side refuses the other's traffic:
 *
 *   - The real API (DEMO_ONLY unset) never resolves the demo subdomain, never creates or reseeds a demo tenant, and does not let a
 *     signup or the admin console take the name.
 *   - The demo API (DEMO_ONLY=1) answers for the demo subdomain only. It rebuilds its own database from schema.sql when it starts
 *     and reseeds the demo every 15 minutes, and runs none of the real background jobs. It refuses to start against a database
 *     whose name does not say "demo", or one that holds any other tenant, so it can never wipe the real one.
 *
 * No imports here: db.js reads this, and everything else reads db.js.
 */
export const DEMO_SUBDOMAIN = 'demo';

export const DEMO_ONLY = /^(1|true|yes)$/i.test(String(process.env.DEMO_ONLY ?? '').trim());

/** Does this API answer for this subdomain? The demo API only for the demo, the real API for everything but the demo. */
export const servesSubdomain = (sub) => (DEMO_ONLY ? sub === DEMO_SUBDOMAIN : sub !== DEMO_SUBDOMAIN);
