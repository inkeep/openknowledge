import { screen, within } from '@testing-library/react';
import { FileText, Sparkles } from 'lucide-react';
import { describe, expect, test } from 'vitest';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { suggestionMenuProps } from '../suggestion-menu/suggestion-menu-props.test-helper';
import { getComponentItems } from './component-items';
import type { SlashCommandItem } from './items';
import { SlashCommandMenu } from './SlashCommandMenu';

function item(overrides: Partial<SlashCommandItem> & { name: string }): SlashCommandItem {
  return {
    label: overrides.name,
    icon: Sparkles,
    category: 'skills',
    command: () => {},
    ...overrides,
  };
}

function show(items: SlashCommandItem[]) {
  renderWithI18n(
    <SlashCommandMenu
      {...suggestionMenuProps(items, ({ name }) => name)}
      categoryLabels={{ skills: 'Skills', components: 'Components', basic: 'Basic blocks' }}
    />,
  );
}

describe('SlashCommandMenu second line', () => {
  test('a skill shows what it does under its name', () => {
    show([item({ name: 'bug-triage', description: 'Triage an Open Knowledge ticket.' })]);

    const row = screen.getByRole('option');
    expect(within(row).getByText('bug-triage')).toBeTruthy();
    expect(within(row).getByText('Triage an Open Knowledge ticket.')).toBeTruthy();
  });

  test('a non-skill row keeps its registry description out of the menu', () => {
    show([
      item({
        name: 'HtmlAlignBlock',
        category: 'components',
        icon: FileText,
        description: 'GitHub-style `<div align>` wrapper.',
      }),
    ]);

    const row = screen.getByRole('option');
    expect(within(row).getByText('HtmlAlignBlock')).toBeTruthy();
    expect(row.textContent).toBe('HtmlAlignBlock');
  });

  test('no real component row prints its registry description, however it is built', () => {
    const built = getComponentItems();
    expect(built.length).toBeGreaterThan(0);
    expect(built.some((i) => i.description !== undefined)).toBe(true);

    show(built);

    const labels = built.map((item) => item.label).sort();
    const rows = screen
      .getAllByRole('option')
      .map((row) => row.textContent)
      .sort();
    expect(rows).toEqual(labels);
  });

  test('the highlighted item is described by the sentence under its preview', () => {
    show([
      item({
        name: 'Table',
        category: 'basic',
        preview: { description: 'Rows and columns.', render: () => null },
      }),
      item({ name: 'Quote', category: 'basic' }),
    ]);

    expect(screen.getByRole('option', { name: 'Table' })).toHaveAccessibleDescription(
      'Rows and columns.',
    );
    expect(screen.getByRole('option', { name: 'Quote' })).toHaveAccessibleDescription('');
  });

  test('an item with no description of its own stays a single line', () => {
    show([item({ name: 'Heading 1', category: 'basic' })]);

    const row = screen.getByRole('option');
    expect(row.textContent).toBe('Heading 1');
  });
});
