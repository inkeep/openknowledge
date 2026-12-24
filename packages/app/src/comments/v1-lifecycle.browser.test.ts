import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { findCommentThreadRange, MarkdownManager } from '@inkeep/openknowledge-core';
import { type CommentThread, presentCommentTarget } from '@inkeep/openknowledge-core/comments-api';
import { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { expect, onTestFinished, test, vi } from 'vitest';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { setEditorDocument } from '../editor/extensions/doc-context.ts';
import { sharedExtensions } from '../editor/extensions/shared.ts';
import type { CommentsFailure, CommentsResult } from './v1-client.ts';
import {
  attachPendingCommentAnchor,
  type CapturedCommentSelection,
  captureCommentSelection,
  commentMarkCleanupNeeded,
  commentRangeCannotHoldMark,
  commentTextTarget,
  createAnchoredCommentThread,
  deleteAnchoredCommentThread,
  deriveCommentThreadAnchorStates,
  locateCommentThreadRanges,
  locateQuotedCommentRange,
  reattachCommentThread,
  registerPendingCommentAnchor,
  releasePendingCommentAnchor,
} from './v1-lifecycle.ts';

const ALT = 'Architecture diagram';
const PASSAGE = 'selected words';
const SENTENCE = `Before the ${PASSAGE} and after.`;
const thread: CommentThread = {
  brainId: FIXTURE_BRAIN_ID,
  id: 'thread-1',
  documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
  target: { kind: 'text', quote: null, prefix: null, suffix: null },
  visibility: 'shared',
  createdBy: { id: 'principal-1', name: '', image: null, email: '' },
  actor: null,
  status: 'open',
  createdAt: new Date(1000).toISOString(),
  updatedAt: null,
  path: null,
  passage: null,
  messages: [
    {
      brainId: FIXTURE_BRAIN_ID,
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
      id: 'message-1',
      threadId: 'thread-1',
      createdBy: { id: 'principal-1', name: '', image: null, email: '' },
      actor: null,
      resolvedDocuments: [],
      resolvedMentions: [],
      body: 'Please check this.',
      createdAt: new Date(1000).toISOString(),
      updatedAt: null,
    },
  ],
};

function editorFor(source: string): Editor {
  const manager = new MarkdownManager({ extensions: sharedExtensions });
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: sharedExtensions,
    content: manager.parse(source),
  });
  onTestFinished(() => editor.destroy());
  return editor;
}

test('an empty thread list needs no search through the document', () => {
  const { doc } = editorFor('Text without open discussions').state;
  const scans = vi.spyOn(doc, 'descendants');
  expect(locateCommentThreadRanges(doc, [])).toEqual([]);
  expect(scans).not.toHaveBeenCalled();
});

function countDocumentChanges(editor: Editor): () => number {
  let changes = 0;
  editor.on('transaction', ({ transaction }) => {
    if (transaction.docChanged) changes += 1;
  });
  return () => changes;
}

function imageEditor(): { editor: Editor; range: { from: number; to: number } } {
  const editor = editorFor(`Intro.\n\n<img src="diagram.png" alt="${ALT}" />\n\nAfter.\n`);
  const from = editor.state.doc.child(0).nodeSize;
  const image = editor.state.doc.nodeAt(from);
  if (image?.type.name !== 'jsxComponent') throw new Error('Expected a block image.');
  return { editor, range: { from, to: from + image.nodeSize } };
}

function apiReturning(
  onCreate: () => void = () => {},
  onDelete: () => CommentsResult<string> = () => ({ ok: true, value: thread.id }),
) {
  return {
    create: vi.fn(async (): Promise<CommentsResult<CommentThread>> => {
      onCreate();
      return { ok: true, value: thread };
    }),
    delete: vi.fn(async (): Promise<CommentsResult<string>> => onDelete()),
    update: vi.fn(),
  };
}

function editorWithSelectedPassage(): { editor: Editor; selection: CapturedCommentSelection } {
  const editor = editorFor(SENTENCE);
  const from = SENTENCE.indexOf(PASSAGE) + 1;
  editor.commands.setTextSelection({ from, to: from + PASSAGE.length });
  const selection = captureCommentSelection(editor);
  if (selection === null) throw new Error('Expected a valid selection.');
  return { editor, selection };
}

function requestFor(selection: CapturedCommentSelection) {
  return { docId: 'doc-1', visibility: 'shared', body: 'Please check this.', selection } as const;
}

function markedText(editor: Editor): string | null {
  const range = findCommentThreadRange(editor.state.doc, thread.id);
  return range && editor.state.doc.textBetween(range.from, range.to);
}

