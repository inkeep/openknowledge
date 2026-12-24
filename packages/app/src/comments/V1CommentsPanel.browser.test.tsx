import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import type { LocalApiOutputs } from '@inkeep/openknowledge-core/local-api';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { localApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { CommentOutboxRecord } from './comment-draft-repository';
import type { CommentsFailure, CommentsResult } from './v1-client';

type ListThreads = typeof import('./v1-client').listCommentThreads;
type DeleteThread = typeof import('./v1-client').deleteCommentThread;
type RevealComment = typeof import('./reveal-comment').revealComment;
type ListOutbox = typeof import('./comment-draft-repository').listCommentOutboxEntries;

const fixture = vi.hoisted(() => ({
  workspace: '',
  listThreads: vi.fn<ListThreads>(),
  deleteThread: vi.fn<DeleteThread>(),
  reveal: vi.fn<RevealComment>(),
  outbox: vi.fn<ListOutbox>(),
}));

vi.mock('@/lib/client-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/client-fetch')>()),
  currentBrainScopeId: () => fixture.workspace,
}));
vi.mock('./use-comment-draft', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./use-comment-draft')>()),
  useCommentDraftScope: () => ({
    backendId: 'backend',
    brainKey: fixture.workspace,
    principalId: 'principal-me',
  }),
}));
vi.mock('./comment-draft-repository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./comment-draft-repository')>()),
  openCommentDraftSession: async () => ({}),
  listCommentOutboxEntries: fixture.outbox,
  listCommentAnchorCleanups: async () => [],
  subscribeCommentDraftChanges: () => () => {},
}));
vi.mock('./reveal-comment', () => ({ revealComment: fixture.reveal }));
vi.mock('./v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-client')>()),
  listCommentThreads: fixture.listThreads,
  deleteCommentThread: fixture.deleteThread,
}));

import { setCommentsAvailable } from './provider';
import { emitOpenThread, getOpenThread } from './thread-bus';
import { V1CommentsPanel } from './V1CommentsPanel';

const HERE = { documentId: 'doc_01m7p56r9wf3jtg6dpvx1et0a1', path: 'notes/current.md' };
const ELSEWHERE = { documentId: 'doc_01m7p56r9wf3jtg6dpvx1et0a2', path: 'guides/other.md' };
const ME = { id: 'principal-me', name: '', image: null, email: '' };

function message(threadId: string, body: string, createdAt: number) {
  return {
    brainId: FIXTURE_BRAIN_ID,
    documentId: HERE.documentId,
    id: `${threadId}-${createdAt}`,
    threadId,
    createdBy: ME,
    actor: null,
    resolvedDocuments: [],
    resolvedMentions: [],
    body,
    createdAt: new Date(createdAt).toISOString(),
    updatedAt: null,
  };
}

function thread(id: string, overrides: Partial<CommentThread> = {}): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id,
    ...HERE,
    target: { kind: 'text', quote: `${id} passage`, prefix: null, suffix: null },
    visibility: 'shared',
    createdBy: ME,
    actor: null,
    status: 'open',
    createdAt: new Date(1000).toISOString(),
    updatedAt: null,
    passage: { kind: 'current', text: `${id} passage` },
    messages: [message(id, `${id} body`, 1000)],
    ...overrides,
  };
}

function listed(threads: readonly CommentThread[]): CommentsResult<readonly CommentThread[]> {
  return { ok: true, value: threads };
}

function openEditor(text: string): Editor {
  const element = document.createElement('div');
  document.body.append(element);
  const editor = new Editor({ element, extensions: [StarterKit], content: `<p>${text}</p>` });
  onTestFinished(() => {
    editor.destroy();
    element.remove();
  });
  return editor;
}

function renderPanel({
  editor = null,
  view = 'doc',
}: {
  editor?: Editor | null;
  view?: 'doc' | 'project';
} = {}) {
  return renderWithI18n(
    <V1CommentsPanel
      docId={HERE.documentId}
      documentPath={HERE.path}
      editor={editor}
      principalId={ME.id}
      view={view}
    />,
  );
}

