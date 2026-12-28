import type { CommentThread, CommentThreadPassage } from '@inkeep/openknowledge-core/comments-api';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { CommentsResult } from './v1-client';
import type { CommentsSnapshot } from './v1-store';

const fixture = vi.hoisted(() => ({
  snapshot: null as unknown as CommentsSnapshot,
  refresh: vi.fn(),
  read: vi.fn(),
}));

vi.mock('./use-comment-draft', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./use-comment-draft')>()),
  useCommentDraftScope: () => null,
}));
vi.mock('./comment-draft-repository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./comment-draft-repository')>()),
  listCommentOutboxEntries: async () => ({ records: [], unreadable: [] }),
  listCommentAnchorCleanups: async () => [],
  subscribeCommentDraftChanges: () => () => {},
}));
vi.mock('./v1-store', () => ({
  currentCommentsScope: (docId: string | null) => ({ workspaceId: 'workspace-1', docId }),
  refreshCommentThreads: fixture.refresh,
  useCommentThreads: () => fixture.snapshot,
  useCommentsListLiveness: () => 'live',
  useDeletedCommentThreadIds: () => [],
}));
vi.mock('./v1-client', () => ({
  deleteCommentThread: vi.fn(),
  updateCommentThread: vi.fn(),
  deleteCommentMessage: vi.fn(),
  readCommentThread: fixture.read,
  replyToCommentThread: vi.fn(),
}));
vi.mock('./thread-bus', () => ({
  emitOpenThread: () => {},
  toggleThread: () => {},
  forgetThread: () => {},
  getThreadCardFocusRequest: () => null,
  pointAtThread: () => {},
  releaseThread: () => {},
  subscribeOpenThread: () => () => {},
  takeThreadCardFocusRequest: () => false,
  useOpenThread: () => null,
}));

import { emitDocPersisted, emitDocumentsChanged } from '@/lib/documents-events';
import { V1CommentsPanel } from './V1CommentsPanel';

function thread(
  threadId: string,
  createdAt: number,
  passage?: CommentThreadPassage,
  place: { documentId: string; path: string } = { documentId: 'doc-1', path: 'notes.md' },
): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: threadId,
    ...place,
    target: { kind: 'text', quote: `${threadId} quote`, prefix: null, suffix: null },
    visibility: 'shared',
    createdBy: { id: 'principal-me', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(createdAt).toISOString(),
    updatedAt: null,
    messages: [
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: place.documentId,
        id: `message-${threadId}`,
        threadId,
        createdBy: { id: 'principal-me', name: '', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: `${threadId} body`,
        createdAt: new Date(createdAt).toISOString(),
        updatedAt: null,
      },
    ],
    passage: passage ?? null,
  };
}

const current = (text: string): CommentThreadPassage => ({ kind: 'current', text });
const lost: CommentThreadPassage = { kind: 'lost', reason: null };
const COULD_NOT_LOAD = "The commented text couldn't be loaded.";

function answer(threadId: string, passage?: CommentThreadPassage): CommentsResult<CommentThread> {
  return { ok: true, value: thread(threadId, 0, passage) };
}

const unavailable = {
  ok: false,
  reason: 'unavailable',
  status: null,
  source: 'client',
} as const;

function setThreads(threads: readonly CommentThread[]) {
  fixture.snapshot = { status: 'ready', threads, refreshing: false, failure: null };
}

function panel({
  editor = null,
  view = 'doc',
}: {
  editor?: Editor | null;
  view?: 'doc' | 'project';
} = {}) {
  return (
    <V1CommentsPanel
      docId="doc-1"
      documentPath="notes.md"
      editor={editor}
      principalId="principal-me"
      view={view}
    />
  );
}

function card(threadId: string): HTMLElement {
  return screen.getByTestId(`comment-thread-${threadId}`);
}

async function findInCard(threadId: string, text: string): Promise<void> {
  await waitFor(() => expect(within(card(threadId)).getByText(text)).toBeTruthy());
}

function deferredReads() {
  const pending = new Map<string, (result: CommentsResult<CommentThread>) => void>();
  fixture.read.mockImplementation(
    (threadId: string) =>
      new Promise((resolve) => {
        pending.set(threadId, resolve);
      }),
  );
  return pending;
}

function settleRead(
  pending: ReturnType<typeof deferredReads>,
  threadId: string,
  result: CommentsResult<CommentThread>,
): void {
  const resolve = pending.get(threadId);
  if (resolve === undefined) throw new Error(`no passage read is in flight for ${threadId}`);
  pending.delete(threadId);
  resolve(result);
}

