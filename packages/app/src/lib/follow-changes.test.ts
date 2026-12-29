import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { followChanges } from './follow-changes';

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});

afterEach(() => {
  vi.useRealTimers();
});

function follow(pauseMs: number) {
  const followedAt: number[] = [];
  return { followedAt, ...followChanges(() => followedAt.push(Date.now()), pauseMs) };
}

test('changes are followed once, after the pause that follows them', () => {
  const { changed, followedAt } = follow(300);

  changed();
  vi.advanceTimersByTime(200);
  changed();
  vi.advanceTimersByTime(5_000);

  expect(followedAt).toEqual([500]);
});

test('changes without a pause are followed a second after the first one not followed yet', () => {
  const { changed, followedAt } = follow(300);

  while (Date.now() < 5_000) {
    changed();
    vi.advanceTimersByTime(150);
  }
  vi.advanceTimersByTime(5_000);

  expect(followedAt).toEqual([1_000, 2_050, 3_100, 4_150, 5_200]);
});

test('nothing is followed after a cancel, until the next change', () => {
  const { cancel, changed, followedAt } = follow(300);

  changed();
  cancel();
  vi.advanceTimersByTime(5_000);
  expect(followedAt).toEqual([]);

  changed();
  vi.advanceTimersByTime(5_000);
  expect(followedAt).toEqual([5_300]);
});
