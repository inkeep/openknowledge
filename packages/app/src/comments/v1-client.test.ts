import type { CommentOperation } from '@inkeep/openknowledge-core/comments-api';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  brainScopeFromPath,
  enterBrain,
  initializeBrainScope,
  switchBrainScope,
} from '@/lib/brain-scope';
import { createDesktopClients, type LocalEndpointFetch } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { connectBrainPublicApi } from '@/lib/public-api-client';
import { subscribeUnreadablePublicApiAnswers } from '@/lib/public-api-failure';
import {
  applyCommentOperation,
  type CommentsResult,
  deleteCommentMessage,
  deleteCommentThread,
  listCommentThreads,
  readCommentThread,
  readCommentThreadMessages,
  updateCommentThread,
} from './v1-client';

vi.mock(import('@/lib/public-api-client'), { spy: true });

const origin = 'http://localhost:4000';
const brainId = '12345678-1234-4234-8234-123456789012';
const documentId = 'doc_01m7p56r9wf3jtg6dpvx1et023';
const base = `${origin}/v1/brains/${brainId}/comments`;

const message = (id: string, createdAt: number, body: string) => ({
  brainId,
  documentId,
  id,
  threadId: 'thread-1',
  createdBy: { id: 'principal-1', name: '', image: null, email: '' },
  actor: null,
  resolvedDocuments: [],
  resolvedMentions: [],
  body,
  createdAt: new Date(createdAt).toISOString(),
  updatedAt: null,
});

const reply = message('message-2', 1200, 'checking now');

const thread = {
  brainId,
  id: 'thread-1',
  documentId,
  target: { kind: 'text', quote: null, prefix: null, suffix: null },
  visibility: 'shared',
  createdBy: { id: 'principal-1', name: '', image: null, email: '' },
  actor: null,
  status: 'open',
  createdAt: new Date(1200).toISOString(),
  updatedAt: null,
  path: null,
  passage: { kind: 'current', text: 'ten dollars' },
  messages: [message('message-1', 1000, 'still accurate?'), reply],
};

const operationId = '00000000-0000-4000-8000-000000000001';

const queuedCreate = {
  kind: 'create',
  operationId,
  clientCreatedAt: 1,
  payload: { documentId, target: { kind: 'text' }, visibility: 'shared', body: 'why?' },
} satisfies CommentOperation;

const queuedReply = {
  kind: 'reply',
  operationId,
  clientCreatedAt: 1,
  threadId: 'thread/1',
  payload: { body: 'queued reply' },
} satisfies CommentOperation;

const queuedEdit = {
  kind: 'edit',
  operationId,
  clientCreatedAt: 1,
  threadId: 'thread/1',
  messageId: 'message 2',
  payload: { body: 'queued edit' },
} satisfies CommentOperation;

interface SentRequest {
  readonly url: URL;
  readonly init: RequestInit;
}

type Reply = () => Response | Promise<Response>;

function stubFetch(...replies: Reply[]): SentRequest[] {
  const sent: SentRequest[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    sent.push({ url: new URL(url), init });
    const answered = replies[Math.min(sent.length, replies.length) - 1];
    if (answered === undefined) throw new Error('no reply');
    return answered();
  });
  return sent;
}

function answer(body: unknown, status = 200): Reply {
  return () => Response.json(body, { status });
}

function refuse(status: number, code: string, data?: Record<string, unknown>): Reply {
  return answer({ code, message: 'Refused', data }, status);
}

function gatewayPage(status: number, headers?: HeadersInit): Reply {
  return () => new Response('<html>Down for maintenance</html>', { status, headers });
}

function sentBody({ init }: SentRequest): unknown {
  return typeof init.body === 'string' ? JSON.parse(init.body) : null;
}

function browserTab(pathname: string): void {
  vi.stubGlobal('window', { location: { origin, pathname, protocol: 'http:' } });
  initializeBrainScope(brainScopeFromPath(pathname));
}

function silenceWarnings() {
  return vi.spyOn(console, 'warn').mockImplementation(() => {});
}

beforeEach(() => {
  browserTab('/');
  setBrowserBrainId(brainId);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
});

