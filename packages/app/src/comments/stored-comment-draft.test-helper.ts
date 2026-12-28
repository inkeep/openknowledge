import type { BrainKey } from '@inkeep/openknowledge-core/names';
import { vi } from 'vitest';
import {
  accountKey,
  type CommentDraftInput,
  type CommentDraftScope,
  type CommentDraftSession,
  listCommentDrafts,
  openCommentDraftSession,
  saveCommentDraft,
  scopeKey,
} from './comment-draft-repository';

export async function storeUnreadableDraft(
  session: CommentDraftSession,
  input: Pick<CommentDraftInput, 'id' | 'kind' | 'docId'>,
) {
  await saveCommentDraft(session, { ...input, value: { body: 'Older draft', mentions: [] } }, null);
  await rewriteStoredDraft(session, input.id, (record) => {
    record.value.mentions = [{ kind: 'future' }];
  });
}

export async function rewriteStoredDraft(
  session: { scope: CommentDraftScope },
  id: string,
  rewrite: (record: {
    revision: number;
    value: { body: string; mentions: unknown[]; visibility?: string };
  }) => void,
): Promise<void> {
  const key = JSON.stringify([scopeKey(session.scope), id]);
  await new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('ok-comment-drafts', 2);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('records', 'readwrite');
      const store = tx.objectStore('records');
      const read = store.get(key);
      read.onsuccess = () => {
        const stored = read.result;
        if (stored === undefined) {
          reject(new Error('Missing saved draft'));
          tx.abort();
          return;
        }
        rewrite(stored.record);
        store.put({ ...stored, revision: stored.record.revision }, key);
      };
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}

export async function storedDraftsForAccount(scope: CommentDraftScope): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('ok-comment-drafts', 2);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const read = db
        .transaction('records')
        .objectStore('records')
        .index('account')
        .getAll(accountKey(scope.backendId, scope.principalId));
      read.onsuccess = () => resolve(read.result);
      read.onerror = () => reject(read.error);
      db.close();
    };
  });
}

const UNSENT_BRAIN = 'brain-of-unsent-comments' as BrainKey;

function unsentScope(principalId: string): CommentDraftScope {
  return { backendId: window.location.origin, brainKey: UNSENT_BRAIN, principalId };
}

export async function leaveUnfinishedComment(
  principalId: string,
  input: Partial<Pick<CommentDraftInput, 'docId' | 'value'>> = {},
): Promise<void> {
  await saveCommentDraft(
    await openCommentDraftSession(unsentScope(principalId)),
    {
      id: crypto.randomUUID(),
      kind: 'reply',
      docId: 'doc-id',
      threadId: 'thread',
      value: { body: `Unfinished, by ${principalId}`, mentions: [] },
      ...input,
    },
    null,
  );
}

export async function unfinishedComments(principalId: string): Promise<readonly string[]> {
  const session = await openCommentDraftSession(unsentScope(principalId));
  return (await listCommentDrafts(session)).map(({ value }) => value.body);
}

export async function stopAnsweringStorage(): Promise<() => void> {
  const name = `unanswered-${crypto.randomUUID()}`;
  const open = indexedDB.open.bind(indexedDB);
  const { promise, resolve, reject } = Promise.withResolvers<IDBDatabase>();
  const request = open(name);
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
  const blocking = await promise;
  indexedDB.deleteDatabase(name);
  const opens = vi.spyOn(indexedDB, 'open').mockImplementation(() => open(name));
  return () => {
    opens.mockRestore();
    blocking.close();
  };
}
