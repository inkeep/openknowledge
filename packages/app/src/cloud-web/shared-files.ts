import {
  blockedOnlyBy,
  type CloudBrain,
  can,
  type PublicApiClient,
  readBrainCapabilities,
  whyNot,
} from '@inkeep/openknowledge-core/public-api';
import { queryOptions, useQueries, useQuery } from '@tanstack/react-query';
import { useRouterState } from '@tanstack/react-router';
import { useEffect } from 'react';
import { routeOfBrainAddress } from '@/lib/app-route';
import { accountQueryPrefix, queryClient } from '@/lib/data/query-client';
import { isSameHash } from '@/lib/doc-hash';
import type { SharedFileTarget } from './shared-file-target';
import { readShellQuery, shellQueries } from './shell-data';
import { type ShellWorkspace, shellWorkspaces } from './shell-lists';
import { shellBrainPath } from './shell-paths';

export type SharedFile = Awaited<
  ReturnType<PublicApiClient['me']['sharedDocuments']['list']>
>['items'][number];

export function guestEditorReadOnly(brain: CloudBrain) {
  return (
    brain.workspaceStanding === 'guest' &&
    blockedOnlyBy(whyNot(readBrainCapabilities(brain.capabilities), 'edit'), 'workspace_read_only')
  );
}

export function guestEditorAccess(brain: CloudBrain) {
  const capabilities = readBrainCapabilities(brain.capabilities);
  return (
    brain.workspaceStanding === 'guest' && (can(capabilities, 'edit') || guestEditorReadOnly(brain))
  );
}

export interface GuestWorkspace {
  readonly brains: readonly CloudBrain[];
  readonly workspaceId: string;
  readonly alias: string;
  readonly name: string;
  readonly files: readonly SharedFile[];
}

export type GuestWorkspaceAnswer =
  | { readonly kind: 'pending' }
  | { readonly kind: 'failed'; readonly retry: () => void }
  | { readonly kind: 'none' }
  | {
      readonly kind: 'guest';
      readonly workspace: GuestWorkspace;
      readonly brainRolesKnown: boolean;
      readonly retryBrains: (() => void) | null;
      readonly retryPages: (() => void) | null;
    };

type SeenGuestWorkspace = Omit<GuestWorkspace, 'files' | 'brains'>;

export function filesInWorkspace(
  files: readonly SharedFile[],
  workspaceId: string,
): readonly SharedFile[] {
  return files.filter((file) => file.workspaceId === workspaceId);
}

export function guestWorkspaces(
  files: readonly SharedFile[],
  memberships: readonly ShellWorkspace[],
  brains: readonly CloudBrain[],
): readonly GuestWorkspace[] {
  const member = new Set(memberships.map((workspace) => workspace.workspaceId));
  const grouped = new Map<
    string,
    SeenGuestWorkspace & { brains: CloudBrain[]; files: SharedFile[] }
  >();
  function group({
    workspaceId,
    workspaceAlias: alias,
    workspaceName: name,
    workspaceStanding,
  }: Pick<SharedFile, 'workspaceId' | 'workspaceAlias' | 'workspaceName' | 'workspaceStanding'>) {
    if (workspaceStanding !== 'guest' || member.has(workspaceId)) return;
    const known = grouped.get(workspaceId);
    if (known) return known;
    const next = { workspaceId, alias, name, brains: [], files: [] };
    grouped.set(workspaceId, next);
    return next;
  }
  for (const brain of brains) group(brain)?.brains.push(brain);
  for (const file of files) group(file)?.files.push(file);
  return [...grouped.values()];
}

function seenGuestWorkspacesOptions(accountId: string | null) {
  return queryOptions({
    queryKey: [
      accountId === null ? null : accountQueryPrefix(accountId),
      'seen-guest-workspaces',
    ] as const,
    queryFn: (): readonly SeenGuestWorkspace[] => [],
    initialData: (): readonly SeenGuestWorkspace[] => [],
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
  });
}

export function forgetGuestWorkspace(accountId: string, workspaceId: string): void {
  queryClient.setQueryData(seenGuestWorkspacesOptions(accountId).queryKey, (seen) =>
    seen?.filter((workspace) => workspace.workspaceId !== workspaceId),
  );
}

export async function guestLeaveDestination(
  accountId: string,
  workspaceId: string,
): Promise<'stay' | 'home' | GuestWorkspace> {
  const queries = shellQueries(accountId);
  const files = await readShellQuery({ ...queries.sharedFiles(), staleTime: 0 }).catch(
    () => undefined,
  );
  const brains = queryClient.getQueryData(queries.discoveredBrains().queryKey);
  const workspaces = queryClient.getQueryData(queries.workspaces().queryKey);
  if (!files || !brains || !workspaces) return 'stay';
  const memberships = shellWorkspaces(workspaces);
  const guests = guestWorkspaces(files.items, memberships, brains.items);
  if (guests.some((guest) => guest.workspaceId === workspaceId)) return 'stay';
  return memberships.length === 0 && guests[0] ? guests[0] : 'home';
}

