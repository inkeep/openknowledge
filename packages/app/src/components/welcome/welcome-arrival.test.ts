import { createPublicApiClient, type PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { afterEach, describe, expect, test, vi } from 'vitest';
import * as publicApi from '@/lib/public-api-client';
import { readWelcomeQuery, resolveWelcomeArrival } from './welcome';

const LOCATION = {
  origin: 'https://cloud.example.test',
  pathname: '/welcome',
  search: '',
  hash: '',
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test.each(['deadline', 'leaving the page'] as const)(
  '%s ends a stalled connection and prevents a late connection from requesting the account',
  async (reason) => {
    vi.useFakeTimers();
    const connected = Promise.withResolvers<PublicApiClient>();
    vi.spyOn(publicApi, 'connectPublicApi').mockReturnValue(connected.promise);
    const request = vi.fn(() => Promise.resolve(Response.json({})));
    const client = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: LOCATION.origin,
      validation: 'except-outputs',
      fetch: request,
    });
    await client.me.get(undefined);
    expect(request).toHaveBeenCalledOnce();
    request.mockClear();
    const controller = new AbortController();
    const arrival = resolveWelcomeArrival(LOCATION, readWelcomeQuery(''), controller.signal);
    if (reason === 'deadline') await vi.advanceTimersByTimeAsync(3_000);
    else controller.abort();
    await expect(arrival).resolves.toBeNull();
    connected.resolve(client);
    await vi.advanceTimersByTimeAsync(0);
    expect(request).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  },
);

test('a completed arrival releases its deadline', async () => {
  vi.useFakeTimers();
  vi.spyOn(publicApi, 'connectPublicApi').mockResolvedValue(undefined);
  await expect(
    resolveWelcomeArrival(LOCATION, readWelcomeQuery(''), new AbortController().signal),
  ).resolves.toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

describe('someone who is already signed in', () => {
  const arrive = (search: string, hash = '') => {
    vi.spyOn(publicApi, 'connectPublicApi').mockResolvedValue(
      createPublicApiClient({
        connection: { connectionType: 'cli' },
        origin: LOCATION.origin,
        validation: 'except-outputs',
        fetch: async () => Response.json({ id: 'usr_ada', name: 'Ada', email: 'ada@example.test' }),
      }),
    );
    return resolveWelcomeArrival(
      { ...LOCATION, search, hash },
      readWelcomeQuery(search),
      new AbortController().signal,
    );
  };

  test.each([
    ['', '', '/'],
    ['?next=%2Facme%2Fwiki%2F%3Fview%3Dedit', '#/notes/plan', '/acme/wiki/?view=edit#/notes/plan'],
    ['?next=%2Facme%2Fwiki%23notes%2Foriginal', '#/notes/plan', '/acme/wiki#notes/original'],
    ['?invitation=inv%201&next=%2Facme%2Fwiki', '', '/invitations/inv%201'],
    ['?next=https%3A%2F%2Fevil.example%2F', '', '/'],
    ['?next=%2F%2Fevil.example%2F', '', '/'],
    ['?next=%2Fwelcome', '', '/'],
    ['?next=%2Fwelcome%2F%3Fnext%3D%252Fwelcome%23notes', '', '/'],
  ])(
    'goes on from %j with link %j to %s, on this site and never back to welcome',
    async (search, hash, path) => {
      expect(await arrive(search, hash)).toBe(`${LOCATION.origin}${path}`);
    },
  );

  test.each([
    '?switchAccount=true',
    '?error=access_denied',
    '?error=',
    '?notice=account-deleted',
    '?method=email',
    '?client_id=app&prompt=login&max_age=0&state=s',
    '?client_id=app&state=s',
    `?next=${encodeURIComponent('/auth/oauth2/authorize?client_id=app&prompt=login&max_age=0&state=s')}`,
  ])('stays on a sign-in page that was asked for with %s', async (search) => {
    expect(await arrive(search)).toBeNull();
  });
});
