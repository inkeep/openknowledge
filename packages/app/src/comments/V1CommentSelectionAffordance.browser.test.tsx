import { Toolbar } from '@base-ui/react/toolbar';
import {
  type CommentMention,
  serializeCommentDraft,
} from '@inkeep/openknowledge-core/comments-api';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, renderHook, screen, waitFor } from '@testing-library/react';
import { Editor, isMacOS } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { documentIndexOf } from '@/editor/document-index';
import { DOCUMENT_SCROLL_HOST_CLASS } from '@/editor/document-scrollports';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { ParkingActivity } from '@/lib/activity-park';
import { switchBrainScope } from '@/lib/brain-scope';
import { currentLeaveRequests, resetLeaveRequestsForTests } from '@/lib/leave-requests';
import {
  __resetPaneVisibilityStoreForTests,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { useControlledTime } from '../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CommentBubbleButton } from './CommentBubbleButton';
import {
  expectScrollingFieldFillsItsBox,
  OVERFLOWING_COMMENT,
} from './comment-composer-geometry.test-helper';
import {
  flushCommentDrafts,
  installCommentDraftUnloadHandler,
  registerCommentDraftFlush,
} from './comment-draft-lifecycle';
import {
  enqueueCommentOperation,
  listCommentDrafts,
  listCommentOutbox,
  openCommentDraftSession,
  saveCommentDraft,
} from './comment-draft-repository';
import { __resetCommentsAvailabilityForTests, setCommentsAvailable } from './provider';
import { emitStartComment } from './thread-bus';
import { useCommentDraft, useCommentDraftScope } from './use-comment-draft';
import { V1CommentSelectionAffordance } from './V1CommentSelectionAffordance';
import { pendingCommentAnchors } from './v1-lifecycle';

const fixture = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = {
    agents: [] as { id: string; name: string }[],
    drafts: new Map<
      string,
      Pick<ReturnType<typeof useCommentDraft>, 'ready' | 'error'> & { enabled: boolean }
    >(),
    context: { principal: null as { id: string } | null },
    listeners,
    signIn(principal: { id: string } | null) {
      state.context = { principal };
      for (const listener of listeners) listener();
    },
  };
  return state;
});

vi.mock('@/editor/DocumentContext', async () => {
  const { useSyncExternalStore } = await import('react');
  const subscribe = (listener: () => void) => {
    fixture.listeners.add(listener);
    return () => fixture.listeners.delete(listener);
  };
  return {
    useOptionalDocumentContext: () => useSyncExternalStore(subscribe, () => fixture.context),
  };
});
vi.mock('./use-mentionable-agents', () => ({ useMentionableAgents: () => fixture.agents }));
vi.mock(import('./comment-draft-repository'), { spy: true });
vi.mock('../editor/mentions/mention-discovery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../editor/mentions/mention-discovery')>()),
  loadMentionPeople: async () => [],
  loadMentionPages: async () => [],
}));

vi.mock('./use-comment-draft', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./use-comment-draft')>();
  return {
    ...actual,
    useCommentDraft: (options: Parameters<typeof actual.useCommentDraft>[0]) => {
      const draft = actual.useCommentDraft(options);
      fixture.drafts.set(options.id, { ...draft, enabled: options.enabled !== false });
      return draft;
    },
  };
});

const passage = 'Seeded before the desktop opened.';
const DOC_ID = 'doc_01m7p56r9wf3jtg6dpvx1et013';

const BRAIN_ID = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
if (BRAIN_ID === undefined) throw new Error('the fixture brain id was refused');

beforeEach(() => {
  fixture.agents = [];
  fixture.context = { principal: { id: 'comment-author' } };
  fixture.drafts.clear();
  enterListedBrain({
    brain: { host: 'device', brainId: BRAIN_ID },
    server: 'http://127.0.0.1:10001',
    name: 'project',
    folder: null,
  });
});

afterEach(resetLeaveRequestsForTests);
afterEach(__resetPaneVisibilityStoreForTests);
afterEach(__resetCommentsAvailabilityForTests);
afterEach(__resetPageListCacheForTests);

afterEach(async () => {
  try {
    await waitFor(() => {
      for (const [id, draft] of fixture.drafts) {
        if (draft.enabled && draft.ready !== true) {
          throw new Error(`Comment draft ${id} is not ready`, { cause: draft.error });
        }
      }
    });
  } finally {
    cleanup();
    vi.resetAllMocks();
    vi.restoreAllMocks();
    switchBrainScope({ brainPath: null });
  }
});

function pageWithEditor(paneWidthPx?: number) {
  const pane = document.createElement('div');
  const host = document.createElement('div');
  if (paneWidthPx !== undefined) {
    pane.classList.add(DOCUMENT_SCROLL_HOST_CLASS);
    pane.style.width = `${paneWidthPx}px`;
  }
  pane.appendChild(host);
  document.body.appendChild(pane);
  const editor = new Editor({
    element: host,
    extensions: [StarterKit],
    content: `<p>${passage}</p>`,
  });
  onTestFinished(() => {
    editor.destroy();
    pane.remove();
  });
  return { editor, pane };
}

function selectPassage(editor: Editor): void {
  editor.commands.setTextSelection({ from: 1, to: passage.length + 1 });
  editor.view.focus();
  expect(editor.state.doc.textBetween(editor.state.selection.from, editor.state.selection.to)).toBe(
    passage,
  );
  expect(document.activeElement).toBe(editor.view.dom);
}

function selectedDocument({
  paneWidthPx,
  docId: firstDocId = DOC_ID,
}: {
  paneWidthPx?: number;
  docId?: string | null;
} = {}) {
  const { editor, pane } = pageWithEditor(paneWidthPx);
  const inTab = (docId: string | null, shown: boolean) => (
    <ParkingActivity visible={shown}>
      <V1CommentSelectionAffordance
        editor={editor}
        documentPath="selection-comment"
        docId={docId}
        shortcutEnabled
      />
    </ParkingActivity>
  );
  const { rerender } = renderWithI18n(inTab(firstDocId, true));
  selectPassage(editor);
  return {
    editor,
    pane,
    showTab: (shown: boolean) => rerender(inTab(firstDocId, shown)),
    showDocument: (docId: string | null) => rerender(inTab(docId, true)),
  };
}

function pretendCloudWeb(): void {
  const mark = document.createElement('meta');
  mark.name = LAUNCHER_SHELL_META_NAME;
  mark.content = CLOUD_WEB_SHELL_META_CONTENT;
  document.head.prepend(mark);
  onTestFinished(() => mark.remove());
}

async function commentDrafts() {
  const { result } = renderHook(useCommentDraftScope);
  if (result.current === null) throw new Error('The comment draft scope did not resolve');
  return openCommentDraftSession(result.current);
}

async function invokeComment() {
  const modifier = isMacOS() ? 'Meta' : 'Control';
  await userEvent.keyboard(`{${modifier}>}{Shift>}m{/Shift}{/${modifier}}`);
}

