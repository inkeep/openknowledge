import { Terminal } from '@xterm/xterm';
import { expect, onTestFinished, test, vi } from 'vitest';
import { createSameFrameRepaint } from './terminal-render-flush';

const twoFrames = () =>
  new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

test('a terminal closed while it scrolls, right after a repaint, draws nothing more', async () => {
  const pane = document.createElement('div');
  document.body.append(pane);
  const uncaught = vi.fn((event: ErrorEvent) => event.preventDefault());
  window.addEventListener('error', uncaught);
  onTestFinished(() => {
    window.removeEventListener('error', uncaught);
    pane.remove();
  });
  const terminal = new Terminal({ rows: 5 });
  terminal.open(pane);
  await new Promise<void>((written) => terminal.write('line\r\n'.repeat(20), written));
  await twoFrames();
  const repaint = createSameFrameRepaint(terminal);
  const drawn = vi.fn();
  terminal.onRender(drawn);

  terminal.scrollToTop();
  repaint();
  expect(drawn).toHaveBeenCalledOnce();
  terminal.scrollToBottom();
  expect(terminal.buffer.active.viewportY).toBeGreaterThan(0);
  terminal.dispose();
  await twoFrames();

  expect(uncaught.mock.calls.map(([event]) => event.message)).toEqual([]);
});
