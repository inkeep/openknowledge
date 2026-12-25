import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { I18nProvider } from '@lingui/react';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import type { JSONContent, TiptapEditorHTMLElement } from '@tiptap/core';
import { undoDepth } from '@tiptap/pm/history';
import { type ReactNode, StrictMode, useSyncExternalStore } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { ResolvedNavigationTarget } from '@/components/navigation-targets';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { makeImageFile } from '@/editor/composer-drop.test-helper';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { launchAgentThread } from '@/lib/acp/launch-agent-thread';
import { type PassageAttachment, passageAttachment } from '@/lib/acp/passage-attachment';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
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
  loadStoredThreadDraft,
  saveStoredThreadDraft,
  threadDraftPlace,
} from '@/lib/acp/thread-draft-storage';
import { holdFirstMessage } from '@/lib/acp/unsent-first-message';
import { enterBrain, getShownBrain, switchBrainScope } from '@/lib/brain-scope';
import { i18n } from '@/lib/i18n';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { toast } from '@/lib/toast';
import { useControlledTime } from '../../../tests/foundation/controlled-time.test-helper';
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

const UNDO_STEPS_BEFORE_TRIMMING = 120;
const PAUSE_THAT_ENDS_AN_UNDO_STEP_MS = 600;

function composerEditor() {
  const { editor } = composer() as TiptapEditorHTMLElement;
  if (editor === undefined) throw new Error('The chat input has no editor');
  return editor;
}

function undoSteps(): number {
  return Number(undoDepth(composerEditor().state));
}

function startNextUndoStep(): void {
  vi.setSystemTime(Date.now() + PAUSE_THAT_ENDS_AN_UNDO_STEP_MS);
}

function insertAsSeparateUndoSteps(text: string): void {
  const { view } = composerEditor();
  act(() => {
    for (const character of text) {
      startNextUndoStep();
      view.dispatch(view.state.tr.insertText(character));
    }
  });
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

type NewChatLaunch = { readonly prompt?: string } | { readonly stageDraft: string };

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
  await act(async () => stageThreadDraftContent(info.threadId, { attachments: [notedPassage] }));
  await waitFor(() => expect(readThreadDraft(info.threadId)?.attachments).toEqual([notedPassage]));
  const setItem = Storage.prototype.setItem;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes(notedPassage.data))
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  await typeAndSave(info.threadId, 'Keep this text');

  relaunch(info);
  await waitFor(() => expect(composer().textContent).toContain('Keep this text'));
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

function refuseToStore(passage: PassageAttachment): void {
  const setItem = Storage.prototype.setItem;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes(passage.data))
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());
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

test('a refused save after removing an earlier saved passage clears that removed passage instead of restoring it', async () => {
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

  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
  relaunch(info);
  await waitFor(() => expect(readThreadDraft(info.threadId)?.attachments ?? []).toEqual([]));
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

test('removing the last passage and appending oversized text still preserves the saved instructions', async () => {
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
    await act(() =>
      userEvent.click(page.getByRole('button', { name: /Remove the passage from .*pricing/ })),
    );
    await userEvent.click(composer());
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
    [],
  );
});

test('removing a saved mention and passage before pasting oversized text keeps only the remaining passage without restoring the removed mention', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  const place =
    threadDraftPlace(info.threadId, getShownBrain()) ?? expect.unreachable('a brain is shown');
  saveStoredThreadDraft(place, mentionDoc, { passages: [notedPassage, billingPassage] });
  expect(savedText(info.threadId)).toContain('composerMention');
  expect(savedText(info.threadId)).toContain('notes/plan.md');
  relaunch(info);
  await waitFor(() =>
    expect(readThreadDraft(info.threadId)?.attachments).toEqual([notedPassage, billingPassage]),
  );

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('Replacement text too large')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(() =>
      userEvent.click(page.getByRole('button', { name: /Remove the passage from .*pricing/ })),
    );
    await userEvent.click(composer());
    await userEvent.keyboard(
      '{ControlOrMeta>}a{/ControlOrMeta}{Backspace}Replacement text too large',
    );
    expect(composer().textContent).toContain('Replacement text too large');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))?.passages).toEqual(
    [billingPassage],
  );
  expect(savedText(info.threadId)).not.toContain('Replacement text too large');
  expect(savedText(info.threadId)).not.toContain('Review');
  expect(savedText(info.threadId)).not.toContain('composerMention');
  expect(savedText(info.threadId)).not.toContain('notes/plan.md');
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

test('inserting text in two places while over quota keeps the saved draft intact', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Review the budget');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('oversized block')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.keyboard(
      '{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}revised {End} oversized block',
    );
    expect(composer().textContent).toContain('Review the revised budget oversized block');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(savedText(info.threadId)).toContain('Review the budget');
  expect(savedText(info.threadId)).not.toContain('oversized block');
  expect(savedText(info.threadId)).not.toContain('revised');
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

test('removing only a saved page chip before an oversized paste keeps the remaining saved text without restoring the chip', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  const place =
    threadDraftPlace(info.threadId, getShownBrain()) ?? expect.unreachable('a brain is shown');
  saveStoredThreadDraft(place, mentionDoc);
  expect(savedText(info.threadId)).toContain('composerMention');
  expect(savedText(info.threadId)).toContain('notes/plan.md');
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
    if (value.includes('oversized paste')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.click(composer());
    expect(document.activeElement).toBe(composer());
    await act(() =>
      userEvent.click(page.getByRole('button', { name: 'Remove Plan from context' })),
    );
    expect(document.activeElement).toBe(composer());
    await userEvent.keyboard('{End} oversized paste');
    expect(composer().textContent).toContain('Review');
    expect(composer().textContent).toContain('oversized paste');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(savedText(info.threadId)).toContain('Review');
  expect(savedText(info.threadId)).not.toContain('oversized paste');
  expect(savedText(info.threadId)).not.toContain('composerMention');
  expect(savedText(info.threadId)).not.toContain('notes/plan.md');
});

test('swapping saved mention order before removing the last passage and appending oversized text does not restore the reversed prompt', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  const originalDoc: JSONContent = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Copy ' },
          { type: 'composerMention', attrs: { path: 'notes/a.md', label: 'A' } },
          { type: 'text', text: ' into ' },
          { type: 'composerMention', attrs: { path: 'notes/b.md', label: 'B' } },
        ],
      },
    ],
  };
  const swappedDoc: JSONContent = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Copy ' },
          { type: 'composerMention', attrs: { path: 'notes/b.md', label: 'B' } },
          { type: 'text', text: ' into ' },
          { type: 'composerMention', attrs: { path: 'notes/a.md', label: 'A' } },
          { type: 'text', text: ' oversized swap' },
        ],
      },
    ],
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () =>
      stageThreadDraftContent(info.threadId, { doc: originalDoc, attachments: [notedPassage] }),
    );
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))?.passages).toEqual(
    [notedPassage],
  );
  expect(savedText(info.threadId)).toContain('notes/a.md');
  expect(savedText(info.threadId)).toContain('notes/b.md');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('oversized swap')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(() =>
      userEvent.click(page.getByRole('button', { name: /Remove the passage from .*pricing/ })),
    );
    await act(async () =>
      stageThreadDraftContent(info.threadId, { doc: swappedDoc, attachments: [] }),
    );
    expect(composer().textContent).toContain('oversized swap');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
});

