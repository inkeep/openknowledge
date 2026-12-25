import type { ThreadInfo, ThreadStatus } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import {
  type BrainKey,
  brainKey,
  homeKey,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { I18nProvider } from '@lingui/react';
import { type Span, type SpanOptions, type Tracer, trace } from '@opentelemetry/api';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { render as renderComponent } from '@/test-utils/render-with-queries.test-helper';
import { __test_waitForIndexedDbIdle } from '../../tests/foundation/browser-storage-lifecycle';

const agentHost = vi.hoisted(() => ({
  chats: new Map<string, import('@/lib/acp/thread-client').ThreadState>(),
}));
vi.mock('@/lib/acp/thread-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/acp/thread-client')>()),
  useAgentChatHost: () => homeKey({ host: 'device' }),
  getAgentThreadClient: () => ({
    getInitialRosterThreadIds: () => new Set(agentHost.chats.keys()),
    getThread: (chatId: string) => agentHost.chats.get(chatId) ?? null,
    subscribe: () => () => {},
    refreshThreads: async () => [...agentHost.chats.values()].map((chat) => chat.info),
  }),
}));
const documentContext = vi.hoisted(() => ({
  principal: { id: 'principal-me', displayName: 'Me', displayImage: null } as {
    id: string;
    displayName: string;
    displayImage: null;
  } | null,
}));
vi.mock('@/editor/DocumentContext', () => ({
  useOptionalDocumentContext: () => ({ principal: documentContext.principal }),
}));
vi.mock('@/editor/extensions/wiki-link-suggestion', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/extensions/wiki-link-suggestion')>()),
  fetchPages: async () => [{ documentPath: 'notes/plan.md', title: 'Plan', kind: 'page' }],
}));
vi.mock('@/lib/current-branch-store', () => ({
  subscribeToBranch: () => () => {},
  getBranchSnapshot: () => 'main',
}));

import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { i18n } from '@/lib/i18n';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { CommentOutboxProvider } from './CommentOutboxStatus';
import {
  claimCommentAgentLaunch,
  failCommentAgentLaunch,
  recordCommentAgentChat,
} from './comment-agent-launches';
import {
  listCommentOutbox,
  loadCommentDraftState,
  openCommentDraftSession,
  saveCommentDraft,
} from './comment-draft-repository';
import { formatCommentTimestamp } from './comment-timestamp';
import type { CardActionOutcome } from './machines/card-action-machine';
import { subscribeToOpenAgentChatRequests } from './open-agent-chat';
import { emitOpenThread, getOpenThread } from './thread-bus';
import { V1ThreadCard } from './V1ThreadCard';

function TranslatedOutbox({ children }: { children: ReactNode }) {
  return (
    <I18nProvider i18n={i18n}>
      <CommentOutboxProvider>{children}</CommentOutboxProvider>
    </I18nProvider>
  );
}

function render(ui: ReactElement) {
  return renderComponent(ui, { wrapper: TranslatedOutbox });
}

function thread(overrides: Partial<CommentThread> = {}): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: 'thread-1',
    documentId: 'doc-1',
    target: { kind: 'text', quote: null, prefix: null, suffix: null },
    visibility: 'private',
    createdBy: { id: 'principal-me', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(2000).toISOString(),
    updatedAt: null,
    path: null,
    passage: null,
    messages: [
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: 'doc-1',
        id: 'message-root',
        threadId: 'thread-1',
        createdBy: { id: 'principal-me', name: '', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: 'Root message',
        createdAt: new Date(1000).toISOString(),
        updatedAt: null,
      },
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: 'doc-1',
        id: 'message-reply',
        threadId: 'thread-1',
        createdBy: { id: 'principal-other', name: 'Shelby', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: 'Reply message',
        createdAt: new Date(2000).toISOString(),
        updatedAt: null,
      },
    ],
    ...overrides,
  };
}

