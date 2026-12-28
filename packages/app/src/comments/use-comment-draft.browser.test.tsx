import type { CommentOperation, CommentThread } from '@inkeep/openknowledge-core/comments-api';
import {
  type BrainKey,
  type DeviceBrainId,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { act, cleanup, fireEvent, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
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
  listCommentOutboxEntries,
  loadCommentDraftState,
  openCommentDraftSession,
  purgeCommentDraftsForAccount,
  saveCommentDraft,
} from './comment-draft-repository';
import { rewriteStoredDraft } from './stored-comment-draft.test-helper';
import { useCommentDraft } from './use-comment-draft';
import { V1ThreadCard } from './V1ThreadCard';
import { readCommentThread } from './v1-client';

const fixture = vi.hoisted(() => ({
  principal: null as { id: string; displayName: string } | null,
}));
vi.mock('@/editor/DocumentContext', () => ({
  useOptionalDocumentContext: () => ({ principal: fixture.principal }),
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

async function sessionOf(place: { backendId: string; brainKey: BrainKey; branch?: string }) {
  return await openCommentDraftSession({ ...place, principalId: 'me' });
}

async function savedIn(place: Parameters<typeof sessionOf>[0]): Promise<string[]> {
  return (await listCommentDrafts(await sessionOf(place))).map(({ value }) => value.body);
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

function threadSaying(body: string): CommentThread {
  return {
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
        body,
        resolvedDocuments: [],
        resolvedMentions: [],
        createdAt: new Date(1).toISOString(),
        updatedAt: null,
      },
    ],
  };
}

function showCard(thread: CommentThread): void {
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
}

async function compose(text: string, caret: number): Promise<void> {
  await cdp().send('Input.imeSetComposition', { text, selectionStart: caret, selectionEnd: caret });
}

beforeEach(() => {
  vi.resetAllMocks();
  ownBrain = newDeviceBrain();
  setBrowserBrainId(ownBrain);
  fixture.principal = { id: 'me', displayName: 'Me' };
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

  test('typed while one of the same passage is being looked for leaves that one as it was', async () => {
    const passage = { kind: 'text', docId: 'doc-1' } as const;
    const session = await sessionOf(localBrain(ownBrain));
    await saveCommentDraft(session, { ...passage, id: 'before', value: written('old') }, null);
    const read = Promise.withResolvers<void>();
    vi.mocked(listCommentDrafts).mockImplementationOnce(async (...args) => {
      await read.promise;
      return await listCommentDrafts(...args);
    });
    const { result } = renderHook(() =>
      useCommentDraft({ ...passage, id: 'after', find: ([draft]) => draft }),
    );

    await waitFor(() => expect(listCommentDrafts).toHaveBeenCalledOnce());
    act(() => result.current.setValue(written('new typing')));
    await act(async () => read.resolve());

    await waitFor(async () =>
      expect((await savedIn(localBrain(ownBrain))).toSorted()).toEqual(['new typing', 'old']),
    );
  });

  test('does not take over or replace one that has moved on to another passage', async () => {
    const options = { id: 'left', kind: 'text', docId: 'doc-1', find: () => undefined } as const;
    const session = await sessionOf(localBrain(ownBrain));
    await saveCommentDraft(session, { ...options, value: written('moved on') }, null);
    const { result } = await openedDraft(options);
    expect(result.current.value.body).toBe('');

    act(() => result.current.setValue(written('new here')));

    await waitFor(async () =>
      expect((await savedIn(localBrain(ownBrain))).toSorted()).toEqual(['moved on', 'new here']),
    );
  });

  type Draft = Parameters<typeof useCommentDraft>[0];
  const HERE: Draft = { id: 'here', kind: 'text', docId: 'doc-1', find: ([draft]) => draft };
  const ON_PROPERTY: Draft = { id: 'property:title', kind: 'property', docId: 'doc-1' };
  const forEveryone = { ...written('old'), visibility: 'shared' as const };
  const onlyMe = { ...forEveryone, visibility: 'private' as const };
  const changed = { ...onlyMe, body: 'newer' };

  const stored = async () => ({
    outbox: await outbox(),
    drafts: (await listCommentDrafts(await sessionOf(localBrain(ownBrain)))).map(
      ({ value }) => value,
    ),
  });

  async function openInTwoWindows(options: Draft = HERE) {
    const session = await sessionOf(localBrain(ownBrain));
    const { record } = await saveCommentDraft(session, { ...options, value: forEveryone }, null);
    const { result } = await openedDraft(options);
    const latest = async () => {
      const { revision } = await loadCommentDraftState(session, record.id);
      return revision ?? expect.unreachable('the draft was not saved');
    };
    return {
      result,
      send: async (body: string) => {
        const { enqueue, revision } = result.current;
        return await act(() => enqueue(revision, replyWith(body)).catch(() => false));
      },
      elsewhere: {
        change: async (value = changed) =>
          await saveCommentDraft(session, { ...options, value }, await latest()),
        send: async (body: string) =>
          await enqueueCommentOperation(session, record.id, await latest(), replyWith(body)),
        delete: async () => await clearCommentDraft(session, record.id, await latest()),
      },
    };
  }

  const OPENS_A_THREAD = [
    { on: 'a passage', options: HERE },
    { on: 'a property', options: ON_PROPERTY },
  ];

  test.each(
    OPENS_A_THREAD.flatMap((place) => [
      { ...place, how: 'gives it other words', value: changed },
      { ...place, how: 'only marks it Only me', value: onlyMe },
    ]),
  )(
    'on $on shows it as it is once another window $how, and goes out like that',
    async ({ options, value }) => {
      const { result, send, elsewhere } = await openInTwoWindows(options);

      await elsewhere.change(value);
      await waitFor(() => expect(result.current.value).toEqual(value));

      expect(result.current).toMatchObject({ dirty: false, error: null });
      expect(await send(value.body)).toBe(true);
      expect(await stored()).toEqual({ outbox: [value.body], drafts: [] });
    },
  );

  test('follows a window that only the message between windows tells of', async () => {
    const { result } = await openInTwoWindows();
    const scope = { ...localBrain(ownBrain), principalId: 'me' };

    await rewriteStoredDraft({ scope }, HERE.id, (record) => {
      record.revision += 1;
      record.value = changed;
    });
    expect(result.current.value).toEqual(forEveryone);
    const otherWindow = new BroadcastChannel('ok-comment-drafts');
    onTestFinished(() => otherWindow.close());
    otherWindow.postMessage({ kind: 'changed', ...scope, draftId: HERE.id });

    await waitFor(() => expect(result.current.value).toEqual(changed));
  });

  test('picked up at a new place is still followed there', async () => {
    const session = await sessionOf(localBrain(ownBrain));
    const { record } = await saveCommentDraft(session, { ...HERE, value: forEveryone }, null);
    const { result } = await openedDraft({ ...HERE, id: 'new place' });
    expect(result.current.value).toEqual(forEveryone);

    await saveCommentDraft(session, { ...HERE, value: changed }, record.revision);

    await waitFor(() => expect(result.current.value).toEqual(changed));
  });

  test('that belongs to another passage by now stays out of the box at its first one', async () => {
    const movedOn = { ...HERE, targetContext: { selection: { text: 'elsewhere' } } };
    const find: Draft['find'] = (drafts) => drafts.find(({ targetContext }) => !targetContext);
    const session = await sessionOf(localBrain(ownBrain));
    const { record } = await saveCommentDraft(session, { ...movedOn, value: forEveryone }, null);
    const { result } = await openedDraft({ ...HERE, find });
    const { result: there } = await openedDraft(movedOn);

    await saveCommentDraft(session, { ...movedOn, value: changed }, record.revision);
    await waitFor(() => expect(there.current.value).toEqual(changed));

    expect(result.current.value.body).toBe('');
  });

  test.each(
    OPENS_A_THREAD.flatMap((place) => [
      { ...place, how: 'sent' as const },
      { ...place, how: 'deleted' as const },
    ]),
  )(
    'on $on is empty here once another window has $how it, and makes room for a new one with the same audience',
    async ({ options, how }) => {
      const { result, send, elsewhere } = await openInTwoWindows(options);
      await elsewhere.change();
      await waitFor(() => expect(result.current.value).toEqual(changed));

      if (how === 'sent') await elsewhere.send('newer');
      else await elsewhere.delete();
      await waitFor(() => expect(result.current.value).toEqual({ ...changed, body: '' }));

      const before = await outbox();
      const next = { ...result.current.value, body: 'written next' };
      act(() => result.current.setValue(next));
      await act(() => result.current.flush());
      expect(await stored()).toEqual({ outbox: before, drafts: [next] });
      expect(await send('written next')).toBe(true);
      expect((await outbox()).toSorted()).toEqual([...before, 'written next'].toSorted());
    },
  );

  test('sent elsewhere is not saved again when only its audience was changed here and could not be saved', async () => {
    const { result, elsewhere } = await openInTwoWindows();
    vi.mocked(saveCommentDraft).mockRejectedValueOnce(new Error('quota'));
    act(() => result.current.setValue(onlyMe));
    await waitFor(() => expect(result.current.error).toBeInstanceOf(Error));

    await elsewhere.send('old');

    await waitFor(() => expect(result.current.value).toEqual({ ...onlyMe, body: '' }));
    await act(() => result.current.flush());
    expect(await stored()).toEqual({ outbox: ['old'], drafts: [] });
  });

  test('sent in the very moment another window has changed it stays unsent, and the changed one is shown', async () => {
    const { result, send, elsewhere } = await openInTwoWindows();

    const change = elsewhere.change();
    expect(await Promise.all([change, change.then(() => send('old'))])).toMatchObject([{}, false]);

    await waitFor(() => expect(result.current.value).toEqual(changed));
    expect(await stored()).toEqual({ outbox: [], drafts: [changed] });
  });

  test('typed on in the very moment another window has changed it is kept beside that one', async () => {
    const { result, elsewhere } = await openInTwoWindows();
    const typed = { ...forEveryone, body: 'old and more' };

    await elsewhere.change();
    act(() => result.current.setValue(typed));
    await act(() => result.current.flush());

    expect(result.current.value).toEqual(typed);
    expect((await stored()).drafts).toEqual(expect.arrayContaining([changed, typed]));
  });

  const KEPT_HERE = [
    {
      what: 'text offered from other words',
      words: 'offered',
      options: { ...HERE, offered: { docId: 'doc-1', value: written('offered') } },
    },
    { what: 'text that could not be saved', words: 'not saved', options: HERE },
  ];

  async function keptHere({ words, options }: (typeof KEPT_HERE)[number]) {
    const { result } = await openedDraft(options);
    if (result.current.value.body !== words) {
      vi.mocked(saveCommentDraft).mockRejectedValueOnce(new Error('quota'));
      act(() => result.current.setValue(written(words)));
      await waitFor(() => expect(result.current.error).toBeInstanceOf(Error));
    }
    const { result: beside } = await openedDraft(HERE);
    const session = await sessionOf(localBrain(ownBrain));
    const { record } = await saveCommentDraft(session, { ...HERE, value: changed }, null);
    await waitFor(() => expect(beside.current.value).toEqual(changed));
    return { result, beside, session, record };
  }

  test.each(KEPT_HERE)(
    '$what stays in the box while one beside it follows another window',
    async (kept) => {
      const { result } = await keptHere(kept);

      expect(result.current.value.body).toBe(kept.words);
    },
  );

  test.each(KEPT_HERE)(
    '$what can still be sent once another window has sent its comment there',
    async (kept) => {
      const { result, beside, session, record } = await keptHere(kept);

      await enqueueCommentOperation(session, record.id, record.revision, replyWith('newer'));
      await waitFor(() => expect(beside.current.value.body).not.toBe('newer'));

      await waitFor(async () => {
        const { enqueue, revision } = result.current;
        expect(await act(() => enqueue(revision, replyWith(kept.words)))).toBe(true);
      });
      expect((await outbox()).toSorted()).toEqual(['newer', kept.words].toSorted());
    },
  );

  test('that is a reply another window has sent stays refused when it is written on', async () => {
    const { result, elsewhere } = await openInTwoWindows(REPLY);
    await elsewhere.send('old');
    const before = await stored();

    act(() => result.current.setValue(written('old and more')));
    await act(() => expect(result.current.flush()).rejects.toMatchObject({ code: 'invalidated' }));
    await act(async () => {
      const { enqueue, revision } = result.current;
      await expect(enqueue(revision, replyWith('old and more'))).rejects.toThrow();
    });

    expect(result.current.value.body).toBe('old and more');
    expect(await stored()).toEqual(before);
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

  function holdQueue(answer: 'queued' | 'refused' = 'queued') {
    const held = Promise.withResolvers<void>();
    vi.mocked(enqueueCommentOperation).mockImplementationOnce(async (...args) => {
      const queued = answer === 'queued' && (await enqueueCommentOperation(...args));
      await held.promise;
      if (!queued) throw new Error('quota');
      return queued;
    });
    return held.resolve;
  }

  const outbox = async () =>
    (await listCommentOutbox(await sessionOf(localBrain(ownBrain)))).map(
      ({ operation }) => operation.payload.body,
    );

  const queuedReply = {
    kind: 'reply' as const,
    operationId: crypto.randomUUID(),
    clientCreatedAt: 1,
    threadId: 'thread-1',
    payload: { body: '<@usr_ivy000000001> queued' },
  };

  const ivy = (start: number) => ({ userId: 'usr_ivy000000001', start, end: start + 3 });

  test.each([
    {
      what: 'after it is all that stays of the text',
      operation: queuedReply,
      typed: [{ body: 'Ivy queued\\\n Ivy too', mentions: [ivy(0), ivy(13)] }],
      left: { body: 'Ivy too', mentions: [ivy(0)] },
    },
    {
      what: 'in place of it stays whole, even if it begins the same',
      operation: queuedReply,
      typed: [written('Ivy'), written('Ivy queued again')],
      left: written('Ivy queued again'),
    },
    {
      what: 'after an edit stays with the edited text',
      operation: { ...queuedReply, kind: 'edit' as const, messageId: 'message' },
      typed: [{ body: 'Ivy queued and more', mentions: [ivy(0)] }],
      left: { body: 'Ivy queued and more', mentions: [ivy(0)] },
    },
  ])(
    'typed while the one before it is being queued is saved for itself, neither sent with it nor lost: what is typed $what',
    async ({ operation, typed, left }) => {
      const { result } = await openedDraft();
      act(() => result.current.setValue({ body: 'Ivy queued', mentions: [ivy(0)] }));
      await act(() => result.current.flush());
      const release = holdQueue();

      const queueing = result.current.enqueue(result.current.revision, operation);
      await waitFor(async () => expect(await outbox()).toHaveLength(1));
      for (const value of typed) act(() => result.current.setValue(value));
      await act(async () => {
        release();
        expect(await queueing).toBe(true);
      });

      await waitFor(() => expect(result.current).toMatchObject({ dirty: false, error: null }));
      expect(result.current.value).toEqual(left);
      const drafts = await listCommentDrafts(await sessionOf(localBrain(ownBrain)));
      expect(drafts.map(({ value }) => value)).toEqual([left]);
      expect(await outbox()).toEqual(['<@usr_ivy000000001> queued']);
    },
  );

  test('typed while the one before it is refused by the queue is saved with it, and both are sent when asked again', async () => {
    const { result } = await openedDraft();
    act(() => result.current.setValue(written('refused')));
    await act(() => result.current.flush());
    const release = holdQueue('refused');

    const queueing = result.current.enqueue(result.current.revision, replyWith('refused'));
    await waitFor(() => expect(enqueueCommentOperation).toHaveBeenCalledOnce());
    act(() => result.current.setValue(written('refused and more')));
    await act(async () => {
      release();
      await expect(queueing).rejects.toThrow('quota');
    });

    await waitFor(() => expect(result.current).toMatchObject({ dirty: false, error: null }));
    expect(await savedIn(localBrain(ownBrain))).toEqual(['refused and more']);
    await act(async () => {
      const again = result.current.enqueue(result.current.revision, replyWith('refused and more'));
      expect(await again).toBe(true);
    });
    expect(await outbox()).toEqual(['refused and more']);
  });

  test('typed while the one before it is being queued says so when the device refuses to store it', async () => {
    const { result } = await openedDraft();
    act(() => result.current.setValue(written('queued')));
    await act(() => result.current.flush());
    const release = holdQueue();
    const queueing = result.current.enqueue(result.current.revision, replyWith('queued'));
    await waitFor(async () => expect(await outbox()).toHaveLength(1));
    vi.mocked(saveCommentDraft).mockRejectedValueOnce(new Error('quota'));
    act(() => result.current.setValue(written('queued and more')));

    await act(async () => {
      release();
      await queueing;
    });

    await waitFor(() => expect(result.current.error?.message).toBe('quota'));
    expect(result.current.value.body).toBe('and more');
    expect(hasCommentDraftFlushers()).toBe(true);
  });

  const mod = (keys: string) => `{ControlOrMeta>}${keys}{/ControlOrMeta}`;

  test.each([
    {
      what: 'a space typed last',
      typed: ' hello ',
      left: ['hello'],
      next: 'world',
      afterwards: ['hello world'],
    },
    {
      what: 'a line break typed last',
      typed: ' hello{Shift>}{Enter}{/Shift}',
      left: ['hello'],
      next: 'world',
      afterwards: ['hello\\\nworld'],
    },
    {
      what: 'the caret among them',
      typed: ' wrold{ArrowLeft}{ArrowLeft}{ArrowLeft}',
      left: ['wrold'],
      next: '{Delete}',
      afterwards: ['wrld'],
    },
    {
      what: 'a selection made backwards',
      typed: ' more{Shift>}{ArrowLeft}{ArrowLeft}{/Shift}',
      left: ['more'],
      next: '{Shift>}{ArrowLeft}{/Shift}y',
      afterwards: ['my'],
    },
    {
      what: 'bold that goes on',
      sent: `${mod('b')}first`,
      typed: ' more',
      left: ['**more**'],
      next: '!',
      afterwards: ['**more!**'],
    },
    {
      what: 'a code block that goes on',
      sent: '``` first',
      send: mod('{Enter}'),
      typed: ' more',
      left: ['```\nmore\n```'],
      next: '!',
      afterwards: ['```\nmore!\n```'],
    },
    {
      what: 'the indentation of new lines in a code block',
      sent: '``` first',
      send: mod('{Enter}'),
      typed: '{Enter}  more{Enter}  lines',
      left: ['```\n  more\n  lines\n```'],
      next: '!',
      afterwards: ['```\n  more\n  lines!\n```'],
    },
    {
      what: 'a list that goes on',
      sent: '- first',
      send: mod('{Enter}'),
      typed: '{Enter}more',
      left: ['- more'],
      next: '!',
      afterwards: ['- more!'],
    },
    {
      what: 'the list item it belongs under',
      sent: '- first',
      send: mod('{Enter}'),
      typed: '{Enter}{Tab}more',
      left: ['- first\n  - more'],
      next: '!',
      afterwards: ['- first\n  - more!'],
    },
    {
      what: 'a paragraph after a list',
      sent: '- first',
      send: mod('{Enter}'),
      typed: '{Enter}{Enter}more',
      left: ['more'],
      next: '!',
      afterwards: ['more!'],
    },
    {
      what: 'the caret in the middle of the reply when it was sent',
      sent: 'first part{ArrowLeft}{ArrowLeft}{ArrowLeft}',
      typed: 'more',
      left: ['more'],
      next: '!',
      afterwards: ['more!'],
    },
    {
      what: 'nothing left of a word taken back',
      typed: ' x{Backspace}',
      left: [],
      next: 'more',
      afterwards: ['more'],
    },
    {
      what: 'all of a text typed in place of the sent one',
      typed: `${mod('a')}first again`,
      left: ['first again'],
      next: '!',
      afterwards: ['first again!'],
    },
  ])(
    'typed on in the reply box leaves only the new words there once the reply is queued, with $what',
    async ({ sent = 'first', send = '{Enter}', typed, left, next, afterwards }) => {
      const saved = async () => await savedIn(localBrain(ownBrain));
      showCard(threadSaying('root'));
      await userEvent.click(await screen.findByRole('textbox', { name: 'Reply' }));
      await userEvent.keyboard(sent);
      await waitFor(async () => expect((await saved())[0]).toContain('first'));
      const release = holdQueue();
      await userEvent.keyboard(send);
      await waitFor(async () => expect(await outbox()).toHaveLength(1));

      await userEvent.keyboard(typed);
      await act(async () => release());
      await waitFor(async () => expect(await saved()).toEqual(left));

      await userEvent.keyboard(next);
      await waitFor(async () => expect(await saved()).toEqual(afterwards));
    },
  );

  test('typed on in a reply box that closes before the reply is queued, only the new words are kept', async () => {
    showCard(threadSaying('root'));
    await userEvent.click(await screen.findByRole('textbox', { name: 'Reply' }));
    await userEvent.keyboard('first');
    const release = holdQueue();
    await userEvent.keyboard('{Enter}');
    await waitFor(async () => expect(await outbox()).toEqual(['first']));
    await userEvent.keyboard(' more');

    cleanup();
    await act(async () => release());

    await waitFor(async () => expect(await savedIn(localBrain(ownBrain))).toEqual(['more']));
  });

  test('Undo, some time after a reply was queued, takes back what was typed on and never brings the reply back', async () => {
    showCard(threadSaying('root'));
    const box = await screen.findByRole('textbox', { name: 'Reply' });
    await userEvent.click(box);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    onTestFinished(() => void vi.useRealTimers());
    await userEvent.keyboard('first');
    const release = holdQueue();
    await userEvent.keyboard('{Enter}');
    await waitFor(async () => expect(await outbox()).toEqual(['first']));
    await userEvent.keyboard(' more');
    vi.setSystemTime(Date.now() + 60_000);
    await act(async () => release());
    await waitFor(() => expect(box.textContent).toBe('more'));

    await userEvent.keyboard(mod('z'));

    await waitFor(async () => expect(await savedIn(localBrain(ownBrain))).toEqual([]));
    expect(box.textContent).toBe('');
  });

  test('a name typed on after a reply that mentions that person stays a plain name', async () => {
    const session = await sessionOf(localBrain(ownBrain));
    await saveCommentDraft(
      session,
      { ...REPLY, value: { body: 'Ivy hi', mentions: [ivy(0)] } },
      null,
    );
    showCard(threadSaying('root'));
    const box = await screen.findByRole('textbox', { name: 'Reply' });
    await waitFor(() => expect(box.textContent).toBe('Ivy hi'));
    await userEvent.click(box);
    const release = holdQueue();
    await userEvent.keyboard('{End}{Enter}');
    await waitFor(async () => expect(await outbox()).toEqual(['<@usr_ivy000000001> hi']));

    await userEvent.keyboard(' Ivy');
    await act(async () => release());

    const drafts = async () => (await listCommentDrafts(session)).map(({ value }) => value);
    await waitFor(async () => expect(await drafts()).toEqual([{ body: 'Ivy', mentions: [] }]));
  });

  test('a word being composed as the reply is queued is left alone, and stands there by itself once it is done', async () => {
    showCard(threadSaying('root'));
    const box = await screen.findByRole('textbox', { name: 'Reply' });
    await userEvent.click(box);
    await userEvent.keyboard('first');
    const release = holdQueue();
    await userEvent.keyboard('{Enter}');
    await waitFor(async () => expect(await outbox()).toEqual(['first']));

    await compose('に', 1);
    await act(async () => release());
    await waitFor(async () => expect(await savedIn(localBrain(ownBrain))).toEqual(['に']));
    expect(box.textContent).toBe('firstに');

    await cdp().send('Input.insertText', { text: '日本' });
    await waitFor(() => expect(box.textContent).toBe('日本'));
    await waitFor(async () => expect(await savedIn(localBrain(ownBrain))).toEqual(['日本']));
  });

  test('a text pasted in place of the sent reply stays whole, even if it begins the same and a word is being composed after it', async () => {
    showCard(threadSaying('root'));
    const box = await screen.findByRole('textbox', { name: 'Reply' });
    await userEvent.click(box);
    await userEvent.keyboard('first');
    const release = holdQueue();
    await userEvent.keyboard('{Enter}');
    await waitFor(async () => expect(await outbox()).toEqual(['first']));

    await userEvent.keyboard(mod('a'));
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', 'first again');
    fireEvent(box, new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    await compose('に', 1);
    await act(async () => release());

    await waitFor(async () =>
      expect(await savedIn(localBrain(ownBrain))).toEqual(['first againに']),
    );
    expect(box.textContent).toBe('first againに');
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

  test('one an earlier build filed under a Git branch comes back in its field, and is kept and queued once', async () => {
    const filed = await sessionOf({ ...localBrain(ownBrain), branch: 'a' });
    await saveCommentDraft(filed, { ...REPLY, value: written('begun') }, null);

    const { result } = await openedDraft();
    expect(result.current).toMatchObject({ restored: true, value: { body: 'begun' } });
    act(() => result.current.setValue(written('begun and finished')));
    await act(() => result.current.flush());
    expect(await savedIn(localBrain(ownBrain))).toEqual(['begun and finished']);

    await act(async () => {
      const sent = result.current.revision;
      expect(await result.current.enqueue(sent, replyWith('begun and finished'))).toBe(true);
    });
    expect(await savedIn(localBrain(ownBrain))).toEqual([]);
    expect(await listCommentOutbox(await sessionOf(localBrain(ownBrain)))).toHaveLength(1);
  });

  test('another account sees neither what is stored nor what is not yet', async () => {
    const { result, rerender } = renderHook(() => useCommentDraft(REPLY));
    act(() => result.current.setValue(written('mine')));
    await waitFor(async () => expect(await savedIn(localBrain(ownBrain))).toEqual(['mine']));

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
    });
    expect(await listCommentDrafts(theirs)).toEqual([]);
  });
});

test('a reply begun under a Git branch in an earlier build shows in its thread the moment it is sent', async () => {
  const thread = threadSaying('Which day?');
  const filed = await sessionOf({ ...localBrain(ownBrain), branch: 'a' });
  await saveCommentDraft(
    filed,
    { ...REPLY, docId: thread.documentId, value: written('Thursday') },
    null,
  );
  vi.mocked(listCommentOutboxEntries).mockReturnValue(new Promise(() => {}));
  showCard(thread);
  await waitFor(() =>
    expect(screen.getByRole('textbox', { name: 'Reply' }).textContent).toBe('Thursday'),
  );

  fireEvent.click(screen.getByRole('button', { name: 'Reply' }));

  await waitFor(() =>
    expect(screen.getAllByRole('listitem').at(-1)?.textContent).toContain('Thursday'),
  );
  expect(screen.getByRole('textbox', { name: 'Reply' }).textContent).toBe('');
});

test('an edit restored after someone changed the message meanwhile shows their text and is saved only when asked again', async () => {
  const thread = threadSaying('remote edit');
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
  showCard(thread);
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
