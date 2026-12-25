import { expect, test } from 'vitest';
import { classifySeverity } from './severity';

test.each([
  ['Unregistered component: DataViz', 'info'],
  ['Render error in <Callout>: TypeError', 'warn'],
  ['Unexpected closing slash `/` in tag, expected an open tag first', 'error'],
  ['', 'error'],
  [undefined, 'error'],
])('a block that could not be shown because of %j is marked %s', (reason, severity) => {
  expect(classifySeverity(reason)).toBe(severity);
});
