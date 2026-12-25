import { publicApiCallNotSent } from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import {
  CHECK_READ_DEADLINE_MS,
  cancelRestore,
  checkUnsettledRestore,
  dismissUnsettledRestore,
  LATE_COMMIT_WINDOW_MS,
  resetHistoryRestoresForTests,
  restoreOutcomeOf,
  restoreVersion,
  unsettledRestore,
} from '@/lib/history-restore';
import { toast } from '@/lib/toast';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import {
  documentContent,
  documentMetadataAnswer,
  readsDocumentVersion,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';

vi.mock(import('@/lib/toast'), { spy: true });
vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  callBrainFiles: (await import('@/test-utils/brain-api-fetch.test-helper')).callBrainFilesByFetch,
}));

const VERSION = 'b'.repeat(40);
const EARLIER = '# Notes\n\nEarlier words.\n';

let rollbacks: PromiseWithResolvers<Response>[];
let pageAnswers: Array<(signal: AbortSignal | null) => Promise<Response>>;
let abortedPageReads: number;

function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const route = brainApiRoute(input);
  const metadata = documentMetadataAnswer(input);
  if (metadata !== null) return Promise.resolve(metadata);
  if (readsDocumentVersion(input) === VERSION)
    return Promise.resolve(
      Response.json({ version: VERSION, content: EARLIER, createdAt: '2026-04-17T00:00:00Z' }),
    );
  if (route === 'documents/content') {
    const next = pageAnswers.shift();
    if (next === undefined) throw new Error('an unexpected page read');
    return next(init?.signal ?? null);
  }
  if (String(input).includes('brain:restoreVersion')) {
    const rollback = Promise.withResolvers<Response>();
    rollbacks.push(rollback);
    return rollback.promise;
  }
  return Promise.resolve(new Response(null, { status: 404 }));
}

function pageHangsUntilAborted(signal: AbortSignal | null): Promise<Response> {
  return new Promise((_, reject) => {
    signal?.addEventListener('abort', () => {
      abortedPageReads += 1;
      reject(signal.reason);
    });
  });
}

function pageUnreadable(): Promise<Response> {
  return Promise.resolve(Response.json({ message: 'unavailable' }, { status: 503 }));
}

function pageHoldsNewerWords(): Promise<Response> {
  return Promise.resolve(Response.json(documentContent('notes.md', '# Notes\n\nNewer words.\n')));
}

const CHECK_FAILED_LOG = '[timeline] could not check an unconfirmed restore';

function checkFailedLogs(errors: { mock: { calls: unknown[][] } }): number {
  return errors.mock.calls.filter(([message]) => message === CHECK_FAILED_LOG).length;
}

async function restoreAwaitingItsCheck() {
  const sent = sendRestore();
  await vi.waitFor(() => expect(rollbacks).toHaveLength(1));
  rollbacks[0].resolve(gatewayTimeout());
  expect(await sent).toEqual({ kind: 'unconfirmed' });
  await phaseBecomes('check-failed');
}

function gatewayTimeout(): Response {
  return Response.json(
    { type: 'urn:openknowledge:error:api-timeout', title: 'Gateway Timeout', status: 504 },
    { status: 504 },
  );
}

function sendRestore(controller = new AbortController()) {
  return restoreVersion('notes.md', VERSION, controller.signal);
}

function pageHoldsTheRestoredWords(): Promise<Response> {
  return Promise.resolve(Response.json(documentContent('notes.md', EARLIER)));
}

function shownNotices(): unknown[] {
  return vi.mocked(toast.show).mock.calls.map(([notice]) => notice.title);
}

async function phaseBecomes(phase: string) {
  await vi.waitFor(() => expect(unsettledRestore('notes.md')?.phase).toBe(phase));
}

beforeEach(() => {
  rollbacks = [];
  pageAnswers = [];
  abortedPageReads = 0;
  vi.mocked(toast.show).mockClear();
  vi.stubGlobal('fetch', answer);
  vi.stubGlobal('window', { location: new URL('http://local/') });
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  publishListedDocuments(['notes.md']);
});