function holdFrames() {
  const callbacks = new Map<number, FrameRequestCallback>();
  const request = window.requestAnimationFrame.bind(window);
  const cancel = window.cancelAnimationFrame.bind(window);
  const requestSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    const id = request(() => {});
    cancel(id);
    callbacks.set(id, callback);
    return id;
  });
  const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
    if (!callbacks.delete(id)) cancel(id);
  });
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    requestSpy.mockRestore();
    cancelSpy.mockRestore();
    const pending = [...callbacks.values()];
    callbacks.clear();
    for (const callback of pending) callback(performance.now());
  };
  onTestFinished(release);
  return { callbacks, release };
}

test('selection comment preserves the document while earlier recovery is pending', async () => {
  const { editor } = selectedDocument();
  const pending = Promise.withResolvers<void>();
  let entered = false;
  const unregister = registerCommentDraftFlush(() => {
    entered = true;
    return pending.promise;
  });
  onTestFinished(async () => {
    unregister();
    await act(async () => pending.resolve());
  });
  await invokeComment();
  expect(entered).toBe(true);
  expect(screen.queryByRole('textbox', { name: 'Add a comment' })).toBeNull();
  await userEvent.keyboard('x');
  expect(editor.getText()).toBe(passage);
  unregister();
  await act(async () => pending.resolve());
  await expect.element(page.getByRole('textbox', { name: 'Add a comment' })).toHaveFocus();
});

test('selection comment preserves the document before deferred composer focus', async () => {
  const { editor } = selectedDocument();
  const frames = holdFrames();
  let witnessRan = false;
  requestAnimationFrame(() => {
    witnessRan = true;
  });
  await invokeComment();
  await expect.element(page.getByRole('textbox', { name: 'Add a comment' })).toBeVisible();
  const composer = screen.getByRole('textbox', { name: 'Add a comment' });
  expect(document.activeElement).not.toBe(composer);
  expect(witnessRan).toBe(false);
  await userEvent.keyboard('x');
  expect(editor.getText()).toBe(passage);
  await act(async () => frames.release());
  expect(witnessRan).toBe(true);
  await expect.element(page.getByRole('textbox', { name: 'Add a comment' })).toHaveFocus();
});

test('in a narrow Cloud pane, a long comment scrolls inside its card and leaves every control in it', async () => {
  pretendCloudWeb();
  selectedDocument({ paneWidthPx: 316 });
  await invokeComment();
  const composer = page.getByRole('textbox', { name: 'Add a comment' });
  await expect.element(composer).toHaveFocus();
  await userEvent.fill(composer, OVERFLOWING_COMMENT);
  await expect.element(composer).toMatchTextContent('Line 24 of a comment');

  const card = screen.getByTestId('comment-composer');
  await waitFor(() => expect(card.getBoundingClientRect().width).toBeLessThanOrEqual(300.5));
  expectScrollingFieldFillsItsBox(composer.element(), card, card);
  const cardRect = card.getBoundingClientRect();
  const text = document.createRange();
  text.selectNodeContents(composer.element());
  expect(text.getBoundingClientRect().left - cardRect.left).toBeGreaterThanOrEqual(8);
  const outside = [
    screen.getByRole('radio', { name: 'Everyone' }),
    screen.getByRole('radio', { name: 'Only me' }),
    screen.getByRole('button', { name: 'Emoji' }),
    screen.getByRole('button', { name: 'Add Comment (Enter)' }),
  ].filter((control) => {
    const rect = control.getBoundingClientRect();
    return (
      rect.left < cardRect.left - 0.5 ||
      rect.right > cardRect.right + 0.5 ||
      rect.top < cardRect.top - 0.5 ||
      rect.bottom > cardRect.bottom + 0.5
    );
  });
  expect(
    outside.map((control) => control.getAttribute('aria-label') ?? control.textContent),
  ).toEqual([]);
  await flushCommentDrafts();
});

test('in Cloud, the arrow keys choose who can see the comment on the way to the post button, which posts it that way', async () => {
  pretendCloudWeb();
  selectedDocument();
  await writeComment('Later');
  const everyone = page.getByRole('radio', { name: 'Everyone' });
  const onlyMe = page.getByRole('radio', { name: 'Only me' });
  const post = page.getByRole('button', { name: 'Add Comment (Enter)' });
  const press = async (key: string) => {
    await userEvent.keyboard(`{${key}}`);
    await new Promise((painted) => requestAnimationFrame(() => requestAnimationFrame(painted)));
    return document.activeElement;
  };
  act(() => everyone.element().focus());

  expect(await press('ArrowRight')).toBe(onlyMe.element());
  await expect.element(onlyMe).toBeChecked();
  expect(await press('ArrowLeft')).toBe(everyone.element());
  await expect.element(everyone).toBeChecked();
  expect(await press('ArrowRight')).toBe(onlyMe.element());
  expect(await press('ArrowRight')).toBe(post.element());
  await expect.element(onlyMe).toBeChecked();
  expect(await press('ArrowLeft')).toBe(onlyMe.element());
  expect(await press('ArrowLeft')).toBe(everyone.element());
  act(() => post.element().focus());
  expect(await press('ArrowLeft')).toBe(onlyMe.element());
  await expect.element(onlyMe, { message: 'reached from the post button' }).toBeChecked();
  expect(await press('ArrowLeft')).toBe(everyone.element());
  act(() => post.element().focus());
  act(() => screen.getByRole('radio', { name: 'Only me' }).click());
  await expect.element(onlyMe, { message: 'pressed without moving focus' }).toBeChecked();
  act(() => post.element().focus());

  await userEvent.keyboard('{Enter}');
  const drafts = await commentDrafts();
  await waitFor(async () =>
    expect(await listCommentOutbox(drafts)).toMatchObject([
      { operation: { payload: { body: 'Later', visibility: 'private' } } },
    ]),
  );
});

