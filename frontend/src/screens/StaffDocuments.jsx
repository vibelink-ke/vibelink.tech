import React, { useEffect, useRef, useState } from 'react';
import { zoomFactor } from '../ui/zoom';
import { color, font } from '../theme/tokens';
import { useStore } from '../state/store';
import { api } from '../api/client';
import { Badge, Button, Card, Drawer, Field, Input, Screen, Select, Table, Tabs, Textarea } from '../ui/primitives';
import { useSearchParams } from 'react-router-dom';
import MyStaffId from './leave/MyStaffId';

/**
 * Staff documents (Staff → Documents): the staff policy, employment contracts and anything else the office writes,
 * signed electronically and downloaded as a PDF. The server keeps the exact wording each person signed and a
 * fingerprint of it, so a signed copy can be shown to be unchanged.
 */
/** A starting point for one person's contract, with the particulars Employment Act s.10 asks for. Fill in the [brackets]. */
const CONTRACT = `# Employment contract

This contract is between {company} (the employer) and {name} (the employee), employee number {employee_no}, made on {date}.

## 1. Job
Job title: {role}. Main duties: [list the main duties]. Place of work: [town / office], and customer sites as assigned.

## 2. Start date and type of contract
Start date: [date]. This is a [permanent / fixed-term] contract[, ending on (date)]. The first [6] months are probation; either side may end it during probation with 7 days' notice (Employment Act s.42).

## 3. Hours
Normal hours: [Monday to Friday 8:00 to 17:00, Saturday 9:00 to 13:00]. At least one rest day in every seven days. Overtime only when a supervisor asks for it beforehand, paid at no less than 1.5 times the hourly rate.

## 4. Pay
Basic salary: KES [amount] a month, paid by the last working day of each month into [bank / M-Pesa]. PAYE, NSSF, SHIF and the housing levy are deducted as the law requires.

## 5. Leave
21 working days of paid annual leave a year, sick leave, maternity, paternity and other leave as the Employment Act sets out and the staff policy describes.

## 6. Notice
After probation, either side ends this contract with [28 days / one month] written notice, or pay in place of notice (Employment Act s.35).

## 7. Rules and confidentiality
The employee follows the {company} staff policy and rules, and keeps company and customer information confidential during and after employment.

## 8. Signatures
Signed electronically by the employee below. The employer's copy is kept by {company}.`;

