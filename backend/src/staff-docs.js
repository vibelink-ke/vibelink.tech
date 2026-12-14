import crypto from 'node:crypto';
import { pool } from './db.js';

/**
 * Staff documents signed electronically: the staff policy, employment contracts, anything the office writes.
 *
 * The office writes a document once (Staff → Documents) for everyone or for one person. A staff member reads it, types
 * their full name and signs with a finger or mouse. What is kept is the exact text they saw (placeholders filled in), the
 * name, the signature image, when, from which address and browser, and a SHA-256 fingerprint of all of it. Opening a
 * signed copy recomputes the fingerprint and says whether anything has changed since. The signed copy is downloaded as a
 * PDF in the browser.
 *
 * Editing a document makes a new version: earlier signatures stay as they were, and everyone it applies to is asked to
 * sign the new wording.
 *
 *   GET    /api/staff-docs/mine                 what applies to me, signed or not
 *   GET    /api/staff-docs/:id/read             one document, filled in for me
 *   POST   /api/staff-docs/:id/sign             { name, signature }
 *   GET    /api/staff-docs/signatures/:id       a signed copy (mine, or anyone's with documents.manage)
 *   GET    /api/staff-docs                      (documents.manage) every document, with how many have signed
 *   POST   /api/staff-docs                      (documents.manage) { title, body, required, staffId? }
 *   PUT    /api/staff-docs/:id                  (documents.manage) new wording = new version
 *   DELETE /api/staff-docs/:id                  (documents.manage) withdrawn: no longer asked for; signed copies kept
 *   GET    /api/staff-docs/:id/status           (documents.manage) who has and has not signed the current version
 */
const MAX_BODY = 200000;
const MAX_SIG = 400000;   // a PNG data URL from the pad is ~20–80 KB

const fingerprint = (s) => crypto.createHash('sha256')
  .update([s.body_snapshot, s.signed_name, new Date(s.signed_at).toISOString(), s.signature].join('\n')).digest('hex');

/** The wording with its placeholders filled in for one person. */
function fill(body, { company, name, role, date, employeeNo }) {
  return String(body ?? '')
    .replaceAll('{company}', company ?? '')
    .replaceAll('{name}', name ?? '')
    .replaceAll('{role}', role ?? '')
    .replaceAll('{employee_no}', employeeNo ?? '')
    .replaceAll('{date}', date ?? '');
}

