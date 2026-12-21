import { useEffect } from 'react';
import { useAccountSessionEnded } from '@/lib/page-account';
import { readSetupFollowUps } from '@/lib/setup-follow-ups';
import { accountApiOf, useSignedInAccount } from './shell-data';

function runFollowUps(accountId: string): void {
  const left = readSetupFollowUps(accountId);
  if (left.length === 0) return;
  void import('@/components/setup/setup-follow-up-runner')
    .then(({ runSetupFollowUps }) =>
      Promise.all(
        left.map(
          (followUps) => runSetupFollowUps(accountApiOf(accountId), accountId, followUps).settled,
        ),
      ),
    )
    .catch((error: unknown) => {
      console.warn('[setup] workspace setup follow-ups stopped', error);
    });
}

export function PendingSetupFollowUps() {
  const accountId = useSignedInAccount().data?.id;
  const ended = useAccountSessionEnded();
  useEffect(() => {
    if (accountId === undefined || ended) return;
    runFollowUps(accountId);
  }, [accountId, ended]);
  return null;
}