describe('reading threads', () => {
  test('a listing asks for its document, follows every page, reports the threads read before each next page and keeps one of a kind this build does not know', async () => {
    const second = { ...thread, id: 'thread-2', messages: [] };
    const third = { ...second, id: 'thread-3', status: 'archived', target: { kind: 'image' } };
    const held = Promise.withResolvers<Response>();
    const sent = stubFetch(
      answer({ items: [thread], nextCursor: 'page-2' }),
      () => held.promise,
      answer({ items: [third], nextCursor: null }),
    );
    const pages: string[][] = [];

    const listing = listCommentThreads(
      { documentId },
      { onPage: (threads) => pages.push(threads.map(({ id }) => id)) },
    );
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(pages).toEqual([['thread-1']]);
    held.resolve(Response.json({ items: [second], nextCursor: 'page-3' }));

    expect(await listing).toEqual({
      ok: true,
      value: [thread, second, { ...third, target: { kind: 'unknown', raw: { kind: 'image' } } }],
    });
    expect(pages).toEqual([['thread-1'], ['thread-1', 'thread-2']]);
    expect(
      sent.map(({ url: { pathname, searchParams } }) => [
        pathname,
        searchParams.get('documentId'),
        searchParams.get('cursor'),
      ]),
    ).toEqual([
      [`/v1/brains/${brainId}/comments`, documentId, null],
      [`/v1/brains/${brainId}/comments`, documentId, 'page-2'],
      [`/v1/brains/${brainId}/comments`, documentId, 'page-3'],
    ]);
  });

  test('a listing aborted while a page is in flight asks for no further page', async () => {
    const stop = new AbortController();
    const sent = stubFetch(
      () => {
        stop.abort();
        return Response.json({ items: [thread], nextCursor: 'page-2' });
      },
      answer({ items: [], nextCursor: null }),
    );

    const result = await listCommentThreads({ documentId }, { signal: stop.signal });

    expect(sent).toHaveLength(1);
    expect(result.ok).toBe(false);
  });

  test.each([
    ['the listed thread', thread],
    [
      'the thread a server from before `id` names by threadId',
      {
        ...thread,
        id: undefined,
        threadId: thread.id,
        messages: thread.messages.map(({ id, ...rest }) => ({ ...rest, messageId: id })),
      },
    ],
  ])('reading a thread reads %s', async (_answer, body) => {
    const sent = stubFetch(answer(body));

    expect(await readCommentThread('thread-1')).toEqual({ ok: true, value: thread });
    expect(await readCommentThreadMessages('thread-1')).toEqual({
      ok: true,
      value: {
        id: 'thread-1',
        messages: thread.messages.map(({ id, body: text }) => ({ id, body: text })),
      },
    });
    expect(sent.map(({ url }) => url.href)).toEqual([`${base}/thread-1`, `${base}/thread-1`]);
  });
});

describe('a queued comment', () => {
  test.each([
    [
      'create',
      queuedCreate,
      base,
      'POST',
      { ...queuedCreate.payload, idempotencyKey: operationId },
      { kind: 'create', created: thread },
    ],
    [
      'reply',
      queuedReply,
      `${base}/thread%2F1/messages`,
      'POST',
      { body: 'queued reply', idempotencyKey: operationId },
      { kind: 'reply' },
    ],
    [
      'edit',
      queuedEdit,
      `${base}/thread%2F1/messages/message%202`,
      'PATCH',
      { body: 'queued edit' },
      { kind: 'edit' },
    ],
  ])(
    'sent twice, a %s makes the same request both times, with nothing of the queue in it',
    async (kind, queued, url, method, body, applied) => {
      const sent = stubFetch(answer(kind === 'create' ? thread : reply));

      const result = await applyCommentOperation(queued);
      await applyCommentOperation(queued);

      const request = { url, method, body };
      expect(
        sent.map((each) => ({
          url: each.url.href,
          method: each.init.method,
          body: sentBody(each),
        })),
      ).toEqual([request, request]);
      expect(result).toEqual({
        ok: true,
        value: { state: 'applied', thread: { id: 'thread-1' }, ...applied },
      });
    },
  );

  test.each([
    [
      'from a server that predates `id`',
      {
        ...thread,
        id: undefined,
        threadId: thread.id,
        messages: thread.messages.map(({ id, ...rest }) => ({ ...rest, messageId: id })),
      },
    ],
    [
      'that carries a capacity warning',
      { ...thread, warnings: [{ code: 'capacity_near_full', detail: 'Almost full.' }] },
    ],
  ])('reads the posted thread from an answer %s', async (_name, body) => {
    stubFetch(answer(body));

    expect(await applyCommentOperation(queuedCreate)).toEqual({
      ok: true,
      value: { state: 'applied', thread: { id: 'thread-1' }, kind: 'create', created: thread },
    });
  });

  test('is posted when only its thread id can be read from a newer server’s answer', async () => {
    silenceWarnings();
    const unreadable = vi.fn();
    onTestFinished(subscribeUnreadablePublicApiAnswers(unreadable));
    stubFetch(answer({ ...thread, target: { kind: 'image', src: 'a.png' } }));

    expect(await applyCommentOperation(queuedCreate)).toEqual({
      ok: true,
      value: { state: 'applied', thread: { id: 'thread-1' }, kind: 'create', created: null },
    });
    expect(unreadable).toHaveBeenCalledOnce();
  });
});

