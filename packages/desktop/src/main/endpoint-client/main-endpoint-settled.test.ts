import type { BackgroundHostStatus } from '@inkeep/openknowledge-core/desktop-bridge';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { BACKGROUND_START_WAIT_MS } from '../background/start-tries.ts';
import type { MainEndpoint } from './main-endpoint-client.ts';
import { mainEndpointSettled } from './main-endpoint-settled.ts';

const SERVING: MainEndpoint = {
  origin: 'https://127.0.0.1:1',
  capability: 'capability',
  fingerprint256: 'fingerprint',
};

function shellAt(status: BackgroundHostStatus, endpoint: MainEndpoint | null = null) {
  const now = { status, endpoint };
  const listeners = { status: new Set<() => void>(), endpoint: new Set<() => void>() };
  const follow = (source: keyof typeof now) => (listener: () => void) => {
    listeners[source].add(listener);
    return () => {
      listeners[source].delete(listener);
    };
  };
  const settled = vi.fn();
  void mainEndpointSettled({
    mainEndpoint: { current: () => now.endpoint, subscribe: follow('endpoint') },
    statusForWindows: () => now.status,
    onStatusForWindows: (listener) => follow('status')(() => listener(now.status)),
  }).then(settled);
  return {
    settled,
    listeners,
    becomes<Source extends keyof typeof now>(source: Source, value: (typeof now)[Source]) {
      now[source] = value;
      for (const listener of listeners[source]) listener();
    },
  };
}

describe('waiting for the background process to answer', () => {
  beforeEach(({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
  });

  test('does not wait for one that already answers', async () => {
    const { settled } = shellAt('running', SERVING);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toHaveBeenCalledOnce();
  });

  test('waits through the start until it answers, not only until it runs', async () => {
    const { settled, listeners, becomes } = shellAt('connecting');
    await vi.advanceTimersByTimeAsync(BACKGROUND_START_WAIT_MS / 2);
    becomes('status', 'running');
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).not.toHaveBeenCalled();

    becomes('endpoint', SERVING);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toHaveBeenCalledOnce();
    expect(listeners.status.size + listeners.endpoint.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('ends as soon as the app knows that the start failed', async () => {
    const { settled, becomes } = shellAt('connecting');
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).not.toHaveBeenCalled();
    becomes('status', 'could-not-start');
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toHaveBeenCalledOnce();
  });

  test('ends after the longest start the app allows', async () => {
    const { settled } = shellAt('connecting');
    await vi.advanceTimersByTimeAsync(BACKGROUND_START_WAIT_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledOnce();
  });
});