test('restored local selection drafts post privately with person names as plain text, and leave the passage unselected', async () => {
  setPageListCache({
    pages: new Set(['notes/plan']),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    documentIndex: documentIndexOf(new Set([storedDocumentPath('notes/plan')]), true),
  });
  const { editor } = selectedDocument();
  const session = await commentDrafts();
  const { from, to } = editor.state.selection;
  const body = 'Hi Jane and Plan';
  const file: CommentMention = { kind: 'file', target: 'notes/plan', start: 12, end: 16 };
  await saveCommentDraft(
    session,
    {
      id: JSON.stringify(['text', DOC_ID, from, to, passage]),
      kind: 'text',
      docId: DOC_ID,
      targetContext: { selection: { from, to, text: passage } },
      value: {
        body,
        mentions: [{ userId: 'usr_7km2xp9qa4ls', start: 3, end: 7 }, file],
        visibility: 'shared',
      },
    },
    null,
  );

  await invokeComment();
  const field = await screen.findByRole('textbox', { name: 'Add a comment' });
  await waitFor(() => expect(field.textContent).toBe(body));
  expect(field.querySelector('[data-comment-person]')).toBeNull();
  expect(field.querySelector('[data-comment-file]')?.textContent).toBe('Plan');
  expect(screen.queryByRole('radiogroup')).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(field));
  const elsewhere = document.createElement('input');
  document.body.append(elsewhere);
  onTestFinished(() => elsewhere.remove());
  act(() => elsewhere.focus());
  await waitFor(() => expect(field.tabIndex).toBe(-1));
  expect(field.querySelector('a[href]')?.textContent).toBe('Plan');
  await userEvent.click(screen.getByRole('button', { name: 'Add Comment (Enter)' }));

  await waitFor(async () =>
    expect(await listCommentOutbox(session)).toMatchObject([
      {
        displayDraft: { body, mentions: [file], visibility: 'private' },
        operation: {
          kind: 'create',
          payload: {
            target: { kind: 'text', quote: passage },
            visibility: 'private',
            body: serializeCommentDraft(body, [file]),
          },
        },
        anchorState: 'pending',
      },
    ]),
  );
  await waitFor(() => expect(field.isConnected).toBe(false));
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  expect(document.activeElement).not.toBe(editor.view.dom);
  expect(editor.state.selection).toMatchObject({ from: to, to });
  expect(pendingCommentAnchors(editor.state)).toHaveLength(1);
});

test('a comment on a page this person can only read is queued without waiting for its highlight', async () => {
  const { editor } = selectedDocument();
  act(() => editor.setEditable(false));
  act(() => emitStartComment(editor));
  const composer = page.getByRole('textbox', { name: 'Add a comment' });
  await expect.element(composer).toHaveFocus();
  await userEvent.keyboard('Read{Enter}');

  const drafts = await commentDrafts();
  await waitFor(async () => expect(await listCommentOutbox(drafts)).toHaveLength(1));
  const [queued] = await listCommentOutbox(drafts);
  expect(queued).toMatchObject({
    operation: { payload: { target: { quote: passage }, body: 'Read' } },
    anchor: { text: passage },
  });
  expect(queued).not.toHaveProperty('anchorState');
  expect(pendingCommentAnchors(editor.state)).toEqual([]);
});

test('Safari returns focus to the new comment for VoiceOver before browsing mentions', async () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Macintosh Version/26.6 Safari/605.1.15');
  fixture.agents = [{ id: 'codex-acp', name: 'Codex' }];
  selectedDocument();
  const focused: (EventTarget | null)[] = [];
  const record = (event: FocusEvent) => focused.push(event.target);
  document.addEventListener('focusin', record);
  onTestFinished(() => document.removeEventListener('focusin', record));
  await invokeComment();
  const input = page.getByRole('textbox', { name: 'Add a comment' });
  await expect.element(input).toHaveFocus();
  await expect.poll(() => focused.filter((target) => target === input.element())).toHaveLength(2);
  await userEvent.keyboard('@Co');
  await expect.element(page.getByRole('option', { name: /^Codex.*Your agent/ })).toBeVisible();
});

test('a new comment can ask one of your agents, stored by its id', async () => {
  fixture.agents = [{ id: 'codex-acp', name: 'Codex' }];
  selectedDocument();
  await writeComment('@Co');
  await userEvent.click(page.getByRole('option', { name: /^Codex.*Your agent/ }));
  await userEvent.keyboard(' tighten{Enter}');

  const drafts = await commentDrafts();
  await waitFor(async () =>
    expect(await listCommentOutbox(drafts)).toMatchObject([
      { operation: { payload: { body: '<@a:codex-acp> tighten', visibility: 'private' } } },
    ]),
  );
});

test('what is typed on, still in bold, while a comment is being queued is what the composer opens with next', async () => {
  const { editor } = selectedDocument();
  await invokeComment();
  await userEvent.click(await screen.findByRole('textbox', { name: 'Add a comment' }));
  await userEvent.keyboard('{ControlOrMeta>}b{/ControlOrMeta}first');
  const queueing = Promise.withResolvers<void>();
  const settle = Promise.withResolvers<void>();
  vi.mocked(enqueueCommentOperation).mockImplementationOnce(async (...args) => {
    queueing.resolve();
    await settle.promise;
    return await enqueueCommentOperation(...args);
  });
  await userEvent.keyboard('{Enter}');
  await queueing.promise;
  await userEvent.keyboard(' more');
  await act(async () => settle.resolve());
  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Add a comment' })).toBeNull());

  selectPassage(editor);
  await invokeComment();
  const again = await screen.findByRole('textbox', { name: 'Add a comment' });
  await waitFor(() => expect(again.querySelector('strong')?.textContent).toBe('more'));
  expect(again.textContent).toBe('more');
});

test('unsent comment warns only until its local recovery write completes', async () => {
  const uninstall = installCommentDraftUnloadHandler();
  onTestFinished(uninstall);
  const { result } = renderHook(() =>
    useCommentDraft({
      id: 'recovery-control',
      kind: 'text',
      docId: DOC_ID,
    }),
  );
  await waitFor(() => expect(result.current.ready).toBe(true));
  const pending = new Event('beforeunload', { cancelable: true });
  act(() => {
    result.current.setValue({ body: 'Unsent comment', mentions: [] });
    window.dispatchEvent(pending);
  });
  expect(pending.defaultPrevented).toBe(true);
  await act(async () => result.current.flush());
  expect(result.current.value.body).toBe('Unsent comment');
  const saved = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(saved);
  expect(saved.defaultPrevented).toBe(false);
});

function failDraftSaves() {
  const put = IDBObjectStore.prototype.put;
  return vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
    this: IDBObjectStore,
    value,
    key,
  ) {
    const request = put.call(this, value, key);
    if (this.transaction.db.name === 'ok-comment-drafts' && this.name === 'records') {
      this.transaction.abort();
    }
    return request;
  });
}

async function holdDraftStore(): Promise<() => void> {
  const opened = Promise.withResolvers<IDBDatabase>();
  const request = indexedDB.open('ok-comment-drafts');
  request.onsuccess = () => opened.resolve(request.result);
  request.onerror = () => opened.reject(request.error);
  const db = await opened.promise;
  const transaction = db.transaction('records', 'readwrite');
  transaction.oncomplete = () => db.close();
  let held = true;
  const keepAlive = () => {
    if (held) transaction.objectStore('records').count().onsuccess = keepAlive;
  };
  keepAlive();
  const release = () => {
    held = false;
  };
  onTestFinished(release);
  return release;
}

async function failedRecoveryDraft() {
  failDraftSaves();
  const { result } = renderHook(() =>
    useCommentDraft({
      id: 'earlier-comment',
      kind: 'text',
      docId: 'earlier-document',
      initialValue: { body: '', mentions: [] },
    }),
  );
  await waitFor(() => expect(result.current.ready).toBe(true));
  act(() => result.current.setValue({ body: 'Unfinished earlier comment', mentions: [] }));
  await waitFor(() => expect(result.current.error).not.toBeNull());
  expect(result.current.dirty).toBe(true);
  const uninstall = installCommentDraftUnloadHandler();
  onTestFinished(uninstall);
  const pending = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(pending);
  expect(pending.defaultPrevented).toBe(true);
  return result;
}

