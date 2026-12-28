import { tokenizePropertyInlineLinks } from './property-inline-link-tokens';

function wordsAndBlanks(text: string): string[] {
  const pieces = [''];
  for (const part of tokenizePropertyInlineLinks(text)) {
    const [first, ...rest] = part.type === 'text' ? part.value.split(/(\s+)/) : [part.raw];
    pieces[pieces.length - 1] += first;
    for (const piece of rest) pieces.push(piece);
  }
  return pieces;
}

function countWords(pieces: string[]): number {
  return pieces.filter((piece) => piece.trim()).length;
}

function changedStretch(before: string[], after: string[]) {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = before.length;
  let afterEnd = after.length;
  while (end > start && afterEnd > start && before[end - 1] === after[afterEnd - 1]) {
    end--;
    afterEnd--;
  }
  const taken = before.slice(start, end);
  const added = after.slice(start, afterEnd);
  return {
    start,
    end,
    added,
    onlyAdds: taken.every((piece) => piece === ''),
    hasMoreWords: countWords(added) > countWords(taken),
  };
}

export function mergePropertyText(base: string, typed: string, saved: string): string | null {
  if (!typed.trim() || !saved.trim()) return null;
  const before = wordsAndBlanks(base);
  const mine = changedStretch(before, wordsAndBlanks(typed));
  const theirs = changedStretch(before, wordsAndBlanks(saved));
  if (!mine.onlyAdds && !theirs.onlyAdds) return null;

  const [first, second] = theirs.end <= mine.start ? [theirs, mine] : [mine, theirs];
  if (first.end > second.start) return null;
  const between = before.slice(first.end, second.start);
  if (/^[^\S\n]*$/.test(between.join(''))) {
    const isAddedTwice = first.added.some((piece) => piece.trim() && second.added.includes(piece));
    if (isAddedTwice || (first.hasMoreWords && second.hasMoreWords)) return null;
  }

  return [
    ...before.slice(0, first.start),
    ...first.added,
    ...between,
    ...second.added,
    ...before.slice(second.end),
  ].join('');
}
