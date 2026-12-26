import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { MutationObserver, QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  memberRemoval,
  WorkspaceActionError,
  workspaceActionOptions,
} from '@/lib/data/workspace-actions';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';

beforeEach(() => {
  vi.stubGlobal('window', { location: { origin: 'https://app.test' } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

type Answer = () => Response;

const SCOPE = { layer: 'workspace', accountId: 'usr_owner', workspaceId: 'acme' } as const;

const neverArrives: Answer = () => {
  throw new TypeError('fetch failed');
};
const DEACTIVATED_AT = '2026-11-01T09:00:00.000Z';
const REMOVED_AT = '2026-11-02T09:00:00.000Z';
const readBackAs =
  (status: 'active' | 'removed', removedAt = status === 'active' ? null : REMOVED_AT): Answer =>
  () =>
    Response.json({ status, removedAt });
const notFound =
  (message: string, resource?: 'member' | 'workspace'): Answer =>
  () =>
    publicApiError(404, 'NOT_FOUND', message, resource === undefined ? undefined : { resource });

async function endOfRemoval(remove: Answer, readBack: Answer, removedAt: string | null) {
  const methods: string[] = [];
  const api = createPublicApiClient({
    connection: { connectionType: 'browser' },
    validation: 'except-outputs',
    origin: 'https://app.test',
    fetch: async (...args: Parameters<typeof fetch>) => {
      const { method } = new Request(...args);
      methods.push(method);
      return method === 'DELETE' ? remove() : readBack();
    },
  });
  const removal = new MutationObserver(
    new QueryClient(),
    workspaceActionOptions({ accountApi: api, brainApi: () => api }, memberRemoval, SCOPE),
  );
  const end = await removal.mutate({ userId: 'user_priya', name: 'Priya Rao', removedAt }).then(
    () => 'removed',
    (error: unknown) => {
      if (error instanceof WorkspaceActionError) return error.failure.kind;
      throw error;
    },
  );
  return { end, methods };
}

test.each<{
  readonly when: string;
  readonly removedAt?: string;
  readonly remove: Answer;
  readonly readBack: Answer;
  readonly end: string;
  readonly methods: readonly string[];
}>([
  {
    when: 'its answer never arrived and the person reads back as removed',
    remove: neverArrives,
    readBack: readBackAs('removed'),
    end: 'removed',
    methods: ['DELETE', 'GET'],
  },
  {
    when: 'it was answered 503 under a code this build does not know and the person reads back as removed',
    remove: () => publicApiError(503, 'A_CODE_THIS_BUILD_DOES_NOT_KNOW', 'Try again later.'),
    readBack: readBackAs('removed'),
    end: 'removed',
    methods: ['DELETE', 'GET'],
  },
  {
    when: 'its answer never arrived and someone deactivated before reads back as they were',
    removedAt: DEACTIVATED_AT,
    remove: neverArrives,
    readBack: readBackAs('removed', DEACTIVATED_AT),
    end: 'unanswered',
    methods: ['DELETE', 'GET'],
  },
  {
    when: 'its answer never arrived and someone deactivated before reads back as removed since',
    removedAt: DEACTIVATED_AT,
    remove: neverArrives,
    readBack: readBackAs('removed'),
    end: 'removed',
    methods: ['DELETE', 'GET'],
  },
  {
    when: 'its answer never arrived and the person cannot be read back',
    remove: neverArrives,
    readBack: () => publicApiError(403, 'FORBIDDEN', 'You cannot read members.'),
    end: 'unanswered',
    methods: ['DELETE', 'GET'],
  },
  {
    when: 'something was not found and the person reads back as a member',
    remove: notFound('Workspace unavailable'),
    readBack: readBackAs('active'),
    end: 'failed',
    methods: ['DELETE', 'GET'],
  },
  {
    when: 'something was not found and it was the person',
    remove: notFound('Not found'),
    readBack: notFound('Member not found', 'member'),
    end: 'gone',
    methods: ['DELETE', 'GET'],
  },
  {
    when: 'the workspace was not found',
    remove: notFound('Workspace not found', 'workspace'),
    readBack: readBackAs('active'),
    end: 'workspace-unavailable',
    methods: ['DELETE'],
  },
  {
    when: 'the server has no such route',
    remove: notFound('Route not found'),
    readBack: readBackAs('active'),
    end: 'failed',
    methods: ['DELETE'],
  },
])('a removal ends $end when $when', async ({ removedAt, remove, readBack, end, methods }) => {
  expect(await endOfRemoval(remove, readBack, removedAt ?? null)).toEqual({ end, methods });
});
