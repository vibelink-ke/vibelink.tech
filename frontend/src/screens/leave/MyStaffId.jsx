import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { api } from '../../api/client';
import { downloadIdCard } from './idCardPdf';

/**
 * The staff member's own ID, on their phone: what they show a customer at the door. The QR code opens the public
 * verify page (VerifyStaff), which says whether this person really works here and whether the ID is still valid.
 * Valid until is the contract and badge end set in HR. Used in the field app (Me), the sales app (Today) and the
 * office (Staff → My staff ID).
 */
const fmt = (v) => (v ? new Date(`${String(v).slice(0, 10)}T12:00:00`).toLocaleDateString('en-KE', { day: 'numeric', month: 'short', year: 'numeric' }) : null);

export default function MyStaffId({ compact = false }) {
  const [id, setId] = useState(null);
  const [qr, setQr] = useState('');
  const [open, setOpen] = useState(!compact);
  useEffect(() => {
    api.myIdCard().then(async (c) => {
      setId(c);
      if (c.verifyUrl) setQr(await QRCode.toDataURL(c.verifyUrl, { margin: 1, width: 360 }));
    }).catch(() => setId(null));
  }, []);
  if (!id) return null;
  const days = id.expiresAt ? Math.ceil((new Date(`${String(id.expiresAt).slice(0, 10)}T23:59:59`) - new Date()) / 864e5) : null;
  const expired = days !== null && days < 0;
  const tone = !id.active || expired ? '#a5451f' : days !== null && days <= 14 ? '#7d5c11' : '#145c33';

  if (compact && !open) {
    return (
      <button type="button" onClick={() => setOpen(true)} style={{ display: 'flex', alignItems: 'center', gap: 12, width: '100%', background: '#fff', border: '1px solid #e4e6e1', borderRadius: 14, padding: 12, cursor: 'pointer', textAlign: 'left' }}>
        {id.photoData ? <img src={id.photoData} alt="" style={{ width: 44, height: 44, borderRadius: 22, objectFit: 'cover' }} /> : <div style={{ width: 44, height: 44, borderRadius: 22, background: '#e3ebfa', display: 'grid', placeItems: 'center', fontWeight: 700, color: '#1652d9' }}>{id.name.split(' ').map((w) => w[0]).slice(0, 2).join('')}</div>}
        <div style={{ flex: 1 }}>
          <div style={{ fontWeight: 700 }}>My staff ID</div>
          <div style={{ fontSize: 12.5, color: tone }}>{!id.active ? 'Not active' : expired ? 'Expired' : id.expiresAt ? `Valid until ${fmt(id.expiresAt)}` : 'Valid'}</div>
        </div>
        <span style={{ color: '#1652d9', fontWeight: 600, fontSize: 14 }}>Show</span>
      </button>
    );
  }

  return (
    <div style={{ background: '#fff', border: '1px solid #e4e6e1', borderRadius: 18, overflow: 'hidden', maxWidth: 380, width: '100%', margin: '0 auto', boxShadow: '0 12px 30px -20px rgba(0,0,0,.35)' }}>
      <div style={{ background: 'linear-gradient(135deg,#1652d9,#0e3c9e)', color: '#fff', padding: '14px 18px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          {id.logoData && <img src={id.logoData} alt="" style={{ height: 30, maxWidth: 110, objectFit: 'contain', background: '#fff', borderRadius: 6, padding: '3px 6px' }} />}
          <div style={{ fontWeight: 800, fontSize: 16, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{id.company}</div>
        </div>
        <div style={{ fontSize: 11, letterSpacing: '.12em', opacity: 0.85 }}>STAFF ID</div>
      </div>
      <div style={{ padding: 18, display: 'grid', justifyItems: 'center', gap: 8, textAlign: 'center' }}>
        {id.photoData
          ? <img src={id.photoData} alt="" style={{ width: 110, height: 110, borderRadius: 55, objectFit: 'cover', border: '3px solid #e3ebfa' }} />
          : <div style={{ width: 110, height: 110, borderRadius: 55, background: '#e3ebfa', display: 'grid', placeItems: 'center', fontSize: 36, fontWeight: 800, color: '#1652d9' }}>{id.name.split(' ').map((w) => w[0]).slice(0, 2).join('')}</div>}
        <div style={{ fontSize: 20, fontWeight: 800, color: '#161a17' }}>{id.name}</div>
        <div style={{ fontSize: 14, color: '#4a524c', textTransform: 'capitalize' }}>{id.role}{id.employeeNo ? ` · ${id.employeeNo}` : ''}</div>
        <div style={{ fontSize: 13.5, fontWeight: 700, color: tone }}>
          {!id.active ? 'NOT ACTIVE — do not accept' : expired ? `EXPIRED ${fmt(id.expiresAt)}` : id.expiresAt ? `Valid until ${fmt(id.expiresAt)}${days <= 14 ? ` (${days} day${days === 1 ? '' : 's'} left)` : ''}` : 'Valid'}
        </div>
        {qr && <img src={qr} alt="Scan to check this staff member" style={{ width: 170, height: 170, marginTop: 4 }} />}
        <div style={{ fontSize: 12, color: '#6b7269', lineHeight: 1.45 }}>
          Customers: scan to check I work for {id.company}.{id.companyPhone ? ` Or call ${id.companyPhone}.` : ''}
        </div>
        <button
          type="button"
          onClick={() => downloadIdCard(id)}
          style={{ marginTop: 6, padding: '10px 14px', borderRadius: 10, border: '1px solid #d6d9d3', background: '#fff', color: '#1652d9', fontWeight: 700, fontSize: 14, cursor: 'pointer' }}
        >
          Download printable ID (PDF)
        </button>
        {compact && <button type="button" onClick={() => setOpen(false)} style={{ border: 0, background: 'none', color: '#1652d9', fontWeight: 600, fontSize: 14, cursor: 'pointer', marginTop: 4 }}>Hide</button>}
      </div>
    </div>
  );
}
