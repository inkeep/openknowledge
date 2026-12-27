import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render as rtlRender, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { ThreadRenderModel } from '@/lib/acp/thread-event-model';
import { agentCatalogReadOptions } from '@/lib/data/agent-catalog';
import { pageBrainReadScope } from '@/lib/data/brain-read-scope';
import { queryClient } from '@/lib/data/query-client';
import { i18n } from '@/lib/i18n';
import { __resetBrainRuntimeForTests, setBrainRuntime } from '@/lib/runtime-profile';
import { acpCatalogBody } from '../../../tests/stress/_helpers/acp-catalog';
import { MockComposerMentionInput } from './composer-mention-input.test-helper';

const render = (ui: Parameters<typeof rtlRender>[0]) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return rtlRender(ui, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <I18nProvider i18n={i18n}>{children}</I18nProvider>
      </QueryClientProvider>
    ),
  });
};

let model: ThreadRenderModel | null = null;
const setConfigOption = vi.fn(
  async (_threadId: string, _configId: string, _value: string | boolean) => false,
);

vi.doMock('@/lib/acp/thread-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/thread-client')>();
  return {
    ...actual,
    ...(() => {
      const client = {
        respondPermission: () => {},
        respondRuntimeConsent: () => {},
        cancel: () => {},
        prompt: () => {},
        promptAndConfirm: async () => ({ kind: 'accepted' }),
        steer: () => {},
        steerAndConfirm: async () => ({ kind: 'accepted' }),
        editQueued: async () => 'applied',
        holdQueued: () => {},
        removeQueued: () => {},
        sendQueuedNow: () => {},
        setMode: async () => false,
        setConfigOption,
        closeThread: () => {},
        createThread: async () => ({ threadId: 'thread-2' }),
        resumeThread: async () => {},
        retryThread: async () => makeInfo({ status: 'ready' }),
        terminalAuthLaunch: async () => {
          throw new Error('unused');
        },
        authenticateThread: async () => {},
        getThread: () => null,
        subscribe: () => () => {},
      };
      return { getAgentThreadClient: () => client, useAgentThreadClient: () => client };
    })(),
    useAgentThread: () => ({ info: undefined, events: [], lastSeq: 5, replayThroughSeq: 5 }),
    useAgentThreadModel: () => model,
    useAgentThreadDeliversOpenFile: () => false,
  };
});

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({ systemProvider: null, activePath: null }),
    useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
  };
});

vi.doMock('@/lib/use-brain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-brain')>();
  return {
    ...actual,
    useBrain: () => null,
  };
});

vi.doMock('@/components/acp/AgentMarkdown', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/acp/AgentMarkdown')>();
  return {
    ...actual,
    AgentMarkdown: ({ text }: { text: string }) => (
      <div data-testid="rendered-markdown">{text}</div>
    ),
  };
});

vi.doMock('@/editor/ComposerMentionInput', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/ComposerMentionInput')>();
  return {
    ...actual,
    ComposerMentionInput: MockComposerMentionInput,
  };
});

const { ThreadView } = await import('./ThreadView');

function makeInfo(overrides?: Partial<ThreadInfo>): ThreadInfo {
  return {
    threadId: 'thread-1',
    agent: { id: 'claude', name: 'Claude Agent', source: 'registry' },
    title: 'Test thread',
    status: 'running',
    createdAt: 1,
    lastActivityAt: 2,
    lastSeq: 5,
    archived: false,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  setConfigOption.mockClear();
  model = null;
});

