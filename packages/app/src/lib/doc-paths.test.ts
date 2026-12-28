import { describe, expect, test } from 'vitest';
import { createPagePathFromSeed } from './create-page';
import { pathOfPageToCreate } from './doc-hash';
import { missingTargetDialogSeed, normalizeDocPathInput } from './doc-paths';

describe('normalizeDocPathInput', () => {
  test('trims and removes relative prefixes, keeping the extension', () => {
    expect(normalizeDocPathInput('  ./guides/install.mdx  ')).toBe('guides/install.mdx');
    expect(normalizeDocPathInput('/notes/today.md')).toBe('notes/today.md');
  });
});

describe('missingTargetDialogSeed', () => {
  test('returns the parent directory and keeps the extension a link names', () => {
    expect(missingTargetDialogSeed('./guides/install.mdx')).toEqual({
      initialDir: 'guides',
      suggestedName: 'install.mdx',
    });
  });

  test('returns root defaults for empty input', () => {
    expect(missingTargetDialogSeed('')).toEqual({
      initialDir: '',
      suggestedName: 'untitled.md',
    });
  });

  test('gives a link that names no extension the default page extension', () => {
    expect(missingTargetDialogSeed('readme')).toEqual({
      initialDir: '',
      suggestedName: 'readme.md',
    });
  });

  test('creates the page that the missing link leads to, also when it is called Makefile', () => {
    const created = createPagePathFromSeed(missingTargetDialogSeed('tools/Makefile'));
    expect(created).toBe('tools/Makefile.md');
    expect(pathOfPageToCreate('tools/Makefile')).toBe(created);
  });
});
