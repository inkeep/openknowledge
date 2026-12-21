import { screen, waitFor } from '@testing-library/react';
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

const SIGN_IN_ROW = activityRow({
  id: 'a0',
  path: '',
  kind: 'error',
  at: Date.now() - 60_000,
  detail: 'Cloud authentication failed. Sign in again.',
  reason: 'auth',
  unseen: true,
});

const DEFAULT_THEMES = THEME_CASES.filter((theme) => theme.id === 'default');

async function measuredDetail(unseen: 'true' | null) {
  const detail = await screen.findByTestId('cloud-folder-notice-detail');
  expect(detail).toHaveTextContent('A sign-in problem paused folder sync');
  expect(detail).toBeVisible();
  await waitFor(() =>
    expect(screen.getByTestId('cloud-folder-notice-detail').closest('li')?.dataset.unseen).toBe(
      unseen ?? undefined,
    ),
  );
  await settleAnimations();
  return textMeasurement(screen.getByTestId('cloud-folder-notice-detail')).ratio;
}

describe.each(DEFAULT_THEMES)('in the default $kind theme', (theme) => {
  test('a sign-in notice that opening settings marked read keeps its explanation readable', async () => {
    applyTheme(theme);
    installDesktop(folderState({ unseen: 1, activity: [SIGN_IN_ROW] }));
    renderFolderSync({ badge: false });

    expect(await measuredDetail(null)).toBeGreaterThanOrEqual(4.5);
  });

  test('an unread sign-in notice shown by a settings search keeps its explanation readable', async () => {
    applyTheme(theme);
    installDesktop(folderState({ unseen: 1, activity: [SIGN_IN_ROW] }));
    renderFolderSync({ badge: false, search: 'notices' });

    expect(await measuredDetail('true')).toBeGreaterThanOrEqual(4.5);
  });
});
