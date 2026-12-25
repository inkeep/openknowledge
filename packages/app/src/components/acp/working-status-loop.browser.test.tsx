import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { useThinkingLine } from './working-status';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test('each turn opens on a line of its own, and with no turn running no timer is kept', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const random = vi.spyOn(Math, 'random').mockReturnValue(0);
  const { result, rerender } = renderHook((turnActive: boolean) => useThinkingLine(turnActive), {
    initialProps: false,
  });
  expect(vi.getTimerCount()).toBe(0);

  random.mockReturnValue(0.5);
  rerender(true);
  const firstTurn = result.current;
  expect(vi.getTimerCount()).toBe(1);

  rerender(false);
  expect(vi.getTimerCount()).toBe(0);

  random.mockReturnValue(0);
  rerender(true);
  expect(result.current).not.toBe(firstTurn);
});
