export type Numbering = (label: string) => number | undefined;

const ROMAN = /^(?=.)m{0,3}(?:cm|cd|d?c{0,3})(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})$/;
const ROMAN_DIGITS = new Map([
  ['i', 1],
  ['v', 5],
  ['x', 10],
  ['l', 50],
  ['c', 100],
  ['d', 500],
  ['m', 1000],
]);
const CHINESE_DIGITS = '〇一二三四五六七八九';
const CHINESE = /^(?:[二三四五六七八九]?十[一二三四五六七八九]?|[一二三四五六七八九])$/;

const digits: Numbering = (label) => (/^\d+$/.test(label) ? Number(label) : undefined);

const letters: Numbering = (label) =>
  /^([a-z])\1*$/.test(label) ? 26 * (label.length - 1) + label.charCodeAt(0) - 96 : undefined;

const roman: Numbering = (label) => {
  if (!ROMAN.test(label)) return undefined;
  const values = Array.from(label, (digit) => ROMAN_DIGITS.get(digit) ?? 0);
  return values.reduce((sum, value, i) => sum + (value < (values[i + 1] ?? 0) ? -value : value), 0);
};

const chinese: Numbering = (label) => {
  if (!CHINESE.test(label)) return undefined;
  const [ones = '', tens] = label.split('十').reverse();
  const ten = tens === undefined ? 0 : CHINESE_DIGITS.indexOf(tens) || 1;
  return 10 * ten + CHINESE_DIGITS.indexOf(ones);
};

const NUMBERINGS = [digits, letters, roman, chinese];

export function numberingsOf(label: string): Numbering[] {
  return NUMBERINGS.filter((read) => read(label) !== undefined);
}

export function numberOf(label: string, known?: Numbering): number | undefined {
  const numbers = NUMBERINGS.flatMap((read) => read(label) ?? []);
  return known?.(label) ?? (numbers.length > 0 ? Math.min(...numbers) : undefined);
}
