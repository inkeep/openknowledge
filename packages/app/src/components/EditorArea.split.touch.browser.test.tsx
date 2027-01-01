import { expect, onTestFinished, test, vi } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import { applyToggleAtEveryWidth } from '@/lib/sidebar-pin-store';
import { centerOf, tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import {
  openEmptySplit,
  openFolderSplit,
  panelOpen,
  readyToType,
} from './EditorArea.split.test-helper';
import { twoFrames } from './file-tree-window.test-helper';
import { paneButton } from './pane-window.test-helper';

test('an embedded empty tab keeps the control under the finger until it acts', async () => {
  const host = vi
    .spyOn(navigator, 'userAgent', 'get')
    .mockReturnValue(`${navigator.userAgent} Cursor/1.0`);
  onTestFinished(() => host.mockRestore());
  applyToggleAtEveryWidth('left', 'open');
  const { empty, log, create, sentPaths } = await openEmptySplit('right');
  await paneButton('Agents').click();
  await log.click();
  const prompt = empty.getByRole('button', { name: 'Copy Write an overview prompt' });
  await expect.element(prompt).toBeVisible();
  const target = create.element();
  await tapElementCenter(target, async () => {
    await twoFrames();
    expect(target.isConnected).toBe(true);
  });
  await expect.element(empty).toHaveAttribute('aria-current', 'true');
  await expect.element(prompt).not.toBeInTheDocument();
  await readyToType();
  await userEvent.keyboard('Tide{Enter}');
  await expect.element(empty.getByRole('textbox', { name: 'Page content' })).toBeVisible();
  await expect.poll(() => sentPaths('create')).toHaveLength(1);
  await expect.element(log).toBeVisible();
});

test('a folder is the active half as soon as a finger scrolls it', async () => {
  const { target } = await openFolderSplit('left');
  await expect.element(panelOpen).toBeVisible();
  const { x, y } = centerOf(target.getByRole('link', { name: /Tide 20/ }).element());
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', by?: number) =>
    cdp().send('Input.dispatchTouchEvent', {
      type,
      touchPoints: by === undefined ? [] : [{ x, y: y - by }],
    });
  await touch('touchStart', 0);
  try {
    for (const by of [20, 60, 120]) await touch('touchMove', by);
    await expect.element(target).toHaveAttribute('aria-current', 'true');
    await expect.element(panelOpen).not.toBeInTheDocument();
  } finally {
    await touch('touchEnd');
  }
});
