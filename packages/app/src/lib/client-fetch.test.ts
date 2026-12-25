import { CLIENT_RUNTIME_VERSION_FALLBACK } from '@inkeep/openknowledge-core/client-version';
import {
  loneFileDigest,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import {
  classifyPublicApiError,
  createPublicApiClient,
  PUBLIC_API_BRAIN_NOT_FOUND_MESSAGE,
} from '@inkeep/openknowledge-core/public-api';
import { assetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { cloudUploadClient } from '@/editor/image-upload/cloud-upload-queue';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { isAppUpdateRequired, resetAppUpdateRequiredForTests } from './app-update-required';
import { bootstrapRequestPath } from './brain-bootstrap';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from './brain-capabilities';
import {
  brainScopeFromPath,
  enterBrain,
  enterLoneFile,
  initializeBrainScope,
  setBrainDataPath,
  switchBrainScope,
} from './brain-scope';
import * as session from './brain-session-ended';
import { defaultCollabWsUrl } from './cc1';
import { currentBrainScopeId, installClientFetchWrapper } from './client-fetch';
import { BROWSER_RUNTIME_VERSION } from './client-version';
import { createWebClients, pageCloudServer } from './data/clients/web-clients';
import { bindPageAccount, resetPageAccountForTests } from './page-account';
import { startPageSessionAfresh } from './page-session.test-helper';
import { connectBrainPublicApi, publicApiFetch } from './public-api-client';

const LONE_FILE_DIGEST = await loneFileDigest('/Users/test/notes.md');

type GlobalLike = {
  window?: Window;
  fetch?: typeof fetch;
};
const g = globalThis as unknown as GlobalLike;
const originalWindow = g.window;
const originalFetch = g.fetch;

const PROTOCOL = 'openknowledge-client-protocol';
const RUNTIME = 'openknowledge-client-runtime';
const KIND = 'openknowledge-connection-type';

type Recorded = { input: RequestInfo | URL; init?: RequestInit };

function stubWindowFetch() {
  const calls: Array<Recorded> = [];
  const fetchStub = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ input, init });
    return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
  });
  g.window = {
    Event: globalThis.Event,
    fetch: fetchStub,
    dispatchEvent: vi.fn(() => true),
    location: { origin: 'http://localhost:5173' },
  } as unknown as Window;
  g.fetch = fetchStub as unknown as typeof fetch;
  return { calls, fetchStub };
}

function header(call: Recorded | undefined, name: string): string | null | undefined {
  const h = call?.init?.headers;
  return h instanceof Headers ? h.get(name) : undefined;
}

const LOCAL_SERVER = 'http://127.0.0.1:59534';
const CLOUD_BRAIN_ID = 'abcdef01-2345-4234-8234-123456789012';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function desktopPage(windowKind: 'main' | 'lone-file' = 'main'): void {
  Object.assign(window, { okDesktop: { windowKind, config: {} } });
}

function showLocalBrain(): void {
  enterListedBrain({
    brain: {
      host: 'device',
      brainId: issued(parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301')),
    },
    server: LOCAL_SERVER,
    name: 'notes',
    folder: '/Users/test/notes',
  });
}

function showCloudBrain(): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: {
        server: issued(parseCloudServer('https://ok.example.com')),
        accountId: 'account-a',
      },
      workspaceId: 'team',
      brainId: issued(parseCloudBrainId(CLOUD_BRAIN_ID)),
    },
    name: 'Team notes',
  });
}

afterEach(() => {
  switchBrainScope({ brainPath: null });
});

describe('installClientFetchWrapper', () => {
  afterAll(() => {
    if (originalWindow === undefined) delete g.window;
    else g.window = originalWindow;
    if (originalFetch === undefined) delete g.fetch;
    else g.fetch = originalFetch;
  });

  afterEach(() => {
    setBrowserBrainId(null);
    resetAppUpdateRequiredForTests();
    delete g.window;
    delete g.fetch;
  });

  test('web mode injects version headers on relative /api/* without rewriting', async () => {
    const { calls } = stubWindowFetch();
    installClientFetchWrapper();
    await window.fetch('/api/skills/installed');
    expect(calls[0]?.input).toBe('/api/skills/installed');
    expect(header(calls[0], PROTOCOL)).toBe('2');
    expect(header(calls[0], KIND)).toBe('browser');
    expect(typeof header(calls[0], RUNTIME)).toBe('string');
  });

  test('local API requests do not stamp Cloud app versions or require a Cloud update', async () => {
    const { calls, fetchStub } = stubWindowFetch();
    installClientFetchWrapper();
    fetchStub.mockResolvedValueOnce(
      new Response('{}', { status: 409, headers: { 'openknowledge-min-app-version': '0.85.0' } }),
    );

    await window.fetch('/api/test-rescan-files', { method: 'POST' });

    expect(new Headers(calls[0]?.init?.headers).get('openknowledge-cloud-app-version')).toBeNull();
    expect(isAppUpdateRequired()).toBe(false);
  });

  test('a desktop window sends relative /api/* to the shown local brain server at send time, and leaves it relative while none is shown', async () => {
    const { calls } = stubWindowFetch();
    desktopPage();
    installClientFetchWrapper();
    await window.fetch('/api/skills/popular?limit=5&cache=bust');
    showLocalBrain();
    await window.fetch('/api/skills/popular?limit=5&cache=bust');
    expect(calls.map((call) => call.input)).toEqual([
      '/api/skills/popular?limit=5&cache=bust',
      `${LOCAL_SERVER}/api/skills/popular?limit=5&cache=bust`,
    ]);
    expect(header(calls[0], PROTOCOL)).toBe('2');
    expect(header(calls[1], PROTOCOL)).toBe('2');
  });

  test('an absolute /api/* request to the shown server gets headers without a double rewrite', async () => {
    const { calls } = stubWindowFetch();
    desktopPage();
    showLocalBrain();
    installClientFetchWrapper();
    await window.fetch(`${LOCAL_SERVER}/api/skill/install`, { method: 'POST' });
    expect(calls[0]?.input).toBe(`${LOCAL_SERVER}/api/skill/install`);
    expect(header(calls[0], PROTOCOL)).toBe('2');
  });

  test("a lone-file window rewrites an absolute file:///api/* string to the file's server", async () => {
    const { calls } = stubWindowFetch();
    desktopPage('lone-file');
    enterLoneFile(
      {
        origin: LOCAL_SERVER,
        documentName: 'notes',
        fileName: 'notes.md',
        path: '/Users/test/notes.md',
      },
      LONE_FILE_DIGEST,
    );
    installClientFetchWrapper();
    await window.fetch('file:///api/skills/installed?showAll=true&dir=&depth=1');
    expect(calls[0]?.input).toBe(`${LOCAL_SERVER}/api/skills/installed?showAll=true&dir=&depth=1`);
    expect(header(calls[0], PROTOCOL)).toBe('2');
  });

  test.each([
    'http://localhost:5173/api/skills/popular?limit=5',
    new URL('/api/skills/popular?limit=5', 'http://localhost:5173'),
  ])(
    'a desktop window sends its own absolute /api/* address %s to the shown server',
    async (input) => {
      const { calls } = stubWindowFetch();
      desktopPage();
      showLocalBrain();
      installClientFetchWrapper();
      await window.fetch(input);
      expect(calls[0]?.input).toBe(`${LOCAL_SERVER}/api/skills/popular?limit=5`);
      expect(header(calls[0], PROTOCOL)).toBe('2');
    },
  );

  test.each(['https://example.com/api/image.png', new URL('https://api.example.com/api/thing')])(
    'leaves the external address %s alone, with no headers',
    async (input) => {
      const { calls } = stubWindowFetch();
      desktopPage();
      showLocalBrain();
      installClientFetchWrapper();
      await window.fetch(input);
      expect(calls[0]?.input).toBe(input);
      expect(header(calls[0], PROTOCOL)).toBeUndefined();
    },
  );

  test('rewrites Request object wrapping /api/* to the shown server, preserving method + injecting headers', async () => {
    const { calls } = stubWindowFetch();
    desktopPage();
    showLocalBrain();
    installClientFetchWrapper();
    const req = new Request('http://localhost:5173/api/test-rescan-files', {
      method: 'POST',
      body: JSON.stringify({ path: 'foo.md' }),
      headers: { 'Content-Type': 'application/json' },
    });
    await window.fetch(req);
    const rewritten = calls[0]?.input;
    expect(rewritten).toBeInstanceOf(Request);
    expect((rewritten as Request).url).toBe(`${LOCAL_SERVER}/api/test-rescan-files`);
    expect((rewritten as Request).method).toBe('POST');
    expect(header(calls[0], PROTOCOL)).toBe('2');
    expect(header(calls[0], 'content-type')).toBe('application/json');
  });

  test('double-install is idempotent (second call does not double-wrap)', async () => {
    const { calls } = stubWindowFetch();
    desktopPage();
    showLocalBrain();
    installClientFetchWrapper();
    const firstWrapper = window.fetch;
    installClientFetchWrapper();
    expect(window.fetch).toBe(firstWrapper);
    await window.fetch('/api/skills/installed');
    expect(calls[0]?.input).toBe(`${LOCAL_SERVER}/api/skills/installed`);
    expect(header(calls[0], PROTOCOL)).toBe('2');
  });
});

