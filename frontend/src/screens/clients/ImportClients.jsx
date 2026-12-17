import React, { useEffect, useMemo, useState } from 'react';
import { color, font } from '../../theme/tokens';
import { api } from '../../api/client';
import { parseCsv, downloadCsv } from '../../lib/csv';
import { Button, Modal } from '../../ui/primitives';

/**
 * Clients → Bulk import. Reads our own export (name, phone, account_code, plan, service, static_ip) and the
 * "clients with packages" exports other billing systems produce (FULLNAME, USERNAME, PASSWORD, ACCOUNT_NUMBER,
 * SERVICE_TYPE, PACKAGE_NAME, EXPIRATION_DATE, ACCOUNT_BALANCE …). The operator picks what to bring in and which of
 * our packages each of theirs becomes; the rows then go to the server 100 at a time (client-import.js).
 */

// Header names are lower-cased with spaces as _ by parseCsv. First non-empty one wins.
const ALIASES = {
  name: ['name', 'fullname', 'full_name', 'client_name', 'customer_name', 'customer'],
  phone: ['phone', 'phone_number', 'mobile', 'msisdn', 'contact', 'telephone'],
  phoneAlt: ['phone_alt', 'alt_phone', 'phone2'],
  account: ['account_code', 'account_number', 'account', 'account_no', 'acc_no'],
  service: ['service', 'service_type'],
  connection: ['connection_type'],
  plan: ['plan', 'package', 'package_name', 'tariff'],
  profile: ['profile'],
  price: ['package_price', 'price'],
  username: ['username', 'pppoe_user', 'pppoe_username', 'login'],
  password: ['password', 'pppoe_pass', 'pppoe_password', 'secret'],
  expires: ['expiration_date', 'expires_at', 'expiry_date', 'expiry', 'expires', 'expire_date'],
  location: ['location', 'address', 'area'],
  email: ['email', 'email_address'],
  balance: ['account_balance', 'balance', 'wallet_balance', 'wallet', 'credit'],
  router: ['router', 'router_name', 'nas'],
  staticIp: ['static_ip', 'ip_address'],
  mac: ['mac', 'mac_address'],
  status: ['package_status', 'status'],
};
const pick = (r, k) => { for (const a of ALIASES[k]) { const v = String(r[a] ?? '').trim(); if (v && !/^n\/?a$/i.test(v)) return v; } return ''; };
const MAC = /^([0-9A-F]{2}[:-]){5}[0-9A-F]{2}$/i;
const norm = (s) => String(s ?? '').toLowerCase().replace(/[\s_-]+/g, '');
const NO_PACKAGE = /^(no ?package|none|expired)$/i;

/** "2026-12-17", "2026-12-17 10:00", "17/12/2026" → "2026-12-17"; anything else → null. */
function day(v) {
  const s = String(v ?? '').trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})[/.](\d{1,2})[/.](\d{4})/.exec(s);
  return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : null;
}

/** One cell may hold two numbers run together; the first is the phone, the second the other phone. */
function phones(v) {
  const found = String(v ?? '').replace(/\D/g, '').match(/(?:254|0)[17]\d{8}/g) ?? [];
  return found.length ? [found[0], found[1] ?? ''] : [String(v ?? '').trim() === '0' ? '' : String(v ?? '').trim(), ''];
}

/** Minutes a hotspot package name says: "2hours" 120, "30 min" 30, "weekly" 10080. Null when it says none. */
function minutesOf(name) {
  const s = String(name ?? '').toLowerCase();
  if (/daily|\bday\b/.test(s) && !/\d/.test(s)) return 1440;
  if (/weekly|\bweek\b/.test(s) && !/\d/.test(s)) return 10080;
  if (/monthly|\bmonth\b/.test(s) && !/\d/.test(s)) return 43200;
  const m = /(\d+)\s*(minutes?|mins?|m\b|hours?|hrs?|h\b|days?|d\b|weeks?|w\b|months?)/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  const u = m[2];
  return u.startsWith('mo') ? n * 43200 : u.startsWith('m') ? n : u.startsWith('h') ? n * 60 : u.startsWith('d') ? n * 1440 : n * 10080;
}

