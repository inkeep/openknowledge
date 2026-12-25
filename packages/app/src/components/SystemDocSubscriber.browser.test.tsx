import { type HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { DerivedViewChannelSchema } from '@inkeep/openknowledge-core';
import { CC1_CONTRACT_VERSION } from '@inkeep/openknowledge-core/constants/cc1';
import type { FolderSync } from '@inkeep/openknowledge-core/schemas/cc1';
import { QueryObserver } from '@tanstack/react-query';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { bindPendingBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { BRAIN_OPEN, getBrainOpenState, setBrainOpenState } from '@/lib/brain-open-store';
import { CollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { CollaborationSession } from '@/lib/collaboration-session';
import { queryClient, readFailedAgain } from '@/lib/data/query-client';
import { subscribeToDocumentsChanged } from '@/lib/documents-events';
import { getFolderSync, setFolderSync } from '@/lib/folder-sync-store';
import { pollWhileActive } from '@/lib/page-polling';
import { BRAIN_CHANGES, createFreshness, stampFetch } from '@/lib/return-refresh';

function bindAccount() {
  setBrowserBrainId('p1');
  expect(
    bindPendingBrainPrincipal({
      id: 'account-a',
      display_name: 'A',
      display_email: '',
      displayName: 'A',
      displayEmail: '',
      source: 'authenticated',
      createdAt: '2026-11-24T00:00:00.000Z',
    }),
  ).toBe(true);
}
let restoreSession: (() => void) | null = null;
let providerConfig: {
  token?: string;
  onAuthenticationFailed?: (event: { reason: string }) => void;
  onStateless?: (event: { payload: string }) => void;
} | null = null;
const reportAccountChanged = vi.fn();
let collaborationSession: CollaborationSession;
let provider: HocuspocusProvider | null = null;
const emittedChannels: string[][] = [];
const setSystemProvider = vi.fn();
const updateServerInstanceId = vi.fn();
const refreshServerInfo = vi.fn(async () => {});
const recheckBrainAccess = vi.fn(async () => {});

vi.doMock('@/lib/brain-admission', () => ({ recheckBrainAccess }));

vi.doMock('@/lib/brain-session-ended', () => ({
  reportBrainAccountChanged: reportAccountChanged,
  registerBrainSessionRestore: (callback: () => void) => {
    restoreSession = callback;
    return () => {
      restoreSession = null;
    };
  },
}));

vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    collabUrl: 'ws://localhost:1/collab',
    collaborationSession,
    setSystemProvider,
    updateServerInstanceId,
    observeDiskAck: () => {},
    refreshServerInfo,
  }),
}));

const { SystemDocSubscriber } = await import('./SystemDocSubscriber');

beforeEach(() => {
  onTestFinished(subscribeToDocumentsChanged((channels) => emittedChannels.push([...channels])));
  vi.spyOn(HocuspocusProviderWebsocket.prototype, 'connect').mockResolvedValue(undefined);
  collaborationSession = new CollaborationSession(
    'ws://localhost:1/collab',
    new CollaborationLifecycle(),
  );
  const createProvider = collaborationSession.createProvider.bind(collaborationSession);
  vi.spyOn(collaborationSession, 'createProvider').mockImplementation((configuration) => {
    providerConfig = configuration as NonNullable<typeof providerConfig>;
    provider = createProvider(configuration);
    return provider;
  });
});

afterEach(() => {
  cleanup();
  collaborationSession.dispose();
  vi.restoreAllMocks();
  emittedChannels.length = 0;
  provider = null;
  setSystemProvider.mockClear();
  setBrowserBrainId(null);
  providerConfig = null;
  reportAccountChanged.mockClear();
  updateServerInstanceId.mockClear();
  refreshServerInfo.mockClear();
  recheckBrainAccess.mockClear();
  setBrainOpenState(BRAIN_OPEN);
  setFolderSync(undefined);
});

