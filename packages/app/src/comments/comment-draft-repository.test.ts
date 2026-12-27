import type { CommentOperation } from '@inkeep/openknowledge-core/comments-api';
import { type BrainKey, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { installWebStorageInNode } from '@/editor/stored-names.test-helper';
import { switchBrainScope } from '@/lib/brain-scope';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import {
  bindCommentAwaitingDocument,
  type CommentDraftInput,
  type CommentDraftScope,
  type CommentDraftSession,
  clearCommentAnchorCleanup,
  clearCommentDraft,
  enqueueCommentOperation,
  listCommentAnchorCleanups,
  listCommentDrafts,
  listCommentOutbox,
  listCommentOutboxEntries,
  listCommentsAwaitingDocument,
  listUnsentCommentPages,
  loadCommentDraft,
  loadCommentDraftState,
  openCommentDraftSession,
  purgeCommentDraftsForAccount,
  queueCommentAwaitingDocument,
  removeUnreadableCommentOutbox,
  restoreCommentOutbox,
  saveCommentAnchorCleanup,
  saveCommentDraft,
  scopeKey,
  setAsideUnreadableCommentDraft,
  subscribeCommentDraftChanges,
  updateCommentOutbox,
} from './comment-draft-repository';
import { purgeSignedOutCommentDrafts } from './comment-draft-sign-out';
import { leaveUnderBranch } from './comment-outbox.test-helper';
import {
  rewriteStoredDraft,
  storedDraftsForAccount,
  storeUnreadableDraft,
} from './stored-comment-draft.test-helper';

const SERVER =
  parseCloudServer('https://app.openknowledge.com') ?? expect.unreachable('the server parses');
const LOCAL_BRAIN = 'local/3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const ALEX = 'usr_7km2xp9qa4ls';

function scopeOf(principalId = 'usr_1', backendId: string = SERVER): CommentDraftScope {
  return { backendId, brainKey: 'brain' as BrainKey, principalId };
}

function draft(
  body = 'Hello',
  mentions: CommentDraftInput['value']['mentions'] = [],
): CommentDraftInput {
  return {
    id: crypto.randomUUID(),
    kind: 'reply',
    docId: 'doc-id',
    threadId: 'thread',
    value: { body, mentions },
  };
}

function replyTo(input: CommentDraftInput, body = input.value.body): CommentOperation {
  return {
    kind: 'reply',
    operationId: input.id,
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    payload: { body },
  };
}

async function queueReply(
  session: CommentDraftSession,
  input: CommentDraftInput,
  body?: string,
): Promise<void> {
  const { record } = await saveCommentDraft(session, input, null);
  await enqueueCommentOperation(session, input.id, record.revision, replyTo(input, body));
}

function settled<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function patchQueuedRecord(
  session: CommentDraftSession,
  operationId: string,
  patch: (record: Record<string, unknown> & { operation: Record<string, unknown> }) => object,
): Promise<void> {
  const db = await settled(indexedDB.open('ok-comment-drafts', 2));
  try {
    const store = db.transaction('outbox', 'readwrite').objectStore('outbox');
    const key = JSON.stringify([scopeKey(session.scope), operationId]);
    const record = await settled(store.get(key));
    await settled(store.put({ ...record, ...patch(record) }, key));
  } finally {
    db.close();
  }
}

function queuedPayload(payload: unknown) {
  return (record: { operation: Record<string, unknown> }) => ({
    operation: { ...record.operation, payload },
  });
}

async function storedVersion(session: CommentDraftSession, operationId: string): Promise<unknown> {
  let version: unknown;
  await patchQueuedRecord(session, operationId, (record) => {
    version = record.schemaVersion;
    return {};
  });
  return version;
}

async function bodies(scope: CommentDraftScope): Promise<string[]> {
  const drafts = await listCommentDrafts(await openCommentDraftSession(scope));
  return drafts.map(({ value }) => value.body);
}

beforeEach(() => {
  installWebStorageInNode();
});

afterEach(() => {
  switchBrainScope({ brainPath: null });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('an unsent comment', () => {
  test('and its place in the queue survive a reload with everything it mentions', async () => {
    const session = await openCommentDraftSession(scopeOf());
    const input = draft('Read Plan, @Alex', [
      { kind: 'file', target: 'notes/plan.mdx', alias: 'Plan', anchor: 'next', start: 5, end: 9 },
      { userId: ALEX, start: 11, end: 16 },
    ]);
    const body = `Read [Plan](/notes/plan.mdx#next), <@${ALEX}>`;
    const saved = await saveCommentDraft(session, input, null);

    const reopened = await openCommentDraftSession(scopeOf());
    expect(await loadCommentDraft(reopened, input.id)).toEqual(saved.record);
    expect(await listCommentDrafts(reopened)).toEqual([saved.record]);
    expect(saved.record.value).toEqual(input.value);
    await enqueueCommentOperation(reopened, input.id, saved.record.revision, replyTo(input, body));
    await updateCommentOutbox(reopened, input.id, (record) => ({
      ...record,
      attempts: 1,
      status: 'unknown',
    }));

    const again = await openCommentDraftSession(scopeOf());
    expect(await loadCommentDraft(again, input.id)).toBeNull();
    expect(await listCommentOutbox(again)).toEqual([
      expect.objectContaining({
        attempts: 1,
        status: 'unknown',
        displayDraft: input.value,
        operation: expect.objectContaining({ operationId: input.id, payload: { body } }),
      }),
    ]);
  });

  test('is looked up once, however many others wait in its brain', async () => {
    const session = await openCommentDraftSession(scopeOf());
    const input = draft();
    for (const waiting of [draft('First'), input, draft('Last')])
      await queueReply(session, waiting);
    const lookUp = vi.spyOn(IDBObjectStore.prototype, 'get');

    const found = await updateCommentOutbox(session, input.id, () => undefined);

    expect(found?.operation.operationId).toBe(input.id);
    const key = JSON.stringify([scopeKey(session.scope), input.id]);
    expect(lookUp.mock.calls.filter(([asked]) => asked === key)).toHaveLength(1);
  });

  test('is queued only as it was last saved, and otherwise stays a draft', async () => {
    const session = await openCommentDraftSession(scopeOf());
    const input = draft();
    const { record } = await saveCommentDraft(session, input, null);
    const invalidated = { code: 'invalidated' };

    await expect(
      enqueueCommentOperation(session, input.id, 99, replyTo(input)),
    ).rejects.toMatchObject(invalidated);
    await expect(
      enqueueCommentOperation(session, input.id, record.revision, replyTo(input, 'other words')),
    ).rejects.toMatchObject(invalidated);

    expect(await listCommentOutbox(session)).toEqual([]);
    expect((await loadCommentDraft(session, input.id))?.value.body).toBe('Hello');
  });

  test('that this build could not read back is refused, and the one saved before it stays', async () => {
    const session = await openCommentDraftSession(scopeOf());
    const input = draft();
    const { record } = await saveCommentDraft(session, input, null);
    const mentions = [{ kind: 'file' as const, target: '', start: 0, end: 5 }];

    await expect(
      saveCommentDraft(session, { ...input, value: { body: 'Later', mentions } }, record.revision),
    ).rejects.toMatchObject({ code: 'schema' });

    expect((await loadCommentDraft(session, input.id))?.value.body).toBe('Hello');
  });

  test('written in two tabs at once is kept twice', async () => {
    const first = await openCommentDraftSession(scopeOf());
    const second = await openCommentDraftSession(scopeOf());
    const input = draft();
    const { record } = await saveCommentDraft(first, input, null);

    const results = await Promise.all([
      saveCommentDraft(
        first,
        { ...input, value: { body: 'tab one', mentions: [] } },
        record.revision,
      ),
      saveCommentDraft(
        second,
        { ...input, value: { body: 'tab two', mentions: [] } },
        record.revision,
      ),
    ]);

    expect(results.map(({ status }) => status).sort()).toEqual(['conflict', 'saved']);
    expect((await bodies(scopeOf())).sort()).toEqual(['tab one', 'tab two']);
  });

  test('is not removed with an older version of itself, and once removed only a composer that read that can write there again', async () => {
    const session = await openCommentDraftSession(scopeOf());
    const input = draft();
    const original = await saveCommentDraft(session, input, null);
    const newer = await saveCommentDraft(
      session,
      { ...input, value: { body: 'new typing', mentions: [] } },
      original.record.revision,
    );

    expect(await clearCommentDraft(session, input.id, original.record.revision)).toBe(false);
    expect((await loadCommentDraft(session, input.id))?.value.body).toBe('new typing');
    expect(await clearCommentDraft(session, input.id, newer.record.revision)).toBe(true);
    await expect(saveCommentDraft(session, input, newer.record.revision)).rejects.toMatchObject({
      code: 'invalidated',
    });
    expect(await loadCommentDraft(session, input.id)).toBeNull();

    const { revision } = await loadCommentDraftState(session, input.id);
    expect(await saveCommentDraft(session, input, revision)).toMatchObject({ status: 'saved' });
    expect(await bodies(scopeOf())).toEqual(['Hello']);
  });

  test('belongs to its server, account and brain', async () => {
    const input = draft();
    await saveCommentDraft(await openCommentDraftSession(scopeOf()), input, null);

    for (const other of [
      scopeOf('usr_1', LOCAL_BRAIN),
      scopeOf('usr_12'),
      { ...scopeOf(), brainKey: 'brai' as BrainKey },
      { ...scopeOf(), brainKey: 'brain2' as BrainKey },
    ]) {
      const session = await openCommentDraftSession(other, input.id);
      expect(await loadCommentDraft(session, input.id)).toBeNull();
      expect(await listCommentDrafts(session)).toEqual([]);
    }
  });

  test('tells its listeners once it is stored or removed, and at once when its account signs out', async () => {
    const session = await openCommentDraftSession(scopeOf());
    const heard: string[] = [];
    onTestFinished(subscribeCommentDraftChanges(({ kind }) => heard.push(kind)));
    const input = draft();

    const { record } = await saveCommentDraft(session, input, null);
    expect(heard).toEqual(['changed']);
    await clearCommentDraft(session, input.id, record.revision);
    const purge = purgeCommentDraftsForAccount({ server: SERVER, accountId: 'usr_1' });
    expect(heard).toEqual(['changed', 'changed', 'purged']);
    await purge;
    expect(heard.at(-1)).toBe('purged');
  });
});

describe('a draft this build cannot read', () => {
  const unreadable = [
    { kind: 'file', target: 'notes/spec', extension: '.bogus', start: 4, end: 8 },
  ];

  test('is reported, neither overwritten, cleared nor sent, and hides no other draft', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const session = await openCommentDraftSession(scopeOf());
    const input = draft('See spec');
    await saveCommentDraft(session, input, null);
    await rewriteStoredDraft(session, input.id, (record) => {
      record.value.mentions = unreadable;
    });
    const healthy = await saveCommentDraft(session, draft('Still readable'), null);
    const failure = { code: 'schema' };

    await expect(loadCommentDraft(session, input.id)).rejects.toMatchObject(failure);
    await expect(saveCommentDraft(session, input, null)).rejects.toMatchObject(failure);
    await expect(clearCommentDraft(session, input.id, 1)).rejects.toMatchObject(failure);
    await expect(
      enqueueCommentOperation(session, input.id, 1, replyTo(input)),
    ).rejects.toMatchObject(failure);
    expect(await listCommentDrafts(session)).toEqual([healthy.record]);
  });

  test('is set aside with its bytes kept, which makes room for a new draft and never touches one it can read', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const session = await openCommentDraftSession(scopeOf());
    const input = { ...draft('Private text'), id: JSON.stringify(['text', 'private selection']) };
    await saveCommentDraft(session, input, null);
    await rewriteStoredDraft(session, input.id, (record) => {
      record.value.mentions = [{ kind: 'future', secret: 'private path' }];
    });
    const [original] = await storedDraftsForAccount(session.scope);

    expect(await listCommentDrafts(session)).toEqual([]);
    expect(await listCommentDrafts(session)).toEqual([]);
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      '[comments] saved draft this build cannot read',
      {
        draftDigest: expect.stringMatching(/^[0-9a-f]{8}$/),
        fields: expect.arrayContaining([expect.stringContaining('record.value.mentions')]),
      },
    );
    switchBrainScope({ brainPath: null });
    await listCommentDrafts(session);
    expect(warning).toHaveBeenCalledTimes(2);

    const revision = await setAsideUnreadableCommentDraft(session, input.id);
    expect(await loadCommentDraftState(session, input.id)).toEqual({ record: null, revision });
    const saved = await saveCommentDraft(
      session,
      { ...input, value: { body: 'New draft', mentions: [] } },
      revision,
    );
    expect(saved.status).toBe('saved');
    await expect(setAsideUnreadableCommentDraft(session, input.id)).resolves.toBeNull();
    expect(await loadCommentDraft(session, input.id)).toEqual(saved.record);
    expect(await storedDraftsForAccount(session.scope)).toContainEqual(
      expect.objectContaining({ setAside: original }),
    );
  });
});

