import {
  THREAD_EXIT_STDERR_WINDOW_LINES,
  type ThreadAuthMethod,
  type ThreadAuthTerminalLaunch,
  type ThreadExitDiagnosis,
  type ThreadInfo,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Activity, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { notifySignInTerminalExited } from '@/components/handoff/sign-in-terminal-events';
import { ReportBugMenuTrigger } from '@/components/ReportBugMenuTrigger';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { stagedPathOf, stagingBridge } from '@/editor/composer-drop.test-helper';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { useHarnessTerminalCli } from '@/lib/acp/harness-terminal-cli';
import { MAX_TOTAL_ATTACHMENT_BYTES } from '@/lib/acp/image-attachment';
import { stubImageCanvas } from '@/lib/acp/image-canvas.test-helper';
import type { QueuedEditOutcome } from '@/lib/acp/thread-client';
import type { RenderedItem, ThreadRenderModel } from '@/lib/acp/thread-event-model';
import { createBugReportController } from '@/lib/bug-report-capture';
import { queryClient } from '@/lib/data/query-client';
import { installPointerPositionTracker } from '@/lib/pointer-position';
import { toast } from '@/lib/toast';
import { textWithoutIcons } from '@/test-utils/exact-text.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { recordLiveRegions } from '@/test-utils/live-region-frames.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import type { ThreadAgentChoice } from './AgentChoiceSub';
import { recordChatSpeech } from './chat-speech.test-helper';
import { MockComposerMentionInput } from './composer-mention-input.test-helper';

i18n.load('en', {});
i18n.activate('en');

const render = (ui: Parameters<typeof rtlRender>[0]) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return rtlRender(ui, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <I18nProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <TooltipProvider>{children}</TooltipProvider>
        </QueryClientProvider>
      </I18nProvider>
    ),
  });
};

async function restOnComposerControl(control: HTMLElement): Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  try {
    await userEvent.setup({ delay: null }).hover(control);
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }
}

let model: ThreadRenderModel | null = null;
let threadState = {
  info: undefined,
  events: [] as unknown[],
  lastSeq: 5,
  replayThroughSeq: 5,
};
const respondPermission = vi.fn((_threadId: string, _requestId: string, _outcome: unknown) => {});
const setConfigOption = vi.fn(
  async (_threadId: string, _configId: string, _value: string | boolean) => false,
);
const setMode = vi.fn(async (_threadId: string, _modeId: string) => false);
const prompt = vi.fn((_threadId: string, _content: string) => {});
let promptAcknowledgement: Promise<void> | null = null;
let promptReceipt: { kind: 'accepted' | 'not-sent' } = { kind: 'accepted' };
let steerAcknowledgement: Promise<void> | null = null;
const steer = vi.fn((_threadId: string, _content: string) => {});
let editQueuedResult: Promise<QueuedEditOutcome> = Promise.resolve('applied');
const editQueued = vi.fn((_threadId: string, _id: string, _content: string) => editQueuedResult);
const holdQueued = vi.fn((_threadId: string, _id: string, _held: boolean, _pause?: 'edit') => {});
const removeQueued = vi.fn((_threadId: string, _id: string) => {});
const sendQueuedNow = vi.fn((_threadId: string, _id: string) => {});
const cancel = vi.fn((_threadId: string) => {});
const retryThread = vi.fn(
  async (_threadId: string): Promise<ThreadInfo | undefined> => makeInfo({ status: 'ready' }),
);
const FIXTURE_TERMINAL_LAUNCH: ThreadAuthTerminalLaunch = {
  executable: '/rt/bin/npx',
  args: ['-y', '@augmentcode/auggie@1.2.3', '--acp', 'login'],
  env: { AUGGIE_LOGIN_FLOW: 'terminal' },
  pathPrepend: ['/rt/bin'],
};
const terminalAuthLaunch = vi.fn(
  async (_threadId: string, _methodId: string): Promise<ThreadAuthTerminalLaunch> =>
    FIXTURE_TERMINAL_LAUNCH,
);
const createThread = vi.fn(
  async (_params: unknown): Promise<unknown> => ({
    threadId: 'thread-2',
  }),
);
const resumeThread = vi.fn(
  async (_threadId: string, _prompt?: string, _attachments?: unknown) => {},
);
let authenticateResult: Promise<void> = Promise.resolve();
const authenticateThread = vi.fn((_threadId: string, _methodId: string) => authenticateResult);

const threadClient = {
  respondPermission,
  respondRuntimeConsent: () => {},
  cancel,
  prompt,
  promptAndConfirm: async (...args: Parameters<typeof prompt>) => {
    prompt(...args);
    const receipt = promptReceipt;
    if (promptAcknowledgement !== null) await promptAcknowledgement;
    return receipt;
  },
  steer,
  steerAndConfirm: async (...args: Parameters<typeof steer>) => {
    steer(...args);
    if (steerAcknowledgement !== null) await steerAcknowledgement;
    return { kind: 'accepted' };
  },
  editQueued,
  holdQueued,
  removeQueued,
  sendQueuedNow,
  setMode,
  setConfigOption,
  closeThread: () => {},
  createThread,
  resumeThread,
  retryThread,
  terminalAuthLaunch,
  authenticateThread,
  getSupportsCommentRequests: () => false,
  getThread: () => null,
  subscribe: () => () => {},
};

vi.doMock('@/lib/acp/thread-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/acp/thread-client')>()),
  getAgentThreadClient: () => threadClient,
  useAgentThreadClient: () => threadClient,
  useAgentThread: () => threadState,
  useAgentThreadModel: () => model,
  useAgentThreadDeliversOpenFile: () => false,
}));

let activePath: string | null = null;
vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath }),
}));

vi.doMock('@/lib/use-brain', () => ({
  useBrain: () => null,
}));

vi.doMock('@/components/acp/AgentMarkdown', () => ({
  AgentMarkdown: ({ text }: { text: string }) => <div data-testid="rendered-markdown">{text}</div>,
}));

vi.doMock('@/editor/ComposerMentionInput', () => ({
  ComposerMentionInput: MockComposerMentionInput,
}));

const { ThreadView } = await import('./ThreadView');
const { ThreadAgentChoiceContext } = await import('./AgentChoiceSub');
const { dropFirstMessage, holdFirstMessage } = await import('@/lib/acp/unsent-first-message');
const {
  readThreadDraft,
  requestThreadDraftSend,
  resetStagedThreadDrafts,
  stageThreadDraftContent,
  subscribeStagedThreadDraft,
} = await import('@/lib/acp/thread-draft-staging');
const { launchAgentThread } = await import('@/lib/acp/launch-agent-thread');
const { passageAttachment } = await import('@/lib/acp/passage-attachment');
const { ThreadResumeError, ThreadRetryError } = await import('@/lib/acp/thread-client');
const { buildThreadRenderModel } = await import('@/lib/acp/thread-event-model');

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

function makeModel(overrides?: Partial<ThreadRenderModel>): ThreadRenderModel {
  return {
    items: [],
    plan: [],
    turnActive: true,
    turns: [],
    tokenUsage: null,
    terminals: {},
    permissionsByToolCall: {},
    toolCallSpans: {},
    thoughtSpans: {},
    ...overrides,
  };
}

type PermissionItem = Extract<RenderedItem, { kind: 'permission' }>;

function permission(overrides?: Partial<PermissionItem>): PermissionItem {
  return {
    kind: 'permission' as const,
    requestId: 'r1',
    title: 'Run npm test?',
    toolKind: 'execute',
    command: null,
    options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
    resolved: null,
    toolCallId: null,
    mergedIntoToolCall: false,
    seq: 1,
    ...overrides,
  };
}

function shownErrors() {
  return shownNotices().filter(({ type }) => type === 'error');
}

function filesDataTransfer(files: readonly File[]) {
  const data = new DataTransfer();
  for (const file of files) data.items.add(file);
  data.dropEffect = 'copy';
  return data;
}

function pasteFilesOn(element: Element, files: readonly File[]) {
  return fireEvent(
    element,
    new ClipboardEvent('paste', {
      clipboardData: filesDataTransfer(files),
      bubbles: true,
      cancelable: true,
    }),
  );
}

function fireFileDrag(
  element: Element,
  type: 'dragenter' | 'dragover' | 'dragleave' | 'drop',
  dataTransfer: DataTransfer,
  relatedTarget?: EventTarget,
) {
  return fireEvent(
    element,
    new DragEvent(type, { dataTransfer, relatedTarget, bubbles: true, cancelable: true }),
  );
}

async function observeToastWrites(title = 'Known thread error') {
  renderWithI18n(<BaseToaster />);
  const read = recordLiveRegions();
  const id = toast.show({ title, tone: 'error' });
  const writes = () =>
    read().flatMap(({ kind, element, state }) =>
      kind === 'write' && element.matches('[data-slot="toast-viewport"]') && state.text
        ? [state.text]
        : [],
    );
  await vi.waitFor(() => expect(writes()).toContain(title));
  toast.clear(id);
  await waitFor(() => expect(screen.queryByText(title)).toBeNull());
  const baseline = writes().length;
  return () => writes().slice(baseline);
}

beforeEach(() => window.focus());

afterEach(() => {
  act(() => toast.clearAll());
  cleanup();
  queryClient.clear();
  i18n.activate('en');
  localStorage.clear();
  vi.useRealTimers();
  respondPermission.mockClear();
  setConfigOption.mockClear();
  setMode.mockClear();
  prompt.mockClear();
  promptAcknowledgement = null;
  promptReceipt = { kind: 'accepted' };
  steerAcknowledgement = null;
  steer.mockClear();
  editQueued.mockClear();
  editQueuedResult = Promise.resolve('applied');
  holdQueued.mockClear();
  removeQueued.mockClear();
  sendQueuedNow.mockClear();
  cancel.mockClear();
  retryThread.mockClear();
  terminalAuthLaunch.mockClear();
  createThread.mockClear();
  resumeThread.mockClear();
  resetStagedThreadDrafts();
  authenticateThread.mockClear();
  authenticateResult = Promise.resolve();
  model = null;
  threadState = { info: undefined, events: [], lastSeq: 5, replayThroughSeq: 5 };
  window.location.hash = '';
});

function codexSpeed(currentValue: 'off' | 'fast' | 'ultrafast') {
  return {
    id: 'fast-mode',
    name: 'Speed',
    type: 'select' as const,
    currentValue,
    options: [
      { value: 'off', name: 'Standard' },
      { value: 'fast', name: 'Fast' },
      { value: 'ultrafast', name: 'Ultrafast' },
    ],
  };
}

describe('ThreadView chat header', () => {
  const headerInfo = (over?: { effort?: string; fast?: boolean; mode?: string }) =>
    makeInfo({
      status: 'ready',
      configOptions: [
        {
          id: 'permission',
          name: 'Permission mode',
          category: 'mode',
          type: 'select',
          currentValue: over?.mode ?? 'default',
          options: [
            { value: 'default', name: 'Default' },
            { value: 'acceptEdits', name: 'Accept Edits' },
            { value: 'bypassPermissions', name: 'Bypass permissions' },
          ],
        },
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'opus',
          options: [{ value: 'opus', name: 'Opus 5' }],
        },
        ...(over?.effort === undefined
          ? []
          : [
              {
                id: 'effort',
                name: 'Effort',
                category: 'thought_level' as const,
                type: 'select' as const,
                currentValue: over.effort,
                options: [
                  { value: 'max', name: 'Max' },
                  { value: 'low', name: 'Low' },
                ],
              },
            ]),
        {
          id: 'fast',
          name: 'Fast mode',
          category: 'model_config',
          type: 'boolean',
          currentValue: over?.fast ?? false,
        },
      ],
    });

  test('shows the model, the effort and Fast mode without opening anything, and says the same to assistive tech', () => {
    const info = headerInfo({ effort: 'max', fast: true, mode: 'bypassPermissions' });
    const { rerender } = render(<ThreadView info={info} />);
    const trigger = screen.getByRole('button', { name: /^Agent settings/ });
    expect(trigger.textContent).toContain('Opus 5');
    expect(textWithoutIcons(screen.getByTestId('agent-thread-effort'))).toBe('Max');
    expect(screen.getByTestId('agent-thread-fast').textContent).toBe('Fast');
    expect(trigger.getAttribute('aria-label')).toBe('Agent settings — Claude, Opus 5, Fast, Max');

    rerender(<ThreadView info={{ ...info, archived: true }} />);
    expect(textWithoutIcons(screen.getByTestId('agent-thread-effort'))).toBe('Max');
    expect(
      screen.getByRole('button', { name: /^Agent settings — Claude, Opus 5, Fast, Max/ }),
    ).toBeVisible();
  });

  test.each([
    {
      sender: 'Claude',
      option: { id: 'fast', name: 'Fast mode', type: 'boolean', currentValue: true },
      shown: 'Fast',
    },
    { sender: 'Codex', option: codexSpeed('fast'), shown: 'Fast' },
    { sender: 'Codex', option: codexSpeed('ultrafast'), shown: 'Ultrafast' },
    { sender: 'Codex', option: codexSpeed('off'), shown: undefined },
  ] as const)(
    'a speed option as $sender sends it shows $shown beside the model',
    ({ option, shown }) => {
      const info = headerInfo({ effort: 'max' });
      const configOptions = (info.configOptions ?? []).filter(({ id }) => id !== 'fast');
      render(
        <ThreadView
          info={{ ...info, configOptions: [...configOptions, { ...option, category: 'speed' }] }}
        />,
      );
      expect(textWithoutIcons(screen.getByTestId('agent-thread-effort'))).toBe('Max');
      expect(screen.queryByTestId('agent-thread-fast')?.textContent).toBe(shown);
      expect(screen.getByRole('button', { name: /^Agent settings/ })).toHaveAccessibleName(
        `Agent settings — Claude, Opus 5, ${shown === undefined ? '' : `${shown}, `}Max`,
      );
    },
  );

  test('follows the live values, and leaves out Fast mode that is off and an effort the agent does not report', () => {
    const { rerender } = render(<ThreadView info={headerInfo({ effort: 'max', fast: true })} />);
    rerender(<ThreadView info={headerInfo({ effort: 'low', fast: false })} />);
    expect(textWithoutIcons(screen.getByTestId('agent-thread-effort'))).toBe('Low');
    expect(screen.queryByTestId('agent-thread-fast')).toBeNull();

    rerender(<ThreadView info={headerInfo({ fast: true })} />);
    expect(screen.queryByTestId('agent-thread-effort')).toBeNull();
    expect(screen.getByTestId('agent-thread-fast')).toBeTruthy();
  });

  test('an agent with only a reasoning level shows it once, not as model and effort both', () => {
    render(
      <ThreadView
        info={makeInfo({
          status: 'ready',
          configOptions: [
            {
              id: 'effort',
              name: 'Effort',
              category: 'thought_level',
              type: 'select',
              currentValue: 'max',
              options: [{ value: 'max', name: 'Max' }],
            },
          ],
        })}
      />,
    );
    const trigger = screen.getByRole('button', { name: /^Agent settings/ });
    expect(textWithoutIcons(trigger)).toBe('Max');
  });

  test('a model_config boolean whose display name merely says fast is not the Fast badge', () => {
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
              currentValue: 'opus',
              options: [{ value: 'opus', name: 'Opus 5' }],
            },
            {
              id: 'thinking',
              name: 'Fast thinking',
              category: 'model_config',
              type: 'boolean',
              currentValue: true,
            },
          ],
        })}
      />,
    );
    expect(screen.queryByTestId('agent-thread-fast')).toBeNull();
  });

  test('the label joins its parts the way the active locale does, not with a fixed comma', () => {
    i18n.load('ar', {});
    i18n.activate('ar');
    render(<ThreadView info={headerInfo({ effort: 'max', fast: true })} />);
    const label =
      screen.getByRole('button', { name: /^Agent settings/ }).getAttribute('aria-label') ?? '';
    expect(label).toContain('\u060c');
    expect(label).not.toContain('Opus 5, Fast');
  });

  test('a mode-only agent still names its mode, since that is the only select there is', () => {
    render(
      <ThreadView
        info={makeInfo({
          status: 'ready',
          configOptions: [
            {
              id: 'permission',
              name: 'Permission mode',
              category: 'mode',
              type: 'select',
              currentValue: 'bypassPermissions',
              options: [
                { value: 'default', name: 'Default' },
                { value: 'bypassPermissions', name: 'Bypass permissions' },
              ],
            },
          ],
        })}
      />,
    );
    const trigger = screen.getByRole('button', { name: /^Agent settings/ });
    expect(textWithoutIcons(trigger)).toBe('Bypass permissions');
    expect(trigger.getAttribute('aria-label')).toBe('Agent settings — Claude, Bypass permissions');
  });
});

describe('ThreadView agent settings (disable, not hide)', () => {
  async function settingsMenuText(info: ThreadInfo): Promise<string> {
    render(<ThreadView info={info} />);
    const trigger = screen.getByTestId('agent-thread-settings');
    expect(trigger.hasAttribute('aria-disabled')).toBe(false);
    await userEvent.click(trigger);
    return (await screen.findByTestId('agent-thread-settings-popover')).textContent ?? '';
  }

  test('an agent with nothing to configure keeps the trigger, and its menu gives the reason', async () => {
    expect(await settingsMenuText(makeInfo({ status: 'ready' }))).toContain(
      "Claude Agent doesn't offer any settings to adjust",
    );
  });

  test("before the session settles the reason says 'not yet', not 'none'", async () => {
    expect(await settingsMenuText(makeInfo({ status: 'spawning' }))).toContain(
      "Claude Agent hasn't reported its settings yet",
    );
  });

  test.each([
    [false, "Claude Agent hasn't reported its settings yet"],
    [true, "Claude Agent doesn't offer any settings to adjust"],
  ] as const)(
    'an approval shows the settings reason for an active turn of %s',
    async (turnActive, reason) => {
      model = makeModel({ turnActive });
      expect(await settingsMenuText(makeInfo({ status: 'awaiting_permission' }))).toContain(reason);
    },
  );

  test("an exited thread that never advertised settings reads 'none', not 'not yet'", async () => {
    expect(await settingsMenuText(makeInfo({ status: 'exited' }))).toContain(
      "Claude Agent doesn't offer any settings to adjust",
    );
  });
});

describe('ThreadView permission posture badge', () => {
  test('a verified autonomous agent warns that prompts cannot be added', () => {
    render(
      <ThreadView
        info={makeInfo({ agent: { id: 'pi-acp', name: 'pi ACP', source: 'registry' } })}
      />,
    );
    const badge = screen.getByTestId('agent-thread-posture');
    expect(badge.closest('[role="img"]')?.getAttribute('aria-label')).toContain(
      'acts without asking',
    );
  });

  test('every milder posture renders no badge — those signals live elsewhere', () => {
    const { unmount: unmountAsks } = render(
      <ThreadView
        info={makeInfo({ agent: { id: 'claude-acp', name: 'Claude Agent', source: 'registry' } })}
      />,
    );
    expect(screen.queryByTestId('agent-thread-posture')).toBeNull();
    unmountAsks();

    const { unmount: unmountModes } = render(
      <ThreadView
        info={makeInfo({
          agent: { id: 'someagent', name: 'Some Agent', source: 'registry' },
          modes: {
            currentModeId: 'agent',
            availableModes: [
              { id: 'agent', name: 'Agent (full access)' },
              { id: 'plan', name: 'Plan' },
            ],
          },
        })}
      />,
    );
    expect(screen.queryByTestId('agent-thread-posture')).toBeNull();
    unmountModes();

    render(<ThreadView info={makeInfo()} />);
    expect(screen.queryByTestId('agent-thread-posture')).toBeNull();
  });
});

