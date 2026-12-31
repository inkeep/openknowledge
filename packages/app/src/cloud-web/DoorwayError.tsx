import { useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { type ErrorComponentProps, useRouter } from '@tanstack/react-router';
import { useEffect } from 'react';
import { useActivePageAccountId } from '@/lib/page-account';
import { DoorwayWaitsForBackgroundProcessPage } from './desktop-window/DoorwayWaitsForBackgroundProcessPage';
import { DoorwayReadFailure, DoorwayWaitsForBackgroundProcess } from './doorway';
import { ShellPageError } from './ShellUnavailablePage';
import { shellQueries, skippedAccountQuery, useWorkspaceListRecovery } from './shell-data';

export function DoorwayError({ error }: ErrorComponentProps) {
  const { t } = useLingui();
  const router = useRouter();
  const accountId = useActivePageAccountId();
  const failed = error instanceof DoorwayReadFailure && error.read === 'workspaces';
  const list = useQuery({
    ...(failed && accountId !== null ? shellQueries(accountId).workspaces() : skippedAccountQuery),
    enabled: false,
  });
  useWorkspaceListRecovery(accountId, list.error);
  useEffect(() => {
    if (list.isSuccess) void router.invalidate();
  }, [list.isSuccess, router]);
  if (error instanceof DoorwayWaitsForBackgroundProcess)
    return <DoorwayWaitsForBackgroundProcessPage />;
  if (!(error instanceof DoorwayReadFailure)) throw error;
  const titles: Record<DoorwayReadFailure['read'], string> = {
    account: t`Your account couldn't be loaded.`,
    workspaces: t`Your workspaces couldn't be loaded.`,
    brains: t`Brains couldn't be loaded.`,
  };
  return (
    <ShellPageError
      title={titles[error.read]}
      failure={{ read: error.read, error: error.cause }}
      onRetry={() => void router.invalidate()}
      onReconnect={() => void router.invalidate()}
    />
  );
}
