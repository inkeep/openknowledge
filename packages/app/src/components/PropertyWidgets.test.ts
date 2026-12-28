import { format } from 'date-fns';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { parseFromInput } from './PropertyWidgets';

describe('PropertyWidgets — parseFromInput', () => {
  test('ISO 8601 date round-trips losslessly via local-time format', () => {
    const parsed = parseFromInput('2026-04-24');
    expect(parsed).toBeDefined();
    expect(format(parsed as Date, 'yyyy-MM-dd')).toBe('2026-04-24');
  });

  test('display format (`MMM d, yyyy`) — calendar pick → display → parse round-trip', () => {
    const parsed = parseFromInput('Apr 24, 2026');
    expect(parsed).toBeDefined();
    expect(format(parsed as Date, 'yyyy-MM-dd')).toBe('2026-04-24');
  });

  test('full month name (`MMMM d, yyyy`)', () => {
    const parsed = parseFromInput('April 24, 2026');
    expect(parsed).toBeDefined();
    expect(format(parsed as Date, 'yyyy-MM-dd')).toBe('2026-04-24');
  });

  test('US slashed `M/d/yyyy` — disambiguates by explicit format (April 5, not May 4)', () => {
    const parsed = parseFromInput('4/5/2026');
    expect(parsed).toBeDefined();
    expect(format(parsed as Date, 'yyyy-MM-dd')).toBe('2026-04-05');
  });

  test('zero-padded `MM/dd/yyyy`', () => {
    const parsed = parseFromInput('04/05/2026');
    expect(parsed).toBeDefined();
    expect(format(parsed as Date, 'yyyy-MM-dd')).toBe('2026-04-05');
  });

  test.each([
    ['4/16/26', '2026-04-16'],
    ['04/16/98', '1998-04-16'],
    ['4-16-26', '2026-04-16'],
    ['4-5-26', '2026-04-05'],
    ['12-05-06', '2006-12-05'],
    ['  Apr 16 2026  ', '2026-04-16'],
    ['April 16 2026', '2026-04-16'],
    ['April 16, 26', '2026-04-16'],
    ['16 April 2026', '2026-04-16'],
    ['16 Apr, 26', '2026-04-16'],
    ['16 Apr., 26', '2026-04-16'],
    ['Sept. 1, 2026', '2026-09-01'],
    ['1 Sept 2026', '2026-09-01'],
    ['April  8,  2026', '2026-04-08'],
    ['2026-4-6', '2026-04-06'],
    ['0026-04-16', '0026-04-16'],
    ['4/16/0026', '0026-04-16'],
  ])('reads %s as %s in 2026', (input, expected) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 3, 1) });
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const parsed = parseFromInput(input);
    expect(parsed && format(parsed, 'yyyy-MM-dd')).toBe(expected);
  });

  test.each([
    '4/16/2',
    '4/16/202',
    'Apr 16, 202',
    '202-04-16',
    '26-04-16',
    '12-05-6',
    'J 16, 2026',
    '16 J 2026',
    '4/31/26',
  ])('does not guess what %s means', (input) => {
    expect(parseFromInput(input)).toBeUndefined();
  });

  test('returns undefined on empty / whitespace input', () => {
    expect(parseFromInput('')).toBeUndefined();
    expect(parseFromInput('   ')).toBeUndefined();
  });

  test('returns undefined on non-date prose', () => {
    expect(parseFromInput('not a date')).toBeUndefined();
  });

  test('returns undefined on browser-loose formats not in the explicit set (avoids drift)', () => {
    expect(parseFromInput('2026/04/24')).toBeUndefined();
  });
});
