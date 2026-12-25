import { can, readWorkspaceCapabilities } from '@inkeep/openknowledge-core/public-api';
import type { MessageDescriptor } from '@lingui/core';
import { type QueryState, useQuery } from '@tanstack/react-query';
import { useBrainReadScope } from '@/lib/data/brain-read-scope';
import { queryClient } from '@/lib/data/query-client';
import { AUTHORIZED_LIST_FRESH_MS, type KnownWorkspace } from '@/lib/data/settings-reads';
import { REASON_COPY } from '@/lib/reason-copy';
import { shareWorkspacesReadOptions } from '@/lib/share/share-reads';
import { toDate } from '@/lib/time';
import { type WorkspaceAccess, workspaceAccessOf } from '@/settings/sections/billing-view';

export interface WorkspaceAccessReading {
  readonly access: WorkspaceAccess;
  readonly canManageBilling: boolean;
}

export function workspaceAccessNotice({
  access,
  canManageBilling,
}: WorkspaceAccessReading): MessageDescriptor | null {
  if (access.state !== 'read_only') return null;
  return REASON_COPY.workspace_read_only(canManageBilling ? 'subscribe-to-edit' : 'ask-owner');
}

const LONGEST_TIMER_MS = 2 ** 31 - 1;
const AFTER_READ_ONLY_MS = 1000;

function listedAccess(
  list: { readonly items: readonly KnownWorkspace[] } | undefined,
  workspaceId: string | null,
): WorkspaceAccessReading | null {
  const listed = list?.items.find(({ id }) => id === workspaceId);
  if (listed === undefined) return null;
  return {
    access: workspaceAccessOf(listed),
    canManageBilling: can(readWorkspaceCapabilities(listed.capabilities), 'manageBilling'),
  };
}

function fullAccessUntil(access: WorkspaceAccess | undefined): number | undefined {
  if (access?.state !== 'full' || access.readOnlyAt === null) return undefined;
  return toDate(access.readOnlyAt)?.getTime();
}

function rereadAt(readOnlyAt: number): number {
  return readOnlyAt + AFTER_READ_ONLY_MS;
}

export function rereadDelay(
  access: WorkspaceAccess | undefined,
  read: Pick<QueryState<unknown, unknown>, 'fetchStatus' | 'dataUpdatedAt' | 'errorUpdatedAt'>,
): number | undefined {
  const readOnlyAtMs = fullAccessUntil(access);
  if (readOnlyAtMs === undefined || read.fetchStatus !== 'idle') return undefined;
  if (Math.max(read.dataUpdatedAt, read.errorUpdatedAt) >= rereadAt(readOnlyAtMs)) return undefined;
  const delay = rereadAt(readOnlyAtMs) - Date.now();
  return delay > LONGEST_TIMER_MS ? undefined : Math.max(delay, 1);
}

export function readOnlyDatePassed(access: WorkspaceAccess | undefined): boolean {
  const readOnlyAtMs = fullAccessUntil(access);
  return readOnlyAtMs !== undefined && readOnlyAtMs <= Date.now();
}

export function useWorkspaceAccess(workspaceId: string | null): WorkspaceAccessReading | null {
  const scope = useBrainReadScope();
  const { data } = useQuery(
    {
      ...shareWorkspacesReadOptions(scope),
      select: (list) => listedAccess(list, workspaceId),
      enabled: workspaceId !== null,
      staleTime: AUTHORIZED_LIST_FRESH_MS,
      refetchInterval: ({ state }) =>
        rereadDelay(listedAccess(state.data, workspaceId)?.access, state) ?? false,
      refetchIntervalInBackground: true,
      refetchOnWindowFocus: 'always',
      meta: { diagnostic: 'workspace-access' },
    },
    queryClient,
  );
  return data ?? null;
}
