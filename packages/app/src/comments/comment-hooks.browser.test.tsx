import type { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core';
import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { DeviceBrainIdSchema, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  connectThreads,
  framesOf,
  resetThreadView,
} from '@/components/acp/thread-view-socket.test-helper';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { claimCommentAgentLaunch, recordCommentAgentChat } from './comment-agent-launches';
import { useCommentDocumentId } from './document-id';
import { setCommentsAvailable, useCommentsAvailable } from './provider';
import { useCardAction } from './use-card-action';
import { useCommentAgentRequests } from './use-comment-agent-requests';
import {
  currentCommentsScope,
  refreshCommentThreads,
  showCommentThreadChange,
  useCommentThreads,
  useDeletedCommentThreadIds,
} from './v1-store';

const { listCommentThreads } = vi.hoisted(() => ({
  listCommentThreads: vi.fn<typeof import('./v1-client').listCommentThreads>(),
}));

vi.mock('./v1-client', () => ({ listCommentThreads }));

function thread(docId: string): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: `thread-of-${docId}`,
    documentId: docId,
    target: { kind: 'text', quote: null, prefix: null, suffix: null },
    visibility: 'shared',
    createdBy: { id: 'principal-1', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(1000).toISOString(),
    updatedAt: null,
    path: null,
    passage: null,
    messages: [],
  };
}

function Threads({ docId }: { docId: string }) {
  const { status, threads } = useCommentThreads(docId);
  return <output aria-label="threads">{[status, ...threads.map(({ id }) => id)].join(' ')}</output>;
}

function DeletedThreads() {
  return <output aria-label="deleted threads">{useDeletedCommentThreadIds().join(',')}</output>;
}

function shown(name: 'threads' | 'deleted threads'): string | null {
  return screen.getByRole('status', { name }).textContent;
}

beforeEach(() => {
  setBrowserBrainId('project-1');
  listCommentThreads.mockImplementation(async ({ documentId }) => ({
    ok: true,
    value: [thread(documentId ?? 'project')],
  }));
});

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  listCommentThreads.mockReset();
  setBrowserBrainId(null);
});

test('a reader shows its document, then the next one, and hears a refresh asked for elsewhere', async () => {
  const view = render(<Threads docId="doc-1" />);
  await waitFor(() => expect(shown('threads')).toBe('ready thread-of-doc-1'));

  view.rerender(<Threads docId="doc-2" />);
  await waitFor(() => expect(shown('threads')).toBe('ready thread-of-doc-2'));

  listCommentThreads.mockResolvedValue({
    ok: false,
    reason: 'unavailable',
    status: 503,
    source: 'api',
  });
  await act(async () => {
    await refreshCommentThreads(currentCommentsScope('doc-2'));
  });
  expect(shown('threads')).toBe('error thread-of-doc-2');
});

test('a card that goes away stops waiting for the list to show its change', async () => {
  const waits: AbortSignal[] = [];
  const { result, unmount } = renderHook(() => useCardAction());
  act(() =>
    result.current.run('resolve', async () => ({
      kind: 'unconfirmed',
      listed: (signal) => {
        waits.push(signal);
        return new Promise(() => {});
      },
    })),
  );
  await waitFor(() => expect(waits.map(({ aborted }) => aborted)).toEqual([false]));

  unmount();

  expect(waits.map(({ aborted }) => aborted)).toEqual([true]);
});

test.each(['applied', 'unconfirmed'] as const)(
  'a deleted thread is named for the outbox from the moment the delete shows until the server refuses it or the list still has it, and once %s and gone from the list, while its brain is shown',
  async (answer) => {
    render(
      <>
        <Threads docId="doc-1" />
        <DeletedThreads />
      </>,
    );
    await waitFor(() => expect(shown('threads')).toBe('ready thread-of-doc-1'));
    const deleting = () => {
      let change: ReturnType<typeof showCommentThreadChange> | undefined;
      act(() => {
        change = showCommentThreadChange(currentCommentsScope('doc-1'), thread('doc-1'), {
          kind: 'delete-thread',
        });
      });
      expect(shown('deleted threads')).toBe('thread-of-doc-1');
      return change ?? expect.unreachable('the change was shown');
    };

    const refused = deleting();
    act(() => refused.failed());
    expect(shown('deleted threads')).toBe('');

    const stillListed = deleting();
    act(() => stillListed.answered('unconfirmed'));
    await waitFor(() => expect(shown('threads')).toBe('ready thread-of-doc-1'));
    expect(shown('deleted threads')).toBe('');

    listCommentThreads.mockResolvedValue({ ok: true, value: [] });
    const confirmed = deleting();
    act(() => confirmed.answered(answer));
    await act(async () => {
      await confirmed.listed(new AbortController().signal);
    });
    expect(shown('threads')).toBe('ready');
    expect(shown('deleted threads')).toBe('thread-of-doc-1');

    act(() => switchBrainScope(getBrainScope()));
    expect(shown('deleted threads')).toBe('');
  },
);

