import { expect, test } from 'vitest';
import { formatContainerAriaLabel, humanizePropName } from './editor-strings';

test.each([
  [0, 'Cards (empty)'],
  [1, 'Cards with 1 item'],
  [3, 'Cards with 3 items'],
])('a screen reader hears how much a block with %i blocks in it holds: %s', (count, label) => {
  expect(formatContainerAriaLabel('Cards', 'Card', count)).toBe(label);
});

test.each([
  ['emptyChildName', 'Empty Child Name'],
  ['default_value', 'Default value'],
  ['default-value', 'Default value'],
  ['ARIALabel', 'ARIA Label'],
])('the property %s is shown as "%s"', (name, shown) => {
  expect(humanizePropName(name)).toBe(shown);
});
