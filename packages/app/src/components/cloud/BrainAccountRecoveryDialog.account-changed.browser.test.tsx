import { I18nProvider } from '@lingui/react';
import { act, render, screen } from '@testing-library/react';
import { beforeEach, expect, test } from 'vitest';
import { reportBrainAccountChanged } from '@/lib/brain-session-ended';
import { i18n } from '@/lib/i18n';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { BrainAccountRecoveryDialog } from './BrainAccountRecoveryDialog';

beforeEach(() => {
  startPageSessionAfresh();
});

test('on a page without edits the account-changed dialog says only to reload', () => {
  render(
    <I18nProvider i18n={i18n}>
      <BrainAccountRecoveryDialog withoutEdits />
    </I18nProvider>,
  );
  act(() => reportBrainAccountChanged());
  expect(
    screen.getByRole('dialog', {
      name: 'Reload to check your account',
      description: 'Reload to continue with the signed-in account.',
    }),
  ).toBeDefined();
});

test('on a document page the account-changed dialog says which account the edits are saved for', () => {
  render(
    <I18nProvider i18n={i18n}>
      <BrainAccountRecoveryDialog />
    </I18nProvider>,
  );
  act(() => reportBrainAccountChanged());
  expect(
    screen.getByRole('dialog', {
      name: 'Reload to check your account',
      description: 'Your edits are saved on this device first, for the account you made them with.',
    }),
  ).toBeDefined();
});
