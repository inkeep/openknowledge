import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { commentAgentMentionToken } from '@inkeep/openknowledge-core/comments-api';
import {
  type BrainKey,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import { type Span, type SpanOptions, type Tracer, trace } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { installWebStorageInNode } from '@/editor/stored-names.test-helper';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { getAgentThreadClient, heldAgentThreadClient } from '@/lib/acp/thread-client';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import {
  beginBrainSessionSignOut,
  brainAccountChangePending,
  cancelBrainSessionSignOut,
  getBrainSessionRevision,
  reportBrainAccountChanged,
  reportBrainSessionRestored,
} from '@/lib/brain-session-ended';
import { installClientFetchWrapper } from '@/lib/client-fetch';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { endPageAccountChange } from '@/lib/page-account';
import { beginServerExchange, noteServerAnswered } from '@/lib/server-reachability';
import { brainStorageScope, pageBrainKey } from '@/lib/storage-scope';
import { bindSystemChannel } from '@/lib/system-channel-liveness';
import { claimCommentAgentLaunch, listCommentAgentLaunches } from './comment-agent-launches';
import {
  type CommentDraftScope,
  type CommentOutboxRecord,
  holdCommentOutbox,
  listCommentOutbox,
  listUnsentCommentPages,
  openCommentDraftSession,
  purgeCommentDraftsForAccount,
  requestCommentOutboxRetry,
  subscribeCommentDraftChanges,
  updateCommentOutbox,
} from './comment-draft-repository';
import { startCommentOutbox } from './comment-outbox';
import {
  type Answer,
  after,
  applied,
  appliedThen,
  changeStoredComment,
  commentServer,
  DOC,
  htmlPage,
  LOCAL_COMMENTS,
  lost,
  messageOf,
  queueComment,
  refuse,
  threadOf,
  timedOut,
  unauthorized,
  unavailable,
  unreadable,
} from './comment-outbox.test-helper';
import { stepOutboxRecord } from './machines/outbox-record-machine';
import { attachPendingCommentAnchor, releasePendingCommentAnchor } from './v1-lifecycle';
import { currentCommentsScope, getCommentsSnapshot, retainCommentThreads } from './v1-store';

function settleAccountQuestion(): void {
  endPageAccountChange();
  reportBrainSessionRestored();
}

const page = vi.hoisted(() => {
  const due = new Map<unknown, number>();
  const timers = {
    due,
    longest: 0,
    newWindow: (pathname = '/') =>
      Object.assign(new EventTarget(), {
        location: {
          origin: 'http://localhost:4000',
          href: `http://localhost:4000${pathname}`,
          pathname,
          protocol: 'http:',
        },
        setTimeout: (run: () => void, delay = 0) => {
          timers.longest = Math.max(timers.longest, delay);
          const timer = setTimeout(() => {
            due.delete(timer);
            run();
          }, delay);
          due.set(timer, Date.now() + delay);
          return timer;
        },
        clearTimeout: (timer: ReturnType<typeof setTimeout>) => {
          due.delete(timer);
          clearTimeout(timer);
        },
      }),
  };
  vi.stubGlobal('window', timers.newWindow());
  return timers;
});

vi.mock('./v1-lifecycle', () => ({
  attachPendingCommentAnchor: vi.fn(),
  releasePendingCommentAnchor: vi.fn(),
}));

let server: ReturnType<typeof commentServer>;
let scope: CommentDraftScope;
let openDatabases: number;
let refusedDatabases: number;
const running = new Set<() => void>();

async function quiet(): Promise<void> {
  for (let still = 0; still < 3; ) {
    await new Promise((resolve) => setImmediate(resolve));
    still = openDatabases === 0 && server.busy === 0 ? still + 1 : 0;
  }
}

async function settle(): Promise<void> {
  for (let round = 0; ; round += 1) {
    await quiet();
    if (![...page.due.values()].some((at) => at <= Date.now())) return;
    if (round > 100) expect.unreachable('the outbox never came to rest');
    await vi.advanceTimersByTimeAsync(0);
  }
}

async function elapse(ms: number): Promise<void> {
  const end = Date.now() + ms;
  await settle();
  while (Date.now() < end) {
    await vi.advanceTimersByTimeAsync(Math.min(500, end - Date.now()));
    await settle();
  }
}

async function focus(event: 'focus' | 'online' = 'focus'): Promise<void> {
  window.dispatchEvent(new Event(event));
  await settle();
}

const MINUTE = 60_000;

async function nothingMoreIsSent(): Promise<void> {
  const before = server.requests.length;
  await elapse(3 * MINUTE);
  await focus();
  await focus('online');
  expect(server.requests.slice(before)).toEqual([]);
}

type QueueOptions = Parameters<typeof queueComment>[3];

async function queue(
  operation: Parameters<typeof queueComment>[1],
  text?: string,
  options?: QueueOptions,
): Promise<string> {
  return await queueComment(scope, operation, text, options);
}

const create = { kind: 'create' } as const;
const reply = { kind: 'reply' } as const;
const edit = { kind: 'edit' } as const;

async function outbox(): Promise<CommentOutboxRecord[]> {
  return await listCommentOutbox(await openCommentDraftSession(scope));
}

async function recordOf(operationId: string): Promise<CommentOutboxRecord | undefined> {
  return (await outbox()).find((record) => record.operation.operationId === operationId);
}

async function change(
  operationId: string,
  update: (record: CommentOutboxRecord) => CommentOutboxRecord | null,
): Promise<void> {
  await updateCommentOutbox(await openCommentDraftSession(scope), operationId, update);
}

async function tryAgain(operationId: string): Promise<void> {
  await change(
    operationId,
    (record) => stepOutboxRecord(record, { kind: 'user-retry', at: Date.now() }).next,
  );
  requestCommentOutboxRetry(scope);
  await settle();
}

function startOutbox(): () => void {
  const stop = startCommentOutbox(scope);
  const stopOnce = () => {
    if (running.delete(stopOnce)) stop();
  };
  running.add(stopOnce);
  return stopOnce;
}

async function openWindow(): Promise<() => void> {
  const close = startOutbox();
  await settle();
  return close;
}

async function openList(docId: string | null = DOC): Promise<() => void> {
  const release = retainCommentThreads(currentCommentsScope(docId));
  await settle();
  server.requests.length = 0;
  server.paths.length = 0;
  return release;
}

function showDesktopCloudBrain() {
  const cloudServer =
    parseCloudServer('https://ok.example.com') ?? expect.unreachable('the server parses');
  const brainId = '12345678-1234-4234-8234-123456789012';
  server = commentServer(`/v1/brains/${brainId}/comments`);
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer,
      ...endpoint.inputs,
      fetch: server.fetch,
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  Object.assign(window, { okDesktop: { config: {} } });
  const show = (id: string) =>
    enterBrain({
      brain: {
        host: 'cloud',
        account: { server: cloudServer, accountId: 'me' },
        workspaceId: 'workspace',
        brainId: parseCloudBrainId(id) ?? expect.unreachable('the brain id parses'),
      },
      name: 'Notes',
    });
  show(brainId);
  return {
    away: endpoint.becomeUnavailable,
    back: endpoint.serve,
    leaveForAnotherBrain: () => {
      switchBrainScope({ brainPath: '/workspace/another' });
      show('22222222-2222-4222-8222-222222222222');
    },
  };
}

function showCloudTab() {
  const brainId = '12345678-1234-4234-8234-123456789012';
  switchBrainScope({ brainPath: `/projects/${brainId}` });
  window.location.pathname = `/projects/${brainId}/notes`;
  onTestFinished(() => {
    window.location.pathname = '/';
  });
  setBrowserBrainId(brainId);
  server = commentServer(`/projects/${brainId}/v1/brains/${brainId}/comments`);
  return { away: () => setBrowserBrainId(null), back: () => setBrowserBrainId(brainId) };
}

function traceSteps() {
  const spans: { name: string; attributes: SpanOptions['attributes'] }[] = [];
  vi.spyOn(trace, 'getTracer').mockReturnValue({
    startSpan: (name: string, options?: SpanOptions) => {
      spans.push({ name, attributes: options?.attributes });
      return {
        end: () => undefined,
        isRecording: () => true,
        spanContext: () => ({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 }),
      } as unknown as Span;
    },
  } as unknown as Tracer);
  return (machine: 'outbox_record' | 'outbox_scheduler') =>
    spans
      .filter(({ name }) => name === `ok.comments.${machine}.transition`)
      .map(({ attributes }) => [attributes?.trigger, attributes?.from, attributes?.to]);
}

function listedBodies(docId: string | null = DOC): string[] {
  const { threads } = getCommentsSnapshot(currentCommentsScope(docId));
  return threads.flatMap(({ messages }) => messages.map(({ body }) => body));
}

beforeEach(async () => {
  installWebStorageInNode();
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'Date'],
    now: Date.UTC(2026, 10, 2, 9),
  });
  vi.spyOn(Math, 'random').mockReturnValue(0);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  openDatabases = 0;
  refusedDatabases = 0;
  const open = indexedDB.open.bind(indexedDB);
  vi.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
    if (refusedDatabases > 0) {
      refusedDatabases -= 1;
      throw new DOMException('The database is closing.', 'InvalidStateError');
    }
    const request = open(name, version);
    openDatabases += 1;
    request.addEventListener('success', () => {
      const database = request.result;
      const close = database.close.bind(database);
      database.close = () => {
        close();
        openDatabases -= 1;
      };
    });
    return request;
  });
  page.due.clear();
  page.longest = 0;
  scope = {
    backendId: crypto.randomUUID(),
    brainKey: crypto.randomUUID() as BrainKey,
    principalId: 'me',
  };
  vi.mocked(attachPendingCommentAnchor).mockReset().mockReturnValue('marked');
  vi.mocked(releasePendingCommentAnchor).mockReset();
  server = commentServer();
  await openList();
});

