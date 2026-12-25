import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { t } from '@lingui/core/macro';
import { queryClient, refreshReads } from '@/lib/data/query-client';
import { settingsKeys, workspaceReads } from '@/lib/data/settings-keys';
import { isolatePath } from '@/lib/path-utils';
import {
  companyAccessIsOnScreen,
  type SetupFollowUps,
  setupPageLeft,
  writeSetupFollowUps,
} from '@/lib/setup-follow-ups';
import { toast, toastId } from '@/lib/toast';
import {
  approveCompanyAccess,
  type CreatedCompanyAccess,
  recordProductUpdatesSignUp,
  signUpForProductUpdates,
} from './setup-workspace';

type FollowUpEnd = 'done' | 'failed' | 'pending';

function companyAccessEnd(workspaceId: string, access: CreatedCompanyAccess): FollowUpEnd {
  switch (access.kind) {
    case 'signed-out':
      return 'pending';
    case 'approved':
    case 'not-requested':
      return 'done';
    case 'refused':
    case 'failed':
    case 'unconfirmed':
      return companyAccessIsOnScreen(workspaceId) ? 'done' : 'failed';
  }
}

function companyAccessFailure(requestedDomain: string): string {
  const domain = isolatePath(requestedDomain);
  return t`OpenKnowledge couldn't confirm that people at ${domain} can join your workspace on their own. Check Company access in Settings › Members.`;
}

function showFollowUpFailures({ workspaceId, companyAccess, newsletter }: SetupFollowUps): void {
  const failures = [
    companyAccess?.state === 'failed' ? companyAccessFailure(companyAccess.domain) : null,
    newsletter?.state === 'failed'
      ? t`You aren't subscribed to product updates yet. To sign up, open Resources › Subscribe in your workspace.`
      : null,
  ].filter((failure) => failure !== null);
  if (failures.length === 0) return;
  toast.show({
    id: toastId(`setup-follow-ups:${workspaceId}`),
    tone: 'warning',
    title: t`Your workspace was created, but not every setup step finished`,
    description: failures.join(' '),
    lifetime: { kind: 'until-closed' },
    testId: 'setup-follow-ups-notice',
  });
}

export interface SetupFollowUpRun {
  readonly companyAccess: Promise<CreatedCompanyAccess> | null;
  readonly settled: Promise<void>;
}

async function productUpdatesEnd(
  api: PublicApiClient,
  newsletter: NonNullable<SetupFollowUps['newsletter']>,
  signedUp: (newsletter: NonNullable<SetupFollowUps['newsletter']>) => void,
): Promise<NonNullable<SetupFollowUps['newsletter']> | null> {
  if (newsletter.state === 'pending') {
    if (!(await signUpForProductUpdates(newsletter.email)))
      return { ...newsletter, state: 'failed' };
    signedUp({ ...newsletter, state: 'signed-up' });
  }
  if ((await recordProductUpdatesSignUp(api)) === 'signed-out')
    return { ...newsletter, state: 'signed-up' };
  void queryClient.refetchQueries(
    { predicate: (query) => query.queryKey.at(-1) === 'personal-settings' },
    { cancelRefetch: true },
  );
  return null;
}

function unfinished({ companyAccess, newsletter }: SetupFollowUps): boolean {
  return (
    companyAccess?.state === 'pending' || (newsletter !== null && newsletter.state !== 'failed')
  );
}

export function runSetupFollowUps(
  api: PublicApiClient,
  accountId: string,
  started: SetupFollowUps,
): SetupFollowUpRun {
  let current = started;
  const { workspaceId, membershipApplied, companyAccess, newsletter } = started;
  const save = (next: SetupFollowUps) => {
    if (setupPageLeft(workspaceId)) return;
    current = next;
    writeSetupFollowUps(accountId, next);
  };
  const requested = companyAccess?.state === 'pending' ? companyAccess.domain : null;
  const approved =
    requested === null
      ? null
      : approveCompanyAccess(api, { id: workspaceId, membershipApplied }, requested);
  const settled = Promise.all([
    approved?.then((access) => {
      if (access.kind === 'approved')
        refreshReads(queryClient, [
          settingsKeys(accountId).workspaceCompanyDomains(workspaceId),
          ...workspaceReads(accountId),
        ]);
      const end = companyAccessEnd(workspaceId, access);
      save({
        ...current,
        companyAccess:
          end === 'done' || requested === null ? null : { domain: requested, state: end },
      });
    }),
    newsletter !== null && newsletter.state !== 'failed'
      ? productUpdatesEnd(api, newsletter, (signedUp) =>
          save({ ...current, newsletter: signedUp }),
        ).then((ended) => save({ ...current, newsletter: ended }))
      : undefined,
  ]).then(() => {
    if (setupPageLeft(workspaceId) || unfinished(current)) return;
    showFollowUpFailures(current);
    save({ ...current, companyAccess: null, newsletter: null });
  });
  return { companyAccess: approved, settled };
}
