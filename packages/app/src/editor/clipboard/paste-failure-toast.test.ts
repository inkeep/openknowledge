import { beforeEach, expect, test, vi } from 'vitest';
import { toast } from '@/lib/toast';
import { notifyPasteDegraded, resetPasteFailureThrottle } from './paste-failure-toast.ts';

beforeEach(resetPasteFailureThrottle);

test('a run of pastes that lose their formatting is said once, and again after a while', () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
  const show = vi.spyOn(toast, 'show');

  notifyPasteDegraded('wysiwyg');
  notifyPasteDegraded('wysiwyg');
  expect(show).toHaveBeenCalledExactlyOnceWith({
    title: expect.stringContaining('plain text'),
    tone: 'error',
  });

  notifyPasteDegraded('another place', 'Pasted without linking.');
  expect(show).toHaveBeenLastCalledWith({ title: 'Pasted without linking.', tone: 'error' });

  vi.setSystemTime(1_003_001);
  notifyPasteDegraded('wysiwyg');
  expect(show).toHaveBeenCalledTimes(3);
  vi.useRealTimers();
});