describe('brain browser API routing', () => {
  afterEach(() => {
    if (originalWindow === undefined) delete g.window;
    else g.window = originalWindow;
    if (originalFetch === undefined) delete g.fetch;
    else g.fetch = originalFetch;
  });

  test.each([
    [
      '/projects/abcdef01-2345-4234-8234-123456789012/',
      '/projects/abcdef01-2345-4234-8234-123456789012',
    ],
    ['/local-stack/project-a', '/local-stack/project-a'],
  ])('prefixes API requests for brain path %s', async (pathname, prefix) => {
    for (const input of [
      '/api/skills/installed?limit=2',
      new URL('http://localhost:5173/api/skills/installed?limit=2'),
      new Request('http://localhost:5173/api/skills/installed?limit=2'),
    ]) {
      const { calls } = stubWindowFetch();
      Object.assign(window.location, { pathname });
      installClientFetchWrapper();
      await window.fetch(input);
      const target = calls[0]?.input;
      expect(target instanceof Request ? target.url : target).toBe(
        `http://localhost:5173${prefix}/api/skills/installed?limit=2`,
      );
      expect(header(calls[0], PROTOCOL)).toBe('2');
      delete g.window;
      delete g.fetch;
    }
  });

  test('leaves assets, external requests, and already scoped URLs unchanged', async () => {
    const { calls } = stubWindowFetch();
    Object.assign(window.location, {
      pathname: '/projects/abcdef01-2345-4234-8234-123456789012/',
    });
    installClientFetchWrapper();
    const paths = [
      '/favicon.svg',
      'https://example.com/api/data',
      '/projects/abcdef01-2345-4234-8234-123456789012/api/test-rescan-files',
    ];
    for (const path of paths) await window.fetch(path);
    expect(calls.map((call) => call.input)).toEqual(paths);
  });

  test("a desktop renderer on file: showing a Cloud brain leaves /api/* relative without the brain's data path, and sends /v1 to the cloud origin untouched", async () => {
    const { calls } = stubWindowFetch();
    Object.assign(window.location, {
      origin: 'file://',
      pathname: '/index.html',
      protocol: 'file:',
    });
    desktopPage();
    showCloudBrain();
    installClientFetchWrapper();
    const init = { headers: { accept: 'application/json' } };

    await window.fetch('/api/test-rescan-files');
    await window.fetch('https://ok.example.com/v1/me/settings', init);

    expect(calls[0]?.input).toBe('/api/test-rescan-files');
    expect(header(calls[0], PROTOCOL)).toBeTruthy();
    expect(calls[1]).toEqual({ input: 'https://ok.example.com/v1/me/settings', init });
  });

  test('reports project session rejection once and recovers after a subsequent successful request', async () => {
    const { fetchStub } = stubWindowFetch();
    Object.assign(window.location, { pathname: '/my-workspace/my-project/' });
    const onBrainUnauthorized = vi.fn(async () => {});
    const onBrainAuthorized = vi.fn();
    installClientFetchWrapper({ onBrainUnauthorized, onBrainAuthorized });
    fetchStub.mockResolvedValue(new Response('Unauthorized', { status: 401 }));
    await Promise.all([
      window.fetch('/api/test-rescan-files'),
      window.fetch('/api/skills/installed'),
    ]);
    expect(onBrainUnauthorized).toHaveBeenCalledExactlyOnceWith('/my-workspace/my-project');
    fetchStub.mockResolvedValue(new Response('{}', { status: 200 }));
    await window.fetch('/api/test-rescan-files');
    expect(onBrainAuthorized).toHaveBeenCalledOnce();
    fetchStub.mockResolvedValue(new Response('Unauthorized', { status: 401 }));
    await window.fetch('/api/test-rescan-files');
    expect(onBrainUnauthorized).toHaveBeenCalledTimes(2);
  });

  test('a 304 for an unchanged listing restores the session like a 200', async () => {
    const { fetchStub } = stubWindowFetch();
    Object.assign(window.location, { pathname: '/my-workspace/my-project/' });
    const onBrainUnauthorized = vi.fn(async () => {});
    const onBrainAuthorized = vi.fn();
    installClientFetchWrapper({ onBrainUnauthorized, onBrainAuthorized });
    fetchStub.mockResolvedValue(new Response('Unauthorized', { status: 401 }));
    await window.fetch('/api/skills');
    fetchStub.mockResolvedValue(new Response(null, { status: 304 }));
    await window.fetch('/api/skills');
    expect(onBrainAuthorized).toHaveBeenCalledOnce();
  });

  test('ignores account API, external and desktop rejection and non-authentication failures', async () => {
    const { fetchStub } = stubWindowFetch();
    Object.assign(window.location, { pathname: '/my-workspace/my-project/' });
    const onBrainUnauthorized = vi.fn(async () => {});
    installClientFetchWrapper({ onBrainUnauthorized });
    fetchStub.mockResolvedValue(new Response('Unauthorized', { status: 401 }));
    await window.fetch('http://localhost:5173/v1/me/settings');
    await window.fetch('https://external.example/api/test-rescan-files');
    for (const status of [403, 500]) {
      fetchStub.mockResolvedValue(new Response('Failed', { status }));
      expect((await window.fetch('/api/test-rescan-files')).status).toBe(status);
    }
    fetchStub.mockRejectedValue(new Error('Offline'));
    await expect(window.fetch('/api/test-rescan-files')).rejects.toThrow('Offline');
    expect(onBrainUnauthorized).not.toHaveBeenCalled();

    const desktop = stubWindowFetch();
    desktopPage();
    showCloudBrain();
    desktop.fetchStub.mockResolvedValue(new Response('Unauthorized', { status: 401 }));
    installClientFetchWrapper({ onBrainUnauthorized });
    await window.fetch('/api/test-rescan-files');
    expect(onBrainUnauthorized).not.toHaveBeenCalled();
  });

  test('an older successful request cannot erase a later session rejection', async () => {
    const { fetchStub } = stubWindowFetch();
    Object.assign(window.location, { pathname: '/my-workspace/my-project/' });
    const onBrainUnauthorized = vi.fn(async () => {});
    const onBrainAuthorized = vi.fn();
    installClientFetchWrapper({ onBrainUnauthorized, onBrainAuthorized });
    let resolveOlder: (response: Response) => void = () => {};
    fetchStub.mockImplementationOnce(() => {
      const { promise, resolve } = Promise.withResolvers<Response>();
      resolveOlder = resolve;
      return promise;
    });
    const older = window.fetch('/api/skills/installed');
    fetchStub.mockResolvedValue(new Response('Unauthorized', { status: 401 }));
    await window.fetch('/api/test-rescan-files');
    resolveOlder(new Response('{}', { status: 200 }));
    await older;
    expect(onBrainAuthorized).not.toHaveBeenCalled();
  });

  test('an older rejection cannot erase a restored session', async () => {
    const { fetchStub } = stubWindowFetch();
    Object.assign(window.location, { pathname: '/my-workspace/my-project/' });
    const onBrainUnauthorized = vi.fn();
    const onBrainAuthorized = vi.fn();
    installClientFetchWrapper({ onBrainUnauthorized, onBrainAuthorized });
    fetchStub.mockResolvedValue(new Response('Unauthorized', { status: 401 }));
    await window.fetch('/api/test-rescan-files');
    let resolveOlder: (response: Response) => void = () => {};
    fetchStub.mockImplementationOnce(() => {
      const { promise, resolve } = Promise.withResolvers<Response>();
      resolveOlder = resolve;
      return promise;
    });
    const older = window.fetch('/api/skills/installed');
    fetchStub.mockResolvedValue(new Response('{}', { status: 200 }));
    await window.fetch('/api/test-rescan-files');
    resolveOlder(new Response('Unauthorized', { status: 401 }));
    await older;
    expect(onBrainAuthorized).toHaveBeenCalledOnce();
    expect(onBrainUnauthorized).toHaveBeenCalledOnce();
  });
});

