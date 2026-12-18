import React, { useEffect, useState } from 'react';
import { color, font } from '../../theme/tokens';
import { useStore } from '../../state/store';
import { api } from '../../api/client';
import { Button, Card, Field, Input, Toggle } from '../../ui/primitives';

/**
 * Optional: new clients get account numbers in the ISP's own pattern
 * (CDN197, CDN198…) instead of a random 5-digit number. Off by default.
 * Existing clients keep their numbers; staff can still type one by hand.
 */
export default function AccountFormat() {
  const store = useStore();
  const canEdit = !!store.session?.perms?.['settings.edit'];
  const [f, setF] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = () => api.accountFormat().then(setF).catch((e) => store.toast(`Could not load the account number format: ${e.message}`));
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  if (!f) return null;
  const set = (k) => (e) => setF((s) => ({ ...s, [k]: e.target.value }));
  const prefix = String(f.prefix ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const width = Math.min(8, Math.max(1, Number(f.digits) || 1));
  const example = `${prefix}${String(Math.max(0, Number(f.start) || 0)).padStart(width, '0')}`;

  const save = async () => {
    if (f.enabled && prefix.length + width < 4) {
      store.toast(prefix ? 'Too short: add digits so prefix and digits make at least 4 characters' : 'Type a prefix such as CDN in the Prefix box, or use at least 4 digits');
      return;
    }
    setBusy(true);
    try {
      const saved = await api.saveAccountFormat({ enabled: !!f.enabled, prefix, start: Number(f.start) || 1, digits: width });
      setF(saved);
      store.toast(saved.enabled ? `Saved. The next new client gets ${saved.next}` : 'Saved. New clients get a random 5-digit account number');
    } catch (e) {
      store.toast(`Could not save: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card
      title="Account number format"
      subtitle="Optional. Give new clients account numbers in your own pattern, e.g. CDN197, CDN198…"
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <Toggle
          checked={!!f.enabled}
          onChange={(v) => canEdit && setF((s) => ({ ...s, enabled: v }))}
          label="Use my own account number pattern"
          detail={f.enabled ? 'New clients and imported rows with no account number get the next number in the pattern' : 'Off: new clients get a random 5-digit number (the default)'}
        />
        {f.enabled && (
          <>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 12 }}>
              <Field label="Prefix" hint="Letters or digits, up to 8. Can be empty">
                <Input value={f.prefix ?? ''} onChange={set('prefix')} placeholder="e.g. CDN (type it)" maxLength={8} disabled={!canEdit} style={{ fontFamily: font.mono, textTransform: 'uppercase' }} />
              </Field>
              <Field label="Start from" hint="The lowest number handed out">
                <Input type="number" min="0" value={f.start ?? ''} onChange={set('start')} placeholder="1" disabled={!canEdit} />
              </Field>
              <Field label="Digits" hint="Padded with zeros: 3 gives 001">
                <Input type="number" min="1" max="8" value={f.digits ?? ''} onChange={set('digits')} placeholder="3" disabled={!canEdit} />
              </Field>
            </div>
            <div style={{ fontSize: 12.5, color: color.neutralInk }}>
              Looks like <strong style={{ fontFamily: font.mono }}>{example}</strong>
              {f.next && f.savedEnabled && <> · next new client: <strong style={{ fontFamily: font.mono }}>{f.next}</strong></>}
              . New clients get the first free number from the start number up, so gaps left by deleted clients are filled first.
            </div>
          </>
        )}
        <div style={{ fontSize: 12, color: color.muted }}>
          Existing clients keep their account numbers. To renumber one, open the client and use Change next to the account number.
        </div>
        {canEdit && (
          <div>
            <Button variant="primary" onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Save format'}</Button>
          </div>
        )}
      </div>
    </Card>
  );
}
