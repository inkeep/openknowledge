import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { bindSystemChannel } from '@/lib/system-channel-liveness';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { emitOpenThread, getOpenThread } from './thread-bus';
import type { CommentsFailure, CommentsResult } from './v1-client';
import {
  type CommentsScope,
  forgetPostedCommentThread,
  getCommentsSnapshot,
  getLoadedCommentsScopes,
  refreshCommentThreads,
  retainCommentThreads,
  showCommentThreadChange,
  showPostedCommentThread,
  subscribeToComments,
} from './v1-store';

type ListAnswer = CommentsResult<readonly CommentThread[]>;

const { listCommentThreads } = vi.hoisted(() => ({
  listCommentThreads: vi.fn<typeof import('./v1-client').listCommentThreads>(),
}));

vi.mock('./v1-client', () => ({ listCommentThreads }));

const doc: CommentsScope = { workspaceId: null, docId: 'doc-1' };
const otherDoc: CommentsScope = { workspaceId: null, docId: 'doc-2' };
const brain: CommentsScope = { workspaceId: null, docId: null };

const author = { id: 'principal-1', name: '', image: null, email: '' };

function message(id: string): CommentThread['messages'][number] {
  return {
    brainId: FIXTURE_BRAIN_ID,
    documentId: 'doc-1',
    id,
    threadId: 'thread-1',
    createdBy: author,
    actor: null,
    resolvedDocuments: [],
    resolvedMentions: [],
    body: id,
    createdAt: new Date(1000).toISOString(),
    updatedAt: null,
  };
}

function thread(id: string, overrides: Partial<CommentThread> = {}): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id,
    documentId: 'doc-1',
    target: { kind: 'text', quote: null, prefix: null, suffix: null },
    visibility: 'shared',
    createdBy: author,
    actor: null,
    status: 'open',
    createdAt: new Date(1000).toISOString(),
    updatedAt: null,
    path: null,
    passage: null,
    messages: [],
    ...overrides,
  };
}

const listed = (...threads: CommentThread[]): ListAnswer => ({ ok: true, value: threads });

const unavailable: CommentsFailure = {
  ok: false,
  reason: 'unavailable',
  status: 503,
  source: 'api',
};

function holdReads(): PromiseWithResolvers<ListAnswer>[] {
  const reads: PromiseWithResolvers<ListAnswer>[] = [];
  listCommentThreads.mockImplementation(() => {
    const read = Promise.withResolvers<ListAnswer>();
    reads.push(read);
    return read.promise;
  });
  return reads;
}

function idsIn(scope: CommentsScope): string[] {
  return getCommentsSnapshot(scope).threads.map(({ id }) => id);
}

function readsOf(scope: CommentsScope): number {
  return listCommentThreads.mock.calls.filter(
    ([request]) => (request.documentId ?? null) === scope.docId,
  ).length;
}

async function settled(...scopes: readonly CommentsScope[]): Promise<void> {
  await vi.waitFor(
    () => {
      for (const scope of scopes) {
        const { status, refreshing } = getCommentsSnapshot(scope);
        expect([status, refreshing]).toEqual([expect.stringMatching(/^(ready|error)$/), false]);
      }
    },
    { interval: 1 },
  );
}

async function open(...scopes: readonly CommentsScope[]): Promise<void> {
  for (const scope of scopes) retainCommentThreads(scope);
  await settled(...scopes);
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

beforeAll(() => {
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
});

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  listCommentThreads.mockReset();
  onTestFinished(subscribeToComments(() => {}));
});

afterEach(() => {
  switchBrainScope({ brainPath: null });
});

