import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  type CreateScenario,
  type HandoffOutcome,
  TERMINAL_CLI_IDS,
  type TerminalCli,
} from '@inkeep/openknowledge-core/handoff';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import type { JSONContent } from '@tiptap/core';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { localBrainHref } from '@/cloud-web/this-computer-paths';
import {
  __resetComposerDraftForTests,
  getComposerDraft,
  setComposerDraftDoc,
} from '@/components/composer-draft-store';
import { desktopTerminalLaunch } from '@/components/handoff/DesktopTerminalLaunchProvider';
import { TerminalLaunchProvider } from '@/components/handoff/TerminalLaunchContext';
import {
  type LaunchReceipt,
  subscribeToTerminalLaunchRequests,
} from '@/components/handoff/terminal-launch-events';
import {
  type AgentThreadLaunchDetail,
  subscribeToAgentThreadLaunchRequests,
} from '@/components/handoff/thread-launch-events';
import type { HandoffDispatchOptions } from '@/components/handoff/useHandoffDispatch';
import { SettingsPageOpenerContext } from '@/components/settings/settings-page-opener';
import { Button } from '@/components/ui/base-button';
import { stagingBridge } from '@/editor/composer-drop.test-helper';
import { readComposerDoc } from '@/editor/composer-mention/composer-doc';
import { recheckInstalledClis } from '@/hooks/use-installed-clis.test-helper';
import { inAppEnabledKey } from '@/lib/acp/enabled-agents';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { createThreadLaunchQueue } from '@/lib/acp/thread-launch-queue';
import type { Brain } from '@/lib/brain-paths';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { sessionItem } from '@/lib/browser-storage/web-storage';
import { queryClient } from '@/lib/data/query-client';
import {
  peekHomeAsk,
  queueHomeArrival,
  rememberHomeAsk,
  settleHomeAsk,
  takeArrivalPrompt,
} from '@/lib/home-ask';
import {
  IN_APP_THREAD_ID,
  loadStickyAgent,
  saveStickyAgent,
  terminalCliId,
  threadAgentId,
} from '@/lib/unified-agent-store';
import { createDeviceSettingsFixture } from '@/settings/root/device-settings-fixture.test-helper';
import { useSetting } from '@/settings/root/use-setting';

const brainFolder = vi.hoisted(() => {
  const known: Brain = { contentDir: '/tmp/field-notes', pathSeparator: '/' };
  let shown: Brain | null = known;
  const listeners = new Set<() => void>();
  const readers = new Set<() => void>();
  return {
    known,
    readers,
    get: () => shown,
    set(next: Brain | null) {
      shown = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
});
vi.mock('@/lib/use-brain', async () => {
  const { useEffect, useEffectEvent, useSyncExternalStore } = await import('react');
  return {
    useBrain: ({ onUnreadable }: { onUnreadable?: () => void } = {}) => {
      const unreadable = useEffectEvent(() => onUnreadable?.());
      useEffect(() => {
        const reader = () => unreadable();
        brainFolder.readers.add(reader);
        return () => {
          brainFolder.readers.delete(reader);
        };
      }, []);
      return useSyncExternalStore(brainFolder.subscribe, brainFolder.get);
    },
  };
});
const { readFolder } = vi.hoisted(() => ({
  readFolder: vi.fn<() => Promise<Brain | undefined>>(),
}));
vi.mock('@/lib/local-brain-folder', async () => ({
  ...(await vi.importActual('@/lib/local-brain-folder')),
  readShownLocalBrainFolder: readFolder,
}));
const { dispatch } = vi.hoisted(() => ({
  dispatch: vi.fn(
    async (
      _target: string,
      _input: unknown,
      _options: HandoffDispatchOptions,
    ): Promise<HandoffOutcome> => ({ ok: true }),
  ),
}));
vi.mock('@/components/handoff/useHandoffDispatch', async () => ({
  ...(await vi.importActual('@/components/handoff/useHandoffDispatch')),
  useHandoffDispatch: () => ({ dispatch }),
}));
const { recordOnboardingUsedAgents } = vi.hoisted(() => ({ recordOnboardingUsedAgents: vi.fn() }));
vi.mock('@/lib/onboarding-signals', () => ({ recordOnboardingUsedAgents }));

vi.mock('@/lib/documents-fetch', async () => ({
  ...(await vi.importActual('@/lib/documents-fetch')),
  fetchDocumentListShared: async () => ({ entries: [], request: 1, listed: null }),
}));

const { CreatePromptComposer } = await import('./CreatePromptComposer');
const { EmptyEditorState } = await import('@/components/EmptyEditorState');
const { PageListProvider } = await import('@/components/PageListContext');

function heldFile(name: string): { file: File; release: () => void } {
  const file = new File(['# Notes'], name, { type: 'text/markdown' });
  const read = Promise.withResolvers<void>();
  const bytes = file.arrayBuffer.bind(file);
  file.arrayBuffer = async () => {
    await read.promise;
    return bytes();
  };
  return { file, release: () => read.resolve() };
}

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const CODEX = threadAgentId({ source: 'registry', id: 'codex-acp' });

function TurnOffCodex() {
  const menus = useSetting('agents.inMenus', { setting: 'Codex', completionNotice: 'feature' });
  const codex = inAppEnabledKey('registry', 'codex-acp');
  return (
    <Button disabled={!menus.canChange} onClick={() => menus.set({ [codex]: false })}>
      {menus.value[codex] === false ? 'Codex is off' : 'Turn off Codex'}
    </Button>
  );
}

function arriveFromHome(
  ask: { prompt: string; agent: string; agentName: string; doc?: JSONContent },
  files: readonly File[] = [],
) {
  rememberHomeAsk({ brainPath: window.location.pathname, ...ask }, files);
  queueHomeArrival();
}

let query: QueryClient;
let launches: AgentThreadLaunchDetail[] = [];
let stopListening: () => void = () => {};

function installDesktopAppDetection(
  cliInstalledMap?: OkDesktopBridge['terminal']['cliInstalledMap'],
) {
  const detectProtocol = vi.fn(async (_scheme: string) => ({ installed: true }));
  window.okDesktop = {
    platform: 'darwin',
    windowKind: 'main',
    config: { ptyAvailable: cliInstalledMap !== undefined },
    shell: { detectProtocol },
    ...(cliInstalledMap && { terminal: { cliInstalledMap } }),
  } as unknown as OkDesktopBridge;
  return detectProtocol;
}

function enterCloudBrainOnDesktop() {
  const detectProtocol = installDesktopAppDetection();
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer('https://cloud.example')), accountId: 'ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301')),
    },
    name: 'field-notes',
  });
  return detectProtocol;
}

function settlingTerminalLaunch() {
  return vi.fn((_input: unknown, _cli: unknown, onSettled?: (started: boolean) => void) => {
    onSettled?.(true);
  });
}

function heldTerminalLaunch() {
  const replies: Array<(started: boolean) => void> = [];
  const launchInTerminal = vi.fn(
    (_input: unknown, _cli: unknown, onSettled?: (started: boolean) => void) => {
      if (onSettled !== undefined) replies.push(onSettled);
    },
  );
  const reply = (started: boolean) => {
    const settle = replies.shift();
    if (settle === undefined) throw new Error('the composer passed no reply callback');
    act(() => settle(started));
  };
  return { launchInTerminal, reply };
}

function renderComposer(
  terminal: Parameters<typeof TerminalLaunchProvider>[0]['value'] = null,
  scenario: CreateScenario = 'existing-repo',
  carriedOver: Pick<
    ComponentProps<typeof CreatePromptComposer>,
    'seedText' | 'onTransientDraftSent'
  > = {},
) {
  render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={query}>
        <TerminalLaunchProvider value={terminal}>
          <CreatePromptComposer scenario={scenario} {...carriedOver} />
        </TerminalLaunchProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

beforeEach(() => {
  localStorage.setItem(
    'ok-acp-registered-agents-v1',
    JSON.stringify({
      agents: [{ source: 'registry', id: 'codex-acp', name: 'Codex' }],
      defaultKey: 'registry:codex-acp',
    }),
  );
  reloadRegisteredAgentsFromStorage();
  i18n.load('en', {});
  i18n.activate('en');
  query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  dispatch.mockClear();
  readFolder.mockReset();
  launches = [];
  stopListening = subscribeToAgentThreadLaunchRequests((detail) => launches.push(detail));
});

afterEach(() => {
  brainFolder.set(brainFolder.known);
  stopListening();
  cleanup();
  queryClient.clear();
  query.clear();
  const kept = peekHomeAsk();
  if (kept !== null) settleHomeAsk(kept.id);
  takeArrivalPrompt(window.location.pathname);
  sessionStorage.clear();
  delete window.okDesktop;
  switchBrainScope({ brainPath: null });
  localStorage.clear();
  __resetComposerDraftForTests();
  reloadRegisteredAgentsFromStorage();
  recordOnboardingUsedAgents.mockClear();
});

const SAVED_DRAFT: JSONContent = {
  type: 'doc',
  content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'Finish the onboarding notes' }] },
  ],
};

function storedDraft(): JSONContent | null {
  __resetComposerDraftForTests();
  return getComposerDraft().doc;
}

