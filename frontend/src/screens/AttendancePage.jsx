import React from 'react';
import { Screen } from '../ui/primitives';
import Attendance from './Attendance';

export default function AttendancePage() {
  return (
    <Screen title="Attendance" subtitle="Clock-ins and clock-outs for the whole team, lateness and hours, from the office and the field app.">
      <Attendance />
    </Screen>
  );
}