function plantElsewhere(): HTMLElement {
  const elsewhere = document.createElement('button');
  elsewhere.textContent = 'Elsewhere';
  Object.assign(elsewhere.style, { position: 'fixed', right: '0', bottom: '0' });
  document.body.append(elsewhere);
  onTestFinished(() => elsewhere.remove());
  return elsewhere;
}

async function writeComment(text: string) {
  await invokeComment();
  const composer = page.getByRole('textbox', { name: 'Add a comment' });
  await expect.element(composer).toHaveFocus();
  await userEvent.keyboard(text);
  await expect.element(composer).toHaveTextContent(text);
  return composer;
}

function closeRefused() {
  return page.getByRole('alert').filter({ hasText: 'Retry or close without recovery.' });
}

test('a click outside closes the composer once its text is saved on the device, not before, and the text is there when it opens again', async () => {
  const { editor } = selectedDocument();
  const elsewhere = plantElsewhere();
  const saves = failDraftSaves();
  const composer = await writeComment('Unsaved');

  await userEvent.click(elsewhere);
  await expect.element(closeRefused()).toBeVisible();
  await expect.element(composer).toHaveTextContent('Unsaved');

  saves.mockRestore();
  await userEvent.click(elsewhere);
  await expect.element(composer).not.toBeInTheDocument();

  selectPassage(editor);
  await invokeComment();
  await expect.element(composer).toHaveTextContent('Unsaved');
  await flushCommentDrafts();
});

test('once Escape could not save the text, Retry and Close without recovery each return to the page, behind the passage', async () => {
  const { editor } = selectedDocument();
  let saves = failDraftSaves();
  const composer = await writeComment('Unsaved');
  await userEvent.keyboard('{Escape}');
  await expect.element(closeRefused()).toBeVisible();
  await expect.element(composer).toHaveFocus();

  saves.mockRestore();
  await userEvent.click(page.getByRole('button', { name: 'Retry' }));
  await expect.element(composer).not.toBeInTheDocument();
  await expect.poll(() => document.activeElement).toBe(editor.view.dom);
  await userEvent.keyboard('!');
  expect(editor.state.doc.firstChild?.textContent).toBe(`${passage}!`);

  selectPassage(editor);
  await invokeComment();
  await expect.element(composer).toHaveTextContent('Unsaved');
  await expect.element(composer).toHaveFocus();
  saves = failDraftSaves();
  await userEvent.keyboard('?');
  await userEvent.keyboard('{Escape}');
  await expect.element(closeRefused()).toBeVisible();
  await userEvent.click(page.getByRole('button', { name: 'Close without recovery' }));
  await expect.element(composer).not.toBeInTheDocument();
  await expect.poll(() => document.activeElement).toBe(editor.view.dom);
  await userEvent.keyboard('.');
  expect(editor.state.doc.firstChild?.textContent).toBe(`${passage}.!`);
  saves.mockRestore();
});

async function draftsReady() {
  await expect
    .poll(
      () =>
        fixture.drafts.size > 0 &&
        [...fixture.drafts.values()].every((draft) => draft.ready || !draft.enabled),
    )
    .toBe(true);
}

async function openWords(
  editor: Editor,
  from: number,
  words: string,
  to: number = from + words.length,
) {
  expect(editor.state.doc.textBetween(from, to, '\n')).toBe(words);
  editor.commands.setTextSelection({ from, to });
  editor.view.focus();
  await invokeComment();
  const field = page.getByRole('textbox', { name: 'Add a comment' });
  await expect.element(field).toHaveFocus();
  await draftsReady();
  return field;
}

async function leaveDraft(body: string) {
  const field = page.getByRole('textbox', { name: 'Add a comment' });
  await expect.element(field).toHaveFocus();
  if (body) {
    await userEvent.keyboard(body);
    await expect.element(field).toHaveTextContent(body);
  }
  await userEvent.keyboard('{Escape}');
  await expect.element(field).not.toBeInTheDocument();
}

function openPage(docId: string, content: string) {
  const { editor } = selectedDocument({ docId });
  editor.commands.setContent(content);
  return editor;
}

test('an unsent comment comes back on its words after an edit above, and is gone once sent', async () => {
  pretendCloudWeb();
  const line = 'The date is Friday.';
  const editor = openPage('above', `<p>Plans.</p><p>${line}</p>`);
  const field = await openWords(editor, 9, line);
  const onlyMe = page.getByRole('radio', { name: 'Only me' });
  await userEvent.click(onlyMe);
  await leaveDraft('Check it');
  editor.commands.insertContentAt(1, 'New ');
  await openWords(editor, 13, line);
  expect(field.element().textContent).toBe('Check it');
  expect(onlyMe.element()).toBeChecked();

  await userEvent.keyboard(' twice{Enter}');
  await expect.element(field).not.toBeInTheDocument();
  const session = await commentDrafts();
  expect(await listCommentOutbox(session)).toMatchObject([
    { operation: { payload: { body: 'Check it twice', visibility: 'private' } } },
  ]);
  expect(await listCommentDrafts(session)).toEqual([]);
  await openWords(editor, 13, line);
  expect(field.element().textContent).toBe('');
});

test.each([
  { intro: 'Final ideas.', unsent: 'Only for East' },
  { intro: 'Final ideas for spring.', unsent: '' },
])(
  'a rewrite that repeats the line below another heading puts no comment there ($intro)',
  async ({ intro, unsent }) => {
    const line = 'To be decided.';
    const editor = openPage('copied', `<p>First plans.</p><h2>East</h2><p>${line}</p>`);
    const field = await openWords(editor, 21, line);
    await leaveDraft('Only for East');
    editor.commands.setContent(
      `<p>${intro}</p><h2>East</h2><p>${line}</p><h2>West</h2><p>${line}</p>`,
    );
    const east = intro.length + 9;
    await openWords(editor, east, line);
    expect(field.element().textContent).toBe(unsent);
    await leaveDraft('');
    await openWords(editor, east + line.length + 8, line);
    expect(field.element().textContent).toBe('');
  },
);

test('a rewrite that keeps the letters of one repeated line for another moves no draft', async () => {
  pretendCloudWeb();
  const line = 'To be decided.';
  const editor = openPage('teams', `<h2>East</h2><p>${line}</p><h2>West</h2><p>${line}</p>`);
  const east = 'East'.length + 3;
  const west = east + line.length + 'West'.length + 4;
  const field = await openWords(editor, east, line);
  const onlyMe = page.getByRole('radio', { name: 'Only me' });
  await userEvent.click(onlyMe);
  await leaveDraft('East budget');
  await openWords(editor, west, line);
  await userEvent.click(page.getByRole('radio', { name: 'Everyone' }));
  await leaveDraft('West budget');
  editor.commands.deleteRange({ from: east - 1, to: west - 1 });
  await openWords(editor, east, line);
  expect(field.element().textContent).toBe('East budget');
  expect(onlyMe.element()).toBeChecked();
});