function renderCard(overrides: Partial<Parameters<typeof V1ThreadCard>[0]> = {}) {
  const props: Parameters<typeof V1ThreadCard>[0] = {
    thread: thread(),
    anchorState: 'attached',
    anchorText: 'Selected passage',
    principalId: 'principal-me',
    active: false,
    focused: false,
    cardRef: () => {},
    onDeleteMessage: vi.fn(async () => ({ kind: 'applied' as const })),
    onStatus: vi.fn(async () => ({ kind: 'applied' as const })),
    onDeleteThread: vi.fn(async () => ({ kind: 'applied' as const })),
    ...overrides,
  };
  return {
    props,
    view: render(<V1ThreadCard {...props} />),
  };
}

async function replaceEditorText(field: HTMLElement, text: string) {
  await act(async () => {
    const paragraph = field.querySelector('p');
    if (!paragraph) throw new Error('Missing comment editor paragraph');
    paragraph.textContent = text;
    fireEvent.input(field);
    await Promise.resolve();
  });
}

let localBackend: BrainKey;

function draftSession() {
  return openCommentDraftSession({
    backendId: localBackend,
    brainKey: localBackend,
    principalId: 'principal-me',
    branch: 'main',
  });
}

async function outbox() {
  return listCommentOutbox(await draftSession());
}

async function queued(body: string) {
  return (await outbox()).find((record) => record.operation.payload.body === body);
}

beforeEach(() => {
  const issued = parseDeviceBrainId(crypto.randomUUID());
  if (issued === undefined) throw new Error('the fixture brain id was refused');
  localBackend = brainKey({ host: 'device', brainId: issued });
  enterBrain({
    brain: { host: 'device', brainId: issued },
    server: 'http://127.0.0.1:10001',
  });
});

afterEach(() => {
  cleanup();
  emitOpenThread(null);
  switchBrainScope({ brainPath: null });
});

function showCloudBrain(): void {
  const server = parseCloudServer('https://cloud.example');
  const brainId = parseCloudBrainId('b1058f9d-ef68-4ce4-88f1-02eab6d09ae4');
  if (server === undefined || brainId === undefined) throw new Error('a fixture value was refused');
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: 'account-a' },
      workspaceId: 'workspace',
      brainId,
    },
    name: 'Cloud brain',
  });
}

