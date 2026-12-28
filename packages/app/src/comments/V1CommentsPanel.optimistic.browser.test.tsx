import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { CommentThreadMark } from '@inkeep/openknowledge-core/extensions/comment-thread-mark';
import type { LocalApiOutputs } from '@inkeep/openknowledge-core/local-api';
import { type Span, type SpanOptions, type Tracer, trace } from '@opentelemetry/api';
import {
  act,
  cleanup,
  fireEvent,
  type RenderResult,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { CommentsFailure, CommentsResult } from './v1-client';

const fixture = vi.hoisted(() => ({
  workspace: '',
  listThreads: vi.fn(),
  updateThread: vi.fn(),
  deleteThread: vi.fn(),
  deleteMessage: vi.fn(),
  saveCleanup: vi.fn(async () => {}),
  clearCleanup: vi.fn(async () => {}),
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
  saveCommentAnchorCleanup: fixture.saveCleanup,
  clearCommentAnchorCleanup: fixture.clearCleanup,
  listCommentOutboxEntries: async () => ({ records: [], unreadable: [] }),
  listCommentAnchorCleanups: async () => [],
  subscribeCommentDraftChanges: () => () => {},
}));
vi.mock('./v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-client')>()),
  listCommentThreads: fixture.listThreads,
  updateCommentThread: fixture.updateThread,
  deleteCommentThread: fixture.deleteThread,
  deleteCommentMessage: fixture.deleteMessage,
}));

import { bindSystemChannel } from '@/lib/system-channel-liveness';
import { CommentMarginRail } from './CommentMarginRail';
import { setCommentsAvailable } from './provider';
import { emitOpenThread, getOpenThread } from './thread-bus';
import { V1CommentsPanel } from './V1CommentsPanel';
import { V1CommentAnchorLayer, V1CommentAnchors } from './v1-anchor-decorations';
import { refreshCommentThreads } from './v1-store';

const DOC_ID = 'doc_01m7p56r9wf3jtg6dpvx1et063';
const TEXT = 'Alpha passage and then the beta passage close the note.';
const FRAME_HEIGHT = '400px';
const QUOTES = {
  alpha: 'Alpha passage',
  beta: 'beta passage',
  lost: 'a passage since deleted',
} as const;

function thread(
  threadId: keyof typeof QUOTES,
  status: CommentThread['status'] = 'open',
  replies: readonly string[] = [],
): CommentThread {
  const message = (messageId: string, body: string, createdAt: number) => ({
    brainId: FIXTURE_BRAIN_ID,
    documentId: DOC_ID,
    id: messageId,
    threadId,
    createdBy: { id: 'principal-me', name: '', image: null, email: '' },
    actor: null,
    resolvedDocuments: [],
    resolvedMentions: [],
    body,
    createdAt: new Date(createdAt).toISOString(),
    updatedAt: null,
  });
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: threadId,
    documentId: DOC_ID,
    target: { kind: 'text', quote: QUOTES[threadId], prefix: null, suffix: null },
    visibility: 'shared',
    createdBy: { id: 'principal-me', name: '', image: null, email: '' },
    actor: null,
    status,
    createdAt: new Date(threadId === 'alpha' ? 2000 : 1000).toISOString(),
    updatedAt: null,
    path: null,
    passage: null,
    messages: [
      message(`${threadId}-message`, `${threadId} body`, 1000),
      ...replies.map((body, index) =>
        message(`${threadId}-reply-${index + 1}`, body, 2000 + index),
      ),
    ],
  };
}

function listed(threads: readonly CommentThread[]): CommentsResult<readonly CommentThread[]> {
  return { ok: true, value: threads };
}

const REFUSED: CommentsFailure = {
  ok: false,
  reason: 'unavailable',
  status: 503,
  source: 'response',
};
const NOT_AUTHOR: CommentsFailure = {
  ok: false,
  reason: 'not-author',
  status: 403,
  source: 'api',
};
const OUTDATED: CommentsFailure = {
  ok: false,
  reason: 'client-outdated',
  status: 409,
  source: 'api',
};
const UNCONFIRMED: CommentsFailure = {
  ok: false,
  reason: 'unconfirmed',
  status: null,
  source: 'response',
};

const spans: Array<{ name: string; attributes: SpanOptions['attributes'] }> = [];

let beneath: typeof fetch;