describe('currentBrainScopeId', () => {
  afterEach(() => {
    setBrowserBrainId(null);
    if (originalWindow === undefined) delete g.window;
    else g.window = originalWindow;
  });

  test('is the address of a hosted brain, and elsewhere the id the server named', () => {
    const open = (pathname: string) => {
      g.window = { location: { origin: 'http://localhost:5173', pathname } } as unknown as Window;
      initializeBrainScope(brainScopeFromPath(pathname));
    };
    open('/');
    expect(currentBrainScopeId()).toBeNull();
    setBrowserBrainId('12345678-1234-4234-8234-123456789012');
    expect(currentBrainScopeId()).toBe('12345678-1234-4234-8234-123456789012');
    open('/projects/abcdef01-2345-4234-8234-123456789012/doc/notes');
    expect(currentBrainScopeId()).toBe('/projects/abcdef01-2345-4234-8234-123456789012');
  });
});

describe('account-bound project requests', () => {
  afterEach(() => {
    setBrowserBrainId(null);
    if (originalWindow === undefined) delete g.window;
    else g.window = originalWindow;
    if (originalFetch === undefined) delete g.fetch;
    else g.fetch = originalFetch;
  });

  test('pins project requests to the bootstrapped account unless the request names its own, excluding the account API', async () => {
    const { calls } = stubWindowFetch();
    Object.assign(window.location, { pathname: '/my-workspace/my-project/' });
    setBrowserBrainId('12345678-1234-4234-8234-123456789012');
    bindBrowserBrainPrincipal(brainPrincipalFor('editor', 'account-a'));
    installClientFetchWrapper();
    await window.fetch('/api/skills');
    await window.fetch('/api/skills', {
      headers: { 'openknowledge-expected-principal-id': 'account-b' },
    });
    const accountInit = { headers: { accept: 'application/json' } };
    await window.fetch('http://localhost:5173/v1/me/settings', accountInit);
    expect(header(calls[0], 'openknowledge-expected-principal-id')).toBe('account-a');
    expect(header(calls[1], 'openknowledge-expected-principal-id')).toBe('account-b');
    expect(calls[2]).toEqual({ input: 'http://localhost:5173/v1/me/settings', init: accountInit });
    expect(bindBrowserBrainPrincipal(brainPrincipalFor('editor', 'account-b'))).toBe(false);
  });

  test('reports account changes without treating stale success as recovery, then accepts a fresh same-account success', async () => {
    const { fetchStub } = stubWindowFetch();
    Object.assign(window.location, { pathname: '/my-workspace/my-project/' });
    let oldSuccess!: (response: Response) => void;
    fetchStub.mockImplementationOnce(() => {
      const { promise, resolve } = Promise.withResolvers<Response>();
      oldSuccess = resolve;
      return promise;
    });
    const changed = vi.fn();
    const restored = vi.fn();
    installClientFetchWrapper({ onBrainAccountChanged: changed, onBrainAuthorized: restored });
    const stale = window.fetch('/api/skills');
    fetchStub.mockResolvedValueOnce(
      Response.json(
        { error: 'principal_mismatch' },
        {
          status: 409,
          headers: {
            'cache-control': 'no-store',
            'openknowledge-auth-error': 'principal_mismatch',
          },
        },
      ),
    );
    await window.fetch('/api/skills');
    expect(changed).toHaveBeenCalledOnce();
    oldSuccess(Response.json({ ok: true }));
    await stale;
    expect(restored).not.toHaveBeenCalled();
    await window.fetch('/api/skills');
    expect(restored).toHaveBeenCalledOnce();
  });
  test('restores after a WebSocket account rejection but ignores HTTP responses from before it', async () => {
    const { fetchStub } = stubWindowFetch();
    Object.assign(window.location, { pathname: '/my-workspace/my-project/' });
    let revision = 0;
    let oldSuccess!: (response: Response) => void;
    const restored = vi.fn();
    fetchStub.mockImplementationOnce(() => {
      const { promise, resolve } = Promise.withResolvers<Response>();
      oldSuccess = resolve;
      return promise;
    });
    installClientFetchWrapper({
      getBrainSessionRevision: () => revision,
      onBrainAuthorized: restored,
    });
    const stale = window.fetch('/api/skills');
    revision++;
    oldSuccess(Response.json({ ok: true }));
    await stale;
    expect(restored).not.toHaveBeenCalled();
    await window.fetch('/api/skills');
    expect(restored).toHaveBeenCalledOnce();
  });
});

