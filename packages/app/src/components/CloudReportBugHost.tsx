import { CLOUD_REPORT_OPEN_EVENT } from '@inkeep/openknowledge-core/cloud-request-headers';
import type { ReactNode } from 'react';
import type { OkMenuActionOrigin } from '@/lib/desktop-bridge-types';
import { announceAppReporter } from '@/lib/report-bug';
import { ReportBugHost } from './ReportBugHost';

function subscribe(start: (origin: OkMenuActionOrigin) => void) {
  const open = () => start({ launcherBorne: true });
  window.addEventListener(CLOUD_REPORT_OPEN_EVENT, open);
  const withdraw = announceAppReporter();
  return () => {
    window.removeEventListener(CLOUD_REPORT_OPEN_EVENT, open);
    withdraw();
  };
}

export function CloudReportBugHost({ children }: { children?: ReactNode }) {
  return <ReportBugHost subscribe={subscribe}>{children}</ReportBugHost>;
}