describe('signing an account out of this device', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubGlobal('window', { location: { origin: SERVER } });
    installClients(createWebClients({ cloudServer: SERVER, onSignedIn: () => {} }));
  });

  afterEach(() => void vi.useRealTimers());

  test('removes its drafts in every brain, one set aside included, stops writers that were open, and keeps those of other accounts and local brains', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const elsewhere = { ...scopeOf(), brainKey: 'elsewhere' as BrainKey };
    const others = [scopeOf('usr_12'), scopeOf('usr_1', LOCAL_BRAIN)];
    const input = draft('kept?');
    const session = await openCommentDraftSession(scopeOf());
    for (const scope of [scopeOf(), elsewhere, ...others])
      await saveCommentDraft(await openCommentDraftSession(scope), input, null);
    const setAside = draft();
    await saveCommentDraft(session, setAside, null);
    await rewriteStoredDraft(session, setAside.id, (record) => {
      record.value.mentions = [{ kind: 'future' }];
    });
    await setAsideUnreadableCommentDraft(session, setAside.id);
    expect(await storedDraftsForAccount(scopeOf())).toHaveLength(4);

    await purgeSignedOutCommentDrafts('usr_1');

    expect(await storedDraftsForAccount(scopeOf())).toEqual([]);
    await expect(saveCommentDraft(session, input, 1)).rejects.toMatchObject({
      code: 'invalidated',
    });
    expect(await bodies(scopeOf())).toEqual([]);
    for (const other of others) expect(await bodies(other)).toEqual(['kept?']);
  });

  test('drops what was never sent, keeps what may have been posted, and leaves what this build cannot read to be removed by hand', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const session = await openCommentDraftSession(scopeOf());
    const [unsent, attempted, unreadable] = [draft('unsent'), draft('attempted'), draft('later')];
    const posted = { ...draft('posted'), docId: 'posted-on' };
    for (const input of [unsent, attempted, unreadable, posted]) await queueReply(session, input);
    await updateCommentOutbox(session, posted.id, (record) => ({
      ...record,
      status: 'confirmed',
      lastStatus: 200,
    }));
    await updateCommentOutbox(session, attempted.id, (record) => ({
      ...record,
      attempts: 1,
      status: 'unknown',
    }));
    await patchQueuedRecord(session, unreadable.id, queuedPayload({ body: 42 }));
    await queueCommentAwaitingDocument(session, waitingComment('written while connecting'));
    const other = await openCommentDraftSession(scopeOf('usr_12'));
    await queueCommentAwaitingDocument(other, waitingComment('of another account'));
    await saveCommentDraft(session, { ...draft('unfinished'), docId: 'drafted' }, null);
    await saveCommentDraft(session, draft(' \n'), null);
    const setAside = draft('set aside');
    await storeUnreadableDraft(session, setAside);
    await setAsideUnreadableCommentDraft(session, setAside.id);
    await storeUnreadableDraft(session, draft('left as it is'));
    const account = { server: SERVER, accountId: 'usr_1' };
    expect(await listUnsentCommentPages(account)).toHaveLength(5);
    expect(await listUnsentCommentPages(account)).toEqual(
      expect.arrayContaining([
        { docId: 'drafted' },
        { docId: unsent.docId },
        { documentPath: 'notes' },
      ]),
    );
    expect(
      (await listUnsentCommentPages(account)).filter((page) => 'docId' in page && !page.docId),
    ).toHaveLength(2);

    await purgeSignedOutCommentDrafts('usr_1');

    expect(await listUnsentCommentPages(account)).toEqual([]);

    const recovered = await openCommentDraftSession(scopeOf());
    const listed = await listCommentOutboxEntries(recovered);
    expect(listed.records.map(({ operation }) => operation.operationId)).toEqual([attempted.id]);
    expect(listed.unreadable).toEqual([{ key: expect.any(String), docId: 'doc-id' }]);
    expect(await listCommentsAwaitingDocument(recovered)).toEqual([]);
    expect(await listCommentsAwaitingDocument(other)).toHaveLength(1);

    const readableKey = JSON.stringify([scopeKey(recovered.scope), attempted.id]);
    expect(await removeUnreadableCommentOutbox(recovered, readableKey)).toBe(false);
    for (const { key } of listed.unreadable)
      expect(await removeUnreadableCommentOutbox(recovered, key)).toBe(true);
    expect(await listCommentOutboxEntries(recovered)).toEqual({
      records: listed.records,
      unreadable: [],
    });
  });

  test('cut off by a closed page, finishes at the next session of that account and touches nobody else’s', async () => {
    const others = [scopeOf('usr_12'), scopeOf('usr_1', LOCAL_BRAIN)];
    for (const scope of [scopeOf(), ...others])
      await saveCommentDraft(await openCommentDraftSession(scope), draft('kept?'), null);
    const purge = purgeSignedOutCommentDrafts('usr_1');
    const left = Object.fromEntries(
      Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index) ?? '').map(
        (key) => [key, localStorage.getItem(key) ?? ''],
      ),
    );
    await purge;
    expect(localStorage.length).toBe(0);
    await saveCommentDraft(await openCommentDraftSession(scopeOf()), draft('kept?'), null);
    for (const [key, value] of Object.entries(left)) localStorage.setItem(key, value);

    for (const other of others) expect(await bodies(other)).toEqual(['kept?']);
    expect(await bodies(scopeOf())).toEqual([]);
    expect(await bodies(scopeOf())).toEqual([]);
  });
});