const send = (payload: object) =>
  act(() =>
    providerConfig?.onStateless?.({
      payload: JSON.stringify({ v: CC1_CONTRACT_VERSION, ...payload }),
    }),
  );

function setSynced(synced: boolean) {
  act(() => {
    if (!provider) throw new Error('system provider missing');
    provider.synced = synced;
  });
}

test('every system sync refreshes every derived view', () => {
  render(<SystemDocSubscriber />);
  setSynced(true);
  setSynced(false);
  setSynced(true);

  const everyChannel = [...DerivedViewChannelSchema.options];
  expect(emittedChannels).toEqual([everyChannel, everyChannel]);
});

test('a local window with no signed-in account still names its connection type', () => {
  render(<SystemDocSubscriber />);
  const token = JSON.parse(providerConfig?.token ?? '{}');
  expect(token.clientConnectionType).toBe('browser');
  expect(token).not.toHaveProperty('principalId');
});

function loseLiveConnection(): () => void {
  const address = window.location.href;
  window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
  onTestFinished(() => {
    queryClient.clear();
    window.history.replaceState(null, '', address);
  });
  render(<SystemDocSubscriber />);
  const connection = provider ?? expect.unreachable('system provider missing');
  act(() => {
    connection.synced = true;
    connection.synced = false;
  });
  return () =>
    act(() => {
      connection.synced = true;
    });
}

test('a panel that lost its answer to an outage asks again as soon as the live connection is back', async () => {
  const headings = vi
    .fn(async () => 'headings')
    .mockRejectedValueOnce(new TypeError('Failed to fetch'));
  const reconnect = loseLiveConnection();
  const panel = new QueryObserver(queryClient, {
    queryKey: ['headings'],
    queryFn: headings,
    retry: false,
    refetchInterval: readFailedAgain,
  });
  onTestFinished(panel.subscribe(() => {}));
  await vi.waitFor(() => expect(panel.getCurrentResult().isError).toBe(true));

  reconnect();

  await vi.waitFor(() => expect(panel.getCurrentResult().data).toBe('headings'));
});

test('a reconnect asks once for links that lost their answer, and leaves a refused lookup to its own wait', async () => {
  const links = vi
    .fn(async () => 'links now')
    .mockRejectedValueOnce(new TypeError('Failed to fetch'));
  const lookup = vi.fn(async () => {
    throw new Error('Too many requests');
  });
  const reconnect = loseLiveConnection();
  queryClient.setQueryData(['links'], 'links before', { updatedAt: 1 });
  const linksPanel = new QueryObserver(queryClient, {
    queryKey: ['links'],
    queryFn: links,
    retry: false,
    refetchInterval: readFailedAgain,
    meta: { channels: ['backlinks'] },
  });
  const inbox = new QueryObserver(queryClient, {
    queryKey: ['lookup'],
    queryFn: lookup,
    retry: false,
    refetchInterval: pollWhileActive(30_000),
  });
  onTestFinished(linksPanel.subscribe(() => {}));
  onTestFinished(inbox.subscribe(() => {}));
  await vi.waitFor(() => {
    expect(linksPanel.getCurrentResult().isError).toBe(true);
    expect(inbox.getCurrentResult().isError).toBe(true);
  });

  reconnect();

  await vi.waitFor(() => expect(linksPanel.getCurrentResult().data).toBe('links now'));
  expect(links).toHaveBeenCalledTimes(2);
  expect(lookup).toHaveBeenCalledTimes(1);
});

test('cloud system channel binds the account without an ephemeral server claim', () => {
  bindAccount();
  render(<SystemDocSubscriber />);
  const token = JSON.parse(providerConfig?.token ?? '{}');
  expect(token.principalId).toBe('account-a');
  expect(token).not.toHaveProperty('expectedServerInstanceId');
  expect(token).not.toHaveProperty('expectedDocLineageEpoch');
});

