import { findCommentThreadRange, MarkdownManager } from '@inkeep/openknowledge-core';
import type { BrainKey } from '@inkeep/openknowledge-core/names';
import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { type ComponentProps, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { BRAIN_OPEN, setBrainOpenState } from '@/lib/brain-open-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { sharedExtensions } from '../editor/extensions/shared.ts';
import { CommentOutboxCoordinator } from './CommentOutboxCoordinator';
import { CommentOutboxProvider, CommentOutboxStatus } from './CommentOutboxStatus';
import {
  type CommentDraftScope,
  type CommentOutboxRecord,
  listCommentOutbox,
  openCommentDraftSession,
  updateCommentOutbox,
} from './comment-draft-repository';
import {
  changeStoredComment,
  commentServer,
  DOC,
  messageOf,
  queueComment,
  threadOf,
} from './comment-outbox.test-helper';
import {
  attachPendingCommentAnchor,
  captureCommentSelection,
  registerPendingCommentAnchor,
} from './v1-lifecycle';

const fixture = vi.hoisted(() => ({ scope: null as unknown }));
vi.mock('./use-comment-draft', () => ({ useCommentDraftScope: () => fixture.scope }));
vi.mock(import('./comment-draft-repository'), { spy: true });
vi.mock('@/components/PageListContext', async (importOriginal) => {
  const { pageListDouble } = await import('@/components/page-list-double.test-helper');
  const pageList = pageListDouble({
    pages: createTargetNamespace('document', ['notes/plan.md']),
  });
  return {
    ...(await importOriginal<typeof import('@/components/PageListContext')>()),
    useOptionalPageList: () => pageList,
  };
});

const create = { kind: 'create' } as const;
const reply = { kind: 'reply' } as const;
const edit = { kind: 'edit' } as const;
const REFUSED = 'Could not post this comment. Your text is kept here.';
const KEPT = 'Your text is kept here.';
const ONLY_HERE = 'Dismiss only removes this copy from this device.';

let scope: CommentDraftScope;

function useScope(next: CommentDraftScope): void {
  scope = next;
  fixture.scope = next;
}

function newScope(): CommentDraftScope {
  return {
    backendId: crypto.randomUUID(),
    brainKey: crypto.randomUUID() as BrainKey,
    principalId: 'me',
    branch: 'main',
  };
}

async function stored(): Promise<CommentOutboxRecord[]> {
  return await listCommentOutbox(await openCommentDraftSession(scope));
}

async function change(operationId: string, patch: Partial<CommentOutboxRecord>): Promise<void> {
  await updateCommentOutbox(await openCommentDraftSession(scope), operationId, (record) => ({
    ...record,
    attempts: 1,
    ...patch,
  }));
}

async function queued(
  text: string,
  patch: Partial<CommentOutboxRecord>,
  ...[operation = reply, options]: [
    operation?: Parameters<typeof queueComment>[1],
    options?: Parameters<typeof queueComment>[3],
  ]
): Promise<string> {
  const operationId = await queueComment(scope, operation, text, options);
  await change(operationId, patch);
  return operationId;
}

function Panel(props: Partial<ComponentProps<typeof CommentOutboxStatus>>) {
  const panel = useRef<HTMLElement>(null);
  return (
    <CommentOutboxProvider>
      <section ref={panel} tabIndex={-1} aria-label="Comments">
        <CommentOutboxStatus docId={DOC} focusFallback={panel} {...props} />
      </section>
    </CommentOutboxProvider>
  );
}

const panel = () => screen.getByRole('region', { name: 'Comments' });
const cardOf = (text: string) => screen.findByRole('article', { name: new RegExp(`${text}$`) });
const button = (card: HTMLElement, name: string) => within(card).getByRole('button', { name });
const textOf = (card: HTMLElement) => card.querySelector('p')?.textContent;
const timeOn = (card: HTMLElement) =>
  card.querySelector('time')?.textContent ?? expect.unreachable('the card has no time');
const says = (card: HTMLElement) => within(card).getAllByRole('status')[0]?.textContent;
const offers = (card: HTMLElement) =>
  within(card)
    .queryAllByRole('button')
    .map((action) => action.ariaLabel ?? action.textContent);

function rereadOutbox(): void {
  window.dispatchEvent(new Event('focus'));
}

function withoutStorage(): () => void {
  const { indexedDB: storage } = globalThis;
  const restore = () => void vi.stubGlobal('indexedDB', storage);
  onTestFinished(restore);
  vi.stubGlobal('indexedDB', undefined);
  return restore;
}

function editorWithSelectionFor(operationId: string) {
  const text = 'Before the selected words and after.';
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: sharedExtensions,
    content: new MarkdownManager({ extensions: sharedExtensions }).parse(text),
  });
  onTestFinished(() => editor.destroy());
  const from = text.indexOf('selected words') + 1;
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, from + 14)),
  );
  const selection =
    captureCommentSelection(editor) ?? expect.unreachable('the selection is captured');
  registerPendingCommentAnchor(operationId, editor, selection);
  return {
    postAs: (threadId: string) => attachPendingCommentAnchor(operationId, threadId),
    marks: (threadId: string) => findCommentThreadRange(editor.state.doc, threadId) !== null,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  useScope(newScope());
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test('each state of a queued comment says what becomes of it, and offers what the person can do about it', async () => {
  const again = ['Try again', 'Copy text'];
  const states: [
    string,
    Parameters<typeof queueComment>[1],
    Partial<CommentOutboxRecord>,
    string,
    string[],
  ][] = [
    ['on its way', reply, { status: 'attempting' }, '', []],
    ['just posted', create, { status: 'confirmed', threadId: 'new' }, '', []],
    ['refused', reply, { status: 'failed', lastStatus: 404 }, REFUSED, ['Copy text', 'Remove']],
    [
      'refused edit',
      edit,
      { status: 'failed', lastStatus: 404 },
      `Could not save this edit. ${KEPT}`,
      ['Copy text', 'Remove'],
    ],
    [
      'edit of another person’s message',
      edit,
      { status: 'failed', lastStatus: 403, lastRefusal: 'not-author' },
      `Could not save this edit: only the person who wrote this comment can change it. ${KEPT}`,
      ['Copy text', 'Remove'],
    ],
    [
      'to be sent again',
      reply,
      { status: 'unknown', lastStatus: 503 },
      'Queued to post',
      [...again, 'Remove'],
    ],
    [
      'the server asked to wait',
      reply,
      { status: 'blocked', lastStatus: 429 },
      'Queued to post',
      [...again, 'Remove'],
    ],
    [
      'the server asked to wait with an edit',
      edit,
      { status: 'blocked', lastStatus: 429 },
      'Queued to save',
      [...again, 'Remove'],
    ],
    [
      'signed out',
      reply,
      { status: 'blocked', lastStatus: 401 },
      'Posting paused; access or connection needs attention.',
      [...again, 'Remove'],
    ],
    [
      'signed out with an edit',
      edit,
      { status: 'blocked', lastStatus: 401 },
      'Saving paused; access or connection needs attention.',
      [...again, 'Remove'],
    ],
    [
      'perhaps posted',
      create,
      { status: 'unknown', unconfirmed: 'read-back' },
      `Could not confirm that this comment was posted. OpenKnowledge will check again. ${ONLY_HERE}`,
      [...again, 'Dismiss'],
    ],
    [
      'perhaps saved',
      edit,
      { status: 'unknown', unconfirmed: 'read-back' },
      `Could not confirm that this edit was saved. OpenKnowledge will check again. ${ONLY_HERE}`,
      [...again, 'Dismiss'],
    ],
    [
      'perhaps posted and to be sent again',
      reply,
      { status: 'unknown', unconfirmed: 'resend' },
      `Could not confirm that this comment was posted. OpenKnowledge will send it again without posting it twice. ${ONLY_HERE}`,
      [...again, 'Dismiss'],
    ],
    [
      'perhaps posted and paused',
      reply,
      { status: 'blocked', lastStatus: 500, unconfirmed: 'resend' },
      `Could not confirm that this comment was posted. OpenKnowledge will send it again without posting it twice. ${ONLY_HERE}`,
      [...again, 'Dismiss'],
    ],
    [
      'given up',
      reply,
      { status: 'unknown', parked: 'retries' },
      `Could not post this comment after several tries, so OpenKnowledge stopped trying. ${KEPT}`,
      [...again, 'Remove'],
    ],
    [
      'given up with an edit',
      edit,
      { status: 'unknown', parked: 'retries' },
      `Could not save this edit after several tries, so OpenKnowledge stopped trying. ${KEPT}`,
      [...again, 'Remove'],
    ],
    [
      'given up, though perhaps posted',
      reply,
      { status: 'unknown', parked: 'retries', unconfirmed: 'resend' },
      `Could not confirm that this comment was posted after several tries, so OpenKnowledge stopped trying. ${KEPT} ${ONLY_HERE}`,
      [...again, 'Dismiss'],
    ],
    [
      'never confirmed',
      reply,
      { status: 'unknown', parked: 'retries', unconfirmed: 'read-back' },
      `Could not confirm that this comment was posted after several tries, so OpenKnowledge stopped checking. ${KEPT} ${ONLY_HERE}`,
      [...again, 'Dismiss'],
    ],
    [
      'never confirmed edit',
      edit,
      { status: 'unknown', parked: 'retries', unconfirmed: 'read-back' },
      `Could not confirm that this edit was saved after several tries, so OpenKnowledge stopped checking. ${KEPT} ${ONLY_HERE}`,
      [...again, 'Dismiss'],
    ],
    [
      'not on the server',
      reply,
      { status: 'unknown', parked: 'absent' },
      `Could not confirm that this comment was posted, and it is not on the server now. ${KEPT}`,
      ['Post again', 'Copy text', 'Remove'],
    ],
    [
      'edit not on the server',
      edit,
      { status: 'unknown', parked: 'absent' },
      `Could not confirm that this edit was saved, and the comment does not show it now. ${KEPT}`,
      ['Save again', 'Copy text', 'Remove'],
    ],
    [
      'the brain is full',
      reply,
      { status: 'unknown', parked: 'retries', lastRefusal: 'project-storage-full' },
      `${REFUSED} This brain is full. Keep this window open so you don't lose unsaved changes. Delete pages and empty the trash to free space, or start a new brain for more room.`,
      [...again, 'Remove'],
    ],
    [
      'posted, its list not read',
      reply,
      { status: 'confirmed', threadId: 'thread', parked: 'retries', lastStatus: 503 },
      `Your reply was posted, but this view could not be refreshed. ${KEPT} ${ONLY_HERE}`,
      [...again, 'Dismiss'],
    ],
    [
      'posted, signed out since',
      reply,
      { status: 'confirmed', threadId: 'thread', parked: 'retries', lastStatus: 401 },
      `Your reply was posted. Sign in, then choose Try again to refresh this view. ${KEPT} ${ONLY_HERE}`,
      [...again, 'Dismiss'],
    ],
    [
      'new thread posted, signed out since',
      create,
      { status: 'confirmed', threadId: 'new', parked: 'retries', lastStatus: 401 },
      `Your comment was posted. Sign in, then choose Try again to refresh this view. ${KEPT} ${ONLY_HERE}`,
      [...again, 'Dismiss'],
    ],
  ];
  for (const [index, [text, operation, patch]] of states.entries()) {
    const operationId = await queued(text, patch, operation);
    const record = (await stored()).find((entry) => entry.operation.operationId === operationId);
    if (record?.operation.kind === 'edit')
      await change(operationId, {
        operation: { ...record.operation, messageId: `message-${index}` },
      });
  }

  renderWithI18n(<Panel />);
  const cards = await screen.findAllByRole('article');

  expect(cards.map((card) => [textOf(card), says(card), offers(card)])).toEqual(
    states.map(([text, , , status, actions]) => [text, status, actions]),
  );
  for (const card of cards) {
    const discard = within(card).queryByRole('button', { name: /^(Remove|Dismiss)$/ });
    if (discard !== null) expect(discard).toHaveAccessibleDescription(says(card));
  }
});

test('a comment or an edit written offline waits, and one cancelled there is gone and never posted, while the other goes once the device is back online', async () => {
  onTestFinished(() => void vi.unstubAllGlobals());
  const server = commentServer();
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  window.dispatchEvent(new Event('offline'));
  await queueComment(scope, reply, 'offline reply');
  await queueComment(scope, edit, 'offline edit');

  renderWithI18n(
    <>
      <CommentOutboxCoordinator />
      <Panel />
    </>,
  );

  const [first, second] = [await cardOf('offline reply'), await cardOf('offline edit')];
  expect([says(first), offers(first)]).toEqual(['Queued to post', ['Copy text', 'Cancel']]);
  expect([says(second), offers(second)]).toEqual(['Queued to save', ['Copy text', 'Cancel']]);
  await userEvent.click(button(first, 'Cancel'));
  await waitFor(async () =>
    expect((await stored()).map(({ operation }) => operation.kind)).toEqual(['edit']),
  );
  expect(server.writes()).toEqual([]);

  online.mockReturnValue(true);
  window.dispatchEvent(new Event('online'));

  await waitFor(() => expect(server.bodies()).toEqual(['offline edit']));
  expect(server.writes()).toEqual(['edit']);
});

test.each([
  ['this computer', null],
  ['Cloud', 'Only me'],
])(
  'a queued comment reads as it was written, with its passage and, in a brain on %s, its audience',
  async (where, audience) => {
    if (where === 'Cloud') {
      const shell = markPageAsCloudWeb();
      onTestFinished(() => shell.remove());
    }
    const operationId = await queueComment(scope, create, 'Codex, ask Jane about Plan', {
      passage: 'selected',
      mentions: [
        { kind: 'agent', agentId: 'codex-acp', start: 0, end: 5 },
        { userId: 'usr_7km2xp9qa4ls', start: 11, end: 15 },
        { kind: 'file', target: 'notes/plan', start: 22, end: 26 },
      ],
    });
    await changeStoredComment(operationId, (record) => {
      const operation = Object(record.operation);
      return {
        ...record,
        operation: { ...operation, payload: { ...operation.payload, visibility: 'private' } },
      };
    });

    renderWithI18n(<Panel />);

    const card = await screen.findByRole('article');
    expect(within(card).getByText(/ask/).textContent).toBe('Codex, ask Jane about Plan');
    expect(within(card).getByText('“selected”')).toBeTruthy();
    expect(
      within(card)
        .getAllByRole('link')
        .map((link) => [link.textContent, link.getAttribute('href')]),
    ).toEqual([['Plan', expect.stringContaining('notes/plan.md')]]);
    expect(within(card).queryByText('Only me')?.textContent ?? null).toBe(audience);
  },
);

test('a comment is shown by its card or by the list, never by both, a stopped one keeps its card, and one of another page shows only in the panel of the whole brain', async () => {
  const threadOfPost = (operationId: string) => resourceIdFromUuid('commentThread', operationId);
  const listed = [
    await queued('posted', { status: 'confirmed', threadId: 'posted-thread' }, create),
    await queued('listed before its answer', { status: 'attempting' }, create),
    await queued(
      'given up',
      { status: 'unknown', parked: 'retries', unconfirmed: 'resend' },
      create,
    ),
    await queued('refused', { status: 'failed' }, create),
  ].map(threadOfPost);
  await queued('posted, not listed yet', { status: 'confirmed', threadId: 'other-thread' }, create);
  await queued('corrected', { status: 'confirmed', threadId: 'thread' }, edit);
  await queued('on another page', { status: 'failed', docId: 'another-page' }, create);
  const showing = (threadIds: readonly string[], rootBody: string, docId: string | null = DOC) => (
    <Panel
      docId={docId}
      threadIds={threadIds}
      threads={[threadOf('thread', messageOf('thread', 'root', rootBody))]}
    />
  );
  const texts = () => screen.getAllByRole('article').map(textOf);
  const view = renderWithI18n(showing([], 'old text'));
  await waitFor(() =>
    expect(texts()).toEqual([
      'posted',
      'listed before its answer',
      'given up',
      'refused',
      'posted, not listed yet',
      'corrected',
    ]),
  );

  view.rerender(showing(['posted-thread', ...listed], 'corrected'));

  expect(texts()).toEqual(['given up', 'refused', 'posted, not listed yet']);
  view.rerender(showing(['posted-thread', ...listed], 'corrected', null));
  expect(texts()).toEqual(['given up', 'refused', 'posted, not listed yet', 'on another page']);
});

test('a refused copy leaves the text selected and says how to copy it by hand', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(document, 'execCommand').mockReturnValue(false);
  const write = vi
    .spyOn(navigator.clipboard, 'writeText')
    .mockRejectedValue(new DOMException('Write permission denied.', 'NotAllowedError'));
  await queued('Ship it on Thursday.', { status: 'failed' });
  renderWithI18n(<Panel />);
  const card = await cardOf('Ship it on Thursday.');

  await userEvent.click(button(card, 'Copy text'));

  await waitFor(() => expect(window.getSelection()?.toString()).toBe('Ship it on Thursday.'));
  expect(write).toHaveBeenCalledExactlyOnceWith('Ship it on Thursday.');
  const line = [...card.querySelectorAll('[aria-hidden="true"]')].find(({ textContent }) =>
    /^Couldn't copy\. Select the text and press .+ to copy it\.$/.test(textContent),
  );
  expect(line?.checkVisibility()).toBe(true);
  expect(line?.getBoundingClientRect().top).toBeGreaterThanOrEqual(
    within(card).getByText('Ship it on Thursday.').getBoundingClientRect().bottom,
  );
  expect(says(card)).toBe(REFUSED);
  expect(button(card, 'Copy text')).toBeTruthy();
});

