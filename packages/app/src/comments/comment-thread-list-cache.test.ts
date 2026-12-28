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
import { installWebStorageInNode } from '@/editor/stored-names.test-helper';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { endAccountSession } from '@/lib/data/end-account-session';
import { notePageAccountChanged } from '@/lib/page-account';
import { cloudAccountRef } from '@/lib/storage-scope';
import {
  type CloudPlace,
  documentThread,
  leaveCloudPlaces,
  newCloudPlace,
  openCloudPlace,
  openPlaceCacheScope,
  pageCloudServer,
} from './cached-comments.test-helper';
import { purgeSignedOutCommentDrafts } from './comment-draft-sign-out';
import {
  __testStoredThreadListEntry,
  CACHED_THREAD_LIST_MAX_AGE_MS,
  CACHED_THREAD_LIST_REMOVAL_WAIT_MS,
  CACHED_THREAD_LISTS_PER_ACCOUNT,
  CachedCommentListRemovalStalled,
  forgetCachedCommentThreadLists,
  readCachedCommentThreadList,
  writeCachedCommentThreadList,
} from './comment-thread-list-cache';
import { emitOpenThread, getOpenThread } from './thread-bus';
import type { CommentsResult } from './v1-client';
import {
  type CommentsSnapshot,
  currentCommentsScope,
  getCommentsSnapshot,
  retainCommentThreads,
  showPostedCommentThread,
} from './v1-store';

type ListAnswer = CommentsResult<readonly CommentThread[]>;

const { listCommentThreads } = vi.hoisted(() => ({
  listCommentThreads: vi.fn<typeof import('./v1-client').listCommentThreads>(),
}));

vi.mock(import('./v1-client'), async (importOriginal) => ({
  ...(await importOriginal()),
  listCommentThreads,
}));

const DATABASE = 'ok-comment-thread-lists';

const storageIsFull = () => {
  throw new DOMException('the quota is full', 'QuotaExceededError');
};

function listed(place: CloudPlace, ...threadIds: string[]): ListAnswer {
  return { ok: true, value: threadIds.map((id) => documentThread(place.docId, id)) };
}

function shownIn(place: CloudPlace): CommentsSnapshot & { readonly ids: string[] } {
  const snapshot = getCommentsSnapshot(currentCommentsScope(place.docId));
  return { ...snapshot, ids: snapshot.threads.map(({ id }) => id) };
}

function openDocument(place: CloudPlace): PromiseWithResolvers<ListAnswer> {
  openCloudPlace(place);
  const read = Promise.withResolvers<ListAnswer>();
  listCommentThreads.mockReturnValue(read.promise);
  retainCommentThreads(currentCommentsScope(place.docId));
  return read;
}

function saved(place: CloudPlace): Promise<readonly CommentThread[] | null> {
  return readCachedCommentThreadList(openPlaceCacheScope(), place.docId);
}

async function savedByAVisit(place: CloudPlace, ...threads: CommentThread[]): Promise<void> {
  openDocument(place).resolve({ ok: true, value: threads });
  await vi.waitFor(async () =>
    expect(await saved(place)).toEqual(threads.length === 0 ? null : threads),
  );
  leaveCloudPlaces();
}

async function reloadedWithSaved(...threadIds: string[]) {
  const place = newCloudPlace();
  await savedByAVisit(place, ...threadIds.map((id) => documentThread(place.docId, id)));
  const read = openDocument(place);
  await vi.waitFor(() => expect(shownIn(place).status).toBe('cached'));
  return { place, read };
}

async function savedListAnswered(place: CloudPlace): Promise<void> {
  await saved(place);
  await new Promise((resolve) => setImmediate(resolve));
}

function settledRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function rewriteSavedLists(
  rewrite: (stored: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
  const name = (await indexedDB.databases()).find((stored) =>
    stored.name?.includes(DATABASE),
  )?.name;
  const db = await settledRequest(indexedDB.open(name ?? expect.unreachable('no list was saved')));
  try {
    const lists = db.transaction('lists', 'readwrite').objectStore('lists');
    const keys = await settledRequest(lists.getAllKeys());
    expect(keys).toHaveLength(1);
    for (const key of keys)
      await settledRequest(lists.put(rewrite(await settledRequest(lists.get(key))), key));
  } finally {
    db.close();
  }
}

beforeAll(() => {
  const location = { origin: 'https://cloud.example.test', pathname: '/', protocol: 'https:' };
  vi.stubGlobal('location', location);
  const history = { state: null, pushState: () => {}, replaceState: () => {} };
  vi.stubGlobal('window', Object.assign(new EventTarget(), { location, history }));
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
});

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  installWebStorageInNode();
  installClients(createWebClients({ cloudServer: pageCloudServer(), onSignedIn: () => {} }));
});

