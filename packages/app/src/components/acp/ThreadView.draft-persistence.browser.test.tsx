import type {
  AttachmentPart,
  ThreadEvent,
  ThreadInfo,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  assembleHandoffPrompt,
  OK_THREAD_SURFACE_PREAMBLE,
} from '@inkeep/openknowledge-core/handoff';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { I18nProvider } from '@lingui/react';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import type { JSONContent } from '@tiptap/core';
import { type ReactNode, StrictMode, useSyncExternalStore } from 'react';
import { afterEach, assert, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import type { ResolvedNavigationTarget } from '@/components/navigation-targets';
import { BaseToaster } from '@/components/ui/base-toast';
import { noticeTitlesUntilNow, shownNotices } from '@/components/ui/base-toast.test-helper';
import { makeImageFile } from '@/editor/composer-drop.test-helper';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { launchAgentThread } from '@/lib/acp/launch-agent-thread';
import { type PassageAttachment, passageAttachment } from '@/lib/acp/passage-attachment';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { draftFilesOf, saveDraftFiles } from '@/lib/acp/thread-draft-files';
import {
  readThreadDraft,
  requestThreadDraftSend,
  resetStagedThreadDrafts,
  stageThreadDraft,
  stageThreadDraftContent,
} from '@/lib/acp/thread-draft-staging';
import {
  forgetStoredThreadDraft,
  KEPT_THREAD_DRAFTS,
  loadStoredDraftFiles,
  loadStoredThreadDraft,
  removeStoredThreadDraft,
  saveStoredThreadDraft,
  threadDraftPlace,
} from '@/lib/acp/thread-draft-storage';
import { dropFirstMessage, holdFirstMessage } from '@/lib/acp/unsent-first-message';
import { enterBrain, getShownBrain, switchBrainScope } from '@/lib/brain-scope';
import { i18n } from '@/lib/i18n';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { toast } from '@/lib/toast';
import { subscribeToAgentFollowRequests } from '@/presence/follow-target-store';
import {
  advanceTime,
  clickAndFlush,
  useControlledTime,
} from '../../../tests/foundation/controlled-time.test-helper';
import { clickWithPointer } from '../../../tests/foundation/native-pointer.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { ThreadAgentChoiceContext } from './AgentChoiceSub';
import { ThreadHistoryPanel, ThreadHistorySearchProvider } from './ThreadHistoryPanel';
import {
  connectThreads,
  dropThreadSocket,
  echoThread,
  framesOf,
  mountThread,
  nextFrame,
  openThreadSocket,
  receive,
  renderThread,
  resetThreadView,
  sendAwaitingReceipt,
  showThread,
  threadRoot,
} from './thread-view-socket.test-helper';

const editor = vi.hoisted((): { activeTarget: ResolvedNavigationTarget | null } => ({
  activeTarget: null,
}));

vi.mock('@/editor/DocumentContext', () => {
  const context = () => ({
    systemProvider: null,
    activePath: null,
    activeTarget: editor.activeTarget,
  });
  return { useDocumentContext: context, useOptionalDocumentContext: context };
});

afterEach(() => {
  editor.activeTarget = null;
  toast.clearAll();
  resetThreadView();
  resetStagedThreadDrafts();
  switchBrainScope({ brainPath: null });
});

function showBrain(name: string): void {
  const brainId = parseDeviceBrainId(crypto.randomUUID()) ?? expect.unreachable('the id parses');
  enterListedBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:4310',
    name,
    folder: null,
  });
  onTestFinished(() => {
    for (const key of Object.keys(localStorage))
      if (key.includes(brainId)) localStorage.removeItem(key);
  });
}

function composer(): HTMLElement {
  return screen.getByRole('textbox', { name: 'Message Echo' });
}

function savedText(threadId: string): string {
  return JSON.stringify(loadStoredThreadDraft(threadDraftPlace(threadId, getShownBrain())));
}

function savedPictures(threadId: string) {
  return loadStoredDraftFiles(threadDraftPlace(threadId, getShownBrain())).map(
    ({ part }) => part.name,
  );
}

async function typeInComposer(text: string): Promise<void> {
  await userEvent.click(composer());
  await userEvent.keyboard(text);
  await waitFor(() => expect(composer().textContent).toContain(text));
}

async function typeAndSave(threadId: string, text: string): Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.click(composer());
    await userEvent.keyboard(text);
    expect(composer().textContent).toContain(text);
    expect(savedText(threadId)).not.toContain(text);
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }
  expect(savedText(threadId)).toContain(text);
}

const earlierMessage: ThreadEvent = { kind: 'user_message', content: 'Earlier question', ts: 1 };

function mountSentChat(): ThreadInfo {
  const info = echoThread({ status: 'ready', lastSeq: 0 });
  mountThread(info, [earlierMessage]);
  return info;
}

function relaunch(info: ThreadInfo): void {
  resetThreadView();
  resetStagedThreadDrafts();
  mountThread({ ...info, archived: true, status: 'exited' }, [earlierMessage]);
}

type PromptLaunch = {
  readonly prompt?: string;
  readonly attachments?: readonly AttachmentPart[];
};

type NewChatLaunch = PromptLaunch | { readonly stageDraft: string } | { readonly acpPreview: true };

async function relaunchIntoNewChat(
  launch: NewChatLaunch = {},
  survivingChats: ThreadInfo[] = [],
): Promise<string> {
  resetThreadView();
  resetStagedThreadDrafts();
  connectThreads(survivingChats);
  const started = launchAgentThread({ agent: { source: 'custom', id: 'echo' }, ...launch });
  const reqId = await nextFrame('create', 1);
  const info = echoThread({ status: 'spawning' });
  await receive({ op: 'created', reqId, info });
  expect(await started).toBe('started');
  renderThread(info.threadId);
  await waitFor(() => expect(composer()).toBeDefined());
  return info.threadId;
}

async function launchIntoNewChatShownBeforeLaunchEnds(whileShown: (threadId: string) => void) {
  resetThreadView();
  resetStagedThreadDrafts();
  connectThreads([]);
  const started = launchAgentThread({ agent: { source: 'custom', id: 'echo' } });
  const reqId = await nextFrame('create', 1);
  const info = echoThread({ status: 'spawning' });
  getAgentThreadClient().receiveServerFrame(JSON.stringify({ op: 'created', reqId, info }));
  renderThread(info.threadId);
  whileShown(info.threadId);
  expect(await started).toBe('started');
}

async function leaveHeldMessageInStartingChat(text: string): Promise<ThreadInfo> {
  const starting = echoThread({ status: 'spawning' });
  mountThread(starting);
  await typeInComposer(text);
  await userEvent.click(screen.getByTestId('agent-thread-send'));
  expect(composer().textContent).toContain(text);
  window.dispatchEvent(new PageTransitionEvent('pagehide'));
  return starting;
}

const mentionDoc: JSONContent = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Review ' },
        { type: 'composerMention', attrs: { path: 'notes/plan.md', label: 'Plan' } },
      ],
    },
  ],
};

test('unsent text and mention chips are back in the chat input after the app relaunches', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await act(async () =>
    stageThreadDraftContent(info.threadId, { doc: mentionDoc, attachments: [] }),
  );
  await typeAndSave(info.threadId, ' before Friday');

  relaunch(info);

  await waitFor(() => expect(composer().textContent).toContain('before Friday'));
  expect(composer().textContent).toContain('Review');
  expect(screen.getByRole('button', { name: 'Remove Plan from context' })).toBeDefined();
});

const QUESTION = 'Which tools do we need?';
const NOT_SENT = "Your message wasn't sent.";

type StoppedStart = Pick<Extract<ThreadEvent, { kind: 'status' }>, 'status' | 'failure'>;

function questionWhoseAgentDidNotStart({
  stopped = { status: 'error', failure: { reason: 'connect', agentMessage: 'spawn failed' } },
  ...message
}: {
  content?: string;
  shownAs?: string;
  attachments?: readonly AttachmentPart[];
  stopped?: StoppedStart;
} = {}): ThreadEvent[] {
  const ts = Date.now();
  return [
    { kind: 'user_message', content: QUESTION, ...message, beforeReady: true, ts },
    { kind: 'status', ...stopped, ts: ts + 1 },
  ];
}

function questionsInChat(): (string | null)[] {
  return screen.queryAllByTestId('agent-thread-user-message').map((row) => row.textContent);
}

function forgetWindow(threadId: string): void {
  resetThreadView();
  dropFirstMessage(threadId);
}

async function askInNewChat(launch: PromptLaunch = {}): Promise<ThreadInfo> {
  const threadId = await relaunchIntoNewChat({ prompt: QUESTION, ...launch });
  forgetWindow(threadId);
  return echoThread({ threadId, status: 'error', lastSeq: 1 });
}

const waitingForUpdate: ThreadEvent[] = [
  { kind: 'status', status: 'spawning', ts: 1 },
  { kind: 'user_message', content: QUESTION, beforeReady: true, ts: 2 },
  { kind: 'status', status: 'ready', ts: 3 },
];
const closedForUpdate: ThreadEvent[] = [
  ...waitingForUpdate,
  { kind: 'status', status: 'exited', ts: 4 },
];
const queuedQuestion = { id: 'first', content: QUESTION, resendOfSeq: 1, ts: 3 };

test('an update returns the waiting questions to the box without leaving an unsent copy in the chat', async () => {
  showBrain('Atlas');
  const { threadId } = await askInNewChat();
  const closed = echoThread({ threadId, status: 'exited', archived: true, lastSeq: 3 });
  mountThread({ ...closed, heldAfterUpdate: 2 });
  await waitFor(() => expect(composer()).toBeVisible());
  expect(framesOf('held_take')).toEqual([]);
  await receive({ op: 'events', threadId, fromSeq: 0, events: closedForUpdate });
  await receive({
    op: 'held_taken',
    reqId: await nextFrame('held_take', 1),
    threadId,
    messages: [queuedQuestion, { id: 'second', content: 'And parts?', ts: 4 }],
  });
  await receive({ op: 'info', info: closed });

  await waitFor(() => expect(composer().textContent).toContain('And parts?'));
  expect(composer().textContent).toContain(QUESTION);
  expect(questionsInChat()).toEqual([]);
});

test('a question removed from the queue stays gone after an update', async () => {
  showBrain('Atlas');
  const threadId = await relaunchIntoNewChat({ prompt: QUESTION });
  await receive({ op: 'events', threadId, fromSeq: 0, events: waitingForUpdate });
  const ready = echoThread({ threadId, status: 'ready', heldForUpdate: true, lastSeq: 2 });
  await receive({ op: 'info', info: { ...ready, queue: [queuedQuestion] } });
  await userEvent.click(await screen.findByTestId('agent-thread-queued-remove'));
  expect(framesOf('queue_remove')).toEqual([
    { op: 'queue_remove', threadId, id: queuedQuestion.id },
  ]);
  await receive({ op: 'info', info: ready });

  forgetWindow(threadId);
  mountThread(
    echoThread({ threadId, status: 'exited', archived: true, lastSeq: 3 }),
    closedForUpdate,
  );
  await waitFor(() => expect(composer()).toBeVisible());
  expect(questionsInChat()).toEqual([]);
});

const PASSAGE = 'Bring a lantern.';
const PARTS_LIST = { kind: 'file', path: 'notes/parts.md', name: 'parts.md' } as const;

async function editUnsentQuestion(): Promise<void> {
  const [edit] = screen.getAllByRole('button', { name: 'Edit and send again' });
  assert(edit);
  await userEvent.click(edit);
  await waitFor(() =>
    expect(screen.getByTestId('agent-thread-user-message-edit-field')).toHaveFocus(),
  );
}

async function sendToNewChatWith(agent: string): Promise<void> {
  await userEvent.click(screen.getByRole('button', { name: 'Choose where to send this message' }));
  await userEvent.click(await screen.findByRole('menuitem', { name: agent }));
}

function aboutPassage(instruction: string): string {
  return assembleHandoffPrompt({
    scope: 'doc',
    docRelativePath: 'Plan.md',
    selection: { kind: 'inline', markdown: PASSAGE },
    instruction,
    mentions: [],
    target: 'claude-code',
    transport: 'chat',
  });
}

test.for([
  { change: 'as it was', typed: '', sent: QUESTION },
  { change: 'with its words changed', typed: ' For tonight?', sent: `${QUESTION} For tonight?` },
])(
  'after a reload, a question whose agent could not start stands in its chat as not sent, until the person sends it from there, $change, with its passage and file',
  async ({ typed, sent }) => {
    showBrain('Atlas');
    const info = await askInNewChat();
    const attachments = [PARTS_LIST];
    const asked = { content: aboutPassage(QUESTION), shownAs: QUESTION, attachments };
    mountThread(info, questionWhoseAgentDidNotStart(asked));
    const withParts = expect.stringContaining('parts.md');
    await waitFor(() => expect(screen.getByText(NOT_SENT)).toBeVisible());
    expect(questionsInChat()).toEqual([withParts]);

    const deliver = (seq: number, event: ThreadEvent) =>
      receive({ op: 'event', threadId: info.threadId, seq, event });
    await deliver(2, { kind: 'status', status: 'ready', ts: Date.now() });
    await deliver(3, {
      kind: 'user_message',
      content: QUESTION,
      attachments: [{ kind: 'project-file', path: 'notes/list.md', name: 'list.md' }],
      ts: Date.now(),
    });
    const withFile = expect.stringContaining('list.md');
    expect(questionsInChat()).toEqual([withParts, withFile]);
    expect(screen.getByText(NOT_SENT)).toBeVisible();

    await editUnsentQuestion();
    if (typed !== '') await userEvent.keyboard(typed);
    await userEvent.click(screen.getByTestId('agent-thread-user-message-edit-send'));
    const reqId = await nextFrame('prompt', 1);
    const resent = { content: asked.content.replace(QUESTION, sent), shownAs: sent, attachments };
    expect(framesOf('prompt')[0]).toMatchObject(resent);
    const status = screen.getByTestId('agent-thread-unsent-first-message-status');
    expect(status.textContent).toBe('Sending…');
    await receive({ op: 'message_accepted', reqId });
    await waitFor(() => expect(questionsInChat()).toEqual([withFile]));
    await waitFor(() => expect(document.activeElement).toBe(composer()));
    await deliver(4, { kind: 'user_message', ...resent, ts: Date.now() });
    expect(questionsInChat()).toEqual([withFile, expect.stringContaining(sent)]);
    expect(screen.queryByText(NOT_SENT)).toBeNull();
  },
);

test('after a reload, a question stands above the request to sign in, and can go to a new chat meanwhile', async () => {
  showBrain('Atlas');
  const stopped: StoppedStart = {
    status: 'auth_required',
    failure: { reason: 'auth-required', authMethods: [{ id: 'login', name: 'Log in' }] },
  };
  mountThread(
    { ...(await askInNewChat()), status: 'auth_required' },
    questionWhoseAgentDidNotStart({ stopped }),
  );
  await waitFor(() => expect(questionsInChat()).toEqual([QUESTION]));
  expect(screen.getByText(NOT_SENT)).toBeVisible();
  expect(screen.getByRole('button', { name: /Log in|Sign in/ })).toBeVisible();

  await editUnsentQuestion();
  await sendToNewChatWith('Echo');
  await nextFrame('create', 1);
  expect(framesOf('create')[0]).toMatchObject({ prompt: QUESTION, agent: { id: 'echo' } });
});

