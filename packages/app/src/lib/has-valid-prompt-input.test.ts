import { expect, test } from 'vitest';
import { hasValidPromptInput } from './has-valid-prompt-input';

test('a prompt can be sent with any one of text, a mention or a selection, and not with blank text alone', () => {
  expect(hasValidPromptInput(' build a wiki ', [], false)).toBe(true);
  expect(hasValidPromptInput('', ['notes/structure.md'], false)).toBe(true);
  expect(hasValidPromptInput('', [], true)).toBe(true);
  expect(hasValidPromptInput('   \n\t  ', [], false)).toBe(false);
});
