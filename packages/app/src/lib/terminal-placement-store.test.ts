import { expect, test } from 'vitest';
import { readTerminalPlacement, TERMINAL_PLACEMENT_KEY } from './terminal-placement-store.ts';

test.for([
  { stored: null, placement: 'bottom' },
  { stored: 'bottom', placement: 'bottom' },
  { stored: 'right', placement: 'right' },
  { stored: 'sideways', placement: 'bottom' },
])('a saved place of $stored is read as $placement', ({ stored, placement }) => {
  const storage = { getItem: (key: string) => (key === TERMINAL_PLACEMENT_KEY ? stored : null) };
  expect(readTerminalPlacement(storage)).toBe(placement);
});
