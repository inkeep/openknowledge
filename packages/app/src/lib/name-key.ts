export function nameKey(text: string): string {
  const letters = text.toLowerCase().replaceAll('’', "'").normalize('NFD');
  return letters.replace(/(\p{Script=Latin})\p{M}+/gu, '$1').normalize('NFC');
}