afterEach(async () => {
  for (const stop of running) stop();
  await quiet();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  settleAccountQuestion();
  resetAppUpdateRequiredForTests();
  Reflect.deleteProperty(window, 'okDesktop');
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('what an answer means for a queued comment', () => {
  test.each([create, reply])(
    'a posted $kind leaves the outbox once the list shows it',
    async ({ kind }) => {
      const operationId = await queue({ kind }, 'posted once');

      await openWindow();

      expect(server.requests).toEqual([kind, 'list']);
      expect(server.keys).toEqual([operationId]);
      expect(listedBodies()).toEqual(['The root', 'posted once']);
      expect(await outbox()).toEqual([]);
      await nothingMoreIsSent();
    },
  );

  test('a posted reply whose answer holds something this build does not know is posted all the same', async () => {
    await queue(reply, 'posted once');
    server.next('reply', async (apply) =>
      Response.json({ ...(await apply().json()), resolvedMentions: [{ id: 'someone' }] }),
    );

    await openWindow();

    expect(server.requests).toEqual(['reply', 'list']);
    expect(await outbox()).toEqual([]);
  });

  test('a posted edit leaves the outbox once the list shows its text', async () => {
    await queue(edit, 'corrected');

    await openWindow();

    expect(server.requests).toEqual(['edit', 'list']);
    expect(listedBodies()).toEqual(['corrected']);
    expect(await outbox()).toEqual([]);
  });

  test.each<[string, Answer, number | null]>([
    ['its connection was lost', lost, null],
    ['a gateway asked to sign in', appliedThen(htmlPage(401)), 401],
    ['a gateway blocked the answer', appliedThen(htmlPage(403)), 403],
    ['a gateway knew no such page', appliedThen(htmlPage(404)), 404],
    ['a gateway failed', appliedThen(htmlPage(502)), 502],
    ['the network answered with a sign-in page', appliedThen(htmlPage(200)), 200],
    ['the answer was empty', appliedThen(() => new Response(null, { status: 200 })), null],
    ['the server ran out of time', appliedThen(refuse(504, 'GATEWAY_TIMEOUT')), 504],
    ['the server failed', appliedThen(refuse(500, 'INTERNAL_SERVER_ERROR')), 500],
  ])(
    'a comment that may have been posted because %s is sent again under its key, unread, and is there once',
    async (_why, answer, lastStatus) => {
      const ids = [await queue(create, 'a new thread'), await queue(reply, 'an answer')];
      server.next('create', answer);
      server.next('reply', answer);
      await openWindow();
      for (const id of ids)
        expect(await recordOf(id)).toMatchObject({
          status: 'unknown',
          lastStatus,
          unconfirmed: 'resend',
        });

      await focus();

      expect(server.exchanges()).toEqual(['create', 'reply', 'create', 'reply']);
      expect(server.keys).toEqual([...ids, ...ids]);
      expect(await outbox()).toEqual([]);
      expect(listedBodies()).toEqual(['The root', 'an answer', 'a new thread']);
    },
  );

  test.each<[string, Answer]>([
    ['its request timed out', timedOut],
    ['a gateway ran out of time', appliedThen(htmlPage(504))],
    ['the server failed', appliedThen(refuse(500, 'INTERNAL_SERVER_ERROR'))],
  ])(
    'an edit that may have been saved because %s is read back, not written twice',
    async (_why, answer) => {
      const operationId = await queue(edit, 'corrected');
      server.next('edit', answer);
      await openWindow();
      expect(await recordOf(operationId)).toMatchObject({
        status: 'unknown',
        unconfirmed: 'read-back',
      });

      await focus();

      expect(server.exchanges()).toEqual(['edit', 'read']);
      expect(await outbox()).toEqual([]);
    },
  );

  test.each([create, reply])(
    'a $kind whose success cannot be read is read back, not sent twice',
    async ({ kind }) => {
      const operationId = await queue(
        { kind },
        'posted once',
        kind === 'create' ? { passage: 'hi' } : {},
      );
      server.next(kind, unreadable);
      await openWindow();
      expect(server.requests).toEqual([kind, 'list']);
      expect(await recordOf(operationId)).toMatchObject({
        status: 'unknown',
        unconfirmed: 'read-back',
        threadId: null,
      });
      expect(attachPendingCommentAnchor).not.toHaveBeenCalled();
      expect(releasePendingCommentAnchor).not.toHaveBeenCalled();

      await focus();

      expect(server.exchanges()).toEqual([kind, 'read']);
      expect(await outbox()).toEqual([]);
      if (kind === 'create') {
        const threadId = resourceIdFromUuid('commentThread', operationId);
        expect(attachPendingCommentAnchor).toHaveBeenCalledExactlyOnceWith(operationId, threadId);
        expect(releasePendingCommentAnchor).toHaveBeenCalledExactlyOnceWith(operationId);
      }
    },
  );

  test.each<[string, typeof create | typeof reply | typeof edit, () => void]>([
    ['a new thread that is gone', create, () => server.threads.clear()],
    [
      'a reply its thread does not carry',
      reply,
      () =>
        server.threads.set(
          'thread',
          threadOf('thread', messageOf('thread', 'someone-else', 'a queued reply')),
        ),
    ],
    [
      'an edit that later text replaced',
      edit,
      () => server.threads.set('thread', threadOf('thread', messageOf('thread', 'root', 'later'))),
    ],
  ])(
    '%s when it is read back stops as not on the server and is never sent over it',
    async (_what, operation, changed) => {
      const operationId = await queue(operation, undefined, { passage: 'hi' });
      server.next(operation.kind, unreadable);
      await openWindow();
      changed();

      await tryAgain(operationId);

      const record = await recordOf(operationId);
      expect(record).toMatchObject({ status: 'unknown', parked: 'absent' });
      expect(record?.unconfirmed).toBeUndefined();
      expect(releasePendingCommentAnchor).not.toHaveBeenCalled();
      await nothingMoreIsSent();
      expect(server.exchanges()).toEqual([operation.kind, 'read']);
    },
  );

  test('a read-back the server refuses leaves the comment unconfirmed, not failed', async () => {
    const operationId = await queue(reply);
    server.next('reply', unreadable);
    server.always('read', refuse(403, 'FORBIDDEN'));
    await openWindow();

    await tryAgain(operationId);

    expect(await recordOf(operationId)).toMatchObject({
      status: 'unknown',
      unconfirmed: 'read-back',
      lastStatus: 403,
    });
    expect(server.writes()).toEqual(['reply']);
  });

  test('a reply sent again after a lost answer and then refused is read back, not sent a third time', async () => {
    const operationId = await queue(reply);
    server.next(
      'reply',
      () => Promise.reject(new TypeError('Failed to fetch')),
      refuse(404, 'NOT_FOUND'),
    );
    await openWindow();
    await tryAgain(operationId);
    expect(await recordOf(operationId)).toMatchObject({
      status: 'unknown',
      unconfirmed: 'read-back',
      lastStatus: 404,
    });

    await tryAgain(operationId);

    expect(await recordOf(operationId)).toMatchObject({ status: 'unknown', parked: 'absent' });
    expect(server.exchanges()).toEqual(['reply', 'reply', 'read']);
  });

  test.each([
    ['FORBIDDEN', 403],
    ['NOT_FOUND', 404],
    ['CONFLICT', 409],
    ['PAYLOAD_TOO_LARGE', 413],
    ['UNSUPPORTED_MEDIA_TYPE', 415],
  ])(
    'a comment refused with %s fails for good, keeps its text and lets go of its highlight',
    async (code, status) => {
      const operationId = await queue(create, 'refused', { passage: 'hi' });
      server.always('create', refuse(status, code));

      await openWindow();
      await nothingMoreIsSent();

      expect(await recordOf(operationId)).toMatchObject({
        status: 'failed',
        attempts: 1,
        lastStatus: status,
        displayDraft: { body: 'refused' },
      });
      expect(server.writes()).toEqual(['create']);
      expect(releasePendingCommentAnchor).toHaveBeenCalledExactlyOnceWith(operationId);
      expect(attachPendingCommentAnchor).not.toHaveBeenCalled();
    },
  );

  test('an edit of someone else’s message fails as theirs', async () => {
    const operationId = await queue(edit, 'my edit');
    const data = {
      type: 'urn:openknowledge:error:comments-forbidden',
      reason: 'not_author',
      retryable: false,
      reasons: ['not_author'],
    };
    server.next('edit', refuse(403, 'FORBIDDEN', {}, data));

    await openWindow();

    expect(await recordOf(operationId)).toMatchObject({
      status: 'failed',
      lastRefusal: 'not-author',
      displayDraft: { body: 'my edit' },
    });
    expect(server.bodies()).toEqual(['The root']);
  });

  test('a comment this app would not even send fails without a request', async () => {
    const operationId = await queue(reply);
    setBrowserBrainId('p'.repeat(201));

    await openWindow();

    expect(await recordOf(operationId)).toMatchObject({ status: 'failed', lastStatus: 400 });
    expect(server.requests).toEqual([]);
  });

  test('an edit the server says it did not save is sent again without a read', async () => {
    const operationId = await queue(edit, 'corrected');
    server.next('edit', unavailable);
    await openWindow();
    expect((await recordOf(operationId))?.unconfirmed).toBeUndefined();

    await focus();

    expect(server.exchanges()).toEqual(['edit', 'edit']);
    expect(await outbox()).toEqual([]);
  });

  test('an edit an earlier build may have sent is read back before it is sent', async () => {
    const operationId = await queue(edit, 'corrected');
    server.threads.set('thread', threadOf('thread', messageOf('thread', 'root', 'corrected')));
    await change(operationId, ({ attemptMarkers: _markers, ...earlier }) => ({
      ...earlier,
      status: 'unknown',
      attempts: 1,
      lastStatus: 504,
    }));

    await openWindow();

    expect(server.exchanges()).toEqual(['read']);
    expect(await outbox()).toEqual([]);
  });

  test('a brain out of storage stops the comment, across a reload, until it is tried again under the same key', async () => {
    const operationId = await queue(reply, 'must survive');
    server.always('reply', refuse(507, 'INSUFFICIENT_STORAGE'));
    const leave = await openWindow();
    expect(await recordOf(operationId)).toMatchObject({
      status: 'unknown',
      parked: 'retries',
      lastRefusal: 'project-storage-full',
      attempts: 1,
      lastStatus: 507,
      displayDraft: { body: 'must survive' },
    });
    await nothingMoreIsSent();
    leave();
    await openWindow();
    await nothingMoreIsSent();

    server.recover();
    await tryAgain(operationId);

    expect(server.keys).toEqual([operationId, operationId]);
    expect(await outbox()).toEqual([]);
    expect(server.bodies()).toEqual(['The root', 'must survive']);
  });
});

describe('when a comment that did not go through is tried again', () => {
  test('waits longer after each failure, stops after eight tries, and one more try is up to the person', async () => {
    const operationId = await queue(reply);
    server.always('reply', unavailable);
    await openWindow();
    const waits: number[] = [];
    for (let tries = 1; tries < 8; tries += 1) {
      const from = Date.now();
      waits.push(((await recordOf(operationId))?.nextAttemptAt ?? 0) - from);
      while (server.writes().length === tries && Date.now() < from + 2 * MINUTE) await elapse(500);
      expect(server.writes()).toHaveLength(tries + 1);
    }
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
    const stopped = await recordOf(operationId);
    expect(stopped).toMatchObject({ status: 'unknown', parked: 'retries', attempts: 8 });
    expect(stopped?.unconfirmed).toBeUndefined();
    await nothingMoreIsSent();

    server.recover();
    await tryAgain(operationId);

    expect(await outbox()).toEqual([]);
  });

  test.each<[string, typeof reply | typeof edit, () => void, Partial<CommentOutboxRecord>]>([
    [
      'may have been posted each time stops as unconfirmed',
      reply,
      () => server.always('reply', refuse(500, 'INTERNAL_SERVER_ERROR')),
      { status: 'unknown', parked: 'retries', attempts: 8, unconfirmed: 'resend' },
    ],
    [
      'is paced each time stops too, rather than staying paused',
      reply,
      () => server.always('reply', refuse(429, 'TOO_MANY_REQUESTS')),
      { status: 'unknown', parked: 'retries', attempts: 8, lastStatus: 429 },
    ],
    [
      'can never be read back stops as unconfirmed, having been sent once',
      edit,
      () => {
        server.next('edit', refuse(500, 'INTERNAL_SERVER_ERROR'));
        server.always('read', unavailable);
      },
      { status: 'unknown', parked: 'retries', attempts: 8, unconfirmed: 'read-back' },
    ],
  ])('a comment that %s', async (_what, operation, arrange, stopped) => {
    const operationId = await queue(operation);
    arrange();
    await openWindow();

    await elapse(10 * MINUTE);

    expect(await recordOf(operationId)).toMatchObject(stopped);
    if (operation.kind === 'edit') expect(server.writes()).toEqual(['edit']);
    else expect(server.writes()).toHaveLength(8);
    await nothingMoreIsSent();
  });

  test('an edit whose eighth try may have been saved is read back once before it stops', async () => {
    const operationId = await queue(edit);
    await change(operationId, (record) => ({ ...record, status: 'unknown', attempts: 8 }));
    server.always('edit', refuse(500, 'INTERNAL_SERVER_ERROR'));
    server.always('read', unavailable);
    await openWindow();
    const read = await recordOf(operationId);
    expect(read).toMatchObject({ unconfirmed: 'read-back', attempts: 9 });
    expect(read?.parked).toBeUndefined();

    await tryAgain(operationId);

    expect(await recordOf(operationId)).toMatchObject({
      unconfirmed: 'read-back',
      parked: 'retries',
    });
    expect(server.exchanges()).toEqual(['edit', 'read']);
  });

  test('coming back to the window, or online, tries at once and uses up no try', async () => {
    const operationId = await queue(reply);
    server.always('reply', unavailable);
    await openWindow();

    for (let returns = 1; returns <= 9; returns += 1) {
      await focus();
      expect(server.writes()).toHaveLength(1 + returns);
    }
    await focus('online');
    expect(server.writes()).toHaveLength(11);

    expect(await recordOf(operationId)).toMatchObject({ status: 'unknown', attempts: 1 });
  });

  test('Try again sends now instead of waiting out the pause, also while another comment is still being looked up', async () => {
    await queue(reply, 'posted');
    const operationId = await queue(edit, 'corrected');
    await change(operationId, (record) => ({ ...record, attempts: 5 }));
    server.next('edit', unavailable);
    const showList = server.hold('list');
    await openWindow();
    const wait = ((await recordOf(operationId))?.nextAttemptAt ?? 0) - Date.now();
    expect(wait).toBeGreaterThan(20_000);
    const askedAt = Date.now();

    await tryAgain(operationId);

    expect(Date.now()).toBe(askedAt);
    expect(server.writes()).toEqual(['reply', 'edit', 'edit']);
    showList();
    await settle();
  });

  test.each<[string, number, HeadersInit, number]>([
    ['TOO_MANY_REQUESTS', 429, { 'retry-after': '30' }, 30_000],
    ['SERVICE_UNAVAILABLE', 503, { 'retry-after': '30' }, 30_000],
    ['TOO_MANY_REQUESTS', 429, {}, 1_000],
    ['SERVICE_UNAVAILABLE', 503, { 'retry-after': '600' }, 600_000],
    ['SERVICE_UNAVAILABLE', 503, { 'retry-after': '2592000' }, 2_592_000_000],
    ['SERVICE_UNAVAILABLE', 503, { 'retry-after': '9'.repeat(30) }, Number.POSITIVE_INFINITY],
  ])(
    '%s (%i, %o) holds every comment, one queued later included, for the whole wait and uses up no try',
    async (code, status, headers, wait) => {
      const first = await queue(reply, 'first');
      await queue(reply, 'second');
      server.next('reply', refuse(status, code, headers));
      await openWindow();
      expect(await recordOf(first)).toMatchObject({
        status: status === 429 ? 'blocked' : 'unknown',
        lastStatus: status,
      });
      const answeredAt = Date.now();
      await queue(reply, 'later');

      for (let returns = 0; returns < 9; returns += 1) await focus();
      await focus('online');
      await tryAgain(first);
      expect(server.writes()).toEqual(['reply']);
      expect((await outbox()).map(({ attempts }) => attempts).sort()).toEqual([0, 0, 1]);
      await elapse(Math.min(wait, 2 * MINUTE) - 1);
      expect(server.writes()).toEqual(['reply']);
      expect(page.longest).toBeLessThanOrEqual(MINUTE);

      vi.setSystemTime(Math.min(answeredAt + wait, Number.MAX_SAFE_INTEGER / 2));
      await focus();
      if (wait === Number.POSITIVE_INFINITY) {
        expect(server.writes()).toEqual(['reply']);
        return;
      }
      expect(server.writes()).toEqual(['reply', 'reply', 'reply', 'reply']);
      expect(await outbox()).toEqual([]);
    },
  );
});

describe('a comment and who is signed in', () => {
  test('a 401 ends the round before the next one is sent, and holds the refused one until the window comes back', async () => {
    const first = await queue(reply, 'first');
    const second = await queue(reply, 'second');
    server.next('reply', unauthorized);

    await openWindow();
    const refused = { status: 'blocked', lastStatus: 401, attempts: 1 };
    expect(server.writes()).toEqual(['reply']);
    expect(await recordOf(first)).toMatchObject(refused);
    expect(await recordOf(second)).toMatchObject({ status: 'queued', attempts: 0 });

    await elapse(4 * MINUTE);
    expect(await outbox()).toMatchObject([refused]);
    expect(server.bodies()).toEqual(['The root', 'second']);
    await focus();

    expect(server.bodies()).toEqual(['The root', 'second', 'first']);
    expect(await outbox()).toEqual([]);
  });

  test.each<[string, (operationId: string) => Promise<void>]>([
    ['Try again', tryAgain],
    [
      'signing back in',
      async () => {
        reportBrainAccountChanged();
        settleAccountQuestion();
        await settle();
      },
    ],
  ])('%s sends one a 401 paused, even after its eighth try', async (_how, resume) => {
    const operationId = await queue(reply);
    await change(operationId, (record) => ({ ...record, status: 'unknown', attempts: 8 }));
    server.next('reply', unauthorized);
    await openWindow();
    const paused = await recordOf(operationId);
    expect(paused).toMatchObject({ status: 'blocked', lastStatus: 401 });
    expect(paused?.parked).toBeUndefined();

    await resume(operationId);

    expect(await outbox()).toEqual([]);
    expect(server.keys).toEqual([operationId, operationId]);
  });

  test('signing back in tries the paused ones only until one is refused again', async () => {
    for (const body of ['first', 'second']) {
      const operationId = await queue(reply, body);
      await change(operationId, (record) => ({
        ...record,
        status: 'blocked',
        attempts: 1,
        lastStatus: 401,
      }));
    }
    server.always('reply', unauthorized);
    await openWindow();
    expect(server.writes()).toEqual([]);

    reportBrainAccountChanged();
    settleAccountQuestion();
    await settle();

    expect(server.writes()).toEqual(['reply']);
  });

  test('signing back in while another comment is being sent sends the paused one as soon as that one is answered', async () => {
    const paused = await queue(reply, 'paused');
    await change(paused, (record) => ({
      ...record,
      status: 'blocked',
      attempts: 1,
      lastStatus: 401,
    }));
    await queue(reply, 'on its way');
    const answer = server.hold('reply');
    await openWindow();
    const restoredAt = Date.now();

    reportBrainAccountChanged();
    settleAccountQuestion();
    await settle();
    expect(server.writes()).toEqual(['reply']);
    answer();
    await settle();

    expect(Date.now()).toBe(restoredAt);
    expect(await outbox()).toEqual([]);
  });

  test('nothing is sent while it is unclear whose account this is, and all of it once that is settled', async () => {
    await queue(reply);
    reportBrainAccountChanged();

    await openWindow();
    await nothingMoreIsSent();
    expect(await outbox()).toMatchObject([{ status: 'queued', attempts: 0 }]);
    settleAccountQuestion();
    await settle();

    expect(server.writes()).toEqual(['reply']);
    expect(await outbox()).toEqual([]);
  });

  test('the question opening while a batch is sent holds what is behind, whether the one under way went through or not', async () => {
    const first = await queue(reply, 'first');
    const second = await queue(reply, 'second');
    server.next('reply', after(reportBrainAccountChanged, refuse(500, 'INTERNAL_SERVER_ERROR')));
    await openWindow();
    await nothingMoreIsSent();
    expect(await recordOf(first)).toMatchObject({ status: 'blocked', lastStatus: 500 });
    expect(await recordOf(second)).toMatchObject({ status: 'queued', attempts: 0 });

    server.next('reply', after(reportBrainAccountChanged, applied));
    settleAccountQuestion();
    await settle();
    expect(server.bodies()).toEqual(['The root', 'first']);
    expect(await recordOf(second)).toMatchObject({ status: 'queued', attempts: 0 });

    settleAccountQuestion();
    await settle();
    expect(server.bodies()).toEqual(['The root', 'first', 'second']);
    expect(await outbox()).toEqual([]);
  });

  test('a refusal that came back after the account changed and changed back is not the comment’s own', async () => {
    const operationId = await queue(reply);
    server.next(
      'reply',
      after(
        () => {
          reportBrainAccountChanged();
          settleAccountQuestion();
        },
        refuse(403, 'FORBIDDEN'),
      ),
    );

    await openWindow();

    expect(server.keys).toEqual([operationId, operationId]);
    expect(await outbox()).toEqual([]);
  });

  test('an edit that may have been saved while the question opened is read back once it is settled, also when that read failed', async () => {
    await queue(edit, 'corrected');
    server.next(
      'edit',
      after(reportBrainAccountChanged, appliedThen(refuse(500, 'INTERNAL_SERVER_ERROR'))),
    );
    server.next('read', after(reportBrainAccountChanged, unavailable));
    await openWindow();
    expect(await outbox()).toMatchObject([{ status: 'blocked', unconfirmed: 'read-back' }]);

    settleAccountQuestion();
    await settle();
    expect(await outbox()).toMatchObject([{ status: 'blocked', unconfirmed: 'read-back' }]);
    settleAccountQuestion();
    await settle();

    expect(server.exchanges()).toEqual(['edit', 'read', 'read']);
    expect(await outbox()).toEqual([]);
  });

  test('a comment the server refuses as another account’s waits until this page’s account is back', async () => {
    const brainId = 'abcdef01-2345-4234-8234-123456789012';
    const signedIn = { cookie: 'account-b' };
    const { window: usual } = globalThis;
    onTestFinished(() => void vi.stubGlobal('window', usual));
    vi.stubGlobal('window', page.newWindow(`/projects/${brainId}/`));
    switchBrainScope({ brainPath: `/projects/${brainId}` });
    setBrowserBrainId(brainId);
    bindBrowserBrainPrincipal(brainPrincipalFor('editor', 'account-a'));
    server = commentServer(`/projects/${brainId}/v1/brains/${brainId}/comments`);
    const worker: typeof fetch = async (url, init) => {
      const expected = new Headers(init?.headers).get('openknowledge-expected-principal-id');
      if (expected === null || expected === signedIn.cookie) return await server.fetch(url, init);
      server.requests.push('reply');
      return Response.json(
        { code: 'CONFLICT', message: 'Another account', data: { reason: 'principal_mismatch' } },
        { status: 409, headers: { 'openknowledge-auth-error': 'principal_mismatch' } },
      );
    };
    vi.stubGlobal('fetch', worker);
    window.fetch = worker;
    installClientFetchWrapper({
      onBrainAccountChanged: reportBrainAccountChanged,
      onBrainAuthorized: reportBrainSessionRestored,
      getBrainSessionRevision,
    });
    const operationId = await queue(reply);

    await openWindow();
    expect(brainAccountChangePending()).toBe(true);
    expect(await recordOf(operationId)).toMatchObject({ status: 'blocked', lastStatus: 409 });
    await nothingMoreIsSent();
    signedIn.cookie = 'account-a';
    settleAccountQuestion();
    await settle();

    expect(server.writes()).toEqual(['reply', 'reply']);
    expect(server.bodies()).toEqual(['The root', 'a queued reply']);
  });
});

describe('a comment that cannot be sent from here yet', () => {
  test.each<[string, () => void]>([
    [
      'the browser is back online',
      () => {
        vi.stubGlobal('navigator', { onLine: true });
        window.dispatchEvent(new Event('online'));
      },
    ],
    [
      'the server answers something, whatever the browser says',
      () => noteServerAnswered(beginServerExchange()),
    ],
  ])('offline it stays queued, and goes once %s', async (_when, reach) => {
    const { navigator } = globalThis;
    onTestFinished(() => void vi.stubGlobal('navigator', navigator));
    server.always('list', () => Promise.reject(new TypeError('Failed to fetch')));
    vi.stubGlobal('navigator', { onLine: false });
    window.dispatchEvent(new Event('offline'));
    await quiet();
    await queue(reply, 'written on the train');
    await openWindow();
    await elapse(3 * MINUTE);
    expect(server.writes()).toEqual([]);
    expect(await outbox()).toMatchObject([{ status: 'queued', attempts: 0 }]);

    server.recover();
    reach();
    await settle();

    expect(server.bodies()).toEqual(['The root', 'written on the train']);
    expect(server.writes()).toEqual(['reply']);
  });

  test('when the live connection is back, one whose sends failed goes at once, before its next try was due', async () => {
    const connection = { up: true };
    const channel = bindSystemChannel(() => connection.up);
    onTestFinished(channel.release);
    channel.live();
    await openWindow();
    connection.up = false;
    channel.lost();
    server.always('create', () => Promise.reject(new TypeError('Failed to fetch')));
    const operationId = await queue(create, 'written during the drop');
    await elapse(1_500);
    expect(server.writes()).toEqual(['create', 'create']);
    const due = (await recordOf(operationId))?.nextAttemptAt ?? 0;

    server.recover();
    connection.up = true;
    channel.live();
    await settle();

    expect(Date.now()).toBeLessThan(due);
    expect(server.writes()).toEqual(['create', 'create', 'create']);
    expect(await outbox()).toEqual([]);
  });

  test('a Cloud tab that does not know its brain yet sends nothing, uses up no try, and posts there once it does', async () => {
    const tab = showCloudTab();
    tab.away();
    await queue(reply, 'hello');
    await openWindow();
    await elapse(MINUTE);
    expect(server.requests).toEqual([]);
    expect(await outbox()).toMatchObject([{ status: 'unknown', lastStatus: null, attempts: 0 }]);

    tab.back();
    await focus();

    expect(server.paths[0]).toBe(`${server.comments}/thread/messages`);
    expect(server.bodies()).toEqual(['The root', 'hello']);
  });

  test.each<[string, (() => unknown) | null, ('current' | 'legacy')?]>([
    ['deletes a comment that never left this device', null],
    ['keeps a comment that was turned away for now', () => server.next('reply', unavailable)],
    [
      'keeps a refused comment after two disconnected retries',
      () => server.next('reply', unavailable),
      'current',
    ],
    [
      'keeps a refusal saved by an older app after two disconnected retries',
      () => server.next('reply', unavailable),
      'legacy',
    ],
    ['keeps a comment whose answer was lost', () => server.next('reply', lost)],
    ['keeps a comment that is still on its way', () => server.hold('reply')],
  ])('a sign-out %s', async (_what, sendOnReturn, retryFrom) => {
    const cloudServer =
      parseCloudServer(`https://${crypto.randomUUID()}.example.com`) ??
      expect.unreachable('the server parses');
    const account = { server: cloudServer, accountId: scope.principalId };
    scope = { ...scope, backendId: cloudServer };
    const tab = showCloudTab();
    tab.away();
    const operationId = await queue(reply, 'hello');
    const leave = await openWindow();
    if (sendOnReturn !== null) {
      tab.back();
      sendOnReturn();
    }
    await focus();
    expect(await recordOf(operationId)).toMatchObject({ attempts: 0 });
    expect(server.writes()).toEqual(sendOnReturn === null ? [] : ['reply']);
    if (retryFrom) {
      const refused = (await recordOf(operationId)) ?? expect.unreachable();
      expect(refused).toMatchObject({ lastStatus: 503, serverAnswered: true });
      if (retryFrom === 'legacy') {
        await changeStoredComment(operationId, ({ serverAnswered: _missing, ...older }) => older);
      }
      tab.away();
      let nextAttempt = refused.nextAttemptAt;
      for (let retry = 0; retry < 2; retry++) {
        await elapse(nextAttempt - Date.now());
        const offline = (await recordOf(operationId)) ?? expect.unreachable();
        expect(offline).toMatchObject({ attempts: 0, lastStatus: null, serverAnswered: true });
        expect(offline.nextAttemptAt).toBeGreaterThan(nextAttempt);
        nextAttempt = offline.nextAttemptAt;
      }
      expect(server.writes()).toEqual(['reply']);
    }
    leave();
    const asked = await listUnsentCommentPages(account);

    await purgeCommentDraftsForAccount(account);

    const kept = (await outbox()).map(({ operation }) => operation.operationId);
    expect({ asked, kept }).toEqual(
      sendOnReturn === null
        ? { asked: [{ docId: DOC }], kept: [] }
        : { asked: [], kept: [operationId] },
    );
  });

  test.each([
    ['the desktop app’s own process went away', showDesktopCloudBrain],
    ['a reloaded Cloud tab did not know its brain', showCloudTab],
  ])(
    'an edit that may have been saved is still read back, not written again, when %s in between',
    async (_what, show) => {
      const { away, back } = show();
      await openList();
      const operationId = await queue(edit, 'corrected');
      server.next('edit', appliedThen(refuse(500, 'INTERNAL_SERVER_ERROR')));
      const leave = await openWindow();
      leave();
      away();
      await openWindow();
      await focus();
      await vi.advanceTimersByTimeAsync(30_000);
      await settle();
      expect(await recordOf(operationId)).toMatchObject({
        lastStatus: null,
        unconfirmed: 'read-back',
      });
      expect(server.exchanges()).toEqual(['edit']);

      back();
      await elapse(2 * MINUTE);

      expect(server.exchanges()).toEqual(['edit', 'read']);
      expect(await outbox()).toEqual([]);
    },
  );

  test('an edit held back because the desktop app’s own process was away is sent when it returns, not read back', async () => {
    const app = showDesktopCloudBrain();
    app.away();
    const operationId = await queue(edit, 'corrected');
    await openWindow();
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    const held = await recordOf(operationId);
    expect(held).toMatchObject({ status: 'unknown', lastStatus: null });
    expect(held?.unconfirmed).toBeUndefined();
    expect(server.requests).toEqual([]);

    app.back();
    await elapse(2 * MINUTE);

    expect(server.exchanges()).toEqual(['edit']);
    expect(server.bodies()).toEqual(['corrected']);
  });

  test('an app too old for the server stops after the refusal, keeps the comment as it was, and an updated app sends it', async () => {
    const operationId = await queue(reply);
    await change(operationId, (record) => ({ ...record, attempts: 7, unconfirmed: 'resend' }));
    server.always(
      'reply',
      refuse(
        409,
        'CONFLICT',
        {},
        {
          reason: 'client-outdated',
          minAppVersion: '0.88.0',
          appVersion: '0.87.0',
        },
      ),
    );
    const leave = await openWindow();
    const kept = { attempts: 7, lastStatus: 409, unconfirmed: 'resend' };
    const refused = await recordOf(operationId);
    expect(refused).toMatchObject({ status: 'blocked', ...kept });
    expect(refused?.claim).toBeUndefined();
    await nothingMoreIsSent();
    await tryAgain(operationId);
    await nothingMoreIsSent();
    expect(await recordOf(operationId)).toMatchObject({ status: 'unknown', ...kept });
    expect(server.writes()).toEqual(['reply']);

    leave();
    server.recover();
    await openWindow();

    expect(server.keys).toEqual([operationId, operationId]);
    expect(await outbox()).toEqual([]);
  });

  test('once the app is known to need an update nothing goes to the cloud, while a brain on this computer still gets its comments', async () => {
    await queue(reply);
    reportAppUpdateRequired({
      source: 'release-floor',
      appVersion: '0.84.1-cloud.1861',
      minAppVersion: '0.85.0',
    });
    const leave = await openWindow();
    await nothingMoreIsSent();
    expect(await outbox()).toMatchObject([{ status: 'queued', attempts: 0 }]);
    leave();

    const brainId =
      parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
      expect.unreachable('the brain id parses');
    enterBrain({ brain: { host: 'device', brainId }, server: 'http://localhost:4000' });
    await openWindow();

    expect(server.writes()).toEqual(['reply']);
    expect(server.bodies()).toEqual(['The root', 'a queued reply']);
  });

  test('storage that fails is reported once, tried again after a growing pause, and the comment then goes', async () => {
    await queue(reply, 'kept while storage is down');
    const { indexedDB: storage } = globalThis;
    const restore = () => void vi.stubGlobal('indexedDB', storage);
    onTestFinished(restore);
    vi.stubGlobal('indexedDB', undefined);
    await openWindow();
    const pauses: number[] = [];
    while (pauses.length < 3) {
      pauses.push(Math.max(...page.due.values()) - Date.now());
      await elapse(pauses.at(-1) ?? 0);
    }
    expect(pauses).toEqual([1_000, 2_000, 4_000]);
    const reports = vi
      .mocked(console.warn)
      .mock.calls.filter(([line]) => String(line).includes('could not be read or saved'));
    expect(reports).toEqual([[expect.any(String), { stage: 'open', failure: 'unavailable' }]]);
    expect(server.requests).toEqual([]);

    restore();
    await elapse(10_000);

    expect(server.bodies()).toEqual(['The root', 'kept while storage is down']);
  });
});

describe('a comment and the brain it was written in', () => {
  function leaveForAnotherBrain(leave: () => void): void {
    leave();
    switchBrainScope({ brainPath: '/projects/brain-b' });
    setBrowserBrainId('brain-b');
  }

  async function comeBack(): Promise<void> {
    switchBrainScope({ brainPath: null });
    setBrowserBrainId(null);
    await openList();
    await openWindow();
  }

  test('leaving the brain before the comment is sent sends nothing anywhere and uses up no try', async () => {
    const operationId = await queue(create, 'for brain a', { passage: 'hi' });
    let leave = () => {};
    const stop = subscribeCommentDraftChanges(() => {
      stop();
      leaveForAnotherBrain(leave);
    });
    onTestFinished(stop);
    leave = startOutbox();
    await settle();
    expect(server.paths).toEqual([]);
    const left = await recordOf(operationId);
    expect(left).toMatchObject({ status: 'unknown', anchorState: 'pending', attempts: 0 });
    expect(left?.claim).toBeUndefined();
    expect(releasePendingCommentAnchor).not.toHaveBeenCalled();

    await comeBack();

    expect(server.paths[0]).toBe(LOCAL_COMMENTS);
    expect(server.keys).toEqual([operationId]);
  });

  test.each([
    ['a new comment is sent again under its key', create, ['create', 'create']],
    ['a reply is sent again under its key', reply, ['reply', 'reply']],
    ['an edit that was saved is read back', edit, ['edit', 'read']],
  ] as const)(
    'leaving the brain while the request is out cuts it, and %s on the way back',
    async (_what, operation, exchanges) => {
      const operationId = await queue(operation, 'for brain a');
      let leave = () => {};
      server.next(
        operation.kind,
        after(() => leaveForAnotherBrain(leave), applied),
      );
      leave = startOutbox();
      await settle();
      const left = await recordOf(operationId);
      expect(left).toMatchObject({
        status: 'unknown',
        attempts: 1,
        unconfirmed: operation.kind === 'edit' ? 'read-back' : 'resend',
      });
      expect(left?.claim).toBeUndefined();
      const sent = [...server.exchanges()];

      await comeBack();

      expect([...sent, ...server.exchanges()]).toEqual(exchanges);
      expect(server.paths.every((path) => path.startsWith(LOCAL_COMMENTS))).toBe(true);
      expect(await outbox()).toEqual([]);
    },
  );
});

describe('a comment an earlier build filed under the Git branch of its day', () => {
  const branches = ['a', 'b', undefined];

  test('is sent once whatever the branch, as is every other one waiting for the page', async () => {
    const ids: string[] = [];
    for (const branch of branches)
      ids.push(await queueComment({ ...scope, branch }, create, `under ${branch}`));
    expect((await outbox()).map(({ operation }) => operation.payload.body)).toEqual(
      branches.map((branch) => `under ${branch}`),
    );

    await openWindow();
    await openWindow();
    await focus();

    expect(server.keys).toEqual(ids);
    await openList();
    await focus();
    expect(await outbox()).toEqual([]);
    expect(server.writes()).toEqual([]);
  });

  test('is never sent by itself if it is an edit, and is once you save it again', async () => {
    const operationId = await queueComment({ ...scope, branch: 'a' }, edit, 'an old edit');
    server.next('read', unavailable);
    await openList();

    await openWindow();
    await elapse(MINUTE);

    expect(server.writes()).toEqual([]);
    expect(listedBodies()).toEqual(['The root']);
    expect(await recordOf(operationId)).toMatchObject({ status: 'unknown', parked: 'absent' });

    server.next('edit', unavailable);
    await tryAgain(operationId);
    await elapse(MINUTE);

    expect(server.writes()).toEqual(['edit', 'edit']);
    expect(listedBodies()).toEqual(['an old edit']);
    expect(await outbox()).toEqual([]);
  });

  test('is done if it is an edit that the comment already shows', async () => {
    await queueComment({ ...scope, branch: 'a' }, edit, 'an old edit');
    server.threads.set('thread', threadOf('thread', messageOf('thread', 'root', 'an old edit')));
    await openList();

    await openWindow();

    expect(server.writes()).toEqual([]);
    expect(await outbox()).toEqual([]);
  });

  test('stays beside a later edit of the same text until you decide', async () => {
    const first = await queueComment({ ...scope, branch: 'b' }, edit, 'the first edit');
    const editsMessage = (messageId: string) =>
      changeStoredComment(first, (stored) => ({
        ...stored,
        operation: { ...(stored.operation as object), messageId },
      }));
    await editsMessage('another');
    await elapse(1_000);
    const later = await queueComment({ ...scope, branch: 'a' }, edit, 'the later edit');
    await editsMessage('root');
    await openList();

    await openWindow();

    expect(server.writes()).toEqual([]);
    expect(await outbox()).toMatchObject([{ parked: 'absent' }, { parked: 'absent' }]);

    await tryAgain(later);

    expect(listedBodies()).toEqual(['the later edit']);
    expect(await outbox()).toMatchObject([
      { operation: { payload: { body: 'the first edit' } }, parked: 'absent' },
    ]);
  });

  test('waits out a pause the server asked for on any branch', async () => {
    const operationId = await queueComment({ ...scope, branch: 'a' }, reply);
    await holdCommentOutbox(
      await openCommentDraftSession({ ...scope, branch: 'b' }),
      Date.now() + MINUTE,
    );
    await openWindow();
    await focus();
    expect(server.keys).toEqual([]);

    await elapse(MINUTE);

    expect(server.keys).toEqual([operationId]);
  });
});

describe('two windows and one outbox', () => {
  test('each comment is sent once, whichever window takes it', async () => {
    const ids = [await queue(create, 'first'), await queue(reply, 'second')];
    const answers = [server.hold('create'), server.hold('reply')];
    await openWindow();
    await openWindow();
    await focus();
    expect(server.writes()).toHaveLength(2);
    expect((await outbox()).map(({ attempts }) => attempts)).toEqual([1, 1]);

    for (const answer of answers) answer();
    await settle();

    expect(server.writes()).toHaveLength(2);
    expect([...server.keys].sort()).toEqual([...ids].sort());
    expect(await outbox()).toEqual([]);
  });

  test('a window leaves alone what another is still sending', async () => {
    const operationId = await queue(edit, 'corrected');
    const answer = server.hold('edit');
    await openWindow();
    await openWindow();
    await focus();
    await elapse(10_000);
    expect(server.exchanges()).toEqual(['edit']);
    expect(await recordOf(operationId)).toMatchObject({ status: 'attempting', attempts: 1 });

    answer();
    await settle();

    expect(server.exchanges()).toEqual(['edit']);
    expect(await outbox()).toEqual([]);
  });

  test('an edit whose window closed before it could note the answer is read back once that window has clearly gone, and not before', async () => {
    const operationId = await queue(edit, 'corrected');
    server.threads.set('thread', threadOf('thread', messageOf('thread', 'root', 'corrected')));
    await change(
      operationId,
      (record) =>
        stepOutboxRecord(record, {
          kind: 'claimed',
          holder: 'a window that closed',
          until: Date.now() + 90_000,
          counted: true,
          check: 'read-back',
        }).next,
    );

    await openWindow();
    await elapse(89_000);
    expect(server.requests).toEqual([]);
    await elapse(2_000);

    expect(server.exchanges()).toEqual(['read']);
    expect(await outbox()).toEqual([]);
  });

  test('an answer that comes after another window took over changes nothing', async () => {
    const operationId = await queue(edit, 'corrected');
    const answerFirst = server.hold('edit');
    await openWindow();
    const answerRead = server.hold('read');
    vi.setSystemTime(Date.now() + 91_000);
    await openWindow();
    expect(server.exchanges()).toEqual(['edit', 'read']);

    answerFirst(unavailable);
    await settle();
    expect(await recordOf(operationId)).toMatchObject({ status: 'attempting' });
    server.threads.set('thread', threadOf('thread', messageOf('thread', 'root', 'corrected')));
    answerRead();
    await settle();

    expect(server.exchanges()).toEqual(['edit', 'read']);
    expect(await outbox()).toEqual([]);
  });

  test('coming back while one is being sent starts another round as soon as it ends', async () => {
    const waiting = await queue(create, 'waiting');
    await change(waiting, (record) => ({
      ...record,
      status: 'unknown',
      attempts: 1,
      nextAttemptAt: Date.now() + 600_000,
    }));
    await queue(reply, 'due');
    const answer = server.hold('reply');
    await openWindow();
    const returnedAt = Date.now();
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('focus'));

    answer(unavailable);
    await settle();

    expect(Date.now()).toBe(returnedAt);
    expect(server.writes()).toHaveLength(3);
    expect(await outbox()).toEqual([]);
  });

  test('one removed while another is being sent is never posted', async () => {
    await queue(reply, 'first');
    const second = await queue(reply, 'removed meanwhile');
    const answer = server.hold('reply');
    await openWindow();
    await change(second, () => null);
    answer();
    await settle();

    expect(server.bodies()).toEqual(['The root', 'first']);
    expect(server.writes()).toEqual(['reply']);
  });
});

test('a queued comment this build cannot read is reported once and does not keep back the next', async () => {
  const broken = await queue(reply, 'from a later build');
  await changeStoredComment(broken, (stored) => ({
    ...stored,
    operation: { operationId: broken, kind: 'nonsense' },
  }));
  const operationId = await queue(reply, 'readable');

  await openWindow();
  await focus();

  expect(server.keys).toEqual([operationId]);
  expect(server.keys).not.toContain(broken);
  expect(
    vi
      .mocked(console.warn)
      .mock.calls.filter(([line]) => line === '[comments] queued comment this build cannot read'),
  ).toHaveLength(1);
});

describe('a posted comment until its list shows it', () => {
  const posted = (threadId = 'thread') => ({
    status: 'confirmed',
    threadId,
    displayDraft: { body: 'kept until listed' },
  });

  test('a new thread shows in its list at once, and the comment is kept while that list cannot be read and is never posted again', async () => {
    const operationId = await queue(create, 'kept until listed');
    const threadId = resourceIdFromUuid('commentThread', operationId);
    const answer = server.hold('list');
    server.always('list', unavailable);
    const close = await openWindow();
    expect(await recordOf(operationId)).toMatchObject({ ...posted(threadId), attempts: 1 });
    expect(listedBodies()).toEqual(['The root', 'kept until listed']);
    answer(unavailable);
    await settle();
    expect(await recordOf(operationId)).toMatchObject({ ...posted(threadId), lastStatus: 503 });
    expect(listedBodies()).toContain('kept until listed');
    close();
    expect(listedBodies()).toEqual(['The root']);
    await openWindow();

    await elapse(10 * MINUTE);
    expect(await recordOf(operationId)).toMatchObject({
      ...posted(threadId),
      parked: 'retries',
      attempts: 8,
      lastStatus: 503,
    });
    await nothingMoreIsSent();
    server.recover();
    await tryAgain(operationId);

    expect(await outbox()).toEqual([]);
    expect(server.writes()).toEqual(['create']);
    expect(listedBodies()).toEqual(['The root', 'kept until listed']);
  });

  test('a list that asks to sign in is not asked again by itself, not even when a sign-out is called off', async () => {
    const operationId = await queue(reply, 'kept until listed');
    server.next('list', unauthorized);
    await openWindow();
    const stopped = { ...posted(), parked: 'retries', attempts: 1, lastStatus: 401 };
    expect(await recordOf(operationId)).toMatchObject(stopped);

    await elapse(3 * MINUTE);
    beginBrainSessionSignOut();
    cancelBrainSessionSignOut();
    await settle();
    expect(server.requests).toEqual(['reply', 'list']);
    expect(await recordOf(operationId)).toMatchObject(stopped);
    await tryAgain(operationId);

    expect(await outbox()).toEqual([]);
    expect(server.writes()).toEqual(['reply']);
  });

  test('a list that lags behind the server keeps it, while the thread itself says it is there', async () => {
    const operationId = await queue(reply, 'kept until listed');
    const before = [...server.threads.values()];
    await openList(null);
    server.always('list', (apply, url) =>
      url.searchParams.has('documentId')
        ? apply()
        : Response.json({ items: before, nextCursor: null }),
    );
    await openWindow();
    expect(server.exchanges()).toEqual(['reply', 'read']);
    const kept = await recordOf(operationId);
    expect(kept).toMatchObject({ ...posted(), lastStatus: 200 });
    expect(kept?.claim).toBeUndefined();
    expect(kept?.nextAttemptAt).toBeGreaterThan(Date.now());
    expect([listedBodies(), listedBodies(null)]).toEqual([
      ['The root', 'kept until listed'],
      ['The root'],
    ]);

    server.recover();
    await elapse(5_000);

    expect(await outbox()).toEqual([]);
    expect(listedBodies(null)).toEqual(['The root', 'kept until listed']);
    expect(server.writes()).toEqual(['reply']);
  });

  test('an edit stays until its list carries the new text', async () => {
    await queue(edit, 'corrected');
    const before = [...server.threads.values()];
    server.next('list', () => Response.json({ items: before, nextCursor: null }));
    await openWindow();
    expect(await outbox()).toMatchObject([{ status: 'confirmed', lastStatus: 200 }]);

    await elapse(5_000);

    expect(await outbox()).toEqual([]);
    expect(listedBodies()).toEqual(['corrected']);
    expect(server.writes()).toEqual(['edit']);
  });

  test.each<[string, typeof create | typeof reply | typeof edit, () => void, RegExp, string]>([
    [
      'whose thread was deleted',
      create,
      () => server.threads.clear(),
      /no longer on the server/,
      'not-found',
    ],
    [
      'whose message was deleted',
      reply,
      () => server.threads.set('thread', threadOf('thread', messageOf('thread', 'root', 'x'))),
      /no longer on the server/,
      'list-stale',
    ],
    [
      'whose text was replaced',
      edit,
      () => server.threads.set('thread', threadOf('thread', messageOf('thread', 'root', 'x'))),
      /replaced by later text/,
      'list-stale',
    ],
  ])(
    'one %s before the list was read is let go, and why is noted',
    async (_what, operation, changed, note, reason) => {
      const steps = traceSteps();
      const operationId = await queue(operation, 'gone again', { passage: 'hi' });
      server.next(operation.kind, (apply) => {
        const answered = apply();
        changed();
        return answered;
      });

      await openWindow();

      expect(await outbox()).toEqual([]);
      expect(listedBodies()).not.toContain('gone again');
      expect(steps('outbox_record').at(-1)).toEqual(['gone', 'posted:list', 'gone']);
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringMatching(note),
        expect.objectContaining({ operationId, kind: operation.kind, reason }),
      );
      expect(server.writes()).toEqual([operation.kind]);
      if (operation.kind === 'create')
        expect(releasePendingCommentAnchor).toHaveBeenCalledExactlyOnceWith(operationId);
    },
  );

  test('one another window already let go is not noted as gone by this one', async () => {
    const steps = traceSteps();
    const operationId = await queue(create, 'removed elsewhere');
    const answer = server.hold('list');
    await openWindow();
    await change(operationId, () => null);
    answer(() => Response.json({ items: [], nextCursor: null }));
    server.threads.clear();
    await settle();

    expect(console.warn).not.toHaveBeenCalledWith(
      expect.stringMatching(/no longer on the server/),
      expect.anything(),
    );
    expect(steps('outbox_record').at(-1)).toEqual(['applied', 'sending', 'posted:list']);
    expect(releasePendingCommentAnchor).toHaveBeenCalledExactlyOnceWith(operationId);
  });

  test('with no list open it waits without asking, and goes once its own document’s list is opened, never for the whole brain’s', async () => {
    switchBrainScope({ brainPath: null });
    await queue(reply, 'kept until listed');
    await openWindow();
    await elapse(3 * MINUTE);
    expect(server.requests).toEqual(['reply']);
    expect(await outbox()).toMatchObject([posted()]);

    const asked: (string | null)[] = [];
    server.always('list', (apply, url) => {
      asked.push(url.searchParams.get('documentId'));
      return apply();
    });
    await openList('doc-another');
    expect(await outbox()).toMatchObject([posted()]);
    await openList();

    expect(await outbox()).toEqual([]);
    expect(new Set(asked)).toEqual(new Set(['doc-another', DOC]));
  });

  test('two windows look it up once between them, and one that closes meanwhile hands it back', async () => {
    const operationId = await queue(reply, 'kept until listed');
    const answer = server.hold('list');
    const closers = [await openWindow(), await openWindow()];
    expect(server.requests).toEqual(['reply', 'list']);
    const claimed = await recordOf(operationId);
    expect(claimed).toMatchObject({
      ...posted(),
      attempts: 1,
      claim: { holder: expect.any(String) },
    });

    for (const close of closers) close();
    await quiet();
    expect((await recordOf(operationId))?.claim).toEqual(claimed?.claim);
    answer();
    await quiet();

    const handedBack = await recordOf(operationId);
    expect(handedBack).toMatchObject({ ...posted(), attempts: 1 });
    expect(handedBack?.claim).toBeUndefined();
    expect(server.requests).toEqual(['reply', 'list']);
  });

  test('looking it up holds nothing else back: a comment written meanwhile goes at once', async () => {
    await queue(create, 'first');
    const answer = server.hold('list');
    await openWindow();

    await queue(create, 'second');
    await settle();

    expect(server.writes()).toEqual(['create', 'create']);
    answer();
    await settle();
  });

  test('a look that breaks off is reported with its comment and tried again, without putting off another comment’s earlier turn', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const waiting = await queue(reply, 'due shortly');
    await change(waiting, (record) => ({
      ...record,
      status: 'unknown',
      attempts: 1,
      lastStatus: 503,
      nextAttemptAt: Date.now() + 2_500,
    }));
    const operationId = await queue(create, 'kept until listed');
    const answer = server.hold('list');
    await openWindow();
    await elapse(2_000);
    answer(
      after(() => {
        refusedDatabases = 1;
      }, applied),
    );
    await settle();
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining('checking a posted comment'),
      expect.objectContaining({
        operationId,
        kind: 'create',
        failures: 1,
        error: expect.any(DOMException),
      }),
    );
    expect(server.writes()).toEqual(['create']);

    await elapse(500);
    expect(server.writes()).toEqual(['create', 'reply']);
    await elapse(5_000);

    expect(await outbox()).toEqual([]);
    expect(server.writes()).toEqual(['create', 'reply']);
  });
});

