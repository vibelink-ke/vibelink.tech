/**
 * Tax (VAT), late-payment fees and credit notes.
 *
 * VAT: prices are VAT-inclusive, as Kenyan ISPs quote them, so turning VAT on never changes what anyone pays. Each
 * invoice keeps the rate in force when it was raised (tax_rate) and the VAT inside its amount (tax_amount); a database
 * trigger fills both on every insert and amount change, whichever code path raised it. The invoice page and PDF show
 * "Includes VAT" and the ISP's KRA PIN, which is also what eTIMS needs.
 *
 * Late fee: off by default. When on, an invoice still unpaid N days after its due date gets one fee invoice (fixed
 * amount or a % of what is still owed). It has no plan, so a payment clears it first (see payments/apply.js debts),
 * exactly like an installation fee. One fee per invoice, ever (unique late_fee_for).
 *
 * Credit note: reduces what an invoice is for, with a reason and who did it, numbered CN<date><seq>. It never touches
 * payments or the wallet. An invoice credited down to what has already been paid becomes paid.
 */
import { pool, enabledTenants } from './db.js';

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

export async function settings(tenantId) {
  const { rows: [r] } = await pool.query('select prefs from app_settings where tenant_id=$1', [tenantId]);
  const p = r?.prefs ?? {};
  return {
    vatPct: num(p.vatPct, 0),
    kraPin: p.kraPin ?? '',
    lateFee: {
      enabled: !!p.lateFee?.enabled,
      type: p.lateFee?.type === 'percent' ? 'percent' : 'fixed',
      amount: num(p.lateFee?.amount, 0),
      afterDays: Math.max(1, Math.round(num(p.lateFee?.afterDays, 7))),
    },
  };
}

export async function saveSettings(tenantId, body = {}) {
  const vat = num(body.vatPct, 0);
  if (vat < 0 || vat > 30) throw Object.assign(new Error('VAT must be between 0 and 30%.'), { httpStatus: 400 });
  const pin = String(body.kraPin ?? '').trim().toUpperCase();
  if (pin && !/^[AP]\d{9}[A-Z]$/.test(pin)) throw Object.assign(new Error('A KRA PIN looks like P051234567X.'), { httpStatus: 400 });
  const lf = body.lateFee ?? {};
  const lateFee = {
    enabled: !!lf.enabled,
    type: lf.type === 'percent' ? 'percent' : 'fixed',
    amount: Math.max(0, num(lf.amount, 0)),
    afterDays: Math.min(90, Math.max(1, Math.round(num(lf.afterDays, 7)))),
  };
  if (lateFee.enabled && !(lateFee.amount > 0)) throw Object.assign(new Error('Set the late fee amount.'), { httpStatus: 400 });
  if (lateFee.type === 'percent' && lateFee.amount > 50) throw Object.assign(new Error('A late fee over 50% is not allowed.'), { httpStatus: 400 });
  await pool.query(
    `insert into app_settings (tenant_id, prefs) values ($1, $2::jsonb)
     on conflict (tenant_id) do update set prefs = app_settings.prefs || excluded.prefs`,
    [tenantId, JSON.stringify({ vatPct: vat, kraPin: pin, lateFee })]);
  return settings(tenantId);
}

/** Daily: one late fee per invoice that is still unpaid afterDays past its due date, for ISPs that switched it on. */
export async function chargeLateFees() {
  const { rows: tenants } = await pool.query(
    `select a.tenant_id, a.prefs->'lateFee' as lf from app_settings a
      where (a.prefs->'lateFee'->>'enabled')::boolean is true and a.tenant_id in (${enabledTenants})`, ['lateFees']);
  for (const t of tenants) {
    const lf = t.lf ?? {};
    const afterDays = Math.max(1, Math.round(num(lf.afterDays, 7)));
    const { rows: due } = await pool.query(
      `select i.id, i.number, i.subscriber_id, i.amount - i.paid as owing
         from invoices i
        where i.tenant_id=$1 and i.status in ('open','partial') and i.subscriber_id is not null
          and i.late_fee_for is null and i.due_date <= current_date - $2::int
          and not exists (select 1 from invoices f where f.late_fee_for = i.id)
        limit 500`, [t.tenant_id, afterDays]);
    for (const inv of due) {
      const fee = lf.type === 'percent'
        ? Math.round(Number(inv.owing) * num(lf.amount) / 100)
        : Math.round(num(lf.amount));
      if (!(fee > 0)) continue;
      await pool.query(
        `insert into invoices (tenant_id, subscriber_id, number, amount, paid, status, due_date, reason, late_fee_for)
         values ($1, $2,
                 'INV' || to_char(now(),'YYMMDD') ||
                   lpad((select count(*) + 1 from invoices where tenant_id=$1 and number like 'INV' || to_char(now(),'YYMMDD') || '%')::text, 3, '0'),
                 $3, 0, 'open', current_date, $4, $5)
         on conflict do nothing`,
        [t.tenant_id, inv.subscriber_id, fee, `Late payment fee (${inv.number})`, inv.id]).catch((e) => console.warn('late fee', inv.number, e.message));
    }
  }
}

/** A credit note against one invoice. */
export async function creditNote(req) {
  const amount = Math.round(num(req.body?.amount, 0) * 100) / 100;
  const reason = String(req.body?.reason ?? '').trim();
  if (!(amount > 0)) throw Object.assign(new Error('Enter the amount to credit.'), { httpStatus: 400 });
  if (!reason) throw Object.assign(new Error('Say why this is being credited.'), { httpStatus: 400 });
  const c = await pool.connect();
  try {
    await c.query('begin');
    const { rows: [inv] } = await c.query(
      'select id, number, subscriber_id, amount, paid, status from invoices where id=$1 and tenant_id=$2 for update',
      [req.params.id, req.tenant.id]);
    if (!inv) throw Object.assign(new Error('No such invoice'), { httpStatus: 404 });
    if (inv.status === 'void') throw Object.assign(new Error('That invoice is void.'), { httpStatus: 409 });
    const room = Number(inv.amount) - Number(inv.paid);
    if (amount > room) throw Object.assign(new Error(`At most ${room} can be credited: the rest is already paid (refund that instead).`), { httpStatus: 409 });
    const { rows: [cn] } = await c.query(
      `insert into credit_notes (tenant_id, invoice_id, subscriber_id, number, amount, reason, created_by)
       values ($1, $2, $3,
               'CN' || to_char(now(),'YYMMDD') ||
                 lpad((select count(*) + 1 from credit_notes where tenant_id=$1 and number like 'CN' || to_char(now(),'YYMMDD') || '%')::text, 3, '0'),
               $4, $5, $6)
       returning *`,
      [req.tenant.id, inv.id, inv.subscriber_id, amount, reason, req.session?.staff_id ?? null]);
    const { rows: [updated] } = await c.query(
      `update invoices set amount = amount - $2, credited = credited + $2,
              status = case when paid >= amount - $2 then 'paid' else status end
        where id=$1 returning *`, [inv.id, amount]);
    await c.query('commit');
    return { creditNote: cn, invoice: updated };
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export async function listCreditNotes(req) {
  const { rows } = await pool.query(
    `select cn.*, i.number as invoice_number, s.name as subscriber_name, s.account_code, st.name as created_by_name
       from credit_notes cn
       left join invoices i on i.id = cn.invoice_id
       left join subscribers s on s.id = cn.subscriber_id
       left join staff st on st.id = cn.created_by
      where cn.tenant_id=$1 order by cn.created_at desc limit 500`, [req.tenant.id]);
  return rows;
}
