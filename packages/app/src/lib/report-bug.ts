import { CLOUD_REPORT_APP_ATTRIBUTE } from '@inkeep/openknowledge-core/bug-report-consent';
import {
  CLOUD_REPORT_READY_ATTRIBUTE,
  CLOUD_REPORT_READY_EVENT,
  requestCloudReport,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import { createContext, use, useSyncExternalStore } from 'react';
import type { ReportBugAgentChat } from '@/components/ReportBugDialogBody';
import { launchersLeft } from '@/lib/bug-report-capture';
import type { OkMenuActionOrigin } from '@/lib/desktop-bridge-types';

export interface ReportOrigin extends OkMenuActionOrigin {
  readonly agentChat?: ReportBugAgentChat;
}

type StartReport = (origin: ReportOrigin, beforeOpen?: () => void) => void;
export const DesktopReportContext = createContext<StartReport | null>(null);

interface ReportBug {
  readonly kind: 'desktop' | 'web';
  readonly available: boolean;
  readonly start: StartReport;
}

function subscribeReporterReady(onChange: () => void): () => void {
  window.addEventListener(CLOUD_REPORT_READY_EVENT, onChange);
  return () => window.removeEventListener(CLOUD_REPORT_READY_EVENT, onChange);
}

function readReporterReady(): boolean {
  const root = document.documentElement;
  return (
    root.hasAttribute(CLOUD_REPORT_APP_ATTRIBUTE) || root.hasAttribute(CLOUD_REPORT_READY_ATTRIBUTE)
  );
}

function readReporterReadyOnServer(): boolean {
  return false;
}

export function announceAppReporter(): () => void {
  const root = document.documentElement;
  root.setAttribute(CLOUD_REPORT_APP_ATTRIBUTE, '');
  window.dispatchEvent(new Event(CLOUD_REPORT_READY_EVENT));
  return () => {
    root.removeAttribute(CLOUD_REPORT_APP_ATTRIBUTE);
    window.dispatchEvent(new Event(CLOUD_REPORT_READY_EVENT));
  };
}

export function useReportBug(): ReportBug {
  const start = use(DesktopReportContext);
  const reporterReady = useSyncExternalStore(
    subscribeReporterReady,
    readReporterReady,
    readReporterReadyOnServer,
  );
  if (start !== null) return { kind: 'desktop', available: true, start };
  return {
    kind: 'web',
    available: reporterReady,
    start(_origin, beforeOpen) {
      beforeOpen?.();
      void launchersLeft().then(() => requestCloudReport(window));
    },
  };
}