afterEach(() => {
  leaveCloudPlaces();
  vi.restoreAllMocks();
  vi.useRealTimers();
  listCommentThreads.mockReset();
});

describe('a list saved on this device', () => {
  test('shows at once after a reload, with what is posted meanwhile, until the first read replaces it', async () => {
    const place = newCloudPlace();
    const kept = documentThread(place.docId, 'kept', 'Is this still true?');
    await savedByAVisit(place, kept, documentThread(place.docId, 'deleted-elsewhere'));

    const read = openDocument(place);
    await vi.waitFor(() => expect(shownIn(place).ids).toEqual(['kept', 'deleted-elsewhere']));
    expect(shownIn(place)).toMatchObject({ status: 'cached', refreshing: true });
    expect(shownIn(place).threads[0]).toEqual(kept);
    showPostedCommentThread(documentThread(place.docId, 'just-posted'));
    expect(shownIn(place).ids).toEqual(['kept', 'deleted-elsewhere', 'just-posted']);

    read.resolve(listed(place, 'kept', 'added-elsewhere'));
    await vi.waitFor(() =>
      expect(shownIn(place)).toMatchObject({ status: 'ready', refreshing: false }),
    );
    expect(shownIn(place).ids).toEqual(['kept', 'added-elsewhere', 'just-posted']);
  });

  test('shows beside the first page when it is read later, and the read closes an open thread it no longer lists', async () => {
    const place = newCloudPlace();
    await savedByAVisit(place, documentThread(place.docId, 'saved'));

    const read = openDocument(place);
    listCommentThreads.mock.lastCall?.[1]?.onPage?.([documentThread(place.docId, 'paged')]);
    emitOpenThread('paged');
    expect(shownIn(place).ids).toEqual(['paged']);
    await vi.waitFor(() => expect(shownIn(place).ids).toEqual(['paged', 'saved']));
    expect(shownIn(place).status).toBe('cached');

    read.resolve(listed(place, 'saved'));
    await vi.waitFor(() => expect(shownIn(place).status).toBe('ready'));
    expect(shownIn(place).ids).toEqual(['saved']);
    expect(getOpenThread()).toBeNull();
  });

  test('never replaces the answer of a first read that was faster', async () => {
    const place = newCloudPlace();
    await savedByAVisit(place, documentThread(place.docId, 'saved'));

    openDocument(place).resolve(listed(place, 'from-the-server'));
    await savedListAnswered(place);

    expect(shownIn(place)).toMatchObject({ status: 'ready', ids: ['from-the-server'] });
  });

  test('gives way to the failure of the first read', async () => {
    const { place, read } = await reloadedWithSaved('saved');

    read.resolve({ ok: false, reason: 'unreachable', status: null, source: 'transport' });
    await vi.waitFor(() => expect(shownIn(place).status).toBe('error'));

    expect(shownIn(place).ids).toEqual([]);
    expect(await saved(place)).toHaveLength(1);
  });

  test('is removed when the first read is refused as forbidden', async () => {
    const { place, read } = await reloadedWithSaved('from-a-brain-no-longer-readable');

    read.resolve({ ok: false, reason: 'forbidden', status: 403, source: 'api' });
    await vi.waitFor(() => expect(shownIn(place).status).toBe('error'));

    expect(shownIn(place).ids).toEqual([]);
    await vi.waitFor(async () => expect(await saved(place)).toBeNull());
  });

  test('is gone once the document has no comments left', async () => {
    const place = newCloudPlace();
    await savedByAVisit(place, documentThread(place.docId, 'deleted-later'));
    await savedByAVisit(place);

    openCloudPlace(place);
    expect(await saved(place)).toBeNull();
  });

  test('is kept in the shape an earlier app build reads', async () => {
    const place = newCloudPlace();
    await savedByAVisit(place, documentThread(place.docId, 'thread-1', 'Hello'));
    openCloudPlace(place);

    const thread = {
      threadId: 'thread-1',
      messages: [{ messageId: 'thread-1-first', body: 'Hello' }],
    };
    const stored = await __testStoredThreadListEntry(openPlaceCacheScope(), place.docId);
    expect(stored).toMatchObject({ threads: [thread] });
    expect(JSON.stringify(stored)).not.toContain('"id":"thread-1');
  });

  test('that an earlier build saved with a lost passage and no reason still loads', async () => {
    const place = newCloudPlace();
    const thread: CommentThread = {
      ...documentThread(place.docId, 'thread-1', 'Hello'),
      passage: { kind: 'lost', reason: null },
    };
    await savedByAVisit(place, thread);
    await rewriteSavedLists((stored) => ({
      ...stored,
      threads: [stored.threads]
        .flat()
        .map((each) => ({ ...Object(each), passage: { kind: 'lost' } })),
    }));

    openCloudPlace(place);
    expect(await saved(place)).toEqual([thread]);
  });

  test.each<[string, (stored: Record<string, unknown>) => Record<string, unknown>]>([
    ['from the previous comment format', (stored) => ({ ...stored, version: 3 })],
    [
      'with a thread this build cannot read',
      (stored) => ({
        ...stored,
        threads: [{ threadId: 'thread-1', target: { kind: 'document' } }],
      }),
    ],
  ])('%s is dropped and never shown', async (_name, rewrite) => {
    const place = newCloudPlace();
    await savedByAVisit(place, documentThread(place.docId, 'thread-1'));
    await rewriteSavedLists(rewrite);

    openDocument(place);
    await savedListAnswered(place);

    expect(shownIn(place)).toMatchObject({ status: 'loading', ids: [] });
    expect(await __testStoredThreadListEntry(openPlaceCacheScope(), place.docId)).toBeUndefined();
  });

  test('is dropped when the document gets a comment on something this build does not know', async () => {
    const place = newCloudPlace();
    await savedByAVisit(place, documentThread(place.docId, 'thread-1'));
    openCloudPlace(place);
    const scope = openPlaceCacheScope();

    await writeCachedCommentThreadList(scope, place.docId, [
      {
        ...documentThread(place.docId, 'thread-1'),
        target: { kind: 'unknown', raw: { kind: 'image' } },
      },
    ]);

    expect(await __testStoredThreadListEntry(scope, place.docId)).toBeUndefined();
  });
});

