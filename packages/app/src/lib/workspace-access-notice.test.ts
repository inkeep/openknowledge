import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { WorkspaceAccess } from '@/settings/sections/billing-view';
import { rereadDelay } from './workspace-access-notice';

const READ_ONLY_AT = '2027-01-01T12:00:00.000Z';
const TURNS_READ_ONLY: WorkspaceAccess = { state: 'full', readOnlyAt: READ_ONLY_AT };
const DAY_MS = 86_400_000;

function fromReadOnlyTime(ms: number): number {
  return Date.parse(READ_ONLY_AT) + ms;
}

function lastRead({ landed = -60_000, failed }: { landed?: number; failed?: number }) {
  return {
    fetchStatus: 'idle' as const,
    dataUpdatedAt: fromReadOnlyTime(landed),
    errorUpdatedAt: failed === undefined ? 0 : fromReadOnlyTime(failed),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

test.each([
  ['half a second before that time', -500, lastRead({})],
  ['just after it, when the last read landed too soon to show it', 300, lastRead({ landed: 203 })],
  ['long after it, when the last read landed before it', 5_000, lastRead({})],
])('a list is read again within a second of its read-only time, seen from %s', (_, now, read) => {
  vi.setSystemTime(fromReadOnlyTime(now));

  const delay = rereadDelay(TURNS_READ_ONLY, read) ?? Number.NaN;

  expect(delay).toBeGreaterThan(Math.max(0, -now));
  expect(now + delay).toBeLessThanOrEqual(Math.max(now + 1, 1_000));
});

test.each([
  ['a read is under way', 5_000, { ...lastRead({}), fetchStatus: 'fetching' as const }],
  ['a read waits for the network', 5_000, { ...lastRead({}), fetchStatus: 'paused' as const }],
  ['a read has landed since', 1_500, lastRead({ landed: 1_000 })],
  ['a read has failed since', 1_500, lastRead({ failed: 1_000 })],
  ['that is further away than a browser timer can wait', -30 * DAY_MS, lastRead({})],
])('no read is due for the read-only time while %s', (_, now, read) => {
  vi.setSystemTime(fromReadOnlyTime(now));

  expect(rereadDelay(TURNS_READ_ONLY, read)).toBeUndefined();
});

test('no read is due for a workspace that will not turn read-only, or already has', () => {
  vi.setSystemTime(fromReadOnlyTime(5_000));

  expect(rereadDelay({ state: 'full', readOnlyAt: null }, lastRead({}))).toBeUndefined();
  expect(
    rereadDelay({ state: 'read_only', readOnlyAt: READ_ONLY_AT }, lastRead({})),
  ).toBeUndefined();
});