describe('reading a list', () => {
  test('is idle, then loading, then ready in the order the server sent, and tells a listener until it leaves', async () => {
    listCommentThreads.mockResolvedValue(listed(thread('later'), thread('earlier')));
    expect(getCommentsSnapshot(doc)).toEqual({
      status: 'idle',
      threads: [],
      refreshing: false,
      failure: null,
    });
    const heard: string[] = [];
    const stopListening = subscribeToComments(() => {
      heard.push(getCommentsSnapshot(doc).status);
    });

    const read = refreshCommentThreads(doc);
    expect(getCommentsSnapshot(doc)).toMatchObject({ status: 'loading', refreshing: false });
    expect(await read).toEqual({
      status: 'ready',
      threads: [thread('later'), thread('earlier')],
      refreshing: false,
      failure: null,
    });
    stopListening();
    await refreshCommentThreads(doc);

    expect(heard).toEqual(['loading', 'ready']);
  });

  test('shows the threads of the first page while later pages are read, then the whole list', async () => {
    const [newest, oldest] = [thread('newest'), thread('oldest')];
    const reads = holdReads();

    const read = refreshCommentThreads(brain);
    listCommentThreads.mock.lastCall?.[1]?.onPage?.([newest]);
    expect(getCommentsSnapshot(brain)).toMatchObject({
      status: 'cached',
      threads: [newest],
      refreshing: true,
    });
    reads[0]?.resolve(listed(newest, oldest));

    expect(await read).toMatchObject({ status: 'ready', threads: [newest, oldest] });
  });

  test('a first read that fails is an error, not an empty document', async () => {
    listCommentThreads.mockResolvedValue(unavailable);

    expect(await refreshCommentThreads(doc)).toEqual({
      status: 'error',
      threads: [],
      refreshing: false,
      failure: unavailable,
    });
  });

  test('a refresh keeps the threads on screen while it reads and after it fails, until one succeeds', async () => {
    listCommentThreads.mockResolvedValue(listed(thread('kept')));
    await refreshCommentThreads(doc);
    const reads = holdReads();

    const failing = refreshCommentThreads(doc);
    expect(getCommentsSnapshot(doc)).toMatchObject({ status: 'ready', refreshing: true });
    expect(idsIn(doc)).toEqual(['kept']);
    reads[0]?.resolve(unavailable);
    expect(await failing).toMatchObject({ status: 'error', failure: unavailable });
    expect(idsIn(doc)).toEqual(['kept']);

    const succeeding = refreshCommentThreads(doc);
    reads[1]?.resolve(listed());

    expect(await succeeding).toEqual({
      status: 'ready',
      threads: [],
      refreshing: false,
      failure: null,
    });
  });

  test('every reader of a document shares its first read, one that comes later too, and coming back while it is out starts no other', async () => {
    const reads = holdReads();

    retainCommentThreads(doc);
    retainCommentThreads(doc);
    retainCommentThreads(otherDoc)();
    retainCommentThreads(otherDoc);
    expect([readsOf(doc), readsOf(otherDoc)]).toEqual([1, 1]);
    reads[1]?.resolve(listed(thread('first-read')));
    await settled(otherDoc);

    expect(idsIn(otherDoc)).toEqual(['first-read']);
    retainCommentThreads(otherDoc);
    expect([readsOf(doc), readsOf(otherDoc)]).toEqual([1, 1]);
  });

  test.each(['ready', 'error'] as const)(
    'coming back to a document last left %s reads it once more, however often it is left and opened meanwhile, and keeps its threads',
    async (status) => {
      listCommentThreads.mockResolvedValue(listed(thread('kept')));
      await refreshCommentThreads(doc);
      if (status === 'error') {
        listCommentThreads.mockResolvedValue(unavailable);
        await refreshCommentThreads(doc);
      }
      const before = readsOf(doc);
      const reads = holdReads();

      retainCommentThreads(doc)();
      retainCommentThreads(doc)();
      retainCommentThreads(doc);

      expect(readsOf(doc)).toBe(before + 1);
      expect(getCommentsSnapshot(doc)).toMatchObject({ status, refreshing: true });
      expect(idsIn(doc)).toEqual(['kept']);
      reads[0]?.resolve(listed(thread('newest')));
      await settled(doc);
      expect(idsIn(doc)).toEqual(['newest']);
    },
  );

  test('a refresh during a read drops that read and reads again, and one more waits for a read of its own', async () => {
    const reads = holdReads();
    const first = refreshCommentThreads(doc);
    const second = refreshCommentThreads(doc);
    let third: readonly CommentThread[] | undefined;
    const trailing = refreshCommentThreads(doc).then(({ threads }) => {
      third = threads;
    });
    expect(reads).toHaveLength(2);
    expect(listCommentThreads.mock.calls.map(([, options]) => options?.signal?.aborted)).toEqual([
      true,
      false,
    ]);

    reads[0]?.resolve(listed(thread('dropped')));
    await nextTurn();
    expect(idsIn(doc)).toEqual([]);
    reads[1]?.resolve(listed(thread('restarted')));
    expect((await Promise.all([first, second])).map(({ threads }) => threads)).toEqual([
      [thread('restarted')],
      [thread('restarted')],
    ]);
    await nextTurn();
    expect(third).toBeUndefined();
    expect(reads).toHaveLength(3);

    reads[2]?.resolve(listed(thread('owed')));
    await trailing;
    expect(third).toEqual([thread('owed')]);
  });

  test('a refresh that brings nothing new hands out the same list and tells no listener again', async () => {
    listCommentThreads.mockResolvedValue(listed(thread('kept')));
    await refreshCommentThreads(doc);
    showPostedCommentThread(thread('posted'));
    showCommentThreadChange(doc, thread('kept'), { kind: 'resolve' });
    const shown = getCommentsSnapshot(doc).threads;
    holdReads();

    void refreshCommentThreads(doc);
    const heard = vi.fn();
    onTestFinished(subscribeToComments(heard));
    void refreshCommentThreads(doc);
    void refreshCommentThreads(doc);

    expect(getCommentsSnapshot(doc).refreshing).toBe(true);
    expect(getCommentsSnapshot(doc).threads).toBe(shown);
    expect(heard).not.toHaveBeenCalled();
  });
});