describe('ThreadView permissions', () => {
  test('leaves the keyboard in the page you are typing in', () => {
    model = makeModel();
    const inPage = (status: ThreadInfo['status']) => (
      <>
        <textarea aria-label="Page" />
        <ThreadView info={makeInfo({ status })} />
      </>
    );
    const { rerender } = render(inPage('running'));
    screen.getByRole('textbox', { name: 'Page' }).focus();

    model = makeModel({ items: [permission()] });
    rerender(inPage('awaiting_permission'));

    expect(screen.getByTestId('agent-thread-permission-allow')).toBeVisible();
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Page' }));
  });

  test('both approval answers fit inside a narrow chat card', async () => {
    const allow = 'Yes, update the release notes with these results';
    const deny = 'No, leave the notes alone and show me a summary';
    model = makeModel({
      items: [
        permission({
          title: 'Update the release notes?',
          options: [
            { optionId: 'yes', name: allow, kind: 'allow_once' },
            { optionId: 'no', name: deny, kind: 'reject_once' },
          ],
        }),
      ],
    });
    render(
      <div style={{ width: 280, height: 500 }}>
        <ThreadView info={makeInfo({ status: 'awaiting_permission' })} />
      </div>,
    );
    const card = screen.getByTestId('agent-thread-permission');
    await document.fonts.ready;
    for (const name of [deny, allow]) {
      const button = within(card).getByRole('button', { name });
      const text = document.createRange();
      text.selectNodeContents(button);
      const bounds = text.getBoundingClientRect();
      expect.soft(bounds.right).toBeLessThanOrEqual(card.getBoundingClientRect().right);
      expect.soft(bounds.height).toBeLessThanOrEqual(button.clientHeight);
      await userEvent.click(button);
    }
    expect(respondPermission.mock.calls).toEqual(
      ['no', 'yes'].map((optionId) => ['thread-1', 'r1', { kind: 'selected', optionId }]),
    );
  });

  test('more than two answers stack with the one-time allow first and the refusal last, and each sends its own', async () => {
    model = makeModel({
      items: [
        permission({
          options: [
            { optionId: 'forever', name: "Allow and Don't Ask Again", kind: 'allow_always' },
            { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
            { optionId: 'session', name: 'Allow for This Session', kind: 'allow_always' },
            { optionId: 'no', name: 'Decline', kind: 'reject_once' },
          ],
        }),
      ],
    });
    render(<ThreadView info={makeInfo({ status: 'awaiting_permission' })} />);

    const answers = within(screen.getByTestId('agent-thread-permission-stack')).getAllByRole(
      'button',
    );
    expect(answers.map((answer) => answer.textContent)).toEqual([
      'Allow',
      "Allow and Don't Ask Again",
      'Allow for This Session',
      'Decline',
    ]);
    for (const answer of answers) await userEvent.click(answer);
    expect(respondPermission.mock.calls).toEqual(
      ['yes', 'forever', 'session', 'no'].map((optionId) => [
        'thread-1',
        'r1',
        { kind: 'selected', optionId },
      ]),
    );
  });

  test('stacks even when the extra option is a second allow with no reject', async () => {
    model = makeModel({
      items: [
        permission({
          options: [
            { optionId: 'once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'always', name: 'Allow for This Session', kind: 'allow_always' },
          ],
        }),
      ],
    });
    render(<ThreadView info={makeInfo({ status: 'awaiting_permission' })} />);
    expect(screen.getByTestId('agent-thread-permission-stack')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Allow for This Session' })).toBeDefined();
    const deny = screen.getByTestId('agent-thread-permission-deny');
    expect(deny.textContent).toBe('Deny');
    await userEvent.click(deny);
    expect(respondPermission).toHaveBeenCalledWith('thread-1', 'r1', { kind: 'cancelled' });
  });

  test('stacks two reject options with no allow so the escalating refusal is reachable', () => {
    model = makeModel({
      items: [
        permission({
          options: [
            { optionId: 'no', name: 'Reject', kind: 'reject_once' },
            { optionId: 'stop', name: 'Reject and Stop Session', kind: 'reject_always' },
          ],
        }),
      ],
    });
    render(<ThreadView info={makeInfo({ status: 'awaiting_permission' })} />);
    expect(screen.getByTestId('agent-thread-permission-stack')).toBeDefined();
    expect(screen.getByTestId('agent-thread-permission-deny').textContent).toBe('Reject');
    expect(screen.getByRole('button', { name: 'Reject and Stop Session' })).toBeDefined();
  });

  test('adds an explicit Deny when the agent offers no reject option, wired to the cancelled outcome', async () => {
    model = makeModel({ items: [permission()] });
    render(<ThreadView info={makeInfo({ status: 'awaiting_permission' })} />);
    await userEvent.click(screen.getByTestId('agent-thread-permission-deny'));
    expect(respondPermission).toHaveBeenCalledWith('thread-1', 'r1', { kind: 'cancelled' });
  });

  test("answers with the agent's own reject option rather than a second Deny", async () => {
    model = makeModel({
      items: [
        permission({
          options: [
            { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
            { optionId: 'no', name: 'Reject', kind: 'reject_once' },
          ],
        }),
      ],
    });
    render(<ThreadView info={makeInfo({ status: 'awaiting_permission' })} />);
    const deny = screen.getByTestId('agent-thread-permission-deny');
    expect(deny.textContent).toBe('Reject');
    await userEvent.click(deny);
    expect(respondPermission).toHaveBeenCalledWith('thread-1', 'r1', {
      kind: 'selected',
      optionId: 'no',
    });
  });

  test('an unresolved request on a dead turn renders inert (no buttons)', () => {
    model = makeModel({ items: [permission()], turnActive: false });
    render(<ThreadView info={makeInfo({ status: 'exited' })} />);
    const card = screen.getByTestId('agent-thread-permission');
    expect(card.querySelector('button')).toBeNull();
    expect(card.textContent).toContain('no longer active');
  });
});

describe('ThreadView status + usage', () => {
  test('the context ring shows once the agent says how much of its context is used, as a percentage and compact counts', () => {
    model = makeModel();
    const { rerender } = render(<ThreadView info={makeInfo({ status: 'ready' })} />);
    expect(screen.queryByTestId('agent-thread-usage')).toBeNull();

    model = makeModel({ tokenUsage: { used: 500, size: undefined } });
    rerender(<ThreadView info={makeInfo({ status: 'ready' })} />);
    expect(screen.queryByTestId('agent-thread-usage')).toBeNull();

    model = makeModel({ tokenUsage: { used: 12_345, size: 200_000 } });
    rerender(<ThreadView info={makeInfo({ status: 'ready' })} />);
    const label = screen.getByTestId('agent-thread-usage').getAttribute('aria-label') ?? '';
    expect(label).toContain('6%');
    expect(label).toContain('12k');
    expect(label).toContain('200k');
    screen.getByTestId('agent-thread-usage').focus();
    model = makeModel();
    rerender(<ThreadView info={makeInfo({ status: 'ready' })} />);
    expect(document.activeElement).toBe(screen.getByTestId('agent-thread-composer'));
  });
});

describe('ThreadView message queue', () => {
  test('mid-turn the action slot holds Stop until a draft exists, then yields to Send', () => {
    model = makeModel({ turnActive: true });
    render(<ThreadView info={makeInfo({ status: 'running' })} />);

    expect(screen.getByTestId('agent-thread-cancel')).toBeTruthy();
    expect(screen.queryByTestId('agent-thread-send')).toBeNull();

    fireEvent.change(screen.getByTestId('agent-thread-composer'), {
      target: { value: 'queued while running' },
    });

    expect(screen.queryByTestId('agent-thread-cancel')).toBeNull();
    const send = screen.getByTestId('agent-thread-send');
    expect(send.getAttribute('aria-label')).toBe('Queue message');
    expect((send as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(send);
    expect(prompt).toHaveBeenCalledWith('thread-1', 'queued while running', undefined);
  });

  test('Escape in the composer cancels the turn and keeps the draft; Escape elsewhere does not', () => {
    model = makeModel({ turnActive: true });
    render(<ThreadView info={makeInfo({ status: 'running' })} />);

    const composer = screen.getByTestId('agent-thread-composer');
    fireEvent.change(composer, { target: { value: 'typed mid-turn' } });
    expect(screen.queryByTestId('agent-thread-cancel')).toBeNull();

    fireEvent.keyDown(screen.getByTestId('agent-thread-transcript'), { key: 'Escape' });
    expect(cancel).not.toHaveBeenCalled();

    fireEvent.keyDown(composer, { key: 'Escape' });
    expect(cancel).toHaveBeenCalledWith('thread-1');
    expect((composer as HTMLTextAreaElement).value).toBe('typed mid-turn');
  });

  test('a pending cancel keeps saying Stopping as you type, and Escape does not ask again', () => {
    model = makeModel({ turnActive: true });
    render(<ThreadView info={makeInfo({ status: 'running' })} />);

    fireEvent.click(screen.getByTestId('agent-thread-cancel'));
    fireEvent.change(screen.getByTestId('agent-thread-composer'), {
      target: { value: 'typed while stopping' },
    });

    const stopping = screen.getByTestId('agent-thread-cancel');
    expect(stopping.getAttribute('aria-label')).toBe('Stopping');
    expect((stopping as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByTestId('agent-thread-send')).toBeNull();

    fireEvent.keyDown(screen.getByTestId('agent-thread-composer'), { key: 'Escape' });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  test('outside a turn there is only Send, disabled by an empty draft and not said to queue, and Escape cancels nothing', async () => {
    model = makeModel({ turnActive: false });
    render(<ThreadView info={makeInfo({ status: 'ready' })} />);

    expect(screen.queryByTestId('agent-thread-cancel')).toBeNull();
    const send = screen.getByTestId('agent-thread-send');
    expect(send.getAttribute('aria-label')).toBe('Send');
    expect((send as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByTestId('agent-thread-composer'), {
      target: { value: 'idle send' },
    });
    expect((screen.getByTestId('agent-thread-send') as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByTestId('agent-thread-steer')).toBeNull();
    await restOnComposerControl(screen.getByTestId('agent-thread-send'));
    expect(screen.queryByRole('tooltip')).toBeNull();

    fireEvent.keyDown(screen.getByTestId('agent-thread-composer'), { key: 'Escape' });
    expect(cancel).not.toHaveBeenCalled();
  });

  test('Stop advertises the Escape shortcut, which cancels the turn with nothing typed', async () => {
    model = makeModel({ turnActive: true });
    render(<ThreadView info={makeInfo({ status: 'running' })} />);

    await restOnComposerControl(screen.getByTestId('agent-thread-cancel'));

    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip.textContent).toContain('Esc');

    fireEvent.keyDown(screen.getByTestId('agent-thread-composer'), { key: 'Escape' });
    expect(cancel).toHaveBeenCalledWith('thread-1');
  });

  test('queued messages render between transcript and composer with a remove control', () => {
    model = makeModel({ turnActive: true });
    render(
      <ThreadView
        info={makeInfo({
          status: 'running',
          queue: [
            { id: 'q1', content: 'first queued', ts: 1 },
            { id: 'q2', content: 'second queued', ts: 2 },
          ],
        })}
      />,
    );

    const rows = screen.getAllByTestId('agent-thread-queued');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('first queued');
    expect(rows[1]?.textContent).toContain('second queued');

    const firstRow = rows[0];
    if (firstRow === undefined) throw new Error('missing queue row');
    fireEvent.click(within(firstRow).getByTestId('agent-thread-queued-remove'));
    expect(removeQueued).toHaveBeenCalledWith('thread-1', 'q1');
  });

  test('Escape abandons the edit without sending anything or stopping the run, and ends its pause', () => {
    model = makeModel({ turnActive: true });
    render(
      <ThreadView
        info={makeInfo({
          status: 'running',
          queue: [{ id: 'q1', content: 'keep me', ts: 1 }],
        })}
      />,
    );

    fireEvent.click(screen.getByTestId('agent-thread-queued-edit'));
    const input = screen.getByTestId('agent-thread-queued-input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'discarded' } });
    fireEvent.keyDown(input, { key: 'Escape' });

    expect(editQueued).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    expect(holdQueued).toHaveBeenLastCalledWith('thread-1', 'q1', false, 'edit');
    expect(screen.queryByTestId('agent-thread-queued-input')).toBeNull();
    expect(screen.getByTestId('agent-thread-queued').textContent).toContain('keep me');
  });
});

describe('ThreadView thought collapse', () => {
  const thought = {
    kind: 'message' as const,
    role: 'thought' as const,
    text: 'First thought line\nLast thought line',
    messageId: 'default',
    turn: 1,
    sentAt: 2,
  };

  test('collapsed by default with a tail-line preview while streaming', () => {
    model = makeModel({ turnActive: true, items: [thought] });
    render(<ThreadView info={makeInfo({ status: 'running' })} />);

    const toggle = screen.getByTestId('agent-thread-thought-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('Last thought line');
    expect(toggle.textContent).not.toContain('First thought line');
    expect(screen.getByTestId('agent-thread-thought').textContent).not.toContain(
      'First thought line',
    );
  });

  test('settled preview is the head line; expanding reveals the full text', async () => {
    model = makeModel({ turnActive: false, items: [thought] });
    render(<ThreadView info={makeInfo({ status: 'ready' })} />);

    const toggle = screen.getByTestId('agent-thread-thought-toggle');
    expect(toggle.textContent).toContain('First thought line');

    await userEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const block = screen.getByTestId('agent-thread-thought');
    expect(block.textContent).toContain('First thought line');
    expect(block.textContent).toContain('Last thought line');
  });
});

describe('ThreadView steer now', () => {
  test.each([
    { meanwhile: 'a file is attached', typed: 'Read the first file instead', left: '' },
    {
      meanwhile: 'the words are changed',
      typed: 'Read the second file instead',
      left: 'Read the second file instead',
    },
  ])(
    'Steer now clears sent attachments when $meanwhile before the steer is confirmed',
    async ({ typed, left }) => {
      window.okDesktop = {
        config: { mode: 'editor', projectKind: 'local' },
        getPathForFile: (file: File) => `/Downloads/${file.name}`,
        chatAttachments: stagingBridge(),
      } as unknown as OkDesktopBridge;
      onTestFinished(() => {
        delete window.okDesktop;
      });
      let acknowledge = () => {};
      ({ promise: steerAcknowledgement, resolve: acknowledge } = Promise.withResolvers<void>());
      model = makeModel({ turnActive: true });
      render(
        <ThreadView info={makeInfo({ status: 'running', promptCapabilities: { image: true } })} />,
      );
      const composer = screen.getByTestId('agent-thread-composer');
      pasteFilesOn(composer, [new File(['x'], 'sent.pdf', { type: 'application/pdf' })]);
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Remove sent.pdf' })).toBeDefined(),
      );
      fireEvent.change(composer, { target: { value: 'Read the first file instead' } });
      fireEvent.click(screen.getByTestId('agent-thread-steer'));
      await waitFor(() =>
        expect(steer).toHaveBeenCalledWith('thread-1', 'Read the first file instead', [
          expect.objectContaining({ path: stagedPathOf('sent.pdf') }),
        ]),
      );
      pasteFilesOn(composer, [new File(['y'], 'next.pdf', { type: 'application/pdf' })]);
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Remove next.pdf' })).toBeDefined(),
      );
      fireEvent.change(composer, { target: { value: typed } });
      acknowledge();
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'Remove sent.pdf' })).toBeNull(),
      );
      expect(screen.getByRole('button', { name: 'Remove next.pdf' })).toBeDefined();
      expect(composer).toHaveValue(left);
    },
  );

  test.each([
    ['agent-thread-steer', 'agent-thread-steer'],
    ['agent-thread-steer', 'agent-thread-send'],
    ['agent-thread-send', 'agent-thread-steer'],
  ])(
    'a file goes out once when %s and then %s is pressed before the answer',
    async (first, second) => {
      window.okDesktop = {
        config: { mode: 'editor', projectKind: 'local' },
        getPathForFile: (file: File) => `/Downloads/${file.name}`,
        chatAttachments: stagingBridge(),
      } as unknown as OkDesktopBridge;
      onTestFinished(() => {
        delete window.okDesktop;
      });
      let acknowledge = () => {};
      ({ promise: steerAcknowledgement, resolve: acknowledge } = Promise.withResolvers<void>());
      promptAcknowledgement = steerAcknowledgement;
      model = makeModel({ turnActive: true });
      render(
        <ThreadView
          info={makeInfo({
            status: 'running',
            promptCapabilities: { image: true },
            attachmentDraftId: '11111111-2222-4333-8444-555555555555',
          })}
        />,
      );
      const composer = screen.getByTestId('agent-thread-composer');
      pasteFilesOn(composer, [new File(['x'], 'sent.pdf', { type: 'application/pdf' })]);
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Remove sent.pdf' })).toBeDefined(),
      );
      fireEvent.change(composer, { target: { value: 'Read this file' } });
      const sent = () => [...steer.mock.calls, ...prompt.mock.calls];

      fireEvent.click(screen.getByTestId(first));
      await waitFor(() => expect(sent()).toHaveLength(1));
      fireEvent.click(screen.getByTestId(second));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve));
      });
      acknowledge();

      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'Remove sent.pdf' })).toBeNull(),
      );
      expect(sent()).toHaveLength(1);
    },
  );

  test('mid-turn with a draft, Steer now sends the correction and clears the composer', async () => {
    model = makeModel({ turnActive: true });
    render(<ThreadView info={makeInfo({ status: 'running', steerMode: 'into-turn' })} />);

    expect(screen.queryByTestId('agent-thread-steer')).toBeNull();

    const composer = screen.getByTestId('agent-thread-composer') as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: '  actually, do this instead  ' } });

    expect(screen.getByTestId('agent-thread-send').getAttribute('aria-label')).toBe(
      'Queue message',
    );
    const steerButton = screen.getByTestId('agent-thread-steer');
    expect(steerButton.getAttribute('aria-label')).toBe('Steer now');

    fireEvent.click(steerButton);
    expect(steer).toHaveBeenCalledWith('thread-1', 'actually, do this instead', undefined);
    expect(prompt).not.toHaveBeenCalled();
    await waitFor(() => expect(composer.value).toBe(''));
  });

  test('Enter still queues — steering is only ever an explicit click', () => {
    model = makeModel({ turnActive: true });
    render(<ThreadView info={makeInfo({ status: 'running' })} />);

    const composer = screen.getByTestId('agent-thread-composer');
    fireEvent.change(composer, { target: { value: 'queue me' } });
    fireEvent.keyDown(composer, { key: 'Enter' });

    expect(prompt).toHaveBeenCalledWith('thread-1', 'queue me', undefined);
    expect(steer).not.toHaveBeenCalled();
  });

  test('a parked steer shows the waiting strip with the correction previewed', () => {
    model = makeModel({ turnActive: true });
    render(
      <ThreadView
        info={makeInfo({ status: 'running', steer: { content: 'use the other API', ts: 1 } })}
      />,
    );

    const strip = screen.getByTestId('agent-thread-steer-pending');
    expect(strip.textContent).toContain('waiting for the current run to stop');
    expect(strip.textContent).toContain('use the other API');
  });
});

