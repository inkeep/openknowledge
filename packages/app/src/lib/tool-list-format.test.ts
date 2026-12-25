import { expect, test } from 'vitest';
import { formatToolList, formatUnitList } from './tool-list-format';

const TOOLS = ['Claude', 'Cursor', 'Codex'];

test("tools read as a sentence, with the language's own word for and", () => {
  expect(formatToolList(TOOLS, 'en')).toBe('Claude, Cursor, and Codex');
  expect(formatToolList(TOOLS, 'es')).toBe('Claude, Cursor y Codex');
});

test("settings read as a list of states, with the language's own separator", () => {
  expect(formatUnitList(['Opus 5', 'Fast', 'Max'], 'en')).toBe('Opus 5, Fast, Max');
  expect(formatUnitList(['Opus 5', 'Fast', 'Max'], 'ar')).toContain('،');
});

test.each([formatToolList, formatUnitList])(
  '%o still lists before a language is active',
  (format) => {
    for (const tool of TOOLS) expect(format(TOOLS, '')).toContain(tool);
  },
);
