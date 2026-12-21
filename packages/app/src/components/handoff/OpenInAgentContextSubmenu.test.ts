import { describe, expect, test } from 'vitest';
import { contextRowHint } from './OpenInAgentContextSubmenu';

describe('contextRowHint', () => {
  test('returns null when workspace metadata is ready', () => {
    expect(contextRowHint(false)).toBeNull();
  });

  test('returns No workspace when workspace metadata is missing', () => {
    expect(contextRowHint(true)).toBe('No workspace');
  });
});
