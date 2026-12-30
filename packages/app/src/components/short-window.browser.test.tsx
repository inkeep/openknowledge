import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { centerOf } from '@/test-utils/chromium-touch.test-helper';
import { framesPassed } from '../../tests/foundation/controlled-time.test-helper';
import { part, takesTheClick } from './side-panel-window.test-helper';
import { openWebWindow } from './web-window.test-helper';

test('a short window keeps both bars and edits the chosen word', async ({ signal }) => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await openWebWindow({
    documents: {
      'Trip.md': 'Bring the **maps**.\n\nCheck the tide.\n\nBook the train.\n\nPack the tent.',
    },
    viewport: { width: 852, height: 393 },
  });
  const editor = page.getByRole('textbox', { name: 'Page content', exact: true });
  const word = editor.getByText('maps', { exact: true });
  await expect.element(word).toBeVisible();
  await page.viewport(852, 160);
  word.element().scrollIntoView({ block: 'nearest' });
  await expect.poll(() => takesTheClick(word.element())).toBe(true);
  expect(editor.element()).not.toHaveFocus();
  expect(part('[data-app-header]')).toBeVisible();
  expect(part('[data-editor-area-header]')).toBeVisible();
  const before = centerOf(word.element());
  await word.click();
  await expect.element(editor).toHaveFocus();
  await framesPassed(signal);
  expect(centerOf(word.element())).toEqual(before);
  await userEvent.keyboard('x');
  await expect.element(editor).toMatchTextContent('Bring the maxps.');
  expect(part('[data-app-header]')).toBeVisible();
  expect(part('[data-editor-area-header]')).toBeVisible();
});
