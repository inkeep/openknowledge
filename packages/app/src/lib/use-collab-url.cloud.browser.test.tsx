import {
  type CloudBrainId,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type { BrainServer } from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import type { ProviderPool } from '@/editor/provider-pool';
import { queryClient } from '@/lib/data/query-client';
import {
  __resetServerCapabilitiesStoreForTests,
  getAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { refreshServerInfo, startServerInfoRefresh } from '@/lib/server-info-refresh';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { BRAIN_SERVER_STATUS } from '@/test-utils/brain-server-reads.test-helper';
import { commentsAvailable, setCommentsAvailable } from '../comments/provider';
import { isAppUpdateRequired, resetAppUpdateRequiredForTests } from './app-update-required';
import { getBrowserBrainPrincipal, setBrowserBrainId } from './brain-capabilities';
import {
  accountAnswerFor,
  brainAnswerFor,
  brainPrincipalFor,
} from './brain-role-principal.test-helper';
import { enterBrain, switchBrainScope } from './brain-scope';
import { createDesktopClients } from './data/clients/desktop-clients';
import { installClients } from './data/clients/installed-clients';
import { createLocalEndpointStandIn } from './data/clients/local-endpoint-stand-in.test-helper';
import { setBrainRuntime } from './runtime-profile';
import { useCollabUrl } from './use-collab-url';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const CLOUD_SERVER = issued(parseCloudServer('https://cloud.example'));
const CLOUD_BRAIN = issued(parseCloudBrainId('b1058f9d-ef68-4ce4-88f1-02eab6d09ae4'));
const OTHER_CLOUD_BRAIN = issued(parseCloudBrainId('5d0c7a9e-3f42-4b1e-9a6d-2c8e1f7b4a30'));
const LOCAL_BRAIN = issued(parseDeviceBrainId('75e978c7-33c9-4ec9-836d-4f890f4c12dd'));
const OTHER_LOCAL_BRAIN = issued(parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));
const LOCAL_SERVER = 'http://127.0.0.1:65322';
const OTHER_LOCAL_SERVER = 'http://127.0.0.1:65323';
const principal = brainPrincipalFor('editor', 'account-a');

function collabUrlOf(brainId: CloudBrainId): string {
  return `wss://cloud.example/brains/${brainId}/collab`;
}

function brainServer(serves: Partial<BrainServer['serves']> = {}): BrainServer {
  return {
    serverInstanceId: 'server-instance',
    runtimeVersion: '0.0.0-unknown',
    protocolVersion: 1,
    serves: {
      history: false,
      comments: false,
      search: false,
      uploads: false,
      trash: false,
      deleteUndo: false,
      linkGraph: false,
      agentThreads: false,
      skillMoves: false,
      ...serves,
    },
    uploadLimits: null,
    trashRetentionDays: null,
    collaborationKeepAlive: null,
    editorOpenByteLimit: null,
  };
}

function refused(code: 'SERVICE_UNAVAILABLE' | 'UNAUTHORIZED'): Response {
  const { body, status, headers } = publicApiErrorEnvelope(code, 'refused');
  return new Response(body, { status, headers });
}

function desktopWindow(
  answerLocalServer: (url: URL) => Response | Promise<Response> = () =>
    new Response(null, { status: 404 }),
) {
  Object.defineProperty(window, 'okDesktop', {
    value: { config: {}, shellWindow: {} },
    configurable: true,
  });
  const endpoint = createLocalEndpointStandIn();
  const localRequests: URL[] = [];
  installClients(
    createDesktopClients({
      cloudServer: CLOUD_SERVER,
      ...endpoint.inputs,
      fetch: async (url, init) => {
        const target = new URL(url);
        if (target.protocol !== 'http:') return endpoint.inputs.fetch(url, init);
        localRequests.push(target);
        return answerLocalServer(target);
      },
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  endpoint.answerLocal('cloudRelease.get', () => ({ kind: 'current' }));
  endpoint.answerCloud('me.get', () => accountAnswerFor(principal));
  endpoint.answerCloud('brains.server.get', () => brainServer());
  endpoint.answerCloud('brains.get', ({ url }) =>
    brainAnswerFor(new URL(url).pathname.split('/')[3] ?? '', principal),
  );
  return { endpoint, localRequests };
}

function showCloudBrain(brainId = CLOUD_BRAIN): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: CLOUD_SERVER, accountId: 'account-a' },
      workspaceId: 'workspace',
      brainId,
    },
    name: 'Cloud brain',
  });
}

function showLocalBrain(server = LOCAL_SERVER, brainId = LOCAL_BRAIN): void {
  enterListedBrain({
    brain: { host: 'device', brainId },
    server,
    name: 'testing',
    folder: '/tmp/testing',
  });
  setBrainRuntime(true);
}

