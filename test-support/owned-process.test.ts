import { once } from 'node:events';
import { expect, test } from 'vitest';
import { ownedProcessHasExited, startOwnedProcessForTest } from './owned-process.test-helper.ts';

test('a start canceled before the process is ready ends the process before it rejects', async () => {
  const cancel = new AbortController();
  const starting = startOwnedProcessForTest(cancel.signal);

  cancel.abort();

  await expect(starting).rejects.toThrow(/owned process exited before it was ready/);
});

test('canceling after readiness ends the process', async () => {
  const cancel = new AbortController();
  const owned = await startOwnedProcessForTest(cancel.signal);
  const exited = once(owned.child, 'exit');

  cancel.abort();
  await exited;

  expect(ownedProcessHasExited(owned)).toBe(true);
});

test('an already canceled start rejects with the cancellation reason', async () => {
  const cancel = new AbortController();
  cancel.abort(new Error('the test ended'));

  await expect(startOwnedProcessForTest(cancel.signal)).rejects.toThrow('the test ended');
});
