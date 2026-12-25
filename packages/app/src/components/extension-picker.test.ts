import { isDocExtension } from '@inkeep/openknowledge-core/constants/doc-extensions';
import { describe, expect, test } from 'vitest';

describe('isDocExtension', () => {
  test('accepts the two supported extensions', () => {
    expect(isDocExtension('.md')).toBe(true);
    expect(isDocExtension('.mdx')).toBe(true);
  });

  test('rejects any other string', () => {
    expect(isDocExtension('.txt')).toBe(false);
    expect(isDocExtension('md')).toBe(false);
    expect(isDocExtension('')).toBe(false);
    expect(isDocExtension('.MD')).toBe(false);
  });
});