const when = (v) => (v ? new Date(v).toLocaleString('en-KE', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');

/** The wording as it will read: # headings, - bullets and **bold**, nothing else (no HTML is ever taken from it). */
function Wording({ text }) {
  const bold = (t) => String(t).split(/(\*\*[^*]+\*\*)/g).map((part, i) => (/^\*\*[^*]+\*\*$/.test(part) ? <strong key={i}>{part.slice(2, -2)}</strong> : part));
  const out = [];
  let list = [];
  const flush = () => { if (list.length) { out.push(<ul key={`u${out.length}`} style={{ margin: '4px 0 8px', paddingLeft: 20 }}>{list}</ul>); list = []; } };
  String(text).split('\n').forEach((raw, i) => {
    const h = /^(#{1,3})\s+(.*)$/.exec(raw);
    const b = /^\s*[-*]\s+(.*)$/.exec(raw);
    if (b) { list.push(<li key={i} style={{ margin: '2px 0' }}>{bold(b[1])}</li>); return; }
    flush();
    if (h) { const size = h[1].length === 1 ? 18 : h[1].length === 2 ? 15.5 : 14; out.push(<div key={i} style={{ fontWeight: 700, fontSize: size, margin: '12px 0 4px' }}>{bold(h[2])}</div>); return; }
    if (raw.trim()) out.push(<p key={i} style={{ margin: '4px 0' }}>{bold(raw)}</p>);
  });
  flush();
  return <div>{out}</div>;
}

function SignaturePad({ padRef, onInk }) {
  const ref = useRef(null);
  const drawing = useRef(false);
  useEffect(() => {
    const c = ref.current;
    const ratio = window.devicePixelRatio || 1;
    const w = c.clientWidth; const h = c.clientHeight;
    c.width = w * ratio; c.height = h * ratio;
    const g = c.getContext('2d');
    g.scale(ratio, ratio);
    g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
    g.lineWidth = 2.4; g.lineCap = 'round'; g.lineJoin = 'round'; g.strokeStyle = '#161a17';
    padRef.current = {
      png: () => c.toDataURL('image/png'),
      clear: () => { g.save(); g.setTransform(1, 0, 0, 1, 0, 0); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.restore(); onInk(false); },
    };
  }, []);   // eslint-disable-line react-hooks/exhaustive-deps
  const at = (e) => { const r = ref.current.getBoundingClientRect(); const z = zoomFactor(); return [(e.clientX - r.left) / z, (e.clientY - r.top) / z]; };
  return (
    <div style={{ display: 'grid', gap: 6 }}>
      <canvas
        ref={ref}
        onPointerDown={(e) => { e.preventDefault(); ref.current.setPointerCapture?.(e.pointerId); drawing.current = true; const g = ref.current.getContext('2d'); const [x, y] = at(e); g.beginPath(); g.moveTo(x, y); }}
        onPointerMove={(e) => { if (!drawing.current) return; e.preventDefault(); const g = ref.current.getContext('2d'); const [x, y] = at(e); g.lineTo(x, y); g.stroke(); onInk(true); }}
        onPointerUp={() => { drawing.current = false; }}
        onPointerLeave={() => { drawing.current = false; }}
        aria-label="Sign here"
        style={{ width: '100%', height: 160, border: `1px dashed ${color.line}`, borderRadius: 10, background: '#fff', touchAction: 'none', cursor: 'crosshair' }}
      />
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, color: color.muted }}>
        <span>Sign above with your finger or mouse</span>
        <button type="button" onClick={() => padRef.current?.clear()} style={{ border: 0, background: 'none', color: color.green, fontWeight: 600, cursor: 'pointer' }}>Clear</button>
      </div>
    </div>
  );
}

/** The signed copy as a PDF: the wording, then the signature, then the record of signing. */
export async function downloadSigned(sig) {
  const { jsPDF } = await import('jspdf');
  const doc = new jsPDF({ unit: 'pt', format: 'a4' });
  const W = doc.internal.pageSize.getWidth(); const H = doc.internal.pageSize.getHeight();
  const M = 50; let y = M;
  const room = (h) => { if (y + h > H - M) { doc.addPage(); y = M; } };
  doc.setFont('helvetica', 'bold'); doc.setFontSize(16);
  for (const line of doc.splitTextToSize(sig.title, W - 2 * M)) { room(20); doc.text(line, M, y); y += 20; }
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(110);
  doc.text(`${sig.company} · version ${sig.version}`, M, y); y += 18; doc.setTextColor(20);
  // The PDF's built-in fonts only draw Western European characters: common symbols are spelled out, others dropped.
  const plain = (t) => String(t).replace(/→/g, '->').replace(/←/g, '<-').replace(/≥/g, '>=').replace(/≤/g, '<=').replace(/×/g, 'x')
    .replace(/[✓✔]/g, 'v').replace(/[^\u0000-\u00ff\u2013\u2014\u2018\u2019\u201c\u201d\u2022\u2026\u20ac]/g, '');
  for (const raw of plain(sig.body).split('\n')) {
    const heading = /^#{1,3}\s/.test(raw);
    const text = raw.replace(/^#{1,3}\s/, '').replace(/\*\*(.+?)\*\*/g, '$1').replace(/^\s*[-*]\s+/, '• ');
    doc.setFont('helvetica', heading ? 'bold' : 'normal'); doc.setFontSize(heading ? 12 : 10);
    if (!text.trim()) { y += 6; continue; }
    if (heading) y += 6;
    for (const line of doc.splitTextToSize(text, W - 2 * M)) { room(14); doc.text(line, M, y); y += heading ? 16 : 13.5; }
  }
  y += 16; room(200);
  doc.setDrawColor(200); doc.line(M, y, W - M, y); y += 20;
  doc.setFont('helvetica', 'bold'); doc.setFontSize(11); doc.text('Signed electronically', M, y); y += 10;
  try { doc.addImage(sig.signature, 'PNG', M, y, 220, 80); } catch { /* an unreadable image still leaves the record below */ }
  y += 92;
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9.5);
  const rows = [
    ['Name typed', sig.signedName], ['Staff member', `${sig.staffName} (${sig.staffRole})`], ['Signed', when(sig.signedAt)],
    ['From address', sig.ip ?? '—'], ['Fingerprint (SHA-256)', sig.fingerprint],
    ['Check', sig.intact ? 'The wording, name and signature are unchanged since signing.' : 'WARNING: the record no longer matches its fingerprint.'],
  ];
  for (const [k, v] of rows) {
    const lines = doc.splitTextToSize(String(v), W - 2 * M - 130);
    room(lines.length * 12 + 4);
    doc.setTextColor(110); doc.text(k, M, y); doc.setTextColor(20); doc.text(lines, M + 130, y);
    y += lines.length * 12 + 4;
  }
  const safe = `${sig.title}-${sig.staffName}`.replace(/[^\w\- ]+/g, '').replace(/\s+/g, '-').slice(0, 80);
  doc.save(`${safe}-signed.pdf`);
}

function SignDrawer({ docId, onClose, onSigned }) {
  const store = useStore();
  const [doc, setDoc] = useState(null);
  const [name, setName] = useState(store.session?.name ?? '');
  const [agree, setAgree] = useState(false);
  const [inked, setInked] = useState(false);
  const [busy, setBusy] = useState(false);
  const pad = useRef(null);
  useEffect(() => { api.readStaffDoc(docId).then(setDoc).catch((e) => { store.toast(e.message); onClose(); }); }, [docId]);   // eslint-disable-line react-hooks/exhaustive-deps
  const submit = async () => {
    setBusy(true);
    try {
      const out = await api.signStaffDoc(docId, { name, signature: pad.current.png(), version: doc.version });
      store.toast('Signed — your copy is downloading');
      await downloadSigned(await api.staffSignature(out.signatureId));
      onSigned();
    } catch (e) { store.toast(e.message); } finally { setBusy(false); }
  };
  return (
    <Drawer
      open
      title={doc?.title ?? 'Loading…'}
      subtitle="Read it to the end, then type your full name and sign."
      onClose={onClose}
      width={720}
      actions={[{ label: busy ? 'Signing…' : 'Sign', tone: 'primary', onClick: submit, disabled: busy || !doc || !agree || !inked || name.trim().length < 3 }]}
    >
      {doc && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ fontSize: 13.5, lineHeight: 1.6, border: `1px solid ${color.line}`, borderRadius: 10, padding: 16, maxHeight: 420, overflowY: 'auto', background: color.subtleBg }}>
            <Wording text={doc.body} />
          </div>
          <label style={{ display: 'flex', gap: 8, fontSize: 13.5, alignItems: 'flex-start', cursor: 'pointer' }}>
            <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} style={{ marginTop: 3 }} />
            <span>I have read this document, it has been explained to me, and I agree to it. I understand that signing here is the same as signing on paper.</span>
          </label>
          <Field label="Your full name"><Input value={name} onChange={(e) => setName(e.target.value)} /></Field>
          <SignaturePad padRef={pad} onInk={setInked} />
        </div>
      )}
    </Drawer>
  );
}

