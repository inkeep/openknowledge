import { expect, test, vi } from 'vitest';
import { createSameFrameRepaint } from './terminal-render-flush';

test('an xterm that moved the internal the repaint uses is still refreshed, and said once', () => {
  const refresh = vi.fn();
  const warn = vi.fn();
  const repaint = createSameFrameRepaint({ rows: 24, refresh }, warn);
  repaint();
  repaint();
  expect(refresh.mock.calls).toEqual([
    [0, 23],
    [0, 23],
  ]);
  expect(warn).toHaveBeenCalledOnce();
});
