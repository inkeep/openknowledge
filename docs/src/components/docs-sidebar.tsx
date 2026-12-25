'use client';

import { Sidebar, useSidebar } from 'fumadocs-ui/layouts/docs/slots/sidebar';
import { Activity, type ComponentProps } from 'react';

export function DocsSidebar(props: ComponentProps<typeof Sidebar>) {
  const sidebar = <Sidebar {...props} />;
  return useSidebar().mode === 'full' ? <Activity>{sidebar}</Activity> : sidebar;
}