function pastePlainText(text: string): void {
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', text);
  act(() => {
    composer().dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }),
    );
  });
}

test('removing a saved hard break before removing the last passage and appending oversized text does not restore the deleted line break', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  const brokenDoc: JSONContent = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'first line ' },
          { type: 'hardBreak' },
          { type: 'text', text: 'second line' },
        ],
      },
    ],
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () =>
      stageThreadDraftContent(info.threadId, { doc: brokenDoc, attachments: [notedPassage] }),
    );
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))?.passages).toEqual(
    [notedPassage],
  );
  expect(savedText(info.threadId)).toContain('hardBreak');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('oversized join')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(() =>
      userEvent.click(page.getByRole('button', { name: /Remove the passage from .*pricing/ })),
    );
    await userEvent.click(composer());
    await userEvent.keyboard(
      '{End}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{Backspace}{End} oversized join',
    );
    expect(composer().textContent).toContain('first line second line oversized join');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
});

test('a stale tab whose refused save runs after another tab cleared the draft does not recreate the cleared draft', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Already sent elsewhere');
  const place =
    threadDraftPlace(info.threadId, getShownBrain()) ?? expect.unreachable('a brain is shown');
  forgetStoredThreadDraft(place);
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
    window.dispatchEvent(new PageTransitionEvent('pagehide'));
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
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

test('refreshing slash command metadata during an oversized edit keeps the saved command and instructions', async () => {
  showBrain('Atlas');
  const info = echoThread({
    status: 'ready',
    lastSeq: 0,
    availableCommands: [{ name: 'review', description: 'Old desc', input: { hint: 'Old hint' } }],
  });
  mountThread(info, [earlierMessage]);
  await waitFor(() => expect(composer()).toBeDefined());
  const commandDoc: JSONContent = {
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
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () =>
      stageThreadDraftContent(info.threadId, { doc: commandDoc, attachments: [] }),
    );
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }
  expect(savedText(info.threadId)).toContain('composerCommand');
  expect(savedText(info.threadId)).toContain('check this');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  let refreshedRefusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('oversized command')) {
      refusals += 1;
      if (value.includes('New desc') && value.includes('New hint')) refreshedRefusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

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
    await userEvent.click(composer());
    await userEvent.keyboard('{End} oversized command');
    expect(composer().textContent).toContain('oversized command');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(refreshedRefusals).toBeGreaterThan(0);
  expect(savedText(info.threadId)).toContain('composerCommand');
  expect(savedText(info.threadId)).toContain('check this');
  expect(savedText(info.threadId)).not.toContain('oversized command');
});

test('appending an unspaced continuation while over quota keeps the saved prefix intact', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  const initialDoc: JSONContent = {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: '请检查预算' }] }],
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () =>
      stageThreadDraftContent(info.threadId, { doc: initialDoc, attachments: [] }),
    );
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }
  expect(savedText(info.threadId)).toContain('请检查预算');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('并列出风险')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.click(composer());
    await userEvent.keyboard('{End}');
    pastePlainText('并列出风险 oversized');
    expect(composer().textContent).toContain('请检查预算并列出风险 oversized');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(savedText(info.threadId)).toContain('请检查预算');
  expect(savedText(info.threadId)).not.toContain('并列出风险');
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

test('clearing a saved instruction and pasting oversized text that reuses its words does not keep the withdrawn instruction', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Use production');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('oversized replacement')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.keyboard(
      '{ControlOrMeta>}a{/ControlOrMeta}{Backspace}Use staging. Never touch production. oversized replacement',
    );
    expect(composer().textContent).toContain(
      'Use staging. Never touch production. oversized replacement',
    );
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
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

test('removing selected copies of repeated mention chips before an oversized paste keeps the remaining chips in order', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  const repeatedDoc: JSONContent = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Review ' },
          { type: 'composerMention', attrs: { path: 'notes/a.md', label: 'A' } },
          { type: 'text', text: ' ' },
          { type: 'composerMention', attrs: { path: 'notes/b.md', label: 'B' } },
          { type: 'text', text: ' ' },
          { type: 'composerMention', attrs: { path: 'notes/a.md', label: 'A' } },
          { type: 'text', text: ' ' },
          { type: 'composerMention', attrs: { path: 'notes/b.md', label: 'B' } },
        ],
      },
    ],
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () =>
      stageThreadDraftContent(info.threadId, { doc: repeatedDoc, attachments: [] }),
    );
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('oversized repeated')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.click(composer());
    const removeA = screen.getAllByRole('button', { name: 'Remove A from context' });
    const removeB = screen.getAllByRole('button', { name: 'Remove B from context' });
    await act(() => userEvent.click(removeA[0] ?? expect.unreachable('first A')));
    await act(() => userEvent.click(removeB[1] ?? expect.unreachable('last B')));
    await userEvent.keyboard('{End} oversized repeated');
    expect(composer().textContent).toContain('oversized repeated');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  const stored = savedText(info.threadId);
  expect(stored).toContain('Review');
  expect(stored).not.toContain('oversized repeated');
  expect(stored.match(/notes\/a\.md/g)).toHaveLength(1);
  expect(stored.match(/notes\/b\.md/g)).toHaveLength(1);
  expect(stored.indexOf('notes/b.md')).toBeLessThan(stored.indexOf('notes/a.md'));

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const remainingA = screen.getByRole('button', { name: 'Remove A from context' });
    await act(() => userEvent.click(remainingA));
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  const storedAfterSecond = savedText(info.threadId);
  expect(storedAfterSecond).toContain('Review');
  expect(storedAfterSecond).not.toContain('notes/a.md');
  expect(storedAfterSecond.match(/notes\/b\.md/g)).toHaveLength(1);
});

test('clearing unrelated drafts after a chat was evicted by pruning still lets that chat recover its text on refusal', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Recover after later clears');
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
  forgetStoredThreadDraft({ scope: place.scope, threadId: 'other-chat-0' });
  forgetStoredThreadDraft({ scope: place.scope, threadId: 'other-chat-1' });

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
  expect(savedText(info.threadId)).toContain('Recover after later clears');
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))?.passages).toEqual(
    [],
  );
});

test('explicitly clearing the oldest of fifty saved drafts still blocks a stale tab from recreating it on refusal', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Oldest of fifty');
  const place =
    threadDraftPlace(info.threadId, getShownBrain()) ?? expect.unreachable('a brain is shown');
  const baseNow = Date.now() + 1_000;
  for (let index = 0; index < KEPT_THREAD_DRAFTS - 1; index += 1) {
    saveStoredThreadDraft(
      { scope: place.scope, threadId: `newer-chat-${index}` },
      {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: `newer ${index}` }] }],
      },
      { now: baseNow + index },
    );
  }
  expect(savedText(info.threadId)).toContain('Oldest of fifty');
  forgetStoredThreadDraft(place);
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
    window.dispatchEvent(new PageTransitionEvent('pagehide'));
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
});

