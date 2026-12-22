import type { ThreadInfo, ThreadTabState } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { homeKey } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { StrictMode, useEffect, useState, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { requestOpenAgentChat } from '@/comments/open-agent-chat';
import { collectImageParts } from '@/editor/composer-drop.test-helper';
import type { AgentThreadLaunchRequest } from '@/lib/acp/launch-agent-thread';
import { passageAttachment } from '@/lib/acp/passage-attachment';
import {
  getDefaultRegisteredAgent,
  getRegisteredAgentOptions,
  reassignDefaultIfDisabled,
  registerAgent,
  reloadRegisteredAgentsFromStorage,
  setDetectedRegisteredAgentSuggestions,
} from '@/lib/acp/registered-agents';
import {
  resetStagedThreadDrafts,
  subscribeStagedThreadDraft,
  subscribeStagedThreadDraftContent,
  type ThreadDraftContent,
} from '@/lib/acp/thread-draft-staging';
import { cssColorToHex } from '@/lib/css-color-to-hex';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { IN_APP_THREAD_ID, saveStickyAgent, terminalCliId } from '@/lib/unified-agent-store';
import { advanceTime } from '../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { withUsableEditorHeader } from './editor-pane-focus.test-helper';
import { requestPreferredSession } from './handoff/preferred-session-events';
import { requestActiveTerminalInput } from './handoff/terminal-input-events';
import { subscribeToTerminalLaunchRequests } from './handoff/terminal-launch-events';
import type { AgentThreadLaunchDetail } from './handoff/thread-launch-events';
import { _resetReusableSession, getReusableSession } from './reusable-session-store';
import {
  dispatchReorderChord,
  dispatchTabChord,
  focusFirstTab,
  tabTitles,
} from './sessions-host-tabs.test-helper';

let openThreads: ThreadInfo[] = [];
const storeListeners = new Set<() => void>();
let archivedThreads: ThreadInfo[] = [];
let agentThreads: ThreadInfo[] = [];
let initialRosterIds: ReadonlySet<string> | null = null;
let threadScope: string | null = 'ws://project-a/collab/thread';
function refreshAgentThreads() {
  const byId = new Map(archivedThreads.map((thread) => [thread.threadId, thread]));
  for (const thread of openThreads) byId.set(thread.threadId, thread);
  agentThreads = [...byId.values()];
}
function notifyStore() {
  for (const l of storeListeners) l();
}
function setInitialRosterIds(next: ReadonlySet<string> | null) {
  initialRosterIds = next;
  notifyStore();
}
function setThreadScope(next: string | null) {
  threadScope = next;
  notifyStore();
}
function setOpenThreads(next: ThreadInfo[]) {
  openThreads = next;
  refreshAgentThreads();
  notifyStore();
}
function rosterArrives(next: ThreadInfo[]) {
  initialRosterIds = new Set(next.map((thread) => thread.threadId));
  setOpenThreads(next);
}
function setArchivedThreads(next: ThreadInfo[]) {
  archivedThreads = next;
  refreshAgentThreads();
  notifyStore();
}
const closeThread = vi.fn((id: string) => {
  setOpenThreads(openThreads.filter((thread) => thread.threadId !== id));
});
const renameThread = vi.fn((_id: string, _title: string) => {});
const openArchivedThread = vi.fn((id: string) => {
  const thread = archivedThreads.find((t) => t.threadId === id);
  if (thread != null) setOpenThreads([...openThreads, thread]);
});
const deleteThread = vi.fn((id: string) => {
  setArchivedThreads(archivedThreads.filter((t) => t.threadId !== id));
});
const markThreadViewed = vi.fn((_id: string) => {});
let onRefreshThreads: () => void = () => {};
const refreshThreads = vi.fn(async () => {
  onRefreshThreads();
  return agentThreads;
});

let connectionStatus: 'idle' | 'connecting' | 'open' | 'closed' = 'open';
function setConnectionStatus(next: typeof connectionStatus) {
  connectionStatus = next;
  notifyStore();
}

function subscribeStore(cb: () => void) {
  storeListeners.add(cb);
  return () => storeListeners.delete(cb);
}

const unreadThreadIds = new Set<string>();
const stoppedWaitingThreadIds = new Set<string>();

const menuOverrides: { current: Readonly<Record<string, boolean>> } = { current: {} };
vi.doMock('@/lib/acp/enabled-agents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/acp/enabled-agents')>()),
  useEnabledOverrides: () => menuOverrides.current,
  getEnabledOverrides: () => menuOverrides.current,
}));

const CHAT_HOST = homeKey({ host: 'device' });

vi.doMock('@/lib/acp/thread-client', () => ({
  useAgentChatHost: () => CHAT_HOST,
  useHeldChatHost: () => undefined,
  useAgentThreads: () =>
    useSyncExternalStore(
      subscribeStore,
      () => agentThreads,
      () => agentThreads,
    ),
  useOpenAgentThreadTabs: () =>
    useSyncExternalStore(
      subscribeStore,
      () => openThreads,
      () => openThreads,
    ),
  useAgentThreadListStatus: () => 'loaded',
  useInitialRosterThreadIds: () =>
    useSyncExternalStore(
      subscribeStore,
      () => initialRosterIds,
      () => initialRosterIds,
    ),
  useAgentThreadConnection: () =>
    useSyncExternalStore(
      subscribeStore,
      () => connectionStatus,
      () => connectionStatus,
    ),
  useAgentThreadScope: () =>
    useSyncExternalStore(
      subscribeStore,
      () => threadScope,
      () => threadScope,
    ),
  useAgentThreadUnread: (threadId: string) => unreadThreadIds.has(threadId),
  useAgentThreadStoppedWaiting: (threadId: string) => stoppedWaitingThreadIds.has(threadId),
  ...(() => {
    const client = {
      getConnectionGeneration: () => 0,
      closeThread,
      renameThread,
      openArchivedThread,
      deleteThread,
      markThreadViewed,
      displayAside: () => {},
      refreshThreads,
      getThreadModel: () => null,
    };
    return { getAgentThreadClient: () => client, useAgentThreadClient: () => client };
  })(),
  ThreadChannelUnavailableError: class ThreadChannelUnavailableError extends Error {},
}));

let threadViewHeld = false;
let threadComposerDisabled = false;
const renderThreadView = vi.fn(({ info }: { info: ThreadInfo; active: boolean }) =>
  threadViewHeld ? (
    <div data-testid="thread-view-pending" data-thread-id={info.threadId} />
  ) : (
    <div data-testid="thread-view" data-thread-id={info.threadId}>
      <textarea
        aria-label="Message"
        data-testid="agent-thread-composer"
        disabled={threadComposerDisabled}
      />
    </div>
  ),
);
vi.doMock('@/components/acp/ThreadView', () => ({
  ThreadView: (props: { info: ThreadInfo; active: boolean }) => {
    useSyncExternalStore(subscribeStore, () => threadViewHeld);
    return renderThreadView(props);
  },
}));

const CLAUDE = { source: 'registry', id: 'claude-acp', name: 'Claude Agent' } as const;
const ACME = { source: 'registry', id: 'acme-agent', name: 'Acme' } as const;

let mockInflightLaunch = false;
let mockLaunchOutcome: 'started' | 'deduped' | 'failed' = 'started';
const launchAgentThread = vi.fn<typeof import('@/lib/acp/launch-agent-thread').launchAgentThread>(
  () => {
    mockInflightLaunch = true;
    return Promise.resolve(mockLaunchOutcome);
  },
);
vi.doMock('@/lib/acp/launch-agent-thread', () => ({
  launchAgentThread,
  hasInflightThreadLaunch: () => mockInflightLaunch,
}));
vi.doMock('./TerminalGate', () => ({
  TerminalGate: () => <span data-testid="preferred-terminal-session" />,
}));

let catalogLoading = false;
let catalogError: Error | null = null;
const refetchCatalog = vi.fn(() => Promise.resolve());
vi.doMock('@/lib/data/resource', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/data/resource')>()),
  useResourceQuery: () => ({
    data: undefined,
    isLoading: catalogLoading,
    isError: catalogError !== null,
    error: catalogError,
    refetch: refetchCatalog,
  }),
}));

const agentSetup = { offered: true, open: vi.fn() };

vi.doMock('@/components/settings/settings-page-opener', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/settings/settings-page-opener')>()),
  useSettingsPageOpener: () => (agentSetup.offered ? agentSetup.open : null),
}));

const { inAppEnabledKey } = await import('@/lib/acp/enabled-agents');
const { SessionsHost } = await import('./SessionsHost');
const { createChatLaunches } = await import('@/lib/acp/chat-launch');
const { createThreadLaunchQueue } = await import('@/lib/acp/thread-launch-queue');

const FIRST_AGENT = { id: 'a1', name: 'First Agent', source: 'registry' } as const;
const SECOND_AGENT = { id: 'a2', name: 'Second Agent', source: 'registry' } as const;

function makeThread(overrides: Partial<ThreadInfo> & { threadId: string }): ThreadInfo {
  return {
    agent: { id: 'a', name: 'Agent', source: 'registry' },
    title: overrides.threadId,
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: 0,
    archived: false,
    ...overrides,
  };
}

function visiblePeek(title: string): string {
  return (
    Array.from(document.querySelectorAll('[data-slot="tooltip-content"]'))
      .map((node) => {
        const visible = node.cloneNode(true) as Element;
        for (const description of visible.querySelectorAll('[role="tooltip"]')) {
          description.remove();
        }
        return visible.textContent ?? '';
      })
      .find((text) => text.startsWith(title)) ?? ''
  );
}

function lastThreadViewActive(threadId: string): boolean | undefined {
  const calls = renderThreadView.mock.calls.filter(([props]) => props.info.threadId === threadId);
  return calls.at(-1)?.[0].active;
}

function agentsDockWrites(setDockState: ReturnType<typeof vi.fn>) {
  return setDockState.mock.calls.filter(
    (call) => (call[0] as { surface?: string }).surface === 'agents',
  );
}

function makeTerminalBridge(): OkDesktopBridge {
  return {
    terminal: {
      create: vi.fn(async () => ({ ptyId: 'pty-1' })),
      kill: vi.fn(),
      input: vi.fn(),
      list: vi.fn(async () => []),
    },
    editor: { notifyViewMenuStateChanged: vi.fn() },
  } as unknown as OkDesktopBridge;
}

type HarnessControl = {
  setVisible: (v: boolean) => void;
  setShowing: (v: boolean) => void;
  requestThreadLaunch: (detail: AgentThreadLaunchDetail) => void;
  setRestoreSettled: (v: boolean) => void;
  setBridge: (b: OkDesktopBridge | null) => void;
  rerender: () => void;
};

function makeControl(): { current: HarnessControl | null } {
  return { current: null };
}

function Harness({
  width = 500,
  bridge: initialBridge = null,
  initialVisible = true,
  hostKey,
  placementProbe = false,
  externalPlacement,
  onVisibleChange,
  threadLaunch: initialThreadLaunch = null,
  control,
  initiallyRestoreSettled = true,
  initialShowing,
  onRequestEditorFocus,
  onPreferredSessionHostReady,
  installedClis = {},
  focusRevealRequestNonce = 0,
}: {
  width?: number;
  bridge?: OkDesktopBridge | null;
  initialVisible?: boolean;
  hostKey?: string;
  placementProbe?: boolean;
  externalPlacement?: HTMLDivElement;
  onVisibleChange?: (v: boolean) => void;
  threadLaunch?: AgentThreadLaunchDetail | null;
  control?: { current: HarnessControl | null };
  initiallyRestoreSettled?: boolean;
  initialShowing?: boolean;
  onRequestEditorFocus?: () => void;
  onPreferredSessionHostReady?: () => void;
  installedClis?: { claude?: boolean };
  focusRevealRequestNonce?: number;
}) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(initialVisible);
  const [showing, setShowing] = useState(initialShowing ?? initialVisible);
  const [chatLaunches] = useState(() => {
    const launches = createChatLaunches({ queue: createThreadLaunchQueue(() => undefined) });
    if (initialThreadLaunch !== null) launches.request(initialThreadLaunch);
    return launches;
  });
  const [restoreSettled, setRestoreSettled] = useState(initiallyRestoreSettled);
  const [bridge, setBridge] = useState(initialBridge);
  const [, setTick] = useState(0);
  useEffect(() => {
    if (control != null)
      control.current = {
        setVisible: (next) => {
          setVisible(next);
          setShowing(next);
        },
        setShowing,
        requestThreadLaunch: chatLaunches.request,
        setRestoreSettled,
        setBridge,
        rerender: () => {
          setTick((n) => n + 1);
          notifyStore();
        },
      };
  }, [control, chatLaunches]);
  return (
    <>
      <div
        ref={setContainer}
        data-testid="dock-container"
        style={{ width, height: 600, display: 'flex' }}
        inert={!showing}
      >
        {placementProbe ? <span data-testid="consumer-owned-placement-content" /> : null}
      </div>
      <SessionsHost
        {...(onPreferredSessionHostReady ? { onPreferredSessionHostReady } : {})}
        key={hostKey}
        surface="agents-panel"
        bridge={bridge}
        terminalCapable={bridge != null}
        visible={visible}
        agentsVisibilityRestoreSettled={restoreSettled}
        chatLaunches={chatLaunches}
        focusRevealRequestNonce={focusRevealRequestNonce}
        onVisibleChange={(v) => {
          onVisibleChange?.(v);
          setVisible(v);
          setShowing(v);
        }}
        installedClis={installedClis}
        container={externalPlacement ?? container}
        isShowing={showing && container != null}
        onRequestEditorFocus={onRequestEditorFocus ?? (() => {})}
      />
    </>
  );
}

function DualDesktopPreferredHosts({ bridge }: { bridge: OkDesktopBridge }) {
  const [terminalContainer, setTerminalContainer] = useState<HTMLDivElement | null>(null);
  return (
    <>
      <Harness bridge={bridge} initialVisible={false} installedClis={{ claude: true }} />
      <div ref={setTerminalContainer} data-testid="terminal-host-container" />
      <SessionsHost
        surface="terminal-dock"
        bridge={bridge}
        terminalCapable
        visible={false}
        onVisibleChange={() => {}}
        installedClis={{ claude: true }}
        container={terminalContainer}
        isShowing={false}
        onRequestEditorFocus={() => {}}
      />
    </>
  );
}

function useSessionClock() {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
  });
}

