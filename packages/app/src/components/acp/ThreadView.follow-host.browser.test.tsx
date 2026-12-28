import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { threadAgentSessionId } from '@inkeep/openknowledge-core/types/awareness';
import { act, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { documentIndexOf } from '@/editor/document-index';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { subscribeRoute } from '@/lib/app-route';
import { AgentFollowHost } from '@/presence/AgentFollowHost';
import {
  type AgentFollowRequest,
  isFollowingAgent,
  mayFollowAgentEdit,
  requestAgentFollow,
  subscribeToAgentFollowRequests,
} from '@/presence/follow-target-store';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { ThreadView } from './ThreadView';
import {
  connectThreads,
  dropThreadSocket,
  echoThread,
  framesOf,
  mountThread,
  nextFrame,
  receive,
  resetThreadView,
  showThread,
  typeDraft,
} from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', async () => {
  const { useSyncExternalStore } = await import('react');
  const { documentPathFromHash, hashFromDocOrArtifactName } = await import('@/lib/doc-hash');
  const { currentDocumentIndex } = await import('@/editor/page-list-cache');
  const { subscribeRoute } = await import('@/lib/app-route');
  const useDocumentContext = () => ({
    systemProvider: null,
    activePath: useSyncExternalStore(subscribeRoute, () =>
      documentPathFromHash(window.location.hash, currentDocumentIndex()),
    ),
    openDocument: (documentPath: string) =>
      window.location.assign(hashFromDocOrArtifactName(documentPath)),
    readOnlyDocument: undefined,
  });
  return { useDocumentContext, useOptionalDocumentContext: useDocumentContext };
});

afterEach(() => {
  resetThreadView();
  __resetPageListCacheForTests();
  history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
});

const agentWrite = (toolCallId: string, documentPath: string): ThreadEvent => ({
  kind: 'session_update',
  update: {
    sessionUpdate: 'tool_call',
    toolCallId,
    title: 'Write',
    kind: 'edit',
    status: 'completed',
    rawInput: { docName: documentPath },
    _meta: { claudeCode: { toolName: 'mcp__open-knowledge__write' } },
  },
  ts: 3,
});

test("a chat's own page changes keep the follow that its message started", async () => {
  setPageListCache({
    pages: new Set(['notes/one.md', 'notes/two.md']),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    documentIndex: documentIndexOf(
      new Set([storedDocumentPath('notes/one.md'), storedDocumentPath('notes/two.md')]),
      true,
    ),
  });
  const info = echoThread({
    agent: { id: 'claude-acp', source: 'registry', name: 'Claude' },
    status: 'running',
    lastSeq: 1,
  });
  mountThread(info, [
    { kind: 'user_message', content: 'Update the notes', ts: 1 },
    { kind: 'turn_started', ts: 2 },
  ]);
  renderWithI18n(<AgentFollowHost />);
  const agent = threadAgentSessionId(info.threadId);
  act(() => requestAgentFollow({ agentId: agent, name: 'Claude' }));
  expect(isFollowingAgent(agent)).toBe(true);

  const moved = new Promise<void>((resolve) => onTestFinished(subscribeRoute(() => resolve())));
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 2,
    events: [agentWrite('w1', 'notes/one.md')],
  });
  expect(window.location.hash).toBe('#/notes/one.md');
  await act(async () => {
    await moved;
  });

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 3,
    events: [agentWrite('w2', 'notes/two.md')],
  });

  expect(window.location.hash).toBe('#/notes/two.md');
  expect(isFollowingAgent(agent)).toBe(true);

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 4,
    events: [{ kind: 'turn_ended', stopReason: 'end_turn', ts: 4 }],
  });

  expect(isFollowingAgent(agent), 'a follow you started yourself outlives the turn').toBe(true);
});

test.each(['mouse', 'keyboard'])(
  'quoting a reply by %s keeps following the agent',
  async (input) => {
    const info = echoThread({ lastSeq: 0 });
    mountThread(info, [
      {
        kind: 'session_update',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Ready' } },
        ts: 1,
      },
    ]);
    renderWithI18n(<AgentFollowHost />);
    const agent = threadAgentSessionId(info.threadId);
    act(() => requestAgentFollow({ agentId: agent, name: 'Echo' }));
    expect(isFollowingAgent(agent)).toBe(true);
    window.getSelection()?.selectAllChildren(await screen.findByText('Ready'));
    const add = await screen.findByRole('button', { name: 'Add to chat' });
    if (input === 'mouse') await userEvent.click(add);
    else await userEvent.keyboard('{Tab}{Enter}');
    await vi.waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Message Echo' })).toHaveTextContent('> Ready'),
    );
    expect(isFollowingAgent(agent)).toBe(true);
  },
);