function waitingComment(body: string, mentions: CommentDraftInput['value']['mentions'] = []) {
  return {
    documentPath: 'notes',
    draftId: crypto.randomUUID(),
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    displayDraft: { body, mentions, visibility: 'private' as const },
  };
}

describe('a comment waiting for its page to connect', () => {
  test('is neither a queued nor an unreadable record, and is queued with its mention once the page connects', async () => {
    const warning = vi.spyOn(console, 'warn');
    const session = await openCommentDraftSession(scopeOf());
    const waiting = waitingComment('Codex tighten this', [
      { kind: 'agent', agentId: 'codex-acp', start: 0, end: 5 },
    ]);
    await queueCommentAwaitingDocument(session, waiting);
    expect(await listCommentsAwaitingDocument(session)).toMatchObject([waiting]);
    expect(await listCommentOutbox(session)).toEqual([]);
    expect(await listCommentOutboxEntries(session)).toEqual({ records: [], unreadable: [] });
    expect(warning).not.toHaveBeenCalled();
    const page = {
      documentPath: 'notes',
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
      target: { kind: 'document' as const },
      anchor: undefined,
      writesMark: false,
    };

    expect(
      await bindCommentAwaitingDocument(session, waiting.operationId, {
        ...page,
        documentPath: 'another page',
      }),
    ).toEqual({ kind: 'not-waiting' });
    await bindCommentAwaitingDocument(session, waiting.operationId, page);

    expect(await listCommentsAwaitingDocument(session)).toEqual([]);
    expect((await listCommentOutbox(session)).map(({ operation }) => operation)).toEqual([
      {
        kind: 'create',
        operationId: waiting.operationId,
        clientCreatedAt: waiting.clientCreatedAt,
        payload: {
          documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
          target: { kind: 'document' },
          visibility: 'private',
          body: '<@a:codex-acp> tighten this',
        },
      },
    ]);
  });

  test('that could never be sent is refused when it is written, not when the page connects', async () => {
    const session = await openCommentDraftSession(scopeOf());

    await expect(queueCommentAwaitingDocument(session, waitingComment(''))).rejects.toThrow();
    await expect(
      queueCommentAwaitingDocument(
        session,
        waitingComment('hi', [{ userId: 'u', start: 0, end: 9 }]),
      ),
    ).rejects.toThrow();
    expect(await listCommentsAwaitingDocument(session)).toEqual([]);
  });
});

