import { expect, test } from 'vitest';
import { CODE_BLOCK_LANGUAGES, normalizeCodeLanguage } from './code-block-languages';

test.each([
  [null, null],
  ['', null],
  ['python', 'python'],
  ['js', 'javascript'],
  ['tsx', 'typescript'],
  ['zsh', 'bash'],
  ['console', 'shell'],
  ['HTML', 'xml'],
  ['feature', 'gherkin'],
  ['NIM', 'nim'],
])('a fence tagged %s is shown as %s', (tag, language) => {
  expect(normalizeCodeLanguage(tag)).toBe(language);
});

test('no name in the language list leads to two languages', () => {
  const names = CODE_BLOCK_LANGUAGES.flatMap(({ value, aliases = [] }) => [
    ...new Set([value, ...aliases]),
  ]);
  expect(names.filter((name, index) => names.indexOf(name) !== index)).toEqual([]);
});
