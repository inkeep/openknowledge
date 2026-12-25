import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import {
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import { focusManager } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { queryClient } from '@/lib/data/query-client';
import { settingsKeys } from '@/lib/data/settings-keys';
import { PLAN_IDS } from '@/lib/plan-offers.test-helper';
import { routeQueryFocusToReturns } from '@/lib/return-refresh';
import { useWorkspaceAccess } from '@/lib/workspace-access-notice';
import type { WorkspaceAccess } from '@/settings/sections/billing-view';

type ListInput = { readonly cursor?: string };
type ListAnswer = { readonly items: unknown[]; readonly nextCursor: string | null };

const server = vi.hoisted(() => ({
  list: vi.fn<(input: ListInput) => Promise<ListAnswer>>(),
}));

vi.mock('@/lib/public-api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/public-api-client')>()),
  connectPublicApi: async () => ({
    workspaces: { list: (input: ListInput) => server.list(input) },
  }),
}));

const FULL: WorkspaceAccess = { state: 'full', readOnlyAt: null };
const READ_ONLY: WorkspaceAccess = {
  state: 'read_only',
  readOnlyAt: '2027-01-31T12:00:00.000Z',
};

const entry = (workspaceId: string, access: WorkspaceAccess) => ({
  id: workspaceId,
  trial:
    access.readOnlyAt === null
      ? null
      : { status: 'active', planId: PLAN_IDS.teamsPro, endsAt: access.readOnlyAt },
  billing: null,
  capabilities: workspaceCapabilities(
    workspaceCapabilityInputs({
      workspaceReadOnly: access.state === 'read_only',
      permissions: {
        membership: 'applied',
        granted: new Set(['can_manage_billing', 'can_create_brains']),
      },
    }),
  ).capabilities,
});

const listing = (access: WorkspaceAccess): ListAnswer => ({
  items: [entry('acme', access)],
  nextCursor: null,
});

function pageHoldsList(accountId: string, access: WorkspaceAccess, updatedAt = Date.now()): void {
  queryClient.setQueryData(settingsKeys(accountId).workspaces(), listing(access), { updatedAt });
}

function returnToTab(): void {
  act(() => void window.dispatchEvent(new Event('focus')));
}

function fakeClock(): void {
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
}

async function openAcme() {
  const { result } = renderHook(() => useWorkspaceAccess('acme'));
  if (vi.isFakeTimers()) await act(() => vi.advanceTimersByTimeAsync(0));
  else await waitFor(() => expect(result.current).not.toBeNull());
  expect(result.current).not.toBeNull();
  return () => result.current?.access;
}

function agoOrAhead(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

routeQueryFocusToReturns(focusManager);

beforeEach(() => {
  installClients(
    createWebClients({
      cloudServer: pageCloudServer(),
      onSignedIn: () => {},
    }),
  );
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: pageCloudServer(), accountId: 'account-ada' },
      workspaceId: 'acme',
      brainId:
        parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
        expect.unreachable('the brain id parses'),
    },
    name: 'Handbook',
  });
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  switchBrainScope({ brainPath: null });
  server.list.mockReset();
  vi.useRealTimers();
});

test('shows the workspace from the list the page read moments ago, and reads it again on every return, so the read-only notice comes and goes with the plan', async () => {
  pageHoldsList('account-ada', READ_ONLY);

  const access = await openAcme();
  expect(access()).toEqual(READ_ONLY);
  expect(server.list).not.toHaveBeenCalled();

  server.list.mockResolvedValue(listing(FULL));
  returnToTab();
  await waitFor(() => expect(access()).toEqual(FULL));
  expect(server.list).toHaveBeenCalledOnce();

  server.list.mockResolvedValue(listing(READ_ONLY));
  returnToTab();
  await waitFor(() => expect(access()).toEqual(READ_ONLY));
});

test.each([
  [
    'has been marked stale',
    async () => {
      pageHoldsList('account-ada', FULL);
      await queryClient.invalidateQueries({
        queryKey: settingsKeys('account-ada').workspaces(),
      });
    },
  ],
  ['is another account’s', () => pageHoldsList('account-grace', FULL)],
  [
    'was read before the read-only date that has passed since',
    () =>
      pageHoldsList(
        'account-ada',
        { state: 'full', readOnlyAt: agoOrAhead(-10_000) },
        Date.now() - 30_000,
      ),
  ],
])('reads the workspace itself when the list the page holds %s', async (_case, holdList) => {
  server.list.mockResolvedValue(listing(READ_ONLY));
  await holdList();

  const access = await openAcme();

  await waitFor(() => expect(access()).toEqual(READ_ONLY));
  expect(server.list).toHaveBeenCalledOnce();
});

test('finds the workspace on a later page of the workspace list', async () => {
  server.list.mockImplementation(async ({ cursor }) =>
    cursor === undefined
      ? { items: [entry('other', FULL)], nextCursor: 'page-2' }
      : listing(READ_ONLY),
  );

  const access = await openAcme();

  expect(access()).toEqual(READ_ONLY);
});

test('reads the workspace again once its read-only date passes', async () => {
  fakeClock();
  const readOnlyAt = agoOrAhead(100);
  const readAt: number[] = [];
  server.list.mockImplementation(async () => {
    readAt.push(Date.now());
    return listing({ state: readAt.length === 1 ? 'full' : 'read_only', readOnlyAt });
  });
  const access = await openAcme();
  expect(access()?.state).toBe('full');

  await act(() => vi.advanceTimersByTimeAsync(1_200));

  expect(access()?.state).toBe('read_only');
  expect(readAt).toHaveLength(2);
  expect(readAt[1]).toBeGreaterThanOrEqual(Date.parse(readOnlyAt));
});

test.each([
  ['has passed on this device while the server still gives full access', -60_000],
  ['is further away than a timer can wait', 30 * 86_400_000],
])('does not keep reading the workspace when its read-only date %s', async (_case, fromNow) => {
  fakeClock();
  server.list.mockResolvedValue(listing({ state: 'full', readOnlyAt: agoOrAhead(fromNow) }));
  await openAcme();

  await act(() => vi.advanceTimersByTimeAsync(2_500));

  expect(server.list).toHaveBeenCalledOnce();
});

test('keeps the last reading when a later read fails, and logs why', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  server.list.mockResolvedValueOnce(listing(READ_ONLY)).mockRejectedValueOnce(new Error('offline'));
  const access = await openAcme();

  returnToTab();

  await waitFor(() =>
    expect(warn).toHaveBeenCalledWith(
      '[workspace-access] read failed',
      expect.objectContaining({ message: 'offline' }),
    ),
  );
  expect(access()).toEqual(READ_ONLY);
});