afterEach(() => {
  resetHistoryRestoresForTests();
  setBrowserBrainId(null);
  for (const rollback of rollbacks) rollback.resolve(new Response(null, { status: 409 }));
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the unsettled restore of a page', () => {
  test('a restore still being sent turns away another restore of the same page', async () => {
    const first = sendRestore();
    await vi.waitFor(() => expect(rollbacks).toHaveLength(1));

    expect(unsettledRestore('notes.md')?.phase).toBe('sending');
    expect(await sendRestore()).toEqual({ kind: 'busy' });
    expect(rollbacks).toHaveLength(1);

    rollbacks[0].resolve(Response.json({ ok: true }));
    expect(await first).toEqual({ kind: 'restored' });
    expect(unsettledRestore('notes.md')).toBeNull();
  });

  test('a restore whose answer was lost is confirmed once the page is found to hold that version', async () => {
    pageAnswers.push(pageHoldsTheRestoredWords);
    const sent = sendRestore();
    await vi.waitFor(() => expect(rollbacks).toHaveLength(1));

    rollbacks[0].reject(new TypeError('Failed to fetch'));

    expect(await sent).toEqual({ kind: 'unconfirmed' });
    await vi.waitFor(() => expect(shownNotices()).toEqual(['Restored the earlier version.']));
    expect(unsettledRestore('notes.md')).toBeNull();
  });

  test('a restore cancelled after it was sent is looked for again until it could no longer land, and is confirmed when it does', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    pageAnswers.push(pageHoldsNewerWords, pageHoldsTheRestoredWords);
    const controller = new AbortController();
    const sent = sendRestore(controller);
    await vi.waitFor(() => expect(rollbacks).toHaveLength(1));

    cancelRestore(controller);
    rollbacks[0].reject(controller.signal.reason);

    expect(await sent).toEqual({ kind: 'unconfirmed' });
    await vi.waitFor(() => expect(pageAnswers).toHaveLength(1));
    expect(unsettledRestore('notes.md')).toMatchObject({ phase: 'checking', cause: 'cancelled' });
    expect(await sendRestore()).toEqual({ kind: 'busy' });

    await vi.advanceTimersByTimeAsync(LATE_COMMIT_WINDOW_MS);

    await vi.waitFor(() => expect(shownNotices()).toEqual(['Restored the earlier version.']));
    expect(unsettledRestore('notes.md')).toBeNull();
  });

  test('a page check that never answers gives up at its deadline and leaves the restore to be checked again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    pageAnswers.push(pageHangsUntilAborted);
    const sent = sendRestore();
    await vi.waitFor(() => expect(rollbacks).toHaveLength(1));
    rollbacks[0].resolve(gatewayTimeout());
    await sent;
    await vi.waitFor(() => expect(pageAnswers).toHaveLength(0));
    expect(unsettledRestore('notes.md')).toMatchObject({ phase: 'checking', cause: 'unanswered' });

    await vi.advanceTimersByTimeAsync(CHECK_READ_DEADLINE_MS);

    await phaseBecomes('check-failed');
    expect(abortedPageReads).toBe(1);
    expect(checkFailedLogs(errors)).toBe(1);
    expect(shownNotices()).toEqual([]);
  });

  test('a brain switch forgets an unsettled restore', async () => {
    pageAnswers.push(() => new Promise(() => {}));
    const sent = sendRestore();
    await vi.waitFor(() => expect(rollbacks).toHaveLength(1));
    rollbacks[0].resolve(gatewayTimeout());
    expect(await sent).toEqual({ kind: 'unconfirmed' });
    await phaseBecomes('checking');

    switchBrainScope(getBrainScope());

    expect(unsettledRestore('notes.md')).toBeNull();
  });

  test('a restore whose brain is switched away while it is being sent leaves nothing behind once its answer is lost', async () => {
    const sent = sendRestore();
    await vi.waitFor(() => expect(rollbacks).toHaveLength(1));

    switchBrainScope(getBrainScope());
    rollbacks[0].resolve(gatewayTimeout());

    expect(await sent).toEqual({ kind: 'unconfirmed' });
    expect(unsettledRestore('notes.md')).toBeNull();
    expect(pageAnswers).toHaveLength(0);
  });

  test('a brain switch during a page check ends the check without logging it as a failed check', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    pageAnswers.push(pageUnreadable, pageHangsUntilAborted);
    await restoreAwaitingItsCheck();
    expect(checkFailedLogs(errors)).toBe(1);
    const check = checkUnsettledRestore('notes.md');
    await vi.waitFor(() => expect(pageAnswers).toHaveLength(0));

    switchBrainScope(getBrainScope());
    await check;

    expect(abortedPageReads).toBe(1);
    expect(checkFailedLogs(errors)).toBe(1);
    expect(unsettledRestore('notes.md')).toBeNull();
  });

  test.each([
    ['Dismiss', () => dismissUnsettledRestore('notes.md')],
    ['a brain switch', () => switchBrainScope(getBrainScope())],
  ])('%s ends the wait for a late answer and frees its check', async (_, removeRecord) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    pageAnswers.push(pageUnreadable, pageHoldsNewerWords);
    await restoreAwaitingItsCheck();
    let waiting = true;
    const check = checkUnsettledRestore('notes.md').then(() => {
      waiting = false;
    });
    await vi.waitFor(() => expect(pageAnswers).toHaveLength(0));
    expect(unsettledRestore('notes.md')?.phase).toBe('checking');

    removeRecord();

    await vi.waitFor(() => expect(waiting).toBe(false));
    await check;
    expect(vi.getTimerCount()).toBe(0);
    expect(unsettledRestore('notes.md')).toBeNull();
  });

  test('a late check from an earlier attempt leaves a newer restore of the page alone', async () => {
    const lateRead = Promise.withResolvers<Response>();
    pageAnswers.push(
      () => Promise.resolve(Response.json({ message: 'unavailable' }, { status: 503 })),
      () => lateRead.promise,
    );
    const first = sendRestore();
    await vi.waitFor(() => expect(rollbacks).toHaveLength(1));
    rollbacks[0].resolve(gatewayTimeout());
    await first;
    await phaseBecomes('check-failed');
    const lateCheck = checkUnsettledRestore('notes.md');
    await phaseBecomes('checking');
    dismissUnsettledRestore('notes.md');

    void sendRestore();
    await vi.waitFor(() => expect(rollbacks).toHaveLength(2));
    const newer = unsettledRestore('notes.md');
    lateRead.resolve(Response.json(documentContent('notes.md', EARLIER)));
    await lateCheck;

    expect(newer?.phase).toBe('sending');
    expect(unsettledRestore('notes.md')).toBe(newer);
    expect(await sendRestore()).toEqual({ kind: 'busy' });
  });
});

