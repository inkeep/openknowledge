import { codeFolding, foldEffect } from '@codemirror/language';
import { EditorView } from '@codemirror/view';
import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import type { LocalApiOutputs } from '@inkeep/openknowledge-core/local-api';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { markdownSourceCollab } from '@/components/text-source-collab';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { fullPageCmCommands } from '@/editor/full-page-cm-commands';
import { registerFullPageCmView, unregisterFullPageCmView } from '@/editor/full-page-cm-views';
import { getSharedMarkdownManager } from '@/editor/utils/md-singleton';
import { localApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { applyTheme, THEMES } from '../../tests/foundation/color-contrast.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { textMeasurement } from '../../tests/foundation/theme-contrast.test-helper';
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
import { currentCommentsScope, refreshCommentThreads } from './v1-store';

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
  onDestinationComplete,
}: {
  editor?: Editor | null;
  view?: 'doc' | 'project';
  onDestinationComplete?: (target: HTMLElement) => void;
} = {}) {
  return renderWithI18n(
    <V1CommentsPanel
      docId={HERE.documentId}
      documentPath={HERE.path}
      editor={editor}
      principalId={ME.id}
      view={view}
      onDestinationComplete={onDestinationComplete}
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

test('open comments are listed newest thread first whatever was replied to since, those whose text is gone sit apart, and resolved ones stay hidden', async () => {
  const at = (time: number) => new Date(time).toISOString();
  fixture.listThreads.mockResolvedValue(
    listed([
      thread('placed', {
        messages: [message('placed', 'first', 1000), message('placed', 'a reply', 5000)],
      }),
      thread('gone', { createdAt: at(4000) }),
      thread('page', { target: { kind: 'document' }, createdAt: at(3000) }),
      thread('done', { status: 'resolved' }),
    ]),
  );

  renderPanel({ editor: openEditor('The placed passage is still here.') });

  const lost = await screen.findByRole('region', { name: 'Context lost' });
  expect(cardsIn(lost)).toEqual(['gone']);
  expect(within(card('gone')).getByText('This text is no longer in the page.')).toBeTruthy();
  expect(cardsIn(document.body)).toEqual(['page', 'placed', 'gone']);
});

test.each([
  'Water the seedlings.',
  'Water <strong>the</strong><br>seedlings.',
  'Water the seedlings. Water the seedlings.',
])('an unplaced quote still on the page stays readable under Context lost: %s', async (text) => {
  fixture.listThreads.mockResolvedValue(
    listed([
      thread('plants', {
        target: {
          kind: 'text',
          quote: 'Water the seedlings.',
          prefix: 'Fill 6 trays. ',
          suffix: null,
        },
      }),
    ]),
  );

  renderPanel({ editor: openEditor(`Fill 8 trays. ${text}`) });

  const lost = within(await screen.findByRole('region', { name: 'Context lost' }));
  expect(lost.getByText('Could not tell where this comment belongs.')).toBeTruthy();
  expect(getComputedStyle(lost.getByText('“Water the seedlings.”')).textDecorationLine).toBe(
    'none',
  );
  expect(lost.getByRole('button', { name: 'Re-place on selected text' })).toBeTruthy();
});

const LIST_FAILURES: ReadonlyArray<readonly [CommentsFailure, string]> = [
  [
    { ok: false, reason: 'forbidden', status: 403, source: 'api' },
    'You do not have access to these comments.',
  ],
  [
    { ok: false, reason: 'gateway', status: 403, source: 'gateway' },
    'Something other than the OpenKnowledge server answered. A proxy, firewall or sign-in page may be in the way. Check your network and try again.',
  ],
  [
    { ok: false, reason: 'unreadable', status: null, source: 'response' },
    "This version of OpenKnowledge cannot read the server's answer. Reload the page to get the latest version.",
  ],
  [
    { ok: false, reason: 'request-failed', status: 500, source: 'api' },
    'Comments could not be loaded.',
  ],
];

test('a list on its way says it is loading, one that fails says why, neither says there are no comments, Try again shows them once the list answers, and a later read that fails keeps them', async () => {
  let answer = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
  fixture.listThreads.mockReturnValueOnce(answer.promise);

  renderPanel();

  expect(await screen.findByRole('status', { name: 'Comments' })).toBeTruthy();
  expect(screen.queryByText(/No comments yet/)).toBeNull();

  for (const [failure, text] of LIST_FAILURES) {
    answer.resolve(failure);
    await expect.element(page.getByRole('alert')).toHaveTextContent(text);
    expect(screen.queryByRole('status', { name: 'Comments' })).toBeNull();
    expect(screen.queryByText(/No comments yet/)).toBeNull();

    answer = Promise.withResolvers();
    fixture.listThreads.mockReturnValueOnce(answer.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  }
  answer.resolve(listed([thread('placed')]));

  await screen.findByTestId('comment-thread-placed');
  expect(screen.queryByRole('alert')).toBeNull();

  fixture.listThreads.mockResolvedValueOnce({
    ok: false,
    reason: 'unavailable',
    status: 503,
    source: 'api',
  });
  await act(() => refreshCommentThreads(currentCommentsScope(HERE.documentId)));
  expect(screen.getByRole('alert').textContent).toBe('Comments are temporarily unavailable.');
  expect(within(card('placed')).getByText('placed body')).toBeTruthy();
});

test.each(['open', 'resolved'] as const)(
  "its author can delete a page's last thread while no rich-text editor is open, and reads how to add a comment (%s thread)",
  async (status) => {
    fixture.listThreads.mockResolvedValue(listed([thread('mine', { status })]));
    fixture.deleteThread.mockResolvedValue({ ok: true, value: 'mine' });
    renderPanel();
    if (status === 'resolved')
      await userEvent.click(await screen.findByRole('button', { name: 'Show resolved' }));
    await userEvent.click(await screen.findByTestId('comment-thread-mine'));

    fixture.listThreads.mockResolvedValue(listed([]));
    await userEvent.click(
      await within(card('mine')).findByRole('button', { name: 'Delete thread' }),
    );

    expect(
      await screen.findByText('No comments yet. Select text in the document to add one.'),
    ).toBeTruthy();
    expect(fixture.deleteThread.mock.calls).toEqual([['mine']]);
    await expect.element(page.getByRole('region', { name: 'Comments' })).toHaveFocus();
  },
);

test('a click on the open thread, or on empty space in the panel, closes it, and marking its text does not', async () => {
  fixture.listThreads.mockResolvedValue(listed([thread('page', { target: { kind: 'document' } })]));
  renderPanel({ editor: openEditor('Any text.') });

  await userEvent.click(await screen.findByTestId('comment-thread-page'));
  expect(getOpenThread()).toBe('page');
  await userEvent.click(within(card('page')).getByText('page body'));
  expect(getOpenThread()).toBeNull();

  await userEvent.click(card('page'));
  expect(getOpenThread()).toBe('page');
  window.getSelection()?.selectAllChildren(within(card('page')).getByText('page body'));
  act(() => card('page').click());
  expect(getOpenThread()).toBe('page');
  window.getSelection()?.removeAllRanges();
  const body = card('page').closest<HTMLElement>('[data-slot="panel-body"]');
  if (body === null) throw new Error('the panel has no body');
  act(() => body.click());
  expect(getOpenThread()).toBeNull();
});

function openMarkdown(path: string, markdown: string) {
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText('source');
  ytext.insert(0, markdown);
  const undoManager = new Y.UndoManager(ytext);
  const source = new EditorView({
    doc: markdown,
    parent: document.body,
    extensions: [
      codeFolding(),
      markdownSourceCollab(ytext, undoManager),
      EditorView.theme({ '&': { height: '160px' } }),
    ],
  });
  registerFullPageCmView(path, source, 'sourceEditor', fullPageCmCommands);
  onTestFinished(() => {
    unregisterFullPageCmView(path, source);
    source.destroy();
    undoManager.destroy();
    ydoc.destroy();
  });

  const inView = (text: string) => {
    const box = source.scrollDOM.getBoundingClientRect();
    const pos = source.state.doc.toString().indexOf(text);
    const rect = source.coordsAtPos(pos);
    return (
      source.visibleRanges.some(({ from, to }) => from <= pos && pos < to) &&
      rect !== null &&
      rect.top >= box.top &&
      rect.bottom <= box.bottom
    );
  };
  return { source, inView };
}

test('Markdown shows the marked occurrence after its context changes, even inside a fold, and stays put for a passage that is gone', async () => {
  fixture.listThreads.mockResolvedValue(
    listed([
      thread('meeting', {
        target: { kind: 'text', quote: 'meeting', prefix: 'Original ', suffix: ' topic' },
      }),
      thread('property', { target: { kind: 'property', key: 'owners', path: [29] } }),
      thread('gone'),
    ]),
  );
  const items = Array.from({ length: 40 }, (_, i) =>
    i === 32 ? 'Updated meeting hours' : 'Regular meeting plan',
  );
  const list = items.map((item) => `- ${item}`).join('\n');
  const editor = new Editor({
    extensions: sharedExtensions,
    content: getSharedMarkdownManager().parse(list),
  });
  onTestFinished(() => editor.destroy());
  editor.state.doc.descendants((node, pos) => {
    if (node.text === 'Updated meeting hours') {
      const from = pos + 'Updated '.length;
      editor
        .chain()
        .setTextSelection({ from, to: from + 'meeting'.length })
        .setCommentThread('meeting')
        .run();
    }
  });
  editor.view.dom.style.visibility = 'hidden';
  const owners = Array.from({ length: 40 }, (_, i) => `  - Owner ${i}`).join('\n');
  const doc = `---\nowners:\n${owners}\n---\n${list}`;
  const { source, inView } = openMarkdown(HERE.path, doc);
  renderPanel({ editor });
  const quote = await screen.findByRole('button', { name: '“meeting”' });
  await userEvent.click(quote);
  await waitFor(() => expect(inView('Updated meeting')).toBe(true));
  await userEvent.click(card('gone'));
  expect(getOpenThread()).toBe('gone');
  expect(inView('Updated meeting')).toBe(true);
  await userEvent.click(screen.getByRole('button', { name: 'owners[29]' }));
  await waitFor(() => expect(inView('Owner 29')).toBe(true));
  source.dispatch({
    effects: foldEffect.of({ from: doc.indexOf('\n', doc.indexOf('- Regular')), to: doc.length }),
  });
  await userEvent.click(quote);
  await waitFor(() => expect(inView('Updated meeting')).toBe(true));
});

function openHiddenPage(path: string, markdown: string): Editor {
  const element = document.createElement('div');
  element.style.visibility = 'hidden';
  document.body.append(element);
  const content = getSharedMarkdownManager().parse(markdown);
  const editor = new Editor({ element, extensions: sharedExtensions, content });
  registerEditor(path, editor);
  onTestFinished(() => {
    unregisterEditor(path, editor);
    editor.destroy();
    element.remove();
  });
  return editor;
}

async function useRealReveal(afterStart = () => {}) {
  const { revealComment } =
    await vi.importActual<typeof import('./reveal-comment')>('./reveal-comment');
  fixture.reveal.mockImplementationOnce((input) => {
    revealComment(input);
    afterStart();
  });
  onTestFinished(() => {
    window.dispatchEvent(new Event('wheel'));
  });
}

test('choosing a comment from another page reveals its passage once the Markdown there is ready, also with Windows line endings', async () => {
  const text = Array.from({ length: 120 }, (_, index) => `Stop ${index}`).join('\r\n');
  openHiddenPage(ELSEWHERE.path, text);
  fixture.listThreads.mockResolvedValue(
    listed([
      thread('other', {
        ...ELSEWHERE,
        target: { kind: 'text', quote: 'Stop 99', prefix: null, suffix: null },
        passage: { kind: 'current', text: 'Stop 99' },
      }),
    ]),
  );
  let shown: ReturnType<typeof openMarkdown> | undefined;
  await useRealReveal(() => {
    shown = openMarkdown(ELSEWHERE.path, text);
  });
  renderPanel({ view: 'project' });
  await userEvent.click(await screen.findByTestId('comment-thread-other'));
  await waitFor(() => expect(shown?.inView('Stop 99')).toBe(true));
});

test.each([
  { name: 'a property that is gone from this page', place: HERE, head: 'owner: Al' },
  { name: 'a property that is gone from another page', place: ELSEWHERE, head: 'owner: Al' },
  { name: 'another page whose properties cannot be read', place: ELSEWHERE, head: 'status: [' },
])('a comment on $name opens without moving the Markdown', async ({ place, head }) => {
  const list = Array.from({ length: 40 }, (_, index) => `- Stop ${index}`).join('\n');
  const editor = openHiddenPage(place.path, list);
  const { source, inView } = openMarkdown(place.path, `---\n${head}\n---\n${list}`);
  source.dispatch({ effects: EditorView.scrollIntoView(source.state.doc.length) });
  await waitFor(() => expect(inView('Stop 39')).toBe(true));
  fixture.listThreads.mockResolvedValue(
    listed([thread('gone', { ...place, target: { kind: 'property', key: 'status', path: [] } })]),
  );
  await useRealReveal();
  renderPanel({ view: 'project', editor: place === HERE ? editor : null });
  await userEvent.click(await screen.findByTestId('comment-thread-gone'));
  await waitFor(() => expect(getOpenThread()).toBe('gone'));
  expect(inView('Stop 39')).toBe(true);
});

test('a comment on another page opens that page at its own passage, reports where it landed once it does, and is not offered for deletion from here', async () => {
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
  const onDestinationComplete = vi.fn();
  renderPanel({ view: 'project', onDestinationComplete });

  await userEvent.click(await screen.findByTestId('comment-thread-other'));
  for (const [request] of fixture.listThreads.mock.calls) expect(request).toEqual({});

  expect(fixture.reveal.mock.calls.map(([request]) => request)).toEqual([
    expect.objectContaining({
      documentPath: ELSEWHERE.path,
      path: ELSEWHERE.path,
      quote: 'misspelled',
      threadId: 'other',
      context: quoted,
    }),
  ]);
  expect(onDestinationComplete).not.toHaveBeenCalled();
  const landed = document.createElement('div');
  fixture.reveal.mock.calls[0]?.[0].onDestinationComplete?.(landed);
  expect(onDestinationComplete).toHaveBeenCalledExactlyOnceWith(landed);

  const offersDelete = (id: string) => {
    act(() => emitOpenThread(id));
    return within(card(id)).queryByRole('button', { name: 'Delete thread' }) !== null;
  };
  expect({ here: offersDelete('here'), other: offersDelete('other') }).toEqual({
    here: true,
    other: false,
  });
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

describe('with the app’s colors', () => {
  withAppStylesheet();

  test.each(THEMES)('the numbers of open comments are readable in the %s theme', async (theme) => {
    applyTheme(theme);
    fixture.listThreads.mockResolvedValue(listed([thread('placed')]));
    const { container } = renderPanel({ view: 'project' });
    container.className = 'bg-sidebar';
    await screen.findByTestId('comment-thread-placed');
    const counts = screen.getAllByText('1');
    expect(counts).toHaveLength(2);

    for (const count of counts) {
      expect(textMeasurement(count).ratio).toBeGreaterThanOrEqual(4.5);
    }
  });
});