test.for([
  { chat: 'a closed chat', now: { status: 'exited', archived: true } },
  { chat: 'a chat that waits for a sign-in', now: { status: 'auth_required' } },
] as const)(
  'a question from $chat goes to the agent one chose for it, also at the second try',
  async ({ now }) => {
    showBrain('Atlas');
    registerAgent(CODEX);
    onTestFinished(() => {
      localStorage.removeItem('ok-acp-registered-agents-v1');
      reloadRegisteredAgentsFromStorage();
    });
    const info = { ...(await askInNewChat()), ...now };
    mountThread(info, questionWhoseAgentDidNotStart());
    await waitFor(() => expect(questionsInChat()).toEqual([QUESTION]));
    await editUnsentQuestion();
    expect(screen.getByTestId('agent-thread-user-message-edit-send')).toBeDisabled();
    await sendToNewChatWith('Codex');
    const reqId = await nextFrame('create', 1);
    const toCodex = { prompt: QUESTION, agent: { source: CODEX.source, id: CODEX.id } };
    expect(framesOf('create')[0]).toMatchObject(toCodex);
    await receive({
      op: 'error',
      code: 'install-failed',
      reqId,
      message: 'registry offline',
      installReason: 'download-failed',
    });
    expect(await screen.findByText(/^Codex couldn't be downloaded\./)).toBeVisible();

    resetThreadView();
    mountThread(info, questionWhoseAgentDidNotStart());
    await userEvent.click(await screen.findByRole('button', { name: 'Send in new chat' }));
    await nextFrame('create', 1);
    expect(framesOf('create')[0]).toMatchObject(toCodex);
  },
);

function questionToPassage(): AttachmentPart {
  return passageAttachment(
    {
      surface: 'wysiwyg',
      documentPath: 'Plan',
      markdown: PASSAGE,
      charLen: PASSAGE.length,
      lineCount: 1,
    },
    { text: QUESTION, mentions: [] },
  );
}

test('after a reload, a question typed to a marked passage alone stands in its chat, and goes out with the passage', async () => {
  showBrain('Atlas');
  const attachments = [questionToPassage()];
  const info = await askInNewChat({ prompt: undefined, attachments });
  mountThread(info, questionWhoseAgentDidNotStart({ content: '', attachments }));
  await waitFor(() => expect(screen.getByText(NOT_SENT)).toBeVisible());
  expect(questionsInChat()).toEqual([expect.stringContaining(QUESTION)]);

  await editUnsentQuestion();
  await sendToNewChatWith('Echo');
  await nextFrame('create', 1);
  expect(framesOf('create')[0]).toMatchObject({
    prompt: QUESTION,
    attachments: [expect.objectContaining({ data: PASSAGE })],
  });
});

test('after a reload, a question in a chat without its full history may already have been sent', async () => {
  showBrain('Atlas');
  const savedLog = { state: 'incomplete', reason: 'disk-full', since: 1 } as const;
  mountThread(
    { ...(await askInNewChat()), status: 'exited', archived: true, savedLog },
    questionWhoseAgentDidNotStart(),
  );
  await waitFor(() =>
    expect(screen.getByTestId('agent-thread-user-message-unsent')).toHaveTextContent(
      "This chat's history wasn't fully saved, so your message may already have been sent.",
    ),
  );
});

test('an unsent question that this browser did not ask stays out of the chat', async () => {
  showBrain('Atlas');
  const info = echoThread({ status: 'error', lastSeq: 1 });
  mountThread(info, questionWhoseAgentDidNotStart());
  await waitFor(() => expect(screen.getByTestId('agent-thread-notice')).toBeVisible());
  expect(questionsInChat()).toEqual([]);
});

test.for([
  { sent: 'alone', attachments: [] },
  { sent: 'with a file', attachments: [PARTS_LIST] },
])(
  'a message that the app wrote by itself stays out of the chat when it was not sent, $sent',
  async ({ attachments }) => {
    showBrain('Atlas');
    const content = `${OK_THREAD_SURFACE_PREAMBLE} Read notes.md.`;
    mountThread(
      await askInNewChat({ prompt: content, attachments }),
      questionWhoseAgentDidNotStart({ content, attachments }),
    );
    await waitFor(() => expect(screen.getByTestId('agent-thread-notice')).toBeVisible());
    expect(questionsInChat()).toEqual([]);
  },
);

test.for([
  { form: 'message', held: false, others: 1 },
  { form: 'offer to send it', held: true, others: 0 },
  { form: 'edit without a changed word', held: false, others: 1 },
])(
  'a question that another window has sent or discarded goes, and with it its $form, while $others others stay',
  async ({ form, held, others }) => {
    showBrain('Atlas');
    const other = await askInNewChat();
    const info = await askInNewChat();
    if (held) holdFirstMessage(info.threadId, { content: QUESTION });
    mountThread(info, questionWhoseAgentDidNotStart());
    await waitFor(() => expect(screen.getByText(QUESTION)).toBeVisible());
    expect(questionsInChat()).toEqual(held ? [] : [QUESTION]);
    if (form.startsWith('edit')) await editUnsentQuestion();

    const peer = document.createElement('iframe');
    document.body.append(peer);
    onTestFinished(() => peer.remove());
    const open = Object.keys(localStorage).find((name) => name.includes('unsent-questions'));
    assert(open);
    const storage = peer.contentWindow?.localStorage;
    if (others === 0) storage?.removeItem(open);
    else storage?.setItem(open, JSON.stringify([other.threadId]));

    await waitFor(() => expect(screen.queryByText(QUESTION)).toBeNull());
    resetThreadView();
    mountThread(other, questionWhoseAgentDidNotStart());
    await waitFor(() => expect(screen.getByTestId('agent-thread-notice')).toBeVisible());
    expect(questionsInChat()).toHaveLength(others);
  },
);

function openQuestionsName(): string {
  const name = Object.keys(localStorage).find((key) => key.includes('unsent-questions'));
  assert(name);
  return name;
}

async function decideInAnotherWindow(): Promise<void> {
  const peer = document.createElement('iframe');
  document.body.append(peer);
  onTestFinished(() => peer.remove());
  const told = new Promise((resolve) =>
    window.addEventListener('storage', resolve, { once: true }),
  );
  peer.contentWindow?.localStorage.removeItem(openQuestionsName());
  await told;
}

test.for([
  { chat: 'whose agent could not start', status: 'error' },
  { chat: 'that waits for a sign-in', status: 'auth_required' },
] as const)(
  'words typed into the question of a chat $chat stay when another window decides about it, and still go out with its passage',
  async ({ status }) => {
    showBrain('Atlas');
    const stopped: StoppedStart =
      status === 'error'
        ? { status, failure: { reason: 'connect', agentMessage: 'spawn failed' } }
        : { status, failure: { reason: 'auth-required', authMethods: [] } };
    const content = aboutPassage(QUESTION);
    mountThread(
      { ...(await askInNewChat()), status },
      questionWhoseAgentDidNotStart({ content, shownAs: QUESTION, stopped }),
    );
    await waitFor(() => expect(questionsInChat()).toEqual([QUESTION]));
    await editUnsentQuestion();
    await userEvent.keyboard(' For tonight?');

    await decideInAnotherWindow();

    await waitFor(() => expect(screen.queryByText(NOT_SENT)).toBeNull());
    const field = screen.getByTestId('agent-thread-user-message-edit-field');
    expect(field.textContent).toBe(`${QUESTION} For tonight?`);
    await sendToNewChatWith('Echo');
    await nextFrame('create', 1);
    expect(framesOf('create')[0]).toMatchObject({
      prompt: content.replace(QUESTION, `${QUESTION} For tonight?`),
    });
  },
);

test('closing the edit of a question that another window has settled takes the question out of the chat', async () => {
  showBrain('Atlas');
  mountThread(await askInNewChat(), questionWhoseAgentDidNotStart());
  await waitFor(() => expect(questionsInChat()).toEqual([QUESTION]));
  await editUnsentQuestion();
  await userEvent.keyboard(' For tonight?');
  await decideInAnotherWindow();
  await waitFor(() => expect(screen.queryByText(NOT_SENT)).toBeNull());
  expect(questionsInChat()).toHaveLength(1);

  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(questionsInChat()).toEqual([]));
});

const REFUSED = { op: 'error', code: 'not-ready', reason: 'no-session', message: 'gone' } as const;

function unsentQuestionInReadyChat(passage?: AttachmentPart): ThreadEvent[] {
  return [
    ...questionWhoseAgentDidNotStart(
      passage === undefined ? {} : { content: '', attachments: [passage] },
    ),
    { kind: 'status', status: 'ready', ts: Date.now() },
  ];
}

async function openReadyChatWithUnsentQuestion(passage?: AttachmentPart): Promise<ThreadInfo> {
  const launch = passage === undefined ? {} : { prompt: undefined, attachments: [passage] };
  const info = { ...(await askInNewChat(launch)), status: 'ready' } as const;
  mountThread(info, unsentQuestionInReadyChat(passage));
  await waitFor(() => expect(questionsInChat()).toEqual([expect.stringContaining(QUESTION)]));
  return info;
}

function unsentCard(): HTMLElement | null {
  return screen.queryByTestId('agent-thread-unsent-first-message');
}

test('changed words that could not be sent stay when another window settles the question they began as, and can go out', async () => {
  showBrain('Atlas');
  await openReadyChatWithUnsentQuestion();
  await editUnsentQuestion();
  await userEvent.keyboard(' For tonight?');
  await userEvent.click(screen.getByTestId('agent-thread-user-message-edit-send'));
  await receive({ ...REFUSED, reqId: await nextFrame('prompt', 1) });
  expect(await screen.findByText(NOT_SENT)).toBeVisible();

  await decideInAnotherWindow();
  await userEvent.click(screen.getByRole('button', { name: 'Send it' }));
  await nextFrame('prompt', 2);
  expect(framesOf('prompt')[1]).toMatchObject({ content: `${QUESTION} For tonight?` });
});

test.for([
  { meanwhile: 'nobody else settles it', decided: false },
  { meanwhile: 'another window sends or discards it', decided: true },
])(
  'a question that found no connection can be sent again only when $meanwhile',
  async ({ decided }) => {
    showBrain('Atlas');
    await openReadyChatWithUnsentQuestion();
    await editUnsentQuestion();
    await dropThreadSocket();
    useControlledTime();
    await clickAndFlush(screen.getByTestId('agent-thread-user-message-edit-send'));
    expect(screen.getByRole('button', { name: 'Send it' })).toHaveAttribute('aria-busy', 'true');

    if (decided) await decideInAnotherWindow();
    await advanceTime(8_000);

    if (decided) expect(unsentCard()).toBeNull();
    else expect(screen.getByRole('button', { name: 'Send it' })).toBeEnabled();
    expect(questionsInChat()).toEqual([]);
  },
);

test('a question that another window has settled does not go out, even before this window hears of it', async () => {
  showBrain('Atlas');
  const info = { ...(await askInNewChat()), status: 'exited', archived: true } as const;
  holdFirstMessage(info.threadId, { content: QUESTION });
  mountThread(info, questionWhoseAgentDidNotStart());
  const send = await screen.findByRole('button', { name: 'Send in new chat' });

  localStorage.removeItem(openQuestionsName());
  expect(send).toBeVisible();
  await userEvent.click(send);

  await waitFor(() => expect(unsentCard()).toBeNull());
  expect(framesOf('create')).toEqual([]);
});

test.for([
  { reply: 'no answer', refusal: null, left: [] },
  { reply: 'a refusal', refusal: REFUSED, left: [QUESTION] },
] as const)(
  'a question sent from its chat stands there as not sent after a reload only when nobody can have got it: $reply',
  async ({ refusal, left }) => {
    showBrain('Atlas');
    const info = await openReadyChatWithUnsentQuestion();
    await editUnsentQuestion();
    await userEvent.click(screen.getByTestId('agent-thread-user-message-edit-send'));
    const reqId = await nextFrame('prompt', 1);
    if (refusal !== null) {
      await receive({ ...refusal, reqId });
      await waitFor(() => expect(screen.getByText(NOT_SENT)).toBeVisible());
    }

    forgetWindow(info.threadId);
    mountThread(info, unsentQuestionInReadyChat());
    await waitFor(() => expect(composer()).toBeVisible());
    expect(questionsInChat()).toEqual(left);
  },
);

test('choosing another agent after a reload leaves a question that was not sent in its chat', async () => {
  showBrain('Atlas');
  const info = await askInNewChat();
  const onSwitch = vi.fn();
  const onOpenChat = vi.fn();
  mountThread(info, questionWhoseAgentDidNotStart(), true, (tree) => (
    <ThreadAgentChoiceContext
      value={{
        agents: [{ source: 'custom', id: 'echo', name: 'Echo' }, CODEX],
        liveThreadCount: 1,
        switchingThreads: new Set(),
        onSwitch,
        onOpenChat,
        onPrepare: () => null,
        onConfigure: undefined,
      }}
    >
      {tree}
    </ThreadAgentChoiceContext>
  ));
  await waitFor(() => expect(questionsInChat()).toEqual([QUESTION]));
  await userEvent.click(screen.getByRole('button', { name: /^Agent settings/ }));
  await userEvent.click(await screen.findByTestId('agent-thread-agent-picker'));
  await userEvent.click(await screen.findByRole('menuitemradio', { name: 'Codex' }));
  expect(onOpenChat).toHaveBeenCalledWith(CODEX);
  expect(onSwitch).not.toHaveBeenCalled();
});

test.for([
  { decision: 'discarded', button: 'Discard' },
  { decision: 'sent in a new chat', button: 'Send in new chat' },
])(
  'a first question that was $decision does not come back with the chat, and the one in another chat stays',
  async ({ button }) => {
    showBrain('Atlas');
    const other = await askInNewChat();
    const info = { ...(await askInNewChat()), status: 'exited', archived: true } as const;
    const events = questionWhoseAgentDidNotStart();
    holdFirstMessage(info.threadId, { content: QUESTION });
    mountThread(info, events);
    await userEvent.click(await screen.findByRole('button', { name: button }));
    if (button === 'Send in new chat') {
      const reqId = await nextFrame('create', 1);
      await receive({ op: 'created', reqId, info: echoThread({ status: 'spawning' }) });
    }
    await waitFor(() => expect(screen.queryByText(QUESTION)).toBeNull());

    resetThreadView();
    mountThread(info, events);

    await waitFor(() => expect(screen.getByTestId('agent-thread-notice')).toBeVisible());
    expect(screen.queryByText(QUESTION)).toBeNull();

    resetThreadView();
    mountThread(other, events);
    await waitFor(() => expect(questionsInChat()).toEqual([QUESTION]));
  },
);

test.for([
  { reply: 'no answer', refusal: null, left: [] },
  {
    reply: 'a refusal',
    refusal: { op: 'error', code: 'spawn-failed', message: 'registry offline' },
    left: [QUESTION],
  },
] as const)(
  'a question sent to a new chat stands in its own after a reload only when nobody can have got it: $reply',
  async ({ refusal, left }) => {
    showBrain('Atlas');
    const info = { ...(await askInNewChat()), status: 'exited', archived: true } as const;
    const events = questionWhoseAgentDidNotStart();
    holdFirstMessage(info.threadId, { content: QUESTION });
    mountThread(info, events);
    await userEvent.click(await screen.findByRole('button', { name: 'Send in new chat' }));
    const reqId = await nextFrame('create', 1);
    if (refusal !== null) {
      await receive({ ...refusal, reqId });
      await screen.findByRole('button', { name: 'Send in new chat' });
    }

    forgetWindow(info.threadId);
    mountThread(info, events);

    await waitFor(() => expect(screen.getByTestId('agent-thread-notice')).toBeVisible());
    expect(questionsInChat()).toEqual(left);
  },
);

test.for([
  {
    words: 'as it was',
    typed: '',
    settled: false,
    leaves: true,
    fate: 'stays open until it leaves',
  },
  {
    words: 'as it was',
    typed: '',
    settled: true,
    leaves: false,
    fate: 'goes unsent when another window settles it',
  },
  {
    words: 'as it was, typed to a marked passage alone,',
    passage: questionToPassage(),
    typed: '',
    settled: false,
    leaves: true,
    fate: 'stays open until it leaves',
  },
  {
    words: 'as it was, typed to a marked passage alone,',
    passage: questionToPassage(),
    typed: '',
    settled: true,
    leaves: false,
    fate: 'goes unsent when another window settles it',
  },
  {
    words: 'with its words changed',
    typed: ' For tonight?',
    settled: true,
    leaves: true,
    fate: 'still leaves when another window settles the question',
  },
])(
  'behind an earlier message, a question sent $words $fate',
  async ({ passage, typed, settled, leaves }) => {
    showBrain('Atlas');
    const { threadId } = await openReadyChatWithUnsentQuestion(passage);
    await editUnsentQuestion();
    if (typed !== '') await userEvent.keyboard(typed);
    const earlier = await sendAwaitingReceipt('prompt', async () => {
      void getAgentThreadClient().promptAndConfirm(threadId, 'Bring the list too.');
      screen.getByTestId('agent-thread-user-message-edit-send').click();
      await vi.advanceTimersByTimeAsync(0);
      expect(localStorage.getItem(openQuestionsName())).toContain(threadId);
    });
    if (settled) await decideInAnotherWindow();

    await receive({ op: 'message_accepted', reqId: earlier });
    if (leaves) {
      await nextFrame('prompt', 2);
      expect(framesOf('prompt')[1]).toMatchObject({ content: `${QUESTION}${typed}` });
    } else await waitFor(() => expect(unsentCard()).toBeNull());
    expect(framesOf('prompt')).toHaveLength(leaves ? 2 : 1);
    expect(Object.keys(localStorage).filter((key) => key.includes('unsent-questions'))).toEqual([]);
  },
);

test('a draft typed just before the app quits is saved when the page goes away', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  useControlledTime();
  await userEvent.click(composer());
  await userEvent.keyboard('last words');
  expect(composer().textContent).toContain('last words');
  expect(savedText(info.threadId)).not.toContain('last words');

  window.dispatchEvent(new PageTransitionEvent('pagehide'));

  expect(savedText(info.threadId)).toContain('last words');
});

