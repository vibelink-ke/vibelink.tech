import React from 'react';
import { NavLink } from 'react-router-dom';
import { color } from '../theme/tokens';
import { useStore } from '../state/store';

/**
 * The fibre pages side by side: OLTs of any make, SmartOLT and TR-069 devices. The same three sit under "OLTs" in the sidebar;
 * these tabs move between them without going back to it. A page the person may not see is left out, and SmartOLT only shows
 * for an ISP that has connected it (or someone who may set it up).
 */
const TABS = [
  { to: '/olts', label: 'All OLTs', perm: 'olts.view' },
  { to: '/smartolt', label: 'SmartOLT', perm: 'smartolt.view', feature: 'smartolt', setupPerm: 'smartolt.manage' },
  { to: '/tr069', label: 'TR-069 devices', perm: 'tr069.view' },
];

export default function OltTabs() {
  const store = useStore();
  const perms = store.session?.perms ?? {};
  const tabs = TABS.filter((t) => (!t.perm || perms[t.perm])
    && (!t.feature || store.session?.features?.[t.feature] || (t.setupPerm && perms[t.setupPerm])));
  if (tabs.length < 2) return null;
  return (
    <div style={{ display: 'flex', gap: 2, padding: 4, background: '#fff', border: `1px solid ${color.line}`, borderRadius: 10, alignSelf: 'flex-start', flexWrap: 'wrap' }}>
      {tabs.map((t) => (
        <NavLink key={t.to} to={t.to} style={{ textDecoration: 'none' }}>
          {({ isActive }) => (
            <span style={{
              display: 'inline-block', padding: '7px 13px', borderRadius: 7, fontSize: 13,
              fontWeight: isActive ? 600 : 500, background: isActive ? '#e7f5ef' : 'transparent', color: isActive ? color.green : color.neutralInk,
            }}
            >
              {t.label}
            </span>
          )}
        </NavLink>
      ))}
    </div>
  );
}