describe('a prompt sent from Home', () => {
  test('carries a page mentioned on Home as a file for the agent to reference', async () => {
    arriveFromHome({
      prompt: 'Read @notes/plan.md',
      agent: CODEX,
      agentName: 'Codex',
      doc: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Read ' },
              { type: 'composerMention', attrs: { path: 'notes/plan.md', label: 'Plan' } },
            ],
          },
        ],
      },
    });
    renderComposer();

    await expect.poll(() => launches.length).toBe(1);
    expect(launches[0]?.prompt).toBe('Read @notes/plan.md\n\nAlso reference:\n\n@notes/plan.md');
  });

  test('sends a Home ask to an in-app agent while the brain folder is still unknown', async () => {
    brainFolder.set(null);
    arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
    renderComposer();

    await expect.poll(() => launches.length).toBe(1);
    expect(launches[0]).toMatchObject({
      agent: { source: 'registry', id: 'codex-acp' },
      prompt: 'Summarize this week',
      entryPoint: 'home',
    });
  });

  test('sends a Home ask with files once they are read, when nothing changed meanwhile', async () => {
    const { file, release } = heldFile('notes.md');
    arriveFromHome({ prompt: 'Summarize these notes', agent: CODEX, agentName: 'Codex' }, [file]);
    renderComposer();

    await expect.element(page.getByText('Summarize these notes')).toBeVisible();
    expect(launches).toEqual([]);
    release();

    await expect.poll(() => launches.length).toBe(1);
    expect(launches[0]).toMatchObject({ prompt: 'Summarize these notes', entryPoint: 'home' });
    expect(launches[0]?.attachments?.length).toBe(1);
  });

  test('keeps a Home ask with files for an explicit Send when it is edited while they are read', async () => {
    setComposerDraftDoc(SAVED_DRAFT);
    const { file, release } = heldFile('notes.md');
    arriveFromHome({ prompt: 'Summarize these notes', agent: CODEX, agentName: 'Codex' }, [file]);
    renderComposer();

    await page.getByText('Summarize these notes').click();
    await userEvent.keyboard('{End} briefly');
    expect(await screen.findByText('Summarize these notes briefly')).toBeVisible();
    await act(async () => release());
    await screen.findByRole('button', { name: /Remove notes\.md/ });
    await act(async () => {});

    expect(launches).toEqual([]);
    expect(screen.getByText('Summarize these notes briefly')).toBeVisible();
    expect(storedDraft()).toEqual(SAVED_DRAFT);
  });

  test('keeps a Home ask with files for an explicit Send when the agent is changed while they are read', async () => {
    localStorage.setItem(
      'ok-acp-registered-agents-v1',
      JSON.stringify({
        agents: [
          { source: 'registry', id: 'codex-acp', name: 'Codex' },
          { source: 'registry', id: 'claude-acp', name: 'Claude Agent' },
        ],
        defaultKey: 'registry:codex-acp',
      }),
    );
    reloadRegisteredAgentsFromStorage();
    const { file, release } = heldFile('notes.md');
    arriveFromHome({ prompt: 'Summarize these notes', agent: CODEX, agentName: 'Codex' }, [file]);
    renderComposer();

    await expect.element(page.getByText('Summarize these notes')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Choose agent' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: /Claude/ }));
    await act(async () => release());
    await screen.findByRole('button', { name: /Remove notes\.md/ });
    await act(async () => {});

    expect(launches).toEqual([]);
  });

  test('still sends a Home ask with files when another surface changes the saved agent while they are read', async () => {
    const launchInTerminal = settlingTerminalLaunch();
    const { file, release } = heldFile('notes.md');
    arriveFromHome({ prompt: 'Summarize these notes', agent: CODEX, agentName: 'Codex' }, [file]);
    renderComposer({ launchInTerminal, installedClis: { claude: true } });

    await expect.element(page.getByText('Summarize these notes')).toBeVisible();
    act(() => {
      registerAgent(
        { source: 'registry', id: 'claude-acp', name: 'Claude Agent' },
        { makeDefault: true },
      );
      saveStickyAgent(terminalCliId('claude'));
    });
    release();

    await expect.poll(() => launches.length).toBe(1);
    expect(launches[0]).toMatchObject({ agent: { source: 'registry', id: 'codex-acp' } });
    expect(launchInTerminal).not.toHaveBeenCalled();
  });

  function holdWhileReading() {
    return { ...heldFile('notes.md'), held: () => Promise.resolve() };
  }

  function holdWhileCheckingBeforeTheLaunch() {
    const check = Promise.withResolvers<'exists'>();
    const asked = Promise.withResolvers<void>();
    const checkTargetExists = () => {
      asked.resolve();
      return check.promise;
    };
    installDesktopAppDetection();
    Object.assign(window.okDesktop ?? {}, {
      getPathForFile: (file: File) => `/home/qa/${file.name}`,
      chatAttachments: stagingBridge(),
      project: { checkTargetExists },
    });
    return {
      file: new File(['# Notes'], 'notes.md', { type: 'text/markdown' }),
      release: () => check.resolve('exists'),
      held: () => asked.promise,
    };
  }

  test.each([
    { step: 'they are read', hold: holdWhileReading },
    { step: 'they are checked right before the launch', hold: holdWhileCheckingBeforeTheLaunch },
  ])(
    'says why a Home ask with files was not sent when its agent is turned off while $step',
    async ({ hold }) => {
      localStorage.setItem(
        'ok-acp-registered-agents-v1',
        JSON.stringify({
          agents: [
            { source: 'registry', id: 'codex-acp', name: 'Codex' },
            { source: 'registry', id: 'claude-acp', name: 'Claude Agent' },
          ],
          defaultKey: 'registry:codex-acp',
        }),
      );
      reloadRegisteredAgentsFromStorage();
      const device = createDeviceSettingsFixture(queryClient);
      const { file, release, held } = hold();
      arriveFromHome({ prompt: 'Summarize these notes', agent: CODEX, agentName: 'Codex' }, [file]);
      render(
        <I18nProvider i18n={i18n}>
          <device.Wrapper>
            <TurnOffCodex />
            <CreatePromptComposer scenario="existing-repo" />
          </device.Wrapper>
        </I18nProvider>,
      );
      await expect.element(page.getByText('Summarize these notes')).toBeVisible();
      await held();

      await page.getByRole('button', { name: 'Turn off Codex' }).click();
      await expect.element(page.getByRole('button', { name: 'Codex is off' })).toBeVisible();
      release();

      await expect
        .element(page.getByRole('alert'))
        .toHaveTextContent(
          "Not sent: Codex isn't available in this brain, which would use Claude. Choose an agent, then send.",
        );
      expect(screen.getByTestId('create-with-agent')).toHaveAccessibleName('Ask Claude');
      expect(launches).toEqual([]);
      expect(screen.getByRole('button', { name: /Remove notes\.md/ })).toBeVisible();
      expect(peekHomeAsk()).toMatchObject({ prompt: 'Summarize these notes', files: [file] });
    },
  );

  test('keeps a Home ask with files for an explicit Send when a file is swapped while another is read', async () => {
    const ready = new File(['# Ready'], 'ready.md', { type: 'text/markdown' });
    const { file: held, release } = heldFile('held.md');
    arriveFromHome({ prompt: 'Summarize these notes', agent: CODEX, agentName: 'Codex' }, [
      ready,
      held,
    ]);
    renderComposer();

    await userEvent.click(await screen.findByRole('button', { name: /Remove ready\.md/ }));
    const dropped = new DataTransfer();
    dropped.items.add(new File(['# Swap'], 'swap.md', { type: 'text/markdown' }));
    const box = screen.getByRole('textbox');
    act(() => {
      for (const type of ['dragenter', 'dragover', 'drop'])
        box.dispatchEvent(
          new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dropped }),
        );
    });
    await screen.findByRole('button', { name: /Remove swap\.md/ });
    await act(async () => release());
    await screen.findByRole('button', { name: /Remove held\.md/ });
    await act(async () => {});

    expect(launches).toEqual([]);
  });

  test('reports an automatic send of an ask stored without its click as a Home launch', async () => {
    arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
    const { askedAt: _dropped, ...stored } = JSON.parse(
      sessionStorage.getItem('ok-home-ask-v1') ?? expect.unreachable(),
    ) as Record<string, unknown>;
    sessionStorage.setItem('ok-home-ask-v1', JSON.stringify(stored));
    renderComposer();

    await expect.poll(() => launches.length).toBe(1);
    expect(launches[0]).toMatchObject({ entryPoint: 'home', clickedAt: expect.any(Number) });
  });

  test('starts the chat in a desktop Cloud brain once its installed apps have been checked', async () => {
    const detectProtocol = enterCloudBrainOnDesktop();
    arriveFromHome({ prompt: 'Draft the launch post', agent: CODEX, agentName: 'Codex' });
    renderComposer();

    await expect.poll(() => launches.length).toBe(1);
    expect(detectProtocol).toHaveBeenCalled();
    expect(launches[0]?.prompt).toBe('Draft the launch post');
  });

  test('hands the prompt to the external app Home showed', async () => {
    enterCloudBrainOnDesktop();
    saveStickyAgent('codex');
    arriveFromHome({
      prompt: 'Draft the launch post',
      agent: 'cursor',
      agentName: 'Cursor Desktop',
    });
    renderComposer();

    await expect.poll(() => dispatch.mock.calls.length).toBe(1);
    expect(dispatch.mock.calls[0]?.[0]).toBe('cursor');
    expect(dispatch.mock.calls[0]?.[1]).toMatchObject({
      createDescription: 'Draft the launch post',
    });
    expect(dispatch.mock.calls[0]?.[2]).toMatchObject({ failureShownBy: 'caller' });
    expect(launches).toEqual([]);
    await expect.poll(() => peekHomeAsk()).toBeNull();
    expect(loadStickyAgent()).toBe('codex');
    expect(recordOnboardingUsedAgents).toHaveBeenCalledTimes(1);
  });

  test.each([
    { installed: true, outcome: 'sends to the requested CLI' },
    { installed: false, outcome: 'keeps the prompt editable' },
  ])('$outcome when installation detection finishes in the local brain', async ({ installed }) => {
    const probe = Promise.withResolvers<{ codex: boolean }>();
    const desktopDiscovery = Promise.withResolvers<{ installed: boolean }>();
    const detectProtocol = installDesktopAppDetection(() => probe.promise);
    detectProtocol.mockImplementation(() => desktopDiscovery.promise);
    const brainId = issued(parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));
    const url = window.location.href;
    const state = window.history.state;
    onTestFinished(() => window.history.replaceState(state, '', url));
    window.history.replaceState(null, '', localBrainHref(brainId));
    enterBrain({ brain: { host: 'device', brainId }, server: window.location.origin });
    saveStickyAgent('codex');
    const launchInTerminal = settlingTerminalLaunch();
    const prompt = 'Summarize the maple notes.';
    arriveFromHome({ prompt, agent: terminalCliId('codex'), agentName: 'Codex CLI' });
    renderComposer({ launchInTerminal, installedClis: { codex: true } });
    expect(await screen.findByRole('button', { name: 'Open ChatGPT Desktop' })).toBeVisible();
    expect(detectProtocol).toHaveBeenCalled();
    await act(async () => {
      desktopDiscovery.resolve({ installed: true });
      await new Promise((drained) => setTimeout(drained, 0));
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('textbox')).not.toHaveTextContent(prompt);
    expect(peekHomeAsk()?.prompt).toBe(prompt);
    expect(launchInTerminal).not.toHaveBeenCalled();

    probe.resolve({ codex: installed });
    if (installed) {
      await expect.poll(() => peekHomeAsk()).toBeNull();
      expect(launchInTerminal).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ createDescription: prompt }),
        'codex',
        expect.any(Function),
        expect.any(Function),
      );
    } else {
      expect(await screen.findByRole('alert')).toHaveTextContent(
        "Not sent: Codex CLI isn't available in this brain, which would use ChatGPT Desktop. Choose an agent, then send.",
      );
      expect(screen.getByRole('textbox')).toHaveTextContent(prompt);
      expect(peekHomeAsk()?.prompt).toBe(prompt);
      expect(launchInTerminal).not.toHaveBeenCalled();
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(launches).toEqual([]);
  });

  test.each([
    {
      recheck: 'cannot verify it',
      settle: (r: PromiseWithResolvers<Partial<Record<TerminalCli, boolean>>>) => r.resolve({}),
    },
    {
      recheck: 'fails',
      settle: (r: PromiseWithResolvers<Partial<Record<TerminalCli, boolean>>>) =>
        r.reject(new Error('probe unavailable')),
    },
  ])(
    'keeps the prompt editable when the latest installation recheck $recheck before detection finishes',
    async ({ settle }) => {
      const first = Promise.withResolvers<Partial<Record<TerminalCli, boolean>>>();
      const recheck = Promise.withResolvers<Partial<Record<TerminalCli, boolean>>>();
      const cliInstalledMap = vi
        .fn<OkDesktopBridge['terminal']['cliInstalledMap']>()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(recheck.promise);
      const desktopDiscovery = Promise.withResolvers<{ installed: boolean }>();
      const detectProtocol = installDesktopAppDetection(cliInstalledMap);
      detectProtocol.mockImplementation(() => desktopDiscovery.promise);
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
      onTestFinished(() => warned.mockRestore());
      const brainId = issued(parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));
      const url = window.location.href;
      const state = window.history.state;
      onTestFinished(() => window.history.replaceState(state, '', url));
      window.history.replaceState(null, '', localBrainHref(brainId));
      enterBrain({ brain: { host: 'device', brainId }, server: window.location.origin });
      saveStickyAgent('codex');
      const launchInTerminal = settlingTerminalLaunch();
      const prompt = 'Summarize the maple notes.';
      arriveFromHome({ prompt, agent: terminalCliId('codex'), agentName: 'Codex CLI' });
      renderComposer({ launchInTerminal, installedClis: { codex: true } });
      expect(await screen.findByRole('button', { name: 'Open ChatGPT Desktop' })).toBeVisible();
      await act(async () => {
        first.resolve({ codex: true });
        await new Promise((drained) => setTimeout(drained, 0));
      });
      await act(() => recheckInstalledClis());
      expect(cliInstalledMap).toHaveBeenCalledTimes(2);
      await act(async () => {
        settle(recheck);
        await new Promise((drained) => setTimeout(drained, 0));
      });
      expect(peekHomeAsk()?.prompt).toBe(prompt);

      await act(async () => {
        desktopDiscovery.resolve({ installed: true });
        await new Promise((drained) => setTimeout(drained, 0));
      });

      expect(await screen.findByRole('alert')).toHaveTextContent(
        "Not sent: Codex CLI isn't available in this brain, which would use ChatGPT Desktop. Choose an agent, then send.",
      );
      expect(screen.getByRole('textbox')).toHaveTextContent(prompt);
      expect(peekHomeAsk()?.prompt).toBe(prompt);
      expect(launchInTerminal).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
      expect(launches).toEqual([]);
    },
  );

  function enterLocalBrainOnDesktop(
    cliInstalledMap: OkDesktopBridge['terminal']['cliInstalledMap'],
  ) {
    const detectProtocol = installDesktopAppDetection(cliInstalledMap);
    const brainId = issued(parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));
    const url = window.location.href;
    const state = window.history.state;
    onTestFinished(() => window.history.replaceState(state, '', url));
    window.history.replaceState(null, '', localBrainHref(brainId));
    enterBrain({ brain: { host: 'device', brainId }, server: window.location.origin });
    return detectProtocol;
  }

  test('never sends a CLI prompt from a later tab once the tab it arrived in was closed, and keeps it on Home', async () => {
    const probe = Promise.withResolvers<Partial<Record<TerminalCli, boolean>>>();
    const cliInstalledMap = vi.fn(() => probe.promise);
    const desktopDiscovery = Promise.withResolvers<{ installed: boolean }>();
    const detectProtocol = enterLocalBrainOnDesktop(cliInstalledMap);
    detectProtocol.mockImplementation(() => desktopDiscovery.promise);
    saveStickyAgent('codex');
    const launchInTerminal = settlingTerminalLaunch();
    const prompt = 'Summarize the maple notes.';
    arriveFromHome({ prompt, agent: terminalCliId('codex'), agentName: 'Codex CLI' });
    renderComposer({ launchInTerminal, installedClis: { codex: true } });
    expect(await screen.findByRole('button', { name: 'Open ChatGPT Desktop' })).toBeVisible();
    await act(async () => {
      desktopDiscovery.resolve({ installed: true });
      await new Promise((drained) => setTimeout(drained, 0));
    });
    expect(cliInstalledMap).toHaveBeenCalledTimes(1);
    expect(launchInTerminal).not.toHaveBeenCalled();
    expect(peekHomeAsk()?.prompt).toBe(prompt);

    cleanup();
    renderComposer({ launchInTerminal, installedClis: { codex: true } });
    expect(await screen.findByRole('button', { name: 'Open ChatGPT Desktop' })).toBeVisible();
    expect(cliInstalledMap).toHaveBeenCalledTimes(1);
    await act(async () => {
      probe.resolve({ codex: true });
      await new Promise((drained) => setTimeout(drained, 0));
    });

    expect(launchInTerminal).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox')).not.toMatchTextContent(prompt);
    expect(peekHomeAsk()?.prompt).toBe(prompt);
    expect(dispatch).not.toHaveBeenCalled();
    expect(launches).toEqual([]);
  });

  test('sends a prompt for a CLI that arrives while a chat is starting, once that chat has started', async () => {
    const probe = Promise.withResolvers<Partial<Record<TerminalCli, boolean>>>();
    const cliInstalledMap = vi.fn(() => probe.promise);
    enterLocalBrainOnDesktop(cliInstalledMap);
    saveStickyAgent(IN_APP_THREAD_ID);
    setComposerDraftDoc(SAVED_DRAFT);
    const launchInTerminal = settlingTerminalLaunch();
    renderComposer({ launchInTerminal, installedClis: { codex: true } });
    expect(await screen.findByText('Finish the onboarding notes')).toBeVisible();
    await act(async () => {
      probe.resolve({ codex: true });
      await new Promise((drained) => setTimeout(drained, 0));
    });
    await expect
      .poll(() => (screen.getByTestId('create-with-agent') as HTMLButtonElement).disabled)
      .toBe(false);
    screen.getByTestId('create-with-agent').click();
    await expect.poll(() => launches.length).toBe(1);
    expect(launches[0]?.prompt).toBe('Finish the onboarding notes');

    const prompt = 'Summarize the maple notes.';
    await act(async () => {
      arriveFromHome({ prompt, agent: terminalCliId('codex'), agentName: 'Codex CLI' });
      await new Promise((drained) => setTimeout(drained, 0));
    });
    expect(peekHomeAsk()?.prompt).toBe(prompt);
    await act(async () => {
      launches[0]?.onSettled?.(true);
      await new Promise((drained) => setTimeout(drained, 0));
    });

    await expect.poll(() => launchInTerminal.mock.calls.length).toBe(1);
    expect(launchInTerminal).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ createDescription: prompt }),
      'codex',
      expect.any(Function),
      expect.any(Function),
    );
    await expect.poll(() => peekHomeAsk()).toBeNull();
    expect(launches.length).toBe(1);
    expect(dispatch).not.toHaveBeenCalled();
  });

  test.each([
    { recipient: 'an outside app', agent: 'cursor', agentName: 'Cursor Desktop' },
    { recipient: 'a terminal agent', agent: terminalCliId('codex'), agentName: 'Codex CLI' },
  ])(
    "holds a prompt for $recipient until the brain's folder is known, then sends it once",
    async ({ agent, agentName }) => {
      brainFolder.set(null);
      enterLocalBrainOnDesktop(async () => ({ codex: true }));
      const launchInTerminal = settlingTerminalLaunch();
      const sends = () => dispatch.mock.calls.length + launchInTerminal.mock.calls.length;
      const prompt = 'Summarize the maple notes.';
      arriveFromHome({ prompt, agent, agentName });
      renderComposer({ launchInTerminal, installedClis: { codex: true } });
      await expect
        .element(
          page.getByText("Finding this brain's folder before sending your prompt from Home."),
        )
        .toBeVisible();
      await page.getByRole('button', { name: 'Choose agent' }).click();
      await expect.element(page.getByRole('menuitem', { name: 'Cursor Desktop' })).toBeVisible();
      await userEvent.keyboard('{Escape}');
      expect(sends()).toBe(0);
      expect(peekHomeAsk()?.prompt).toBe(prompt);

      act(() => brainFolder.set(brainFolder.known));

      await expect.poll(() => peekHomeAsk()).toBeNull();
      expect(sends()).toBe(1);
      expect([...dispatch.mock.calls, ...launchInTerminal.mock.calls][0]).toContainEqual(
        expect.objectContaining({
          createDescription: prompt,
          projectDir: brainFolder.known.contentDir,
        }),
      );
      expect(screen.queryByText(/Finding this brain's folder/)).toBeNull();
    },
  );

  test.each([
    { recipient: 'an outside app', agent: 'cursor', agentName: 'Cursor Desktop' },
    { recipient: 'a terminal agent', agent: terminalCliId('codex'), agentName: 'Codex CLI' },
  ])(
    "puts a prompt for $recipient in the box with an error once the brain's folder can't be read, and reads it again on each send",
    async ({ agent, agentName }) => {
      brainFolder.set(null);
      enterLocalBrainOnDesktop(async () => ({ codex: true }));
      saveStickyAgent(agent);
      const launchInTerminal = settlingTerminalLaunch();
      const sends = () => [...dispatch.mock.calls, ...launchInTerminal.mock.calls];
      const prompt = 'Summarize the maple notes.';
      arriveFromHome({ prompt, agent, agentName });
      renderComposer({ launchInTerminal, installedClis: { codex: true } });
      const finding = page.getByText(/Finding this brain's folder/);
      await expect.element(finding).toBeVisible();

      act(() => {
        for (const unreadable of brainFolder.readers) unreadable();
      });

      const error = page.getByRole('alert');
      await expect
        .element(error)
        .toHaveTextContent("Couldn't send your prompt — please try again.");
      await expect.element(page.getByRole('textbox')).toHaveTextContent(prompt);
      expect(finding.query()).toBeNull();
      const firstError = error.element();

      readFolder.mockRejectedValueOnce(new Error('the server is still away'));
      await page.getByTestId('create-with-agent').click();
      await expect.poll(() => firstError.isConnected).toBe(false);
      await expect
        .element(error)
        .toHaveTextContent("Couldn't send your prompt — please try again.");
      expect(sends()).toEqual([]);
      expect(peekHomeAsk()?.prompt).toBe(prompt);

      readFolder.mockResolvedValueOnce(brainFolder.known);
      await page.getByTestId('create-with-agent').click();
      await expect.poll(() => peekHomeAsk()).toBeNull();
      expect(sends()).toHaveLength(1);
      expect(sends()[0]).toContainEqual(
        expect.objectContaining({
          createDescription: prompt,
          projectDir: brainFolder.known.contentDir,
        }),
      );
      expect(readFolder).toHaveBeenCalledTimes(2);
    },
  );

  test.each([
    { recipient: 'an outside app', picked: 'cursor' },
    { recipient: 'a terminal agent', picked: terminalCliId('codex') },
  ])(
    "keeps a prompt typed for $recipient and says it was not sent while the brain's folder is unknown",
    async ({ picked }) => {
      brainFolder.set(null);
      readFolder.mockResolvedValue(undefined);
      enterLocalBrainOnDesktop(async () => ({ codex: true }));
      const launchInTerminal = settlingTerminalLaunch();
      saveStickyAgent(picked);
      renderComposer({ launchInTerminal, installedClis: { codex: true } });
      await userEvent.click(await screen.findByRole('textbox'));
      await userEvent.keyboard('Summarize the maple notes.');

      await userEvent.click(screen.getByTestId('create-with-agent'));

      expect(await screen.findByRole('alert')).toHaveTextContent(
        "Couldn't send your prompt — please try again.",
      );
      expect(screen.getByRole('textbox')).toHaveTextContent('Summarize the maple notes.');
      expect(dispatch).not.toHaveBeenCalled();
      expect(launchInTerminal).not.toHaveBeenCalled();
    },
  );

  test("keeps the prompt with a reason, and nothing to send to, when Home's CLI isn't available and no other agent is", async () => {
    localStorage.setItem(
      'ok-acp-registered-agents-v1',
      JSON.stringify({ agents: [], defaultKey: null }),
    );
    reloadRegisteredAgentsFromStorage();
    const noClis: Partial<Record<TerminalCli, boolean>> = Object.fromEntries(
      TERMINAL_CLI_IDS.map((cli) => [cli, false]),
    );
    const cliInstalledMap = vi.fn(async () => noClis);
    const detectProtocol = enterLocalBrainOnDesktop(cliInstalledMap);
    detectProtocol.mockImplementation(async () => ({ installed: false }));
    saveStickyAgent(terminalCliId('codex'));
    const launchInTerminal = settlingTerminalLaunch();
    const prompt = 'Summarize the maple notes.';
    arriveFromHome({ prompt, agent: terminalCliId('codex'), agentName: 'Codex CLI' });
    renderComposer({ launchInTerminal, installedClis: noClis });
    await expect.poll(() => cliInstalledMap.mock.calls.length).toBeGreaterThan(0);
    await expect.poll(() => detectProtocol.mock.calls.length).toBeGreaterThan(0);

    const reason = await screen.findByRole('alert');
    expect(reason).toMatchTextContent(/Not sent/);
    expect(reason).toMatchTextContent(/Codex CLI/);
    expect(screen.getByRole('textbox')).toHaveTextContent(prompt);
    expect(screen.getByTestId('create-with-agent')).toBeDisabled();
    expect(peekHomeAsk()?.prompt).toBe(prompt);
    expect(launchInTerminal).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(launches).toEqual([]);
  });

  test('offers Configure agents beside a held prompt when no agent is turned on', async () => {
    localStorage.setItem(
      'ok-acp-registered-agents-v1',
      JSON.stringify({ agents: [], defaultKey: null }),
    );
    reloadRegisteredAgentsFromStorage();
    const noClis: Partial<Record<TerminalCli, boolean>> = Object.fromEntries(
      TERMINAL_CLI_IDS.map((cli) => [cli, false]),
    );
    const cliInstalledMap = vi.fn(async () => noClis);
    const detectProtocol = enterLocalBrainOnDesktop(cliInstalledMap);
    detectProtocol.mockImplementation(async () => ({ installed: false }));
    saveStickyAgent(terminalCliId('codex'));
    const openSettingsPage = vi.fn(async (_section: unknown) => undefined);
    const prompt = 'Summarize the maple notes.';
    arriveFromHome({ prompt, agent: terminalCliId('codex'), agentName: 'Codex CLI' });
    render(
      <I18nProvider i18n={i18n}>
        <QueryClientProvider client={query}>
          <SettingsPageOpenerContext value={openSettingsPage}>
            <TerminalLaunchProvider value={{ launchInTerminal: vi.fn(), installedClis: noClis }}>
              <CreatePromptComposer
                scenario="existing-repo"
                peek={<div data-testid="peek" className="absolute -top-7 size-9" />}
              />
            </TerminalLaunchProvider>
          </SettingsPageOpenerContext>
        </QueryClientProvider>
      </I18nProvider>,
    );

    expect(await screen.findByRole('alert')).toMatchTextContent(/Turn one on, then send/);
    const cardTop = screen.getByTestId('create-prompt-card').getBoundingClientRect().top;
    const peek = screen.getByTestId('peek').getBoundingClientRect();
    expect(peek.top).toBeLessThan(cardTop);
    expect(peek.bottom).toBeGreaterThan(cardTop);
    const notice = screen.getByTestId('create-no-agents').getBoundingClientRect();
    expect(peek.top).toBeGreaterThanOrEqual(notice.bottom);
    expect(screen.getByRole('textbox')).toHaveTextContent(prompt);
    await userEvent.click(screen.getByRole('button', { name: 'Configure agents' }));
    expect(openSettingsPage).toHaveBeenCalledExactlyOnceWith('agent-connections');
    expect(screen.getByRole('textbox')).toHaveTextContent(prompt);
    expect(peekHomeAsk()?.prompt).toBe(prompt);
  });

  test('exposes the CLI check status to assistive technology before it says anything', async () => {
    const probe = Promise.withResolvers<Partial<Record<TerminalCli, boolean>>>();
    onTestFinished(() => probe.resolve({}));
    const detectProtocol = enterLocalBrainOnDesktop(vi.fn(() => probe.promise));
    detectProtocol.mockImplementation(async () => ({ installed: false }));
    saveStickyAgent('codex');
    renderComposer({ launchInTerminal: settlingTerminalLaunch(), installedClis: { codex: true } });
    await screen.findByRole('textbox');
    const [checkStatus, ...others] = screen
      .getAllByRole('status', { hidden: true })
      .filter((region) => region.dataset.testid === undefined);
    expect(others).toEqual([]);
    expect(checkStatus).toBeEmptyDOMElement();
    expect(screen.getAllByRole('status')).toContain(checkStatus);

    act(() =>
      arriveFromHome({
        prompt: 'Summarize the maple notes.',
        agent: terminalCliId('codex'),
        agentName: 'Codex CLI',
      }),
    );
    await expect
      .poll(() => checkStatus?.textContent)
      .toBe('Checking that Codex CLI is on this computer before sending your prompt from Home.');
  });

  test('opens ChatGPT Desktop for a Home prompt when the local brain has Codex CLI selected', async () => {
    installDesktopAppDetection();
    const brainId = issued(parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));
    enterBrain({
      brain: { host: 'device', brainId },
      server: window.location.origin,
    });
    saveStickyAgent(terminalCliId('codex'));
    const launchInTerminal = settlingTerminalLaunch();
    renderComposer({ launchInTerminal, installedClis: { codex: true } });
    expect(await screen.findByRole('button', { name: 'Ask Codex CLI' })).toBeVisible();
    const prompt = 'Summarize the maple notes.';
    arriveFromHome({ prompt, agent: 'codex', agentName: 'ChatGPT Desktop' });

    await expect.poll(() => peekHomeAsk()).toBeNull();
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      'codex',
      expect.objectContaining({ createDescription: prompt }),
      expect.anything(),
    );
    expect(launchInTerminal).not.toHaveBeenCalled();
  });

  test('keeps the prompt in the box and on Home, with a reason, when the external app is not opened', async () => {
    enterCloudBrainOnDesktop();
    saveStickyAgent('codex');
    dispatch.mockResolvedValueOnce({ ok: false, reason: 'setup-canceled' });
    arriveFromHome({
      prompt: 'Draft the launch post',
      agent: 'cursor',
      agentName: 'Cursor Desktop',
    });
    renderComposer();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Not sent: Cursor didn't open. Send again when you're ready.",
    );
    expect(screen.getByText('Draft the launch post')).toBeVisible();
    expect(peekHomeAsk()?.prompt).toBe('Draft the launch post');
    expect(loadStickyAgent()).toBe('codex');
    expect(recordOnboardingUsedAgents).not.toHaveBeenCalled();
  });

  test('keeps the prompt in the box and leaves the message to the download notice when the external app is missing', async () => {
    enterCloudBrainOnDesktop();
    const handoff = Promise.withResolvers<HandoffOutcome>();
    dispatch.mockReturnValueOnce(handoff.promise);
    arriveFromHome({
      prompt: 'Draft the launch post',
      agent: 'cursor',
      agentName: 'Cursor Desktop',
    });
    renderComposer();
    const send = page.getByTestId('create-with-agent');
    await expect.element(send).toHaveAttribute('aria-busy', 'true');

    dispatch.mock.calls[0]?.[2].onDownloadOffered?.();
    handoff.resolve({ ok: false, reason: 'not-installed' });

    await expect.element(send).not.toHaveAttribute('aria-busy');
    expect(page.getByRole('alert').query()).toBeNull();
    await expect.element(page.getByRole('textbox')).toHaveTextContent('Draft the launch post');
    expect(peekHomeAsk()?.prompt).toBe('Draft the launch post');
  });

  test('keeps the prompt on Home when the chat does not start', async () => {
    arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
    renderComposer();

    await expect.poll(() => launches.length).toBe(1);
    launches[0]?.onSettled?.(false);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Message not sent. Your draft was kept. Reconnect and try again.',
    );
    expect(screen.getByText('Summarize this week')).toBeVisible();
    expect(peekHomeAsk()?.prompt).toBe('Summarize this week');
    expect(recordOnboardingUsedAgents).not.toHaveBeenCalled();
  });

  test('hands a prompt from Home to the external app only once while the app is opening', async () => {
    enterCloudBrainOnDesktop();
    saveStickyAgent('codex');
    let finish: (outcome: HandoffOutcome) => void = () => {};
    dispatch.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    arriveFromHome({
      prompt: 'Draft the launch post',
      agent: 'cursor',
      agentName: 'Cursor Desktop',
    });
    renderComposer();
    await expect.poll(() => dispatch.mock.calls.length).toBe(1);

    expect(dispatch.mock.calls[0]?.[0]).toBe('cursor');
    await waitFor(() =>
      expect(screen.getByTestId('create-with-agent')).toHaveAccessibleName('Open Cursor Desktop'),
    );
    await userEvent.click(screen.getByText('Draft the launch post'));
    await userEvent.keyboard('{Enter}');
    expect(dispatch.mock.calls.length).toBe(1);

    finish({ ok: false, reason: 'dispatch-error' });
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(screen.getByTestId('create-with-agent')).toHaveAccessibleName('Open Cursor Desktop');
    await userEvent.keyboard('{Enter}');
    expect(dispatch.mock.calls.map((call) => call[0])).toEqual(['cursor', 'cursor']);
  });

  test('keeps what was typed while the external app opened, and Home lets the prompt go', async () => {
    enterCloudBrainOnDesktop();
    let finish: (outcome: HandoffOutcome) => void = () => {};
    dispatch.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    arriveFromHome({
      prompt: 'Draft the launch post',
      agent: 'cursor',
      agentName: 'Cursor Desktop',
    });
    renderComposer();
    await expect.poll(() => dispatch.mock.calls.length).toBe(1);

    await userEvent.click(screen.getByText('Draft the launch post'));
    await userEvent.keyboard('{End} for Friday');
    expect(await screen.findByText('Draft the launch post for Friday')).toBeVisible();
    finish({ ok: true });

    await expect.poll(() => peekHomeAsk()).toBeNull();
    expect(screen.getByText('Draft the launch post for Friday')).toBeVisible();
    expect(JSON.stringify(storedDraft())).toContain('Draft the launch post for Friday');
  });

  test('says the prompt was not sent, and keeps it, when handing it to the external app fails outright', async () => {
    enterCloudBrainOnDesktop();
    saveStickyAgent('cursor');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    dispatch.mockRejectedValueOnce(new URIError('URI malformed'));
    arriveFromHome({
      prompt: 'Draft the launch post',
      agent: 'cursor',
      agentName: 'Cursor Desktop',
    });
    renderComposer();

    expect((await screen.findByRole('alert')).textContent).toBe('Not sent');
    expect(logged).toHaveBeenCalledWith(
      expect.stringContaining('[handoff]'),
      expect.objectContaining({ target: 'cursor', detail: 'URIError: URI malformed' }),
    );
    expect(peekHomeAsk()?.prompt).toBe('Draft the launch post');
    await userEvent.click(screen.getByText('Draft the launch post'));
    await userEvent.keyboard('{Enter}');
    expect(dispatch.mock.calls.length).toBe(2);
  });

  test('lets the prompt go from Home once a prompt this brain refused is sent to a terminal CLI', async () => {
    saveStickyAgent(terminalCliId('claude'));
    const launchInTerminal = settlingTerminalLaunch();
    arriveFromHome({
      prompt: 'Summarize this week',
      agent: threadAgentId({ source: 'registry', id: 'retired-acp' }),
      agentName: 'Retired',
    });
    renderComposer({ launchInTerminal, installedClis: { claude: true } });
    expect(await screen.findByRole('alert')).toBeVisible();

    await userEvent.click(screen.getByTestId('create-with-agent'));

    expect(launchInTerminal).toHaveBeenCalledTimes(1);
    expect(peekHomeAsk()).toBeNull();
    expect(recordOnboardingUsedAgents).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['is cleared and records Ask AI once the external app opens', { ok: true }, 1, ''],
    [
      'stays and does not record Ask AI when the external app is not opened',
      { ok: false, reason: 'setup-canceled' },
      0,
      'Draft the launch post',
    ],
  ] as const)('a prompt typed here for an external app %s', async (_, outcome, recorded, kept) => {
    enterCloudBrainOnDesktop();
    saveStickyAgent('codex');
    dispatch.mockResolvedValueOnce(outcome);
    renderComposer();
    await waitFor(() =>
      expect(screen.getByTestId('create-with-agent')).toHaveAccessibleName('Open ChatGPT Desktop'),
    );
    await userEvent.click(screen.getByRole('textbox'));
    await userEvent.keyboard('Draft the launch post');

    await userEvent.click(screen.getByTestId('create-with-agent'));

    await expect.poll(() => dispatch.mock.calls.length).toBe(1);
    expect(dispatch.mock.calls[0]?.[0]).toBe('codex');
    await expect.poll(() => dispatch.mock.results[0]?.type).toBe('return');
    await dispatch.mock.results[0]?.value;
    await expect.poll(() => recordOnboardingUsedAgents.mock.calls.length).toBe(recorded);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(recordOnboardingUsedAgents).toHaveBeenCalledTimes(recorded);
    expect(screen.getByRole('textbox').textContent?.trim()).toBe(kept);
    expect(screen.getByTestId('create-with-agent')).toBeEnabled();
  });

  test.each([
    ['is not brought back', null],
    ['leaves a draft written since', SAVED_DRAFT],
  ])('a prompt whose new tab went away before its app opened %s', async (_, writtenSince) => {
    enterCloudBrainOnDesktop();
    saveStickyAgent('codex');
    const opening = Promise.withResolvers<HandoffOutcome>();
    dispatch.mockReturnValueOnce(opening.promise);
    renderComposer();
    await waitFor(() =>
      expect(screen.getByTestId('create-with-agent')).toHaveAccessibleName('Open ChatGPT Desktop'),
    );
    await userEvent.click(screen.getByRole('textbox'));
    await userEvent.keyboard('Draft the launch post');
    await userEvent.click(screen.getByTestId('create-with-agent'));
    await expect.poll(() => dispatch.mock.calls.length).toBe(1);

    cleanup();
    expect(JSON.stringify(storedDraft())).toContain('Draft the launch post');
    if (writtenSince !== null) setComposerDraftDoc(writtenSince);
    opening.resolve({ ok: true });

    await expect.poll(() => recordOnboardingUsedAgents.mock.calls.length).toBe(1);
    expect(storedDraft()).toEqual(writtenSince);
  });

  test('keeps what was typed and says it was not sent when the main window declines a terminal send', async () => {
    saveStickyAgent(terminalCliId('claude'));
    const { launchInTerminal, reply } = heldTerminalLaunch();
    renderComposer({ launchInTerminal, installedClis: { claude: true } });
    await userEvent.click(screen.getByRole('textbox'));
    await userEvent.keyboard('Summarize this week');

    await userEvent.click(screen.getByTestId('create-with-agent'));

    expect(launchInTerminal).toHaveBeenCalledTimes(1);
    reply(false);
    expect(
      await screen.findByText('Message not sent. Your draft was kept. Try again.'),
    ).toBeVisible();
    expect(screen.getByRole('textbox')).toHaveTextContent('Summarize this week');
    expect(recordOnboardingUsedAgents).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId('create-with-agent'));
    expect(launchInTerminal).toHaveBeenCalledTimes(2);
    await waitFor(() =>
      expect(screen.getByTestId('composer-submission-status')).toHaveTextContent('Sending'),
    );
    expect(screen.queryByRole('alert')).toBeNull();
    reply(false);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Message not sent. Your draft was kept. Try again.',
    );
  });

  test.for([
    { typed: '', before: 'Review the agenda', left: '' },
    {
      typed: 'Book the room',
      before: 'Review the agenda\nBook the room',
      left: 'Book the room',
    },
  ])(
    'a returned terminal prompt stays in the box above "$typed" until its restart succeeds',
    async ({ typed, before, left }) => {
      installDesktopAppDetection();
      saveStickyAgent(terminalCliId('claude'));
      const receipts: LaunchReceipt[] = [];
      onTestFinished(
        subscribeToTerminalLaunchRequests((request) => {
          if (request.kind === 'cli' && request.receipt) receipts.push(request.receipt);
        }),
      );
      renderComposer(desktopTerminalLaunch(issued(window.okDesktop), { claude: true }));
      const box = page.getByRole('textbox', { name: 'Ask an agent' });
      await box.fill('Review the agenda');
      await userEvent.click(screen.getByTestId('create-with-agent'));
      await expect.poll(() => receipts.length).toBe(1);
      const receipt = issued(receipts[0]);
      const lines = () =>
        [...box.element().querySelectorAll('p')].map((line) => line.textContent).join('\n');
      if (typed !== '') await box.fill(typed);
      act(() => receipt.settle(false));
      await expect.poll(lines).toBe(before);
      await expect
        .element(page.getByRole('alert'))
        .toHaveTextContent('Message not sent. Your draft was kept. Try again.');
      act(() => receipt.restart?.());
      expect(receipt.returned()).toBe(false);
      await expect
        .element(page.getByTestId('composer-submission-status'))
        .toHaveTextContent('Sending');
      act(() => receipt.settle(true));
      await expect.poll(lines).toBe(left);
    },
  );

  test('sends a terminal prompt once when it is submitted again before the main window answers', async () => {
    saveStickyAgent(terminalCliId('claude'));
    const { launchInTerminal, reply } = heldTerminalLaunch();
    renderComposer({ launchInTerminal, installedClis: { claude: true } });
    await userEvent.click(screen.getByRole('textbox'));
    await userEvent.keyboard('Summarize this week');

    await userEvent.keyboard('{Enter}');
    await waitFor(() =>
      expect(screen.getByTestId('composer-submission-status')).toHaveTextContent('Sending'),
    );
    await userEvent.keyboard('{Enter}');

    expect(launchInTerminal).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox')).toHaveTextContent('Summarize this week');
    reply(true);
    await waitFor(() => expect(screen.getByRole('textbox').textContent).toBe(''));
    expect(launchInTerminal).toHaveBeenCalledTimes(1);
  });

  test('keeps an edit made before the main window accepts a terminal send', async () => {
    saveStickyAgent(terminalCliId('claude'));
    const { launchInTerminal, reply } = heldTerminalLaunch();
    renderComposer({ launchInTerminal, installedClis: { claude: true } });
    await userEvent.click(screen.getByRole('textbox'));
    await userEvent.keyboard('Summarize this week');
    await userEvent.click(screen.getByTestId('create-with-agent'));
    expect(launchInTerminal).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByRole('textbox'));
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
    await userEvent.keyboard('Summarize this week and last week');
    await waitFor(() =>
      expect(screen.getByRole('textbox').textContent).toBe('Summarize this week and last week'),
    );
    reply(true);

    expect(screen.getByRole('textbox').textContent).toBe('Summarize this week and last week');
    await userEvent.click(screen.getByTestId('create-with-agent'));
    expect(launchInTerminal).toHaveBeenCalledTimes(2);
  });

  function renderNewTab(panels: { agentsOpen?: boolean } = {}) {
    render(
      <I18nProvider i18n={i18n}>
        <QueryClientProvider client={query}>
          <TerminalLaunchProvider value={null}>
            <PageListProvider>
              <EmptyEditorState {...panels} />
            </PageListProvider>
          </TerminalLaunchProvider>
        </QueryClientProvider>
      </I18nProvider>,
    );
  }

  test('keeps what was typed while a chat starts from a new tab', async () => {
    arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
    renderNewTab();
    await expect.poll(() => launches.length).toBe(1);

    await userEvent.click(screen.getByText('Summarize this week'));
    await userEvent.keyboard('{End} in detail');
    expect(await screen.findByText('Summarize this week in detail')).toBeVisible();
    expect(screen.getByTestId('create-prompt-card')).toBeVisible();
    launches[0]?.onSettled?.(true);

    await expect.poll(() => peekHomeAsk()).toBeNull();
    expect(screen.getByRole('textbox')).toHaveTextContent('Summarize this week in detail');
    expect(JSON.stringify(storedDraft())).toContain('Summarize this week in detail');
  });

  test("opens a fresh composer after a refused prompt's tab is closed", async () => {
    arriveFromHome({
      prompt: 'Summarize this week',
      agent: threadAgentId({ source: 'registry', id: 'retired-acp' }),
      agentName: 'Retired',
    });
    renderNewTab();
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(screen.getByTestId('create-prompt-card')).toBeVisible();

    cleanup();
    renderNewTab();

    expect(await screen.findByRole('textbox')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(launches).toHaveLength(0);
  });

  test('stages carried files and starts the chat from a new tab while the Agents panel is open', async () => {
    const notes = new File(['# Notes'], 'notes.md', { type: 'text/markdown' });
    arriveFromHome({ prompt: 'Summarize these notes', agent: CODEX, agentName: 'Codex' }, [notes]);
    renderNewTab({ agentsOpen: true });

    await expect.poll(() => launches.length).toBe(1);
    expect(launches[0]?.prompt).toBe('Summarize these notes');
    expect(launches[0]?.attachments?.length).toBe(1);
  });

  test("shows why it didn't send in a new tab while the Agents panel is open", async () => {
    arriveFromHome({
      prompt: 'Summarize this week',
      agent: threadAgentId({ source: 'registry', id: 'retired-acp' }),
      agentName: 'Retired',
    });
    renderNewTab({ agentsOpen: true });

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Not sent: Retired isn't available in this brain, which would use Codex. Choose an agent, then send.",
    );
    expect(screen.getByText('Summarize this week')).toBeVisible();
  });

  test("starts the chat with the agent Home showed when this brain's last pick is a terminal CLI", async () => {
    saveStickyAgent(terminalCliId('claude'));
    const launchInTerminal = settlingTerminalLaunch();
    const notes = new File(['# Notes'], 'notes.md', { type: 'text/markdown' });
    arriveFromHome({ prompt: 'Summarize these notes', agent: CODEX, agentName: 'Codex' }, [notes]);
    renderComposer({ launchInTerminal, installedClis: { claude: true } });

    await expect.poll(() => launches.length).toBe(1);
    expect(launches[0]).toMatchObject({
      agent: { source: 'registry', id: 'codex-acp' },
      prompt: 'Summarize these notes',
    });
    expect(launches[0]?.attachments?.length).toBe(1);
    expect(launchInTerminal).not.toHaveBeenCalled();
  });

  test("stays unsent, naming both agents and keeping the files and the brain's saved draft, when Home's agent isn't in this brain", async () => {
    setComposerDraftDoc(SAVED_DRAFT);
    const notes = new File(['# Notes'], 'notes.md', { type: 'text/markdown' });
    arriveFromHome(
      {
        prompt: 'Summarize these notes',
        agent: threadAgentId({ source: 'registry', id: 'retired-acp' }),
        agentName: 'Retired',
      },
      [notes],
    );
    renderComposer();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Not sent: Retired isn't available in this brain, which would use Codex. Choose an agent, then send.",
    );
    expect(screen.getByText('Summarize these notes')).toBeVisible();
    expect(
      within(screen.getByTestId('create-prompt-pending-images')).getByTitle('notes.md'),
    ).toBeVisible();
    expect(launches).toEqual([]);
    expect(storedDraft()).toEqual(SAVED_DRAFT);
    expect(peekHomeAsk()).toMatchObject({ prompt: 'Summarize these notes', files: [notes] });

    await userEvent.click(screen.getByText('Summarize these notes'));
    await userEvent.keyboard('{End} by topic');
    cleanup();
    expect(peekHomeAsk()).toMatchObject({
      prompt: 'Summarize these notes by topic',
      files: [notes],
    });
    queueHomeArrival();
    renderComposer();
    expect(await screen.findByText('Summarize these notes by topic')).toBeVisible();
    expect(storedDraft()).toEqual(SAVED_DRAFT);

    await page.getByRole('textbox', { name: 'Ask an agent' }).fill('');
    cleanup();
    expect(peekHomeAsk()).toBeNull();
  });

  test.for([
    { typed: 'Prepare the agenda', back: 'Summarize this week\nPrepare the agenda' },
    {
      typed: 'Summarize this week by topic',
      back: 'Summarize this week\nSummarize this week by topic',
    },
    { typed: '', back: 'Summarize this week' },
  ])(
    'a prompt from Home that could not be sent is back above "$typed", in the brain and after leaving it',
    async ({ typed, back }) => {
      enterCloudBrainOnDesktop();
      arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
      renderComposer();
      await expect.poll(() => launches.length).toBe(1);
      await page.getByRole('textbox', { name: 'Ask an agent' }).fill(typed);

      act(() => launches[0]?.onSettled?.(false));

      const lines = back.split('\n');
      const box = page.getByRole('textbox', { name: 'Ask an agent' });
      const shown = () => [...box.element().querySelectorAll('p')].map((line) => line.textContent);
      await expect.poll(shown).toEqual(lines);
      cleanup();
      switchBrainScope({ brainPath: null });
      expect(peekHomeAsk()?.prompt).toBe(back);
    },
  );

  test('a prompt from Home shows as being sent during a second try, until its words change', async () => {
    arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
    renderComposer();
    await expect.poll(() => launches.length).toBe(1);
    const status = page.getByTestId('composer-submission-status');
    act(() => launches[0]?.onSettled?.(false));
    await expect.element(status).toHaveTextContent('');

    act(() => launches[0]?.parking?.retry?.());
    await expect.element(status).toHaveTextContent('Sending');
    await userEvent.click(screen.getByText('Summarize this week'));
    await userEvent.keyboard('{End} by topic');

    await expect.element(status).toHaveTextContent('');
  });

  test.for([
    { box: 'stays open', leaves: false },
    { box: 'has closed', leaves: true },
  ])(
    'a prompt from Home that is back above newer words leaves them alone there once a second try has sent it, when its box $box',
    async ({ leaves }) => {
      enterCloudBrainOnDesktop();
      arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
      renderComposer();
      await expect.poll(() => launches.length).toBe(1);
      const box = page.getByRole('textbox', { name: 'Ask an agent' });
      const lines = () => [...box.element().querySelectorAll('p')].map((line) => line.textContent);
      await box.fill('Prepare the agenda');
      act(() => launches[0]?.onSettled?.(false));
      await expect.poll(lines).toEqual(['Summarize this week', 'Prepare the agenda']);
      if (leaves) cleanup();

      act(() => launches[0]?.parking?.retry?.());
      if (!leaves) {
        await expect
          .element(page.getByTestId('composer-submission-status'))
          .toHaveTextContent('Sending');
        await box.click();
        await userEvent.keyboard('{Enter}');
      }
      expect(launches).toHaveLength(1);
      act(() => launches[0]?.onSettled?.(true));

      if (leaves) renderComposer();
      await expect.poll(lines).toEqual(['Prepare the agenda']);
      expect(peekHomeAsk()).toBeNull();
      expect(readComposerDoc(getComposerDraft().doc).instruction).toBe('Prepare the agenda');
    },
  );

  test('a prompt from Home that is back above newer words is sent with them, and neither stays behind', async () => {
    enterCloudBrainOnDesktop();
    arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
    renderComposer();
    await expect.poll(() => launches.length).toBe(1);
    const box = page.getByRole('textbox', { name: 'Ask an agent' });
    await box.fill('Prepare the agenda');
    act(() => launches[0]?.onSettled?.(false));
    await box.click();
    await userEvent.keyboard('{Enter}');
    await expect
      .poll(() => launches.map(({ prompt }) => prompt))
      .toEqual(['Summarize this week', 'Summarize this week\nPrepare the agenda']);

    act(() => launches[1]?.onSettled?.(true));

    await expect.element(box).toHaveTextContent('');
    expect(peekHomeAsk()).toBeNull();
    expect(getComposerDraft().doc).toBeNull();
  });

  test('a prompt from Home that fails again leaves a newer one on its way alone, and is back on Home after it', async () => {
    enterCloudBrainOnDesktop();
    arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
    renderComposer();
    await expect.poll(() => launches.length).toBe(1);
    act(() => launches[0]?.onSettled?.(false));
    const box = page.getByRole('textbox', { name: 'Ask an agent' });
    await box.fill('Prepare the agenda');
    await userEvent.keyboard('{Enter}');
    await expect.poll(() => launches.length).toBe(2);

    act(() => launches[0]?.parking?.retry?.());
    act(() => launches[0]?.onSettled?.(false));
    await expect.element(box).toHaveTextContent('Prepare the agenda');

    act(() => launches[1]?.onSettled?.(true));
    await expect.element(box).toHaveTextContent('');
    cleanup();
    switchBrainScope({ brainPath: null });
    expect(readComposerDoc(getComposerDraft().doc).instruction).toBe('Summarize this week');
  });

  test('returns a failed Home prompt above the words that replaced it after leaving', async () => {
    enterCloudBrainOnDesktop();
    arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
    renderComposer();
    await expect.poll(() => launches.length).toBe(1);
    await page.getByRole('textbox', { name: 'Ask an agent' }).fill('Prepare the agenda');
    cleanup();
    switchBrainScope({ brainPath: null });

    act(() => launches[0]?.onSettled?.(false));

    expect(peekHomeAsk()?.prompt).toBe('Summarize this week\nPrepare the agenda');
  });

  test('keeps edits in the original brain when the chat starts after leaving for Home', async () => {
    enterCloudBrainOnDesktop();
    setComposerDraftDoc(SAVED_DRAFT);
    arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
    renderComposer();
    await expect.poll(() => launches.length).toBe(1);
    await userEvent.click(screen.getByText('Summarize this week'));
    await userEvent.keyboard('{End} by topic');
    cleanup();
    switchBrainScope({ brainPath: null });

    expect(launches[0]?.prompt).toBe('Summarize this week');
    act(() => launches[0]?.onSettled?.(true));

    expect(getComposerDraft().doc).toBeNull();
    enterCloudBrainOnDesktop();
    expect(peekHomeAsk()).toBeNull();
    renderComposer();
    const box = page.getByRole('textbox', { name: 'Ask an agent' });
    await expect
      .poll(() => [...box.element().querySelectorAll('p')].map((line) => line.textContent))
      .toEqual(['Finish the onboarding notes', 'Summarize this week by topic']);
  });

  test('stays unsent with a reason when files picked on Home did not come through', async () => {
    sessionItem('ok-home-ask-v1', {
      per: 'app',
      because: 'the test plays a reload that lost the files',
    }).write(
      JSON.stringify({
        id: 'reloaded-ask',
        brainPath: window.location.pathname,
        prompt: 'Summarize these notes',
        agent: CODEX,
        agentName: 'Codex',
        fileCount: 2,
      }),
    );
    queueHomeArrival();
    renderComposer();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Not sent: the files you picked on Home didn't come through. Attach them again, then send.",
    );
    expect(screen.getByText('Summarize these notes')).toBeVisible();
    expect(launches).toEqual([]);
  });

  test('stays unsent with a reason, keeping the file that came, when only some of the files picked on Home came through', async () => {
    rememberHomeAsk(
      {
        brainPath: window.location.pathname,
        prompt: 'Compare the notes and the plan',
        agent: CODEX,
        agentName: 'Codex',
      },
      [new File(['# Plan'], 'plan.md', { type: 'text/markdown' })],
      ['notes.md'],
    );
    queueHomeArrival();
    renderComposer();

    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent(
        "Not sent: the files you picked on Home didn't come through. Attach them again, then send.",
      );
    await expect.element(page.getByRole('button', { name: 'Remove plan.md' })).toBeVisible();
    expect(launches).toEqual([]);
  });

  test('stays unsent with a reason when a file carried from Home cannot be attached', async () => {
    const broken = new File(['II*'], 'scan.tiff', { type: 'image/tiff' });
    arriveFromHome({ prompt: 'Describe this scan', agent: CODEX, agentName: 'Codex' }, [broken]);
    renderComposer();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Not sent: the files you picked on Home didn't come through. Attach them again, then send.",
    );
    expect(launches).toEqual([]);
  });

  test("leaves the brain's saved draft as it was once the chat starts, shows it again, and Home lets the prompt go", async () => {
    setComposerDraftDoc(SAVED_DRAFT);
    arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
    renderComposer();

    await expect.poll(() => launches.length).toBe(1);
    expect(peekHomeAsk()?.prompt).toBe('Summarize this week');
    launches[0]?.onSettled?.(true);

    expect(storedDraft()).toEqual(SAVED_DRAFT);
    expect(await screen.findByText('Finish the onboarding notes')).toBeVisible();
    expect(screen.queryByText('Summarize this week')).toBeNull();
    expect(peekHomeAsk()).toBeNull();
  });

  test("leaves the brain's saved draft as it was when an attachment changes while the chat starts", async () => {
    setComposerDraftDoc(SAVED_DRAFT);
    const notes = new File(['# Notes'], 'notes.md', { type: 'text/markdown' });
    arriveFromHome({ prompt: 'Summarize these notes', agent: CODEX, agentName: 'Codex' }, [notes]);
    renderComposer();
    await expect.poll(() => launches.length).toBe(1);

    await userEvent.click(screen.getByRole('button', { name: 'Remove notes.md' }));
    expect(screen.queryByRole('button', { name: 'Remove notes.md' })).toBeNull();
    launches[0]?.onSettled?.(true);

    expect(storedDraft()).toEqual(SAVED_DRAFT);
    expect(peekHomeAsk()).toBeNull();
  });

  test('lets the prompt go from Home once the chat starts, and saves what was typed meanwhile and after', async () => {
    arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
    renderComposer();
    await expect.poll(() => launches.length).toBe(1);
    await userEvent.click(screen.getByText('Summarize this week'));
    await userEvent.keyboard('{End} in detail');
    expect(await screen.findByText('Summarize this week in detail')).toBeVisible();
    launches[0]?.onSettled?.(true);

    expect(peekHomeAsk()).toBeNull();
    expect(recordOnboardingUsedAgents).toHaveBeenCalledTimes(1);
    await userEvent.keyboard(' today');

    expect(await screen.findByText('Summarize this week in detail today')).toBeVisible();
    expect(JSON.stringify(storedDraft())).toContain('Summarize this week in detail today');
  });

  test.each([
    {
      meanwhile: 'more was typed',
      keys: '{End} in detail',
      left: ['Summarize this week in detail'],
    },
    {
      meanwhile: 'the box was emptied',
      keys: '{ControlOrMeta>}a{/ControlOrMeta}{Delete}',
      left: [],
    },
  ])(
    "keeps the brain's own unsent prompt above what is left in the box when $meanwhile while the chat starts",
    async ({ keys, left }) => {
      setComposerDraftDoc(SAVED_DRAFT);
      arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
      renderComposer();
      await expect.poll(() => launches.length).toBe(1);
      await userEvent.click(screen.getByText('Summarize this week'));
      await userEvent.keyboard(keys);
      const box = screen.getByRole('textbox', { name: 'Ask an agent' });
      const lines = () => [...box.querySelectorAll('p')].map((line) => line.textContent);
      await expect.poll(lines).toEqual(left.length === 0 ? [''] : left);

      act(() => launches[0]?.onSettled?.(true));

      await expect.poll(lines).toEqual(['Finish the onboarding notes', ...left]);
      await userEvent.keyboard('!');
      expect(lines().at(-1)).toBe(`${left[0] ?? 'Finish the onboarding notes'}!`);
      expect(storedDraft()?.content?.map((line) => line.content?.[0]?.text)).toEqual(lines());
    },
  );

  test('goes out as it was sent though it is edited while it waits for its turn, and the edit stays in the box', async () => {
    const queue = createThreadLaunchQueue(() => undefined);
    stopListening();
    stopListening = subscribeToAgentThreadLaunchRequests((detail) => queue.add(detail));
    arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
    renderComposer();
    await expect.poll(() => queue.current()?.prompt).toBe('Summarize this week');

    await userEvent.click(screen.getByText('Summarize this week'));
    await userEvent.keyboard('{End} in detail');

    expect(queue.current()?.prompt).toBe('Summarize this week');
    act(() => queue.current()?.onSettled?.(true));
    expect(queue.current()).toBeNull();
    await expect
      .element(page.getByRole('textbox', { name: 'Ask an agent' }))
      .toHaveTextContent('Summarize this week in detail');
    expect(peekHomeAsk()).toBeNull();
  });

  test("goes out once, and so does the brain's own prompt that was waiting when it arrived", async () => {
    const queue = createThreadLaunchQueue(() => undefined);
    const sent: (string | null)[] = [];
    stopListening();
    stopListening = subscribeToAgentThreadLaunchRequests((detail) => {
      sent.push(detail.prompt);
      queue.add(detail);
    });
    setComposerDraftDoc(SAVED_DRAFT);
    renderComposer();
    await expect.element(page.getByTestId('create-with-agent')).toBeEnabled();
    await userEvent.click(page.getByTestId('create-with-agent'));
    await expect.poll(() => sent).toEqual(['Finish the onboarding notes']);
    cleanup();
    arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
    renderComposer();
    await expect.poll(() => sent).toEqual(['Finish the onboarding notes', 'Summarize this week']);

    expect(queue.current()?.prompt).toBe('Finish the onboarding notes');
    act(() => queue.current()?.onSettled?.(true));
    expect(queue.current()?.prompt).toBe('Summarize this week');
    act(() => queue.current()?.onSettled?.(true));

    expect(queue.current()).toBeNull();
    expect(sent).toHaveLength(2);
    await expect
      .poll(() => page.getByRole('textbox', { name: 'Ask an agent' }).element().textContent)
      .toBe('');
    expect(storedDraft()).toBeNull();
  });

  test.each([
    { files: 'only files Home still holds', attachedHere: false, lost: false },
    { files: 'a file attached in the brain', attachedHere: true, lost: true },
  ])('has lost $files once its box has closed: $lost', async ({ attachedHere, lost }) => {
    const notes = new File(['# Notes'], 'notes.md', { type: 'text/markdown' });
    arriveFromHome(
      {
        prompt: 'Summarize these notes',
        agent: attachedHere ? threadAgentId({ source: 'registry', id: 'gone-acp' }) : CODEX,
        agentName: 'Codex',
      },
      [notes],
    );
    renderComposer();
    if (attachedHere) {
      await expect.element(page.getByRole('alert')).toMatchTextContent('Not sent');
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(['# Plan'], 'plan.md', { type: 'text/markdown' }));
      const box = page.getByRole('textbox', { name: 'Ask an agent' });
      act(() => {
        for (const type of ['dragenter', 'dragover', 'drop'])
          box
            .element()
            .dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
      });
      await expect.element(page.getByRole('button', { name: 'Remove plan.md' })).toBeVisible();
      await userEvent.click(page.getByTestId('create-with-agent'));
    }
    await expect.poll(() => launches.length).toBe(1);
    expect(launches[0]?.attachments).toHaveLength(attachedHere ? 2 : 1);
    expect(launches[0]?.filesLost?.()).toBe(false);

    cleanup();

    expect(launches[0]?.filesLost?.()).toBe(lost);
  });

  test("a brain's own prompt is back above what took its place when handing it to an app throws", async () => {
    installDesktopAppDetection();
    saveStickyAgent('cursor');
    const handOff = Promise.withResolvers<HandoffOutcome>();
    dispatch.mockReturnValueOnce(handOff.promise);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => error.mockRestore());
    setComposerDraftDoc(SAVED_DRAFT);
    renderComposer();
    const send = page.getByTestId('create-with-agent');
    await expect.element(send).toHaveAccessibleName('Open Cursor Desktop');
    await userEvent.click(send);
    await expect.poll(() => dispatch.mock.calls.length).toBe(1);
    await page.getByRole('textbox', { name: 'Ask an agent' }).fill('Ask about the budget');

    await act(async () => handOff.reject(new Error('no bridge')));

    await expect.element(page.getByRole('alert')).toHaveTextContent('Not sent');
    expect(storedDraft()?.content?.map((line) => line.content?.[0]?.text)).toEqual([
      'Finish the onboarding notes',
      'Ask about the budget',
    ]);
  });

  test("a prompt from the brain's own draft still clears that draft once its chat starts", async () => {
    setComposerDraftDoc(SAVED_DRAFT);
    renderComposer();

    await expect
      .poll(() => (screen.getByTestId('create-with-agent') as HTMLButtonElement).disabled)
      .toBe(false);
    screen.getByTestId('create-with-agent').click();
    await expect.poll(() => launches.length).toBe(1);
    expect(launches[0]?.prompt).toBe('Finish the onboarding notes');
    launches[0]?.onSettled?.(true);

    expect(storedDraft()).toBeNull();
  });

  test.each([
    { text: 'is left alone', edit: async () => {}, goes: true },
    { text: 'is left alone and its box closes', edit: async () => cleanup(), goes: true },
    { text: 'is changed', edit: () => userEvent.keyboard('{End} in detail'), goes: false },
  ])(
    'once an agent is turned on for a prompt from Home that waited for one, it goes out if its text $text in the brain: $goes',
    async ({ edit, goes }) => {
      arriveFromHome({ prompt: 'Summarize this week', agent: CODEX, agentName: 'Codex' });
      renderComposer();
      await expect.poll(() => launches.length).toBe(1);
      act(() => launches[0]?.parking?.parked());
      await userEvent.click(screen.getByText('Summarize this week'));
      await edit();

      expect(launches[0]?.parking?.resume()).toBe(goes);
    },
  );

  async function draftSentFromHomeThenLeft() {
    setComposerDraftDoc(SAVED_DRAFT);
    renderComposer(null, 'home');
    await expect
      .poll(() => (screen.getByTestId('create-with-agent') as HTMLButtonElement).disabled)
      .toBe(false);
    screen.getByTestId('create-with-agent').click();
    await expect.poll(() => launches.length).toBe(1);
    cleanup();
  }

  test('a prompt whose chat starts after its Home was left for a brain is gone from Home', async () => {
    await draftSentFromHomeThenLeft();
    enterCloudBrainOnDesktop();
    const brainDraft: JSONContent = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Ask about the budget' }] }],
    };
    setComposerDraftDoc(brainDraft);

    launches[0]?.onSettled?.(true);

    expect(storedDraft()).toEqual(brainDraft);
    switchBrainScope({ brainPath: null });
    expect(storedDraft()).toBeNull();
  });

  test('a prompt whose chat starts after its Home was left for another Home leaves the box there', async () => {
    await draftSentFromHomeThenLeft();
    renderComposer(null, 'home');
    const box = page.getByRole('textbox', { name: 'Ask an agent' });
    await expect.element(box).toHaveTextContent('Finish the onboarding notes');

    act(() => launches[0]?.onSettled?.(true));

    await expect.poll(() => box.element().textContent?.trim()).toBe('');
  });

  test.each([
    { ending: 'once its chat started', started: true, left: '', sends: 1 },
    {
      ending: 'when its chat could not start',
      started: false,
      left: 'Finish the onboarding notes',
      sends: 2,
    },
  ])(
    'a prompt on its way from a Home that was left is shown as being sent on another Home, and is not sent from there; $ending the box holds "$left"',
    async ({ started, left, sends }) => {
      await draftSentFromHomeThenLeft();
      renderComposer(null, 'home');
      const box = page.getByRole('textbox', { name: 'Ask an agent' });
      const send = page.getByTestId('create-with-agent');
      await expect.element(box).toHaveTextContent('Finish the onboarding notes');
      await userEvent.click(box);
      await userEvent.keyboard('{Enter}');
      expect(launches).toHaveLength(1);
      await expect.element(send).toHaveAttribute('aria-busy', 'true');
      await expect
        .element(page.getByTestId('composer-submission-status'))
        .toHaveTextContent('Sending');

      await act(async () => launches[0]?.onSettled?.(started));

      await expect.element(send).not.toHaveAttribute('aria-busy');
      expect(box.element().textContent?.trim()).toBe(left);
      await userEvent.keyboard('{Enter}');
      expect(launches).toHaveLength(sends);
    },
  );

  test('a prompt edited on Home before its chat starts keeps the edit when a brain is open by then', async () => {
    await draftSentFromHomeThenLeft();
    const edited: JSONContent = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Finish the notes today' }] }],
    };
    setComposerDraftDoc(edited);
    enterCloudBrainOnDesktop();

    launches[0]?.onSettled?.(true);

    switchBrainScope({ brainPath: null });
    expect(storedDraft()).toEqual(edited);
  });

  test('a prompt whose chat starts leaves a box that holds other text as it is', async () => {
    await draftSentFromHomeThenLeft();
    renderComposer(null, 'home', {
      seedText: 'Move my notes to the cloud',
      onTransientDraftSent: () => {},
    });
    const box = page.getByRole('textbox', { name: 'Ask an agent' });
    await expect.element(box).toHaveTextContent('Move my notes to the cloud');
    expect(storedDraft()).toEqual(SAVED_DRAFT);

    act(() => launches[0]?.onSettled?.(true));

    expect(storedDraft()).toBeNull();
    await expect.element(box).toHaveTextContent('Move my notes to the cloud');
  });

  test('a prompt edited on another Home before its chat starts keeps the edit', async () => {
    await draftSentFromHomeThenLeft();
    renderComposer(null, 'home');
    const box = page.getByRole('textbox', { name: 'Ask an agent' });
    await userEvent.click(box);
    await userEvent.keyboard('{End} today');

    act(() => launches[0]?.onSettled?.(true));

    await expect.element(box).toHaveTextContent('Finish the onboarding notes today');
    expect(JSON.stringify(storedDraft())).toContain('today');
  });

  test('a new tab opened with nothing carried over starts no chat', async () => {
    renderComposer();

    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(launches).toEqual([]);
  });
});

