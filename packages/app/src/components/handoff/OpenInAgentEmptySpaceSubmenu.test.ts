import { describe, expect, test } from 'vitest';
import { emptySpaceRowHint } from './OpenInAgentEmptySpaceSubmenu';

describe('emptySpaceRowHint', () => {
  test('returns No workspace when input is missing', () => {
    expect(emptySpaceRowHint(true)).toBe('No workspace');
  });

  test('returns null when input is ready', () => {
    expect(emptySpaceRowHint(false)).toBeNull();
  });
});
