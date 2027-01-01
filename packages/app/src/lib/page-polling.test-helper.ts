import { act } from '@testing-library/react';
import { onTestFinished, vi } from 'vitest';
import { AUTHORIZED_LIST_FRESH_MS } from '@/lib/data/settings-reads';
import { resetPageActivity } from '@/lib/input-modality';

export function controlMinutes() {
  vi.useFakeTimers({
    shouldAdvanceTime: true,
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  resetPageActivity();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  return () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(AUTHORIZED_LIST_FRESH_MS);
    });
}
