import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { MutationObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createQueryClient } from './query-client';
import {
  brainGuestInvitationsReadOptions,
  brainInvitationsReadOptions,
  workspaceInvitationsReadOptions,
  workspaceSentInvitationsReadOptions,
} from './settings-reads';
import { workspaceActionOptions } from './workspace-actions';
import { guestRemoval, type WorkspaceGuest } from './workspace-guests';

beforeEach(() => {
  vi.stubGlobal('window', { location: { origin: 'https://app.test' } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const ACCOUNT = { accountId: 'usr_owner', workspaceId: 'acme' };
const WORKSPACE = { ...ACCOUNT, layer: 'workspace' } as const;
const BRAIN = {
  ...ACCOUNT,
  layer: 'project',
  brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
  brainPath: '/acme/docs',
} as const;

const GUEST: WorkspaceGuest = {
  user: { id: 'usr_guest', name: 'Guest', image: null, email: 'guest@example.test' },
  brainCount: 1,
  documentCount: 0,
  etag: '"guest"',
};

test('removing a Guest makes every invitation list that can name them read again', async () => {
  const accountApi = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'except-outputs',
    origin: 'https://app.test',
    fetch: async () => Response.json(GUEST),
  });
  const host = { accountApi, brainApi: () => accountApi };
  const queries = createQueryClient();
  const lists = {
    'workspace invitations': workspaceInvitationsReadOptions(host, WORKSPACE).queryKey,
    'invitations you sent': workspaceSentInvitationsReadOptions(host, WORKSPACE).queryKey,
    'workspace invitations to a brain': brainInvitationsReadOptions(host, BRAIN).queryKey,
    'Guest invitations to a brain': brainGuestInvitationsReadOptions(host, BRAIN).queryKey,
  };
  for (const queryKey of Object.values(lists))
    queries.setQueryData<unknown>(queryKey, { items: [] });

  await new MutationObserver(queries, workspaceActionOptions(host, guestRemoval, WORKSPACE)).mutate(
    GUEST,
  );

  await expect
    .poll(() =>
      Object.entries(lists).flatMap(([name, queryKey]) =>
        queries.getQueryState(queryKey)?.isInvalidated ? [] : [name],
      ),
    )
    .toEqual([]);
});