function editorWithSelectedCode() {
  const before = 'const message = "';
  const text = 'selected words';
  const from = before.length + 1;
  const to = from + text.length;
  const editor = editorFor(`\`\`\`ts\n${before}${text}";\n\`\`\`\n`);
  editor.commands.setTextSelection({ from, to });
  return { editor, from, to, text };
}

test('keeps comments as quotes when the document connection has not announced code anchor support', async () => {
  const { editor } = editorWithSelectedCode();
  const websocketProvider = new HocuspocusProviderWebsocket({
    url: 'ws://localhost/collab',
    autoConnect: false,
  });
  const provider = new HocuspocusProvider({ name: 'legacy-doc', websocketProvider });
  setEditorDocument(editor, provider.document, provider);
  onTestFinished(() => {
    provider.destroy();
    websocketProvider.destroy();
    provider.document.destroy();
  });

  const selection = captureCommentSelection(editor);
  if (selection === null) throw new Error('Expected a valid selection inside the code block.');
  expect(commentRangeCannotHoldMark(editor, selection)).toBe(true);
  expect(reattachCommentThread(editor, thread.id)).toEqual({
    ok: false,
    reason: 'invalid-selection',
  });
  const api = apiReturning();
  expect(
    await createAnchoredCommentThread(
      editor,
      {
        docId: 'doc-1',
        visibility: 'shared',
        body: 'Please check this.',
        selection,
      },
      api,
    ),
  ).toEqual({ ok: true, thread });
  expect(api.create).toHaveBeenCalledWith(
    expect.objectContaining({ target: expect.objectContaining({ quote: selection.text }) }),
  );
  expect(findCommentThreadRange(editor.state.doc, thread.id)).toBeNull();
});

test('creates a thread on the selected text inside a code block', async () => {
  const { editor, from, to, text } = editorWithSelectedCode();
  const selection = captureCommentSelection(editor);
  if (selection === null) throw new Error('Expected a valid selection inside the code block.');
  expect(selection).toEqual({ from, to, text });

  const result = await createAnchoredCommentThread(
    editor,
    {
      docId: 'doc-1',
      visibility: 'shared',
      body: 'Please check this.',
      selection,
    },
    apiReturning(),
  );

  expect(result).toEqual({ ok: true, thread });
  expect(findCommentThreadRange(editor.state.doc, thread.id)).toEqual({
    threadId: thread.id,
    from,
    to,
  });
});

test('an unfamiliar target cannot be placed even if a previous text mark remains', () => {
  const { editor } = editorWithSelectedCode();
  expect(reattachCommentThread(editor, thread.id)).toEqual({ ok: true });
  const changed: CommentThread = { ...thread, target: { kind: 'unknown', raw: { kind: 'image' } } };
  expect(deriveCommentThreadAnchorStates(editor, [changed])).toEqual([
    { thread: changed, anchorState: 'unsupported', anchorText: null },
  ]);
  expect(locateCommentThreadRanges(editor.state.doc, [changed])).toEqual([]);
});

test('re-places a context-lost thread on selected code without changing its Markdown', () => {
  const { editor, from, to, text } = editorWithSelectedCode();
  const manager = new MarkdownManager({ extensions: sharedExtensions });
  const before = manager.serialize(editor.getJSON());

  expect(deriveCommentThreadAnchorStates(editor, [thread])).toEqual([
    { thread, anchorState: 'context-lost', anchorText: null },
  ]);
  expect(reattachCommentThread(editor, thread.id)).toEqual({ ok: true });
  expect(locateCommentThreadRanges(editor.state.doc, [thread])).toEqual([
    { threadId: thread.id, from, to },
  ]);
  expect(deriveCommentThreadAnchorStates(editor, [thread])).toEqual([
    { thread, anchorState: 'attached', anchorText: text },
  ]);
  expect(manager.serialize(editor.getJSON())).toBe(before);
});

test('captures an image by its alt text and posts it without a mark', async () => {
  const { editor, range } = imageEditor();

  const selection = captureCommentSelection(editor, range);
  expect(selection).toEqual({ ...range, text: ALT });
  if (selection === null) return;
  const changes = countDocumentChanges(editor);

  const result = await createAnchoredCommentThread(
    editor,
    {
      docId: 'doc-1',
      visibility: 'shared',
      body: 'Please check this.',
      selection,
    },
    apiReturning(),
  );

  expect(commentRangeCannotHoldMark(editor, selection)).toBe(true);
  expect(result).toEqual({ ok: true, thread });
  expect(changes()).toBe(0);
  const target = commentTextTarget(editor, selection);
  expect(target).toMatchObject({ kind: 'text', quote: ALT });
  expect(
    deriveCommentThreadAnchorStates(editor, [{ ...thread, target: presentCommentTarget(target) }]),
  ).toEqual([
    {
      thread: { ...thread, target: presentCommentTarget(target) },
      anchorState: 'attached',
      anchorText: ALT,
    },
  ]);
});