function renderCollabUrl() {
  const committed: Pick<ReturnType<typeof useCollabUrl>, 'collabUrl' | 'lastError'>[] = [];
  const { result } = renderHook(() => {
    const state = useCollabUrl();
    useLayoutEffect(() => {
      committed.push({ collabUrl: state.collabUrl, lastError: state.lastError });
    });
    return state;
  });
  const comeOnlineAndRead = async (code: number | 'network') => {
    const before = committed.length;
    act(() => window.dispatchEvent(new Event('online')));
    await waitFor(() => expect(result.current.lastError).toEqual({ kind: 'error', code }));
    return new Set(committed.slice(before).map(({ collabUrl }) => collabUrl));
  };
  return { result, comeOnlineAndRead };
}

beforeAll(async () => {
  await import('@inkeep/openknowledge-core/public-api');
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  __resetServerCapabilitiesStoreForTests();
  Object.defineProperty(window, 'okDesktop', { value: undefined, configurable: true });
  vi.restoreAllMocks();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  setCommentsAvailable(false);
  setBrainRuntime(false);
  resetAppUpdateRequiredForTests();
  localStorage.clear();
});

test('Desktop cloud does not expose a pool URL until authenticated principal binding completes', async () => {
  const { endpoint } = desktopWindow();
  const answer = Promise.withResolvers<ReturnType<typeof brainAnswerFor>>();
  let principalReads = 0;
  endpoint.answerCloud('brains.get', () => {
    principalReads += 1;
    return answer.promise;
  });
  showCloudBrain();
  const { result } = renderCollabUrl();
  expect(result.current.collabUrl).toBeNull();
  await waitFor(() => expect(principalReads).toBe(1));
  expect(result.current.collabUrl).toBeNull();
  await act(async () => answer.resolve(brainAnswerFor(CLOUD_BRAIN, principal)));
  await waitFor(() => expect(result.current.collabUrl).toBe(collabUrlOf(CLOUD_BRAIN)));
  expect(getBrowserBrainPrincipal()?.id).toBe('account-a');
});

test('Desktop cloud principal failure holds collaboration closed and coming online binds the account', async () => {
  const { endpoint } = desktopWindow();
  let offline = true;
  endpoint.answerCloud('brains.get', () => {
    if (offline) throw new TypeError('offline');
    return brainAnswerFor(CLOUD_BRAIN, principal);
  });
  showCloudBrain();
  const { result } = renderCollabUrl();
  await waitFor(() => expect(result.current.lastError).toEqual({ kind: 'error', code: 'network' }));
  expect(result.current.collabUrl).toBeNull();
  expect(getBrowserBrainPrincipal()).toBeNull();
  offline = false;
  act(() => window.dispatchEvent(new Event('online')));
  await waitFor(() => expect(result.current.collabUrl).toBe(collabUrlOf(CLOUD_BRAIN)));
  expect(getBrowserBrainPrincipal()?.id).toBe('account-a');
});

test('Desktop cloud rejected as signed out reconnects as soon as the brain is signed back in', async () => {
  const { endpoint } = desktopWindow();
  let signedIn = false;
  endpoint.answerCloud('brains.server.get', () =>
    signedIn ? brainServer() : refused('UNAUTHORIZED'),
  );
  showCloudBrain();
  const { result } = renderCollabUrl();
  await waitFor(() => expect(result.current.lastError).toEqual({ kind: 'error', code: 401 }));
  expect(result.current.collabUrl).toBeNull();
  await expect.poll(() => endpoint.connections.map(({ state }) => state)).toContain('open');

  signedIn = true;
  act(() => endpoint.sendEvent('account'));
  await waitFor(() => expect(result.current.collabUrl).toBe(collabUrlOf(CLOUD_BRAIN)), {
    timeout: 1000,
  });
});

test('Desktop cloud back online keeps its live address through a reread that fails, drops it at a 401, and does not take it back when the next one fails', async () => {
  const { endpoint } = desktopWindow();
  showCloudBrain();
  const { result, comeOnlineAndRead } = renderCollabUrl();
  const live = collabUrlOf(CLOUD_BRAIN);
  await waitFor(() => expect(result.current.collabUrl).toBe(live));

  endpoint.answerCloud('brains.server.get', () => refused('SERVICE_UNAVAILABLE'));
  expect(await comeOnlineAndRead(503)).toEqual(new Set([live]));

  endpoint.answerCloud('brains.server.get', () => refused('UNAUTHORIZED'));
  await comeOnlineAndRead(401);
  expect(result.current).toMatchObject({ collabUrl: null, terminal: false });

  endpoint.answerCloud('brains.server.get', () => refused('SERVICE_UNAVAILABLE'));
  expect(await comeOnlineAndRead(503)).toEqual(new Set([null]));
});

