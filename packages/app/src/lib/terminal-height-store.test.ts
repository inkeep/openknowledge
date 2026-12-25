import { expect, test } from 'vitest';
import { readTerminalHeight, TERMINAL_HEIGHT_KEY } from './terminal-height-store.ts';

test.for([
  { stored: null, viewport: 1000, height: null },
  { stored: 'not a number', viewport: 1000, height: null },
  { stored: '300.6', viewport: 1000, height: 300 },
  { stored: '80', viewport: 1000, height: 120 },
  { stored: '9999', viewport: 1000, height: 500 },
  { stored: '400', viewport: 600, height: 300 },
])(
  'a saved height of $stored in a $viewport px window is read as $height',
  ({ stored, viewport, height }) => {
    const storage = { getItem: (key: string) => (key === TERMINAL_HEIGHT_KEY ? stored : null) };
    expect(readTerminalHeight(storage, viewport)).toBe(height);
  },
);
