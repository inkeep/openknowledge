import type {
  FrontmatterType,
  FrontmatterValue,
} from '@inkeep/openknowledge-core/frontmatter/schema';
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

  test.each([
    ['3 J 2026', 'fr'],
    ['3 de j de 2026', 'es'],
    ['3 de j de 2026', 'pt-BR'],
    ['3 д 2026 г.', 'ru'],
    ['3/12/2026', 'ko'],
  ] as const)('does not guess what %s means in %s', (input, language) => {
    expect(parseFromInput(input, language)).toBeUndefined();
  });

  test.each([
    ['3 декабря 2026', 'ru'],
    ['3 дек. 2026', 'ru'],
    ['3 дек. 2026 г.', 'ru'],
    ['3 de diciembre de 2026', 'es'],
    ['3 de dezembro de 2026', 'pt-BR'],
    ['३/१२/२०२६', 'hi'],
    ['३ दिसंबर, २०२६', 'hi'],
    ['3 दिसंबर, 2026', 'hi'],
    ['3 दिसंबर 2026', 'hi'],
    ['৩ ডিসেম্বর, ২০২৬', 'bn'],
    ['৩ ডিসেম্বর ২০২৬', 'bn'],
    ['٣/١٢/٢٠٢٦', 'ar'],
    ['٣ ديسمبر ٢٠٢٦', 'ar'],
    ['3\u200f/12\u200f/2026', 'ar'],
    ['۳/۱۲/۲۰۲۶', 'ur'],
  ] as const)('reads %s in %s as December 3', (input, language) => {
    const parsed = parseFromInput(input, language);
    expect(parsed && format(parsed, 'yyyy-MM-dd')).toBe('2026-12-03');
  });

  test.each([
    ['one character', '\u09df'],
    ['a letter and a dot', '\u09af\u09bc'],
  ])('reads January in Bengali with its yya written as %s', (_, yya) => {
    const parsed = parseFromInput(`3 জানু${yya}ারি, 2026`, 'bn');
    expect(parsed && format(parsed, 'yyyy-MM-dd')).toBe('2026-01-03');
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
    ['USD.50', 0.5],
    ['EUR,5', 0.5],
    ['USD.50.', 0.5],
    ['USD.500', 500],
    ['USD.50,000', 50000],
    ['Rs.50', 50],
    ['JPY.50', 50],
    ["CHF.50'000", 50000],
    ['NOK.25 000', 25000],
    ['Rs.500', 500],
    ['US$ -1,234.50', -1234.5],
    ['- EUR 5', -5],
    ['Total: $1,234.56', 1234.56],
    ['Total : 1 234,56 €', 1234.56],
    ['NT$ 500', 500],
    ['US $100', 100],
    ['$US 100', 100],
    ['CLP$ 100', 100],
    ['د.إ. 100', 100],
    ['﷼ 100', 100],
    ['| 80 |', 80],
    ['= 80', 80],
    ['Rp 100', 100],
    ['कुल: रु 100', 100],
    ['人民币 500', 500],
    ['kr. 300', 300],
    ['12 kg', 12],
    ['S/. 250', 250],
    ['S/,50', 0.5],
    ['U$S 250', 250],
    ['Bs. 250', 250],
    ['R250', 250],
    ['R -250', -250],
    ['C $25.99', 25.99],
    ['CDN$ 25.99', 25.99],
    ['N250,000', 250000],
    ['Q 250', 250],
    ['Php 250', 250],
    ['Kshs. 250', 250],
    ['Tk 250', 250],
    ['TL 250', 250],
    ['LE 250', 250],
    ['SR 250', 250],
    ['Dhs 250', 250],
    ['Birr 250', 250],
    ['F CFA 250', 250],
    ['Kr. 250', 250],
    ['EURO 250', 250],
    ['Total: Eur 250', 250],
    ['BTC 0.5', 0.5],
    ['रू 250', 250],
    ['টাকা ২৫০', 250],
    ['درهم 250', 250],
    ['美元 250', 250],
    ['人民幣 250', 250],
    ['新臺幣 250', 250],
    ['12 km', 12],
    ['300 kr', 300],
    ['3 m', 3],
    ['50 m²', 50],
    ['3 m (MAX)', 3],
    ['€12/m²', 12],
    ['9.29 €/m²', 9.29],
    ['$3.50/m', 3.5],
    ['$0.67/mi', 0.67],
    ['₹100/L', 100],
    ['12 L', 12],
    ['5 L of milk', 5],
    ['5 mm', 5],
    ['1,250.00 CR', 1250],
    ['$1,250.00 CR', 1250],
    ['5 eur', 5],
    ['3 m de longueur', 3],
    ['5千克', 5],
    ['5千米', 5],
    ['5 千瓦', 5],
    ['5千卡', 5],
    ['5千字节', 5],
    ['5兆瓦', 5],
    ['1013百帕', 1013],
    ['3百分点', 3],
    ['5조각', 5],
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
    ['29⁹⁹ €', 29.99],
    ['$1,299⁹⁵', 1299.95],
    ['1.299⁹⁵ €', 1299.95],
    ['1\u202f299⁹⁵ €', 1299.95],
    ['29⁹⁹ zł', 29.99],
    ['29.⁹⁹', 29.99],
    ['€29.⁹', 29.9],
    ['  7  ', 7],
    ['', null],
  ])('reads %j as %j', (input, expected) => {
    expect(parseNumberInput(input, false)).toBe(expected);
  });

  test.each([
    ['R$ 1.500', 1500, 1.5],
    ['12.500 €', 12500, 12.5],
    ['−1.250 kg', -1250, -1.25],
    ['0.750 kg', 0.75, 0.75],
    ['1.500', 1.5, 1.5],
    ['1.5e3', 1500, 1500],
    ['1.234e3', 1234, 1234],
    ['١٫٥٠٠ kg', 1.5, 1.5],
    ['52.520° N', 52.52, 52.52],
    ['52.520°NW', 52.52, 52.52],
    ['Lat: 52.520°', 52.52, 52.52],
    ['1.250 °C', 1250, 1.25],
    ['1.250 °c', 1250, 1.25],
    ['1.250° celsius', 1250, 1.25],
    ['1.250 °С', 1250, 1.25],
    ['1.250 °R', 1250, 1.25],
    ['1.250 °Oe', 1250, 1.25],
    ['N° pezzi: 1.250', 1250, 1.25],
    ['Factura N°: 12.500 €', 12500, 12.5],
    ['26 mi', undefined, 26],
    ['45 mn', 45, undefined],
    ['R$ 2 mi', undefined, undefined],
  ])('%s reads as %j where a comma is the decimal sign, else as %j', (input, comma, point) => {
    expect(parseNumberInput(input, true)).toBe(comma);
    expect(parseNumberInput(input, false)).toBe(point);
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
    'under 80',
    'Max. 80 €',
    'From $399',
    'ca. 80',
    'bis 80',
    'до 80',
    '低于80',
    '<80',
    '≥ €250',
    '~80',
    '± 5',
    '≦80',
    '≠ 80',
    'MAX$80',
    'TO $80',
    'Q3',
    'Total 80',
    'Total: under 80',
    'March 2026',
    'v2.10',
    '1.5k',
    '2 K',
    '7M',
    '$3m',
    '3m USD',
    '4 billion',
    'R$ 1,5 mil',
    '2 millones',
    '3 milliards',
    '1.5 Tsd.',
    '2 Mio. €',
    '5 mln. zł',
    '2 тыс. ₽',
    'Rp 3 jt',
    '٢ مليون',
    '1 lakh',
    '2 crore',
    '३ लाख',
    '৩ কোটি',
    '১.১শত কো',
    '১ হাUS$',
    '১.১ লাUS$',
    '১.১ কোUS$',
    '১৫ লাAED',
    '1,1 MAED',
    '1,1 MUS$',
    '1,1 BUS$',
    '۵ ہزار',
    '２万元',
    '3億',
    '4억원',
    '3千元',
    '1.5千',
    '5百萬',
    '3千万',
    '5千克朗',
    '付费5千欧',
    '5千欧 (€)',
    '5千歐元',
    '5千欧姆',
    '5백만원',
    '5천',
    '3십만원',
    '5 ملین',
    '5 मिलियन',
    '2 লক্ষ',
    '3 মিলিয়ন',
    '3 Mds €',
    '₹2.5 Cr.',
    '2.5 Cr',
    '₹1.5L',
    '$5MM',
    'USD 2MM',
    'Rs.3m',
    'R3m',
    'KSh 3m',
    'د.إ. 3m',
    'EUR3m',
    'CNH 1.5m',
    '約USD 3m',
    'USDで3m',
    'usd 2MM',
    '3m eur',
    '3meur',
    '3 musd',
    '2.5m gbp',
    '₹2.5 cr',
    '1.5m dollars',
    '5 thousands',
    '2 trillions',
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
    '10²³',
    '29.99¹ €',
    '$3.49⁹',
    'Qty 2 129⁹⁹ €',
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
    ['', 0],
  ])('%j becomes %d', (text, number) => {
    expect(coerceValue(text, 'number', 'en')).toBe(number);
  });
});