test('a deleted line leaves no draft on a similar line even when only one copy remains', async () => {
  const first = 'West district: due today for sales.';
  const last = 'East district: due today for support.';
  const editor = openPage('removed', `<p>${first}</p><p>${last}</p>`);
  const field = await openWords(editor, first.length + 18, 'due today');
  await leaveDraft('Call support');
  editor.commands.setContent(`<p>${first}</p>`);
  await openWords(editor, 16, 'due today');
  expect(field.element().textContent).toBe('');
});

test('Retry offers the words to the next passage alone, and the old one keeps its copy', async () => {
  pretendCloudWeb();
  const editor = openPage('retried', '<p>Spring and autumn</p>');
  const field = await openWords(editor, 1, 'Spring');
  const onlyMe = page.getByRole('radio', { name: 'Only me' });
  await userEvent.click(onlyMe);
  await expect.element(field).toHaveFocus();
  const changeAndRetry = async () => {
    editor.commands.insertContentAt({ from: 1, to: 7 }, 'Winter');
    await userEvent.keyboard('{Enter}');
    await userEvent.click(page.getByRole('button', { name: 'Retry' }));
    await expect.element(field).not.toBeInTheDocument();
  };
  const restoreAndReopen = async () => {
    editor.commands.insertContentAt({ from: 1, to: 7 }, 'Spring');
    await openWords(editor, 1, 'Spring');
    expect(field.element().textContent).toBe('Reserve seats');
  };
  await userEvent.keyboard('Reserve seats');
  await changeAndRetry();
  await openWords(editor, 12, 'autumn');
  expect(field.element().textContent).toBe('Reserve seats');
  expect(onlyMe.element()).toBeChecked();
  act(() => screen.getByRole('radio', { name: 'Only me' }).focus());
  await userEvent.click(field);
  await leaveDraft('');
  await openWords(editor, 12, 'autumn');
  expect(field.element().textContent).toBe('');
  await leaveDraft('');

  await restoreAndReopen();
  await changeAndRetry();
  await openWords(editor, 12, 'autumn');
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
  await leaveDraft('Rake leaves');
  await restoreAndReopen();
  await changeAndRetry();
  await openWords(editor, 12, 'autumn');
  expect(field.element().textContent).toBe('Rake leaves');
  await leaveDraft('');
  await restoreAndReopen();
  await changeAndRetry();
  await openWords(editor, 1, 'Winter');
  await userEvent.keyboard('{Enter}');
  await expect.element(field).not.toBeInTheDocument();
  const session = await commentDrafts();
  expect(await listCommentOutbox(session)).toMatchObject([
    {
      operation: {
        payload: { target: { quote: 'Winter' }, visibility: 'private', body: 'Reserve seats' },
      },
    },
  ]);
  const kept = (await listCommentDrafts(session)).map(({ value }) => value.body);
  expect(kept.toSorted()).toEqual(['Rake leaves', 'Reserve seats']);
});

test('Retry offers what the box holds once it is saved, to a passage commented on before too', async () => {
  pretendCloudWeb();
  const editor = openPage('slow', '<p>Spring and autumn</p>');
  const field = await openWords(editor, 12, 'autumn');
  await userEvent.keyboard('Rake leaves{Enter}');
  await expect.element(field).not.toBeInTheDocument();
  await openWords(editor, 1, 'Spring');
  const release = await holdDraftStore();
  await userEvent.keyboard('Reserve seats');
  editor.commands.insertContentAt({ from: 1, to: 7 }, 'Winter');
  await userEvent.keyboard('{Enter}');
  await userEvent.click(page.getByRole('button', { name: 'Retry' }));
  const onlyMe = page.getByRole('radio', { name: 'Only me' });
  await userEvent.click(onlyMe);
  await expect.element(onlyMe).toBeChecked();
  release();
  await expect.element(field).not.toBeInTheDocument();

  await openWords(editor, 12, 'autumn');
  expect(field.element().textContent).toBe('Reserve seats');
  expect(onlyMe.element()).toBeChecked();
  await userEvent.keyboard('{Enter}');
  await expect.element(field).not.toBeInTheDocument();
  expect(await listCommentOutbox(await commentDrafts())).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        operation: expect.objectContaining({
          payload: expect.objectContaining({ body: 'Reserve seats', visibility: 'private' }),
        }),
      }),
    ]),
  );
});

test('Retry after a failed save offers nothing elsewhere while the words are unchanged', async () => {
  const editor = openPage('unsaved', '<p>Spring and autumn</p>');
  const field = await openWords(editor, 1, 'Spring');
  const saves = failDraftSaves();
  await userEvent.keyboard('Reserve seats{Escape}');
  await expect.element(closeRefused()).toBeVisible();
  saves.mockRestore();
  await userEvent.click(page.getByRole('button', { name: 'Retry' }));
  await expect.element(field).not.toBeInTheDocument();

  await openWords(editor, 12, 'autumn');
  expect(field.element().textContent).toBe('');
  await leaveDraft('');
  await openWords(editor, 1, 'Spring');
  expect(field.element().textContent).toBe('Reserve seats');
});

test('Retry passes on an offer that storage kept from being shown, but not one that was erased', async () => {
  const editor = openPage('unread', '<p>Spring and autumn</p>');
  const field = await openWords(editor, 1, 'Spring');
  await userEvent.keyboard('Reserve seats');
  editor.commands.insertContentAt({ from: 1, to: 7 }, 'Winter');
  const retry = page.getByRole('button', { name: 'Retry' });
  await userEvent.keyboard('{Enter}');
  await userEvent.click(retry);
  await expect.element(field).not.toBeInTheDocument();

  vi.mocked(listCommentDrafts).mockRejectedValueOnce(new Error('storage'));
  editor.commands.setTextSelection({ from: 12, to: 18 });
  editor.view.focus();
  await invokeComment();
  await userEvent.click(retry);
  await expect.element(field).not.toBeInTheDocument();
  await openWords(editor, 12, 'autumn');
  expect(field.element().textContent).toBe('Reserve seats');

  editor.commands.insertContentAt({ from: 12, to: 18 }, 'summer');
  await userEvent.keyboard('{Enter}');
  await expect.element(retry).toBeVisible();
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}{Backspace}');
  await expect.element(field).toHaveTextContent('');
  await userEvent.click(retry);
  await expect.element(field).not.toBeInTheDocument();
  await openWords(editor, 1, 'Winter');
  expect(field.element().textContent).toBe('');
});