test('selecting all and pasting an oversized replacement that shares the saved prefix withdraws the old instruction', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Run job 1');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('oversized job')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
    pastePlainText('Run job 10 oversized job');
    expect(composer().textContent).toContain('Run job 10 oversized job');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
});

test('deleting from an oversized paste prepended with the same prefix keeps the untouched saved instruction', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Review budget');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('oversized prefix')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.keyboard('{ArrowLeft}'.repeat(20));
    pastePlainText('Review oversized prefix ');
    expect(composer().textContent).toBe('Review oversized prefix Review budget');
    await userEvent.keyboard(`${'{ArrowLeft}'.repeat(30)}{Delete}`);
    expect(composer().textContent).toBe('eview oversized prefix Review budget');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(savedText(info.threadId)).toContain('Review budget');
  expect(savedText(info.threadId)).not.toContain('oversized prefix');
});

test('undoing a deleted character before an oversized append keeps the restored saved draft', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Keep after undo');
  relaunch(info);
  await waitFor(() => expect(composer().textContent).toContain('Keep after undo'));

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('oversized after undo')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    await userEvent.click(composer());
    vi.setSystemTime(Date.now() + 1_000);
    await userEvent.keyboard('{End}{Backspace}');
    expect(composer().textContent).toBe('Keep after und');
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    expect(composer().textContent).toBe('Keep after undo');
    await userEvent.keyboard('{End} oversized after undo');
    expect(composer().textContent).toContain('Keep after undo oversized after undo');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(savedText(info.threadId)).toContain('Keep after undo');
  expect(savedText(info.threadId)).not.toContain('oversized after undo');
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

test('production pruning broadcasts revision metadata without draft content and allows recovery below fifty drafts', async () => {
  showBrain('Atlas');
  const suppressLocalEvent = (event: Event) => event.stopImmediatePropagation();
  window.addEventListener('ok:thread-draft-pruned', suppressLocalEvent);
  onTestFinished(() => window.removeEventListener('ok:thread-draft-pruned', suppressLocalEvent));

  const info = mountSentChat();
  await addPassageAndSave(info.threadId, notedPassage);
  await typeAndSave(info.threadId, 'Secret draft text for eviction');
  const place =
    threadDraftPlace(info.threadId, getShownBrain()) ?? expect.unreachable('a brain is shown');
  const key =
    Object.keys(localStorage).find((name) => name.includes(info.threadId)) ??
    expect.unreachable('stored key');

  const setItem = Storage.prototype.setItem;
  const blockLogWrites = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    keyArg: string,
    value: string,
  ) {
    if (keyArg.includes('agent-chat-drafts-evicted-v1')) {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, keyArg, value);
  });
  onTestFinished(() => blockLogWrites.mockRestore());

  const observer = new BroadcastChannel('ok:thread-draft-pruned');
  const firstMessage = new Promise<unknown>((resolve) => {
    observer.onmessage = (event: MessageEvent<unknown>) => resolve(event.data);
  });
  onTestFinished(() => observer.close());

  const baseNow = Date.now() + 1_000;
  for (let index = 0; index < KEPT_THREAD_DRAFTS; index += 1) {
    saveStoredThreadDraft(
      { scope: place.scope, threadId: `prod-prune-${index}` },
      {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: `prod ${index}` }] }],
      },
      { now: baseNow + index },
    );
  }
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
  const payload = await firstMessage;
  const serialized = JSON.stringify(payload);
  expect(serialized).toContain(key);
  expect(serialized).not.toContain('Secret draft text for eviction');
  expect(serialized).not.toContain(notedPassage.data);
  expect(serialized).not.toContain(notedPassage.note ?? '');
  expect(
    Object.keys(localStorage).filter((name) => name.includes('agent-chat-drafts-evicted-v1')),
  ).toEqual([]);

  forgetStoredThreadDraft({ scope: place.scope, threadId: 'prod-prune-0' });
  forgetStoredThreadDraft({ scope: place.scope, threadId: 'prod-prune-1' });
  blockLogWrites.mockRestore();

  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    keyArg: string,
    value: string,
  ) {
    if (value.includes(billingPassage.data)) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, keyArg, value);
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
  expect(savedText(info.threadId)).toContain('Secret draft text for eviction');
});

test('explicitly clearing the oldest of fifty drafts and refilling its slot still blocks stale recovery', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Oldest refilled');
  const place =
    threadDraftPlace(info.threadId, getShownBrain()) ?? expect.unreachable('a brain is shown');
  const baseNow = Date.now() + 1_000;
  for (let index = 0; index < KEPT_THREAD_DRAFTS - 1; index += 1) {
    saveStoredThreadDraft(
      { scope: place.scope, threadId: `slot-chat-${index}` },
      {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: `slot ${index}` }] }],
      },
      { now: baseNow + index },
    );
  }
  forgetStoredThreadDraft(place);
  saveStoredThreadDraft(
    { scope: place.scope, threadId: 'replacement-50th-chat' },
    {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'new 50th' }] }],
    },
    { now: baseNow + KEPT_THREAD_DRAFTS },
  );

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
    window.dispatchEvent(new PageTransitionEvent('pagehide'));
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
});

test('a peer rewrite and clear after pruning still blocks stale recovery', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Stale before peer rewrite');
  const place =
    threadDraftPlace(info.threadId, getShownBrain()) ?? expect.unreachable('a brain is shown');
  const key =
    Object.keys(localStorage).find((name) => name.includes(info.threadId)) ??
    expect.unreachable('stored key');
  const baseNow = Date.now() + 1_000;
  for (let index = 0; index < KEPT_THREAD_DRAFTS; index += 1) {
    saveStoredThreadDraft(
      { scope: place.scope, threadId: `prune-chat-${index}` },
      {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: `prune ${index}` }] }],
      },
      { now: baseNow + index },
    );
  }
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
  const peerRaw = JSON.stringify({
    savedAt: baseNow + KEPT_THREAD_DRAFTS + 1,
    doc: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Peer text' }] }],
    },
  });
  window.dispatchEvent(
    new StorageEvent('storage', { key, newValue: peerRaw, storageArea: localStorage }),
  );
  window.dispatchEvent(
    new StorageEvent('storage', { key, newValue: null, storageArea: localStorage }),
  );

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    keyArg: string,
    value: string,
  ) {
    if (value.includes(billingPassage.data)) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, keyArg, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () =>
      stageThreadDraftContent(info.threadId, { attachments: [billingPassage] }),
    );
    window.dispatchEvent(new PageTransitionEvent('pagehide'));
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
});

test('leaving an unsent text-only chat when no marked backup fits still saves a fitting unmarked append', async () => {
  showBrain('Atlas');
  const info = echoThread({ status: 'ready', lastSeq: 0 });
  mountThread(info);
  await waitFor(() => expect(composer()).toBeDefined());
  await typeAndSave(info.threadId, 'Tight unmarked');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('leftInUnsentChat')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.keyboard('{End} plus edit');
    expect(composer().textContent).toContain('Tight unmarked plus edit');
    window.dispatchEvent(new PageTransitionEvent('pagehide'));
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(savedText(info.threadId)).toContain('Tight unmarked plus edit');
});

