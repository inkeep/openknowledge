import { expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { applyToggleAtEveryWidth } from '@/lib/sidebar-pin-store';
import { tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import { openEmptySplit, readyToType } from './EditorArea.empty-split.test-helper';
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
