import type { UninstallBrainRow } from '@inkeep/openknowledge-core';
import { screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { UninstallPickerScreen } from './UninstallPickerScreen';

const NOTES = '/Users/dev/Notes';
const HANDBOOK = '/Users/dev/Work/Team Handbook';
const JOURNAL = '/Users/dev/Personal/Journal';
const BRAINS: readonly UninstallBrainRow[] = [
  { path: NOTES, open: true, recent: true, running: true },
  { path: HANDBOOK, open: false, recent: true, running: false },
  { path: JOURNAL, open: false, recent: true, running: false },
];

function renderPicker(brains: readonly UninstallBrainRow[] = BRAINS) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  renderWithI18n(
    <UninstallPickerScreen brains={brains} onConfirm={onConfirm} onCancel={onCancel} />,
  );
  return { onConfirm, onCancel };
}

const checkboxFor = (path: string) =>
  page.getByRole('checkbox', { name: `Remove OpenKnowledge from ${path}` });
const selectAll = page.getByRole('checkbox', { name: 'Select all' });
const uninstall = page.getByRole('button', { name: 'Uninstall OpenKnowledge' });

function ticked() {
  return {
    all: selectAll.element().getAttribute('aria-checked'),
    brains: BRAINS.map(({ path }) => path).filter(
      (path) => checkboxFor(path).element().getAttribute('aria-checked') === 'true',
    ),
    count: screen.getByRole('status').textContent,
  };
}

test('the picker says what an uninstall removes and keeps, and cleans no brain the person did not tick', async () => {
  const { onConfirm, onCancel } = renderPicker();

  expect(
    screen.getByRole('dialog', { name: 'Uninstall OpenKnowledge?' }),
  ).toHaveAccessibleDescription(
    'This removes OpenKnowledge’s settings and integrations from your Mac and any brains you select below, but keeps your markdown content, SQLite brains and authored skills.',
  );
  expect(screen.getAllByText(/^(active|recent)$/).map((badge) => badge.textContent)).toEqual([
    'active',
    'recent',
    'recent',
  ]);
  expect(ticked()).toEqual({ all: 'false', brains: [], count: '0 / 3' });

  await expect.element(page.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  expect(onCancel).toHaveBeenCalledOnce();
  expect(onConfirm).not.toHaveBeenCalled();

  await uninstall.click();
  expect(onConfirm).toHaveBeenCalledExactlyOnceWith([]);
});

test('brains are ticked one by one, by their row, all at once and from the keyboard, and exactly those are cleaned', async () => {
  const { onConfirm, onCancel } = renderPicker();

  await checkboxFor(JOURNAL).click();
  expect(ticked()).toEqual({ all: 'mixed', brains: [JOURNAL], count: '1 / 3' });
  await page.getByText(NOTES).click();
  expect(ticked()).toEqual({ all: 'mixed', brains: [NOTES, JOURNAL], count: '2 / 3' });
  await uninstall.click();
  expect(onConfirm).toHaveBeenLastCalledWith([0, 2]);

  await checkboxFor(JOURNAL).click();
  expect(ticked()).toEqual({ all: 'mixed', brains: [NOTES], count: '1 / 3' });

  await selectAll.click();
  expect(ticked()).toEqual({ all: 'true', brains: [NOTES, HANDBOOK, JOURNAL], count: '3 / 3' });
  await selectAll.click();
  expect(ticked()).toEqual({ all: 'false', brains: [], count: '0 / 3' });

  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
  expect(ticked()).toEqual({ all: 'true', brains: [NOTES, HANDBOOK, JOURNAL], count: '3 / 3' });
  expect(onCancel).not.toHaveBeenCalled();
});

test('with no brains found the picker says so and OpenKnowledge can still be uninstalled', async () => {
  const { onConfirm } = renderPicker([]);

  expect(screen.getByText('No active or recent OpenKnowledge brains were found.')).toBeVisible();
  expect(screen.queryByRole('checkbox')).toBeNull();

  await uninstall.click();
  expect(onConfirm).toHaveBeenCalledExactlyOnceWith([]);
});