test('Retry keeps an offer at its passage when it could not be stored before sending it', async () => {
  const editor = openPage('unchecked', '<p>Spring and autumn</p>');
  const field = await openWords(editor, 1, 'Spring');
  await userEvent.keyboard('Reserve seats');
  editor.commands.insertContentAt({ from: 1, to: 7 }, 'Winter');
  const retry = page.getByRole('button', { name: 'Retry' });
  await userEvent.keyboard('{Enter}');
  await userEvent.click(retry);
  await expect.element(field).not.toBeInTheDocument();

  await openWords(editor, 12, 'autumn');
  expect(field.element().textContent).toBe('Reserve seats');
  vi.mocked(saveCommentDraft).mockRejectedValueOnce(new Error('storage'));
  await userEvent.keyboard('{Enter}');
  await userEvent.click(retry);
  await expect.element(field).not.toBeInTheDocument();
  await openWords(editor, 12, 'autumn');
  expect(field.element().textContent).toBe('Reserve seats');
});

test.each([
  { when: 'while the page has no document id yet', shown: null, later: DOC_ID },
  { when: 'once the document id has arrived', shown: DOC_ID, later: DOC_ID },
])(
  'Retry on a page without a document id offers the words $when, and closing keeps them',
  async ({ shown, later }) => {
    const { editor, showDocument } = selectedDocument({ docId: null });
    editor.commands.setContent('<p>Spring and autumn</p>');
    const field = await openWords(editor, 1, 'Spring');
    await userEvent.keyboard('Reserve seats');
    editor.commands.insertContentAt({ from: 1, to: 7 }, 'Winter');
    await userEvent.keyboard('{Enter}');
    await userEvent.click(page.getByRole('button', { name: 'Retry' }));
    await expect.element(field).not.toBeInTheDocument();
    showDocument(shown);
    await openWords(editor, 12, 'autumn');
    expect(field.element().textContent).toBe('Reserve seats');
    showDocument(later);
    await draftsReady();
    expect(field.element().textContent).toBe('Reserve seats');
    await leaveDraft('');
    await openWords(editor, 12, 'autumn');
    expect(field.element().textContent).toBe('Reserve seats');
  },
);

test('an unsent comment stays on its own page when another page has the same words', async () => {
  const { editor, showDocument } = selectedDocument({ docId: 'here' });
  const field = await openWords(editor, 1, passage);
  await leaveDraft('For this page');
  showDocument('elsewhere');
  await openWords(editor, 1, passage);
  expect(field.element().textContent).toBe('');
  await leaveDraft('');
  showDocument('here');
  await openWords(editor, 1, passage);
  expect(field.element().textContent).toBe('For this page');
});

test('two paragraphs and a code block with the same lines keep their unsent comments apart', async () => {
  const lines = 'Ship\nFriday';
  const editor = openPage('lines', `<p>Ship</p><p>Friday</p><pre><code>${lines}</code></pre>`);
  const field = await openWords(editor, 1, lines, 13);
  await leaveDraft('For the paragraphs');
  await openWords(editor, 15, lines);
  expect(field.element().textContent).toBe('');
});

test('a comment that another window has marked Only me and sent leaves an empty box here, and neither Undo nor Enter brings its words out', async () => {
  pretendCloudWeb();
  const editor = openPage('shared', '<p>Spring and autumn</p>');
  const field = await openWords(editor, 1, 'Spring');
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
  onTestFinished(() => void vi.useRealTimers());
  const later = () => vi.setSystemTime(Date.now() + 60_000);
  await userEvent.keyboard('Reserve seats');
  later();
  const session = await commentDrafts();
  await expect
    .poll(async () => (await listCommentDrafts(session)).map(({ value }) => value.body))
    .toEqual(['Reserve seats']);
  await userEvent.keyboard('!');
  const saved = async (body: string) => {
    const [draft] = await listCommentDrafts(session);
    if (draft?.value.body !== body) throw new Error('not saved yet');
    return draft;
  };
  const draft = await vi.waitFor(() => saved('Reserve seats!'));

  later();
  const value = { ...draft.value, body: 'Reserve seats', visibility: 'private' as const };
  const { record } = await saveCommentDraft(session, { ...draft, value }, draft.revision);
  await expect.element(field).toHaveTextContent('Reserve seats');
  await expect.element(page.getByRole('radio', { name: 'Only me' })).toBeChecked();
  const send = {
    kind: 'create' as const,
    operationId: crypto.randomUUID(),
    clientCreatedAt: 1,
    payload: {
      documentId: 'shared',
      target: { kind: 'text' as const },
      visibility: 'private' as const,
      body: 'Reserve seats',
    },
  };
  later();
  await enqueueCommentOperation(session, record.id, record.revision, send);
  await expect.element(field).toHaveTextContent('');
  later();

  await userEvent.keyboard('{ControlOrMeta>}zz{/ControlOrMeta}{Enter}');
  expect(field.element().textContent).toBe('');
  await userEvent.keyboard('Next{Enter}');

  await expect
    .poll(async () => (await listCommentOutbox(session)).map(({ operation }) => operation.payload))
    .toMatchObject([
      { body: 'Reserve seats', visibility: 'private' },
      { body: 'Next', visibility: 'private' },
    ]);
});

test('a draft from an earlier version opens only at its original position', async () => {
  const docId = 'earlier';
  const { editor } = selectedDocument({ docId });
  const { from, to } = editor.state.selection;
  await saveCommentDraft(
    await commentDrafts(),
    {
      id: JSON.stringify(['text', docId, from, to, passage]),
      docId,
      kind: 'text',
      targetContext: { selection: { from, to, text: passage } },
      value: { body: 'Saved earlier', mentions: [], visibility: 'private' },
    },
    null,
  );
  editor.commands.insertContentAt(1, 'Now ');
  editor.commands.setTextSelection({ from: from + 4, to: to + 4 });
  editor.view.focus();
  await invokeComment();
  const field = page.getByRole('textbox', { name: 'Add a comment' });
  await expect.element(field).toHaveFocus();
  await draftsReady();
  expect(field.element().textContent).toBe('');
  await leaveDraft('');
  editor.commands.deleteRange({ from: 1, to: 5 });
  await openWords(editor, from, passage);
  expect(field.element().textContent).toBe('Saved earlier');
});

test('a draft on a whole code block follows the block when text is inserted above', async () => {
  const editor = openPage('code', '<p>Notes</p><pre><code>print(1)</code></pre>');
  const selectBlock = () => {
    editor.commands.setNodeSelection(editor.state.doc.child(0).nodeSize);
    editor.view.focus();
  };
  selectBlock();
  const elsewhere = plantElsewhere();
  const composer = await writeComment('Explain this');
  await userEvent.click(elsewhere);
  await expect.element(composer).not.toBeInTheDocument();
  editor.commands.insertContentAt(1, 'Earlier ');
  selectBlock();
  await invokeComment();
  await expect.element(composer).toHaveFocus();
  await draftsReady();
  expect(composer.element().textContent).toBe('Explain this');
});