test('deleting trailing outer whitespace before an oversized append keeps the saved instruction', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Review ');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('oversized trim')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.keyboard('{Backspace} oversized trim');
    expect(composer().textContent).toContain('Review oversized trim');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(savedText(info.threadId)).toContain('Review');
  expect(savedText(info.threadId)).not.toContain('oversized trim');
});

test('correcting an interior space before an oversized append does not restore the old double space', async () => {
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
    if (value.includes('oversized space edit')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.keyboard(
      '{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{Backspace}{End} oversized space edit',
    );
    expect(composer().textContent).toContain('Find ACME Inc oversized space edit');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
});

test('undoing a single history group that deleted and retyped saved text restores recovery eligibility', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Run');
  relaunch(info);
  await waitFor(() => expect(composer().textContent).toBe('Run'));

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('oversized group undo')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    await userEvent.click(composer());
    vi.setSystemTime(Date.now() + 1_000);
    await userEvent.keyboard('{End}{Backspace}nx');
    expect(composer().textContent).toBe('Runx');
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    expect(composer().textContent).toBe('Run');
    await userEvent.keyboard('{End} oversized group undo');
    expect(composer().textContent).toBe('Run oversized group undo');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(savedText(info.threadId)).toContain('Run');
  expect(savedText(info.threadId)).not.toContain('oversized group undo');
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

test('deleting leftover whitespace in a middle paragraph omitted from a partial backup keeps the surrounding saved paragraphs', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  const threeParagraphDoc: JSONContent = {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'First' }] },
      {
        type: 'paragraph',
        content: [
          { type: 'composerMention', attrs: { path: 'notes/a.md', label: 'A' } },
          { type: 'text', text: ' ' },
          { type: 'composerMention', attrs: { path: 'notes/b.md', label: 'B' } },
        ],
      },
      { type: 'paragraph', content: [{ type: 'text', text: 'Third' }] },
    ],
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () =>
      stageThreadDraftContent(info.threadId, { doc: threeParagraphDoc, attachments: [] }),
    );
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }
  expect(savedText(info.threadId)).toContain('First');
  expect(savedText(info.threadId)).toContain('Third');
  expect(savedText(info.threadId)).toContain('notes/a.md');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('oversized omit')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.click(composer());
    await act(() => userEvent.click(page.getByRole('button', { name: 'Remove A from context' })));
    await act(() => userEvent.click(page.getByRole('button', { name: 'Remove B from context' })));
    await userEvent.keyboard('{ArrowDown}{End} oversized omit');
    expect(composer().textContent).toContain('Third oversized omit');
    await act(() => vi.runOnlyPendingTimersAsync());

    expect(savedText(info.threadId)).toContain('First');
    expect(savedText(info.threadId)).toContain('Third');
    expect(savedText(info.threadId)).not.toContain('notes/a.md');
    expect(savedText(info.threadId)).not.toContain('notes/b.md');

    const refusalsBeforeSecond = refusals;
    const middleParagraph = composer().querySelectorAll('p')[1];
    expect(middleParagraph?.textContent).toBe(' ');
    await userEvent.keyboard('{ArrowUp}{End}{Backspace}');
    expect(composer().querySelectorAll('p')[1]?.textContent).toBe('');
    await act(() => vi.runOnlyPendingTimersAsync());
    expect(refusals).toBeGreaterThan(refusalsBeforeSecond);
  } finally {
    vi.useRealTimers();
  }

  expect(savedText(info.threadId)).toContain('First');
  expect(savedText(info.threadId)).toContain('Third');
  expect(savedText(info.threadId)).not.toContain('oversized omit');
});

test('a delayed peer storage event or stale eviction notice does not invalidate a newer local save', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Local v1');
  const place =
    threadDraftPlace(info.threadId, getShownBrain()) ?? expect.unreachable('a brain is shown');
  const key =
    Object.keys(localStorage).find((name) => name.includes(info.threadId)) ??
    expect.unreachable('stored key');

  const observer = new BroadcastChannel('ok:thread-draft-pruned');
  const capturedV1Notice = new Promise<{ readonly key: string; readonly rev: string }>(
    (resolve) => {
      observer.onmessage = (
        event: MessageEvent<{ readonly key: string; readonly rev: string }>,
      ) => {
        if (event.data.key === key) resolve(event.data);
      };
    },
  );
  onTestFinished(() => observer.close());

  const baseNow = Date.now() + 1_000;
  for (let index = 0; index < KEPT_THREAD_DRAFTS; index += 1) {
    saveStoredThreadDraft(
      { scope: place.scope, threadId: `capture-rev-${index}` },
      {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: `cap ${index}` }] }],
      },
      { now: baseNow + index },
    );
  }
  const v1Notice = await capturedV1Notice;

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.keyboard('{End} updated v2');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }
  expect(savedText(info.threadId)).toContain('Local v1 updated v2');

  const delayedPeerRaw = JSON.stringify({
    savedAt: Date.now() - 5_000,
    doc: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Peer earlier write' }] }],
    },
  });
  window.dispatchEvent(
    new StorageEvent('storage', { key, newValue: delayedPeerRaw, storageArea: localStorage }),
  );
  window.dispatchEvent(new CustomEvent('ok:thread-draft-pruned', { detail: v1Notice }));

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    keyArg: string,
    value: string,
  ) {
    if (value.includes('oversized replacement after delayed event')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, keyArg, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.keyboard(
      '{ControlOrMeta>}a{/ControlOrMeta}{Backspace}oversized replacement after delayed event',
    );
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
});

test('a pagehide save right after eviction recovers text even before async eviction messages arrive', async () => {
  showBrain('Atlas');
  const suppressLocalEvent = (event: Event) => event.stopImmediatePropagation();
  window.addEventListener('ok:thread-draft-pruned', suppressLocalEvent);
  onTestFinished(() => window.removeEventListener('ok:thread-draft-pruned', suppressLocalEvent));
  const deferChannel = vi
    .spyOn(BroadcastChannel.prototype, 'postMessage')
    .mockImplementation(() => {});
  onTestFinished(() => deferChannel.mockRestore());

  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Recover synchronously on exit');
  const place =
    threadDraftPlace(info.threadId, getShownBrain()) ?? expect.unreachable('a brain is shown');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    keyArg: string,
    value: string,
  ) {
    if (value.includes(billingPassage.data)) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, keyArg, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () =>
      stageThreadDraftContent(info.threadId, { attachments: [billingPassage] }),
    );
    const baseNow = Date.now() + 1_000;
    for (let index = 0; index < KEPT_THREAD_DRAFTS; index += 1) {
      saveStoredThreadDraft(
        { scope: place.scope, threadId: `sync-exit-prune-${index}` },
        {
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: `exit ${index}` }] }],
        },
        { now: baseNow + index },
      );
    }
    expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
    forgetStoredThreadDraft({ scope: place.scope, threadId: 'sync-exit-prune-0' });
    window.dispatchEvent(new PageTransitionEvent('pagehide'));
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(savedText(info.threadId)).toContain('Recover synchronously on exit');
});

