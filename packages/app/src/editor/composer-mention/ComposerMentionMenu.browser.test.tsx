import { screen, within } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { suggestionMenuProps } from '../suggestion-menu/suggestion-menu-props.test-helper';
import { ComposerMentionMenu } from './ComposerMentionMenu';
import { type MentionItem, mentionItemKey } from './composer-mention';

const PAGE: MentionItem = {
  documentPath: 'specs/2026-06-22-some-very-long-feature-name/SPEC',
  title: 'SPEC',
  kind: 'file',
  path: 'specs/2026-06-22-some-very-long-feature-name/SPEC.md',
};
const FOLDER: MentionItem = {
  documentPath: 'specs/2026-06-22-some-very-long-feature-name',
  title: 'some-very-long-feature-name',
  kind: 'folder',
  path: 'specs/2026-06-22-some-very-long-feature-name',
};
const ASSET: MentionItem = {
  documentPath: '/docs/public/diagram.png',
  title: 'diagram.png',
  kind: 'file',
  path: 'docs/public/diagram.png',
};

function renderMenu(
  items: MentionItem[],
  props: Parameters<typeof suggestionMenuProps<MentionItem>>[2] = {},
) {
  return renderWithI18n(
    <ComposerMentionMenu
      {...suggestionMenuProps(items, mentionItemKey, { query: 'spec', ...props })}
    />,
  );
}

function optionFor(item: MentionItem): HTMLElement {
  return screen.getByRole('option', { name: (name) => name.startsWith(item.title) });
}

describe('ComposerMentionMenu — link visibility', () => {
  test('renders the full serialized path verbatim (no truncation of the tail)', () => {
    renderMenu([PAGE]);
    expect(optionFor(PAGE).textContent).toContain(PAGE.path);
  });

  test('a long path wraps inside a narrow row and is capped at two lines', () => {
    const nested = { ...PAGE, path: `${'a'.repeat(160)}/SPEC.md` };
    renderMenu([nested]);
    const row = optionFor(nested);
    row.style.width = '12rem';
    const label = within(row).getByText(nested.path);
    const lineHeight = Number.parseFloat(getComputedStyle(label).lineHeight);
    const height = label.getBoundingClientRect().height;
    expect(height).toBeGreaterThan(lineHeight);
    expect(height).toBeLessThanOrEqual(2 * lineHeight);
    expect(label.scrollWidth).toBe(label.clientWidth);
  });
});

describe('ComposerMentionMenu — folder differentiation', () => {
  test('a folder row carries a trailing slash and a Folder label', () => {
    renderMenu([FOLDER]);
    const row = optionFor(FOLDER);
    expect(row.textContent).toContain(`${FOLDER.path}/`);
    expect(within(row).getByText('Folder')).toBeDefined();
  });

  test('a page row is not marked as a folder and gets no trailing slash or label', () => {
    renderMenu([PAGE]);
    const row = optionFor(PAGE);
    expect(row.textContent).not.toContain(`${PAGE.path}/`);
    expect(within(row).queryByText('Folder')).toBeNull();
  });

  test('an asset row is not marked as a folder', () => {
    renderMenu([ASSET]);
    expect(within(optionFor(ASSET)).queryByText('Folder')).toBeNull();
  });
});

describe('ComposerMentionMenu — existing behavior preserved', () => {
  test('the selected row is marked active and aria-selected', () => {
    renderMenu([PAGE, FOLDER], { active: 1 });
    expect(optionFor(PAGE).getAttribute('aria-selected')).toBe('false');
    expect(optionFor(FOLDER).getAttribute('aria-selected')).toBe('true');
  });

  test('each row still renders an icon glyph', () => {
    renderMenu([PAGE, FOLDER, ASSET]);
    for (const item of [PAGE, FOLDER, ASSET]) {
      expect(optionFor(item).querySelector('svg')).not.toBeNull();
    }
  });

  test('the empty state shows the no-matches copy', () => {
    renderMenu([]);
    expect(screen.getByText('No matching docs')).toBeDefined();
  });
});

describe('ComposerMentionMenu — listbox accessibility', () => {
  test('the listbox carries an accessible name', () => {
    renderMenu([PAGE, FOLDER]);
    const listbox = screen.getByRole('listbox');
    expect(listbox.getAttribute('aria-label')).toBe('Doc mention suggestions');
  });

  test('each option has an id of its own, so the editor can point at the active one', () => {
    renderMenu([PAGE, FOLDER, ASSET]);
    const ids = screen.getAllByRole('option').map((option) => option.id);
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect(id).toMatch(/^suggestions-\S+$/);
  });
});

describe('ComposerMentionMenu — fetch error state', () => {
  test('a failed lookup says how to retry instead of reading as empty', () => {
    renderMenu([], { notice: "Couldn't load docs — type @ again to retry" });
    expect(screen.getByRole('status').textContent).toBe(
      "Couldn't load docs — type @ again to retry",
    );
  });
});
