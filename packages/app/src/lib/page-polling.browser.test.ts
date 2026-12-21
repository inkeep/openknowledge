import { QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { mirrorSourceFilesReadOptions } from '@/editor/components/mirror-source-pages';
import { browserReleaseCadence } from './cloud-release-watch';
import { queryClient } from './data/query-client';
import { DEVICE_ROOT } from './data/query-roots';
import { documentVersionsOptions } from './document-versions-client';
import { resetPageActivity } from './input-modality';
import { pollWhileActive } from './page-polling';

const MINUTE = 60_000;
const input = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));

beforeEach(() => {
  vi.useFakeTimers();
  resetPageActivity();
});

afterEach(() => {
  queryClient.clear();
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