test('a same-text paste over a saved selection withdraws the saved instruction even though the document text stays equal', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Alpha');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('oversized after equal paste')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
    pastePlainText('Alpha');
    await userEvent.keyboard('{End} oversized after equal paste');
    expect(composer().textContent).toBe('Alpha oversized after equal paste');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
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

test('successive partial saves around a blank paragraph still withdraw a later deleted paragraph', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  const fourParagraphDoc: JSONContent = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'First ' },
          { type: 'composerMention', attrs: { path: 'notes/a.md', label: 'A' } },
        ],
      },
      { type: 'paragraph', content: [] },
      {
        type: 'paragraph',
        content: [{ type: 'composerMention', attrs: { path: 'notes/b.md', label: 'B' } }],
      },
      { type: 'paragraph', content: [{ type: 'text', text: 'Last' }] },
    ],
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () =>
      stageThreadDraftContent(info.threadId, { doc: fourParagraphDoc, attachments: [] }),
    );
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('oversized gap')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.click(composer());
    await userEvent.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{End} oversized gap');
    await act(() => userEvent.click(page.getByRole('button', { name: 'Remove A from context' })));
    await act(() => vi.runOnlyPendingTimersAsync());
    expect(savedText(info.threadId)).toContain('First');
    expect(savedText(info.threadId)).not.toContain('notes/a.md');
    expect(savedText(info.threadId)).toContain('notes/b.md');
    expect(savedText(info.threadId)).toContain('Last');

    await act(() => userEvent.click(page.getByRole('button', { name: 'Remove B from context' })));
    await act(() => vi.runOnlyPendingTimersAsync());
    expect(savedText(info.threadId)).toContain('First');
    expect(savedText(info.threadId)).not.toContain('notes/b.md');
    expect(savedText(info.threadId)).toContain('Last');

    const lastParagraph = composer().querySelectorAll('p')[3]?.firstChild;
    expect(lastParagraph).toBeTruthy();
    act(() => window.getSelection()?.collapse(lastParagraph ?? expect.unreachable('last text'), 4));
    await userEvent.keyboard('{Backspace}{Backspace}{Backspace}{Backspace}');
    expect(composer().textContent).not.toContain('Last');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
});

test('undoing a deletion that triggers ProseMirror history trimming still keeps the saved draft recoverable', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  let shouldRefuse = false;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (shouldRefuse && value.includes('oversized trim undo')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    await userEvent.click(composer());
    insertAsSeparateUndoSteps('a'.repeat(UNDO_STEPS_BEFORE_TRIMMING));
    expect(undoSteps()).toBe(UNDO_STEPS_BEFORE_TRIMMING);
    await act(() => vi.runOnlyPendingTimersAsync());
    expect(savedText(info.threadId)).toContain('a'.repeat(UNDO_STEPS_BEFORE_TRIMMING));

    shouldRefuse = true;
    startNextUndoStep();
    await userEvent.keyboard('{Backspace}');
    expect(composer().textContent).toBe('a'.repeat(UNDO_STEPS_BEFORE_TRIMMING - 1));
    expect(undoSteps()).toBeLessThan(UNDO_STEPS_BEFORE_TRIMMING);
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    expect(composer().textContent).toBe('a'.repeat(UNDO_STEPS_BEFORE_TRIMMING));
    await userEvent.keyboard('{End} oversized trim undo');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(savedText(info.threadId)).toContain('a'.repeat(UNDO_STEPS_BEFORE_TRIMMING));
  expect(savedText(info.threadId)).not.toContain('oversized trim undo');
});

test('deleting indentation on a later paragraph before an oversized append does not restore the old indentation', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  const codeDoc: JSONContent = {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'def f():' }] },
      { type: 'paragraph', content: [{ type: 'text', text: '  run()' }] },
    ],
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () =>
      stageThreadDraftContent(info.threadId, { doc: codeDoc, attachments: [] }),
    );
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }
  expect(savedText(info.threadId)).toContain('  run()');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('oversized indent')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.click(composer());
    const secondText = composer().querySelectorAll('p')[1]?.firstChild;
    act(() => window.getSelection()?.collapse(secondText ?? expect.unreachable('second line'), 1));
    await userEvent.keyboard('{Backspace}{End} oversized indent');
    expect(composer().querySelectorAll('p')[1]?.textContent).toBe(' run() oversized indent');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
});

test('deleting a trailing hard break on an earlier paragraph before an oversized append does not restore the deleted break', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  const breakDoc: JSONContent = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [{ type: 'text', text: 'line1' }, { type: 'hardBreak' }],
      },
      { type: 'paragraph', content: [{ type: 'text', text: 'line2' }] },
    ],
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () =>
      stageThreadDraftContent(info.threadId, { doc: breakDoc, attachments: [] }),
    );
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }
  expect(savedText(info.threadId)).toContain('hardBreak');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('oversized break')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.click(composer());
    const firstText = composer().querySelectorAll('p')[0]?.firstChild;
    act(() => window.getSelection()?.collapse(firstText ?? expect.unreachable('first line'), 5));
    await userEvent.keyboard('{Delete}{ArrowDown}{End} oversized break');
    expect(composer().querySelectorAll('p')[0]?.querySelector('br')).toBeNull();
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
});

test('eviction bookkeeping never displaces a fitting incoming 51st draft when freed quota only fits the draft', () => {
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

test('a delayed peer storage event arriving after the newer local save was pruned still allows eviction recovery', async () => {
  showBrain('Atlas');
  const suppressLocalEvent = (event: Event) => event.stopImmediatePropagation();
  window.addEventListener('ok:thread-draft-pruned', suppressLocalEvent);
  onTestFinished(() => window.removeEventListener('ok:thread-draft-pruned', suppressLocalEvent));
  const deferChannel = vi
    .spyOn(BroadcastChannel.prototype, 'postMessage')
    .mockImplementation(() => {});
  onTestFinished(() => deferChannel.mockRestore());

  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Saved before peer and prune');
  const place =
    threadDraftPlace(info.threadId, getShownBrain()) ?? expect.unreachable('a brain is shown');
  const key =
    Object.keys(localStorage).find((name) => name.includes(info.threadId)) ??
    expect.unreachable('stored key');

  const baseNow = Date.now() + 1_000;
  for (let index = 0; index < KEPT_THREAD_DRAFTS; index += 1) {
    saveStoredThreadDraft(
      { scope: place.scope, threadId: `delayed-prune-${index}` },
      {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: `dp ${index}` }] }],
      },
      { now: baseNow + index },
    );
  }
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();

  const olderPeerRaw = JSON.stringify({
    savedAt: baseNow - 10_000,
    doc: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Earlier peer X' }] }],
    },
  });
  window.dispatchEvent(
    new StorageEvent('storage', { key, newValue: olderPeerRaw, storageArea: localStorage }),
  );

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    keyArg: string,
    value: string,
  ) {
    if (value.includes(billingPassage.data)) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, keyArg, value);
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
  expect(savedText(info.threadId)).toContain('Saved before peer and prune');
});

