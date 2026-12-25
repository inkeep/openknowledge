import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  type CloudBrainId,
  type CloudServer,
  parseCloudBrainId,
  parseCloudServer,
} from '@inkeep/openknowledge-core/names';
import { type BrainServer, brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import type { PrincipalSuccess as Principal } from '@inkeep/openknowledge-core/schemas/api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { commentsAvailable, setCommentsAvailable } from '@/comments/provider';
import { fetchApiConfig, presentBrainBootstrap, readSharedApiConfig } from './api-config';
import { connectBrainApi } from './brain-api-support';
import {
  getBrowserBrainAccess,
  getBrowserBrainName,
  getBrowserBrainPrincipal,
  getControlPlane,
  resolveStorageNamespace,
  serverServesAgentThreads,
  setBrowserBrainId,
  setBrowserBrainName,
  setControlPlaneLinks,
} from './brain-capabilities';
import {
  accountAnswerFor,
  brainAnswerFor,
  brainPrincipalFor,
} from './brain-role-principal.test-helper';
import { brainScopeFromPath, enterBrain, switchBrainScope } from './brain-scope';
import { brainAccountChangePending } from './brain-session-ended';
import { installClientFetchWrapper } from './client-fetch';
import { getCollaborationLifecycle } from './collaboration-lifecycle';
import { getCollaborationLiveness } from './collaboration-liveness-runtime';
import { createDesktopClients } from './data/clients/desktop-clients';
import { installClients } from './data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from './data/clients/local-endpoint-stand-in.test-helper';
import { bindPageAccount, pageAccountChangeNoted } from './page-account';
import { startPageSessionAfresh } from './page-session.test-helper';
import { presentedPendingBrain, presentPendingBrain } from './pending-brain-presentation';
import { hasBrainRuntime, setBrainRuntime } from './runtime-profile';
import {
  getAdvertisedServerCapabilities,
  isAgentThreadCapabilityPending,
  isServerInfoFailed,
  markServerInfoFailed,
  setAdvertisedServerCapabilities,
  subscribeToServerCapabilities,
} from './server-capabilities-store';
import { hasServerSkillMoves, setServerSkillMoves } from './server-skill-moves';

type FetchFn = typeof globalThis.fetch;

let originalFetch: FetchFn;
const CLOUD_PAGE = { location: { pathname: '/projects/12345678-1234-4234-8234-123456789012/' } };

const principal: Principal = {
  id: 'account-a',
  displayName: 'A',
  displayEmail: 'a@example.com',
  display_name: 'A',
  display_email: 'a@example.com',
  source: 'synthesized' as const,
  createdAt: '2026-09-21T00:00:00.000Z',
  ...brainCapabilities({
    kind: 'role',
    standing: 'member',
    role: 'owner',
    workspaceReadOnly: false,
  }),
};

const LOCAL_IDENTITY = {
  id: principal.id,
  displayName: principal.displayName,
  displayEmail: principal.displayEmail,
  source: principal.source,
};

function pathOf(input: RequestInfo | URL): string {
  return new URL(input instanceof Request ? input.url : String(input), 'https://cloud.test')
    .pathname;
}

function brainReadId(input: RequestInfo | URL): string | undefined {
  return /^\/v1\/brains\/([^/]+)$/.exec(pathOf(input))?.[1];
}

function isAccountRead(input: RequestInfo | URL): boolean {
  return pathOf(input) === '/v1/me';
}

function readNameOf(input: RequestInfo | URL): 'account' | 'brain' | 'config' {
  if (isAccountRead(input)) return 'account';
  return brainReadId(input) === undefined ? 'config' : 'brain';
}

function cloudAccessRead(
  input: RequestInfo | URL,
  person: Principal = principal,
): Response | undefined {
  if (isAccountRead(input)) return Response.json(accountAnswerFor(person));
  const brainId = brainReadId(input);
  return brainId === undefined ? undefined : Response.json(brainAnswerFor(brainId, person));
}

function settingUp(brain: ReturnType<typeof brainAnswerFor>) {
  return {
    ...brain,
    status: 'pending' as const,
    ...brainCapabilities({ kind: 'setting_up' }),
  };
}

function openPage(page: {
  location: { pathname: string; origin: string; protocol: string };
}): void {
  vi.stubGlobal('window', page);
  switchBrainScope(brainScopeFromPath(page.location.pathname));
}

function stubFetch(fn: FetchFn): void {
  globalThis.fetch = fn;
}

afterAll(() => vi.resetModules());

beforeEach(() => {
  originalFetch = globalThis.fetch;
  openPage({ location: { pathname: '/', origin: 'http://localhost', protocol: 'http:' } });
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.unstubAllGlobals();
  setBrainRuntime(false);
  setCommentsAvailable(false);
  setControlPlaneLinks(null);
  setBrowserBrainId(null);
  getCollaborationLifecycle().setEnabled(false);
  getCollaborationLiveness().setMode(null);
  setServerSkillMoves(false);
  switchBrainScope({ brainPath: null });
});

describe('fetchApiConfig on a cloud page', () => {
  const brainId = 'b1058f9d-ef68-4ce4-88f1-02eab6d09ae4';
  const cloudWindow = {
    location: {
      pathname: `/projects/${brainId}/`,
      protocol: 'https:',
      origin: 'https://cloud.test',
    },
  };

  function stubCloudApi(calls: string[], configBrainId: string) {
    stubFetch(async (input, init) => {
      const url = new URL(String(input), 'https://cloud.test');
      const request = input instanceof Request ? input : new Request(url, init);
      calls.push(`${request.method} ${request.url}`);
      const access = cloudAccessRead(input);
      if (access !== undefined) return access;
      if (/\/v1\/brains\/[^/]+\/bootstrap$/.test(url.pathname))
        return Response.json({ projectId: configBrainId, localIdentity: LOCAL_IDENTITY });
      return Response.json({});
    });
  }

  it('reads the account and the brain at the root, and only the brain when it repeats', async () => {
    const calls: string[] = [];
    openPage(cloudWindow);
    stubCloudApi(calls, brainId);
    expect((await fetchApiConfig()).status).toBe('ok');
    expect(getBrowserBrainPrincipal()).toMatchObject({
      id: principal.id,
      displayName: principal.displayName,
      displayEmail: principal.displayEmail,
      source: 'authenticated',
      capabilities: principal.capabilities,
    });
    expect((await fetchApiConfig()).status).toBe('ok');
    expect(calls).toEqual([
      `GET https://cloud.test/projects/${brainId}/v1/brains/${brainId}/bootstrap`,
      'GET https://cloud.test/v1/me',
      `GET https://cloud.test/v1/brains/${brainId}`,
      `GET https://cloud.test/brains/${brainId}/v1/brains/${brainId}/bootstrap`,
      `GET https://cloud.test/v1/brains/${brainId}`,
    ]);
  });
});

describe('fetchApiConfig on a local page', () => {
  const brainId = 'b1058f9d-ef68-4ce4-88f1-02eab6d09ae4';

  it('binds the local identity from the config with owner access and asks for no principal', async () => {
    const calls: string[] = [];
    stubFetch(async (input) => {
      calls.push(pathOf(input));
      return Response.json({ projectId: brainId, localIdentity: LOCAL_IDENTITY });
    });
    expect((await fetchApiConfig()).status).toBe('ok');
    expect(calls).toEqual(['/v1/brains/local/bootstrap']);
    const bound = getBrowserBrainPrincipal();
    expect(bound).toMatchObject(LOCAL_IDENTITY);
    expect(Object.values(bound?.capabilities ?? {}).every((capability) => capability.allowed)).toBe(
      true,
    );
    expect(getBrowserBrainAccess()).toEqual({ canEdit: true, canComment: true });
  });

  it.each([
    ['without a local identity', {}],
    ['with a local identity that has no id', { localIdentity: { ...LOCAL_IDENTITY, id: 12 } }],
  ])('refuses a config %s as an invalid body', async (_case, identity) => {
    stubFetch(async () => Response.json({ projectId: brainId, ...identity }));
    expect(await fetchApiConfig()).toEqual({ status: 'error', code: 'invalid-body' });
    expect(getBrowserBrainPrincipal()).toBeNull();
  });
});

describe('fetchApiConfig', () => {
  it('sets the browser namespace before bootstrap returns and clears it for legacy hosts', async () => {
    const brainId = 'b1058f9d-ef68-4ce4-88f1-02eab6d09ae4';
    stubFetch(async () =>
      Response.json({
        projectId: brainId,
        runtimeProfile: 'store-backed',
        localIdentity: LOCAL_IDENTITY,
      }),
    );
    expect((await fetchApiConfig()).status).toBe('ok');
    expect(resolveStorageNamespace()).toBe(brainId);
    stubFetch(async () => Response.json({}));
    await fetchApiConfig();
    expect(resolveStorageNamespace()).toBeNull();
  });

  it('enables hidden suspension only with the explicit server capability', async () => {
    stubFetch(async () => Response.json({ suspendHiddenCollaboration: true }));
    await fetchApiConfig();
    expect(getCollaborationLifecycle().isEnabled).toBe(true);
    stubFetch(async () => Response.json({ runtimeProfile: 'store-backed' }));
    await fetchApiConfig();
    expect(getCollaborationLifecycle().isEnabled).toBe(false);
  });

  it('rejects a malformed suspension capability', async () => {
    stubFetch(async () => Response.json({ suspendHiddenCollaboration: 'true' }));
    expect(await fetchApiConfig()).toEqual({ status: 'error', code: 'invalid-body' });
    expect(getCollaborationLifecycle().isEnabled).toBe(false);
  });

  it('switches to the ping cadence only with the explicit server capability', async () => {
    stubFetch(async () => Response.json({ collabLiveness: 'ping' }));
    await fetchApiConfig();
    expect(getCollaborationLiveness().enabled).toBe(true);
    stubFetch(async () => Response.json({ suspendHiddenCollaboration: true }));
    await fetchApiConfig();
    expect(getCollaborationLiveness().enabled).toBe(false);
  });

  it('rejects a liveness capability it does not know', async () => {
    stubFetch(async () => Response.json({ collabLiveness: 'pong' }));
    expect(await fetchApiConfig()).toEqual({ status: 'error', code: 'invalid-body' });
    expect(getCollaborationLiveness().enabled).toBe(false);
  });

  it('tells a brain still importing its content apart from other unavailable answers', async () => {
    stubFetch(async () => {
      const refused = publicApiErrorEnvelope('BRAIN_IMPORTING', 'This brain is still being set up');
      const headers = new Headers(refused.headers);
      headers.set('retry-after', '5');
      return new Response(refused.body, { status: refused.status, headers });
    });
    expect(await fetchApiConfig()).toEqual({ status: 'error', code: 'brain-importing' });
    stubFetch(async () => Response.json({ code: 'storage-busy' }, { status: 503 }));
    expect(await fetchApiConfig()).toEqual({ status: 'error', code: 503 });
    stubFetch(async () => new Response('<html>down</html>', { status: 503 }));
    expect(await fetchApiConfig()).toEqual({ status: 'error', code: 503 });
  });

  it('moves skills through the server only when the server says it serves the move', async () => {
    stubFetch(async () =>
      Response.json({
        runtimeProfile: 'store-backed',
        serverSkillMoves: true,
      }),
    );
    await fetchApiConfig();
    expect(hasServerSkillMoves()).toBe(true);
    stubFetch(async () => Response.json({ runtimeProfile: 'store-backed' }));
    await fetchApiConfig();
    expect(hasServerSkillMoves()).toBe(false);
  });

  it('keeps the local agent default when the opening response omits agent support', async () => {
    stubFetch(async () => Response.json({ runtimeProfile: 'store-backed' }));
    expect((await fetchApiConfig()).status).toBe('ok');
    expect(isAgentThreadCapabilityPending()).toBe(false);
    expect(serverServesAgentThreads()).toBe(true);
  });

  it('uses the local default after an opening error and respects the next answer', async () => {
    stubFetch(async () => new Response(null, { status: 503 }));
    expect(isAgentThreadCapabilityPending()).toBe(true);
    expect((await readSharedApiConfig()).status).toBe('error');
    expect(isAgentThreadCapabilityPending()).toBe(false);
    expect(serverServesAgentThreads()).toBe(true);
    expect(isServerInfoFailed()).toBe(false);

    stubFetch(async () => Response.json({ runtimeProfile: 'store-backed', agentThreads: false }));
    expect((await readSharedApiConfig()).status).toBe('ok');
    expect(serverServesAgentThreads()).toBe(false);
  });

  it('uses the opening agent capability without settling the server-info read', async () => {
    const observed: boolean[] = [];
    const stop = subscribeToServerCapabilities(() => observed.push(serverServesAgentThreads()));
    onTestFinished(stop);
    expect(serverServesAgentThreads()).toBe(true);
    stubFetch(async () => Response.json({ runtimeProfile: 'store-backed', agentThreads: false }));
    await fetchApiConfig();
    expect(serverServesAgentThreads()).toBe(false);
    expect(observed).toEqual([false]);
    expect(getAdvertisedServerCapabilities()).toBeNull();
    markServerInfoFailed();
    expect(isServerInfoFailed()).toBe(true);
    setAdvertisedServerCapabilities({ agentThreads: true });
    await fetchApiConfig();
    expect(serverServesAgentThreads()).toBe(true);
    expect(isServerInfoFailed()).toBe(false);
  });

  it('forgets the opening agent capability on a brain switch', async () => {
    stubFetch(async () => Response.json({ runtimeProfile: 'store-backed', agentThreads: false }));
    await fetchApiConfig();
    expect(serverServesAgentThreads()).toBe(false);
    switchBrainScope({ brainPath: null });
    expect(serverServesAgentThreads()).toBe(true);
  });

  it('rejects a malformed opening agent capability before changing runtime state', async () => {
    stubFetch(async () => Response.json({ runtimeProfile: 'store-backed', agentThreads: 'false' }));
    expect(await fetchApiConfig()).toEqual({ status: 'error', code: 'invalid-body' });
    expect(hasBrainRuntime()).toBe(false);
  });

  it('accepts each known search provider and a config without one', async () => {
    for (const body of [
      { runtimeProfile: 'store-backed', searchProvider: 'sqlite-fts5' },
      { searchProvider: 'orama' },
      { runtimeProfile: 'store-backed' },
    ]) {
      stubFetch(async () => Response.json(body));
      expect((await fetchApiConfig()).status).toBe('ok');
    }
  });

  it('refuses an unknown search provider', async () => {
    stubFetch(async () => Response.json({ searchProvider: 'future-search' }));
    expect(await fetchApiConfig()).toEqual({ status: 'error', code: 'invalid-body' });
  });

  it('publishes the explicit comments provider independently of the runtime profile', async () => {
    stubFetch(async () => Response.json({ commentsProvider: 'sqlite-comments-v1' }));
    expect((await fetchApiConfig()).status).toBe('ok');
    expect(hasBrainRuntime()).toBe(false);
    expect(commentsAvailable()).toBe(true);
  });

  it('refuses an unknown comments provider', async () => {
    stubFetch(async () => Response.json({ commentsProvider: 'future-comments' }));
    expect(await fetchApiConfig()).toEqual({ status: 'error', code: 'invalid-body' });
    expect(commentsAvailable()).toBe(false);
  });

  it('refuses unknown profiles without dropping the brain runtime', async () => {
    setBrainRuntime(true);
    stubFetch(async () => Response.json({ runtimeProfile: 'future' }));
    expect(await fetchApiConfig()).toEqual({ status: 'error', code: 'invalid-body' });
    expect(hasBrainRuntime()).toBe(true);
  });

  it('returns parsed payload when /v1/brains/local/bootstrap returns 200 with full shape', async () => {
    stubFetch(
      async () =>
        new Response(
          JSON.stringify({
            collabUrl: 'ws://localhost:52000/collab',
            previewUrl: 'http://localhost:3000/',
            port: 3000,
            singleFile: true,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    const result = await fetchApiConfig();
    expect(result).toEqual({
      status: 'ok',
      config: {
        collabUrl: 'ws://localhost:52000/collab',
        previewUrl: 'http://localhost:3000/',
        port: 3000,
        singleFile: true,
      },
    });
  });

  it('returns error when the response body is not an object', async () => {
    stubFetch(async () => new Response(JSON.stringify([1, 2, 3]), { status: 200 }));
    const result = await fetchApiConfig();
    expect(result).toEqual({ status: 'error', code: 'invalid-body' });
  });

  it('returns error when the response body is unparseable JSON', async () => {
    stubFetch(async () => new Response('<html>nope', { status: 200 }));
    const result = await fetchApiConfig();
    expect(result).toEqual({ status: 'error', code: 'invalid-body' });
  });

  it('reads fields of another type as missing', async () => {
    stubFetch(
      async () =>
        new Response(JSON.stringify({ collabUrl: 42, previewUrl: true, port: 'abc' }), {
          status: 200,
        }),
    );
    const result = await fetchApiConfig();
    expect(result).toEqual({
      status: 'ok',
      config: { collabUrl: null, previewUrl: null, port: 0, singleFile: false },
    });
  });

  it('publishes the account links a cloud brain advertises', async () => {
    stubFetch(async () =>
      Response.json({
        runtimeProfile: 'store-backed',
        account: {
          workspaceId: 'test-workspace',
          signOutUrl: '/auth/sign-out',
          loginUrl: '/login',
        },
      }),
    );
    expect((await fetchApiConfig()).status).toBe('ok');
    expect(getControlPlane(CLOUD_PAGE)).toEqual({
      kind: 'cloud',
      links: {
        workspaceId: 'test-workspace',
        signOutUrl: '/auth/sign-out',
        loginUrl: '/login',
      },
    });
  });

  it('turns off everything the last config turned on when the config route is absent', async () => {
    stubFetch(async () =>
      Response.json({
        runtimeProfile: 'store-backed',
        collabLiveness: 'ping',
        suspendHiddenCollaboration: true,
        commentsProvider: 'sqlite-comments-v1',
        serverSkillMoves: true,
        account: { workspaceId: 'w', signOutUrl: '/auth/sign-out', loginUrl: '/login' },
      }),
    );
    const applied = () => ({
      runtime: hasBrainRuntime(),
      ping: getCollaborationLiveness().enabled,
      suspension: getCollaborationLifecycle().isEnabled,
      comments: commentsAvailable(),
      skillMoves: hasServerSkillMoves(),
    });
    const all = (on: boolean) => ({
      runtime: on,
      ping: on,
      suspension: on,
      comments: on,
      skillMoves: on,
    });
    expect((await fetchApiConfig()).status).toBe('ok');
    expect(applied()).toEqual(all(true));
    expect(getControlPlane(CLOUD_PAGE)).toMatchObject({ links: { workspaceId: 'w' } });

    stubFetch(async () => new Response('', { status: 404 }));

    expect(await fetchApiConfig()).toEqual({ status: 'absent' });
    expect(applied()).toEqual(all(false));
    expect(getControlPlane(CLOUD_PAGE)).toEqual({ kind: 'cloud', links: null });
  });

  it('treats malformed account links as no account, not as a malformed config', async () => {
    stubFetch(async () => Response.json({ account: { workspaceId: '' } }));
    expect((await fetchApiConfig()).status).toBe('ok');
    expect(getControlPlane(CLOUD_PAGE)).toEqual({ kind: 'cloud', links: null });
  });

  it('propagates AbortError when the signal is aborted before fetch resolves', async () => {
    const ac = new AbortController();
    stubFetch(async (_url, init) => {
      return await new Promise<Response>((_resolve, reject) => {
        const sig = (init as RequestInit | undefined)?.signal as AbortSignal | undefined;
        sig?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });
    const promise = fetchApiConfig(ac.signal);
    ac.abort();
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('cloud account bootstrap', () => {
  const brainId = 'b1058f9d-ef68-4ce4-88f1-02eab6d09ae4';
  const cloudWindow = {
    location: {
      pathname: `/projects/${brainId}/`,
      protocol: 'https:',
      origin: 'https://cloud.test',
    },
  };

  it('does not expose collaboration before the account is known', async () => {
    const brainRead = Promise.withResolvers<Response>();
    let asked = false;
    openPage(cloudWindow);
    stubFetch(async (input) => {
      if (brainReadId(input) !== undefined) {
        asked = true;
        return brainRead.promise;
      }
      return (
        cloudAccessRead(input) ??
        Response.json({ projectId: brainId, collabUrl: 'wss://cloud.example/collab' })
      );
    });
    let complete = false;
    const loading = fetchApiConfig().then((value) => {
      complete = true;
      return value;
    });
    await vi.waitFor(() => expect(asked).toBe(true));
    expect(complete).toBe(false);
    expect(getBrowserBrainPrincipal()).toBeNull();
    brainRead.resolve(Response.json(brainAnswerFor(brainId, principal)));
    expect((await loading).status).toBe('ok');
    expect(getBrowserBrainPrincipal()?.id).toBe(principal.id);
  });

  it('fails closed on failed or invalid principal responses and never repins a live account', async () => {
    const config = { projectId: brainId, collabUrl: 'wss://cloud.example/collab' };
    openPage(cloudWindow);
    stubFetch(async (input) =>
      brainReadId(input) !== undefined
        ? new Response(null, { status: 401 })
        : (cloudAccessRead(input) ?? Response.json(config)),
    );
    expect(await fetchApiConfig()).toEqual({ status: 'error', code: 401 });
    expect(getBrowserBrainPrincipal()).toBeNull();
    stubFetch(async (input) =>
      brainReadId(input) !== undefined
        ? Response.json(settingUp(brainAnswerFor(brainId, principal)))
        : (cloudAccessRead(input) ?? Response.json(config)),
    );
    expect(await fetchApiConfig()).toEqual({ status: 'error', code: 'invalid-body' });
    expect(getBrowserBrainPrincipal()).toBeNull();
    stubFetch(async (input) => cloudAccessRead(input) ?? Response.json(config));
    expect((await fetchApiConfig()).status).toBe('ok');
  });
});

describe('the account a page is bound to', () => {
  const brainId = 'b1058f9d-ef68-4ce4-88f1-02eab6d09ae4';

  beforeEach(startPageSessionAfresh);
  afterEach(startPageSessionAfresh);

  function openBrainPage(answeringAccount: string) {
    const namedAccounts: (string | null)[] = [];
    const network: FetchFn = async (input, init) => {
      namedAccounts.push(new Headers(init?.headers).get(CLOUD_REQUEST_HEADER.expectedPrincipalId));
      return (
        cloudAccessRead(input, brainPrincipalFor('editor', answeringAccount)) ??
        Response.json({ projectId: brainId })
      );
    };
    const location = new URL(`/projects/${brainId}/`, 'https://cloud.test');
    vi.stubGlobal('window', Object.assign(new EventTarget(), { Event, location, fetch: network }));
    switchBrainScope(brainScopeFromPath(location.pathname));
    installClientFetchWrapper();
    return {
      laterRequestNames: async () => {
        await window.fetch('/api/skills');
        return namedAccounts.at(-1);
      },
    };
  }

  it('refuses to enter a brain as another account, and reports the account change', async () => {
    const page = openBrainPage('account-b');
    bindPageAccount('account-a');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());

    expect(await fetchApiConfig()).toEqual({ status: 'error', code: 409 });

    expect(pageAccountChangeNoted()).toBe(true);
    expect(brainAccountChangePending()).toBe(true);
    expect(getBrowserBrainPrincipal()).toBeNull();
    expect(await page.laterRequestNames()).toBe('account-a');
    expect(warn).toHaveBeenCalledWith(
      '[brain-session] another account answered, so the page asks for a reload',
      { source: 'project-account', pageAccountChanged: true },
    );
  });

  it.each([
    ['as that account', 'account-a'],
    ['as whoever its session answers when it is bound to none', null],
  ])('enters a brain %s, and names it on later brain requests', async (_who, bound) => {
    const answering = bound ?? 'account-b';
    const page = openBrainPage(answering);
    if (bound !== null) bindPageAccount(bound);

    expect((await fetchApiConfig()).status).toBe('ok');

    expect(getBrowserBrainPrincipal()?.id).toBe(answering);
    expect(pageAccountChangeNoted()).toBe(false);
    expect(await page.laterRequestNames()).toBe(answering);
  });
});

it('retains the authenticated bootstrap name and clears it on brain changes and missing metadata', async () => {
  const brainId = 'b1058f9d-ef68-4ce4-88f1-02eab6d09ae4';
  stubFetch(async () =>
    Response.json({
      projectId: brainId,
      projectName: 'Research notes',
      localIdentity: LOCAL_IDENTITY,
    }),
  );
  expect((await fetchApiConfig()).status).toBe('ok');
  expect(getBrowserBrainName()).toBe('Research notes');
  setBrowserBrainId('b2058f9d-ef68-4ce4-88f1-02eab6d09ae4');
  expect(getBrowserBrainName()).toBeNull();
  for (const unnamed of [{}, { projectName: null }]) {
    setBrowserBrainName('Other project');
    stubFetch(async () =>
      Response.json({ projectId: brainId, ...unnamed, localIdentity: LOCAL_IDENTITY }),
    );
    expect((await fetchApiConfig()).status).toBe('ok');
    expect(getBrowserBrainName()).toBeNull();
  }
  setBrowserBrainName('Research notes');
  setBrowserBrainId(null);
  expect(getBrowserBrainName()).toBeNull();
  setBrowserBrainName('No project');
  expect(getBrowserBrainName()).toBeNull();
});

it.each([12, '', '   '])('rejects malformed bootstrap brain names: %s', async (brainName) => {
  stubFetch(async () => Response.json({ projectName: brainName }));
  expect(await fetchApiConfig()).toEqual({ status: 'error', code: 'invalid-body' });
});

function defined<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`The test's ${what} does not parse.`);
  return value;
}

const DESKTOP_CLOUD_SERVER: CloudServer = defined(parseCloudServer('https://cloud.test'), 'server');
const DESKTOP_BRAIN_ID: CloudBrainId = defined(
  parseCloudBrainId('b1058f9d-ef68-4ce4-88f1-02eab6d09ae4'),
  'brain id',
);
const SERVED_BRAIN: BrainServer = {
  serverInstanceId: 'opening-1',
  runtimeVersion: '0.0.0-unknown',
  protocolVersion: 1,
  serves: {
    history: true,
    comments: true,
    search: true,
    uploads: true,
    trash: true,
    deleteUndo: true,
    linkGraph: true,
    agentThreads: false,
    skillMoves: false,
  },
  uploadLimits: null,
  trashRetentionDays: null,
  collaborationKeepAlive: 'ping',
  editorOpenByteLimit: null,
};

function memoryStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
}

function showDesktopCloudBrain(): LocalEndpointStandIn {
  const events = new EventTarget();
  vi.stubGlobal('window', {
    okDesktop: {},
    dispatchEvent: events.dispatchEvent.bind(events),
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  });
  vi.stubGlobal('localStorage', memoryStorage());
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: DESKTOP_CLOUD_SERVER,
      ...endpoint.inputs,
      backgroundHost: { status: async () => null, onStatus: () => () => {} },
    }),
  );
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: DESKTOP_CLOUD_SERVER, accountId: principal.id },
      workspaceId: 'workspace-1',
      brainId: DESKTOP_BRAIN_ID,
    },
    name: 'Field notes',
  });
  endpoint.answerCloud('brains.server.get', () => SERVED_BRAIN);
  answerBrainAccess(endpoint, brainPrincipalFor('editor', principal.id));
  return endpoint;
}