describe('SQLite comment thread card', () => {
  test('an invalid restored mention does not leave reply or thread controls pending', async () => {
    const session = await draftSession();
    await saveCommentDraft(
      session,
      {
        id: 'reply:thread-1',
        kind: 'reply',
        docId: 'doc-1',
        threadId: 'thread-1',
        value: {
          body: 'Hi @Bob',
          mentions: [
            {
              userId: 'usr_7km2xp9qa4ls',
              start: 0,
              end: 100,
            },
          ],
        },
      },
      null,
    );
    const onStatus = vi.fn(async () => ({ kind: 'applied' as const }));
    renderCard({ active: true, onStatus });
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Reply' }).textContent).toBe('Hi @Bob'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reply' }));
    expect(screen.getByRole('alert').textContent).toContain('Could not post this comment');
    const resolve = screen.getByRole('button', { name: 'Resolve' });
    expect(resolve.hasAttribute('disabled')).toBe(false);
    fireEvent.click(resolve);
    await waitFor(() => expect(onStatus).toHaveBeenCalledWith('resolved'));
    expect(await listCommentOutbox(session)).toEqual([]);
  });

  test('renders a resolved Markdown link and leaves an unavailable file inert', () => {
    const root = thread().messages[0];
    if (!root) throw new Error('Missing root fixture');
    renderCard({
      thread: thread({
        messages: [
          {
            ...root,
            body: 'Read [Plan](/notes/renamed.mdx) and [missing](/missing.md)',
            resolvedDocuments: [
              { target: 'notes/renamed.mdx', path: 'notes/renamed.mdx' },
              { target: 'missing.md', path: null },
            ],
          },
        ],
      }),
    });
    const link = screen.getByRole('link', { name: 'Plan' });
    expect(link.getAttribute('href')).toContain('notes/renamed');
    expect(screen.queryByRole('link', { name: 'missing' })).toBeNull();
    expect(screen.getByText('missing')).toBeTruthy();
  });

  test('shows the selected passage and opens its anchor', () => {
    const onAnchorSelect = vi.fn();
    renderCard({ anchorText: 'the selected passage', onAnchorSelect });

    fireEvent.click(screen.getByRole('button', { name: '“the selected passage”' }));
    expect(onAnchorSelect).toHaveBeenCalledOnce();
  });

  test('shows a property address instead of a text quote', () => {
    renderCard({
      thread: thread({ target: { kind: 'property', key: 'owners', path: [0, 'name'] } }),
      anchorText: null,
    });

    expect(screen.getByRole('button', { name: 'owners[0].name' })).toBeTruthy();
  });

  test('offers manual re-placement for context-lost text', async () => {
    const onReattach = vi.fn(async () => ({ kind: 'applied' as const }));
    renderCard({ anchorState: 'context-lost', anchorText: null, onReattach });

    const button = screen.getByRole('button', { name: 'Re-place on selected text' });
    expect(fireEvent.mouseDown(button)).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(onReattach).toHaveBeenCalledOnce());
  });

  test('offers a reply, Edit and Delete thread only on the selected card, and Delete message only while editing', () => {
    const inactive = renderCard();
    expect(screen.queryByRole('textbox', { name: 'Reply' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit message' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete thread' })).toBeNull();
    inactive.view.unmount();

    renderCard({ active: true });
    expect(screen.getByRole('textbox', { name: 'Reply' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Edit message' })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Delete thread' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Delete message' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Edit message' }));

    expect(screen.getByRole('button', { name: 'Delete message' })).toBeTruthy();
  });

  test('editing starts with the cursor at the end, takes Shift+Enter as a newline and queues the message with Enter', async () => {
    renderCard({ active: true });
    fireEvent.click(screen.getByRole('button', { name: 'Edit message' }));
    const editor = screen.getByRole('textbox', { name: 'Edit message' });
    await waitFor(() => expect(editor).toBe(document.activeElement));

    await userEvent.keyboard(', edited{Shift>}{Enter}{/Shift}on two lines{Enter}');

    await waitFor(async () =>
      expect((await outbox()).map((record) => record.operation)).toMatchObject([
        {
          kind: 'edit',
          messageId: 'message-root',
          payload: { body: 'Root message, edited\\\non two lines' },
        },
      ]),
    );
  });

  test('shows only the time for messages created today', () => {
    const now = new Date(2026, 8, 15, 16, 0);
    const today = new Date(2026, 8, 15, 12, 6);
    const earlier = new Date(2026, 8, 14, 12, 6);

    expect(formatCommentTimestamp(today.toISOString(), 'en', now.getTime())).toBe(
      new Intl.DateTimeFormat('en', { hour: 'numeric', minute: '2-digit' }).format(today),
    );
    expect(formatCommentTimestamp(earlier.toISOString(), 'en', now.getTime())).toBe(
      new Intl.DateTimeFormat('en', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      }).format(earlier),
    );
  });

  test('selects a thread when its card is clicked', () => {
    renderCard();

    fireEvent.click(screen.getByTestId('comment-thread-thread-1'));

    expect(getOpenThread()).toBe('thread-1');
  });

  test('labels Enter for replies and does not submit an IME composition', async () => {
    renderCard({ active: true });
    const field = screen.getByRole('textbox', { name: 'Reply' });
    const submit = screen.getByRole('button', { name: 'Reply' });
    expect(submit.textContent).toContain('Reply');
    expect(submit.getAttribute('aria-keyshortcuts')).toBe('Enter');

    await replaceEditorText(field, 'New reply');
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
    await act(__test_waitForIndexedDbIdle);
    expect(await queued('New reply')).toBeUndefined();

    fireEvent.keyDown(field, { key: 'Enter' });
    await act(__test_waitForIndexedDbIdle);
    await waitFor(async () => expect((await queued('New reply'))?.operation.kind).toBe('reply'));
  });
});

