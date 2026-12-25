import { expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { ONBOARDING_CARD_STORAGE_KEY } from '@/lib/onboarding-card-store';
import { openCornerWindow } from './corner-stack-window.test-helper';
import { cornerCardCount, storedProactiveCards } from './proactive-cards.test-helper';

test('while the setup checklist is open in the workspace sidebar of a brain, a due card stays away and is not counted as shown', async () => {
  localStorage.setItem(
    ONBOARDING_CARD_STORAGE_KEY,
    JSON.stringify({ initialized: true, steps: {} }),
  );
  onTestFinished(() => localStorage.removeItem(ONBOARDING_CARD_STORAGE_KEY));
  await openCornerWindow({ feedback: true });
  await page.getByRole('button', { name: 'Workspace sidebar' }).click();
  const sidebar = page.getByRole('navigation', { name: 'Workspace', exact: true });
  await expect
    .element(sidebar.getByRole('region', { name: 'Get set up', exact: true }))
    .toBeVisible();
  expect(cornerCardCount()).toBe(0);
  expect(storedProactiveCards().doneAt?.feedback ?? null).toBeNull();
});
