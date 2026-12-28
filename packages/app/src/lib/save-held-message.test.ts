import { beforeAll, describe, expect, test } from 'vitest';
import { i18n } from './i18n';
import { saveHeldMessage } from './save-held-message';

beforeAll(() => {
  i18n.activate('en');
});

describe('saveHeldMessage', () => {
  test('a cause this app does not know still says the file was not saved and edits are kept', () => {
    expect(i18n._({ ...saveHeldMessage('disk-quota'), values: { file: 'notes.md' } })).toBe(
      'notes.md was not saved. Your edits stay here.',
    );
  });

  test.each([
    [
      'write_failed',
      'OpenKnowledge could not write to notes.md. Check that you can write to the file and its folder and that the drive has free space.',
    ],
    [
      'keeps_changing',
      'notes.md was not saved because it kept changing outside OpenKnowledge. Your edits stay here, and saving is tried again.',
    ],
    [
      'not_written',
      "notes.md was not saved because something on the page can't be written to it, often what was pasted last. Take it out to save the page. Until then, keep a copy of your edits.",
    ],
  ])('a save held for %s says what is known of it', (cause, words) => {
    expect(i18n._({ ...saveHeldMessage(cause), values: { file: 'notes.md' } })).toBe(words);
  });
});