describe('the passage a comment is about', () => {
  test('is marked once the comment is posted, before the list is asked, and then let go', async () => {
    const operationId = await queue(create, 'about hi', { passage: 'hi' });
    server.next('create', async (apply) => {
      const thread = { ...(await apply().json()), status: 'archived' };
      server.threads.set(thread.id, thread);
      return Response.json(thread);
    });
    const answer = server.hold('list');

    await openWindow();

    const threadId = resourceIdFromUuid('commentThread', operationId);
    expect(attachPendingCommentAnchor).toHaveBeenCalledExactlyOnceWith(operationId, threadId);
    expect(releasePendingCommentAnchor).not.toHaveBeenCalled();
    answer();
    await settle();
    expect(releasePendingCommentAnchor).toHaveBeenCalledExactlyOnceWith(operationId);
    expect(server.requests).toEqual(['create', 'list']);
  });

  test('is let go when the page takes no marks any more by the time the comment is posted', async () => {
    await queue(create, 'about hi', { passage: 'hi' });
    vi.mocked(attachPendingCommentAnchor).mockReturnValue('read-only');

    await openWindow();

    expect(attachPendingCommentAnchor).toHaveBeenCalledOnce();
    expect(await outbox()).toEqual([]);
  });

  test('is not marked for a comment written where the page takes no marks', async () => {
    const operationId = await queue(create, 'about hi', { passage: 'hi', writesMark: false });
    expect(await recordOf(operationId)).toMatchObject({ anchor: { text: 'hi' } });

    await openWindow();

    expect(attachPendingCommentAnchor).not.toHaveBeenCalled();
    expect(await outbox()).toEqual([]);
  });

  test.each(['marked', 'read-only'] as const)(
    'held by another window waits for that window, which finds the page %s and lets the comment go',
    async (outcome) => {
      const operationId = await queue(create, 'about hi', { passage: 'hi' });
      vi.mocked(attachPendingCommentAnchor).mockReturnValue('missing');
      await openWindow();
      expect(await recordOf(operationId)).toMatchObject({
        status: 'confirmed',
        anchorState: 'pending',
      });

      vi.mocked(attachPendingCommentAnchor).mockReturnValue(outcome);
      await focus();

      expect(attachPendingCommentAnchor).toHaveBeenLastCalledWith(
        operationId,
        resourceIdFromUuid('commentThread', operationId),
      );
      expect(await outbox()).toEqual([]);
      expect(server.requests).toEqual(['create', 'list']);
    },
  );

  test('that no window holds any more is given up after a short wait, without a word to the server', async () => {
    await queue(create, 'about hi', { passage: 'hi' });
    vi.mocked(attachPendingCommentAnchor).mockReturnValue('missing');
    await openWindow();

    await elapse(5_000);
    expect(await outbox()).toHaveLength(1);
    expect(server.requests).toEqual(['create']);
    await elapse(10_000);

    expect(await outbox()).toEqual([]);
    expect(server.requests).toEqual(['create', 'list']);
  });
});

