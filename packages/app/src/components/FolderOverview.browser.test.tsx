import type { Messages } from '@lingui/core';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { i18n } from '@/lib/i18n';
import french from '@/locales/fr/messages.json';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const MODIFIED = '2024-03-05T12:00:00.000Z';

const TITLES = new Map([
  ['guides/burndown.md', 'Burndown'],
  ['guides/do-performance.md', 'DO performance & capacity'],
  ['guides/ui-tracker.md', 'OK Cloud features'],
]);
const PAGES = [...TITLES.keys(), 'guides/plain-notes.md'];

vi.mock('@/components/PageListContext', () => ({
  usePageList: () =>
    pageListDouble({
      pages: new Set(PAGES),
      pageTitles: TITLES,
      pageMeta: new Map(PAGES.map((path) => [path, { size: 10, modified: MODIFIED }])),
    }),
}));

const { FolderOverview } = await import('./FolderOverview');

afterEach(() => {
  cleanup();
  i18n.activate('en');
});

test('each page shows its title, with its file name below a title that differs from it', async () => {
  renderWithI18n(<FolderOverview folderPath="guides" />);

  const links = await screen.findAllByRole('link');
  expect(links.map((link) => link.innerText)).toEqual([
    'Burndown',
    'DO performance & capacity\ndo-performance.md',
    'OK Cloud features\nui-tracker.md',
    'plain-notes',
  ]);
});

test('a date older than a month is written in the selected app language', async () => {
  i18n.load('fr', french.messages as unknown as Messages);
  i18n.activate('fr');
  const expected = new Intl.DateTimeFormat('fr', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(MODIFIED));
  expect(expected).not.toBe(
    new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    }).format(new Date(MODIFIED)),
  );

  renderWithI18n(<FolderOverview folderPath="guides" />);

  expect(await screen.findAllByText(expected)).toHaveLength(PAGES.length);
});
