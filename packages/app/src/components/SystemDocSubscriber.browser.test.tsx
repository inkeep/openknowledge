import type { HocuspocusProvider } from '@hocuspocus/provider';
import { DerivedViewChannelSchema } from '@inkeep/openknowledge-core';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';
import { CC1_CONTRACT_VERSION } from '@inkeep/openknowledge-core/constants/cc1';
import type { FolderSync } from '@inkeep/openknowledge-core/schemas/cc1';
import { QueryObserver } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { bindPendingBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { BRAIN_OPEN, getBrainOpenState, setBrainOpenState } from '@/lib/brain-open-store';
import { CollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { CollaborationSession } from '@/lib/collaboration-session';
import { queryClient, readFailedAgain } from '@/lib/data/query-client';
import { DERIVED_VIEW_SIGNAL_INTERVAL_MS } from '@/lib/derived-view-signal-throttle';
import { subscribeToDocumentsChanged } from '@/lib/documents-events';
import { getFolderSync, setFolderSync, startFolderSyncRead } from '@/lib/folder-sync-store';
import type { CollaborationProviderConfiguration } from '@/lib/managed-collaboration-provider';
import { pollWhileActive } from '@/lib/page-polling';
import { BRAIN_CHANGES, createFreshness, stampFetch } from '@/lib/return-refresh';
import { advanceTime, makeTimeSkippable } from '../../tests/foundation/controlled-time.test-helper';
import { SystemDocSubscriber } from './SystemDocSubscriber';

const COLLAB_URL = 'ws://localhost:1/collab';

const page = vi.hoisted(() => ({
  collaborationSession: null as CollaborationSession | null,
  recheckBrainAccess: vi.fn(async () => {}),
  refreshServerInfo: vi.fn(async () => {}),
  reportAccountChanged: vi.fn(),
  updateServerInstanceId: vi.fn(),
  restoreSession: () => {},
}));

vi.mock('@/lib/brain-admission', () => ({ recheckBrainAccess: page.recheckBrainAccess }));
vi.mock('@/lib/brain-session-ended', () => ({
  reportBrainAccountChanged: page.reportAccountChanged,
  registerBrainSessionRestore: (restore: () => void) => {
    page.restoreSession = restore;
    return () => {};
  },
}));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    collabUrl: 'ws://localhost:1/collab',
    collaborationSession: page.collaborationSession,
    setSystemProvider: () => {},
    updateServerInstanceId: page.updateServerInstanceId,
    observeDiskAck: () => {},
    refreshServerInfo: page.refreshServerInfo,
  }),
}));

let session: CollaborationSession;

beforeEach(() => {
  session = new CollaborationSession(COLLAB_URL, new CollaborationLifecycle());
  vi.spyOn(session.websocket, 'connect').mockResolvedValue(undefined);
  page.collaborationSession = session;
});