describe('ThreadView queued-message holds', () => {
  const oneQueued = (content = 'original text', held?: boolean) =>
    makeInfo({
      status: 'running',
      queue: [{ id: 'q1', content, ts: 1, ...(held === undefined ? {} : { held }) }],
    });

  test('opening the editor pauses the row so the run cannot take it, and cancelling ends only that pause', () => {
    model = makeModel({ turnActive: true });
    render(<ThreadView info={oneQueued()} />);

    fireEvent.click(screen.getByTestId('agent-thread-queued-edit'));
    expect(holdQueued).toHaveBeenLastCalledWith('thread-1', 'q1', true, 'edit');
    fireEvent.click(screen.getByTestId('agent-thread-queued-cancel-edit'));

    expect(holdQueued).toHaveBeenLastCalledWith('thread-1', 'q1', false, 'edit');
    expect(editQueued).not.toHaveBeenCalled();
  });

  test('saving changed text resubmits through the edit; the server clears the hold', () => {
    model = makeModel({ turnActive: true });
    render(<ThreadView info={oneQueued()} />);

    fireEvent.click(screen.getByTestId('agent-thread-queued-edit'));
    expect(screen.getByTestId('agent-thread-queued-input')).toHaveValue('original text');
    fireEvent.change(screen.getByTestId('agent-thread-queued-input'), {
      target: { value: 'sharper text' },
    });
    fireEvent.keyDown(screen.getByTestId('agent-thread-queued-input'), { key: 'Enter' });

    expect(editQueued).toHaveBeenCalledWith('thread-1', 'q1', 'sharper text');
    expect(holdQueued).toHaveBeenCalledTimes(1);
    expect(holdQueued).toHaveBeenCalledWith('thread-1', 'q1', true, 'edit');
    expect(screen.queryByTestId('agent-thread-queued-input')).toBeNull();
    expect(screen.getByTestId('agent-thread-queued')).toBeTruthy();
  });

  test.each([
    ['unchanged', 'original text'],
    ['emptied', ''],
  ])('saving %s text just ends the edit pause and keeps the message', (_, value) => {
    model = makeModel({ turnActive: true });
    render(<ThreadView info={oneQueued()} />);

    fireEvent.click(screen.getByTestId('agent-thread-queued-edit'));
    fireEvent.change(screen.getByTestId('agent-thread-queued-input'), { target: { value } });
    fireEvent.keyDown(screen.getByTestId('agent-thread-queued-input'), { key: 'Enter' });

    expect(editQueued).not.toHaveBeenCalled();
    expect(removeQueued).not.toHaveBeenCalled();
    expect(holdQueued).toHaveBeenLastCalledWith('thread-1', 'q1', false, 'edit');
    expect(screen.getByTestId('agent-thread-queued')).toHaveTextContent('original text');
  });

  test('a held row says so and can be released or sent now; an ordinary row says neither', () => {
    model = makeModel({ turnActive: true });
    const { rerender } = render(<ThreadView info={oneQueued()} />);
    expect(screen.getByTestId('agent-thread-queued').textContent).not.toContain('Held');
    expect(screen.queryByTestId('agent-thread-queued-release')).toBeNull();

    rerender(<ThreadView info={oneQueued('parked text', true)} />);
    const row = screen.getByTestId('agent-thread-queued');
    expect(row.textContent).toContain('Held');
    fireEvent.click(within(row).getByRole('button', { name: /^Release/ }));
    expect(holdQueued).toHaveBeenCalledWith('thread-1', 'q1', false);

    fireEvent.click(within(row).getByTestId('agent-thread-queued-send-now'));
    expect(sendQueuedNow).toHaveBeenCalledWith('thread-1', 'q1');
    expect(holdQueued).toHaveBeenCalledTimes(1);
  });

  test('mid-turn, Send now on a queued row jumps it ahead of the run', () => {
    model = makeModel({ turnActive: true });
    render(<ThreadView info={oneQueued('jump me')} />);

    fireEvent.click(screen.getByTestId('agent-thread-queued-send-now'));
    expect(sendQueuedNow).toHaveBeenCalledWith('thread-1', 'q1');
    expect(steer).not.toHaveBeenCalled();
    expect(removeQueued).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });

  test('with no run to interrupt, a held row only offers its release', () => {
    model = makeModel({ turnActive: false });
    render(
      <ThreadView
        info={makeInfo({
          status: 'ready',
          queue: [{ id: 'q1', content: 'parked text', ts: 1, held: true }],
        })}
      />,
    );

    expect(screen.queryByTestId('agent-thread-queued-send-now')).toBeNull();
    expect(screen.getByTestId('agent-thread-queued-release')).toBeTruthy();
  });

  test.each([
    ['already-sent', 'That message already went out. Your edit is in the message box.'],
    ['unconfirmed', 'There was a problem saving your edit. The text is in the message box.'],
  ] as const)(
    'an edit answered "%s" puts its text in the message box and says so',
    async (answer, title) => {
      renderWithI18n(<BaseToaster />);
      editQueuedResult = Promise.resolve(answer);
      model = makeModel({ turnActive: true });
      render(<ThreadView info={oneQueued()} />);

      fireEvent.click(screen.getByTestId('agent-thread-queued-edit'));
      fireEvent.change(screen.getByTestId('agent-thread-queued-input'), {
        target: { value: 'sharper text' },
      });
      fireEvent.keyDown(screen.getByTestId('agent-thread-queued-input'), { key: 'Enter' });

      await vi.waitFor(() => expect(shownErrors()).toMatchObject([{ title }]));
      expect(screen.getByTestId('agent-thread-composer')).toHaveValue('sharper text');
    },
  );
});

describe('ThreadView send-vs-queue labelling', () => {
  test.for([
    { status: 'running', held: [false], says: 'sends when this run finishes', releases: 0 },
    { status: 'running', held: [true, false], says: 'held messages wait until', releases: 1 },
    { status: 'error', held: [false], says: 'once the agent is running again', releases: 0 },
    { status: 'error', held: [true, true], says: 'each sends only when you release', releases: 2 },
    { status: 'exited', held: [true, false], says: 'Not sent — the agent stopped', releases: 0 },
  ] as const)(
    'in a chat that is $status, a queue with held messages $held says when they go out: $says',
    ({ status, held, says, releases }) => {
      model = makeModel({ turnActive: status === 'running' });
      const queue = held.map((isHeld, index) => ({
        id: `q${index}`,
        content: `message ${index}`,
        ts: index,
        ...(isHeld ? { held: true } : {}),
      }));
      render(<ThreadView info={makeInfo({ status, queue })} />);

      expect(heading()).toContain(says);
      expect(screen.queryAllByTestId('agent-thread-queued-release')).toHaveLength(releases);
      expect(screen.getAllByTestId('agent-thread-queued-remove')).toHaveLength(held.length);
    },
  );

  const heading = () => screen.getByTestId('agent-thread-queue-heading').textContent ?? '';
  const runningWith = (content: string, held?: true) =>
    makeInfo({
      status: 'running',
      queue: [{ id: 'q1', content, ts: 1, ...(held === undefined ? {} : { held }) }],
    });

  test('editing a queued message keeps the queued heading while the server pauses it', () => {
    model = makeModel({ turnActive: true });
    const { rerender } = render(<ThreadView info={runningWith('edit me')} />);

    fireEvent.click(screen.getByTestId('agent-thread-queued-edit'));
    rerender(<ThreadView info={runningWith('edit me', true)} />);

    expect(heading()).toContain('sends when this run finishes');
  });

  test('editing a held message keeps the held heading', () => {
    model = makeModel({ turnActive: true });
    render(<ThreadView info={runningWith('parked', true)} />);

    fireEvent.click(screen.getByTestId('agent-thread-queued-edit'));

    expect(heading()).toContain('each sends only when you release it');
  });

  test('mid-turn the action button explains that it queues', async () => {
    model = makeModel({ turnActive: true });
    render(<ThreadView info={makeInfo({ status: 'running' })} />);

    fireEvent.change(screen.getByTestId('agent-thread-composer'), {
      target: { value: 'queued while running' },
    });

    const send = screen.getByTestId('agent-thread-send');
    await restOnComposerControl(send);
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip.textContent).toContain('Queues behind the running turn');
  });
});

describe('ThreadView retry', () => {
  function failureNotice(
    reason: 'auth-required' | 'connect' | 'session-setup' | 'prompt',
  ): Extract<RenderedItem, { kind: 'notice' }> {
    return {
      kind: 'notice',
      text: '',
      tone: 'error',
      failure: { reason, agentMessage: 'harness not installed' },
      attempts: 1,
    };
  }

  test('a retry the agent fails is left to the thread notice, with no toast and no second message', async () => {
    const toastWrites = await observeToastWrites();
    retryThread.mockRejectedValueOnce(
      new ThreadRetryError('spawn-failed', 'harness not installed'),
    );
    model = makeModel({ turnActive: false, items: [failureNotice('connect')] });
    render(<ThreadView info={makeInfo({ status: 'error' })} />);

    await userEvent.click(screen.getByTestId('agent-thread-retry'));
    await waitFor(() =>
      expect(screen.getByTestId('agent-thread-retry').hasAttribute('disabled')).toBe(false),
    );
    expect(screen.getByTestId('agent-thread-notice').textContent).toContain(
      "Claude couldn't start.",
    );
    expect(screen.queryByTestId('agent-thread-retry-failed')).toBeNull();
    expect(toastWrites()).toEqual([]);
  });

  test('a retry that never reaches the agent says so in the pane, with the detail behind a disclosure and no toast', async () => {
    const toastWrites = await observeToastWrites();
    retryThread.mockRejectedValueOnce(
      new ThreadRetryError('install-failed', 'agent registry unavailable: fetch failed'),
    );
    model = makeModel({ turnActive: false, items: [failureNotice('connect')] });
    render(<ThreadView info={makeInfo({ status: 'error' })} />);

    await userEvent.click(screen.getByTestId('agent-thread-retry'));
    const failed = await screen.findByTestId('agent-thread-retry-failed');
    const alerts = within(failed).getAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.textContent).toBe("Couldn't restart Claude.");
    expect(failed.textContent).not.toContain('fetch failed');
    await userEvent.click(within(failed).getByRole('button', { name: 'Show details' }));
    expect(screen.getByTestId('agent-thread-retry-failed-details').textContent).toBe(
      'agent registry unavailable: fetch failed',
    );
    expect(toastWrites()).toEqual([]);

    retryThread.mockReturnValueOnce(new Promise(() => {}));
    await userEvent.click(screen.getByTestId('agent-thread-retry'));
    expect(screen.queryByTestId('agent-thread-retry-failed')).toBeNull();
  });

  test('a retry rejection that lands after the thread moved on never surfaces when the thread fails again', async () => {
    const toastWrites = await observeToastWrites();
    const { promise: pendingRetry, reject: rejectRetry } = Promise.withResolvers<ThreadInfo>();
    retryThread.mockReturnValueOnce(pendingRetry);
    model = makeModel({ turnActive: false, items: [failureNotice('connect')] });
    const view = render(<ThreadView info={makeInfo({ status: 'error' })} />);

    await userEvent.click(screen.getByTestId('agent-thread-retry'));
    view.rerender(<ThreadView info={makeInfo({ status: 'spawning' })} />);
    await act(async () => {
      rejectRetry(new ThreadRetryError('timeout', 'retry timed out'));
    });
    view.rerender(<ThreadView info={makeInfo({ status: 'error' })} />);

    await waitFor(() =>
      expect(screen.getByTestId('agent-thread-retry').hasAttribute('disabled')).toBe(false),
    );
    expect(screen.queryByTestId('agent-thread-retry-failed')).toBeNull();
    expect(toastWrites()).toEqual([]);
  });

  test('a message stranded by a sign-in failure comes back once the thread can send again', async () => {
    model = makeModel({
      turnActive: false,
      items: [
        { kind: 'message', role: 'user', text: 'summarise the standup', messageId: 'u1' },
        failureNotice('auth-required'),
      ],
    });
    render(<ThreadView info={makeInfo({ status: 'ready' })} />);

    const composer = screen.getByTestId('agent-thread-composer') as HTMLTextAreaElement;
    expect(composer.value).toBe('');

    await userEvent.click(screen.getByTestId('agent-thread-restore'));

    expect(composer.value).toBe('summarise the standup');
    expect(screen.queryByTestId('agent-thread-user-message')).toBeNull();
    expect(screen.queryByTestId('agent-thread-notice')).toBeNull();
  });

  test('a thread still parked on sign-in is not offered a resend it cannot deliver', () => {
    model = makeModel({
      turnActive: false,
      items: [
        { kind: 'message', role: 'user', text: 'summarise the standup', messageId: 'u1' },
        failureNotice('auth-required'),
      ],
    });
    render(<ThreadView info={makeInfo({ status: 'auth_required' })} />);

    expect(screen.queryByTestId('agent-thread-restore')).toBeNull();
    expect(screen.getByTestId('agent-thread-notice')).toBeVisible();
  });

  test('only the last prompt failure carries the button, seeds from nearest, and hides only the reverted pair', async () => {
    model = makeModel({
      turnActive: false,
      items: [
        { kind: 'message', role: 'user', text: 'first try', messageId: 'u1' },
        failureNotice('prompt'),
        { kind: 'message', role: 'user', text: 'second try', messageId: 'u2' },
        failureNotice('prompt'),
      ],
    });
    render(<ThreadView info={makeInfo({ status: 'error' })} />);

    const buttons = screen.getAllByTestId('agent-thread-restore');
    expect(buttons).toHaveLength(1);
    expect(screen.getAllByTestId('agent-thread-user-message')).toHaveLength(2);
    expect(screen.getAllByTestId('agent-thread-notice')).toHaveLength(2);

    const composer = screen.getByTestId('agent-thread-composer') as HTMLTextAreaElement;
    const button = buttons[0];
    if (!button) throw new Error('restore button missing');
    await userEvent.click(button);

    expect(composer.value).toBe('second try');
    const users = screen.getAllByTestId('agent-thread-user-message');
    expect(users).toHaveLength(1);
    expect(users[0]?.textContent).toContain('first try');
    expect(screen.getAllByTestId('agent-thread-notice')).toHaveLength(1);
  });

  test('after Edit-and-resend the composer is usable — Send button becomes enabled and can send', async () => {
    const promptFn = prompt as ReturnType<typeof vi.fn>;
    promptFn.mockClear();
    model = makeModel({
      turnActive: false,
      items: [
        { kind: 'message', role: 'user', text: 'give me a haiku', messageId: 'u1' },
        failureNotice('prompt'),
      ],
    });
    render(<ThreadView info={makeInfo({ status: 'error' })} />);

    const send = screen.getByTestId('agent-thread-send');
    expect(send.hasAttribute('disabled')).toBe(true);

    await userEvent.click(screen.getByTestId('agent-thread-restore'));

    const composer = screen.getByTestId('agent-thread-composer') as HTMLTextAreaElement;
    expect(composer.value).toBe('give me a haiku');
    expect(send.hasAttribute('disabled')).toBe(false);

    await userEvent.click(send);
    expect(promptFn).toHaveBeenCalledWith('thread-1', 'give me a haiku', undefined);
  });

  test('an exited or archived thread offers no Edit and resend, and an archived one no Retry', () => {
    model = makeModel({
      turnActive: false,
      items: [
        { kind: 'message', role: 'user', text: 'give me a haiku', messageId: 'u1' },
        failureNotice('prompt'),
        failureNotice('session-setup'),
      ],
    });
    const { rerender } = render(<ThreadView info={makeInfo({ status: 'exited' })} />);
    expect(screen.getAllByTestId('agent-thread-notice')).toHaveLength(2);
    expect(screen.queryByTestId('agent-thread-restore')).toBeNull();

    rerender(<ThreadView info={makeInfo({ status: 'error', archived: true })} />);
    expect(screen.getAllByTestId('agent-thread-notice')).toHaveLength(2);
    expect(screen.queryByTestId('agent-thread-restore')).toBeNull();
    expect(screen.queryByTestId('agent-thread-retry')).toBeNull();
  });

  test('an attachment-only failed prompt does not restore text from an earlier turn', async () => {
    model = makeModel({
      turnActive: false,
      items: [
        { kind: 'message', role: 'user', text: 'earlier unrelated turn', messageId: 'u1' },
        { kind: 'message', role: 'agent', text: 'ok', messageId: 'a1', turn: 1, sentAt: 2 },
        { kind: 'message', role: 'user', text: '', messageId: 'u2' },
        failureNotice('prompt'),
      ],
    });
    render(<ThreadView info={makeInfo({ status: 'error' })} />);

    const composer = screen.getByTestId('agent-thread-composer') as HTMLTextAreaElement;
    await userEvent.click(screen.getByTestId('agent-thread-restore'));
    expect(composer.value).toBe('');
  });

  test('only the last startup failure carries the button', () => {
    model = makeModel({
      turnActive: false,
      items: [failureNotice('connect'), failureNotice('session-setup')],
    });
    render(<ThreadView info={makeInfo({ status: 'auth_required' })} />);

    expect(screen.getAllByTestId('agent-thread-notice')).toHaveLength(2);
    const buttons = screen.getAllByTestId('agent-thread-retry');
    expect(buttons).toHaveLength(1);
    const notices = screen.getAllByTestId('agent-thread-notice');
    expect(notices[1]?.contains(buttons[0] ?? null)).toBe(true);
  });

  test('an auth failure offers a sign-in button that authenticates in place', async () => {
    model = makeModel({
      turnActive: false,
      items: [
        {
          kind: 'notice',
          text: '',
          tone: 'info',
          failure: {
            reason: 'auth-required',
            authMethods: [{ id: 'test_login', name: 'Test Login' }],
          },
          attempts: 1,
        },
      ],
    });
    render(<ThreadView info={makeInfo({ status: 'auth_required' })} />);

    const button = screen.getByTestId('agent-thread-auth-method');
    expect(button.getAttribute('data-auth-method-id')).toBe('test_login');
    expect(button.textContent).toContain('Sign in with Test Login');
    expect(screen.getByTestId('agent-thread-notice').textContent).toContain('Already signed in?');
    await userEvent.click(button);
    expect(authenticateThread).toHaveBeenCalledWith('thread-1', 'test_login');
    expect(screen.getByTestId('agent-thread-retry')).toBeDefined();
  });

  test('of several ways to sign in, each button starts its own', async () => {
    const authMethods = [
      { id: 'browser', name: 'Browser' },
      { id: 'device', name: 'Device code' },
    ];
    model = makeModel({
      turnActive: false,
      items: [
        {
          kind: 'notice',
          text: '',
          tone: 'info',
          failure: { reason: 'auth-required', authMethods },
          attempts: 1,
        },
      ],
    });
    render(<ThreadView info={makeInfo({ status: 'auth_required' })} />);

    for (const { id, name } of authMethods) {
      const button = screen.getByRole('button', { name });
      await waitFor(() => expect(button).toBeEnabled());
      await userEvent.click(button);
      expect(authenticateThread).toHaveBeenLastCalledWith('thread-1', id);
    }
  });

  test('a sign-in in flight reads as a wait, not as the agent starting', () => {
    model = makeModel({
      turnActive: false,
      items: [
        {
          kind: 'notice',
          text: '',
          tone: 'info',
          attempts: 1,
          failure: {
            reason: 'auth-required',
            authMethods: [{ id: 'test_login', name: 'Test Login' }],
          },
        },
      ],
    });
    render(<ThreadView info={makeInfo({ status: 'authenticating' })} />);

    const card = screen.getByTestId('agent-thread-notice');
    expect(card.textContent).toContain('Signing in to Claude');
    expect(screen.queryByTestId('agent-thread-auth-method')).toBeNull();
    expect(screen.queryByTestId('agent-thread-sign-in-output')).toBeNull();
    expect(screen.queryByTestId('agent-thread-starting')).toBeNull();
    expect(card.textContent).not.toContain('Already signed in?');
    expect(screen.getByTestId('agent-thread-retry')).toBeDefined();
  });

  test('a sign-in in flight shows what the agent printed', () => {
    model = makeModel({
      turnActive: false,
      items: [
        {
          kind: 'notice',
          text: '',
          tone: 'info',
          attempts: 1,
          failure: {
            reason: 'auth-required',
            authMethods: [{ id: 'test_login', name: 'Test Login' }],
          },
        },
      ],
    });
    const { rerender } = render(
      <ThreadView
        info={makeInfo({
          status: 'authenticating',
          signInOutput: [
            '[acp/auth] Starting OAuth login for cline…',
            '[acp/auth] Enter this code in your browser: CRQT-NXNT',
            '[acp/auth] https://authkit.cline.bot/device?user_code=CRQT-NXNT',
          ],
        })}
      />,
    );

    expect(screen.getByRole('button', { name: 'Copy the code CRQT-NXNT' }).textContent).toContain(
      'CRQT-NXNT',
    );
    expect(screen.getByTestId('agent-thread-sign-in-url').textContent).toBe(
      'authkit.cline.bot/device',
    );
    expect(screen.getByTestId('agent-thread-sign-in-output').textContent).toContain(
      'Starting OAuth login for cline…',
    );

    rerender(
      <ThreadView
        info={makeInfo({ status: 'authenticating', signInOutput: ['[auth] Check your email'] })}
      />,
    );
    expect(screen.getByTestId('agent-thread-sign-in-output').textContent).toBe('Check your email');
  });

  test('the sign-in transition is announced to assistive tech', async () => {
    const authNotice: Extract<RenderedItem, { kind: 'notice' }> = {
      kind: 'notice',
      text: '',
      tone: 'info',
      attempts: 1,
      failure: { reason: 'auth-required', authMethods: [{ id: 'test_login', name: 'Test Login' }] },
    };

    model = makeModel({ turnActive: false, items: [authNotice] });
    const { rerender } = render(<ThreadView info={makeInfo({ status: 'auth_required' })} />);
    expect(screen.queryByText(/Signing in to Claude/)).toBeNull();
    const recordedWhileParked = screen.getAllByRole('status');

    rerender(<ThreadView info={makeInfo({ status: 'authenticating' })} />);

    await waitFor(() => expect(chatSpeech()).toContain('Signing in to Claude'));
    const announcing = recordedWhileParked.filter(
      (region) => region.isConnected && region.textContent?.includes('Signing in to Claude'),
    );
    expect(announcing).toHaveLength(1);
  });

  test('a sign-in on an unstarted thread replaces the startup notices', () => {
    model = makeModel({
      turnActive: false,
      items: [
        failureNotice('connect'),
        {
          kind: 'notice',
          text: '',
          tone: 'info',
          attempts: 1,
          failure: {
            reason: 'auth-required',
            authMethods: [{ id: 'test_login', name: 'Test Login' }],
          },
        },
      ],
    });
    render(<ThreadView info={makeInfo({ status: 'auth_required' })} />);

    const notices = screen.getAllByTestId('agent-thread-notice');
    expect(notices).toHaveLength(1);
    expect(notices[0]?.contains(screen.getByTestId('agent-thread-auth-method'))).toBe(true);
    expect(notices[0]?.textContent).not.toContain("couldn't start");
  });

  test.for([
    ['the agent stopping', 'agent-exited'],
    ['the chat not starting', 'spawn-failed'],
  ])('a sign-in cut short by %s opens no toast, since the chat shows it', async ([, code]) => {
    const toastWrites = await observeToastWrites();
    authenticateResult = Promise.reject(Object.assign(new Error('connection closed'), { code }));
    model = makeModel({
      turnActive: false,
      items: [
        {
          kind: 'notice',
          text: '',
          tone: 'info',
          failure: {
            reason: 'auth-required',
            authMethods: [{ id: 'test_login', name: 'Test Login' }],
          },
          attempts: 1,
        },
      ],
    });
    render(<ThreadView info={makeInfo({ status: 'auth_required' })} />);

    fireEvent.click(screen.getByTestId('agent-thread-auth-method'));

    await vi.waitFor(() =>
      expect(screen.getByTestId('agent-thread-auth-method').hasAttribute('disabled')).toBe(false),
    );
    expect(toastWrites()).toEqual([]);
  });

  test('a refused sign-in surfaces the reason and leaves the button usable', async () => {
    renderWithI18n(<BaseToaster />);
    authenticateResult = Promise.reject(new Error('wrong account'));
    model = makeModel({
      turnActive: false,
      items: [
        {
          kind: 'notice',
          text: '',
          tone: 'info',
          failure: {
            reason: 'auth-required',
            authMethods: [{ id: 'test_login', name: 'Test Login' }],
          },
          attempts: 1,
        },
      ],
    });
    render(<ThreadView info={makeInfo({ status: 'auth_required' })} />);

    fireEvent.click(screen.getByTestId('agent-thread-auth-method'));

    await vi.waitFor(() => expect(shownErrors()).toHaveLength(1));
    expect(shownErrors()[0]?.title).toContain('wrong account');
    expect(screen.getByTestId('agent-thread-auth-method').hasAttribute('disabled')).toBe(false);
  });

  test('a terminal-kind method is named, not offered as a button', () => {
    model = makeModel({
      turnActive: false,
      items: [
        {
          kind: 'notice',
          text: '',
          tone: 'info',
          failure: {
            reason: 'auth-required',
            authMethods: [
              {
                id: 'cli_login',
                name: 'CLI Login',
                description: 'Run `agent login`',
                kind: 'terminal',
              },
            ],
          },
          attempts: 1,
        },
      ],
    });
    render(<ThreadView info={makeInfo({ status: 'auth_required' })} />);

    expect(screen.queryByTestId('agent-thread-auth-method')).toBeNull();
    expect(screen.getByTestId('agent-thread-auth-manual').textContent).toContain('CLI Login');
    expect(screen.getByTestId('agent-thread-auth-manual').textContent).toContain('agent login');
    expect(screen.getByTestId('agent-thread-retry')).toHaveAccessibleDescription(
      /computer running this agent.*Try again/,
    );
    expect(screen.getByTestId('agent-thread-notice').textContent).toContain('Already signed in?');
    expect(screen.getByTestId('agent-thread-retry')).toBeDefined();
  });

  test('the composer stays typable through a sign-in, and keeps what you typed', () => {
    model = makeModel({ turnActive: false, items: [] });
    const { rerender } = render(<ThreadView info={makeInfo({ status: 'auth_required' })} />);
    const composer = screen.getByTestId('agent-thread-composer') as HTMLTextAreaElement;
    expect(composer.hasAttribute('disabled')).toBe(false);
    fireEvent.change(composer, { target: { value: 'draft while signing in' } });
    expect(screen.getByTestId('agent-thread-send').hasAttribute('disabled')).toBe(true);

    rerender(<ThreadView info={makeInfo({ status: 'authenticating' })} />);

    expect(composer.isConnected).toBe(true);
    expect(composer.hasAttribute('disabled')).toBe(false);
    expect(composer.value).toBe('draft while signing in');
    fireEvent.change(composer, { target: { value: 'draft kept across it' } });
    expect(composer.value).toBe('draft kept across it');
    expect(screen.getByTestId('agent-thread-send').hasAttribute('disabled')).toBe(true);
  });

  test('the thread title reveals the adapter build on hover without displaying it inline', () => {
    model = makeModel({ turnActive: false, items: [] });
    render(
      <ThreadView
        info={makeInfo({
          status: 'ready',
          agent: { id: 'claude', name: 'Claude Agent', source: 'registry', version: '0.53.0' },
        })}
      />,
    );

    expect(screen.getByTitle('Claude Agent version 0.53.0')).toBeInTheDocument();
    expect(screen.queryByText('0.53.0')).toBeNull();
  });
});
describe('ThreadView failure notices', () => {
  function notice(
    overrides?: Partial<Extract<RenderedItem, { kind: 'notice' }>>,
  ): Extract<RenderedItem, { kind: 'notice' }> {
    return {
      kind: 'notice',
      text: '',
      tone: 'error',
      failure: null,
      attempts: 1,
      ...overrides,
    };
  }

  test('an auth failure reads as sign-in copy, quotes the agent, and hides the wire payload', async () => {
    model = makeModel({
      turnActive: false,
      items: [
        notice({
          tone: 'info',
          failure: {
            reason: 'auth-required',
            agentMessage: 'Authentication required',
            machineDetail: '{"detail":"run /login first"}',
            authMethods: [{ id: 'test_login', name: 'Test Login' }],
          },
        }),
      ],
    });
    render(<ThreadView info={makeInfo({ status: 'auth_required' })} />);

    const card = screen.getByTestId('agent-thread-notice');
    expect(card.textContent).toContain('Sign in to Claude to continue');
    expect(within(card).getAllByTestId('agent-thread-auth-method')).toHaveLength(1);
    expect(card.textContent).toContain('Authentication required');
    expect(card.textContent).not.toContain('run /login first');
    expect(screen.queryByTestId('agent-thread-notice-details')).toBeNull();

    const toggle = screen.getByTestId('agent-thread-notice-details-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await userEvent.click(toggle);

    expect(screen.getByTestId('agent-thread-notice-details').textContent).toContain(
      'run /login first',
    );
    expect(
      screen.getByTestId('agent-thread-notice-details-toggle').getAttribute('aria-expanded'),
    ).toBe('true');
  });

  test('a session-setup failure names the step that broke', () => {
    model = makeModel({
      turnActive: false,
      items: [
        notice({
          failure: {
            reason: 'session-setup',
            agentMessage: 'Failed to initialize session services',
          },
        }),
      ],
    });
    render(<ThreadView info={makeInfo({ status: 'error' })} />);

    const card = screen.getByTestId('agent-thread-notice');
    expect(card.textContent).toContain("Claude couldn't start a conversation");
    expect(card.textContent).toContain('Failed to initialize session services');
    expect(screen.queryByTestId('agent-thread-notice-details-toggle')).toBeNull();
  });

  test('a legacy detail-only error still renders its raw text', () => {
    model = makeModel({
      turnActive: false,
      items: [notice({ text: 'session setup failed: boom' })],
    });
    render(<ThreadView info={makeInfo({ status: 'error' })} />);

    const card = screen.getByTestId('agent-thread-notice');
    expect(card.textContent).toBe('session setup failed: boom');
    expect(screen.queryByTestId('agent-thread-notice-details-toggle')).toBeNull();
  });

  test('root-cause line picks the CAUSE, not the "complete log" epilogue, and Show details gives the rest', async () => {
    const stderr = [
      'npm error code EUSAGE',
      'npm error',
      'npm error usage: npm ci',
      'npm error',
      'npm error Run npm help ci for more info',
      'npm error',
      'npm error A complete log of this run can be found in: /tmp/log.txt',
    ].join('\n');
    model = makeModel({
      turnActive: false,
      items: [
        notice({
          failure: {
            reason: 'connect',
            agentMessage: 'initialize failed',
            machineDetail: stderr,
          },
        }),
      ],
    });
    render(<ThreadView info={makeInfo({ status: 'error' })} />);

    expect(screen.getByTestId('agent-thread-notice').textContent).toContain('initialize failed');
    const rootCause = screen.getByTestId('agent-thread-notice-root-cause');
    expect(rootCause.textContent).toContain('code EUSAGE');
    expect(rootCause.textContent).not.toContain('complete log of this run');

    await userEvent.click(screen.getByRole('button', { name: 'Show details' }));
    expect(screen.getByTestId('agent-thread-notice-details').textContent).toBe(stderr);
  });
});

describe('ThreadView warning announcements', () => {
  const CODEX = { id: 'codex-acp', name: 'Codex', source: 'registry' as const };
  const FIRST = 'Warning: skill "alpha" was skipped\n\nIts manifest is invalid.\n\n';
  const SECOND = 'Warning: skill "beta" was skipped\n\n';

  function notice(text: string, seq: number): Extract<RenderedItem, { kind: 'agent_notice' }> {
    return { kind: 'agent_notice', source: 'codex_legacy', severity: 'warning', text, seq };
  }

  function announcer(): HTMLElement {
    return screen.getByTestId('chat-announcements');
  }

  function settled(seq: number) {
    threadState = { info: undefined, events: [], lastSeq: seq, replayThroughSeq: seq };
    return makeInfo({ status: 'ready', agent: CODEX, lastSeq: seq });
  }

  test('speaks a warning that lands in the batch that closes the replay window', async () => {
    threadState = { info: undefined, events: [], lastSeq: -1, replayThroughSeq: 4 };
    model = makeModel({ turnActive: false, items: [] });
    const { rerender } = render(
      <ThreadView info={makeInfo({ status: 'ready', agent: CODEX, lastSeq: 4 })} />,
    );

    threadState = { info: undefined, events: [], lastSeq: 4, replayThroughSeq: 4 };
    model = makeModel({ turnActive: false, items: [notice(FIRST, 2)] });
    rerender(<ThreadView info={makeInfo({ status: 'ready', agent: CODEX, lastSeq: 8 })} />);
    expect(announcer().textContent).toBe('');

    threadState = { info: undefined, events: [], lastSeq: 8, replayThroughSeq: 4 };
    model = makeModel({ turnActive: true, items: [notice(FIRST, 2), notice(SECOND, 8)] });
    rerender(<ThreadView info={makeInfo({ status: 'ready', agent: CODEX, lastSeq: 8 })} />);

    await waitFor(() =>
      expect(announcer().textContent).toBe('Codex reported: Warning: skill "beta" was skipped'),
    );
  });

  test('stays silent when a reconnect replays a warning it already delivered', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const info = makeInfo({ status: 'ready', agent: CODEX, lastSeq: 6 });
    threadState = { info: undefined, events: [], lastSeq: 6, replayThroughSeq: 5 };
    model = makeModel({ turnActive: true, items: [notice(FIRST, 6)] });
    const { rerender } = render(<ThreadView info={info} />);
    await waitFor(() =>
      expect(announcer().textContent).toBe('Codex reported: Warning: skill "alpha" was skipped'),
    );

    const spoken: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of Array.from(record.addedNodes)) {
          const text = node.textContent ?? '';
          if (text !== '') spoken.push(text);
        }
      }
    });
    observer.observe(announcer(), { childList: true, subtree: true });

    threadState = { info: undefined, events: [], lastSeq: -1, replayThroughSeq: 6 };
    model = makeModel({ turnActive: false, items: [] });
    rerender(<ThreadView info={info} />);
    threadState = { info: undefined, events: [], lastSeq: 6, replayThroughSeq: 6 };
    model = makeModel({ turnActive: false, items: [notice(FIRST, 6)] });
    rerender(<ThreadView info={info} />);

    await act(() => vi.advanceTimersByTimeAsync(400));
    observer.disconnect();
    expect(spoken).toEqual([]);
  });

  test('leaves the active element alone when a warning arrives', async () => {
    model = makeModel({ turnActive: true, items: [] });
    const { rerender } = render(<ThreadView info={settled(5)} />);
    const composer = screen.getByTestId('agent-thread-composer');
    composer.focus();
    expect(document.activeElement).toBe(composer);

    threadState = { info: undefined, events: [], lastSeq: 6, replayThroughSeq: 5 };
    model = makeModel({ turnActive: true, items: [notice(FIRST, 6)] });
    rerender(<ThreadView info={makeInfo({ status: 'ready', agent: CODEX, lastSeq: 6 })} />);

    await waitFor(() => expect(announcer().textContent).not.toBe(''));
    expect(document.activeElement).toBe(composer);
  });
});