function Mine() {
  const store = useStore();
  const [rows, setRows] = useState(null);
  const [open, setOpen] = useState(null);
  const load = () => api.myStaffDocs().then(setRows).catch((e) => store.toast(e.message));
  useEffect(() => { load(); }, []);   // eslint-disable-line react-hooks/exhaustive-deps
  const download = async (r) => { try { await downloadSigned(await api.staffSignature(r.signature_id)); } catch (e) { store.toast(e.message); } };
  return (
    <Card title="My documents" subtitle="Documents waiting for your signature come first. You can download any copy you have signed.">
      <Table
        rowKey={(r) => r.id}
        rows={rows ?? []}
        empty={rows ? 'Nothing to sign' : 'Loading…'}
        columns={[
          { key: 'title', label: 'Document', render: (r) => <span style={{ fontWeight: 600 }}>{r.title}{r.staff_id ? ' (yours only)' : ''}</span> },
          { key: 'v', label: 'Version', align: 'right', render: (r) => <span style={{ fontFamily: font.mono }}>{r.version}</span> },
          { key: 'state', label: 'Status', render: (r) => (r.needsSigning ? <Badge tone="pending">{r.signature_id ? 'Changed — sign again' : 'To sign'}</Badge> : <Badge tone="active">Signed {when(r.signed_at)}</Badge>) },
          {
            key: 'act', label: '', align: 'right',
            render: (r) => (
              <span style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                {r.needsSigning && <Button size="sm" variant="primary" onClick={() => setOpen(r.id)}>Read and sign</Button>}
                {r.signature_id && <Button size="sm" onClick={() => download(r)}>Download PDF</Button>}
              </span>
            ),
          },
        ]}
      />
      {open && <SignDrawer docId={open} onClose={() => setOpen(null)} onSigned={() => { setOpen(null); load(); window.dispatchEvent(new Event('vibelink:docs-changed')); }} />}
    </Card>
  );
}

