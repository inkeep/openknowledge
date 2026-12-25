import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import {
  activityRow,
  folderState,
  installDesktop,
  renderFolderSync,
  uninstallDesktop,
} from '@/components/CloudFolderBadge.test-helper';
import {
  applyTheme,
  THEME_CASES,
  withAppStylesheet,
} from '../../../tests/foundation/theme-cases.test-helper';
import {
  settleAnimations,
  textMeasurement,
} from '../../../tests/foundation/theme-contrast.test-helper';

withAppStylesheet();

afterEach(() => {
  uninstallDesktop();
});

const LOSS_ROW = activityRow({
  id: 'loss',
  path: '',
  kind: 'info',
  reason: 'unsaved-edits-may-be-lost',
  unseen: true,
});

const SIGN_IN_ROW = activityRow({
  id: 'sign-in',
  path: '',
  kind: 'error',
  reason: 'auth',
  unseen: true,
});

async function signInRatio(unseen: 'true' | undefined): Promise<number> {
  const detail = await screen.findByText('A sign-in problem paused folder sync');
  expect(detail).toBeVisible();
  await waitFor(() => expect(detail.closest('li')?.dataset.unseen).toBe(unseen));
  await settleAnimations();
  return textMeasurement(detail).ratio;
}

describe.each(THEME_CASES)('in the $id $kind theme', (theme) => {
  test('the unsaved edits notice keeps its text, time and Dismiss readable', async () => {
    applyTheme(theme);
    installDesktop(folderState({ unseen: 1, activity: [LOSS_ROW] }));
    renderFolderSync({ badge: false });
    const notice = await screen.findByTestId('cloud-folder-loss-notice');
    await settleAnimations();

    const [copy, time] = Array.from(notice.querySelectorAll(':scope > span'));
    if (copy === undefined || time === undefined) throw new Error('the notice has no text');
    const dismiss = within(notice).getByTestId('cloud-folder-loss-notice-dismiss');
    for (const part of [copy, time, dismiss])
      expect(textMeasurement(part).ratio).toBeGreaterThanOrEqual(4.5);
  });
});

describe.each(THEME_CASES.filter(({ id }) => id === 'default'))(
  'in the default $kind theme',
  (theme) => {
    test('a sign-in notice stays readable once opening settings marked it read', async () => {
      applyTheme(theme);
      installDesktop(folderState({ unseen: 1, activity: [SIGN_IN_ROW] }));
      renderFolderSync({ badge: false });

      expect(await signInRatio(undefined)).toBeGreaterThanOrEqual(4.5);
    });

    test('an unread sign-in notice shown by a settings search stays readable', async () => {
      applyTheme(theme);
      installDesktop(folderState({ unseen: 1, activity: [SIGN_IN_ROW] }));
      renderFolderSync({ badge: false, search: 'notices' });

      expect(await signInRatio('true')).toBeGreaterThanOrEqual(4.5);
    });
  },
);
