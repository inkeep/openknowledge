import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import type { ReactNode } from 'react';
import { afterEach, assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { getOpenThread } from '@/comments/thread-bus';
import {
  type AskAiAboutSelectionRequest,
  subscribeToAskAiAboutSelection,
} from '@/components/handoff/ask-ai-selection-events';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import {
  bindBrowserBrainPrincipal,
  bindPendingBrainPrincipal,
  setBrowserBrainEntryAccess,
  setBrowserBrainId,
} from '@/lib/brain-capabilities';
import { BRAIN_OPEN, type BrainOpenState, setBrainOpenState } from '@/lib/brain-open-store';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { pageBrainKey } from '@/lib/storage-scope';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { EDITOR_BUBBLE_MENU_KEY } from './bubble-menu/bubble-menu-key';

const fixture = vi.hoisted(() => ({ threads: [] as CommentThread[] }));
const poolEntries: unknown[] = [];

const documentContext = {
  activePath: null as string | null,
  poolEntries,
  principal: { id: 'principal-editor' },
  serverRestartRecovery: { kind: 'idle' },
};

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => documentContext,
  useOptionalDocumentContext: () => documentContext,
}));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble(),
  useOptionalPageList: () => pageListDouble(),
}));
vi.mock('@/components/DocumentBoundary', () => ({
  DocumentBoundary: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock('@/comments/v1-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/comments/v1-store')>();
  const snapshot = () => ({
    status: 'ready' as const,
    threads: fixture.threads,
    refreshing: false,
    failure: null,
  });
  return {
    ...actual,
    retainCommentThreads: () => () => {},
    getCommentsSnapshot: snapshot,
    useCommentThreads: snapshot,
  };
});

const { EditorActivityPool } = await import('@/components/EditorActivityPool');
const { ConflictsProvider } = await import('@/hooks/use-conflicts');
const { PropertyProvider } = await import('@/components/PropertyContext');
const { __resetCacheForTests } = await import('./editor-cache');
const { setCommentsAvailable, __resetCommentsAvailabilityForTests } = await import(
  '@/comments/provider'
);
const { presentPendingBrain } = await import('@/lib/pending-brain-presentation');
const { pendingBrainAccess, brainAccessPermissions } = await import('@/cloud-web/brain-access');
const { listCommentOutbox, listCommentsAwaitingDocument, openCommentDraftSession } = await import(
  '@/comments/comment-draft-repository'
);
const { CommentsAwaitingDocumentSender } = await import(
  '@/comments/CommentsAwaitingDocumentSender'
);
const { ComposerMentionInput } = await import('./ComposerMentionInput');

const PAGE = 'handbook/notes';
const PAGE_ID = 'doc_01m7p56r9wf3jtg6dpvx1et013';
const BODY = 'Shared notes for the team';
const QUOTE = 'notes for the';
const realFetch = globalThis.fetch;
const created: Y.Doc[] = [];
let brainId = '';
let showMarkdown: (shown: boolean) => Promise<void>;

const CHECKING: BrainOpenState = { phase: 'checking', done: 1, total: 10 };
const PENDING_BRAIN = 'brain-being-set-up';
const FAILED: BrainOpenState = {
  phase: 'failed',
  failures: [{ file: 'handbook/notes.md', mismatch: 'stored-copy' }],
  failureCount: 1,
};
const CHECKING_COMMENT_REASON = 'You can comment once this brain has opened.';
const FAILED_REASON = "This brain couldn't finish opening, so commenting is off.";

function commentedThread(): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: 'thread-commented',
    documentId: PAGE_ID,
    path: `${PAGE}.md`,
    passage: null,
    target: { kind: 'text', quote: QUOTE, prefix: null, suffix: null },
    visibility: 'shared',
    createdBy: { id: 'principal-editor', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(1000).toISOString(),
    updatedAt: null,
    messages: [
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: PAGE_ID,
        id: 'message-commented',
        threadId: 'thread-commented',
        createdBy: { id: 'principal-editor', name: '', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: 'Is this still current?',
        createdAt: new Date(1000).toISOString(),
        updatedAt: null,
      },
    ],
  };
}

function pageDocument(): Y.Doc {
  const document = new Y.Doc();
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(BODY)]);
  document.getXmlFragment('default').insert(0, [paragraph]);
  document.getText('source').insert(0, `${BODY}\n`);
  document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, PAGE_ID);
  return document;
}

