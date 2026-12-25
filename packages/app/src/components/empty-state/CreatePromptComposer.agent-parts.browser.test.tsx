import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { JSONContent } from '@tiptap/core';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  __resetComposerDraftForTests,
  getComposerDraft,
  setComposerDraftDoc,
} from '@/components/composer-draft-store';
import { ExternalHandoffGateProvider } from '@/components/handoff/ExternalHandoffGate';
import {
  type AgentThreadLaunchDetail,
  subscribeToAgentThreadLaunchRequests,
} from '@/components/handoff/thread-launch-events';
import { forgetAgentOffersForTests } from '@/lib/acp/agent-offers';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { switchBrainScope } from '@/lib/brain-scope';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { SettingsRoot } from '@/settings/root/settings-root';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { CreatePromptComposer } from './CreatePromptComposer';

vi.mock('@/components/handoff/useInstalledAgents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/handoff/useInstalledAgents')>()),
  useInstalledAgents: () => ({
    states: { cursor: { installed: true } },
    refresh: () => Promise.resolve(),
  }),
}));

const ATLAS = { id: 'atlas', source: 'registry', name: 'Atlas' } as const;
const BOREALIS = { id: 'borealis', source: 'registry', name: 'Borealis' } as const;
const REVIEW = { name: 'review', description: 'Review the current page', input: null };

const PICKED_COMMAND_DRAFT = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      content: [
        {
          type: 'composerCommand',
          attrs: { name: 'review', description: 'Review the current page', hint: '' },
        },
        { type: 'text', text: ' the roadmap' },
      ],
    },
  ],
};

function savedDraft(): JSONContent | null {
  __resetComposerDraftForTests();
  return getComposerDraft().doc;
}

function atlasChat(threadId: string, overrides: Partial<ThreadInfo>): ThreadInfo {
  return {
    threadId,
    agent: ATLAS,
    title: 'Earlier chat',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: -1,
    availableCommands: null,
    ...overrides,
  };
}

function choices(model: string, effort: string): Pick<ThreadInfo, 'configOptions'> {
  return {
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: model,
        options: [
          {
            value: 'default',
            name: 'Default (recommended)',
            description: 'Opus for everyday work',
          },
          { value: 'opus', name: 'Opus', description: 'Opus for everyday work' },
          { value: 'haiku', name: 'Haiku', description: 'Haiku for quick answers' },
        ],
      },
      {
        id: 'effort',
        name: 'Effort',
        category: 'thought_level',
        type: 'select',
        currentValue: effort,
        options: [
          { value: 'default', name: 'Default' },
          { value: 'high', name: 'High' },
        ],
      },
    ],
  };
}

function report(info: ThreadInfo): void {
  getAgentThreadClient().receiveServerFrame(JSON.stringify({ op: 'info', info }));
}

function showComposer(): void {
  const { unmount } = renderWithI18n(
    <SettingsRoot place={null}>
      <ExternalHandoffGateProvider>
        <CreatePromptComposer
          scenario="existing-repo"
          pages={{
            kind: 'list',
            key: 'atlas-pages',
            list: async () => [
              { kind: 'page', documentPath: 'notes/roadmap.mdx', title: 'Roadmap' },
            ],
          }}
        />
      </ExternalHandoffGateProvider>
    </SettingsRoot>,
  );
  onTestFinished(unmount);
}

const card = page.getByTestId('create-prompt-card');
const prompt = card.getByRole('textbox');
const settings = page.getByTestId('create-chat-settings');
const slashMenu = page.getByTestId('composer-slash-menu');
const menuItem = (name: string) => page.getByRole('menuitem', { name, exact: true });

async function openAddMenu(): Promise<void> {
  await page.getByTestId('create-add-to-prompt').click();
  await expect.element(menuItem('Mention a page')).toBeVisible();
}

async function closeMenu(): Promise<void> {
  await userEvent.keyboard('{Escape}');
  await expect.element(menuItem('Mention a page')).not.toBeInTheDocument();
}

beforeEach(() => {
  const brainId = parseDeviceBrainId(crypto.randomUUID()) ?? expect.unreachable('the id parses');
  enterListedBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:4310',
    name: 'Notes',
    folder: null,
  });
  registerAgent(ATLAS);
});

afterEach(() => {
  switchBrainScope({ brainPath: null });
  localStorage.clear();
  __resetComposerDraftForTests();
  reloadRegisteredAgentsFromStorage();
  forgetAgentOffersForTests();
});

