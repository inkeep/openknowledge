import { expect, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { PaletteBrainSwitchContext } from '@/components/palette-brain-switch';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { recordStatusMessages } from '../../tests/foundation/status-messages.test-helper';
import { ShellSearchPalette } from './ShellSearchPalette';

test('typing finds a brain, Enter opens it, the shortcut opens the search again, picking a brain to search in starts from the first row, and a browser that translates the page leaves every name', async () => {
  const opened = vi.fn();
  const names = ['Harvest plans', 'Orchard manual', 'Orchard budget'];
  const brains = names.map((name) => ({ key: name, name, icon: null }));
  renderWithI18n(
    <PaletteBrainSwitchContext
      value={{
        brains: brains.map((brain) => ({ ...brain, switchTo: () => opened(brain.name) })),
        brainSearch: {
          current: null,
          brains,
          queryKey: (brainKey, query) => ['workspace search', brainKey, query],
          search: () => Promise.resolve({ entries: [], pageFiles: [], rows: 0, truncated: false }),
          open: () => {},
        },
      }}
    >
      <ShellSearchPalette />
    </PaletteBrainSwitchContext>,
  );
  const search = page.getByRole('combobox', { name: 'Search' });
  const rows = page.getByRole('option');

  await page.getByRole('button', { name: 'Search' }).click();
  await expect.element(search).toHaveFocus();
  await userEvent.keyboard('orchard');
  await expect.element(rows.first()).toHaveAttribute('aria-selected', 'true');
  await expect.element(rows).toHaveLength(2);
  await expect.element(page.getByText('Orchard budget')).toHaveAttribute('translate', 'no');
  await userEvent.keyboard('{ArrowDown}{Enter}');
  await expect.poll(() => opened.mock.calls).toEqual([['Orchard budget']]);
  await expect.element(search).not.toBeInTheDocument();

  await userEvent.keyboard('{ControlOrMeta>}p{/ControlOrMeta}');
  await expect.element(search).toHaveFocus();
  await page.getByRole('button', { name: 'In a brain' }).click();
  await expect.element(rows).toHaveLength(3);
  await expect.element(page.getByText('Orchard budget')).toHaveAttribute('translate', 'no');
  await userEvent.keyboard('{ArrowDown}{ArrowDown}{Enter}');
  const badge = page.getByTestId('command-palette-badge-brain');
  await expect.element(badge).toHaveTextContent('in:Orchard budget');
  await expect.element(badge.getByText('Orchard budget')).toHaveAttribute('translate', 'no');
  await userEvent.keyboard('harvest');
  await expect
    .element(page.getByTestId('command-palette-brains-results').getByText('Orchard budget'))
    .toHaveAttribute('translate', 'no');
  await expect.element(rows.first()).toHaveAttribute('aria-selected', 'true');
  await expect.element(rows.first()).toHaveTextContent('Harvest plans');
});

async function openPaletteWithFilters() {
  const people = [
    { userId: 'p1', displayName: '佐藤', email: null },
    { userId: 'p2', displayName: '鈴木', email: null },
  ];
  const brains = [{ key: 'orchard', name: 'Orchard manual', icon: null }];
  const unread = (kind: string) => ({
    queryKey: (brainKey: string) => ['palette filters', kind, brainKey],
    read: () => Promise.reject(new Error(`${kind} was not asked for`)),
  });
  renderWithI18n(
    <PaletteBrainSwitchContext
      value={{
        brains: [],
        brainSearch: {
          current: null,
          brains,
          queryKey: (brainKey, query) => ['palette search', brainKey, query],
          search: () => Promise.resolve({ entries: [], pageFiles: [], rows: 0, truncated: false }),
          open: () => {},
          filters: {
            tags: unread('tags'),
            tagPages: unread('tag pages'),
            mentionPages: unread('mention pages'),
            people: { ...unread('people'), read: () => Promise.resolve(people) },
          },
        },
      }}
    >
      <ShellSearchPalette />
    </PaletteBrainSwitchContext>,
  );
  const search = page.getByRole('combobox', { name: 'Search' });
  await page.getByRole('button', { name: 'Search' }).click();
  await expect.element(search).toHaveFocus();
  return search;
}

test('a full-width at sign composed with a name searches for that person', async () => {
  const search = await openPaletteWithFilters();
  const rows = page.getByRole('option');
  const compose = (text: string) =>
    cdp().send('Input.imeSetComposition', {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });

  await compose('＠');
  await expect.element(rows).toHaveLength(2);
  await compose('＠佐');
  await expect.element(rows).toHaveLength(1);
  await cdp().send('Input.insertText', { text: '＠佐藤' });

  await expect.element(search).toHaveValue('佐藤');
  await expect.element(page.getByTestId('command-palette-badge-mention')).toBeVisible();
  await expect.element(rows).toHaveLength(1);
  await expect.element(rows.first()).toHaveTextContent('佐藤');
});

test('an at sign typed while filtering by tag stays part of the tag', async () => {
  const search = await openPaletteWithFilters();
  await page.getByRole('button', { name: 'By tag' }).click();
  await expect.element(page.getByTestId('command-palette-badge-tag')).toBeVisible();

  await userEvent.keyboard('@home');

  await expect.element(search).toHaveValue('@home');
  await expect.element(page.getByTestId('command-palette-badge-tag')).toBeVisible();
});

test('the message for no matches fills a status that was there while rows were shown', async () => {
  const brains = [{ key: 'orchard', name: 'Orchard manual', icon: null, switchTo: () => {} }];
  renderWithI18n(
    <PaletteBrainSwitchContext value={{ brains }}>
      <ShellSearchPalette />
    </PaletteBrainSwitchContext>,
  );
  const search = page.getByRole('combobox', { name: 'Search' });
  await page.getByRole('button', { name: 'Search' }).click();
  await expect.element(search).toHaveFocus();
  await userEvent.keyboard('orchard');
  await expect.element(page.getByRole('option')).toHaveLength(1);
  const waiting = page.getByRole('dialog').getByRole('status').elements();

  await userEvent.keyboard('s');

  const message = page.getByText('No matches.', { exact: true });
  await expect.element(message).toBeVisible();
  const status = message.element().closest('[role="status"]');
  expect(waiting).toContain(status);
  expect(status?.closest('[role="listbox"]')).toBeNull();
});

test.each([
  { opened: 'a page', query: 'harbor', rows: ['Trip'] },
  { opened: 'a brain of another workspace', query: 'orchard', rows: ['Orchard manual', 'Trip'] },
])('opening $opened announces nothing while the search closes', async ({ opened, query, rows }) => {
  const trip = { kind: 'file', path: 'Trip.md', name: 'Trip', title: 'Trip' } as const;
  const open = vi.fn();
  renderWithI18n(
    <PaletteBrainSwitchContext
      value={{
        workspaceKey: 'north',
        brains: [
          {
            key: 'orchard',
            name: 'Orchard manual',
            workspaceName: 'South',
            icon: null,
            switchTo: () => open('a brain of another workspace'),
          },
        ],
        brainSearch: {
          current: null,
          brains: [{ key: 'harvest', name: 'Harvest plans', icon: null }],
          queryKey: (brainKey, text) => ['quiet close', brainKey, text],
          search: (_brainKey, text) =>
            Promise.resolve({
              entries: text === 'zebra' ? [] : [trip],
              pageFiles: [],
              rows: 0,
              truncated: false,
            }),
          open: () => open('a page'),
        },
      }}
    >
      <ShellSearchPalette />
    </PaletteBrainSwitchContext>,
  );
  const search = page.getByRole('combobox', { name: 'Search' });
  await page.getByRole('button', { name: 'Search' }).click();
  await expect.element(search).toHaveFocus();
  const popup = page.getByRole('dialog').element();
  const messages = recordStatusMessages(popup);
  await search.fill('zebra');
  await expect.poll(() => messages).toContain('No matches.');
  await search.fill(query);
  const shownRows = () =>
    page
      .getByRole('option')
      .elements()
      .map((row) => row.textContent);
  await expect.poll(shownRows).toEqual(rows.map((name) => expect.stringContaining(name)));
  messages.length = 0;
  await userEvent.keyboard('{Enter}');
  await expect.element(popup).not.toBeInTheDocument();
  expect(open.mock.calls).toEqual([[opened]]);
  expect(messages).toEqual([]);
});
