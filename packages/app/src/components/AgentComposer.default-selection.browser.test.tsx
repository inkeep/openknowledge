import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import type { TerminalCli } from '@inkeep/openknowledge-core/handoff';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { notifyManager } from '@tanstack/react-query';
import { act, cleanup } from '@testing-library/react';
import type { ReactElement } from 'react';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BottomComposer } from '@/components/BottomComposer';
import { composerArrivesAtRest } from '@/components/composer-at-rest.test-helper';
import {
  __resetComposerDraftForTests,
  setComposerDraftAgent,
  setComposerDraftDoc,
} from '@/components/composer-draft-store';
import { CreatePromptComposer } from '@/components/empty-state/CreatePromptComposer';
import { DesktopTerminalLaunchProvider } from '@/components/handoff/DesktopTerminalLaunchProvider';
import { ExternalHandoffGateProvider } from '@/components/handoff/ExternalHandoffGate';
import {
  type TerminalLaunchContextValue,
  TerminalLaunchProvider,
} from '@/components/handoff/TerminalLaunchContext';
import { subscribeToTerminalLaunchRequests } from '@/components/handoff/terminal-launch-events';
import {
  type AgentThreadLaunchDetail,
  subscribeToAgentThreadLaunchRequests,
} from '@/components/handoff/thread-launch-events';
import type { HandoffDispatchInput } from '@/components/handoff/useHandoffDispatch';
import { HomeComposer, type HomeComposerBrain } from '@/components/home/composer/HomeComposer';
import { PageListProvider } from '@/components/PageListContext';
import { Button } from '@/components/ui/base-button';
import { publishSelectionContext } from '@/editor/selection-context';
import { inAppEnabledKey, terminalEnabledKey } from '@/lib/acp/enabled-agents';
import {
  type RegisteredAgent,
  registerAgent,
  reloadRegisteredAgentsFromStorage,
} from '@/lib/acp/registered-agents';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { DEVICE_ROOT } from '@/lib/data/query-roots';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import { peekHomeAsk, queueHomeArrival, rememberHomeAsk, settleHomeAsk } from '@/lib/home-ask';
import {
  loadStickyAgent,
  saveStickyAgent,
  terminalCliId,
  threadAgentId,
  UNIFIED_AGENT_KEY,
} from '@/lib/unified-agent-store';
import { DEVICE_SETTINGS_KEY } from '@/settings/root/device-settings';
import { createDeviceSettingsFixture } from '@/settings/root/device-settings-fixture.test-helper';
import { useSetting } from '@/settings/root/use-setting';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/lib/acp/agent-choices-wait', () => ({ AGENT_CHOICES_WAIT_MS: 60_000 }));

composerArrivesAtRest();

const BRAIN_DIR = '/tmp/agent-selection-fixture';
const PROMPT = 'Summarize the field notes';
const surfaces = [
  {
    name: 'document',
    composer: <BottomComposer documentPath="field-notes" surface="wysiwyg" />,
    inputName: 'Ask AI',
    sendId: 'ask-ai-send',
    pickerId: 'ask-ai-agent-trigger',
    input: { compose: expect.objectContaining({ instruction: PROMPT }) },
  },
  {
    name: 'new-page',
    composer: <CreatePromptComposer scenario="new-project" />,
    inputName: 'Ask an agent',
    sendId: 'create-with-agent',
    pickerId: 'create-with-agent-menu',
    input: { createDescription: PROMPT },
  },
] as const;

function resetFixture() {
  cleanup();
  const kept = peekHomeAsk();
  if (kept !== null) settleHomeAsk(kept.id);
  switchBrainScope({ brainPath: null });
  queryClient.clear();
  localStorage.clear();
  sessionStorage.clear();
  reloadRegisteredAgentsFromStorage();
  __resetComposerDraftForTests();
}

beforeEach(({ onTestFinished }) => {
  const previousDesktop = Object.getOwnPropertyDescriptor(window, 'okDesktop');
  onTestFinished(() => {
    resetFixture();
    if (previousDesktop === undefined) Reflect.deleteProperty(window, 'okDesktop');
    else Object.defineProperty(window, 'okDesktop', previousDesktop);
  });
  resetFixture();
  const desktop = {
    platform: 'linux',
    windowKind: 'main',
    config: { mcpLauncher: 'cloud' },
    shell: { detectProtocol: async () => ({ installed: true }) },
    agents: {
      endpoint: async () => ({ brainId: null, endpoint: null }),
      catalog: async () => null,
    },
  } satisfies Pick<OkDesktopBridge, 'platform' | 'windowKind' | 'agents'> & {
    config: Pick<OkDesktopBridge['config'], 'mcpLauncher'>;
    shell: Pick<OkDesktopBridge['shell'], 'detectProtocol'>;
  };
  Object.defineProperty(window, 'okDesktop', { configurable: true, value: desktop });
});

function enterLocalFixture() {
  const brainId = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
  if (brainId === undefined) throw new Error('Invalid fixture brain ID');
  queryClient.setQueryData(thisComputerBrainsReadOptions().queryKey, [
    {
      id: brainId,
      name: 'field-notes',
      description: '',
      folder: BRAIN_DIR,
      lastOpenedAt: null,
      createdAt: null,
      availability: { kind: 'available' },
    },
  ]);
  enterBrain({ brain: { host: 'device', brainId }, server: window.location.origin });
}