test('a draft stays with the brain it was typed in', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'only for Atlas');

  resetThreadView();
  showBrain('Binder');
  relaunch(info);

  expect(composer().textContent).not.toContain('only for Atlas');
});

test('a draft that could not be reopened follows its brain across an in-place switch', async () => {
  showBrain('Atlas');
  const atlas = getShownBrain();
  if (atlas?.kind !== 'local') throw new Error('Atlas is not open');
  const info = echoThread({});
  mountThread(info);
  await typeAndSave(info.threadId, 'Keep in Atlas');
  const client = getAgentThreadClient();
  act(() => {
    client.retireEndpoint();
    client.showAt('ws://replacement.test/thread');
  });
  await receive({ op: 'threads', threads: [] });
  const reqId = await nextFrame('create', 1);
  await receive({ op: 'error', reqId, code: 'capacity', message: 'at capacity' });
  expect(composer().textContent).toContain('Keep in Atlas');
  expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
  cleanup();
  switchBrainScope({ brainPath: '/binder' });
  showBrain('Binder');
  client.keepWhileUnfinished();
  await relaunchIntoNewChat();
  expect(composer().textContent).not.toContain('Keep in Atlas');
  resetThreadView();
  switchBrainScope({ brainPath: '/atlas' });
  enterBrain(atlas);
  client.showAt(null);
  await relaunchIntoNewChat();
  expect(composer().textContent).toContain('Keep in Atlas');
  expect(framesOf('prompt')).toHaveLength(0);
});

test('the draft retry keeps focus while waiting and hands it to the replacement composer', async () => {
  showBrain('Atlas');
  const info = echoThread({});
  mountThread(info);
  await typeInComposer('Still here');
  const client = getAgentThreadClient();
  act(() => {
    client.retireEndpoint();
    client.showAt('ws://replacement.test/thread');
  });
  await receive({ op: 'threads', threads: [] });
  const reqId = await nextFrame('create', 1);
  await receive({ op: 'error', reqId, code: 'capacity', message: 'at capacity' });
  expect(screen.getByText(/Close another chat/).closest('[role="alert"]')).not.toBeNull();
  const progress = screen.getByTestId('agent-thread-draft-recovery-status');
  expect(progress).toHaveAttribute('role', 'status');
  expect(progress).toBeEmptyDOMElement();
  const retry = page.getByRole('button', { name: 'Try again' });
  await retry.click();
  const next = await nextFrame('create', 2);
  expect(progress).toHaveTextContent('Retrying…');
  expect(retry.element()).toHaveFocus();
  expect(retry.element()).toHaveAttribute('aria-busy', 'true');
  const fresh = echoThread({});
  await receive({ op: 'created', reqId: next, info: fresh });
  renderThread(fresh.threadId);
  await expect.element(page.getByRole('textbox', { name: 'Message Echo' })).toHaveFocus();
  expect(composer().textContent).toContain('Still here');
  expect(framesOf('prompt')).toHaveLength(0);
});

async function retireIntoReplacement(address: string): Promise<string> {
  const client = getAgentThreadClient();
  act(() => {
    client.retireEndpoint();
    client.showAt(address);
  });
  await receive({ op: 'threads', threads: [] });
  return nextFrame('create', 1);
}

test('focus inside a chat that reopens moves to the reopened composer', async () => {
  showBrain('Atlas');
  const info = echoThread({});
  mountThread(info);
  await act(async () =>
    stageThreadDraftContent(info.threadId, {
      attachments: [{ kind: 'file', name: 'note.md', path: 'note.md' }],
    }),
  );
  const reqId = await retireIntoReplacement('ws://replacement.test/thread');
  const remove = page.getByRole('button', { name: 'Remove note.md' });
  remove.element().focus();
  expect(remove.element()).toHaveFocus();
  const fresh = echoThread({});
  await receive({ op: 'created', reqId, info: fresh });
  renderThread(fresh.threadId);
  await expect.element(page.getByRole('textbox', { name: 'Message Echo' })).toHaveFocus();
  expect(framesOf('prompt')).toHaveLength(0);
});

test('a reopening chat whose connection closes for a frame that was too large asks to check Chat history before trying again', async () => {
  showBrain('Atlas');
  const info = echoThread({});
  mountThread(info);
  await typeInComposer('Still here');
  await retireIntoReplacement('ws://replacement.test/thread');
  await dropThreadSocket(1009);
  await expect
    .element(page.getByRole('alert').filter({ hasText: 'reopened' }))
    .toHaveTextContent(
      "Couldn't confirm that the chat reopened. Check Chat history before trying again.",
    );
  expect(composer().textContent).toContain('Still here');
});

test('a reopening chat whose request the window refuses before sending it does not point to Chat history', async () => {
  showBrain('Atlas');
  const info = echoThread({});
  mountThread(info);
  await typeInComposer('Still here');
  const client = getAgentThreadClient();
  act(() => {
    client.retireEndpoint();
    client.showAt('ws://replacement.test/thread');
  });
  await receive({
    op: 'threads',
    threads: [],
    attachmentCapabilities: { pathOnly: true, maxFrameBytes: 4_097 },
  });
  const refusal = page.getByRole('alert').filter({ hasText: 'reopen' });
  await expect
    .element(refusal)
    .toHaveTextContent("Couldn't reopen the chat. Your draft was kept. Try again.");
  expect(refusal.element().textContent).not.toContain('Chat history');
  expect(framesOf('create')).toHaveLength(0);
  expect(composer().textContent).toContain('Still here');
});

test('Send from Ask AI while a chat reopens sends the draft in the reopened chat', async () => {
  showBrain('Atlas');
  const info = echoThread({});
  mountThread(info);
  await typeInComposer('Draft first.');
  const reqId = await retireIntoReplacement('ws://replacement.test/thread');
  act(() => {
    stageThreadDraft(info.threadId, 'Explain this passage');
    requestThreadDraftSend(info.threadId);
  });
  expect((await screen.findByTestId('agent-thread-send-held')).textContent).toContain(
    'Sends when Echo is ready',
  );
  expect(framesOf('prompt')).toHaveLength(0);
  const fresh = echoThread({});
  await receive({ op: 'created', reqId, info: fresh });
  renderThread(fresh.threadId);
  await nextFrame('prompt', 1);
  const [prompt] = framesOf('prompt');
  expect(prompt?.content).toContain('Draft first.');
  expect(prompt?.content).toContain('Explain this passage');
  expect(prompt?.threadId).toBe(fresh.threadId);
});

async function sendFromAskAiWhileReopening(info: ThreadInfo): Promise<string> {
  const reqId = await retireIntoReplacement('ws://replacement.test/thread');
  act(() => {
    stageThreadDraft(info.threadId, 'Explain this passage');
    requestThreadDraftSend(info.threadId);
  });
  expect((await screen.findByTestId('agent-thread-send-held')).textContent).toContain(
    'Sends when Echo is ready',
  );
  return reqId;
}

test.each([false, true])(
  'a reopened chat inherits follow permission only from the same visit (switched: %s)',
  async (switched) => {
    showBrain('Atlas');
    const info = echoThread({});
    const follow = vi.fn();
    onTestFinished(subscribeToAgentFollowRequests(follow));
    mountThread(info);
    await typeInComposer('Draft first.');
    const reqId = await sendFromAskAiWhileReopening(info);
    if (switched) {
      showThread(info.threadId, false);
      showThread(info.threadId, true);
    }
    const fresh = echoThread({});
    await receive({ op: 'created', reqId, info: fresh });
    renderThread(fresh.threadId);
    await receive({ op: 'message_accepted', reqId: await nextFrame('prompt', 1) });
    expect(follow).toHaveBeenCalledTimes(switched ? 0 : 1);
    expect(framesOf('prompt')).toMatchObject([{ threadId: fresh.threadId }]);
  },
);

test('a Send from Ask AI whose chat fails to reopen is dropped, so Try again keeps later additions as a draft', async () => {
  showBrain('Atlas');
  const info = echoThread({});
  mountThread(info);
  await typeInComposer('Draft first.');
  const reqId = await sendFromAskAiWhileReopening(info);

  await receive({ op: 'error', reqId, code: 'capacity', message: 'at capacity' });
  await expect.element(page.getByText(/Close another chat/)).toBeVisible();
  expect(screen.queryByTestId('agent-thread-send-held')).toBeNull();
  act(() => stageThreadDraft(info.threadId, 'Saved for later'));
  await waitFor(() => expect(composer().textContent).toContain('Saved for later'));
  await page.getByRole('button', { name: 'Try again' }).click();
  const fresh = echoThread({});
  await receive({ op: 'created', reqId: await nextFrame('create', 2), info: fresh });
  renderThread(fresh.threadId);

  await waitFor(() => expect(composer().textContent).toContain('Saved for later'));
  expect(composer().textContent).toContain('Draft first.');
  expect(composer().textContent).toContain('Explain this passage');
  await expect.element(page.getByTestId('agent-thread-send')).toBeEnabled();
  expect(screen.queryByTestId('agent-thread-send-held')).toBeNull();
  expect(framesOf('prompt')).toHaveLength(0);
});

test('focus on Keep as draft moves to Try again when the chat fails to reopen', async () => {
  showBrain('Atlas');
  const info = echoThread({});
  mountThread(info);
  await typeInComposer('Draft first.');
  const reqId = await sendFromAskAiWhileReopening(info);
  const keep = page.getByRole('button', { name: 'Keep as draft' });
  keep.element().focus();
  await expect.element(keep).toHaveFocus();

  await receive({ op: 'error', reqId, code: 'capacity', message: 'at capacity' });

  await expect.element(page.getByRole('button', { name: 'Try again' })).toHaveFocus();
});

test('focus on Keep as draft moves to the explanation when the agent turns out to be unavailable', async () => {
  showBrain('Atlas');
  const info = echoThread({});
  mountThread(info);
  await typeInComposer('Draft first.');
  const reqId = await sendFromAskAiWhileReopening(info);
  const keep = page.getByRole('button', { name: 'Keep as draft' });
  keep.element().focus();
  await expect.element(keep).toHaveFocus();

  await receive({ op: 'error', reqId, code: 'unknown-agent', message: 'unknown agent' });

  await expect
    .element(page.getByRole('alert').filter({ hasText: 'Echo is unavailable' }))
    .toHaveFocus();
});

test('a Send from Ask AI after the agent turned out to be unavailable stays in the input without promising to send', async () => {
  showBrain('Atlas');
  const info = echoThread({});
  mountThread(info);
  await typeInComposer('Draft first.');
  const reqId = await retireIntoReplacement('ws://replacement.test/thread');
  await receive({ op: 'error', reqId, code: 'unknown-agent', message: 'unknown agent' });
  await expect
    .element(page.getByRole('alert').filter({ hasText: 'Echo is unavailable' }))
    .toBeVisible();

  act(() => {
    stageThreadDraft(info.threadId, 'Explain this passage');
    requestThreadDraftSend(info.threadId);
  });

  await waitFor(() => expect(composer().textContent).toContain('Explain this passage'));
  expect(composer().textContent).toContain('Draft first.');
  expect(screen.queryByTestId('agent-thread-send-held')).toBeNull();
  expect(framesOf('prompt')).toHaveLength(0);
});

test('Keep as draft while a chat reopens leaves the reopened chat unsent', async () => {
  showBrain('Atlas');
  const info = echoThread({});
  mountThread(info);
  await typeInComposer('Draft first.');
  const reqId = await sendFromAskAiWhileReopening(info);

  await page.getByRole('button', { name: 'Keep as draft' }).click();
  expect(screen.queryByTestId('agent-thread-send-held')).toBeNull();
  const fresh = echoThread({});
  await receive({ op: 'created', reqId, info: fresh });
  renderThread(fresh.threadId);

  await waitFor(() => expect(composer().textContent).toContain('Explain this passage'));
  await expect.element(page.getByTestId('agent-thread-send')).toBeEnabled();
  expect(framesOf('prompt')).toHaveLength(0);
});

test('a Send from Ask AI that reaches the reopened chat while it asks to sign in waits visibly and sends after sign-in', async () => {
  showBrain('Atlas');
  const info = echoThread({});
  mountThread(info);
  await typeInComposer('Draft first.');
  const reqId = await sendFromAskAiWhileReopening(info);

  const fresh = echoThread({ status: 'auth_required' });
  await receive({ op: 'created', reqId, info: fresh });
  renderThread(fresh.threadId);
  expect((await screen.findByTestId('agent-thread-send-held')).textContent).toContain(
    'Sends when Echo is ready',
  );
  expect(framesOf('prompt')).toHaveLength(0);

  await receive({ op: 'info', info: { ...fresh, status: 'ready' } });
  await nextFrame('prompt', 1);
  const [prompt] = framesOf('prompt');
  expect(prompt?.content).toContain('Draft first.');
  expect(prompt?.content).toContain('Explain this passage');
  expect(prompt?.threadId).toBe(fresh.threadId);
});

const CODEX = { source: 'registry', id: 'codex-acp', name: 'Codex' } as const;

function mountChatOfferingAnotherAgent(info: ThreadInfo) {
  const switching = {
    threads: new Set<string>() as ReadonlySet<string>,
    listeners: new Set<() => void>(),
  };
  const setSwitching = (threads: ReadonlySet<string>) => {
    switching.threads = threads;
    for (const listener of switching.listeners) listener();
  };
  const onSwitch = vi.fn((threadId: string) => setSwitching(new Set([threadId])));
  function Choice({ children }: { readonly children: ReactNode }) {
    const switchingThreads = useSyncExternalStore(
      (listener) => {
        switching.listeners.add(listener);
        return () => switching.listeners.delete(listener);
      },
      () => switching.threads,
    );
    return (
      <ThreadAgentChoiceContext
        value={{
          agents: [{ source: 'custom', id: 'echo', name: 'Echo' }, CODEX],
          liveThreadCount: 1,
          switchingThreads,
          onSwitch,
          onOpenChat: vi.fn(),
          onPrepare: () => null,
          onConfigure: undefined,
        }}
      >
        {children}
      </ThreadAgentChoiceContext>
    );
  }
  mountThread(info, [], true, (tree) => <Choice>{tree}</Choice>);
  return {
    onSwitch,
    switchSettled: () => setSwitching(new Set()),
  };
}

async function holdAskAiSendAtSignIn() {
  showBrain('Atlas');
  const info = echoThread({ status: 'auth_required' });
  const chat = mountChatOfferingAnotherAgent(info);
  act(() => {
    stageThreadDraft(info.threadId, 'Explain this passage');
    requestThreadDraftSend(info.threadId);
  });
  expect((await screen.findByTestId('agent-thread-send-held')).textContent).toContain(
    'Sends when Echo is ready',
  );
  return { info, ...chat };
}

async function holdAskAiSendAtSignInThenSwitchAgent() {
  const chat = await holdAskAiSendAtSignIn();
  act(() => chat.onSwitch(chat.info.threadId));
  return chat;
}

test('a Send from Ask AI held at sign-in is not sent by the original agent when sign-in finishes while the chat moves to another agent', async () => {
  const { info, onSwitch, switchSettled } = await holdAskAiSendAtSignIn();
  await userEvent.click(screen.getByRole('button', { name: /^Agent settings/ }));
  await userEvent.click(await screen.findByTestId('agent-thread-agent-picker'));
  const agents = await screen.findByTestId('agent-thread-agent-menu');
  await userEvent.click(
    within(within(agents).getByRole('group', { name: 'Agent' })).getByRole('menuitemradio', {
      name: 'Codex',
    }),
  );
  expect(onSwitch).toHaveBeenCalledWith(info.threadId, CODEX);
  await userEvent.keyboard('{Escape}');

  await receive({ op: 'info', info: { ...info, status: 'ready' } });
  await expect.element(page.getByTestId('agent-thread-send-held')).toBeVisible();
  expect(framesOf('prompt')).toEqual([]);

  act(() => {
    getAgentThreadClient().closeThread(info.threadId);
    switchSettled();
  });
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  expect(framesOf('prompt')).toEqual([]);
});

