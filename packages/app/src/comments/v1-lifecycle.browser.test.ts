import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { findCommentThreadRange, MarkdownManager } from '@inkeep/openknowledge-core';
import { type CommentThread, presentCommentTarget } from '@inkeep/openknowledge-core/comments-api';
import { Editor } from '@tiptap/core';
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
  deleteAnchoredCommentThread,
  deriveCommentThreadAnchorStates,
  locateCommentThreadRanges,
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
  messages: [],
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

function captured(
  editor: Editor,
  range?: { readonly from: number; readonly to: number },
): CapturedCommentSelection {
  return captureCommentSelection(editor, range) ?? expect.unreachable('nothing was selected');
}

function editorWithSelectedPassage(): { editor: Editor; selection: CapturedCommentSelection } {
  const editor = editorFor(SENTENCE);
  const from = SENTENCE.indexOf(PASSAGE) + 1;
  editor.commands.setTextSelection({ from, to: from + PASSAGE.length });
  return { editor, selection: captured(editor) };
}

function editorWithSelectedCode(): { editor: Editor; selection: CapturedCommentSelection } {
  const before = 'const message = "';
  const editor = editorFor(`\`\`\`ts\n${before}${PASSAGE}";\n\`\`\`\n`);
  const from = before.length + 1;
  editor.commands.setTextSelection({ from, to: from + PASSAGE.length });
  return { editor, selection: captured(editor) };
}

function markedText(editor: Editor): string | null {
  const range = findCommentThreadRange(editor.state.doc, thread.id);
  return range && editor.state.doc.textBetween(range.from, range.to);
}

function countDocumentChanges(editor: Editor): () => number {
  let changes = 0;
  editor.on('transaction', ({ transaction }) => {
    if (transaction.docChanged) changes += 1;
  });
  return () => changes;
}

function apiDeleting(
  onDelete: () => CommentsResult<string> = () => ({ ok: true, value: thread.id }),
) {
  return { delete: vi.fn(async () => onDelete()), update: vi.fn() };
}

test('a queued comment quotes its words with the text around them and, once posted, marks exactly those words after earlier text moved them', () => {
  const { editor, selection } = editorWithSelectedPassage();
  expect(captureCommentSelection(editor, { from: 2, to: 2 })).toBeNull();
  expect(commentRangeCannotHoldMark(editor, selection)).toBe(false);
  expect(commentTextTarget(editor, selection)).toEqual({
    kind: 'text',
    quote: PASSAGE,
    prefix: 'Before the ',
    suffix: ' and after.',
  });
  registerPendingCommentAnchor('operation-shifted', editor, selection);
  editor.commands.insertContentAt(1, 'New start. ');

  expect(attachPendingCommentAnchor('operation-shifted', thread.id)).toBe('marked');

  expect(markedText(editor)).toBe(PASSAGE);
  expect(attachPendingCommentAnchor('operation-shifted', 'thread-2')).toBe('missing');
});

test.each([
  {
    meanwhile: 'its words were replaced',
    act: (editor: Editor, { from, to }: CapturedCommentSelection) =>
      editor.commands.insertContentAt({ from, to }, 'changed'),
  },
  {
    meanwhile: 'someone typed into its words',
    act: (editor: Editor, { from }: CapturedCommentSelection) =>
      editor.commands.insertContentAt(from + 3, 'x'),
  },
  { meanwhile: 'the page closed', act: (editor: Editor) => editor.destroy() },
])('a queued comment that posts after $meanwhile leaves the page unmarked', ({ act }) => {
  const { editor, selection } = editorWithSelectedPassage();
  registerPendingCommentAnchor('operation-lost', editor, selection);
  act(editor, selection);

  expect(attachPendingCommentAnchor('operation-lost', thread.id)).toBe('unmarked');
  if (!editor.isDestroyed) expect(markedText(editor)).toBeNull();
});

