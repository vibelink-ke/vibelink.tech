import React from 'react';
import { Screen } from '../ui/primitives';
import MyStaffId from './leave/MyStaffId';

export default function MyIdPage() {
  return (
    <Screen title="My staff ID" subtitle="Show this to a customer at their door. They scan the code to check you work here and that your ID is still valid.">
      <MyStaffId />
    </Screen>
  );
}