describe('ThreadView agent settings', () => {
  test('opening the menu asks again whether npm holds the agent back', async ({
    onTestFinished,
  }) => {
    let heldBackByNpm: { waitDays: number } | null = null;
    setBrainRuntime(false);
    vi.stubGlobal('fetch', async () =>
      Response.json(acpCatalogBody([{ id: 'claude', name: 'Claude Agent', heldBackByNpm }])),
    );
    onTestFinished(async () => {
      cleanup();
      await queryClient.cancelQueries();
      queryClient.clear();
      vi.unstubAllGlobals();
      __resetBrainRuntimeForTests();
    });
    render(
      <ThreadView
        info={makeInfo({
          status: 'ready',
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'sonnet',
              options: [
                { value: 'sonnet', name: 'Sonnet' },
                { value: 'opus', name: 'Opus' },
              ],
            },
          ],
        })}
      />,
    );
    await queryClient.query(agentCatalogReadOptions(pageBrainReadScope()));

    heldBackByNpm = { waitDays: 3 };
    await page.getByTestId('agent-thread-settings').click();
    await page.getByTestId('agent-thread-config-model').click();
    await expect
      .element(page.getByText(/^npm on this computer holds back new versions for 3 days/))
      .toBeVisible();
  });

  test('an archived thread keeps the menu usable and says when a pick lands', async () => {
    render(
      <ThreadView
        info={makeInfo({
          status: 'exited',
          archived: true,
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'sonnet',
              options: [
                { value: 'sonnet', name: 'Sonnet' },
                { value: 'opus', name: 'Opus' },
              ],
            },
          ],
        })}
      />,
    );

    const trigger = screen.getByRole('button', { name: /Agent settings/ });
    expect(trigger.getAttribute('aria-label')).toMatch(/pick this conversation back up/);

    await userEvent.click(trigger);
    expect(await screen.findByTestId('agent-thread-settings-archived-hint')).toBeTruthy();

    await userEvent.click(screen.getByTestId('agent-thread-config-model'));
    await userEvent.click(await screen.findByTestId('agent-thread-config-option-opus'));
    expect(setConfigOption).toHaveBeenCalledWith('thread-1', 'model', 'opus');
  });
});

describe('ThreadView config value hints', () => {
  const onDefaultModel = (effort: string) =>
    makeInfo({
      status: 'ready',
      agent: { id: 'claude-acp', name: 'Claude Agent', source: 'registry' },
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'default',
          options: [
            { value: 'default', name: 'Default (recommended)', description: 'Opus for work' },
            { value: 'opus', name: 'Opus', description: 'Opus for work' },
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
    });

  test("the button names the agent's default model, and an effort only once it is off its default", async () => {
    const { rerender } = render(<ThreadView info={onDefaultModel('default')} />);

    const button = screen.getByRole('button', { name: 'Agent settings — Claude, Opus' });
    expect(button.textContent).toBe('Claude iconOpus');
    await userEvent.click(button);
    expect((await screen.findByTestId('agent-thread-config-model')).textContent).toContain(
      'Opus · default',
    );
    expect(screen.queryByTestId('agent-thread-settings-archived-hint')).toBeNull();
    const effortRow = screen.getByTestId('agent-thread-config-effort');
    expect(effortRow.textContent).toContain("Model's default effort");

    await userEvent.click(effortRow);
    const entry = await screen.findByTestId('agent-thread-config-option-default');
    expect(entry.textContent).toBe('Default');
    expect(entry.getAttribute('title')).toBe("Model's default effort");
    await userEvent.keyboard('{Escape}{Escape}');

    rerender(<ThreadView info={onDefaultModel('high')} />);
    expect(
      (await screen.findByRole('button', { name: 'Agent settings — Claude, Opus, High' }))
        .textContent,
    ).toBe('Claude iconOpusHigh');
  });

  test.for([
    [
      'session modes',
      {
        configOptions: null,
        modes: {
          currentModeId: '',
          availableModes: [
            { id: 'ask', name: 'Ask' },
            { id: 'plan', name: 'Plan' },
          ],
        },
      },
    ],
    [
      'a config option',
      {
        configOptions: [
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            currentValue: '',
            options: [
              { value: 'ask', name: 'Ask' },
              { value: 'plan', name: 'Plan' },
            ],
          },
        ],
      },
    ],
  ] satisfies [string, Partial<ThreadInfo>][])(
    'the button is named Settings while the mode the agent runs in is not known, offered as %s',
    ([, offered]) => {
      render(<ThreadView info={{ ...onDefaultModel('default'), ...offered }} />);
      expect(screen.getByRole('button', { name: /^Agent settings/ }).textContent).toBe(
        'Claude iconSettings',
      );
    },
  );
});