test('a Send from Ask AI held at sign-in goes to the original agent once a move to another agent does not start', async () => {
  const { info, switchSettled } = await holdAskAiSendAtSignInThenSwitchAgent();
  await receive({ op: 'info', info: { ...info, status: 'ready' } });
  await expect.element(page.getByTestId('agent-thread-send-held')).toBeVisible();

  act(() => switchSettled());

  await nextFrame('prompt', 1);
  const [prompt] = framesOf('prompt');
  expect(prompt?.threadId).toBe(info.threadId);
  expect(prompt?.content).toContain('Explain this passage');
});

test('a Send from Ask AI held at sign-in that the person sends by hand is not sent again with their next draft when the move to another agent does not start', async () => {
  const { info, switchSettled } = await holdAskAiSendAtSignInThenSwitchAgent();
  const ready: ThreadInfo = { ...info, status: 'ready' };
  await receive({ op: 'info', info: ready });
  await expect.element(page.getByTestId('agent-thread-send-held')).toBeVisible();

  await userEvent.click(composer());
  await userEvent.keyboard('{Enter}');
  await nextFrame('prompt', 1);
  await receive({ op: 'threads', threads: [ready] });
  await waitFor(() => expect(composer().textContent).not.toContain('Explain this passage'));
  await typeInComposer('Unfinished follow-up');

  act(() => switchSettled());
  await userEvent.keyboard(' sent on purpose{Enter}');

  await nextFrame('prompt', 2);
  expect(framesOf('prompt').map((prompt) => prompt.content)).toEqual([
    expect.stringContaining('Explain this passage'),
    expect.stringContaining('Unfinished follow-up sent on purpose'),
  ]);
});

const notedPassage = passageAttachment(
  {
    surface: 'wysiwyg',
    documentPath: 'guides/pricing',
    markdown: 'Plans start at $10.',
    charLen: 19,
    lineCount: 1,
  },
  { text: 'Is this still the price?', mentions: [] },
);

type LocalBrain = Extract<ReturnType<typeof getShownBrain>, { kind: 'local' }>;

function openAtlas(): LocalBrain {
  showBrain('Atlas');
  const atlas = getShownBrain();
  if (atlas?.kind !== 'local') throw new Error('Atlas is not open');
  return atlas;
}

async function leaveAtlasAndReturn(
  atlas: LocalBrain,
  address: string,
  listed: ThreadInfo[],
): Promise<void> {
  const client = getAgentThreadClient();
  cleanup();
  switchBrainScope({ brainPath: '/binder' });
  showBrain('Binder');
  client.keepWhileUnfinished();
  switchBrainScope({ brainPath: '/atlas' });
  enterBrain(atlas);
  client.showAt(address);
  await receive({ op: 'threads', threads: listed });
}

async function reopenThenLeaveBeforeShowing() {
  const atlas = openAtlas();
  const info = echoThread({});
  mountThread(info);
  await typeAndSave(info.threadId, 'Keep in Atlas');
  await act(async () => stageThreadDraftContent(info.threadId, { attachments: [notedPassage] }));
  const address = 'ws://replacement.test/thread';
  const reqId = await retireIntoReplacement(address);
  const fresh = echoThread({});
  await receive({ op: 'created', reqId, info: fresh });
  expect(
    getAgentThreadClient()
      .getOpenTabs()
      .map((tab) => tab.threadId),
  ).toEqual([fresh.threadId]);
  return { atlas, address, fresh };
}

async function startBlankChatBesideIt(): Promise<void> {
  const started = launchAgentThread({ agent: { source: 'custom', id: 'echo' } });
  const reqId = await nextFrame('create', framesOf('create').length + 1);
  const blank = echoThread({ status: 'spawning' });
  await receive({ op: 'created', reqId, info: blank });
  expect(await started).toBe('started');
  renderThread(blank.threadId);
  await waitFor(() => expect(readThreadDraft(blank.threadId)).not.toBeNull());
  expect(readThreadDraft(blank.threadId)?.attachments).toEqual([]);
  expect(composer().textContent).not.toContain('Keep in Atlas');
  cleanup();
}

test('a reopened chat that the brain was left before showing gets its draft and passage note back when the brain opens again, and no other new chat takes them', async () => {
  const { atlas, address, fresh } = await reopenThenLeaveBeforeShowing();
  await leaveAtlasAndReturn(atlas, address, [fresh]);
  await startBlankChatBesideIt();

  renderThread(fresh.threadId);
  await waitFor(() => expect(composer().textContent).toContain('Keep in Atlas'));
  expect(readThreadDraft(fresh.threadId)?.attachments).toEqual([notedPassage]);
  expect(framesOf('prompt')).toHaveLength(0);
});

test('a reopened chat that ended while its brain was away leaves its draft and passage note to the next new chat', async () => {
  const { atlas, address } = await reopenThenLeaveBeforeShowing();
  await leaveAtlasAndReturn(atlas, address, []);
  const blank = await relaunchIntoNewChat();
  await waitFor(() => expect(composer().textContent).toContain('Keep in Atlas'));
  await waitFor(() => expect(readThreadDraft(blank)?.attachments).toEqual([notedPassage]));
  expect(framesOf('prompt')).toHaveLength(0);
});

async function switchAgentThenLeaveBeforeShowing() {
  const atlas = openAtlas();
  connectThreads([]);
  const address = getAgentThreadClient().getThreadScope() ?? expect.unreachable('connected');
  const switched = launchAgentThread({
    agent: { source: 'custom', id: 'echo' },
    stageDraft: { doc: mentionDoc, attachments: [notedPassage] },
  });
  const reqId = await nextFrame('create', 1);
  const fresh = echoThread({ status: 'spawning' });
  await receive({ op: 'created', reqId, info: fresh });
  expect(await switched).toBe('started');
  return { atlas, address, fresh };
}

test('a chat started for another agent that the brain was left before showing gets the draft and passage note when the brain opens again', async () => {
  const { atlas, address, fresh } = await switchAgentThenLeaveBeforeShowing();
  await leaveAtlasAndReturn(atlas, address, [fresh]);
  renderThread(fresh.threadId);
  await waitFor(() => expect(composer().textContent).toContain('Review'));
  expect(screen.getByRole('button', { name: 'Remove Plan from context' })).toBeDefined();
  expect(readThreadDraft(fresh.threadId)?.attachments).toEqual([notedPassage]);
  expect(framesOf('prompt')).toHaveLength(0);
});

test('a chat started for another agent that ended while its brain was away leaves the draft and passage note to the next new chat', async () => {
  const { atlas, address } = await switchAgentThenLeaveBeforeShowing();
  await leaveAtlasAndReturn(atlas, address, []);
  const blank = await relaunchIntoNewChat();
  await waitFor(() => expect(composer().textContent).toContain('Review'));
  await waitFor(() => expect(readThreadDraft(blank)?.attachments).toEqual([notedPassage]));
});

test('a Send from Ask AI on a chat whose view is still loading goes with the saved draft, once', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Saved instructions');
  cleanup();
  act(() => {
    stageThreadDraftContent(info.threadId, { attachments: [notedPassage] });
    requestThreadDraftSend(info.threadId);
  });

  renderThread(info.threadId);

  await nextFrame('prompt', 1);
  const [prompt] = framesOf('prompt');
  expect(prompt?.content).toContain('Saved instructions');
  expect(prompt?.attachments).toEqual([notedPassage]);
});

const billingPassage = passageAttachment(
  {
    surface: 'wysiwyg',
    documentPath: 'guides/billing',
    markdown: 'Invoices go out monthly.',
    charLen: 24,
    lineCount: 1,
  },
  { text: 'Is this still true?', mentions: [] },
);

const refundPassage = passageAttachment(
  {
    surface: 'wysiwyg',
    documentPath: 'guides/refunds',
    markdown: 'Refunds take five days.',
    charLen: 23,
    lineCount: 1,
  },
  { text: 'Ask about this later', mentions: [] },
);

test('a Send from Ask AI made while the first is still going out leaves a passage added to the draft afterwards and typed text in the input', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  act(() => {
    stageThreadDraftContent(info.threadId, { attachments: [notedPassage] });
    requestThreadDraftSend(info.threadId);
  });
  await nextFrame('prompt', 1);
  act(() => {
    stageThreadDraftContent(info.threadId, { attachments: [billingPassage] });
    requestThreadDraftSend(info.threadId);
  });
  act(() => stageThreadDraftContent(info.threadId, { attachments: [refundPassage] }));
  await typeInComposer('Not finished yet');

  await receive({ op: 'threads', threads: [info] });

  await nextFrame('prompt', 2);
  const [, second] = framesOf('prompt');
  expect(second?.attachments).toEqual([billingPassage]);
  expect(second?.content).toBe('');
  await receive({ op: 'threads', threads: [info] });
  await waitFor(() =>
    expect(readThreadDraft(info.threadId)?.attachments).not.toContain(billingPassage),
  );
  expect(readThreadDraft(info.threadId)?.attachments).not.toContain(notedPassage);
  expect(readThreadDraft(info.threadId)?.attachments).toContain(refundPassage);
  expect(composer().textContent).toContain('Not finished yet');
  expect(framesOf('prompt')).toHaveLength(2);
});

test('a second Ask AI Send goes out once the first is accepted, before the agent has begun its turn', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  act(() => {
    stageThreadDraftContent(info.threadId, { attachments: [notedPassage] });
    requestThreadDraftSend(info.threadId);
  });
  const reqId = await nextFrame('prompt', 1);
  act(() => {
    stageThreadDraftContent(info.threadId, { attachments: [billingPassage] });
    requestThreadDraftSend(info.threadId);
  });

  await receive({ op: 'info', info: { ...info, status: 'running', lastSeq: info.lastSeq + 2 } });
  await receive({ op: 'message_accepted', reqId });

  await nextFrame('prompt', 2);
  expect(framesOf('prompt').map((prompt) => prompt.attachments)).toEqual([
    [notedPassage],
    [billingPassage],
  ]);
});

test('a third Ask AI Send made while the first is going out does not repeat the second when the second receipt drops', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  act(() => {
    stageThreadDraftContent(info.threadId, { attachments: [notedPassage] });
    requestThreadDraftSend(info.threadId);
  });
  await nextFrame('prompt', 1);
  act(() => {
    stageThreadDraftContent(info.threadId, { attachments: [billingPassage] });
    requestThreadDraftSend(info.threadId);
  });
  act(() => {
    stageThreadDraftContent(info.threadId, { attachments: [refundPassage] });
    requestThreadDraftSend(info.threadId);
  });

  await receive({ op: 'threads', threads: [info] });
  await nextFrame('prompt', 2);

  await dropThreadSocket();
  await waitFor(() => openThreadSocket());
  await receive({ op: 'threads', threads: [info] });

  await nextFrame('prompt', 3);
  expect(framesOf('prompt').map((prompt) => prompt.attachments)).toEqual([
    [notedPassage],
    [billingPassage],
    [refundPassage],
  ]);
  await receive({ op: 'threads', threads: [info] });
  await waitFor(() =>
    expect(readThreadDraft(info.threadId)?.attachments).toEqual([billingPassage]),
  );
});

test('a queued Ask AI Send held for sign-in sends only its captured passage after sign-in and leaves typed notes untouched', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  act(() => {
    stageThreadDraftContent(info.threadId, { attachments: [notedPassage] });
    requestThreadDraftSend(info.threadId);
  });
  await nextFrame('prompt', 1);
  act(() => {
    stageThreadDraftContent(info.threadId, { attachments: [billingPassage] });
    requestThreadDraftSend(info.threadId);
  });
  await typeInComposer('Finish after sign-in');

  const needsSignIn: ThreadInfo = { ...info, status: 'auth_required' };
  await receive({ op: 'threads', threads: [needsSignIn] });
  expect((await screen.findByTestId('agent-thread-send-held')).textContent).toContain(
    'Sends when Echo is ready',
  );
  expect(framesOf('prompt')).toHaveLength(1);

  await receive({ op: 'info', info: { ...info, status: 'ready' } });
  await nextFrame('prompt', 2);
  const [, second] = framesOf('prompt');
  expect(second?.attachments).toEqual([billingPassage]);
  expect(second?.content).toBe('');
  await receive({ op: 'threads', threads: [info] });
  await waitFor(() =>
    expect(readThreadDraft(info.threadId)?.attachments).not.toContain(billingPassage),
  );
  expect(composer().textContent).toContain('Finish after sign-in');
});

test('a second Ask AI Send during sign-in stays disjoint from the held Send and does not send a passage added to the draft afterwards', async () => {
  showBrain('Atlas');
  const info = echoThread({ status: 'auth_required', lastSeq: 0 });
  mountThread(info, [earlierMessage]);
  await waitFor(() => expect(composer()).toBeDefined());

  act(() => {
    stageThreadDraftContent(info.threadId, { attachments: [notedPassage] });
    requestThreadDraftSend(info.threadId);
  });
  expect((await screen.findByTestId('agent-thread-send-held')).textContent).toContain(
    'Sends when Echo is ready',
  );
  act(() => {
    stageThreadDraftContent(info.threadId, { attachments: [billingPassage] });
    requestThreadDraftSend(info.threadId);
  });

  const ready: ThreadInfo = { ...info, status: 'ready' };
  await receive({ op: 'info', info: ready });
  await nextFrame('prompt', 1);
  act(() => stageThreadDraftContent(info.threadId, { attachments: [refundPassage] }));

  await receive({ op: 'threads', threads: [ready] });
  await nextFrame('prompt', 2);
  expect(framesOf('prompt').map((prompt) => prompt.attachments)).toEqual([
    [notedPassage],
    [billingPassage],
  ]);
  await receive({ op: 'threads', threads: [ready] });
  await waitFor(() => expect(readThreadDraft(info.threadId)?.attachments).toEqual([refundPassage]));
  expect(framesOf('prompt')).toHaveLength(2);
});

test('an accepted receipt does not discard an image dropped for the next message while its file read is pending', async () => {
  showBrain('Atlas');
  const info = echoThread({ status: 'ready', lastSeq: 0, promptCapabilities: { image: true } });
  mountThread(info, [earlierMessage]);
  await waitFor(() => expect(composer()).toBeDefined());

  act(() => {
    stageThreadDraftContent(info.threadId, { attachments: [notedPassage] });
    requestThreadDraftSend(info.threadId);
  });
  await nextFrame('prompt', 1);
  await typeInComposer('Follow-up with image');

  const file = makeImageFile('next.png');
  const readStarted = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const originalReadAsDataURL = FileReader.prototype.readAsDataURL;
  const readSpy = vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (
    this: FileReader,
    blob: Blob,
  ) {
    readStarted.resolve();
    void gate.promise.then(() => originalReadAsDataURL.call(this, blob));
  });
  onTestFinished(() => readSpy.mockRestore());
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(file);
  act(() => {
    threadRoot().dispatchEvent(
      new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }),
    );
  });
  await readStarted.promise;

  await receive({ op: 'threads', threads: [info] });
  await waitFor(() =>
    expect(readThreadDraft(info.threadId)?.attachments).not.toContain(notedPassage),
  );
  gate.resolve();

  await expect.element(page.getByRole('button', { name: 'Remove next.png' })).toBeVisible();
  expect(composer().textContent).toContain('Follow-up with image');
});

test('a Send from Ask AI made while the first may not have arrived does not send the first again', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  act(() => {
    stageThreadDraftContent(info.threadId, { attachments: [notedPassage] });
    requestThreadDraftSend(info.threadId);
  });
  await nextFrame('prompt', 1);
  act(() => {
    stageThreadDraftContent(info.threadId, { attachments: [billingPassage] });
    requestThreadDraftSend(info.threadId);
  });

  await dropThreadSocket();
  await waitFor(() => openThreadSocket());
  await receive({ op: 'threads', threads: [info] });

  await nextFrame('prompt', 2);
  expect(framesOf('prompt').map((prompt) => prompt.attachments)).toEqual([
    [notedPassage],
    [billingPassage],
  ]);
  await receive({ op: 'threads', threads: [info] });
  await waitFor(() => expect(readThreadDraft(info.threadId)?.attachments).toEqual([notedPassage]));
});