function mountComposer(composer: ReactElement, terminal: TerminalLaunchContextValue | null) {
  return renderWithI18n(
    <PageListProvider enabled={false}>
      <ExternalHandoffGateProvider>
        <TerminalLaunchProvider value={terminal}>{composer}</TerminalLaunchProvider>
      </ExternalHandoffGateProvider>
    </PageListProvider>,
  );
}

function mountLocalComposer(composer: ReactElement) {
  enterLocalFixture();
  return mountWithTerminals(composer);
}

function mountWithTerminals(composer: ReactElement) {
  const launches: Array<{ cli: TerminalCli; input: HandoffDispatchInput }> = [];
  mountComposer(composer, {
    installedClis: {
      claude: true,
      codex: true,
      opencode: false,
      cursor: false,
      copilot: false,
      pi: false,
      antigravity: false,
      openclaw: false,
      hermes: false,
    },
    launchInTerminal: (input, cli, onSettled) => {
      launches.push({ input, cli });
      onSettled?.(true);
    },
  });
  return launches;
}

function confirmClisOnThisComputer(installed: Partial<Record<TerminalCli, boolean>>) {
  const desktop = window.okDesktop;
  if (desktop === undefined) throw new Error('The desktop stand-in is not installed');
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      ...desktop,
      config: { ...desktop.config, ptyAvailable: true },
      terminal: { cliInstalledMap: async () => installed },
    },
  });
}

async function changeSharedPick(id: string) {
  await act(async () => {
    saveStickyAgent(id);
  });
  expect(loadStickyAgent()).toBe(id);
}

async function changeSharedPickInAnotherWindow(id: string) {
  const heard = Promise.withResolvers<void>();
  const listener = (event: StorageEvent) => {
    if (event.key === UNIFIED_AGENT_KEY && event.newValue === id) heard.resolve();
  };
  window.addEventListener('storage', listener);
  onTestFinished(() => window.removeEventListener('storage', listener));
  const frame = document.createElement('iframe');
  document.body.append(frame);
  onTestFinished(() => frame.remove());
  const other = frame.contentWindow;
  if (other === null) throw new Error('the second window did not open');
  await act(async () => {
    other.localStorage.setItem(UNIFIED_AGENT_KEY, id);
    await heard.promise;
  });
  expect(loadStickyAgent()).toBe(id);
}

for (const surface of surfaces) {
  test(`${surface.name} composer follows the shared agent picked in another window while its draft is open`, async () => {
    saveStickyAgent(terminalCliId('claude'));
    const launches = mountLocalComposer(surface.composer);
    const send = page.getByTestId(surface.sendId);
    const draft = page.getByRole('textbox', { name: surface.inputName });
    await expect.element(send).toHaveAccessibleName('Ask Claude CLI');
    await draft.fill(PROMPT);
    await expect.element(send).toBeEnabled();

    await changeSharedPickInAnotherWindow(terminalCliId('codex'));

    await expect.element(draft).toHaveTextContent(PROMPT);
    expect.soft(send.element()).toHaveAccessibleName('Ask Codex CLI');
    await draft.click();
    await expect.element(draft).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => launches.length).toBe(1);
    expect(launches).toEqual([
      {
        cli: 'codex',
        input: expect.objectContaining({ projectDir: BRAIN_DIR, ...surface.input }),
      },
    ]);
  });

  test(`${surface.name} composer keeps its explicit CLI pick when the shared default changes`, async () => {
    saveStickyAgent(terminalCliId('claude'));
    const launches = mountLocalComposer(surface.composer);
    const send = page.getByTestId(surface.sendId);
    const draft = page.getByRole('textbox', { name: surface.inputName });
    await expect.element(send).toHaveAccessibleName('Ask Claude CLI');
    await page.getByTestId(surface.pickerId).click();
    await page.getByRole('menuitem', { name: 'Codex CLI', exact: true }).click();
    await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
    await expect.element(send).toHaveAccessibleName('Ask Codex CLI');
    expect(loadStickyAgent()).toBe('terminal-cli:codex');
    await draft.fill(PROMPT);
    await expect.element(send).toBeEnabled();

    await changeSharedPick(terminalCliId('claude'));

    await expect.element(draft).toHaveTextContent(PROMPT);
    expect.soft(send.element()).toHaveAccessibleName('Ask Codex CLI');
    await draft.click();
    await expect.element(draft).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => launches.length).toBe(1);
    expect(launches).toEqual([
      {
        cli: 'codex',
        input: expect.objectContaining({ projectDir: BRAIN_DIR, ...surface.input }),
      },
    ]);
  });
}

