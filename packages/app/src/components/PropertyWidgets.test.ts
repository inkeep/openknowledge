import { format } from 'date-fns';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { coerceValue, parseFromInput, parseNumberInput } from './PropertyWidgets';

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

describe('PropertyWidgets — parseNumberInput', () => {
  test.each([
    ['32,45', 32.45],
    ['0,125', 0.125],
    [',5', 0.5],
    ['−42.75', -42.75],
    ['–42,75', -42.75],
    ['− 42,75', -42.75],
    ['\u200e-42.75', -42.75],
    ['12 (gross)', 12],
    ['-€12', -12],
    ['€ −12', -12],
    ['€ 12', 12],
    ['€.50', 0.5],
    ['1.250,00 €', 1250],
    ['12 %', 12],
    ['12,345.67 USD', 12345.67],
    ['42,50 zł', 42.5],
    ['R$ 1.234,56', 1234.56],
    ['Rs.500', 500],
    ['US$ -1,234.50', -1234.5],
    ['- EUR 5', -5],
    ['Total: $1,234.56', 1234.56],
    ['12 kg', 12],
    ['50 m²', 50],
    ['5 each', 5],
    ['1,234.56', 1234.56],
    ['1.234,56', 1234.56],
    ['1\u202f234,56', 1234.56],
    ['1 234,56', 1234.56],
    ['1 234 567,8', 1234567.8],
    ["1'234.50", 1234.5],
    ['1,234,567', 1234567],
    ['1.234.567,8', 1234567.8],
    ['12,34,567.89', 1234567.89],
    ['1.234', 1.234],
    ['5.275', 5.275],
    ['1e5', 100000],
    ['1,25e3', 1250],
    ['6.022e23', 6.022e23],
    ['+4', 4],
    ['.5', 0.5],
    ['٣٢٫٤٥', 32.45],
    ['٫٥', 0.5],
    ['३२.४५', 32.45],
    ['１２３．４５', 123.45],
    ['  7  ', 7],
    ['', null],
  ])('reads %j as %j', (input, expected) => {
    expect(parseNumberInput(input, false)).toBe(expected);
  });

  test('a lone comma before three digits follows the decimal sign of the computer', () => {
    expect(parseNumberInput('1,234', false)).toBe(1234);
    expect(parseNumberInput('1,234', true)).toBe(1.234);
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const oneAndAHalf = vi.spyOn(Number.prototype, 'toLocaleString');
    oneAndAHalf.mockReturnValue('1.5');
    expect(parseNumberInput('1,234')).toBe(1234);
    oneAndAHalf.mockReturnValue('1,5');
    expect(parseNumberInput('1,234')).toBe(1.234);
  });

  test.each([
    '-',
    ',',
    'twelve',
    '(35.50)',
    '€ (35.50)',
    '(-) 42.75',
    'Tax (12)',
    '(12) pcs',
    'A-12',
    '1€50',
    '10–20',
    '42.75-',
    '3/4',
    '12\t34',
    '3 4',
    '2024 150',
    '12.3 456',
    '42¹',
    '²42',
    '10⁶',
    '2.5e',
    '2.5e+',
    '1.2.3',
    '1,23.456,7',
    '1.23,456',
    '12345678901234567890',
    '9007199254740993.0',
    '1e500',
  ])('does not read %j', (input) => {
    expect(parseNumberInput(input, false)).toBeUndefined();
  });
});

describe('PropertyWidgets — a text whose type becomes Number', () => {
  test.each([
    ['32,45', 32.45],
    ['−42.75', -42.75],
    ['£35.50', 35.5],
    ['12 of 34', 12],
    ['Infinity', 0],
    ['none', 0],
  ])('%j becomes %d', (text, number) => {
    expect(coerceValue(text, 'number')).toBe(number);
  });
});