test('a question too long for its card stays with its passage when its Send may not have arrived, through a relaunch, until it is sent by hand', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  const question = `${'Check every word of this. '.repeat(200)}At the end say BANANA`;
  const { note: _note, ...passage } = notedPassage;
  const asked = { ...passage, note: question };
  act(() => {
    stageThreadDraftContent(info.threadId, { attachments: [asked] });
    requestThreadDraftSend(info.threadId);
  });
  await nextFrame('prompt', 1);
  await dropThreadSocket();
  await waitFor(() => openThreadSocket());
  await receive({ op: 'threads', threads: [info] });
  await waitFor(() => expect(savedText(info.threadId)).toContain('BANANA'));

  cleanup();
  renderThread(info.threadId);
  await waitFor(() => expect(readThreadDraft(info.threadId)?.attachments).toEqual([asked]));
  await userEvent.click(composer());
  await userEvent.keyboard('{Enter}');

  await nextFrame('prompt', 2);
  expect(framesOf('prompt')).toEqual(
    Array(2).fill(expect.objectContaining({ content: question, attachments: [passage] })),
  );
});

test('a draft whose passage the browser has no room for still saves its text', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await addPassageAndSave(info.threadId, notedPassage);
  await typeAndSave(info.threadId, 'Keep this text');
  refuseToStore(billingPassage);
  await addPassageAndSave(info.threadId, billingPassage);
  const place = threadDraftPlace(info.threadId, getShownBrain());
  expect(loadStoredThreadDraft(place)?.passages).toEqual([notedPassage]);

  await userEvent.keyboard('{End} too');
  window.dispatchEvent(new PageTransitionEvent('pagehide'));

  relaunch(info);
  expect(composer().textContent).toBe('Keep this text too');
  expect(readThreadDraft(info.threadId)?.attachments).toEqual([]);
});

async function addPassageAndSave(threadId: string, passage: PassageAttachment): Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () => stageThreadDraftContent(threadId, { attachments: [passage] }));
    expect(readThreadDraft(threadId)?.attachments).toContain(passage);
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }
}

function refuseToStore({ data }: Pick<PassageAttachment, 'data'>) {
  const setItem = Storage.prototype.setItem;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes(data))
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());
  return refuse;
}

function refusedValues({ mock }: ReturnType<typeof refuseToStore>) {
  return mock.calls.flatMap(([, value], call) =>
    mock.results[call]?.type === 'throw' ? [value] : [],
  );
}

test('a passage the browser has no room for, added with no typed text, leaves the passage saved before it', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await addPassageAndSave(info.threadId, notedPassage);
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))?.passages).toEqual(
    [notedPassage],
  );
  refuseToStore(billingPassage);

  await addPassageAndSave(info.threadId, billingPassage);

  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))?.passages).toEqual(
    [notedPassage],
  );
});

test('a passage the browser has no room for, added with no typed text just before the page goes away, leaves the passage saved before it', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await addPassageAndSave(info.threadId, notedPassage);
  refuseToStore(billingPassage);
  await act(async () => stageThreadDraftContent(info.threadId, { attachments: [billingPassage] }));
  expect(readThreadDraft(info.threadId)?.attachments).toContain(billingPassage);

  window.dispatchEvent(new PageTransitionEvent('pagehide'));

  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))?.passages).toEqual(
    [notedPassage],
  );
});

test('a refused replacement leaves the saved passage in the chat after reopening', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await addPassageAndSave(info.threadId, notedPassage);
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))?.passages).toEqual(
    [notedPassage],
  );
  refuseToStore(billingPassage);

  await addPassageAndSave(info.threadId, billingPassage);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(() =>
      userEvent.click(page.getByRole('button', { name: /Remove the passage from .*pricing/ })),
    );
    expect(readThreadDraft(info.threadId)?.attachments).toEqual([billingPassage]);
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  relaunch(info);
  expect(readThreadDraft(info.threadId)?.attachments).toEqual([notedPassage]);
});

test('oversized text appended to a saved instruction and passage keeps the saved instruction and passage', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await addPassageAndSave(info.threadId, notedPassage);
  await typeAndSave(info.threadId, 'Keep these instructions');
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))?.passages).toEqual(
    [notedPassage],
  );

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('way too large')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.keyboard('{End} way too large');
    expect(composer().textContent).toContain('Keep these instructions way too large');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(savedText(info.threadId)).toContain('Keep these instructions');
  expect(savedText(info.threadId)).not.toContain('way too large');
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))?.passages).toEqual(
    [notedPassage],
  );
});

test('a refused edit restores the last saved words when the chat reopens', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  const original = 'Wrote the launch note. Thank the testers.';
  await typeAndSave(info.threadId, original);
  const filler = crypto.randomUUID();
  const otherData = 'x'.repeat(5_220_000);
  localStorage.setItem(filler, otherData);
  onTestFinished(() => localStorage.removeItem(filler));
  const pasted = 'x'.repeat(30_000);
  expect(() => localStorage.setItem(filler, otherData + pasted)).toThrow(DOMException);

  const replacement = `Write the launch note. ${pasted}`;
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', replacement);
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
  act(() => {
    composer().dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }),
    );
  });
  expect(composer().textContent).toBe(replacement);
  window.dispatchEvent(new PageTransitionEvent('pagehide'));

  relaunch(info);
  expect(composer().textContent).toBe(original);
});

test('appending oversized text before pagehide in an unsent chat marks the surviving backup for adoption by the next blank chat', async () => {
  showBrain('Atlas');
  const info = echoThread({ status: 'ready', lastSeq: 0 });
  mountThread(info);
  await waitFor(() => expect(composer()).toBeDefined());
  await addPassageAndSave(info.threadId, notedPassage);
  await typeAndSave(info.threadId, 'Unsent instructions');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('oversized exit')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.keyboard('{End} oversized exit');
    expect(composer().textContent).toContain('Unsent instructions oversized exit');
    window.dispatchEvent(new PageTransitionEvent('pagehide'));
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(savedText(info.threadId)).not.toContain('oversized exit');
  const replacementId = await relaunchIntoNewChat();
  await waitFor(() => expect(composer().textContent).toContain('Unsent instructions'));
  expect(composer().textContent).not.toContain('oversized exit');
  expect(readThreadDraft(replacementId)?.attachments).toEqual([notedPassage]);
});

test('a failed unsent-exit marker write on tight quota leaves saved instructions and passage intact', async () => {
  showBrain('Atlas');
  const info = echoThread({ status: 'ready', lastSeq: 0 });
  mountThread(info);
  await waitFor(() => expect(composer()).toBeDefined());
  await addPassageAndSave(info.threadId, notedPassage);
  await typeAndSave(info.threadId, 'Keep intact on tight exit');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (
      value.includes('oversized exit') ||
      (value.includes('leftInUnsentChat') && value.includes('Keep intact on tight exit'))
    ) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.keyboard('{End} oversized exit');
    expect(composer().textContent).toContain('Keep intact on tight exit oversized exit');
    window.dispatchEvent(new PageTransitionEvent('pagehide'));
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(savedText(info.threadId)).toContain('Keep intact on tight exit');
  expect(savedText(info.threadId)).not.toContain('oversized exit');
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))?.passages).toEqual(
    [notedPassage],
  );
});

test('a draft evicted by pruning still recovers its text when a later passage save is refused', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Recover after pruning');
  const place =
    threadDraftPlace(info.threadId, getShownBrain()) ?? expect.unreachable('a brain is shown');
  const baseNow = Date.now() + 1_000;
  for (let index = 0; index < KEPT_THREAD_DRAFTS; index += 1) {
    saveStoredThreadDraft(
      { scope: place.scope, threadId: `other-chat-${index}` },
      {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: `other ${index}` }] }],
      },
      { now: baseNow + index },
    );
  }
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes(billingPassage.data)) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () =>
      stageThreadDraftContent(info.threadId, { attachments: [billingPassage] }),
    );
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(savedText(info.threadId)).toContain('Recover after pruning');
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))?.passages).toEqual(
    [],
  );
});

test('refreshed slash command details do not replace a saved passage while an oversized one is attached', async () => {
  showBrain('Atlas');
  const info = echoThread({
    status: 'ready',
    lastSeq: 0,
    availableCommands: [{ name: 'review', description: 'Old desc', input: { hint: 'Old hint' } }],
  });
  mountThread(info, [earlierMessage]);
  await waitFor(() => expect(composer()).toBeDefined());
  await act(async () =>
    stageThreadDraftContent(info.threadId, {
      doc: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'composerCommand',
                attrs: { name: 'review', description: 'Old desc', hint: 'Old hint' },
              },
              { type: 'text', text: ' check this' },
            ],
          },
        ],
      },
      attachments: [],
    }),
  );
  await addPassageAndSave(info.threadId, notedPassage);
  const writes = refuseToStore(billingPassage);
  await addPassageAndSave(info.threadId, billingPassage);

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await receive({
      op: 'info',
      info: {
        ...info,
        availableCommands: [
          { name: 'review', description: 'New desc', input: { hint: 'New hint' } },
        ],
      },
    });
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(writes).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('New desc'));
  expect(savedText(info.threadId)).toContain('check this');
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))?.passages).toEqual(
    [notedPassage],
  );
});

test('leaving an unsent chat when the edited text only fits unmarked still marks the smaller backup for blank-chat adoption', async () => {
  showBrain('Atlas');
  const info = echoThread({ status: 'ready', lastSeq: 0 });
  mountThread(info);
  await waitFor(() => expect(composer()).toBeDefined());
  await typeAndSave(info.threadId, 'Unsent backup');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('leftInUnsentChat') && value.includes('a few more words')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.keyboard('{End} a few more words');
    expect(composer().textContent).toContain('Unsent backup a few more words');
    window.dispatchEvent(new PageTransitionEvent('pagehide'));
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  await relaunchIntoNewChat();
  await waitFor(() => expect(composer().textContent).toContain('Unsent backup'));
  expect(composer().textContent).not.toContain('a few more words');
});

test('correcting literal interior spaces while an oversized passage is attached still saves the corrected text', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Find ACME  Inc');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes(billingPassage.data)) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () =>
      stageThreadDraftContent(info.threadId, { attachments: [billingPassage] }),
    );
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{Backspace}');
    expect(composer().textContent).toContain('Find ACME Inc');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(savedText(info.threadId)).toContain('Find ACME Inc');
  expect(savedText(info.threadId)).not.toContain('ACME  Inc');
});

test('undoing a chip removal after unsaved typing before an oversized append restores the mention chip in the backup', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  const place =
    threadDraftPlace(info.threadId, getShownBrain()) ?? expect.unreachable('a brain is shown');
  saveStoredThreadDraft(place, mentionDoc);
  relaunch(info);
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Remove Plan from context' })).toBeDefined(),
  );

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('oversized chip undo')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await clickWithPointer(composer());
    await userEvent.keyboard('{End} soon');
    await act(() =>
      clickWithPointer(screen.getByRole('button', { name: 'Remove Plan from context' })),
    );
    expect(screen.queryByRole('button', { name: 'Remove Plan from context' })).toBeNull();
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    expect(screen.getByRole('button', { name: 'Remove Plan from context' })).toBeDefined();
    await userEvent.keyboard('{End} oversized chip undo');
    expect(composer().textContent).toContain('oversized chip undo');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(savedText(info.threadId)).toContain('Review');
  expect(savedText(info.threadId)).toContain('notes/plan.md');
  expect(savedText(info.threadId)).not.toContain('oversized chip undo');
});

test('undoing and redoing across an autosave keeps the autosaved instruction recoverable on refusal', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Run');

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    vi.setSystemTime(Date.now() + 1_000);
    await userEvent.keyboard('{End} more');
    expect(composer().textContent).toBe('Run more');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }
  expect(savedText(info.threadId)).toContain('Run more');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('oversized redo')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    expect(composer().textContent).toBe('Run');
    await userEvent.keyboard('{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}');
    expect(composer().textContent).toBe('Run more');
    await userEvent.keyboard('{End} oversized redo');
    expect(composer().textContent).toBe('Run more oversized redo');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(savedText(info.threadId)).toContain('Run more');
  expect(savedText(info.threadId)).not.toContain('oversized redo');
});

test('the first oversized append after a Strict Mode remount keeps the restored draft intact', async () => {
  showBrain('Atlas');
  const info = echoThread({ status: 'ready', lastSeq: 0 });
  const place =
    threadDraftPlace(info.threadId, getShownBrain()) ?? expect.unreachable('a brain is shown');
  saveStoredThreadDraft(place, {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Strict mode saved' }] }],
  });
  connectThreads([info]);
  getAgentThreadClient().receiveServerFrame(
    JSON.stringify({ op: 'events', threadId: info.threadId, events: [earlierMessage] }),
  );
  renderThread(info.threadId, true, (children) => <StrictMode>{children}</StrictMode>);
  await waitFor(() => expect(composer().textContent).toBe('Strict mode saved'));

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('oversized strict')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.click(composer());
    await userEvent.keyboard('{End} oversized strict');
    expect(composer().textContent).toBe('Strict mode saved oversized strict');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(savedText(info.threadId)).toContain('Strict mode saved');
  expect(savedText(info.threadId)).not.toContain('oversized strict');
});

test('a 51st draft fits when pruning the oldest frees just enough space', () => {
  showBrain('Atlas');
  const place =
    threadDraftPlace('seed-0', getShownBrain()) ?? expect.unreachable('a brain is shown');
  const baseNow = Date.now() + 1_000;
  for (let index = 0; index < KEPT_THREAD_DRAFTS; index += 1) {
    saveStoredThreadDraft(
      { scope: place.scope, threadId: `cap-chat-${index}` },
      {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: `cap ${index}` }] }],
      },
      { now: baseNow + index },
    );
  }

  const setItem = Storage.prototype.setItem;
  const removeItem = Storage.prototype.removeItem;
  let writeSlotOpen = false;
  const trackRemoval = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (
    this: Storage,
    key: string,
  ) {
    if (key.includes('cap-chat-0')) writeSlotOpen = true;
    removeItem.call(this, key);
  });
  onTestFinished(() => trackRemoval.mockRestore());
  const tightQuota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (!writeSlotOpen) {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    writeSlotOpen = false;
    setItem.call(this, key, value);
  });
  onTestFinished(() => tightQuota.mockRestore());

  const saved = saveStoredThreadDraft(
    { scope: place.scope, threadId: 'incoming-51st' },
    {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'new 51st' }] }],
    },
    { now: baseNow + KEPT_THREAD_DRAFTS },
  );
  expect(saved).toBe(true);
  expect(loadStoredThreadDraft(threadDraftPlace('incoming-51st', getShownBrain()))?.doc).toEqual({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'new 51st' }] }],
  });
});

test('a text-only retry at capacity can use the space freed by pruning the oldest draft', async () => {
  showBrain('Atlas');
  const place =
    threadDraftPlace('cap-seed', getShownBrain()) ?? expect.unreachable('a brain is shown');
  const baseNow = Date.now() + 1_000;
  for (let index = 0; index < KEPT_THREAD_DRAFTS; index += 1) {
    saveStoredThreadDraft(
      { scope: place.scope, threadId: `retry-cap-${index}` },
      {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: `rc ${index}` }] }],
      },
      { now: baseNow + index },
    );
  }
  const info = mountSentChat();

  const setItem = Storage.prototype.setItem;
  const removeItem = Storage.prototype.removeItem;
  let slotOpen = false;
  let refusals = 0;
  const trackRemoval = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (
    this: Storage,
    key: string,
  ) {
    if (key.includes('retry-cap-0')) slotOpen = true;
    removeItem.call(this, key);
  });
  onTestFinished(() => trackRemoval.mockRestore());
  const tightQuota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes(billingPassage.data) || !slotOpen) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    slotOpen = false;
    setItem.call(this, key, value);
  });
  onTestFinished(() => tightQuota.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.click(composer());
    await userEvent.keyboard('Fitting text retry at capacity');
    await act(async () =>
      stageThreadDraftContent(info.threadId, { attachments: [billingPassage] }),
    );
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(savedText(info.threadId)).toContain('Fitting text retry at capacity');
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))?.passages).toEqual(
    [],
  );
});

test('a fitting text-only save replaces the earlier draft from another tab', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await addPassageAndSave(info.threadId, notedPassage);
  await typeAndSave(info.threadId, 'Tab one v1');
  const place =
    threadDraftPlace(info.threadId, getShownBrain()) ?? expect.unreachable('a brain is shown');
  saveStoredThreadDraft(
    place,
    {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Tab two updated' }] }],
    },
    { passages: [notedPassage] },
  );
  refuseToStore(billingPassage);

  await addPassageAndSave(info.threadId, billingPassage);

  expect(savedText(info.threadId)).toContain('Tab one v1');
  expect(loadStoredThreadDraft(place)?.passages).toEqual([]);
});

