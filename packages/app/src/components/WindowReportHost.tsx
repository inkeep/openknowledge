import { isCloudWebShell } from '@inkeep/openknowledge-core/launcher-shell';
import type { ReactNode } from 'react';
import { CloudReportBugHost } from './CloudReportBugHost';
import { ReportBugMenuTrigger } from './ReportBugMenuTrigger';

export function WindowReportHost({ children }: { children: ReactNode }) {
  if (window.okDesktop) return <ReportBugMenuTrigger>{children}</ReportBugMenuTrigger>;
  if (isCloudWebShell(document)) return <CloudReportBugHost>{children}</CloudReportBugHost>;
  return children;
}