/** The package of ours a package name from the file most likely is: same name, else same speed/time (same price first). */
function guessPlan(name, price, service, plans) {
  const mine = plans.filter((p) => p.service === service && p.active !== false);
  if (!name || NO_PACKAGE.test(name)) return '';
  const byTitle = mine.find((p) => norm(p.title) === norm(name) || (p.radius_profile && norm(p.radius_profile) === norm(name)));
  if (byTitle) return byTitle.id;
  const samePrice = (list) => list.find((p) => Number(p.price) === Number(price)) ?? (list.length === 1 ? list[0] : null);
  if (service === 'pppoe') {
    const mb = /(\d+(?:\.\d+)?)\s*m/i.exec(name);
    if (mb) { const hit = samePrice(mine.filter((p) => Number(p.rate_down) === Number(mb[1]) * 1000)); if (hit) return hit.id; }
  } else {
    const mins = minutesOf(name);
    if (mins) { const hit = samePrice(mine.filter((p) => Number(p.duration_min) === mins)); if (hit) return hit.id; }
  }
  return '';
}

export default function ImportClients({ file, onClose, onDone }) {
  const [rows, setRows] = useState(null);         // parsed + sorted rows
  const [plans, setPlans] = useState([]);
  const [routers, setRouters] = useState([]);
  const [opt, setOpt] = useState({ pppoe: true, hotspot: false, wallet: true, routerId: '', map: {}, accountFrom: 'username' });
  const [run, setRun] = useState(null);           // { done, total, results, busy, error }
  const [error, setError] = useState(null);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const [text, ps, rs] = await Promise.all([file.text(), api.plans(), api.routers()]);
        if (!live) return;
        const raw = parseCsv(text);
        if (!raw.length) { setError('That file has no rows.'); return; }
        const hasService = ALIASES.service.some((a) => a in raw[0]) || ALIASES.connection.some((a) => a in raw[0]);
        const today = new Date().toLocaleDateString('en-CA');
        const parsed = raw.map((r, i) => {
          const kind = `${pick(r, 'service')} ${pick(r, 'connection')}`.toLowerCase();
          const user = pick(r, 'username');
          const mac = pick(r, 'mac') || (MAC.test(user) ? user : '');
          const service = kind.includes('pppoe') ? 'pppoe'
            : kind.includes('hotspot') ? 'hotspot'
              : mac ? 'hotspot'
                : !hasService ? 'pppoe' : null;
          const [phone, phoneAlt] = phones(pick(r, 'phone'));
          const expiresOn = day(pick(r, 'expires'));
          const plan = pick(r, 'plan') || pick(r, 'profile');
          return {
            line: i + 2, service, mac, phone, phoneAlt: pick(r, 'phoneAlt') || phoneAlt,
            name: pick(r, 'name'), accountCode: pick(r, 'account'), username: service === 'pppoe' ? user : '',
            password: service === 'pppoe' ? pick(r, 'password') : '', expiresOn, location: pick(r, 'location'),
            email: pick(r, 'email'), balance: Number(pick(r, 'balance').replace(/,/g, '')) || 0, staticIp: pick(r, 'staticIp'),
            router: pick(r, 'router'), planName: NO_PACKAGE.test(plan) ? '' : plan, price: pick(r, 'price'),
            // A hotspot package the file marks as off has run out even when its date is today (a 2-hour bundle from this morning).
            live: service === 'hotspot' ? !!expiresOn && expiresOn >= today && !/off|inactive|expired|disabled/i.test(pick(r, 'status')) : true,
          };
        });
        const map = {};
        for (const r of parsed) {
          if (!r.service) continue;
          const key = `${r.service}|${r.planName}`;
          if (!(key in map)) map[key] = guessPlan(r.planName, r.price, r.service, ps);
        }
        // The router the file names, when we have one by that name.
        const named = [...new Set(parsed.map((r) => r.router).filter(Boolean))];
        const hit = rs.find((x) => named.some((n) => norm(n) === norm(x.name)));
        setPlans(ps); setRouters(rs); setRows(parsed);
        setOpt((o) => ({ ...o, map, routerId: hit?.id ?? (rs.length === 1 ? rs[0].id : '') }));
      } catch (e) { if (live) setError(e.message); }
    })();
    return () => { live = false; };
  }, [file]);

  const counts = useMemo(() => {
    if (!rows) return null;
    const pppoe = rows.filter((r) => r.service === 'pppoe');
    const hs = rows.filter((r) => r.service === 'hotspot');
    return {
      pppoe: pppoe.length, hotspot: hs.length, hotspotLive: hs.filter((r) => r.live).length,
      unknown: rows.filter((r) => !r.service).length, balances: pppoe.filter((r) => r.balance > 0).length,
    };
  }, [rows]);

  // A PPPoE row with both a username and an account number, to show what each choice gives.
  const sample = useMemo(() => (rows ?? []).find((r) => r.service === 'pppoe' && r.username && r.accountCode && r.username !== r.accountCode), [rows]);

  const chosen = useMemo(() => (rows ?? []).filter((r) =>
    (r.service === 'pppoe' && opt.pppoe) || (r.service === 'hotspot' && opt.hotspot && r.live)), [rows, opt.pppoe, opt.hotspot]);

  const packages = useMemo(() => {
    const m = new Map();
    for (const r of chosen) {
      const key = `${r.service}|${r.planName}`;
      m.set(key, { key, service: r.service, name: r.planName, n: (m.get(key)?.n ?? 0) + 1 });
    }
    return [...m.values()].sort((a, b) => a.service.localeCompare(b.service) || b.n - a.n);
  }, [chosen]);
  const hotspotUnmatched = packages.filter((p) => p.service === 'hotspot' && !opt.map[p.key]).reduce((t, p) => t + p.n, 0);

  const start = async () => {
    const send = chosen.map((r) => ({
      line: r.line, service: r.service, name: r.name, phone: r.phone, phoneAlt: r.phoneAlt, // The account number: the PPPoE username (as most ISPs moving across had it), or the file's own account column.
      accountCode: opt.accountFrom === 'username' && r.service === 'pppoe' ? (r.username || r.accountCode) : r.accountCode,
      planId: opt.map[`${r.service}|${r.planName}`] || null, username: r.username, password: r.password,
      expiresOn: r.expiresOn, location: r.location, email: r.email, balance: r.balance, staticIp: r.staticIp, mac: r.mac,
    }));
    setRun({ done: 0, total: send.length, results: [], busy: true });
    const all = [];
    for (let i = 0; i < send.length; i += 100) {
      try {
        const out = await api.importClients({ rows: send.slice(i, i + 100), routerId: opt.routerId || null, wallet: opt.wallet });
        all.push(...out.results);
        if (opt.wallet && !out.wallet) all.walletRefused = true;
      } catch (e) {
        all.push(...send.slice(i, i + 100).map((r) => ({ line: r.line, status: 'failed', error: e.message })));
      }
      setRun({ done: Math.min(i + 100, send.length), total: send.length, results: [...all], busy: true, walletRefused: all.walletRefused });
    }
    setRun((x) => ({ ...x, busy: false }));
    onDone?.();
  };

  const byLine = useMemo(() => new Map((rows ?? []).map((r) => [r.line, r])), [rows]);
  const report = () => downloadCsv(`import-report-${new Date().toISOString().slice(0, 10)}.csv`, [
    ['line', 'name', 'service', 'login or device', 'result', 'account / voucher', 'details'],
    ...run.results.map((x) => {
      const r = byLine.get(x.line) ?? {};
      return [x.line, r.name, r.service, r.username || r.mac, x.status, x.account ?? x.voucher ?? '', x.error ?? x.note ?? ''];
    }),
  ]);

  const tally = run ? ['created', 'already', 'skipped', 'failed'].map((k) => [k, run.results.filter((x) => x.status === k).length]) : [];
  const label = { created: 'imported', already: 'already here', skipped: 'skipped', failed: 'failed' };
  const box = { border: `1px solid ${color.line}`, borderRadius: 8, padding: 10, display: 'grid', gap: 6 };

  return (
    <Modal
      open
      width={640}
      title={`Import clients — ${file.name}`}
      onClose={() => !run?.busy && onClose()}
      footer={(
        <>
          {run && !run.busy && <Button onClick={report}>Download report</Button>}
          <Button onClick={onClose} disabled={run?.busy}>{run && !run.busy ? 'Done' : 'Cancel'}</Button>
          {!run && rows && (
            <Button variant="primary" onClick={start} disabled={!chosen.length}>
              Import {chosen.length}
            </Button>
          )}
        </>
      )}
    >
      {error && <div style={{ color: color.rust, fontSize: 13 }}>{error}</div>}
      {!rows && !error && <div style={{ color: color.muted, fontSize: 13 }}>Reading the file…</div>}

      {rows && !run && (
        <div style={{ display: 'grid', gap: 10, fontSize: 13 }}>
          <span>
            <strong>{rows.length}</strong> row(s): {counts.pppoe} PPPoE, {counts.hotspot} hotspot
            {counts.unknown ? `, ${counts.unknown} with no service type (left out)` : ''}.
          </span>

          <div style={box}>
            <strong>What to bring in</strong>
            <label style={{ cursor: 'pointer' }}>
              <input type="checkbox" checked={opt.pppoe} disabled={!counts.pppoe} onChange={(e) => setOpt((o) => ({ ...o, pppoe: e.target.checked }))} />{' '}
              PPPoE clients ({counts.pppoe}) — with their username, password, account number, expiry date and location (spaces are taken out of usernames and account numbers: a customer whose username had one must have their router set to the new one)
            </label>
            <label style={{ cursor: 'pointer' }}>
              <input type="checkbox" checked={opt.hotspot} disabled={!counts.hotspotLive} onChange={(e) => setOpt((o) => ({ ...o, hotspot: e.target.checked }))} />{' '}
              Hotspot customers with time left ({counts.hotspotLive} of {counts.hotspot}) — each gets a voucher tied to their
              device on Hotspot → Vouchers, for the time left until the end of their expiry date in whole hours (20-79 minutes
              left gives 1 hour, 80-139 gives 2, and so on; never longer than the package). Anyone with under 20 minutes left is skipped
            </label>
            {opt.pppoe && counts.balances > 0 && (
              <label style={{ cursor: 'pointer' }}>
                <input type="checkbox" checked={opt.wallet} onChange={(e) => setOpt((o) => ({ ...o, wallet: e.target.checked }))} />{' '}
                Put each client's balance in their wallet ({counts.balances} have one)
              </label>
            )}
          </div>

          {opt.pppoe && sample && (
            <label style={{ display: 'grid', gap: 4 }}>
              <strong>Account number</strong>
              <select value={opt.accountFrom} onChange={(e) => setOpt((o) => ({ ...o, accountFrom: e.target.value }))}
                style={{ padding: 8, borderRadius: 8, border: `1px solid ${color.line}`, fontSize: 13 }}>
                <option value="username">Same as the PPPoE username (e.g. {sample.username})</option>
                <option value="account">From the account number column (e.g. {sample.accountCode})</option>
              </select>
            </label>
          )}

          <label style={{ display: 'grid', gap: 4 }}>
            <strong>Router</strong>
            <select value={opt.routerId} onChange={(e) => setOpt((o) => ({ ...o, routerId: e.target.value }))}
              style={{ padding: 8, borderRadius: 8, border: `1px solid ${color.line}`, fontSize: 13 }}>
              <option value="">No router</option>
              {routers.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
            </select>
          </label>

          {!!packages.length && (
            <div style={box}>
              <strong>Packages</strong>
              <span style={{ color: color.muted }}>Which of your packages each one in the file becomes.</span>
              {packages.map((p) => (
                <div key={p.key} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, alignItems: 'center' }}>
                  <span style={{ fontFamily: font.mono, fontSize: 12.5 }}>
                    {p.name || '(none)'} <span style={{ color: color.muted }}>· {p.service === 'pppoe' ? 'PPPoE' : 'hotspot'} · {p.n}</span>
                  </span>
                  <select value={opt.map[p.key] ?? ''} onChange={(e) => setOpt((o) => ({ ...o, map: { ...o.map, [p.key]: e.target.value } }))}
                    style={{ padding: 6, borderRadius: 8, border: `1px solid ${color.line}`, fontSize: 13 }}>
                    <option value="">{p.service === 'pppoe' ? 'No package' : 'Choose a package'}</option>
                    {plans.filter((x) => x.service === p.service).map((x) => (
                      <option key={x.id} value={x.id}>{x.title}{x.price != null ? ` · ${x.price}` : ''}</option>
                    ))}
                  </select>
                </div>
              ))}
              {hotspotUnmatched > 0 && (
                <span style={{ color: color.amberInk }}>{hotspotUnmatched} hotspot row(s) have no package chosen and will fail.</span>
              )}
            </div>
          )}

          <span style={{ color: color.muted }}>
            Nobody is sent an SMS. A PPPoE username or device that is already here is left alone, so the same file can be
            imported again safely. Every client gets a customer-portal login.
          </span>
        </div>
      )}

      {run && (
        <div style={{ display: 'grid', gap: 10, fontSize: 13 }}>
          <span>
            {run.busy ? `Importing… ${run.done} of ${run.total}` : `Finished: ${run.total} row(s).`}{' '}
            {tally.filter(([, n]) => n).map(([k, n]) => `${n} ${label[k]}`).join(' · ')}
          </span>
          {run.walletRefused && (
            <span style={{ color: color.amberInk }}>Balances were not brought across: that needs permission to edit clients.</span>
          )}
          {!run.busy && (
            <div style={{ maxHeight: 260, overflow: 'auto', fontFamily: font.mono, fontSize: 12 }}>
              {run.results.filter((x) => x.status === 'failed' || x.note).slice(0, 200).map((x, i) => {
                const r = byLine.get(x.line) ?? {};
                return (
                  <div key={i} style={{ color: x.status === 'failed' ? color.rust : undefined }}>
                    line {x.line} {r.name || r.username || r.mac}: {x.status === 'failed' ? x.error : `${label[x.status]}${x.account ? ` (${x.account})` : ''} — ${x.note}`}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