test('the chat settings name the default model of an agent no chat was run with, then what its most recently active chat used', async () => {
  localStorage.setItem(
    'ok-acp-agent-offers-v1',
    JSON.stringify({ [ATLAS.id]: choices('default', 'default') }),
  );
  forgetAgentOffersForTests();
  showComposer();

  await expect.element(settings).toHaveTextContent('Opus');
  await expect.element(settings).toHaveAccessibleName('New Atlas chat settings — Opus');

  report(atlasChat('recent', { ...choices('haiku', 'high'), lastActivityAt: 20 }));
  report(atlasChat('silent', { lastActivityAt: 30 }));
  report(atlasChat('older', { ...choices('opus', 'default'), lastActivityAt: 10 }));

  await expect.element(settings).toHaveTextContent('HaikuHigh');
  await expect.element(settings).toHaveAccessibleName('New Atlas chat settings — Haiku, High');
  await settings.click();
  await expect.element(page.getByTestId('agent-thread-config-model')).toMatchTextContent('Haiku');
  await expect.element(page.getByTestId('agent-thread-config-effort')).toMatchTextContent('High');
});

test('the add menu offers what the chosen agent takes, and a picked command becomes text for an agent without it', async () => {
  showComposer();
  await prompt.click();
  await userEvent.keyboard('/re');
  await expect.element(prompt).toHaveTextContent('/re');
  expect(slashMenu.elements()).toHaveLength(0);
  await expect.element(card).not.toMatchTextContent("doesn't offer slash commands");
  await openAddMenu();
  await expect.element(menuItem('Attach files')).toBeVisible();
  expect(menuItem('Commands').elements()).toHaveLength(0);
  await closeMenu();
  await prompt.fill('');

  report(atlasChat('earlier', { ...choices('opus', 'default'), availableCommands: [REVIEW] }));
  await openAddMenu();
  await menuItem('Commands').click();
  await expect.element(slashMenu).toMatchTextContent('review');
  await expect.element(prompt).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await expect.element(slashMenu).not.toBeInTheDocument();
  await expect.element(prompt.getByText('/review')).toBeVisible();
  expect(prompt.element().querySelectorAll('[data-composer-command="review"]')).toHaveLength(1);
  await userEvent.keyboard('the roadmap');
  await expect.poll(savedDraft).toEqual(PICKED_COMMAND_DRAFT);
  await expect.element(settings).toBeVisible();

  await page.getByTestId('create-with-agent-menu').click();
  await page.getByTestId('create-agent-option-cursor').click();

  await expect.element(settings).not.toBeInTheDocument();
  await expect.element(prompt).toHaveTextContent('/review the roadmap');
  expect(prompt.element().querySelectorAll('[data-composer-command]')).toHaveLength(0);
  await openAddMenu();
  expect(menuItem('Attach files').elements()).toHaveLength(0);
  expect(menuItem('Commands').elements()).toHaveLength(0);
});

test('a saved draft keeps the words of a picked command the agent is no longer known to offer', async () => {
  setComposerDraftDoc(PICKED_COMMAND_DRAFT);
  __resetComposerDraftForTests();

  showComposer();

  await expect.element(prompt).toHaveTextContent('/review the roadmap');
  expect(prompt.element().querySelectorAll('[data-composer-command]')).toHaveLength(0);
});

test('a mentioned .mdx page reaches the agent picked in the menu, under its own extension', async () => {
  registerAgent(BOREALIS);
  const launches: AgentThreadLaunchDetail[] = [];
  onTestFinished(
    subscribeToAgentThreadLaunchRequests((request) => {
      launches.push(request);
      request.onSettled?.(true);
    }),
  );
  showComposer();
  const send = page.getByTestId('create-with-agent');
  await expect.element(send).toMatchTextContent('Borealis');
  await page.getByTestId('create-with-agent-menu').click();
  await page.getByTestId('create-agent-option-thread-registry:atlas').click();

  await openAddMenu();
  await menuItem('Mention a page').click();
  await expect.element(page.getByRole('option', { name: /Roadmap/ })).toBeVisible();
  await expect.element(prompt).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await expect
    .element(prompt.getByRole('button', { name: 'Remove Roadmap from context' }))
    .toBeVisible();
  await userEvent.keyboard('summarize it');
  await send.click();

  await expect
    .poll(() => launches.map(({ agent, prompt }) => ({ agent, prompt })))
    .toEqual([
      {
        agent: { source: 'registry', id: 'atlas' },
        prompt: expect.stringContaining('notes/roadmap.mdx'),
      },
    ]);
});
