import { describe, expect, test } from 'vitest';
import { isInteractiveSidebarControl } from './FileSidebar';

describe('isInteractiveSidebarControl — runtime guard clauses', () => {
  test('returns false for null target', () => {
    expect(isInteractiveSidebarControl(null)).toBe(false);
  });

  test('returns false for non-Element EventTarget shapes', () => {
    expect(isInteractiveSidebarControl({} as EventTarget)).toBe(false);
    const fakeElement = { closest: () => ({}) } as unknown as EventTarget;
    expect(isInteractiveSidebarControl(fakeElement)).toBe(false);
  });
});