async function openPage(
  role: 'editor' | 'viewer' | 'pending-creator',
  sibling?: ReactNode,
  path = PAGE,
) {
  globalThis.fetch = (() => Promise.resolve(Response.json({ conflicts: [] }))) as typeof fetch;
  setCommentsAvailable(true);
  brainId = crypto.randomUUID();
  setBrowserBrainId(brainId);
  if (role === 'pending-creator') {
    const pending = pendingBrainAccess(
      {
        brainId,
        operationId: 'operation-1',
        workspaceId: 'workspace-1',
        workspaceAlias: 'team',
        alias: 'handbook',
        name: 'Handbook',
        description: '',
        audience: 'team',
        createdAt: Date.now(),
        phase: 'accepted',
        wroteAt: null,
      },
      { id: 'creator', name: 'Creator', email: 'creator@example.test', image: null },
      'skipped',
    );
    bindPendingBrainPrincipal(pending.principal);
    setBrowserBrainEntryAccess(brainAccessPermissions(pending));
  } else bindBrowserBrainPrincipal(brainPrincipalFor(role));
  const document = pageDocument();
  created.push(document);
  const provider = {
    document,
    awareness: new Awareness(document),
    configuration: { name: path },
    on: () => {},
    off: () => {},
  };
  poolEntries.push({
    documentPath: path,
    provider,
    poolEventId: `pool-${path}`,
    lastAccessedAt: 1,
  });
  const tree = (isSourceMode: boolean) => (
    <PropertyProvider>
      <ConflictsProvider>
        <CommentsAwaitingDocumentSender />
        <EditorActivityPool
          activePath={path}
          focusedPath={path}
          isSourceMode={isSourceMode}
          onRecycle={() => {}}
        />
        {sibling}
      </ConflictsProvider>
    </PropertyProvider>
  );
  await act(async () => {
    const view = renderWithI18n(tree(false));
    showMarkdown = (shown) => act(async () => view.rerender(tree(shown)));
  });
  return waitFor(() => {
    const element = window.document.querySelector<HTMLElement>('.ProseMirror');
    expect(element?.textContent).toContain(BODY);
    return element as HTMLElement;
  });
}

function highlight(editor: HTMLElement): HTMLElement | null {
  return editor.querySelector<HTMLElement>('[data-comment-thread="thread-commented"]');
}

function bubbleMenu(): Element | null {
  return window.document.querySelector('[data-testid="bubble-menu-bar"]');
}

