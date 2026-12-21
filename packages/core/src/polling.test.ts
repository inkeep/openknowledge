import { expect, test } from 'vitest';
import { notificationPollInterval } from './notifications-api.ts';
import { pollInterval, pollingState } from './polling.ts';

const MINUTE = 60_000;

test('the existing notification helper keeps its fixed five-minute idle interval', () => {
  expect(notificationPollInterval(0, 10 * MINUTE)).toBe(10 * MINUTE);
  expect(notificationPollInterval(5 * MINUTE, 10 * MINUTE)).toBe(5 * MINUTE);
  expect(notificationPollInterval(30 * MINUTE, 10 * MINUTE)).toBe(false);
});

test('idle polling slows without speeding up longer intervals, then pauses', () => {
  expect(pollInterval(pollingState(5 * MINUTE - 1), 2000)).toBe(2000);
  expect(pollInterval(pollingState(5 * MINUTE), 2000)).toBe(5 * MINUTE);
  expect(pollInterval(pollingState(5 * MINUTE), 10 * MINUTE)).toBe(10 * MINUTE);
  expect(pollInterval(pollingState(30 * MINUTE - 1), 2000)).toBe(5 * MINUTE);
  expect(pollInterval(pollingState(30 * MINUTE), 2000)).toBe(false);
  expect(pollInterval(pollingState('locked'), 2000)).toBe(false);
});