describe('a queued comment that asks an agent', () => {
  const CODEX = commentAgentMentionToken('codex-acp');
  const forCodex = {
    mentions: [{ kind: 'agent' as const, agentId: 'codex-acp', start: 0, end: 5 }],
  };

  function runAgentsInThisWindow() {
    const { leaveForAnotherBrain } = showDesktopCloudBrain();
    Object.assign(window, { okDesktop: { config: {}, agents: {} } });
    registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
    return { started: agentsStartedInShownBrain(), leaveForAnotherBrain };
  }

  function agentsStartedInShownBrain() {
    const client = getAgentThreadClient();
    const started: { agent: string; thread: string | undefined }[] = [];
    vi.spyOn(client, 'listThreads').mockResolvedValue([]);
    vi.spyOn(client, 'refreshThreads').mockResolvedValue([]);
    vi.spyOn(client.newChat, 'startOutsideComposer').mockReturnValue(null);
    vi.spyOn(client, 'createThread').mockImplementation(async (params) => {
      started.push({ agent: params.agent.id, thread: params.commentThreadId });
      const chat: ThreadInfo = {
        threadId: 'chat-1',
        agent: { source: 'registry', id: params.agent.id, name: params.agent.id },
        title: params.agent.id,
        status: 'ready',
        createdAt: 1,
        lastActivityAt: 1,
        lastSeq: -1,
      };
      return chat;
    });
    return started;
  }

  afterEach(reloadRegisteredAgentsFromStorage);

  test.each([create, reply])(
    'starts the agent when a $kind is posted, even while its list is still being read',
    async (operation) => {
      const { started } = runAgentsInThisWindow();
      await openList();
      const list = server.hold('list');
      const operationId = await queue(operation, 'Codex tighten this', forCodex);
      const thread =
        operation.kind === 'create' ? resourceIdFromUuid('commentThread', operationId) : 'thread';

      await openWindow();

      expect(await outbox()).toMatchObject([{ status: 'confirmed' }]);
      expect(started).toEqual([{ agent: 'codex-acp', thread }]);
      list();
      await focus();
      await focus();

      expect(await outbox()).toEqual([]);
      expect(started).toHaveLength(1);
    },
  );

  test('or follows one up is posted as written, also when its first answer was lost, and is listed before the agent is looked for', async () => {
    const { started } = runAgentsInThisWindow();
    server.threads.set(
      'thread',
      threadOf('thread', messageOf('thread', 'root', `${CODEX} tighten this`)),
    );
    await openList();
    await claimCommentAgentLaunch({
      threadId: 'thread',
      requestMessageId: 'root',
      agentId: 'codex-acp',
    });
    const read = server.hold('read');
    await queue(reply, 'Annual, please.');
    server.next('reply', lost);
    await openWindow();
    await focus();
    expect(await outbox()).toEqual([]);
    expect(server.bodies()).toEqual([`${CODEX} tighten this`, 'Annual, please.']);
    expect(started).toEqual([]);

    read();
    await settle();

    expect(started).toEqual([{ agent: 'codex-acp', thread: 'thread' }]);
    expect(server.writes()).toEqual(['reply', 'reply']);
  });

  test('starts the agent in the brain where it was written, also when you switch brains right after', async () => {
    const { started, leaveForAnotherBrain } = runAgentsInThisWindow();
    const written = brainStorageScope();
    const operationId = await queue(create, 'Codex tighten this', forCodex);
    let startedThere: typeof started | undefined;
    const close = startOutbox();
    const stop = subscribeCommentDraftChanges(() => {
      if (server.writes().length === 0) return;
      stop();
      close();
      leaveForAnotherBrain();
      startedThere = agentsStartedInShownBrain();
    });
    onTestFinished(stop);
    await settle();

    expect(startedThere).toEqual([]);
    expect(started).toEqual([
      { agent: 'codex-acp', thread: resourceIdFromUuid('commentThread', operationId) },
    ]);
    expect(await listCommentAgentLaunches(written)).toMatchObject([{ chat: { chatId: 'chat-1' } }]);
    expect(await listCommentAgentLaunches()).toEqual([]);
  });

  test.each([
    { outcome: 'starts', answer: applied },
    { outcome: 'cannot be asked', answer: unavailable },
    {
      outcome: 'cannot be noted on this device',
      answer: after(() => {
        refusedDatabases = 1;
      }, applied),
    },
  ])('keeps the connection to its agents only until the agent $outcome', async ({ answer }) => {
    runAgentsInThisWindow();
    const brain = pageBrainKey() ?? expect.unreachable('a brain is shown');
    const read = server.hold('read');
    await queue(create, 'Codex tighten this', forCodex);
    await openWindow();
    expect(heldAgentThreadClient(brain)).toBeDefined();

    read(answer);
    await settle();
    expect(heldAgentThreadClient(brain)).toBeUndefined();
  });

  test('offers Retry for each agent it asks when the connection is lost', async () => {
    const { started } = runAgentsInThisWindow();
    server.next('read', lost);
    await queue(create, 'Codex Claude tighten this', {
      mentions: [
        ...forCodex.mentions,
        { kind: 'agent' as const, agentId: 'claude-acp', start: 6, end: 12 },
      ],
    });
    await openWindow();

    const offered = (await listCommentAgentLaunches()).filter(({ failed }) => failed);
    expect(offered.map(({ agentId }) => agentId).sort()).toEqual(['claude-acp', 'codex-acp']);
    expect(started).toEqual([]);
  });

  test.each([
    { asks: 'an agent', text: 'Codex tighten this', options: forCodex },
    { asks: 'the agent asked twice before', text: 'Annual, please.', options: undefined },
  ])(
    'offers Retry in the brain where it was written when $asks could not start',
    async ({ text, options }) => {
      const { started, leaveForAnotherBrain } = runAgentsInThisWindow();
      const written = brainStorageScope();
      const earlier = ['root', 'second'];
      for (const requestMessageId of earlier)
        await claimCommentAgentLaunch({
          threadId: 'thread',
          requestMessageId,
          agentId: 'codex-acp',
        });
      const read = server.hold('read');
      const operationId = await queue(reply, text, options);
      const close = await openWindow();
      close();
      leaveForAnotherBrain();
      read(unavailable);
      await settle();

      const asked = (await listCommentAgentLaunches(written)).filter(
        ({ requestMessageId }) => !earlier.includes(requestMessageId),
      );
      expect(asked).toMatchObject([
        {
          agentId: 'codex-acp',
          requestMessageId: resourceIdFromUuid('commentMessage', operationId),
          failed: true,
        },
      ]);
      expect(await listCommentAgentLaunches()).toEqual([]);
      expect(started).toEqual([]);
    },
  );

  test('starts the agent asked last for a plain reply when two agents were asked before', async () => {
    const { started } = runAgentsInThisWindow();
    server.threads.set(
      'thread',
      threadOf(
        'thread',
        messageOf('thread', 'root', 'Claude tighten this'),
        messageOf('thread', 'second', `${CODEX} and?`),
      ),
    );
    for (const [requestMessageId, agentId] of [
      ['root', 'claude-acp'],
      ['second', 'codex-acp'],
    ] as const)
      await claimCommentAgentLaunch({ threadId: 'thread', requestMessageId, agentId });
    await queue(reply, 'Annual, please.');
    await openWindow();

    expect(started).toEqual([{ agent: 'codex-acp', thread: 'thread' }]);
  });

  test('offers no Retry for a plain reply that could not be read back when two agents were asked before', async () => {
    const { started } = runAgentsInThisWindow();
    for (const [requestMessageId, agentId] of [
      ['root', 'claude-acp'],
      ['second', 'codex-acp'],
    ] as const)
      await claimCommentAgentLaunch({ threadId: 'thread', requestMessageId, agentId });
    server.next('read', unavailable);
    await queue(reply, 'Annual, please.');
    await openWindow();

    expect((await listCommentAgentLaunches()).filter(({ failed }) => failed)).toEqual([]);
    expect(started).toEqual([]);
  });

  test('is left by a window that cannot run agents to one that can, while its other comments go and start nothing', async () => {
    const operationId = await queue(reply, 'Codex tighten this', forCodex);
    await queue(reply, 'just a note');

    await openWindow();
    await nothingMoreIsSent();

    expect(server.bodies()).toEqual(['The root', 'just a note']);
    expect((await outbox()).map(({ operation }) => operation.operationId)).toEqual([operationId]);
    expect(server.exchanges()).toEqual(['reply']);
  });
});

test('each step of a comment, and a wait for the network, is traced with the state it entered', async () => {
  const steps = traceSteps();
  const { navigator } = globalThis;
  onTestFinished(() => void vi.stubGlobal('navigator', navigator));
  vi.stubGlobal('navigator', { onLine: false });
  window.dispatchEvent(new Event('offline'));
  await queue(create, 'traced');
  await openWindow();
  expect(steps('outbox_scheduler').at(-1)).toEqual(['gated', 'ready', 'gated:offline']);

  server.next('create', lost);
  vi.stubGlobal('navigator', { onLine: true });
  await focus('online');
  await focus();

  expect(steps('outbox_record')).toEqual([
    ['claimed', 'opened', 'claimed'],
    ['sent', 'claimed', 'sending'],
    ['deferred', 'sending', 'waiting:unanswered'],
    ['claimed', 'waiting:unanswered', 'claimed'],
    ['sent', 'claimed', 'sending'],
    ['applied', 'sending', 'posted:list'],
    ['listed', 'posted:list', 'listed'],
  ]);
});