for (const surface of surfaces) {
  test(`${surface.name} composer names an agent only when it was picked, while the agent choices are being read`, async ({
    onTestFinished,
  }) => {
    registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
    void queryClient
      .fetchQuery({ queryKey: DEVICE_SETTINGS_KEY, queryFn: () => new Promise(() => {}) })
      .catch(() => {});
    const asked: unknown[] = [];
    onTestFinished(
      subscribeToAgentThreadLaunchRequests((request) => {
        asked.push(request.agent);
        request.onSettled?.(false);
      }),
    );
    mountComposer(surface.composer, null);
    const send = page.getByTestId(surface.sendId);
    await page.getByRole('textbox', { name: surface.inputName }).fill(PROMPT);
    await expect.element(send).toHaveAccessibleName('Ask Codex');
    await send.click();
    await expect.poll(() => asked).toEqual([null]);

    await page.getByTestId(surface.pickerId).click();
    await page.getByRole('menuitem', { name: 'Codex', exact: true }).click();
    await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
    await send.click();

    await expect.poll(() => asked).toEqual([null, { source: 'registry', id: 'codex-acp' }]);
  });
}

describe('an agent picked for an unsent prompt', () => {
  const CLAUDE = { source: 'registry', id: 'claude-acp', name: 'Claude' } as const;
  const CODEX = { source: 'registry', id: 'codex-acp', name: 'Codex' } as const;
  const [barBox, newTabBox] = surfaces;
  type Box = (typeof surfaces)[number];

  const inputOf = (box: Box) => page.getByRole('textbox', { name: box.inputName });
  const sendOf = (box: Box) => page.getByTestId(box.sendId);

  async function pick(box: Box, name: string) {
    await page.getByTestId(box.pickerId).click();
    await page.getByRole('menuitem', { name, exact: true }).click();
    await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
  }

  async function write(box: Box, text: string) {
    await inputOf(box).click();
    await userEvent.keyboard(text);
  }

  function makeDefault(agent: RegisteredAgent) {
    act(() => {
      registerAgent(agent);
      saveStickyAgent(threadAgentId(agent));
    });
  }

  function TurnOff({ agentKey }: { agentKey: string }) {
    const menus = useSetting('agents.inMenus', { setting: 'Agent', completionNotice: 'feature' });
    return (
      <Button disabled={!menus.canChange} onClick={() => menus.set({ [agentKey]: false })}>
        Turn off
      </Button>
    );
  }

  function reload() {
    cleanup();
    __resetComposerDraftForTests();
  }

  function arriveFromHome(prompt: string, agent: string, agentName: string) {
    act(() => {
      rememberHomeAsk({ brainPath: window.location.pathname, prompt, agent, agentName });
      queueHomeArrival();
    });
  }

  function saveDraftFor(agent: string) {
    setComposerDraftDoc({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: PROMPT }] }],
    });
    setComposerDraftAgent(agent);
  }

  let chatStarts: boolean | Promise<boolean> = true;
  let asked: AgentThreadLaunchDetail['agent'][] = [];

  beforeEach(({ onTestFinished }) => {
    chatStarts = true;
    asked = [];
    registerAgent(CLAUDE);
    registerAgent(CODEX);
    onTestFinished(
      subscribeToAgentThreadLaunchRequests((request) => {
        asked.push(request.agent);
        if (typeof chatStarts === 'boolean') request.onSettled?.(chatStarts);
        else void chatStarts.then(request.onSettled);
      }),
    );
  });

  for (const [box, other] of [
    [barBox, newTabBox],
    [newTabBox, barBox],
  ] as const) {
    test(`stays with it from the ${box.name} box through a reload, the ${other.name} box and a failed send, whatever the default becomes`, async () => {
      mountLocalComposer(box.composer);
      await write(box, PROMPT);
      await pick(box, 'Claude');
      makeDefault(CODEX);
      expect.soft(sendOf(box).element()).toHaveAccessibleName('Ask Claude');

      reload();
      mountLocalComposer(box.composer);
      await expect.element(inputOf(box)).toHaveTextContent(PROMPT);
      await expect.element(sendOf(box)).toHaveAccessibleName('Ask Claude');

      cleanup();
      mountLocalComposer(other.composer);
      await expect.element(inputOf(other)).toHaveTextContent(PROMPT);
      await expect.element(sendOf(other)).toHaveAccessibleName('Ask Claude');

      chatStarts = false;
      await sendOf(other).click();
      await expect.poll(() => asked).toEqual([{ source: 'registry', id: 'claude-acp' }]);
      await expect.element(inputOf(other)).toHaveTextContent(PROMPT);
      chatStarts = true;
      await sendOf(other).click();
      await expect
        .poll(() => asked)
        .toEqual([
          { source: 'registry', id: 'claude-acp' },
          { source: 'registry', id: 'claude-acp' },
        ]);
    });
  }

  for (const box of surfaces) {
    test(`does not get the next prompt from the ${box.name} box once it was sent or deleted by hand`, async () => {
      const launches = mountLocalComposer(box.composer);
      await write(box, PROMPT);
      await pick(box, 'Claude CLI');
      makeDefault(CODEX);
      await sendOf(box).click();
      await expect.poll(() => launches).toMatchObject([{ cli: 'claude' }]);
      await expect.element(sendOf(box)).toHaveAccessibleName('Ask Codex');

      await write(box, PROMPT);
      await pick(box, 'Claude CLI');
      makeDefault(CODEX);
      await expect.element(sendOf(box)).toHaveAccessibleName('Ask Claude CLI');
      await inputOf(box).click();
      await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}{Backspace}');
      await expect.element(sendOf(box)).toHaveAccessibleName('Ask Codex');
    });

    test(`stays when it is picked in the ${box.name} box before the first word`, async () => {
      mountLocalComposer(box.composer);
      await pick(box, 'Claude');
      await write(box, PROMPT);
      makeDefault(CODEX);
      reload();
      mountLocalComposer(box.composer);
      await expect.element(sendOf(box)).toHaveAccessibleName('Ask Claude');
    });

    for (const gone of [
      { agent: 'Claude', key: inAppEnabledKey('registry', 'claude-acp'), kind: 'in-app' },
      { agent: 'Codex CLI', key: terminalEnabledKey('codex'), kind: 'terminal' },
    ]) {
      test(`keeps the words in the ${box.name} box and opens the picker when that ${gone.kind} agent is turned off`, async () => {
        const device = createDeviceSettingsFixture(queryClient);
        const launches = mountLocalComposer(
          <device.Wrapper>
            {box.composer}
            <TurnOff agentKey={gone.key} />
          </device.Wrapper>,
        );
        await write(box, PROMPT);
        await pick(box, gone.agent);
        await expect.element(sendOf(box)).toHaveAccessibleName(`Ask ${gone.agent}`);
        await page.getByRole('button', { name: 'Turn off' }).click();
        await expect.element(sendOf(box)).toHaveAccessibleName('Choose agent');
        expect(sendOf(box).element()).toHaveAttribute('aria-haspopup', 'menu');
        expect(sendOf(box).element()).toHaveAttribute('aria-expanded', 'false');

        await inputOf(box).click();
        await userEvent.keyboard('{Enter}');
        await expect.element(page.getByRole('menu')).toBeVisible();
        expect(sendOf(box).element()).toHaveAttribute('aria-expanded', 'true');
        await userEvent.keyboard('{Escape}');
        await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
        await sendOf(box).click();
        await page.getByRole('menuitem', { name: 'Codex', exact: true }).click();
        expect(asked).toEqual([]);
        expect(launches).toEqual([]);

        await expect.element(inputOf(box)).toHaveTextContent(PROMPT);
        await expect.element(sendOf(box)).toHaveAccessibleName('Ask Codex');
        expect(sendOf(box).element()).not.toHaveAttribute('aria-haspopup');
        expect(sendOf(box).element()).not.toHaveAttribute('aria-expanded');
        await sendOf(box).click();
        await expect.poll(() => asked).toEqual([{ source: 'registry', id: 'codex-acp' }]);
      });
    }
  }

  describe('and not known yet to be there after a reload', () => {
    type SettingsAnswer = Awaited<
      ReturnType<ReturnType<typeof createDeviceSettingsFixture>['settings']['get']>
    >;
    const inMenus = (value: Record<string, boolean>): SettingsAnswer => ({
      settings: {
        'agents.inMenus': {
          value,
          source: 'chosen',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
      },
    });
    const CLAUDE_KEY = inAppEnabledKey('registry', 'claude-acp');
    const sending = () => page.getByTestId('composer-submission-status');
    const boxesHearAnswers = () =>
      act(() => new Promise<void>((resolve) => notifyManager.schedule(resolve)));

    function settingsStillRead() {
      const device = createDeviceSettingsFixture(queryClient);
      const read = Promise.withResolvers<SettingsAnswer>();
      device.endpoint.answerLocal('device.settings.get', () => read.promise);
      return {
        device,
        answer: async (value: Record<string, boolean>) => {
          await act(async () => read.resolve(inMenus(value)));
          await expect.poll(() => queryClient.getQueryData(DEVICE_SETTINGS_KEY)).toBeDefined();
          await boxesHearAnswers();
        },
      };
    }

    function mountWhileSettingsAreRead(box: Box) {
      const { device, answer } = settingsStillRead();
      const launches = mountLocalComposer(<device.Wrapper>{box.composer}</device.Wrapper>);
      return { launches, answer };
    }

    async function pickAndReload(box: Box) {
      mountLocalComposer(box.composer);
      await write(box, PROMPT);
      await pick(box, 'Claude');
      makeDefault(CODEX);
      reload();
    }

    async function sendAndSeeItHeld(box: Box, name: string) {
      await expect.element(sendOf(box)).toHaveAccessibleName(name);
      await inputOf(box).click();
      await userEvent.keyboard('{Enter}{Enter}');
      await expect.element(sending()).toHaveTextContent('Sending');
      expect(sendOf(box).element()).toHaveAccessibleName(name);
      expect(asked).toEqual([]);
    }

    for (const box of surfaces) {
      test(`gets the prompt from the ${box.name} box once the agent settings say it is on`, async () => {
        await pickAndReload(box);
        const { answer } = mountWhileSettingsAreRead(box);
        await sendAndSeeItHeld(box, 'Ask Claude');

        await answer({ [CLAUDE_KEY]: true });

        await expect.poll(() => asked).toEqual([{ source: 'registry', id: 'claude-acp' }]);
        await expect.element(sending()).not.toHaveTextContent('Sending');
        await expect.element(inputOf(box)).toHaveTextContent('');
      });

      test(`leaves the words in the ${box.name} box and opens the picker once the agent settings say it is off`, async () => {
        await pickAndReload(box);
        const { answer } = mountWhileSettingsAreRead(box);
        await sendAndSeeItHeld(box, 'Ask Claude');

        await answer({ [CLAUDE_KEY]: false });

        await expect.element(sendOf(box)).toHaveAccessibleName('Choose agent');
        await expect.element(page.getByRole('menu')).toBeVisible();
        await expect.element(sending()).not.toHaveTextContent('Sending');
        await expect.element(inputOf(box)).toHaveTextContent(PROMPT);
        expect(asked).toEqual([]);
      });

      test(`gives a prompt held in the ${box.name} box to the agent picked meanwhile, once`, async () => {
        await pickAndReload(box);
        const { answer, launches } = mountWhileSettingsAreRead(box);
        await sendAndSeeItHeld(box, 'Ask Claude');

        await pick(box, 'Codex CLI');
        await expect.poll(() => launches).toMatchObject([{ cli: 'codex' }]);
        await answer({ [CLAUDE_KEY]: true });

        await expect.element(sending()).not.toHaveTextContent('Sending');
        await expect.element(inputOf(box)).toHaveTextContent('');
        expect(asked).toEqual([]);
        expect(launches).toHaveLength(1);
      });

      test(`does not send a prompt held in the ${box.name} box once its words are changed`, async () => {
        await pickAndReload(box);
        const { answer } = mountWhileSettingsAreRead(box);
        await sendAndSeeItHeld(box, 'Ask Claude');

        await userEvent.keyboard('{End} today');
        await expect.element(sending()).not.toHaveTextContent('Sending');
        await answer({ [CLAUDE_KEY]: true });

        await expect.element(inputOf(box)).toHaveTextContent(`${PROMPT} today`);
        await expect.element(sendOf(box)).toHaveAccessibleName('Ask Claude');
        expect(asked).toEqual([]);
      });

      test(`stays named in the ${box.name} box when it is an app turned on by hand and only its check has answered`, async () => {
        saveStickyAgent('cursor');
        mountLocalComposer(box.composer);
        await write(box, PROMPT);
        await pick(box, 'Cursor Desktop');
        makeDefault(CODEX);
        reload();
        queryClient.clear();
        Object.assign(window.okDesktop ?? {}, {
          shell: { detectProtocol: async () => ({ installed: false }) },
        });
        const { answer } = mountWhileSettingsAreRead(box);
        await expect
          .poll(() => queryClient.getQueryData([DEVICE_ROOT, 'installed-apps']))
          .toBeDefined();
        await boxesHearAnswers();
        await expect.element(sendOf(box)).toHaveAccessibleName('Open Cursor Desktop');

        await answer({ 'desktop:cursor': true });
        await expect.element(sendOf(box)).toHaveAccessibleName('Open Cursor Desktop');
      });

      for (const { installed, outcome } of [
        { installed: true, outcome: 'gets the prompt' },
        { installed: false, outcome: 'opens the picker' },
      ])
        test(`${outcome} from the ${box.name} box once the terminal agents are listed: installed ${installed}`, async () => {
          saveStickyAgent(terminalCliId('claude'));
          const listed = Promise.withResolvers<Partial<Record<TerminalCli, boolean>>>();
          const started: string[] = [];
          onTestFinished(
            subscribeToTerminalLaunchRequests((request) => {
              if (request.kind !== 'cli') return;
              started.push(request.cli);
              request.receipt?.settle(true);
            }),
          );
          mountLocalComposer(box.composer);
          await write(box, PROMPT);
          await pick(box, 'Claude CLI');
          makeDefault(CODEX);
          reload();
          Object.assign(window.okDesktop ?? {}, {
            config: { mcpLauncher: 'cloud', ptyAvailable: true },
            terminal: { cliInstalledMap: () => listed.promise },
          });
          mountComposer(
            <DesktopTerminalLaunchProvider bridge={window.okDesktop ?? null}>
              {box.composer}
            </DesktopTerminalLaunchProvider>,
            null,
          );
          await sendAndSeeItHeld(box, 'Ask Claude CLI');
          expect(started).toEqual([]);

          await act(async () => listed.resolve({ claude: installed, codex: true }));

          if (installed) await expect.poll(() => started).toEqual(['claude']);
          else {
            await expect.element(sendOf(box)).toHaveAccessibleName('Choose agent');
            await expect.element(page.getByRole('menu')).toBeVisible();
            expect(started).toEqual([]);
          }
          await expect.element(inputOf(box)).toHaveTextContent(installed ? '' : PROMPT);
          expect(asked).toEqual([]);
        });
    }

    const quoteOtherText = () =>
      act(() =>
        publishSelectionContext('field-notes', 'wysiwyg', {
          surface: 'wysiwyg',
          documentPath: 'field-notes',
          markdown: 'the second trip',
          charLen: 15,
          lineCount: 1,
        }),
      );
    test.each([
      { first: 'Ask AI is collapsed', shown: { dismissed: true }, quote: () => {} },
      { first: 'another page is opened', shown: { documentPath: 'trip-plan' }, quote: () => {} },
      { first: 'other text is quoted', shown: {}, quote: quoteOtherText },
    ])(
      'is not sent when $first first, and keeps its words and its agent',
      async ({ shown, quote }) => {
        await pickAndReload(barBox);
        const { device, answer } = settingsStillRead();
        enterLocalFixture();
        const bar = (shown: { dismissed?: boolean; documentPath?: string }) => (
          <PageListProvider enabled={false}>
            <ExternalHandoffGateProvider>
              <device.Wrapper>
                <BottomComposer documentPath="field-notes" surface="wysiwyg" {...shown} />
              </device.Wrapper>
            </ExternalHandoffGateProvider>
          </PageListProvider>
        );
        const view = renderWithI18n(bar({}));
        await sendAndSeeItHeld(barBox, 'Ask Claude');

        view.rerender(bar(shown));
        quote();
        await answer({ [CLAUDE_KEY]: true });
        view.rerender(bar({}));

        await expect.element(inputOf(barBox)).toHaveTextContent(PROMPT);
        await expect.element(sendOf(barBox)).toHaveAccessibleName('Ask Claude');
        expect(asked).toEqual([]);
      },
    );

    test.each([
      { answer: 'is there', listed: { claude: true, codex: true }, sent: ['claude'] },
      { answer: 'gave no answer', listed: { codex: true }, sent: ['claude'] },
      { answer: 'is not there', listed: { claude: false, codex: true }, sent: [] },
    ])(
      'is still named on Home while the terminal agents are listed: it $answer',
      async ({ listed: answer, sent }) => {
        confirmClisOnThisComputer({ claude: true, codex: true });
        const home = <HomeComposer brains={[]} onOpen={() => {}} />;
        mountWithTerminals(home);
        await write(newTabBox, PROMPT);
        await pick(newTabBox, 'Claude CLI');
        makeDefault(CODEX);

        reload();
        queryClient.clear();
        const listed = Promise.withResolvers<Partial<Record<TerminalCli, boolean>>>();
        Object.assign(window.okDesktop ?? {}, {
          terminal: { cliInstalledMap: () => listed.promise },
        });
        const launches = mountWithTerminals(home);
        await sendAndSeeItHeld(newTabBox, 'Ask Claude CLI');
        expect(launches).toEqual([]);

        await act(async () => listed.resolve(answer));
        await expect.element(sending()).not.toHaveTextContent('Sending');
        await expect.poll(() => launches.map(({ cli }) => cli)).toEqual(sent);
        await expect
          .element(sendOf(newTabBox))
          .toHaveAccessibleName(sent.length > 0 ? 'Ask Codex' : 'Choose agent');
        expect(asked).toEqual([]);
      },
    );
  });

  test('on Home stays with it through a reload and goes with it into the chosen brain, whatever the default becomes', async () => {
    confirmClisOnThisComputer({ claude: true, codex: true });
    const brain = { id: 'fixture', name: 'field-notes', path: BRAIN_DIR, acceptsTerminalCli: true };
    const home = <HomeComposer brains={[brain]} onOpen={() => {}} />;
    mountWithTerminals(home);
    await write(newTabBox, PROMPT);
    await pick(newTabBox, 'Claude CLI');
    makeDefault(CODEX);

    reload();
    mountWithTerminals(home);
    await expect.element(inputOf(newTabBox)).toHaveTextContent(PROMPT);
    await expect.element(sendOf(newTabBox)).toHaveAccessibleName('Ask Claude CLI');
    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: brain.name }).click();
    await sendOf(newTabBox).click();

    await expect
      .poll(() => peekHomeAsk(BRAIN_DIR))
      .toMatchObject({ prompt: PROMPT, agent: terminalCliId('claude') });
    await expect.element(sendOf(newTabBox)).toHaveAccessibleName('Ask Codex');
  });

  test('gets the prompt that Home sends into a brain, whatever the default is there', async () => {
    makeDefault(CODEX);
    mountLocalComposer(newTabBox.composer);
    arriveFromHome(PROMPT, threadAgentId(CLAUDE), CLAUDE.name);

    await expect.poll(() => asked).toEqual([{ source: 'registry', id: 'claude-acp' }]);
  });

  test('stays named with its words while a prompt from Home waits for its own agent to be checked', async () => {
    mountLocalComposer(newTabBox.composer);
    await write(newTabBox, PROMPT);
    await pick(newTabBox, 'Claude');
    makeDefault(CODEX);
    reload();
    const listed = Promise.withResolvers<Partial<Record<TerminalCli, boolean>>>();
    Object.assign(window.okDesktop ?? {}, {
      config: { mcpLauncher: 'cloud', ptyAvailable: true },
      terminal: { cliInstalledMap: () => listed.promise },
    });
    mountLocalComposer(newTabBox.composer);
    arriveFromHome('List the open questions', terminalCliId('codex'), 'Codex CLI');
    await expect.element(page.getByText(/^Checking that Codex CLI is on this/)).toBeVisible();

    await expect.element(inputOf(newTabBox)).toHaveTextContent(PROMPT);
    expect(sendOf(newTabBox).element()).toHaveAccessibleName('Ask Claude');
    await act(async () => listed.resolve({ claude: true, codex: true }));
  });

  test('is still there after a prompt from Home was sent to its own agent from the same box', async () => {
    mountLocalComposer(newTabBox.composer);
    await write(newTabBox, PROMPT);
    await pick(newTabBox, 'Claude');
    makeDefault(CODEX);
    arriveFromHome('List the open questions', threadAgentId(CODEX), CODEX.name);

    await expect.poll(() => asked).toEqual([{ source: 'registry', id: 'codex-acp' }]);
    await expect.element(inputOf(newTabBox)).toHaveTextContent(PROMPT);
    await expect.element(sendOf(newTabBox)).toHaveAccessibleName('Ask Claude');
  });

  test.each([
    { saved: 'there', agent: threadAgentId(CLAUDE), named: 'Ask Claude' },
    { saved: 'gone', agent: terminalCliId('pi'), named: 'Choose agent' },
  ])(
    'has no say in a prompt from Home that the brain refuses, and is not replaced by the agent picked for that one: it is $saved',
    async ({ agent, named }) => {
      makeDefault(CODEX);
      enterLocalFixture();
      saveDraftFor(agent);
      const launches = mountWithTerminals(newTabBox.composer);
      await expect.element(sendOf(newTabBox)).toHaveAccessibleName(named);
      arriveFromHome('List the open questions', 'in-app-thread:registry:retired-acp', 'Retired');

      await expect
        .element(page.getByRole('alert'))
        .toHaveTextContent(
          "Not sent: Retired isn't available in this brain, which would use Codex. Choose an agent, then send.",
        );
      expect(sendOf(newTabBox).element()).toHaveAccessibleName('Ask Codex');

      await pick(newTabBox, 'Claude CLI');
      await sendOf(newTabBox).click();
      await expect.poll(() => launches).toMatchObject([{ cli: 'claude' }]);
      await expect.element(inputOf(newTabBox)).toHaveTextContent(PROMPT);
      await expect.element(sendOf(newTabBox)).toHaveAccessibleName(named);
      expect(asked).toEqual([]);
    },
  );

  test('has no say in the migration prompt, and is not replaced by the agent picked for that one', async () => {
    makeDefault(CODEX);
    enterLocalFixture();
    saveDraftFor(threadAgentId(CLAUDE));
    mountWithTerminals(
      <CreatePromptComposer
        scenario="home"
        seedText="Move my notes over"
        onTransientDraftSent={() => {}}
      />,
    );
    await expect.element(sendOf(newTabBox)).toHaveAccessibleName('Ask Codex');
    await pick(newTabBox, 'Codex CLI');
    await expect.element(sendOf(newTabBox)).toHaveAccessibleName('Ask Codex CLI');

    cleanup();
    mountWithTerminals(newTabBox.composer);
    await expect.element(inputOf(newTabBox)).toHaveTextContent(PROMPT);
    await expect.element(sendOf(newTabBox)).toHaveAccessibleName('Ask Claude');
  });

  test.each([
    { meanwhile: 'one is picked by hand', picked: 'Codex CLI', named: 'Ask Codex CLI' },
    { meanwhile: 'none is picked', picked: null, named: 'Ask Claude CLI' },
  ])(
    'stays with the saved prompt above words that replaced one from Home during its send, unless another is picked by hand: $meanwhile',
    async ({ picked, named }) => {
      const started = Promise.withResolvers<boolean>();
      chatStarts = started.promise;
      makeDefault(CODEX);
      enterLocalFixture();
      saveDraftFor(terminalCliId('claude'));
      mountWithTerminals(newTabBox.composer);
      arriveFromHome('List the open questions', threadAgentId(CLAUDE), CLAUDE.name);
      await expect.poll(() => asked).toEqual([{ source: 'registry', id: 'claude-acp' }]);

      await inputOf(newTabBox).click();
      await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Draft the agenda');
      if (picked !== null) await pick(newTabBox, picked);
      makeDefault(CODEX);
      await act(async () => started.resolve(true));

      const lines = () =>
        [...inputOf(newTabBox).element().querySelectorAll('p')].map((line) => line.textContent);
      const both = [PROMPT, 'Draft the agenda'];
      await expect.poll(lines).toEqual(both);
      await expect.element(sendOf(newTabBox)).toHaveAccessibleName(named);
      reload();
      mountWithTerminals(newTabBox.composer);
      await expect.poll(lines).toEqual(both);
      await expect.element(sendOf(newTabBox)).toHaveAccessibleName(named);
    },
  );
});

