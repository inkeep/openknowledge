import type { CommentOperation, CommentThread } from '@inkeep/openknowledge-core/comments-api';
import {
  type BrainKey,
  type DeviceBrainId,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { act, cleanup, fireEvent, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CommentOutboxProvider } from './CommentOutboxStatus';
import { hasCommentDraftFlushers } from './comment-draft-lifecycle';
import {
  clearCommentDraft,
  enqueueCommentOperation,
  listCommentDrafts,
  listCommentOutbox,
  loadCommentDraftState,
  openCommentDraftSession,
  purgeCommentDraftsForAccount,
  saveCommentDraft,
} from './comment-draft-repository';
import { useCommentDraft } from './use-comment-draft';
import { V1ThreadCard } from './V1ThreadCard';
import { readCommentThread } from './v1-client';

const fixture = vi.hoisted(() => ({
  principal: null as { id: string; displayName: string } | null,
  branch: 'main' as string | null,
}));
vi.mock('@/editor/DocumentContext', () => ({
  useOptionalDocumentContext: () => ({ principal: fixture.principal }),
}));
vi.mock('@/lib/current-branch-store', () => ({
  subscribeToBranch: () => () => {},
  getBranchSnapshot: () => fixture.branch,
}));
vi.mock(import('./comment-draft-repository'), { spy: true });
vi.mock(import('./v1-client'), { spy: true });

const REPLY = {
  id: 'reply:thread-1',
  kind: 'reply',
  docId: 'doc-1',
  threadId: 'thread-1',
} as const;

const written = (body: string) => ({ body, mentions: [] });

const CLOUD_SERVER =
  parseCloudServer('https://app.openknowledge.com') ?? expect.unreachable('the server parses');

function newDeviceBrain(): DeviceBrainId {
  return parseDeviceBrainId(crypto.randomUUID()) ?? expect.unreachable('the brain id parses');
}

let ownBrain: DeviceBrainId;

const localBrain = (brainId: string) => ({
  backendId: `local/${brainId}`,
  brainKey: `local/${brainId}` as BrainKey,
});

async function sessionOf(place: { backendId: string; brainKey: BrainKey }, branch = 'main') {
  return await openCommentDraftSession({ ...place, principalId: 'me', branch });
}

async function savedIn(...place: Parameters<typeof sessionOf>): Promise<string[]> {
  return (await listCommentDrafts(await sessionOf(...place))).map(({ value }) => value.body);
}

async function openedDraft(options: Parameters<typeof useCommentDraft>[0] = REPLY) {
  const draft = renderHook(() => useCommentDraft(options));
  await waitFor(() => expect(draft.result.current.ready).toBe(true));
  return draft;
}

function replyWith(body: string): CommentOperation {
  return {
    kind: 'reply',
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    threadId: 'thread-1',
    payload: { body },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  ownBrain = newDeviceBrain();
  setBrowserBrainId(ownBrain);
  fixture.principal = { id: 'me', displayName: 'Me' };
  fixture.branch = 'main';
});

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  Object.defineProperty(window, 'okDesktop', { value: undefined, configurable: true });
});