test('a refused queued comment that later reports a thread leaves the page unmarked', () => {
  const { editor, selection } = editorWithSelectedPassage();
  registerPendingCommentAnchor('operation-refused', editor, selection);
  releasePendingCommentAnchor('operation-refused');

  expect(attachPendingCommentAnchor('operation-refused', thread.id)).toBe('missing');
  expect(markedText(editor)).toBeNull();
});

test('a comment on code in a document whose connection did not announce code comments stays a quote', () => {
  const { editor, selection } = editorWithSelectedCode();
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
  registerPendingCommentAnchor('operation-legacy', editor, selection);

  expect(commentRangeCannotHoldMark(editor, selection)).toBe(true);
  expect(commentTextTarget(editor, selection)).toMatchObject({ quote: PASSAGE });
  expect(reattachCommentThread(editor, thread.id)).toEqual({
    ok: false,
    reason: 'invalid-selection',
  });
  expect(attachPendingCommentAnchor('operation-legacy', thread.id)).toBe('unmarked');
  expect(markedText(editor)).toBeNull();
});

test('places a lost thread again on selected code without changing its Markdown', () => {
  const { editor, selection } = editorWithSelectedCode();
  const manager = new MarkdownManager({ extensions: sharedExtensions });
  const before = manager.serialize(editor.getJSON());
  expect(deriveCommentThreadAnchorStates(editor, [thread])).toEqual([
    { thread, anchorState: 'context-lost', anchorText: null },
  ]);

  expect(reattachCommentThread(editor, thread.id)).toEqual({ ok: true });

  expect(locateCommentThreadRanges(editor.state.doc, [thread])).toEqual([
    { threadId: thread.id, from: selection.from, to: selection.to },
  ]);
  expect(deriveCommentThreadAnchorStates(editor, [thread])).toEqual([
    { thread, anchorState: 'attached', anchorText: PASSAGE },
  ]);
  expect(manager.serialize(editor.getJSON())).toBe(before);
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

test('a comment on an image quotes its alt text, finds the image by it and never changes the page', () => {
  const editor = editorFor(`Intro.\n\n<img src="diagram.png" alt="${ALT}" />\n\nAfter.\n`);
  const from = editor.state.doc.child(0).nodeSize;
  const image = editor.state.doc.nodeAt(from);
  if (image?.type.name !== 'jsxComponent') throw new Error('Expected a block image.');
  const range = { from, to: from + image.nodeSize };
  const selection = captured(editor, range);
  const target = commentTextTarget(editor, selection);
  const onImage = { ...thread, target: presentCommentTarget(target) };
  editor.commands.setNodeSelection(from);
  registerPendingCommentAnchor('operation-image', editor, selection);
  const changes = countDocumentChanges(editor);

  expect(selection).toEqual({ ...range, text: ALT });
  expect(target).toMatchObject({ kind: 'text', quote: ALT });
  expect(commentRangeCannotHoldMark(editor, selection)).toBe(true);
  expect(attachPendingCommentAnchor('operation-image', thread.id)).toBe('unmarked');
  expect(reattachCommentThread(editor, thread.id)).toEqual({
    ok: false,
    reason: 'invalid-selection',
  });
  expect(changes()).toBe(0);
  expect(deriveCommentThreadAnchorStates(editor, [onImage])).toEqual([
    { thread: onImage, anchorState: 'attached', anchorText: ALT },
  ]);
});

test('places a requested thread by its mark or, without one, by its quote after earlier text moved it, and leaves out unrequested marks and threads with neither', () => {
  const { editor, selection } = editorWithSelectedPassage();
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
  editor.commands.insertContentAt(1, 'New start. ');

  const placed = locateCommentThreadRanges(editor.state.doc, [thread, quoted, bare]);

  expect(
    new Map(
      placed.map(({ threadId, from, to }) => [threadId, editor.state.doc.textBetween(from, to)]),
    ),
  ).toEqual(
    new Map([
      [thread.id, 'Before'],
      ['quoted', PASSAGE],
    ]),
  );
});

test('a quoted passage that now appears twice is ambiguous, not lost', () => {
  const editor = editorFor(SENTENCE);
  const quotedThread: CommentThread = {
    ...thread,
    target: { kind: 'text', quote: PASSAGE, prefix: 'Before the ', suffix: ' and after.' },
  };
  const rewrittenThread: CommentThread = {
    ...thread,
    target: { kind: 'text', quote: 'words that were rewritten away', prefix: null, suffix: null },
  };
  expect(deriveCommentThreadAnchorStates(editor, [quotedThread])).toEqual([
    { thread: quotedThread, anchorState: 'attached', anchorText: PASSAGE },
  ]);

  editor.commands.insertContentAt(editor.state.doc.content.size - 1, ` ${SENTENCE}`);

  expect(deriveCommentThreadAnchorStates(editor, [quotedThread, rewrittenThread])).toEqual([
    { thread: quotedThread, anchorState: 'ambiguous', anchorText: null },
    { thread: rewrittenThread, anchorState: 'context-lost', anchorText: null },
  ]);
});

test('a comment on a property or the whole document is never lost for want of a mark', () => {
  const targets: Parameters<typeof presentCommentTarget>[0][] = [
    { kind: 'property', key: 'status', path: [] },
    { kind: 'document' },
  ];
  const threads = targets.map((target) => ({ ...thread, target: presentCommentTarget(target) }));

  expect(deriveCommentThreadAnchorStates(editorFor(SENTENCE), threads)).toEqual(
    threads.map((each) => ({ thread: each, anchorState: 'attached', anchorText: null })),
  );
});

test('sends no quote for a passage too long to post', () => {
  const passage = 'x'.repeat(65_537);
  const editor = editorFor('');
  editor.commands.setContent({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: passage }] }],
  });

  expect(commentTextTarget(editor, captured(editor, { from: 1, to: 1 + passage.length }))).toEqual({
    kind: 'text',
  });
});

