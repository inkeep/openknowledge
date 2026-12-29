import type {
  ChatAttachmentResult,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { TerminalCli } from '@inkeep/openknowledge-core/handoff';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render } from '@testing-library/react';
import type { ComponentProps } from 'react';
import {
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  type MockInstance,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  localBrain,
  renderThisMacHome,
  thisMacHomeInputs,
} from '@/cloud-web/this-mac-home.test-helper';
import {
  __resetComposerDraftForTests,
  getComposerDraft,
  sentComposerDraft,
  setComposerDraftAgent,
  setComposerDraftDoc,
} from '@/components/composer-draft-store';
import { CreatePromptComposer } from '@/components/empty-state/CreatePromptComposer';
import { HelpPopover } from '@/components/HelpPopover';
import { ExternalHandoffGateProvider } from '@/components/handoff/ExternalHandoffGate';
import { TerminalLaunchProvider } from '@/components/handoff/TerminalLaunchContext';
import {
  subscribeToTerminalLaunchRequests,
  type TerminalLaunchRequest,
} from '@/components/handoff/terminal-launch-events';
import {
  type AgentThreadLaunchDetail,
  subscribeToAgentThreadLaunchRequests,
} from '@/components/handoff/thread-launch-events';
import { HomeComposer, type HomeComposerBrain } from '@/components/home/composer/HomeComposer';
import { SettingsPageOpenerContext } from '@/components/settings/settings-page-opener';
import { BaseToaster } from '@/components/ui/base-toast';
import { DROP_TEST_FILE_NAME, makeImageFile } from '@/editor/composer-drop.test-helper';
import { composerDocOf } from '@/editor/composer-mention/composer-doc';
import { recheckInstalledClis } from '@/hooks/use-installed-clis.test-helper';
import { createChatLaunches } from '@/lib/acp/chat-launch';
import { inAppEnabledKey } from '@/lib/acp/enabled-agents';
import { MAX_EMBEDDED_FILE_BYTES } from '@/lib/acp/image-attachment';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { peekHomeAsk, queueHomeArrival, rememberHomeAsk } from '@/lib/home-ask';
import { clearSavedOnboardingWhileShown } from '@/lib/onboarding-card-store.test-helper';
import { saveStickyAgent, terminalCliId, threadAgentId } from '@/lib/unified-agent-store';
import { DEVICE_SETTINGS_KEY } from '@/settings/root/device-settings';
import { createDeviceSettingsFixture } from '@/settings/root/device-settings-fixture.test-helper';
import { failedDeviceSettingsReadResponse } from '@/settings/root/device-settings-response.test-helper';

vi.mock('@/lib/acp/agent-choices-wait', () => ({ AGENT_CHOICES_WAIT_MS: 60_000 }));

const MIGRATION_PROMPT =
  "Help me migrate from my earlier OpenKnowledge. Read the whole upgrade guide, which is Markdown: https://openknowledge.com/docs/migrate/v0-to-v1.md Run the migration with the `openknowledge-cloud` command, not an OpenKnowledge MCP server. Do every step you can yourself. Ask me only to approve your plan, to sign in, to run a step only the app can do, or before deleting, uploading or overwriting anything the plan didn't cover.";

const BRAINS: readonly HomeComposerBrain[] = [
  { id: 'alpha', name: 'field-notes', path: '/acme/field-notes/' },
  { id: 'beta', name: 'launch-plan', path: '/acme/launch-plan/' },
];

const DEVICE_BRAIN = {
  host: 'device',
  brainId:
    parseDeviceBrainId('brn_01jcx3r7m8e9fq2v5w6yz0abce') ?? expect.unreachable('the id parses'),
} as const;

let query: QueryClient;
let launches: AgentThreadLaunchDetail[];
let stopListening: () => void;

interface DesktopOptions {
  readonly installedApp?: string;
  readonly installedCli?: TerminalCli;
  readonly terminalRuns?: boolean;
  readonly heldStage?: {
    readonly name: string;
    readonly until: Promise<void>;
    readonly returned: () => void;
  };
}

const stagingChannel = (
  heldStage: DesktopOptions['heldStage'],
): NonNullable<OkDesktopBridge['chatAttachments']> => ({
  dispatch: async (request): Promise<ChatAttachmentResult> => {
    switch (request.kind) {
      case 'create':
        return { ok: true, kind: 'create', draftId: 'home-draft', directory: '/staged/home-draft' };
      case 'stage':
        if (request.name === heldStage?.name) {
          await heldStage.until;
          heldStage.returned();
        }
        return {
          ok: true,
          kind: 'stage',
          path: `/staged/home-draft/${request.name}`,
          sizeBytes: request.bytes.byteLength,
          reused: false,
        };
      case 'stage-path':
        return { ok: false, reason: 'invalid-request' };
      case 'associate':
        return { ok: true, kind: 'associate', directory: '/staged/home-draft' };
      default:
        return { ok: true, kind: request.kind };
    }
  },
});

function installDesktop({
  installedApp,
  installedCli,
  terminalRuns = installedCli !== undefined,
  heldStage,
}: DesktopOptions = {}) {
  window.okDesktop = {
    platform: 'darwin',
    windowKind: 'main',
    cliCommandName: 'openknowledge-cloud',
    config: { mcpLauncher: 'cloud', ptyAvailable: terminalRuns },
    agents: { endpoint: () => new Promise(() => {}) },
    shell: { detectProtocol: async (scheme: string) => ({ installed: scheme === installedApp }) },
    terminal: { cliInstalledMap: async () => (installedCli ? { [installedCli]: true } : {}) },
    chatAttachments: stagingChannel(heldStage),
    getPathForFile: () => null,
  } as unknown as OkDesktopBridge;
}

function registerCodex() {
  localStorage.setItem(
    'ok-acp-registered-agents-v1',
    JSON.stringify({
      agents: [{ source: 'registry', id: 'codex-acp', name: 'Codex' }],
      defaultKey: 'registry:codex-acp',
    }),
  );
  reloadRegisteredAgentsFromStorage();
}

function installDesktopWithCodex(options: DesktopOptions = {}) {
  installDesktop(options);
  registerCodex();
}

function installDesktopWithMigrationOffer(options: DesktopOptions = {}) {
  installDesktopWithCodex(options);
  Object.assign(window.okDesktop ?? {}, {
    config: { ...window.okDesktop?.config, homeDirectory: '/Users/ana' },
    state: { query: async () => ({}) },
    fs: { folderState: async () => 'exists-nonempty' },
  });
}

function renderComposer(
  brains: readonly HomeComposerBrain[],
  onOpen: (brain: HomeComposerBrain) => void,
  seedText?: string,
) {
  const tree = (seed: string | undefined) => (
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={query}>
        <SettingsPageOpenerContext value={async () => {}}>
          <HomeComposer brains={brains} onOpen={onOpen} seedText={seed} />
          <BaseToaster />
        </SettingsPageOpenerContext>
      </QueryClientProvider>
    </I18nProvider>
  );
  const { rerender } = render(tree(seedText));
  return (seed: string | undefined) => rerender(tree(seed));
}

const askBox = () => page.getByRole('textbox', { name: 'Ask an agent' });

const markdownFile = (name: string) => new File([`# ${name}`], name, { type: 'text/markdown' });

const attached = (name: string) =>
  page.getByRole('button', { name: `Remove ${name}`, exact: true });

async function dropOnAskBox(...files: readonly File[]) {
  const dataTransfer = new DataTransfer();
  for (const file of files) dataTransfer.items.add(file);
  const box = askBox().element();
  act(() => {
    for (const type of ['dragenter', 'dragover', 'drop'])
      box.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
  });
  for (const file of files) await expect.element(attached(file.name)).toBeVisible();
}

async function chooseBrain(from: string, to: string) {
  await page.getByRole('button', { name: from }).click();
  await page.getByRole('menuitemradio', { name: to }).click();
}

function askCarriedToLaunchPlan() {
  const ask = peekHomeAsk('/acme/launch-plan/');
  if (ask === null) return null;
  const { prompt, fileCount, fileNames, files } = ask;
  return { prompt, fileCount, fileNames, files: files.map(({ name }) => name) };
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  __resetComposerDraftForTests();
  reloadRegisteredAgentsFromStorage();
  i18n.load('en', {});
  i18n.activate('en');
  query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  launches = [];
  stopListening = subscribeToAgentThreadLaunchRequests((detail) => {
    launches.push(detail);
    detail.onSettled?.(true);
  });
});