describe('installClientFetchWrapper carries upload lifecycle requests intact', () => {
  const BRAIN_ID = 'abcdef01-2345-4234-8234-123456789012';
  const PROJECT = `/projects/${BRAIN_ID}`;
  const UPLOAD = `http://localhost:5173${PROJECT}/v1/brains/${BRAIN_ID}/uploads/u1`;

  afterEach(() => {
    if (originalWindow === undefined) delete g.window;
    else g.window = originalWindow;
    if (originalFetch === undefined) delete g.fetch;
    else g.fetch = originalFetch;
  });

  function onBrain() {
    const recorded = stubWindowFetch();
    Object.assign(window.location, { pathname: `${PROJECT}/` });
    installClientFetchWrapper();
    return recorded;
  }

  test('a pagehide DELETE keeps its method and keepalive', async () => {
    const { calls } = onBrain();
    await publicApiFetch('project')(UPLOAD, { method: 'DELETE', keepalive: true });
    expect(calls[0]?.input).toBe(UPLOAD);
    expect(calls[0]?.init?.method).toBe('DELETE');
    expect(calls[0]?.init?.keepalive).toBe(true);
  });

  test('a part body reaches the network as the same bytes object, with its part hash header', async () => {
    const { calls } = onBrain();
    const part = Uint8Array.of(1, 2, 3);
    await publicApiFetch('project')(`${UPLOAD}/parts/1`, {
      method: 'PUT',
      body: part,
      headers: { 'openknowledge-sha256': 'a'.repeat(64) },
    });
    expect(calls[0]?.input).toBe(`${UPLOAD}/parts/1`);
    expect(calls[0]?.init?.body).toBe(part);
    expect(header(calls[0], 'openknowledge-sha256')).toBe('a'.repeat(64));
    expect(header(calls[0], PROTOCOL)).toBe('2');
  });

  function onBrainWatchingSession(answer: () => Response) {
    const { fetchStub } = stubWindowFetch();
    Object.assign(window.location, { pathname: `${PROJECT}/` });
    const onBrainUnauthorized = vi.fn();
    installClientFetchWrapper({ onBrainUnauthorized });
    fetchStub.mockImplementation(async () => answer());
    return onBrainUnauthorized;
  }

  const plainCookieRefusal = () =>
    new Response('Project authentication required', {
      status: 401,
      headers: { 'cache-control': 'no-store' },
    });

  test('a plain-text 401 on a part transfer ends the project session', async () => {
    const onBrainUnauthorized = onBrainWatchingSession(plainCookieRefusal);
    await publicApiFetch('project')(UPLOAD, { method: 'DELETE' });
    expect(onBrainUnauthorized).not.toHaveBeenCalled();
    await publicApiFetch('project')(`${UPLOAD}/parts/1`, {
      method: 'PUT',
      body: Uint8Array.of(1),
    });
    expect(onBrainUnauthorized).toHaveBeenCalledExactlyOnceWith(PROJECT);
  });

  test('a transfer refusal other than 401 leaves the project session alone', async () => {
    const onBrainUnauthorized = onBrainWatchingSession(() =>
      Response.json(
        { code: 'UPLOAD_STATE_CONFLICT', message: 'Upload not open', data: { state: 'complete' } },
        { status: 409 },
      ),
    );
    await publicApiFetch('project')(`${UPLOAD}/parts/1`, {
      method: 'PUT',
      body: Uint8Array.of(1),
    });
    expect(onBrainUnauthorized).not.toHaveBeenCalled();
  });

  function onBrainWatchingAccess(answer: () => Response) {
    const { fetchStub } = stubWindowFetch();
    Object.assign(window.location, { pathname: `${PROJECT}/` });
    const onBrainAccessRefused = vi.fn();
    installClientFetchWrapper({ onBrainAccessRefused });
    fetchStub.mockImplementation(async () => answer());
    return onBrainAccessRefused;
  }

  test.each([
    [
      'a declared missing brain',
      {
        code: 'NOT_FOUND',
        message: PUBLIC_API_BRAIN_NOT_FOUND_MESSAGE,
        data: { type: 'urn:openknowledge:error:not-found' },
      },
      404,
      true,
    ],
    [
      'a missing route',
      {
        code: 'NOT_FOUND',
        message: 'Route not found',
        data: { type: 'urn:openknowledge:error:not-found' },
      },
      404,
      false,
    ],
    ['a denied action', { defined: true, code: 'FORBIDDEN', message: 'Forbidden' }, 403, false],
  ] as const)('bootstrap rechecks access only for %s', async (_name, body, status, refused) => {
    const recheck = onBrainWatchingAccess(() => Response.json(body, { status }));
    const response = await publicApiFetch('project')(
      `http://localhost:5173${PROJECT}/v1/brains/${BRAIN_ID}/bootstrap`,
      {},
    );
    expect(recheck.mock.calls).toHaveLength(refused ? 1 : 0);
    expect(await response.json()).toEqual(body);
  });

  const transferRefusal = (code: string, data?: Record<string, unknown>) => () =>
    Response.json(
      { code, message: code, ...(data === undefined ? {} : { data }) },
      { status: 404 },
    );

  const missingBrain = transferRefusal('NOT_FOUND', {
    resource: 'brain',
    type: 'urn:openknowledge:error:unknown-brain',
  });

  test('a missing brain on a part transfer asks for the brain access to be checked again', async () => {
    const onBrainAccessRefused = onBrainWatchingAccess(missingBrain);
    await publicApiFetch('project')(`${UPLOAD}/parts/1`, {
      method: 'PUT',
      body: Uint8Array.of(1),
    });
    expect(onBrainAccessRefused).toHaveBeenCalledOnce();
  });

  test.each([
    ['an unknown upload', transferRefusal('UPLOAD_NOT_FOUND', { uploadEnd: 'expired' })],
    [
      'a missing route',
      transferRefusal('NOT_FOUND', { type: 'urn:openknowledge:error:not-found' }),
    ],
    [
      'a missing brain served as problem+json',
      () =>
        Response.json(
          { type: 'urn:openknowledge:error:not-found', title: 'not-found', status: 404 },
          { status: 404, headers: { 'content-type': 'application/problem+json' } },
        ),
    ],
  ])('%s on a part transfer leaves the brain access alone', async (_name, answer) => {
    const onBrainAccessRefused = onBrainWatchingAccess(answer);
    await publicApiFetch('project')(`${UPLOAD}/parts/1`, {
      method: 'PUT',
      body: Uint8Array.of(1),
    });
    expect(onBrainAccessRefused).not.toHaveBeenCalled();
  });

  test('a missing brain on another public API route leaves the brain access alone', async () => {
    const onBrainAccessRefused = onBrainWatchingAccess(missingBrain);
    await publicApiFetch('project')(UPLOAD, { method: 'DELETE' });
    expect(onBrainAccessRefused).not.toHaveBeenCalled();
  });
});