test('reports a lost anchor, not success, when the image is deleted while the comment posts', async () => {
  const { editor, range } = imageEditor();
  const selection = captureCommentSelection(editor, range);
  if (selection === null) throw new Error('Expected a valid selection.');

  const result = await createAnchoredCommentThread(
    editor,
    {
      docId: 'doc-1',
      visibility: 'shared',
      body: 'Please check this.',
      selection,
    },
    apiReturning(() => {
      editor.commands.setContent('<p>x</p>');
    }),
  );

  expect(result).toEqual({ ok: false, stage: 'anchor', reason: 'invalid-selection', thread });
});

test('declines to re-place a comment on a selected image, since it cannot hold the mark', () => {
  const { editor, range } = imageEditor();
  editor.commands.setNodeSelection(range.from);
  const changes = countDocumentChanges(editor);

  expect(reattachCommentThread(editor, thread.id)).toEqual({
    ok: false,
    reason: 'invalid-selection',
  });
  expect(changes()).toBe(0);
});

test('a text selection can hold the mark', () => {
  const editor = editorFor('Before the selected words and after.');
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 12, 26)),
  );

  expect(commentRangeCannotHoldMark(editor, editor.state.selection)).toBe(false);
});

test('places a requested thread by its mark or, without one, by its quote, and leaves out unrequested marks and threads with neither', () => {
  const editor = editorFor('Before the selected words and after.');
  onTestFinished(() => editor.destroy());
  const from = 'Before the '.length + 1;
  const selection = { from, to: from + 'selected words'.length, text: 'selected words' };
  const quoted = {
    ...thread,
    id: 'quoted',
    target: presentCommentTarget(commentTextTarget(editor, selection)),
  };
  const bare = { ...thread, id: 'bare' };
  editor.commands.setTextSelection({ from: 1, to: 7 });
  editor.commands.setCommentThread(thread.id);
  editor.commands.setTextSelection({ from: 30, to: 35 });
  editor.commands.setCommentThread('unrequested');

  const placed = locateCommentThreadRanges(editor.state.doc, [thread, quoted, bare]);

  expect(new Map(placed.map((range) => [range.threadId, [range.from, range.to]]))).toEqual(
    new Map([
      [thread.id, [1, 7]],
      ['quoted', [selection.from, selection.to]],
    ]),
  );
});

test('a quoted passage that now appears twice is ambiguous, not lost', () => {
  const sentence = 'Before the selected words and after.';
  const editor = editorFor(sentence);
  const quotedThread: CommentThread = {
    ...thread,
    target: { kind: 'text', quote: 'selected words', prefix: 'Before the ', suffix: ' and after.' },
  };
  const rewrittenThread: CommentThread = {
    ...thread,
    target: { kind: 'text', quote: 'words that were rewritten away', prefix: null, suffix: null },
  };
  expect(deriveCommentThreadAnchorStates(editor, [quotedThread])).toEqual([
    { thread: quotedThread, anchorState: 'attached', anchorText: 'selected words' },
  ]);

  editor.commands.insertContentAt(editor.state.doc.content.size - 1, ` ${sentence}`);

  expect(deriveCommentThreadAnchorStates(editor, [quotedThread, rewrittenThread])).toEqual([
    { thread: quotedThread, anchorState: 'ambiguous', anchorText: null },
    { thread: rewrittenThread, anchorState: 'context-lost', anchorText: null },
  ]);
});

test('marks the passage of a queued comment after earlier text moved it', () => {
  const passage = 'selected words';
  const editor = editorFor(`Before the ${passage} and after.`);
  const from = 'Before the '.length + 1;
  const selection = captureCommentSelection(editor, { from, to: from + passage.length });
  if (selection === null) throw new Error('the passage could not be captured');
  registerPendingCommentAnchor('operation-shifted', editor, selection);
  editor.commands.insertContentAt(1, 'New start. ');

  expect(attachPendingCommentAnchor('operation-shifted', 'thread-1')).toBe('marked');

  const range = findCommentThreadRange(editor.state.doc, 'thread-1');
  expect(editor.state.doc.textBetween(range?.from ?? 0, range?.to ?? 0)).toBe(passage);
  expect(attachPendingCommentAnchor('operation-shifted', 'thread-2')).toBe('missing');
});