afterEach(() => {
  stopListening();
  vi.restoreAllMocks();
  cleanup();
  queryClient.clear();
  query.clear();
  delete window.okDesktop;
  localStorage.clear();
  sessionStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

describe('Home composer', () => {
  async function openHomeWhileSettingsLoad() {
    installDesktop();
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude' });
    registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
    const device = createDeviceSettingsFixture(queryClient);
    await device.settings.update({
      set: { 'agents.inMenus': { [inAppEnabledKey('registry', 'codex-acp')]: false } },
    });
    const saved = await device.settings.get(undefined);
    const read = Promise.withResolvers<typeof saved | Response>();
    device.endpoint.answerLocal('device.settings.get', () => read.promise);
    const onOpen = vi.fn<(brain: HomeComposerBrain) => void>();
    render(
      <I18nProvider i18n={i18n}>
        <device.Wrapper>
          <HomeComposer brains={BRAINS} onOpen={onOpen} />
        </device.Wrapper>
      </I18nProvider>,
    );
    return {
      onOpen,
      settingsCome: () => read.resolve(saved),
      settingsFail: () => read.resolve(failedDeviceSettingsReadResponse()),
    };
  }

  const sendButton = () => page.getByTestId('create-with-agent');

  test.each([
    { settings: 'come', sentTo: 'Claude' },
    { settings: 'cannot be read', sentTo: 'Codex' },
  ])(
    'holds a sent prompt until the settings $settings, then carries it for $sentTo',
    async ({ settings, sentTo }) => {
      const { onOpen, settingsCome, settingsFail } = await openHomeWhileSettingsLoad();
      await chooseBrain('Choose a brain', 'launch-plan');
      await askBox().fill('Draft the launch post');
      await userEvent.keyboard('{Enter}');
      await expect.element(sendButton()).toHaveAccessibleName('Ask an agent');
      expect(onOpen).not.toHaveBeenCalled();
      if (settings === 'come') settingsCome();
      else settingsFail();

      await expect.poll(() => onOpen.mock.calls.length).toBe(1);
      expect(peekHomeAsk('/acme/launch-plan/')).toMatchObject({
        prompt: 'Draft the launch post',
        agentName: sentTo,
      });
      await expect.element(askBox()).toHaveTextContent('');
    },
  );

  test.each([
    { pressed: 'in an empty box', before: '' },
    { pressed: 'before more words are typed', before: 'Draft the ' },
  ])(
    'Enter $pressed while the settings load sends nothing half-typed, and Send works again',
    async ({ before }) => {
      const { onOpen, settingsCome } = await openHomeWhileSettingsLoad();
      await chooseBrain('Choose a brain', 'launch-plan');
      await askBox().fill(before);
      await askBox().click();
      await userEvent.keyboard('{Enter}');
      await userEvent.keyboard('launch post');
      await expect.element(page.getByTestId('composer-submission-status')).toHaveTextContent('');
      settingsCome();

      await expect.element(sendButton()).toHaveAccessibleName('Ask Claude');
      expect(onOpen).not.toHaveBeenCalled();
      await expect.element(askBox()).toHaveTextContent(`${before}launch post`);

      await userEvent.keyboard('{Enter}');
      await expect.poll(() => onOpen.mock.calls.length).toBe(1);
      expect(peekHomeAsk('/acme/launch-plan/')).toMatchObject({ prompt: `${before}launch post` });
    },
  );

  test('a chat sent from Home with no brain chosen waits for the settings only where it starts', async () => {
    const { onOpen } = await openHomeWhileSettingsLoad();
    await askBox().fill('Sort my downloads');
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => launches.length).toBe(1);
    expect(launches[0]).toMatchObject({ agent: null, prompt: 'Sort my downloads' });
    expect(onOpen).not.toHaveBeenCalled();
  });

  async function sendBeforeAgentChoicesAreRead({
    installedCli,
    write = () => askBox().fill('Sort my downloads'),
  }: DesktopOptions & { write?: () => Promise<void> } = {}) {
    installDesktop({ installedCli });
    registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
    const device = createDeviceSettingsFixture(queryClient);
    const savedWithCodex = async (on: boolean) => {
      const codex = inAppEnabledKey('registry', 'codex-acp');
      await device.settings.update({ set: { 'agents.inMenus': { [codex]: on } } });
      return device.settings.get(undefined);
    };
    const turnedOn = await savedWithCodex(true);
    const turnedOff = await savedWithCodex(false);
    const read = Promise.withResolvers<typeof turnedOff>();
    device.endpoint.answerLocal('device.settings.get', () => read.promise);
    const terminalSends: string[] = [];
    const terminal: ComponentProps<typeof TerminalLaunchProvider>['value'] = {
      installedClis: { claude: true },
      launchInTerminal: (_input, cli, onSettled) => {
        terminalSends.push(cli);
        onSettled?.(true);
      },
    };
    const openHome = () =>
      render(
        <I18nProvider i18n={i18n}>
          <device.Wrapper>
            <TerminalLaunchProvider value={installedCli === undefined ? null : terminal}>
              <HomeComposer brains={[]} onOpen={() => {}} />
            </TerminalLaunchProvider>
          </device.Wrapper>
        </I18nProvider>,
      );
    const started: (() => void)[] = [];
    const prompts: unknown[] = [];
    const openAgentSettings = vi.fn();
    const agentsPanel = createChatLaunches();
    const stopServing = agentsPanel.serve({
      launch: ({ prompt }, onSettled) => {
        prompts.push(prompt);
        started.push(() => onSettled('started'));
      },
      openAgentSettings,
    });
    onTestFinished(stopServing);
    stopListening();
    stopListening = subscribeToAgentThreadLaunchRequests((sent) => agentsPanel.request(sent));
    openHome();
    await write();
    await userEvent.keyboard('{Enter}');
    await expect.poll(() => agentsPanel.waiting()?.prompt).toBe('Sort my downloads');
    await expect.element(submission()).toHaveTextContent('Sending');
    read.resolve(turnedOff);
    await expect.poll(() => openAgentSettings.mock.calls.length).toBe(1);
    return {
      openHome,
      prompts,
      started,
      terminalSends,
      turnOnCodex: () => {
        device.endpoint.answerLocal('device.settings.get', () => turnedOn);
        return act(() => queryClient.invalidateQueries({ queryKey: DEVICE_SETTINGS_KEY }));
      },
    };
  }

  const submission = () => page.getByTestId('composer-submission-status');

  test.each([
    { meanwhile: 'nothing else happened', words: 'Sort my downloads', left: '', chats: 1 },
    { meanwhile: 'its text went to a terminal agent', words: null, left: '', chats: 0 },
    { meanwhile: 'its text was changed', words: 'Sort my desk', left: 'Sort my desk', chats: 0 },
    { meanwhile: 'its text was deleted', words: '', left: '', chats: 0 },
  ])(
    'a prompt that led to the agent settings is shown as unsent, and starts $chats chat once an agent is turned on, when $meanwhile',
    async ({ words, left, chats }) => {
      const { openHome, started, terminalSends, turnOnCodex } = await sendBeforeAgentChoicesAreRead(
        { installedCli: 'claude' },
      );
      cleanup();
      openHome();
      await expect.element(askBox()).toHaveTextContent('Sort my downloads');
      await expect.element(submission()).toHaveTextContent('');
      if (words !== null) await askBox().fill(words);
      else {
        await expect.element(page.getByRole('button', { name: 'Ask Claude CLI' })).toBeVisible();
        await askBox().click();
        await userEvent.keyboard('{Enter}');
        await expect.poll(() => terminalSends).toEqual(['claude']);
        await expect.element(askBox()).toHaveTextContent('');
      }

      await turnOnCodex();

      await expect.element(page.getByRole('button', { name: 'Choose agent' })).toBeVisible();
      await page.getByRole('button', { name: 'Choose agent' }).click();
      await expect
        .element(page.getByRole('menuitem', { name: 'Codex', exact: true }))
        .toBeVisible();
      expect(started).toHaveLength(chats);
      await expect.element(submission()).toHaveTextContent(chats === 1 ? 'Sending' : '');
      act(() => started[0]?.());
      await expect.element(askBox()).toHaveTextContent(left);
      await expect.element(submission()).toHaveTextContent('');
    },
  );

  test('a prompt sent with no agent turned on at all stays in its box as unsent, also after Home was left, and goes out from there once one is', async () => {
    const { openHome, started, turnOnCodex } = await sendBeforeAgentChoicesAreRead();
    await expect.element(page.getByText('Turn on an agent to create with AI')).toBeVisible();
    await expect.element(submission()).toHaveTextContent('');
    await expect.element(askBox()).toHaveTextContent('Sort my downloads');

    cleanup();
    openHome();
    await expect.element(page.getByText('Turn on an agent to create with AI')).toBeVisible();
    await expect.element(askBox()).toHaveTextContent('Sort my downloads');

    await turnOnCodex();

    await expect.poll(() => started).toHaveLength(1);
    await expect.element(submission()).toHaveTextContent('Sending');
    act(() => started[0]?.());
    await expect.element(askBox()).toHaveTextContent('');
    await expect.element(submission()).toHaveTextContent('');
  });

  test('a draft that waits for no agent gives way to the notice, and is back once an agent is turned on', async () => {
    setComposerDraftDoc(composerDocOf('Sort my downloads'));
    installDesktop();
    renderComposer([], () => {});
    await expect.element(page.getByText('Turn on an agent to create with AI')).toBeVisible();
    expect(askBox().query()).toBeNull();

    act(registerCodex);

    await expect.element(askBox()).toHaveTextContent('Sort my downloads');
  });

  test.each([
    { words: 'Sort my downloads', chats: ['Sort my downloads'], home: 'stayed open' },
    { words: 'Sort my desk', chats: [], home: 'stayed open' },
    { words: 'Sort my downloads', chats: ['Sort my downloads'], home: 'was left' },
  ])(
    'a recovered ask that waited for an agent and reads "$words" once one is turned on starts $chats, when Home $home',
    async ({ words, chats, home }) => {
      rememberHomeAsk({
        brainPath: '/acme/gone/',
        prompt: 'Sort my downloads',
        agent: threadAgentId({ source: 'registry', id: 'codex-acp' }),
        agentName: 'Codex',
      });
      const { openHome, prompts, turnOnCodex } = await sendBeforeAgentChoicesAreRead({
        write: async () => {
          await expect.element(askBox()).toHaveTextContent('Sort my downloads');
          await askBox().click();
        },
      });
      await expect.element(submission()).toHaveTextContent('');
      if (home === 'was left') {
        cleanup();
        openHome();
        await expect.element(page.getByText('Turn on an agent to create with AI')).toBeVisible();
        await expect.element(askBox()).toHaveTextContent('Sort my downloads');
      }
      if (words !== 'Sort my downloads') await askBox().fill(words);

      await turnOnCodex();

      await expect.element(page.getByTestId('create-with-agent')).toHaveAccessibleName('Ask Codex');
      expect(prompts).toEqual(chats);
      await expect.element(askBox()).toHaveTextContent(words);
    },
  );

  test.each([
    { route: 'a chat', sent: 'as it was', keys: '{End}', button: 'Ask Codex' },
    { route: 'a chat', sent: 'after an edit', keys: '{End} by type', button: 'Ask Codex' },
    { route: 'a terminal agent', sent: 'as it was', keys: '{End}', button: 'Ask Claude CLI' },
  ])(
    'a recovered ask sent to $route $sent is let go once it has arrived, though Home was left before',
    async ({ route, keys, button }) => {
      const arrived: (() => void)[] = [];
      stopListening();
      stopListening = subscribeToAgentThreadLaunchRequests((detail) => {
        arrived.push(() => detail.onSettled?.(true));
      });
      installDesktopWithCodex(route === 'a chat' ? {} : { installedCli: 'claude' });
      saveStickyAgent(
        route === 'a chat'
          ? threadAgentId({ source: 'registry', id: 'codex-acp' })
          : terminalCliId('claude'),
      );
      rememberHomeAsk({
        brainPath: '/acme/gone/',
        prompt: 'Sort my downloads',
        agent: threadAgentId({ source: 'registry', id: 'codex-acp' }),
        agentName: 'Codex',
      });
      render(
        <I18nProvider i18n={i18n}>
          <QueryClientProvider client={query}>
            <TerminalLaunchProvider
              value={{
                installedClis: { claude: true },
                launchInTerminal: (_input, _cli, onSettled) => {
                  arrived.push(() => onSettled?.(true));
                },
              }}
            >
              <HomeComposer brains={[]} onOpen={() => {}} />
            </TerminalLaunchProvider>
          </QueryClientProvider>
        </I18nProvider>,
      );
      await expect.element(askBox()).toHaveTextContent('Sort my downloads');
      await expect.element(page.getByRole('button', { name: button })).toBeVisible();
      await askBox().click();
      await userEvent.keyboard(`${keys}{Enter}`);
      await expect.poll(() => arrived.length).toBe(1);
      cleanup();
      expect(peekHomeAsk()).toMatchObject({ prompt: 'Sort my downloads' });

      arrived[0]?.();

      expect(peekHomeAsk()).toBeNull();
    },
  );

  test('with no brains there is no brain picker, and Enter starts a chat on Home', async () => {
    installDesktopWithCodex({ installedApp: 'cursor' });
    saveStickyAgent('cursor');
    const onOpen = vi.fn<(brain: HomeComposerBrain) => void>();
    renderComposer([], onOpen);

    await askBox().fill('Help me migrate');
    await userEvent.keyboard('{Enter}');

    await vi.waitFor(() => expect(launches).toHaveLength(1));
    expect(launches[0]).toMatchObject({
      agent: { source: 'registry', id: 'codex-acp' },
      prompt: 'Help me migrate',
    });
    expect(onOpen).not.toHaveBeenCalled();
    expect(page.getByTestId('home-brain-picker').query()).toBeNull();
  });

  test('in a narrow pane the ask box has room for its wrapped hint and keeps its height with the first letter', async () => {
    installDesktopWithCodex();
    renderComposer(BRAINS, vi.fn());
    page.getByTestId('home-composer').element().style.width = '340px';
    await expect.element(askBox()).toBeVisible();
    const editor = askBox().element();
    const input = editor.parentElement;
    assert.isNotNull(input);
    await document.fonts.ready;
    for (const size of ['100%', '200%']) {
      editor.style.fontSize = size;
      const lineHeight = Number.parseFloat(getComputedStyle(editor).lineHeight);
      const height = editor.clientHeight;
      expect.soft(height, size).toBeGreaterThanOrEqual(Math.floor(2 * lineHeight));
      expect.soft(input.scrollHeight, size).toBe(input.clientHeight);
      await askBox().fill('a');
      expect.soft(editor.clientHeight, size).toBe(height);
      await askBox().clear();
    }
  });

  test('with brains and none chosen, the picker asks for one and Send stays on Home', async () => {
    installDesktopWithCodex();
    const onOpen = vi.fn<(brain: HomeComposerBrain) => void>();
    renderComposer(BRAINS, onOpen);

    await expect.element(page.getByRole('button', { name: 'Choose a brain' })).toBeVisible();
    await askBox().fill('Sort my downloads');
    await page.getByRole('button', { name: 'Ask Codex' }).click();

    await vi.waitFor(() => expect(launches).toHaveLength(1));
    expect(onOpen).not.toHaveBeenCalled();
  });

  test('offers starter prompts for a new brain only while no brain is chosen', async () => {
    installDesktopWithCodex();
    renderComposer(BRAINS, vi.fn());
    act(clearSavedOnboardingWhileShown);
    const wiki = page.getByRole('button', { name: 'Build a wiki' });
    await wiki.click();
    await expect
      .element(askBox())
      .toMatchTextContent(/^Create a new private brain called Flightless birds/);
    await askBox().clear();

    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: 'field-notes' }).click();
    await expect.element(page.getByRole('button', { name: 'Brain: field-notes' })).toBeVisible();
    expect(wiki.query()).toBeNull();

    await page.getByRole('button', { name: 'Brain: field-notes' }).click();
    await page.getByRole('menuitemradio', { name: 'None' }).click();
    await expect.element(wiki).toBeVisible();
  });

  test('a brain picked from the menu is opened with the prompt carried into it', async () => {
    installDesktopWithCodex();
    const onOpen = vi.fn<(brain: HomeComposerBrain) => void>();
    renderComposer(BRAINS, onOpen);

    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: 'launch-plan' }).click();
    await askBox().fill('Draft the launch post');
    await page.getByRole('button', { name: 'Ask Codex' }).click();

    expect(onOpen).toHaveBeenCalledExactlyOnceWith(BRAINS[1]);
    expect(peekHomeAsk('/acme/launch-plan/')).toMatchObject({
      prompt: 'Draft the launch post',
      agentName: 'Codex',
    });
    expect(launches).toHaveLength(0);
  });

  test('with a brain chosen, Home lists no terminal CLI it cannot start, and never asks for a synced folder', async () => {
    installDesktopWithCodex({ installedCli: 'claude' });
    renderComposer(BRAINS, vi.fn<(brain: HomeComposerBrain) => void>());

    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: 'launch-plan' }).click();
    await page.getByRole('button', { name: 'Choose agent' }).click();
    const menu = page.getByRole('menu');
    await expect.element(menu.getByRole('menuitem', { name: 'Configure agents' })).toBeVisible();

    expect(menu.getByRole('menuitem', { name: /Claude CLI/ }).query()).toBeNull();
    expect(menu.getByText(/synced folder/).query()).toBeNull();
  });

  const MAPLE = localBrain('3f2504e0-4f89-41d3-9a0c-0305e82c3301', 'Maple Notebook');
  const agentMenu = () => page.getByRole('menu', { name: 'Choose agent' });
  const codexCli = () => agentMenu().getByRole('menuitem', { name: 'Codex CLI', exact: true });

  async function openThisMacHomeOn(brain: typeof MAPLE) {
    installDesktopWithCodex({ installedCli: 'codex' });
    const inputs = thisMacHomeInputs({ brains: [brain] });
    const { container } = renderThisMacHome(inputs);
    container.style.height = '100vh';
    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: brain.name }).click();
    await expect.element(page.getByRole('button', { name: `Brain: ${brain.name}` })).toBeVisible();
    return inputs;
  }

  async function openAgentMenu() {
    await page.getByRole('button', { name: 'Choose agent' }).click();
    await expect
      .element(agentMenu().getByRole('menuitem', { name: 'Codex', exact: true }))
      .toBeVisible();
  }

  async function recheckOfInstalledClis() {
    const answer = Promise.withResolvers<Partial<Record<TerminalCli, boolean>>>();
    const terminal = window.okDesktop?.terminal;
    if (!terminal) throw new Error('expected the installed desktop fixture');
    const probe = vi.spyOn(terminal, 'cliInstalledMap').mockReturnValue(answer.promise);
    await act(() => recheckInstalledClis());
    expect(probe).toHaveBeenCalled();
    probe.mockClear();
    return async (settle: (answered: typeof answer) => void) => {
      await act(async () => {
        settle(answer);
        await new Promise((drained) => setTimeout(drained, 0));
      });
    };
  }

  test('carries the terminal CLI chosen for a writable folder brain on This computer and the prompt into it, also while its installation is being rechecked', async () => {
    const inputs = await openThisMacHomeOn(MAPLE);
    const prompt = 'Summarize the maple notes.';
    await askBox().fill(prompt);
    await openAgentMenu();
    await expect.element(codexCli()).toHaveLength(1);
    await codexCli().click();
    await expect.element(page.getByRole('button', { name: 'Ask Codex CLI' })).toBeVisible();
    const finishRecheck = await recheckOfInstalledClis();

    await page.getByRole('button', { name: 'Ask Codex CLI' }).click();

    expect(inputs.askIn).toHaveBeenCalledExactlyOnceWith(MAPLE.id);
    expect(peekHomeAsk(`/this-device/${MAPLE.id}/`)).toMatchObject({
      agent: 'terminal-cli:codex',
      prompt,
    });
    await finishRecheck(({ resolve }) => resolve({ codex: true }));
  });

  test('keeps the terminal CLI someone chose when a recheck fails or cannot verify it, and drops it when one finds it is not installed', async () => {
    await openThisMacHomeOn(MAPLE);
    await askBox().fill('Summarize the maple notes.');
    await openAgentMenu();
    await codexCli().click();
    const askCli = page.getByRole('button', { name: 'Ask Codex CLI', exact: true });
    await expect.element(askCli).toBeVisible();
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await (await recheckOfInstalledClis())(({ reject }) => reject(new Error('probe unavailable')));
    await expect.element(askCli).toBeVisible();
    await (await recheckOfInstalledClis())(({ resolve }) => resolve({}));
    await askCli.click();
    expect(peekHomeAsk(`/this-device/${MAPLE.id}/`)?.agent).toBe('terminal-cli:codex');
    await askBox().fill('Summarize the maple notes.');

    await (await recheckOfInstalledClis())(({ resolve }) => resolve({ codex: false }));
    await expect
      .element(page.getByRole('button', { name: 'Ask Codex', exact: true }))
      .toBeVisible();
    expect(askCli.query()).toBeNull();
    await page.getByTestId('create-with-agent').click();
    const ask = peekHomeAsk(`/this-device/${MAPLE.id}/`);
    expect(ask?.prompt).toBe('Summarize the maple notes.');
    expect(ask?.agent).not.toBe('terminal-cli:codex');
  });

  test('stops offering a terminal CLI nobody chose once a recheck cannot verify it', async () => {
    await openThisMacHomeOn(MAPLE);
    await openAgentMenu();
    await expect.element(codexCli()).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect.element(agentMenu()).not.toBeInTheDocument();

    await (await recheckOfInstalledClis())(({ resolve }) => resolve({}));

    await openAgentMenu();
    expect(codexCli().query()).toBeNull();
  });

  test('a listed folder whose availability is not yet known stays selectable but offers no terminal CLI', async () => {
    await openThisMacHomeOn({ ...MAPLE, availability: { kind: 'unchecked' } });
    await openAgentMenu();

    expect(codexCli().query()).toBeNull();
  });

  test('a prompt this window cannot keep for the chosen brain stays in the box, unsent, with the reason', async () => {
    installDesktopWithCodex();
    const onOpen = vi.fn<(brain: HomeComposerBrain) => void>();
    renderComposer(BRAINS, onOpen);
    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: 'launch-plan' }).click();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    });

    await askBox().fill('Draft the launch post');
    await page.getByRole('button', { name: 'Ask Codex' }).click();

    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent(
        'Not sent: this request is too large to carry into the brain. Shorten it, then send.',
      );
    expect(onOpen).not.toHaveBeenCalled();
    expect(launches).toHaveLength(0);
    await expect.element(askBox()).toHaveTextContent('Draft the launch post');
  });

  test('None after a brain was picked sends the chat to Home instead', async () => {
    installDesktopWithCodex();
    const onOpen = vi.fn<(brain: HomeComposerBrain) => void>();
    renderComposer(BRAINS, onOpen);

    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: 'field-notes' }).click();
    await page.getByRole('button', { name: 'Brain: field-notes' }).click();
    await page.getByRole('menuitemradio', { name: 'None' }).click();
    await askBox().fill('What can you do?');
    await userEvent.keyboard('{Enter}');

    await vi.waitFor(() => expect(launches).toHaveLength(1));
    expect(onOpen).not.toHaveBeenCalled();
  });

  test('a send still starting on Home is not also carried into a brain', async () => {
    stopListening();
    stopListening = subscribeToAgentThreadLaunchRequests((detail) => {
      launches.push(detail);
    });
    installDesktopWithCodex();
    const onOpen = vi.fn<(brain: HomeComposerBrain) => void>();
    renderComposer(BRAINS, onOpen);

    await askBox().fill('Sort my downloads');
    await userEvent.keyboard('{Enter}');
    await vi.waitFor(() => expect(launches).toHaveLength(1));
    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: 'launch-plan' }).click();
    await expect.element(askBox()).toHaveTextContent('Sort my downloads');
    await askBox().click();
    await userEvent.keyboard('{Enter}');

    expect(onOpen).not.toHaveBeenCalled();
    expect(peekHomeAsk('/acme/launch-plan/')).toBeNull();
  });

  test('with only an outside app, a brain can still be chosen and the ask carried into it', async () => {
    installDesktop({ installedApp: 'cursor' });
    const onOpen = vi.fn<(brain: HomeComposerBrain) => void>();
    renderComposer(BRAINS, onOpen);

    await expect.element(page.getByTestId('create-no-agents')).toBeVisible();
    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: 'launch-plan' }).click();
    await askBox().fill('Draft the launch post');
    await page.getByRole('button', { name: 'Open Cursor Desktop' }).click();

    expect(onOpen).toHaveBeenCalledExactlyOnceWith(BRAINS[1]);
    expect(peekHomeAsk('/acme/launch-plan/')).toMatchObject({
      prompt: 'Draft the launch post',
      agentName: 'Cursor Desktop',
    });
  });

  test('emptying a recovered ask takes its staged files out at once and drops the ones still staging', async () => {
    const planStage = Promise.withResolvers<void>();
    const planStaged = Promise.withResolvers<void>();
    installDesktopWithCodex({
      heldStage: { name: 'plan.md', until: planStage.promise, returned: planStaged.resolve },
    });
    rememberHomeAsk(
      {
        brainPath: '/acme/launch-plan/',
        prompt: 'Compare the notes and the plan',
        agent: 'registry:codex-acp',
        agentName: 'Codex',
      },
      [
        new File(['# Notes'], 'notes.md', { type: 'text/markdown' }),
        new File(['#'.repeat(MAX_EMBEDDED_FILE_BYTES + 1)], 'plan.md', { type: 'text/markdown' }),
      ],
    );
    renderComposer(BRAINS, vi.fn());
    const status = page.getByTestId('composer-attachment-status');
    const notes = page.getByRole('button', { name: 'Remove notes.md' });
    await expect.element(notes).toBeVisible();
    await expect.element(status).toHaveTextContent('Uploading 1 attachment');

    await askBox().fill('');

    await expect.element(notes).not.toBeInTheDocument();
    await expect.element(status).toBeEmptyDOMElement();
    planStage.resolve();
    await planStaged.promise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(page.getByRole('button', { name: 'Remove plan.md' }).query()).toBeNull();
    await expect.element(status).toBeEmptyDOMElement();
  });

  test('a prefill is in the box, ready to send', async () => {
    installDesktopWithCodex();
    renderComposer([], vi.fn(), 'Help me migrate from my earlier OpenKnowledge');

    await expect
      .element(askBox())
      .toHaveTextContent('Help me migrate from my earlier OpenKnowledge');
    await page.getByRole('button', { name: 'Ask Codex' }).click();

    await vi.waitFor(() => expect(launches).toHaveLength(1));
    expect(launches[0]?.prompt).toBe('Help me migrate from my earlier OpenKnowledge');
  });

  test('a failed chat keeps the migration offer until a replacement prompt is sent successfully', async () => {
    installDesktopWithMigrationOffer();
    stopListening();
    stopListening = subscribeToAgentThreadLaunchRequests((detail) => {
      launches.push(detail);
      detail.onSettled?.(launches.length > 1);
    });
    const home = renderThisMacHome(thisMacHomeInputs());
    home.container.style.height = '100vh';
    const notice = page.getByRole('link', { name: 'Read the upgrade guide' });
    const send = page.getByRole('button', { name: 'Ask Codex' });
    await expect.element(notice).toBeVisible();
    await expect.element(askBox()).toHaveTextContent(MIGRATION_PROMPT);
    await askBox().fill('');
    await askBox().fill('Plan my week');
    await send.click();

    await expect.element(page.getByText(/Message not sent/)).toBeVisible();
    await expect.element(askBox()).toHaveTextContent('Plan my week');
    await expect.element(notice).toBeVisible();
    await send.click();

    await expect.element(askBox()).toHaveTextContent('');
    expect(notice.query()).toBeNull();
    home.update({ brains: [localBrain('3f2504e0-4f89-41d3-9a0c-0305e82c3301', 'Notes')] });
    await expect.element(page.getByRole('button', { name: 'Choose a brain' })).toBeVisible();
    home.update({ brains: [] });
    await expect
      .element(page.getByRole('button', { name: 'Choose a brain' }))
      .not.toBeInTheDocument();
    await expect.element(askBox()).toHaveTextContent('');
    expect(notice.query()).toBeNull();
  });

  test('Help reopens the editable migration prompt after dismissing the offer and adding a brain', async () => {
    installDesktopWithMigrationOffer();
    const land = vi.fn();
    Object.assign(window.okDesktop ?? {}, { landing: { land } });
    vi.spyOn(window, 'fetch').mockResolvedValue(Response.json({ stargazers_count: 1 }));
    const home = renderThisMacHome(thisMacHomeInputs());
    home.container.style.height = '90vh';
    render(
      <I18nProvider i18n={i18n}>
        <QueryClientProvider client={query}>
          <HelpPopover />
        </QueryClientProvider>
      </I18nProvider>,
    );
    await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
    home.update({ brains: [localBrain('3f2504e0-4f89-41d3-9a0c-0305e82c3301', 'Notes')] });
    await askBox().fill('Plan my week');
    await page.getByRole('button', { name: 'Resources' }).click();
    await page.getByRole('button', { name: 'Migrate projects' }).click();
    const arrival = { kind: 'migrate-projects' } as const;
    expect(land).toHaveBeenCalledWith({ kind: 'this-mac-home', arrival });
    home.update({ arrival, dismissArrival: () => home.update({ arrival: null }) });
    const dialog = page.getByRole('dialog', { name: 'Migrate projects' });
    await expect.element(dialog).not.toBeInTheDocument();
    const input = askBox();
    await expect.element(input).toHaveFocus();
    await expect.element(input).toHaveTextContent(MIGRATION_PROMPT);
    expect(page.getByRole('link', { name: 'Read the upgrade guide' }).query()).toBeNull();
    expect(page.getByRole('button', { name: 'Cancel' }).query()).toBeNull();
    await input.fill('Migrate only my meeting notes');
    expect(launches).toHaveLength(0);
    await page.getByRole('button', { name: 'Ask Codex' }).click();
    await vi.waitFor(() =>
      expect(launches.map(({ prompt }) => prompt)).toEqual(['Migrate only my meeting notes']),
    );
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(askBox()).toHaveTextContent('Plan my week');
  });

  test('a migration sent from Resources on a Home with brains ends the offer on empty Homes, and an ordinary chat or a failed send does not', async () => {
    installDesktopWithMigrationOffer();
    stopListening();
    stopListening = subscribeToAgentThreadLaunchRequests((detail) => {
      launches.push(detail);
      detail.onSettled?.(launches.length !== 2);
    });
    const fromResources = {
      brains: [localBrain('3f2504e0-4f89-41d3-9a0c-0305e82c3301', 'Notes')],
      arrival: { kind: 'migrate-projects' } as const,
    };
    const home = renderThisMacHome(
      thisMacHomeInputs({
        brains: fromResources.brains,
        dismissArrival: () => home.update({ arrival: null }),
      }),
    );
    home.container.style.height = '100vh';
    const notice = page.getByRole('link', { name: 'Read the upgrade guide' });
    const send = page.getByRole('button', { name: 'Ask Codex' });
    await askBox().fill('Plan my week');
    await send.click();
    await expect.poll(() => launches).toHaveLength(1);
    home.update({ brains: [] });
    await expect.element(notice).toBeVisible();

    home.update(fromResources);
    await expect.element(askBox()).toHaveTextContent(MIGRATION_PROMPT);
    await send.click();
    await expect.element(page.getByText(/Message not sent/)).toBeVisible();
    home.update({ brains: [], arrival: null });
    await expect.element(notice).toBeVisible();
    await expect.element(askBox()).toHaveTextContent(MIGRATION_PROMPT);

    home.update(fromResources);
    await expect.element(askBox()).toHaveTextContent(MIGRATION_PROMPT);
    await send.click();
    await expect.element(page.getByRole('button', { name: 'Choose a brain' })).toBeVisible();
    expect(launches.map(({ prompt }) => prompt)).toEqual([
      'Plan my week',
      MIGRATION_PROMPT,
      MIGRATION_PROMPT,
    ]);
    home.update({ brains: [] });

    await expect
      .element(page.getByRole('button', { name: 'Choose a brain' }))
      .not.toBeInTheDocument();
    await expect.element(askBox()).toHaveTextContent('');
    expect(notice.query()).toBeNull();
  });

  test('a migration request with no in-app agent waits for an agent to be enabled', async () => {
    installDesktop({ installedCli: 'codex', installedApp: 'cursor' });
    const home = renderThisMacHome(thisMacHomeInputs({ arrival: { kind: 'migrate-projects' } }));
    home.container.style.height = '100vh';
    await expect.element(page.getByText('Turn on an agent to create with AI')).toBeVisible();
    expect(askBox().query()).toBeNull();
    registerCodex();
    await expect.element(askBox()).toHaveTextContent(MIGRATION_PROMPT);
    expect(launches).toHaveLength(0);
  });

  test('a dismissed migration offer takes its untouched prompt out of the box', async () => {
    installDesktopWithCodex();
    const setSeed = renderComposer([], vi.fn(), 'Help me migrate from my earlier OpenKnowledge');
    await expect
      .element(askBox())
      .toHaveTextContent('Help me migrate from my earlier OpenKnowledge');

    setSeed(undefined);

    await expect.element(askBox()).toHaveTextContent('');
  });

  test('an edited migration prompt stays in the box after the offer is dismissed', async () => {
    installDesktopWithCodex();
    const setSeed = renderComposer([], vi.fn(), 'Help me migrate from my earlier OpenKnowledge');
    await expect
      .element(askBox())
      .toHaveTextContent('Help me migrate from my earlier OpenKnowledge');
    await askBox().fill('Migrate only my meeting notes');

    setSeed(undefined);

    await expect.element(askBox()).toHaveTextContent('Migrate only my meeting notes');
  });

  test('an untouched migration prompt is not restored once the first brain appears', async () => {
    installDesktopWithCodex();
    renderComposer([], vi.fn(), 'Help me migrate from my earlier OpenKnowledge');
    await expect
      .element(askBox())
      .toHaveTextContent('Help me migrate from my earlier OpenKnowledge');
    cleanup();

    renderComposer(BRAINS, vi.fn());

    await expect.element(askBox()).toBeVisible();
    await expect.element(askBox()).toHaveTextContent('');
  });

  test('clearing a recovered ask lets it go, so it does not return', async () => {
    installDesktopWithCodex();
    rememberHomeAsk({
      brainPath: '/acme/launch-plan/',
      prompt: 'Draft the launch post',
      agent: 'registry:codex-acp',
      agentName: 'Codex',
    });
    renderComposer(BRAINS, vi.fn());
    await expect.element(askBox()).toHaveTextContent('Draft the launch post');

    await askBox().fill('');

    await vi.waitFor(() => expect(peekHomeAsk()).toBeNull());
  });

  test('a recovered ask sent on Home does not return', async () => {
    installDesktopWithCodex();
    rememberHomeAsk({
      brainPath: '/acme/launch-plan/',
      prompt: 'Draft the launch post',
      agent: 'registry:codex-acp',
      agentName: 'Codex',
    });
    renderComposer([], vi.fn());
    await expect.element(askBox()).toHaveTextContent('Draft the launch post');

    await page.getByRole('button', { name: 'Ask Codex' }).click();

    await vi.waitFor(() => expect(launches).toHaveLength(1));
    expect(peekHomeAsk()).toBeNull();
  });

  test('an ask its brain did not send is back with its files each time Home opens, and goes without a file taken out of it', async () => {
    installDesktopWithCodex();
    const onOpen = vi.fn<(brain: HomeComposerBrain) => void>();
    renderComposer(BRAINS, onOpen);
    await chooseBrain('Choose a brain', 'launch-plan');
    await dropOnAskBox(markdownFile('notes.md'), markdownFile('plan.md'));
    await askBox().fill('Compare the notes and the plan');
    await page.getByRole('button', { name: 'Ask Codex' }).click();
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(BRAINS[1]);
    expect(askCarriedToLaunchPlan()).toEqual({
      prompt: 'Compare the notes and the plan',
      fileCount: 2,
      fileNames: ['notes.md', 'plan.md'],
      files: ['notes.md', 'plan.md'],
    });

    for (const _visit of ['first', 'second']) {
      cleanup();
      renderComposer(BRAINS, onOpen);
      await expect.element(page.getByRole('button', { name: 'Brain: launch-plan' })).toBeVisible();
      await expect.element(askBox()).toHaveTextContent('Compare the notes and the plan');
      await expect.element(attached('notes.md')).toBeVisible();
      await expect.element(attached('plan.md')).toBeVisible();
    }

    await attached('plan.md').click();
    await expect.element(attached('plan.md')).not.toBeInTheDocument();
    cleanup();
    renderComposer(BRAINS, onOpen);
    await expect.element(attached('notes.md')).toBeVisible();
    expect(attached('plan.md').query()).toBeNull();
    await page.getByRole('button', { name: 'Ask Codex' }).click();
    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(askCarriedToLaunchPlan()).toEqual({
      prompt: 'Compare the notes and the plan',
      fileCount: 1,
      fileNames: ['notes.md'],
      files: ['notes.md'],
    });
  });

  async function returnFromBrainStillSending(
    whileThere = async (_sends: readonly AgentThreadLaunchDetail[]) => {},
  ) {
    installDesktopWithCodex();
    const sends: AgentThreadLaunchDetail[] = [];
    stopListening();
    stopListening = subscribeToAgentThreadLaunchRequests((detail) => sends.push(detail));
    const brain = { id: 'gamma', name: 'open-brain', path: window.location.pathname };
    const onOpen = vi.fn<(brain: HomeComposerBrain) => void>();
    renderComposer([brain], onOpen);
    await chooseBrain('Choose a brain', 'open-brain');
    await askBox().fill('Draft the launch post');
    await userEvent.keyboard('{Enter}');
    await expect.poll(() => onOpen.mock.calls.length).toBe(1);
    cleanup();
    enterBrain({ brain: DEVICE_BRAIN, server: 'http://127.0.0.1:4999' });
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    setComposerDraftDoc({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Ask about lunch' }] }],
    });
    setComposerDraftAgent('cursor');
    queueHomeArrival();
    render(
      <I18nProvider i18n={i18n}>
        <QueryClientProvider client={query}>
          <ExternalHandoffGateProvider>
            <CreatePromptComposer scenario="existing-repo" />
          </ExternalHandoffGateProvider>
        </QueryClientProvider>
      </I18nProvider>,
    );
    await expect.poll(() => sends.length).toBe(1);

    await whileThere(sends);
    cleanup();
    switchBrainScope({ brainPath: null });
    renderComposer([brain], onOpen);
    return { sends, onOpen };
  }

  test.each([
    { ending: 'started', started: true, deleted: false, left: '' },
    { ending: 'could not start', started: false, deleted: false, left: 'Draft the launch post' },
    {
      ending: 'failed after it was deleted there',
      started: false,
      deleted: true,
      left: 'Draft the launch post',
    },
  ])(
    'an ask its brain is still sending is shown on Home as being sent, and not sent again; once its chat $ending the box holds "$left"',
    async ({ started, deleted, left }) => {
      const { sends, onOpen } = await returnFromBrainStillSending();
      await expect.element(askBox()).toHaveTextContent('Draft the launch post');
      await askBox().click();
      await userEvent.keyboard('{Enter}');
      expect(onOpen).toHaveBeenCalledTimes(1);
      await expect.element(sendButton()).toHaveAttribute('aria-busy', 'true');
      if (deleted) await askBox().fill('');

      await act(async () => sends[0]?.onSettled?.(started));

      await expect.element(sendButton()).not.toHaveAttribute('aria-busy');
      expect(askBox().element().textContent?.trim()).toBe(left);
      expect(peekHomeAsk()?.prompt ?? '').toBe(deleted ? '' : left);
      expect(getComposerDraft().agent).toBe(
        deleted ? threadAgentId({ source: 'registry', id: 'codex-acp' }) : null,
      );
      expect(sends).toHaveLength(1);
    },
  );

  const askLines = () => [...askBox().element().querySelectorAll('p')].map((p) => p.textContent);

  test.for([
    { typedOnHome: '', changed: 'Draft the launch mail' },
    { typedOnHome: ' today', changed: 'Draft the launch mail today' },
  ])(
    'an ask changed in its brain to "$changed" has the failed original above it on Home, now and on the next visit',
    async ({ typedOnHome, changed }) => {
      const { sends, onOpen } = await returnFromBrainStillSending(() =>
        askBox().fill('Draft the launch mail'),
      );
      await expect.element(askBox()).toHaveTextContent('Draft the launch mail');
      await askBox().click();
      await userEvent.keyboard(`{End}${typedOnHome}`);

      await act(async () => sends[0]?.onSettled?.(false));

      await expect.poll(askLines).toEqual(['Draft the launch post', changed]);
      cleanup();
      renderComposer(BRAINS, onOpen);
      await expect.poll(askLines).toEqual(['Draft the launch post', changed]);
    },
  );

  test.for([
    { original: 'goes out', failsFirst: false },
    { original: 'goes out at a second try', failsFirst: true },
  ])(
    'an ask changed in its brain stays on Home, and only there, when the original $original meanwhile',
    async ({ failsFirst }) => {
      const { sends, onOpen } = await returnFromBrainStillSending(async (tried) => {
        await askBox().fill('Draft the launch mail');
        if (!failsFirst) return;
        await act(async () => tried[0]?.onSettled?.(false));
        act(() => tried[0]?.parking?.retry?.());
      });
      if (failsFirst) {
        await expect.poll(askLines).toEqual(['Draft the launch post', 'Draft the launch mail']);
        await expect.element(sendButton()).toHaveAttribute('aria-busy', 'true');
      }

      await act(async () => sends[0]?.onSettled?.(true));

      await expect.poll(askLines).toEqual(['Draft the launch mail']);
      await expect.element(sendButton()).not.toHaveAttribute('aria-busy');
      cleanup();
      renderComposer(BRAINS, onOpen);
      await expect.poll(askLines).toEqual(['Draft the launch mail']);
      enterBrain({ brain: DEVICE_BRAIN, server: 'http://127.0.0.1:4999' });
      expect(getComposerDraft().doc).toEqual(composerDocOf('Ask about lunch'));
    },
  );

  test.for([
    { migration: 'text that an empty Home offers', opened: false, left: 'Sort my downloads' },
    { migration: 'the person opened', opened: true, left: MIGRATION_PROMPT },
  ])(
    'a prompt that could not be sent meets the migration $migration, and the box holds one of them',
    async ({ opened, left }) => {
      installDesktopWithMigrationOffer();
      const unsent = sentComposerDraft(composerDocOf('Sort my downloads'), {
        words: 'Sort my downloads',
      });
      const home = renderThisMacHome(thisMacHomeInputs());
      home.container.style.height = '100vh';
      if (opened) {
        home.update({ brains: [localBrain('3f2504e0-4f89-41d3-9a0c-0305e82c3301', 'Notes')] });
        await expect.element(page.getByRole('button', { name: 'Choose a brain' })).toBeVisible();
        const arrival = { kind: 'migrate-projects' } as const;
        home.update({ arrival, dismissArrival: () => home.update({ arrival: null }) });
      }
      await expect.element(askBox()).toHaveTextContent(MIGRATION_PROMPT);

      act(() => unsent.failed());

      expect(askBox().element().textContent).toBe(left);
    },
  );

  test('a prompt that could not be sent comes back above a recovered ask that Home shows', async () => {
    installDesktopWithCodex();
    const unsent = sentComposerDraft(composerDocOf('Sort my downloads'), {
      words: 'Sort my downloads',
    });
    rememberHomeAsk({
      brainPath: '/acme/launch-plan/',
      prompt: 'Draft the launch post',
      agent: 'registry:codex-acp',
      agentName: 'Codex',
    });
    renderComposer(BRAINS, vi.fn());
    await expect.element(askBox()).toHaveTextContent('Draft the launch post');

    act(() => unsent.failed());

    await expect.poll(askLines).toEqual(['Sort my downloads', 'Draft the launch post']);
  });

  test('a recovered ask edited on Home keeps its words on the next visit, and asks for its files until they are attached again', async () => {
    installDesktopWithCodex();
    const onOpen = vi.fn<(brain: HomeComposerBrain) => void>();
    rememberHomeAsk(
      {
        brainPath: '/acme/launch-plan/',
        prompt: 'Summarize the notes',
        agent: 'registry:codex-acp',
        agentName: 'Codex',
      },
      [markdownFile('notes.md')],
    );
    renderComposer(BRAINS, onOpen);
    await expect.element(attached('notes.md')).toBeVisible();
    await askBox().click();
    await userEvent.keyboard('{End} in three bullets');
    await expect.element(askBox()).toHaveTextContent('Summarize the notes in three bullets');

    cleanup();
    renderComposer(BRAINS, onOpen);
    await expect.element(page.getByRole('button', { name: 'Brain: launch-plan' })).toBeVisible();
    await expect.element(askBox()).toHaveTextContent('Summarize the notes in three bullets');
    expect(attached('notes.md').query()).toBeNull();
    await page.getByRole('button', { name: 'Ask Codex' }).click();
    expect(askCarriedToLaunchPlan()).toEqual({
      prompt: 'Summarize the notes in three bullets',
      fileCount: 1,
      fileNames: ['notes.md'],
      files: [],
    });

    cleanup();
    renderComposer(BRAINS, onOpen);
    await expect.element(askBox()).toHaveTextContent('Summarize the notes in three bullets');
    expect(attached('notes.md').query()).toBeNull();
    await dropOnAskBox(markdownFile('notes.md'));
    await page.getByRole('button', { name: 'Ask Codex' }).click();
    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(askCarriedToLaunchPlan()).toMatchObject({ fileCount: 1, files: ['notes.md'] });
  });

  test('an ask whose files a reload dropped asks for them until they are attached again, beside a file added since', async () => {
    installDesktopWithCodex();
    const onOpen = vi.fn<(brain: HomeComposerBrain) => void>();
    rememberHomeAsk(
      {
        brainPath: '/acme/launch-plan/',
        prompt: 'Summarize the notes again',
        agent: 'registry:codex-acp',
        agentName: 'Codex',
      },
      [],
      ['notes.md'],
    );
    renderComposer(BRAINS, onOpen);
    await expect.element(page.getByRole('button', { name: 'Brain: launch-plan' })).toBeVisible();
    await expect.element(askBox()).toHaveTextContent('Summarize the notes again');
    expect(page.getByRole('button', { name: /^Remove / }).elements()).toEqual([]);

    await dropOnAskBox(markdownFile('plan.md'));
    await page.getByRole('button', { name: 'Ask Codex' }).click();
    expect(askCarriedToLaunchPlan()).toEqual({
      prompt: 'Summarize the notes again',
      fileCount: 2,
      fileNames: ['plan.md', 'notes.md'],
      files: ['plan.md'],
    });

    cleanup();
    renderComposer(BRAINS, onOpen);
    await expect.element(askBox()).toHaveTextContent('Summarize the notes again');
    await expect.element(attached('plan.md')).toBeVisible();
    await dropOnAskBox(markdownFile('notes.md'));
    await page.getByRole('button', { name: 'Ask Codex' }).click();
    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(askCarriedToLaunchPlan()).toEqual({
      prompt: 'Summarize the notes again',
      fileCount: 2,
      fileNames: ['plan.md', 'notes.md'],
      files: ['plan.md', 'notes.md'],
    });
  });

  test('a recovered ask emptied on Home stays gone, with its files, when its brain is chosen again and on the next visit', async () => {
    installDesktopWithCodex();
    rememberHomeAsk(
      {
        brainPath: '/acme/launch-plan/',
        prompt: 'Summarize the notes',
        agent: 'registry:codex-acp',
        agentName: 'Codex',
      },
      [markdownFile('notes.md')],
    );
    renderComposer(BRAINS, vi.fn());
    await expect.element(attached('notes.md')).toBeVisible();
    await askBox().fill('');
    await expect.element(attached('notes.md')).not.toBeInTheDocument();
    expect(peekHomeAsk()).toBeNull();

    await chooseBrain('Brain: launch-plan', 'None');
    await expect.element(page.getByRole('button', { name: 'Choose a brain' })).toBeVisible();
    await expect.element(askBox()).toHaveTextContent('');
    await chooseBrain('Choose a brain', 'launch-plan');
    await expect.element(page.getByRole('button', { name: 'Brain: launch-plan' })).toBeVisible();
    await expect.element(askBox()).toHaveTextContent('');

    cleanup();
    renderComposer(BRAINS, vi.fn());
    await expect.element(page.getByRole('button', { name: 'Choose a brain' })).toBeVisible();
    await expect.element(askBox()).toHaveTextContent('');
    expect(attached('notes.md').query()).toBeNull();
  });

  test('files on Home are refused for an outside app, and stay, before its brain opens', async () => {
    installDesktopWithCodex({ installedApp: 'cursor' });
    const onOpen = vi.fn<(brain: HomeComposerBrain) => void>();
    renderComposer(BRAINS, onOpen);
    await chooseBrain('Choose a brain', 'launch-plan');
    await dropOnAskBox(markdownFile('notes.md'));
    await askBox().fill('Open the notes in Cursor');
    await page.getByRole('button', { name: 'Choose agent' }).click();
    await page.getByRole('menuitem', { name: 'Cursor Desktop' }).click();
    await page.getByRole('button', { name: 'Open Cursor Desktop' }).click();

    await expect
      .element(
        page.getByText(
          "This agent doesn't accept attachments — remove them or choose an in-app agent.",
        ),
      )
      .toBeVisible();
    expect(onOpen).not.toHaveBeenCalled();
    expect(peekHomeAsk()).toBeNull();
    await expect.element(attached('notes.md')).toBeVisible();
    await expect.element(askBox()).toHaveTextContent('Open the notes in Cursor');
  });

  test('a window that cannot run agents shows no composer', async () => {
    renderComposer(BRAINS, vi.fn());

    expect(page.getByTestId('home-composer').query()).toBeNull();
  });
});