describe('a chat started from the composer', () => {
  async function sendDraft() {
    await expect
      .poll(() => (screen.getByTestId('create-with-agent') as HTMLButtonElement).disabled)
      .toBe(false);
    screen.getByTestId('create-with-agent').click();
    await expect.poll(() => launches.length).toBe(1);
  }

  test('sends a new brain prompt exactly as typed, with no setup instructions added', async () => {
    setComposerDraftDoc({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'a wiki for my D&D campaign' }] },
      ],
    });
    renderComposer(null, 'new-project');
    await screen.findByText('a wiki for my D&D campaign');

    await sendDraft();
    expect(launches[0]?.prompt).toBe('a wiki for my D&D campaign');
  });

  test('announces the send as busy while the chat is starting', async () => {
    enterCloudBrainOnDesktop();
    setComposerDraftDoc(SAVED_DRAFT);
    renderComposer();

    await sendDraft();

    expect(screen.getByTestId('create-with-agent')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByTestId('create-with-agent')).toHaveAttribute('aria-disabled', 'true');
  });

  test('sends a message of only @-mentions as typed, followed by the files to reference', async () => {
    setComposerDraftDoc({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'composerMention', attrs: { path: 'notes/plan.md', label: 'Plan' } }],
        },
      ],
    });
    renderComposer();
    await screen.findByRole('button', { name: 'Remove Plan from context' });

    await sendDraft();
    expect(launches[0]?.prompt).toBe('@notes/plan.md\n\nAlso reference:\n\n@notes/plan.md');
  });
});
