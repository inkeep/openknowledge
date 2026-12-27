import type { BackgroundHostStatus } from '@inkeep/openknowledge-core/desktop-bridge';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import type { MainEndpoint } from './main-endpoint-client.ts';
import { whenEndpointServes } from './serving-endpoint.ts';

const SERVING: MainEndpoint = {
  origin: 'https://127.0.0.1:4000',
  capability: 'capability',
  fingerprint256: 'fingerprint',
};

function backgroundProcess(startsAs: BackgroundHostStatus = 'connecting') {
  let endpoint: MainEndpoint | null = null;
  let status = startsAs;
  const endpointListeners = new Set<() => void>();
  const statusListeners = new Set<(status: BackgroundHostStatus) => void>();
  return {
    source: {
      mainEndpoint: {
        current: () => endpoint,
        subscribe: (listener: () => void) => {
          endpointListeners.add(listener);
          return () => endpointListeners.delete(listener);
        },
      },
      statusForWindows: () => status,
      onStatusForWindows: (listener: (status: BackgroundHostStatus) => void) => {
        statusListeners.add(listener);
        return () => statusListeners.delete(listener);
      },
    },
    serve() {
      endpoint = SERVING;
      for (const listener of endpointListeners) listener();
    },
    become(next: BackgroundHostStatus) {
      status = next;
      for (const listener of statusListeners) listener(next);
    },
    listeners: () => endpointListeners.size + statusListeners.size,
  };
}

function outcomeOf(waiting: Promise<void>) {
  let outcome = 'waiting';
  void waiting.then(
    () => {
      outcome = 'serves';
    },
    (error: unknown) => {
      outcome = String(error);
    },
  );
  return async () => {
    await new Promise((resolve) => setImmediate(resolve));
    return outcome;
  };
}

describe('waiting for the background process to serve its endpoint', () => {
  test('a process that already serves is not waited for', async () => {
    const process = backgroundProcess('running');
    process.serve();
    expect(await outcomeOf(whenEndpointServes(process.source))()).toBe('serves');
    expect(process.listeners()).toBe(0);
  });

  test('a process that is starting is waited for until it serves, not only until it runs', async () => {
    const process = backgroundProcess();
    const outcome = outcomeOf(whenEndpointServes(process.source));
    expect(await outcome()).toBe('waiting');
    process.become('running');
    expect(await outcome()).toBe('waiting');
    process.serve();
    expect(await outcome()).toBe('serves');
    expect(process.listeners()).toBe(0);
  });

  test('a newer process that is already running ends the wait at once', async () => {
    const process = backgroundProcess();
    const outcome = outcomeOf(whenEndpointServes(process.source));
    process.become('newer-host');
    expect(await outcome()).toContain('newer-host');
    expect(process.listeners()).toBe(0);
    expect(await outcomeOf(whenEndpointServes(process.source))()).toContain('newer-host');
  });

  describe.each(['connecting', 'running', 'could-not-start', 'unverified'] as const)(
    'a process that stays %s without serving',
    (reported) => {
      function waitingProcess() {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        onTestFinished(() => {
          vi.useRealTimers();
        });
        const process = backgroundProcess();
        const outcome = outcomeOf(whenEndpointServes(process.source));
        process.become(reported);
        return { process, outcome };
      }

      test('is waited for, and used when it serves late', async () => {
        const { process, outcome } = waitingProcess();
        vi.advanceTimersByTime(2.5 * 60_000);
        expect(await outcome()).toBe('waiting');
        process.serve();
        expect(await outcome()).toBe('serves');
        expect(process.listeners()).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
      });

      test('is given up on three minutes after the wait began, whatever it reported since', async () => {
        const { process, outcome } = waitingProcess();
        vi.advanceTimersByTime(2 * 60_000);
        process.become('could-not-start');
        process.become(reported);
        vi.advanceTimersByTime(60_000);
        expect(await outcome()).toContain(reported);
        expect(process.listeners()).toBe(0);
      });
    },
  );
});