describe('the order comments are sent in', () => {
  function idsAgainstTheOrderOfWriting(count: number): string[] {
    return Array.from({ length: count }, () => crypto.randomUUID())
      .sort()
      .reverse();
  }

  test('is the order they were written in, for queued ones and for ones still waiting for their page', async () => {
    const session = await openCommentDraftSession(scopeOf());
    const queued = idsAgainstTheOrderOfWriting(3);
    const waiting = idsAgainstTheOrderOfWriting(3);
    for (const index of queued.keys()) {
      const input = draft(`Written ${index}`);
      const { record } = await saveCommentDraft(session, input, null);
      await enqueueCommentOperation(session, input.id, record.revision, {
        ...replyTo(input),
        operationId: queued[index],
        clientCreatedAt: index + 1,
      });
      await queueCommentAwaitingDocument(session, {
        ...waitingComment(`Waiting ${index}`),
        operationId: waiting[index],
        clientCreatedAt: index + 1,
      });
    }

    expect(
      (await listCommentOutbox(session)).map((record) => record.operation.operationId),
    ).toEqual(queued);
    expect(
      (await listCommentsAwaitingDocument(session)).map((comment) => comment.operationId),
    ).toEqual(waiting);
  });
});

describe('what an earlier build saved', () => {
  test('a draft with separate file extensions keeps its mentions and revision', async () => {
    const session = await openCommentDraftSession(scopeOf());
    const input = draft('See spec and plan');
    const saved = await saveCommentDraft(session, input, null);
    await rewriteStoredDraft(session, input.id, (record) => {
      record.value.mentions = [
        {
          kind: 'file',
          target: 'notes/spec',
          extension: '.mdx',
          alias: 'spec',
          anchor: 'intro',
          start: 4,
          end: 8,
        },
        { kind: 'file', target: 'plan', extension: '.md', start: 13, end: 17 },
      ];
    });
    const expected = {
      ...saved.record,
      value: {
        body: 'See spec and plan',
        mentions: [
          {
            kind: 'file',
            target: 'notes/spec.mdx',
            alias: 'spec',
            anchor: 'intro',
            start: 4,
            end: 8,
          },
          { kind: 'file', target: 'plan.md', start: 13, end: 17 },
        ],
      },
    };

    expect(await loadCommentDraftState(session, input.id)).toEqual({
      record: expected,
      revision: saved.record.revision,
    });
    expect(await listCommentDrafts(session)).toEqual([expected]);
    expect((await saveCommentDraft(session, input, null)).status).toBe('conflict');
    expect(await loadCommentDraft(session, input.id)).toEqual(expected);
  });

  test.each([
    ['displayDraft', 'notes/guide.md', '.mdx', 'notes/guide.md.mdx'],
    ['payload', 'notes/guide.mdx', '.md', 'notes/guide.mdx.md'],
  ])(
    'a queued file mention in its %s keeps the dotted stem of %s%s',
    async (field, target, extension, path) => {
      const session = await openCommentDraftSession(scopeOf());
      const mention = { kind: 'file', target: path, start: 4, end: 8 } as const;
      const input = draft('See plan', [mention]);
      const body = `See [plan](/${path})`;
      await queueReply(session, input, body);
      const legacy = { body: 'See plan', mentions: [{ ...mention, target, extension }] };
      await patchQueuedRecord(
        session,
        input.id,
        field === 'payload' ? queuedPayload(legacy) : () => ({ displayDraft: legacy }),
      );

      const { records, unreadable } = await listCommentOutboxEntries(session);

      expect(unreadable).toEqual([]);
      expect(records[0]?.displayDraft).toEqual(input.value);
      expect(records[0]?.operation.payload.body).toBe(body);
    },
  );

  test.each([
    ['is sent as that user', { start: 3, end: 8 }, 'queued', `Hi <@${ALEX}>`],
    ['out of range is kept but not sent', { start: 0, end: 100 }, 'failed', 'Hi @Alex'],
  ])('a queued mention by offsets %s', async (_name, range, status, body) => {
    const session = await openCommentDraftSession(scopeOf());
    const input = draft('Hi @Alex');
    await queueReply(session, input);
    await patchQueuedRecord(
      session,
      input.id,
      queuedPayload({ body: 'Hi @Alex', mentions: [{ userId: ALEX, ...range }] }),
    );

    expect(await listCommentOutbox(session)).toEqual([
      expect.objectContaining({
        status,
        operation: expect.objectContaining({ operationId: input.id, payload: { body } }),
      }),
    ]);
  });

  test('a queued comment refused for brain storage reads as refused for full storage', async () => {
    const session = await openCommentDraftSession(scopeOf());
    const input = draft();
    await queueReply(session, input);
    await patchQueuedRecord(session, input.id, () => ({
      status: 'unknown',
      parked: 'retries',
      schemaVersion: 2,
      lastRefusal: 'brain-storage-full',
    }));

    expect(await listCommentOutbox(session)).toMatchObject([
      { status: 'unknown', parked: 'retries', lastRefusal: 'project-storage-full' },
    ]);
  });

  test('a queued new thread from before `documentId` keeps its document', async () => {
    const session = await openCommentDraftSession(scopeOf());
    const input = draft('saved by an earlier app');
    await queueReply(session, input);
    const payload = {
      target: { kind: 'document' },
      visibility: 'shared',
      body: 'saved by an earlier app',
    };
    await patchQueuedRecord(session, input.id, () => ({
      operation: {
        kind: 'create',
        operationId: input.id,
        payload: { docId: 'doc_01m7p56r9wf3jtg6dpvx1etd73', ...payload },
      },
    }));

    const { records, unreadable } = await listCommentOutboxEntries(session);

    expect(unreadable).toEqual([]);
    expect(records.map(({ operation }) => operation)).toEqual([
      {
        kind: 'create',
        operationId: input.id,
        payload: { documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73', ...payload },
      },
    ]);
  });
});

test('a record carrying a retry marker is stored as version 2, which a build that reads only version 1 refuses, and this build still reads it', async () => {
  const session = await openCommentDraftSession(scopeOf());
  const input = draft('marked');
  await queueReply(session, input);
  expect(await storedVersion(session, input.id)).toBe(1);

  for (const marker of [
    { unconfirmed: 'read-back' as const },
    { parked: 'retries' as const },
    { claim: { holder: 'window', until: Date.now() + 1000 } },
  ]) {
    await updateCommentOutbox(session, input.id, (record) => ({ ...record, ...marker }));
    expect(await storedVersion(session, input.id)).toBe(2);
    expect(await listCommentOutbox(session)).toMatchObject([marker]);
    await updateCommentOutbox(session, input.id, (record) => {
      const { unconfirmed: _unconfirmed, parked: _parked, claim: _claim, ...plain } = record;
      return plain;
    });
    expect(await storedVersion(session, input.id)).toBe(1);
  }
});

describe('what an earlier build filed under a Git branch', () => {
  const brain = scopeOf();

  test('a queued comment is found, changed, taken back and put back like any other', async () => {
    const input = draft();
    const session = await openCommentDraftSession(brain);
    await queueReply(session, input);
    await leaveUnderBranch(input.id, 'a');
    const [queued] = await listCommentOutbox(session);
    expect(queued?.operation.operationId).toBe(input.id);

    expect(await updateCommentOutbox(session, input.id, () => null)).toBeNull();
    expect(await listCommentOutbox(session)).toEqual([]);
    await restoreCommentOutbox(session, queued ?? expect.unreachable('the comment is listed'));

    const failed = { status: 'failed' as const, attempts: 1 };
    await updateCommentOutbox(session, input.id, (record) => ({ ...record, ...failed }));
    expect(await listCommentOutbox(session)).toEqual([expect.objectContaining(failed)]);
  });

  test('a queued comment this build cannot read can be removed by hand', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const session = await openCommentDraftSession(brain);
    const input = draft();
    await queueReply(session, input);
    await patchQueuedRecord(session, input.id, queuedPayload({ body: 42 }));
    await leaveUnderBranch(input.id, 'a');

    const { unreadable } = await listCommentOutboxEntries(session);

    expect(unreadable).toHaveLength(1);
    for (const { key } of unreadable) {
      const elsewhere = { ...brain, brainKey: 'elsewhere' as BrainKey };
      expect(
        await removeUnreadableCommentOutbox(await openCommentDraftSession(elsewhere), key),
      ).toBe(false);
      expect(await removeUnreadableCommentOutbox(session, key)).toBe(true);
    }
    expect((await listCommentOutboxEntries(session)).unreadable).toEqual([]);
  });

  test('of two unfinished comments in one place the later comes back first, and the other once it is sent', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => void vi.useRealTimers());
    const input = draft();
    const written = (body: string) => ({ ...input, value: { body, mentions: [] } });
    for (const [branch, body] of [
      ['b', 'later'],
      ['a', 'earlier'],
    ] as const) {
      vi.setSystemTime(body === 'later' ? 2_000 : 1_000);
      await saveCommentDraft(
        await openCommentDraftSession({ ...brain, branch }),
        written(body),
        null,
      );
    }

    const composer = await openCommentDraftSession(brain, input.id);
    const { record, revision } = await loadCommentDraftState(composer, input.id);
    expect(record?.value.body).toBe('later');
    const saved = await saveCommentDraft(composer, written('later, and more'), revision);
    expect(saved.status).toBe('saved');
    await enqueueCommentOperation(
      composer,
      input.id,
      saved.record.revision,
      replyTo(input, 'later, and more'),
    );

    const next = await openCommentDraftSession(brain, input.id);
    expect((await loadCommentDraft(next, input.id))?.value.body).toBe('earlier');
    expect(await listCommentOutbox(next)).toMatchObject([{ scope: scopeKey(brain) }]);
  });

  test('a comment waiting for its page is listed, and queued once the page connects', async () => {
    const session = await openCommentDraftSession(brain);
    const waiting = waitingComment('Written on a branch');
    await queueCommentAwaitingDocument(session, waiting);
    await patchQueuedRecord(session, waiting.operationId, () => ({ branch: 'a' }));
    expect(await listCommentsAwaitingDocument(session)).toMatchObject([waiting]);

    await bindCommentAwaitingDocument(session, waiting.operationId, {
      documentPath: waiting.documentPath,
      docId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
      target: { kind: 'document' },
      anchor: undefined,
      writesMark: false,
    });

    expect(await listCommentOutbox(session)).toHaveLength(1);
  });

  test('an unfinished comment this build cannot read is set aside to make room', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const input = draft();
    await storeUnreadableDraft(await openCommentDraftSession({ ...brain, branch: 'a' }), input);

    const composer = await openCommentDraftSession(brain, input.id);
    await expect(loadCommentDraft(composer, input.id)).rejects.toMatchObject({ code: 'schema' });
    const revision = await setAsideUnreadableCommentDraft(composer, input.id);

    expect((await saveCommentDraft(composer, input, revision)).status).toBe('saved');
  });

  test('a highlight still to be cleaned up is listed until it is', async () => {
    const filed = await openCommentDraftSession({ ...brain, branch: 'a' });
    await saveCommentAnchorCleanup(filed, 'doc-id', 'thread');
    await saveCommentAnchorCleanup(filed, 'doc-id', 'another thread');
    const session = await openCommentDraftSession(brain);
    await saveCommentAnchorCleanup(session, 'doc-id', 'thread');
    expect(await listCommentAnchorCleanups(session)).toHaveLength(3);

    await clearCommentAnchorCleanup(session, 'thread');

    expect(await listCommentAnchorCleanups(session)).toEqual([
      expect.objectContaining({ threadId: 'another thread' }),
    ]);
  });
});

