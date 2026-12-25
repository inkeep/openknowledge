import { expect, test } from 'vitest';
import {
  AGENTS_PANEL_WIDTH_KEY,
  readAgentsPanelWidth,
  type WidthStorage,
} from './agents-panel-width-store.ts';

function memoryStorage(initial: Record<string, string> = {}): WidthStorage {
  const data = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return data.get(key) ?? null;
    },
  };
}

test.each([
  { stored: undefined, width: null, why: 'nothing was stored' },
  { stored: '640', width: 640, why: 'a stored width is kept' },
  { stored: '200', width: 320, why: 'one below the floor is raised to it' },
  { stored: '9999', width: 9999, why: 'a wide one is left to the layout to bound' },
  { stored: '640.6', width: 640, why: 'a fraction is dropped' },
  { stored: 'not a number', width: null, why: 'text is no width' },
  { stored: '', width: null, why: 'an empty value is no width' },
])('a stored width of $stored reads as $width: $why', ({ stored, width }) => {
  const storage = memoryStorage(stored === undefined ? {} : { [AGENTS_PANEL_WIDTH_KEY]: stored });
  expect(readAgentsPanelWidth(storage)).toBe(width);
});

test('the storage key keeps its legacy terminal-width value (migration contract)', () => {
  expect(AGENTS_PANEL_WIDTH_KEY).toBe('ok-terminal-width-v1');
});
