import { CrashReportingBoundary } from '@/components/AppErrorBoundary';
import { FeedbackMenuTrigger } from '@/components/FeedbackMenuTrigger';

export function DesktopMenuDialogs() {
  return (
    <CrashReportingBoundary>
      <FeedbackMenuTrigger />
    </CrashReportingBoundary>
  );
}
