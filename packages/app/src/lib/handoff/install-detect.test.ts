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
  test('fans out one IPC call per unique scheme, in parallel, stripping trailing colon', async () => {
    const calls: string[] = [];
    const detector = async (schemeName: string) => {
      calls.push(schemeName);
      return { installed: true, displayName: `App-${schemeName}` };
    };
    const out = await probeViaElectron({ detectProtocol: detector });
    expect(new Set(calls)).toEqual(new Set(['claude', 'codex', 'cursor']));
    expect(calls.length).toBe(3);
    expect(out['claude:']?.installed).toBe(true);
    expect(out['codex:']?.installed).toBe(true);
    expect(out['cursor:']?.installed).toBe(true);
  });

  test('IPC contract: detector receives no-colon scheme name (shell-injection sanitizer matches)', async () => {
    const detector = async (schemeName: string) => {
      expect(schemeName).not.toContain(':');
      expect(/^[a-z][a-z0-9+.-]*$/i.test(schemeName)).toBe(true);
      return { installed: true };
    };
    await probeViaElectron({ detectProtocol: detector });
  });

  test('an app whose check failed is left out of the answer, and the others keep theirs', async () => {
    const detector = async (schemeName: string) => {
      if (schemeName === 'codex') throw new Error('ipc-boom');
      return { installed: true };
    };
    const out = await probeViaElectron({ detectProtocol: detector });
    expect(out).toEqual({ 'claude:': { installed: true }, 'cursor:': { installed: true } });
  });

  test('displayName passthrough from detector result', async () => {
    const detector = async (schemeName: string) => ({
      installed: true,
      displayName: schemeName === 'claude' ? 'Claude' : 'OtherApp',
    });
    const out = await probeViaElectron({ detectProtocol: detector });
    expect(out['claude:']?.displayName).toBe('Claude');
    expect(out['codex:']?.displayName).toBe('OtherApp');
  });
});

describe('probeViaLocalApi', () => {
  function answer(response: () => Response): ReturnType<typeof vi.fn<StubFetch>> {
    const fetchMock = vi.fn<StubFetch>(async () => response());
    serverFetch = fetchMock;
    return fetchMock;
  }

  test('reads the installed agents procedure once', async () => {
    const fetchMock = answer(() => Response.json({ claude: true, codex: false, cursor: true }));
    const out = await probeViaLocalApi();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(new URL(String(url)).pathname).toBe('/v1/local/agents/installed');
    expect(init?.method).toBe('GET');
    expect(out['claude:']?.installed).toBe(true);
    expect(out['codex:']?.installed).toBe(false);
    expect(out['cursor:']?.installed).toBe(true);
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

  test('missing keys default to installed:false', async () => {
    answer(() => Response.json({ claude: true }));
    const out = await probeViaLocalApi();
    expect(out['claude:']?.installed).toBe(true);
    expect(out['codex:']?.installed).toBe(false);
    expect(out['cursor:']?.installed).toBe(false);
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
