import { type PublicApiOutputs, paginate } from '@inkeep/openknowledge-core/public-api';
import { queryOptions } from '@tanstack/react-query';
import { patchCachedReads } from './cached-reads';
import { retryTransientOnceWhileOnline } from './resource-error';
import { type SettingsLayerScope, settingsKeys } from './settings-keys';
import { readAllPages } from './settings-reads';
import type { SettingsWriteClients } from './settings-write';
import type { WorkspaceActionDefinition } from './workspace-actions';

export type WorkspaceGuest = PublicApiOutputs['workspaces']['guests']['get'];
type Scope = SettingsLayerScope<'workspace'>;

export function guestsReadOptions(host: SettingsWriteClients, { accountId, workspaceId }: Scope) {
  return queryOptions({
    queryKey: settingsKeys(accountId).workspaceGuests(workspaceId),
    queryFn: ({ signal }) =>
      readAllPages(
        paginate((input) => host.accountApi.workspaces.guests.list(input, { signal }), {
          workspaceId,
        }),
      ),
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
  });
}
export function guestReadOptions(
  host: SettingsWriteClients,
  { accountId, workspaceId }: Scope,
  userId: string,
) {
  return queryOptions({
    queryKey: settingsKeys(accountId).guest(workspaceId, userId),
    queryFn: ({ signal }) =>
      host.accountApi.workspaces.guests.get(
        { workspaceId, userId, includeGrants: true },
        { signal },
      ),
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
  });
}
export function guestPageReadOptions(
  host: SettingsWriteClients,
  { accountId }: Scope,
  brainId: string,
  documentId: string,
) {
  return queryOptions({
    queryKey: settingsKeys(accountId).guestPage(brainId, documentId),
    queryFn: ({ signal }) =>
      host.accountApi.brains.documents.get({ brainId, documentId }, { signal }),
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
  });
}

export const guestRemoval: WorkspaceActionDefinition<WorkspaceGuest, 'workspaces.guests.remove'> = {
  action: 'workspaces.guests.remove',
  staleReads: ({ accountId, workspaceId }) => {
    const keys = settingsKeys(accountId);
    return [
      keys.workspaceGuests(workspaceId),
      keys.guestDetails(workspaceId),
      keys.pendingGuestInvitations(workspaceId),
      keys.workspaceInvitations(workspaceId),
      keys.workspaceSentInvitations(workspaceId),
      keys.brainInvitationLists(),
      keys.brainMemberLists(),
      keys.brainTransferPreviews(),
    ];
  },
  send: (host, { workspaceId }, guest) =>
    host.accountApi.workspaces.guests.remove({
      params: { workspaceId, userId: guest.user.id },
      query: { ifMatch: guest.etag },
    }),
  storeLanded: (client, { accountId, workspaceId }, guest) =>
    patchCachedReads<{ items: WorkspaceGuest[] }>(
      client,
      settingsKeys(accountId).workspaceGuests(workspaceId),
      (page) => ({ ...page, items: page.items.filter((row) => row.user.id !== guest.user.id) }),
    ),
};
