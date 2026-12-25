import { WebSocketStatus } from '@hocuspocus/provider';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ProviderPool } from '@/editor/provider-pool.test-helper';
import { installClientFetchWrapper } from './client-fetch';
import { createConnectivityRetry, notifyConnectionRecovered } from './connectivity-retry';

const network = vi.fn<typeof fetch>();

class SilentSocket extends EventTarget {
  close(): void {}
  send(): void {}
}

beforeEach(() => {
  vi.useFakeTimers();
  const page = new EventTarget();
  const location = new URL('http://localhost:5173/');
  vi.stubGlobal('window', Object.assign(page, { Event, CustomEvent, location, fetch: network }));
});

let dispose: (() => void)[] = [];

afterEach(() => {
  for (const stop of dispose) stop();
  dispose = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function startRetry() {
  const retry = vi.fn();
  const recovery = createConnectivityRetry(retry);
  dispose.push(recovery.dispose);
  return { retry, recovery };
}

function expectRetryAfter(retry: ReturnType<typeof vi.fn>, delay: number) {
  const calls = retry.mock.calls.length;
  vi.advanceTimersByTime(delay - 1);
  expect(retry).toHaveBeenCalledTimes(calls);
  vi.advanceTimersByTime(1);
  expect(retry).toHaveBeenCalledTimes(calls + 1);
}

test('caps exponential backoff at 30 seconds and resets it on success', () => {
  const { retry, recovery } = startRetry();
  for (const delay of [2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
    recovery.failed();
    expectRetryAfter(retry, delay);
  }
  recovery.succeeded();
  recovery.failed();
  expectRetryAfter(retry, 2_000);
});

test('a recovery before failure registration is consumed once and later failures back off', () => {
  const { retry, recovery } = startRetry();
  notifyConnectionRecovered();
  recovery.failed();
  expect(retry).toHaveBeenCalledOnce();
  recovery.failed();
  expect(retry).toHaveBeenCalledOnce();
  for (const delay of [8_000, 16_000]) {
    notifyConnectionRecovered();
    recovery.failed();
    expectRetryAfter(retry, delay);
  }
});

test('signals predating a new recovery instance do not accelerate its first failure', () => {
  startRetry();
  notifyConnectionRecovered();
  const { retry, recovery } = startRetry();
  recovery.failed();
  expect(retry).not.toHaveBeenCalled();
  expectRetryAfter(retry, 2_000);
});

test('connectivity signals accelerate only once per failure streak', () => {
  const { retry, recovery } = startRetry();
  recovery.failed();
  notifyConnectionRecovered();
  expect(retry).toHaveBeenCalledOnce();
  recovery.failed();
  for (let i = 0; i < 100; i++) notifyConnectionRecovered();
  expect(retry).toHaveBeenCalledOnce();
  expectRetryAfter(retry, 4_000);
  notifyConnectionRecovered();
  expect(retry).toHaveBeenCalledTimes(2);
  recovery.failed();
  notifyConnectionRecovered();
  expectRetryAfter(retry, 8_000);
});

test('any pooled provider reconnecting wakes waiting surfaces', () => {
  vi.stubGlobal('WebSocket', SilentSocket);
  const { retry, recovery } = startRetry();
  const pool = new ProviderPool(1, 'ws://localhost:1/collab');
  dispose.push(() => pool.dispose());
  pool.setExpectedServerInstanceId('test-instance');
  const entry = pool.open('connectivity-signal');
  if (entry?.kind !== 'active') throw new Error('Expected an active provider');
  recovery.failed();
  entry.provider.forwardStatus({ status: WebSocketStatus.Connected });
  expect(retry).toHaveBeenCalledOnce();
});

test('a successful brain API request wakes waiting surfaces, while auth failures do not', async () => {
  const { retry, recovery } = startRetry();
  installClientFetchWrapper();
  recovery.failed();
  network.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await window.fetch('/api/skills');
  expect(retry).not.toHaveBeenCalled();
  network.mockResolvedValueOnce(new Response(null, { status: 200 }));
  await window.fetch('/api/skills');
  expect(retry).toHaveBeenCalledOnce();
});