test('deleting a thread removes its mark and keeps the words', async () => {
  const { editor } = editorWithSelectedPassage();
  editor.commands.setCommentThread(thread.id);
  const api = apiDeleting(() => {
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
      apiDeleting(() => failure),
    ),
  ).toEqual({ ok: false, stage: 'thread-delete', failure });
  expect(markedText(editor)).toBe(PASSAGE);
});

test('says the mark was left behind when the page closes while its thread is deleted', async () => {
  const { editor } = editorWithSelectedPassage();
  editor.commands.setCommentThread(thread.id);
  const api = apiDeleting(() => {
    editor.destroy();
    return { ok: true, value: thread.id };
  });

  expect(await deleteAnchoredCommentThread(editor, thread.id, api)).toEqual({
    ok: false,
    stage: 'anchor-remove',
    threadId: thread.id,
    reason: 'editor-unavailable',
  });
});

test('a page its reader can only view is never changed by posting, placing or deleting a comment', async () => {
  const { editor, selection } = editorWithSelectedPassage();
  editor.commands.setCommentThread('thread-marked');
  registerPendingCommentAnchor('operation-view-only', editor, selection);
  expect(commentMarkCleanupNeeded(editor, thread.id)).toBe(true);
  editor.setEditable(false);
  const changes = countDocumentChanges(editor);
  const api = apiDeleting(() => ({ ok: true, value: 'thread-marked' }));

  expect(attachPendingCommentAnchor('operation-view-only', thread.id)).toBe('read-only');
  expect(attachPendingCommentAnchor('operation-view-only', thread.id)).toBe('missing');
  expect(reattachCommentThread(editor, thread.id)).toEqual({
    ok: false,
    reason: 'editor-read-only',
  });
  expect(commentMarkCleanupNeeded(editor, 'thread-marked')).toBe(true);
  expect(commentMarkCleanupNeeded(editor, thread.id)).toBe(false);
  expect(await deleteAnchoredCommentThread(editor, 'thread-marked', api)).toMatchObject({
    ok: true,
  });

  expect(api.delete).toHaveBeenCalledExactlyOnceWith('thread-marked');
  expect(changes()).toBe(0);
  expect(markedText(editor)).toBeNull();
  expect(findCommentThreadRange(editor.state.doc, 'thread-marked')).not.toBeNull();
});
