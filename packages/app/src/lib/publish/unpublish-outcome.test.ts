import { expect, test } from 'vitest';
import { unpublishOutcomeOf } from './unpublish-outcome';

test.each([
  ['published', 'n2', 'still-live'],
  ['publishing', 'n2', 'still-live'],
  ['publishing', null, 'unpublished'],
  ['failed', 'n2', 'still-live'],
  ['failed', null, 'unpublished'],
  ['unpublished', null, 'unpublished'],
  ['taken_down', null, 'unpublished'],
  ['a-status-from-a-newer-server', null, 'unknown'],
])('a page answered as %s with live snapshot %s is %s', (status, liveSnapshotId, outcome) => {
  expect(unpublishOutcomeOf({ status, liveSnapshotId })).toBe(outcome);
});

test('a page that is gone from the answer leaves the outcome unknown', () => {
  expect(unpublishOutcomeOf(null)).toBe('unknown');
});
