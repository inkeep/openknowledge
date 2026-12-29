const WORD_AND_BLANK_BEFORE =
  /[^\S\n]*[\p{L}\p{M}\p{N}]+|[^\S\n]*[^\p{L}\p{M}\p{N}\s]|[^\S\n]+|\n/gu;

export function wordsWithBlankBefore(text: string): string[] {
  return text.match(WORD_AND_BLANK_BEFORE) ?? [];
}