function hostAgentsInTheCloudDesktopApp(): void {
  setBrainRuntime(true);
  (window as { okDesktop?: unknown }).okDesktop = {
    config: { mcpLauncher: 'cloud', projectPath: '' },
    agents: { endpoint: async () => ({ brainId: null, endpoint: null }) },
  };
}

describe('agent mentions', () => {
  beforeEach(() => {
    registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
  });

  afterEach(() => {
    setBrainRuntime(false);
    Reflect.deleteProperty(window, 'okDesktop');
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
  });

  test('in the Cloud desktop app, a reply can ask one of your agents, stored by its id', async () => {
    hostAgentsInTheCloudDesktopApp();
    const onSelect = vi.fn();
    renderCard({ active: true, onSelect });
    const field = screen.getByRole('textbox', { name: 'Reply' });

    await replaceEditorText(field, '@Co');
    await userEvent.click(await screen.findByRole('option', { name: /^Codex.*Your agent/ }));
    expect(field.querySelector('[data-comment-agent]')?.textContent).toBe('Codex');
    expect(onSelect, 'a pick is not a click on the card').not.toHaveBeenCalled();
    await replaceEditorText(field, 'Codex tighten this');
    fireEvent.click(screen.getByRole('button', { name: 'Reply' }));

    await waitFor(async () =>
      expect((await queued('<@a:codex-acp> tighten this'))?.operation.kind).toBe('reply'),
    );
  });

  function agentRequestThread(): CommentThread {
    return thread({
      visibility: 'shared',
      messages: [
        {
          brainId: FIXTURE_BRAIN_ID,
          documentId: 'doc-1',
          id: 'message-mine',
          threadId: 'thread-1',
          createdBy: { id: 'principal-me', name: 'Shelby', image: null, email: '' },
          actor: null,
          resolvedDocuments: [],
          resolvedMentions: [],
          body: '<@a:codex-acp> tighten this',
          createdAt: new Date(1000).toISOString(),
          updatedAt: null,
        },
        {
          brainId: FIXTURE_BRAIN_ID,
          documentId: 'doc-1',
          id: 'message-dana',
          threadId: 'thread-1',
          createdBy: { id: 'principal-dana', name: 'Dana', image: null, email: '' },
          actor: null,
          resolvedDocuments: [],
          resolvedMentions: [],
          body: 'And <@a:codex-acp> check the dates',
          createdAt: new Date(2000).toISOString(),
          updatedAt: null,
        },
      ],
    });
  }

  function agentChips(): string[] {
    return [...document.querySelectorAll('[data-agent-mention]')].map(
      (chip) => `${chip.getAttribute('data-agent-id')}:${chip.textContent}`,
    );
  }

  test('your desktop names your own agent; other people’s requests read as their agent', () => {
    hostAgentsInTheCloudDesktopApp();
    showCloudBrain();
    renderCard({ thread: agentRequestThread() });

    expect(agentChips()).toEqual(['codex-acp:Codex', "codex-acp:Dana's Codex"]);
    expect(screen.queryByText('<@a:codex-acp>', { exact: false })).toBeNull();
  });

  test('editing around mentions keeps the person and the agent they name', async () => {
    hostAgentsInTheCloudDesktopApp();
    const userId = 'usr_7km2xp9qa4ls';
    const [mine] = agentRequestThread().messages;
    renderCard({
      active: true,
      thread: thread({
        visibility: 'shared',
        messages: [
          {
            ...mine,
            body: `<@a:codex-acp> tighten this for <@${userId}>`,
            resolvedMentions: [{ id: userId, name: 'Alex', image: null, email: '' }],
          },
        ],
      }),
    });
    const shown = screen.getByText('Alex');
    expect(shown.getAttribute('data-user-id')).toBe(userId);
    expect(shown.hasAttribute('data-user-mention')).toBe(true);
    expect(agentChips()).toEqual(['codex-acp:Codex']);
    expect(screen.queryByText(`<@${userId}>`, { exact: false })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Edit message' }));
    const editor = screen.getByRole('textbox', { name: 'Edit message' });
    expect(editor.querySelector('[data-comment-agent]')?.textContent).toBe('Codex');
    expect(editor.textContent).toBe('Codex tighten this for Alex');
    await replaceEditorText(editor, 'Codex tighten this paragraph for Alex');
    fireEvent.keyDown(editor, { key: 'Enter' });

    await waitFor(async () =>
      expect(
        (await queued(`<@a:codex-acp> tighten this paragraph for <@${userId}>`))?.operation.kind,
      ).toBe('edit'),
    );
  });

  async function offeredAgents(): Promise<HTMLElement[]> {
    const field = screen.getByRole('textbox', { name: 'Reply' });
    await replaceEditorText(field, '@');
    await screen.findByRole('option', { name: /^Plan.*notes\/plan\.md/ });
    return screen.queryAllByRole('option', { name: /Your agent$/ });
  }

  test('only your registry agents are offered, never a custom agent', async () => {
    hostAgentsInTheCloudDesktopApp();
    registerAgent({ source: 'custom', id: 'my-script', name: 'My script' });
    renderCard({ active: true, thread: thread({ visibility: 'shared' }) });

    expect(await offeredAgents()).toEqual([
      screen.getByRole('option', { name: /^Codex\s*Your agent$/ }),
    ]);
  });

  test('the browser offers no agents', async () => {
    setBrainRuntime(true);
    renderCard({ active: true, thread: thread({ visibility: 'shared' }) });

    expect(await offeredAgents()).toEqual([]);
  });
});

describe('agent status lines', () => {
  beforeEach(() => {
    registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
  });

  afterEach(() => {
    setBrainRuntime(false);
    Reflect.deleteProperty(window, 'okDesktop');
    setBrowserBrainId(null);
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
    agentHost.chats.clear();
  });

  function requestThread(overrides: Partial<CommentThread> = {}): CommentThread {
    return thread({
      visibility: 'shared',
      createdBy: { id: 'principal-dana', name: '', image: null, email: '' },
      actor: null,
      messages: [
        {
          brainId: FIXTURE_BRAIN_ID,
          documentId: 'doc-1',
          id: 'message-dana',
          threadId: 'thread-1',
          createdBy: { id: 'principal-dana', name: 'Dana', image: null, email: '' },
          actor: null,
          resolvedDocuments: [],
          resolvedMentions: [],
          body: 'This is out of date',
          createdAt: new Date(1000).toISOString(),
          updatedAt: null,
        },
        {
          brainId: FIXTURE_BRAIN_ID,
          documentId: 'doc-1',
          id: 'message-request',
          threadId: 'thread-1',
          createdBy: { id: 'principal-me', name: 'Shelby', image: null, email: '' },
          actor: null,
          resolvedDocuments: [],
          resolvedMentions: [],
          body: '<@a:codex-acp> update it from billing-policy',
          createdAt: new Date(2000).toISOString(),
          updatedAt: null,
        },
      ],
      ...overrides,
    });
  }

  function runAgentsOnThisComputer(): void {
    setBrainRuntime(true);
    (window as { okDesktop?: unknown }).okDesktop = {
      config: {
        mcpLauncher: 'cloud',
        projectKind: 'cloud',
        projectPath: '',
        cloudProject: { projectUrl: 'https://cloud.example/projects/project-a' },
      },
      agents: { endpoint: async () => ({ brainId: null, endpoint: null }) },
    };
    setBrowserBrainId('b1058f9d-ef68-4ce4-88f1-02eab6d09ae4');
    bindBrowserBrainPrincipal(brainPrincipalFor('editor', 'principal-me'));
  }

  function liveChat(chatId: string, status: ThreadStatus, turnEnded = status === 'ready'): void {
    const info: ThreadInfo = {
      threadId: chatId,
      agent: { source: 'registry', id: 'codex-acp', name: 'Codex' },
      title: 'Codex',
      status,
      createdAt: 1,
      lastActivityAt: 1,
      lastSeq: turnEnded ? 1 : 0,
      commentThreadId: 'thread-1',
    };
    agentHost.chats.set(chatId, {
      info,
      events: [
        { kind: 'user_message', content: 'update it', ts: 1 },
        ...(turnEnded
          ? [{ kind: 'turn_ended' as const, stopReason: 'end_turn' as const, ts: 2 }]
          : []),
      ],
      lastSeq: info.lastSeq,
      replayThroughSeq: info.lastSeq,
    });
  }

  async function ranHere(
    chatId: string | null,
    launch: {
      readonly agentId?: string;
      readonly at?: number;
    } = {},
  ): Promise<void> {
    const at = launch.at ?? Date.now();
    const request = {
      threadId: 'thread-1',
      requestMessageId: 'message-request',
      agentId: launch.agentId ?? 'codex-acp',
    };
    expect(await claimCommentAgentLaunch(request, at)).toBe(true);
    if (chatId === null) await failCommentAgentLaunch(request);
    else await recordCommentAgentChat(request, { chatId, sinceSeq: -1 }, at);
  }

  function statusLines(): string[] {
    return screen.queryAllByRole('status').map((line) => line.textContent ?? '');
  }

  function messageItem(text: string): HTMLElement {
    const item = screen.getByText(text, { exact: false }).closest('li');
    if (item === null) throw new Error(`No message shows ${text}`);
    return item;
  }

  test('your desktop shows your agent’s state under the comment that asked for it, and nothing under one that never ran here', async () => {
    runAgentsOnThisComputer();
    liveChat('chat-1', 'running');
    await ranHere('chat-1');
    const { messages } = requestThread();
    renderCard({
      thread: requestThread({
        messages: [
          ...messages,
          { ...messages[1], id: 'message-elsewhere', body: '<@a:codex-acp> check the dates' },
        ],
      }),
    });

    await waitFor(() =>
      expect(
        within(messageItem('update it from billing-policy')).getByRole('status').textContent,
      ).toBe('Codex · Working'),
    );
    expect(statusLines(), 'no other comment shows a state').toEqual(['Codex · Working']);
  });

  test('the browser and other people see no agent state, only the comment', async () => {
    liveChat('chat-1', 'running');
    await ranHere('chat-1');
    renderCard({ thread: requestThread() });
    await act(__test_waitForIndexedDbIdle);
    expect(statusLines()).toEqual([]);
    cleanup();

    runAgentsOnThisComputer();
    renderCard({ principalId: 'principal-dana', thread: requestThread() });
    await act(__test_waitForIndexedDbIdle);

    expect(statusLines()).toEqual([]);
  });

  test('a request whose chat is gone reads as Stopped and can be retried', async () => {
    runAgentsOnThisComputer();
    await ranHere('chat-gone', { at: Date.now() - 10 * 60 * 1000 });
    const onRetryAgentRequest = vi.fn(async () => {});
    renderCard({ thread: requestThread(), onRetryAgentRequest });

    await waitFor(() => expect(statusLines()).toEqual(['Codex · Stopped']));
    expect(screen.queryByRole('button', { name: 'Open chat with Codex' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry Codex' }));

    await waitFor(() =>
      expect(onRetryAgentRequest).toHaveBeenCalledWith('message-request', 'codex-acp'),
    );
  });

  test('the card shows the latest request’s state', async () => {
    runAgentsOnThisComputer();
    showCloudBrain();
    liveChat('chat-1', 'ready');
    await ranHere('chat-1');
    const chat2: ThreadInfo = {
      threadId: 'chat-2',
      agent: { source: 'registry', id: 'claude-acp', name: 'Claude' },
      title: 'Claude',
      status: 'awaiting_permission',
      createdAt: 2,
      lastActivityAt: 2,
      lastSeq: 0,
    };
    agentHost.chats.set('chat-2', {
      info: chat2,
      events: [{ kind: 'user_message', content: 'check', ts: 1 }],
      lastSeq: 0,
      replayThroughSeq: 0,
    });
    await ranHere('chat-2', { agentId: 'claude-acp', at: Date.now() + 1 });
    renderCard({ thread: requestThread() });

    await waitFor(() =>
      expect(statusLines()).toEqual(['Codex · Ready', "Shelby's Claude · Needs approval"]),
    );
    expect(screen.queryByRole('button', { name: 'Open chat with Codex' })).toBeNull();
  });

  test('Retry is offered only on a stopped agent this desktop can run, while the thread is open', async () => {
    runAgentsOnThisComputer();
    showCloudBrain();
    const onRetryAgentRequest = vi.fn(async () => {});
    const retries = () => screen.queryAllByRole('button', { name: /^Retry/ }).length;
    liveChat('chat-1', 'running');
    const claimedAt = Date.now();
    await ranHere('chat-1', { at: claimedAt });
    await ranHere(null, { agentId: 'claude-acp', at: claimedAt + 1 });

    renderCard({ thread: requestThread(), onRetryAgentRequest });
    await waitFor(() =>
      expect(statusLines()).toEqual(['Codex · Working', "Shelby's Claude · Stopped"]),
    );
    expect(retries()).toBe(0);
    cleanup();

    agentHost.chats.clear();
    const { view, props } = renderCard({ thread: requestThread(), onRetryAgentRequest });
    await waitFor(() => expect(statusLines().length).toBeGreaterThan(0));
    const open = statusLines();

    view.rerender(<V1ThreadCard {...props} thread={requestThread({ status: 'resolved' })} />);
    expect(statusLines()).toEqual([]);
    expect(retries()).toBe(0);

    view.rerender(<V1ThreadCard {...props} thread={requestThread()} />);
    expect(statusLines()).toEqual(open);
  });

  test('your agent’s chat opens from the comment, even after it finished, until the thread is resolved', async () => {
    runAgentsOnThisComputer();
    liveChat('chat-7', 'exited');
    await ranHere('chat-7');
    const opened: string[] = [];
    const stop = subscribeToOpenAgentChatRequests(
      (chatId) => opened.push(chatId),
      homeKey({ host: 'device' }),
    );
    try {
      const { view, props } = renderCard({ thread: requestThread() });
      fireEvent.click(await screen.findByRole('button', { name: 'Open chat with Codex' }));
      expect(opened).toEqual(['chat-7']);
      expect(statusLines()).toEqual(['Codex · Stopped']);

      view.rerender(<V1ThreadCard {...props} thread={requestThread({ status: 'resolved' })} />);
      expect(screen.queryByRole('button', { name: /^Open chat/ })).toBeNull();
    } finally {
      stop();
    }
  });
});

test('the thread keeps its published root name, word by word, while the root message is edited', async () => {
  const original = thread();
  renderCard({
    active: true,
    thread: { ...original, messages: [{ ...original.messages[0], body: '- one\n- two' }] },
  });
  expect(screen.getByRole('article', { name: /one\s+two/ })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Edit message' }));
  await replaceEditorText(
    screen.getByRole('textbox', { name: 'Edit message' }),
    'An unfinished replacement',
  );
  expect(screen.getByRole('article', { name: /one\s+two/ })).toBeTruthy();
});

test('opening and saving an unchanged Markdown comment queues no rewrite and returns focus to Edit message', async () => {
  const original = thread();
  renderCard({
    active: true,
    thread: { ...original, messages: [{ ...original.messages[0], body: '*Keep this spelling*' }] },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Edit message' }));
  await userEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Edit message' })).toBeNull());
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Edit message' })),
  );
  const session = await draftSession();
  expect(await listCommentOutbox(session)).toEqual([]);
  await waitFor(async () =>
    expect((await loadCommentDraftState(session, 'edit:message-root')).record).toBeNull(),
  );
});

test('deleting a message shows its pending state on the card and sends one delete however fast it is clicked', async () => {
  const answer = Promise.withResolvers<CardActionOutcome>();
  const onDeleteMessage = vi.fn(() => answer.promise);
  const { messages } = thread();
  renderCard({
    active: true,
    thread: thread({
      messages: [messages[0], { ...messages[0], id: 'message-second', body: 'Second message' }],
    }),
    onDeleteMessage,
  });
  const card = screen.getByTestId('comment-thread-thread-1');
  const second = screen.getByText('Second message').closest('li');
  if (!second) throw new Error('The second text is not inside its message');
  await userEvent.click(within(second).getByRole('button', { name: 'Edit message' }));
  const deleteMessage = within(second).getByRole('button', { name: 'Delete message' });

  act(() => {
    fireEvent.click(deleteMessage);
    fireEvent.click(deleteMessage);
  });

  expect(onDeleteMessage).toHaveBeenCalledOnce();
  expect(onDeleteMessage).toHaveBeenCalledWith('message-second');
  await waitFor(() => expect(card.getAttribute('aria-busy')).toBe('true'));
  expect(deleteMessage.getAttribute('aria-busy')).toBe('true');
  expect(deleteMessage).toHaveProperty('disabled', true);

  answer.resolve({ kind: 'applied' });

  await waitFor(() => expect(card.getAttribute('aria-busy')).toBe('false'));
  expect(deleteMessage).toHaveProperty('disabled', false);
});

test('saving an edit twice in quick succession queues it once and reports no conflict', async () => {
  const spans: Array<{ name: string; attributes: SpanOptions['attributes'] }> = [];
  const tracer = vi.spyOn(trace, 'getTracer').mockReturnValue({
    startSpan: (name: string, options?: SpanOptions) => {
      spans.push({ name, attributes: options?.attributes });
      return {
        end: () => undefined,
        isRecording: () => true,
        spanContext: () => ({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 }),
      } as unknown as Span;
    },
  } as unknown as Tracer);
  onTestFinished(() => tracer.mockRestore());
  renderCard({ active: true });
  await userEvent.click(screen.getByRole('button', { name: 'Edit message' }));
  const field = screen.getByRole('textbox', { name: 'Edit message' });
  await waitFor(() => expect(field.textContent).toBe('Root message'));
  await userEvent.fill(field, 'Root message, revised');
  const save = screen.getByRole('button', { name: 'Save' });
  await waitFor(() => expect(save).toHaveProperty('disabled', false));

  act(() => {
    fireEvent.click(save);
    fireEvent.click(save);
  });

  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Edit message' })).toBeNull());
  await waitFor(async () => expect(await outbox()).toHaveLength(1));
  await userEvent.click(screen.getByRole('button', { name: 'Edit message' }));
  expect(await screen.findByRole('textbox', { name: 'Edit message' })).toBeTruthy();
  expect(
    screen.queryByText('Check the latest message before saving your changes again.'),
  ).toBeNull();
  expect(
    spans
      .filter((span) => span.name === 'ok.comments.composer.transition')
      .map((span) => [span.attributes?.from, span.attributes?.to, span.attributes?.trigger]),
  ).toEqual([
    ['composing', 'queueing', 'submit'],
    ['queueing', 'queued', 'enqueued'],
  ]);
});

test('a reply typed before the account is known waits for it and is not posted as a failure', async () => {
  const signedIn = documentContext.principal;
  documentContext.principal = null;
  onTestFinished(() => {
    documentContext.principal = signedIn;
  });
  renderCard({ active: true, principalId: null, principalReadiness: 'resolving' });
  const reply = screen.getByRole('textbox', { name: 'Reply' });

  await userEvent.click(reply);
  await userEvent.keyboard('A reply before sign-in');
  await userEvent.keyboard('{Enter}');

  await waitFor(() =>
    expect(
      screen.getByText('Waiting for your account to load before saving this text on this device.'),
    ).toBeTruthy(),
  );
  expect(reply.textContent).toContain('A reply before sign-in');
  expect(screen.queryByText(/Could not post this comment|could not be saved/)).toBeNull();
});