test('a refused passage save in an empty composer leaves another tab’s saved draft untouched', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  const place =
    threadDraftPlace(info.threadId, getShownBrain()) ?? expect.unreachable('a brain is shown');
  saveStoredThreadDraft(place, mentionDoc);
  expect(savedText(info.threadId)).toContain('Review');
  refuseToStore(billingPassage);

  await addPassageAndSave(info.threadId, billingPassage);

  expect(savedText(info.threadId)).toContain('Review');
});

test('a draft the browser cannot fully save warns once, and warns again after a later full save', async () => {
  render(
    <I18nProvider i18n={i18n}>
      <BaseToaster />
    </I18nProvider>,
  );
  onTestFinished(() => toast.clearAll());
  showBrain('Atlas');
  const info = mountSentChat();
  refuseToStore(billingPassage);
  const warning =
    "Couldn't save all of this chat's draft on this device. Copy anything you need to keep.";

  await addPassageAndSave(info.threadId, billingPassage);
  await expect.poll(() => shownNotices().map((notice) => notice.title)).toEqual([warning]);
  act(() => toast.clearAll());
  await typeAndSave(info.threadId, 'More notes');
  expect(shownNotices()).toEqual([]);

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(() =>
      userEvent.click(page.getByRole('button', { name: /Remove the passage from .*billing/ })),
    );
    expect(readThreadDraft(info.threadId)?.attachments).not.toContain(billingPassage);
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))?.passages).toEqual(
    [],
  );
  expect(savedText(info.threadId)).toContain('More notes');
  expect(shownNotices()).toEqual([]);
  await addPassageAndSave(info.threadId, billingPassage);

  await expect.poll(() => shownNotices().map((notice) => notice.title)).toEqual([warning]);
});

const NOT_ALL_SAVED =
  "Couldn't save all of this chat's draft on this device. Copy anything you need to keep.";

function placeOf(info: ThreadInfo) {
  return threadDraftPlace(info.threadId, getShownBrain()) ?? expect.unreachable('a brain is shown');
}

function wordsDoc(text: string): JSONContent {
  return { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
}

function attachedNames(threadId: string) {
  return readThreadDraft(threadId)?.attachments.map((part) => part.name);
}

async function whileDraftsSave(change: () => Promise<void>): Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await change();
    await act(() => vi.advanceTimersByTimeAsync(1_000));
  } finally {
    vi.useRealTimers();
  }
}

function reopen(info: ThreadInfo): void {
  resetThreadView();
  resetStagedThreadDrafts();
  mountThread(info, [earlierMessage]);
}

async function pastePicture(name: string): Promise<void> {
  const clipboardData = new DataTransfer();
  clipboardData.items.add(makeImageFile(name));
  await userEvent.click(composer());
  act(() => {
    composer().dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }),
    );
  });
  await expect.element(page.getByRole('button', { name: `Remove ${name}` })).toBeVisible();
}

test('a reopened question sends its pasted images and quoted passage in order, once', async () => {
  showBrain('Atlas');
  const info = echoThread({ lastSeq: 0, promptCapabilities: { image: true } });
  mountThread(info, [earlierMessage]);
  await pastePicture('early.png');
  await act(async () => stageThreadDraftContent(info.threadId, { attachments: [notedPassage] }));
  await pastePicture('late.png');
  await typeInComposer('Compare the departures');
  const parts = readThreadDraft(info.threadId)?.attachments;
  window.dispatchEvent(new PageTransitionEvent('pagehide'));

  resetThreadView();
  resetStagedThreadDrafts();
  mountThread(info, [earlierMessage]);
  expect(composer()).toHaveTextContent('Compare the departures');
  expect(readThreadDraft(info.threadId)?.attachments).toEqual(parts);

  await userEvent.click(screen.getByTestId('agent-thread-send'));
  const reqId = await nextFrame('prompt', 1);
  expect(framesOf('prompt')[0]?.attachments).toEqual(parts);
  await receive({ op: 'message_accepted', reqId });
  relaunch(info);
  expect(readThreadDraft(info.threadId)?.attachments).toEqual([]);
});

test('a picture alone follows an unsent chat and stays gone after removal', async () => {
  showBrain('Atlas');
  const info = echoThread({ promptCapabilities: { image: true } });
  mountThread(info);
  await pastePicture('map.png');
  window.dispatchEvent(new PageTransitionEvent('pagehide'));

  const preview = await relaunchIntoNewChat({ acpPreview: true });
  expect(attachedNames(preview)).toEqual([]);
  const next = await relaunchIntoNewChat();
  await userEvent.click(screen.getByRole('button', { name: 'Remove map.png' }));
  cleanup();
  expect(savedPictures(next)).toEqual([]);
  expect(savedPictures(info.threadId)).toEqual([]);
});

test('a picture reopened in its own chat, which is then closed on purpose, is not offered to the next new chat', async () => {
  showBrain('Atlas');
  const info = echoThread({ promptCapabilities: { image: true } });
  mountThread(info);
  await pastePicture('map.png');
  window.dispatchEvent(new PageTransitionEvent('pagehide'));
  resetThreadView();
  resetStagedThreadDrafts();
  mountThread(info);
  expect(attachedNames(info.threadId)).toEqual(['map.png']);

  const next = await relaunchIntoNewChat();

  await waitFor(() => expect(readThreadDraft(next)).not.toBeNull());
  expect(attachedNames(next)).toEqual([]);
});

test('a full device warns about a pasted picture and keeps the question and quote', async () => {
  showBrain('Atlas');
  const info = echoThread({ lastSeq: 0, promptCapabilities: { image: true } });
  mountThread(info, [earlierMessage]);
  await addPassageAndSave(info.threadId, notedPassage);
  renderWithI18n(<BaseToaster />);
  refuseToStore({ data: 'chart.png' });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await pastePicture('chart.png');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }
  await expect
    .poll(() => shownNotices().map((notice) => notice.title))
    .toEqual([
      "Couldn't save all of this chat's draft on this device. Copy anything you need to keep.",
    ]);
  await typeAndSave(info.threadId, 'Read the chart');
  relaunch(info);
  expect(composer()).toHaveTextContent('Read the chart');
  expect(readThreadDraft(info.threadId)?.attachments).toEqual([notedPassage]);
});

test('reopening a saved question with its picture says nothing about saving', async () => {
  showBrain('Atlas');
  const info = echoThread({ lastSeq: 0, promptCapabilities: { image: true } });
  mountThread(info, [earlierMessage]);
  await typeInComposer('Read the chart');
  await pastePicture('chart.png');
  resetThreadView();
  resetStagedThreadDrafts();
  renderWithI18n(<BaseToaster />);

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    mountThread(info, [earlierMessage]);
    expect(composer()).toHaveTextContent('Read the chart');
    expect(readThreadDraft(info.threadId)?.attachments.map((part) => part.name)).toEqual([
      'chart.png',
    ]);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
  } finally {
    vi.useRealTimers();
  }

  expect(savedPictures(info.threadId)).toEqual(['chart.png']);
  expect(await noticeTitlesUntilNow()).toEqual([]);
});

test('reopening a draft that is only a picture leaves the question another tab saves meanwhile', async () => {
  showBrain('Atlas');
  const info = echoThread({ lastSeq: 0, promptCapabilities: { image: true } });
  mountThread(info, [earlierMessage]);
  await pastePicture('map.png');
  resetThreadView();
  resetStagedThreadDrafts();
  expect(savedPictures(info.threadId)).toEqual(['map.png']);

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    mountThread(info, [earlierMessage]);
    expect(readThreadDraft(info.threadId)?.attachments.map((part) => part.name)).toEqual([
      'map.png',
    ]);
    saveStoredThreadDraft(
      threadDraftPlace(info.threadId, getShownBrain()) ?? expect.unreachable('a brain is shown'),
      mentionDoc,
    );
    await act(() => vi.advanceTimersByTimeAsync(1_000));
  } finally {
    vi.useRealTimers();
  }

  expect(savedText(info.threadId)).toContain('Review');
});

test('a picture added while sending survives the receipt and a reload', async () => {
  showBrain('Atlas');
  const info = echoThread({ lastSeq: 0, promptCapabilities: { image: true } });
  mountThread(info, [earlierMessage]);
  await typeInComposer('Send the first picture');
  await pastePicture('first.png');
  await userEvent.click(screen.getByTestId('agent-thread-send'));
  const reqId = await nextFrame('prompt', 1);
  await pastePicture('second.png');
  await receive({ op: 'message_accepted', reqId });
  await waitFor(() => expect(composer().textContent).toBe(''));
  relaunch(info);
  expect(readThreadDraft(info.threadId)?.attachments.map((part) => part.name)).toEqual([
    'second.png',
  ]);
});

test('a replacement keeps the only copy of a pasted image after an interrupted chat reopens', async () => {
  showBrain('Atlas');
  const info = echoThread({ promptCapabilities: { image: true } });
  mountThread(info);
  await pastePicture('outline.png');
  const reqId = await retireIntoReplacement('ws://replacement.test/thread');
  const fresh = echoThread({ promptCapabilities: { image: true } });
  await receive({ op: 'created', reqId, info: fresh });
  renderThread(fresh.threadId);
  await typeInComposer('Fill in the details');
  cleanup();
  expect(savedText(fresh.threadId)).toContain('Fill in the details');
  expect(savedPictures(fresh.threadId)).toEqual(['outline.png']);
  expect(savedPictures(info.threadId)).toEqual([]);
});

test('a replacement without room for the picture shows it, says that it is not saved, and repeats nothing', async () => {
  showBrain('Atlas');
  const info = echoThread({ promptCapabilities: { image: true } });
  mountThread(info);
  await addPassageAndSave(info.threadId, notedPassage);
  await pastePicture('outline.png');
  await typeInComposer('Fill in the details');
  window.dispatchEvent(new PageTransitionEvent('pagehide'));
  renderWithI18n(<BaseToaster />);
  refuseToStore({ data: 'outline.png' });

  const reqId = await retireIntoReplacement('ws://replacement.test/thread');
  const fresh = echoThread({ promptCapabilities: { image: true } });
  await receive({ op: 'created', reqId, info: fresh });
  await whileDraftsSave(async () => renderThread(fresh.threadId));

  expect(composer()).toHaveTextContent('Fill in the details');
  expect(attachedNames(fresh.threadId)).toEqual([notedPassage.name, 'outline.png']);
  await expect.poll(() => shownNotices().map((notice) => notice.title)).toEqual([NOT_ALL_SAVED]);
});

test('a picture pasted beside older words leaves the newer words that another window saved', async () => {
  showBrain('Atlas');
  const info = echoThread({ lastSeq: 0, promptCapabilities: { image: true } });
  mountThread(info, [earlierMessage]);
  await typeAndSave(info.threadId, 'Original words');
  saveStoredThreadDraft(placeOf(info), wordsDoc('Original words plus newer details'));

  await whileDraftsSave(() => pastePicture('map.png'));
  reopen(info);

  expect(composer()).toHaveTextContent('Original words plus newer details');
  expect(attachedNames(info.threadId)).toEqual(['map.png']);
});

test('a picture pasted for a follow-up does not bring back the words another window has sent', async () => {
  showBrain('Atlas');
  const info = echoThread({ lastSeq: 0, promptCapabilities: { image: true } });
  mountThread(info, [earlierMessage]);
  await typeAndSave(info.threadId, 'Already answered?');
  forgetStoredThreadDraft(placeOf(info));

  await whileDraftsSave(() => pastePicture('follow-up.png'));
  reopen(info);

  expect(composer().textContent).toBe('');
  expect(attachedNames(info.threadId)).toEqual(['follow-up.png']);
});

function savePictureInAnotherWindow(info: ThreadInfo, name: string): void {
  const picture = { kind: 'image', mimeType: 'image/png', data: 'AAAA', name } as const;
  saveDraftFiles(placeOf(info), draftFilesOf([picture]));
}

function removePicture(name: string): void {
  act(() => screen.getByRole('button', { name: `Remove ${name}` }).click());
}

test('a picture removed after its brain was left and opened again stays gone', async () => {
  const atlas = openAtlas();
  const info = echoThread({ lastSeq: 0, promptCapabilities: { image: true } });
  mountThread(info, [earlierMessage]);
  await whileDraftsSave(() => pastePicture('map.png'));
  act(() => enterBrain(atlas));

  removePicture('map.png');
  cleanup();

  expect(savedPictures(info.threadId)).toEqual([]);
});

test('a picture removed as soon as a replacement chat shows it stays gone', async () => {
  showBrain('Atlas');
  const info = echoThread({ promptCapabilities: { image: true } });
  mountThread(info);
  await pastePicture('outline.png');
  const reqId = await retireIntoReplacement('ws://replacement.test/thread');
  const fresh = echoThread({ promptCapabilities: { image: true } });
  await receive({ op: 'created', reqId, info: fresh });
  renderThread(fresh.threadId);
  expect(savedPictures(fresh.threadId)).toEqual(['outline.png']);

  removePicture('outline.png');
  cleanup();

  expect(savedPictures(fresh.threadId)).toEqual([]);
});

test('a window that sent its picture leaves the one another window pastes afterwards', async () => {
  showBrain('Atlas');
  const info = echoThread({ lastSeq: 0, promptCapabilities: { image: true } });
  mountThread(info, [earlierMessage]);
  await typeInComposer('Which train');
  await whileDraftsSave(() => pastePicture('timetable.png'));
  await userEvent.click(screen.getByTestId('agent-thread-send'));
  const reqId = await nextFrame('prompt', 1);
  await receive({ op: 'message_accepted', reqId });
  await waitFor(() => expect(attachedNames(info.threadId)).toEqual([]));

  savePictureInAnotherWindow(info, 'follow-up.png');
  cleanup();

  expect(savedPictures(info.threadId)).toEqual(['follow-up.png']);
});

test('closing a window whose pictures have not changed leaves the ones another window saved', async () => {
  showBrain('Atlas');
  const info = echoThread({ lastSeq: 0, promptCapabilities: { image: true } });
  mountThread(info, [earlierMessage]);
  await whileDraftsSave(() => pastePicture('map.png'));
  savePictureInAnotherWindow(info, 'newer.png');

  window.dispatchEvent(new PageTransitionEvent('pagehide'));
  cleanup();

  expect(savedPictures(info.threadId)).toEqual(['newer.png']);
});

test('a picture the device has no room for never leaves one that was taken out in its place', async () => {
  showBrain('Atlas');
  const info = echoThread({ lastSeq: 0, promptCapabilities: { image: true } });
  mountThread(info, [earlierMessage]);
  await whileDraftsSave(() => pastePicture('old.png'));
  refuseToStore({ data: 'next.png' });

  await whileDraftsSave(() => pastePicture('next.png'));
  expect(savedPictures(info.threadId)).toEqual(['old.png']);
  removePicture('old.png');
  cleanup();

  expect(savedPictures(info.threadId)).toEqual([]);
});

test('a picture pasted beside one the device has no room for is saved', async () => {
  showBrain('Atlas');
  const info = echoThread({ lastSeq: 0, promptCapabilities: { image: true } });
  mountThread(info, [earlierMessage]);
  refuseToStore({ data: 'large.png' });

  await whileDraftsSave(() => pastePicture('large.png'));
  await whileDraftsSave(() => pastePicture('small.png'));

  expect(savedPictures(info.threadId)).toEqual(['small.png']);
});

test('a device that can save neither the question nor its picture says so once', async () => {
  showBrain('Atlas');
  const info = echoThread({ lastSeq: 0, promptCapabilities: { image: true } });
  mountThread(info, [earlierMessage]);
  renderWithI18n(<BaseToaster />);
  refuseToStore({ data: '' });

  await whileDraftsSave(async () => {
    await pastePicture('map.png');
    await userEvent.keyboard('Which train');
  });

  expect(await noticeTitlesUntilNow()).toEqual([NOT_ALL_SAVED]);
});

test('words that take the room of the picture beside them say that not all is saved', async () => {
  showBrain('Atlas');
  const info = echoThread({ lastSeq: 0, promptCapabilities: { image: true } });
  mountThread(info, [earlierMessage]);
  await whileDraftsSave(() => pastePicture('map.png'));
  renderWithI18n(<BaseToaster />);
  const setItem = Storage.prototype.setItem;
  const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (
      value.includes('Which train') &&
      Object.values(this).some((held) => held.includes('map.png'))
    )
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    setItem.call(this, key, value);
  });
  onTestFinished(() => full.mockRestore());

  await typeAndSave(info.threadId, 'Which train');

  await expect.poll(() => shownNotices().map((notice) => notice.title)).toEqual([NOT_ALL_SAVED]);
  expect(attachedNames(info.threadId)).toEqual(['map.png']);
});