export function useSharedFiles(
  accountId: string | null,
  { retryOnMount = true } = {},
): {
  readonly files: readonly SharedFile[];
  readonly status: 'pending' | 'failed' | 'ready';
  readonly retry: () => void;
} {
  const query = useQueries({
    queries: (accountId === null ? [] : [accountId]).map((id) => ({
      ...shellQueries(id).sharedFiles(),
      retryOnMount,
    })),
  }).at(0);
  if (query === undefined) return { files: [], status: 'pending', retry: () => {} };
  return {
    files: query.data?.items ?? [],
    status: query.data !== undefined ? 'ready' : query.errorUpdatedAt > 0 ? 'failed' : 'pending',
    retry: () => void query.refetch(),
  };
}

export function useGuestShares(
  accountId: string | null,
  memberships: readonly ShellWorkspace[] | null,
) {
  const shared = useSharedFiles(accountId, { retryOnMount: false });
  const brains = useQueries({
    queries: (accountId === null ? [] : [accountId]).map((id) => ({
      ...shellQueries(id).discoveredBrains(),
      retryOnMount: false,
    })),
  }).at(0);
  const guests =
    memberships === null
      ? []
      : guestWorkspaces(shared.files, memberships, brains?.data?.items ?? []);
  const seenJson = JSON.stringify(
    guests.map(({ workspaceId, alias, name }) => ({ workspaceId, alias, name })),
  );
  useEffect(() => {
    const seen: readonly SeenGuestWorkspace[] = JSON.parse(seenJson);
    if (accountId === null || seen.length === 0) return;
    queryClient.setQueryData(seenGuestWorkspacesOptions(accountId).queryKey, (known = []) => {
      const merged = [
        ...known.filter(
          (workspace) => !seen.some((current) => current.workspaceId === workspace.workspaceId),
        ),
        ...seen,
      ];
      return JSON.stringify(merged) === JSON.stringify(known) ? known : merged;
    });
  }, [accountId, seenJson]);
  return { guests, shared, brains };
}

export function useGuestWorkspaces(
  accountId: string | null,
  memberships: readonly ShellWorkspace[] | null,
) {
  const { guests, shared, brains } = useGuestShares(accountId, memberships);
  return shared.status === 'pending' || brains === undefined || brains.isPending ? [] : guests;
}

export function useGuestWorkspace(
  accountId: string | null,
  alias: string | null,
  memberships: readonly ShellWorkspace[] | null,
): GuestWorkspaceAnswer {
  const { shared, brains, guests } = useGuestShares(alias === null ? null : accountId, memberships);
  const seen = useQuery({
    ...seenGuestWorkspacesOptions(accountId),
    enabled: accountId !== null,
  }).data;
  if (alias === null || accountId === null) return { kind: 'none' };
  if (memberships === null || brains === undefined) return { kind: 'pending' };
  if (memberships.some((workspace) => workspace.alias === alias)) return { kind: 'none' };
  const current = guests.find((workspace) => workspace.alias === alias);
  if (current !== undefined) {
    return {
      kind: 'guest',
      workspace: current,
      brainRolesKnown: brains.data !== undefined,
      retryBrains:
        brains.data === undefined && brains.errorUpdatedAt > 0 ? () => void brains.refetch() : null,
      retryPages: shared.status === 'failed' ? shared.retry : null,
    };
  }
  if (shared.status === 'failed') return { kind: 'failed', retry: shared.retry };
  if (brains.isLoadingError) return { kind: 'failed', retry: () => void brains.refetch() };
  if (shared.status === 'pending' || brains.data === undefined) return { kind: 'pending' };
  const remembered = seen.find((workspace) => workspace.alias === alias);
  return remembered === undefined
    ? { kind: 'none' }
    : {
        kind: 'guest',
        workspace: { ...remembered, files: [], brains: [] },
        brainRolesKnown: true,
        retryBrains: null,
        retryPages: null,
      };
}

export function useIsSharedFileOpen(): (target: SharedFileTarget) => boolean {
  const href = useRouterState({ select: (state) => state.location.href });
  return (target) =>
    isSameHash(
      routeOfBrainAddress(
        shellBrainPath(target.workspace, target.brain),
        new URL(href, window.location.origin),
      ),
      `#${target.hash.replace(/^#/, '')}`,
    );
}