test('undoing a select-all Backspace that triggers history trimming when Tiptap appends normalization keeps the saved draft recoverable', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  let shouldRefuse = false;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (shouldRefuse && value.includes('oversized clear undo')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    await userEvent.click(composer());
    insertAsSeparateUndoSteps('b'.repeat(UNDO_STEPS_BEFORE_TRIMMING));
    expect(undoSteps()).toBe(UNDO_STEPS_BEFORE_TRIMMING);
    await act(() => vi.runOnlyPendingTimersAsync());
    expect(savedText(info.threadId)).toContain('b'.repeat(UNDO_STEPS_BEFORE_TRIMMING));

    shouldRefuse = true;
    startNextUndoStep();
    const fullText = composer().querySelector('p')?.firstChild ?? expect.unreachable('text node');
    act(() =>
      window.getSelection()?.setBaseAndExtent(fullText, 0, fullText, UNDO_STEPS_BEFORE_TRIMMING),
    );
    await userEvent.keyboard('{Backspace}');
    expect(composer().textContent).toBe('');
    expect(undoSteps()).toBeLessThan(UNDO_STEPS_BEFORE_TRIMMING);
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    expect(composer().textContent).toBe('b'.repeat(UNDO_STEPS_BEFORE_TRIMMING));
    await userEvent.keyboard('{End} oversized clear undo');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(savedText(info.threadId)).toContain('b'.repeat(UNDO_STEPS_BEFORE_TRIMMING));
  expect(savedText(info.threadId)).not.toContain('oversized clear undo');
});

test('deleting a newly trailing hard break after a partial backup omitted the following chip-only paragraph keeps the saved instruction', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  const doc: JSONContent = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [{ type: 'text', text: 'Review' }, { type: 'hardBreak' }],
      },
      {
        type: 'paragraph',
        content: [{ type: 'composerMention', attrs: { path: 'notes/plan.md', label: 'Plan' } }],
      },
    ],
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () => stageThreadDraftContent(info.threadId, { doc, attachments: [] }));
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }
  expect(savedText(info.threadId)).toContain('hardBreak');
  expect(savedText(info.threadId)).toContain('notes/plan.md');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('oversized trailing break')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.click(composer());
    await userEvent.keyboard('{ArrowDown}{End} oversized trailing break');
    await act(() =>
      userEvent.click(page.getByRole('button', { name: 'Remove Plan from context' })),
    );
    await act(() => vi.runOnlyPendingTimersAsync());
    expect(savedText(info.threadId)).toContain('Review');
    expect(savedText(info.threadId)).not.toContain('notes/plan.md');

    const refusalsBefore = refusals;
    const firstText = composer().querySelectorAll('p')[0]?.firstChild;
    act(() => window.getSelection()?.collapse(firstText ?? expect.unreachable('first line'), 6));
    await userEvent.keyboard('{Delete}');
    await act(() => vi.runOnlyPendingTimersAsync());
    expect(refusals).toBeGreaterThan(refusalsBefore);
  } finally {
    vi.useRealTimers();
  }

  expect(savedText(info.threadId)).toContain('Review');
  expect(savedText(info.threadId)).not.toContain('oversized trailing break');
});

test('removing a middle mention and its trailing space before the first autosave keeps the surrounding paragraphs', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  const doc: JSONContent = {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'First' }] },
      {
        type: 'paragraph',
        content: [
          { type: 'composerMention', attrs: { path: 'notes/plan.md', label: 'Plan' } },
          { type: 'text', text: ' ' },
        ],
      },
      { type: 'paragraph', content: [{ type: 'text', text: 'Third' }] },
    ],
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () => stageThreadDraftContent(info.threadId, { doc, attachments: [] }));
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }
  expect(savedText(info.threadId)).toContain('notes/plan.md');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('oversized before save')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await clickWithPointer(composer());
    await userEvent.keyboard('{ArrowDown}{ArrowDown}{End} oversized before save');
    await act(() =>
      clickWithPointer(screen.getByRole('button', { name: 'Remove Plan from context' })),
    );
    const middleText = composer().querySelectorAll('p')[1]?.firstChild;
    act(() => window.getSelection()?.collapse(middleText ?? expect.unreachable('middle space'), 1));
    await userEvent.keyboard('{Backspace}');
    expect(composer().querySelectorAll('p')[1]?.textContent).toBe('');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(savedText(info.threadId)).toContain('First');
  expect(savedText(info.threadId)).toContain('Third');
  expect(savedText(info.threadId)).not.toContain('notes/plan.md');
});

test('deleting a retained lone hard break between paragraphs after a partial backup omitted a mention paragraph withdraws the stale backup', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  const doc: JSONContent = {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Top' }] },
      { type: 'paragraph', content: [{ type: 'hardBreak' }] },
      {
        type: 'paragraph',
        content: [{ type: 'composerMention', attrs: { path: 'notes/plan.md', label: 'Plan' } }],
      },
      { type: 'paragraph', content: [{ type: 'text', text: 'Bottom' }] },
    ],
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () => stageThreadDraftContent(info.threadId, { doc, attachments: [] }));
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }
  expect(savedText(info.threadId)).toContain('hardBreak');
  expect(savedText(info.threadId)).toContain('notes/plan.md');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('oversized bridge')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.click(composer());
    await userEvent.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{End} oversized bridge');
    await act(() =>
      userEvent.click(page.getByRole('button', { name: 'Remove Plan from context' })),
    );
    await act(() => vi.runOnlyPendingTimersAsync());
    expect(savedText(info.threadId)).toContain('Top');
    expect(savedText(info.threadId)).toContain('hardBreak');
    expect(savedText(info.threadId)).not.toContain('notes/plan.md');

    const emptyMentionParagraph = composer().querySelectorAll('p')[2];
    act(() =>
      window.getSelection()?.collapse(emptyMentionParagraph ?? expect.unreachable('p2'), 0),
    );
    await userEvent.keyboard('{Backspace}{Backspace}');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
});