test('attaching an image in an empty chat leaves the draft another tab saved for that chat', async () => {
  showBrain('Atlas');
  const info = echoThread({ status: 'ready', lastSeq: 0, promptCapabilities: { image: true } });
  mountThread(info, [earlierMessage]);
  await waitFor(() => expect(composer()).toBeDefined());
  const place =
    threadDraftPlace(info.threadId, getShownBrain()) ?? expect.unreachable('a brain is shown');
  saveStoredThreadDraft(place, mentionDoc);
  expect(savedText(info.threadId)).toContain('Review');

  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(makeImageFile('A.png'));
  act(() => {
    threadRoot().dispatchEvent(
      new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }),
    );
  });
  await expect.element(page.getByRole('button', { name: 'Remove A.png' })).toBeVisible();
  cleanup();

  expect(savedText(info.threadId)).toContain('Review');
});

test('a chat left with its brain while it reopens keeps its passage note for the next new chat', async () => {
  const atlas = openAtlas();
  const info = echoThread({});
  mountThread(info);
  await typeAndSave(info.threadId, 'Keep in Atlas');
  await act(async () => stageThreadDraftContent(info.threadId, { attachments: [notedPassage] }));
  const address = 'ws://replacement.test/thread';
  await retireIntoReplacement(address);

  await leaveAtlasAndReturn(atlas, address, []);
  const blank = await relaunchIntoNewChat();

  await waitFor(() => expect(composer().textContent).toContain('Keep in Atlas'));
  await waitFor(() => expect(readThreadDraft(blank)?.attachments).toEqual([notedPassage]));
  expect(framesOf('prompt')).toHaveLength(0);
});

test('a reopened chat keeps its draft and passage note across later brain switches', async () => {
  const atlas = openAtlas();
  const info = echoThread({});
  mountThread(info);
  await typeAndSave(info.threadId, 'Keep in Atlas');
  await act(async () => stageThreadDraftContent(info.threadId, { attachments: [notedPassage] }));
  const address = 'ws://replacement.test/thread';
  const reqId = await retireIntoReplacement(address);
  const fresh = echoThread({});
  await receive({ op: 'created', reqId, info: fresh });
  renderThread(fresh.threadId);
  await waitFor(() => expect(readThreadDraft(fresh.threadId)?.attachments).toEqual([notedPassage]));

  for (const visit of ['first', 'second']) {
    await leaveAtlasAndReturn(atlas, address, [fresh]);
    renderThread(fresh.threadId);
    await waitFor(() => expect(composer().textContent, visit).toContain('Keep in Atlas'));
    await waitFor(() =>
      expect(readThreadDraft(fresh.threadId)?.attachments, visit).toEqual([notedPassage]),
    );
  }
  expect(framesOf('prompt')).toHaveLength(0);
});

test('a passage note with no typed text stays with its chat across brain switches', async () => {
  const atlas = openAtlas();
  const info = echoThread({});
  mountThread(info);
  const address = getAgentThreadClient().getThreadScope() ?? expect.unreachable('connected');
  await act(async () => stageThreadDraftContent(info.threadId, { attachments: [notedPassage] }));
  await waitFor(() => expect(readThreadDraft(info.threadId)?.attachments).toEqual([notedPassage]));

  for (const visit of ['first', 'second']) {
    await leaveAtlasAndReturn(atlas, address, [info]);
    renderThread(info.threadId);
    await waitFor(() =>
      expect(readThreadDraft(info.threadId)?.attachments, visit).toEqual([notedPassage]),
    );
  }
});

test('a passage note removed from a chat does not come back after a relaunch', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Keep this text');
  await act(async () => stageThreadDraftContent(info.threadId, { attachments: [notedPassage] }));
  await waitFor(() => expect(readThreadDraft(info.threadId)?.attachments).toEqual([notedPassage]));
  await userEvent.click(screen.getByRole('button', { name: 'Remove the passage from pricing' }));
  await waitFor(() => expect(readThreadDraft(info.threadId)?.attachments).toEqual([]));

  relaunch(info);

  await waitFor(() => expect(composer().textContent).toContain('Keep this text'));
  expect(readThreadDraft(info.threadId)?.attachments).toEqual([]);
  expect(screen.queryByRole('button', { name: 'Go to the passage in pricing' })).toBeNull();
});

test('a new chat closed on purpose as it starts does not leave its handed-over draft to the next new chat', async () => {
  openAtlas();
  connectThreads([]);
  const client = getAgentThreadClient();
  const started = launchAgentThread({
    agent: { source: 'custom', id: 'echo' },
    stageDraft: { doc: mentionDoc, attachments: [notedPassage] },
    onCreated: (created) => client.closeThread(created.threadId),
  });
  const reqId = await nextFrame('create', 1);
  await receive({ op: 'created', reqId, info: echoThread({ status: 'spawning' }) });
  expect(await started).toBe('started');

  const blank = await relaunchIntoNewChat();

  await waitFor(() => expect(readThreadDraft(blank)).not.toBeNull());
  expect(composer().textContent).not.toContain('Review');
  expect(readThreadDraft(blank)?.attachments).toEqual([]);
});

test('a passage handed to a new chat and removed there is not offered to the next new chat after that chat closes', async () => {
  const atlas = openAtlas();
  connectThreads([]);
  const started = launchAgentThread({
    agent: { source: 'custom', id: 'echo' },
    stageDraft: { attachments: [notedPassage] },
  });
  const reqId = await nextFrame('create', 1);
  const fresh = echoThread({ status: 'spawning' });
  await receive({ op: 'created', reqId, info: fresh });
  expect(await started).toBe('started');
  renderThread(fresh.threadId);
  await waitFor(() => expect(readThreadDraft(fresh.threadId)?.attachments).toEqual([notedPassage]));
  await userEvent.click(screen.getByRole('button', { name: 'Remove the passage from pricing' }));
  await waitFor(() => expect(readThreadDraft(fresh.threadId)?.attachments).toEqual([]));
  cleanup();
  expect(getShownBrain()).toBe(atlas);

  const blank = await relaunchIntoNewChat();
  expect(readThreadDraft(blank)?.attachments).toEqual([]);
  expect(screen.queryByRole('button', { name: 'Go to the passage in pricing' })).toBeNull();
});

test('a chat deleted just before leaving its brain loses its saved draft once the brain lists it as gone', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'throwaway idea');
  resetThreadView();
  const archived: ThreadInfo = { ...info, archived: true, status: 'exited' };
  connectThreads([archived]);
  const client = getAgentThreadClient();
  expect(client.deleteThread(info.threadId)).toBe(true);
  const address = client.getThreadScope() ?? expect.unreachable('the client is connected');
  act(() => client.keepWhileUnfinished());
  expect(client.getThreadScope()).toBeNull();
  act(() => client.showAt(address));
  await receive({ op: 'threads', threads: [archived] });
  expect(savedText(info.threadId)).toContain('throwaway idea');
  await receive({ op: 'threads', threads: [] });
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
});

test('sending the message clears the saved draft', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'ship it');

  await userEvent.click(screen.getByTestId('agent-thread-send'));
  const reqId = await nextFrame('prompt', 1);
  await receive({ op: 'message_accepted', reqId });
  await waitFor(() => expect(composer().textContent).not.toContain('ship it'));

  relaunch(info);

  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
  expect(composer().textContent).not.toContain('ship it');
});

test('a sent message does not come back when a passage added during the send is too large to save', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'ship it');
  refuseToStore(billingPassage);

  await userEvent.click(screen.getByTestId('agent-thread-send'));
  const reqId = await nextFrame('prompt', 1);
  await addPassageAndSave(info.threadId, billingPassage);
  expect(savedText(info.threadId)).toContain('ship it');
  await receive({ op: 'message_accepted', reqId });
  await waitFor(() => expect(composer().textContent).not.toContain('ship it'));
  expect(readThreadDraft(info.threadId)?.attachments).toEqual([billingPassage]);

  relaunch(info);

  expect(composer().textContent).not.toContain('ship it');
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
});

test('deleting the chat removes its saved draft', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'throwaway idea');
  resetThreadView();

  const archived: ThreadInfo = { ...info, archived: true, status: 'exited' };
  connectThreads([archived]);
  renderWithI18n(
    <ThreadHistorySearchProvider scope="draft-delete-fixture">
      <ThreadHistoryPanel
        sections={[{ brain: null, name: null, chats: [archived] }]}
        listStatus="loaded"
        openThreadIds={new Set()}
        activeThreadId={null}
        onSelectChat={() => {}}
        mode="docked"
        panelId="draft-delete-history"
        onDismiss={() => {}}
      />
    </ThreadHistorySearchProvider>,
  );
  screen.getByTestId(`agent-thread-history-delete-${info.threadId}`).focus();
  await userEvent.keyboard('{Enter}');
  await userEvent.click(page.getByRole('button', { name: 'Delete', exact: true }));
  await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument();
  expect(framesOf('delete')).toEqual([{ op: 'delete', threadId: info.threadId }]);
  expect(savedText(info.threadId)).toContain('throwaway idea');
  await receive({ op: 'threads', threads: [] });
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();

  relaunch(info);

  expect(composer().textContent).not.toContain('throwaway idea');
});

test('a chat opened from history after a relaunch leaves the held message for the next new chat', async () => {
  showBrain('Atlas');
  await leaveHeldMessageInStartingChat('first prompt');
  const reopened = echoThread({ status: 'ready', lastSeq: 0 });

  relaunch(reopened);
  expect(composer().textContent).not.toContain('first prompt');
  await relaunchIntoNewChat();

  await waitFor(() => expect(composer().textContent).toContain('first prompt'));
});

test.each([
  ['a prompt', { prompt: 'summarize this page' }],
  ['a staged draft', { stageDraft: 'tighten this passage' }],
  ['an ACP v2 preview', { acpPreview: true }],
] as const)(
  'a new chat started with %s leaves the held message for the next empty new chat',
  async (_, launch) => {
    showBrain('Atlas');
    await leaveHeldMessageInStartingChat('first prompt');

    await relaunchIntoNewChat(launch);
    expect(composer().textContent).not.toContain('first prompt');
    await relaunchIntoNewChat();

    await waitFor(() => expect(composer().textContent).toContain('first prompt'));
  },
);

test('a new chat opened after a reload leaves the held message with its chat when that chat is still there', async () => {
  showBrain('Atlas');
  const starting = await leaveHeldMessageInStartingChat('first prompt');

  await relaunchIntoNewChat({}, [starting]);

  expect(composer().textContent).not.toContain('first prompt');
  expect(
    JSON.stringify(loadStoredThreadDraft(threadDraftPlace(starting.threadId, getShownBrain()))),
  ).toContain('first prompt');
});

test('a new chat already on screen when its launch ends gets the held message while its input is empty', async () => {
  showBrain('Atlas');
  await leaveHeldMessageInStartingChat('first prompt');

  await launchIntoNewChatShownBeforeLaunchEnds(() => {});

  await waitFor(() => expect(composer().textContent).toContain('first prompt'));
});

test('a new chat already on screen keeps what was typed there and leaves the held message for the next empty new chat', async () => {
  showBrain('Atlas');
  await leaveHeldMessageInStartingChat('first prompt');

  await launchIntoNewChatShownBeforeLaunchEnds((threadId) =>
    stageThreadDraft(threadId, 'my own question'),
  );
  await waitFor(() => expect(composer().textContent).toContain('my own question'));
  expect(composer().textContent).not.toContain('first prompt');
  await relaunchIntoNewChat();

  await waitFor(() => expect(composer().textContent).toContain('first prompt'));
});

test('a draft in a new chat closed on purpose right after typing does not come back in the next new chat', async () => {
  showBrain('Atlas');
  const closed = echoThread({ status: 'ready' });
  mountThread(closed);
  useControlledTime();
  await userEvent.click(composer());
  await userEvent.keyboard('changed my mind');
  expect(composer().textContent).toContain('changed my mind');
  expect(savedText(closed.threadId)).not.toContain('changed my mind');

  await relaunchIntoNewChat();

  expect(composer().textContent).not.toContain('changed my mind');
  expect(savedText(closed.threadId)).toContain('changed my mind');
});

test('a draft in a new chat closed on purpose does not come back in the next new chat', async () => {
  showBrain('Atlas');
  const closed = echoThread({ status: 'ready' });
  mountThread(closed);
  await typeAndSave(closed.threadId, 'never mind');

  await relaunchIntoNewChat();

  expect(composer().textContent).not.toContain('never mind');
});

const openPageChip = page.getByTestId('agent-thread-open-file');

async function openPageBeside(info: ThreadInfo, path: string): Promise<void> {
  setPageListCache({
    pages: new Set([path]),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    pageExtensions: new Map([[path, '.md']]),
  });
  onTestFinished(() => __resetPageListCacheForTests());
  await showBeside(info, { kind: 'doc', target: path, documentPath: path });
}

async function showBeside(
  info: ThreadInfo,
  target: ResolvedNavigationTarget | null,
): Promise<void> {
  editor.activeTarget = target;
  await receive({
    op: 'threads',
    threads: [{ ...info, title: `Beside ${target?.target ?? 'no page'}` }],
    attachmentCapabilities: { pathOnly: true, sendAcknowledgements: true, projectFiles: true },
  });
}

function reloadApp(info: ThreadInfo): ThreadInfo {
  resetThreadView();
  resetStagedThreadDrafts();
  editor.activeTarget = null;
  mountThread(info);
  return info;
}

async function takeOverInNewChat(): Promise<ThreadInfo> {
  window.dispatchEvent(new PageTransitionEvent('pagehide'));
  editor.activeTarget = null;
  return echoThread({ threadId: await relaunchIntoNewChat() });
}

async function takeOverInNewChatOnScreen(): Promise<ThreadInfo> {
  window.dispatchEvent(new PageTransitionEvent('pagehide'));
  editor.activeTarget = null;
  const shown = Promise.withResolvers<string>();
  await launchIntoNewChatShownBeforeLaunchEnds(shown.resolve);
  await waitFor(() => expect(composer().textContent).toContain('Without the plan'));
  return echoThread({ threadId: await shown.promise });
}

async function showNewChatOnceCreated(): Promise<ThreadInfo> {
  const fresh = echoThread({});
  await receive({ op: 'created', reqId: await nextFrame('create', 1), info: fresh });
  cleanup();
  renderThread(fresh.threadId);
  return fresh;
}

async function sendFirstMessageInNewChat(info: ThreadInfo): Promise<ThreadInfo> {
  await act(async () => holdFirstMessage(info.threadId, { content: 'Summarize the notes' }));
  await receive({
    op: 'event',
    threadId: info.threadId,
    seq: 0,
    event: { kind: 'status', status: 'exited', detail: 'agent exited (1)', ts: 2 },
  });
  await page.getByRole('button', { name: 'Send in new chat' }).click();
  return showNewChatOnceCreated();
}

async function startNewChatAfterResumeFails(info: ThreadInfo): Promise<ThreadInfo> {
  await receive({
    op: 'info',
    info: { ...info, status: 'exited', archived: true, resumable: true },
  });
  await page.getByTestId('agent-thread-send').click();
  await receive({
    op: 'error',
    code: 'capacity',
    message: 'maximum of 8 concurrent agent threads',
    reqId: await nextFrame('resume', 1),
    threadId: info.threadId,
  });
  await page.getByTestId('agent-thread-resume-fallback-new').click();
  return showNewChatOnceCreated();
}

