import React from 'react';
import { useSearchParams } from 'react-router-dom';
import { useStore } from '../state/store';
import { Screen, Tabs } from '../ui/primitives';
import Attendance from './Attendance';
import { LeaveBody } from './Leave';

/**
 * Staff → Attendance: the team's clock-ins, lateness and hours (attendance.view), and Leave (everyone: their own
 * balance and requests; leave.approve also approves the team's). ?tab=leave opens on Leave.
 */
export default function AttendancePage() {
  const store = useStore();
  const canSeeTeam = !!(store.session?.perms?.['attendance.view'] || store.session?.superAdmin);
  const canLeave = !!(store.session?.perms?.['leave.request'] || store.session?.superAdmin);
  const [params, setParams] = useSearchParams();
  const tab = !canSeeTeam ? 'leave' : params.get('tab') === 'leave' && canLeave ? 'leave' : 'attendance';
  return (
    <Screen title="Attendance" subtitle="Clock-ins and clock-outs, lateness and hours, and leave.">
      {canSeeTeam && canLeave && (
        <Tabs tabs={[{ id: 'attendance', label: 'Attendance' }, { id: 'leave', label: 'Leave' }]} value={tab} onChange={(t) => setParams(t === 'leave' ? { tab: 'leave' } : {}, { replace: true })} />
      )}
      {tab === 'leave' ? <LeaveBody /> : <Attendance />}
    </Screen>
  );
}