test('new-page composer keeps a pending Home prompt for retry with its agent when the default switches to a CLI, and sends it once to the agent picked by hand', async ({
  onTestFinished,
}) => {
  const launches = mountLocalComposer(<CreatePromptComposer scenario="new-project" />);
  const threadLaunches: AgentThreadLaunchDetail[] = [];
  onTestFinished(subscribeToAgentThreadLaunchRequests((request) => threadLaunches.push(request)));
  const agent = { source: 'registry', id: 'codex-acp', name: 'Codex' } as const;
  const agentId = threadAgentId(agent);
  await act(async () => {
    registerAgent(agent);
    saveStickyAgent(agentId);
    expect(
      rememberHomeAsk({
        brainPath: window.location.pathname,
        prompt: PROMPT,
        agent: agentId,
        agentName: agent.name,
      }),
    ).toBe(true);
    queueHomeArrival();
  });

  const draft = page.getByRole('textbox', { name: 'Ask an agent' });
  const send = page.getByTestId('create-with-agent');
  await expect.element(draft).toHaveTextContent(PROMPT);
  await expect.element(send).toHaveAttribute('aria-busy', 'true');
  expect(threadLaunches).toMatchObject([
    { agent: { source: agent.source, id: agent.id }, prompt: PROMPT },
  ]);

  await changeSharedPick(terminalCliId('codex'));
  await expect.element(send).toHaveAccessibleName('Ask Codex');
  await draft.click();
  await expect.element(draft).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  const settle = threadLaunches[0]?.onSettled;
  if (settle === undefined)
    throw new Error('the Home thread request carried no settlement callback');
  await act(async () => settle(false));

  expect(launches).toEqual([]);
  await expect.element(draft).toHaveTextContent(PROMPT);
  expect(peekHomeAsk()?.prompt).toBe(PROMPT);
  await expect.element(send).toBeEnabled();
  await expect.element(send).toHaveAccessibleName('Ask Codex');
  await send.click();
  await expect.poll(() => threadLaunches.length).toBe(2);
  expect(threadLaunches[1]).toMatchObject({
    agent: { source: agent.source, id: agent.id },
    prompt: PROMPT,
  });
  await act(async () => threadLaunches[1]?.onSettled?.(false));
  expect(launches).toEqual([]);
  expect(peekHomeAsk()?.prompt).toBe(PROMPT);

  await page.getByTestId('create-with-agent-menu').click();
  await page.getByRole('menuitem', { name: 'Codex CLI', exact: true }).click();
  await expect.element(send).toHaveAccessibleName('Ask Codex CLI');
  await send.click();
  await expect.poll(() => launches.length).toBe(1);
  expect(launches).toEqual([
    { cli: 'codex', input: expect.objectContaining({ createDescription: PROMPT }) },
  ]);
  expect(threadLaunches).toHaveLength(2);
  expect(peekHomeAsk()).toBeNull();
});