function problem(status: number, type: string, title: string): Response {
  return Response.json(
    { type, title, status },
    { status, headers: { 'Content-Type': 'application/problem+json' } },
  );
}

describe('the outcome of a history restore request', () => {
  test('an accepted restore that answered is restored', async () => {
    expect(await restoreOutcomeOf({ response: Response.json({ ok: true }) })).toEqual({
      kind: 'restored',
    });
  });

  test('a refusal the server answered keeps its sentence and stays a refusal', async () => {
    expect(
      await restoreOutcomeOf({
        response: problem(410, 'urn:openknowledge:error:version-unreadable', 'Gone'),
      }),
    ).toEqual({
      kind: 'refused',
      detail: 'This version can no longer be read.',
      refusal: 'unreadable',
    });
  });

  test.each([
    ['history that cannot be reached', 503, 'urn:openknowledge:error:history-unavailable'],
    ['a page that is not open', 409, 'urn:openknowledge:error:document-not-open'],
    ['an operation the host does not offer', 501, 'urn:openknowledge:error:feature-disabled'],
  ] as const)('a refusal for %s stays a refusal', async (_name, status, type) => {
    expect(await restoreOutcomeOf({ response: problem(status, type, 'Refused') })).toEqual(
      expect.objectContaining({ kind: 'refused' }),
    );
  });

  test('a refusal with no readable sentence says only its status', async () => {
    const response = new Response('<html>gateway</html>', { status: 502 });
    expect(await restoreOutcomeOf({ response })).toEqual({
      kind: 'refused',
      detail: 'HTTP 502',
      refusal: null,
    });
  });

  test('a restore whose answer failed after it committed is restored, not refused', async () => {
    expect(
      await restoreOutcomeOf({
        response: Response.json(
          {
            type: 'urn:openknowledge:error:storage-error',
            title: 'Storage error',
            status: 503,
            committed: true,
          },
          { status: 503, headers: { 'Content-Type': 'application/problem+json' } },
        ),
      }),
    ).toEqual({ kind: 'restored' });
  });

  test.each([
    ['the Cloud connection was unavailable', 'offline'],
    [
      "the desktop app's background process was unavailable",
      'The desktop app’s background process is not available, so the request was not sent.',
    ],
  ])('a request refused before it left because %s never wrote', async (_name, message) => {
    expect(await restoreOutcomeOf({ error: publicApiCallNotSent(new Error(message)) })).toEqual({
      kind: 'not-sent',
    });
  });

  test.each([
    ['a gateway that gave up waiting', { response: problem(504, 'urn:x', 'Gateway Timeout') }],
    ['a request timeout', { response: problem(408, 'urn:x', 'Request Timeout') }],
    ['a server error', { response: problem(500, 'urn:x', 'Internal Server Error') }],
    ['a dropped connection after sending', { error: new TypeError('Failed to fetch') }],
    ['a wait abandoned after sending', { error: new DOMException('aborted', 'AbortError') }],
    ['an error the Cloud adapter does not recognize', { error: new Error('unreadable answer') }],
  ] as const)('%s leaves the restore unconfirmed', async (_name, result) => {
    expect(await restoreOutcomeOf(result)).toEqual({ kind: 'unconfirmed' });
  });
});