test('a delayed older peer storage event after marker refusal still allows the queued BroadcastChannel eviction to recover text', async () => {
  showBrain('Atlas');
  const suppressLocalEvent = (event: Event) => event.stopImmediatePropagation();
  window.addEventListener('ok:thread-draft-pruned', suppressLocalEvent);
  onTestFinished(() => window.removeEventListener('ok:thread-draft-pruned', suppressLocalEvent));

  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Survive older event and marker refusal');
  const place =
    threadDraftPlace(info.threadId, getShownBrain()) ?? expect.unreachable('a brain is shown');
  const key =
    Object.keys(localStorage).find((name) => name.includes(info.threadId)) ??
    expect.unreachable('stored key');

  const setItem = Storage.prototype.setItem;
  const blockMarkers = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    keyArg: string,
    value: string,
  ) {
    if (keyArg.includes('agent-chat-drafts-evicted-v1')) {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, keyArg, value);
  });
  onTestFinished(() => blockMarkers.mockRestore());

  const observer = new BroadcastChannel('ok:thread-draft-pruned');
  const delivered = new Promise<void>((resolve) => {
    observer.onmessage = (event: MessageEvent<{ readonly key?: string }>) => {
      if (event.data.key === key) resolve();
    };
  });
  onTestFinished(() => observer.close());

  const ownedSavedAt = (
    JSON.parse(localStorage.getItem(key) ?? expect.unreachable('stored raw')) as {
      readonly savedAt: number;
    }
  ).savedAt;
  const baseNow = ownedSavedAt + 1_000;
  for (let index = 0; index < KEPT_THREAD_DRAFTS; index += 1) {
    saveStoredThreadDraft(
      { scope: place.scope, threadId: `marker-refused-${index}` },
      {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: `mr ${index}` }] }],
      },
      { now: baseNow + index },
    );
  }
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
  const strictlyOlderPeerRaw = JSON.stringify({
    savedAt: ownedSavedAt - 10_000,
    doc: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Strictly older peer' }] }],
    },
  });
  const equalTimePeerRaw = JSON.stringify({
    savedAt: ownedSavedAt,
    doc: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Equal-ms stale peer' }] }],
    },
  });
  window.dispatchEvent(
    new StorageEvent('storage', {
      key,
      newValue: strictlyOlderPeerRaw,
      storageArea: localStorage,
    }),
  );
  window.dispatchEvent(
    new StorageEvent('storage', { key, newValue: equalTimePeerRaw, storageArea: localStorage }),
  );
  await delivered;
  const postNoticeOlderPeerRaw = JSON.stringify({
    savedAt: ownedSavedAt - 5_000,
    doc: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Post-notice older peer' }] }],
    },
  });
  window.dispatchEvent(
    new StorageEvent('storage', {
      key,
      newValue: postNoticeOlderPeerRaw,
      storageArea: localStorage,
    }),
  );
  blockMarkers.mockRestore();

  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    keyArg: string,
    value: string,
  ) {
    if (value.includes(billingPassage.data)) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, keyArg, value);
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
  expect(savedText(info.threadId)).toContain('Survive older event and marker refusal');
});

test('a refused full save at capacity lets the fitting text-only retry use freed quota before writing eviction markers', async () => {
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
  const observer = new BroadcastChannel('ok:thread-draft-pruned');
  const evictedNotified = new Promise<string>((resolve) => {
    observer.onmessage = (event: MessageEvent<{ readonly key?: string }>) => {
      if (typeof event.data.key === 'string' && event.data.key.includes('retry-cap-0')) {
        resolve(event.data.key);
      }
    };
  });
  onTestFinished(() => observer.close());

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
  expect(await evictedNotified).toContain('retry-cap-0');
});

test('selecting a middle mention and its trailing space together in one Backspace keeps the surrounding paragraphs', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  const doc: JSONContent = {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'First' }] },
      {
        type: 'paragraph',
        content: [
          { type: 'composerMention', attrs: { path: 'notes/plan.md', label: 'Plan' } },
          { type: 'text', text: ' ' },
        ],
      },
      { type: 'paragraph', content: [{ type: 'text', text: 'Third' }] },
    ],
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () => stageThreadDraftContent(info.threadId, { doc, attachments: [] }));
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }
  expect(savedText(info.threadId)).toContain('notes/plan.md');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('oversized single selection')) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await userEvent.click(composer());
    await userEvent.keyboard('{ArrowDown}{ArrowDown}{End} oversized single selection');
    const middleParagraph = composer().querySelectorAll('p')[1] ?? expect.unreachable('middle p');
    act(() => {
      const range = document.createRange();
      range.selectNodeContents(middleParagraph);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
    await userEvent.keyboard('{Backspace}');
    expect(composer().querySelectorAll('p')[1]?.textContent).toBe('');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))?.doc).toEqual({
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'First' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'Third' }] },
    ],
  });
  expect(savedText(info.threadId)).not.toContain('notes/plan.md');
});

async function deleteSpaceAfterMiddleMention(
  threadId: string,
  oversizedText: string,
): Promise<() => number> {
  const doc: JSONContent = {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'First' }] },
      {
        type: 'paragraph',
        content: [
          { type: 'composerMention', attrs: { path: 'notes/plan.md', label: 'Plan' } },
          { type: 'text', text: ' ' },
        ],
      },
      { type: 'paragraph', content: [{ type: 'text', text: 'Third' }] },
    ],
  };
  await act(async () => stageThreadDraftContent(threadId, { doc, attachments: [] }));
  await act(() => vi.runOnlyPendingTimersAsync());
  expect(savedText(threadId)).toContain('notes/plan.md');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes(oversizedText)) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  await clickWithPointer(composer());
  await userEvent.keyboard(`{ArrowDown}{ArrowDown}{End} ${oversizedText}`);
  const middleParagraph = composer().querySelectorAll('p')[1] ?? expect.unreachable('middle p');
  const spaceNode = middleParagraph.lastChild ?? expect.unreachable('space node');
  act(() => window.getSelection()?.collapse(spaceNode, 1));
  await userEvent.keyboard('{Backspace}');
  expect(refusals).toBe(0);
  return () => refusals;
}

async function removeMiddleMention(): Promise<void> {
  await act(() =>
    clickWithPointer(screen.getByRole('button', { name: 'Remove Plan from context' })),
  );
  expect(composer().querySelectorAll('p')[1]?.textContent).toBe('');
}

test('deleting the trailing space first and then removing the middle mention before autosave keeps the surrounding paragraphs', async () => {
  showBrain('Atlas');
  const { threadId } = mountSentChat();
  useControlledTime();
  const refusals = await deleteSpaceAfterMiddleMention(threadId, 'oversized space first');
  await removeMiddleMention();
  expect(refusals()).toBe(0);

  await act(() => vi.runOnlyPendingTimersAsync());

  expect(refusals()).toBeGreaterThan(0);
  expect(loadStoredThreadDraft(threadDraftPlace(threadId, getShownBrain()))?.doc).toEqual({
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'First' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'Third' }] },
    ],
  });
});

test('an autosave refused after only the trailing space of a middle mention was deleted withdraws the saved draft', async () => {
  showBrain('Atlas');
  const { threadId } = mountSentChat();
  useControlledTime();
  const refusals = await deleteSpaceAfterMiddleMention(threadId, 'oversized space saved');

  await act(() => vi.runOnlyPendingTimersAsync());

  expect(refusals()).toBeGreaterThan(0);
  expect(loadStoredThreadDraft(threadDraftPlace(threadId, getShownBrain()))).toBeNull();

  const refusalsBeforeRemoval = refusals();
  await removeMiddleMention();
  await act(() => vi.runOnlyPendingTimersAsync());

  expect(refusals()).toBeGreaterThan(refusalsBeforeRemoval);
  expect(loadStoredThreadDraft(threadDraftPlace(threadId, getShownBrain()))).toBeNull();
});

