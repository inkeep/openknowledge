import { cleanup } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { formatShortcut } from '@/lib/keyboard-shortcuts';
import { advanceTime, useControlledTime } from '../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { OnboardingCard } from './OnboardingCard';

const LONGER_THAN_THE_CELEBRATION_MS = 10_000;

afterEach(cleanup);

function renderCard(props: Partial<React.ComponentProps<typeof OnboardingCard>> = {}) {
  const onFinished = vi.fn();
  renderWithI18n(
    <OnboardingCard
      brain={false}
      file={false}
      invited={false}
      usedAgents={false}
      shortcuts={{ file: false, agents: false }}
      onDismiss={() => {}}
      onFinished={onFinished}
      {...props}
    />,
  );
  return { onFinished };
}

test('shows shortcuts only where they work', async () => {
  renderCard({ shortcuts: { file: true, agents: true } });
  await expect.element(page.getByText(formatShortcut('new-item'))).toBeVisible();
  await expect.element(page.getByText(formatShortcut('open-ask-ai'))).toBeVisible();
  cleanup();
  renderCard({ shortcuts: { file: false, agents: true } });
  await expect.element(page.getByText(formatShortcut('open-ask-ai'))).toBeVisible();
  expect(page.getByText(formatShortcut('new-item')).query()).toBeNull();
  cleanup();
  renderCard({ shortcuts: { file: false, agents: false } });
  await expect.element(page.getByText('Use with agents')).toBeVisible();
  expect(page.getByText(formatShortcut('new-item')).query()).toBeNull();
  expect(page.getByText(formatShortcut('open-ask-ai')).query()).toBeNull();
});

test('says so once every step is done, then finishes', async () => {
  useControlledTime();
  const { onFinished } = renderCard({ brain: true, file: true, invited: null, usedAgents: true });
  await expect.element(page.getByRole('status')).toHaveTextContent("You're all set up!");
  expect(page.getByRole('list').query()).toBeNull();
  expect(onFinished).not.toHaveBeenCalled();
  await advanceTime(LONGER_THAN_THE_CELEBRATION_MS);
  await advanceTime(LONGER_THAN_THE_CELEBRATION_MS);
  expect(onFinished).toHaveBeenCalledOnce();
});
