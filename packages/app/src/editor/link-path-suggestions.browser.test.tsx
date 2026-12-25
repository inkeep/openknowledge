import { act, cleanup } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { type LinkPathSuggestion, LinkPathSuggestionInput } from './link-path-suggestions';

afterEach(cleanup);

const pages = new Set(['docs/install', 'guides/bun', 'guides/intro']);
const folderPaths = new Set(['docs', 'guides']);

function LinkTarget({
  holds,
  loading,
  openOnFocus,
  onSelect,
  onEnter,
}: {
  holds: string;
  loading: boolean;
  openOnFocus: boolean;
  onSelect: (suggestion: LinkPathSuggestion) => void;
  onEnter: (value: string) => void;
}) {
  const [value, setValue] = useState(holds);
  return (
    <LinkPathSuggestionInput
      aria-label="Link target"
      openOnFocus={openOnFocus}
      value={value}
      pages={loading ? new Set() : pages}
      folderPaths={loading ? new Set() : folderPaths}
      loading={loading}
      onValueChange={setValue}
      onKeyDown={(event) => {
        if (event.key === 'Enter') onEnter(value);
      }}
      onSuggestionSelect={onSelect}
    />
  );
}

function renderLinkTarget({ holds = '', loading = false, openOnFocus = false } = {}) {
  const onSelect = vi.fn();
  const onEnter = vi.fn();
  renderWithI18n(
    <>
      <LinkTarget
        holds={holds}
        loading={loading}
        openOnFocus={openOnFocus}
        onSelect={onSelect}
        onEnter={onEnter}
      />
      <button type="button">Next stop</button>
    </>,
  );
  return { field: page.getByRole('combobox', { name: 'Link target' }), onSelect, onEnter };
}

const offered = () =>
  [...document.querySelectorAll('[role="option"]')].map((option) => option.textContent);

test.each([
  { typed: 'bun', shows: ['/guides/bunPage'] },
  { typed: '/guides', shows: ['/guidesFolder', '/guides/bunPage', '/guides/introPage'] },
])('typing $typed offers the pages and folders it names', async ({ typed, shows }) => {
  const { field, onSelect, onEnter } = renderLinkTarget();
  await field.fill(typed);
  await vi.waitFor(() => expect(offered()).toEqual(shows));
  await page.getByRole('option').last().click();
  const path = shows.at(-1)?.replace(/^\/|Page$/g, '');
  expect(onSelect.mock.calls).toEqual([[{ kind: 'page', path }]]);
  expect(onEnter).not.toHaveBeenCalled();
});

test.each([
  'https://example.com/bun',
  '//example.com/bun',
  'mailto:a@example.com',
  '#bun',
  'new-page',
])('%s offers nothing, and Enter hands it on', async (typed) => {
  const { field, onSelect, onEnter } = renderLinkTarget();
  await field.fill('bun');
  await expect.element(page.getByRole('option')).toBeVisible();
  await field.fill(typed);
  await expect.element(field).toHaveAttribute('aria-expanded', 'false');
  await userEvent.keyboard('{Enter}');
  expect(onEnter.mock.calls).toEqual([[typed]]);
  expect(onSelect).not.toHaveBeenCalled();
});

test('a field that holds a listed path marks that row alone', async () => {
  const { field } = renderLinkTarget({ holds: '/guides/bun' });
  await field.click();
  await expect.element(page.getByRole('option').first()).toBeVisible();
  const marked = [...document.querySelectorAll('[role="option"][aria-current="true"]')];
  expect(marked.map((option) => option.textContent)).toEqual(['/guides/bunPage']);
});

test('coming back to a field that opens its list on focus takes no row in place of the typed text', async () => {
  const { field, onSelect, onEnter } = renderLinkTarget({ openOnFocus: true });
  await field.click();
  await userEvent.keyboard('new-page');
  await expect.element(field).toHaveAttribute('aria-expanded', 'false');
  await userEvent.tab();
  await expect.element(page.getByRole('button', { name: 'Next stop' })).toHaveFocus();
  await userEvent.tab({ shift: true });
  await expect.element(page.getByRole('option').first()).toBeVisible();
  expect(document.querySelector('[role="option"][data-highlighted]')).toBeNull();
  await userEvent.keyboard('{Enter}');
  expect(onEnter.mock.calls).toEqual([['new-page']]);
  expect(onSelect).not.toHaveBeenCalled();
});

test('a page highlighted before a look at another window is still the one Enter takes', async () => {
  const { field, onSelect, onEnter } = renderLinkTarget({ openOnFocus: true });
  await field.click();
  await userEvent.keyboard('bun');
  await expect.element(page.getByRole('option')).toHaveAttribute('data-highlighted');
  for (const type of ['focusout', 'focusin'])
    await act(async () => field.element().dispatchEvent(new FocusEvent(type, { bubbles: true })));
  await userEvent.keyboard('{Enter}');
  expect(onSelect.mock.calls).toEqual([[{ kind: 'page', path: 'guides/bun' }]]);
  expect(onEnter).not.toHaveBeenCalled();
});

test('an open list belongs to the panel its field is in, leaves the app its shortcuts and keeps Escape for itself', async () => {
  const { field } = renderLinkTarget();
  await field.click();
  await expect.element(page.getByRole('option').first()).toBeVisible();
  const list = page.getByRole('listbox', { name: 'Path suggestions' }).element();
  expect(list.closest('[data-ok-layer-spawned]')).not.toBeNull();
  expect(isOverlayLayerOpen()).toBe(false);
  expect(isOverlayLayerOpen('Escape')).toBe(true);
});

test('a field that holds a web address offers nothing, and a press places the cursor in it', async () => {
  const { field, onEnter } = renderLinkTarget({ holds: 'https://example.com/bun' });
  const input = field.element() as HTMLInputElement;
  await field.click();
  await field.click();
  expect(input.selectionStart).toBe(input.selectionEnd);
  expect(field).toHaveAttribute('aria-expanded', 'false');
  await userEvent.keyboard('{ArrowDown}{Enter}');
  expect(onEnter.mock.calls).toEqual([['https://example.com/bun']]);
  const listButton = page.getByRole('button', { name: 'Path suggestions', includeHidden: true });
  await expect.element(listButton).not.toBeInTheDocument();
  await field.fill('bun');
  await expect.element(listButton).toBeVisible();
});

test.each([
  { loading: false, message: 'No matching paths' },
  { loading: true, message: 'Loading paths…' },
])(
  'a path that starts with a slash and finds nothing says "$message", and an address says nothing',
  async ({ loading, message }) => {
    const { field } = renderLinkTarget({ loading });
    await field.fill('/missing');
    await expect.element(page.getByRole('status')).toHaveTextContent(message);
    for (const address of ['https://example.com', '#section']) {
      await field.fill(address);
      await expect.element(page.getByText(message)).not.toBeInTheDocument();
      await expect.element(field).toHaveAttribute('aria-expanded', 'false');
    }
  },
);