describe('taking a comment off this device', () => {
  const context = 'Reply notes.md “Published root”';
  const threads = [threadOf('thread', messageOf('thread', 'root', 'Published root'))];

  test('is done at once and only to that comment, Undo puts the same one back in its place, and focus follows', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const written = await queued('written later', { status: 'failed' });
    const earlier = await queued('written earlier', { status: 'failed', lastStatus: 404 });
    const before = (await stored()).find(({ operation }) => operation.operationId === earlier);
    const operation = before?.operation ?? expect.unreachable('the comment is stored');
    await change(earlier, { operation: { ...operation, clientCreatedAt: 1 } });
    const kept = await stored();
    renderWithI18n(<Panel threads={threads} />);
    const inOrder = [await cardOf('written earlier'), await cardOf('written later')] as const;
    expect(screen.getAllByRole('article')).toEqual(inOrder);
    const [first, second] = inOrder;
    expect(first).toHaveAccessibleName(`${context} You ${timeOn(first)} written earlier`);
    expect(second).toHaveAccessibleName(`${context} You ${timeOn(second)} written later`);

    await userEvent.click(button(await cardOf('written earlier'), 'Remove'));
    const removed = await screen.findByRole('article', {
      name: `${context} Removed from this device.`,
    });
    await waitFor(() => expect(document.activeElement).toBe(button(removed, 'Undo')));
    expect(screen.getAllByRole('article')[0]).toBe(removed);
    expect((await stored()).map((record) => record.operation.operationId)).toEqual([written]);
    await userEvent.click(button(removed, 'Undo'));
    const restored = await cardOf(`“Published root” .*written earlier`);
    await waitFor(() => expect(document.activeElement).toBe(button(restored, 'Copy text')));
    expect(await stored()).toEqual(kept);

    await userEvent.click(button(restored, 'Remove'));
    await screen.findByRole('button', { name: 'Undo' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(document.activeElement).toBe(button(await cardOf('written later'), 'Copy text'));
    expect(screen.getAllByRole('article')).toHaveLength(1);
  });

  test('lets go of its highlight once Undo is over, and not when it was undone', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const options = { passage: 'selected words' };
    const undone = await queued('taken back', { status: 'failed' }, create, options);
    const gone = await queued(
      'gone',
      { status: 'unknown', unconfirmed: 'read-back' },
      create,
      options,
    );
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const cancelled = await queueComment(scope, create, 'cancelled', options);
    const keptMark = editorWithSelectionFor(undone);
    const lostMarks = [editorWithSelectionFor(gone), editorWithSelectionFor(cancelled)];
    renderWithI18n(<Panel />);

    await userEvent.click(button(await cardOf('taken back'), 'Remove'));
    await userEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await userEvent.click(button(await cardOf('gone'), 'Dismiss'));
    await userEvent.click(button(await cardOf('cancelled'), 'Cancel'));
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Undo' })).toHaveLength(2));
    await cardOf('taken back');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect([keptMark.postAs('thread-1'), keptMark.marks('thread-1')]).toEqual(['marked', true]);
    for (const lost of lostMarks)
      expect([lost.postAs('thread-2'), lost.marks('thread-2')]).toEqual(['missing', false]);
  });

  test.each<[string, Partial<CommentOutboxRecord>, string, Record<string, unknown>]>([
    ['posted', { status: 'failed' }, 'Remove', { status: 'confirmed', threadId: 'thread' }],
    [
      'being sent again',
      { status: 'unknown', unconfirmed: 'read-back' },
      'Dismiss',
      { status: 'attempting' },
    ],
    [
      'found not to be posted',
      { status: 'unknown', unconfirmed: 'read-back' },
      'Dismiss',
      { unconfirmed: undefined, schemaVersion: 1 },
    ],
  ])(
    'is not done to one that was %s after the card was drawn',
    async (_what, drawn, action, now) => {
      const operationId = await queued('still here', drawn);
      renderWithI18n(<Panel />);
      const card = await cardOf('still here');
      const meanwhile: CommentOutboxRecord[] = [];
      vi.mocked(updateCommentOutbox)
        .mockClear()
        .mockImplementationOnce(async (...args) => {
          await changeStoredComment(operationId, (record) => ({ ...record, ...now }));
          meanwhile.push(...(await stored()));
          return await updateCommentOutbox(...args);
        });

      await userEvent.click(button(card, action));
      await waitFor(() => expect(updateCommentOutbox).toHaveResolvedTimes(2));

      expect(meanwhile).toHaveLength(1);
      expect(await stored()).toEqual(meanwhile);
    },
  );
});