test('system channel resumes the original identity without detaching a sibling subscription', async () => {
  bindAccount();
  const siblingDocument = new Y.Doc();
  const sibling = collaborationSession.createProvider({
    name: 'Sibling.md',
    document: siblingDocument,
  });
  try {
    render(<SystemDocSubscriber />);
    await act(async () => {});
    const systemProvider = provider;
    if (!systemProvider) throw new Error('system provider missing');
    expect(systemProvider.isAttached).toBe(true);
    expect(sibling.isAttached).toBe(true);
    const attach = vi.spyOn(collaborationSession, 'attach');
    const detach = vi.spyOn(collaborationSession, 'detach');

    act(() => providerConfig?.onAuthenticationFailed?.({ reason: 'principal_mismatch' }));

    expect(detach).toHaveBeenCalledExactlyOnceWith(systemProvider);
    expect(systemProvider.isAttached).toBe(false);
    expect(sibling.isAttached).toBe(true);
    expect(reportAccountChanged).toHaveBeenCalledOnce();
    act(() => restoreSession?.());
    act(() => restoreSession?.());
    expect(attach).toHaveBeenCalledExactlyOnceWith(systemProvider);
    expect(systemProvider.isAttached).toBe(true);
    expect(sibling.isAttached).toBe(true);
    expect(JSON.parse(providerConfig?.token ?? '{}').principalId).toBe('account-a');
  } finally {
    sibling.destroy();
    siblingDocument.destroy();
  }
});