test('creates the thread from the words around the selection, then marks exactly those words', async () => {
  const { editor, selection } = editorWithSelectedPassage();
  const api = apiReturning(() => expect(markedText(editor)).toBeNull());

  expect(await createAnchoredCommentThread(editor, requestFor(selection), api)).toEqual({
    ok: true,
    thread,
  });

  expect(api.create).toHaveBeenCalledWith({
    docId: 'doc-1',
    target: { kind: 'text', quote: PASSAGE, prefix: 'Before the ', suffix: ' and after.' },
    visibility: 'shared',
    body: 'Please check this.',
  });
  expect(markedText(editor)).toBe(PASSAGE);
});

test('creates no thread for an empty selection', async () => {
  const api = apiReturning();

  expect(
    await createAnchoredCommentThread(
      editorFor(SENTENCE),
      requestFor({ from: 2, to: 2, text: '' }),
      api,
    ),
  ).toEqual({ ok: false, stage: 'selection', reason: 'invalid-selection' });
  expect(api.create).not.toHaveBeenCalled();
});

test.each([
  {
    during: 'the words changed',
    act: (editor: Editor, { from, to }: CapturedCommentSelection) =>
      editor.commands.insertContentAt({ from, to }, 'changed'),
    reason: 'selection-changed',
  },
  {
    during: 'the page closed',
    act: (editor: Editor) => editor.destroy(),
    reason: 'editor-unavailable',
  },
])(
  'keeps the posted thread and says its words are lost when $during while it posted',
  async ({ act, reason }) => {
    const { editor, selection } = editorWithSelectedPassage();
    const api = apiReturning(() => act(editor, selection));

    expect(await createAnchoredCommentThread(editor, requestFor(selection), api)).toEqual({
      ok: false,
      stage: 'anchor',
      reason,
      thread,
    });
    expect(api.delete).not.toHaveBeenCalled();
  },
);

test('posts a comment once when it is submitted twice before the first answer', async () => {
  const { editor, selection } = editorWithSelectedPassage();
  const api = apiReturning();

  const answers = await Promise.all([
    createAnchoredCommentThread(editor, requestFor(selection), api),
    createAnchoredCommentThread(editor, requestFor(selection), api),
  ]);

  expect(answers).toEqual([
    { ok: true, thread },
    { ok: true, thread },
  ]);
  expect(api.create).toHaveBeenCalledTimes(1);
});

test('leaves the page unmarked when a refused queued comment later reports a thread', () => {
  const { editor, selection } = editorWithSelectedPassage();
  registerPendingCommentAnchor('operation-refused', editor, selection);
  releasePendingCommentAnchor('operation-refused');

  expect(attachPendingCommentAnchor('operation-refused', thread.id)).toBe('missing');
  expect(markedText(editor)).toBeNull();
});

test('deleting a thread removes its mark and keeps the words', async () => {
  const { editor } = editorWithSelectedPassage();
  editor.commands.setCommentThread(thread.id);
  const api = apiReturning(undefined, () => {
    expect(markedText(editor)).toBe(PASSAGE);
    return { ok: true, value: thread.id };
  });

  expect(await deleteAnchoredCommentThread(editor, thread.id, api)).toEqual({
    ok: true,
    threadId: thread.id,
  });
  expect(api.delete).toHaveBeenCalledWith(thread.id);
  expect(markedText(editor)).toBeNull();
  expect(editor.state.doc.textContent).toBe(SENTENCE);
});

test('a thread that could not be deleted keeps its mark', async () => {
  const { editor } = editorWithSelectedPassage();
  editor.commands.setCommentThread(thread.id);
  const failure: CommentsFailure = {
    ok: false,
    reason: 'unavailable',
    status: 503,
    source: 'api',
  };

  expect(
    await deleteAnchoredCommentThread(
      editor,
      thread.id,
      apiReturning(undefined, () => failure),
    ),
  ).toEqual({ ok: false, stage: 'thread-delete', failure });
  expect(markedText(editor)).toBe(PASSAGE);
});

test('says the mark was left behind when the page closes while its thread is deleted', async () => {
  const { editor } = editorWithSelectedPassage();
  editor.commands.setCommentThread(thread.id);

  expect(
    await deleteAnchoredCommentThread(
      editor,
      thread.id,
      apiReturning(undefined, () => {
        editor.destroy();
        return { ok: true, value: thread.id };
      }),
    ),
  ).toEqual({
    ok: false,
    stage: 'anchor-remove',
    threadId: thread.id,
    reason: 'editor-unavailable',
  });
});

