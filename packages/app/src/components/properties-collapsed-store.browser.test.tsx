import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  __resetPropertiesCollapsedForTests,
  usePropertiesCollapsed,
} from './properties-collapsed-store';

const STORAGE_KEY = 'ok-properties-collapsed-v1';

describe('usePropertiesCollapsed (live shared state)', () => {
  beforeEach(() => {
    localStorage.removeItem(STORAGE_KEY);
    __resetPropertiesCollapsedForTests();
  });
  afterEach(() => {
    cleanup();
    localStorage.removeItem(STORAGE_KEY);
    __resetPropertiesCollapsedForTests();
  });

  it('opens two mounted panels as they were left, and keeps them in lockstep', () => {
    localStorage.setItem(STORAGE_KEY, 'true');
    const a = renderHook(() => usePropertiesCollapsed());
    const b = renderHook(() => usePropertiesCollapsed());
    expect(a.result.current[0]).toBe(true);
    expect(b.result.current[0]).toBe(true);

    act(() => a.result.current[1](false));
    expect(a.result.current[0]).toBe(false);
    expect(b.result.current[0]).toBe(false);
    expect(localStorage.getItem(STORAGE_KEY)).toBe('false');

    act(() => a.result.current[1](true));
    expect(b.result.current[0]).toBe(true);
    expect(localStorage.getItem(STORAGE_KEY)).toBe('true');
  });

  it.each(['false', 'garbage'])('opens a panel whose saved state is %s', (saved) => {
    localStorage.setItem(STORAGE_KEY, saved);
    const { result } = renderHook(() => usePropertiesCollapsed());
    expect(result.current[0]).toBe(false);
  });
});