describe('public API requests', () => {
  const BRAIN_ID = 'abcdef01-2345-4234-8234-123456789012';
  const BRAIN_PATH = `/projects/${BRAIN_ID}`;
  const BRAIN_CALL = `http://localhost:5173${BRAIN_PATH}/v1/brains/${BRAIN_ID}/settings`;
  const PRINCIPAL = 'openknowledge-expected-principal-id';

  function workerRefusal(status: number, code: string, headers: Record<string, string>): Response {
    return Response.json(
      { code, message: code },
      { status, headers: { 'cache-control': 'no-store', ...headers } },
    );
  }

  function workerSessionRefusal(): Response {
    return workerRefusal(401, 'UNAUTHORIZED', { 'www-authenticate': 'Bearer realm="brain"' });
  }

  function workerPrincipalMismatch(): Response {
    return Response.json(
      {
        code: 'CONFLICT',
        message: 'This request was made for a different account.',
        data: { reason: 'principal_mismatch' },
      },
      {
        status: 409,
        headers: { 'cache-control': 'no-store', 'openknowledge-auth-error': 'principal_mismatch' },
      },
    );
  }

  function desktopCloudWindow(): void {
    Object.assign(window.location, {
      origin: 'file://',
      pathname: '/index.html',
      protocol: 'file:',
    });
    desktopPage();
    showCloudBrain();
  }

  function redirected(response: Response): Response {
    Object.defineProperty(response, 'redirected', { value: true });
    return response;
  }

  afterEach(() => {
    setBrowserBrainId(null);
    resetPageAccountForTests();
    resetAppUpdateRequiredForTests();
    if (originalWindow === undefined) delete g.window;
    else g.window = originalWindow;
    if (originalFetch === undefined) delete g.fetch;
    else g.fetch = originalFetch;
  });

  function sentRequests(fetchStub: ReturnType<typeof stubWindowFetch>['fetchStub']): Recorded[] {
    return fetchStub.mock.calls.map(([input, init]) => ({ input, init }));
  }

  function bindPrincipal() {
    setBrowserBrainId('12345678-1234-4234-8234-123456789012');
    bindBrowserBrainPrincipal(brainPrincipalFor('editor', 'account-a'));
  }

  test('sends a brain call at its own URL with the version and account headers of /api/*', async () => {
    const { calls } = stubWindowFetch();
    Object.assign(window.location, { pathname: `${BRAIN_PATH}/` });
    bindPrincipal();
    installClientFetchWrapper();
    const controller = new AbortController();
    const init: RequestInit = {
      method: 'PATCH',
      body: '{}',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      redirect: 'manual',
      signal: controller.signal,
    };

    await publicApiFetch('project')(BRAIN_CALL, init);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toBe(BRAIN_CALL);
    expect(calls[0]?.init).toMatchObject({
      method: 'PATCH',
      body: '{}',
      credentials: 'same-origin',
      redirect: 'manual',
    });
    expect(calls[0]?.init?.signal).toBe(controller.signal);
    expect(header(calls[0], 'content-type')).toBe('application/json');
    expect(header(calls[0], PROTOCOL)).toBe('2');
    expect(header(calls[0], KIND)).toBe('browser');
    expect(typeof header(calls[0], RUNTIME)).toBe('string');
    expect(header(calls[0], PRINCIPAL)).toBe('account-a');
  });

  test('a Cloud minimum-app refusal on a brain request requires the update, and a 409 without it does not', async () => {
    const { fetchStub } = stubWindowFetch();
    Object.assign(window.location, { pathname: `${BRAIN_PATH}/` });
    installClientFetchWrapper();

    fetchStub.mockResolvedValueOnce(new Response('{}', { status: 409 }));
    await publicApiFetch('project')(BRAIN_CALL, { method: 'POST' });
    fetchStub.mockResolvedValueOnce(new Response('{}', { status: 409 }));
    await publicApiFetch('account')(BRAIN_CALL, { method: 'POST' });
    expect(isAppUpdateRequired()).toBe(false);

    fetchStub.mockResolvedValueOnce(
      new Response('{"code":"CONFLICT","message":"outdated"}', {
        status: 409,
        headers: { 'openknowledge-min-app-version': '0.85.0' },
      }),
    );
    const response = await publicApiFetch('project')(BRAIN_CALL, { method: 'POST' });

    expect(response.status).toBe(409);
    expect(
      new Headers(sentRequests(fetchStub)[2]?.init?.headers).get('openknowledge-cloud-app-version'),
    ).toBe(
      BROWSER_RUNTIME_VERSION === CLIENT_RUNTIME_VERSION_FALLBACK ? null : BROWSER_RUNTIME_VERSION,
    );
    expect(isAppUpdateRequired()).toBe(true);
  });

  test('a Cloud minimum-app refusal on an account request requires the update', async () => {
    const { fetchStub } = stubWindowFetch();
    Object.assign(window.location, { pathname: `${BRAIN_PATH}/` });
    installClientFetchWrapper();

    fetchStub.mockResolvedValueOnce(
      new Response('{}', { status: 409, headers: { 'openknowledge-min-app-version': '0.85.0' } }),
    );
    await publicApiFetch('account')(BRAIN_CALL, { method: 'POST' });

    expect(isAppUpdateRequired()).toBe(true);
  });

  test("sends an account call with version headers and the page's account, and keeps it out of the brain session", async () => {
    const { fetchStub } = stubWindowFetch();
    Object.assign(window.location, { pathname: `${BRAIN_PATH}/` });
    bindPrincipal();
    const onBrainUnauthorized = vi.fn();
    const onBrainAuthorized = vi.fn();
    installClientFetchWrapper({ onBrainUnauthorized, onBrainAuthorized });
    const accountCall = 'http://localhost:5173/v1/me/settings';

    fetchStub.mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }));
    await publicApiFetch('account')(accountCall, { headers: { accept: 'application/json' } });
    await publicApiFetch('account')(accountCall, {});
    const calls = sentRequests(fetchStub);

    expect(calls.map((call) => call.input)).toEqual([accountCall, accountCall]);
    expect(header(calls[0], 'accept')).toBe('application/json');
    expect(header(calls[0], PROTOCOL)).toBe('2');
    expect(header(calls[0], KIND)).toBe('browser');
    expect(header(calls[0], PRINCIPAL)).toBe('account-a');
    expect(onBrainUnauthorized).not.toHaveBeenCalled();
    expect(onBrainAuthorized).not.toHaveBeenCalled();
  });

  test('an account session refusal on a signed-in brain tab ends the session once', async () => {
    const { fetchStub } = stubWindowFetch();
    Object.assign(window.location, { pathname: `${BRAIN_PATH}/` });
    bindPrincipal();
    const onBrainUnauthorized = vi.fn();
    const onBrainAuthorized = vi.fn();
    installClientFetchWrapper({ onBrainUnauthorized, onBrainAuthorized });
    const accountCall =
      'http://localhost:5173/v1/me/notifications?unread=true&limit=0&includeTotalCount=true';

    fetchStub.mockImplementation(async () => workerSessionRefusal());
    await Promise.all([
      publicApiFetch('account')(accountCall, {}),
      publicApiFetch('account')(accountCall, {}),
    ]);

    expect(onBrainUnauthorized).toHaveBeenCalledExactlyOnceWith(BRAIN_PATH);
    fetchStub.mockImplementation(async () => Response.json({}));
    await publicApiFetch('account')(accountCall, {});
    expect(onBrainAuthorized).not.toHaveBeenCalled();
  });

  test('an account session refusal ends nothing without a signed-in brain principal or in Desktop', async () => {
    const { fetchStub } = stubWindowFetch();
    Object.assign(window.location, { pathname: `${BRAIN_PATH}/` });
    const onBrainUnauthorized = vi.fn();
    installClientFetchWrapper({ onBrainUnauthorized });
    fetchStub.mockImplementation(async () => workerSessionRefusal());
    await publicApiFetch('account')('http://localhost:5173/v1/me/settings', {});
    expect(onBrainUnauthorized).not.toHaveBeenCalled();

    const desktop = stubWindowFetch();
    desktopCloudWindow();
    bindPrincipal();
    desktop.fetchStub.mockImplementation(async () => workerSessionRefusal());
    installClientFetchWrapper({ onBrainUnauthorized });
    await publicApiFetch('account')('https://ok.example.com/v1/me/settings', {});
    expect(onBrainUnauthorized).not.toHaveBeenCalled();
  });

  test('shares one brain session with /api/* requests, which alone can restore it', async () => {
    const { fetchStub } = stubWindowFetch();
    Object.assign(window.location, { pathname: `${BRAIN_PATH}/` });
    const onBrainUnauthorized = vi.fn();
    const onBrainAuthorized = vi.fn();
    installClientFetchWrapper({ onBrainUnauthorized, onBrainAuthorized });
    const brainCall = publicApiFetch('project');

    fetchStub.mockImplementation(async (input) =>
      String(input) === BRAIN_CALL
        ? workerSessionRefusal()
        : new Response('Unauthorized', { status: 401 }),
    );
    await Promise.all([window.fetch('/api/test-rescan-files'), brainCall(BRAIN_CALL, {})]);
    expect(onBrainUnauthorized).toHaveBeenCalledExactlyOnceWith(BRAIN_PATH);

    fetchStub.mockImplementation(async () => Response.json({}));
    await brainCall(BRAIN_CALL, {});
    expect(onBrainAuthorized).not.toHaveBeenCalled();
    await window.fetch('/api/skills');
    expect(onBrainAuthorized).toHaveBeenCalledOnce();

    fetchStub.mockImplementation(async () => workerSessionRefusal());
    await brainCall(BRAIN_CALL, {});
    expect(onBrainUnauthorized).toHaveBeenCalledTimes(2);
  });

  test.each([
    ["the Worker's UNAUTHORIZED envelope", workerSessionRefusal, 'api', 'unauthorized'],
    [
      'plain text',
      () => new Response('Unauthorized', { status: 401 }),
      'gateway',
      'malformed-response',
    ],
    [
      'JSON other than the API envelope',
      () => Response.json({ error: 'unauthorized' }, { status: 401 }),
      'gateway',
      'malformed-response',
    ],
    [
      'an envelope that also carries fields the client does not read',
      () =>
        Response.json(
          { defined: false, code: 'UNAUTHORIZED', message: 'UNAUTHORIZED', status: 401 },
          { status: 401 },
        ),
      'api',
      'unauthorized',
    ],
    [
      'the API envelope with another code',
      () => workerRefusal(401, 'FORBIDDEN', {}),
      'gateway',
      'malformed-response',
    ],
    [
      'the API envelope served as problem+json',
      () =>
        new Response(JSON.stringify({ code: 'UNAUTHORIZED', message: 'UNAUTHORIZED' }), {
          status: 401,
          headers: { 'content-type': 'application/problem+json' },
        }),
      'gateway',
      'malformed-response',
    ],
    [
      'the API envelope after a redirect',
      () => redirected(workerSessionRefusal()),
      'gateway',
      'malformed-response',
    ],
  ])(
    'a /v1 401 carrying %s ends the brain session exactly when the client classifies it as the API refusing the session',
    async (_name, answer, source, kind) => {
      const { fetchStub } = stubWindowFetch();
      Object.assign(window.location, { pathname: `${BRAIN_PATH}/` });
      const onBrainUnauthorized = vi.fn();
      installClientFetchWrapper({ onBrainUnauthorized });
      fetchStub.mockImplementation(async () => answer());
      const client = createPublicApiClient({
        connection: { connectionType: 'cli' },
        validation: 'full',
        origin: 'http://localhost:5173',
        basePath: BRAIN_PATH,
        credentials: 'same-origin',
        fetch: publicApiFetch('project'),
      });

      const failure = classifyPublicApiError(
        await client.brains.settings.get({ brainId: BRAIN_ID }).then(
          () => undefined,
          (error: unknown) => error,
        ),
      );

      expect({ source: failure.source, kind: failure.kind }).toEqual({ source, kind });
      expect(onBrainUnauthorized.mock.calls.length).toBe(
        failure.source === 'api' && failure.kind === 'unauthorized' ? 1 : 0,
      );
    },
  );

  test('a public API success leaves an account change from /api/* in place', async () => {
    const { fetchStub } = stubWindowFetch();
    Object.assign(window.location, { pathname: `${BRAIN_PATH}/` });
    bindPrincipal();
    const onBrainAuthorized = vi.fn();
    const onBrainAccountChanged = vi.fn();
    installClientFetchWrapper({ onBrainAuthorized, onBrainAccountChanged });
    const commentsList = `http://localhost:5173${BRAIN_PATH}/v1/brains/abcdef01-2345-4234-8234-123456789012/comments`;
    const mismatch = () =>
      Response.json(
        { error: 'principal_mismatch' },
        {
          status: 409,
          headers: {
            'cache-control': 'no-store',
            'openknowledge-auth-error': 'principal_mismatch',
          },
        },
      );

    fetchStub.mockResolvedValueOnce(mismatch());
    await window.fetch('/api/skills');
    expect(onBrainAccountChanged).toHaveBeenCalledOnce();

    fetchStub.mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }));
    await publicApiFetch('project')(commentsList, {});
    expect(onBrainAuthorized).not.toHaveBeenCalled();
    fetchStub.mockResolvedValueOnce(mismatch());
    await window.fetch('/api/skills');
    expect(onBrainAccountChanged).toHaveBeenCalledTimes(2);

    await window.fetch('/api/skills');
    expect(onBrainAuthorized).toHaveBeenCalledOnce();
  });

  test('an account call names the account the shell page is bound to, over a brain principal, and none on a page bound to no account', async () => {
    const { fetchStub } = stubWindowFetch();
    Object.assign(window.location, { pathname: '/~/account' });
    installClientFetchWrapper();
    const accountCall = 'http://localhost:5173/v1/me/settings';

    await publicApiFetch('account')(accountCall, {});
    bindPageAccount('account-s');
    await publicApiFetch('account')(accountCall, {});
    bindPrincipal();
    await publicApiFetch('account')(accountCall, {});

    expect(sentRequests(fetchStub).map((call) => header(call, PRINCIPAL))).toEqual([
      null,
      'account-s',
      'account-s',
    ]);
  });

  test("an account call refused for another account reports a change of the page's account, even once the project scope has moved, and a plain conflict does not", async () => {
    const { fetchStub } = stubWindowFetch();
    Object.assign(window.location, { pathname: `${BRAIN_PATH}/` });
    bindPrincipal();
    const onPageAccountChanged = vi.fn();
    const onBrainAccountChanged = vi.fn();
    installClientFetchWrapper({ onPageAccountChanged, onBrainAccountChanged });
    const accountCall = 'http://localhost:5173/v1/me/settings';

    fetchStub.mockResolvedValueOnce(
      Response.json({ code: 'CONFLICT', message: 'Conflict' }, { status: 409 }),
    );
    await publicApiFetch('account')(accountCall, {});
    expect(onPageAccountChanged).not.toHaveBeenCalled();

    fetchStub.mockImplementationOnce(async () => {
      initializeBrainScope(brainScopeFromPath('/'));
      return workerPrincipalMismatch();
    });
    await publicApiFetch('account')(accountCall, {});
    expect(onPageAccountChanged).toHaveBeenCalledOnce();
    expect(onBrainAccountChanged).not.toHaveBeenCalled();
  });

  test("the Worker's 409 principal_mismatch to a cookie request for another account reports the account change", async () => {
    const { fetchStub } = stubWindowFetch();
    Object.assign(window.location, { pathname: `${BRAIN_PATH}/` });
    bindPrincipal();
    const onBrainAccountChanged = vi.fn();
    const onBrainUnauthorized = vi.fn();
    installClientFetchWrapper({ onBrainAccountChanged, onBrainUnauthorized });

    fetchStub.mockResolvedValueOnce(workerPrincipalMismatch());
    await publicApiFetch('project')(BRAIN_CALL, {});

    expect(header(sentRequests(fetchStub)[0], PRINCIPAL)).toBe('account-a');
    expect(onBrainAccountChanged).toHaveBeenCalledOnce();
    expect(onBrainUnauthorized).not.toHaveBeenCalled();
  });

  test('a local brain tab versions brain calls without a brain session, like its /api/* calls', async () => {
    const { fetchStub } = stubWindowFetch();
    Object.assign(window.location, { pathname: '/' });
    bindPrincipal();
    const onBrainUnauthorized = vi.fn();
    installClientFetchWrapper({ onBrainUnauthorized });
    fetchStub.mockResolvedValue(new Response('Unauthorized', { status: 401 }));
    const localCall = 'http://localhost:5173/v1/brains/local/documents';

    await publicApiFetch('project')(localCall, {});
    await window.fetch('/api/skills/installed');
    const calls = sentRequests(fetchStub);

    expect(calls.map((call) => call.input)).toEqual([localCall, '/api/skills/installed']);
    for (const call of calls) {
      expect(header(call, PROTOCOL)).toBe('2');
      expect(header(call, PRINCIPAL)).toBeNull();
    }
    expect(onBrainUnauthorized).not.toHaveBeenCalled();
  });

  test('a Desktop cloud window names its account on its brain, account and /api/* calls, and leaves 401s to Desktop', async () => {
    const { fetchStub } = stubWindowFetch();
    desktopCloudWindow();
    bindPrincipal();
    const onBrainUnauthorized = vi.fn();
    installClientFetchWrapper({ onBrainUnauthorized });
    fetchStub.mockResolvedValue(new Response('Unauthorized', { status: 401 }));
    const brainCall = `https://ok.example.com/v1/brains/${BRAIN_ID}/config`;
    const accountCall = 'https://ok.example.com/v1/me/settings';

    await publicApiFetch('project')(brainCall, {});
    await publicApiFetch('account')(accountCall, {});
    await window.fetch('/api/skills');
    const calls = sentRequests(fetchStub);

    expect(calls.map((call) => call.input)).toEqual([brainCall, accountCall, '/api/skills']);
    expect(calls.map((call) => header(call, PRINCIPAL))).toEqual([
      'account-a',
      'account-a',
      'account-a',
    ]);
    for (const call of calls) expect(header(call, PROTOCOL)).toBe('2');
    expect(onBrainUnauthorized).not.toHaveBeenCalled();
  });

  test("a Desktop cloud window reports the Worker's principal_mismatch refusal as an account change, and a later answer for its account resolves it", async () => {
    const { fetchStub } = stubWindowFetch();
    desktopCloudWindow();
    bindPrincipal();
    const onBrainAccountChanged = vi.fn();
    const onBrainAuthorized = vi.fn();
    const onBrainUnauthorized = vi.fn();
    installClientFetchWrapper({
      onBrainAccountChanged,
      onBrainAuthorized,
      onBrainUnauthorized,
    });
    const brainCall = `https://ok.example.com/v1/brains/${BRAIN_ID}/config`;

    fetchStub.mockResolvedValueOnce(workerPrincipalMismatch());
    await publicApiFetch('project')(brainCall, {});
    expect(header(sentRequests(fetchStub)[0], PRINCIPAL)).toBe('account-a');
    expect(onBrainAccountChanged).toHaveBeenCalledOnce();

    fetchStub.mockResolvedValueOnce(Response.json({}));
    await window.fetch('/api/skills');
    expect(onBrainAuthorized).toHaveBeenCalledOnce();
    expect(onBrainUnauthorized).not.toHaveBeenCalled();
  });

  test('a Desktop local window sends no account on its brain calls', async () => {
    const { fetchStub } = stubWindowFetch();
    desktopPage();
    showLocalBrain();
    bindPrincipal();
    installClientFetchWrapper();
    const brainCall = `${LOCAL_SERVER}/v1/brains/local/documents`;

    await publicApiFetch('project')(brainCall, {});
    await window.fetch('/api/skills');

    expect(sentRequests(fetchStub).map((call) => header(call, PRINCIPAL))).toEqual([null, null]);
  });

  test('sends through the plain fetch before the wrapper is installed', async () => {
    const { calls } = stubWindowFetch();
    const init = { headers: { accept: 'application/json' } };

    await publicApiFetch('project')(BRAIN_CALL, init);

    expect(calls).toEqual([{ input: BRAIN_CALL, init }]);
  });
});