function Manage() {
  const store = useStore();
  const [rows, setRows] = useState(null);
  const [staff, setStaff] = useState([]);
  const [edit, setEdit] = useState(null);
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = () => api.staffDocs().then(setRows).catch((e) => store.toast(e.message));
  useEffect(() => { load(); api.leaveColleagues().then(setStaff).catch(() => {}); }, []);   // eslint-disable-line react-hooks/exhaustive-deps

  const save = async () => {
    setBusy(true);
    try {
      if (edit.id) {
        const out = await api.updateStaffDoc(edit.id, edit);
        store.toast(out.version > edit.version ? `Saved as version ${out.version} — everyone it applies to is asked to sign again` : 'Saved');
      } else {
        await api.createStaffDoc(edit);
        store.toast('Document added — staff are asked to sign it');
      }
      setEdit(null);
      await load();
    } catch (e) { store.toast(e.message); } finally { setBusy(false); }
  };
  const withdraw = async (d) => {
    if (!window.confirm(`Withdraw "${d.title}"? Nobody will be asked to sign it any more. Copies already signed are kept.`)) return;
    try { await api.deleteStaffDoc(d.id); store.toast('Withdrawn'); await load(); } catch (e) { store.toast(e.message); }
  };
  const template = () => setEdit((x) => ({ ...x, title: x.title || 'Employment contract', body: CONTRACT }));
  const download = async (p) => { try { await downloadSigned(await api.staffSignature(p.signature_id)); } catch (e) { store.toast(e.message); } };

  return (
    <Card
      title="Documents for staff"
      subtitle="Write a document once for everyone, or a contract for one person. Changing the wording makes a new version that everyone signs again."
      actions={<Button variant="primary" onClick={() => setEdit({ title: '', body: '', required: true, staffId: '' })}>New document</Button>}
    >
      <Table
        rowKey={(r) => r.id}
        rows={rows ?? []}
        empty={rows ? 'No documents yet — add your staff policy first' : 'Loading…'}
        onRowClick={(r) => api.staffDocStatus(r.id).then(setStatus).catch((e) => store.toast(e.message))}
        columns={[
          { key: 'title', label: 'Document', render: (r) => <span style={{ fontWeight: 600 }}>{r.title}</span> },
          { key: 'for', label: 'For', render: (r) => r.for_name ?? 'Everyone' },
          { key: 'v', label: 'Version', align: 'right', render: (r) => <span style={{ fontFamily: font.mono }}>{r.version}</span> },
          { key: 'signed', label: 'Signed', align: 'right', render: (r) => <span style={{ fontFamily: font.mono, color: r.signed < r.expected ? color.amberInk : color.ink }}>{r.signed} / {r.expected}</span> },
          {
            key: 'act', label: '', align: 'right',
            render: (r) => (
              <span style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }} onClick={(e) => e.stopPropagation()}>
                <Button size="sm" onClick={() => setEdit({ id: r.id, title: r.title, body: r.body, required: r.required, version: r.version, staffId: r.staff_id ?? '' })}>Edit</Button>
                <Button size="sm" onClick={() => withdraw(r)}>Withdraw</Button>
              </span>
            ),
          },
        ]}
      />

      <Drawer
        open={!!edit}
        title={edit?.id ? 'Edit document' : 'New document'}
        subtitle="Placeholders filled in for each person: {company}, {name}, {role}, {employee_no}, {date}."
        onClose={() => setEdit(null)}
        width={760}
        actions={[{ label: busy ? 'Saving…' : 'Save', tone: 'primary', onClick: save, disabled: busy }]}
      >
        {edit && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <Field label="Title"><Input value={edit.title} onChange={(e) => setEdit((x) => ({ ...x, title: e.target.value }))} placeholder="e.g. Staff policy and rules, or Employment contract" /></Field>
            {!edit.id && (
              <Field label="Who signs it">
                <Select value={edit.staffId} onChange={(e) => setEdit((x) => ({ ...x, staffId: e.target.value }))} options={[{ value: '', label: 'Everyone' }, ...staff.map((p) => ({ value: p.id, label: `${p.name} only (${p.role}) — e.g. their contract` }))]} />
              </Field>
            )}
            <Field label="Wording" hint="Lines starting with # are headings; - starts a bullet.">
              <Textarea rows={18} value={edit.body} onChange={(e) => setEdit((x) => ({ ...x, body: e.target.value }))} style={{ fontFamily: font.mono, fontSize: 12.5 }} />
            </Field>
            {!edit.body && (
              <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', fontSize: 12.5, color: color.muted }}>
                <Button size="sm" onClick={template}>Start from the employment contract template</Button>
                <span>For the staff policy: open it, choose Export → Markdown, and paste it here.</span>
              </div>
            )}
          </div>
        )}
      </Drawer>

      <Drawer open={!!status} title={status?.title ?? ''} subtitle={status ? `Version ${status.version}` : ''} onClose={() => setStatus(null)} width={620}>
        {status && (
          <Table
            rowKey={(p) => p.staff_id}
            rows={status.people}
            empty="Nobody to sign"
            columns={[
              { key: 'name', label: 'Name', render: (p) => <span style={{ fontWeight: 600 }}>{p.name}</span> },
              { key: 'role', label: 'Role', render: (p) => <span style={{ textTransform: 'capitalize' }}>{p.role}</span> },
              { key: 's', label: 'Status', render: (p) => (p.current ? <Badge tone="active">Signed {when(p.signed_at)}</Badge> : p.signature_id ? <Badge tone="pending">Signed version {p.signed_version} — not this one</Badge> : <Badge tone="suspended">Not signed</Badge>) },
              { key: 'dl', label: '', align: 'right', render: (p) => (p.signature_id ? <Button size="sm" onClick={() => download(p)}>PDF</Button> : null) },
            ]}
          />
        )}
      </Drawer>
    </Card>
  );
}

export default function StaffDocuments() {
  const store = useStore();
  const canManage = !!(store.session?.perms?.['documents.manage'] || store.session?.superAdmin);
  const hasId = !!store.session?.perms?.['staff.own_id'] && !store.session?.superAdmin;
  const [params, setParams] = useSearchParams();
  const asked = params.get('tab');
  const tab = asked === 'id' && hasId ? 'id' : asked === 'manage' && canManage ? 'manage' : 'mine';
  const tabs = [{ id: 'mine', label: 'My documents' }, ...(hasId ? [{ id: 'id', label: 'My staff ID' }] : []), ...(canManage ? [{ id: 'manage', label: 'Manage documents' }] : [])];
  return (
    <Screen title="Documents" subtitle="The staff policy, contracts and your staff ID. Signed documents download as a PDF at any time.">
      {tabs.length > 1 && <Tabs tabs={tabs} value={tab} onChange={(t) => setParams(t === 'mine' ? {} : { tab: t }, { replace: true })} />}
      {tab === 'manage' ? <Manage /> : tab === 'id' ? <MyStaffId /> : <Mine />}
    </Screen>
  );
}
