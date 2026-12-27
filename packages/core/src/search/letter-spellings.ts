export function searchKey(text: string): string {
  return text.toLowerCase().replaceAll('ς', 'σ').normalize('NFC');
}

const LETTERS_WITH_OTHER_SPELLINGS = [
  [0x80, 0x2ff],
  [0x370, 0x33ff],
  [0xa000, 0xabff],
  [0xfb00, 0xffff],
  [0x10000, 0x1ffff],
] as const;

let lettersByKey: ReadonlyMap<string, readonly string[]> | undefined;

function lettersWithKey(key: string): readonly string[] {
  if (lettersByKey === undefined) {
    const letters = new Map<string, string[]>();
    for (const [first, last] of LETTERS_WITH_OTHER_SPELLINGS)
      for (let point = first; point <= last; point++) {
        const letter = String.fromCodePoint(point);
        const letterKey = searchKey(letter);
        if (letterKey === letter) continue;
        const known = letters.get(letterKey);
        if (known === undefined) letters.set(letterKey, [letter]);
        else known.push(letter);
      }
    lettersByKey = letters;
  }
  return lettersByKey.get(key) ?? [];
}

export function letterSpellings(letter: string): string[] {
  const split = letter.normalize('NFD');
  if (/^[\uac00-\ud7a3]$/.test(letter)) return [split, letter];
  const [base = '', ...marks] = Array.from(split);
  const spellings = new Set([letter]);
  for (const order of [marks, marks.toReversed()]) {
    if (searchKey(base + order.join('')) !== letter) continue;
    for (let taken = 0; taken <= order.length; taken++) {
      const head = searchKey(base + order.slice(0, taken).join(''));
      const rest = order.slice(taken).join('');
      for (const form of [head, ...lettersWithKey(head)]) spellings.add(form + rest);
    }
  }
  return [...spellings].sort((a, b) => b.length - a.length);
}

export function splitLetters(text: string): string[] {
  return text.match(/\P{M}\p{M}*|\p{M}+/gu) ?? [];
}

const LETTER_IN_PIECES =
  /(?:[\u1100-\u1112][\u1161-\u1175]|[\uac00-\ud7a3])[\u11a8-\u11c2]?|\P{M}\p{M}+/gu;

export function composeLetters(text: string): string {
  return text.replace(LETTER_IN_PIECES, (pieces) => {
    const letter = pieces.normalize('NFC');
    return letter.length < pieces.length ? letter : pieces;
  });
}