function openWebPage(pathname: string, network: typeof fetch): void {
  const location = new URL(pathname, 'https://cloud.test');
  vi.stubGlobal('window', Object.assign(new EventTarget(), { Event, location, fetch: network }));
  vi.stubGlobal('location', location);
}

describe('the address of a brain on the web', () => {
  const BRAIN_ID = '11111111-2222-4333-8444-555555555555';

  function refuseAll() {
    const requests: { path: string; principal: string | null }[] = [];
    openWebPage('/team/readable-name', async (url, init) => {
      requests.push({
        path: new URL(String(url), 'https://cloud.test').pathname,
        principal: new Headers(init?.headers).get('openknowledge-expected-principal-id'),
      });
      return Response.json({ code: 'FORBIDDEN', message: 'Test refusal' }, { status: 403 });
    });
    installClientFetchWrapper();
    return requests;
  }

  afterEach(() => {
    setBrowserBrainId(null);
    resetPageAccountForTests();
    vi.unstubAllGlobals();
  });

  test('bootstrap, public APIs, settings, uploads, assets and the socket use the stable brain base', async () => {
    const requests = refuseAll();
    switchBrainScope({ brainPath: '/team/readable-name' });
    setBrainDataPath(BRAIN_ID);
    setBrowserBrainId(BRAIN_ID);
    bindPageAccount('account-a');
    const refused = { code: 'FORBIDDEN' };

    await publicApiFetch('project')(bootstrapRequestPath(), {});
    const api = await connectBrainPublicApi({ validation: 'full' });
    if (api === undefined) throw new Error('project client unavailable');
    await expect(api.brains.server.get({ brainId: BRAIN_ID })).rejects.toMatchObject(refused);
    const server = pageCloudServer();
    const brainId = issued(parseCloudBrainId(BRAIN_ID));
    const brain = createWebClients({ cloudServer: server, onSignedIn: () => {} }).cloudBrain({
      host: 'cloud',
      account: { server, accountId: 'account-a' },
      workspaceId: 'team',
      brainId,
    });
    await expect(brain.api.brains.settings.get({ brainId })).rejects.toMatchObject(refused);
    await cloudUploadClient.create({
      target: { kind: 'new', name: 'photo.png', parentDocumentPath: 'shared.md' },
      size: 100,
      contentType: 'image/png',
    });

    const base = `/brains/${BRAIN_ID}`;
    expect(requests).toEqual(
      ['bootstrap', 'server', 'settings', 'uploads'].map((read) => ({
        path: `${base}/v1${base}/${read}`,
        principal: 'account-a',
      })),
    );
    expect(defaultCollabWsUrl()).toBe(`wss://cloud.test${base}/collab`);
    expect(assetHref('images/photo.png')).toContain(`${base}/`);
  });

  test.each([`/brains/${CLOUD_BRAIN_ID}`, '/team/selected'])(
    'bootstrap at %s uses the selected brain while another identity is cached',
    async (brainPath) => {
      const requests = refuseAll();
      switchBrainScope({ brainPath });
      setBrainDataPath(CLOUD_BRAIN_ID);
      setBrowserBrainId(BRAIN_ID);

      await publicApiFetch('project')(bootstrapRequestPath(), {});

      expect(requests.map(({ path }) => path)).toEqual([
        `/brains/${CLOUD_BRAIN_ID}/v1/brains/${CLOUD_BRAIN_ID}/bootstrap`,
      ]);
    },
  );
});

