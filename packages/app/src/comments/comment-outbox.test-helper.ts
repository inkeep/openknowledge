import {
  type CommentMention,
  type CommentOperation,
  type CommentThread,
  serializeCommentDraft,
} from '@inkeep/openknowledge-core/comments-api';
import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import { expect, onTestFinished, vi } from 'vitest';
import {
  type CommentDraftScope,
  enqueueCommentOperation,
  openCommentDraftSession,
  saveCommentDraft,
} from './comment-draft-repository';

export const DOC = 'doc_01m7p56r9wf3jtg6dpvx1et013';
export const LOCAL_COMMENTS = '/v1/brains/local/comments';

type RequestKind = 'create' | 'reply' | 'edit' | 'read' | 'list';
export type Answer = (apply: () => Response, url: URL) => Response | Promise<Response>;

const author = { id: 'me', name: 'Me', image: null, email: '' };

export function messageOf(
  threadId: string,
  id: string,
  body: string,
): CommentThread['messages'][number] {
  return {
    brainId: 'brain',
    documentId: DOC,
    id,
    threadId,
    createdBy: author,
    actor: null,
    resolvedDocuments: [],
    resolvedMentions: [],
    body,
    createdAt: new Date(1).toISOString(),
    updatedAt: null,
  };
}

export function threadOf(id: string, ...messages: CommentThread['messages']): CommentThread {
  return {
    brainId: 'brain',
    id,
    documentId: DOC,
    path: 'notes.md',
    target: { kind: 'document' },
    visibility: 'shared',
    createdBy: author,
    actor: null,
    status: 'open',
    createdAt: new Date(1).toISOString(),
    updatedAt: null,
    passage: null,
    messages,
  };
}

const notFound = () => Response.json({ code: 'NOT_FOUND', message: 'Not found' }, { status: 404 });
const keyReused = () =>
  Response.json({ code: 'IDEMPOTENCY_KEY_REUSED', message: 'Key in use' }, { status: 409 });

export function commentServer(comments = LOCAL_COMMENTS) {
  const threads = new Map([
    ['thread', threadOf('thread', messageOf('thread', 'root', 'The root'))],
  ]);
  const queued = new Map<RequestKind, Answer[]>();
  const always = new Map<RequestKind, Answer>();
  const firstBodies = new Map<string, string>();
  const server = {
    comments,
    threads,
    requests: [] as RequestKind[],
    paths: [] as string[],
    keys: [] as string[],
    busy: 0,
    next(kind: RequestKind, ...answers: Answer[]) {
      queued.set(kind, [...(queued.get(kind) ?? []), ...answers]);
    },
    always(kind: RequestKind, answer: Answer) {
      always.set(kind, answer);
    },
    recover() {
      queued.clear();
      always.clear();
    },
    hold(kind: RequestKind) {
      const held = Promise.withResolvers<Answer>();
      onTestFinished(() => held.resolve(applied));
      server.next(kind, async (apply, url) => {
        server.busy -= 1;
        const answer = await held.promise.finally(() => {
          server.busy += 1;
        });
        return await answer(apply, url);
      });
      return (answer: Answer = applied) => held.resolve(answer);
    },
    writes: () => server.requests.filter((kind) => kind !== 'list' && kind !== 'read'),
    exchanges: () => server.requests.filter((kind) => kind !== 'list'),
    bodies: (threadId = 'thread') => threads.get(threadId)?.messages.map(({ body }) => body),
  };

  function bodyChangedUnderKey({ idempotencyKey = '', body = '' }: Record<string, string>) {
    const first = firstBodies.get(idempotencyKey) ?? body;
    firstBodies.set(idempotencyKey, first);
    return first !== body;
  }

  function route(method: string, path: string, body: Record<string, string>) {
    const [threadId, messages, messageId] = path
      .slice(comments.length + 1)
      .split('/')
      .map(decodeURIComponent);
    if (!path.startsWith(comments)) return expect.unreachable(`${method} ${path}`);
    if (!threadId && method === 'GET')
      return {
        kind: 'list' as const,
        apply: () => Response.json({ items: [...threads.values()], nextCursor: null }),
      };
    if (!threadId)
      return {
        kind: 'create' as const,
        apply: () => {
          if (bodyChangedUnderKey(body)) return keyReused();
          const id = resourceIdFromUuid('commentThread', body.idempotencyKey ?? '');
          const root = resourceIdFromUuid('commentMessage', body.idempotencyKey ?? '');
          const thread = threads.get(id) ?? threadOf(id, messageOf(id, root, body.body ?? ''));
          threads.set(id, thread);
          return Response.json(thread);
        },
      };
    if (!messages)
      return {
        kind: 'read' as const,
        apply: () => {
          const thread = threads.get(threadId);
          return thread === undefined ? notFound() : Response.json(thread);
        },
      };
    return {
      kind: method === 'POST' ? ('reply' as const) : ('edit' as const),
      apply: () => {
        const thread = threads.get(threadId);
        if (thread === undefined) return notFound();
        if (method === 'POST' && bodyChangedUnderKey(body)) return keyReused();
        const id = messageId ?? resourceIdFromUuid('commentMessage', body.idempotencyKey ?? '');
        const known = thread.messages.find((message) => message.id === id);
        if (known !== undefined && method === 'POST') return Response.json(known);
        const written = messageOf(threadId, id, body.body ?? '');
        threads.set(threadId, {
          ...thread,
          messages: known
            ? thread.messages.map((message) => (message.id === id ? written : message))
            : [...thread.messages, written],
        });
        return Response.json(written);
      },
    };
  }

  async function answer(url: string | URL | Request, init?: RequestInit): Promise<Response> {
    const address = new URL(String(url));
    const { pathname } = address;
    const sent = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    server.paths.push(pathname);
    const { kind, apply } = route(init?.method ?? 'GET', pathname, sent);
    server.requests.push(kind);
    if (typeof sent.idempotencyKey === 'string') server.keys.push(sent.idempotencyKey);
    server.busy += 1;
    try {
      const answered = await (queued.get(kind)?.shift() ?? always.get(kind) ?? applied)(
        apply,
        address,
      );
      init?.signal?.throwIfAborted();
      return answered;
    } finally {
      server.busy -= 1;
    }
  }
  vi.stubGlobal('fetch', answer);
  return Object.assign(server, { fetch: answer });
}