function showBubbleMenu(page: HTMLElement): void {
  const { view } = (page as HTMLElement & { editor: Editor }).editor;
  view.dispatch(view.state.tr.setMeta(EDITOR_BUBBLE_MENU_KEY, 'show'));
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function commentSession() {
  return openCommentDraftSession({
    backendId: `local/${brainId}`,
    brainKey: pageBrainKey() ?? expect.unreachable('the page shows a brain'),
    principalId: documentContext.principal.id,
  });
}

async function queuedCreates(): Promise<unknown[]> {
  return (await listCommentOutbox(await commentSession())).map(
    (record) => record.operation.payload,
  );
}

async function queuedBodies(): Promise<string[]> {
  return (await listCommentOutbox(await commentSession())).map((record) =>
    String(record.operation.payload.body),
  );
}

async function bodiesAwaitingDocument(): Promise<string[]> {
  return (await listCommentsAwaitingDocument(await commentSession())).map(
    (comment) => comment.displayDraft.body,
  );
}

afterEach(() => {
  act(() => setBrainOpenState(BRAIN_OPEN));
  act(() => presentPendingBrain(null));
  cleanup();
  for (const bubble of window.document.querySelectorAll('[data-testid="bubble-menu-bar"]'))
    bubble.remove();
  __resetCacheForTests();
  __resetCommentsAvailabilityForTests();
  __resetServerCapabilitiesStoreForTests();
  setBrowserBrainId(null);
  for (const document of created) document.destroy();
  created.length = 0;
  poolEntries.length = 0;
  fixture.threads = [];
  documentContext.activePath = null;
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

test('a commented page keeps its comment highlighted while the brain is checked, after the check fails and once it is open', async () => {
  fixture.threads = [commentedThread()];
  act(() => setBrainOpenState(CHECKING));
  const editor = await openPage('editor');
  await waitFor(() => expect(highlight(editor)?.textContent).toBe(QUOTE));

  for (const state of [FAILED, BRAIN_OPEN]) {
    act(() => setBrainOpenState(state));
    await nextFrame();
    expect(highlight(editor)?.textContent).toBe(QUOTE);
  }
});

test('following a file reference inside a commented passage opens the file and not the comment', async () => {
  const { href } = window.location;
  onTestFinished(() => window.history.replaceState(null, '', href));
  const reference = 'references/guide.md';
  const thread = commentedThread();
  fixture.threads = [
    { ...thread, target: { kind: 'text', quote: reference, prefix: null, suffix: null } },
  ];
  await openPage('editor', undefined, '.claude/skills/foo/SKILL.md');
  const paragraph = created.at(-1)?.getXmlFragment('default').get(0);
  assert(paragraph instanceof Y.XmlElement);
  const text = paragraph.get(0);
  assert(text instanceof Y.XmlText);
  act(() => text.insert(0, reference, { code: {} }));
  const quote = page.getByText(reference);
  await expect.element(quote).toHaveAttribute('data-comment-thread', thread.id);

  await userEvent.click(quote);

  await expect.poll(() => window.location.hash).toContain(reference);
  expect(getOpenThread()).toBeNull();
});

test('a commented page shows a Brain Viewer no comments and no Comment on a selection while the brain finishes opening', async () => {
  fixture.threads = [commentedThread()];
  act(() => setBrainOpenState(CHECKING));
  const editor = await openPage('viewer');
  await userEvent.tripleClick(editor.querySelector('p') as HTMLElement);
  await waitFor(() => expect(window.getSelection()?.toString()).toContain(BODY));
  act(() => showBubbleMenu(editor));
  expect(bubbleMenu()).toBeNull();
  expect(highlight(editor)).toBeNull();

  act(() => bindBrowserBrainPrincipal(brainPrincipalFor('editor', 'principal-viewer')));
  await waitFor(() => expect(highlight(editor)?.textContent).toBe(QUOTE));
  act(() => showBubbleMenu(editor));
  expect(bubbleMenu()).not.toBeNull();

  act(() => bindBrowserBrainPrincipal(brainPrincipalFor('viewer')));
  await waitFor(() => expect(highlight(editor)).toBeNull());
});

test('adding a comment after a failed check, and while it runs again, offers only Comment, holds Add Comment with the reason, posts nothing, and takes the same comment at the open', async () => {
  act(() => setBrainOpenState(FAILED));
  const editor = await openPage('editor');
  await userEvent.tripleClick(editor.querySelector('p') as HTMLElement);
  const bubble = await screen.findByTestId('bubble-menu-bar', {}, { timeout: 4_000 });
  await waitFor(() =>
    expect(
      within(bubble)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Comment']),
  );
  await userEvent.click(within(bubble).getByRole('button', { name: 'Comment' }));
  const input = await screen.findByRole('textbox', { name: 'Add a comment' });
  await userEvent.click(input);
  await userEvent.keyboard('Worth a second look');
  const add = screen.getByRole('button', { name: 'Add Comment (Enter)' });

  for (const { state, reason } of [
    { state: FAILED, reason: FAILED_REASON },
    { state: CHECKING, reason: CHECKING_COMMENT_REASON },
  ]) {
    act(() => setBrainOpenState(state));
    await waitFor(() => expect(add).toHaveAccessibleDescription(reason));
    expect(add.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByTestId('comment-composer').textContent).toContain(reason);
    await userEvent.keyboard('{Enter}');
    await userEvent.click(add, { force: true });
    await userEvent.keyboard('{Enter}');
    expect(await queuedBodies()).toEqual([]);
    expect((input as HTMLElement).textContent).toContain('Worth a second look');
    expect(screen.queryByRole('alert')).toBeNull();
  }

  act(() => setBrainOpenState(BRAIN_OPEN));
  await waitFor(() => expect(add.getAttribute('aria-disabled')).toBeNull());
  expect(add).not.toHaveAccessibleDescription(CHECKING_COMMENT_REASON);
  await userEvent.click(add);
  await waitFor(async () => expect(await queuedBodies()).toEqual(['Worth a second look']));
  await waitFor(() => expect(screen.queryByTestId('comment-composer')).toBeNull());
});

test('while the Brain is still being set up, a comment on a selection is accepted at once and waits for the page to connect', async () => {
  act(() => presentPendingBrain(PENDING_BRAIN));
  const editor = await openPage('pending-creator');
  const lifecycle = created.at(-1)?.getMap('lifecycle') ?? expect.unreachable('the page opened');
  act(() => lifecycle.delete(LINEAGE_DOC_ID_KEY));
  await userEvent.tripleClick(editor.querySelector('p') as HTMLElement);
  const bubble = await screen.findByTestId('bubble-menu-bar', {}, { timeout: 4_000 });
  await userEvent.click(await within(bubble).findByRole('button', { name: 'Comment' }));
  const input = await screen.findByRole('textbox', { name: 'Add a comment' });
  await userEvent.click(input);
  await userEvent.keyboard('Worth a second look');
  const add = screen.getByRole('button', { name: 'Add Comment (Enter)' });
  expect(add.getAttribute('aria-disabled')).toBeNull();
  expect(add).not.toHaveAccessibleDescription('Available when setup finishes.');

  await userEvent.click(add);

  await waitFor(() => expect(screen.queryByTestId('comment-composer')).toBeNull());
  await waitFor(async () =>
    expect(await bodiesAwaitingDocument()).toEqual(['Worth a second look']),
  );
  expect(await queuedBodies()).toEqual([]);

  act(() => presentPendingBrain(null));
  act(() => lifecycle.set(LINEAGE_DOC_ID_KEY, PAGE_ID));

  await waitFor(async () => expect(await queuedBodies()).toEqual(['Worth a second look']));
  expect(await bodiesAwaitingDocument()).toEqual([]);
});

function assistantComposer(): ReactNode {
  return (
    <ComposerMentionInput
      ariaLabel="Message assistant"
      onEmptyChange={() => {}}
      onSubmit={() => {}}
      attachmentDrop={{ kind: 'host' }}
    />
  );
}

function toolbarShown(toolbar: HTMLElement): boolean {
  return (
    toolbar.isConnected &&
    toolbar.checkVisibility({ visibilityProperty: true, opacityProperty: true })
  );
}

async function selectBody(editor: HTMLElement, button = 'Comment'): Promise<HTMLElement> {
  await userEvent.tripleClick(editor.querySelector('p') as HTMLElement);
  await waitFor(() => expect(window.getSelection()?.toString()).toContain(BODY));
  const toolbar = await screen.findByTestId('bubble-menu-bar', {}, { timeout: 4_000 });
  await waitFor(() => expect(toolbarShown(toolbar)).toBe(true));
  await within(toolbar).findByRole('button', { name: button });
  return toolbar;
}

function selectionRect(): DOMRect {
  return window.getSelection()?.getRangeAt(0).getBoundingClientRect() ?? expect.unreachable();
}

function expectToolbarClosed(toolbar: HTMLElement): void {
  expect(toolbarShown(toolbar)).toBe(false);
}

async function expectBelowSelection(composer: HTMLElement, selection: DOMRect): Promise<void> {
  await waitFor(() => {
    const placed = composer.getBoundingClientRect();
    expect(placed.top).toBeGreaterThanOrEqual(selection.bottom);
    expect(placed.left).toBeLessThan(selection.right);
    expect(placed.right).toBeGreaterThan(selection.left);
  });
}

describe('the formatting toolbar across a brain write hold', () => {
  test('closes when agent chat takes focus after the hold ends', async () => {
    act(() => setBrainOpenState(CHECKING));
    const editor = await openPage('editor', assistantComposer());
    await waitFor(() => expect(editor.isContentEditable).toBe(false));
    const toolbar = await selectBody(editor);
    expect(
      within(toolbar)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Comment']);

    act(() => setBrainOpenState(BRAIN_OPEN));
    await waitFor(() => expect(editor.isContentEditable).toBe(true));
    await within(toolbar).findByRole('button', { name: 'Insert link' });
    expect(screen.getByTestId('bubble-menu-bar')).toBe(toolbar);
    expect(toolbarShown(toolbar)).toBe(true);

    const composer = screen.getByRole('textbox', { name: 'Message assistant' });
    await userEvent.click(composer);
    await waitFor(() => expect(document.activeElement).toBe(composer));
    await waitFor(() => expectToolbarClosed(toolbar));
  });

  test('stays open when agent chat takes focus while the hold lasts, and comes back after Markdown', async () => {
    act(() => setBrainOpenState(CHECKING));
    const editor = await openPage('editor', assistantComposer());
    await waitFor(() => expect(editor.isContentEditable).toBe(false));
    const toolbar = await selectBody(editor);

    const composer = screen.getByRole('textbox', { name: 'Message assistant' });
    await userEvent.click(composer);
    await waitFor(() => expect(document.activeElement).toBe(composer));
    await userEvent.keyboard('Still reading');
    await waitFor(() => expect(composer.textContent).toContain('Still reading'));
    expect(toolbarShown(toolbar)).toBe(true);
    expect(within(toolbar).getByRole('button', { name: 'Comment' })).toBeTruthy();

    await showMarkdown(true);
    expect(toolbarShown(toolbar)).toBe(false);
    await showMarkdown(false);
    await waitFor(() => expect(toolbarShown(toolbar)).toBe(true));
    expect(within(toolbar).getByRole('button', { name: 'Comment' })).toBeTruthy();
  });
});

test('the first press on Add Comment sends a comment that was being written as the brain finished opening', async () => {
  act(() => setBrainOpenState(CHECKING));
  const toolbar = await selectBody(await openPage('editor'));
  await waitFor(() =>
    expect(toolbar.getBoundingClientRect().top).toBeGreaterThanOrEqual(selectionRect().bottom),
  );
  await userEvent.click(within(toolbar).getByRole('button', { name: 'Comment' }));
  await expect.element(page.getByRole('textbox', { name: 'Add a comment' })).toHaveFocus();
  await userEvent.keyboard('Worth a second look');

  act(() => setBrainOpenState(BRAIN_OPEN));
  const add = page.getByRole('button', { name: 'Add Comment (Enter)' });
  await expect.element(add).not.toHaveAttribute('aria-disabled');
  await userEvent.click(add);

  await waitFor(async () => expect(await queuedBodies()).toEqual(['Worth a second look']));
});

describe('composers opened from the formatting toolbar', () => {
  test('Comment closes the toolbar and its composer adds a comment on the selection', async () => {
    const editor = await openPage('editor');
    const toolbar = await selectBody(editor);
    const selection = selectionRect();

    await userEvent.click(within(toolbar).getByRole('button', { name: 'Comment' }));
    const input = await screen.findByRole('textbox', { name: 'Add a comment' });
    await waitFor(() => expect(document.activeElement).toBe(input));
    expectToolbarClosed(toolbar);
    await expectBelowSelection(screen.getByTestId('comment-composer'), selection);

    await userEvent.keyboard('Worth a second look');
    await userEvent.click(screen.getByRole('button', { name: 'Add Comment (Enter)' }));
    await waitFor(async () =>
      expect(await queuedCreates()).toEqual([
        expect.objectContaining({
          body: 'Worth a second look',
          target: expect.objectContaining({ quote: expect.stringContaining(BODY) }),
        }),
      ]),
    );
    await waitFor(() => expect(screen.queryByTestId('comment-composer')).toBeNull());
  });

  test('Ask AI closes the toolbar and its box sends the selection to chat', async () => {
    act(() => setAdvertisedServerCapabilities({ agentThreads: true }));
    documentContext.activePath = PAGE;
    const requests: AskAiAboutSelectionRequest[] = [];
    onTestFinished(subscribeToAskAiAboutSelection((request) => requests.push(request)));
    const editor = await openPage('editor');
    const toolbar = await selectBody(editor, 'Ask AI');
    const selection = selectionRect();

    await userEvent.click(within(toolbar).getByRole('button', { name: 'Ask AI' }));
    const input = await screen.findByRole(
      'textbox',
      { name: 'Ask about this passage' },
      { timeout: 4_000 },
    );
    await waitFor(() => expect(document.activeElement).toBe(input));
    expectToolbarClosed(toolbar);
    await expectBelowSelection(screen.getByTestId('ask-ai-box'), selection);

    await userEvent.keyboard('What changed here');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() =>
      expect(requests).toEqual([
        {
          snapshot: expect.objectContaining({
            documentPath: PAGE,
            markdown: expect.stringContaining(BODY),
          }),
          note: { text: 'What changed here', mentions: [] },
          submit: true,
          onSettled: expect.any(Function),
        },
      ]),
    );
    await waitFor(() => expect(screen.queryByTestId('ask-ai-box')).toBeNull());
  });
});
