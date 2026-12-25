import { expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { TerminalStartingNotice } from './TerminalStartingNotice';

test('a start that takes unusually long is explained in the region already announced, with a Reload that works over a terminal the notice lets clicks through to', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const navigations = catchPageNavigations();
  renderWithI18n(<TerminalStartingNotice className="pointer-events-none" />);
  const region = page.getByRole('status');
  const reload = page.getByRole('button', { name: 'Reload' });
  await expect.element(region).toHaveTextContent('Starting terminal…');
  await expect.element(reload).not.toBeInTheDocument();
  const announced = region.element();

  await vi.advanceTimersByTimeAsync(8_000);
  await expect.element(region).toMatchTextContent('taking longer than usual');
  expect(region.elements()).toEqual([announced]);
  expect(announced.contains(reload.element())).toBe(false);
  await reload.click();
  expect(navigations.map(({ navigationType }) => navigationType)).toEqual(['reload']);
});
