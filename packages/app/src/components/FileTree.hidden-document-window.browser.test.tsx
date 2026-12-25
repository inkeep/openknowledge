import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  eventually,
  focusedInTree,
  focusRow,
  selectedRowNames,
  treeRow,
  treeScroller,
  twoFrames,
} from './file-tree-window.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

const documentText = (path: string) => `The text of ${path}`;

const marker = page.getByRole('button', { name: 'Show hidden files', exact: true });

async function open(path: string): Promise<void> {
  window.location.hash = `#/${path}`;
  await expect.element(page.getByText(documentText(path), { exact: true })).toBeVisible();
}

function openWindowWithHiddenPages() {
  return openPaneWindow({
    viewport: { width: 1600, height: 480 },
    documents: [
      'first.md',
      ...Array.from({ length: 20 }, (_, index) => `note-${index + 10}.md`),
      'zz-last.md',
      '.drafts/outline.mdx',
      'work/plan.md',
      'work/.private.md',
      '.openknowledge/notes.md',
    ],
    documentText,
  });
}

test('opening a page Files does not list clears the last row and scrolls nothing, and its folder still opens', async () => {
  await openWindowWithHiddenPages();
  const scroller = await treeScroller();
  await open('zz-last.md');
  await eventually(selectedRowNames).toEqual(['zz-last.md']);
  await eventually(() => scroller.scrollTop).toBeGreaterThan(0);
  scroller.scrollTop = 0;

  await open('.drafts/outline.mdx');

  await eventually(selectedRowNames).toEqual([]);
  await twoFrames();
  expect(scroller.scrollTop).toBe(0);
  expect(treeRow('.drafts').elements()).toEqual([]);
  expect(treeRow('outline.mdx').elements()).toEqual([]);
  scroller.scrollTop = scroller.scrollHeight;
  await expect.element(treeRow('zz-last.md')).toBeInViewport();
  expect(selectedRowNames()).toEqual([]);

  scroller.scrollTop = 0;
  await expect.element(treeRow('work')).toHaveAttribute('aria-expanded', 'false');
  await open('work/.private.md');
  await expect.element(treeRow('work')).toHaveAttribute('aria-expanded', 'true');
  await twoFrames();
  await expect.element(treeRow('work')).toHaveAttribute('aria-expanded', 'true');
  expect(selectedRowNames()).toEqual([]);
  expect(scroller.scrollTop).toBe(0);
});

test('the marker shows and selects the row of an open page in a dot folder, and hiding it again clears the row', async () => {
  await openWindowWithHiddenPages();
  await open('.drafts/outline.mdx');
  await expect.element(marker).toBeEnabled();
  const footer = page.getByRole('region', { name: /Document statistics|Editor status bar/ });
  expect(footer.getByRole('button', { name: 'Show hidden files', exact: true }).query()).toBe(
    marker.element(),
  );
  await focusRow('work');
  const button = marker.element();
  if (button instanceof HTMLElement) button.click();

  await expect.element(treeRow('outline.mdx')).toHaveAttribute('aria-selected', 'true');
  await expect.element(marker).not.toBeInTheDocument();
  expect(treeRow('.openknowledge').elements()).toEqual([]);
  expect(focusedInTree()).toBe('work');
  await userEvent.keyboard('{ArrowRight}');
  await expect.element(treeRow('work')).toHaveAttribute('aria-expanded', 'true');

  await page.getByRole('button', { name: 'Tree view options' }).click();
  await page.getByTestId('tree-options-show-hidden-files').click();
  await expect.element(marker).toBeVisible();
  await expect.element(treeRow('outline.mdx')).not.toBeInTheDocument();
  expect(selectedRowNames()).toEqual([]);
});