test('Try again sends a stopped comment now, and keeps focus and the one status in place while it is sent', async () => {
  const operationId = await queued('kept text', {
    status: 'unknown',
    parked: 'absent',
    nextAttemptAt: Date.now() + 3_600_000,
  });
  renderWithI18n(<Panel />);
  const card = await cardOf('kept text');
  const status = within(card).getAllByRole('status')[0];
  const clickedAt = Date.now();

  await userEvent.click(button(card, 'Post again'));
  await waitFor(() => expect(status?.textContent).toBe('Queued to post'));
  const [record] = await stored();
  expect(record?.parked).toBeUndefined();
  expect(record?.nextAttemptAt).toBeGreaterThanOrEqual(clickedAt);
  expect(record?.nextAttemptAt).toBeLessThanOrEqual(Date.now());
  expect(document.activeElement).toBe(button(card, 'Try again'));

  await change(operationId, { status: 'attempting' });
  await waitFor(() => expect(offers(card)).toEqual([]));
  expect(status?.textContent).toBe('');
  expect(document.activeElement).toBe(card);
  await change(operationId, { status: 'unknown', lastStatus: 503 });
  await waitFor(() => expect(document.activeElement).toBe(button(card, 'Try again')));
  expect(says(card)).toBe('Queued to post');
  expect(within(card).getAllByRole('status')[0]).toBe(status);
});

