import {
  createLocalApiClient,
  type LocalApiClientOptions,
} from '@inkeep/openknowledge-core/local-api';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  probeViaElectron,
  probeViaLocalApi,
  schemeStatesToTargetStates,
  UNIQUE_SCHEMES,
} from './install-detect.ts';

const LOCAL_ORIGIN = 'http://127.0.0.1:4100';

type StubFetch = (url: URL | string, init: RequestInit) => Promise<Response>;

let serverFetch: StubFetch | undefined;

const connectLocalApi = vi.hoisted(() => vi.fn());
vi.mock('@/lib/local-api-client', () => ({ connectLocalApi }));

beforeEach(() => {
  serverFetch = undefined;
  connectLocalApi.mockReset();
  connectLocalApi.mockImplementation(
    async (options: Pick<LocalApiClientOptions, 'validation' | 'timeoutMs'>) =>
      serverFetch === undefined
        ? undefined
        : createLocalApiClient({ ...options, origin: LOCAL_ORIGIN, fetch: serverFetch }),
  );
});

describe('UNIQUE_SCHEMES', () => {
  test('covers exactly claude: codex: cursor: with no duplicates', () => {
    expect(new Set(UNIQUE_SCHEMES)).toEqual(new Set(['claude:', 'codex:', 'cursor:']));
    expect(UNIQUE_SCHEMES.length).toBe(3);
  });
});

describe('schemeStatesToTargetStates', () => {
  test('an app nobody has checked yet is unknown, not missing', () => {
    const states = schemeStatesToTargetStates({
      'claude:': { installed: true, displayName: 'Claude' },
      'cursor:': { installed: false },
    });

    expect(states['claude-code']).toEqual({ installed: true, displayName: 'Claude' });
    expect(states.cursor).toEqual({ installed: false });
    expect(states.codex).toEqual({ installed: null });
  });
});

describe('probeViaElectron', () => {
  test('asks once about each app, by its bare link scheme, and passes on the name it goes by', async () => {
    const asked: string[] = [];
    const out = await probeViaElectron({
      detectProtocol: async (scheme) => {
        asked.push(scheme);
        return { installed: scheme !== 'codex', displayName: `App ${scheme}` };
      },
    });
    expect(asked.toSorted()).toEqual(['claude', 'codex', 'cursor']);
    expect(out).toEqual({
      'claude:': { installed: true, displayName: 'App claude' },
      'codex:': { installed: false, displayName: 'App codex' },
      'cursor:': { installed: true, displayName: 'App cursor' },
    });
  });

  test('an app whose check failed is left out of the answer, and the others keep theirs', async () => {
    const detector = async (schemeName: string) => {
      if (schemeName === 'codex') throw new Error('ipc-boom');
      return { installed: true };
    };
    const out = await probeViaElectron({ detectProtocol: detector });
    expect(out).toEqual({ 'claude:': { installed: true }, 'cursor:': { installed: true } });
  });
});

describe('probeViaLocalApi', () => {
  function answer(response: () => Response): ReturnType<typeof vi.fn<StubFetch>> {
    const fetchMock = vi.fn<StubFetch>(async () => response());
    serverFetch = fetchMock;
    return fetchMock;
  }

  test('reads the installed agents procedure once, and an app it does not name is not installed', async () => {
    const fetchMock = answer(() => Response.json({ claude: true, codex: false }));
    const out = await probeViaLocalApi();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(new URL(String(url)).pathname).toBe('/v1/local/agents/installed');
    expect(init?.method).toBe('GET');
    expect(out).toEqual({
      'claude:': { installed: true },
      'codex:': { installed: false },
      'cursor:': { installed: false },
    });
  });

  test.each([
    {
      name: 'a refusal',
      respond: async () =>
        Response.json({ code: 'SERVICE_UNAVAILABLE', message: 'unavailable' }, { status: 503 }),
    },
    { name: 'a network error', respond: async () => Promise.reject(new Error('econnrefused')) },
    {
      name: 'a body that is not JSON',
      respond: async () =>
        new Response('not-json{{', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    },
    { name: 'a body of the wrong shape', respond: async () => Response.json([]) },
  ])('$name answers for no app', async ({ respond }) => {
    serverFetch = respond;
    expect(await probeViaLocalApi()).toEqual({});
  });

  test('no local server answers for no app', async () => {
    expect(await probeViaLocalApi()).toEqual({});
  });

  test('an aborted probe propagates to the caller', async () => {
    const controller = new AbortController();
    serverFetch = async () => {
      controller.abort();
      return new Promise<Response>(() => {});
    };
    await expect(probeViaLocalApi({ signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});