describe('the question a refusal for another account raises', () => {
  beforeEach(startPageSessionAfresh);

  afterEach(() => {
    startPageSessionAfresh();
    setBrowserBrainId(null);
    vi.unstubAllGlobals();
  });

  function openBrainPage() {
    let refuseNext = false;
    openWebPage(`/projects/${CLOUD_BRAIN_ID}/`, async () => {
      const refuses = refuseNext;
      refuseNext = false;
      return refuses
        ? new Response('{}', {
            status: 409,
            headers: { 'openknowledge-auth-error': 'principal_mismatch' },
          })
        : Response.json({});
    });
    setBrowserBrainId(CLOUD_BRAIN_ID);
    bindBrowserBrainPrincipal(brainPrincipalFor('editor', 'account-a'));
    installClientFetchWrapper({
      onBrainAccountChanged: session.reportBrainAccountChanged,
      onPageAccountChanged: session.reportPageAccountChanged,
      onBrainAuthorized: session.reportBrainSessionRestored,
      getBrainSessionRevision: session.getBrainSessionRevision,
    });
    const brainRequest = () => window.fetch('/api/skills');
    return {
      brainAnswers: brainRequest,
      brainRefuses: () => {
        refuseNext = true;
        return brainRequest();
      },
      accountRefuses: () => {
        refuseNext = true;
        return publicApiFetch('account')('https://cloud.test/v1/me/settings', {});
      },
    };
  }

  test('an account refusal keeps it open through a brain answer and a brain switch', async () => {
    const page = openBrainPage();

    await page.accountRefuses();
    expect(session.brainAccountChangePending()).toBe(true);
    await page.brainAnswers();
    expect(session.brainAccountChangePending()).toBe(true);
    switchBrainScope({ brainPath: null });

    expect(session.brainAccountChangePending()).toBe(true);
    expect(session.brainSessionCollaborationAllowed()).toBe(false);
  });

  test('a later brain refusal signs the window out again after the account check had signed it back in', async () => {
    const checks: Promise<'alive'>[] = [];
    session.keepPageWhenAccountSessionEnds(() => {
      const check = Promise.resolve('alive' as const);
      checks.push(check);
      return check;
    });
    onTestFinished(() => session.keepPageWhenAccountSessionEnds(async () => 'unknown'));
    const page = openBrainPage();

    await page.brainRefuses();
    await checks[0];
    expect(session.brainAccountChangePending()).toBe(false);

    await page.brainRefuses();
    await checks[1];
    expect(session.brainAccountChangePending()).toBe(true);
  });

  test('in a desktop window a brain answer closes the one a brain refusal raised, but not once an account request was also refused', async () => {
    const page = openBrainPage();
    Object.assign(window, { okDesktop: {} });

    await page.brainRefuses();
    expect(session.brainAccountChangePending()).toBe(true);
    await page.brainAnswers();
    expect(session.brainAccountChangePending()).toBe(false);

    await page.brainRefuses();
    await page.accountRefuses();
    await page.brainAnswers();
    expect(session.brainAccountChangePending()).toBe(true);
  });
});