describe("Home's Ask box with no brain chosen, where Home has a terminal", () => {
  const MAPLE = localBrain('3f2504e0-4f89-41d3-9a0c-0305e82c3301', 'Maple Notebook');

  function openThisMacHome(brains = [MAPLE]) {
    const inputs = thisMacHomeInputs({ brains });
    const { container } = renderThisMacHome(inputs);
    container.style.height = '100vh';
    return inputs;
  }

  const agentMenu = () => page.getByRole('menu', { name: 'Choose agent' });

  async function openAgentMenu() {
    await page.getByRole('button', { name: 'Choose agent' }).click();
    await expect
      .element(agentMenu().getByRole('menuitem', { name: 'Codex', exact: true }))
      .toBeVisible();
  }

  test('lists the installed terminal CLI beside the in-app agents, and no outside app', async () => {
    installDesktopWithCodex({ installedCli: 'claude', installedApp: 'cursor' });
    openThisMacHome();

    await openAgentMenu();

    await expect
      .element(agentMenu().getByRole('menuitem', { name: 'Claude CLI', exact: true }))
      .toBeVisible();
    expect(
      agentMenu()
        .getByRole('menuitem', { name: /Cursor/ })
        .query(),
    ).toBeNull();

    await userEvent.keyboard('{Escape}');
    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: MAPLE.name }).click();
    await openAgentMenu();
    await expect.element(agentMenu().getByRole('menuitem', { name: /Cursor/ })).toBeVisible();
  });

  function recordTerminalLaunches(): TerminalLaunchRequest[] {
    const requests: TerminalLaunchRequest[] = [];
    onTestFinished(
      subscribeToTerminalLaunchRequests((request) => {
        requests.push(request);
        if (request.kind === 'cli') request.receipt?.settle(true);
      }),
    );
    return requests;
  }

  async function chooseClaudeCli() {
    await openAgentMenu();
    await agentMenu().getByRole('menuitem', { name: 'Claude CLI', exact: true }).click();
    await expect.element(page.getByRole('button', { name: 'Ask Claude CLI' })).toBeVisible();
  }

  test('sending the migration prompt to a terminal CLI dismisses the offer', async () => {
    installDesktopWithMigrationOffer({ installedCli: 'claude' });
    recordTerminalLaunches();
    openThisMacHome([]);
    await expect.element(askBox()).toHaveTextContent(MIGRATION_PROMPT);
    await chooseClaudeCli();
    await page.getByRole('button', { name: 'Ask Claude CLI' }).click();

    await expect.element(askBox()).toHaveTextContent('');
    expect(page.getByRole('link', { name: 'Read the upgrade guide' }).query()).toBeNull();
  });

  test("a prompt sent to a terminal CLI reaches Home's terminal dock as a launch request, and the box clears", async () => {
    installDesktopWithCodex({ installedCli: 'claude' });
    const terminalLaunches = recordTerminalLaunches();
    const inputs = openThisMacHome();
    await chooseClaudeCli();
    await askBox().fill('Sort my downloads by project');

    await page.getByRole('button', { name: 'Ask Claude CLI' }).click();

    expect(terminalLaunches).toHaveLength(1);
    expect(terminalLaunches[0]).toMatchObject({ kind: 'cli', cli: 'claude', stage: false });
    expect(terminalLaunches[0]?.kind === 'cli' && terminalLaunches[0].prompt).toContain(
      'Sort my downloads by project',
    );
    await expect.element(askBox()).toHaveTextContent('');
    expect(inputs.askIn).not.toHaveBeenCalled();
    expect(peekHomeAsk()).toBeNull();
    expect(launches).toHaveLength(0);
  });

  test('a send the terminal CLI cannot take stays in the box: an empty prompt, then pending attachments, until they are removed', async () => {
    installDesktopWithCodex({ installedCli: 'claude' });
    const terminalLaunches = recordTerminalLaunches();
    openThisMacHome();
    await expect.element(askBox()).toBeVisible();
    await dropOnAskBox(makeImageFile());
    const attachment = attached(DROP_TEST_FILE_NAME);
    await chooseClaudeCli();

    await page.getByRole('button', { name: 'Ask Claude CLI' }).click();
    await expect.element(page.getByText('Type a question or request to continue')).toBeVisible();
    expect(terminalLaunches).toEqual([]);

    await askBox().fill('Describe this screenshot');
    await page.getByRole('button', { name: 'Ask Claude CLI' }).click();
    await expect
      .element(
        page.getByText(
          "This agent doesn't accept attachments — remove them or choose an in-app agent.",
        ),
      )
      .toBeVisible();
    expect(terminalLaunches).toEqual([]);
    await expect.element(askBox()).toHaveTextContent('Describe this screenshot');
    await expect.element(attachment).toBeVisible();

    await attachment.click();
    await expect.element(attachment).not.toBeInTheDocument();
    await page.getByRole('button', { name: 'Ask Claude CLI' }).click();

    expect(terminalLaunches).toHaveLength(1);
    expect(terminalLaunches[0]).toMatchObject({ kind: 'cli', cli: 'claude' });
    await expect.element(askBox()).toHaveTextContent('');
  });

  async function afterCliProbesSettle(
    probes: MockInstance<OkDesktopBridge['terminal']['cliInstalledMap']>,
  ) {
    await expect.poll(() => probes.mock.results.length).toBeGreaterThan(0);
    await act(async () => {
      await Promise.all(probes.mock.results.map((result) => result.value));
    });
  }

  test('with no terminal on this machine, lists the in-app agents only', async () => {
    installDesktopWithCodex({ installedCli: 'claude', terminalRuns: false });
    const terminal = window.okDesktop?.terminal;
    if (terminal === undefined) throw new Error('The desktop stand-in has no terminal bridge');
    const probes = vi.spyOn(terminal, 'cliInstalledMap');
    openThisMacHome();

    await openAgentMenu();
    await afterCliProbesSettle(probes);

    await expect
      .element(agentMenu().getByRole('menuitem', { name: 'Codex', exact: true }))
      .toBeVisible();
    expect(
      agentMenu().getByRole('menuitem', { name: 'Claude CLI', exact: true }).query(),
    ).toBeNull();
  });

  test('choosing None after a brain that offers no terminal CLI lists the terminal CLI again', async () => {
    installDesktopWithCodex({ installedCli: 'claude' });
    const unchecked = localBrain('5a1c9e4e-2b6f-4f0e-9d7a-6c1f0b8e2d41', 'Unchecked Folder', {
      availability: { kind: 'unchecked' },
    });
    openThisMacHome([unchecked]);
    const claudeCli = () => agentMenu().getByRole('menuitem', { name: 'Claude CLI', exact: true });
    await openAgentMenu();
    await expect.element(claudeCli()).toBeVisible();
    await userEvent.keyboard('{Escape}');

    await page.getByRole('button', { name: 'Choose a brain' }).click();
    await page.getByRole('menuitemradio', { name: unchecked.name }).click();
    await openAgentMenu();
    expect(claudeCli().query()).toBeNull();
    await userEvent.keyboard('{Escape}');

    await page.getByRole('button', { name: `Brain: ${unchecked.name}` }).click();
    await page.getByRole('menuitemradio', { name: 'None' }).click();
    await openAgentMenu();

    await expect.element(claudeCli()).toBeVisible();
  });
});
