import React, { useEffect, useState } from 'react';
import { api } from '../../api/client';
import { useStore } from '../../state/store';

/**
 * Leave on a phone: the field app's Me page and the sales app's Today page. The same rules as the office's Leave page
 * (leave.js): 7 days' notice for annual leave, someone to cover, a balance that builds up at 1.75 days a month.
 */
const LABEL = { annual: 'Annual', sick: 'Sick', maternity: 'Maternity', paternity: 'Paternity', pre_adoptive: 'Pre-adoptive', compassionate: 'Compassionate', unpaid: 'Unpaid' };
const TONE = { pending: ['#fdf3dc', '#7d5c11'], approved: ['#e6f8ee', '#145c33'], declined: ['#f7e2dc', '#a5451f'], cancelled: ['#eef0ec', '#6b7269'] };
const day = (v) => new Date(`${String(v).slice(0, 10)}T12:00:00`).toLocaleDateString('en-KE', { day: 'numeric', month: 'short' });
const todayIso = () => { const x = new Date(); x.setMinutes(x.getMinutes() - x.getTimezoneOffset()); return x.toISOString().slice(0, 10); };
const box = { background: '#fff', border: '1px solid #e4e6e1', borderRadius: 14, padding: 14, display: 'grid', gap: 10 };
const input = { width: '100%', padding: '11px 12px', borderRadius: 10, border: '1px solid #d6d9d3', fontSize: 15, background: '#fff', boxSizing: 'border-box' };
const btn = (primary) => ({ padding: '12px 14px', borderRadius: 12, border: primary ? 0 : '1px solid #d6d9d3', background: primary ? '#1652d9' : '#fff', color: primary ? '#fff' : '#161a17', fontWeight: 700, fontSize: 15, cursor: 'pointer' });

export default function LeaveCard() {
  const store = useStore();
  const [data, setData] = useState(null);
  const [people, setPeople] = useState([]);
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = () => api.leaveMine().then(setData).catch(() => setData(null));
  useEffect(() => { load(); api.leaveColleagues().then(setPeople).catch(() => {}); }, []);   // eslint-disable-line react-hooks/exhaustive-deps
  if (!data || data.none) return null;
  const b = data.balance;
  const notice = form?.type === 'annual' && form.start && (new Date(form.start) - new Date(todayIso())) / 864e5 < 7;

  const send = async () => {
    setBusy(true);
    try {
      const out = await api.requestLeave(form);
      store.toast(`Asked for ${out.days} day${out.days === 1 ? '' : 's'} — waiting for approval`);
      setForm(null);
      await load();
    } catch (e) { store.toast(e.message); } finally { setBusy(false); }
  };

  return (
    <div style={box}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div style={{ fontWeight: 700 }}>My leave</div>
        <div style={{ fontSize: 13, color: '#4a524c' }}><b style={{ fontSize: 18, color: '#161a17' }}>{b.left}</b> annual days left</div>
      </div>
      {data.requests.slice(0, 4).map((r) => (
        <div key={r.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13.5, gap: 8 }}>
          <span>{LABEL[r.type]} · {day(r.start_date)}{String(r.start_date).slice(0, 10) !== String(r.end_date).slice(0, 10) ? `–${day(r.end_date)}` : ''} · {Number(r.days)}d</span>
          <span style={{ background: TONE[r.status][0], color: TONE[r.status][1], borderRadius: 999, padding: '1px 9px', fontSize: 12, fontWeight: 600 }}>{r.status}</span>
        </div>
      ))}
      {!form && <button type="button" style={btn(true)} onClick={() => setForm({ type: 'annual', start: '', end: '', reason: '', coverStaffId: '', hasCertificate: false })}>Ask for leave</button>}
      {form && (
        <div style={{ display: 'grid', gap: 8 }}>
          <select style={input} value={form.type} onChange={(e) => setForm((f) => ({ ...f, type: e.target.value }))}>
            <option value="annual">Annual leave</option>
            <option value="sick">Sick leave (with a medical certificate)</option>
            <option value="compassionate">Compassionate (up to 3 days)</option>
            <option value="maternity">Maternity (3 months)</option>
            <option value="paternity">Paternity (2 weeks)</option>
            <option value="unpaid">Unpaid leave</option>
          </select>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <label style={{ fontSize: 12.5, color: '#4a524c' }}>First day<input type="date" style={input} value={form.start} onChange={(e) => setForm((f) => ({ ...f, start: e.target.value, end: f.end && f.end >= e.target.value ? f.end : e.target.value }))} /></label>
            <label style={{ fontSize: 12.5, color: '#4a524c' }}>Last day<input type="date" style={input} min={form.start} value={form.end} onChange={(e) => setForm((f) => ({ ...f, end: e.target.value }))} /></label>
          </div>
          <select style={input} value={form.coverStaffId} onChange={(e) => setForm((f) => ({ ...f, coverStaffId: e.target.value }))}>
            <option value="">Who covers your work…</option>
            {people.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.role})</option>)}
          </select>
          <input style={input} value={form.reason} onChange={(e) => setForm((f) => ({ ...f, reason: e.target.value }))} placeholder={notice ? 'Reason (less than 7 days\' notice)' : 'Reason or note (optional)'} />
          {form.type === 'sick' && (
            <label style={{ display: 'flex', gap: 8, fontSize: 13.5 }}>
              <input type="checkbox" checked={form.hasCertificate} onChange={(e) => setForm((f) => ({ ...f, hasCertificate: e.target.checked }))} />
              I have a medical certificate for the office
            </label>
          )}
          {notice && <div style={{ fontSize: 12.5, color: '#7d5c11' }}>Less than 7 days away: it goes to your manager as short notice.</div>}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <button type="button" style={btn(false)} onClick={() => setForm(null)}>Cancel</button>
            <button type="button" style={{ ...btn(true), opacity: busy ? 0.6 : 1 }} disabled={busy} onClick={send}>{busy ? 'Sending…' : 'Send request'}</button>
          </div>
        </div>
      )}
    </div>
  );
}