test.for([
  {
    when: 'after the app reloads',
    typed: 'Without the plan',
    comeBack: async (info: ThreadInfo) => reloadApp(info),
  },
  {
    when: 'after the app reloads with nothing typed',
    typed: '',
    comeBack: async (info: ThreadInfo) => reloadApp(info),
  },
  {
    when: 'in the new chat that takes over the draft',
    typed: 'Without the plan',
    comeBack: takeOverInNewChat,
  },
  {
    when: 'in the new chat already on screen when it takes over the draft',
    typed: 'Without the plan',
    comeBack: takeOverInNewChatOnScreen,
  },
  {
    when: 'in the new chat started when this one cannot resume',
    typed: 'Without the plan',
    comeBack: startNewChatAfterResumeFails,
  },
  {
    when: 'in the new chat its unsent first message goes to',
    typed: '',
    comeBack: sendFirstMessageInNewChat,
  },
])(
  'a page taken out of a chat stays out $when, until another page opens',
  async ({ typed, comeBack }) => {
    showBrain('Atlas');
    const info = echoThread({});
    mountThread(info);
    await openPageBeside(info, 'notes/plan.md');
    if (typed !== '') await typeInComposer(typed);
    await page.getByRole('button', { name: "Don't send plan" }).click();
    await expect.element(openPageChip).not.toBeInTheDocument();

    const shown = await comeBack(info);
    await openPageBeside(shown, 'notes/plan.md');
    await expect.element(composer()).toBeVisible();
    expect(openPageChip.elements()).toHaveLength(0);

    await openPageBeside(shown, 'notes/other.md');
    await expect.element(openPageChip).toMatchTextContent('other');

    cleanup();
    editor.activeTarget = null;
    renderThread(shown.threadId);
    await openPageBeside(shown, 'notes/plan.md');
    await expect.element(openPageChip).toMatchTextContent('plan');
  },
);

test('a page taken out of a chat that ended stays out when its new chat takes over the draft of another chat', async () => {
  showBrain('Atlas');
  const left = await leaveHeldMessageInStartingChat('first prompt');
  await openPageBeside(left, 'notes/other.md');
  await page.getByRole('button', { name: "Don't send other" }).click();
  await expect.element(openPageChip).not.toBeInTheDocument();
  resetThreadView();
  resetStagedThreadDrafts();
  const ended = echoThread({ status: 'exited' });
  mountThread(ended);
  await openPageBeside(ended, 'notes/plan.md');
  await page.getByRole('button', { name: "Don't send plan" }).click();
  await expect.element(openPageChip).not.toBeInTheDocument();

  await page.getByRole('button', { name: 'New chat with Echo' }).click();
  const fresh = await showNewChatOnceCreated();
  await openPageBeside(fresh, 'notes/plan.md');

  await waitFor(() => expect(composer().textContent).toContain('first prompt'));
  expect(openPageChip.elements()).toHaveLength(0);
});

test('a page taken out of a chat stays out when the chat sees no page for a while, as when the window goes to another brain and back', async () => {
  showBrain('Atlas');
  const info = echoThread({});
  mountThread(info);
  await openPageBeside(info, 'notes/plan.md');
  await page.getByRole('button', { name: "Don't send plan" }).click();
  await expect.element(openPageChip).not.toBeInTheDocument();

  await showBeside(info, null);
  await openPageBeside(info, 'notes/plan.md');
  await expect.element(composer()).toBeVisible();
  expect(openPageChip.elements()).toHaveLength(0);

  await openPageBeside(info, 'notes/other.md');
  await expect.element(openPageChip).toMatchTextContent('other');
});

test('a page taken out of a chat stays out after a reload when another tab showed the chat beside another page', async () => {
  showBrain('Atlas');
  const info = echoThread({});
  mountThread(info);
  await openPageBeside(info, 'notes/plan.md');
  await page.getByRole('button', { name: "Don't send plan" }).click();
  await expect.element(openPageChip).not.toBeInTheDocument();

  const otherTab = reloadApp(info);
  await openPageBeside(otherTab, 'notes/other.md');
  await expect.element(openPageChip).toMatchTextContent('other');

  const reloaded = reloadApp(info);
  await openPageBeside(reloaded, 'notes/plan.md');
  await expect.element(composer()).toBeVisible();
  expect(openPageChip.elements()).toHaveLength(0);
});

test('a message waiting for its agent leaves without the page taken out before Send, whatever opens meanwhile', async () => {
  showBrain('Atlas');
  const info = echoThread({ status: 'spawning' });
  mountThread(info);
  await openPageBeside(info, 'notes/plan.md');
  await typeInComposer('Without the plan');
  await page.getByRole('button', { name: "Don't send plan" }).click();
  await page.getByTestId('agent-thread-send').click();
  await expect.element(page.getByTestId('agent-thread-send-held')).toBeVisible();

  await openPageBeside(info, 'notes/other.md');
  await expect.element(openPageChip).toMatchTextContent('other');
  await openPageBeside(info, 'notes/plan.md');
  await receive({ op: 'info', info: { ...info, status: 'ready' } });

  await nextFrame('prompt', 1);
  expect(framesOf('prompt')[0]?.attachments ?? []).toEqual([]);
});

const UNDO = '{ControlOrMeta>}z{/ControlOrMeta}';
const NO_WORDS = { type: 'doc', content: [{ type: 'paragraph' }] };

test('Undo after the first keystroke keeps the restored question', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Details');
  resetThreadView();
  vi.useFakeTimers({ toFake: ['Date'] });
  mountThread(info, [earlierMessage]);
  await userEvent.click(composer());
  await userEvent.keyboard('{End}?');
  expect(composer().textContent).toBe('Details?');
  await userEvent.keyboard(UNDO);
  expect(composer().textContent).toBe('Details');
});

test.for(['before', 'after'] as const)(
  'a follow-up saved %s acceptance is what the reopened chat holds',
  async (when) => {
    showBrain('Atlas');
    const info = mountSentChat();
    await typeAndSave(info.threadId, 'Earlier');
    const reqId = await sendAwaitingReceipt('prompt', () => userEvent.keyboard('{Enter}'));
    const accept = () => receive({ op: 'message_accepted', reqId });
    await whileDraftsSave(async () => {
      await userEvent.keyboard('Later');
      if (when === 'after') await accept();
    });
    if (when === 'before') await whileDraftsSave(accept);
    expect(loadStoredThreadDraft(placeOf(info))?.doc).toEqual(wordsDoc('Later'));
    reopen(info);
    expect(composer().textContent).toBe('Later');
  },
);

test.for(['before the message is accepted', 'before the follow-up alone is saved'] as const)(
  "another window's question saved %s stays saved until somebody types here",
  async (when) => {
    showBrain('Atlas');
    const info = mountSentChat();
    await typeAndSave(info.threadId, 'Earlier');
    const reqId = await sendAwaitingReceipt('prompt', () => userEvent.keyboard('{Enter}'));
    await whileDraftsSave(() => userEvent.keyboard('Later'));
    expect(loadStoredThreadDraft(placeOf(info))?.doc).toEqual(wordsDoc('EarlierLater'));
    const saveInOtherWindow = () =>
      saveStoredThreadDraft(placeOf(info), wordsDoc('Another question'));
    if (when === 'before the message is accepted') saveInOtherWindow();
    await whileDraftsSave(async () => {
      await receive({ op: 'message_accepted', reqId });
      expect(composer().textContent).toBe('Later');
      if (when === 'before the follow-up alone is saved') saveInOtherWindow();
    });
    expect(loadStoredThreadDraft(placeOf(info))?.doc).toEqual(wordsDoc('Another question'));
    await whileDraftsSave(() => userEvent.keyboard('!'));
    expect(loadStoredThreadDraft(placeOf(info))?.doc).toEqual(wordsDoc('Later!'));
  },
);

test.for(['before', 'right after'] as const)(
  "another window's question saved %s a message is accepted outlives closing the chat",
  async (when) => {
    showBrain('Atlas');
    const info = mountSentChat();
    await typeAndSave(info.threadId, 'Earlier');
    const reqId = await sendAwaitingReceipt('prompt', () => userEvent.keyboard('{Enter}'));
    await whileDraftsSave(() => userEvent.keyboard('Later'));
    const saveInOtherWindow = () =>
      saveStoredThreadDraft(placeOf(info), wordsDoc('Another question'));
    if (when === 'before') saveInOtherWindow();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await receive({ op: 'message_accepted', reqId });
    expect(composer().textContent).toBe('Later');
    if (when === 'right after') saveInOtherWindow();
    resetThreadView();
    expect(loadStoredThreadDraft(placeOf(info))?.doc).toEqual(wordsDoc('Another question'));
  },
);

test('a follow-up that another window has sent does not come back when the first message is accepted here', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Earlier');
  const reqId = await sendAwaitingReceipt('prompt', () => userEvent.keyboard('{Enter}'));
  await whileDraftsSave(() => userEvent.keyboard('Later'));
  expect(loadStoredThreadDraft(placeOf(info))?.doc).toEqual(wordsDoc('EarlierLater'));
  removeStoredThreadDraft(placeOf(info));
  await whileDraftsSave(() => receive({ op: 'message_accepted', reqId }));
  expect(composer().textContent).toBe('Later');
  expect(loadStoredThreadDraft(placeOf(info))).toBeNull();
});

test("another window's question stays saved when the browser refused to save what was typed here", async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Earlier');
  const reqId = await sendAwaitingReceipt('prompt', () => userEvent.keyboard('{Enter}'));
  saveStoredThreadDraft(placeOf(info), wordsDoc('Another question'));
  const refused = refuseToStore({ data: 'EarlierLater' });
  await whileDraftsSave(() => userEvent.keyboard('Later'));
  expect(refusedValues(refused)).not.toEqual([]);
  expect(loadStoredThreadDraft(placeOf(info))?.doc).toEqual(wordsDoc('Another question'));
  await whileDraftsSave(() => receive({ op: 'message_accepted', reqId }));
  expect(composer().textContent).toBe('Later');
  expect(loadStoredThreadDraft(placeOf(info))?.doc).toEqual(wordsDoc('Another question'));
});

test('a follow-up is saved alone when the browser had refused to save it with the message', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Earlier');
  const first = await sendAwaitingReceipt('prompt', () => userEvent.keyboard('{Enter}'));
  await whileDraftsSave(() => receive({ op: 'message_accepted', reqId: first }));
  expect(loadStoredThreadDraft(placeOf(info))).toBeNull();
  const refused = refuseToStore({ data: 'Large' });
  await whileDraftsSave(() => userEvent.keyboard('Large'));
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => framesOf('prompt')).toHaveLength(2);
  await whileDraftsSave(() => userEvent.keyboard('Later'));
  expect(refusedValues(refused)).toContainEqual(expect.stringContaining('LargeLater'));
  expect(loadStoredThreadDraft(placeOf(info))).toBeNull();
  await receive({ op: 'message_accepted', reqId: framesOf('prompt')[1]?.reqId ?? '' });
  expect(loadStoredThreadDraft(placeOf(info))?.doc).toEqual(wordsDoc('Later'));
});

test('a passage that another window has added to the draft stays when the first message is accepted here', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Earlier');
  const reqId = await sendAwaitingReceipt('prompt', () => userEvent.keyboard('{Enter}'));
  await whileDraftsSave(() => userEvent.keyboard('Later'));
  const withPassage = { doc: wordsDoc('EarlierLater'), passages: [billingPassage] };
  saveStoredThreadDraft(placeOf(info), withPassage.doc, { passages: withPassage.passages });
  await whileDraftsSave(() => receive({ op: 'message_accepted', reqId }));
  expect(composer().textContent).toBe('Later');
  expect(loadStoredThreadDraft(placeOf(info))).toEqual(withPassage);
});

test('a window that only opens the chat meanwhile does not keep the sent words in the saved draft', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Earlier');
  const reqId = await sendAwaitingReceipt('prompt', () => userEvent.keyboard('{Enter}'));
  await whileDraftsSave(() => userEvent.keyboard('Later'));
  saveStoredThreadDraft(placeOf(info), wordsDoc('EarlierLater'), { now: Date.now() + 5_000 });
  await receive({ op: 'message_accepted', reqId });
  expect(loadStoredThreadDraft(placeOf(info))?.doc).toEqual(wordsDoc('Later'));
});

test("words typed just before a message is accepted are saved without it, also over another window's question", async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Earlier');
  const reqId = await sendAwaitingReceipt('prompt', () => userEvent.keyboard('{Enter}'));
  await whileDraftsSave(async () => {
    await userEvent.keyboard('Later');
    saveStoredThreadDraft(placeOf(info), wordsDoc('Another question'));
    await receive({ op: 'message_accepted', reqId });
  });
  expect(loadStoredThreadDraft(placeOf(info))?.doc).toEqual(wordsDoc('Later'));
});

test.for([
  { change: 'typed on', keys: ' After', left: wordsDoc('After') },
  {
    change: 'typed on from the middle of it, where the caret stood',
    sent: 'Report{ArrowLeft}{ArrowLeft}',
    keys: 'After',
    left: wordsDoc('After'),
  },
  {
    change: 'typed on in a new line',
    keys: '{Shift>}{Enter}{/Shift}After',
    left: wordsDoc('After'),
  },
  {
    change: 'corrected in the middle',
    keys: '{ArrowLeft}{ArrowLeft}{Backspace}a',
    left: wordsDoc('Repart'),
  },
  {
    change: 'replaced by text that begins the same',
    keys: '{ControlOrMeta>}a{/ControlOrMeta}Report again',
    left: wordsDoc('Report again'),
  },
  {
    change: 'mistyped and put right',
    keys: '{Backspace}t',
    left: NO_WORDS,
  },
])(
  'a sent message that is $change before it is accepted leaves the right words in the box',
  async ({ sent = 'Report', keys, left }) => {
    showBrain('Atlas');
    const info = mountSentChat();
    await userEvent.click(composer());
    const reqId = await sendAwaitingReceipt('prompt', () => userEvent.keyboard(`${sent}{Enter}`));
    expect(framesOf('prompt')[0]?.content).toBe('Report');
    await userEvent.keyboard(keys);
    await receive({ op: 'message_accepted', reqId });
    expect(readThreadDraft(info.threadId)?.doc).toEqual(left);
  },
);

test('a slip in a sent message that Undo puts right before it is accepted leaves the box empty', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  const now = Date.now();
  vi.setSystemTime(now);
  await typeInComposer('Report');
  const reqId = await sendAwaitingReceipt('prompt', () => userEvent.keyboard('{Enter}'));
  vi.setSystemTime(now + 1_000);
  await userEvent.keyboard('{Backspace}');
  expect(composer().textContent).toBe('Repor');
  await userEvent.keyboard(UNDO);
  expect(composer().textContent).toBe('Report');
  await receive({ op: 'message_accepted', reqId });
  expect(readThreadDraft(info.threadId)?.doc).toEqual(NO_WORDS);
});

test.for([
  { next: 'right after it left', typed: '' },
  { next: 'after the next letter', typed: '?' },
])('Undo $next does not bring back a message that was sent', async ({ typed }) => {
  showBrain('Atlas');
  mountSentChat();
  vi.setSystemTime(Date.now());
  await typeInComposer('Report');
  const reqId = await sendAwaitingReceipt('prompt', () => userEvent.keyboard('{Enter}'));
  await receive({ op: 'message_accepted', reqId });
  expect(composer().textContent).toBe('');
  if (typed !== '') await userEvent.keyboard(typed);
  expect(composer().textContent).toBe(typed);
  await userEvent.keyboard(UNDO);
  expect(composer().textContent).toBe('');
});

test('Undo after a sent message has left takes back only what was typed since', async () => {
  showBrain('Atlas');
  mountSentChat();
  const now = Date.now();
  vi.setSystemTime(now);
  await typeInComposer('Reportx');
  vi.setSystemTime(now + 1_000);
  await userEvent.keyboard('{Backspace}');
  const reqId = await sendAwaitingReceipt('prompt', () => userEvent.keyboard('{Enter}'));
  vi.setSystemTime(now + 1_000);
  await userEvent.keyboard('?');
  await receive({ op: 'message_accepted', reqId });
  expect(composer().textContent).toBe('?');
  await userEvent.keyboard(UNDO);
  expect(composer().textContent).toBe('');
});

async function compose(text: string): Promise<void> {
  const caret = text.length;
  await cdp().send('Input.imeSetComposition', { text, selectionStart: caret, selectionEnd: caret });
}

test.for([
  {
    ending: 'chosen',
    end: () => cdp().send('Input.insertText', { text: '日本' }),
    left: wordsDoc('日本'),
  },
  { ending: 'cancelled', end: () => compose(''), left: NO_WORDS },
])(
  'a word being composed when the message is accepted is left alone until it is $ending, and then the sent words go',
  async ({ end, left }) => {
    showBrain('Atlas');
    const info = mountSentChat();
    await typeInComposer('Report');
    const reqId = await sendAwaitingReceipt('prompt', () => userEvent.keyboard('{Enter}'));
    await compose('に');
    await compose('にほ');
    await receive({ op: 'message_accepted', reqId });
    expect(composer().textContent).toBe('Reportにほ');
    await end();
    await waitFor(() => expect(readThreadDraft(info.threadId)?.doc).toEqual(left));
  },
);
