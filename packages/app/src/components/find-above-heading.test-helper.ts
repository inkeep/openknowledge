import { expect, onTestFinished, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { openBrainWindow } from './brain-window.test-helper';

export async function expectFindClearsFirstHeading(
  { width, height }: { width: number; height: number },
  openFind: () => Promise<void>,
): Promise<void> {
  vi.stubGlobal('__OK_EDITOR_MODE__', 'wysiwyg');
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  await openBrainWindow({
    viewport: { width: 1440, height: 900 },
    documents: ['notes.md'],
    documentText: () => 'Quarterly plan',
  });
  await page.getByRole('treeitem', { name: 'notes.md', exact: true }).dblClick();
  await page.getByText('Quarterly plan', { exact: true }).click();
  await userEvent.keyboard('{ControlOrMeta>}{Alt>}1{/Alt}{/ControlOrMeta}');
  await page.viewport(width, height);
  const heading = page.getByRole('heading', { name: 'Quarterly plan', exact: true });
  await expect.element(heading).toBeVisible();
  await document.fonts.ready;
  const textTop = () => {
    const line = document.createRange();
    line.selectNodeContents(heading.element());
    return line.getBoundingClientRect().top;
  };
  const closedTop = textTop();

  await openFind();
  const bar = page.getByTestId('find-replace-bar');
  const field = bar.getByRole('textbox', { name: 'Find', exact: true });
  await expect.element(field).toHaveFocus();
  await field.fill('plan');
  const match = heading.getByText('plan', { exact: true });
  await expect.element(match).toBeVisible();
  const barBottom = bar.element().getBoundingClientRect().bottom;
  const matchBox = match.element().getBoundingClientRect();
  expect(textTop(), 'first heading text').toBeGreaterThanOrEqual(barBottom);
  expect(matchBox.top, 'active match').toBeGreaterThanOrEqual(barBottom);
  expect(matchBox.bottom).toBeLessThanOrEqual(height);
  expect(matchBox.left).toBeGreaterThanOrEqual(0);
  expect(matchBox.right).toBeLessThanOrEqual(width);

  await bar.getByRole('button', { name: 'Close find' }).click();
  await expect.element(bar).not.toBeInTheDocument();
  expect(textTop()).toBe(closedTop);
}