test('document composer follows an in-app agent picked elsewhere while its draft is open', async ({
  onTestFinished,
}) => {
  saveStickyAgent(terminalCliId('claude'));
  const cliLaunches = mountLocalComposer(
    <BottomComposer documentPath="field-notes" surface="wysiwyg" />,
  );
  const threadLaunches: AgentThreadLaunchDetail[] = [];
  onTestFinished(
    subscribeToAgentThreadLaunchRequests((request) => {
      threadLaunches.push(request);
      request.onSettled?.(true);
    }),
  );
  const send = page.getByTestId('ask-ai-send');
  const draft = page.getByRole('textbox', { name: 'Ask AI' });
  await expect.element(send).toHaveAccessibleName('Ask Claude CLI');
  await draft.fill(PROMPT);
  await expect.element(send).toBeEnabled();

  const agent = { source: 'registry', id: 'codex-acp', name: 'Codex' } as const;
  await act(async () => {
    registerAgent(agent);
    saveStickyAgent(threadAgentId(agent));
  });
  expect(loadStickyAgent()).toBe('in-app-thread:registry:codex-acp');

  await expect.element(draft).toHaveTextContent(PROMPT);
  expect.soft(send.element()).toHaveAccessibleName('Ask Codex');
  await draft.click();
  await expect.element(draft).toHaveFocus();
  await userEvent.keyboard('{Enter}');

  await expect.poll(() => cliLaunches.length + threadLaunches.length).toBe(1);
  expect({ cliLaunches, threadLaunches }).toMatchObject({
    cliLaunches: [],
    threadLaunches: [
      {
        agent: { source: 'registry', id: 'codex-acp' },
        prompt: expect.stringContaining(PROMPT),
      },
    ],
  });
});

