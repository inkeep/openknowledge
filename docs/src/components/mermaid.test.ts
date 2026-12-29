import { catchError } from 'next/error';
import { Children, isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  __test_announceFailure as announceFailure,
  __test_createPromiseCache as createPromiseCache,
  __test_renderDiagram as renderDiagram,
  scheduleMermaid,
} from './mermaid';

const { mermaid, invalidChart } = vi.hoisted(() => {
  const invalidChart = 'graph TD; A-->';
  let theme: string | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const mermaid = {
    initialize: (config: { theme?: string }) => {
      theme = config.theme;
    },
    render: (_id: string, chart: string) => {
      const run = queue.then(async () => {
        const drawnWith = theme;
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (chart === invalidChart) throw new Error('Parse error on line 1');
        return { svg: `${chart} drawn ${drawnWith}` };
      });
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
  return { mermaid, invalidChart };
});

vi.mock(import('next/error'), { spy: true });
vi.mock('mermaid', () => ({ default: mermaid }));
vi.mock('./mermaid-plugins', () => ({ registerMermaidPlugins: async () => {} }));

const [failedDiagram] = vi.mocked(catchError).mock.calls.flat();

beforeEach(() => {
  vi.stubGlobal('document', { body: {} });
  vi.stubGlobal('getComputedStyle', () => ({ fontFamily: 'Inter' }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function observeDiagram() {
  const mount = vi.fn();
  const container = {} as Element;
  const observe = vi.fn();
  const disconnect = vi.fn();
  let notify: (entries: { isIntersecting: boolean }[]) => void;
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: typeof notify) {
        notify = callback;
      }
      observe = observe;
      disconnect = disconnect;
    },
  );
  const idle = vi.fn<(callback: () => void) => number>(() => 7);
  const cancelIdle = vi.fn();
  vi.stubGlobal('window', { requestIdleCallback: idle, cancelIdleCallback: cancelIdle });
  const stop = scheduleMermaid(container, mount);
  const intersect = (isIntersecting: boolean) => notify([{ isIntersecting }]);
  return { mount, container, observe, disconnect, intersect, idle, cancelIdle, stop };
}

test('a diagram waits for proximity and then idle time before mounting', () => {
  const { mount, container, observe, disconnect, intersect, idle } = observeDiagram();
  expect(mount).not.toHaveBeenCalled();
  expect(observe).toHaveBeenCalledWith(container);
  intersect(false);
  expect(idle).not.toHaveBeenCalled();
  intersect(true);
  expect(disconnect).toHaveBeenCalled();
  expect(mount).not.toHaveBeenCalled();
  expect(idle).toHaveBeenCalledOnce();
  idle.mock.calls[0][0]();
  expect(mount).toHaveBeenCalledOnce();
});

test('a diagram in view mounts even when the main thread never becomes idle', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { mount, intersect } = observeDiagram();
  vi.stubGlobal('window', {
    requestIdleCallback: (callback: () => void, options?: IdleRequestOptions) =>
      options?.timeout === undefined ? 0 : setTimeout(callback, options.timeout),
    cancelIdleCallback: clearTimeout,
  });
  intersect(true);
  vi.runAllTimers();
  expect(mount).toHaveBeenCalledOnce();
});

test('unmount cancels idle work and prevents queued observations from scheduling more', () => {
  const { stop, intersect, idle, cancelIdle } = observeDiagram();
  intersect(true);
  stop?.();
  expect(cancelIdle).toHaveBeenCalledWith(7);
  intersect(true);
  expect(idle).toHaveBeenCalledOnce();
});

test('without idle callbacks a diagram schedules a cancellable timer on intersection', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const first = observeDiagram();
  const second = observeDiagram();
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  first.intersect(true);
  second.intersect(true);
  expect(first.mount).not.toHaveBeenCalled();
  first.stop?.();
  vi.advanceTimersByTime(0);
  expect(first.mount).not.toHaveBeenCalled();
  expect(second.mount).toHaveBeenCalledOnce();
});

test('a browser without an intersection observer mounts the diagram immediately', () => {
  vi.stubGlobal('IntersectionObserver', undefined);
  const mount = vi.fn();
  scheduleMermaid({} as Element, mount);
  expect(mount).toHaveBeenCalledOnce();
});

test('a pending intersection cannot schedule a diagram after unmount', () => {
  const { stop, intersect, idle, disconnect } = observeDiagram();
  stop?.();
  expect(disconnect).toHaveBeenCalled();
  intersect(true);
  expect(idle).not.toHaveBeenCalled();
});

test('a failed diagram stays failed until a retry asks for a fresh attempt', async () => {
  const cachePromise = createPromiseCache<string>();
  const pending = Promise.withResolvers<string>();
  const first = cachePromise('chart', () => pending.promise);
  const other = cachePromise('other', async () => 'other diagram');
  expect(cachePromise('chart', async () => 'duplicate')).toBe(first);

  const failure = new Error('diagram unavailable');
  pending.reject(failure);
  await expect(first).rejects.toBe(failure);
  const unrequestedAttempt = vi.fn(async () => 'unrequested diagram');
  expect(cachePromise('chart', unrequestedAttempt)).toBe(first);
  expect(unrequestedAttempt).not.toHaveBeenCalled();

  cachePromise.forgetRejected();
  const retry = cachePromise('chart', async () => 'recovered diagram');
  await expect(retry).resolves.toBe('recovered diagram');
  expect(cachePromise('chart', async () => 'duplicate')).toBe(retry);
  expect(cachePromise('other', async () => 'duplicate')).toBe(other);
});

test('a failed diagram offers a local retry that asks for a fresh attempt and resets its boundary', () => {
  expect.assert(failedDiagram, 'Missing diagram error boundary');
  const reset = vi.fn();
  const onRetry = vi.fn();
  const result = failedDiagram(
    { onRetry, reportFailure: vi.fn() },
    { error: new Error('load failure'), reset, retry: vi.fn() },
  );
  expect.assert(isValidElement<{ children: ReactNode }>(result));
  const html = renderToStaticMarkup(result);
  expect(html).toContain('Retry');
  expect(html).not.toContain('load failure');
  const retry = Children.toArray(result.props.children).find(
    (child) => isValidElement(child) && child.type === 'button',
  );
  expect.assert(isValidElement<{ type: string; onClick: () => void }>(retry));
  expect(retry.props.type).toBe('button');
  retry.props.onClick();
  expect(onRetry).toHaveBeenCalledOnce();
  expect(reset).toHaveBeenCalledOnce();
});

test('each diagram is drawn in its own theme while other diagrams are still rendering', async () => {
  const diagrams = await Promise.all([
    renderDiagram('first', 'light'),
    renderDiagram('second', 'dark'),
    renderDiagram('third', 'light'),
  ]);
  expect(diagrams.map(({ svg }) => svg)).toEqual([
    'first drawn default',
    'second drawn dark',
    'third drawn default',
  ]);
});

test('a diagram queued after one that failed to render is still drawn', async () => {
  const failed = renderDiagram(invalidChart, 'light');
  const next = renderDiagram('after', 'dark');
  await expect(failed).rejects.toThrow('Parse error on line 1');
  await expect(next).resolves.toMatchObject({ svg: 'after drawn dark' });
});

test('a retry that fails again empties the status and waits before announcing the same failure', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const status: boolean[] = [];
  const report = (failed: boolean) => status.push(failed);

  const firstFailure = announceFailure(report);
  vi.advanceTimersByTime(500);
  expect(status).toEqual([true]);

  firstFailure();
  expect(status).toEqual([true, false]);
  announceFailure(report);
  vi.advanceTimersByTime(349);
  expect(status).toEqual([true, false]);
  vi.advanceTimersByTime(151);
  expect(status).toEqual([true, false, true]);
});

test('a diagram that recovers before its failure is announced leaves the status empty', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const status: boolean[] = [];
  const recovered = announceFailure((failed) => status.push(failed));
  recovered();
  vi.runAllTimers();
  expect(status).toEqual([false]);
});
