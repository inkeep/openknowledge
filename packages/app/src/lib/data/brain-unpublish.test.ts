import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { MutationObserver, QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { brainActionOptions, sitePageUnpublish } from '@/lib/data/brain-actions';
import { type SettingsLayerScope, settingsKeys } from '@/lib/data/settings-keys';
import { unpublishOutcomeOf } from '@/lib/publish/unpublish-outcome';

const SCOPE: SettingsLayerScope<'project'> = {
  layer: 'project',
  accountId: 'user_runner',
  workspaceId: 'ws_runner',
  brainId: '4e1c7a2b-8d3f-4b6e-9a0c-1f2e3d4c5b6a',
  brainPath: '/acme/handbook',
};
const PAGE_ID = '6b2d9f14-3c8e-4a7b-b5d0-2e1f4a3c9d87';
const LIVE = { id: PAGE_ID, status: 'published', liveSnapshotId: 'n1' };
const LIVE_AGAIN = { id: PAGE_ID, status: 'published', liveSnapshotId: 'n2' };
const TAKEN_DOWN = { id: PAGE_ID, status: 'unpublished', liveSnapshotId: null };

beforeEach(() => {
  vi.stubGlobal('window', { location: { origin: 'https://app.test' } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const listKey = () => settingsKeys(SCOPE.accountId).brainSitePages(SCOPE.brainId);

type ListMove = (queries: QueryClient) => void;

const stays: ListMove = () => {};
const isReadAgain: ListMove = (queries) => {
  queries.setQueryData(listKey(), { items: [LIVE_AGAIN] });
};
const isBeingRead: ListMove = (queries) => {
  queries
    .query({ queryKey: listKey(), queryFn: () => new Promise<never>(() => {}) })
    .catch(() => undefined);
};

async function unpublishWhile({
  before = stays,
  during = stays,
  answer = () => Response.json(TAKEN_DOWN),
  page,
}: {
  readonly before?: ListMove;
  readonly during?: ListMove;
  readonly answer?: () => Response;
  readonly page: () => Response;
}) {
  const queries = new QueryClient();
  queries.setQueryData(listKey(), { items: [LIVE] });
  let pageReads = 0;
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'except-outputs',
    origin: 'https://app.test',
    fetch: async (_url, { method = 'GET' }) => {
      if (method === 'POST') {
        during(queries);
        return answer();
      }
      pageReads += 1;
      return page();
    },
  });
  before(queries);
  const told = await new MutationObserver(
    queries,
    brainActionOptions({ accountApi: api, brainApi: () => api }, sitePageUnpublish, SCOPE),
  ).mutate(PAGE_ID);
  return { told: unpublishOutcomeOf(told), listed: queries.getQueryData(listKey()), pageReads };
}

describe('what a person is told of an unpublish, and what the list then shows', () => {
  const liveAgain = () => Response.json(LIVE_AGAIN);
  const takenDown = () => Response.json(TAKEN_DOWN);
  const lost = () => new Response('upstream timed out', { status: 504 });
  const cutOff = () => {
    throw new TypeError('Failed to fetch');
  };
  const unreadable = () => new Response(null, { status: 500 });

  test('the answer is taken as it is while the list has not moved', async () => {
    expect(await unpublishWhile({ page: unreadable })).toEqual({
      told: 'unpublished',
      listed: { items: [TAKEN_DOWN] },
      pageReads: 0,
    });
  });

  test.each([
    {
      when: 'the list was read again meanwhile, and the page is live again',
      run: { during: isReadAgain, page: liveAgain },
      told: 'still-live',
      listed: LIVE_AGAIN,
    },
    {
      when: 'the list is still being read, and the page is live again',
      run: { during: isBeingRead, page: liveAgain },
      told: 'still-live',
      listed: LIVE_AGAIN,
    },
    {
      when: 'the list was being read already, and the page is live again',
      run: { before: isBeingRead, page: liveAgain },
      told: 'still-live',
      listed: LIVE_AGAIN,
    },
    {
      when: 'the list was read again before the page came down',
      run: { during: isReadAgain, page: takenDown },
      told: 'unpublished',
      listed: TAKEN_DOWN,
    },
    {
      when: 'the list was read again before the page came down, and the answer was lost',
      run: { during: isReadAgain, answer: lost, page: takenDown },
      told: 'unpublished',
      listed: TAKEN_DOWN,
    },
    {
      when: 'the list was read again before the page came down, and no answer came',
      run: { during: isReadAgain, answer: cutOff, page: takenDown },
      told: 'unpublished',
      listed: TAKEN_DOWN,
    },
    {
      when: 'the list was read again and the page cannot be read',
      run: { during: isReadAgain, page: unreadable },
      told: 'unknown',
      listed: LIVE_AGAIN,
    },
  ])('$when: the page is read once, told $told', async ({ run, told, listed }) => {
    expect(await unpublishWhile(run)).toEqual({ told, listed: { items: [listed] }, pageReads: 1 });
  });

  test.each([
    ['published', 'n2', 'still-live'],
    ['publishing', 'n2', 'still-live'],
    ['publishing', null, 'unpublished'],
    ['failed', null, 'unpublished'],
    ['unpublishing', 'n1', 'unknown'],
  ])('a page answered as %s with live snapshot %s is %s', (status, liveSnapshotId, outcome) => {
    expect(unpublishOutcomeOf({ status, liveSnapshotId })).toBe(outcome);
  });
});
