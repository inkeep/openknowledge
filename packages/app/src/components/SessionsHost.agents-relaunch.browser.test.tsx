import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { useState, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { SettingsPageOpenerContext } from '@/components/settings/settings-page-opener';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { noteAgentHostAnswer } from '@/lib/acp/agent-host';
import type { ChatLaunches } from '@/lib/acp/chat-launch';
import { getEnabledOverrides, inAppEnabledKey } from '@/lib/acp/enabled-agents';
import { passageAttachment } from '@/lib/acp/passage-attachment';
import type { RegisteredAgent } from '@/lib/acp/registered-agents';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { readThreadDraft, stageThreadDraft } from '@/lib/acp/thread-draft-staging';
import { queryClient } from '@/lib/data/query-client';
import type { OkDesktopBridge, OkTerminalDockState } from '@/lib/desktop-bridge-types';
import { toast } from '@/lib/toast';
import { createDeviceSettingsFixture } from '@/settings/root/device-settings-fixture.test-helper';
import { failedDeviceSettingsReadResponse } from '@/settings/root/device-settings-response.test-helper';
import { recordLiveRegions } from '@/test-utils/live-region-frames.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { requestActiveTerminalInput } from './handoff/terminal-input-events';
import type { AgentThreadLaunchDetail } from './handoff/thread-launch-events';
import { tabTitles } from './sessions-host-tabs.test-helper';

vi.doMock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({ activePath: null, activeTarget: null, systemProvider: null }),
}));

const composers = { ready: true, listeners: new Set<() => void>() };

function setComposersReady(ready: boolean): void {
  composers.ready = ready;
  for (const listener of composers.listeners) listener();
}

function subscribeComposers(listener: () => void): () => void {
  composers.listeners.add(listener);
  return () => composers.listeners.delete(listener);
}

vi.doMock('@/components/acp/ThreadView', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/acp/ThreadView')>();
  return {
    ...actual,
    ThreadView: ({ info, active }: { info: ThreadInfo; active: boolean }) => {
      const composerReady = useSyncExternalStore(subscribeComposers, () => composers.ready);
      if (launchRosterIsHeld && info.archived !== true)
        return <actual.ThreadView info={info} active={active} />;
      return (
        <div
          data-testid="thread-view"
          data-thread-id={info.threadId}
          data-archived={String(info.archived === true)}
          data-active={String(active)}
        >
          {composerReady ? <textarea data-testid="agent-thread-composer" /> : null}
        </div>
      );
    },
  };
});

const ACME = { source: 'registry', id: 'acme-agent', name: 'Acme' } as const;
let registeredAgents: readonly RegisteredAgent[] = [ACME];

vi.doMock('@/lib/acp/registered-agents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/registered-agents')>();
  return {
    ...actual,
    useRegisteredAgents: () => registeredAgents,
    useDefaultRegisteredAgent: () => null,
    getDefaultRegisteredAgent: () => null,
    registerAgent: () => {},
    hydrateRegisteredAgentMeta: () => {},
  };
});

const launchAgentThread = vi.fn<typeof import('@/lib/acp/launch-agent-thread').launchAgentThread>(
  async () => 'started',
);
let launchRosterIsHeld = false;
vi.doMock('@/lib/acp/launch-agent-thread', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/launch-agent-thread')>();
  return {
    ...actual,
    launchAgentThread,
    hasInflightThreadLaunch: () => launchRosterIsHeld && launchAgentThread.mock.calls.length > 0,
  };
});

vi.doMock('@/lib/acp/catalog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/catalog')>();
  return {
    ...actual,
    useAgentCatalogQuery: () => ({
      data: undefined,
      isLoading: false,
      isError: false,
      error: null,
      refetch: () => Promise.resolve(),
    }),
  };
});

vi.doMock('@/lib/restore-settle-timeout', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/restore-settle-timeout')>();
  return { ...actual, RESTORE_SETTLE_TIMEOUT_MS: 60_000 };
});

vi.mock('@/lib/acp/agent-choices-wait', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/agent-choices-wait')>();
  return { ...actual, AGENT_CHOICES_WAIT_MS: 60_000 };
});

const { SessionsHost } = await import('./SessionsHost');
const { AGENT_CHOICES_WAIT_MS } = await import('@/lib/acp/agent-choices-wait');
const { createChatLaunches } = await import('@/lib/acp/chat-launch');
const { createThreadLaunchQueue } = await import('@/lib/acp/thread-launch-queue');
const { launchAgentThread: launchThroughClient } = await vi.importActual<
  typeof import('@/lib/acp/launch-agent-thread')
>('@/lib/acp/launch-agent-thread');

type SavedAgentsOrder = NonNullable<OkTerminalDockState['agents']>;
type DockWrite = {
  surface: string;
  order?: string[];
  activeKey?: string | null;
  split?: { first: string; second: string };
};

type DeviceSettingsAnswer = Awaited<
  ReturnType<ReturnType<typeof createDeviceSettingsFixture>['settings']['get']>
>;

const realWebSocket = globalThis.WebSocket;
let sentFrames: Array<Record<string, unknown>> = [];

class FakeThreadSocket {
  static OPEN = 1;
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: unknown = null;
  onclose: unknown = null;
  onerror: unknown = null;
  constructor() {
    queueMicrotask(() => this.onopen?.());
  }
  send(raw: string): void {
    sentFrames.push(JSON.parse(raw) as Record<string, unknown>);
  }
  close(): void {
    this.readyState = 3;
  }
}

function archivedChat(threadId: string, title: string, createdAt: number): ThreadInfo {
  return {
    threadId,
    agent: { id: 'acme-agent', name: 'Acme', source: 'registry' },
    title,
    status: 'exited',
    createdAt,
    lastActivityAt: createdAt,
    lastSeq: 4,
    modes: null,
    configOptions: null,
    archived: true,
  };
}

function deliverRoster(threads: ThreadInfo[]): void {
  act(() => {
    getAgentThreadClient().receiveServerFrame(JSON.stringify({ op: 'threads', threads }));
  });
}

function relaunchedBridge(dockState: () => Promise<Partial<OkTerminalDockState>>) {
  const setDockState = vi.fn((_write: DockWrite) => ({ ok: true as const }));
  const bridge = {
    terminal: {
      getDockState: () =>
        dockState().then((state) => ({
          terminalVisible: false,
          agentPanelVisible: true,
          ...state,
        })),
      setDockState,
    },
    editor: { notifyViewMenuStateChanged: () => {} },
  } as unknown as OkDesktopBridge;
  return { bridge, setDockState };
}

function AgentsPanel({
  bridge,
  initialVisible = true,
  threadLaunch = null,
  chatLaunches: givenLaunches,
}: {
  bridge: OkDesktopBridge | null;
  initialVisible?: boolean;
  threadLaunch?: AgentThreadLaunchDetail | null;
  chatLaunches?: ChatLaunches;
}) {
  const [chatLaunches] = useState(() => {
    const launches =
      givenLaunches ?? createChatLaunches({ queue: createThreadLaunchQueue(() => undefined) });
    if (threadLaunch !== null) launches.request(threadLaunch);
    return launches;
  });
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(initialVisible);
  return (
    <>
      <div ref={setContainer} style={{ width: 420, height: 900, display: 'flex' }} />
      <SessionsHost
        surface="agents-panel"
        bridge={bridge}
        visible={visible}
        chatLaunches={chatLaunches}
        agentsVisibilityRestoreSettled
        onVisibleChange={setVisible}
        installedClis={{}}
        container={container}
        isShowing={container != null}
        onRequestEditorFocus={() => {}}
      />
    </>
  );
}