const ANCHORLESS_TARGETS: Parameters<typeof presentCommentTarget>[0][] = [
  { kind: 'property', key: 'status', path: [] },
  { kind: 'document' },
];

test.each(ANCHORLESS_TARGETS)('a comment on a $kind is never lost for want of a mark', (target) => {
  const onTarget: CommentThread = { ...thread, target: presentCommentTarget(target) };

  expect(deriveCommentThreadAnchorStates(editorFor(SENTENCE), [onTarget])).toEqual([
    { thread: onTarget, anchorState: 'attached', anchorText: null },
  ]);
});

test('finds a quoted passage again after earlier text moves it', () => {
  const { editor, selection } = editorWithSelectedPassage();
  const target = presentCommentTarget(commentTextTarget(editor, selection));
  editor.commands.insertContentAt(1, 'New start. ');

  const range = locateQuotedCommentRange(editor.state.doc, { ...thread, target });

  expect(range && editor.state.doc.textBetween(range.from, range.to)).toBe(PASSAGE);
});

test('sends no quote for a passage too long to post', () => {
  const passage = 'x'.repeat(1_048_576);
  const editor = editorFor('');
  editor.commands.setContent({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: passage }] }],
  });
  const selection = captureCommentSelection(editor, { from: 1, to: 1 + passage.length });
  if (selection === null) throw new Error('Expected a valid selection.');

  expect(commentTextTarget(editor, selection)).toEqual({ kind: 'text' });
});

test('needs mark cleanup on delete only for an editable page or a thread with a mark', () => {
  const { editor } = editorWithSelectedPassage();
  editor.commands.setCommentThread(thread.id);

  expect(commentMarkCleanupNeeded(editor, 'thread-2')).toBe(true);
  editor.setEditable(false);
  expect(commentMarkCleanupNeeded(editor, thread.id)).toBe(true);
  expect(commentMarkCleanupNeeded(editor, 'thread-2')).toBe(false);
});

const VIEW_ONLY_ACTIONS: readonly {
  readonly action: string;
  readonly marked: boolean;
  act(
    editor: Editor,
    selection: CapturedCommentSelection,
    api: ReturnType<typeof apiReturning>,
  ): unknown;
  readonly answer: unknown;
}[] = [
  {
    action: 'posting a comment',
    marked: false,
    act: (editor, selection, api) =>
      createAnchoredCommentThread(editor, requestFor(selection), api),
    answer: { ok: true, thread },
  },
  {
    action: 'placing a lost comment again',
    marked: false,
    act: (editor) => reattachCommentThread(editor, thread.id),
    answer: { ok: false, reason: 'editor-read-only' },
  },
  {
    action: 'deleting a marked thread',
    marked: true,
    act: (editor, _selection, api) => deleteAnchoredCommentThread(editor, thread.id, api),
    answer: { ok: true, threadId: thread.id },
  },
];

test.each(VIEW_ONLY_ACTIONS)(
  '$action never changes a page its reader can only view',
  async ({ marked, act, answer }) => {
    const { editor, selection } = editorWithSelectedPassage();
    if (marked) editor.commands.setCommentThread(thread.id);
    editor.setEditable(false);
    const changes = countDocumentChanges(editor);

    const api = apiReturning();
    expect(await act(editor, selection, api)).toEqual(answer);
    if (marked) expect(api.delete).toHaveBeenCalledWith(thread.id);

    expect(changes()).toBe(0);
    expect(markedText(editor)).toBe(marked ? PASSAGE : null);
  },
);

test.each([
  { where: 'where it was', textBefore: '' },
  { where: 'after earlier text moved its words', textBefore: 'New start. ' },
])(
  'a queued comment that posts once the page is view-only leaves it unmarked, $where',
  ({ textBefore }) => {
    const { editor, selection } = editorWithSelectedPassage();
    registerPendingCommentAnchor('operation-view-only', editor, selection);
    if (textBefore) editor.commands.insertContentAt(1, textBefore);
    editor.setEditable(false);
    const changes = countDocumentChanges(editor);

    expect(attachPendingCommentAnchor('operation-view-only', thread.id)).toBe('read-only');
    expect(attachPendingCommentAnchor('operation-view-only', thread.id)).toBe('missing');

    expect(changes()).toBe(0);
    expect(markedText(editor)).toBeNull();
  },
);