describe('ThreadView drop notice and dropped files', () => {
  const makeFile = (name: string, type: string) => new File(['content'], name, { type });
  const halfBudgetPng = (name: string) =>
    new File([new Uint8Array(Math.ceil(MAX_TOTAL_ATTACHMENT_BYTES * 0.6))], name, {
      type: 'image/png',
    });

  const fireDrop = (files: readonly File[]) => {
    const dt = filesDataTransfer(files);
    const root = document.querySelector('[data-agent-thread-root]');
    if (root === null) throw new Error('agent-thread-root not mounted');
    act(() => {
      fireFileDrag(root, 'dragenter', dt);
      fireFileDrag(root, 'dragover', dt);
      fireFileDrag(root, 'drop', dt);
    });
  };

  test('a web-host drop of non-image files attaches them instead of skipping them', async () => {
    model = makeModel({ items: [], turnActive: false });
    render(<ThreadView info={makeInfo({ status: 'ready' })} />);
    fireDrop([makeFile('foo.ts', 'text/typescript'), makeFile('bar.md', 'text/markdown')]);
    await waitFor(() =>
      expect(screen.getAllByTestId('agent-thread-pending-image-remove')).toHaveLength(2),
    );
    const notice = screen.getByTestId('agent-thread-drop-notice');
    expect(notice.textContent).toBe('');
    expect(notice.getAttribute('role')).toBe('status');
    expect(notice.getAttribute('aria-live')).toBe('polite');
  });

  test('binary files dropped together are refused in one notice that names them, with no toast', async () => {
    const toastWrites = await observeToastWrites();
    model = makeModel({ items: [], turnActive: false });
    render(<ThreadView info={makeInfo({ status: 'ready' })} />);
    fireDrop([
      new File([new Uint8Array([0xff, 0xfe, 0xfd])], 'receipt.pdf', { type: 'application/pdf' }),
      new File([new Uint8Array([0xc3, 0x28])], 'archive.zip', { type: 'application/zip' }),
    ]);
    const notice = screen.getByTestId('agent-thread-drop-notice');
    await vi.waitFor(() =>
      expect(notice.textContent).toBe(
        "receipt.pdf and archive.zip aren't text files, so they can't be sent with the message. Mention them with @ once they're in your brain.",
      ),
    );
    expect(toastWrites()).toEqual([]);
    expect(screen.queryAllByTestId('agent-thread-pending-image-remove')).toHaveLength(0);
  });

  test('the notice clears after its window, and the same drop again starts the window over', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    model = makeModel({ items: [], turnActive: false });
    render(
      <ThreadView info={makeInfo({ status: 'ready', promptCapabilities: { image: true } })} />,
    );
    const notice = screen.getByTestId('agent-thread-drop-notice');
    const refused = async () => {
      await vi.waitFor(() => {
        expect(screen.queryAllByTestId('agent-thread-pending-upload')).toHaveLength(0);
        expect(notice.textContent).toContain('Skipped');
      });
      await act(() => vi.advanceTimersByTimeAsync(0));
    };
    fireDrop([halfBudgetPng('one.png'), halfBudgetPng('two.png')]);
    await refused();
    await act(() => vi.advanceTimersByTimeAsync(3_000));

    fireDrop([halfBudgetPng('two.png')]);
    expect(screen.getAllByTestId('agent-thread-pending-upload')).toHaveLength(1);
    await refused();
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(notice.textContent).toContain('Skipped');

    await act(() => vi.advanceTimersByTimeAsync(1_100));
    expect(notice.textContent).toBe('');
  });
});

describe('ThreadView plan approval wiring (PRD-8022)', () => {
  const plan = [{ content: 'read the files' }, { content: 'write the fix' }];

  test('Approve sends the canned English string once, and a plan is answered only while the chat is ready', async () => {
    model = makeModel({ plan, turnActive: false });
    const { rerender } = render(
      <ThreadView info={makeInfo({ status: 'ready', archived: true })} />,
    );
    expect(screen.getByRole('button', { name: /^Plan/ })).toBeTruthy();
    expect(screen.queryByTestId('agent-thread-plan-approval')).toBeNull();

    model = makeModel({ plan, turnActive: true });
    rerender(<ThreadView info={makeInfo({ status: 'running' })} />);
    expect(screen.queryByTestId('agent-thread-plan-approval')).toBeNull();

    model = makeModel({ plan, turnActive: false });
    rerender(<ThreadView info={makeInfo({ status: 'ready' })} />);
    await userEvent.click(screen.getByTestId('agent-thread-plan-approval-approve'));

    expect(prompt.mock.calls).toEqual([
      ['thread-1', 'Approve. Please proceed with the plan.', undefined],
    ]);
    expect(screen.queryByTestId('agent-thread-plan-approval')).toBeNull();
  });

  test('Reject sends the canned English string via client.prompt', async () => {
    model = makeModel({
      plan,
      turnActive: false,
    });
    render(<ThreadView info={makeInfo({ status: 'ready' })} />);
    await userEvent.click(screen.getByTestId('agent-thread-plan-approval-reject'));
    expect(prompt).toHaveBeenCalledWith(
      'thread-1',
      'Reject. Please stop and do not proceed with this plan.',
      undefined,
    );
  });

  test('Ask changes prefills the composer without clobbering existing draft', async () => {
    model = makeModel({
      plan,
      turnActive: false,
    });
    render(<ThreadView info={makeInfo({ status: 'ready' })} />);
    const composer = screen.getByTestId('agent-thread-composer') as HTMLTextAreaElement;
    await userEvent.type(composer, 'hey ');
    await userEvent.click(screen.getByTestId('agent-thread-plan-approval-ask-changes'));
    expect(composer.value).toBe('hey\n\nIn the plan above, please ');
    await userEvent.click(screen.getByTestId('agent-thread-plan-approval-ask-changes'));
    expect(composer.value).toBe('hey\n\nIn the plan above, please ');
    expect(prompt).not.toHaveBeenCalled();
  });
});