describe('an unfinished comment', () => {
  test('is saved for the brain the server names, and holds leaving only until it is', async () => {
    const { result } = await openedDraft();

    act(() => result.current.setValue(written('Unfinished reply')));

    expect(hasCommentDraftFlushers()).toBe(true);
    await waitFor(() => expect(hasCommentDraftFlushers()).toBe(false));
    expect(result.current.dirty).toBe(false);
    expect(await savedIn(localBrain(ownBrain))).toEqual(['Unfinished reply']);
  });

  test('that is not to be recovered has nothing to save and holds no leaving', () => {
    const { result } = renderHook(() => useCommentDraft({ ...REPLY, enabled: false }));

    act(() => result.current.setValue(written('Unfinished reply')));

    expect(result.current.value).toEqual(written('Unfinished reply'));
    expect(result.current.dirty).toBe(false);
    expect(hasCommentDraftFlushers()).toBe(false);
  });

  test('typed before the account is known waits for it without holding leaving, and is saved once it is known', async () => {
    fixture.principal = null;
    const { result, rerender } = renderHook(() => useCommentDraft(REPLY));

    act(() => result.current.setValue(written('Unfinished reply')));
    expect(result.current).toMatchObject({ waitingOn: 'account', error: null, dirty: false });
    expect(hasCommentDraftFlushers()).toBe(false);

    fixture.principal = { id: 'me', displayName: 'Me' };
    rerender();
    await waitFor(async () =>
      expect(await savedIn(localBrain(ownBrain))).toEqual(['Unfinished reply']),
    );
    expect(result.current.value).toEqual(written('Unfinished reply'));
  });

  test('typed while the saved one is still being read is kept, and replaces the saved one', async () => {
    const session = await sessionOf(localBrain(ownBrain));
    await saveCommentDraft(session, { ...REPLY, value: written('old') }, null);
    const read = Promise.withResolvers<void>();
    vi.mocked(loadCommentDraftState).mockImplementationOnce(async (...args) => {
      await read.promise;
      return await loadCommentDraftState(...args);
    });
    const { result } = renderHook(() => useCommentDraft(REPLY));

    act(() => result.current.setValue(written('new typing')));
    await act(async () => read.resolve());

    await waitFor(async () => expect(await savedIn(localBrain(ownBrain))).toEqual(['new typing']));
    expect(result.current.value.body).toBe('new typing');
  });

  test('is saved up to the last keystroke, and what was typed after sending is neither sent nor lost', async () => {
    const saved = Promise.withResolvers<void>();
    vi.mocked(saveCommentDraft).mockImplementationOnce(async (...args) => {
      await saved.promise;
      return await saveCommentDraft(...args);
    });
    const { result } = await openedDraft();
    act(() => result.current.setValue(written('first')));
    await waitFor(() => expect(saveCommentDraft).toHaveBeenCalledOnce());
    const sent = result.current.revision;
    act(() => result.current.setValue(written('newer')));

    await act(async () => {
      saved.resolve();
      await result.current.flush();
    });
    expect(await result.current.enqueue(sent, replyWith('first'))).toBe(false);

    expect(result.current.value.body).toBe('newer');
    expect(await savedIn(localBrain(ownBrain))).toEqual(['newer']);
    expect(await listCommentOutbox(await sessionOf(localBrain(ownBrain)))).toEqual([]);
  });

  test('typed while the one before it is being queued is neither sent with it nor lost', async () => {
    const { result } = await openedDraft();
    act(() => result.current.setValue(written('queued')));
    await act(() => result.current.flush());
    const answered = Promise.withResolvers<void>();
    vi.mocked(enqueueCommentOperation).mockImplementationOnce(async (...args) => {
      const queued = await enqueueCommentOperation(...args);
      await answered.promise;
      return queued;
    });
    const outbox = async () => await listCommentOutbox(await sessionOf(localBrain(ownBrain)));

    const queueing = result.current.enqueue(result.current.revision, replyWith('queued'));
    await waitFor(async () => expect(await outbox()).toHaveLength(1));
    act(() => result.current.setValue(written('typed meanwhile')));
    await act(async () => {
      answered.resolve();
      expect(await queueing).toBe(true);
    });

    expect(result.current.value.body).toBe('typed meanwhile');
    await waitFor(async () => {
      await act(() => result.current.flush());
      expect(await savedIn(localBrain(ownBrain))).toEqual(['typed meanwhile']);
    });
    expect((await outbox()).map(({ operation }) => operation.payload.body)).toEqual(['queued']);
  });

  test('that the device refuses to store stays on screen, and leaving hears of it', async () => {
    const { result } = await openedDraft();
    vi.mocked(saveCommentDraft).mockRejectedValueOnce(new Error('quota'));

    act(() => result.current.setValue(written('keep me')));
    await waitFor(() => expect(result.current.error?.message).toBe('quota'));

    expect(hasCommentDraftFlushers()).toBe(true);
    vi.mocked(saveCommentDraft).mockRejectedValueOnce(new Error('quota'));
    await act(() => expect(result.current.flush()).rejects.toThrow('quota'));
    expect(result.current.value.body).toBe('keep me');
  });

  test.each([
    ['a highlight still to be made', undefined, 'pending'],
    ['no highlight to wait for on a page that cannot take one', { writesMark: false }, undefined],
  ])(
    'is queued with its passage and %s, and makes room for the next one',
    async (_name, queueOptions, anchorState) => {
      const { result } = await openedDraft();
      act(() => result.current.setValue(written('queued comment')));
      const operation = replyWith('queued comment');
      const passage = { from: 1, to: 3, text: 'hi' };

      await act(() =>
        expect(
          result.current.enqueue(result.current.revision, operation, passage, queueOptions),
        ).resolves.toBe(true),
      );
      expect(result.current.value.body).toBe('');
      act(() => result.current.setValue(written('next reply')));
      await act(() => result.current.flush());

      const [record, ...others] = await listCommentOutbox(await sessionOf(localBrain(ownBrain)));
      expect(others).toEqual([]);
      expect(record).toMatchObject({ operation, anchor: passage });
      expect(record?.anchorState).toBe(anchorState);
      expect(await savedIn(localBrain(ownBrain))).toEqual(['next reply']);
    },
  );

  test('that could not be discarded stays, and discarding it again makes room for the next one', async () => {
    const { result } = await openedDraft();
    act(() => result.current.setValue(written('unchanged')));
    await act(() => result.current.flush());

    vi.mocked(clearCommentDraft).mockResolvedValueOnce(false);
    await act(() => expect(result.current.discard(result.current.revision)).resolves.toBe(false));
    expect(result.current).toMatchObject({
      value: { body: 'unchanged' },
      acknowledged: false,
      error: expect.any(Error),
    });
    await act(() => expect(result.current.discard(result.current.revision)).resolves.toBe(true));

    expect(result.current.value.body).toBe('');
    expect(await savedIn(localBrain(ownBrain))).toEqual([]);
    act(() => result.current.setValue(written('changed after all')));
    await act(() => result.current.flush());
    expect(await savedIn(localBrain(ownBrain))).toEqual(['changed after all']);
  });
});