function answerBrainAccess(endpoint: LocalEndpointStandIn, person: Principal): void {
  endpoint.answerCloud('me.get', () => accountAnswerFor(person));
  endpoint.answerCloud('brains.get', () => brainAnswerFor(DESKTOP_BRAIN_ID, person));
}

const DESKTOP_OPEN_REQUESTS = [
  `GET /v1/brains/${DESKTOP_BRAIN_ID}/server`,
  'GET /v1/me',
  `GET /v1/brains/${DESKTOP_BRAIN_ID}`,
];

it('binds a Desktop Cloud brain bootstrap to the principal, reading the brain server instead of /v1/brains/local/bootstrap', async () => {
  const endpoint = showDesktopCloudBrain();
  const pageFetch = vi.fn(async () => Response.json({}));
  stubFetch(pageFetch);

  expect(await fetchApiConfig()).toEqual({
    status: 'ok',
    config: {
      collabUrl: `wss://cloud.test/brains/${DESKTOP_BRAIN_ID}/collab`,
      previewUrl: null,
      port: 0,
      singleFile: false,
    },
  });
  expect(pageFetch).not.toHaveBeenCalled();
  expect(endpoint.requests.map((request) => `${request.method} ${request.url.pathname}`)).toEqual(
    DESKTOP_OPEN_REQUESTS,
  );
  expect(getBrowserBrainPrincipal()).toEqual({
    ...brainPrincipalFor('editor', principal.id),
    createdAt: expect.any(String),
  });
});