async function sendAcrossTabs() {
  const a = echoThread({ title: 'First' });
  const b = echoThread({ title: 'Second' });
  const threads = [a, b];
  connectThreads(threads);
  await receive({
    op: 'threads',
    threads,
    attachmentCapabilities: {
      pathOnly: true,
      maxFrameBytes: 1024 * 1024,
      sendAcknowledgements: true,
    },
  });
  const tabs = (shown: ThreadInfo) => (
    <>
      <AgentFollowHost />
      {threads.map((info) => (
        <div key={info.threadId} hidden={info !== shown}>
          <ThreadView info={info} active={info === shown} />
        </div>
      ))}
    </>
  );
  const { rerender } = renderWithI18n(tabs(a));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const composer = page.getByRole('textbox', { name: 'Message Echo' });
  composer.element().focus();
  await userEvent.keyboard('First question{Enter}');
  await expect.poll(() => framesOf('prompt')).toHaveLength(1);
  rerender(tabs(b));
  composer.element().focus();
  await userEvent.keyboard('Second question{Enter}');
  await expect.poll(() => framesOf('prompt')).toHaveLength(2);
  const [first, second] = framesOf('prompt');
  if (!first?.reqId || !second?.reqId) throw new Error('Missing prompt request ID');
  expect(framesOf('prompt').map((frame) => frame.threadId)).toEqual([a.threadId, b.threadId]);
  return {
    first: first.reqId,
    second: second.reqId,
    composer,
    showFirst: () => rerender(tabs(a)),
    agent: threadAgentSessionId(b.threadId),
  };
}

test('a late acceptance in another tab cannot take follow, focus or the new draft', async () => {
  const { first, second, composer, showFirst, agent } = await sendAcrossTabs();
  await receive({ op: 'message_accepted', reqId: second });
  expect(isFollowingAgent(agent)).toBe(true);
  composer.element().focus();
  await userEvent.keyboard('Next draft');
  await receive({ op: 'message_accepted', reqId: first });
  expect(isFollowingAgent(agent)).toBe(true);
  await expect.element(composer).toHaveFocus();
  await expect.element(composer).toHaveTextContent('Next draft');
  showFirst();
  await expect.element(composer).toHaveTextContent('');
  expect(framesOf('prompt')).toHaveLength(2);
});

test('returning to the first tab does not revive a stale request to follow its agent', async () => {
  const { first, second, showFirst, agent, composer } = await sendAcrossTabs();
  await receive({ op: 'message_accepted', reqId: second });
  showFirst();
  await receive({ op: 'message_accepted', reqId: first });
  await expect.element(composer).toHaveTextContent('');
  expect(isFollowingAgent(agent)).toBe(true);
});

test('an ambiguous disconnect keeps both drafts and warns before sending again', async () => {
  const { composer, showFirst } = await sendAcrossTabs();
  await dropThreadSocket(1009);
  const alert = page.getByRole('alert');
  const warning =
    'Your message may already have been sent. Check the chat before you send it again.';
  await expect.element(alert).toHaveTextContent(warning);
  await expect.element(composer).toHaveTextContent('Second question');
  showFirst();
  await expect.element(alert).toHaveTextContent(warning);
  await expect.element(composer).toHaveTextContent('First question');
  expect(framesOf('prompt')).toHaveLength(2);
});

test('a message held while the agent starts cannot follow on a later visit', async () => {
  const info = echoThread({ status: 'spawning' });
  const follow = vi.fn();
  onTestFinished(subscribeToAgentFollowRequests(follow));
  mountThread(info);
  await typeDraft(info.threadId, 'Go');
  await userEvent.click(screen.getByTestId('agent-thread-send'));
  await screen.findByTestId('agent-thread-send-held');
  showThread(info.threadId, false);
  showThread(info.threadId, true);
  await receive({ op: 'info', info: { ...info, status: 'ready' } });
  await receive({ op: 'message_accepted', reqId: await nextFrame('prompt', 1) });
  await expect.element(page.getByRole('textbox', { name: 'Message Echo' })).toHaveTextContent('');
  expect(follow).not.toHaveBeenCalled();
});

test('a message sent to an archived chat follows its agent once the chat resumes', async () => {
  const requests: AgentFollowRequest[] = [];
  onTestFinished(subscribeToAgentFollowRequests((request) => requests.push(request)));
  const info = echoThread({ status: 'exited', archived: true, resumable: true });
  mountThread(info);

  await typeDraft(info.threadId, 'Go');
  await userEvent.click(screen.getByTestId('agent-thread-send'));
  const resume = await nextFrame('resume', 1);
  expect(requests).toEqual([]);
  await receive({
    op: 'resumed',
    reqId: resume,
    info: { ...info, status: 'running', archived: false },
  });

  await vi.waitFor(() =>
    expect(requests).toEqual([{ agentId: threadAgentSessionId(info.threadId), name: 'Echo' }]),
  );
});

async function sendMessage(info: ThreadInfo, text: string): Promise<void> {
  await typeDraft(info.threadId, text);
  await userEvent.click(screen.getByTestId('agent-thread-send'));
  const prompt = await nextFrame('prompt', 1);
  await receive({ op: 'message_accepted', reqId: prompt });
}

async function runTurn(info: ThreadInfo, text: string): Promise<void> {
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 0,
    events: [
      { kind: 'user_message', content: text, ts: 1 },
      { kind: 'turn_started', ts: 2 },
    ],
  });
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: 2,
    events: [{ kind: 'turn_ended', stopReason: 'end_turn', ts: 3 }],
  });
}

test("a follow that sending a message started ends with the agent's turn, and its next edit can follow it again", async () => {
  const info = echoThread({});
  mountThread(info);
  renderWithI18n(<AgentFollowHost />);
  const agent = threadAgentSessionId(info.threadId);

  await sendMessage(info, 'Go');
  await vi.waitFor(() => expect(isFollowingAgent(agent)).toBe(true));
  await runTurn(info, 'Go');

  await vi.waitFor(() => expect(isFollowingAgent(agent)).toBe(false));
  expect(mayFollowAgentEdit(agent)).toBe(true);
});