describe('who sees a list saved on this device', () => {
  test.each([
    [
      'another account on the same brain',
      (place: CloudPlace) => ({ ...place, accountId: `${place.accountId}2` }),
    ],
    [
      'the same account in another brain',
      (place: CloudPlace) => ({ ...place, brainId: crypto.randomUUID() }),
    ],
  ])('not %s', async (_name, elsewhere) => {
    const place = newCloudPlace();
    await savedByAVisit(place, documentThread(place.docId, 'private-to-the-first-place'));
    const other = elsewhere(place);

    openDocument(other);
    await savedListAnswered(other);

    expect(shownIn(other)).toMatchObject({ status: 'loading', ids: [] });
  });

  test.each([
    [
      'signing out or switching accounts',
      (place: CloudPlace) => purgeSignedOutCommentDrafts(place.accountId),
    ],
    ['the account session ending', () => endAccountSession()],
  ])('nobody after %s', async (_name, leave) => {
    const place = newCloudPlace();
    await savedByAVisit(place, documentThread(place.docId, 'saved'));
    openCloudPlace(place);
    const scope = openPlaceCacheScope();

    await leave(place);

    expect(await __testStoredThreadListEntry(scope, place.docId)).toBeUndefined();
  });

  test('nobody after a session that ended with no account known', async () => {
    const place = newCloudPlace();
    await savedByAVisit(place, documentThread(place.docId, 'left-with-no-account-signed-in'));
    openCloudPlace(place);
    const scope = openPlaceCacheScope();
    leaveCloudPlaces();

    await endAccountSession();

    expect(await __testStoredThreadListEntry(scope, place.docId)).toBeUndefined();
  });

  test('nobody after signing out on a device that refuses the note to finish later', async () => {
    const place = newCloudPlace();
    await savedByAVisit(place, documentThread(place.docId, 'saved'));
    openCloudPlace(place);
    const scope = openPlaceCacheScope();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(localStorage, 'setItem').mockImplementation(storageIsFull);

    await purgeSignedOutCommentDrafts(place.accountId);

    expect(warn).toHaveBeenCalledWith(
      '[comments] cached comment list removal is not armed to finish later',
      { reason: 'storage-refused' },
    );
    expect(await __testStoredThreadListEntry(scope, place.docId)).toBeUndefined();
  });

  test.each([
    ['before', 'a', 'b'],
    ['after', 'b', 'a'],
  ])(
    'nobody once another account opens one, for a list left by an account whose key sorts %s',
    async (_order, leftTail, openingTail) => {
      const place = newCloudPlace();
      const left = { ...place, accountId: `${place.accountId}${leftTail}` };
      await savedByAVisit(left, documentThread(left.docId, 'left-by-a-signed-out-account'));
      openCloudPlace(left);
      const scope = openPlaceCacheScope();

      openCloudPlace({ ...place, accountId: `${place.accountId}${openingTail}` });
      await readCachedCommentThreadList(openPlaceCacheScope(), 'any-document');

      expect(await __testStoredThreadListEntry(scope, left.docId)).toBeUndefined();
    },
  );
});

