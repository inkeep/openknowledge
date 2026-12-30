import type { BrainIdentity, CloudBrainId } from '@inkeep/openknowledge-core/names';
import { onlyCloudBrain } from '@inkeep/openknowledge-core/public-api';
import { queryOptions } from '@tanstack/react-query';
import { startArrivalServerRead } from '@/lib/arrival-server-read';
import { clients } from '@/lib/data/clients/installed-clients';
import { queryClient } from '@/lib/data/query-client';
import { offlineRouteEntry, readRouteBrains } from '@/lib/offline-routes';
import { type AccessUnread, accessUnread, brainAccessFailure } from '../brain-access';
import { type AnsweredBrain, brainEntryGeneration, startBrainEntryById } from '../brain-entry';
import { accountApiOf, readShellQuery, shellAccountApi, shellQueries } from '../shell-data';
import { shellBrainPath } from '../shell-paths';
import { readThisComputerAccount } from './this-computer-account';

export type CloudBrainIdentity = Extract<BrainIdentity, { readonly host: 'cloud' }>;

export interface ShownCloudBrain {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly workspace: string;
  readonly brain: string;
  readonly name: string;
  readonly answered?: AnsweredBrain;
  readonly savedBrainId?: CloudBrainId;
}

export type CloudBrainArrival =
  | { readonly kind: 'shown'; readonly brain: ShownCloudBrain }
  | { readonly kind: 'signed-out' }
  | { readonly kind: 'refused' }
  | ({ readonly kind: 'unreachable' } & AccessUnread)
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
      return { kind: 'unreachable', ...accessUnread(error) };
  }
}

function openingBrainOptions(accountId: string, brainId: CloudBrainIdentity['brainId']) {
  const { queryKey } = shellQueries(accountId).brain(brainId);
  return queryOptions({
    queryKey: [...queryKey, 'opening'],
    queryFn: async ({ signal }): Promise<AnsweredBrain> => {
      const generation = brainEntryGeneration();
      const askedAt = Date.now();
      const { brains } = shellAccountApi(accountId);
      const brain = onlyCloudBrain(await brains.get({ brainId }, { signal }));
      if ((queryClient.getQueryState(queryKey)?.dataUpdatedAt ?? 0) < askedAt)
        queryClient.setQueryData(queryKey, brain);
      return { brain, at: Date.now(), generation };
    },
    staleTime: 0,
  });
}

function readOpeningBrain(
  accountId: string,
  { brainId, server }: CloudBrainIdentity,
): Promise<AnsweredBrain> {
  const { brains } = accountApiOf(accountId);
  startArrivalServerRead({ server, accountId }, brainId, (signal) =>
    brains.server.get({ brainId }, { signal }),
  );
  return readShellQuery(openingBrainOptions(accountId, brainId));
}

function savedShownBrain(
  accountId: string,
  { brainId, server }: CloudBrainIdentity,
): ShownCloudBrain | null {
  const route = readRouteBrains().find(
    (each) => each.brainId === brainId && each.accountId === accountId,
  );
  const saved = route === undefined ? null : offlineRouteEntry(route.brainPath, server);
  if (route === undefined || saved === null || saved.bootstrap.principal === null) return null;
  const [, workspace = '', brain = ''] = route.brainPath.split('/');
  return {
    accountId,
    workspaceId: route.workspaceId,
    workspace,
    brain,
    name: saved.name,
    savedBrainId: brainId,
  };
}

async function readShownBrain(
  accountId: string,
  identity: CloudBrainIdentity,
  opens: boolean,
): Promise<CloudBrainArrival> {
  const saved = opens ? savedShownBrain(accountId, identity) : null;
  if (saved !== null) return { kind: 'shown', brain: saved };
  const answered = opens ? await readOpeningBrain(accountId, identity) : undefined;
  const brain =
    answered?.brain ?? (await readShellQuery(shellQueries(accountId).brain(identity.brainId)));
  return {
    kind: 'shown',
    brain: {
      accountId,
      workspaceId: brain.workspaceId,
      workspace: brain.workspaceAlias,
      brain: brain.alias,
      name: brain.name,
      answered,
    },
  };
}

export function startShownBrainEntry(
  { answered, savedBrainId, workspace, brain }: ShownCloudBrain,
  hash = '',
): ReturnType<typeof startBrainEntryById> | null {
  const brainPath = shellBrainPath(workspace, brain);
  if (savedBrainId !== undefined)
    return startBrainEntryById(brainPath, hash, { savedBrainId, behindSavedPage: true });
  return answered?.brain.status === 'ready'
    ? startBrainEntryById(brainPath, hash, { answered })
    : null;
}

export async function classifyCloudBrain(
  brain: CloudBrainIdentity,
  { opens = false }: { readonly opens?: boolean } = {},
): Promise<CloudBrainArrival> {
  const { cloudServer, thisComputer } = clients();
  if (thisComputer === null) throw new Error('This page has no clients for this computer.');
  if (brain.server !== cloudServer) return { kind: 'refused' };
  const startedAt = Date.now();
  const account = await readThisComputerAccount(thisComputer.backgroundProcess);
  const accountMs = Date.now() - startedAt;
  const arrival: CloudBrainArrival =
    account.kind === 'signed-in'
      ? await readShownBrain(account.accountId, brain, opens).catch(arrivalOfFailure)
      : { kind: account.kind };
  const cause = account.kind === 'cannot-say' ? ` (${account.cause})` : '';
  console.info(
    `[cloud-arrival] ${arrival.kind}${cause} after ${Date.now() - startedAt}ms (account ${accountMs}ms) at ${Math.round(performance.now())}ms after the page loaded`,
  );
  return arrival;
}