beforeEach(async () => {
  await commands.parkPointerOutsideViewport();
  agentSetup.open.mockClear();
  threadScope = 'ws://project-a/collab/thread';
  unreadThreadIds.clear();
  stoppedWaitingThreadIds.clear();
  openThreads = [];
  archivedThreads = [];
  agentThreads = [];
  connectionStatus = 'open';
  threadViewHeld = false;
  threadComposerDisabled = false;
  renderThreadView.mockClear();
  closeThread.mockClear();
  renameThread.mockClear();
  openArchivedThread.mockClear();
  deleteThread.mockClear();
  markThreadViewed.mockClear();
  launchAgentThread.mockReset();
  mockLaunchOutcome = 'started';
  mockInflightLaunch = false;
  catalogLoading = false;
  catalogError = null;
  refetchCatalog.mockClear();
  resetStagedThreadDrafts();
  initialRosterIds = null;
  window.history.replaceState(null, '', window.location.pathname);
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
  setDetectedRegisteredAgentSuggestions([]);
  menuOverrides.current = {};
});
afterEach(() => {
  cleanup();
  _resetReusableSession();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('SessionsHost — agents desktop order-restore gate', () => {
  test('a hung order restore settles at the deadline: persistence stays suppressed, the warn fires, and a late read does not clobber placement', async () => {
    useSessionClock();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let resolveDockState: (state: unknown) => void = () => {};
    const setDockState = vi.fn(() => ({ ok: true as const }));
    const bridge = {
      terminal: {
        getDockState: () => {
          const { promise, resolve } = Promise.withResolvers();
          resolveDockState = resolve;
          return promise;
        },
        setDockState,
      },
      editor: { notifyViewMenuStateChanged: vi.fn() },
    } as unknown as OkDesktopBridge;

    try {
      render(<Harness bridge={bridge} initialVisible={false} />);

      expect(setDockState).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(
        warnSpy.mock.calls.some((call) =>
          String(call[0]).includes('dock order restore exceeded its 5000ms bound'),
        ),
      ).toBe(true);
      expect(
        warnSpy.mock.calls.some((call) =>
          String(call[0]).includes('the saved tab set is left untouched'),
        ),
      ).toBe(true);

      act(() => {
        setOpenThreads([
          makeThread({ threadId: 't1', title: 'One' }),
          makeThread({ threadId: 't2', title: 'Two', createdAt: 2, lastActivityAt: 2 }),
        ]);
      });
      expect(agentsDockWrites(setDockState)).toHaveLength(0);
      expect(
        warnSpy.mock.calls.some((call) =>
          String(call[0]).includes('[agents] dock persistence withheld'),
        ),
      ).toBe(true);

      await act(async () => {
        resolveDockState({
          terminalVisible: false,
          agentPanelVisible: false,
          agents: { order: ['t2', 't1'], activeKey: null },
        });
      });

      act(() => {
        setOpenThreads([makeThread({ threadId: 't1', title: 'One' })]);
      });
      act(() => {
        setOpenThreads([
          makeThread({ threadId: 't1', title: 'One' }),
          makeThread({ threadId: 't2', title: 'Two', createdAt: 2, lastActivityAt: 2 }),
        ]);
      });

      expect(agentsDockWrites(setDockState)).toHaveLength(0);
      expect(screen.getByRole('tab', { name: /One/ })).toBeDefined();
      const tabs = tabTitles();
      expect(tabs.indexOf('Two')).toBeGreaterThan(tabs.indexOf('One'));
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('a REJECTING dock-state read suppresses agents persistence so the saved order survives', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const setDockState = vi.fn(() => ({ ok: true as const }));
    const bridge = {
      terminal: {
        getDockState: () => Promise.reject(new Error('ipc torn down mid-reload')),
        setDockState,
      },
      editor: { notifyViewMenuStateChanged: vi.fn() },
    } as unknown as OkDesktopBridge;

    try {
      render(<Harness bridge={bridge} initialVisible={false} />);
      await act(async () => {});

      act(() => {
        setOpenThreads([
          makeThread({ threadId: 't1', title: 'One' }),
          makeThread({ threadId: 't2', title: 'Two', createdAt: 2, lastActivityAt: 2 }),
        ]);
      });

      expect(agentsDockWrites(setDockState)).toHaveLength(0);
      expect(
        warnSpy.mock.calls.some((call) =>
          String(call[0]).includes('[agents] dock persistence withheld'),
        ),
      ).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('a completed order restore persists a genuine change with the restored placement', async () => {
    let resolveDockState: (state: unknown) => void = () => {};
    const setDockState = vi.fn(() => ({ ok: true as const }));
    const bridge = {
      terminal: {
        getDockState: () => {
          const { promise, resolve } = Promise.withResolvers();
          resolveDockState = resolve;
          return promise;
        },
        setDockState,
      },
      editor: { notifyViewMenuStateChanged: vi.fn() },
    } as unknown as OkDesktopBridge;

    render(<Harness bridge={bridge} initialVisible={false} />);

    await act(async () => {
      resolveDockState({
        terminalVisible: false,
        agentPanelVisible: false,
        agents: { order: ['t2', 't1'], activeKey: 't2' },
      });
    });

    act(() => {
      rosterArrives([
        makeThread({ threadId: 't1', title: 'One' }),
        makeThread({ threadId: 't2', title: 'Two', createdAt: 2, lastActivityAt: 2 }),
      ]);
    });

    const writes = agentsDockWrites(setDockState);
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.at(-1)?.[0]).toMatchObject({ surface: 'agents', order: ['t2', 't1'] });
  });

  test('a history selection made during restore wins over the late saved selection', async () => {
    useSessionClock();
    let resolveDockState: (state: unknown) => void = () => {};
    const bridge = {
      terminal: {
        getDockState: () => {
          const { promise, resolve } = Promise.withResolvers();
          resolveDockState = resolve;
          return promise;
        },
        setDockState: vi.fn(() => ({ ok: true as const })),
      },
      editor: { notifyViewMenuStateChanged: vi.fn() },
    } as unknown as OkDesktopBridge;
    setOpenThreads([
      makeThread({ threadId: 'a', title: 'Alpha' }),
      makeThread({ threadId: 'b', title: 'Beta', createdAt: 2, lastActivityAt: 2 }),
    ]);
    render(<Harness bridge={bridge} />);
    await act(async () => {});

    act(() => screen.getByRole('button', { name: 'Chat history' }).click());
    act(() => screen.getByTestId('agent-thread-history-open-a').click());
    await act(async () => {
      resolveDockState({
        terminalVisible: false,
        agentPanelVisible: true,
        agents: { order: ['a', 'b'], activeKey: 'b' },
      });
    });

    expect(screen.getByRole('tab', { name: /Alpha/ }).getAttribute('aria-selected')).toBe('true');
  });

  test('a completed order restore does not persist the empty settle beat before the roster lands', async () => {
    let resolveDockState: (state: unknown) => void = () => {};
    const setDockState = vi.fn(() => ({ ok: true as const }));
    const bridge = {
      terminal: {
        getDockState: () => {
          const { promise, resolve } = Promise.withResolvers();
          resolveDockState = resolve;
          return promise;
        },
        setDockState,
      },
      editor: { notifyViewMenuStateChanged: vi.fn() },
    } as unknown as OkDesktopBridge;

    render(<Harness bridge={bridge} initialVisible={false} />);

    await act(async () => {
      resolveDockState({
        terminalVisible: false,
        agentPanelVisible: false,
        agents: { order: ['t2', 't1'], activeKey: 't2' },
      });
    });
    await act(async () => {});

    expect(agentsDockWrites(setDockState)).toEqual([]);

    act(() => {
      rosterArrives([
        makeThread({ threadId: 't1', title: 'One' }),
        makeThread({ threadId: 't2', title: 'Two', createdAt: 2, lastActivityAt: 2 }),
      ]);
    });

    const writes = agentsDockWrites(setDockState);
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.at(-1)?.[0]).toMatchObject({ surface: 'agents', order: ['t2', 't1'] });
  });

  test('a thread going live before the visibility restore settles reveals the dock once the gate opens', async () => {
    const onVisibleChange = vi.fn((_v: boolean) => {});
    const control = makeControl();
    render(
      <Harness
        initialVisible={false}
        onVisibleChange={onVisibleChange}
        control={control}
        initiallyRestoreSettled={false}
      />,
    );
    await act(async () => {});
    expect(onVisibleChange).not.toHaveBeenCalled();

    act(() => {
      setOpenThreads([makeThread({ threadId: 't1', title: 'Window arrival' })]);
    });
    expect(onVisibleChange).not.toHaveBeenCalled();

    act(() => {
      control.current?.setRestoreSettled(true);
    });

    await waitFor(() => expect(onVisibleChange).toHaveBeenCalledWith(true));
  });

  test('a hung agents order restore settles without starting a thread', () => {
    useSessionClock();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    setDetectedRegisteredAgentSuggestions([CLAUDE]);
    launchAgentThread.mockReset();
    const bridge = {
      terminal: {
        getDockState: () => new Promise(() => {}),
        setDockState: vi.fn(() => ({ ok: true as const })),
      },
      editor: { notifyViewMenuStateChanged: vi.fn() },
    } as unknown as OkDesktopBridge;

    try {
      render(<Harness bridge={bridge} initialVisible />);

      act(() => {
        vi.advanceTimersByTime(5_000);
      });

      expect(
        warnSpy.mock.calls.some((call) =>
          String(call[0]).includes('dock order restore exceeded its 5000ms bound'),
        ),
      ).toBe(true);
      expect(launchAgentThread).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('a first roster frame that arrives EMPTY still delivers the empty agents order once settled', async () => {
    let resolveDockState: (state: unknown) => void = () => {};
    const setDockState = vi.fn(() => ({ ok: true as const }));
    const bridge = {
      terminal: {
        getDockState: () => {
          const { promise, resolve } = Promise.withResolvers();
          resolveDockState = resolve;
          return promise;
        },
        setDockState,
      },
      editor: { notifyViewMenuStateChanged: vi.fn() },
    } as unknown as OkDesktopBridge;

    render(<Harness bridge={bridge} initialVisible={false} />);

    await act(async () => {
      resolveDockState({ terminalVisible: false, agentPanelVisible: false });
    });
    await act(async () => {});

    expect(agentsDockWrites(setDockState)).toEqual([]);

    act(() => {
      setInitialRosterIds(new Set());
    });

    const writes = agentsDockWrites(setDockState);
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.at(-1)?.[0]).toMatchObject({ surface: 'agents', order: [], activeKey: null });
  });

  test('after a REJECTED read, the user reordering the tabs releases suppression and persists the arrangement', async () => {
    const setDockState = vi.fn(() => ({ ok: true as const }));
    const bridge = {
      platform: 'darwin',
      terminal: {
        getDockState: () => Promise.reject(new Error('ipc torn down mid-reload')),
        setDockState,
      },
      editor: { notifyViewMenuStateChanged: vi.fn() },
    } as unknown as OkDesktopBridge;

    render(<Harness bridge={bridge} initialVisible />);
    await act(async () => {});

    act(() => {
      rosterArrives([
        makeThread({ threadId: 't1', title: 'One' }),
        makeThread({ threadId: 't2', title: 'Two', createdAt: 2, lastActivityAt: 2 }),
      ]);
    });
    expect(agentsDockWrites(setDockState)).toHaveLength(0);

    focusFirstTab();
    expect(dispatchReorderChord('ArrowRight').defaultPrevented).toBe(true);

    expect(tabTitles()).toEqual(['Two', 'One']);
    const writes = agentsDockWrites(setDockState);
    expect(writes).toHaveLength(2);
    expect(writes[0]?.[0]).toMatchObject({
      surface: 'agents',
      order: ['t1', 't2'],
      activeKey: 't1',
    });
    expect(writes[1]?.[0]).toMatchObject({ surface: 'agents', order: ['t2', 't1'] });
  });

  test('after an ABANDONED read, the user reordering the tabs releases suppression and persists the arrangement', async () => {
    useSessionClock();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const setDockState = vi.fn(() => ({ ok: true as const }));
    const bridge = {
      platform: 'darwin',
      terminal: {
        getDockState: () => new Promise(() => {}),
        setDockState,
      },
      editor: { notifyViewMenuStateChanged: vi.fn() },
    } as unknown as OkDesktopBridge;

    try {
      render(<Harness bridge={bridge} initialVisible />);

      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(
        warnSpy.mock.calls.some((call) =>
          String(call[0]).includes('dock order restore exceeded its 5000ms bound'),
        ),
      ).toBe(true);

      act(() => {
        rosterArrives([
          makeThread({ threadId: 't1', title: 'One' }),
          makeThread({ threadId: 't2', title: 'Two', createdAt: 2, lastActivityAt: 2 }),
        ]);
      });
      expect(agentsDockWrites(setDockState)).toHaveLength(0);

      focusFirstTab();
      expect(dispatchReorderChord('ArrowRight').defaultPrevented).toBe(true);

      expect(tabTitles()).toEqual(['Two', 'One']);
      const writes = agentsDockWrites(setDockState);
      expect(writes).toHaveLength(2);
      expect(writes[0]?.[0]).toMatchObject({
        surface: 'agents',
        order: ['t1', 't2'],
        activeKey: 't1',
      });
      expect(writes[1]?.[0]).toMatchObject({ surface: 'agents', order: ['t2', 't1'] });
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('after a REJECTED read, a roster arrival withholds but activating a tab releases, and both records reach the log', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const setDockState = vi.fn(() => ({ ok: true as const }));
    const bridge = {
      platform: 'darwin',
      terminal: {
        getDockState: () => Promise.reject(new Error('ipc torn down mid-reload')),
        setDockState,
      },
      editor: { notifyViewMenuStateChanged: vi.fn() },
    } as unknown as OkDesktopBridge;

    try {
      render(<Harness bridge={bridge} initialVisible />);
      await act(async () => {});

      act(() => {
        rosterArrives([makeThread({ threadId: 't1', title: 'One' })]);
      });
      act(() => {
        setOpenThreads([
          makeThread({ threadId: 't1', title: 'One' }),
          makeThread({ threadId: 't2', title: 'Two', createdAt: 2, lastActivityAt: 2 }),
        ]);
      });
      expect(tabTitles()).toEqual(['One', 'Two']);
      expect(agentsDockWrites(setDockState)).toHaveLength(0);
      expect(
        warnSpy.mock.calls.filter((call) =>
          String(call[0]).includes('[agents] dock persistence withheld'),
        ),
      ).toHaveLength(1);
      expect(
        warnSpy.mock.calls.some((call) =>
          String(call[0]).includes('[agents] dock persistence resumed'),
        ),
      ).toBe(false);

      act(() => {
        screen.getByTestId('terminal-new-chat').focus();
      });
      await act(async () => {});
      expect(agentsDockWrites(setDockState)).toHaveLength(0);

      expect(dispatchTabChord('1').defaultPrevented).toBe(true);
      await act(async () => {});

      const writes = agentsDockWrites(setDockState);
      expect(writes.length).toBeGreaterThan(0);
      expect(writes.at(-1)?.[0]).toMatchObject({
        surface: 'agents',
        order: ['t1', 't2'],
        activeKey: 't1',
      });
      expect(
        warnSpy.mock.calls.filter((call) =>
          String(call[0]).includes(
            '[agents] dock persistence resumed: a user arrangement established the tab set the restore did not',
          ),
        ),
      ).toHaveLength(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('re-activating the tab already active does not release suppression', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const setDockState = vi.fn(() => ({ ok: true as const }));
    const bridge = {
      platform: 'darwin',
      terminal: {
        getDockState: () => Promise.reject(new Error('ipc torn down mid-reload')),
        setDockState,
      },
      editor: { notifyViewMenuStateChanged: vi.fn() },
    } as unknown as OkDesktopBridge;

    try {
      render(<Harness bridge={bridge} initialVisible />);
      await act(async () => {});

      act(() => {
        rosterArrives([makeThread({ threadId: 't1', title: 'One' })]);
      });
      act(() => {
        setOpenThreads([
          makeThread({ threadId: 't1', title: 'One' }),
          makeThread({ threadId: 't2', title: 'Two', createdAt: 2, lastActivityAt: 2 }),
        ]);
      });
      expect(tabTitles()).toEqual(['One', 'Two']);
      expect(agentsDockWrites(setDockState)).toHaveLength(0);

      act(() => {
        screen.getByTestId('terminal-new-chat').focus();
      });
      await act(async () => {});

      expect(dispatchTabChord('2').defaultPrevented).toBe(true);
      await act(async () => {});

      expect(agentsDockWrites(setDockState)).toHaveLength(0);
      expect(
        warnSpy.mock.calls.some((call) =>
          String(call[0]).includes('[agents] dock persistence resumed'),
        ),
      ).toBe(false);

      expect(dispatchTabChord('1').defaultPrevented).toBe(true);
      await act(async () => {});
      expect(agentsDockWrites(setDockState).length).toBeGreaterThan(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('roster churn alone never releases suppression: only a user gesture does', async () => {
    const setDockState = vi.fn(() => ({ ok: true as const }));
    const bridge = {
      platform: 'darwin',
      terminal: {
        getDockState: () => Promise.reject(new Error('ipc torn down mid-reload')),
        setDockState,
      },
      editor: { notifyViewMenuStateChanged: vi.fn() },
    } as unknown as OkDesktopBridge;

    render(<Harness bridge={bridge} initialVisible />);
    await act(async () => {});

    act(() => {
      setOpenThreads([makeThread({ threadId: 't1', title: 'One' })]);
    });
    expect(agentsDockWrites(setDockState)).toHaveLength(0);

    act(() => {
      setOpenThreads([
        makeThread({ threadId: 't1', title: 'One' }),
        makeThread({ threadId: 't2', title: 'Two', createdAt: 2, lastActivityAt: 2 }),
      ]);
    });
    expect(agentsDockWrites(setDockState)).toHaveLength(0);

    act(() => {
      setOpenThreads([
        makeThread({ threadId: 't2', title: 'Two', createdAt: 2, lastActivityAt: 2 }),
      ]);
    });
    expect(agentsDockWrites(setDockState)).toHaveLength(0);
  });
});

describe('SessionsHost — agents panel (web / no bridge)', () => {
  test('a replaced host removes its attachment from the persistent placement', async () => {
    setOpenThreads([makeThread({ threadId: 'gap-probe', title: 'Gap probe' })]);
    const view = render(<Harness hostKey="first" placementProbe />);
    const placement = screen.getByTestId('dock-container');
    const consumerContent = screen.getByTestId('consumer-owned-placement-content');
    const firstTab = await screen.findByRole('tab', { name: /Gap probe/ });
    const firstAttachment = Array.from(placement.children).find((child) =>
      child.contains(firstTab),
    );
    expect(firstAttachment).toBeDefined();

    view.rerender(<Harness hostKey="second" placementProbe />);

    const nextTab = await screen.findByRole('tab', { name: /Gap probe/ });
    expect(placement.contains(nextTab)).toBe(true);
    expect(firstAttachment?.isConnected).toBe(false);
    expect(placement.contains(firstAttachment ?? null)).toBe(false);
    expect(screen.getByTestId('consumer-owned-placement-content')).toBe(consumerContent);
    expect(placement.contains(consumerContent)).toBe(true);
  });

  test('owner lifetime removes its attachment on final unmount and keeps consumer content', async () => {
    setOpenThreads([makeThread({ threadId: 'owner-final', title: 'Owner final' })]);
    const placement = document.createElement('div');
    const consumerContent = document.createElement('span');
    placement.append(consumerContent);
    document.body.append(placement);

    try {
      const view = render(<Harness externalPlacement={placement} />);
      const tab = await screen.findByRole('tab', { name: /Owner final/ });
      const attachment = Array.from(placement.children).find((child) => child.contains(tab));
      expect(attachment).toBeDefined();
      expect(attachment?.isConnected).toBe(true);

      view.unmount();

      expect(attachment?.isConnected).toBe(false);
      expect(placement.contains(attachment ?? null)).toBe(false);
      expect(consumerContent.isConnected).toBe(true);
      expect(placement.contains(consumerContent)).toBe(true);
    } finally {
      placement.remove();
    }
  });

  test('owner lifetime keeps one attachment through StrictMode rehearsal and retires replacements', async () => {
    setOpenThreads([makeThread({ threadId: 'owner-strict', title: 'Owner strict' })]);
    const placement = document.createElement('div');
    const consumerContent = document.createElement('span');
    placement.append(consumerContent);
    document.body.append(placement);

    try {
      const view = render(
        <StrictMode>
          <Harness hostKey="first" externalPlacement={placement} />
        </StrictMode>,
      );
      const firstTab = await screen.findByRole('tab', { name: /Owner strict/ });
      const firstAttachment = Array.from(placement.children).find((child) =>
        child.contains(firstTab),
      );
      expect(firstAttachment).toBeDefined();
      expect(placement.children).toHaveLength(2);

      view.rerender(
        <StrictMode>
          <Harness hostKey="second" externalPlacement={placement} />
        </StrictMode>,
      );

      const nextTab = await screen.findByRole('tab', { name: /Owner strict/ });
      const nextAttachment = Array.from(placement.children).find((child) =>
        child.contains(nextTab),
      );
      expect(nextAttachment).toBeDefined();
      expect(nextAttachment).not.toBe(firstAttachment);
      expect(firstAttachment?.isConnected).toBe(false);
      expect(placement.children).toHaveLength(2);
      expect(placement.contains(consumerContent)).toBe(true);

      view.unmount();

      expect(nextAttachment?.isConnected).toBe(false);
      expect(consumerContent.isConnected).toBe(true);
    } finally {
      placement.remove();
    }
  });

  test('a thread-launch intent carrying an image attachment forwards it to launchAgentThread', async () => {
    render(
      <Harness
        threadLaunch={{
          agent: { source: 'registry', id: 'acme-agent' },
          prompt: 'describe the screenshot',
          documentPath: null,
          titleHint: null,
          attachments: [
            {
              kind: 'image',
              mimeType: 'image/png',
              data: 'iVBORw==',
              name: 'drop-me.png',
              sizeBytes: 4,
            },
          ],
        }}
      />,
    );

    await waitFor(() => expect(launchAgentThread).toHaveBeenCalledTimes(1));
    expect(collectImageParts(launchAgentThread.mock.calls[0])).toContainEqual(
      expect.objectContaining({ kind: 'image', mimeType: 'image/png', data: 'iVBORw==' }),
    );
  });

  test('a server thread becomes a tab rendering its ThreadView', async () => {
    render(<Harness />);
    setOpenThreads([makeThread({ threadId: 't1', title: 'Refactor' })]);

    expect(await screen.findByRole('tab', { name: /Refactor/ })).toBeDefined();
    expect(await screen.findByTestId('thread-view')).toBeDefined();
  });

  test('hovering a tab with unseen activity says so in the peek', async () => {
    unreadThreadIds.add('done');
    try {
      setOpenThreads([makeThread({ threadId: 'done', title: 'Done', status: 'ready' })]);
      render(<Harness />);
      await page.getByRole('tab', { name: /Done/ }).hover();
      await screen.findByRole('tooltip');
      expect(visiblePeek('Done')).toContain('New activity');
    } finally {
      unreadThreadIds.clear();
    }
  });

  function expectDotColor(dot: Element, token: string) {
    const style = getComputedStyle(dot);
    const expected = cssColorToHex(style.getPropertyValue(token), { alpha: true });
    expect(expected, token).not.toBeNull();
    expect(cssColorToHex(style.backgroundColor, { alpha: true }), token).toBe(expected);
  }

  test('every chat state has its own tab dot and screen-reader words', async () => {
    const colors = {
      working: '--info',
      'needs-you': '--warning',
      ready: '--success',
      stopped: '--destructive',
      closed: '--muted-foreground',
    } satisfies Record<ThreadTabState, string>;
    const rows: readonly {
      id: string;
      status: ThreadInfo['status'];
      archived?: true;
      unread?: true;
      dot: ThreadTabState;
      pulsing: boolean;
      words: string;
    }[] = [
      { id: 'installing', status: 'installing', dot: 'working', pulsing: true, words: 'Starting' },
      { id: 'spawning', status: 'spawning', dot: 'working', pulsing: true, words: 'Starting' },
      {
        id: 'authenticating',
        status: 'authenticating',
        dot: 'working',
        pulsing: true,
        words: 'Signing in',
      },
      { id: 'running', status: 'running', dot: 'working', pulsing: true, words: 'Working' },
      {
        id: 'sign-in',
        status: 'auth_required',
        dot: 'needs-you',
        pulsing: false,
        words: 'Needs you to sign in',
      },
      {
        id: 'approval',
        status: 'awaiting_permission',
        dot: 'needs-you',
        pulsing: false,
        words: 'Waiting for your approval',
      },
      { id: 'seen', status: 'ready', dot: 'ready', pulsing: false, words: 'Ready' },
      {
        id: 'unseen',
        status: 'ready',
        unread: true,
        dot: 'ready',
        pulsing: true,
        words: 'Ready, new activity',
      },
      {
        id: 'failed',
        status: 'error',
        dot: 'stopped',
        pulsing: false,
        words: 'Something went wrong',
      },
      { id: 'crashed', status: 'exited', dot: 'stopped', pulsing: false, words: 'Stopped' },
      {
        id: 'past',
        status: 'exited',
        archived: true,
        dot: 'closed',
        pulsing: false,
        words: 'Not running',
      },
    ];
    for (const row of rows) if (row.unread) unreadThreadIds.add(row.id);
    try {
      setOpenThreads(
        rows.map((row) =>
          makeThread({
            threadId: row.id,
            title: `Chat ${row.id}`,
            status: row.status,
            archived: row.archived === true,
          }),
        ),
      );
      render(<Harness />);
      await screen.findByRole('tab', { name: /Chat installing/ });

      for (const row of rows) {
        const tab = screen.getByRole('tab', {
          name: new RegExp(`^Chat ${row.id} ?, ${row.words}$`),
        });
        const dot = tab.querySelector('[data-thread-state]');
        if (!dot) throw new Error(`Missing status for ${row.id}`);
        expect(dot.getAttribute('data-thread-state'), row.id).toBe(row.dot);
        expectDotColor(dot, colors[row.dot]);
        expect(getComputedStyle(dot).animationName !== 'none', row.id).toBe(row.pulsing);
      }
    } finally {
      unreadThreadIds.clear();
    }
  });

  test('a chat that stopped waiting for approval says so on its tab dot, in its peek and to screen readers', async () => {
    stoppedWaitingThreadIds.add('expired');
    stoppedWaitingThreadIds.add('expired-unseen');
    unreadThreadIds.add('expired-unseen');
    try {
      setOpenThreads([
        makeThread({ threadId: 'expired', title: 'Expired', status: 'ready' }),
        makeThread({ threadId: 'expired-unseen', title: 'Expired unseen', status: 'ready' }),
        makeThread({ threadId: 'cancelled', title: 'Cancelled', status: 'ready' }),
      ]);
      render(<Harness />);

      const expired = await screen.findByRole('tab', {
        name: /^Expired ?, Ready, stopped waiting for your approval$/,
      });
      expect(
        screen.getByRole('tab', {
          name: /^Expired unseen ?, Ready, stopped waiting for your approval, new activity$/,
        }),
      ).toBeDefined();
      const cancelled = screen.getByRole('tab', { name: /^Cancelled ?, Ready$/ });

      const expiredDot = expired.querySelector('[data-thread-state]');
      expect({
        attention: expiredDot?.getAttribute('data-thread-attention'),
        state: expiredDot?.getAttribute('data-thread-state'),
      }).toEqual({ attention: 'stopped-waiting', state: 'ready' });
      const cancelledDot = cancelled.querySelector('[data-thread-state]');
      expect(cancelledDot?.hasAttribute('data-thread-attention')).toBe(false);
      expect(cancelledDot?.getAttribute('data-thread-state')).toBe('ready');
      if (!expiredDot || !cancelledDot) throw new Error('Missing chat status');
      expectDotColor(expiredDot, '--warning');
      expectDotColor(cancelledDot, '--success');

      await page
        .getByRole('tab', { name: /^Expired ?, Ready, stopped waiting for your approval$/ })
        .hover();
      await screen.findByRole('tooltip');
      expect(visiblePeek('Expired')).toContain('Stopped waiting for your approval');
    } finally {
      stoppedWaitingThreadIds.clear();
      unreadThreadIds.clear();
    }
  });

  test('history stays reachable for live chats and reflects the active conversation', async () => {
    setOpenThreads([
      makeThread({
        threadId: 'live',
        title: 'Active work',
        agent: FIRST_AGENT,
        status: 'ready',
      }),
    ]);
    render(<Harness />);
    await screen.findByRole('tab', { name: /Active work/ });

    await page.getByRole('button', { name: 'Chat history', exact: true }).click();

    const row = screen.getByTestId('agent-thread-history-open-live');
    expect(row.getAttribute('aria-current')).toBe('true');
    expect(row.textContent).not.toContain('First Agent');
    expect(row.textContent).not.toContain('Ready');
  });

  test('covers the full narrow chat pane and restores focus on Escape', async () => {
    setOpenThreads([makeThread({ threadId: 'live', title: 'Live conversation' })]);

    render(<Harness />);
    await screen.findByRole('tab', { name: /Live conversation/ });
    const historyToggle = screen.getByRole('button', { name: 'Chat history' });
    await userEvent.click(historyToggle);

    const historyPanel = await screen.findByTestId('agent-thread-history-panel');
    expect(historyPanel.getAttribute('data-history-mode')).toBe('cover');
    const sessionSurface = screen.getByTestId('agent-panel-session-surface');
    const panelLayout = screen.getByTestId('agent-panel-layout');
    expect(sessionSurface.hasAttribute('inert')).toBe(true);
    expect(screen.getByTestId('agent-thread-history-surface').parentElement).toBe(panelLayout);
    expect(
      getComputedStyle(screen.getByTestId('agent-thread-history-surface')).getPropertyValue(
        '-webkit-app-region',
      ),
      'the cover sits over the draggable chat top bar, so it opts out of the window-drag region',
    ).toBe('no-drag');
    expect(screen.getByRole('tab', { name: /Live conversation/ })).toBeDefined();

    await userEvent.keyboard('{Escape}');

    expect(screen.queryByTestId('agent-thread-history-panel')).toBeNull();
    expect(sessionSurface.hasAttribute('inert')).toBe(false);
    expect(document.activeElement).toBe(historyToggle);
  });

  test('docks history in a wide chat pane and keeps it open after selection', async () => {
    setOpenThreads([
      makeThread({ threadId: 'alpha', title: 'Alpha' }),
      makeThread({ threadId: 'beta', title: 'Beta' }),
    ]);

    render(<Harness width={700} />);
    await screen.findByRole('tab', { name: /Alpha/ });
    await page.getByRole('button', { name: 'Chat history', exact: true }).click();

    const historyPanel = await screen.findByTestId('agent-thread-history-panel');
    expect(historyPanel.getAttribute('data-history-mode')).toBe('docked');
    expect(screen.getByTestId('agent-panel-session-surface').hasAttribute('inert')).toBe(false);
    const panelLayout = screen.getByTestId('agent-panel-layout');
    expect(screen.getByTestId('agent-panel-session-surface').parentElement).toBe(panelLayout);
    expect(screen.getByTestId('agent-thread-history-surface').parentElement).toBe(panelLayout);

    await page.getByTestId('agent-thread-history-open-beta').click();

    expect(screen.getByTestId('agent-thread-history-panel')).toBe(historyPanel);
    expect(screen.getByRole('tab', { name: /Beta/ }).getAttribute('aria-selected')).toBe('true');
  });

  test('keeps history search updates out of mounted chat transcripts', async () => {
    setOpenThreads([
      makeThread({ threadId: 'alpha', title: 'Alpha' }),
      makeThread({ threadId: 'beta', title: 'Beta' }),
      makeThread({ threadId: 'gamma', title: 'Gamma' }),
    ]);
    render(<Harness width={700} />);
    await screen.findByRole('tab', { name: /Alpha/ });
    await page.getByRole('button', { name: 'Chat history', exact: true }).click();
    renderThreadView.mockClear();

    await userEvent.type(screen.getByRole('searchbox', { name: 'Search chat history' }), 'xyz');

    expect(renderThreadView).not.toHaveBeenCalled();
  });

  test('closes docked history before shrinking the active chat', async () => {
    setOpenThreads([
      makeThread({ threadId: 'alpha', title: 'Alpha planning' }),
      makeThread({ threadId: 'beta', title: 'Beta review' }),
    ]);
    render(<Harness width={700} />);
    await screen.findByRole('tab', { name: /Alpha planning/ });
    await page.getByRole('button', { name: 'Chat history', exact: true }).click();
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search chat history' }), 'Alpha');

    screen.getByTestId('dock-container').style.width = '500px';

    await waitFor(() => expect(screen.queryByTestId('agent-thread-history-panel')).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Chat history' }));
    expect(screen.getByTestId('agent-panel-session-surface').hasAttribute('inert')).toBe(false);
    expect(screen.getByRole('tab', { name: /Beta review/ }).getAttribute('aria-selected')).toBe(
      'true',
    );

    screen.getByTestId('dock-container').style.width = '700px';
    await page.getByRole('button', { name: 'Chat history', exact: true }).click();
    const betaTab = screen.getByRole('tab', { name: /Beta review/ });
    act(() => betaTab.focus());
    expect(document.activeElement).toBe(betaTab);

    screen.getByTestId('dock-container').style.width = '500px';

    await waitFor(() => expect(screen.queryByTestId('agent-thread-history-panel')).toBeNull());
    expect(document.activeElement).toBe(betaTab);

    await page.getByRole('button', { name: 'Chat history', exact: true }).click();
    expect(screen.getByTestId('agent-thread-history-panel').dataset.historyMode).toBe('cover');
    screen.getByTestId('dock-container').style.width = '700px';

    await waitFor(() =>
      expect(screen.getByTestId('agent-thread-history-panel').dataset.historyMode).toBe('docked'),
    );
    expect(
      screen.getByRole('searchbox', { name: 'Search chat history' }).getAttribute('value'),
    ).toBe('Alpha');
    expect(screen.getByRole('tab', { name: /Beta review/ }).getAttribute('aria-selected')).toBe(
      'true',
    );
  });

  test('does not reopen history when the hidden agents pane is revealed', async () => {
    const control = makeControl();
    setOpenThreads([makeThread({ threadId: 'alpha', title: 'Alpha planning' })]);
    render(<Harness control={control} />);
    await screen.findByRole('tab', { name: /Alpha planning/ });
    await page.getByRole('button', { name: 'Chat history', exact: true }).click();
    expect(screen.getByTestId('agent-thread-history-panel')).toBeDefined();

    act(() => control.current?.setVisible(false));
    await waitFor(() => expect(screen.queryByTestId('agent-thread-history-panel')).toBeNull());
    act(() => control.current?.setVisible(true));

    expect(screen.queryByTestId('agent-thread-history-panel')).toBeNull();
  });

  test('does not mark covered transcript activity viewed until history closes', async () => {
    setOpenThreads([makeThread({ threadId: 'live', title: 'Live', lastActivityAt: 1 })]);

    render(<Harness />);
    await screen.findByRole('tab', { name: /Live/ });
    await waitFor(() => expect(markThreadViewed).toHaveBeenCalledWith('live'));
    markThreadViewed.mockClear();

    await page.getByRole('button', { name: 'Chat history', exact: true }).click();
    act(() => {
      setOpenThreads([makeThread({ threadId: 'live', title: 'Live', lastActivityAt: 2 })]);
    });

    expect(markThreadViewed).not.toHaveBeenCalled();

    await page.getByRole('button', { name: 'Back', exact: true }).click();

    await waitFor(() => expect(markThreadViewed).toHaveBeenCalledWith('live'));
  });

  test('launches New chat from history through the existing launcher and dismisses cover', async () => {
    setDetectedRegisteredAgentSuggestions([FIRST_AGENT]);
    registerAgent(FIRST_AGENT);
    setOpenThreads([makeThread({ threadId: 'live', title: 'Live' })]);
    render(<Harness />);
    await screen.findByRole('tab', { name: /Live/ });
    await page.getByRole('button', { name: 'Chat history', exact: true }).click();
    const historyPanel = screen.getByTestId('agent-thread-history-panel');
    const newChat = within(historyPanel).getByTestId('terminal-new-chat');

    expect(newChat.textContent).toContain('New chat');
    await userEvent.click(newChat);

    const [launchRequest] = launchAgentThread.mock.calls[0];
    expect(launchRequest.agent).toEqual({ source: FIRST_AGENT.source, id: FIRST_AGENT.id });
    expect(launchRequest.prompt ?? null).toEqual(null);
    expect(launchRequest.documentPath ?? null).toEqual(null);
    expect(launchRequest.titleHint ?? null).toEqual(null);
    expect(launchRequest.stageDraft ?? null).toEqual(null);
    expect(launchRequest.attachments).toEqual(undefined);
    expect(launchRequest.attachmentDraftId).toEqual(undefined);
    expect(launchRequest.onFailure).toEqual(expect.any(Function));
    expect(launchRequest.onCreated).toEqual(expect.any(Function));
    expect(screen.queryByTestId('agent-thread-history-panel')).toBeNull();
  });

  test('history search survives toggles and clears when the thread project scope changes', async () => {
    setOpenThreads([
      makeThread({ threadId: 'alpha', title: 'Alpha plan' }),
      makeThread({ threadId: 'beta', title: 'Beta plan' }),
    ]);
    render(<Harness />);
    await screen.findByRole('tab', { name: /Alpha plan/ });

    await page.getByRole('button', { name: 'Chat history', exact: true }).click();
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search chat history' }), 'Alpha');
    expect(screen.queryByTestId('agent-thread-history-open-beta')).toBeNull();
    await userEvent.keyboard('{Escape}');
    await page.getByRole('button', { name: 'Chat history', exact: true }).click();
    expect(
      (screen.getByRole('searchbox', { name: 'Search chat history' }) as HTMLInputElement).value,
    ).toBe('Alpha');

    act(() => setThreadScope('ws://project-b/collab/thread'));

    expect(
      (screen.getByRole('searchbox', { name: 'Search chat history' }) as HTMLInputElement).value,
    ).toBe('');
    expect(screen.getByTestId('agent-thread-history-open-beta')).toBeDefined();
  });

  test('empty history remains reachable and explains the empty collection', async () => {
    render(<Harness />);

    await page.getByRole('button', { name: 'Chat history', exact: true }).click();

    expect(screen.getByRole('heading', { name: 'No chats yet.' })).toBeDefined();
  });

  test('history and tabs share selection without reordering or lifecycle operations', async () => {
    setOpenThreads([
      makeThread({ threadId: 'a', title: 'Alpha', agent: FIRST_AGENT }),
      makeThread({ threadId: 'b', title: 'Beta', agent: SECOND_AGENT }),
    ]);
    render(<Harness />);
    await screen.findByRole('tab', { name: /Alpha/ });
    const betaTab = await screen.findByRole('tab', { name: /Beta/ });
    const initialOrder = tabTitles();

    await page.getByRole('tab', { name: /Alpha/ }).click();
    await page.getByRole('button', { name: 'Chat history', exact: true }).click();
    expect(screen.getByTestId('agent-thread-history-open-a').getAttribute('aria-current')).toBe(
      'true',
    );
    await page.getByTestId('agent-thread-history-open-b').click();
    expect(betaTab.getAttribute('aria-selected')).toBe('true');

    await page.getByRole('tab', { name: /Alpha/ }).click();
    await page.getByRole('button', { name: 'Chat history', exact: true }).click();
    expect(screen.getByTestId('agent-thread-history-open-a').getAttribute('aria-current')).toBe(
      'true',
    );
    expect(tabTitles()).toEqual(initialOrder);
    expect(openArchivedThread).not.toHaveBeenCalled();
    expect(closeThread).not.toHaveBeenCalled();
    expect(deleteThread).not.toHaveBeenCalled();
  });

  test('history switching preserves the mounted conversation views and draft input', async () => {
    setOpenThreads([
      makeThread({ threadId: 'a', title: 'Alpha' }),
      makeThread({ threadId: 'b', title: 'Beta' }),
    ]);
    render(<Harness />);
    await screen.findByRole('tab', { name: /Alpha/ });
    await screen.findByRole('tab', { name: /Beta/ });
    await page.getByRole('tab', { name: /Alpha/ }).click();
    const alphaView = document.querySelector<HTMLElement>('[data-thread-id="a"]');
    const alphaComposer = alphaView?.querySelector<HTMLTextAreaElement>(
      '[data-testid="agent-thread-composer"]',
    );
    expect(alphaView).not.toBeNull();
    expect(alphaComposer).not.toBeNull();
    await page.getByRole('textbox', { name: 'Message' }).fill('unfinished thought');

    await page.getByRole('button', { name: 'Chat history', exact: true }).click();
    await page.getByTestId('agent-thread-history-open-b').click();
    await page.getByRole('button', { name: 'Chat history', exact: true }).click();
    await page.getByTestId('agent-thread-history-open-a').click();

    expect(document.querySelector('[data-thread-id="a"]')).toBe(alphaView);
    expect(alphaComposer?.value).toBe('unfinished thought');
    expect(lastThreadViewActive('a')).toBe(true);
    expect(lastThreadViewActive('b')).toBe(false);
  });

  test('Ask AI targets the conversation selected from history', async () => {
    setOpenThreads([
      makeThread({ threadId: 'a', title: 'Alpha' }),
      makeThread({ threadId: 'b', title: 'Beta' }),
    ]);
    render(
      <>
        <button
          type="button"
          onClick={() => requestActiveTerminalInput('Use this selection', { submit: false })}
        >
          Ask AI
        </button>
        <Harness />
      </>,
    );
    await screen.findByRole('tab', { name: /Alpha/ });
    await page.getByRole('button', { name: 'Chat history', exact: true }).click();
    await page.getByTestId('agent-thread-history-open-b').click();

    const staged: string[] = [];
    const stopStaging = subscribeStagedThreadDraft('b', (text) => {
      staged.push(text);
      return true;
    });
    await page.getByRole('button', { name: 'Chat history', exact: true }).click();
    onTestFinished(stopStaging);
    await page.getByRole('button', { name: 'Ask AI', exact: true }).click();
    expect(screen.queryByTestId('agent-thread-history-panel')).toBeNull();
    expect(document.activeElement).toBe(
      document
        .querySelector('[data-thread-id="b"]')
        ?.querySelector('[data-testid="agent-thread-composer"]'),
    );
    expect(staged).toEqual(['Use this selection']);
  });

  test('without an explicit default the primary reads "Start an agent" and opens Settings', async () => {
    render(<Harness />);

    const button = await screen.findByTestId('terminal-new-chat');
    expect(button.getAttribute('aria-label')).toBe('Start an agent');
    await userEvent.click(button);

    expect(launchAgentThread).not.toHaveBeenCalled();
    expect(agentSetup.open).toHaveBeenCalledWith('agent-connections');
  });

  test('the tab list mirrors the store: add + remove', async () => {
    render(<Harness />);
    setOpenThreads([makeThread({ threadId: 't1', title: 'One' })]);
    await screen.findByRole('tab', { name: /One/ });

    setOpenThreads([
      makeThread({ threadId: 't1', title: 'One' }),
      makeThread({ threadId: 't2', title: 'Two' }),
    ]);
    await screen.findByRole('tab', { name: /Two/ });

    setOpenThreads([makeThread({ threadId: 't2', title: 'Two' })]);
    await waitFor(() => expect(screen.queryByRole('tab', { name: /One/ })).toBeNull());
    expect(screen.getByRole('tab', { name: /Two/ })).toBeDefined();
  });

  test('the appendable-session signal names the ACTIVE tab, not the previous one', async () => {
    render(<Harness />);
    setOpenThreads([makeThread({ threadId: 't1', title: 'One', agent: FIRST_AGENT })]);
    await screen.findByRole('tab', { name: /One/ });
    await waitFor(() => expect(getReusableSession()?.label).toBe('First Agent'));

    setOpenThreads([
      makeThread({ threadId: 't1', title: 'One', agent: FIRST_AGENT }),
      makeThread({ threadId: 't2', title: 'Two', agent: SECOND_AGENT }),
    ]);
    await screen.findByRole('tab', { name: /Two/ });

    await waitFor(() => expect(getReusableSession()?.label).toBe('Second Agent'));
    expect(getReusableSession()).toMatchObject({ id: 't2', kind: 'thread', agentId: 'a2' });
  });

  test('closing a thread tab archives it via the client (not a local remove)', async () => {
    render(<Harness />);
    setOpenThreads([makeThread({ threadId: 't1', title: 'Doomed' })]);
    await screen.findByRole('tab', { name: /Doomed/ });

    await page.getByRole('button', { name: 'Close Doomed', exact: true }).click();

    expect(closeThread).toHaveBeenCalledTimes(1);
    expect(closeThread).toHaveBeenCalledWith('t1');
  });

  test('renaming a thread tab routes to the server rename', async () => {
    render(<Harness />);
    setOpenThreads([makeThread({ threadId: 't1', title: 'Old name' })]);
    await screen.findByRole('tab', { name: /Old name/ });

    await page.getByRole('tab', { name: /Old name/ }).dblClick();
    const input = page.getByRole('textbox', { name: /Rename/ });
    await input.fill('New name');
    await expect.element(input).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    await waitFor(() => expect(renameThread).toHaveBeenCalledWith('t1', 'New name'));
  });

  test('a newly live thread reveals a hidden dock (auto-reveal)', async () => {
    const onVisibleChange = vi.fn((_v: boolean) => {});
    render(<Harness initialVisible={false} onVisibleChange={onVisibleChange} />);

    setOpenThreads([makeThread({ threadId: 't1', title: 'Fresh' })]);

    await waitFor(() => expect(onVisibleChange).toHaveBeenCalledWith(true));
  });

  test('a chat started from a comment opens as a tab behind the chat you are in', async () => {
    render(<Harness />);
    setOpenThreads([makeThread({ threadId: 't1', title: 'Current' })]);
    await waitFor(() =>
      expect(screen.getByRole('tab', { name: /Current/ }).getAttribute('aria-selected')).toBe(
        'true',
      ),
    );

    useSessionClock();
    setOpenThreads([
      makeThread({ threadId: 't1', title: 'Current' }),
      makeThread({ threadId: 't2', title: 'From a comment', commentThreadId: 'thread-1' }),
    ]);
    await act(async () => {});
    const background = screen.getByRole('tab', { name: /From a comment/ });
    await advanceTime(50);

    expect(background.getAttribute('aria-selected')).toBe('false');
    expect(screen.getByRole('tab', { name: /Current/ }).getAttribute('aria-selected')).toBe('true');
  });

  test('a chat started from a comment does not reveal a hidden dock', async () => {
    useSessionClock();
    const onVisibleChange = vi.fn((_v: boolean) => {});
    render(<Harness initialVisible={false} onVisibleChange={onVisibleChange} />);

    setOpenThreads([
      makeThread({ threadId: 't1', title: 'From a comment', commentThreadId: 'thread-1' }),
    ]);
    await act(async () => {});
    expect(screen.getByRole('tab', { name: /From a comment/, hidden: true })).toBeDefined();
    await advanceTime(50);

    expect(onVisibleChange).not.toHaveBeenCalled();
  });

  test('Open chat on a comment brings its chat to the front of a hidden dock', async () => {
    const onVisibleChange = vi.fn((_v: boolean) => {});
    render(<Harness initialVisible={false} onVisibleChange={onVisibleChange} />);
    setOpenThreads([
      makeThread({ threadId: 't1', title: 'Current' }),
      makeThread({ threadId: 't2', title: 'From a comment', commentThreadId: 'thread-1' }),
    ]);
    await screen.findByRole('tab', { name: /From a comment/, hidden: true });

    act(() => requestOpenAgentChat('t2', CHAT_HOST));

    await waitFor(() =>
      expect(
        screen.getByRole('tab', { name: /From a comment/ }).getAttribute('aria-selected'),
      ).toBe('true'),
    );
    expect(onVisibleChange).toHaveBeenCalledWith(true);
  });

  test('Open chat on a comment whose chat has finished reopens it in front', async () => {
    render(<Harness />);
    setOpenThreads([makeThread({ threadId: 't1', title: 'Current' })]);
    setArchivedThreads([
      makeThread({
        threadId: 't2',
        title: 'Finished request',
        commentThreadId: 'thread-1',
        archived: true,
      }),
    ]);
    await screen.findByRole('tab', { name: /Current/ });

    act(() => requestOpenAgentChat('t2', CHAT_HOST));

    await waitFor(() =>
      expect(
        screen.getByRole('tab', { name: /Finished request/ }).getAttribute('aria-selected'),
      ).toBe('true'),
    );
    expect(openArchivedThread).toHaveBeenCalledWith('t2', expect.any(Number));
  });

  test('a finished chat started from a comment, picked from history, opens in front', async () => {
    render(<Harness />);
    setOpenThreads([makeThread({ threadId: 't1', title: 'Current' })]);
    setArchivedThreads([
      makeThread({
        threadId: 't2',
        title: 'Finished request',
        commentThreadId: 'thread-1',
        archived: true,
      }),
    ]);
    await screen.findByRole('tab', { name: /Current/ });

    await page.getByRole('button', { name: 'Chat history', exact: true }).click();
    await page.getByTestId('agent-thread-history-open-t2').click();

    await waitFor(() =>
      expect(
        screen.getByRole('tab', { name: /Finished request/ }).getAttribute('aria-selected'),
      ).toBe('true'),
    );
  });

  test('Open chat on a comment whose chat another window started looks the chat up first', async () => {
    render(<Harness />);
    setOpenThreads([makeThread({ threadId: 't1', title: 'Current' })]);
    await screen.findByRole('tab', { name: /Current/ });
    onRefreshThreads = () =>
      setArchivedThreads([
        makeThread({
          threadId: 't9',
          title: 'Elsewhere',
          commentThreadId: 'thread-1',
          archived: true,
        }),
      ]);

    try {
      act(() => requestOpenAgentChat('t9', CHAT_HOST));

      await waitFor(() =>
        expect(screen.getByRole('tab', { name: /Elsewhere/ }).getAttribute('aria-selected')).toBe(
          'true',
        ),
      );
    } finally {
      onRefreshThreads = () => {};
    }
  });

  test('a thread seeded by a visible Chat does not reopen Chat after the user switches away', async () => {
    setInitialRosterIds(new Set());
    setDetectedRegisteredAgentSuggestions([FIRST_AGENT]);
    const control = makeControl();
    const onVisibleChange = vi.fn((_v: boolean) => {});
    render(<Harness initialVisible={false} onVisibleChange={onVisibleChange} control={control} />);

    act(() => control.current?.setVisible(true));
    await waitFor(() => expect(launchAgentThread).toHaveBeenCalledTimes(1));
    act(() => control.current?.setVisible(false));
    act(() =>
      setOpenThreads([makeThread({ threadId: 'seeded', title: 'Seeded', agent: FIRST_AGENT })]),
    );

    expect(onVisibleChange).not.toHaveBeenCalledWith(true);
    expect(await screen.findByRole('tab', { name: /Seeded/ })).toBeDefined();
  });

  test('an archived-only backlog does NOT auto-reveal the dock', async () => {
    useSessionClock();
    const onVisibleChange = vi.fn((_v: boolean) => {});
    render(<Harness initialVisible={false} onVisibleChange={onVisibleChange} />);

    setOpenThreads([makeThread({ threadId: 't1', title: 'History', archived: true })]);

    await advanceTime(50);
    expect(onVisibleChange).not.toHaveBeenCalled();
  });

  test('a live thread already in the roster at first render does NOT auto-reveal the dock', async () => {
    const onVisibleChange = vi.fn((_v: boolean) => {});
    setOpenThreads([makeThread({ threadId: 't1', title: 'Pre-existing' })]);

    render(<Harness initialVisible={false} onVisibleChange={onVisibleChange} />);
    await screen.findByRole('tab', { name: /Pre-existing/ });

    expect(onVisibleChange).not.toHaveBeenCalled();
  });

  test('a live thread injected before host mount reveals a hidden dock after an empty roster', async () => {
    const onVisibleChange = vi.fn((_v: boolean) => {});
    setInitialRosterIds(new Set());
    setOpenThreads([makeThread({ threadId: 'injected-1', title: 'Injected' })]);

    render(<Harness initialVisible={false} onVisibleChange={onVisibleChange} />);
    await screen.findByRole('tab', { name: /Injected/ });

    await waitFor(() => expect(onVisibleChange).toHaveBeenCalledWith(true));
  });

  test('a live thread injected before the roster arrives reveals a hidden dock once the roster omits it', async () => {
    const onVisibleChange = vi.fn((_v: boolean) => {});
    setOpenThreads([makeThread({ threadId: 'injected-1', title: 'Injected' })]);

    render(<Harness initialVisible={false} onVisibleChange={onVisibleChange} />);
    await screen.findByRole('tab', { name: /Injected/ });
    expect(onVisibleChange).not.toHaveBeenCalled();

    act(() => setInitialRosterIds(new Set()));

    expect(onVisibleChange).toHaveBeenCalledWith(true);
  });

  test('a live thread present before the roster arrives stays hidden once the roster restores it', async () => {
    const onVisibleChange = vi.fn((_v: boolean) => {});
    setOpenThreads([makeThread({ threadId: 'injected-1', title: 'Injected' })]);

    render(<Harness initialVisible={false} onVisibleChange={onVisibleChange} />);
    await screen.findByRole('tab', { name: /Injected/ });

    act(() => setInitialRosterIds(new Set(['injected-1'])));

    expect(onVisibleChange).not.toHaveBeenCalled();
  });

  test('revealing the dock focuses the active session', async () => {
    const control = makeControl();
    setOpenThreads([makeThread({ threadId: 't1', title: 'Pre-existing' })]);
    render(<Harness initialVisible={false} control={control} />);
    await screen.findByTestId('thread-view');
    act(() => {
      (document.activeElement as HTMLElement | null)?.blur?.();
    });
    expect(document.activeElement).not.toBe(screen.getByTestId('agent-thread-composer'));

    act(() => {
      control.current?.setVisible(true);
    });

    expect(document.activeElement).toBe(screen.getByTestId('agent-thread-composer'));
  });

  test('revealing the dock focuses the active tab while its composer is disabled', async () => {
    const control = makeControl();
    threadComposerDisabled = true;
    setOpenThreads([makeThread({ threadId: 't1', title: 'Connecting' })]);
    render(<Harness initialVisible={false} control={control} />);
    await screen.findByTestId('thread-view');

    act(() => {
      control.current?.setVisible(true);
    });

    expect(document.activeElement).toBe(screen.getByRole('tab', { name: /Connecting/ }));
  });

  test('on the Cloud web app an empty sessions dock says no agents are enabled without a Configure agents button', async () => {
    agentSetup.offered = false;
    onTestFinished(() => {
      agentSetup.offered = true;
    });
    const control = makeControl();
    setInitialRosterIds(new Set());
    render(<Harness initialVisible initialShowing={false} control={control} />);

    expect(await screen.findByText('No agents enabled.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Configure agents' })).toBeNull();
  });

  test('an actionable empty reveal focuses Configure agents despite earlier controls', async () => {
    const control = makeControl();
    setInitialRosterIds(new Set());
    render(<Harness initialVisible initialShowing={false} control={control} />);

    const action = await screen.findByRole('button', { name: 'Configure agents' });
    const hostElement = screen.getByTestId('dock-container').firstElementChild;
    expect(hostElement).toBeInstanceOf(HTMLElement);
    const disqualified = document.createElement('button');
    disqualified.disabled = true;
    disqualified.setAttribute('aria-label', 'Disabled earlier action');
    const unrelated = document.createElement('button');
    unrelated.setAttribute('aria-label', 'Earlier unrelated action');
    hostElement?.prepend(unrelated);
    hostElement?.prepend(disqualified);

    try {
      act(() => control.current?.setShowing(true));

      await waitFor(() => expect(document.activeElement).toBe(action));
    } finally {
      disqualified.remove();
      unrelated.remove();
    }
  });

  test('an empty reveal does not steal focus from the Editor pane header', async () => {
    const control = makeControl();
    render(<Harness initialVisible initialShowing={false} control={control} />);
    await screen.findByTestId('sessions-dock-empty');

    await withUsableEditorHeader(async (outside) => {
      expect(document.activeElement).toBe(outside);
      act(() => control.current?.setShowing(true));
      await act(async () => {});

      expect(document.activeElement).toBe(outside);
    });
  });

  test('a user reveal requested before the host mounts still focuses the empty Agents surface', async () => {
    const control = makeControl();
    setInitialRosterIds(new Set());
    render(
      <Harness
        initialVisible
        initialShowing={false}
        focusRevealRequestNonce={1}
        control={control}
      />,
    );
    const action = await screen.findByRole('button', { name: 'Configure agents' });
    await withUsableEditorHeader(async () => {
      act(() => control.current?.setShowing(true));
      await waitFor(() => expect(document.activeElement).toBe(action));
    });
  });

  test('an empty reveal keeps the Editor pane header focused when a session arrives later', async () => {
    useSessionClock();
    const control = makeControl();
    render(<Harness initialVisible={false} control={control} />);
    await withUsableEditorHeader(async (outside) => {
      act(() => control.current?.setVisible(true));
      expect(screen.getByTestId('sessions-dock-empty')).toBeDefined();
      expect(document.activeElement).toBe(outside);

      act(() => setOpenThreads([makeThread({ threadId: 'arrived', title: 'Arrived' })]));

      expect(screen.getByRole('tab', { name: /Arrived/ })).toBeDefined();
      await act(async () => {});
      act(() => vi.advanceTimersByTime(5_000));
      await act(async () => {});
      expect(document.activeElement).toBe(outside);
    });
  });

  test('a content-less empty reveal focuses the named new-chat fallback despite earlier controls', async () => {
    const control = makeControl();
    setDetectedRegisteredAgentSuggestions([FIRST_AGENT]);
    setInitialRosterIds(new Set(['t1']));
    setOpenThreads([makeThread({ threadId: 't1', title: 'Restored' })]);
    render(<Harness initialVisible initialShowing={false} control={control} />);
    await screen.findByTestId('thread-view');

    act(() => setOpenThreads([]));
    await waitFor(() => expect(screen.getByTestId('sessions-dock-empty').textContent).toBe(''));

    const fallback = screen.getByRole('button', { name: 'New chat' });
    const hostElement = screen.getByTestId('dock-container').firstElementChild;
    expect(hostElement).toBeInstanceOf(HTMLElement);
    const disqualified = document.createElement('button');
    disqualified.tabIndex = -1;
    disqualified.setAttribute('aria-label', 'Unfocusable earlier action');
    const unrelated = document.createElement('button');
    unrelated.setAttribute('aria-label', 'Earlier unrelated action');
    hostElement?.prepend(unrelated);
    hostElement?.prepend(disqualified);

    try {
      act(() => control.current?.setShowing(true));

      await waitFor(() => expect(document.activeElement).toBe(fallback));
    } finally {
      disqualified.remove();
      unrelated.remove();
    }
  });

  test('an empty reveal upgrades its focus landing when a session arrives', async () => {
    const control = makeControl();
    render(<Harness initialVisible={false} control={control} />);

    act(() => {
      control.current?.setVisible(true);
    });
    await screen.findByTestId('sessions-dock-empty');

    const host = screen.getByTestId('dock-container');
    await waitFor(() => expect(host.contains(document.activeElement)).toBe(true));
    const emptyLanding = document.activeElement;
    expect(emptyLanding).not.toBeNull();
    await act(async () => {});
    expect(document.activeElement).toBe(emptyLanding);

    act(() => {
      setOpenThreads([makeThread({ threadId: 't1', title: 'Arrived' })]);
    });

    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('agent-thread-composer')),
    );
  });

  test('an empty reveal retries a missed session handoff without another mutation', async () => {
    const control = makeControl();
    render(<Harness initialVisible={false} control={control} />);

    act(() => {
      control.current?.setVisible(true);
    });
    await screen.findByTestId('sessions-dock-empty');

    const host = screen.getByTestId('dock-container');
    await waitFor(() => expect(host.contains(document.activeElement)).toBe(true));

    const originalFocus = HTMLElement.prototype.focus;
    let composerMissed = false;
    let tabMissed = false;
    const focusSpy = vi
      .spyOn(HTMLElement.prototype, 'focus')
      .mockImplementation(function focusWithOneHandoffMiss(
        this: HTMLElement,
        options?: FocusOptions,
      ) {
        if (this.matches('[data-testid="agent-thread-composer"]') && !composerMissed) {
          composerMissed = true;
          return;
        }
        if (this.matches('[role="tab"][data-tab-id="t1"]') && composerMissed && !tabMissed) {
          tabMissed = true;
          return;
        }
        originalFocus.call(this, options);
      });

    try {
      act(() => {
        setOpenThreads([makeThread({ threadId: 't1', title: 'Arrived' })]);
      });

      await waitFor(() => expect(tabMissed).toBe(true));
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByTestId('agent-thread-composer')),
      );
    } finally {
      focusSpy.mockRestore();
    }
  });

  test('a reveal focus retry cannot move focus after its deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const control = makeControl();
    const queuedFrames: Array<{ id: number; callback: FrameRequestCallback }> = [];
    let nextFrameId = 0;
    const frameSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      nextFrameId += 1;
      queuedFrames.push({ id: nextFrameId, callback });
      return nextFrameId;
    });
    const cancelFrameSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    threadViewHeld = true;
    setOpenThreads([makeThread({ threadId: 't1', title: 'Pre-existing' })]);
    render(<Harness initialVisible={false} control={control} />);
    await act(async () => {});
    const outside = document.body.appendChild(document.createElement('button'));
    outside.textContent = 'Outside';
    outside.focus();

    let allowTargetLanding = false;
    let attempted = false;
    const originalFocus = HTMLElement.prototype.focus;
    const focusSpy = vi
      .spyOn(HTMLElement.prototype, 'focus')
      .mockImplementation(function holdRevealTarget(this: HTMLElement, options?: FocusOptions) {
        if (
          !allowTargetLanding &&
          this.matches('[role="tab"], [data-testid="agent-thread-composer"]')
        ) {
          attempted = true;
          return;
        }
        originalFocus.call(this, options);
      });

    try {
      act(() => {
        control.current?.setVisible(true);
      });
      expect(attempted).toBe(true);
      const retry = queuedFrames.at(-1);
      if (!retry) throw new Error('No session focus retry scheduled');

      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      allowTargetLanding = true;
      act(() => {
        retry.callback(0);
      });

      expect(document.activeElement).toBe(outside);
      expect(cancelFrameSpy).toHaveBeenCalledWith(retry.id);
    } finally {
      focusSpy.mockRestore();
      cancelFrameSpy.mockRestore();
      frameSpy.mockRestore();
      outside.remove();
    }
  });

  test('a same-batch reveal and session arrival leaves no competing focus transfer queued', async () => {
    const control = makeControl();
    render(<Harness initialVisible={false} control={control} />);
    const outside = document.body.appendChild(document.createElement('input'));
    const pendingMicrotasks: VoidFunction[] = [];
    const microtaskSpy = vi
      .spyOn(globalThis, 'queueMicrotask')
      .mockImplementation((callback) => pendingMicrotasks.push(callback));

    try {
      act(() => {
        control.current?.setVisible(true);
        setOpenThreads([makeThread({ threadId: 't1', title: 'Arrived' })]);
      });
      await screen.findByTestId('agent-thread-composer');

      outside.focus();
      expect(document.activeElement).toBe(outside);

      act(() => {
        while (pendingMicrotasks.length > 0) pendingMicrotasks.shift()?.();
      });
      await act(async () => {});

      expect(document.activeElement).toBe(outside);
    } finally {
      microtaskSpy.mockRestore();
      outside.remove();
    }
  });

  test('a same-batch pending handoff keeps later focus moves from a competing arrival', async () => {
    const control = makeControl();
    const outside = document.body.appendChild(document.createElement('button'));
    outside.textContent = 'Outside';
    threadViewHeld = true;
    setOpenThreads([makeThread({ threadId: 't0', title: 'Already open' })]);
    render(<Harness initialVisible control={control} />);
    const firstTab = await screen.findByRole('tab', { name: /Already open/ });
    await waitFor(() => expect(document.activeElement).toBe(firstTab));
    act(() => control.current?.setShowing(false));
    act(() => outside.focus());

    const pendingMicrotasks: VoidFunction[] = [];
    const queuedFrames: FrameRequestCallback[] = [];
    let nextFrameId = 0;
    let allowTargetLanding = false;
    let firstTargetAttempted = false;
    const originalFocus = HTMLElement.prototype.focus;
    const microtaskSpy = vi
      .spyOn(globalThis, 'queueMicrotask')
      .mockImplementation((callback) => pendingMicrotasks.push(callback));
    const frameSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      queuedFrames.push(callback);
      nextFrameId += 1;
      return nextFrameId;
    });
    const focusSpy = vi
      .spyOn(HTMLElement.prototype, 'focus')
      .mockImplementation(function holdRevealTarget(this: HTMLElement, options?: FocusOptions) {
        if (!allowTargetLanding) {
          if (this.matches('[role="tab"]')) {
            if (this.dataset.tabId === 't1') firstTargetAttempted = true;
            return;
          }
          if (this.dataset.testid === 'terminal-new-chat') return;
        }
        originalFocus.call(this, options);
      });

    try {
      act(() => {
        control.current?.setShowing(true);
        setOpenThreads([
          makeThread({ threadId: 't0', title: 'Already open' }),
          makeThread({ threadId: 't1', title: 'Reveal arrival' }),
        ]);
      });
      await screen.findByRole('tab', { name: /Reveal arrival/ });
      await act(async () => {});
      expect(document.activeElement).toBe(outside);
      expect(firstTargetAttempted).toBe(true);
      expect(queuedFrames.length).toBeGreaterThan(0);

      act(() => {
        setOpenThreads([
          makeThread({ threadId: 't0', title: 'Already open' }),
          makeThread({ threadId: 't1', title: 'Reveal arrival' }),
          makeThread({ threadId: 't2', title: 'Later arrival' }),
        ]);
      });
      const ownedTargetTab = await screen.findByRole('tab', { name: /Later arrival/ });
      await act(async () => {});

      allowTargetLanding = true;
      act(() => {
        for (const callback of queuedFrames.splice(0)) callback(0);
      });
      expect(document.activeElement).toBe(ownedTargetTab);

      act(() => outside.focus());
      expect(document.activeElement).toBe(outside);

      act(() => {
        while (pendingMicrotasks.length > 0) pendingMicrotasks.shift()?.();
      });

      expect(document.activeElement).toBe(outside);
    } finally {
      focusSpy.mockRestore();
      frameSpy.mockRestore();
      microtaskSpy.mockRestore();
      outside.remove();
    }
  });

  test.each(['inside', 'outside'] as const)(
    'a session arriving after an empty reveal does not steal focus moved %s the host',
    async (targetLocation) => {
      const control = makeControl();
      render(<Harness initialVisible={false} control={control} />);

      act(() => {
        control.current?.setVisible(true);
      });
      await screen.findByTestId('sessions-dock-empty');

      const host = screen.getByTestId('dock-container');
      await waitFor(() => expect(host.contains(document.activeElement)).toBe(true));
      const emptyLanding = document.activeElement;
      const focusTarget =
        targetLocation === 'inside'
          ? Array.from(host.querySelectorAll<HTMLElement>('button:not(:disabled)')).find(
              (candidate) => candidate !== emptyLanding && candidate.tabIndex >= 0,
            )
          : document.body.appendChild(document.createElement('input'));
      expect(focusTarget).toBeDefined();

      try {
        focusTarget?.focus();
        expect(document.activeElement).toBe(focusTarget);

        act(() => {
          setOpenThreads([makeThread({ threadId: 't1', title: 'Arrived' })]);
        });
        await screen.findByTestId('agent-thread-composer');
        await act(async () => {});

        expect(document.activeElement).toBe(focusTarget);
      } finally {
        if (targetLocation === 'outside') focusTarget?.remove();
      }
    },
  );

  test('hiding the dock while focus is inside it hands focus back to the editor', async () => {
    const onRequestEditorFocus = vi.fn(() => {});
    const control = makeControl();
    setOpenThreads([makeThread({ threadId: 't1', title: 'Pre-existing' })]);
    render(<Harness control={control} onRequestEditorFocus={onRequestEditorFocus} />);
    await screen.findByTestId('thread-view');
    act(() => {
      screen.getByRole('tab', { name: /Pre-existing/ }).focus();
    });
    onRequestEditorFocus.mockClear();

    act(() => control.current?.setVisible(false));

    expect(onRequestEditorFocus).toHaveBeenCalled();
  });

  test('revealing the dock before the thread view loads focuses the session when it arrives', async () => {
    const control = makeControl();
    threadViewHeld = true;
    setOpenThreads([makeThread({ threadId: 't1', title: 'Pre-existing' })]);
    render(<Harness initialVisible={false} control={control} />);
    await act(async () => {});

    act(() => {
      control.current?.setVisible(true);
    });
    expect(screen.queryByTestId('agent-thread-composer')).toBeNull();

    threadViewHeld = false;
    act(() => {
      control.current?.rerender();
    });

    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('agent-thread-composer')),
    );
  });

  test('a late-arriving thread view does not steal focus from elsewhere', async () => {
    const control = makeControl();
    threadViewHeld = true;
    setOpenThreads([makeThread({ threadId: 't1', title: 'Pre-existing' })]);
    render(<Harness initialVisible={false} control={control} />);
    await act(async () => {});

    act(() => {
      control.current?.setVisible(true);
    });
    const outside = document.createElement('input');
    document.body.appendChild(outside);
    onTestFinished(() => outside.remove());
    outside.focus();
    expect(document.activeElement).toBe(outside);

    threadViewHeld = false;
    act(() => {
      control.current?.rerender();
    });
    await screen.findByTestId('thread-view');

    expect(document.activeElement).toBe(outside);
  });

  test('a late-arriving thread view lands focus on the next mutation after the user defocuses', async () => {
    const control = makeControl();
    threadViewHeld = true;
    setOpenThreads([makeThread({ threadId: 't1', title: 'Pre-existing' })]);
    render(<Harness initialVisible={false} control={control} />);
    await act(async () => {});

    act(() => {
      control.current?.setVisible(true);
    });
    const outside = document.createElement('input');
    document.body.appendChild(outside);
    outside.focus();

    threadViewHeld = false;
    act(() => {
      control.current?.rerender();
    });
    await screen.findByTestId('thread-view');
    expect(document.activeElement).toBe(outside);

    outside.blur();
    threadViewHeld = true;
    act(() => {
      control.current?.rerender();
    });
    threadViewHeld = false;
    act(() => {
      control.current?.rerender();
    });

    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('agent-thread-composer')),
    );
    outside.remove();
  });

  test('a reveal that reaches the fallback tab retires without a warning at the deadline', async () => {
    useSessionClock();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const control = makeControl();
    threadViewHeld = true;
    setOpenThreads([makeThread({ threadId: 't1', title: 'Pre-existing' })]);
    render(<Harness initialVisible={false} control={control} />);
    await act(async () => {});

    try {
      act(() => {
        control.current?.setVisible(true);
      });
      expect(document.activeElement).toBe(screen.getByRole('tab', { name: /Pre-existing/ }));
      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(
        warnSpy.mock.calls.some((call) =>
          String(call[0]).includes('reveal focus did not land within its 5000ms bound'),
        ),
      ).toBe(false);

      threadViewHeld = false;
      await act(async () => {
        control.current?.rerender();
      });
      expect(screen.getByTestId('thread-view')).toBeDefined();
      expect(document.activeElement).toBe(screen.getByTestId('agent-thread-composer'));
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('a reveal focus that lands and is then released to body before the deadline does not warn', async () => {
    useSessionClock();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const control = makeControl();
    threadViewHeld = true;
    setOpenThreads([makeThread({ threadId: 't1', title: 'Pre-existing' })]);
    render(<Harness initialVisible={false} control={control} />);
    await act(async () => {});

    try {
      act(() => {
        control.current?.setVisible(true);
      });
      threadViewHeld = false;
      act(() => {
        control.current?.rerender();
      });
      await act(async () => {});
      const composer = screen.getByTestId('agent-thread-composer');
      expect(document.activeElement).toBe(composer);

      composer.blur();
      expect(document.activeElement).toBe(document.body);

      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(
        warnSpy.mock.calls.some((call) =>
          String(call[0]).includes('reveal focus did not land within its 5000ms bound'),
        ),
      ).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });
  test('the history menu reopens an archived conversation as a tab', async () => {
    render(<Harness />);
    setOpenThreads([makeThread({ threadId: 'live', title: 'Live' })]);
    setArchivedThreads([makeThread({ threadId: 'arch', title: 'Old chat', archived: true })]);
    await screen.findByRole('tab', { name: /Live/ });

    await page.getByRole('button', { name: 'Chat history', exact: true }).click();
    await page.getByTestId('agent-thread-history-open-arch').click();

    expect(openArchivedThread).toHaveBeenCalledWith('arch', expect.any(Number));
    expect(await screen.findByRole('tab', { name: /Old chat/ })).toBeDefined();

    await page.getByRole('button', { name: 'Chat history', exact: true }).click();
    await page.getByTestId('agent-thread-history-open-arch').click();
    expect(openArchivedThread).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole('tab', { name: /Old chat/ })).toHaveLength(1);
  });

  test('the restore and delete controls explain themselves on hover', async () => {
    render(<Harness />);
    setOpenThreads([makeThread({ threadId: 'live', title: 'Live' })]);
    setArchivedThreads([makeThread({ threadId: 'arch', title: 'Old chat', archived: true })]);
    await screen.findByRole('tab', { name: /Live/ });

    const restore = screen.getByRole('button', { name: 'Chat history' });
    await userEvent.hover(restore);
    await expect
      .element(page.getByRole('tooltip', { name: 'Chat history', exact: true }))
      .toBeVisible();

    await userEvent.click(restore);
    await page.getByTestId('agent-thread-history-open-arch').hover();
    const deleteButton = await screen.findByRole('button', { name: 'Delete Old chat' });
    await userEvent.hover(deleteButton);
    await expect
      .element(page.getByRole('tooltip', { name: 'Delete chat', exact: true }))
      .toBeVisible();
  });

  test('the history menu deletes an archived conversation after dialog confirmation', async () => {
    render(<Harness />);
    setOpenThreads([makeThread({ threadId: 'live', title: 'Live' })]);
    setArchivedThreads([makeThread({ threadId: 'arch', title: 'Old chat', archived: true })]);
    await screen.findByRole('tab', { name: /Live/ });

    await page.getByRole('button', { name: 'Chat history', exact: true }).click();
    await page.getByTestId('agent-thread-history-open-arch').hover();
    await page.getByTestId('agent-thread-history-delete-arch').click();
    expect(deleteThread).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('This action cannot be undone.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

    expect(deleteThread).toHaveBeenCalledWith('arch');
  });

  test('delete is off for an archived conversation that is open as a tab', async () => {
    render(<Harness />);
    const viewed = makeThread({ threadId: 'arch', title: 'Old chat', archived: true });
    setOpenThreads([makeThread({ threadId: 'live', title: 'Live' }), viewed]);
    setArchivedThreads([
      viewed,
      makeThread({ threadId: 'cold', title: 'Cold chat', archived: true }),
    ]);
    await screen.findByRole('tab', { name: /Live/ });

    await page.getByRole('button', { name: 'Chat history', exact: true }).click();
    expect(screen.getAllByTestId('agent-thread-history-open-arch')).toHaveLength(1);
    const openTabDelete = await screen.findByTestId('agent-thread-history-delete-arch');
    expect(openTabDelete.getAttribute('aria-disabled')).toBe('true');
    expect(openTabDelete).toHaveProperty('disabled', false);

    openTabDelete.focus();
    expect(document.activeElement).toBe(openTabDelete);

    const trigger = openTabDelete.closest('[data-slot="tooltip-trigger"]');
    if (!trigger) throw new Error('The unavailable action needs a tooltip trigger');
    await userEvent.hover(trigger);
    await expect
      .element(
        page.getByRole('tooltip', { name: "Close this chat's tab to delete it", exact: true }),
      )
      .toBeVisible();
    const describedBy = openTabDelete.getAttribute('aria-describedby');
    expect(describedBy).not.toBeNull();
    expect(document.getElementById(describedBy ?? '')?.textContent).toContain(
      "Close this chat's tab to delete it",
    );

    await userEvent.click(trigger);
    openTabDelete.focus();
    expect(document.activeElement).toBe(openTabDelete);
    await userEvent.keyboard('{Enter}');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(deleteThread).not.toHaveBeenCalled();

    expect(screen.getByTestId('agent-thread-history-open-arch')).toHaveProperty('disabled', false);

    await userEvent.keyboard('{Escape}');
    await page.getByRole('button', { name: 'Close Old chat', exact: true }).click();
    await page.getByRole('button', { name: 'Chat history', exact: true }).click();
    const eligibleDelete = await screen.findByTestId('agent-thread-history-delete-arch');
    expect(eligibleDelete.getAttribute('aria-disabled')).toBeNull();
  });

  test('an archived conversation with no open tab is still deletable', async () => {
    render(<Harness />);
    setOpenThreads([makeThread({ threadId: 'live', title: 'Live' })]);
    setArchivedThreads([makeThread({ threadId: 'cold', title: 'Cold chat', archived: true })]);
    await screen.findByRole('tab', { name: /Live/ });

    await page.getByRole('button', { name: 'Chat history', exact: true }).click();
    const coldDelete = await screen.findByTestId('agent-thread-history-delete-cold');
    expect(coldDelete.getAttribute('aria-disabled')).toBeNull();
    expect(coldDelete.getAttribute('aria-describedby')).toBeNull();

    await page.getByTestId('agent-thread-history-open-cold').hover();
    await userEvent.click(coldDelete);
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }),
    );
    expect(deleteThread).toHaveBeenCalledWith('cold');
  });

  test('an empty dock uses history as its only archived conversation roster', async () => {
    render(<Harness />);
    setArchivedThreads([makeThread({ threadId: 'arch', title: 'Yesterday', archived: true })]);

    expect(screen.queryByTestId('agent-thread-empty-chooser')).toBeNull();
    expect(await screen.findByTestId('sessions-dock-empty')).toBeDefined();

    await page.getByRole('button', { name: 'Chat history', exact: true }).click();
    await page.getByTestId('agent-thread-history-open-arch').click();

    expect(openArchivedThread).toHaveBeenCalledWith('arch', expect.any(Number));
    expect(await screen.findByRole('tab', { name: /Yesterday/ })).toBeDefined();
  });

  test('the history menu remains available without archived history', () => {
    render(<Harness />);
    setOpenThreads([makeThread({ threadId: 'live', title: 'Live' })]);
    expect(screen.getByRole('button', { name: 'Chat history' })).toBeDefined();
  });

  describe('Ask AI honors the preferred AI', () => {
    test.each([
      { label: 'agent', sticky: IN_APP_THREAD_ID, expectedAgent: 1, expectedTerminal: 0 },
      {
        label: 'CLI',
        sticky: terminalCliId('claude'),
        expectedAgent: 0,
        expectedTerminal: 1,
      },
    ])(
      'two desktop hosts claim exactly one $label preferred route',
      async ({ sticky, expectedAgent, expectedTerminal }) => {
        setInitialRosterIds(new Set());
        setDetectedRegisteredAgentSuggestions([ACME]);
        saveStickyAgent(sticky);
        const bridge = makeTerminalBridge();
        render(<DualDesktopPreferredHosts bridge={bridge} />);
        await act(async () => {});

        let claimed: unknown;
        act(() => {
          claimed = requestPreferredSession();
        });

        expect(launchAgentThread).toHaveBeenCalledTimes(expectedAgent);
        expect(screen.queryAllByTestId('preferred-terminal-session')).toHaveLength(
          expectedTerminal,
        );
        expect(claimed).toBe(true);
      },
    );

    test('no available session kind handles the request by revealing Chat settings', async () => {
      setInitialRosterIds(new Set());
      const visibleChanges: boolean[] = [];
      render(
        <Harness
          initialVisible={false}
          onVisibleChange={(visible) => visibleChanges.push(visible)}
        />,
      );
      await act(async () => {});

      const originalUrl = window.location.href;
      try {
        let claimed: unknown;
        act(() => {
          claimed = requestPreferredSession();
        });

        expect(visibleChanges).toContain(true);
        expect(agentSetup.open).toHaveBeenCalledWith('agent-connections');
        expect(launchAgentThread).not.toHaveBeenCalled();
        expect(claimed).toBe(true);
      } finally {
        window.history.replaceState(null, '', originalUrl);
      }
    });

    test('an Ask AI instruction RUNS on a new thread (never a CLI)', async () => {
      setDetectedRegisteredAgentSuggestions([ACME]);
      const launches: unknown[] = [];
      const stopLaunch = subscribeToTerminalLaunchRequests((request) => {
        if (request.kind === 'cli') {
          launches.push({ prompt: request.prompt, cli: request.cli, stage: request.stage });
        }
      });
      render(<Harness />);
      await screen.findByTestId('terminal-new-chat');

      await act(async () => {
        requestActiveTerminalInput('fix this lint error', { submit: true });
      });
      stopLaunch();

      expect(launchAgentThread).toHaveBeenCalledTimes(1);
      const {
        agent,
        prompt = null,
        stageDraft: stagedDraft = null,
      } = launchAgentThread.mock.calls[0][0];
      expect(agent).toEqual({ source: 'registry', id: 'acme-agent' });
      expect(prompt).toBe('fix this lint error');
      expect(stagedDraft).toBeNull();
      expect(launches).toEqual([]);
    });

    test('a ⌘J selection send STAGES on a new thread instead of running', async () => {
      setDetectedRegisteredAgentSuggestions([ACME]);
      render(<Harness />);
      await screen.findByTestId('terminal-new-chat');

      await act(async () => {
        requestActiveTerminalInput('a selected passage', { submit: false });
      });

      expect(launchAgentThread).toHaveBeenCalledTimes(1);
      const { prompt = null, stageDraft: stagedDraft = null } = launchAgentThread.mock.calls[0][0];
      expect(prompt).toBeNull();
      expect(stagedDraft).toBe('a selected passage');
    });

    test('a failed Ask AI launch in an empty hidden panel offers a retry', async () => {
      setDetectedRegisteredAgentSuggestions([ACME]);
      mockLaunchOutcome = 'failed';
      setInitialRosterIds(new Set());
      render(<Harness initialVisible={false} />);

      await act(async () => {
        requestActiveTerminalInput('fix this lint error', { submit: true, target: 'agents' });
      });

      expect(await screen.findByText("Couldn't start the agent thread.")).toBeDefined();
      mockLaunchOutcome = 'started';
      await page.getByRole('button', { name: 'Try again', exact: true }).click();

      expect(launchAgentThread).toHaveBeenCalledTimes(2);
      const [launchRequest] = launchAgentThread.mock.calls[1];

      expect(launchRequest.agent).toEqual({ source: 'registry', id: 'acme-agent' });
      expect(launchRequest.prompt ?? null).toEqual('fix this lint error');
      expect(launchRequest.documentPath ?? null).toEqual(null);
      expect(launchRequest.titleHint ?? null).toEqual(null);
      expect(launchRequest.stageDraft ?? null).toEqual(null);
      expect(launchRequest.attachments).toEqual(undefined);
      expect(launchRequest.attachmentDraftId).toEqual(undefined);
      expect(launchRequest.onFailure).toEqual(expect.any(Function));
      expect(launchRequest.onCreated).toEqual(expect.any(Function));
    });

    test('a successful retry from the empty pane settles the composer that sent the prompt', async () => {
      setDetectedRegisteredAgentSuggestions([ACME]);
      mockLaunchOutcome = 'failed';
      setInitialRosterIds(new Set());
      const onSettled = vi.fn();
      render(
        <Harness
          threadLaunch={{
            agent: { source: 'registry', id: 'acme-agent' },
            prompt: 'summarize this doc',
            documentPath: null,
            titleHint: null,
            attachments: null,
            onSettled,
          }}
        />,
      );

      expect(await screen.findByText("Couldn't start the agent thread.")).toBeDefined();
      expect(onSettled).toHaveBeenCalledTimes(1);
      expect(onSettled).toHaveBeenLastCalledWith(false, undefined);
      mockLaunchOutcome = 'started';
      await page.getByRole('button', { name: 'Try again', exact: true }).click();

      expect(launchAgentThread).toHaveBeenCalledTimes(2);
      expect(launchAgentThread.mock.calls[1][0].prompt).toBe('summarize this doc');
      await waitFor(() => expect(onSettled).toHaveBeenCalledTimes(2));
      expect(onSettled.mock.lastCall?.[0]).toBe(true);
    });

    test('each launch attempt reports its own failure reason to the composer', async () => {
      setDetectedRegisteredAgentSuggestions([ACME]);
      setInitialRosterIds(new Set());
      const failWith = (reason: string) => (request: AgentThreadLaunchRequest) => {
        request.onFailure?.(reason, { kind: 'refused', message: reason, installReason: null });
        return Promise.resolve('failed' as const);
      };
      launchAgentThread
        .mockImplementationOnce(failWith('The first attempt was refused.'))
        .mockImplementationOnce(failWith('The second attempt was refused.'))
        .mockResolvedValueOnce('deduped');
      const onSettled = vi.fn();
      render(
        <Harness
          threadLaunch={{
            agent: { source: 'registry', id: 'acme-agent' },
            prompt: 'summarize this doc',
            documentPath: null,
            titleHint: null,
            attachments: null,
            onSettled,
          }}
        />,
      );

      expect(await screen.findByText("Couldn't start the agent thread.")).toBeDefined();
      expect(onSettled).toHaveBeenLastCalledWith(false, 'The first attempt was refused.');
      await page.getByRole('button', { name: 'Try again', exact: true }).click();
      await waitFor(() => expect(onSettled).toHaveBeenCalledTimes(2));
      expect(onSettled).toHaveBeenLastCalledWith(false, 'The second attempt was refused.');
      await page.getByRole('button', { name: 'Try again', exact: true }).click();
      await waitFor(() => expect(onSettled).toHaveBeenCalledTimes(3));
      expect(onSettled).toHaveBeenLastCalledWith(
        false,
        'Already starting a chat with this agent — try again in a moment.',
      );
      expect(launchAgentThread).toHaveBeenCalledTimes(3);
    });

    test.each([true, false])('reusing an open thread always stages, submit=%s', async (submit) => {
      setDetectedRegisteredAgentSuggestions([ACME]);
      render(<Harness />);
      setOpenThreads([makeThread({ threadId: 't1', title: 'Work' })]);
      await screen.findByTestId('thread-view');

      const staged: string[] = [];
      const stopStaging = subscribeStagedThreadDraft('t1', (text) => {
        staged.push(text);
        return true;
      });
      await act(async () => {
        requestActiveTerminalInput('fix this lint error', { submit });
      });
      stopStaging();

      expect(staged).toEqual(['fix this lint error']);
      expect(launchAgentThread).not.toHaveBeenCalled();
    });

    const PASSAGE = passageAttachment({
      surface: 'wysiwyg',
      documentPath: 'guides/setup',
      markdown: 'Install the CLI with **pnpm**.',
      charLen: 30,
      lineCount: 1,
    });

    test('a passage sent to the open chat lands in its message box as a card, not as text', async () => {
      setDetectedRegisteredAgentSuggestions([ACME]);
      render(<Harness />);
      setOpenThreads([makeThread({ threadId: 't1', title: 'Work' })]);
      await screen.findByTestId('thread-view');

      const texts: string[] = [];
      const contents: ThreadDraftContent[] = [];
      const stopText = subscribeStagedThreadDraft('t1', (text) => {
        texts.push(text);
        return true;
      });
      const stopContent = subscribeStagedThreadDraftContent('t1', (content) => {
        contents.push(content);
        return true;
      });
      await act(async () => {
        requestActiveTerminalInput('the passage as text', {
          submit: false,
          target: 'agents',
          passage: PASSAGE,
        });
      });
      stopContent();
      stopText();

      expect(contents).toEqual([{ attachments: [PASSAGE] }]);
      expect(texts).toEqual([]);
      expect(launchAgentThread).not.toHaveBeenCalled();
    });

    test('a passage with no chat open starts one with the selected agent, staging the card unsent', async () => {
      setDetectedRegisteredAgentSuggestions([ACME]);
      render(<Harness />);
      await screen.findByTestId('terminal-new-chat');

      await act(async () => {
        requestActiveTerminalInput('the passage as text', {
          submit: false,
          target: 'agents',
          passage: PASSAGE,
        });
      });

      expect(launchAgentThread).toHaveBeenCalledTimes(1);
      const {
        agent,
        prompt = null,
        stageDraft: stagedDraft = null,
        attachments,
      } = launchAgentThread.mock.calls[0][0];
      expect(agent).toEqual({ source: 'registry', id: 'acme-agent' });
      expect(prompt).toBeNull();
      expect(attachments).toBeUndefined();
      expect(stagedDraft).toEqual({ attachments: [PASSAGE] });
    });

    test('a passage asked about in a new chat skips the open chat', async () => {
      setDetectedRegisteredAgentSuggestions([ACME]);
      render(<Harness />);
      setOpenThreads([makeThread({ threadId: 't1', title: 'Work' })]);
      await screen.findByTestId('thread-view');

      const contents: ThreadDraftContent[] = [];
      const stopContent = subscribeStagedThreadDraftContent('t1', (content) => {
        contents.push(content);
        return true;
      });
      await act(async () => {
        requestActiveTerminalInput('the passage as text', {
          newTab: true,
          submit: false,
          passage: PASSAGE,
        });
      });
      stopContent();

      expect(contents).toEqual([]);
      expect(launchAgentThread).toHaveBeenCalledTimes(1);
      expect(launchAgentThread.mock.calls[0]?.[0]?.stageDraft ?? null).toEqual({
        attachments: [PASSAGE],
      });
    });

    test('reusing a thread reveals a collapsed dock', async () => {
      setDetectedRegisteredAgentSuggestions([ACME]);
      setOpenThreads([makeThread({ threadId: 't1', title: 'Work' })]);
      const onVisibleChange = vi.fn((_v: boolean) => {});
      render(<Harness initialVisible={false} onVisibleChange={onVisibleChange} />);
      await screen.findByTestId('thread-view');
      expect(onVisibleChange).not.toHaveBeenCalled();

      const staged: string[] = [];
      const stopStaging = subscribeStagedThreadDraft('t1', (text) => {
        staged.push(text);
        return true;
      });
      await act(async () => {
        requestActiveTerminalInput('fix this lint error', { submit: false });
      });
      stopStaging();

      expect(staged).toEqual(['fix this lint error']);
      expect(onVisibleChange).toHaveBeenCalledWith(true);
    });

    test('newTab forces a fresh thread even with one open (⇧⌘J)', async () => {
      setDetectedRegisteredAgentSuggestions([ACME]);
      render(<Harness />);
      setOpenThreads([makeThread({ threadId: 't1', title: 'Work' })]);
      await screen.findByTestId('thread-view');

      const staged: string[] = [];
      const stopStaging = subscribeStagedThreadDraft('t1', (text) => {
        staged.push(text);
        return true;
      });
      await act(async () => {
        requestActiveTerminalInput('a fresh question', { newTab: true, submit: false });
      });
      stopStaging();

      expect(staged).toEqual([]);
      expect(launchAgentThread).toHaveBeenCalledTimes(1);
      const { prompt = null, stageDraft: stagedDraft = null } = launchAgentThread.mock.calls[0][0];
      expect(prompt).toBeNull();
      expect(stagedDraft).toBe('a fresh question');
    });

    test('newTab with submit runs the instruction in a fresh thread', async () => {
      setDetectedRegisteredAgentSuggestions([ACME]);
      render(<Harness />);
      setOpenThreads([makeThread({ threadId: 't1', title: 'Work' })]);
      await screen.findByTestId('thread-view');

      const staged: string[] = [];
      const stopStaging = subscribeStagedThreadDraft('t1', (text) => {
        staged.push(text);
        return true;
      });
      await act(async () => {
        requestActiveTerminalInput('fix this lint error', { newTab: true, submit: true });
      });
      stopStaging();

      expect(staged).toEqual([]);
      expect(launchAgentThread).toHaveBeenCalledTimes(1);
      const { prompt = null, stageDraft: stagedDraft = null } = launchAgentThread.mock.calls[0][0];
      expect(prompt).toBe('fix this lint error');
      expect(stagedDraft).toBeNull();
    });

    test('a promptless preferred-session request opens a thread when an agent is preferred', async () => {
      setDetectedRegisteredAgentSuggestions([ACME]);
      render(<Harness />);
      await screen.findByTestId('terminal-new-chat');

      await act(async () => {
        requestPreferredSession();
      });

      expect(launchAgentThread).toHaveBeenCalledTimes(1);
      expect(launchAgentThread.mock.calls[0]?.[0]?.agent).toEqual({
        source: 'registry',
        id: 'acme-agent',
      });
    });

    test('a promptless preferred-session request is left to the terminal dock with no agent', async () => {
      render(<Harness bridge={makeTerminalBridge()} />);
      await screen.findByTestId('terminal-new-chat');

      await act(async () => {
        requestPreferredSession();
      });

      expect(launchAgentThread).not.toHaveBeenCalled();
    });

    test('the agent host signals readiness but declines a terminal-kind preferred request', async () => {
      const ready = vi.fn();
      render(<Harness bridge={makeTerminalBridge()} onPreferredSessionHostReady={ready} />);
      await screen.findByTestId('terminal-new-chat');

      let claimed: unknown;
      act(() => {
        claimed = requestPreferredSession();
      });

      expect(claimed).toBe(false);
      expect(ready).toHaveBeenCalledTimes(1);
      expect(launchAgentThread).not.toHaveBeenCalled();
    });

    test('an explicit preferred request opens one agent conversation from a settled empty roster', async () => {
      setInitialRosterIds(new Set());
      setDetectedRegisteredAgentSuggestions([ACME]);
      const ready = vi.fn();
      const visibleChanges: boolean[] = [];
      render(
        <Harness
          initialVisible={false}
          onPreferredSessionHostReady={ready}
          onVisibleChange={(visible) => visibleChanges.push(visible)}
        />,
      );
      await act(async () => {});
      expect(launchAgentThread).not.toHaveBeenCalled();

      let claimed: unknown;
      act(() => {
        claimed = requestPreferredSession();
      });

      expect(claimed).toBe(true);
      expect(ready).toHaveBeenCalledTimes(1);
      expect(visibleChanges).toContain(true);
      expect(launchAgentThread).toHaveBeenCalledTimes(1);
    });

    test('an explicit preferred request opens a new conversation without replacing a restored tab', async () => {
      setInitialRosterIds(new Set(['existing']));
      act(() => setOpenThreads([makeThread({ threadId: 'existing', title: 'Existing' })]));
      setDetectedRegisteredAgentSuggestions([ACME]);
      const ready = vi.fn();
      const visibleChanges: boolean[] = [];
      render(
        <Harness
          initialVisible={false}
          onPreferredSessionHostReady={ready}
          onVisibleChange={(visible) => visibleChanges.push(visible)}
        />,
      );
      await act(async () => {});
      expect(screen.getByRole('tab', { name: /Existing/ })).toBeDefined();
      expect(launchAgentThread).not.toHaveBeenCalled();

      let claimed: unknown;
      act(() => {
        claimed = requestPreferredSession();
      });

      expect(claimed).toBe(true);
      expect(ready).toHaveBeenCalledTimes(1);
      expect(visibleChanges).toContain(true);
      expect(screen.getByRole('tab', { name: /Existing/ })).toBeDefined();
      expect(launchAgentThread).toHaveBeenCalledTimes(1);
    });

    test.each([
      { submit: true, label: 'an Ask AI instruction' },
      { submit: false, label: 'a selection send' },
    ])('with NO agent set up, $label is left to the terminal dock', async ({ submit }) => {
      const launches: unknown[] = [];
      const stopLaunch = subscribeToTerminalLaunchRequests((request) => {
        if (request.kind === 'cli') {
          launches.push({ prompt: request.prompt, cli: request.cli, stage: request.stage });
        }
      });
      const onVisibleChange = vi.fn((_v: boolean) => {});
      render(<Harness bridge={makeTerminalBridge()} onVisibleChange={onVisibleChange} />);
      await screen.findByTestId('terminal-new-chat');

      await act(async () => {
        requestActiveTerminalInput('fix this lint error', { submit });
      });
      stopLaunch();

      expect(launchAgentThread).not.toHaveBeenCalled();
      expect(launches).toEqual([]);
      expect(onVisibleChange).not.toHaveBeenCalled();
    });

    test('with nothing set up, an Ask AI send opens Configure agents (no silent shell)', async () => {
      render(<Harness />);
      await screen.findByTestId('terminal-new-chat');

      await act(async () => {
        requestActiveTerminalInput('fix this lint error', { submit: false });
      });

      expect(launchAgentThread).not.toHaveBeenCalled();
      expect(agentSetup.open).toHaveBeenCalledWith('agent-connections');
    });
  });

  describe('pickerless thread launch', () => {
    const sentinelLaunch = (): AgentThreadLaunchDetail => ({
      agent: null,
      prompt: null,
      documentPath: null,
      titleHint: null,
      attachments: null,
    });

    test('with no persisted default it starts the effective default agent, not Settings', () => {
      setDetectedRegisteredAgentSuggestions([CLAUDE]);
      render(<Harness threadLaunch={sentinelLaunch()} />);

      expect(launchAgentThread).toHaveBeenCalledTimes(1);
      const [launchRequest] = launchAgentThread.mock.calls[0];
      expect(launchRequest.agent).toEqual({ source: 'registry', id: 'claude-acp' });
      expect(launchRequest.prompt ?? null).toEqual(null);
      expect(launchRequest.documentPath ?? null).toEqual(null);
      expect(launchRequest.titleHint ?? null).toEqual(null);
      expect(launchRequest.stageDraft ?? null).toEqual(null);
      expect(launchRequest.attachments).toEqual(undefined);
      expect(launchRequest.attachmentDraftId).toEqual(undefined);
      expect(launchRequest.onFailure).toEqual(expect.any(Function));
      expect(launchRequest.onCreated).toEqual(expect.any(Function));
      expect(agentSetup.open).not.toHaveBeenCalled();
      expect(getDefaultRegisteredAgent()).toBeNull();
      cleanup();
      setDetectedRegisteredAgentSuggestions([]);
      reloadRegisteredAgentsFromStorage();
      expect(getRegisteredAgentOptions()).toEqual([]);
    });

    test('with nothing enabled it still opens Configure agents', () => {
      render(<Harness threadLaunch={sentinelLaunch()} />);

      expect(launchAgentThread).not.toHaveBeenCalled();
      expect(agentSetup.open).toHaveBeenCalledWith('agent-connections');
    });

    test('an agent the user disabled is never what a pickerless launch leads with', () => {
      setDetectedRegisteredAgentSuggestions([CLAUDE]);
      menuOverrides.current = { [inAppEnabledKey('registry', 'claude-acp')]: false };
      render(<Harness threadLaunch={sentinelLaunch()} />);

      expect(launchAgentThread).not.toHaveBeenCalled();
      expect(agentSetup.open).toHaveBeenCalledWith('agent-connections');
    });

    test('an agent with no launchable build on this host is not what a launch leads with', () => {
      setDetectedRegisteredAgentSuggestions([{ ...CLAUDE, supported: false }]);
      render(<Harness threadLaunch={sentinelLaunch()} />);

      expect(launchAgentThread).not.toHaveBeenCalled();
      expect(agentSetup.open).toHaveBeenCalledWith('agent-connections');
    });

    test('an explicitly persisted default still wins over the presented agent', () => {
      registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex Agent' });
      registerAgent(CLAUDE);
      reassignDefaultIfDisabled('registry:claude-acp', () => true);
      const persisted = getDefaultRegisteredAgent();
      expect(persisted?.id).toBe('codex-acp');
      expect(getRegisteredAgentOptions()[0]?.id).toBe('claude-acp');
      render(<Harness threadLaunch={sentinelLaunch()} />);

      expect(launchAgentThread).toHaveBeenCalledTimes(1);
      expect(launchAgentThread.mock.calls[0]?.[0]?.agent).toEqual({
        source: 'registry',
        id: 'codex-acp',
      });
      expect(getDefaultRegisteredAgent()).toEqual(persisted);
    });

    test('an intent that arrives before an agent exists still launches once one does', () => {
      render(<Harness threadLaunch={sentinelLaunch()} />);

      expect(launchAgentThread).not.toHaveBeenCalled();
      expect(agentSetup.open).toHaveBeenCalledWith('agent-connections');

      act(() => setDetectedRegisteredAgentSuggestions([CLAUDE]));

      expect(launchAgentThread).toHaveBeenCalledTimes(1);
      expect(launchAgentThread.mock.calls[0]?.[0]?.agent).toEqual({
        source: 'registry',
        id: 'claude-acp',
      });
    });

    test('the catalog is offered once, not on every render while the registry settles', () => {
      const control = makeControl();
      render(<Harness threadLaunch={sentinelLaunch()} control={control} />);
      expect(agentSetup.open).toHaveBeenCalledWith('agent-connections');

      agentSetup.open.mockClear();
      act(() => control.current?.rerender());
      act(() => control.current?.rerender());

      expect(agentSetup.open).not.toHaveBeenCalled();
      expect(launchAgentThread).not.toHaveBeenCalled();
    });

    test('a launch naming a concrete agent starts that agent, not the default', () => {
      setDetectedRegisteredAgentSuggestions([CLAUDE]);
      render(
        <Harness
          threadLaunch={{
            agent: { source: 'custom', id: 'my-agent' },
            prompt: 'do the thing',
            documentPath: 'notes',
            titleHint: 'Notes',
            attachments: null,
          }}
        />,
      );

      expect(launchAgentThread).toHaveBeenCalledTimes(1);
      const [launchRequest] = launchAgentThread.mock.calls[0];
      expect(launchRequest.agent).toEqual({ source: 'custom', id: 'my-agent' });
      expect(launchRequest.prompt ?? null).toEqual('do the thing');
      expect(launchRequest.documentPath ?? null).toEqual('notes');
      expect(launchRequest.titleHint ?? null).toEqual('Notes');
      expect(launchRequest.stageDraft ?? null).toEqual(null);
      expect(launchRequest.attachments).toEqual(undefined);
      expect(launchRequest.attachmentDraftId).toEqual(undefined);
      expect(launchRequest.onFailure).toEqual(expect.any(Function));
      expect(launchRequest.onCreated).toEqual(expect.any(Function));
    });
  });

  describe('seed on reveal', () => {
    test('revealing after an empty roster settles starts one conversation', () => {
      setInitialRosterIds(new Set());
      setDetectedRegisteredAgentSuggestions([CLAUDE]);
      const control = makeControl();
      render(<Harness initialVisible={false} control={control} />);

      expect(launchAgentThread).not.toHaveBeenCalled();
      act(() => control.current?.setVisible(true));

      expect(launchAgentThread).toHaveBeenCalledTimes(1);
      const [launchRequest] = launchAgentThread.mock.calls[0];
      expect(launchRequest.agent).toEqual({ source: 'registry', id: 'claude-acp' });
      expect(launchRequest.prompt ?? null).toEqual(null);
      expect(launchRequest.documentPath ?? null).toEqual(null);
      expect(launchRequest.titleHint ?? null).toEqual(null);
      expect(launchRequest.stageDraft ?? null).toEqual(null);
      expect(launchRequest.attachments).toEqual(undefined);
      expect(launchRequest.attachmentDraftId).toEqual(undefined);
      expect(launchRequest.onFailure).toEqual(expect.any(Function));
      expect(launchRequest.onCreated).toEqual(expect.any(Function));
      act(() => control.current?.rerender());
      expect(launchAgentThread).toHaveBeenCalledTimes(1);
      expect(getDefaultRegisteredAgent()).toBeNull();
      cleanup();
      setDetectedRegisteredAgentSuggestions([]);
      reloadRegisteredAgentsFromStorage();
      expect(getRegisteredAgentOptions()).toEqual([]);
    });

    test('a restored open tab prevents a default conversation while session tabs catch up', () => {
      setInitialRosterIds(new Set(['existing']));
      setDetectedRegisteredAgentSuggestions([CLAUDE]);
      const control = makeControl();
      render(<Harness initialVisible={false} control={control} />);

      act(() => {
        setOpenThreads([makeThread({ threadId: 'existing', title: 'Existing' })]);
        control.current?.setVisible(true);
      });

      expect(screen.getByRole('tab', { name: /Existing/ })).toBeDefined();
      expect(launchAgentThread).not.toHaveBeenCalled();
    });

    test('a reveal waits for an unknown roster and starts once it arrives empty', () => {
      setDetectedRegisteredAgentSuggestions([CLAUDE]);
      const control = makeControl();
      render(<Harness initialVisible={false} control={control} />);

      act(() => control.current?.setVisible(true));
      expect(launchAgentThread).not.toHaveBeenCalled();

      act(() => setInitialRosterIds(new Set()));
      expect(launchAgentThread).toHaveBeenCalledTimes(1);
      act(() => control.current?.rerender());
      expect(launchAgentThread).toHaveBeenCalledTimes(1);
    });

    test('hiding before the roster settles cancels an automatic conversation', () => {
      setDetectedRegisteredAgentSuggestions([CLAUDE]);
      const control = makeControl();
      render(<Harness initialVisible={false} control={control} />);

      act(() => control.current?.setVisible(true));
      act(() => control.current?.setVisible(false));
      act(() => setInitialRosterIds(new Set()));

      expect(launchAgentThread).not.toHaveBeenCalled();
    });

    test('a later reveal starts a conversation after the restored tab closes', () => {
      setInitialRosterIds(new Set(['restored']));
      setOpenThreads([makeThread({ threadId: 'restored', title: 'Restored' })]);
      setDetectedRegisteredAgentSuggestions([CLAUDE]);
      const control = makeControl();
      render(<Harness initialVisible={false} control={control} />);

      expect(screen.getByRole('tab', { name: /Restored/ })).toBeDefined();
      act(() => control.current?.setVisible(true));
      expect(launchAgentThread).not.toHaveBeenCalled();

      act(() => setOpenThreads([]));
      expect(launchAgentThread).not.toHaveBeenCalled();

      act(() => control.current?.setVisible(false));
      act(() => control.current?.setVisible(true));

      expect(launchAgentThread).toHaveBeenCalledTimes(1);
      expect(launchAgentThread.mock.calls[0][0].agent).toEqual({
        source: 'registry',
        id: 'claude-acp',
      });
    });

    test('an independently opened tab cancels an automatic seed owed while agents load', () => {
      setInitialRosterIds(new Set());
      const control = makeControl();
      render(<Harness initialVisible control={control} />);
      expect(launchAgentThread).not.toHaveBeenCalled();

      act(() => {
        setOpenThreads([makeThread({ threadId: 'independent', title: 'Independent' })]);
        setDetectedRegisteredAgentSuggestions([CLAUDE]);
        control.current?.rerender();
      });

      expect(screen.getByRole('tab', { name: /Independent/ })).toBeDefined();
      expect(launchAgentThread).not.toHaveBeenCalled();
    });

    test('a roster refresh after an empty Chat reveal does not start a second conversation', () => {
      setInitialRosterIds(new Set());
      setDetectedRegisteredAgentSuggestions([CLAUDE]);
      const control = makeControl();
      render(<Harness initialVisible={false} control={control} />);

      act(() => control.current?.setVisible(true));
      expect(launchAgentThread).toHaveBeenCalledTimes(1);

      mockInflightLaunch = false;
      act(() => setInitialRosterIds(new Set()));

      expect(launchAgentThread).toHaveBeenCalledTimes(1);
    });

    test('a reveal before the registry lands still gets its conversation once it does', () => {
      setInitialRosterIds(new Set());
      const control = makeControl();
      render(<Harness initialVisible={false} control={control} />);

      act(() => control.current?.setVisible(true));
      expect(launchAgentThread).not.toHaveBeenCalled();
      expect(agentSetup.open).not.toHaveBeenCalled();

      act(() => setDetectedRegisteredAgentSuggestions([CLAUDE]));

      expect(launchAgentThread).toHaveBeenCalledTimes(1);
      expect(launchAgentThread.mock.calls[0]?.[0]?.agent).toEqual({
        source: 'registry',
        id: 'claude-acp',
      });
    });

    test('re-subscribing the agents order restore keeps a reveal seed another effect owes', async () => {
      setInitialRosterIds(new Set());
      const control = makeControl();
      const makeDockBridge = () =>
        ({
          terminal: {
            getDockState: async () => ({ terminalVisible: false, agentPanelVisible: false }),
            setDockState: vi.fn(() => ({ ok: true as const })),
          },
          editor: { notifyViewMenuStateChanged: vi.fn() },
        }) as unknown as OkDesktopBridge;

      render(<Harness bridge={makeDockBridge()} initialVisible={false} control={control} />);
      await act(async () => {});

      act(() => control.current?.setVisible(true));
      expect(launchAgentThread).not.toHaveBeenCalled();

      await act(async () => {
        control.current?.setBridge(makeDockBridge());
      });

      act(() => setDetectedRegisteredAgentSuggestions([CLAUDE]));

      expect(launchAgentThread).toHaveBeenCalledTimes(1);
      expect(launchAgentThread.mock.calls[0]?.[0]?.agent).toEqual({
        source: 'registry',
        id: 'claude-acp',
      });
    });

    test('a reveal owed a conversation drops the debt if the panel closes first', () => {
      const control = makeControl();
      render(<Harness initialVisible={false} control={control} />);
      act(() => control.current?.setVisible(true));
      expect(launchAgentThread).not.toHaveBeenCalled();

      act(() => control.current?.setVisible(false));
      act(() => setDetectedRegisteredAgentSuggestions([CLAUDE]));
      act(() => control.current?.rerender());

      expect(launchAgentThread).not.toHaveBeenCalled();
    });

    test('an already-visible empty panel waits for the initial roster, then starts a conversation', () => {
      setDetectedRegisteredAgentSuggestions([CLAUDE]);
      render(<Harness initialVisible />);

      expect(launchAgentThread).not.toHaveBeenCalled();

      act(() => setInitialRosterIds(new Set()));

      expect(launchAgentThread).toHaveBeenCalledTimes(1);
      expect(launchAgentThread.mock.calls[0]?.[0]?.agent).toEqual({
        source: 'registry',
        id: 'claude-acp',
      });
      expect(screen.getByText('Starting the agent…')).toBeDefined();
      expect(agentSetup.open).not.toHaveBeenCalled();
    });

    test('an empty panel shows loading while agent discovery settles', () => {
      setInitialRosterIds(new Set());
      catalogLoading = true;

      render(<Harness initialVisible />);

      expect(screen.getByTestId('sessions-dock-loading').textContent).toContain('Loading agents…');
      expect(screen.queryByText('No agents enabled')).toBeNull();
    });

    test('archived history does not block an already-visible empty panel from starting a conversation', () => {
      setDetectedRegisteredAgentSuggestions([CLAUDE]);
      setArchivedThreads([makeThread({ threadId: 'archived', archived: true })]);
      setInitialRosterIds(new Set(['archived']));

      render(<Harness initialVisible />);

      expect(launchAgentThread).toHaveBeenCalledTimes(1);
      expect(launchAgentThread.mock.calls[0]?.[0]?.agent).toEqual({
        source: 'registry',
        id: 'claude-acp',
      });
    });

    test('an already-visible panel with a restored open conversation does not create another', async () => {
      setDetectedRegisteredAgentSuggestions([CLAUDE]);
      setOpenThreads([makeThread({ threadId: 'existing', title: 'Existing' })]);
      setInitialRosterIds(new Set(['existing']));

      render(<Harness initialVisible />);
      await screen.findByTestId('thread-view');

      expect(launchAgentThread).not.toHaveBeenCalled();
    });

    test('an already-visible panel does not replace a restored conversation that later closes', async () => {
      setDetectedRegisteredAgentSuggestions([CLAUDE]);
      setOpenThreads([makeThread({ threadId: 'existing', title: 'Existing' })]);
      setInitialRosterIds(new Set(['existing']));

      render(<Harness initialVisible />);
      await screen.findByTestId('thread-view');
      act(() => setOpenThreads([]));

      expect(launchAgentThread).not.toHaveBeenCalled();
      expect(screen.queryByTestId('sessions-dock-loading')).toBeNull();
      expect(screen.getByTestId('sessions-dock-empty').textContent).toBe('');
    });

    test('a failed agent catalog read offers a retry instead of reading as "No agents enabled."', async () => {
      catalogError = new Error('agent catalog request failed: HTTP 503');
      setInitialRosterIds(new Set());

      render(<Harness initialVisible />);

      expect(screen.queryByTestId('sessions-dock-no-agents')).toBeNull();
      expect(screen.queryByText('No agents enabled.')).toBeNull();
      expect(screen.getByTestId('sessions-dock-agents-unavailable').textContent).toContain(
        "Couldn't load your agents.",
      );

      await page.getByRole('button', { name: 'Try again', exact: true }).click();

      expect(refetchCatalog).toHaveBeenCalledTimes(1);
      expect(launchAgentThread).not.toHaveBeenCalled();
    });

    test('an empty panel with no enabled agent links to Configure agents', async () => {
      setInitialRosterIds(new Set());
      render(<Harness initialVisible />);

      expect(screen.getByText('No agents enabled.')).toBeDefined();
      await page.getByRole('button', { name: 'Configure agents', exact: true }).click();

      expect(launchAgentThread).not.toHaveBeenCalled();
      expect(agentSetup.open).toHaveBeenCalledWith('agent-connections');
    });

    test('a retry that fails again focuses the replacement retry action', async () => {
      setDetectedRegisteredAgentSuggestions([CLAUDE]);
      mockLaunchOutcome = 'failed';
      setInitialRosterIds(new Set());

      render(<Harness initialVisible />);

      const retry = page.getByRole('button', { name: 'Try again', exact: true });
      await expect.element(retry).toBeVisible();
      const original = retry.element();
      const attempt = Promise.withResolvers<'failed'>();
      launchAgentThread.mockReturnValueOnce(attempt.promise);
      await retry.click();
      await expect.element(page.getByTestId('sessions-dock-loading')).toBeVisible();
      expect(original.isConnected).toBe(false);
      await act(async () => {
        attempt.resolve('failed');
      });
      await expect.element(retry).toHaveFocus();
    });

    test('revealing a panel that already has a conversation does not create another', async () => {
      setDetectedRegisteredAgentSuggestions([CLAUDE]);
      setOpenThreads([makeThread({ threadId: 't1', title: 'Existing' })]);
      const control = makeControl();
      render(<Harness initialVisible={false} control={control} />);
      await screen.findByTestId('thread-view');

      act(() => control.current?.setVisible(true));

      expect(launchAgentThread).not.toHaveBeenCalled();
    });

    test('revealing while a thread launch is pending does not seed a second conversation', () => {
      setDetectedRegisteredAgentSuggestions([CLAUDE]);
      const control = makeControl();
      render(<Harness initialVisible={false} control={control} />);

      act(() => {
        control.current?.requestThreadLaunch({
          agent: { source: 'custom', id: 'handoff-agent' },
          prompt: 'do it',
          documentPath: null,
          titleHint: null,
          attachments: null,
        });
        control.current?.setVisible(true);
      });

      expect(launchAgentThread).toHaveBeenCalledTimes(1);
      expect(launchAgentThread.mock.calls[0]?.[0]?.agent).toEqual({
        source: 'custom',
        id: 'handoff-agent',
      });
    });

    test('re-revealing while a launched thread is still being created does not seed a duplicate', () => {
      setDetectedRegisteredAgentSuggestions([CLAUDE]);
      const control = makeControl();
      render(<Harness initialVisible={false} control={control} />);

      act(() => {
        control.current?.requestThreadLaunch({
          agent: { source: 'custom', id: 'handoff-agent' },
          prompt: 'do it',
          documentPath: null,
          titleHint: null,
          attachments: null,
        });
        control.current?.setVisible(true);
      });
      expect(launchAgentThread).toHaveBeenCalledTimes(1);

      act(() => control.current?.setVisible(false));
      act(() => control.current?.setVisible(true));

      expect(launchAgentThread).toHaveBeenCalledTimes(1);
      expect(launchAgentThread.mock.calls[0]?.[0]?.agent).toEqual({
        source: 'custom',
        id: 'handoff-agent',
      });
    });

    test('a launch that fails to land re-enables reveal-seed once it is no longer in flight', () => {
      setInitialRosterIds(new Set());
      setDetectedRegisteredAgentSuggestions([CLAUDE]);
      const control = makeControl();
      render(<Harness initialVisible={false} control={control} />);

      act(() => {
        control.current?.requestThreadLaunch({
          agent: { source: 'custom', id: 'handoff-agent' },
          prompt: null,
          documentPath: null,
          titleHint: null,
          attachments: null,
        });
        control.current?.setVisible(true);
      });
      expect(launchAgentThread).toHaveBeenCalledTimes(1);

      mockInflightLaunch = false;
      act(() => control.current?.setVisible(false));
      act(() => control.current?.setVisible(true));

      expect(launchAgentThread).toHaveBeenCalledTimes(2);
      expect(launchAgentThread.mock.calls[1]?.[0]?.agent).toEqual({
        source: 'registry',
        id: 'claude-acp',
      });
    });

    test('a conversation created on one reveal is not duplicated on the next reveal', async () => {
      setInitialRosterIds(new Set());
      setDetectedRegisteredAgentSuggestions([CLAUDE]);
      const control = makeControl();
      render(<Harness initialVisible={false} control={control} />);

      act(() => control.current?.setVisible(true));
      expect(launchAgentThread).toHaveBeenCalledTimes(1);

      setOpenThreads([makeThread({ threadId: 't1', title: 'Seeded' })]);
      await screen.findByTestId('thread-view');

      act(() => control.current?.setVisible(false));
      act(() => control.current?.setVisible(true));
      expect(launchAgentThread).toHaveBeenCalledTimes(1);
    });
  });

  test('a dropped WS shows the reconnecting banner above the active thread', async () => {
    render(<Harness />);
    setOpenThreads([makeThread({ threadId: 't1', title: 'Work' })]);
    await screen.findByTestId('thread-view');

    expect(screen.queryByTestId('agent-thread-reconnecting')).toBeNull();

    setConnectionStatus('closed');
    expect(await screen.findByTestId('agent-thread-reconnecting')).toBeDefined();

    setConnectionStatus('open');
    await waitFor(() => expect(screen.queryByTestId('agent-thread-reconnecting')).toBeNull());
  });
});
