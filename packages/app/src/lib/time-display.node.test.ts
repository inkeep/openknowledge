import { describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  absoluteTime,
  formatDuration,
  formatSpanDuration,
  timeAgo,
  timeBefore,
} from './time-display';

const NOW = new Date(2026, 11, 6, 12, 0, 0).getTime();
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const localNoon = (year: number, monthIndex: number, day: number) =>
  new Date(year, monthIndex, day, 12, 0, 0).toISOString();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe('timeAgo', () => {
  test.each([
    [-90_000, 'now'],
    [MINUTE - 1, 'now'],
    [MINUTE, '1 minute ago'],
    [59.6 * MINUTE, '59 minutes ago'],
    [HOUR, '1 hour ago'],
    [23.6 * HOUR, '23 hours ago'],
    [DAY, 'yesterday'],
    [29 * DAY, '29 days ago'],
    [30 * DAY, 'last month'],
    [364 * DAY, '12 months ago'],
    [365 * DAY, 'last year'],
  ])('%d ms of quiet reads as %s', (elapsed, expected) => {
    expect(timeAgo(ago(elapsed), 'en', NOW)).toBe(expected);
  });

  test('follows the locale it is given, not the runtime default', () => {
    expect(timeAgo(ago(5 * MINUTE), 'es', NOW)).toBe('hace 5 minutos');
  });
});

test('a missing or unreadable time, or the epoch a server sends for none, gives no words and no date', () => {
  for (const at of [null, 'not a time', '1970-01-01T00:00:00Z']) {
    expect(timeAgo(at, 'en', NOW)).toBeNull();
    expect(absoluteTime(at, 'en', 'date', NOW)).toBeNull();
  }
});

test('timeBefore speaks recent times in words and older ones in the absolute form asked for', () => {
  expect(timeBefore(ago(4 * HOUR), 'en', NOW, { within: DAY })).toBe('4 hours ago');
  expect(timeBefore(ago(10 * DAY), 'es', NOW, { within: DAY })).toBe('26 nov');
  expect(timeBefore(localNoon(2025, 11, 1), 'en', NOW, { within: DAY })).toBe('Dec 1, 2025');
  expect(timeBefore(ago(10 * DAY), 'en', NOW, { within: DAY, absolute: 'shortDateTime' })).toMatch(
    /^Nov 26, /,
  );
});

describe('absoluteTime', () => {
  test('formats in the locale and preset it is given', () => {
    const at = localNoon(2026, 10, 27);
    expect(absoluteTime(at, 'en', 'shortDateTime', NOW)).toMatch(/^Nov 27, \d{1,2}:\d{2}\s?[AP]M$/);
    expect(absoluteTime(at, 'es', 'shortDateTime', NOW)).toMatch(/^27 nov, \d{1,2}:\d{2}$/);
    expect(absoluteTime(at, 'en', 'date', NOW)).toBe('Nov 27');
    expect(absoluteTime(localNoon(2025, 11, 1), 'en', 'date', NOW)).toBe('Dec 1, 2025');
    expect(absoluteTime(at, 'en', 'time', NOW)).toMatch(/^\d{1,2}:\d{2}\s?[AP]M$/);
    expect(absoluteTime(localNoon(2026, 11, 4), 'en', 'longDate', NOW)).toMatch(
      /^December 4, 2026$/,
    );
  });

  test('keeps the year when no clock reading is given', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      expect(absoluteTime(localNoon(2026, 10, 27), 'en', 'date')).toBe('Nov 27, 2026');
    } finally {
      clock.mockRestore();
    }
  });
});

test.each([
  [-5_000, '0s'],
  [59_999, '59s'],
  [180_000, '3m 0s'],
  [3_605_000, '1h 0m 5s'],
])('formatDuration reads %d ms as %s', (ms, expected) => {
  expect(formatDuration(ms, 'en')).toBe(expected);
});

test.each([
  [-1, '0ms'],
  [999, '999ms'],
  [1000, '1s'],
])('formatSpanDuration reads %d ms as %s', (ms, expected) => {
  expect(formatSpanDuration(ms, 'en')).toBe(expected);
});

test('durations follow the locale they are given, in a browser with no Intl.DurationFormat too', () => {
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  vi.stubGlobal('Intl', Object.create(Intl, { DurationFormat: { value: undefined } }));

  expect(formatDuration(192_000, 'ko')).toBe('3분 12초');
  expect(formatSpanDuration(192_000, 'es')).toBe('3min 12s');
  expect(formatSpanDuration(340, 'ru')).toBe('340 мс');
});