test('Try again on a posted comment whose list was not read only starts looking again', async () => {
  const posted = { status: 'confirmed', threadId: 'thread', lastStatus: 401 } as const;
  await queued('already posted', { ...posted, parked: 'retries', attempts: 8 });
  renderWithI18n(<Panel />);

  await userEvent.click(button(await cardOf('already posted'), 'Try again'));

  await waitFor(async () => expect((await stored())[0]?.parked).toBeUndefined());
  expect(await stored()).toMatchObject([
    { status: 'confirmed', threadId: 'thread', lastStatus: null, attempts: 0 },
  ]);
});

test('Try again waits, and says why, while the brain is not open yet', async () => {
  onTestFinished(() => setBrainOpenState(BRAIN_OPEN));
  setBrainOpenState({ phase: 'checking', done: 1, total: 10 });
  await queued('kept text', { status: 'blocked', lastStatus: 404 });
  renderWithI18n(<Panel />);
  const retry = button(await cardOf('kept text'), 'Try again');
  expect(retry.getAttribute('aria-disabled')).toBe('true');
  expect(retry).toHaveAccessibleDescription('You can comment in a few seconds.');
  act(() =>
    setBrainOpenState({
      phase: 'failed',
      failures: [{ file: 'doc.md', mismatch: 'stored-copy' }],
      failureCount: 1,
    }),
  );
  await waitFor(() =>
    expect(retry).toHaveAccessibleDescription(
      "This brain couldn't finish opening, so commenting is off.",
    ),
  );
  await userEvent.click(retry, { force: true });
  expect(await stored()).toMatchObject([{ status: 'blocked' }]);

  act(() => setBrainOpenState(BRAIN_OPEN));
  await userEvent.click(retry);

  await waitFor(async () => expect(await stored()).toMatchObject([{ status: 'unknown' }]));
});