test('a burst of server change signals refreshes derived views once per interval, not once per signal', async () => {
  const { DERIVED_VIEW_SIGNAL_INTERVAL_MS } = await import('@/lib/derived-view-signal-throttle');
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    render(<SystemDocSubscriber />);
    for (let seq = 1; seq <= 20; seq += 1) {
      send({ ch: 'files', seq });
      send({ ch: 'comments', seq });
      act(() => vi.advanceTimersByTime(100));
    }
    act(() => {
      vi.advanceTimersByTime(DERIVED_VIEW_SIGNAL_INTERVAL_MS);
    });

    const files = emittedChannels.filter((channels) => channels.includes('files'));
    const comments = emittedChannels.filter((channels) => channels.includes('comments'));
    expect(files).toHaveLength(2);
    expect(comments).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

test('an agent reply raises a desktop banner only while the window is unfocused', () => {
  const show = vi.fn(async () => {});
  vi.stubGlobal('okDesktop', { notifications: { show, withdraw: async () => {} } });
  const hasFocus = vi.spyOn(document, 'hasFocus');
  try {
    render(<SystemDocSubscriber />);
    const reply = (seq: number) =>
      send({
        ch: 'agent-reply',
        seq,
        threadId: 'thread-7',
        title: 'q3',
        agentName: "Sam's agent",
      });

    hasFocus.mockReturnValue(true);
    reply(1);
    hasFocus.mockReturnValue(false);
    reply(2);

    expect(show.mock.calls).toEqual([
      [
        {
          subject: 'agent-reply:thread-7',
          content: {
            kind: 'agent-reply',
            agentName: "Sam's agent",
            title: 'q3',
            thread: 'thread-7',
          },
        },
      ],
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('brain access is rechecked if stale on the first sync, at once on a resync, and on an authorization broadcast only', () => {
  render(<SystemDocSubscriber />);
  setSynced(true);
  expect(recheckBrainAccess.mock.calls).toEqual([['passive']]);
  setSynced(false);
  setSynced(true);
  send({ ch: 'files', seq: 1 });
  expect(recheckBrainAccess.mock.calls).toEqual([['passive'], ['immediate']]);
  send({ ch: 'project-authorization', seq: 1 });
  expect(recheckBrainAccess.mock.calls).toEqual([
    ['passive'],
    ['immediate'],
    ['authorization-changed'],
  ]);
});

const CHECKING = { phase: 'checking', done: 3, total: 10 } as const;
const serverInfo = (fields: object = {}) =>
  send({ ch: 'server-info', seq: 0, serverInstanceId: 'instance-1', ...fields });
const brainOpen = (phase: object) => send({ ch: 'project-open', seq: 1, ...phase });

test('the opening phase from server-info and brain-open messages reaches the store', () => {
  render(<SystemDocSubscriber />);

  serverInfo({ projectOpen: CHECKING });
  expect(getBrainOpenState()).toEqual(CHECKING);
  brainOpen({ phase: 'checking', done: 9, total: 10 });
  expect(getBrainOpenState()).toEqual({ phase: 'checking', done: 9, total: 10 });
  brainOpen({ phase: 'open' });
  expect(getBrainOpenState()).toBe(BRAIN_OPEN);

  serverInfo({ projectOpen: CHECKING });
  serverInfo();
  expect(getBrainOpenState()).toBe(BRAIN_OPEN);
});

test('a phase the app cannot read leaves the brain editable and is reported, on either message', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  render(<SystemDocSubscriber />);

  serverInfo({ projectOpen: CHECKING });
  brainOpen({ phase: 'later' });
  expect(getBrainOpenState()).toBe(BRAIN_OPEN);
  serverInfo({ projectOpen: CHECKING });
  serverInfo({ projectOpen: { phase: 'later' } });
  expect(getBrainOpenState()).toBe(BRAIN_OPEN);

  expect(warn).toHaveBeenCalledTimes(2);
});

test('a pause and a switch reach the folder sync store without a reload or an editor recycle', () => {
  const paused: FolderSync = {
    kind: 'paused',
    repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
    pauses: [{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
    action: 'switch',
  };
  const switched: FolderSync = {
    kind: 'syncing',
    repositories: [{ path: '', lockedBranch: 'feature', checkedOutBranch: 'feature' }],
  };
  const address = window.location.href;
  render(<SystemDocSubscriber />);

  serverInfo({ currentBranch: 'main', folderSync: paused });
  expect(getFolderSync()).toEqual(paused);
  serverInfo({ currentBranch: 'feature', folderSync: switched });
  expect(getFolderSync()).toEqual(switched);

  expect(updateServerInstanceId.mock.calls).toEqual([['instance-1'], ['instance-1']]);
  expect(refreshServerInfo).not.toHaveBeenCalled();
  expect(window.location.href).toBe(address);
});

const fetchedNow = () => createFreshness(BRAIN_CHANGES, stampFetch());

function disconnect() {
  act(() => {
    if (!provider) throw new Error('system provider missing');
    provider.onClose();
    provider.forwardDisconnect({ event: new CloseEvent('close', { code: 1006 }) });
  });
}

test('views count as current only while the system channel stays synced since they loaded', () => {
  const { unmount } = render(<SystemDocSubscriber />);
  expect(stampFetch().connection).toBeNull();

  setSynced(true);
  expect(stampFetch().connection).not.toBeNull();
  const firstConnection = fetchedNow();
  expect(firstConnection.isDue()).toBe(false);

  disconnect();
  expect(stampFetch().connection).toBeNull();
  expect(firstConnection.isDue()).toBe(false);

  setSynced(true);
  expect(firstConnection.isDue()).toBe(true);
  expect(fetchedNow().isDue()).toBe(false);

  unmount();
  expect(stampFetch().connection).toBeNull();
  expect(firstConnection.isDue()).toBe(true);
});

test('a refetch started by the resync is already current for the new connection', () => {
  render(<SystemDocSubscriber />);
  const loadedAtResync: ReturnType<typeof fetchedNow>[] = [];
  onTestFinished(subscribeToDocumentsChanged(() => loadedAtResync.push(fetchedNow())));

  setSynced(true);
  disconnect();
  setSynced(true);

  expect(loadedAtResync.map((freshness) => freshness.isDue())).toEqual([true, false]);
});