describe('a removal that something gets in the way of', () => {
  test('cut off during sign-out, finishes on the next open, and nothing is restored before it does', async () => {
    const place = newCloudPlace();
    await savedByAVisit(place, documentThread(place.docId, 'from-before-sign-out'));
    openCloudPlace(place);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const openDatabase = indexedDB.open.bind(indexedDB);
    const cutOff = vi.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
      if (name.includes(DATABASE)) throw new DOMException('the page navigated away', 'AbortError');
      return openDatabase(name, version);
    });
    await purgeSignedOutCommentDrafts(place.accountId);
    cutOff.mockRestore();
    expect(warn).toHaveBeenCalledWith(
      '[account-menu] cached comment list cleanup failed',
      expect.any(DOMException),
    );

    openDocument(place);
    await savedListAnswered(place);
    expect(shownIn(place)).toMatchObject({ status: 'loading', ids: [] });
    const scope = openPlaceCacheScope();
    expect(await __testStoredThreadListEntry(scope, place.docId)).toBeUndefined();
    await writeCachedCommentThreadList(scope, place.docId, [
      documentThread(place.docId, 'after-signing-in-again'),
    ]);
    expect(await saved(place)).toHaveLength(1);
  });

  test('that never finishes, holds sign-out for one wait, however many steps ask for it', async () => {
    const place = newCloudPlace();
    openCloudPlace(place);
    const openDatabase = indexedDB.open.bind(indexedDB);
    vi.spyOn(indexedDB, 'open').mockImplementation((name, version) =>
      name.includes(DATABASE) ? ({} as IDBOpenDBRequest) : openDatabase(name, version),
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const outcomes: unknown[] = [];
    const askToRemove = () =>
      void forgetCachedCommentThreadLists(cloudAccountRef(place.accountId)).then(
        () => outcomes.push('removed'),
        (error: unknown) => outcomes.push(error),
      );

    askToRemove();
    await vi.advanceTimersByTimeAsync(CACHED_THREAD_LIST_REMOVAL_WAIT_MS);
    expect(outcomes).toEqual([expect.any(CachedCommentListRemovalStalled)]);
    askToRemove();
    await vi.advanceTimersByTimeAsync(0);

    expect(outcomes).toEqual([
      expect.any(CachedCommentListRemovalStalled),
      expect.any(CachedCommentListRemovalStalled),
    ]);
  });

  test('while the list is being restored, keeps it from showing', async () => {
    const place = newCloudPlace();
    await savedByAVisit(place, documentThread(place.docId, 'removed-during-the-restore'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(localStorage, 'setItem').mockImplementation(storageIsFull);

    openDocument(place);
    const removal = purgeSignedOutCommentDrafts(place.accountId);
    await savedListAnswered(place);
    await removal;

    expect(shownIn(place)).toMatchObject({ status: 'loading', ids: [] });
  });
});

function nextMessage(channel: BroadcastChannel): Promise<unknown> {
  return new Promise((resolve) => {
    channel.onmessage = (event: MessageEvent<unknown>) => resolve(event.data);
  });
}

function tab(): BroadcastChannel {
  const channel = new BroadcastChannel(DATABASE);
  onTestFinished(() => channel.close());
  return channel;
}

async function announceFromAnotherTab(message: unknown): Promise<void> {
  const delivered = nextMessage(tab());
  tab().postMessage(message);
  await delivered;
}

test.each<[string, (place: CloudPlace) => unknown]>([
  ['its account signed out of this page', (place) => purgeSignedOutCommentDrafts(place.accountId)],
  ['this page noticed another account', () => notePageAccountChanged()],
  [
    'its account signed out in another tab',
    (place) =>
      announceFromAnotherTab({
        kind: 'forgotten',
        server: openPlaceCacheScope().backendId,
        accountId: place.accountId,
      }),
  ],
  [
    'every account signed out in another tab',
    () => announceFromAnotherTab({ kind: 'forgotten-every' }),
  ],
])('a read that answers after %s is not saved', async (_name, leave) => {
  const place = newCloudPlace();
  const read = openDocument(place);
  const scope = openPlaceCacheScope();

  await leave(place);
  read.resolve(listed(place, 'answered-after-sign-out'));
  await vi.waitFor(() => expect(shownIn(place).status).toBe('ready'));

  expect(await readCachedCommentThreadList(scope, place.docId)).toBeNull();
  expect(await __testStoredThreadListEntry(scope, place.docId)).toBeUndefined();
});

test('a tab that has removed nothing itself hears its account sign out in another, and saves no list read before that', async () => {
  const place = newCloudPlace();
  openCloudPlace(place);
  const scope = openPlaceCacheScope();
  vi.resetModules();
  const [clients, webClients, places, store] = await Promise.all([
    import('@/lib/data/clients/installed-clients'),
    import('@/lib/data/clients/web-clients'),
    import('./cached-comments.test-helper'),
    import('./v1-store'),
  ]);
  clients.installClients(
    webClients.createWebClients({ cloudServer: pageCloudServer(), onSignedIn: () => {} }),
  );
  places.openCloudPlace(place);
  onTestFinished(places.leaveCloudPlaces);
  const open = (docId: string) => {
    const read = Promise.withResolvers<ListAnswer>();
    listCommentThreads.mockReturnValueOnce(read.promise);
    store.retainCommentThreads(store.currentCommentsScope(docId));
    return (threadId: string) =>
      read.resolve({ ok: true, value: [documentThread(docId, threadId)] });
  };

  const answer = open(place.docId);
  await announceFromAnotherTab({
    kind: 'forgotten',
    server: scope.backendId,
    accountId: place.accountId,
  });
  answer('read-before-the-sign-out');
  open('opened-later')('read-after-it');

  await vi.waitFor(async () =>
    expect(await __testStoredThreadListEntry(scope, 'opened-later')).toBeDefined(),
  );
  expect(await __testStoredThreadListEntry(scope, place.docId)).toBeUndefined();
});

test('an account session that ends in this tab tells the other tabs', async () => {
  const place = newCloudPlace();
  openCloudPlace(place);
  const { backendId } = openPlaceCacheScope();
  const announced = nextMessage(tab());

  await endAccountSession();

  expect(await announced).toEqual({
    kind: 'forgotten',
    server: backendId,
    accountId: place.accountId,
  });
});

describe('the lists kept on this device', () => {
  const START = 1_800_000_000_000;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: START });
  });

  test('are kept for a bounded age and removed past it, whichever list is read next', async () => {
    const place = newCloudPlace();
    openCloudPlace(place);
    const scope = openPlaceCacheScope();
    const threads = [documentThread(place.docId, 'aging')];
    await writeCachedCommentThreadList(scope, 'read-again', threads);
    await writeCachedCommentThreadList(scope, 'left-behind', threads);

    vi.setSystemTime(START + CACHED_THREAD_LIST_MAX_AGE_MS);
    expect(await readCachedCommentThreadList(scope, 'read-again')).toEqual(threads);
    expect(await __testStoredThreadListEntry(scope, 'left-behind')).toBeDefined();
    vi.setSystemTime(START + CACHED_THREAD_LIST_MAX_AGE_MS + 1);
    expect(await readCachedCommentThreadList(scope, 'read-again')).toBeNull();

    expect(await __testStoredThreadListEntry(scope, 'left-behind')).toBeUndefined();
  });

  test('are bounded in number per account, dropping the least recently saved', async () => {
    const place = newCloudPlace();
    openCloudPlace(place);
    const scope = openPlaceCacheScope();
    for (let index = 0; index <= CACHED_THREAD_LISTS_PER_ACCOUNT; index += 1) {
      vi.setSystemTime(START + index);
      await writeCachedCommentThreadList(scope, `doc-${index}`, [
        documentThread(place.docId, `thread-${index}`),
      ]);
    }

    expect(await readCachedCommentThreadList(scope, 'doc-0')).toBeNull();
    expect(await readCachedCommentThreadList(scope, 'doc-1')).toHaveLength(1);
    expect(
      await readCachedCommentThreadList(scope, `doc-${CACHED_THREAD_LISTS_PER_ACCOUNT}`),
    ).toHaveLength(1);
  });
});
