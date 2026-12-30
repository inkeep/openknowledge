import { useState, useSyncExternalStore } from 'react';
import { ReportBugDialog } from '@/components/ReportBugDialog';
import { useShownBrain } from '@/lib/brain-scope';
import {
  BUG_REPORT_NO_CAPTURE,
  useCrashInviteTurn,
  useReportScopeChange,
} from '@/lib/bug-report-capture';
import { crashInviteStore } from '@/lib/crash-invite-store';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';

export function ReportBugCrashInviteTrigger({ bridge }: { bridge: OkDesktopBridge }) {
  const invite = useSyncExternalStore(crashInviteStore.subscribe, crashInviteStore.getSnapshot);
  const shown = useShownBrain();
  const [presented, setPresented] = useState<string | null>(null);
  const turn = useCrashInviteTurn(invite !== null && invite.eventId === presented);

  useReportScopeChange((reason) => {
    if (reason === 'account') crashInviteStore.dismiss();
  });

  if (invite === null || !turn) return null;

  return (
    <ReportBugDialog
      key={invite.eventId}
      capture={BUG_REPORT_NO_CAPTURE}
      onPresented={() => setPresented(invite.eventId)}
      onClose={() => {
        void bridge.bugReport.crashAck({ eventId: invite.eventId });
        crashInviteStore.dismiss();
      }}
      systemWide={shown === null}
      crashInvite={invite}
    />
  );
}