test('Desktop cloud switching to a brain whose read fails does not collaborate at the first brain’s address', async () => {
  const { endpoint } = desktopWindow();
  showCloudBrain();
  const { result } = renderCollabUrl();
  await waitFor(() => expect(result.current.collabUrl).toBe(collabUrlOf(CLOUD_BRAIN)));

  endpoint.answerCloud('brains.server.get', () => refused('SERVICE_UNAVAILABLE'));
  act(() => {
    switchBrainScope({ brainPath: null });
    showCloudBrain(OTHER_CLOUD_BRAIN);
  });
  await waitFor(() => expect(result.current.lastError).toEqual({ kind: 'error', code: 503 }));
  expect(result.current.collabUrl).toBeNull();
});

test('Desktop cloud below its cloud release floor requires the update and still acquires its live URL for its read-only pages', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { endpoint } = desktopWindow();
  endpoint.answerLocal('cloudRelease.get', () => ({
    kind: 'outdated',
    appVersion: '0.84.1-cloud.1861',
    minAppVersion: '0.85.0',
  }));
  showCloudBrain();
  const { result } = renderCollabUrl();
  await waitFor(() => expect(isAppUpdateRequired()).toBe(true));
  await waitFor(() => expect(result.current.collabUrl).toBe(collabUrlOf(CLOUD_BRAIN)));
});

test('Desktop local collaborates with its own server at once, and turns on the comments that server reports without reading a configuration', async () => {
  const { localRequests } = desktopWindow(() => Response.json(brainServer({ comments: true })));
  showLocalBrain();
  const { result } = renderCollabUrl();
  expect(result.current.collabUrl).toBe('ws://127.0.0.1:65322/collab');
  await waitFor(() => expect(commentsAvailable()).toBe(true));
  expect(localRequests.map(({ href }) => href)).toEqual([
    `${LOCAL_SERVER}/v1/brains/${LOCAL_BRAIN}/server`,
  ]);
});

test('Desktop local window switching to another brain starts from no comments until that server answers', async () => {
  const second = Promise.withResolvers<Response>();
  desktopWindow(({ origin }) =>
    origin === OTHER_LOCAL_SERVER ? second.promise : Response.json(brainServer({ comments: true })),
  );
  showLocalBrain();
  renderCollabUrl();
  await waitFor(() => expect(commentsAvailable()).toBe(true));
  act(() => {
    switchBrainScope({ brainPath: null });
    showLocalBrain(OTHER_LOCAL_SERVER, OTHER_LOCAL_BRAIN);
  });
  expect(commentsAvailable()).toBe(false);
  second.resolve(Response.json(brainServer({ comments: true })));
  await waitFor(() => expect(commentsAvailable()).toBe(true));
});

const pool = {
  setExpectedServerInstanceId: () => {},
  setRecoveryDocumentCreation: () => {},
  observeDiskAckBatch: () => {},
} as unknown as ProviderPool;

test('opening a Cloud brain on the desktop asks its server about itself once', async () => {
  const { endpoint } = desktopWindow();
  endpoint.answerCloud('brains.server.get', () => brainServer({ search: true }));
  showCloudBrain();
  const { result } = renderCollabUrl();
  await waitFor(() => expect(result.current.collabUrl).toBe(collabUrlOf(CLOUD_BRAIN)));

  onTestFinished(startServerInfoRefresh(pool));

  await waitFor(() => expect(getAdvertisedServerCapabilities()?.search).toEqual({ query: true }));
  expect(endpoint.requests.filter(({ url }) => url.pathname.endsWith('/server'))).toHaveLength(1);
});

test('opening a brain on this computer asks its server about itself once, and again after a reconnect', async () => {
  let answers = 0;
  const { localRequests } = desktopWindow((url) => {
    if (!url.pathname.endsWith('/server')) return Response.json(BRAIN_SERVER_STATUS);
    answers += 1;
    return Response.json(brainServer({ comments: true, search: answers > 1 }));
  });
  const factsAsked = () => localRequests.filter(({ pathname }) => pathname.endsWith('/server'));
  showLocalBrain();
  renderCollabUrl();

  onTestFinished(startServerInfoRefresh(pool));

  await waitFor(() => expect(commentsAvailable()).toBe(true));
  await waitFor(() => expect(getAdvertisedServerCapabilities()?.search).toEqual({ query: false }));
  expect(factsAsked()).toHaveLength(1);

  await refreshServerInfo(pool);

  expect(getAdvertisedServerCapabilities()?.search).toEqual({ query: true });
  expect(factsAsked()).toHaveLength(2);
});
