const WITHOUT_STROKE: Readonly<Record<string, string>> = { ł: 'l', ø: 'o', đ: 'd', ı: 'i' };

export function nameKey(text: string): string {
  const letters = text.toLowerCase().replaceAll('’', "'").normalize('NFD');
  return letters
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .replace(/[łøđı]/g, (letter) => WITHOUT_STROKE[letter])
    .normalize('NFC');
}
