import { beforeEach, expect, test, vi } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import { toast } from '@/lib/toast';
import { notifyPasteDegraded, resetPasteFailureThrottle } from './paste-failure-toast.ts';

beforeEach(resetPasteFailureThrottle);

test('warns once about lost formatting and again after a pause or switch', ({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
  switchBrainScope({ brainPath: '/team/a' });
  const show = vi.spyOn(toast, 'show');
  onTestFinished(() => {
    show.mockRestore();
    vi.useRealTimers();
    switchBrainScope({ brainPath: null });
  });

  notifyPasteDegraded('wysiwyg');
  notifyPasteDegraded('wysiwyg');
  expect(show).toHaveBeenCalledExactlyOnceWith({
    title: expect.stringContaining('plain text'),
    tone: 'error',
    scope: 'brain',
  });

  notifyPasteDegraded('another place', 'Pasted without linking.');
  expect(show).toHaveBeenLastCalledWith({
    title: 'Pasted without linking.',
    tone: 'error',
    scope: 'brain',
  });

  vi.setSystemTime(1_003_001);
  notifyPasteDegraded('wysiwyg');
  expect(show).toHaveBeenCalledTimes(3);

  switchBrainScope({ brainPath: '/team/b' });
  show.mockClear();
  notifyPasteDegraded('wysiwyg');
  expect(show).toHaveBeenCalledExactlyOnceWith({
    title: expect.stringContaining('plain text'),
    tone: 'error',
    scope: 'brain',
  });
});
