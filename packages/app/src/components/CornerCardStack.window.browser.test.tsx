import { act } from '@testing-library/react';
import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { editorWindowMinSize } from '../../../desktop/src/main/window-min-size.ts';
import { openCornerWindow } from './corner-stack-window.test-helper';
import { cornerCardCount } from './proactive-cards.test-helper';

test('a due card arrives without taking focus, gives way to the sidebar control under it, keeps its draft wherever the person goes, fits the smallest window and stays closed', async () => {
  const opened = await openCornerWindow({ feedback: true });
  const brainPath = opened.router.state.location.pathname;
  const card = page.getByRole('region', { name: 'Share feedback', exact: true });
  await expect.element(card).toBeVisible();
  expect(card.element().contains(document.activeElement)).toBe(false);

  const sidebar = page.getByRole('navigation', { name: 'Workspace', exact: true });
  const beneath = sidebar.getByRole('button', { name: /^Report a bug/ });
  const topmostOver = (element: Element) => {
    const box = element.getBoundingClientRect();
    return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  };
  const expectCardGivesWay = async (state: 'collapsed' | 'expanded') => {
    await expect.element(sidebar).toHaveAttribute('data-state', state);
    await expect
      .poll(() => card.element().contains(topmostOver(beneath.element())), {
        message: `the card covers the control, ${state}`,
      })
      .toBe(true);
    act(() => beneath.element().focus());
    await userEvent.keyboard('{Shift>}{Tab}{/Shift}{Tab}');
    await expect.element(beneath).toHaveFocus();
    await expect
      .poll(() => beneath.element().contains(topmostOver(beneath.element())), {
        message: `the focused control shows, ${state}`,
      })
      .toBe(true);
  };
  const toggle = page.getByRole('button', { name: 'Workspace sidebar', exact: true });
  await expectCardGivesWay('collapsed');
  await toggle.click();
  await expectCardGivesWay('expanded');
  await toggle.click();

  await card.getByRole('radio', { name: 'Good', exact: true }).click();
  const note = card.getByRole('textbox', { name: 'Tell us more (optional)' });
  await note.fill('half a thought');
  await act(() => opened.router.navigate({ href: `${brainPath}?settings=preferences` }));
  await expect.element(page.getByTestId('brain-settings-dialog')).toBeVisible();
  await act(() => opened.router.navigate({ to: '/this-device' }));
  await expect.element(page.getByTestId('brain-settings-dialog')).not.toBeInTheDocument();
  await expect.element(card).toBeVisible();
  await expect.element(note).toHaveValue('half a thought');

  const smallest = editorWindowMinSize('darwin');
  await page.viewport(smallest.width, smallest.height);
  const header = page.getByRole('banner').element().getBoundingClientRect();
  const box = card.element().getBoundingClientRect();
  expect(box.top).toBeGreaterThanOrEqual(header.bottom);
  expect(box.left).toBeGreaterThanOrEqual(0);
  expect(box.right).toBeLessThanOrEqual(smallest.width);
  expect(box.bottom).toBeLessThanOrEqual(smallest.height);

  await card.getByRole('button', { name: 'Close', exact: true }).click();
  await expect.element(card).not.toBeInTheDocument();
  expect(document.activeElement, 'focus after the card closes').not.toBe(document.body);
  await act(() => opened.router.navigate({ to: brainPath }));
  await expect
    .element(page.getByRole('treeitem', { name: 'note-0.md', exact: true }))
    .toBeVisible();
  expect(cornerCardCount()).toBe(0);
});
