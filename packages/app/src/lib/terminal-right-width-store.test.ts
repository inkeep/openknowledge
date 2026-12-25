import {
  MIN_TERMINAL_RIGHT_WIDTH,
  PREFERRED_TERMINAL_RIGHT_WIDTH,
} from '@inkeep/openknowledge-core/terminal-layout';
import { expect, test } from 'vitest';
import { readTerminalRightWidth, TERMINAL_RIGHT_WIDTH_KEY } from './terminal-right-width-store.ts';

test.for([
  { stored: null, width: PREFERRED_TERMINAL_RIGHT_WIDTH },
  { stored: '', width: PREFERRED_TERMINAL_RIGHT_WIDTH },
  { stored: '840px', width: PREFERRED_TERMINAL_RIGHT_WIDTH },
  { stored: 'Infinity', width: PREFERRED_TERMINAL_RIGHT_WIDTH },
  { stored: '100', width: MIN_TERMINAL_RIGHT_WIDTH },
  { stored: '400', width: 400 },
  { stored: '2400', width: 2400 },
])('a saved width of "$stored" is read as $width', ({ stored, width }) => {
  const values: Record<string, string | null> = {
    'ok-terminal-width-v1': '875',
    [TERMINAL_RIGHT_WIDTH_KEY]: stored,
  };
  expect(readTerminalRightWidth({ getItem: (key) => values[key] ?? null })).toBe(width);
});
