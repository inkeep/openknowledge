import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  applyToggleAtEveryWidth,
  openIntentAfterPartitionChange,
  readPins,
  resolveEffectiveState,
  SIDEBAR_PINS_KEY,
  type StoredPins,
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

describe('where a sidebar was never opened or closed', () => {
  test.each([
    { partition: 'above', state: 'open', opens: true },
    { partition: 'below', state: 'collapsed', opens: undefined },
    { partition: 'embedded', state: 'collapsed', opens: undefined },
  ] as const)('$partition the threshold it is $state', ({ partition, state, opens }) => {
    expect(resolveEffectiveState('left', partition, {})).toBe(state);
    expect(openIntentAfterPartitionChange('left', partition, {})).toBe(opens);
  });
});

test('a choice to open or close a sidebar holds for that sidebar and width only', () => {
  const pins: StoredPins = { left: { above: 'collapsed', below: 'open' } };
  expect(resolveEffectiveState('left', 'above', pins)).toBe('collapsed');
  expect(resolveEffectiveState('left', 'below', pins)).toBe('open');
  expect(resolveEffectiveState('left', 'embedded', pins)).toBe('collapsed');
  expect(resolveEffectiveState('right', 'above', pins)).toBe('open');
  expect(resolveEffectiveState('right', 'below', pins)).toBe('collapsed');
  expect(openIntentAfterPartitionChange('left', 'above', pins)).toBe(false);
  expect(openIntentAfterPartitionChange('left', 'below', pins)).toBe(true);
  expect(openIntentAfterPartitionChange('right', 'below', pins)).toBeUndefined();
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

test('storage the browser refuses counts as no choice, and a toggle still goes through', () => {
  const refuse = () => {
    throw new DOMException('The operation is insecure.', 'SecurityError');
  };
  vi.stubGlobal('localStorage', { getItem: refuse, setItem: refuse });
  expect(readPins()).toEqual({});
  expect(() => applyToggleAtEveryWidth('left', 'collapsed')).not.toThrow();
});