describe('ThreadView auth-required dead ends', () => {
  type NoticeItem = Extract<RenderedItem, { kind: 'notice' }>;
  type Failure = NonNullable<NoticeItem['failure']>;
  type AuthFailure = Extract<Failure, { reason: 'auth-required' | 'exited' | 'prompt' }>;

  const SIGN_IN_INSTRUCTION = /Sign in to .+ to continue/;
  const LAUNCH_FAILED = "Couldn't start the agent thread — please try again.";

  let stopStaging: (() => void) | null = null;
  afterEach(() => {
    stopStaging?.();
    stopStaging = null;
  });

  function authNotice(failure?: Partial<Omit<AuthFailure, 'reason'>>): NoticeItem {
    return {
      kind: 'notice',
      text: '',
      tone: 'info',
      failure: {
        reason: 'auth-required',
        agentMessage: 'Authentication required',
        machineDetail: '{"detail":"run /login first"}',
        authMethods: [{ id: 'test_login', name: 'Test Login' }],
        ...failure,
      },
      attempts: 1,
    };
  }

  function authSurface(): HTMLElement {
    const cards = screen.queryAllByTestId('agent-thread-notice');
    return cards[0] ?? screen.getByTestId('agent-thread-transcript');
  }

  function offerButton(): HTMLElement {
    return within(authSurface()).getByTestId('agent-thread-auth-action');
  }

  function heldAnswer<Answer>(
    spy: { mockReturnValueOnce(value: Promise<Answer>): unknown },
    value: Answer,
  ): () => Promise<void> {
    const { promise, resolve } = Promise.withResolvers<Answer>();
    spy.mockReturnValueOnce(promise);
    const answer = () => act(async () => resolve(value));
    onTestFinished(answer);
    return answer;
  }

  function launchedWith(prompt?: string) {
    return [
      { agent: { source: 'registry', id: 'claude' }, prompt },
      expect.any(Function),
      {
        repeatSignal: expect.any(AbortSignal),
        onClosedWhileStarting: expect.any(Function),
        clickedAt: expect.any(Number),
        entryPoint: 'thread-view',
      },
    ];
  }

  test('an archived thread holding an auth failure offers the resume its copy names, and no sign-in the server would refuse', async () => {
    model = makeModel({ turnActive: false, items: [authNotice()] });
    render(<ThreadView info={makeInfo({ archived: true, status: 'exited' })} />);

    const surface = authSurface();
    expect(surface.textContent).toContain(
      'Claude needed you to sign in. Resume this chat to try again.',
    );
    expect(SIGN_IN_INSTRUCTION.test(surface.textContent ?? '')).toBe(false);
    expect(screen.queryAllByTestId('agent-thread-auth-method')).toHaveLength(0);

    await userEvent.click(within(surface).getByRole('button', { name: 'Resume chat' }));
    expect(resumeThread).toHaveBeenCalledWith('thread-1', undefined, undefined, expect.any(Number));
  });

  test('an archived thread that never opened an agent session offers one new chat, before and while it starts, and no resume', async () => {
    const releaseCreate = heldAnswer(createThread, undefined);
    model = makeModel({ turnActive: false, items: [authNotice()] });
    render(<ThreadView info={makeInfo({ archived: true, status: 'exited', resumable: false })} />);

    const surface = authSurface();
    expect(surface.textContent).toContain("Claude isn't running. Start a new chat to sign in.");
    expect(surface.textContent).not.toContain('Resume this chat to try again');
    expect(SIGN_IN_INSTRUCTION.test(surface.textContent ?? '')).toBe(false);
    expect(screen.queryByRole('button', { name: 'Resume chat' })).toBeNull();
    expect(screen.queryByTestId('agent-thread-resume-failed')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'New chat with Claude' })).toHaveLength(1);

    await userEvent.click(offerButton());
    expect(resumeThread).not.toHaveBeenCalled();
    expect(createThread.mock.calls).toEqual([launchedWith()]);
    expect(offerButton().getAttribute('data-auth-offer-kind')).toBe('new-chat');

    await releaseCreate();
    await waitFor(() => expect(offerButton().hasAttribute('disabled')).toBe(false));
    expect(offerButton().getAttribute('data-auth-offer-kind')).toBe('new-chat');
  });

  test('a new chat that lost the race to another launch says so rather than going quiet', async () => {
    renderWithI18n(<BaseToaster />);
    const releaseCreate = heldAnswer(createThread, undefined);
    const inflight = launchAgentThread({ agent: { source: 'registry', id: 'claude' } });
    model = makeModel({ turnActive: false, items: [authNotice()] });
    render(<ThreadView info={makeInfo({ archived: true, status: 'exited', resumable: false })} />);

    await userEvent.click(offerButton());
    await waitFor(() =>
      expect(shownErrors()).toContainEqual(
        expect.objectContaining({
          title: 'Already starting a chat with this agent — try again in a moment.',
        }),
      ),
    );
    expect(createThread).toHaveBeenCalledTimes(1);
    await releaseCreate();
    await inflight;
  });

  test('a failed resume re-enables the offer and explains itself', async () => {
    resumeThread.mockRejectedValueOnce(
      new ThreadResumeError('resume-unsupported', 'this thread never completed an agent session'),
    );
    model = makeModel({ turnActive: false, items: [authNotice()] });
    render(<ThreadView info={makeInfo({ archived: true, status: 'exited', resumable: true })} />);
    const region = readyStatus();
    expect(region.getAttribute('role')).toBe('status');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.textContent).toBe('');
    expect(screen.queryByTestId('agent-thread-resume-failed')).toBeNull();

    await userEvent.click(offerButton());

    const explained = "Couldn't resume this chat: this thread never completed an agent session";
    await waitFor(() =>
      expect(screen.getByTestId('agent-thread-resume-failed').textContent).toContain(explained),
    );
    await waitFor(() => expect(chatSpeech()).toContain(explained));
    expect(screen.getByTestId('agent-thread-resume-fallback-new')).toBeTruthy();
    expect(offerButton().hasAttribute('disabled')).toBe(false);
    expect(offerButton().getAttribute('data-auth-offer-kind')).toBe('resume');

    await userEvent.click(offerButton());
    expect(resumeThread).toHaveBeenCalledTimes(2);
  });

  function stagedDraftFor(threadId: string): { text: string | null } {
    const seen = { text: null as string | null };
    stopStaging = subscribeStagedThreadDraft(threadId, (text) => {
      seen.text = text;
      return true;
    });
    return seen;
  }

  test('the exited offer carries an unsent draft into the new chat rather than sending it', async () => {
    model = makeModel({ turnActive: false, items: [authNotice()] });
    render(<ThreadView info={makeInfo({ archived: false, status: 'exited' })} />);
    const staged = stagedDraftFor('thread-2');
    const surface = authSurface();
    expect(surface.textContent).toContain("Claude isn't running. Start a new chat to sign in.");
    expect(within(surface).getByRole('button', { name: 'New chat with Claude' })).toBeTruthy();

    const composer = screen.getByTestId('agent-thread-composer') as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: 'draft I have not sent yet' } });

    await userEvent.click(offerButton());
    expect(createThread.mock.calls).toEqual([launchedWith()]);
    await waitFor(() => expect(staged.text).toBe('draft I have not sent yet'));
    expect(composer.value).toBe('draft I have not sent yet');
  });

  test('both New chat controls treat an unsent draft the same way', async () => {
    resumeThread.mockRejectedValueOnce(
      new ThreadResumeError('capacity', 'maximum of 8 concurrent agent threads'),
    );
    model = makeModel({ turnActive: false, items: [authNotice()] });
    render(<ThreadView info={makeInfo({ archived: true, status: 'exited' })} />);
    const staged = stagedDraftFor('thread-2');

    await userEvent.click(offerButton());
    await waitFor(() => expect(screen.getByTestId('agent-thread-resume-failed')).toBeTruthy());

    const composer = screen.getByTestId('agent-thread-composer') as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: 'half-finished instruction' } });

    await userEvent.click(screen.getByTestId('agent-thread-resume-fallback-new'));
    expect(createThread.mock.calls).toEqual([launchedWith()]);
    await waitFor(() => expect(staged.text).toBe('half-finished instruction'));
    expect(composer.value).toBe('half-finished instruction');
  });

  test('the banner New chat control resends the prompt the archived chat could not deliver', async () => {
    resumeThread.mockRejectedValueOnce(
      new ThreadResumeError('resume-unsupported', "couldn't resume the previous session"),
    );
    model = makeModel({ turnActive: false, items: [authNotice()] });
    render(<ThreadView info={makeInfo({ archived: true, status: 'exited', resumable: true })} />);
    const staged = stagedDraftFor('thread-2');

    fireEvent.change(screen.getByTestId('agent-thread-composer'), {
      target: { value: 'finish the migration' },
    });
    await userEvent.click(screen.getByTestId('agent-thread-send'));
    await waitFor(() => expect(screen.getByTestId('agent-thread-resume-failed')).toBeTruthy());

    await userEvent.click(screen.getByTestId('agent-thread-resume-fallback-new'));
    await waitFor(() => expect(createThread).toHaveBeenCalledTimes(1));
    expect(createThread.mock.calls).toEqual([launchedWith('finish the migration')]);
    expect(staged.text).toBeNull();
  });

  test('the card New chat control carries the draft an unresumable chat could never send', async () => {
    model = makeModel({ turnActive: false, items: [authNotice()] });
    render(<ThreadView info={makeInfo({ archived: true, status: 'exited', resumable: false })} />);
    const staged = stagedDraftFor('thread-2');

    const composer = screen.getByTestId('agent-thread-composer') as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: 'finish the migration' } });

    await userEvent.click(offerButton());
    await waitFor(() => expect(createThread).toHaveBeenCalledTimes(1));
    expect(createThread.mock.calls).toEqual([launchedWith()]);
    await waitFor(() => expect(staged.text).toBe('finish the migration'));
  });

  test('registers a draft reader for its composer while mounted', () => {
    model = makeModel({ turnActive: false, items: [] });
    const view = render(<ThreadView info={makeInfo({ status: 'ready' })} />);
    const composer = screen.getByTestId('agent-thread-composer') as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: '  typed so far  ' } });
    const draft = readThreadDraft('thread-1');
    expect(draft?.text).toBe('typed so far');
    expect(draft?.doc).toEqual({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: '  typed so far  ' }] }],
    });
    expect(draft?.attachments).toEqual([]);
    expect(draft?.uploadsPending).toBe(false);
    view.unmount();
    expect(readThreadDraft('thread-1')).toBeNull();
  });

  test('images carried into an agent that does not accept them are dropped with a notice', async () => {
    renderWithI18n(<BaseToaster />);
    model = makeModel({ turnActive: false, items: [] });
    render(
      <ThreadView info={makeInfo({ status: 'ready', promptCapabilities: { image: false } })} />,
    );
    await act(async () => {
      stageThreadDraftContent('thread-1', {
        doc: {
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'carried over' }] }],
        },
        attachments: [{ kind: 'image', mimeType: 'image/png', data: 'aGk=', name: 'a.png' }],
      });
    });
    const composer = screen.getByTestId('agent-thread-composer') as HTMLTextAreaElement;
    expect(composer.value).toBe('carried over');
    await waitFor(() =>
      expect(screen.queryByTestId('agent-thread-pending-image-preview')).toBeNull(),
    );
    expect(shownErrors()).toContainEqual(
      expect.objectContaining({ title: "Claude doesn't accept image attachments." }),
    );
  });

  test('staged draft content fills the composer and queues its attachments', async () => {
    model = makeModel({ turnActive: false, items: [] });
    render(<ThreadView info={makeInfo({ status: 'ready' })} />);
    await act(async () => {
      stageThreadDraftContent('thread-1', {
        doc: {
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'carried over' }] }],
        },
        attachments: [{ kind: 'image', mimeType: 'image/png', data: 'aGk=', name: 'a.png' }],
      });
    });
    const composer = screen.getByTestId('agent-thread-composer') as HTMLTextAreaElement;
    expect(composer.value).toBe('carried over');
    expect(screen.getByTestId('agent-thread-pending-images')).toBeTruthy();
    expect(screen.getAllByTestId('agent-thread-pending-image-preview')).toHaveLength(1);
  });

  const IN_FLIGHT_CASES = [
    {
      kind: 'new-chat',
      info: { archived: false, status: 'exited' } as Partial<ThreadInfo>,
      items: [authNotice()],
      spy: () => createThread,
      hold: () => heldAnswer(createThread, undefined),
      announcement: 'Starting Claude…',
    },
    {
      kind: 'resume',
      info: { archived: true, status: 'exited' } as Partial<ThreadInfo>,
      items: [authNotice()],
      spy: () => resumeThread,
      hold: () => heldAnswer(resumeThread, undefined),
      announcement: 'Resuming the chat',
    },
    {
      kind: 'retry',
      info: { archived: false, status: 'auth_required' } as Partial<ThreadInfo>,
      items: [],
      spy: () => retryThread,
      hold: () => heldAnswer(retryThread, undefined),
      announcement: 'Retrying',
    },
  ] as const;

  test.each(IN_FLIGHT_CASES)(
    'the $kind offer is disabled and announced while it is in flight',
    async ({ info, items, spy, hold, announcement }) => {
      const release = hold();
      model = makeModel({ turnActive: false, items: [...items] });
      render(<ThreadView info={makeInfo(info)} />);

      await userEvent.click(offerButton());
      expect(offerButton().hasAttribute('disabled')).toBe(true);
      expect(offerButton().getAttribute('aria-busy')).toBe('true');
      await waitFor(() => expect(chatSpeech()).toContain(announcement));

      offerButton().click();
      expect(spy()).toHaveBeenCalledTimes(1);

      await release();
      await waitFor(() => expect(offerButton().hasAttribute('disabled')).toBe(false));
      expect(offerButton().getAttribute('aria-busy')).toBe('false');
      expect(offerButton()).not.toHaveAttribute('disabled');
    },
  );

  test('an unresumable archived chat explains itself without a failed attempt, and starts a new chat with the same agent', async () => {
    model = makeModel({ turnActive: false, items: [] });
    render(<ThreadView info={makeInfo({ archived: true, status: 'exited', resumable: false })} />);

    expect(screen.queryByTestId('agent-thread-auth-action')).toBeNull();
    const banner = screen.getByTestId('agent-thread-resume-failed');
    expect(banner.textContent).toContain("Claude can't pick this chat back up");
    expect(banner.textContent).toContain('The transcript is kept, so start a new chat to continue');
    expect(screen.getByTestId('agent-thread-resume-fallback-new').hasAttribute('disabled')).toBe(
      false,
    );

    const releaseCreate = heldAnswer(createThread, undefined);
    const heard = recordChatSpeech();
    await userEvent.click(screen.getByTestId('agent-thread-resume-fallback-new'));
    await waitFor(() => expect(createThread.mock.calls).toEqual([launchedWith()]));
    expect(resumeThread).not.toHaveBeenCalled();
    await waitFor(() => expect(heard()).toEqual(['Starting Claude…']));
    await releaseCreate();
    await waitFor(() =>
      expect(screen.getByTestId('agent-thread-resume-fallback-new')).toBeEnabled(),
    );
    await framesPass();
    expect(heard()).toEqual(['Starting Claude…']);
  });

  test('a transient resume failure keeps the offer and announces the action actually running', async () => {
    resumeThread.mockRejectedValueOnce(
      new ThreadResumeError('capacity', 'maximum of 8 concurrent agent threads'),
    );
    const releaseCreate = heldAnswer(createThread, undefined);
    model = makeModel({ turnActive: false, items: [authNotice()] });
    render(<ThreadView info={makeInfo({ archived: true, status: 'exited' })} />);

    await userEvent.click(offerButton());
    await waitFor(() =>
      expect(screen.getByTestId('agent-thread-resume-failed').textContent).toContain(
        'maximum of 8 concurrent agent threads',
      ),
    );
    expect(offerButton().getAttribute('data-auth-offer-kind')).toBe('resume');

    await userEvent.click(screen.getByTestId('agent-thread-resume-fallback-new'));
    await waitFor(() => expect(chatSpeech()).toContain('Starting Claude…'));
    expect(offerButton().hasAttribute('disabled')).toBe(true);
    expect(offerButton().getAttribute('aria-busy')).toBe('false');
    expect(within(offerButton()).queryByRole('status')).toBeNull();

    await releaseCreate();
    await waitFor(() => expect(offerButton().hasAttribute('disabled')).toBe(false));
    expect(createThread).toHaveBeenCalledTimes(1);
  });

  test('a new chat that fails from the recovery banner reports once and blames the right call', async () => {
    renderWithI18n(<BaseToaster />);
    resumeThread.mockRejectedValueOnce(
      new ThreadResumeError('resume-unsupported', 'this thread never completed an agent session'),
    );
    createThread.mockRejectedValueOnce(new Error('at capacity'));
    model = makeModel({ turnActive: false, items: [authNotice()] });
    render(<ThreadView info={makeInfo({ archived: true, status: 'exited' })} />);

    await userEvent.click(offerButton());
    await waitFor(() => expect(screen.getByTestId('agent-thread-resume-failed')).toBeTruthy());

    await userEvent.click(screen.getByTestId('agent-thread-resume-fallback-new'));
    await waitFor(() =>
      expect(shownErrors()).toEqual([expect.objectContaining({ title: LAUNCH_FAILED })]),
    );
    const banner = screen.getByTestId('agent-thread-resume-failed');
    expect(banner.textContent).toContain(
      "Couldn't resume this chat: this thread never completed an agent session",
    );
    expect(banner.textContent).not.toContain(LAUNCH_FAILED);
  });

  test('a failed new chat says so instead of leaving the card silent', async () => {
    renderWithI18n(<BaseToaster />);
    createThread.mockRejectedValueOnce(new Error('at capacity'));
    model = makeModel({ turnActive: false, items: [authNotice()] });
    render(<ThreadView info={makeInfo({ archived: false, status: 'exited' })} />);

    await userEvent.click(offerButton());
    await waitFor(() =>
      expect(shownErrors()).toContainEqual(expect.objectContaining({ title: LAUNCH_FAILED })),
    );
    expect(offerButton().hasAttribute('disabled')).toBe(false);
  });

  test('an archived chat the server cannot resume will not send a message into that resume', async () => {
    model = makeModel({ turnActive: false, items: [authNotice()] });
    render(<ThreadView info={makeInfo({ archived: true, status: 'exited', resumable: false })} />);

    const composer = screen.getByTestId('agent-thread-composer') as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: 'this would be lost' } });

    expect(composer.hasAttribute('disabled')).toBe(false);
    expect(screen.getByTestId('agent-thread-send').hasAttribute('disabled')).toBe(true);

    fireEvent.keyDown(composer, { key: 'Enter' });
    await waitFor(() => expect(resumeThread).not.toHaveBeenCalled());
  });

  test('a resume the agent turned down once leaves the composer usable', async () => {
    resumeThread.mockRejectedValueOnce(
      new ThreadResumeError('resume-unsupported', "couldn't resume the previous session"),
    );
    model = makeModel({ turnActive: false, items: [authNotice()] });
    render(<ThreadView info={makeInfo({ archived: true, status: 'exited', resumable: true })} />);

    fireEvent.change(screen.getByTestId('agent-thread-composer'), {
      target: { value: 'try once more' },
    });
    expect(screen.getByTestId('agent-thread-send').hasAttribute('disabled')).toBe(false);

    await userEvent.click(offerButton());
    await waitFor(() => expect(screen.getByTestId('agent-thread-resume-failed')).toBeTruthy());

    expect(screen.getByTestId('agent-thread-send').hasAttribute('disabled')).toBe(false);
    expect(resumeThread).toHaveBeenCalledTimes(1);
  });

  test('only the last auth notice carries the offer', () => {
    model = makeModel({
      turnActive: false,
      items: [
        authNotice({ machineDetail: 'first stderr tail' }),
        authNotice({ machineDetail: 'second stderr tail' }),
      ],
    });
    render(<ThreadView info={makeInfo({ archived: true, status: 'exited' })} />);

    const cards = screen.getAllByTestId('agent-thread-notice');
    expect(cards).toHaveLength(2);
    expect(screen.getAllByTestId('agent-thread-auth-action')).toHaveLength(1);
    expect(within(cards[1] as HTMLElement).getByTestId('agent-thread-auth-action')).toBeTruthy();
    expect(cards[0]?.textContent).toContain('Claude needed you to sign in.');
    expect(cards[0]?.textContent).not.toContain('Resume this chat to try again');
  });

  test('a thread awaiting sign-in with nothing in its transcript offers the retry its copy names', async () => {
    model = makeModel({ turnActive: false, items: [] });
    render(<ThreadView info={makeInfo({ archived: false, status: 'auth_required' })} />);

    const surface = authSurface();
    expect(surface.textContent).toContain('Claude needs you to sign in.');
    expect(surface.textContent).not.toContain('Retry to sign in');
    expect(SIGN_IN_INSTRUCTION.test(surface.textContent ?? '')).toBe(false);
    expect(offerButton().getAttribute('data-auth-offer-kind')).toBe('retry');
    expect(offerButton()).toHaveAccessibleDescription(/computer running this agent.*Try again/);

    await userEvent.click(within(surface).getByRole('button', { name: 'Try again' }));
    expect(retryThread).toHaveBeenCalledWith('thread-1');
  });

  test('an empty transcript on a dead thread offers a way out instead of claiming it is connecting', () => {
    for (const [status, kind, label] of [
      ['exited', 'new-chat', 'New chat with Claude'],
      ['error', 'retry', 'Try again'],
    ] as const) {
      const view = render(<ThreadView info={makeInfo({ archived: false, status })} />);
      const surface = screen.getByTestId('agent-thread-transcript');
      expect({ status, connecting: surface.textContent?.includes('Connecting to') }).toEqual({
        status,
        connecting: false,
      });
      const offer = screen.getByTestId('agent-thread-auth-action');
      expect({
        status,
        kind: offer.getAttribute('data-auth-offer-kind'),
        label: offer.textContent,
      }).toEqual({ status, kind, label });
      view.unmount();
    }
  });

  test('the live auth card itself carries the terminal action, not just the sentence', async () => {
    const launches: { prompt: unknown; cli: unknown }[] = [];
    const onLaunch = (event: Event) => {
      const { prompt, cli } = (event as CustomEvent).detail;
      launches.push({ prompt, cli });
    };
    window.addEventListener('openknowledge:terminal-launch', onLaunch);
    Object.assign(window, {
      okDesktop: {
        config: { ptyAvailable: true, capabilities: { localFs: true } },
        terminal: { cliInstalledMap: () => Promise.resolve({ claude: true }) },
      },
    });
    try {
      const noMethods = authNotice({ authMethods: undefined, machineDetail: '' });
      model = makeModel({ turnActive: false, items: [noMethods] });
      render(
        <ThreadView
          info={makeInfo({
            archived: false,
            status: 'auth_required',
            agent: { id: 'claude-acp', name: 'Claude Agent', source: 'registry' },
          })}
        />,
      );

      const surface = authSurface();
      await waitFor(() =>
        expect(within(surface).getByTestId('agent-thread-auth-action')).toBeTruthy(),
      );
      expect(
        within(surface)
          .getByTestId('agent-thread-auth-action')
          .getAttribute('data-auth-offer-kind'),
      ).toBe('terminal-sign-in');
      expect(surface.textContent).toContain('Claude needs you to sign in.');

      await userEvent.click(within(surface).getByTestId('agent-thread-auth-action'));
      expect(launches).toEqual([{ prompt: '', cli: 'claude' }]);
    } finally {
      window.removeEventListener('openknowledge:terminal-launch', onLaunch);
      Reflect.deleteProperty(window, 'okDesktop');
    }
  });

  test('an agent whose sign-in is a terminal command runs that command in the terminal', async () => {
    const launches: unknown[] = [];
    const onLaunch = (event: Event) => launches.push((event as CustomEvent).detail);
    window.addEventListener('openknowledge:terminal-launch', onLaunch);
    Object.assign(window, {
      okDesktop: {
        config: { ptyAvailable: true, capabilities: { localFs: true } },
        terminal: { cliInstalledMap: () => Promise.resolve({}) },
      },
    });
    try {
      model = makeModel({
        turnActive: false,
        items: [
          authNotice({
            authMethods: [
              {
                id: 'auggie-login',
                name: 'Log in with Auggie',
                kind: 'terminal',
                terminalLaunchAvailable: true,
              },
            ],
          }),
        ],
      });
      render(
        <ThreadView
          info={makeInfo({
            archived: false,
            status: 'auth_required',
            agent: { id: 'auggie', name: 'Auggie', source: 'custom' },
          })}
        />,
      );

      await waitFor(() =>
        expect(offerButton().getAttribute('data-auth-offer-kind')).toBe('terminal-sign-in'),
      );
      expect(authSurface().textContent).toContain('Auggie needs you to sign in.');
      expect(authSurface().textContent).toContain('Log in with Auggie');

      await userEvent.click(offerButton());
      await waitFor(() =>
        expect(launches).toEqual([
          {
            kind: 'command',
            label: 'Log in with Auggie',
            command: FIXTURE_TERMINAL_LAUNCH,
            signInThreadId: 'thread-1',
          },
        ]),
      );
      expect(terminalAuthLaunch).toHaveBeenCalledWith('thread-1', 'auggie-login');
      expect(retryThread).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('openknowledge:terminal-launch', onLaunch);
      Reflect.deleteProperty(window, 'okDesktop');
    }
  });

  test('each of several terminal sign-ins has its own button, which opens that one', async () => {
    const launches: unknown[] = [];
    const onLaunch = (event: Event) => launches.push((event as CustomEvent).detail);
    window.addEventListener('openknowledge:terminal-launch', onLaunch);
    Object.assign(window, {
      okDesktop: {
        config: { ptyAvailable: true, capabilities: { localFs: true } },
        terminal: { cliInstalledMap: () => Promise.resolve({}) },
      },
    });
    const terminalMethod = (id: string, name: string) => ({
      id,
      name,
      kind: 'terminal',
      terminalLaunchAvailable: true as const,
    });
    const longName = 'Company account with single sign-on through your identity provider';
    try {
      model = makeModel({
        turnActive: false,
        items: [
          authNotice({
            authMethods: [
              terminalMethod('personal', 'Personal plan'),
              terminalMethod('company', longName),
              { id: 'key', name: 'API key', kind: 'env_var' },
            ],
          }),
        ],
      });
      render(
        <ThreadView
          info={makeInfo({
            archived: false,
            status: 'auth_required',
            agent: { id: 'auggie', name: 'Auggie', source: 'custom' },
          })}
        />,
      );

      const surface = authSurface();
      const second = await within(surface).findByRole('button', { name: longName });
      expect(within(surface).getByRole('button', { name: 'Personal plan' })).toBeTruthy();
      expect(second.scrollWidth).toBeLessThanOrEqual(second.clientWidth);
      expect(
        within(surface)
          .getAllByTestId('agent-thread-auth-manual')
          .map((item) => item.textContent),
      ).toEqual(['API key']);

      await userEvent.click(second);
      await waitFor(() =>
        expect(launches).toEqual([
          {
            kind: 'command',
            label: longName,
            command: FIXTURE_TERMINAL_LAUNCH,
            signInThreadId: 'thread-1',
          },
        ]),
      );
      expect(terminalAuthLaunch.mock.calls).toEqual([['thread-1', 'company']]);
    } finally {
      window.removeEventListener('openknowledge:terminal-launch', onLaunch);
      Reflect.deleteProperty(window, 'okDesktop');
    }
  });

  test.for([
    { agent: { id: 'own-agent', name: 'Own Agent', source: 'custom' as const }, installed: {} },
    {
      agent: { id: 'claude-acp', name: 'Claude Agent', source: 'registry' as const },
      installed: { claude: true },
    },
  ])(
    'a terminal sign-in of $agent.name beside a browser one has its own button, second to it, and closing its terminal leaves the browser one running',
    async ({ agent, installed }) => {
      const launches: unknown[] = [];
      const onLaunch = (event: Event) => launches.push((event as CustomEvent).detail);
      window.addEventListener('openknowledge:terminal-launch', onLaunch);
      vi.stubGlobal('okDesktop', {
        config: { ptyAvailable: true, capabilities: { localFs: true } },
        terminal: { cliInstalledMap: () => Promise.resolve(installed) },
      });
      onTestFinished(() => {
        window.removeEventListener('openknowledge:terminal-launch', onLaunch);
        vi.unstubAllGlobals();
      });
      model = makeModel({
        turnActive: false,
        items: [
          authNotice({
            authMethods: [
              {
                id: 'command',
                name: 'Company account',
                kind: 'terminal',
                terminalLaunchAvailable: true,
              },
              { id: 'browser', name: 'Personal plan' },
              { id: 'key', name: 'API key', kind: 'env_var' },
            ],
          }),
        ],
      });
      const HarnessCli = () => (
        <output data-testid="harness-cli">{useHarnessTerminalCli(agent.id) ?? 'none'}</output>
      );
      const chat = (status: ThreadInfo['status']) => (
        <>
          <ThreadView info={makeInfo({ archived: false, status, agent })} />
          <HarnessCli />
        </>
      );
      const view = render(chat('auth_required'));
      await waitFor(() =>
        expect(screen.getByTestId('harness-cli').textContent).toBe(
          installed.claude === true ? 'claude' : 'none',
        ),
      );

      const surface = within(authSurface());
      const names = (testId: string) =>
        surface.getAllByTestId(testId).map((item) => item.textContent);
      await waitFor(() =>
        expect(names('agent-thread-auth-method')).toEqual(['Personal plan', 'Company account']),
      );
      expect(names('agent-thread-auth-manual')).toEqual(['API key']);

      await userEvent.click(surface.getByRole('button', { name: 'Company account' }));
      await waitFor(() =>
        expect(launches).toEqual([
          {
            kind: 'command',
            label: 'Company account',
            command: FIXTURE_TERMINAL_LAUNCH,
            signInThreadId: 'thread-1',
          },
        ]),
      );
      expect(terminalAuthLaunch.mock.calls).toEqual([['thread-1', 'command']]);
      expect(authenticateThread).not.toHaveBeenCalled();

      await userEvent.click(surface.getByRole('button', { name: 'Personal plan' }));
      expect(authenticateThread.mock.calls).toEqual([['thread-1', 'browser']]);
      expect(terminalAuthLaunch).toHaveBeenCalledOnce();

      view.rerender(chat('authenticating'));
      act(() => {
        notifySignInTerminalExited('thread-1');
      });
      expect(retryThread).not.toHaveBeenCalled();
    },
  );

  test('a sign-in launch the server refuses becomes a toast, never a terminal', async () => {
    renderWithI18n(<BaseToaster />);
    const launches: unknown[] = [];
    const onLaunch = (event: Event) => launches.push((event as CustomEvent).detail);
    window.addEventListener('openknowledge:terminal-launch', onLaunch);
    Object.assign(window, {
      okDesktop: {
        config: { ptyAvailable: true, capabilities: { localFs: true } },
        terminal: { cliInstalledMap: () => Promise.resolve({}) },
      },
    });
    terminalAuthLaunch.mockRejectedValueOnce(
      new Error('this agent offers no terminal sign-in by that name'),
    );
    try {
      model = makeModel({
        turnActive: false,
        items: [
          authNotice({
            authMethods: [
              {
                id: 'auggie-login',
                name: 'Log in with Auggie',
                kind: 'terminal',
                terminalLaunchAvailable: true,
              },
            ],
          }),
        ],
      });
      render(
        <ThreadView
          info={makeInfo({
            archived: false,
            status: 'auth_required',
            agent: { id: 'auggie', name: 'Auggie', source: 'custom' },
          })}
        />,
      );

      await waitFor(() =>
        expect(offerButton().getAttribute('data-auth-offer-kind')).toBe('terminal-sign-in'),
      );
      await userEvent.click(offerButton());
      await waitFor(() =>
        expect(shownErrors()).toContainEqual(
          expect.objectContaining({
            title: 'Sign-in failed: this agent offers no terminal sign-in by that name',
          }),
        ),
      );
      expect(launches).toEqual([]);
      expect(retryThread).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('openknowledge:terminal-launch', onLaunch);
      Reflect.deleteProperty(window, 'okDesktop');
    }
  });

  test.each<[string, ThreadAuthMethod[]]>([
    ['offers no sign-in of its own', []],
    [
      'offers its own for one kind of account at a time',
      [
        {
          id: 'claude-ai-login',
          name: 'Claude Subscription',
          kind: 'terminal',
          terminalLaunchAvailable: true,
        },
        {
          id: 'console-login',
          name: 'Anthropic Console',
          kind: 'terminal',
          terminalLaunchAvailable: true,
        },
      ],
    ],
  ])(
    'once it is known to be installed, the harness CLI opens for a sign-in, naming the chat, when the agent %s',
    async (_, authMethods) => {
      const installed = Promise.withResolvers<{ claude: boolean }>();
      const launches: unknown[] = [];
      const onLaunch = (event: Event) => launches.push((event as CustomEvent).detail);
      window.addEventListener('openknowledge:terminal-launch', onLaunch);
      Object.assign(window, {
        okDesktop: {
          config: { ptyAvailable: true, capabilities: { localFs: true } },
          terminal: { cliInstalledMap: () => installed.promise },
        },
      });
      try {
        model = makeModel({ turnActive: false, items: [authNotice({ authMethods })] });
        render(
          <ThreadView
            info={makeInfo({
              archived: false,
              status: 'auth_required',
              agent: { id: 'claude-acp', name: 'Claude Agent', source: 'registry' },
            })}
          />,
        );
        expect(authSurface().textContent).toContain('Claude needs you to sign in.');
        expect(within(authSurface()).queryByTestId('agent-thread-auth-action')).toBeNull();
        expect(authSurface().textContent).not.toContain('claude auth login');

        installed.resolve({ claude: true });
        await waitFor(() =>
          expect(offerButton().getAttribute('data-auth-offer-kind')).toBe('terminal-sign-in'),
        );
        await userEvent.click(
          within(authSurface()).getByRole('button', { name: 'Open terminal to sign in' }),
        );
        expect(launches).toEqual([
          { kind: 'cli', prompt: '', cli: 'claude', stage: false, signInThreadId: 'thread-1' },
        ]);
        expect(retryThread).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener('openknowledge:terminal-launch', onLaunch);
        Reflect.deleteProperty(window, 'okDesktop');
      }
    },
  );

  test('closing the sign-in terminal retries the chat and re-sends the message it held back', async () => {
    retryThread.mockResolvedValueOnce(makeInfo({ status: 'ready' }));
    const agent = { id: 'claude-acp', name: 'Claude Agent', source: 'registry' as const };
    model = makeModel({
      turnActive: false,
      items: [
        { kind: 'message', role: 'user', text: 'summarise the standup', messageId: 'u1', seq: 0 },
        { ...authNotice({ authMethods: undefined }), shownUserMessageSeq: 0 },
      ],
    });
    const view = render(
      <ThreadView info={makeInfo({ archived: false, status: 'auth_required', agent })} />,
    );
    await screen.findByTestId('agent-thread-notice');

    act(() => {
      notifySignInTerminalExited('thread-1');
    });
    await waitFor(() => expect(retryThread).toHaveBeenCalledWith('thread-1'));
    await waitFor(() =>
      expect(prompt).toHaveBeenCalledWith(
        'thread-1',
        'summarise the standup',
        undefined,
        undefined,
        0,
      ),
    );

    view.rerender(<ThreadView info={makeInfo({ archived: false, status: 'ready', agent })} />);
    expect(screen.getAllByTestId('agent-thread-user-message')).toHaveLength(1);
  });

  test('a sign-in terminal closing for another chat, or after recovery, retries nothing', async () => {
    model = makeModel({
      turnActive: false,
      items: [
        { kind: 'message', role: 'user', text: 'summarise the standup', messageId: 'u1' },
        authNotice({ authMethods: undefined }),
      ],
    });
    const view = render(
      <ThreadView info={makeInfo({ archived: false, status: 'auth_required' })} />,
    );
    await screen.findByTestId('agent-thread-notice');
    act(() => {
      notifySignInTerminalExited('thread-2');
    });
    expect(retryThread).not.toHaveBeenCalled();

    view.rerender(<ThreadView info={makeInfo({ archived: false, status: 'ready' })} />);
    act(() => {
      notifySignInTerminalExited('thread-1');
    });
    expect(retryThread).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
  });

  test('Already signed in? Try again re-sends the held message once the agent is ready', async () => {
    retryThread.mockResolvedValueOnce(makeInfo({ status: 'ready' }));
    model = makeModel({
      turnActive: false,
      items: [
        { kind: 'message', role: 'user', text: 'summarise the standup', messageId: 'u1', seq: 0 },
        { ...authNotice({ authMethods: undefined }), shownUserMessageSeq: 0 },
      ],
    });
    const agent = { id: 'claude-acp', name: 'Claude', source: 'registry' } as const;
    render(<ThreadView info={makeInfo({ archived: false, status: 'auth_required', agent })} />);

    const notice = within(authSurface());
    const retry = notice.getByRole('button', { name: 'Try again' });
    const guidance = notice.getByText(
      /claude auth login.*terminal.*computer running this agent.*Try again.*isn't found, install it or add it to your PATH/,
    );
    expect(guidance).toBeVisible();
    expect(retry).toHaveAccessibleDescription(guidance.textContent);
    await userEvent.click(retry);
    await waitFor(() =>
      expect(prompt).toHaveBeenCalledWith(
        'thread-1',
        'summarise the standup',
        undefined,
        undefined,
        0,
      ),
    );
  });

  test('a retry that leaves the agent signed out re-sends nothing', async () => {
    retryThread.mockResolvedValueOnce(makeInfo({ status: 'auth_required' }));
    model = makeModel({
      turnActive: false,
      items: [
        { kind: 'message', role: 'user', text: 'summarise the standup', messageId: 'u1', seq: 0 },
        { ...authNotice({ authMethods: undefined }), shownUserMessageSeq: 0 },
      ],
    });
    render(<ThreadView info={makeInfo({ archived: false, status: 'auth_required' })} />);

    await userEvent.click(within(authSurface()).getByTestId('agent-thread-retry'));
    await waitFor(() => expect(retryThread).toHaveBeenCalledWith('thread-1'));
    await waitFor(() =>
      expect(within(authSurface()).getByTestId('agent-thread-retry').hasAttribute('disabled')).toBe(
        false,
      ),
    );
    expect(prompt).not.toHaveBeenCalled();
  });
});