describe('whose draft it is', () => {
  test('drafts typed in one window on two local brains and a Cloud brain are kept apart, and each comes back on its own brain, on another port or at another address', async () => {
    Object.defineProperty(window, 'okDesktop', { value: {}, configurable: true });
    const [first, other] = [newDeviceBrain(), newDeviceBrain()];
    const cloudBrain =
      parseCloudBrainId(crypto.randomUUID()) ?? expect.unreachable('the brain id parses');
    const showLocal = (brainId: DeviceBrainId, port: number) =>
      enterListedBrain({
        brain: { host: 'device', brainId },
        server: `http://127.0.0.1:${port}`,
        name: 'project',
        folder: null,
      });
    const showCloud = (brainPath: string) => {
      switchBrainScope({ brainPath });
      enterBrain({
        brain: {
          host: 'cloud',
          account: { server: CLOUD_SERVER, accountId: 'usr_1a2b' },
          workspaceId: 'wsp_9z8y',
          brainId: cloudBrain,
        },
        name: 'Handbook',
      });
    };
    showLocal(first, 10001);
    const { result } = renderHook(() => useCommentDraft(REPLY));

    for (const [show, body] of [
      [() => {}, 'on the first local brain'],
      [() => showLocal(other, 10002), 'on the other local brain'],
      [() => showCloud('/acme/handbook'), 'on the Cloud brain'],
    ] as const) {
      act(show);
      await waitFor(() =>
        expect(result.current).toMatchObject({ ready: true, value: { body: '' } }),
      );
      act(() => result.current.setValue(written(body)));
      await act(() => result.current.flush());
    }

    expect(await savedIn(localBrain(first))).toEqual(['on the first local brain']);
    expect(await savedIn(localBrain(other))).toEqual(['on the other local brain']);
    expect(
      await savedIn({
        backendId: CLOUD_SERVER,
        brainKey: `https%3A%2F%2Fapp.openknowledge.com/b/${cloudBrain}` as BrainKey,
      }),
    ).toEqual(['on the Cloud brain']);
    for (const [show, body] of [
      [() => showLocal(first, 10003), 'on the first local brain'],
      [() => showCloud('/acme/team-handbook'), 'on the Cloud brain'],
    ] as const) {
      act(show);
      await waitFor(() =>
        expect(result.current).toMatchObject({ restored: true, value: { body } }),
      );
    }

    await act(() => purgeCommentDraftsForAccount({ server: CLOUD_SERVER, accountId: 'me' }));
    expect(result.current.value.body).toBe('');
  });

  test('another account or another branch sees neither what is stored nor what is not yet, while a branch learned late does not take it away', async () => {
    fixture.branch = null;
    const { result, rerender } = renderHook(() => useCommentDraft(REPLY));
    act(() => result.current.setValue(written('mine')));

    fixture.branch = 'main';
    rerender();
    expect(result.current.value.body).toBe('mine');
    await waitFor(async () => expect(await savedIn(localBrain(ownBrain))).toEqual(['mine']));

    fixture.branch = 'other';
    rerender();
    expect(result.current.value.body).toBe('');
    fixture.branch = 'main';
    rerender();
    await waitFor(() => expect(result.current.value.body).toBe('mine'));
    vi.mocked(saveCommentDraft).mockRejectedValueOnce(new Error('quota'));
    act(() => result.current.setValue(written('mine, not stored yet')));
    await waitFor(() => expect(result.current.error?.message).toBe('quota'));
    fixture.principal = { id: 'someone-else', displayName: 'Someone' };
    rerender();
    expect(result.current.value.body).toBe('');
    await act(() => result.current.flush());
    const theirs = await openCommentDraftSession({
      ...localBrain(ownBrain),
      principalId: 'someone-else',
      branch: 'main',
    });
    expect(await listCommentDrafts(theirs)).toEqual([]);
  });
});

