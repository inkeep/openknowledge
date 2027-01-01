import { expect } from 'vitest';
import { page } from 'vitest/browser';
import { deepActiveElement } from '@/lib/focus-return';
import { isEditableShortcutTarget } from '@/lib/keyboard-shortcuts';
import { playAnimationsAtTheirOwnSpeed } from '../../tests/foundation/animation-speed';
import { menuItem, openFilesWindow, row, tab } from './file-tree-changes.test-helper';
import { eventually } from './file-tree-window.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

export const SPLIT_VIEWPORT = { width: 2048, height: 900 };
export const LOG_TEXT = 'High tide today.';
const LOG_PAGE = `${LOG_TEXT}\n\n# Moorings\n\n- [ ] Check the mooring\n\n[Visit Tide 10](Atlas/Tide%2010.md)`;
export const panelOpen = page.getByRole('button', { name: /^Hide panel/ });

export const pane = (position: number) =>
  page.getByRole('region', { name: `pane ${position}`, exact: true });

export async function openLog() {
  await row('Log.md').dblClick();
  await expect.element(page.getByText(LOG_TEXT)).toBeVisible();
}

export async function moveLogBeside(side: 'left' | 'right') {
  await tab('Log.md').click({ button: 'right' });
  await menuItem(`Move to new pane ${side === 'left' ? 'right' : 'left'}`).click();
  return { target: pane(side === 'left' ? 1 : 2), beside: pane(side === 'left' ? 2 : 1) };
}

export async function splitBesideLog(side: 'left' | 'right') {
  const { target, beside } = await moveLogBeside(side);
  const log = beside.getByText(LOG_TEXT);
  await log.click();
  await expect.element(beside).toHaveAttribute('aria-current', 'true');
  return { target, log };
}

export async function openFolderSplit(side: 'left' | 'right') {
  await openPaneWindow({
    viewport: SPLIT_VIEWPORT,
    documents: ['Log.md', ...Array.from({ length: 40 }, (_, i) => `Atlas/Tide ${i + 10}.md`)],
    documentText: (path) => (path === 'Log.md' ? LOG_PAGE : `Harbor ${path}`),
  });
  await openLog();
  await row('Atlas').click();
  await expect.element(page.getByRole('heading', { name: 'Atlas' })).toBeVisible();
  return splitBesideLog(side);
}

export async function openEmptySplit(side: 'left' | 'right') {
  playAnimationsAtTheirOwnSpeed();
  const { sentPaths } = await openFilesWindow({
    viewport: SPLIT_VIEWPORT,
    documents: ['Log.md', 'Cove.md'],
    documentText: (path) => (path === 'Log.md' ? LOG_TEXT : 'Two gulls rest.'),
  });
  await openLog();
  await page.getByRole('button', { name: 'New tab', exact: true }).click();
  const { target: empty, log } = await splitBesideLog(side);
  const create = empty.getByRole('button', { name: 'or create a new file' });
  return { empty, log, create, sentPaths };
}

export async function readyToType() {
  await eventually(() => isEditableShortcutTarget(deepActiveElement())).toBe(true);
}
