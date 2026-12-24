import { screen } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithI18n as render } from '../../../tests/foundation/render-with-i18n.test-helper';
import { suggestionMenuProps } from '../suggestion-menu/suggestion-menu-props.test-helper';
import { ComposerSlashMenu } from './ComposerSlashMenu';
import type { SlashCommandItem } from './composer-slash-command';

const COMMANDS: SlashCommandItem[] = [
  { name: 'review', description: 'Review the current diff' },
  { name: 'create_plan', description: 'Draft an implementation plan' },
];

const menuProps = (
  items: SlashCommandItem[],
  props?: Parameters<typeof suggestionMenuProps<SlashCommandItem>>[2],
) => suggestionMenuProps(items, ({ name }) => name, props);

describe('ComposerSlashMenu — rows', () => {
  test('renders each command as /name plus its description', () => {
    render(<ComposerSlashMenu {...menuProps(COMMANDS)} />);
    expect(screen.getAllByRole('option').map((row) => row.textContent)).toEqual([
      '/reviewReview the current diff',
      '/create_planDraft an implementation plan',
    ]);
  });

  test('only the active row is selected', () => {
    render(<ComposerSlashMenu {...menuProps(COMMANDS, { active: 1 })} />);
    expect(screen.getByRole('option', { selected: true }).textContent).toContain('/create_plan');
  });

  test('clicking a row picks it and leaves focus in the editor', async () => {
    const onPick = vi.fn((_item: SlashCommandItem) => {});
    render(
      <>
        <textarea aria-label="Composer" />
        <ComposerSlashMenu {...menuProps(COMMANDS, { onPick })} />
      </>,
    );
    const composer = page.getByRole('textbox', { name: 'Composer' });
    await composer.click();
    await page.getByRole('option', { name: /create_plan/ }).click();
    expect(onPick).toHaveBeenCalledExactlyOnceWith(COMMANDS[1]);
    await expect.element(composer).toHaveFocus();
  });
});

describe('ComposerSlashMenu — the empty states', () => {
  test('commands nobody has announced yet read as that, never as "doesn\'t offer"', () => {
    const notice = "This agent hasn't announced its commands yet";
    render(<ComposerSlashMenu {...menuProps([], { notice })} />);
    expect(screen.getByRole('status').textContent).toBe(notice);
  });

  test('an agent with no commands says so', () => {
    render(<ComposerSlashMenu {...menuProps([])} />);
    expect(screen.getByRole('status').textContent).toContain("doesn't offer slash commands");
  });

  test('a query with no match reads as "no match", not as no support', () => {
    render(<ComposerSlashMenu {...menuProps([], { query: 'zzz' })} />);
    expect(screen.getByRole('status').textContent).toBe('No matching commands');
  });
});