test('two queued older peer storage events arriving after a capacity eviction still allow text recovery', async () => {
  showBrain('Atlas');
  const suppressLocalEvent = (event: Event) => event.stopImmediatePropagation();
  window.addEventListener('ok:thread-draft-pruned', suppressLocalEvent);
  onTestFinished(() => window.removeEventListener('ok:thread-draft-pruned', suppressLocalEvent));
  const deferChannel = vi
    .spyOn(BroadcastChannel.prototype, 'postMessage')
    .mockImplementation(() => {});
  onTestFinished(() => deferChannel.mockRestore());

  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Survive two queued older events');
  const place =
    threadDraftPlace(info.threadId, getShownBrain()) ?? expect.unreachable('a brain is shown');
  const key =
    Object.keys(localStorage).find((name) => name.includes(info.threadId)) ??
    expect.unreachable('stored key');
  const ownedSavedAt = (
    JSON.parse(localStorage.getItem(key) ?? expect.unreachable('stored raw')) as {
      readonly savedAt: number;
    }
  ).savedAt;

  const baseNow = ownedSavedAt + 1_000;
  for (let index = 0; index < KEPT_THREAD_DRAFTS; index += 1) {
    saveStoredThreadDraft(
      { scope: place.scope, threadId: `two-older-prune-${index}` },
      {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: `to ${index}` }] }],
      },
      { now: baseNow + index },
    );
  }
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();

  const firstOlderRaw = JSON.stringify({
    savedAt: ownedSavedAt - 20_000,
    doc: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Earlier peer 1' }] }],
    },
  });
  const secondOlderRaw = JSON.stringify({
    savedAt: ownedSavedAt - 10_000,
    doc: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Earlier peer 2' }] }],
    },
  });
  window.dispatchEvent(
    new StorageEvent('storage', { key, newValue: firstOlderRaw, storageArea: localStorage }),
  );
  window.dispatchEvent(
    new StorageEvent('storage', { key, newValue: secondOlderRaw, storageArea: localStorage }),
  );

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    keyArg: string,
    value: string,
  ) {
    if (value.includes(billingPassage.data)) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, keyArg, value);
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
  expect(savedText(info.threadId)).toContain('Survive two queued older events');
});

test('a live peer replacement with a lower wall-clock timestamp still invalidates the stale tab even if cleared later', async () => {
  showBrain('Atlas');
  const suppressLocalEvent = (event: Event) => event.stopImmediatePropagation();
  window.addEventListener('ok:thread-draft-pruned', suppressLocalEvent);
  onTestFinished(() => window.removeEventListener('ok:thread-draft-pruned', suppressLocalEvent));

  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Before clock jump');
  const place =
    threadDraftPlace(info.threadId, getShownBrain()) ?? expect.unreachable('a brain is shown');
  const key =
    Object.keys(localStorage).find((name) => name.includes(info.threadId)) ??
    expect.unreachable('stored key');

  const ownedSavedAt = (
    JSON.parse(localStorage.getItem(key) ?? expect.unreachable('stored raw')) as {
      readonly savedAt: number;
    }
  ).savedAt;

  const observer = new BroadcastChannel('ok:thread-draft-pruned');
  const delivered = new Promise<void>((resolve) => {
    observer.onmessage = (event: MessageEvent<{ readonly key?: string }>) => {
      if (event.data.key === key) resolve();
    };
  });
  onTestFinished(() => observer.close());

  const baseNow = ownedSavedAt + 1_000;
  for (let index = 0; index < KEPT_THREAD_DRAFTS; index += 1) {
    saveStoredThreadDraft(
      { scope: place.scope, threadId: `clock-prune-${index}` },
      {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: `cp ${index}` }] }],
      },
      { now: baseNow + index },
    );
  }
  saveStoredThreadDraft(
    place,
    {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Peer after clock back' }] }],
    },
    { now: ownedSavedAt - 60_000 },
  );
  const peerLowerTsRaw = localStorage.getItem(key) ?? expect.unreachable('peer lower ts raw');
  window.dispatchEvent(
    new StorageEvent('storage', { key, newValue: peerLowerTsRaw, storageArea: localStorage }),
  );
  forgetStoredThreadDraft(place);
  window.dispatchEvent(
    new StorageEvent('storage', { key, newValue: null, storageArea: localStorage }),
  );
  await delivered;

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    keyArg: string,
    value: string,
  ) {
    if (value.includes(billingPassage.data)) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, keyArg, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () =>
      stageThreadDraftContent(info.threadId, { attachments: [billingPassage] }),
    );
    window.dispatchEvent(new PageTransitionEvent('pagehide'));
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
});

test('explicitly clearing an evicted thread removes its persisted eviction marker and blocks stale recovery on exit', async () => {
  showBrain('Atlas');
  const suppressLocalEvent = (event: Event) => event.stopImmediatePropagation();
  window.addEventListener('ok:thread-draft-pruned', suppressLocalEvent);
  onTestFinished(() => window.removeEventListener('ok:thread-draft-pruned', suppressLocalEvent));
  const deferChannel = vi
    .spyOn(BroadcastChannel.prototype, 'postMessage')
    .mockImplementation(() => {});
  onTestFinished(() => deferChannel.mockRestore());

  const info = mountSentChat();
  await typeAndSave(info.threadId, 'Evicted then explicitly cleared');
  const place =
    threadDraftPlace(info.threadId, getShownBrain()) ?? expect.unreachable('a brain is shown');

  const setItem = Storage.prototype.setItem;
  let refusals = 0;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    keyArg: string,
    value: string,
  ) {
    if (value.includes(billingPassage.data)) {
      refusals += 1;
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    setItem.call(this, keyArg, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () =>
      stageThreadDraftContent(info.threadId, { attachments: [billingPassage] }),
    );
    const baseNow = Date.now() + 1_000;
    for (let index = 0; index < KEPT_THREAD_DRAFTS; index += 1) {
      saveStoredThreadDraft(
        { scope: place.scope, threadId: `clear-evicted-${index}` },
        {
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: `ce ${index}` }] }],
        },
        { now: baseNow + index },
      );
    }
    expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
    forgetStoredThreadDraft(place);
    window.dispatchEvent(new PageTransitionEvent('pagehide'));
  } finally {
    vi.useRealTimers();
  }

  expect(refusals).toBeGreaterThan(0);
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))).toBeNull();
});

test('oversized typed text after removing one of two saved passages still preserves the remaining saved passage', async () => {
  showBrain('Atlas');
  const info = mountSentChat();
  await addPassageAndSave(info.threadId, notedPassage);
  await addPassageAndSave(info.threadId, billingPassage);
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))?.passages).toEqual(
    [notedPassage, billingPassage],
  );

  const setItem = Storage.prototype.setItem;
  const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (value.includes('Too large to fit'))
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    setItem.call(this, key, value);
  });
  onTestFinished(() => refuse.mockRestore());

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(() =>
      clickWithPointer(screen.getByRole('button', { name: /Remove the passage from .*billing/ })),
    );
    expect(
      loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))?.passages,
    ).toEqual([notedPassage, billingPassage]);
    await userEvent.click(composer());
    await userEvent.keyboard('Too large to fit');
    expect(composer().textContent).toContain('Too large to fit');
    await act(() => vi.runOnlyPendingTimersAsync());
  } finally {
    vi.useRealTimers();
  }

  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))?.passages).toEqual(
    [notedPassage],
  );
  relaunch(info);
  await waitFor(() => expect(readThreadDraft(info.threadId)?.attachments).toEqual([notedPassage]));
});

test('a refused save after another tab updated the shared draft keeps the other tab’s text and shared passage', async () => {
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

  expect(savedText(info.threadId)).toContain('Tab two updated');
  expect(loadStoredThreadDraft(threadDraftPlace(info.threadId, getShownBrain()))?.passages).toEqual(
    [notedPassage],
  );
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