describe('whose threads are whose', () => {
  test('each document and the brain list settle with their own threads, whichever answers first, and only the watched ones count as loaded', async () => {
    const reads = holdReads();
    const leave = retainCommentThreads(doc);
    retainCommentThreads(brain);
    const background = refreshCommentThreads(otherDoc);
    reads[2]?.resolve(listed(thread('of-doc-2', { documentId: 'doc-2' })));
    await background;
    reads[1]?.resolve(listed(thread('of-the-brain')));
    await settled(brain);
    expect(getCommentsSnapshot(doc).status).toBe('loading');
    reads[0]?.resolve(listed(thread('of-doc-1')));
    await settled(doc);

    expect([idsIn(doc), idsIn(otherDoc), idsIn(brain)]).toEqual([
      ['of-doc-1'],
      ['of-doc-2'],
      ['of-the-brain'],
    ]);
    expect(getLoadedCommentsScopes(null)).toEqual([brain, doc]);
    leave();
    expect(getLoadedCommentsScopes(null)).toEqual([brain]);
  });

  test.each([
    ['the brain is switched', () => switchBrainScope(getBrainScope())],
    ['the page learns another brain is shown', () => {}],
  ])(
    'when %s, the lists of the one before are gone, its read is stopped and its late answer is not shown',
    async (_how, leave) => {
      const before = { workspaceId: 'brain-a', docId: 'doc-1' };
      const after = { workspaceId: 'brain-b', docId: 'doc-2' };
      listCommentThreads.mockResolvedValue(listed(thread('private-to-a')));
      await refreshCommentThreads(before);
      const reads = holdReads();
      void refreshCommentThreads({ ...before, docId: 'doc-2' });

      leave();
      expect(getCommentsSnapshot({ ...before, workspaceId: 'brain-b' })).toMatchObject({
        status: 'idle',
        threads: [],
      });
      const opened = refreshCommentThreads(after);
      expect(listCommentThreads.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
      reads[0]?.resolve(listed(thread('late-from-a')));
      reads[1]?.resolve(listed());
      await opened;

      expect(getCommentsSnapshot(before)).toMatchObject({ status: 'idle', threads: [] });
      expect(getCommentsSnapshot(after)).toMatchObject({ status: 'ready', threads: [] });
    },
  );
});

describe('a thread this tab just posted', () => {
  test('shows once in its document and the brain list, and not in another document, whether or not a list carries it yet', async () => {
    listCommentThreads.mockResolvedValue(listed(thread('listed')));
    for (const scope of [doc, otherDoc, brain]) await refreshCommentThreads(scope);

    showPostedCommentThread(thread('posted'));
    showPostedCommentThread(thread('listed'));

    expect([idsIn(doc), idsIn(brain), idsIn(otherDoc)]).toEqual([
      ['listed', 'posted'],
      ['listed', 'posted'],
      ['listed'],
    ]);
  });

  test('stays, and stays open, through reads that fail or leave it out, until it is forgotten', async () => {
    listCommentThreads.mockResolvedValue(listed(thread('listed')));
    await refreshCommentThreads(doc);
    showPostedCommentThread(thread('posted'));
    emitOpenThread('posted');

    listCommentThreads.mockResolvedValueOnce(unavailable);
    await refreshCommentThreads(doc);
    expect(idsIn(doc)).toEqual(['listed', 'posted']);
    expect((await refreshCommentThreads(doc)).threads).toEqual([thread('listed')]);
    expect(idsIn(doc)).toEqual(['listed', 'posted']);
    expect(getOpenThread()).toBe('posted');

    forgetPostedCommentThread('posted');
    expect(idsIn(doc)).toEqual(['listed']);
  });

  test('gives way to the listed copy once a read lists it, and goes with that copy', async () => {
    listCommentThreads.mockResolvedValueOnce(listed());
    await refreshCommentThreads(doc);
    showPostedCommentThread(thread('posted'));
    const listedCopy = thread('posted', { status: 'resolved' });

    listCommentThreads.mockResolvedValue(listed(listedCopy));
    await refreshCommentThreads(doc);

    expect(getCommentsSnapshot(doc).threads).toEqual([listedCopy]);
    listCommentThreads.mockResolvedValue(listed());
    await refreshCommentThreads(doc);
    expect(idsIn(doc)).toEqual([]);
  });
});

test('a read that no longer lists the open thread closes it; a failed read, one of another document or the first one does not', async () => {
  emitOpenThread('linked');
  listCommentThreads.mockResolvedValue(listed(thread('thread-1')));
  await refreshCommentThreads(doc);
  expect(getOpenThread()).toBe('linked');
  emitOpenThread('thread-1');

  listCommentThreads.mockResolvedValue(listed());
  await refreshCommentThreads(otherDoc);
  expect(getOpenThread()).toBe('thread-1');
  listCommentThreads.mockResolvedValue(unavailable);
  await refreshCommentThreads(doc);
  expect(getOpenThread()).toBe('thread-1');

  listCommentThreads.mockResolvedValue(listed());
  await refreshCommentThreads(doc);
  expect(getOpenThread()).toBeNull();
});

describe('while the brain is being set up', () => {
  test('nothing is read until setup finishes, then each awaited list is read once', async () => {
    listCommentThreads.mockResolvedValue(listed(thread('thread-1')));
    presentPendingBrain('brain-1');

    retainCommentThreads(doc);
    await refreshCommentThreads(doc);
    await refreshCommentThreads(brain);
    expect(listCommentThreads).not.toHaveBeenCalled();
    presentPendingBrain(null);
    await settled(doc, brain);

    expect([readsOf(doc), readsOf(brain)]).toEqual([1, 1]);
    expect(idsIn(doc)).toEqual(['thread-1']);
  });

  test('a list awaited before the brain was switched is not read, and one awaited after still is', async () => {
    listCommentThreads.mockResolvedValue(listed());
    presentPendingBrain('brain-1');
    retainCommentThreads(doc);

    switchBrainScope(getBrainScope());
    await nextTurn();
    expect(listCommentThreads).not.toHaveBeenCalled();

    presentPendingBrain('brain-1');
    retainCommentThreads(otherDoc);
    presentPendingBrain(null);
    await settled(otherDoc);
    expect([readsOf(doc), readsOf(otherDoc)]).toEqual([0, 1]);
  });
});

describe('when a list is read again by itself', () => {
  function returnToTab(): void {
    window.dispatchEvent(new Event('blur'));
    Object.assign(document, { visibilityState: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.assign(document, { visibilityState: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
  }

  function liveChannel() {
    const socket = { connected: true };
    const channel = bindSystemChannel(() => socket.connected);
    onTestFinished(channel.release);
    channel.live();
    return { socket, channel };
  }

  beforeEach(() => {
    listCommentThreads.mockResolvedValue(listed());
  });

  test('a comment change reads the open document and the brain list, and no other change or document does', async () => {
    await open(doc, brain);
    await refreshCommentThreads(otherDoc);

    emitDocumentsChanged(['files', 'backlinks', 'graph']);
    expect([readsOf(doc), readsOf(brain), readsOf(otherDoc)]).toEqual([1, 1, 1]);
    emitDocumentsChanged(['comments']);

    expect([readsOf(doc), readsOf(brain), readsOf(otherDoc)]).toEqual([2, 2, 1]);
  });

  test('without a live connection, coming back to the tab reads the open list', async () => {
    await open(doc);

    returnToTab();

    expect(readsOf(doc)).toBe(2);
  });

  test('with a live connection, neither coming back to the tab nor to a document reads again, unless comments changed or the read had failed', async () => {
    liveChannel();
    retainCommentThreads(doc)();
    await open(otherDoc);
    await settled(doc);

    returnToTab();
    retainCommentThreads(doc)();
    expect([readsOf(doc), readsOf(otherDoc)]).toEqual([1, 1]);

    listCommentThreads.mockResolvedValueOnce(unavailable);
    emitDocumentsChanged(['comments']);
    expect([readsOf(doc), readsOf(otherDoc)]).toEqual([1, 2]);
    retainCommentThreads(doc);
    expect(readsOf(doc)).toBe(2);
    await settled(doc, otherDoc);
    expect(getCommentsSnapshot(otherDoc).status).toBe('error');

    returnToTab();
    expect([readsOf(doc), readsOf(otherDoc)]).toEqual([2, 3]);
  });

  test('while the connection is down nothing is read, and when it is back each open list is read once', async () => {
    const { socket, channel } = liveChannel();
    await open(doc, brain);

    socket.connected = false;
    returnToTab();
    retainCommentThreads(doc)();
    expect([readsOf(doc), readsOf(brain)]).toEqual([1, 1]);
    socket.connected = true;
    channel.live();
    emitDocumentsChanged(['files', 'comments']);
    await settled(doc, brain);
    returnToTab();

    expect([readsOf(doc), readsOf(brain)]).toEqual([2, 2]);
  });
});

describe('a change shown before the server answers', () => {
  const statusIn = (scope: CommentsScope) =>
    getCommentsSnapshot(scope).threads.map(({ status }) => status);

  test('shows in every list; one read after the answer decides for its own list, and leaving a list whose read failed ends it there', async () => {
    listCommentThreads.mockResolvedValue(listed(thread('thread-1')));
    const leaveDocument = retainCommentThreads(doc);
    await open(brain);
    await settled(doc);
    const change = showCommentThreadChange(brain, thread('thread-1'), { kind: 'resolve' });
    expect([statusIn(brain), statusIn(doc)]).toEqual([['resolved'], ['resolved']]);
    listCommentThreads.mockImplementation(async ({ documentId }) =>
      documentId === undefined ? listed(thread('thread-1')) : unavailable,
    );

    change.answered('applied');
    await settled(doc, brain);
    expect([statusIn(brain), statusIn(doc)]).toEqual([['open'], ['resolved']]);

    leaveDocument();
    retainCommentThreads(doc);
    expect(statusIn(doc)).toEqual(['open']);
  });

  test('an unconfirmed change asks for its own read and stops showing when that fails, while the card waits for one that succeeds', async () => {
    listCommentThreads.mockResolvedValue(listed(thread('thread-1')));
    await open(doc);
    const change = showCommentThreadChange(doc, thread('thread-1'), { kind: 'resolve' });
    listCommentThreads.mockResolvedValue(unavailable);
    const outcomes: string[] = [];

    change.answered('unconfirmed');
    expect(readsOf(doc)).toBe(2);
    const wait = change.listed(new AbortController().signal);
    void wait.then((outcome) => outcomes.push(outcome));
    await settled(doc);
    await refreshCommentThreads(doc);
    expect(statusIn(doc)).toEqual(['open']);
    expect(outcomes).toEqual([]);

    listCommentThreads.mockResolvedValue(listed(thread('thread-1', { status: 'resolved' })));
    await refreshCommentThreads(doc);
    await expect(wait).resolves.toBe('listed');
    expect(statusIn(doc)).toEqual(['resolved']);
  });

  test('the card that waits going away ends its wait as abandoned', async () => {
    listCommentThreads.mockResolvedValue(listed(thread('thread-1')));
    await open(doc);
    const reads = holdReads();
    const change = showCommentThreadChange(doc, thread('thread-1'), { kind: 'resolve' });
    change.answered('unconfirmed');
    const owner = new AbortController();

    const wait = change.listed(owner.signal);
    owner.abort();
    reads[0]?.resolve(listed(thread('thread-1')));

    await expect(wait).resolves.toBe('abandoned');
  });

  test('a late answer to a delete leaves the brain switched to meanwhile untouched', async () => {
    const before = { workspaceId: 'brain-a', docId: 'doc-1' };
    const after = { workspaceId: 'brain-b', docId: 'doc-1' };
    listCommentThreads.mockResolvedValue(listed(thread('thread-1')));
    await open(before);
    const change = showCommentThreadChange(before, thread('thread-1'), { kind: 'delete-thread' });

    switchBrainScope(getBrainScope());
    await open(after);
    const shown = getCommentsSnapshot(after);
    change.answered('applied');

    expect(getCommentsSnapshot(after)).toBe(shown);
    expect(idsIn(after)).toEqual(['thread-1']);
    expect(listCommentThreads).toHaveBeenCalledTimes(2);
    await expect(change.listed(new AbortController().signal)).resolves.toBe('abandoned');
  });

  test('changes to one thread settle on their own, and a refused one restores only its own', async () => {
    const all = thread('thread-1', { messages: ['kept', 'a', 'b', 'c'].map(message) });
    listCommentThreads.mockResolvedValue(listed(all));
    await open(doc);
    const bodies = () => getCommentsSnapshot(doc).threads[0]?.messages.map(({ body }) => body);
    const deleting = (messageId: string) =>
      showCommentThreadChange(doc, all, { kind: 'delete-message', messageId });
    const reads = holdReads();

    deleting('a').answered('applied');
    const unanswered = deleting('b');
    const refused = deleting('c');
    expect(bodies()).toEqual(['kept']);
    refused.failed();
    expect(bodies()).toEqual(['kept', 'c']);

    reads[0]?.resolve(listed(all));
    await settled(doc);
    expect(bodies()).toEqual(['kept', 'a', 'c']);
    unanswered.failed();
    expect(bodies()).toEqual(['kept', 'a', 'b', 'c']);
  });

  test('a delete the list confirms after an unconfirmed answer also drops the posted copy of a new thread', async () => {
    listCommentThreads.mockResolvedValue(listed());
    await open(doc);
    showPostedCommentThread(thread('posted'));
    const change = showCommentThreadChange(doc, thread('posted'), { kind: 'delete-thread' });
    expect(idsIn(doc)).toEqual([]);

    change.answered('unconfirmed');

    await expect(change.listed(new AbortController().signal)).resolves.toBe('listed');
    expect(idsIn(doc)).toEqual([]);
  });
});