describe('focus, when a card leaves by itself', () => {
  async function leaving(...others: [text: string, clientCreatedAt: number][]) {
    const operationId = await queued('leaving', { status: 'unknown', lastStatus: 503 });
    for (const [text, clientCreatedAt] of others) {
      const other = await queued(text, { status: 'failed' });
      const record = (await stored()).find((entry) => entry.operation.operationId === other);
      const operation = record?.operation ?? expect.unreachable('the comment is stored');
      await change(other, { operation: { ...operation, clientCreatedAt } });
    }
    renderWithI18n(<Panel threadIds={['thread']} />);
    const copy = button(await cardOf('leaving'), 'Copy text');
    copy.focus();
    return {
      copy,
      leave: async () => {
        await changeStoredComment(operationId, () => null);
        rereadOutbox();
        await waitFor(() => expect(screen.queryByText('leaving')).toBeNull());
      },
    };
  }

  test.each<[string, [string, number][], () => Promise<HTMLElement>]>([
    [
      'the next card',
      [
        ['before', 1],
        ['after', Date.now() + 60_000],
      ],
      async () => button(await cardOf('after'), 'Copy text'),
    ],
    ['the card before', [['before', 1]], async () => button(await cardOf('before'), 'Copy text')],
    ['the panel', [], async () => panel()],
  ])('goes to %s', async (_where, others, target) => {
    const { leave } = await leaving(...others);

    await leave();

    const expected = await target();
    await waitFor(() => expect(document.activeElement).toBe(expected));
  });

  test('is not taken back when the person had moved it away', async () => {
    const { copy, leave } = await leaving();
    copy.blur();

    await leave();

    expect(document.activeElement).toBe(document.body);
  });

  test('is still followed after another window was in front', async () => {
    const { copy, leave } = await leaving();
    copy.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));

    await leave();

    await waitFor(() => expect(document.activeElement).toBe(panel()));
  });
});

