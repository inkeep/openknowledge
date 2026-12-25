import type { UninstallNoticeScreen as UninstallNoticeSpec } from '@inkeep/openknowledge-core/uninstall-bridge';
import { screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { UninstallNoticeScreen } from './UninstallNoticeScreen';

function renderNotice(notice: UninstallNoticeSpec) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  renderWithI18n(
    <UninstallNoticeScreen
      notice={notice}
      onConfirm={onConfirm}
      onCancel={onCancel}
      onRevealLog={() => {}}
    />,
  );
  return { onConfirm, onCancel };
}

test('the question before an uninstall starts on Cancel, so neither Return nor Escape uninstalls', async () => {
  const { onConfirm, onCancel } = renderNotice({
    title: 'Uninstall OpenKnowledge?',
    paragraphs: ['OpenKnowledge will quit before cleanup starts.'],
    confirmLabel: 'Uninstall OpenKnowledge',
    cancelLabel: 'Cancel',
    danger: true,
  });

  await expect.element(page.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  expect(onCancel).toHaveBeenCalledTimes(1);
  await userEvent.keyboard('{Escape}');
  expect(onCancel).toHaveBeenCalledTimes(2);
  expect(onConfirm).not.toHaveBeenCalled();
});

test('a failed cleanup shows its log, which the keyboard reaches without leaving the notice', async () => {
  const { onConfirm, onCancel } = renderNotice({
    title: 'Cleanup didn’t finish',
    paragraphs: ['Some files may not have been removed — details below.'],
    log: 'Folder cleanup failed for /Users/dev/Notes\nUninstall exit code: 1',
    footnote: 'Also saved to /Users/dev/Library/Logs/OpenKnowledge/uninstall.log',
    confirmLabel: 'Continue',
  });

  const notice = screen.getByRole('alertdialog', { name: 'Cleanup didn’t finish' });
  expect(notice).toHaveAttribute('aria-modal', 'true');
  expect(notice).toHaveAccessibleDescription(/Some files may not have been removed/);
  expect(
    screen.getByText('Also saved to /Users/dev/Library/Logs/OpenKnowledge/uninstall.log'),
  ).toBeVisible();
  const log = screen.getByRole('region', { name: 'Cleanup log' });
  expect(log).toMatchTextContent('Folder cleanup failed for /Users/dev/Notes');

  const proceed = page.getByRole('button', { name: 'Continue' });
  await expect.element(proceed).toHaveFocus();
  await userEvent.tab();
  expect(log).toHaveFocus();
  await userEvent.tab({ shift: true });
  expect(proceed.element()).toHaveFocus();
  await userEvent.tab({ shift: true });
  expect(log).toHaveFocus();

  await userEvent.keyboard('{Escape}');
  expect(onConfirm).toHaveBeenCalledOnce();
  expect(onCancel).not.toHaveBeenCalled();
});
