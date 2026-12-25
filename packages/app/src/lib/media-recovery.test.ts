import { describe, expect, test } from 'vitest';
import { classifyMediaSignal, isTimeBuffered, type MediaSignalInput } from './media-recovery';

const YOUNG = 44 * 60_000 - 1;
const OLD = 44 * 60_000;

const settled = { seeking: false, readyState: 4, currentTimeBuffered: false };

describe('classifyMediaSignal', () => {
  test.each<[string, MediaSignalInput, string]>([
    [
      'old error while seeking',
      { ...settled, signal: 'error', sourceAgeMs: OLD, seeking: true },
      'reload',
    ],
    ['young stalled', { ...settled, signal: 'stalled', sourceAgeMs: YOUNG }, 'ignore'],
    ['old stalled', { ...settled, signal: 'stalled', sourceAgeMs: OLD }, 'reload'],
    [
      'old stalled during a seek with decoded data',
      { ...settled, signal: 'stalled', sourceAgeMs: OLD, seeking: true, readyState: 2 },
      'ignore',
    ],
    [
      'old stalled during a seek with metadata only',
      { ...settled, signal: 'stalled', sourceAgeMs: OLD, seeking: true, readyState: 1 },
      'reload',
    ],
    [
      'young seeked outside buffered',
      { ...settled, signal: 'seeked', sourceAgeMs: YOUNG },
      'ignore',
    ],
    ['old seeked outside buffered', { ...settled, signal: 'seeked', sourceAgeMs: OLD }, 'reload'],
    [
      'old seeked inside buffered',
      { ...settled, signal: 'seeked', sourceAgeMs: OLD, currentTimeBuffered: true },
      'ignore',
    ],
    [
      'young error at a buffered position',
      { ...settled, signal: 'error', sourceAgeMs: YOUNG, currentTimeBuffered: true },
      'give-up',
    ],
  ])('%s', (_name, input, verdict) => {
    expect(classifyMediaSignal(input)).toBe(verdict);
  });
});

function ranges(spans: Array<[number, number]>): TimeRanges {
  const edge = (index: number, side: 0 | 1) => {
    const span = spans[index];
    if (span === undefined) throw new DOMException('No such range', 'IndexSizeError');
    return span[side];
  };
  return {
    length: spans.length,
    start: (index: number) => edge(index, 0),
    end: (index: number) => edge(index, 1),
  };
}

test('a time counts as buffered inside a loaded span, its edges included, and not between spans', () => {
  const loaded = ranges([
    [1, 10],
    [20, 30],
  ]);
  const buffered = [0, 1, 10, 15, 25, 30.1].map((time) => [time, isTimeBuffered(loaded, time)]);

  expect(buffered).toEqual([
    [0, false],
    [1, true],
    [10, true],
    [15, false],
    [25, true],
    [30.1, false],
  ]);
  expect(isTimeBuffered(ranges([]), 0)).toBe(false);
});