it.each([
  ['viewer', { canEdit: false, canComment: false }],
  ['editor', { canEdit: true, canComment: true }],
] as const)('binds a Desktop cloud %s principal with its brain access', async (role, access) => {
  const endpoint = showDesktopCloudBrain();
  answerBrainAccess(endpoint, brainPrincipalFor(role, principal.id));
  expect((await fetchApiConfig()).status).toBe('ok');
  expect(getBrowserBrainAccess()).toEqual(access);
});

it('fails Desktop cloud bootstrap closed when the principal cannot be read', async () => {
  const endpoint = showDesktopCloudBrain();
  endpoint.answerCloud('brains.get', () => {
    throw new TypeError('offline');
  });
  expect(await fetchApiConfig()).toEqual({ status: 'error', code: 'network' });
  expect(getBrowserBrainPrincipal()).toBeNull();
});

it('logs which failure left a Desktop cloud brain server unreachable', async () => {
  const endpoint = showDesktopCloudBrain();
  endpoint.answerCloud('brains.server.get', () => {
    throw new TypeError('offline');
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());

  expect(await fetchApiConfig()).toEqual({ status: 'error', code: 'network' });
  expect(warn.mock.calls).toEqual([
    [expect.stringContaining('(transport network, TypeError: offline)')],
  ]);
  expect(warn.mock.calls[0]?.[0]).toContain('no saved configuration');
});

describe('readSharedApiConfig', () => {
  afterEach(() => {
    switchBrainScope(brainScopeFromPath('/'));
  });

  const brainId = 'b1058f9d-ef68-4ce4-88f1-02eab6d09ae4';
  const cloudWindow = {
    location: {
      pathname: `/projects/${brainId}/`,
      protocol: 'https:',
      origin: 'https://cloud.test',
    },
  };

  function stubAnswers(calls: string[], config: () => Promise<Response>): void {
    stubFetch(async (input) => {
      calls.push(readNameOf(input));
      return cloudAccessRead(input) ?? config();
    });
  }

  it('gives every caller of one brain the same answered read', async () => {
    const calls: string[] = [];
    openPage(cloudWindow);
    stubAnswers(calls, async () =>
      Response.json({
        projectId: brainId,
        collabUrl: 'wss://cloud.test/collab',
        singleFile: false,
      }),
    );
    const [first, second] = await Promise.all([readSharedApiConfig(), readSharedApiConfig()]);
    const later = await readSharedApiConfig();
    expect([first.status, second.status, later.status]).toEqual(['ok', 'ok', 'ok']);
    expect(calls).toEqual(['config', 'account', 'brain']);
  });

  it('hands its answer only to readers of the opening, and reads again after it', async () => {
    const calls: string[] = [];
    openPage(cloudWindow);
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    stubAnswers(calls, async () =>
      Response.json({
        projectId: brainId,
        collabUrl: 'wss://cloud.test/collab',
        singleFile: false,
      }),
    );
    expect((await readSharedApiConfig()).status).toBe('ok');
    vi.setSystemTime(Date.now() + 4_999);
    expect((await readSharedApiConfig()).status).toBe('ok');
    expect(calls.filter((call) => call === 'config')).toHaveLength(1);
    vi.setSystemTime(Date.now() + 2);
    expect((await readSharedApiConfig()).status).toBe('ok');
    expect(calls.filter((call) => call === 'config')).toHaveLength(2);
  });

  it('keeps no answer that names no collaboration address yet', async () => {
    const calls: string[] = [];
    openPage(cloudWindow);
    let collabUrl: string | null = null;
    stubAnswers(calls, async () => Response.json({ projectId: brainId, collabUrl }));
    const first = await readSharedApiConfig();
    expect(first.status === 'ok' ? first.config.collabUrl : 'not ok').toBeNull();
    collabUrl = 'wss://cloud.test/collab';
    const second = await readSharedApiConfig();
    expect(second.status === 'ok' ? second.config.collabUrl : 'not ok').toBe(collabUrl);
    expect(calls.filter((call) => call === 'config')).toHaveLength(2);
  });

  it('applies nothing from a read that was still out when the brain switched', async () => {
    const config = Promise.withResolvers<Response>();
    const otherBrainId = 'c2a7a3f4-1b2c-4d3e-8f90-123456789abc';
    openPage(cloudWindow);
    stubFetch(async (input) => cloudAccessRead(input) ?? config.promise);
    const read = readSharedApiConfig();
    openPage({
      location: {
        pathname: `/projects/${otherBrainId}/`,
        protocol: 'https:',
        origin: 'https://cloud.test',
      },
    });
    setBrowserBrainId(otherBrainId);
    config.resolve(Response.json({ projectId: brainId }));
    await expect(read).rejects.toMatchObject({ name: 'AbortError' });
    expect(resolveStorageNamespace()).not.toBe(brainId);
    expect(getBrowserBrainPrincipal()).toBeNull();
  });

  it('asks again after a read that failed, and after the brain switches', async () => {
    const calls: string[] = [];
    openPage(cloudWindow);
    let configStatus = 503;
    stubAnswers(calls, async () =>
      configStatus === 200
        ? Response.json({ projectId: brainId })
        : new Response(null, { status: 503 }),
    );
    expect(await readSharedApiConfig()).toEqual({ status: 'error', code: 503 });
    configStatus = 200;
    expect((await readSharedApiConfig()).status).toBe('ok');
    openPage(cloudWindow);
    expect((await readSharedApiConfig()).status).toBe('ok');
    expect(calls).toEqual(['config', 'config', 'account', 'brain', 'config', 'account', 'brain']);
  });
});

describe('authoritative desktop Cloud bootstrap without main custody', () => {
  it('refuses an authoritative endpoint account mismatch before reading a Cloud principal', async () => {
    const endpoint = showDesktopCloudBrain();
    endpoint.answerCloud('brains.server.get', () => {
      const refused = publicApiErrorEnvelope('CONFLICT', 'The account changed.', undefined, {
        reason: 'principal_mismatch',
      });
      return new Response(refused.body, { status: refused.status, headers: refused.headers });
    });
    expect(await fetchApiConfig()).toEqual({ status: 'error', code: 409 });
    expect(endpoint.requests.map((request) => `${request.method} ${request.url.pathname}`)).toEqual(
      [`GET /v1/brains/${DESKTOP_BRAIN_ID}/server`],
    );
    expect(getBrowserBrainPrincipal()).toBeNull();
  });

  it('aborts an authoritative endpoint read without releasing an old bootstrap', async () => {
    const held = Promise.withResolvers<BrainServer>();
    const requested = Promise.withResolvers<void>();
    const endpoint = showDesktopCloudBrain();
    endpoint.answerCloud('brains.server.get', () => {
      requested.resolve();
      return held.promise;
    });
    onTestFinished(() => held.resolve(SERVED_BRAIN));
    const controller = new AbortController();
    const reading = fetchApiConfig(controller.signal);
    try {
      await requested.promise;
      controller.abort();
      await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
      expect(getBrowserBrainPrincipal()).toBeNull();
      expect(endpoint.requests).toHaveLength(1);
    } finally {
      held.resolve(SERVED_BRAIN);
      await reading.catch(() => undefined);
    }
  });

  it('does not release an old brain bootstrap after the shown scope changes during its server read', async () => {
    const held = Promise.withResolvers<BrainServer>();
    const requested = Promise.withResolvers<void>();
    const endpoint = showDesktopCloudBrain();
    endpoint.answerCloud('brains.server.get', () => {
      requested.resolve();
      return held.promise;
    });
    const reading = fetchApiConfig();
    try {
      await requested.promise;
      switchBrainScope({ brainPath: null });
      held.resolve(SERVED_BRAIN);
      await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
      expect(getBrowserBrainPrincipal()).toBeNull();
      expect(endpoint.requests).toHaveLength(1);
    } finally {
      held.resolve(SERVED_BRAIN);
      await reading.catch(() => undefined);
    }
  });
});

it('does not bind a principal that lands after the shown desktop brain changed', async () => {
  const answer = brainAnswerFor(DESKTOP_BRAIN_ID, brainPrincipalFor('editor', principal.id));
  const held = Promise.withResolvers<typeof answer>();
  const requested = Promise.withResolvers<void>();
  const endpoint = showDesktopCloudBrain();
  endpoint.answerCloud('brains.get', () => {
    requested.resolve();
    return held.promise;
  });
  const reading = fetchApiConfig();
  try {
    await requested.promise;
    switchBrainScope({ brainPath: null });
    held.resolve(answer);
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
    expect(getBrowserBrainPrincipal()).toBeNull();
    expect(endpoint.requests).toHaveLength(3);
  } finally {
    held.resolve(answer);
    await reading.catch(() => undefined);
  }
});

it('keeps the authoritative pending brain presented while releasing only its admitted bootstrap', async () => {
  const endpoint = showDesktopCloudBrain();
  presentPendingBrain(DESKTOP_BRAIN_ID);
  presentBrainBootstrap(DESKTOP_BRAIN_ID, {
    kind: 'pending',
    projectId: DESKTOP_BRAIN_ID,
    workspaceId: 'workspace-1',
    projectName: 'Pending native brain',
    principal: brainPrincipalFor('editor', principal.id),
  });
  try {
    expect(getBrowserBrainPrincipal()).toBeNull();
    expect((await fetchApiConfig()).status).toBe('ok');
    expect(getBrowserBrainPrincipal()?.id).toBe(principal.id);
    expect(presentedPendingBrain()).toBe(DESKTOP_BRAIN_ID);
    await expect(connectBrainApi('full')).rejects.toMatchObject({ reason: 'brain-setting-up' });
    expect(endpoint.requests).toEqual([]);
  } finally {
    switchBrainScope({ brainPath: null });
  }
});

it('a brain opened after leaving one that was being set up gets its own configuration and person', async () => {
  showDesktopCloudBrain();
  presentBrainBootstrap(DESKTOP_BRAIN_ID, {
    kind: 'pending',
    projectId: DESKTOP_BRAIN_ID,
    workspaceId: 'workspace-1',
    projectName: 'Pending native brain',
    principal: brainPrincipalFor('editor', principal.id),
  });
  expect((await fetchApiConfig()).status).toBe('ok');
  expect(getBrowserBrainName()).toBe('Pending native brain');

  switchBrainScope({ brainPath: null });
  stubFetch(async () =>
    Response.json({
      projectId: 'b2058f9d-ef68-4ce4-88f1-02eab6d09ae4',
      projectName: 'Notes on this computer',
      localIdentity: { ...LOCAL_IDENTITY, id: 'person-here' },
    }),
  );

  expect((await fetchApiConfig()).status).toBe('ok');
  expect(getBrowserBrainName()).toBe('Notes on this computer');
  expect(getBrowserBrainPrincipal()?.id).toBe('person-here');
});