function chatSpeech() {
  return screen.getByTestId('chat-announcements').textContent;
}

async function framesPass() {
  await act(async () => {
    for (let frame = 0; frame < 4; frame += 1)
      await new Promise((resolve) => requestAnimationFrame(resolve));
  });
}

function readyStatus() {
  return within(screen.getByTestId('chat-announcements')).getByRole('status');
}

describe('ThreadView start progress', () => {
  function transcriptItem(): RenderedItem {
    return { kind: 'message', role: 'user', text: 'summarise the standup', messageId: 'u1' };
  }

  test('a start says installing or starting, in the chat and to assistive tech, with a transcript or without one', () => {
    vi.useFakeTimers();
    const messages = ['Installing Claude…', 'Starting Claude…'];
    for (const items of [[], [transcriptItem()]]) {
      for (const [status, message] of [
        ['installing', 'Installing Claude…'],
        ['spawning', 'Starting Claude…'],
      ] as const) {
        model = makeModel({ turnActive: false, items });
        const view = render(<ThreadView info={makeInfo({ archived: false, status })} />);
        act(() => {
          vi.advanceTimersByTime(200);
        });

        const transcript = screen.getByTestId('agent-thread-transcript').textContent ?? '';
        expect(messages.filter((candidate) => transcript.includes(candidate))).toEqual([message]);
        const statuses = within(screen.getByTestId('chat-announcements')).getAllByRole('status');
        expect(
          statuses
            .map((node) => node.textContent)
            .filter(Boolean)
            .at(-1),
        ).toBe(message);
        expect(screen.queryByTestId('agent-thread-auth-action')).toBeNull();
        view.unmount();
      }
    }
  });

  test('the start status is announced again after the install probe', () => {
    vi.useFakeTimers();
    model = makeModel({ turnActive: false, items: [] });
    const { rerender } = render(<ThreadView info={makeInfo({ status: 'spawning' })} />);
    const first = readyStatus();
    expect(first).toHaveAttribute('aria-live', 'polite');
    expect(first).toHaveAttribute('aria-atomic', 'true');
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(first).toHaveTextContent('Starting Claude…');
    rerender(<ThreadView info={makeInfo({ status: 'installing' })} />);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    rerender(<ThreadView info={makeInfo({ status: 'spawning' })} />);
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(chatSpeech()).toBe('Starting Claude…Installing Claude…Starting Claude…');
  });

  test.for([
    { end: 'ready', says: 'Claude is ready' },
    { end: 'error', says: "Claude couldn't start" },
  ] as const)(
    'a start that ends in $end announces $says, until a turn runs',
    async ({ end, says }) => {
      model = makeModel({ turnActive: false, items: [] });
      const { rerender } = render(<ThreadView info={makeInfo({ status: 'spawning' })} />);
      const region = readyStatus();

      rerender(<ThreadView info={makeInfo({ status: end })} />);
      await waitFor(() => expect(region.textContent).toBe(says));

      rerender(<ThreadView info={makeInfo({ status: 'running' })} />);
      expect(chatSpeech()).toBe(says);
    },
  );

  test('a crash after start shows a plain headline and summary, with the stderr behind Show details', async () => {
    model = makeModel({
      turnActive: false,
      items: [
        {
          kind: 'notice',
          tone: 'error',
          attempts: 1,
          text: 'agent exited (127)',
          failure: {
            reason: 'exited',
            exit: { exitCode: 127, signal: null, cause: 'command-not-found' },
            machineDetail:
              'npm warn deprecated node-domexception@1.0.0\nsh: cline: command not found',
          },
        },
      ],
    });
    render(<ThreadView info={makeInfo({ archived: false, status: 'exited' })} />);

    const card = screen.getByTestId('agent-thread-notice');
    expect(card.textContent).toContain('Claude stopped unexpectedly.');
    expect(card.textContent).toContain('A command the agent needs was not found (exit code 127).');
    expect(card.textContent).not.toContain('agent exited (127)');
    expect(card.getAttribute('aria-live')).toBeNull();
    const newChat = screen.getByTestId('agent-thread-auth-action');
    expect(newChat.getAttribute('data-auth-offer-kind')).toBe('new-chat');
    expect(newChat.textContent).toContain('New chat with Claude');
    expect(screen.queryByTestId('agent-thread-notice-details')).toBeNull();
    await userEvent.click(screen.getByTestId('agent-thread-notice-details-toggle'));
    expect(screen.getByTestId('agent-thread-notice-details').textContent).toContain(
      'sh: cline: command not found',
    );
  });

  const crashNotice = (
    exit: ThreadExitDiagnosis,
    machineDetail: string,
    seq?: number,
  ): RenderedItem => ({
    kind: 'notice',
    seq,
    tone: 'error',
    attempts: 1,
    text: 'agent exited',
    failure: { reason: 'exited', exit, machineDetail },
  });

  test('a crash is announced through a region mounted before it, and opening details adds nothing to it', async () => {
    model = makeModel({ turnActive: false, items: [] });
    const { rerender } = render(
      <ThreadView info={makeInfo({ archived: false, status: 'ready' })} />,
    );
    const region = readyStatus();
    expect(region.getAttribute('role')).toBe('status');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.textContent).toBe('');

    model = makeModel({
      turnActive: false,
      items: [
        crashNotice(
          { exitCode: 127, signal: null, cause: 'command-not-found' },
          'sh: cline: command not found',
        ),
      ],
    });
    rerender(<ThreadView info={makeInfo({ archived: false, status: 'exited' })} />);

    await waitFor(() => expect(region.textContent).toContain('Claude stopped unexpectedly.'));
    expect(region.textContent).toMatch(
      /^Claude stopped unexpectedly\. A command the agent needs was not found \(exit code 127\)\./,
    );
    const announced = region.textContent;
    await userEvent.click(screen.getByTestId('agent-thread-notice-details-toggle'));
    expect(
      screen.getByTestId('agent-thread-notice-details').closest('[aria-live]'),
    ).toHaveAttribute('aria-live', 'off');
    expect(region.textContent).toBe(announced);
  });

  test('a crash that ends a start is announced once', async () => {
    model = makeModel({ turnActive: false, items: [] });
    const { rerender } = render(
      <ThreadView info={makeInfo({ archived: false, status: 'spawning' })} />,
    );
    model = makeModel({
      turnActive: false,
      items: [
        crashNotice(
          { exitCode: 127, signal: null, cause: 'command-not-found' },
          'sh: cline: command not found',
        ),
      ],
    });
    rerender(<ThreadView info={makeInfo({ archived: false, status: 'exited' })} />);

    await waitFor(() => expect(chatSpeech()).toBe("Claude couldn't start"));
  });

  test('a crash while waiting for sign-in leaves one card with an action and one announcement', async () => {
    const signIn: RenderedItem = {
      kind: 'notice',
      tone: 'info',
      attempts: 1,
      text: 'sign in required',
      failure: { reason: 'auth-required', authMethods: [{ id: 'login', name: 'Login' }] },
    };
    model = makeModel({ turnActive: false, items: [signIn] });
    const { rerender } = render(
      <ThreadView info={makeInfo({ archived: false, status: 'auth_required' })} />,
    );
    model = makeModel({
      turnActive: false,
      items: [
        signIn,
        crashNotice(
          { exitCode: 127, signal: null, cause: 'command-not-found' },
          'sh: cline: command not found',
        ),
      ],
    });
    rerender(<ThreadView info={makeInfo({ archived: false, status: 'exited' })} />);

    const [signInCard, crashCard] = screen.getAllByTestId('agent-thread-notice');
    expect(signInCard?.textContent).toContain('Claude needed you to sign in.');
    expect(crashCard?.textContent).toContain('Claude stopped unexpectedly.');
    const actions = screen.getAllByTestId('agent-thread-auth-action');
    expect(actions).toHaveLength(1);
    expect(crashCard?.contains(actions[0] ?? null)).toBe(true);
    expect(actions[0]?.getAttribute('data-auth-offer-kind')).toBe('new-chat');
    await waitFor(() => expect(chatSpeech()).toBe("Claude couldn't start"));
  });

  test('a crash in a closed chat is not announced again', async () => {
    const heard = recordChatSpeech();
    model = makeModel({
      turnActive: false,
      items: [crashNotice({ exitCode: 1, signal: null, cause: 'unknown' }, 'boom', 5)],
    });
    render(<ThreadView info={makeInfo({ archived: true, status: 'exited' })} />);
    expect(screen.getByTestId('agent-thread-notice')).toBeDefined();
    await framesPass();
    expect(heard()).toEqual([]);
  });

  test('the inline error line on a crash comes from the recent stderr the cause was read from', () => {
    const recent = Array.from(
      { length: THREAD_EXIT_STDERR_WINDOW_LINES },
      (_, index) => `progress line ${index}`,
    ).join('\n');
    const outOfMemory: ThreadExitDiagnosis = {
      exitCode: 134,
      signal: null,
      cause: 'out-of-memory',
    };
    model = makeModel({
      turnActive: false,
      items: [crashNotice(outOfMemory, `Error: retrying connection\n${recent}`)],
    });
    const { unmount } = render(
      <ThreadView info={makeInfo({ archived: false, status: 'exited' })} />,
    );
    expect(screen.queryByTestId('agent-thread-notice-root-cause')).toBeNull();
    unmount();

    model = makeModel({
      turnActive: false,
      items: [crashNotice(outOfMemory, `${recent}\nError: listen EADDRINUSE`)],
    });
    render(<ThreadView info={makeInfo({ archived: false, status: 'exited' })} />);
    expect(screen.getByTestId('agent-thread-notice-root-cause').textContent).toBe(
      'Error: listen EADDRINUSE',
    );
  });

  test('a probe that settles inside the show delay never paints the install label', () => {
    vi.useFakeTimers();
    model = makeModel({ turnActive: false, items: [] });
    const { rerender } = render(
      <ThreadView info={makeInfo({ archived: false, status: 'spawning' })} />,
    );

    rerender(<ThreadView info={makeInfo({ archived: false, status: 'installing' })} />);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(chatSpeech()).toMatch(/Starting Claude…$/);
    expect(screen.getByTestId('agent-thread-transcript').textContent).not.toContain('Installing');

    rerender(<ThreadView info={makeInfo({ archived: false, status: 'spawning' })} />);
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(chatSpeech()).not.toContain('Installing');
    expect(screen.getByTestId('agent-thread-transcript').textContent).not.toContain('Installing');
  });

  test('the install label paints only after its delay, in both places at once, and then holds for its minimum window', () => {
    vi.useFakeTimers();
    model = makeModel({ turnActive: false, items: [] });
    const { rerender } = render(
      <ThreadView info={makeInfo({ archived: false, status: 'spawning' })} />,
    );

    rerender(<ThreadView info={makeInfo({ archived: false, status: 'installing' })} />);
    act(() => {
      vi.advanceTimersByTime(199);
    });
    expect(chatSpeech()).toMatch(/Starting Claude…$/);
    expect(screen.getByTestId('agent-thread-transcript').textContent).toContain('Starting Claude…');
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(chatSpeech()).toMatch(/Installing Claude…$/);

    act(() => {
      vi.advanceTimersByTime(50);
    });
    rerender(<ThreadView info={makeInfo({ archived: false, status: 'spawning' })} />);
    act(() => {
      vi.advanceTimersByTime(249);
    });
    expect(chatSpeech()).toMatch(/Installing Claude…$/);
    expect(screen.getByTestId('agent-thread-transcript').textContent).toContain(
      'Installing Claude…',
    );

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(chatSpeech()).toMatch(/Starting Claude…$/);
    expect(screen.getByTestId('agent-thread-transcript').textContent).toContain('Starting Claude…');
  });

  test('a brand-new thread commits the start-status region before its first label', async () => {
    model = makeModel({ turnActive: false, items: [] });
    render(<ThreadView info={makeInfo({ status: 'spawning' })} />);
    const region = readyStatus();
    expect(region).toBeEmptyDOMElement();
    await waitFor(() => expect(region).toHaveTextContent('Starting Claude…'));
  });
});

