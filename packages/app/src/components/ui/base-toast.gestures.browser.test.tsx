import { act } from '@testing-library/react';
import { assert, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { BaseToaster } from './base-toast';
import { dragFromBlankTitle, dragFromPadding, dragHorizontally } from './toast-mouse.test-helper';
import { swipeNotice } from './toast-swipe.test-helper';

const DRAG_STEP_PX = 20;

test.for(['mouse on padding', 'mouse after the title', 'touch on letters'] as const)(
  'a swipe from %s dismisses only the addressed notice',
  async (origin) => {
    const dismissed: string[] = [];
    await act(async () => renderWithI18n(<BaseToaster />));
    await act(async () => {
      for (const title of ['Neighbor', 'Short warning']) {
        toast.show({
          title,
          lifetime: { kind: 'until-closed' },
          onDismiss: () => dismissed.push(title),
        });
      }
    });
    const neighbor = page.getByRole('dialog', { name: 'Neighbor' });
    const notice = page.getByRole('dialog', { name: 'Short warning' });
    await expect.element(neighbor).toBeVisible();
    const card = notice.element();
    assert(card instanceof HTMLElement);
    await document.fonts.ready;
    if (origin === 'touch on letters') await swipeNotice(card, 'text');
    else if (origin === 'mouse on padding') await dragFromPadding(card, DRAG_STEP_PX);
    else await dragFromBlankTitle(notice.getByRole('heading').element(), DRAG_STEP_PX);
    expect(dismissed).toEqual(['Short warning']);
    await expect.element(notice).not.toBeInTheDocument();
    await expect.element(neighbor.getByRole('button', { name: 'Close toast' })).toBeVisible();
  },
);

test.for(['ltr', 'rtl'] as const)(
  'in a %s layout, a notice dragged to either side stays whole and in place inside its stack',
  async (dir, { onTestFinished }) => {
    const root = document.documentElement;
    const rootDir = root.dir;
    onTestFinished(() => {
      root.dir = rootDir;
    });
    root.dir = dir;
    await act(async () => renderWithI18n(<BaseToaster />));
    for (const [title, dx] of [
      ['Dragged left', -120],
      ['Dragged right', 120],
    ] as const) {
      await act(async () => {
        toast.show({ title, lifetime: { kind: 'until-closed' } });
      });
      const notice = page.getByRole('dialog', { name: title });
      await expect.element(notice).toBeVisible();
      const card = notice.element();
      const stack = card.closest('[data-slot="toast-stack"]');
      assert(card instanceof HTMLElement && stack instanceof HTMLElement);
      expect(getComputedStyle(card).direction, 'notice text direction').toBe(dir);
      const stackBox = stack.getBoundingClientRect();
      const scrollbarEdge =
        getComputedStyle(stack).direction === 'rtl' ? stackBox.left : stackBox.right;
      expect(scrollbarEdge, 'stack scrollbar edge').toBeGreaterThanOrEqual(0);
      expect(scrollbarEdge, 'stack scrollbar edge').toBeLessThanOrEqual(innerWidth);
      const rest = card.getBoundingClientRect();
      const y = rest.top + rest.height / 2;
      const startX = rest.left + 5;
      let checked = 0;
      const checkInPlace = () => {
        const moved = card.getBoundingClientRect();
        expect(moved.top, 'card top while dragged').toBeCloseTo(rest.top, 0);
        expect(stack.getBoundingClientRect().bottom, 'stack bottom while dragged').toBeCloseTo(
          stackBox.bottom,
          0,
        );
        expect(stack.offsetHeight - stack.clientHeight, 'horizontal scrollbar height').toBe(0);
        expect(stack.scrollLeft, 'stack horizontal scroll').toBe(0);
        expect(getComputedStyle(stack).overflowX, 'stack horizontal scrolling').not.toMatch(
          /auto|scroll/,
        );
        const edge = dx < 0 ? Math.max(moved.left, 0) + 2 : Math.min(moved.right, innerWidth) - 2;
        if (Math.abs(moved.left - rest.left) > 20) {
          expect(
            card.contains(document.elementFromPoint(edge, y)),
            `${title}: its edge shows`,
          ).toBe(true);
          checked++;
        }
      };
      await dragHorizontally(card, startX, startX + dx, y, checkInPlace, DRAG_STEP_PX);
      expect(checked, title).toBeGreaterThan(0);
      await expect.element(notice).not.toBeInTheDocument();
    }
  },
);