describe('one live edit per message', () => {
  async function saveEdit(session: CommentDraftSession, body: string, place = {}) {
    const input: CommentDraftInput = {
      id: `edit:${crypto.randomUUID()}`,
      kind: 'edit',
      docId: 'doc-id',
      threadId: 'thread',
      messageId: 'message',
      value: { body, mentions: [] },
      ...place,
    };
    const { record } = await saveCommentDraft(session, input, null);
    return { input, revision: record.revision };
  }

  async function queueEdit(
    session: CommentDraftSession,
    body: string,
    place: { threadId?: string; messageId?: string } = {},
    clientCreatedAt = Date.now(),
  ) {
    const { input, revision } = await saveEdit(session, body, place);
    return await enqueueCommentOperation(session, input.id, revision, {
      kind: 'edit',
      operationId: crypto.randomUUID(),
      clientCreatedAt,
      threadId: 'thread',
      messageId: 'message',
      ...place,
      payload: { body },
    });
  }

  async function liveBodies(session: CommentDraftSession) {
    return (await listCommentOutbox(session)).map(({ operation }) => operation.payload.body).sort();
  }

  test.each([
    ['queued', {}],
    ['failed', { status: 'failed' as const, attempts: 1 }],
    ['waiting', { status: 'unknown' as const, attempts: 1, unconfirmed: 'read-back' as const }],
    ['posted', { status: 'confirmed' as const, attempts: 1, threadId: 'thread' }],
  ])(
    'a new edit replaces a %s edit of the same message and leaves other messages, threads and replies',
    async (_state, patch) => {
      const session = await openCommentDraftSession(scopeOf());
      await queueEdit(session, 'other message', { messageId: 'other' });
      await queueEdit(session, 'other thread', { threadId: 'other' });
      await queueReply(session, draft('a reply'));
      const { record: first } = await queueEdit(session, 'first');
      await updateCommentOutbox(session, first.operation.operationId, (record) => ({
        ...record,
        ...patch,
      }));

      const second = await queueEdit(session, 'second');

      expect(await liveBodies(session)).toEqual([
        'a reply',
        'other message',
        'other thread',
        'second',
      ]);
      expect(second.replaced).toEqual([first.operation.operationId]);
    },
  );

  test('a new edit replaces one an earlier build filed under a Git branch', async () => {
    const session = await openCommentDraftSession(scopeOf());
    const { record: first } = await queueEdit(session, 'first');
    await leaveUnderBranch(first.operation.operationId, 'a');

    const second = await queueEdit(session, 'second');

    expect(await liveBodies(session)).toEqual(['second']);
    expect(second.replaced).toEqual([first.operation.operationId]);
  });

  test('a new edit is refused while the earlier one is being sent, and stays a draft', async () => {
    const session = await openCommentDraftSession(scopeOf());
    const { record: first } = await queueEdit(session, 'first');
    await updateCommentOutbox(session, first.operation.operationId, (record) => ({
      ...record,
      status: 'attempting',
      attempts: 1,
    }));

    await expect(queueEdit(session, 'second')).rejects.toMatchObject({ code: 'edit-in-flight' });

    expect(await liveBodies(session)).toEqual(['first']);
    expect(await bodies(scopeOf())).toEqual(['second']);
  });

  test('an edit taken back by Undo is refused once a newer edit of the message is queued', async () => {
    const session = await openCommentDraftSession(scopeOf());
    const { record: first } = await queueEdit(session, 'first', {}, 1_000);
    await updateCommentOutbox(session, first.operation.operationId, () => null);
    await queueEdit(session, 'second', {}, 2_000);

    await expect(restoreCommentOutbox(session, first)).rejects.toMatchObject({
      code: 'edit-replaced',
    });
    expect(await liveBodies(session)).toEqual(['second']);
  });
});