describe('ThreadView attachment budget and clear fence (PRD-8453)', () => {
  const fireDrop = (files: readonly File[]) => {
    const root = document.querySelector('[data-agent-thread-root]');
    if (root === null) throw new Error('agent-thread-root not mounted');
    act(() => {
      fireFileDrag(root, 'drop', filesDataTransfer(files));
    });
  };

  const overBudgetPng = (name: string) =>
    new File([new Uint8Array(Math.ceil(MAX_TOTAL_ATTACHMENT_BYTES * 0.6))], name, {
      type: 'image/png',
    });

  const smallPng = (name: string) =>
    new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: 'image/png' });

  test('an image dropped on an agent that takes none is refused and logged', async () => {
    renderWithI18n(<BaseToaster />);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    model = makeModel({ items: [], turnActive: false });
    render(
      <ThreadView info={makeInfo({ status: 'ready', promptCapabilities: { image: false } })} />,
    );

    fireDrop([smallPng('a.png')]);

    await waitFor(() =>
      expect(shownErrors()).toContainEqual(
        expect.objectContaining({ title: "Claude doesn't accept image attachments." }),
      ),
    );
    expect(warn).toHaveBeenCalledWith(
      '[acp-attachment] refused',
      expect.objectContaining({ surface: 'agent-chat', reason: 'images-not-accepted' }),
    );
  });

  test('a photo too big to send whole attaches as a copy shrunk to fit', async () => {
    stubImageCanvas({ width: 4000, height: 3000 });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    model = makeModel({ items: [], turnActive: false });
    render(
      <ThreadView info={makeInfo({ status: 'ready', promptCapabilities: { image: true } })} />,
    );

    fireDrop([
      new File([new Uint8Array(MAX_TOTAL_ATTACHMENT_BYTES * 3)], 'photo.png', {
        type: 'image/png',
      }),
    ]);

    await waitFor(() =>
      expect(screen.queryAllByTestId('agent-thread-pending-image-preview')).toHaveLength(1),
    );
    expect(screen.getByTestId('agent-thread-drop-notice').textContent).toBe('');
  });

  test('a second photo too big to send whole is shrunk into what the first left of the budget', async () => {
    stubImageCanvas({ width: 4000, height: 3000, bytesPerPixel: 0.15 });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    model = makeModel({ items: [], turnActive: false });
    render(
      <ThreadView info={makeInfo({ status: 'ready', promptCapabilities: { image: true } })} />,
    );
    const photo = (name: string) =>
      new File([new Uint8Array(MAX_TOTAL_ATTACHMENT_BYTES * 3)], name, { type: 'image/png' });

    fireDrop([photo('one.png'), photo('two.png')]);

    await waitFor(() =>
      expect(screen.queryAllByTestId('agent-thread-pending-image-preview')).toHaveLength(2),
    );
    expect(screen.getByTestId('agent-thread-drop-notice').textContent).toBe('');
  });

  test('interleaved drops cannot stack attachments past the aggregate byte budget', async () => {
    model = makeModel({ items: [], turnActive: false });
    render(
      <ThreadView info={makeInfo({ status: 'ready', promptCapabilities: { image: true } })} />,
    );

    fireDrop([overBudgetPng('one.png')]);
    fireDrop([overBudgetPng('two.png')]);

    const notice = await screen.findByTestId('agent-thread-drop-notice');
    await waitFor(() => expect(notice.textContent).toContain("can't total more than"));
    expect(screen.queryAllByTestId('agent-thread-pending-image-preview')).toHaveLength(1);
  });

  test('a drop past the budget attaches what fits, text files included, and names only the budget refusal', async () => {
    model = makeModel({ items: [], turnActive: false });
    render(
      <ThreadView info={makeInfo({ status: 'ready', promptCapabilities: { image: true } })} />,
    );

    fireDrop([
      overBudgetPng('one.png'),
      overBudgetPng('two.png'),
      new File(['content'], 'notes.txt', { type: 'text/plain' }),
    ]);

    const notice = await screen.findByTestId('agent-thread-drop-notice');
    await waitFor(() => expect(notice.textContent).toContain("can't total more than"));
    expect(notice.textContent).toContain('Skipped 1 file');
    expect(screen.getAllByTestId('agent-thread-pending-image-remove')).toHaveLength(2);
  });

  test('Enter during an in-flight read is held — the attachment survives to ride the send once it settles', async () => {
    model = makeModel({ items: [], turnActive: false });
    render(
      <ThreadView info={makeInfo({ status: 'ready', promptCapabilities: { image: true } })} />,
    );
    const composer = screen.getByTestId('agent-thread-composer');

    fireEvent.change(composer, { target: { value: 'first prompt' } });
    fireDrop([smallPng('late.png')]);
    expect(screen.queryAllByTestId('agent-thread-pending-upload')).toHaveLength(1);
    expect(screen.getByTestId('agent-thread-drop-notice').textContent).toContain('Uploading');
    fireEvent.keyDown(composer, { key: 'Enter' });

    expect(prompt).not.toHaveBeenCalled();
    expect(screen.queryAllByTestId('agent-thread-pending-upload')).toHaveLength(1);

    await waitFor(() =>
      expect(screen.queryAllByTestId('agent-thread-pending-image-preview')).toHaveLength(1),
    );
    expect(screen.getByTestId('agent-thread-drop-notice').textContent).not.toContain('Uploading');

    fireEvent.keyDown(composer, { key: 'Enter' });
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(prompt).toHaveBeenCalledWith(
      'thread-1',
      'first prompt',
      expect.arrayContaining([expect.objectContaining({ kind: 'image', name: 'late.png' })]),
    );
    await waitFor(() => expect(screen.queryByTestId('agent-thread-pending-images')).toBeNull());
  });

  test('Steer is held while an attachment read is in flight — nothing ships without the image', async () => {
    model = makeModel({ items: [], turnActive: true });
    render(
      <ThreadView info={makeInfo({ status: 'running', promptCapabilities: { image: true } })} />,
    );
    const composer = screen.getByTestId('agent-thread-composer');

    fireEvent.change(composer, { target: { value: 'actually, do this instead' } });
    fireDrop([smallPng('late.png')]);
    expect(screen.queryAllByTestId('agent-thread-pending-upload')).toHaveLength(1);

    const steerButton = screen.getByTestId('agent-thread-steer');
    expect(steerButton).toHaveProperty('disabled', true);
    fireEvent.click(steerButton);

    expect(steer).not.toHaveBeenCalled();
    expect(screen.queryAllByTestId('agent-thread-pending-upload')).toHaveLength(1);
  });

  test('the send button waits for an in-flight read to settle', async () => {
    model = makeModel({ items: [], turnActive: false });
    render(
      <ThreadView info={makeInfo({ status: 'ready', promptCapabilities: { image: true } })} />,
    );
    const composer = screen.getByTestId('agent-thread-composer');
    fireEvent.change(composer, { target: { value: 'describe the screenshot' } });

    fireDrop([smallPng('shot.png')]);

    expect(screen.getByTestId('agent-thread-send')).toHaveProperty('disabled', true);
    await waitFor(() =>
      expect(screen.queryAllByTestId('agent-thread-pending-image-preview')).toHaveLength(1),
    );
    expect(screen.getByTestId('agent-thread-send')).toHaveProperty('disabled', false);
  });

  test('the draft reader reports an in-flight read and clears it once the read settles', async () => {
    model = makeModel({ items: [], turnActive: false });
    render(
      <ThreadView info={makeInfo({ status: 'ready', promptCapabilities: { image: true } })} />,
    );
    const composer = screen.getByTestId('agent-thread-composer');
    fireEvent.change(composer, { target: { value: 'describe the screenshot' } });

    fireDrop([smallPng('shot.png')]);

    expect(screen.queryAllByTestId('agent-thread-pending-upload')).toHaveLength(1);
    expect(readThreadDraft('thread-1')?.uploadsPending).toBe(true);
    await waitFor(() => {
      expect(screen.queryAllByTestId('agent-thread-pending-image-preview')).toHaveLength(1);
      expect(screen.queryAllByTestId('agent-thread-pending-upload')).toHaveLength(0);
    });
    await waitFor(() => {
      const settled = readThreadDraft('thread-1');
      expect(settled?.uploadsPending).toBe(false);
      expect(settled?.attachments).toEqual([
        expect.objectContaining({ kind: 'image', name: 'shot.png' }),
      ]);
    });
  });

  test('the drop highlight survives a dragleave that bubbles from a child', async () => {
    model = makeModel({ items: [], turnActive: false });
    render(
      <ThreadView info={makeInfo({ status: 'ready', promptCapabilities: { image: true } })} />,
    );
    const root = document.querySelector('[data-agent-thread-root]');
    if (root === null) throw new Error('agent-thread-root not mounted');
    const child = screen.getByTestId('agent-thread-composer');
    const dataTransfer = filesDataTransfer([smallPng('shot.png')]);

    act(() => {
      fireFileDrag(root, 'dragenter', dataTransfer);
    });
    expect(screen.queryByTestId('agent-thread-drop-overlay')).not.toBeNull();

    act(() => {
      fireFileDrag(child, 'dragenter', dataTransfer);
      fireFileDrag(root, 'dragleave', dataTransfer, child);
    });
    expect(screen.queryByTestId('agent-thread-drop-overlay')).not.toBeNull();

    act(() => {
      fireFileDrag(root, 'dragleave', dataTransfer);
    });
    expect(screen.queryByTestId('agent-thread-drop-overlay')).toBeNull();
  });
});

describe('ThreadView hands the composer what to list first', () => {
  test('the open doc and the paths this chat attached, newest first, also while a sent message is edited', async () => {
    activePath = 'notes/today';
    try {
      model = makeModel({
        turnActive: false,
        items: [
          {
            kind: 'message',
            role: 'user',
            text: 'first',
            messageId: 'm1',
            attachments: [{ kind: 'file', path: 'specs/a.md', name: 'a' }],
          },
          {
            kind: 'message',
            role: 'user',
            text: 'second',
            messageId: 'm2',
            attachments: [
              { kind: 'folder', path: 'plans', name: 'plans' },
              { kind: 'image', data: 'AAAA', mimeType: 'image/png', name: 'shot.png' },
            ],
          },
        ],
      });
      render(<ThreadView info={makeInfo({ status: 'ready' })} />);

      const handed = screen
        .getByTestId('agent-thread-composer')
        .getAttribute('data-mention-recency');
      expect(JSON.parse(handed ?? 'null')).toEqual({
        currentPath: 'notes/today',
        recentPaths: ['plans', 'specs/a.md'],
      });

      fireEvent.click(screen.getAllByTestId('agent-thread-user-message-edit')[0]);
      const editField = await screen.findByTestId('agent-thread-user-message-edit-field');
      expect(editField.getAttribute('data-mention-recency')).toBe(handed);
    } finally {
      activePath = null;
    }
  });
});

describe('ThreadView reporting a problem with the chat', () => {
  const withSettings = () =>
    makeInfo({
      status: 'ready',
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'opus',
          options: [
            { value: 'opus', name: 'Opus' },
            { value: 'sonnet', name: 'Sonnet' },
          ],
        },
      ],
    });
  const installReportBridge = () =>
    Object.assign(window, {
      okDesktop: {
        config: { mode: 'editor', projectKind: 'local' },
        bugReport: {
          crashDumpAvailability: () => Promise.resolve({ available: false }),
          captureScreenshot: () => Promise.resolve(null),
        },
      },
    });

  test('the settings menu offers no report where reports cannot be sent', async () => {
    model = makeModel({ items: [], turnActive: false });
    render(<ThreadView info={withSettings()} />);
    await userEvent.click(screen.getByRole('button', { name: /^Agent settings/ }));
    await screen.findByRole('menu');
    expect(screen.queryByTestId('agent-thread-report-problem')).toBeNull();
  });

  const CODEX = { source: 'registry', id: 'codex-acp', name: 'Codex' } as const;

  async function pickCodexUnderAgent(heading: string): Promise<ThreadAgentChoice> {
    const info = withSettings();
    const choice: ThreadAgentChoice = {
      agents: [{ source: 'registry', id: info.agent.id, name: info.agent.name }, CODEX],
      liveThreadCount: 1,
      switchingThreads: new Set(),
      onSwitch: vi.fn(),
      onOpenChat: vi.fn(),
      onPrepare: vi.fn(() => null),
      onConfigure: undefined,
    };
    render(
      <ThreadAgentChoiceContext value={choice}>
        <ThreadView info={info} />
      </ThreadAgentChoiceContext>,
    );
    await userEvent.click(screen.getByRole('button', { name: /^Agent settings/ }));
    await userEvent.click(await screen.findByTestId('agent-thread-agent-picker'));
    const agents = await screen.findByTestId('agent-thread-agent-menu');
    const list = within(agents).getByRole('group', { name: heading });
    await userEvent.click(within(list).getByRole('menuitemradio', { name: 'Codex' }));
    return choice;
  }

  test('an unsent chat moves to the agent picked under Agent', async () => {
    model = makeModel({ items: [], turnActive: false });
    const choice = await pickCodexUnderAgent('Agent');
    expect(choice.onSwitch).toHaveBeenCalledWith(withSettings().threadId, CODEX);
    expect(choice.onOpenChat).not.toHaveBeenCalled();
  });

  test('a chat whose first message was not sent keeps it, and a pick under Agent opens a new chat', async () => {
    model = makeModel({ items: [], turnActive: false });
    const threadId = withSettings().threadId;
    holdFirstMessage(threadId, { content: 'Summarize the notes' });
    onTestFinished(() => dropFirstMessage(threadId));
    const choice = await pickCodexUnderAgent('New chat');
    expect(choice.onOpenChat).toHaveBeenCalledWith(CODEX);
    expect(choice.onSwitch).not.toHaveBeenCalled();
  });

  test('a chat whose agent offers settings lists the report below them', async () => {
    installReportBridge();
    try {
      model = makeModel({ items: [], turnActive: false });
      render(<ThreadView info={withSettings()} />);
      await userEvent.click(screen.getByRole('button', { name: /^Agent settings/ }));
      const item = await screen.findByTestId('agent-thread-report-problem');
      expect(item.textContent).toBe('Report a problem with this chat…');
    } finally {
      Reflect.deleteProperty(window, 'okDesktop');
    }
  });

  test('a chat with no settings to adjust still opens a report that carries it', async () => {
    installReportBridge();
    try {
      model = makeModel({ items: [], turnActive: false });
      render(
        <ReportBugMenuTrigger>
          <ThreadView info={makeInfo({ status: 'ready' })} />
        </ReportBugMenuTrigger>,
      );
      await userEvent.click(screen.getByRole('button', { name: /^Agent settings/ }));
      await userEvent.click(await screen.findByTestId('agent-thread-report-problem'));
      const chat = await screen.findByRole(
        'checkbox',
        { name: /^This conversation/ },
        { timeout: 15_000 },
      );
      expect(chat.getAttribute('aria-checked')).toBe('false');
    } finally {
      Reflect.deleteProperty(window, 'okDesktop');
    }
  }, 30_000);

  test('the screenshot is shot before the report opens, with the settings menu marked as its launcher and no row marked', async () => {
    const stopPointerTracking = installPointerPositionTracker();
    window.dispatchEvent(
      new PointerEvent('pointermove', { clientX: 240, clientY: 160, bubbles: true }),
    );
    let captures = 0;
    let markersAtCapture = -1;
    let reportOpenAtCapture: boolean | null = null;
    Object.assign(window, {
      okDesktop: {
        config: { mode: 'editor', projectKind: 'local' },
        bugReport: {
          crashDumpAvailability: () => Promise.resolve({ available: false }),
          captureScreenshot: () => {
            captures += 1;
            markersAtCapture = document.querySelectorAll('.ok-pointer-marker').length;
            reportOpenAtCapture =
              screen.queryByRole('checkbox', { name: /^This conversation/ }) !== null;
            return Promise.resolve(null);
          },
        },
      },
    });
    try {
      model = makeModel({ items: [], turnActive: false });
      render(
        <ReportBugMenuTrigger>
          <ThreadView info={makeInfo({ status: 'ready' })} />
        </ReportBugMenuTrigger>,
      );
      await userEvent.click(screen.getByRole('button', { name: /^Agent settings/ }));
      const menu = await screen.findByTestId('agent-thread-settings-popover');
      expect(menu.hasAttribute('data-bug-report-launcher')).toBe(true);
      await userEvent.click(await screen.findByTestId('agent-thread-report-problem'));
      await screen.findByRole('checkbox', { name: /^This conversation/ }, { timeout: 15_000 });

      const competing = createBugReportController(() => {});
      onTestFinished(competing.close);
      expect(competing.start({ launcherBorne: false })).toBe(false);
      expect(captures).toBe(1);
      expect(markersAtCapture).toBe(0);
      expect(reportOpenAtCapture).toBe(false);
    } finally {
      stopPointerTracking();
      Reflect.deleteProperty(window, 'okDesktop');
    }
  }, 30_000);
});

