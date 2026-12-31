import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { mirrorSourceFilesReadOptions } from '@/editor/components/mirror-source-pages';
import { browserReleaseCadence } from './cloud-release-watch';
import { queryClient, readFailedAgain } from './data/query-client';
import { DEVICE_ROOT } from './data/query-roots';
import { documentVersionsOptions } from './document-versions-client';
import { resetPageActivity, resumeAfterUnlock } from './input-modality';
import { pollWhileActive } from './page-polling';

const MINUTE = 60_000;
const input = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));

let visibility: DocumentVisibilityState;
function show(state: DocumentVisibilityState): void {
  visibility = state;
  document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
}

function watchPoll(intervalMs: number, read: () => Promise<unknown>): void {
  const observer = new QueryObserver(queryClient, {
    queryKey: ['poll', intervalMs],
    queryFn: read,
    refetchInterval: pollWhileActive(intervalMs),
  });
  onTestFinished(observer.subscribe(() => {}));
}

beforeEach(() => {
  vi.useFakeTimers();
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  resetPageActivity();
});

afterEach(() => {
  queryClient.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetPageActivity();
});

test('the web release check stays quiet overnight and checks once on return', async () => {
  const check = vi.fn();
  onTestFinished(browserReleaseCadence(check));
  expect(check).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(5 * MINUTE);
  expect(check).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(25 * MINUTE);
  const paused = check.mock.calls.length;
  await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
  expect(check).toHaveBeenCalledTimes(paused);
  input();
  input();
  expect(check).toHaveBeenCalledTimes(paused + 1);
});

test('mirror search and history wait past the cutoff and only active polls resume', async () => {
  await vi.advanceTimersByTimeAsync(29 * MINUTE);
  const scope = { root: [DEVICE_ROOT, 'no-brain'], brainId: null } as const;
  const search = vi.fn(async () => []);
  const history = vi.fn(async () => ({ entries: [], nextCursor: null }));
  const finished = vi.fn(async () => 'done');
  const mirrors = new QueryObserver(queryClient, {
    ...mirrorSourceFilesReadOptions(scope),
    queryFn: search,
  });
  const versions = new QueryObserver(queryClient, {
    ...documentVersionsOptions(scope, 'notes.md'),
    queryFn: history,
  });
  const stopped = new QueryObserver(queryClient, {
    queryKey: ['finished'],
    queryFn: finished,
    refetchInterval: pollWhileActive(() => false),
  });
  onTestFinished(mirrors.subscribe(() => {}));
  onTestFinished(versions.subscribe(() => {}));
  onTestFinished(stopped.subscribe(() => {}));
  await vi.advanceTimersByTimeAsync(6 * MINUTE);
  expect(search).toHaveBeenCalledTimes(1);
  expect(history).toHaveBeenCalledTimes(1);
  input();
  expect(search).toHaveBeenCalledTimes(2);
  expect(history).toHaveBeenCalledTimes(2);
  expect(finished).toHaveBeenCalledTimes(1);
});

test('quick tab switches reuse a fresh read and keep its next check on time', async () => {
  const read = vi.fn(async () => 'read');
  watchPoll(MINUTE, read);
  await vi.advanceTimersByTimeAsync(0);
  for (let flip = 0; flip < 5; flip += 1) {
    show('hidden');
    await vi.advanceTimersByTimeAsync(1_000);
    show('visible');
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(MINUTE - 5_000);
  expect(read).toHaveBeenCalledTimes(2);
});

test('a read that lands while the page is hidden still schedules the next check on a quick return', async () => {
  const answer = Promise.withResolvers<string>();
  const read = vi.fn(() => answer.promise);
  watchPoll(MINUTE, read);
  await vi.advanceTimersByTimeAsync(0);
  show('hidden');
  answer.resolve('read');
  await vi.advanceTimersByTimeAsync(3_000);
  show('visible');
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(read).toHaveBeenCalledTimes(2);
});

test('a quick return rereads at once when a short poll is overdue', async () => {
  const read = vi.fn(async () => 'read');
  watchPoll(2_000, read);
  await vi.advanceTimersByTimeAsync(0);
  show('hidden');
  await vi.advanceTimersByTimeAsync(5_000);
  expect(read).toHaveBeenCalledTimes(1);
  show('visible');
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(2);
});

test('an unlock reuses a fresh read but rereads one that was signalled or has grown old', async () => {
  const quiet = vi.fn(async () => 'quiet');
  const signalled = vi.fn(async () => 'signalled');
  watchPoll(MINUTE, quiet);
  watchPoll(2 * MINUTE, signalled);
  await vi.advanceTimersByTimeAsync(0);
  void queryClient.invalidateQueries({ queryKey: ['poll', 2 * MINUTE], refetchType: 'none' });
  await vi.advanceTimersByTimeAsync(1_000);
  resumeAfterUnlock();
  await vi.advanceTimersByTimeAsync(0);
  expect(quiet).toHaveBeenCalledTimes(1);
  expect(signalled).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(9_000);
  resumeAfterUnlock();
  await vi.advanceTimersByTimeAsync(0);
  expect(quiet).toHaveBeenCalledTimes(2);
  expect(signalled).toHaveBeenCalledTimes(2);
});

test('what is left of the wait after a refusal is never under a millisecond, which a timer would repeat without a pause', async () => {
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://app.example.test',
    validation: 'full',
    fetch: async () =>
      new Response(publicApiErrorEnvelope('BRAIN_BUSY', 'The brain is busy.').body, {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '2' },
      }),
  });
  const error = await api.workspaces.list({}).then(
    () => null,
    (refusal: Error) => refusal,
  );
  const read = {
    state: { error, errorUpdatedAt: Date.now(), dataUpdatedAt: 0, fetchStatus: 'fetching' },
  } as const;
  const wait = readFailedAgain(read);
  expect(wait).toBeGreaterThanOrEqual(2_000);

  vi.setSystemTime(Date.now() + Math.floor(Number(wait)));

  expect(readFailedAgain(read)).toBeGreaterThanOrEqual(1);
});
