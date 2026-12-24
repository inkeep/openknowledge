import type { BrainIdentity } from '@inkeep/openknowledge-core/names';
import type { AccessRetry } from '@/lib/brain-admission-state';
import { clients } from '@/lib/data/clients/installed-clients';
import { accessRetryOf, brainAccessFailure } from '../brain-access';
import { readShellQuery, shellQueries } from '../shell-data';
import { readThisComputerAccount } from './this-computer-account';

export type CloudBrainIdentity = Extract<BrainIdentity, { readonly host: 'cloud' }>;

export interface ShownCloudBrain {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly workspace: string;
  readonly brain: string;
  readonly name: string;
}

export type CloudBrainArrival =
  | { readonly kind: 'shown'; readonly brain: ShownCloudBrain }
  | { readonly kind: 'signed-out' }
  | { readonly kind: 'refused' }
  | { readonly kind: 'unreachable'; readonly retry: AccessRetry }
  | { readonly kind: 'background-process-needs-you' }
  | { readonly kind: 'cannot-say' };

function arrivalOfFailure(error: unknown): CloudBrainArrival {
  switch (brainAccessFailure(error, 'project')) {
    case 'signed-out':
      return { kind: 'signed-out' };
    case 'none':
      return { kind: 'refused' };
    case 'unavailable':
    case 'offline':
      return { kind: 'unreachable', retry: accessRetryOf(error) };
  }
}

async function readShownBrain(
  accountId: string,
  brainId: CloudBrainIdentity['brainId'],
): Promise<CloudBrainArrival> {
  const brain = await readShellQuery(shellQueries(accountId).brain(brainId));
  return {
    kind: 'shown',
    brain: {
      accountId,
      workspaceId: brain.workspaceId,
      workspace: brain.workspaceAlias,
      brain: brain.alias,
      name: brain.name,
    },
  };
}

export async function classifyCloudBrain(brain: CloudBrainIdentity): Promise<CloudBrainArrival> {
  const { cloudServer, thisComputer } = clients();
  if (thisComputer === null) throw new Error('This page has no clients for this computer.');
  if (brain.server !== cloudServer) return { kind: 'refused' };
  const startedAt = Date.now();
  const account = await readThisComputerAccount(thisComputer.backgroundProcess);
  const accountMs = Date.now() - startedAt;
  const arrival: CloudBrainArrival =
    account.kind === 'signed-in'
      ? await readShownBrain(account.accountId, brain.brainId).catch(arrivalOfFailure)
      : { kind: account.kind };
  const cause = account.kind === 'cannot-say' ? ` (${account.cause})` : '';
  console.info(
    `[cloud-arrival] ${arrival.kind}${cause} after ${Date.now() - startedAt}ms (account ${accountMs}ms) at ${Math.round(performance.now())}ms after the page loaded`,
  );
  return arrival;
}
