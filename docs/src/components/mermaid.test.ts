import { afterEach, expect, test, vi } from 'vitest';
import { scheduleMermaid } from './mermaid';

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