const card = (id: string) => screen.getByTestId(`comment-thread-${id}`);
const cardsIn = (root: HTMLElement) =>
  within(root)
    .queryAllByTestId(/^comment-thread-/)
    .map((element) => element.getAttribute('data-testid')?.replace('comment-thread-', ''));

beforeEach(() => {
  fixture.workspace = `workspace-${crypto.randomUUID()}`;
  fixture.outbox.mockResolvedValue({ records: [], unreadable: [] });
  setCommentsAvailable(true);
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    (init?.method ?? (input instanceof Request ? input.method : 'GET')) === 'GET' &&
    localApiRoute(input) === 'comments/mention-candidates'
      ? Promise.resolve(
          Response.json({
            items: [],
            nextCursor: null,
            people: [],
            peopleComplete: false,
          } satisfies LocalApiOutputs['comments']['mentionCandidates']['list']),
        )
      : beneath(input, init),
  );
});

afterEach(() => {
  cleanup();
  act(() => emitOpenThread(null));
  setCommentsAvailable(false);
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

test('comments whose text is gone sit apart from the rest, and resolved ones stay hidden', async () => {
  fixture.listThreads.mockResolvedValue(
    listed([
      thread('placed'),
      thread('gone'),
      thread('page', { target: { kind: 'document' } }),
      thread('done', { status: 'resolved' }),
    ]),
  );

  renderPanel({ editor: openEditor('The placed passage is still here.') });

  const lost = await screen.findByRole('region', { name: 'Context lost' });
  expect(cardsIn(lost)).toEqual(['gone']);
  expect(cardsIn(document.body).sort()).toEqual(['gone', 'page', 'placed']);
});

test('threads keep the order they were started in when an older one gets a reply', async () => {
  fixture.listThreads.mockResolvedValue(
    listed([
      thread('replied', {
        messages: [message('replied', 'first', 1000), message('replied', 'a reply', 5000)],
      }),
      thread('later', { createdAt: new Date(3000).toISOString() }),
    ]),
  );

  renderPanel();

  await screen.findByTestId('comment-thread-replied');
  expect(cardsIn(document.body)).toEqual(['later', 'replied']);
});

test('while the first list is on its way the panel says it is loading, not that there is nothing', async () => {
  const answer = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
  fixture.listThreads.mockReturnValue(answer.promise);

  renderPanel();

  expect(await screen.findByRole('status', { name: 'Comments' })).toBeTruthy();
  expect(screen.queryByText(/No comments yet/)).toBeNull();

  answer.resolve(listed([]));

  expect(await screen.findByText(/No comments yet/)).toBeTruthy();
  expect(screen.queryByRole('status', { name: 'Comments' })).toBeNull();
});

test.each<[string, CommentsFailure, string]>([
  [
    'no access',
    { ok: false, reason: 'forbidden', status: 403, source: 'api' },
    'You do not have access to these comments.',
  ],
  [
    'a proxy or firewall answering instead of the server',
    { ok: false, reason: 'gateway', status: 403, source: 'gateway' },
    'Something other than the OpenKnowledge server answered. A proxy, firewall or sign-in page may be in the way. Check your network and try again.',
  ],
  [
    'an answer this build cannot read',
    { ok: false, reason: 'unreadable', status: null, source: 'response' },
    "This version of OpenKnowledge cannot read the server's answer. Reload the page to get the latest version.",
  ],
])(
  'a list that fails with %s says so, and Try again shows the comments',
  async (_name, failure, text) => {
    fixture.listThreads.mockResolvedValue(failure);
    renderPanel();
    await expect.element(page.getByRole('alert')).toHaveTextContent(text);
    expect(screen.queryByText(/No comments yet/)).toBeNull();

    fixture.listThreads.mockResolvedValue(listed([thread('placed')]));
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    await screen.findByTestId('comment-thread-placed');
    expect(screen.queryByRole('alert')).toBeNull();
  },
);

test('its author can delete a thread while the page has no rich-text editor open', async () => {
  fixture.listThreads.mockResolvedValue(listed([thread('mine')]));
  fixture.deleteThread.mockResolvedValue({ ok: true, value: 'mine' });
  renderPanel();
  await userEvent.click(await screen.findByTestId('comment-thread-mine'));

  fixture.listThreads.mockResolvedValue(listed([]));
  await userEvent.click(await within(card('mine')).findByRole('button', { name: 'Delete thread' }));

  expect(await screen.findByText(/No comments yet/)).toBeTruthy();
  expect(fixture.deleteThread.mock.calls).toEqual([['mine']]);
});

test('a click on the open thread, or on empty space in the panel, closes it', async () => {
  fixture.listThreads.mockResolvedValue(listed([thread('page', { target: { kind: 'document' } })]));
  renderPanel({ editor: openEditor('Any text.') });

  await userEvent.click(await screen.findByTestId('comment-thread-page'));
  expect(getOpenThread()).toBe('page');
  await userEvent.click(within(card('page')).getByText('page body'));
  expect(getOpenThread()).toBeNull();

  await userEvent.click(card('page'));
  expect(getOpenThread()).toBe('page');
  const body = card('page').closest<HTMLElement>('[data-slot="panel-body"]');
  if (body === null) throw new Error('the panel has no body');
  act(() => body.click());
  expect(getOpenThread()).toBeNull();
});

test('a comment on another page opens that page at its own passage', async () => {
  const quoted = {
    kind: 'text',
    quote: 'mispelled',
    prefix: 'The ',
    suffix: ' word',
  } as const;
  fixture.listThreads.mockResolvedValue(
    listed([
      thread('here'),
      thread('other', {
        ...ELSEWHERE,
        target: quoted,
        passage: { kind: 'current', text: 'misspelled' },
      }),
    ]),
  );
  renderPanel({ view: 'project' });

  await userEvent.click(await screen.findByTestId('comment-thread-other'));
  expect(fixture.listThreads.mock.calls.map(([request]) => request)).toEqual([{}]);

  expect(fixture.reveal.mock.calls.map(([request]) => request)).toEqual([
    expect.objectContaining({
      documentPath: ELSEWHERE.path,
      path: ELSEWHERE.path,
      quote: 'misspelled',
      threadId: 'other',
      context: quoted,
    }),
  ]);
});

test('folding one page keeps the other pages open and still shows a reply that did not post', async () => {
  const operationId = '0198a3c2-7b4e-7c1d-9a2b-3c4d5e6f7a8c';
  const reply: CommentOutboxRecord = {
    schemaVersion: 1,
    account: 'account',
    scope: 'scope',
    draftId: 'reply',
    docId: HERE.documentId,
    status: 'failed',
    attempts: 1,
    nextAttemptAt: 0,
    lastStatus: 403,
    threadId: null,
    displayDraft: { body: 'Recover this reply', mentions: [] },
    operation: {
      kind: 'reply',
      operationId,
      clientCreatedAt: 1,
      threadId: 'here',
      payload: { body: 'Recover this reply' },
    },
  };
  fixture.outbox.mockResolvedValue({ records: [reply], unreadable: [] });
  fixture.listThreads.mockResolvedValue(listed([thread('here'), thread('other', ELSEWHERE)]));
  renderPanel({ view: 'project' });
  const waiting = await screen.findByTestId(`comment-outbox-${operationId}`);
  expect(card('here').contains(waiting)).toBe(true);

  const group = screen.getByRole('button', { name: HERE.path });
  await userEvent.click(group);

  await waitFor(() => expect(cardsIn(document.body)).toEqual(['other']));
  expect(group.getAttribute('aria-expanded')).toBe('false');
  const kept = await screen.findByRole('article', { name: /Reply.*“here body”/ });
  expect(within(kept).getByText('Recover this reply')).toBeTruthy();
  expect(within(kept).getByRole('button', { name: 'Remove' })).toBeTruthy();

  await userEvent.click(group);

  await waitFor(() => expect(cardsIn(document.body).sort()).toEqual(['here', 'other']));
});
