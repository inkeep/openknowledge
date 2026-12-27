import { screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { UninstallResultScreen } from './UninstallResultScreen';

test('a finished cleanup says what was kept, what was removed and what is left to do, and a failed one claims none of it', () => {
  const answers = { onConfirm: () => {}, onCancel: () => {}, onRevealLog: () => {} };
  const view = renderWithI18n(<UninstallResultScreen outcome="success" {...answers} />);

  expect(
    screen.getByRole('alertdialog', { name: 'OpenKnowledge files were removed' }),
  ).toHaveAccessibleDescription(/^Almost done\. Here's what happened and what's left\./);
  expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
    'Done.Kept your contentMarkdown files, SQLite brains and authored skills were left untouched.',
    'Done.Removed OpenKnowledge filesSettings and integrations were cleaned up.',
    'To do.Move OpenKnowledge.app to the TrashReveal in Finder shows the app so you can drag it to the Trash.',
  ]);

  expect(screen.getByRole('button', { name: 'Reveal in Finder' })).toHaveFocus();
  expect(screen.queryByText(/support@openknowledge\.com/)).toBeNull();

  view.rerender(<UninstallResultScreen outcome="failure" {...answers} />);
  expect(
    screen.getByRole('alertdialog', { name: 'Cleanup didn’t finish' }),
  ).toHaveAccessibleDescription(/^Some files may not have been removed\./);
  expect(screen.getByText('To report a bug, email support@openknowledge.com.')).toBeVisible();
  expect(screen.queryByRole('list')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Reveal in Finder' })).toBeNull();
});
