import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  applyToggleAtEveryWidth,
  openIntentAfterPartitionChange,
  readPins,
  resolveEffectiveState,
  SIDEBAR_PINS_KEY,
} from './sidebar-pin-store.ts';

function pinsSavedAs(raw: string | null) {
  vi.stubGlobal('localStorage', { getItem: () => raw });
  return readPins();
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('readPins', () => {
  test('returns every partition saved for each side', () => {
    const saved = { left: { above: 'collapsed' }, right: { above: 'collapsed', below: 'open' } };
    expect(pinsSavedAs(JSON.stringify(saved))).toEqual(saved);
  });

  test.each([null, '{not valid json', '"a string"', '[1,2,3]', 'null'])(
    'reads %j as no pins',
    (raw) => {
      expect(pinsSavedAs(raw)).toEqual({});
    },
  );

  test.each([
    ['an unknown partition', { sideways: 'open' }],
    ['a value that is no state', { above: 'invalid-state' }],
    ['the v1 single-slot shape', { p: 'above', s: 'open' }],
  ])('drops only the side that holds %s', (_, left) => {
    expect(pinsSavedAs(JSON.stringify({ left, right: { below: 'collapsed' } }))).toEqual({
      right: { below: 'collapsed' },
    });
  });
});

describe('resolveEffectiveState (Per-Partition Pins)', () => {
  test('no pin returns smart default for above', () => {
    expect(resolveEffectiveState('left', 'above', {})).toBe('open');
  });

  test('no pin returns smart default for below', () => {
    expect(resolveEffectiveState('right', 'below', {})).toBe('collapsed');
  });

  test('no pin returns smart default for embedded', () => {
    expect(resolveEffectiveState('left', 'embedded', {})).toBe('collapsed');
  });

  test('partition slot overrides smart default', () => {
    const pins = { left: { below: 'open' as const } };
    expect(resolveEffectiveState('left', 'below', pins)).toBe('open');
  });

  test('absent slot for current partition falls back to smart default', () => {
    const pins = { left: { above: 'collapsed' as const } };
    expect(resolveEffectiveState('left', 'below', pins)).toBe('collapsed');
    expect(resolveEffectiveState('left', 'embedded', pins)).toBe('collapsed');
  });

  test('sides are independent', () => {
    const pins = {
      left: { above: 'collapsed' as const },
      right: { below: 'open' as const },
    };
    expect(resolveEffectiveState('left', 'above', pins)).toBe('collapsed');
    expect(resolveEffectiveState('right', 'above', pins)).toBe('open');
    expect(resolveEffectiveState('left', 'below', pins)).toBe('collapsed');
    expect(resolveEffectiveState('right', 'below', pins)).toBe('open');
  });

  test('each partition slot is resolved independently for the same side', () => {
    const pins = {
      right: { above: 'collapsed' as const, below: 'open' as const },
    };
    expect(resolveEffectiveState('right', 'above', pins)).toBe('collapsed');
    expect(resolveEffectiveState('right', 'below', pins)).toBe('open');
    expect(resolveEffectiveState('right', 'embedded', pins)).toBe('collapsed');
  });
});

test('a toggle saves one state for every width of its side, replacing its earlier slots', () => {
  const setItem = vi.fn();
  vi.stubGlobal('localStorage', {
    getItem: () => JSON.stringify({ left: { above: 'open' }, right: { below: 'open' } }),
    setItem,
  });
  applyToggleAtEveryWidth('left', 'collapsed');
  expect(setItem).toHaveBeenCalledExactlyOnceWith(
    SIDEBAR_PINS_KEY,
    JSON.stringify({
      left: { above: 'collapsed', below: 'collapsed', embedded: 'collapsed' },
      right: { below: 'open' },
    }),
  );
});

describe('openIntentAfterPartitionChange', () => {
  test('a pinned partition returns its pin', () => {
    expect(openIntentAfterPartitionChange('left', 'above', { left: { above: 'collapsed' } })).toBe(
      false,
    );
    expect(openIntentAfterPartitionChange('right', 'below', { right: { below: 'open' } })).toBe(
      true,
    );
  });

  test('an unpinned partition opens only where the default is open', () => {
    expect(openIntentAfterPartitionChange('left', 'above', {})).toBe(true);
    expect(openIntentAfterPartitionChange('left', 'below', {})).toBeUndefined();
    expect(openIntentAfterPartitionChange('right', 'embedded', {})).toBeUndefined();
  });
});