test('an edit restored after someone changed the message meanwhile shows their text and is saved only when asked again', async () => {
  const thread: CommentThread = {
    brainId: FIXTURE_BRAIN_ID,
    id: 'thread-1',
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
    target: { kind: 'text', quote: null, prefix: null, suffix: null },
    visibility: 'private',
    createdBy: { id: 'me', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(1).toISOString(),
    updatedAt: null,
    path: null,
    passage: null,
    messages: [
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
        id: 'message',
        threadId: 'thread-1',
        createdBy: { id: 'me', name: '', image: null, email: '' },
        actor: null,
        body: 'remote edit',
        resolvedDocuments: [],
        resolvedMentions: [],
        createdAt: new Date(1).toISOString(),
        updatedAt: null,
      },
    ],
  };
  const session = await sessionOf(localBrain(ownBrain));
  await saveCommentDraft(
    session,
    {
      id: 'edit:message',
      kind: 'edit',
      docId: thread.documentId,
      threadId: thread.id,
      messageId: 'message',
      value: written('my unfinished edit'),
      originalMessage: written('original message'),
    },
    null,
  );
  vi.mocked(readCommentThread).mockResolvedValue({ ok: true, value: thread });
  const applied = async () => ({ kind: 'applied' as const });
  renderWithI18n(
    <CommentOutboxProvider>
      <V1ThreadCard
        thread={thread}
        anchorState="attached"
        anchorText="text"
        principalId="me"
        active
        focused={false}
        cardRef={() => {}}
        onDeleteMessage={applied}
        onStatus={applied}
        onDeleteThread={applied}
      />
    </CommentOutboxProvider>,
  );
  await act(async () => {
    await vi.waitFor(() =>
      expect(vi.mocked(loadCommentDraftState).mock.settledResults).toEqual([
        expect.objectContaining({ type: 'fulfilled' }),
        expect.objectContaining({ type: 'fulfilled' }),
      ]),
    );
  });
  fireEvent.click(screen.getByRole('button', { name: 'Edit message' }));
  await waitFor(() =>
    expect(screen.getByRole('textbox', { name: 'Edit message' }).textContent).toBe(
      'my unfinished edit',
    ),
  );

  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await screen.findByText('Check the latest message before saving your changes again.');
  expect(screen.getByText('remote edit', { selector: 'p' })).toBeTruthy();
  expect(await listCommentOutbox(session)).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));

  await waitFor(async () =>
    expect((await listCommentOutbox(session)).map(({ operation }) => operation)).toEqual([
      expect.objectContaining({
        kind: 'edit',
        messageId: 'message',
        payload: { body: 'my unfinished edit' },
      }),
    ]),
  );
});
