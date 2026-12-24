import { screen, within } from '@testing-library/react';
import { expect, test } from 'vitest';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { suggestionMenuProps } from '../suggestion-menu/suggestion-menu-props.test-helper';
import {
  type MentionMenuItem,
  MentionSuggestionMenu,
  mentionItemKey,
} from './MentionSuggestionMenu';

function showMenu(items: readonly MentionMenuItem[]) {
  renderWithI18n(<MentionSuggestionMenu {...suggestionMenuProps(items, mentionItemKey)} />);
}

test.each(['alex@example.test', '  ALEX@EXAMPLE.TEST  ', 'Alex Rivera'])(
  'shows an editor mention email once for name %s',
  (displayName) => {
    showMenu([
      {
        kind: 'person',
        candidate: { userId: 'usr_alex', displayName, email: 'alex@example.test' },
      },
    ]);
    const option = screen.getByRole('option');
    expect(within(option).getAllByText(/alex@example\.test/i)).toHaveLength(1);
    if (displayName === 'Alex Rivera') {
      expect(within(option).getByText(displayName)).toBeVisible();
    }
  },
);

test('keeps file and date details even when they match their titles', () => {
  showMenu([
    { kind: 'file', page: { kind: 'page', documentPath: 'notes.md', title: 'notes.md' } },
    { kind: 'date', label: '2026-11-20', text: '2026-11-20' },
  ]);
  expect(
    within(screen.getByRole('option', { name: /notes.md/ })).getAllByText('notes.md'),
  ).toHaveLength(2);
  expect(
    within(screen.getByRole('option', { name: /2026-11-20/ })).getAllByText('2026-11-20'),
  ).toHaveLength(2);
});