const notAuthor = {
  type: 'urn:openknowledge:error:comments-forbidden',
  reason: 'not_author',
  retryable: false,
  reasons: ['not_author'],
};

const networkFailure: Reply = async () => {
  throw new TypeError('Failed to fetch');
};

describe('what a refused or lost call means', () => {
  test.each<[string, Reply, string, number | null, string]>([
    ['an expired session', refuse(401, 'UNAUTHORIZED'), 'unauthenticated', 401, 'api'],
    ['a lack of access', refuse(403, 'FORBIDDEN'), 'forbidden', 403, 'api'],
    ['a missing thread', refuse(404, 'NOT_FOUND'), 'not-found', 404, 'api'],
    ['a thread that moved on', refuse(409, 'CONFLICT'), 'state-invalid', 409, 'api'],
    ['a request it cannot take', refuse(400, 'BAD_REQUEST'), 'invalid-request', 400, 'api'],
    ['a precondition not met', refuse(412, 'PRECONDITION_FAILED'), 'invalid-request', 412, 'api'],
    ['too many requests', refuse(429, 'TOO_MANY_REQUESTS'), 'unavailable', 429, 'api'],
    ['the server running out of time', refuse(504, 'GATEWAY_TIMEOUT'), 'unreachable', 504, 'api'],
    ['an oversized request', refuse(413, 'PAYLOAD_TOO_LARGE'), 'invalid-request', 413, 'api'],
    ['an outage', refuse(503, 'SERVICE_UNAVAILABLE'), 'unavailable', 503, 'api'],
    ['a server fault', refuse(500, 'INTERNAL_SERVER_ERROR'), 'request-failed', 500, 'api'],
    ['a gateway page', gatewayPage(403), 'gateway', 403, 'gateway'],
    ['a lost connection', networkFailure, 'unreachable', null, 'transport'],
  ])('a listing reads %s', async (_name, respond, reason, status, source) => {
    silenceWarnings();
    stubFetch(respond);

    expect(await listCommentThreads({ documentId })).toEqual({ ok: false, reason, status, source });
  });

  test('a listing whose answer breaks the contract is unreadable, and says once that this build could not read it', async () => {
    silenceWarnings();
    const unreadable = vi.fn();
    onTestFinished(subscribeUnreadablePublicApiAnswers(unreadable));
    stubFetch(answer({ items: 1 }));

    expect(await listCommentThreads({ documentId })).toEqual({
      ok: false,
      reason: 'unreadable',
      status: null,
      source: 'response',
    });
    expect(unreadable).toHaveBeenCalledOnce();
  });

  test('a thread read answered with nothing is a gateway failure', async () => {
    silenceWarnings();
    stubFetch(() => new Response(null, { status: 200 }));

    expect(await readCommentThreadMessages('thread-1')).toEqual({
      ok: false,
      reason: 'gateway',
      status: null,
      source: 'gateway',
    });
  });

  test.each<[string, Reply, string, number | null, string]>([
    [
      'a brain out of storage',
      refuse(507, 'INSUFFICIENT_STORAGE'),
      'project-storage-full',
      507,
      'api',
    ],
    ['a gateway page', gatewayPage(403), 'unconfirmed', 403, 'gateway'],
    ['the server running out of time', refuse(504, 'GATEWAY_TIMEOUT'), 'unconfirmed', 504, 'api'],
    ['an answer without a thread id', answer({ status: 'open' }), 'unconfirmed', null, 'response'],
    ['a lost connection', networkFailure, 'unconfirmed', null, 'transport'],
  ])('a queued reply reads %s', async (_name, respond, reason, status, source) => {
    silenceWarnings();
    stubFetch(respond);

    expect(await applyCommentOperation(queuedReply)).toEqual({
      ok: false,
      reason,
      status,
      source,
    });
  });

  test.each<[string, () => Promise<CommentsResult<unknown>>]>([
    ['changing a message', () => applyCommentOperation(queuedEdit)],
    ['deleting a message', () => deleteCommentMessage('thread-1', 'message-2')],
    ['deleting a thread', () => deleteCommentThread('thread-1')],
  ])(
    '%s someone else wrote is refused as theirs, not for a lack of access',
    async (_name, call) => {
      stubFetch(refuse(403, 'FORBIDDEN', notAuthor));

      expect(await call()).toEqual({ ok: false, reason: 'not-author', status: 403, source: 'api' });
    },
  );

  test.each([
    ['in seconds', '30'],
    ['as a date', 'Mon, 02 Nov 2026 09:00:30 GMT'],
  ])('a gateway answer keeps the wait it asked for %s', async (_form, wait) => {
    vi.setSystemTime('2026-11-02T09:00:00Z');
    onTestFinished(() => void vi.useRealTimers());
    stubFetch(gatewayPage(503, { 'Retry-After': wait }));

    expect(await listCommentThreads({ documentId })).toEqual({
      ok: false,
      reason: 'gateway',
      status: 503,
      source: 'gateway',
      retryAfterMs: 30_000,
    });
  });

  test('a queued reply whose client could not be set up was never sent, and the cause is recorded', async () => {
    const warn = silenceWarnings();
    vi.mocked(connectBrainPublicApi).mockRejectedValueOnce(
      new TypeError('Failed to fetch dynamically imported module'),
    );

    expect(await applyCommentOperation(queuedReply)).toEqual({
      ok: false,
      reason: 'request-failed',
      status: null,
      source: 'client',
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      '[comments] public API call failed without an answer from the API',
      { procedure: 'brains.comments.messages.create', source: 'client', name: 'TypeError' },
    );
  });

  test('a Cloud tab whose brain is not known yet is unavailable, and nothing is sent', async () => {
    silenceWarnings();
    browserTab(`/projects/${brainId}/notes`);
    setBrowserBrainId(null);
    const sent = stubFetch(answer({ items: [], nextCursor: null }));
    const unavailable = { ok: false, reason: 'unavailable', status: null, source: 'client' };

    expect(await listCommentThreads({ documentId })).toEqual(unavailable);
    expect(await applyCommentOperation(queuedCreate)).toEqual(unavailable);
    expect(sent).toEqual([]);
  });
});

describe('a queued reply from a Desktop Cloud brain window that the client deadline cuts off', () => {
  beforeEach(() => {
    setBrowserBrainId(null);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function desktopCloudBrainWindow(fetch: LocalEndpointFetch) {
    const cloudServer =
      parseCloudServer('https://ok.example.com') ?? expect.unreachable('the server parses');
    const endpoint = createLocalEndpointStandIn();
    installClients(
      createDesktopClients({
        cloudServer,
        ...endpoint.inputs,
        fetch,
        backgroundHost: { status: async () => null, onStatus: () => () => undefined },
      }),
    );
    vi.stubGlobal('window', {
      location: { origin: 'file://', pathname: '/index.html', protocol: 'file:' },
      okDesktop: {},
    });
    enterBrain({
      brain: {
        host: 'cloud',
        account: { server: cloudServer, accountId: 'account-a' },
        workspaceId: 'wsp_atlas',
        brainId: parseCloudBrainId(brainId) ?? expect.unreachable('the brain id parses'),
      },
      name: 'Atlas',
    });
    return endpoint;
  }

  test.each([
    [
      'may have been posted when the local endpoint took it and never answered',
      true,
      { ok: false, reason: 'unconfirmed', status: null, source: 'transport' },
      1,
    ],
    [
      'was never sent when the local endpoint is not serving yet',
      false,
      { ok: false, reason: 'request-failed', status: null, source: 'client' },
      0,
    ],
  ])('%s', async (_name, serving, expected, sends) => {
    silenceWarnings();
    const neverAnswers = vi.fn<LocalEndpointFetch>(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    const endpoint = desktopCloudBrainWindow(neverAnswers);
    if (!serving) endpoint.holdNoneYet();

    const result = applyCommentOperation(queuedReply);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(await result).toEqual(expected);
    expect(neverAnswers).toHaveBeenCalledTimes(sends);
  });
});

test.each<
  [string, () => Promise<CommentsResult<unknown>>, string, string, unknown, unknown, unknown]
>([
  [
    'resolving a thread',
    () => updateCommentThread('thread-1', { status: 'resolved' }),
    'PATCH',
    `${base}/thread-1`,
    { status: 'resolved' },
    { ...thread, status: 'resolved' },
    { ...thread, status: 'resolved' },
  ],
  [
    'deleting a thread',
    () => deleteCommentThread('thread-1'),
    'DELETE',
    `${base}/thread-1`,
    null,
    thread,
    'thread-1',
  ],
  [
    'deleting a message',
    () => deleteCommentMessage('thread-1', 'message-2'),
    'DELETE',
    `${base}/thread-1/messages/message-2`,
    null,
    reply,
    reply,
  ],
])(
  '%s sends its own request and hands back what the server answered',
  async (_name, call, method, url, body, served, value) => {
    const sent = stubFetch(answer(served));

    expect(await call()).toEqual({ ok: true, value });
    expect(
      sent.map((each) => ({ url: each.url.href, method: each.init.method, body: sentBody(each) })),
    ).toEqual([{ url, method, body }]);
  },
);