beforeEach(() => {
  fixture.refresh.mockImplementation(async () => fixture.snapshot);
  fixture.read
    .mockReset()
    .mockImplementation(async (threadId: string) =>
      answer(threadId, current(`${threadId} read passage`)),
    );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

test('a listed passage shows at once, only the passages the list left out are read, and a target this build does not know stays readable', async () => {
  const pending = deferredReads();
  setThreads([
    thread('kept', 5000, current('kept listed passage')),
    thread('gone', 4000, lost),
    thread('left-out', 3000),
    thread('left-out-gone', 2000),
    { ...thread('future', 1000), target: { kind: 'unknown', raw: { kind: 'image' } } },
  ]);
  renderWithI18n(panel());

  expect(within(card('kept')).getByText('“kept listed passage”')).toBeTruthy();
  expect(within(card('kept')).queryByText('Loading')).toBeNull();
  expect(within(card('gone')).getByText('Could not tell where this comment belongs.')).toBeTruthy();
  const future = within(card('future'));
  expect(future.getByText("This version of OpenKnowledge can't locate this comment.")).toBeTruthy();
  expect(future.getByText('future body')).toBeTruthy();
  expect(future.queryByRole('button', { name: 'Try again' })).toBeNull();
  await waitFor(() => expect([...pending.keys()].sort()).toEqual(['left-out', 'left-out-gone']));

  act(() => {
    settleRead(pending, 'left-out', answer('left-out', current('left-out read passage')));
    settleRead(pending, 'left-out-gone', answer('left-out-gone', lost));
  });

  await findInCard('left-out', '“left-out read passage”');
  await findInCard('left-out-gone', 'Could not tell where this comment belongs.');
  expect(fixture.read).toHaveBeenCalledTimes(2);
});

test('in the brain view beside an open page, saving another page refreshes the list and rereads only the passage the list left out, and a reconnect rereads it too', async () => {
  const saved = { documentId: 'doc-2', path: 'other.md' };
  setThreads([
    thread('listed', 3000, current('listed passage'), saved),
    thread('left-out', 2000, undefined, saved),
    thread('elsewhere', 1000, undefined, { documentId: 'doc-3', path: 'third.md' }),
  ]);
  const editor = {
    on: () => {},
    off: () => {},
    isEditable: true,
    isDestroyed: true,
  } as unknown as Editor;
  renderWithI18n(panel({ editor, view: 'project' }));
  await findInCard('left-out', '“left-out read passage”');
  await findInCard('elsewhere', '“elsewhere read passage”');
  fixture.read
    .mockClear()
    .mockImplementation(async (threadId: string) =>
      answer(threadId, current(`${threadId} after the save`)),
    );

  act(() => emitDocPersisted(saved.path));

  await findInCard('left-out', '“left-out after the save”');
  expect(fixture.read.mock.calls).toEqual([['left-out']]);
  expect(fixture.refresh.mock.calls).toEqual([[{ workspaceId: 'workspace-1', docId: null }]]);
  fixture.read.mockImplementation(async (threadId: string) =>
    answer(threadId, current(`${threadId} after the reconnect`)),
  );

  act(() => emitDocumentsChanged(['comments'], { reconnect: true }));

  await findInCard('left-out', '“left-out after the reconnect”');
});

test('passages that cannot be read show loading, then a retry on each card beside its discussion and one announcement, never the saved quote', async () => {
  const pending = deferredReads();
  setThreads([thread('first', 2000), thread('second', 1000)]);
  renderWithI18n(panel());
  const region = document.querySelector('[data-slot="comments-announcement"]');
  if (region === null) throw new Error('The comments panel mounted no live region');
  expect(region.getAttribute('role')).toBe('status');
  expect(region.textContent).toBe('');
  const announced: string[] = [];
  const observer = new MutationObserver((records) => {
    for (const record of records)
      for (const node of record.addedNodes) announced.push(node.textContent ?? '');
  });
  observer.observe(region, { childList: true, subtree: true });
  for (const threadId of ['first', 'second']) await findInCard(threadId, 'Loading');
  expect(screen.queryByText(/quote”/)).toBeNull();

  act(() => {
    settleRead(pending, 'first', unavailable);
    settleRead(pending, 'second', answer('second'));
  });

  for (const threadId of ['first', 'second']) {
    await findInCard(threadId, COULD_NOT_LOAD);
    expect(within(card(threadId)).getByText(`${threadId} body`)).toBeTruthy();
  }
  expect(screen.queryByText(/quote”/)).toBeNull();
  await waitFor(() => expect(announced).toEqual(["Some commented text couldn't be loaded."]));
  observer.disconnect();
  expect(region.textContent).toBe("Some commented text couldn't be loaded.");
  expect(screen.queryAllByRole('alert')).toEqual([]);

  fixture.read.mockResolvedValueOnce(answer('first', current('recovered passage')));
  fireEvent.click(within(card('first')).getByRole('button', { name: 'Try again' }));

  await findInCard('first', '“recovered passage”');
  expect(within(card('first')).queryByText(COULD_NOT_LOAD)).toBeNull();
  expect(within(card('second')).getByText(COULD_NOT_LOAD)).toBeTruthy();
});

test('a passage whose reread fails after its page is saved stays shown as stale, and is read again when the thread list refreshes', async () => {
  setThreads([thread('attached', 1000)]);
  const view = renderWithI18n(panel());
  await findInCard('attached', '“attached read passage”');
  fixture.read.mockResolvedValue(unavailable);

  act(() => emitDocPersisted('notes.md'));

  await findInCard('attached', COULD_NOT_LOAD);
  expect(
    within(card('attached'))
      .getByRole('button', { name: '“attached read passage”' })
      .hasAttribute('disabled'),
  ).toBe(true);

  fixture.read.mockResolvedValue(answer('attached', current('recovered passage')));
  setThreads(fixture.snapshot.threads.map((item) => ({ ...item })));
  view.rerender(panel());

  await findInCard('attached', '“recovered passage”');
  expect(within(card('attached')).queryByText(COULD_NOT_LOAD)).toBeNull();
});
