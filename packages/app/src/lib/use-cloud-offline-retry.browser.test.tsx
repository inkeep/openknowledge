import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cloudUnavailableOfflineCopy } from './cloud-connection-copy';
import { notifyConnectionRecovered } from './connectivity-retry';
import { serverUnavailableGuidance } from './public-api-guidance';
import { markThisComputerFailure } from './this-computer-failure';
import { useCloudOfflineRetry } from './use-cloud-offline-retry';

interface Load {
  readonly error: unknown;
  readonly retry: () => void;
  readonly resetKey?: string;
}

function showLoad(initialProps: Load) {
  return renderHook(({ error, retry, resetKey }) => useCloudOfflineRetry(error, retry, resetKey), {
    initialProps,
  });
}

function wait(ms: number): void {
  act(() => vi.advanceTimersByTime(ms));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.useRealTimers();
});

test.each([
  ['a project request', notifyConnectionRecovered],
  ['the browser', () => window.dispatchEvent(new Event('online'))],
])(
  'a recovery %s reports while a load is still in flight retries that load once when it fails',
  (_source, recover) => {
    const retry = vi.fn();
    const load = showLoad({ error: null, retry });
    act(() => void recover());
    expect(retry).not.toHaveBeenCalled();

    load.rerender({ error: new TypeError('Failed to fetch'), retry });
    expect(retry).toHaveBeenCalledOnce();
    wait(999);
    expect(retry).toHaveBeenCalledOnce();
  },
);

test.each([
  ['its error', () => markThisComputerFailure(new TypeError('Failed to fetch'))],
  ['the sentence shown for it', serverUnavailableGuidance],
])('a load that this computer did not answer is retried, known by %s', (_known, failure) => {
  const retry = vi.fn();
  showLoad({ error: failure(), retry });
  expect(retry).not.toHaveBeenCalled();

  wait(2_000);

  expect(retry).toHaveBeenCalledOnce();
});

test('a load that keeps failing the same way is retried after longer waits, which a render does not start over', () => {
  const error = cloudUnavailableOfflineCopy();
  const retry = vi.fn(() => load.rerender({ error: null, retry, resetKey: 'a' }));
  const load = showLoad({ error: null, retry, resetKey: 'a' });

  for (const [failures, longerWait] of [2_000, 4_000, 8_000].entries()) {
    load.rerender({ error, retry, resetKey: 'a' });
    wait(longerWait - 1_000);
    load.rerender({ error, retry, resetKey: 'a' });
    wait(999);
    expect(retry).toHaveBeenCalledTimes(failures);
    wait(1);
    expect(retry).toHaveBeenCalledTimes(failures + 1);
  }
});

test('a new request that fails the same way waits from the start, and the one it replaced is not retried again', () => {
  const retryReplaced = vi.fn();
  const retry = vi.fn();
  const error = cloudUnavailableOfflineCopy();
  const load = showLoad({ error, retry: retryReplaced, resetKey: 'a' });
  wait(2_000);
  wait(4_000);
  expect(retryReplaced).toHaveBeenCalledTimes(2);

  load.rerender({ error, retry, resetKey: 'b' });
  wait(1_999);
  expect(retry).not.toHaveBeenCalled();
  wait(1);
  expect(retry).toHaveBeenCalledTimes(1);
  wait(4_000);
  wait(8_000);
  expect(retry).toHaveBeenCalledTimes(3);
  wait(2_000);
  expect(retry).toHaveBeenCalledTimes(3);
  expect(retryReplaced).toHaveBeenCalledTimes(2);
});

test('a recovery retries the request that replaced another once', () => {
  const retry = vi.fn();
  const error = cloudUnavailableOfflineCopy();
  const load = showLoad({ error, retry, resetKey: 'a' });
  load.rerender({ error, retry, resetKey: 'b' });

  act(() => notifyConnectionRecovered());

  expect(retry).toHaveBeenCalledOnce();
});

test.each([
  ['a load nobody shows any more', new TypeError('Failed to fetch'), true],
  ['a load that failed for another reason', new TypeError('x is undefined'), false],
])('%s is not retried', (_load, error, closed) => {
  const retry = vi.fn();
  const load = showLoad({ error, retry });
  if (closed) load.unmount();

  act(() => notifyConnectionRecovered());
  wait(60_000);

  expect(retry).not.toHaveBeenCalled();
});
