import type { ReactNode } from 'react';
import type { OkMenuActionOrigin } from '@/lib/desktop-bridge-types';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import { ReportBugHost } from './ReportBugHost';

function subscribe(start: (origin: OkMenuActionOrigin) => void) {
  return subscribeLocalMenuAction(['report-bug'], (_action, origin) => start(origin));
}

export function ReportBugMenuTrigger({ children }: { children?: ReactNode }) {
  return <ReportBugHost subscribe={subscribe}>{children}</ReportBugHost>;
}