describe('when this device cannot store', () => {
  const NOT_SAVED =
    'This device could not save that change to a queued comment, so its text is still here.';

  test.each([
    ['Remove', { status: 'failed' }],
    ['Try again', { status: 'unknown', lastStatus: 503 }],
  ] as const)(
    '%s says so and leaves the comment, until that comment changes',
    async (action, patch) => {
      const operationId = await queued('kept text', patch);
      renderWithI18n(<Panel />);
      const card = await cardOf('kept text');
      const restore = withoutStorage();

      await userEvent.click(button(card, action));

      expect(await screen.findByText(NOT_SAVED, { selector: '[role="alert"]' })).toBeTruthy();
      expect(await cardOf('kept text')).toBeTruthy();
      restore();
      await change(operationId, { status: 'blocked', lastStatus: 401 });
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    },
  );

  test.each([
    { next: 'account', change: { principalId: 'someone-else' } },
    { next: 'brain', change: { brainKey: 'another-brain' as BrainKey } },
  ])(
    'unread comments are reported until they can be read, and neither the report nor a comment shows to the next $next',
    async ({ change: moved }) => {
      const mine = scope;
      await queued('mine', { status: 'failed' });
      const other = { ...mine, ...moved };
      useScope(other);
      await queued('theirs', { status: 'failed' });
      useScope(mine);
      const restore = withoutStorage();
      const view = renderWithI18n(<Panel />);
      expect((await screen.findByRole('alert')).textContent).toBe(
        'Queued comments could not be read on this device.',
      );
      restore();
      rereadOutbox();
      await cardOf('mine');
      expect(screen.queryByRole('alert')).toBeNull();
      withoutStorage();
      rereadOutbox();
      await screen.findByRole('alert');
      expect(await cardOf('mine')).toBeTruthy();

      restore();
      useScope(other);
      view.rerender(<Panel />);

      expect([screen.queryByRole('alert'), screen.queryByRole('article')]).toEqual([null, null]);
      expect(await cardOf('theirs')).toBeTruthy();
      expect(screen.getAllByRole('article')).toHaveLength(1);
    },
  );
});

test('a queued comment another version saved says so, and can only be removed', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const operationId = await queued('unreadable', { status: 'unknown' });
  await changeStoredComment(operationId, (record) => ({
    ...record,
    operation: { kind: 'from-a-newer-build' },
  }));
  const sentence =
    'This queued comment was saved by a different version of OpenKnowledge and cannot be shown here. Remove deletes it from this device.';
  renderWithI18n(<Panel />);
  const card = await screen.findByRole('article', { name: sentence });
  expect(says(card)).toBe(sentence);
  expect(offers(card)).toEqual(['Remove']);
  expect(button(card, 'Remove')).toHaveAccessibleDescription(sentence);

  await userEvent.click(button(card, 'Remove'));

  await waitFor(() => expect(screen.queryByRole('article')).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(panel()));
  rereadOutbox();
  expect(await stored()).toEqual([]);
});