beforeAll(() => {
  beneath = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase() === 'GET' &&
    new URL(input instanceof Request ? input.url : String(input), location.href).pathname ===
      '/v1/local/comments/mention-candidates'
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

afterAll(() => {
  vi.stubGlobal('fetch', beneath);
});

beforeEach(() => {
  fixture.workspace = `workspace-${crypto.randomUUID()}`;
  spans.length = 0;
  vi.spyOn(trace, 'getTracer').mockReturnValue({
    startSpan: (name: string, options?: SpanOptions) => {
      spans.push({ name, attributes: options?.attributes });
      return {
        end: () => undefined,
        isRecording: () => true,
        spanContext: () => ({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 }),
      } as unknown as Span;
    },
  } as unknown as Tracer);
});

afterEach(() => {
  cleanup();
  act(() => emitOpenThread(null));
  setCommentsAvailable(false);
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function mountDocument(threads: readonly CommentThread[]): Promise<Editor> {
  fixture.listThreads.mockResolvedValue(listed(threads));
  const frame = document.createElement('div');
  frame.style.overflowY = 'auto';
  frame.style.height = FRAME_HEIGHT;
  frame.style.width = '640px';
  const host = document.createElement('div');
  frame.appendChild(host);
  document.body.appendChild(frame);
  const editor = new Editor({
    element: host,
    extensions: [StarterKit, CommentThreadMark, V1CommentAnchors],
    content: `<p>${TEXT}</p>`,
  });
  onTestFinished(() => {
    editor.destroy();
    frame.remove();
  });
  setCommentsAvailable(true);
  renderDocument(editor);
  await screen.findByTestId('comment-thread-beta');
  await waitFor(() => expect(highlight(editor, 'beta')).not.toBeNull());
  await waitFor(() => expect(railMarker('beta')).not.toBeNull());
  return editor;
}

function renderDocument(editor: Editor): RenderResult {
  return renderWithI18n(
    <>
      <V1CommentAnchorLayer editor={editor} docId={DOC_ID} />
      <CommentMarginRail editor={editor} docId={DOC_ID} documentPath="notes.md" />
      <div style={{ height: `calc(100vh - ${FRAME_HEIGHT})` }}>
        <V1CommentsPanel
          docId={DOC_ID}
          documentPath="notes.md"
          editor={editor}
          principalId="principal-me"
        />
      </div>
    </>,
  );
}

function card(threadId: string): HTMLElement {
  return screen.getByTestId(`comment-thread-${threadId}`);
}

function shownCard(threadId: string): HTMLElement | null {
  return screen.queryByTestId(`comment-thread-${threadId}`);
}

function highlight(editor: Editor, threadId: string): HTMLElement | null {
  return editor.view.dom.querySelector<HTMLElement>(`[data-comment-thread="${threadId}"]`);
}

function railMarker(threadId: string): HTMLElement | null {
  return document.body.querySelector<HTMLElement>(`button[data-comment-thread~="${threadId}"]`);
}

function shownEverywhere(editor: Editor, threadId: string): boolean[] {
  return [
    shownCard(threadId) !== null,
    highlight(editor, threadId) !== null,
    railMarker(threadId) !== null,
  ];
}

function transitionsOf(machine: string): unknown[][] {
  return spans
    .filter((span) => span.name === `ok.comments.${machine}.transition`)
    .map((span) => [span.attributes?.from, span.attributes?.to, span.attributes?.trigger]);
}

function changeTransitions(): unknown[][] {
  return transitionsOf('thread_change');
}

test('a thread whose status this build does not know stays in the open list, the highlight and the rail, and its Resolve asks the server to resolve it', async () => {
  const editor = await mountDocument([thread('alpha', 'archived'), thread('beta')]);
  fixture.updateThread.mockResolvedValue({ ok: true, value: thread('alpha', 'resolved') });

  await waitFor(() => expect(shownEverywhere(editor, 'alpha')).toEqual([true, true, true]));
  expect(screen.queryByRole('button', { name: 'Show resolved' })).toBeNull();

  fireEvent.click(within(card('alpha')).getByRole('button', { name: 'Resolve' }));

  expect(fixture.updateThread).toHaveBeenCalledWith('alpha', { status: 'resolved' });
});

test('resolving moves the thread out of the open list, the highlight and the rail before the server answers', async () => {
  const editor = await mountDocument([thread('alpha'), thread('beta')]);
  const answer = Promise.withResolvers<CommentsResult<CommentThread>>();
  fixture.updateThread.mockReturnValue(answer.promise);

  fireEvent.click(within(card('alpha')).getByRole('button', { name: 'Resolve' }));

  await waitFor(() => expect(shownEverywhere(editor, 'alpha')).toEqual([false, false, false]));
  expect(shownEverywhere(editor, 'beta')).toEqual([true, true, true]);
  expect(screen.getByRole('button', { name: 'Show resolved' })).toBeTruthy();
  expect(fixture.updateThread).toHaveBeenCalledWith('alpha', { status: 'resolved' });

  fixture.listThreads.mockResolvedValue(listed([thread('alpha', 'resolved'), thread('beta')]));
  answer.resolve({ ok: true, value: thread('alpha', 'resolved') });

  await waitFor(() =>
    expect(changeTransitions()).toEqual([
      ['shown:resolve', 'waiting:list:resolve', 'applied'],
      ['waiting:list:resolve', 'closed', 'settled'],
    ]),
  );
  expect(shownEverywhere(editor, 'alpha')).toEqual([false, false, false]);
  expect(screen.queryByRole('alert')).toBeNull();
});

test('reopening shows the thread open with its highlight and rail marker before the server answers, and refuses a second action until then', async () => {
  const editor = await mountDocument([thread('alpha', 'resolved'), thread('beta')]);
  const answer = Promise.withResolvers<CommentsResult<CommentThread>>();
  fixture.updateThread.mockReturnValue(answer.promise);
  fireEvent.click(screen.getByRole('button', { name: 'Show resolved' }));
  act(() => emitOpenThread('alpha'));
  expect(highlight(editor, 'alpha')).toBeNull();
  const reads = fixture.listThreads.mock.calls.length;

  fireEvent.click(within(card('alpha')).getByRole('button', { name: 'Reopen' }));

  await waitFor(() => expect(shownEverywhere(editor, 'alpha')).toEqual([true, true, true]));
  const resolve = within(card('alpha')).getByRole('button', { name: 'Resolve' });
  expect(resolve).toHaveProperty('disabled', true);
  expect(card('alpha').getAttribute('aria-busy')).toBe('true');
  expect(card('alpha')).toHaveFocus();
  fireEvent.click(resolve);
  expect(fixture.updateThread.mock.calls).toEqual([['alpha', { status: 'open' }]]);

  fixture.listThreads.mockResolvedValue(listed([thread('alpha'), thread('beta')]));
  answer.resolve({ ok: true, value: thread('alpha') });

  await waitFor(() =>
    expect(within(card('alpha')).getByRole('button', { name: 'Resolve' })).toHaveProperty(
      'disabled',
      false,
    ),
  );
  expect(shownEverywhere(editor, 'alpha')).toEqual([true, true, true]);
  expect(card('alpha').getAttribute('data-comments-card-state')).toBe('ready');
  await waitFor(() =>
    expect(changeTransitions()).toEqual([
      ['shown:reopen', 'waiting:list:reopen', 'applied'],
      ['waiting:list:reopen', 'closed', 'settled'],
    ]),
  );
  expect(fixture.listThreads).toHaveBeenCalledTimes(reads + 1);
  expect(transitionsOf('card_action')).toEqual([
    ['idle', 'applying:reopen', 'started'],
    ['applying:reopen', 'idle', 'applied'],
  ]);
  expect(transitionsOf('card_controls').map(([, to]) => to)).toEqual([
    'ready',
    'waiting:action',
    'ready',
  ]);
});

test('a refused resolve puts the thread back where it was, with the error that explains it', async () => {
  const editor = await mountDocument([thread('alpha'), thread('beta')]);
  const answer = Promise.withResolvers<CommentsResult<CommentThread>>();
  fixture.updateThread.mockReturnValue(answer.promise);

  fireEvent.click(within(card('alpha')).getByRole('button', { name: 'Resolve' }));
  await waitFor(() => expect(shownEverywhere(editor, 'alpha')).toEqual([false, false, false]));

  answer.resolve(REFUSED);

  await waitFor(() => expect(shownEverywhere(editor, 'alpha')).toEqual([true, true, true]));
  expect(screen.getByRole('alert').textContent).toBe(
    'The comment could not be updated. Try again.',
  );
  expect(within(card('alpha')).getByRole('button', { name: 'Resolve' })).toHaveProperty(
    'disabled',
    false,
  );
  expect(screen.queryByRole('button', { name: 'Show resolved' })).toBeNull();
  expect(changeTransitions()).toEqual([['shown:resolve', 'closed', 'failed']]);

  fixture.updateThread.mockResolvedValue(OUTDATED);
  fireEvent.click(within(card('alpha')).getByRole('button', { name: 'Resolve' }));

  await waitFor(() =>
    expect(screen.getByRole('alert').textContent).toBe(
      'Reload the page to keep working with this brain.',
    ),
  );
  expect(shownEverywhere(editor, 'alpha')).toEqual([true, true, true]);
});

test.each([
  { what: 'the thread one stands in', status: 'open', control: 'Delete thread', left: false },
  { what: 'the thread one has left', status: 'open', control: 'Delete thread', left: true },
  { what: 'the last resolved thread', status: 'resolved', control: 'Show resolved', left: false },
] as const)(
  'another window deletes $what: focus returns to Comments only from inside',
  async ({ status, control, left }) => {
    await mountDocument([thread('alpha', status), thread('beta')]);
    if (status === 'open') act(() => emitOpenThread('alpha'));
    const [pressed] = screen.getAllByRole('button', { name: control });
    act(() => {
      pressed?.focus();
      if (left) pressed?.blur();
    });
    fixture.listThreads.mockResolvedValue(listed([thread('beta')]));
    await act(async () => {
      await refreshCommentThreads({ workspaceId: fixture.workspace, docId: DOC_ID });
    });
    expect(pressed?.isConnected).toBe(false);
    expect(document.activeElement).toBe(
      left ? document.body : screen.getByRole('region', { name: 'Comments' }),
    );
  },
);

test('deleting a thread removes it before the server answers, and a refused delete brings it back, says why and drops the cleanup it saved', async () => {
  const editor = await mountDocument([thread('alpha'), thread('beta')]);
  const answer = Promise.withResolvers<CommentsResult<string>>();
  fixture.deleteThread.mockReturnValue(answer.promise);
  act(() => emitOpenThread('alpha'));

  fireEvent.click(within(card('alpha')).getByRole('button', { name: 'Delete thread' }));

  await waitFor(() => expect(shownEverywhere(editor, 'alpha')).toEqual([false, false, false]));
  await waitFor(() => expect(fixture.deleteThread).toHaveBeenCalledWith('alpha'));
  await expect.element(page.getByRole('region', { name: 'Comments' })).toHaveFocus();
  expect(fixture.saveCleanup).toHaveBeenCalledWith({}, DOC_ID, 'alpha');

  answer.resolve(REFUSED);

  await waitFor(() => expect(shownEverywhere(editor, 'alpha')).toEqual([true, true, true]));
  expect(screen.getByRole('alert').textContent).toBe('The thread could not be deleted. Try again.');
  expect(fixture.clearCleanup).toHaveBeenCalledWith({}, 'alpha');

  fixture.deleteThread.mockResolvedValue(NOT_AUTHOR);
  fireEvent.click(within(card('alpha')).getByRole('button', { name: 'Delete thread' }));

  await waitFor(() =>
    expect(screen.getByRole('alert').textContent).toBe(
      'Only the person who started this thread can delete it.',
    ),
  );
  expect(shownEverywhere(editor, 'alpha')).toEqual([true, true, true]);
});

test('a delete the server may have applied keeps the highlight cleanup it saved', async () => {
  await mountDocument([thread('alpha'), thread('beta')]);
  fixture.deleteThread.mockResolvedValue(UNCONFIRMED);
  act(() => emitOpenThread('alpha'));

  fireEvent.click(within(card('alpha')).getByRole('button', { name: 'Delete thread' }));

  await waitFor(() =>
    expect(changeTransitions()).toContainEqual([
      'shown:delete-thread',
      'waiting:list:delete-thread',
      'unconfirmed',
    ]),
  );
  expect(screen.getByRole('alert').textContent).toBe(
    'Could not confirm the change. Check the latest comments before trying again.',
  );
  expect(fixture.saveCleanup.mock.calls).toEqual([[{}, DOC_ID, 'alpha']]);
  expect(fixture.clearCleanup).not.toHaveBeenCalled();
});

test('deleting on a page the reader cannot change keeps the highlight cleanup for a session that can, and saves none for a thread without a highlight', async () => {
  const editor = await mountDocument([thread('alpha'), thread('beta')]);
  act(() => {
    editor.chain().setTextSelection({ from: 1, to: 14 }).setCommentThread('alpha').run();
    editor.setEditable(false);
  });
  fixture.deleteThread.mockImplementation(async (threadId: string) => ({
    ok: true,
    value: threadId,
  }));
  fixture.listThreads.mockResolvedValue(listed([]));

  for (const threadId of ['alpha', 'beta']) {
    act(() => emitOpenThread(threadId));
    fireEvent.click(within(card(threadId)).getByRole('button', { name: 'Delete thread' }));
  }

  await waitFor(() =>
    expect(changeTransitions().filter(([, , trigger]) => trigger === 'applied')).toHaveLength(2),
  );
  expect(fixture.saveCleanup.mock.calls).toEqual([[{}, DOC_ID, 'alpha']]);
  expect(fixture.clearCleanup).not.toHaveBeenCalled();
});

test('a list read that lands before the delete is answered does not bring the thread back', async () => {
  const editor = await mountDocument([thread('alpha'), thread('beta')]);
  const answer = Promise.withResolvers<CommentsResult<string>>();
  fixture.deleteThread.mockReturnValue(answer.promise);
  act(() => emitOpenThread('alpha'));
  fireEvent.click(within(card('alpha')).getByRole('button', { name: 'Delete thread' }));
  await waitFor(() => expect(fixture.deleteThread).toHaveBeenCalledWith('alpha'));
  const reads = fixture.listThreads.mock.calls.length;

  let refreshed = false;
  act(() => {
    void refreshCommentThreads({ workspaceId: fixture.workspace, docId: DOC_ID }).then(() => {
      refreshed = true;
    });
  });

  await waitFor(() => expect(refreshed).toBe(true));
  expect(fixture.listThreads).toHaveBeenCalledTimes(reads + 1);
  expect(shownEverywhere(editor, 'alpha')).toEqual([false, false, false]);
  expect(shownEverywhere(editor, 'beta')).toEqual([true, true, true]);

  fixture.listThreads.mockResolvedValue(listed([thread('beta')]));
  answer.resolve({ ok: true, value: 'alpha' });

  await waitFor(() => expect(fixture.listThreads).toHaveBeenCalledTimes(reads + 2));
  expect(shownEverywhere(editor, 'alpha')).toEqual([false, false, false]);
  expect(fixture.clearCleanup).toHaveBeenCalledWith({}, 'alpha');
});

test('deleting a message removes it from the card before the server answers, and a refusal puts it back and says only its author can change it', async () => {
  await mountDocument([thread('alpha', 'open', ['reply 1 body']), thread('beta')]);
  const answer = Promise.withResolvers<CommentsResult<CommentThread>>();
  fixture.deleteMessage.mockReturnValue(answer.promise);
  act(() => emitOpenThread('alpha'));
  const reply = within(card('alpha')).getByText('reply 1 body').closest('li');
  if (!reply) throw new Error('The reply is not inside its message');

  fireEvent.click(within(reply).getByRole('button', { name: 'Edit message' }));
  fireEvent.click(within(card('alpha')).getByRole('button', { name: 'Delete message' }));

  await waitFor(() => expect(within(card('alpha')).queryByText('reply 1 body')).toBeNull());
  expect(within(card('alpha')).getByText('alpha body')).toBeTruthy();
  expect(card('alpha')).toHaveFocus();
  expect(fixture.deleteMessage).toHaveBeenCalledWith('alpha', 'alpha-reply-1');

  answer.resolve(NOT_AUTHOR);

  await waitFor(() => expect(within(card('alpha')).getByText('reply 1 body')).toBeTruthy());
  expect(screen.getByRole('alert').textContent).toBe(
    'Only the person who wrote this comment can change or delete it.',
  );

  await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('region', { name: 'Comments' })).toHaveFocus();
});

test('an unconfirmed resolve keeps the thread resolved and its card held until the list read after it shows what the server holds', async () => {
  const editor = await mountDocument([thread('alpha'), thread('beta'), thread('lost', 'resolved')]);
  fireEvent.click(screen.getByRole('button', { name: 'Show resolved' }));
  fixture.updateThread.mockResolvedValue(UNCONFIRMED);
  const read = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
  const reads = fixture.listThreads.mock.calls.length;
  fixture.listThreads.mockReturnValueOnce(read.promise);

  fireEvent.click(within(card('alpha')).getByRole('button', { name: 'Resolve' }));

  await waitFor(() => expect(fixture.listThreads).toHaveBeenCalledTimes(reads + 1));
  expect(screen.getByRole('alert').textContent).toBe(
    'Could not confirm the change. Check the latest comments before trying again.',
  );
  expect(shownEverywhere(editor, 'alpha')).toEqual([true, false, false]);
  await waitFor(() =>
    expect(card('alpha').getAttribute('data-comments-card-state')).toBe('waiting:list'),
  );
  expect(card('alpha').getAttribute('aria-busy')).toBe('true');
  expect(within(card('alpha')).getByRole('button', { name: 'Reopen' })).toHaveProperty(
    'disabled',
    true,
  );

  read.resolve(listed([thread('alpha'), thread('beta'), thread('lost', 'resolved')]));

  await waitFor(() => expect(shownEverywhere(editor, 'alpha')).toEqual([true, true, true]));
  await waitFor(() =>
    expect(within(card('alpha')).getByRole('button', { name: 'Resolve' })).toHaveProperty(
      'disabled',
      false,
    ),
  );
  expect(fixture.listThreads).toHaveBeenCalledTimes(reads + 1);
});

test('Re-place is offered where the page can be changed, asks for a selection when there is none, then places the thread on the selected text and opens it', async () => {
  const editor = await mountDocument([thread('lost'), thread('beta')]);
  const offered = () =>
    within(card('lost')).queryByRole('button', { name: 'Re-place on selected text' });
  const hint = 'Select text in the page, then try again.';
  const replace = page
    .elementLocator(card('lost'))
    .getByRole('button', { name: 'Re-place on selected text' });

  act(() => editor.setEditable(false));
  expect(offered()).toBeNull();
  act(() => editor.setEditable(true));
  expect(offered()).not.toBeNull();

  await userEvent.click(replace);

  const said = await within(card('lost')).findByText(hint);
  expect(said.closest('[role="status"]')).not.toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(highlight(editor, 'lost')).toBeNull();
  expect(getOpenThread()).toBeNull();

  act(() => {
    editor.commands.setTextSelection({ from: 1, to: 6 });
  });
  await userEvent.click(replace);

  await waitFor(() => expect(highlight(editor, 'lost')?.textContent).toBe('Alpha'));
  expect(within(card('lost')).queryByText(hint)).toBeNull();
  expect(getOpenThread()).toBe('lost');
});

test('a resolve answered after the panel closed shows what the server holds when the panel opens again', async () => {
  const channel = bindSystemChannel(() => true);
  channel.live();
  onTestFinished(() => channel.release());
  const editor = await mountDocument([thread('alpha'), thread('beta')]);
  const answer = Promise.withResolvers<CommentsResult<CommentThread>>();
  fixture.updateThread.mockReturnValue(answer.promise);
  fireEvent.click(within(card('alpha')).getByRole('button', { name: 'Resolve' }));
  await waitFor(() => expect(shownEverywhere(editor, 'alpha')).toEqual([false, false, false]));

  cleanup();
  fixture.listThreads.mockResolvedValue(listed([thread('alpha', 'resolved'), thread('beta')]));
  answer.resolve({ ok: true, value: thread('alpha', 'resolved') });
  await waitFor(() =>
    expect(changeTransitions()).toEqual([
      ['shown:resolve', 'waiting:list:resolve', 'applied'],
      ['waiting:list:resolve', 'closed', 'settled'],
    ]),
  );
  renderDocument(editor);

  await screen.findByTestId('comment-thread-beta');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Show resolved' })).toBeTruthy());
  expect(shownEverywhere(editor, 'alpha')).toEqual([false, false, false]);
});

test('the resolved filter looks different on and off while the pointer still rests on it', async () => {
  await mountDocument([thread('alpha', 'resolved'), thread('beta')]);
  const toggle = screen.getByRole('button', { name: 'Show resolved' });
  toggle.style.transition = 'none';
  const look = () => {
    const style = getComputedStyle(toggle);
    return [style.backgroundColor, style.color];
  };
  await userEvent.hover(toggle);
  const off = look();

  await userEvent.click(toggle);

  await waitFor(() => expect(shownCard('alpha')).not.toBeNull());
  expect(screen.getByRole('button', { name: 'Show resolved', pressed: true })).toBe(toggle);
  expect(look()).not.toEqual(off);

  await userEvent.click(toggle);

  await waitFor(() => expect(shownCard('alpha')).toBeNull());
  expect(screen.getByRole('button', { name: 'Show resolved', pressed: false })).toBe(toggle);
  expect(look()).toEqual(off);
});
