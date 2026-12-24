import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup } from '@testing-library/react';
import { expect, onTestFinished, test } from 'vitest';
import { commands, page } from 'vitest/browser';
import { brainDocumentSocket } from '@/cloud-web/desktop-window/brain-document-socket.test-helper';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer,
} from '@/cloud-web/desktop-window/brain-server-stand-in.test-helper';
import { openDesktopWindow } from '@/cloud-web/desktop-window/desktop-window.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { WINDOW_MIN_SIZE } from '../../../desktop/src/main/window-min-size.ts';
import { titlebarReservePx } from './titlebar-reserve.test-helper';

const LONG_PATH =
  'research and planning/interviews with customers in the second quarter/notes from the long conversation about zooming the window out.md';

test.each([
  { percent: 120, zoomLevel: 1 },
  { percent: 100, zoomLevel: 0 },
  { percent: 76, zoomLevel: -1.5 },
  { percent: 48, zoomLevel: -4 },
])(
  'in a macOS note window at $percent% zoom a long path ends before the Markdown button',
  async ({ zoomLevel }) => {
    const brainId = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
    if (brainId === undefined) throw new Error('the fixture brain id was refused');
    const zoom = 1.2 ** zoomLevel;
    const root = document.documentElement;
    const stylesheet = document.createElement('style');
    stylesheet.textContent = await commands.buildAppStylesheet();
    document.head.append(stylesheet);
    root.classList.add('electron-mode', 'electron-platform-darwin');
    root.style.setProperty('--ok-window-zoom', String(zoom));
    onTestFinished(() => {
      cleanup();
      queryClient.clear();
      root.style.removeProperty('--ok-window-zoom');
      root.classList.remove('electron-mode', 'electron-platform-darwin');
      stylesheet.remove();
    });
    const { width, height } = WINDOW_MIN_SIZE.EDITOR;
    await page.viewport(Math.round(width / zoom), Math.round(height / zoom));
    serveBrainToThePage({
      documents: [LONG_PATH],
      WebSocket: brainDocumentSocket('A note with a long path'),
    });
    await openDesktopWindow({
      windowKind: 'note',
      startTarget: {
        kind: 'brain',
        brain: { host: 'device', brainId },
        destination: { kind: 'doc', path: storedDocumentPath(LONG_PATH) },
      },
      answers: {
        open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }),
        recentBrains: () => [],
      },
      prepare: signedOutThisComputer,
    });

    const header = page.getByRole('banner');
    const markdownButton = header.getByRole('button', { name: 'Markdown editor' });
    await expect.element(markdownButton).toBeVisible();
    const path = header.getByRole('navigation', { name: 'breadcrumb' });
    const pageName = path.getByTitle(/^notes from the long conversation/);
    await expect.element(pageName).toBeVisible();
    expect(pageName.element().scrollWidth, 'the path is too long to fit').toBeGreaterThan(
      pageName.element().clientWidth,
    );

    const pathBox = path.element().getBoundingClientRect();
    expect(pathBox.left).toBeGreaterThanOrEqual(titlebarReservePx(document.body, 'left'));
    expect(pathBox.width).toBeGreaterThan(0);
    expect(pathBox.right).toBeLessThan(markdownButton.element().getBoundingClientRect().left);
  },
);