test('a draft on a repeated word waits for its old place, and no other occurrence gets it', async () => {
  const text = 'Date one. Date two. Date three.';
  const editor = openPage('repeated', `<p>${text}</p>`);
  const field = await openWords(editor, 11, 'Date');
  await leaveDraft('Second only');
  const added = 'New. ';
  editor.commands.insertContentAt(1, added);
  for (const from of [6, 16, 26]) {
    await openWords(editor, from, 'Date');
    expect(field.element().textContent).toBe('');
    await leaveDraft('');
  }
  editor.commands.deleteRange({ from: 1, to: added.length + 1 });
  await openWords(editor, 11, 'Date');
  expect(field.element().textContent).toBe('Second only');
});

test('Escape from the text or a button returns to the page, behind the passage and without scrolling, and the text is there when it opens again', async () => {
  const { editor, pane } = selectedDocument({ paneWidthPx: 400 });
  Object.assign(pane.style, { height: '200px', overflow: 'auto' });
  editor.commands.insertContentAt(editor.state.doc.content.size, '<p>Further down</p>'.repeat(40), {
    updateSelection: false,
  });
  const composer = await writeComment('Later');
  const scrolled = Promise.withResolvers<Event>();
  pane.addEventListener('scroll', scrolled.resolve, { once: true });
  pane.scrollTop = 500;
  await scrolled.promise;
  await flushCommentDrafts();
  await expect.element(composer).toBeVisible();
  await expect.element(composer).toHaveTextContent('Later');

  await userEvent.keyboard('{Escape}');
  await expect.element(composer).not.toBeInTheDocument();
  await expect.poll(() => document.activeElement).toBe(editor.view.dom);
  expect(pane.scrollTop).toBe(500);
  await userEvent.keyboard('!');
  expect(editor.state.doc.firstChild?.textContent).toBe(`${passage}!`);

  selectPassage(editor);
  await invokeComment();
  await expect.element(composer).toHaveTextContent('Later');
  await expect.element(composer).toHaveFocus();
  await userEvent.keyboard(' on');
  await expect.element(composer).toHaveTextContent('Later on');
  const emoji = page.getByRole('button', { name: 'Emoji' });
  act(() => emoji.element().focus());
  await expect.element(emoji).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(composer).not.toBeInTheDocument();
  await expect.poll(() => document.activeElement).toBe(editor.view.dom);

  selectPassage(editor);
  await invokeComment();
  await expect.element(composer).toHaveTextContent('Later on');
  await flushCommentDrafts();
});

test('typing on after sending a comment by keyboard goes behind the passage', async () => {
  const { editor } = selectedDocument();
  const composer = await writeComment('Done');

  await userEvent.keyboard('{ControlOrMeta>}{Enter}{/ControlOrMeta}');
  await expect.element(composer).not.toBeInTheDocument();
  await expect.poll(() => document.activeElement).toBe(editor.view.dom);
  await userEvent.keyboard('!');

  expect(editor.state.doc.firstChild?.textContent).toBe(`${passage}!`);
  await flushCommentDrafts();
});

test('a slow save after Escape from a button leaves the keyboard where the person has gone since', async () => {
  const { editor } = selectedDocument();
  const search = document.createElement('input');
  document.body.append(search);
  onTestFinished(() => search.remove());
  const composer = await writeComment('Saved');
  const releaseDrafts = await holdDraftStore();
  await userEvent.keyboard(' late');

  act(() => screen.getByRole('button', { name: 'Emoji' }).focus());
  await userEvent.keyboard('{Escape}');
  search.focus();
  await userEvent.keyboard('dres');
  await expect.element(composer).toBeInTheDocument();
  releaseDrafts();
  await expect.element(composer).not.toBeInTheDocument();
  await userEvent.keyboard('sing');

  expect(search.value).toBe('dressing');
  expect(editor.getText()).toBe(passage);
  await flushCommentDrafts();
});

test('Escape while composing with an input method keeps the composer and its text', async () => {
  selectedDocument();
  const composer = await writeComment('Read');
  await cdp().send('Input.imeSetComposition', { text: 'に', selectionStart: 1, selectionEnd: 1 });
  await expect.element(composer).toHaveTextContent('Readに');
  const composing: boolean[] = [];
  const witness = (event: KeyboardEvent) => composing.push(event.isComposing);
  window.addEventListener('keydown', witness, true);
  onTestFinished(() => window.removeEventListener('keydown', witness, true));

  await userEvent.keyboard('{Escape}');

  expect(composing).toEqual([true]);
  await expect.element(page.getByRole('dialog', { name: 'Add a comment' })).toBeVisible();
  await cdp().send('Input.insertText', { text: '日本' });
  await expect.element(composer).toHaveTextContent('Read日本');
  await flushCommentDrafts();
});

test('switching to another tab and back keeps the composer open with its text', async () => {
  const { showTab } = selectedDocument();
  const composer = await writeComment('Kept');

  act(() => showTab(false));
  await expect.element(page.getByRole('dialog', { name: 'Add a comment' })).not.toBeInTheDocument();
  act(() => showTab(true));

  await expect.element(composer).toHaveTextContent('Kept');
  await userEvent.click(composer);
  await userEvent.keyboard('{End}, too ');
  await expect.element(composer).toHaveTextContent('Kept, too');
  await userEvent.keyboard('{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}m');
  await expect.element(composer).toHaveTextContent('Kept, mtoo');

  useControlledTime();
  act(() => showTab(false));
  act(() => {
    vi.runOnlyPendingTimers();
  });
  vi.useRealTimers();
  act(() => showTab(true));

  await expect.element(composer).toHaveFocus();
  await userEvent.keyboard('e {End}next');
  await expect.element(composer).toHaveTextContent('Kept, me too next');
  await flushCommentDrafts();
});

test.each(['document', 'another control', 'destroyed document'] as const)(
  'canceling a selection comment preserves focus for %s',
  async (target) => {
    const { editor } = selectedDocument();
    const input = document.createElement('input');
    document.body.append(input);
    onTestFinished(() => input.remove());
    await failedRecoveryDraft();
    await invokeComment();
    const asked = await waitFor(() => {
      const [request] = currentLeaveRequests();
      if (request === undefined) throw new Error('no leave request');
      return request;
    });
    expect(asked.title).toBe("Couldn't save your unfinished comment");
    expect(screen.queryByRole('textbox', { name: 'Add a comment' })).toBeNull();
    if (target === 'another control') input.focus();
    if (target === 'destroyed document') editor.destroy();
    await act(async () => {
      asked.stay.run();
    });
    const expectedFocus =
      target === 'document'
        ? editor.view.dom
        : target === 'another control'
          ? input
          : document.body;
    await waitFor(() => expect(document.activeElement).toBe(expectedFocus));
    expect(screen.queryByRole('textbox', { name: 'Add a comment' })).toBeNull();
  },
);

function showEditorPane(onScreen: boolean): void {
  act(() =>
    paneVisibilityStore.publish({
      editor: { open: onScreen, onScreen },
      agents: null,
      terminal: null,
    }),
  );
}

