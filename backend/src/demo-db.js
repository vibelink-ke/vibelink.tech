/**
 * The demo API's own database (see demo-mode.js for why the demo has one).
 *
 * On every start the demo API wipes its database, builds it again from schema.sql (so it always has the same tables as the real
 * one after a deploy, with no migration to run by hand), seeds the demo tenant, and from then on reseeds it every 15 minutes.
 *
 * Wiping a database is the most dangerous thing this code base does, so it checks three times that this is the demo's: the process
 * was started with DEMO_ONLY=1, the database's name says "demo", and the database holds no tenant other than the demo.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cron from 'node-cron';
import { pool } from './db.js';
import { splitStatements } from './sql-split.js';
import { DEMO_ONLY, DEMO_SUBDOMAIN } from './demo-mode.js';

const schemaPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'schema.sql');

function databaseName() {
  try { return decodeURIComponent(new URL(process.env.DATABASE_URL).pathname.slice(1)); } catch { return ''; }
}

/** Throws unless this process is the demo API pointed at a database named for the demo. */
export function assertDemoDatabase() {
  const name = databaseName();
  if (!DEMO_ONLY || !/demo/i.test(name)) {
    throw new Error(`The demo only ever runs in its own database: this process has DEMO_ONLY=${DEMO_ONLY ? '1' : 'unset'} and database "${name}".`);
  }
}

/** Throws when the database holds any tenant but the demo: then it is not the demo's database, whatever it is called. */
async function assertNoRealTenants() {
  const { rows: [t] } = await pool.query("select to_regclass('public.tenants') is not null as present");
  if (!t.present) return;
  const { rows: [r] } = await pool.query('select count(*)::int as n from tenants where subdomain <> $1', [DEMO_SUBDOMAIN]);
  if (r.n) throw new Error(`Refusing to wipe: this database holds ${r.n} tenant(s) other than the demo, so it is not the demo's database.`);
}

/** Drop everything and apply schema.sql. Statements that fail because of order are tried again after the rest. */
export async function rebuildDemoDatabase() {
  assertDemoDatabase();
  await assertNoRealTenants();
  await pool.query('drop schema public cascade; create schema public;');
  const statements = splitStatements(fs.readFileSync(schemaPath, 'utf8'));
  let pending = statements;
  let failed = [];
  for (let pass = 0; pass < 3 && pending.length; pass++) {
    failed = [];
    for (const sql of pending) {
      try { await pool.query(sql); } catch (e) { failed.push({ sql, e }); }
    }
    if (failed.length === pending.length) break;   // nothing more went in: trying again will not help
    pending = failed.map((f) => f.sql);
  }
  for (const { sql, e } of failed) console.warn('demo schema:', e.message, 'in:', sql.replace(/\s+/g, ' ').slice(0, 100));
  console.log(`demo database rebuilt from schema.sql: ${statements.length - failed.length} of ${statements.length} statements applied`);
}

/** Start the demo API's own work: a fresh database, the demo seeded, and reseeded every 15 minutes. Nothing else runs. */
export async function startDemo() {
  await rebuildDemoDatabase();
  const { resetDemoTenant } = await import('./demo-tenant.js');
  await resetDemoTenant();
  console.log('demo tenant seeded');
  // Whatever a visitor clicks, edits or "buys" is thrown away every 15 minutes, so no one inherits the last visitor's changes.
  cron.schedule('*/15 * * * *', () => resetDemoTenant().catch((e) => console.error('resetDemoTenant:', e.message)));
}