describe('PropertyWidgets — a text whose type becomes Date or Checkbox', () => {
  test.each([
    ['March 4, 2027', 'date', '2027-03-04', 'en'],
    ['3/4/2027', 'date', '2027-03-04', 'en'],
    ['3/4/2027', 'date', '2027-04-03', 'fr'],
    ['2027-03-04', 'date', '2027-03-04', 'fr'],
    ['Yes', 'boolean', true, 'en'],
    ['no', 'boolean', false, 'en'],
    ['', 'boolean', false, 'en'],
  ] as const)('%j as %s is %j in %s', (text, type, value, language) => {
    expect(coerceValue(text, type, language)).toBe(value);
  });
});

test.each([
  [['5'], 'number', 5],
  [['March 4, 2027'], 'date', '2027-03-04'],
  [['yes'], 'boolean', true],
  [[], 'number', 0],
  [[], 'boolean', false],
  [0, 'boolean', false],
  [1, 'boolean', true],
] as const)('PropertyWidgets — %j as %s is %j', (value, type, read) => {
  expect(coerceValue(typeof value === 'number' ? value : [...value], type, 'en')).toBe(read);
});

test.each([
  ['80-120', 'number'],
  ['12 of 34', 'number'],
  ['none', 'number'],
  [['2 million'], 'number'],
  [true, 'number'],
  [['wheel', 'axle'], 'number'],
  ['next spring', 'date'],
  [20270304, 'date'],
  [false, 'date'],
  [['wheel', 'axle'], 'date'],
  ['maybe', 'boolean'],
  [5, 'boolean'],
  [['wheel', 'axle'], 'boolean'],
] satisfies [FrontmatterValue, FrontmatterType][])(
  'PropertyWidgets — %j is not read as %s',
  (text, type) => {
    expect(coerceValue(text, type, 'en')).toBeUndefined();
  },
);
