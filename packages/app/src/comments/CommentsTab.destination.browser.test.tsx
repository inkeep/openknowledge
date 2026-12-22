import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import type { LocalApiOutputs } from '@inkeep/openknowledge-core/local-api';
import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { localApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { emitOpenThread } from './thread-bus';
import type { CommentsSnapshot } from './v1-store';

let snapshot: CommentsSnapshot;
const revealComment = vi.fn();
let editor: Editor;
let host: HTMLDivElement;
vi.doMock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({
    activeProvider: { configuration: { name: 'notes/current' } },
    principal: { id: 'principal-me' },
    principalState: { kind: 'known', principal: { id: 'principal-me' } },
    recycleDocument: () => {},
  }),
}));

vi.doMock('./document-id', () => ({ useCommentDocumentId: () => 'doc-1' }));

vi.doMock('./v1-store', () => ({
  currentCommentsScope: (docId: string | null) => ({ workspaceId: 'workspace-1', docId }),
  useCommentThreads: () => snapshot,
  useCommentsListLiveness: () => 'live',
  useDeletedCommentThreadIds: () => [],
}));

vi.doMock('./reveal-comment', () => ({ revealComment }));

vi.doMock('./v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-client')>()),
  readCommentThread: async (threadId: string) => ({
    ok: true as const,
    value: {
      ...thread(threadId, 'doc-2', 'guides/other'),
      passage: { kind: 'current' as const, text: 'the tofu' },
    },
  }),
}));

const { CommentsTab } = await import('./CommentsTab');
const { setCommentsAvailable } = await import('./provider');
const { loadMentionPeople, __resetMentionDirectoryForTests } = await import(
  '@/editor/mentions/mention-discovery'
);
await import('./V1CommentsPanel');

function thread(threadId: string, docId: string, documentPath: string): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: threadId,
    documentId: docId,
    path: `${documentPath}.md`,
    target: { kind: 'text', quote: 'the tofu', prefix: '', suffix: '' },
    visibility: 'shared',
    createdBy: { id: 'principal-me', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(1000).toISOString(),
    updatedAt: null,
    passage: null,
    messages: [
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: docId,
        id: `message-${threadId}`,
        threadId,
        createdBy: { id: 'principal-me', name: '', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: `${threadId} body`,
        createdAt: new Date(1000).toISOString(),
        updatedAt: null,
      },
    ],
  };
}

function renderTab(onDestinationComplete: (target: HTMLElement) => void) {
  renderWithI18n(
    <CommentsTab documentPath="notes/current" onDestinationComplete={onDestinationComplete} />,
  );
}

beforeEach(async () => {
  snapshot = {
    status: 'ready',
    threads: [
      thread('here', 'doc-1', 'notes/current'),
      thread('elsewhere', 'doc-2', 'guides/other'),
    ],
    refreshing: false,
    failure: null,
  };
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    if (method !== 'GET' || localApiRoute(input) !== 'comments/mention-candidates')
      return beneath(input, init);
    return Response.json({
      items: [],
      nextCursor: null,
      people: [],
      peopleComplete: true,
    } satisfies LocalApiOutputs['comments']['mentionCandidates']['list']);
  });
  host = document.createElement('div');
  document.body.append(host);
  editor = new Editor({ element: host, extensions: [StarterKit], content: '<p>the tofu</p>' });
  registerEditor('notes/current', editor);
  revealComment.mockReset();
  setCommentsAvailable(true);
  await loadMentionPeople();
});

afterEach(() => {
  cleanup();
  emitOpenThread(null);
  setCommentsAvailable(false);
  __resetMentionDirectoryForTests();
  unregisterEditor('notes/current', editor);
  editor.destroy();
  host.remove();
  vi.unstubAllGlobals();
});

describe('Cloud comment jumps settle the document panel destination', () => {
  test('a jump to a thread in the open document reports the editor as its destination', async () => {
    const onDestinationComplete = vi.fn();
    renderTab(onDestinationComplete);

    fireEvent.click(await screen.findByTestId('comment-thread-here'));

    expect(onDestinationComplete).toHaveBeenCalledWith(editor.view.dom);
  });

  test('a jump to a thread in another document reports its destination once it lands', async () => {
    const landed = document.createElement('div');
    let complete: ((target: HTMLElement) => void) | undefined;
    revealComment.mockImplementation(
      (input: { onDestinationComplete?: (target: HTMLElement) => void }) => {
        complete = input.onDestinationComplete;
      },
    );
    const onDestinationComplete = vi.fn();
    renderTab(onDestinationComplete);
    fireEvent.click(await screen.findByTestId('panel-scope-project'));
    const elsewhere = await screen.findByTestId('comment-thread-elsewhere');
    await within(elsewhere).findByText('“the tofu”');

    fireEvent.click(elsewhere);

    expect(revealComment).toHaveBeenCalledTimes(1);
    expect(onDestinationComplete).not.toHaveBeenCalled();
    if (!complete) throw new Error('Missing cross-document destination callback');
    complete(landed);
    expect(onDestinationComplete).toHaveBeenCalledWith(landed);
  });
});