describe('ThreadView passage cards', () => {
  const setupCard = passageAttachment({
    surface: 'wysiwyg',
    documentPath: 'guides/setup.md',
    markdown: 'Install the **CLI** first.',
    charLen: 26,
    lineCount: 1,
  });
  const buildCard = passageAttachment({
    surface: 'source',
    documentPath: 'guides/build.md',
    markdown: 'Run the build.\nThen the tests.',
    charLen: 30,
    lineCount: 2,
    sourceLineStart: 7,
    sourceLineEnd: 8,
  });

  async function stageBothCards(): Promise<HTMLTextAreaElement> {
    model = makeModel({ turnActive: false, items: [] });
    render(<ThreadView info={makeInfo({ status: 'ready' })} />);
    const composer = screen.getByTestId('agent-thread-composer') as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: 'make these consistent' } });
    await act(async () => {
      stageThreadDraftContent('thread-1', { attachments: [setupCard] });
      stageThreadDraftContent('thread-1', { attachments: [buildCard] });
    });
    return composer;
  }

  afterEach(() => {
    window.location.hash = '';
  });

  test('each Ask AI passage shows as its own card with its document and quote, keeping the typed message', async () => {
    const composer = await stageBothCards();

    expect(composer.value).toBe('make these consistent');
    const cards = screen.getAllByTestId('agent-thread-pending-passage');
    expect(cards).toHaveLength(2);
    const setup = screen.getByRole('button', { name: 'Go to the passage in setup' });
    expect(setup.textContent).toContain('Install the CLI first.');
    expect(setup.getAttribute('aria-describedby')).not.toBeNull();
    const build = screen.getByRole('button', { name: 'Go to the passage in build' });
    expect(build.textContent).toContain('Run the build. Then the tests.');
    expect(prompt).not.toHaveBeenCalled();
  });

  test('a removed card is left out and the rest go with the message', async () => {
    await stageBothCards();

    fireEvent.click(screen.getByRole('button', { name: 'Remove the passage from setup' }));
    expect(screen.getAllByTestId('agent-thread-pending-passage')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('agent-thread-send'));

    expect(prompt).toHaveBeenCalledWith('thread-1', 'make these consistent', [buildCard]);
  });

  test('a card shows the note asked with its passage under the quote, and the message box keeps only what you typed', async () => {
    const composer = await stageBothCards();
    const askedCard = passageAttachment(
      {
        surface: 'wysiwyg',
        documentPath: 'guides/pricing',
        markdown: 'Plans start at $10.',
        charLen: 19,
        lineCount: 1,
      },
      {
        text: 'Is this still the price, <@usr_7km2xp9qa4ls>?',
        mentions: [{ userId: 'usr_7km2xp9qa4ls', displayName: 'Dana Scully' }],
      },
    );

    await act(async () => {
      stageThreadDraftContent('thread-1', { attachments: [askedCard] });
    });

    expect(composer.value).toBe('make these consistent');
    const pricing = screen.getByRole('button', {
      name: 'Go to the passage in pricing',
      description: 'Plans start at $10. Is this still the price, Dana Scully?',
    });
    expect(
      pricing.querySelector('[data-user-mention][data-user-id="usr_7km2xp9qa4ls"]')?.textContent,
    ).toBe('Dana Scully');
    expect(
      screen.getByRole('button', { name: 'Go to the passage in setup' }).textContent,
    ).not.toContain('Is this still the price');
    fireEvent.click(screen.getByTestId('agent-thread-send'));

    expect(prompt).toHaveBeenCalledWith('thread-1', 'make these consistent', [
      setupCard,
      buildCard,
      askedCard,
    ]);
  });

  test('Send from the Ask AI box sends the whole draft: what was typed, the cards already there, and the new card', async () => {
    const composer = await stageBothCards();
    const askedCard = passageAttachment(
      {
        surface: 'wysiwyg',
        documentPath: 'guides/pricing',
        markdown: 'Plans start at $10.',
        charLen: 19,
        lineCount: 1,
      },
      { text: 'Is this still the price?', mentions: [] },
    );

    await act(async () => {
      stageThreadDraftContent('thread-1', { attachments: [askedCard] });
      requestThreadDraftSend('thread-1');
    });

    await waitFor(() =>
      expect(prompt).toHaveBeenCalledWith('thread-1', 'make these consistent', [
        setupCard,
        buildCard,
        askedCard,
      ]),
    );
    expect(prompt).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(composer.value).toBe(''));
    expect(screen.queryAllByTestId('agent-thread-pending-passage')).toHaveLength(0);
  });

  test('Send from the Ask AI box while the agent is working queues the card, as the chat’s own Send does', async () => {
    model = makeModel({ turnActive: true, items: [] });
    render(<ThreadView info={makeInfo({ status: 'running' })} />);

    await act(async () => {
      stageThreadDraftContent('thread-1', { attachments: [setupCard] });
      requestThreadDraftSend('thread-1');
    });

    await waitFor(() => expect(prompt).toHaveBeenCalledWith('thread-1', '', [setupCard]));
    expect(cancel).not.toHaveBeenCalled();
  });

  test('a Send asked for before the chat shows waits until its card is in the draft, then sends once', async () => {
    stageThreadDraftContent('thread-1', { attachments: [setupCard] });
    requestThreadDraftSend('thread-1');
    model = makeModel({ turnActive: false, items: [] });

    render(<ThreadView info={makeInfo({ status: 'ready' })} />);

    await waitFor(() => expect(prompt).toHaveBeenCalledWith('thread-1', '', [setupCard]));
    expect(prompt).toHaveBeenCalledTimes(1);
  });

  test('a Send from the Ask AI box goes out once, even after the chat is hidden and shown again', async () => {
    model = makeModel({ turnActive: false, items: [] });
    const chat = (mode: 'visible' | 'hidden') => (
      <Activity mode={mode}>
        <ThreadView info={makeInfo({ status: 'ready' })} />
      </Activity>
    );
    const view = render(chat('visible'));
    await act(async () => {
      stageThreadDraftContent('thread-1', { attachments: [setupCard] });
      requestThreadDraftSend('thread-1');
    });
    await waitFor(() => expect(prompt).toHaveBeenCalledWith('thread-1', '', [setupCard]));
    await waitFor(() =>
      expect(screen.queryAllByTestId('agent-thread-pending-passage')).toHaveLength(0),
    );
    await act(async () => {
      stageThreadDraftContent('thread-1', { attachments: [buildCard] });
    });
    expect(screen.getAllByTestId('agent-thread-pending-passage')).toHaveLength(1);

    await act(async () => view.rerender(chat('hidden')));
    await act(async () => view.rerender(chat('visible')));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(prompt).toHaveBeenCalledTimes(1);
    expect(screen.getAllByTestId('agent-thread-pending-passage')).toHaveLength(1);
  });

  test('a Send from the Ask AI box while a message with a file is going out carries only its card, even if that message fails', async () => {
    window.okDesktop = {
      config: { mode: 'editor', projectKind: 'local' },
      getPathForFile: (file: File) => `/Downloads/${file.name}`,
      chatAttachments: stagingBridge(),
    } as unknown as OkDesktopBridge;
    onTestFinished(() => {
      delete window.okDesktop;
    });
    let answer = () => {};
    ({ promise: promptAcknowledgement, resolve: answer } = Promise.withResolvers<void>());
    promptReceipt = { kind: 'not-sent' };
    model = makeModel({ turnActive: false, items: [] });
    render(
      <ThreadView
        info={makeInfo({
          status: 'ready',
          promptCapabilities: { image: true },
          attachmentDraftId: '11111111-2222-4333-8444-555555555555',
        })}
      />,
    );
    const composer = screen.getByTestId('agent-thread-composer');
    pasteFilesOn(composer, [new File(['x'], 'sent.pdf', { type: 'application/pdf' })]);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Remove sent.pdf' })).toBeDefined(),
    );
    fireEvent.change(composer, { target: { value: 'Read this file' } });
    fireEvent.click(screen.getByTestId('agent-thread-send'));
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));

    await act(async () => {
      stageThreadDraftContent('thread-1', { attachments: [setupCard] });
      requestThreadDraftSend('thread-1');
    });
    promptReceipt = { kind: 'accepted' };
    answer();

    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(2));
    expect(prompt).toHaveBeenLastCalledWith('thread-1', '', [setupCard]);
    expect(screen.getByRole('button', { name: 'Remove sent.pdf' })).toBeDefined();
  });

  test('a card added while a Send waits for the agent to start goes out with it, as typed text does', async () => {
    model = makeModel({ turnActive: false, items: [] });
    const view = render(<ThreadView info={makeInfo({ status: 'spawning' })} />);
    await act(async () => {
      stageThreadDraftContent('thread-1', { attachments: [setupCard] });
      requestThreadDraftSend('thread-1');
    });
    await screen.findByTestId('agent-thread-send-held');
    await act(async () => {
      stageThreadDraftContent('thread-1', { attachments: [buildCard] });
    });

    view.rerender(<ThreadView info={makeInfo({ status: 'ready' })} />);

    await waitFor(() =>
      expect(prompt).toHaveBeenCalledWith('thread-1', '', [setupCard, buildCard]),
    );
    expect(prompt).toHaveBeenCalledTimes(1);
  });

  test('clicking a card opens the document its passage came from', async () => {
    onTestFinished(__resetPageListCacheForTests);
    publishListedDocuments(['guides/setup.md', 'guides/build.md']);
    await stageBothCards();

    fireEvent.click(screen.getByRole('button', { name: 'Go to the passage in build' }));

    expect(window.location.hash).toBe('#/guides/build.md');
    expect(screen.getAllByTestId('agent-thread-pending-passage')).toHaveLength(2);
  });
});

test('missing Desktop attachments stay visibly refused while the ready subset sends', async () => {
  window.okDesktop = {
    config: { mode: 'editor', projectKind: 'local' },
    getPathForFile: (file: File) => `/Downloads/${file.name}`,
    chatAttachments: stagingBridge(),
    project: {
      checkTargetExists: async ({ path }: { path: string }) =>
        path === 'gone.pdf' ? 'missing' : 'exists',
    },
  } as unknown as OkDesktopBridge;
  onTestFinished(() => {
    delete window.okDesktop;
  });
  model = makeModel({ items: [], turnActive: false });
  render(<ThreadView info={makeInfo({ status: 'ready', promptCapabilities: { image: true } })} />);
  pasteFilesOn(
    screen.getByTestId('agent-thread-composer'),
    ['gone.pdf', 'ready.pdf'].map((name) => new File(['x'], name, { type: 'application/pdf' })),
  );
  await waitFor(() =>
    expect(screen.getByRole('button', { name: /remove.*ready.pdf/i })).toBeDefined(),
  );
  const composer = screen.getByTestId('agent-thread-composer');
  fireEvent.change(composer, { target: { value: 'Read the files' } });
  fireEvent.keyDown(composer, { key: 'Enter' });
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('gone.pdf'));
  expect(prompt).toHaveBeenCalledWith('thread-1', 'Read the files', [
    expect.objectContaining({ path: stagedPathOf('ready.pdf') }),
  ]);
  expect(screen.getByRole('alert').textContent).toContain('Attach it again');
  fireEvent.click(screen.getByRole('button', { name: 'Remove gone.pdf' }));
  expect(screen.queryByRole('alert')).toBeNull();
});

test('Desktop clears sent attachments when a file is attached before the send is confirmed', async () => {
  window.okDesktop = {
    config: { mode: 'editor', projectKind: 'local' },
    getPathForFile: (file: File) => `/Downloads/${file.name}`,
    chatAttachments: stagingBridge(),
  } as unknown as OkDesktopBridge;
  onTestFinished(() => {
    delete window.okDesktop;
  });
  let acknowledge = () => {};
  ({ promise: promptAcknowledgement, resolve: acknowledge } = Promise.withResolvers<void>());
  model = makeModel({ items: [], turnActive: false });
  render(<ThreadView info={makeInfo({ status: 'ready', promptCapabilities: { image: true } })} />);
  const composer = screen.getByTestId('agent-thread-composer');
  pasteFilesOn(composer, [new File(['x'], 'sent.pdf', { type: 'application/pdf' })]);
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Remove sent.pdf' })).toBeDefined(),
  );
  fireEvent.change(composer, { target: { value: 'Read the first file' } });
  fireEvent.keyDown(composer, { key: 'Enter' });
  await waitFor(() =>
    expect(prompt).toHaveBeenCalledWith('thread-1', 'Read the first file', [
      expect.objectContaining({ path: stagedPathOf('sent.pdf') }),
    ]),
  );
  pasteFilesOn(composer, [new File(['y'], 'next.pdf', { type: 'application/pdf' })]);
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Remove next.pdf' })).toBeDefined(),
  );
  acknowledge();
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove sent.pdf' })).toBeNull());
  expect(screen.getByRole('button', { name: 'Remove next.pdf' })).toBeDefined();
});

test('post-send attachment drops render a visible persistent transcript row', () => {
  model = buildThreadRenderModel(
    [
      { kind: 'user_message', content: 'Read this', ts: 1 },
      { kind: 'attachment_dropped', attachmentKind: 'file', reason: 'file-unavailable', ts: 2 },
    ],
    null,
  );
  render(<ThreadView info={makeInfo({ status: 'ready' })} />);
  expect(screen.getByText("An attachment wasn't sent. Attach it again.")).toBeDefined();
});

test('Desktop images keep their path with a lasting inline-capability note', async () => {
  const errorTitle = "Claude doesn't accept image attachments.";
  const toastWrites = await observeToastWrites(errorTitle);
  window.okDesktop = {
    config: { mode: 'editor', projectKind: 'local' },
    getPathForFile: () => '/Downloads/screenshot.png',
    chatAttachments: stagingBridge(),
  } as unknown as OkDesktopBridge;
  onTestFinished(() => {
    delete window.okDesktop;
  });
  model = makeModel({ items: [], turnActive: false });
  render(<ThreadView info={makeInfo({ status: 'ready', promptCapabilities: { image: false } })} />);
  pasteFilesOn(screen.getByTestId('agent-thread-composer'), [
    new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'screenshot.png', { type: 'image/png' }),
  ]);
  await waitFor(() =>
    expect(
      screen.getByText("This agent can't view images inline. The file path will be sent."),
    ).toBeDefined(),
  );
  await waitFor(() =>
    expect(screen.getByRole('button', { name: /remove.*screenshot.png/i })).toBeDefined(),
  );
  const composer = screen.getByTestId('agent-thread-composer');
  fireEvent.change(composer, { target: { value: 'Read this image' } });
  fireEvent.keyDown(composer, { key: 'Enter' });
  await waitFor(() =>
    expect(prompt).toHaveBeenCalledWith('thread-1', 'Read this image', [
      expect.objectContaining({ path: stagedPathOf('screenshot.png') }),
    ]),
  );
  expect(toastWrites().some((text) => text.includes(errorTitle))).toBe(false);
});

test.each([true, false])('attachment drop guidance matches Desktop=%s acceptance', (desktop) => {
  if (desktop)
    window.okDesktop = {
      config: { mode: 'editor', projectKind: 'local' },
    } as unknown as OkDesktopBridge;
  else delete window.okDesktop;
  model = makeModel({ items: [], turnActive: false });
  render(<ThreadView info={makeInfo({ status: 'ready' })} />);
  const root = document.querySelector('[data-agent-thread-root]');
  if (root === null) throw new Error('No thread root');
  fireFileDrag(
    root,
    'dragenter',
    filesDataTransfer([new File(['file'], 'notes.txt', { type: 'text/plain' })]),
  );
  const guidance = screen.getByTestId('agent-thread-drop-overlay').textContent;
  expect(guidance).toContain('Drop a file to attach');
  if (desktop) expect(guidance).not.toContain('non-image files must be in the workspace');
  else expect(guidance).toContain('non-image files must be in the workspace');
});

describe('ThreadView steer labels follow the agent', () => {
  const steerInfo = (steerMode?: ThreadInfo['steerMode']) =>
    makeInfo({
      status: 'running',
      ...(steerMode === undefined ? {} : { steerMode }),
      queue: [{ id: 'q1', content: 'queued text', ts: 1 }],
    });

  const renderRunningWithDraft = (steerMode?: ThreadInfo['steerMode']) => {
    model = makeModel({ turnActive: true });
    render(<ThreadView info={steerInfo(steerMode)} />);
    fireEvent.change(screen.getByTestId('agent-thread-composer'), {
      target: { value: 'actually, do this instead' },
    });
  };

  const hoverTooltip = async (testId: string): Promise<string> => {
    await restOnComposerControl(screen.getByTestId(testId));
    return (await screen.findByRole('tooltip')).textContent ?? '';
  };

  test('an agent that takes a steer mid-run says on both buttons that it does not stop the run', async () => {
    renderRunningWithDraft('into-turn');

    const composerButton = screen.getByRole('button', { name: 'Steer now' });
    expect(composerButton.getAttribute('data-testid')).toBe('agent-thread-steer');
    const queuedButton = screen.getByRole('button', { name: 'Send now' });
    expect(queuedButton.getAttribute('data-testid')).toBe('agent-thread-queued-send-now');

    for (const testId of ['agent-thread-steer', 'agent-thread-queued-send-now']) {
      expect(await hoverTooltip(testId)).toContain(
        'Sends this to the agent without stopping the current run',
      );
    }
  });

  test.for([{ mode: 'stop-and-send' as const }, { mode: undefined }])(
    'with steerMode $mode both buttons say they stop the run',
    async ({ mode }) => {
      renderRunningWithDraft(mode);

      const buttons = screen.getAllByRole('button', { name: 'Stop and send' });
      expect(buttons.map((button) => button.getAttribute('data-testid')).sort()).toEqual([
        'agent-thread-queued-send-now',
        'agent-thread-steer',
      ]);
      expect(screen.queryByRole('button', { name: 'Steer now' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Send now' })).toBeNull();

      const expected =
        'Stops the current run, including any running commands, and sends this instead';
      for (const testId of ['agent-thread-steer', 'agent-thread-queued-send-now']) {
        expect(await hoverTooltip(testId)).toContain(expected);
      }
    },
  );
});