export const applied: Answer = (apply) => apply();
export const lost: Answer = (apply) => {
  apply();
  throw new TypeError('Failed to fetch');
};
export const timedOut: Answer = (apply) => {
  apply();
  throw new DOMException('Timed out', 'TimeoutError');
};
export const htmlPage =
  (status: number): Answer =>
  () =>
    new Response('<html>Not the API</html>', {
      status,
      headers: { 'content-type': 'text/html' },
    });
export const refuse =
  (
    status: number,
    code: string,
    headers: HeadersInit = {},
    data?: Record<string, unknown>,
  ): Answer =>
  () =>
    Response.json({ code, message: code, data }, { status, headers });
export const after =
  (happened: () => void, answer: Answer): Answer =>
  (apply, url) => {
    happened();
    return answer(apply, url);
  };
export const appliedThen =
  (answer: Answer): Answer =>
  (apply, url) => {
    apply();
    return answer(apply, url);
  };
export const unreadable = appliedThen(() => Response.json({}));
export const unavailable = refuse(503, 'SERVICE_UNAVAILABLE');
export const unauthorized = refuse(401, 'UNAUTHORIZED');

let queuedComments = 0;

export async function queueComment(
  scope: CommentDraftScope,
  operation:
    | Pick<Extract<CommentOperation, { kind: 'create' }>, 'kind'>
    | Pick<Extract<CommentOperation, { kind: 'reply' }>, 'kind'>
    | Pick<Extract<CommentOperation, { kind: 'edit' }>, 'kind'>,
  text = `a queued ${operation.kind}`,
  {
    passage,
    writesMark,
    mentions = [],
  }: {
    readonly passage?: string;
    readonly writesMark?: boolean;
    readonly mentions?: CommentMention[];
  } = {},
): Promise<string> {
  const body = serializeCommentDraft(text, mentions);
  const session = await openCommentDraftSession(scope);
  queuedComments += 1;
  const operationId = `00000000-0000-4000-8000-${String(queuedComments).padStart(12, '0')}`;
  const saved = await saveCommentDraft(
    session,
    {
      id: operationId,
      kind: operation.kind === 'create' ? 'text' : operation.kind,
      docId: DOC,
      value: { body: text, mentions, visibility: 'shared' },
    },
    null,
  );
  const base = { operationId, clientCreatedAt: Date.now() };
  await enqueueCommentOperation(
    session,
    operationId,
    saved.record.revision,
    operation.kind === 'create'
      ? {
          kind: 'create',
          ...base,
          payload: {
            documentId: DOC,
            target: passage === undefined ? { kind: 'document' } : { kind: 'text', quote: passage },
            visibility: 'shared',
            body,
          },
        }
      : operation.kind === 'reply'
        ? { kind: 'reply', ...base, threadId: 'thread', payload: { body } }
        : { kind: 'edit', ...base, threadId: 'thread', messageId: 'root', payload: { body } },
    passage === undefined ? undefined : { from: 1, to: 3, text: passage },
    writesMark === undefined ? {} : { writesMark },
  );
  if (scope.branch !== undefined) await leaveUnderBranch(operationId, scope.branch);
  return operationId;
}

export async function leaveUnderBranch(operationId: string, branch: string): Promise<void> {
  await changeStoredComment(operationId, ({ scope, ...stored }) => {
    const [backendId, principalId, brainKey]: unknown[] = JSON.parse(String(scope));
    return { ...stored, scope: JSON.stringify([backendId, principalId, brainKey, branch]) };
  });
}

export async function changeStoredComment(
  operationId: string,
  change: (stored: Record<string, unknown>) => Record<string, unknown> | null,
): Promise<void> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('ok-comment-drafts');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = database.transaction('outbox', 'readwrite');
    const entry = tx.objectStore('outbox').openCursor();
    entry.onsuccess = () => {
      const cursor = entry.result;
      if (cursor === null) return;
      if (cursor.value.operation.operationId === operationId) {
        const next = change(cursor.value);
        if (next === null || next.scope !== cursor.value.scope) cursor.delete();
        if (next !== null)
          tx.objectStore('outbox').put(next, JSON.stringify([next.scope, operationId]));
      }
      cursor.continue();
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  database.close();
}
