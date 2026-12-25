import { expect, test, vi } from 'vitest';
import {
  readPreferBareTerminal,
  subscribePreferBareTerminal,
  TERMINAL_NEW_TAB_BARE_KEY,
  writePreferBareTerminal,
} from './terminal-new-tab-store';

function storage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

test('a plain terminal is picked only by a saved yes, and unpicking it leaves nothing behind', () => {
  const saved = storage();
  expect(readPreferBareTerminal(saved)).toBe(false);
  writePreferBareTerminal(true, saved);
  expect(readPreferBareTerminal(saved)).toBe(true);
  writePreferBareTerminal(false, saved);
  expect(readPreferBareTerminal(saved)).toBe(false);
  expect(saved.values.size).toBe(0);
  expect(readPreferBareTerminal(storage({ [TERMINAL_NEW_TAB_BARE_KEY]: 'yes' }))).toBe(false);
});

test('a pick reaches every place that shows it, until that place is gone', () => {
  const saved = storage();
  const seen = vi.fn();
  const alsoSeen = vi.fn();
  const stop = subscribePreferBareTerminal(() => seen(readPreferBareTerminal(saved)));
  const stopOther = subscribePreferBareTerminal(() => alsoSeen(readPreferBareTerminal(saved)));
  writePreferBareTerminal(true, saved);
  stop();
  writePreferBareTerminal(false, saved);
  stopOther();
  expect(seen.mock.calls).toEqual([[true]]);
  expect(alsoSeen.mock.calls).toEqual([[true], [false]]);
});
