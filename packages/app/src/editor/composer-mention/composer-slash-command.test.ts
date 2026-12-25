import { describe, expect, test } from 'vitest';
import {
  filterSlashCommands,
  leadingSlashToken,
  resolveSlashTokenHint,
  type SlashCommandItem,
} from './composer-slash-command';

const COMMANDS: SlashCommandItem[] = [
  { name: 'review', description: 'Review the current diff' },
  { name: 'create_plan', description: 'Draft an implementation plan' },
  { name: 'research_codebase', description: 'Deep-dive the codebase for planning' },
];

describe('filterSlashCommands', () => {
  test('a slash alone offers every command, in the order the agent gave them', () => {
    expect(filterSlashCommands(COMMANDS, '')).toEqual(COMMANDS);
  });

  test('name-prefix matches rank ahead of name-substring and description matches', () => {
    const ranked = filterSlashCommands(COMMANDS, 're');
    expect(ranked.map((c) => c.name)).toEqual(['review', 'research_codebase', 'create_plan']);
  });

  test('a command is found by its description alone, whatever the case typed', () => {
    expect(filterSlashCommands(COMMANDS, 'DIFF').map((c) => c.name)).toEqual(['review']);
    expect(filterSlashCommands(COMMANDS, 'REV').map((c) => c.name)).toEqual(['review']);
  });
});

test('a bare slash is not a command yet', () => {
  expect(leadingSlashToken('/')).toBeNull();
  expect(leadingSlashToken('/ review')).toBeNull();
});

test('a command is known only by its exact name', () => {
  expect(resolveSlashTokenHint('/Review', COMMANDS)).toMatchObject({ kind: 'unknown' });
  expect(resolveSlashTokenHint('/rev', COMMANDS)).toMatchObject({ kind: 'unknown' });
});
