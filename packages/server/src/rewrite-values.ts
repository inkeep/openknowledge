const GROUPED_BY_COMMAS = String.raw`(?<![\p{Nd},])\p{Nd}{1,3}(?:,\p{Nd}{3})+(?!,?\p{Nd})(?:\.\p{Nd}+)?`;
const DATE = String.raw`\p{Nd}+([-/])\p{Nd}+\1\p{Nd}+`;
const DIGITS_POINTS_AND_COLONS = String.raw`\p{Nd}+(?:[.:]\p{Nd}+)*`;
const NUMBER = new RegExp([GROUPED_BY_COMMAS, DATE, DIGITS_POINTS_AND_COLONS].join('|'), 'gu');
const NUMBER_IN_CELL = new RegExp([DATE, DIGITS_POINTS_AND_COLONS].join('|'), 'gu');
const QUOTED_CELL = /("(?:[^"]|"")*")/;
const WORDS_WITHOUT_BLANKS =
  /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}]/u;

type Rewrite = Readonly<Record<'base' | 'current' | 'text' | 'merged', string>>;

function counts(values: readonly string[]) {
  const result = new Map<string, number>();
  for (const value of values) result.set(value, (result.get(value) ?? 0) + 1);
  return result;
}

function checkCounts(
  { base, current, text, merged }: Rewrite,
  valuesOf: (page: string) => readonly string[],
) {
  const [theirs, own, joined] = [current, text, merged].map((page) => counts(valuesOf(page)));
  let before: Map<string, number> | undefined;
  let extra = false;
  for (const [value, times] of joined) {
    const left = theirs.get(value) ?? 0;
    const right = own.get(value) ?? 0;
    if (left === 0 && right === 0) return 'missing';
    if (times <= left || times <= right) continue;
    before ??= counts(valuesOf(base));
    const was = before.get(value) ?? 0;
    extra ||= times > was + Math.max(0, left - was) + Math.max(0, right - was);
  }
  return extra ? 'extra' : 'ok';
}

function hasUnwrittenValue(rewrite: Rewrite, valuesOf: (page: string) => readonly string[]) {
  const result = checkCounts(rewrite, valuesOf);
  if (result !== 'extra') return result === 'missing';
  return checkCounts(rewrite, (page) => page.split('\n')) !== 'ok';
}

export function inventsNumber(rewrite: Rewrite, name: string) {
  const isCsv = /\.csv$/i.test(name);
  const numbers = (source: string) => {
    const matches = isCsv
      ? source
          .split(QUOTED_CELL)
          .flatMap((part) => part.match(part.startsWith('"') ? NUMBER : NUMBER_IN_CELL) ?? [])
      : (source.match(NUMBER) ?? []);
    return matches.map((number) => {
      const plain = number.includes(',') ? number.replaceAll(',', '') : number;
      return plain.endsWith('0') ? plain.replace(/^([\p{Nd}:]+)\.0+$/u, '$1') : plain;
    });
  };
  return hasUnwrittenValue(rewrite, numbers);
}

export function hasUnwrittenWord(rewrite: Rewrite) {
  return hasUnwrittenValue(rewrite, (page) =>
    (page.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).filter((word) => !WORDS_WITHOUT_BLANKS.test(word)),
  );
}