test('Home composer follows the shared agent picked in another window and carries it into the chosen brain', async () => {
  saveStickyAgent(terminalCliId('claude'));
  confirmClisOnThisComputer({ claude: true, codex: true });
  const brain = { id: 'fixture', name: 'field-notes', path: BRAIN_DIR, acceptsTerminalCli: true };
  const opened: HomeComposerBrain[] = [];
  const launches = mountWithTerminals(
    <HomeComposer brains={[brain]} onOpen={(value) => opened.push(value)} />,
  );
  const send = page.getByTestId('create-with-agent');
  const draft = page.getByRole('textbox', { name: 'Ask an agent' });
  await page.getByRole('button', { name: 'Choose a brain' }).click();
  await page.getByRole('menuitemradio', { name: brain.name }).click();
  await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
  await expect.element(send).toHaveAccessibleName('Ask Claude CLI');
  await draft.fill(PROMPT);
  await expect.element(send).toBeEnabled();

  await changeSharedPickInAnotherWindow(terminalCliId('codex'));

  await expect.element(draft).toHaveTextContent(PROMPT);
  expect.soft(send.element()).toHaveAccessibleName('Ask Codex CLI');
  await draft.click();
  await expect.element(draft).toHaveFocus();
  await userEvent.keyboard('{Enter}');

  await expect.poll(() => opened).toEqual([brain]);
  expect(peekHomeAsk(BRAIN_DIR)).toMatchObject({
    brainPath: BRAIN_DIR,
    prompt: PROMPT,
    agent: terminalCliId('codex'),
    agentName: 'Codex CLI',
  });
  expect(launches).toEqual([]);
});
