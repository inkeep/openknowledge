import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { QueryClient, type QueryKey, QueryObserver } from '@tanstack/react-query';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { createQueryClient, refreshReads } from './query-client';

const clients: QueryClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.clear();
});

async function watched(client: QueryClient, queryKey: QueryKey) {
  let fetches = 0;
  const observer = new QueryObserver(client, {
    queryKey,
    queryFn: async () => {
      fetches += 1;
      return fetches;
    },
  });
  observer.subscribe(() => {});
  await observer.refetch();
  fetches = 0;
  return { fetches: () => fetches };
}

test('reads a list once when another stale read already covers its key', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  clients.push(client);
  const whole = ['invitations', { workspaceId: 'ws' }];
  const sent = ['invitations', { workspaceId: 'ws', sender: 'me' }];
  const other = ['members', { workspaceId: 'ws' }];
  const reads = {
    whole: await watched(client, whole),
    sent: await watched(client, sent),
    other: await watched(client, other),
  };

  refreshReads(client, [whole, sent, other, other]);
  await vi.waitFor(() => {
    expect(reads.whole.fetches()).toBe(1);
    expect(client.isFetching()).toBe(0);
  });

  expect({
    whole: reads.whole.fetches(),
    sent: reads.sent.fetches(),
    other: reads.other.fetches(),
  }).toEqual({ whole: 1, sent: 1, other: 1 });
});

test('one line names a failed read, its status, its code and the request ID of a server fault', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  const requestId = '0e6c4f62-1d2b-4c8e-9a51-7f3d2b6e8a10';
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://app.example.test',
    validation: 'full',
    fetch: async () =>
      Response.json(
        { code: 'INTERNAL_SERVER_ERROR', message: 'Internal server error' },
        { status: 500, headers: { 'X-Request-Id': requestId } },
      ),
  });
  const client = createQueryClient();
  clients.push(client);

  await expect(
    client.query({
      queryKey: ['workspaces'],
      queryFn: () => api.workspaces.list({}),
      meta: { diagnostic: 'workspaces' },
    }),
  ).rejects.toThrow();

  expect(warn.mock.calls).toEqual([
    [`[workspaces] read failed 500 INTERNAL_SERVER_ERROR ${requestId}`, expect.any(Error)],
  ]);
});
