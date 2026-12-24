import type { CloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { requestAccountDeletion } from './account-deletion';
import { installClients } from './clients/installed-clients';
import { createWebClients } from './clients/web-clients';

const CLOUD = 'https://cloud.example.test';

beforeAll(() => {
  installClients(createWebClients({ cloudServer: CLOUD as CloudServer, onSignedIn: () => {} }));
});

beforeEach(() => {
  vi.stubGlobal('window', { location: { origin: CLOUD } });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const refusal = (status: number, code: string, extra: Record<string, unknown> = {}) =>
  Response.json({ code, message: 'Not shown to people', ...extra }, { status });
const noBody = (status: number) => new Response('upstream error', { status });

test.each([
  ['a wrong code', refusal(400, 'invalid_code'), { kind: 'wrong-code' }],
  ['too many attempts', refusal(400, 'too_many_attempts'), { kind: 'too-many-attempts' }],
  ['an expired code', refusal(400, 'code_expired'), { kind: 'expired' }],
  ['a change still being applied', refusal(409, 'busy'), { kind: 'busy' }],
  [
    'a rate limit with a time',
    refusal(429, 'rate_limited', { retryAt: '2026-11-14T15:29:20.000Z' }),
    { kind: 'too-many-tries', retryAt: '2026-11-14T15:29:20.000Z' },
  ],
  ['a rate limit without a time', refusal(429, 'rate_limited'), { kind: 'failed' }],
  ['a rejected request that never says why', noBody(400), { kind: 'failed' }],
  ['an unavailable service that says why', refusal(503, 'unavailable'), { kind: 'failed' }],
  ['an unavailable service that never says why', noBody(503), { kind: 'failed' }],
  ['a server error that says why', refusal(500, 'internal'), { kind: 'failed' }],
  ['a server error that never says why', noBody(500), { kind: 'unconfirmed' }],
  ['a gateway error', noBody(502), { kind: 'unconfirmed' }],
  ['an accepted deletion', noBody(202), { kind: 'deleted' }],
] as const)('%s', async (_name, answer, outcome) => {
  vi.stubGlobal('fetch', async () => answer);

  await expect(
    requestAccountDeletion(
      { accountId: 'user-one', handlesAccountAnswer: () => false },
      { code: '123456', digest: 'digest', workspaces: [], brains: [] },
    ),
  ).resolves.toEqual(outcome);
});

test('a request that never reaches Cloud leaves the outcome unclear', async () => {
  vi.stubGlobal('fetch', async () => {
    throw new TypeError('Failed to fetch');
  });

  await expect(
    requestAccountDeletion(
      { accountId: 'user-one', handlesAccountAnswer: () => false },
      { code: '123456', digest: 'digest', workspaces: [], brains: [] },
    ),
  ).resolves.toEqual({ kind: 'unconfirmed' });
});