afterEach(() => {
  session.dispose();
  page.collaborationSession = null;
  setBrowserBrainId(null);
  setBrainOpenState(BRAIN_OPEN);
  setFolderSync(undefined);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function signIn(): void {
  setBrowserBrainId('p1');
  bindPendingBrainPrincipal({
    id: 'account-a',
    display_name: 'A',
    display_email: '',
    displayName: 'A',
    displayEmail: '',
    source: 'authenticated',
    createdAt: '2026-11-24T00:00:00.000Z',
  });
}

function openSystemChannel() {
  let opened:
    | { configuration: CollaborationProviderConfiguration; provider: HocuspocusProvider }
    | undefined;
  const createProvider = session.createProvider.bind(session);
  const spy = vi.spyOn(session, 'createProvider').mockImplementation((configuration) => {
    const provider = createProvider(configuration);
    opened = { configuration, provider };
    return provider;
  });
  const { unmount } = render(<SystemDocSubscriber />);
  spy.mockRestore();
  if (opened === undefined) throw new Error('the system channel was not opened');
  const { configuration, provider } = opened;
  if (typeof configuration.token !== 'string') throw new Error('the channel sent no token');
  const token: unknown = JSON.parse(configuration.token);
  return {
    provider,
    token,
    close: unmount,
    refuse: (reason: string) => act(() => configuration.onAuthenticationFailed?.({ reason })),
    sync: () =>
      act(() => {
        provider.synced = true;
      }),
    drop: () =>
      act(() => {
        provider.onClose();
        provider.forwardDisconnect({ event: new CloseEvent('close', { code: 1006 }) });
      }),
    receive: (message: { readonly ch: string } & Record<string, unknown>) =>
      act(() =>
        configuration.onStateless?.({
          payload: JSON.stringify({ v: CC1_CONTRACT_VERSION, seq: 1, ...message }),
        }),
      ),
  };
}

function refreshedViews(): string[][] {
  const refreshed: string[][] = [];
  onTestFinished(subscribeToDocumentsChanged((channels) => refreshed.push([...channels])));
  return refreshed;
}

const fetchedNow = () => createFreshness(BRAIN_CHANGES, stampFetch());

test('the system channel names its connection type, and the account only when someone is signed in', () => {
  const signedOut = openSystemChannel();
  expect(signedOut.token).toMatchObject({
    clientConnectionType: 'browser',
    readsPresenceRenewals: true,
  });
  expect(signedOut.token).not.toHaveProperty('principalId');
  signedOut.close();

  signIn();
  const { token } = openSystemChannel();
  expect(token).toMatchObject({
    clientConnectionType: 'browser',
    principalId: 'account-a',
    readsPresenceRenewals: true,
  });
  expect(token).not.toHaveProperty('expectedServerInstanceId');
});

test('every sync refreshes every view, and one after a lost connection also rereads the server and checks access at once', () => {
  const refreshed = refreshedViews();
  const loadedAtSync: ReturnType<typeof fetchedNow>[] = [];
  onTestFinished(subscribeToDocumentsChanged(() => loadedAtSync.push(fetchedNow())));
  const channel = openSystemChannel();

  channel.sync();
  expect(refreshed).toEqual([DerivedViewChannelSchema.options]);
  expect(page.recheckBrainAccess.mock.calls).toEqual([['passive']]);
  expect(page.refreshServerInfo).not.toHaveBeenCalled();

  channel.drop();
  channel.sync();
  expect(refreshed).toEqual([DerivedViewChannelSchema.options, DerivedViewChannelSchema.options]);
  expect(page.recheckBrainAccess.mock.calls).toEqual([['passive'], ['immediate']]);
  expect(page.refreshServerInfo).toHaveBeenCalledOnce();
  expect(loadedAtSync.map((view) => view.isDue())).toEqual([true, false]);
});

test('a reconnect asks at once, and once, for what an outage failed, and leaves a refused lookup to its own wait', async () => {
  const address = window.location.href;
  window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
  onTestFinished(() => {
    queryClient.clear();
    window.history.replaceState(null, '', address);
  });
  const channel = openSystemChannel();
  channel.sync();
  channel.drop();
  const watch = (
    queryKey: string,
    queryFn: () => Promise<string>,
    refetchInterval = readFailedAgain,
    meta = {},
  ) => {
    const observer = new QueryObserver(queryClient, {
      queryKey: [queryKey],
      queryFn,
      retry: false,
      refetchInterval,
      meta,
    });
    onTestFinished(observer.subscribe(() => {}));
    return observer;
  };
  const lostFirst = (answer: string) =>
    vi.fn(async () => answer).mockRejectedValueOnce(new TypeError('Failed to fetch'));
  const headings = lostFirst('headings');
  const links = lostFirst('links now');
  const lookup = vi.fn(async () => {
    throw new Error('Too many requests');
  });
  queryClient.setQueryData(['links'], 'links before', { updatedAt: 1 });
  const headingsPanel = watch('headings', headings);
  const linksPanel = watch('links', links, readFailedAgain, { channels: ['backlinks'] });
  const inbox = watch('lookup', lookup, pollWhileActive(30_000));
  await vi.waitFor(() => {
    for (const read of [headingsPanel, linksPanel, inbox])
      expect(read.getCurrentResult().isError).toBe(true);
  });

  channel.sync();

  await vi.waitFor(() => {
    expect(headingsPanel.getCurrentResult().data).toBe('headings');
    expect(linksPanel.getCurrentResult().data).toBe('links now');
  });
  expect(headings).toHaveBeenCalledTimes(2);
  expect(links).toHaveBeenCalledTimes(2);
  expect(lookup).toHaveBeenCalledTimes(1);
});

test('views count as current only while the system channel stays synced since they loaded', () => {
  const channel = openSystemChannel();
  expect(stampFetch().connection).toBeNull();

  channel.sync();
  const firstConnection = fetchedNow();
  expect(firstConnection.isDue()).toBe(false);

  channel.drop();
  expect(stampFetch().connection).toBeNull();

  channel.sync();
  expect(firstConnection.isDue()).toBe(true);
  const secondConnection = fetchedNow();
  expect(secondConnection.isDue()).toBe(false);

  channel.close();
  expect(secondConnection.isDue()).toBe(true);
});

test('a change to who may open the brain rechecks access, and a burst of changes refreshes a view once an interval', async () => {
  makeTimeSkippable();
  const refreshed = refreshedViews();
  const channel = openSystemChannel();

  for (let burst = 0; burst < 3; burst += 1) channel.receive({ ch: 'files' });
  channel.receive({ ch: 'comments' });
  expect(refreshed).toEqual([['files'], ['comments']]);
  expect(page.recheckBrainAccess).not.toHaveBeenCalled();
  await advanceTime(DERIVED_VIEW_SIGNAL_INTERVAL_MS);
  expect(refreshed).toEqual([['files'], ['comments'], ['files']]);

  channel.receive({ ch: 'project-authorization' });
  expect(page.recheckBrainAccess.mock.calls).toEqual([['authorization-changed']]);
});

test('a channel refused for another account resumes as the first one, leaving open pages connected', async () => {
  signIn();
  const openPage = session.createProvider({ name: 'Sibling.md', document: new Y.Doc() });
  onTestFinished(() => openPage.destroy());
  const channel = openSystemChannel();
  await act(async () => {});
  expect(channel.provider.isAttached).toBe(true);

  channel.refuse(COLLABORATION_REJECTION.temporarilyUnavailable);
  expect(channel.provider.isAttached).toBe(true);
  expect(page.reportAccountChanged).not.toHaveBeenCalled();

  channel.refuse('principal_mismatch');
  expect(channel.provider.isAttached).toBe(false);
  expect(openPage.isAttached).toBe(true);
  expect(page.reportAccountChanged).toHaveBeenCalledOnce();

  const attach = vi.spyOn(session, 'attach');
  act(() => page.restoreSession());
  act(() => page.restoreSession());
  expect(attach).toHaveBeenCalledExactlyOnceWith(channel.provider);
  expect(channel.provider.isAttached).toBe(true);
  expect(openPage.isAttached).toBe(true);
});

test('agent replies notify an unfocused desktop window but never a note window', () => {
  const show = vi.fn(async () => {});
  vi.stubGlobal('okDesktop', { notifications: { show, withdraw: async () => {} } });
  const hasFocus = vi.spyOn(document, 'hasFocus');
  const channel = openSystemChannel();
  const reply = {
    ch: 'agent-reply',
    threadId: 'thread-7',
    title: 'q3',
    agentName: "Sam's agent",
  };

  hasFocus.mockReturnValue(true);
  channel.receive(reply);
  expect(show).not.toHaveBeenCalled();

  hasFocus.mockReturnValue(false);
  channel.receive(reply);
  expect(show).toHaveBeenCalledExactlyOnceWith({
    subject: 'agent-reply:thread-7',
    content: {
      kind: 'agent-reply',
      agentName: "Sam's agent",
      title: 'q3',
      thread: 'thread-7',
    },
  });

  channel.close();
  vi.stubGlobal('okDesktop', { windowKind: 'note', notifications: { show } });
  openSystemChannel().receive(reply);
  expect(show).toHaveBeenCalledOnce();
});

test('how far the brain is in opening reaches the window, and a phase it cannot read leaves the brain editable', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const channel = openSystemChannel();
  const greeting = { ch: 'server-info', serverInstanceId: 'instance-1' };
  const checking = { phase: 'checking', done: 3, total: 10 };

  channel.receive({ ...greeting, projectOpen: checking });
  expect(getBrainOpenState()).toEqual(checking);
  channel.receive({ ch: 'project-open', ...checking, done: 9 });
  expect(getBrainOpenState()).toEqual({ ...checking, done: 9 });
  channel.receive({ ch: 'project-open', phase: 'open' });
  expect(getBrainOpenState()).toBe(BRAIN_OPEN);

  for (const unreadable of [
    { ch: 'project-open', phase: 'later' },
    { ...greeting, projectOpen: { phase: 'later' } },
    greeting,
  ]) {
    channel.receive({ ...greeting, projectOpen: checking });
    channel.receive(unreadable);
    expect(getBrainOpenState()).toBe(BRAIN_OPEN);
  }
  expect(warn).toHaveBeenCalledTimes(2);
});

test('the spread the brain names reaches the connection, and a brain that names none clears it', () => {
  const channel = openSystemChannel();
  const greeting = { ch: 'server-info', serverInstanceId: 'instance-1' };

  channel.receive({ ...greeting, reconnectSpreadMs: 2_000 });
  expect(session.reconnectSpreadMs).toBe(2_000);
  channel.receive(greeting);
  expect(session.reconnectSpreadMs).toBeUndefined();
});

test('a person the server only names as still present counts as heard from', () => {
  const channel = openSystemChannel();
  const { awareness } = channel.provider;
  if (awareness === null) throw new Error('the channel carries no presence');
  const person = 42;
  awareness.states.set(person, { user: { name: 'Ada' } });
  awareness.meta.set(person, { clock: 1, lastUpdated: 0 });

  channel.receive({ ch: 'still-present', clients: [[person, 2]] });

  expect(awareness.meta.get(person)).toEqual({ clock: 2, lastUpdated: expect.any(Number) });
  expect(awareness.meta.get(person)?.lastUpdated).toBeGreaterThan(0);
});

test('a pause and a branch switch of a synced folder reach the window with the server they came from', () => {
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
  const channel = openSystemChannel();
  const finishOlderRead = startFolderSyncRead();

  for (const [folderSync, currentBranch] of [
    [paused, 'main'],
    [switched, 'feature'],
  ] as const) {
    channel.receive({
      ch: 'server-info',
      serverInstanceId: 'instance-1',
      currentBranch,
      folderSync,
    });
    expect(getFolderSync()).toEqual(folderSync);
    expect(page.updateServerInstanceId).toHaveBeenLastCalledWith('instance-1');
  }
  finishOlderRead(paused);
  expect(getFolderSync()).toEqual(switched);
  expect(page.refreshServerInfo).not.toHaveBeenCalled();
});

test('a window waits a random part of the time a signal names before it reads again', () => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  onTestFinished(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const heard: string[][] = [];
  const channel = openSystemChannel();
  channel.sync();
  onTestFinished(subscribeToDocumentsChanged((channels) => heard.push(channels)));

  channel.receive({ ch: 'files', spreadMs: 4_000 });
  vi.advanceTimersByTime(1_000);
  window.dispatchEvent(new Event('focus'));
  vi.advanceTimersByTime(999);
  expect(heard).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(heard).toEqual([['files']]);
});

test('a hidden window hears of renamed pages at once, so its tabs are right when it is shown, and reads links only then', () => {
  const heard: { channels: string[]; dirs: readonly string[] | undefined }[] = [];
  const channel = openSystemChannel();
  channel.sync();
  onTestFinished(
    subscribeToDocumentsChanged((channels, { dirs }) => heard.push({ channels, dirs })),
  );
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  onTestFinished(() => visibility.mockRestore());
  document.dispatchEvent(new Event('visibilitychange'));

  channel.receive({ ch: 'backlinks', dirs: ['notes'] });
  channel.receive({ ch: 'backlinks', dirs: ['plans'] });
  channel.receive({ ch: 'files', dirs: ['notes'] });
  channel.receive({ ch: 'comments' });
  expect(heard).toEqual([
    { channels: ['files'], dirs: ['notes'] },
    { channels: ['comments'], dirs: undefined },
  ]);

  visibility.mockReturnValue('visible');
  document.dispatchEvent(new Event('visibilitychange'));
  expect(heard.slice(2)).toEqual([{ channels: ['backlinks'], dirs: ['notes', 'plans'] }]);
});