export function registerStaffDocs(app, { requirePermission, hasPermission, wrap }) {
  const sign = requirePermission('documents.sign');
  const manage = requirePermission('documents.manage');
  const me = (req) => req.session?.staff_id ?? null;
  const today = () => new Date().toLocaleDateString('en-KE', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Nairobi' });

  async function person(tenantId, staffId) {
    const { rows: [p] } = await pool.query(
      `select st.id, st.name, st.role, h.employee_no from staff st left join hr_profiles h on h.staff_id = st.id
        where st.tenant_id=$1 and st.id=$2`, [tenantId, staffId]);
    return p;
  }
  const appliesTo = (d, staffId) => !d.staff_id || d.staff_id === staffId;

  app.get('/api/staff-docs/mine', sign, wrap(async (req, res) => {
    if (!me(req)) return res.json([]);
    const { rows } = await pool.query(
      `select d.id, d.title, d.version, d.required, d.staff_id, d.updated_at,
              s.id as signature_id, s.version as signed_version, s.signed_at
         from staff_documents d
         left join lateral (select id, version, signed_at from staff_signatures x
                             where x.document_id = d.id and x.staff_id = $2 order by signed_at desc limit 1) s on true
        where d.tenant_id=$1 and d.active and (d.staff_id is null or d.staff_id = $2)
        order by d.required desc, d.title`, [req.tenant.id, me(req)]);
    res.json(rows.map((r) => ({ ...r, needsSigning: r.signed_version !== r.version })));
  }));

  app.get('/api/staff-docs/:id/read', sign, wrap(async (req, res) => {
    const { rows: [d] } = await pool.query('select * from staff_documents where tenant_id=$1 and id=$2 and active', [req.tenant.id, req.params.id]);
    if (!d || !appliesTo(d, me(req))) return res.status(404).json({ error: 'No such document' });
    const p = await person(req.tenant.id, me(req));
    res.json({ id: d.id, title: d.title, version: d.version, body: fill(d.body, { company: req.tenant.name, name: p?.name, role: p?.role, employeeNo: p?.employee_no, date: today() }) });
  }));

  app.post('/api/staff-docs/:id/sign', sign, wrap(async (req, res) => {
    if (!me(req)) return res.status(400).json({ error: 'Only a staff login can sign.' });
    const { rows: [d] } = await pool.query('select * from staff_documents where tenant_id=$1 and id=$2 and active', [req.tenant.id, req.params.id]);
    if (!d || !appliesTo(d, me(req))) return res.status(404).json({ error: 'No such document' });
    const name = String(req.body?.name ?? '').trim().replace(/\s+/g, ' ');
    const signature = String(req.body?.signature ?? '');
    if (name.length < 3) return res.status(400).json({ error: 'Type your full name.' });
    if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(signature) || signature.length > MAX_SIG) return res.status(400).json({ error: 'Sign in the box first.' });
    if (req.body?.version !== undefined && Number(req.body.version) !== d.version) return res.status(409).json({ error: 'This document was changed while you were reading it. Open it again and read the new wording.' });
    const p = await person(req.tenant.id, me(req));
    const body = fill(d.body, { company: req.tenant.name, name: p?.name, role: p?.role, employeeNo: p?.employee_no, date: today() });
    const signedAt = new Date();
    const row = { body_snapshot: body, signed_name: name, signed_at: signedAt, signature };
    const ip = String(req.headers['cf-connecting-ip'] ?? req.headers['x-forwarded-for'] ?? req.ip ?? '').split(',')[0].trim().slice(0, 64) || null;
    const { rows: [s] } = await pool.query(
      `insert into staff_signatures (tenant_id, document_id, staff_id, version, title, body_snapshot, signed_name, signature, signed_at, ip, user_agent, fingerprint)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) returning id`,
      [req.tenant.id, d.id, me(req), d.version, d.title, body, name, signature, signedAt, ip, String(req.headers['user-agent'] ?? '').slice(0, 300), fingerprint(row)]);
    res.json({ ok: true, signatureId: s.id });
  }));

  app.get('/api/staff-docs/signatures/:id', sign, wrap(async (req, res) => {
    const { rows: [s] } = await pool.query(
      `select s.*, st.name as staff_name, st.role as staff_role from staff_signatures s join staff st on st.id = s.staff_id
        where s.tenant_id=$1 and s.id=$2`, [req.tenant.id, req.params.id]);
    if (!s) return res.status(404).json({ error: 'No such signed copy' });
    const mayAll = req.session?.is_super_admin || await hasPermission(req.tenant.id, req.session?.role, 'documents.manage');
    if (s.staff_id !== me(req) && !mayAll) return res.status(403).json({ error: 'That is someone else\'s signed copy.' });
    res.json({
      id: s.id, title: s.title, version: s.version, body: s.body_snapshot, signedName: s.signed_name, signature: s.signature,
      signedAt: s.signed_at, ip: s.ip, userAgent: s.user_agent, fingerprint: s.fingerprint, intact: fingerprint(s) === s.fingerprint,
      staffName: s.staff_name, staffRole: s.staff_role, company: req.tenant.name,
    });
  }));

  app.get('/api/staff-docs', manage, wrap(async (req, res) => {
    const { rows } = await pool.query(
      `select d.*, st.name as for_name,
              (select count(distinct x.staff_id) from staff_signatures x where x.document_id = d.id and x.version = d.version)::int as signed
         from staff_documents d left join staff st on st.id = d.staff_id
        where d.tenant_id=$1 and d.active order by d.updated_at desc`, [req.tenant.id]);
    const { rows: [{ n }] } = await pool.query(
      `select count(*)::int as n from staff st left join hr_profiles h on h.staff_id = st.id
        where st.tenant_id=$1 and not coalesce(st.is_super_admin, false) and st.role <> 'platform_admin' and coalesce(h.employment_status, 'active') = 'active'`, [req.tenant.id]);
    res.json(rows.map((d) => ({ ...d, expected: d.staff_id ? 1 : n })));
  }));

  const clean = (b) => {
    const title = String(b?.title ?? '').trim().slice(0, 200);
    const body = String(b?.body ?? '').replace(/\r\n/g, '\n').trim();
    if (!title) return { error: 'Give the document a title.' };
    if (body.length < 20) return { error: 'Write the wording of the document.' };
    if (body.length > MAX_BODY) return { error: 'The document is too long (200,000 characters at most).' };
    return { title, body, required: b?.required !== false };
  };

  app.post('/api/staff-docs', manage, wrap(async (req, res) => {
    const c = clean(req.body);
    if (c.error) return res.status(400).json(c);
    let staffId = req.body?.staffId ? String(req.body.staffId) : null;
    if (staffId) {
      const { rowCount } = await pool.query('select 1 from staff where tenant_id=$1 and id=$2', [req.tenant.id, staffId]);
      if (!rowCount) return res.status(400).json({ error: 'No such staff member.' });
    }
    const { rows: [d] } = await pool.query(
      `insert into staff_documents (tenant_id, title, body, required, staff_id, created_by) values ($1,$2,$3,$4,$5,$6) returning id`,
      [req.tenant.id, c.title, c.body, c.required, staffId, me(req)]);
    res.json({ ok: true, id: d.id });
  }));

  app.put('/api/staff-docs/:id', manage, wrap(async (req, res) => {
    const c = clean(req.body);
    if (c.error) return res.status(400).json(c);
    const { rows: [d] } = await pool.query(
      `update staff_documents set title=$3, required=$5,
              version = case when body is distinct from $4 then version + 1 else version end,
              body=$4, updated_at=now()
        where tenant_id=$1 and id=$2 and active returning version`, [req.tenant.id, req.params.id, c.title, c.body, c.required]);
    if (!d) return res.status(404).json({ error: 'No such document' });
    res.json({ ok: true, version: d.version });
  }));

  app.delete('/api/staff-docs/:id', manage, wrap(async (req, res) => {
    await pool.query('update staff_documents set active=false, updated_at=now() where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
    res.json({ ok: true });
  }));

  app.get('/api/staff-docs/:id/status', manage, wrap(async (req, res) => {
    const { rows: [d] } = await pool.query('select * from staff_documents where tenant_id=$1 and id=$2', [req.tenant.id, req.params.id]);
    if (!d) return res.status(404).json({ error: 'No such document' });
    const { rows } = await pool.query(
      `select st.id as staff_id, st.name, st.role, s.id as signature_id, s.version as signed_version, s.signed_at
         from staff st left join hr_profiles h on h.staff_id = st.id
         left join lateral (select id, version, signed_at from staff_signatures x where x.document_id = $2 and x.staff_id = st.id
                             order by signed_at desc limit 1) s on true
        where st.tenant_id=$1 and not coalesce(st.is_super_admin, false) and st.role <> 'platform_admin' and coalesce(h.employment_status, 'active') = 'active'
          and ($3::uuid is null or st.id = $3::uuid)
        order by (s.version = $4) nulls first, st.name`, [req.tenant.id, d.id, d.staff_id, d.version]);
    res.json({ id: d.id, title: d.title, version: d.version, body: d.body, required: d.required, staffId: d.staff_id, people: rows.map((r) => ({ ...r, current: r.signed_version === d.version })) });
  }));
}
