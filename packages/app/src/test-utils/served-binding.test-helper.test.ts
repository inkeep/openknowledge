import { expect, test } from 'vitest';
import { createServedBindingLog } from './served-binding.test-helper';

const SPECIFIER = 'fixture-module';
const THIS_FILE = 'test-utils/served-binding.test-helper.test.ts';

test('each read is attributed to the file that made it, per member and only after the given mark, and serving reads nothing', () => {
  const log = createServedBindingLog();
  const served = log.serve(SPECIFIER, { early: 1, late: 2, unread: 3 });

  expect(served.early).toBe(1);
  const since = log.mark();
  expect(served.late).toBe(2);

  expect(log.readersOf(SPECIFIER, 'early')).toEqual([THIS_FILE]);
  expect(log.readersOf(SPECIFIER, 'early', since)).toEqual([]);
  expect(log.readersOf(SPECIFIER, 'late', since)).toEqual([THIS_FILE]);
  expect(log.readersOf(SPECIFIER, 'unread')).toEqual([]);
  expect(log.readersOf('another-module', 'late')).toEqual([]);
});