test('comments appear on a mounted page once its server says it serves them', () => {
  const { result } = renderHook(useCommentsAvailable);
  expect(result.current).toBe(false);

  act(() => setCommentsAvailable(true));

  expect(result.current).toBe(true);
});

test('a mounted page learns the stable id of its document when the connection brings it', () => {
  const document = new Y.Doc();
  const { result } = renderHook(() => useCommentDocumentId({ document } as HocuspocusProvider));
  expect(result.current).toBeNull();

  act(() => document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, 'doc-stable'));

  expect(result.current).toBe('doc-stable');
  document.destroy();
});

test('the agent chats a mounted comment follows are those of the brain shown, as they change', async () => {
  const show = (id: string) => {
    const brainId = parseDeviceBrainId(id) ?? expect.unreachable('the brain id parses');
    switchBrainScope({ brainPath: `/this-device/${brainId}` });
    enterBrain({ brain: { host: 'device', brainId }, server: 'http://127.0.0.1:4321' });
  };
  const tell = (frame: unknown) => getAgentThreadClient().receiveServerFrame(JSON.stringify(frame));
  const startChat = async (chatId: string): Promise<ThreadInfo> => {
    const launch = {
      threadId: crypto.randomUUID(),
      requestMessageId: crypto.randomUUID(),
      agentId: 'held',
    };
    await claimCommentAgentLaunch(launch);
    await recordCommentAgentChat(launch, { chatId, sinceSeq: -1 });
    const info: ThreadInfo = {
      threadId: chatId,
      agent: { source: 'custom', id: 'held', name: 'Held' },
      title: chatId,
      status: 'running',
      createdAt: 1,
      lastActivityAt: 1,
      lastSeq: -1,
    };
    tell({ op: 'threads', threads: [info] });
    return info;
  };
  const other = 'ab8bb5a9-6e4e-452f-9b52-d7962ad7f3da';
  show(other);
  const second = await startChat('second-chat');
  show('588e5d17-b174-4c99-a633-333e93532dc0');
  await startChat('first-chat');
  const { result } = renderHook(() => useCommentAgentRequests(true));
  const followed = () => result.current.map(({ chatId, state }) => [chatId, state]);
  await waitFor(() => expect(followed()).toEqual([['first-chat', 'working']]));

  act(() => show(other));
  await waitFor(() => expect(followed()).toEqual([['second-chat', 'working']]));
  act(() => tell({ op: 'info', info: { ...second, status: 'awaiting_permission' } }));

  expect(followed()).toEqual([['second-chat', 'needs-you']]);
});

test('a request that reopens a closed chat points to that chat once the chat asks for an approval', async () => {
  const tell = (frame: unknown) => getAgentThreadClient().receiveServerFrame(JSON.stringify(frame));
  const launch = {
    threadId: crypto.randomUUID(),
    requestMessageId: crypto.randomUUID(),
    agentId: 'codex-acp',
  };
  await claimCommentAgentLaunch(launch);
  const closed: ThreadInfo = {
    threadId: 'closed-chat',
    agent: { source: 'registry', id: 'codex-acp', name: 'Codex' },
    title: 'Codex',
    status: 'exited',
    archived: true,
    commentThreadId: launch.threadId,
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: -1,
  };
  tell({ op: 'threads', threads: [closed] });
  const { result } = renderHook(() => useCommentAgentRequests(true));
  const followed = () => result.current.map(({ chatId, state }) => [chatId, state]);
  await waitFor(() => expect(followed()).toEqual([[null, 'working']]));

  const reopened = { ...closed, archived: false };
  act(() => tell({ op: 'info', info: { ...reopened, status: 'spawning' } }));
  expect(followed()).toEqual([[null, 'working']]);
  act(() => tell({ op: 'info', info: { ...reopened, status: 'awaiting_permission' } }));
  expect(followed()).toEqual([['closed-chat', 'needs-you']]);
  act(() => tell({ op: 'info', info: { ...reopened, status: 'spawning' } }));
  expect(followed()).toEqual([[null, 'working']]);
});

test('a pending chat lookup cannot prevent another brain from asking for its missing chat', async ({
  onTestFinished,
}) => {
  onTestFinished(resetThreadView);
  for (const count of [1, 2]) {
    switchBrainScope({ brainPath: null });
    const brainId = DeviceBrainIdSchema.parse(`0195ca00-0000-7000-8000-00000000000${count}`);
    enterBrain({ brain: { host: 'device', brainId }, server: location.origin });
    connectThreads([]);
    const client = getAgentThreadClient();
    onTestFinished(() => {
      client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [] }));
      client.setUrl(null);
    });
    const launch = {
      threadId: crypto.randomUUID(),
      requestMessageId: crypto.randomUUID(),
      agentId: 'held',
    };
    await claimCommentAgentLaunch(launch);
    await recordCommentAgentChat(launch, { chatId: crypto.randomUUID(), sinceSeq: -1 });
    renderHook(() => useCommentAgentRequests(true));
    await waitFor(() => expect(framesOf('list')).toHaveLength(count));
    cleanup();
  }
});
