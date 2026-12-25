import { expect, test } from 'vitest';
import type { BlockChainEntry } from '../extensions/selection-state-plugin.ts';
import { getEntryLabel } from './entry-label.ts';

const callout: BlockChainEntry = {
  bridgeId: 'b1',
  componentName: 'Callout',
  pos: 0,
};
const unregistered: BlockChainEntry = {
  bridgeId: 'b2',
  componentName: 'DataViz',
  pos: 42,
};

test('a component is named as its menu names it, and one nobody registered can say so', () => {
  expect(getEntryLabel(callout)).toBe('Callout');
  expect(getEntryLabel(callout, { unregisteredSuffix: true })).toBe('Callout');
  expect(getEntryLabel(unregistered)).toBe('DataViz');
  expect(getEntryLabel(unregistered, { unregisteredSuffix: true })).toBe('DataViz (unregistered)');
});
