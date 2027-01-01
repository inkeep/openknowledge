import { expect } from 'vitest';
import { page } from 'vitest/browser';
import { deepActiveElement } from '@/lib/focus-return';
import { isEditableShortcutTarget } from '@/lib/keyboard-shortcuts';
import { playAnimationsAtTheirOwnSpeed } from '../../tests/foundation/animation-speed';
import { menuItem, openFilesWindow, row, tab } from './file-tree-changes.test-helper';
import { eventually } from './file-tree-window.test-helper';

const pane = (position: number) =>
  page.getByRole('region', { name: `pane ${position}`, exact: true });

export async function openEmptySplit(emptySide: 'left' | 'right') {
  playAnimationsAtTheirOwnSpeed();
  const { sentPaths } = await openFilesWindow({
    viewport: { width: 2048, height: 900 },
    documents: ['Log.md', 'Cove.md'],
    documentText: (path) => (path === 'Log.md' ? 'High tide today.' : 'Two gulls rest.'),
  });
  await row('Log.md').dblClick();
  await expect.element(page.getByText('High tide today.')).toBeVisible();
  await page.getByRole('button', { name: 'New tab', exact: true }).click();
  await tab('Log.md').click({ button: 'right' });
  await menuItem(`Move to new pane ${emptySide === 'left' ? 'right' : 'left'}`).click();
  const empty = pane(emptySide === 'left' ? 1 : 2);
  const other = pane(emptySide === 'left' ? 2 : 1);
  const log = other.getByText('High tide today.');
  await log.click();
  await expect.element(other).toHaveAttribute('aria-current', 'true');
  const create = empty.getByRole('button', { name: 'or create a new file' });
  return { empty, log, create, sentPaths };
}

export async function readyToType() {
  await eventually(() => isEditableShortcutTarget(deepActiveElement())).toBe(true);
}
