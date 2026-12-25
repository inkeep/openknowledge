import { act, cleanup, render, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { afterEach, expect, test, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  scope: { backendId: 'backend', brainKey: 'workspace', principalId: 'me' },
  access: { canEdit: false, canComment: true, writeHold: null as string | null },
  list: vi.fn(),
  clear: vi.fn(async () => {}),
  readThread: vi.fn(),
  findRange: vi.fn((doc: { markPresent: boolean }) =>
    doc.markPresent ? { from: 1, to: 2 } : null,
  ),
}));

vi.mock('@inkeep/openknowledge-core/extensions/comment-thread-mark', () => ({
  findCommentThreadRange: fixture.findRange,
}));
vi.mock('@/editor/document-access', () => ({ useDocumentAccess: () => fixture.access }));
vi.mock('./use-comment-draft', () => ({ useCommentDraftScope: () => fixture.scope }));
vi.mock('./comment-draft-repository', () => ({
  openCommentDraftSession: async () => ({}),
  listCommentAnchorCleanups: fixture.list,
  clearCommentAnchorCleanup: fixture.clear,
}));
vi.mock('./v1-client', () => ({ readCommentThread: fixture.readThread }));
vi.mock('./v1-lifecycle', () => ({
  isReadOnlyCommentEditor: (editor: Editor) => !editor.isDestroyed && !editor.isEditable,
}));

import { CommentAnchorCleanupStatus } from './CommentAnchorCleanupStatus';

const NOTE = { account: 'me', scope: 'workspace', docId: 'doc', threadId: 'thread' };

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  fixture.access = { canEdit: false, canComment: true, writeHold: null };
});

test('a leftover highlight stays, and its note is kept, while its thread still exists or cannot be read', async () => {
  fixture.access = { canEdit: true, canComment: true, writeHold: null };
  fixture.list.mockResolvedValue([NOTE, { ...NOTE, threadId: 'unread' }]);
  const answer = Promise.withResolvers<{ ok: false; reason: 'unavailable' }>();
  fixture.readThread.mockImplementation((threadId: string) =>
    threadId === 'unread' ? answer.promise : Promise.resolve({ ok: true, value: {} }),
  );
  const unset = vi.fn(() => true);
  const editor = {
    isDestroyed: false,
    isEditable: true,
    state: { doc: { markPresent: true } },
    commands: { unsetCommentThread: unset },
  };
  render(<CommentAnchorCleanupStatus docId="doc" editor={editor as unknown as Editor} />);
  await waitFor(() => expect(fixture.readThread).toHaveBeenCalledTimes(2));

  await act(async () => answer.resolve({ ok: false, reason: 'unavailable' }));

  expect(unset).not.toHaveBeenCalled();
  expect(fixture.clear).not.toHaveBeenCalled();
});

test('removes a deleted thread highlight once when the access check that held the editor read-only finishes', async () => {
  fixture.access = { canEdit: true, canComment: true, writeHold: 'checking' };
  fixture.list.mockResolvedValue([NOTE]);
  fixture.readThread.mockResolvedValue({ ok: false, reason: 'not-found' });
  const doc = { markPresent: true };
  const unset = vi.fn(() => {
    doc.markPresent = false;
    return true;
  });
  const editor = {
    isDestroyed: false,
    isEditable: false,
    state: { doc },
    commands: { unsetCommentThread: unset },
  };
  const view = render(
    <CommentAnchorCleanupStatus docId="doc" editor={editor as unknown as Editor} />,
  );
  await act(async () => {});
  expect(fixture.list).not.toHaveBeenCalled();
  expect(fixture.readThread).not.toHaveBeenCalled();
  expect(unset).not.toHaveBeenCalled();

  editor.isEditable = true;
  fixture.access = { canEdit: true, canComment: true, writeHold: null };
  view.rerender(<CommentAnchorCleanupStatus docId="doc" editor={editor as unknown as Editor} />);

  await waitFor(() => expect(fixture.clear).toHaveBeenCalledWith({}, 'thread'));
  expect(unset).toHaveBeenCalledTimes(1);
  expect(fixture.list).toHaveBeenCalledTimes(1);
  expect(fixture.readThread).toHaveBeenCalledTimes(1);
});

test('a deleted thread highlight stays when the editor turns read-only while the thread is being checked', async () => {
  fixture.access = { canEdit: true, canComment: true, writeHold: null };
  fixture.list.mockResolvedValue([NOTE]);
  const answer = Promise.withResolvers<{ ok: false; reason: 'not-found' }>();
  fixture.readThread.mockReturnValue(answer.promise);
  const unset = vi.fn(() => true);
  const editor = {
    isDestroyed: false,
    isEditable: true,
    state: { doc: { markPresent: true } },
    commands: { unsetCommentThread: unset },
  };
  render(<CommentAnchorCleanupStatus docId="doc" editor={editor as unknown as Editor} />);
  await waitFor(() => expect(fixture.readThread).toHaveBeenCalledTimes(1));

  editor.isEditable = false;
  await act(async () => answer.resolve({ ok: false, reason: 'not-found' }));

  expect(unset).not.toHaveBeenCalled();
  expect(fixture.clear).not.toHaveBeenCalled();
});