describe('SessionsHost — launch notices', () => {
  const ALREADY_STARTING = 'Already starting a chat with this agent — try again in a moment.';
  const LAUNCH_INTENT: AgentThreadLaunchDetail = {
    agent: { source: 'registry', id: 'claude-acp' },
    prompt: 'the words I just typed',
    documentPath: null,
    titleHint: null,
    attachments: null,
  };
  const CLAUDE = { source: 'registry', id: 'claude-acp', name: 'Claude Agent' } as const;

  beforeEach(() => {
    sentFrames = [];
    launchRosterIsHeld = true;
    launchAgentThread.mockReset().mockResolvedValue('started');
    localStorage.clear();
    globalThis.WebSocket = FakeThreadSocket as unknown as typeof WebSocket;
    getAgentThreadClient().setUrl('ws://relaunch.test/collab/thread');
    renderWithI18n(<BaseToaster />);
  });

  afterEach(() => {
    launchRosterIsHeld = false;
    act(() => toast.clearAll());
    cleanup();
    getAgentThreadClient().setUrl(null);
    globalThis.WebSocket = realWebSocket;
    registeredAgents = [ACME];
  });

  async function mountLaunchPanel({
    initialVisible = true,
    threadLaunch = null,
  }: {
    initialVisible?: boolean;
    threadLaunch?: AgentThreadLaunchDetail | null;
  } = {}) {
    renderWithI18n(
      <AgentsPanel bridge={null} initialVisible={initialVisible} threadLaunch={threadLaunch} />,
    );
    await act(async () => {});
    deliverRoster([]);
  }

  async function expectLaunchError() {
    await waitFor(() =>
      expect(shownNotices().filter(({ type }) => type === 'error')).toEqual([
        { type: 'error', title: ALREADY_STARTING, description: null },
      ]),
    );
  }

  function expectRetryForCollision() {
    expect(screen.queryByText("Couldn't start the agent thread.")).toBeNull();
    expect(screen.queryByText('Starting the agent…')).toBeNull();
    const warning = within(screen.getByTestId('sessions-dock-launch-deduped'));
    expect(warning.getByText(ALREADY_STARTING)).toBeVisible();
    return warning.getByRole('button', { name: 'Try again' });
  }

  test('retrying the service returns focus to the current chat when it reconnects', async () => {
    const client = getAgentThreadClient();
    const current = liveChat('current', 'Current', 1);
    const endpoint = { threadUrl: 'ws://replacement.test/thread', apiBase: '', token: '' };
    onTestFinished(() => noteAgentHostAnswer(endpoint));
    renderWithI18n(<AgentsPanel bridge={null} />);
    deliverRoster([current]);
    await waitFor(() => composerOf(current.threadId));
    act(() => {
      client.retireEndpoint();
      client.showAt(null);
      noteAgentHostAnswer(null);
    });
    await page.getByRole('button', { name: 'Retry' }).click();
    const retrying = page.getByRole('button', { name: 'Retrying' });
    await expect.element(retrying).toHaveFocus();
    act(() => {
      noteAgentHostAnswer(endpoint);
      client.showAt(endpoint.threadUrl);
    });
    deliverRoster([current]);
    await expect.element(retrying).not.toBeInTheDocument();
    expect(composerOf(current.threadId)).toHaveFocus();
  });

  test('replacing a background draft leaves the active chat selected and focused', async () => {
    const client = getAgentThreadClient();
    const background = liveChat('background', 'Background', 1);
    const current = liveChat('current', 'Current', 2);
    renderWithI18n(<AgentsPanel bridge={null} />);
    deliverRoster([background, current]);
    await waitFor(() => composerOf(background.threadId));
    await waitFor(() => expect(selectedTabTitle()).toBe('Current'));
    act(() => stageThreadDraft(background.threadId, 'Keep this draft'));
    await expect.poll(() => readThreadDraft(background.threadId)?.text).toBe('Keep this draft');
    await userEvent.click(composerOf(current.threadId));
    expect(composerOf(current.threadId)).toHaveFocus();
    act(() => {
      client.retireEndpoint();
      client.showAt('ws://replacement.test/thread');
    });
    deliverRoster([current]);
    const create = () => sentFrames.find((frame) => frame.op === 'create');
    await expect.poll(create).toBeDefined();
    const recovered = liveChat('recovered', 'Recovered', 3);
    await act(async () => {
      client.receiveServerFrame(
        JSON.stringify({ op: 'created', reqId: create()?.reqId, info: recovered }),
      );
    });
    await expect.poll(() => readThreadDraft(recovered.threadId)?.text).toBe('Keep this draft');
    expect(selectedTabTitle()).toBe('Current');
    expect(composerOf(current.threadId)).toHaveFocus();
  });

  async function recoverDraftOf(chat: ThreadInfo, surviving: ThreadInfo[]): Promise<ThreadInfo> {
    const client = getAgentThreadClient();
    act(() => stageThreadDraft(chat.threadId, 'Keep this draft'));
    await expect.poll(() => readThreadDraft(chat.threadId)?.text).toBe('Keep this draft');
    act(() => {
      client.retireEndpoint();
      client.showAt('ws://replacement.test/thread');
    });
    deliverRoster(surviving);
    const create = () => sentFrames.find((frame) => frame.op === 'create');
    await expect.poll(create).toBeDefined();
    const recovered = liveChat('recovered', 'Recovered', 3);
    await act(async () => {
      client.receiveServerFrame(
        JSON.stringify({ op: 'created', reqId: create()?.reqId, info: recovered }),
      );
    });
    await expect.poll(() => readThreadDraft(recovered.threadId)?.text).toBe('Keep this draft');
    return recovered;
  }

  test('replacing a draft shown in split view keeps both chats shown, with the current one selected and focused', async () => {
    const background = liveChat('background', 'Background', 1);
    const current = liveChat('current', 'Current', 2);
    renderWithI18n(<AgentsPanel bridge={null} />);
    deliverRoster([background, current]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Current'));
    await userEvent.click(screen.getByRole('tab', { name: /Background/ }), { button: 'right' });
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Open in split view' }));
    await waitFor(() => expect(shownChatIds()).toEqual([current.threadId, background.threadId]));
    await composerShown(current.threadId);
    await composerShown(background.threadId);
    await userEvent.click(composerOf(current.threadId));

    const recovered = await recoverDraftOf(background, [current]);

    expect(shownChatIds()).toEqual([current.threadId, recovered.threadId]);
    expect(selectedTabTitle()).toBe('Current');
    expect(composerOf(current.threadId)).toHaveFocus();
  });

  test('replacing the chat selected before the current one keeps offering it in split view', async () => {
    const earlier = liveChat('earlier', 'Earlier', 1);
    const current = liveChat('current', 'Current', 2);
    renderWithI18n(<AgentsPanel bridge={null} />);
    deliverRoster([earlier, current]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Current'));
    await userEvent.click(screen.getByRole('tab', { name: /Earlier/ }));
    await userEvent.click(screen.getByRole('tab', { name: /Current/ }));
    expect(selectedTabTitle()).toBe('Current');

    const recovered = await recoverDraftOf(earlier, [current]);

    await userEvent.click(screen.getByRole('tab', { name: /Current/ }), { button: 'right' });
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Open in split view' }));
    await waitFor(() => expect(shownChatIds()).toEqual([current.threadId, recovered.threadId]));
    expect(selectedTabTitle()).toBe('Current');
  });

  test('a selected chat whose pane holds focus keeps focus in its pane when its draft is replaced', async () => {
    const other = liveChat('other', 'Other', 1);
    const detached = liveChat('detached', 'Detached', 2);
    renderWithI18n(<AgentsPanel bridge={null} />);
    deliverRoster([other, detached]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Detached'));
    const pane = document.querySelector<HTMLElement>(
      `[role="tabpanel"][data-session-id="${detached.threadId}"]`,
    );
    pane?.focus();
    expect(pane).toHaveFocus();

    const recovered = await recoverDraftOf(detached, [other]);

    expect(selectedTabTitle()).toBe('Recovered');
    await expect.element(composerOf(recovered.threadId)).toHaveFocus();
  });

  test('Add to draft from Ask AI that meets a chat still starting reports that it was not added', async () => {
    launchAgentThread.mockResolvedValue('deduped');
    await mountLaunchPanel({ initialVisible: false });

    const onSettled = vi.fn();
    await act(async () => {
      requestActiveTerminalInput('fix this lint error', {
        submit: false,
        target: 'agents',
        onSettled,
      });
    });

    await expectLaunchError();
    expect(expectRetryForCollision()).toBeVisible();
    expect(onSettled.mock.calls).toEqual([['deduped']]);
  });

  test('Send from the Ask AI box while the first chat opens starts one carrying the passage card, and Add to draft gives it to the box that waits', async () => {
    const card = passageAttachment(
      {
        surface: 'wysiwyg',
        documentPath: 'guides/setup.md',
        markdown: 'Install the CLI first.',
        charLen: 22,
        lineCount: 1,
      },
      { text: 'Why first?', mentions: [] },
    );
    await mountLaunchPanel();
    await waitFor(() =>
      expect(launchAgentThread).toHaveBeenCalledWith(
        expect.objectContaining({ entryPoint: 'seed' }),
      ),
    );
    launchAgentThread.mockClear();

    await act(async () => {
      requestActiveTerminalInput('fallback paste', {
        submit: true,
        target: 'agents',
        passage: card,
      });
    });
    await act(async () => {
      requestActiveTerminalInput('fallback paste', {
        submit: false,
        target: 'agents',
        passage: card,
      });
    });

    expect(launchAgentThread).toHaveBeenCalledTimes(1);
    const [sent] = launchAgentThread.mock.calls.map(([request]) => request);
    expect(sent).toMatchObject({ attachments: [card] });
    expect(sent?.prompt).toBeNull();
    expect(sent?.stageDraft).toBeUndefined();
    const box = page.getByRole('tabpanel');
    await expect
      .element(box.getByTestId('agent-thread-pending-passage'))
      .toMatchTextContent('Why first?');
    await expect.element(box.getByRole('textbox')).toHaveFocus();
  });

  test.each([
    ['Send', true],
    ['Add to draft', false],
  ])(
    '%s from the Ask AI box with no agent set up opens agent setup and reports the question unsent',
    async (_, submit) => {
      registeredAgents = [];
      const openSettings = vi.fn(async () => {});
      renderWithI18n(
        <SettingsPageOpenerContext value={openSettings}>
          <AgentsPanel bridge={null} />
        </SettingsPageOpenerContext>,
      );
      await act(async () => {});
      deliverRoster([]);
      const onSettled = vi.fn();
      const ask = () =>
        act(async () => {
          requestActiveTerminalInput('fallback paste', { submit, target: 'agents', onSettled });
        });

      await ask();
      expect(openSettings.mock.calls).toEqual([['agent-connections']]);
      expect(onSettled.mock.calls).toEqual([['failed']]);
      expect(launchAgentThread).not.toHaveBeenCalled();

      registeredAgents = [ACME];
      cleanup();
      await mountLaunchPanel();
      await ask();
      if (!submit) {
        await expect
          .element(page.getByRole('tabpanel').getByRole('textbox'))
          .toHaveTextContent('fallback paste');
        return;
      }
      expect(launchAgentThread).toHaveBeenCalledWith(
        expect.objectContaining({ prompt: 'fallback paste' }),
      );
      expect(onSettled.mock.calls).toEqual([['failed'], ['started']]);
    },
  );

  describe('a question sent through the real launcher', () => {
    const creates = () => sentFrames.filter((frame) => frame.op === 'create');

    async function ask(text: string) {
      const onSettled = vi.fn();
      await act(async () => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        requestActiveTerminalInput(text, { submit: true, target: 'agents', onSettled });
      });
      return onSettled;
    }

    async function answerCreate(
      create: Record<string, unknown> | undefined,
      answer: Record<string, unknown>,
    ) {
      await act(async () => {
        getAgentThreadClient().receiveServerFrame(
          JSON.stringify({ reqId: create?.reqId, ...answer }),
        );
      });
    }

    const refuseCreate = (create: Record<string, unknown> | undefined) =>
      answerCreate(create, { op: 'error', code: 'capacity', message: 'at capacity' });

    async function acceptCreate(create: Record<string, unknown> | undefined) {
      const chat = liveChat('started', 'Started', 1);
      await answerCreate(create, { op: 'created', info: chat });
      await waitFor(() => expect(selectedTabTitle()).toBe(chat.title));
    }

    beforeEach(() => {
      launchAgentThread.mockImplementation(launchThroughClient);
    });

    test('waits for the chat the panel opened by itself, then starts its own', async () => {
      await mountLaunchPanel();
      await expect.poll(creates).toHaveLength(1);

      const onSettled = await ask('fix this lint error');
      expect(onSettled).not.toHaveBeenCalled();
      await acceptCreate(creates()[0]);

      await expect
        .poll(() => creates().map((create) => create.prompt))
        .toEqual([undefined, 'fix this lint error']);
      await acceptCreate(creates()[1]);
      await expect.poll(() => onSettled.mock.calls).toEqual([['started']]);
      expect(shownNotices()).toEqual([]);
    });

    test('about a second passage waits for the first one and starts its own chat, also when the first is refused', async () => {
      await mountLaunchPanel({ initialVisible: false });
      const first = await ask('explain the first passage');
      const second = await ask('explain the second passage');
      await expect
        .poll(() => creates().map((create) => create.prompt))
        .toEqual(['explain the first passage']);

      await refuseCreate(creates()[0]);

      await expect
        .poll(() => creates().map((create) => create.prompt))
        .toEqual(['explain the first passage', 'explain the second passage']);
      await acceptCreate(creates()[1]);
      await expect.poll(() => second.mock.calls).toEqual([['started']]);
      expect(first.mock.calls).toEqual([['failed']]);
    });

    test.for(['stays', 'is closed'])(
      'waits behind a new chat that itself waits for an earlier question, unless that chat is closed (it %s)',
      async (fate) => {
        await mountLaunchPanel({ initialVisible: false });
        await ask('explain the first passage');
        await expect.poll(creates).toHaveLength(1);
        await page.getByRole('button', { name: 'New chat', exact: true }).click();
        await expect.poll(() => launchAgentThread.mock.calls).toHaveLength(2);
        if (fate === 'is closed')
          await page.getByRole('button', { name: 'Close New chat' }).click();
        const second = await ask('explain the second passage');

        await acceptCreate(creates()[0]);
        if (fate === 'stays') {
          await expect.poll(creates).toHaveLength(2);
          await answerCreate(creates()[1], {
            op: 'created',
            info: liveChat('empty', 'Empty', 2),
          });
        }

        const sent = ['explain the first passage', 'explain the second passage'];
        await expect
          .poll(() => creates().map((create) => create.prompt))
          .toEqual(fate === 'stays' ? [sent[0], undefined, sent[1]] : sent);
        await acceptCreate(creates().at(-1));
        await expect.poll(() => second.mock.calls).toEqual([['started']]);
      },
    );

    test.for(['brain', 'Home'])(
      'marks the same prompt from %s as sending while Try again starts its chat',
      async (source) => {
        const { CreatePromptComposer } = await import('./empty-state/CreatePromptComposer');
        const { ExternalHandoffGateProvider } = await import('./handoff/ExternalHandoffGate');
        const { subscribeToAgentThreadLaunchRequests } = await import(
          './handoff/thread-launch-events'
        );
        const { saveStickyAgent, threadAgentId } = await import('@/lib/unified-agent-store');
        const { __resetComposerDraftForTests } = await import('./composer-draft-store');
        onTestFinished(() => {
          __resetComposerDraftForTests();
          sessionStorage.clear();
        });
        const { parseDeviceBrainId } = await import('@inkeep/openknowledge-core/names');
        const { enterBrain, switchBrainScope } = await import('@/lib/brain-scope');
        const brainId = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
        if (brainId === undefined) throw new Error('Invalid fixture brain ID');
        enterBrain({ brain: { host: 'device', brainId }, server: window.location.origin });
        getAgentThreadClient().setUrl('ws://relaunch.test/collab/thread');
        onTestFinished(() => switchBrainScope({ brainPath: null }));
        if (source === 'Home') {
          const { rememberHomeAsk, queueHomeArrival } = await import('@/lib/home-ask');
          rememberHomeAsk({
            brainPath: window.location.pathname,
            agent: threadAgentId(ACME),
            agentName: ACME.name,
            prompt: 'Review the agenda',
          });
          queueHomeArrival();
        }
        saveStickyAgent(threadAgentId(ACME));
        const launches = createChatLaunches({ queue: createThreadLaunchQueue(() => undefined) });
        const launched = Promise.withResolvers<void>();
        onTestFinished(
          subscribeToAgentThreadLaunchRequests((detail) => {
            launches.request(detail);
            launched.resolve();
          }),
        );
        renderWithI18n(
          <ExternalHandoffGateProvider>
            <CreatePromptComposer scenario="existing-repo" />
          </ExternalHandoffGateProvider>,
        );
        const box = page.getByRole('textbox', { name: 'Ask an agent' });
        if (source === 'brain') {
          await box.fill('Review the agenda');
          await userEvent.keyboard('{Enter}');
        }
        await launched.promise;
        expect(launches.waiting()?.prompt).toBe('Review the agenda');
        renderWithI18n(<AgentsPanel bridge={null} chatLaunches={launches} />);
        deliverRoster([]);
        await expect.poll(creates).toHaveLength(1);
        await refuseCreate(creates()[0]);
        await page.getByRole('button', { name: 'Try again', exact: true }).click();
        await expect.poll(creates).toHaveLength(2);
        await expect
          .element(page.getByTestId('create-with-agent'))
          .toHaveAttribute('aria-busy', 'true');
        await box.click();
        await userEvent.keyboard('{Enter}');
        await refuseCreate(creates()[1]);
        await expect
          .element(page.getByTestId('create-with-agent'))
          .not.toHaveAttribute('aria-busy');
        await expect.element(box).toHaveTextContent('Review the agenda');
        await page.getByRole('button', { name: 'Try again', exact: true }).click();
        await expect.poll(creates).toHaveLength(3);
        await acceptCreate(creates()[2]);
        await expect.element(box).toHaveTextContent('');
        expect(creates()).toHaveLength(3);
      },
    );

    test('is reported unsent when its chat is refused in an empty panel, and sent once Try again works', async () => {
      await mountLaunchPanel({ initialVisible: false });
      const onSettled = await ask('fix this lint error');
      await expect.poll(creates).toHaveLength(1);
      await refuseCreate(creates()[0]);
      await expect.poll(() => onSettled.mock.calls).toEqual([['failed']]);

      await page.getByRole('button', { name: 'Try again' }).click();

      await expect
        .poll(() => creates().map((create) => create.prompt))
        .toEqual(['fix this lint error', 'fix this lint error']);
      await acceptCreate(creates()[1]);
      await expect.poll(() => onSettled.mock.calls).toEqual([['failed'], ['started']]);
    });

    test('is reported unsent when its chat is refused beside a chat that opened meanwhile', async () => {
      await mountLaunchPanel({ initialVisible: false });
      const onSettled = await ask('fix this lint error');
      await expect.poll(creates).toHaveLength(1);
      deliverRoster([liveChat('other', 'Other', 1)]);
      await waitFor(() => expect(selectedTabTitle()).toBe('Other'));
      expect(onSettled).not.toHaveBeenCalled();

      await refuseCreate(creates()[0]);

      await expect.poll(() => onSettled.mock.calls).toEqual([['failed']]);
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    });
  });

  test('a deduped launch does not hide the tracked launch failure', async () => {
    const tracked = Promise.withResolvers<'failed'>();
    onTestFinished(() => tracked.resolve('failed'));
    launchAgentThread
      .mockImplementationOnce(() => tracked.promise)
      .mockResolvedValueOnce('deduped');
    await mountLaunchPanel();
    await waitFor(() => expect(launchAgentThread).toHaveBeenCalledTimes(1));

    await act(async () => {
      requestActiveTerminalInput('fix this lint error', {
        newTab: true,
        submit: false,
        target: 'agents',
      });
    });

    await expectLaunchError();
    expect(tabTitles()).toEqual(['New chat']);
    await act(async () => tracked.resolve('failed'));

    expect(await screen.findByText("Couldn't open the chat. Try again.")).toBeVisible();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible();
  });

  test('reports a collision rather than eating the typed prompt', async () => {
    registeredAgents = [CLAUDE];
    launchAgentThread.mockResolvedValue('deduped');
    await mountLaunchPanel({ threadLaunch: LAUNCH_INTENT });

    await expectLaunchError();
  });

  test('a launch that starts says nothing', async () => {
    registeredAgents = [CLAUDE];
    const read = recordLiveRegions();
    const writes = () =>
      read().flatMap(({ kind, element, state }) =>
        kind === 'write' && element.matches('[data-slot="toast-viewport"]') && state.text
          ? [state.text]
          : [],
      );
    const title = 'Known launch error';
    const id = toast.show({ title, tone: 'error' });
    await waitFor(() => expect(writes()).toEqual([title]));
    act(() => toast.clear(id));
    await waitFor(() => expect(shownNotices()).toEqual([]));

    await mountLaunchPanel({ threadLaunch: LAUNCH_INTENT });

    expect(launchAgentThread).toHaveBeenCalledTimes(1);
    expect(writes()).toEqual([title]);
  });

  test('a chat sent while an empty panel waits for an agent starts alone once an agent is set up', async () => {
    registeredAgents = [];
    const pending = Promise.withResolvers<'started'>();
    onTestFinished(() => pending.resolve('started'));
    launchAgentThread.mockImplementation(() => pending.promise);
    const launches = createChatLaunches({ queue: createThreadLaunchQueue(() => undefined) });
    const panel = () => <AgentsPanel bridge={null} chatLaunches={launches} />;
    const view = renderWithI18n(panel());
    await act(async () => {});
    deliverRoster([]);
    await act(async () => {});
    expect(launchAgentThread).not.toHaveBeenCalled();

    act(() => launches.request(LAUNCH_INTENT));
    expect(launchAgentThread).toHaveBeenCalledTimes(1);
    registeredAgents = [CLAUDE];
    view.rerender(panel());
    await act(async () => {});

    expect(launchAgentThread.mock.calls.map(([request]) => request.prompt)).toEqual([
      'the words I just typed',
    ]);
  });

  test('a new chat waits while the agent service is down, beside its own retry, and starts once the service is back', async () => {
    registeredAgents = [CLAUDE];
    const client = getAgentThreadClient();
    const endpoint = { threadUrl: 'ws://replacement.test/thread', apiBase: '', token: '' };
    onTestFinished(() => noteAgentHostAnswer(endpoint));
    const current = liveChat('current', 'Current', 1);
    renderWithI18n(<AgentsPanel bridge={null} />);
    deliverRoster([current]);
    await waitFor(() => composerOf(current.threadId));
    act(() => {
      client.retireEndpoint();
      client.showAt(null);
      noteAgentHostAnswer(null);
    });

    await page.getByRole('button', { name: 'New chat', exact: true }).click();
    await userEvent.keyboard('Rose');
    const panel = page.getByRole('tabpanel');
    await expect.element(panel.getByRole('button', { name: 'Retry' })).toBeVisible();
    expect(panel.getByRole('alert').query()).toBeNull();
    expect(launchAgentThread).not.toHaveBeenCalled();

    act(() => {
      noteAgentHostAnswer(endpoint);
      client.showAt(endpoint.threadUrl);
    });
    deliverRoster([current]);
    await waitFor(() => expect(launchAgentThread).toHaveBeenCalledTimes(1));
    await expect.element(panel.getByRole('textbox')).toHaveTextContent('Rose');
  });

  test('a failed automatic launch offers a retry', async () => {
    registeredAgents = [CLAUDE];
    launchAgentThread.mockResolvedValue('failed');
    await mountLaunchPanel();

    const failure = page.getByText("Couldn't open the chat. Try again.");
    await expect.element(failure).toBeVisible();
    await page.getByRole('button', { name: 'Try again' }).click();

    await waitFor(() => expect(launchAgentThread).toHaveBeenCalledTimes(2));
    await expect.element(failure).toBeVisible();
    await expect.element(page.getByRole('tabpanel').getByRole('textbox')).toHaveFocus();
  });
});

describe("SessionsHost — the first chat while this computer's agent choices load", () => {
  const OTHER = { source: 'registry', id: 'other-agent', name: 'Other' } as const;
  const launchedAgents = () => launchAgentThread.mock.calls.map(([request]) => request.agent.id);

  function turnedOff(...agents: Array<{ source: string; id: string }>): DeviceSettingsAnswer {
    return {
      settings: {
        'agents.inMenus': {
          value: Object.fromEntries(
            agents.map(({ source, id }) => [inAppEnabledKey(source, id), false]),
          ),
          source: 'chosen',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
      },
    };
  }

  beforeEach(() => {
    sentFrames = [];
    launchRosterIsHeld = true;
    registeredAgents = [ACME, OTHER];
    launchAgentThread.mockReset().mockReturnValue(new Promise(() => {}));
    localStorage.clear();
    globalThis.WebSocket = FakeThreadSocket as unknown as typeof WebSocket;
    getAgentThreadClient().setUrl('ws://relaunch.test/collab/thread');
  });

  afterEach(() => {
    launchRosterIsHeld = false;
    cleanup();
    getAgentThreadClient().setUrl(null);
    globalThis.WebSocket = realWebSocket;
    registeredAgents = [ACME];
  });

  async function openPanelWhileSettingsLoad(openChats: ThreadInfo[] = []) {
    const device = createDeviceSettingsFixture(queryClient);
    const read = Promise.withResolvers<DeviceSettingsAnswer>();
    device.endpoint.answerLocal('device.settings.get', () => read.promise);
    const panel = renderWithI18n(
      <device.Wrapper>
        <BaseToaster />
        <AgentsPanel bridge={null} />
      </device.Wrapper>,
    );
    onTestFinished(() => act(() => toast.clearAll()));
    await act(async () => {});
    deliverRoster(openChats);
    if (openChats.length === 0) await screen.findByText('Starting the agent…');
    return { ...read, leave: panel.unmount };
  }

  test('waits for the choices, then starts one chat with an agent that is on', async () => {
    const read = await openPanelWhileSettingsLoad();
    expect(launchedAgents()).toEqual([]);

    read.resolve(turnedOff(ACME));

    await waitFor(() => expect(launchedAgents()).toEqual([OTHER.id]));
  });

  test('New chat pressed during the wait starts that one chat and no second one', async () => {
    const read = await openPanelWhileSettingsLoad();
    const newChat = page.getByRole('button', { name: 'New chat', exact: true });
    await newChat.click();
    await newChat.click();
    expect(launchedAgents()).toEqual([]);

    read.resolve(turnedOff(ACME));

    await waitFor(() => expect(launchedAgents()).toEqual([OTHER.id]));
    await act(async () => {});
    expect(launchedAgents()).toEqual([OTHER.id]);
  });

  test('New chat pressed during the wait beside an open chat starts a chat with an agent that is on', async () => {
    const read = await openPanelWhileSettingsLoad([liveChat('open', 'Open', 1)]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Open'));
    await page.getByRole('button', { name: 'New chat', exact: true }).click();
    expect(launchedAgents()).toEqual([]);

    read.resolve(turnedOff(ACME));

    await waitFor(() => expect(launchedAgents()).toEqual([OTHER.id]));
  });

  const sendText = (text: string) =>
    act(async () => {
      requestActiveTerminalInput(text, { target: 'agents' });
    });
  const launchedDrafts = () => launchAgentThread.mock.calls.map(([request]) => request.stageDraft);

  test('text sent after New chat during the wait goes into the box that waits, and one chat starts for both', async () => {
    const read = await openPanelWhileSettingsLoad();
    await page.getByRole('button', { name: 'New chat', exact: true }).click();
    await sendText('Tidy this paragraph');
    const box = page.getByRole('tabpanel').getByRole('textbox');
    await expect.element(box).toHaveTextContent('Tidy this paragraph');
    expect(launchedAgents()).toEqual([]);

    await act(async () => read.resolve(turnedOff(ACME)));
    await waitFor(() => expect(launchedAgents()).toEqual([OTHER.id]));
    await act(async () => {});

    expect(launchedAgents()).toEqual([OTHER.id]);
    await expect.element(box).toHaveTextContent('Tidy this paragraph');
    expect(shownNotices()).toEqual([]);
  });

  test('a second text sent during the wait while the first one starts tells its sender that it was not sent', async () => {
    launchAgentThread.mockReturnValueOnce(new Promise(() => {})).mockResolvedValueOnce('deduped');
    await openPanelWhileSettingsLoad();

    await sendText('Tidy this paragraph');
    await sendText('Shorten the title');

    expect(launchedDrafts()).toEqual(['Tidy this paragraph', 'Shorten the title']);
    await waitFor(() =>
      expect(shownNotices().map(({ title }) => title)).toEqual([
        'Already starting a chat with this agent — try again in a moment.',
      ]),
    );
  });

  test('text sent during the wait has started its chat before the panel is left', async () => {
    const read = await openPanelWhileSettingsLoad();
    await sendText('Tidy this paragraph');

    read.leave();

    expect(launchedDrafts()).toEqual(['Tidy this paragraph']);
  });

  test('text sent during the wait has started its chat when the choices leave no agent on', async () => {
    const read = await openPanelWhileSettingsLoad();
    await sendText('Tidy this paragraph');

    await act(async () => read.resolve(turnedOff(ACME, OTHER)));
    await waitFor(() => expect(Object.keys(getEnabledOverrides())).toHaveLength(2));

    expect(launchedDrafts()).toEqual(['Tidy this paragraph']);
  });

  test('starts without the choices when they cannot be read, and the log says so', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const device = createDeviceSettingsFixture(queryClient);
    device.endpoint.answerLocal('device.settings.get', failedDeviceSettingsReadResponse);
    renderWithI18n(
      <device.Wrapper>
        <AgentsPanel bridge={null} />
      </device.Wrapper>,
    );
    await act(async () => {});
    deliverRoster([]);

    await waitFor(() => expect(launchedAgents()).toEqual([ACME.id]));
    expect(warn.mock.calls.map(([message]) => message)).toContainEqual(
      expect.stringContaining('agent choices unread'),
    );
  });

  test('starts anyway once the wait for the choices is over, and the log says so', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const device = createDeviceSettingsFixture(queryClient);
    device.endpoint.answerLocal('device.settings.get', () => new Promise(() => {}));
    renderWithI18n(
      <device.Wrapper>
        <AgentsPanel bridge={null} />
      </device.Wrapper>,
    );
    await act(async () => {});
    deliverRoster([]);
    await act(async () => vi.advanceTimersByTimeAsync(AGENT_CHOICES_WAIT_MS - 100));
    expect(launchedAgents()).toEqual([]);

    await act(async () => vi.advanceTimersByTimeAsync(200));

    expect(launchedAgents()).toEqual([ACME.id]);
    expect(warn.mock.calls.map(([message]) => message)).toContainEqual(
      expect.stringContaining('agent choices unread'),
    );
  });
});

function threadViews(): Array<{ threadId: string; archived: string; active: string }> {
  return screen.queryAllByTestId('thread-view').map((node) => ({
    threadId: node.getAttribute('data-thread-id') ?? '',
    archived: node.getAttribute('data-archived') ?? '',
    active: node.getAttribute('data-active') ?? '',
  }));
}

function shownChatIds(): string[] {
  return [...document.querySelectorAll<HTMLElement>('[role="tabpanel"][data-session-id]')]
    .filter((panel) => !panel.hidden && !panel.inert)
    .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
    .map((panel) => panel.dataset.sessionId ?? '');
}

function selectedTabTitle(): string {
  const tab = screen.getByRole('tab', { selected: true });
  return tab.querySelector('[data-tab-title]')?.textContent ?? tab.textContent ?? '';
}

async function composerShown(threadId: string): Promise<void> {
  const panel = document.querySelector<HTMLElement>(
    `[role="tabpanel"][data-session-id="${threadId}"]`,
  );
  if (panel === null) throw new Error(`no panel for ${threadId}`);
  await expect
    .element(page.elementLocator(panel).getByTestId('agent-thread-composer'))
    .toBeVisible();
}

function composerOf(threadId: string): HTMLElement {
  const composer = document.querySelector<HTMLElement>(
    `[role="tabpanel"][data-session-id="${threadId}"] [data-testid="agent-thread-composer"]`,
  );
  if (composer === null) throw new Error(`no composer for ${threadId}`);
  return composer;
}

function agentsWrites(setDockState: { mock: { calls: Array<[DockWrite]> } }): DockWrite[] {
  return setDockState.mock.calls.map(([call]) => call).filter((call) => call.surface === 'agents');
}

function lastAgentsWrite(setDockState: { mock: { calls: Array<[DockWrite]> } }): DockWrite {
  const write = setDockState.mock.calls
    .map(([call]) => call)
    .filter((call) => call.surface === 'agents')
    .at(-1);
  if (write === undefined) throw new Error('the agents panel saved nothing');
  return write;
}

function subscribedThreadIds(): unknown[] {
  return sentFrames.filter((frame) => frame.op === 'subscribe').map((frame) => frame.threadId);
}

const liveChat = (threadId: string, title: string, createdAt: number): ThreadInfo => ({
  ...archivedChat(threadId, title, createdAt),
  status: 'ready',
  archived: false,
});

const ALPHA = archivedChat('thread-alpha', 'Alpha', 1);
const BETA = archivedChat('thread-beta', 'Beta', 2);
const CLOSED_BEFORE_QUIT = archivedChat('thread-closed', 'Closed before quit', 3);
const SAVED: SavedAgentsOrder = {
  order: ['thread-beta', 'thread-deleted', 'thread-alpha'],
  activeKey: 'thread-alpha',
};

describe('SessionsHost: agents panel after a desktop relaunch', () => {
  beforeEach(() => {
    sentFrames = [];
    launchAgentThread.mockReset();
    composers.ready = true;
    localStorage.clear();
    globalThis.WebSocket = FakeThreadSocket as unknown as typeof WebSocket;
    getAgentThreadClient().setUrl('ws://relaunch.test/collab/thread');
  });

  afterEach(() => {
    cleanup();
    getAgentThreadClient().setUrl(null);
    globalThis.WebSocket = realWebSocket;
  });

  test('reopens the chats that were open at quit, in their saved order, with the saved active chat', async () => {
    const { bridge } = relaunchedBridge(async () => ({ agents: SAVED }));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});

    deliverRoster([ALPHA, BETA, CLOSED_BEFORE_QUIT]);

    await waitFor(() => expect(tabTitles()).toEqual(['Beta', 'Alpha']));
    await waitFor(() =>
      expect(threadViews()).toContainEqual({
        threadId: 'thread-alpha',
        archived: 'true',
        active: 'true',
      }),
    );
    expect(new Set(subscribedThreadIds())).toEqual(new Set(['thread-alpha', 'thread-beta']));
    expect(launchAgentThread).not.toHaveBeenCalled();
  });

  test('restores the saved chats when the roster lands before the saved order is read', async () => {
    const savedOrder = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge } = relaunchedBridge(() => savedOrder.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});

    deliverRoster([ALPHA, BETA, CLOSED_BEFORE_QUIT]);
    await act(async () => {
      savedOrder.resolve({ agents: SAVED });
    });

    await waitFor(() => expect(tabTitles()).toEqual(['Beta', 'Alpha']));
    expect(launchAgentThread).not.toHaveBeenCalled();
  });

  test('keeps the saved active chat when the roster arrives after the reload hold on the active tab expires', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { bridge } = relaunchedBridge(async () => ({ agents: SAVED }));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });

    deliverRoster([ALPHA, BETA]);
    await act(async () => {});
    await act(async () => {});

    expect(tabTitles()).toEqual(['Beta', 'Alpha']);
    expect(threadViews().filter((view) => view.active === 'true')).toEqual([
      { threadId: 'thread-alpha', archived: 'true', active: 'true' },
    ]);
  });

  test('a restored chat the user closes stays closed when the roster arrives again', async () => {
    const { bridge } = relaunchedBridge(async () => ({ agents: SAVED }));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([ALPHA, BETA]);
    await waitFor(() => expect(tabTitles()).toEqual(['Beta', 'Alpha']));

    act(() => {
      getAgentThreadClient().closeThread('thread-beta');
    });
    await waitFor(() => expect(tabTitles()).toEqual(['Alpha']));

    deliverRoster([ALPHA, BETA]);
    await act(async () => {});

    expect(tabTitles()).toEqual(['Alpha']);
  });

  test('never saves an empty chat order while the restored chats are still arriving', async () => {
    const { bridge, setDockState } = relaunchedBridge(async () => ({ agents: SAVED }));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});

    deliverRoster([ALPHA, BETA]);

    await waitFor(() => expect(tabTitles()).toEqual(['Beta', 'Alpha']));
    const agentsWrites = setDockState.mock.calls
      .map(([write]) => write)
      .filter((write) => write.surface === 'agents');
    expect(agentsWrites.at(-1)).toEqual({
      surface: 'agents',
      order: ['thread-beta', 'thread-alpha'],
      activeKey: 'thread-alpha',
    });
    expect(agentsWrites.filter((write) => write.order?.length === 0)).toEqual([]);
  });

  test('saves a chat closed while a new one opens in front, and keeps the chat behind it as the selected one', async () => {
    const { bridge, setDockState } = relaunchedBridge(async () => ({ agents: SAVED }));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([ALPHA, BETA]);
    await waitFor(() => expect(tabTitles()).toEqual(['Beta', 'Alpha']));

    await page.getByRole('button', { name: 'New chat', exact: true }).click();
    expect(selectedTabTitle()).toBe('New chat');
    act(() => getAgentThreadClient().closeThread('thread-beta'));

    await waitFor(() =>
      expect(lastAgentsWrite(setDockState)).toMatchObject({
        order: ['thread-alpha'],
        activeKey: 'thread-alpha',
      }),
    );
  });

  test('shows the two chats that were shown together at quit, with the saved one focused', async () => {
    const { bridge, setDockState } = relaunchedBridge(async () => ({
      agents: { ...SAVED, split: { first: 'thread-beta', second: 'thread-alpha' } },
    }));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});

    deliverRoster([ALPHA, BETA]);

    await waitFor(() => expect(shownChatIds()).toEqual(['thread-beta', 'thread-alpha']));
    expect(selectedTabTitle()).toBe('Alpha');
    await waitFor(() =>
      expect(lastAgentsWrite(setDockState)).toEqual({
        surface: 'agents',
        order: ['thread-beta', 'thread-alpha'],
        activeKey: 'thread-alpha',
        split: { first: 'thread-beta', second: 'thread-alpha' },
      }),
    );
  });

  test('saves the two chats shown together, and forgets them when the split closes', async () => {
    const { bridge, setDockState } = relaunchedBridge(async () => ({ agents: SAVED }));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([ALPHA, BETA]);
    await waitFor(() => expect(tabTitles()).toEqual(['Beta', 'Alpha']));
    expect(shownChatIds()).toEqual(['thread-alpha']);

    await userEvent.click(screen.getByRole('tab', { name: /Beta/ }), { button: 'right' });
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Open in split view' }));

    await waitFor(() => expect(shownChatIds()).toEqual(['thread-alpha', 'thread-beta']));
    await waitFor(() =>
      expect(lastAgentsWrite(setDockState).split).toEqual({
        first: 'thread-alpha',
        second: 'thread-beta',
      }),
    );

    await userEvent.click(screen.getByRole('tab', { name: /Beta/ }), { button: 'right' });
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Close split view' }));

    await waitFor(() => expect(shownChatIds()).toHaveLength(1));
    await waitFor(() => expect(lastAgentsWrite(setDockState)).not.toHaveProperty('split'));
  });

  const BETA_LIVE = liveChat('thread-beta', 'Beta', 2);
  const ALPHA_LIVE = liveChat('thread-alpha', 'Alpha', 1);
  const SAVED_PAIR: SavedAgentsOrder = {
    order: ['thread-alpha', 'thread-beta'],
    activeKey: 'thread-alpha',
    split: { first: 'thread-beta', second: 'thread-alpha' },
  };

  test('shows the saved pair, and moves the cursor to the saved chat, when both were open before the layout was read', async () => {
    const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge } = relaunchedBridge(() => savedLayout.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await waitFor(() => expect(tabTitles()).toEqual(['Alpha', 'Beta']));
    await waitFor(() => expect(selectedTabTitle()).toBe('Beta'));
    await waitFor(() => composerOf('thread-beta'));
    act(() => composerOf('thread-beta').focus());
    expect(document.activeElement).toBe(composerOf('thread-beta'));

    await act(async () => {
      savedLayout.resolve({ agents: SAVED_PAIR });
    });

    await waitFor(() => expect(shownChatIds()).toEqual(['thread-beta', 'thread-alpha']));
    expect(selectedTabTitle()).toBe('Alpha');
    await waitFor(() => expect(document.activeElement).toBe(composerOf('thread-alpha')));
  });

  test('keeps the saved pair and moves the cursor when the app had put it in a chat the pair leaves out', async () => {
    const GAMMA_LIVE = liveChat('thread-gamma', 'Gamma', 3);
    const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge, setDockState } = relaunchedBridge(() => savedLayout.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE, GAMMA_LIVE]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Gamma'));
    await waitFor(() => composerOf('thread-gamma'));
    act(() => composerOf('thread-gamma').focus());

    await act(async () => {
      savedLayout.resolve({ agents: SAVED_PAIR });
    });

    await waitFor(() => expect(shownChatIds()).toEqual(['thread-beta', 'thread-alpha']));
    expect(selectedTabTitle()).toBe('Alpha');
    await waitFor(() => expect(document.activeElement).toBe(composerOf('thread-alpha')));
    await waitFor(() =>
      expect(lastAgentsWrite(setDockState).split).toEqual({
        first: 'thread-beta',
        second: 'thread-alpha',
      }),
    );
  });

  test('keeps a chat the person clicked into in front when the saved pair leaves it out', async () => {
    const GAMMA_LIVE = liveChat('thread-gamma', 'Gamma', 3);
    const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge } = relaunchedBridge(() => savedLayout.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE, GAMMA_LIVE]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Gamma'));
    await waitFor(() => composerOf('thread-gamma'));
    await userEvent.click(composerOf('thread-gamma'));

    await act(async () => {
      savedLayout.resolve({ agents: SAVED_PAIR });
    });
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });

    expect(shownChatIds()).toEqual(['thread-gamma']);
    expect(selectedTabTitle()).toBe('Gamma');
    expect(document.activeElement).toBe(composerOf('thread-gamma'));
  });

  test('selects the saved chat once the layout is read when the chats were already open, and moves the cursor there', async () => {
    const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge } = relaunchedBridge(() => savedLayout.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Beta'));
    await waitFor(() => composerOf('thread-beta'));
    act(() => composerOf('thread-beta').focus());

    await act(async () => {
      savedLayout.resolve({
        agents: { order: ['thread-alpha', 'thread-beta'], activeKey: 'thread-alpha' },
      });
    });

    await waitFor(() => expect(selectedTabTitle()).toBe('Alpha'));
    await waitFor(() => expect(document.activeElement).toBe(composerOf('thread-alpha')));
  });

  test('keeps a chat the person is typing in front when the saved chat has to be reopened from history', async () => {
    const GAMMA_LIVE = liveChat('thread-gamma', 'Gamma', 3);
    const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge } = relaunchedBridge(() => savedLayout.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([ALPHA, BETA, GAMMA_LIVE]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Gamma'));
    await waitFor(() => composerOf('thread-gamma'));
    await userEvent.type(composerOf('thread-gamma'), 'Draft');

    await act(async () => {
      savedLayout.resolve({
        agents: {
          order: ['thread-alpha', 'thread-beta', 'thread-gamma'],
          activeKey: 'thread-alpha',
          split: { first: 'thread-beta', second: 'thread-alpha' },
        },
      });
    });

    await waitFor(() => expect(tabTitles()).toEqual(['Alpha', 'Beta', 'Gamma']));
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(shownChatIds()).toEqual(['thread-gamma']);
    expect(selectedTabTitle()).toBe('Gamma');
    expect(document.activeElement).toBe(composerOf('thread-gamma'));
  });

  test('keeps the saved pair, with the chat in front, when the person types in one of its chats as the layout is applied', async () => {
    const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge } = relaunchedBridge(() => savedLayout.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Beta'));
    await waitFor(() => composerOf('thread-beta'));
    act(() => composerOf('thread-beta').focus());

    await act(async () => {
      savedLayout.resolve({ agents: SAVED_PAIR });
      for (let hop = 0; hop < 50; hop += 1) await Promise.resolve();
      composerOf('thread-beta').dispatchEvent(
        new KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true }),
      );
    });

    await waitFor(() => expect(shownChatIds()).toEqual(['thread-beta', 'thread-alpha']));
    expect(selectedTabTitle()).toBe('Beta');
    expect(document.activeElement).toBe(composerOf('thread-beta'));
  });

  test('does not count a modifier press or a Tab out of a chat the app put the cursor in as using it', async () => {
    const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge } = relaunchedBridge(() => savedLayout.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Beta'));
    await waitFor(() => composerOf('thread-beta'));
    act(() => composerOf('thread-beta').focus());
    await userEvent.keyboard('{Shift}');
    await userEvent.keyboard('{Tab}');
    expect(document.activeElement?.closest('[role="tabpanel"]') ?? null).toBeNull();

    await act(async () => {
      savedLayout.resolve({
        agents: { order: ['thread-alpha', 'thread-beta'], activeKey: 'thread-alpha' },
      });
    });

    await waitFor(() => expect(selectedTabTitle()).toBe('Alpha'));
  });

  test.each([
    {
      entry: 'moves into it with Tab',
      enter: async () => {
        act(() => screen.getByTestId('agent-thread-history').focus());
        await userEvent.keyboard('{Tab}');
        expect(document.activeElement?.closest('[data-session-id="thread-beta"]')).not.toBeNull();
      },
    },
    {
      entry: 'pastes into it from the app menu',
      enter: async () => {
        act(() => {
          composerOf('thread-beta').dispatchEvent(
            new InputEvent('beforeinput', {
              inputType: 'insertFromPaste',
              bubbles: true,
              cancelable: true,
            }),
          );
        });
      },
    },
  ])(
    'keeps a chat in front when the person $entry before the layout is read',
    async ({ enter }) => {
      const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
      const { bridge } = relaunchedBridge(() => savedLayout.promise);
      renderWithI18n(<AgentsPanel bridge={bridge} />);
      await act(async () => {});
      deliverRoster([BETA_LIVE, ALPHA_LIVE]);
      await waitFor(() => expect(selectedTabTitle()).toBe('Beta'));
      await waitFor(() => composerOf('thread-beta'));
      await enter();

      await act(async () => {
        savedLayout.resolve({
          agents: { order: ['thread-alpha', 'thread-beta'], activeKey: 'thread-alpha' },
        });
      });
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });

      expect(selectedTabTitle()).toBe('Beta');
    },
  );

  test("moves the cursor to the saved chat when the app had left it on another chat's tab while the chats load", async () => {
    composers.ready = false;
    const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge } = relaunchedBridge(() => savedLayout.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('tab', { name: /Beta/ })),
    );

    await act(async () => {
      savedLayout.resolve({ agents: SAVED_PAIR });
    });
    await waitFor(() => expect(shownChatIds()).toEqual(['thread-beta', 'thread-alpha']));
    act(() => setComposersReady(true));

    await waitFor(() => expect(document.activeElement).toBe(composerOf('thread-alpha')));
    expect(selectedTabTitle()).toBe('Alpha');
  });

  test('keeps the saved pair when a chat started while the layout is read is turned down', async () => {
    const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge } = relaunchedBridge(() => savedLayout.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Beta'));
    launchAgentThread.mockResolvedValueOnce('failed');
    await userEvent.click(screen.getByTestId('terminal-new-chat'));
    await waitFor(() => expect(launchAgentThread).toHaveBeenCalledTimes(1));

    await act(async () => {
      savedLayout.resolve({ agents: SAVED_PAIR });
    });

    expect(selectedTabTitle()).toBe('New chat');
    await page.getByRole('button', { name: 'Close New chat' }).click();
    await waitFor(() => expect(shownChatIds()).toEqual(['thread-beta', 'thread-alpha']));
    expect(selectedTabTitle()).toBe('Alpha');
  });

  test('selects the saved chat when the chat list arrives after a slow reconnect and its partner is gone', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { bridge } = relaunchedBridge(async () => ({
      agents: {
        order: ['thread-alpha', 'thread-beta'],
        activeKey: 'thread-alpha',
        split: { first: 'thread-deleted', second: 'thread-alpha' },
      },
    }));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });

    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await act(async () => {});
    await act(async () => {});

    expect(shownChatIds()).toEqual(['thread-alpha']);
    expect(selectedTabTitle()).toBe('Alpha');
  });

  test('shows the saved chat on its own when its partner is gone and the chats were open before the layout was read', async () => {
    const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge } = relaunchedBridge(() => savedLayout.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Beta'));

    await act(async () => {
      savedLayout.resolve({
        agents: {
          order: ['thread-alpha', 'thread-beta'],
          activeKey: 'thread-alpha',
          split: { first: 'thread-deleted', second: 'thread-alpha' },
        },
      });
    });

    await waitFor(() => expect(selectedTabTitle()).toBe('Alpha'));
    expect(shownChatIds()).toEqual(['thread-alpha']);
  });

  test('a chat started while the saved layout is read stays in front', async () => {
    const GAMMA_LIVE = liveChat('thread-gamma', 'Gamma', 3);
    const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge } = relaunchedBridge(() => savedLayout.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Beta'));

    launchAgentThread.mockImplementationOnce(async (request) => {
      request.onCreated?.(GAMMA_LIVE);
      return 'started';
    });
    await userEvent.click(screen.getByTestId('terminal-new-chat'));
    deliverRoster([BETA_LIVE, ALPHA_LIVE, GAMMA_LIVE]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Gamma'));

    await act(async () => {
      savedLayout.resolve({ agents: SAVED_PAIR });
    });
    await act(async () => {});

    expect(shownChatIds()).toEqual(['thread-gamma']);
    expect(selectedTabTitle()).toBe('Gamma');
  });

  test('saves a chat started after the saved layout could not be read', async () => {
    const GAMMA_LIVE = liveChat('thread-gamma', 'Gamma', 3);
    const { bridge, setDockState } = relaunchedBridge(() =>
      Promise.reject(new Error('dock state unreadable')),
    );
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await waitFor(() => expect(selectedTabTitle()).toBe('Beta'));
    expect(agentsWrites(setDockState)).toEqual([]);

    launchAgentThread.mockImplementationOnce(async (request) => {
      request.onCreated?.(GAMMA_LIVE);
      return 'started';
    });
    await userEvent.click(screen.getByTestId('terminal-new-chat'));
    deliverRoster([BETA_LIVE, ALPHA_LIVE, GAMMA_LIVE]);

    await waitFor(() =>
      expect(lastAgentsWrite(setDockState)).toEqual({
        surface: 'agents',
        order: ['thread-alpha', 'thread-beta', 'thread-gamma'],
        activeKey: 'thread-gamma',
      }),
    );
  });

  test('shows the saved pair when the chat list arrives after a slow reconnect', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { bridge } = relaunchedBridge(async () => ({ agents: SAVED_PAIR }));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });

    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await act(async () => {});
    await act(async () => {});

    expect(shownChatIds()).toEqual(['thread-beta', 'thread-alpha']);
    expect(selectedTabTitle()).toBe('Alpha');
  });

  test('never saves an order that leaves out a chat of the saved pair while it comes back', async () => {
    const { bridge, setDockState } = relaunchedBridge(async () => ({ agents: SAVED_PAIR }));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});

    deliverRoster([ALPHA_LIVE, BETA]);

    await waitFor(() =>
      expect(lastAgentsWrite(setDockState).split).toEqual({
        first: 'thread-beta',
        second: 'thread-alpha',
      }),
    );
    expect(
      agentsWrites(setDockState).filter(
        (write) => !(write.order?.includes('thread-alpha') && write.order.includes('thread-beta')),
      ),
    ).toEqual([]);
  });

  test('a split made while the saved layout is read keeps its chats and focus', async () => {
    const GAMMA = liveChat('thread-gamma', 'Gamma', 3);
    const DELTA = liveChat('thread-delta', 'Delta', 4);
    const savedLayout = Promise.withResolvers<Partial<OkTerminalDockState>>();
    const { bridge } = relaunchedBridge(() => savedLayout.promise);
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});
    deliverRoster([GAMMA, DELTA, ALPHA]);
    await waitFor(() => expect(tabTitles()).toEqual(['Gamma', 'Delta']));
    await userEvent.click(screen.getByRole('tab', { name: /Gamma/ }), { button: 'right' });
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Open in split view' }));
    await waitFor(() => expect(shownChatIds()).toEqual(['thread-delta', 'thread-gamma']));

    await act(async () => {
      savedLayout.resolve({ agents: { order: ['thread-alpha'], activeKey: 'thread-alpha' } });
    });

    await waitFor(() => expect(tabTitles()).toContain('Alpha'));
    await act(async () => {});
    expect(shownChatIds()).toEqual(['thread-delta', 'thread-gamma']);
    expect(selectedTabTitle()).toBe('Gamma');
  });

  test('shows the saved chat on its own when the other chat of its pair is gone, and keeps other chats open', async () => {
    const { bridge, setDockState } = relaunchedBridge(async () => ({
      agents: {
        order: ['thread-beta', 'thread-deleted', 'thread-alpha'],
        activeKey: 'thread-alpha',
        split: { first: 'thread-deleted', second: 'thread-alpha' },
      },
    }));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});

    deliverRoster([ALPHA, BETA]);

    await waitFor(() => expect(tabTitles()).toEqual(['Beta', 'Alpha']));
    await waitFor(() =>
      expect(lastAgentsWrite(setDockState)).toEqual({
        surface: 'agents',
        order: ['thread-beta', 'thread-alpha'],
        activeKey: 'thread-alpha',
      }),
    );
    expect(shownChatIds()).toEqual(['thread-alpha']);
  });

  test('a browser shows the pair it saved after the panel reloads', async () => {
    renderWithI18n(<AgentsPanel bridge={null} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await waitFor(() => expect(tabTitles()).toEqual(['Alpha', 'Beta']));
    await userEvent.click(screen.getByRole('tab', { name: /Alpha/ }), { button: 'right' });
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Open in split view' }));
    await waitFor(() => expect(shownChatIds()).toEqual(['thread-beta', 'thread-alpha']));
    await userEvent.click(screen.getByRole('tab', { name: /Beta/ }));
    await waitFor(() => expect(selectedTabTitle()).toBe('Beta'));

    cleanup();
    renderWithI18n(<AgentsPanel bridge={null} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);

    await waitFor(() => expect(shownChatIds()).toEqual(['thread-beta', 'thread-alpha']));
    expect(selectedTabTitle()).toBe('Beta');
  });

  test('a browser keeps a closed split closed after the panel reloads', async () => {
    renderWithI18n(<AgentsPanel bridge={null} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);
    await waitFor(() => expect(tabTitles()).toEqual(['Alpha', 'Beta']));
    await userEvent.click(screen.getByRole('tab', { name: /Alpha/ }), { button: 'right' });
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Open in split view' }));
    await waitFor(() => expect(shownChatIds()).toEqual(['thread-beta', 'thread-alpha']));
    await userEvent.click(screen.getByRole('tab', { name: /Alpha/ }), { button: 'right' });
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Close split view' }));
    await waitFor(() => expect(shownChatIds()).toHaveLength(1));
    const shownAtClose = shownChatIds();

    cleanup();
    renderWithI18n(<AgentsPanel bridge={null} />);
    await act(async () => {});
    deliverRoster([BETA_LIVE, ALPHA_LIVE]);

    await waitFor(() => expect(tabTitles()).toEqual(['Alpha', 'Beta']));
    await act(async () => {});
    expect(shownChatIds()).toEqual(shownAtClose);
  });

  test('a browser reopens the chats saved before its server restarted', async () => {
    localStorage.setItem('ok-agent-session-order-v1', JSON.stringify(SAVED));
    renderWithI18n(<AgentsPanel bridge={null} />);
    await act(async () => {});

    deliverRoster([ALPHA, BETA, CLOSED_BEFORE_QUIT]);

    await waitFor(() => expect(tabTitles()).toEqual(['Beta', 'Alpha']));
    expect(launchAgentThread).not.toHaveBeenCalled();
  });

  test('starts a blank chat when no chat was open at quit', async () => {
    const { bridge } = relaunchedBridge(async () => ({}));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});

    deliverRoster([ALPHA, BETA]);

    await waitFor(() => expect(launchAgentThread).toHaveBeenCalledTimes(1));
    expect(tabTitles()).toEqual(['New chat']);
    expect(subscribedThreadIds()).toEqual([]);
  });

  test('starts a blank chat when every saved chat is gone', async () => {
    const { bridge } = relaunchedBridge(async () => ({
      agents: { order: ['thread-deleted'], activeKey: 'thread-deleted' },
    }));
    renderWithI18n(<AgentsPanel bridge={bridge} />);
    await act(async () => {});

    deliverRoster([ALPHA]);

    await waitFor(() => expect(launchAgentThread).toHaveBeenCalledTimes(1));
    expect(tabTitles()).toEqual(['New chat']);
  });
});
