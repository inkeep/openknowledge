import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createResizeThrottle } from './terminal-resize-throttle';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
});

test('a lone resize goes at once, a burst goes once more when the interval ends, and an idle interval sends nothing', () => {
  const apply = vi.fn();
  const throttle = createResizeThrottle(apply, 100);
  throttle.request();
  expect(apply).toHaveBeenCalledTimes(1);
  throttle.request();
  throttle.request();
  expect(apply).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(100);
  expect(apply).toHaveBeenCalledTimes(2);

  throttle.request();
  expect(apply).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(100);
  expect(apply).toHaveBeenCalledTimes(3);
  vi.advanceTimersByTime(100);
  expect(apply).toHaveBeenCalledTimes(3);
  throttle.request();
  expect(apply).toHaveBeenCalledTimes(4);
});

test('a resize still waiting when the terminal closes is not sent', () => {
  const apply = vi.fn();
  const throttle = createResizeThrottle(apply, 100);
  throttle.request();
  throttle.request();
  throttle.cancel();
  vi.advanceTimersByTime(1_000);
  expect(apply).toHaveBeenCalledTimes(1);
});
