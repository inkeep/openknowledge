import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { liveTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { WHILE_DRAWN_IN_SOFTWARE } from '@/cloud-web/desktop-window/terminal-tui-screen.test-helper';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { TerminalPanel } from './TerminalPanel';

function bridgeTo(terminal: OkDesktopBridge['terminal']): OkDesktopBridge {
  return {
    terminal,
    shell: { openExternal: async () => {} },
    project: { checkTargetExists: async () => 'exists' },
    config: { e2eSmoke: false },
    accessibility: { isScreenReaderActive: () => false, onScreenReaderChanged: () => () => {} },
    platform: 'darwin',
  } as unknown as OkDesktopBridge;
}

function terminalScreen(): Element {
  const screen = document.querySelector('.xterm-screen');
  if (screen === null) throw new Error('the panel opened no terminal');
  return screen;
}

function rendererInUse(): 'webgl' | 'dom' | 'none' {
  if (terminalScreen().querySelector('.xterm-rows') !== null) return 'dom';
  const canvases = Array.from(terminalScreen().querySelectorAll('canvas'));
  return canvases.some((canvas) => canvas.getContext('webgl2') !== null) ? 'webgl' : 'none';
}

async function redPixels(): Promise<number> {
  const png = await page.screenshot({ element: terminalScreen(), scale: 'css', save: false });
  const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
  const context = new OffscreenCanvas(image.width, image.height).getContext('2d');
  if (context === null) throw new Error('expected a canvas context');
  context.drawImage(image, 0, 0);
  const { data } = context.getImageData(0, 0, image.width, image.height);
  let red = 0;
  for (let at = 0; at < data.length; at += 4) {
    const [r = 0, g = 0, b = 0] = data.subarray(at, at + 3);
    if (r - Math.max(g, b) > 100) red += 1;
  }
  return red;
}

test('the terminal panel draws with WebGL, and written text appears on its screen', async () => {
  const shells = liveTerminalPaneAnswers();
  renderWithI18n(
    <div className="h-60 w-[40rem]">
      <TerminalPanel bridge={bridgeTo(shells.terminal)} />
    </div>,
  );
  await expect
    .poll(() => shells.requests.start, WHILE_DRAWN_IN_SOFTWARE)
    .toEqual(['live-terminal-1']);

  expect(rendererInUse()).toBe('webgl');
  expect(await redPixels()).toBe(0);

  shells.print('live-terminal-1', '\x1b[31mred text\x1b[0m');

  await expect.poll(redPixels, WHILE_DRAWN_IN_SOFTWARE).toBeGreaterThan(0);
});