test('the comment shortcut opens a composer only from the document, while its pane is on screen', async () => {
  const { editor } = selectedDocument();
  const card = page.getByTestId('comment-composer');
  showEditorPane(false);
  await invokeComment();
  expect(card.elements()).toEqual([]);

  showEditorPane(true);
  const search = document.createElement('input');
  document.body.append(search);
  onTestFinished(() => search.remove());
  search.focus();
  await invokeComment();
  expect(card.elements()).toEqual([]);
  expect(document.activeElement).toBe(search);
  expect(editor.state.selection.empty).toBe(false);

  selectPassage(editor);
  await invokeComment();
  await expect.element(card).toBeVisible();
  await flushCommentDrafts();
});

test('a composer opened before the document id is known stays open with its text once the id arrives', async () => {
  const { showDocument } = selectedDocument({ docId: null });
  const composer = await writeComment('Kept');

  showDocument(DOC_ID);

  await expect.element(page.getByRole('button', { name: 'Add Comment (Enter)' })).toBeEnabled();
  await expect.element(composer).toHaveTextContent('Kept');
  await flushCommentDrafts();
  await expect.element(composer).toHaveTextContent('Kept');
});

test('a composer bound to a document closes for good when another document shows, and stays open with its text while the id briefly reads as unknown', async () => {
  const { editor, showDocument } = selectedDocument();
  const composer = await writeComment('Kept');
  await flushCommentDrafts();
  showDocument('doc-2');
  await expect.element(composer).not.toBeInTheDocument();
  showDocument(DOC_ID);
  expect(composer.elements()).toEqual([]);

  selectPassage(editor);
  await invokeComment();
  await expect.element(composer).toHaveTextContent('Kept');
  await expect.element(composer).toHaveFocus();
  await userEvent.keyboard('!');
  await expect.element(composer).toHaveTextContent('Kept!');
  showDocument(null);
  showDocument(DOC_ID);
  await expect.element(composer).toHaveTextContent('Kept!');

  await flushCommentDrafts();
  showDocument(null);
  showDocument('doc-2');
  await expect.element(composer).not.toBeInTheDocument();
  showDocument(DOC_ID);
  expect(composer.elements()).toEqual([]);
});

const WAITING_FOR_ACCOUNT =
  'Waiting for your account to load before saving this text on this device.';

test('text typed and posted before the account is known waits for it from the first key, then posts to whom its writer chose', async () => {
  pretendCloudWeb();
  fixture.context = { principal: null };
  selectedDocument();
  const composer = await writeComment('x');
  await userEvent.click(page.getByRole('radio', { name: 'Only me' }));
  const post = page.getByRole('button', { name: 'Add Comment (Enter)' });
  act(() => screen.getByRole('button', { name: 'Add Comment (Enter)' }).click());

  await expect.element(page.getByRole('status')).toHaveTextContent(WAITING_FOR_ACCOUNT);
  await expect.element(composer).toHaveTextContent('x');
  await expect.element(post).toHaveProperty('disabled', false);
  await expect.element(post).toHaveAttribute('aria-disabled', 'true');
  await expect.element(post).toHaveAccessibleDescription(WAITING_FOR_ACCOUNT);
  await userEvent.click(composer);
  await userEvent.keyboard('{End}yz');
  await expect.element(composer).toHaveTextContent('xyz');
  expect(screen.queryByText(/could not be saved/)).toBeNull();

  act(() => fixture.signIn({ id: 'comment-author' }));
  await expect.element(page.getByRole('status')).not.toBeInTheDocument();
  await expect.element(composer).toHaveTextContent('xyz');
  expect(screen.queryByText(/could not be saved/)).toBeNull();
  await flushCommentDrafts();
  await userEvent.click(post);
  const drafts = await commentDrafts();
  await waitFor(async () =>
    expect(await listCommentOutbox(drafts)).toMatchObject([
      { operation: { payload: { body: 'xyz', visibility: 'private' } } },
    ]),
  );
});

test('text typed before both the document id and the account are known survives both arriving', async () => {
  fixture.context = { principal: null };
  const { showDocument } = selectedDocument({ docId: null });
  const composer = await writeComment('Kept');

  showDocument(DOC_ID);
  await expect.element(composer).toHaveTextContent('Kept');
  act(() => fixture.signIn({ id: 'comment-author' }));

  await expect.element(page.getByRole('status')).not.toBeInTheDocument();
  await flushCommentDrafts();
  await expect.element(composer).toHaveTextContent('Kept');
});

test('a selection whose document changes while earlier drafts are saved opens nothing and gives the editor its focus back', async () => {
  const { editor, showDocument } = selectedDocument();
  const pending = Promise.withResolvers<void>();
  const unregister = registerCommentDraftFlush(() => pending.promise);
  onTestFinished(unregister);

  await invokeComment();
  expect(document.activeElement).not.toBe(editor.view.dom);
  showDocument('doc-2');
  unregister();
  await act(async () => pending.resolve());

  await waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
  expect(screen.queryByTestId('comment-composer')).toBeNull();
});

function splitPanes(
  [left, right]: readonly [string, string],
  beside?: (right: Editor) => ReactNode,
) {
  const panes = { left: pageWithEditor().editor, right: pageWithEditor().editor };
  renderWithI18n(
    <TooltipProvider>
      <V1CommentSelectionAffordance
        editor={panes.left}
        documentPath={left}
        docId={left}
        shortcutEnabled
      />
      <V1CommentSelectionAffordance
        editor={panes.right}
        documentPath={right}
        docId={right}
        shortcutEnabled
      />
      {beside?.(panes.right)}
    </TooltipProvider>,
  );
  for (const editor of [panes.left, panes.right]) selectPassage(editor);
  return panes;
}

async function onlyOneComposer(): Promise<void> {
  expect(await screen.findAllByRole('textbox', { name: 'Add a comment' })).toHaveLength(1);
  await waitFor(() => expect(fixture.drafts.size).toBe(1));
}

test('Comment in the formatting bar of one of two split panes opens a composer in that pane only, and goes when comments do', async () => {
  setCommentsAvailable(true);
  splitPanes(['left-doc', 'right-doc'], (right) => (
    <Toolbar.Root>
      <CommentBubbleButton editor={right} />
    </Toolbar.Root>
  ));
  const comment = page.getByRole('button', { name: 'Comment', exact: true });

  await userEvent.click(comment);
  await onlyOneComposer();
  expect([...fixture.drafts.keys()][0]).toContain('right-doc');

  act(() => setCommentsAvailable(false));
  await expect.element(comment).not.toBeInTheDocument();
});

test('the comment shortcut opens a composer only in the pane that has focus, when both panes show the page', async () => {
  const { right } = splitPanes(['page-doc', 'page-doc']);
  expect(document.activeElement).toBe(right.view.dom);

  await invokeComment();

  await onlyOneComposer();
});
